// Track loudness for loudness matching: the integrated loudness of ITU-R BS.1770 (LUFS, as in EBU R128 and
// ReplayGain 2) and the sample peak, from a decoded file. Each track is then played at one fixed gain that brings it to
// the same loudness; nothing within a track changes.

// Where every track is brought to. Low enough that most tracks are turned down rather than up (ReplayGain 2's reference).
export const TARGET_LUFS = -18;

const BLOCK_SECONDS = 0.4;
const STEP_SECONDS = 0.1;
const ABSOLUTE_GATE = -70;
const RELATIVE_GATE = -10;

// The K-weighting filter (a high shelf, then a high-pass) for any sample rate, as two biquads [b0, b1, b2, a1, a2].
function kWeighting(sampleRate) {
  const shelfK = Math.tan(Math.PI * 1681.974450955533 / sampleRate);
  const shelfQ = 0.7071752369554196;
  const vh = 10 ** (3.999843853973347 / 20);
  const vb = vh ** 0.4996667741545416;
  const shelfA0 = 1 + shelfK / shelfQ + shelfK * shelfK;
  const passK = Math.tan(Math.PI * 38.13547087602444 / sampleRate);
  const passQ = 0.5003270373238773;
  const passA0 = 1 + passK / passQ + passK * passK;
  return [
    [(vh + vb * shelfK / shelfQ + shelfK * shelfK) / shelfA0, 2 * (shelfK * shelfK - vh) / shelfA0, (vh - vb * shelfK / shelfQ + shelfK * shelfK) / shelfA0, 2 * (shelfK * shelfK - 1) / shelfA0, (1 - shelfK / shelfQ + shelfK * shelfK) / shelfA0],
    [1, -2, 1, 2 * (passK * passK - 1) / passA0, (1 - passK / passQ + passK * passK) / passA0]
  ];
}

// The K-weighted energy of one channel in consecutive 100 ms steps (sums of squares).
function stepEnergies(samples, sampleRate, filters) {
  const stepLength = Math.round(sampleRate * STEP_SECONDS);
  const energies = new Float64Array(Math.floor(samples.length / stepLength));
  const [[s0, s1, s2, s3, s4], [p0, p1, p2, p3, p4]] = filters;
  // Previous inputs (x) and outputs (y) of each filter; the high-pass's input is the shelf's output.
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0, z1 = 0, z2 = 0;
  for (let step = 0, i = 0; step < energies.length; step++) {
    let sum = 0;
    for (const end = i + stepLength; i < end; i++) {
      const x = samples[i];
      const y = s0 * x + s1 * x1 + s2 * x2 - s3 * y1 - s4 * y2;
      const z = p0 * y + p1 * y1 + p2 * y2 - p3 * z1 - p4 * z2;
      x2 = x1; x1 = x;
      y2 = y1; y1 = y;
      z2 = z1; z1 = z;
      sum += z * z;
    }
    energies[step] = sum;
  }
  return energies;
}

/**
 * Integrated loudness (LUFS) and sample peak (linear, 0-1+) of decoded audio. A mono file counts as playing on both
 * speakers. Loudness is -Infinity for silence or audio shorter than one 400 ms block.
 * @param {Float32Array[]} channels
 * @param {number} sampleRate
 * @returns {{ loudness: number, peak: number }}
 */
export function measureLoudness(channels, sampleRate) {
  let peak = 0;
  for (const samples of channels) {
    for (let i = 0; i < samples.length; i++) {
      const value = Math.abs(samples[i]);
      if (value > peak) peak = value;
    }
  }
  const filters = kWeighting(sampleRate);
  const stepLength = Math.round(sampleRate * STEP_SECONDS);
  const perBlock = Math.round(BLOCK_SECONDS / STEP_SECONDS);
  const weight = channels.length === 1 ? 2 : 1;
  const steps = channels.map(samples => stepEnergies(samples, sampleRate, filters));
  const stepCount = Math.min(...steps.map(energies => energies.length));
  // Each 400 ms block (overlapping by 75%) as mean power over its channels.
  const blocks = [];
  for (let first = 0; first + perBlock <= stepCount; first++) {
    let power = 0;
    for (const energies of steps) {
      for (let step = first; step < first + perBlock; step++) power += energies[step];
    }
    blocks.push(power * weight / (perBlock * stepLength));
  }
  const loudnessOf = power => -0.691 + 10 * Math.log10(power);
  const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;
  const audible = blocks.filter(power => loudnessOf(power) > ABSOLUTE_GATE);
  if (!audible.length) return { loudness: -Infinity, peak };
  const relativeGate = loudnessOf(mean(audible)) + RELATIVE_GATE;
  const gated = audible.filter(power => loudnessOf(power) > relativeGate);
  return { loudness: loudnessOf(mean(gated)), peak };
}

/**
 * The gain that moves a track toward the target loudness: all the way at strength 1, half the distance (in dB) at 0.5,
 * not at all at 0. Held back so its loudest sample doesn't clip; 1 for silence.
 * @param {{ loudness: number, peak: number }} measured
 * @param {number} strength 0-1
 * @param {number} [target]
 */
export function normalizationGain({ loudness, peak }, strength, target = TARGET_LUFS) {
  if (!Number.isFinite(loudness) || strength <= 0) return 1;
  const gain = 10 ** (strength * (target - loudness) / 20);
  return peak > 0 ? Math.min(gain, Math.max(1, 1 / peak)) : gain;
}
