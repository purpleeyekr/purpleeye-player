/**
 * 강의 소리에서 말의 쉼을 찾고, 멈출 시각을 쉼에 맞추는 계산. 순수 함수.
 *
 * 멈출 자리를 고르지는 않는다. 화면 변화로 후보를 고르는 계산도 만들어 보았으나(2026-12-31),
 * 채점된 세 강의에서 24곳 가운데 많아야 8곳만 맞아 뺐다. 카메라가 움직이면 칠판 전체가 바뀐 것으로 보이기 때문이다.
 */
/** 20ms마다의 소리 크기(dB). samples는 한 채널. */
export function levels(samples, rate, winSec = 0.02) {
  const n = Math.max(1, Math.round(rate * winSec));
  const out = new Float32Array(Math.floor(samples.length / n));
  for (let i = 0; i < out.length; i += 1) {
    let sum = 0;
    for (let j = i * n; j < (i + 1) * n; j += 1) sum += samples[j] * samples[j];
    out[i] = 10 * Math.log10(sum / n + 1e-10);
  }
  return out;
}

/** 말이 쉬는 구간 [{start, end}]. 문턱은 이 강의의 말소리 크기에 맞춘다. */
export function findPauses(db, winSec = 0.02, minSec = 0.2) {
  if (db.length === 0) return [];
  const sorted = Float32Array.from(db).sort();
  const loud = sorted[Math.floor(sorted.length * 0.9)];
  const quiet = loud - 24;
  const out = [];
  let from = -1;
  for (let i = 0; i <= db.length; i += 1) {
    if (i < db.length && db[i] < quiet) {
      if (from < 0) from = i;
    } else if (from >= 0) {
      if ((i - from) * winSec >= minSec) out.push({ start: from * winSec, end: i * winSec });
      from = -1;
    }
  }
  return out;
}

/** 파형 그림용으로 줄인 크기 0~1 */
export function waveform(db, bins) {
  const out = [];
  for (let b = 0; b < bins; b += 1) {
    const a = Math.floor((b * db.length) / bins);
    const z = Math.max(a + 1, Math.floor(((b + 1) * db.length) / bins));
    let max = -100;
    for (let i = a; i < z && i < db.length; i += 1) max = Math.max(max, db[i]);
    out.push(Math.round(Math.min(1, Math.max(0, (max + 50) / 50)) * 100) / 100);
  }
  return out;
}

/** 가까운 쉼의 끝 0.1초 전으로 맞춘다. */
export function snap(t, pauses, before = 2, after = 5) {
  let best = null;
  for (const p of pauses) {
    const at = p.end - 0.1;
    if (at < t - before || at > t + after) continue;
    const score = (p.end - p.start) * 2 - Math.abs(at - t) * 0.15;
    if (!best || score > best.score) best = { t: at, score };
  }
  return best ? { t: Math.round(best.t * 1000) / 1000, snapped: true } : { t: Math.round(t * 1000) / 1000, snapped: false };
}
