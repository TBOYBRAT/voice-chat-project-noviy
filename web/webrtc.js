// WebRTC full-mesh voice engine with:
// - W3C Perfect Negotiation (prevents stuck connections when either peer leaves/rejoins)
// - Background / screen-off survival (Media Session API + silent keep-alive audio + auto-recovery)
// - Automatic recovery on visibilitychange / pageshow / online / devicechange
// - Live headphone / Bluetooth / microphone device switching (setSinkId + hot replaceTrack)
import { VoiceEffectsProcessor } from "./voice-effects.js?v=58";

const DEVICE_PREFS_KEY = "voice_room_audio_devices_v1";
const BUILTIN_MIC_RE =
  /\b(earpiece|receiver|speakerphone|speaker|built[- ]?in|internal|iphone|ipad|ipod|default|communications)\b|приемник|приёмник|динамик|телефон|встроенн|по умолчанию/i;
const REAL_EXTERNAL_HEADSET_RE =
  /\b(bluetooth|airpods|earpods|beats|buds|earbud|earbuds|earphone|earphones|headphones|headphone|wireless|usb|wired|hands[- ]?free|carplay)\b|наушник|блютуз/i;
const HEADSET_LABEL_RE =
  /\b(bluetooth|airpods|earpods|beats|buds|earbud|earbuds|earphone|earphones|headphones|headphone|wireless|usb|wired|hands[- ]?free|carplay)\b|наушник|блютуз|гарнитур/i;

function isHeadsetLabel(label) {
  if (!label) return false;
  // Exclude built-in phone paths such as Android's "Headset earpiece" or iOS "Приемник"
  if (BUILTIN_MIC_RE.test(label) && !REAL_EXTERNAL_HEADSET_RE.test(label)) {
    return false;
  }
  return HEADSET_LABEL_RE.test(label);
}

// Tiny valid 8 kHz 16-bit mono WAV used on iOS (always active during call) and on Android
// ONLY while backgrounded (hidden) so foreground Samsung/Android stays pure STREAM_VOICE_CALL.
function createIosKeepAliveWavUrl() {
  try {
    if (typeof Blob === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
      return "";
    }
    const sampleRate = 8000;
    const numSamples = sampleRate; // 1 second loop
    const dataBytes = numSamples * 2;
    const buffer = new ArrayBuffer(44 + dataBytes);
    const view = new DataView(buffer);
    const writeStr = (offset, str) => {
      for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
    };
    writeStr(0, "RIFF");
    view.setUint32(4, 36 + dataBytes, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, "data");
    view.setUint32(40, dataBytes, true);
    // ±1 LSB (-90 dBFS, inaudible) so iOS CoreAudio never optimizes the loop away as dead silence
    for (let i = 0; i < numSamples; i++) {
      view.setInt16(44 + i * 2, i % 2 === 0 ? 1 : -1, true);
    }
    return URL.createObjectURL(new Blob([buffer], { type: "audio/wav" }));
  } catch (_) {
    return "";
  }
}

function loadDevicePrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(DEVICE_PREFS_KEY) || "{}");
    return {
      inputId: typeof raw.inputId === "string" ? raw.inputId : "",
      outputId: typeof raw.outputId === "string" ? raw.outputId : "",
    };
  } catch (_) {
    return { inputId: "", outputId: "" };
  }
}

function saveDevicePrefs(inputId, outputId) {
  try {
    localStorage.setItem(
      DEVICE_PREFS_KEY,
      JSON.stringify({ inputId: inputId || "", outputId: outputId || "" })
    );
  } catch (_) {
    // ignore storage errors
  }
}

// Note: On Android/Samsung Chrome, keep-alive WAV stays paused in the foreground
// so WebRTC keeps pure STREAM_VOICE_CALL routing, and only plays while hidden.

function detectIosDevice() {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return (
    /iP(ad|hone|od)/.test(ua) ||
    (navigator.platform === "MacIntel" && (navigator.maxTouchPoints || 0) > 1)
  );
}

// Gently raise Opus target bitrate from WebRTC's ~32 kbps default while keeping mono + FEC
// so overall voice quality improves cleanly without burning through the 20 GB/mo TURN quota.
const DEFAULT_OPUS_MAX_AVG_BITRATE = 64000;
const RESTART_BACKOFF_MS = [3000, 5000, 8000, 12000, 20000, 30000];
const MAX_AUTO_RESTART_ATTEMPTS = 8;
const MAX_LOCAL_CANDIDATES_PER_PC = 40;
const STALE_LOCAL_OFFER_MS = 8000;

function tuneOpusSdp(sdp, maxAvgBitrate = DEFAULT_OPUS_MAX_AVG_BITRATE) {
  if (!sdp || typeof sdp !== "string") return sdp;
  const eol = sdp.includes("\r\n") ? "\r\n" : "\n";
  const lines = sdp.split(eol);
  let opusPt = null;
  for (const line of lines) {
    const m = line.match(/^a=rtpmap:(\d+)\s+opus\/48000(?:\/\d+)?/i);
    if (m) {
      opusPt = m[1];
      break;
    }
  }
  if (!opusPt) return sdp;

  const fmtpPrefix = `a=fmtp:${opusPt} `;
  let updated = false;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith(fmtpPrefix)) {
      let params = lines[i].slice(fmtpPrefix.length).trim();
      if (/maxaveragebitrate=\d+/i.test(params)) {
        params = params.replace(/maxaveragebitrate=\d+/i, `maxaveragebitrate=${maxAvgBitrate}`);
      } else {
        params = params ? `${params};maxaveragebitrate=${maxAvgBitrate}` : `maxaveragebitrate=${maxAvgBitrate}`;
      }
      if (/stereo=\d+/i.test(params)) {
        params = params.replace(/stereo=\d+/i, "stereo=0");
      } else {
        params = `${params};stereo=0`;
      }
      if (!/useinbandfec=\d+/i.test(params)) {
        params = `${params};useinbandfec=1`;
      }
      lines[i] = `${fmtpPrefix}${params}`;
      updated = true;
      break;
    }
  }

  if (!updated) {
    const rtpmapIdx = lines.findIndex((l) => l.startsWith(`a=rtpmap:${opusPt} `));
    if (rtpmapIdx >= 0) {
      lines.splice(
        rtpmapIdx + 1,
        0,
        `${fmtpPrefix}minptime=10;useinbandfec=1;stereo=0;maxaveragebitrate=${maxAvgBitrate}`
      );
      updated = true;
    }
  }
  return updated ? lines.join(eol) : sdp;
}

export class WebRtcVoiceEngine {
  constructor({
    myUid,
    roomCode,
    turnConfig,
    hideIp = false,
    audioContainer,
    onSendSignal,
    onDiagnosticsChange,
    onAutoplayBlocked,
    onDevicesChanged,
    onPeerHealthChange,
    onNotice,
    onNotificationPermission,
  }) {
    this.myUid = myUid;
    this.roomCode = roomCode || "";
    this.turnConfig = turnConfig || {};
    this.hideIp = Boolean(hideIp);
    this.audioContainer = audioContainer;
    this.onSendSignal = onSendSignal;
    this.onDiagnosticsChange = onDiagnosticsChange;
    this.onAutoplayBlocked = onAutoplayBlocked;
    this.onDevicesChanged = onDevicesChanged;
    this.onPeerHealthChange = onPeerHealthChange;
    this.onNotice = onNotice;
    this.onNotificationPermission = onNotificationPermission;

    this.isIosDevice = detectIosDevice();
    const saved = loadDevicePrefs();
    // iOS Safari rotates media deviceIds between sessions; stale exact IDs cause
    // OverconstrainedError and slow multi-step getUserMedia retries on call start.
    this.selectedInputId = this.isIosDevice ? "" : saved.inputId;
    this.selectedOutputId = this.isIosDevice ? "" : saved.outputId;
    if (this.isIosDevice && (saved.inputId || saved.outputId)) {
      saveDevicePrefs("", "");
    }

    this.localStream = null;
    this.localAudioTrack = null;
    this.outgoingStream = null;
    this.outgoingAudioTrack = null;
    this.voiceEffect = "normal";
    this.voiceEffects = new VoiceEffectsProcessor(null);

    this.hasMicPermission = false;
    this.isMuted = true;
    this.initialized = false;
    this.isShuttingDown = false;
    this.isRecovering = false;
    this.acquiringMic = false;

    this.peerConnections = new Map();
    this.peerMeta = new Map(); // remoteUid -> { polite, makingOffer, ignoreOffer, createdAt, disconnectedAt, lastRestartAt }
    this.remoteAudioElements = new Map();
    this.remoteStreams = new Map();
    this.peerVolumes = new Map();
    this.pendingIce = new Map();
    this.speakingMap = new Map();

    this.audioCtx = null;
    this.localAnalyser = null;
    this.localAnalyserSource = null;
    this.remoteAnalysers = new Map();
    this.remoteAudioGains = new Map(); // iOS only: remoteUid -> { stream, source, gain }
    this.localRms = 0;
    this.signalsSent = 0;
    this.signalsReceived = 0;
    this.lastError = "";
    this.lastRouteInfo = {
      total: 0,
      relayPeers: 0,
      directPeers: 0,
      pendingPeers: 0,
      mode: "idle",
      pairTag: "",
      tx: 0,
      rx: 0,
    };

    this.watchdogTimer = null;
    this.deviceChangeTimer = null;
    this.knownHeadsetInputIds = new Set();
    this.signalQueues = new Map();
    this.mediaSessionActive = false;
    this.mediaSessionTitle = "";
    this.keepAliveEl = null;
    this.keepAliveUrl = "";
    this.androidKeepAlivePrimed = false;
    this.boundDeviceChange = () => this.handleDeviceChange();
  }

  get normalizedTurnUrls() {
    const raw = this.turnConfig?.urls ?? this.turnConfig?.url ?? "";
    if (Array.isArray(raw)) {
      return raw.map((u) => String(u || "").trim()).filter(Boolean);
    }
    const single = String(raw || "").trim();
    return single ? [single] : [];
  }

  get isTurnConfigured() {
    return Boolean(
      this.normalizedTurnUrls.length > 0 &&
        this.turnConfig?.username &&
        this.turnConfig?.credential
    );
  }

  get effectiveIceTransportPolicy() {
    return this.hideIp && this.isTurnConfigured ? "relay" : "all";
  }

  enableTurnFallbackForPeer(remoteUid) {
    if (!this.isTurnConfigured) return { enabled: false, needsRecreate: false };
    const meta = this.getOrCreatePeerMeta(remoteUid);
    if (meta.useTurn) return { enabled: false, needsRecreate: false };
    meta.useTurn = true;
    const pc = this.peerConnections.get(remoteUid);
    if (pc && pc.connectionState !== "closed" && typeof pc.setConfiguration === "function") {
      try {
        pc.setConfiguration({
          iceServers: this.buildIceServers(true),
          iceTransportPolicy: this.hideIp ? "relay" : "all",
        });
        return { enabled: true, needsRecreate: false };
      } catch (err) {
        this.lastError = `cfg:${err?.name || "err"}`;
        return { enabled: true, needsRecreate: true };
      }
    }
    return { enabled: true, needsRecreate: true };
  }

  setHideIp(enabled) {
    const next = Boolean(enabled);
    if (this.hideIp === next) return;
    this.hideIp = next;
    const activePeerUids = Array.from(this.peerConnections.keys());
    if (activePeerUids.length === 0) {
      this.publishDiagnostics();
      return;
    }
    for (const remoteUid of activePeerUids) {
      this.closePeer(remoteUid, { keepSignalQueue: true });
      const pc = this.createPeerConnection(remoteUid);
      if (pc) {
        // Always initiate a fresh offer regardless of polite/impolite role so mid-call toggle never stalls
        this.createAndSendOffer(remoteUid, pc, { iceRestart: false });
      }
    }
    this.emitPeerHealth();
    this.publishDiagnostics();
  }

  get isOutputSelectionSupported() {
    return (
      typeof HTMLMediaElement !== "undefined" &&
      typeof HTMLMediaElement.prototype.setSinkId === "function"
    );
  }

  get isAudioCtxSinkSupported() {
    return (
      typeof AudioContext !== "undefined" &&
      typeof AudioContext.prototype.setSinkId === "function"
    );
  }

  // --- MEDIA SESSION (keeps system media notification & background process active) ---
  setupMediaSession() {
    try {
      if (!("mediaSession" in navigator)) return;
      const nextTitle = this.roomCode ? `Комната ${this.roomCode}` : "Голосовая комната";
      if (!this.mediaSessionActive || this.mediaSessionTitle !== nextTitle) {
        if (typeof MediaMetadata === "function") {
          const resolveIcon = (relPath) => {
            try {
              if (typeof window !== "undefined" && window.location?.href) {
                return new URL(relPath, window.location.href).href;
              }
            } catch (_) {}
            return relPath;
          };
          navigator.mediaSession.metadata = new MediaMetadata({
            title: nextTitle,
            artist: "Webber",
            artwork: [
              { src: resolveIcon("./assets/icon-tboycall-192.png"), sizes: "192x192", type: "image/png" },
              { src: resolveIcon("./assets/icon-tboycall-512.png"), sizes: "512x512", type: "image/png" },
            ],
          });
        }
        if (!this.mediaSessionActive && typeof navigator.mediaSession.setActionHandler === "function") {
          navigator.mediaSession.setActionHandler("play", () => {
            this.unlockAudio();
          });
        }
        this.mediaSessionTitle = nextTitle;
        this.mediaSessionActive = true;
      }
      navigator.mediaSession.playbackState = "playing";
    } catch (_) {
      // ignore unsupported MediaSession quirks
    }
  }

  clearMediaSession() {
    this.mediaSessionActive = false;
    this.mediaSessionTitle = "";
    try {
      if (!("mediaSession" in navigator)) return;
      if (typeof navigator.mediaSession.setActionHandler === "function") {
        navigator.mediaSession.setActionHandler("play", null);
      }
      navigator.mediaSession.playbackState = "none";
      navigator.mediaSession.metadata = null;
    } catch (_) {}
  }

  setIosAudioSessionType(type) {
    if (!this.isIosDevice) return;
    try {
      if (typeof navigator !== "undefined" && navigator.audioSession) {
        // Avoid redundant reassignment: WebKit may briefly reset audio routing on write
        if (navigator.audioSession.type !== type) {
          navigator.audioSession.type = type;
        }
      }
    } catch (_) {
      // ignore unsupported or read-only audioSession
    }
  }

  handleVisibilityChange(visibilityState) {
    if (this.isShuttingDown) return;
    if (!this.isIosDevice) {
      if (visibilityState === "hidden") {
        if (!this.initialized) return;
        this.setupMediaSession();
        this.ensureKeepAlivePlaying(true);
        for (const [remoteUid, el] of this.remoteAudioElements.entries()) {
          const vol = this.getParticipantVolume(remoteUid);
          el.muted = vol === 0;
          if (el.paused && el.srcObject) {
            const p = el.play();
            if (p && typeof p.catch === "function") p.catch(() => {});
          }
        }
      } else if (this.keepAliveEl && !this.keepAliveEl.paused) {
        // Return Android foreground to pure WebRTC STREAM_VOICE_CALL
        try {
          this.keepAliveEl.pause();
        } catch (_) {}
      }
      return;
    }
    if (visibilityState === "hidden") {
      // Fully detach Web Audio GainNodes on background so suspended AudioContext never steals remote streams
      for (const uid of Array.from(this.remoteAudioGains.keys())) {
        this.disposeRemoteGain(uid);
      }
      const desiredSession = this.hasMicPermission ? "play-and-record" : "playback";
      this.setIosAudioSessionType(desiredSession);
      this.ensureKeepAlivePlaying();
      for (const [remoteUid, el] of this.remoteAudioElements.entries()) {
        const vol = this.getParticipantVolume(remoteUid);
        el.muted = vol === 0;
        el.volume = 1;
        if (el.paused && el.srcObject) {
          const p = el.play();
          if (p && typeof p.catch === "function") p.catch(() => {});
        }
      }
    } else {
      const desiredSession = this.hasMicPermission ? "play-and-record" : "playback";
      this.setIosAudioSessionType(desiredSession);
      this.ensureKeepAlivePlaying();
      this.syncRemoteGainStates();
    }
  }

  ensureKeepAliveElement() {
    if (this.keepAliveEl) return this.keepAliveEl;
    if (!this.keepAliveUrl) {
      this.keepAliveUrl = createIosKeepAliveWavUrl();
    }
    if (!this.keepAliveUrl || typeof document === "undefined" || !this.audioContainer) return null;
    const el = document.createElement("audio");
    el.src = this.keepAliveUrl;
    el.loop = true;
    el.preload = "auto";
    el.playsInline = true;
    el.muted = false;
    el.volume = this.isIosDevice ? 0.05 : 0.01;
    el.setAttribute("playsinline", "");
    el.setAttribute("aria-hidden", "true");
    el.dataset.keepAlive = this.isIosDevice ? "ios" : "android-bg";
    this.audioContainer.appendChild(el);
    this.keepAliveEl = el;
    return el;
  }

  primeAndroidKeepAlive() {
    if (this.isIosDevice || this.isShuttingDown) return;
    try {
      const el = this.ensureKeepAliveElement();
      if (!el) return;
      const p = el.play();
      if (p && typeof p.then === "function") {
        p.then(() => {
          this.androidKeepAlivePrimed = true;
          const isVisible =
            typeof document === "undefined" || document.visibilityState === "visible";
          if (!this.isIosDevice && isVisible && this.keepAliveEl === el) {
            try {
              el.pause();
            } catch (_) {}
          }
        }).catch(() => {});
      }
    } catch (_) {
      // ignore autoplay quirks until next user gesture
    }
  }

  ensureKeepAlivePlaying(allowAndroidBg = false) {
    // On Android, keep-alive plays ONLY when explicitly triggered while backgrounded.
    if (this.isShuttingDown || (!this.isIosDevice && !allowAndroidBg)) return;
    try {
      const el = this.ensureKeepAliveElement();
      if (!el) return;
      if (el.paused) {
        const p = el.play();
        if (p && typeof p.catch === "function") p.catch(() => {});
      }
    } catch (_) {
      // ignore autoplay quirks until next user gesture
    }
  }

  stopKeepAlive() {
    this.androidKeepAlivePrimed = false;
    if (this.keepAliveEl) {
      try {
        this.keepAliveEl.pause();
        this.keepAliveEl.removeAttribute("src");
        this.keepAliveEl.load?.();
        this.keepAliveEl.remove?.();
      } catch (_) {}
      this.keepAliveEl = null;
    }
    if (this.keepAliveUrl) {
      try {
        if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(this.keepAliveUrl);
        }
      } catch (_) {}
      this.keepAliveUrl = "";
    }
  }

  // --- AUDIO CONTEXT ---
  ensureAudioContext() {
    try {
      const Ctor = window.AudioContext || window.webkitAudioContext;
      if (!Ctor) return null;
      if (!this.audioCtx || this.audioCtx.state === "closed") {
        // Old GainNodes belong to the closed context; clear so they get recreated on the new one.
        for (const uid of Array.from(this.remoteAudioGains.keys())) {
          this.disposeRemoteGain(uid);
        }
        this.audioCtx = new Ctor();
        this.audioCtx.addEventListener("statechange", () => {
          if (
            !this.isShuttingDown &&
            this.initialized &&
            document.visibilityState === "visible" &&
            (this.audioCtx?.state === "suspended" || this.audioCtx?.state === "interrupted")
          ) {
            this.audioCtx.resume().catch(() => {});
          }
          this.syncRemoteGainStates();
        });
        if (this.selectedOutputId) {
          this.applySinkIdToAudioContext(this.selectedOutputId);
        }
      }
      this.voiceEffects.setAudioContext(this.audioCtx);
      if (this.audioCtx.state === "suspended" || this.audioCtx.state === "interrupted") {
        this.audioCtx.resume().catch(() => {});
      }
    } catch (_) {
      // ignore
    }
    return this.audioCtx;
  }

  needsAudioUnlock() {
    if (!this.audioCtx || this.audioCtx.state === "suspended" || this.audioCtx.state === "interrupted") {
      return true;
    }
    if (this.isIosDevice && this.keepAliveEl && this.keepAliveEl.paused) {
      return true;
    }
    for (const el of this.remoteAudioElements.values()) {
      if (el.srcObject && (el.paused || el.ended || el.readyState === 0)) {
        return true;
      }
    }
    return false;
  }

  unlockAudio() {
    if (this.isIosDevice) {
      this.setIosAudioSessionType(this.hasMicPermission ? "play-and-record" : "playback");
      this.ensureKeepAlivePlaying();
    } else if (!this.androidKeepAlivePrimed) {
      const isVisible = typeof document === "undefined" || document.visibilityState === "visible";
      if (isVisible) this.primeAndroidKeepAlive();
    }
    this.ensureAudioContext();
    return this.refreshRemotePlayback(false);
  }

  async refreshRemotePlayback(forceRebind = false) {
    let blocked = false;
    const promises = [];

    for (const [remoteUid, el] of this.remoteAudioElements.entries()) {
      const stream = this.remoteStreams.get(remoteUid);
      if (stream && (forceRebind || el.srcObject !== stream || el.ended)) {
        try {
          el.pause();
          el.srcObject = null;
          el.srcObject = stream;
        } catch (_) {
          // ignore
        }
      }
      this.applyRemoteVolume(remoteUid, el);
      if (this.selectedOutputId) {
        this.applySinkIdToElement(el, this.selectedOutputId);
      }

      if (forceRebind || el.paused || el.readyState === 0) {
        const p = el.play();
        if (p && typeof p.catch === "function") {
          promises.push(
            p.catch(() => {
              blocked = true;
            })
          );
        }
      }
    }

    await Promise.all(promises);
    if (this.onAutoplayBlocked) {
      this.onAutoplayBlocked(blocked && this.remoteAudioElements.size > 0);
    }
    return !blocked;
  }

  // --- START / SHUTDOWN ---
  async start(requestMic = true) {
    this.isShuttingDown = false;
    this.lastError = "";
    this.signalsSent = 0;
    this.signalsReceived = 0;
    if (this.isIosDevice) {
      // Clear any lingering audioSession state BEFORE getUserMedia so iOS routes cleanly
      this.setIosAudioSessionType("auto");
    } else {
      // Prime keep-alive synchronously inside the user gesture BEFORE awaiting mic prompt
      this.primeAndroidKeepAlive();
    }
    if (requestMic) {
      await this.tryAcquireMic({ deviceId: this.selectedInputId || "" });
    }
    if (this.isShuttingDown) return false;
    if (this.isIosDevice) {
      // Set play-and-record AFTER mic stream is active (recommended WebKit sequence)
      this.setIosAudioSessionType(this.hasMicPermission ? "play-and-record" : "playback");
      this.setupMediaSession();
      this.ensureKeepAlivePlaying();
    } else {
      // Activate MediaSession immediately on Android
      this.setupMediaSession();
      const isVisible = typeof document === "undefined" || document.visibilityState === "visible";
      if (
        requestMic &&
        isVisible &&
        typeof Notification !== "undefined" &&
        Notification.permission === "default"
      ) {
        try {
          const req = Notification.requestPermission();
          if (req && typeof req.then === "function") {
            req
              .then((perm) => {
                if (!this.isShuttingDown) this.onNotificationPermission?.(perm);
              })
              .catch(() => {});
          }
        } catch (_) {}
      }
    }
    this.ensureAudioContext();
    this.initialized = true;
    this.setMuted(!this.hasMicPermission);

    const initialDevices = await this.listAudioDevices();
    if (this.isShuttingDown) return false;
    // Clean up any built-in mic ID persisted by an older build so Bluetooth auto-switch stays active
    if (
      !this.isIosDevice &&
      this.selectedInputId &&
      initialDevices.inputs.some((d) => d.deviceId === this.selectedInputId && d.isBuiltin)
    ) {
      this.selectedInputId = "";
      saveDevicePrefs("", this.selectedOutputId);
    }
    this.knownHeadsetInputIds = new Set(
      initialDevices.inputs.filter((d) => d.isHeadset).map((d) => d.deviceId)
    );

    if (navigator.mediaDevices?.addEventListener) {
      navigator.mediaDevices.addEventListener("devicechange", this.boundDeviceChange);
    }
    this.startWatchdog();
    this.onDevicesChanged?.(initialDevices);
    this.publishDiagnostics();
    return this.hasMicPermission;
  }

  startWatchdog() {
    clearInterval(this.watchdogTimer);
    this.watchdogTimer = setInterval(() => {
      if (!this.initialized || this.isShuttingDown) return;
      this.runWatchdogTick();
    }, 1000);
  }

  runWatchdogTick() {
    // 1. Heal ended local mic track (e.g. Bluetooth headset dropped)
    if (
      this.hasMicPermission &&
      this.localAudioTrack &&
      this.localAudioTrack.readyState === "ended" &&
      !this.acquiringMic
    ) {
      this.tryAcquireMic({ deviceId: this.selectedInputId || "", allowFallback: true });
    }

    // 2. Keep AudioContext & remote playback alive when page is visible
    if (document.visibilityState === "visible") {
      if (
        this.audioCtx &&
        (this.audioCtx.state === "suspended" || this.audioCtx.state === "interrupted")
      ) {
        this.audioCtx.resume().catch(() => {});
      }
      let needsPlay = false;
      for (const el of this.remoteAudioElements.values()) {
        if (el.paused && el.srcObject) {
          needsPlay = true;
          break;
        }
      }
      if (needsPlay) this.refreshRemotePlayback(false);
    }

    // 3. Heal stuck / disconnected / failed peer connections
    const now = Date.now();
    let healthChanged = false;
    for (const [remoteUid, pc] of Array.from(this.peerConnections.entries())) {
      if (this.peerConnections.get(remoteUid) !== pc) continue;
      const meta = this.getOrCreatePeerMeta(remoteUid);
      const ice = pc.iceConnectionState;
      const conn = pc.connectionState;

      if (ice === "checking") {
        if (!meta.checkingSince) meta.checkingSince = now;
        const checkingMs = now - meta.checkingSince;
        const hasRemoteSdp = Boolean(pc.remoteDescription);
        const sdpAnchor = meta.remoteDescAt ? Math.max(meta.checkingSince, meta.remoteDescAt) : meta.checkingSince;
        const sdpCheckingMs = hasRemoteSdp ? now - sdpAnchor : 0;
        const remoteHasRelay = Boolean(meta.remoteIce?.relay > 0 || meta.remoteRelayAt > 0);
        let canTriggerFallback = false;
        if (!this.hideIp && this.isTurnConfigured && !meta.useTurn && hasRemoteSdp) {
          if (!meta.polite) {
            canTriggerFallback = sdpCheckingMs >= 1000;
          } else if (!remoteHasRelay) {
            canTriggerFallback = sdpCheckingMs >= 2000;
          } else {
            const relayWaitBase = meta.remoteRelayAt || sdpAnchor;
            canTriggerFallback = now - relayWaitBase >= 3000;
          }
        }
        if (canTriggerFallback && now >= (meta.nextRestartAllowedAt || 0)) {
          healthChanged = true;
          const fb = this.enableTurnFallbackForPeer(remoteUid);
          this.restartPeerConnection(remoteUid, {
            iceRestart: true,
            forceRecreate: fb.needsRecreate,
            justEnabledTurn: fb.enabled,
            respectCooldown: true,
          });
          continue;
        }
        if (!meta.iceHintShown && checkingMs >= 15000) {
          meta.iceHintShown = true;
          healthChanged = true;
          this.onNotice?.(
            this.isTurnConfigured
              ? "Не удаётся подключить звук — проверьте Wi-Fi или VPN"
              : "Wi-Fi или VPN блокируют звук — попробуйте мобильный интернет"
          );
        }
      } else {
        meta.checkingSince = 0;
        if (ice === "connected" || ice === "completed") {
          meta.iceHintShown = false;
          meta.iceErr = "";
          meta.turnErr = "";
        }
      }

      if (ice === "disconnected" || conn === "disconnected") {
        if (!meta.disconnectedAt) meta.disconnectedAt = now;
      } else {
        meta.disconnectedAt = 0;
      }

      const tooLongDisconnected = meta.disconnectedAt > 0 && now - meta.disconnectedAt >= 3000;
      const isFailed = ice === "failed" || conn === "failed" || conn === "closed";
      const staleLocalOffer =
        pc.signalingState === "have-local-offer" &&
        meta.lastOfferAt > 0 &&
        now - meta.lastOfferAt >= STALE_LOCAL_OFFER_MS &&
        ice !== "connected" &&
        ice !== "completed";
      // Only send a gentle initial offer if BOTH peers are completely idle for >7s with no remote description
      const stuckWaitingOffer =
        !pc.remoteDescription &&
        pc.signalingState === "stable" &&
        !meta.makingOffer &&
        now - meta.createdAt >= 7000 &&
        now - meta.lastRestartAt >= 10000 &&
        meta.restartAttempts < MAX_AUTO_RESTART_ATTEMPTS;

      if (isFailed || tooLongDisconnected || staleLocalOffer) {
        healthChanged = true;
        if (now >= (meta.nextRestartAllowedAt || 0) && meta.restartAttempts < MAX_AUTO_RESTART_ATTEMPTS) {
          let needsRecreate = staleLocalOffer;
          let enabled = false;
          if (this.shouldEnableTurnOnFailure(meta, now)) {
            const fb = this.enableTurnFallbackForPeer(remoteUid);
            needsRecreate = needsRecreate || fb.needsRecreate;
            enabled = fb.enabled;
          }
          this.restartPeerConnection(remoteUid, {
            iceRestart: true,
            forceRecreate: needsRecreate,
            justEnabledTurn: enabled,
            respectCooldown: true,
          });
        } else if (meta.restartAttempts >= MAX_AUTO_RESTART_ATTEMPTS && !meta.iceHintShown) {
          meta.iceHintShown = true;
          this.onNotice?.(
            this.isTurnConfigured
              ? "Не удаётся подключить звук — проверьте Wi-Fi или VPN"
              : "Wi-Fi или VPN блокируют звук — попробуйте мобильный интернет"
          );
        }
      } else if (stuckWaitingOffer) {
        healthChanged = true;
        meta.lastRestartAt = now;
        meta.nextRestartAllowedAt = now + RESTART_BACKOFF_MS[0];
        this.createAndSendOffer(remoteUid, pc, { iceRestart: false });
      }
    }

    if (healthChanged) this.emitPeerHealth();
  }

  // --- FULL AUDIO RECOVERY (called on wake-up, return from background, or user button) ---
  async recoverAudio(reason = "manual", { forceIceRestart = false, forceRebind = true } = {}) {
    if (!this.initialized || this.isShuttingDown || this.isRecovering) return false;
    this.isRecovering = true;
    try {
      // 1. Ensure iOS voice audio session & resume / rebuild AudioContext
      this.setIosAudioSessionType(this.hasMicPermission ? "play-and-record" : "playback");
      this.ensureAudioContext();
      if (this.audioCtx?.state === "suspended" || this.audioCtx?.state === "interrupted") {
        try {
          await this.audioCtx.resume();
        } catch (_) {}
      }

      // 2. Activate MediaSession only once a peer is actually connected
      this.ensureKeepAlivePlaying();
      if (this.getPeerHealthSummary().connected > 0) {
        this.setupMediaSession();
      }

      // 3. Verify local mic track (if it died during screen lock or BT disconnect, re-acquire)
      if (
        this.hasMicPermission &&
        (!this.localAudioTrack || this.localAudioTrack.readyState === "ended")
      ) {
        const wasMuted = this.isMuted;
        const ok = await this.tryAcquireMic({
          deviceId: this.selectedInputId || "",
          allowFallback: true,
        });
        if (ok) this.setMuted(wasMuted);
      }

      // 4. Refresh remote analysers so speaking indicators recover after AudioContext resume
      for (const [remoteUid, stream] of this.remoteStreams.entries()) {
        this.setupRemoteAnalyser(remoteUid, stream);
      }

      // 5. Rebind and replay every remote <audio> element (fixes frozen mobile decoders!)
      const playbackOk = await this.refreshRemotePlayback(forceRebind);

      // 6. Restart only genuinely broken peers (or all peers on explicit manual recovery).
      // When network changes (Wi-Fi -> 4G) and hideIp is off, reset TURN fallback so direct P2P gets retried first.
      const isNetworkHandover = reason === "online" || reason === "network";
      const now = Date.now();
      for (const [remoteUid, pc] of Array.from(this.peerConnections.entries())) {
        if (this.peerConnections.get(remoteUid) !== pc) continue;
        const meta = this.getOrCreatePeerMeta(remoteUid);
        const ice = pc.iceConnectionState;
        const conn = pc.connectionState;
        const inInitialHandshake = !forceIceRestart && (ice === "new" || ice === "checking");
        const broken =
          forceIceRestart ||
          (!inInitialHandshake &&
            (ice === "failed" ||
              conn === "failed" ||
              conn === "closed" ||
              ((ice === "disconnected" || conn === "disconnected") &&
                meta.disconnectedAt > 0 &&
                now - meta.disconnectedAt >= 5000)));

        if (broken && (forceIceRestart || now >= (meta.nextRestartAllowedAt || 0))) {
          await this.restartPeerConnection(remoteUid, {
            iceRestart: true,
            forceRecreate: isNetworkHandover || forceIceRestart,
            manual: forceIceRestart || isNetworkHandover,
            respectCooldown: !(forceIceRestart || isNetworkHandover),
          });
        }
      }

      this.emitPeerHealth();
      this.publishDiagnostics();
      return playbackOk;
    } finally {
      this.isRecovering = false;
    }
  }

  // --- AUDIO DEVICE DISCOVERY & ROUTING (HEADPHONES / BLUETOOTH / MICS) ---
  async listAudioDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) {
      return {
        inputs: [],
        outputs: [],
        selectedInputId: this.selectedInputId,
        selectedOutputId: this.selectedOutputId,
        outputSelectionSupported: this.isOutputSelectionSupported,
        hasHeadsetConnected: false,
      };
    }

    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      const rawInputs = all.filter((d) => d.kind === "audioinput");
      const rawOutputs = all.filter((d) => d.kind === "audiooutput");

      const activeTrackDeviceId =
        this.localAudioTrack?.getSettings?.()?.deviceId || this.selectedInputId || "";
      const inputs = rawInputs.map((d, idx) => {
        const rawLabel = d.label || "";
        const isHeadset = isHeadsetLabel(rawLabel);
        const isBuiltin =
          !isHeadset &&
          (d.deviceId === "default" || d.deviceId === "communications" || BUILTIN_MIC_RE.test(rawLabel));
        return {
          deviceId: d.deviceId,
          label: rawLabel || (d.deviceId === "default" ? "Микрофон по умолчанию" : `Микрофон ${idx + 1}`),
          isHeadset,
          isBuiltin,
        };
      });
      const outputs = rawOutputs.map((d, idx) => {
        const rawLabel = d.label || "";
        const isHeadset = isHeadsetLabel(rawLabel);
        const isBuiltin =
          !isHeadset &&
          (d.deviceId === "default" || d.deviceId === "communications" || BUILTIN_MIC_RE.test(rawLabel));
        return {
          deviceId: d.deviceId,
          label:
            rawLabel ||
            (d.deviceId === "default" ? "Динамик / наушники по умолчанию" : `Выход звука ${idx + 1}`),
          isHeadset,
          isBuiltin,
        };
      });

      const hasHeadsetConnected =
        inputs.some((d) => d.isHeadset) || outputs.some((d) => d.isHeadset);

      return {
        inputs,
        outputs,
        selectedInputId: this.selectedInputId,
        activeInputId: activeTrackDeviceId,
        selectedOutputId: this.selectedOutputId,
        outputSelectionSupported: this.isOutputSelectionSupported,
        hasHeadsetConnected,
      };
    } catch (_) {
      return {
        inputs: [],
        outputs: [],
        selectedInputId: this.selectedInputId,
        activeInputId: this.selectedInputId,
        selectedOutputId: this.selectedOutputId,
        outputSelectionSupported: this.isOutputSelectionSupported,
        hasHeadsetConnected: false,
      };
    }
  }

  async notifyDevicesChanged() {
    if (!this.onDevicesChanged) return;
    const info = await this.listAudioDevices();
    this.onDevicesChanged(info);
  }

  handleDeviceChange() {
    if (!this.initialized || this.isShuttingDown) return;
    clearTimeout(this.deviceChangeTimer);
    this.deviceChangeTimer = setTimeout(async () => {
      if (!this.initialized || this.isShuttingDown) return;
      const info = await this.listAudioDevices();

      // If preferred output was unplugged, smoothly return to system default
      let outputResetToDefault = false;
      if (
        this.selectedOutputId &&
        info.outputs.length > 0 &&
        !info.outputs.some((d) => d.deviceId === this.selectedOutputId)
      ) {
        this.selectedOutputId = "";
        outputResetToDefault = true;
        if (!this.isIosDevice) {
          saveDevicePrefs(this.selectedInputId, this.selectedOutputId);
        }
        this.onNotice?.("Наушники отключены — звук переведён на устройство по умолчанию");
      }

      // Auto-connect newly plugged Bluetooth/USB headset microphone whenever user is on default/built-in mic
      const currentHeadsets = info.inputs.filter((d) => d.isHeadset);
      const newlyConnectedHeadset = currentHeadsets.find(
        (d) => d.deviceId && d.deviceId !== "default" && !this.knownHeadsetInputIds.has(d.deviceId)
      );
      this.knownHeadsetInputIds = new Set(currentHeadsets.map((d) => d.deviceId));

      const usingBuiltinInput =
        !this.selectedInputId ||
        info.inputs.some((d) => d.deviceId === this.selectedInputId && d.isBuiltin);
      if (newlyConnectedHeadset && usingBuiltinInput && this.hasMicPermission) {
        const wasMuted = this.isMuted;
        this.selectedInputId = "";
        if (!this.isIosDevice) {
          saveDevicePrefs("", this.selectedOutputId);
        }
        const ok = await this.tryAcquireMic({
          deviceId: newlyConnectedHeadset.deviceId,
          allowFallback: true,
        });
        if (ok) {
          this.setMuted(wasMuted);
          this.onNotice?.("Гарнитура подключена");
        }
      }

      // If preferred mic was unplugged or current mic track died, smoothly re-acquire default mic
      const selectedInputMissing =
        this.selectedInputId &&
        info.inputs.length > 0 &&
        !info.inputs.some((d) => d.deviceId === this.selectedInputId);

      if (selectedInputMissing) {
        this.selectedInputId = "";
        if (!this.isIosDevice) {
          saveDevicePrefs(this.selectedInputId, this.selectedOutputId);
        }
        if (this.hasMicPermission) {
          const wasMuted = this.isMuted;
          const ok = await this.tryAcquireMic({ deviceId: "", allowFallback: true });
          if (ok) this.setMuted(wasMuted);
        }
        this.onNotice?.("Гарнитура отключена — микрофон переведён на телефон");
      } else if (
        this.hasMicPermission &&
        (!this.localAudioTrack || this.localAudioTrack.readyState === "ended")
      ) {
        const wasMuted = this.isMuted;
        const ok = await this.tryAcquireMic({
          deviceId: this.selectedInputId || "",
          allowFallback: true,
        });
        if (ok) this.setMuted(wasMuted);
      }

      // Re-apply output sink only when explicitly selected or reset from an unplugged device
      if (this.selectedOutputId || outputResetToDefault) {
        await this.applySinkIdToAll(this.selectedOutputId, { force: outputResetToDefault });
      }
      await this.refreshRemotePlayback(false);
      this.onDevicesChanged?.(info);
    }, 500);
  }

  async applySinkIdToElement(el, sinkId, { force = false } = {}) {
    if (!el || !this.isOutputSelectionSupported) return false;
    const target = sinkId || "";
    if (!force && !target) return true;
    if (typeof el.sinkId === "string" && el.sinkId === target) return true;
    try {
      await el.setSinkId(target);
      return true;
    } catch (err) {
      console.warn("setSinkId failed:", err);
      return false;
    }
  }

  async applySinkIdToAudioContext(sinkId, { force = false } = {}) {
    if (!this.audioCtx || !this.isAudioCtxSinkSupported) return false;
    const target = sinkId || "";
    if (!force && !target) return true;
    try {
      await this.audioCtx.setSinkId(target);
      return true;
    } catch (_) {
      return false;
    }
  }

  async applySinkIdToAll(sinkId, { force = false } = {}) {
    const tasks = [];
    for (const el of this.remoteAudioElements.values()) {
      tasks.push(this.applySinkIdToElement(el, sinkId, { force }));
    }
    tasks.push(this.applySinkIdToAudioContext(sinkId, { force }));
    const results = await Promise.all(tasks);
    return results.some(Boolean);
  }

  async setOutputDevice(deviceId) {
    this.selectedOutputId = deviceId || "";
    if (!this.isIosDevice) {
      saveDevicePrefs(this.selectedInputId, this.selectedOutputId);
    }
    if (!this.isOutputSelectionSupported) {
      this.notifyDevicesChanged();
      return false;
    }
    let ok = true;
    for (const el of this.remoteAudioElements.values()) {
      const applied = await this.applySinkIdToElement(el, this.selectedOutputId, { force: true });
      if (!applied) ok = false;
    }
    await this.applySinkIdToAudioContext(this.selectedOutputId, { force: true });
    await this.refreshRemotePlayback(false);
    this.notifyDevicesChanged();
    return ok;
  }

  async setInputDevice(deviceId) {
    const nextId = deviceId || "";
    const wasMuted = this.isMuted;
    const ok = await this.tryAcquireMic({ deviceId: nextId, allowFallback: false });
    if (ok) {
      this.selectedInputId = nextId;
      if (!this.isIosDevice) {
        saveDevicePrefs(this.selectedInputId, this.selectedOutputId);
      }
      this.setMuted(wasMuted);
      this.notifyDevicesChanged();
      return true;
    }
    this.notifyDevicesChanged();
    return false;
  }

  // --- MICROPHONE ACQUISITION ---
  async tryAcquireMic({ deviceId = this.selectedInputId || "", allowFallback = true } = {}) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.hasMicPermission = false;
      return false;
    }
    if (this.acquiringMic) return this.hasMicPermission;
    this.acquiringMic = true;

    const buildConstraints = (id) => ({
      audio: {
        ...(id
          ? { deviceId: this.isIosDevice && allowFallback ? { ideal: id } : { exact: id } }
          : {}),
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });

    try {
      let stream = null;
      try {
        stream = await navigator.mediaDevices.getUserMedia(buildConstraints(deviceId));
      } catch (err) {
        if (deviceId && allowFallback) {
          this.selectedInputId = "";
          if (!this.isIosDevice) {
            saveDevicePrefs("", this.selectedOutputId);
          }
          try {
            stream = await navigator.mediaDevices.getUserMedia(buildConstraints(""));
          } catch (_) {
            stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
          }
        } else if (allowFallback) {
          // Fallback to bare constraints when browser rejects echoCancellation/AEC combos
          stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        } else {
          throw err;
        }
      }

      if (this.isShuttingDown) {
        stream.getTracks().forEach((t) => {
          try { t.stop(); } catch (_) {}
        });
        return false;
      }

      const oldStream = this.localStream;
      const oldTrack = this.localAudioTrack;
      if (oldTrack) oldTrack.onended = null;

      this.localStream = stream;
      this.localAudioTrack = stream.getAudioTracks()[0] || null;
      this.hasMicPermission = Boolean(this.localAudioTrack);

      if (this.localAudioTrack) {
        const trackRef = this.localAudioTrack;
        trackRef.onended = () => {
          if (this.isShuttingDown || this.localAudioTrack !== trackRef) return;
          // Bluetooth headset disconnected or OS revoked mic — try to recover cleanly
          setTimeout(async () => {
            if (this.isShuttingDown || !this.initialized) return;
            const prevMuted = this.isMuted;
            const ok = await this.tryAcquireMic({
              deviceId: this.selectedInputId || "",
              allowFallback: true,
            });
            if (ok) this.setMuted(prevMuted);
            this.notifyDevicesChanged();
          }, 450);
        };

        this.ensureAudioContext();
        this.setupLocalAnalyser(stream);
        this.rebuildOutgoingTrack();
        this.syncOutgoingTrackToPeers(this.peerConnections.size > 0);
      }

      // Stop previous tracks only AFTER new track is wired in (zero dropout on switch!)
      if (oldStream && oldStream !== stream) {
        oldStream.getTracks().forEach((t) => {
          try { t.stop(); } catch (_) {}
        });
      }

      this.setMuted(!this.hasMicPermission ? true : this.isMuted);
      this.notifyDevicesChanged();
      return this.hasMicPermission;
    } catch (err) {
      this.lastError = `mic: ${err?.name || err?.message || "denied"}`;
      console.warn("Microphone access denied/unavailable:", err);
      if (!this.localAudioTrack || this.localAudioTrack.readyState === "ended") {
        this.hasMicPermission = false;
        this.isMuted = true;
      }
      return false;
    } finally {
      this.acquiringMic = false;
    }
  }

  // --- VOICE EFFECTS ---
  rebuildOutgoingTrack() {
    if (!this.localStream || !this.localAudioTrack) {
      this.voiceEffects.disposeGraph();
      this.outgoingStream = null;
      this.outgoingAudioTrack = null;
      return;
    }
    if (this.voiceEffect === "normal") {
      this.voiceEffects.disposeGraph();
      this.outgoingStream = this.localStream;
      this.outgoingAudioTrack = this.localAudioTrack;
      this.outgoingAudioTrack.enabled = !this.isMuted;
      return;
    }
    const ctx = this.ensureAudioContext();
    if (!ctx) {
      this.outgoingStream = this.localStream;
      this.outgoingAudioTrack = this.localAudioTrack;
      return;
    }
    this.voiceEffects.setMuted(this.isMuted);
    const processedTrack = this.voiceEffects.apply(this.localStream, this.voiceEffect);
    if (processedTrack && this.voiceEffects.processedStream) {
      this.outgoingStream = this.voiceEffects.processedStream;
      this.outgoingAudioTrack = processedTrack;
      this.localAudioTrack.enabled = !this.isMuted;
      this.outgoingAudioTrack.enabled = !this.isMuted;
    } else {
      this.outgoingStream = this.localStream;
      this.outgoingAudioTrack = this.localAudioTrack;
      this.outgoingAudioTrack.enabled = !this.isMuted;
    }
  }

  applyAudioSenderQuality(sender) {
    if (!sender || typeof sender.getParameters !== "function" || typeof sender.setParameters !== "function") {
      return;
    }
    try {
      const params = sender.getParameters();
      if (!params) return;
      if (!Array.isArray(params.encodings) || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      // Gentle Opus bitrate ceiling: clearer voice + crisp effects while staying well inside 20 GB/mo TURN quota
      const targetBitrate = this.voiceEffect !== "normal" ? 80000 : 64000;
      if (params.encodings[0].maxBitrate !== targetBitrate) {
        params.encodings[0].maxBitrate = targetBitrate;
        sender.setParameters(params).catch(() => {});
      }
    } catch (_) {
      // ignore unsupported browsers
    }
  }

  syncOutgoingTrackToPeers(allowRenegotiate = false) {
    const track = this.outgoingAudioTrack || this.localAudioTrack;
    const stream = this.outgoingStream || this.localStream;
    if (!track || !stream) return;

    for (const [remoteUid, pc] of this.peerConnections.entries()) {
      const sender = pc.getSenders().find((s) => s.track && s.track.kind === "audio");
      if (sender) {
        sender.replaceTrack(track).catch(() => {});
        this.applyAudioSenderQuality(sender);
      } else {
        const transceiver = pc.getTransceivers().find((t) => t.receiver?.track?.kind === "audio");
        if (transceiver) {
          if (allowRenegotiate && transceiver.direction === "recvonly") {
            transceiver.direction = "sendrecv";
          }
          transceiver.sender.replaceTrack(track).catch(() => {});
          this.applyAudioSenderQuality(transceiver.sender);
          if (allowRenegotiate && pc.signalingState === "stable") {
            this.createAndSendOffer(remoteUid, pc);
          }
        } else if (allowRenegotiate) {
          const addedSender = pc.addTrack(track, stream);
          this.applyAudioSenderQuality(addedSender);
          if (pc.signalingState === "stable") {
            this.createAndSendOffer(remoteUid, pc);
          }
        }
      }
    }
  }

  setVoiceEffect(effectId) {
    this.voiceEffect = effectId || "normal";
    this.unlockAudio();
    if (!this.hasMicPermission || !this.localStream) {
      this.publishDiagnostics();
      return;
    }
    this.rebuildOutgoingTrack();
    this.syncOutgoingTrackToPeers(false);
    this.publishDiagnostics();
  }

  setVoiceMonitor(enabled) {
    this.unlockAudio();
    this.voiceEffects.setMonitorEnabled(enabled);
  }

  // --- ANALYSERS (SPEAKING RINGS) ---
  setupLocalAnalyser(stream) {
    try {
      const ctx = this.ensureAudioContext();
      if (!ctx) return;
      if (this.localAnalyserSource) {
        try { this.localAnalyserSource.disconnect(); } catch (_) {}
        this.localAnalyserSource = null;
      }
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      this.localAnalyserSource = source;
      this.localAnalyser = { analyser, data: new Uint8Array(analyser.frequencyBinCount) };
    } catch (_) {
      this.localAnalyser = null;
    }
  }

  setupRemoteAnalyser(remoteUid, stream) {
    // Never attach a MediaStreamAudioSourceNode to remote WebRTC streams on iOS so native
    // <audio> keeps exclusive playback ownership even when AudioContext suspends in background.
    if (this.isIosDevice) return;
    // On modern browsers, getSynchronizationSources() reads real decoded RTP voice energy directly.
    // Avoid attaching a MediaStreamAudioSourceNode to remote WebRTC streams when unnecessary so
    // the <audio> element retains exclusive ownership of incoming playback on Android/Samsung Chrome.
    const hasSyncSources =
      typeof RTCRtpReceiver !== "undefined" &&
      typeof RTCRtpReceiver.prototype?.getSynchronizationSources === "function";
    if (hasSyncSources) {
      const old = this.remoteAnalysers.get(remoteUid);
      if (old?.source) {
        try { old.source.disconnect(); } catch (_) {}
      }
      this.remoteAnalysers.delete(remoteUid);
      return;
    }
    try {
      if (!this.audioCtx || this.audioCtx.state === "closed") return;
      const old = this.remoteAnalysers.get(remoteUid);
      if (old?.source) {
        try { old.source.disconnect(); } catch (_) {}
      }
      const source = this.audioCtx.createMediaStreamSource(stream);
      const analyser = this.audioCtx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      this.remoteAnalysers.set(remoteUid, {
        source,
        analyser,
        data: new Uint8Array(analyser.frequencyBinCount),
      });
    } catch (_) {
      // ignore if browser blocks analyser for remote stream
    }
  }

  setMuted(muted) {
    this.isMuted = this.hasMicPermission ? Boolean(muted) : true;
    this.voiceEffects.setMuted(this.isMuted);
    if (
      this.voiceEffect !== "normal" &&
      this.outgoingAudioTrack &&
      this.outgoingAudioTrack !== this.localAudioTrack
    ) {
      if (this.localAudioTrack) this.localAudioTrack.enabled = !this.isMuted;
      this.outgoingAudioTrack.enabled = !this.isMuted;
    } else if (this.localAudioTrack) {
      this.localAudioTrack.enabled = !this.isMuted;
    }
    if (this.isMuted) {
      this.speakingMap.set(this.myUid, false);
    }
  }

  setupRemoteGain(remoteUid, stream) {
    if (!this.isIosDevice || !stream) return null;
    const ctx = this.audioCtx;
    if (!ctx || ctx.state === "closed") return null;
    const existing = this.remoteAudioGains.get(remoteUid);
    if (existing && existing.stream === stream) return existing;
    this.disposeRemoteGain(remoteUid);
    try {
      const source = ctx.createMediaStreamSource(stream);
      const gain = ctx.createGain();
      gain.gain.value = this.getParticipantVolume(remoteUid);
      source.connect(gain);
      gain.connect(ctx.destination);
      const entry = { stream, source, gain };
      this.remoteAudioGains.set(remoteUid, entry);
      return entry;
    } catch (_) {
      return null;
    }
  }

  disposeRemoteGain(remoteUid) {
    const entry = this.remoteAudioGains.get(remoteUid);
    if (!entry) return;
    try { entry.source?.disconnect(); } catch (_) {}
    try { entry.gain?.disconnect(); } catch (_) {}
    this.remoteAudioGains.delete(remoteUid);
  }

  isRemoteGainActive(remoteUid) {
    if (!this.isIosDevice) return false;
    const vol = this.getParticipantVolume(remoteUid);
    // Only route through Web Audio GainNode on iOS while visible AND user lowered volume (<100%).
    // At 100% or in background (when iOS suspends AudioContext), let native <audio> play directly!
    const isVisible = typeof document === "undefined" || document.visibilityState === "visible";
    return Boolean(
      isVisible &&
        vol > 0 &&
        vol < 0.99 &&
        this.remoteAudioGains.has(remoteUid) &&
        this.audioCtx &&
        this.audioCtx.state === "running"
    );
  }

  applyRemoteVolume(remoteUid, el = this.remoteAudioElements.get(remoteUid)) {
    const vol = this.getParticipantVolume(remoteUid);
    const useGain = this.isRemoteGainActive(remoteUid);
    const gainEntry = this.remoteAudioGains.get(remoteUid);
    if (gainEntry?.gain) {
      const targetGain = useGain ? vol : 0;
      if (this.audioCtx && typeof gainEntry.gain.gain.setTargetAtTime === "function" && targetGain > 0) {
        try {
          gainEntry.gain.gain.setTargetAtTime(targetGain, this.audioCtx.currentTime, 0.015);
        } catch (_) {
          gainEntry.gain.gain.value = targetGain;
        }
      } else {
        gainEntry.gain.gain.value = targetGain;
      }
    }
    if (!el) return;
    if (useGain) {
      // Keep the raw <audio> element muted while Web Audio GainNode drives attenuated volume on iOS
      // (WebKit still requires the <audio> element to play so WebRTC keeps decoding audio).
      el.muted = true;
      el.volume = 0;
    } else {
      el.muted = vol === 0;
      el.volume = vol;
    }
  }

  syncRemoteGainStates() {
    if (!this.isIosDevice) return;
    const isVisible = typeof document === "undefined" || document.visibilityState === "visible";
    if (isVisible && this.audioCtx?.state === "running") {
      for (const [remoteUid, stream] of this.remoteStreams.entries()) {
        const vol = this.getParticipantVolume(remoteUid);
        if (vol > 0 && vol < 0.99) {
          this.setupRemoteGain(remoteUid, stream);
        } else {
          this.disposeRemoteGain(remoteUid);
        }
      }
    }
    for (const [remoteUid, el] of this.remoteAudioElements.entries()) {
      this.applyRemoteVolume(remoteUid, el);
    }
  }

  setParticipantVolume(remoteUid, volume) {
    const clamped = Math.max(0, Math.min(1, Number(volume)));
    this.peerVolumes.set(remoteUid, clamped);
    if (this.isIosDevice) {
      if (clamped > 0 && clamped < 0.99) {
        const ctx = this.ensureAudioContext();
        const stream = this.remoteStreams.get(remoteUid);
        if (ctx && stream) {
          this.setupRemoteGain(remoteUid, stream);
        }
      } else {
        this.disposeRemoteGain(remoteUid);
      }
    }
    this.applyRemoteVolume(remoteUid);
  }

  getParticipantVolume(remoteUid) {
    return this.peerVolumes.has(remoteUid) ? this.peerVolumes.get(remoteUid) : 1;
  }

  buildStunUrls() {
    const urls = [
      "stun:stun.l.google.com:19302",
      "stun:stun.cloudflare.com:3478",
    ];
    const seen = new Set(urls.map((u) => u.toLowerCase()));
    let derivedCount = 0;
    for (const raw of this.normalizedTurnUrls) {
      const lower = raw.toLowerCase();
      if (lower.startsWith("stun:")) {
        const clean = raw.split("?")[0];
        const key = clean.toLowerCase();
        if (!seen.has(key) && derivedCount < 1) {
          seen.add(key);
          urls.push(clean);
          derivedCount++;
        }
        continue;
      }
      // Derive at most 1 credential-free UDP STUN URL from turn: URLs (0 bytes of TURN relay quota).
      if (lower.startsWith("turn:") && !/transport\s*=\s*tcp/i.test(lower) && derivedCount < 1) {
        const stunUrl = "stun:" + raw.slice(5).split("?")[0];
        const key = stunUrl.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          urls.push(stunUrl);
          derivedCount++;
        }
      }
    }
    return urls;
  }

  buildIceServers(useTurn = false) {
    const servers = this.buildStunUrls().map((url) => ({ urls: url }));
    if (useTurn && this.isTurnConfigured) {
      const urls = this.normalizedTurnUrls;
      servers.push({
        urls: urls.length === 1 ? urls[0] : urls,
        username: this.turnConfig.username,
        credential: this.turnConfig.credential,
      });
    }
    return servers;
  }

  shouldEnableTurnOnFailure(meta, now = Date.now()) {
    if (this.hideIp || !this.isTurnConfigured || meta.useTurn) return false;
    if (!meta.polite) return true;
    const remoteHasRelay = Boolean(meta.remoteIce?.relay > 0 || meta.remoteRelayAt > 0);
    if (!remoteHasRelay) return true;
    return meta.remoteRelayAt > 0 && now - meta.remoteRelayAt >= 2000;
  }

  recordCandidateMeta(meta, side, candidateStr) {
    const cStr = String(candidateStr || "");
    if (!cStr) return;
    const isLocal = side === "local";
    if (/\.local\b/i.test(cStr)) {
      if (isLocal) meta.localMdns = true;
      else meta.remoteMdns = true;
    }
    const m = cStr.match(/\btyp\s+(host|srflx|relay)\b/i);
    if (m) {
      const t = m[1].toLowerCase();
      const bucket = isLocal ? meta.localIce : meta.remoteIce;
      bucket[t] = (bucket[t] || 0) + 1;
      if (!isLocal && t === "relay" && !meta.remoteRelayAt) {
        meta.remoteRelayAt = Date.now();
      }
      if (t === "host") {
        // Parse candidate IP (field index 4) strictly for anonymous IPv4 /24 subnet match & v6 flag.
        const parts = cStr.replace(/^a=candidate:/i, "").replace(/^candidate:/i, "").trim().split(/\s+/);
        const addr = parts[4] || "";
        if (addr && !/\.local$/i.test(addr)) {
          const v4 = addr.match(/^(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}$/);
          if (v4) {
            (isLocal ? meta.localV4Prefixes : meta.remoteV4Prefixes).add(v4[1]);
          } else if (addr.includes(":")) {
            if (isLocal) meta.localHostV6 = true;
            else meta.remoteHostV6 = true;
          }
        }
      }
    }
  }

  getOrCreatePeerMeta(remoteUid) {
    let meta = this.peerMeta.get(remoteUid);
    if (!meta) {
      meta = {
        polite: this.myUid > remoteUid,
        makingOffer: false,
        ignoreOffer: false,
        useTurn: false,
        createdAt: Date.now(),
        disconnectedAt: 0,
        lastRestartAt: 0,
        nextRestartAllowedAt: 0,
        restartAttempts: 0,
        lastOfferAt: 0,
        checkingSince: 0,
        remoteDescAt: 0,
        remoteRelayAt: 0,
        iceHintShown: false,
        localIce: { host: 0, srflx: 0, relay: 0 },
        remoteIce: { host: 0, srflx: 0, relay: 0 },
        sentCandidates: new Set(),
        localMdns: false,
        remoteMdns: false,
        localV4Prefixes: new Set(),
        remoteV4Prefixes: new Set(),
        localHostV6: false,
        remoteHostV6: false,
        iceErr: "",
        turnErr: "",
      };
      this.peerMeta.set(remoteUid, meta);
    }
    return meta;
  }

  getPeerHealthSummary() {
    const total = this.peerConnections.size;
    let connected = 0;
    let reconnecting = 0;
    let iceBlocked = false;
    const now = Date.now();
    for (const [remoteUid, pc] of this.peerConnections.entries()) {
      const ice = pc.iceConnectionState;
      const conn = pc.connectionState;
      const meta = this.peerMeta.get(remoteUid);
      if (ice === "connected" || ice === "completed" || conn === "connected") {
        connected++;
      } else if (ice === "disconnected" || ice === "failed" || conn === "disconnected" || conn === "failed") {
        reconnecting++;
      } else if (
        ice === "checking" &&
        meta &&
        (meta.iceHintShown || (meta.checkingSince > 0 && now - meta.checkingSince >= 8000))
      ) {
        iceBlocked = true;
      }
    }
    return { total, connected, reconnecting, iceBlocked };
  }

  emitPeerHealth() {
    if (this.onPeerHealthChange) {
      this.onPeerHealthChange(this.getPeerHealthSummary());
    }
  }

  // --- PEER SYNC & CONNECTION LIFECYCLE ---
  syncPeers(activePeerUids) {
    if (!this.initialized) return;
    const others = new Set(activePeerUids.filter((u) => u && u !== this.myUid));

    for (const remoteUid of Array.from(this.peerConnections.keys())) {
      if (!others.has(remoteUid)) {
        this.closePeer(remoteUid);
      }
    }

    for (const remoteUid of others) {
      const existingPc = this.peerConnections.get(remoteUid);
      if (!existingPc) {
        const pc = this.createPeerConnection(remoteUid);
        if (pc && this.myUid < remoteUid) {
          this.createAndSendOffer(remoteUid, pc, { iceRestart: false });
        }
      } else if (
        existingPc.connectionState === "failed" ||
        existingPc.connectionState === "closed" ||
        existingPc.iceConnectionState === "failed"
      ) {
        this.restartPeerConnection(remoteUid, { iceRestart: true, respectCooldown: true });
      }
    }
    this.emitPeerHealth();
    this.publishDiagnostics();
  }

  createPeerConnection(remoteUid) {
    const meta = this.getOrCreatePeerMeta(remoteUid);
    meta.createdAt = Date.now();
    meta.disconnectedAt = 0;
    meta.lastOfferAt = 0;
    meta.checkingSince = 0;
    meta.remoteDescAt = 0;
    meta.remoteRelayAt = 0;
    meta.iceHintShown = false;
    meta.localIce = { host: 0, srflx: 0, relay: 0 };
    meta.remoteIce = { host: 0, srflx: 0, relay: 0 };
    meta.sentCandidates = new Set();
    meta.localMdns = false;
    meta.remoteMdns = false;
    meta.localV4Prefixes = new Set();
    meta.remoteV4Prefixes = new Set();
    meta.localHostV6 = false;
    meta.remoteHostV6 = false;
    meta.iceErr = "";
    meta.turnErr = "";
    meta.makingOffer = false;
    meta.ignoreOffer = false;

    // Always gather STUN and TURN candidates in parallel (iceTransportPolicy stays "all"):
    // RFC 8445 prefers direct P2P (host/srflx) with zero relayed audio when possible,
    // while TURN relay is ready instantly with no extra roundtrip when P2P is blocked.
    if (this.isTurnConfigured) {
      meta.useTurn = true;
    }
    const useTurn = Boolean(this.hideIp || meta.useTurn);
    const rtcCfg = {
      iceServers: this.buildIceServers(useTurn),
      sdpSemantics: "unified-plan",
    };
    if (this.hideIp && this.isTurnConfigured) {
      rtcCfg.iceTransportPolicy = "relay";
    }
    const pc = new RTCPeerConnection(rtcCfg);
    const isCurrent = () => !this.isShuttingDown && this.peerConnections.get(remoteUid) === pc;

    pc.onicecandidateerror = (event) => {
      if (!isCurrent() || !event?.errorCode) return;
      const code = String(event.errorCode);
      const urlStr = String(event.url || "").toLowerCase();
      if (urlStr.startsWith("turn:") || urlStr.startsWith("turns:")) {
        meta.turnErr = code;
      }
      meta.iceErr = code;
    };

    pc.onicecandidate = (event) => {
      if (!isCurrent() || !event.candidate) return;
      const cStr = event.candidate.candidate || "";
      if (!cStr) return;
      if (meta.sentCandidates.has(cStr)) return;
      if (meta.sentCandidates.size >= MAX_LOCAL_CANDIDATES_PER_PC) return;
      meta.sentCandidates.add(cStr);
      this.recordCandidateMeta(meta, "local", cStr);
      this.signalsSent++;
      this.onSendSignal(remoteUid, "ice", {
        candidate: cStr,
        sdpMid: event.candidate.sdpMid || "",
        sdpMLineIndex:
          typeof event.candidate.sdpMLineIndex === "number" ? event.candidate.sdpMLineIndex : 0,
      });
    };

    pc.oniceconnectionstatechange = () => {
      if (!isCurrent()) return;
      const s = pc.iceConnectionState;
      if (s === "checking") {
        if (!meta.checkingSince) meta.checkingSince = Date.now();
      } else if (s === "failed") {
        meta.checkingSince = 0;
        const now = Date.now();
        let needsRecreate = false;
        let enabled = false;
        if (this.shouldEnableTurnOnFailure(meta, now)) {
          const fb = this.enableTurnFallbackForPeer(remoteUid);
          needsRecreate = fb.needsRecreate;
          enabled = fb.enabled;
        }
        this.restartPeerConnection(remoteUid, {
          iceRestart: true,
          forceRecreate: needsRecreate,
          justEnabledTurn: enabled,
          respectCooldown: true,
        });
      } else if (s === "connected" || s === "completed") {
        meta.disconnectedAt = 0;
        meta.checkingSince = 0;
        meta.lastOfferAt = 0;
        meta.restartAttempts = 0;
        meta.nextRestartAllowedAt = 0;
        meta.iceHintShown = false;
        meta.iceErr = "";
        meta.turnErr = "";
        this.setupMediaSession();
        this.ensureRemoteTracksBound(remoteUid, pc);
        this.refreshRemotePlayback(false);
      } else {
        meta.checkingSince = 0;
      }
      this.emitPeerHealth();
      this.publishDiagnostics();
    };

    pc.onconnectionstatechange = () => {
      if (!isCurrent()) return;
      const s = pc.connectionState;
      if (s === "failed") {
        const now = Date.now();
        let needsRecreate = false;
        let enabled = false;
        if (this.shouldEnableTurnOnFailure(meta, now)) {
          const fb = this.enableTurnFallbackForPeer(remoteUid);
          needsRecreate = fb.needsRecreate;
          enabled = fb.enabled;
        }
        this.restartPeerConnection(remoteUid, {
          iceRestart: true,
          forceRecreate: needsRecreate,
          justEnabledTurn: enabled,
          respectCooldown: true,
        });
      } else if (s === "connected") {
        meta.disconnectedAt = 0;
        meta.lastOfferAt = 0;
        meta.restartAttempts = 0;
        meta.nextRestartAllowedAt = 0;
        meta.iceHintShown = false;
        meta.iceErr = "";
        meta.turnErr = "";
        this.setupMediaSession();
        this.ensureRemoteTracksBound(remoteUid, pc);
        this.refreshRemotePlayback(false);
      }
      this.emitPeerHealth();
      this.publishDiagnostics();
    };

    pc.onsignalingstatechange = () => {
      if (!isCurrent()) return;
      if (pc.signalingState === "stable") {
        meta.ignoreOffer = false;
      }
      this.publishDiagnostics();
    };

    pc.ontrack = (event) => {
      if (!isCurrent()) return;
      const track = event.track;
      if (track.kind !== "audio") return;
      const stream =
        event.streams && event.streams[0] ? event.streams[0] : new MediaStream([track]);
      track.onunmute = () => {
        if (!isCurrent()) return;
        this.attachRemoteStream(remoteUid, stream, false);
      };
      this.attachRemoteStream(remoteUid, stream, false);
    };

    const sendTrack = this.outgoingAudioTrack || this.localAudioTrack;
    const sendStream = this.outgoingStream || this.localStream;
    if (sendTrack && sendStream) {
      const addedSender = pc.addTrack(sendTrack, sendStream);
      this.applyAudioSenderQuality(addedSender);
    } else {
      pc.addTransceiver("audio", { direction: "recvonly" });
    }

    this.peerConnections.set(remoteUid, pc);
    return pc;
  }

  async restartPeerConnection(
    remoteUid,
    {
      iceRestart = true,
      forceRecreate = false,
      justEnabledTurn = false,
      respectCooldown = false,
      manual = false,
    } = {}
  ) {
    if (!this.initialized || this.isShuttingDown) return;
    const now = Date.now();
    const prevMeta = this.getOrCreatePeerMeta(remoteUid);
    if (manual) {
      prevMeta.restartAttempts = 0;
      prevMeta.nextRestartAllowedAt = 0;
    } else if (!justEnabledTurn) {
      if (prevMeta.restartAttempts >= MAX_AUTO_RESTART_ATTEMPTS) {
        return;
      }
      if (respectCooldown && now < (prevMeta.nextRestartAllowedAt || 0)) {
        return;
      }
    }

    const keepUseTurn = Boolean(prevMeta.useTurn);
    const nextAttempts = manual
      ? 0
      : justEnabledTurn
        ? prevMeta.restartAttempts
        : prevMeta.restartAttempts + 1;
    const backoffDelay =
      RESTART_BACKOFF_MS[Math.min(Math.max(0, nextAttempts - 1), RESTART_BACKOFF_MS.length - 1)];

    prevMeta.restartAttempts = nextAttempts;
    prevMeta.lastRestartAt = now;
    prevMeta.nextRestartAllowedAt = now + backoffDelay;

    let pc = this.peerConnections.get(remoteUid);
    const staleLocalOffer =
      Boolean(pc) &&
      pc.signalingState === "have-local-offer" &&
      prevMeta.lastOfferAt > 0 &&
      now - prevMeta.lastOfferAt >= STALE_LOCAL_OFFER_MS;
    const mustRecreate =
      forceRecreate ||
      !pc ||
      pc.connectionState === "closed" ||
      pc.signalingState === "closed" ||
      staleLocalOffer ||
      nextAttempts >= 2 ||
      (justEnabledTurn && pc.signalingState !== "stable");
    if (mustRecreate) {
      this.closePeer(remoteUid, { keepSignalQueue: true });
      const nextMeta = this.getOrCreatePeerMeta(remoteUid);
      nextMeta.useTurn = keepUseTurn;
      nextMeta.restartAttempts = nextAttempts;
      nextMeta.lastRestartAt = now;
      nextMeta.nextRestartAllowedAt = now + backoffDelay;
      pc = this.createPeerConnection(remoteUid);
    }

    if (pc.signalingState === "stable") {
      await this.createAndSendOffer(remoteUid, pc, { iceRestart: !mustRecreate && iceRestart });
    }
  }

  ensureRemoteTracksBound(remoteUid, pc) {
    if (!pc || typeof pc.getReceivers !== "function") return false;
    const liveTrack = pc
      .getReceivers()
      .map((r) => r.track)
      .find((t) => t && t.kind === "audio" && t.readyState === "live");
    if (!liveTrack) return false;
    const currentStream = this.remoteStreams.get(remoteUid);
    const hasCurrentTrack =
      currentStream &&
      typeof currentStream.getAudioTracks === "function" &&
      currentStream.getAudioTracks().some((t) => t.id === liveTrack.id && t.readyState === "live");
    const el = this.remoteAudioElements.get(remoteUid);
    if (!hasCurrentTrack || !el || el.srcObject !== currentStream) {
      const nextStream = hasCurrentTrack ? currentStream : new MediaStream([liveTrack]);
      this.attachRemoteStream(remoteUid, nextStream, !hasCurrentTrack);
      return true;
    }
    return false;
  }

  attachRemoteStream(remoteUid, stream, forceRebind = false) {
    this.remoteStreams.set(remoteUid, stream);
    let el = this.remoteAudioElements.get(remoteUid);
    if (!el) {
      el = document.createElement("audio");
      el.autoplay = true;
      el.playsInline = true;
      el.muted = false;
      el.setAttribute("playsinline", "");
      el.setAttribute("webkit-playsinline", "");
      el.setAttribute("autoplay", "");
      el.dataset.peerUid = remoteUid;
      if (this.isIosDevice) {
        let lastPauseResumeAt = 0;
        el.addEventListener("pause", () => {
          if (this.isShuttingDown || !this.initialized || !el.srcObject) return;
          const now = Date.now();
          if (now - lastPauseResumeAt < 800) return;
          lastPauseResumeAt = now;
          const p = el.play();
          if (p && typeof p.catch === "function") p.catch(() => {});
        });
      }
      this.audioContainer.appendChild(el);
      this.remoteAudioElements.set(remoteUid, el);
    }
    if (forceRebind || el.srcObject !== stream) {
      try {
        if (forceRebind) {
          el.pause();
          el.srcObject = null;
        }
        el.srcObject = stream;
      } catch (_) {}
    }
    if (this.isIosDevice) {
      this.setIosAudioSessionType(this.hasMicPermission ? "play-and-record" : "playback");
      this.setupMediaSession();
      this.ensureKeepAlivePlaying();
      const vol = this.getParticipantVolume(remoteUid);
      const isVisible = typeof document === "undefined" || document.visibilityState === "visible";
      if (isVisible && vol > 0 && vol < 0.99) {
        this.ensureAudioContext();
        this.setupRemoteGain(remoteUid, stream);
      }
    }
    this.applyRemoteVolume(remoteUid, el);
    if (this.selectedOutputId) {
      this.applySinkIdToElement(el, this.selectedOutputId);
    }

    const playPromise = el.play();
    if (playPromise && typeof playPromise.catch === "function") {
      playPromise
        .then(() => {
          if (this.onAutoplayBlocked) this.onAutoplayBlocked(false);
        })
        .catch((err) => {
          this.lastError = `play: ${err?.name || "blocked"}`;
          if (this.onAutoplayBlocked) this.onAutoplayBlocked(true);
        });
    }
    this.setupRemoteAnalyser(remoteUid, stream);
    this.emitPeerHealth();
    this.publishDiagnostics();
  }

  async createAndSendOffer(remoteUid, pc, { iceRestart = false } = {}) {
    if (this.isShuttingDown || !pc || this.peerConnections.get(remoteUid) !== pc) return;
    if (pc.signalingState === "closed") return;
    const meta = this.getOrCreatePeerMeta(remoteUid);
    if (meta.makingOffer) return;
    meta.makingOffer = true;
    try {
      const offer = await pc.createOffer({
        offerToReceiveAudio: true,
        offerToReceiveVideo: false,
        iceRestart,
      });
      if (this.isShuttingDown || this.peerConnections.get(remoteUid) !== pc) return;
      if (pc.signalingState !== "stable" && pc.signalingState !== "have-local-offer") return;
      const tunedOffer = { type: offer.type, sdp: tuneOpusSdp(offer.sdp) };
      try {
        await pc.setLocalDescription(tunedOffer);
      } catch (_) {
        await pc.setLocalDescription(offer);
      }
      if (this.isShuttingDown || this.peerConnections.get(remoteUid) !== pc) return;
      meta.lastOfferAt = Date.now();
      this.signalsSent++;
      this.onSendSignal(remoteUid, "offer", { sdp: pc.localDescription?.sdp || tunedOffer.sdp });
    } catch (err) {
      this.lastError = `offer: ${err?.name || err?.message || "err"}`;
      console.warn("createOffer failed:", remoteUid, err);
    } finally {
      meta.makingOffer = false;
    }
  }

  async createAndSendAnswer(remoteUid, pc) {
    if (this.isShuttingDown || !pc || this.peerConnections.get(remoteUid) !== pc) return;
    if (pc.signalingState !== "have-remote-offer") return;
    try {
      const answer = await pc.createAnswer({
        offerToReceiveAudio: true,
        offerToReceiveVideo: false,
      });
      if (this.isShuttingDown || this.peerConnections.get(remoteUid) !== pc) return;
      if (pc.signalingState !== "have-remote-offer") return;
      const tunedAnswer = { type: answer.type, sdp: tuneOpusSdp(answer.sdp) };
      try {
        await pc.setLocalDescription(tunedAnswer);
      } catch (_) {
        await pc.setLocalDescription(answer);
      }
      if (this.isShuttingDown || this.peerConnections.get(remoteUid) !== pc) return;
      this.signalsSent++;
      this.onSendSignal(remoteUid, "answer", { sdp: pc.localDescription?.sdp || tunedAnswer.sdp });
    } catch (err) {
      this.lastError = `answer: ${err?.name || err?.message || "err"}`;
      console.warn("createAnswer failed:", remoteUid, err);
    }
  }

  // Serialized per-peer W3C Perfect Negotiation signal handler
  handleIncomingSignal(signal) {
    if (!this.initialized || this.isShuttingDown || !signal || !signal.fromUid || signal.fromUid === this.myUid) {
      return Promise.resolve();
    }
    const remoteUid = signal.fromUid;
    const prev = this.signalQueues.get(remoteUid) || Promise.resolve();
    const next = prev
      .then(() => this.processIncomingSignal(signal))
      .catch((err) => console.warn("signal queue error:", remoteUid, err));
    this.signalQueues.set(remoteUid, next);
    return next;
  }

  async processIncomingSignal(signal) {
    if (!this.initialized || this.isShuttingDown) return;
    this.signalsReceived++;
    const remoteUid = signal.fromUid;

    if (signal.kind === "bye") {
      this.closePeer(remoteUid);
      this.emitPeerHealth();
      this.publishDiagnostics();
      return;
    }

    if (signal.kind === "offer" && signal.sdp) {
      let pc = this.peerConnections.get(remoteUid);
      const pcBroken =
        !pc ||
        pc.connectionState === "closed" ||
        pc.signalingState === "closed" ||
        pc.iceConnectionState === "failed" ||
        pc.connectionState === "failed";
      if (pcBroken) {
        if (pc) this.closePeer(remoteUid, { keepSignalQueue: true });
        pc = this.createPeerConnection(remoteUid);
      }
      const meta = this.getOrCreatePeerMeta(remoteUid);
      const offerCollision = meta.makingOffer || pc.signalingState !== "stable";
      meta.ignoreOffer = !meta.polite && offerCollision;
      if (meta.ignoreOffer) {
        return;
      }

      const applyOfferAndAnswer = async (targetPc, targetMeta, allowRollback) => {
        if (allowRollback) {
          await targetPc.setLocalDescription({ type: "rollback" }).catch(() => {});
        }
        await targetPc.setRemoteDescription(new RTCSessionDescription({ type: "offer", sdp: signal.sdp }));
        if (this.peerConnections.get(remoteUid) !== targetPc) return;
        targetMeta.lastOfferAt = 0;
        if (/\btyp\s+relay\b/i.test(signal.sdp) && !targetMeta.remoteRelayAt) {
          targetMeta.remoteRelayAt = Date.now();
        }
        if (!targetMeta.remoteDescAt) targetMeta.remoteDescAt = Date.now();
        targetMeta.ignoreOffer = false;
        await this.flushPendingIce(remoteUid, targetPc);
        await this.createAndSendAnswer(remoteUid, targetPc);
      };

      try {
        await applyOfferAndAnswer(pc, meta, offerCollision && meta.polite);
      } catch (err) {
        if (err?.name === "InvalidStateError" || err?.name === "OperationError") {
          try {
            this.closePeer(remoteUid, { keepSignalQueue: true });
            const freshPc = this.createPeerConnection(remoteUid);
            const freshMeta = this.getOrCreatePeerMeta(remoteUid);
            await applyOfferAndAnswer(freshPc, freshMeta, false);
            return;
          } catch (retryErr) {
            this.lastError = `rxOffer: ${retryErr?.name || retryErr?.message || "err"}`;
            console.warn("handle offer retry failed:", remoteUid, retryErr);
            return;
          }
        }
        this.lastError = `rxOffer: ${err?.name || err?.message || "err"}`;
        console.warn("handle offer failed:", remoteUid, err);
      }
      return;
    }

    if (signal.kind === "answer" && signal.sdp) {
      const pc = this.peerConnections.get(remoteUid);
      if (!pc || pc.signalingState !== "have-local-offer") return;
      const meta = this.getOrCreatePeerMeta(remoteUid);
      try {
        await pc.setRemoteDescription(new RTCSessionDescription({ type: "answer", sdp: signal.sdp }));
        if (this.peerConnections.get(remoteUid) !== pc) return;
        meta.lastOfferAt = 0;
        if (/\btyp\s+relay\b/i.test(signal.sdp) && !meta.remoteRelayAt) {
          meta.remoteRelayAt = Date.now();
        }
        if (!meta.remoteDescAt) meta.remoteDescAt = Date.now();
        meta.ignoreOffer = false;
        await this.flushPendingIce(remoteUid, pc);
      } catch (err) {
        this.lastError = `rxAnswer: ${err?.name || err?.message || "err"}`;
        console.warn("handle answer failed:", remoteUid, err);
      }
      return;
    }

    if (signal.kind === "ice" && signal.candidate) {
      const meta = this.getOrCreatePeerMeta(remoteUid);
      this.recordCandidateMeta(meta, "remote", signal.candidate);
      const candInit = {
        candidate: signal.candidate,
        sdpMLineIndex: typeof signal.sdpMLineIndex === "number" ? signal.sdpMLineIndex : 0,
      };
      if (signal.sdpMid) candInit.sdpMid = signal.sdpMid;
      const candidate = new RTCIceCandidate(candInit);
      const pc = this.peerConnections.get(remoteUid);
      if (pc && pc.remoteDescription && pc.signalingState !== "closed") {
        try {
          await pc.addIceCandidate(candidate);
        } catch (err) {
          if (!meta.ignoreOffer) {
            this.lastError = `ice: ${err?.name || "err"}`;
            console.warn("addIceCandidate failed:", err);
          }
        }
      } else {
        const list = this.pendingIce.get(remoteUid) || [];
        if (list.length < 64) list.push(candidate);
        this.pendingIce.set(remoteUid, list);
      }
    }
  }

  async flushPendingIce(remoteUid, pc) {
    const queued = this.pendingIce.get(remoteUid);
    if (!queued) return;
    this.pendingIce.delete(remoteUid);
    for (const c of queued) {
      try {
        await pc.addIceCandidate(c);
      } catch (err) {
        this.lastError = `fIce: ${err?.name || "err"}`;
      }
    }
  }

  // --- SPEAKING LEVEL POLLING (AnalyserNode + WebRTC getSynchronizationSources + smooth hold) ---
  pollSpeakingLevels() {
    if (!this.initialized) return this.speakingMap;
    const now = Date.now();
    if (!this.speakingHoldUntil) this.speakingHoldUntil = new Map();

    const updateSpeakingState = (uid, level, threshold) => {
      if (level > threshold) {
        this.speakingHoldUntil.set(uid, now + 380);
        this.speakingMap.set(uid, true);
      } else if ((this.speakingHoldUntil.get(uid) || 0) > now) {
        this.speakingMap.set(uid, true);
      } else {
        this.speakingMap.set(uid, false);
      }
    };

    if (this.localAnalyser && !this.isMuted) {
      const rms = this.computeRms(this.localAnalyser);
      this.localRms = rms;
      updateSpeakingState(this.myUid, rms, 0.022);
    } else {
      this.localRms = 0;
      this.speakingHoldUntil.delete(this.myUid);
      this.speakingMap.set(this.myUid, false);
    }

    const remoteUids = new Set([
      ...this.remoteAnalysers.keys(),
      ...this.peerConnections.keys(),
    ]);
    for (const remoteUid of remoteUids) {
      let level = 0;
      const node = this.remoteAnalysers.get(remoteUid);
      if (node) {
        level = Math.max(level, this.computeRms(node));
      }
      // Chrome Android often outputs zeros on AnalyserNode for WebRTC remote streams;
      // getSynchronizationSources().audioLevel reads the real decoded RTP voice energy directly!
      const pc = this.peerConnections.get(remoteUid);
      if (pc && typeof pc.getReceivers === "function") {
        try {
          const receiver = pc.getReceivers().find((r) => r.track && r.track.kind === "audio");
          if (receiver && typeof receiver.getSynchronizationSources === "function") {
            const srcs = receiver.getSynchronizationSources();
            if (Array.isArray(srcs) && srcs.length > 0) {
              const s = srcs[0];
              if (typeof s.audioLevel === "number") {
                level = Math.max(level, s.audioLevel);
              }
            }
          }
        } catch (_) {
          // ignore unsupported receiver stats
        }
      }
      updateSpeakingState(remoteUid, level, 0.02);
    }
    return this.speakingMap;
  }

  computeRms(node) {
    try {
      node.analyser.getByteTimeDomainData(node.data);
      let sum = 0;
      for (let i = 0; i < node.data.length; i++) {
        const v = (node.data[i] - 128) / 128;
        sum += v * v;
      }
      return Math.sqrt(sum / node.data.length);
    } catch (_) {
      return 0;
    }
  }

  async getActiveRouteInfo() {
    const entries = Array.from(this.peerConnections.entries());
    if (entries.length === 0) {
      const idle = {
        total: 0,
        relayPeers: 0,
        directPeers: 0,
        pendingPeers: 0,
        mode: "idle",
        pairTag: "",
        tx: 0,
        rx: 0,
      };
      this.lastRouteInfo = idle;
      return idle;
    }

    const results = await Promise.all(
      entries.map(async ([, pc]) => {
        try {
          if (pc.connectionState === "closed") {
            return { kind: "pending", tag: "", tx: 0, rx: 0 };
          }
          const stats = await pc.getStats();
          let selectedPair = null;
          let tx = 0;
          let rx = 0;

          stats.forEach((report) => {
            if (report.type === "transport" && report.selectedCandidatePairId) {
              const pair = stats.get(report.selectedCandidatePairId);
              if (pair) selectedPair = pair;
            }
            const isAudio = report.kind === "audio" || report.mediaType === "audio";
            if (report.type === "outbound-rtp" && isAudio && !report.isRemote) {
              tx += Number(report.packetsSent || 0);
            } else if (report.type === "inbound-rtp" && isAudio && !report.isRemote) {
              rx += Number(report.packetsReceived || 0);
            }
          });
          if (!selectedPair) {
            stats.forEach((report) => {
              if (
                report.type === "candidate-pair" &&
                report.state === "succeeded" &&
                (report.selected || report.nominated)
              ) {
                selectedPair = report;
              }
            });
          }
          if (!selectedPair) {
            return { kind: "pending", tag: "", tx, rx };
          }
          const localCand = stats.get(selectedPair.localCandidateId);
          const remoteCand = stats.get(selectedPair.remoteCandidateId);
          const lt = localCand?.candidateType || "?";
          const rt = remoteCand?.candidateType || "?";
          const protoRaw = String(localCand?.protocol || remoteCand?.protocol || "").toLowerCase();
          const protoTag = protoRaw === "udp" ? "/u" : protoRaw === "tcp" ? "/t" : "";
          const tag = `${lt[0]}-${rt[0]}${protoTag}`;
          const isRelay = lt === "relay" || rt === "relay";
          return { kind: isRelay ? "relay" : "direct", tag, tx, rx };
        } catch (_) {
          return { kind: "pending", tag: "", tx: 0, rx: 0 };
        }
      })
    );

    let relayPeers = 0;
    let directPeers = 0;
    let pendingPeers = 0;
    let relayTag = "";
    let directTag = "";
    let txTotal = 0;
    let rxTotal = 0;
    for (const r of results) {
      txTotal += r.tx || 0;
      rxTotal += r.rx || 0;
      if (r.kind === "relay") {
        relayPeers++;
        if (!relayTag) relayTag = r.tag;
      } else if (r.kind === "direct") {
        directPeers++;
        if (!directTag) directTag = r.tag;
      } else {
        pendingPeers++;
      }
    }
    const pairTag = relayTag || directTag || "";

    let mode = "connecting";
    if (relayPeers > 0 && directPeers > 0) mode = "mixed";
    else if (relayPeers > 0) mode = "relay";
    else if (directPeers > 0) mode = "direct";

    const info = {
      total: entries.length,
      relayPeers,
      directPeers,
      pendingPeers,
      mode,
      pairTag,
      tx: txTotal,
      rx: rxTotal,
    };
    this.lastRouteInfo = info;
    return info;
  }

  getAudioOutputFlag(remoteUid) {
    const el = this.remoteAudioElements.get(remoteUid);
    if (!el) return "no";
    let flags = "";
    if (el.paused) flags += "P";
    if (this.isRemoteGainActive(remoteUid)) {
      const g = this.remoteAudioGains.get(remoteUid)?.gain?.gain?.value;
      if (g === 0) flags += "0";
    } else {
      if (el.muted) flags += "M";
      if (el.volume === 0) flags += "0";
    }
    const stream = this.remoteStreams.get(remoteUid);
    const tracks = stream && typeof stream.getAudioTracks === "function" ? stream.getAudioTracks() : [];
    const liveTrack = tracks.find((t) => t.readyState === "live");
    if (!liveTrack) flags += "e";
    else if (liveTrack.muted) flags += "t";
    return flags || "ok";
  }

  getLanMatchFlag(meta) {
    if (!meta) return "";
    const lp = meta.localV4Prefixes;
    const rp = meta.remoteV4Prefixes;
    if (lp && rp && lp.size > 0 && rp.size > 0) {
      for (const p of lp) {
        if (rp.has(p)) return "1";
      }
      return "0";
    }
    if (meta.localHostV6 && meta.remoteHostV6) return "6";
    return "";
  }

  getCompactDebugText() {
    const micState = !this.hasMicPermission
      ? "нет"
      : !this.localAudioTrack
        ? "null"
        : this.localAudioTrack.readyState === "live"
          ? this.isMuted
            ? "mute"
            : "live"
          : "end";
    const ctxState = this.audioCtx?.state || "none";
    const pairPart = this.lastRouteInfo?.pairTag ? `(${this.lastRouteInfo.pairTag})` : "";
    const routeTag =
      this.lastRouteInfo?.mode === "relay"
        ? `srv${pairPart}`
        : this.lastRouteInfo?.mode === "mixed"
        ? `mix${pairPart}`
        : this.lastRouteInfo?.mode === "direct"
        ? `p2p${pairPart}`
        : this.lastRouteInfo?.mode === "connecting"
        ? "..."
        : "-";
    let iceDiag = "";
    let audioDiag = "";
    const firstPeerEntry = this.peerMeta.entries().next().value;
    if (firstPeerEntry) {
      const [firstUid, firstMeta] = firstPeerEntry;
      const li = firstMeta.localIce || { host: 0, srflx: 0, relay: 0 };
      const ri = firstMeta.remoteIce || { host: 0, srflx: 0, relay: 0 };
      const mdns = `${firstMeta.localMdns ? 1 : 0}/${firstMeta.remoteMdns ? 1 : 0}`;
      const lan = this.getLanMatchFlag(firstMeta);
      const lanPart = lan ? ` lan:${lan}` : "";
      iceDiag = ` · L:${li.host}/${li.srflx}/${li.relay} R:${ri.host}/${ri.srflx}/${ri.relay} m:${mdns}${lanPart}`;
      if (firstMeta.useTurn && !this.hideIp) iceDiag += " tr:1";
      if (firstMeta.restartAttempts > 0) iceDiag += ` ra:${firstMeta.restartAttempts}`;
      if (firstMeta.turnErr) iceDiag += ` te:${firstMeta.turnErr}`;
      else if (firstMeta.iceErr) iceDiag += ` ie:${firstMeta.iceErr}`;
      const tx = Number(this.lastRouteInfo?.tx || 0);
      const rx = Number(this.lastRouteInfo?.rx || 0);
      const aFlag = this.getAudioOutputFlag(firstUid);
      audioDiag = ` · tx:${tx} rx:${rx} a:${aFlag}`;
    }
    const base = `v58 · ${micState} · ${ctxState} · t:${this.isTurnConfigured ? "1" : "0"} · r:${routeTag} · s:${this.signalsSent}/${this.signalsReceived}${iceDiag}${audioDiag}`;
    const errPart = this.lastError ? ` · e:${this.lastError}` : "";
    return `${base}${errPart}`;
  }

  closePeer(remoteUid, { keepSignalQueue = false } = {}) {
    this.pendingIce.delete(remoteUid);
    if (!keepSignalQueue) this.signalQueues.delete(remoteUid);
    this.speakingMap.delete(remoteUid);
    this.speakingHoldUntil?.delete(remoteUid);
    this.remoteStreams.delete(remoteUid);
    this.peerMeta.delete(remoteUid);

    const node = this.remoteAnalysers.get(remoteUid);
    if (node?.source) {
      try { node.source.disconnect(); } catch (_) {}
    }
    this.remoteAnalysers.delete(remoteUid);
    this.disposeRemoteGain(remoteUid);

    const el = this.remoteAudioElements.get(remoteUid);
    if (el) {
      try { el.srcObject = null; } catch (_) {}
      el.remove();
    }
    this.remoteAudioElements.delete(remoteUid);

    const pc = this.peerConnections.get(remoteUid);
    if (pc) {
      try {
        pc.onicecandidate = null;
        pc.onicecandidateerror = null;
        pc.oniceconnectionstatechange = null;
        pc.onconnectionstatechange = null;
        pc.onsignalingstatechange = null;
        pc.ontrack = null;
      } catch (_) {}
      try { pc.close(); } catch (_) {}
    }
    this.peerConnections.delete(remoteUid);
  }

  getDiagnostics() {
    const peers = [];
    for (const [peerUid, pc] of this.peerConnections.entries()) {
      peers.push({
        peerUid,
        iceState: (pc.iceConnectionState || "new").toUpperCase(),
        connectionState: (pc.connectionState || "new").toUpperCase(),
        signalingState: (pc.signalingState || "stable").toUpperCase(),
        hasRemoteAudioTrack: this.remoteStreams.has(peerUid),
        speaking: this.speakingMap.get(peerUid) === true,
      });
    }
    return {
      micPermissionGranted: this.hasMicPermission,
      turnConfigured: this.isTurnConfigured,
      voiceEffect: this.voiceEffect,
      peers,
    };
  }

  publishDiagnostics() {
    if (this.onDiagnosticsChange) {
      this.onDiagnosticsChange(this.getDiagnostics());
    }
  }

  shutdown() {
    this.isShuttingDown = true;
    clearInterval(this.watchdogTimer);
    this.watchdogTimer = null;
    clearTimeout(this.deviceChangeTimer);
    this.deviceChangeTimer = null;

    if (navigator.mediaDevices?.removeEventListener) {
      navigator.mediaDevices.removeEventListener("devicechange", this.boundDeviceChange);
    }

    for (const remoteUid of Array.from(this.peerConnections.keys())) {
      this.closePeer(remoteUid);
    }
    this.pendingIce.clear();
    this.speakingMap.clear();
    this.peerMeta.clear();
    this.voiceEffects.setMonitorEnabled(false);
    this.voiceEffects.disposeGraph();

    if (this.localAudioTrack) {
      this.localAudioTrack.onended = null;
    }
    if (this.localStream) {
      this.localStream.getTracks().forEach((t) => {
        try { t.stop(); } catch (_) {}
      });
    }
    this.localStream = null;
    this.localAudioTrack = null;
    this.outgoingStream = null;
    this.outgoingAudioTrack = null;

    if (this.localAnalyserSource) {
      try { this.localAnalyserSource.disconnect(); } catch (_) {}
      this.localAnalyserSource = null;
    }
    this.localAnalyser = null;

    this.stopKeepAlive();
    this.clearMediaSession();
    if (this.isIosDevice && typeof navigator !== "undefined" && navigator.audioSession) {
      try {
        // Brief playback -> auto kick clears stuck play-and-record quality/routing on iOS
        navigator.audioSession.type = "playback";
        setTimeout(() => {
          try {
            if (!this.initialized && navigator.audioSession) {
              navigator.audioSession.type = "auto";
            }
          } catch (_) {}
        }, 80);
      } catch (_) {}
    }

    if (this.audioCtx) {
      try { this.audioCtx.close(); } catch (_) {}
      this.audioCtx = null;
    }
    this.voiceEffects.setAudioContext(null);
    this.initialized = false;
    this.publishDiagnostics();
  }
}
