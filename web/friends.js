// Firestore social layer for Telegram-style Voice Room:
// - User profiles with mandatory nickname + unique 4-digit #tag (Никита Чугунов#4821)
// - Exact URL-safe base64url handle lookup (supports Cyrillic + spaces, no user enumeration)
// - Deterministic bidirectional friend requests (Accept / Decline)
// - Friends-only room invites
import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  writeBatch,
  runTransaction,
  collection,
  serverTimestamp,
  Timestamp,
} from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";

export function sanitizeDisplayName(raw) {
  return String(raw || "")
    .replace(/[#\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 24);
}

export function normalizeNameForHandle(name) {
  return sanitizeDisplayName(name).toLowerCase();
}

export function encodeHandleKey(displayName, tag) {
  const normalized = `${normalizeNameForHandle(displayName)}#${String(tag || "").trim()}`;
  const bytes = new TextEncoder().encode(normalized);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function parseTagInput(raw) {
  const text = String(raw || "").trim();
  const idx = text.lastIndexOf("#");
  if (idx <= 0) return null;
  const name = sanitizeDisplayName(text.slice(0, idx));
  const tag = text.slice(idx + 1).replace(/\s+/g, "");
  if (name.length < 2 || !/^[0-9]{4}$/.test(tag)) return null;
  return { name, tag, handleKey: encodeHandleKey(name, tag), display: `${name}#${tag}` };
}

export function pairKey(a, b) {
  return a < b ? `${a}_${b}` : `${b}_${a}`;
}

export function formatFullHandle(profile) {
  if (!profile?.displayName) return "";
  return profile.tag ? `${profile.displayName}#${profile.tag}` : profile.displayName;
}

function randomFourDigitTag() {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return String(1000 + (buf[0] % 9000));
}

export async function loadUserProfile(db, uid) {
  const snap = await getDoc(doc(db, "users", uid));
  return snap.exists() ? snap.data() : null;
}

// Creates or updates profile and atomically reserves handles/{handleKey}
export async function saveUserProfile(db, { uid, displayName, avatarBase64, avatarColorIndex, existingProfile }) {
  const cleanName = sanitizeDisplayName(displayName);
  if (cleanName.length < 2) {
    throw new Error("Введите имя длиной от 2 до 24 символов.");
  }
  const colorIdx = Math.max(0, Math.min(7, Number(avatarColorIndex) || 0));
  const safeAvatar =
    typeof avatarBase64 === "string" && avatarBase64.length > 0 && avatarBase64.length <= 180_000
      ? avatarBase64
      : "";

  const oldHandleKey = existingProfile?.handleKey || "";
  const preferredTag =
    existingProfile?.tag && /^[0-9]{4}$/.test(existingProfile.tag) ? existingProfile.tag : "";

  const candidateTags = preferredTag
    ? [preferredTag, randomFourDigitTag(), randomFourDigitTag(), randomFourDigitTag(), randomFourDigitTag()]
    : [randomFourDigitTag(), randomFourDigitTag(), randomFourDigitTag(), randomFourDigitTag(), randomFourDigitTag()];

  let lastErr = null;
  for (const tag of candidateTags) {
    const handleKey = encodeHandleKey(cleanName, tag);
    try {
      const saved = await runTransaction(db, async (tx) => {
        const userRef = doc(db, "users", uid);
        const handleRef = doc(db, "handles", handleKey);

        const [userSnap, handleSnap] = await Promise.all([tx.get(userRef), tx.get(handleRef)]);
        if (handleSnap.exists() && handleSnap.data().uid !== uid) {
          throw new Error("TAG_TAKEN");
        }

        const now = serverTimestamp();
        tx.set(handleRef, {
          uid,
          handleKey,
          updatedAt: now,
        });

        const oldKeyFromDb = userSnap.exists() ? userSnap.data().handleKey || "" : oldHandleKey;
        if (oldKeyFromDb && oldKeyFromDb !== handleKey) {
          tx.delete(doc(db, "handles", oldKeyFromDb));
        }

        const profilePayload = {
          uid,
          displayName: cleanName,
          tag,
          handleKey,
          avatarColorIndex: colorIdx,
          lastSeenAt: now,
          updatedAt: now,
        };
        if (safeAvatar) {
          profilePayload.avatarBase64 = safeAvatar;
        }
        if (userSnap.exists()) {
          const prev = userSnap.data();
          profilePayload.createdAt = prev.createdAt || now;
          if (typeof prev.activeRoomCode === "string") {
            profilePayload.activeRoomCode = prev.activeRoomCode;
          }
          tx.set(userRef, profilePayload);
        } else {
          profilePayload.activeRoomCode = "";
          profilePayload.createdAt = now;
          tx.set(userRef, profilePayload);
        }

        return {
          uid,
          displayName: cleanName,
          tag,
          handleKey,
          avatarBase64: safeAvatar,
          avatarColorIndex: colorIdx,
          activeRoomCode: userSnap.exists() ? userSnap.data().activeRoomCode || "" : "",
        };
      });
      return saved;
    } catch (err) {
      if (err?.message === "TAG_TAKEN") {
        lastErr = err;
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new Error("Не удалось подобрать свободный тег. Попробуйте ещё раз.");
}

export async function findUserByTag(db, rawInput) {
  const parsed = parseTagInput(rawInput);
  if (!parsed) {
    throw new Error("Введите полный тег в формате Имя#1234, например: Никита Чугунов#4821");
  }
  const handleSnap = await getDoc(doc(db, "handles", parsed.handleKey));
  if (!handleSnap.exists()) return null;
  const uid = handleSnap.data()?.uid;
  if (!uid) return null;
  const userSnap = await getDoc(doc(db, "users", uid));
  return userSnap.exists() ? userSnap.data() : null;
}

export async function findUserByUid(db, uid) {
  if (!uid || typeof uid !== "string") return null;
  const snap = await getDoc(doc(db, "users", uid));
  return snap.exists() ? snap.data() : null;
}

export async function sendFriendRequest(db, myProfile, targetUid) {
  if (!myProfile?.uid || !targetUid || myProfile.uid === targetUid) {
    throw new Error("Нельзя добавить самого себя.");
  }
  const reqId = pairKey(myProfile.uid, targetUid);
  const reqRef = doc(db, "friendRequests", reqId);

  const existingFriend = await getDoc(doc(db, "users", myProfile.uid, "friends", targetUid));
  if (existingFriend.exists()) {
    throw new Error("Этот пользователь уже у вас в друзьях.");
  }

  let existingReq = null;
  try {
    existingReq = await getDoc(reqRef);
  } catch (_) {
    // If no existing request yet, Firestore read rule on missing doc may return permission-denied; proceed to create.
  }

  if (existingReq?.exists()) {
    const data = existingReq.data();
    if (data.status === "pending") {
      if (data.fromUid === myProfile.uid) {
        throw new Error("Заявка уже отправлена.");
      }
      throw new Error("Этот пользователь уже отправил вам заявку — примите её в списке сверху.");
    }
    if (data.status === "accepted") {
      throw new Error("Этот пользователь уже у вас в друзьях.");
    }
  }

  const payload = {
    fromUid: myProfile.uid,
    toUid: targetUid,
    fromName: myProfile.displayName,
    fromTag: myProfile.tag,
    fromColorIndex: myProfile.avatarColorIndex || 0,
    status: "pending",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  if (myProfile.avatarBase64 && myProfile.avatarBase64.length <= 180_000) {
    payload.fromAvatarBase64 = myProfile.avatarBase64;
  }

  if (existingReq?.exists() && existingReq.data().status === "declined") {
    await updateDoc(reqRef, payload);
  } else {
    await setDoc(reqRef, payload);
  }
}

export async function acceptFriendRequest(db, myProfile, request) {
  if (!myProfile?.uid || !request?.fromUid || request.toUid !== myProfile.uid) return;
  const reqId = pairKey(myProfile.uid, request.fromUid);
  const reqRef = doc(db, "friendRequests", reqId);
  const myFriendRef = doc(db, "users", myProfile.uid, "friends", request.fromUid);
  const theirFriendRef = doc(db, "users", request.fromUid, "friends", myProfile.uid);

  const now = serverTimestamp();
  const batch = writeBatch(db);
  batch.update(reqRef, {
    status: "accepted",
    updatedAt: now,
  });

  const forMe = {
    uid: request.fromUid,
    displayName: request.fromName || "Друг",
    tag: request.fromTag || "",
    avatarColorIndex: Number(request.fromColorIndex) || 0,
    createdAt: now,
  };
  if (request.fromAvatarBase64 && request.fromAvatarBase64.length <= 180_000) {
    forMe.avatarBase64 = request.fromAvatarBase64;
  }

  const forThem = {
    uid: myProfile.uid,
    displayName: myProfile.displayName,
    tag: myProfile.tag || "",
    avatarColorIndex: Number(myProfile.avatarColorIndex) || 0,
    createdAt: now,
  };
  if (myProfile.avatarBase64 && myProfile.avatarBase64.length <= 180_000) {
    forThem.avatarBase64 = myProfile.avatarBase64;
  }

  batch.set(myFriendRef, forMe);
  batch.set(theirFriendRef, forThem);
  await batch.commit();
}

export async function declineFriendRequest(db, request) {
  if (!request?.id) return;
  await deleteDoc(doc(db, "friendRequests", request.id));
}

export async function removeFriend(db, myUid, friendUid) {
  const batch = writeBatch(db);
  batch.delete(doc(db, "users", myUid, "friends", friendUid));
  batch.delete(doc(db, "users", friendUid, "friends", myUid));
  const reqRef = doc(db, "friendRequests", pairKey(myUid, friendUid));
  try {
    const reqSnap = await getDoc(reqRef);
    if (reqSnap.exists()) {
      batch.delete(reqRef);
    }
  } catch (_) {
    // Request doc may not exist or be unreadable; deleting friendship docs still succeeds
  }
  await batch.commit();
}

export async function sendRoomInvite(db, myProfile, friendUid, roomCode) {
  if (!myProfile?.uid || !friendUid || !roomCode) return "";
  const invitePayload = {
    fromUid: myProfile.uid,
    fromName: myProfile.displayName,
    fromColorIndex: Number(myProfile.avatarColorIndex) || 0,
    roomCode,
    createdAt: serverTimestamp(),
  };
  if (myProfile.avatarBase64 && myProfile.avatarBase64.length <= 180_000) {
    invitePayload.fromAvatarBase64 = myProfile.avatarBase64;
  }
  const inviteRef = doc(collection(db, "users", friendUid, "invites"));
  await setDoc(inviteRef, invitePayload);
  return inviteRef.id;
}

export async function deleteRoomInvite(db, myUid, inviteId) {
  if (!myUid || !inviteId) return;
  await deleteDoc(doc(db, "users", myUid, "invites", inviteId)).catch(() => {});
}

export async function declineRoomInvite(db, myUid, inviteId) {
  if (!myUid || !inviteId) return;
  const inviteRef = doc(db, "users", myUid, "invites", inviteId);
  try {
    await updateDoc(inviteRef, {
      status: "declined",
      respondedAt: serverTimestamp(),
    });
  } catch (err) {
    console.warn("declineRoomInvite update failed (check firestore.rules):", err?.code || err?.message);
    // Fallback if updated Firestore rules haven't been deployed yet
    await deleteDoc(inviteRef).catch(() => {});
  }
}

let offlineLockUntilHiddenEnds = false;

export function clearOfflinePresenceLock() {
  offlineLockUntilHiddenEnds = false;
}

export function updateMyPresence(db, uid, activeRoomCode = "", { allowWhenHidden = false } = {}) {
  if (!uid) return Promise.resolve();
  if (!allowWhenHidden && offlineLockUntilHiddenEnds && typeof document !== "undefined" && document.visibilityState === "hidden") {
    return Promise.resolve();
  }
  if (!allowWhenHidden && !activeRoomCode && typeof document !== "undefined" && document.visibilityState === "hidden") {
    return markMyPresenceOffline(db, uid);
  }
  offlineLockUntilHiddenEnds = false;
  return updateDoc(doc(db, "users", uid), {
    activeRoomCode: activeRoomCode || "",
    lastSeenAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  }).catch(() => {});
}

export function markMyPresenceOffline(db, uid) {
  if (!uid) return Promise.resolve();
  offlineLockUntilHiddenEnds = true;
  return updateDoc(doc(db, "users", uid), {
    activeRoomCode: "",
    lastSeenAt: Timestamp.fromMillis(1000),
    updatedAt: serverTimestamp(),
  }).catch(() => {});
}

export function markMyPresenceOfflineKeepalive({ projectId, databaseId, uid, idToken } = {}) {
  if (!projectId || !databaseId || !uid || !idToken) return false;
  if (typeof fetch !== "function") return false;
  offlineLockUntilHiddenEnds = true;
  try {
    const url =
      `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}` +
      `/databases/${encodeURIComponent(databaseId)}/documents/users/${encodeURIComponent(uid)}` +
      `?updateMask.fieldPaths=activeRoomCode&updateMask.fieldPaths=lastSeenAt`;
    fetch(url, {
      method: "PATCH",
      keepalive: true,
      headers: {
        Authorization: `Bearer ${idToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        fields: {
          activeRoomCode: { stringValue: "" },
          lastSeenAt: { timestampValue: "1970-01-01T00:00:01Z" },
        },
      }),
    }).catch(() => {});
    return true;
  } catch (_) {
    return false;
  }
}

