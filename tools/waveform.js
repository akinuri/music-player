// Waveform of a whole song: a zoomable preview, and a PNG of the whole song with a time axis.

const SETTINGS_KEY = "waveform-tool";
// Peaks are kept per block of samples, so a zoomed-out view doesn't read every sample on each redraw.
const BLOCK = 256;
const TICK_STEPS = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
const TICK_SPACING = 60;
const RULER_HEIGHT = 22;
const FONT = "ui-sans-serif, system-ui, 'Segoe UI', sans-serif";
// The saved image keeps the music player's light colours in both themes, so saved PNGs all look alike.
const IMAGE_COLORS = {
    background: "rgb(245 248 247)",
    waveBack: "rgb(233 240 238)",
    wave: "rgb(49 94 85)",
    time: "rgb(138 153 158)"
};
const IMAGE_MARGIN = 40;

const $ = id => /** @type {HTMLElement} */ (document.getElementById(id));
const canvas = /** @type {HTMLCanvasElement} */ ($("canvas"));
const fileInput = /** @type {HTMLInputElement} */ ($("file-input"));
const saveButton = /** @type {HTMLButtonElement} */ ($("save"));
const fitButton = /** @type {HTMLButtonElement} */ ($("fit"));

/** Each setting: its slider and how its value reads. */
const SETTINGS = {
    width: { input: /** @type {HTMLInputElement} */ ($("width")), format: value => `${value} px` },
    wave: { input: /** @type {HTMLInputElement} */ ($("wave")), format: value => `${value} px` }
};

/** @type {Record<keyof SETTINGS, number>} */
const settings = { width: 1600, wave: 90 };
try {
    const { width, wave } = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}");
    Object.assign(settings, width && { width }, wave && { wave });
} catch {
    // Unreadable settings: keep the defaults.
}

/**
 * @typedef {{ name: string, samples: Float32Array, sampleRate: number, duration: number, peak: number,
 *     blockMin: Float32Array, blockMax: Float32Array }} Audio
 */
/** @type {Audio | null} */
let audio = null;
let loading = false;
/** The part of the song the preview shows, in seconds. */
const view = { start: 0, end: 0 };

/**
 * "1:05", or with decimals "1:05.25".
 * @param {number} seconds
 */
function clock(seconds, decimals = 0) {
    const whole = Math.floor(seconds + 1e-9);
    const fraction = decimals ? Math.max(0, seconds - whole).toFixed(decimals).slice(1) : "";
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
    $("preview").classList.toggle("loaded", state === "none");
    for (const id of ["hint", "zoom", "fit"]) {
        $(id).hidden = state !== "none";
    }
}

/** @param {File} file */
async function openFile(file) {
    if (loading) {
        return;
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
        const blocks = Math.ceil(samples.length / BLOCK);
        const blockMin = new Float32Array(blocks);
        const blockMax = new Float32Array(blocks);
        let peak = 0;
        for (let b = 0; b < blocks; b++) {
            let min = 0;
            let max = 0;
            const end = Math.min(samples.length, (b + 1) * BLOCK);
            for (let i = b * BLOCK; i < end; i++) {
                const value = samples[i];
                if (value < min) {
                    min = value;
                } else if (value > max) {
                    max = value;
                }
            }
            blockMin[b] = min;
            blockMax[b] = max;
            peak = Math.max(peak, max, -min);
        }
        const duration = samples.length / buffer.sampleRate;
        audio = { name: file.name.replace(/\.[^.]+$/, ""), samples, sampleRate: buffer.sampleRate, duration, peak: peak || 1, blockMin, blockMax };
        view.start = 0;
        view.end = duration;
        $("file-name").textContent = audio.name;
        $("file-duration").textContent = clock(duration);
        $("file").hidden = false;
        $("file").title = file.name;
        showState("none");
        saveButton.disabled = false;
        drawPreview();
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
}

/**
 * Draws the waveform of `start`–`end` seconds into a box of the canvas.
 * @param {CanvasRenderingContext2D} ctx
 * @param {Audio} audio
 * @param {{ x: number, y: number, width: number, height: number }} box
 */
function drawWave(ctx, audio, box, start, end, color) {
    const { samples, sampleRate, peak, blockMin, blockMax } = audio;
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

    // One bar per pixel column, from the lowest to the highest sample in it.
    const useBlocks = perPixel >= BLOCK * 2;
    for (let x = 0; x < box.width; x++) {
        const from = Math.max(0, Math.floor(first + x * perPixel));
        // Up to and including the next column's first sample, so neighbouring bars join up.
        const to = Math.min(samples.length, Math.floor(first + (x + 1) * perPixel) + 1);
        if (from >= to) {
            continue;
        }
        let min = Infinity;
        let max = -Infinity;
        if (useBlocks) {
            const lastBlock = Math.min(blockMin.length, Math.ceil(to / BLOCK));
            for (let b = Math.floor(from / BLOCK); b < lastBlock; b++) {
                min = Math.min(min, blockMin[b]);
                max = Math.max(max, blockMax[b]);
            }
        } else {
            for (let i = from; i < to; i++) {
                const value = samples[i];
                if (value < min) {
                    min = value;
                } else if (value > max) {
                    max = value;
                }
            }
        }
        const y1 = mid - max * scale;
        const y2 = mid - min * scale;
        ctx.fillRect(box.x + x, y1, 1, Math.max(1, y2 - y1));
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

/** Theme colour from the page's CSS variables. */
function themeColor(name) {
    return `rgb(${getComputedStyle(document.documentElement).getPropertyValue(`--${name}`).trim()})`;
}

function drawPreview() {
    if (!audio || canvas.hidden) {
        return;
    }
    // As tall as the saved image's wave, with the ruler under it.
    const pad = 12;
    canvas.style.height = `${pad + settings.wave + RULER_HEIGHT}px`;
    const ratio = window.devicePixelRatio || 1;
    const width = Math.round(canvas.clientWidth * ratio);
    const height = Math.round(canvas.clientHeight * ratio);
    if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
    }
    const ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext("2d"));
    const box = { x: pad * ratio, y: pad * ratio, width: width - pad * 2 * ratio, height: settings.wave * ratio };
    ctx.fillStyle = themeColor("field");
    ctx.fillRect(0, 0, width, height);
    drawWave(ctx, audio, box, view.start, view.end, themeColor("primary"));
    drawRuler(ctx, box, view.start, view.end, themeColor("faint"), ratio);

    const zoom = audio.duration / (view.end - view.start);
    $("zoom").textContent = zoom < 1.05 ? "" : `×${zoom < 10 ? zoom.toFixed(1) : Math.round(zoom)}`;
    fitButton.disabled = zoom < 1.0001;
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

canvas.addEventListener("wheel", event => {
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
}, { passive: false });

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
canvas.addEventListener("pointerup", () => {
    drag = null;
});
canvas.addEventListener("dblclick", fit);
fitButton.addEventListener("click", fit);
document.addEventListener("keydown", event => {
    if (event.key === "Escape") {
        fit();
    }
});
new ResizeObserver(schedulePreview).observe(canvas);
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", schedulePreview);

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
    drawWave(ctx, audio, box, 0, audio.duration, IMAGE_COLORS.wave);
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
        schedulePreview();
    });
    input.addEventListener("wheel", event => {
        event.preventDefault();
        input.value = String(Number(input.value) + (event.deltaY < 0 ? step : -step));
        input.dispatchEvent(new Event("input"));
    }, { passive: false });
}

const pickFile = () => {
    if (!loading) {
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

document.addEventListener("dragover", event => {
    event.preventDefault();
    document.body.classList.add("dragging");
});
document.addEventListener("dragleave", event => {
    if (!event.relatedTarget) {
        document.body.classList.remove("dragging");
    }
});
document.addEventListener("drop", event => {
    event.preventDefault();
    document.body.classList.remove("dragging");
    const file = event.dataTransfer?.files[0];
    if (file) {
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
