const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const DEFAULTS = {
  tracks: [],
  // Patch 2.9.9.9 addendum: recolored from the earlier flat/"material
  // design" palette (#4c8bf5, #37b48f, #e0543a, #8a5cf6, #f2b134) to real
  // saturated neon tones — the mood cards are the largest, most prominent
  // colored surface on the main "Живой пульт" screen, and the old palette
  // read as a generic dashboard rather than matching the cyan/magenta
  // neon-cyberpunk identity used everywhere else in the app (scanlines,
  // glitch text, HUD corner brackets).
  moods: [
    { id: 'calm', name: 'Спокойно', color: '#0080ff', hotkey: '1', playbackMode: 'random' },
    { id: 'explore', name: 'Исследование', color: '#00c98d', hotkey: '2', playbackMode: 'random' },
    { id: 'battle', name: 'Экшен/бой', color: '#ff2d4a', hotkey: '3', playbackMode: 'random' },
    { id: 'mystery', name: 'Тайна', color: '#9d3bff', hotkey: '4', playbackMode: 'random' },
    { id: 'victory', name: 'Победа', color: '#ff8c00', hotkey: '5', playbackMode: 'random' }
  ],
  settings: {
    crossfadeSec: 6,
    smartFilterType: 'auto',
    // Patch 3.3, bug-hunt finding (per direct user feedback — "внизу вечно
    // написано эхо затухание", "вообще нет смены переходов"): this was
    // 'auto'/neuroMode:false — a genuinely fresh profile (no saved
    // settings.json yet; every patch has its own separate userData dir, so
    // THIS patch's very first launch always starts here — see the merge in
    // readAll below, which only ever falls back to these two fields when a
    // saved file has neither, never overriding an explicit prior choice)
    // used to silently default to the classic 'auto' transition system.
    // That system has its own dormant miscalibration for real mastered
    // music (see SMOOTH_THRESHOLD in renderer/audioEngine.js) that picked
    // 'echo-fade' for ~88% of real same-mood pairs — so a first-time user's
    // very first impression was exactly that bug, not the actual flagship
    // neuro experience this whole feature area has been built around.
    transitionType: 'neuro',
    outputDeviceId: 'default',
    // Patch 3.1 — neuro mode is a full switch, independent of transitionType
    // (which it temporarily overrides to 'neuro' while on): see
    // migrateNeuroMode in renderer/app.js for how a Patch-3.0-era save
    // (transitionType literally 'neuro', no mode flag) is promoted to this.
    neuroMode: true,
    lastManualTransitionType: 'auto',
    // Patch 3.6, by direct user request — automatic live tempo-matching
    // during transitions (see the tempo-match ramp in _crossfadeToImpl,
    // renderer/audioEngine.js): off by default, deliberately — unlike
    // neuroMode above, this changes the actual audible pitch/tempo of the
    // OUTGOING track on every transition based on an estimated (not
    // guaranteed-accurate) tempo reading, so it's an opt-in the user
    // discovers via the toggle next to the speed control rather than a
    // silent behavior change for anyone already used to how transitions
    // sound.
    autoTempoMatch: false
  },
  // 5-band global output EQ, dB per band (60/250/1000/4000/12000 Hz) —
  // affects everything that plays, not tied to any one tab.
  eq: [0, 0, 0, 0, 0],
  mixBuilder: {
    trackIds: [],
    crossfadeSec: 8,
    targetMinutes: 60,
    format: 'mp3',
    bitrate: 192,
    // Patch 3.3: same fresh-profile default fix as settings.transitionType
    // above, for the same reason — the offline export path resolves
    // through the very same 'auto'/SMOOTH_THRESHOLD logic.
    transitionType: 'neuro',
    // Patch 2.9.9.9 addendum — extra manual edge trim, on top of the
    // automatic silence-trim, to skip past a track's own fade-in/fade-out
    // before any crossfade touches it. See buildCrossfadeChain in
    // lib/ffmpegRender.js for why the automatic trim alone isn't enough.
    trimStartSec: 0,
    trimEndSec: 0,
    // Patch 3.1 — same independent mode flag as settings.neuroMode above,
    // scoped to the Mix Builder / offline export.
    neuroMode: true,
    lastManualTransitionType: 'auto',
    // Patch 3.6 — same independent opt-in as settings.autoTempoMatch above,
    // scoped to the Mix Builder / offline export (see the stepped-ramp
    // implementation in lib/ffmpegRender.js).
    autoTempoMatch: false
  },
  librarySort: { key: 'addedAt', dir: 'desc' }
};

// Patch 2.6 and earlier saved a boolean `settings.smartMode` (a single
// on/off toggle). Patch 2.7 replaced it with `settings.smartFilterType` (one
// of 6 named types, "auto", or "off") — a library saved before 2.7 has the
// old boolean and none of the new field, so translate it once on load
// instead of silently discarding the user's previous on/off preference.
function migrateSmartMode(settingsObj, rawParsedSettings) {
  if (!rawParsedSettings) return;
  if (rawParsedSettings.smartFilterType !== undefined) return; // already on the new field
  if (typeof rawParsedSettings.smartMode === 'boolean') {
    settingsObj.smartFilterType = rawParsedSettings.smartMode ? 'auto' : 'off';
  }
  delete settingsObj.smartMode;
}

// Patch 2.9.9.9 addendum: a saved library from before this patch still has
// the five default moods in their OLD flat colors (a straight DEFAULTS
// change alone would only ever apply to a brand-new, never-before-saved
// library — every real user's existing save is already past that point on
// load). Only touches a default mood whose color is STILL exactly the old
// default — a mood the user has already recolored by hand is left alone,
// same "don't clobber a real choice" reasoning as migrateSmartMode above.
const OLD_DEFAULT_MOOD_COLORS = {
  calm: '#4c8bf5',
  explore: '#37b48f',
  battle: '#e0543a',
  mystery: '#8a5cf6',
  victory: '#f2b134'
};
function migrateDefaultMoodColors(moods) {
  const newByOldId = new Map(DEFAULTS.moods.map((m) => [m.id, m.color]));
  moods.forEach((m) => {
    const oldColor = OLD_DEFAULT_MOOD_COLORS[m.id];
    const newColor = newByOldId.get(m.id);
    if (oldColor && newColor && (m.color || '').toLowerCase() === oldColor.toLowerCase()) {
      m.color = newColor;
    }
  });
}

class Store {
  constructor() {
    const dir = app.getPath('userData');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    this.filePath = path.join(dir, 'campmix-library.json');
    this.data = this._load();
  }

  _load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf-8');
        const parsed = JSON.parse(raw);
        const merged = { ...DEFAULTS, ...parsed };
        // Shallow top-level spread would drop new nested keys (e.g. transitionType)
        // from an older save file, so merge the known nested objects explicitly.
        merged.settings = { ...DEFAULTS.settings, ...(parsed.settings || {}) };
        migrateSmartMode(merged.settings, parsed.settings);
        merged.mixBuilder = { ...DEFAULTS.mixBuilder, ...(parsed.mixBuilder || {}) };
        merged.librarySort = { ...DEFAULTS.librarySort, ...(parsed.librarySort || {}) };
        merged.moods = (parsed.moods || DEFAULTS.moods).map((m) => ({ playbackMode: 'random', ...m }));
        migrateDefaultMoodColors(merged.moods);
        return merged;
      }
    } catch (err) {
      console.error('Не удалось прочитать библиотеку, использую значения по умолчанию:', err);
    }
    return JSON.parse(JSON.stringify(DEFAULTS));
  }

  _save() {
    try {
      fs.writeFileSync(this.filePath, JSON.stringify(this.data, null, 2), 'utf-8');
    } catch (err) {
      console.error('Не удалось сохранить библиотеку:', err);
    }
  }

  getAll() {
    return this.data;
  }

  setAll(next) {
    // Same nested-merge shape as _load(): a shallow spread would silently
    // drop any nested key the caller's object doesn't happen to carry.
    const mergedSettings = { ...DEFAULTS.settings, ...(next.settings || {}) };
    migrateSmartMode(mergedSettings, next.settings);
    this.data = {
      ...DEFAULTS,
      ...next,
      settings: mergedSettings,
      mixBuilder: { ...DEFAULTS.mixBuilder, ...(next.mixBuilder || {}) },
      librarySort: { ...DEFAULTS.librarySort, ...(next.librarySort || {}) }
    };
    this._save();
  }
}

module.exports = Store;
