package com.example.rtc

import android.bluetooth.BluetoothHeadset
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.core.content.ContextCompat
import com.example.R
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

private const val AUDIO_TAG = "AudioRouteController"

enum class AudioRouteKind {
    SPEAKER,
    EARPIECE,
    BLUETOOTH,
    WIRED,
    USB,
}

data class AudioRouteState(
    val activeRoute: AudioRouteKind = AudioRouteKind.SPEAKER,
    val hasExternalHeadset: Boolean = false,
    val deviceLabel: String = "",
)

class AudioRouteController(context: Context) {

    private val appContext = context.applicationContext
    private val audioManager =
        appContext.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    private val mainHandler = Handler(Looper.getMainLooper())

    private var previousMode: Int = AudioManager.MODE_NORMAL
    private var previousSpeakerphone: Boolean = false
    private var audioFocusRequest: AudioFocusRequest? = null
    private var isActive: Boolean = false

    // User's preferred route when no external headset is connected.
    private var preferredSpeakerphone: Boolean = true

    // When an external headset is connected, null means "auto-route to headset".
    // True means the user manually forced the phone speaker over the headset.
    private var manualSpeakerOverride: Boolean? = null

    private var deviceCallback: AudioDeviceCallback? = null
    private var commDeviceListener: Any? = null
    private var legacyReceiver: BroadcastReceiver? = null
    private var pendingReapplyRunnable: Runnable? = null

    private val _routeState = MutableStateFlow(
        AudioRouteState(
            activeRoute = AudioRouteKind.SPEAKER,
            hasExternalHeadset = false,
            deviceLabel = appContext.getString(R.string.audio_device_idle),
        )
    )
    val routeState: StateFlow<AudioRouteState> = _routeState.asStateFlow()

    fun activateVoiceMode(speakerphoneOn: Boolean) {
        preferredSpeakerphone = speakerphoneOn
        manualSpeakerOverride = null

        if (!isActive) {
            previousMode = audioManager.mode
            @Suppress("DEPRECATION")
            previousSpeakerphone = audioManager.isSpeakerphoneOn
            requestVoiceFocus()
            registerDeviceListeners()
            isActive = true
        }
        audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
        applyBestRoute()
        // Re-check briefly after entering MODE_IN_COMMUNICATION because some Samsung
        // Bluetooth headsets appear in availableCommunicationDevices with a short delay.
        scheduleDelayedReapply(400L)
    }

    /**
     * Toggles the active audio route intuitively:
     * - If an external headset (Bluetooth / wired / USB) is connected, toggles between
     *   the headset (output + headset mic) and the phone loudspeaker.
     * - Otherwise toggles between the phone loudspeaker and the earpiece.
     *
     * Returns the updated phone-speaker preference (for persisting only when no headset is active).
     */
    fun toggleRoute(): Boolean {
        val hasHeadset = hasExternalHeadset()
        if (hasHeadset) {
            manualSpeakerOverride = if (isCurrentlyOnExternalHeadset()) true else null
            applyBestRoute()
            return preferredSpeakerphone
        }
        val nextSpeaker = !preferredSpeakerphone
        setSpeakerphone(nextSpeaker)
        return nextSpeaker
    }

    fun setSpeakerphone(enabled: Boolean) {
        preferredSpeakerphone = enabled
        manualSpeakerOverride = if (hasExternalHeadset() && enabled) true else null
        applyBestRoute()
    }

    fun onBluetoothPermissionUpdated() {
        if (!isActive) return
        manualSpeakerOverride = null
        applyBestRoute()
        scheduleDelayedReapply(350L)
    }

    fun isCurrentlyOnExternalHeadset(): Boolean = when (_routeState.value.activeRoute) {
        AudioRouteKind.BLUETOOTH,
        AudioRouteKind.WIRED,
        AudioRouteKind.USB -> true
        else -> false
    }

    fun hasExternalHeadset(): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            return findBestExternalCommunicationDevice() != null
        }
        val outputs = audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
        return outputs.any { isExternalHeadsetType(it.type) }
    }

    fun release() {
        if (!isActive) return
        cancelDelayedReapply()
        unregisterDeviceListeners()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            runCatching { audioManager.clearCommunicationDevice() }
        } else {
            @Suppress("DEPRECATION")
            runCatching {
                audioManager.isBluetoothScoOn = false
                audioManager.stopBluetoothSco()
                audioManager.isSpeakerphoneOn = previousSpeakerphone
            }
        }
        runCatching { audioManager.mode = previousMode }
        audioFocusRequest?.let { runCatching { audioManager.abandonAudioFocusRequest(it) } }
        audioFocusRequest = null
        isActive = false
        manualSpeakerOverride = null
        publishState(
            AudioRouteState(
                activeRoute = AudioRouteKind.SPEAKER,
                hasExternalHeadset = false,
                deviceLabel = appContext.getString(R.string.audio_device_idle),
            )
        )
    }

    fun currentDeviceLabel(): String {
        val current = _routeState.value.deviceLabel
        if (current.isNotBlank()) return current
        return resolveCurrentDeviceState().deviceLabel
    }

    fun currentModeLabel(): String = when (audioManager.mode) {
        AudioManager.MODE_IN_COMMUNICATION -> appContext.getString(R.string.audio_mode_communication)
        AudioManager.MODE_IN_CALL -> appContext.getString(R.string.audio_mode_call)
        AudioManager.MODE_RINGTONE -> appContext.getString(R.string.audio_mode_ringtone)
        else -> appContext.getString(R.string.audio_mode_normal)
    }

    private fun applyBestRoute() {
        if (!isActive) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            applyRouteApi31()
        } else {
            applyRouteLegacy()
        }
        publishState(resolveCurrentDeviceState())
    }

    private fun applyRouteApi31() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return
        val devices = audioManager.availableCommunicationDevices
        val externalDevice = pickBestExternalDevice(devices)
        val forceSpeaker = manualSpeakerOverride == true

        val target: AudioDeviceInfo? = when {
            externalDevice != null && !forceSpeaker -> externalDevice
            forceSpeaker || (externalDevice == null && preferredSpeakerphone) ->
                devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
            else ->
                devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE }
        }

        val current = audioManager.communicationDevice
        if (target != null) {
            if (current?.id != target.id) {
                val ok = runCatching { audioManager.setCommunicationDevice(target) }
                    .getOrDefault(false)
                if (!ok) {
                    Log.w(AUDIO_TAG, "setCommunicationDevice returned false for type=${target.type}")
                }
            }
        } else if (externalDevice == null && !preferredSpeakerphone) {
            runCatching { audioManager.clearCommunicationDevice() }
        }
    }

    @Suppress("DEPRECATION")
    private fun applyRouteLegacy() {
        val outputs = audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
        val hasBluetooth = outputs.any {
            it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO ||
                it.type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP
        }
        val hasWiredOrUsb = outputs.any {
            it.type == AudioDeviceInfo.TYPE_WIRED_HEADSET ||
                it.type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES ||
                it.type == AudioDeviceInfo.TYPE_USB_HEADSET ||
                it.type == AudioDeviceInfo.TYPE_USB_DEVICE
        }
        val forceSpeaker = manualSpeakerOverride == true

        when {
            !forceSpeaker && hasBluetooth -> {
                audioManager.isSpeakerphoneOn = false
                if (!audioManager.isBluetoothScoOn) {
                    runCatching {
                        audioManager.startBluetoothSco()
                        audioManager.isBluetoothScoOn = true
                    }
                }
            }

            !forceSpeaker && hasWiredOrUsb -> {
                if (audioManager.isBluetoothScoOn) {
                    runCatching {
                        audioManager.isBluetoothScoOn = false
                        audioManager.stopBluetoothSco()
                    }
                }
                audioManager.isSpeakerphoneOn = false
            }

            else -> {
                if (audioManager.isBluetoothScoOn) {
                    runCatching {
                        audioManager.isBluetoothScoOn = false
                        audioManager.stopBluetoothSco()
                    }
                }
                audioManager.isSpeakerphoneOn = forceSpeaker || preferredSpeakerphone
            }
        }
    }

    private fun resolveCurrentDeviceState(): AudioRouteState {
        if (!isActive) {
            return AudioRouteState(
                activeRoute = AudioRouteKind.SPEAKER,
                hasExternalHeadset = false,
                deviceLabel = appContext.getString(R.string.audio_device_idle),
            )
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val hasExternal = findBestExternalCommunicationDevice() != null
            val dev = audioManager.communicationDevice
            val (kind, label) = when (dev?.type) {
                AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
                AudioDeviceInfo.TYPE_BLE_HEADSET -> {
                    val name = dev.productName?.toString()?.trim().orEmpty()
                    val text = if (name.isNotBlank() && !name.equals(Build.MODEL, ignoreCase = true)) {
                        appContext.getString(R.string.audio_device_bluetooth_named, name)
                    } else {
                        appContext.getString(R.string.audio_device_bluetooth)
                    }
                    AudioRouteKind.BLUETOOTH to text
                }

                AudioDeviceInfo.TYPE_WIRED_HEADSET,
                AudioDeviceInfo.TYPE_WIRED_HEADPHONES ->
                    AudioRouteKind.WIRED to appContext.getString(R.string.audio_device_wired)

                AudioDeviceInfo.TYPE_USB_HEADSET,
                AudioDeviceInfo.TYPE_USB_DEVICE ->
                    AudioRouteKind.USB to appContext.getString(R.string.audio_device_usb)

                AudioDeviceInfo.TYPE_BUILTIN_SPEAKER ->
                    AudioRouteKind.SPEAKER to appContext.getString(R.string.audio_device_speaker)

                AudioDeviceInfo.TYPE_BUILTIN_EARPIECE ->
                    AudioRouteKind.EARPIECE to appContext.getString(R.string.audio_device_earpiece)

                null -> {
                    val fallbackKind = if (preferredSpeakerphone) AudioRouteKind.SPEAKER else AudioRouteKind.EARPIECE
                    fallbackKind to appContext.getString(R.string.audio_device_auto)
                }

                else -> AudioRouteKind.BLUETOOTH to dev.productName.toString()
            }
            return AudioRouteState(
                activeRoute = kind,
                hasExternalHeadset = hasExternal,
                deviceLabel = label,
            )
        }

        val outputs = audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
        val hasBluetooth = outputs.any {
            it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO ||
                it.type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP
        }
        val hasWired = outputs.any {
            it.type == AudioDeviceInfo.TYPE_WIRED_HEADSET ||
                it.type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES
        }
        val hasUsb = outputs.any {
            it.type == AudioDeviceInfo.TYPE_USB_HEADSET ||
                it.type == AudioDeviceInfo.TYPE_USB_DEVICE
        }
        @Suppress("DEPRECATION")
        val scoOn = audioManager.isBluetoothScoOn
        @Suppress("DEPRECATION")
        val speakerOn = audioManager.isSpeakerphoneOn
        val (kind, label) = when {
            scoOn && hasBluetooth ->
                AudioRouteKind.BLUETOOTH to appContext.getString(R.string.audio_device_bluetooth)
            !speakerOn && hasUsb ->
                AudioRouteKind.USB to appContext.getString(R.string.audio_device_usb)
            !speakerOn && hasWired ->
                AudioRouteKind.WIRED to appContext.getString(R.string.audio_device_wired)
            speakerOn ->
                AudioRouteKind.SPEAKER to appContext.getString(R.string.audio_device_speaker)
            else ->
                AudioRouteKind.EARPIECE to appContext.getString(R.string.audio_device_earpiece)
        }
        return AudioRouteState(
            activeRoute = kind,
            hasExternalHeadset = hasBluetooth || hasWired || hasUsb,
            deviceLabel = label,
        )
    }

    private fun findBestExternalCommunicationDevice(): AudioDeviceInfo? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return null
        return pickBestExternalDevice(audioManager.availableCommunicationDevices)
    }

    private fun pickBestExternalDevice(devices: List<AudioDeviceInfo>): AudioDeviceInfo? {
        // Prefer bidirectional headsets that carry both output and microphone.
        val priority = intArrayOf(
            AudioDeviceInfo.TYPE_BLE_HEADSET,
            AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
            AudioDeviceInfo.TYPE_USB_HEADSET,
            AudioDeviceInfo.TYPE_WIRED_HEADSET,
            AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
            AudioDeviceInfo.TYPE_USB_DEVICE,
        )
        for (type in priority) {
            devices.firstOrNull { it.type == type }?.let { return it }
        }
        return null
    }

    private fun isExternalHeadsetType(type: Int): Boolean = when (type) {
        AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
        AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
        AudioDeviceInfo.TYPE_WIRED_HEADSET,
        AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
        AudioDeviceInfo.TYPE_USB_HEADSET,
        AudioDeviceInfo.TYPE_USB_DEVICE -> true
        else -> {
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                type == AudioDeviceInfo.TYPE_BLE_HEADSET
        }
    }

    private fun registerDeviceListeners() {
        val cb = object : AudioDeviceCallback() {
            override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>) {
                if (addedDevices.any { isExternalHeadsetType(it.type) }) {
                    // Auto-switch audio and mic when headphones connect mid-call.
                    manualSpeakerOverride = null
                    applyBestRoute()
                    scheduleDelayedReapply(450L)
                }
            }

            override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>) {
                if (removedDevices.any { isExternalHeadsetType(it.type) }) {
                    if (!hasExternalHeadset()) {
                        manualSpeakerOverride = null
                    }
                    applyBestRoute()
                }
            }
        }
        deviceCallback = cb
        audioManager.registerAudioDeviceCallback(cb, mainHandler)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val listener = AudioManager.OnCommunicationDeviceChangedListener {
                publishState(resolveCurrentDeviceState())
            }
            commDeviceListener = listener
            runCatching {
                audioManager.addOnCommunicationDeviceChangedListener(
                    ContextCompat.getMainExecutor(appContext),
                    listener,
                )
            }
        } else {
            val receiver = object : BroadcastReceiver() {
                override fun onReceive(context: Context?, intent: Intent?) {
                    when (intent?.action) {
                        AudioManager.ACTION_HEADSET_PLUG,
                        BluetoothHeadset.ACTION_CONNECTION_STATE_CHANGED,
                        AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED -> {
                            if (intent.action == BluetoothHeadset.ACTION_CONNECTION_STATE_CHANGED) {
                                val state = intent.getIntExtra(
                                    BluetoothHeadset.EXTRA_STATE,
                                    BluetoothHeadset.STATE_DISCONNECTED,
                                )
                                if (state == BluetoothHeadset.STATE_CONNECTED) {
                                    manualSpeakerOverride = null
                                }
                            }
                            publishState(resolveCurrentDeviceState())
                            if (intent.action != AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED) {
                                applyBestRoute()
                            }
                        }
                    }
                }
            }
            legacyReceiver = receiver
            val filter = IntentFilter().apply {
                addAction(AudioManager.ACTION_HEADSET_PLUG)
                addAction(BluetoothHeadset.ACTION_CONNECTION_STATE_CHANGED)
                addAction(AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED)
            }
            ContextCompat.registerReceiver(
                appContext,
                receiver,
                filter,
                ContextCompat.RECEIVER_NOT_EXPORTED,
            )
        }
    }

    private fun unregisterDeviceListeners() {
        deviceCallback?.let { runCatching { audioManager.unregisterAudioDeviceCallback(it) } }
        deviceCallback = null

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val listener = commDeviceListener as? AudioManager.OnCommunicationDeviceChangedListener
            if (listener != null) {
                runCatching { audioManager.removeOnCommunicationDeviceChangedListener(listener) }
            }
        }
        commDeviceListener = null

        legacyReceiver?.let { runCatching { appContext.unregisterReceiver(it) } }
        legacyReceiver = null
    }

    private fun scheduleDelayedReapply(delayMs: Long) {
        cancelDelayedReapply()
        val runnable = Runnable {
            if (isActive && manualSpeakerOverride != true && hasExternalHeadset()) {
                applyBestRoute()
            } else if (isActive) {
                publishState(resolveCurrentDeviceState())
            }
        }
        pendingReapplyRunnable = runnable
        mainHandler.postDelayed(runnable, delayMs)
    }

    private fun cancelDelayedReapply() {
        pendingReapplyRunnable?.let { mainHandler.removeCallbacks(it) }
        pendingReapplyRunnable = null
    }

    private fun publishState(state: AudioRouteState) {
        _routeState.value = state
    }

    private fun requestVoiceFocus() {
        val attributes = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build()
        val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
            .setAudioAttributes(attributes)
            .setAcceptsDelayedFocusGain(false)
            .setOnAudioFocusChangeListener { /* Keep WebRTC session active; user controls mute */ }
            .build()
        audioFocusRequest = request
        runCatching { audioManager.requestAudioFocus(request) }
    }
}
