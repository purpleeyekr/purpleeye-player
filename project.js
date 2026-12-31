/** 해설 작업 한 건을 다루는 순수 함수: 글 살피기, 자막 읽기, 내보내기. */
import { formatClock } from './player/track.js';

const HINTS = [
  [/(^|[^\d.])1을/, '"1을"은 "2를"과 소리가 같습니다. "숫자 1은"으로 바꿔 보세요.'],
  [/(^|[^\d.])4(를|만)/, '"4를", "4만"은 다른 말로 들릴 수 있습니다. "숫자 4는"으로 바꿔 보세요.'],
  [/(여기|저기|이거|이것|이 위|요기)/, '"여기", "이거"는 소리만으로 알 수 없습니다. 특정 숫자나 글자를 기준으로 말해 보세요.'],
  [/(급격히|가파르게|거의 붙어)/, '눈으로 본 인상 대신 얼마나 변했는지 수로 말해 보세요.'],
  [/([A-Z]자 모양|물결 모양|[A-Z]자 곡선)/, '모양 대신 값이 어떻게 변하는지 말해 보세요.'],
  [/정점/, '"정점"은 교과 용어가 아닙니다. "최댓값에 도달합니다"로 풀어 보세요.'],
];

/** 해설 작성 규칙에 비추어 살펴볼 곳 */
export function reviewText(text) {
  return HINTS.filter(([re]) => re.test(text)).map(([, say]) => say);
}

export const toLines = (text) => text.split('\n').map((l) => l.trim()).filter(Boolean);

/** "1:22.5" 또는 "82.5" → 초. 읽을 수 없으면 null */
export function parseTime(value) {
  const m = /^(?:(\d+):)?(?:(\d+):)?(\d+(?:\.\d+)?)$/.exec(value.trim());
  if (!m) return null;
  const head = [m[1], m[2]].filter((x) => x !== undefined).map(Number);
  return head.reduce((sum, x) => sum * 60 + x, 0) * 60 + Number(m[3]);
}

export function formatTime(sec) {
  const s = Math.round(sec * 1000) / 1000;
  const frac = (s % 1).toFixed(3).slice(1);
  return `${formatClock(s)}${frac}`;
}

/** SRT 또는 VTT 자막 → [{start, end, text}] */
export function parseSubtitles(raw) {
  const time = (h, m, s, ms) => Number(h || 0) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000;
  const out = [];
  for (const block of raw.replace(/\r/g, '').split(/\n\n+/)) {
    const m = /(?:(\d+):)?(\d+):(\d+)[.,](\d{3})\s*-->\s*(?:(\d+):)?(\d+):(\d+)[.,](\d{3})[^\n]*\n([\s\S]*)/.exec(block);
    if (!m) continue;
    const text = m[9].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (text) out.push({ start: time(m[1], m[2], m[3], m[4]), end: time(m[5], m[6], m[7], m[8]), text });
  }
  return out;
}

export const subtitlesNear = (subs, t, before = 8, after = 3) =>
  subs.filter((s) => s.end > t - before && s.start < t + after).map((s) => s.text).join(' ');

/** 글이 음성과 맞을 때만 그 음성을 쓴다. 글을 고치면 브라우저 음성으로 돌아간다. */
export const hasOwnVoice = (cue) => Boolean(cue.audioUrl) && cue.voicedText === cue.text;

/** 재생기가 읽는 트랙. 글이 없는 자리는 뺀다. */
export function toTrack(project) {
  return {
    format_version: '0.2-draft',
    title: project.name,
    video: {
      src: project.videoUrl,
      duration_sec: project.duration,
      ...(project.loudness ? { loudness: project.loudness } : {}),
    },
    ...(project.narrationLufs != null ? { narration_audio: { integrated_lufs: project.narrationLufs } } : {}),
    cues: project.cues
      .map((c, i) => ({ c, no: i + 1 }))
      .filter(({ c }) => toLines(c.text).length > 0)
      .map(({ c, no }) => ({
        id: String(no),
        pause_at_sec: c.pause,
        resume_at_sec: c.pause,
        narration_display: toLines(c.text),
        audio_file: hasOwnVoice(c) ? c.audioUrl : `speech:${no}`,
        status: 'published',
      })),
  };
}

/** 내려받는 트랙 파일. 이 브라우저 안에서만 통하는 주소는 빼고 파일 이름만 적는다. */
export function exportTrack(project) {
  const track = toTrack(project);
  track.video.src = project.videoRef;
  for (const out of track.cues) {
    const cue = project.cues[Number(out.id) - 1];
    if (hasOwnVoice(cue)) out.audio_file = cue.audioName;
    else delete out.audio_file;
    out.status = hasOwnVoice(cue) ? 'voiced' : 'drafted';
  }
  return `${JSON.stringify(track, null, 2)}\n`;
}

/** 화면낭독기와 점자 단말기에서 읽는 글 파일 */
export function exportText(project) {
  const parts = project.cues
    .filter((c) => toLines(c.text).length > 0)
    .map((c, i) => `해설 ${i + 1}, ${formatClock(c.pause)}\n${toLines(c.text).join('\n')}`);
  return `${project.name}\n\n${parts.join('\n\n')}\n`;
}
