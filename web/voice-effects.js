// Real-time Web Audio API voice effects processor (zero external dependencies,
// pure native Web Audio nodes for reliable support across Chrome, Firefox, and iOS Safari).

export const VOICE_EFFECTS = [
  { id: "normal", name: "Обычный", desc: "Без обработки", icon: "mic" },
  { id: "deep", name: "Бас", desc: "Глубокий низкий", icon: "bass" },
  { id: "chipmunk", name: "Бурундук", desc: "Высокий звонкий", icon: "up" },
  { id: "robot", name: "Робот", desc: "Металлический тон", icon: "bot" },
  { id: "radio", name: "Рация", desc: "Эффект связи", icon: "radio" },
  { id: "echo", name: "Эхо", desc: "Объём и пещера", icon: "echo" },
  { id: "alien", name: "Пришелец", desc: "Космический голос", icon: "alien" },
];

export function getVoiceEffectMeta(effectId) {
  return VOICE_EFFECTS.find((e) => e.id === effectId) || VOICE_EFFECTS[0];
}

function createRampBuffer(ctx, direction = "up") {
  const length = ctx.sampleRate;
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i++) {
    const t = i / length;
    data[i] = direction === "up" ? t : 1 - t;
  }
  return buffer;
}

function createHannSquaredBuffer(ctx) {
  const length = ctx.sampleRate;
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i++) {
    const s = Math.sin(Math.PI * (i / length));
    data[i] = s * s;
  }
  return buffer;
}

function createDistortionCurve(amount = 18) {
  const samples = 2048;
  const curve = new Float32Array(samples);
  const k = amount;
  for (let i = 0; i < samples; i++) {
    const x = (i * 2) / samples - 1;
    curve[i] = ((1 + k) * x) / (1 + k * Math.abs(x));
  }
  return curve;
}

/**
 * Dual-delay-line constant-power granular pitch shifter.
 * Returns { input, output, start(t), stop() } using pure Web Audio nodes.
 */
function createPitchShifter(ctx, pitchRatio, windowSeconds = 0.08) {
  const input = ctx.createGain();
  const output = ctx.createGain();

  const shiftDown = pitchRatio < 1;
  const rate = Math.abs(1 - pitchRatio) / windowSeconds;

  const delayA = ctx.createDelay(0.5);
  const delayB = ctx.createDelay(0.5);
  delayA.delayTime.value = 0.004;
  delayB.delayTime.value = 0.004;

  const fadeA = ctx.createGain();
  const fadeB = ctx.createGain();
  fadeA.gain.value = 0;
  fadeB.gain.value = 0;

  const rampBuffer = createRampBuffer(ctx, shiftDown ? "up" : "down");
  const windowBuffer = createHannSquaredBuffer(ctx);

  const modDelayA = ctx.createBufferSource();
  modDelayA.buffer = rampBuffer;
  modDelayA.loop = true;
  modDelayA.playbackRate.value = rate;

  const modDelayB = ctx.createBufferSource();
  modDelayB.buffer = rampBuffer;
  modDelayB.loop = true;
  modDelayB.playbackRate.value = rate;

  const modDelayGainA = ctx.createGain();
  const modDelayGainB = ctx.createGain();
  modDelayGainA.gain.value = windowSeconds;
  modDelayGainB.gain.value = windowSeconds;

  const modFadeA = ctx.createBufferSource();
  modFadeA.buffer = windowBuffer;
  modFadeA.loop = true;
  modFadeA.playbackRate.value = rate;

  const modFadeB = ctx.createBufferSource();
  modFadeB.buffer = windowBuffer;
  modFadeB.loop = true;
  modFadeB.playbackRate.value = rate;

  // Signal path
  input.connect(delayA);
  input.connect(delayB);
  delayA.connect(fadeA);
  delayB.connect(fadeB);
  fadeA.connect(output);
  fadeB.connect(output);

  // Modulation path
  modDelayA.connect(modDelayGainA);
  modDelayGainA.connect(delayA.delayTime);
  modDelayB.connect(modDelayGainB);
  modDelayGainB.connect(delayB.delayTime);

  modFadeA.connect(fadeA.gain);
  modFadeB.connect(fadeB.gain);

  const startTime = ctx.currentTime + 0.015;
  modDelayA.start(startTime, 0);
  modFadeA.start(startTime, 0);
  modDelayB.start(startTime, 0.5);
  modFadeB.start(startTime, 0.5);

  const stop = () => {
    for (const s of [modDelayA, modDelayB, modFadeA, modFadeB]) {
      try { s.stop(); } catch (_) {}
      try { s.disconnect(); } catch (_) {}
    }
    for (const n of [input, output, delayA, delayB, fadeA, fadeB, modDelayGainA, modDelayGainB]) {
      try { n.disconnect(); } catch (_) {}
    }
  };

  return { input, output, stop };
}

export class VoiceEffectsProcessor {
  constructor(audioCtx) {
    this.ctx = audioCtx;
    this.currentEffect = "normal";
    this.sourceNode = null;
    this.destinationNode = null;
    this.outputGain = null;
    this.monitorGain = null;
    this.monitorEnabled = false;
    this.isMuted = false;
    this.cleanupCallbacks = [];
  }

  setAudioContext(audioCtx) {
    this.ctx = audioCtx;
  }

  get processedStream() {
    return this.destinationNode?.stream || null;
  }

  get processedTrack() {
    return this.destinationNode?.stream?.getAudioTracks?.()[0] || null;
  }

  /**
   * Builds (or rebuilds) the Web Audio graph for the given raw mic stream and effectId.
   * Returns the processed MediaStreamAudioDestinationNode's audio track (or null for "normal").
   */
  apply(rawStream, effectId) {
    this.disposeGraph();
    this.currentEffect = effectId || "normal";

    if (this.currentEffect === "normal" || !rawStream || !this.ctx) {
      return null;
    }

    if (this.ctx.state === "suspended" || this.ctx.state === "interrupted") {
      this.ctx.resume().catch(() => {});
    }

    const ctx = this.ctx;
    const source = ctx.createMediaStreamSource(rawStream);
    const destination = ctx.createMediaStreamDestination();
    const outputGain = ctx.createGain();
    outputGain.gain.value = this.isMuted ? 0 : 1;

    const monitorGain = ctx.createGain();
    monitorGain.gain.value = this.monitorEnabled && !this.isMuted ? 0.65 : 0;

    // Safety limiter so effects never clip or jump wildly in loudness, with fast release so consonants stay crisp
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -9;
    limiter.knee.value = 12;
    limiter.ratio.value = 8;
    limiter.attack.value = 0.004;
    limiter.release.value = 0.045;

    this.sourceNode = source;
    this.destinationNode = destination;
    this.outputGain = outputGain;
    this.monitorGain = monitorGain;

    const nodes = [source, destination, outputGain, monitorGain, limiter];
    const cleanups = [];

    const connectToOut = (node) => {
      node.connect(limiter);
      limiter.connect(outputGain);
      outputGain.connect(destination);
      outputGain.connect(monitorGain);
      monitorGain.connect(ctx.destination);
    };

    switch (this.currentEffect) {
      case "deep": {
        // ~15% gentler pitch shift (0.80) + shorter 45ms grain window so start/end consonants are not smeared or swallowed
        const shifter = createPitchShifter(ctx, 0.8, 0.045);
        const hp = ctx.createBiquadFilter();
        hp.type = "highpass";
        hp.frequency.value = 75;

        const lowShelf = ctx.createBiquadFilter();
        lowShelf.type = "lowshelf";
        lowShelf.frequency.value = 180;
        lowShelf.gain.value = 3.8;

        const presence = ctx.createBiquadFilter();
        presence.type = "peaking";
        presence.frequency.value = 2600;
        presence.Q.value = 0.9;
        presence.gain.value = 5;

        const lp = ctx.createBiquadFilter();
        lp.type = "lowpass";
        lp.frequency.value = 5800;

        const boost = ctx.createGain();
        boost.gain.value = 0.92;

        source.connect(hp);
        hp.connect(shifter.input);
        shifter.output.connect(lowShelf);
        lowShelf.connect(presence);
        presence.connect(lp);
        lp.connect(boost);
        connectToOut(boost);

        nodes.push(hp, lowShelf, presence, lp, boost);
        cleanups.push(shifter.stop);
        break;
      }

      case "chipmunk": {
        const shifter = createPitchShifter(ctx, 1.48, 0.072);
        const hp = ctx.createBiquadFilter();
        hp.type = "highpass";
        hp.frequency.value = 150;

        const presence = ctx.createBiquadFilter();
        presence.type = "peaking";
        presence.frequency.value = 2200;
        presence.Q.value = 1.1;
        presence.gain.value = 4;

        const boost = ctx.createGain();
        boost.gain.value = 1.2;

        source.connect(hp);
        hp.connect(shifter.input);
        shifter.output.connect(presence);
        presence.connect(boost);
        connectToOut(boost);

        nodes.push(hp, presence, boost);
        cleanups.push(shifter.stop);
        break;
      }

      case "robot": {
        const hp = ctx.createBiquadFilter();
        hp.type = "highpass";
        hp.frequency.value = 180;

        const bp = ctx.createBiquadFilter();
        bp.type = "bandpass";
        bp.frequency.value = 1050;
        bp.Q.value = 0.9;

        const ringGain = ctx.createGain();
        ringGain.gain.value = 0;

        const osc = ctx.createOscillator();
        osc.type = "triangle";
        osc.frequency.value = 56;
        osc.start();

        const wetGain = ctx.createGain();
        wetGain.gain.value = 1.35;

        const dryGain = ctx.createGain();
        dryGain.gain.value = 0.22;

        const sum = ctx.createGain();

        source.connect(hp);
        hp.connect(ringGain);
        osc.connect(ringGain.gain);
        ringGain.connect(bp);
        bp.connect(wetGain);
        wetGain.connect(sum);

        hp.connect(dryGain);
        dryGain.connect(sum);

        connectToOut(sum);

        nodes.push(hp, bp, ringGain, wetGain, dryGain, sum);
        cleanups.push(() => {
          try { osc.stop(); } catch (_) {}
          try { osc.disconnect(); } catch (_) {}
        });
        break;
      }

      case "radio": {
        const hp = ctx.createBiquadFilter();
        hp.type = "highpass";
        hp.frequency.value = 460;
        hp.Q.value = 0.8;

        const lp = ctx.createBiquadFilter();
        lp.type = "lowpass";
        lp.frequency.value = 2750;
        lp.Q.value = 0.85;

        const mid = ctx.createBiquadFilter();
        mid.type = "peaking";
        mid.frequency.value = 1450;
        mid.Q.value = 1.2;
        mid.gain.value = 3.5;

        const shaper = ctx.createWaveShaper();
        shaper.curve = createDistortionCurve(5);
        shaper.oversample = "2x";

        // Compensate for WaveShaper small-signal gain so radio matches normal speech loudness
        const levelTrim = ctx.createGain();
        levelTrim.gain.value = 0.34;

        source.connect(hp);
        hp.connect(lp);
        lp.connect(mid);
        mid.connect(shaper);
        shaper.connect(levelTrim);
        connectToOut(levelTrim);

        nodes.push(hp, lp, mid, shaper, levelTrim);
        break;
      }

      case "echo": {
        const dry = ctx.createGain();
        dry.gain.value = 0.95;

        const wet = ctx.createGain();
        wet.gain.value = 0.5;

        const delay = ctx.createDelay(1.0);
        delay.delayTime.value = 0.24;

        const feedback = ctx.createGain();
        feedback.gain.value = 0.44;

        const fbFilter = ctx.createBiquadFilter();
        fbFilter.type = "lowpass";
        fbFilter.frequency.value = 2500;

        const sum = ctx.createGain();

        source.connect(dry);
        dry.connect(sum);

        source.connect(delay);
        delay.connect(fbFilter);
        fbFilter.connect(feedback);
        feedback.connect(delay);
        fbFilter.connect(wet);
        wet.connect(sum);

        connectToOut(sum);

        nodes.push(dry, wet, delay, feedback, fbFilter, sum);
        break;
      }

      case "alien": {
        const shifter = createPitchShifter(ctx, 1.24, 0.068);
        const modDelay = ctx.createDelay(0.08);
        modDelay.delayTime.value = 0.018;

        const lfo = ctx.createOscillator();
        lfo.type = "sine";
        lfo.frequency.value = 6.2;

        const lfoDepth = ctx.createGain();
        lfoDepth.gain.value = 0.0065;
        lfo.start();

        const shimmer = ctx.createBiquadFilter();
        shimmer.type = "peaking";
        shimmer.frequency.value = 1900;
        shimmer.Q.value = 1.4;
        shimmer.gain.value = 5;

        const boost = ctx.createGain();
        boost.gain.value = 1.15;

        source.connect(shifter.input);
        shifter.output.connect(modDelay);
        lfo.connect(lfoDepth);
        lfoDepth.connect(modDelay.delayTime);
        modDelay.connect(shimmer);
        shimmer.connect(boost);
        connectToOut(boost);

        nodes.push(modDelay, lfoDepth, shimmer, boost);
        cleanups.push(shifter.stop);
        cleanups.push(() => {
          try { lfo.stop(); } catch (_) {}
          try { lfo.disconnect(); } catch (_) {}
        });
        break;
      }

      default:
        return null;
    }

    this.cleanupCallbacks = [
      ...cleanups,
      () => {
        for (const n of nodes) {
          try { n.disconnect(); } catch (_) {}
        }
      },
    ];

    const track = destination.stream.getAudioTracks()[0] || null;
    if (track) {
      track.enabled = !this.isMuted;
    }
    return track;
  }

  setMuted(muted) {
    this.isMuted = Boolean(muted);
    if (this.outputGain && this.ctx) {
      this.outputGain.gain.setTargetAtTime(this.isMuted ? 0 : 1, this.ctx.currentTime, 0.015);
    }
    if (this.monitorGain && this.ctx) {
      this.monitorGain.gain.setTargetAtTime(
        this.monitorEnabled && !this.isMuted ? 0.65 : 0,
        this.ctx.currentTime,
        0.015
      );
    }
    const track = this.processedTrack;
    if (track) track.enabled = !this.isMuted;
  }

  setMonitorEnabled(enabled) {
    this.monitorEnabled = Boolean(enabled);
    if (this.monitorGain && this.ctx) {
      this.monitorGain.gain.setTargetAtTime(
        this.monitorEnabled && !this.isMuted ? 0.65 : 0,
        this.ctx.currentTime,
        0.02
      );
    }
  }

  disposeGraph() {
    const callbacks = this.cleanupCallbacks;
    this.cleanupCallbacks = [];
    for (const fn of callbacks) {
      try { fn(); } catch (_) {}
    }
    this.sourceNode = null;
    this.destinationNode = null;
    this.outputGain = null;
    this.monitorGain = null;
  }
}
