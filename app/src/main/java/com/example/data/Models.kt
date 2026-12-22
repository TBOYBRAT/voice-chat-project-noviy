package com.example.data

import androidx.annotation.Keep
import com.google.firebase.Timestamp
import com.google.firebase.firestore.DocumentId
import com.google.firebase.firestore.IgnoreExtraProperties
import com.google.firebase.firestore.ServerTimestamp

const val MAX_ROOM_PARTICIPANTS = 10
const val STALE_PARTICIPANT_THRESHOLD_MS = 90_000L
const val HEARTBEAT_INTERVAL_MS = 25_000L
const val ROOM_TTL_HOURS = 12L

@Keep
@IgnoreExtraProperties
data class VoiceRoom(
    @DocumentId val id: String = "",
    val roomCode: String = "",
    val hostUid: String = "",
    val status: String = "active",
    val participantCount: Long = 0L,
    val maxParticipants: Long = MAX_ROOM_PARTICIPANTS.toLong(),
    val memberUids: List<String> = emptyList(),
    val memberHeartbeats: Map<String, Timestamp> = emptyMap(),
    val lastEvictedUid: String? = null,
    val expiresAt: Timestamp? = null,
    @ServerTimestamp val createdAt: Timestamp? = null,
    @ServerTimestamp val updatedAt: Timestamp? = null,
)

@Keep
@IgnoreExtraProperties
data class RoomParticipant(
    @DocumentId val id: String = "",
    val userId: String = "",
    val displayName: String = "",
    val avatarBase64: String? = null,
    val avatarColorIndex: Long = 0L,
    val host: Boolean = false,
    val muted: Boolean = false,
    val audioState: String = "connecting",
    @ServerTimestamp val joinedAt: Timestamp? = null,
    @ServerTimestamp val lastSeenAt: Timestamp? = null,
)

@Keep
@IgnoreExtraProperties
data class RoomMessage(
    @DocumentId val id: String = "",
    val senderId: String = "",
    val senderName: String = "",
    val text: String = "",
    val kind: String = "chat",
    @ServerTimestamp val createdAt: Timestamp? = null,
)

@Keep
@IgnoreExtraProperties
data class WebRtcSignal(
    @DocumentId val id: String = "",
    val fromUid: String = "",
    val toUid: String = "",
    val kind: String = "",
    val sdp: String? = null,
    val candidate: String? = null,
    val sdpMid: String? = null,
    val sdpMLineIndex: Long? = null,
    @ServerTimestamp val createdAt: Timestamp? = null,
)

data class UserProfile(
    val nickname: String = "",
    val avatarLocalPath: String? = null,
    val avatarBase64: String? = null,
    val avatarColorIndex: Int = 0,
    val speakerphoneDefault: Boolean = true,
)

enum class RoomErrorCode {
    INVALID_NICKNAME,
    INVALID_ROOM_CODE,
    ROOM_NOT_FOUND,
    ROOM_CLOSED,
    ROOM_EXPIRED,
    ROOM_FULL,
    NETWORK_OR_PERMISSION,
}

class RoomException(
    val code: RoomErrorCode,
    override val message: String,
    cause: Throwable? = null,
) : Exception(message, cause)

sealed interface UiState<out T> {
    data object Loading : UiState<Nothing>
    data class Success<T>(val data: T) : UiState<T>
    data class Error(val message: String) : UiState<Nothing>
}

data class PeerDiagnostics(
    val peerUid: String,
    val iceState: String,
    val connectionState: String,
    val signalingState: String,
    val hasRemoteAudioTrack: Boolean,
    val speaking: Boolean,
)

data class DiagnosticsSnapshot(
    val micPermissionGranted: Boolean = false,
    val audioDeviceLabel: String = "Не инициализировано",
    val audioModeLabel: String = "NORMAL",
    val speakerphoneOn: Boolean = true,
    val signalingStatus: String = "idle",
    val turnConfigured: Boolean = false,
    val activeRoomCode: String? = null,
    val peers: List<PeerDiagnostics> = emptyList(),
    val lastError: String? = null,
)
