/**
 * 해설 음성을 트는 곳. 음성 파일은 <audio>로, 파일이 없는 해설은 브라우저 음성으로 읽는다.
 * 재생 제어기는 둘을 구분하지 않고 <audio>처럼 다룬다.
 * 브라우저 음성은 문장마다 따로 읽힌다: 멈췄다 이을 때 그 문장부터 다시 읽을 수 있고, 긴 글이 도중에 끊기지 않는다.
 */
const START_TIMEOUT_MS = 4000;

export class NarrationPlayer extends EventTarget {
  /** @param {(no: string) => string[]} linesOf "speech:번호" 주소의 번호로 읽을 문장을 찾는다 */
  constructor(linesOf) {
    super();
    this.linesOf = linesOf;
    this.audio = new Audio();
    this.audio.preload = 'auto';
    this._src = '';
    this._line = 0;
    this._run = 0;
    this._speaking = false;
    this._rate = 1;
    this._volume = 1;
    for (const type of ['ended', 'error']) {
      this.audio.addEventListener(type, () => {
        if (!this.isSpeech && this._src) this.dispatchEvent(new Event(type));
      });
    }
    if (window.speechSynthesis) speechSynthesis.getVoices(); // 목록을 미리 부른다
  }

  get isSpeech() {
    return this._src.startsWith('speech:');
  }

  get src() {
    return this._src;
  }

  set src(value) {
    this.pause();
    this._src = value;
    this._line = 0;
    if (!this.isSpeech) this.audio.src = value;
  }

  load() {
    if (!this.isSpeech) this.audio.load();
  }

  get paused() {
    return this.isSpeech ? !this._speaking : this.audio.paused;
  }

  get currentTime() {
    return this.isSpeech ? 0 : this.audio.currentTime;
  }

  set currentTime(t) {
    if (this.isSpeech) this._line = 0;
    else this.audio.currentTime = t;
  }

  get volume() {
    return this._volume;
  }

  set volume(v) {
    this._volume = v;
    this.audio.volume = v;
  }

  get playbackRate() {
    return this._rate;
  }

  set playbackRate(rate) {
    this._rate = rate;
    this.audio.defaultPlaybackRate = rate;
    this.audio.playbackRate = rate;
  }

  pause() {
    if (this._speaking) {
      this._speaking = false;
      this._run += 1;
      speechSynthesis.cancel();
    }
    this.audio.pause();
  }

  play() {
    return this.isSpeech ? this._speak() : this.audio.play();
  }

  _speak() {
    const synth = window.speechSynthesis;
    const voices = synth ? synth.getVoices() : [];
    const voice = voices.find((v) => v.lang.replace('_', '-').startsWith('ko'));
    if (!synth || (voices.length > 0 && !voice)) {
      return Promise.reject(new DOMException('이 브라우저에 한국어 음성이 없습니다.', 'NotSupportedError'));
    }
    const lines = this.linesOf(this._src.slice('speech:'.length));
    this._run += 1;
    const run = this._run;
    this._speaking = true;
    synth.cancel();
    return new Promise((resolve, reject) => {
      const fail = (name) => {
        clearTimeout(timer);
        if (run !== this._run) return;
        this._speaking = false;
        this._run += 1;
        synth.cancel();
        reject(new DOMException('브라우저 음성을 틀지 못했습니다.', name));
      };
      const timer = setTimeout(() => fail('NotSupportedError'), START_TIMEOUT_MS);
      const next = () => {
        if (run !== this._run) return;
        if (this._line >= lines.length) {
          this._speaking = false;
          this._line = 0;
          this.dispatchEvent(new Event('ended'));
          return;
        }
        const u = new SpeechSynthesisUtterance(lines[this._line]);
        u.lang = 'ko-KR';
        if (voice) u.voice = voice;
        u.rate = this._rate;
        u.volume = this._volume;
        u.onstart = () => {
          clearTimeout(timer);
          resolve();
        };
        u.onend = () => {
          if (run !== this._run) return;
          this._line += 1;
          next();
        };
        u.onerror = () => fail('NotSupportedError');
        this._utterance = u; // 붙잡아 두지 않으면 끝났다는 신호가 사라지는 브라우저가 있다
        synth.speak(u);
      };
      next();
    });
  }
}
