package com.example.data

import com.google.firebase.Timestamp
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.DocumentSnapshot
import com.google.firebase.firestore.FieldValue
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.FirebaseFirestoreException
import com.google.firebase.firestore.Query
import com.google.firebase.firestore.snapshots
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withContext
import java.security.SecureRandom
import java.util.Date

class RoomRepository(
    private val db: FirebaseFirestore,
    private val auth: FirebaseAuth,
) {
    private val random = SecureRandom()

    private fun requireUserId(): String =
        auth.currentUser?.uid
            ?: throw IllegalStateException("Для доступа к комнатам необходимо войти через Google.")

    fun normalizeRoomCode(raw: String): String =
        raw.trim().uppercase().replace(Regex("[^A-Z0-9]"), "").take(16)

    fun isValidRoomCode(code: String): Boolean =
        code.length in 4..16 && code.matches(Regex("^[A-Z0-9]+$"))

    fun generateRoomCode(): String {
        val alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
        return buildString(6) {
            repeat(6) {
                append(alphabet[random.nextInt(alphabet.length)])
            }
        }
    }

    suspend fun createRoom(
        profile: UserProfile,
        micGranted: Boolean,
    ): Result<String> {
        var currentPath = "rooms"
        return try {
            val uid = requireUserId()
            val nickname = profile.nickname.trim().replace(Regex("\\s+"), " ").take(24)
            if (nickname.isEmpty()) {
                return Result.failure(
                    RoomException(RoomErrorCode.INVALID_NICKNAME, "Введите никнейм (1–24 символа).")
                )
            }

            // Pick a free 6-character code (up to 6 tries)
            var roomCode = generateRoomCode()
            var attempts = 0
            while (attempts < 6) {
                val candidateRef = db.collection("rooms").document(roomCode)
                currentPath = candidateRef.path
                val existing = candidateRef.get().await()
                if (!existing.exists()) break
                roomCode = generateRoomCode()
                attempts++
            }

            val roomRef = db.collection("rooms").document(roomCode)
            currentPath = roomRef.path
            val participantRef = roomRef.collection("participants").document(uid)
            val expiresAt = Timestamp(Date(System.currentTimeMillis() + ROOM_TTL_HOURS * 3_600_000L))
            val initialAudioState = if (micGranted) "connecting" else "mic_denied"

            val roomPayload = mapOf(
                "roomCode" to roomCode,
                "hostUid" to uid,
                "status" to "active",
                "participantCount" to 1L,
                "maxParticipants" to MAX_ROOM_PARTICIPANTS.toLong(),
                "memberUids" to listOf(uid),
                "memberHeartbeats" to mapOf(uid to FieldValue.serverTimestamp()),
                "expiresAt" to expiresAt,
                "createdAt" to FieldValue.serverTimestamp(),
                "updatedAt" to FieldValue.serverTimestamp(),
            )

            val participantPayload = buildMap<String, Any> {
                put("userId", uid)
                put("displayName", nickname)
                profile.avatarBase64?.takeIf { it.length <= 180_000 }?.let { put("avatarBase64", it) }
                put("avatarColorIndex", profile.avatarColorIndex.coerceIn(0, 7).toLong())
                put("host", true)
                put("muted", !micGranted)
                put("audioState", initialAudioState)
                put("joinedAt", FieldValue.serverTimestamp())
                put("lastSeenAt", FieldValue.serverTimestamp())
            }

            val batch = db.batch()
            batch.set(roomRef, roomPayload)
            batch.set(participantRef, participantPayload)
            batch.commit().await()

            // Optional system message after room exists
            sendSystemMessage(roomCode, uid, nickname, "Комната $roomCode создана. Поделитесь кодом с друзьями.")
            Result.success(roomCode)
        } catch (e: CancellationException) {
            throw e
        } catch (e: RoomException) {
            Result.failure(e)
        } catch (e: Exception) {
            handleFirestoreError(e, OperationType.CREATE, currentPath)
            Result.failure(mapFirestoreException(e))
        }
    }

    suspend fun joinRoom(
        rawCode: String,
        profile: UserProfile,
        micGranted: Boolean,
    ): Result<String> {
        val roomCode = normalizeRoomCode(rawCode)
        var currentPath = "rooms/$roomCode"
        return try {
            val uid = requireUserId()
            val nickname = profile.nickname.trim().replace(Regex("\\s+"), " ").take(24)
            if (nickname.isEmpty()) {
                return Result.failure(
                    RoomException(RoomErrorCode.INVALID_NICKNAME, "Введите никнейм (1–24 символа).")
                )
            }
            if (!isValidRoomCode(roomCode)) {
                return Result.failure(
                    RoomException(
                        RoomErrorCode.INVALID_ROOM_CODE,
                        "Код комнаты должен содержать 4–16 латинских букв или цифр."
                    )
                )
            }

            val roomRef = db.collection("rooms").document(roomCode)
            currentPath = roomRef.path
            val snapshot = roomRef.get().await()
            if (!snapshot.exists()) {
                return Result.failure(
                    RoomException(RoomErrorCode.ROOM_NOT_FOUND, "Комната $roomCode не найдена.")
                )
            }

            val room = snapshot.toObject(VoiceRoom::class.java, DocumentSnapshot.ServerTimestampBehavior.ESTIMATE)
                ?: return Result.failure(
                    RoomException(RoomErrorCode.ROOM_NOT_FOUND, "Комната $roomCode не найдена.")
                )

            if (room.status != "active") {
                return Result.failure(
                    RoomException(RoomErrorCode.ROOM_CLOSED, "Комната $roomCode уже закрыта.")
                )
            }
            val nowMs = System.currentTimeMillis()
            val expiresMs = room.expiresAt?.toDate()?.time ?: 0L
            if (expiresMs <= nowMs) {
                return Result.failure(
                    RoomException(RoomErrorCode.ROOM_EXPIRED, "Срок действия комнаты $roomCode истёк.")
                )
            }

            // Clean up any stale participant (>90s inactive) when room is full
            if (room.memberUids.size >= MAX_ROOM_PARTICIPANTS && uid !in room.memberUids) {
                val staleUid = room.memberUids.firstOrNull { memberUid ->
                    memberUid != uid && isHeartbeatStale(room.memberHeartbeats[memberUid], nowMs)
                }
                if (staleUid != null) {
                    evictStaleParticipant(roomCode, staleUid)
                }
            }

            val participantRef = roomRef.collection("participants").document(uid)
            val initialAudioState = if (micGranted) "connecting" else "mic_denied"

            db.runTransaction { tx ->
                val freshSnap = tx.get(roomRef)
                if (!freshSnap.exists()) {
                    throw RoomException(RoomErrorCode.ROOM_NOT_FOUND, "Комната $roomCode не найдена.")
                }
                val freshStatus = freshSnap.getString("status") ?: "closed"
                if (freshStatus != "active") {
                    throw RoomException(RoomErrorCode.ROOM_CLOSED, "Комната $roomCode уже закрыта.")
                }
                val freshExpiresMs = freshSnap.getTimestamp("expiresAt")?.toDate()?.time ?: 0L
                if (freshExpiresMs <= System.currentTimeMillis()) {
                    throw RoomException(RoomErrorCode.ROOM_EXPIRED, "Срок действия комнаты $roomCode истёк.")
                }

                @Suppress("UNCHECKED_CAST")
                val members = (freshSnap.get("memberUids") as? List<String>).orEmpty()
                val hostUid = freshSnap.getString("hostUid").orEmpty()
                val alreadyMember = uid in members

                if (!alreadyMember && members.size >= MAX_ROOM_PARTICIPANTS) {
                    throw RoomException(
                        RoomErrorCode.ROOM_FULL,
                        "В комнате уже $MAX_ROOM_PARTICIPANTS из $MAX_ROOM_PARTICIPANTS участников."
                    )
                }

                val existingParticipant = tx.get(participantRef)

                val updatedMembers = if (alreadyMember) members else (members + uid)
                val roomUpdate = mutableMapOf<String, Any>(
                    "memberHeartbeats.$uid" to FieldValue.serverTimestamp(),
                    "updatedAt" to FieldValue.serverTimestamp(),
                )
                if (!alreadyMember) {
                    roomUpdate["memberUids"] = updatedMembers
                    roomUpdate["participantCount"] = updatedMembers.size.toLong()
                }
                tx.update(roomRef, roomUpdate)

                if (existingParticipant.exists()) {
                    val partUpdate = buildMap<String, Any> {
                        put("displayName", nickname)
                        profile.avatarBase64?.takeIf { it.length <= 180_000 }?.let { put("avatarBase64", it) }
                        put("avatarColorIndex", profile.avatarColorIndex.coerceIn(0, 7).toLong())
                        put("muted", !micGranted)
                        put("audioState", initialAudioState)
                        put("lastSeenAt", FieldValue.serverTimestamp())
                    }
                    tx.update(participantRef, partUpdate)
                } else {
                    val participantPayload = buildMap<String, Any> {
                        put("userId", uid)
                        put("displayName", nickname)
                        profile.avatarBase64?.takeIf { it.length <= 180_000 }?.let { put("avatarBase64", it) }
                        put("avatarColorIndex", profile.avatarColorIndex.coerceIn(0, 7).toLong())
                        put("host", hostUid == uid)
                        put("muted", !micGranted)
                        put("audioState", initialAudioState)
                        put("joinedAt", FieldValue.serverTimestamp())
                        put("lastSeenAt", FieldValue.serverTimestamp())
                    }
                    tx.set(participantRef, participantPayload)
                }
            }.await()

            sendSystemMessage(roomCode, uid, nickname, "$nickname присоединился к комнате.")
            Result.success(roomCode)
        } catch (e: CancellationException) {
            throw e
        } catch (e: RoomException) {
            Result.failure(e)
        } catch (e: Exception) {
            handleFirestoreError(e, OperationType.WRITE, currentPath)
            Result.failure(mapFirestoreException(e))
        }
    }

    private suspend fun evictStaleParticipant(roomCode: String, staleUid: String) {
        val roomRef = db.collection("rooms").document(roomCode)
        val stalePartRef = roomRef.collection("participants").document(staleUid)
        try {
            db.runTransaction { tx ->
                val snap = tx.get(roomRef)
                if (!snap.exists()) return@runTransaction
                @Suppress("UNCHECKED_CAST")
                val members = (snap.get("memberUids") as? List<String>).orEmpty()
                if (staleUid !in members) return@runTransaction
                val updated = members.filter { it != staleUid }
                tx.update(
                    roomRef,
                    mapOf(
                        "memberUids" to updated,
                        "participantCount" to updated.size.toLong(),
                        "memberHeartbeats.$staleUid" to FieldValue.delete(),
                        "lastEvictedUid" to staleUid,
                        "updatedAt" to FieldValue.serverTimestamp(),
                    )
                )
                tx.delete(stalePartRef)
            }.await()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            handleFirestoreError(e, OperationType.UPDATE, roomRef.path)
        }
    }

    suspend fun leaveRoom(
        roomCode: String,
        displayName: String,
        peerUids: List<String>,
    ): Result<Unit> = withContext(NonCancellable) {
        val path = "rooms/$roomCode"
        try {
            val uid = auth.currentUser?.uid ?: return@withContext Result.success(Unit)
            val roomRef = db.collection("rooms").document(roomCode)
            val partRef = roomRef.collection("participants").document(uid)

            // Best-effort "bye" signal for active peers
            peerUids.filter { it != uid }.forEach { peerUid ->
                runCatching {
                    roomRef.collection("signals").document().set(
                        mapOf(
                            "fromUid" to uid,
                            "toUid" to peerUid,
                            "kind" to "bye",
                            "createdAt" to FieldValue.serverTimestamp(),
                        )
                    ).await()
                }
            }

            // Best-effort system leave message before removing membership
            runCatching {
                val safeName = displayName.trim().take(24).ifEmpty { "Участник" }
                sendSystemMessage(roomCode, uid, safeName, "$safeName вышел из комнаты.")
            }

            // Remove participant doc & remove self from room memberUids atomically
            db.runTransaction { tx ->
                val snap = tx.get(roomRef)
                if (!snap.exists()) return@runTransaction
                @Suppress("UNCHECKED_CAST")
                val members = (snap.get("memberUids") as? List<String>).orEmpty()
                val updated = members.filter { it != uid }
                val newStatus = if (updated.isEmpty()) "closed" else (snap.getString("status") ?: "active")
                val updates = mutableMapOf<String, Any>(
                    "memberUids" to updated,
                    "participantCount" to updated.size.toLong(),
                    "memberHeartbeats.$uid" to FieldValue.delete(),
                    "status" to newStatus,
                    "updatedAt" to FieldValue.serverTimestamp(),
                )
                tx.update(roomRef, updates)
                tx.delete(partRef)
            }.await()

            Result.success(Unit)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            handleFirestoreError(e, OperationType.UPDATE, path)
            Result.failure(e)
        }
    }

    suspend fun sendHeartbeat(roomCode: String): Result<Unit> {
        val uid = auth.currentUser?.uid ?: return Result.failure(IllegalStateException("Not signed in"))
        val roomRef = db.collection("rooms").document(roomCode)
        val partRef = roomRef.collection("participants").document(uid)
        return try {
            val batch = db.batch()
            batch.update(
                roomRef,
                mapOf(
                    "memberHeartbeats.$uid" to FieldValue.serverTimestamp(),
                    "updatedAt" to FieldValue.serverTimestamp(),
                )
            )
            batch.update(partRef, mapOf("lastSeenAt" to FieldValue.serverTimestamp()))
            batch.commit().await()
            Result.success(Unit)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            handleFirestoreError(e, OperationType.UPDATE, roomRef.path)
            Result.failure(e)
        }
    }

    suspend fun updateParticipantAudioState(
        roomCode: String,
        muted: Boolean,
        audioState: String,
    ): Result<Unit> {
        val uid = auth.currentUser?.uid ?: return Result.failure(IllegalStateException("Not signed in"))
        val partRef = db.collection("rooms").document(roomCode).collection("participants").document(uid)
        return try {
            partRef.update(
                mapOf(
                    "muted" to muted,
                    "audioState" to audioState,
                    "lastSeenAt" to FieldValue.serverTimestamp(),
                )
            ).await()
            Result.success(Unit)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            handleFirestoreError(e, OperationType.UPDATE, partRef.path)
            Result.failure(e)
        }
    }

    suspend fun sendChatMessage(
        roomCode: String,
        senderName: String,
        rawText: String,
    ): Result<Unit> {
        val text = rawText.trim().take(500)
        if (text.isEmpty()) return Result.success(Unit)
        val safeName = senderName.trim().replace(Regex("\\s+"), " ").take(24).ifEmpty { "Участник" }
        val messagesRef = db.collection("rooms").document(roomCode).collection("messages")
        return try {
            val uid = requireUserId()
            messagesRef.document().set(
                mapOf(
                    "senderId" to uid,
                    "senderName" to safeName,
                    "text" to text,
                    "kind" to "chat",
                    "createdAt" to FieldValue.serverTimestamp(),
                )
            ).await()
            Result.success(Unit)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            handleFirestoreError(e, OperationType.CREATE, messagesRef.path)
            Result.failure(e)
        }
    }

    private suspend fun sendSystemMessage(
        roomCode: String,
        uid: String,
        senderName: String,
        text: String,
    ) {
        runCatching {
            db.collection("rooms").document(roomCode).collection("messages").document().set(
                mapOf(
                    "senderId" to uid,
                    "senderName" to senderName.take(24).ifEmpty { "Система" },
                    "text" to text.take(500),
                    "kind" to "system",
                    "createdAt" to FieldValue.serverTimestamp(),
                )
            ).await()
        }
    }

    suspend fun sendSignal(
        roomCode: String,
        toUid: String,
        kind: String,
        sdp: String? = null,
        candidate: String? = null,
        sdpMid: String? = null,
        sdpMLineIndex: Int? = null,
    ): Result<Unit> {
        val signalsRef = db.collection("rooms").document(roomCode).collection("signals")
        return try {
            val uid = requireUserId()
            if (toUid == uid || toUid.isBlank()) return Result.success(Unit)
            val payload = buildMap<String, Any> {
                put("fromUid", uid)
                put("toUid", toUid)
                put("kind", kind)
                sdp?.takeIf { it.length <= 20_000 }?.let { put("sdp", it) }
                candidate?.takeIf { it.length <= 2_048 }?.let { put("candidate", it) }
                sdpMid?.takeIf { it.length <= 64 }?.let { put("sdpMid", it) }
                sdpMLineIndex?.takeIf { it in 0..32 }?.let { put("sdpMLineIndex", it.toLong()) }
                put("createdAt", FieldValue.serverTimestamp())
            }
            signalsRef.document().set(payload).await()
            Result.success(Unit)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            handleFirestoreError(e, OperationType.CREATE, signalsRef.path)
            Result.failure(e)
        }
    }

    suspend fun deleteSignal(roomCode: String, signalId: String) {
        if (signalId.isBlank()) return
        val docRef = db.collection("rooms").document(roomCode).collection("signals").document(signalId)
        try {
            docRef.delete().await()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            handleFirestoreError(e, OperationType.DELETE, docRef.path)
        }
    }

    fun observeRoom(roomCode: String): Flow<VoiceRoom?> = flow {
        val uid = requireUserId()
        val ref = db.collection("rooms").document(roomCode)
        emitAll(
            ref.snapshots()
                .map { snap ->
                    if (!snap.exists()) null
                    else snap.toObject(VoiceRoom::class.java, DocumentSnapshot.ServerTimestampBehavior.ESTIMATE)
                }
                .catch { error ->
                    val fsError = unwrapFirestoreError(error)
                    if (fsError == null && error is CancellationException) throw error
                    if (auth.currentUser?.uid == uid) {
                        handleFirestoreError(fsError ?: error, OperationType.GET, ref.path)
                    }
                    throw error
                }
        )
    }

    fun observeParticipants(roomCode: String): Flow<List<RoomParticipant>> = flow {
        val uid = requireUserId()
        val ref = db.collection("rooms").document(roomCode).collection("participants")
        emitAll(
            ref.snapshots()
                .map { snap ->
                    snap.toObjects(RoomParticipant::class.java, DocumentSnapshot.ServerTimestampBehavior.ESTIMATE)
                        .sortedWith(compareByDescending<RoomParticipant> { it.host }.thenBy { it.joinedAt ?: Timestamp(0, 0) })
                }
                .catch { error ->
                    val fsError = unwrapFirestoreError(error)
                    if (fsError == null && error is CancellationException) throw error
                    if (auth.currentUser?.uid == uid) {
                        handleFirestoreError(fsError ?: error, OperationType.LIST, ref.path)
                    }
                    throw error
                }
        )
    }

    fun observeMessages(roomCode: String): Flow<List<RoomMessage>> = flow {
        val uid = requireUserId()
        val ref = db.collection("rooms").document(roomCode).collection("messages")
            .orderBy("createdAt", Query.Direction.ASCENDING)
            .limitToLast(200)
        emitAll(
            ref.snapshots()
                .map { snap ->
                    snap.toObjects(RoomMessage::class.java, DocumentSnapshot.ServerTimestampBehavior.ESTIMATE)
                }
                .catch { error ->
                    val fsError = unwrapFirestoreError(error)
                    if (fsError == null && error is CancellationException) throw error
                    if (auth.currentUser?.uid == uid) {
                        handleFirestoreError(fsError ?: error, OperationType.LIST, "rooms/$roomCode/messages")
                    }
                    throw error
                }
        )
    }

    fun observeIncomingSignals(roomCode: String): Flow<List<WebRtcSignal>> = flow {
        val uid = requireUserId()
        val ref = db.collection("rooms").document(roomCode).collection("signals")
            .whereEqualTo("toUid", uid)
        emitAll(
            ref.snapshots()
                .map { snap ->
                    snap.toObjects(WebRtcSignal::class.java, DocumentSnapshot.ServerTimestampBehavior.ESTIMATE)
                        .sortedBy { it.createdAt ?: Timestamp(0, 0) }
                }
                .catch { error ->
                    val fsError = unwrapFirestoreError(error)
                    if (fsError == null && error is CancellationException) throw error
                    if (auth.currentUser?.uid == uid) {
                        handleFirestoreError(fsError ?: error, OperationType.LIST, "rooms/$roomCode/signals")
                    }
                    throw error
                }
        )
    }

    private fun isHeartbeatStale(timestamp: Timestamp?, nowMs: Long): Boolean {
        if (timestamp == null) return true
        return (nowMs - timestamp.toDate().time) > STALE_PARTICIPANT_THRESHOLD_MS
    }

    private fun unwrapFirestoreError(error: Throwable): FirebaseFirestoreException? =
        generateSequence(error) { it.cause }
            .filterIsInstance<FirebaseFirestoreException>()
            .firstOrNull()

    private fun mapFirestoreException(e: Exception): RoomException {
        val message = when (e) {
            is FirebaseFirestoreException -> when (e.code) {
                FirebaseFirestoreException.Code.PERMISSION_DENIED ->
                    "Недостаточно прав или комната больше недоступна."
                FirebaseFirestoreException.Code.UNAVAILABLE ->
                    "Нет связи с сервером. Проверьте подключение к интернету."
                else -> e.localizedMessage ?: "Ошибка Firestore."
            }
            else -> e.localizedMessage ?: "Не удалось выполнить операцию."
        }
        return RoomException(RoomErrorCode.NETWORK_OR_PERMISSION, message, e)
    }
}
