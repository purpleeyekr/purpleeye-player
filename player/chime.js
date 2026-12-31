import { CHIME, CHIME_FALLBACK_GAIN, chimeGainFor, renderChime } from './chime-render.js';

export class Chime {
  constructor({ gain = CHIME_FALLBACK_GAIN } = {}) {
    this.gain = gain;
    this.ctx = null;
    this.buffers = {};
    this.source = null;
    this.timer = null;
    this.pending = null;
  }

  setLevelFromLecture(momentaryMaxLufs, belowLu) {
    this.gain = chimeGainFor(momentaryMaxLufs, belowLu);
    return this.gain;
  }

  unlock() {
    try {
      if (!this.ctx) {
        const Ctor = globalThis.AudioContext || globalThis.webkitAudioContext;
        if (!Ctor) return false;
        this.ctx = new Ctor();
      }
      if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
      return true;
    } catch {
      return false;
    }
  }

  buffer(which) {
    if (!this.buffers[which]) {
      const samples = renderChime(which, this.ctx.sampleRate);
      const buf = this.ctx.createBuffer(1, samples.length, this.ctx.sampleRate);
      buf.getChannelData(0).set(samples);
      this.buffers[which] = buf;
    }
    return this.buffers[which];
  }

  play(which) {
    this.stop();
    return new Promise((resolve) => {
      let audible = false;
      try {
        if (this.ctx && this.ctx.state === 'running') {
          const src = this.ctx.createBufferSource();
          src.buffer = this.buffer(which);
          const gain = this.ctx.createGain();
          gain.gain.value = this.gain;
          src.connect(gain).connect(this.ctx.destination);
          src.start();
          this.source = src;
          audible = true;
        }
      } catch {
        audible = false;
      }
      this.lastAudible = audible;
      this.pending = resolve;
      this.timer = setTimeout(() => {
        this.timer = null;
        this.source = null;
        this.pending = null;
        resolve(true);
      }, CHIME.durationSec * 1000);
    });
  }

  stop() {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.source) {
      try {
        this.source.stop();
      } catch {
      }
      this.source = null;
    }
    if (this.pending) {
      const resolve = this.pending;
      this.pending = null;
      resolve(false);
    }
  }
}
