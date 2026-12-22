package com.example.rtc

import android.content.Context
import android.util.Log
import com.example.BuildConfig
import com.example.data.PeerDiagnostics
import com.example.data.WebRtcSignal
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.webrtc.AudioSource
import org.webrtc.AudioTrack
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.MediaStreamTrack
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpReceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.audio.JavaAudioDeviceModule
import java.util.concurrent.ConcurrentHashMap

private const val RTC_TAG = "WebRtcVoiceEngine"

class WebRtcVoiceEngine(
    context: Context,
    private val myUid: String,
    private val onSendSignal: (
        toUid: String,
        kind: String,
        sdp: String?,
        candidate: String?,
        sdpMid: String?,
        sdpMLineIndex: Int?,
    ) -> Unit,
) {
    private val appContext = context.applicationContext
    val audioRoute = AudioRouteController(appContext)

    private var factory: PeerConnectionFactory? = null
    private var audioDeviceModule: JavaAudioDeviceModule? = null
    private var localAudioSource: AudioSource? = null
    private var localAudioTrack: AudioTrack? = null

    private val peerConnections = ConcurrentHashMap<String, PeerConnection>()
    private val remoteAudioTracks = ConcurrentHashMap<String, AudioTrack>()
    private val peerVolumes = ConcurrentHashMap<String, Float>()
    private val pendingIceCandidates = ConcurrentHashMap<String, MutableList<IceCandidate>>()
    private val peerSpeakingState = ConcurrentHashMap<String, Boolean>()
    private val remoteIceStates = ConcurrentHashMap<String, PeerConnection.IceConnectionState>()
    private val remoteConnStates = ConcurrentHashMap<String, PeerConnection.PeerConnectionState>()

    private var initialized = false
    private var hasMicPermission = false
    private var isMuted = true

    private val _peerDiagnostics = MutableStateFlow<List<PeerDiagnostics>>(emptyList())
    val peerDiagnostics: StateFlow<List<PeerDiagnostics>> = _peerDiagnostics.asStateFlow()

    val isTurnConfigured: Boolean =
        BuildConfig.TURN_URL.isNotBlank() &&
            BuildConfig.TURN_USERNAME.isNotBlank() &&
            BuildConfig.TURN_CREDENTIAL.isNotBlank()

    fun start(micGranted: Boolean, speakerphoneOn: Boolean) {
        hasMicPermission = micGranted
        isMuted = !micGranted
        audioRoute.activateVoiceMode(speakerphoneOn)

        if (!initialized) {
            initializeFactory(micGranted)
            initialized = true
        }
        setMuted(isMuted)
    }

    fun updateMicPermission(granted: Boolean) {
        if (hasMicPermission == granted) return
        hasMicPermission = granted
        if (!initialized) return
        if (granted && localAudioTrack == null) {
            createLocalAudioTrack()
            peerConnections.values.forEach { pc ->
                localAudioTrack?.let { track ->
                    runCatching { pc.addTrack(track, listOf("local_stream_$myUid")) }
                }
            }
            setMuted(false)
        }
    }

    fun setMuted(muted: Boolean) {
        isMuted = if (hasMicPermission) muted else true
        localAudioTrack?.setEnabled(!isMuted)
        if (isMuted) {
            peerSpeakingState[myUid] = false
        }
    }

    fun setSpeakerphone(enabled: Boolean) {
        audioRoute.setSpeakerphone(enabled)
    }

    fun toggleAudioRoute(): Boolean = audioRoute.toggleRoute()

    fun onBluetoothPermissionUpdated() {
        audioRoute.onBluetoothPermissionUpdated()
    }

    /**
     * Local-only per-participant playback volume (0f..1f).
     * Adjusting one peer's track never affects any other participant.
     */
    fun setParticipantVolume(remoteUid: String, volume: Float) {
        val clamped = volume.coerceIn(0f, 1f)
        peerVolumes[remoteUid] = clamped
        remoteAudioTracks[remoteUid]?.setVolume(clamped.toDouble())
    }

    fun getParticipantVolume(remoteUid: String): Float =
        peerVolumes[remoteUid] ?: 1f

    /**
     * Keeps mesh PeerConnections synchronized with the live participant list.
     * Uses deterministic offerer election (myUid < remoteUid) to avoid SDP glare.
     */
    fun syncPeers(activePeerUids: Set<String>) {
        if (!initialized) return
        val others = activePeerUids.filter { it != myUid && it.isNotBlank() }.toSet()

        // Close peers that left
        val stale = peerConnections.keys.filter { it !in others }
        stale.forEach { closePeer(it) }

        // Open connections for new peers
        others.forEach { remoteUid ->
            if (!peerConnections.containsKey(remoteUid)) {
                val pc = createPeerConnection(remoteUid)
                if (pc != null && myUid < remoteUid) {
                    createAndSendOffer(remoteUid, pc)
                }
            }
        }
        publishDiagnostics()
    }

    fun handleIncomingSignal(signal: WebRtcSignal) {
        if (!initialized || signal.fromUid == myUid || signal.fromUid.isBlank()) return
        val remoteUid = signal.fromUid

        when (signal.kind) {
            "bye" -> {
                closePeer(remoteUid)
                publishDiagnostics()
            }
            "offer" -> {
                val sdpText = signal.sdp ?: return
                val pc = peerConnections[remoteUid] ?: createPeerConnection(remoteUid) ?: return
                val offer = SessionDescription(SessionDescription.Type.OFFER, sdpText)
                pc.setRemoteDescription(
                    simpleSdpObserver("setRemoteOffer:$remoteUid") {
                        flushPendingIce(remoteUid, pc)
                        createAndSendAnswer(remoteUid, pc)
                    },
                    offer,
                )
            }
            "answer" -> {
                val sdpText = signal.sdp ?: return
                val pc = peerConnections[remoteUid] ?: return
                val answer = SessionDescription(SessionDescription.Type.ANSWER, sdpText)
                pc.setRemoteDescription(
                    simpleSdpObserver("setRemoteAnswer:$remoteUid") {
                        flushPendingIce(remoteUid, pc)
                    },
                    answer,
                )
            }
            "ice" -> {
                val candidateStr = signal.candidate ?: return
                val sdpMid = signal.sdpMid.orEmpty()
                val mLineIndex = (signal.sdpMLineIndex ?: 0L).toInt()
                val candidate = IceCandidate(sdpMid, mLineIndex, candidateStr)
                val pc = peerConnections[remoteUid]
                if (pc != null && pc.remoteDescription != null) {
                    pc.addIceCandidate(candidate)
                } else {
                    pendingIceCandidates.getOrPut(remoteUid) { mutableListOf() }.add(candidate)
                }
            }
        }
    }

    fun pollAudioLevelsAndDiagnostics() {
        if (!initialized) return
        peerConnections.forEach { (remoteUid, pc) ->
            pc.getStats { report ->
                var remoteSpeaking = false
                var localSpeaking = false
                report.statsMap.values.forEach { stats ->
                    when (stats.type) {
                        "inbound-rtp" -> {
                            val kind = stats.members["kind"]?.toString() ?: stats.members["mediaType"]?.toString()
                            if (kind == "audio") {
                                val level = (stats.members["audioLevel"] as? Number)?.toDouble() ?: 0.0
                                if (level > 0.04) remoteSpeaking = true
                            }
                        }
                        "media-source" -> {
                            val kind = stats.members["kind"]?.toString()
                            if (kind == "audio" && !isMuted) {
                                val level = (stats.members["audioLevel"] as? Number)?.toDouble() ?: 0.0
                                if (level > 0.04) localSpeaking = true
                            }
                        }
                    }
                }
                peerSpeakingState[remoteUid] = remoteSpeaking
                if (localSpeaking) {
                    peerSpeakingState[myUid] = true
                }
                publishDiagnostics()
            }
        }
        if (peerConnections.isEmpty()) {
            publishDiagnostics()
        }
    }

    fun isSpeaking(uid: String): Boolean = peerSpeakingState[uid] == true

    fun speakingMap(): Map<String, Boolean> = peerSpeakingState.toMap()

    fun shutdown() {
        peerConnections.keys.toList().forEach { closePeer(it) }
        peerConnections.clear()
        remoteAudioTracks.clear()
        pendingIceCandidates.clear()
        peerSpeakingState.clear()
        remoteIceStates.clear()
        remoteConnStates.clear()

        runCatching { localAudioTrack?.setEnabled(false) }
        runCatching { localAudioTrack?.dispose() }
        localAudioTrack = null

        runCatching { localAudioSource?.dispose() }
        localAudioSource = null

        runCatching { audioDeviceModule?.release() }
        audioDeviceModule = null

        runCatching { factory?.dispose() }
        factory = null

        initialized = false
        audioRoute.release()
        _peerDiagnostics.value = emptyList()
    }

    private fun initializeFactory(micGranted: Boolean) {
        val initOptions = PeerConnectionFactory.InitializationOptions.builder(appContext)
            .setEnableInternalTracer(false)
            .createInitializationOptions()
        PeerConnectionFactory.initialize(initOptions)

        val adm = JavaAudioDeviceModule.builder(appContext)
            .setUseHardwareAcousticEchoCanceler(true)
            .setUseHardwareNoiseSuppressor(true)
            .setUseLowLatency(true)
            .createAudioDeviceModule()
        audioDeviceModule = adm

        factory = PeerConnectionFactory.builder()
            .setAudioDeviceModule(adm)
            .createPeerConnectionFactory()

        if (micGranted) {
            createLocalAudioTrack()
        }
    }

    private fun createLocalAudioTrack() {
        val pcf = factory ?: return
        val audioConstraints = MediaConstraints().apply {
            mandatory.add(MediaConstraints.KeyValuePair("googEchoCancellation", "true"))
            mandatory.add(MediaConstraints.KeyValuePair("googAutoGainControl", "true"))
            mandatory.add(MediaConstraints.KeyValuePair("googNoiseSuppression", "true"))
            mandatory.add(MediaConstraints.KeyValuePair("googHighpassFilter", "true"))
        }
        val source = pcf.createAudioSource(audioConstraints)
        localAudioSource = source
        val track = pcf.createAudioTrack("local_audio_$myUid", source)
        track.setEnabled(!isMuted)
        localAudioTrack = track
    }

    private fun buildIceServers(): List<PeerConnection.IceServer> {
        val servers = mutableListOf(
            PeerConnection.IceServer.builder("stun:stun.l.google.com:19302").createIceServer(),
            PeerConnection.IceServer.builder("stun:stun1.l.google.com:19302").createIceServer(),
        )
        if (isTurnConfigured) {
            servers.add(
                PeerConnection.IceServer.builder(BuildConfig.TURN_URL)
                    .setUsername(BuildConfig.TURN_USERNAME)
                    .setPassword(BuildConfig.TURN_CREDENTIAL)
                    .createIceServer()
            )
        }
        return servers
    }

    private fun createPeerConnection(remoteUid: String): PeerConnection? {
        val pcf = factory ?: return null
        val rtcConfig = PeerConnection.RTCConfiguration(buildIceServers()).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            iceTransportsType = PeerConnection.IceTransportsType.ALL
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
        }

        val pc = pcf.createPeerConnection(
            rtcConfig,
            object : PeerConnection.Observer {
                override fun onSignalingChange(newState: PeerConnection.SignalingState?) {
                    publishDiagnostics()
                }

                override fun onIceConnectionChange(newState: PeerConnection.IceConnectionState?) {
                    if (newState != null) remoteIceStates[remoteUid] = newState
                    publishDiagnostics()
                }

                override fun onConnectionChange(newState: PeerConnection.PeerConnectionState?) {
                    if (newState != null) remoteConnStates[remoteUid] = newState
                    publishDiagnostics()
                }

                override fun onIceConnectionReceivingChange(receiving: Boolean) {}

                override fun onIceGatheringChange(newState: PeerConnection.IceGatheringState?) {}

                override fun onIceCandidate(candidate: IceCandidate?) {
                    candidate ?: return
                    onSendSignal(
                        remoteUid,
                        "ice",
                        null,
                        candidate.sdp,
                        candidate.sdpMid,
                        candidate.sdpMLineIndex,
                    )
                }

                override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>?) {}

                override fun onAddStream(stream: MediaStream?) {
                    val audio = stream?.audioTracks?.firstOrNull() ?: return
                    registerRemoteAudioTrack(remoteUid, audio)
                }

                override fun onRemoveStream(stream: MediaStream?) {}

                override fun onDataChannel(dataChannel: DataChannel?) {}

                override fun onRenegotiationNeeded() {}

                override fun onAddTrack(receiver: RtpReceiver?, streams: Array<out MediaStream>?) {
                    val track = receiver?.track()
                    if (track is AudioTrack) {
                        registerRemoteAudioTrack(remoteUid, track)
                    }
                }

                override fun onTrack(transceiver: org.webrtc.RtpTransceiver?) {
                    val track: MediaStreamTrack? = transceiver?.receiver?.track()
                    if (track is AudioTrack) {
                        registerRemoteAudioTrack(remoteUid, track)
                    }
                }
            },
        ) ?: return null

        localAudioTrack?.let { track ->
            pc.addTrack(track, listOf("local_stream_$myUid"))
        }
        peerConnections[remoteUid] = pc
        return pc
    }

    private fun registerRemoteAudioTrack(remoteUid: String, track: AudioTrack) {
        remoteAudioTracks[remoteUid] = track
        track.setEnabled(true)
        val vol = (peerVolumes[remoteUid] ?: 1f).coerceIn(0f, 1f)
        track.setVolume(vol.toDouble())
        publishDiagnostics()
    }

    private fun createAndSendOffer(remoteUid: String, pc: PeerConnection) {
        val constraints = MediaConstraints().apply {
            mandatory.add(MediaConstraints.KeyValuePair("OfferToReceiveAudio", "true"))
            mandatory.add(MediaConstraints.KeyValuePair("OfferToReceiveVideo", "false"))
        }
        pc.createOffer(
            object : SdpObserver {
                override fun onCreateSuccess(desc: SessionDescription?) {
                    desc ?: return
                    pc.setLocalDescription(
                        simpleSdpObserver("setLocalOffer:$remoteUid") {
                            onSendSignal(remoteUid, "offer", desc.description, null, null, null)
                        },
                        desc,
                    )
                }

                override fun onSetSuccess() {}
                override fun onCreateFailure(error: String?) {
                    Log.w(RTC_TAG, "createOffer failed for $remoteUid: $error")
                }

                override fun onSetFailure(error: String?) {}
            },
            constraints,
        )
    }

    private fun createAndSendAnswer(remoteUid: String, pc: PeerConnection) {
        val constraints = MediaConstraints().apply {
            mandatory.add(MediaConstraints.KeyValuePair("OfferToReceiveAudio", "true"))
            mandatory.add(MediaConstraints.KeyValuePair("OfferToReceiveVideo", "false"))
        }
        pc.createAnswer(
            object : SdpObserver {
                override fun onCreateSuccess(desc: SessionDescription?) {
                    desc ?: return
                    pc.setLocalDescription(
                        simpleSdpObserver("setLocalAnswer:$remoteUid") {
                            onSendSignal(remoteUid, "answer", desc.description, null, null, null)
                        },
                        desc,
                    )
                }

                override fun onSetSuccess() {}
                override fun onCreateFailure(error: String?) {
                    Log.w(RTC_TAG, "createAnswer failed for $remoteUid: $error")
                }

                override fun onSetFailure(error: String?) {}
            },
            constraints,
        )
    }

    private fun flushPendingIce(remoteUid: String, pc: PeerConnection) {
        val queued = pendingIceCandidates.remove(remoteUid) ?: return
        queued.forEach { pc.addIceCandidate(it) }
    }

    private fun closePeer(remoteUid: String) {
        remoteAudioTracks.remove(remoteUid)
        pendingIceCandidates.remove(remoteUid)
        peerSpeakingState.remove(remoteUid)
        remoteIceStates.remove(remoteUid)
        remoteConnStates.remove(remoteUid)
        val pc = peerConnections.remove(remoteUid)
        runCatching { pc?.close() }
        runCatching { pc?.dispose() }
    }

    private fun publishDiagnostics() {
        val list = peerConnections.entries.map { (peerUid, pc) ->
            PeerDiagnostics(
                peerUid = peerUid,
                iceState = (remoteIceStates[peerUid] ?: pc.iceConnectionState()).name,
                connectionState = (remoteConnStates[peerUid] ?: pc.connectionState()).name,
                signalingState = pc.signalingState().name,
                hasRemoteAudioTrack = remoteAudioTracks.containsKey(peerUid),
                speaking = peerSpeakingState[peerUid] == true,
            )
        }
        _peerDiagnostics.value = list
    }

    private fun simpleSdpObserver(tag: String, onSuccess: () -> Unit): SdpObserver =
        object : SdpObserver {
            override fun onCreateSuccess(desc: SessionDescription?) {}
            override fun onSetSuccess() = onSuccess()
            override fun onCreateFailure(error: String?) {
                Log.w(RTC_TAG, "$tag createFailure: $error")
            }

            override fun onSetFailure(error: String?) {
                Log.w(RTC_TAG, "$tag setFailure: $error")
            }
        }
}
