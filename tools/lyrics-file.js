// The tool's own lyrics file: JSON with the lyrics in reading order, like a plain lyrics text. Each item is a timed
// line, the heading of a group (a section, like "Verse 1") or an empty line:
//
//     { "format": "lyrics", "version": 2, "items": [
//         {"group":"Verse 1"},
//         {"start":29.78,"end":33.7,"text":"The lights go out"},
//         {"blank":true},
//         ...
//     ] }
//
// Groups and empty lines have no time; they belong above the next timed line. Times are seconds, rounded to
// milliseconds.

import { readLyricsFile } from "../src/lyrics.js";

const FORMAT = "lyrics";
const VERSION = 2;
/** Shortest line kept when opening, in seconds. */
const MIN_LENGTH = 0.1;

/** @typedef {import("./track.js").Line} Line */
/** @typedef {import("./track.js").Item} Item */

/** @param {number} time */
const round = time => Math.round(time * 1000) / 1000;

/** @param {Line[]} lines sorted by start */
export function toLyricsFile(lines) {
    const items = lines.flatMap(line => [
        ...(line.before ?? []),
        { start: round(line.start), end: round(line.end), text: line.text }
    ]);
    // One item per line of the file, so it reads (and diffs) like the lyrics.
    const rows = items.map(item => "        " + JSON.stringify(item));
    return `{\n    "format": "${FORMAT}",\n    "version": ${VERSION},\n    "items": [\n${rows.join(",\n")}\n    ]\n}\n`;
}

/**
 * The lines of a lyrics file, or null when the text isn't one. The music player reads the same files, so the reading is
 * shared (src/lyrics.js); here lines are also kept within the song.
 * @param {string} text @param {number} duration of the song, in seconds
 * @returns {Line[] | null}
 */
export function fromLyricsFile(text, duration) {
    const lines = readLyricsFile(text);
    if (!lines) {
        return null;
    }
    // A line past the end of the song is shortened, or dropped if too little is left; what was above it moves down.
    /** @type {Line[]} */
    const kept = [];
    /** @type {Item[]} */
    let carried = [];
    for (const line of lines) {
        const before = [...carried, ...(line.before ?? [])];
        const end = Math.min(line.end, duration);
        if (end - line.start < MIN_LENGTH) {
            carried = before;
            continue;
        }
        kept.push(before.length ? { start: line.start, end, text: line.text, before } : { start: line.start, end, text: line.text });
        carried = [];
    }
    return kept;
}

/**
 * The lyrics as plain text, like a lyrics site shows them: a group's name in brackets on its own line, a blank line
 * between stanzas and before each group. Lines without text are left out.
 * @param {Line[]} lines
 */
export function toPlainText(lines) {
    /** @type {string[]} */
    const rows = [];
    const blank = () => {
        if (rows.length && rows.at(-1) !== "") {
            rows.push("");
        }
    };
    for (const line of lines) {
        for (const item of line.before ?? []) {
            blank();
            if ("group" in item && item.group) {
                rows.push(`[${item.group}]`);
            }
        }
        if (line.text.trim()) {
            rows.push(line.text.trim());
        }
    }
    while (rows.at(-1) === "") {
        rows.pop();
    }
    return rows.join("\n") + "\n";
}
