
export const CUE_STATUSES = Object.freeze([
  'candidate',
  'board_read',
  'drafted',
  'lint_passed',
  'voiced',
  'audio_checked',
  'reviewed',
  'published',
  'test',
]);

const EPS = 0.0005;
const MIN_CUE_SPACING_SEC = 0.3;
const END_MARGIN_SEC = 0.1;

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' && v.trim() !== '' ? v : null);

function toLines(v) {
  if (typeof v === 'string') return v.trim() === '' ? [] : [v];
  if (Array.isArray(v)) return v.filter((x) => typeof x === 'string' && x.trim() !== '');
  return [];
}

function readTiming(playback, warnings) {
  if (!isObj(playback)) return null;
  const timing = {};
  if (typeof playback.chime === 'boolean') timing.chime = playback.chime;
  const map = {
    before_chime_in: 'gapBeforeChimeInMs',
    after_chime_in: 'gapAfterChimeInMs',
    after_narration: 'gapAfterNarrationMs',
    after_chime_out: 'gapAfterChimeOutMs',
  };
  if (isObj(playback.gaps_ms)) {
    for (const [key, value] of Object.entries(playback.gaps_ms)) {
      if (!(key in map)) {
        warnings.push(`playback.gaps_ms.${key}: 모르는 항목이라 무시합니다.`);
      } else if (!isNum(value) || value < 0 || value > 5000) {
        warnings.push(`playback.gaps_ms.${key}: 0~5000 사이 숫자여야 합니다. 기본값을 씁니다.`);
      } else {
        timing[map[key]] = value;
      }
    }
  }
  return Object.keys(timing).length > 0 ? timing : null;
}

export function validateTrack(raw, { allowUnpublished = false } = {}) {
  const errors = [];
  const warnings = [];
  if (!isObj(raw)) return { ok: false, errors: ['트랙이 객체가 아닙니다.'], warnings, track: null };
  if (!Array.isArray(raw.cues)) return { ok: false, errors: ['cues(해설 자리 목록)가 배열이 아닙니다.'], warnings, track: null };

  const testFixture = raw.test_fixture === true;
  const videoRaw = isObj(raw.video) ? raw.video : {};
  const durationSec = isNum(videoRaw.duration_sec) && videoRaw.duration_sec > 0 ? videoRaw.duration_sec : null;
  if (videoRaw.duration_sec !== undefined && durationSec === null) warnings.push('video.duration_sec: 양수가 아니라 무시합니다.');
  const loud = isObj(videoRaw.loudness) ? videoRaw.loudness : null;

  const video = {
    src: str(videoRaw.src),
    source: str(videoRaw.source),
    durationSec,
    loudness:
      loud && (isNum(loud.integrated_lufs) || isNum(loud.momentary_max_lufs))
        ? {
            integratedLufs: isNum(loud.integrated_lufs) ? loud.integrated_lufs : null,
            momentaryMaxLufs: isNum(loud.momentary_max_lufs) ? loud.momentary_max_lufs : null,
          }
        : null,
  };
  if (!video.src) warnings.push('video.src(영상 주소)가 없습니다. 재생기를 열 때 영상을 따로 지정해야 합니다.');

  const narrationRaw = isObj(raw.narration_audio) ? raw.narration_audio : null;
  const narrationAudio = narrationRaw && isNum(narrationRaw.integrated_lufs) ? { integratedLufs: narrationRaw.integrated_lufs } : null;
  if (narrationRaw && narrationRaw.integrated_lufs !== undefined && !narrationAudio) {
    warnings.push('narration_audio.integrated_lufs: 숫자가 아니라 무시합니다.');
  }

  const seenIds = new Set();
  const all = [];
  raw.cues.forEach((c, i) => {
    const where = `cues[${i}]`;
    if (!isObj(c)) {
      errors.push(`${where}: 객체가 아닙니다.`);
      return;
    }
    const id = str(c.id);
    const label = id ? `해설 자리 "${id}"` : where;
    if (!id) errors.push(`${where}: id가 없습니다.`);
    else if (seenIds.has(id)) errors.push(`${label}: 같은 id가 두 번 나옵니다.`);
    else seenIds.add(id);

    if (!isNum(c.pause_at_sec) || c.pause_at_sec < 0) {
      errors.push(`${label}: pause_at_sec(멈출 시각)는 0 이상의 숫자여야 합니다.`);
      return;
    }
    const pause = c.pause_at_sec;
    let resume = pause;
    if (c.resume_at_sec !== undefined && c.resume_at_sec !== null) {
      if (!isNum(c.resume_at_sec)) {
        errors.push(`${label}: resume_at_sec(다시 시작할 시각)가 숫자가 아닙니다.`);
        return;
      }
      resume = c.resume_at_sec;
    }
    if (resume < pause - EPS) {
      errors.push(`${label}: 다시 시작할 시각(${resume})이 멈출 시각(${pause})보다 앞입니다.`);
      return;
    }

    let status = str(c.status) || 'candidate';
    if (!CUE_STATUSES.includes(status)) {
      warnings.push(`${label}: 모르는 status "${status}" — 검수 전으로 봅니다.`);
      status = 'candidate';
    }
    const display = toLines(c.narration_display);
    const tts = toLines(c.narration_tts);
    const audio = str(c.audio_file);
    if (c.audio_file !== undefined && c.audio_file !== null && !audio) warnings.push(`${label}: audio_file이 빈 값입니다.`);

    all.push({
      id: id || `#${i + 1}`,
      pause,
      resume,
      reason: str(c.reason),
      display: display.length > 0 ? display : tts,
      tts,
      audio,
      status,
      needsHumanCheck: toLines(c.needs_human_check),
      _label: label,
      _hasText: display.length > 0 || tts.length > 0,
    });
  });

  const playable = [];
  const held = [];
  for (const c of all) {
    const ok = c.status === 'published' || (testFixture && c.status === 'test') || allowUnpublished;
    (ok ? playable : held).push(c);
  }
  if (held.length > 0) {
    warnings.push(`검수 전(내보내지 않은) 해설 자리 ${held.length}개는 틀지 않습니다: ${held.map((c) => c.id).join(', ')}`);
  }

  const sorted = [...playable].sort((a, b) => a.pause - b.pause);
  if (sorted.some((c, i) => c !== playable[i])) warnings.push('해설 자리가 시각 순서가 아니어서 정렬했습니다.');
  for (let i = 0; i < sorted.length; i += 1) {
    const c = sorted[i];
    if (!c._hasText && !c.audio) errors.push(`${c._label}: 해설 글도 음성도 없습니다.`);
    else if (!c._hasText) warnings.push(`${c._label}: 해설 글이 없습니다 (화면 표시·TXT 내보내기를 할 수 없음).`);
    if (!c.audio) warnings.push(`${c._label}: 해설 음성이 없습니다. 재생기는 글을 보여 주고 "계속"을 누를 때까지 기다립니다.`);

    if (durationSec !== null) {
      if (c.pause > durationSec + 0.05) errors.push(`${c._label}: 멈출 시각(${c.pause})이 영상 길이(${durationSec})를 넘습니다.`);
      else if (c.pause > durationSec - END_MARGIN_SEC) {
        warnings.push(`${c._label}: 멈출 시각이 영상 끝과 ${END_MARGIN_SEC}초 안쪽입니다. 멈추기 전에 영상이 끝날 수 있습니다.`);
      }
      if (c.resume > durationSec + 0.05) errors.push(`${c._label}: 다시 시작할 시각(${c.resume})이 영상 길이(${durationSec})를 넘습니다.`);
    }
    if (i > 0) {
      const prev = sorted[i - 1];
      if (c.pause < prev.resume - EPS || Math.abs(c.pause - prev.pause) <= EPS) {
        errors.push(`${c._label}: 앞 해설 자리 "${prev.id}"가 끝나기(${prev.resume}초) 전에 멈춥니다(${c.pause}초). 두 자리가 겹칩니다.`);
      } else if (c.pause - prev.resume < MIN_CUE_SPACING_SEC) {
        warnings.push(`${c._label}: 앞 해설 자리 "${prev.id}"와 ${MIN_CUE_SPACING_SEC}초보다 가깝습니다.`);
      }
    }
  }

  const clean = ({ _label, _hasText, ...rest }) => Object.freeze(rest);
  const track = {
    formatVersion: str(raw.format_version),
    testFixture,
    about: str(raw._about),
    notice: str(raw.notice),
    title: str(raw.title),
    video,
    narrationAudio,
    speechStyle: str(raw.speech_style),
    rulesVersion: str(raw.rules_version),
    timing: readTiming(raw.playback, warnings),
    cues: Object.freeze(sorted.map(clean)),
    held: Object.freeze(held.map((c) => Object.freeze({ id: c.id, status: c.status, pause: c.pause }))),
  };
  return { ok: errors.length === 0, errors, warnings, track: errors.length === 0 ? track : null };
}

export function resolveTrackUrls(track, trackUrl) {
  const abs = (path) => (path ? new URL(path, trackUrl).href : null);
  return {
    ...track,
    video: { ...track.video, url: abs(track.video.src) },
    cues: Object.freeze(track.cues.map((c) => Object.freeze({ ...c, audioUrl: abs(c.audio) }))),
  };
}

export function formatClock(sec) {
  if (!isNum(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

export function formatSpoken(sec) {
  if (!isNum(sec) || sec < 0) return '0초';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const parts = [];
  if (h > 0) parts.push(`${h}시간`);
  if (m > 0) parts.push(`${m}분`);
  if (s > 0 || parts.length === 0) parts.push(`${s}초`);
  return parts.join(' ');
}
