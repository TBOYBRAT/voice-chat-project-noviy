// WebRTC full-mesh voice engine matching Android's WebRtcVoiceEngine.kt protocol 1:1.
// Uses deterministic offerer election (myUid < remoteUid), UNIFIED_PLAN, and ICE buffering.

export class WebRtcVoiceEngine {
  constructor({ myUid, turnConfig, audioContainer, onSendSignal, onDiagnosticsChange, onAutoplayBlocked }) {
    this.myUid = myUid;
    this.turnConfig = turnConfig || {};
    this.audioContainer = audioContainer;
    this.onSendSignal = onSendSignal;
    this.onDiagnosticsChange = onDiagnosticsChange;
    this.onAutoplayBlocked = onAutoplayBlocked;

    this.localStream = null;
    this.localAudioTrack = null;
    this.hasMicPermission = false;
    this.isMuted = true;
    this.initialized = false;

    this.peerConnections = new Map();
    this.remoteAudioElements = new Map();
    this.remoteStreams = new Map();
    this.peerVolumes = new Map();
    this.pendingIce = new Map();
    this.speakingMap = new Map();

    this.audioCtx = null;
    this.localAnalyser = null;
    this.remoteAnalysers = new Map();
  }

  get isTurnConfigured() {
    return Boolean(this.turnConfig.url && this.turnConfig.username && this.turnConfig.credential);
  }

  unlockAudio() {
    try {
      const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
      if (AudioContextCtor && !this.audioCtx) {
        this.audioCtx = new AudioContextCtor();
      }
      if (this.audioCtx && this.audioCtx.state === "suspended") {
        this.audioCtx.resume().catch(() => {});
      }
    } catch (_) {
      // ignore
    }

    let blocked = false;
    const promises = [];
    for (const el of this.remoteAudioElements.values()) {
      const p = el.play();
      if (p && typeof p.catch === "function") {
        promises.push(
          p.catch(() => {
            blocked = true;
          })
        );
      }
    }
    return Promise.all(promises).then(() => {
      if (!blocked && this.onAutoplayBlocked) {
        this.onAutoplayBlocked(false);
      }
      return !blocked;
    });
  }

  async start(requestMic = true) {
    this.unlockAudio();
    if (requestMic) {
      await this.tryAcquireMic();
    }
    this.initialized = true;
    this.setMuted(!this.hasMicPermission);
    this.publishDiagnostics();
    return this.hasMicPermission;
  }

  async tryAcquireMic() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.hasMicPermission = false;
      return false;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
      if (this.localStream) {
        this.localStream.getTracks().forEach((t) => t.stop());
      }
      this.localStream = stream;
      this.localAudioTrack = stream.getAudioTracks()[0] || null;
      this.hasMicPermission = Boolean(this.localAudioTrack);

      if (this.localAudioTrack) {
        this.setupLocalAnalyser(stream);
        // Attach or replace track on any existing PeerConnections
        for (const [remoteUid, pc] of this.peerConnections.entries()) {
          const sender = pc.getSenders().find((s) => s.track && s.track.kind === "audio");
          if (sender) {
            sender.replaceTrack(this.localAudioTrack).catch(() => {});
          } else {
            const transceiver = pc.getTransceivers().find((t) => t.receiver?.track?.kind === "audio");
            if (transceiver) {
              transceiver.direction = "sendrecv";
              transceiver.sender.replaceTrack(this.localAudioTrack).catch(() => {});
            } else {
              pc.addTrack(this.localAudioTrack, stream);
            }
          }
          // Trigger renegotiation if we're the deterministic offerer
          if (this.myUid < remoteUid && pc.signalingState === "stable") {
            this.createAndSendOffer(remoteUid, pc);
          }
        }
      }
      this.setMuted(!this.hasMicPermission);
      return this.hasMicPermission;
    } catch (err) {
      console.warn("Microphone access denied/unavailable:", err);
      this.hasMicPermission = false;
      this.isMuted = true;
      return false;
    }
  }

  setupLocalAnalyser(stream) {
    try {
      if (!this.audioCtx) {
        const Ctor = window.AudioContext || window.webkitAudioContext;
        if (Ctor) this.audioCtx = new Ctor();
      }
      if (!this.audioCtx) return;
      const source = this.audioCtx.createMediaStreamSource(stream);
      const analyser = this.audioCtx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      this.localAnalyser = { analyser, data: new Uint8Array(analyser.frequencyBinCount) };
    } catch (_) {
      this.localAnalyser = null;
    }
  }

  setupRemoteAnalyser(remoteUid, stream) {
    try {
      if (!this.audioCtx) return;
      const old = this.remoteAnalysers.get(remoteUid);
      if (old?.source) old.source.disconnect();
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
    if (this.localAudioTrack) {
      this.localAudioTrack.enabled = !this.isMuted;
    }
    if (this.isMuted) {
      this.speakingMap.set(this.myUid, false);
    }
  }

  setParticipantVolume(remoteUid, volume) {
    const clamped = Math.max(0, Math.min(1, Number(volume)));
    this.peerVolumes.set(remoteUid, clamped);
    const el = this.remoteAudioElements.get(remoteUid);
    if (el) {
      el.volume = clamped;
    }
  }

  getParticipantVolume(remoteUid) {
    return this.peerVolumes.has(remoteUid) ? this.peerVolumes.get(remoteUid) : 1;
  }

  buildIceServers() {
    const servers = [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" },
    ];
    if (this.isTurnConfigured) {
      servers.push({
        urls: this.turnConfig.url,
        username: this.turnConfig.username,
        credential: this.turnConfig.credential,
      });
    }
    return servers;
  }

  syncPeers(activePeerUids) {
    if (!this.initialized) return;
    const others = new Set(activePeerUids.filter((u) => u && u !== this.myUid));

    for (const remoteUid of Array.from(this.peerConnections.keys())) {
      if (!others.has(remoteUid)) {
        this.closePeer(remoteUid);
      }
    }

    for (const remoteUid of others) {
      if (!this.peerConnections.has(remoteUid)) {
        const pc = this.createPeerConnection(remoteUid);
        if (pc && this.myUid < remoteUid) {
          this.createAndSendOffer(remoteUid, pc);
        }
      }
    }
    this.publishDiagnostics();
  }

  createPeerConnection(remoteUid) {
    const pc = new RTCPeerConnection({
      iceServers: this.buildIceServers(),
      sdpSemantics: "unified-plan",
    });

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.onSendSignal(remoteUid, "ice", {
          candidate: event.candidate.candidate,
          sdpMid: event.candidate.sdpMid || "",
          sdpMLineIndex: typeof event.candidate.sdpMLineIndex === "number" ? event.candidate.sdpMLineIndex : 0,
        });
      }
    };

    pc.oniceconnectionstatechange = () => this.publishDiagnostics();
    pc.onconnectionstatechange = () => this.publishDiagnostics();
    pc.onsignalingstatechange = () => this.publishDiagnostics();

    pc.ontrack = (event) => {
      const track = event.track;
      if (track.kind !== "audio") return;
      const stream = event.streams && event.streams[0] ? event.streams[0] : new MediaStream([track]);
      this.attachRemoteStream(remoteUid, stream);
    };

    if (this.localAudioTrack && this.localStream) {
      pc.addTrack(this.localAudioTrack, this.localStream);
    } else {
      // Ensure listener-only participants can still receive Android's audio track
      pc.addTransceiver("audio", { direction: "recvonly" });
    }

    this.peerConnections.set(remoteUid, pc);
    return pc;
  }

  attachRemoteStream(remoteUid, stream) {
    this.remoteStreams.set(remoteUid, stream);
    let el = this.remoteAudioElements.get(remoteUid);
    if (!el) {
      el = document.createElement("audio");
      el.autoplay = true;
      el.playsInline = true;
      el.setAttribute("playsinline", "");
      el.setAttribute("autoplay", "");
      el.dataset.peerUid = remoteUid;
      this.audioContainer.appendChild(el);
      this.remoteAudioElements.set(remoteUid, el);
    }
    el.srcObject = stream;
    el.volume = this.getParticipantVolume(remoteUid);
    const playPromise = el.play();
    if (playPromise && typeof playPromise.catch === "function") {
      playPromise
        .then(() => {
          if (this.onAutoplayBlocked) this.onAutoplayBlocked(false);
        })
        .catch(() => {
          if (this.onAutoplayBlocked) this.onAutoplayBlocked(true);
        });
    }
    this.setupRemoteAnalyser(remoteUid, stream);
    this.publishDiagnostics();
  }

  async createAndSendOffer(remoteUid, pc) {
    try {
      const offer = await pc.createOffer({
        offerToReceiveAudio: true,
        offerToReceiveVideo: false,
      });
      await pc.setLocalDescription(offer);
      this.onSendSignal(remoteUid, "offer", { sdp: offer.sdp });
    } catch (err) {
      console.warn("createOffer failed:", remoteUid, err);
    }
  }

  async createAndSendAnswer(remoteUid, pc) {
    try {
      const answer = await pc.createAnswer({
        offerToReceiveAudio: true,
        offerToReceiveVideo: false,
      });
      await pc.setLocalDescription(answer);
      this.onSendSignal(remoteUid, "answer", { sdp: answer.sdp });
    } catch (err) {
      console.warn("createAnswer failed:", remoteUid, err);
    }
  }

  async handleIncomingSignal(signal) {
    if (!this.initialized || !signal || !signal.fromUid || signal.fromUid === this.myUid) return;
    const remoteUid = signal.fromUid;

    if (signal.kind === "bye") {
      this.closePeer(remoteUid);
      this.publishDiagnostics();
      return;
    }

    if (signal.kind === "offer" && signal.sdp) {
      let pc = this.peerConnections.get(remoteUid);
      if (!pc) pc = this.createPeerConnection(remoteUid);
      try {
        await pc.setRemoteDescription(new RTCSessionDescription({ type: "offer", sdp: signal.sdp }));
        await this.flushPendingIce(remoteUid, pc);
        await this.createAndSendAnswer(remoteUid, pc);
      } catch (err) {
        console.warn("handle offer failed:", remoteUid, err);
      }
      return;
    }

    if (signal.kind === "answer" && signal.sdp) {
      const pc = this.peerConnections.get(remoteUid);
      if (!pc) return;
      try {
        await pc.setRemoteDescription(new RTCSessionDescription({ type: "answer", sdp: signal.sdp }));
        await this.flushPendingIce(remoteUid, pc);
      } catch (err) {
        console.warn("handle answer failed:", remoteUid, err);
      }
      return;
    }

    if (signal.kind === "ice" && signal.candidate) {
      const candidate = new RTCIceCandidate({
        candidate: signal.candidate,
        sdpMid: signal.sdpMid || "",
        sdpMLineIndex: typeof signal.sdpMLineIndex === "number" ? signal.sdpMLineIndex : 0,
      });
      const pc = this.peerConnections.get(remoteUid);
      if (pc && pc.remoteDescription) {
        try {
          await pc.addIceCandidate(candidate);
        } catch (err) {
          console.warn("addIceCandidate failed:", err);
        }
      } else {
        const list = this.pendingIce.get(remoteUid) || [];
        list.push(candidate);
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
      } catch (_) {
        // ignore stale candidate
      }
    }
  }

  pollSpeakingLevels() {
    if (!this.initialized) return this.speakingMap;

    // Local mic RMS
    if (this.localAnalyser && !this.isMuted) {
      this.speakingMap.set(this.myUid, this.computeSpeaking(this.localAnalyser));
    } else {
      this.speakingMap.set(this.myUid, false);
    }

    // Remote streams via AnalyserNode (fallback to getStats)
    for (const [remoteUid, node] of this.remoteAnalysers.entries()) {
      this.speakingMap.set(remoteUid, this.computeSpeaking(node));
    }
    return this.speakingMap;
  }

  computeSpeaking(node) {
    try {
      node.analyser.getByteTimeDomainData(node.data);
      let sum = 0;
      for (let i = 0; i < node.data.length; i++) {
        const v = (node.data[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / node.data.length);
      return rms > 0.035;
    } catch (_) {
      return false;
    }
  }

  closePeer(remoteUid) {
    this.pendingIce.delete(remoteUid);
    this.speakingMap.delete(remoteUid);
    this.remoteStreams.delete(remoteUid);

    const node = this.remoteAnalysers.get(remoteUid);
    if (node?.source) {
      try { node.source.disconnect(); } catch (_) {}
    }
    this.remoteAnalysers.delete(remoteUid);

    const el = this.remoteAudioElements.get(remoteUid);
    if (el) {
      try { el.srcObject = null; } catch (_) {}
      el.remove();
    }
    this.remoteAudioElements.delete(remoteUid);

    const pc = this.peerConnections.get(remoteUid);
    if (pc) {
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
      peers,
    };
  }

  publishDiagnostics() {
    if (this.onDiagnosticsChange) {
      this.onDiagnosticsChange(this.getDiagnostics());
    }
  }

  shutdown() {
    for (const remoteUid of Array.from(this.peerConnections.keys())) {
      this.closePeer(remoteUid);
    }
    this.pendingIce.clear();
    this.speakingMap.clear();
    if (this.localStream) {
      this.localStream.getTracks().forEach((t) => {
        try { t.stop(); } catch (_) {}
      });
    }
    this.localStream = null;
    this.localAudioTrack = null;
    this.localAnalyser = null;
    if (this.audioCtx) {
      try { this.audioCtx.close(); } catch (_) {}
      this.audioCtx = null;
    }
    this.initialized = false;
    this.publishDiagnostics();
  }
}
