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
import { WebRtcVoiceEngine } from "./webrtc.js?v=58";
import { VOICE_EFFECTS, getVoiceEffectMeta } from "./voice-effects.js?v=58";
import {
  sanitizeDisplayName,
  formatFullHandle,
  loadUserProfile,
  saveUserProfile,
  findUserByTag,
  findUserByUid,
  sendFriendRequest,
  acceptFriendRequest,
  declineFriendRequest,
  removeFriend,
  sendRoomInvite,
  deleteRoomInvite,
  declineRoomInvite,
  updateMyPresence,
  markMyPresenceOffline,
  markMyPresenceOfflineKeepalive,
  clearOfflinePresenceLock,
} from "./friends.js?v=58";

const MAX_ROOM_PARTICIPANTS = 10;
const STALE_PARTICIPANT_THRESHOLD_MS = 90_000;
const ONLINE_THRESHOLD_MS = 20_000;
const HEARTBEAT_INTERVAL_MS = 10_000;
const HOME_PRESENCE_INTERVAL_MS = 8_000;
const PRESENCE_RENDER_INTERVAL_MS = 3_000;
const ROOM_TTL_HOURS = 12;
const CALL_HISTORY_STORAGE_KEY = "voice_room_call_history_v1";

const AVATAR_PALETTE = [
  "#5288C1",
  "#43B89C",
  "#6AB2F2",
  "#C47B9B",
  "#D9A441",
  "#6C9FD8",
  "#54A8B8",
  "#4F9DA6",
];

// DOM helpers
const $ = (id) => document.getElementById(id);

const screens = {
  loading: $("screen-loading"),
  configError: $("screen-config-error"),
  auth: $("screen-auth"),
  onboarding: $("screen-onboarding"),
  home: $("screen-home"),
  room: $("screen-room"),
};

function showScreen(name) {
  Object.entries(screens).forEach(([key, el]) => {
    if (el) el.classList.toggle("hidden", key !== name);
  });
  try {
    window.scrollTo(0, 0);
  } catch (_) {}
}

let toastTimer = null;
function showToast(text, durationMs = 2600) {
  const el = $("toast");
  if (!el) return;
  el.textContent = text;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), durationMs);
}

function setBanner(id, message) {
  const el = $(id);
  if (!el) return;
  if (!message) {
    el.textContent = "";
    el.classList.add("hidden");
  } else {
    el.textContent = message;
    el.classList.remove("hidden");
  }
}

function generateRoomCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

function isValidRoomCode(code) {
  return typeof code === "string" && code.length >= 4 && code.length <= 16 && /^[A-Z0-9]+$/.test(code);
}

function hashSeed(seed) {
  let h = 0;
  const text = String(seed || "vr");
  for (let i = 0; i < text.length; i++) {
    h = (Math.imul(31, h) + text.charCodeAt(i)) | 0;
  }
  return Math.abs(h) % AVATAR_PALETTE.length;
}

function getTimestampMs(ts) {
  if (!ts) return 0;
  if (typeof ts.toMillis === "function") return ts.toMillis();
  if (typeof ts.seconds === "number") return ts.seconds * 1000;
  if (typeof ts === "number") return ts;
  return 0;
}

function buildAvatarElement(displayName, colorIndex, avatarBase64, sizeClass, speaking = false) {
  const div = document.createElement("div");
  div.className = `avatar ${sizeClass}${speaking ? " speaking" : ""}`;

  if (typeof avatarBase64 === "string" && avatarBase64.startsWith("data:image/") && avatarBase64.length <= 180_000) {
    div.style.background = "transparent";
    const img = document.createElement("img");
    img.src = avatarBase64;
    img.alt = displayName || "Аватар";
    div.appendChild(img);
  } else {
    div.style.background = AVATAR_PALETTE[(Number(colorIndex) || 0) % AVATAR_PALETTE.length];
    const initials = String(displayName || "?")
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase() || "")
      .join("");
    div.textContent = initials || "?";
  }
  return div;
}

function replacePreviewAvatar(id, displayName, colorIndex, avatarBase64, sizeClass) {
  const current = $(id);
  if (!current) return;
  const next = buildAvatarElement(displayName || "?", colorIndex, avatarBase64, sizeClass);
  next.id = id;
  current.replaceWith(next);
}

function peerBadge(_participant, _isSelf) {
  return null;
}

function makeSvgIcon(width, height, strokeWidth = 2) {
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", String(strokeWidth));
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  return { svgNS, svg };
}

function makeMicSvg(muted) {
  const { svgNS, svg } = makeSvgIcon(19, 19, 2);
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
  const { svgNS, svg } = makeSvgIcon(16, 16, 2);
  const poly = document.createElementNS(svgNS, "polygon");
  poly.setAttribute("points", "11 5 6 9 2 9 2 15 6 15 11 19 11 5");
  svg.appendChild(poly);
  const p = document.createElementNS(svgNS, "path");
  p.setAttribute("d", "M15.54 8.46a5 5 0 0 1 0 7.07");
  svg.appendChild(p);
  return svg;
}

function makePhoneSvg(size = 16) {
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "currentColor");
  svg.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(svgNS, "path");
  p.setAttribute(
    "d",
    "M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.127.96.361 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0 1 22 16.92z"
  );
  svg.appendChild(p);
  return svg;
}

function makeTrashSvg() {
  const { svgNS, svg } = makeSvgIcon(17, 17, 2);
  const addPath = (d) => {
    const p = document.createElementNS(svgNS, "path");
    p.setAttribute("d", d);
    svg.appendChild(p);
  };
  const poly = document.createElementNS(svgNS, "polyline");
  poly.setAttribute("points", "3 6 5 6 21 6");
  svg.appendChild(poly);
  addPath("M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6");
  addPath("M10 11v6M14 11v6");
  addPath("M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2");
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

function getFriendPresence(friendRecord) {
  const live = state.friendProfiles.get(friendRecord.uid) || {};
  const lastSeenMs = getTimestampMs(live.lastSeenAt);
  const meta = state.friendPresenceMeta.get(friendRecord.uid);
  const explicitlyOffline = lastSeenMs > 0 && lastSeenMs <= 1000;
  const serverFresh = lastSeenMs > 1000 && Date.now() - lastSeenMs <= ONLINE_THRESHOLD_MS;
  const localFresh = !meta || Date.now() - meta.seenLocalAt <= ONLINE_THRESHOLD_MS + 5_000;
  const fresh = !explicitlyOffline && serverFresh && localFresh;
  const activeRoomCode = typeof live.activeRoomCode === "string" ? live.activeRoomCode.trim() : "";
  const inRoom = fresh && isValidRoomCode(activeRoomCode);
  return {
    uid: friendRecord.uid,
    displayName: live.displayName || friendRecord.displayName || "Друг",
    tag: live.tag || friendRecord.tag || "",
    avatarBase64: live.avatarBase64 || friendRecord.avatarBase64 || "",
    avatarColorIndex:
      typeof live.avatarColorIndex === "number"
        ? live.avatarColorIndex
        : Number(friendRecord.avatarColorIndex) || 0,
    activeRoomCode: inRoom ? activeRoomCode : "",
    inRoom,
    online: fresh,
    rank: inRoom ? 0 : fresh ? 1 : 2,
  };
}

// App State
const state = {
  app: null,
  auth: null,
  db: null,
  turnConfig: {},
  hideIp: false,
  user: null,
  profile: null, // persisted profile from users/{uid}
  draftAvatarOnboarding: "",
  draftAvatarEdit: "",
  onboardingColorIndex: 0,
  roomCode: null,
  room: null,
  participants: [],
  messages: [],
  unsubscribers: [],
  homeUnsubscribers: [],
  friendProfileUnsubs: new Map(),
  friends: [],
  friendProfiles: new Map(),
  friendPresenceMeta: new Map(),
  friendRequests: [],
  invites: [],
  invitedRecently: new Set(),
  sentInvites: [],
  roomJoinedAtMs: 0,
  pendingRemoveFriend: null,
  handledSignalIds: new Set(),
  firebaseProjectId: "",
  firestoreDatabaseId: "",
  cachedIdToken: "",
  cachedIdTokenAt: 0,
  heartbeatTimer: null,
  homePresenceTimer: null,
  presenceRenderTimer: null,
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
  homeTab: "friends",
  homeSearchQuery: "",
  callStartedAt: 0,
  currentCallMeta: null,
  callHistory: [],
  pendingFriendUid: String(new URLSearchParams(window.location.search).get("friend") || "").trim(),
  pendingFriendTag: "",
};

function readPendingFriendTag() {
  const params = new URLSearchParams(window.location.search);
  const rawAdd = String(params.get("add") || "").trim();
  if (rawAdd) {
    let combined = rawAdd;
    if (!combined.includes("#") && /^#[0-9]{4}$/.test(window.location.hash || "")) {
      combined = `${combined}${window.location.hash}`;
    }
    try { sessionStorage.setItem("voice_room_pending_add_tag", combined); } catch (_) {}
    return combined;
  }
  try {
    return String(sessionStorage.getItem("voice_room_pending_add_tag") || "").trim();
  } catch (_) {
    return "";
  }
}

state.pendingFriendTag = readPendingFriendTag();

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
  const { svgNS, svg } = makeSvgIcon(18, 18, 2);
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

// Register PWA service worker
const CALL_NOTIFICATION_TAG = "webber-active-call";
let lastCallNotificationSig = "";
let callNotificationInFlight = false;
let callNotificationQueuedForce = false;

function getCallNotificationSnapshot() {
  const engine = state.voiceEngine;
  if (!state.roomCode || !engine || state.isLeaving) return null;

  let statusLabel = "Подключение…";
  if (state.signalingStatus === "error") {
    statusLabel = "Потеря связи";
  } else if (state.peerHealth?.iceBlocked) {
    statusLabel = "Сеть блокирует звук";
  } else if (state.peerHealth?.reconnecting > 0) {
    statusLabel = "Переподключение…";
  } else if (!engine.hasMicPermission) {
    statusLabel = "Режим слушателя";
  } else if (state.signalingStatus !== "connected") {
    statusLabel = "Подключение…";
  } else if (state.peerHealth?.total > 0 && state.peerHealth.connected < state.peerHealth.total) {
    statusLabel = "Соединение…";
  } else {
    statusLabel = "Подключено";
  }

  const count = Math.max(1, state.participants?.length || 1);
  const micText = !engine.hasMicPermission
    ? "Микрофон недоступен"
    : engine.isMuted
      ? "Микрофон выключен"
      : "Микрофон включён";
  const title = `Webber · ${statusLabel}`;
  const body = `В комнате (${count}/${MAX_ROOM_PARTICIPANTS}) · ${micText}`;
  const actions = [
    ...(engine.hasMicPermission
      ? [
          {
            action: "toggle-mic",
            title: engine.isMuted ? "Вкл. микрофон" : "Выкл. микрофон",
          },
        ]
      : []),
    { action: "hangup", title: "Отбой" },
  ];
  const sig = `${state.roomCode}|${title}|${body}|${engine.hasMicPermission}|${engine.isMuted}`;
  return { roomCode: state.roomCode, title, body, actions, sig };
}

async function closeCallNotification() {
  lastCallNotificationSig = "";
  callNotificationQueuedForce = false;
  if (!("serviceWorker" in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg || typeof reg.getNotifications !== "function") return;
    const items = await reg.getNotifications({ tag: CALL_NOTIFICATION_TAG });
    for (const n of items) {
      try { n.close(); } catch (_) {}
    }
  } catch (_) {}
}

async function syncCallNotification({ force = false } = {}) {
  if (!("serviceWorker" in navigator) || typeof Notification === "undefined") return;
  if (Notification.permission !== "granted") return;

  const snap = getCallNotificationSnapshot();
  if (!snap) {
    closeCallNotification();
    return;
  }
  if (!force && snap.sig === lastCallNotificationSig) return;
  if (callNotificationInFlight) {
    if (force) callNotificationQueuedForce = true;
    return;
  }

  callNotificationInFlight = true;
  try {
    const reg =
      (await navigator.serviceWorker.getRegistration()) || (await navigator.serviceWorker.ready);
    if (!reg || typeof reg.showNotification !== "function") return;
    // Re-check room state after awaiting serviceWorker registration
    if (!state.roomCode || state.roomCode !== snap.roomCode || state.isLeaving) {
      closeCallNotification();
      return;
    }
    const baseOptions = {
      body: snap.body,
      tag: CALL_NOTIFICATION_TAG,
      renotify: false,
      silent: true,
      requireInteraction: true,
      icon: "./assets/icon-tboycall-192.png",
      badge: "./assets/spider-mark.png",
      data: { roomCode: snap.roomCode },
    };
    try {
      await reg.showNotification(snap.title, { ...baseOptions, actions: snap.actions });
    } catch (_) {
      // Fallback for browsers that reject notification actions (e.g. Safari/iOS PWA)
      await reg.showNotification(snap.title, baseOptions);
    }
    lastCallNotificationSig = snap.sig;
  } catch (_) {
    // ignore unsupported environments
  } finally {
    callNotificationInFlight = false;
    if (callNotificationQueuedForce) {
      callNotificationQueuedForce = false;
      syncCallNotification({ force: true });
    }
  }
}

if ("serviceWorker" in navigator) {
  let swReloading = false;
  const hadController = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (hadController && !swReloading && !state.roomCode) {
      swReloading = true;
      window.location.reload();
    }
  });
  navigator.serviceWorker.addEventListener("message", (event) => {
    const data = event?.data;
    if (!data || data.type !== "webber-notif-action") return;
    if (data.action === "toggle-mic") {
      if (!state.roomCode || !state.voiceEngine || !state.voiceEngine.hasMicPermission) return;
      state.voiceEngine.setMuted(!state.voiceEngine.isMuted);
      updateMicControlsUI();
      updateAudioStateInFirestore();
      syncCallNotification({ force: true });
    } else if (data.action === "hangup") {
      if (!state.roomCode || state.isLeaving) {
        closeCallNotification();
        return;
      }
      leaveRoomCleanly();
    }
  });
  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("./sw.js", { updateViaCache: "none" })
      .then((reg) => {
        reg.update().catch(() => {});
        if (state.roomCode) syncCallNotification({ force: true });
      })
      .catch(() => {});
  });
}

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
  state.hideIp = false;
  try {
    localStorage.removeItem("voice_room_hide_ip_v1");
  } catch (_) {}

  // Redirect .web.app -> .firebaseapp.com so auth stays same-origin and matches OAuth redirect URI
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
  state.firebaseProjectId = String(cfg.firebase.projectId || "");
  state.firestoreDatabaseId = String(cfg.databaseId || "");
  state.db = getFirestore(state.app, cfg.databaseId);

  const sameOriginNow = isSameOriginAuthDomain();
  const inApp = isLikelyInAppBrowser();
  $("in-app-browser-banner").classList.toggle("hidden", !inApp);
  $("btn-copy-site-link").classList.toggle("hidden", !(inApp || (!sameOriginNow && isIosDevice())));

  renderVoiceEffectsGrid();
  wireEvents();

  if (cfg.googleClientId && !sameOriginNow) {
    setupDirectGoogleSignIn(cfg.googleClientId);
  }

  if (sameOriginNow) {
    getRedirectResult(state.auth).catch((err) => {
      if (err?.code && err.code !== "auth/no-current-user") {
        setBanner("auth-error", err.message || "Не удалось завершить вход через Google.");
      }
    });
  }

  onAuthStateChanged(state.auth, async (user) => {
    state.user = user;
    if (!user) {
      cleanupRoomLocalOnly();
      stopHomeSocialListeners();
      state.profile = null;
      state.cachedIdToken = "";
      state.cachedIdTokenAt = 0;
      showScreen("auth");
      return;
    }
    refreshCachedIdToken(user);

    try {
      const profile = await loadUserProfile(state.db, user.uid);
      if (state.user?.uid !== user.uid) return;
      if (!profile) {
        stopHomeSocialListeners();
        prepareOnboardingUI(user);
        showScreen("onboarding");
        return;
      }
      state.profile = profile;
      onProfileReady();
    } catch (err) {
      stopHomeSocialListeners();
      setBanner("auth-error", mapFirestoreError(err));
      showScreen("auth");
    }
  });
}

function onProfileReady() {
  state.callHistory = loadCallHistory();
  renderHomeHeaderUI();
  setHomeTab(state.homeTab || "friends");
  renderCallsTab();
  renderRoomsTab();
  startHomeSocialListeners();
  if (!state.roomCode) {
    showScreen("home");
    updateMyPresence(state.db, state.user.uid, "");
  }
  if (state.pendingFriendTag) {
    const tagToLoad = state.pendingFriendTag;
    state.pendingFriendTag = "";
    try { sessionStorage.removeItem("voice_room_pending_add_tag"); } catch (_) {}
    const url = new URL(window.location.href);
    url.searchParams.delete("add");
    if (/^#[0-9]{4}$/.test(url.hash || "")) {
      url.hash = "";
    }
    window.history.replaceState({}, "", url.toString());
    const myTag = formatFullHandle(state.profile).toLowerCase();
    if (tagToLoad.toLowerCase() !== myTag) {
      openAddFriendModal();
      loadFriendPreviewByTag(tagToLoad);
    }
  } else if (state.pendingFriendUid && state.pendingFriendUid !== state.user?.uid) {
    const uidToLoad = state.pendingFriendUid;
    state.pendingFriendUid = "";
    const url = new URL(window.location.href);
    url.searchParams.delete("friend");
    window.history.replaceState({}, "", url.toString());
    openAddFriendModal();
    loadFriendPreviewByUid(uidToLoad);
  }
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

// --- IMAGE RESIZE & COMPRESSION ---
async function compressAvatarFile(file) {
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
  return dataUrl;
}

// --- ONBOARDING & PROFILE ---
function prepareOnboardingUI(user) {
  state.draftAvatarOnboarding = "";
  state.onboardingColorIndex = hashSeed(user.uid || user.displayName || "vr");
  const suggested = sanitizeDisplayName(user.displayName || "");
  $("input-onboarding-name").value = suggested;
  setBanner("onboarding-error", "");
  renderOnboardingAvatarUI();
}

function renderOnboardingAvatarUI() {
  const name = sanitizeDisplayName($("input-onboarding-name").value) || "?";
  replacePreviewAvatar(
    "onboarding-avatar-preview",
    name,
    state.onboardingColorIndex,
    state.draftAvatarOnboarding,
    "avatar-lg"
  );
  $("onboarding-avatar-label").textContent = state.draftAvatarOnboarding ? "Изменить фото" : "Добавить фото";
  $("btn-onboarding-remove-avatar").classList.toggle("hidden", !state.draftAvatarOnboarding);
}

async function handleOnboardingSubmit(event) {
  event.preventDefault();
  if (!state.user) return;
  const name = sanitizeDisplayName($("input-onboarding-name").value);
  if (name.length < 2) {
    setBanner("onboarding-error", "Введите имя длиной от 2 до 24 символов.");
    return;
  }
  setBanner("onboarding-error", "");
  const btn = $("btn-onboarding-save");
  btn.disabled = true;
  btn.textContent = "Сохранение…";
  try {
    const saved = await saveUserProfile(state.db, {
      uid: state.user.uid,
      displayName: name,
      avatarBase64: state.draftAvatarOnboarding,
      avatarColorIndex: state.onboardingColorIndex,
      existingProfile: null,
    });
    state.profile = saved;
    showToast(`Готово! Ваш тег: ${formatFullHandle(saved)}`);
    onProfileReady();
  } catch (err) {
    setBanner("onboarding-error", mapFirestoreError(err));
  } finally {
    btn.disabled = false;
    btn.textContent = "Продолжить";
  }
}

function renderHomeHeaderUI() {
  if (!state.profile) return;
  const full = formatFullHandle(state.profile);
  $("home-me-name").textContent = state.profile.displayName || "Профиль";
  $("home-me-tag").textContent = `#${state.profile.tag || "0000"}`;
  replacePreviewAvatar(
    "home-avatar-preview",
    state.profile.displayName,
    state.profile.avatarColorIndex,
    state.profile.avatarBase64,
    "avatar-hub-me"
  );
  const myTagEl = $("add-friend-my-tag");
  if (myTagEl) myTagEl.textContent = full;
}

function openEditProfileModal() {
  if (!state.profile) return;
  state.draftAvatarEdit = state.profile.avatarBase64 || "";
  $("input-nickname").value = state.profile.displayName || "";
  setBanner("edit-profile-error", "");
  renderEditProfileAvatarUI();
  $("modal-edit-profile").classList.remove("hidden");
}

function renderEditProfileAvatarUI() {
  const name = sanitizeDisplayName($("input-nickname").value) || state.profile?.displayName || "?";
  replacePreviewAvatar(
    "profile-avatar-preview",
    name,
    state.profile?.avatarColorIndex || 0,
    state.draftAvatarEdit,
    "avatar-lg"
  );
  $("avatar-btn-label").textContent = state.draftAvatarEdit ? "Изменить фото" : "Выбрать фото";
  $("btn-remove-avatar").classList.toggle("hidden", !state.draftAvatarEdit);
}

async function handleEditProfileSubmit(event) {
  event.preventDefault();
  if (!state.user || !state.profile) return;
  const name = sanitizeDisplayName($("input-nickname").value);
  if (name.length < 2) {
    setBanner("edit-profile-error", "Введите имя длиной от 2 до 24 символов.");
    return;
  }
  setBanner("edit-profile-error", "");
  const btn = $("btn-save-profile");
  btn.disabled = true;
  btn.textContent = "Сохранение…";
  try {
    const saved = await saveUserProfile(state.db, {
      uid: state.user.uid,
      displayName: name,
      avatarBase64: state.draftAvatarEdit,
      avatarColorIndex: state.profile.avatarColorIndex,
      existingProfile: state.profile,
    });
    state.profile = saved;
    renderHomeHeaderUI();
    if (state.roomCode) {
      const partUpdate = {
        displayName: saved.displayName,
        avatarColorIndex: saved.avatarColorIndex,
      };
      if (saved.avatarBase64) {
        partUpdate.avatarBase64 = saved.avatarBase64;
      } else {
        partUpdate.avatarBase64 = deleteField();
      }
      updateDoc(doc(state.db, "rooms", state.roomCode, "participants", state.user.uid), partUpdate).catch(() => {});
    }
    $("modal-edit-profile").classList.add("hidden");
    showToast("Профиль обновлён");
  } catch (err) {
    setBanner("edit-profile-error", mapFirestoreError(err));
  } finally {
    btn.disabled = false;
    btn.textContent = "Сохранить";
  }
}

// --- HOME SOCIAL LISTENERS (INVITES, REQUESTS, FRIENDS, LIVE PRESENCE) ---
function stopHomeSocialListeners() {
  state.homeUnsubscribers.forEach((u) => {
    try { u(); } catch (_) {}
  });
  state.homeUnsubscribers = [];
  for (const unsub of state.friendProfileUnsubs.values()) {
    try { unsub(); } catch (_) {}
  }
  state.friendProfileUnsubs.clear();
  state.friends = [];
  state.friendProfiles.clear();
  state.friendPresenceMeta.clear();
  state.friendRequests = [];
  state.invites = [];
  clearInterval(state.homePresenceTimer);
  clearInterval(state.presenceRenderTimer);
  state.homePresenceTimer = null;
  state.presenceRenderTimer = null;
}

function startHomeSocialListeners() {
  stopHomeSocialListeners();
  const uid = state.user?.uid;
  if (!uid) return;

  // Incoming room invites (hide already-declined docs waiting for sender cleanup)
  state.homeUnsubscribers.push(
    onSnapshot(
      collection(state.db, "users", uid, "invites"),
      (snap) => {
        const list = snap.docs
          .map((d) => ({ id: d.id, ...d.data() }))
          .filter((inv) => inv.status !== "declined")
          .sort((a, b) => getTimestampMs(b.createdAt) - getTimestampMs(a.createdAt));
        state.invites = list;
        renderInvites();
      },
      (err) => console.warn("Invites listener error:", err)
    )
  );

  // Incoming friend requests
  state.homeUnsubscribers.push(
    onSnapshot(
      query(
        collection(state.db, "friendRequests"),
        where("toUid", "==", uid),
        where("status", "==", "pending")
      ),
      (snap) => {
        const list = snap.docs
          .map((d) => ({ id: d.id, ...d.data() }))
          .sort((a, b) => getTimestampMs(b.createdAt) - getTimestampMs(a.createdAt));
        state.friendRequests = list;
        renderFriendRequests();
      },
      (err) => console.warn("Friend requests listener error:", err)
    )
  );

  // Confirmed friends list + individual live presence listeners
  state.homeUnsubscribers.push(
    onSnapshot(
      collection(state.db, "users", uid, "friends"),
      (snap) => {
        const list = snap.docs.map((d) => ({ uid: d.id, ...d.data() }));
        state.friends = list;

        const nextUids = new Set(list.map((f) => f.uid));
        for (const [fUid, unsub] of state.friendProfileUnsubs.entries()) {
          if (!nextUids.has(fUid)) {
            try { unsub(); } catch (_) {}
            state.friendProfileUnsubs.delete(fUid);
            state.friendProfiles.delete(fUid);
            state.friendPresenceMeta.delete(fUid);
          }
        }
        for (const friend of list) {
          if (!state.friendProfileUnsubs.has(friend.uid)) {
            const unsub = onSnapshot(
              doc(state.db, "users", friend.uid),
              (pSnap) => {
                if (pSnap.exists()) {
                  const data = pSnap.data();
                  const nextMs = getTimestampMs(data.lastSeenAt);
                  const prevMeta = state.friendPresenceMeta.get(friend.uid);
                  if (nextMs <= 1000) {
                    state.friendPresenceMeta.set(friend.uid, { serverMs: nextMs, seenLocalAt: 0 });
                  } else if (!prevMeta || nextMs > prevMeta.serverMs) {
                    state.friendPresenceMeta.set(friend.uid, {
                      serverMs: nextMs,
                      seenLocalAt: Date.now(),
                    });
                  }
                  state.friendProfiles.set(friend.uid, data);
                } else {
                  state.friendProfiles.delete(friend.uid);
                  state.friendPresenceMeta.delete(friend.uid);
                }
                renderFriends();
                if (!$("modal-invite-friends").classList.contains("hidden")) {
                  renderInviteFriendsModal();
                }
                checkPendingInvitesOffline();
              },
              () => {}
            );
            state.friendProfileUnsubs.set(friend.uid, unsub);
          }
        }

        renderFriends();
        if (!$("modal-invite-friends").classList.contains("hidden")) {
          renderInviteFriendsModal();
        }
        checkPendingInvitesOffline();
      },
      (err) => console.warn("Friends listener error:", err)
    )
  );

  // Fast home presence heartbeat every 8s while tab is visible
  state.homePresenceTimer = setInterval(() => {
    if (state.user && !state.roomCode && document.visibilityState === "visible") {
      updateMyPresence(state.db, state.user.uid, "");
    }
  }, HOME_PRESENCE_INTERVAL_MS);

  // Re-check local freshness every 3s across friends list, rooms tab, invite sheet & pending invites (0 Firestore reads)
  state.presenceRenderTimer = setInterval(() => {
    if (!state.roomCode) {
      renderFriends();
    } else {
      if (!$("modal-invite-friends")?.classList.contains("hidden")) {
        renderInviteFriendsModal();
      }
      checkPendingInvitesOffline();
    }
  }, PRESENCE_RENDER_INTERVAL_MS);
}

function renderInvites() {
  const section = $("invites-section");
  const list = $("invites-list");
  if (!section || !list) return;
  list.replaceChildren();
  section.classList.toggle("hidden", state.invites.length === 0);
  renderRoomsTab();
  syncFriendsEmptyState();

  for (const inv of state.invites) {
    const row = document.createElement("div");
    row.className = "tg-row tg-row-invite";

    const avWrap = document.createElement("div");
    avWrap.className = "avatar-wrap";
    avWrap.appendChild(
      buildAvatarElement(inv.fromName || "Друг", inv.fromColorIndex || 0, inv.fromAvatarBase64 || "", "avatar-md")
    );
    const dot = document.createElement("span");
    dot.className = "presence-dot in-room";
    avWrap.appendChild(dot);

    const main = document.createElement("div");
    main.className = "tg-row-main";
    const nameEl = document.createElement("span");
    nameEl.className = "tg-row-name";
    nameEl.textContent = inv.fromName || "Друг";
    const sub = document.createElement("span");
    sub.className = "tg-row-sub in-room";
    sub.textContent = "Зовёт вас в голосовой чат";
    main.appendChild(nameEl);
    main.appendChild(sub);

    const actions = document.createElement("div");
    actions.className = "tg-row-actions";

    const joinBtn = document.createElement("button");
    joinBtn.type = "button";
    joinBtn.className = "btn btn-primary btn-xs";
    joinBtn.textContent = "Принять";
    joinBtn.addEventListener("click", async () => {
      joinBtn.disabled = true;
      const code = inv.roomCode;
      deleteRoomInvite(state.db, state.user.uid, inv.id);
      if (isValidRoomCode(code)) {
        await joinRoomByCode(code, inv.fromName || "Друг");
      }
    });

    const declineBtn = document.createElement("button");
    declineBtn.type = "button";
    declineBtn.className = "btn btn-danger-soft btn-xs";
    declineBtn.textContent = "Отклонить";
    declineBtn.addEventListener("click", () => {
      declineRoomInvite(state.db, state.user.uid, inv.id);
      showToast("Вызов отклонён");
    });

    actions.appendChild(joinBtn);
    actions.appendChild(declineBtn);

    row.appendChild(avWrap);
    row.appendChild(main);
    row.appendChild(actions);
    list.appendChild(row);
  }
}

function renderFriendRequests() {
  const section = $("requests-section");
  const list = $("requests-list");
  if (!section || !list) return;
  list.replaceChildren();
  section.classList.toggle("hidden", state.friendRequests.length === 0);
  syncFriendsEmptyState();

  for (const req of state.friendRequests) {
    const row = document.createElement("div");
    row.className = "tg-row tg-row-request";

    row.appendChild(
      buildAvatarElement(req.fromName || "?", req.fromColorIndex || 0, req.fromAvatarBase64 || "", "avatar-md")
    );

    const main = document.createElement("div");
    main.className = "tg-row-main";
    const titleLine = document.createElement("div");
    titleLine.className = "tg-row-title-line";
    const nameEl = document.createElement("span");
    nameEl.className = "tg-row-name";
    nameEl.textContent = req.fromName || "Пользователь";
    titleLine.appendChild(nameEl);
    if (req.fromTag) {
      const tagEl = document.createElement("span");
      tagEl.className = "tg-row-tag";
      tagEl.textContent = `#${req.fromTag}`;
      titleLine.appendChild(tagEl);
    }
    const sub = document.createElement("span");
    sub.className = "tg-row-sub online";
    sub.textContent = "Хочет добавить вас в друзья";
    main.appendChild(titleLine);
    main.appendChild(sub);

    const actions = document.createElement("div");
    actions.className = "tg-row-actions";

    const acceptBtn = document.createElement("button");
    acceptBtn.type = "button";
    acceptBtn.className = "btn btn-primary btn-xs";
    acceptBtn.textContent = "Принять";
    acceptBtn.addEventListener("click", async () => {
      acceptBtn.disabled = true;
      try {
        await acceptFriendRequest(state.db, state.profile, req);
        showToast(`${req.fromName || "Друг"} добавлен в друзья`);
      } catch (err) {
        setBanner("home-error", mapFirestoreError(err));
        acceptBtn.disabled = false;
      }
    });

    const declineBtn = document.createElement("button");
    declineBtn.type = "button";
    declineBtn.className = "btn btn-danger-soft btn-xs";
    declineBtn.textContent = "Отклонить";
    declineBtn.addEventListener("click", async () => {
      declineBtn.disabled = true;
      try {
        await declineFriendRequest(state.db, req);
        showToast("Заявка отклонена");
      } catch (err) {
        setBanner("home-error", mapFirestoreError(err));
        declineBtn.disabled = false;
      }
    });

    actions.appendChild(acceptBtn);
    actions.appendChild(declineBtn);

    row.appendChild(main);
    row.appendChild(actions);
    list.appendChild(row);
  }
}

function loadCallHistory() {
  try {
    const raw = JSON.parse(localStorage.getItem(CALL_HISTORY_STORAGE_KEY) || "[]");
    return Array.isArray(raw) ? raw.slice(0, 30) : [];
  } catch (_) {
    return [];
  }
}

function recordCallHistoryEntry({ direction, label, durationSec = 0 }) {
  const entry = {
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    direction: direction === "joined" ? "joined" : "started",
    label: String(label || "Голосовой чат").slice(0, 60),
    durationSec: Math.max(0, Math.round(Number(durationSec) || 0)),
    endedAt: Date.now(),
  };
  state.callHistory = [entry, ...loadCallHistory()].slice(0, 30);
  try {
    localStorage.setItem(CALL_HISTORY_STORAGE_KEY, JSON.stringify(state.callHistory));
  } catch (_) {
    // ignore storage quota errors
  }
  renderCallsTab();
}

function formatCallDuration(sec) {
  const total = Math.max(0, Math.round(sec || 0));
  if (total < 60) return `${total} сек`;
  if (total >= 3600) {
    const hours = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    return `${hours} ч ${String(mins).padStart(2, "0")} мин`;
  }
  const mins = Math.floor(total / 60);
  return `${mins} мин`;
}

function formatShortDate(ms) {
  try {
    return new Date(ms).toLocaleString("ru-RU", {
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch (_) {
    return "";
  }
}

function setHomeTab(tab) {
  const next = tab === "rooms" || tab === "calls" ? tab : "friends";
  state.homeTab = next;

  const tabMap = {
    friends: ["home-tab-friends", "home-panel-friends"],
    rooms: ["home-tab-rooms", "home-panel-rooms"],
    calls: ["home-tab-calls", "home-panel-calls"],
  };
  Object.entries(tabMap).forEach(([key, [btnId, panelId]]) => {
    const active = key === next;
    const btn = $(btnId);
    const panel = $(panelId);
    if (btn) {
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    }
    if (panel) {
      panel.classList.toggle("active", active);
      panel.classList.toggle("hidden", !active);
    }
  });
}

function syncFriendsEmptyState() {
  const emptyEl = $("friends-empty");
  const headEl = $("friends-section-head");
  if (!emptyEl) return;
  const hasQuery = Boolean(state.homeSearchQuery.trim());
  const hasAny = state.friends.length > 0 || state.friendRequests.length > 0 || state.invites.length > 0;
  emptyEl.classList.toggle("hidden", hasAny || hasQuery);
  if (headEl) headEl.classList.toggle("hidden", state.friends.length === 0);
}

function makeCallDirectionSvg() {
  const { svgNS, svg } = makeSvgIcon(19, 19, 2);
  const path = document.createElementNS(svgNS, "path");
  path.setAttribute(
    "d",
    "M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"
  );
  svg.appendChild(path);
  return svg;
}

function renderFriends() {
  const list = $("friends-list");
  const countEl = $("friends-count");
  if (!list || !countEl) return;

  list.replaceChildren();
  const q = state.homeSearchQuery.trim().toLowerCase();
  const allEnriched = state.friends.map(getFriendPresence).sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    return a.displayName.localeCompare(b.displayName, "ru");
  });
  const filtered = q
    ? allEnriched.filter((f) => {
        const handle = `${f.displayName}#${f.tag || ""}`.toLowerCase();
        return f.displayName.toLowerCase().includes(q) || handle.includes(q);
      })
    : allEnriched;

  countEl.textContent = String(allEnriched.length);
  syncFriendsEmptyState();
  renderRoomsTab();

  if (q && filtered.length === 0) {
    const empty = document.createElement("p");
    empty.className = "hint-text center-text";
    empty.style.padding = "28px 18px";
    empty.textContent = q.includes("#")
      ? "Нажмите на лупу в поиске, чтобы найти пользователя по точному Ник#тег."
      : "Среди друзей совпадений не найдено.";
    list.appendChild(empty);
    return;
  }

  for (const f of filtered) {
    const row = document.createElement("div");
    row.className = "tg-row";

    const avWrap = document.createElement("div");
    avWrap.className = "avatar-wrap";
    avWrap.appendChild(buildAvatarElement(f.displayName, f.avatarColorIndex, f.avatarBase64, "avatar-md"));
    const dot = document.createElement("span");
    dot.className = `presence-dot${f.inRoom ? " in-room" : f.online ? " online" : ""}`;
    avWrap.appendChild(dot);

    const main = document.createElement("div");
    main.className = "tg-row-main";
    const titleLine = document.createElement("div");
    titleLine.className = "tg-row-title-line";
    const nameEl = document.createElement("span");
    nameEl.className = "tg-row-name";
    nameEl.textContent = f.displayName;
    titleLine.appendChild(nameEl);
    if (f.tag) {
      const tagEl = document.createElement("span");
      tagEl.className = "tg-row-tag";
      tagEl.textContent = `#${f.tag}`;
      titleLine.appendChild(tagEl);
    }

    const sub = document.createElement("span");
    sub.className = `tg-row-sub${f.inRoom ? " in-room" : f.online ? " online" : ""}`;
    sub.textContent = f.inRoom ? "В комнате" : f.online ? "В сети" : "Не в сети";
    main.appendChild(titleLine);
    main.appendChild(sub);

    const actions = document.createElement("div");
    actions.className = "tg-row-actions";

    if (f.inRoom && f.activeRoomCode) {
      const joinBtn = document.createElement("button");
      joinBtn.type = "button";
      joinBtn.className = "btn btn-mint btn-sm";
      joinBtn.textContent = "Войти";
      joinBtn.addEventListener("click", () => joinRoomByCode(f.activeRoomCode, f.displayName));
      actions.appendChild(joinBtn);
    } else {
      const callBtn = document.createElement("button");
      callBtn.type = "button";
      callBtn.className = "btn-friend-call";
      callBtn.title = `Позвонить ${f.displayName}`;
      callBtn.setAttribute("aria-label", `Позвонить ${f.displayName}`);
      callBtn.appendChild(makePhoneSvg(16));
      callBtn.addEventListener("click", async () => {
        if (state.isBusy) return;
        await createRoom(f);
      });
      actions.appendChild(callBtn);
    }

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "icon-btn icon-btn-sm icon-btn-danger";
    delBtn.title = `Удалить ${f.displayName}`;
    delBtn.setAttribute("aria-label", `Удалить ${f.displayName}`);
    delBtn.appendChild(makeTrashSvg());
    delBtn.addEventListener("click", () => {
      state.pendingRemoveFriend = f;
      $("modal-remove-friend-body").textContent = `Удалить «${f.displayName}» из друзей? Вы сможете добавить его снова по Ник#тег.`;
      $("modal-remove-friend").classList.remove("hidden");
    });
    actions.appendChild(delBtn);

    row.appendChild(avWrap);
    row.appendChild(main);
    row.appendChild(actions);
    list.appendChild(row);
  }
}

function renderRoomsTab() {
  const list = $("rooms-list");
  const empty = $("rooms-empty");
  const head = $("rooms-panel-head");
  const label = $("nav-rooms-label");
  if (!list || !empty) return;

  list.replaceChildren();
  const q = state.homeSearchQuery.trim().toLowerCase();

  // Deduplicate active rooms by roomCode (invites + friends in room)
  const roomMap = new Map();
  for (const inv of state.invites) {
    if (!isValidRoomCode(inv.roomCode)) continue;
    roomMap.set(inv.roomCode, {
      roomCode: inv.roomCode,
      hostName: inv.fromName || "Друг",
      avatarColorIndex: Number(inv.fromColorIndex) || 0,
      avatarBase64: inv.fromAvatarBase64 || "",
      invited: true,
      inviteId: inv.id,
      names: [inv.fromName || "Друг"],
    });
  }
  for (const fr of state.friends.map(getFriendPresence)) {
    if (!fr.inRoom || !isValidRoomCode(fr.activeRoomCode)) continue;
    const existing = roomMap.get(fr.activeRoomCode);
    if (existing) {
      if (!existing.names.includes(fr.displayName)) existing.names.push(fr.displayName);
    } else {
      roomMap.set(fr.activeRoomCode, {
        roomCode: fr.activeRoomCode,
        hostName: fr.displayName,
        avatarColorIndex: fr.avatarColorIndex,
        avatarBase64: fr.avatarBase64,
        invited: false,
        inviteId: "",
        names: [fr.displayName],
      });
    }
  }

  const allRooms = [...roomMap.values()];
  if (label) {
    label.textContent = allRooms.length > 0 ? `Комнаты (${allRooms.length})` : "Комнаты";
  }

  const visible = q
    ? allRooms.filter((r) => r.names.some((n) => n.toLowerCase().includes(q)))
    : allRooms;

  empty.classList.toggle("hidden", visible.length > 0);
  if (head) head.classList.toggle("hidden", visible.length === 0);
  if (visible.length === 0) return;

  for (const rm of visible) {
    const row = document.createElement("div");
    row.className = `tg-row${rm.invited ? " tg-row-invite" : ""}`;

    const avWrap = document.createElement("div");
    avWrap.className = "avatar-wrap";
    avWrap.appendChild(buildAvatarElement(rm.hostName, rm.avatarColorIndex, rm.avatarBase64, "avatar-md"));
    const dot = document.createElement("span");
    dot.className = "presence-dot in-room";
    avWrap.appendChild(dot);

    const main = document.createElement("div");
    main.className = "tg-row-main";
    const title = document.createElement("span");
    title.className = "tg-row-name";
    title.textContent = rm.names.length > 1 ? `Чат: ${rm.names.join(", ")}` : rm.hostName;
    const sub = document.createElement("span");
    sub.className = "tg-row-sub in-room";
    sub.textContent = rm.invited ? "Приглашение в голосовой чат" : "Активный голосовой чат";
    main.appendChild(title);
    main.appendChild(sub);

    const actions = document.createElement("div");
    actions.className = "tg-row-actions";
    const joinBtn = document.createElement("button");
    joinBtn.type = "button";
    joinBtn.className = rm.invited ? "btn btn-primary btn-xs" : "btn btn-mint btn-sm";
    joinBtn.textContent = rm.invited ? "Принять" : "Войти";
    joinBtn.addEventListener("click", async () => {
      if (state.isBusy) return;
      joinBtn.disabled = true;
      if (rm.inviteId) deleteRoomInvite(state.db, state.user.uid, rm.inviteId);
      try {
        await joinRoomByCode(rm.roomCode, rm.hostName);
      } finally {
        if (!state.roomCode) joinBtn.disabled = false;
      }
    });
    actions.appendChild(joinBtn);
    if (rm.invited && rm.inviteId) {
      const declineBtn = document.createElement("button");
      declineBtn.type = "button";
      declineBtn.className = "btn btn-danger-soft btn-xs";
      declineBtn.textContent = "Отклонить";
      declineBtn.addEventListener("click", () => {
        declineRoomInvite(state.db, state.user.uid, rm.inviteId);
        showToast("Вызов отклонён");
      });
      actions.appendChild(declineBtn);
    }

    row.appendChild(avWrap);
    row.appendChild(main);
    row.appendChild(actions);
    list.appendChild(row);
  }
}

function renderCallsTab() {
  const list = $("calls-list");
  const empty = $("calls-empty");
  if (!list || !empty) return;

  list.replaceChildren();
  const entries = state.callHistory || [];
  empty.classList.toggle("hidden", entries.length > 0);
  if (entries.length === 0) return;

  for (const item of entries) {
    const row = document.createElement("div");
    row.className = "tg-row";

    const icon = document.createElement("div");
    icon.className = `tg-call-icon${item.direction === "started" ? " outgoing" : ""}`;
    icon.appendChild(makeCallDirectionSvg());

    const main = document.createElement("div");
    main.className = "tg-row-main";
    const title = document.createElement("span");
    title.className = "tg-row-name";
    title.textContent = item.label || "Голосовой чат";
    const sub = document.createElement("span");
    sub.className = "tg-row-sub";
    const dirLabel = item.direction === "started" ? "Исходящий" : "Вход в комнату";
    const dur = item.durationSec > 0 ? ` · ${formatCallDuration(item.durationSec)}` : "";
    const when = item.endedAt ? ` · ${formatShortDate(item.endedAt)}` : "";
    sub.textContent = `${dirLabel}${dur}${when}`;
    main.appendChild(title);
    main.appendChild(sub);

    row.appendChild(icon);
    row.appendChild(main);
    list.appendChild(row);
  }
}

async function handleHomeSearchSubmit(event) {
  event.preventDefault();
  const raw = $("input-home-search").value.trim();
  state.homeSearchQuery = raw;
  if (!raw) {
    renderFriends();
    return;
  }
  if (raw.includes("#")) {
    openAddFriendModal();
    $("input-friend-tag").value = raw;
    await handleFriendSearch({ preventDefault() {} });
    return;
  }
  renderFriends();
  // If user is on friends tab with no friend matches but rooms match, switch to rooms tab
  const q = raw.toLowerCase();
  const anyFriendMatch = state.friends.some((f) => (f.displayName || "").toLowerCase().includes(q));
  const anyRoomMatch =
    state.invites.some((inv) => (inv.fromName || "").toLowerCase().includes(q)) ||
    state.friends.map(getFriendPresence).some((fr) => fr.inRoom && fr.displayName.toLowerCase().includes(q));
  if (!anyFriendMatch && anyRoomMatch) {
    setHomeTab("rooms");
  }
}

// --- ADD FRIEND MODAL (#tag PRIMARY, INVITE LINK OPTIONAL) ---
function openAddFriendModal() {
  setBanner("add-friend-error", "");
  const res = $("add-friend-result");
  res.replaceChildren();
  res.classList.add("hidden");
  $("input-friend-tag").value = "";
  if (state.profile) {
    $("add-friend-my-tag").textContent = formatFullHandle(state.profile);
  }
  $("modal-add-friend").classList.remove("hidden");
}

function renderSearchResultCard(foundProfile) {
  const host = $("add-friend-result");
  host.replaceChildren();
  host.classList.remove("hidden");

  if (!foundProfile) {
    const empty = document.createElement("p");
    empty.className = "hint-text center-text";
    empty.textContent = "Пользователь с таким тегом не найден.";
    host.appendChild(empty);
    return;
  }

  const card = document.createElement("div");
  card.className = "search-result-card";
  card.appendChild(
    buildAvatarElement(
      foundProfile.displayName || "?",
      foundProfile.avatarColorIndex || 0,
      foundProfile.avatarBase64 || "",
      "avatar-md"
    )
  );

  const main = document.createElement("div");
  main.className = "tg-row-main";
  const nameEl = document.createElement("span");
  nameEl.className = "tg-row-name";
  nameEl.textContent = foundProfile.displayName || "Пользователь";
  const tagEl = document.createElement("span");
  tagEl.className = "tg-row-sub mono";
  tagEl.textContent = formatFullHandle(foundProfile);
  main.appendChild(nameEl);
  main.appendChild(tagEl);

  card.appendChild(main);

  const isMe = foundProfile.uid === state.user?.uid;
  const alreadyFriend = state.friends.some((f) => f.uid === foundProfile.uid);

  if (isMe) {
    const pill = document.createElement("span");
    pill.className = "pill pill-accent";
    pill.textContent = "Это вы";
    card.appendChild(pill);
  } else if (alreadyFriend) {
    const pill = document.createElement("span");
    pill.className = "pill pill-mint";
    pill.textContent = "В друзьях";
    card.appendChild(pill);
  } else {
    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.className = "btn btn-primary btn-sm";
    addBtn.textContent = "Добавить";
    addBtn.addEventListener("click", async () => {
      addBtn.disabled = true;
      setBanner("add-friend-error", "");
      try {
        await sendFriendRequest(state.db, state.profile, foundProfile.uid);
        addBtn.textContent = "Отправлено";
        showToast(`Заявка отправлена: ${foundProfile.displayName}`);
      } catch (err) {
        setBanner("add-friend-error", err?.message || mapFirestoreError(err));
        addBtn.disabled = false;
      }
    });
    card.appendChild(addBtn);
  }

  host.appendChild(card);
}

async function loadFriendPreviewByUid(uid) {
  setBanner("add-friend-error", "");
  try {
    const found = await findUserByUid(state.db, uid);
    renderSearchResultCard(found);
  } catch (err) {
    setBanner("add-friend-error", mapFirestoreError(err));
  }
}

async function loadFriendPreviewByTag(rawTag) {
  setBanner("add-friend-error", "");
  const input = $("input-friend-tag");
  if (input) input.value = rawTag;
  try {
    const found = await findUserByTag(state.db, rawTag);
    renderSearchResultCard(found);
  } catch (err) {
    setBanner("add-friend-error", err?.message || mapFirestoreError(err));
  }
}

async function handleFriendSearch(event) {
  event.preventDefault();
  setBanner("add-friend-error", "");
  const btn = $("btn-search-friend");
  btn.disabled = true;
  try {
    const found = await findUserByTag(state.db, $("input-friend-tag").value);
    renderSearchResultCard(found);
  } catch (err) {
    const res = $("add-friend-result");
    res.replaceChildren();
    res.classList.add("hidden");
    setBanner("add-friend-error", err?.message || mapFirestoreError(err));
  } finally {
    btn.disabled = false;
  }
}

// --- INVITE FRIENDS INSIDE ROOM ---
function openInviteFriendsModal() {
  renderInviteFriendsModal();
  $("modal-invite-friends").classList.remove("hidden");
}

function renderInviteFriendsModal() {
  const list = $("invite-friends-list");
  const empty = $("invite-friends-empty");
  if (!list || !empty) return;
  list.replaceChildren();

  const enriched = state.friends.map(getFriendPresence).sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    return a.displayName.localeCompare(b.displayName, "ru");
  });

  empty.classList.toggle("hidden", enriched.length > 0);
  const memberSet = new Set(state.participants.map((p) => p.userId));

  for (const f of enriched) {
    const row = document.createElement("div");
    row.className = "tg-row";

    const avWrap = document.createElement("div");
    avWrap.className = "avatar-wrap";
    avWrap.appendChild(buildAvatarElement(f.displayName, f.avatarColorIndex, f.avatarBase64, "avatar-md"));
    const dot = document.createElement("span");
    dot.className = `presence-dot${f.inRoom ? " in-room" : f.online ? " online" : ""}`;
    avWrap.appendChild(dot);

    const main = document.createElement("div");
    main.className = "tg-row-main";
    const nameEl = document.createElement("span");
    nameEl.className = "tg-row-name";
    nameEl.textContent = f.displayName;
    const sub = document.createElement("span");
    sub.className = `tg-row-sub${f.inRoom ? " in-room" : f.online ? " online" : ""}`;
    sub.textContent = memberSet.has(f.uid)
      ? "Уже в этом чате"
      : f.inRoom
        ? "В комнате"
        : f.online
          ? "В сети"
          : "Не в сети";
    main.appendChild(nameEl);
    main.appendChild(sub);

    const actions = document.createElement("div");
    actions.className = "tg-row-actions";
    if (memberSet.has(f.uid)) {
      const pill = document.createElement("span");
      pill.className = "pill pill-mint";
      pill.textContent = "Здесь";
      actions.appendChild(pill);
    } else {
      const btn = document.createElement("button");
      btn.type = "button";
      const sent = state.invitedRecently.has(f.uid);
      btn.className = sent ? "btn btn-outline btn-sm" : "btn btn-primary btn-sm";
      btn.disabled = sent;
      btn.textContent = sent ? "Позвано" : "Позвать";
      btn.addEventListener("click", async () => {
        if (!state.roomCode || !state.profile) return;
        btn.disabled = true;
        try {
          const inviteId = await sendRoomInvite(state.db, state.profile, f.uid, state.roomCode);
          state.invitedRecently.add(f.uid);
          btn.textContent = "Позвано";
          btn.className = "btn btn-outline btn-sm";
          if (inviteId) {
            trackSentInvite(state.roomCode, f.uid, f.displayName, inviteId);
          } else {
            showToast(`Приглашение отправлено: ${f.displayName}`);
          }
        } catch (err) {
          btn.disabled = false;
          showToast(mapFirestoreError(err));
        }
      });
      actions.appendChild(btn);
    }

    row.appendChild(avWrap);
    row.appendChild(main);
    row.appendChild(actions);
    list.appendChild(row);
  }
}

// --- AUTH ---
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
      // dismissed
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
        "Встроенный браузер или Safari заблокировал окно входа Google. Скопируйте ссылку и откройте её в Chrome или Safari вручную."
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
  if (state.user?.uid) {
    await markMyPresenceOffline(state.db, state.user.uid);
  }
  stopHomeSocialListeners();
  await signOut(state.auth);
}

function clearSentInviteEntry(entry) {
  if (entry?.unsub) {
    try { entry.unsub(); } catch (_) {}
    entry.unsub = null;
  }
}

function removeSentInviteByFriend(friendUid) {
  const remaining = [];
  for (const entry of state.sentInvites) {
    if (entry.friendUid === friendUid) {
      clearSentInviteEntry(entry);
    } else {
      remaining.push(entry);
    }
  }
  state.sentInvites = remaining;
}

function trackSentInvite(roomCode, friendUid, friendName, inviteId) {
  if (!roomCode || !friendUid || !inviteId || !state.user || !state.profile) return;
  const safeName = friendName || "Друг";
  const presence = getFriendPresence({ uid: friendUid, displayName: safeName });
  const isOnlineNow = Boolean(presence.online || presence.inRoom);

  removeSentInviteByFriend(friendUid);

  const entry = {
    roomCode,
    friendUid,
    friendName: safeName,
    inviteId,
    wasOnline: isOnlineNow,
    notifiedOffline: !isOnlineNow,
    unsub: null,
  };

  if (!isOnlineNow) {
    showToast(`${safeName} сейчас не в сети — приглашение отправлено`, 3800);
    sendSystemMessage(
      roomCode,
      state.user.uid,
      state.profile.displayName,
      `${safeName} сейчас не в сети — приглашение отправлено.`
    );
  } else {
    showToast(`Приглашение отправлено: ${safeName}`);
  }

  const inviteRef = doc(state.db, "users", friendUid, "invites", inviteId);
  let notifiedDecline = false;
  state.sentInvites.push(entry);
  entry.unsub = onSnapshot(
    inviteRef,
    (snap) => {
      if (state.roomCode !== roomCode) return;
      if (!snap.exists()) return;
      const data = snap.data();
      if (data?.status === "declined" && !notifiedDecline) {
        notifiedDecline = true;
        removeSentInviteByFriend(friendUid);
        state.invitedRecently.delete(friendUid);
        deleteDoc(inviteRef).catch(() => {});
        if (!$("modal-invite-friends")?.classList.contains("hidden")) {
          renderInviteFriendsModal();
        }
        showToast(`${safeName} отклонил(а) вызов`, 4200);
        if (state.user && state.profile) {
          sendSystemMessage(
            roomCode,
            state.user.uid,
            state.profile.displayName,
            `${safeName} отклонил вызов.`
          );
        }
      }
    },
    () => {
      // Expected when the invite doc is deleted right after the friend accepts or caller leaves
      clearSentInviteEntry(entry);
      state.sentInvites = state.sentInvites.filter((e) => e !== entry);
    }
  );
}

function checkPendingInvitesOffline() {
  if (!state.roomCode || !state.user || !state.profile || state.sentInvites.length === 0) return;
  const memberSet = new Set(state.participants.map((p) => p.userId));
  const remaining = [];
  for (const entry of state.sentInvites) {
    if (entry.roomCode !== state.roomCode) {
      clearSentInviteEntry(entry);
      continue;
    }
    if (memberSet.has(entry.friendUid)) {
      clearSentInviteEntry(entry);
      state.invitedRecently.delete(entry.friendUid);
      continue;
    }
    const presence = getFriendPresence({ uid: entry.friendUid, displayName: entry.friendName });
    if (presence.online || presence.inRoom) {
      entry.wasOnline = true;
      entry.notifiedOffline = false;
    } else if (!entry.notifiedOffline) {
      entry.notifiedOffline = true;
      showToast(`${entry.friendName} вышел из сети`, 4200);
      sendSystemMessage(
        state.roomCode,
        state.user.uid,
        state.profile.displayName,
        `${entry.friendName} вышел из сети.`
      );
    }
    remaining.push(entry);
  }
  state.sentInvites = remaining;
}

// --- ROOM OPERATIONS (NO ROOM CODES SHOWN IN UI) ---
async function createRoom(inviteFriend = null) {
  if (state.isBusy || state.isLeaving || !state.user || !state.profile) return;
  const targetFriend = inviteFriend && inviteFriend.uid ? inviteFriend : null;
  const nickname = state.profile.displayName;
  setBanner("home-error", "");
  setBusy(true);

  const engine = prepareVoiceEngine(state.user.uid);
  try {
    const micGranted = await engine.start(true);
    if (!state.user || state.isLeaving) {
      engine.shutdown();
      return;
    }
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
      avatarColorIndex: Number(state.profile.avatarColorIndex) || 0,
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

    if (targetFriend) {
      sendSystemMessage(roomCode, uid, nickname, `Вызов отправлен: ${targetFriend.displayName}. Ожидание ответа…`);
      state.callStartedAt = Date.now();
      state.currentCallMeta = { direction: "outgoing", label: targetFriend.displayName };
      enterRoomScreen(roomCode, engine);
      try {
        const inviteId = await sendRoomInvite(state.db, state.profile, targetFriend.uid, roomCode);
        state.invitedRecently.add(targetFriend.uid);
        if (inviteId) {
          trackSentInvite(roomCode, targetFriend.uid, targetFriend.displayName, inviteId);
        } else {
          showToast(`Звоним ${targetFriend.displayName}…`);
        }
      } catch (invErr) {
        showToast(`Не удалось отправить вызов: ${mapFirestoreError(invErr)}`);
      }
    } else {
      sendSystemMessage(roomCode, uid, nickname, "Голосовой чат создан. Нажмите «Пригласить», чтобы позвать друзей.");
      state.callStartedAt = Date.now();
      state.currentCallMeta = { direction: "started", label: "Голосовой чат" };
      enterRoomScreen(roomCode, engine);
    }
  } catch (err) {
    engine.shutdown();
    setBanner("home-error", mapFirestoreError(err));
  } finally {
    setBusy(false);
  }
}

async function joinRoomByCode(rawRoomCode, friendLabel = "") {
  if (state.isBusy || state.isLeaving || !state.user || !state.profile) return;
  const roomCode = String(rawRoomCode || "").trim().toUpperCase();
  if (!isValidRoomCode(roomCode)) {
    setBanner("home-error", "Эта комната больше недоступна.");
    return;
  }
  const nickname = state.profile.displayName;
  setBanner("home-error", "");
  setBusy(true);

  const engine = prepareVoiceEngine(state.user.uid, roomCode);
  try {
    const micGranted = await engine.start(true);
    if (!state.user || state.isLeaving) {
      engine.shutdown();
      return;
    }
    const uid = state.user.uid;
    const roomRef = doc(state.db, "rooms", roomCode);
    const snap = await getDoc(roomRef);
    if (!snap.exists()) {
      throw new Error("Друг уже завершил звонок.");
    }
    const data = snap.data();
    if (data.status !== "active") {
      throw new Error("Этот звонок уже завершён.");
    }
    const expiresMs = data.expiresAt?.toMillis?.() || 0;
    if (expiresMs <= Date.now()) {
      throw new Error("Срок действия звонка истёк.");
    }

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

    // ALL reads BEFORE ALL writes
    await runTransaction(state.db, async (tx) => {
      const freshSnap = await tx.get(roomRef);
      if (!freshSnap.exists()) throw new Error("Друг уже завершил звонок.");
      const fresh = freshSnap.data();
      if (fresh.status !== "active") throw new Error("Этот звонок уже завершён.");
      if ((fresh.expiresAt?.toMillis?.() || 0) <= Date.now()) {
        throw new Error("Срок действия звонка истёк.");
      }

      const members = Array.isArray(fresh.memberUids) ? fresh.memberUids : [];
      const alreadyMember = members.includes(uid);
      if (!alreadyMember && members.length >= MAX_ROOM_PARTICIPANTS) {
        throw new Error(`В чате уже ${MAX_ROOM_PARTICIPANTS} из ${MAX_ROOM_PARTICIPANTS} участников.`);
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
          avatarColorIndex: Number(state.profile.avatarColorIndex) || 0,
          muted: !micGranted,
          audioState: initialAudioState,
          lastSeenAt: serverTimestamp(),
        };
        if (state.profile.avatarBase64 && state.profile.avatarBase64.length <= 180_000) {
          partUpdate.avatarBase64 = state.profile.avatarBase64;
        } else {
          partUpdate.avatarBase64 = deleteField();
        }
        tx.update(partRef, partUpdate);
      } else {
        const participantPayload = {
          userId: uid,
          displayName: nickname,
          avatarColorIndex: Number(state.profile.avatarColorIndex) || 0,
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

    sendSystemMessage(roomCode, uid, nickname, `${nickname} присоединился к чату.`);
    state.callStartedAt = Date.now();
    state.currentCallMeta = {
      direction: "joined",
      label: friendLabel ? `Звонок: ${friendLabel}` : "Голосовой чат",
    };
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
    hideIp: state.hideIp,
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
    onNotificationPermission: (perm) => {
      if (perm === "granted") {
        syncCallNotification({ force: true });
      }
    },
  });
}

function enterRoomScreen(roomCode, engine) {
  state.roomCode = roomCode;
  state.voiceEngine = engine;
  engine.roomCode = roomCode;
  engine.setupMediaSession?.();
  state.handledSignalIds.clear();
  state.invitedRecently.clear();
  state.sentInvites = [];
  state.roomJoinedAtMs = Date.now();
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

  setBanner("room-error-banner", "");
  $("room-mic-banner").classList.toggle("hidden", engine.hasMicPermission);
  $("room-audio-unlock-banner").classList.add("hidden");
  updateMicControlsUI();
  updateVoiceEffectUI();
  updateAudioHealthUI();
  updateAudioSettingsButtonUI();
  const countPill = $("room-count-pill");
  if (countPill) countPill.textContent = `1/${MAX_ROOM_PARTICIPANTS}`;
  const tabLabel = $("tab-participants-label");
  if (tabLabel) tabLabel.textContent = "Участники";
  setActiveTab("participants");

  showScreen("room");
  updateMyPresence(state.db, state.user.uid, roomCode);
  startRoomListeners(roomCode);
  startHeartbeatAndSpeakingLoops(roomCode);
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
          showClosedModal("Звонок был удалён.");
          return;
        }
        const room = snap.data();
        state.room = room;
        if (room.status !== "active") {
          showClosedModal("Звонок был завершён.");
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
        // Clear invitedRecently for anyone currently in the room so they can be re-invited if they leave later
        for (const p of list) {
          if (p.userId) state.invitedRecently.delete(p.userId);
        }
        const peerUids = list.map((p) => p.userId).filter((u) => u && u !== uid);
        state.voiceEngine?.syncPeers(peerUids);
        const countPill = $("room-count-pill");
        if (countPill) countPill.textContent = `${Math.max(1, list.length)}/${MAX_ROOM_PARTICIPANTS}`;
        const tabLabel = $("tab-participants-label");
        if (tabLabel) tabLabel.textContent = "Участники";
        renderParticipants();
        checkPendingInvitesOffline();
        syncCallNotification();
        if (!$("modal-invite-friends").classList.contains("hidden")) {
          renderInviteFriendsModal();
        }
      },
      (err) => console.warn("Participants listener error:", err)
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
      (err) => console.warn("Messages listener error:", err)
    )
  );

  state.unsubscribers.push(
    onSnapshot(
      query(
        collection(state.db, "rooms", roomCode, "signals"),
        where("toUid", "==", uid)
      ),
      (snap) => {
        const kindOrder = { offer: 0, answer: 1, ice: 2, bye: 3 };
        const addedDocs =
          typeof snap.docChanges === "function"
            ? snap.docChanges().filter((c) => c.type === "added").map((c) => c.doc)
            : snap.docs;
        const freshDocs = addedDocs
          .filter((docSnap) => !state.handledSignalIds.has(docSnap.id))
          .map((docSnap) => ({ docSnap, signal: docSnap.data() }))
          .sort((a, b) => {
            const ta = getTimestampMs(a.signal.createdAt);
            const tb = getTimestampMs(b.signal.createdAt);
            if (ta !== tb) return ta - tb;
            return (kindOrder[a.signal.kind] ?? 9) - (kindOrder[b.signal.kind] ?? 9);
          });

        const minByeValidMs = state.roomJoinedAtMs ? state.roomJoinedAtMs - 120_000 : 0;
        freshDocs.forEach(({ docSnap, signal }) => {
          state.handledSignalIds.add(docSnap.id);
          if (state.handledSignalIds.size > 4000) {
            const oldest = state.handledSignalIds.values().next().value;
            if (oldest !== undefined) state.handledSignalIds.delete(oldest);
          }
          const tsMs = getTimestampMs(signal.createdAt);
          // Only filter stale "bye" signals by local clock so device clock skew never drops live offers/answers/ICE.
          if (signal.kind === "bye" && minByeValidMs && tsMs > 0 && tsMs < minByeValidMs) {
            deleteDoc(docSnap.ref).catch(() => {});
            return;
          }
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
  updateMyPresence(state.db, uid, roomCode);
  refreshCachedIdToken(state.user);
}

function startHeartbeatAndSpeakingLoops(roomCode) {
  clearInterval(state.heartbeatTimer);
  state.heartbeatTimer = setInterval(() => {
    sendHeartbeatNow(roomCode);
  }, HEARTBEAT_INTERVAL_MS);

  // Snappy 120ms speaking loop — bright pulsing ring strictly on .avatar ONLY
  clearInterval(state.speakingTimer);
  state.speakingTimer = setInterval(() => {
    if (!state.voiceEngine) return;
    const map = state.voiceEngine.pollSpeakingLevels();
    const next = new Set();
    for (const [uid, isSpk] of map.entries()) {
      if (isSpk) next.add(uid);
    }
    state.speakingUids = next;
    document.querySelectorAll("[data-participant-card]").forEach((card) => {
      const uid = card.dataset.participantCard;
      const av = card.querySelector(".avatar");
      if (av) av.classList.toggle("speaking", next.has(uid));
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
  }, 120);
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
  return setDoc(doc(collection(state.db, "rooms", roomCode, "signals")), payload).catch((err) => {
    if (state.voiceEngine) {
      state.voiceEngine.lastError = `tx:${kind}:${err?.code || err?.message || "err"}`;
    }
  });
}

function sendSystemMessage(roomCode, uid, senderName, text) {
  setDoc(doc(collection(state.db, "rooms", roomCode, "messages")), {
    senderId: uid,
    senderName: sanitizeDisplayName(senderName) || "Система",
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
      senderName: state.profile?.displayName || "Участник",
      text,
      kind: "chat",
      createdAt: serverTimestamp(),
    });
    input.value = "";
  } catch (_) {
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
  } else if (state.peerHealth.total > 0 && state.peerHealth.connected < state.peerHealth.total) {
    text = "Соединение с собеседником…";
    dotCls = "dot-amber";
  } else {
    text = "Подключено";
    dotCls = "dot-mint";
    pillMint = true;
  }

  $("room-status-text").textContent = text;
  const dot = $("room-status-dot");
  if (dot) dot.className = `status-dot ${dotCls}`;
  const pill = $("room-status-pill");
  if (pill) pill.classList.toggle("mint", pillMint);
  syncCallNotification();
}

// --- WAKE LOCK ---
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
    } catch (_) {}
  }
}

// --- AUDIO DEVICES, SIMPLIFIED MIC LIST & STATUS UI ---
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
  dot.classList.toggle("warn", reconnecting);
  dot.classList.toggle("hidden", !hasHeadset && !reconnecting);
}

function makeDeviceIconSvg(isHeadset, isOutput) {
  const { svgNS, svg } = makeSvgIcon(17, 17, 2);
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
    l1.setAttribute("x1", "12"); l1.setAttribute("y1", "19"); l1.setAttribute("x2", "12"); l1.setAttribute("y2", "23");
    svg.appendChild(l1);
  }
  return svg;
}

function makeCheckSvg() {
  const { svgNS, svg } = makeSvgIcon(11, 11, 3.4);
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
  if (isSelected) check.appendChild(makeCheckSvg());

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

  if (info.outputSelectionSupported && info.outputs.length > 0) {
    outSection.classList.remove("hidden");
    const outItems = buildSimpleOutputOptions(info);

    for (const dev of outItems) {
      outList.appendChild(
        createDeviceCard({
          label: dev.label,
          isSelected: dev.isSelected,
          isHeadset: dev.isHeadset,
          isOutput: true,
          onSelect: async () => {
            const ok = await state.voiceEngine?.setOutputDevice(dev.targetId);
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

const BUILTIN_DEVICE_LABEL_RE =
  /\b(earpiece|receiver|speakerphone|speaker|built[- ]?in|internal|iphone|ipad|ipod|default|communications)\b|приемник|приёмник|динамик|телефон|встроенн|по умолчанию/i;

function formatHeadsetLabel(rawLabel) {
  const label = String(rawLabel || "").trim();
  if (/airpods|earpods|beats/i.test(label)) return label;
  if (/^bluetooth(\s+headset|\s+mic|\s+audio)?$/i.test(label) || /блютуз/i.test(label)) {
    return "Bluetooth-гарнитура";
  }
  if (/\bbluetooth\b/i.test(label)) return "Bluetooth-гарнитура";
  if (/\b(usb|wired)\b/i.test(label)) return "USB-гарнитура";
  return label || "Bluetooth-гарнитура";
}

function buildSimpleOutputOptions(info) {
  const outputs = Array.isArray(info.outputs) ? info.outputs : [];
  const selectedId = info.selectedOutputId || "";
  const isIos = isIosDevice();
  const isMobile = /android|iphone|ipad|ipod/i.test(navigator.userAgent || "") || isIos;

  const isRealHeadset = (d) =>
    d.isHeadset &&
    d.deviceId !== "default" &&
    d.deviceId !== "communications" &&
    !(BUILTIN_DEVICE_LABEL_RE.test(d.label || "") && !/bluetooth|airpods|earpods|beats|buds|usb|wireless|wired|блютуз|carplay/i.test(d.label || ""));
  const headsets = outputs.filter(isRealHeadset);
  const builtins = outputs.filter(
    (d) =>
      !headsets.includes(d) &&
      (d.isBuiltin ||
        d.deviceId === "default" ||
        d.deviceId === "communications" ||
        BUILTIN_DEVICE_LABEL_RE.test(d.label || ""))
  );
  const others = outputs.filter(
    (d) =>
      !headsets.includes(d) &&
      !builtins.includes(d) &&
      d.deviceId !== "default" &&
      d.deviceId !== "communications"
  );

  // Prefer the actual loudspeaker (not earpiece/receiver or default alias) when available
  const concreteLoudspeaker = builtins.find(
    (d) =>
      d.deviceId &&
      d.deviceId !== "default" &&
      d.deviceId !== "communications" &&
      /(speaker|динамик)/i.test(d.label || "") &&
      !/(приемник|приёмник|receiver|earpiece|по умолчанию|default)/i.test(d.label || "")
  );

  const headsetSelected = headsets.some((d) => d.deviceId === selectedId);
  const otherSelected = others.some((d) => d.deviceId === selectedId);

  const options = [
    {
      targetId: concreteLoudspeaker ? concreteLoudspeaker.deviceId : "",
      label: isIos ? "Динамик iPhone" : isMobile ? "Динамик телефона" : "Динамик по умолчанию",
      isHeadset: false,
      isSelected: !headsetSelected && !otherSelected,
    },
  ];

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
      isSelected: h.deviceId === selectedId,
    });
  }

  for (const o of others) {
    options.push({
      targetId: o.deviceId,
      label: o.label || "Внешний динамик",
      isHeadset: true,
      isSelected: o.deviceId === selectedId,
    });
  }

  return options;
}

function buildSimpleInputOptions(info) {
  const inputs = Array.isArray(info.inputs) ? info.inputs : [];
  const activeId = info.activeInputId || info.selectedInputId || "";
  const isIos = isIosDevice();
  const isMobile = /android|iphone|ipad|ipod/i.test(navigator.userAgent || "") || isIos;

  const isRealHeadset = (d) =>
    d.isHeadset &&
    d.deviceId !== "default" &&
    d.deviceId !== "communications" &&
    !(BUILTIN_DEVICE_LABEL_RE.test(d.label || "") && !/bluetooth|airpods|earpods|beats|buds|usb|wireless|wired|блютуз|carplay/i.test(d.label || ""));
  const headsets = inputs.filter(isRealHeadset);
  const builtins = inputs.filter(
    (d) =>
      !headsets.includes(d) &&
      (d.isBuiltin ||
        d.deviceId === "default" ||
        d.deviceId === "communications" ||
        BUILTIN_DEVICE_LABEL_RE.test(d.label || ""))
  );
  const others = inputs.filter(
    (d) =>
      !headsets.includes(d) &&
      !builtins.includes(d) &&
      d.deviceId !== "default" &&
      d.deviceId !== "communications"
  );

  const concreteSpeaker = builtins.find((d) => /speakerphone|built[- ]?in|internal|iphone|ipad/i.test(d.label || ""));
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
      label: isIos ? "Микрофон iPhone" : isMobile ? "Микрофон телефона" : "Встроенный микрофон",
      isHeadset: false,
      isSelected:
        !headsetSelected &&
        !otherSelected &&
        (!activeId || activeId === "default" || builtinIds.has(activeId)),
    },
  ];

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

  if (forceIceRestart) showToast("Восстанавливаем звук…");
  const ok = await state.voiceEngine.recoverAudio(reason, {
    forceIceRestart,
    forceRebind: forceIceRestart,
  });
  sendHeartbeatNow(state.roomCode);
  updateAudioHealthUI();
  updateAudioSettingsButtonUI();
  updateRoomStatusUI();
  if (forceIceRestart) {
    showToast(ok ? "Звук восстановлен" : "Нажмите на экран ещё раз для запуска звука");
  }
}

// --- VOICE EFFECTS ---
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

// --- PARTICIPANTS (PULSING GLOW STRICTLY ON AVATAR ONLY) ---
function renderParticipants() {
  const list = $("participants-list");
  if (!list) return;
  const myUid = state.user?.uid;
  const nextIds = state.participants.map((p) => p.userId).join("|");
  const existingCards = Array.from(list.querySelectorAll("[data-participant-card]"));
  const existingIds = existingCards.map((el) => el.dataset.participantCard).join("|");

  // Patch existing cards in-place so 25s heartbeats never interrupt volume slider dragging
  if (existingCards.length > 0 && existingIds === nextIds) {
    for (const p of state.participants) {
      const card = existingCards.find((el) => el.dataset.participantCard === p.userId);
      if (!card) continue;
      const isSelf = p.userId === myUid;
      const isSpeaking = state.speakingUids.has(p.userId);
      const av = card.querySelector(".avatar");
      if (av) av.classList.toggle("speaking", isSpeaking);
      const nameEl = card.querySelector(".participant-name");
      if (nameEl) nameEl.textContent = `${p.displayName || "Участник"}${isSelf ? " (вы)" : ""}`;
      const badge = peerBadge(p, isSelf);
      const statusPill = card.querySelector(".status-pill");
      if (statusPill) {
        if (!badge) {
          statusPill.className = "status-pill hidden";
        } else {
          statusPill.className = `status-pill${badge.cls ? ` ${badge.cls}` : ""}`;
          const dot = statusPill.querySelector(".status-dot");
          if (dot) dot.className = `status-dot ${badge.dot}`;
          const statusText = statusPill.querySelector("span:last-child");
          if (statusText) statusText.textContent = badge.label;
        }
      }
      const isPeerMuted = Boolean(p.muted || p.audioState === "mic_denied");
      const micIndicator = card.querySelector(".participant-mic-icon");
      if (micIndicator) {
        const prevMuted = micIndicator.dataset.muted === "1";
        if (prevMuted !== isPeerMuted) {
          micIndicator.dataset.muted = isPeerMuted ? "1" : "0";
          micIndicator.className = `participant-mic-icon ${isPeerMuted ? "off" : "on"}`;
          micIndicator.replaceChildren(makeMicSvg(isPeerMuted));
        }
      }
      const slider = card.querySelector('input[type="range"]');
      if (slider && document.activeElement !== slider && slider.dataset.dragging !== "1") {
        const currentVol = state.voiceEngine ? state.voiceEngine.getParticipantVolume(p.userId) : 1;
        const pctVal = Math.round(currentVol * 100);
        slider.value = String(pctVal);
        const pctEl = card.querySelector(".volume-pct");
        if (pctEl) pctEl.textContent = `${pctVal}%`;
      }
    }
    return;
  }

  list.replaceChildren();

  for (const p of state.participants) {
    const isSelf = p.userId === myUid;
    const isSpeaking = state.speakingUids.has(p.userId);
    const card = document.createElement("div");
    card.className = "participant-card";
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
      hostPill.className = "pill pill-accent";
      hostPill.textContent = "Создатель";
      nameRow.appendChild(hostPill);
    }

    const badge = peerBadge(p, isSelf);
    const statusPill = document.createElement("div");
    statusPill.className = badge ? `status-pill${badge.cls ? ` ${badge.cls}` : ""}` : "status-pill hidden";
    const dot = document.createElement("span");
    dot.className = `status-dot ${badge ? badge.dot : "dot-mint"}`;
    dot.setAttribute("aria-hidden", "true");
    const statusText = document.createElement("span");
    statusText.textContent = badge ? badge.label : "";
    statusPill.appendChild(dot);
    statusPill.appendChild(statusText);

    info.appendChild(nameRow);
    info.appendChild(statusPill);
    top.appendChild(info);

    const isPeerMuted = Boolean(p.muted || p.audioState === "mic_denied");
    const micIndicator = document.createElement("span");
    micIndicator.dataset.muted = isPeerMuted ? "1" : "0";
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
      slider.addEventListener("pointerdown", () => { slider.dataset.dragging = "1"; });
      slider.addEventListener("pointerup", () => { delete slider.dataset.dragging; });
      slider.addEventListener("pointercancel", () => { delete slider.dataset.dragging; });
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

// --- TELEGRAM CHAT BUBBLES ---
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
    sub.textContent = "Напишите друзьям или позовите их кнопкой «Пригласить».";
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

    if (!mine) {
      const sender = document.createElement("div");
      sender.className = "msg-sender";
      sender.textContent = msg.senderName || "Участник";
      bubble.appendChild(sender);
    }

    const bodyRow = document.createElement("div");
    bodyRow.className = "msg-body-row";

    const text = document.createElement("span");
    text.className = "msg-text";
    text.textContent = msg.text || "";
    bodyRow.appendChild(text);

    if (timeLabel) {
      const time = document.createElement("span");
      time.className = "msg-time";
      time.textContent = timeLabel;
      bodyRow.appendChild(time);
    }

    bubble.appendChild(bodyRow);
    list.appendChild(bubble);
  }
  list.scrollTop = list.scrollHeight;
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

function getOptionalProfileLink() {
  const base = `${window.location.origin}${window.location.pathname}`;
  const cleanName = sanitizeDisplayName(state.profile?.displayName || "");
  const tag = String(state.profile?.tag || "").trim();
  if (!cleanName || !/^[0-9]{4}$/.test(tag)) {
    return base;
  }
  const safeName = cleanName
    .replace(/%/g, "%25")
    .replace(/&/g, "%26")
    .replace(/=/g, "%3D")
    .replace(/#/g, "%23")
    .replace(/\+/g, "%2B")
    .replace(/ /g, "+");
  return `${base}?add=${safeName}#${tag}`;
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
  const emptyCreate = $("btn-empty-create-room");
  if (emptyCreate) emptyCreate.disabled = busy;
  const roomsCreate = $("btn-rooms-create");
  if (roomsCreate) roomsCreate.disabled = busy;
  const roomsHeadCreate = $("btn-rooms-head-create");
  if (roomsHeadCreate) roomsHeadCreate.disabled = busy;
}

function finalizeCallHistoryIfActive() {
  if (!state.callStartedAt) return;
  const durationSec = Math.round((Date.now() - state.callStartedAt) / 1000);
  recordCallHistoryEntry({
    direction: state.currentCallMeta?.direction || "started",
    label: state.currentCallMeta?.label || "Голосовой чат",
    durationSec,
  });
  state.callStartedAt = 0;
  state.currentCallMeta = null;
}

function showClosedModal(reason) {
  clearInterval(state.heartbeatTimer);
  state.heartbeatTimer = null;
  if (state.user?.uid && document.visibilityState === "visible") {
    updateMyPresence(state.db, state.user.uid, "");
  }
  finalizeCallHistoryIfActive();
  $("modal-closed-body").textContent = reason;
  $("modal-closed").classList.remove("hidden");
  closeCallNotification();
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
  state.invitedRecently.clear();
  if (Array.isArray(state.sentInvites)) {
    state.sentInvites.forEach(clearSentInviteEntry);
  }
  state.sentInvites = [];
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
  closeCallNotification();
  $("modal-voice-fx")?.classList.add("hidden");
  $("modal-audio-settings")?.classList.add("hidden");
  $("modal-invite-friends")?.classList.add("hidden");
  updateAudioHealthUI();
  updateAudioSettingsButtonUI();
  const monToggle = $("toggle-voice-monitor");
  if (monToggle) monToggle.checked = false;
  if (state.user && state.profile) {
    if (document.visibilityState === "hidden") {
      flushPresenceOfflineNow();
    } else {
      updateMyPresence(state.db, state.user.uid, "");
    }
  }
}

async function leaveRoomCleanly() {
  if (!state.roomCode || state.isLeaving) return;
  state.isLeaving = true;
  const roomCode = state.roomCode;
  const uid = state.user?.uid;
  const peerUids = state.participants.map((p) => p.userId).filter((u) => u && u !== uid);
  const invitesToCancel = Array.isArray(state.sentInvites) ? [...state.sentInvites] : [];
  invitesToCancel.forEach(clearSentInviteEntry);
  state.sentInvites = [];
  const displayName = state.profile?.displayName || "Участник";

  finalizeCallHistoryIfActive();

  cleanupRoomLocalOnly();
  $("modal-leave").classList.add("hidden");
  $("modal-closed").classList.add("hidden");
  showScreen("home");

  if (!uid) {
    state.isLeaving = false;
    return;
  }

  try {
    // Cancel any unanswered room invites sent from this call
    invitesToCancel.forEach(({ friendUid, inviteId }) => {
      if (friendUid && inviteId) {
        deleteDoc(doc(state.db, "users", friendUid, "invites", inviteId)).catch(() => {});
      }
    });

    // Wait briefly for bye signals BEFORE removing self from memberUids (Firestore rule requires membership)
    if (peerUids.length > 0) {
      await Promise.race([
        Promise.allSettled(peerUids.map((peerUid) => sendSignal(roomCode, peerUid, "bye"))),
        new Promise((resolve) => setTimeout(resolve, 1200)),
      ]);
    }
    await setDoc(doc(collection(state.db, "rooms", roomCode, "messages")), {
      senderId: uid,
      senderName: displayName,
      text: `${displayName} вышел из чата.`,
      kind: "system",
      createdAt: serverTimestamp(),
    }).catch(() => {});

    const roomRef = doc(state.db, "rooms", roomCode);
    const partRef = doc(state.db, "rooms", roomCode, "participants", uid);
    await runTransaction(state.db, async (tx) => {
      const snap = await tx.get(roomRef);
      if (!snap.exists()) return;
      const members = Array.isArray(snap.data().memberUids) ? snap.data().memberUids : [];
      if (!members.includes(uid)) {
        tx.delete(partRef);
        return;
      }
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

function wireBackdropClose(modalId) {
  const modal = $(modalId);
  if (!modal) return;
  modal.addEventListener("click", (e) => {
    if (e.target === modal) modal.classList.add("hidden");
  });
}

function closeTopmostModal() {
  const order = [
    "modal-audio-settings",
    "modal-voice-fx",
    "modal-invite-friends",
    "modal-add-friend",
    "modal-edit-profile",
    "modal-remove-friend",
    "modal-leave",
  ];
  for (const id of order) {
    const el = $(id);
    if (el && !el.classList.contains("hidden")) {
      el.classList.add("hidden");
      return true;
    }
  }
  return false;
}

function wireEvents() {
  // Auth
  $("btn-google-signin").addEventListener("click", handleSignIn);
  $("btn-copy-site-link").addEventListener("click", () => {
    copyText(window.location.href, "Ссылка скопирована — вставьте её в браузер");
  });
  $("btn-sign-out").addEventListener("click", handleSignOut);

  // Onboarding
  $("input-onboarding-name").addEventListener("input", renderOnboardingAvatarUI);
  $("btn-onboarding-pick-avatar").addEventListener("click", () => $("onboarding-avatar-input").click());
  $("onboarding-avatar-input").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      state.draftAvatarOnboarding = await compressAvatarFile(file);
      renderOnboardingAvatarUI();
      showToast("Фото добавлено");
    } catch (err) {
      setBanner("onboarding-error", err?.message || "Не удалось обработать изображение.");
    }
  });
  $("btn-onboarding-remove-avatar").addEventListener("click", () => {
    state.draftAvatarOnboarding = "";
    renderOnboardingAvatarUI();
  });
  $("onboarding-form").addEventListener("submit", handleOnboardingSubmit);

  // Home Topbar, Search, Tabs, Bottom Nav & FAB
  $("btn-open-profile-avatar")?.addEventListener("click", openEditProfileModal);
  $("btn-open-profile").addEventListener("click", openEditProfileModal);
  $("btn-copy-my-tag").addEventListener("click", () => {
    const tag = formatFullHandle(state.profile);
    if (tag) copyText(tag, `Скопирован тег: ${tag}`);
  });
  $("btn-open-add-friend").addEventListener("click", openAddFriendModal);
  $("btn-empty-add-friend").addEventListener("click", openAddFriendModal);
  $("btn-empty-create-room").addEventListener("click", createRoom);
  $("btn-rooms-create").addEventListener("click", createRoom);
  $("btn-rooms-head-create").addEventListener("click", createRoom);
  $("home-search-form").addEventListener("submit", handleHomeSearchSubmit);
  $("input-home-search").addEventListener("input", (e) => {
    state.homeSearchQuery = String(e.target.value || "");
    renderFriends();
  });
  $("home-tab-friends").addEventListener("click", () => setHomeTab("friends"));
  $("home-tab-rooms").addEventListener("click", () => {
    renderRoomsTab();
    setHomeTab("rooms");
  });
  $("home-tab-calls").addEventListener("click", () => {
    renderCallsTab();
    setHomeTab("calls");
  });

  // Add Friend Modal
  $("btn-close-add-friend").addEventListener("click", () => $("modal-add-friend").classList.add("hidden"));
  wireBackdropClose("modal-add-friend");
  $("add-friend-form").addEventListener("submit", handleFriendSearch);
  $("btn-copy-profile-link").addEventListener("click", () => {
    copyText(getOptionalProfileLink(), "Ссылка скопирована");
  });

  // Edit Profile Modal
  $("btn-close-profile").addEventListener("click", () => $("modal-edit-profile").classList.add("hidden"));
  wireBackdropClose("modal-edit-profile");
  $("input-nickname").addEventListener("input", renderEditProfileAvatarUI);
  $("btn-pick-avatar").addEventListener("click", () => $("avatar-file-input").click());
  $("avatar-file-input").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      state.draftAvatarEdit = await compressAvatarFile(file);
      renderEditProfileAvatarUI();
      showToast("Фото обновлено — нажмите «Сохранить»");
    } catch (err) {
      setBanner("edit-profile-error", err?.message || "Не удалось обработать изображение.");
    }
  });
  $("btn-remove-avatar").addEventListener("click", () => {
    state.draftAvatarEdit = "";
    renderEditProfileAvatarUI();
  });
  $("edit-profile-form").addEventListener("submit", handleEditProfileSubmit);

  // Remove Friend Confirm
  wireBackdropClose("modal-remove-friend");
  $("btn-cancel-remove-friend").addEventListener("click", () => {
    state.pendingRemoveFriend = null;
    $("modal-remove-friend").classList.add("hidden");
  });
  $("btn-confirm-remove-friend").addEventListener("click", async () => {
    const target = state.pendingRemoveFriend;
    state.pendingRemoveFriend = null;
    $("modal-remove-friend").classList.add("hidden");
    if (!target || !state.user) return;
    try {
      await removeFriend(state.db, state.user.uid, target.uid);
      showToast(`${target.displayName} удалён из друзей`);
    } catch (err) {
      setBanner("home-error", mapFirestoreError(err));
    }
  });

  // Invite Friends Sheet (inside Room)
  $("btn-open-invite").addEventListener("click", openInviteFriendsModal);
  $("btn-close-invite").addEventListener("click", () => $("modal-invite-friends").classList.add("hidden"));
  wireBackdropClose("modal-invite-friends");

  // Voice FX
  $("btn-voice-fx").addEventListener("click", () => {
    state.voiceEngine?.unlockAudio();
    renderVoiceEffectsGrid();
    $("modal-voice-fx").classList.remove("hidden");
  });
  $("btn-close-fx").addEventListener("click", () => $("modal-voice-fx").classList.add("hidden"));
  wireBackdropClose("modal-voice-fx");
  $("toggle-voice-monitor").addEventListener("change", (e) => {
    state.voiceMonitor = Boolean(e.target.checked);
    state.voiceEngine?.setVoiceMonitor(state.voiceMonitor);
    if (state.voiceMonitor && !state.voiceEngine?.hasMicPermission) {
      showToast("Разрешите микрофон, чтобы услышать свой голос");
    }
  });

  // Audio Settings Sheet
  let routePollTimer = null;
  const stopRoutePoll = () => {
    if (routePollTimer) {
      clearInterval(routePollTimer);
      routePollTimer = null;
    }
  };
  const refreshAudioRouteUI = async () => {
    const routeEl = $("audio-route-line");
    const dbg = $("audio-debug-line");
    if (state.voiceEngine?.getActiveRouteInfo) {
      const info = await state.voiceEngine.getActiveRouteInfo();
      if (routeEl) {
        if (info.mode === "relay") {
          routeEl.textContent = "Голос идёт через TURN-сервер";
        } else if (info.mode === "mixed") {
          routeEl.textContent = "Часть собеседников через TURN-сервер";
        } else if (info.mode === "direct") {
          routeEl.textContent = "Голос идёт напрямую (без TURN)";
        } else if (info.mode === "connecting") {
          routeEl.textContent = "Подключение канала связи…";
        } else {
          routeEl.textContent = "Ожидание собеседника";
        }
      }
    } else if (routeEl) {
      routeEl.textContent = "";
    }
    if (dbg && state.voiceEngine?.getCompactDebugText) {
      dbg.textContent = state.voiceEngine.getCompactDebugText();
    }
  };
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
    refreshAudioRouteUI();
    stopRoutePoll();
    routePollTimer = setInterval(() => {
      if ($("modal-audio-settings").classList.contains("hidden")) {
        stopRoutePoll();
        return;
      }
      refreshAudioRouteUI();
    }, 2000);
  });
  $("btn-close-audio").addEventListener("click", () => {
    stopRoutePoll();
    $("modal-audio-settings").classList.add("hidden");
  });
  wireBackdropClose("modal-audio-settings");
  $("btn-recover-audio").addEventListener("click", async () => {
    await triggerAudioRecovery("manual", true);
    await refreshAudioDevices();
    refreshAudioRouteUI();
  });

  // Room Tabs & Chat
  $("tab-participants").addEventListener("click", () => setActiveTab("participants"));
  $("tab-chat").addEventListener("click", () => setActiveTab("chat"));
  $("chat-form").addEventListener("submit", sendChatMessage);

  // Room Mic & Leave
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
  wireBackdropClose("modal-leave");
  $("btn-cancel-leave").addEventListener("click", () => $("modal-leave").classList.add("hidden"));
  $("btn-confirm-leave").addEventListener("click", leaveRoomCleanly);
  $("btn-closed-ok").addEventListener("click", () => {
    finalizeCallHistoryIfActive();
    $("modal-closed").classList.add("hidden");
    cleanupRoomLocalOnly();
    showScreen("home");
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeTopmostModal();
  });

  let lastTouchUnlockAt = 0;
  document.addEventListener(
    "touchend",
    (e) => {
      if (!state.roomCode || !state.voiceEngine) return;
      // Never interfere with modal/sheet taps on iOS (e.g. Отмена / Выйти in #modal-leave)
      if (e.target && typeof e.target.closest === "function" && e.target.closest(".modal")) return;
      const now = Date.now();
      if (now - lastTouchUnlockAt < 1500) return;
      const bannerVisible = !$("room-audio-unlock-banner")?.classList.contains("hidden");
      if (!bannerVisible && state.voiceEngine.needsAudioUnlock && !state.voiceEngine.needsAudioUnlock()) {
        return;
      }
      lastTouchUnlockAt = now;
      state.voiceEngine.unlockAudio();
    },
    { passive: true }
  );

  // Automatic background / screen-off / network handover recovery & instant presence updates
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      state.wasHidden = true;
      state.voiceEngine?.handleVisibilityChange?.("hidden");
      if ((!state.roomCode || state.isLeaving) && state.user && state.profile) {
        flushPresenceOfflineNow();
      }
      return;
    }
    clearOfflinePresenceLock();
    if (state.user) refreshCachedIdToken(state.user);
    if (!state.roomCode || !state.voiceEngine) {
      if (state.user && state.profile) {
        updateMyPresence(state.db, state.user.uid, "");
        renderFriends();
      }
      return;
    }
    state.voiceEngine?.handleVisibilityChange?.("visible");
    updateMyPresence(state.db, state.user.uid, state.roomCode);
    requestWakeLock();
    if (state.wasHidden) {
      state.wasHidden = false;
      triggerAudioRecovery("visible", false);
    }
  });
  window.addEventListener("pageshow", (event) => {
    if (document.visibilityState === "visible" && state.user && state.profile) {
      clearOfflinePresenceLock();
      refreshCachedIdToken(state.user);
      updateMyPresence(state.db, state.user.uid, state.roomCode || "");
    }
    if (!event.persisted || !state.roomCode || !state.voiceEngine) return;
    requestWakeLock();
    triggerAudioRecovery("pageshow", false);
  });
  window.addEventListener("online", () => {
    if (document.visibilityState === "visible" && state.user && state.profile) {
      refreshCachedIdToken(state.user);
      updateMyPresence(state.db, state.user.uid, state.roomCode || "");
    }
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

  window.addEventListener("beforeunload", () => {
    if ((!state.roomCode || state.isLeaving) && state.user && state.profile) {
      flushPresenceOfflineNow();
    }
  });

  window.addEventListener("pagehide", (event) => {
    // Always mark offline when not actively inside a room (even on bfcache persisted=true on mobile browsers)
    if ((!state.roomCode || state.isLeaving || !event.persisted) && state.user && state.profile) {
      flushPresenceOfflineNow();
    }
    if (!event.persisted && state.roomCode && state.user) {
      state.voiceEngine?.shutdown();
    }
  });
}

function refreshCachedIdToken(user) {
  if (!user || typeof user.getIdToken !== "function") return;
  const now = Date.now();
  if (state.cachedIdToken && now - state.cachedIdTokenAt < 10 * 60_000) return;
  user
    .getIdToken()
    .then((token) => {
      if (state.user?.uid === user.uid && token) {
        state.cachedIdToken = token;
        state.cachedIdTokenAt = Date.now();
      }
    })
    .catch(() => {});
}

function flushPresenceOfflineNow() {
  if (!state.user?.uid) return;
  markMyPresenceOfflineKeepalive({
    projectId: state.firebaseProjectId,
    databaseId: state.firestoreDatabaseId,
    uid: state.user.uid,
    idToken: state.cachedIdToken,
  });
  markMyPresenceOffline(state.db, state.user.uid);
}

init();
