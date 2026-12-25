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
// milliseconds. Version 1 files (timed lines only, in "lines") still open.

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
 * The lines of a lyrics file, or null when the text isn't one. Lines are kept within the song and kept from
 * overlapping; unreadable items are skipped, and so are groups and empty lines after the last line.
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
    if (file?.format !== FORMAT) {
        return null;
    }
    const items = file.version === 2 ? file.items : file.version === 1 ? file.lines : null;
    if (!Array.isArray(items)) {
        return null;
    }
    /** @type {Line[]} */
    const lines = [];
    /** @type {Item[]} groups and empty lines waiting for the line below them */
    let before = [];
    for (const item of items) {
        if (typeof item?.group === "string") {
            before.push({ group: item.group });
        } else if (item?.blank === true) {
            before.push({ blank: true });
        } else if (Number.isFinite(item?.start) && Number.isFinite(item?.end) && typeof item?.text === "string") {
            const start = Math.max(item.start, lines.at(-1)?.end ?? 0);
            const end = Math.min(item.end, duration);
            // A line out of order or too short is dropped; what was above it stays, above the next line.
            if (end - start >= MIN_LENGTH) {
                lines.push(before.length ? { start, end, text: item.text, before } : { start, end, text: item.text });
                before = [];
            }
        }
    }
    return lines;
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
