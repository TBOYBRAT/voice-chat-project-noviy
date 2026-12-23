import {
  collection,
  doc,
  setDoc,
  deleteDoc,
  onSnapshot,
  query,
  orderBy,
  limitToLast,
  serverTimestamp,
} from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";
import {
  REACTIONS,
  SOUNDBOARD_ITEMS,
  ATMOSPHERE_SCENES,
  RoomSoundEngine,
} from "./sound-engine.js";

const PREFS_KEY = "voice_room_vibe_prefs_v1";

function loadPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
    return {
      sfxEnabled: raw.sfxEnabled !== false,
      atmosphereVolume:
        typeof raw.atmosphereVolume === "number"
          ? Math.max(0, Math.min(1, raw.atmosphereVolume))
          : 0.28,
    };
  } catch (_) {
    return { sfxEnabled: true, atmosphereVolume: 0.28 };
  }
}

function savePrefs(prefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch (_) {
    // ignore
  }
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function formatClock(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds));
  const mm = Math.floor(s / 60);
  const ss = s % 60;
  return `${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
}

export class RoomInteractiveController {
  constructor({ db, getUser, getProfile, showToast, onSendSystemMessage }) {
    this.db = db;
    this.getUser = getUser;
    this.getProfile = getProfile;
    this.showToast = showToast;
    this.onSendSystemMessage = onSendSystemMessage;

    this.prefs = loadPrefs();
    this.sound = new RoomSoundEngine();
    this.sound.setSfxEnabled(this.prefs.sfxEnabled);
    this.sound.setAtmosphereVolume(this.prefs.atmosphereVolume);

    this.roomCode = null;
    this.unsubEvents = null;
    this.unsubAtmosphere = null;
    this.unsubTimer = null;

    this.seenEventIds = new Set();
    this.attachedAtMs = 0;

    this.lastReactionAt = 0;
    this.lastSoundAt = 0;

    this.atmosphere = { scene: "off", updatedByName: "" };
    this.timer = {
      mode: "countdown", // 'countdown' | 'stopwatch'
      status: "idle", // 'idle' | 'running' | 'paused' | 'done'
      durationSec: 60,
      remainingSec: 60,
      elapsedSec: 0,
      endsAtMs: 0,
      startedAtMs: 0,
      label: "",
      authorName: "",
      runId: 0,
    };

    this.timerInterval = null;
    this.lastTimerBeepSec = -1;
    this.announcedDoneRunId = -1;

    this.vibeTab = "soundboard"; // 'soundboard' | 'atmosphere' | 'timer'
    this.isOpen = false;
  }

  get modalEl() { return document.getElementById("modal-vibe"); }
  get bodyEl() { return document.getElementById("vibe-body"); }
  get layerEl() { return document.getElementById("reactions-layer"); }
  get liveTimerPill() { return document.getElementById("live-timer-pill"); }
  get liveTimerText() { return document.getElementById("live-timer-text"); }
  get liveTimerLabel() { return document.getElementById("live-timer-label"); }
  get vibeDockBtn() { return document.getElementById("btn-vibe"); }
  get vibeLiveDot() { return document.getElementById("vibe-active-dot"); }

  myInfo() {
    const user = this.getUser();
    const profile = this.getProfile();
    return {
      uid: user?.uid || "",
      name: (profile?.nickname || "Участник").slice(0, 24),
    };
  }

  unlockAudio() {
    this.sound.unlock();
  }

  renderReactionsBar() {
    const bar = document.getElementById("reactions-bar");
    if (!bar) return;
    bar.replaceChildren();
    REACTIONS.forEach((r) => {
      const btn = el("button", "react-chip");
      btn.type = "button";
      btn.setAttribute("aria-label", r.label);
      btn.title = r.label;
      btn.appendChild(el("span", "react-emoji", r.emoji));
      btn.addEventListener("click", () => this.sendReaction(r.id));
      bar.appendChild(btn);
    });
  }

  attach(roomCode) {
    this.detach();
    this.roomCode = roomCode;
    this.attachedAtMs = Date.now();
    this.seenEventIds.clear();
    this.announcedDoneRunId = -1;
    this.renderReactionsBar();

    // Live ephemeral events (reactions + soundboard)
    const eventsQuery = query(
      collection(this.db, "rooms", roomCode, "live_events"),
      orderBy("createdAt", "asc"),
      limitToLast(25)
    );
    this.unsubEvents = onSnapshot(
      eventsQuery,
      (snap) => {
        snap.docChanges().forEach((change) => {
          if (change.type !== "added") return;
          const id = change.doc.id;
          if (this.seenEventIds.has(id)) return;
          this.seenEventIds.add(id);

          const data = change.doc.data();
          const ts = data.clientTs || data.createdAt?.toMillis?.() || 0;
          // Ignore old events from before we joined so late joiners don't get spammed
          if (ts && ts < this.attachedAtMs - 6000) return;

          // Ignore our own events (already played locally for zero latency!)
          if (data.senderUid === this.myInfo().uid) return;

          if (data.kind === "reaction") {
            this.spawnFloatingReaction(data.payload, data.senderName || "");
          } else if (data.kind === "sound") {
            this.sound.playSound(data.payload);
            const meta = SOUNDBOARD_ITEMS.find((s) => s.id === data.payload);
            if (meta && this.prefs.sfxEnabled) {
              this.showToast(`${meta.emoji} ${data.senderName || "Друг"}: ${meta.label}`);
            }
          }
        });
      },
      (err) => console.warn("Live events listener error:", err)
    );

    // Shared ambient atmosphere
    this.unsubAtmosphere = onSnapshot(
      doc(this.db, "rooms", roomCode, "game_state", "atmosphere"),
      (snap) => {
        if (!snap.exists()) {
          this.atmosphere = { scene: "off", updatedByName: "" };
        } else {
          const d = snap.data();
          this.atmosphere = {
            scene: d.scene || "off",
            updatedByName: d.updatedByName || "",
          };
        }
        this.sound.setAtmosphere(this.atmosphere.scene);
        this.updateDockIndicator();
        if (this.isOpen && this.vibeTab === "atmosphere") this.renderBody();
      },
      () => {}
    );

    // Shared room timer / stopwatch
    this.unsubTimer = onSnapshot(
      doc(this.db, "rooms", roomCode, "game_state", "timer"),
      (snap) => {
        if (snap.exists()) {
          this.timer = { ...this.timer, ...snap.data() };
        }
        this.syncTimerTicker();
        this.updateDockIndicator();
        if (this.isOpen && this.vibeTab === "timer") this.renderBody();
      },
      () => {}
    );
  }

  detach() {
    [this.unsubEvents, this.unsubAtmosphere, this.unsubTimer].forEach((fn) => {
      if (fn) {
        try { fn(); } catch (_) {}
      }
    });
    this.unsubEvents = null;
    this.unsubAtmosphere = null;
    this.unsubTimer = null;
    clearInterval(this.timerInterval);
    this.timerInterval = null;
    this.sound.shutdown();
    this.seenEventIds.clear();
    this.roomCode = null;
    this.isOpen = false;
    this.atmosphere = { scene: "off", updatedByName: "" };
    this.modalEl?.classList.add("hidden");
    this.liveTimerPill?.classList.add("hidden");
    this.layerEl?.replaceChildren();
    this.updateDockIndicator();
  }

  updateDockIndicator() {
    const hasActiveAtmo = this.atmosphere.scene && this.atmosphere.scene !== "off";
    const hasActiveTimer = this.timer.status === "running" || this.timer.status === "paused";
    const active = Boolean(hasActiveAtmo || hasActiveTimer);
    this.vibeDockBtn?.classList.toggle("active", active);
    this.vibeLiveDot?.classList.toggle("hidden", !active);
  }

  openModal(tab = null) {
    if (!this.roomCode) return;
    this.sound.unlock();
    if (tab) this.vibeTab = tab;
    this.isOpen = true;
    this.modalEl?.classList.remove("hidden");
    this.syncTabButtons();
    this.renderBody();
  }

  closeModal() {
    this.isOpen = false;
    this.modalEl?.classList.add("hidden");
  }

  setTab(tab) {
    this.vibeTab = tab;
    this.syncTabButtons();
    this.renderBody();
  }

  syncTabButtons() {
    document.querySelectorAll("[data-vibe-tab]").forEach((btn) => {
      const active = btn.dataset.vibeTab === this.vibeTab;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    });
  }

  // --- LIVE EVENTS (REACTIONS + SOUNDBOARD) ---
  async sendEvent(kind, payload) {
    if (!this.roomCode) return;
    const { uid, name } = this.myInfo();
    if (!uid) return;
    try {
      const ref = doc(collection(this.db, "rooms", this.roomCode, "live_events"));
      this.seenEventIds.add(ref.id);
      await setDoc(ref, {
        senderUid: uid,
        senderName: name,
        kind,
        payload,
        clientTs: Date.now(),
        createdAt: serverTimestamp(),
      });
      // Auto-clean our own ephemeral event after 14s so the collection stays tiny
      setTimeout(() => {
        deleteDoc(ref).catch(() => {});
      }, 14_000);
    } catch (_) {
      // ignore transient failures
    }
  }

  sendReaction(reactionId) {
    const now = Date.now();
    if (now - this.lastReactionAt < 320) return;
    this.lastReactionAt = now;
    this.sound.unlock();
    const { name } = this.myInfo();
    this.spawnFloatingReaction(reactionId, name, true);
    this.sendEvent("reaction", reactionId);
  }

  spawnFloatingReaction(reactionId, senderName = "", isMine = false) {
    const layer = this.layerEl;
    if (!layer) return;
    const meta = REACTIONS.find((r) => r.id === reactionId) || REACTIONS[0];

    const bubble = el("div", `floating-reaction${isMine ? " mine" : ""}`);
    const leftPct = 12 + Math.random() * 76;
    const driftPx = (Math.random() - 0.5) * 70;
    const dur = 2.1 + Math.random() * 0.7;
    bubble.style.left = `${leftPct}%`;
    bubble.style.setProperty("--drift-x", `${driftPx}px`);
    bubble.style.animationDuration = `${dur}s`;

    bubble.appendChild(el("span", "floating-emoji", meta.emoji));
    if (senderName) {
      bubble.appendChild(el("span", "floating-name", senderName));
    }
    layer.appendChild(bubble);

    // Hard cap simultaneous nodes on screen
    while (layer.children.length > 26) {
      layer.firstChild?.remove();
    }
    setTimeout(() => bubble.remove(), dur * 1000 + 120);
  }

  triggerSound(soundId) {
    const now = Date.now();
    if (now - this.lastSoundAt < 750) {
      this.showToast("Подожди секунду перед следующим звуком");
      return;
    }
    this.lastSoundAt = now;
    this.sound.unlock();
    this.sound.playSound(soundId, true);
    this.sendEvent("sound", soundId);
    const meta = SOUNDBOARD_ITEMS.find((s) => s.id === soundId);
    if (meta) {
      const btn = document.querySelector(`[data-sound-id="${soundId}"]`);
      if (btn) {
        btn.classList.remove("pulse");
        void btn.offsetWidth;
        btn.classList.add("pulse");
      }
      this.showToast(`${meta.emoji} Звук для всех: ${meta.label}`);
    }
  }

  // --- ATMOSPHERE ---
  async selectAtmosphere(sceneId) {
    if (!this.roomCode) return;
    const { uid, name } = this.myInfo();
    this.sound.unlock();
    this.sound.setAtmosphere(sceneId);
    this.atmosphere = { scene: sceneId, updatedByName: name };
    this.updateDockIndicator();
    if (this.isOpen && this.vibeTab === "atmosphere") this.renderBody();

    try {
      await setDoc(doc(this.db, "rooms", this.roomCode, "game_state", "atmosphere"), {
        scene: sceneId,
        updatedBy: uid,
        updatedByName: name,
        updatedAt: serverTimestamp(),
      });
    } catch (_) {
      this.showToast("Не удалось обновить фон комнаты");
    }
  }

  // --- SHARED TIMER / STOPWATCH ---
  async saveTimerState(patch) {
    if (!this.roomCode) return;
    const { uid, name } = this.myInfo();
    const next = { ...this.timer, ...patch };
    this.timer = next;
    this.syncTimerTicker();
    this.updateDockIndicator();
    if (this.isOpen && this.vibeTab === "timer") this.renderBody();

    try {
      await setDoc(doc(this.db, "rooms", this.roomCode, "game_state", "timer"), {
        mode: next.mode,
        status: next.status,
        durationSec: Math.round(next.durationSec || 60),
        remainingSec: Math.max(0, Math.round(next.remainingSec || 0)),
        elapsedSec: Math.max(0, Math.round(next.elapsedSec || 0)),
        endsAtMs: Number(next.endsAtMs || 0),
        startedAtMs: Number(next.startedAtMs || 0),
        label: String(next.label || "").slice(0, 40),
        authorName: name,
        runId: Number(next.runId || 0),
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      });
    } catch (_) {
      this.showToast("Не удалось обновить таймер");
    }
  }

  startCountdown(durationSec = this.timer.durationSec, label = this.timer.label) {
    this.sound.unlock();
    const dur = Math.max(5, Math.min(3600, Math.round(durationSec || 60)));
    this.lastTimerBeepSec = -1;
    this.saveTimerState({
      mode: "countdown",
      status: "running",
      durationSec: dur,
      remainingSec: dur,
      endsAtMs: Date.now() + dur * 1000,
      startedAtMs: 0,
      elapsedSec: 0,
      label: String(label || "").trim().slice(0, 40),
      runId: Date.now(),
    });
  }

  startStopwatch(label = this.timer.label) {
    this.sound.unlock();
    const baseElapsed = this.timer.mode === "stopwatch" && this.timer.status === "paused"
      ? this.timer.elapsedSec || 0
      : 0;
    this.saveTimerState({
      mode: "stopwatch",
      status: "running",
      elapsedSec: baseElapsed,
      startedAtMs: Date.now() - baseElapsed * 1000,
      endsAtMs: 0,
      label: String(label || "").trim().slice(0, 40),
      runId: Date.now(),
    });
  }

  pauseTimer() {
    if (this.timer.status !== "running") return;
    if (this.timer.mode === "countdown") {
      const rem = Math.max(0, Math.ceil((this.timer.endsAtMs - Date.now()) / 1000));
      this.saveTimerState({ status: "paused", remainingSec: rem, endsAtMs: 0 });
    } else {
      const elap = Math.max(0, Math.floor((Date.now() - this.timer.startedAtMs) / 1000));
      this.saveTimerState({ status: "paused", elapsedSec: elap, startedAtMs: 0 });
    }
  }

  resumeTimer() {
    if (this.timer.status !== "paused") return;
    this.sound.unlock();
    if (this.timer.mode === "countdown") {
      const rem = Math.max(1, this.timer.remainingSec || this.timer.durationSec || 60);
      this.saveTimerState({ status: "running", endsAtMs: Date.now() + rem * 1000 });
    } else {
      const elap = Math.max(0, this.timer.elapsedSec || 0);
      this.saveTimerState({ status: "running", startedAtMs: Date.now() - elap * 1000 });
    }
  }

  addSecondsToTimer(extraSec = 30) {
    if (this.timer.mode !== "countdown") return;
    if (this.timer.status === "running") {
      this.saveTimerState({
        durationSec: (this.timer.durationSec || 60) + extraSec,
        endsAtMs: Math.max(Date.now(), this.timer.endsAtMs) + extraSec * 1000,
      });
    } else {
      const nextDur = Math.max(5, Math.min(3600, (this.timer.remainingSec || this.timer.durationSec || 60) + extraSec));
      this.saveTimerState({ durationSec: nextDur, remainingSec: nextDur, status: "paused" });
    }
  }

  resetTimer() {
    this.lastTimerBeepSec = -1;
    this.saveTimerState({
      status: "idle",
      remainingSec: this.timer.durationSec || 60,
      elapsedSec: 0,
      endsAtMs: 0,
      startedAtMs: 0,
    });
  }

  getDisplaySeconds() {
    if (this.timer.mode === "stopwatch") {
      if (this.timer.status === "running") {
        return Math.max(0, (Date.now() - (this.timer.startedAtMs || Date.now())) / 1000);
      }
      return Math.max(0, this.timer.elapsedSec || 0);
    }
    if (this.timer.status === "running") {
      return Math.max(0, ((this.timer.endsAtMs || Date.now()) - Date.now()) / 1000);
    }
    if (this.timer.status === "done") return 0;
    return Math.max(0, this.timer.remainingSec ?? this.timer.durationSec ?? 60);
  }

  syncTimerTicker() {
    clearInterval(this.timerInterval);
    this.timerInterval = null;

    const updateUI = () => {
      const sec = this.getDisplaySeconds();
      const text = this.timer.mode === "countdown" && this.timer.status === "running"
        ? formatClock(Math.ceil(sec))
        : formatClock(sec);
      const isUrgent = this.timer.mode === "countdown" && this.timer.status === "running" && sec <= 10;

      // Update persistent room pill
      const pill = this.liveTimerPill;
      const showPill = this.timer.status === "running" || this.timer.status === "paused" || this.timer.status === "done";
      if (pill) {
        pill.classList.toggle("hidden", !showPill);
        pill.classList.toggle("urgent", isUrgent || this.timer.status === "done");
        pill.classList.toggle("paused", this.timer.status === "paused");
      }
      if (this.liveTimerText) this.liveTimerText.textContent = text;
      if (this.liveTimerLabel) {
        this.liveTimerLabel.textContent =
          this.timer.label || (this.timer.mode === "stopwatch" ? "Секундомер" : "Таймер");
      }

      // Update modal clock if visible
      const modalClock = document.getElementById("vibe-timer-clock");
      if (modalClock) {
        modalClock.textContent = text;
        modalClock.classList.toggle("is-urgent", isUrgent || this.timer.status === "done");
      }

      // Audio cues for countdown
      if (this.timer.mode === "countdown" && this.timer.status === "running") {
        const ceilSec = Math.ceil(sec);
        if (ceilSec > 0 && ceilSec <= 5 && ceilSec !== this.lastTimerBeepSec) {
          this.lastTimerBeepSec = ceilSec;
          this.sound.playTimerTick();
        }
        if (sec <= 0 && this.announcedDoneRunId !== this.timer.runId) {
          this.announcedDoneRunId = this.timer.runId;
          this.sound.playTimerDone();
          const label = this.timer.label ? `«${this.timer.label}»` : "Таймер";
          this.showToast(`⏰ Время вышло! ${label}`);
          if (this.timer.authorName === this.myInfo().name) {
            this.onSendSystemMessage?.(`⏰ Время вышло! ${label}`);
          }
          this.saveTimerState({ status: "done", remainingSec: 0, endsAtMs: 0 });
        }
      }
    };

    updateUI();
    if (this.timer.status === "running") {
      this.timerInterval = setInterval(updateUI, 200);
    }
  }

  // --- MODAL RENDERING ---
  renderBody() {
    const body = this.bodyEl;
    if (!body) return;
    body.replaceChildren();

    if (this.vibeTab === "soundboard") {
      this.renderSoundboardTab(body);
    } else if (this.vibeTab === "atmosphere") {
      this.renderAtmosphereTab(body);
    } else {
      this.renderTimerTab(body);
    }
  }

  renderSoundboardTab(container) {
    container.appendChild(
      el("p", "hint-text", "Нажми любую кнопку — звук услышат сразу все участники комнаты!")
    );

    const grid = el("div", "soundboard-grid");
    SOUNDBOARD_ITEMS.forEach((item) => {
      const btn = el("button", `sound-pad tone-${item.tone}`);
      btn.type = "button";
      btn.dataset.soundId = item.id;
      btn.appendChild(el("span", "sound-emoji", item.emoji));
      btn.appendChild(el("span", "sound-label", item.label));
      btn.appendChild(el("span", "sound-desc", item.desc));
      btn.addEventListener("click", () => this.triggerSound(item.id));
      grid.appendChild(btn);
    });
    container.appendChild(grid);

    const row = el("label", "fx-monitor-row");
    const copy = el("div", "fx-monitor-copy");
    copy.appendChild(el("strong", "", "Слышать звуки саундборда"));
    copy.appendChild(el("span", "hint-text", "Отключи, если хочешь тишину только на своём устройстве"));
    const sw = document.createElement("input");
    sw.type = "checkbox";
    sw.className = "fx-switch";
    sw.checked = this.prefs.sfxEnabled;
    sw.addEventListener("change", () => {
      this.prefs.sfxEnabled = Boolean(sw.checked);
      this.sound.setSfxEnabled(this.prefs.sfxEnabled);
      savePrefs(this.prefs);
    });
    row.appendChild(copy);
    row.appendChild(sw);
    container.appendChild(row);
  }

  renderAtmosphereTab(container) {
    container.appendChild(
      el("p", "hint-text", "Сцена включается для всей комнаты, а громкость каждый настраивает только у себя.")
    );

    const list = el("div", "atmo-grid");
    ATMOSPHERE_SCENES.forEach((scene) => {
      const active = this.atmosphere.scene === scene.id;
      const btn = el("button", `atmo-card${active ? " active" : ""}`);
      btn.type = "button";
      const copy = el("div", "atmo-copy");
      copy.appendChild(el("strong", "atmo-title", scene.label));
      copy.appendChild(el("span", "atmo-desc", scene.desc));
      btn.appendChild(copy);
      if (active && scene.id !== "off") {
        btn.appendChild(el("span", "pill pill-mint", "Играет"));
      }
      btn.addEventListener("click", () => this.selectAtmosphere(scene.id));
      list.appendChild(btn);
    });
    container.appendChild(list);

    const volBox = el("div", "game-subcard");
    const volHead = el("div", "game-section-head");
    volHead.appendChild(el("span", "eyebrow eyebrow-primary", "МОЯ ГРОМКОСТЬ ФОНА"));
    const pct = el("span", "mono volume-pct", `${Math.round(this.prefs.atmosphereVolume * 100)}%`);
    volHead.appendChild(pct);
    volBox.appendChild(volHead);

    const slider = document.createElement("input");
    slider.type = "range";
    slider.className = "vibe-slider";
    slider.min = "0";
    slider.max = "100";
    slider.value = String(Math.round(this.prefs.atmosphereVolume * 100));
    slider.setAttribute("aria-label", "Громкость фоновой атмосферы");
    slider.addEventListener("input", () => {
      const v = Number(slider.value) / 100;
      pct.textContent = `${slider.value}%`;
      this.prefs.atmosphereVolume = v;
      this.sound.setAtmosphereVolume(v);
      savePrefs(this.prefs);
    });
    volBox.appendChild(slider);
    container.appendChild(volBox);

    if (this.atmosphere.scene !== "off" && this.atmosphere.updatedByName) {
      container.appendChild(
        el("p", "hint-text", `Сейчас включил(а): ${this.atmosphere.updatedByName}`)
      );
    }
  }

  renderTimerTab(container) {
    const modeRow = el("div", "chip-list");
    [
      { id: "countdown", label: "Обратный отсчёт" },
      { id: "stopwatch", label: "Секундомер" },
    ].forEach((m) => {
      const b = el("button", `chip-btn${this.timer.mode === m.id ? " active" : ""}`, m.label);
      b.type = "button";
      b.addEventListener("click", () => {
        if (this.timer.mode === m.id) return;
        this.saveTimerState({
          mode: m.id,
          status: "idle",
          remainingSec: this.timer.durationSec || 60,
          elapsedSec: 0,
          endsAtMs: 0,
          startedAtMs: 0,
        });
      });
      modeRow.appendChild(b);
    });
    container.appendChild(modeRow);

    // Big clock display
    const clockCard = el("div", "timer-display-card");
    clockCard.appendChild(
      el(
        "span",
        "eyebrow eyebrow-primary",
        this.timer.label ? this.timer.label.toUpperCase() : this.timer.mode === "stopwatch" ? "СЕКУНДОМЕР" : "ТАЙМЕР КОМНАТЫ"
      )
    );
    const clock = el("div", "timer-clock mono", formatClock(this.getDisplaySeconds()));
    clock.id = "vibe-timer-clock";
    clockCard.appendChild(clock);
    const statusLabel =
      this.timer.status === "running"
        ? `Идёт · запустил(а) ${this.timer.authorName || "участник"}`
        : this.timer.status === "paused"
          ? "На паузе"
          : this.timer.status === "done"
            ? "Время вышло!"
            : "Готов к запуску";
    clockCard.appendChild(el("span", "hint-text", statusLabel));
    container.appendChild(clockCard);

    // Optional label
    const labelInput = document.createElement("input");
    labelInput.type = "text";
    labelInput.maxLength = 40;
    labelInput.placeholder = "Подпись (например: Не смеяться! или Спор)";
    labelInput.value = this.timer.label || "";
    labelInput.addEventListener("change", () => {
      this.timer.label = labelInput.value.trim().slice(0, 40);
    });
    container.appendChild(labelInput);

    // Quick presets for countdown
    if (this.timer.mode === "countdown") {
      const presets = el("div", "chip-list");
      [
        { label: "30 с", sec: 30 },
        { label: "1 мин", sec: 60 },
        { label: "2 мин", sec: 120 },
        { label: "5 мин", sec: 300 },
      ].forEach((p) => {
        const b = el("button", `chip-btn${this.timer.durationSec === p.sec && this.timer.status === "idle" ? " active" : ""}`, p.label);
        b.type = "button";
        b.addEventListener("click", () => {
          this.startCountdown(p.sec, labelInput.value);
        });
        presets.appendChild(b);
      });
      container.appendChild(presets);
    }

    // Main controls
    const controls = el("div", "alias-action-row");
    if (this.timer.status === "running") {
      const pauseBtn = el("button", "btn btn-outline btn-lg", "Пауза");
      pauseBtn.type = "button";
      pauseBtn.addEventListener("click", () => this.pauseTimer());
      controls.appendChild(pauseBtn);
    } else if (this.timer.status === "paused") {
      const resBtn = el("button", "btn btn-primary btn-lg", "Продолжить");
      resBtn.type = "button";
      resBtn.addEventListener("click", () => this.resumeTimer());
      controls.appendChild(resBtn);
    } else {
      const startBtn = el("button", "btn btn-primary btn-lg", "Старт");
      startBtn.type = "button";
      startBtn.addEventListener("click", () => {
        if (this.timer.mode === "countdown") {
          this.startCountdown(this.timer.durationSec || 60, labelInput.value);
        } else {
          this.startStopwatch(labelInput.value);
        }
      });
      controls.appendChild(startBtn);
    }

    const resetBtn = el("button", "btn btn-outline btn-lg", "Сброс");
    resetBtn.type = "button";
    resetBtn.addEventListener("click", () => this.resetTimer());
    controls.appendChild(resetBtn);
    container.appendChild(controls);

    if (this.timer.mode === "countdown") {
      const plusBtn = el("button", "btn btn-ghost btn-sm btn-full", "+30 секунд");
      plusBtn.type = "button";
      plusBtn.addEventListener("click", () => this.addSecondsToTimer(30));
      container.appendChild(plusBtn);
    }
  }
}
