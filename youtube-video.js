/**
 * 유튜브 공식 재생기를 <video> 요소처럼 쓰게 해 주는 껍데기.
 *
 * 왜 필요한가: 강의 영상 파일은 우리가 배포할 수 없다. 공개용 화면은 유튜브 공식 재생기로 강의를 보여 주고,
 * 재생 제어기(controller.js)는 <video>를 다루던 방식 그대로 이 껍데기를 다룬다.
 *
 * <video>와 다른 점
 *  - 명령이 다른 창(iframe)을 거친다. 2026-12-31 크로미움에서 8번 재니 0~8ms 지나쳐 멈춰, 따로 앞당기지 않는다.
 *  - 한 번도 틀지 않은 상태에서 위치를 옮기면 재생이 시작돼 버린다 → 위치를 기억해 두었다가 틀 때 옮긴다.
 *  - 위치를 옮긴 직후에는 옛 시각을 돌려준다 → 새 위치에 닿을 때까지 "옮기는 중(seeking)"으로 둔다.
 *  - 광고가 나오는 동안 상태는 "시작 전(-1)"이고 getCurrentTime()은 광고의 시각을 준다(2026-12-31 공개 주소에서 확인)
 *    → 그 시각은 쓰지 않고, 광고 중에 정한 위치는 강의가 시작될 때 옮긴다.
 */
const API_SRC = 'https://www.youtube.com/iframe_api';
const UNSTARTED = -1;
const ENDED = 0;
const PLAYING = 1;
const PAUSED = 2;
const BUFFERING = 3;
const CUED = 5;

const START_TIMEOUT_MS = 8000; // 이 시간 안에 재생이 시작되지 않으면 막힌 것으로 본다
const PAUSE_TIMEOUT_MS = 1500;
const SEEK_TIMEOUT_MS = 4000;
const SEEK_NEAR_SEC = 1;

let apiPromise = null;
function loadApi() {
  if (window.YT && window.YT.Player) return Promise.resolve(window.YT);
  if (!apiPromise) {
    apiPromise = new Promise((resolve, reject) => {
      const before = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        if (before) before();
        resolve(window.YT);
      };
      const s = document.createElement('script');
      s.src = API_SRC;
      s.onerror = () => reject(new Error('유튜브 재생기를 불러오지 못했습니다.'));
      document.head.append(s);
    });
  }
  return apiPromise;
}

const domError = (name, text) => new DOMException(text, name);

export class YouTubeVideo extends EventTarget {
  constructor(holder, videoId, title) {
    super();
    this.player = null;
    this.state = UNSTARTED;
    this.readyState = 0;
    this.paused = true;
    this.ended = false;
    this.seeking = false;
    this.defaultPlaybackRate = 1;
    this.errorCode = null;
    this._rate = 1;
    this._volume = 1;
    this._seekTo = null; // 옮기는 중인 위치, 또는 아직 틀지 않아 기억해 둔 위치
    this._playWait = null;
    this._last = 0; // 마지막으로 본 강의 시각
    this._adClock = null;
    this.inAd = false;
    this._timers = {};
    loadApi().then(
      (YT) => {
        this.player = new YT.Player(holder, {
          videoId,
          host: 'https://www.youtube-nocookie.com',
          width: '100%',
          height: '100%',
          playerVars: { controls: 0, disablekb: 1, playsinline: 1, rel: 0, fs: 0, iv_load_policy: 3, hl: 'ko', origin: location.origin },
          events: {
            onReady: () => this._ready(title),
            onStateChange: (e) => this._onState(e.data),
            onPlaybackRateChange: () => this._emit('ratechange'),
            onError: (e) => this._fail(e.data),
            onAutoplayBlocked: () => this._rejectPlay('NotAllowedError', '브라우저가 재생을 막았습니다.'),
          },
        });
      },
      () => this._fail('api'),
    );
  }

  destroy() {
    clearInterval(this._clock);
    for (const id of Object.values(this._timers)) clearTimeout(id);
    if (this.player && this.player.destroy) this.player.destroy();
  }

  _emit(type) {
    this.dispatchEvent(new Event(type));
  }

  _later(name, ms, fn) {
    clearTimeout(this._timers[name]);
    this._timers[name] = setTimeout(fn, ms);
  }

  _ready(title) {
    const frame = this.player.getIframe();
    frame.title = title;
    this.readyState = 1;
    this.player.setVolume(Math.round(this._volume * 100));
    this._emit('loadedmetadata');
    this._clock = setInterval(() => {
      if (this.seeking) this._checkSeek();
      if (this.state === PLAYING) {
        if (!this.seeking) this._last = this.player.getCurrentTime();
        this._emit('timeupdate');
      }
      this._watchAd();
    }, 100);
  }

  /** 틀라고 했는데 "시작 전"인 채로 시각만 흐르면 광고다. */
  _watchAd() {
    if (this.state !== UNSTARTED || this.paused) {
      this._adClock = null;
      return;
    }
    const t = this.player.getCurrentTime();
    if (this._adClock !== null && t !== this._adClock && !this.inAd) {
      this.inAd = true;
      clearTimeout(this._timers.start);
      this._emit('adstart');
    }
    this._adClock = t;
  }

  _fail(code) {
    this.errorCode = code;
    this._rejectPlay('NotSupportedError', '영상을 틀 수 없습니다.');
    this._emit('error');
  }

  /** 아직 틀지 않았거나 끝난 상태. 여기서 위치를 옮기면 유튜브가 재생을 시작한다. */
  _dormant() {
    return this.state === UNSTARTED || this.state === CUED || this.state === ENDED;
  }

  _onState(state) {
    this.state = state;
    if (state === PLAYING) {
      this.ended = false;
      if (this.inAd) {
        this.inAd = false;
        this._emit('adend');
      }
      if (this._seekTo !== null && Math.abs(this.player.getCurrentTime() - this._seekTo) >= SEEK_NEAR_SEC) {
        this.seeking = true;
        this.player.seekTo(this._seekTo, true);
        this._later('seek', SEEK_TIMEOUT_MS, () => this._endSeek());
      } else if (this._seekTo !== null) {
        this.seeking = true;
        this._endSeek();
      }
      if (this._playWait) {
        this._playWait.resolve();
        this._playWait = null;
        clearTimeout(this._timers.start);
      }
      if (this.paused) {
        this.paused = false;
        this._emit('play');
      }
      this._emit('playing');
    } else if (state === PAUSED) {
      clearTimeout(this._timers.pause);
      if (this._playWait) return; // 재생을 시킨 직후 지나가는 신호
      if (!this.paused) {
        this.paused = true;
        this._emit('pause');
      }
    } else if (state === BUFFERING) {
      this._emit('waiting');
    } else if (state === ENDED) {
      this.paused = true;
      this.ended = true;
      this._emit('ended');
    }
  }

  _rejectPlay(name, text) {
    clearTimeout(this._timers.start);
    if (!this._playWait) return;
    const wait = this._playWait;
    this._playWait = null;
    this.paused = true;
    wait.reject(domError(name, text));
  }

  play() {
    if (!this.player || !this.readyState) return Promise.reject(domError('AbortError', '아직 준비 중입니다.'));
    if (!this.paused && this.state === PLAYING) return Promise.resolve();
    if (this._playWait) return this._playWait.promise;
    const wait = {};
    wait.promise = new Promise((resolve, reject) => Object.assign(wait, { resolve, reject }));
    this._playWait = wait;
    this.paused = false;
    this.ended = false;
    if (this._dormant() && this._seekTo !== null) {
      this.seeking = true;
      this.player.seekTo(this._seekTo, true);
    }
    this.player.playVideo();
    this._later('start', START_TIMEOUT_MS, () => {
      // 광고나 느린 연결로 읽는 중이면 기다린다
      if (this.state !== BUFFERING) this._rejectPlay('NotAllowedError', '재생이 시작되지 않았습니다.');
    });
    return wait.promise;
  }

  pause() {
    if (!this.player || this.paused) return;
    const started = this.state === PLAYING || this.state === BUFFERING;
    if (this._playWait) {
      const wait = this._playWait;
      this._playWait = null;
      clearTimeout(this._timers.start);
      wait.reject(domError('AbortError', '멈춤이 뒤따랐습니다.'));
    }
    this.player.pauseVideo();
    const settle = () => {
      if (this.paused) return;
      this.paused = true;
      this._emit('pause');
    };
    if (started) this._later('pause', PAUSE_TIMEOUT_MS, settle);
    else queueMicrotask(settle);
  }

  get currentTime() {
    if (this._seekTo !== null) return this._seekTo;
    if (this.state === UNSTARTED || this.state === CUED) return this._last;
    return this.player && this.readyState ? this.player.getCurrentTime() || 0 : 0;
  }

  set currentTime(t) {
    this._seekTo = t;
    this.ended = false;
    if (!this.player || !this.readyState) return;
    if (this._dormant()) {
      if (!this.paused) this.seeking = true; // 광고 중: 강의가 시작되면 옮긴다
      queueMicrotask(() => this._emit('seeked')); // 화면의 시각만 바꾼다. 실제 이동은 play()에서 한다
      return;
    }
    this.seeking = true;
    this.player.seekTo(t, true);
    this._later('seek', SEEK_TIMEOUT_MS, () => this._endSeek());
  }

  _checkSeek() {
    if (this._dormant()) return;
    if (Math.abs(this.player.getCurrentTime() - this._seekTo) < SEEK_NEAR_SEC) this._endSeek();
  }

  _endSeek() {
    clearTimeout(this._timers.seek);
    if (!this.seeking) return;
    this.seeking = false;
    this._seekTo = null;
    this._emit('seeked');
  }

  get duration() {
    const d = this.player && this.readyState ? this.player.getDuration() : 0;
    return d > 0 ? d : NaN;
  }

  get playbackRate() {
    return this.player && this.readyState ? this.player.getPlaybackRate() || this._rate : this._rate;
  }

  set playbackRate(rate) {
    this._rate = rate;
    if (this.player && this.readyState) this.player.setPlaybackRate(rate);
  }

  get volume() {
    return this._volume;
  }

  set volume(v) {
    this._volume = v;
    if (this.player && this.readyState) this.player.setVolume(Math.round(v * 100));
  }
}
