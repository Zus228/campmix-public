(function () {
  'use strict';

  const core = window.CampMixCore;
  const element = id => document.getElementById(id);
  const durationText = seconds => {
    if (seconds < 1) return (Math.round(seconds * 100) / 100).toLocaleString('ru-RU') + ' с';
    const total = Math.round(seconds);
    return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0');
  };
  const secondsValue = seconds => Number(seconds.toFixed(3));
  const inputMinutes = core.INPUT_SECONDS / 60;
  const mixMinutes = core.MIX_SECONDS / 60;
  const inputMiB = core.INPUT_BYTES / (1024 * 1024);
  const guide = `Добавь две дорожки. До ${inputMinutes} минут и ${inputMiB} МиБ на файл. Микс до ${mixMinutes} минут.`;

  const status = element('status');
  const fade = element('fade');
  const curve = element('curve');
  const renderButton = element('render');
  const progress = element('progress');
  const mixAudio = element('mix-audio');
  const mixWave = element('wave-mix');
  const emptyResult = element('empty-result');
  const resultDuration = element('mix-duration');
  const download = element('download');
  const tracks = ['a', 'b'].map(key => ({
    file: element('file-' + key),
    name: element('name-' + key),
    duration: element('duration-' + key),
    wave: element('wave-' + key),
    audio: element('audio-' + key),
    start: element('start-' + key),
    end: element('end-' + key),
    tint: key === 'a' ? '#7ce9f9' : '#dbadff',
    label: key === 'a' ? 'Первая дорожка' : 'Вторая дорожка',
    buffer: null,
    peaks: null,
    url: null,
    loading: false
  }));
  const [trackA, trackB] = tracks;

  let decoder;
  let mix = null;
  let revision = 0;
  let rendering = false;
  let requestedRedraw = false;

  function feedback(text, kind = '') {
    status.textContent = text;
    status.dataset.kind = kind;
  }

  function buildPlan() {
    const ending = track => track.end.value === track.end.max
      ? track.buffer.duration : track.end.valueAsNumber;
    return core.plan(trackA.buffer, trackB.buffer, {
      startA: trackA.start.valueAsNumber, endA: ending(trackA),
      startB: trackB.start.valueAsNumber, endB: ending(trackB),
      fade: fade.valueAsNumber, curve: curve.value
    });
  }

  function describeCurrent() {
    renderButton.disabled = true;
    if (rendering) return;
    if (tracks.some(track => track.loading)) {
      feedback('Читаю аудиофайлы…');
      return;
    }
    if (tracks.some(track => !track.buffer)) {
      feedback(guide);
      return;
    }
    try {
      const plan = buildPlan();
      renderButton.disabled = false;
      feedback('Дорожки готовы. Длительность микса — ' + durationText(plan.frames / plan.rate) + '.');
    } catch (error) {
      feedback(error.message, 'error');
    }
  }

  function closeAudio(audio) {
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  }

  function clearResult() {
    revision += 1;
    rendering = false;
    renderButton.textContent = 'Подготовить микс';
    if (mix) {
      closeAudio(mixAudio);
      URL.revokeObjectURL(mix.url);
      mix = null;
    }
    mixAudio.hidden = true;
    mixWave.classList.remove('can-scrub');
    emptyResult.hidden = false;
    download.hidden = true;
    download.removeAttribute('href');
    resultDuration.textContent = '';
    progress.hidden = true;
    redraw();
  }

  function currentDecoder() {
    if (!decoder) {
      const OfflineDecoder = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      const LiveDecoder = window.AudioContext || window.webkitAudioContext;
      if (OfflineDecoder) decoder = new OfflineDecoder(1, 1, 44100);
      else if (LiveDecoder) decoder = new LiveDecoder({ sampleRate: 44100 });
      else throw new Error('Браузер не поддерживает обработку аудио. Открой CampMix Mini в другом браузере.');
    }
    return decoder;
  }

  function metadata(url) {
    return new Promise((resolve, reject) => {
      const audio = new Audio();
      function finish(error) {
        clearTimeout(timeout);
        const duration = audio.duration;
        audio.onloadedmetadata = null;
        audio.onerror = null;
        closeAudio(audio);
        if (error) reject(new Error(error));
        else resolve(duration);
      }
      const timeout = setTimeout(() => finish('Не удалось прочитать длительность файла.'), 10000);
      audio.preload = 'metadata';
      audio.onloadedmetadata = () => finish();
      audio.onerror = () => finish('Формат не открылся. Попробуй WAV, MP3 или M4A.');
      audio.src = url;
      audio.load();
    });
  }

  function extractPeaks(buffer) {
    const channels = Array.from({length: buffer.numberOfChannels}, (_, index) => buffer.getChannelData(index));
    const bins = Math.min(360, buffer.length);
    const peaks = new Float32Array(bins);
    for (let index = 0; index < bins; index++) {
      const from = Math.floor(index * buffer.length / bins);
      const to = Math.floor((index + 1) * buffer.length / bins);
      const step = Math.max(1, Math.floor((to - from) / 96));
      for (const samples of channels) {
        for (let frame = from; frame < to; frame += step) {
          peaks[index] = Math.max(peaks[index], Math.min(1, Math.abs(samples[frame])));
        }
      }
    }
    return peaks;
  }

  async function chooseFile(track) {
    const file = track.file.files?.[0];
    if (!file) return;
    track.file.value = '';
    if (track.loading) return;
    if (file.size > core.INPUT_BYTES || file.size === 0) {
      feedback(`${track.label} должна быть непустым аудиофайлом до ${inputMiB} МиБ.`, 'error');
      return;
    }

    clearResult();
    track.loading = true;
    track.file.disabled = true;
    track.name.textContent = 'Читаю ' + file.name + '…';
    describeCurrent();
    const objectURL = URL.createObjectURL(file);
    let failed;

    try {
      const duration = await metadata(objectURL);
      if (!Number.isFinite(duration) || duration <= 0 || duration > core.INPUT_SECONDS + 0.02) {
        throw new Error(`Длительность дорожки должна быть больше нуля и не больше ${inputMinutes} минут.`);
      }
      const bytes = await file.arrayBuffer();
      let buffer;
      try {
        buffer = await currentDecoder().decodeAudioData(bytes);
      } catch {
        throw new Error('Аудио не декодировалось. Попробуй WAV, MP3 или M4A.');
      }
      if (!buffer.length || buffer.duration > core.INPUT_SECONDS + 0.02 ||
          buffer.numberOfChannels < 1 || buffer.numberOfChannels > 2) {
        throw new Error(`Выбери моно или стерео длительностью до ${inputMinutes} минут.`);
      }
      if (track.url) {
        closeAudio(track.audio);
        URL.revokeObjectURL(track.url);
      }
      track.buffer = buffer;
      track.peaks = extractPeaks(buffer);
      track.url = objectURL;
      track.filename = file.name;
      track.duration.textContent = durationText(buffer.duration);
      track.start.value = '0';
      track.end.value = String(Math.max(0.001, secondsValue(buffer.duration)));
      track.start.max = track.end.max = track.end.value;
      track.start.disabled = track.end.disabled = false;
      track.audio.src = objectURL;
      track.audio.hidden = false;
      track.wave.classList.add('can-scrub');

      const maxFade = Math.floor(Math.min(
        core.FADE_SECONDS, ...tracks.flatMap(item => item.buffer ? [item.buffer.duration] : [])
      ) * 100) / 100;
      if (fade.valueAsNumber > maxFade) fade.value = String(maxFade);
    } catch (error) {
      URL.revokeObjectURL(objectURL);
      failed = error.message;
    } finally {
      track.loading = false;
      track.file.disabled = false;
      track.name.textContent = track.filename || 'Файл не выбран';
      track.name.title = track.filename || '';
      redraw();
      describeCurrent();
      if (failed) feedback(track.label + ': ' + failed, 'error');
    }
  }

  function redraw() {
    if (requestedRedraw) return;
    requestedRedraw = true;
    requestAnimationFrame(() => {
      requestedRedraw = false;
      for (const track of tracks) {
        paint(track.wave, track.peaks, track.tint, track.audio, track.buffer?.duration, [
          track.start.valueAsNumber, track.end.valueAsNumber
        ]);
      }
      paint(mixWave, mix?.peaks, '#d8fd75', mixAudio, mix?.seconds, null, mix?.overlap);
    });
  }

  function paint(canvas, peaks, color, audio, duration, trim, overlap) {
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const cssWidth = canvas.clientWidth;
    const cssHeight = canvas.clientHeight;
    if (!cssWidth || !cssHeight) return;
    if (canvas.width !== Math.round(cssWidth * ratio)) canvas.width = Math.round(cssWidth * ratio);
    if (canvas.height !== Math.round(cssHeight * ratio)) canvas.height = Math.round(cssHeight * ratio);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const { width, height } = canvas;
    ctx.fillStyle = '#100e16';
    ctx.fillRect(0, 0, width, height);
    ctx.lineWidth = ratio;
    ctx.strokeStyle = '#282133';
    ctx.beginPath();
    ctx.moveTo(0, height / 2);
    ctx.lineTo(width, height / 2);
    ctx.stroke();
    if (!peaks || !duration) return;

    if (overlap) {
      ctx.fillStyle = 'rgba(216, 253, 117, .14)';
      ctx.fillRect(overlap[0] / duration * width, 0, overlap[1] / duration * width, height);
    }
    ctx.fillStyle = color;
    const count = Math.min(peaks.length, Math.floor(cssWidth / 2));
    for (let index = 0; index < count; index++) {
      const x = index * width / count;
      const elapsed = index * duration / count;
      const value = peaks[Math.min(peaks.length - 1, Math.floor(index * peaks.length / count))];
      const bar = Math.max(ratio, value * height * 0.78);
      ctx.globalAlpha = trim && (elapsed < trim[0] || elapsed >= trim[1]) ? 0.27 : 0.95;
      ctx.fillRect(x, (height - bar) / 2, Math.max(ratio, width / count - ratio), bar);
    }
    ctx.globalAlpha = 1;
    if (audio.currentTime > 0) {
      ctx.fillStyle = '#fff';
      ctx.fillRect(Math.min(width - ratio, audio.currentTime / duration * width), 0, ratio, height);
    }
  }

  function wirePlayer(audio, canvas) {
    audio.addEventListener('play', () => {
      for (const other of [trackA.audio, trackB.audio, mixAudio]) {
        if (other !== audio) other.pause();
      }
    });
    audio.addEventListener('timeupdate', redraw);
    audio.addEventListener('seeking', redraw);
    canvas.addEventListener('click', event => {
      if (!Number.isFinite(audio.duration) || !audio.duration) return;
      const rect = canvas.getBoundingClientRect();
      const portion = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
      audio.currentTime = portion * audio.duration;
      redraw();
    });
  }

  async function prepare() {
    if (rendering || renderButton.disabled) return;
    let plan;
    try {
      plan = buildPlan();
    } catch (error) {
      feedback(error.message, 'error');
      return;
    }
    clearResult();
    const operation = revision;
    rendering = true;
    renderButton.disabled = true;
    renderButton.textContent = 'Готовлю микс…';
    progress.value = 0;
    progress.hidden = false;
    feedback('Соединяю дорожки…');
    let failure;
    try {
      const data = await core.render(plan, {
        isCurrent: () => revision === operation,
        onProgress: value => { if (revision === operation) progress.value = value; },
        yieldControl: () => new Promise(done => setTimeout(done, 0))
      });
      if (!data || revision !== operation) return;
      const url = URL.createObjectURL(data.wav);
      mix = {
        url, seconds: plan.frames / plan.rate, peaks: data.peaks,
        overlap: plan.overlap ? [plan.startB / plan.rate, plan.overlap / plan.rate] : null
      };
      mixAudio.src = url;
      mixAudio.hidden = false;
      mixWave.classList.add('can-scrub');
      download.href = url;
      download.hidden = false;
      resultDuration.textContent = durationText(mix.seconds);
      emptyResult.hidden = true;
      redraw();
    } catch {
      failure = 'Не удалось подготовить WAV. Попробуй выбрать более короткие фрагменты.';
    } finally {
      if (revision === operation) {
        rendering = false;
        progress.hidden = true;
        renderButton.textContent = 'Подготовить микс';
        describeCurrent();
        if (failure) feedback(failure, 'error');
        else if (mix) feedback('Микс готов. Можно прослушать его и скачать WAV.', 'success');
      }
    }
  }

  function onSettingsChange() {
    clearResult();
    describeCurrent();
  }

  for (const track of tracks) {
    track.file.addEventListener('change', () => chooseFile(track));
    track.start.addEventListener('input', onSettingsChange);
    track.end.addEventListener('input', onSettingsChange);
    wirePlayer(track.audio, track.wave);
  }
  wirePlayer(mixAudio, mixWave);
  fade.addEventListener('input', onSettingsChange);
  curve.addEventListener('change', onSettingsChange);
  renderButton.addEventListener('click', prepare);
  if ('ResizeObserver' in window) {
    const observer = new ResizeObserver(redraw);
    for (const canvas of [trackA.wave, trackB.wave, mixWave]) observer.observe(canvas);
  } else {
    window.addEventListener('resize', redraw);
  }
  redraw();
}());
