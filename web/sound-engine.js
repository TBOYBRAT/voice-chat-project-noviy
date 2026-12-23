// Pure Web Audio API synthesizer for Voice Room:
// 1. 9-sound shared soundboard (including a hilarious modulated "Пук"!)
// 2. 4 seamless ambient background scenes with smooth crossfade
// 3. Soft room timer countdown & completion chimes

export const REACTIONS = [
  { id: "clap", emoji: "👏", label: "Аплодисменты" },
  { id: "laugh", emoji: "😂", label: "Смех" },
  { id: "fire", emoji: "🔥", label: "Огонь" },
  { id: "heart", emoji: "❤️", label: "Сердце" },
  { id: "like", emoji: "👍", label: "Лайк" },
  { id: "wow", emoji: "😮", label: "Вау" },
  { id: "party", emoji: "🎉", label: "Праздник" },
];

export const SOUNDBOARD_ITEMS = [
  { id: "fart", emoji: "💨", label: "Пук", desc: "Классика жанра", tone: "amber" },
  { id: "applause", emoji: "👏", label: "Аплодисменты", desc: "Бурные овации", tone: "mint" },
  { id: "drumroll", emoji: "🥁", label: "Барабаны", desc: "Барабанная дробь", tone: "crimson" },
  { id: "badumtss", emoji: "😜", label: "Ба-дум-тсс", desc: "После шутки", tone: "amber" },
  { id: "fanfare", emoji: "🎺", label: "Фанфары", desc: "Победный аккорд", tone: "mint" },
  { id: "airhorn", emoji: "📣", label: "Горн", desc: "Громкий хайп", tone: "crimson" },
  { id: "buzzer", emoji: "🚨", label: "Буззер", desc: "Неправильно!", tone: "rose" },
  { id: "ding", emoji: "🔔", label: "Дзинь", desc: "Точно в цель", tone: "mint" },
  { id: "shock", emoji: "😱", label: "Шок", desc: "Драматичный аккорд", tone: "rose" },
];

export const ATMOSPHERE_SCENES = [
  { id: "off", label: "Выкл", desc: "Тишина — только голоса", icon: "off" },
  { id: "rain", label: "Дождь", desc: "Мягкий дождь по стеклу", icon: "rain" },
  { id: "campfire", label: "Костёр", desc: "Тёплый треск поленьев", icon: "fire" },
  { id: "waves", label: "Волны", desc: "Ночной шум прибоя", icon: "waves" },
  { id: "ambient", label: "Эмбиент", desc: "Глубокий тёплый пэд", icon: "ambient" },
];

export class RoomSoundEngine {
  constructor() {
    this.ctx = null;
    this.noiseBuffer = null;
    this.sfxEnabled = true;

    // Atmosphere graph state
    this.activeScene = "off";
    this.atmosphereVolume = 0.28; // 0..1 gentle default
    this.sceneNodes = null;
    this.sceneGain = null;
    this.crackleTimer = null;
  }

  ensure() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      try {
        this.ctx = new AC();
      } catch (_) {
        return null;
      }
    }
    if (this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
    if (!this.noiseBuffer && this.ctx) {
      const length = this.ctx.sampleRate * 2;
      const buffer = this.ctx.createBuffer(1, length, this.ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < length; i++) {
        data[i] = Math.random() * 2 - 1;
      }
      this.noiseBuffer = buffer;
    }
    return this.ctx;
  }

  unlock() {
    this.ensure();
    if (this.activeScene !== "off" && !this.sceneNodes) {
      this.setAtmosphere(this.activeScene);
    }
  }

  setSfxEnabled(enabled) {
    this.sfxEnabled = Boolean(enabled);
  }

  setAtmosphereVolume(vol) {
    this.atmosphereVolume = Math.max(0, Math.min(1, Number(vol) || 0));
    if (this.sceneGain && this.ctx) {
      const now = this.ctx.currentTime;
      this.sceneGain.gain.cancelScheduledValues(now);
      this.sceneGain.gain.setTargetAtTime(this.atmosphereVolume * 0.55, now, 0.08);
    }
  }

  // --- SOUNDBOARD ---
  playSound(id, force = false) {
    if (!this.sfxEnabled && !force) return;
    const ctx = this.ensure();
    if (!ctx) return;

    switch (id) {
      case "fart":
        this.playFart(ctx);
        break;
      case "applause":
        this.playApplause(ctx);
        break;
      case "drumroll":
        this.playDrumroll(ctx);
        break;
      case "badumtss":
        this.playBadumtss(ctx);
        break;
      case "fanfare":
        this.playFanfare(ctx);
        break;
      case "airhorn":
        this.playAirhorn(ctx);
        break;
      case "buzzer":
        this.playBuzzer(ctx);
        break;
      case "ding":
        this.playDing(ctx);
        break;
      case "shock":
        this.playShock(ctx);
        break;
      default:
        this.playDing(ctx);
    }
  }

  // Synthesized hilarious fart sound with pitch wobble, sputtering LFO, and bandpass air burst
  playFart(ctx) {
    const now = ctx.currentTime;
    const dur = 0.48 + Math.random() * 0.34;
    const baseFreq = 62 + Math.random() * 26;

    // Low buzzing tone with irregular wobble
    const osc = ctx.createOscillator();
    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(baseFreq * 1.15, now);
    osc.frequency.exponentialRampToValueAtTime(baseFreq * 0.88, now + dur * 0.35);
    osc.frequency.exponentialRampToValueAtTime(baseFreq * 0.62, now + dur * 0.78);
    osc.frequency.exponentialRampToValueAtTime(baseFreq * 0.48, now + dur);

    // Sputtering vibrato to create flapping "prrrrt" texture
    const lfo = ctx.createOscillator();
    lfo.type = "triangle";
    lfo.frequency.setValueAtTime(22 + Math.random() * 11, now);
    lfo.frequency.linearRampToValueAtTime(12 + Math.random() * 5, now + dur);
    const lfoGain = ctx.createGain();
    lfoGain.gain.setValueAtTime(28, now);
    lfo.connect(lfoGain);
    lfoGain.connect(osc.frequency);

    // Resonance filter shaping the "raspberry" body
    const bodyFilter = ctx.createBiquadFilter();
    bodyFilter.type = "bandpass";
    bodyFilter.frequency.setValueAtTime(160 + Math.random() * 70, now);
    bodyFilter.frequency.exponentialRampToValueAtTime(95, now + dur);
    bodyFilter.Q.setValueAtTime(3.2, now);

    const oscGain = ctx.createGain();
    oscGain.gain.setValueAtTime(0.001, now);
    oscGain.gain.linearRampToValueAtTime(0.32, now + 0.03);
    oscGain.gain.setValueAtTime(0.28, now + dur * 0.65);
    oscGain.gain.exponentialRampToValueAtTime(0.0001, now + dur);

    // Subtle sputtering air puff layer
    const noise = ctx.createBufferSource();
    noise.buffer = this.noiseBuffer;
    const nFilter = ctx.createBiquadFilter();
    nFilter.type = "bandpass";
    nFilter.frequency.setValueAtTime(320, now);
    nFilter.Q.setValueAtTime(1.6, now);
    const nGain = ctx.createGain();
    nGain.gain.setValueAtTime(0.001, now);
    nGain.gain.linearRampToValueAtTime(0.11, now + 0.04);
    nGain.gain.exponentialRampToValueAtTime(0.0001, now + dur * 0.95);

    // Amplitude flutter for extra comedic "brrrp"
    const amLfo = ctx.createOscillator();
    amLfo.type = "square";
    amLfo.frequency.setValueAtTime(18 + Math.random() * 8, now);
    const amDepth = ctx.createGain();
    amDepth.gain.setValueAtTime(0.08, now);
    amLfo.connect(amDepth);
    amDepth.connect(oscGain.gain);

    // Tiny final squeak tail ~35% of the time for comedy gold
    if (Math.random() < 0.42) {
      const sq = ctx.createOscillator();
      sq.type = "triangle";
      sq.frequency.setValueAtTime(190, now + dur - 0.06);
      sq.frequency.exponentialRampToValueAtTime(360 + Math.random() * 90, now + dur + 0.06);
      const sqG = ctx.createGain();
      sqG.gain.setValueAtTime(0.001, now + dur - 0.06);
      sqG.gain.linearRampToValueAtTime(0.12, now + dur - 0.02);
      sqG.gain.exponentialRampToValueAtTime(0.0001, now + dur + 0.09);
      sq.connect(sqG);
      sqG.connect(ctx.destination);
      sq.start(now + dur - 0.06);
      sq.stop(now + dur + 0.1);
    }

    osc.connect(bodyFilter);
    bodyFilter.connect(oscGain);
    oscGain.connect(ctx.destination);

    noise.connect(nFilter);
    nFilter.connect(nGain);
    nGain.connect(ctx.destination);

    osc.start(now);
    lfo.start(now);
    amLfo.start(now);
    noise.start(now);

    osc.stop(now + dur + 0.02);
    lfo.stop(now + dur + 0.02);
    amLfo.stop(now + dur + 0.02);
    noise.stop(now + dur + 0.02);
  }

  playApplause(ctx) {
    const now = ctx.currentTime;
    const claps = 22;
    for (let i = 0; i < claps; i++) {
      const t = now + i * 0.052 + (Math.random() * 0.03);
      const src = ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      const filter = ctx.createBiquadFilter();
      filter.type = "bandpass";
      filter.frequency.setValueAtTime(950 + Math.random() * 1400, t);
      filter.Q.setValueAtTime(1.1, t);
      const gain = ctx.createGain();
      const peak = (0.08 + Math.random() * 0.08) * (1 - i / (claps * 1.4));
      gain.gain.setValueAtTime(0.001, t);
      gain.gain.linearRampToValueAtTime(peak, t + 0.005);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.095);
      src.connect(filter);
      filter.connect(gain);
      gain.connect(ctx.destination);
      src.start(t);
      src.stop(t + 0.11);
    }
  }

  playDrumroll(ctx) {
    const now = ctx.currentTime;
    let t = now;
    let gap = 0.078;
    for (let i = 0; i < 22; i++) {
      const src = ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      const hp = ctx.createBiquadFilter();
      hp.type = "highpass";
      hp.frequency.setValueAtTime(650, t);
      const g = ctx.createGain();
      const amp = 0.06 + (i / 22) * 0.12;
      g.gain.setValueAtTime(amp, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.045);
      src.connect(hp);
      hp.connect(g);
      g.connect(ctx.destination);
      src.start(t);
      src.stop(t + 0.05);
      gap = Math.max(0.028, gap * 0.94);
      t += gap;
    }
  }

  playBadumtss(ctx) {
    const now = ctx.currentTime;
    // Tom 1 ("Ba")
    const tom1 = ctx.createOscillator();
    const t1g = ctx.createGain();
    tom1.frequency.setValueAtTime(165, now);
    tom1.frequency.exponentialRampToValueAtTime(75, now + 0.12);
    t1g.gain.setValueAtTime(0.28, now);
    t1g.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
    tom1.connect(t1g);
    t1g.connect(ctx.destination);
    tom1.start(now);
    tom1.stop(now + 0.15);

    // Tom 2 ("Dum")
    const tom2 = ctx.createOscillator();
    const t2g = ctx.createGain();
    tom2.frequency.setValueAtTime(125, now + 0.16);
    tom2.frequency.exponentialRampToValueAtTime(52, now + 0.34);
    t2g.gain.setValueAtTime(0.32, now + 0.16);
    t2g.gain.exponentialRampToValueAtTime(0.001, now + 0.36);
    tom2.connect(t2g);
    t2g.connect(ctx.destination);
    tom2.start(now + 0.16);
    tom2.stop(now + 0.38);

    // Cymbal splash ("Tss")
    const cym = ctx.createBufferSource();
    cym.buffer = this.noiseBuffer;
    const hp = ctx.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.setValueAtTime(4200, now + 0.33);
    const cg = ctx.createGain();
    cg.gain.setValueAtTime(0.2, now + 0.33);
    cg.gain.exponentialRampToValueAtTime(0.0005, now + 0.92);
    cym.connect(hp);
    hp.connect(cg);
    cg.connect(ctx.destination);
    cym.start(now + 0.33);
    cym.stop(now + 0.95);
  }

  playFanfare(ctx) {
    const now = ctx.currentTime;
    const notes = [
      { f: 523.25, t: 0, d: 0.13 },
      { f: 523.25, t: 0.14, d: 0.13 },
      { f: 523.25, t: 0.28, d: 0.13 },
      { f: 659.25, t: 0.42, d: 0.24 },
      { f: 783.99, t: 0.68, d: 0.48 },
    ];
    notes.forEach(({ f, t, d }) => {
      const osc = ctx.createOscillator();
      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(f, now + t);
      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.setValueAtTime(1900, now + t);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.001, now + t);
      g.gain.linearRampToValueAtTime(0.11, now + t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0005, now + t + d);
      osc.connect(lp);
      lp.connect(g);
      g.connect(ctx.destination);
      osc.start(now + t);
      osc.stop(now + t + d + 0.02);
    });
  }

  playAirhorn(ctx) {
    const now = ctx.currentTime;
    const freqs = [440, 554.37, 659.25, 880];
    const bursts = [
      { t: 0, d: 0.16 },
      { t: 0.19, d: 0.16 },
      { t: 0.38, d: 0.56 },
    ];
    bursts.forEach(({ t, d }) => {
      freqs.forEach((f) => {
        const osc = ctx.createOscillator();
        osc.type = "sawtooth";
        osc.frequency.setValueAtTime(f * (1 + (Math.random() - 0.5) * 0.01), now + t);
        const lp = ctx.createBiquadFilter();
        lp.type = "lowpass";
        lp.frequency.setValueAtTime(2200, now + t);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.001, now + t);
        g.gain.linearRampToValueAtTime(0.055, now + t + 0.015);
        g.gain.exponentialRampToValueAtTime(0.0005, now + t + d);
        osc.connect(lp);
        lp.connect(g);
        g.connect(ctx.destination);
        osc.start(now + t);
        osc.stop(now + t + d + 0.02);
      });
    });
  }

  playBuzzer(ctx) {
    const now = ctx.currentTime;
    [138, 146].forEach((f) => {
      const osc = ctx.createOscillator();
      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(f, now);
      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.setValueAtTime(520, now);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.14, now);
      g.gain.setValueAtTime(0.14, now + 0.38);
      g.gain.exponentialRampToValueAtTime(0.0005, now + 0.52);
      osc.connect(lp);
      lp.connect(g);
      g.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.55);
    });
  }

  playDing(ctx) {
    const now = ctx.currentTime;
    [1046.5, 2093].forEach((f, i) => {
      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.setValueAtTime(f, now);
      const g = ctx.createGain();
      g.gain.setValueAtTime(i === 0 ? 0.16 : 0.06, now);
      g.gain.exponentialRampToValueAtTime(0.0001, now + (i === 0 ? 0.72 : 0.42));
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.75);
    });
  }

  playShock(ctx) {
    const now = ctx.currentTime;
    [130.8, 185, 261.6, 369.9].forEach((f) => {
      const osc = ctx.createOscillator();
      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(f, now);
      osc.frequency.exponentialRampToValueAtTime(f * 0.94, now + 0.72);
      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.setValueAtTime(1400, now);
      lp.frequency.exponentialRampToValueAtTime(340, now + 0.72);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.001, now);
      g.gain.linearRampToValueAtTime(0.075, now + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0003, now + 0.85);
      osc.connect(lp);
      lp.connect(g);
      g.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.88);
    });
  }

  // --- TIMER CUES ---
  playTimerTick() {
    const ctx = this.ensure();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(580, now);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.055, now);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.09);
    osc.connect(g);
    g.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.1);
  }

  playTimerDone() {
    const ctx = this.ensure();
    if (!ctx) return;
    const now = ctx.currentTime;
    [523.25, 659.25, 783.99, 1046.5].forEach((f, idx) => {
      const t = now + idx * 0.11;
      const osc = ctx.createOscillator();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(f, t);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.09, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.34);
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.36);
    });
  }

  // --- AMBIENT BACKGROUND ATMOSPHERE ---
  stopAtmosphere() {
    clearInterval(this.crackleTimer);
    this.crackleTimer = null;
    if (this.sceneGain && this.ctx) {
      const now = this.ctx.currentTime;
      const oldGain = this.sceneGain;
      const oldNodes = this.sceneNodes || [];
      oldGain.gain.cancelScheduledValues(now);
      oldGain.gain.setTargetAtTime(0.0001, now, 0.12);
      setTimeout(() => {
        oldNodes.forEach((n) => {
          try { n.stop?.(); } catch (_) {}
          try { n.disconnect?.(); } catch (_) {}
        });
        try { oldGain.disconnect(); } catch (_) {}
      }, 450);
    }
    this.sceneGain = null;
    this.sceneNodes = null;
  }

  setAtmosphere(sceneId) {
    const target = ATMOSPHERE_SCENES.some((s) => s.id === sceneId) ? sceneId : "off";
    if (target === this.activeScene && (target === "off" || this.sceneNodes)) {
      return;
    }
    this.stopAtmosphere();
    this.activeScene = target;
    if (target === "off") return;

    const ctx = this.ensure();
    if (!ctx) return;

    const masterGain = ctx.createGain();
    masterGain.gain.setValueAtTime(0.0001, ctx.currentTime);
    masterGain.gain.setTargetAtTime(this.atmosphereVolume * 0.55, ctx.currentTime, 0.25);
    masterGain.connect(ctx.destination);

    const nodes = [];

    if (target === "rain") {
      const src = ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      src.loop = true;
      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.setValueAtTime(1650, ctx.currentTime);
      const hp = ctx.createBiquadFilter();
      hp.type = "highpass";
      hp.frequency.setValueAtTime(260, ctx.currentTime);
      src.connect(lp);
      lp.connect(hp);
      hp.connect(masterGain);
      src.start();
      nodes.push(src, lp, hp);
    } else if (target === "campfire") {
      // Warm low rumble
      const src = ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      src.loop = true;
      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.setValueAtTime(340, ctx.currentTime);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.65, ctx.currentTime);
      src.connect(lp);
      lp.connect(g);
      g.connect(masterGain);
      src.start();
      nodes.push(src, lp, g);

      // Gentle random wood crackles
      this.crackleTimer = setInterval(() => {
        if (!this.ctx || !this.sceneGain || Math.random() > 0.58) return;
        const now = this.ctx.currentTime;
        const pop = this.ctx.createBufferSource();
        pop.buffer = this.noiseBuffer;
        const bp = this.ctx.createBiquadFilter();
        bp.type = "bandpass";
        bp.frequency.setValueAtTime(1600 + Math.random() * 2600, now);
        bp.Q.setValueAtTime(2.5, now);
        const pg = this.ctx.createGain();
        pg.gain.setValueAtTime(0.18 + Math.random() * 0.25, now);
        pg.gain.exponentialRampToValueAtTime(0.0005, now + 0.035 + Math.random() * 0.03);
        pop.connect(bp);
        bp.connect(pg);
        pg.connect(masterGain);
        pop.start(now);
        pop.stop(now + 0.08);
      }, 170);
    } else if (target === "waves") {
      const src = ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      src.loop = true;
      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.setValueAtTime(580, ctx.currentTime);
      const swell = ctx.createGain();
      swell.gain.setValueAtTime(0.55, ctx.currentTime);

      const lfo = ctx.createOscillator();
      lfo.type = "sine";
      lfo.frequency.setValueAtTime(0.11, ctx.currentTime);
      const lfoG = ctx.createGain();
      lfoG.gain.setValueAtTime(0.38, ctx.currentTime);
      lfo.connect(lfoG);
      lfoG.connect(swell.gain);

      const fLfo = ctx.createOscillator();
      fLfo.type = "sine";
      fLfo.frequency.setValueAtTime(0.11, ctx.currentTime);
      const fLfoG = ctx.createGain();
      fLfoG.gain.setValueAtTime(260, ctx.currentTime);
      fLfo.connect(fLfoG);
      fLfoG.connect(lp.frequency);

      src.connect(lp);
      lp.connect(swell);
      swell.connect(masterGain);
      src.start();
      lfo.start();
      fLfo.start();
      nodes.push(src, lp, swell, lfo, lfoG, fLfo, fLfoG);
    } else if (target === "ambient") {
      // Soft warm minor-7th pad
      const chord = [130.81, 196.0, 233.08, 293.66];
      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.setValueAtTime(420, ctx.currentTime);
      lp.connect(masterGain);
      nodes.push(lp);

      chord.forEach((f, idx) => {
        const osc = ctx.createOscillator();
        osc.type = idx % 2 === 0 ? "sine" : "triangle";
        osc.frequency.setValueAtTime(f, ctx.currentTime);
        const og = ctx.createGain();
        og.gain.setValueAtTime(0.14, ctx.currentTime);
        osc.connect(og);
        og.connect(lp);
        osc.start();
        nodes.push(osc, og);
      });
    }

    this.sceneGain = masterGain;
    this.sceneNodes = nodes;
  }

  shutdown() {
    this.stopAtmosphere();
    this.activeScene = "off";
  }
}
