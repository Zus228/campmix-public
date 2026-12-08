const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const ffmpeg = require('fluent-ffmpeg');

const platformFolder = process.platform === 'win32' ? 'win' : 'mac';
const executableSuffix = process.platform === 'win32' ? '.exe' : '';
const ffmpegRoot = process.resourcesPath && __dirname.includes(`${path.sep}app.asar${path.sep}`)
  ? path.join(process.resourcesPath, 'ffmpeg')
  : path.join(__dirname, '..', 'vendor', 'ffmpeg', platformFolder);
const ffmpegPath = path.join(ffmpegRoot, `ffmpeg${executableSuffix}`);
const ffprobePath = path.join(ffmpegRoot, `ffprobe${executableSuffix}`);

ffmpeg.setFfmpegPath(ffmpegPath);
ffmpeg.setFfprobePath(ffprobePath);

const MAX_TARGET_SECONDS = 3 * 60 * 60; // hard cap: 3 hours

function probeDuration(filePath) {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(filePath, (err, data) => {
      if (err) return reject(err);
      const duration = data && data.format && data.format.duration;
      if (!duration || !isFinite(duration)) return reject(new Error('Не удалось определить длительность файла'));
      resolve(duration);
    });
  });
}

function runFfmpeg(build, onStderrProgress) {
  return new Promise((resolve, reject) => {
    const cmd = build(ffmpeg());
    cmd
      .on('start', (line) => console.log('[ffmpeg]', line))
      .on('progress', (p) => onStderrProgress && onStderrProgress(p))
      .on('error', (err, _stdout, stderr) => {
        const wrapped = new Error((err && err.message) || 'ffmpeg завершился с ошибкой');
        wrapped.stderr = stderr;
        reject(wrapped);
      })
      .on('end', () => resolve())
      .run();
  });
}

const CODEC_BY_FORMAT = {
  mp3: { codec: 'libmp3lame', ext: 'mp3', lossy: true },
  wav: { codec: 'pcm_s16le', ext: 'wav', lossy: false },
  m4a: { codec: 'aac', ext: 'm4a', lossy: true },
  flac: { codec: 'flac', ext: 'flac', lossy: false }
};

// Same transition catalogue as renderer/audioEngine.js. "filter-sweep" and
// "bass-swap" get genuinely swept EQ automation in the live engine (Web
// Audio's AudioParam can automate a filter continuously in real time) —
// reproducing that in a batch ffmpeg filter graph would need a staircase of
// many discrete static-filter segments stitched together, which risks
// audible "zipper" stepping worse than not sweeping at all. So in the
// exported file they fall back to the plain equal-power gain shape (still
// correct and dip-free, just without the frequency sweep) — a deliberate,
// documented scope choice. The live preview in the Mix Builder tab (which
// runs the real engine, not this export path) still has their full character.
// "echo-fade" is different — its character comes from ffmpeg's own `aecho`
// filter (see echoSuffix below), which batches perfectly well, so it gets
// its full character in the export too, not a stripped-down fallback.
// Patch 2.9.9.9: 'smart-blend' added here too (fixed p, see gainExprPair)
// purely so picking it in the Mix Builder's transition-type dropdown — which
// shares the exact same option list as the Live pult's, from
// renderer/app.js's TRANSITION_LABELS — actually renders that way instead
// of silently falling back to 'auto' because this file didn't recognize the
// name. The live engine's version of smart-blend computes a CONTINUOUS p
// per pair from real bass/brightness/crest analysis (see
// computeSmartBlendP in audioEngine.js); reproducing that here would need
// this export path to carry that same per-track analysis through the whole
// filter-graph pipeline, which — like filter-sweep/bass-swap's simplified
// fallback below — is out of scope for this pass. A fixed, reasonable
// middle-ground p (1.1, between quick-blend's 0.6 and long-blend's 1.7)
// keeps it available and still fully zero-dip, just without the live
// engine's per-pair adaptivity.
const VALID_TRANSITION_TYPES = new Set([
  'equal-power', 'linear', 's-curve', 'duck', 'filter-sweep', 'bass-swap',
  'scene-cut', 'impact', 'echo-fade', 'quick-blend', 'long-blend', 'smart-blend', 'neuro'
]);

// Patch 2.9.5: for a "roomy" pair (the common case), auto now rotates
// through the zero-dip power-complementary blends by pair index instead of
// always picking 'equal-power' — mirrors the live engine's
// TRANSITION_CURVES['quick-blend'/'long-blend'] exactly (same
// sin(t^p·π/2)/cos(t^p·π/2) identity, still power-complementary for any p),
// so a long exported mix doesn't sound like the identical crossfade
// repeated at every single seam. `pairIndex` is optional so this still
// works for the single wrap-seam call site, which just gets 'equal-power'.
// Patch 2.9.9.9: 'impact' was never in this rotation (export's auto never
// reached for a dip-having type to begin with — only the LIVE engine's auto
// did, via the isMoodSwitch/crest-delta branch removed in this same patch),
// so no change needed here for that guarantee; 'smart-blend' added for the
// same continuous-family variety the live engine now defaults to.
const ROOMY_ROTATION = ['equal-power', 'quick-blend', 'long-blend', 'smart-blend'];

function resolveTransitionType(requestedType, pairDuration, requestedDuration, pairIndex) {
  const type = VALID_TRANSITION_TYPES.has(requestedType) ? requestedType : 'auto';
  if (type !== 'auto') return type;
  // A transition that got clamped well below what was asked for is sitting
  // between short clips — a snappier ease reads more intentional there than
  // stretching a slow blend over a track that's mostly gone by the time it
  // completes. (The richer per-track auto heuristic — bass/brightness/
  // punchiness/mood switch — lives in the live engine, which has that
  // analysis on hand; export operates on bare file paths, so its auto stays
  // this simpler, duration-only rule, same documented scope boundary as the
  // point above.) Patch 2.9.5: was 'duck' (an intentional dip) — switched to
  // 's-curve' to match the live engine's own short-clip branch, still fully
  // zero-dip.
  if (pairDuration < requestedDuration * 0.7) return 's-curve';
  if (pairIndex == null) return 'equal-power';
  return ROOMY_ROTATION[pairIndex % ROOMY_ROTATION.length];
}

// ============================================================
// Нейрорежим — offline pair (Patch 3.1). Same math as computeNeuroFeatures/
// computeNeuroPlan/decideNeuroDispatch in renderer/audioEngine.js,
// deliberately DUPLICATED here rather than shared — the renderer's copy
// lives behind a `<script>` global in a contextIsolated, nodeIntegration:
// false window with no module loader of its own, and this file is a plain
// Node CommonJS module with no bundler in between; the exact same
// constraint is why this file's gainExprPair/VALID_TRANSITION_TYPES already
// duplicate (not import) the renderer's transition-curve tables, documented
// right there. Keep the two copies' FORMULAS in sync by hand when either
// changes — they're intentionally identical math, just two different
// runtimes.
//
// The three genuinely LIVE-only signals (outLiveGainRatio, outElapsedFrac,
// outUrgency/outRemainingSec) don't exist here — there's no real playback
// to read them from, only a static list of files — so they take the exact
// same neutral defaults the live engine itself uses for a track with no
// predecessor (1, 0, "practically infinite runway"). Every OTHER signal
// (bass/mid/treble/loudness/punch/stereo width on both sides) is the real,
// same-algorithm analysis the renderer already computed once per track and
// sent along with the export request (see startExport in app.js) — not a
// re-derived approximation.
function sigmoidNode(x) {
  return 1 / (1 + Math.exp(-x));
}

// Patch 3.2: same intro-window preference as preferIntro/computeNeuroFeatures
// in audioEngine.js — `ia.intro` (see analyzeBufferExtended in analysis.js)
// describes what this track's OWN opening actually sounds/behaves like,
// which is what the incoming side of a transition actually meets; falls
// back to the whole-track scalar exactly as before when a track has no
// intro reading yet (an older-patch import that hasn't been through the
// expanded pass, or genuinely not analyzed).
function neuroFeaturesNode(outA, inA) {
  const oa = outA || {};
  const ia = inA || {};
  const intro = ia.intro || null;
  const outBass = oa.bassEnergy || 0, inBass = intro ? intro.bassEnergy : (ia.bassEnergy || 0);
  const outMid = oa.midEnergy ?? 0.3, inMid = intro ? intro.midEnergy : (ia.midEnergy ?? 0.3);
  const outBright = oa.trebleEnergy || 0, inBright = intro ? intro.trebleEnergy : (ia.trebleEnergy || 0);
  const outGain = oa.gainScalar || 1, inGain = intro ? intro.gainScalar : (ia.gainScalar || 1);
  const outCrest = oa.crestFactor ?? 0.4, inCrest = intro ? intro.crestFactor : (ia.crestFactor ?? 0.4);
  const outWidth = oa.stereoWidth || 0, inWidth = intro ? intro.stereoWidth : (ia.stereoWidth || 0);
  return {
    outBass, inBass, outMid, inMid, outBright, inBright,
    bassDelta: outBass - inBass,
    midDelta: outMid - inMid,
    brightDelta: outBright - inBright,
    gainDelta: outGain - inGain,
    crestAvg: (outCrest + inCrest) / 2,
    widthMax: Math.max(outWidth, inWidth),
    widthDelta: outWidth - inWidth,
    outUrgency: 0,
    outLiveGainRatio: 1,
    introRampSec: intro ? (intro.rampSec || 0) : 0,
    introOnsetDensity: intro ? (intro.onsetDensity || 0) : 0,
    // Patch 3.7, third correction — offline mirror of the same field in
    // computeNeuroFeatures (renderer/audioEngine.js): the OUTGOING track's
    // own measured tempo (estimateTempoBpm, via its intro reading — see
    // analyzeBufferExtended in analysis.js, the only place tempoBpm is
    // ever computed), null whenever that track has no intro reading at all
    // (an older analysis, predating tempo estimation) or no honest tempo
    // was found for it.
    outTempoBpm: oa.intro ? oa.intro.tempoBpm : null
  };
}

// Same rule and same ~11-12%/~88% calibration as decideNeuroDispatch in
// audioEngine.js (see its comment for the full reasoning — Дополнение №1,
// lowered from ~30% per direct user feedback that "Авто" was firing too
// often) — `physicalCap` here is the offline equivalent of
// incomingAvailable/prevRemaining: how much room this pair's own trimmed
// durations actually leave (the existing `trimmedDurations[i]*0.45` rule
// buildCrossfadeChain already enforces for every type).
const NEURO_GENERIC_THRESHOLD = 0.24;
function decideNeuroDispatchNode(f, wantedDur, physicalCap) {
  if (physicalCap < wantedDur * 0.55) return { defer: true, reason: 'squeeze' };
  const genericness = Math.abs(f.bassDelta) + Math.abs(f.midDelta) + Math.abs(f.brightDelta)
    + Math.abs(f.gainDelta) * 0.8 + f.widthMax * 0.5;
  if (genericness < NEURO_GENERIC_THRESHOLD) return { defer: true, reason: 'neutral' };
  return { defer: false, reason: null };
}

// Same shape as computeNeuroBaseDuration in audioEngine.js — kept in sync
// by hand, see the file-top comment on why the two runtimes duplicate this
// math instead of sharing it.
// Patch 3.7, third correction (by direct user request — see
// computeNeuroBaseDuration's own comment in renderer/audioEngine.js for the
// full reasoning): NEURO_MAX_DURATION is ONLY a ceiling, restored to the
// actually-requested 7s (two earlier passes here, 6.5 then 4, both
// undershot it) — the base formula is no longer a hand-tuned function of
// seconds at all, it picks a whole number of BEATS of the outgoing track's
// own measured tempo and converts that to real time, so the result is
// grounded in something the analysis can verify instead of a fitted curve.
const NEURO_MAX_DURATION = 7;
const NEURO_MIN_DURATION = 2;
// Patch 3.7 bug-hunt — offline mirror of the same constant/reasoning in
// renderer/audioEngine.js (kept in sync by hand, same as every other
// duplicated neuro constant in this file): the auto-tempo-match ratio cap
// below (see the ±10% cap right before buildTempoRampFilter's own call)
// doesn't scale with duration, so the 6.5 -> 4 ceiling drop made its
// pitch-bend run over ~38% less real time for the same capped deviation —
// same fix, scaled to how far this pair's own transition length
// undershoots the pre-3.7 reference.
const NEURO_LEGACY_REFERENCE_DURATION = 6.5;
const REAL_CREST_MIN = 0.03;
const REAL_CREST_MAX = 0.30;
// Beat-grid-aligned duration — same approach as computeNeuroBaseDuration in
// renderer/audioEngine.js (see its own comment for the full reasoning):
// roominess (from calmness/mismatch) picks WHERE in this track's own beat
// grid to land, not a raw number of seconds.
function neuroBaseDurationNode(f) {
  const calmness = 1 - Math.min(1, Math.max(0, (f.crestAvg - REAL_CREST_MIN) / (REAL_CREST_MAX - REAL_CREST_MIN)));
  const mismatch = Math.min(1, Math.abs(f.bassDelta) + Math.abs(f.midDelta) + Math.abs(f.brightDelta) + Math.abs(f.gainDelta) * 0.7);
  const roominess = Math.min(1, Math.max(0, (calmness + mismatch) / 2 - f.outUrgency * 0.6));

  if (f.outTempoBpm && f.outTempoBpm > 20 && f.outTempoBpm < 400) {
    const beatSec = 60 / f.outTempoBpm;
    const minBeats = Math.max(1, Math.ceil(NEURO_MIN_DURATION / beatSec));
    const maxBeats = Math.max(minBeats, Math.floor(NEURO_MAX_DURATION / beatSec));
    const beats = Math.round(minBeats + roominess * (maxBeats - minBeats));
    return Math.min(NEURO_MAX_DURATION, Math.max(NEURO_MIN_DURATION, beats * beatSec));
  }

  // No honest tempo reading for the outgoing track — same graceful
  // fallback as the live engine.
  const base = NEURO_MIN_DURATION + roominess * (NEURO_MAX_DURATION - NEURO_MIN_DURATION) * 0.7;
  return Math.min(NEURO_MAX_DURATION, Math.max(NEURO_MIN_DURATION, base));
}

// Same shape as the `p` calculation inside computeNeuroPlan in
// audioEngine.js, with the two live-only terms dropped (their inputs are
// fixed neutral defaults above, so they'd contribute exactly 0 anyway —
// spelled out explicitly rather than left as a silent no-op).
function neuroPNode(f) {
  const pRaw = 1.15
    - f.crestAvg * 0.9
    + Math.abs(f.brightDelta) * 0.5
    + Math.abs(f.gainDelta) * 0.35
    + f.widthDelta * 0.3
    // Patch 3.2: same reasoning as computeNeuroPlan's matching term in
    // audioEngine.js — a gentle-fading-in opening invites a longer overlap
    // instead of a decisive handoff the track then separately fades in
    // after. 0 (no-op) when the incoming track has no intro reading yet.
    + f.introRampSec * 0.06;
  return Math.min(2.4, Math.max(0.45, pRaw));
}

// Same shape as the `echoBlend` calculation inside computeNeuroPlan.
function neuroEchoBlendNode(f) {
  const calmness = 1 - f.crestAvg;
  const echoMismatch = sigmoidNode((Math.abs(f.bassDelta) + Math.abs(f.brightDelta) + Math.abs(f.gainDelta)) * 2 - 1);
  let echoBlend = Math.min(1, Math.max(0, calmness - 0.3) * 1.5 * echoMismatch);
  // Patch 3.2: same damping as computeNeuroPlan's matching line — a busy,
  // transient-dense OPENING (not just an overall-punchy pair average) is a
  // poor candidate for a wash. 0 (no-op) when the incoming track has no
  // intro reading yet.
  echoBlend *= (1 - f.introOnsetDensity * 0.6);
  return echoBlend;
}

// Patch 3.2: offline equivalent of applyNeuroNovelty in audioEngine.js — a
// much smaller feature set here (only pacing/duration and the echo wash
// vary per pair offline; see the file-top comment on why tonal/sweep/
// stereo-narrow stay live-preview-only), but the same "same mood pool ->
// same-feeling transition, transition after transition" problem applies
// just as much to an exported infinite mix as to the live pult, so it gets
// the same escalating-suppression treatment, scaled to what's actually
// available here. `mem` is one plain object the caller keeps across the
// whole export's loop over pairs (see buildCrossfadeChain) — the offline
// equivalent of AudioEngine.neuroHistory, scoped to a single render instead
// of the whole live session.
function applyNeuroNoveltyNode(naturalWanted, rawExtras, mem, outTempoBpm) {
  // Duration/pacing alternation applies whenever neuro mode is genuinely
  // driving this pair's timing (bespoke or deferred — see the matching
  // comment on the unconditional `dur` assignment in _crossfadeToImpl for
  // why duration is neuro's own call either way), so a run of several
  // deferred-to-auto pairs right next to several bespoke ones still doesn't
  // all land on the same length.
  let duration = naturalWanted;
  if (mem.lastDuration != null) {
    const mid = (NEURO_MIN_DURATION + NEURO_MAX_DURATION) / 2;
    const wasLong = mem.lastDuration > mid;
    const isLong = duration > mid;
    if (wasLong === isLong) {
      // Patch 3.7, third correction — offline mirror of the same fix in
      // applyNeuroNovelty (renderer/audioEngine.js): a flat +-1.1s nudge
      // pushes neuroBaseDurationNode's beat-aligned pick back off the beat
      // grid. Nudge by a whole beat of the outgoing track's own tempo
      // instead when there's an honest reading for it; fall back to the
      // old flat-seconds nudge otherwise (no tempo, no grid to preserve).
      if (outTempoBpm && outTempoBpm > 20 && outTempoBpm < 400) {
        // Beat-count clamp, not duration clamp — see the matching comment
        // in applyNeuroNovelty (renderer/audioEngine.js): clamping seconds
        // directly against the ceiling/floor can land off-grid right at
        // the extremes.
        const beatSec = 60 / outTempoBpm;
        const minBeats = Math.max(1, Math.ceil(NEURO_MIN_DURATION / beatSec));
        const maxBeats = Math.max(minBeats, Math.floor(NEURO_MAX_DURATION / beatSec));
        const rawBeats = Math.round(duration / beatSec);
        const beats = Math.min(maxBeats, Math.max(minBeats, rawBeats + (isLong ? -1 : 1)));
        duration = beats * beatSec;
      } else {
        duration = Math.min(NEURO_MAX_DURATION, Math.max(NEURO_MIN_DURATION, duration + (isLong ? -1.1 : 1.1)));
      }
    }
  }
  mem.lastDuration = duration;

  if (!rawExtras) return { duration, p: null, echoBlend: null };

  let { p, echoBlend } = rawExtras;
  // Same 0.3 "worth naming" cutoff generateNeuroName uses live — echo is the
  // only real "texture" dimension that exists offline, so it's the only one
  // that can actually repeat in a way worth suppressing.
  const dominant = echoBlend > 0.3 ? 'echo' : 'plain';
  const windowSize = Math.min(mem.traitHistory.length, 4);
  const recentWindow = mem.traitHistory.slice(mem.traitHistory.length - windowSize);
  const streak = recentWindow.filter((t) => t === dominant).length;
  if (dominant === 'echo' && streak > 0) {
    echoBlend *= Math.max(0.1, 1 - 0.3 * streak); // same 0.3-per-repeat curve as the live engine's suppression
  }
  // Pacing also gets nudged apart from wherever it last landed — a repeat
  // that keeps the exact same p still reads as the same transition even
  // with the echo wash toned down.
  if (mem.lastP != null && Math.abs(p - mem.lastP) < 0.12) {
    p = Math.min(2.4, Math.max(0.45, p + (streak % 2 === 0 ? 0.3 : -0.3)));
  }
  mem.lastP = p;
  // Recorded here is what ACTUALLY played (post-suppression), matching the
  // live engine's own choice — see applyNeuroNovelty's comment in
  // audioEngine.js for the measured reason a homogeneous pool's raw pick is
  // the worse signal to track.
  mem.traitHistory.push(echoBlend > 0.3 ? 'echo' : 'plain');
  if (mem.traitHistory.length > 6) mem.traitHistory.shift();
  return { duration, p, echoBlend };
}

// ffmpeg eval-expression pair for the gain envelope of a transition type, as
// a function of `t` (seconds since the transition started) and `D` (its
// duration). These mirror renderer/audioEngine.js's TRANSITION_CURVES
// *exactly* (same power-domain math — see the comment there for why: a
// naive gain-domain fade has a measured-up-to-8.6dB loudness dip in the
// middle for two uncorrelated real tracks). Every pair here sums to 1 in the
// power domain except `duck` and `impact`, which are deliberately asymmetric
// (documented in audioEngine.js's TRANSITION_CURVES).
function gainExprPair(transitionType, durationSec, pOverride) {
  const p = `min(1,t/${durationSec.toFixed(4)})`;
  switch (transitionType) {
    case 'linear':
      return { inExpr: `sqrt(${p})`, outExpr: `sqrt(1-${p})` };
    case 's-curve': {
      const sc = `(${p}*${p}*(3-2*${p}))`;
      return { inExpr: `sqrt(${sc})`, outExpr: `sqrt(1-${sc})` };
    }
    case 'duck':
      return { inExpr: `sqrt(min(1,1.2*${p}))`, outExpr: `sqrt(pow(max(0,1-${p}),1.5))` };
    case 'scene-cut':
      // A short, deliberate gap of true silence in the middle — see the
      // matching comment on TRANSITION_CURVES['scene-cut'] in audioEngine.js.
      return {
        inExpr: `if(lt(${p},0.58),0,sin(PI/2*((${p}-0.58)/0.42)))`,
        outExpr: `if(gte(${p},0.42),0,cos(PI/2*(${p}/0.42)))`
      };
    case 'impact':
      // Outgoing hard/fast duck; incoming gets a brief parabolic transient
      // bump (peaks ~1.22×) right as it takes over — see the matching
      // comment on TRANSITION_CURVES.impact in audioEngine.js.
      return {
        inExpr: `(sqrt(min(1,${p}*1.4))+0.22*max(0,1-pow((${p}-0.5)/0.15,2)))`,
        outExpr: `sqrt(pow(max(0,1-${p}*1.6),1.3))`
      };
    case 'quick-blend': {
      const angle = `(pow(${p},0.6)*PI/2)`;
      return { inExpr: `sin(${angle})`, outExpr: `cos(${angle})` };
    }
    case 'long-blend': {
      const angle = `(pow(${p},1.7)*PI/2)`;
      return { inExpr: `sin(${angle})`, outExpr: `cos(${angle})` };
    }
    case 'smart-blend': {
      // Fixed p=1.1 (see the comment on VALID_TRANSITION_TYPES above) —
      // between quick-blend's 0.6 and long-blend's 1.7, still the exact
      // same power-complementary identity for any p.
      const angle = `(pow(${p},1.1)*PI/2)`;
      return { inExpr: `sin(${angle})`, outExpr: `cos(${angle})` };
    }
    case 'neuro': {
      // Patch 3.1: `pOverride`, when supplied, is the REAL per-pair p
      // buildCrossfadeChain computed from this exact pair's own real
      // analysis (neuroPNode) — genuine per-pair adaptivity offline now,
      // not a placeholder. The fixed p=1.3 fallback only fires if this is
      // ever reached without one (shouldn't happen — buildCrossfadeChain
      // always supplies it for a pair neuro mode is building bespoke;
      // kept as a safe default rather than letting a missing value throw).
      // What's still genuinely LIVE-preview-only is the continuously-
      // blended tonal/sweep/stereo-narrow FILTRATION neuro mode also layers
      // on top in the live engine — ffmpeg's filter graph doesn't model
      // time-varying EQ/width the same way, same documented scope boundary
      // filter-sweep/bass-swap's simplified export fallback already has.
      const angle = `(pow(${p},${(pOverride ?? 1.3).toFixed(4)})*PI/2)`;
      return { inExpr: `sin(${angle})`, outExpr: `cos(${angle})` };
    }
    case 'equal-power':
    case 'filter-sweep':
    case 'bass-swap':
    case 'echo-fade':
    default:
      return { inExpr: `sin(PI*${p}/2)`, outExpr: `cos(PI*${p}/2)` };
  }
}

// "echo-fade"'s wet character: appended to the OUTGOING side's filter chain
// only (mirrors the live engine tapping only the departing deck). Delay/decay
// match audioEngine.js's delay(0.18s)+feedback(0.32) wet tap. Feedback well
// under 1 guarantees the repeats decay away within a couple of seconds, well
// inside even a short transition window, so truncation at the segment's own
// boundary is inaudible — no separate cleanup/extension needed here.
function echoSuffix(transitionType, forceEcho, character) {
  // Patch 3.1: forceEcho lets a bespoke neuro pair (echoBlend above its
  // threshold — see neuroEchoBlendNode) get the same wash 'echo-fade' uses,
  // without needing to BE the literal 'echo-fade' type.
  if (transitionType !== 'echo-fade' && !forceEcho) return '';
  // Patch 3.3: mirrors the live engine's echo characters — 'slap' is a
  // shorter delay with lighter decay (a tight slap-back instead of a
  // smeared wash), 'ping' (second pass) is shorter still with noticeably
  // HIGHER feedback — several fast, audible repeats rather than one clean
  // slap-back, same aecho filter, still guaranteed to decay (0.42 gain).
  // 'echo-fade' the plain transition type (not neuro) always keeps the
  // original wash — only a bespoke neuro pair's own character choice ever
  // reaches for 'slap'/'ping'.
  if (character === 'slap') return ',aecho=0.8:0.7:80:0.16';
  if (character === 'ping') return ',aecho=0.8:0.7:35:0.42';
  return ',aecho=0.8:0.7:180:0.32';
}

// Patch 3.6, by direct user request ("этот переключатель должен быть и в
// автоматическом миксе") — the OFFLINE equivalent of the live engine's
// tempo-match ramp (see the matching comment in audioEngine.js's
// _crossfadeToImpl for the full reasoning; same source signal —
// analysis.intro.tempoBpm from estimateTempoBpm in analysis.js — same
// ratio math). ffmpeg's `atempo` filter only accepts a single CONSTANT
// factor per instance; there's no per-frame automation the way
// `volume=eval=frame` gets below. A smooth glide is approximated as a
// handful of short constant-tempo chunks stepping from `fromRatio` toward
// `toRatio` and concatenated back together — small enough steps (roughly
// one per 0.75s) that the "staircase" reads as smooth. Each chunk's
// OUTPUT duration differs slightly from its INPUT duration (that IS what
// time-stretching is), so the concatenated result's total duration drifts
// a little from the nominal `durationSec`; `apad`+`atrim` right after
// forces it back to EXACTLY `durationSec` before this segment ever
// reaches the volume/gain-curve stage below. That stage's expression only
// depends on elapsed seconds within the segment (`t`, via
// `eval=frame`+`asetpts=PTS-STARTPTS`), never on sample count, so this
// normalization is completely transparent to it — the fade shape comes
// out identical whether or not a tempo ramp ran underneath it. Returns
// the label of the final, exactly-`durationSec`-long, PTS-reset segment.
function buildTempoRampFilter(filters, inputLabel, durationSec, fromRatio, toRatio, tag) {
  const steps = Math.max(3, Math.min(8, Math.round(durationSec / 0.75)));
  const chunkLen = durationSec / steps;
  // Bug-hunt finding, caught by an actual ffmpeg run before this ever
  // shipped (see the patch doc's calibration section): re-referencing the
  // SAME filter-graph label as the input to several different `atrim`+
  // `atempo` chains — the obvious way to write this — fails at run time
  // with a confusing "Invalid stream specifier... matches no streams"
  // error, specifically once `atempo` is anywhere in one of those
  // branches (plain `atrim`-only multi-consumption of the same label
  // works fine; this repro'd even when only ONE of the two branches had
  // atempo, and even when mapping the non-atempo one). Root cause
  // untangled empirically: ffmpeg auto-duplicates a multi-consumed pad
  // for plain filters but not reliably once `atempo` sits downstream of
  // it — the fix is the same one ffmpeg's own docs prescribe for
  // deliberately reusing a stream: an explicit `asplit` fan-out BEFORE
  // each chunk's own atrim/atempo chain, verified live to resolve it.
  const splitLabels = Array.from({ length: steps }, (_, k) => `tmrs${tag}_${k}`);
  filters.push(`[${inputLabel}]asplit=${steps}${splitLabels.map((l) => `[${l}]`).join('')}`);
  const chunkLabels = [];
  for (let k = 0; k < steps; k++) {
    const start = k * chunkLen;
    const end = k === steps - 1 ? durationSec : start + chunkLen;
    const localRatio = fromRatio + (toRatio - fromRatio) * ((k + 0.5) / steps);
    const clampedRatio = Math.min(2, Math.max(0.5, localRatio));
    const chunkLabel = `tmr${tag}_${k}`;
    filters.push(`[${splitLabels[k]}]atrim=${start.toFixed(4)}:${end.toFixed(4)},asetpts=PTS-STARTPTS,atempo=${clampedRatio.toFixed(4)}[${chunkLabel}]`);
    chunkLabels.push(chunkLabel);
  }
  const concatLabel = `tmrc${tag}`;
  filters.push(`${chunkLabels.map((l) => `[${l}]`).join('')}concat=n=${steps}:v=0:a=1[${concatLabel}]`);
  const normLabel = `tmrn${tag}`;
  filters.push(`[${concatLabel}]apad=whole_dur=${durationSec.toFixed(4)},atrim=0:${durationSec.toFixed(4)},asetpts=PTS-STARTPTS[${normLabel}]`);
  return normLabel;
}

// Builds the filter_complex pieces that crossfade `cleanedPaths[i]` into
// `cleanedPaths[i+1]` for every adjacent pair, using explicit atrim + a
// power-domain `volume` expression + amix instead of ffmpeg's built-in
// `acrossfade` — acrossfade's preset curves (tri/qsin/par/...) aren't all
// power-complementary, which is exactly the dip bug this replaced. Returns
// { filters, outputLabel }.
//
// `trimStartSec`/`trimEndSec` (Patch 2.9.9.9 addendum): an EXTRA manual trim
// on top of the automatic silence-trim already baked into `durations` (via
// normalizeOneTrack's silenceremove pass). The automatic trim is threshold-
// based — it only removes genuine near-silence, not a track's own gradual
// musical fade-in/fade-out, which can sit well above that threshold for
// several seconds while still audibly ramping. A crossfade landing on that
// region sounds like "fading" even though the crossfade's own gain curve is
// perfectly flat-power — the source material itself is what's fading. This
// applied uniformly to every track (including the very first/last, whose
// edges become the wrap-seam's head/tail in Stage 3) skips past that region
// before any crossfade math ever touches it.
function manualTrim(duration, trimStartSec, trimEndSec) {
  if (trimStartSec <= 0 && trimEndSec <= 0) return null;
  const start = Math.min(trimStartSec, Math.max(0, duration - 0.6));
  const end = Math.min(duration, Math.max(start + 0.3, duration - trimEndSec));
  if (start <= 0.001 && end >= duration - 0.001) return null;
  const startText = start.toFixed(4);
  const endText = end.toFixed(4);
  return {
    filters: `atrim=${startText}:${endText},asetpts=PTS-STARTPTS`,
    duration: Number(endText) - Number(startText)
  };
}

function buildCrossfadeChain(inputLabels, durations, requestedCrossfadeSec, requestedTransitionType, trimStartSec = 0, trimEndSec = 0, neuroMode = false, tracksAnalysis = null, autoTempoMatch = false) {
  const n = inputLabels.length;
  const filters = [];

  // Pre-trim pass: only emits a filter (and a fresh label) for a track that
  // actually needs it, so a mix with trimStartSec=trimEndSec=0 (the default)
  // produces byte-identical output to before this option existed.
  const trims = durations.map((duration) => manualTrim(duration, trimStartSec, trimEndSec));
  const trimmedDurations = durations.map((duration, i) => trims[i]?.duration ?? duration);

  const pairDs = [];
  const pairTypes = [];
  // Patch 3.1: parallel array — null for every pair except a BESPOKE neuro
  // one (real per-pair p + echoBlend, from this exact pair's own analysis;
  // see neuroPNode/neuroEchoBlendNode above), consumed by gainExprPair/
  // echoSuffix below instead of their fixed fallback values.
  const pairNeuroExtras = [];
  // Patch 3.2: this export's own rolling memory for applyNeuroNoveltyNode —
  // scoped to one buildCrossfadeChain call (one export run), the offline
  // equivalent of AudioEngine.neuroHistory living for the whole live session.
  const neuroMem = { lastDuration: null, lastP: null, traitHistory: [] };
  for (let i = 1; i < n; i++) {
    let d;
    let type;
    let extras = null;
    if (neuroMode && tracksAnalysis) {
      const f = neuroFeaturesNode(tracksAnalysis[i - 1], tracksAnalysis[i]);
      const naturalWanted = neuroBaseDurationNode(f);
      const physicalCap = Math.min(trimmedDurations[i - 1] * 0.45, trimmedDurations[i] * 0.45);
      // Dispatch is decided from the NATURAL proposal, before any novelty
      // nudge — the "is this pair physically squeezed" question must stay
      // about real, physical room, not about how much this export has
      // already varied recent durations.
      const dispatch = decideNeuroDispatchNode(f, naturalWanted, physicalCap);
      const rawExtras = dispatch.defer ? null : { p: neuroPNode(f), echoBlend: neuroEchoBlendNode(f) };
      const novel = applyNeuroNoveltyNode(naturalWanted, rawExtras, neuroMem, f.outTempoBpm);
      d = Math.max(0.3, Math.min(novel.duration, physicalCap));
      if (dispatch.defer) {
        // This pair is common/simple (or physically squeezed) enough that
        // neuro mode itself deferred to the existing, already-proven auto
        // system — same rule, same reasoning as decideNeuroDispatch in
        // audioEngine.js, just evaluated here instead of live.
        type = resolveTransitionType('auto', d, novel.duration, i - 1);
      } else {
        type = 'neuro';
        // Patch 3.3, second pass: mirrors the live engine's own THREE-way
        // echoCharacter (computeNeuroPlan in audioEngine.js) — the only one
        // of the four DSP-character choices with a real offline equivalent
        // (aecho), the rest stay live-preview-only per the documented scope
        // boundary at the top of this file. No longer crestAvg-based (see
        // audioEngine.js's own comment on why that was changed — it was
        // accidentally identical to sweepCharacter's condition, so the two
        // always moved together instead of being independent choices);
        // gainDelta/widthMax thresholds recalibrated against the same real
        // library, see the matching comment in audioEngine.js.
        extras = {
          p: novel.p,
          echoBlend: novel.echoBlend,
          echoCharacter: Math.abs(f.gainDelta) > 0.45 ? 'slap' : (f.widthMax > 0.8 ? 'ping' : 'wash')
        };
      }
    } else {
      d = Math.max(0.3, Math.min(requestedCrossfadeSec, trimmedDurations[i - 1] * 0.45, trimmedDurations[i] * 0.45));
      // "auto" is resolved per-pair (a short jingle-to-jingle pair reads
      // differently than a roomy pair elsewhere in the same mix).
      type = resolveTransitionType(requestedTransitionType, d, requestedCrossfadeSec, i - 1);
    }
    pairDs.push(d);
    pairTypes.push(type);
    pairNeuroExtras.push(extras);
  }

  const concatLabels = [];
  for (let i = 0; i < n; i++) {
    const label = inputLabels[i];
    const dur = trimmedDurations[i];
    const leftD = i > 0 ? pairDs[i - 1] : 0;
    const rightD = i < n - 1 ? pairDs[i] : 0;
    const midStart = leftD;
    const midEnd = Math.max(midStart, dur - rightD);
    const hasMiddle = midEnd > midStart + 0.001;
    const segments = [...(i > 0 ? ['head'] : []), ...(hasMiddle ? ['middle'] : []), ...(i < n - 1 ? ['tail'] : [])];
    const inputs = Object.fromEntries(segments.map((segment) => [segment, label]));
    if (trims[i]) {
      const trimmedLabel = `trm${i}`;
      filters.push(`[${label}]${trims[i].filters}[${trimmedLabel}]`);
      if (segments.length === 1) {
        inputs[segments[0]] = trimmedLabel;
      } else {
        // A named filter output can only feed one input pad. Fan out the
        // trimmed audio explicitly before using the head, middle and tail.
        const pads = segments.map((segment) => {
          inputs[segment] = `${trimmedLabel}_${segment}`;
          return `[${inputs[segment]}]`;
        });
        filters.push(`[${trimmedLabel}]asplit=${pads.length}${pads.join('')}`);
      }
    }

    if (i > 0) {
      const leftExtras = pairNeuroExtras[i - 1];
      const { inExpr } = gainExprPair(pairTypes[i - 1], leftD, leftExtras && leftExtras.p);
      filters.push(`[${inputs.head}]atrim=0:${leftD.toFixed(4)},asetpts=PTS-STARTPTS,volume=eval=frame:volume='${inExpr}'[h${i}]`);
    }
    if (hasMiddle) {
      filters.push(`[${inputs.middle}]atrim=${midStart.toFixed(4)}:${midEnd.toFixed(4)},asetpts=PTS-STARTPTS[m${i}]`);
    }
    if (i < n - 1) {
      const rightExtras = pairNeuroExtras[i];
      const { outExpr } = gainExprPair(pairTypes[i], rightD, rightExtras && rightExtras.p);
      const forceEcho = !!(rightExtras && rightExtras.echoBlend > 0.08);
      const rawTailLabel = `tlraw${i}`;
      filters.push(`[${inputs.tail}]atrim=${(dur - rightD).toFixed(4)}:${dur.toFixed(4)},asetpts=PTS-STARTPTS[${rawTailLabel}]`);
      // Patch 3.6 — auto tempo-match (see buildTempoRampFilter's own
      // comment): only engages when the toggle is on AND both sides of
      // THIS pair have an honest tempo reading, exactly like the live
      // engine's version; silently skipped (tailSource stays the plain
      // trimmed segment) otherwise — never fabricates a ratio.
      // This tail belongs to pairDs[i]/pairTypes[i] — the pair FROM track i
      // TO track i+1 (pairDs[k] is always "track k -> track k+1", filled by
      // the earlier `for (let i = 1; i < n; i++)` loop at pairDs[i-1]) — so
      // the OUTGOING side's analysis is tracksAnalysis[i] and the INCOMING
      // side's is tracksAnalysis[i + 1], not i-1/i (caught live: a first
      // off-by-one version of this indexed i-1/i, which for i=0 read
      // tracksAnalysis[-1] === undefined and silently never engaged at
      // all — confirmed via an actual ffmpeg run producing no tmr* filters
      // before this fix).
      let tailSource = rawTailLabel;
      const outTempo = autoTempoMatch && tracksAnalysis && tracksAnalysis[i] && tracksAnalysis[i].intro ? tracksAnalysis[i].intro.tempoBpm : null;
      const inTempo = autoTempoMatch && tracksAnalysis && tracksAnalysis[i + 1] && tracksAnalysis[i + 1].intro ? tracksAnalysis[i + 1].intro.tempoBpm : null;
      if (outTempo && inTempo) {
        // Patch 3.5, by direct user request — same ±10% cap as the live
        // engine (see AUTO_TEMPO_MATCH_MAX_FRACTION's comment in
        // renderer/audioEngine.js): the tempo READING can be honestly
        // wrong by more than that, so the ratio itself is capped before
        // it ever reaches buildTempoRampFilter, not just the final rate.
        const rawRatio = inTempo / outTempo;
        const cappedRatio = Math.min(1.1, Math.max(0.9, rawRatio));
        // Patch 3.7 bug-hunt — see NEURO_LEGACY_REFERENCE_DURATION's own
        // comment: scales the DEVIATION from 1, never the ±10% ceiling
        // itself, and only for a neuro pair (a classical pair's own
        // crossfadeSec was never touched by the neuro duration change, so
        // this is a no-op — scale === 1 — for it either way).
        const offlineNeuroScale = pairTypes[i] === 'neuro' ? Math.min(1, rightD / NEURO_LEGACY_REFERENCE_DURATION) : 1;
        const scaledCappedRatio = 1 + (cappedRatio - 1) * offlineNeuroScale;
        tailSource = buildTempoRampFilter(filters, rawTailLabel, rightD, 1, scaledCappedRatio, i);
      }
      filters.push(`[${tailSource}]volume=eval=frame:volume='${outExpr}'${echoSuffix(pairTypes[i], forceEcho, rightExtras && rightExtras.echoCharacter)}[tl${i}]`);
    }
    if (hasMiddle) concatLabels.push(`m${i}`);
    if (i < n - 1) {
      filters.push(`[tl${i}][h${i + 1}]amix=inputs=2:duration=longest:normalize=0[bl${i}]`);
      concatLabels.push(`bl${i}`);
    }
  }

  const outputLabel = 'mixout';
  const concatInputs = concatLabels.map((l) => `[${l}]`).join('');
  filters.push(`${concatInputs}concat=n=${concatLabels.length}:v=0:a=1[${outputLabel}]`);
  return { filters, outputLabel };
}

/**
 * options = {
 *   tracks: [{
 *     id, filePath,
 *     segmentStartSec, segmentEndSec,   // optional, Patch 3.0 — a split-off part's own bounds
 *     analysis: {                       // optional, Patch 3.1 — required for real per-pair neuroMode
 *       bassEnergy, midEnergy, trebleEnergy, gainScalar, crestFactor, stereoWidth
 *     } | null
 *   }],                                 // order = playback order
 *   crossfadeSec: number,             // 2-40
 *   targetMinutes: number,            // capped to 180
 *   format: 'mp3'|'wav'|'m4a'|'flac',
 *   bitrate: number,                  // kbps, lossy formats only
 *   transitionType: string,
 *   neuroMode: boolean,                // Patch 3.1 — only takes effect when transitionType is 'neuro'; see neuroFeaturesNode and friends above
 *   trimStartSec: number,             // 0-20, extra manual edge trim (Patch 2.9.9.9 addendum)
 *   trimEndSec: number,               // 0-20
 *   autoTempoMatch: boolean,          // Patch 3.6 — offline tempo-match ramp, independent of neuroMode; see buildTempoRampFilter
 *   outPath: string
 * }
 */
async function renderInfiniteMix(options, onProgress) {
  const tracks = options.tracks || [];
  if (tracks.length === 0) throw new Error('Не выбраны треки для микса');

  const crossfadeSec = Math.min(Math.max(options.crossfadeSec || 6, 2), 40);
  const transitionType = VALID_TRANSITION_TYPES.has(options.transitionType) ? options.transitionType : 'auto';
  // Patch 3.1 — neuro MODE (not just transitionType==='neuro' as a manual
  // pick): when on, buildCrossfadeChain computes a genuine per-pair
  // dispatch/duration/p from each pair's own real analysis (see
  // neuroFeaturesNode and friends above) instead of the fixed p=1.3/
  // requested-duration fallback a bare 'neuro' transitionType alone gets.
  const neuroMode = !!options.neuroMode && transitionType === 'neuro';
  const targetSeconds = Math.min(Math.max(Math.round((options.targetMinutes || 60) * 60), 30), MAX_TARGET_SECONDS);
  const format = CODEC_BY_FORMAT[options.format] ? options.format : 'mp3';
  const codecInfo = CODEC_BY_FORMAT[format];
  const bitrate = options.bitrate || 192;
  const trimStartSec = Math.min(Math.max(options.trimStartSec || 0, 0), 20);
  const trimEndSec = Math.min(Math.max(options.trimEndSec || 0, 0), 20);
  // Patch 3.6 — independent of neuroMode (see buildTempoRampFilter's own
  // comment): layers onto whichever transitionType is actually in effect.
  const autoTempoMatch = !!options.autoTempoMatch;
  const outPath = options.outPath;
  if (!outPath) throw new Error('Не указан путь для сохранения файла');

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campmix-'));
  const report = (stage, percent, extra) => onProgress && onProgress({ stage, percent, ...extra });

  try {
    // ---- Stage 1: per-track silence trim + loudness normalize ----
    // Each track's normalize pass is an independent, CPU-bound ffmpeg
    // subprocess with no cross-track dependency, so they run with limited
    // concurrency instead of strictly one-at-a-time — a real speedup on the
    // multi-core Macs this targets, especially for a mix with many tracks.
    // `cleanedPaths` is still filled in the ORIGINAL track order regardless
    // of finish order, since Stage 2's crossfade chain depends on it.
    const cleanedPaths = new Array(tracks.length);
    const NORMALIZE_CONCURRENCY = Math.min(4, Math.max(1, os.cpus().length - 1), tracks.length);
    let normalizeCompleted = 0;
    let nextIndex = 0;
    async function normalizeWorker() {
      while (nextIndex < tracks.length) {
        const i = nextIndex++;
        const t = tracks[i];
        const outFile = path.join(workDir, `clean_${i}_${hashOf(t.filePath)}.wav`);
        // Patch 3.0: a split-off part (see app.js's split editor) must only
        // ever render its own slice of the source file — passed through as
        // segmentStartSec/segmentEndSec on the track entry.
        const segmentBounds = (typeof t.segmentStartSec === 'number' && typeof t.segmentEndSec === 'number')
          ? { startSec: t.segmentStartSec, endSec: t.segmentEndSec }
          : null;
        cleanedPaths[i] = await normalizeOneTrack(t.filePath, outFile, workDir, i, segmentBounds);
        normalizeCompleted++;
        report('normalize', Math.round((normalizeCompleted / tracks.length) * 100), { track: t.filePath, index: i, total: tracks.length });
      }
    }
    await Promise.all(Array.from({ length: NORMALIZE_CONCURRENCY }, normalizeWorker));

    // ---- Stage 2: chain crossfade all tracks into one seamless-internally mix ----
    const mixPath = path.join(workDir, 'mix.wav');
    report('mixing', 0, {});
    if (cleanedPaths.length === 1) {
      const source = cleanedPaths[0];
      const trim = (trimStartSec || trimEndSec)
        ? manualTrim(await probeDuration(source), trimStartSec, trimEndSec)
        : null;
      if (trim) {
        await runFfmpeg((cmd) => cmd.input(source).audioFilters(trim.filters).output(mixPath));
      } else {
        fs.copyFileSync(source, mixPath);
      }
    } else {
      // A crossfade can't be longer than either side of the transition, or
      // the shorter clip gets truncated mid-fade — clamp per-pair so a short
      // jingle next to a long ambient track can't break the whole render.
      const cleanedDurations = [];
      for (const p of cleanedPaths) cleanedDurations.push(await probeDuration(p));

      const inputLabels = cleanedPaths.map((_, i) => String(i));
      // Patch 3.6: no longer gated on neuroMode alone — autoTempoMatch reads
      // the same per-track analysis independent of transition type, so it
      // needs tracksAnalysis available regardless (still null-safe per pair
      // either way; buildCrossfadeChain's neuro-specific branch stays gated
      // on neuroMode exactly as before).
      const tracksAnalysis = (neuroMode || autoTempoMatch) ? tracks.map((t) => t.analysis || null) : null;
      const { filters, outputLabel } = buildCrossfadeChain(inputLabels, cleanedDurations, crossfadeSec, transitionType, trimStartSec, trimEndSec, neuroMode, tracksAnalysis, autoTempoMatch);

      await runFfmpeg((cmd) => {
        cleanedPaths.forEach((p) => cmd.input(p));
        return cmd
          .complexFilter(filters)
          .outputOptions(['-map', `[${outputLabel}]`])
          .output(mixPath);
      });
    }
    report('mixing', 100, {});

    // ---- Stage 3: fold the mix's tail into its head so it loops seamlessly ----
    report('looping', 0, {});
    const mixDuration = await probeDuration(mixPath);
    const wrapX = Math.min(crossfadeSec, mixDuration / 3);
    const loopUnitPath = path.join(workDir, 'loopunit.wav');

    if (wrapX < 0.3 || mixDuration < 2) {
      // Too short to safely wrap-crossfade — just use the mix as-is.
      fs.copyFileSync(mixPath, loopUnitPath);
    } else {
      const middleEnd = Math.max(mixDuration - wrapX, wrapX);
      const wrapType = resolveTransitionType(transitionType, wrapX, crossfadeSec);
      // The wrap seam repeats every single time the exported file loops —
      // potentially hundreds of times over a 3-hour file — so a type that's
      // meant to be a one-off attention-grabbing beat (a silence gap, a
      // stinger hit) would turn into a jarring, predictable tic instead of
      // staying invisible. Downgrade just those two for the seam only; every
      // other type (including echo-fade, which repeats pleasantly) is kept.
      const REPETITIVE_UNFRIENDLY = new Set(['scene-cut', 'impact']);
      const effectiveWrapType = REPETITIVE_UNFRIENDLY.has(wrapType) ? 'equal-power' : wrapType;
      const wrapCurves = gainExprPair(effectiveWrapType, wrapX);
      await runFfmpeg((cmd) =>
        cmd
          .input(mixPath)
          .complexFilter([
            `[0]atrim=0:${wrapX.toFixed(4)},asetpts=PTS-STARTPTS,volume=eval=frame:volume='${wrapCurves.inExpr}'[head]`,
            `[0]atrim=${(mixDuration - wrapX).toFixed(4)}:${mixDuration.toFixed(4)},asetpts=PTS-STARTPTS,volume=eval=frame:volume='${wrapCurves.outExpr}'${echoSuffix(effectiveWrapType)}[tail]`,
            `[0]atrim=${wrapX.toFixed(4)}:${middleEnd.toFixed(4)},asetpts=PTS-STARTPTS[middle]`,
            '[tail][head]amix=inputs=2:duration=longest:normalize=0[blended]',
            '[blended][middle]concat=n=2:v=0:a=1[loopunit]'
          ])
          .outputOptions(['-map', '[loopunit]'])
          .output(loopUnitPath)
      );
    }
    report('looping', 100, {});

    // ---- Stage 4: tile the seamless loop unit to fill the target length, then encode ----
    report('exporting', 0, {});
    const loopUnitDuration = await probeDuration(loopUnitPath);
    const loopsNeeded = Math.max(1, Math.ceil(targetSeconds / loopUnitDuration));

    await runFfmpeg((cmd) => {
      let built = cmd
        .input(loopUnitPath)
        .inputOptions(['-stream_loop', String(loopsNeeded - 1)])
        .outputOptions(['-t', String(targetSeconds)])
        .audioCodec(codecInfo.codec);
      if (codecInfo.lossy) built = built.audioBitrate(bitrate);
      return built.output(outPath);
    }, (p) => {
      const pct = p.percent ? Math.min(100, Math.round(p.percent)) : undefined;
      report('exporting', pct, {});
    });
    report('exporting', 100, {});

    return outPath;
  } finally {
    fs.rm(workDir, { recursive: true, force: true }, () => {});
  }
}

// Trims lead/tail silence and loudness-normalizes one track, with a
// graceful fallback chain instead of letting one pathological track sink
// the whole export.
//
// `silenceremove`'s "start of non-silence" detector requires a CONTINUOUS
// stretch of at least `start_duration` above the threshold — a track made
// almost entirely of short, sharp, percussive hits (each well under that
// duration) with quiet space between them never satisfies that anywhere in
// the file, so the filter strips the ENTIRE track to nothing rather than
// just the lead-in silence it was meant to trim. That's a real, findable
// case (a sparse war-drum solo, exactly the kind of track the "impact"
// transition's punchiness detection is built for) — not just a synthetic
// test artifact. If the primary pass comes back empty/degenerate, retry
// without the silence trim (loudnorm only); if even that's degenerate
// (pathological or corrupt input), fall back to the untouched original —
// export continues either way instead of failing on "Не удалось определить
// длительность файла" with no indication of which track or why.
async function normalizeOneTrack(filePath, outFile, workDir, index, segmentBounds) {
  const MIN_VALID_SECONDS = 0.5;
  // Patch 3.0: a split-off part's own [startSec,endSec) pre-trim, applied
  // BEFORE silence-trim/loudnorm even runs — same reasoning as
  // buildCrossfadeChain's trimStartSec/trimEndSec pre-pass (Patch 2.9.9.9
  // addendum): whatever comes after this shouldn't ever see audio outside
  // this part's own bounds, including the passthrough fallback.
  const segPrefix = segmentBounds
    ? [`atrim=${Math.max(0, segmentBounds.startSec).toFixed(4)}:${Math.max(0, segmentBounds.endSec).toFixed(4)}`, 'asetpts=PTS-STARTPTS']
    : [];

  async function tryFilters(filters, dest) {
    await runFfmpeg((cmd) =>
      cmd.input(filePath).audioFilters([...segPrefix, ...filters]).audioChannels(2).audioFrequency(44100).output(dest)
    );
    try {
      const d = await probeDuration(dest);
      return d >= MIN_VALID_SECONDS ? d : null;
    } catch {
      return null;
    }
  }

  // Attempt 1: full trim + loudness normalize (the common, fast path).
  const fullChain = [
    'silenceremove=start_periods=1:start_duration=0.08:start_threshold=-45dB',
    'areverse',
    'silenceremove=start_periods=1:start_duration=0.08:start_threshold=-45dB',
    'areverse',
    'loudnorm=I=-16:TP=-1.5:LRA=11'
  ];
  if (await tryFilters(fullChain, outFile)) return outFile;

  // Attempt 2: loudness normalize only, no silence trim — covers tracks
  // that are legitimately silence-trim-hostile (sparse percussive content).
  const loudnormOnly = path.join(workDir, `clean_${index}_loudnorm_only.wav`);
  if (await tryFilters(['loudnorm=I=-16:TP=-1.5:LRA=11'], loudnormOnly)) return loudnormOnly;

  // Attempt 3: last resort — resample/channel-map the untouched original
  // (still respecting the segment's own bounds, if any). No loudness
  // matching, but the track survives in the export rather than silently
  // vanishing or aborting the whole mix.
  const passthrough = path.join(workDir, `clean_${index}_passthrough.wav`);
  await runFfmpeg((cmd) => {
    let built = cmd.input(filePath);
    if (segPrefix.length) built = built.audioFilters(segPrefix);
    return built.audioChannels(2).audioFrequency(44100).output(passthrough);
  });
  return passthrough;
}

function hashOf(str) {
  return crypto.createHash('md5').update(str).digest('hex').slice(0, 8);
}

module.exports = {
  renderInfiniteMix,
  MAX_TARGET_SECONDS,
  // Exposed for testing/calibration only (same reasoning as
  // window.CampMixDebug in app.js) — lets a test script exercise the exact
  // shipped dispatch/duration/p formulas directly instead of maintaining a
  // second, could-drift-out-of-sync copy just for verification.
  neuroFeaturesNode,
  decideNeuroDispatchNode,
  neuroBaseDurationNode,
  neuroPNode,
  neuroEchoBlendNode,
  applyNeuroNoveltyNode,
  NEURO_MAX_DURATION,
  NEURO_MIN_DURATION,
  buildCrossfadeChain,
  buildTempoRampFilter
};
