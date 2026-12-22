package com.example.ui

import android.content.Context
import android.util.Log
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.example.data.DiagnosticsSnapshot
import com.example.data.HEARTBEAT_INTERVAL_MS
import com.example.data.ProfileStore
import com.example.data.RoomMessage
import com.example.data.RoomParticipant
import com.example.data.RoomRepository
import com.example.data.VoiceRoom
import com.example.rtc.AudioRouteKind
import com.example.rtc.CallServiceCommand
import com.example.rtc.CallSessionBridge
import com.example.rtc.VoiceCallService
import com.example.rtc.WebRtcVoiceEngine
import com.google.firebase.firestore.FirebaseFirestoreException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

data class RoomUiState(
    val roomCode: String = "",
    val room: VoiceRoom? = null,
    val participants: List<RoomParticipant> = emptyList(),
    val messages: List<RoomMessage> = emptyList(),
    val volumes: Map<String, Float> = emptyMap(),
    val speakingUids: Set<String> = emptySet(),
    val myMuted: Boolean = false,
    val speakerphoneOn: Boolean = true,
    val audioRoute: AudioRouteKind = AudioRouteKind.SPEAKER,
    val audioDeviceLabel: String = "",
    val hasExternalHeadset: Boolean = false,
    val micPermissionGranted: Boolean = false,
    val chatInput: String = "",
    val isSendingMessage: Boolean = false,
    val isLeaving: Boolean = false,
    val shouldExitRoom: Boolean = false,
    val roomClosedReason: String? = null,
    val signalingStatus: String = "connecting",
    val errorMessage: String? = null,
    val diagnostics: DiagnosticsSnapshot = DiagnosticsSnapshot(),
)

class RoomViewModel(
    appContext: Context,
    private val repository: RoomRepository,
    private val profileStore: ProfileStore,
    private val currentUserId: String,
    private val roomCode: String,
    initialMicGranted: Boolean,
) : ViewModel() {

    private val context = appContext.applicationContext

    private val _uiState = MutableStateFlow(
        RoomUiState(
            roomCode = roomCode,
            micPermissionGranted = initialMicGranted,
            myMuted = !initialMicGranted,
        )
    )
    val uiState: StateFlow<RoomUiState> = _uiState.asStateFlow()

    private val handledSignalIds = HashSet<String>()
    private var myDisplayName: String = "Участник"
    private var cleanedUp = false

    private val voiceEngine = WebRtcVoiceEngine(
        context = context,
        myUid = currentUserId,
        onSendSignal = { toUid, kind, sdp, candidate, sdpMid, sdpMLineIndex ->
            viewModelScope.launch {
                repository.sendSignal(
                    roomCode = roomCode,
                    toUid = toUid,
                    kind = kind,
                    sdp = sdp,
                    candidate = candidate,
                    sdpMid = sdpMid,
                    sdpMLineIndex = sdpMLineIndex,
                )
            }
        },
    )

    private var heartbeatJob: Job? = null
    private var statsJob: Job? = null
    private var listenersJobs: MutableList<Job> = mutableListOf()

    init {
        viewModelScope.launch {
            val storedProfile = profileStore.profile.first()
            myDisplayName = storedProfile.nickname.ifBlank { "Участник" }
            val speaker = storedProfile.speakerphoneDefault
            _uiState.update { it.copy(speakerphoneOn = speaker) }

            voiceEngine.start(
                micGranted = initialMicGranted,
                speakerphoneOn = speaker,
            )
            updateCallNotification()
            updateAudioStateInFirestore()
            startObservers()
            startHeartbeatLoop()
            startStatsLoop()
            refreshDiagnostics()
        }
    }

    private fun startObservers() {
        // Live audio route updates (Bluetooth / wired / USB / speaker / earpiece)
        listenersJobs += viewModelScope.launch {
            voiceEngine.audioRoute.routeState.collect { route ->
                _uiState.update {
                    it.copy(
                        audioRoute = route.activeRoute,
                        audioDeviceLabel = route.deviceLabel,
                        hasExternalHeadset = route.hasExternalHeadset,
                        speakerphoneOn = route.activeRoute == AudioRouteKind.SPEAKER,
                    )
                }
                if (!cleanedUp) {
                    updateCallNotification()
                    refreshDiagnostics()
                }
            }
        }

        // Commands triggered from the ongoing call notification (Mute / Hang Up)
        listenersJobs += viewModelScope.launch {
            CallSessionBridge.commands.collect { command ->
                if (cleanedUp) return@collect
                when (command) {
                    CallServiceCommand.ToggleMute -> toggleMute()
                    CallServiceCommand.HangUp -> {
                        leaveRoomCleanly()
                        _uiState.update { it.copy(shouldExitRoom = true) }
                    }
                }
            }
        }

        // Room metadata observer
        listenersJobs += viewModelScope.launch {
            repository.observeRoom(roomCode)
                .catch { error ->
                    val fsError = unwrapFirestoreError(error)
                    if (fsError == null && error is CancellationException) throw error
                    _uiState.update {
                        it.copy(
                            signalingStatus = "error",
                            errorMessage = (fsError ?: error).localizedMessage
                                ?: "Потеряно соединение с комнатой.",
                        )
                    }
                    refreshDiagnostics()
                }
                .collect { room ->
                    if (room == null) {
                        _uiState.update {
                            it.copy(
                                room = null,
                                roomClosedReason = "Комната была удалена.",
                                signalingStatus = "closed",
                            )
                        }
                    } else if (room.status != "active") {
                        _uiState.update {
                            it.copy(
                                room = room,
                                roomClosedReason = "Комната была закрыта.",
                                signalingStatus = "closed",
                            )
                        }
                    } else {
                        _uiState.update {
                            it.copy(room = room, signalingStatus = "connected", errorMessage = null)
                        }
                    }
                    refreshDiagnostics()
                }
        }

        // Participants observer -> keeps WebRTC mesh in sync
        listenersJobs += viewModelScope.launch {
            repository.observeParticipants(roomCode)
                .catch { error ->
                    val fsError = unwrapFirestoreError(error)
                    if (fsError == null && error is CancellationException) throw error
                    Log.w("RoomVM", "Participants listener error", fsError ?: error)
                }
                .collect { participants ->
                    val peerUids = participants.map { it.userId }.filter { it != currentUserId }.toSet()
                    voiceEngine.syncPeers(peerUids)
                    _uiState.update { state ->
                        val nextVolumes = state.volumes.toMutableMap()
                        peerUids.forEach { uid ->
                            if (!nextVolumes.containsKey(uid)) {
                                nextVolumes[uid] = voiceEngine.getParticipantVolume(uid)
                            }
                        }
                        state.copy(
                            participants = participants,
                            volumes = nextVolumes,
                        )
                    }
                    refreshDiagnostics()
                }
        }

        // Text chat observer
        listenersJobs += viewModelScope.launch {
            repository.observeMessages(roomCode)
                .catch { error ->
                    val fsError = unwrapFirestoreError(error)
                    if (fsError == null && error is CancellationException) throw error
                    Log.w("RoomVM", "Messages listener error", fsError ?: error)
                }
                .collect { messages ->
                    _uiState.update { it.copy(messages = messages) }
                }
        }

        // Incoming WebRTC signals observer
        listenersJobs += viewModelScope.launch {
            repository.observeIncomingSignals(roomCode)
                .catch { error ->
                    val fsError = unwrapFirestoreError(error)
                    if (fsError == null && error is CancellationException) throw error
                    _uiState.update { it.copy(signalingStatus = "error") }
                    refreshDiagnostics()
                }
                .collect { signals ->
                    signals.forEach { signal ->
                        if (signal.id.isNotBlank() && handledSignalIds.add(signal.id)) {
                            voiceEngine.handleIncomingSignal(signal)
                            launch { repository.deleteSignal(roomCode, signal.id) }
                        }
                    }
                    refreshDiagnostics()
                }
        }
    }

    private fun startHeartbeatLoop() {
        heartbeatJob = viewModelScope.launch {
            while (isActive) {
                delay(HEARTBEAT_INTERVAL_MS)
                repository.sendHeartbeat(roomCode)
            }
        }
    }

    private fun startStatsLoop() {
        statsJob = viewModelScope.launch {
            while (isActive) {
                voiceEngine.pollAudioLevelsAndDiagnostics()
                val speaking = voiceEngine.speakingMap()
                    .filterValues { it }
                    .keys
                _uiState.update { it.copy(speakingUids = speaking) }
                refreshDiagnostics()
                delay(1200L)
            }
        }
    }

    fun onMicPermissionResult(granted: Boolean) {
        _uiState.update {
            it.copy(
                micPermissionGranted = granted,
                myMuted = !granted,
            )
        }
        voiceEngine.updateMicPermission(granted)
        voiceEngine.setMuted(!granted)
        updateCallNotification()
        viewModelScope.launch { updateAudioStateInFirestore() }
        refreshDiagnostics()
    }

    fun onBluetoothPermissionResult() {
        voiceEngine.onBluetoothPermissionUpdated()
        refreshDiagnostics()
    }

    fun toggleMute() {
        val state = _uiState.value
        if (!state.micPermissionGranted) return
        val newMuted = !state.myMuted
        _uiState.update { it.copy(myMuted = newMuted) }
        voiceEngine.setMuted(newMuted)
        updateCallNotification()
        viewModelScope.launch { updateAudioStateInFirestore() }
        refreshDiagnostics()
    }

    fun toggleSpeakerphone() {
        val hasHeadset = voiceEngine.audioRoute.hasExternalHeadset()
        val preferredSpeaker = voiceEngine.toggleAudioRoute()
        if (!hasHeadset) {
            viewModelScope.launch { profileStore.saveSpeakerphoneDefault(preferredSpeaker) }
        }
        refreshDiagnostics()
    }

    fun setParticipantVolume(peerUid: String, volume: Float) {
        val clamped = volume.coerceIn(0f, 1f)
        voiceEngine.setParticipantVolume(peerUid, clamped)
        _uiState.update { state ->
            state.copy(volumes = state.volumes + (peerUid to clamped))
        }
    }

    fun onChatInputChange(value: String) {
        _uiState.update { it.copy(chatInput = value.take(500)) }
    }

    fun sendChatMessage() {
        val text = _uiState.value.chatInput.trim()
        if (text.isEmpty() || _uiState.value.isSendingMessage) return
        viewModelScope.launch {
            _uiState.update { it.copy(isSendingMessage = true) }
            val result = repository.sendChatMessage(roomCode, myDisplayName, text)
            _uiState.update { state ->
                if (result.isSuccess) {
                    state.copy(chatInput = "", isSendingMessage = false, errorMessage = null)
                } else {
                    state.copy(
                        isSendingMessage = false,
                        errorMessage = "Не удалось отправить сообщение.",
                    )
                }
            }
        }
    }

    fun dismissError() {
        _uiState.update { it.copy(errorMessage = null) }
    }

    fun refreshDiagnostics() {
        val state = _uiState.value
        _uiState.update {
            it.copy(
                diagnostics = DiagnosticsSnapshot(
                    micPermissionGranted = state.micPermissionGranted,
                    audioDeviceLabel = voiceEngine.audioRoute.currentDeviceLabel(),
                    audioModeLabel = voiceEngine.audioRoute.currentModeLabel(),
                    speakerphoneOn = state.speakerphoneOn,
                    signalingStatus = state.signalingStatus,
                    turnConfigured = voiceEngine.isTurnConfigured,
                    activeRoomCode = roomCode,
                    peers = voiceEngine.peerDiagnostics.value,
                    lastError = state.errorMessage,
                )
            )
        }
    }

    private fun updateCallNotification() {
        if (cleanedUp) return
        val state = _uiState.value
        if (!state.micPermissionGranted) return
        VoiceCallService.startOrUpdate(
            context = context,
            roomCode = roomCode,
            deviceLabel = voiceEngine.audioRoute.currentDeviceLabel(),
            muted = state.myMuted,
        )
    }

    private suspend fun updateAudioStateInFirestore() {
        val state = _uiState.value
        val audioState = when {
            !state.micPermissionGranted -> "mic_denied"
            state.myMuted -> "muted"
            else -> "connected"
        }
        repository.updateParticipantAudioState(
            roomCode = roomCode,
            muted = state.myMuted,
            audioState = audioState,
        )
    }

    suspend fun leaveRoomCleanly() {
        if (cleanedUp) return
        cleanedUp = true
        _uiState.update { it.copy(isLeaving = true) }

        val peerUids = _uiState.value.participants.map { it.userId }.filter { it != currentUserId }
        heartbeatJob?.cancel()
        statsJob?.cancel()
        listenersJobs.forEach { it.cancel() }
        listenersJobs.clear()

        VoiceCallService.stop(context)
        voiceEngine.shutdown()
        repository.leaveRoom(roomCode, myDisplayName, peerUids)
    }

    override fun onCleared() {
        if (!cleanedUp) {
            cleanedUp = true
            heartbeatJob?.cancel()
            statsJob?.cancel()
            listenersJobs.forEach { it.cancel() }
            VoiceCallService.stop(context)
            voiceEngine.shutdown()
        }
        super.onCleared()
    }

    private fun unwrapFirestoreError(error: Throwable): FirebaseFirestoreException? =
        generateSequence(error) { it.cause }
            .filterIsInstance<FirebaseFirestoreException>()
            .firstOrNull()
}
