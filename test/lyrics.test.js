import test from "node:test";
import assert from "node:assert/strict";
import { activeLyricIndex, decodeText, DEFAULT_LYRICS_FORMAT, formatOffset, isLyricsFile, lyricsBaseName, lyricsFormat, parseLyrics, parseLyricsFile, readLyricsFile, roundOffset, lyricMarkerTop } from "../src/lyrics.js";

test("plain lyrics keep their lines, including blank stanza breaks", () => {
  assert.deepEqual(parseLyrics("One\r\nTwo\n\nThree"), {
    synced: false,
    lines: [{ time: null, text: "One" }, { time: null, text: "Two" }, { time: null, text: "" }, { time: null, text: "Three" }]
  });
  assert.deepEqual(parseLyrics("  "), { synced: false, lines: [] });
  assert.deepEqual(parseLyrics(null), { synced: false, lines: [] });
});

test("LRC lyrics become synced lines sorted by time, with repeated stamps, offsets and header tags", () => {
  const result = parseLyrics("[ar:Someone]\n[offset:+500]\n[00:10.50]First\n[01:02.00][00:05]Chorus\n[00:20.25] Last ");
  assert.equal(result.synced, true);
  assert.deepEqual(result.lines, [
    { time: 5.5, text: "Chorus" },
    { time: 11, text: "First" },
    { time: 20.75, text: "Last" },
    { time: 62.5, text: "Chorus" }
  ]);
});

test("a stray timestamp in plain lyrics doesn't make them synced", () => {
  assert.equal(parseLyrics("Verse one\nVerse two\nVerse three\n[00:10] odd").synced, false);
});

test("finds the line playing at a given time", () => {
  const lines = [{ time: 5 }, { time: 10 }, { time: 20 }];
  assert.equal(activeLyricIndex(lines, 0), -1);
  assert.equal(activeLyricIndex(lines, 5), 0);
  assert.equal(activeLyricIndex(lines, 19.9), 1);
  assert.equal(activeLyricIndex(lines, 300), 2);
});

test("a line with an end stops playing there, until the next one starts", () => {
  const lines = [{ time: 5, end: 8 }, { time: 10, end: 12 }];
  assert.equal(activeLyricIndex(lines, 7.9), 0);
  assert.equal(activeLyricIndex(lines, 8), -1);
  assert.equal(activeLyricIndex(lines, 10), 1);
  assert.equal(activeLyricIndex(lines, 12), -1);
});

test("a .lyrics.json file gives its lines with the groups and empty lines above them", () => {
  const file = JSON.stringify({ format: "lyrics", version: 2, items: [
    { group: "Verse 1" },
    { start: 1, end: 2, text: "One" },
    { blank: true },
    { start: 2, end: 3, text: "Two" },
    { group: "Outro" }
  ] });
  assert.deepEqual(readLyricsFile(file), [
    { start: 1, end: 2, text: "One", before: [{ group: "Verse 1" }] },
    { start: 2, end: 3, text: "Two", before: [{ blank: true }] }
  ]);
  assert.deepEqual(parseLyricsFile(file), { synced: true, lines: [
    { time: 1, end: 2, text: "One", before: [{ group: "Verse 1" }] },
    { time: 2, end: 3, text: "Two", before: [{ blank: true }] }
  ] });
});

test("a .lyrics.json line that overlaps the one before starts after it, or goes, leaving its group to the next", () => {
  const file = JSON.stringify({ format: "lyrics", version: 2, items: [
    { start: 1, end: 5, text: "A" },
    { group: "Chorus" },
    { start: 2, end: 5.05, text: "Hidden" },
    { start: 4, end: 7, text: "B" },
    { start: "x", end: 9, text: "Bad" }
  ] });
  assert.deepEqual(readLyricsFile(file), [
    { start: 1, end: 5, text: "A" },
    { start: 5, end: 7, text: "B", before: [{ group: "Chorus" }] }
  ]);
});

test("text that isn't a .lyrics.json file reads as no lyrics", () => {
  assert.equal(readLyricsFile("[00:01.00] LRC"), null);
  assert.equal(readLyricsFile(JSON.stringify({ format: "lyrics", version: 1, lines: [] })), null);
  assert.equal(readLyricsFile(JSON.stringify({ format: "other", version: 2, items: [] })), null);
  assert.deepEqual(parseLyricsFile("nope"), { synced: false, lines: [] });
});

test("decodes text files as UTF-8, UTF-16 with BOM, or Windows-1252", () => {
  assert.equal(decodeText(new TextEncoder().encode("\ufeffCafé")), "Café");
  assert.equal(decodeText(new Uint8Array([0xff, 0xfe, 0x48, 0x00, 0xe9, 0x00])), "Hé");
  assert.equal(decodeText(new Uint8Array([0xfe, 0xff, 0x00, 0x48, 0x00, 0xe9])), "Hé");
  assert.equal(decodeText(new Uint8Array([0x43, 0x61, 0x66, 0xe9])), "Café");
});

test("lyrics formats are looked up by id, falling back to the default for unknown or missing ids", () => {
  assert.equal(lyricsFormat("txt").extension, ".txt");
  assert.equal(lyricsFormat("lrc").extension, ".lrc");
  assert.equal(lyricsFormat("json").extension, ".lyrics.json");
  assert.equal(lyricsFormat("nope").id, DEFAULT_LYRICS_FORMAT);
  assert.equal(lyricsFormat(null).id, DEFAULT_LYRICS_FORMAT);
});

test("lyrics files are recognised by any format's extension, case-insensitively", () => {
  assert.equal(isLyricsFile("05 - Clocks.lrc"), true);
  assert.equal(isLyricsFile("05 - Clocks.TXT"), true);
  assert.equal(isLyricsFile("05 - Clocks.txt2"), false);
  assert.equal(isLyricsFile("playlists.json"), false);
  assert.equal(isLyricsFile("05 - Clocks.lyrics.json"), true);
});

test("a lyrics file's base name drops its whole format extension, to match the track", () => {
  assert.equal(lyricsBaseName("05 - Clocks.lyrics.json"), "05 - clocks");
  assert.equal(lyricsBaseName("05 - Clocks.LRC"), "05 - clocks");
  assert.equal(lyricsBaseName("05 - Clocks.txt"), "05 - clocks");
});

test("lyrics offsets round to tenths without drift and read with a sign", () => {
  assert.equal(roundOffset(0.1 + 0.2), 0.3);
  assert.equal(roundOffset(-0.04), 0);
  assert.equal(roundOffset("nope"), 0);
  assert.equal(formatOffset(1.5), "+1.5 s");
  assert.equal(formatOffset(-0.5), "−0.5 s");
  assert.equal(formatOffset(0), "±0.0 s");
});

test("the time marker runs through a line while it plays and across the gap to the next", () => {
  const spans = [{ start: 10, end: 20, top: 0, bottom: 40 }, { start: 30, end: 40, top: 40, bottom: 80 }];
  assert.equal(lyricMarkerTop(spans, 0, 100, 0, 200), 0);
  assert.equal(lyricMarkerTop(spans, 15, 100, 0, 200), 20);
  assert.equal(lyricMarkerTop(spans, 25, 100, 0, 200), 40);
  assert.equal(lyricMarkerTop(spans, 35, 100, 0, 200), 60);
  assert.equal(lyricMarkerTop(spans, 70, 100, 0, 200), 140);
  assert.equal(lyricMarkerTop(spans, 500, 100, 0, 200), 200);
  assert.equal(lyricMarkerTop(spans, 45, NaN, 0, 200), 200);
});

test("the time marker moves quickly, not instantly, between lines with no time between them", () => {
  const spans = [{ start: 10, end: 20, top: 0, bottom: 40 }, { start: 20, end: 30, top: 100, bottom: 140 }];
  assert.equal(lyricMarkerTop(spans, 19.75, 100, 0, 200), 40);
  assert.equal(lyricMarkerTop(spans, 19.875, 100, 0, 200), 70);
  assert.equal(lyricMarkerTop(spans, 20, 100, 0, 200), 100);
});
