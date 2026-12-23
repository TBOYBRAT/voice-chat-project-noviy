import {
  collection,
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  writeBatch,
  onSnapshot,
  query,
  orderBy,
  limitToLast,
  serverTimestamp,
  deleteField,
} from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";
import {
  GAMES_META,
  ALIAS_CATEGORIES,
  ALIAS_WORDS,
  DRAW_PROMPTS,
  WYR_QUESTIONS,
  WHEEL_PRESETS,
  DRAW_COLORS,
  WHEEL_COLORS,
} from "./games-data.js";

const SVG_NS = "http://www.w3.org/2000/svg";

function createSvgIcon(key, size = 22) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");

  const p = (d) => {
    const el = document.createElementNS(SVG_NS, "path");
    el.setAttribute("d", d);
    svg.appendChild(el);
  };
  const c = (cx, cy, r) => {
    const el = document.createElementNS(SVG_NS, "circle");
    el.setAttribute("cx", String(cx));
    el.setAttribute("cy", String(cy));
    el.setAttribute("r", String(r));
    svg.appendChild(el);
  };

  switch (key) {
    case "mic-word":
      p("M12 2a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z");
      p("M19 10v1a7 7 0 0 1-14 0v-1M12 18v4M8 22h8");
      break;
    case "brush":
      p("M12 19l7-7 3 3-7 7-3-3z");
      p("M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z");
      p("M2 2l7.586 7.586");
      c(11, 11, 2);
      break;
    case "hand":
      p("M18 11V6a2 2 0 0 0-4 0v1");
      p("M14 10V4a2 2 0 0 0-4 0v6");
      p("M10 10.5V6a2 2 0 0 0-4 0v8");
      p("M6 14a6 6 0 0 0 12 0v-3a2 2 0 0 0-4 0");
      break;
    case "split":
      p("M16 3h5v5M4 20L21 3");
      p("M21 16v5h-5M15 15l6 6M4 4l5 5");
      break;
    case "wheel":
      c(12, 12, 9);
      c(12, 12, 2);
      p("M12 3v7M12 14v7M3 12h7M14 12h7");
      p("M5.6 5.6l5 5M13.4 13.4l5 5M18.4 5.6l-5 5M10.6 13.4l-5 5");
      break;
    case "rock":
      p("M7 11.5V9a2 2 0 0 1 4 0v2");
      p("M11 9a2 2 0 0 1 4 0v2");
      p("M15 10a2 2 0 0 1 4 0v4a6 6 0 0 1-6 6h-2a6 6 0 0 1-6-6v-2a2 2 0 0 1 2-2");
      break;
    case "scissors":
      c(6, 6, 3);
      c(6, 18, 3);
      p("M20 4L8.12 15.88M14.47 14.48L20 20M8.12 8.12L12 12");
      break;
    case "paper":
      p("M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z");
      p("M14 2v6h6M8 13h8M8 17h6");
      break;
    case "check":
      p("M20 6L9 17l-5-5");
      break;
    case "trophy":
      p("M6 9H4.5a2.5 2.5 0 0 1 0-5H6M18 9h1.5a2.5 2.5 0 0 0 0-5H18");
      p("M4 22h16M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22");
      p("M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22");
      p("M18 2H6v7a6 6 0 0 0 12 0V2z");
      break;
    default:
      p("M6 12h4m-2-2v4");
      p("M15 11h.01M18 13h.01");
      p("M17.32 5H6.68a4 4 0 0 0-3.978 3.59c-.006.052-.01.101-.017.152C2.604 9.416 2 14.456 2 16a3 3 0 0 0 3 3c1 0 1.5-.5 2-1l1.414-1.414A2 2 0 0 1 9.828 16h4.344a2 2 0 0 1 1.414.586L17 18c.5.5 1 1 2 1a3 3 0 0 0 3-3c0-1.545-.604-6.584-.685-7.258-.007-.05-.011-.1-.017-.151A4 4 0 0 0 17.32 5z");
      break;
  }
  return svg;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function randomInt(max) {
  if (max <= 1) return 0;
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return arr[0] % max;
}

function formatTimer(sec) {
  const s = Math.max(0, Math.ceil(sec));
  const mm = Math.floor(s / 60);
  const ss = s % 60;
  return `${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
}

const RPS_META = {
  rock: { label: "Камень", icon: "rock" },
  scissors: { label: "Ножницы", icon: "scissors" },
  paper: { label: "Бумага", icon: "paper" },
};

function computeRpsWinners(picksByUid) {
  const entries = Object.values(picksByUid).filter((e) => e && e.choice);
  const distinct = [...new Set(entries.map((e) => e.choice))];
  if (entries.length < 2) return { status: "waiting", winnerUids: [], winningChoice: null };
  if (distinct.length === 1 || distinct.length === 3) {
    return { status: "draw", winnerUids: [], winningChoice: null };
  }
  const has = (c) => distinct.includes(c);
  let winningChoice = null;
  if (has("rock") && has("scissors")) winningChoice = "rock";
  else if (has("scissors") && has("paper")) winningChoice = "scissors";
  else if (has("paper") && has("rock")) winningChoice = "paper";
  const winnerUids = entries.filter((e) => e.choice === winningChoice).map((e) => e.uid);
  return { status: "win", winnerUids, winningChoice };
}

class SoundCues {
  constructor() {
    this.ctx = null;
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
    return this.ctx;
  }

  tone(freq, dur = 0.08, gainVal = 0.05, type = "sine") {
    const ctx = this.ensure();
    if (!ctx) return;
    try {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, ctx.currentTime);
      gain.gain.setValueAtTime(gainVal, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + dur);
    } catch (_) {
      // ignore audio failures
    }
  }

  tick() {
    this.tone(720, 0.035, 0.035, "triangle");
  }

  countdown() {
    this.tone(540, 0.09, 0.045, "sine");
  }

  success() {
    this.tone(523, 0.1, 0.05, "triangle");
    setTimeout(() => this.tone(659, 0.12, 0.05, "triangle"), 75);
    setTimeout(() => this.tone(784, 0.18, 0.055, "triangle"), 155);
  }

  buzzer() {
    this.tone(240, 0.25, 0.06, "sawtooth");
    setTimeout(() => this.tone(185, 0.28, 0.06, "sawtooth"), 180);
  }
}

export class RoomGamesController {
  constructor({ db, getUser, getProfile, getParticipants, showToast, onSendSystemMessage, onActiveChange }) {
    this.db = db;
    this.getUser = getUser;
    this.getProfile = getProfile;
    this.getParticipants = getParticipants;
    this.showToast = showToast;
    this.onSendSystemMessage = onSendSystemMessage;
    this.onActiveChange = onActiveChange;

    this.roomCode = null;
    this.unsubStates = null;
    this.unsubStrokes = null;
    this.unsubSecret = null;

    this.view = "hub"; // 'hub' | 'alias' | 'draw' | 'rps' | 'wyr' | 'wheel'
    this.isOpen = false;
    this.gameStates = {}; // hub, alias, draw, rps, wyr, wheel

    // Alias local state
    this.aliasSecretWord = "";
    this.aliasCategory = "all";
    this.aliasDuration = 60;
    this.aliasTimerInterval = null;
    this.aliasLastBeepSec = -1;
    this.aliasPickingGuesser = false;
    this.aliasLoadedSecretKey = "";

    // Draw local state
    this.drawStrokes = [];
    this.drawColor = DRAW_COLORS[0];
    this.drawWidth = 6;
    this.drawTool = "pen";
    this.drawCurrentPoints = null;
    this.drawCanvas = null;
    this.drawCtx = null;
    this.drawCustomPromptOpen = false;

    // RPS local state
    this.rpsRevealedRoundId = -1;
    this.rpsRevealedPicks = {};
    this.rpsMyChoiceLocal = null;
    this.rpsMyChoiceRoundId = -1;
    this.rpsAwardedRoundId = -1;

    // WYR local state
    this.wyrCustomOpen = false;

    // Wheel local state
    this.wheelCanvas = null;
    this.wheelCtx = null;
    this.wheelAngle = 0;
    this.wheelRaf = null;
    this.wheelLastSpinId = "";
    this.wheelLastTickIdx = -1;

    this.sfx = new SoundCues();
  }

  // --- DOM refs ---
  get modalEl() { return document.getElementById("modal-games"); }
  get bodyEl() { return document.getElementById("games-body"); }
  get titleEl() { return document.getElementById("games-modal-title"); }
  get subtitleEl() { return document.getElementById("games-modal-subtitle"); }
  get backBtn() { return document.getElementById("btn-games-back"); }

  // --- Lifecycle ---
  attach(roomCode) {
    this.detach();
    this.roomCode = roomCode;
    this.view = "hub";
    this.gameStates = {};
    this.drawStrokes = [];
    this.rpsRevealedPicks = {};
    this.rpsRevealedRoundId = -1;
    this.rpsMyChoiceLocal = null;
    this.rpsMyChoiceRoundId = -1;
    this.aliasSecretWord = "";
    this.aliasLoadedSecretKey = "";
    this.wheelAngle = 0;
    this.wheelLastSpinId = "";

    const statesRef = collection(this.db, "rooms", roomCode, "game_state");
    this.unsubStates = onSnapshot(
      statesRef,
      (snap) => {
        const next = {};
        snap.docs.forEach((d) => {
          next[d.id] = d.data();
        });
        this.gameStates = next;
        this.onStateUpdated();
      },
      (err) => console.warn("Games state listener error:", err)
    );
    this.notifyActive();
  }

  detach() {
    if (this.unsubStates) {
      try { this.unsubStates(); } catch (_) {}
      this.unsubStates = null;
    }
    this.detachDrawStrokes();
    this.detachAliasSecret();
    this.stopAliasTimer();
    this.stopWheelAnimation();
    this.roomCode = null;
    this.isOpen = false;
    this.view = "hub";
    this.gameStates = {};
    this.modalEl?.classList.add("hidden");
    this.onActiveChange?.(null);
  }

  openModal(initialView = null) {
    if (!this.roomCode) return;
    this.isOpen = true;
    this.sfx.ensure();
    if (initialView) {
      this.view = initialView;
    } else if (this.view === "hub") {
      const hubActive = this.gameStates.hub?.activeGame;
      if (hubActive && GAMES_META.some((g) => g.id === hubActive)) {
        this.view = hubActive;
      }
    }
    this.modalEl?.classList.remove("hidden");
    this.syncSubscriptionsForView();
    this.render();
  }

  closeModal() {
    this.isOpen = false;
    this.detachDrawStrokes();
    this.stopWheelAnimation();
    this.modalEl?.classList.add("hidden");
  }

  setView(view) {
    this.view = view;
    this.aliasPickingGuesser = false;
    this.wyrCustomOpen = false;
    this.drawCustomPromptOpen = false;
    this.syncSubscriptionsForView();
    this.render();
    if (this.roomCode && view !== "hub") {
      this.setGameDoc("hub", { activeGame: view }).catch(() => {});
    }
  }

  syncSubscriptionsForView() {
    if (this.isOpen && this.view === "draw" && this.roomCode) {
      this.attachDrawStrokes();
    } else {
      this.detachDrawStrokes();
    }

    const alias = this.gameStates.alias;
    const myUid = this.getUser()?.uid;
    if (alias && alias.phase === "playing" && alias.explainerUid === myUid && this.roomCode) {
      this.attachAliasSecret();
    } else {
      this.detachAliasSecret();
    }
  }

  attachDrawStrokes() {
    if (this.unsubStrokes || !this.roomCode) return;
    const strokesRef = query(
      collection(this.db, "rooms", this.roomCode, "draw_strokes"),
      orderBy("createdAt", "asc"),
      limitToLast(260)
    );
    this.unsubStrokes = onSnapshot(
      strokesRef,
      (snap) => {
        this.drawStrokes = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
        this.redrawCanvas();
      },
      (err) => console.warn("Draw strokes listener error:", err)
    );
  }

  detachDrawStrokes() {
    if (this.unsubStrokes) {
      try { this.unsubStrokes(); } catch (_) {}
      this.unsubStrokes = null;
    }
  }

  attachAliasSecret() {
    const myUid = this.getUser()?.uid;
    if (this.unsubSecret || !this.roomCode || !myUid) return;
    const ref = doc(this.db, "rooms", this.roomCode, "game_secrets", myUid);
    this.unsubSecret = onSnapshot(
      ref,
      (snap) => {
        const word = snap.exists() ? snap.data()?.word || "" : "";
        if (word && word !== this.aliasSecretWord) {
          this.aliasSecretWord = word;
          if (this.isOpen && this.view === "alias") this.render();
        }
      },
      () => {}
    );
  }

  detachAliasSecret() {
    if (this.unsubSecret) {
      try { this.unsubSecret(); } catch (_) {}
      this.unsubSecret = null;
    }
  }

  notifyActive() {
    const hub = this.gameStates.hub?.activeGame;
    const valid = hub && GAMES_META.some((g) => g.id === hub) ? hub : null;
    this.onActiveChange?.(valid);
  }

  onParticipantsChanged() {
    if (!this.isOpen) return;
    if (this.view === "alias" || this.view === "rps" || this.view === "wyr") {
      this.render();
    }
  }

  onStateUpdated() {
    this.notifyActive();
    this.syncSubscriptionsForView();

    // Check RPS reveal fetch
    const rps = this.gameStates.rps;
    if (rps?.phase === "reveal" && rps.roundId !== this.rpsRevealedRoundId) {
      this.fetchRpsRevealedPicks(rps);
    }

    // Check Wheel spin trigger
    const wheel = this.gameStates.wheel;
    if (wheel?.spinning && wheel.spinId && wheel.spinId !== this.wheelLastSpinId) {
      this.wheelLastSpinId = wheel.spinId;
      if (this.isOpen && this.view === "wheel") {
        this.animateWheelToState(wheel);
      }
    }

    if (this.isOpen) {
      // Avoid tearing down the active drawing canvas mid-stroke!
      if (this.view === "draw" && this.drawCurrentPoints) {
        this.updateDrawHeaderOnly();
        return;
      }
      // Avoid interrupting Wheel canvas animation with full DOM rebuild
      if (this.view === "wheel" && this.wheelRaf) {
        return;
      }
      this.render();
    }
  }

  // --- Firestore helpers ---
  myInfo() {
    const user = this.getUser();
    const profile = this.getProfile();
    return {
      uid: user?.uid || "",
      name: (profile?.nickname || "Участник").slice(0, 24),
    };
  }

  async setGameDoc(gameId, data, merge = true) {
    if (!this.roomCode) return;
    const { uid } = this.myInfo();
    const ref = doc(this.db, "rooms", this.roomCode, "game_state", gameId);
    await setDoc(
      ref,
      { ...data, updatedBy: uid, updatedAt: serverTimestamp() },
      { merge }
    );
  }

  async updateGameDoc(gameId, patch) {
    if (!this.roomCode) return;
    const { uid } = this.myInfo();
    const ref = doc(this.db, "rooms", this.roomCode, "game_state", gameId);
    await updateDoc(ref, { ...patch, updatedBy: uid, updatedAt: serverTimestamp() });
  }

  // --- Master Render ---
  render() {
    const body = this.bodyEl;
    if (!body) return;

    this.stopAliasTimer();
    const isHub = this.view === "hub";
    this.backBtn?.classList.toggle("hidden", isHub);

    const meta = GAMES_META.find((g) => g.id === this.view);
    if (isHub) {
      this.titleEl.textContent = "Мини-игры";
      this.subtitleEl.textContent = "Играйте вместе прямо во время разговора";
    } else if (meta) {
      this.titleEl.textContent = meta.title;
      this.subtitleEl.textContent = meta.subtitle;
    }

    body.replaceChildren();
    this.drawCanvas = null;
    this.drawCtx = null;
    this.wheelCanvas = null;
    this.wheelCtx = null;

    if (isHub) {
      this.renderHub(body);
    } else if (this.view === "alias") {
      this.renderAlias(body);
    } else if (this.view === "draw") {
      this.renderDraw(body);
    } else if (this.view === "rps") {
      this.renderRps(body);
    } else if (this.view === "wyr") {
      this.renderWyr(body);
    } else if (this.view === "wheel") {
      this.renderWheel(body);
    }
  }

  // --- HUB ---
  renderHub(container) {
    const activeGame = this.gameStates.hub?.activeGame || null;
    const list = el("div", "games-hub-grid");

    for (const game of GAMES_META) {
      const isLive = activeGame === game.id;
      const card = el("button", `game-hub-card accent-${game.accent}${isLive ? " is-live" : ""}`);
      card.type = "button";

      const iconBox = el("span", "game-hub-icon");
      iconBox.appendChild(createSvgIcon(game.icon, 24));

      const copy = el("div", "game-hub-copy");
      const titleRow = el("div", "game-hub-title-row");
      titleRow.appendChild(el("span", "game-hub-title", game.title));
      if (isLive) {
        titleRow.appendChild(el("span", "pill pill-mint", "Активна"));
      }
      copy.appendChild(titleRow);
      copy.appendChild(el("span", "game-hub-desc", game.desc));

      card.appendChild(iconBox);
      card.appendChild(copy);
      card.addEventListener("click", () => this.setView(game.id));
      list.appendChild(card);
    }
    container.appendChild(list);

    if (activeGame) {
      const stopBtn = el("button", "btn btn-ghost btn-sm btn-full", "Скрыть метку активной игры");
      stopBtn.type = "button";
      stopBtn.addEventListener("click", () => {
        this.setGameDoc("hub", { activeGame: null }).catch(() => {});
      });
      container.appendChild(stopBtn);
    }
  }

  // =========================================================================
  // 1. УГАДАЙ СЛОВО (ALIAS)
  // =========================================================================
  pickNextAliasWord(category = "all", usedWords = []) {
    const pool =
      category === "all" ? ALIAS_WORDS : ALIAS_WORDS.filter((item) => item.c === category);
    const source = pool.length ? pool : ALIAS_WORDS;
    const unused = source.filter((item) => !usedWords.includes(item.w));
    const finalPool = unused.length ? unused : source;
    return finalPool[randomInt(finalPool.length)];
  }

  getAliasCategoryLabel(catId) {
    return ALIAS_CATEGORIES.find((c) => c.id === catId)?.label || "Все";
  }

  async startAliasRoundAsMe(category = this.aliasCategory, durationSec = this.aliasDuration) {
    const { uid, name } = this.myInfo();
    const cur = this.gameStates.alias || {};
    const used = Array.isArray(cur.usedWords) ? cur.usedWords.slice(-60) : [];
    const pick = this.pickNextAliasWord(category, used);
    this.aliasSecretWord = pick.w;
    this.aliasLastBeepSec = -1;
    this.aliasPickingGuesser = false;

    const roundEndsAtMs = Date.now() + durationSec * 1000;
    try {
      await setDoc(doc(this.db, "rooms", this.roomCode, "game_secrets", uid), {
        word: pick.w,
        category: pick.c,
        updatedAt: serverTimestamp(),
      });
      await this.setGameDoc("alias", {
        phase: "playing",
        explainerUid: uid,
        explainerName: name,
        category,
        durationSec,
        roundEndsAtMs,
        roundNumber: (cur.roundNumber || 0) + 1,
        roundGuessed: [],
        roundSkipped: 0,
        usedWords: [...used, pick.w].slice(-80),
        scores: cur.scores || {},
      }, false);
      this.onSendSystemMessage?.(`🎯 ${name} начинает раунд «Угадай слово» (${durationSec} сек)!`);
    } catch (_) {
      this.showToast("Не удалось запустить раунд");
    }
  }

  async assignRandomAliasExplainer() {
    const members = this.getParticipants();
    if (!members.length) return;
    const cur = this.gameStates.alias || {};
    const otherPool = members.length > 1 ? members.filter((m) => m.userId !== cur.explainerUid) : members;
    const chosen = otherPool[randomInt(otherPool.length)];
    await this.setGameDoc("alias", {
      phase: "ready",
      explainerUid: chosen.userId,
      explainerName: chosen.displayName || "Участник",
      category: this.aliasCategory,
      durationSec: this.aliasDuration,
      roundNumber: cur.roundNumber || 0,
      roundGuessed: [],
      roundSkipped: 0,
      usedWords: Array.isArray(cur.usedWords) ? cur.usedWords.slice(-60) : [],
      scores: cur.scores || {},
    }, false);
    this.showToast(`Ведущий выбран: ${chosen.displayName}`);
  }

  async handleAliasWordResult(guessedByUid = null, guessedByName = null, skipped = false) {
    const cur = this.gameStates.alias || {};
    const { uid, name } = this.myInfo();
    if (cur.explainerUid !== uid || cur.phase !== "playing") return;

    const currentWord = this.aliasSecretWord || "Слово";
    const used = Array.isArray(cur.usedWords) ? cur.usedWords.slice(-60) : [];
    const nextPick = this.pickNextAliasWord(cur.category || "all", [...used, currentWord]);
    this.aliasSecretWord = nextPick.w;
    this.aliasPickingGuesser = false;

    const scores = { ...(cur.scores || {}) };
    const guessedList = Array.isArray(cur.roundGuessed) ? [...cur.roundGuessed] : [];
    let roundSkipped = cur.roundSkipped || 0;

    if (skipped) {
      roundSkipped += 1;
    } else {
      scores[uid] = (scores[uid] || 0) + 1;
      if (guessedByUid && guessedByUid !== uid) {
        scores[guessedByUid] = (scores[guessedByUid] || 0) + 1;
      }
      guessedList.push(guessedByName ? `${currentWord} (${guessedByName})` : currentWord);
      this.sfx.success();
      this.onSendSystemMessage?.(
        guessedByName && guessedByUid !== uid
          ? `✅ ${guessedByName} угадал слово «${currentWord}» (+1 обоим)!`
          : `✅ Слово «${currentWord}» угадано (+1)!`
      );
    }

    try {
      await setDoc(doc(this.db, "rooms", this.roomCode, "game_secrets", uid), {
        word: nextPick.w,
        category: nextPick.c,
        updatedAt: serverTimestamp(),
      });
      await this.updateGameDoc("alias", {
        scores,
        roundGuessed: guessedList.slice(-30),
        roundSkipped,
        usedWords: [...used, currentWord, nextPick.w].slice(-80),
      });
      this.render();
    } catch (_) {
      this.showToast("Ошибка обновления раунда");
    }
  }

  async finishAliasRound() {
    const cur = this.gameStates.alias || {};
    if (cur.phase !== "playing") return;
    this.sfx.buzzer();
    await this.updateGameDoc("alias", { phase: "summary" });
  }

  async resetAliasScores() {
    await this.updateGameDoc("alias", {
      scores: {},
      roundNumber: 0,
      roundGuessed: [],
      roundSkipped: 0,
      phase: "lobby",
    });
    this.showToast("Очки сброшены");
  }

  stopAliasTimer() {
    clearInterval(this.aliasTimerInterval);
    this.aliasTimerInterval = null;
  }

  startAliasTimer(endsAtMs, durationSec) {
    this.stopAliasTimer();
    const updateTick = () => {
      const remMs = Math.max(0, endsAtMs - Date.now());
      const remSec = remMs / 1000;
      const timerEl = document.getElementById("alias-timer-text");
      const barEl = document.getElementById("alias-timer-bar");
      if (timerEl) {
        timerEl.textContent = formatTimer(remSec);
        timerEl.classList.toggle("is-warn", remSec <= 15 && remSec > 7);
        timerEl.classList.toggle("is-danger", remSec <= 7);
      }
      if (barEl) {
        const pct = Math.max(0, Math.min(100, (remSec / Math.max(1, durationSec)) * 100));
        barEl.style.width = `${pct}%`;
        barEl.classList.toggle("is-warn", remSec <= 15 && remSec > 7);
        barEl.classList.toggle("is-danger", remSec <= 7);
      }

      const ceilSec = Math.ceil(remSec);
      if (ceilSec > 0 && ceilSec <= 5 && ceilSec !== this.aliasLastBeepSec) {
        this.aliasLastBeepSec = ceilSec;
        this.sfx.countdown();
      }
      if (remMs <= 0) {
        this.stopAliasTimer();
        const alias = this.gameStates.alias;
        if (alias?.phase === "playing" && alias.explainerUid === this.myInfo().uid) {
          this.finishAliasRound();
        }
      }
    };
    updateTick();
    this.aliasTimerInterval = setInterval(updateTick, 200);
  }

  renderScoreboard(scores = {}) {
    const members = this.getParticipants();
    const entries = members.map((m) => ({
      uid: m.userId,
      name: m.displayName || "Участник",
      score: Number(scores[m.userId] || 0),
    }));
    // Include anyone who scored earlier even if temporarily reconnecting
    Object.entries(scores).forEach(([uid, s]) => {
      if (!entries.some((e) => e.uid === uid)) {
        entries.push({ uid, name: "Участник", score: Number(s || 0) });
      }
    });
    entries.sort((a, b) => b.score - a.score);

    const wrap = el("div", "game-scoreboard");
    const head = el("div", "game-section-head");
    head.appendChild(el("span", "eyebrow eyebrow-primary", "ТАБЛИЦА ОЧКОВ"));
    wrap.appendChild(head);

    if (!entries.length) {
      wrap.appendChild(el("p", "hint-text", "Участники появятся здесь."));
      return wrap;
    }

    const topScore = entries[0]?.score || 0;
    const list = el("div", "score-list");
    entries.forEach((entry, idx) => {
      const row = el("div", `score-row${entry.score > 0 && entry.score === topScore ? " is-leader" : ""}`);
      const left = el("div", "score-left");
      left.appendChild(el("span", "score-rank", String(idx + 1)));
      left.appendChild(el("span", "score-name", entry.name));
      row.appendChild(left);
      row.appendChild(el("span", "score-val mono", `${entry.score}`));
      list.appendChild(row);
    });
    wrap.appendChild(list);
    return wrap;
  }

  renderAlias(container) {
    const alias = this.gameStates.alias || { phase: "lobby", scores: {} };
    const { uid } = this.myInfo();
    const isExplainer = alias.explainerUid === uid;
    const phase = alias.phase || "lobby";

    if (alias.category) this.aliasCategory = alias.category;
    if (alias.durationSec) this.aliasDuration = alias.durationSec;

    if (phase === "playing") {
      // Top timer card
      const timerCard = el("div", "alias-timer-card");
      const topRow = el("div", "alias-timer-top");
      const roleText = isExplainer
        ? "Ты объясняешь!"
        : `Объясняет: ${alias.explainerName || "Ведущий"}`;
      topRow.appendChild(el("span", "pill pill-violet", roleText));
      topRow.appendChild(el("span", "alias-timer mono", "00:00"));
      topRow.lastChild.id = "alias-timer-text";
      timerCard.appendChild(topRow);

      const barTrack = el("div", "alias-bar-track");
      const barFill = el("div", "alias-bar-fill");
      barFill.id = "alias-timer-bar";
      barTrack.appendChild(barFill);
      timerCard.appendChild(barTrack);
      container.appendChild(timerCard);

      if (isExplainer) {
        const wordCard = el("div", "alias-word-card");
        wordCard.appendChild(el("span", "eyebrow eyebrow-mint", `ТЕМА: ${this.getAliasCategoryLabel(alias.category || "all").toUpperCase()}`));
        wordCard.appendChild(el("div", "alias-word-text", this.aliasSecretWord || "Загрузка…"));
        wordCard.appendChild(el("p", "hint-text", "Объясняй голосом, не называя само слово и однокоренные."));
        container.appendChild(wordCard);

        if (this.aliasPickingGuesser) {
          const picker = el("div", "game-subcard");
          picker.appendChild(el("strong", "", "Кто угадал слово?"));
          const peers = this.getParticipants().filter((p) => p.userId !== uid);
          const btnGrid = el("div", "guesser-grid");
          peers.forEach((p) => {
            const b = el("button", "btn btn-outline btn-sm", p.displayName || "Участник");
            b.type = "button";
            b.addEventListener("click", () => this.handleAliasWordResult(p.userId, p.displayName));
            btnGrid.appendChild(b);
          });
          const soloBtn = el("button", "btn btn-primary btn-sm", "Просто +1");
          soloBtn.type = "button";
          soloBtn.addEventListener("click", () => this.handleAliasWordResult(uid, null));
          btnGrid.appendChild(soloBtn);

          const cancelBtn = el("button", "btn btn-ghost btn-xs", "Отмена");
          cancelBtn.type = "button";
          cancelBtn.addEventListener("click", () => {
            this.aliasPickingGuesser = false;
            this.render();
          });
          picker.appendChild(btnGrid);
          picker.appendChild(cancelBtn);
          container.appendChild(picker);
        } else {
          const actions = el("div", "alias-action-row");
          const skipBtn = el("button", "btn btn-outline btn-lg", "Пропустить");
          skipBtn.type = "button";
          skipBtn.addEventListener("click", () => this.handleAliasWordResult(null, null, true));

          const okBtn = el("button", "btn btn-mint btn-lg", "Угадано! +1");
          okBtn.type = "button";
          okBtn.addEventListener("click", () => {
            const others = this.getParticipants().filter((p) => p.userId !== uid);
            if (others.length === 0) {
              this.handleAliasWordResult(uid, null, false);
            } else if (others.length === 1) {
              this.handleAliasWordResult(others[0].userId, others[0].displayName, false);
            } else {
              this.aliasPickingGuesser = true;
              this.render();
            }
          });
          actions.appendChild(skipBtn);
          actions.appendChild(okBtn);
          container.appendChild(actions);
        }

        const endBtn = el("button", "btn btn-ghost btn-xs btn-full", "Закончить раунд досрочно");
        endBtn.type = "button";
        endBtn.addEventListener("click", () => this.finishAliasRound());
        container.appendChild(endBtn);
      } else {
        const guessCard = el("div", "alias-listener-card");
        guessCard.appendChild(createSvgIcon("mic-word", 34));
        guessCard.appendChild(el("h3", "title-lg", "Слушай и угадывай!"));
        guessCard.appendChild(
          el("p", "body-text", `${alias.explainerName || "Ведущий"} видит секретное слово и объясняет его голосом. Называй варианты в микрофон!`)
        );
        const statRow = el("div", "alias-stat-row");
        statRow.appendChild(el("span", "pill pill-mint", `Угадано: ${(alias.roundGuessed || []).length}`));
        statRow.appendChild(el("span", "pill pill-muted", `Пропущено: ${alias.roundSkipped || 0}`));
        guessCard.appendChild(statRow);
        container.appendChild(guessCard);
      }

      container.appendChild(this.renderScoreboard(alias.scores));
      this.startAliasTimer(alias.roundEndsAtMs || Date.now(), alias.durationSec || 60);
      return;
    }

    if (phase === "ready") {
      const readyCard = el("div", "alias-listener-card");
      readyCard.appendChild(createSvgIcon("mic-word", 32));
      if (isExplainer) {
        readyCard.appendChild(el("h3", "title-lg", "Твоя очередь объяснять!"));
        readyCard.appendChild(el("p", "body-text", "Нажми кнопку ниже — откроется секретное слово (его увидишь только ты) и пойдёт таймер."));
        const go = el("button", "btn btn-primary btn-lg btn-full", `Показать слово и начать (${alias.durationSec || 60} с)`);
        go.type = "button";
        go.addEventListener("click", () => this.startAliasRoundAsMe(alias.category || "all", alias.durationSec || 60));
        readyCard.appendChild(go);
      } else {
        readyCard.appendChild(el("h3", "title-lg", `Следующий ведущий: ${alias.explainerName}`));
        readyCard.appendChild(el("p", "body-text", "Ждём, пока ведущий нажмёт «Начать», или нажми кнопку ниже, чтобы объяснять вместо него."));
        const takeBtn = el("button", "btn btn-outline btn-sm", "Объяснять самому");
        takeBtn.type = "button";
        takeBtn.addEventListener("click", () => this.startAliasRoundAsMe(alias.category || "all", alias.durationSec || 60));
        readyCard.appendChild(takeBtn);
      }
      container.appendChild(readyCard);
      container.appendChild(this.renderScoreboard(alias.scores));
      return;
    }

    // Lobby or Summary
    if (phase === "summary") {
      const sumCard = el("div", "game-subcard");
      sumCard.appendChild(el("span", "eyebrow eyebrow-amber", `ИТОГИ РАУНДА ${alias.roundNumber || 1}`));
      const guessed = Array.isArray(alias.roundGuessed) ? alias.roundGuessed : [];
      sumCard.appendChild(
        el("strong", "", `Угадано: ${guessed.length} · Пропущено: ${alias.roundSkipped || 0}`)
      );
      if (guessed.length) {
        const chips = el("div", "chip-list");
        guessed.forEach((w) => chips.appendChild(el("span", "pill pill-mint", w)));
        sumCard.appendChild(chips);
      }
      container.appendChild(sumCard);
    }

    // Config card
    const cfg = el("div", "game-subcard");
    cfg.appendChild(el("span", "eyebrow eyebrow-primary", "НАСТРОЙКИ РАУНДА"));

    const durRow = el("div", "chip-list");
    [45, 60, 90].forEach((sec) => {
      const b = el("button", `chip-btn${this.aliasDuration === sec ? " active" : ""}`, `${sec} сек`);
      b.type = "button";
      b.addEventListener("click", () => {
        this.aliasDuration = sec;
        this.render();
      });
      durRow.appendChild(b);
    });
    cfg.appendChild(durRow);

    const catRow = el("div", "chip-list");
    ALIAS_CATEGORIES.forEach((cat) => {
      const b = el("button", `chip-btn${this.aliasCategory === cat.id ? " active" : ""}`, cat.label);
      b.type = "button";
      b.addEventListener("click", () => {
        this.aliasCategory = cat.id;
        this.render();
      });
      catRow.appendChild(b);
    });
    cfg.appendChild(catRow);

    const startRow = el("div", "alias-action-row");
    const randBtn = el("button", "btn btn-outline btn-lg", "Случайный ведущий");
    randBtn.type = "button";
    randBtn.addEventListener("click", () => this.assignRandomAliasExplainer());

    const meBtn = el("button", "btn btn-primary btn-lg", "Объясняю я!");
    meBtn.type = "button";
    meBtn.addEventListener("click", () => this.startAliasRoundAsMe(this.aliasCategory, this.aliasDuration));

    startRow.appendChild(randBtn);
    startRow.appendChild(meBtn);
    cfg.appendChild(startRow);
    container.appendChild(cfg);

    container.appendChild(this.renderScoreboard(alias.scores));

    if (alias.scores && Object.keys(alias.scores).length) {
      const resetBtn = el("button", "btn btn-ghost btn-xs btn-full", "Сбросить таблицу очков");
      resetBtn.type = "button";
      resetBtn.addEventListener("click", () => this.resetAliasScores());
      container.appendChild(resetBtn);
    }
  }

  // =========================================================================
  // 2. НАРИСУЙ И УГАДАЙ (SHARED CANVAS — GARTIC STYLE)
  // =========================================================================
  updateDrawHeaderOnly() {
    const drawState = this.gameStates.draw || {};
    const promptEl = document.getElementById("draw-prompt-text");
    if (promptEl) {
      promptEl.textContent = drawState.prompt
        ? drawState.showPrompt || drawState.promptByUid === this.myInfo().uid
          ? drawState.prompt
          : "Тема скрыта — угадай рисунок!"
        : "Свободный холст — рисуйте что угодно!";
    }
  }

  renderDraw(container) {
    const drawState = this.gameStates.draw || { epoch: 0, showPrompt: true };
    const { uid, name } = this.myInfo();
    const isMyPrompt = drawState.promptByUid === uid;

    // Prompt bar
    const promptBar = el("div", "draw-prompt-bar");
    const promptLeft = el("div", "draw-prompt-copy");
    promptLeft.appendChild(el("span", "eyebrow eyebrow-mint", "ТЕМА РИСУНКА"));
    const pText = el(
      "strong",
      "draw-prompt-text",
      drawState.prompt
        ? drawState.showPrompt || isMyPrompt
          ? drawState.prompt
          : "Тема скрыта — угадай рисунок!"
        : "Свободный холст — рисуйте вместе!"
    );
    pText.id = "draw-prompt-text";
    promptLeft.appendChild(pText);
    promptBar.appendChild(promptLeft);

    const promptActions = el("div", "draw-prompt-actions");
    const randPromptBtn = el("button", "btn btn-outline btn-xs", "Новая тема");
    randPromptBtn.type = "button";
    randPromptBtn.addEventListener("click", async () => {
      const prompt = DRAW_PROMPTS[randomInt(DRAW_PROMPTS.length)];
      await this.setGameDoc("draw", {
        prompt,
        promptByUid: uid,
        promptByName: name,
        showPrompt: true,
        epoch: drawState.epoch || 0,
      });
    });
    promptActions.appendChild(randPromptBtn);

    if (drawState.prompt) {
      const eyeBtn = el(
        "button",
        "btn btn-outline btn-xs",
        drawState.showPrompt ? "Скрыть" : "Показать"
      );
      eyeBtn.type = "button";
      eyeBtn.addEventListener("click", () => {
        this.updateGameDoc("draw", { showPrompt: !drawState.showPrompt });
      });
      promptActions.appendChild(eyeBtn);
    }

    const customBtn = el("button", "btn btn-ghost btn-xs", "Своя");
    customBtn.type = "button";
    customBtn.addEventListener("click", () => {
      this.drawCustomPromptOpen = !this.drawCustomPromptOpen;
      this.render();
    });
    promptActions.appendChild(customBtn);
    promptBar.appendChild(promptActions);
    container.appendChild(promptBar);

    if (this.drawCustomPromptOpen) {
      const form = el("form", "inline-form");
      const input = document.createElement("input");
      input.type = "text";
      input.maxLength = 60;
      input.placeholder = "Например: пингвин на роликах";
      const hideCheckLabel = el("label", "inline-check");
      const hideCheck = document.createElement("input");
      hideCheck.type = "checkbox";
      hideCheck.checked = false;
      hideCheckLabel.appendChild(hideCheck);
      hideCheckLabel.appendChild(el("span", "", "Скрыть от других"));

      const saveBtn = el("button", "btn btn-primary btn-sm", "Задать");
      saveBtn.type = "submit";
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const val = input.value.trim().slice(0, 60);
        if (!val) return;
        this.drawCustomPromptOpen = false;
        await this.setGameDoc("draw", {
          prompt: val,
          promptByUid: uid,
          promptByName: name,
          showPrompt: !hideCheck.checked,
          epoch: drawState.epoch || 0,
        });
      });
      form.appendChild(input);
      form.appendChild(hideCheckLabel);
      form.appendChild(saveBtn);
      container.appendChild(form);
    }

    // Canvas container
    const canvasWrap = el("div", "draw-canvas-wrap");
    const canvas = document.createElement("canvas");
    canvas.className = "draw-canvas";
    canvas.setAttribute("aria-label", "Общий холст для рисования");
    canvasWrap.appendChild(canvas);
    container.appendChild(canvasWrap);

    this.drawCanvas = canvas;
    this.drawCtx = canvas.getContext("2d");
    this.wireDrawCanvas(canvas);
    requestAnimationFrame(() => this.redrawCanvas());

    // Toolbar
    const toolbar = el("div", "draw-toolbar");
    const colorsRow = el("div", "draw-colors");
    DRAW_COLORS.forEach((hex) => {
      const sw = el("button", `draw-swatch${this.drawTool === "pen" && this.drawColor === hex ? " active" : ""}`);
      sw.type = "button";
      sw.style.background = hex;
      sw.setAttribute("aria-label", `Цвет ${hex}`);
      sw.addEventListener("click", () => {
        this.drawTool = "pen";
        this.drawColor = hex;
        toolbar.querySelectorAll(".draw-swatch").forEach((b) => b.classList.remove("active"));
        sw.classList.add("active");
        eraserBtn.classList.remove("active");
      });
      colorsRow.appendChild(sw);
    });
    toolbar.appendChild(colorsRow);

    const toolsRow = el("div", "draw-tools-row");
    const sizesWrap = el("div", "draw-sizes");
    [
      { label: "S", val: 5 },
      { label: "M", val: 11 },
      { label: "L", val: 22 },
    ].forEach((sz) => {
      const b = el("button", `chip-btn${this.drawWidth === sz.val ? " active" : ""}`, sz.label);
      b.type = "button";
      b.addEventListener("click", () => {
        this.drawWidth = sz.val;
        sizesWrap.querySelectorAll(".chip-btn").forEach((x) => x.classList.remove("active"));
        b.classList.add("active");
      });
      sizesWrap.appendChild(b);
    });
    toolsRow.appendChild(sizesWrap);

    const eraserBtn = el("button", `chip-btn${this.drawTool === "eraser" ? " active" : ""}`, "Ластик");
    eraserBtn.type = "button";
    eraserBtn.addEventListener("click", () => {
      this.drawTool = this.drawTool === "eraser" ? "pen" : "eraser";
      eraserBtn.classList.toggle("active", this.drawTool === "eraser");
      if (this.drawTool === "eraser") {
        toolbar.querySelectorAll(".draw-swatch").forEach((b) => b.classList.remove("active"));
      }
    });

    const undoBtn = el("button", "chip-btn", "Отменить");
    undoBtn.type = "button";
    undoBtn.addEventListener("click", () => this.undoLastStroke());

    const clearBtn = el("button", "chip-btn chip-danger", "Очистить");
    clearBtn.type = "button";
    clearBtn.addEventListener("click", () => this.clearDrawCanvas());

    toolsRow.appendChild(eraserBtn);
    toolsRow.appendChild(undoBtn);
    toolsRow.appendChild(clearBtn);
    toolbar.appendChild(toolsRow);
    container.appendChild(toolbar);

    const lastStroke = this.getVisibleStrokes().slice(-1)[0];
    if (lastStroke?.name) {
      container.appendChild(el("p", "hint-text", `Последний штрих: ${lastStroke.name}`));
    } else {
      container.appendChild(el("p", "hint-text", "Все участники комнаты видят ваши линии в реальном времени."));
    }
  }

  getVisibleStrokes() {
    const epoch = this.gameStates.draw?.epoch || 0;
    return this.drawStrokes.filter((s) => (s.epoch || 0) === epoch);
  }

  wireDrawCanvas(canvas) {
    let activePointerId = null;

    const toNorm = (clientX, clientY) => {
      const rect = canvas.getBoundingClientRect();
      const x = Math.round(Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width))) * 1000);
      const y = Math.round(Math.max(0, Math.min(1, (clientY - rect.top) / Math.max(1, rect.height))) * 1000);
      return [x, y];
    };

    const finishStroke = async () => {
      if (!this.drawCurrentPoints || this.drawCurrentPoints.length < 2) {
        this.drawCurrentPoints = null;
        return;
      }
      const pts = this.drawCurrentPoints.slice(0, 780);
      const tool = this.drawTool;
      const color = tool === "eraser" ? "#F8FAFC" : this.drawColor;
      const width = tool === "eraser" ? Math.min(44, this.drawWidth * 2.2) : this.drawWidth;
      const epoch = this.gameStates.draw?.epoch || 0;
      const { uid, name } = this.myInfo();
      this.drawCurrentPoints = null;

      try {
        await setDoc(doc(collection(this.db, "rooms", this.roomCode, "draw_strokes")), {
          uid,
          name,
          tool,
          color,
          width: Math.round(width),
          epoch,
          points: pts,
          createdAt: serverTimestamp(),
        });
      } catch (err) {
        console.warn("Stroke write failed:", err);
      }
    };

    canvas.addEventListener("pointerdown", (e) => {
      if (activePointerId !== null) return;
      e.preventDefault();
      activePointerId = e.pointerId;
      try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
      const [x, y] = toNorm(e.clientX, e.clientY);
      this.drawCurrentPoints = [x, y];
      this.redrawCanvas();
    });

    canvas.addEventListener("pointermove", (e) => {
      if (e.pointerId !== activePointerId || !this.drawCurrentPoints) return;
      e.preventDefault();
      const [x, y] = toNorm(e.clientX, e.clientY);
      const len = this.drawCurrentPoints.length;
      const lx = this.drawCurrentPoints[len - 2];
      const ly = this.drawCurrentPoints[len - 1];
      if (Math.hypot(x - lx, y - ly) < 7) return;
      if (len >= 760) return;
      this.drawCurrentPoints.push(x, y);
      this.redrawCanvas();
    });

    const onUp = (e) => {
      if (e.pointerId !== activePointerId) return;
      activePointerId = null;
      finishStroke();
    };
    canvas.addEventListener("pointerup", onUp);
    canvas.addEventListener("pointercancel", onUp);
  }

  redrawCanvas() {
    const canvas = this.drawCanvas;
    const ctx = this.drawCtx;
    if (!canvas || !ctx) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = canvas.clientWidth || 320;
    const h = canvas.clientHeight || 240;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#F8FAFC";
    ctx.fillRect(0, 0, w, h);

    const drawPath = (points, color, widthPx) => {
      if (!Array.isArray(points) || points.length < 2) return;
      ctx.save();
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = Math.max(1.5, (widthPx / 600) * w);
      ctx.lineCap = "round";
      ctx.lineJoin = "round";

      if (points.length === 2) {
        const px = (points[0] / 1000) * w;
        const py = (points[1] / 1000) * h;
        ctx.beginPath();
        ctx.arc(px, py, ctx.lineWidth / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.moveTo((points[0] / 1000) * w, (points[1] / 1000) * h);
        for (let i = 2; i < points.length - 1; i += 2) {
          ctx.lineTo((points[i] / 1000) * w, (points[i + 1] / 1000) * h);
        }
        ctx.stroke();
      }
      ctx.restore();
    };

    for (const s of this.getVisibleStrokes()) {
      drawPath(s.points, s.tool === "eraser" ? "#F8FAFC" : s.color || "#111827", s.width || 6);
    }
    if (this.drawCurrentPoints) {
      drawPath(
        this.drawCurrentPoints,
        this.drawTool === "eraser" ? "#F8FAFC" : this.drawColor,
        this.drawTool === "eraser" ? Math.min(44, this.drawWidth * 2.2) : this.drawWidth
      );
    }
  }

  async undoLastStroke() {
    const { uid } = this.myInfo();
    const mine = this.getVisibleStrokes().filter((s) => s.uid === uid);
    const last = mine[mine.length - 1];
    if (!last) {
      this.showToast("Нет ваших штрихов для отмены");
      return;
    }
    try {
      await deleteDoc(doc(this.db, "rooms", this.roomCode, "draw_strokes", last.id));
    } catch (_) {
      this.showToast("Не удалось отменить штрих");
    }
  }

  async clearDrawCanvas() {
    const cur = this.gameStates.draw || {};
    const nextEpoch = (cur.epoch || 0) + 1;
    const oldStrokes = [...this.drawStrokes];
    try {
      await this.setGameDoc("draw", { ...cur, epoch: nextEpoch });
      this.showToast("Холст очищен");
      // Background cleanup of old stroke docs
      const batch = writeBatch(this.db);
      oldStrokes.slice(0, 120).forEach((s) => {
        batch.delete(doc(this.db, "rooms", this.roomCode, "draw_strokes", s.id));
      });
      batch.commit().catch(() => {});
    } catch (_) {
      this.showToast("Не удалось очистить холст");
    }
  }

  // =========================================================================
  // 3. КАМЕНЬ, НОЖНИЦЫ, БУМАГА (2–5 ИГРОКОВ)
  // =========================================================================
  async ensureRpsRound() {
    const rps = this.gameStates.rps;
    if (!rps || !rps.roundId) {
      await this.setGameDoc("rps", {
        roundId: 1,
        phase: "picking",
        players: {},
        readyUids: {},
        scores: {},
      }, false);
    }
  }

  async toggleJoinRps() {
    const rps = this.gameStates.rps;
    const { uid, name } = this.myInfo();
    if (!rps || !rps.roundId) {
      await this.setGameDoc("rps", {
        roundId: 1,
        phase: "picking",
        players: { [uid]: name },
        readyUids: {},
        scores: {},
      }, false);
      return;
    }
    const players = rps.players || {};
    if (players[uid]) {
      await this.updateGameDoc("rps", {
        [`players.${uid}`]: deleteField(),
        [`readyUids.${uid}`]: deleteField(),
      });
    } else {
      if (Object.keys(players).length >= 5) {
        this.showToast("Максимум 5 игроков в одном раунде");
        return;
      }
      await this.updateGameDoc("rps", {
        [`players.${uid}`]: name,
      });
    }
  }

  async submitRpsChoice(choice) {
    const rps = this.gameStates.rps;
    const { uid, name } = this.myInfo();
    const roundId = rps?.roundId || 1;
    const players = { ...(rps?.players || {}) };
    if (!players[uid]) {
      if (Object.keys(players).length >= 5) {
        this.showToast("В раунде уже 5 игроков");
        return;
      }
      players[uid] = name;
    }

    this.rpsMyChoiceLocal = choice;
    this.rpsMyChoiceRoundId = roundId;
    this.sfx.tick();

    try {
      await setDoc(doc(this.db, "rooms", this.roomCode, "rps_picks", uid), {
        uid,
        name,
        choice,
        roundId,
        updatedAt: serverTimestamp(),
      });

      const readyUids = { ...(rps?.readyUids || {}), [uid]: true };
      const playerIds = Object.keys(players);
      const allReady = playerIds.length >= 2 && playerIds.every((id) => readyUids[id]);

      if (!rps || !rps.roundId) {
        await this.setGameDoc("rps", {
          roundId,
          phase: allReady ? "reveal" : "picking",
          players,
          readyUids,
          scores: {},
        }, false);
      } else {
        const patch = {
          [`players.${uid}`]: name,
          [`readyUids.${uid}`]: true,
        };
        if (allReady) patch.phase = "reveal";
        await this.updateGameDoc("rps", patch);
      }
      this.render();
    } catch (_) {
      this.showToast("Не удалось сохранить выбор");
    }
  }

  async forceRevealRps() {
    const rps = this.gameStates.rps;
    if (!rps) return;
    const readyCount = Object.keys(rps.readyUids || {}).length;
    if (readyCount < 2) {
      this.showToast("Нужно минимум 2 игрока с выбранным ходом");
      return;
    }
    await this.updateGameDoc("rps", { phase: "reveal" });
  }

  async fetchRpsRevealedPicks(rps) {
    const roundId = rps.roundId || 1;
    const readyIds = Object.keys(rps.readyUids || {});
    const picks = {};
    await Promise.all(
      readyIds.map(async (pUid) => {
        try {
          const snap = await getDoc(doc(this.db, "rooms", this.roomCode, "rps_picks", pUid));
          if (snap.exists() && snap.data().roundId === roundId) {
            picks[pUid] = snap.data();
          }
        } catch (_) {
          // ignore
        }
      })
    );
    this.rpsRevealedRoundId = roundId;
    this.rpsRevealedPicks = picks;

    // Award winner scores once (designated to lowest UID among ready players to prevent double count)
    const { uid } = this.myInfo();
    const sorted = [...readyIds].sort();
    if (sorted[0] === uid && rps.lastScoredRoundId !== roundId && Object.keys(picks).length >= 2) {
      const res = computeRpsWinners(picks);
      const scores = { ...(rps.scores || {}) };
      res.winnerUids.forEach((wUid) => {
        scores[wUid] = (scores[wUid] || 0) + 1;
      });
      await this.updateGameDoc("rps", { scores, lastScoredRoundId: roundId });
      if (res.status === "draw") {
        this.onSendSystemMessage?.("✂️ Камень-ножницы-бумага: ничья!");
      } else {
        const names = res.winnerUids.map((id) => rps.players?.[id] || picks[id]?.name || "Игрок").join(", ");
        this.onSendSystemMessage?.(`🏆 Камень-ножницы-бумага: победа — ${names}!`);
      }
      this.sfx.success();
    }

    if (this.isOpen && this.view === "rps") this.render();
  }

  async startNewRpsRound() {
    const cur = this.gameStates.rps || {};
    this.rpsMyChoiceLocal = null;
    this.rpsRevealedPicks = {};
    this.rpsRevealedRoundId = -1;
    await this.setGameDoc("rps", {
      roundId: (cur.roundId || 0) + 1,
      phase: "picking",
      players: cur.players || {},
      readyUids: {},
      scores: cur.scores || {},
      lastScoredRoundId: 0,
    }, false);
  }

  renderRps(container) {
    const rps = this.gameStates.rps || { roundId: 1, phase: "picking", players: {}, readyUids: {}, scores: {} };
    const { uid } = this.myInfo();
    const roundId = rps.roundId || 1;
    const players = rps.players || {};
    const readyUids = rps.readyUids || {};
    const playerEntries = Object.entries(players);
    const isJoined = Boolean(players[uid]);
    const myChoice = this.rpsMyChoiceRoundId === roundId ? this.rpsMyChoiceLocal : null;
    const phase = rps.phase || "picking";

    // Player slots card (2-5 players)
    const statusCard = el("div", "game-subcard");
    const head = el("div", "game-section-head");
    head.appendChild(el("span", "eyebrow eyebrow-amber", `ИГРОКИ (${playerEntries.length}/5)`));
    const joinBtn = el("button", `btn btn-xs ${isJoined ? "btn-ghost" : "btn-outline"}`, isJoined ? "Выйти" : "Участвовать");
    joinBtn.type = "button";
    joinBtn.addEventListener("click", () => this.toggleJoinRps());
    head.appendChild(joinBtn);
    statusCard.appendChild(head);

    if (!playerEntries.length) {
      statusCard.appendChild(el("p", "hint-text", "Выбери жест ниже, чтобы автоматически присоединиться к раунду (2–5 игроков)."));
    } else {
      const grid = el("div", "rps-players-grid");
      playerEntries.forEach(([pUid, pName]) => {
        const picked = Boolean(readyUids[pUid]);
        const chip = el("div", `rps-player-chip${picked ? " ready" : ""}`);
        chip.appendChild(el("span", "rps-player-name", pUid === uid ? `${pName} (вы)` : pName));
        if (phase === "reveal" && this.rpsRevealedPicks[pUid]) {
          const cKey = this.rpsRevealedPicks[pUid].choice;
          const badge = el("span", "rps-choice-mini");
          badge.appendChild(createSvgIcon(RPS_META[cKey].icon, 16));
          badge.appendChild(el("span", "", RPS_META[cKey].label));
          chip.appendChild(badge);
        } else {
          chip.appendChild(el("span", "pill " + (picked ? "pill-mint" : "pill-muted"), picked ? "Готов" : "Думает…"));
        }
        grid.appendChild(chip);
      });
      statusCard.appendChild(grid);
    }
    container.appendChild(statusCard);

    if (phase === "reveal") {
      const picks = this.rpsRevealedRoundId === roundId ? this.rpsRevealedPicks : {};
      const res = computeRpsWinners(picks);
      const banner = el("div", `rps-result-card ${res.status === "win" ? "win" : "draw"}`);
      banner.appendChild(createSvgIcon(res.status === "win" ? "trophy" : "hand", 30));
      if (res.status === "draw") {
        banner.appendChild(el("h3", "title-lg", "Ничья!"));
        banner.appendChild(el("p", "body-text", "Никто не проиграл — давайте ещё раз!"));
      } else if (res.status === "win") {
        const winners = res.winnerUids.map((id) => players[id] || picks[id]?.name || "Игрок").join(", ");
        banner.appendChild(el("h3", "title-lg", `Победа: ${winners}`));
        banner.appendChild(el("p", "body-text", `Выигрышный жест: ${RPS_META[res.winningChoice].label}`));
      } else {
        banner.appendChild(el("h3", "title-lg", "Открываем ходы…"));
      }
      container.appendChild(banner);

      const againBtn = el("button", "btn btn-primary btn-lg btn-full", "Сыграть ещё раунд");
      againBtn.type = "button";
      againBtn.addEventListener("click", () => this.startNewRpsRound());
      container.appendChild(againBtn);
    } else {
      const hint = el("p", "hint-text", "Твой выбор скрыт от других, пока все не нажмут или не откроете ходы.");
      container.appendChild(hint);

      const choicesRow = el("div", "rps-choices-row");
      ["rock", "scissors", "paper"].forEach((key) => {
        const active = myChoice === key;
        const btn = el("button", `rps-choice-card${active ? " active" : ""}`);
        btn.type = "button";
        btn.appendChild(createSvgIcon(RPS_META[key].icon, 34));
        btn.appendChild(el("span", "rps-choice-label", RPS_META[key].label));
        btn.addEventListener("click", () => this.submitRpsChoice(key));
        choicesRow.appendChild(btn);
      });
      container.appendChild(choicesRow);

      const readyCount = Object.keys(readyUids).length;
      if (readyCount >= 2) {
        const revBtn = el("button", "btn btn-mint btn-lg btn-full", `Показать ходы (${readyCount})`);
        revBtn.type = "button";
        revBtn.addEventListener("click", () => this.forceRevealRps());
        container.appendChild(revBtn);
      }
    }

    container.appendChild(this.renderScoreboard(rps.scores));
  }

  // =========================================================================
  // 4. ВЫБРАТЬ ОДНО ИЗ ДВУХ (WOULD YOU RATHER)
  // =========================================================================
  async nextWyrQuestion() {
    const cur = this.gameStates.wyr || {};
    const used = Array.isArray(cur.usedIndexes) ? cur.usedIndexes : [];
    const available = WYR_QUESTIONS.map((_, i) => i).filter((i) => !used.includes(i));
    const idx = available.length ? available[randomInt(available.length)] : randomInt(WYR_QUESTIONS.length);
    const q = WYR_QUESTIONS[idx];
    await this.setGameDoc("wyr", {
      q: q.q,
      a: q.a,
      b: q.b,
      votes: {},
      voterNames: {},
      usedIndexes: [...used.slice(-24), idx],
      authorName: null,
    }, false);
  }

  async submitCustomWyr(q, a, b) {
    const { name } = this.myInfo();
    const cur = this.gameStates.wyr || {};
    this.wyrCustomOpen = false;
    await this.setGameDoc("wyr", {
      q: q || "Что выберешь?",
      a,
      b,
      votes: {},
      voterNames: {},
      usedIndexes: Array.isArray(cur.usedIndexes) ? cur.usedIndexes.slice(-24) : [],
      authorName: name,
    }, false);
  }

  async voteWyr(choice) {
    const cur = this.gameStates.wyr;
    if (!cur?.a || !cur?.b) return;
    const { uid, name } = this.myInfo();
    this.sfx.tick();
    await this.updateGameDoc("wyr", {
      [`votes.${uid}`]: choice,
      [`voterNames.${uid}`]: name,
    });
  }

  renderWyr(container) {
    const wyr = this.gameStates.wyr || WYR_QUESTIONS[0];
    const votes = wyr.votes || {};
    const voterNames = wyr.voterNames || {};
    const { uid } = this.myInfo();
    const myVote = votes[uid] || null;

    const aVoters = Object.entries(votes).filter(([, v]) => v === "A").map(([id]) => voterNames[id] || "Участник");
    const bVoters = Object.entries(votes).filter(([, v]) => v === "B").map(([id]) => voterNames[id] || "Участник");
    const total = aVoters.length + bVoters.length;
    const pctA = total ? Math.round((aVoters.length / total) * 100) : 0;
    const pctB = total ? Math.round((bVoters.length / total) * 100) : 0;

    const headCard = el("div", "wyr-head");
    headCard.appendChild(
      el("span", "eyebrow eyebrow-rose", wyr.authorName ? `ВОПРОС ОТ: ${wyr.authorName}` : "ВЫБЕРИ ОДНО ИЗ ДВУХ")
    );
    headCard.appendChild(el("h3", "title-xl wyr-question", wyr.q || "Что выберешь?"));
    container.appendChild(headCard);

    const options = el("div", "wyr-options");
    const buildOption = (key, text, count, pct, voters, cls) => {
      const btn = el("button", `wyr-card ${cls}${myVote === key ? " selected" : ""}`);
      btn.type = "button";
      const fill = el("div", "wyr-bar-bg");
      fill.style.width = total ? `${pct}%` : "0%";
      btn.appendChild(fill);

      const inner = el("div", "wyr-inner");
      const top = el("div", "wyr-top-row");
      top.appendChild(el("span", "wyr-text", text));
      if (total > 0) {
        top.appendChild(el("span", "wyr-pct mono", `${pct}%`));
      }
      inner.appendChild(top);

      if (voters.length) {
        const chips = el("div", "chip-list");
        voters.forEach((n) => chips.appendChild(el("span", "pill pill-muted", n)));
        inner.appendChild(chips);
      } else if (myVote) {
        inner.appendChild(el("span", "hint-text", `${count} голосов`));
      }
      btn.appendChild(inner);
      btn.addEventListener("click", async () => {
        if (!this.gameStates.wyr?.a) {
          await this.setGameDoc("wyr", { q: wyr.q, a: wyr.a, b: wyr.b, votes: {}, voterNames: {} }, false);
        }
        this.voteWyr(key);
      });
      return btn;
    };

    options.appendChild(buildOption("A", wyr.a, aVoters.length, pctA, aVoters, "wyr-a"));
    options.appendChild(el("div", "wyr-or", "ИЛИ"));
    options.appendChild(buildOption("B", wyr.b, bVoters.length, pctB, bVoters, "wyr-b"));
    container.appendChild(options);

    const actions = el("div", "alias-action-row");
    const customBtn = el("button", "btn btn-outline btn-lg", "Свой вопрос");
    customBtn.type = "button";
    customBtn.addEventListener("click", () => {
      this.wyrCustomOpen = !this.wyrCustomOpen;
      this.render();
    });
    const nextBtn = el("button", "btn btn-primary btn-lg", "Следующий");
    nextBtn.type = "button";
    nextBtn.addEventListener("click", () => this.nextWyrQuestion());
    actions.appendChild(customBtn);
    actions.appendChild(nextBtn);
    container.appendChild(actions);

    if (this.wyrCustomOpen) {
      const form = el("form", "game-subcard");
      form.appendChild(el("strong", "", "Создай свою дилемму"));
      const inQ = document.createElement("input");
      inQ.type = "text";
      inQ.maxLength = 80;
      inQ.placeholder = "Вопрос (необязательно)";
      const inA = document.createElement("input");
      inA.type = "text";
      inA.maxLength = 60;
      inA.placeholder = "Вариант 1 (например: Съесть шоколад)";
      const inB = document.createElement("input");
      inB.type = "text";
      inB.maxLength = 60;
      inB.placeholder = "Вариант 2 (например: Съесть шашлык)";
      const send = el("button", "btn btn-mint btn-full", "Запустить вопрос");
      send.type = "submit";
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        const a = inA.value.trim().slice(0, 60);
        const b = inB.value.trim().slice(0, 60);
        if (!a || !b) {
          this.showToast("Заполни оба варианта");
          return;
        }
        this.submitCustomWyr(inQ.value.trim().slice(0, 80), a, b);
      });
      form.appendChild(inQ);
      form.appendChild(inA);
      form.appendChild(inB);
      form.appendChild(send);
      container.appendChild(form);
    }
  }

  // =========================================================================
  // 5. КОЛЕСО ФОРТУНЫ (SYNCHRONIZED SPIN)
  // =========================================================================
  getWheelItems() {
    const stored = this.gameStates.wheel?.items;
    if (Array.isArray(stored) && stored.length) return stored;
    return WHEEL_PRESETS[0].items;
  }

  async saveWheelItems(items) {
    const clean = items.map((s) => String(s || "").trim().slice(0, 40)).filter(Boolean).slice(0, 20);
    await this.setGameDoc("wheel", {
      items: clean,
      spinning: false,
      winnerText: null,
      winnerIndex: null,
    });
  }

  async spinWheel() {
    const items = this.getWheelItems();
    if (items.length < 2) {
      this.showToast("Добавь минимум 2 варианта на колесо");
      return;
    }
    if (this.wheelRaf) return;
    const { name } = this.myInfo();
    const winnerIndex = randomInt(items.length);
    const sliceAngle = (Math.PI * 2) / items.length;
    // Pointer is at top (-PI/2). Align center of winnerIndex slice under pointer.
    const desiredCenter = winnerIndex * sliceAngle + sliceAngle / 2;
    const baseTarget = (Math.PI * 3.5) - desiredCenter; // 3*PI/2 = -PI/2 mod 2PI
    const currentMod = ((this.wheelAngle % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
    const deltaToAlign = ((baseTarget - currentMod) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
    const jitter = (Math.random() - 0.5) * sliceAngle * 0.6;
    const fullSpins = (6 + randomInt(3)) * Math.PI * 2;
    const startAngle = this.wheelAngle;
    const targetAngle = startAngle + fullSpins + deltaToAlign + jitter;
    const spinId = `${Date.now()}_${randomInt(9999)}`;

    this.wheelLastSpinId = spinId;
    const spinState = {
      items,
      spinning: true,
      spinId,
      startedAtMs: Date.now(),
      durationMs: 4400,
      startAngle,
      targetAngle,
      winnerIndex,
      winnerText: items[winnerIndex],
      spinnerName: name,
    };

    try {
      await this.setGameDoc("wheel", spinState, false);
      this.animateWheelToState(spinState);
    } catch (_) {
      this.showToast("Не удалось крутануть колесо");
    }
  }

  stopWheelAnimation() {
    if (this.wheelRaf) {
      cancelAnimationFrame(this.wheelRaf);
      this.wheelRaf = null;
    }
  }

  animateWheelToState(wheel) {
    this.stopWheelAnimation();
    const items = Array.isArray(wheel.items) && wheel.items.length ? wheel.items : this.getWheelItems();
    const duration = wheel.durationMs || 4400;
    const startAngle = typeof wheel.startAngle === "number" ? wheel.startAngle : this.wheelAngle;
    const targetAngle = typeof wheel.targetAngle === "number" ? wheel.targetAngle : startAngle + Math.PI * 12;
    const startedLocal = performance.now();
    this.wheelLastTickIdx = -1;

    const frame = (now) => {
      const elapsed = now - startedLocal;
      const t = Math.min(1, elapsed / duration);
      // Cubic ease-out for crisp realistic deceleration
      const eased = 1 - Math.pow(1 - t, 3);
      this.wheelAngle = startAngle + (targetAngle - startAngle) * eased;
      this.drawWheelCanvas(items, this.wheelAngle);

      const sliceAngle = (Math.PI * 2) / Math.max(1, items.length);
      const norm = ((-this.wheelAngle - Math.PI / 2) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
      const idx = Math.floor(norm / sliceAngle) % Math.max(1, items.length);
      if (idx !== this.wheelLastTickIdx && t < 0.98) {
        this.wheelLastTickIdx = idx;
        this.sfx.tick();
      }

      if (t < 1) {
        this.wheelRaf = requestAnimationFrame(frame);
      } else {
        this.wheelRaf = null;
        this.sfx.success();
        if (wheel.spinnerName === this.myInfo().name && wheel.winnerText) {
          this.onSendSystemMessage?.(`🎡 Колесо фортуны (${wheel.spinnerName}): выпало «${wheel.winnerText}»!`);
        }
        if (wheel.spinning) {
          this.updateGameDoc("wheel", { spinning: false }).catch(() => {});
        }
        this.render();
      }
    };
    this.wheelRaf = requestAnimationFrame(frame);
  }

  drawWheelCanvas(items, angle) {
    const canvas = this.wheelCanvas;
    const ctx = this.wheelCtx;
    if (!canvas || !ctx) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const size = canvas.clientWidth || 260;
    if (canvas.width !== Math.round(size * dpr) || canvas.height !== Math.round(size * dpr)) {
      canvas.width = Math.round(size * dpr);
      canvas.height = Math.round(size * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size, size);

    const cx = size / 2;
    const cy = size / 2;
    const radius = size / 2 - 8;

    if (!items.length) {
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.fillStyle = "#1E171B";
      ctx.fill();
      return;
    }

    const slice = (Math.PI * 2) / items.length;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(angle);

    items.forEach((label, i) => {
      const start = i * slice;
      const end = start + slice;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.arc(0, 0, radius, start, end);
      ctx.closePath();
      ctx.fillStyle = WHEEL_COLORS[i % WHEEL_COLORS.length];
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = "#09090B";
      ctx.stroke();

      // Label text
      ctx.save();
      ctx.rotate(start + slice / 2);
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillStyle = "#09090B";
      const fontSize = items.length > 10 ? 11 : items.length > 6 ? 12 : 13;
      ctx.font = `700 ${fontSize}px Manrope, Inter, sans-serif`;
      const text = label.length > 16 ? `${label.slice(0, 15)}…` : label;
      ctx.fillText(text, radius - 14, 0);
      ctx.restore();
    });

    // Outer ring
    ctx.beginPath();
    ctx.arc(0, 0, radius, 0, Math.PI * 2);
    ctx.lineWidth = 4;
    ctx.strokeStyle = "#4A1E2B";
    ctx.stroke();

    // Center hub
    ctx.beginPath();
    ctx.arc(0, 0, 22, 0, Math.PI * 2);
    ctx.fillStyle = "#09090B";
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = "#FDA4AF";
    ctx.stroke();
    ctx.restore();
  }

  renderWheel(container) {
    const wheel = this.gameStates.wheel || {};
    const items = this.getWheelItems();

    // Canvas stage
    const stage = el("div", "wheel-stage");
    const pointer = el("div", "wheel-pointer");
    pointer.setAttribute("aria-hidden", "true");
    stage.appendChild(pointer);

    const canvas = document.createElement("canvas");
    canvas.className = "wheel-canvas";
    canvas.setAttribute("aria-label", "Колесо фортуны");
    stage.appendChild(canvas);
    container.appendChild(stage);

    this.wheelCanvas = canvas;
    this.wheelCtx = canvas.getContext("2d");
    requestAnimationFrame(() => this.drawWheelCanvas(items, this.wheelAngle));

    // Result banner
    if (wheel.winnerText && !wheel.spinning) {
      const resCard = el("div", "wheel-result-card");
      resCard.appendChild(el("span", "eyebrow eyebrow-mint", `ВЫПАЛО (${wheel.spinnerName || "Комната"})`));
      resCard.appendChild(el("strong", "wheel-result-text", wheel.winnerText));
      if (items.length > 2) {
        const remBtn = el("button", "btn btn-ghost btn-xs", "Убрать выпавший вариант");
        remBtn.type = "button";
        remBtn.addEventListener("click", () => {
          const filtered = items.filter((_, i) => i !== wheel.winnerIndex);
          this.saveWheelItems(filtered);
        });
        resCard.appendChild(remBtn);
      }
      container.appendChild(resCard);
    }

    const spinBtn = el("button", "btn btn-primary btn-lg btn-full", wheel.spinning ? "Крутится…" : "Крутить колесо!");
    spinBtn.type = "button";
    spinBtn.disabled = Boolean(wheel.spinning) || items.length < 2;
    spinBtn.addEventListener("click", () => this.spinWheel());
    container.appendChild(spinBtn);

    // Presets
    const presetsRow = el("div", "chip-list");
    WHEEL_PRESETS.forEach((p) => {
      const b = el("button", "chip-btn", p.label);
      b.type = "button";
      b.addEventListener("click", () => this.saveWheelItems(p.items));
      presetsRow.appendChild(b);
    });
    const membersBtn = el("button", "chip-btn", "Имена участников");
    membersBtn.type = "button";
    membersBtn.addEventListener("click", () => {
      const names = this.getParticipants().map((m) => m.displayName).filter(Boolean);
      if (names.length < 2) {
        this.showToast("Добавь ещё друзей в комнату");
        return;
      }
      this.saveWheelItems(names);
    });
    presetsRow.appendChild(membersBtn);
    container.appendChild(presetsRow);

    // Add item form
    const addForm = el("form", "inline-form");
    const input = document.createElement("input");
    input.type = "text";
    input.maxLength = 40;
    input.placeholder = "Добавить слово или челлендж…";
    const addBtn = el("button", "btn btn-outline btn-sm", "Добавить");
    addBtn.type = "submit";
    addForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const val = input.value.trim().slice(0, 40);
      if (!val) return;
      if (items.length >= 20) {
        this.showToast("Максимум 20 вариантов на колесе");
        return;
      }
      input.value = "";
      this.saveWheelItems([...items, val]);
    });
    addForm.appendChild(input);
    addForm.appendChild(addBtn);
    container.appendChild(addForm);

    // Editable chip list
    const listCard = el("div", "game-subcard");
    const listHead = el("div", "game-section-head");
    listHead.appendChild(el("span", "eyebrow eyebrow-primary", `ВАРИАНТЫ (${items.length}/20)`));
    if (items.length) {
      const clearBtn = el("button", "btn btn-ghost btn-xs", "Очистить");
      clearBtn.type = "button";
      clearBtn.addEventListener("click", () => this.saveWheelItems([]));
      listHead.appendChild(clearBtn);
    }
    listCard.appendChild(listHead);

    if (!items.length) {
      listCard.appendChild(el("p", "hint-text", "Добавь минимум 2 варианта выше или выбери готовый набор."));
    } else {
      const chips = el("div", "wheel-items-list");
      items.forEach((label, idx) => {
        const chip = el("span", "wheel-item-chip");
        const dot = el("span", "wheel-item-dot");
        dot.style.background = WHEEL_COLORS[idx % WHEEL_COLORS.length];
        chip.appendChild(dot);
        chip.appendChild(el("span", "", label));
        const rm = el("button", "wheel-item-rm", "×");
        rm.type = "button";
        rm.setAttribute("aria-label", `Удалить ${label}`);
        rm.addEventListener("click", () => {
          this.saveWheelItems(items.filter((_, i) => i !== idx));
        });
        chip.appendChild(rm);
        chips.appendChild(chip);
      });
      listCard.appendChild(chips);
    }
    container.appendChild(listCard);
  }
}
