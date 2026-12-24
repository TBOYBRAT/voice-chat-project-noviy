import { initializeApp } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js";
import {
  initializeAuth,
  indexedDBLocalPersistence,
  browserLocalPersistence,
  inMemoryPersistence,
  browserPopupRedirectResolver,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithCredential,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  signOut,
} from "https://www.gstatic.com/firebasejs/11.6.1/firebase-auth.js";
import {
  getFirestore,
  collection,
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  writeBatch,
  runTransaction,
  onSnapshot,
  query,
  where,
  orderBy,
  limitToLast,
  serverTimestamp,
  deleteField,
  Timestamp,
} from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";
import { WebRtcVoiceEngine } from "./webrtc.js";
import { VOICE_EFFECTS, getVoiceEffectMeta } from "./voice-effects.js";

const MAX_ROOM_PARTICIPANTS = 10;
const STALE_PARTICIPANT_THRESHOLD_MS = 90_000;
const HEARTBEAT_INTERVAL_MS = 25_000;
const ROOM_TTL_HOURS = 12;
const PROFILE_STORAGE_KEY = "voice_room_web_profile_v1";

const AVATAR_PALETTE = [
  "#4F9DA6",
  "#43B89C",
  "#5A8DEE",
  "#C47B9B",
  "#D9A441",
  "#7C83D8",
  "#54A8B8",
  "#8C7AE6",
];

// DOM helpers
const $ = (id) => document.getElementById(id);

const screens = {
  loading: $("screen-loading"),
  configError: $("screen-config-error"),
  auth: $("screen-auth"),
  home: $("screen-home"),
  room: $("screen-room"),
};

function showScreen(name) {
  Object.entries(screens).forEach(([key, el]) => {
    el.classList.toggle("hidden", key !== name);
  });
}

let toastTimer = null;
function showToast(text) {
  const el = $("toast");
  el.textContent = text;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 2600);
}

function setBanner(id, message) {
  const el = $(id);
  if (!message) {
    el.textContent = "";
    el.classList.add("hidden");
  } else {
    el.textContent = message;
    el.classList.remove("hidden");
  }
}

function normalizeRoomCode(raw) {
  return String(raw || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 16);
}

function isValidRoomCode(code) {
  return code.length >= 4 && code.length <= 16 && /^[A-Z0-9]+$/.test(code);
}

function generateRoomCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

function sanitizeNickname(raw) {
  return String(raw || "").trim().replace(/\s+/g, " ").slice(0, 24);
}

function hashSeed(seed) {
  let h = 0;
  for (let i = 0; i < seed.length; i++) {
    h = (Math.imul(31, h) + seed.charCodeAt(i)) | 0;
  }
  return Math.abs(h) % AVATAR_PALETTE.length;
}

function loadLocalProfile(uid, fallbackName) {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(PROFILE_STORAGE_KEY) || "{}");
  } catch (_) {
    saved = {};
  }
  return {
    nickname: sanitizeNickname(saved.nickname || fallbackName || ""),
    avatarBase64:
      typeof saved.avatarBase64 === "string" &&
      saved.avatarBase64.startsWith("data:image/") &&
      saved.avatarBase64.length <= 180_000
        ? saved.avatarBase64
        : null,
    avatarColorIndex:
      typeof saved.avatarColorIndex === "number"
        ? Math.max(0, Math.min(7, saved.avatarColorIndex))
        : hashSeed(uid || fallbackName || "vr"),
  };
}

function saveLocalProfile(profile) {
  try {
    localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(profile));
  } catch (_) {
    // ignore storage quota errors
  }
}

function buildAvatarElement(displayName, colorIndex, avatarBase64, sizeClass, speaking = false) {
  const div = document.createElement("div");
  div.className = `avatar ${sizeClass}${speaking ? " speaking" : ""}`;
  div.style.background = AVATAR_PALETTE[(colorIndex || 0) % AVATAR_PALETTE.length];

  if (avatarBase64 && avatarBase64.startsWith("data:image/") && avatarBase64.length <= 180_000) {
    const img = document.createElement("img");
    img.src = avatarBase64;
    img.alt = displayName || "Аватар";
    div.appendChild(img);
  } else {
    const initials = (displayName || "?")
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase() || "")
      .join("");
    div.textContent = initials || "?";
  }
  return div;
}

function localizeRtcState(raw) {
  switch (String(raw || "").toUpperCase()) {
    case "NEW": return "Подготовка";
    case "CHECKING": return "Поиск пути…";
    case "CONNECTING": return "Подключение…";
    case "CONNECTED": return "Подключено";
    case "COMPLETED": return "Стабильно";
    case "DISCONNECTED": return "Потеря связи";
    case "FAILED": return "Ошибка связи";
    case "CLOSED": return "Закрыто";
    case "STABLE": return "Стабильно";
    case "HAVE_LOCAL_OFFER":
    case "HAVE-LOCAL-OFFER": return "Ожидание ответа";
    case "HAVE_REMOTE_OFFER":
    case "HAVE-REMOTE-OFFER": return "Получен запрос";
    default: return raw || "—";
  }
}

function peerBadge(participant, isSelf) {
  if (participant.audioState === "mic_denied") return { label: "Без микрофона", dot: "dot-amber", cls: "" };
  if (participant.audioState === "muted" || participant.muted) return { label: "Микрофон выкл.", dot: "dot-muted", cls: "" };
  if (participant.audioState === "connected") return { label: isSelf ? "В эфире" : "Подключён", dot: "dot-mint", cls: "mint" };
  if (participant.audioState === "reconnecting") return { label: "Переподключение…", dot: "dot-amber", cls: "" };
  if (participant.audioState === "failed") return { label: "Нет связи", dot: "dot-rose", cls: "" };
  return { label: "Соединение…", dot: "dot-amber", cls: "" };
}

function makeMicSvg(muted) {
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("width", "19");
  svg.setAttribute("height", "19");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const addPath = (d) => {
    const p = document.createElementNS(svgNS, "path");
    p.setAttribute("d", d);
    svg.appendChild(p);
  };
  const addLine = (x1, y1, x2, y2) => {
    const l = document.createElementNS(svgNS, "line");
    l.setAttribute("x1", String(x1));
    l.setAttribute("y1", String(y1));
    l.setAttribute("x2", String(x2));
    l.setAttribute("y2", String(y2));
    svg.appendChild(l);
  };
  if (muted) {
    addLine(1, 1, 23, 23);
    addPath("M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6");
    addPath("M17 16.95A7 7 0 0 1 5 12v-2m14 0v2a7 7 0 0 1-.11 1.23");
    addLine(12, 19, 12, 23);
    addLine(8, 23, 16, 23);
  } else {
    addPath("M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z");
    addPath("M19 10v2a7 7 0 0 1-14 0v-2");
    addLine(12, 19, 12, 23);
    addLine(8, 23, 16, 23);
  }
  return svg;
}

function makeVolumeSvg() {
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const poly = document.createElementNS(svgNS, "polygon");
  poly.setAttribute("points", "11 5 6 9 2 9 2 15 6 15 11 19 11 5");
  svg.appendChild(poly);
  const p = document.createElementNS(svgNS, "path");
  p.setAttribute("d", "M15.54 8.46a5 5 0 0 1 0 7.07");
  svg.appendChild(p);
  return svg;
}

function formatMessageTime(createdAt) {
  try {
    const date = createdAt?.toDate ? createdAt.toDate() : new Date();
    return date.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  } catch (_) {
    return "";
  }
}

function mapFirestoreError(err) {
  const code = err?.code || "";
  if (code === "permission-denied" || String(err?.message || "").includes("PERMISSION_DENIED")) {
    return "Недостаточно прав или комната больше недоступна.";
  }
  if (code === "unavailable") {
    return "Нет связи с сервером. Проверьте подключение к интернету.";
  }
  return err?.message || "Произошла ошибка Firestore.";
}

// App State
const state = {
  app: null,
  auth: null,
  db: null,
  turnConfig: {},
  user: null,
  profile: loadLocalProfile("", ""),
  roomCode: null,
  room: null,
  participants: [],
  messages: [],
  unsubscribers: [],
  handledSignalIds: new Set(),
  heartbeatTimer: null,
  speakingTimer: null,
  speakingUids: new Set(),
  voiceEngine: null,
  signalingStatus: "idle",
  lastError: null,
  voiceEffect: "normal",
  voiceMonitor: false,
  isBusy: false,
  isLeaving: false,
  wakeLock: null,
  wasHidden: false,
  peerHealth: { total: 0, connected: 0, reconnecting: 0 },
  audioDevices: null,
  lastRecoveryAt: 0,
  pendingUrlRoomCode: normalizeRoomCode(new URLSearchParams(window.location.search).get("room") || ""),
};

function isSameOriginAuthDomain() {
  const authDomain = state.auth?.config?.authDomain || "";
  return Boolean(authDomain) && window.location.hostname.toLowerCase() === authDomain.toLowerCase();
}

function isIosDevice() {
  const ua = navigator.userAgent || "";
  return /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

function isLikelyInAppBrowser() {
  const ua = navigator.userAgent || "";
  return /WhatsApp|Telegram|Instagram|FBAN|FBAV|Line|MicroMessenger|Viber|TikTok|BytedanceWebview|\bwv\b/i.test(ua);
}

function getEffectIconSvg(iconKey) {
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("width", "18");
  svg.setAttribute("height", "18");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");

  const addPath = (d) => {
    const p = document.createElementNS(svgNS, "path");
    p.setAttribute("d", d);
    svg.appendChild(p);
  };
  const addCircle = (cx, cy, r) => {
    const c = document.createElementNS(svgNS, "circle");
    c.setAttribute("cx", String(cx));
    c.setAttribute("cy", String(cy));
    c.setAttribute("r", String(r));
    svg.appendChild(c);
  };

  switch (iconKey) {
    case "bass":
      addPath("M4 12v4M8 8v12M12 10v8M16 14v6M20 12v4");
      break;
    case "up":
      addPath("M12 19V5M6 11l6-6 6 6");
      break;
    case "bot":
      addPath("M5 9h14a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2z");
      addPath("M12 5v4M9 14h.01M15 14h.01M9 17h6");
      break;
    case "radio":
      addPath("M4.9 19.1C1 15.2 1 8.8 4.9 4.9M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5M19.1 4.9C23 8.8 23 15.1 19.1 19");
      addCircle(12, 12, 2);
      break;
    case "echo":
      addCircle(12, 12, 3);
      addCircle(12, 12, 7);
      addPath("M12 2a10 10 0 0 1 10 10");
      break;
    case "alien":
      addPath("M12 3c4.5 0 7 3.4 7 7.5 0 4.6-4.2 10.5-7 10.5S5 15.1 5 10.5C5 6.4 7.5 3 12 3z");
      addPath("M8.5 11.5c1 .5 2 .5 2.5 1.5M15.5 11.5c-1 .5-2 .5-2.5 1.5");
      break;
    default:
      addPath("M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z");
      addPath("M19 10v2a7 7 0 0 1-14 0v-2M12 19v3");
      break;
  }
  return svg;
}

// Register PWA service worker (force update check so mobile browsers pick up new releases promptly)
if ("serviceWorker" in navigator) {
  let swReloading = false;
  const hadController = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (hadController && !swReloading && !state.roomCode) {
      swReloading = true;
      window.location.reload();
    }
  });
  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("./sw.js", { updateViaCache: "none" })
      .then((reg) => reg.update().catch(() => {}))
      .catch(() => {});
  });
}

// Validate runtime config
function getConfig() {
  const cfg = window.VOICE_ROOM_CONFIG;
  if (!cfg || !cfg.firebase || !cfg.firebase.apiKey || !cfg.firebase.projectId || !cfg.databaseId) {
    return null;
  }
  if (String(cfg.firebase.apiKey).startsWith("YOUR_")) {
    return null;
  }
  return cfg;
}

// Boot
function init() {
  const cfg = getConfig();
  if (!cfg) {
    showScreen("configError");
    return;
  }

  state.turnConfig = cfg.turn || {};

  // Firebase automatically registers https://<projectId>.firebaseapp.com/__/auth/handler
  // in Google OAuth 2.0 (NOT .web.app). Redirect .web.app visitors to .firebaseapp.com so the
  // site stays BOTH 100% same-origin (fixes iOS Safari "missing initial state") AND uses the
  // valid pre-registered OAuth redirect URI (fixes Google "400: redirect_uri_mismatch").
  const currentHost = window.location.hostname.toLowerCase();
  const projectId = String(cfg.firebase.projectId || "").toLowerCase();
  const defaultAuthDomain = String(cfg.firebase.authDomain || `${projectId}.firebaseapp.com`).toLowerCase();
  if (projectId && currentHost === `${projectId}.web.app` && defaultAuthDomain === `${projectId}.firebaseapp.com`) {
    const targetUrl = new URL(window.location.href);
    targetUrl.hostname = defaultAuthDomain;
    window.location.replace(targetUrl.toString());
    return;
  }

  state.app = initializeApp(cfg.firebase);
  state.auth = initializeAuth(state.app, {
    persistence: [browserLocalPersistence, indexedDBLocalPersistence, inMemoryPersistence],
    popupRedirectResolver: browserPopupRedirectResolver,
  });
  state.db = getFirestore(state.app, cfg.databaseId);

  // Show Safari guidance only on cross-origin hosts / in-app browsers
  const sameOriginNow = isSameOriginAuthDomain();
  const inApp = isLikelyInAppBrowser();
  $("in-app-browser-banner").classList.toggle("hidden", !inApp);
  $("btn-copy-site-link").classList.toggle("hidden", !(inApp || (!sameOriginNow && isIosDevice())));

  renderVoiceEffectsGrid();
  wireEvents();

  // Optional direct Google Identity Services flow (bypasses firebaseapp.com/__/auth/handler completely)
  if (cfg.googleClientId && !sameOriginNow) {
    setupDirectGoogleSignIn(cfg.googleClientId);
  }

  // Only read redirect results when the site and Firebase Auth share the same origin.
  // Cross-origin redirect on GitHub Pages triggers "missing initial state" on iOS Safari.
  if (sameOriginNow) {
    getRedirectResult(state.auth).catch((err) => {
      if (err?.code && err.code !== "auth/no-current-user") {
        setBanner("auth-error", err.message || "Не удалось завершить вход через Google.");
      }
    });
  }

  onAuthStateChanged(state.auth, (user) => {
    state.user = user;
    if (!user) {
      cleanupRoomLocalOnly();
      showScreen("auth");
      return;
    }

    state.profile = loadLocalProfile(user.uid, user.displayName);
    renderProfileUI();

    if (state.pendingUrlRoomCode && !$("input-room-code").value) {
      $("input-room-code").value = state.pendingUrlRoomCode;
    }
    if (!state.roomCode) {
      showScreen("home");
    }
  });
}

function setupDirectGoogleSignIn(googleClientId) {
  const existing = document.getElementById("gsi-client-script");
  if (existing) return;
  const script = document.createElement("script");
  script.id = "gsi-client-script";
  script.src = "https://accounts.google.com/gsi/client";
  script.async = true;
  script.defer = true;
  script.onload = () => {
    if (!window.google?.accounts?.id) return;
    window.google.accounts.id.initialize({
      client_id: googleClientId,
      callback: async (response) => {
        if (!response?.credential) return;
        setBanner("auth-error", "");
        try {
          const cred = GoogleAuthProvider.credential(response.credential);
          await signInWithCredential(state.auth, cred);
        } catch (err) {
          setBanner("auth-error", err?.message || "Не удалось войти через Google.");
        }
      },
      ux_mode: "popup",
      auto_select: false,
    });
    const host = document.getElementById("gsi-button-slot");
    if (host) {
      host.classList.remove("hidden");
      host.replaceChildren();
      window.google.accounts.id.renderButton(host, {
        theme: "filled_blue",
        size: "large",
        shape: "pill",
        text: "signin_with",
        locale: "ru",
        width: 300,
      });
      $("btn-google-signin").classList.add("hidden");
    }
  };
  document.head.appendChild(script);
}

function renderProfileUI() {
  $("input-nickname").value = state.profile.nickname;
  const preview = $("profile-avatar-preview");
  preview.replaceWith(
    Object.assign(
      buildAvatarElement(
        state.profile.nickname || "?",
        state.profile.avatarColorIndex,
        state.profile.avatarBase64,
        "avatar-lg"
      ),
      { id: "profile-avatar-preview" }
    )
  );
  $("avatar-btn-label").textContent = state.profile.avatarBase64 ? "Изменить фото" : "Выбрать аватар";
  $("btn-remove-avatar").classList.toggle("hidden", !state.profile.avatarBase64);
}

async function handleAvatarFile(file) {
  if (!file) return;
  try {
    const img = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("Не удалось прочитать изображение."));
        el.src = reader.result;
      };
      reader.onerror = () => reject(new Error("Не удалось открыть файл."));
      reader.readAsDataURL(file);
    });

    const side = Math.min(img.width, img.height);
    const sx = (img.width - side) / 2;
    const sy = (img.height - side) / 2;
    const canvas = document.createElement("canvas");
    canvas.width = 128;
    canvas.height = 128;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, sx, sy, side, side, 0, 0, 128, 128);

    let quality = 0.78;
    let dataUrl = canvas.toDataURL("image/jpeg", quality);
    while (dataUrl.length > 80_000 && quality > 0.4) {
      quality -= 0.1;
      dataUrl = canvas.toDataURL("image/jpeg", quality);
    }
    state.profile.avatarBase64 = dataUrl;
    saveLocalProfile(state.profile);
    renderProfileUI();
    showToast("Аватар сохранён");
  } catch (err) {
    setBanner("home-error", err.message || "Не удалось обработать изображение.");
  }
}

async function handleSignIn() {
  setBanner("auth-error", "");
  const btn = $("btn-google-signin");
  const label = $("auth-btn-label");
  btn.disabled = true;
  label.textContent = "Вход…";

  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });

  const sameOrigin = isSameOriginAuthDomain();

  try {
    await signInWithPopup(state.auth, provider);
  } catch (err) {
    const code = err?.code || "";
    const msg = String(err?.message || "");
    if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request") {
      // User dismissed popup — no error banner needed
    } else if (
      (code === "auth/popup-blocked" || code === "auth/operation-not-supported-in-this-environment") &&
      sameOrigin
    ) {
      await signInWithRedirect(state.auth, provider).catch((redirErr) => {
        setBanner("auth-error", redirErr.message || "Не удалось открыть вход через Google.");
      });
    } else if (
      code === "auth/popup-blocked" ||
      code === "auth/operation-not-supported-in-this-environment" ||
      code === "auth/web-storage-unsupported" ||
      code === "auth/internal-error" ||
      msg.toLowerCase().includes("initial state")
    ) {
      $("btn-copy-site-link").classList.remove("hidden");
      setBanner(
        "auth-error",
        "Встроенный браузер или Safari заблокировал окно входа Google. Нажмите «Скопировать ссылку для Safari», откройте Safari вручную, вставьте ссылку и войдите там (не внутри WhatsApp)."
      );
    } else if (code === "auth/unauthorized-domain") {
      setBanner(
        "auth-error",
        "Этот домен ещё не добавлен в Firebase Console → Authentication → Settings → Authorized domains."
      );
    } else {
      $("btn-copy-site-link").classList.remove("hidden");
      setBanner("auth-error", err?.message || "Ошибка входа через Google.");
    }
  } finally {
    btn.disabled = false;
    label.textContent = "Войти через Google";
  }
}

async function handleSignOut() {
  if (state.roomCode) {
    await leaveRoomCleanly();
  }
  await signOut(state.auth);
}

// Firestore Room Operations (matching RoomRepository.kt 1:1)
async function createRoom() {
  if (state.isBusy || !state.user) return;
  const nickname = sanitizeNickname($("input-nickname").value);
  if (!nickname) {
    setBanner("home-error", "Введите никнейм (от 1 до 24 символов).");
    return;
  }
  state.profile.nickname = nickname;
  saveLocalProfile(state.profile);
  setBanner("home-error", "");
  setBusy(true);

  const engine = prepareVoiceEngine(state.user.uid);
  const micGranted = await engine.start(true);

  try {
    const uid = state.user.uid;
    let roomCode = generateRoomCode();
    for (let i = 0; i < 6; i++) {
      const snap = await getDoc(doc(state.db, "rooms", roomCode));
      if (!snap.exists()) break;
      roomCode = generateRoomCode();
    }

    const roomRef = doc(state.db, "rooms", roomCode);
    const partRef = doc(state.db, "rooms", roomCode, "participants", uid);
    const expiresAt = Timestamp.fromMillis(Date.now() + ROOM_TTL_HOURS * 3_600_000);
    const initialAudioState = micGranted ? "connected" : "mic_denied";

    const roomPayload = {
      roomCode,
      hostUid: uid,
      status: "active",
      participantCount: 1,
      maxParticipants: MAX_ROOM_PARTICIPANTS,
      memberUids: [uid],
      memberHeartbeats: { [uid]: serverTimestamp() },
      expiresAt,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    const participantPayload = {
      userId: uid,
      displayName: nickname,
      avatarColorIndex: state.profile.avatarColorIndex,
      host: true,
      muted: !micGranted,
      audioState: initialAudioState,
      joinedAt: serverTimestamp(),
      lastSeenAt: serverTimestamp(),
    };
    if (state.profile.avatarBase64 && state.profile.avatarBase64.length <= 180_000) {
      participantPayload.avatarBase64 = state.profile.avatarBase64;
    }

    const batch = writeBatch(state.db);
    batch.set(roomRef, roomPayload);
    batch.set(partRef, participantPayload);
    await batch.commit();

    sendSystemMessage(roomCode, uid, nickname, `Комната ${roomCode} создана. Поделитесь кодом или ссылкой с друзьями.`);
    enterRoomScreen(roomCode, engine);
  } catch (err) {
    engine.shutdown();
    setBanner("home-error", mapFirestoreError(err));
  } finally {
    setBusy(false);
  }
}

async function joinRoom() {
  if (state.isBusy || !state.user) return;
  const nickname = sanitizeNickname($("input-nickname").value);
  if (!nickname) {
    setBanner("home-error", "Введите никнейм (от 1 до 24 символов).");
    return;
  }
  const roomCode = normalizeRoomCode($("input-room-code").value);
  if (!isValidRoomCode(roomCode)) {
    setBanner("home-error", "Код комнаты должен содержать 4–16 латинских букв или цифр.");
    return;
  }
  state.profile.nickname = nickname;
  saveLocalProfile(state.profile);
  setBanner("home-error", "");
  setBusy(true);

  const engine = prepareVoiceEngine(state.user.uid, roomCode);
  const micGranted = await engine.start(true);

  try {
    const uid = state.user.uid;
    const roomRef = doc(state.db, "rooms", roomCode);
    const snap = await getDoc(roomRef);
    if (!snap.exists()) {
      throw new Error(`Комната ${roomCode} не найдена.`);
    }
    const data = snap.data();
    if (data.status !== "active") {
      throw new Error(`Комната ${roomCode} уже закрыта.`);
    }
    const expiresMs = data.expiresAt?.toMillis?.() || 0;
    if (expiresMs <= Date.now()) {
      throw new Error(`Срок действия комнаты ${roomCode} истёк.`);
    }

    // Evict a single stale participant (>90s inactive) when room is full
    const membersNow = Array.isArray(data.memberUids) ? data.memberUids : [];
    if (membersNow.length >= MAX_ROOM_PARTICIPANTS && !membersNow.includes(uid)) {
      const heartbeats = data.memberHeartbeats || {};
      const staleUid = membersNow.find((mUid) => {
        if (mUid === uid) return false;
        const ts = heartbeats[mUid]?.toMillis?.() || 0;
        return Date.now() - ts > STALE_PARTICIPANT_THRESHOLD_MS;
      });
      if (staleUid) {
        await evictStaleParticipant(roomCode, staleUid);
      }
    }

    const partRef = doc(state.db, "rooms", roomCode, "participants", uid);
    const initialAudioState = micGranted ? "connected" : "mic_denied";

    // Mirror RoomRepository.kt: ALL reads BEFORE ALL writes!
    await runTransaction(state.db, async (tx) => {
      const freshSnap = await tx.get(roomRef);
      if (!freshSnap.exists()) throw new Error(`Комната ${roomCode} не найдена.`);
      const fresh = freshSnap.data();
      if (fresh.status !== "active") throw new Error(`Комната ${roomCode} уже закрыта.`);
      if ((fresh.expiresAt?.toMillis?.() || 0) <= Date.now()) {
        throw new Error(`Срок действия комнаты ${roomCode} истёк.`);
      }

      const members = Array.isArray(fresh.memberUids) ? fresh.memberUids : [];
      const alreadyMember = members.includes(uid);
      if (!alreadyMember && members.length >= MAX_ROOM_PARTICIPANTS) {
        throw new Error(`В комнате уже ${MAX_ROOM_PARTICIPANTS} из ${MAX_ROOM_PARTICIPANTS} участников.`);
      }

      const existingPartSnap = await tx.get(partRef);

      const roomUpdate = {
        [`memberHeartbeats.${uid}`]: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (!alreadyMember) {
        const updatedMembers = [...members, uid];
        roomUpdate.memberUids = updatedMembers;
        roomUpdate.participantCount = updatedMembers.length;
      }
      tx.update(roomRef, roomUpdate);

      if (existingPartSnap.exists()) {
        const partUpdate = {
          displayName: nickname,
          avatarColorIndex: state.profile.avatarColorIndex,
          muted: !micGranted,
          audioState: initialAudioState,
          lastSeenAt: serverTimestamp(),
        };
        if (state.profile.avatarBase64 && state.profile.avatarBase64.length <= 180_000) {
          partUpdate.avatarBase64 = state.profile.avatarBase64;
        }
        tx.update(partRef, partUpdate);
      } else {
        const participantPayload = {
          userId: uid,
          displayName: nickname,
          avatarColorIndex: state.profile.avatarColorIndex,
          host: fresh.hostUid === uid,
          muted: !micGranted,
          audioState: initialAudioState,
          joinedAt: serverTimestamp(),
          lastSeenAt: serverTimestamp(),
        };
        if (state.profile.avatarBase64 && state.profile.avatarBase64.length <= 180_000) {
          participantPayload.avatarBase64 = state.profile.avatarBase64;
        }
        tx.set(partRef, participantPayload);
      }
    });

    sendSystemMessage(roomCode, uid, nickname, `${nickname} присоединился к комнате.`);
    enterRoomScreen(roomCode, engine);
  } catch (err) {
    engine.shutdown();
    setBanner("home-error", mapFirestoreError(err));
  } finally {
    setBusy(false);
  }
}

async function evictStaleParticipant(roomCode, staleUid) {
  try {
    const roomRef = doc(state.db, "rooms", roomCode);
    const partRef = doc(state.db, "rooms", roomCode, "participants", staleUid);
    await runTransaction(state.db, async (tx) => {
      const snap = await tx.get(roomRef);
      if (!snap.exists()) return;
      const members = Array.isArray(snap.data().memberUids) ? snap.data().memberUids : [];
      if (!members.includes(staleUid)) return;
      const updated = members.filter((u) => u !== staleUid);
      tx.update(roomRef, {
        memberUids: updated,
        participantCount: updated.length,
        [`memberHeartbeats.${staleUid}`]: deleteField(),
        lastEvictedUid: staleUid,
        updatedAt: serverTimestamp(),
      });
      tx.delete(partRef);
    });
  } catch (_) {
    // best effort
  }
}

function prepareVoiceEngine(uid, roomCode = "") {
  if (state.voiceEngine) {
    state.voiceEngine.shutdown();
  }
  return new WebRtcVoiceEngine({
    myUid: uid,
    roomCode,
    turnConfig: state.turnConfig,
    audioContainer: $("remote-audio-container"),
    onSendSignal: (toUid, kind, payload) => {
      if (!state.roomCode || !state.user) return;
      sendSignal(state.roomCode, toUid, kind, payload);
    },
    onAutoplayBlocked: (blocked) => {
      $("room-audio-unlock-banner").classList.toggle("hidden", !blocked);
    },
    onDevicesChanged: (info) => {
      state.audioDevices = info;
      updateAudioSettingsButtonUI();
      if (!$("modal-audio-settings")?.classList.contains("hidden")) {
        renderAudioDevicesUI();
      }
    },
    onPeerHealthChange: (health) => {
      state.peerHealth = health || { total: 0, connected: 0, reconnecting: 0 };
      updateAudioHealthUI();
      updateAudioSettingsButtonUI();
      updateRoomStatusUI();
    },
    onNotice: (msg) => {
      if (msg) showToast(msg);
    },
  });
}

function enterRoomScreen(roomCode, engine) {
  state.roomCode = roomCode;
  state.voiceEngine = engine;
  engine.roomCode = roomCode;
  engine.setupMediaSession?.();
  state.handledSignalIds.clear();
  state.participants = [];
  state.messages = [];
  state.isLeaving = false;
  state.signalingStatus = "connecting";
  state.lastError = null;
  state.voiceEffect = "normal";
  state.voiceMonitor = false;
  state.peerHealth = engine.getPeerHealthSummary?.() || { total: 0, connected: 0, reconnecting: 0 };
  state.audioDevices = null;
  $("toggle-voice-monitor").checked = false;

  $("room-title").textContent = `Комната ${roomCode}`;
  setBanner("room-error-banner", "");
  $("room-mic-banner").classList.toggle("hidden", engine.hasMicPermission);
  $("room-audio-unlock-banner").classList.add("hidden");
  updateMicControlsUI();
  updateVoiceEffectUI();
  updateAudioHealthUI();
  updateAudioSettingsButtonUI();
  setActiveTab("participants");

  // Update URL query param for easy copying/refreshing
  const url = new URL(window.location.href);
  url.searchParams.set("room", roomCode);
  window.history.replaceState({}, "", url.toString());

  showScreen("room");
  startRoomListeners(roomCode);
  startHeartbeatAndSpeakingLoops(roomCode);
  // Automatically keep the screen awake while inside a room
  requestWakeLock();
  engine.listAudioDevices?.().then((info) => {
    if (state.voiceEngine !== engine) return;
    state.audioDevices = info;
    updateAudioSettingsButtonUI();
  });
}

function startRoomListeners(roomCode) {
  const uid = state.user.uid;
  const roomRef = doc(state.db, "rooms", roomCode);

  state.unsubscribers.push(
    onSnapshot(
      roomRef,
      (snap) => {
        if (!snap.exists()) {
          showClosedModal("Комната была удалена.");
          return;
        }
        const room = snap.data();
        state.room = room;
        if (room.status !== "active") {
          showClosedModal("Комната была закрыта.");
          return;
        }
        state.signalingStatus = "connected";
        state.lastError = null;
        setBanner("room-error-banner", "");
        updateRoomStatusUI();
      },
      (err) => {
        state.signalingStatus = "error";
        state.lastError = mapFirestoreError(err);
        setBanner("room-error-banner", state.lastError);
        updateRoomStatusUI();
      }
    )
  );

  state.unsubscribers.push(
    onSnapshot(
      collection(state.db, "rooms", roomCode, "participants"),
      (snap) => {
        const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
        list.sort((a, b) => {
          if (Boolean(a.host) !== Boolean(b.host)) return a.host ? -1 : 1;
          return (a.joinedAt?.toMillis?.() || 0) - (b.joinedAt?.toMillis?.() || 0);
        });
        state.participants = list;
        const peerUids = list.map((p) => p.userId).filter((u) => u && u !== uid);
        state.voiceEngine?.syncPeers(peerUids);
        $("room-count-pill").textContent = `${list.length}/${MAX_ROOM_PARTICIPANTS}`;
        const tabLabel = $("tab-participants-label");
        if (tabLabel) tabLabel.textContent = `Участники (${Math.max(1, list.length)})`;
        renderParticipants();
      },
      (err) => {
        console.warn("Participants listener error:", err);
      }
    )
  );

  state.unsubscribers.push(
    onSnapshot(
      query(
        collection(state.db, "rooms", roomCode, "messages"),
        orderBy("createdAt", "asc"),
        limitToLast(200)
      ),
      (snap) => {
        state.messages = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
        renderMessages();
      },
      (err) => {
        console.warn("Messages listener error:", err);
      }
    )
  );

  state.unsubscribers.push(
    onSnapshot(
      query(
        collection(state.db, "rooms", roomCode, "signals"),
        where("toUid", "==", uid)
      ),
      (snap) => {
        snap.docs.forEach((docSnap) => {
          if (state.handledSignalIds.has(docSnap.id)) return;
          state.handledSignalIds.add(docSnap.id);
          const signal = docSnap.data();
          state.voiceEngine?.handleIncomingSignal(signal);
          deleteDoc(docSnap.ref).catch(() => {});
        });
      },
      (err) => {
        console.warn("Signals listener error:", err);
        state.signalingStatus = "error";
        updateRoomStatusUI();
      }
    )
  );
}

function sendHeartbeatNow(roomCode = state.roomCode) {
  if (!state.user || !roomCode || state.roomCode !== roomCode) return;
  const uid = state.user.uid;
  const batch = writeBatch(state.db);
  batch.update(doc(state.db, "rooms", roomCode), {
    [`memberHeartbeats.${uid}`]: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  batch.update(doc(state.db, "rooms", roomCode, "participants", uid), {
    lastSeenAt: serverTimestamp(),
  });
  batch.commit().catch(() => {});
}

function startHeartbeatAndSpeakingLoops(roomCode) {
  clearInterval(state.heartbeatTimer);
  state.heartbeatTimer = setInterval(() => {
    sendHeartbeatNow(roomCode);
  }, HEARTBEAT_INTERVAL_MS);

  clearInterval(state.speakingTimer);
  state.speakingTimer = setInterval(() => {
    if (!state.voiceEngine) return;
    const map = state.voiceEngine.pollSpeakingLevels();
    const next = new Set();
    for (const [uid, isSpk] of map.entries()) {
      if (isSpk) next.add(uid);
    }
    state.speakingUids = next;
    // Toggle speaking rings in-place without rebuilding range sliders
    document.querySelectorAll("[data-participant-card]").forEach((card) => {
      const uid = card.dataset.participantCard;
      const speaking = next.has(uid);
      card.classList.toggle("speaking", speaking);
      const av = card.querySelector(".avatar");
      if (av) av.classList.toggle("speaking", speaking);
    });
    const audioModal = $("modal-audio-settings");
    if (audioModal && !audioModal.classList.contains("hidden")) {
      const fill = $("mic-meter-fill");
      if (fill) {
        const pct = Math.min(100, Math.round((state.voiceEngine.localRms || 0) * 600));
        fill.style.width = `${pct}%`;
      }
      const dbg = $("audio-debug-line");
      if (dbg && state.voiceEngine.getCompactDebugText) {
        dbg.textContent = state.voiceEngine.getCompactDebugText();
      }
    }
  }, 220);
}

function sendSignal(roomCode, toUid, kind, extra = {}) {
  const uid = state.user?.uid;
  if (!uid || !toUid || toUid === uid) return;
  const payload = {
    fromUid: uid,
    toUid,
    kind,
    createdAt: serverTimestamp(),
  };
  if (typeof extra.sdp === "string" && extra.sdp.length <= 20_000) payload.sdp = extra.sdp;
  if (typeof extra.candidate === "string" && extra.candidate.length <= 2_048) payload.candidate = extra.candidate;
  if (typeof extra.sdpMid === "string" && extra.sdpMid.length <= 64) payload.sdpMid = extra.sdpMid;
  if (typeof extra.sdpMLineIndex === "number" && extra.sdpMLineIndex >= 0 && extra.sdpMLineIndex <= 32) {
    payload.sdpMLineIndex = Math.trunc(extra.sdpMLineIndex);
  }
  setDoc(doc(collection(state.db, "rooms", roomCode, "signals")), payload).catch((err) => {
    if (state.voiceEngine) {
      state.voiceEngine.lastError = `tx:${kind}:${err?.code || err?.message || "err"}`;
    }
  });
}

function sendSystemMessage(roomCode, uid, senderName, text) {
  setDoc(doc(collection(state.db, "rooms", roomCode, "messages")), {
    senderId: uid,
    senderName: sanitizeNickname(senderName) || "Система",
    text: String(text || "").slice(0, 500),
    kind: "system",
    createdAt: serverTimestamp(),
  }).catch(() => {});
}

async function sendChatMessage(event) {
  event.preventDefault();
  if (!state.roomCode || !state.user) return;
  const input = $("input-chat");
  const text = input.value.trim().slice(0, 500);
  if (!text) return;
  const btn = $("btn-send-chat");
  btn.disabled = true;
  try {
    await setDoc(doc(collection(state.db, "rooms", state.roomCode, "messages")), {
      senderId: state.user.uid,
      senderName: state.profile.nickname || "Участник",
      text,
      kind: "chat",
      createdAt: serverTimestamp(),
    });
    input.value = "";
  } catch (err) {
    setBanner("room-error-banner", "Не удалось отправить сообщение.");
  } finally {
    btn.disabled = false;
  }
}

async function updateAudioStateInFirestore() {
  if (!state.roomCode || !state.user || !state.voiceEngine) return;
  const muted = state.voiceEngine.isMuted;
  const audioState = !state.voiceEngine.hasMicPermission
    ? "mic_denied"
    : muted
      ? "muted"
      : "connected";
  try {
    await updateDoc(doc(state.db, "rooms", state.roomCode, "participants", state.user.uid), {
      muted,
      audioState,
      lastSeenAt: serverTimestamp(),
    });
  } catch (_) {
    // ignore transient update errors
  }
}

function updateMicControlsUI() {
  const engine = state.voiceEngine;
  const muted = !engine || engine.isMuted;
  const micBtn = $("btn-toggle-mic");
  micBtn.classList.toggle("muted", muted);
  $("icon-mic-on").classList.toggle("hidden", muted);
  $("icon-mic-off").classList.toggle("hidden", !muted);
  $("label-mic-btn").textContent = !engine?.hasMicPermission
    ? "Нет микр."
    : muted
      ? "Включить"
      : "Выключить";
  updateRoomStatusUI();
}

function updateRoomStatusUI() {
  const engine = state.voiceEngine;
  let text = "Подключение аудио…";
  let dotCls = "dot-amber";
  let pillMint = false;

  if (state.signalingStatus === "error") {
    text = "Потеря связи с сервером";
    dotCls = "dot-rose";
  } else if (state.peerHealth.iceBlocked) {
    text = engine?.isTurnConfigured
      ? "Сеть блокирует звук · проверьте Wi-Fi/VPN"
      : "Wi-Fi/VPN блокируют звук · попробуйте 4G";
    dotCls = "dot-amber";
  } else if (state.peerHealth.reconnecting > 0) {
    text = "Переподключение аудио…";
    dotCls = "dot-amber";
  } else if (!engine?.hasMicPermission) {
    text = "Без микрофона (режим слушателя)";
    dotCls = "dot-amber";
  } else if (state.signalingStatus !== "connected") {
    text = "Подключение аудио…";
    dotCls = "dot-amber";
  } else if (engine.isMuted) {
    text = "Подключено · Микрофон выключен";
    dotCls = "dot-muted";
  } else {
    text = "Подключено · Микрофон активен";
    dotCls = "dot-mint";
    pillMint = true;
  }

  $("room-status-text").textContent = text;
  const dot = $("room-status-dot");
  if (dot) dot.className = `status-dot ${dotCls}`;
  const pill = $("room-status-pill");
  if (pill) pill.classList.toggle("mint", pillMint);
}

// --- WAKE LOCK (AUTOMATICALLY KEEP SCREEN ON IN ROOM) ---
function isWakeLockSupported() {
  return Boolean(navigator.wakeLock && typeof navigator.wakeLock.request === "function");
}

async function requestWakeLock() {
  if (!state.roomCode || !isWakeLockSupported()) return false;
  if (document.visibilityState !== "visible") return false;
  if (state.wakeLock && !state.wakeLock.released) return true;
  try {
    const sentinel = await navigator.wakeLock.request("screen");
    state.wakeLock = sentinel;
    sentinel.addEventListener("release", () => {
      if (state.wakeLock === sentinel) {
        state.wakeLock = null;
        updateAudioHealthUI();
      }
    });
    updateAudioHealthUI();
    return true;
  } catch (_) {
    state.wakeLock = null;
    updateAudioHealthUI();
    return false;
  }
}

async function releaseWakeLock() {
  const sentinel = state.wakeLock;
  state.wakeLock = null;
  if (sentinel) {
    try {
      await sentinel.release();
    } catch (_) {
      // ignore release errors
    }
  }
}

// --- AUDIO DEVICES, HEADPHONES & MINIMAL STATUS UI ---
function updateAudioHealthUI() {
  const el = $("audio-health-text");
  const dot = $("audio-health-dot");
  if (!el) return;
  const h = state.peerHealth || { total: 0, connected: 0, reconnecting: 0 };
  const awake = Boolean(state.wakeLock && !state.wakeLock.released);
  let text = "Авто";
  let dotCls = "dot-mint";

  if (!state.roomCode) {
    text = "Авто";
    dotCls = "dot-muted";
  } else if (h.iceBlocked) {
    text = `Блокировка сети/VPN ${h.connected}/${h.total}`;
    dotCls = "dot-amber";
  } else if (h.reconnecting > 0) {
    text = `Переподключение ${h.connected}/${h.total}`;
    dotCls = "dot-amber";
  } else if (h.total > 0 && h.connected < h.total) {
    text = `Связь ${h.connected}/${h.total}`;
    dotCls = "dot-amber";
  } else if (h.total > 0) {
    text = awake ? `Связь ${h.connected}/${h.total} · экран активен` : `Связь ${h.connected}/${h.total}`;
    dotCls = "dot-mint";
  } else {
    text = awake ? "Готово · экран активен" : "Авто";
    dotCls = "dot-mint";
  }

  el.textContent = text;
  if (dot) dot.className = `status-dot ${dotCls}`;
}

function updateAudioSettingsButtonUI() {
  const btn = $("btn-audio-settings");
  const dot = $("audio-headset-dot");
  if (!btn || !dot) return;
  const reconnecting = (state.peerHealth?.reconnecting || 0) > 0;
  const hasHeadset = Boolean(state.audioDevices?.hasHeadsetConnected);
  btn.classList.toggle("active", hasHeadset && !reconnecting);
  btn.classList.toggle("warn", reconnecting);
  dot.classList.toggle("hidden", !hasHeadset && !reconnecting);
}

function makeDeviceIconSvg(isHeadset, isOutput) {
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("width", "17");
  svg.setAttribute("height", "17");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.style.flexShrink = "0";
  if (isHeadset) {
    const p1 = document.createElementNS(svgNS, "path");
    p1.setAttribute("d", "M3 18v-6a9 9 0 0 1 18 0v6");
    svg.appendChild(p1);
    const p2 = document.createElementNS(svgNS, "path");
    p2.setAttribute("d", "M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z");
    svg.appendChild(p2);
  } else if (isOutput) {
    const poly = document.createElementNS(svgNS, "polygon");
    poly.setAttribute("points", "11 5 6 9 2 9 2 15 6 15 11 19 11 5");
    svg.appendChild(poly);
    const p = document.createElementNS(svgNS, "path");
    p.setAttribute("d", "M15.54 8.46a5 5 0 0 1 0 7.07");
    svg.appendChild(p);
  } else {
    const p1 = document.createElementNS(svgNS, "path");
    p1.setAttribute("d", "M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z");
    svg.appendChild(p1);
    const p2 = document.createElementNS(svgNS, "path");
    p2.setAttribute("d", "M19 10v2a7 7 0 0 1-14 0v-2");
    svg.appendChild(p2);
    const l1 = document.createElementNS(svgNS, "line");
    l1.setAttribute("x1", "12");
    l1.setAttribute("y1", "19");
    l1.setAttribute("x2", "12");
    l1.setAttribute("y2", "23");
    svg.appendChild(l1);
  }
  return svg;
}

function makeCheckSvg() {
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("width", "11");
  svg.setAttribute("height", "11");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "3.4");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const poly = document.createElementNS(svgNS, "polyline");
  poly.setAttribute("points", "20 6 9 17 4 12");
  svg.appendChild(poly);
  return svg;
}

function createDeviceCard({ label, isSelected, isHeadset, isOutput, onSelect }) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = `device-card${isSelected ? " active" : ""}`;
  btn.setAttribute("role", "radio");
  btn.setAttribute("aria-checked", String(isSelected));

  const left = document.createElement("span");
  left.className = "device-card-left";
  left.appendChild(makeDeviceIconSvg(isHeadset, isOutput));

  const text = document.createElement("span");
  text.className = "device-label";
  text.textContent = label;
  left.appendChild(text);

  if (isHeadset) {
    const tag = document.createElement("span");
    tag.className = "device-tag";
    tag.textContent = "BT/USB";
    left.appendChild(tag);
  }

  const check = document.createElement("span");
  check.className = "device-check";
  if (isSelected) {
    check.appendChild(makeCheckSvg());
  }

  btn.appendChild(left);
  btn.appendChild(check);
  btn.addEventListener("click", onSelect);
  return btn;
}

async function refreshAudioDevices() {
  const engine = state.voiceEngine;
  if (!engine) return;
  const info = await engine.listAudioDevices();
  state.audioDevices = info;
  updateAudioSettingsButtonUI();
  renderAudioDevicesUI();
}

function renderAudioDevicesUI() {
  const outSection = $("audio-output-section");
  const outList = $("audio-output-list");
  const outNote = $("audio-output-note");
  const inList = $("audio-input-list");
  if (!outSection || !outList || !outNote || !inList) return;

  const info = state.audioDevices;
  outList.replaceChildren();
  inList.replaceChildren();

  if (!info) {
    outSection.classList.add("hidden");
    outNote.textContent = "Поиск устройств…";
    return;
  }

  // Output devices (only shown when browser supports manual switching)
  if (info.outputSelectionSupported && info.outputs.length > 0) {
    outSection.classList.remove("hidden");
    const hasDefaultOut = info.outputs.some((d) => d.deviceId === "default");
    const outItems = hasDefaultOut
      ? info.outputs
      : [{ deviceId: "", label: "По умолчанию", isHeadset: false }, ...info.outputs];

    for (const dev of outItems) {
      const selected =
        dev.deviceId === info.selectedOutputId ||
        (!info.selectedOutputId && (dev.deviceId === "" || dev.deviceId === "default"));
      outList.appendChild(
        createDeviceCard({
          label: dev.label,
          isSelected: selected,
          isHeadset: dev.isHeadset,
          isOutput: true,
          onSelect: async () => {
            const targetId = dev.deviceId === "default" ? "" : dev.deviceId;
            const ok = await state.voiceEngine?.setOutputDevice(targetId);
            showToast(ok ? `Звук: ${dev.label}` : "Не удалось переключить вывод");
            renderAudioDevicesUI();
          },
        })
      );
    }
    outNote.textContent = state.peerHealth?.iceBlocked
      ? state.voiceEngine?.isTurnConfigured
        ? "Не удаётся подключить звук — проверьте Wi-Fi или VPN"
        : "Wi-Fi или VPN блокируют связь — попробуйте 4G или TURN"
      : "Фон и экран удерживаются автоматически";
  } else {
    outSection.classList.add("hidden");
    outNote.textContent = state.peerHealth?.iceBlocked
      ? state.voiceEngine?.isTurnConfigured
        ? "Не удаётся подключить звук — проверьте Wi-Fi или VPN"
        : "Wi-Fi или VPN блокируют связь — попробуйте 4G или TURN"
      : isIosDevice()
        ? "Наушники (AirPlay) и защита фона работают автоматически"
        : "Наушники и защита фона работают автоматически";
  }

  // Input devices (Microphones)
  if (!info.inputs.length) {
    const empty = document.createElement("p");
    empty.className = "hint-text";
    empty.textContent = "Микрофон не найден";
    inList.appendChild(empty);
    return;
  }

  const simpleInputs = buildSimpleInputOptions(info);
  for (const dev of simpleInputs) {
    inList.appendChild(
      createDeviceCard({
        label: dev.label,
        isSelected: dev.isSelected,
        isHeadset: dev.isHeadset,
        isOutput: false,
        onSelect: async () => {
          const ok = await state.voiceEngine?.setInputDevice(dev.targetId);
          $("room-mic-banner").classList.toggle("hidden", Boolean(state.voiceEngine?.hasMicPermission));
          updateMicControlsUI();
          updateAudioStateInFirestore();
          showToast(ok ? `Микрофон: ${dev.label}` : "Не удалось переключить микрофон");
          renderAudioDevicesUI();
        },
      })
    );
  }
}

function formatHeadsetLabel(rawLabel) {
  const label = String(rawLabel || "").trim();
  if (/^bluetooth(\s+headset|\s+mic|\s+audio)?$/i.test(label) || /блютуз/i.test(label)) {
    return "Bluetooth-гарнитура";
  }
  if (/\bbluetooth\b/i.test(label)) return "Bluetooth-гарнитура";
  if (/\b(usb|wired)\b/i.test(label)) return "USB-гарнитура";
  return label || "Гарнитура";
}

function buildSimpleInputOptions(info) {
  const inputs = Array.isArray(info.inputs) ? info.inputs : [];
  const activeId = info.activeInputId || info.selectedInputId || "";
  const isMobile = /android|iphone|ipad|ipod/i.test(navigator.userAgent || "");

  const headsets = inputs.filter(
    (d) => d.isHeadset && d.deviceId !== "default" && d.deviceId !== "communications"
  );
  const builtins = inputs.filter(
    (d) =>
      !d.isHeadset &&
      (d.isBuiltin ||
        d.deviceId === "default" ||
        d.deviceId === "communications" ||
        /\b(earpiece|speakerphone|built[- ]?in|internal)\b/i.test(d.label || ""))
  );
  const others = inputs.filter(
    (d) =>
      !headsets.includes(d) &&
      !builtins.includes(d) &&
      d.deviceId !== "default" &&
      d.deviceId !== "communications"
  );

  // Pick the real built-in mic ID when switching OFF Bluetooth on Android Chrome
  const concreteSpeaker = builtins.find((d) => /speakerphone|built[- ]?in|internal/i.test(d.label || ""));
  const concreteEarpiece = builtins.find(
    (d) => d.deviceId !== "default" && d.deviceId !== "communications"
  );
  const phoneTargetId =
    headsets.length > 0 && concreteSpeaker
      ? concreteSpeaker.deviceId
      : headsets.length > 0 && concreteEarpiece
        ? concreteEarpiece.deviceId
        : "";

  const builtinIds = new Set(builtins.map((d) => d.deviceId));
  const headsetSelected = headsets.some((d) => d.deviceId === activeId);
  const otherSelected = others.some((d) => d.deviceId === activeId);

  const options = [
    {
      targetId: phoneTargetId,
      label: isMobile ? "Микрофон телефона" : "Встроенный микрофон",
      isHeadset: false,
      isSelected:
        !headsetSelected &&
        !otherSelected &&
        (!activeId || activeId === "default" || builtinIds.has(activeId)),
    },
  ];

  // Keep unique headsets (usually just 1: Bluetooth-гарнитура)
  const seenLabels = new Set();
  for (const h of headsets) {
    const label = formatHeadsetLabel(h.label);
    const dedupeKey = `${label}:${headsets.length > 1 ? h.deviceId : "single"}`;
    if (seenLabels.has(dedupeKey)) continue;
    seenLabels.add(dedupeKey);
    options.push({
      targetId: h.deviceId,
      label,
      isHeadset: true,
      isSelected: h.deviceId === activeId,
    });
  }

  for (const o of others) {
    options.push({
      targetId: o.deviceId,
      label: o.label || "Внешний микрофон",
      isHeadset: false,
      isSelected: o.deviceId === activeId,
    });
  }

  return options;
}

async function triggerAudioRecovery(reason = "manual", forceIceRestart = true) {
  if (!state.roomCode || !state.voiceEngine) return;
  const now = Date.now();
  if (!forceIceRestart && now - state.lastRecoveryAt < 1500) return;
  state.lastRecoveryAt = now;

  if (forceIceRestart) {
    showToast("Восстанавливаем звук…");
  }
  const ok = await state.voiceEngine.recoverAudio(reason, {
    forceIceRestart,
    forceRebind: true,
  });
  sendHeartbeatNow(state.roomCode);
  updateAudioHealthUI();
  updateAudioSettingsButtonUI();
  updateRoomStatusUI();
  if (forceIceRestart) {
    showToast(ok ? "Звук восстановлен" : "Нажмите на экран ещё раз для запуска звука");
  }
}

function renderVoiceEffectsGrid() {
  const grid = $("voice-fx-grid");
  if (!grid) return;
  grid.replaceChildren();
  for (const fx of VOICE_EFFECTS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `fx-card${state.voiceEffect === fx.id ? " active" : ""}`;
    btn.setAttribute("role", "radio");
    btn.setAttribute("aria-checked", String(state.voiceEffect === fx.id));
    btn.dataset.fxId = fx.id;

    const iconWrap = document.createElement("span");
    iconWrap.className = "fx-icon";
    iconWrap.appendChild(getEffectIconSvg(fx.icon));

    const copy = document.createElement("span");
    copy.className = "fx-copy";
    const name = document.createElement("span");
    name.className = "fx-name";
    name.textContent = fx.name;
    const desc = document.createElement("span");
    desc.className = "fx-desc";
    desc.textContent = fx.desc;
    copy.appendChild(name);
    copy.appendChild(desc);

    btn.appendChild(iconWrap);
    btn.appendChild(copy);
    btn.addEventListener("click", () => selectVoiceEffect(fx.id));
    grid.appendChild(btn);
  }
}

function selectVoiceEffect(effectId) {
  state.voiceEffect = effectId;
  state.voiceEngine?.setVoiceEffect(effectId);
  updateVoiceEffectUI();
  const meta = getVoiceEffectMeta(effectId);
  showToast(effectId === "normal" ? "Голос: обычный" : `Эффект включён: ${meta.name}`);
}

function updateVoiceEffectUI() {
  const meta = getVoiceEffectMeta(state.voiceEffect);
  const isActive = state.voiceEffect !== "normal";

  $("btn-voice-fx").classList.toggle("active", isActive);
  $("label-fx-btn").textContent = isActive ? meta.name : "Голос";

  const pill = $("room-fx-pill");
  pill.classList.toggle("hidden", !isActive);
  pill.textContent = isActive ? `Эффект: ${meta.name}` : "";

  document.querySelectorAll(".fx-card").forEach((card) => {
    const selected = card.dataset.fxId === state.voiceEffect;
    card.classList.toggle("active", selected);
    card.setAttribute("aria-checked", String(selected));
  });
}

function renderParticipants() {
  const list = $("participants-list");
  list.replaceChildren();
  const myUid = state.user?.uid;

  for (const p of state.participants) {
    const isSelf = p.userId === myUid;
    const isSpeaking = state.speakingUids.has(p.userId);
    const card = document.createElement("div");
    card.className = `participant-card${isSpeaking ? " speaking" : ""}`;
    card.dataset.participantCard = p.userId;

    const top = document.createElement("div");
    top.className = "participant-top";
    top.appendChild(buildAvatarElement(p.displayName, p.avatarColorIndex, p.avatarBase64, "avatar-md", isSpeaking));

    const info = document.createElement("div");
    info.className = "participant-info";

    const nameRow = document.createElement("div");
    nameRow.className = "participant-name-row";
    const nameEl = document.createElement("span");
    nameEl.className = "participant-name";
    nameEl.textContent = `${p.displayName || "Участник"}${isSelf ? " (вы)" : ""}`;
    nameRow.appendChild(nameEl);

    if (p.host) {
      const hostPill = document.createElement("span");
      hostPill.className = "pill pill-violet";
      hostPill.textContent = "Создатель";
      nameRow.appendChild(hostPill);
    }

    const badge = peerBadge(p, isSelf);
    const statusPill = document.createElement("div");
    statusPill.className = `status-pill${badge.cls ? ` ${badge.cls}` : ""}`;
    const dot = document.createElement("span");
    dot.className = `status-dot ${badge.dot}`;
    dot.setAttribute("aria-hidden", "true");
    const statusText = document.createElement("span");
    statusText.textContent = badge.label;
    statusPill.appendChild(dot);
    statusPill.appendChild(statusText);

    info.appendChild(nameRow);
    info.appendChild(statusPill);
    top.appendChild(info);

    const isPeerMuted = Boolean(p.muted || p.audioState === "mic_denied");
    const micIndicator = document.createElement("span");
    micIndicator.className = `participant-mic-icon ${isPeerMuted ? "off" : "on"}`;
    micIndicator.appendChild(makeMicSvg(isPeerMuted));
    top.appendChild(micIndicator);

    card.appendChild(top);

    if (!isSelf) {
      const volRow = document.createElement("div");
      volRow.className = "volume-row";
      volRow.appendChild(makeVolumeSvg());
      const currentVol = state.voiceEngine ? state.voiceEngine.getParticipantVolume(p.userId) : 1;
      const pct = document.createElement("span");
      pct.className = "volume-pct";
      pct.textContent = `${Math.round(currentVol * 100)}%`;

      const slider = document.createElement("input");
      slider.type = "range";
      slider.min = "0";
      slider.max = "100";
      slider.value = String(Math.round(currentVol * 100));
      slider.setAttribute("aria-label", `Громкость ${p.displayName || "участника"}`);
      slider.addEventListener("input", () => {
        const val = Number(slider.value) / 100;
        pct.textContent = `${slider.value}%`;
        state.voiceEngine?.setParticipantVolume(p.userId, val);
      });

      volRow.appendChild(slider);
      volRow.appendChild(pct);
      card.appendChild(volRow);
    }

    list.appendChild(card);
  }
}

function renderMessages() {
  const list = $("messages-list");
  list.replaceChildren();
  const myUid = state.user?.uid;

  if (!state.messages.length) {
    const empty = document.createElement("div");
    empty.className = "msg-empty";
    const art = document.createElement("img");
    art.src = "./assets/img_empty_chat.jpg";
    art.alt = "";
    art.className = "msg-empty-art";
    const title = document.createElement("strong");
    title.textContent = "Сообщений пока нет";
    const sub = document.createElement("span");
    sub.className = "hint-text";
    sub.textContent = "Напишите привет друзьям или отправьте ссылку-приглашение.";
    empty.appendChild(art);
    empty.appendChild(title);
    empty.appendChild(sub);
    list.appendChild(empty);
    return;
  }

  for (const msg of state.messages) {
    const timeLabel = formatMessageTime(msg.createdAt);
    if (msg.kind === "system") {
      const el = document.createElement("div");
      el.className = "msg-system";
      el.textContent = timeLabel ? `${msg.text || ""} · ${timeLabel}` : msg.text || "";
      list.appendChild(el);
      continue;
    }

    const mine = msg.senderId === myUid;
    const bubble = document.createElement("div");
    bubble.className = `msg-bubble${mine ? " mine" : ""}`;
    const head = document.createElement("div");
    head.className = "msg-head";
    const sender = document.createElement("span");
    sender.className = "msg-sender";
    sender.textContent = mine ? `${msg.senderName || "Вы"} (вы)` : msg.senderName || "Участник";
    head.appendChild(sender);
    if (timeLabel) {
      const time = document.createElement("span");
      time.className = "msg-time";
      time.textContent = timeLabel;
      head.appendChild(time);
    }
    bubble.appendChild(head);

    const text = document.createElement("div");
    text.className = "msg-text";
    text.textContent = msg.text || "";
    bubble.appendChild(text);
    list.appendChild(bubble);
  }
  list.scrollTop = list.scrollHeight;
}

function getInviteLink() {
  const url = new URL(window.location.href);
  url.search = state.roomCode ? `?room=${encodeURIComponent(state.roomCode)}` : "";
  url.hash = "";
  return url.toString();
}

async function copyText(text, successMsg) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMsg);
  } catch (_) {
    const area = document.createElement("textarea");
    area.value = text;
    document.body.appendChild(area);
    area.select();
    try {
      document.execCommand("copy");
      showToast(successMsg);
    } catch (_) {
      showToast("Не удалось скопировать");
    }
    area.remove();
  }
}

async function copyInviteLink() {
  if (!state.roomCode) return;
  await copyText(getInviteLink(), "Ссылка на комнату скопирована");
}

function setActiveTab(tab) {
  const isPart = tab === "participants";
  $("tab-participants").classList.toggle("active", isPart);
  $("tab-participants").setAttribute("aria-selected", String(isPart));
  $("tab-chat").classList.toggle("active", !isPart);
  $("tab-chat").setAttribute("aria-selected", String(!isPart));
  $("panel-participants").classList.toggle("active", isPart);
  $("panel-chat").classList.toggle("active", !isPart);
}

function setBusy(busy) {
  state.isBusy = busy;
  $("btn-create-room").disabled = busy;
  $("btn-join-room").disabled = busy;
}

function showClosedModal(reason) {
  $("modal-closed-body").textContent = reason;
  $("modal-closed").classList.remove("hidden");
}

function cleanupRoomLocalOnly() {
  state.unsubscribers.forEach((u) => {
    try { u(); } catch (_) {}
  });
  state.unsubscribers = [];
  clearInterval(state.heartbeatTimer);
  clearInterval(state.speakingTimer);
  state.heartbeatTimer = null;
  state.speakingTimer = null;
  state.speakingUids.clear();
  state.handledSignalIds.clear();
  if (state.voiceEngine) {
    state.voiceEngine.shutdown();
    state.voiceEngine = null;
  }
  state.roomCode = null;
  state.room = null;
  state.participants = [];
  state.messages = [];
  state.signalingStatus = "idle";
  state.voiceEffect = "normal";
  state.voiceMonitor = false;
  state.wasHidden = false;
  state.peerHealth = { total: 0, connected: 0, reconnecting: 0 };
  state.audioDevices = null;
  releaseWakeLock();
  $("modal-voice-fx")?.classList.add("hidden");
  $("modal-audio-settings")?.classList.add("hidden");
  updateAudioHealthUI();
  updateAudioSettingsButtonUI();
  const monToggle = $("toggle-voice-monitor");
  if (monToggle) monToggle.checked = false;
  const url = new URL(window.location.href);
  url.searchParams.delete("room");
  window.history.replaceState({}, "", url.toString());
}

async function leaveRoomCleanly() {
  if (!state.roomCode || state.isLeaving) return;
  state.isLeaving = true;
  const roomCode = state.roomCode;
  const uid = state.user?.uid;
  const peerUids = state.participants.map((p) => p.userId).filter((u) => u && u !== uid);
  const displayName = state.profile.nickname || "Участник";

  cleanupRoomLocalOnly();
  $("modal-leave").classList.add("hidden");
  $("modal-closed").classList.add("hidden");
  showScreen("home");

  if (!uid) {
    state.isLeaving = false;
    return;
  }

  // Best-effort bye signals + system message + atomic removal from memberUids
  try {
    peerUids.forEach((peerUid) => sendSignal(roomCode, peerUid, "bye"));
    await setDoc(doc(collection(state.db, "rooms", roomCode, "messages")), {
      senderId: uid,
      senderName: displayName,
      text: `${displayName} вышел из комнаты.`,
      kind: "system",
      createdAt: serverTimestamp(),
    }).catch(() => {});

    const roomRef = doc(state.db, "rooms", roomCode);
    const partRef = doc(state.db, "rooms", roomCode, "participants", uid);
    await runTransaction(state.db, async (tx) => {
      const snap = await tx.get(roomRef);
      if (!snap.exists()) return;
      const members = Array.isArray(snap.data().memberUids) ? snap.data().memberUids : [];
      const updated = members.filter((u) => u !== uid);
      tx.update(roomRef, {
        memberUids: updated,
        participantCount: updated.length,
        [`memberHeartbeats.${uid}`]: deleteField(),
        status: updated.length === 0 ? "closed" : snap.data().status || "active",
        updatedAt: serverTimestamp(),
      });
      tx.delete(partRef);
    });
  } catch (_) {
    // ignore leave races
  } finally {
    state.isLeaving = false;
  }
}

function wireEvents() {
  $("btn-google-signin").addEventListener("click", handleSignIn);
  $("btn-copy-site-link").addEventListener("click", () => {
    copyText(window.location.href, "Ссылка скопирована — вставьте её в Safari");
  });
  $("btn-sign-out").addEventListener("click", handleSignOut);

  $("btn-pick-avatar").addEventListener("click", () => $("avatar-file-input").click());
  $("avatar-file-input").addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    handleAvatarFile(file);
  });
  $("btn-remove-avatar").addEventListener("click", () => {
    state.profile.avatarBase64 = null;
    saveLocalProfile(state.profile);
    renderProfileUI();
    showToast("Аватар удалён");
  });

  $("input-nickname").addEventListener("input", (e) => {
    state.profile.nickname = sanitizeNickname(e.target.value);
    saveLocalProfile(state.profile);
    const av = $("profile-avatar-preview");
    if (av && !state.profile.avatarBase64) {
      av.replaceWith(
        Object.assign(
          buildAvatarElement(state.profile.nickname || "?", state.profile.avatarColorIndex, null, "avatar-lg"),
          { id: "profile-avatar-preview" }
        )
      );
    }
  });

  $("input-room-code").addEventListener("input", (e) => {
    e.target.value = normalizeRoomCode(e.target.value);
  });
  $("input-room-code").addEventListener("keydown", (e) => {
    if (e.key === "Enter") joinRoom();
  });

  $("btn-create-room").addEventListener("click", createRoom);
  $("btn-join-room").addEventListener("click", joinRoom);

  $("btn-copy-code").addEventListener("click", () => {
    if (state.roomCode) copyText(state.roomCode, `Код комнаты скопирован: ${state.roomCode}`);
  });
  $("btn-copy-link").addEventListener("click", copyInviteLink);
  $("btn-voice-fx").addEventListener("click", () => {
    state.voiceEngine?.unlockAudio();
    renderVoiceEffectsGrid();
    $("modal-voice-fx").classList.remove("hidden");
  });
  $("btn-close-fx").addEventListener("click", () => $("modal-voice-fx").classList.add("hidden"));
  $("modal-voice-fx").addEventListener("click", (e) => {
    if (e.target === $("modal-voice-fx")) $("modal-voice-fx").classList.add("hidden");
  });
  $("toggle-voice-monitor").addEventListener("change", (e) => {
    state.voiceMonitor = Boolean(e.target.checked);
    state.voiceEngine?.setVoiceMonitor(state.voiceMonitor);
    if (state.voiceMonitor && !state.voiceEngine?.hasMicPermission) {
      showToast("Разрешите микрофон, чтобы услышать свой голос");
    }
  });

  $("btn-audio-settings").addEventListener("click", () => {
    state.voiceEngine?.unlockAudio();
    updateAudioHealthUI();
    renderAudioDevicesUI();
    const dbg = $("audio-debug-line");
    if (dbg && state.voiceEngine?.getCompactDebugText) {
      dbg.textContent = state.voiceEngine.getCompactDebugText();
    }
    $("modal-audio-settings").classList.remove("hidden");
    refreshAudioDevices();
  });
  $("btn-close-audio").addEventListener("click", () => $("modal-audio-settings").classList.add("hidden"));
  $("modal-audio-settings").addEventListener("click", (e) => {
    if (e.target === $("modal-audio-settings")) $("modal-audio-settings").classList.add("hidden");
  });
  $("btn-recover-audio").addEventListener("click", async () => {
    await triggerAudioRecovery("manual", true);
    await refreshAudioDevices();
  });

  $("tab-participants").addEventListener("click", () => setActiveTab("participants"));
  $("tab-chat").addEventListener("click", () => setActiveTab("chat"));
  $("chat-form").addEventListener("submit", sendChatMessage);

  $("btn-toggle-mic").addEventListener("click", async () => {
    if (!state.voiceEngine) return;
    state.voiceEngine.unlockAudio();
    if (!state.voiceEngine.hasMicPermission) {
      const ok = await state.voiceEngine.tryAcquireMic();
      $("room-mic-banner").classList.toggle("hidden", ok);
      if (ok) state.voiceEngine.setMuted(false);
    } else {
      state.voiceEngine.setMuted(!state.voiceEngine.isMuted);
    }
    updateMicControlsUI();
    updateAudioStateInFirestore();
  });

  $("btn-retry-mic").addEventListener("click", async () => {
    if (!state.voiceEngine) return;
    state.voiceEngine.unlockAudio();
    const ok = await state.voiceEngine.tryAcquireMic();
    $("room-mic-banner").classList.toggle("hidden", ok);
    if (ok) state.voiceEngine.setMuted(false);
    updateMicControlsUI();
    updateAudioStateInFirestore();
  });

  $("btn-unlock-audio").addEventListener("click", () => {
    triggerAudioRecovery("unlock", true);
  });

  $("btn-leave-room").addEventListener("click", () => $("modal-leave").classList.remove("hidden"));
  $("btn-cancel-leave").addEventListener("click", () => $("modal-leave").classList.add("hidden"));
  $("btn-confirm-leave").addEventListener("click", leaveRoomCleanly);
  $("btn-closed-ok").addEventListener("click", () => {
    $("modal-closed").classList.add("hidden");
    cleanupRoomLocalOnly();
    showScreen("home");
  });

  // Unlock Safari/mobile audio on any first tap while in room
  document.addEventListener(
    "touchend",
    () => {
      if (state.roomCode && state.voiceEngine) {
        state.voiceEngine.unlockAudio();
      }
    },
    { passive: true }
  );

  // Automatic background / screen-off / network recovery.
  // NOTE: Do NOT hook window.focus because it fires when closing mic permission popups
  // and would interrupt initial WebRTC negotiation!
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      state.wasHidden = true;
      return;
    }
    if (!state.roomCode || !state.voiceEngine) return;
    requestWakeLock();
    if (state.wasHidden) {
      state.wasHidden = false;
      triggerAudioRecovery("visible", false);
    }
  });
  window.addEventListener("pageshow", (event) => {
    if (!event.persisted || !state.roomCode || !state.voiceEngine) return;
    requestWakeLock();
    triggerAudioRecovery("pageshow", false);
  });
  window.addEventListener("online", () => {
    if (state.roomCode && state.voiceEngine) {
      triggerAudioRecovery("online", true);
    }
  });
  const netConn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  if (netConn && typeof netConn.addEventListener === "function") {
    let netTimer = null;
    netConn.addEventListener("change", () => {
      clearTimeout(netTimer);
      netTimer = setTimeout(() => {
        if (!state.roomCode || !state.voiceEngine) return;
        const h = state.peerHealth || { total: 0, connected: 0 };
        if (h.total > 0 && h.connected < h.total) {
          triggerAudioRecovery("network", true);
        }
      }, 700);
    });
  }

  // Do NOT tear down WebRTC when page is simply backgrounded or cached in BFCache
  window.addEventListener("pagehide", (event) => {
    if (!event.persisted && state.roomCode && state.user) {
      state.voiceEngine?.shutdown();
    }
  });
}

init();
