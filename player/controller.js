import { createMachine, Mode } from './machine.js';
import { matchLevels } from './loudness.js';
import { CHIME_BELOW_LECTURE_LU, CHIME_UNIT_MOMENTARY_MAX_LUFS } from './chime-render.js';

const PAUSE_LEAD_MS = 5;
const FIRE_WINDOW_SEC = (PAUSE_LEAD_MS + 0.5) / 1000;
const WAKE_EARLY_MS = PAUSE_LEAD_MS;
const RECHECK_MS = 250;

function keepPitch(el) {
  for (const key of ['preservesPitch', 'mozPreservesPitch', 'webkitPreservesPitch']) {
    if (key in el) el[key] = true;
  }
}

function setRate(el, rate) {
  el.defaultPlaybackRate = rate;
  el.playbackRate = rate;
  keepPitch(el);
}

export class PlayerController {
  constructor({ video, narration, chime, track, onChange, onNote, onLog }) {
    this.video = video;
    this.narration = narration;
    this.chime = chime;
    this.track = track;
    this.cues = track.cues;
    this.machine = createMachine({ cues: this.cues, timing: track.timing || undefined });
    this.state = this.machine.initialState;
    this.onChange = onChange || (() => {});
    this.onNote = onNote || (() => {});
    this.onLog = onLog || (() => {});

    this.lectureRate = 1;
    this.narrationRate = 1;
    this.phaseTimer = null;
    this.cueTimer = null;
    this.narrationEpoch = -1;
    this.loadedCueId = null;
    this.queue = [];
    this.dispatching = false;
    this.startedAt = performance.now();
    this.pauseMeasurements = [];
    this.unbinders = [];

    keepPitch(video);
    keepPitch(narration);
    this.levels = null;
    this.applyLevels();
    this.bind();
    if (video.readyState >= 1) this.handleLoaded();
  }


  bind() {
    const on = (el, type, fn) => {
      el.addEventListener(type, fn);
      this.unbinders.push(() => el.removeEventListener(type, fn));
    };
    const v = this.video;
    on(v, 'loadedmetadata', () => this.handleLoaded());
    on(v, 'pause', () => this.handleVideoPause());
    on(v, 'play', () => this.handleVideoPlay());
    on(v, 'ended', () => this.dispatch({ type: 'VIDEO_ENDED' }));
    on(v, 'error', () => this.dispatch({ type: 'VIDEO_ERROR' }));
    for (const type of ['timeupdate', 'playing', 'seeked', 'ratechange', 'waiting']) on(v, type, () => this.armCueWatch());

    const a = this.narration;
    on(a, 'ended', () => this.dispatch({ type: 'PHASE_DONE', epoch: this.narrationEpoch }));
    on(a, 'error', () => {
      if (this.narrationEpoch >= 0) this.dispatch({ type: 'NARRATION_ERROR', epoch: this.narrationEpoch, reason: 'load-error' });
    });
  }

  handleLoaded() {
    const expected = this.track.video.durationSec;
    const actual = this.video.duration;
    if (expected && Number.isFinite(actual) && Math.abs(actual - expected) > 0.5) {
      this.onNote({ type: 'note', code: 'duration-mismatch', expected, actual });
    }
    setRate(this.video, this.lectureRate);
    this.dispatch({ type: 'LOADED' });
  }

  handleVideoPause() {
    const v = this.video;
    if (!v.paused || v.ended) return;
    if (this.state.mode === Mode.PAUSING) this.dispatch({ type: 'VIDEO_PAUSED' });
    else if (this.machine.wantsVideoPlaying(this.state)) this.dispatch({ type: 'EXTERNAL_PAUSE' });
  }

  handleVideoPlay() {
    if (this.video.paused) return;
    const mode = this.state.mode;
    if (mode === Mode.IDLE || mode === Mode.ERROR) return;
    if (!this.machine.wantsVideoPlaying(this.state)) this.dispatch({ type: 'EXTERNAL_PLAY' });
  }


  dispatch(event) {
    this.queue.push(event);
    if (this.dispatching) return;
    this.dispatching = true;
    try {
      while (this.queue.length > 0) this.step(this.queue.shift());
    } finally {
      this.dispatching = false;
    }
  }

  step(event) {
    const full = typeof event.t === 'number' ? event : { ...event, t: this.video.currentTime };
    const prev = this.state;
    const { state, effects } = this.machine.transition(prev, full);
    this.state = state;
    this.onLog({
      wallMs: performance.now() - this.startedAt,
      t: full.t,
      event: full,
      from: this.machine.describe(prev),
      to: this.machine.describe(state),
      effects,
      ignored: state === prev && effects.length === 0,
    });
    for (const effect of effects) this.run(effect);
    if (state !== prev) {
      this.armCueWatch();
      this.onChange(state, prev, full);
    }
  }


  run(effect) {
    const v = this.video;
    switch (effect.type) {
      case 'video.play': {
        const promise = v.play();
        if (promise && typeof promise.then === 'function') {
          promise.then(
            () => {
              if (!v.paused) this.dispatch({ type: 'VIDEO_PLAYING' });
            },
            (err) => {
              if (err && err.name === 'NotAllowedError') this.dispatch({ type: 'PLAY_BLOCKED' });
            },
          );
        }
        break;
      }
      case 'video.pause':
        if (v.paused) {
          queueMicrotask(() => {
            if (this.state.mode === Mode.PAUSING && v.paused) this.dispatch({ type: 'VIDEO_PAUSED' });
          });
        } else {
          v.pause();
        }
        break;
      case 'video.seek':
        v.currentTime = effect.to;
        break;
      case 'phase.start':
        this.startPhase(effect);
        break;
      case 'phase.cancel':
        this.cancelPhase();
        break;
      case 'narration.pause':
        this.narration.pause();
        break;
      case 'narration.resume':
        this.narrationEpoch = effect.epoch;
        this.playNarration(effect.epoch);
        break;
      case 'preload':
        this.preloadNarration(effect.cueIndex);
        break;
      case 'note':
        if (effect.code === 'pause-measured') {
          this.pauseMeasurements.push({
            cueId: this.cues[effect.cueIndex].id,
            at: effect.at,
            errorMs: effect.errorSec * 1000,
            rate: v.playbackRate,
          });
        }
        this.onNote(effect);
        break;
      default:
        break;
    }
  }

  startPhase(effect) {
    this.cancelPhase();
    const done = () => this.dispatch({ type: 'PHASE_DONE', epoch: effect.epoch });
    const phase = effect.phase;

    if (phase.kind === 'gap') {
      this.phaseTimer = setTimeout(done, phase.ms);
      return;
    }
    if (phase.kind === 'chime') {
      this.chime.play(phase.which).then((finished) => {
        if (finished) done();
      });
      return;
    }
    const cue = this.cues[effect.cueIndex];
    this.narrationEpoch = effect.epoch;
    if (!cue.audioUrl) {
      queueMicrotask(() => this.dispatch({ type: 'NARRATION_ERROR', epoch: effect.epoch, reason: 'no-audio' }));
      return;
    }
    this.loadNarration(cue);
    try {
      this.narration.currentTime = 0;
    } catch {
    }
    this.playNarration(effect.epoch);
  }

  cancelPhase() {
    if (this.phaseTimer !== null) {
      clearTimeout(this.phaseTimer);
      this.phaseTimer = null;
    }
    this.chime.stop();
    if (!this.narration.paused) this.narration.pause();
    this.narrationEpoch = -1;
  }

  loadNarration(cue) {
    if (this.loadedCueId === cue.id) return;
    const a = this.narration;
    a.src = cue.audioUrl;
    a.preload = 'auto';
    a.load();
    this.loadedCueId = cue.id;
  }

  playNarration(epoch) {
    const a = this.narration;
    setRate(a, this.narrationRate);
    const promise = a.play();
    if (promise && typeof promise.catch === 'function') {
      promise.catch((err) => {
        if (err && err.name === 'AbortError') return;
        this.dispatch({ type: 'NARRATION_ERROR', epoch, reason: err ? err.name : 'play-failed' });
      });
    }
  }

  preloadNarration(cueIndex) {
    const cue = this.cues[cueIndex];
    if (!cue || !cue.audioUrl) return;
    const s = this.state;
    const inCue = s.mode === Mode.CUE || s.mode === Mode.PAUSING || (s.mode === Mode.USER_PAUSED && s.resume === 'cue');
    if (inCue) return;
    this.loadNarration(cue);
  }


  armCueWatch() {
    if (this.cueTimer !== null) {
      clearTimeout(this.cueTimer);
      this.cueTimer = null;
    }
    const s = this.state;
    if (s.mode !== Mode.PLAYING || s.nextCue >= this.cues.length) return;
    const v = this.video;
    if (v.paused || v.seeking) return;
    const remainSec = (this.cues[s.nextCue].pause - v.currentTime) / (v.playbackRate || 1);
    if (remainSec <= FIRE_WINDOW_SEC) {
      this.dispatch({ type: 'CUE_DUE', index: s.nextCue });
      return;
    }
    const waitMs = Math.min(Math.max(0, remainSec * 1000 - WAKE_EARLY_MS), RECHECK_MS);
    this.cueTimer = setTimeout(() => {
      this.cueTimer = null;
      this.armCueWatch();
    }, waitMs);
  }


  play() {
    this.chime.unlock();
    this.dispatch({ type: 'USER_PLAY' });
  }

  pause() {
    this.dispatch({ type: 'USER_PAUSE' });
  }

  toggle() {
    const s = this.state;
    if (s.mode === Mode.IDLE || s.mode === Mode.ERROR) return;
    const shouldPlay = s.mode === Mode.USER_PAUSED || s.mode === Mode.ENDED || (s.mode === Mode.CUE && s.active.narrationFailed);
    if (shouldPlay) this.play();
    else this.pause();
  }

  seek(to) {
    if (!Number.isFinite(to)) return;
    const d = this.video.duration;
    const max = Number.isFinite(d) ? Math.max(0, d - 0.05) : to;
    this.dispatch({ type: 'USER_SEEK', to: Math.min(Math.max(0, to), max) });
  }

  seekBy(deltaSec) {
    this.seek(this.video.currentTime + deltaSec);
  }

  skipNarration() {
    this.dispatch({ type: 'USER_SKIP' });
  }

  replayNarration() {
    this.chime.unlock();
    this.dispatch({ type: 'USER_REPLAY' });
  }

  jumpToCue(index) {
    const cue = this.cues[index];
    if (!cue) return;
    this.chime.unlock();
    this.seek(cue.pause);
    if (this.state.mode === Mode.USER_PAUSED) this.dispatch({ type: 'USER_PLAY' });
  }

  setLectureRate(rate) {
    this.lectureRate = rate;
    setRate(this.video, rate);
    this.armCueWatch();
  }

  setNarrationRate(rate) {
    this.narrationRate = rate;
    setRate(this.narration, rate);
  }

  applyLevels({ match = true, chimeBelowLu = CHIME_BELOW_LECTURE_LU } = {}) {
    const loud = this.track.video.loudness;
    const lectureLufs = loud ? loud.integratedLufs : null;
    const narrationLufs = this.track.narrationAudio ? this.track.narrationAudio.integratedLufs : null;
    const m = match ? matchLevels({ lectureLufs, narrationLufs }) : matchLevels();
    this.video.volume = m.lectureVolume;
    this.narration.volume = m.narrationVolume;
    const lectureMax = loud && typeof loud.momentaryMaxLufs === 'number' ? loud.momentaryMaxLufs + m.lectureGainDb : null;
    const chimeGain = this.chime.setLevelFromLecture(lectureMax, chimeBelowLu);
    this.levels = {
      matchRequested: match,
      matched: m.matched,
      lectureLufs,
      narrationLufs,
      lectureGainDb: m.lectureGainDb,
      narrationGainDb: m.narrationGainDb,
      lectureMomentaryMaxLufs: loud ? loud.momentaryMaxLufs : null,
      chimeBelowLu,
      chimeGain,
      chimeFromMeasurement: lectureMax !== null,
      chimeWantedLufs: lectureMax !== null ? lectureMax - chimeBelowLu : null,
      chimeLufs: CHIME_UNIT_MOMENTARY_MAX_LUFS + 20 * Math.log10(chimeGain),
    };
    return this.levels;
  }


  label() {
    return this.machine.describe(this.state);
  }

  activeCue() {
    return this.state.active ? this.cues[this.state.active.index] : null;
  }

  destroy() {
    for (const off of this.unbinders) off();
    this.unbinders = [];
    this.cancelPhase();
    if (this.cueTimer !== null) clearTimeout(this.cueTimer);
    this.cueTimer = null;
  }
}
