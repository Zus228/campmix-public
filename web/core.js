(function () {
  'use strict';

  const INPUT_SECONDS = 30 * 60;
  const MIX_SECONDS = 30 * 60;
  const FADE_SECONDS = 30;
  const INPUT_BYTES = 340 * 1024 * 1024;
  const CURVES = ['equal-power', 'linear'];

  function segment(track, start, end) {
    if (!Number.isFinite(start) || !Number.isFinite(end) ||
        start < 0 || end <= start || end > track.duration + 0.001) {
      throw new Error('Границы фрагмента должны лежать внутри дорожки. Конец должен идти после начала.');
    }
    const first = Math.round(start * track.sampleRate);
    const last = Math.min(track.length, Math.round(end * track.sampleRate));
    if (last <= first) {
      throw new Error('Выберите фрагмент длиннее.');
    }
    return { track, first, frames: last - first };
  }

  function plan(trackA, trackB, { startA, endA, startB, endB, fade, curve }) {
    const rate = trackA.sampleRate;
    if (trackB.sampleRate !== rate || !Number.isInteger(rate) || rate < 8000 || rate > 48000) {
      throw new Error('Дорожки не удалось привести к общей частоте дискретизации.');
    }
    const a = segment(trackA, startA, endA);
    const b = segment(trackB, startB, endB);
    if (!Number.isFinite(fade) || fade < 0 || fade > FADE_SECONDS || !CURVES.includes(curve)) {
      throw new Error('Выберите переход от 0 до ' + FADE_SECONDS + ' секунд.');
    }
    const overlap = Math.round(fade * rate);
    if (overlap > a.frames || overlap > b.frames) {
      throw new Error('Переход не может быть длиннее выбранного фрагмента.');
    }
    const frames = a.frames + b.frames - overlap;
    if (frames > MIX_SECONDS * rate) {
      throw new Error('Микс должен быть не длиннее ' + MIX_SECONDS / 60 + ' минут. Сократи один из фрагментов.');
    }
    return {
      a,
      b,
      channels: Math.min(2, Math.max(trackA.numberOfChannels, trackB.numberOfChannels)),
      curve,
      rate,
      frames,
      overlap,
      startB: a.frames - overlap
    };
  }

  function wavHeader(count, frames, rate) {
    const dataBytes = count * frames * 2;
    const data = new DataView(new ArrayBuffer(44));
    function string(offset, value) {
      for (let index = 0; index < value.length; index++) {
        data.setUint8(offset + index, value.charCodeAt(index));
      }
    }
    string(0, 'RIFF');
    data.setUint32(4, 36 + dataBytes, true);
    string(8, 'WAVE');
    string(12, 'fmt ');
    data.setUint32(16, 16, true);
    data.setUint16(20, 1, true);
    data.setUint16(22, count, true);
    data.setUint32(24, rate, true);
    data.setUint32(28, rate * count * 2, true);
    data.setUint16(32, count * 2, true);
    data.setUint16(34, 16, true);
    string(36, 'data');
    data.setUint32(40, dataBytes, true);
    return data.buffer;
  }

  async function render(mix, { onProgress = () => {}, isCurrent = () => true, yieldControl = () => Promise.resolve() } = {}) {
    const { frames, channels, a, b, rate, overlap, startB, curve } = mix;
    const aData = Array.from({ length: channels }, (_, index) =>
      a.track.getChannelData(Math.min(index, a.track.numberOfChannels - 1)));
    const bData = Array.from({ length: channels }, (_, index) =>
      b.track.getChannelData(Math.min(index, b.track.numberOfChannels - 1)));
    const chunk = 262144;
    const bins = Math.min(360, frames);
    let peak = 0;
    let gain = 1;
    const parts = [];
    const peaks = new Float32Array(bins);

    for (let pass = 0; pass < 2; pass++) {
      if (pass === 1) {
        gain = peak > 1 ? 0.98 / peak : 1;
        parts.push(wavHeader(channels, frames, rate));
      }
      for (let from = 0; from < frames; from += chunk) {
        if (!isCurrent()) return null;
        const to = Math.min(frames, from + chunk);
        const samples = pass === 1 ? new DataView(new ArrayBuffer((to - from) * channels * 2)) : null;
        for (let frame = from; frame < to; frame++) {
          let gainA = Number(frame < a.frames);
          let gainB = Number(frame >= startB);
          if (gainA && gainB) {
            const position = overlap === 1 ? 0.5 : (frame - startB) / (overlap - 1);
            if (curve === 'linear') {
              gainA = 1 - position;
              gainB = position;
            } else {
              const angle = position * Math.PI / 2;
              gainA = Math.cos(angle);
              gainB = Math.sin(angle);
            }
          }
          const bin = samples ? Math.floor(frame * bins / frames) : 0;
          for (let channel = 0; channel < channels; channel++) {
            const sample =
              (gainA ? aData[channel][a.first + frame] * gainA : 0) +
              (gainB ? bData[channel][b.first + frame - startB] * gainB : 0);
            if (!samples) {
              peak = Math.max(peak, Math.abs(sample));
            } else {
              const value = Math.min(1, Math.max(-1, sample * gain));
              const signed = Math.round(value * (value < 0 ? 32768 : 32767));
              samples.setInt16(((frame - from) * channels + channel) * 2, signed, true);
              peaks[bin] = Math.max(peaks[bin], Math.abs(value));
            }
          }
        }
        // Bound each PCM allocation before assembling the final WAV.
        if (samples) parts.push(new Blob([samples.buffer]));
        onProgress((pass + to / frames) / 2);
        await yieldControl();
      }
    }
    return isCurrent() ? { wav: new Blob(parts, { type: 'audio/wav' }), peaks, gain } : null;
  }

  const api = { INPUT_SECONDS, MIX_SECONDS, FADE_SECONDS, INPUT_BYTES, plan, render };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else globalThis.CampMixCore = api;
}());
