import test from "node:test";
import assert from "node:assert/strict";
import { measureLoudness, normalizationGain, TARGET_LUFS } from "../src/loudness.js";

const RATE = 48000;

function sine(seconds, amplitude, frequency = 997) {
  const samples = new Float32Array(Math.round(seconds * RATE));
  for (let i = 0; i < samples.length; i++) samples[i] = amplitude * Math.sin(2 * Math.PI * frequency * i / RATE);
  return samples;
}

const near = (actual, expected, tolerance = 0.1) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not within ${tolerance} of ${expected}`);

test("a full-scale 1 kHz tone on one channel measures -3.01 LUFS (the BS.1770 reference)", () => {
  const { loudness, peak } = measureLoudness([sine(5, 1), new Float32Array(5 * RATE)], RATE);
  near(loudness, -3.01);
  near(peak, 1, 0.001);
});

test("halving the level lowers loudness by 6 dB", () => {
  const full = measureLoudness([sine(5, 1), sine(5, 1)], RATE).loudness;
  const half = measureLoudness([sine(5, 0.5), sine(5, 0.5)], RATE).loudness;
  near(full - half, 6.02, 0.05);
});

test("a mono file measures as if it played on both speakers", () => {
  const mono = measureLoudness([sine(5, 0.5)], RATE).loudness;
  const dual = measureLoudness([sine(5, 0.5), sine(5, 0.5)], RATE).loudness;
  near(mono, dual, 0.01);
});

test("silence around the music doesn't lower its loudness", () => {
  const tone = sine(5, 0.5);
  const padded = new Float32Array(15 * RATE);
  padded.set(tone, 5 * RATE);
  // Averaged in, two thirds silence would lower it by 4.8 dB; only the blocks straddling the edges count a little.
  near(measureLoudness([padded, padded], RATE).loudness, measureLoudness([tone, tone], RATE).loudness, 0.5);
});

test("silence has no loudness", () => {
  assert.equal(measureLoudness([new Float32Array(RATE)], RATE).loudness, -Infinity);
});

test("the gain brings a track to the target", () => {
  near(20 * Math.log10(normalizationGain({ loudness: -8, peak: 1 }, 1)), TARGET_LUFS + 8, 1e-9);
  near(20 * Math.log10(normalizationGain({ loudness: -24, peak: 0.1 }, 1)), TARGET_LUFS + 24, 1e-9);
});

test("a lower strength moves a track part of the way", () => {
  near(20 * Math.log10(normalizationGain({ loudness: TARGET_LUFS + 8, peak: 1 }, 0.5)), -4, 1e-9);
  assert.equal(normalizationGain({ loudness: TARGET_LUFS + 8, peak: 1 }, 0), 1);
});

test("a quiet track isn't raised past clipping", () => {
  assert.equal(normalizationGain({ loudness: -30, peak: 0.5 }, 1), 2);
});

test("silence keeps its level", () => {
  assert.equal(normalizationGain({ loudness: -Infinity, peak: 0 }, 1), 1);
});
