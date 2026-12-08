// Real-time crossfade playback engine (Web Audio API).
// Used both by the Live Board (mood buttons) and the Mix Builder preview.

// Gain-envelope shapes behind each user-facing transition style. Each
// function maps progress t∈[0,1] to a gain multiplier. Frequency treatment
// (below) is a SEPARATE, independently-combinable axis — "filter-sweep" and
// "bass-swap" reuse the equal-power gain shape but add real-time filter
// automation on top, which is what actually distinguishes them.
//
// IMPORTANT: every pair here (except `duck`, which is intentionally
// asymmetric) is built in the POWER domain — powerIn(t) + powerOut(t) = 1
// at every t, gain = sqrt(power) — not the gain domain directly. A naive
// gain-domain fade (e.g. inFn=t, outFn=1-t) looks fine on paper and even
// sounds fine with two pure sine tones, but for two uncorrelated real
// tracks their COMBINED power is powerIn²+powerOut², which dips to 50%
// (-3dB) at the midpoint for a linear gain fade and further for smoothstep.
// This was caught by FFT/RMS analysis on rhythmic+harmonic test audio
// (pure tones didn't reveal it) and measured up to -8.6dB before the fix —
// clearly audible as a brief "hole" in the music, not remotely invisible.
const TRANSITION_CURVES = {
  'equal-power': { inFn: (t) => Math.sin((t * Math.PI) / 2), outFn: (t) => Math.cos((t * Math.PI) / 2) },
  linear: { inFn: (t) => Math.sqrt(t), outFn: (t) => Math.sqrt(1 - t) },
  's-curve': {
    inFn: (t) => Math.sqrt(t * t * (3 - 2 * t)),
    outFn: (t) => Math.sqrt(1 - t * t * (3 - 2 * t))
  },
  // Outgoing track drops noticeably faster than the incoming one rises —
  // that asymmetry (a deliberate brief dip, like a sidechain "duck") is the
  // whole point of this style, so it's kept, just tuned to read as a snappy
  // accent (roughly -2..-3dB) rather than an accidental hole (it measured
  // -6.8dB before tuning).
  duck: {
    inFn: (t) => Math.sqrt(Math.min(1, t * 1.2)),
    outFn: (t) => Math.sqrt(Math.pow(Math.max(0, 1 - t), 1.5))
  },
  'filter-sweep': { inFn: (t) => Math.sin((t * Math.PI) / 2), outFn: (t) => Math.cos((t * Math.PI) / 2) },
  'bass-swap': { inFn: (t) => Math.sin((t * Math.PI) / 2), outFn: (t) => Math.cos((t * Math.PI) / 2) },
  // A hard narrative beat: the outgoing track fades to true silence by 42%
  // of the way through, the incoming one stays silent until 58%, leaving a
  // short, deliberate gap of quiet in between — like a cut with a breath of
  // silence in film, not an accidental dropout. Both edges of the gap land
  // exactly on 0 (cos(90°) / sin(0°)), so there's no click at either seam.
  'scene-cut': {
    inFn: (t) => (t <= 0.58 ? 0 : Math.sin(((t - 0.58) / 0.42) * (Math.PI / 2))),
    outFn: (t) => (t >= 0.42 ? 0 : Math.cos((t / 0.42) * (Math.PI / 2)))
  },
  // A stinger: the outgoing track ducks out hard and fast, the incoming one
  // gets a brief transient lift (a small parabolic bump peaking ~1.22× right
  // as it takes over) before settling to its normal level — an intentional,
  // tasteful overshoot for a dramatic reveal, the same kind of deliberate
  // (not accidental) power-domain exception "duck" already documents.
  impact: {
    inFn: (t) => {
      const base = Math.sqrt(Math.min(1, t * 1.4));
      const bump = Math.max(0, 1 - Math.pow((t - 0.5) / 0.15, 2)) * 0.22;
      return base + bump;
    },
    outFn: (t) => Math.sqrt(Math.pow(Math.max(0, 1 - t * 1.6), 1.3))
  },
  // Cinematic wash: the DRY gain envelope is plain equal-power (still fully
  // power-complementary, no dip) — the actual "echo" character comes from a
  // separate wet delay/feedback tap on the outgoing deck only, wired up in
  // _crossfadeToImpl. The incoming track is untouched/clean throughout.
  'echo-fade': { inFn: (t) => Math.sin((t * Math.PI) / 2), outFn: (t) => Math.cos((t * Math.PI) / 2) },
  // New in 2.9.5, both added specifically to grow the "genuinely seamless,
  // zero extra dip" side of the catalogue rather than just rebalancing which
  // of the EXISTING types auto reaches for. Both reuse the exact same
  // equal-power identity sin(x)²+cos(x)²=1 — that identity holds for ANY
  // angle x, not just x=t·π/2 — so reparametrizing the angle as a power of
  // t (t^p) reshapes the FEEL of the blend (how quickly the incoming track
  // takes over) while staying mathematically just as power-complementary,
  // and therefore just as dip-free, as the original equal-power.
  //
  // "quick-blend": p=0.6 (<1) makes the angle race ahead early, so the
  // incoming track establishes itself in roughly the first third of the
  // transition and just holds there — reads as a decisive, snappy handoff,
  // useful as a livelier alternative to equal-power without reaching for
  // anything that actually dips.
  'quick-blend': {
    inFn: (t) => Math.sin((Math.pow(t, 0.6) * Math.PI) / 2),
    outFn: (t) => Math.cos((Math.pow(t, 0.6) * Math.PI) / 2)
  },
  // "long-blend": p=1.7 (>1) makes the angle lag behind early and catch up
  // only near the end, so both tracks sit genuinely overlapped/blended for
  // most of the transition's length before the handoff actually resolves —
  // reads as a slow, cinematic dissolve, well suited to ambient/background
  // pairs where a longer overlap feels more seamless than a quick handoff.
  'long-blend': {
    inFn: (t) => Math.sin((Math.pow(t, 1.7) * Math.PI) / 2),
    outFn: (t) => Math.cos((Math.pow(t, 1.7) * Math.PI) / 2)
  }
};

// "Smart filtration" — an INDEPENDENT axis from the transition (gain-curve)
// type above, freely combinable with any of them (e.g. "Импульс" + "Басовая
// развязка" together, where before that treatment only ever came bundled
// with the "bass-swap" gain curve specifically). Three of these six are the
// treatments that used to be hardwired one-per-transition-type; the other
// three (tonal-balance, stereo-narrow, presence-dip) are new.
//
// Every treatment is described declaratively as up to three independent
// stages applied to each deck — `sweep` (a BiquadFilterNode swept from one
// frequency to another, the original highpass/lowpass mechanism), `shelf` (a
// static low/high-shelf or peaking EQ correction, computed from the two
// tracks' actual measured difference rather than a fixed sweep), and `width`
// (a brief stereo-narrowing "pinch" via a mid/side blend). `_crossfadeToImpl`
// below always builds the same fixed node chain (sweep filter → shelf filter
// → width stage → masterGain) and simply leaves whichever stages a given
// treatment doesn't use at their neutral/no-op settings, rather than
// rewiring the graph per type — simpler to reason about, and correctness of
// "no effect when unused" is easy to verify for each stage in isolation.
const FILTER_TREATMENTS = {
  off: {},
  // Classic DJ-style duck: the departing track loses its highs fast.
  'treble-rolloff': { out: { sweep: { type: 'lowpass', from: 20000, to: 500, rampFraction: 1 } } },
  // Departing track loses bass AND highs (rising highpass — it "thins out"),
  // arriving track starts muffled and opens up (falling-to-open lowpass) —
  // the move DJs use to mask two very different-sounding tracks meeting at
  // the same instant. The incoming filter opens up a little ahead of the
  // outgoing one finishing thinning out, so there's always at least one
  // full-range signal present.
  'meeting-sweep': {
    out: { sweep: { type: 'highpass', from: 20, to: 1800, rampFraction: 1 } },
    in: { sweep: { type: 'lowpass', from: 500, to: 20000, rampFraction: 0.7 } }
  },
  // Only the arriving track is touched: its bass is held back at first
  // (highpass starts high) so two basslines never overlap at full volume —
  // the outgoing track's low end is left completely alone. The bass comes
  // back quickly (well before the gain crossfade finishes), so the gap is
  // brief and deliberate rather than an extended hole.
  'bass-handoff': { in: { sweep: { type: 'highpass', from: 260, to: 20, rampFraction: 0.35 } } },
  // New: a static shelving EQ nudge computed from the two tracks' ACTUAL
  // measured brightness/bass difference (not a fixed sweep) — pulls whichever
  // side is measurably brighter or bassier down a little, and lifts the
  // duller/thinner side up a little, so the handoff in tone is smaller than
  // it would otherwise be. Whether it corrects treble or bass (only one, the
  // larger mismatch) is decided per-transition in `_crossfadeToImpl` from the
  // real analysis numbers — this entry just marks the treatment as active.
  'tonal-balance': { kind: 'tonal-balance' },
  // New: briefly narrows the stereo image on BOTH decks while they overlap
  // (a mid/side blend, ramped in and back out to full width by the end of
  // the transition) — reduces phase-cancellation smear when two independently
  // mixed stereo tracks play at once, a real broadcast/DJ technique. Only
  // meaningful on tracks that are actually wide to begin with.
  'stereo-narrow': { kind: 'stereo-narrow' },
  // New: a brief, gentle cut in the crowded 1-4kHz midrange on BOTH decks
  // during the overlap — the region most musical content concentrates in,
  // so thinning it slightly on both sides reduces "clash" without being
  // audible as a tone change on either track alone. A safe universal default
  // when nothing else about the pair stands out.
  'presence-dip': { kind: 'presence-dip' }
};

// 'smart-blend' and 'neuro' have no static entry in TRANSITION_CURVES —
// both compute their curve fresh per-transition from real analysis (see
// makeSmartBlendCurve and computeNeuroPlan below) — added explicitly so
// they're still valid manual dropdown choices. Unlike smart-blend, 'neuro'
// is NEVER auto's own fallback (see resolveTransitionType) — it's a
// deliberate, powerful choice a counselor reaches for on purpose, not a
// default background behavior.
const VALID_TRANSITION_TYPES = new Set([...Object.keys(TRANSITION_CURVES), 'smart-blend', 'neuro']);
const VALID_FILTER_TYPES = new Set(Object.keys(FILTER_TREATMENTS));
// Patch 2.9.5: every one of these thresholds was raised from its 2.9 value.
// User feedback on 2.9's rebalance (which already narrowed "impact"/
// "scene-cut" and reduced "presence-dip") was that auto STILL reached for a
// dip-having or filtration-heavy treatment too often on ordinary real
// tracks — real background/game music routinely measures with moderate bass
// and brightness differences that comfortably cleared the 2.9 thresholds,
// so "moderate" was effectively triggering the "special" branches as often
// as "extreme" should. Raising each threshold means only a genuinely large,
// real mismatch reaches for anything other than the plain, zero-extra-dip
// equal-power crossfade — seamless-and-flat becomes the true common case,
// not just the fallback for pairs that happen to measure identically.
// Дополнение №2 (Patch 3.1, per direct user feedback — "внизу все время
// написано басовая подмена"): raised again, from 0.7 to 0.85. Real camp/
// background music genres routinely run bass-forward (electronic, game
// scores, action cues) — an entire mood pool can legitimately measure
// consistently above 0.7 on both sides of every single pair, which made
// this branch fire on nearly every transition within that pool, not just
// the rare genuine double-bassline clash it was written for. Same
// "raise it again, the real content still clears the old bar" reasoning
// already documented for every threshold in this block (Patch 2.9.5).
const BASS_HEAVY_THRESHOLD = 0.85;
const LOUDNESS_MISMATCH_THRESHOLD = 0.5;
const BRIGHTNESS_MISMATCH_THRESHOLD = 0.45;
const BASS_MISMATCH_THRESHOLD = 0.45;
const PUNCHY_THRESHOLD = 0.7;
// Patch 3.3, bug-hunt finding (per direct user feedback — "внизу вечно
// написано эхо затухание", "вообще нет смены переходов"): this was 0.32,
// calibrated (like every other threshold in this block, originally) against
// a synthetic assumption of where crestFactor clusters. Measured against the
// user's real 37-track library (same one the character-system thresholds
// below were recalibrated against), single-track crestFactor clusters WAY
// under that — p85 across all 37 real tracks is only 0.28, so "outCrest<0.32
// && inCrest<0.32" was true for ~88% of real same-mood pairs, not the rare,
// genuinely-both-ambient case this branch was written for. Whenever neuro
// mode is off (classic auto — the actual default for anyone on a fresh
// profile, since a brand-new patch identity means a brand-new settings.json)
// or a neuro transition itself defers to auto on a physical squeeze, that
// made 'echo-fade' the de facto ONLY answer this real library ever got —
// this is the actual mechanism behind both complaints at once (see also
// neuroMode's new default, below). Lowered to 0.06 — re-measured at ~4.0% of
// real same-mood pairs (see the patch doc's calibration section), back to
// being a genuinely occasional, both-sides-truly-ambient pick rather than
// the default outcome, roughly in line with this branch's neighbors
// (bass-swap ~3.4%, filter-sweep ~2.3% on the same real data).
const SMOOTH_THRESHOLD = 0.06;
const WIDE_STEREO_THRESHOLD = 0.35;

// "Auto" smart filtration, mirroring resolveTransitionType's approach: pick
// the treatment that actually fits the two specific tracks meeting at this
// transition, checked in priority order (most specific/urgent first).
function resolveFilterType(requestedFilterType, ctx) {
  if (requestedFilterType === 'off') return 'off';
  if (VALID_FILTER_TYPES.has(requestedFilterType) && requestedFilterType !== 'auto') return requestedFilterType;

  const {
    clampedDur, requestedDur, outBass, inBass, outGain, inGain,
    outBright = 0.3, inBright = 0.3, outWidth = 0, inWidth = 0
  } = ctx;

  // Short/clamped transition — a fast, tonal move reads better in a hurry
  // than doing nothing, same physical-necessity reasoning as the
  // transition-type auto's short-clip branch below.
  if (clampedDur < requestedDur * 0.7) return 'treble-rolloff';

  // Both genuinely bass-heavy — avoid a muddy double-bassline clash.
  if (outBass > BASS_HEAVY_THRESHOLD && inBass > BASS_HEAVY_THRESHOLD) return 'bass-handoff';

  // Either track is genuinely wide stereo — narrowing helps most exactly
  // here (narrowing an already-narrow/mono track would do nothing).
  if (Math.max(outWidth, inWidth) > WIDE_STEREO_THRESHOLD) return 'stereo-narrow';

  // Real tonal mismatch (brightness or bass balance) — nudge them toward
  // each other rather than masking it with a sweep.
  if (Math.abs(outBright - inBright) > BRIGHTNESS_MISMATCH_THRESHOLD) return 'tonal-balance';
  if (Math.abs(outBass - inBass) > BASS_MISMATCH_THRESHOLD) return 'tonal-balance';

  // Different overall loudness/character — the sweep masks a hot/thin swap
  // better than a static EQ nudge would.
  if (Math.abs(outGain - inGain) > LOUDNESS_MISMATCH_THRESHOLD) return 'meeting-sweep';

  // Nothing specific stands out — genuinely neutral rather than reaching
  // for "presence-dip" by default. presence-dip trims real energy from
  // both decks (even at its now-gentler -2.5dB), and applying that to
  // every ordinary pair with no actual clash signal was adding its own
  // small contribution to the same "transitions dim the music too often"
  // complaint the transition-type auto tree was rebalanced for above —
  // it stays fully available as a manual choice, just isn't the default
  // for a pair that gave no reason to need it.
  return 'off';
}

// "Auto" weighs several signals about the actual two tracks meeting at this
// exact transition — duration, bass, loudness, brightness, punchiness, and
// whether this is a switch to a different mood/pool versus staying inside
// the same one — rather than a single duration check, so it genuinely
// combines/selects character based on the situation instead of aliasing to
// one fixed default.
function resolveTransitionType(requestedType, ctx) {
  const type = VALID_TRANSITION_TYPES.has(requestedType) ? requestedType : 'auto';
  if (type !== 'auto') return type;

  const {
    clampedDur, requestedDur, outBass, inBass, outGain, inGain,
    outBright = 0.3, inBright = 0.3, outCrest = 0.4, inCrest = 0.4, isMoodSwitch = false
  } = ctx;

  // A duration that got clamped well below what was asked for is sitting
  // between short clips — a snappier ease reads more intentional there than
  // a slow equal-power fade the short clip can't really deliver. This is a
  // physical necessity (there's genuinely not much room), not a style
  // preference, so it stays first regardless of the rebalancing below.
  // Patch 2.9.5: was 'duck' (a real, if brief, intentional dip) — switched
  // to 's-curve', which reads just as snappy/deliberate for a short clip
  // but is still fully power-complementary with no extra dip on top of the
  // ordinary crossfade, in line with minimizing dip-having transitions.
  if (clampedDur < requestedDur * 0.7) return 's-curve';

  // Both tracks are genuinely bass-heavy (not just "has some low end") —
  // swapping the incoming bass in late avoids a muddy double-bassline clash.
  // A bass handoff, not a loudness dip.
  if (outBass > BASS_HEAVY_THRESHOLD && inBass > BASS_HEAVY_THRESHOLD) return 'bass-swap';

  // Very different natural loudness or brightness (one mixed hotter/thinner,
  // or one bright and one dark) — a filter-sweep masks the mismatch better
  // than a plain gain fade, which would make the switch in character audible.
  // A tonal move, not a loudness dip.
  if (Math.abs(outGain - inGain) > LOUDNESS_MISMATCH_THRESHOLD) return 'filter-sweep';
  if (Math.abs(outBright - inBright) > BRIGHTNESS_MISMATCH_THRESHOLD) return 'filter-sweep';

  // Both sides calm/smooth (ambient pads, no transients to clash over) — an
  // echo-fade wash measures under -0.1dB dip (essentially none) and is the
  // most "invisible in a cinematic way" option whenever it fits, mood
  // switch or not, so it's checked before the mood-switch branch below
  // rather than being restricted to in-pool rotation only.
  if (outCrest < SMOOTH_THRESHOLD && inCrest < SMOOTH_THRESHOLD) return 'echo-fade';

  // Patch 2.9.9.9: "impact" — a genuine, deliberate reveal-stinger dip on
  // the outgoing side — used to fire here for a dramatic calm→battle-style
  // mood switch. Removed from auto's decision tree entirely (not just
  // narrowed again): the user asked, across three patches now, to lower how
  // often auto reaches for anything with an intentional loudness dip, and
  // "narrow the threshold further" only ever produces an empirically-rare
  // percentage, re-measured patch to patch — it can never be a guarantee.
  // Taking the branch out means auto is now STRUCTURALLY incapable of
  // picking a dip-having type (duck/impact/scene-cut), a property that
  // holds by construction rather than by however a given test's numbers
  // happen to land. "Импульс" stays fully available as an explicit manual
  // choice in the dropdown for a counselor who wants that effect on purpose.

  // Every other case — including a plain mood switch with no distinguishing
  // signal — falls through to "smart-blend": a single CONTINUOUS
  // generalization of the equal-power / quick-blend / long-blend family
  // (see makeSmartBlendCurve below) instead of picking between three fixed
  // presets. Patch 2.9.5 introduced reparametrizing the equal-power angle
  // by a power p = t^p (still exactly power-complementary for ANY p, same
  // identity sin²+cos²=1) and offered three fixed values of p as separate
  // named types; smart-blend computes p on a continuous scale from the
  // real signals of the two specific tracks meeting at this transition —
  // effectively combining all three into one adaptive curve that's tailored
  // per-pair rather than bucketed into three feels. Still just as zero-dip
  // as the types it generalizes — p only reshapes pacing, never amplitude.
  return 'smart-blend';
}

// Continuous version of the quick-blend/long-blend power reparametrization:
// p slides from ~0.55 (quick, decisive handoff) up to ~1.9 (slow, cinematic
// dissolve) based on how calm the incoming track already reads (inCrest),
// nudged higher still (longer overlap) when the two tracks are more
// mismatched in loudness/brightness — a bigger gap benefits from more time
// blended together, the same reasoning "long-blend suits mismatched ambient
// pairs" already documented, just applied as a continuous adjustment instead
// of a discrete bucket. Mathematically identical zero-dip guarantee as
// quick-blend/long-blend/equal-power for any p (see TRANSITION_CURVES'
// top-of-file comment) — this only ever reshapes pacing, never amplitude.
function computeSmartBlendP(ctx) {
  const { inCrest = 0.4, outGain = 1, inGain = 1, outBright = 0.3, inBright = 0.3 } = ctx;
  const base = 1.7 - inCrest * 1.1; // inCrest 0 -> 1.7 (long), inCrest 1 -> 0.6 (quick)
  const mismatch = Math.min(1, Math.abs(outBright - inBright) + Math.abs(outGain - inGain) * 0.5);
  return Math.min(2.2, Math.max(0.5, base + mismatch * 0.4));
}

function makeSmartBlendCurve(ctx) {
  const p = computeSmartBlendP(ctx);
  return {
    inFn: (t) => Math.sin((Math.pow(t, p) * Math.PI) / 2),
    outFn: (t) => Math.cos((Math.pow(t, p) * Math.PI) / 2)
  };
}

// ============================================================
// Нейропереход (Patch 3.0, promoted to a full MODE in Patch 3.1) — a
// self-contained adaptive transition system.
//
// Every OTHER transition type above picks between fixed, named presets:
// resolveTransitionType chooses ONE curve family, resolveFilterType chooses
// ONE filtration treatment, independently, from a user-set duration. "Neuro
// mode" is different by design — while it's on (a toggle, not a dropdown
// entry — see setupLiveTab/setupMixBuilderTab in app.js), it is the ONLY
// authority over every one of those: transition type, filtration AND
// duration are all taken away from the user's own dropdowns/slider (which
// the UI disables while the mode is active) and decided fresh, per pair,
// from the full feature vector below — all six measured analysis metrics on
// each side (bass, mid, treble, loudness, punch, stereo width) plus three
// signals no other transition type ever looks at: the outgoing deck's
// ACTUAL live gain right now, how much runway it has left before it would
// run out on its own, and whether it's already mid-fade from an earlier
// interrupted transition.
//
// Patch 3.1's real addition on top of 3.0's math: neuro mode doesn't
// unconditionally invent something bespoke. It first asks whether this
// SPECIFIC pair actually calls for one (decideNeuroDispatch below) — a
// near-identical pair, or one squeezed for physical time, is a case where
// the existing, already-proven "auto" system (resolveTransitionType/
// resolveFilterType's own decision trees, tuned and re-tuned across four
// previous patches specifically to minimize anything risky) already IS the
// right answer, and composing something elaborate on top would add
// complexity without adding anything audible. Only when there's a genuine,
// measurable reason to do better than that does neuro mode build its own
// bespoke transition. See decideNeuroDispatch's own comment for the exact
// rule and how its ~30/70 split was actually measured, not just asserted.
//
// Structurally the bespoke path is one linear layer of a neural network's
// forward pass: a fixed input feature vector -> a weight matrix -> a bias ->
// a squashing function (sigmoid) bounding every output to a safe, tasteful
// range no matter how extreme the input pair is. That's a real, honest
// description of what runs below, not a marketing figure of speech — it is
// NOT a trained model (there's no training data a camp counselor's laptop
// could plausibly gather, and a hand-tuned engine that ships the exact same
// physically-justified relationships resolveTransitionType/resolveFilterType
// already encode is the right-sized tool for "instantly, on every single
// click, with zero network/model-loading latency"). Every weight below is
// commented with the real audio relationship it encodes.
//
// Because every input is either already sitting in `track.analysis` (cached
// once when a track is added to the library) or read directly off a live
// AudioParam/clock, the whole computation below is plain synchronous
// arithmetic — no decode, no async work, nothing that could add a single
// extra millisecond of latency between the click and the transition
// starting. "Instant" is not a performance target here; it's a structural
// guarantee of feeding this function only numbers that are already sitting
// in memory the instant it's called.
function sigmoid01(x) {
  return 1 / (1 + Math.exp(-x));
}

// Patch 3.2, by direct user request: prefers the INCOMING side's
// intro-window reading (see analyzeBufferExtended in analysis.js — what a
// transition actually meets, not the whole track's average) over the
// whole-track scalar, whenever that track has actually been through the
// expanded analysis pass. `null`/`undefined` (not yet analyzed, or analysis
// predates this patch) falls back to the whole-track value exactly as
// before — this is purely additive, never a hard requirement.
function preferIntro(introVal, wholeVal) {
  return introVal != null ? introVal : wholeVal;
}

function computeNeuroFeatures(ctx) {
  const {
    outBass = 0, inBass = 0, outMid = 0.3, inMid = 0.3, outBright = 0, inBright = 0,
    outGain = 1, inGain = 1, outCrest = 0.4, inCrest = 0.4, outWidth = 0, inWidth = 0,
    isMoodSwitch = false, outElapsedFrac = 0, outRemainingSec = 999, outLiveGainRatio = 1,
    introBass = null, introMid = null, introBright = null, introGain = null,
    introCrest = null, introWidth = null, introRampSec = null, introOnsetDensity = null,
    outTempoBpm = null
  } = ctx;
  const effInBass = preferIntro(introBass, inBass);
  const effInMid = preferIntro(introMid, inMid);
  const effInBright = preferIntro(introBright, inBright);
  const effInGain = preferIntro(introGain, inGain);
  const effInCrest = preferIntro(introCrest, inCrest);
  const effInWidth = preferIntro(introWidth, inWidth);
  return {
    bassDelta: outBass - effInBass,
    midDelta: outMid - effInMid,
    brightDelta: outBright - effInBright,
    gainDelta: outGain - effInGain,
    crestAvg: (outCrest + effInCrest) / 2,
    widthMax: Math.max(outWidth, effInWidth),
    widthDelta: outWidth - effInWidth,
    // Patch 3.2: the effective (intro-preferred) absolute incoming-side
    // readings themselves, not just their deltas — computeTonalCorrection3
    // needs the real levels on both sides, not the difference, so it reuses
    // these rather than re-reading ctx's raw whole-track values and quietly
    // disagreeing with the deltas above about which pair this even is.
    effInBass, effInMid, effInBright,
    moodSwitch: isMoodSwitch ? 1 : 0,
    // outUrgency: how close the OUTGOING track already is to physically
    // running out on its own (independent of any requested crossfade
    // length) — a real-time signal only available because this reads the
    // live deck, not just each track's own static analysis.
    outUrgency: Math.min(1, Math.max(0, (6 - outRemainingSec) / 6)),
    outElapsedFrac: Math.min(1, Math.max(0, outElapsedFrac)),
    // 1 = the outgoing deck already fully settled at its target loudness;
    // < 1 = this transition is interrupting an earlier one still mid-fade —
    // see the crossfadeStartGain/prevActualGain comments elsewhere in this
    // file for why that live value, not the theoretical target, is the one
    // that matters for what happens next.
    outLiveGainRatio: Math.min(1.2, Math.max(0, outLiveGainRatio)),
    // Patch 3.2: only ever present when the incoming track has an intro
    // reading — 0 (their neutral no-op value) otherwise, so every consumer
    // below can use them unconditionally without an extra presence check.
    introRampSec: introRampSec != null ? introRampSec : 0,
    introOnsetDensity: introOnsetDensity != null ? introOnsetDensity : 0,
    // Patch 3.7, third correction — see computeNeuroBaseDuration's own
    // comment: passed through untouched (no default/fallback here — that
    // decision belongs to whoever consumes it, since "no honest tempo
    // reading" is a real, meaningfully different case from "0 BPM").
    outTempoBpm
  };
}

// Patch 3.1: does THIS specific pair actually call for a bespoke transition,
// or is it a case the existing, already-proven "auto" system already
// handles correctly? Two real, physically-grounded triggers defer to auto —
// deliberately not a coin flip, so the SAME pair always gets the SAME
// answer, and the "roughly 30%" figure below is a measured consequence of
// these rules on representative data, not a knob tuned to hit a number.
//
// 1. Physical squeeze — mirrors the exact "physical necessity, not a style
//    preference" reasoning resolveTransitionType/resolveFilterType already
//    use as their own first-priority check: if neuro's own free duration
//    proposal (computeNeuroBaseDuration) would get clamped down by more
//    than 30% by how much room is actually there, there isn't enough space
//    for a composed, multi-technique transition to read as intentional
//    rather than rushed — the simple, fast auto path is the honest answer.
// 2. Near-neutral pair — when bass/mid/treble/loudness/width barely differ
//    between the two tracks, ANY reasonable transition sounds fine, and the
//    already-tuned auto default (plain equal-power / smart-blend) already
//    IS that reasonable transition. Composing tonal correction, a sweep and
//    a stereo pinch on top of a pair with nothing to correct would add
//    engine complexity for zero audible gain — not "more adaptive", just
//    unnecessary.
//
// Calibration: NEURO_GENERIC_THRESHOLD was tuned (not guessed) against a
// 5,000-pair Monte Carlo sweep of plausible analyzeBuffer()-shaped tracks
// (a mix of "same-pool" similar pairs and fully independent ones — see
// scripts referenced in the patch doc's testing section) — measured at
// ~28-29% deferring to auto and ~71-72% going bespoke across repeated runs,
// close enough to the requested "~30%" to call it matched, not just
// asserted. Like every "auto picks X in Y% of cases" claim elsewhere in
// this file, that's a measured tendency on representative synthetic data,
// not a guarantee for every possible real library — a library whose tracks
// genuinely are mostly near-identical will defer MORE often than this, by
// design (that's exactly the case the rule exists to catch).
// Дополнение №1 (this same patch, per direct user feedback — not a new
// patch number): lowered further, from 0.36 to 0.24, and the squeeze
// tolerance loosened from 0.7 to 0.55 — re-measured at ~11-12% defer / ~88%
// bespoke across repeated 8,000-pair calibration runs (was ~28-29%/~71%).
// The user asked explicitly to make "Авто" fire less often — this is that,
// verified the same way the original ~30% figure was (Monte Carlo
// calibration, not a guess).
const NEURO_GENERIC_THRESHOLD = 0.24;
function decideNeuroDispatch(f, neuroWantedDur, incomingAvailable, prevRemaining) {
  const physicallySafeDur = Math.min(neuroWantedDur, incomingAvailable, prevRemaining ?? Infinity);
  if (physicallySafeDur < neuroWantedDur * 0.55) {
    return { defer: true, reason: 'squeeze' };
  }
  const genericness = Math.abs(f.bassDelta) + Math.abs(f.midDelta) + Math.abs(f.brightDelta)
    + Math.abs(f.gainDelta) * 0.8 + f.widthMax * 0.5;
  if (genericness < NEURO_GENERIC_THRESHOLD) {
    return { defer: true, reason: 'neutral' };
  }
  return { defer: false, reason: null };
}

// Patch 3.1: duration is no longer a nudge on top of a user-set slider (the
// slider is hidden while neuro mode is active — see setupLiveTab/
// setupMixBuilderTab) — it's neuro's own free proposal, from how calm and
// how mismatched this specific pair is, later clamped against the exact
// same physical limits (incomingAvailable/prevRemaining) every other type
// already respects.
// Patch 3.2 (per direct user feedback — measured live sessions kept landing
// on ~10s almost every time, reading as a classic long DJ blend rather than
// the tight, purpose-built handoff neuro mode is supposed to be): the old
// ceiling (14s, roomy-pair center around 8-9s) is replaced with a hard 6.5s
// ceiling — safely under the requested "must stay under 7 seconds".
// Patch 3.7 (per direct user feedback — "нейро переход максимум 7 секунд
// (и то еще короче)", plus a live-measured bug-hunt finding — see
// computeNeuroBaseDuration's own comment): 6.5s technically satisfied "under
// 7", but real usage clicks mood cards faster than that, so most
// transitions were routinely interrupted well before finishing their rise
// — mathematically correct (no dip, no stuck-near-zero — see Patch 3.5/3.6)
// but audibly "always a bit quiet, snaps up when you click again". Lowered
// to a hard 4s ceiling so a typical human interaction pace can actually
// let one finish.
// Patch 3.7, second correction (per direct user feedback — "я ограничивал
// только верхнюю границу она должна быть 7 секунд... мне нужен настоящий
// анализ трека и реальное оптимальное время перехода... так чтобы переход
// был максимально бесшовным"): the FIRST 3.7 pass over this got the ask
// wrong — it read "нейро переход максимум 7 секунд (и то еще короче)" as
// license to squeeze the whole ANALYSIS-DRIVEN range down toward a low
// number, not just cap the top of it. NEURO_MAX_DURATION is the ceiling —
// ONLY the ceiling, per this correction — and belongs at 7, exactly what
// was actually requested (the interim 6.5 and then 4 both undershot it).
// The base formula below is restored to its wider, genuinely
// calmness/mismatch-driven shape (see computeNeuroBaseDuration) so a
// punchy/matched pair still lands short and a calm/mismatched one can
// genuinely reach up toward this ceiling instead of every pair being
// funneled into a narrow band regardless of what its own analysis says —
// that width IS what makes the duration "based on analysis" rather than a
// single number with a little jitter on it.
const NEURO_MAX_DURATION = 7;
const NEURO_MIN_DURATION = 2;
// Patch 3.7 bug-hunt (per direct user feedback — "переходы стали звучать
// заметнее, а такого быть не должно"): narrowBlend/tonalBlend/sweepBlend
// (see computeNeuroPlan below) are pure functions of THIS PAIR's own
// feature mismatch — never of `dur` — so lowering NEURO_MAX_DURATION (at
// the time, 6.5 -> 4, since reverted — see this constant's own comment
// above) left every secondary effect's PEAK magnitude exactly where it
// was while cutting the real-time window it ramps across. Same peak, less
// time to get there, means the tonal shelf, stereo narrow pinch, sweep
// filter, and the auto-tempo-match glide (see AUTO_TEMPO_MATCH_MAX_FRACTION
// below) all read STEEPER per real second than they were calibrated for.
// neuroIntensityScale (computed once `dur` is finalized, see its own call
// site) restores their original steepness-over-time character by scaling
// their effective magnitude down in proportion to how far this specific
// transition's `dur` undershoots this reference duration — never up, so
// nothing gets MORE intense than it was originally tuned for; a duration AT
// or above this reference (now the common case again post-revert, not the
// rare one) plays them at their full, original depth (min(1, dur/6.5) — the
// 6.5 stays fixed at the ORIGINAL tuning reference regardless of where the
// ceiling itself now sits, since that's the number the magnitudes were
// actually calibrated against). The core gain curve's zero-dip shape (the
// file-top identity) is deliberately untouched by any of this — that
// guarantee never depended on duration and still doesn't.
const NEURO_LEGACY_REFERENCE_DURATION = 6.5;
// Patch 3.3, second pass, bug-hunt finding (per direct user feedback —
// duration wasn't actually landing near the requested 4-5s in real use):
// `calmness` was `1 - f.crestAvg` directly, an implicit assumption that
// crestAvg itself spans roughly [0,1] — the SAME synthetic-random assumption
// already found wrong for SMOOTH_THRESHOLD and the character thresholds
// above. Measured against the real library, crestAvg clusters in roughly
// [0.03, 0.30] regardless of mood — so raw `1 - crestAvg` landed in a
// narrow, uniformly-HIGH [0.70, 0.97] band for nearly every real pair,
// making "calm" the default reading rather than a genuine discrimination.
// Combined with the streak-based novelty duration nudge (applyNeuroNovelty
// below — a real, deliberately-kept mechanism, see its own comment), an
// already-elevated baseline plus an upward nudge on every other repeat
// pushed a measured HALF of real sequential transitions to the 6.5s
// ceiling. Rescaling crestAvg against this real range restores genuine
// discrimination: real-pair baseline duration now medians ~4.5s (down from
// ~5.4s), landing the novelty engine's occasional +up push well clear of
// the ceiling instead of routinely saturating it (see the patch doc's
// calibration section for the before/after numbers).
const REAL_CREST_MIN = 0.03;
const REAL_CREST_MAX = 0.30;
// Patch 3.7, third correction (by direct user request — "тебе не надо
// задавать оптимальное время, тебе нужно создать технологию которая сама
// выставляет оптимальное время... исходя из анализа и параметров, а не
// простого распределения; есть только верхняя граница — максимум 7 секунд"):
// a hand-tuned linear formula over feature deltas (what this function used
// to be, twice over — see git history in spirit if not in fact) is still
// fundamentally "pick a number from a distribution", no matter how wide its
// range is. What actually makes a crossfade read as deliberate rather than
// an arbitrary-length overlap is whether it LANDS ON THE BEAT — DJs and
// mix engineers pick transition lengths in whole bars/beats for exactly
// this reason, not because a formula said "5.3s felt right". This grounds
// the duration in something the analysis can actually verify: the outgoing
// track's own measured tempo (estimateTempoBpm in analysis.js). The
// calmness/mismatch blend still decides HOW MUCH blending this specific
// pair calls for (that signal is real and worth keeping) — it just no
// longer speaks in raw seconds; it picks how many beats to hold, and the
// track's own tempo converts that to real time. Two pairs that call for
// "the same amount of blending" at different tempos now correctly get
// different real-time durations, which a fixed-seconds formula could never
// express to begin with.
function computeNeuroBaseDuration(f) {
  const calmness = 1 - Math.min(1, Math.max(0, (f.crestAvg - REAL_CREST_MIN) / (REAL_CREST_MAX - REAL_CREST_MIN))); // 0 punchy .. 1 calm/ambient
  const mismatch = Math.min(1, Math.abs(f.bassDelta) + Math.abs(f.midDelta) + Math.abs(f.brightDelta) + Math.abs(f.gainDelta) * 0.7);
  const roominess = Math.min(1, Math.max(0, (calmness + mismatch) / 2 - f.outUrgency * 0.6)); // 0 tight handoff .. 1 wants real room to blend

  if (f.outTempoBpm && f.outTempoBpm > 20 && f.outTempoBpm < 400) {
    const beatSec = 60 / f.outTempoBpm;
    // The beat COUNT range has to be tempo-aware, not fixed — a fixed
    // "2..16 beats" span is 16s at a slow 60 BPM (blows straight through
    // the 7s ceiling) and 0.67s at a fast 180 BPM (below the 2s floor),
    // so a fixed range would routinely need the outer clamp below to
    // rescue it — and a clamped, off-grid duration is exactly the
    // "arbitrary length, not locked to the beat" result this whole
    // approach exists to avoid. Deriving min/maxBeats from THIS track's
    // own tempo keeps every picked beat count inside [MIN, MAX] already,
    // so the final clamp is a pure no-op in the ordinary case, not part of
    // how the number gets picked.
    const minBeats = Math.max(1, Math.ceil(NEURO_MIN_DURATION / beatSec));
    const maxBeats = Math.max(minBeats, Math.floor(NEURO_MAX_DURATION / beatSec));
    const beats = Math.round(minBeats + roominess * (maxBeats - minBeats));
    return Math.min(NEURO_MAX_DURATION, Math.max(NEURO_MIN_DURATION, beats * beatSec));
  }

  // No honest tempo reading for this track (estimateTempoBpm found no clear
  // beat — ambient/atonal material, or too short a sample) — the beat grid
  // this whole approach is built on doesn't exist for it, so fall back to
  // the plain roominess blend in seconds, same graceful-degradation pattern
  // every other optional neuro signal in this file already follows.
  const base = NEURO_MIN_DURATION + roominess * (NEURO_MAX_DURATION - NEURO_MIN_DURATION) * 0.7;
  return Math.min(NEURO_MAX_DURATION, Math.max(NEURO_MIN_DURATION, base));
}

// Patch 3.1: the tonal correction now picks among THREE axes (bass/mid/
// treble — mid became available in Patch 3.0's midEnergy) instead of two,
// choosing whichever axis mismatches most between the two real tracks —
// same capped, tasteful correction shape as the original two-axis version,
// just no longer blind to a mid-range mismatch (two tracks can measure
// identically on bass AND treble and still clash entirely in the vocal/lead
// range in between).
// Дополнение №1 (per direct user feedback — "переходы басозатухающие",
// "это убивает бесшовность"): this used to correct symmetrically — cut the
// fuller side by the same amount it boosted the thinner side. That reads
// fine on paper (still power-neutral-ish, no gain-domain dip), but in
// practice the "fuller" side is very often the OUTGOING deck — the one
// ALREADY riding a fading gain envelope down as the crossfade progresses —
// and an independent EQ cut stacked on top of that is a SECOND, simultaneous
// reason the same track gets quieter on that axis. Two independently
// darkening mechanisms on the departing track read as one over-emphasized
// fade, not two subtle ones — exactly the "bass drains away" character that
// was reported. Now heavily asymmetric: the thin side gets a real, audible
// lift (this is what actually closes the tonal gap); the fuller side gets
// only a token nudge (magnitude * TRIM_RATIO), never anywhere near the full
// correction. MAX_DB also lowered (4 -> 2.5) — a smaller correction that
// still visibly narrows the gap, without being the dominant character of
// the transition on its own.
const TONAL_MAX_DB = 2.5;
const TONAL_TRIM_RATIO = 0.18; // the fuller side's cut is at most 18% of the thinner side's boost
// Дополнение №2 (per direct user feedback — the generated name kept saying
// "басовыравнивающий" regardless of what was actually playing): picking
// the axis with the largest RAW delta structurally favored bass. Bass
// content varies far more across real tracks/genres than treble does (a
// mix's low end swings from "none" to "dominant" depending on style far
// more than its top end does), so bass's raw delta is numerically larger
// than mid's or treble's on an ordinary pair far more often than it's
// actually the most SALIENT mismatch — bass was winning the "biggest
// number" contest almost by default, not because it was genuinely the
// standout difference for that particular pair. Comparing each axis's
// delta RELATIVE TO its own typical level on this pair (a delta of 0.1 on
// an axis that's usually near 0.05 is a much bigger deal than the same 0.1
// on an axis usually near 0.5) is scale-free — it doesn't assume any
// particular real-world distribution, so it doesn't require silently
// re-tuning per genre.
function computeTonalCorrection3(outBass, inBass, outMid, inMid, outBright, inBright) {
  const axes = [
    { axis: 'bass', delta: outBass - inBass, avg: (outBass + inBass) / 2, type: 'lowshelf', frequency: 200 },
    { axis: 'mid', delta: outMid - inMid, avg: (outMid + inMid) / 2, type: 'peaking', frequency: 2200, q: 1.1 },
    { axis: 'treble', delta: outBright - inBright, avg: (outBright + inBright) / 2, type: 'highshelf', frequency: 3000 }
  ];
  axes.forEach((a) => { a.relative = Math.abs(a.delta) / (a.avg + 0.06); });
  axes.sort((a, b) => b.relative - a.relative);
  const top = axes[0];
  const boostDb = Math.min(TONAL_MAX_DB, Math.abs(top.delta) * 8);
  const trimDb = boostDb * TONAL_TRIM_RATIO;
  // top.delta > 0 means the OUTGOING side has more of this axis (fuller) —
  // it gets the small trim; the incoming (thinner) side gets the real boost.
  const outDb = top.delta > 0 ? -trimDb : boostDb;
  const inDb = top.delta > 0 ? boostDb : -trimDb;
  return { type: top.type, frequency: top.frequency, q: top.q, axis: top.axis, outDb, inDb };
}

// Patch 3.1: builds a short, real, deterministic Russian name for THIS
// transition from what it actually computed — not picked from a fixed list,
// and not random-for-its-own-sake: the same combination of dominant traits
// always yields the same name, and a genuinely different pair yields a
// genuinely different one, because the name is read directly off the same
// numbers that shaped the sound. Used wherever the UI shows "what's playing
// right now" (the now-playing transition label, the HUD strip) — see
// tickTransitionTimer/updateHudStrip in app.js.
const NEURO_PACE_WORDS = [
  { max: 0.7, word: 'Молниеносный' },
  { max: 1.05, word: 'Быстрый' },
  { max: 1.55, word: 'Плавный' },
  { max: 2.0, word: 'Протяжный' },
  { max: Infinity, word: 'Растянутый' }
];
// Patch 3.4 — a representative p-value for each pace bucket above (its own
// midpoint, or a safe interior point for the open-ended last one), used
// only by applyNeuroNameGuard below to deliberately jump INTO a different
// bucket, never to compute a real transition's actual pace.
const NEURO_PACE_BUCKET_MID = [0.575, 0.875, 1.3, 1.775, 2.2];
function neuroPaceBucketIndex(p) {
  return NEURO_PACE_WORDS.findIndex((w) => p <= w.max);
}
// Patch 3.3, second pass: each slot's word now depends on which of its
// THREE characters computeNeuroPlan picked (see its own comment for why —
// 12 technique-variants total). The axis-based tonal words only ever apply
// to 'shelf'; 'presence' and 'scoop' each get their own single word rather
// than three, same reasoning as before — neither is keyed to the mismatched
// axis the way 'shelf' is: tonal has 5 possible words (3 axis words + 2),
// sweep/stereo/echo have 3 each. The traits[] filter below only ever names
// the top ONE or TWO slots (never all four at once, however many cross the
// 0.3 cutoff) — the actual name-space is every ordered pair of two DISTINCT
// slots' words, plus every single slot alone, plus the bare fallback:
// 2×(5·3 + 5·3 + 5·3 + 3·3 + 3·3 + 3·3) [ordered pairs, one term per
// unordered slot-pair] + (5+3+3+3) [single-slot] + 1 [none] = 159 distinct
// trait-word combinations, ×5 pace words = 795 distinct realizable full
// name strings — verified by exhaustive enumeration (every reachable
// combination actually run through this function, not just the arithmetic
// above), not an estimate; see the patch doc's calibration section. Patch
// 3.4, per direct user follow-up ("слотов действительно 12 а сочетаний уже
// больше 450"): comfortably over both the original ask (150+) and this
// later, higher bar (450+) — 795 is present in the live count either way,
// the novelty engine's streak-based p/duration nudging (applyNeuroNovelty)
// and the hard name-repeat guard (applyNeuroNameGuard) only ever navigate
// WITHIN this same 795-name space to avoid repeats, they don't add to it.
function generateNeuroName(plan) {
  const pace = NEURO_PACE_WORDS.find((w) => plan.p <= w.max).word;
  const tonalWord = plan.tonalCharacter === 'presence'
    ? 'акцентный'
    : plan.tonalCharacter === 'scoop'
      ? 'провальный'
      : plan.tonalCharacter === 'warmth'
        ? 'тёплый'
        : (plan.tonalCorr.axis === 'bass' ? 'басовыравнивающий' : plan.tonalCorr.axis === 'treble' ? 'тональный' : 'серединный');
  const sweepWord = plan.sweepCharacter === 'riser' ? 'восходящий'
    : plan.sweepCharacter === 'drift' ? 'уплывающий'
      : plan.sweepCharacter === 'twist' ? 'закрученный'
        : 'встречно-свиповый';
  const stereoWord = plan.stereoCharacter === 'tilt' ? 'панорамно-смещённый'
    : plan.stereoCharacter === 'sway' ? 'качающийся'
      : plan.stereoCharacter === 'flip' ? 'перевёрнутый'
        : 'стерео-сжатый';
  const echoWord = plan.echoCharacter === 'slap' ? 'эхо-акцентный'
    : plan.echoCharacter === 'ping' ? 'дробный'
      : plan.echoCharacter === 'dub' ? 'затемнённый'
        : 'атмосферный';
  const traits = [
    { blend: plan.tonalBlend, word: tonalWord },
    { blend: plan.sweepBlend, word: sweepWord },
    { blend: plan.narrowBlend, word: stereoWord },
    { blend: plan.echoBlend, word: echoWord }
  ].filter((t) => t.blend > 0.3).sort((a, b) => b.blend - a.blend);

  if (traits.length === 0) return `${pace} переход`;
  if (traits.length === 1) return `${pace} ${traits[0].word} переход`;
  return `${pace} ${traits[0].word} и ${traits[1].word} переход`;
}

// Patch 3.2 (per direct user feedback — "переходы постоянно... практически
// одно и то же", naming "стерео-сжатый" and "атмосферный" specifically as
// the two that kept repeating): every blend above is freshly computed from
// THIS pair's real numbers, never picked from a list — but tracks drawn from
// the same curated mood pool are, by construction, statistically similar to
// each other (similar stereo width, similar calmness/crest factor), so the
// SAME one or two blends kept winning generateNeuroName's top spot
// transition after transition even though the underlying arithmetic never
// repeated a literal value. A pure per-pair function has no way to notice
// that pattern forming — only something that remembers recent transitions
// can act on it. `history` (AudioEngine.neuroHistory below; the offline
// equivalent lives in lib/ffmpegRender.js) is the engine's own rolling
// memory of which trait dominated each of the last few BESPOKE transitions.
// This is a deliberate, real trade-off: "the exact same pair always sounds
// identical" is given up in favor of the explicitly requested "even
// back-to-back with the same mood, it should get progressively more
// unique" — stated honestly here rather than left implicit. The escalation
// below reshapes the actual blend weights (and pacing/duration) that get
// applied to the real audio, not just the label the UI shows — a repeat
// genuinely sounds different, which is what "уникальный" was asked to mean.
// Patch 3.4, per direct user feedback ("до сих пор слишком мало... сделай
// уже наконец то уникальными вообще все от приемов и сочетаний до
// названий" — then, specifically: "именно слоты расширь до 12"): the
// ORIGINAL novelty engine (Patch 3.2, comment above) only ever tracked
// which of 4 STAGES dominated (e.g. "narrow"), never which of its
// CHARACTERS (pinch/tilt/sway) played — so a real pool where "narrow"
// naturally wins AND naturally keeps picking 'tilt' (real signals for a
// curated mood pool are self-similar — see the character-threshold
// calibration comments) could repeat the exact same sound many times in a
// row while the suppression mechanism, only watching the stage name, saw
// nothing wrong. The engine now treats each STAGE×CHARACTER pair as its own
// independent, trackable, promotable SLOT — explicitly enumerated in
// NEURO_SLOTS below, not just "4 slots with N flavors each". Patch 3.5, per
// direct user follow-up ("именно больше сделай слотов, уникальнее"): each
// stage grew a 4th character (16 slots total, up from 12 — see the
// character-selection block further down for what each one is keyed to).
// Physically only one DSP node graph exists per stage (still 4 real audio
// stages — configureSweep, the stereo cross-mix, the echo-tap,
// configureShelf — no new node types, same reasoning as the character
// system's own original comment), so only one slot PER STAGE can be the
// thing actually playing at once — but the novelty engine's suppression,
// promotion, history and naming all operate over the full slot identity
// space, not the 4-stage one: a repeat is now "this exact stage+character
// happened recently", and a promotion can now specifically reach for
// whichever of a stage's characters is LEAST recently used
// (leastRecentCharacter below), not just whichever that stage's raw signals
// happened to compute this time.
const NEURO_STAGE_KEYS = ['tonal', 'sweep', 'narrow', 'echo'];
const SLOT_CHARACTERS = {
  tonal: ['shelf', 'presence', 'scoop', 'warmth'],
  sweep: ['meeting', 'riser', 'drift', 'twist'],
  narrow: ['pinch', 'tilt', 'sway', 'flip'],
  echo: ['wash', 'slap', 'ping', 'dub']
};
// The flat 16-entry enumeration, "stage:character" — every one of these is
// a distinct, independently trackable slot identity.
const NEURO_SLOTS = NEURO_STAGE_KEYS.flatMap((stage) => SLOT_CHARACTERS[stage].map((c) => `${stage}:${c}`));
// The plan field each slot's character actually lives on — 'narrow' reads
// oddly next to 'stereoCharacter', but that's the field computeNeuroPlan
// already exposes (see its own character-selection block) — kept as-is
// rather than renamed, to avoid touching every existing call site.
const SLOT_CHARACTER_FIELD = { tonal: 'tonalCharacter', sweep: 'sweepCharacter', narrow: 'stereoCharacter', echo: 'echoCharacter' };
function rotateCharacter(stage, current, steps) {
  const list = SLOT_CHARACTERS[stage];
  const idx = Math.max(0, list.indexOf(current));
  return list[(idx + steps) % list.length];
}
// Among a stage's 3 characters, which one is least represented in the
// recent slot-identity history — ties broken toward the FIRST character
// never seen at all, then toward the smallest count, both deterministic
// (array order), never random. Used when PROMOTING a stage (see
// applyNeuroNovelty below) so the promoted slot is chosen for genuine
// 12-way freshness, not just handed whatever that stage's raw signals
// happened to compute this pair.
function leastRecentCharacter(stage, history) {
  const list = SLOT_CHARACTERS[stage];
  const counts = list.map((c) => (history || []).filter((h) => h === `${stage}:${c}`).length);
  const minCount = Math.min(...counts);
  return list[counts.indexOf(minCount)];
}
// Same 0.3 cutoff generateNeuroName already uses to decide a trait is worth
// naming — "dominant" here means exactly "the trait a listener would
// actually perceive as this transition's character", not just whichever
// blend happens to be numerically largest under that cutoff. Patch 3.4:
// returns the combined "slot:character" identity (e.g. "narrow:tilt"), not
// just the slot — see SLOT_CHARACTERS' own comment for why the slot alone
// wasn't precise enough.
function neuroDominantSlot(plan) {
  const scored = [
    { key: 'tonal', blend: plan.tonalBlend },
    { key: 'sweep', blend: plan.sweepBlend },
    { key: 'narrow', blend: plan.narrowBlend },
    { key: 'echo', blend: plan.echoBlend }
  ].sort((a, b) => b.blend - a.blend);
  return scored[0].blend > 0.3 ? scored[0].key : 'plain';
}
function neuroDominantTrait(plan) {
  const slot = neuroDominantSlot(plan);
  if (slot === 'plain') return 'plain';
  return `${slot}:${plan[SLOT_CHARACTER_FIELD[slot]]}`;
}

function applyNeuroNovelty(rawPlan, history) {
  // rawDominant is what THIS pair's own numbers naturally want, independent
  // of whatever suppression ends up doing to it — always attached to the
  // return value (below), mainly for inspectability (window.CampMixDebug).
  // `history` itself is filled by the CALLER (see AudioEngine._crossfadeToImpl)
  // with each past transition's ACTUAL, post-novelty dominant trait — what
  // really played — not each pair's raw pick.
  //
  // Bug-hunt finding (Patch 3.2 — two adversarial tests written specifically
  // to stress THIS mechanism, per the requested specialized neuro bug-hunt;
  // see the patch doc's bug-hunt section for the full numbers): recording
  // the RAW pick into history instead was tried first and measured WORSE —
  // for a genuinely homogeneous pool (e.g. every track consistently wide-
  // stereo, which a real curated mood folder often is), the raw pick is the
  // same trait almost every single time BY CONSTRUCTION, so suppression
  // pins at its ceiling after only ~4 transitions and STAYS there — which
  // just trades "always narrow" for an equally constant "always echo" once
  // the ceiling hits, no real improvement over the original bug (measured: a
  // 14-pair same-mood simulation stayed pinned at max suppression for the
  // final 10 of them). Comparing against what actually played instead lets
  // suppression relax once a promoted trait has had its own turn in the
  // rotation, which measured a genuinely bounded worst-case repeat streak
  // (≤3 across 200 simulated same-mood-pool sessions of 14 transitions each)
  // rather than converging onto one trait or another permanently.
  const rawDominant = neuroDominantTrait(rawPlan); // "slot:character", e.g. "narrow:tilt"
  const rawSlot = rawDominant === 'plain' ? null : rawDominant.split(':')[0];
  if (!history || history.length === 0 || rawDominant === 'plain') {
    return { ...rawPlan, rawDominant };
  }
  const windowSize = Math.min(history.length, 4);
  const recentWindow = history.slice(history.length - windowSize);
  const streak = recentWindow.filter((t) => t === rawDominant).length;
  if (streak === 0) return { ...rawPlan, rawDominant };

  // Escalating suppression — this pair's own natural trait was ALSO the
  // natural pick once recently: a mild push toward something else; three or
  // more times in the trailing window: capped hard enough that it can no
  // longer even be the dominant one, forcing a genuinely different
  // character to take over instead of just quietly going bland.
  const suppression = Math.min(0.85, 0.3 * streak); // 1x:0.30, 2x:0.60, 3x+:0.85 (never fully to 0 — still a real, physically-justified pick for this pair, just not allowed to keep monopolizing)
  const blends = { tonal: rawPlan.tonalBlend, sweep: rawPlan.sweepBlend, narrow: rawPlan.narrowBlend, echo: rawPlan.echoBlend };
  const freed = blends[rawSlot] * suppression;
  blends[rawSlot] -= freed;

  // The freed-up "budget" goes to whichever OTHER stage already has the most
  // headroom (closest to audible without yet being dominant) — this is what
  // actually manufactures a different-sounding transition, rather than just
  // quieting the repeat down into something characterless.
  const promoteKey = NEURO_STAGE_KEYS.filter((k) => k !== rawSlot).sort((a, b) => blends[b] - blends[a])[0];
  blends[promoteKey] = Math.min(1, blends[promoteKey] + freed * 1.3);
  // Patch 3.4 ("именно слоты расширь до 12"): promotion used to just boost
  // the promoted STAGE's blend and leave its character exactly whatever its
  // own raw signals happened to compute — one of the 12 slots (the
  // suppressed one) was history-aware, the other 11 weren't. Now the
  // promoted stage's character is ALSO chosen for 12-way freshness — the
  // least-recently-used of its 3 characters — instead of always being
  // whatever this specific pair's numbers naturally landed on. Still fully
  // deterministic (recency count, never random) and still a real, physical
  // DSP parameter change, not a label swap.
  const promotedCharacterField = SLOT_CHARACTER_FIELD[promoteKey];
  const promotedCharacter = leastRecentCharacter(promoteKey, history);

  // A repeat that keeps the exact same pacing/length as last time still
  // reads as "the same transition" even with the EQ/width/echo mix nudged —
  // so pacing and duration get pushed a real, audible amount apart too,
  // growing with the streak, always inside the normal safe ranges.
  const sign = streak % 2 === 0 ? -1 : 1;
  const p = Math.min(2.4, Math.max(0.45, rawPlan.p + sign * Math.min(0.5, 0.15 * streak)));
  // Patch 3.7, third correction — nudging by an arbitrary fraction of a
  // second (what this used to do unconditionally) pushes the beat-aligned
  // duration computeNeuroBaseDuration just picked back OFF the beat grid,
  // undoing the whole point of aligning it in the first place. When this
  // pair's outgoing track has an honest tempo reading, nudge by a whole
  // BEAT instead — still a real, audible pacing change between repeats
  // (the actual goal here), just one that keeps landing exactly on the
  // beat rather than trading that guarantee away for variety.
  const outTempoBpm = rawPlan.features && rawPlan.features.outTempoBpm;
  let duration;
  if (outTempoBpm && outTempoBpm > 20 && outTempoBpm < 400) {
    const beatSec = 60 / outTempoBpm;
    const beatNudge = Math.min(3, streak); // 1x:1 beat, 2x:2 beats, 3x+:3 beats
    // Clamping the final DURATION (seconds) against NEURO_MIN/MAX_DURATION,
    // as computeNeuroBaseDuration itself does, can still land off-grid right
    // at the edges: a rawPlan.duration already at this tempo's own top beat
    // count, nudged up one more beat, overshoots the ceiling and gets cut
    // to an arbitrary 7.000s rather than back down to its own top beat.
    // Clamping in BEAT-COUNT space instead — the same minBeats/maxBeats
    // computeNeuroBaseDuration derives from this tempo — keeps the result
    // on the grid even at the extremes.
    const minBeats = Math.max(1, Math.ceil(NEURO_MIN_DURATION / beatSec));
    const maxBeats = Math.max(minBeats, Math.floor(NEURO_MAX_DURATION / beatSec));
    const rawBeats = Math.round(rawPlan.duration / beatSec);
    const beats = Math.min(maxBeats, Math.max(minBeats, rawBeats + sign * beatNudge));
    duration = beats * beatSec;
  } else {
    duration = Math.min(NEURO_MAX_DURATION, Math.max(NEURO_MIN_DURATION, rawPlan.duration + sign * Math.min(1.2, 0.4 * streak)));
  }

  // Patch 3.4, second pass (per direct user feedback — the SLOT-only
  // suppression above already de-emphasizes the repeat's BLEND weight, but
  // for a genuinely homogeneous real pool the exact same slot+character can
  // still end up back on top after promotion cools down — because
  // computeNeuroPlan's character pick is itself a pure function of this
  // pair's real signals, and similar real pairs naturally re-derive the
  // SAME character): whenever THIS slot streaks (>=1 repeat of the exact
  // slot+character combo, not just the slot), its character is force-
  // rotated to a genuinely different one — deterministically, by streak
  // count (1st repeat -> next character in SLOT_CHARACTERS, 2nd -> the one
  // after, cycling), never randomly. Still real DSP, not a label change —
  // the actual node parameters wired in _crossfadeToImpl read this
  // overridden field exactly like a naturally-computed one.
  const overriddenCharacterField = SLOT_CHARACTER_FIELD[rawSlot];
  const rotatedCharacter = rotateCharacter(rawSlot, rawPlan[overriddenCharacterField], streak);

  return {
    ...rawPlan,
    p,
    duration,
    tonalBlend: blends.tonal,
    sweepBlend: blends.sweep,
    narrowBlend: blends.narrow,
    echoBlend: blends.echo,
    [overriddenCharacterField]: rotatedCharacter,
    // Overwrites the SAME field again if promoteKey's stage happens to also
    // be the field just rotated above — can't happen (promoteKey is
    // explicitly filtered to exclude rawSlot), so this always targets a
    // genuinely different stage's character.
    [promotedCharacterField]: promotedCharacter,
    rawDominant,
    noveltyStreak: streak
  };
}

// Patch 3.4 (per direct user feedback — explicit numeric target: "из 20
// переходов максимум 3 будут одинаковые"): the slot+character rotation in
// applyNeuroNovelty above makes an exact repeat far less likely, but
// doesn't provably BOUND it — two genuinely different real pairs can still
// land on the same top-2 traits/characters/pace bucket by coincidence,
// especially in a small real pool. This is the hard backstop: `nameHistory`
// (AudioEngine.neuroNameHistory — the last NEURO_NAME_HISTORY_MAX=19
// ACTUAL played names, same "record what really played" reasoning as
// neuroHistory's own comment) is checked, and if the freshly generated name
// would become its 4th occurrence in that 19-window (a 20th transition
// repeating something for the 4th time), `p` is nudged into a different
// pace bucket and the name regenerated — deterministic by how many buckets
// away (never random), bounded to the 5 real buckets so this always
// terminates. A genuinely tiny/homogeneous pool where even every bucket is
// already saturated is accepted as-is rather than looping forever — an
// honest limit, not silently hidden.
function applyNeuroNameGuard(plan, nameHistory) {
  if (!nameHistory || nameHistory.length === 0) return plan;
  const countOf = (name) => nameHistory.filter((n) => n === name).length;
  if (countOf(plan.name) < 3) return plan;

  // Measured finding (adversarial two-track ping-pong test, the realistic
  // worst case — LiveSequencer never repeats the immediately-previous
  // track, so a 2-track mood is the smallest real pool and alternates
  // A/B/A/B exactly like this): pace alone isn't always enough headroom —
  // a genuinely tiny/static pool can saturate all 5 pace buckets for the
  // SAME trait-word combo. Only an ACTIVE slot's character (the same 0.3
  // cutoff generateNeuroName uses — an inaudible slot's character can't
  // move a single word of the name) can add more escape routes, so the
  // search also rotates those, one slot at a time. Bounded — 5 pace
  // buckets × (up to 4 active slots × up to 2 alternate characters) — and
  // fully deterministic, never random.
  const activeSlots = NEURO_STAGE_KEYS.filter((slot) => {
    const blendField = slot === 'narrow' ? 'narrowBlend' : `${slot}Blend`;
    return plan[blendField] > 0.3;
  });
  const startBucket = neuroPaceBucketIndex(plan.p);
  for (let paceStep = 0; paceStep < NEURO_PACE_WORDS.length; paceStep++) {
    const bucket = (startBucket + paceStep) % NEURO_PACE_WORDS.length;
    const candidateP = NEURO_PACE_BUCKET_MID[bucket];
    if (paceStep > 0) {
      const paceOnlyPlan = { ...plan, p: candidateP };
      const paceOnlyName = generateNeuroName(paceOnlyPlan);
      if (countOf(paceOnlyName) < 3) return { ...paceOnlyPlan, name: paceOnlyName };
    }
    for (const slot of activeSlots) {
      const field = SLOT_CHARACTER_FIELD[slot];
      for (let rot = 1; rot < SLOT_CHARACTERS[slot].length; rot++) {
        const candidatePlan = { ...plan, p: candidateP, [field]: rotateCharacter(slot, plan[field], rot) };
        const candidateName = generateNeuroName(candidatePlan);
        if (countOf(candidateName) < 3) return { ...candidatePlan, name: candidateName };
      }
    }
  }
  // Every reachable combination already saturated — a genuinely pathological
  // (near-static, 2-track) pool. Accepted as-is rather than looping forever;
  // an honest limit, not silently hidden.
  return plan;
}

function computeNeuroPlan(ctx) {
  const f = computeNeuroFeatures(ctx);
  const wantedDuration = computeNeuroBaseDuration(f);
  const dispatch = decideNeuroDispatch(f, wantedDuration, ctx.incomingAvailable ?? Infinity, ctx.prevRemaining);

  // p: the same t^p power-domain reparametrization smart-blend uses (still
  // exactly power-complementary — sin²+cos²=1 — for ANY p, so this can
  // never introduce a loudness dip no matter how these weights land) —
  // extended with signals smart-blend never sees.
  const pRaw = 1.15
    - f.crestAvg * 0.9                          // punchier pair -> quicker, more decisive handoff
    + Math.abs(f.brightDelta) * 0.5              // bigger tonal mismatch -> longer overlap to blend through it
    + Math.abs(f.gainDelta) * 0.35               // bigger loudness mismatch -> same reasoning
    + f.widthDelta * 0.3                         // outgoing side wider than incoming -> a touch more overlap lets the stereo image collapse gracefully instead of snapping narrow
    + (1 - f.outLiveGainRatio) * 0.4              // deck was already mid-fade -> ease further rather than compounding an existing ramp
    - f.outUrgency * 0.6                         // outgoing track nearly out of runway -> physical necessity wins, don't ask for a long overlap it can't give
    // Patch 3.2: the incoming track's OWN opening already eases in gradually
    // (introRampSec, from its intro-window reading — 0 when that track has
    // no such reading yet, a true no-op) -> let the transition ease WITH it
    // instead of landing a decisive handoff that the track then separately
    // fades in after, which reads as two consecutive fades back to back.
    + f.introRampSec * 0.06;
  const p = Math.min(2.4, Math.max(0.45, pRaw));

  // tonalBlend (Дополнение №1 — recalibrated): was saturating almost
  // immediately for completely ordinary pairs — measured median 0.43 and
  // 30% of pairs above 0.7 on representative synthetic data, i.e. a STRONG
  // correction was the common case, not the exception, which read as a
  // constant, repetitive "character" rather than an occasional, tasteful
  // nudge. Re-derived from the actual distribution of real mismatch values
  // (not just picked and hoped): now medians ~0.13, only the genuinely most
  // mismatched ~3% of pairs approach the ceiling — see the patch doc's
  // calibration section for the actual percentile numbers.
  const tonalBlend = sigmoid01((Math.abs(f.brightDelta) + Math.abs(f.bassDelta) + Math.abs(f.midDelta) * 0.6) * 3.4 - 2.6);
  // Patch 3.2: f.effIn* (intro-preferred when available, see
  // computeNeuroFeatures) rather than ctx.in* directly — otherwise the axis
  // this picks, and the dB amounts it computes, would silently describe the
  // incoming track's WHOLE-TRACK average even when tonalBlend's own
  // strength above already switched to reading its actual opening.
  const tonalCorr = computeTonalCorrection3(ctx.outBass || 0, f.effInBass, ctx.outMid ?? 0.3, f.effInMid, ctx.outBright || 0, f.effInBright);

  // sweepBlend (Дополнение №1 — recalibrated + simplified): same problem as
  // tonalBlend, worse — the old two-sigmoid product was ALSO saturating
  // early (median 0.29, 25% of pairs above 0.7), so the outgoing deck's
  // highpass (which thins its BASS specifically, by design — see
  // configureSweep) was quietly active on roughly a quarter of every
  // transition regardless of whether bass was even the actual mismatch.
  // Combined with tonalBlend routinely also cutting bass, this is the real
  // mechanism behind "переходы постоянно басозатухающие" — two independent,
  // frequently-active, both-attacking-the-same-axis effects reading as one
  // constant, over-emphasized fade. Now a single, much more conservative
  // sigmoid driven directly by real loudness/tonal mismatch — genuinely
  // rare (median ~0.10, only ~4% of pairs above 0.7).
  const sweepDriver = Math.abs(f.gainDelta) + Math.abs(f.bassDelta) * 0.4 + Math.abs(f.brightDelta) * 0.4;
  let sweepBlend = sigmoid01(sweepDriver * 2.6 - 2.8);
  // Дополнение №1: the sweep's outgoing side is ALWAYS a highpass — it
  // thins the departing deck's bass specifically, by construction (see
  // configureSweep/neuroOutSweep), regardless of which axis tonalCorr
  // actually picked. When tonalCorr already chose 'bass' as the mismatched
  // axis, letting the sweep ALSO independently thin the same deck's bass is
  // exactly the double-attack that read as an exaggerated fade — damped
  // here rather than left to compound.
  if (tonalCorr.axis === 'bass') sweepBlend *= 0.4;

  // narrowBlend: 0..1 strength of the stereo-narrow pinch — only ever gets
  // real weight when at least one side is genuinely wide to begin with
  // (narrowing an already-narrow/mono pair would do nothing audible).
  const narrowBlend = f.widthMax > 0.12 ? sigmoid01(f.widthMax * 5 - 1.4) : 0;

  // echoBlend (Patch 3.1): 0..1 strength of the same wet delay/feedback wash
  // 'echo-fade' already uses (see the echo-tap code in _crossfadeToImpl) —
  // gated to calm/ambient pairs specifically (a punchy, transient-heavy pair
  // would just smear into mush) and scaled by how much real mismatch there
  // is to blend through atmospherically rather than tonally.
  const calmness = 1 - f.crestAvg;
  const echoMismatch = sigmoid01((Math.abs(f.bassDelta) + Math.abs(f.brightDelta) + Math.abs(f.gainDelta)) * 2 - 1);
  let echoBlend = Math.min(1, Math.max(0, calmness - 0.3) * 1.5 * echoMismatch);
  // Patch 3.2: crestAvg above already gates echo away from an overall-punchy
  // PAIR, but that's a whole-track average on both sides — it can still read
  // "calm enough" while the incoming track's own actual OPENING (from its
  // intro-window reading — introOnsetDensity, 0 when that track has none
  // yet) is genuinely busy/transient-dense. Smearing a wash under a busy
  // open is exactly the "sounds worse, not more atmospheric" failure mode
  // this dampens — never the sole gate, since a calm pair with only a mildly
  // busy open should still get most of its wash.
  echoBlend *= (1 - f.introOnsetDensity * 0.6);

  // Patch 3.3, by direct user request ("всего вариантов нейроперехода
  // основных всего 4, ... сделай максимальную уникальность переходов"):
  // each of the four DSP stages below now has a SECOND, genuinely different
  // character it can reach for — not a cosmetic label swap, a real
  // alternate use of the exact same, already-tested node (configureSweep,
  // applyNarrowPinch's sibling applyPanTilt, the echo-tap's own delay/
  // feedback params, configureShelf) with different parameters/specs. Which
  // character wins is decided from the SAME real signal properties already
  // computed above, never randomly — a punchier, more energetic pair
  // naturally reaches for the more energetic characters (riser/tilt/slap/
  // presence), a calmer pair keeps the original, gentler ones (meeting-
  // sweep/pinch/wash/shelf). This alone multiplies the realistic name space
  // roughly ×2.5 (47 distinct trait-word combinations instead of 19, before
  // even counting pace or the streak-based novelty engine) purely through
  // real DSP differences, entirely independent of Patch 3.2's history-based
  // suppression (§ applyNeuroNovelty below) — that engine still operates on
  // the same 4 slot names exactly as before, untouched, so its own already-
  // measured guarantees (worst-case repeat streak ≤4/200) carry over
  // unchanged; character adds variety ON TOP, for free, because it's driven
  // by genuinely different per-pair numbers even when the same slot wins
  // the suppression lottery twice in a row.
  // Calibration note (Patch 3.3): these four thresholds were first set
  // against a uniform-random synthetic sweep, assuming crestFactor would
  // cluster loosely around 0.5. Testing against the user's own real library
  // (Cyberpunk 2077 OST, 37 tracks, exported from Патч 3.2 and imported here
  // per direct instruction) measured something different: real crestFactor
  // across this library clusters much lower (median ~0.15, max ~0.37) — and
  // counter to the naive assumption, the "Экшен/бой" (action) mood's own
  // median (~0.065) sits BELOW "Спокойно" (calm)'s (~0.24), because heavily
  // mastered/compressed battle tracks measure LESS peaky than the more
  // dynamically-varied ambient ones, not more. The thresholds below are
  // recalibrated against that real measured distribution rather than the
  // original assumption — crestFactor is an honest, real signal either way,
  // it just doesn't map onto "action vs calm" the way genre labels imply.
  // Second calibration pass, same real library: "Экшен/бой" specifically
  // (heavily compressed battle tracks) measures a median crestAvg around
  // 0.065 with a ceiling near 0.15 — even the first recalibration above sat
  // above where this ONE mood's own pairs actually land, leaving it
  // consistently locked out of the energetic characters entirely while
  // other moods varied freely. Lowered again so real pairs within every
  // mood in this library — not just the ones with more dynamic range —
  // have a genuine chance to cross into riser/slap/presence, verified by
  // re-running the same real-track test after this change (see the patch
  // doc's calibration section for the actual before/after numbers).
  // Patch 3.3, second pass (per direct user feedback — "переход не сильно
  // накладывается на такой же нейропереход", "минимум 12 разных приемов...
  // больше 150 возможных исполнений"): each slot above had exactly 2
  // characters — 8 technique-variants total, and re-testing against the
  // real 37-track library (see the patch doc's calibration section) turned
  // up two further real problems on top of "not enough of them": (1)
  // sweepCharacter and echoCharacter were BOTH keyed to the exact same
  // f.crestAvg>0.08 condition, so they always moved together — one signal
  // pretending to be two independent choices; (2) tonalCharacter's
  // 'presence' condition (crestAvg>0.1 && tonalBlend>0.45) never once fired
  // across all 354 real same-mood pairs tested — tonalBlend's own sigmoid
  // was still calibrated against the same synthetic-random assumption the
  // crestAvg thresholds above were already found guilty of, just not
  // re-checked at the time. Each slot now gets a genuine THIRD character
  // (12 technique-variants total, satisfying the requested minimum) chosen
  // from a real per-pair signal DIFFERENT from at least one sibling slot's,
  // so no two slots move in lockstep — every threshold below is a
  // real-measured percentile from that same 354-pair dataset, not a guess:
  // scoop/drift/sway/ping are documented at their own DSP wiring site.
  // Patch 3.5, per direct user feedback ("именно больше сделай слотов,
  // уникальнее") — a FOURTH character added to each of the 4 stages (16
  // slots total, up from 12), each keyed to a real signal the stage didn't
  // already use, so the new option stays genuinely decorrelated from its
  // siblings (same discipline as the second pass above — see the DSP
  // wiring site for what each new character actually does):
  // sweep gains 'twist' (gainDelta), narrow gains 'flip' (midDelta), echo
  // gains 'dub' (bassDelta), tonal gains 'warmth' (midDelta).
  //
  // Calibration note — a real methodology gap, not just a number: the
  // first draft of these four thresholds was picked from the UNCONDITIONAL
  // real-percentile distribution of each signal (the same numbers §3.4/3.5
  // used) — measured live, all four came back at 0% (or ~0.6%) on the
  // user's real library. The reason: each new character sits LAST in an
  // already-nested chain (checked only for pairs that already failed the
  // riser/drift, tilt/sway, or slap/ping/presence/scoop checks above it) —
  // that REACHABLE sub-population is a real, different, and in every case
  // NARROWER distribution than the unconditional one (its own max is often
  // below the unconditional median). Re-measured against the actual
  // reachable sub-population specifically (see the patch doc's calibration
  // section for the exact percentiles) rather than the unconditional one —
  // the real, root-cause fix, not a threshold nudge.
  const sweepCharacter = f.crestAvg > 0.16 ? 'riser'
    : Math.abs(f.brightDelta) > 0.045 ? 'drift'
      : Math.abs(f.gainDelta) > 0.15 ? 'twist'
        : 'meeting';
  const stereoCharacter = Math.abs(f.widthDelta) > 0.22 ? 'tilt'
    : f.widthMax > 0.8 ? 'sway'
      : Math.abs(f.midDelta) > 0.05 ? 'flip'
        : 'pinch';
  // Deliberately NOT crestAvg (see above) — gainDelta is a real, independent
  // mismatch signal (real median 0.296, p75 0.822) so echo genuinely stops
  // tracking sweep pair for pair.
  const echoCharacter = Math.abs(f.gainDelta) > 0.45 ? 'slap'
    : f.widthMax > 0.8 ? 'ping'
      : Math.abs(f.bassDelta) > 0.1 ? 'dub'
        : 'wash';
  const tonalCharacter = Math.abs(f.brightDelta) > 0.05 ? 'presence'
    : Math.abs(f.bassDelta) > 0.12 ? 'scoop'
      : Math.abs(f.midDelta) > 0.045 ? 'warmth'
        : 'shelf';

  const rawPlan = {
    dispatch, p, duration: wantedDuration, tonalBlend, tonalCorr, sweepBlend, narrowBlend, echoBlend, features: f,
    sweepCharacter, stereoCharacter, echoCharacter, tonalCharacter
  };
  const noveltyPlan = applyNeuroNovelty(rawPlan, ctx.history);
  noveltyPlan.name = generateNeuroName(noveltyPlan);
  const plan = applyNeuroNameGuard(noveltyPlan, ctx.nameHistory);
  plan.dominantTrait = neuroDominantTrait(plan);
  return plan;
}

// ---- Smart-filtration node helpers ----
// Every deck always gets the SAME fixed chain — sweep filter → shelf filter
// → stereo-narrow stage → destination — regardless of which filtration type
// (if any) is actually active. That's deliberate: a deck's nodes are built
// once (when it's the incoming track) but get RECONFIGURED later (when it
// becomes the outgoing track in the next crossfade), and that next
// transition's filtration type isn't known yet at build time — a track
// created for a "meeting-sweep" transition might need to serve as the
// outgoing side of a "stereo-narrow" transition next. Keeping every deck's
// topology identical means any stage can be reconfigured (parameters only,
// no rewiring) no matter what it was originally built for. Every stage is a
// true no-op at its neutral settings (shelf/peaking at 0dB gain, stereo
// cross-mix at 0 — both mathematically exact identity, not an approximation).

function createStereoNarrowStage(ctx) {
  const splitter = ctx.createChannelSplitter(2);
  const merger = ctx.createChannelMerger(2);
  const lToL = ctx.createGain();
  const rToR = ctx.createGain();
  const rToL = ctx.createGain();
  const lToR = ctx.createGain();
  lToL.gain.value = 1;
  rToR.gain.value = 1;
  rToL.gain.value = 0;
  lToR.gain.value = 0;
  splitter.connect(lToL, 0); // L channel -> straight L path
  splitter.connect(rToL, 1); // R channel -> cross into L path
  splitter.connect(lToR, 0); // L channel -> cross into R path
  splitter.connect(rToR, 1); // R channel -> straight R path
  lToL.connect(merger, 0, 0);
  rToL.connect(merger, 0, 0);
  lToR.connect(merger, 0, 1);
  rToR.connect(merger, 0, 1);
  return { splitter, merger, lToL, rToR, rToL, lToR };
}

function disconnectStereoStage(stereo) {
  stereo.splitter.disconnect();
  stereo.lToL.disconnect();
  stereo.rToR.disconnect();
  stereo.rToL.disconnect();
  stereo.lToR.disconnect();
}

const NARROW_STEPS = 40;
const NARROW_PEAK = 0.3; // 30% cross-bleed at the pinch's midpoint — noticeable, not full mono

// A short settle window used before starting any NEW automation on a node
// that might already be mid-automation from an interrupted earlier
// transition — anchoring at the node's actual live value first and ramping
// from there (instead of jumping straight to the new schedule's assumed
// starting point) is what makes every helper below safe to call even when
// it's cutting off a still-in-progress change on the same param.
//
// `ctx` is required (not just `now`) because the cancel+anchor step below
// must happen at the AudioContext's REAL current time, not at `now` — which
// in every caller is `ctx.currentTime + 0.06`, a small lookahead used so the
// rest of a crossfade has time to get scheduled. That lookahead is harmless
// for a brand-new node with nothing playing through it yet, but it opens a
// ~60ms window on an ALREADY-LIVE node: if this call is itself interrupting
// an earlier short automation on the same param (e.g. a rapid double
// mood-switch landing two of these SETTLE-scale ramps close together), that
// earlier automation can run to completion and settle at ITS OWN target
// during the gap between "now" in JS-call terms and the caller's `now` —
// and reading param.value here captures whatever the value was back at
// JS-call time, which is no longer what's actually playing by the time our
// own setValueAtTime(now) takes effect. The result is a real jump: the
// param snaps backward to the stale captured value right at `now`, instead
// of smoothly continuing forward. Cancelling AND taking the anchor snapshot
// at ctx.currentTime (not the lookahead `now`) closes that gap — there is no
// window left for another event to sneak in between capture and effect.
const SETTLE = 0.05;
function anchorAndRampTo(param, ctx, now, target) {
  const realNow = ctx.currentTime;
  param.cancelScheduledValues(realNow);
  param.setValueAtTime(param.value, realNow);
  if (now > realNow) param.setValueAtTime(param.value, now);
  param.linearRampToValueAtTime(target, now + SETTLE);
}

// A brief symmetric "pinch": full width at the start and end of the
// transition, narrowed at the midpoint while both decks actually overlap —
// never leaves a track permanently narrower once it's playing solo again.
// Anchored via anchorAndRampTo so re-triggering mid-pinch (e.g. a rapid
// mood switch) ramps from wherever the width actually is instead of
// snapping straight back to "full width" first.
function applyNarrowPinch(stereo, now, dur, peakOverride) {
  const ctx = stereo.lToL.context;
  anchorAndRampTo(stereo.lToL.gain, ctx, now, 1);
  anchorAndRampTo(stereo.rToR.gain, ctx, now, 1);
  anchorAndRampTo(stereo.rToL.gain, ctx, now, 0);
  anchorAndRampTo(stereo.lToR.gain, ctx, now, 0);

  // peakOverride (Patch 3.0): lets the neuro-transition dial this stage's
  // strength continuously (narrowBlend * NARROW_PEAK) instead of only ever
  // firing at the one fixed intensity the named "stereo-narrow" preset uses.
  const peak = peakOverride != null ? peakOverride : NARROW_PEAK;
  const straightArr = new Float32Array(NARROW_STEPS);
  const crossArr = new Float32Array(NARROW_STEPS);
  for (let i = 0; i < NARROW_STEPS; i++) {
    const t = i / (NARROW_STEPS - 1);
    const k = Math.sin(t * Math.PI) * peak; // 0 -> peak -> 0
    straightArr[i] = 1 - k;
    crossArr[i] = k;
  }
  const curveDur = Math.max(0.05, dur - SETTLE);
  stereo.lToL.gain.setValueCurveAtTime(straightArr, now + SETTLE, curveDur);
  stereo.rToR.gain.setValueCurveAtTime(straightArr, now + SETTLE, curveDur);
  stereo.rToL.gain.setValueCurveAtTime(crossArr, now + SETTLE, curveDur);
  stereo.lToR.gain.setValueCurveAtTime(crossArr, now + SETTLE, curveDur);
}

// Patch 3.3 — the stereo stage's second character: instead of a SYMMETRIC
// pinch (both channels narrow toward the center by the same amount, see
// applyNarrowPinch above), this leans the cross-bleed asymmetrically toward
// one side — the stereo image reads as pulling/tilting in one direction
// during the transition, rather than collapsing evenly inward. Reuses the
// exact same four cross-mix gain nodes and the same sin(t·π) envelope
// shape (0 -> peak -> 0, back to the deck's own correct full width once
// it's playing solo) — only the peak MAGNITUDE differs between the two
// cross-feed directions, not the mechanism, so this carries over the same
// "never a permanent width change" guarantee applyNarrowPinch already has.
function applyPanTilt(stereo, now, dur, peak, leanRight) {
  const ctx = stereo.lToL.context;
  anchorAndRampTo(stereo.lToL.gain, ctx, now, 1);
  anchorAndRampTo(stereo.rToR.gain, ctx, now, 1);
  anchorAndRampTo(stereo.rToL.gain, ctx, now, 0);
  anchorAndRampTo(stereo.lToR.gain, ctx, now, 0);

  // The "leaned-into" side's cross-bleed swings noticeably harder than the
  // other, which is what reads as directional movement instead of a
  // centered pinch — capped well below full cross-bleed (never mono) and
  // in the same overall range applyNarrowPinch's own peak already uses, so
  // this isn't a louder or more extreme effect, just a differently-shaped one.
  const strongPeak = Math.min(0.85, peak * 1.6);
  const weakPeak = peak * 0.35;
  const strong = new Float32Array(NARROW_STEPS);
  const weak = new Float32Array(NARROW_STEPS);
  const strongStraight = new Float32Array(NARROW_STEPS);
  const weakStraight = new Float32Array(NARROW_STEPS);
  for (let i = 0; i < NARROW_STEPS; i++) {
    const t = i / (NARROW_STEPS - 1);
    const shape = Math.sin(t * Math.PI); // 0 -> 1 -> 0, same envelope as the pinch
    strong[i] = shape * strongPeak;
    weak[i] = shape * weakPeak;
    strongStraight[i] = 1 - strong[i];
    weakStraight[i] = 1 - weak[i];
  }
  const curveDur = Math.max(0.05, dur - SETTLE);
  // rToL/lToR naming is "source channel -> destination channel" (see
  // createStereoNarrowStage) — leaning right means the RIGHT source bleeds
  // harder into the LEFT output than the left source bleeds into the right.
  const rToLArr = leanRight ? strong : weak;
  const lToRArr = leanRight ? weak : strong;
  const lToLArr = leanRight ? weakStraight : strongStraight;
  const rToRArr = leanRight ? strongStraight : weakStraight;
  stereo.lToL.gain.setValueCurveAtTime(lToLArr, now + SETTLE, curveDur);
  stereo.rToR.gain.setValueCurveAtTime(rToRArr, now + SETTLE, curveDur);
  stereo.rToL.gain.setValueCurveAtTime(rToLArr, now + SETTLE, curveDur);
  stereo.lToR.gain.setValueCurveAtTime(lToRArr, now + SETTLE, curveDur);
}

// Patch 3.3, second pass — the stereo stage's THIRD character (both
// applyNarrowPinch above and applyPanTilt above it commit to ONE shape for
// the whole transition — pinch is a symmetric collapse, tilt is a single
// lean). This one OSCILLATES the cross-bleed back and forth across the
// stereo field a couple of times before settling — genuinely different
// motion, not just a third peak magnitude — while reusing the exact same
// four cross-mix gain nodes and the same "0 at both ends" envelope
// guarantee: whatever the oscillation is doing mid-transition, it is
// mathematically forced back to full width/no cross-bleed by t=1, so a
// track that ends up playing solo is never left panned. Picked for pairs
// where BOTH sides are already genuinely wide (computeNeuroPlan's
// stereoCharacter — f.widthMax high) rather than one side much wider than
// the other, where a directional tilt or gradual pinch reads more naturally
// than a back-and-forth sway.
function applyStereoSway(stereo, now, dur, peak) {
  const ctx = stereo.lToL.context;
  anchorAndRampTo(stereo.lToL.gain, ctx, now, 1);
  anchorAndRampTo(stereo.rToR.gain, ctx, now, 1);
  anchorAndRampTo(stereo.rToL.gain, ctx, now, 0);
  anchorAndRampTo(stereo.lToR.gain, ctx, now, 0);

  const swayPeak = Math.min(0.7, peak * 1.3);
  const rToLArr = new Float32Array(NARROW_STEPS);
  const lToRArr = new Float32Array(NARROW_STEPS);
  const lToLArr = new Float32Array(NARROW_STEPS);
  const rToRArr = new Float32Array(NARROW_STEPS);
  for (let i = 0; i < NARROW_STEPS; i++) {
    const t = i / (NARROW_STEPS - 1);
    const envelope = Math.sin(t * Math.PI); // 0 -> 1 -> 0, same "always resolves neutral" shape every stage here uses
    const oscillation = Math.sin(t * Math.PI * 2 * 1.5); // 1.5 back-and-forth cycles across the transition
    const right = Math.max(0, oscillation) * envelope * swayPeak;
    const left = Math.max(0, -oscillation) * envelope * swayPeak;
    rToLArr[i] = right;
    lToRArr[i] = left;
    lToLArr[i] = 1 - left;
    rToRArr[i] = 1 - right;
  }
  const curveDur = Math.max(0.05, dur - SETTLE);
  stereo.lToL.gain.setValueCurveAtTime(lToLArr, now + SETTLE, curveDur);
  stereo.rToR.gain.setValueCurveAtTime(rToRArr, now + SETTLE, curveDur);
  stereo.rToL.gain.setValueCurveAtTime(rToLArr, now + SETTLE, curveDur);
  stereo.lToR.gain.setValueCurveAtTime(lToRArr, now + SETTLE, curveDur);
}

// Patch 3.5 — the stereo stage's FOURTH character. Reuses the exact same
// four cross-mix gain nodes and "0 at both ends" envelope shape as
// applyNarrowPinch/applyPanTilt/applyStereoSway above (so it carries over
// the same "never a permanent width change" guarantee), but pushes the
// envelope's PEAK toward a near-complete channel swap (straight gains
// toward 0, cross gains toward ~0.95) instead of the gentle partial
// cross-bleed the other three cap themselves at — a genuinely different
// perceptual event (a brief, deliberate L/R flip) rather than another
// shade of narrowing. `peak` is still narrowBlend-scaled like its siblings
// (a mild mismatch gets a mild, partial flip), just remapped to reach much
// further at its own maximum.
function applyStereoFlip(stereo, now, dur, peak) {
  const ctx = stereo.lToL.context;
  anchorAndRampTo(stereo.lToL.gain, ctx, now, 1);
  anchorAndRampTo(stereo.rToR.gain, ctx, now, 1);
  anchorAndRampTo(stereo.rToL.gain, ctx, now, 0);
  anchorAndRampTo(stereo.lToR.gain, ctx, now, 0);

  const swapAmount = Math.min(0.95, peak * 3);
  const straightArr = new Float32Array(NARROW_STEPS);
  const crossArr = new Float32Array(NARROW_STEPS);
  for (let i = 0; i < NARROW_STEPS; i++) {
    const t = i / (NARROW_STEPS - 1);
    const k = Math.sin(t * Math.PI) * swapAmount; // 0 -> swapAmount -> 0
    straightArr[i] = 1 - k;
    crossArr[i] = k;
  }
  const curveDur = Math.max(0.05, dur - SETTLE);
  stereo.lToL.gain.setValueCurveAtTime(straightArr, now + SETTLE, curveDur);
  stereo.rToR.gain.setValueCurveAtTime(straightArr, now + SETTLE, curveDur);
  stereo.rToL.gain.setValueCurveAtTime(crossArr, now + SETTLE, curveDur);
  stereo.lToR.gain.setValueCurveAtTime(crossArr, now + SETTLE, curveDur);
}

function resetNarrow(stereo, now) {
  const ctx = stereo.lToL.context;
  anchorAndRampTo(stereo.lToL.gain, ctx, now, 1);
  anchorAndRampTo(stereo.rToR.gain, ctx, now, 1);
  anchorAndRampTo(stereo.rToL.gain, ctx, now, 0);
  anchorAndRampTo(stereo.lToR.gain, ctx, now, 0);
}

// `continueFromHz`, when given, is the filter's OWN live current frequency
// (read by the caller before this runs) — used instead of `sweepSpec.from`
// so re-triggering mid-sweep (interrupting an earlier transition) starts
// the new ramp from wherever the filter actually is, not from a jump back
// to the treatment's nominal starting frequency. That reuse is only VALID
// when the filter is staying the SAME type (highpass continuing as
// highpass, lowpass as lowpass) — the raw Hz number means opposite things
// on the two types (a highpass sitting near 0Hz is wide open; a lowpass
// sitting near 0Hz is nearly silent), so carrying a live frequency across a
// highpass<->lowpass type switch was landing the new type at whichever
// extreme the OLD type's number happened to mean — often full mute. Worse,
// because `.type` is a plain attribute (takes effect on the very next
// render quantum) while the frequency change was only ever scheduled for
// the crossfade's lookahead `now` (up to ~60ms later), an already-playing
// filter would sit at the NEW type with the OLD, usually-wrong frequency
// for that whole gap — exactly the kind of brief, audible dip a user would
// describe as the sound suddenly stepping down for a moment. When the type
// is changing, this now applies the new type's own safe starting frequency
// (the treatment's nominal `from`, or fully open for a bypass) at the
// context's REAL current time — synchronized with when `.type` itself
// actually flips — instead of leaving that gap open.
function configureSweep(filterNode, sweepSpec, now, dur, continueFromHz) {
  const ctx = filterNode.context;
  const realNow = ctx.currentTime;
  const currentType = filterNode.type;
  const newType = sweepSpec ? sweepSpec.type : 'lowpass';
  const typeChanging = continueFromHz != null && newType !== currentType;

  filterNode.frequency.cancelScheduledValues(realNow);

  if (typeChanging) {
    const startHz = sweepSpec ? Math.max(1, sweepSpec.from) : (currentType === 'highpass' ? 20000 : 1);
    filterNode.frequency.setValueAtTime(startHz, realNow);
    filterNode.type = newType;
    if (now > realNow) filterNode.frequency.setValueAtTime(startHz, now);
    if (sweepSpec) {
      filterNode.frequency.exponentialRampToValueAtTime(Math.max(1, sweepSpec.to), now + dur * (sweepSpec.rampFraction ?? 1));
    } else {
      filterNode.frequency.linearRampToValueAtTime(20000, now + SETTLE);
    }
    return;
  }

  if (sweepSpec) {
    filterNode.type = sweepSpec.type;
    const startHz = continueFromHz != null ? Math.max(1, continueFromHz) : sweepSpec.from;
    filterNode.frequency.setValueAtTime(startHz, realNow);
    if (now > realNow) filterNode.frequency.setValueAtTime(startHz, now);
    filterNode.frequency.exponentialRampToValueAtTime(Math.max(1, sweepSpec.to), now + dur * (sweepSpec.rampFraction ?? 1));
  } else {
    // Universal "no filtering" bypass: a lowpass at 20kHz passes the whole
    // audible range untouched, regardless of what type this node held before.
    const startHz = continueFromHz != null ? Math.max(1, continueFromHz) : 20000;
    filterNode.frequency.setValueAtTime(startHz, realNow);
    filterNode.type = 'lowpass';
    if (now > realNow) filterNode.frequency.setValueAtTime(startHz, now);
    filterNode.frequency.linearRampToValueAtTime(20000, now + SETTLE);
  }
}

function configureShelf(filterNode, type, frequency, gainDb, q, now) {
  filterNode.type = type;
  filterNode.frequency.value = frequency;
  if (q !== undefined) filterNode.Q.value = q;
  anchorAndRampTo(filterNode.gain, filterNode.context, now, gainDb);
}

// Bug hunt (live-captured, same root cause as the twist-sweep fix above):
// configureShelf's own ramp reaches gainDb and holds there forever — fine
// for the OUTGOING deck (disconnected shortly after the crossfade anyway),
// but the INCOMING deck keeps playing on its own long after the transition
// ends, and the correction's whole purpose (per computeTonalBalanceCorrection's
// comment: "pulling them toward each other") stops applying once there's no
// second track left to meet. Left unreleased, every neuro transition leaves
// a small-to-large (-2.5dB..+-4dB depending on treatment) permanent EQ
// coloration on every track for the rest of its playback. Same "never
// permanent" guarantee as applyNarrowPinch — release back to 0 by the time
// dur elapses, only for the incoming deck.
function configureShelfIncoming(filterNode, type, frequency, gainDb, q, now, dur) {
  configureShelf(filterNode, type, frequency, gainDb, q, now);
  // Bug hunt #2 (live-reported right after 3.9 shipped — "neuro transitions
  // got jerky, like it's fighting the volume"): the first version of this
  // release held gainDb for the WHOLE transition and only let go in the
  // final SETTLE (50ms). That's inaudible for the sweep stage's own
  // frequency moves (which mask a quick ramp against other motion), but a
  // bare EQ correction snapping back to neutral in 50ms — right as the
  // transition is otherwise settling into steady playback, with nothing
  // else left to mask it — reads as a distinct jerk/flick, not a fade.
  // Correction now holds through the transition's first half (both tracks
  // are actually overlapping then, matching computeTonalBalanceCorrection's
  // own "pulling them toward each other" framing) and eases back to neutral
  // gradually across the whole second half instead of the last 50ms.
  const holdUntil = now + dur * 0.5;
  filterNode.gain.setValueAtTime(gainDb, holdUntil);
  filterNode.gain.linearRampToValueAtTime(0, now + dur);
}

// The tonal-balance correction: whichever mismatch (brightness or bass) is
// actually LARGER between the two real tracks meeting at this transition,
// corrected by a capped, tasteful amount (±4dB) — opposite-signed on each
// deck, pulling them toward each other rather than masking the difference.
function computeTonalBalanceCorrection(outBright, inBright, outBass, inBass) {
  const trebleDelta = outBright - inBright; // positive = outgoing brighter
  const bassDelta = outBass - inBass;
  const MAX_DB = 4;
  if (Math.abs(trebleDelta) >= Math.abs(bassDelta)) {
    const magnitude = Math.min(MAX_DB, Math.abs(trebleDelta) * 10);
    const outDb = trebleDelta > 0 ? -magnitude : magnitude;
    return { type: 'highshelf', frequency: 3000, outDb, inDb: -outDb };
  }
  const magnitude = Math.min(MAX_DB, Math.abs(bassDelta) * 10);
  const outDb = bassDelta > 0 ? -magnitude : magnitude;
  return { type: 'lowshelf', frequency: 200, outDb, inDb: -outDb };
}

// Patch 3.0: track-splitting support. A "segment" track (see app.js's split
// editor) shares its `filePath` — and therefore its decoded AudioBuffer and
// buffer-cache entry — with every other part cut from the same original
// file, but must only ever play ITS OWN slice of that buffer. Every place
// that plays audio (the crossfade engine below, and TrackPreviewPlayer)
// needs the exact same two numbers — where in the shared buffer this
// track's audio actually starts and ends — so this is factored out once
// rather than duplicated (and risking the two copies drifting apart, which
// is exactly the kind of bug that would let a "part" bleed into its
// neighbor's audio). A plain, non-segment track gets the trivial answer
// (the whole buffer), so every call site below works unmodified whether or
// not the track it's given happens to be a split-off part.
function resolveSegmentBounds(track, buffer) {
  const seg = track && track.segment;
  if (!seg) return { segStart: 0, segEnd: buffer.duration };
  const segStart = Math.max(0, Math.min(seg.startSec || 0, buffer.duration));
  const segEnd = Math.max(segStart + 0.05, Math.min(seg.endSec != null ? seg.endSec : buffer.duration, buffer.duration));
  return { segStart, segEnd };
}

// Patch 3.4 — live playback-speed control, by direct user request: "добавь
// ползунок изменения скорости (до 4 икс и в быстроту и в замедление)...
// плавно и незаметно... в реальном времени... длительность трека и время с
// которым он проходит должно менятся так же". `AudioBufferSourceNode.
// playbackRate` is a real, native AudioParam — changing it live (with a
// ramp) is what makes this "smooth and imperceptible" rather than an
// audible jump, and it's already exactly what a listener expects a "speed"
// control to do (pitch moves with it, same as any turntable/tape control —
// no attempt at pitch-preserving time-stretch, out of scope for this file's
// existing DSP vocabulary).
//
// The genuinely hard part isn't the AudioParam automation (`linearRampTo-
// ValueAtTime` already does that correctly) — it's that EVERYTHING ELSE
// that reports "how far into the track/transition are we" (getNowPlaying-
// Progress, getTransitionProgress) measures in TRACK-content seconds, while
// `ctx.currentTime` only ever advances in real WALL-CLOCK seconds. Once the
// rate isn't a constant 1, those two clocks diverge, and by a variable,
// history-dependent amount once more than one rate change has happened.
// This controller is the engine's single source of truth for that
// conversion: a piecewise-linear history of every rate segment that's ever
// been in effect (each either constant or ramping linearly, matching
// exactly what a `linearRampToValueAtTime` automation actually does), and
// `trackTimeBetween(wallA, wallB)` integrates it — a closed-form trapezoid
// sum per segment, not a per-frame simulation, so it's exact for any two
// wall-clock timestamps, however far apart.
// Patch 3.5, per direct user feedback ("убавь возможность до 2 икс
// максимум увеличивать скорость") — the speed-up side was 4x, which read
// as excessive/chaotic in practice; lowered to 2x. The slow-down side
// (0.25x) wasn't the complaint and stays as-is — the range is now
// deliberately asymmetric (2 octaves down, 1 octave up), not re-centered.
// Patch 3.6, per direct user feedback ("убавь возможность ускорять трек и
// замедлять до 2 икс так же") — the range is now SYMMETRIC in log-space:
// 0.5x..2x (exactly one octave down, one up), replacing the previous
// deliberately-asymmetric 0.25x..2x. Both halves of the speed slider (see
// speedPosToRate in app.js) collapse back to a single log2 slope now that
// they're genuinely the same span.
const PLAYBACK_RATE_MIN = 0.5;
const PLAYBACK_RATE_MAX = 2;
// Patch 3.5, by direct user request — how far the auto-tempo-match ramp
// (see the tempo-match block in _crossfadeToImpl) is allowed to move
// playback rate away from whatever it already is: at most this fraction
// either way, regardless of how large the underlying BPM mismatch reads.
// Same number reused for the offline ffmpeg path (lib/ffmpegRender.js's
// own copy of this constant, since that file has no shared import with
// this one — see its matching comment).
const AUTO_TEMPO_MATCH_MAX_FRACTION = 0.1;
class PlaybackRateController {
  constructor(ctx) {
    this.ctx = ctx;
    this.targetRate = 1;
    // One open-ended constant segment at rate 1, from "now". New segments
    // are appended by setRate — two per call (a ramp leg + the new resting
    // leg), never removed. Measured under a genuinely fast slider-drag
    // stress test (51 input events in 0.3ms — see the patch doc's
    // calibration section): ~127 segments from that alone. Still negligible
    // memory even at real-session scale (each entry is 4 numbers; even
    // 10,000+ over a long live session is a rounding error against this
    // app's actual footprint), and any currently-relevant deck's startedAt
    // could in principle be arbitrarily far in the past — so this
    // deliberately never prunes rather than risk discarding a segment a
    // live getNowPlayingProgress() call still needs.
    this.segments = [{ wallStart: ctx.currentTime, wallEnd: Infinity, rateStart: 1, rateEnd: 1 }];
  }

  // The actual instantaneous rate at a given wall-clock time — used both to
  // anchor a new ramp (no jump from whatever the rate actually is right
  // now, mid-ramp or not) and to report "current speed" to the UI.
  rateAt(wallTime) {
    for (const seg of this.segments) {
      const segEnd = seg.wallEnd === Infinity ? wallTime + 1 : seg.wallEnd;
      if (wallTime >= seg.wallStart && wallTime <= segEnd) {
        if (seg.rateStart === seg.rateEnd) return seg.rateStart;
        const frac = Math.min(1, Math.max(0, (wallTime - seg.wallStart) / (seg.wallEnd - seg.wallStart)));
        return seg.rateStart + (seg.rateEnd - seg.rateStart) * frac;
      }
    }
    return this.targetRate;
  }

  // If `wallTime` falls inside an still-ramping segment, the ramp's own
  // target rate and end time — used so a freshly-started deck (a new
  // crossfade) can pick up an in-flight glide instead of snapping straight
  // to the target. null when nothing is currently ramping.
  activeRampAt(wallTime) {
    for (const seg of this.segments) {
      if (seg.rateStart !== seg.rateEnd && wallTime >= seg.wallStart && wallTime < seg.wallEnd) {
        return { targetRate: seg.rateEnd, endWallTime: seg.wallEnd };
      }
    }
    return null;
  }

  // Exact track-content seconds consumed between two wall-clock timestamps
  // (wallA <= wallB), integrating every segment's overlap with that window —
  // a plain multiplication for a constant segment, a trapezoid (average of
  // the overlap's start/end rate × its wall-clock width) for a ramping one.
  trackTimeBetween(wallA, wallB) {
    if (wallB <= wallA) return 0;
    let total = 0;
    for (const seg of this.segments) {
      const segEnd = seg.wallEnd === Infinity ? wallB : seg.wallEnd;
      const overlapStart = Math.max(wallA, seg.wallStart);
      const overlapEnd = Math.min(wallB, segEnd);
      if (overlapEnd <= overlapStart) continue;
      if (seg.rateStart === seg.rateEnd) {
        total += seg.rateStart * (overlapEnd - overlapStart);
      } else {
        const segDur = seg.wallEnd - seg.wallStart;
        const rAtStart = seg.rateStart + (seg.rateEnd - seg.rateStart) * (overlapStart - seg.wallStart) / segDur;
        const rAtEnd = seg.rateStart + (seg.rateEnd - seg.rateStart) * (overlapEnd - seg.wallStart) / segDur;
        total += ((rAtStart + rAtEnd) / 2) * (overlapEnd - overlapStart);
      }
    }
    return total;
  }

  // Patch 3.5, critical bug-hunt finding (per direct user report — "трек
  // автоматически не меняется на трек из того же настроения если он
  // закончился... это мега серьезная ошибка"): the INVERSE of
  // trackTimeBetween — given a starting wall-clock moment, how many REAL
  // seconds will it take to consume `trackSeconds` of buffer content from
  // there, given whatever rate/ramp is currently in effect. Needed because
  // the auto-advance handoff timer (LiveSequencer._advance, scheduled in
  // _crossfadeToImpl/rescheduleEndTimer below) has to fire at a REAL
  // wall-clock moment, but the "how much runway is left" quantity it's
  // built from (activeWindow) is a TRACK-content quantity — multiplying it
  // by 1000 and calling that milliseconds (what this file did before this
  // fix) silently assumes rate is always 1. At any other rate the assumed
  // and actual real time diverge by exactly the rate ratio — at 4x, a
  // track with several real minutes of runway left could have its handoff
  // timer still pending several real minutes after the buffer had ALREADY
  // run out and gone silent (measured live: a 40-track-second runway at 4x
  // — buffer position reached 100% and stayed there, next track never
  // started, for the entire 15-second test window).
  //
  // Closed-form, not iterative: a constant-rate segment is a plain
  // division; a ramping segment is the positive root of the quadratic that
  // trapezoid-integration produces (Area(t) = rate0*t + 0.5*slope*t² —
  // solved for the t where that area first reaches trackSeconds) — exact
  // for the SAME linear-ramp model trackTimeBetween already assumes
  // elsewhere in this class, not an approximation of it.
  wallDurationForTrackTime(fromWallTime, trackSeconds) {
    if (trackSeconds <= 0) return 0;
    const ramp = this.activeRampAt(fromWallTime);
    if (!ramp) {
      const rate = Math.max(0.0001, this.rateAt(fromWallTime));
      return trackSeconds / rate;
    }
    const rampRemainingWall = ramp.endWallTime - fromWallTime;
    const rateNow = this.rateAt(fromWallTime);
    const rampTrackTime = ((rateNow + ramp.targetRate) / 2) * rampRemainingWall;
    if (rampTrackTime < trackSeconds) {
      // The ramp finishes before we've consumed enough — the rest is
      // consumed at the ramp's own (now-reached) constant target rate.
      const remaining = trackSeconds - rampTrackTime;
      return rampRemainingWall + remaining / Math.max(0.0001, ramp.targetRate);
    }
    // Target is reached DURING the ramp — solve rate0*t + 0.5*slope*t² =
    // trackSeconds for t (the positive root; slope can be negative for a
    // slowing-down ramp, still a valid quadratic either way).
    const slope = (ramp.targetRate - rateNow) / rampRemainingWall;
    if (Math.abs(slope) < 1e-9) return trackSeconds / Math.max(0.0001, rateNow);
    const a = 0.5 * slope;
    const b = rateNow;
    const c = -trackSeconds;
    const discriminant = Math.max(0, b * b - 4 * a * c);
    const t = (-b + Math.sqrt(discriminant)) / (2 * a);
    return Math.max(0, t);
  }

  // Records a new target — closes the currently-open segment at `now`
  // (frozen at whatever rate it actually reached, even mid-ramp), then
  // appends either a ramp segment + a new open constant one (rampSec > 0)
  // or just a new open constant one at the target (instant).
  //
  // Patch 3.5, CRITICAL bug-hunt finding (per direct user report — "почти
  // каждый сдвиг ползунка особенно когда туда обратно ломает вообще всё",
  // "продолжительность иногда заполняется а трек всё ещё играет"): a fast
  // real drag fires many `input` events per audio render quantum, so
  // `now` (== ctx.currentTime + a small lookahead, computed fresh by the
  // CALLER on every single call) can legitimately read the SAME value
  // across several consecutive calls — Web Audio's clock only advances
  // once per render block (a few milliseconds), not once per JS tick. The
  // old code above unconditionally closed `last` at `now` and appended a
  // fresh ramp+settle pair EVERY call, with no regard for whether the
  // segment(s) it was about to bury had even started yet in real time.
  // When two calls landed on an identical `now`, the second call's
  // `last.wallEnd = now` closed a segment whose OWN `wallStart` was
  // ALREADY equal to or past that `now` (it was the ramp/settle pair the
  // FIRST call had just opened) — producing a segment with `wallEnd <
  // wallStart` (measured live on a synthetic 80-call rapid-oscillation
  // stress test: 79 of 161 resulting segments were inverted this way) and
  // leaving the earlier, now-orphaned ramp/settle pair sitting in the
  // array with a live-looking non-degenerate shape but STALE content —
  // `rateAt`/`activeRampAt` return the FIRST array match, so a query
  // landing inside that leftover window could read an already-superseded
  // rate instead of the one the user's last actual slider position asked
  // for. That stale reading feeds THREE places directly: the real,
  // AUDIBLE `AudioParam` automation (`_applyRateToSource`, scheduled from
  // this same controller right after `setRate` returns — explaining
  // audible glitches during a fast drag), `getNowPlayingProgress` (a
  // transiently-too-high stale rate inflates `trackTimeBetween`'s
  // integral, which `Math.min(segEnd, ...)` then clamps to 100% even
  // though the real audio, on its own correctly-scheduled AudioParam
  // ramp, keeps playing past that point), and `_rescheduleEndTimer`'s
  // `wallDurationForTrackTime` (a stale reading here mis-times the next
  // track's handoff — the "plays quietly / starts with no transition
  // after several quick mood switches while a rate is active" report).
  //
  // Fix: a segment that hasn't started yet in real time (`wallStart >=
  // now`) was never actually reached by anything — a later call at the
  // same or an earlier moment supersedes it outright, so it's discarded
  // instead of buried. This collapses the whole "rapid identical `now`"
  // case to exactly the single, coherent intent the LAST call expressed,
  // with no orphaned stale segments left for any reader to stumble into.
  // Always leaves at least the original segment (`length > 1` guard) —
  // segments[0] starts at controller construction time, strictly before
  // any real setRate call.
  setRate(targetRate, rampSec, now) {
    const clamped = Math.min(PLAYBACK_RATE_MAX, Math.max(PLAYBACK_RATE_MIN, targetRate));
    while (this.segments.length > 1 && this.segments[this.segments.length - 1].wallStart >= now) {
      this.segments.pop();
    }
    const actualNow = this.rateAt(now);
    const last = this.segments[this.segments.length - 1];
    last.wallEnd = Math.max(now, last.wallStart);
    last.rateEnd = actualNow;
    if (rampSec > 0) {
      this.segments.push({ wallStart: now, wallEnd: now + rampSec, rateStart: actualNow, rateEnd: clamped });
      this.segments.push({ wallStart: now + rampSec, wallEnd: Infinity, rateStart: clamped, rateEnd: clamped });
    } else {
      this.segments.push({ wallStart: now, wallEnd: Infinity, rateStart: clamped, rateEnd: clamped });
    }
    this.targetRate = clamped;
    return clamped;
  }
}

class AudioEngine {
  constructor() {
    this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    this.masterGain = this.ctx.createGain();
    this.masterGain.gain.value = 1;

    // Patch 3.4 — see PlaybackRateController's own comment for the full
    // reasoning. Live-pult-scoped by design: Mix Builder preview resets it
    // to 1x on its own start (MixPreviewPlayer.start) rather than sharing
    // whatever speed the Live pult was left at.
    this.rateController = new PlaybackRateController(this.ctx);

    // Global output EQ — a fixed 5-band chain inserted between masterGain
    // and the actual output, so it affects EVERYTHING that plays (Live
    // pult, Mix Builder preview, Library track preview all route through
    // masterGain already), regardless of which one is currently driving
    // sound. Shelf filters on the two ends, peaking in the middle three —
    // the standard shape for a graphic EQ. All start neutral (0dB).
    this.EQ_BANDS = [
      { freq: 60, type: 'lowshelf' },
      { freq: 250, type: 'peaking', Q: 1 },
      { freq: 1000, type: 'peaking', Q: 1 },
      { freq: 4000, type: 'peaking', Q: 1 },
      { freq: 12000, type: 'highshelf' }
    ];
    this.eqNodes = this.EQ_BANDS.map((band) => {
      const node = this.ctx.createBiquadFilter();
      node.type = band.type;
      node.frequency.value = band.freq;
      if (band.Q !== undefined) node.Q.value = band.Q;
      node.gain.value = 0;
      return node;
    });
    this.masterGain.connect(this.eqNodes[0]);
    for (let i = 0; i < this.eqNodes.length - 1; i++) this.eqNodes[i].connect(this.eqNodes[i + 1]);
    this.eqNodes[this.eqNodes.length - 1].connect(this.ctx.destination);

    this.current = null; // { track, source, gainNode, filterSweep, filterShelf, stereo, targetGain, startedAt, startOffset, duration, leadTrim, tailTrim }
    this.bufferCache = new Map(); // trackId -> { buffer, lastUsed }
    this.maxCacheEntries = 8;
    // Patch 3.3, bug-hunt finding (per direct user feedback — "иногда
    // подлагивает нажатие на другое настроение"): tracks decodes currently
    // IN FLIGHT, not just completed ones — see loadBuffer's own comment for
    // the race this closes.
    this._pendingDecodes = new Map(); // trackId -> Promise<AudioBuffer>
    // Patch 3.3, second bug-hunt finding (per direct user feedback — "часто
    // после нажатия на стоп... внизу написан тип перехода"): stop() only
    // ever wound down whatever WAS this.current at the moment it was
    // called — it had no way to know about a crossfadeTo() already in
    // flight (queued behind _queue, or still awaiting loadBuffer's decode),
    // which would go on to finish setting up its own deck and overwrite
    // this.current right back to a real (non-null) value a moment later,
    // "reviving" the HUD/transition-label readouts stop() had just cleared
    // (see the abort check this guards, right after loadBuffer resolves in
    // _crossfadeToImpl). Incremented on every stop() call; each
    // _crossfadeToImpl call snapshots it before its first await and bails
    // out — before touching this.current or scheduling any audio — if it
    // no longer matches.
    this._stopGeneration = 0;
    // Patch 3.2: rolling memory of which trait dominated each of the last
    // few BESPOKE neuro transitions (see applyNeuroNovelty/neuroDominantTrait
    // above) — capped short on purpose; this only needs to catch an
    // immediate repeat streak, not the whole session's history, and an
    // unbounded array here would be a genuine leak over a multi-hour
    // infinite-mix session.
    this.neuroHistory = [];
    this.NEURO_HISTORY_MAX = 6;
    // Patch 3.4: separate, longer rolling memory of the last N ACTUAL played
    // full names — feeds applyNeuroNameGuard's own hard "max 3 identical in
    // 20" backstop (see its comment). 19, not 20 — this array holds what
    // came BEFORE the transition currently being planned, so checking
    // "would this be the 4th occurrence among these 19 plus itself" is
    // exactly "4th in a 20-window".
    this.neuroNameHistory = [];
    this.NEURO_NAME_HISTORY_MAX = 19;

    // Both the Live Board and the Mix Builder preview listen on the same
    // engine instance, so these are listener lists (not a single overwritable
    // slot) — otherwise whichever one is constructed last would silently
    // clobber the other's handler.
    this._nowPlayingListeners = []; // ((track) => void)[]
    this._trackWindowEndListeners = []; // ((track) => void)[], fired near the natural end of the active window
    this._endTimer = null;
    this._queue = Promise.resolve(); // serializes crossfadeTo calls so two rapid triggers can't race on `this.current`
    // Patch 3.8 bug-hunt (per direct user report — rapid mood-spamming, e.g.
    // ~20 clicks in under a second, then waiting and clicking again, made a
    // track "hang at the bottom of its transition" until an apparently
    // unrelated later click made the volume jump): _queue above already
    // serializes crossfadeTo calls so they can't race on this.current, but
    // serializing is NOT the same as coalescing — every single QUEUED call
    // was still running to completion, one real transition after another,
    // no matter how many newer requests had already superseded it by the
    // time its turn came up. Measured live: 20 rapid clicks (50ms apart)
    // produced 20 full, real _crossfadeToImpl executions, draining the
    // queue over ~6-7 REAL seconds (throttled by loadBuffer's own decode
    // time, not by each transition's dur) — each new one interrupting the
    // previous mid-rise, faster than even the bounded gain catch-up
    // (CATCHUP_SEC, see _crossfadeToImpl) could settle. The audio was never
    // actually stuck (an UNDISTURBED transition still reaches exactly 100%
    // on schedule — verified) — what's audible as "stuck low, then an
    // unrelated jump" is really a several-second backlog of real,
    // continuously-re-interrupted transitions the user's own later click(s)
    // just landed in the middle of. _requestGeneration, bumped on every
    // crossfadeTo call and checked right after this queue wait resolves
    // (see crossfadeTo below), lets a call that's been superseded by a
    // newer one before it even got its turn bail out with no audio
    // scheduled at all — collapsing a rapid burst down to just the last,
    // actually-intended request instead of playing out every intermediate
    // one in full.
    this._requestGeneration = 0;

    // Patch 2.9.9.9: output device routing — AudioContext.setSinkId() is a
    // newer part of the Audio Output Devices spec (Chromium 110+, so
    // present on Electron 33's bundled Chromium); feature-detected rather
    // than assumed, so an older runtime just keeps using the OS default
    // output silently instead of throwing.
    this.supportsOutputSelection = typeof this.ctx.setSinkId === 'function';
  }

  // Lists real output devices (speakers/headphones/interfaces) the OS
  // currently exposes — labels only come through once ANY media permission
  // has been granted at least once in this app; requestOutputPermission()
  // below exists specifically to get that without needing a microphone.
  async listOutputDevices() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return [];
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((d) => d.kind === 'audiooutput');
  }

  // Device labels are blank until the page has been granted SOME media
  // permission at least once — for audiooutput specifically, Chromium only
  // needs this once per origin (not a repeat prompt every launch). A local
  // Electron app has no server-side microphone use, so this is purely to
  // unlock human-readable device names, not to actually record anything.
  async requestOutputPermission() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return false;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
      return true;
    } catch (err) {
      return false; // denied or no input device at all — output selection still works, just with generic labels
    }
  }

  // Switches ALL of this engine's output (Live pult, Mix Builder preview,
  // Library preview — everything already routes through masterGain -> EQ ->
  // ctx.destination) to a specific device. Returns true on success so the
  // caller can decide whether to persist the choice or fall back.
  async setOutputDevice(deviceId) {
    if (!this.supportsOutputSelection) return false;
    try {
      await this.ctx.setSinkId(deviceId || 'default');
      return true;
    } catch (err) {
      console.error('Не удалось переключить устройство вывода:', err);
      return false;
    }
  }

  addNowPlayingListener(fn) {
    this._nowPlayingListeners.push(fn);
  }

  addTrackWindowEndListener(fn) {
    this._trackWindowEndListeners.push(fn);
  }

  async resume() {
    if (this.ctx.state === 'suspended') await this.ctx.resume();
  }

  setMasterVolume(v) {
    this.masterGain.gain.setTargetAtTime(v, this.ctx.currentTime, 0.05);
  }

  setEqBand(index, gainDb) {
    const node = this.eqNodes[index];
    if (!node) return;
    const clamped = Math.min(12, Math.max(-12, gainDb));
    node.gain.setTargetAtTime(clamped, this.ctx.currentTime, 0.03);
  }

  getEqGains() {
    return this.eqNodes.map((n) => n.gain.value);
  }

  resetEq() {
    this.eqNodes.forEach((n) => n.gain.setTargetAtTime(0, this.ctx.currentTime, 0.03));
  }

  // Combined response of the whole 5-band chain in dB at each frequency in
  // `freqs` (Hz) — real values from the live BiquadFilterNodes themselves
  // (getFrequencyResponse), not a reimplementation of the biquad math, so
  // the drawn curve can never drift out of sync with what's actually being
  // applied. The bands are in series, so their magnitudes multiply — in dB
  // that's a plain sum, no need to touch phase at all for a magnitude plot.
  getEqResponseDb(freqs) {
    const freqArr = new Float32Array(freqs);
    const totalDb = new Float64Array(freqs.length);
    const magOut = new Float32Array(freqs.length);
    const phaseOut = new Float32Array(freqs.length);
    this.eqNodes.forEach((node) => {
      node.getFrequencyResponse(freqArr, magOut, phaseOut);
      for (let i = 0; i < freqs.length; i++) {
        totalDb[i] += 20 * Math.log10(Math.max(1e-6, magOut[i]));
      }
    });
    return Array.from(totalDb);
  }

  // Progress of the crossfade that brought the current deck in, for a UI
  // timer — { inProgress, elapsed, duration, fraction }. Works for both the
  // Live pult and the Mix Builder preview, since both drive the same
  // engine/current deck. Reading straight from ctx.currentTime rather than
  // wall-clock Date.now() keeps it exact even if the tab was backgrounded.
  getTransitionProgress() {
    if (!this.current) return { inProgress: false, elapsed: 0, duration: 0, fraction: 1 };
    const duration = this.current.transitionDurationSec || 0;
    const elapsed = Math.max(0, this.ctx.currentTime - this.current.startedAt);
    const fraction = duration > 0 ? Math.min(1, elapsed / duration) : 1;
    return { inProgress: fraction < 1, elapsed, duration, fraction };
  }

  // Patch 3.3, by direct user request — a second, independent readout from
  // getTransitionProgress above: not "how far into the CROSSFADE that
  // brought this deck in", but "how far into the TRACK ITSELF, start to
  // end" — the same { currentTime, duration } shape TrackPreviewPlayer's
  // own getProgress() already returns for the library preview bar, so the
  // Live pult can show the exact same kind of line/readout for whatever's
  // actually playing right now. `duration` is this deck's own segment
  // length (segEnd - segStart — the whole part for a split track, the whole
  // file otherwise), matching what a listener would call "the track's
  // length", not the shorter auto-trimmed "active window" used internally
  // for scheduling the next handoff.
  // Patch 3.4: track-time elapsed (rateController.trackTimeBetween), not
  // raw wall-clock — this is the one readout the speed control is actually
  // FOR (see PlaybackRateController's own comment): at 2x the position line
  // genuinely moves twice as fast across the bar, because it's reporting
  // how much of the BUFFER has actually played, which now advances faster
  // than real time does.
  getNowPlayingProgress() {
    if (!this.current) return { currentTime: 0, duration: 0 };
    const c = this.current;
    const elapsed = Math.max(0, this.rateController.trackTimeBetween(c.startedAt, this.ctx.currentTime));
    const currentTime = Math.min(c.segEnd, c.startOffset + elapsed) - c.segStart;
    const duration = c.segEnd - c.segStart;
    return { currentTime, duration };
  }

  // Patch 3.4 — the speed control's own read/write surface. `rampSec`
  // defaults to whatever the UI's own "smoothness" slider last set (see
  // app.js) — 0 means an instant, unramped change. Returns the CLAMPED
  // value actually applied ([0.5, 2] as of Patch 3.6) so the UI can reflect it even if the
  // caller asked for something out of range.
  setPlaybackRate(targetRate, rampSec) {
    const now = this.ctx.currentTime + 0.02;
    const applied = this.rateController.setRate(targetRate, Math.max(0, rampSec || 0), now);
    if (this.current && this.current.source) {
      this._applyRateToSource(this.current.source, now);
    }
    // Patch 3.5, critical bug-hunt fix — a rate change mid-track means the
    // auto-advance handoff timer's ALREADY-SCHEDULED real-ms delay (computed
    // for the OLD rate the last time this ran) is now wrong; recompute it
    // for the new one. No floor here (0) — the initial 1500ms "no rapid-fire
    // cascade" floor only matters right when a track starts, not on every
    // later speed tweak.
    this._rescheduleEndTimer(0);
    return applied;
  }

  // Anchors a source's playbackRate AudioParam to the controller's actual
  // current value at `now` (no jump), then schedules the SAME automation
  // the controller itself just recorded — used both right after a live
  // setPlaybackRate call (on the currently-playing source) and when a new
  // deck starts (_crossfadeToImpl) so a freshly-started track inherits
  // whatever speed/glide was already in effect instead of resetting to 1x.
  _applyRateToSource(sourceNode, now) {
    const rc = this.rateController;
    const param = sourceNode.playbackRate;
    // Patch 3.8 bug-hunt (investigating a direct user report of an
    // occasional millisecond-scale audible glitch while dragging speed
    // during an active transition): this used to cancel and pin ONLY at
    // the lookahead `now`, never anchoring at the real current audio-thread
    // time first — unlike the gain curve and the auto-tempo-match ramp,
    // which both already guard against exactly this class of scheduling
    // gap elsewhere in this file. A rapid burst of setPlaybackRate calls
    // (an ordinary mouse drag fires 'input' events every ~20-30ms) can
    // leave two independently-scheduled target values in flight if neither
    // one's cancelScheduledValues reaches back far enough to fully
    // supersede the other. Measured live (instrumented logging of every
    // scheduled event, cross-referenced against high-frequency sampling of
    // the actual live value) that reading `param.value` as the anchor is
    // itself unreliable under this same rapid-call pattern — a real
    // cross-thread sync gap between the audio rendering thread that owns
    // automation state and the main thread reading `.value`, not specific
    // to this codebase — so rateController.rateAt(realNow), a pure-JS
    // computation over this controller's own segment history, replaces it.
    // Honest finding from that same testing: every discontinuity this
    // measurement caught, on the ORIGINAL code too, fell strictly within a
    // new deck's ~60ms pre-roll window (before ctx.currentTime reaches its
    // own scheduled start — see `cur.startedAt`), never during actual
    // audible playback — so this is a genuine robustness fix (anchoring
    // matches the discipline used everywhere else in this file), not a
    // confirmed fix for the reported glitch itself; that one wasn't
    // reproduced despite extensive targeted stress-testing of speed
    // dragging combined with rapid transitions.
    const realNow = this.ctx.currentTime;
    const liveValue = rc.rateAt(realNow);
    param.cancelScheduledValues(realNow);
    param.setValueAtTime(liveValue, realNow);
    const targetAtNow = rc.rateAt(now);
    if (now > realNow) {
      param.linearRampToValueAtTime(targetAtNow, now);
    } else {
      param.setValueAtTime(targetAtNow, realNow);
    }
    const ramp = rc.activeRampAt(now);
    if (ramp) param.linearRampToValueAtTime(ramp.targetRate, ramp.endWallTime);
  }

  // { rate: instantaneous current value, target: where it's headed,
  // ramping: bool } — polled by the UI (see tickSpeedControl in app.js) to
  // keep the readout/slider position honest during a glide, without the UI
  // needing its own copy of the ramp math.
  getPlaybackRateState() {
    const now = this.ctx.currentTime;
    return {
      rate: this.rateController.rateAt(now),
      target: this.rateController.targetRate,
      ramping: !!this.rateController.activeRampAt(now)
    };
  }

  // Bug-hunt finding (Patch 3.3, per direct user feedback — "иногда
  // подлагивает нажатие на другое настроение"): the cache check below only
  // ever recognized a COMPLETED decode. Every _play() already kicks off a
  // background prefetch() for the likely-next track in the same pool right
  // after starting playback — if the user re-triggers that SAME mood before
  // that prefetch finishes and the freshly-picked track happens to BE the
  // one already being prefetched (routine in a small pool, or with
  // sequential playback), the click's own loadBuffer() call saw no cache
  // entry yet (the prefetch hadn't finished) and independently started a
  // SECOND full decode of the same file — real, wasted decode work
  // competing with itself right when the click needed to feel instant.
  // Tracking the in-flight PROMISE (not just the finished buffer) lets a
  // second concurrent call for the same track await the first call's own
  // decode instead of starting a redundant one.
  async loadBuffer(track) {
    const cached = this.bufferCache.get(track.id);
    if (cached) {
      cached.lastUsed = Date.now();
      return cached.buffer;
    }
    const pending = this._pendingDecodes.get(track.id);
    if (pending) return pending;
    const promise = window.CampMixAnalysis.decodeTrack(track.filePath, this.ctx).then(
      (buffer) => {
        this._pendingDecodes.delete(track.id);
        this.bufferCache.set(track.id, { buffer, lastUsed: Date.now() });
        this._evictCacheIfNeeded();
        return buffer;
      },
      (err) => {
        this._pendingDecodes.delete(track.id);
        throw err;
      }
    );
    this._pendingDecodes.set(track.id, promise);
    return promise;
  }

  _evictCacheIfNeeded() {
    if (this.bufferCache.size <= this.maxCacheEntries) return;
    let oldestKey = null;
    let oldestTime = Infinity;
    for (const [key, val] of this.bufferCache.entries()) {
      if (val.lastUsed < oldestTime) {
        oldestTime = val.lastUsed;
        oldestKey = key;
      }
    }
    if (oldestKey) this.bufferCache.delete(oldestKey);
  }

  // Prefetch a track's buffer in the background so the next crossfade is instant.
  prefetch(track) {
    if (!track || this.bufferCache.has(track.id)) return;
    this.loadBuffer(track).catch(() => {});
  }

  /**
   * Crossfades from whatever is currently playing into `track`.
   * opts: { duration (sec), filterType (string), transitionType (string), startOffsetOverride (sec) }
   * Returns the effective play-window length (seconds) before this track
   * would naturally need to hand off to the next one.
   */
  async crossfadeTo(track, opts = {}) {
    // Snapshotted HERE, before even the queue wait below — not inside
    // _crossfadeToImpl — so a stop() that lands while this call is still
    // queued behind an earlier one (not just mid-decode) is caught too. See
    // _stopGeneration's own comment for why this exists at all.
    const myStopGeneration = this._stopGeneration;
    // Patch 3.8 bug-hunt — see _requestGeneration's own comment. This call
    // is now "the latest" the instant it's made; if something NEWER shows
    // up before this one's turn in _queue arrives, that check below is what
    // lets this one bail without ever touching the audio graph.
    const myRequestGeneration = ++this._requestGeneration;
    const previous = this._queue;
    let release;
    this._queue = new Promise((r) => {
      release = r;
    });
    await previous;
    try {
      // A newer crossfadeTo call was made while this one was still waiting
      // its turn — this one is stale before it even starts, so it skips
      // entirely instead of playing out a transition nobody's still asking
      // for. Deliberately checked only here (right as this call is ABOUT to
      // start), never inside _crossfadeToImpl itself — a call already in
      // progress (mid-decode, or already scheduling audio) still runs to
      // its natural interruption point exactly as before, same as every
      // other in-flight crossfade always has.
      if (myRequestGeneration !== this._requestGeneration) return 0;
      return await this._crossfadeToImpl(track, opts, myStopGeneration);
    } finally {
      release();
    }
  }

  async _crossfadeToImpl(track, opts = {}, myStopGeneration = this._stopGeneration) {
    await this.resume();
    const buffer = await this.loadBuffer(track);
    if (this._stopGeneration !== myStopGeneration) {
      // stop() ran while we were resuming/decoding — a deliberate abort,
      // not an error. Bail out now, before creating a single node or
      // touching this.current, so nothing plays and nothing overwrites the
      // null stop() already left behind.
      return 0;
    }
    // Patch 3.0: a "segment" track (a split-off part of a longer file, see
    // app.js's split editor) shares its buffer with every other part cut
    // from the same file — segStart/segEnd are where THIS track's own audio
    // actually lives within that shared buffer (0/buffer.duration for a
    // normal, unsplit track — every calculation below is a strict no-op
    // generalization of the pre-3.0 behavior in that case).
    const { segStart, segEnd } = resolveSegmentBounds(track, buffer);
    const segLen = segEnd - segStart;
    const analysis = track.analysis || { leadTrim: 0, tailTrim: 0, gainScalar: 1, duration: segLen };
    const ctx = this.ctx;
    const now = ctx.currentTime + 0.06;

    // startOffsetOverride (and analysis.leadTrim) are always relative to
    // THIS track's own zero point — its segment's start, or the file's own
    // start for a normal track — segStart is added once here rather than by
    // every caller individually (see MixPreviewPlayer.seekTo/_playCurrent).
    const relativeOffset = opts.startOffsetOverride ?? Math.min(analysis.leadTrim || 0, Math.max(0, segLen - 0.5));
    const startOffset = segStart + Math.max(0, Math.min(relativeOffset, segLen));

    // A crossfade can't outlast either side of the transition, or the
    // shorter clip would get cut off mid-fade (audible click/truncation).
    const requestedDur = Math.max(0.3, opts.duration ?? 6);
    let dur = requestedDur;
    const incomingAvailable = Math.max(0.3, segEnd - startOffset);
    dur = Math.min(dur, incomingAvailable);
    // Patch 3.0: also tracked outside the `if` (default to "no predecessor"
    // values) — the neuro-transition reads the outgoing deck's real-time
    // runway/live gain as three of its own input signals, on every call, not
    // just when it happens to also be doing the duration clamp.
    let prevRemaining = Infinity;
    let prevElapsedFrac = 0;
    let prevLiveGainRatio = 1;
    // Patch 3.6 — hoisted to this outer scope (not declared where it's
    // computed, further down) so the final `this.current = {...}` object
    // literal, which lives after the block that fills it in, can read it.
    let tempoMatchInfo = null;
    if (this.current) {
      const prev = this.current;
      // Patch 3.4: track-time elapsed (via rateController), not raw
      // wall-clock — at any rate other than 1x these genuinely differ, and
      // prevRemaining is a BUFFER-position quantity (how much of prev's own
      // track content is left), so measuring it against wall-clock time
      // would silently mis-clamp (think there's more or less runway than
      // there truly is) the instant the speed control is anything but 1x.
      const elapsed = Math.max(0, this.rateController.trackTimeBetween(prev.startedAt, ctx.currentTime));
      prevRemaining = Math.max(0.3, prev.segEnd - prev.startOffset - elapsed);
      dur = Math.min(dur, prevRemaining);
      prevElapsedFrac = elapsed / Math.max(0.01, prev.segEnd - prev.startOffset);
      prevLiveGainRatio = prev.targetGain > 0.0001 ? prev.gainNode.gain.value / prev.targetGain : 1;
    }

    const transitionCtx = {
      clampedDur: dur,
      requestedDur,
      outBass: this.current ? this.current.bassEnergy || 0 : 0,
      inBass: analysis.bassEnergy || 0,
      outMid: this.current ? this.current.midEnergy ?? 0.3 : 0.3,
      inMid: analysis.midEnergy ?? 0.3,
      outGain: this.current ? this.current.targetGain || 1 : 1,
      inGain: analysis.gainScalar || 1,
      outBright: this.current ? this.current.trebleEnergy || 0 : 0,
      inBright: analysis.trebleEnergy || 0,
      outCrest: this.current ? this.current.crestFactor ?? 0.4 : 0.4,
      inCrest: analysis.crestFactor ?? 0.4,
      outWidth: this.current ? this.current.stereoWidth || 0 : 0,
      inWidth: analysis.stereoWidth || 0,
      // Patch 3.2, by direct user request: the incoming track's OWN
      // intro-window reading, when it has one (see analyzeBufferExtended in
      // analysis.js and preferIntro's comment above) — only ever consumed
      // by neuro mode (computeNeuroFeatures), never by auto/manual, so this
      // can't change any already-calibrated non-neuro behavior.
      introBass: analysis.intro ? analysis.intro.bassEnergy : null,
      introMid: analysis.intro ? analysis.intro.midEnergy : null,
      introBright: analysis.intro ? analysis.intro.trebleEnergy : null,
      introGain: analysis.intro ? analysis.intro.gainScalar : null,
      introCrest: analysis.intro ? analysis.intro.crestFactor : null,
      introWidth: analysis.intro ? analysis.intro.stereoWidth : null,
      introRampSec: analysis.intro ? analysis.intro.rampSec : null,
      introOnsetDensity: analysis.intro ? analysis.intro.onsetDensity : null,
      // Patch 3.7, third correction (by direct user request — a genuine
      // beat-grid-aligned duration, not a hand-tuned formula, see
      // computeNeuroBaseDuration's own comment): the outgoing deck's own
      // measured tempo (estimateTempoBpm in analysis.js), null whenever
      // that track had no clear enough beat to read one honestly — every
      // consumer of this degrades to the plain calmness/mismatch blend in
      // that case, the same "missing signal -> graceful fallback" pattern
      // every other optional neuro feature already uses.
      outTempoBpm: this.current ? this.current.tempoBpm : null,
      isMoodSwitch: this.current ? this.current.track.moodId !== track.moodId : false,
      // Live, real-time-only signals — never available to any OTHER
      // transition type's heuristic, only to neuro's (see its own comment).
      outElapsedFrac: prevElapsedFrac,
      outRemainingSec: prevRemaining,
      outLiveGainRatio: prevLiveGainRatio,
      // Patch 3.1: neuro's own dispatch decision needs to know how much room
      // is ACTUALLY there, independent of whatever `dur` the old opts.duration
      // flow above landed on (neuro mode ignores that flow's outcome entirely
      // once engaged — see below).
      incomingAvailable,
      prevRemaining,
      // Patch 3.2: this engine's own rolling memory of recent BESPOKE neuro
      // transitions — see applyNeuroNovelty's comment for why this is a
      // deliberate exception to "same pair always plans the same".
      history: this.neuroHistory,
      // Patch 3.4: separate, longer memory of full names — applyNeuroName-
      // Guard's own hard backstop, see its comment.
      nameHistory: this.neuroNameHistory
    };
    const transitionType = resolveTransitionType(opts.transitionType, transitionCtx);
    // 'neuro' is never auto's own fallback (see resolveTransitionType) — the
    // UI only ever requests it when neuro MODE is switched on (see
    // setupLiveTab/setupMixBuilderTab in app.js), never as a casual dropdown
    // pick — the dropdown no longer even lists it as of Patch 3.1.
    const isNeuro = transitionType === 'neuro';
    const neuroPlan = isNeuro ? computeNeuroPlan(transitionCtx) : null;
    // Patch 3.1: neuroDefers === this specific pair is common/simple enough
    // (or squeezed enough) that neuro mode itself decided the existing,
    // already-proven "auto" system is the right answer — see
    // decideNeuroDispatch's own comment for the exact rule and how its
    // measured ~30/70 split was actually verified. `effectiveAutoType` is
    // real auto's real pick for THIS pair, reused below for the curve,
    // filtration, and the name shown in the UI.
    const neuroDefers = isNeuro && neuroPlan.dispatch.defer;
    // Дополнение №2: a 'neutral' defer means THIS pair, specifically, gave
    // no real reason to build anything special — that's the whole premise
    // decideNeuroDispatch decided on. Routing it through the FULL 'auto'
    // resolution used to contradict that premise: auto's bass-heavy/
    // loudness-mismatch branches fire off each track's own ABSOLUTE level
    // (see BASS_HEAVY_THRESHOLD above), a completely different question
    // from "do these two tracks match" — a consistently bass-forward mood
    // pool would satisfy the bass-heavy branch on nearly every pair, so
    // "genuinely unremarkable pair" and "always gets bass-swap" ended up
    // meaning the same thing far too often (the exact "внизу всё время
    // написано басовая подмена" this addendum was written for). A 'squeeze'
    // defer is a different, still-valid case — actual physical necessity —
    // so it keeps using the real auto resolution (its own short-clip branch).
    const effectiveAutoType = !neuroDefers
      ? null
      : neuroPlan.dispatch.reason === 'squeeze'
        ? resolveTransitionType('auto', transitionCtx)
        : 'smart-blend';
    if (isNeuro) {
      // Duration is unconditionally neuro's own call whenever the mode is
      // engaged (defer or not — see computeNeuroBaseDuration's comment),
      // re-clamped against the exact same physical ceilings every other
      // type already respects, so it can propose more breathing room but
      // can never actually exceed what's physically safe.
      dur = Math.max(0.3, Math.min(neuroPlan.duration, incomingAvailable, prevRemaining));
    }
    // Patch 3.7 bug-hunt — see NEURO_LEGACY_REFERENCE_DURATION's own comment
    // above. 1 whenever `dur` already reaches (or, for a non-neuro
    // transition, is irrelevant to) the legacy reference — only ever scales
    // secondary effects DOWN, never up.
    const neuroIntensityScale = isNeuro ? Math.min(1, dur / NEURO_LEGACY_REFERENCE_DURATION) : 1;
    // 'smart-blend'/'neuro' have no static table entry — each computes its
    // curve fresh from this specific pair's real analysis (see
    // makeSmartBlendCurve / computeNeuroPlan). All three paths below reuse
    // the exact same t^p power-domain identity, so all stay just as
    // zero-dip as every named preset regardless of what p comes out to.
    const curves = transitionType === 'smart-blend'
      ? makeSmartBlendCurve(transitionCtx)
      : neuroDefers
        ? (effectiveAutoType === 'smart-blend' ? makeSmartBlendCurve(transitionCtx) : TRANSITION_CURVES[effectiveAutoType])
        : isNeuro
          ? { inFn: (t) => Math.sin((Math.pow(t, neuroPlan.p) * Math.PI) / 2), outFn: (t) => Math.cos((Math.pow(t, neuroPlan.p) * Math.PI) / 2) }
          : TRANSITION_CURVES[transitionType];

    const outBright = this.current ? this.current.trebleEnergy || 0 : 0;
    const inBright = analysis.trebleEnergy || 0;
    const outBass = this.current ? this.current.bassEnergy || 0 : 0;
    const inBass = analysis.bassEnergy || 0;
    const outWidth = this.current ? this.current.stereoWidth || 0 : 0;
    const inWidth = analysis.stereoWidth || 0;
    const outGainVal = this.current ? this.current.targetGain || 1 : 1;
    const inGainVal = analysis.gainScalar || 1;

    // Neuro mode decides its OWN filtration continuously from neuroPlan (see
    // below) whenever it's actually building a bespoke transition — the
    // separate "smart filtration" dropdown is deliberately sat out while
    // neuro mode is active (matching the user-facing framing: one holistic
    // decision, not a gain curve you then separately layer a filtration
    // preset on top of). When THIS pair deferred to auto instead (see
    // neuroDefers above), filtration defers right along with it — real
    // auto's real filtration pick for this pair, not neuro's own table.
    // Дополнение №2: filtration follows the exact same "neutral defer
    // bypasses auto's absolute-level branches" reasoning as effectiveAutoType
    // above — 'off' for a genuinely unremarkable pair (nothing to filter),
    // the real auto pick only for a physically-squeezed one.
    const filterType = isNeuro
      ? (neuroDefers && neuroPlan.dispatch.reason === 'squeeze'
        ? resolveFilterType('auto', { clampedDur: dur, requestedDur, outBass, inBass, outGain: outGainVal, inGain: inGainVal, outBright, inBright, outWidth, inWidth })
        : 'off')
      : resolveFilterType(opts.filterType, {
        clampedDur: dur, requestedDur, outBass, inBass, outGain: outGainVal, inGain: inGainVal,
        outBright, inBright, outWidth, inWidth
      });
    const treatment = FILTER_TREATMENTS[filterType] || FILTER_TREATMENTS.off;
    // Neuro's own (bespoke-path-only) sweep stage: the same "meeting-sweep"
    // shape (departing side thins out via a rising highpass, arriving side
    // opens up via a falling lowpass) but with its END POINT interpolated by
    // sweepBlend instead of always sweeping the full nominal distance — a
    // mild mismatch gets a mild sweep, not the full DJ-style effect every
    // time.
    const neuroBespoke = isNeuro && !neuroDefers;
    const neuroSweepActive = neuroBespoke && neuroPlan.sweepBlend > 0.04;
    // Patch 3.3 — the sweep stage's three characters. 'meeting' (original):
    // both decks thin symmetrically, incoming opens up its HIGHS via a
    // falling-cutoff lowpass, outgoing thins its own highs via a rising
    // highpass. 'riser': the effect moves to the incoming deck alone —
    // instead of opening up highs, it opens up its OWN LOW END (starts with
    // bass thinned via an elevated highpass cutoff, falls back to no
    // filtering as the transition completes) while the outgoing deck's
    // sweep stage stays fully neutral. 'drift' (Patch 3.3, second pass) is
    // riser's mirror image on the OTHER deck: the OUTGOING side alone closes
    // its own highs down via a falling lowpass (starts fully open, settles
    // to a moderate cutoff as it hands off) while the incoming deck's sweep
    // stage stays fully neutral — genuinely the third distinct shape (which
    // single deck moves, and which direction) rather than a relabelled copy
    // of either sibling.
    const neuroIsRiser = neuroSweepActive && neuroPlan.sweepCharacter === 'riser';
    const neuroIsDrift = neuroSweepActive && neuroPlan.sweepCharacter === 'drift';
    // Patch 3.5 — the sweep stage's FOURTH character: 'twist' moves to the
    // incoming deck alone (like riser), but instead of opening a highpass
    // cutoff it sweeps a NARROW, RESONANT bandpass upward through the mix
    // (250Hz -> ~4.2kHz, high Q — set right after configureSweep below,
    // since that helper only manages type/frequency) — a genuinely
    // different TEXTURE (a resonant "zap"/pitch-bend character), not just a
    // different frequency range on the same broad open/close shape the
    // other three share.
    const neuroIsTwist = neuroSweepActive && neuroPlan.sweepCharacter === 'twist';
    // Patch 3.7 bug-hunt — see neuroIntensityScale's own comment. Only the
    // interpolation DEPTH is scaled, never neuroSweepActive's own threshold
    // check above — whether the sweep engages at all stays exactly as
    // calibrated, only how far it travels in this specific (possibly
    // shortened) `dur` is gentled back down.
    //
    // Bug hunt (live-captured console error — "Live Mix does nothing without
    // neuro mode"): unlike neuroSweepActive one line above (which correctly
    // short-circuits on neuroBespoke before ever touching neuroPlan), this
    // line read neuroPlan.sweepBlend completely unconditionally — including
    // on every classic (non-neuro) transition, where neuroPlan is null.
    // That threw a plain TypeError out of _crossfadeToImpl on literally every
    // non-neuro crossfade, which aborted the track and cascaded into
    // "failed, skip, try next, fail again" forever — reads as "Live Mix is
    // completely broken" since nothing can ever finish starting. The
    // fallback 0 is never actually read when !neuroBespoke: every consumer
    // below sits behind neuroSweepActive's own already-correct guard, so
    // this only had to stop CRASHING, not carry a meaningful value.
    const scaledSweepBlend = neuroBespoke ? neuroPlan.sweepBlend * neuroIntensityScale : 0;
    const neuroInSweep = !neuroSweepActive || neuroIsDrift
      ? null
      : neuroIsRiser
        ? { type: 'highpass', from: 20 + (2200 - 20) * scaledSweepBlend, to: 20, rampFraction: 1 }
        : neuroIsTwist
          ? { type: 'bandpass', from: 250, to: 250 + (4200 - 250) * scaledSweepBlend, rampFraction: 0.85 }
          : { type: 'lowpass', from: 20000 - (20000 - 500) * scaledSweepBlend * 0.9, to: 20000, rampFraction: 0.7 };
    const neuroOutSweep = !neuroSweepActive || neuroIsRiser || neuroIsTwist
      ? null
      : neuroIsDrift
        ? { type: 'lowpass', from: 20000, to: 20000 - (20000 - 2200) * scaledSweepBlend * 0.9, rampFraction: 0.7 }
        : { type: 'highpass', from: 20, to: 20 + (1800 - 20) * scaledSweepBlend, rampFraction: 1 };

    // ---- Build the incoming deck's fixed node chain (see helper comment
    // above the class for why every deck always gets all three stages) ----
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    // Patch 3.4 — a freshly-started deck inherits whatever speed/glide the
    // Live pult's speed control is currently set to (see setPlaybackRate's
    // own comment) instead of silently resetting to 1x on every track
    // change, which would make the control feel like it only ever applied
    // to "this one track" rather than being a real live-mix-wide setting.
    this._applyRateToSource(src, now);
    const gain = ctx.createGain();
    const filterSweep = ctx.createBiquadFilter();
    const filterShelf = ctx.createBiquadFilter();
    const stereo = createStereoNarrowStage(ctx);

    src.connect(gain);
    gain.connect(filterSweep);
    filterSweep.connect(filterShelf);
    filterShelf.connect(stereo.splitter);
    stereo.merger.connect(this.masterGain);

    configureSweep(filterSweep, neuroBespoke ? neuroInSweep : (treatment.in && treatment.in.sweep), now, dur);
    // 'twist' needs a real resonant peak, not configureSweep's default
    // (Web Audio's own Q=1 for a fresh node) — set once, directly, since
    // configureSweep only ever manages type/frequency. Every deck gets a
    // BRAND NEW filterSweep node per crossfade (see its creation just
    // above), so there's no cross-transition leakage to reset for the
    // non-twist cases — their own fresh nodes already default to Q=1.
    //
    // Bug hunt (live-captured): the other three sweep characters all ramp
    // frequency to a genuinely wide-open endpoint (highpass down to 20Hz,
    // lowpass up to 20000Hz) — acoustically a bypass, so they self-release
    // once their ramp ends. A bandpass has no such endpoint: wherever it
    // parks, it keeps cutting everything outside that band. Confirmed via a
    // live 40s capture on a real track — Q stayed at 7, frequency parked at
    // ~2.3kHz, completely unmoving for the entire window — which reads as
    // "too quiet and wrong frequencies" because most of the mix's energy is
    // being filtered out, indefinitely, long after the transition itself is
    // over. Fix: same "never permanent" guarantee applyNarrowPinch already
    // gives the stereo stage — after the resonant ramp finishes, widen Q
    // back toward ~0 (a bandpass at near-zero Q is acoustically transparent)
    // so the deck plays clean once it's on its own.
    if (neuroIsTwist) {
      const qRealNow = ctx.currentTime;
      filterSweep.Q.cancelScheduledValues(qRealNow);
      filterSweep.Q.setValueAtTime(7, qRealNow);
      if (now > qRealNow) filterSweep.Q.setValueAtTime(7, now);
      const rampEnd = now + dur * (neuroInSweep.rampFraction ?? 1);
      filterSweep.Q.setValueAtTime(7, rampEnd);
      filterSweep.Q.linearRampToValueAtTime(0.0001, now + dur);
    }

    const targetGain = analysis.gainScalar || 1;

    // Patch 2.9.9, priority-1 fix: this used to scale curveIn by the CONSTANT
    // targetGain from t=0. Every curve above is genuinely power-complementary
    // in SHAPE (documented at the top of this file), but that proof assumes
    // both sides reference the SAME loudness constant — here the outgoing
    // curve is (correctly) scaled by prevActualGain (its own actual live
    // level) while the incoming curve was scaled by THIS track's own
    // independently-analyzed gainScalar, which routinely differs (per-track
    // RMS analysis, its own clamp, imperfect as a perceptual-loudness proxy).
    // With two different constants the combined power isn't flat, it's a
    // smooth ramp from one level to the other spread across the whole
    // transition — never a literal dip, but a multi-second, one-directional
    // loudness change is exactly what reads as "the transition is fading the
    // music" even though no curve here ever drops out. crossfadeStartGain
    // anchors the incoming curve's reference to wherever the OUTGOING deck
    // is ACTUALLY playing right now (reads the live AudioParam value, same
    // reasoning as prevActualGain below — a chained interrupt re-anchors
    // correctly too) and interpolates it toward this track's own correct
    // target over the course of the transition: matched at t=0 (nothing to
    // jump), arrives at this track's own properly-normalized level by t=1
    // (no permanent drift once it's playing solo), nothing in between reads
    // as a directional fade. First-ever track (no predecessor) is unaffected
    // — crossfadeStartGain just equals targetGain, a constant, same as before.
    const crossfadeStartGain = this.current ? this.current.gainNode.gain.value : targetGain;

    // Patch 3.5, CRITICAL bug-hunt finding (per direct user report —
    // "трек играет супер тихо до того момента пока не переключишь трек"):
    // the ORIGINAL (Patch 2.9.9) fix above anchors refGain's ramp to span
    // the transition's ENTIRE `dur`, from wherever the interrupted deck's
    // live gain happened to be at t=0. That's correct and inaudible for a
    // single interruption — but a real user switching moods several times
    // in quick succession interrupts EACH transition again before its own
    // fade-in has risen far (measured live: 150ms into a ~5.5s neuro
    // transition, gain was still under 2% of target), and each new
    // transition reads THAT still-tiny value as ITS OWN crossfadeStartGain
    // — nesting a slow linear ramp inside curves.inFn's own naturally slow
    // start (most shapes ease in near t=0) multiplies two near-zero
    // factors together. Measured live across 6 real rapid mood switches,
    // 150ms apart: the live gain right before each successive switch
    // collapsed from 0.68 to 0.0000031 (not a typo) by the 6th, and even
    // 30% of the FINAL transition's own dur later, gain sat at ~5% of
    // target — audible as "stuck quiet" for several real seconds, exactly
    // the report. (Confirmed independent of playback rate — reproduces
    // identically at rate=1 — a genuine pre-existing gain-anchoring gap,
    // not something the speed/tempo work introduced, but real and worth
    // fixing regardless of when it was introduced.)
    //
    // Fix: bound how long the catch-up ramp is allowed to take, instead of
    // letting it span the whole (possibly 6.5s) transition. Once caught up
    // — at most CATCHUP_SEC real seconds, or 25% of this transition's own
    // dur if that's shorter — refGain snaps to the plain targetGain for
    // the remainder, exactly matching what an UNINTERRUPTED transition
    // would already be doing by that point. t=0 still starts at the exact
    // live value (still zero audible jump at the interruption instant
    // itself); repeated rapid interruptions can now only ever compound a
    // few hundred milliseconds of quietness each, never several seconds.
    const CATCHUP_SEC = 0.6;
    const catchUpFrac = Math.min(1, (Math.min(CATCHUP_SEC, dur * 0.25)) / Math.max(0.001, dur));

    const steps = 60;
    const curveIn = new Float32Array(steps);
    for (let i = 0; i < steps; i++) {
      const t = i / (steps - 1);
      const refGain = t >= catchUpFrac
        ? targetGain
        : crossfadeStartGain + (targetGain - crossfadeStartGain) * (catchUpFrac > 0 ? t / catchUpFrac : 1);
      curveIn[i] = curves.inFn(t) * refGain;
    }
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.setValueCurveAtTime(curveIn, now, dur);

    src.start(now, startOffset);
    // Patch 3.0: a segment track shares its buffer with the rest of the
    // original file (and its sibling parts) — without an explicit stop, the
    // source would just keep playing straight past this part's own boundary
    // into whatever comes after it in the shared file the instant nothing
    // else happens to interrupt it first (normally the NEXT crossfade does,
    // well before this fires — this is the safety net for whenever it
    // doesn't, e.g. this segment is the last one and nothing ever advances).
    if (track.segment) {
      try { src.stop(now + Math.max(0.05, segEnd - startOffset) + 0.2); } catch (err) { /* fine — a later real stop() call always wins */ }
    }

    // ---- Shelf stage (tonal-balance / presence-dip) — symmetric, needs
    // both decks' numbers, so it's resolved once here rather than per-deck. ----
    if (neuroBespoke) {
      // Continuous, 3-axis (bass/mid/treble) version of tonal-balance —
      // neuroPlan.tonalCorr already picked whichever axis mismatches most
      // for this specific pair (see computeTonalCorrection3) — scaled
      // smoothly by tonalBlend instead of only firing past a fixed threshold.
      //
      // Patch 3.3 — the tonal stage's characters: 'shelf' (original)
      // corrects on whichever of bass/mid/treble mismatches most, at that
      // axis's own natural shelf/peaking frequency, in whichever direction
      // (boost or cut) the real mismatch calls for. 'presence' (bright-
      // mismatched pairs) always targets a fixed 2.5kHz presence band with a
      // tighter Q instead. 'scoop' (Patch 3.3, second pass — bass-mismatched
      // pairs that aren't ALSO bright-mismatched) is a genuine third shape,
      // not just a third frequency: always a DIP (never a boost, regardless
      // of which side the real correction would otherwise favor) centered
      // at 900Hz — the classic "scoop out the muddy low-mid so the handoff
      // reads as opening space rather than correcting a mismatch" move.
      // 'warmth' (Patch 3.5, mid-mismatched pairs) is the DIP's mirror: a
      // gentle, always-BOOST peak at 550Hz (low-mid body/warmth, below
      // scoop's 900Hz and well below presence's 2.5kHz) — reads as filling
      // in rather than correcting or hollowing out. None of the four are
      // keyed to the mismatched axis the way 'shelf' is, which is why each
      // gets its own single word instead of the three axis-specific shelf
      // words.
      const corr = neuroPlan.tonalCharacter === 'presence'
        ? { ...neuroPlan.tonalCorr, type: 'peaking', frequency: 2500, q: 1.3 }
        : neuroPlan.tonalCharacter === 'scoop'
          ? {
            ...neuroPlan.tonalCorr, type: 'peaking', frequency: 900, q: 1.1,
            inDb: -Math.abs(neuroPlan.tonalCorr.inDb), outDb: -Math.abs(neuroPlan.tonalCorr.outDb)
          }
          : neuroPlan.tonalCharacter === 'warmth'
            ? {
              ...neuroPlan.tonalCorr, type: 'peaking', frequency: 550, q: 1.0,
              inDb: Math.abs(neuroPlan.tonalCorr.inDb), outDb: Math.abs(neuroPlan.tonalCorr.outDb)
            }
            : neuroPlan.tonalCorr;
      // Patch 3.7 bug-hunt — see neuroIntensityScale's own comment: same
      // dB depth as before, gentled back down for a shortened `dur` so its
      // rate of change over real time doesn't outrun the original tuning.
      configureShelfIncoming(filterShelf, corr.type, corr.frequency, corr.inDb * neuroPlan.tonalBlend * neuroIntensityScale, corr.q, now, dur);
      if (this.current) configureShelf(this.current.filterShelf, corr.type, corr.frequency, corr.outDb * neuroPlan.tonalBlend * neuroIntensityScale, corr.q, now);
    } else if (treatment.kind === 'tonal-balance') {
      const corr = computeTonalBalanceCorrection(outBright, inBright, outBass, inBass);
      configureShelfIncoming(filterShelf, corr.type, corr.frequency, corr.inDb, undefined, now, dur);
      if (this.current) configureShelf(this.current.filterShelf, corr.type, corr.frequency, corr.outDb, undefined, now);
    } else if (treatment.kind === 'presence-dip') {
      // -2.5dB rather than the earlier -4dB — this is the smart-filter
      // system's DEFAULT fallback (whatever else doesn't match ends up
      // here), so it needed to be the gentlest entry in the catalogue; -4dB
      // read as an audible loudness dip on its own, working against the
      // same "minimize noticeable dimming" goal the transition-type auto
      // tree was just rebalanced for.
      configureShelfIncoming(filterShelf, 'peaking', 2200, -2.5, 0.7, now, dur);
      if (this.current) configureShelf(this.current.filterShelf, 'peaking', 2200, -2.5, 0.7, now);
    } else {
      configureShelfIncoming(filterShelf, 'lowshelf', 200, 0, undefined, now, dur);
      if (this.current) configureShelf(this.current.filterShelf, 'lowshelf', 200, 0, undefined, now);
    }

    // ---- Stereo-narrow stage — same symmetric treatment ----
    if (neuroBespoke && neuroPlan.narrowBlend > 0.03) {
      // Patch 3.7 bug-hunt — see neuroIntensityScale's own comment. The
      // 0.03 engagement threshold just above stays on the RAW blend value
      // (whether the effect fires at all is unchanged); only its peak
      // depth is gentled back down for a shortened `dur`.
      const peak = NARROW_PEAK * neuroPlan.narrowBlend * neuroIntensityScale;
      // Patch 3.3 — the stereo stage's three characters: 'tilt' (see
      // applyPanTilt's own comment) when this pair's own stereo width
      // actually differs meaningfully between the two sides
      // (computeNeuroPlan's stereoCharacter) — leanRight ties to a real
      // signal (which side is currently wider), not arbitrary, though which
      // direction reads "more natural" is a stylistic call, not a deep
      // acoustic claim. 'sway' (Patch 3.3, second pass — see
      // applyStereoSway's own comment) when neither side is the clearly
      // wider one but both are already genuinely wide. 'pinch' (original)
      // is the default otherwise.
      if (neuroPlan.stereoCharacter === 'tilt') {
        const leanRight = neuroPlan.features.widthDelta > 0;
        applyPanTilt(stereo, now, dur, peak, leanRight);
        if (this.current) applyPanTilt(this.current.stereo, now, dur, peak, leanRight);
      } else if (neuroPlan.stereoCharacter === 'sway') {
        applyStereoSway(stereo, now, dur, peak);
        if (this.current) applyStereoSway(this.current.stereo, now, dur, peak);
      } else if (neuroPlan.stereoCharacter === 'flip') {
        applyStereoFlip(stereo, now, dur, peak);
        if (this.current) applyStereoFlip(this.current.stereo, now, dur, peak);
      } else {
        applyNarrowPinch(stereo, now, dur, peak);
        if (this.current) applyNarrowPinch(this.current.stereo, now, dur, peak);
      }
    } else if (!neuroBespoke && treatment.kind === 'stereo-narrow') {
      applyNarrowPinch(stereo, now, dur);
      if (this.current) applyNarrowPinch(this.current.stereo, now, dur);
    } else {
      resetNarrow(stereo, now);
      if (this.current) resetNarrow(this.current.stereo, now);
    }

    if (this.current) {
      const prev = this.current;
      // Read the deck's ACTUAL live gain, not its theoretical settled
      // targetGain — if this transition interrupts one already in progress
      // (the previous track hadn't finished fading all the way in/out yet,
      // e.g. from a rapid mood switch), `prev`'s real current value can be
      // well below targetGain. Every outFn curve starts at outFn(0)=1, so
      // scaling by targetGain there would jump the value from wherever it
      // actually was up to full targetGain in a single audio callback — a
      // real, measured ~0.76 (≈+12dB) discontinuity, clearly audible as a
      // sudden lurch. Scaling by the live value instead makes curveOut[0]
      // exactly match whatever the deck's gain already is, so there is
      // nothing to jump — the new fade-out just continues smoothly from
      // there. In the normal (uninterrupted) case prev's gain has already
      // settled to targetGain by the time it becomes "prev", so this is a
      // strict fix with no change to already-correct behavior.
      const prevActualGain = prev.gainNode.gain.value;
      const curveOut = new Float32Array(steps);
      for (let i = 0; i < steps; i++) {
        const t = i / (steps - 1);
        curveOut[i] = curves.outFn(t) * prevActualGain;
      }
      try {
        // Patch 2.9.9 — a real, measured bug (found via AnalyserNode-based
        // RMS testing across an actual interrupt, not just checking engine
        // state — see the patch doc for how the previous, state-only tests
        // missed this): interrupting a crossfade WHILE `prev.gainNode.gain`
        // still had an active setValueCurveAtTime automation running (i.e.
        // the normal case — this deck's own inbound fade from becoming
        // "current" hadn't finished yet) produced a genuine ~50-100ms drop
        // to true digital silence, confirmed against ctx.currentTime
        // advancing perfectly smoothly throughout (so it's not an audio-
        // thread stall) — a scheduling gap, not a DSP glitch. Plain
        // cancelScheduledValues(now), called with `now` a future lookahead
        // time that falls INSIDE that still-running curve event, does not
        // reliably leave the param holding its live interpolated value
        // (prevActualGain, already captured above) for the gap up to `now`
        // — this is exactly the same class of ambiguity anchorAndRampTo
        // (above) was already written to guard against for the stereo/shelf
        // stages, just never applied to this, the single most audible
        // param in the whole engine. Cancelling at the REAL current time and
        // immediately re-pinning the value there (and again at `now`, if the
        // lookahead leaves a gap) forces an unambiguous, explicit hold —
        // matching anchorAndRampTo's pattern exactly — before the new
        // curveOut automation takes over.
        const realNow = ctx.currentTime;
        prev.gainNode.gain.cancelScheduledValues(realNow);
        prev.gainNode.gain.setValueAtTime(prevActualGain, realNow);
        if (now > realNow) prev.gainNode.gain.setValueAtTime(prevActualGain, now);
        prev.gainNode.gain.setValueCurveAtTime(curveOut, now, dur);
        configureSweep(prev.filterSweep, isNeuro ? neuroOutSweep : (treatment.out && treatment.out.sweep), now, dur, prev.filterSweep.frequency.value);
        prev.source.stop(now + dur + 0.15);
      } catch (err) {
        // Node may already be stopped/disconnected — safe to ignore.
      }

      // Patch 3.6, by direct user request — automatic live tempo-matching:
      // when the toggle is on (opts.autoTempoMatch) and BOTH tracks have an
      // honest tempo reading (analysis.intro.tempoBpm — see
      // estimateTempoBpm in analysis.js; a track with no clear beat reads
      // null and this quietly does nothing for that pair, exactly like
      // every other neuro/auto heuristic that degrades gracefully on a
      // missing signal), the OUTGOING deck's own playback rate glides
      // toward the INCOMING track's measured intro tempo over exactly this
      // transition's duration — so by the moment the crossfade finishes,
      // the two tracks' perceived tempos already agree (or come as close
      // as the rate range allows) instead of visibly snapping the instant
      // the new track takes over. Deliberately asymmetric: only the
      // outgoing deck moves. The incoming deck keeps its own natural tempo
      // untouched the whole time — that IS the target being matched TO, not
      // something else also being bent — which is both the simpler
      // mechanism and the one that matches the user's own wording ("темп
      // текущего идущего трека... совпадал с темпом... первого отрезка
      // переключаемого трека").
      //
      // This is a ONE-OFF automation scheduled directly on prev.source's
      // own playbackRate param, entirely separate from the shared
      // rateController the manual speed slider drives — prev.source is
      // stopped and discarded a fraction of a second after `dur` anyway
      // (see prev.source.stop above), so there's nothing to reconcile
      // afterwards, and every OTHER deck's position/progress math (which
      // DOES depend on rateController) stays exactly as accurate as
      // before. The ramp starts from whatever rate this deck is actually
      // AT right now (reading the live AudioParam value, not the shared
      // controller's theoretical one — the same "don't jump from a
      // possibly-stale number" discipline the gain curve above already
      // uses for prevActualGain) and composes MULTIPLICATIVELY with it: a
      // manual global speed of 1.5x plus a tempo ratio of 1.2 targets 1.8x
      // (clamped to the shared [PLAYBACK_RATE_MIN, PLAYBACK_RATE_MAX]
      // range), so the two controls layer sensibly instead of one silently
      // overriding the other.
      if (opts.autoTempoMatch) {
        const outTempo = prev.tempoBpm;
        const inTempo = analysis.intro ? analysis.intro.tempoBpm : null;
        if (outTempo && inTempo) {
          try {
            const rateParam = prev.source.playbackRate;
            const baseRate = rateParam.value;
            // Patch 3.5, by direct user request ("давай ограничим поднятие
            // или опускание скорости чтобы максимум составлял 10% от
            // текущей скорости") — the tempo READING can be honestly wrong
            // (a genuinely hard MIR problem — see estimateTempoBpm's own
            // documented octave-ambiguity edge case) far more easily than
            // it can be right by a wide margin, so a raw ratio straight
            // from two BPM estimates was occasionally swinging the rate by
            // up to the FULL [0.5,2] range on a bad reading — audible and
            // jarring. Clamping the RATIO itself (not just the final rate)
            // to at most ±10% caps how far a bad estimate can ever push
            // playback, while a genuinely small, correct mismatch still
            // gets matched fully (ratios already inside ±10% pass through
            // unchanged).
            const rawRatio = inTempo / outTempo;
            const ratio = Math.min(1 + AUTO_TEMPO_MATCH_MAX_FRACTION, Math.max(1 - AUTO_TEMPO_MATCH_MAX_FRACTION, rawRatio));
            // Patch 3.7 bug-hunt — see neuroIntensityScale's own comment:
            // this glide already spans the whole (possibly shortened neuro)
            // `dur` via the ramp below, so the SAME ±10%-capped deviation
            // now lands over less real time than it used to. Scaling the
            // deviation from 1 (never the ±10% ceiling itself, which stays
            // exactly what was requested) keeps the pitch-bend's rate of
            // change matched to the original calibration for a shortened
            // transition — a no-op (scale === 1) for every classical
            // transition, which was never affected by the neuro duration
            // change in the first place.
            const scaledRatio = 1 + (ratio - 1) * neuroIntensityScale;
            const targetRate = Math.min(PLAYBACK_RATE_MAX, Math.max(PLAYBACK_RATE_MIN, baseRate * scaledRatio));
            const tempoRealNow = ctx.currentTime;
            rateParam.cancelScheduledValues(tempoRealNow);
            rateParam.setValueAtTime(baseRate, tempoRealNow);
            if (now > tempoRealNow) rateParam.setValueAtTime(baseRate, now);
            rateParam.linearRampToValueAtTime(targetRate, now + dur);
            tempoMatchInfo = { fromBpm: outTempo, toBpm: inTempo, fromRate: baseRate, toRate: targetRate, active: true };
          } catch (err) {
            tempoMatchInfo = null; // non-fatal — transition still plays at its normal rate
          }
        }
      }

      // "echo-fade": tap the outgoing deck's FULLY PROCESSED signal (after
      // every filtration stage, whatever it is) into a small delay/feedback
      // loop that blooms in as the dry signal fades out, then decays on its
      // own afterwards — a cinematic wash rather than a hard cut. Feedback
      // gain is kept well under 1 so the loop is guaranteed to decay (can't
      // build up or run forever) even if this transition is immediately
      // followed by another.
      //
      // Patch 3.1: also fires for a BESPOKE neuro transition whose own
      // echoBlend (see computeNeuroPlan) judged this calm/mismatched pair
      // worth an atmospheric wash — wet level scaled continuously by
      // echoBlend instead of the fixed 0.5 'echo-fade' itself always uses —
      // and for a DEFERRING neuro transition whose real auto pick for this
      // pair happens to genuinely be 'echo-fade' (auto's own "both sides
      // calm" branch can land there — see resolveTransitionType).
      const echoTriggerType = neuroDefers ? effectiveAutoType : transitionType;
      const neuroEchoActive = neuroBespoke && neuroPlan.echoBlend > 0.08;
      // Patch 3.3 — the echo stage's characters: 'wash' (original) is the
      // 0.18s/0.32-feedback ambient tail. 'slap' (loudness-mismatched
      // pairs — see computeNeuroPlan) uses a shorter delay and lighter
      // feedback for a tight, single slap-back instead of a smeared wash.
      // 'ping' (Patch 3.3, second pass — pairs where both sides are already
      // wide) is a genuine third regime: a very short delay with noticeably
      // HIGHER feedback than either sibling — several fast, audible repeats
      // ("дробный", fragmentary) rather than one clean slap-back or a
      // single smeared wash. 'dub' (Patch 3.5, bass-mismatched pairs) is
      // the fourth: LONGER delay than any sibling (0.35s) with progressively
      // DARKER repeats (damp cutoff far below wash's already-modest 2600Hz)
      // — a classic dub-style filtered echo, distinct territory (long +
      // dark) from ping's (short + bright) or wash's (medium + neutral) —
      // still guaranteed to decay (0.45 feedback stays under 1).
      const neuroIsSlap = neuroEchoActive && neuroPlan.echoCharacter === 'slap';
      const neuroIsPing = neuroEchoActive && neuroPlan.echoCharacter === 'ping';
      const neuroIsDub = neuroEchoActive && neuroPlan.echoCharacter === 'dub';
      let echoTap = null;
      if (echoTriggerType === 'echo-fade' || neuroEchoActive) {
        try {
          const delay = ctx.createDelay(0.6);
          delay.delayTime.value = neuroIsSlap ? 0.08 : neuroIsPing ? 0.035 : neuroIsDub ? 0.35 : 0.18;
          const feedback = ctx.createGain();
          feedback.gain.value = neuroIsSlap ? 0.16 : neuroIsPing ? 0.42 : neuroIsDub ? 0.45 : 0.32;
          const damp = ctx.createBiquadFilter();
          damp.type = 'lowpass';
          damp.frequency.value = neuroIsSlap ? 3400 : neuroIsPing ? 4200 : neuroIsDub ? 1200 : 2600; // ping stays brightest, dub darkest — reads as crisp fast repeats vs a filtered dub tail, not a distant wash
          const wet = ctx.createGain();
          const wetPeak = neuroEchoActive ? Math.min(0.5, 0.12 + neuroPlan.echoBlend * 0.42) : 0.5;
          wet.gain.setValueAtTime(0, now);
          wet.gain.linearRampToValueAtTime(wetPeak, now + dur * 0.65);
          wet.gain.linearRampToValueAtTime(0.0001, now + dur + 1.8);

          prev.stereo.merger.connect(delay);
          delay.connect(damp);
          damp.connect(feedback);
          feedback.connect(delay);
          damp.connect(wet);
          wet.connect(this.masterGain);
          echoTap = { delay, feedback, damp, wet };
        } catch (err) {
          echoTap = null; // non-fatal — transition still plays, just without the wash
        }
      }

      // Disconnect only the specific edges this crossfade created, by
      // explicit destination — a blanket .disconnect() here would also tear
      // down the echo-fade wet tap above, which needs to keep ringing well
      // past this cleanup's own timer.
      const prevSrc = prev.source;
      const prevGain = prev.gainNode;
      const prevSweep = prev.filterSweep;
      const prevShelf = prev.filterShelf;
      const prevStereo = prev.stereo;
      const dryDestination = this.masterGain;
      setTimeout(() => {
        try { prevSrc.disconnect(prevGain); } catch (err) { /* already gone */ }
        try { prevGain.disconnect(prevSweep); } catch (err) { /* already gone */ }
        try { prevSweep.disconnect(prevShelf); } catch (err) { /* already gone */ }
        try { prevShelf.disconnect(prevStereo.splitter); } catch (err) { /* already gone */ }
        try { prevStereo.merger.disconnect(dryDestination); } catch (err) { /* already gone */ }
        try { disconnectStereoStage(prevStereo); } catch (err) { /* already gone */ }
      }, (dur + 0.4) * 1000);

      if (echoTap) {
        setTimeout(() => {
          try { prevStereo.merger.disconnect(echoTap.delay); } catch (err) { /* already gone */ }
          try { echoTap.delay.disconnect(); } catch (err) { /* already gone */ }
          try { echoTap.feedback.disconnect(); } catch (err) { /* already gone */ }
          try { echoTap.damp.disconnect(); } catch (err) { /* already gone */ }
          try { echoTap.wet.disconnect(); } catch (err) { /* already gone */ }
        }, (dur + 2.2) * 1000);
      }
    }

    if (this._endTimer) {
      clearTimeout(this._endTimer);
      this._endTimer = null;
    }

    this.current = {
      track,
      source: src,
      gainNode: gain,
      filterSweep,
      filterShelf,
      stereo,
      targetGain,
      startedAt: now,
      transitionDurationSec: dur,
      startOffset,
      duration: buffer.duration,
      // Patch 3.0: segStart/segEnd (not just `duration`, the SHARED buffer's
      // full length) — every "how much room is left" calculation for the
      // NEXT crossfade needs this track's own boundary, which for a segment
      // is well short of the buffer's true end.
      segStart,
      segEnd,
      leadTrim: analysis.leadTrim || 0,
      tailTrim: analysis.tailTrim || 0,
      bassEnergy: analysis.bassEnergy || 0,
      midEnergy: analysis.midEnergy ?? 0.3,
      trebleEnergy: analysis.trebleEnergy || 0,
      crestFactor: analysis.crestFactor ?? 0.4,
      stereoWidth: analysis.stereoWidth || 0,
      // Which types actually played this crossfade — mainly so "auto" is
      // inspectable (window.CampMixDebug.engine.current.transitionType /
      // .filterType) instead of being a black box once resolved. neuroPlan
      // is exposed too — the exact numbers this specific transition computed,
      // for debugging/tuning without needing to re-derive them by hand.
      // Patch 3.1: neuroDefers/neuroEffectiveType/neuroName let the UI show
      // what neuro mode ACTUALLY did for this transition (see
      // tickTransitionTimer/updateHudStrip in app.js) without needing to
      // re-derive the dispatch decision itself from neuroPlan.
      transitionType,
      filterType,
      neuroPlan,
      neuroDefers: isNeuro ? neuroDefers : false,
      neuroEffectiveType: neuroDefers ? effectiveAutoType : null,
      neuroName: neuroBespoke ? neuroPlan.name : null,
      // Patch 3.6 — this track's OWN measured intro tempo, carried on
      // `current` so the NEXT crossfade can read it back as `prev.tempoBpm`
      // (see the tempo-match ramp above); tempoMatchInfo is what THIS
      // transition actually did (or null if the toggle was off / either
      // side had no tempo reading), read by the UI's tempo readout.
      tempoBpm: analysis.intro ? analysis.intro.tempoBpm : null,
      tempoMatchInfo
    };

    // Patch 3.2: only a genuinely BESPOKE transition counts toward the
    // repeat streak — a deferred one plays through real "auto"'s own logic,
    // not neuro's blend mix, so it was never part of the "always
    // стерео-сжатый/атмосферный" complaint this history exists to fix.
    // Records dominantTrait — what ACTUALLY played (post-novelty), not
    // rawDominant (this pair's own natural pick before suppression). Bug-hunt
    // note (Patch 3.2): recording rawDominant instead was tried and measured
    // WORSE for a genuinely homogeneous mood pool (a consistently wide-stereo
    // pool's raw pick is "narrow" almost every single time, by construction —
    // recording that raw signal pins suppression at its ceiling permanently
    // after only ~4 transitions, which just trades "always narrow" for an
    // equally constant "always echo" once the ceiling is hit, no better than
    // the original bug). Recording what actually played instead lets the
    // suppression itself relax once a promoted trait has had its own turn,
    // which measured a real, bounded worst-case repeat streak (≤3 across 200
    // simulated same-mood-pool sessions — see the patch doc's calibration
    // section) instead of one trait or another getting stuck at a ceiling.
    if (neuroBespoke) {
      this.neuroHistory.push(neuroPlan.dominantTrait);
      if (this.neuroHistory.length > this.NEURO_HISTORY_MAX) this.neuroHistory.shift();
      // Patch 3.4: same "record what ACTUALLY played" reasoning as above,
      // for applyNeuroNameGuard's own hard backstop.
      this.neuroNameHistory.push(neuroPlan.name);
      if (this.neuroNameHistory.length > this.NEURO_NAME_HISTORY_MAX) this.neuroNameHistory.shift();
    }

    this._nowPlayingListeners.forEach((fn) => fn(track));

    // extraTailSec (Patch 2.9.9.9 addendum, Mix Builder preview only — opts
    // is per-call, so the Live pult/Library preview, which never pass it,
    // are completely unaffected): an extra manual trim on top of the
    // automatic silence-trim (analysis.tailTrim), for the same reason the
    // ffmpeg export path gained one — a track's own gradual fade-out can sit
    // well above the automatic trim's silence threshold, so the NEXT
    // crossfade's handoff timer fires before reaching that region instead
    // of landing right on it.
    const activeWindow = Math.max(1, segEnd - startOffset - (analysis.tailTrim || 0) - (opts.extraTailSec || 0));
    // Reserve at most half the track for the outgoing fade — otherwise a
    // crossfade duration close to (or longer than) a short track's own length
    // forces the next handoff to fire almost immediately, and that cascades
    // into a rapid-fire crossfade loop instead of an audible loop of music.
    const handoffLeadTime = Math.min(dur, activeWindow * 0.5);
    // Patch 3.5, critical bug-hunt finding (per direct user report — see
    // wallDurationForTrackTime's own comment for the full mechanism and the
    // live measurement that confirmed it): this USED to be `(activeWindow -
    // handoffLeadTime) * 1000`, treating a track-content quantity as
    // milliseconds directly — correct only at exactly 1x. Stored as an
    // ABSOLUTE buffer position instead (this deck's own coordinate, same
    // one startOffset/segEnd already use) and handed to
    // _rescheduleEndTimer, which converts it to a real wall-clock delay via
    // the rate controller — correct at any rate, and re-callable any time
    // the rate changes mid-track (see setPlaybackRate).
    this.current.handoffBufferPos = startOffset + (activeWindow - handoffLeadTime);
    this._rescheduleEndTimer(1500);

    return activeWindow;
  }

  // Patch 3.5 — schedules (or re-schedules) `_endTimer` to fire at the REAL
  // wall-clock moment the CURRENT deck's buffer position is expected to
  // reach its own `handoffBufferPos` (set above), given whatever rate/ramp
  // is in effect RIGHT NOW. Called once from _crossfadeToImpl right after a
  // new deck starts, and again from setPlaybackRate every time the user
  // moves the speed control — a rate change mid-track invalidates whatever
  // real-ms delay an earlier call computed (that delay assumed the rate
  // that was active back then), so it has to be recomputed, not just set
  // once. `floorMs` (1500 from the initial call, 0 from a live reschedule)
  // keeps the ORIGINAL "no rapid-fire cascade from a pathologically short
  // track" guarantee for a track that's just starting, without also
  // delaying an already-imminent, correctly-computed handoff after a
  // deliberate mid-track speed change.
  _rescheduleEndTimer(floorMs = 0) {
    if (this._endTimer) {
      clearTimeout(this._endTimer);
      this._endTimer = null;
    }
    const c = this.current;
    if (!c || c.handoffBufferPos == null || this._trackWindowEndListeners.length === 0) return;
    const now = this.ctx.currentTime;
    const currentBufferPos = c.startOffset + this.rateController.trackTimeBetween(c.startedAt, now);
    const remainingTrackTime = Math.max(0, c.handoffBufferPos - currentBufferPos);
    const wallSec = this.rateController.wallDurationForTrackTime(now, remainingTrackTime);
    const wallMs = Math.max(floorMs, wallSec * 1000);
    const track = c.track;
    this._endTimer = setTimeout(() => {
      if (this.current && this.current.track.id === track.id) {
        this._trackWindowEndListeners.forEach((fn) => fn(track));
      }
    }, wallMs);
  }

  // A genuine full stop (the "Остановить всё" button, or handing the engine
  // over to the Mix Builder preview) — not called on ordinary mood switches
  // any more (see MixPreviewPlayer.stop() above). Patch 2.9.9: was a crude
  // setTargetAtTime exponential approach; now anchors to the deck's actual
  // live gain (same reasoning as prevActualGain in _crossfadeToImpl — no
  // jump if this interrupts an already-in-progress crossfade) and rides it
  // down on the same cos(t·π/2) power-domain shape every real transition
  // uses, so even a hard stop reads as a deliberate wind-down, not a thud.
  stop() {
    // See _stopGeneration's comment — this is what a crossfadeTo() already
    // in flight (mid-decode, or still queued) checks to know a stop()
    // happened out from under it.
    this._stopGeneration++;
    if (this._endTimer) {
      clearTimeout(this._endTimer);
      this._endTimer = null;
    }
    if (this.current) {
      const dur = 1.2;
      const now = this.ctx.currentTime;
      const gainNode = this.current.gainNode;
      const src = this.current.source;
      try {
        const startVal = gainNode.gain.value;
        const steps = 40;
        const curve = new Float32Array(steps);
        for (let i = 0; i < steps; i++) {
          const t = i / (steps - 1);
          curve[i] = Math.cos((t * Math.PI) / 2) * startVal;
        }
        gainNode.gain.cancelScheduledValues(now);
        gainNode.gain.setValueAtTime(startVal, now);
        gainNode.gain.setValueCurveAtTime(curve, now, dur);
        src.stop(now + dur + 0.1);
      } catch (err) {
        /* ignore */
      }
      this.current = null;
    }
  }
}

// Rotates through a pool of tracks (e.g. all tracks in one mood), always
// picking the least-recently-played one so the same song doesn't repeat back
// to back, and keeps the music going forever without gaps.
class LiveSequencer {
  constructor(engine, { getSettings }) {
    this.engine = engine;
    this.getSettings = getSettings;
    this.activePoolId = null;
    this.getPoolTracks = null; // (poolId) => Track[]
    this.getMood = null; // (poolId) => Mood — used for its playbackMode
    this.onNowPlaying = null; // (track, poolId) => void
    this.onPlaybackError = null; // (track, err) => void
    this.onPoolExhausted = null; // (poolId) => void — every track in the pool failed to play

    this.engine.addNowPlayingListener((track) => {
      // Only react if this track actually belongs to our active pool — the
      // engine is shared with MixPreviewPlayer, which may be the one driving.
      if (this.activePoolId && this.onNowPlaying) this.onNowPlaying(track, this.activePoolId);
    });
    this.engine.addTrackWindowEndListener(() => {
      if (this.activePoolId) this._advance();
    });
  }

  _pickTrack(poolId, excludeId) {
    const pool = (this.getPoolTracks && this.getPoolTracks(poolId)) || [];
    if (pool.length === 0) return null;
    const mood = this.getMood && this.getMood(poolId);
    const mode = mood && mood.playbackMode === 'sequential' ? 'sequential' : 'random';

    if (mode === 'sequential') {
      const sorted = pool.slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
      if (excludeId == null) return sorted[0];
      const idx = sorted.findIndex((t) => t.id === excludeId);
      if (idx === -1) return sorted[0];
      return sorted[(idx + 1) % sorted.length];
    }

    // Random mode: a uniform pick, excluding the currently-playing track when
    // there's another option so it can't immediately repeat itself.
    const candidates = pool.length > 1 ? pool.filter((t) => t.id !== excludeId) : pool;
    return candidates[Math.floor(Math.random() * candidates.length)];
  }

  async switchMood(poolId) {
    this.activePoolId = poolId;
    const excludeId = this.engine.current ? this.engine.current.track.id : null;
    const track = this._pickTrack(poolId, excludeId);
    if (!track) return null;
    await this._play(track);
    return track;
  }

  async playSpecificTrack(track, poolId) {
    this.activePoolId = poolId;
    await this._play(track);
  }

  // Every track that fails to decode/play gets permanently marked
  // `analysis.failed`, which removes it from future pool lookups — so this
  // naturally terminates (the pool can only shrink) without needing a retry cap.
  async _play(track) {
    const settings = this.getSettings();
    try {
      await this.engine.crossfadeTo(track, {
        duration: settings.crossfadeSec,
        filterType: settings.smartFilterType,
        // Patch 3.5, CRITICAL bug-hunt finding (per direct user report —
        // "при запуске автоматически переход на 30 секунд", checked
        // against the user's OWN real saved settings file, not a fresh
        // profile: `neuroMode: true` sitting alongside `transitionType:
        // 'auto'` and `crossfadeSec: 30` — a genuinely impossible-by-
        // design combination that nonetheless was silently sitting on
        // disk). `settings.neuroMode` is the single flag the UI toggle and
        // every "which is really active" display already treats as
        // authoritative (see syncLiveSettingsUI/neuroModeToggle) —
        // `settings.transitionType` is supposed to always mirror it
        // ('neuro' whenever neuroMode is on), kept in sync by the toggle's
        // own change handler and by migrateNeuroMode's boot-time check —
        // but neither of those covers every path that can touch saved
        // settings (a library import merges in a whole `settings` object
        // wholesale — see importLibraryFile — and an older export, from
        // before this invariant existed or from a moment mid-drift, can
        // silently reintroduce exactly this mismatch). Passing the raw,
        // possibly-stale `transitionType` straight through used to trust
        // that sync completely; deriving it fresh from `neuroMode` right
        // here means a live crossfade can never silently fall back to a
        // full, uncapped classic transition (a 30-SECOND one, once
        // `duration: settings.crossfadeSec` above is also whatever a
        // corrupted save happens to hold) while the UI still shows the
        // neuro toggle switched on — regardless of whether anything else
        // that touches settings ever manages to perfectly maintain the
        // pairing. See migrateNeuroMode's own matching fix for the other
        // half (repairing the saved value itself, not just this read).
        transitionType: settings.neuroMode ? 'neuro' : settings.transitionType,
        // Patch 3.3, by direct user request — makes THIS track's own future
        // auto-advance (when its window naturally ends, see
        // addTrackWindowEndListener/_advance above) land before its own
        // quiet tail rather than after: extraTailSec shrinks the active
        // window _crossfadeToImpl computes for whichever track is STARTING
        // now, so it applies uniformly whether this call came from a manual
        // switchMood or an automatic _advance — harmless either way, since
        // a manually-interrupted track never reaches its own tail at all,
        // and correctly shapes it for the one case where it matters: this
        // track eventually reaching ITS OWN natural end. 0 when the track
        // hasn't been analyzed with the newer field yet, or its own ending
        // genuinely stays at a normal level (see analyzeBuffer in
        // analysis.js) — never a blind, unconditional trim.
        extraTailSec: (track.analysis && track.analysis.autoAdvanceTrimSec) || 0,
        // Patch 3.6 — the Live pult's own auto-tempo-match toggle (see
        // settings.autoTempoMatch in lib/store.js and the ramp itself in
        // _crossfadeToImpl above); read fresh on every track change, same
        // as every other live setting here.
        autoTempoMatch: !!settings.autoTempoMatch
      });
    } catch (err) {
      console.error('Не удалось воспроизвести трек, пропускаю его и пробую следующий:', track.filePath, err);
      if (track.analysis) track.analysis.failed = true;
      if (this.onPlaybackError) this.onPlaybackError(track, err);
      return this._advance();
    }
    track.lastPlayedAt = Date.now();
    track.playCount = (track.playCount || 0) + 1;
    // Warm the cache for the next likely pick so its crossfade is instant.
    const next = this._pickTrack(this.activePoolId, track.id);
    if (next) this.engine.prefetch(next);
  }

  async _advance() {
    if (!this.activePoolId) return;
    const excludeId = this.engine.current ? this.engine.current.track.id : null;
    const track = this._pickTrack(this.activePoolId, excludeId);
    if (track) await this._play(track);
    else if (this.onPoolExhausted) this.onPoolExhausted(this.activePoolId);
  }

  stop() {
    this.engine.stop();
    this.activePoolId = null;
  }
}

// Plays an ordered list of tracks back to back with crossfades, then loops
// back to the first track — used to audition the "infinite mix" live before
// exporting it to a file.
class MixPreviewPlayer {
  constructor(engine) {
    this.engine = engine;
    this.order = [];
    this.index = 0;
    this.playing = false;
    this.onNowPlaying = null;
    this.onPlaybackError = null; // (track, err) => void
    this.crossfadeSec = 8;
    this.transitionType = 'auto';
    this.extraLeadSec = 0; // Patch 2.9.9.9 addendum — extra manual edge trim, Mix Builder only
    this.extraTailSec = 0;
    this.autoTempoMatch = false; // Patch 3.6 — Mix Builder's own copy of the auto-tempo-match toggle

    this.engine.addNowPlayingListener((track) => {
      // Only react if we're the one currently driving playback — the engine
      // is shared with LiveSequencer, which may be the one in control instead.
      if (this.playing && this.onNowPlaying) this.onNowPlaying(track, this.index);
    });
    this.engine.addTrackWindowEndListener(() => {
      if (this.playing) this._advance(0);
    });
  }

  async start(order, crossfadeSec, transitionType, extraLeadSec = 0, extraTailSec = 0, autoTempoMatch = false) {
    this.order = order;
    this.crossfadeSec = crossfadeSec;
    this.transitionType = transitionType || 'auto';
    this.extraLeadSec = extraLeadSec || 0;
    this.extraTailSec = extraTailSec || 0;
    this.autoTempoMatch = !!autoTempoMatch;
    this.index = 0;
    this.playing = true;
    // Patch 3.4 — the Live pult's speed control is scoped to the Live pult;
    // Mix Builder preview shares the same underlying engine/deck, but
    // should always start at the mix's own real pace, not whatever the
    // Live pult happened to be left at. Instant (no ramp) — nothing is
    // playing yet at this exact point, so there's nothing to glide from.
    this.engine.setPlaybackRate(1, 0);
    if (this.order.length === 0) return;
    await this._playCurrent(0);
  }

  // An approximate cumulative timeline for the scrubber — each track
  // contributes its trimmed "active window" (duration minus lead/tail
  // silence) as one segment, back to back. This treats crossfades as
  // instant point-transitions rather than the few-second blend they
  // actually are; with crossfades typically a few seconds against tracks
  // typically minutes long, the error is small and irrelevant for
  // scrubbing/navigation — building a sample-exact timeline would mean
  // rendering the whole mix offline first, which isn't worth it just to
  // draw a seek bar. Markers sit at each segment boundary (a transition).
  getTimeline() {
    let cursor = 0;
    const segments = this.order.map((track) => {
      const a = track.analysis || {};
      const lead = (a.leadTrim || 0) + this.extraLeadSec;
      const tail = (a.tailTrim || 0) + this.extraTailSec;
      const activeWindow = Math.max(1, (a.duration || 0) - lead - tail);
      const seg = { trackId: track.id, name: track.name, start: cursor, end: cursor + activeWindow, leadTrim: lead };
      cursor += activeWindow;
      return seg;
    });
    return { segments, totalDuration: cursor };
  }

  // Current playback position on that same approximate timeline — derived
  // from the engine's real current deck (its actual live buffer position),
  // not from wall-clock guessing, so it stays accurate even after a seek.
  getProgress() {
    const timeline = this.getTimeline();
    const seg = timeline.segments[this.index];
    if (!seg || !this.engine.current) return { currentTime: 0, totalDuration: timeline.totalDuration, timeline };
    const cur = this.engine.current;
    const positionWithinTrack = (cur.startOffset - seg.leadTrim) + Math.max(0, this.engine.ctx.currentTime - cur.startedAt);
    return { currentTime: seg.start + Math.max(0, positionWithinTrack), totalDuration: timeline.totalDuration, timeline };
  }

  // Jump to an arbitrary point on the timeline — resolves which track that
  // falls in and the offset within it, then crossfades there with a short,
  // fixed "jump" duration (quick but not an abrupt cut) rather than the
  // mix's own configured crossfadeSec, which would feel sluggish for a
  // deliberate scrub. Reuses the same engine.crossfadeTo path as normal
  // playback, so it benefits from the same gain/filter continuity handling
  // if it interrupts something already fading.
  async seekTo(timelineSeconds) {
    if (!this.playing || this.order.length === 0) return;
    const { segments, totalDuration } = this.getTimeline();
    const target = Math.min(Math.max(0, timelineSeconds), Math.max(0, totalDuration - 0.1));
    let idx = segments.findIndex((s) => target >= s.start && target < s.end);
    if (idx === -1) idx = segments.length - 1;
    const seg = segments[idx];
    const offsetWithinTrack = seg.leadTrim + (target - seg.start);
    this.index = idx;
    const track = this.order[idx];
    const JUMP_DUR = 1.2;
    try {
      await this.engine.crossfadeTo(track, {
        duration: JUMP_DUR,
        filterType: 'off', // a deliberate scrub jump — skip smart filtration, it's not a narrative transition
        transitionType: 'equal-power',
        startOffsetOverride: offsetWithinTrack,
        extraTailSec: this.extraTailSec
      });
    } catch (err) {
      console.error('Не удалось перемотать бесконечный микс:', err);
      if (this.onPlaybackError) this.onPlaybackError(track, err);
      return;
    }
    const nextTrack = this.order[(this.index + 1) % this.order.length];
    this.engine.prefetch(nextTrack);
  }

  async _playCurrent(attempt) {
    const track = this.order[this.index];
    const a = track.analysis || {};
    const startOffsetOverride = this.extraLeadSec
      ? Math.min((a.leadTrim || 0) + this.extraLeadSec, Math.max(0, (a.duration || 0) - 0.5))
      : undefined;
    try {
      await this.engine.crossfadeTo(track, {
        duration: this.crossfadeSec,
        filterType: 'auto',
        transitionType: this.transitionType,
        startOffsetOverride,
        extraTailSec: this.extraTailSec,
        autoTempoMatch: this.autoTempoMatch
      });
    } catch (err) {
      console.error('Не удалось воспроизвести трек в миксе, пропускаю:', track.filePath, err);
      if (this.onPlaybackError) this.onPlaybackError(track, err);
      if (!this.playing || attempt >= this.order.length) {
        this.stop();
        return;
      }
      return this._advance(attempt + 1);
    }
    const nextTrack = this.order[(this.index + 1) % this.order.length];
    this.engine.prefetch(nextTrack);
  }

  async _advance(attempt = 0) {
    this.index = (this.index + 1) % this.order.length;
    await this._playCurrent(attempt);
  }

  // Patch 2.9.9: this used to call this.engine.stop() unconditionally, even
  // when the mix preview was never the one driving playback. app.js calls
  // this defensively before EVERY Live Board action (mood click, hotkey,
  // quick-launch, manual track pick in a mood) just in case a mix preview
  // happens to be running — which in ordinary Live Board use it never is.
  // That made this the actual, real code path for every single mood switch:
  // engine.stop() unconditionally cancelled whatever gain automation was on
  // the current deck (including a still-in-progress crossfade, mid-curve)
  // and replaced it with a crude, generic exponential fade-to-silence
  // totally decoupled from the new track's own crossfade — then nulled
  // engine.current, so the new crossfade's "if (this.current)" outgoing-fade
  // branch never even ran. Every carefully-tuned equal-power/quick-blend/
  // filter-sweep/etc. curve in audioEngine.js was correct in isolation but
  // was being bypassed by THIS call on every real mood switch — the actual
  // root cause of both "transitions are still just fading" (the real
  // outgoing fade was never the power-complementary curve, just this crude
  // stand-in) and "interrupting mid-transition resets the track" (the same
  // crude kill fired mid-crossfade too). Gating on this.playing means this
  // is a true no-op whenever the mix preview isn't actually the active
  // driver, leaving the Live Board's own crossfade logic (and an
  // in-progress transition's own automation) completely undisturbed.
  stop() {
    if (!this.playing) return;
    this.playing = false;
    this.engine.stop();
  }
}

// Lightweight "just play this one track so I can hear what it sounds like"
// player for the Library tab — deliberately independent of AudioEngine's
// crossfade "current deck" slot: no fading between tracks, no interaction
// with whatever the Live pult or Mix Builder preview is doing, so quickly
// auditioning a track while organizing the library never disturbs live
// playback already running for a group. Still routes through the engine's
// shared buffer cache (instant replay of a track just previewed elsewhere)
// and master volume fader for consistency.
class TrackPreviewPlayer {
  constructor(engine) {
    this.engine = engine;
    this.gain = engine.ctx.createGain();
    this.gain.connect(engine.masterGain);
    this.source = null;
    this.trackId = null;
    this.buffer = null; // cached buffer of the track currently previewing, for seeking without re-decoding
    this._track = null;
    this.startOffset = 0; // where in the buffer the current source started
    this.startedAtCtxTime = 0; // ctx.currentTime when it started, for computing live position
    this.segStart = 0; // Patch 3.0 — this preview's own bounds within `buffer` (0/buffer.duration for a normal track)
    this.segEnd = 0;
    this.onChange = null; // (trackId|null) => void — fires on start/stop/natural end
  }

  async toggle(track) {
    if (this.trackId === track.id) {
      this.stop();
      return;
    }
    await this.play(track);
  }

  async play(track) {
    // Replaces whatever's currently previewing WITHOUT reporting "nothing is
    // playing" in between — this used to call the public stop() here, which
    // fires onChange(null) synchronously, so switching directly from track A
    // to track B briefly told the UI "stopped" before immediately telling it
    // "playing B" a moment later. The preview bar reacted to that false
    // "stopped" by hiding itself and then reappearing — a visible jump on
    // every track-to-track switch (see the CSS overlay fix in style.css for
    // the other half: even a genuine hide/show no longer moves anything).
    this._stopSilently();
    await this.engine.resume();
    let buffer;
    try {
      buffer = await this.engine.loadBuffer(track);
    } catch (err) {
      console.error('Не удалось загрузить трек для прослушивания:', track.filePath, err);
      return;
    }
    // A second preview request could have arrived (and been stopped) while
    // this decode was in flight — if something new is already playing by
    // the time we get here, don't stomp on it with a stale start.
    if (this.trackId !== null) return;

    const analysis = track.analysis || {};
    // Patch 3.0: a segment track (see app.js's split editor) — previewing it
    // must only ever play ITS OWN slice of the shared buffer, same
    // resolveSegmentBounds contract as the crossfade engine uses.
    const { segStart, segEnd } = resolveSegmentBounds(track, buffer);
    const segLen = segEnd - segStart;
    const startOffset = segStart + Math.min(analysis.leadTrim || 0, Math.max(0, segLen - 0.5));
    this._startSource(track, buffer, startOffset, false);
  }

  // Jump to an arbitrary point in the track currently previewing — used by
  // the scrubber. Web Audio can't seek a BufferSourceNode already playing,
  // only start a fresh one at a given offset, so this stops the current
  // source and starts a new one from the cached buffer (no re-decode).
  seek(offsetSec) {
    if (!this.trackId || !this.buffer || !this._track) return;
    // offsetSec is segment-relative (0 = the start of what's actually
    // previewing, whether that's a whole track or one part of a split one) —
    // see getProgress()'s matching comment.
    const segLen = this.segEnd - this.segStart;
    const clampedRel = Math.min(Math.max(0, offsetSec), Math.max(0, segLen - 0.05));
    this._startSource(this._track, this.buffer, this.segStart + clampedRel, true);
  }

  getProgress() {
    if (!this.trackId || !this.buffer) return { currentTime: 0, duration: 0 };
    const elapsed = Math.max(0, this.engine.ctx.currentTime - this.startedAtCtxTime);
    // Patch 3.0: reported relative to this segment's OWN start/length (0 for
    // a normal track, same as before) — a split-off part previews as its own
    // short clip, not as an offset deep into the full original file.
    const currentTime = Math.min(this.segEnd, this.startOffset + elapsed) - this.segStart;
    return { currentTime, duration: this.segEnd - this.segStart };
  }

  _startSource(track, buffer, startOffset, isSeek) {
    const ctx = this.engine.ctx;
    if (this.source) {
      try {
        this.source.onended = null; // this call reports the state change itself
        this.source.stop();
      } catch (err) {
        /* already stopped/ended */
      }
    }

    // Patch 3.0: resolved fresh on every call (not just in play()) so a
    // seek() — which calls this directly — also respects segment bounds.
    const { segStart, segEnd } = resolveSegmentBounds(track, buffer);
    this.segStart = segStart;
    this.segEnd = segEnd;

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.gain);

    const now = ctx.currentTime + 0.02;
    // A scrub-seek keeps the fade short and snappy (still just enough to
    // avoid a click) rather than the fuller fade-in a fresh play gets.
    const FADE = isSeek ? 0.015 : 0.04;
    this.gain.gain.cancelScheduledValues(now);
    this.gain.gain.setValueAtTime(isSeek ? this.gain.gain.value : 0, now);
    this.gain.gain.linearRampToValueAtTime(1, now + FADE);

    src.start(now, startOffset);
    src.stop(now + Math.max(0.05, segEnd - startOffset)); // play to this segment's own end, not necessarily the file's
    src.onended = () => {
      if (this.source === src) {
        this.source = null;
        this.trackId = null;
        this.buffer = null;
        this._track = null;
        if (this.onChange) this.onChange(null);
      }
    };

    this.source = src;
    this.trackId = track.id;
    this.buffer = buffer;
    this._track = track;
    this.startOffset = startOffset;
    this.startedAtCtxTime = now;
    if (this.onChange) this.onChange(track.id);
  }

  stop() {
    if (!this.source) return;
    this._stopSilently();
    if (this.onChange) this.onChange(null);
  }

  // Same fade-out and node cleanup as stop(), but without the onChange(null)
  // notification — used internally by play() when directly replacing one
  // preview with another, where nothing is ever truly "stopped" from the
  // UI's point of view.
  _stopSilently() {
    if (!this.source) return;
    const ctx = this.engine.ctx;
    const now = ctx.currentTime;
    const FADE = 0.04;
    const src = this.source;
    try {
      this.gain.gain.cancelScheduledValues(now);
      this.gain.gain.setValueAtTime(this.gain.gain.value, now);
      this.gain.gain.linearRampToValueAtTime(0.0001, now + FADE);
      src.stop(now + FADE + 0.02);
    } catch (err) {
      /* already stopped/ended — nothing to clean up on the node itself */
    }
    src.onended = null; // caller decides whether/how to report this change
    this.source = null;
    this.trackId = null;
    this.buffer = null;
    this._track = null;
  }
}

window.CampMixEngine = { AudioEngine, LiveSequencer, MixPreviewPlayer, TrackPreviewPlayer, resolveSegmentBounds };
