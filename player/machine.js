
export const Mode = Object.freeze({
  IDLE: 'idle',
  PLAYING: 'playing',
  PAUSING: 'pausing',
  CUE: 'cue',
  RESUMING: 'resuming',
  USER_PAUSED: 'userPaused',
  ENDED: 'ended',
  ERROR: 'error',
});

export const DEFAULT_TIMING = Object.freeze({
  chime: true,
  gapBeforeChimeInMs: 0,
  gapAfterChimeInMs: 200,
  gapAfterNarrationMs: 300,
  gapAfterChimeOutMs: 400,
});

const EPS = 0.0005;

export function buildPhases(timing = DEFAULT_TIMING) {
  const t = { ...DEFAULT_TIMING, ...(timing || {}) };
  const all = [
    { kind: 'gap', name: 'beforeChimeIn', ms: t.gapBeforeChimeInMs },
    { kind: 'chime', name: 'chimeIn', which: 'in' },
    { kind: 'gap', name: 'afterChimeIn', ms: t.gapAfterChimeInMs },
    { kind: 'narration', name: 'narration' },
    { kind: 'gap', name: 'afterNarration', ms: t.gapAfterNarrationMs },
    { kind: 'chime', name: 'chimeOut', which: 'out' },
    { kind: 'gap', name: 'afterChimeOut', ms: t.gapAfterChimeOutMs },
  ];
  const kept = all.filter((p) => {
    if (p.kind === 'gap') return Number.isFinite(p.ms) && p.ms > 0;
    if (p.kind === 'chime') return t.chime !== false;
    return true;
  });
  return Object.freeze(kept.map((p) => Object.freeze(p)));
}

export function createMachine({ cues, timing } = {}) {
  if (!Array.isArray(cues)) throw new TypeError('cues는 배열이어야 합니다');
  const phases = buildPhases(timing);
  const narrationPhase = phases.findIndex((p) => p.kind === 'narration');

  const initialState = Object.freeze({
    mode: Mode.IDLE,
    nextCue: 0,
    active: null,
    resume: null,
    epoch: 0,
  });


  function cueIndexFor(t) {
    for (let i = 0; i < cues.length; i += 1) {
      const c = cues[i];
      if (t <= c.pause + EPS || t < c.resume - EPS) return i;
    }
    return cues.length;
  }

  function isAtCue(i, t) {
    return i < cues.length && typeof t === 'number' && t >= cues[i].pause - EPS;
  }

  function lastCueAtOrBefore(t) {
    let k = -1;
    for (let i = 0; i < cues.length; i += 1) {
      if (cues[i].pause <= t + EPS) k = i;
      else break;
    }
    return k;
  }

  function resumeTargetFor(cue, stopT) {
    if (cue.resume > cue.pause + EPS) return cue.resume;
    return Math.min(stopT, cue.resume);
  }


  const out = (state, effects = []) => ({ state: Object.freeze(state), effects });
  const note = (code, data = {}) => ({ type: 'note', code, ...data });
  const phaseStart = (epoch, cueIndex, phaseIndex) => ({
    type: 'phase.start',
    epoch,
    cueIndex,
    phaseIndex,
    phase: phases[phaseIndex],
  });
  const preload = (i) => (i < cues.length ? [{ type: 'preload', cueIndex: i }] : []);
  const newActive = (index, replay, after, timed = false) =>
    Object.freeze({
      index,
      phase: -1,
      replay,
      after,
      timed,
      resumeTarget: null,
      narrationPaused: false,
      narrationFailed: false,
    });

  function enterCue(state, index, t, { replay, after }, effects = []) {
    const cue = cues[index];
    const epoch = state.epoch + 1;
    let resumeTarget = null;
    if (!replay) {
      const known = typeof t === 'number';
      resumeTarget = resumeTargetFor(cue, known ? t : cue.resume);
      effects.push({ type: 'video.seek', to: resumeTarget });
    }
    effects.push(note('cue-start', { cueIndex: index, replay }));
    effects.push(phaseStart(epoch, index, 0));
    return out(
      {
        ...state,
        mode: Mode.CUE,
        resume: null,
        epoch,
        active: Object.freeze({ ...newActive(index, replay, after), phase: 0, resumeTarget }),
      },
      effects,
    );
  }

  function finishCue(state, { skipped = false } = {}, effects = []) {
    const a = state.active;
    const nextCue = a.replay ? state.nextCue : a.index + 1;
    const base = { ...state, nextCue, active: null, resume: null, epoch: state.epoch + 1 };
    effects.push(note('cue-end', { cueIndex: a.index, skipped, replay: a.replay }));
    effects.push(...preload(nextCue));
    if (a.after === 'play') {
      effects.push({ type: 'video.play' });
      return out({ ...base, mode: Mode.RESUMING }, effects);
    }
    if (a.after === 'end') return out({ ...base, mode: Mode.ENDED }, effects);
    return out({ ...base, mode: Mode.USER_PAUSED, resume: 'playing' }, effects);
  }

  function advancePhase(state, effects = []) {
    const a = state.active;
    const next = a.phase + 1;
    if (next >= phases.length) return finishCue(state, {}, effects);
    const epoch = state.epoch + 1;
    effects.push(phaseStart(epoch, a.index, next));
    return out(
      {
        ...state,
        mode: Mode.CUE,
        resume: null,
        epoch,
        active: Object.freeze({ ...a, phase: next, narrationPaused: false, narrationFailed: false }),
      },
      effects,
    );
  }

  function restartNarration(state) {
    const a = state.active;
    const epoch = state.epoch + 1;
    return out(
      {
        ...state,
        mode: Mode.CUE,
        resume: null,
        epoch,
        active: Object.freeze({ ...a, phase: narrationPhase, narrationPaused: false, narrationFailed: false }),
      },
      [{ type: 'phase.cancel' }, phaseStart(epoch, a.index, narrationPhase)],
    );
  }

  function skipCue(state, t, { stayPaused }) {
    const a = state.active;
    const effects = [{ type: 'phase.cancel' }];
    if (a.phase < 0 && !a.replay) {
      const known = typeof t === 'number';
      const target = resumeTargetFor(cues[a.index], known ? t : cues[a.index].resume);
      effects.push({ type: 'video.seek', to: target });
    }
    const after = stayPaused && a.after === 'play' ? 'pause' : a.after;
    return finishCue({ ...state, active: Object.freeze({ ...a, after }) }, { skipped: true }, effects);
  }

  function startLecture(state, t, effects = []) {
    if (isAtCue(state.nextCue, t)) {
      return enterCue(state, state.nextCue, t, { replay: false, after: 'play' }, effects);
    }
    effects.push({ type: 'video.play' });
    return out({ ...state, mode: Mode.RESUMING, resume: null, active: null, epoch: state.epoch + 1 }, effects);
  }

  function seekWhileActive(state, to) {
    const nextCue = cueIndexFor(to);
    const base = { ...state, nextCue, active: null, resume: null, epoch: state.epoch + 1 };
    const effects = [];
    const videoIsPaused = state.mode === Mode.CUE;
    if (state.mode === Mode.CUE) effects.push({ type: 'phase.cancel' });

    if (isAtCue(nextCue, to)) {
      if (videoIsPaused) return enterCue(base, nextCue, to, { replay: false, after: 'play' }, effects);
      effects.push({ type: 'video.seek', to }, { type: 'video.pause' });
      return out({ ...base, mode: Mode.PAUSING, active: newActive(nextCue, false, 'play') }, effects);
    }

    effects.push({ type: 'video.seek', to }, ...preload(nextCue));
    if (state.mode === Mode.PLAYING) return out({ ...base, mode: Mode.PLAYING }, effects);
    effects.push({ type: 'video.play' });
    return out({ ...base, mode: Mode.RESUMING }, effects);
  }

  function replayWhilePlaying(state, t) {
    const k = lastCueAtOrBefore(typeof t === 'number' ? t : -1);
    if (k < 0) return out(state, [note('no-cue-to-replay')]);
    return out({ ...state, mode: Mode.PAUSING, resume: null, epoch: state.epoch + 1, active: newActive(k, true, 'play') }, [
      { type: 'video.pause' },
    ]);
  }

  const toUserPaused = (state, resume, effects = []) =>
    out({ ...state, mode: Mode.USER_PAUSED, resume, epoch: state.epoch + 1 }, effects);


  function whenUserPaused(state, event, t) {
    const a = state.active;
    switch (event.type) {
      case 'USER_PLAY':
      case 'EXTERNAL_PLAY': {
        const external = event.type === 'EXTERNAL_PLAY';
        const effects = [];
        if (state.resume === 'cue' && a) {
          if (external) effects.push({ type: 'video.pause' });
          if (a.phase < 0) return enterCue(state, a.index, t, { replay: a.replay, after: a.after }, effects);
          if (a.narrationFailed) return advancePhase(state, effects);
          const epoch = state.epoch + 1;
          if (a.narrationPaused) {
            effects.push({ type: 'narration.resume', epoch, cueIndex: a.index });
            return out(
              { ...state, mode: Mode.CUE, resume: null, epoch, active: Object.freeze({ ...a, narrationPaused: false }) },
              effects,
            );
          }
          effects.push(phaseStart(epoch, a.index, a.phase));
          return out({ ...state, mode: Mode.CUE, resume: null, epoch }, effects);
        }
        if (external) {
          if (isAtCue(state.nextCue, t)) {
            return out(
              { ...state, mode: Mode.PAUSING, resume: null, epoch: state.epoch + 1, active: newActive(state.nextCue, false, 'play') },
              [{ type: 'video.pause' }],
            );
          }
          return out({ ...state, mode: Mode.PLAYING, resume: null, active: null, epoch: state.epoch + 1 });
        }
        return startLecture(state, t, effects);
      }
      case 'USER_SEEK': {
        const nextCue = cueIndexFor(event.to);
        const effects = [];
        if (state.resume === 'cue') effects.push({ type: 'phase.cancel' });
        effects.push({ type: 'video.seek', to: event.to }, ...preload(nextCue));
        return out({ ...state, nextCue, active: null, resume: 'playing', epoch: state.epoch + 1 }, effects);
      }
      case 'USER_SKIP':
        if (state.resume !== 'cue' || !a) return out(state);
        return skipCue(state, t, { stayPaused: true });
      case 'USER_REPLAY': {
        if (state.resume === 'cue' && a) {
          if (a.phase < 0) return out(state);
          return restartNarration(state);
        }
        const k = lastCueAtOrBefore(typeof t === 'number' ? t : -1);
        if (k < 0) return out(state, [note('no-cue-to-replay')]);
        return enterCue(state, k, t, { replay: true, after: 'pause' });
      }
      default:
        return out(state);
    }
  }

  function whenPlaying(state, event, t) {
    switch (event.type) {
      case 'CUE_DUE':
        if (event.index !== state.nextCue || state.nextCue >= cues.length) return out(state);
        return out(
          { ...state, mode: Mode.PAUSING, resume: null, epoch: state.epoch + 1, active: newActive(state.nextCue, false, 'play', true) },
          [{ type: 'video.pause' }],
        );
      case 'USER_PAUSE':
        return toUserPaused(state, 'playing', [{ type: 'video.pause' }]);
      case 'EXTERNAL_PAUSE':
        return toUserPaused(state, 'playing');
      case 'USER_SEEK':
        return seekWhileActive(state, event.to);
      case 'USER_REPLAY':
        return replayWhilePlaying(state, t);
      case 'VIDEO_ENDED':
        return out({ ...state, mode: Mode.ENDED, active: null, resume: null, epoch: state.epoch + 1 });
      default:
        return out(state);
    }
  }

  function whenPausing(state, event, t) {
    const a = state.active;
    switch (event.type) {
      case 'VIDEO_PAUSED': {
        const effects = [];
        if (a.timed && typeof t === 'number') {
          effects.push(note('pause-measured', { cueIndex: a.index, at: t, errorSec: t - cues[a.index].pause }));
        }
        return enterCue(state, a.index, t, { replay: a.replay, after: a.after }, effects);
      }
      case 'VIDEO_ENDED': // 멈추기 직전에 영상이 끝나 버렸다: 해설은 들려주고 끝 상태로 간다
        return enterCue(state, a.index, t, { replay: a.replay, after: 'end' });
      case 'USER_PAUSE':
        return toUserPaused(state, 'cue');
      case 'USER_SEEK':
        return seekWhileActive(state, event.to);
      case 'USER_SKIP':
        return skipCue(state, t, { stayPaused: false });
      case 'EXTERNAL_PLAY':
        return out(state, [{ type: 'video.pause' }]);
      default:
        return out(state);
    }
  }

  function whenCue(state, event, t) {
    const a = state.active;
    switch (event.type) {
      case 'PHASE_DONE':
        if (event.epoch !== state.epoch) return out(state);
        return advancePhase(state);
      case 'NARRATION_ERROR':
        if (event.epoch !== state.epoch || phases[a.phase].kind !== 'narration') return out(state);
        if (a.narrationFailed) return out(state);
        return out({ ...state, active: Object.freeze({ ...a, narrationFailed: true }) }, [
          note('audio-failed', { cueIndex: a.index, reason: event.reason || null }),
        ]);
      case 'USER_PAUSE':
        if (phases[a.phase].kind === 'narration' && !a.narrationFailed) {
          return out(
            {
              ...state,
              mode: Mode.USER_PAUSED,
              resume: 'cue',
              epoch: state.epoch + 1,
              active: Object.freeze({ ...a, narrationPaused: true }),
            },
            [{ type: 'narration.pause' }],
          );
        }
        return toUserPaused(state, 'cue', [{ type: 'phase.cancel' }]);
      case 'USER_PLAY':
        return a.narrationFailed ? advancePhase(state) : out(state);
      case 'USER_SKIP':
        return skipCue(state, t, { stayPaused: false });
      case 'USER_REPLAY':
        return restartNarration(state);
      case 'USER_SEEK':
        return seekWhileActive(state, event.to);
      case 'EXTERNAL_PLAY':
        return out(state, [{ type: 'video.pause' }]);
      default:
        return out(state);
    }
  }

  function whenResuming(state, event, t) {
    switch (event.type) {
      case 'VIDEO_PLAYING':
        return out({ ...state, mode: Mode.PLAYING });
      case 'PLAY_BLOCKED':
        return toUserPaused(state, 'playing', [note('play-blocked')]);
      case 'USER_PAUSE':
        return toUserPaused(state, 'playing', [{ type: 'video.pause' }]);
      case 'EXTERNAL_PAUSE':
        return toUserPaused(state, 'playing');
      case 'CUE_DUE':
        return whenPlaying(state, event, t);
      case 'USER_SEEK':
        return seekWhileActive(state, event.to);
      case 'USER_REPLAY':
        return replayWhilePlaying(state, t);
      case 'VIDEO_ENDED':
        return out({ ...state, mode: Mode.ENDED, active: null, resume: null, epoch: state.epoch + 1 });
      default:
        return out(state);
    }
  }

  function whenEnded(state, event, t) {
    switch (event.type) {
      case 'USER_PLAY': {
        const nextCue = cueIndexFor(0);
        return startLecture({ ...state, nextCue }, 0, [{ type: 'video.seek', to: 0 }, ...preload(nextCue)]);
      }
      case 'EXTERNAL_PLAY': {
        const nextCue = cueIndexFor(typeof t === 'number' ? t : 0);
        return out({ ...state, mode: Mode.PLAYING, nextCue, active: null, resume: null, epoch: state.epoch + 1 }, preload(nextCue));
      }
      case 'USER_SEEK': {
        const nextCue = cueIndexFor(event.to);
        return out({ ...state, mode: Mode.USER_PAUSED, resume: 'playing', nextCue, active: null, epoch: state.epoch + 1 }, [
          { type: 'video.seek', to: event.to },
          ...preload(nextCue),
        ]);
      }
      case 'USER_REPLAY': {
        const k = lastCueAtOrBefore(typeof t === 'number' ? t : Number.POSITIVE_INFINITY);
        if (k < 0) return out(state, [note('no-cue-to-replay')]);
        return enterCue(state, k, t, { replay: true, after: 'end' });
      }
      default:
        return out(state);
    }
  }

  function transition(state, event) {
    const t = typeof event.t === 'number' && Number.isFinite(event.t) ? event.t : undefined;

    if (event.type === 'LOADED') {
      const nextCue = cueIndexFor(t === undefined ? 0 : t);
      return out({ mode: Mode.USER_PAUSED, nextCue, active: null, resume: 'playing', epoch: state.epoch + 1 }, [
        { type: 'phase.cancel' },
        ...preload(nextCue),
      ]);
    }
    if (event.type === 'VIDEO_ERROR') {
      return out({ ...state, mode: Mode.ERROR, active: null, resume: null, epoch: state.epoch + 1 }, [
        { type: 'phase.cancel' },
        note('video-error'),
      ]);
    }
    if (event.type === 'USER_SEEK' && !(typeof event.to === 'number' && Number.isFinite(event.to))) {
      return out(state);
    }

    switch (state.mode) {
      case Mode.USER_PAUSED:
        return whenUserPaused(state, event, t);
      case Mode.PLAYING:
        return whenPlaying(state, event, t);
      case Mode.PAUSING:
        return whenPausing(state, event, t);
      case Mode.CUE:
        return whenCue(state, event, t);
      case Mode.RESUMING:
        return whenResuming(state, event, t);
      case Mode.ENDED:
        return whenEnded(state, event, t);
      default:
        return out(state);
    }
  }

  function describe(state) {
    switch (state.mode) {
      case Mode.IDLE:
        return '준비 중';
      case Mode.PLAYING:
        return '강의 재생';
      case Mode.PAUSING:
        return '멈추는 중';
      case Mode.RESUMING:
        return '재개 준비';
      case Mode.ENDED:
        return '강의 끝';
      case Mode.ERROR:
        return '오류';
      case Mode.USER_PAUSED:
        return state.resume === 'cue' ? '일시정지 (해설 도중)' : '일시정지';
      case Mode.CUE: {
        const p = phases[state.active.phase];
        if (p.kind === 'chime') return p.which === 'in' ? '시작 효과음' : '끝 효과음';
        if (p.kind === 'narration') return state.active.narrationFailed ? '해설 음성 없음 (글로 표시)' : '해설 재생';
        return '쉼';
      }
      default:
        return state.mode;
    }
  }

  const wantsVideoPlaying = (state) => state.mode === Mode.PLAYING || state.mode === Mode.RESUMING;

  return Object.freeze({ initialState, transition, describe, wantsVideoPlaying, phases, cues, narrationPhase });
}
