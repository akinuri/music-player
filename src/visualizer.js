import { mixToMono, Spectrum } from "./spectrum.js";
import { themeColor, themeRgb } from "./theme.js";

const FFT_SIZE = 2048;
const MIN_DB = -90;
const MAX_DB = -10;
const MARGIN = { left: 8, right: 8, top: 26, bottom: 8 };
const FONT = "11px ui-monospace, SFMono-Regular, Consolas, monospace";
// The 2D bar count for a plot width, so 3D shows the same bars.
// Both views show the analyser's full range, from its first band up to half the sample rate (the top of the audio),
// as the same fixed number of log-spaced bars, whatever the size of the panel.
const BANDS = 96;
// Drawing rests this long after the last change while nothing plays (pause, settings, hover, camera), once peaks,
// ghost and camera have settled; the GPU then sits idle until something happens.
const REST_AFTER_MS = 2500;
// At most about 60 frames a second: high-refresh screens would otherwise render (and decay the bars) faster for nothing.
const FRAME_MS = 1000 / 60;

// Log-spaced band edges (Hz): count bands need count + 1 edges.
export function bandEdges(count, minFreq, maxFreq) {
  return Array.from({ length: count + 1 }, (_, i) => minFreq * (maxFreq / minFreq) ** (i / count));
}

// Level (0-1) of each band. Bins within a band are reduced to their peak;
// a band narrower than one bin is interpolated between the neighbouring bins instead.
export function bandLevels(data, edges, binHz) {
  const levels = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    const first = Math.ceil(edges[i] / binHz);
    const last = Math.min(data.length - 1, Math.floor(edges[i + 1] / binHz));
    let value = 0;
    if (first <= last) {
      for (let bin = first; bin <= last; bin++) value = Math.max(value, data[bin]);
    } else {
      const position = Math.sqrt(edges[i] * edges[i + 1]) / binHz;
      const low = Math.min(data.length - 1, Math.floor(position));
      const high = Math.min(data.length - 1, low + 1);
      value = data[low] + (data[high] - data[low]) * (position - low);
    }
    levels.push(value / 255);
  }
  return levels;
}

// Blurs levels across neighbouring bands with a Gaussian of the given width (in bands); 0 returns them unchanged.
export function smoothLevels(levels, sigma) {
  if (sigma <= 0) return levels;
  const radius = Math.ceil(sigma * 3);
  const weights = Array.from({ length: radius * 2 + 1 }, (_, k) => Math.exp(-((k - radius) ** 2) / (2 * sigma * sigma)));
  return levels.map((_, i) => {
    let sum = 0;
    let total = 0;
    for (let k = -radius; k <= radius; k++) {
      const j = i + k;
      if (j < 0 || j >= levels.length) continue;
      sum += levels[j] * weights[k + radius];
      total += weights[k + radius];
    }
    return sum / total;
  });
}

// The analyser's smoothingTimeConstant for a smoothing strength (0-1).
const timeSmoothing = strength => 0.75 + strength * 0.2;

// Chromium's analyser reads exactly 6.02 dB (half the amplitude) below the spec's formula: measured by recording a whole
// song live and filled in, which then differed by 6.0 dB in every band. The player needs Chromium, so filling matches it.
const ANALYSER_GAIN = 0.5;
// Right after a jump, a resume or a return to the tab, the bars still carry the moment before (they fall off over
// about half a second, and the analyser averages over time). Rows recorded then show live but count as gaps, so
// filling replaces them; filling warms up for as long before each gap, so the two agree.
const SETTLE_MS = 500;

// Filling the terrain's gaps: analysis is simulated at the live pace (about 60 frames a second), starting a little
// before each gap so smoothing and the bars' decay have settled, as they would have while playing.
const FILL_FPS = 60;
const FILL_WARMUP_SECONDS = SETTLE_MS / 1000;
// Filling works in slices of this long, then lets the page draw.
const FILL_SLICE_MS = 8;
// Seeking around (dragging the progress bar) makes gaps in quick succession; filling waits for it to settle.
const FILL_DELAY_MS = 400;

// Rows first..last of a song as live recording would have left them: each row keeps the bars of the last frame in its
// slot of `step` seconds. samples: the song in mono. Yields { row, levels }.
export function* simulateRows({ samples, sampleRate, first, last, step, duration, bands, smoothing }) {
  const spectrum = new Spectrum(FFT_SIZE, { minDecibels: MIN_DB, maxDecibels: MAX_DB, gain: ANALYSER_GAIN });
  const binHz = sampleRate / FFT_SIZE;
  const edges = bandEdges(bands, binHz, sampleRate / 2);
  const start = Math.max(0, first * step - FILL_WARMUP_SECONDS);
  const end = Math.min(duration, (last + 1) * step);
  let levels = new Array(bands).fill(0);
  let row = Math.floor(start / step);
  for (let frame = 0, time = start; time < end; time = start + ++frame / FILL_FPS) {
    const frameRow = Math.floor(time / step);
    if (frameRow !== row) {
      if (row >= first && row <= last) yield { row, levels };
      row = frameRow;
    }
    const bytes = spectrum.analyse(samples, Math.round(time * sampleRate), timeSmoothing(smoothing));
    const target = smoothLevels(bandLevels(bytes, edges, binHz), smoothing * 3);
    levels = levels.map((level, i) => Math.max(target[i], level * 0.9));
  }
  if (row >= first && row <= last) yield { row, levels };
}

const nextTask = () => new Promise(resolve => setTimeout(resolve));

export function formatFrequency(hz) {
  if (hz >= 1000) return `${parseFloat((hz / 1000).toFixed(hz >= 10000 ? 1 : 2))} kHz`;
  return `${Math.round(hz)} Hz`;
}

export class Visualizer {
  // canvas: the 2D bars. stage: where the 3D terrain renders (loaded on first use).
  constructor(audio, canvas, stage) {
    this.audio = audio;
    this.canvas = canvas;
    this.stage = stage;
    this.mode = "2d";
    this.terrain = null;
    this.terrainLoading = null;
    this.onTerrainError = () => {};
    this.filling = false;
    this.fillAgain = false;
    this.fillTimer = 0;
    this.decoded = null;
    // Until then, rows recorded aren't trusted (see SETTLE_MS).
    this.settleUntil = 0;
    const unsettle = () => { this.settleUntil = performance.now() + SETTLE_MS; };
    for (const type of ["seeking", "seeked", "play"]) audio.addEventListener(type, unsettle);
    // A hidden tab doesn't draw, so the bars resume from wherever they were.
    document.addEventListener("visibilitychange", () => { if (!document.hidden) unsettle(); });
    // The decoded song is large; let it go with the track.
    audio.addEventListener("emptied", () => { this.decoded = null; });
    this.visible = false;
    this.smoothing = 0;
    this.sheet = 0;
    this.awakeUntil = 0;
    this.lastFrame = 0;
    this.tick = time => this.draw(time);
    for (const type of ["play", "pause", "seeked", "emptied", "loadedmetadata"]) audio.addEventListener(type, () => this.wake());
    // A theme change restyles <html>; redraw in the new colors even while resting.
    new MutationObserver(() => this.wake()).observe(document.documentElement, { attributes: true });
    this.context = null;
    this.analyser = null;
    // The output gain after the analyser (loudness matching), so the bars show the file as it is.
    this.gain = null;
    this.gainValue = 1;
    this.data = null;
    this.levels = [];
    this.peaks = [];
    this.snapshot = null;
    this.ghostLevels = null;
    this.ghost = 0;
    this.wasHolding = false;
    this.frame = 0;
    this.hover = null;
    canvas.addEventListener("pointermove", event => {
      const bounds = canvas.getBoundingClientRect();
      this.hover = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
      this.wake();
    });
    canvas.addEventListener("pointerleave", () => {
      this.hover = null;
      this.wake();
    });
  }

  get sampleRate() {
    return this.context?.sampleRate ?? 48000;
  }

  // Routing the audio through Web Audio needs a running context; connecting a suspended one would mute playback. The
  // graph also carries the output gain, so it's connected for loudness matching too, not only for the visualizer.
  connect() {
    if (this.analyser) return;
    this.context ??= new AudioContext();
    if (this.context.state !== "running") {
      this.context.resume().then(() => this.connect(), () => {});
      return;
    }
    this.analyser = this.context.createAnalyser();
    this.analyser.fftSize = FFT_SIZE;
    this.analyser.minDecibels = MIN_DB;
    this.analyser.maxDecibels = MAX_DB;
    this.analyser.smoothingTimeConstant = this.timeSmoothing();
    this.data = new Uint8Array(this.analyser.frequencyBinCount);
    const source = this.context.createMediaElementSource(this.audio);
    this.gain = this.context.createGain();
    this.gain.gain.value = this.gainValue;
    source.connect(this.analyser);
    this.analyser.connect(this.gain);
    this.gain.connect(this.context.destination);
  }

  // Sets the output gain (linear), at once.
  setGain(value) {
    this.gainValue = value;
    this.gain?.gain.setValueAtTime(value, this.context.currentTime);
  }

  start() {
    this.visible = true;
    this.connect();
    this.wake();
  }

  // Leaving the visualizer stops drawing. Once the 3D terrain exists, analysis keeps running while music plays so the
  // terrain records the whole song; it rests when playback pauses and resumes with it.
  stop() {
    this.visible = false;
    if (this.terrain && !this.audio.paused) return;
    cancelAnimationFrame(this.frame);
    this.frame = 0;
  }

  // Something changed: draw for a while (or record, once the 3D terrain exists and music plays).
  wake() {
    this.awakeUntil = performance.now() + REST_AFTER_MS;
    if (!this.frame && (this.visible || (this.terrain && !this.audio.paused))) this.frame = requestAnimationFrame(this.tick);
  }

  // Smoothing strength, 0-1: blurs across up to ±3 bands and averages over a longer window (shared by both views).
  setSmoothing(strength) {
    this.smoothing = Math.min(1, Math.max(0, strength));
    if (this.analyser) this.analyser.smoothingTimeConstant = this.timeSmoothing();
    this.wake();
  }

  timeSmoothing() {
    return timeSmoothing(this.smoothing);
  }

  // How smooth the 3D history is drawn: 0 = bars, above that a sheet blended over time (0-1).
  setSheet(strength) {
    this.sheet = strength;
    this.terrain?.setSheet(strength);
    this.wake();
  }

  setMode(mode) {
    this.mode = mode === "3d" ? "3d" : "2d";
    this.wake();
  }

  // three.js lives in its own bundle next to this one; it's fetched the first time 3D is shown.
  loadTerrain() {
    this.terrainLoading ??= import(new URL("./terrain.js", import.meta.url).href)
      .then(({ Terrain }) => {
        this.terrain = new Terrain(this.stage, BANDS);
        this.terrain.setSheet(this.sheet);
        this.terrain.onActivity = () => this.wake();
        this.terrain.onGap = () => this.scheduleFill();
        this.wake();
      })
      .catch(error => {
        console.error("Could not load the 3D visualizer:", error);
        this.onTerrainError(error);
      });
  }

  // Fills the terrain's gaps (rows behind the live one that were never recorded) from the playing file. Runs on its own
  // whenever a gap appears; a gap appearing while it runs makes it look once more when done.
  scheduleFill() {
    clearTimeout(this.fillTimer);
    this.fillTimer = setTimeout(() => this.fill(), FILL_DELAY_MS);
  }

  async fill() {
    clearTimeout(this.fillTimer);
    if (this.filling) {
      this.fillAgain = true;
      return;
    }
    this.filling = true;
    try {
      do {
        this.fillAgain = false;
        await this.fillGaps();
      } while (this.fillAgain);
    } catch (error) {
      console.error("Could not fill the gaps in the 3D visualizer:", error);
    } finally {
      this.filling = false;
    }
  }

  async fillGaps() {
    const { terrain } = this;
    const gaps = terrain?.gaps();
    if (!gaps?.runs.length) return;
    const song = await this.decode(gaps.track);
    if (!song) return;
    const { smoothing } = this;
    let sliceEnd = performance.now() + FILL_SLICE_MS;
    for (const [first, last] of gaps.runs) {
      let batch = [];
      for (const entry of simulateRows({ ...song, first, last, step: gaps.step, duration: gaps.duration, bands: BANDS, smoothing })) {
        batch.push(entry);
        if (performance.now() < sliceEnd) continue;
        terrain.fillRows(gaps.track, batch, smoothing);
        batch = [];
        this.wake();
        await nextTask();
        // Another track, or the terrain started over: these rows no longer apply.
        if (terrain.track !== gaps.track) return;
        sliceEnd = performance.now() + FILL_SLICE_MS;
      }
      terrain.fillRows(gaps.track, batch, smoothing);
      this.wake();
    }
  }

  // The 3D terrain's rows so far with the analysis settings that made them, for saving (null before 3D was shown).
  // While a loaded recording is shown, `track` is the one it was saved with; otherwise undefined (the playing track).
  recording() {
    if (!this.terrain || this.terrain.current < 0) return null;
    return {
      ...this.terrain.recording(),
      track: this.terrain.loaded ? this.loadedTrack : undefined,
      analyser: { sampleRate: this.sampleRate, fftSize: FFT_SIZE, minDecibels: MIN_DB, maxDecibels: MAX_DB, bands: BANDS, fillFramesPerSecond: FILL_FPS }
    };
  }

  // Shows a saved recording in the 3D terrain (loading 3D first if needed) until playback records again.
  async loadRecording(recording) {
    this.loadTerrain();
    await this.terrainLoading;
    if (!this.terrain) throw new Error("The 3D visualizer isn't available.");
    if (recording.bands !== BANDS) throw new Error(`The recording has ${recording.bands} bands; the visualizer shows ${BANDS}.`);
    clearTimeout(this.fillTimer);
    this.loadedTrack = recording.track;
    this.terrain.load(recording);
    this.wake();
  }

  // The playing file decoded to mono at the analyser's sample rate, kept while the track plays. Returns null when the
  // track changed meanwhile.
  async decode(track) {
    if (this.decoded?.track === track) return this.decoded;
    this.decoded = null;
    const data = await (await fetch(track)).arrayBuffer();
    const buffer = await new OfflineAudioContext(1, 1, this.sampleRate).decodeAudioData(data);
    if (this.audio.currentSrc !== track) return null;
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
    this.decoded = { track, samples: mixToMono(channels), sampleRate: buffer.sampleRate };
    return this.decoded;
  }

  // One analysis per frame, whichever view is showing, so 2D and 3D always show the same moment: the same bar levels,
  // peaks and (when paused) the same frozen slice.
  analyse() {
    const binHz = this.sampleRate / FFT_SIZE;
    const minFreq = binHz;
    const maxFreq = this.sampleRate / 2;
    const count = BANDS;
    const edges = bandEdges(count, minFreq, maxFreq);
    if (this.levels.length !== count) {
      this.levels = new Array(count).fill(0);
      this.peaks = new Array(count).fill(0);
      this.snapshot = null;
    }
    const paused = this.audio.paused;
    const holding = paused && this.audio.readyState > 0;
    // Pausing keeps the moment it stopped on (shown as a ghost in 2D while the live bars die down, and as the frozen
    // front row in 3D); stopping drops it.
    if (holding && !this.wasHolding) this.snapshot = [...this.levels];
    if (!holding) this.snapshot = null;
    this.wasHolding = holding;
    let target = new Array(count).fill(0);
    if (this.analyser && !paused) {
      this.analyser.getByteFrequencyData(this.data);
      target = smoothLevels(bandLevels(this.data, edges, binHz), this.smoothing * 3);
    }
    this.levels = this.levels.map((level, i) => Math.max(target[i], level * 0.9));
    if (!holding) this.peaks = this.peaks.map((peak, i) => Math.max(this.levels[i], peak - (paused ? 0.02 : 0.004)));
    this.ghost += ((this.snapshot ? 0.3 : 0) - this.ghost) * 0.15;
    if (this.snapshot) this.ghostLevels = this.snapshot;
    return { edges, minFreq, maxFreq, count };
  }

  // The song position places the row; the source URL tells tracks apart. While playing, the front row is exactly the
  // 2D bars; paused, it stays on the slice it stopped at, the one the 2D ghost shows.
  recordTerrain(range) {
    this.terrain?.record(this.levels, { playing: !this.audio.paused, track: this.audio.currentSrc || null, time: this.audio.currentTime, duration: this.audio.duration, range, smoothing: this.smoothing, settled: performance.now() >= this.settleUntil });
  }

  draw3d() {
    if (!this.terrain) {
      this.loadTerrain();
      return;
    }
    this.terrain.render({ peaks: this.peaks, playing: !this.audio.paused, low: themeRgb("viz-a"), high: themeRgb("viz-b"), peak: themeRgb("viz-peak"), background: themeRgb("surface"), grid: themeRgb("soft") });
  }

  draw(time = performance.now()) {
    this.frame = requestAnimationFrame(this.tick);
    const elapsed = time - this.lastFrame;
    if (elapsed < FRAME_MS - 2) return;
    this.lastFrame = time - (elapsed % FRAME_MS);
    const { edges, minFreq, maxFreq, count } = this.analyse();
    this.recordTerrain([minFreq, maxFreq]);
    if (!this.visible) {
      // Recording in the background: rest once playback pauses (wake starts again on play).
      if (this.audio.paused) {
        cancelAnimationFrame(this.frame);
        this.frame = 0;
      }
      return;
    }
    // Paused and settled: this is the last frame until something wakes the view again.
    if (this.audio.paused && time > this.awakeUntil) {
      cancelAnimationFrame(this.frame);
      this.frame = 0;
    }
    if (this.mode === "3d") return this.draw3d();
    const { canvas } = this;
    const ratio = window.devicePixelRatio || 1;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
    }
    const plot = { left: MARGIN.left, top: MARGIN.top, width: width - MARGIN.left - MARGIN.right, height: height - MARGIN.top - MARGIN.bottom };
    if (plot.width < 120 || plot.height < 60) return;

    const context = canvas.getContext("2d");
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, width, height);
    context.font = FONT;
    const xOf = hz => plot.left + (plot.width * Math.log(hz / minFreq)) / Math.log(maxFreq / minFreq);
    const yOf = level => plot.top + plot.height * (1 - level);

    const gradient = context.createLinearGradient(0, plot.top + plot.height, 0, plot.top);
    gradient.addColorStop(0, themeColor("viz-a"));
    gradient.addColorStop(1, themeColor("viz-b"));
    context.fillStyle = gradient;
    const drawBars = levels => levels.forEach((level, i) => {
      const x = xOf(edges[i]);
      const barWidth = Math.max(1, xOf(edges[i + 1]) - x - 1);
      const barHeight = Math.max(1, level * plot.height);
      context.fillRect(x, plot.top + plot.height - barHeight, barWidth, barHeight);
    });
    if (this.ghost > 0.01 && this.ghostLevels?.length === count) {
      context.globalAlpha = this.ghost;
      drawBars(this.ghostLevels);
      context.globalAlpha = 1;
    }
    drawBars(this.levels);

    // Peak markers (each bar's recent high, sinking slowly) fade with the bars while paused.
    context.fillStyle = themeColor("viz-peak");
    context.globalAlpha = 1 - this.ghost / 0.3 * 0.7;
    this.peaks.forEach((peak, i) => {
      if (peak <= 0.01) return;
      const x = xOf(edges[i]);
      context.fillRect(x, yOf(peak) - 2, Math.max(1, xOf(edges[i + 1]) - x - 1), 2);
    });
    context.globalAlpha = 1;

    this.drawHover(context, plot, edges, xOf, yOf);
  }

  drawHover(context, plot, edges, xOf, yOf) {
    context.textAlign = "left";
    context.textBaseline = "alphabetic";
    context.fillStyle = themeColor("soft");
    const hover = this.hover;
    const index = hover ? edges.findIndex((edge, i) => i + 1 < edges.length && hover.x >= xOf(edge) && hover.x < xOf(edges[i + 1])) : -1;
    if (index < 0 || hover.y < plot.top || hover.y > plot.top + plot.height) {
      context.fillText("Hover a bar for exact values", plot.left, plot.top - 9);
      return;
    }
    const x = xOf(edges[index]);
    context.fillStyle = themeColor("primary", 0.12);
    context.fillRect(x, plot.top, Math.max(1, xOf(edges[index + 1]) - x - 1), plot.height);
    const reading = level => (level <= 0.002 ? "silent" : String(Math.round(level * (MAX_DB - MIN_DB))));
    context.fillStyle = themeColor("fg-2");
    const shown = this.snapshot ?? this.levels;
    context.fillText(`${formatFrequency(edges[index])} – ${formatFrequency(edges[index + 1])}   loudness ${reading(shown[index])}`, plot.left, plot.top - 9);
  }
}
