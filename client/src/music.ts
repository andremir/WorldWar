/**
 * Generative ambient soundtrack (Web Audio, zero assets).
 *
 * The persistent-strategy staple — slow modal chord pads, a sparse plucked
 * melody, deep war drums and a wind bed — synthesized live instead of shipping
 * audio files, so nothing is copyrighted and the bundle stays tiny. Browsers
 * only allow audio after a user gesture, so start() must be called from one.
 */

const A2 = 110;
const freq = (semis: number) => A2 * Math.pow(2, semis / 12);

// Chord voicings as semitones from A2 — a D-minor modal palette.
const CHORDS: number[][] = [
  [5, 8, 12, 17], // Dm  (D3 F3 A3 D4)
  [1, 5, 8, 13], // Bb  (Bb2 D3 F3 Bb3)
  [-4, 8, 12, 15], // F   (F2 F3 A3 C4)
  [3, 7, 10, 15], // C   (C3 E3 G3 C4)
  [0, 3, 7, 12], // Am  (A2 C3 E3 A3)
  [-2, 1, 5, 10], // Gm  (G2 Bb2 D3 G3)
];
// Allowed followers per chord: a small Markov walk keeps the music evolving
// without ever jumping somewhere jarring.
const NEXT: number[][] = [
  [1, 2, 4, 5],
  [0, 2, 3, 5],
  [1, 3, 0],
  [0, 4, 1],
  [1, 5, 0, 2],
  [0, 1, 4],
];
// D-minor pentatonic (D4 and up) — safe over every chord in the palette.
const PENTA = [17, 20, 22, 24, 27, 29, 32, 34, 36];

const CHORD_S = 9; // seconds per chord
const MASTER_VOL = 0.4;

const pick = <T>(a: T[]): T => a[Math.floor(Math.random() * a.length)];

export class Soundtrack {
  private ctx: AudioContext | null = null;
  private out!: GainNode;
  private padBus!: BiquadFilterNode;
  private echo!: GainNode;
  private timer: number | undefined;
  private chordIdx = 0;
  private bar = 0;
  private nextChordAt = 0;
  private nextPluckAt = 0;

  get playing(): boolean {
    return this.timer !== undefined;
  }

  /** Must be called from a user gesture (autoplay policy). */
  start() {
    if (this.playing) return;
    if (!this.ctx) this.build();
    const ctx = this.ctx!;
    void ctx.resume();
    this.out.gain.cancelScheduledValues(ctx.currentTime);
    this.out.gain.setValueAtTime(0.0001, ctx.currentTime);
    this.out.gain.exponentialRampToValueAtTime(MASTER_VOL, ctx.currentTime + 3);
    this.nextChordAt = ctx.currentTime + 0.05;
    this.nextPluckAt = ctx.currentTime + 4;
    this.timer = window.setInterval(() => this.tick(), 400);
  }

  stop() {
    if (!this.playing || !this.ctx) return;
    clearInterval(this.timer);
    this.timer = undefined;
    const t = this.ctx.currentTime;
    this.out.gain.cancelScheduledValues(t);
    this.out.gain.setValueAtTime(this.out.gain.value, t);
    this.out.gain.exponentialRampToValueAtTime(0.0001, t + 0.8);
    const ctx = this.ctx;
    setTimeout(() => void ctx.suspend(), 1000);
  }

  private build() {
    const ctx = new AudioContext();
    this.ctx = ctx;

    this.out = ctx.createGain();
    this.out.gain.value = 0.0001;
    const comp = ctx.createDynamicsCompressor();
    this.out.connect(comp);
    comp.connect(ctx.destination);

    // Generated impulse response → free hall reverb, no file needed.
    const irLen = Math.floor(ctx.sampleRate * 2.5);
    const ir = ctx.createBuffer(2, irLen, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const d = ir.getChannelData(ch);
      for (let i = 0; i < irLen; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / irLen, 2.6);
    }
    const verb = ctx.createConvolver();
    verb.buffer = ir;
    const verbGain = ctx.createGain();
    verbGain.gain.value = 0.55;
    verb.connect(verbGain);
    verbGain.connect(this.out);

    // Pad bus: mellow lowpass with a slow LFO breathing the cutoff.
    this.padBus = ctx.createBiquadFilter();
    this.padBus.type = 'lowpass';
    this.padBus.frequency.value = 850;
    this.padBus.Q.value = 0.4;
    this.padBus.connect(this.out);
    this.padBus.connect(verb);
    const lfo = ctx.createOscillator();
    lfo.frequency.value = 0.05;
    const lfoAmt = ctx.createGain();
    lfoAmt.gain.value = 250;
    lfo.connect(lfoAmt);
    lfoAmt.connect(this.padBus.frequency);
    lfo.start();

    // Echo bus for the plucked melody.
    this.echo = ctx.createGain();
    const delay = ctx.createDelay(1);
    delay.delayTime.value = 0.45;
    const fb = ctx.createGain();
    fb.gain.value = 0.32;
    this.echo.connect(this.out);
    this.echo.connect(verb);
    this.echo.connect(delay);
    delay.connect(fb);
    fb.connect(delay);
    fb.connect(verb);

    // Wind bed: looped filtered noise, barely audible but fills the silence.
    const noiseLen = ctx.sampleRate * 4;
    const noise = ctx.createBuffer(1, noiseLen, ctx.sampleRate);
    const nd = noise.getChannelData(0);
    for (let i = 0; i < noiseLen; i++) nd[i] = Math.random() * 2 - 1;
    const wind = ctx.createBufferSource();
    wind.buffer = noise;
    wind.loop = true;
    const windFilter = ctx.createBiquadFilter();
    windFilter.type = 'bandpass';
    windFilter.frequency.value = 260;
    windFilter.Q.value = 0.6;
    const windGain = ctx.createGain();
    windGain.gain.value = 0.035;
    wind.connect(windFilter);
    windFilter.connect(windGain);
    windGain.connect(this.out);
    wind.start();
  }

  /** Lookahead scheduler — queue anything due in the next ~1.2 s. */
  private tick() {
    const ctx = this.ctx!;
    const horizon = ctx.currentTime + 1.2;
    while (this.nextChordAt < horizon) {
      this.playChord(this.nextChordAt);
      this.nextChordAt += CHORD_S;
      this.chordIdx = pick(NEXT[this.chordIdx]);
      this.bar++;
    }
    while (this.nextPluckAt < horizon) {
      this.playPluck(this.nextPluckAt);
      this.nextPluckAt += 1.6 + Math.random() * 3.4;
    }
  }

  private playChord(at: number) {
    const semis = CHORDS[this.chordIdx];
    const dur = CHORD_S + 4; // overlaps the next chord → seamless crossfade
    for (const s of semis) this.padNote(freq(s), at, dur, 0.055);
    // Root drone one octave down anchors the harmony.
    this.padNote(freq(semis[0] - 12), at, dur, 0.075, 'sine');
    // War drums: a deep hit on most bars, sometimes a double strike.
    if (Math.random() < 0.65) this.drum(at + 0.02);
    if (this.bar % 4 === 3 && Math.random() < 0.5) this.drum(at + CHORD_S / 2, 0.6);
  }

  private padNote(f: number, at: number, dur: number, vol: number, type: OscillatorType = 'sawtooth') {
    const ctx = this.ctx!;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, at);
    g.gain.exponentialRampToValueAtTime(vol, at + 3);
    g.gain.setValueAtTime(vol, at + dur - 3.5);
    g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
    g.connect(this.padBus);
    for (const detune of [-5, 5]) {
      const o = ctx.createOscillator();
      o.type = type;
      o.frequency.value = f;
      o.detune.value = detune;
      o.connect(g);
      o.start(at);
      o.stop(at + dur + 0.1);
    }
  }

  private playPluck(at: number) {
    const ctx = this.ctx!;
    const f = freq(pick(PENTA));
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, at);
    g.gain.exponentialRampToValueAtTime(0.09, at + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, at + 2);
    const o = ctx.createOscillator();
    o.type = 'triangle';
    o.frequency.value = f;
    o.connect(g);
    g.connect(this.echo);
    o.start(at);
    o.stop(at + 2.1);
  }

  private drum(at: number, vol = 1) {
    const ctx = this.ctx!;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, at);
    g.gain.exponentialRampToValueAtTime(0.14 * vol, at + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, at + 0.9);
    const o = ctx.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(72, at);
    o.frequency.exponentialRampToValueAtTime(38, at + 0.5);
    o.connect(g);
    g.connect(this.out);
    o.start(at);
    o.stop(at + 1);
  }
}
