
export const CHIME = Object.freeze({
  durationSec: 0.62,
  secondNoteDelaySec: 0.16,
  lowHz: 523.25,
  highHz: 783.99,
  noteAmplitude: 0.8,
  attackSec: 0.005,
  decayTauSec: 0.09,
  releaseSec: 0.01,
});

function envelope(u, noteLengthSec) {
  if (u < 0 || u >= noteLengthSec) return 0;
  const attack = u < CHIME.attackSec ? u / CHIME.attackSec : Math.exp(-(u - CHIME.attackSec) / CHIME.decayTauSec);
  const untilEnd = noteLengthSec - u;
  const release = untilEnd < CHIME.releaseSec ? untilEnd / CHIME.releaseSec : 1;
  return attack * release;
}

export function renderChime(which, sampleRate) {
  if (which !== 'in' && which !== 'out') throw new RangeError('which는 in 또는 out');
  if (!(sampleRate > 0)) throw new RangeError('sampleRate는 양수');
  const [first, second] = which === 'in' ? [CHIME.lowHz, CHIME.highHz] : [CHIME.highHz, CHIME.lowHz];
  const n = Math.round(CHIME.durationSec * sampleRate);
  const out = new Float32Array(n);
  const delay = CHIME.secondNoteDelaySec;
  for (let i = 0; i < n; i += 1) {
    const t = i / sampleRate;
    const a = envelope(t, CHIME.durationSec) * Math.sin(2 * Math.PI * first * t);
    const b = envelope(t - delay, CHIME.durationSec - delay) * Math.sin(2 * Math.PI * second * (t - delay));
    out[i] = CHIME.noteAmplitude * (a + b);
  }
  return out;
}

export const CHIME_UNIT_MOMENTARY_MAX_LUFS = -8.8;

export const CHIME_BELOW_LECTURE_LU = 6;

export const CHIME_FALLBACK_GAIN = 0.12;

export function chimeGainFor(lectureMomentaryMaxLufs, belowLu = CHIME_BELOW_LECTURE_LU) {
  if (typeof lectureMomentaryMaxLufs !== 'number' || !Number.isFinite(lectureMomentaryMaxLufs)) return CHIME_FALLBACK_GAIN;
  if (typeof CHIME_UNIT_MOMENTARY_MAX_LUFS !== 'number') return CHIME_FALLBACK_GAIN;
  const below = typeof belowLu === 'number' && Number.isFinite(belowLu) ? belowLu : CHIME_BELOW_LECTURE_LU;
  const targetLufs = lectureMomentaryMaxLufs - below;
  const gain = 10 ** ((targetLufs - CHIME_UNIT_MOMENTARY_MAX_LUFS) / 20);
  return Math.min(1, Math.max(0.005, gain));
}
