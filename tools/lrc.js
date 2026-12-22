// Lines to and from LRC. LRC only has start times: a line ends where the next one starts, so a gap after a line is
// written as an empty timed line ("[00:12.50]"), which also reads back as the end of the line before it.

import { parseLyrics } from "../src/lyrics.js";

/** Length given to the last line of an imported file, in seconds (less when the song ends sooner). */
const LAST_LENGTH = 3;
/** Shortest line kept on import, in seconds. */
const MIN_LENGTH = 0.1;

/** @typedef {{ start: number, end: number, text: string }} Line */

/** "01:05.25" @param {number} time */
function stamp(time) {
    const hundredths = Math.max(0, Math.round(time * 100));
    const minutes = Math.floor(hundredths / 6000);
    const seconds = (hundredths % 6000) / 100;
    return `${String(minutes).padStart(2, "0")}:${seconds.toFixed(2).padStart(5, "0")}`;
}

/** @param {Line[]} lines sorted by start */
export function toLrc(lines) {
    const rows = [];
    lines.forEach((line, i) => {
        rows.push(`[${stamp(line.start)}] ${line.text}`.trimEnd());
        const next = lines[i + 1];
        if (!next || next.start - line.end >= 0.01) {
            rows.push(`[${stamp(line.end)}]`);
        }
    });
    return rows.join("\n") + "\n";
}

/**
 * The timed lines of an LRC file, or null when it has none.
 * @param {string} text @param {number} duration of the song, in seconds
 * @returns {Line[] | null}
 */
export function fromLrc(text, duration) {
    const { synced, lines: timed } = parseLyrics(text);
    if (!synced) {
        return null;
    }
    /** @type {Line[]} */
    const lines = [];
    timed.forEach((item, i) => {
        const start = Math.min(item.time, duration);
        const end = Math.min(timed[i + 1]?.time ?? start + LAST_LENGTH, duration);
        if (item.text && end - start >= MIN_LENGTH) {
            lines.push({ start, end, text: item.text });
        }
    });
    return lines;
}
