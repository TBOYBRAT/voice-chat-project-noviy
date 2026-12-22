package com.example.rtc

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Build

class AudioRouteController(context: Context) {

    private val audioManager =
        context.applicationContext.getSystemService(Context.AUDIO_SERVICE) as AudioManager

    private var previousMode: Int = AudioManager.MODE_NORMAL
    private var previousSpeakerphone: Boolean = false
    private var audioFocusRequest: AudioFocusRequest? = null
    private var isActive: Boolean = false

    fun activateVoiceMode(speakerphoneOn: Boolean) {
        if (!isActive) {
            previousMode = audioManager.mode
            @Suppress("DEPRECATION")
            previousSpeakerphone = audioManager.isSpeakerphoneOn
            requestVoiceFocus()
            isActive = true
        }
        audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
        setSpeakerphone(speakerphoneOn)
    }

    fun setSpeakerphone(enabled: Boolean) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val devices = audioManager.availableCommunicationDevices
            val targetType = if (enabled) {
                AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
            } else {
                devices.firstOrNull {
                    it.type == AudioDeviceInfo.TYPE_WIRED_HEADSET ||
                        it.type == AudioDeviceInfo.TYPE_USB_HEADSET ||
                        it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO ||
                        it.type == AudioDeviceInfo.TYPE_BLE_HEADSET
                }?.type ?: AudioDeviceInfo.TYPE_BUILTIN_EARPIECE
            }
            val target = devices.firstOrNull { it.type == targetType }
            if (target != null) {
                audioManager.setCommunicationDevice(target)
            } else if (!enabled) {
                audioManager.clearCommunicationDevice()
            }
        } else {
            @Suppress("DEPRECATION")
            audioManager.isSpeakerphoneOn = enabled
        }
    }

    fun release() {
        if (!isActive) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            runCatching { audioManager.clearCommunicationDevice() }
        } else {
            @Suppress("DEPRECATION")
            audioManager.isSpeakerphoneOn = previousSpeakerphone
        }
        audioManager.mode = previousMode
        audioFocusRequest?.let { runCatching { audioManager.abandonAudioFocusRequest(it) } }
        audioFocusRequest = null
        isActive = false
    }

    fun currentDeviceLabel(): String {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val dev = audioManager.communicationDevice
            return when (dev?.type) {
                AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> "Динамик телефона"
                AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> "Разговорный динамик"
                AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
                AudioDeviceInfo.TYPE_BLE_HEADSET -> "Bluetooth-гарнитура"
                AudioDeviceInfo.TYPE_WIRED_HEADSET,
                AudioDeviceInfo.TYPE_WIRED_HEADPHONES -> "Проводная гарнитура"
                AudioDeviceInfo.TYPE_USB_HEADSET,
                AudioDeviceInfo.TYPE_USB_DEVICE -> "USB-гарнитура"
                null -> if (isActive) "Автовыбор системы" else "Режим ожидания"
                else -> "Аудиоустройство (${dev.productName})"
            }
        }
        @Suppress("DEPRECATION")
        return if (audioManager.isSpeakerphoneOn) "Динамик телефона" else "Разговорный динамик"
    }

    fun currentModeLabel(): String = when (audioManager.mode) {
        AudioManager.MODE_IN_COMMUNICATION -> "Голосовая связь"
        AudioManager.MODE_IN_CALL -> "Телефонный звонок"
        AudioManager.MODE_RINGTONE -> "Рингтон"
        else -> "Обычный режим"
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
