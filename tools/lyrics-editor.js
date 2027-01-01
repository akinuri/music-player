// Lyrics editor: timed lines of lyrics on a strip under a song's zoomable waveform (and listed), shown as plain lyrics
// as it plays; also a PNG of the whole waveform with a time axis.

import { createTrack } from "./track.js";
import { fromLrc, toLrc } from "./lrc.js";
import { fromLyricsFile, toLyricsFile, toPlainText } from "./lyrics-file.js";
import { decodeText, lyricMarkerTop } from "../src/lyrics.js";
import { scrollSmoothly } from "../src/scroll.js";
import { loadLibrary } from "../src/storage.js";
import { migrateLibrary, splitKey } from "../src/sources.js";
import { findSibling, findSiblingFile, getTrackFile } from "../src/filesystem.js";
import { initTooltips } from "../dist/lyrics-editor-tooltips.js";
import { currentPreference, initTheme, setPreference } from "../src/theme.js";

initTooltips();

// Kept from when the tool was called Waveform, so saved settings stay.
const SETTINGS_KEY = "waveform-tool";
// Loudness is summed per block of samples, so a zoomed-out view doesn't read every sample on each redraw.
const BLOCK = 256;
const TICK_STEPS = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
const TICK_SPACING = 60;
const RULER_HEIGHT = 22;
const PREVIEW_PAD = 12;
const FONT = "ui-sans-serif, system-ui, 'Segoe UI', sans-serif";
// The saved image keeps the music player's light colours in both themes, so saved PNGs all look alike.
const IMAGE_COLORS = {
    background: "rgb(245 248 247)",
    waveBack: "rgb(233 240 238)",
    wave: "rgb(49 94 85)",
    time: "rgb(138 153 158)"
};
/** Space left and right of the wave in the saved image, as above it (the first time label needs half its width). */
const IMAGE_MARGIN = 20;

const $ = id => /** @type {HTMLElement} */ (document.getElementById(id));
const canvas = /** @type {HTMLCanvasElement} */ ($("canvas"));
const fileInput = /** @type {HTMLInputElement} */ ($("file-input"));
const saveButton = /** @type {HTMLButtonElement} */ ($("save"));
const fitButton = /** @type {HTMLButtonElement} */ ($("fit"));

/** Each setting: its slider and how its value reads. */
const SETTINGS = {
    smooth: { input: /** @type {HTMLInputElement} */ ($("smooth")), format: value => (!value ? "Off" : value < 1000 ? `${value} ms` : `${(value / 1000).toFixed(value % 100 ? 2 : 1)} s`) },
    contrast: { input: /** @type {HTMLInputElement} */ ($("contrast")), format: value => (value ? `${value}%` : "Off") },
    width: { input: /** @type {HTMLInputElement} */ ($("width")), format: value => `${value} px` },
    wave: { input: /** @type {HTMLInputElement} */ ($("wave")), format: value => `${value} px` }
};

/**
 * Frequency ranges: each is drawn from the song filtered to it (two filters of a type in a row, for a steeper edge).
 * @type {Record<string, { range: string, filters: [BiquadFilterType, number][] }>}
 */
const BANDS = {
    all: { range: "", filters: [] },
    bass: { range: "below 150 Hz", filters: [["lowpass", 150]] },
    mids: { range: "150 Hz – 4 kHz", filters: [["highpass", 150], ["lowpass", 4000]] },
    highs: { range: "above 4 kHz", filters: [["highpass", 4000]] }
};
// "Color" shows these three together, each in its own colour (bass in the wave colour), in lanes from the top.
const LAYERED = ["highs", "mids", "bass"];
const LANE_GAP = 2;
const BAND_COLORS = { mids: "rgb(140 180 42)", highs: "rgb(222 150 52)", vocals: "rgb(176 104 200)" };
/** How far a vocals file's length may be from the song's, in seconds. */
const VOCALS_LENGTH_SLACK = 1;

/** Playback speeds, the music player's. */
const SPEEDS = [0.5, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
/** @type {{ band: keyof BANDS | "color", expanded: boolean, align: "left" | "center", speed: number, volume: number, muted: boolean } & Record<keyof SETTINGS, number>} */
const settings = { band: "all", smooth: 100, contrast: 0, width: 1600, wave: 90, expanded: false, align: "left", speed: 1, volume: 1, muted: false };
try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}");
    for (const key of Object.keys(settings)) {
        if (typeof saved[key] === typeof settings[key]) {
            settings[key] = saved[key];
        }
    }
    if (!(settings.band in BANDS) && settings.band !== "color") {
        settings.band = "all";
    }
    if (!(settings.volume >= 0 && settings.volume <= 1)) {
        settings.volume = 1;
    }
    if (!SPEEDS.includes(settings.speed)) {
        settings.speed = 1;
    }
    if (settings.align !== "center") {
        settings.align = "left";
    }
} catch {
    // Unreadable settings: keep the defaults.
}

/**
 * The song, or the song filtered to one frequency range, measured for drawing.
 * @typedef {{ name: string, samples: Float32Array, sampleRate: number, duration: number, peak: number,
 *     squares: Float64Array }} Audio
 */
/** The open song's measured audio per frequency range, made when first shown. @type {Map<string, Promise<Audio>>} */
let bands = new Map();
/** What's drawn: the open song in the chosen range, or in each of the layered ranges. @type {{ band: string, audio: Audio }[]} */
let layers = [];
/** The open song (its first drawn layer: all layers share name and length). @type {Audio | null} */
let audio = null;
/** The open song's vocals on their own (from Demucs, say), drawn in a lane of their own. @type {Audio | null} */
let vocals = null;
let loading = false;
/** The part of the song the preview shows, in seconds. */
const view = { start: 0, end: 0 };

/**
 * "1:05", or with decimals "1:05.25".
 * @param {number} seconds
 */
function clock(seconds, decimals = 0) {
    // With decimals, round first, so 36.998 reads 0:37.00 (not 0:36.00).
    const rounded = decimals ? Math.round(seconds * 10 ** decimals) / 10 ** decimals : seconds;
    const whole = Math.floor(rounded + 1e-9);
    const fraction = decimals ? Math.max(0, rounded - whole).toFixed(decimals).slice(1) : "";
    return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}${fraction}`;
}

/**
 * The drop zone shows the empty, loading or error state; it hides once there's a waveform.
 * @param {"empty" | "loading" | "error" | "none"} state
 */
function showState(state, detail = "") {
    const empty = $("empty");
    empty.hidden = state === "none";
    empty.classList.toggle("loading", state === "loading");
    $("empty-icon").firstElementChild?.setAttribute("href", state === "loading" ? "#icon-spinner" : "#icon-music");
    $("empty-title").textContent = state === "loading" ? `Opening ${detail}…` : "Drop an audio file here";
    $("empty-text").textContent = state === "error" ? detail : state === "loading" ? "" : "or click to choose one";
    $("empty-text").className = state === "error" ? "error" : "";
    canvas.hidden = state !== "none";
    $("track").hidden = state !== "none";
    if (state !== "none") {
        $("playhead").hidden = true;
    }
    for (const id of ["play", "time", "volume-control", "speed", "hint", "zoom", "fit"]) {
        $(id).hidden = state !== "none";
    }
}

/**
 * The decoded song as a 16-bit WAV, for playing. The browser plays an MP3 itself only roughly where it's sent: in a VBR
 * file it can land up to a second away from where it says it is (and stays that far off until the next jump), so what's
 * heard wouldn't match the waveform. A WAV lands exactly, and is the very audio the waveform is drawn from.
 * @param {AudioBuffer} buffer
 */
function toWav(buffer) {
    const channels = buffer.numberOfChannels;
    const length = buffer.length;
    const bytes = new DataView(new ArrayBuffer(44 + length * channels * 2));
    const text = (at, value) => [...value].forEach((char, i) => bytes.setUint8(at + i, char.charCodeAt(0)));
    text(0, "RIFF");
    bytes.setUint32(4, 36 + length * channels * 2, true);
    text(8, "WAVE");
    text(12, "fmt ");
    bytes.setUint32(16, 16, true);
    bytes.setUint16(20, 1, true);
    bytes.setUint16(22, channels, true);
    bytes.setUint32(24, buffer.sampleRate, true);
    bytes.setUint32(28, buffer.sampleRate * channels * 2, true);
    bytes.setUint16(32, channels * 2, true);
    bytes.setUint16(34, 16, true);
    text(36, "data");
    bytes.setUint32(40, length * channels * 2, true);
    const data = Array.from({ length: channels }, (_, channel) => buffer.getChannelData(channel));
    let at = 44;
    for (let i = 0; i < length; i++) {
        for (let channel = 0; channel < channels; channel++) {
            const sample = Math.max(-1, Math.min(1, data[channel][i]));
            bytes.setInt16(at, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
            at += 2;
        }
    }
    return new Blob([bytes], { type: "audio/wav" });
}

/** @type {{ handle: FileSystemDirectoryHandle, path: string } | null} the open song's folder in the music player's library, for Save */
let songFile = null;

/** @param {File} file @returns {Promise<boolean>} whether the song opened */
async function openFile(file) {
    if (loading) {
        return false;
    }
    if (hasUnsavedLines() && !confirm("Open another song? The changes to the lines aren't saved.")) {
        return false;
    }
    loading = true;
    showState("loading", file.name);
    try {
        const context = new OfflineAudioContext(1, 1, 44100);
        const buffer = await context.decodeAudioData(await file.arrayBuffer());
        // Mix down to mono.
        const samples = new Float32Array(buffer.length);
        for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
            const data = buffer.getChannelData(channel);
            for (let i = 0; i < data.length; i++) {
                samples[i] += data[i] / buffer.numberOfChannels;
            }
        }
        const whole = measure(file.name.replace(/\.[^.]+$/, ""), samples, buffer.sampleRate);
        bands = new Map([["all", Promise.resolve(whole)]]);
        layers = await layersFor(settings.band);
        audio = layers[0].audio;
        const duration = audio.duration;
        view.start = 0;
        view.end = duration;
        $("file-name").textContent = audio.name;
        $("file-duration").textContent = clock(duration);
        delete $("file").dataset.empty;
        $("file").title = file.name;
        player.pause();
        URL.revokeObjectURL(player.src);
        player.src = URL.createObjectURL(toWav(buffer));
        songFile = null;
        setVocals(null, "");
        $("save-lyrics").title = "Open the song from the music player to save next to it";
        track.clear();
        markSaved();
        showState("none");
        // The time readout is as wide as it gets for this song, so the volume after it never moves.
        const timeReadout = $("time");
        timeReadout.style.minWidth = "";
        timeReadout.textContent = `${clock(duration)} / ${clock(duration)}`;
        timeReadout.style.minWidth = `${timeReadout.offsetWidth}px`;
        timeReadout.textContent = `${clock(0)} / ${clock(duration)}`;
        saveButton.disabled = false;
        $("open-lyrics").disabled = false;
        $("open-vocals").disabled = false;
        drawPreview();
        return true;
    } catch {
        // A failed file leaves the last good waveform in place.
        if (audio) {
            showState("none");
            alert(`Couldn't read ${file.name} as audio.`);
        } else {
            showState("error", `Couldn't read ${file.name} as audio.`);
        }
    } finally {
        loading = false;
    }
    return false;
}

/**
 * Measures samples for drawing: the overall peak, and a running total of squared samples at each block start,
 * for the loudness (RMS) of any stretch.
 * @returns {Audio}
 */
function measure(name, samples, sampleRate) {
    const blocks = Math.ceil(samples.length / BLOCK);
    const squares = new Float64Array(blocks + 1);
    let peak = 0;
    for (let b = 0; b < blocks; b++) {
        let sum = 0;
        const end = Math.min(samples.length, (b + 1) * BLOCK);
        for (let i = b * BLOCK; i < end; i++) {
            const value = samples[i];
            sum += value * value;
            if (Math.abs(value) > peak) {
                peak = Math.abs(value);
            }
        }
        squares[b + 1] = squares[b] + sum;
    }
    return { name, samples, sampleRate, duration: samples.length / sampleRate, peak: peak || 1, squares };
}

/**
 * The open song in a frequency range: filtered by the browser the first time, then kept.
 * @param {keyof BANDS} band
 * @returns {Promise<Audio>}
 */
function bandAudio(band) {
    if (!bands.has(band)) {
        bands.set(band, (async () => {
            const whole = await /** @type {Promise<Audio>} */ (bands.get("all"));
            const { samples, sampleRate } = whole;
            const context = new OfflineAudioContext(1, samples.length, sampleRate);
            const buffer = context.createBuffer(1, samples.length, sampleRate);
            buffer.copyToChannel(samples, 0);
            const source = context.createBufferSource();
            source.buffer = buffer;
            /** @type {AudioNode} */
            let node = source;
            for (const [type, frequency] of BANDS[band].filters) {
                for (let i = 0; i < 2; i++) {
                    const filter = context.createBiquadFilter();
                    filter.type = type;
                    filter.frequency.value = frequency;
                    node.connect(filter);
                    node = filter;
                }
            }
            node.connect(context.destination);
            source.start();
            const rendered = await context.startRendering();
            return measure(whole.name, rendered.getChannelData(0), sampleRate);
        })());
    }
    return /** @type {Promise<Audio>} */ (bands.get(band));
}

/**
 * The layers for a Range choice: one range, or the three ranges of "Color".
 * @param {keyof BANDS | "color"} choice
 */
async function layersFor(choice) {
    const chosen = choice === "color" ? LAYERED : [choice];
    const audios = await Promise.all(chosen.map(band => bandAudio(band)));
    return chosen.map((band, i) => ({ band, audio: audios[i] }));
}

/**
 * Draws every layer (by default; the preview adds the vocals); several share the height in lanes, each range in its
 * colour.
 * @param {CanvasRenderingContext2D} ctx
 * @param {{ x: number, y: number, width: number, height: number }} box
 * @param {string} waveColor colour of a single range, and of the bass when layered
 */
function drawLayers(ctx, box, start, end, waveColor, pixelRatio = 1, lanes = layers) {
    const gap = lanes.length > 1 ? LANE_GAP * pixelRatio : 0;
    const laneHeight = (box.height - gap * (lanes.length - 1)) / lanes.length;
    lanes.forEach((layer, i) => {
        const lane = { ...box, y: box.y + i * (laneHeight + gap), height: laneHeight };
        const color = lanes.length > 1 ? BAND_COLORS[layer.band] ?? waveColor : waveColor;
        drawWave(ctx, layer.audio, lane, start, end, color);
    });
}

/**
 * Loudness (RMS) of samples `from`–`to`. Long stretches go by whole blocks, which is close enough to draw.
 * @param {Audio} audio
 */
function rms(audio, from, to) {
    const { samples, squares } = audio;
    from = Math.max(0, Math.floor(from));
    to = Math.min(samples.length, Math.ceil(to));
    if (to <= from) {
        return 0;
    }
    if (to - from >= BLOCK * 8) {
        const firstBlock = Math.floor(from / BLOCK);
        const lastBlock = Math.min(squares.length - 1, Math.ceil(to / BLOCK));
        const count = Math.min(samples.length, lastBlock * BLOCK) - firstBlock * BLOCK;
        return Math.sqrt((squares[lastBlock] - squares[firstBlock]) / count);
    }
    let sum = 0;
    for (let i = from; i < to; i++) {
        sum += samples[i] * samples[i];
    }
    return Math.sqrt(sum / (to - from));
}

// Contrast's base level: this share of the song (silence aside) is quieter than it.
const QUIET_SHARE = 0.1;

/**
 * The song's loudest level and its usual quiet level at the current smoothing, from 2000 points
 * (cached until the song or the smoothing changes).
 * @param {Audio} audio
 */
function songLevels(audio) {
    const { samples, sampleRate } = audio;
    if (levelsCache.audio !== audio || levelsCache.smooth !== settings.smooth) {
        const half = Math.max((settings.smooth / 1000) * sampleRate, samples.length / 4000) / 2;
        const levels = [];
        for (let center = 0; center < samples.length; center += samples.length / 2000) {
            levels.push(rms(audio, center - half, center + half));
        }
        const loudest = Math.max(1e-9, ...levels);
        // Silence (intro, gaps, the tail of a fade) would drag the quiet level to nothing.
        const sounding = levels.filter(level => level > loudest * 0.05).sort((a, b) => a - b);
        const quiet = sounding.length ? sounding[Math.floor(sounding.length * QUIET_SHARE)] / loudest : 0;
        Object.assign(levelsCache, { audio, smooth: settings.smooth, loudest, quiet });
    }
    return levelsCache;
}
/** @type {{ audio: Audio | null, smooth: number, loudest: number, quiet: number }} */
const levelsCache = { audio: null, smooth: -1, loudest: 1, quiet: 0 };

/**
 * Draws the waveform of `start`–`end` seconds into a box of the canvas.
 * @param {CanvasRenderingContext2D} ctx
 * @param {Audio} audio
 * @param {{ x: number, y: number, width: number, height: number }} box
 */
function drawWave(ctx, audio, box, start, end, color) {
    const { samples, sampleRate, peak } = audio;
    const first = start * sampleRate;
    const perPixel = ((end - start) * sampleRate) / box.width;
    const mid = box.y + box.height / 2;
    const scale = box.height / 2 / peak;
    ctx.save();
    ctx.beginPath();
    ctx.rect(box.x, box.y, box.width, box.height);
    ctx.clip();
    ctx.fillStyle = color;
    ctx.strokeStyle = color;

    if (perPixel < 4) {
        // Only a few samples per pixel: a line through the samples.
        ctx.lineWidth = Math.max(1, box.height / 300);
        ctx.beginPath();
        const from = Math.max(0, Math.floor(first));
        const to = Math.min(samples.length - 1, Math.ceil(first + box.width * perPixel));
        for (let i = from; i <= to; i++) {
            const x = box.x + (i - first) / perPixel;
            const y = mid - samples[i] * scale;
            if (i === from) {
                ctx.moveTo(x, y);
            } else {
                ctx.lineTo(x, y);
            }
        }
        ctx.stroke();
        // Dots on the samples once they're far enough apart to see.
        if (1 / perPixel >= 6) {
            const radius = Math.max(1.5, ctx.lineWidth * 1.2);
            for (let i = from; i <= to; i++) {
                ctx.beginPath();
                ctx.arc(box.x + (i - first) / perPixel, mid - samples[i] * scale, radius, 0, Math.PI * 2);
                ctx.fill();
            }
        }
        ctx.restore();
        return;
    }

    // Loudness (RMS) around each column, over the smoothing window (or just the column, when that's wider),
    // scaled so the song's loudest moment fills the height. Contrast moves the base line up towards the song's
    // usual quiet level, so the height goes to the differences instead of a block that's always there.
    const half = Math.max(perPixel, (settings.smooth / 1000) * sampleRate) / 2;
    const { loudest, quiet } = songLevels(audio);
    const base = quiet * (settings.contrast / 100);
    for (let x = 0; x < box.width; x++) {
        const center = first + (x + 0.5) * perPixel;
        if (center < 0 || center >= samples.length) {
            continue;
        }
        const relative = rms(audio, center - half, center + half) / loudest;
        const level = Math.min(1, Math.max(0, (relative - base) / (1 - base))) * (box.height / 2);
        ctx.fillRect(box.x + x, mid - level, 1, Math.max(1, level * 2));
    }
    ctx.restore();
}

/**
 * Ticks and time labels under a waveform box, at the smallest round step that keeps labels apart.
 * @param {CanvasRenderingContext2D} ctx
 * @param {{ x: number, y: number, width: number, height: number }} box
 */
function drawRuler(ctx, box, start, end, color, pixelRatio = 1) {
    const pxPerSecond = box.width / (end - start);
    const step = TICK_STEPS.find(seconds => seconds * pxPerSecond >= TICK_SPACING * pixelRatio) ?? TICK_STEPS[TICK_STEPS.length - 1];
    const decimals = step < 1 ? Math.round(-Math.log10(step) + 0.49) : 0;
    const top = box.y + box.height;
    ctx.fillStyle = color;
    ctx.font = `${10 * pixelRatio}px ${FONT}`;
    ctx.textAlign = "center";
    for (let k = Math.ceil(start / step - 1e-9); k * step <= end + 1e-9; k++) {
        const t = k * step;
        const x = Math.round(box.x + (t - start) * pxPerSecond);
        ctx.fillRect(x, top, pixelRatio, 4 * pixelRatio);
        ctx.fillText(clock(t, decimals), x, top + 15 * pixelRatio);
    }
    ctx.textAlign = "left";
}

/**
 * Where each lyrics group (Verse, Chorus…) starts: a faint line down the wave at its first line's start.
 * @param {CanvasRenderingContext2D} ctx @param {{ x: number, y: number, width: number, height: number }} box
 * @param {number} start @param {number} end @param {string} color @param {number} pixelRatio
 */
function drawGroupMarks(ctx, box, start, end, color, pixelRatio) {
    ctx.fillStyle = color;
    for (const time of groupStarts(track.lines)) {
        if (time >= start && time <= end) {
            ctx.fillRect(Math.round(box.x + ((time - start) / (end - start)) * box.width), box.y, pixelRatio, box.height);
        }
    }
}
/** @param {import("./track.js").Line[]} lines @returns {number[]} */
function groupStarts(lines) {
    return lines.filter(line => line.before?.some(item => "group" in item)).map(line => line.start);
}
let drawnGroupStarts = "";

/** Theme colour from the page's CSS variables. */
function themeColor(name) {
    return `rgb(${getComputedStyle(document.documentElement).getPropertyValue(`--${name}`).trim()})`;
}

function drawPreview() {
    if (!audio || canvas.hidden) {
        return;
    }
    const pad = PREVIEW_PAD;
    const ratio = window.devicePixelRatio || 1;
    const width = Math.round(canvas.clientWidth * ratio);
    const height = Math.round(canvas.clientHeight * ratio);
    if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
    }
    const ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext("2d"));
    // Centred when the preview's minimum height is taller than the wave and ruler.
    const top = Math.max(pad, (canvas.clientHeight - settings.wave - RULER_HEIGHT + pad) / 2);
    const box = { x: pad * ratio, y: top * ratio, width: width - pad * 2 * ratio, height: settings.wave * ratio };
    ctx.fillStyle = themeColor("field");
    ctx.fillRect(0, 0, width, height);
    const lanes = vocals ? [...layers, { band: "vocals", audio: vocals }] : layers;
    drawLayers(ctx, box, view.start, view.end, themeColor("primary"), ratio, lanes);
    drawGroupMarks(ctx, box, view.start, view.end, themeColor("fg").replace(")", " / 0.5)"), ratio);
    drawRuler(ctx, box, view.start, view.end, themeColor("faint"), ratio);

    previewBox = { x: pad, y: top, width: canvas.clientWidth - pad * 2, height: settings.wave };
    track.layout();
    showPlayhead();

    const zoom = audio.duration / (view.end - view.start);
    $("zoom").textContent = zoom < 1.05 ? "" : `×${zoom < 10 ? zoom.toFixed(1) : Math.round(zoom)}`;
    fitButton.disabled = zoom < 1.0001;
}

// Playback: one audio element for the open song; a line on the preview follows it.
const player = new Audio();
const playButton = /** @type {HTMLButtonElement} */ ($("play"));
const playhead = $("playhead");
/** Where the preview draws the wave, in CSS pixels. */
let previewBox = { x: 0, y: 0, width: 0, height: 0 };
let playFrame = 0;

// Lines of text (lyrics) on the strip under the waveform, lined up with it, and in the list under the preview.
const trackElement = $("track");
const track = createTrack({
    element: trackElement,
    list: $("line-list"),
    formatTime: time => clock(time, 2),
    timeToX: time => previewBox.x + ((time - view.start) / (view.end - view.start)) * previewBox.width,
    xToTime: x => view.start + ((x - previewBox.x) / previewBox.width) * (view.end - view.start),
    duration: () => audio?.duration ?? 0,
    onSeek: time => {
        player.currentTime = time;
        showPlayhead();
    },
    onChange: lines => {
        $("save-lyrics").disabled = !audio || !songFile || lines.length === 0;
        $("download-lyrics").disabled = !audio || lines.length === 0;
        $("export-lrc").disabled = !audio || lines.length === 0;
        $("copy-lyrics").disabled = !audio || lines.length === 0;
        showLyrics(lines);
        // The preview's group marks, redrawn only when they moved: drawing the preview lays out the track, which ends up here.
        const starts = groupStarts(lines).join();
        if (starts !== drawnGroupStarts) {
            drawnGroupStarts = starts;
            schedulePreview();
        }
    },
    onEdge: showEdgeGuide,
    fit: (line, room) => fitToVocals(line, room),
    canFit: () => vocals !== null
});

/**
 * A line down the whole waveform and strip at a line's start or end while its edge is dragged, to line it up with the
 * wave; null hides it.
 * @param {number | null} time
 */
function showEdgeGuide(time) {
    const guide = $("edge-guide");
    guide.hidden = time === null;
    if (time === null) {
        return;
    }
    const top = canvas.offsetTop;
    guide.style.left = `${canvas.offsetLeft + canvas.clientLeft + previewBox.x + ((time - view.start) / (view.end - view.start)) * previewBox.width}px`;
    guide.style.top = `${top}px`;
    guide.style.height = `${trackElement.offsetTop + trackElement.offsetHeight - top}px`;
}

// The lines as plain lyrics, with group headings and empty lines: the one playing is highlighted and kept in the
// middle; clicking one jumps there.
const lyricsElement = $("lyrics");
const lyricRows = $("lyric-rows");
const lyricsMarker = $("lyrics-marker");
/** @type {HTMLElement[]} one per line, in order (headings and empty lines aren't in it) */
let lyricLines = [];
/** What the shown lyrics were made from, to rebuild them only when that changes. */
let shownLyricsFrom = "";
/** @type {import("./track.js").Line | null} */
let shownLyric = null;
/** @param {import("./track.js").Line[]} lines */
function showLyrics(lines) {
    const from = JSON.stringify(lines.map(line => [line.before, line.text]));
    if (from !== shownLyricsFrom) {
        shownLyricsFrom = from;
        lyricRows.replaceChildren();
        lyricLines = lines.map((line, i) => {
            for (const item of line.before ?? []) {
                const extra = document.createElement("div");
                if ("group" in item) {
                    extra.className = "lyric-group";
                    extra.textContent = item.group || "\u00a0";
                } else {
                    extra.className = "lyric-blank";
                }
                lyricRows.append(extra);
            }
            const row = document.createElement("p");
            row.className = "lyric";
            // An empty line keeps its place, so the lyrics don't jump while it's being typed.
            row.textContent = line.text || "\u00a0";
            row.addEventListener("click", () => track.seekTo(i));
            lyricRows.append(row);
            return row;
        });
    }
    lines.forEach((line, i) => lyricLines[i]?.classList.toggle("active", line === track.active));
    const active = track.active;
    if (active && active !== shownLyric) {
        const row = lyricLines[lines.indexOf(active)];
        if (row) {
            const top = lyricsElement.scrollTop + row.getBoundingClientRect().top - lyricsElement.getBoundingClientRect().top;
            scrollSmoothly(lyricsElement, top - (lyricsElement.clientHeight - row.offsetHeight) / 2);
        }
    }
    shownLyric = active;
    showLyricsMarker();
}

/**
 * Moves the marker in the lyrics to the current time. It runs from the top of a line to its bottom while the line
 * plays, and across the gap to the next line while nothing is sung, so it slows down where lines are far apart in time.
 * Before the first line it runs down from the top, after the last one down to the end. Same as the music player's.
 */
function showLyricsMarker() {
    const lines = track.lines;
    const rows = lyricLines;
    lyricsMarker.hidden = !audio || lines.length === 0 || rows.length !== lines.length;
    if (lyricsMarker.hidden || !audio) {
        return;
    }
    // y is measured in the scrolled content.
    const spans = lines.map((line, i) => ({
        start: line.start,
        end: line.end,
        top: rows[i].offsetTop,
        bottom: rows[i].offsetTop + rows[i].offsetHeight,
    }));
    const y = lyricMarkerTop(spans, player.currentTime, audio.duration, lyricRows.offsetTop, lyricRows.offsetTop + lyricRows.offsetHeight);
    lyricsMarker.style.top = `${y}px`;
}

// Vocals: the song's vocals on their own, from a separate file (Demucs makes one: demucs --two-stems=vocals song.mp3),
// shown in a lane under the song so line starts can go where the singing starts. A new song drops them.
// Fitting a line to the vocals (A, with a line selected): its start and end go to the singing under it. A help for
// rough placement, not a replacement for listening: it takes the whole of the singing it's under, so a line that runs
// straight into the next ends at its neighbour, and reverb or backing vocals can stretch it.
/** Loudness steps, in seconds, and the window each one is measured over. */
const FIT_STEP = 0.01;
const FIT_WINDOW = 0.03;
/** Singing counts from this share of the loudest singing around the line (about −26 dB). */
const FIT_THRESHOLD = 0.05;
/** Dips shorter than this don't end a stretch of singing. Pauses inside a line don't matter (it takes all of its singing), so
 * this is short: a pause between two lines is often just a fifth of a second. */
const FIT_GAP = 0.08;
/** How far around the line to look for its singing, at most, in seconds (the lines next to it are the real limit). */
const FIT_REACH = 10;
/**
 * The line's start and end fitted to the singing under it, within the free time around it; null when there's no
 * singing there.
 * @param {import("./track.js").Line} line @param {{ from: number, to: number }} room
 */
function fitToVocals(line, room) {
    if (!vocals) {
        return null;
    }
    const from = Math.max(room.from, line.start - FIT_REACH);
    const to = Math.min(room.to, line.end + FIT_REACH);
    const rate = vocals.sampleRate;
    const levels = [];
    for (let t = from; t < to; t += FIT_STEP) {
        levels.push(rms(vocals, (t + FIT_STEP / 2 - FIT_WINDOW / 2) * rate, (t + FIT_STEP / 2 + FIT_WINDOW / 2) * rate));
    }
    const threshold = Math.max(...levels, 0) * FIT_THRESHOLD;
    // Stretches of singing, with short pauses bridged.
    /** @type {{ start: number, end: number }[]} */
    const phrases = [];
    levels.forEach((level, i) => {
        if (level <= threshold) {
            return;
        }
        const start = from + i * FIT_STEP;
        const last = phrases.at(-1);
        if (last && start - last.end < FIT_GAP) {
            last.end = start + FIT_STEP;
        } else {
            phrases.push({ start, end: start + FIT_STEP });
        }
    });
    // The line's own phrases: mostly under it, or long enough under it to count (so a neighbour's tail it touches
    // doesn't pull it over).
    const own = phrases.filter(phrase => {
        const overlap = Math.min(phrase.end, line.end) - Math.max(phrase.start, line.start);
        return overlap >= Math.min(0.5, (phrase.end - phrase.start) * 0.4);
    });
    if (!own.length) {
        return null;
    }
    const start = Math.max(room.from, own[0].start);
    const end = Math.min(room.to, /** @type {{ end: number }} */ (own.at(-1)).end);
    return end > start ? { start: Math.round(start * 1000) / 1000, end: Math.round(end * 1000) / 1000 } : null;
}

/** @param {Audio | null} measured @param {string} name */
function setVocals(measured, name) {
    vocals = measured;
    const output = $("vocals-value");
    output.replaceChildren();
    if (measured) {
        const key = document.createElement("span");
        key.className = "key";
        key.style.setProperty("--key", BAND_COLORS.vocals);
        key.textContent = name;
        output.append(key);
        output.title = name;
    } else {
        output.textContent = "None";
        output.title = "";
    }
    $("remove-vocals").disabled = !measured;
    if (audio) {
        schedulePreview();
    }
}
/** @param {File} file */
async function openVocals(file) {
    if (!audio) {
        return;
    }
    const song = audio;
    let measured;
    try {
        const context = new OfflineAudioContext(1, 1, 44100);
        const buffer = await context.decodeAudioData(await file.arrayBuffer());
        const samples = new Float32Array(buffer.length);
        for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
            const data = buffer.getChannelData(channel);
            for (let i = 0; i < data.length; i++) {
                samples[i] += data[i] / buffer.numberOfChannels;
            }
        }
        measured = measure(file.name, samples, buffer.sampleRate);
    } catch {
        alert(`Couldn't read ${file.name} as audio.`);
        return;
    }
    if (audio !== song) {
        return;
    }
    if (Math.abs(measured.duration - song.duration) > VOCALS_LENGTH_SLACK) {
        alert(`${file.name} is ${clock(measured.duration)} long and the song ${clock(song.duration)}, so they aren't the same song.`);
        return;
    }
    setVocals(measured, file.name);
}
$("open-vocals").addEventListener("click", () => $("vocals-input").click());
$("vocals-input").addEventListener("change", () => {
    const input = /** @type {HTMLInputElement} */ ($("vocals-input"));
    const file = input.files?.[0];
    input.value = "";
    if (file) {
        openVocals(file);
    }
});
$("remove-vocals").addEventListener("click", () => setVocals(null, ""));

// Lyrics files: Open reads the tool's own file or an LRC and replaces the lines (Ctrl+Z brings them back). Save writes
// the tool's own file next to the song (only for a song opened from the music player), Download downloads it and
// Export LRC an LRC, all named after the song.
$("open-lyrics").addEventListener("click", () => $("lyrics-input").click());
$("lyrics-input").addEventListener("change", () => {
    const input = /** @type {HTMLInputElement} */ ($("lyrics-input"));
    const file = input.files?.[0];
    input.value = "";
    if (file) {
        openLyrics(file);
    }
});
/** @param {File} file */
async function openLyrics(file) {
    if (!audio) {
        return;
    }
    const text = decodeText(await file.arrayBuffer());
    const lines = text.trimStart().startsWith("{") ? fromLyricsFile(text, audio.duration) : fromLrc(text, audio.duration);
    if (!lines) {
        alert(`${file.name} has no timed lines.`);
        return;
    }
    track.replace(lines);
    markSaved();
}
/** @param {string} text @param {string} name */
function download(text, name) {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    link.download = name;
    link.click();
    URL.revokeObjectURL(link.href);
}
// Unsaved changes: the lines as they were last opened, saved or downloaded. Leaving the page (closing the tab, or the
// music player opening another song in it) asks first when they differ.
let savedLines = "[]";
function markSaved() {
    savedLines = JSON.stringify(track.lines);
}
function hasUnsavedLines() {
    return JSON.stringify(track.lines) !== savedLines;
}
window.addEventListener("beforeunload", event => {
    if (hasUnsavedLines()) {
        event.preventDefault();
    }
});

/** @type {WeakMap<HTMLElement, number>} */
const feedbackTimers = new WeakMap();
/**
 * Shows how a button's action went for a moment ("Saved", "Failed"…), then its own label again.
 * @param {HTMLElement} button @param {"done" | "failed"} state
 */
function showFeedback(button, state) {
    button.dataset.state = state;
    clearTimeout(feedbackTimers.get(button));
    feedbackTimers.set(button, setTimeout(() => {
        delete button.dataset.state;
    }, 1500));
}
$("save-lyrics").addEventListener("click", async () => {
    const file = songFile;
    if (!file) {
        return;
    }
    const button = $("save-lyrics");
    try {
        if (await file.handle.requestPermission({ mode: "readwrite" }) !== "granted") {
            return;
        }
        const { directory, name, handle } = await findSibling(file.handle, file.path, ".lyrics.json");
        const target = handle ?? await directory.getFileHandle(name, { create: true });
        const writable = await target.createWritable();
        await writable.write(toLyricsFile(track.lines));
        await writable.close();
        // The music player reads the file again.
        const channel = new BroadcastChannel("lyrics-editor");
        channel.postMessage({ saved: libraryTrack });
        channel.close();
        markSaved();
        showFeedback(button, "done");
    } catch {
        showFeedback(button, "failed");
    }
});
$("download-lyrics").addEventListener("click", () => {
    if (audio) {
        download(toLyricsFile(track.lines), `${audio.name}.lyrics.json`);
        markSaved();
    }
});
// Full height: the lyrics card takes the whole height on the right, the preview and the lines share the left.
function showExpanded() {
    const button = $("expand-lyrics");
    document.querySelector(".column")?.classList.toggle("expanded", settings.expanded);
    button.setAttribute("aria-pressed", String(settings.expanded));
    button.title = settings.expanded ? "Normal height" : "Full height";
    button.querySelector("use")?.setAttribute("href", settings.expanded ? "#icon-collapse" : "#icon-expand");
    showLyricsMarker();
}
// Lyrics left-aligned or centred, like the music player's.
function showAlign() {
    $("lyrics").classList.toggle("centered", settings.align === "center");
    for (const button of $("lyrics-align").querySelectorAll("button")) {
        button.setAttribute("aria-pressed", String(button.dataset.align === settings.align));
    }
}
$("lyrics-align").addEventListener("click", event => {
    const button = event.target instanceof Element ? event.target.closest("button") : null;
    if (!button || button.dataset.align === settings.align) {
        return;
    }
    settings.align = button.dataset.align === "center" ? "center" : "left";
    try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch {
        // Not remembered, still applied.
    }
    showAlign();
});
showAlign();

$("expand-lyrics").addEventListener("click", () => {
    settings.expanded = !settings.expanded;
    try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch {
        // Not remembered, still applied.
    }
    showExpanded();
});
showExpanded();

// Copy text: the lyrics as plain text, with group names and stanza breaks; the button says so for a moment.
$("copy-lyrics").addEventListener("click", async () => {
    try {
        await navigator.clipboard.writeText(toPlainText(track.lines));
        showFeedback($("copy-lyrics"), "done");
    } catch {
        showFeedback($("copy-lyrics"), "failed");
    }
});
$("export-lrc").addEventListener("click", () => {
    if (audio) {
        download(toLrc(track.lines), `${audio.name}.lrc`);
    }
});

// Volume, like the music player's: the button mutes and unmutes, the wheel moves the slider in steps of 5.
const volumeInput = /** @type {HTMLInputElement} */ ($("volume"));
function showVolume() {
    const level = player.muted ? 0 : Math.round(player.volume * 100);
    volumeInput.value = String(level);
    $("volume-value").textContent = `${level}%`;
    const label = level === 0 ? "Unmute" : "Mute";
    $("mute").title = label;
    $("mute").setAttribute("aria-label", label);
    $("mute").querySelector("use")?.setAttribute("href", level === 0 ? "#icon-muted" : "#icon-volume");
}
/** @param {number} level 0–100 */
function setVolume(level) {
    player.muted = level === 0;
    if (level > 0) {
        player.volume = level / 100;
    }
}
// Remembered, like the speed.
player.volume = settings.volume;
player.muted = settings.muted;
showVolume();
player.addEventListener("volumechange", () => {
    showVolume();
    settings.volume = player.volume;
    settings.muted = player.muted;
    try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch {}
});
volumeInput.addEventListener("input", () => setVolume(Number(volumeInput.value)));
volumeInput.addEventListener("wheel", event => {
    event.preventDefault();
    const STEP = 5;
    const current = player.muted ? 0 : Math.round(player.volume * 100);
    const next = event.deltaY < 0 ? Math.floor(current / STEP) * STEP + STEP : Math.ceil(current / STEP) * STEP - STEP;
    setVolume(Math.min(100, Math.max(0, next)));
}, { passive: false });
$("mute").addEventListener("click", () => {
    if (player.muted || player.volume === 0) {
        player.muted = false;
        if (player.volume === 0) {
            player.volume = 0.5;
        }
    } else {
        player.muted = true;
    }
});

// Playback speed, like the music player's: a menu of presets (arrow keys move, Esc closes), the wheel on the button
// steps through them. Remembered; the browser keeps the pitch.
const speedButton = $("speed");
const speedMenu = $("speed-menu");
speedMenu.replaceChildren(...SPEEDS.map(speed => {
    const item = document.createElement("button");
    item.type = "button";
    item.setAttribute("role", "menuitemradio");
    item.tabIndex = -1;
    item.dataset.speed = String(speed);
    const text = document.createElement("span");
    text.textContent = `${speed}×`;
    item.append(text);
    item.insertAdjacentHTML("beforeend", `<svg aria-hidden="true"><use href="#icon-check"/></svg>`);
    return item;
}));
function showSpeed() {
    // The default rate is what a newly opened song starts with; loading resets the rate to it.
    player.defaultPlaybackRate = settings.speed;
    player.playbackRate = settings.speed;
    const text = `${settings.speed}×`;
    $("speed-label").textContent = text;
    speedButton.setAttribute("aria-label", `Playback speed ${text}`);
    speedButton.classList.toggle("changed", settings.speed !== 1);
    for (const item of speedMenu.children) {
        item.setAttribute("aria-checked", String(Number(/** @type {HTMLElement} */ (item).dataset.speed) === settings.speed));
    }
}
/** @param {number} speed */
function setSpeed(speed) {
    settings.speed = speed;
    try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch {}
    showSpeed();
}
// The button's tooltip stays shut while the menu is open and after a pick (focus coming back would show it), until the
// pointer comes back to the button or focus moves on.
/** @returns {{ hide(): void, disable(): void, enable(): void } | undefined} */
const speedTip = () => /** @type {any} */ (speedButton)._tippy;
function muteSpeedTip() {
    speedTip()?.hide();
    speedTip()?.disable();
}
for (const type of ["pointerenter", "blur"]) {
    speedButton.addEventListener(type, () => {
        if (speedMenu.hidden) {
            speedTip()?.enable();
        }
    });
}
function openSpeedMenu() {
    muteSpeedTip();
    speedMenu.hidden = false;
    const bounds = speedButton.getBoundingClientRect();
    speedMenu.style.left = `${Math.max(4, Math.min(bounds.left, window.innerWidth - speedMenu.offsetWidth - 4))}px`;
    const below = bounds.bottom + 4;
    speedMenu.style.top = `${below + speedMenu.offsetHeight > window.innerHeight - 4 ? Math.max(4, bounds.top - speedMenu.offsetHeight - 4) : below}px`;
    speedButton.setAttribute("aria-expanded", "true");
    /** @type {HTMLElement} */ (speedMenu.querySelector("[aria-checked=true]") ?? speedMenu.firstElementChild).focus();
}
function closeSpeedMenu(focusButton = false) {
    if (speedMenu.hidden) {
        return;
    }
    speedMenu.hidden = true;
    speedButton.setAttribute("aria-expanded", "false");
    muteSpeedTip();
    if (focusButton) {
        speedButton.focus();
    }
}
speedButton.addEventListener("click", () => speedMenu.hidden ? openSpeedMenu() : closeSpeedMenu());
speedButton.addEventListener("wheel", event => {
    event.preventDefault();
    const index = SPEEDS.indexOf(settings.speed) + (event.deltaY < 0 ? 1 : -1);
    setSpeed(SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, index))]);
}, { passive: false });
speedMenu.addEventListener("click", event => {
    const item = event.target instanceof Element ? event.target.closest("[data-speed]") : null;
    if (item instanceof HTMLElement) {
        setSpeed(Number(item.dataset.speed));
        closeSpeedMenu(true);
    }
});
speedMenu.addEventListener("keydown", event => {
    const items = /** @type {HTMLElement[]} */ ([...speedMenu.children]);
    const index = items.indexOf(/** @type {HTMLElement} */ (document.activeElement));
    /** @type {Record<string, number>} */
    const moves = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: items.length - 1 };
    if (event.key in moves) {
        event.preventDefault();
        items[Math.max(0, Math.min(items.length - 1, moves[event.key]))].focus();
    } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeSpeedMenu(true);
    } else if (event.key === "Tab") {
        closeSpeedMenu();
    }
});
document.addEventListener("pointerdown", event => {
    if (event.target instanceof Node && !speedButton.contains(event.target) && !speedMenu.contains(event.target)) {
        closeSpeedMenu();
    }
});
window.addEventListener("resize", () => closeSpeedMenu());
document.addEventListener("scroll", () => closeSpeedMenu(), true);
showSpeed();

/** Time readout and playhead line; while playing, the view pages along when the line leaves it. */
function showPlayhead() {
    if (!audio) {
        return;
    }
    const time = player.currentTime;
    $("time").textContent = `${clock(time)} / ${clock(audio.duration)}`;
    track.setTime(time);
    showLyricsMarker();
    const span = view.end - view.start;
    if (!player.paused && (time < view.start || time > view.end) && span < audio.duration) {
        setView(time - span * 0.05, span);
        return;
    }
    const visible = !canvas.hidden && time >= view.start && time <= view.end;
    playhead.hidden = !visible;
    if (visible) {
        // The line runs from the top of the wave to the bottom of the text strip; it's offset by the canvas border.
        const left = canvas.offsetLeft + canvas.clientLeft;
        const top = canvas.offsetTop + canvas.clientTop + previewBox.y;
        const bottom = trackElement.offsetTop + trackElement.offsetHeight;
        playhead.style.left = `${left + previewBox.x + ((time - view.start) / span) * previewBox.width}px`;
        playhead.style.top = `${top}px`;
        playhead.style.height = `${bottom - top}px`;
    }
}

function followPlayback() {
    showPlayhead();
    if (!player.paused) {
        playFrame = requestAnimationFrame(followPlayback);
    }
}

function togglePlay() {
    if (!audio) {
        return;
    }
    if (player.paused) {
        player.play().catch(() => {});
    } else {
        player.pause();
    }
}

function showPlayState() {
    const playing = !player.paused;
    playButton.firstElementChild?.firstElementChild?.setAttribute("href", playing ? "#icon-pause" : "#icon-play");
    playButton.setAttribute("aria-label", playing ? "Pause" : "Play");
    playButton.title = playing ? "Pause (Space)" : "Play (Space)";
    cancelAnimationFrame(playFrame);
    followPlayback();
}

player.addEventListener("play", showPlayState);
player.addEventListener("pause", showPlayState);
player.addEventListener("seeked", showPlayhead);
playButton.addEventListener("click", togglePlay);

/** The preview is as tall as the saved image's wave, with the ruler under it; the drop zone matches it. */
function sizePreview() {
    document.documentElement.style.setProperty("--preview-height", `${PREVIEW_PAD + settings.wave + RULER_HEIGHT}px`);
}

let frame = 0;
function schedulePreview() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(drawPreview);
}

/** Keeps the view inside the song, and no closer than about 40 pixels per sample. */
function setView(start, span) {
    if (!audio) {
        return;
    }
    const minSpan = canvas.clientWidth / 40 / audio.sampleRate;
    span = Math.min(audio.duration, Math.max(minSpan, span));
    start = Math.min(audio.duration - span, Math.max(0, start));
    view.start = start;
    view.end = start + span;
    schedulePreview();
}

function fit() {
    if (audio) {
        setView(0, audio.duration);
    }
}

/** Where a point of the preview falls across the waveform, from 0 to 1. */
function fractionAt(clientX) {
    const rect = canvas.getBoundingClientRect();
    return Math.min(1, Math.max(0, (clientX - rect.left - 12) / (rect.width - 24)));
}

/** @param {WheelEvent} event */
function zoomOnWheel(event) {
    event.preventDefault();
    const span = view.end - view.start;
    // Sideways scrolling (touchpad, or Shift + wheel) moves; the wheel zooms around the pointer.
    const sideways = event.shiftKey ? event.deltaY : event.deltaX;
    if (event.shiftKey || Math.abs(sideways) > Math.abs(event.deltaY)) {
        setView(view.start + (sideways / canvas.clientWidth) * span, span);
        return;
    }
    const fraction = fractionAt(event.clientX);
    const at = view.start + fraction * span;
    const newSpan = span * Math.exp(event.deltaY * 0.002);
    setView(at - fraction * newSpan, newSpan);
}
canvas.addEventListener("wheel", zoomOnWheel, { passive: false });
trackElement.addEventListener("wheel", zoomOnWheel, { passive: false });

/** @type {{ x: number, start: number } | null} */
let drag = null;
canvas.addEventListener("pointerdown", event => {
    if (event.button !== 0) {
        return;
    }
    canvas.setPointerCapture(event.pointerId);
    drag = { x: event.clientX, start: view.start };
});
canvas.addEventListener("pointermove", event => {
    if (!drag) {
        return;
    }
    const span = view.end - view.start;
    const seconds = ((event.clientX - drag.x) / (canvas.clientWidth - 24)) * span;
    setView(drag.start - seconds, span);
});
canvas.addEventListener("pointerup", event => {
    // A click that didn't drag moves the playback position there.
    if (drag && audio && Math.abs(event.clientX - drag.x) < 4) {
        player.currentTime = view.start + fractionAt(event.clientX) * (view.end - view.start);
        showPlayhead();
    }
    drag = null;
});
canvas.addEventListener("dblclick", fit);
fitButton.addEventListener("click", fit);
document.addEventListener("keydown", event => {
    // The selected line's keys (and undo) come first; Esc then only drops the selection.
    if (audio && track.handleKey(event)) {
        event.preventDefault();
        return;
    }
    const typing = event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement;
    if (vocals && !typing && event.key.toLowerCase() === "a" && !event.ctrlKey && !event.metaKey && !event.altKey
        && track.fitSelected()) {
        event.preventDefault();
        return;
    }
    if (event.key === "Escape") {
        fit();
    }
    // Space plays and pauses, except where it already presses a focused button.
    if (event.key === " " && !(event.target instanceof HTMLButtonElement)) {
        event.preventDefault();
        togglePlay();
    }
});
new ResizeObserver(schedulePreview).observe(canvas);

// Theme: the music player's own choice (light, dark or the system's), so both follow one setting.
const themeButtons = /** @type {HTMLButtonElement[]} */ ([...document.querySelectorAll("[data-theme-option]")]);
function showTheme() {
    for (const button of themeButtons) {
        button.setAttribute("aria-pressed", String(button.dataset.themeOption === currentPreference()));
    }
    schedulePreview();
}
for (const button of themeButtons) {
    button.addEventListener("click", () => setPreference(button.dataset.themeOption));
}
document.addEventListener("themechange", showTheme);
initTheme();

/** The whole song at the saved-image settings: wave, then the time axis under it. */
function renderImage() {
    if (!audio) {
        return null;
    }
    const image = document.createElement("canvas");
    image.width = settings.width;
    image.height = 20 + settings.wave + RULER_HEIGHT + 12;
    const ctx = /** @type {CanvasRenderingContext2D} */ (image.getContext("2d"));
    const box = { x: IMAGE_MARGIN, y: 20, width: settings.width - IMAGE_MARGIN * 2, height: settings.wave };
    ctx.fillStyle = IMAGE_COLORS.background;
    ctx.fillRect(0, 0, image.width, image.height);
    ctx.fillStyle = IMAGE_COLORS.waveBack;
    ctx.fillRect(box.x, box.y, box.width, box.height);
    drawLayers(ctx, box, 0, audio.duration, IMAGE_COLORS.wave);
    drawRuler(ctx, box, 0, audio.duration, IMAGE_COLORS.time);
    return image;
}

for (const [key, { input, format }] of Object.entries(SETTINGS)) {
    const min = Number(input.min);
    const max = Number(input.max);
    const step = Number(input.step);
    const output = $(`${key}-value`);
    const apply = value => {
        settings[key] = Math.min(max, Math.max(min, Math.round(value / step) * step || min));
        input.value = String(settings[key]);
        output.textContent = format(settings[key]);
    };
    apply(Number(settings[key]));
    input.addEventListener("input", () => {
        apply(Number(input.value));
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
        sizePreview();
        schedulePreview();
    });
    input.addEventListener("wheel", event => {
        event.preventDefault();
        input.value = String(Number(input.value) + (event.deltaY < 0 ? step : -step));
        input.dispatchEvent(new Event("input"));
    }, { passive: false });
}

// Frequency range: one pressed button; the range in Hz reads on the right.
const bandButtons = [...document.querySelectorAll("[data-band]")];
function showBand() {
    for (const button of bandButtons) {
        button.setAttribute("aria-pressed", String(button.dataset.band === settings.band));
    }
    const output = $("band-value");
    output.replaceChildren();
    if (settings.band !== "color") {
        output.textContent = BANDS[settings.band].range;
        return;
    }
    // Which colour is which range, low to high like the buttons (the lanes stack the other way, highs on top).
    for (const band of [...LAYERED].reverse()) {
        const key = document.createElement("span");
        key.className = "key";
        key.style.setProperty("--key", BAND_COLORS[band] ?? "rgb(var(--primary))");
        key.textContent = band[0].toUpperCase() + band.slice(1);
        output.append(key);
    }
}
showBand();
for (const button of bandButtons) {
    button.addEventListener("click", async () => {
        const band = /** @type {keyof BANDS | "color"} */ (button.dataset.band);
        settings.band = band;
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
        showBand();
        if (!audio) {
            return;
        }
        const shown = await layersFor(band);
        // A quicker later choice wins.
        if (settings.band === band) {
            layers = shown;
            schedulePreview();
        }
    });
}

sizePreview();

const pickFile = () => {
    if (waitingFolder) {
        allowFolder();
    } else if (!loading) {
        fileInput.click();
    }
};
$("open").addEventListener("click", pickFile);
$("empty").addEventListener("click", pickFile);
fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    if (file) {
        openFile(file);
    }
    fileInput.value = "";
});

// Drop targets: audio on the preview; once a song is open, lyrics on the lines and its vocals on the Vocals setting.
const dropTargets = [$("drop-audio"), $("drop-lyrics"), $("drop-vocals")];
/** The drop target under a drag, if it takes files now. @param {DragEvent} event */
function dropTargetAt(event) {
    const panel = event.target instanceof Element ? event.target.closest(".preview, .lines, .vocals") : null;
    const target = panel?.querySelector(".drop");
    return target && !target.hidden ? target : null;
}
function endDrag() {
    document.body.classList.remove("dragging");
    dropTargets.forEach(target => target.classList.remove("over"));
}
document.addEventListener("dragover", event => {
    event.preventDefault();
    $("drop-lyrics").hidden = !audio;
    $("drop-vocals").hidden = !audio;
    document.body.classList.add("dragging");
    const target = dropTargetAt(event);
    dropTargets.forEach(other => other.classList.toggle("over", other === target));
    if (event.dataTransfer) {
        event.dataTransfer.dropEffect = target ? "copy" : "none";
    }
});
document.addEventListener("dragleave", event => {
    if (!event.relatedTarget) {
        endDrag();
    }
});
document.addEventListener("drop", event => {
    event.preventDefault();
    const target = dropTargetAt(event);
    endDrag();
    const file = event.dataTransfer?.files[0];
    if (!file || !target) {
        return;
    }
    if (target.id === "drop-lyrics") {
        openLyrics(file);
    } else if (target.id === "drop-vocals") {
        openVocals(file);
    } else {
        openFile(file);
    }
});

saveButton.addEventListener("click", () => {
    renderImage()?.toBlob(blob => {
        if (!blob || !audio) {
            return;
        }
        const link = document.createElement("a");
        link.href = URL.createObjectURL(blob);
        link.download = `${audio.name}.waveform.png`;
        link.click();
        URL.revokeObjectURL(link.href);
    });
});

// Opened from the music player: ?track=<track key> opens that song from the player's library, with its lyrics file
// (.lyrics.json, else .lrc) and vocals (.vocals.mp3) when there are.
/** @type {{ handle: FileSystemDirectoryHandle, path: string } | null} a folder the browser must be allowed to read first */
let waitingFolder = null;
const libraryTrack = new URLSearchParams(location.search).get("track");
if (libraryTrack) {
    openFromLibrary(libraryTrack);
}

/** @param {string} key */
async function openFromLibrary(key) {
    const library = migrateLibrary(await loadLibrary().catch(() => null));
    const { sourceId, path } = splitKey(key);
    const source = library?.sources.find(item => item.id === sourceId);
    if (!source?.handle) {
        showState("error", "This song isn't in the music player's library.");
        return;
    }
    if (await source.handle.queryPermission({ mode: "read" }) !== "granted") {
        // The browser asks only on a click: the drop zone's click does it (see pickFile).
        waitingFolder = { handle: source.handle, path };
        showState("error", `Click to allow reading the “${source.name}” folder.`);
        return;
    }
    let file;
    try {
        file = await getTrackFile(source.handle, path);
    } catch {
        showState("error", `Couldn't find ${path} in “${source.name}”.`);
        return;
    }
    if (!await openFile(file)) {
        return;
    }
    songFile = { handle: source.handle, path };
    $("save-lyrics").title = `Writes ${file.name.replace(/\.[^.]+$/, "")}.lyrics.json next to the song`;
    const lyrics = await findSiblingFile(source.handle, path, ".lyrics.json").catch(() => null)
        ?? await findSiblingFile(source.handle, path, ".lrc").catch(() => null);
    if (lyrics) {
        await openLyrics(lyrics);
    }
    // The vocals tools/split-vocals.py saves next to the song.
    const vocalsFile = await findSiblingFile(source.handle, path, ".vocals.mp3").catch(() => null);
    if (vocalsFile) {
        await openVocals(vocalsFile);
    }
}

async function allowFolder() {
    const waiting = /** @type {NonNullable<typeof waitingFolder>} */ (waitingFolder);
    if (await waiting.handle.requestPermission({ mode: "read" }) === "granted") {
        waitingFolder = null;
        openFromLibrary(/** @type {string} */ (libraryTrack));
    }
}
