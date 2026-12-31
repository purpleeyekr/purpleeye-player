
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

export const MAX_ATTENUATION_DB = 24;

export const dbToGain = (db) => 10 ** (db / 20);

export function matchLevels({ lectureLufs, narrationLufs } = {}) {
  if (!isNum(lectureLufs) || !isNum(narrationLufs)) {
    return { matched: false, lectureGainDb: 0, narrationGainDb: 0, lectureVolume: 1, narrationVolume: 1 };
  }
  const diff = lectureLufs - narrationLufs;
  const lectureGainDb = diff > 0 ? -Math.min(diff, MAX_ATTENUATION_DB) : 0;
  const narrationGainDb = diff < 0 ? -Math.min(-diff, MAX_ATTENUATION_DB) : 0;
  return {
    matched: true,
    lectureGainDb,
    narrationGainDb,
    lectureVolume: dbToGain(lectureGainDb),
    narrationVolume: dbToGain(narrationGainDb),
  };
}
