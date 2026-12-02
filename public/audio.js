/**
 * Original 1980s-style synth cues, generated with the Web Audio API.
 * Nothing is sampled or copied — every note is composed here.
 *
 * Mobile browsers start audio in a suspended state until a user gesture, so
 * `unlock()` must be called from a tap handler (we call it on JOIN).
 */
const A = 440;
const midiToFreq = (m) => A * Math.pow(2, (m - 69) / 12);

export class SoundBoard {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.muted = false;
    this.loopTimer = null;
    this.nextStepTime = 0;
    this.step = 0;
    this.playing = false;
  }

  get supported() { return typeof window !== 'undefined' && Boolean(window.AudioContext || window.webkitAudioContext); }

  /** Create/resume the context. Safe to call from any tap handler. */
  unlock() {
    if (!this.supported) return false;
    if (!this.ctx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new Ctx();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.muted ? 0 : 0.5;
      this.master.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    return this.ctx.state !== 'closed';
  }

  setMuted(muted) {
    this.muted = muted;
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(muted ? 0 : 0.5, this.ctx.currentTime, 0.02);
    }
    if (muted) this.stopCountdown();
  }

  /* ------------------------------------------------------------------ voices */

  #env(node, start, attack, decay, peak = 0.25) {
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.0001, start);
    g.gain.exponentialRampToValueAtTime(peak, start + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, start + attack + decay);
    node.connect(g);
    return g;
  }

  #lead(freq, start, dur = 0.14, type = 'square', peak = 0.16) {
    if (!this.ctx) return;
    const osc = this.ctx.createOscillator();
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(3400, start);
    filter.frequency.exponentialRampToValueAtTime(900, start + dur);
    osc.type = type;
    osc.frequency.setValueAtTime(freq, start);
    osc.connect(filter);
    let last = filter;
    // optional detune layer for that fat 80s lead
    const g = this.#env(filter, start, 0.012, dur, peak);
    g.connect(this.master);
    osc.start(start);
    osc.stop(start + dur + 0.05);
    return last;
  }

  #bass(freq, start, dur = 0.2, peak = 0.22) {
    if (!this.ctx) return;
    const osc = this.ctx.createOscillator();
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(620, start);
    filter.frequency.exponentialRampToValueAtTime(180, start + dur);
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(freq, start);
    osc.connect(filter);
    const g = this.#env(filter, start, 0.01, dur, peak);
    g.connect(this.master);
    osc.start(start);
    osc.stop(start + dur + 0.05);
  }

  #noise(start, dur = 0.05, peak = 0.06, highpass = 6000) {
    if (!this.ctx) return;
    const len = Math.max(1, Math.floor(this.ctx.sampleRate * dur));
    const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len);
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    const hp = this.ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = highpass;
    src.connect(hp);
    const g = this.ctx.createGain();
    g.gain.value = peak;
    hp.connect(g);
    g.connect(this.master);
    src.start(start);
  }

  /* --------------------------------------------------------------- countdown */

  startCountdown(durationSec = 25) {
    if (!this.unlock() || this.muted) return;
    this.stopCountdown();
    this.playing = true;
    this.step = 0;
    this.nextStepTime = this.ctx.currentTime + 0.06;
    this.bpm = 138;
    this.stepDur = 60 / this.bpm / 4; // sixteenths
    this.loopTimer = setInterval(() => this.#pump(), 60);
    this.#pump();
    // gentle fade-out end so a 25s round never ends mid-note
    this.countdownEnd = this.ctx.currentTime + durationSec;
  }

  stopCountdown() {
    this.playing = false;
    if (this.loopTimer) clearInterval(this.loopTimer);
    this.loopTimer = null;
  }

  #pump() {
    if (!this.playing || !this.ctx) return;
    const lookahead = this.ctx.currentTime + 0.25;
    while (this.nextStepTime < lookahead) {
      this.#playStep(this.step, this.nextStepTime);
      this.step += 1;
      this.nextStepTime += this.stepDur;
    }
  }

  #playStep(step, time) {
    // four-bar loop: Am - F - C - G, sixteenth-note arpeggio over a pumping bass
    const chords = [
      [57, 60, 64, 69],
      [53, 57, 60, 65],
      [48, 52, 55, 60],
      [55, 59, 62, 67],
    ];
    const bassRoots = [33, 29, 36, 31];
    const bar = Math.floor(step / 16) % 4;
    const s = step % 16;
    const chord = chords[bar];

    // arpeggio: continuous 16ths, up-down pattern
    const pattern = [0, 1, 2, 3, 2, 1, 0, 1, 2, 3, 2, 1, 3, 2, 1, 0];
    const note = chord[pattern[s]] + (s >= 8 ? 12 : 0);
    if (s % 2 === 0 || s === 7 || s === 15) {
      this.#lead(midiToFreq(note), time, 0.11, 'square', s % 4 === 0 ? 0.14 : 0.09);
    }

    // bass: driving eighths with an octave pop
    if (s % 2 === 0) {
      const bassNote = bassRoots[bar] + (s === 6 || s === 14 ? 12 : 0);
      this.#bass(midiToFreq(bassNote), time, 0.16, 0.2);
    }

    // hats on off-beats
    if (s % 4 === 2) this.#noise(time, 0.035, 0.05, 7000);
  }

  /** Dramatic cue for the last three seconds. */
  tick(secondsLeft) {
    if (!this.unlock() || this.muted) return;
    const t = this.ctx.currentTime;
    const base = secondsLeft === 1 ? 1320 : secondsLeft === 2 ? 1100 : 880;
    this.#lead(base, t, 0.18, 'square', 0.22);
    this.#lead(base * 1.5, t + 0.02, 0.1, 'triangle', 0.1);
    this.#bass(base / 4, t, 0.12, 0.18);
    if (secondsLeft === 1) this.#noise(t, 0.08, 0.08, 4000);
  }

  lockIn() {
    if (!this.unlock() || this.muted) return;
    const t = this.ctx.currentTime;
    this.#bass(midiToFreq(41), t, 0.18, 0.22);
    this.#lead(midiToFreq(72), t + 0.02, 0.1, 'square', 0.12);
    this.#noise(t, 0.05, 0.05, 5000);
  }

  /** Winner fanfare: rising major arpeggio, cymbal sweep, low boom. */
  fanfare() {
    if (!this.unlock() || this.muted) return;
    this.stopCountdown();
    const t = this.ctx.currentTime + 0.02;
    const run = [60, 64, 67, 72, 76, 79, 84];
    run.forEach((note, i) => {
      this.#lead(midiToFreq(note), t + i * 0.075, 0.2, 'square', 0.15);
      this.#lead(midiToFreq(note + 12), t + i * 0.075, 0.12, 'triangle', 0.05);
    });
    const chordAt = t + run.length * 0.075;
    [60, 64, 67, 72].forEach((note) => {
      this.#lead(midiToFreq(note), chordAt, 0.9, 'sawtooth', 0.085);
    });
    this.#bass(midiToFreq(36), chordAt, 0.7, 0.3);
    this.#noise(chordAt, 0.5, 0.09, 2500);
    this.#noise(chordAt + 0.25, 0.35, 0.05, 8000);
  }

  blip(up = true) {
    if (!this.unlock() || this.muted) return;
    const t = this.ctx.currentTime;
    this.#lead(midiToFreq(up ? 79 : 67), t, 0.09, 'square', 0.1);
  }
}

export const sound = new SoundBoard();
