// Decodes a track and measures where real audio starts/ends (to skip silence)
// plus a loudness scalar so switching tracks doesn't jump in volume.

async function decodeTrack(filePath, ctx) {
  const url = window.campmix.toFileUrl(filePath);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Не удалось прочитать файл: ${filePath}`);
  const arrayBuffer = await res.arrayBuffer();
  const audioCtx = ctx || getSharedDecodeContext();
  return audioCtx.decodeAudioData(arrayBuffer.slice(0));
}

let _decodeCtx = null;
function getSharedDecodeContext() {
  if (!_decodeCtx) _decodeCtx = new (window.AudioContext || window.webkitAudioContext)();
  return _decodeCtx;
}

function analyzeBuffer(audioBuffer) {
  const sr = audioBuffer.sampleRate;
  const ch0 = audioBuffer.getChannelData(0);
  const ch1 = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : null;
  const len = ch0.length;
  const windowSize = Math.max(1, Math.floor(sr * 0.05)); // ~50ms windows
  const threshold = 0.02;

  const sampleAt = (i) => (ch1 ? (ch0[i] + ch1[i]) / 2 : ch0[i]);

  function rmsWindow(start) {
    const end = Math.min(len, start + windowSize);
    let sum = 0;
    for (let s = start; s < end; s++) {
      const v = sampleAt(s);
      sum += v * v;
    }
    return Math.sqrt(sum / Math.max(1, end - start));
  }

  let leadSample = 0;
  for (let i = 0; i < len; i += windowSize) {
    if (rmsWindow(i) > threshold) {
      leadSample = i;
      break;
    }
  }

  let tailSample = len;
  for (let i = len - windowSize; i >= 0; i -= windowSize) {
    if (rmsWindow(i) > threshold) {
      tailSample = Math.min(len, i + windowSize);
      break;
    }
  }

  // Overall loudness + peak + stereo width, subsampled so this stays fast on
  // long tracks — one shared pass over the same sample positions rather than
  // three separate scans. Peak (crest factor) and the mid/side accumulators
  // (stereo width) piggyback on the loudness scan for free instead of each
  // re-walking the whole track again.
  const targetWindows = 1500;
  const stride = Math.max(windowSize, Math.floor(len / targetWindows));
  let sumSq = 0;
  let count = 0;
  let peakAbs = 0;
  let sideSumSq = 0;
  let midSumSq = 0;
  for (let i = 0; i < len; i += stride) {
    const end = Math.min(len, i + windowSize);
    for (let s = i; s < end; s += 4) {
      const v = sampleAt(s);
      sumSq += v * v;
      count++;
      const av = Math.abs(v);
      if (av > peakAbs) peakAbs = av;
      if (ch1) {
        const mid = v; // sampleAt already averages (ch0+ch1)/2 when stereo
        const side = (ch0[s] - ch1[s]) / 2;
        midSumSq += mid * mid;
        sideSumSq += side * side;
      }
    }
  }
  const overallRms = count > 0 ? Math.sqrt(sumSq / count) : 0.1;
  const targetRms = 0.12;
  let gainScalar = overallRms > 0.0005 ? targetRms / overallRms : 1;
  // Patch 2.9.9: widened from [0.4, 2.5] — a track that hits this clamp
  // can no longer fully reach targetRms, so its true corrected loudness
  // sits measurably off from every other track's. That mismatch used to be
  // directly audible as a loudness ramp during the crossfade into/out of
  // that track; audioEngine.js now anchors the crossfade itself to the
  // outgoing deck's actual live level (crossfadeStartGain) so it's no
  // longer audible AS a fade regardless of this clamp, but a tighter true
  // loudness match still means less overall level drift once a track is
  // playing solo, so it's still worth widening for its own sake.
  gainScalar = Math.min(Math.max(gainScalar, 0.3), 3.2);

  // Crest factor (peak / RMS) as a 0..1 "punchiness" score — a compressed
  // ambient pad sits close to 0, a percussive/transient-heavy track (drums,
  // stingers) sits close to 1. Used by the "auto" transition heuristic to
  // tell a smooth cinematic pad apart from a punchy action cue, which plain
  // loudness/bass numbers can't distinguish (both can have the same RMS).
  const rawCrest = overallRms > 0.0005 ? peakAbs / overallRms : 4;
  const crestFactor = Math.min(1, Math.max(0, (rawCrest - 3) / 12));

  // Patch 3.3, by direct user request: how many extra seconds (beyond the
  // silence-only tailTrim above) it's safe to shave off THIS track's own
  // end specifically for an AUTOMATIC same-mood handoff (LiveSequencer's
  // own auto-advance, when a track reaches its natural end without the
  // user picking anything — see extraTailSec in app.js's LiveSequencer).
  // Real tracks routinely settle into a quieter tail long before hitting
  // actual silence (which tailTrim already handles) — a crossfade that
  // waits for that quiet tail to run out reads as the mix itself fading,
  // not a deliberate transition. This is deliberately NOT the same thing
  // as tailTrim: tailTrim finds genuine silence (nothing left to play);
  // this finds "measurably quieter than the track's own overall level,
  // even though it's still real audio" — and it's capped at 4 real
  // seconds and gated by an honest measurement, not applied blindly: a
  // track whose ending stays at a normal level right up to tailSample
  // reports 0 here, on purpose (§ "автоматически анализировать нужна ли
  // обрезка"). Never touches the Mix Builder's own manual trim fields —
  // this is a wholly separate, additive field only LiveSequencer reads.
  const AUTO_TRIM_MAX_SEC = 4;
  const AUTO_TRIM_FADE_RATIO = 0.55; // a tail window averaging below 55% of the track's own overall RMS counts as "quieter"
  let autoAdvanceTrimSec = 0;
  {
    const maxTrimSamples = Math.min(tailSample, Math.floor(AUTO_TRIM_MAX_SEC * sr));
    if (maxTrimSamples > windowSize * 2 && overallRms > 0.0005) {
      const regionStart = tailSample - maxTrimSamples;
      const fadeFloor = overallRms * AUTO_TRIM_FADE_RATIO;
      let cursor = tailSample - windowSize;
      let healthyEnd = null; // the latest point (closest to tailSample) still at a normal level
      while (cursor >= regionStart) {
        if (rmsWindow(cursor) >= fadeFloor) {
          healthyEnd = cursor + windowSize;
          break;
        }
        cursor -= windowSize;
      }
      if (healthyEnd == null) {
        // The whole last AUTO_TRIM_MAX_SEC reads quieter than the floor —
        // trim the full cap.
        autoAdvanceTrimSec = AUTO_TRIM_MAX_SEC;
      } else if (healthyEnd < tailSample) {
        autoAdvanceTrimSec = Math.min(AUTO_TRIM_MAX_SEC, (tailSample - healthyEnd) / sr);
      }
    }
  }

  const duration = audioBuffer.duration;
  const leadTrim = Math.min(leadSample / sr, duration * 0.3);
  const tailTrim = Math.min(Math.max(0, (len - tailSample) / sr), duration * 0.3);
  const bassEnergy = estimateBandEnergyRatio(sr, sampleAt, len, 150, 'low');
  const trebleEnergy = estimateBandEnergyRatio(sr, sampleAt, len, 4000, 'high');
  // Patch 3.0: the middle band (roughly 150Hz-4000Hz — vocals, most melodic
  // and harmonic content) as its own 0..1-ish ratio, for the neuro-transition
  // (see audioEngine.js) — it looks at bass AND treble AND mid together,
  // rather than inferring "the rest" implicitly. Derived from the two band
  // passes already computed above (mid = whatever's left once low and high
  // are accounted for) instead of running a third IIR pass over the track —
  // bassEnergy/trebleEnergy are each a ratio of THAT band's power to TOTAL
  // power, so their complement is a reasonable, cheap estimate of the middle
  // band's own share without re-scanning the audio a third time.
  const midEnergy = Math.max(0, Math.min(1, 1 - bassEnergy - trebleEnergy));
  // How wide the stereo image is, as a 0..1-ish mid/side energy ratio: 0 =
  // mono (L and R identical, nothing to narrow), higher = more decorrelated
  // L/R content. Used by the "smart filtration" auto heuristic — narrowing
  // stereo width during a crossfade only helps tracks that are genuinely
  // wide. Computed from the mid/side accumulators gathered in the loudness
  // pass above, not a separate scan over the track.
  const stereoWidth = ch1 && midSumSq > 0 ? Math.min(1, Math.sqrt(sideSumSq / count) / Math.sqrt(midSumSq / count)) : 0;

  return { leadTrim, tailTrim, gainScalar, duration, bassEnergy, midEnergy, trebleEnergy, crestFactor, stereoWidth, autoAdvanceTrimSec };
}

// Patch 3.0: cuts an independent, self-contained AudioBuffer covering just
// [startSec, endSec) of `buffer` — used by the track-splitting feature (see
// app.js's segment editor) to run the EXACT same analyzeBuffer() over just a
// part of a track, rather than inheriting/guessing the whole track's numbers
// for a part that might sound completely different (that's the entire point
// of being able to split a track — two different "songs" living in one
// file). Copies samples rather than aliasing the original buffer's channel
// data, so the slice is a true standalone buffer that can be analyzed,
// cached and played independently of the parent.
function sliceAudioBuffer(ctx, buffer, startSec, endSec) {
  const sr = buffer.sampleRate;
  const startSample = Math.max(0, Math.min(buffer.length, Math.floor(startSec * sr)));
  const endSample = Math.max(startSample, Math.min(buffer.length, Math.ceil(endSec * sr)));
  const len = Math.max(1, endSample - startSample);
  const out = ctx.createBuffer(buffer.numberOfChannels, len, sr);
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const src = buffer.getChannelData(ch).subarray(startSample, startSample + len);
    out.copyToChannel(src, ch, 0);
  }
  return out;
}

// How dominant a frequency band is, as a 0..1-ish ratio of that band's
// energy to overall energy. `mode: 'low'` measures energy below `cutoffHz`
// (used for bassEnergy — is there real bass to clash over between two
// tracks); `mode: 'high'` measures energy above it (used for trebleEnergy —
// how bright/thin a track is). Used together by the "auto" transition
// heuristic so it can tell a bass-heavy battle track apart from a bright
// mystery pad, and pick "bass-swap" / "filter-sweep" only when the two
// tracks actually clash in the relevant band.
//
// Runs a real one-pole IIR at the true sample rate over a handful of
// representative 1-second chunks (a decimated/strided pass would silently
// change the filter's effective cutoff, so this deliberately does NOT reuse
// the strided sampling used for the loudness pass above). The highpass case
// reuses the same lowpass core — high-band energy is just "total minus low",
// which is exact for a single-pole split and avoids a second filter design.
function estimateBandEnergyRatio(sr, sampleAt, len, cutoffHz, mode) {
  const chunkLen = Math.min(len, Math.floor(sr * 1));
  if (chunkLen < sr * 0.2) return 0;
  const numChunks = 5;
  const rc = 1 / (2 * Math.PI * cutoffHz);
  const dt = 1 / sr;
  const alpha = dt / (rc + dt);

  let lowSumSq = 0;
  let highSumSq = 0;
  let totalSumSq = 0;
  let count = 0;
  for (let c = 0; c < numChunks; c++) {
    const start = Math.floor((c / numChunks) * Math.max(1, len - chunkLen));
    let y = 0;
    for (let i = start; i < start + chunkLen; i++) {
      const x = sampleAt(i);
      y += alpha * (x - y);
      const high = x - y;
      lowSumSq += y * y;
      highSumSq += high * high;
      totalSumSq += x * x;
      count++;
    }
  }
  if (count === 0 || totalSumSq === 0) return 0;
  const bandSumSq = mode === 'high' ? highSumSq : lowSumSq;
  const ratio = Math.sqrt(bandSumSq / count) / Math.sqrt(totalSumSq / count);
  return Math.min(1, ratio);
}

// ============================================================
// Patch 3.2 — expanded "intro window" analysis, by direct user request: a
// SEPARATE set of numbers alongside analyzeBuffer's regular ones, scoped
// specifically to how a track actually OPENS rather than averaged across
// its whole length. analyzeBuffer's bass/mid/treble/crest/width are honest,
// representative WHOLE-TRACK averages — but a transition never meets "the
// whole track" at once, it meets exactly the few seconds right at its
// start. A track that opens hushed and builds to a loud chorus averages out
// to something that describes neither end well; this measures the opening
// specifically, so computeNeuroFeatures/computeNeuroPlan in audioEngine.js
// can shape a transition around what's actually about to play, not the
// track's statistical average. See app.js for where this gets triggered
// (fresh import, post-trim, and a delayed follow-up pass) and how the
// result is stored (`track.analysis.intro`).
function bandEnergyInRegion(sr, sampleAt, start, end, cutoffHz, mode, thorough) {
  const rc = 1 / (2 * Math.PI * cutoffHz);
  const dt = 1 / sr;
  const alpha = dt / (rc + dt);
  const step = thorough ? 1 : 3;
  let y = 0;
  let lowSumSq = 0;
  let highSumSq = 0;
  let totalSumSq = 0;
  let count = 0;
  for (let i = start; i < end; i += step) {
    const x = sampleAt(i);
    y += alpha * (x - y);
    const high = x - y;
    lowSumSq += y * y;
    highSumSq += high * high;
    totalSumSq += x * x;
    count++;
  }
  if (count === 0 || totalSumSq === 0) return 0;
  const bandSumSq = mode === 'high' ? highSumSq : lowSumSq;
  return Math.min(1, Math.sqrt(bandSumSq / count) / Math.sqrt(totalSumSq / count));
}

// Patch 3.6, by direct user request — a real (not guessed/fabricated)
// average-tempo estimate for a track's opening, so the auto tempo-match
// feature (see audioEngine.js's tempo-match ramp in _crossfadeToImpl) has
// honest data to glide toward instead of inventing a number. A lightweight
// self-similarity measurement, not a full beat-tracker: builds a 10ms-frame
// RMS envelope over the window, turns it into an onset-strength signal
// (half-wave-rectified frame-to-frame rise — a cheap standard proxy for
// "something just hit"), autocorrelates that against itself over every lag
// in the 55-190 BPM range, and reports the lag with the strongest
// self-similarity (refined to sub-frame precision via parabolic
// interpolation around the peak) as a period, converted to BPM. Verified
// against synthetic click tracks at several known BPMs before use (see the
// patch doc's calibration section) — typically within ~1 BPM on a clean
// periodic signal. A real technique with a real, honest limit: a track with
// no clear rhythmic pulse in its first 10 seconds (a sustained pad, pure
// ambience) has no strong self-similarity peak to find, and this returns
// null rather than pretend a tempo exists — callers must handle that.
function estimateTempoBpm(sr, sampleAt, startSample, endSample) {
  // 5ms frames, not the more obvious 10ms: measured live (see the patch
  // doc's calibration section) that 10ms frames systematically mis-locked
  // faster tempos (roughly 150+ BPM) onto their own half-tempo — a genuine
  // integer-lag quantization/drift problem, not a tie-breaking one: a
  // period that isn't a whole number of frames (the common case) drifts by
  // its own fractional remainder on every repetition, and at a short period
  // (fast tempo) with many repetitions across a 10s window that drift adds
  // up to a real frame or more, decorrelating the true-period lag while an
  // exact-integer-frame octave/multiple stays perfectly phase-locked
  // instead. Halving the frame size halves that same drift for any given
  // tempo, which measured as enough to resolve every synthetic test case
  // up to the mid-180s BPM cleanly.
  const frameSize = Math.max(1, Math.floor(sr * 0.005));
  const numFrames = Math.floor((endSample - startSample) / frameSize);
  if (numFrames < 120) return null; // under ~0.6s of frames — not enough window to find a period in

  const env = new Float32Array(numFrames);
  for (let f = 0; f < numFrames; f++) {
    const fStart = startSample + f * frameSize;
    const fEnd = Math.min(endSample, fStart + frameSize);
    let sum = 0;
    for (let i = fStart; i < fEnd; i++) {
      const v = sampleAt(i);
      sum += v * v;
    }
    env[f] = Math.sqrt(sum / Math.max(1, fEnd - fStart));
  }

  // Onset strength: half-wave-rectified frame-to-frame rise, then detrended
  // (mean subtracted) so the autocorrelation below isn't dominated by DC.
  const onset = new Float32Array(numFrames);
  let mean = 0;
  for (let f = 1; f < numFrames; f++) {
    onset[f] = Math.max(0, env[f] - env[f - 1]);
    mean += onset[f];
  }
  mean /= numFrames;
  for (let f = 0; f < numFrames; f++) onset[f] -= mean;

  let energy = 0;
  for (let f = 0; f < numFrames; f++) energy += onset[f] * onset[f];
  if (energy < 1e-8) return null; // flat/silent window — nothing to autocorrelate

  const hopSec = frameSize / sr;
  const minBpm = 55;
  const maxBpm = 190;
  const minLag = Math.max(1, Math.round((60 / maxBpm) / hopSec));
  const maxLag = Math.min(numFrames - 2, Math.round((60 / minBpm) / hopSec));
  if (maxLag <= minLag + 1) return null;

  // Octave-error guard: a perfectly periodic signal's autocorrelation is
  // ALSO consistently strong at exact integer multiples/fractions of the
  // true beat period (every other beat still lines up at 2x the period,
  // every third at 3x, etc.) — sometimes STRONGER than the true fundamental
  // once the onset shape has any broadband energy, so plain argmax
  // peak-picking is a genuinely biased estimator, not just occasionally
  // wrong (confirmed live in the calibration script: several synthetic
  // click tracks in the 110-185 BPM range landed on exactly half their true
  // BPM with plain argmax — including cases where a "prefer the shortest
  // near-tied lag" tie-break, tried first, still failed, because the
  // subharmonic's raw score was genuinely HIGHER than the fundamental's,
  // not just comparably tied). The standard, honest resolution used across
  // real tempo-estimation work: a mild log-domain prior centered on the
  // single most common tempo neighborhood in practice (~120 BPM) multiplied
  // into the raw autocorrelation score before picking the winner — wide
  // enough (in octaves) that it never overrides a genuinely strong peak far
  // from 120 BPM, but consistently enough to break near-ties AND
  // score-inversions toward the octave a real listener would call "the
  // beat" rather than its half/double. A known, honest limit: a track whose
  // true tempo sits far from this neighborhood (a very slow ambient pad, a
  // very fast breakcore-style track) can still occasionally lock onto its
  // own octave — the same limitation every autocorrelation-only tempo
  // estimator has without a full beat-tracking model.
  const priorCenterBpm = 120;
  const priorSigmaOctaves = 0.65;
  const scores = new Float32Array(maxLag - minLag + 1);
  let bestIdx = -1;
  let bestScore = -Infinity;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0;
    for (let f = 0; f + lag < numFrames; f++) sum += onset[f] * onset[f + lag];
    const norm = sum / (numFrames - lag);
    const lagBpm = 60 / (lag * hopSec);
    const octavesFromCenter = Math.log2(lagBpm / priorCenterBpm);
    const prior = Math.exp(-0.5 * (octavesFromCenter / priorSigmaOctaves) ** 2);
    const weighted = norm * prior;
    const idx = lag - minLag;
    scores[idx] = weighted;
    if (weighted > bestScore) { bestScore = weighted; bestIdx = idx; }
  }
  if (bestIdx < 0 || bestScore <= 0) return null;

  // Parabolic interpolation around the peak for sub-frame lag precision.
  let refinedLag = bestIdx + minLag;
  if (bestIdx > 0 && bestIdx < scores.length - 1) {
    const s0 = scores[bestIdx - 1], s1 = scores[bestIdx], s2 = scores[bestIdx + 1];
    const denom = s0 - 2 * s1 + s2;
    if (Math.abs(denom) > 1e-9) {
      const delta = 0.5 * (s0 - s2) / denom;
      if (Math.abs(delta) < 1) refinedLag += delta;
    }
  }

  const periodSec = refinedLag * hopSec;
  if (periodSec <= 0) return null;
  const bpm = 60 / periodSec;
  return bpm >= minBpm && bpm <= maxBpm ? bpm : null;
}

// `opts.thorough` — two densities, not one: called immediately after import/
// trim at a coarser stride (fast enough not to stall a bulk import of many
// tracks at once), then re-measured once, at full density, after a delay
// (see EXTENDED_ANALYSIS_REFINE_DELAY_MS in app.js). Not because the audio
// changes in the meantime — a static file always measures identically —
// purely so the immediate pass's coarser sampling gets superseded by an
// unhurried, full-density remeasurement once that initial burst has
// settled, lowering the chance either pass's approximation was the number
// that stuck (the concrete, honest reading of "снизить вероятность неверных
// определений параметров" — nothing about a single static file's true
// values is ever "wrong" and then "right" later; the coarser estimate is
// just superseded by a finer one).
function analyzeBufferExtended(audioBuffer, basicAnalysis, opts = {}) {
  const sr = audioBuffer.sampleRate;
  const ch0 = audioBuffer.getChannelData(0);
  const ch1 = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : null;
  const len = ch0.length;
  const sampleAt = (i) => (ch1 ? (ch0[i] + ch1[i]) / 2 : ch0[i]);
  const duration = audioBuffer.duration;
  const thorough = !!opts.thorough;
  const step = thorough ? 1 : 3;

  const leadTrim = basicAnalysis && typeof basicAnalysis.leadTrim === 'number' ? basicAnalysis.leadTrim : 0;
  const introStartSample = Math.max(0, Math.min(len - 1, Math.floor(leadTrim * sr)));
  // Up to 8s of real (post-silence) opening, but never more than ~45% of
  // what's actually left — a short split-off part shouldn't have an "intro
  // window" that's most of the whole thing.
  const introMaxSec = Math.min(8, Math.max(0.5, (duration - leadTrim) * 0.45));
  const introEndSample = Math.max(introStartSample + 1, Math.min(len, introStartSample + Math.floor(introMaxSec * sr)));

  let sumSq = 0;
  let count = 0;
  let peakAbs = 0;
  let midSumSq = 0;
  let sideSumSq = 0;
  for (let i = introStartSample; i < introEndSample; i += step) {
    const v = sampleAt(i);
    sumSq += v * v;
    count++;
    const av = Math.abs(v);
    if (av > peakAbs) peakAbs = av;
    if (ch1) {
      const side = (ch0[i] - ch1[i]) / 2;
      midSumSq += v * v;
      sideSumSq += side * side;
    }
  }
  const introRms = count > 0 ? Math.sqrt(sumSq / count) : 0.1;
  const targetRms = 0.12;
  let introGainScalar = introRms > 0.0005 ? targetRms / introRms : 1;
  introGainScalar = Math.min(Math.max(introGainScalar, 0.3), 3.2);
  const rawCrest = introRms > 0.0005 ? peakAbs / introRms : 4;
  const introCrestFactor = Math.min(1, Math.max(0, (rawCrest - 3) / 12));
  const introStereoWidth = ch1 && midSumSq > 0 ? Math.min(1, Math.sqrt(sideSumSq / count) / Math.sqrt(midSumSq / count)) : 0;

  const introBassEnergy = bandEnergyInRegion(sr, sampleAt, introStartSample, introEndSample, 150, 'low', thorough);
  const introTrebleEnergy = bandEnergyInRegion(sr, sampleAt, introStartSample, introEndSample, 4000, 'high', thorough);
  const introMidEnergy = Math.max(0, Math.min(1, 1 - introBassEnergy - introTrebleEnergy));

  // introRampSec: how many seconds it takes this window's own short-term
  // loudness to reach ~85% of ITS OWN steady state (the average of the
  // window's second half) — a track that's already at full energy from
  // sample zero measures near 0; one that visibly fades/builds in measures
  // higher. 200ms envelope steps: coarse enough to be cheap, fine enough to
  // place a real "when did this settle" moment.
  const envStep = Math.max(1, Math.floor(sr * 0.2));
  const envValues = [];
  for (let i = introStartSample; i < introEndSample; i += envStep) {
    const end = Math.min(introEndSample, i + envStep);
    let s = 0;
    let n = 0;
    for (let k = i; k < end; k += step) {
      const v = sampleAt(k);
      s += v * v;
      n++;
    }
    envValues.push(n > 0 ? Math.sqrt(s / n) : 0);
  }
  let introRampSec = 0;
  if (envValues.length >= 2) {
    const secondHalf = envValues.slice(Math.floor(envValues.length / 2));
    const steady = secondHalf.reduce((a, b) => a + b, 0) / Math.max(1, secondHalf.length);
    const target = steady * 0.85;
    const hitIdx = envValues.findIndex((v) => v >= target);
    introRampSec = Math.min(introMaxSec, (hitIdx < 0 ? envValues.length : hitIdx) * (envStep / sr));
  }

  // introOnsetDensity: how many real short-term-loudness "jumps" this window
  // makes per second — a busy, transient-dense open (drum fills, fast cuts)
  // scores high; a smoothly held tone or pad scores near 0. Distinct from
  // crest factor (peak-vs-average over the WHOLE window): this counts
  // discrete events, not overall punchiness — a rough, honestly-approximate
  // heuristic, not a real onset-detection algorithm.
  let onsets = 0;
  for (let i = 1; i < envValues.length; i++) {
    if (envValues[i] - envValues[i - 1] > 0.05 && envValues[i] > 0.04) onsets++;
  }
  const introOnsetDensity = introMaxSec > 0 ? Math.min(1, onsets / introMaxSec / 2) : 0;

  // Patch 3.6, by direct user request — "средний темп за первые 10 секунд
  // по каждому треку": its OWN window, deliberately wider than introMaxSec
  // above (which caps at ~8s / 45% of what's left specifically so the
  // other intro-* fields don't over-reach on a short split track) — tempo
  // estimation genuinely benefits from the full 10s the user asked for
  // when the track has it, so this reuses introStartSample (same "skip the
  // lead silence" starting point) but extends its own end independently.
  const tempoMaxSec = Math.min(10, Math.max(0.5, duration - leadTrim));
  const tempoEndSample = Math.max(introStartSample + 1, Math.min(len, introStartSample + Math.floor(tempoMaxSec * sr)));
  const tempoBpm = estimateTempoBpm(sr, sampleAt, introStartSample, tempoEndSample);

  return {
    pass: thorough ? 2 : 1,
    analyzedAt: Date.now(),
    windowSec: (introEndSample - introStartSample) / sr,
    bassEnergy: introBassEnergy,
    midEnergy: introMidEnergy,
    trebleEnergy: introTrebleEnergy,
    gainScalar: introGainScalar,
    crestFactor: introCrestFactor,
    stereoWidth: introStereoWidth,
    rampSec: introRampSec,
    onsetDensity: introOnsetDensity,
    tempoBpm,
    tempoWindowSec: tempoMaxSec
  };
}

window.CampMixAnalysis = { decodeTrack, analyzeBuffer, sliceAudioBuffer, analyzeBufferExtended };
