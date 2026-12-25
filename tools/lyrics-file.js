// The tool's own lyrics file: JSON with timed lines, each with an end time (which LRC can't hold).
//
//     { "format": "lyrics", "version": 1, "lines": [{ "start": 29.78, "end": 33.7, "text": "The lights go out" }] }
//
// Times are seconds, rounded to milliseconds. Everything else (plain text, LRC) is made from the lines.

const FORMAT = "lyrics";
const VERSION = 1;
/** Shortest line kept when opening, in seconds. */
const MIN_LENGTH = 0.1;

/** @typedef {{ start: number, end: number, text: string }} Line */

/** @param {number} time */
const round = time => Math.round(time * 1000) / 1000;

/** @param {Line[]} lines sorted by start */
export function toLyricsFile(lines) {
    // One line of lyrics per line of the file, so it reads (and diffs) like the lyrics.
    const rows = lines.map(line => "        " + JSON.stringify({ start: round(line.start), end: round(line.end), text: line.text }));
    return `{\n    "format": "${FORMAT}",\n    "version": ${VERSION},\n    "lines": [\n${rows.join(",\n")}\n    ]\n}\n`;
}

/**
 * The lines of a lyrics file, or null when the text isn't one. Lines are sorted, kept within the song and kept from
 * overlapping; unreadable ones are skipped.
 * @param {string} text @param {number} duration of the song, in seconds
 * @returns {Line[] | null}
 */
export function fromLyricsFile(text, duration) {
    let file;
    try {
        file = JSON.parse(text);
    } catch {
        return null;
    }
    if (file?.format !== FORMAT || file.version !== VERSION || !Array.isArray(file.lines)) {
        return null;
    }
    const valid = file.lines
        .filter(line => Number.isFinite(line?.start) && Number.isFinite(line?.end) && typeof line?.text === "string")
        .sort((a, b) => a.start - b.start);
    /** @type {Line[]} */
    const lines = [];
    for (const line of valid) {
        const start = Math.max(line.start, lines.at(-1)?.end ?? 0);
        const end = Math.min(line.end, duration);
        if (end - start >= MIN_LENGTH) {
            lines.push({ start, end, text: line.text });
        }
    }
    return lines;
}
