const STAMP = /\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g;
const LRC_TAG = /^\[(?:ar|ti|al|au|by|re|ve|length|offset|la|id|#):[^\]]*\]$/i;

// Splits lyrics into lines. Text in LRC format ("[01:23.45] line") becomes synced: each line gets a start time in seconds.
export function parseLyrics(text) {
  const raw = String(text ?? "").replace(/\r\n?/g, "\n").trim();
  if (!raw) return { synced: false, lines: [] };
  const rows = raw.split("\n");
  const offsetTag = raw.match(/^\[offset:\s*([+-]?\d+)\s*\]$/im);
  const offset = offsetTag ? Number(offsetTag[1]) / 1000 : 0;
  const timed = [];
  let stamped = 0;
  for (const row of rows) {
    const stamps = [...row.matchAll(STAMP)];
    if (!stamps.length) continue;
    stamped++;
    const textPart = row.replace(STAMP, "").trim();
    for (const [, minutes, seconds] of stamps) {
      timed.push({ time: Math.max(0, Number(minutes) * 60 + Number(seconds.replace(":", ".")) + offset), text: textPart });
    }
  }
  const content = rows.filter(row => row.trim() && !LRC_TAG.test(row.trim()));
  if (stamped && stamped >= content.length / 2) {
    return { synced: true, lines: timed.sort((a, b) => a.time - b.time) };
  }
  return { synced: false, lines: rows.map(row => ({ time: null, text: row.trim() })) };
}

// A .lyrics.json file, as the lyrics editor (tools/lyrics-editor.html) saves it: lines in reading order, each with a start
// and an end, and groups (headed sections like "Verse 1") and empty lines between them, which have no time:
//   { "format": "lyrics", "version": 2, "items": [{ "group": "Verse 1" }, { "start": 29.5, "end": 33.1, "text": "…" }, { "blank": true }, …] }
// Returns the timed lines, each with the groups and empty lines above it in `before`, or null when the text isn't such a
// file. A line that overlaps the one before it is moved to start after it, and dropped if that leaves under 0.1 s;
// what was above a dropped line stays, above the next one. Groups and empty lines after the last line are left out.
export function readLyricsFile(text) {
  let file;
  try {
    file = JSON.parse(text);
  } catch {
    return null;
  }
  if (file?.format !== "lyrics" || file.version !== 2 || !Array.isArray(file.items)) return null;
  const lines = [];
  let before = [];
  for (const item of file.items) {
    if (typeof item?.group === "string") before.push({ group: item.group });
    else if (item?.blank === true) before.push({ blank: true });
    else if (Number.isFinite(item?.start) && Number.isFinite(item?.end) && typeof item?.text === "string") {
      const start = Math.max(item.start, lines.at(-1)?.end ?? 0);
      if (item.end - start < 0.1) continue;
      lines.push(before.length ? { start, end: item.end, text: item.text, before } : { start, end: item.end, text: item.text });
      before = [];
    }
  }
  return lines;
}

// A .lyrics.json file as synced lines like parseLyrics gives, keeping each line's end and what's above it.
export function parseLyricsFile(text) {
  const lines = readLyricsFile(text);
  if (!lines?.length) return { synced: false, lines: [] };
  return { synced: true, lines: lines.map(({ start, end, text, before }) => (before ? { time: start, end, text, before } : { time: start, end, text })) };
}

// Text files may be UTF-8, UTF-16 (with BOM) or a legacy Windows code page; this picks the right decoding.
export function decodeText(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

// Lyrics files next to a track share its base name. Only the chosen format is looked for (no fallback between them).
// Adding a format is one entry here; `parse` turns the file's text into { synced, lines } like parseLyrics.
export const LYRICS_FORMATS = [
  // Made with the lyrics editor, which edits it; the tag editor leaves it alone.
  { id: "json", extension: ".lyrics.json", parse: parseLyricsFile, editable: false },
  { id: "lrc", extension: ".lrc", parse: parseLyrics },
  { id: "txt", extension: ".txt", parse: parseLyrics }
];
export const DEFAULT_LYRICS_FORMAT = "lrc";

export function lyricsFormat(id) {
  return LYRICS_FORMATS.find(format => format.id === id) ?? LYRICS_FORMATS.find(format => format.id === DEFAULT_LYRICS_FORMAT);
}

// Whether a file name has the extension of a lyrics format.
export function isLyricsFile(name, formats = LYRICS_FORMATS) {
  const lower = name.toLowerCase();
  return formats.some(format => lower.endsWith(format.extension));
}

// Where the time marker sits in timed lyrics, in pixels: through a line from its top to its bottom while it plays, across
// the space to the next line while nothing is sung (so it slows down where lines are far apart in time), down from
// `first` before the first line and on to `last` after the last one. Lines that follow each other with no time between
// them (e.g. across a group heading) still get a short, fast move from one to the next rather than a jump.
// spans: one per line, in order: { start, end, top, bottom }.
// Shortest time (seconds) the time marker takes to move from one line to the next.
const LYRIC_MARKER_MOVE = 0.25;

export function lyricMarkerTop(spans, time, duration, first, last) {
  const end = Math.max(Number.isFinite(duration) ? duration : 0, spans.at(-1)?.end ?? 0);
  const knots = [[0, first], ...spans.flatMap((span, i) => {
    const next = spans[i + 1];
    const leave = next ? Math.max(span.start, Math.min(span.end, next.start - LYRIC_MARKER_MOVE)) : span.end;
    return [[span.start, span.top], [leave, span.bottom]];
  }), [end, last]];
  for (let i = 1; i < knots.length; i++) {
    const [t1, y1] = knots[i];
    if (time > t1) continue;
    const [t0, y0] = knots[i - 1];
    return t1 > t0 ? y0 + ((time - t0) / (t1 - t0)) * (y1 - y0) : y1;
  }
  return last;
}

// A lyrics file's name without its format's extension, lowercased, to match it to a track ("Song.lyrics.json" → "song").
export function lyricsBaseName(name, formats = LYRICS_FORMATS) {
  const lower = name.toLocaleLowerCase();
  const format = formats.find(item => lower.endsWith(item.extension));
  return format ? lower.slice(0, -format.extension.length) : lower.replace(/\.[^.]*$/, "");
}

// A lyrics offset in seconds, kept to tenths so repeated steps don't drift (0.1 + 0.2…).
export function roundOffset(seconds) {
  const value = Math.round((Number(seconds) || 0) * 10) / 10;
  return Object.is(value, -0) ? 0 : value;
}

// "+1.5 s", "−0.5 s" or "±0.0 s".
export function formatOffset(seconds) {
  const value = roundOffset(seconds);
  return `${value > 0 ? "+" : value < 0 ? "−" : "±"}${Math.abs(value).toFixed(1)} s`;
}

// Index of the synced line playing at `time`, or -1 before the first line, and after a line's end when it has one.
export function activeLyricIndex(lines, time) {
  let index = -1;
  for (let i = 0; i < lines.length && lines[i].time <= time; i++) index = i;
  return index >= 0 && lines[index].end !== undefined && time >= lines[index].end ? -1 : index;
}
