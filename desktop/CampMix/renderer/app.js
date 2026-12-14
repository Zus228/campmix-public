(() => {
  'use strict';

  // Patch 2.9.9.9 addendum: real saturated neon tones (matches the new
  // default mood palette in lib/store.js) instead of the earlier flat/
  // "material design" colors — a new custom mood should read as part of
  // the same neon-cyberpunk identity as everything else, not a generic
  // dashboard swatch.
  const MOOD_COLORS = ['#0080ff', '#00c98d', '#ff2d4a', '#9d3bff', '#ff8c00', '#00d9e0', '#ff2bd6', '#7cd41a'];
  const TRANSITION_LABELS = {
    auto: 'Авто (сам подбирает под ситуацию)',
    'equal-power': 'Равномерная громкость',
    linear: 'Линейный',
    's-curve': 'S-кривая',
    duck: 'Приглушение и подмена',
    'filter-sweep': 'Фильтр-свип',
    'bass-swap': 'Басовая подмена',
    'scene-cut': 'Смена сцены',
    impact: 'Импульс',
    'echo-fade': 'Эхо-затухание',
    'quick-blend': 'Быстрое слияние',
    'long-blend': 'Долгое слияние',
    'smart-blend': 'Умное слияние (адаптивное)',
    neuro: '🧠 Нейропереход (анализ всех метрик мгновенно)'
  };
  const FILTER_LABELS = {
    auto: 'Авто (сам подбирает под ситуацию)',
    off: 'Выключено',
    'treble-rolloff': 'Верхи уходящего',
    'meeting-sweep': 'Встречный свип',
    'bass-handoff': 'Басовая развязка',
    'tonal-balance': 'Тональный баланс',
    'stereo-narrow': 'Стерео-сужение',
    'presence-dip': 'Присутствие'
  };

  let state = {
    tracks: [],
    moods: [],
    settings: { crossfadeSec: 6, smartFilterType: 'auto', transitionType: 'auto' },
    mixBuilder: {},
    librarySort: { key: 'addedAt', dir: 'desc' }
  };

  const engine = new window.CampMixEngine.AudioEngine();
  const liveSeq = new window.CampMixEngine.LiveSequencer(engine, { getSettings: () => state.settings });
  const mixPreview = new window.CampMixEngine.MixPreviewPlayer(engine);
  const trackPreview = new window.CampMixEngine.TrackPreviewPlayer(engine);
  trackPreview.onChange = () => {
    renderTrackTable();
    renderMixPicker();
    updatePreviewBarVisibility();
  };

  // Transient, non-persisted UI state.
  const selectedTrackIds = new Set(); // bulk-selection in the library table
  let libraryMoodFilter = 'all';
  let libraryQuery = '';

  let saveTimer = null;
  function persist() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => window.campmix.setAll(state), 350);
  }

  function trackById(id) {
    return state.tracks.find((t) => t.id === id);
  }
  function moodById(id) {
    return state.moods.find((m) => m.id === id);
  }
  function tracksInMood(moodId) {
    return state.tracks.filter((t) => t.moodId === moodId && t.analysis && !t.analysis.failed);
  }
  function nextOrderForMood(moodId) {
    const inMood = state.tracks.filter((t) => t.moodId === moodId);
    if (inMood.length === 0) return 0;
    return Math.max(...inMood.map((t) => (typeof t.order === 'number' ? t.order : 0))) + 1;
  }

  // Patch 3.1: promotes the OLD "'neuro' as one dropdown entry" save shape
  // (from Patch 3.0 — a settings/mixBuilder object with transitionType
  // literally set to 'neuro') to the new mode-flag shape, the same
  // "translate the old shape once on load, never silently discard a real
  // prior choice" reasoning migrateSmartMode/migrateDefaultMoodColors in
  // lib/store.js already use. `settingsLike` is either state.settings or
  // state.mixBuilder — both grew their own independent neuroMode flag.
  function migrateNeuroMode(settingsLike) {
    if (settingsLike.neuroMode === undefined) {
      // Patch 3.3, bug-hunt finding (per direct user feedback — "внизу
      // вечно написано эхо затухание", "вообще нет смены переходов"): a
      // genuinely fresh profile (no saved settings yet — every patch has
      // its own separate userData dir, so THIS patch's very first launch
      // always starts here) used to default neuro mode OFF, silently
      // falling back to the classic 'auto' transition system for every
      // transition. That system has its own dormant miscalibration for
      // real mastered music (see SMOOTH_THRESHOLD's own comment) that made
      // it pick 'echo-fade' almost every single time — so a first-time
      // user's very first impression was exactly the bug this patch also
      // fixes, not the actual flagship neuro experience this whole feature
      // area has been built around. Only engages this new default when
      // transitionType is ALSO still at its own untouched 'auto' default —
      // a real explicit prior pick (from genuinely old saved data predating
      // this flag) is still respected, never silently overridden.
      const isVirgin = settingsLike.transitionType === 'auto' || settingsLike.transitionType === undefined;
      settingsLike.neuroMode = isVirgin;
      if (isVirgin) settingsLike.transitionType = 'neuro';
    }
    if (settingsLike.lastManualTransitionType === undefined) {
      settingsLike.lastManualTransitionType = settingsLike.transitionType === 'neuro' ? 'auto' : settingsLike.transitionType;
    }
    if (settingsLike.transitionType === 'neuro' && !settingsLike.neuroMode) {
      settingsLike.neuroMode = true;
    }
    // Patch 3.5, CRITICAL bug-hunt finding (per direct user report — "при
    // запуске автоматически переход на 30 секунд"): the check above only
    // ever repaired ONE direction of this pairing. Found by reading the
    // user's own REAL saved settings file (not a fresh profile): it held
    // `neuroMode: true` together with `transitionType: 'auto'` and
    // `crossfadeSec: 30` — a combination the UI's own toggle handler can
    // never produce (it always sets both fields together), so this must
    // have drifted in from somewhere that writes `settings` wholesale
    // without going through that handler — the prime suspect is
    // importLibraryFile's `state.settings = {...state.settings,
    // ...manifest.settings}`, which happily overwrites both fields from
    // whatever an older or externally-edited export file happened to
    // hold. With neuroMode reading true, the UI showed the neuro toggle
    // switched on (and the manual crossfade slider correctly greyed out)
    // — but LiveSequencer._play now defends against trusting a possibly-
    // stale transitionType at the point of use (see its own comment), so
    // this repair is the OTHER half: fix the saved value itself, so a
    // library re-export made AFTER this boot carries the correct pairing
    // forward instead of re-exporting the same corruption.
    if (settingsLike.neuroMode && settingsLike.transitionType !== 'neuro') {
      settingsLike.transitionType = 'neuro';
    }
  }

  // ----------------------------------------------------------------
  // Boot
  // ----------------------------------------------------------------
  async function boot() {
    state = await window.campmix.getAll();
    if (!state.settings) state.settings = { crossfadeSec: 6, smartFilterType: 'auto', transitionType: 'auto' };
    if (state.settings.transitionType === undefined) state.settings.transitionType = 'auto';
    if (state.settings.smartFilterType === undefined) {
      // Boot-time fallback for the same pre-2.7 boolean migration store.js
      // already does — covers a renderer that booted from state handed to it
      // directly rather than freshly read from disk (defensive, cheap).
      state.settings.smartFilterType = state.settings.smartMode === false ? 'off' : 'auto';
    }
    delete state.settings.smartMode;
    if (!state.mixBuilder) {
      state.mixBuilder = { trackIds: [], crossfadeSec: 8, targetMinutes: 60, format: 'mp3', bitrate: 192, transitionType: 'auto' };
    }
    if (state.mixBuilder.transitionType === undefined) state.mixBuilder.transitionType = 'auto';
    migrateNeuroMode(state.settings);
    migrateNeuroMode(state.mixBuilder);
    // Patch 3.5 — migrateNeuroMode can REPAIR an inconsistent saved pairing
    // (see its own comment), but only ever did so in memory for this one
    // session; the corrupted values stayed on disk forever, silently
    // "healed" fresh every single boot instead of actually fixed. One
    // cheap, debounced write here means a repair actually sticks — a
    // later library export carries the corrected pairing forward instead
    // of re-exporting the same drift.
    persist();
    if (!state.librarySort) state.librarySort = { key: 'addedAt', dir: 'desc' };
    if (!Array.isArray(state.eq) || state.eq.length !== 5) state.eq = [0, 0, 0, 0, 0];
    state.moods.forEach((m) => {
      if (!m.playbackMode) m.playbackMode = 'random';
    });
    state.tracks.forEach((t) => {
      if (typeof t.order !== 'number') t.order = nextOrderForMood(t.moodId);
    });

    liveSeq.getPoolTracks = (moodId) => tracksInMood(moodId);
    liveSeq.getMood = (moodId) => moodById(moodId);
    liveSeq.onNowPlaying = (track, moodId) => updateNowPlaying(track, moodId);
    liveSeq.onPlaybackError = (track) => {
      flashHint(`Не удалось прочитать «${track.name}» — файл пропущен. Проверьте, что он не был перемещён или удалён.`);
      renderTrackTable();
    };
    liveSeq.onPoolExhausted = () => {
      flashHint('Все треки в этом настроении не читаются — проверьте файлы во вкладке «Библиотека».');
      // Patch 3.7 bug-hunt (per direct user report — "написано тишина... но
      // всё равно что-то играет"): every track in the pool failing in a row
      // (each one marked analysis.failed as _play's own retry loop churns
      // through them — see LiveSequencer._advance) reaches this handler
      // WITHOUT ever calling engine.stop() — _advance's own failure/retry
      // chain never touches this.current at all once it stops finding a
      // playable next track, it just stops recursing. The engine's last
      // successfully-started deck is left exactly as it was — still
      // genuinely playing, at whatever volume its own gain curve had
      // reached — while this UI showed silence, a real desync between what
      // the screen says and what's actually audible. liveSeq.stop() (a
      // clean, faded stop — see AudioEngine.stop()'s own 1.2s cosine
      // fade-out) makes the UI's claim true instead of just changing the
      // label to match a state that was never actually reached.
      liveSeq.stop();
      updateNowPlaying(null, null);
    };
    mixPreview.onNowPlaying = (track) => updateNowPlaying(track, null, true);
    mixPreview.onPlaybackError = (track) => {
      flashHint(`Не удалось прочитать «${track.name}» — пропускаю в предпрослушивании.`);
      renderTrackTable();
    };

    setupTabs();
    setupTopbar();
    setupLiveTab();
    setupSpeedControl();
    setupMixBuilderTab();
    setupLibraryTab();
    setupRenameModal();
    setupSegmentModal();
    setupEqTab();
    setupOutputDeviceUI();

    renderMoodEditor();
    renderTrackTable();
    renderMoodGrid();
    renderMixPicker();
    renderMixOrderList();
    syncMixSettingsUI();
    syncLiveSettingsUI();

    document.addEventListener('keydown', onGlobalKeydown);
    setupPreviewBar();
    setupMixPreviewScrubber();
    startUiPollLoop();

    // Analyze anything imported in a previous session that never finished.
    state.tracks.filter((t) => !t.analysis).forEach(enqueueAnalysis);

    // Patch 3.6, bug-hunt finding — the SAME "already-analyzed track
    // predates a newer analysis field" gap the import path already guards
    // against (see the matching checks in importLibraryFile) applies just
    // as much to a library that was simply sitting on disk from a previous
    // session and loaded straight in via getAll() above, never re-imported
    // through that path at all. Without this, auto-tempo-match would
    // silently do nothing for a real returning user's entire existing
    // library — every track's tempoBpm stays permanently undefined until
    // something happens to re-trigger its extended analysis. Same strict-
    // undefined check: a track whose opening genuinely has no reliable
    // beat (tempoBpm === null, a real computed answer) must not be re-
    // queued forever.
    state.tracks
      .filter((t) => t.analysis && !t.analysis.failed && t.analysis.intro && t.analysis.intro.tempoBpm === undefined)
      .forEach(enqueueExtendedAnalysisOnly);
  }

  // ----------------------------------------------------------------
  // Tabs
  // ----------------------------------------------------------------
  function setupTabs() {
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
        document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
        btn.classList.add('active');
        document.getElementById('tab-' + btn.dataset.tab).classList.add('active');
      });
    });
  }

  function setupTopbar() {
    const vol = document.getElementById('masterVolume');
    vol.addEventListener('input', () => engine.setMasterVolume(parseFloat(vol.value)));
    engine.setMasterVolume(parseFloat(vol.value));
  }

  // ----------------------------------------------------------------
  // Global output EQ — affects everything (Live pult, Mix Builder preview,
  // Library track preview all share the same engine.masterGain -> EQ chain
  // -> destination path), not tied to any one tab.
  // ----------------------------------------------------------------
  function updateEqBandGlow(i, v) {
    const band = document.getElementById(`eqSlider${i}`).closest('.eq-band');
    band.classList.toggle('boosted', v > 0.05);
    band.classList.toggle('cut', v < -0.05);
  }

  // Patch 2.9.9: presets give counselors who aren't audio engineers a
  // sensible starting point instead of five unlabeled sliders — each tuned
  // for a real camp scenario, not generic marketing names. Values are gains
  // in dB for [60Hz, 250Hz, 1kHz, 4kHz, 12kHz], same order as the sliders.
  const EQ_PRESETS = [
    { name: 'Плоско', values: [0, 0, 0, 0, 0] },
    { name: 'Больше баса', values: [7, 3.5, -1, -1, 0] },
    { name: 'Открытая площадка', values: [5, -2, -1, 2, 6] },
    { name: 'Драйв', values: [4, 1, -1.5, 3, 4] },
    { name: 'Тихий вечер', values: [-2, 0, -1, -3, -5] }
  ];
  const EQ_BAND_FREQS = [60, 250, 1000, 4000, 12000];

  function renderEqPresets() {
    const wrap = document.getElementById('eqPresets');
    wrap.innerHTML = '';
    EQ_PRESETS.forEach((preset) => {
      const btn = document.createElement('button');
      btn.className = 'eq-preset-btn';
      btn.textContent = preset.name;
      btn.addEventListener('click', () => applyEqValues(preset.values));
      wrap.appendChild(btn);
    });
  }

  function applyEqValues(values) {
    for (let i = 0; i < 5; i++) {
      const v = values[i];
      state.eq[i] = v;
      document.getElementById(`eqSlider${i}`).value = v;
      document.getElementById(`eqValue${i}`).textContent = v > 0 ? `+${v}` : `${v}`;
      engine.setEqBand(i, v);
      updateEqBandGlow(i, v);
    }
    scheduleEqCurveRedraw();
    persist();
  }

  // engine.setEqBand ramps via setTargetAtTime (tau=0.03s, deliberately
  // click-free rather than an instant snap) — the curve, drawn straight
  // from the live BiquadFilterNodes, would otherwise freeze at whatever
  // mid-ramp shape existed at the exact instant of the click/drag (a preset
  // jump is the most visible case: the curve briefly looked wrong until the
  // NEXT slider nudge happened to redraw it). One immediate draw gives
  // instant directional feedback; the delayed one corrects to the true
  // settled shape once the ramp actually finishes.
  let eqRedrawTimer = null;
  function scheduleEqCurveRedraw() {
    drawEqCurve();
    clearTimeout(eqRedrawTimer);
    eqRedrawTimer = setTimeout(drawEqCurve, 150);
  }

  // Draws the combined response of the live filter chain (real values from
  // getFrequencyResponse, see audioEngine.js) as a glowing curve over a log
  // frequency axis — so adjusting a band shows exactly what it does to the
  // whole spectrum, not just its own number.
  function drawEqCurve() {
    const canvas = document.getElementById('eqCurveCanvas');
    const ctx2d = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    ctx2d.clearRect(0, 0, w, h);

    const minHz = 20;
    const maxHz = 20000;
    const minDb = -14;
    const maxDb = 14;
    const xForHz = (hz) => ((Math.log10(hz) - Math.log10(minHz)) / (Math.log10(maxHz) - Math.log10(minHz))) * w;
    const yForDb = (db) => h - ((db - minDb) / (maxDb - minDb)) * h;

    // Grid: octave-ish frequency lines + 0dB / ±6dB / ±12dB lines.
    ctx2d.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx2d.lineWidth = 1;
    [60, 250, 1000, 4000, 12000].forEach((hz) => {
      const x = xForHz(hz);
      ctx2d.beginPath();
      ctx2d.moveTo(x, 0);
      ctx2d.lineTo(x, h);
      ctx2d.stroke();
    });
    [-12, -6, 0, 6, 12].forEach((db) => {
      const y = yForDb(db);
      ctx2d.strokeStyle = db === 0 ? 'rgba(0,255,220,0.25)' : 'rgba(255,255,255,0.06)';
      ctx2d.beginPath();
      ctx2d.moveTo(0, y);
      ctx2d.lineTo(w, y);
      ctx2d.stroke();
    });

    const points = 160;
    const freqs = new Array(points);
    for (let i = 0; i < points; i++) {
      const t = i / (points - 1);
      freqs[i] = minHz * Math.pow(maxHz / minHz, t);
    }
    const dbValues = engine.getEqResponseDb(freqs);

    // Filled area under the curve, then the glowing stroke on top.
    ctx2d.beginPath();
    ctx2d.moveTo(0, yForDb(0));
    freqs.forEach((hz, i) => ctx2d.lineTo(xForHz(hz), yForDb(Math.max(minDb, Math.min(maxDb, dbValues[i])))));
    ctx2d.lineTo(w, yForDb(0));
    ctx2d.closePath();
    const fillGrad = ctx2d.createLinearGradient(0, 0, 0, h);
    fillGrad.addColorStop(0, 'rgba(255,45,149,0.28)');
    fillGrad.addColorStop(1, 'rgba(0,255,220,0.03)');
    ctx2d.fillStyle = fillGrad;
    ctx2d.fill();

    ctx2d.beginPath();
    freqs.forEach((hz, i) => {
      const x = xForHz(hz);
      const y = yForDb(Math.max(minDb, Math.min(maxDb, dbValues[i])));
      if (i === 0) ctx2d.moveTo(x, y);
      else ctx2d.lineTo(x, y);
    });
    ctx2d.shadowBlur = 12;
    ctx2d.shadowColor = 'rgba(0,255,220,0.9)';
    ctx2d.strokeStyle = '#00ffdc';
    ctx2d.lineWidth = 2.5;
    ctx2d.stroke();
    ctx2d.shadowBlur = 0;

    // A small dot at each band's own frequency/gain, so the curve reads as
    // "these five points, smoothly connected" rather than an abstract line.
    EQ_BAND_FREQS.forEach((hz, i) => {
      const x = xForHz(hz);
      const y = yForDb(state.eq[i] || 0);
      ctx2d.beginPath();
      ctx2d.arc(x, y, 4, 0, Math.PI * 2);
      ctx2d.fillStyle = '#ff2d95';
      ctx2d.shadowBlur = 8;
      ctx2d.shadowColor = 'rgba(255,45,149,0.9)';
      ctx2d.fill();
      ctx2d.shadowBlur = 0;
    });
  }

  // ----------------------------------------------------------------
  // Output device selection (Patch 2.9.9.9) — lets a counselor route the
  // whole app's sound (Live pult, Mix Builder preview, Library preview —
  // everything already shares engine.masterGain) to a specific speaker/
  // interface instead of whatever the OS happens to call "default" that
  // day, useful once an external mixer or a second pair of speakers is
  // plugged in. Feature-detected: AudioContext.setSinkId() is recent enough
  // that it's checked rather than assumed (engine.supportsOutputSelection).
  // ----------------------------------------------------------------
  async function populateOutputDeviceSelect() {
    const sel = document.getElementById('outputDeviceSelect');
    const hint = document.getElementById('outputDeviceHint');
    if (!engine.supportsOutputSelection) {
      sel.innerHTML = '<option>Недоступно в этой версии Electron</option>';
      sel.disabled = true;
      hint.textContent = 'Обновите приложение, если это важно — используется системный вывод по умолчанию.';
      hint.classList.add('warn');
      return;
    }
    const devices = await engine.listOutputDevices();
    const current = state.settings.outputDeviceId || 'default';
    sel.innerHTML = '';
    const defaultOpt = document.createElement('option');
    defaultOpt.value = 'default';
    defaultOpt.textContent = 'Системное устройство по умолчанию';
    sel.appendChild(defaultOpt);
    devices.forEach((d, i) => {
      if (d.deviceId === 'default' || d.deviceId === '') return;
      const opt = document.createElement('option');
      opt.value = d.deviceId;
      opt.textContent = d.label || `Устройство вывода ${i + 1}`;
      sel.appendChild(opt);
    });
    sel.value = Array.from(sel.options).some((o) => o.value === current) ? current : 'default';

    const hasLabels = devices.some((d) => d.label);
    if (devices.length > 0 && !hasLabels) {
      hint.textContent = 'Названия устройств скрыты — нажмите «Обновить», чтобы их показать.';
      hint.classList.add('warn');
    } else {
      hint.textContent = '';
      hint.classList.remove('warn');
    }
  }

  function setupOutputDeviceUI() {
    populateOutputDeviceSelect();

    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
      navigator.mediaDevices.addEventListener('devicechange', populateOutputDeviceSelect);
    }

    document.getElementById('outputDeviceSelect').addEventListener('change', async (e) => {
      const deviceId = e.target.value;
      const ok = await engine.setOutputDevice(deviceId);
      const hint = document.getElementById('outputDeviceHint');
      if (ok) {
        state.settings.outputDeviceId = deviceId;
        persist();
        hint.textContent = 'Готово — звук переключён.';
        hint.classList.remove('warn');
      } else {
        hint.textContent = 'Не удалось переключиться на это устройство.';
        hint.classList.add('warn');
      }
    });

    document.getElementById('outputDeviceRefreshBtn').addEventListener('click', async () => {
      await engine.requestOutputPermission();
      await populateOutputDeviceSelect();
    });

    // Restore the saved device on launch — a no-op if it's still "default"
    // (the common case) or if the previously-chosen device isn't plugged in
    // any more (setOutputDevice then just fails silently, staying on the
    // OS default rather than throwing).
    const saved = state.settings.outputDeviceId;
    if (saved && saved !== 'default') engine.setOutputDevice(saved);
  }

  function setupEqTab() {
    renderEqPresets();
    for (let i = 0; i < 5; i++) {
      const slider = document.getElementById(`eqSlider${i}`);
      const valueEl = document.getElementById(`eqValue${i}`);
      const saved = state.eq[i] || 0;
      slider.value = saved;
      valueEl.textContent = saved > 0 ? `+${saved}` : `${saved}`;
      engine.setEqBand(i, saved);
      updateEqBandGlow(i, saved);
      slider.addEventListener('input', () => {
        const v = parseFloat(slider.value);
        state.eq[i] = v;
        valueEl.textContent = v > 0 ? `+${v}` : `${v}`;
        engine.setEqBand(i, v);
        updateEqBandGlow(i, v);
        scheduleEqCurveRedraw();
        persist();
      });
    }
    document.getElementById('eqResetBtn').addEventListener('click', () => applyEqValues([0, 0, 0, 0, 0]));
    scheduleEqCurveRedraw();
  }

  // ----------------------------------------------------------------
  // Live board
  // ----------------------------------------------------------------
  function setupLiveTab() {
    const slider = document.getElementById('crossfadeSlider');
    const label = document.getElementById('crossfadeValue');
    slider.addEventListener('input', () => {
      state.settings.crossfadeSec = parseInt(slider.value, 10);
      label.textContent = `${slider.value} с`;
      persist();
    });

    const smartFilterSelect = document.getElementById('smartFilterSelect');
    Object.entries(FILTER_LABELS).forEach(([value, label3]) => {
      const opt = document.createElement('option');
      opt.value = value;
      opt.textContent = label3;
      smartFilterSelect.appendChild(opt);
    });
    smartFilterSelect.addEventListener('change', () => {
      state.settings.smartFilterType = smartFilterSelect.value;
      persist();
    });

    const transitionSelect = document.getElementById('transitionTypeSelect');
    // Patch 3.1: 'neuro' is no longer one dropdown entry among others — it's
    // a full mode (see neuroModeToggle below), so it's deliberately excluded
    // from this list now.
    Object.entries(TRANSITION_LABELS).forEach(([value, label2]) => {
      if (value === 'neuro') return;
      const opt = document.createElement('option');
      opt.value = value;
      opt.textContent = label2;
      transitionSelect.appendChild(opt);
    });
    transitionSelect.addEventListener('change', () => {
      state.settings.transitionType = transitionSelect.value;
      state.settings.lastManualTransitionType = transitionSelect.value;
      persist();
    });

    // Нейрорежим (Patch 3.1) — see the .neuro-mode-bar comment in style.css
    // for why this is its own switch rather than a dropdown entry. Turning
    // it on hands duration/filtration/type over to neuro mode entirely
    // (state.settings.transitionType becomes 'neuro' — engine.crossfadeTo
    // reads it exactly like any other value, see resolveTransitionType in
    // audioEngine.js); turning it off restores whatever the user had picked
    // manually before, never silently resetting to "Авто".
    document.getElementById('neuroModeToggle').addEventListener('change', (e) => {
      state.settings.neuroMode = e.target.checked;
      if (state.settings.neuroMode) {
        state.settings.lastManualTransitionType = state.settings.transitionType;
        state.settings.transitionType = 'neuro';
      } else {
        state.settings.transitionType = state.settings.lastManualTransitionType || 'auto';
      }
      syncLiveSettingsUI();
      persist();
    });

    // Patch 3.6 — auto tempo-match toggle (see setupSpeedControl's own
    // block for the speed slider it lives next to, and the ramp itself in
    // audioEngine.js's _crossfadeToImpl). Independent of neuroMode: it
    // layers onto whatever transition type/duration is already playing,
    // classic or neuro alike.
    document.getElementById('npAutoTempoToggle').addEventListener('change', (e) => {
      state.settings.autoTempoMatch = e.target.checked;
      persist();
    });

    document.getElementById('stopAllBtn').addEventListener('click', () => {
      liveSeq.stop();
      mixPreview.stop();
      updateNowPlaying(null, null);
    });

    document.getElementById('moodDetailClose').addEventListener('click', () => {
      document.getElementById('moodDetail').style.display = 'none';
    });

    // Quick launch: type part of a track's name, click (or press Enter) to
    // start playing it live immediately — the fast path once a library has
    // too many tracks for one-key hotkeys to cover them all.
    const qlInput = document.getElementById('quickLaunchInput');
    qlInput.addEventListener('input', () => {
      renderQuickLaunch(qlInput.value);
    });
    qlInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        qlInput.value = '';
        renderQuickLaunch('');
        qlInput.blur();
      } else if (e.key === 'Enter') {
        const first = document.querySelector('#quickLaunchResults .quick-launch-row');
        if (first) first.click();
      }
    });
  }

  // Patch 3.4, by direct user request — live playback-speed control (see
  // PlaybackRateController in audioEngine.js for the actual engine-side
  // math this drives). Speed slider position (-50..50) maps to rate
  // LOGARITHMICALLY, not linearly: a linear mapping would spend almost the
  // whole slider on the "faster" half (the multiplicative distance from 1x
  // to the top is not the same number of "steps" as 1x to the bottom on a
  // linear scale) — log-mapped, the CENTER (0) is exactly 1x and every step
  // is an equal proportional change, which is how a listener actually
  // perceives "twice as fast" regardless of which side of 1x they're on.
  //
  // Patch 3.6, per direct user feedback ("убавь возможность ускорять трек и
  // замедлять до 2 икс так же"): the range is SYMMETRIC again — 0.5x..2x,
  // exactly one octave each way, matching PLAYBACK_RATE_MIN/MAX in
  // audioEngine.js — so unlike Patch 3.5's asymmetric 0.25x..2x range (two
  // different piecewise slopes either side of center), a single log2 slope
  // across the WHOLE slider is correct again: 1x sits at position 0, ±50
  // spans exactly ±1 octave, and every position step is the same
  // proportional speed change on both sides.
  function speedPosToRate(pos) {
    return Math.pow(2, pos / 50);
  }
  function speedRateToPos(rate) {
    return Math.log2(Math.max(0.0001, rate)) * 50;
  }
  // Glide slider 0..100 -> 0..10 real seconds, linear (a ramp DURATION has
  // no "perceived doubling" concern the way a rate multiplier does — 5s
  // feels like 5s regardless of what it's a ramp of).
  function glidePosToSec(pos) {
    return (pos / 100) * 10;
  }

  function setupSpeedControl() {
    const speedSlider = document.getElementById('npSpeedSlider');
    const speedValue = document.getElementById('npSpeedValue');
    const glideSlider = document.getElementById('npGlideSlider');
    const glideValue = document.getElementById('npGlideValue');
    const resetBtn = document.getElementById('npSpeedReset');

    const currentGlideSec = () => glidePosToSec(parseFloat(glideSlider.value));

    speedSlider.addEventListener('input', () => {
      const rate = speedPosToRate(parseFloat(speedSlider.value));
      const applied = engine.setPlaybackRate(rate, currentGlideSec());
      speedValue.textContent = `${applied.toFixed(2)}×`;
    });
    glideSlider.addEventListener('input', () => {
      glideValue.textContent = `${currentGlideSec().toFixed(1)} с`;
    });
    resetBtn.addEventListener('click', () => {
      speedSlider.value = '0';
      const applied = engine.setPlaybackRate(1, currentGlideSec());
      speedValue.textContent = `${applied.toFixed(2)}×`;
    });
  }

  // Keeps the numeric readout honest DURING an active glide (the slider
  // thumb itself stays wherever the user put it — that's the TARGET, not
  // the live value, so it never fights a drag in progress) — part of the
  // same 100ms poll loop every other live readout on this bar already uses.
  function tickSpeedControl() {
    const speedValue = document.getElementById('npSpeedValue');
    if (!speedValue) return;
    const st = engine.getPlaybackRateState();
    speedValue.textContent = `${st.rate.toFixed(2)}×`;
  }

  function syncLiveSettingsUI() {
    const slider = document.getElementById('crossfadeSlider');
    slider.value = state.settings.crossfadeSec;
    document.getElementById('crossfadeValue').textContent = `${state.settings.crossfadeSec} с`;
    const filterSelect = document.getElementById('smartFilterSelect');
    const transitionSelect = document.getElementById('transitionTypeSelect');
    filterSelect.value = state.settings.smartFilterType;
    // Displayed value while neuro mode owns the dropdown: the user's last
    // real manual pick, not 'neuro' — 'neuro' isn't even an <option> here
    // any more (see setupLiveTab), so setting .value to it would just fail
    // silently and leave the dropdown showing whatever it had before.
    transitionSelect.value = state.settings.neuroMode ? state.settings.lastManualTransitionType : state.settings.transitionType;

    const neuroOn = !!state.settings.neuroMode;
    document.getElementById('neuroModeToggle').checked = neuroOn;
    slider.disabled = neuroOn;
    filterSelect.disabled = neuroOn;
    transitionSelect.disabled = neuroOn;

    document.getElementById('npAutoTempoToggle').checked = !!state.settings.autoTempoMatch;
  }

  function renderMoodGrid() {
    const grid = document.getElementById('moodGrid');
    grid.innerHTML = '';
    state.moods.forEach((mood) => {
      const count = tracksInMood(mood.id).length;
      const card = document.createElement('button');
      card.className = 'mood-card';
      card.dataset.moodId = mood.id;
      card.style.background = `linear-gradient(135deg, ${mood.color}, ${shade(mood.color, -18)})`;
      if (liveSeq.activePoolId === mood.id) card.classList.add('playing');
      const modeLabel = mood.playbackMode === 'sequential' ? 'по порядку' : 'случайно';
      card.innerHTML = `
        <div class="mc-corner-tl" aria-hidden="true"></div>
        <div class="mc-corner-br" aria-hidden="true"></div>
        <div class="mc-hotkey">${mood.hotkey || ''}</div>
        <div>
          <div class="mc-name">${escapeHtml(mood.name)}</div>
          <div class="mc-meta">${count} трек(ов) · ${modeLabel}</div>
        </div>
        <button class="mc-expand" data-mood="${mood.id}">Выбрать вручную ▾</button>
      `;
      // Patch 3.7 bug-hunt (per direct user report — "кнопки выбрать
      // вручную не рабочие"): a plain e.target.classList check on 'click'
      // trusts the BROWSER's own click-target resolution, which is NOT
      // simply "whatever element the cursor is over" — per the UI Events
      // spec, when mousedown and mouseup land on different elements (any
      // real mouse click has a little drift, and .mc-expand is a small
      // ~24px-tall target sitting inside this much bigger card), 'click'
      // fires on their NEAREST COMMON ANCESTOR — here, that's `card` itself
      // (mc-expand's own direct parent). Confirmed live: a synthetic click
      // landing exactly on mc-expand worked fine, but a real mousedown on
      // mc-expand followed by mouseup just 20px away (still well inside the
      // card) fired 'click' with e.target === card, not mc-expand — so the
      // card's OWN "выбрать вручную" button silently started playing the
      // mood instead of opening the picker, on totally ordinary mouse
      // behavior. Tracking where the press itself landed (pointerdown,
      // immediate and unambiguous) instead of trusting the later click's
      // resolved target fixes this regardless of any drift; the e.target
      // check stays as an OR so a keyboard Enter/Space fired directly on a
      // focused mc-expand (no pointerdown at all) still routes correctly.
      card.addEventListener('pointerdown', (e) => {
        card._pressedOnExpand = !!e.target.closest('.mc-expand');
      });
      card.addEventListener('click', (e) => {
        const wasExpand = card._pressedOnExpand || !!e.target.closest('.mc-expand');
        card._pressedOnExpand = false;
        if (wasExpand) {
          openMoodDetail(mood.id);
        } else {
          triggerMood(mood.id);
        }
      });
      grid.appendChild(card);
    });
  }

  // Bug-hunt finding (Patch 3.3, per direct user feedback — "иногда
  // подлагивает нажатие на другое настроение... нужно кликать по два
  // раза"): renderMoodGrid() above always destroys and recreates every
  // .mood-card node (grid.innerHTML = ''). That's fine for a deliberate,
  // rare structural change (a mood added/renamed/removed), but it was also
  // being called from updateNowPlaying() on EVERY track change — including
  // a fully automatic same-mood advance happening in the background, with
  // no relation to whatever the user is doing right now. If that swap lands
  // in the narrow window between a real mousedown and mouseup on a card —
  // entirely possible, a track can end and hand off at any moment — the
  // browser's click synthesis requires press and release to resolve to the
  // same element; swapped out from under the pointer, no `click` fires at
  // all, and the press silently does nothing. This is exactly the "first
  // click sometimes does nothing, second one works" symptom: not a missed
  // event, a swallowed one. Fix: update the EXISTING cards in place for
  // anything that doesn't change which moods exist or how many tracks they
  // hold — only the .playing highlight, driven off the dataset.moodId set
  // above — instead of tearing the grid down. Reserved for the high-
  // frequency, no-structural-change path (every track start); genuine
  // structural changes still go through the full renderMoodGrid() rebuild.
  function updateMoodCardPlayingState() {
    const grid = document.getElementById('moodGrid');
    grid.querySelectorAll('.mood-card').forEach((card) => {
      card.classList.toggle('playing', !!card.dataset.moodId && liveSeq.activePoolId === card.dataset.moodId);
    });
  }

  async function triggerMood(moodId) {
    const pool = tracksInMood(moodId);
    if (pool.length === 0) {
      flashHint('В этом настроении пока нет треков — добавьте их во вкладке «Библиотека».');
      return;
    }
    try {
      await engine.resume();
      mixPreview.stop();
      await liveSeq.switchMood(moodId);
      updateMoodCardPlayingState();
      persist();
    } catch (err) {
      console.error('Не удалось переключить настроение:', err);
      flashHint('Не получилось запустить это настроение — попробуйте ещё раз.');
    }
  }

  function openMoodDetail(moodId) {
    const mood = moodById(moodId);
    const detail = document.getElementById('moodDetail');
    detail.dataset.moodId = moodId;
    document.getElementById('moodDetailTitle').textContent = mood.name;
    const list = document.getElementById('moodDetailTracks');
    let pool = tracksInMood(moodId);
    if (mood.playbackMode === 'sequential') pool = pool.slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    list.innerHTML = '';
    if (pool.length === 0) {
      list.innerHTML = '<div style="color:var(--muted);font-size:12.5px">Нет треков в этом настроении</div>';
    }
    pool.forEach((t) => {
      const row = document.createElement('div');
      row.className = 'track-pick-row';
      if (engine.current && engine.current.track.id === t.id) row.classList.add('current');
      row.innerHTML = `
        <span class="tpr-name">${escapeHtml(t.name)}</span>
        <span class="tpr-actions">
          <button class="rename-btn" title="Переименовать">✎</button>
          <span class="tpr-dur">${formatDuration(t.analysis.duration)}</span>
        </span>
      `;
      row.addEventListener('click', async () => {
        try {
          await engine.resume();
          mixPreview.stop();
          await liveSeq.playSpecificTrack(t, moodId);
          renderMoodGrid();
          openMoodDetail(moodId);
          persist();
        } catch (err) {
          console.error('Не удалось воспроизвести выбранный трек:', err);
          flashHint(`Не получилось воспроизвести «${t.name}».`);
        }
      });
      row.querySelector('.rename-btn').addEventListener('click', (e) => {
        e.stopPropagation();
        renameTrackPrompt(t, [() => openMoodDetail(moodId), renderTrackTable, renderMoodGrid, renderMixPicker, renderMixOrderList]);
      });
      list.appendChild(row);
    });
    detail.style.display = 'block';
  }

  function renderQuickLaunch(query) {
    const results = document.getElementById('quickLaunchResults');
    results.innerHTML = '';
    const q = query.trim().toLowerCase();
    if (!q) {
      results.hidden = true;
      return;
    }
    const matches = state.tracks
      .filter((t) => t.analysis && !t.analysis.failed && t.name.toLowerCase().includes(q))
      .slice(0, 8);
    results.hidden = matches.length === 0;
    matches.forEach((t) => {
      const mood = moodById(t.moodId);
      const row = document.createElement('div');
      row.className = 'quick-launch-row';
      row.innerHTML = `
        <span class="ql-dot" style="background:${mood ? mood.color : '#666'}"></span>
        <span class="ql-name">${escapeHtml(t.name)}</span>
        <span class="ql-mood">${mood ? escapeHtml(mood.name) : '—'}</span>
        <button class="rename-btn" title="Переименовать">✎</button>
      `;
      row.addEventListener('click', () => {
        playTrackDirectly(t);
        document.getElementById('quickLaunchInput').value = '';
        renderQuickLaunch('');
      });
      row.querySelector('.rename-btn').addEventListener('click', (e) => {
        e.stopPropagation();
        renameTrackPrompt(t, [() => renderQuickLaunch(document.getElementById('quickLaunchInput').value), renderTrackTable, renderMoodGrid]);
      });
      results.appendChild(row);
    });
  }

  // Electron's window.prompt() does not show a real native dialog (it
  // silently no-ops), so renaming goes through this in-app modal instead.
  let renameModalConfirm = null;
  function setupRenameModal() {
    const overlay = document.getElementById('renameModal');
    const input = document.getElementById('renameModalInput');
    const save = () => {
      const val = input.value.trim();
      overlay.style.display = 'none';
      if (val && renameModalConfirm) renameModalConfirm(val);
      renameModalConfirm = null;
    };
    const cancel = () => {
      overlay.style.display = 'none';
      renameModalConfirm = null;
    };
    document.getElementById('renameModalSave').addEventListener('click', save);
    document.getElementById('renameModalCancel').addEventListener('click', cancel);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') save();
      if (e.key === 'Escape') cancel();
    });
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) cancel();
    });
  }

  function openRenameModal(currentName, onConfirm) {
    const overlay = document.getElementById('renameModal');
    const input = document.getElementById('renameModalInput');
    input.value = currentName;
    overlay.style.display = 'flex';
    input.focus();
    input.select();
    renameModalConfirm = onConfirm;
  }

  function renameTrackPrompt(track, rerenderFns) {
    openRenameModal(track.name, (newName) => {
      track.name = newName;
      persist();
      rerenderFns.forEach((fn) => fn && fn());
    });
  }

  // Polls the engine's transition progress ~10x/second and drives the small
  // progress bar under "Сейчас играет" — the crossfade itself runs entirely
  // on Web Audio's own clock regardless of this UI, this loop just reflects
  // it. Answers the "when does the transition actually finish?" question
  // the user has no way to see otherwise, and makes it obvious that
  // clicking another mood before it finishes is safe — the engine always
  // crossfades smoothly from wherever the interrupted deck actually is
  // (see the gain/filter continuity fix in audioEngine.js), it just starts
  // a fresh timer for the new transition.
  // Patch 3.1: what to actually call "the transition" wherever the UI shows
  // one in progress — a real neuro-mode name for a bespoke transition (see
  // generateNeuroName in audioEngine.js — genuinely derived from what THIS
  // transition computed, not a canned label), or an honest "Авто → X" when
  // neuro mode itself decided this specific pair was better served by the
  // proven auto system (see decideNeuroDispatch) — never just "Нейропереход"
  // generically once neuro mode is what's actually driving playback.
  //
  // Patch 3.4, bug-hunt finding (per direct user feedback — "вне рамок
  // нейроперехода обычное название перехода нигде не отображается"): this
  // used to return the bare, generic word "Переход" for EVERY non-neuro
  // transition — a manual pick like "Умное слияние" and a manual "Авто"
  // pick that classic auto had already resolved to a concrete type (see
  // resolveTransitionType — engine.current.transitionType is stored AFTER
  // resolution, never the literal 'auto') both got the exact same
  // uninformative label here, even though the concrete type was sitting
  // right there on `current.transitionType` the whole time and
  // updateHudStrip's own HUD-strip branch already read it correctly. Now
  // resolves the same way for every non-neuro case too — classic manual and
  // classic-auto-resolved alike show their real, current name.
  function neuroDisplayName(current, short) {
    if (!current) return short ? null : '—';
    if (current.transitionType !== 'neuro') {
      const label = TRANSITION_LABELS[current.transitionType] || current.transitionType || '—';
      return short ? label.replace(/\s*\(.*\)$/, '') : label;
    }
    if (current.neuroDefers) {
      const label = TRANSITION_LABELS[current.neuroEffectiveType] || current.neuroEffectiveType;
      return short ? `Авто·${label.replace(/\s*\(.*\)$/, '')}` : `🧠 Авто → ${label}`;
    }
    return short ? current.neuroName : `🧠 ${current.neuroName}`;
  }

  function tickTransitionTimer() {
    const wrap = document.getElementById('npTransition');
    const p = engine.getTransitionProgress();
    const tempoReadout = document.getElementById('npTempoReadout');
    if (!p.inProgress) {
      if (!wrap.hidden) wrap.hidden = true;
      if (tempoReadout && !tempoReadout.hidden) tempoReadout.hidden = true;
      return;
    }
    wrap.hidden = false;
    document.getElementById('npTransitionLabel').textContent = neuroDisplayName(engine.current);
    document.getElementById('npTransitionTime').textContent = `${p.elapsed.toFixed(1)} / ${p.duration.toFixed(1)} с`;
    document.getElementById('npTransitionFill').style.width = `${Math.round(p.fraction * 100)}%`;

    // Patch 3.6 — live "текущий темп → целевой темп" readout while the
    // auto-tempo-match toggle actually did something for THIS transition
    // (engine.current.tempoMatchInfo is null whenever the toggle was off or
    // either side had no honest tempo reading — see the ramp's own comment
    // in _crossfadeToImpl). Interpolates linearly across the transition's
    // own fraction — the same shape the actual audio ramp uses.
    //
    // Patch 3.7 bug-hunt (per direct user report — live-measured "143 to 80
    // BPM", far past the ±10% cap they'd asked for): this used to
    // interpolate straight from tm.fromBpm to tm.toBpm — but tm.toBpm is
    // the INCOMING track's own raw, natural, UNCAPPED tempo reading (see
    // tempoMatchInfo's own comment in _crossfadeToImpl: `toBpm: inTempo`),
    // not the actual ±10%-capped rate the audio ramp targets. The real
    // audio only ever moves the OUTGOING deck's rate from tm.fromRate to
    // tm.toRate (both already correctly capped, and for a short neuro
    // transition further gentled by neuroIntensityScale — see its own
    // comment) — the readout needs to track THAT, not the other track's
    // unrelated tempo. Effective BPM is naturalTempo * playbackRate, so the
    // true live/target values are tm.fromBpm scaled by the interpolated/
    // final RATE, never by the incoming track's own bpm reading. This was a
    // display-only bug — verified extensively last round that the actual
    // AudioParam automation was already correctly capped — but a wrong
    // number on screen is exactly what a user measuring by eye would catch.
    const tm = engine.current && engine.current.tempoMatchInfo;
    if (tempoReadout) {
      if (tm && tm.active) {
        const liveRate = tm.fromRate + (tm.toRate - tm.fromRate) * Math.min(1, p.fraction);
        const liveBpm = tm.fromBpm * liveRate;
        const targetBpm = tm.fromBpm * tm.toRate;
        tempoReadout.hidden = false;
        tempoReadout.textContent = `🎯 ${Math.round(liveBpm)} → ${Math.round(targetBpm)} BPM`;
      } else {
        tempoReadout.hidden = true;
      }
    }
  }

  // Patch 3.3, by direct user request — a line for the currently-playing
  // TRACK's own position, like the library preview bar already has
  // (formatClock/getProgress below), shown alongside (not instead of)
  // npTransition above, which is only ever the crossfade's own timer.
  function tickNowPlayingProgress() {
    const wrap = document.getElementById('npTrackProgress');
    if (!engine.current) {
      if (!wrap.hidden) wrap.hidden = true;
      return;
    }
    wrap.hidden = false;
    const p = engine.getNowPlayingProgress();
    document.getElementById('npTrackProgressTime').textContent = `${formatClock(p.currentTime)} / ${formatClock(p.duration)}`;
    document.getElementById('npTrackProgressFill').style.width = `${p.duration > 0 ? Math.min(100, (p.currentTime / p.duration) * 100) : 0}%`;
  }

  // ----------------------------------------------------------------
  // Global track-preview mini-player (Library "▶" / Mix Builder trial-listen)
  // ----------------------------------------------------------------
  function formatClock(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  let previewSeekDragging = false;
  function setupPreviewBar() {
    const seek = document.getElementById('previewSeek');

    document.getElementById('previewStopBtn').addEventListener('click', () => {
      trackPreview.stop();
    });

    seek.addEventListener('pointerdown', () => { previewSeekDragging = true; });
    seek.addEventListener('change', () => {
      const p = trackPreview.getProgress();
      if (p.duration > 0) {
        const frac = parseInt(seek.value, 10) / 1000;
        trackPreview.seek(frac * p.duration);
      }
      previewSeekDragging = false;
    });
    // A drag that ends outside the slider (pointer released elsewhere) still
    // needs to resume the auto-update loop — 'change' alone can miss that.
    window.addEventListener('pointerup', () => { previewSeekDragging = false; });

    updatePreviewBarVisibility();
  }

  function tickPreviewBar() {
    if (trackPreview.trackId === null || previewSeekDragging) return;
    const seek = document.getElementById('previewSeek');
    const p = trackPreview.getProgress();
    document.getElementById('previewBarTime').textContent = `${formatClock(p.currentTime)} / ${formatClock(p.duration)}`;
    seek.max = 1000;
    seek.value = p.duration > 0 ? Math.round((p.currentTime / p.duration) * 1000) : 0;
  }

  function updatePreviewBarVisibility() {
    const bar = document.getElementById('previewBar');
    if (trackPreview.trackId === null) {
      bar.hidden = true;
      return;
    }
    const track = trackById(trackPreview.trackId);
    document.getElementById('previewBarName').textContent = track ? track.name : '…';
    bar.hidden = false;
  }

  function updateNowPlaying(track, moodId, fromPreview) {
    const titleEl = document.getElementById('npTitle');
    const moodEl = document.getElementById('npMood');
    const mbNowPlaying = document.getElementById('mbNowPlaying');
    if (!track) {
      titleEl.textContent = '— тишина —';
      moodEl.textContent = '';
      mbNowPlaying.textContent = '';
      updateMoodCardPlayingState();
      return;
    }
    titleEl.textContent = track.name;
    if (fromPreview) {
      moodEl.textContent = 'Предпрослушивание бесконечного микса';
      mbNowPlaying.textContent = `Сейчас играет: ${track.name}`;
    } else {
      const mood = moodById(moodId);
      moodEl.textContent = mood ? `Настроение: ${mood.name}` : '';
      mbNowPlaying.textContent = '';
    }
    // Patch 3.3 bug-hunt fix — see updateMoodCardPlayingState's own comment:
    // this fires on every track change, including fully automatic ones, so
    // it must never tear down and recreate the grid (that's what was
    // swallowing clicks). Only the .playing highlight actually needs to
    // follow playback here.
    updateMoodCardPlayingState();
    // If the manual track-picker panel is open for the currently active mood,
    // refresh it so the "playing now" highlight follows auto-advance too.
    const detail = document.getElementById('moodDetail');
    if (detail.style.display !== 'none' && detail.dataset.moodId && detail.dataset.moodId === moodId) {
      openMoodDetail(moodId);
    }
  }

  function onGlobalKeydown(e) {
    const tag = (e.target && e.target.tagName) || '';
    if (['INPUT', 'SELECT', 'TEXTAREA'].includes(tag)) return;
    const liveTabActive = document.getElementById('tab-live').classList.contains('active');
    if (!liveTabActive) return;

    // Track-level hotkeys take priority over mood-level ones (more specific wins).
    const track = state.tracks.find((t) => (t.hotkey || '').toLowerCase() === e.key.toLowerCase());
    if (track) {
      e.preventDefault();
      if (!track.analysis || track.analysis.failed) {
        flashHint(`Трек «${track.name}» ещё не готов или не читается.`);
        return;
      }
      playTrackDirectly(track);
      return;
    }

    const mood = state.moods.find((m) => (m.hotkey || '').toLowerCase() === e.key.toLowerCase());
    if (mood) {
      e.preventDefault();
      triggerMood(mood.id);
      return;
    }

    // "/" focuses the quick-launch search, like most search-first UIs.
    if (e.key === '/') {
      e.preventDefault();
      document.getElementById('quickLaunchInput').focus();
    }
  }

  async function playTrackDirectly(track) {
    try {
      await engine.resume();
      mixPreview.stop();
      await liveSeq.playSpecificTrack(track, track.moodId);
      renderMoodGrid();
      persist();
    } catch (err) {
      console.error('Не удалось запустить трек по хотэкею:', err);
      flashHint(`Не удалось воспроизвести «${track.name}».`);
    }
  }

  // Found investigating "импорт не работает" (real click-through-the-real-
  // button testing, not the debug-hook path): every tab has its own
  // instructional paragraph with class "hint" (four in total — Live pult,
  // Library, and two on Sound), and document.querySelector('.hint') always
  // returns the FIRST one in DOM order (the Live pult's) regardless of
  // which tab is actually visible. Every flashHint() call — export/import
  // confirmations, hotkey-conflict warnings, playback errors, all of it —
  // was silently writing into that element while the user sat on a
  // different tab (Library, where both library buttons live), with
  // display:none hiding it completely. The message was never wrong, it was
  // simply never seen — which reads exactly like "nothing happened".
  function flashHint(msg) {
    const visible = Array.from(document.querySelectorAll('.hint')).find((el) => el.offsetParent !== null);
    const el = visible || document.querySelector('.hint');
    if (!el) return;
    const original = el.textContent;
    el.textContent = msg;
    el.style.color = 'var(--accent)';
    setTimeout(() => {
      el.textContent = original;
      el.style.color = '';
    }, 2500);
  }

  // ----------------------------------------------------------------
  // Library tab
  // ----------------------------------------------------------------
  function setupLibraryTab() {
    document.getElementById('importBtn').addEventListener('click', async () => {
      const files = await window.campmix.importTracks();
      addTracks(files);
    });

    document.getElementById('exportLibraryBtn').addEventListener('click', exportLibrary);
    // Wrapped in an arrow function deliberately — addEventListener always
    // passes the click Event as the first argument to a handler registered
    // directly, and importLibraryFile's first parameter (overridePath,
    // added purely so this is testable without driving a native OS file
    // picker) is NOT that event. Wired directly, every real click passed a
    // truthy PointerEvent as overridePath, so the "path" branch always took
    // the event object instead of ever calling the real file dialog —
    // window.campmix.readTextFile(path) then failed immediately (fs can't
    // read an Event), surfacing as "Не удалось прочитать файл" on every
    // single click, dialog never even opening. Found because a real click
    // through the actual button was never part of this session's test
    // coverage — every automated test called importLibraryFile(path)
    // directly via the debug hook, which always passes a real string and
    // never exercises this call site at all.
    document.getElementById('importLibraryBtn').addEventListener('click', () => importLibraryFile());

    const dropHint = document.getElementById('dropHint');
    ['dragenter', 'dragover'].forEach((ev) =>
      document.body.addEventListener(ev, (e) => {
        e.preventDefault();
        dropHint.classList.add('drag-over');
      })
    );
    ['dragleave', 'drop'].forEach((ev) =>
      document.body.addEventListener(ev, (e) => {
        e.preventDefault();
        dropHint.classList.remove('drag-over');
      })
    );
    document.body.addEventListener('drop', (e) => {
      e.preventDefault();
      const files = Array.from(e.dataTransfer.files || [])
        .filter((f) => /\.(mp3|wav|m4a|aac|flac|ogg|aiff)$/i.test(f.name))
        .map((f) => ({ filePath: window.campmix.getPathForFile(f), name: f.name.replace(/\.[^.]+$/, '') }));
      addTracks(files);
    });

    const searchInput = document.getElementById('librarySearch');
    searchInput.addEventListener('input', () => {
      libraryQuery = searchInput.value;
      renderTrackTable();
    });

    const moodFilter = document.getElementById('libraryMoodFilter');
    moodFilter.addEventListener('change', () => {
      libraryMoodFilter = moodFilter.value;
      renderTrackTable();
    });

    const sortSelect = document.getElementById('librarySortSelect');
    sortSelect.addEventListener('change', () => {
      const [key, dir] = sortSelect.value.split(':');
      state.librarySort = { key, dir };
      persist();
      renderTrackTable();
    });

    document.getElementById('selectAllVisible').addEventListener('change', (e) => {
      const rows = getVisibleTracks();
      if (e.target.checked) rows.forEach((t) => selectedTrackIds.add(t.id));
      else rows.forEach((t) => selectedTrackIds.delete(t.id));
      renderTrackTable();
    });

    document.getElementById('bulkClearBtn').addEventListener('click', () => {
      selectedTrackIds.clear();
      renderTrackTable();
    });

    document.getElementById('bulkDeleteBtn').addEventListener('click', () => {
      if (selectedTrackIds.size === 0) return;
      if (!confirm(`Удалить ${selectedTrackIds.size} трек(ов) из библиотеки?`)) return;
      if (trackPreview.trackId && selectedTrackIds.has(trackPreview.trackId)) trackPreview.stop();
      state.tracks = state.tracks.filter((t) => !selectedTrackIds.has(t.id));
      state.mixBuilder.trackIds = (state.mixBuilder.trackIds || []).filter((id) => !selectedTrackIds.has(id));
      selectedTrackIds.clear();
      persist();
      renderTrackTable();
      renderMoodGrid();
      renderMixPicker();
      renderMixOrderList();
    });

    document.getElementById('bulkApplyMoodBtn').addEventListener('click', () => {
      const moodId = document.getElementById('bulkMoodSelect').value;
      if (!moodId || selectedTrackIds.size === 0) return;
      state.tracks.forEach((t) => {
        if (selectedTrackIds.has(t.id)) {
          t.moodId = moodId;
          t.order = nextOrderForMood(moodId);
        }
      });
      persist();
      renderTrackTable();
      renderMoodGrid();
    });
  }

  // Imports can bring in 100+ files at once — decoding them all in parallel
  // would spike memory and CPU, so only a few run concurrently while the
  // rest wait their turn.
  const ANALYSIS_CONCURRENCY = 3;
  const analysisQueue = [];
  let analysisActive = 0;
  function enqueueAnalysis(track) {
    analysisQueue.push(track);
    pumpAnalysisQueue();
  }
  function pumpAnalysisQueue() {
    while (analysisActive < ANALYSIS_CONCURRENCY && analysisQueue.length > 0) {
      const track = analysisQueue.shift();
      analysisActive++;
      queueAnalysis(track).finally(() => {
        analysisActive--;
        pumpAnalysisQueue();
      });
    }
  }

  // Patch 3.2 — expanded "intro window" analysis (see analyzeBufferExtended
  // in analysis.js for what it measures and why): a track that already has
  // regular analysis (most commonly one imported from an older patch's
  // library export, which never carried this field at all) still needs its
  // OWN separate pass here — queueAnalysis below only runs when a track has
  // no analysis yet at all, so an imported track that already came with
  // basic numbers would otherwise never pick up the intro-window ones. A
  // second, smaller-concurrency queue (its own decode, deliberately not
  // sharing analysisQueue) so a big import doesn't multiply the number of
  // simultaneous decodes beyond what ANALYSIS_CONCURRENCY already caps.
  const EXTENDED_ONLY_CONCURRENCY = 2;
  const extendedOnlyQueue = [];
  let extendedOnlyActive = 0;
  function enqueueExtendedAnalysisOnly(track) {
    extendedOnlyQueue.push(track);
    pumpExtendedOnlyQueue();
  }
  function pumpExtendedOnlyQueue() {
    while (extendedOnlyActive < EXTENDED_ONLY_CONCURRENCY && extendedOnlyQueue.length > 0) {
      const track = extendedOnlyQueue.shift();
      extendedOnlyActive++;
      queueExtendedAnalysisOnly(track).finally(() => {
        extendedOnlyActive--;
        pumpExtendedOnlyQueue();
      });
    }
  }
  async function queueExtendedAnalysisOnly(track) {
    try {
      const buffer = await window.CampMixAnalysis.decodeTrack(track.filePath, engine.ctx);
      const { segStart, segEnd } = window.CampMixEngine.resolveSegmentBounds(track, buffer);
      const region = (segStart > 0 || segEnd < buffer.duration)
        ? window.CampMixAnalysis.sliceAudioBuffer(engine.ctx, buffer, segStart, segEnd)
        : buffer;
      const intro = window.CampMixAnalysis.analyzeBufferExtended(region, track.analysis, { thorough: false });
      track.analysis = { ...track.analysis, intro };
      persist();
      scheduleLibraryRerender();
      scheduleExtendedAnalysisRefine(track.id);
    } catch (err) {
      console.error('Расширенный анализ не удался для', track.filePath, err);
    }
  }

  // The delayed, full-density follow-up pass every quick intro-window
  // measurement schedules — see analyzeBufferExtended's own comment for why
  // this exists (superseding a coarser estimate with a finer one once an
  // import/trim burst has settled, not because the audio itself changes).
  //
  // Bug-hunt finding: a bulk import of a large library schedules one of
  // these per track, all landing within the same second or two of each
  // other — firing every one of them as an immediate, uncapped decode would
  // reproduce the exact "would spike memory and CPU" problem
  // ANALYSIS_CONCURRENCY already exists to avoid, just delayed by 30s
  // instead of avoided. `setTimeout` here only ever enqueues the id onto a
  // concurrency-limited queue (mirroring extendedOnlyQueue's own shape) —
  // the actual decode+analyze work is gated by REFINE_CONCURRENCY exactly
  // like every other analysis pass in this file.
  const EXTENDED_ANALYSIS_REFINE_DELAY_MS = 30000;
  const REFINE_CONCURRENCY = 2;
  const refineQueue = [];
  let refineActive = 0;
  function scheduleExtendedAnalysisRefine(trackId) {
    setTimeout(() => {
      refineQueue.push(trackId);
      pumpRefineQueue();
    }, EXTENDED_ANALYSIS_REFINE_DELAY_MS);
  }
  function pumpRefineQueue() {
    while (refineActive < REFINE_CONCURRENCY && refineQueue.length > 0) {
      const trackId = refineQueue.shift();
      refineActive++;
      runExtendedAnalysisRefine(trackId).finally(() => {
        refineActive--;
        pumpRefineQueue();
      });
    }
  }
  async function runExtendedAnalysisRefine(trackId) {
    const track = state.tracks.find((t) => t.id === trackId);
    if (!track || !track.filePath) return; // deleted/replaced since scheduling
    try {
      const buffer = await window.CampMixAnalysis.decodeTrack(track.filePath, engine.ctx);
      const { segStart, segEnd } = window.CampMixEngine.resolveSegmentBounds(track, buffer);
      const region = (segStart > 0 || segEnd < buffer.duration)
        ? window.CampMixAnalysis.sliceAudioBuffer(engine.ctx, buffer, segStart, segEnd)
        : buffer;
      const intro = window.CampMixAnalysis.analyzeBufferExtended(region, track.analysis, { thorough: true });
      track.analysis = { ...track.analysis, intro };
      persist();
      scheduleLibraryRerender();
    } catch (err) {
      console.error('Уточнённый расширенный анализ не удался для', track.filePath, err);
    }
  }

  function addTracks(files) {
    if (!files || files.length === 0) return;
    let added = 0;
    files.forEach((f) => {
      if (state.tracks.some((t) => t.filePath === f.filePath)) return;
      const moodId = state.moods[0] ? state.moods[0].id : null;
      const track = {
        id: crypto.randomUUID(),
        filePath: f.filePath,
        name: f.name,
        moodId,
        order: nextOrderForMood(moodId),
        hotkey: '',
        addedAt: Date.now(),
        playCount: 0,
        lastPlayedAt: 0,
        analysis: null,
        // Patch 3.0 — set only on a part cut out by the split editor (see
        // openSegmentEditor/saveSegmentEditor below); null here means "the
        // whole file", same as every track before this patch.
        segment: null,
        segmentGroupId: null
      };
      state.tracks.push(track);
      enqueueAnalysis(track);
      added++;
    });
    persist();
    renderTrackTable();
    renderMoodGrid();
    renderMixPicker();
    if (added > 1) flashHint(`Добавлено ${added} трек(ов) — идёт фоновый анализ.`);
  }

  // ----------------------------------------------------------------
  // Library export/import (Patch 2.9.9.9) — a portable manifest of tracks
  // + moods (+ current settings/EQ), so moving to a new "Патч N.N" folder
  // (which always starts with an empty library, by the project's own
  // standing convention of never touching a previous patch's data) doesn't
  // mean re-assigning every track's mood and hotkey by hand again. Only the
  // manifest travels — not the audio files themselves. Every patch on this
  // machine points at the same original files on disk, so re-bundling the
  // audio would be pure overhead for the actual use case (moving forward to
  // a new patch, not to a new computer); a file that genuinely isn't there
  // any more on import still gets its track entry (so its mood/hotkey isn't
  // silently dropped), just flagged the same way any other unreadable track
  // already is, via the existing analysis.failed convention.
  // ----------------------------------------------------------------

  async function exportLibrary() {
    if (state.tracks.length === 0) {
      flashHint('Библиотека пуста — нечего экспортировать.');
      return;
    }
    const manifest = {
      formatVersion: 1,
      exportedFrom: 'CampMix 2.9.9.9',
      exportedAt: Date.now(),
      moods: state.moods.map((m) => ({ name: m.name, color: m.color, hotkey: m.hotkey, playbackMode: m.playbackMode })),
      tracks: state.tracks.map((t) => ({
        filePath: t.filePath,
        name: t.name,
        moodName: (moodById(t.moodId) || {}).name || null,
        hotkey: t.hotkey || '',
        order: t.order ?? 0,
        // Patch 2.9.9.9 fix: these three were missing from the manifest —
        // a track re-created on import fell back to Date.now()/0/0, so
        // every imported track looked like it was added at import time
        // with zero play history, silently losing "Сначала старые/новые"
        // sort meaning and play stats rather than genuinely transferring
        // them. Carried through explicitly now.
        addedAt: t.addedAt || Date.now(),
        playCount: t.playCount || 0,
        lastPlayedAt: t.lastPlayedAt || 0,
        analysis: t.analysis && !t.analysis.failed ? t.analysis : null,
        // Patch 3.0: carries a split-off part's own bounds and group id
        // through export/import, same as every other per-track field here —
        // otherwise moving to a new patch folder would silently flatten
        // every split part back into looking like the whole original file.
        segment: t.segment || null,
        segmentGroupId: t.segmentGroupId || null
      })),
      settings: state.settings,
      eq: state.eq
    };
    const defaultName = `campmix-library-${new Date().toISOString().slice(0, 10)}`;
    const path = await window.campmix.chooseLibraryExportPath(defaultName);
    if (!path) return;
    await window.campmix.writeTextFile(path, JSON.stringify(manifest, null, 2));
    flashHint(`Библиотека экспортирована: ${state.tracks.length} трек(ов), ${state.moods.length} настроени(й).`);
  }

  async function importLibraryFile(overridePath) {
    const path = overridePath || (await window.campmix.chooseLibraryImportFile());
    if (!path) return;
    let manifest;
    try {
      manifest = JSON.parse(await window.campmix.readTextFile(path));
    } catch (err) {
      flashHint('Не удалось прочитать файл — повреждён или не в формате CampMix.');
      return;
    }
    if (!manifest || !Array.isArray(manifest.tracks) || !Array.isArray(manifest.moods)) {
      flashHint('Файл не похож на экспорт библиотеки CampMix.');
      return;
    }

    // Match moods by NAME, not id — default moods happen to share stable
    // ids across patches, but a renamed default or any custom mood only
    // matches reliably by name, and this way both cases go through one path.
    const moodIdByName = new Map();
    manifest.moods.forEach((m) => {
      if (!m || !m.name) return;
      const existing = state.moods.find((x) => x.name === m.name);
      if (existing) {
        moodIdByName.set(m.name, existing.id);
        return;
      }
      const hotkeyTaken = m.hotkey && state.moods.some((x) => x.hotkey === m.hotkey);
      const newMood = {
        id: crypto.randomUUID(),
        name: m.name,
        color: m.color || MOOD_COLORS[state.moods.length % MOOD_COLORS.length],
        hotkey: hotkeyTaken ? '' : (m.hotkey || ''),
        playbackMode: m.playbackMode === 'sequential' ? 'sequential' : 'random'
      };
      state.moods.push(newMood);
      moodIdByName.set(m.name, newMood.id);
    });

    // Patch 3.0: a split track's parts all share one filePath — matching an
    // incoming manifest entry to an existing library track by filePath ALONE
    // would silently collapse every part of a split file onto whichever part
    // happens to already exist first, instead of keeping them distinct. Bounds
    // (or their absence, for a normal whole-file track) are part of the match.
    const sameSegment = (a, b) => {
      const as = a && a.segment, bs = b && b.segment;
      if (!as && !bs) return true;
      if (!as || !bs) return false;
      return Math.abs(as.startSec - bs.startSec) < 0.05 && Math.abs(as.endSec - bs.endSec) < 0.05;
    };

    let added = 0;
    let updated = 0;
    let missing = 0;
    for (const t of manifest.tracks) {
      if (!t || !t.filePath) continue;
      const moodId = (t.moodName && moodIdByName.get(t.moodName)) || (state.moods[0] ? state.moods[0].id : null);
      const existing = state.tracks.find((x) => x.filePath === t.filePath && sameSegment(x, t));
      if (existing) {
        existing.moodId = moodId;
        if (t.hotkey) existing.hotkey = t.hotkey;
        if (typeof t.order === 'number') existing.order = t.order;
        // Patch 3.2, by direct user request: a track already in THIS library
        // (so its regular analysis is presumably fine) can still be missing
        // the newer intro-window numbers — most commonly because it was
        // itself imported here from an older patch before this field
        // existed. Catch it on every import pass, not just the first one.
        //
        // Bug-hunt finding (Patch 3.3, found while testing this exact import
        // path on the real library): autoAdvanceTrimSec (new in THIS patch —
        // see analyzeBuffer in analysis.js) is a BASIC-analysis field, not
        // part of the intro-window pass — a track missing only that field
        // needs a full re-run of analyzeBuffer() itself (enqueueAnalysis),
        // which the intro-only backfill below never touches. Checked first,
        // and exclusively, so a track missing BOTH fields doesn't also
        // trigger the cheaper intro-only path redundantly right after.
        if (existing.analysis && !existing.analysis.failed && existing.analysis.autoAdvanceTrimSec == null) {
          enqueueAnalysis(existing);
        } else if (existing.analysis && !existing.analysis.failed && (!existing.analysis.intro || existing.analysis.intro.tempoBpm === undefined)) {
          // Patch 3.6, bug-hunt finding (caught live testing auto-tempo-match
          // against the real imported library — tempoMatchInfo came back
          // null on every transition): a track that already has an intro
          // object from before tempoBpm existed passes `!existing.analysis.
          // intro` as false and skipped this backfill entirely, so it kept
          // that field permanently undefined forever, silently disabling
          // auto-tempo-match for every already-imported track. Same
          // strict-undefined check as elsewhere — a genuinely computed
          // `null` (no reliable beat in this track's opening) must NOT
          // re-trigger this every single import pass.
          enqueueExtendedAnalysisOnly(existing);
        }
        updated++;
        continue;
      }
      const fileThere = await window.campmix.fileExists(t.filePath);
      const track = {
        id: crypto.randomUUID(),
        filePath: t.filePath,
        name: t.name || t.filePath.split('/').pop(),
        moodId,
        order: typeof t.order === 'number' ? t.order : nextOrderForMood(moodId),
        hotkey: t.hotkey || '',
        addedAt: typeof t.addedAt === 'number' ? t.addedAt : Date.now(),
        playCount: typeof t.playCount === 'number' ? t.playCount : 0,
        lastPlayedAt: typeof t.lastPlayedAt === 'number' ? t.lastPlayedAt : 0,
        analysis: fileThere ? (t.analysis || null) : { failed: true, leadTrim: 0, tailTrim: 0, gainScalar: 1, duration: 0 },
        segment: t.segment || null,
        segmentGroupId: t.segmentGroupId || null
      };
      state.tracks.push(track);
      if (fileThere && !track.analysis) {
        enqueueAnalysis(track);
      } else if (fileThere && track.analysis && track.analysis.autoAdvanceTrimSec == null) {
        // Patch 3.3 bug-hunt finding — same reasoning as the `existing`
        // branch above: autoAdvanceTrimSec needs a full analyzeBuffer()
        // rerun, the intro-only path below can't compute it.
        enqueueAnalysis(track);
      } else if (fileThere && track.analysis && (!track.analysis.intro || track.analysis.intro.tempoBpm === undefined)) {
        // Patch 3.2: this is the actual "importing from an old patch" case
        // the request was about — the manifest carried real analysis (so
        // the basic numbers transfer as-is, no need to redo those), but it
        // predates the intro-window field entirely. Add just that.
        // Patch 3.6: also catches an intro object that predates tempoBpm
        // specifically — same reasoning as the `existing` branch above.
        enqueueExtendedAnalysisOnly(track);
      }
      if (!fileThere) missing++;
      added++;
    }

    if (manifest.settings) {
      state.settings = { ...state.settings, ...manifest.settings };
      // Patch 3.5, CRITICAL bug-hunt finding — this merge is the prime
      // suspect for how a real user's saved settings ended up holding
      // `neuroMode: true` together with `transitionType: 'auto'` (see
      // migrateNeuroMode's own comment for the full story and the exact
      // symptom this produced — a silent 30-second classic crossfade
      // while the neuro toggle still read as on). An imported manifest's
      // `settings` blob — from an older patch's export, or from before
      // this pairing was even an invariant — was applied here completely
      // unvalidated, and the self-heal in migrateNeuroMode only ever ran
      // at the NEXT app boot, not immediately after this import within
      // the same session. Running it right here means an import can't
      // leave the CURRENT session's live settings inconsistent even for
      // the time between now and the next restart.
      migrateNeuroMode(state.settings);
      syncLiveSettingsUI();
    }
    if (Array.isArray(manifest.eq) && manifest.eq.length === 5) applyEqValues(manifest.eq);

    persist();
    renderMoodEditor();
    renderMoodGrid();
    renderTrackTable();
    renderMixPicker();

    let msg = `Импорт: ${added} новых треков, ${updated} обновлено`;
    if (missing > 0) msg += `, ${missing} файлов не найдено на этом компьютере (нужно указать заново)`;
    flashHint(msg + '.');
  }

  // A bulk import can have up to ANALYSIS_CONCURRENCY analyses finishing in
  // close succession, each on its own tick — re-rendering the full library
  // table, mood grid and mix picker from scratch after every single one of
  // (potentially) 100+ tracks would visibly stutter the UI during a big
  // import. Coalesce them: whichever completions land within one short
  // window trigger a single batched re-render instead of one each.
  let libraryRerenderTimer = null;
  function scheduleLibraryRerender() {
    if (libraryRerenderTimer) return;
    libraryRerenderTimer = setTimeout(() => {
      libraryRerenderTimer = null;
      renderTrackTable();
      renderMoodGrid();
      renderMixPicker();
      renderMixOrderList();
    }, 120);
  }

  async function queueAnalysis(track) {
    try {
      const buffer = await window.CampMixAnalysis.decodeTrack(track.filePath, engine.ctx);
      const basic = window.CampMixAnalysis.analyzeBuffer(buffer);
      // Patch 3.2: the quick intro-window pass rides along on this SAME
      // decode (no second fetch/decode for the common case of a freshly
      // added track) — see analyzeBufferExtended in analysis.js.
      const { segStart, segEnd } = window.CampMixEngine.resolveSegmentBounds(track, buffer);
      const region = (segStart > 0 || segEnd < buffer.duration)
        ? window.CampMixAnalysis.sliceAudioBuffer(engine.ctx, buffer, segStart, segEnd)
        : buffer;
      basic.intro = window.CampMixAnalysis.analyzeBufferExtended(region, basic, { thorough: false });
      track.analysis = basic;
      scheduleExtendedAnalysisRefine(track.id);
    } catch (err) {
      console.error('Анализ не удался для', track.filePath, err);
      track.analysis = { leadTrim: 0, tailTrim: 0, gainScalar: 1, duration: 0, failed: true };
    }
    persist();
    scheduleLibraryRerender();
  }

  function renderMoodEditor() {
    const wrap = document.getElementById('moodEditor');
    wrap.innerHTML = '';
    state.moods.forEach((mood) => {
      const card = document.createElement('div');
      card.className = 'mood-edit-card';
      card.style.borderLeftColor = mood.color;
      card.innerHTML = `
        <input type="text" class="name-input" value="${escapeAttr(mood.name)}" />
        <div class="row">
          <label>Хотэкй</label>
          <input type="text" maxlength="1" class="hotkey-input" value="${escapeAttr(mood.hotkey || '')}" />
          <input type="color" class="color-input" value="${mood.color}" />
          <button class="row-delete" title="Удалить настроение">✕</button>
        </div>
        <div class="row">
          <label>Режим</label>
          <select class="mode-select">
            <option value="random"${mood.playbackMode !== 'sequential' ? ' selected' : ''}>Случайно</option>
            <option value="sequential"${mood.playbackMode === 'sequential' ? ' selected' : ''}>По порядку</option>
          </select>
        </div>
      `;
      card.querySelector('.name-input').addEventListener('change', (e) => {
        mood.name = e.target.value.trim() || mood.name;
        persist();
        renderMoodGrid();
        renderMixOrderList();
        renderLibraryMoodFilterOptions();
      });
      card.querySelector('.hotkey-input').addEventListener('change', (e) => {
        mood.hotkey = e.target.value.trim();
        persist();
        renderMoodGrid();
      });
      card.querySelector('.color-input').addEventListener('input', (e) => {
        mood.color = e.target.value;
        card.style.borderLeftColor = mood.color;
        persist();
        renderMoodGrid();
      });
      card.querySelector('.mode-select').addEventListener('change', (e) => {
        mood.playbackMode = e.target.value === 'sequential' ? 'sequential' : 'random';
        persist();
        renderMoodGrid();
        renderTrackTable();
      });
      card.querySelector('.row-delete').addEventListener('click', () => {
        if (!confirm(`Удалить настроение «${mood.name}»? Треки останутся, но потеряют это настроение.`)) return;
        state.moods = state.moods.filter((m) => m.id !== mood.id);
        state.tracks.forEach((t) => {
          if (t.moodId === mood.id) t.moodId = state.moods[0] ? state.moods[0].id : null;
        });
        persist();
        renderMoodEditor();
        renderMoodGrid();
        renderTrackTable();
        renderLibraryMoodFilterOptions();
      });
      wrap.appendChild(card);
    });

    const addBtn = document.createElement('button');
    addBtn.className = 'btn ghost small';
    addBtn.id = 'addMoodBtn';
    addBtn.textContent = '+ Настроение';
    addBtn.addEventListener('click', () => {
      const color = MOOD_COLORS[state.moods.length % MOOD_COLORS.length];
      state.moods.push({ id: crypto.randomUUID(), name: 'Новое настроение', color, hotkey: '', playbackMode: 'random' });
      persist();
      renderMoodEditor();
      renderMoodGrid();
      renderLibraryMoodFilterOptions();
    });
    wrap.appendChild(addBtn);

    renderLibraryMoodFilterOptions();
    renderBulkMoodOptions();
  }

  function renderLibraryMoodFilterOptions() {
    const sel = document.getElementById('libraryMoodFilter');
    const current = sel.value || 'all';
    sel.innerHTML = '<option value="all">Все настроения</option>';
    state.moods.forEach((m) => {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.name;
      sel.appendChild(opt);
    });
    if ([...sel.options].some((o) => o.value === current)) sel.value = current;
    else libraryMoodFilter = 'all';
  }

  function renderBulkMoodOptions() {
    const sel = document.getElementById('bulkMoodSelect');
    sel.innerHTML = '';
    state.moods.forEach((m) => {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.name;
      sel.appendChild(opt);
    });
  }

  function getVisibleTracks() {
    let list = state.tracks.slice();
    const q = libraryQuery.trim().toLowerCase();
    if (q) list = list.filter((t) => t.name.toLowerCase().includes(q));
    if (libraryMoodFilter !== 'all') list = list.filter((t) => t.moodId === libraryMoodFilter);

    const { key, dir } = state.librarySort;
    const mul = dir === 'asc' ? 1 : -1;
    list.sort((a, b) => {
      switch (key) {
        case 'name':
          return a.name.localeCompare(b.name, 'ru') * mul;
        case 'duration':
          return (((a.analysis && a.analysis.duration) || 0) - ((b.analysis && b.analysis.duration) || 0)) * mul;
        case 'mood': {
          const an = (moodById(a.moodId) || {}).name || '';
          const bn = (moodById(b.moodId) || {}).name || '';
          return an.localeCompare(bn, 'ru') * mul;
        }
        case 'order':
          return ((a.order ?? 0) - (b.order ?? 0)) * mul;
        case 'addedAt':
        default:
          return ((a.addedAt || 0) - (b.addedAt || 0)) * mul;
      }
    });
    return list;
  }

  function renderTrackTable() {
    document.getElementById('trackCount').textContent = state.tracks.length;
    const body = document.getElementById('trackTableBody');
    body.innerHTML = '';

    const visible = getVisibleTracks();
    const showOrderControls = libraryMoodFilter !== 'all' && state.librarySort.key === 'order';
    document.getElementById('positionColHeader').style.display = showOrderControls ? '' : 'none';

    const selectAll = document.getElementById('selectAllVisible');
    selectAll.checked = visible.length > 0 && visible.every((t) => selectedTrackIds.has(t.id));

    // Precomputed once per render (not per row) — a library with many split
    // tracks would otherwise pay an O(n) filter+sort for EVERY segment row,
    // turning what should be one pass over the table into an accidental
    // O(n²) on the segment-heavy case.
    const segmentGroups = new Map(); // groupId -> [track,...] sorted by startSec
    state.tracks.forEach((t) => {
      if (!t.segmentGroupId) return;
      if (!segmentGroups.has(t.segmentGroupId)) segmentGroups.set(t.segmentGroupId, []);
      segmentGroups.get(t.segmentGroupId).push(t);
    });
    segmentGroups.forEach((group) => group.sort((a, b) => a.segment.startSec - b.segment.startSec));

    visible.forEach((track, idx) => {
      const tr = document.createElement('tr');

      const selTd = document.createElement('td');
      const selCb = document.createElement('input');
      selCb.type = 'checkbox';
      selCb.checked = selectedTrackIds.has(track.id);
      selCb.addEventListener('change', () => {
        if (selCb.checked) selectedTrackIds.add(track.id);
        else selectedTrackIds.delete(track.id);
        renderTrackTable();
      });
      selTd.appendChild(selCb);

      const nameTd = document.createElement('td');
      nameTd.className = 'track-name-cell';
      if (track.segment) {
        const group = segmentGroups.get(track.segmentGroupId) || [track];
        const groupSize = group.length;
        // A group can end up with only one member left (e.g. its sibling was
        // removed via the ordinary bulk-delete, not the split editor's own
        // "collapse to a normal track" path on Save) — still plays and
        // exports correctly either way (segment bounds alone decide that),
        // but "часть 1/1" reads as a glitch rather than useful information,
        // so the badge only shows once there's actually more than one part.
        if (groupSize > 1) {
          const groupIdx = group.findIndex((t) => t.id === track.id);
          const badge = document.createElement('span');
          badge.className = 'segment-badge';
          badge.textContent = `часть ${groupIdx + 1}/${groupSize}`;
          badge.title = `${segFormatClock(track.segment.startSec)}–${segFormatClock(track.segment.endSec)} исходного файла`;
          nameTd.appendChild(badge);
        }
      }
      const nameInput = document.createElement('input');
      nameInput.type = 'text';
      nameInput.value = track.name;
      nameInput.title = 'Название трека — можно менять прямо здесь';
      nameInput.className = 'track-name-input';
      nameInput.addEventListener('change', () => {
        track.name = nameInput.value.trim() || track.name;
        persist();
        renderMoodGrid();
        renderMixOrderList();
      });
      nameTd.appendChild(nameInput);

      const moodTd = document.createElement('td');
      const sel = document.createElement('select');
      state.moods.forEach((m) => {
        const opt = document.createElement('option');
        opt.value = m.id;
        opt.textContent = m.name;
        if (track.moodId === m.id) opt.selected = true;
        sel.appendChild(opt);
      });
      sel.addEventListener('change', () => {
        track.moodId = sel.value;
        track.order = nextOrderForMood(sel.value);
        persist();
        renderMoodGrid();
        renderTrackTable();
      });
      moodTd.appendChild(sel);

      const posTd = document.createElement('td');
      posTd.style.display = showOrderControls ? '' : 'none';
      if (showOrderControls) {
        const posWrap = document.createElement('span');
        posWrap.className = 'order-controls';
        const upBtn = document.createElement('button');
        upBtn.textContent = '▲';
        upBtn.disabled = idx === 0;
        upBtn.addEventListener('click', () => {
          const neighbor = visible[idx - 1];
          const tmp = track.order;
          track.order = neighbor.order;
          neighbor.order = tmp;
          persist();
          renderTrackTable();
        });
        const downBtn = document.createElement('button');
        downBtn.textContent = '▼';
        downBtn.disabled = idx === visible.length - 1;
        downBtn.addEventListener('click', () => {
          const neighbor = visible[idx + 1];
          const tmp = track.order;
          track.order = neighbor.order;
          neighbor.order = tmp;
          persist();
          renderTrackTable();
        });
        posWrap.append(upBtn, downBtn);
        posTd.appendChild(posWrap);
      }

      const hotkeyTd = document.createElement('td');
      const hk = document.createElement('input');
      hk.className = 'hotkey-cell';
      hk.maxLength = 1;
      hk.value = track.hotkey || '';
      hk.title = 'Хотэкй для мгновенного запуска именно этого трека';
      hk.addEventListener('change', () => {
        const val = hk.value.trim();
        if (val) {
          const clash = state.tracks.find((t) => t.id !== track.id && (t.hotkey || '').toLowerCase() === val.toLowerCase());
          if (clash) flashHint(`Хотэкй «${val}» уже занят треком «${clash.name}» — сработает только первый найденный.`);
        }
        track.hotkey = val;
        persist();
      });
      hotkeyTd.appendChild(hk);

      const analysisTd = document.createElement('td');
      const badge = document.createElement('span');
      if (track.analysis && !track.analysis.failed) {
        badge.className = 'analysis-badge ready';
        // Patch 3.6, by direct user request — "показывать средний темп за
        // первые 10 секунд по каждому треку" (see estimateTempoBpm in
        // analysis.js): appended right onto the existing ready badge rather
        // than a whole new column, since it's the same "what did analysis
        // find" concern. Silently omitted when the track has no reliable
        // reading (an ambient/non-rhythmic opening — see the estimator's
        // own honest null case) rather than showing a fabricated number.
        const tempoBpm = track.analysis.intro && track.analysis.intro.tempoBpm;
        const tempoSuffix = tempoBpm ? ` · ~${Math.round(tempoBpm)} BPM` : '';
        badge.textContent = `готово · ${formatDuration(track.analysis.duration)}${tempoSuffix}`;
      } else if (track.analysis && track.analysis.failed) {
        badge.className = 'analysis-badge pending';
        badge.textContent = 'ошибка чтения';
      } else {
        badge.className = 'analysis-badge pending';
        badge.textContent = 'анализ…';
      }
      analysisTd.appendChild(badge);

      const previewTd = document.createElement('td');
      const canPreview = track.analysis && !track.analysis.failed;
      const isPreviewing = trackPreview.trackId === track.id;
      const previewBtn = document.createElement('button');
      previewBtn.className = 'preview-btn' + (isPreviewing ? ' playing' : '');
      previewBtn.textContent = isPreviewing ? '■' : '▶';
      previewBtn.title = canPreview
        ? (isPreviewing ? 'Остановить прослушивание' : 'Быстро прослушать трек')
        : 'Трек ещё не готов к прослушиванию';
      previewBtn.disabled = !canPreview;
      previewBtn.addEventListener('click', () => {
        trackPreview.toggle(track);
      });
      previewTd.appendChild(previewBtn);

      const splitTd = document.createElement('td');
      const splitBtn = document.createElement('button');
      splitBtn.className = 'row-split';
      splitBtn.textContent = '✂';
      splitBtn.title = track.segment ? 'Изменить разбивку этого трека на части' : 'Разделить трек на части / обрезать';
      splitBtn.disabled = !canPreview;
      splitBtn.addEventListener('click', () => openSegmentEditor(track));
      splitTd.appendChild(splitBtn);

      const delTd = document.createElement('td');
      const delBtn = document.createElement('button');
      delBtn.className = 'row-delete';
      delBtn.textContent = '✕';
      delBtn.addEventListener('click', () => {
        if (trackPreview.trackId === track.id) trackPreview.stop();
        state.tracks = state.tracks.filter((t) => t.id !== track.id);
        state.mixBuilder.trackIds = (state.mixBuilder.trackIds || []).filter((id) => id !== track.id);
        selectedTrackIds.delete(track.id);
        persist();
        renderTrackTable();
        renderMoodGrid();
        renderMixPicker();
        renderMixOrderList();
      });
      delTd.appendChild(delBtn);

      tr.append(selTd, nameTd, moodTd, posTd, hotkeyTd, analysisTd, previewTd, splitTd, delTd);
      body.appendChild(tr);
    });

    renderBulkBar();
  }

  function renderBulkBar() {
    const bar = document.getElementById('bulkActionBar');
    const count = selectedTrackIds.size;
    bar.style.display = count > 0 ? 'flex' : 'none';
    document.getElementById('bulkCount').textContent = `Выбрано: ${count}`;
  }

  // ----------------------------------------------------------------
  // Track splitting (Patch 3.0) — cuts one audio file into independently
  // playable/assignable parts, entirely inside the library data, without
  // ever touching the file on disk. Each part becomes its own ordinary
  // track (own id, mood, hotkey, order, analysis — see resolveSegmentBounds
  // in audioEngine.js for how every playback path keeps it inside its own
  // slice of the shared file) that just carries a `segment: {startSec,
  // endSec}` and a `segmentGroupId` shared with its siblings. Reopening the
  // editor on any part of an existing split reloads the whole group;
  // reopening it on a never-split track starts from one part spanning the
  // whole file. Parts don't have to be contiguous or cover the whole file —
  // a gap between two parts is exactly how "delete this stretch of audio
  // from the library" works, with nothing extra to build for it.
  // ----------------------------------------------------------------
  let segmentEditorState = null;

  function segFormatClock(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    const m = Math.floor(sec / 60);
    const s = (sec % 60).toFixed(1);
    return `${m}:${s.padStart(4, '0')}`;
  }

  async function openSegmentEditor(track) {
    const groupId = track.segmentGroupId;
    const siblings = groupId
      ? state.tracks.filter((t) => t.segmentGroupId === groupId).sort((a, b) => a.segment.startSec - b.segment.startSec)
      : [track];
    const sourceTrack = siblings[0];

    let buffer;
    try {
      buffer = await window.CampMixAnalysis.decodeTrack(sourceTrack.filePath, engine.ctx);
    } catch (err) {
      console.error('Не удалось открыть файл для разбивки:', sourceTrack.filePath, err);
      flashHint('Не удалось открыть файл — возможно, он был перемещён или удалён.');
      return;
    }

    const fullDuration = buffer.duration;
    const parts = groupId
      ? siblings.map((t) => ({ key: t.id, name: t.name, startSec: t.segment.startSec, endSec: t.segment.endSec, moodId: t.moodId }))
      : [{ key: track.id, name: track.name, startSec: 0, endSec: fullDuration, moodId: track.moodId }];

    segmentEditorState = { sourceTrack, groupId: groupId || crypto.randomUUID(), wasSplit: !!groupId, fullDuration, buffer, envelope: null, parts };
    renderSegmentEditor();
    document.getElementById('segmentModal').style.display = 'flex';
  }

  function segAddPart() {
    const st = segmentEditorState;
    if (!st || st.parts.length >= 20) return;
    const maxEnd = st.parts.reduce((m, p) => Math.max(m, p.endSec), 0);
    if (maxEnd < st.fullDuration - 0.6) {
      // Room left uncovered at the end — the new part claims it.
      st.parts.push({
        key: 'new-' + crypto.randomUUID(),
        name: `${st.sourceTrack.name} — часть ${st.parts.length + 1}`,
        startSec: maxEnd,
        endSec: st.fullDuration,
        moodId: st.sourceTrack.moodId
      });
    } else {
      // Nothing unclaimed — split the single longest existing part in half.
      let longest = st.parts[0];
      st.parts.forEach((p) => { if (p.endSec - p.startSec > longest.endSec - longest.startSec) longest = p; });
      const mid = (longest.startSec + longest.endSec) / 2;
      st.parts.push({ key: 'new-' + crypto.randomUUID(), name: `${st.sourceTrack.name} — часть ${st.parts.length + 1}`, startSec: mid, endSec: longest.endSec, moodId: longest.moodId });
      longest.endSec = mid;
    }
    renderSegmentEditor();
  }

  function segRemovePart(key) {
    const st = segmentEditorState;
    if (!st || st.parts.length <= 1) return;
    if (trackPreview.trackId === 'segpreview:' + key) trackPreview.stop();
    st.parts = st.parts.filter((p) => p.key !== key);
    renderSegmentEditor();
  }

  // Cheap downsampled RMS envelope for visual reference — computed once per
  // editor session (cached on segmentEditorState) rather than per redraw.
  // Patch 3.2 (per direct user feedback — "неудобно... нет ползунка на самом
  // отображении частот трека"): this used to be a REFERENCE ONLY, not a drag
  // surface — boundaries were set purely via the numeric fields below,
  // reasoned as "hit-testing a drag handle to the nearest sample would only
  // ever be approximate, and exact is worth more than convenient" for
  // cutting audio apart. That reasoning undersold what a direct-manipulation
  // handle is actually for: getting close FAST, with the numeric field still
  // right there for the final exact value — the two aren't in tension, a
  // real waveform editor offers both. See setupSegmentCanvasDrag below for
  // the drag handles, and the playhead block a few lines down for why
  // playback now draws on top of this same canvas too.
  function drawSegmentCanvas() {
    const st = segmentEditorState;
    const canvas = document.getElementById('segmentCanvas');
    if (!canvas || !st) return;
    const c2d = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    c2d.clearRect(0, 0, w, h);

    if (!st.envelope) {
      const ch0 = st.buffer.getChannelData(0);
      const buckets = 420;
      const step = Math.max(1, Math.floor(ch0.length / buckets));
      const env = new Float32Array(buckets);
      for (let i = 0; i < buckets; i++) {
        const start = i * step;
        const end = Math.min(ch0.length, start + step);
        let sum = 0;
        let n = 0;
        for (let s = start; s < end; s += 6) { sum += ch0[s] * ch0[s]; n++; }
        env[i] = n > 0 ? Math.sqrt(sum / n) : 0;
      }
      let max = 0.001;
      env.forEach((v) => { if (v > max) max = v; });
      st.envelope = Array.from(env, (v) => v / max);
    }

    const barW = w / st.envelope.length;
    c2d.fillStyle = 'rgba(0,240,255,0.16)';
    st.envelope.forEach((v, i) => {
      const barH = Math.max(1, v * (h - 8));
      c2d.fillRect(i * barW, (h - barH) / 2, Math.max(1, barW - 0.4), barH);
    });

    st.parts.forEach((p) => {
      const mood = moodById(p.moodId);
      const color = mood ? mood.color : '#8d93c4';
      const x0 = (p.startSec / st.fullDuration) * w;
      const x1 = (p.endSec / st.fullDuration) * w;
      c2d.fillStyle = color + '2e';
      c2d.fillRect(x0, 0, Math.max(1, x1 - x0), h);
      c2d.strokeStyle = color;
      c2d.lineWidth = 2;
      c2d.strokeRect(x0 + 1, 1, Math.max(1, x1 - x0 - 2), h - 2);

      // Patch 3.2: draggable grip handles at each boundary — see
      // setupSegmentCanvasDrag for the pointer logic these represent.
      [x0, x1].forEach((x) => {
        c2d.fillStyle = '#ffffff';
        c2d.fillRect(Math.max(0, x - 1.5), 0, 3, h);
        c2d.beginPath();
        c2d.arc(x, h / 2, 4, 0, Math.PI * 2);
        c2d.fill();
      });
    });

    // Patch 3.2 (per direct user feedback — "прослушивание должно и
    // визуально отображаться на отображении частот трека"): while a part of
    // THIS editor is previewing, show exactly where in the waveform playback
    // actually is right now — previously the only feedback was the small
    // ▶/■ icon on that part's row, with nothing on the waveform confirming
    // it or showing progress within the part.
    if (trackPreview.trackId && String(trackPreview.trackId).startsWith('segpreview:')) {
      const key = String(trackPreview.trackId).slice('segpreview:'.length);
      const p = st.parts.find((pp) => pp.key === key);
      if (p) {
        const progress = trackPreview.getProgress();
        const absTime = p.startSec + progress.currentTime;
        const x = (absTime / st.fullDuration) * w;
        c2d.strokeStyle = '#00f0ff';
        c2d.lineWidth = 2;
        c2d.beginPath();
        c2d.moveTo(x, 0);
        c2d.lineTo(x, h);
        c2d.stroke();
        c2d.fillStyle = '#00f0ff';
        c2d.beginPath();
        c2d.moveTo(x - 5, 0);
        c2d.lineTo(x + 5, 0);
        c2d.lineTo(x, 7);
        c2d.closePath();
        c2d.fill();
      }
    }
  }

  // Patch 3.2: hit-tests a pixel x-coordinate against every part's start/end
  // boundary, returning the nearest one within HIT_PX — used by both the
  // drag-start handler and the hover cursor below.
  function segmentHandleAt(st, w, xPx) {
    const HIT_PX = 9;
    let best = null;
    let bestDist = HIT_PX;
    st.parts.forEach((p) => {
      const x0 = (p.startSec / st.fullDuration) * w;
      const x1 = (p.endSec / st.fullDuration) * w;
      const d0 = Math.abs(xPx - x0);
      const d1 = Math.abs(xPx - x1);
      if (d0 < bestDist) { bestDist = d0; best = { partKey: p.key, edge: 'start' }; }
      if (d1 < bestDist) { bestDist = d1; best = { partKey: p.key, edge: 'end' }; }
    });
    return best;
  }

  // Live-updates just the one row's numeric fields + duration label after a
  // drag moves a boundary — cheaper than a full renderSegmentEditor() on
  // every pointermove, and avoids stealing focus/caret position from a field
  // the user might currently be typing into.
  function updateSegmentPartRowFields(p) {
    const idx = segmentEditorState.parts.indexOf(p);
    const list = document.getElementById('segmentPartsList');
    const row = list.children[idx];
    if (!row) return;
    const startInput = row.querySelector('.segment-part-start');
    const endInput = row.querySelector('.segment-part-end');
    const durEl = row.querySelector('.segment-part-dur');
    if (startInput && document.activeElement !== startInput) startInput.value = p.startSec.toFixed(1);
    if (endInput && document.activeElement !== endInput) endInput.value = p.endSec.toFixed(1);
    if (durEl) durEl.textContent = segFormatClock(Math.max(0, p.endSec - p.startSec));
  }

  let segmentDrag = null; // { partKey, edge } while a handle is actively held
  let segmentJustDragged = false; // swallows the click event a drag's own pointerup still fires

  // Patch 3.2: wires up BOTH new interactions on the same canvas — dragging
  // a boundary handle, and clicking anywhere else to preview from that exact
  // point (starting that part's preview if nothing is playing yet, or
  // seeking within it if it already is) — one coherent, direct-manipulation
  // surface instead of three separate, disconnected controls.
  function setupSegmentCanvasDrag() {
    const canvas = document.getElementById('segmentCanvas');
    if (!canvas) return;
    const pxFromEvent = (e) => {
      const rect = canvas.getBoundingClientRect();
      return (e.clientX - rect.left) * (canvas.width / rect.width);
    };
    canvas.addEventListener('pointerdown', (e) => {
      const st = segmentEditorState;
      if (!st) return;
      const handle = segmentHandleAt(st, canvas.width, pxFromEvent(e));
      if (!handle) return;
      segmentDrag = handle;
      canvas.setPointerCapture(e.pointerId);
      canvas.classList.add('dragging');
    });
    canvas.addEventListener('pointermove', (e) => {
      const st = segmentEditorState;
      if (!st) return;
      const xPx = pxFromEvent(e);
      if (!segmentDrag) {
        canvas.style.cursor = segmentHandleAt(st, canvas.width, xPx) ? 'ew-resize' : 'pointer';
        return;
      }
      const timeSec = Math.max(0, Math.min(st.fullDuration, (xPx / canvas.width) * st.fullDuration));
      const p = st.parts.find((pp) => pp.key === segmentDrag.partKey);
      if (!p) return;
      if (segmentDrag.edge === 'start') {
        p.startSec = Math.max(0, Math.min(timeSec, p.endSec - 0.3));
      } else {
        p.endSec = Math.min(st.fullDuration, Math.max(timeSec, p.startSec + 0.3));
      }
      drawSegmentCanvas();
      updateSegmentPartRowFields(p);
    });
    const endDrag = (e) => {
      if (!segmentDrag) return;
      segmentDrag = null;
      segmentJustDragged = true;
      canvas.classList.remove('dragging');
      try { canvas.releasePointerCapture(e.pointerId); } catch (err) { /* already released */ }
      renderSegmentEditor();
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);

    canvas.addEventListener('click', (e) => {
      if (segmentJustDragged) { segmentJustDragged = false; return; }
      const st = segmentEditorState;
      if (!st) return;
      const xPx = pxFromEvent(e);
      if (segmentHandleAt(st, canvas.width, xPx)) return; // a handle click is handled by the drag path above
      const timeSec = Math.max(0, Math.min(st.fullDuration, (xPx / canvas.width) * st.fullDuration));
      const part = st.parts.find((p) => timeSec >= p.startSec && timeSec <= p.endSec)
        || st.parts.slice().sort((a, b) => Math.abs(a.startSec - timeSec) - Math.abs(b.startSec - timeSec))[0];
      if (!part) return;
      const previewId = 'segpreview:' + part.key;
      if (trackPreview.trackId === previewId) {
        trackPreview.seek(Math.max(0, timeSec - part.startSec));
      } else {
        trackPreview.toggle({
          id: previewId,
          filePath: st.sourceTrack.filePath,
          name: part.name,
          analysis: st.sourceTrack.analysis || {},
          segment: { startSec: part.startSec, endSec: part.endSec }
        }).then(() => {
          if (trackPreview.trackId === previewId) trackPreview.seek(Math.max(0, timeSec - part.startSec));
        });
      }
      renderSegmentEditor();
    });
  }

  function renderSegmentEditor() {
    const st = segmentEditorState;
    if (!st) return;
    document.getElementById('segmentModalTitle').textContent = `✂ Разделить трек: ${st.sourceTrack.name}`;
    document.getElementById('segmentModalDuration').textContent = `Полная длительность файла: ${segFormatClock(st.fullDuration)} — части не обязаны идти подряд: промежуток между ними просто не попадёт ни в одну часть. Тяните белые метки прямо на дорожке, чтобы задать границы, или кликните в любом месте, чтобы прослушать с этой точки.`;
    drawSegmentCanvas();

    const list = document.getElementById('segmentPartsList');
    list.innerHTML = '';
    st.parts.forEach((p, idx) => {
      const mood = moodById(p.moodId);
      const row = document.createElement('div');
      row.className = 'segment-part-row';
      row.style.borderLeftColor = mood ? mood.color : 'var(--border)';
      const previewId = 'segpreview:' + p.key;
      const isPreviewing = trackPreview.trackId === previewId;
      row.innerHTML = `
        <div class="segment-part-head">
          <span class="segment-part-num">${idx + 1}</span>
          <input type="text" class="segment-part-name" value="${escapeAttr(p.name)}" />
          <button type="button" class="preview-btn small segment-part-preview${isPreviewing ? ' playing' : ''}" title="Прослушать эту часть">${isPreviewing ? '■' : '▶'}</button>
          <button type="button" class="row-delete segment-part-remove" title="Удалить эту часть" ${st.parts.length <= 1 ? 'disabled' : ''}>✕</button>
        </div>
        <div class="segment-part-fields">
          <label>Начало <input type="number" class="segment-part-start" min="0" step="0.1" value="${p.startSec.toFixed(1)}" /> с</label>
          <label>Конец <input type="number" class="segment-part-end" min="0" step="0.1" value="${p.endSec.toFixed(1)}" /> с</label>
          <label>Настроение <select class="segment-part-mood"></select></label>
          <span class="segment-part-dur">${segFormatClock(Math.max(0, p.endSec - p.startSec))}</span>
        </div>
      `;
      const moodSel = row.querySelector('.segment-part-mood');
      state.moods.forEach((m) => {
        const opt = document.createElement('option');
        opt.value = m.id;
        opt.textContent = m.name;
        if (p.moodId === m.id) opt.selected = true;
        moodSel.appendChild(opt);
      });
      moodSel.addEventListener('change', () => { p.moodId = moodSel.value; renderSegmentEditor(); });
      row.querySelector('.segment-part-name').addEventListener('change', (e) => { p.name = e.target.value.trim() || p.name; });
      row.querySelector('.segment-part-start').addEventListener('change', (e) => {
        p.startSec = Math.max(0, Math.min(parseFloat(e.target.value) || 0, p.endSec - 0.3));
        renderSegmentEditor();
      });
      row.querySelector('.segment-part-end').addEventListener('change', (e) => {
        p.endSec = Math.min(st.fullDuration, Math.max(parseFloat(e.target.value) || 0, p.startSec + 0.3));
        renderSegmentEditor();
      });
      row.querySelector('.segment-part-remove').addEventListener('click', () => segRemovePart(p.key));
      row.querySelector('.segment-part-preview').addEventListener('click', () => {
        trackPreview.toggle({
          id: previewId,
          filePath: st.sourceTrack.filePath,
          name: p.name,
          analysis: st.sourceTrack.analysis || {},
          segment: { startSec: p.startSec, endSec: p.endSec }
        });
      });
      list.appendChild(row);
    });
  }

  function closeSegmentEditor() {
    if (trackPreview.trackId && String(trackPreview.trackId).startsWith('segpreview:')) trackPreview.stop();
    // Bug-hunt (Patch 3.2): closing mid-drag (e.g. the overlay background is
    // clicked while a handle is still held) would otherwise leave segmentDrag
    // pointing at a part key from the editor session that's about to be
    // discarded — harmless once nulled, since every drag handler already
    // re-checks segmentEditorState itself, but nulled here too for a clean
    // state on the next open.
    segmentDrag = null;
    segmentEditorState = null;
    document.getElementById('segmentModal').style.display = 'none';
  }

  function saveSegmentEditor() {
    const st = segmentEditorState;
    if (!st) return;
    const parts = st.parts.slice().sort((a, b) => a.startSec - b.startSec);
    const multiPart = parts.length > 1;

    // Fresh, independent analysis per part, from a real sliced copy of the
    // buffer — never inherited/approximated from the source track's own
    // whole-file numbers. This is the entire point of splitting: two
    // different "songs" living in one file get two different, ACCURATE sets
    // of numbers (own loudness, own bass/treble balance, own silence trim).
    // Patch 3.2, by direct user request ("автоматический анализ должен
    // работать сразу после того как я обрезал треки в меню обрезки"): the
    // intro-window pass (analyzeBufferExtended) runs right here too, on the
    // SAME sliced buffer already being cut for the regular analysis —
    // trimming changes exactly the audio a transition would meet at this
    // part's own start, so the old whole-file-average numbers (or a stale
    // intro reading from before the cut) would describe a window that, after
    // this save, no longer exists.
    const newIds = [];
    const newTracks = parts.map((p, idx) => {
      const sliced = window.CampMixAnalysis.sliceAudioBuffer(engine.ctx, st.buffer, p.startSec, p.endSec);
      const analysis = window.CampMixAnalysis.analyzeBuffer(sliced);
      analysis.intro = window.CampMixAnalysis.analyzeBufferExtended(sliced, analysis, { thorough: false });
      const existing = state.tracks.find((t) => t.id === p.key);
      const id = existing ? existing.id : crypto.randomUUID();
      newIds.push(id);
      return {
        id,
        filePath: st.sourceTrack.filePath,
        name: p.name || `${st.sourceTrack.name} — часть ${idx + 1}`,
        moodId: p.moodId,
        order: existing ? existing.order : nextOrderForMood(p.moodId),
        hotkey: existing ? existing.hotkey : '',
        addedAt: existing ? existing.addedAt : (st.sourceTrack.addedAt || Date.now()),
        playCount: existing ? existing.playCount : 0,
        lastPlayedAt: existing ? existing.lastPlayedAt : 0,
        analysis,
        segment: multiPart ? { startSec: p.startSec, endSec: p.endSec } : null,
        segmentGroupId: multiPart ? st.groupId : null
      };
    });

    // A split action always fully SUPERSEDES whatever was there before —
    // every old sibling (or the single original whole-file track) is
    // replaced by the new part list in one shot, never left coexisting
    // alongside it.
    const oldIds = new Set(st.wasSplit
      ? state.tracks.filter((t) => t.segmentGroupId === st.groupId).map((t) => t.id)
      : [st.sourceTrack.id]);
    if (trackPreview.trackId && oldIds.has(trackPreview.trackId)) trackPreview.stop();
    state.tracks = state.tracks.filter((t) => !oldIds.has(t.id));
    state.mixBuilder.trackIds = (state.mixBuilder.trackIds || []).filter((id) => !oldIds.has(id));
    newTracks.forEach((t) => state.tracks.push(t));
    newIds.forEach((id) => scheduleExtendedAnalysisRefine(id));

    persist();
    closeSegmentEditor();
    renderTrackTable();
    renderMoodGrid();
    renderMixPicker();
    renderMixOrderList();
    flashHint(multiPart
      ? `«${st.sourceTrack.name}» разделён на ${parts.length} част(ей).`
      : `«${st.sourceTrack.name}» снова единым треком.`);
  }

  function setupSegmentModal() {
    document.getElementById('segmentAddPartBtn').addEventListener('click', segAddPart);
    document.getElementById('segmentSaveBtn').addEventListener('click', saveSegmentEditor);
    document.getElementById('segmentCancelBtn').addEventListener('click', closeSegmentEditor);
    document.getElementById('segmentModal').addEventListener('click', (e) => {
      if (e.target.id === 'segmentModal') closeSegmentEditor();
    });
    setupSegmentCanvasDrag();
  }

  // ----------------------------------------------------------------
  // Mix builder tab
  // ----------------------------------------------------------------
  function setupMixBuilderTab() {
    const crossfade = document.getElementById('mbCrossfade');
    const crossfadeLabel = document.getElementById('mbCrossfadeValue');
    crossfade.addEventListener('input', () => {
      state.mixBuilder.crossfadeSec = parseInt(crossfade.value, 10);
      crossfadeLabel.textContent = `${crossfade.value} с`;
      persist();
    });

    const trimStart = document.getElementById('mbTrimStart');
    const trimStartLabel = document.getElementById('mbTrimStartValue');
    trimStart.addEventListener('input', () => {
      state.mixBuilder.trimStartSec = parseFloat(trimStart.value);
      trimStartLabel.textContent = `${trimStart.value} с`;
      persist();
    });
    const trimEnd = document.getElementById('mbTrimEnd');
    const trimEndLabel = document.getElementById('mbTrimEndValue');
    trimEnd.addEventListener('input', () => {
      state.mixBuilder.trimEndSec = parseFloat(trimEnd.value);
      trimEndLabel.textContent = `${trimEnd.value} с`;
      persist();
    });

    const duration = document.getElementById('mbDuration');
    const durationLabel = document.getElementById('mbDurationValue');
    duration.addEventListener('input', () => {
      state.mixBuilder.targetMinutes = parseInt(duration.value, 10);
      durationLabel.textContent = formatMinutes(state.mixBuilder.targetMinutes);
      persist();
    });

    document.getElementById('mbFormat').addEventListener('change', (e) => {
      state.mixBuilder.format = e.target.value;
      document.getElementById('mbBitrateField').style.display = e.target.value === 'wav' || e.target.value === 'flac' ? 'none' : 'block';
      persist();
    });
    document.getElementById('mbBitrate').addEventListener('change', (e) => {
      state.mixBuilder.bitrate = parseInt(e.target.value, 10);
      persist();
    });

    const mbTransition = document.getElementById('mbTransitionType');
    // Patch 3.1: 'neuro' excluded here too — see the matching comment on
    // the Live pult's transitionSelect in setupLiveTab.
    Object.entries(TRANSITION_LABELS).forEach(([value, label]) => {
      if (value === 'neuro') return;
      const opt = document.createElement('option');
      opt.value = value;
      opt.textContent = label;
      mbTransition.appendChild(opt);
    });
    mbTransition.addEventListener('change', () => {
      state.mixBuilder.transitionType = mbTransition.value;
      state.mixBuilder.lastManualTransitionType = mbTransition.value;
      persist();
    });

    document.getElementById('mbNeuroModeToggle').addEventListener('change', (e) => {
      state.mixBuilder.neuroMode = e.target.checked;
      if (state.mixBuilder.neuroMode) {
        state.mixBuilder.lastManualTransitionType = state.mixBuilder.transitionType;
        state.mixBuilder.transitionType = 'neuro';
      } else {
        state.mixBuilder.transitionType = state.mixBuilder.lastManualTransitionType || 'auto';
      }
      syncMixSettingsUI();
      persist();
    });

    // Patch 3.6 — Mix Builder's own copy of the auto tempo-match toggle,
    // read by both the in-app preview (MixPreviewPlayer.start) and the
    // offline ffmpeg export (see buildAutoTempoFilters in lib/ffmpegRender.js).
    document.getElementById('mbAutoTempoToggle').addEventListener('change', (e) => {
      state.mixBuilder.autoTempoMatch = e.target.checked;
      persist();
    });

    document.getElementById('mbShuffleBtn').addEventListener('click', () => {
      const ids = state.mixBuilder.trackIds.slice();
      for (let i = ids.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [ids[i], ids[j]] = [ids[j], ids[i]];
      }
      state.mixBuilder.trackIds = ids;
      persist();
      renderMixOrderList();
    });

    document.getElementById('mbResetBtn').addEventListener('click', () => {
      if ((state.mixBuilder.trackIds || []).length === 0) return;
      if (!confirm('Снять выбор всех треков в бесконечном миксе?')) return;
      state.mixBuilder.trackIds = [];
      persist();
      renderMixPicker();
      renderMixOrderList();
    });

    document.getElementById('mbPreviewBtn').addEventListener('click', togglePreview);
    document.getElementById('mbExportBtn').addEventListener('click', startExport);

    window.campmix.onRenderProgress((progress) => updateExportProgress(progress));
  }

  function syncMixSettingsUI() {
    document.getElementById('mbCrossfade').value = state.mixBuilder.crossfadeSec;
    document.getElementById('mbCrossfadeValue').textContent = `${state.mixBuilder.crossfadeSec} с`;
    document.getElementById('mbTrimStart').value = state.mixBuilder.trimStartSec || 0;
    document.getElementById('mbTrimStartValue').textContent = `${state.mixBuilder.trimStartSec || 0} с`;
    document.getElementById('mbTrimEnd').value = state.mixBuilder.trimEndSec || 0;
    document.getElementById('mbTrimEndValue').textContent = `${state.mixBuilder.trimEndSec || 0} с`;
    document.getElementById('mbDuration').value = state.mixBuilder.targetMinutes;
    document.getElementById('mbDurationValue').textContent = formatMinutes(state.mixBuilder.targetMinutes);
    document.getElementById('mbFormat').value = state.mixBuilder.format;
    document.getElementById('mbBitrate').value = String(state.mixBuilder.bitrate);
    document.getElementById('mbBitrateField').style.display = state.mixBuilder.format === 'wav' || state.mixBuilder.format === 'flac' ? 'none' : 'block';
    const mbTransition = document.getElementById('mbTransitionType');
    mbTransition.value = state.mixBuilder.neuroMode ? state.mixBuilder.lastManualTransitionType : state.mixBuilder.transitionType;

    const neuroOn = !!state.mixBuilder.neuroMode;
    document.getElementById('mbNeuroModeToggle').checked = neuroOn;
    document.getElementById('mbCrossfade').disabled = neuroOn;
    mbTransition.disabled = neuroOn;

    document.getElementById('mbAutoTempoToggle').checked = !!state.mixBuilder.autoTempoMatch;
  }

  function renderMixPicker() {
    const wrap = document.getElementById('mbPicker');
    wrap.innerHTML = '';
    if (state.tracks.length === 0) {
      wrap.innerHTML = '<div style="color:var(--muted);font-size:12.5px">Сначала добавьте треки во вкладке «Библиотека»</div>';
    }
    state.tracks.forEach((track) => {
      const mood = moodById(track.moodId);
      const row = document.createElement('label');
      row.className = 'mb-picker-row';
      const checked = (state.mixBuilder.trackIds || []).includes(track.id);
      const canPreview = track.analysis && !track.analysis.failed;
      const isPreviewing = trackPreview.trackId === track.id;
      row.innerHTML = `
        <input type="checkbox" ${checked ? 'checked' : ''} />
        <span class="mb-mood-dot" style="background:${mood ? mood.color : '#666'}" title="${mood ? escapeAttr(mood.name) : 'Без настроения'}"></span>
        <span class="mb-picker-name">${escapeHtml(track.name)}</span>
        <span class="mb-picker-mood">${mood ? escapeHtml(mood.name) : ''}</span>
        <button type="button" class="preview-btn small${isPreviewing ? ' playing' : ''}" ${canPreview ? '' : 'disabled'} title="${canPreview ? 'Пробно прослушать' : 'Трек ещё не готов'}">${isPreviewing ? '■' : '▶'}</button>
      `;
      row.querySelector('input').addEventListener('change', (e) => {
        const ids = new Set(state.mixBuilder.trackIds || []);
        if (e.target.checked) ids.add(track.id);
        else ids.delete(track.id);
        state.mixBuilder.trackIds = Array.from(ids);
        persist();
        renderMixOrderList();
      });
      row.querySelector('.preview-btn').addEventListener('click', (e) => {
        e.preventDefault(); // this control lives inside a <label> wrapping the checkbox — don't also toggle it
        trackPreview.toggle(track);
      });
      wrap.appendChild(row);
    });
  }

  function renderMixOrderList() {
    const list = document.getElementById('mbOrderList');
    list.innerHTML = '';
    const ids = state.mixBuilder.trackIds || [];
    ids.forEach((id, idx) => {
      const track = trackById(id);
      if (!track) return;
      const mood = moodById(track.moodId);
      const li = document.createElement('li');
      const posNum = document.createElement('span');
      posNum.className = 'mb-order-num';
      posNum.textContent = String(idx + 1);
      const dot = document.createElement('span');
      dot.className = 'mb-mood-dot';
      dot.style.background = mood ? mood.color : '#666';
      dot.title = mood ? mood.name : 'Без настроения';
      const name = document.createElement('span');
      name.className = 'mb-order-name';
      name.textContent = track.name;
      const moodLabel = document.createElement('span');
      moodLabel.className = 'mb-picker-mood';
      moodLabel.textContent = mood ? mood.name : '';
      const controls = document.createElement('span');
      controls.className = 'order-controls';
      controls.innerHTML = `
        <button data-act="up" ${idx === 0 ? 'disabled' : ''}>▲</button>
        <button data-act="down" ${idx === ids.length - 1 ? 'disabled' : ''}>▼</button>
        <button data-act="remove">✕</button>
      `;
      controls.querySelector('[data-act=up]')?.addEventListener('click', () => {
        [ids[idx - 1], ids[idx]] = [ids[idx], ids[idx - 1]];
        persist();
        renderMixOrderList();
      });
      controls.querySelector('[data-act=down]')?.addEventListener('click', () => {
        [ids[idx + 1], ids[idx]] = [ids[idx], ids[idx + 1]];
        persist();
        renderMixOrderList();
      });
      controls.querySelector('[data-act=remove]').addEventListener('click', () => {
        state.mixBuilder.trackIds = ids.filter((x) => x !== id);
        persist();
        renderMixPicker();
        renderMixOrderList();
      });
      li.append(posNum, dot, name, moodLabel, controls);
      list.appendChild(li);
    });

    const resolved = ids.map(trackById).filter(Boolean);
    const pending = resolved.filter((t) => !t.analysis);
    const failed = resolved.filter((t) => t.analysis && t.analysis.failed);
    const ready = ids.length > 0 && pending.length === 0 && failed.length === 0;
    document.getElementById('mbPreviewBtn').disabled = !ready;
    document.getElementById('mbExportBtn').disabled = !ready;

    const hint = document.getElementById('mbReadyHint');
    if (ids.length === 0) hint.textContent = '';
    else if (pending.length > 0) hint.textContent = `Ждём анализ: ${pending.length} трек(ов)…`;
    else if (failed.length > 0) hint.textContent = `Не читаются и мешают миксу: ${failed.map((t) => t.name).join(', ')}`;
    else hint.textContent = '';
  }

  async function togglePreview() {
    const btn = document.getElementById('mbPreviewBtn');
    if (mixPreview.playing) {
      mixPreview.stop();
      btn.textContent = '▶ Прослушать бесконечный микс';
      updateNowPlaying(null, null);
      updateMixPreviewScrubberVisibility();
      return;
    }
    const ids = state.mixBuilder.trackIds || [];
    const tracks = ids.map(trackById).filter(Boolean);
    if (tracks.length === 0) return;
    try {
      liveSeq.stop();
      await engine.resume();
      // Patch 3.5, CRITICAL bug-hunt finding — same fix as LiveSequencer
      //._play in audioEngine.js (see its own comment for the full story):
      // derive the effective transition type from neuroMode right here
      // instead of trusting state.mixBuilder.transitionType to already
      // agree with it.
      const mbEffectiveType = state.mixBuilder.neuroMode ? 'neuro' : state.mixBuilder.transitionType;
      await mixPreview.start(tracks, state.mixBuilder.crossfadeSec, mbEffectiveType, state.mixBuilder.trimStartSec, state.mixBuilder.trimEndSec, state.mixBuilder.autoTempoMatch);
    } catch (err) {
      console.error('Не удалось запустить предпрослушивание:', err);
      flashHint('Не получилось запустить предпрослушивание микса.');
    }
    // mixPreview may have given up internally (e.g. every track failed to
    // decode) — reflect its real state rather than assuming success.
    btn.textContent = mixPreview.playing ? '■ Остановить прослушивание' : '▶ Прослушать бесконечный микс';
    if (!mixPreview.playing) updateNowPlaying(null, null);
    if (mixPreview.playing) renderMixPreviewMarkers();
    updateMixPreviewScrubberVisibility();
  }

  // ----------------------------------------------------------------
  // Mix Builder preview scrubber — an approximate cumulative timeline (see
  // MixPreviewPlayer.getTimeline's own comment for why it's approximate),
  // with a marker at every track boundary so the whole selected sequence
  // can be scrubbed and jumped straight to any upcoming transition, not
  // just watched play through start to finish.
  // ----------------------------------------------------------------
  function renderMixPreviewMarkers() {
    const track = document.getElementById('mbPreviewTrack');
    track.querySelectorAll('.mb-preview-marker').forEach((el) => el.remove());
    const { segments, totalDuration } = mixPreview.getTimeline();
    if (totalDuration <= 0) return;
    segments.forEach((seg, i) => {
      if (i === 0) return; // the very start isn't a "transition"
      const marker = document.createElement('div');
      marker.className = 'mb-preview-marker';
      marker.style.left = `${(seg.start / totalDuration) * 100}%`;
      marker.title = seg.name;
      track.appendChild(marker);
    });
  }

  function updateMixPreviewScrubberVisibility() {
    document.getElementById('mbPreviewScrubber').hidden = !mixPreview.playing;
  }

  let mixPreviewScrubDragging = false;
  function setupMixPreviewScrubber() {
    const trackEl = document.getElementById('mbPreviewTrack');

    function seekFromClientX(clientX) {
      const rect = trackEl.getBoundingClientRect();
      const frac = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      const { totalDuration } = mixPreview.getTimeline();
      mixPreview.seekTo(frac * totalDuration);
    }
    trackEl.addEventListener('pointerdown', (e) => {
      mixPreviewScrubDragging = true;
      seekFromClientX(e.clientX);
    });
    window.addEventListener('pointermove', (e) => {
      if (mixPreviewScrubDragging) seekFromClientX(e.clientX);
    });
    window.addEventListener('pointerup', () => { mixPreviewScrubDragging = false; });
  }

  function tickMixPreviewScrubber() {
    if (!mixPreview.playing || mixPreviewScrubDragging) return;
    const fillEl = document.getElementById('mbPreviewFill');
    const curEl = document.getElementById('mbPreviewTimeCur');
    const totalEl = document.getElementById('mbPreviewTimeTotal');
    const { currentTime, totalDuration } = mixPreview.getProgress();
    curEl.textContent = formatClock(currentTime);
    totalEl.textContent = formatClock(totalDuration);
    fillEl.style.width = totalDuration > 0 ? `${Math.min(100, (currentTime / totalDuration) * 100)}%` : '0%';
  }

  // Patch 3.2: redraws the split-editor's waveform only while that modal is
  // actually open AND something from it is previewing — cheap the rest of
  // the time (a single `if` and nothing else), same cadence as every other
  // live readout in this loop.
  function tickSegmentPlayhead() {
    if (!segmentEditorState) return;
    if (trackPreview.trackId && String(trackPreview.trackId).startsWith('segpreview:')) {
      drawSegmentCanvas();
    }
  }

  function startUiPollLoop() {
    setInterval(() => {
      tickTransitionTimer();
      tickNowPlayingProgress();
      tickSpeedControl();
      tickPreviewBar();
      tickMixPreviewScrubber();
      updateHudStrip();
      tickSegmentPlayhead();
    }, 100);
  }

  // ----------------------------------------------------------------
  // Cyberpunk HUD status strip (Patch 3.0) — a permanent, live readout
  // fixed to the bottom of the app (engine state, sample rate, which
  // transition type actually just played, how many tracks are in the
  // library). Doubles as a small debugging aid — "what type did auto
  // actually pick just now" used to only be answerable via
  // window.CampMixDebug.engine.current in devtools; this surfaces the same
  // live number on screen, permanently, for every transition (neuro
  // included) — not just decoration, genuinely useful feedback.
  // ----------------------------------------------------------------
  function updateHudStrip() {
    const dot = document.getElementById('hudEngineDot');
    const stateEl = document.getElementById('hudEngineState');
    const rateEl = document.getElementById('hudSampleRate');
    const transEl = document.getElementById('hudTransition');
    const countEl = document.getElementById('hudTrackCount');
    if (!dot) return;

    const running = engine.ctx.state === 'running' && !!engine.current;
    dot.classList.toggle('live', running);
    stateEl.textContent = running ? 'ENGINE: LIVE' : (engine.ctx.state === 'running' ? 'ENGINE: IDLE' : 'ENGINE: SUSPENDED');
    rateEl.textContent = `${engine.ctx.sampleRate} Hz`;

    if (engine.current) {
      // Patch 3.4: neuroDisplayName now resolves BOTH neuro and non-neuro
      // cases uniformly (see its own comment) — no need to duplicate the
      // classic-type lookup here separately any more.
      const isNeuro = engine.current.transitionType === 'neuro';
      const type = neuroDisplayName(engine.current, true);
      transEl.textContent = `ПЕРЕХОД: ${type}`;
      transEl.classList.toggle('neuro-active', isNeuro && !engine.current.neuroDefers);
    } else {
      transEl.textContent = 'ПЕРЕХОД: —';
      transEl.classList.remove('neuro-active');
    }
    countEl.textContent = `${state.tracks.length} трек(ов)`;
  }

  let exportInFlight = false;
  async function startExport() {
    if (exportInFlight) return;
    const ids = state.mixBuilder.trackIds || [];
    const tracks = ids.map(trackById).filter(Boolean);
    if (tracks.length === 0) return;

    exportInFlight = true;
    const exportBtn = document.getElementById('mbExportBtn');
    const previewBtn = document.getElementById('mbPreviewBtn');
    exportBtn.disabled = true;

    let outPath;
    try {
      outPath = await window.campmix.chooseExportFile({
        defaultName: 'campmix-loop',
        format: state.mixBuilder.format
      });
    } finally {
      exportInFlight = false;
    }
    if (!outPath) {
      exportBtn.disabled = false;
      return;
    }

    exportInFlight = true;
    exportBtn.disabled = true;
    previewBtn.disabled = true;
    document.getElementById('mbProgress').style.display = 'block';
    document.getElementById('mbResult').textContent = '';
    updateExportProgress({ stage: 'normalize', percent: 0 });

    let result;
    try {
      result = await window.campmix.renderInfiniteMix({
        tracks: tracks.map((t) => ({
          id: t.id,
          filePath: t.filePath,
          // Patch 3.0: a split-off part must only ever render its own slice
          // of the source file, not the whole thing — see buildCrossfadeChain
          // in lib/ffmpegRender.js for the matching atrim pre-pass.
          segmentStartSec: t.segment ? t.segment.startSec : undefined,
          segmentEndSec: t.segment ? t.segment.endSec : undefined,
          // Patch 3.1: the main process has no Web Audio API of its own — it
          // can't decode/analyze audio the way the renderer already did once
          // for every track in the library. Rather than re-implementing that
          // analysis a second time in ffmpeg-filter terms, the ALREADY-
          // COMPUTED real numbers just ride along with the export request —
          // this is what lets neuro mode make a genuinely per-pair decision
          // offline (see the "neuro mode in the export pipeline" section of
          // ПАТЧ_3.1_ПОЛНОЕ_ОПИСАНИЕ.md), from the exact same measurements
          // live playback would have used, not a separate/approximate pass.
          analysis: t.analysis ? {
            bassEnergy: t.analysis.bassEnergy || 0,
            midEnergy: t.analysis.midEnergy ?? 0.3,
            trebleEnergy: t.analysis.trebleEnergy || 0,
            gainScalar: t.analysis.gainScalar || 1,
            crestFactor: t.analysis.crestFactor ?? 0.4,
            stereoWidth: t.analysis.stereoWidth || 0,
            // Patch 3.2: the intro-window reading, when this track has one
            // (see analyzeBufferExtended in analysis.js) — same reasoning as
            // the rest of this object, ridden along rather than
            // re-approximated offline; null when not yet analyzed, same as
            // the live engine's own fallback.
            intro: t.analysis.intro ? {
              bassEnergy: t.analysis.intro.bassEnergy,
              midEnergy: t.analysis.intro.midEnergy,
              trebleEnergy: t.analysis.intro.trebleEnergy,
              gainScalar: t.analysis.intro.gainScalar,
              crestFactor: t.analysis.intro.crestFactor,
              stereoWidth: t.analysis.intro.stereoWidth,
              rampSec: t.analysis.intro.rampSec,
              onsetDensity: t.analysis.intro.onsetDensity,
              // Patch 3.6 — rides along the same way every other intro.*
              // field already does, for the offline auto-tempo-match ramp
              // (see buildTempoRampFilter in lib/ffmpegRender.js).
              tempoBpm: t.analysis.intro.tempoBpm
            } : null
          } : null
        })),
        crossfadeSec: state.mixBuilder.crossfadeSec,
        targetMinutes: state.mixBuilder.targetMinutes,
        format: state.mixBuilder.format,
        bitrate: state.mixBuilder.bitrate,
        // Patch 3.5, CRITICAL bug-hunt finding — same fix as
        // LiveSequencer._play/mixPreview.start above: derive the
        // effective type from neuroMode here too, so an offline export
        // can't silently fall back to a full, uncapped classic crossfade
        // (state.mixBuilder.crossfadeSec, up to 40s) while neuroMode
        // still reads as on.
        transitionType: state.mixBuilder.neuroMode ? 'neuro' : state.mixBuilder.transitionType,
        neuroMode: !!state.mixBuilder.neuroMode,
        trimStartSec: state.mixBuilder.trimStartSec,
        trimEndSec: state.mixBuilder.trimEndSec,
        autoTempoMatch: !!state.mixBuilder.autoTempoMatch,
        outPath
      });
    } catch (err) {
      result = { ok: false, error: (err && err.message) || String(err) };
    }

    exportInFlight = false;
    exportBtn.disabled = false;
    previewBtn.disabled = false;

    if (result.ok) {
      document.getElementById('mbProgressFill').style.width = '100%';
      document.getElementById('mbProgressLabel').textContent = 'Готово';
      document.getElementById('mbResult').textContent = `Сохранено: ${result.outPath}`;
    } else {
      document.getElementById('mbProgressLabel').textContent = 'Ошибка';
      document.getElementById('mbResult').textContent = `Не получилось: ${result.error}`;
    }
  }

  const STAGE_LABELS = {
    normalize: 'Готовим треки (тишина/громкость)',
    mixing: 'Склеиваем переходы',
    looping: 'Замыкаем бесшовную петлю',
    exporting: 'Рендерим итоговый файл'
  };
  const STAGE_WEIGHT = { normalize: 0.25, mixing: 0.25, looping: 0.1, exporting: 0.4 };
  const STAGE_ORDER = ['normalize', 'mixing', 'looping', 'exporting'];

  function updateExportProgress(progress) {
    const fill = document.getElementById('mbProgressFill');
    const label = document.getElementById('mbProgressLabel');
    label.textContent = STAGE_LABELS[progress.stage] || 'Обработка…';

    let cumulative = 0;
    for (const s of STAGE_ORDER) {
      if (s === progress.stage) break;
      cumulative += STAGE_WEIGHT[s];
    }
    const stagePct = (progress.percent || 0) / 100;
    const total = (cumulative + stagePct * STAGE_WEIGHT[progress.stage]) * 100;
    fill.style.width = `${Math.min(100, Math.max(0, total))}%`;
  }

  // ----------------------------------------------------------------
  // Helpers
  // ----------------------------------------------------------------
  function formatDuration(sec) {
    if (!sec || !isFinite(sec)) return '—';
    const m = Math.floor(sec / 60);
    const s = Math.round(sec % 60);
    return `${m}:${String(s).padStart(2, '0')}`;
  }
  function formatMinutes(m) {
    if (m < 60) return `${m} мин`;
    const h = Math.floor(m / 60);
    const rem = m % 60;
    return rem ? `${h} ч ${rem} мин` : `${h} ч`;
  }
  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function escapeAttr(str) {
    return escapeHtml(str);
  }
  function shade(hex, percent) {
    const num = parseInt(hex.replace('#', ''), 16);
    let r = (num >> 16) + Math.round((percent / 100) * 255);
    let g = ((num >> 8) & 0x00ff) + Math.round((percent / 100) * 255);
    let b = (num & 0x0000ff) + Math.round((percent / 100) * 255);
    r = Math.min(255, Math.max(0, r));
    g = Math.min(255, Math.max(0, g));
    b = Math.min(255, Math.max(0, b));
    return `#${((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1)}`;
  }

  // Internal debug hook (dev-only): lets a test script drive the app without
  // clicking through native OS dialogs. Harmless to leave in for a local
  // desktop app — no network exposure, no user-facing UI.
  window.CampMixDebug = {
    getState: () => state,
    addTracks,
    triggerMood,
    playTrackDirectly,
    openMoodDetail,
    renderTrackTable,
    renderQuickLaunch,
    exportLibrary,
    importLibraryFile,
    openSegmentEditor,
    saveSegmentEditor,
    closeSegmentEditor,
    getSegmentEditorState: () => segmentEditorState,
    engine,
    liveSeq,
    mixPreview,
    trackPreview
  };

  boot();
})();
