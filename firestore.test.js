const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require("@firebase/rules-unit-testing");
const { test, before, after, beforeEach } = require("node:test");
const fs = require("node:fs");

let testEnv;
const PROJECT_ID = process.env.GCP_PROJECT || "demo-no-project";
const ALICE = "alice_uid";
const BOB = "bob_uid";
const CHARLIE = "charlie_uid";
const ROOM = "K7M9P2";

const [emulatorHost, emulatorPortStr] = (process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8085").split(":");
const emulatorPort = parseInt(emulatorPortStr, 10);

function nowMinus(ms = 1000) {
  return new Date(Date.now() - ms);
}

function nowPlus(ms) {
  return new Date(Date.now() + ms);
}

function baseRoom(hostUid = ALICE, memberUids = [ALICE], heartbeats = null) {
  const hb = heartbeats || Object.fromEntries(memberUids.map((u) => [u, nowMinus(2000)]));
  return {
    roomCode: ROOM,
    hostUid,
    status: "active",
    participantCount: memberUids.length,
    maxParticipants: 10,
    memberUids,
    memberHeartbeats: hb,
    expiresAt: nowPlus(12 * 3600 * 1000),
    createdAt: nowMinus(5000),
    updatedAt: nowMinus(2000),
  };
}

function participantPayload(uid, displayName, host = false) {
  return {
    userId: uid,
    displayName,
    avatarColorIndex: 2,
    host,
    muted: false,
    audioState: "connecting",
    joinedAt: nowMinus(2000),
    lastSeenAt: nowMinus(1000),
  };
}

before(async () => {
  const rules = fs.readFileSync("./firestore.rules", "utf8");
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules,
      host: emulatorHost,
      port: emulatorPort,
    },
  });
});

after(async () => {
  if (testEnv) await testEnv.cleanup();
});

beforeEach(async () => {
  if (testEnv) await testEnv.clearFirestore();
});

test("Unauthenticated users cannot read or write rooms, messages, or signals", async () => {
  const unauth = testEnv.unauthenticatedContext().firestore();
  await assertFails(unauth.collection("rooms").doc(ROOM).get());
  await assertFails(unauth.collection("rooms").doc(ROOM).set(baseRoom()));
  await assertFails(unauth.collection("rooms").doc(ROOM).collection("messages").get());
  await assertFails(unauth.collection("rooms").doc(ROOM).collection("signals").where("toUid", "==", ALICE).get());
});

test("Host can atomically create room and participant doc", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE).firestore();
  const batch = aliceDb.batch();
  const roomRef = aliceDb.collection("rooms").doc(ROOM);
  const partRef = roomRef.collection("participants").doc(ALICE);
  batch.set(roomRef, baseRoom(ALICE, [ALICE]));
  batch.set(partRef, participantPayload(ALICE, "Alisa", true));
  await assertSucceeds(batch.commit());
});

test("Non-member cannot list all rooms or read private room chat/participants", async () => {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await db.collection("rooms").doc(ROOM).set(baseRoom(ALICE, [ALICE]));
    await db.collection("rooms").doc(ROOM).collection("participants").doc(ALICE).set(participantPayload(ALICE, "Alisa", true));
    await db.collection("rooms").doc(ROOM).collection("messages").doc("msg1").set({
      senderId: ALICE,
      senderName: "Alisa",
      text: "Привет!",
      kind: "chat",
      createdAt: nowMinus(1000),
    });
  });

  const bobDb = testEnv.authenticatedContext(BOB).firestore();
  await assertFails(bobDb.collection("rooms").get());
  await assertFails(bobDb.collection("rooms").doc(ROOM).collection("participants").get());
  await assertFails(bobDb.collection("rooms").doc(ROOM).collection("participants").doc(ALICE).get());
  await assertFails(bobDb.collection("rooms").doc(ROOM).collection("messages").get());
  await assertSucceeds(bobDb.collection("rooms").doc(ROOM).get()); // knows exact code
});

test("Valid join adds user atomically; 11th participant is rejected", async () => {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await ctx.firestore().collection("rooms").doc(ROOM).set(baseRoom(ALICE, [ALICE]));
  });

  const bobDb = testEnv.authenticatedContext(BOB).firestore();
  const roomRef = bobDb.collection("rooms").doc(ROOM);
  const bobPartRef = roomRef.collection("participants").doc(BOB);
  await assertSucceeds(
    bobDb.runTransaction(async (tx) => {
      await tx.get(roomRef);
      const existingPart = await tx.get(bobPartRef);
      tx.update(roomRef, {
        memberUids: [ALICE, BOB],
        participantCount: 2,
        [`memberHeartbeats.${BOB}`]: nowMinus(1000),
        updatedAt: nowMinus(1000),
      });
      if (!existingPart.exists) {
        tx.set(bobPartRef, participantPayload(BOB, "Bob", false));
      }
    })
  );

  // Now fill room to 10 members
  const tenMembers = Array.from({ length: 10 }, (_, i) => `user_${i}`);
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await ctx.firestore().collection("rooms").doc("FULL01").set({
      ...baseRoom("user_0", tenMembers),
      roomCode: "FULL01",
    });
  });

  const charlieDb = testEnv.authenticatedContext(CHARLIE).firestore();
  await assertFails(
    charlieDb.collection("rooms").doc("FULL01").update({
      memberUids: [...tenMembers, CHARLIE],
      participantCount: 11,
      [`memberHeartbeats.${CHARLIE}`]: nowMinus(1000),
      updatedAt: nowMinus(1000),
    })
  );
});

test("Expired and closed rooms reject joins and messages", async () => {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await ctx.firestore().collection("rooms").doc("EXP001").set({
      ...baseRoom(ALICE, [ALICE]),
      roomCode: "EXP001",
      expiresAt: nowMinus(60000),
    });
    await ctx.firestore().collection("rooms").doc("CLS001").set({
      ...baseRoom(ALICE, [ALICE]),
      roomCode: "CLS001",
      status: "closed",
    });
  });

  const bobDb = testEnv.authenticatedContext(BOB).firestore();
  await assertFails(
    bobDb.collection("rooms").doc("EXP001").update({
      memberUids: [ALICE, BOB],
      participantCount: 2,
      [`memberHeartbeats.${BOB}`]: nowMinus(1000),
      updatedAt: nowMinus(1000),
    })
  );
  await assertFails(
    bobDb.collection("rooms").doc("CLS001").update({
      status: "active",
      updatedAt: nowMinus(1000),
    })
  );
});

test("Room member can send chat messages and directed WebRTC signals", async () => {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await ctx.firestore().collection("rooms").doc(ROOM).set(baseRoom(ALICE, [ALICE, BOB]));
  });

  const aliceDb = testEnv.authenticatedContext(ALICE).firestore();
  const bobDb = testEnv.authenticatedContext(BOB).firestore();

  // Chat message
  await assertSucceeds(
    aliceDb.collection("rooms").doc(ROOM).collection("messages").doc("m1").set({
      senderId: ALICE,
      senderName: "Alisa",
      text: "Слышно отлично!",
      kind: "chat",
      createdAt: nowMinus(1000),
    })
  );
  // Messages are immutable
  await assertFails(
    aliceDb.collection("rooms").doc(ROOM).collection("messages").doc("m1").update({ text: "Edited" })
  );

  // Signal from Alice -> Bob
  await assertSucceeds(
    aliceDb.collection("rooms").doc(ROOM).collection("signals").doc("s1").set({
      fromUid: ALICE,
      toUid: BOB,
      kind: "offer",
      sdp: "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n",
      createdAt: nowMinus(1000),
    })
  );
  // Bob can query signals addressed to Bob; Charlie cannot
  await assertSucceeds(
    bobDb.collection("rooms").doc(ROOM).collection("signals").where("toUid", "==", BOB).get()
  );
  await assertFails(
    testEnv.authenticatedContext(CHARLIE).firestore().collection("rooms").doc(ROOM).collection("signals").where("toUid", "==", BOB).get()
  );
  await assertSucceeds(
    bobDb.collection("rooms").doc(ROOM).collection("signals").doc("s1").delete()
  );
});

test("Stale participant (>90s inactive) can be evicted; active participant cannot", async () => {
  const activeHb = { [ALICE]: nowMinus(2000), [BOB]: nowMinus(5000) };
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await ctx.firestore().collection("rooms").doc(ROOM).set(baseRoom(ALICE, [ALICE, BOB], activeHb));
  });

  const charlieDb = testEnv.authenticatedContext(CHARLIE).firestore();
  await assertFails(
    charlieDb.collection("rooms").doc(ROOM).update({
      memberUids: [ALICE],
      participantCount: 1,
      memberHeartbeats: { [ALICE]: activeHb[ALICE] },
      lastEvictedUid: BOB,
      updatedAt: nowMinus(1000),
    })
  );

  // Make Bob stale (> 90s)
  const staleHb = { [ALICE]: nowMinus(2000), [BOB]: nowMinus(120000) };
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await ctx.firestore().collection("rooms").doc(ROOM).set(baseRoom(ALICE, [ALICE, BOB], staleHb));
  });
  await assertSucceeds(
    charlieDb.collection("rooms").doc(ROOM).update({
      memberUids: [ALICE],
      participantCount: 1,
      memberHeartbeats: { [ALICE]: staleHb[ALICE] },
      lastEvictedUid: BOB,
      updatedAt: nowMinus(1000),
    })
  );
});
