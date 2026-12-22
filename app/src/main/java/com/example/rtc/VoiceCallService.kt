package com.example.rtc

import android.Manifest
import android.app.ForegroundServiceStartNotAllowedException
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.Person
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.example.MainActivity
import com.example.R
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow

private const val CALL_SERVICE_TAG = "VoiceCallService"
private const val NOTIFICATION_CHANNEL_ID = "voice_room_active_call"
private const val NOTIFICATION_ID = 4107
private const val WAKE_LOCK_TIMEOUT_MS = 12L * 60L * 60L * 1000L

sealed interface CallServiceCommand {
    data object ToggleMute : CallServiceCommand
    data object HangUp : CallServiceCommand
}

object CallSessionBridge {
    private val _commands = MutableSharedFlow<CallServiceCommand>(extraBufferCapacity = 8)
    val commands: SharedFlow<CallServiceCommand> = _commands.asSharedFlow()

    fun emit(command: CallServiceCommand) {
        _commands.tryEmit(command)
    }
}

class VoiceCallService : Service() {

    private var wakeLock: PowerManager.WakeLock? = null
    private var callStartTimeMs: Long = 0L
    private var currentRoomCode: String = ""
    private var currentDeviceLabel: String = ""
    private var currentMuted: Boolean = false
    private var isInForeground: Boolean = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        ensureNotificationChannel()
        acquireWakeLock()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_TOGGLE_MUTE -> {
                CallSessionBridge.emit(CallServiceCommand.ToggleMute)
                return START_NOT_STICKY
            }

            ACTION_HANG_UP -> {
                CallSessionBridge.emit(CallServiceCommand.HangUp)
                stopCallService()
                return START_NOT_STICKY
            }

            ACTION_STOP -> {
                stopCallService()
                return START_NOT_STICKY
            }

            ACTION_START_OR_UPDATE, null -> {
                val roomCode = intent?.getStringExtra(EXTRA_ROOM_CODE).orEmpty()
                val deviceLabel = intent?.getStringExtra(EXTRA_DEVICE_LABEL).orEmpty()
                val muted = intent?.getBooleanExtra(EXTRA_MUTED, false) ?: false

                if (roomCode.isNotBlank() && roomCode != currentRoomCode) {
                    callStartTimeMs = System.currentTimeMillis()
                } else if (callStartTimeMs == 0L) {
                    callStartTimeMs = System.currentTimeMillis()
                }
                if (roomCode.isNotBlank()) currentRoomCode = roomCode
                if (deviceLabel.isNotBlank()) currentDeviceLabel = deviceLabel
                currentMuted = muted

                val notification = buildCallNotification()
                if (!promoteOrUpdateNotification(notification)) {
                    stopCallService()
                }
            }
        }
        return START_NOT_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        CallSessionBridge.emit(CallServiceCommand.HangUp)
        stopCallService()
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        releaseWakeLock()
        isInForeground = false
        super.onDestroy()
    }

    private fun promoteOrUpdateNotification(notification: Notification): Boolean {
        if (!hasRecordAudioPermission(this)) {
            Log.w(CALL_SERVICE_TAG, "Cannot run microphone FGS without RECORD_AUDIO")
            return false
        }
        if (isInForeground) {
            val nm = getSystemService(NotificationManager::class.java)
            nm?.notify(NOTIFICATION_ID, notification)
            return true
        }
        return try {
            val serviceType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            } else {
                0
            }
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, serviceType)
            isInForeground = true
            true
        } catch (e: SecurityException) {
            Log.w(CALL_SERVICE_TAG, "FGS microphone start blocked by SecurityException", e)
            false
        } catch (e: RuntimeException) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && e is ForegroundServiceStartNotAllowedException) {
                Log.w(CALL_SERVICE_TAG, "FGS start not allowed from background", e)
                false
            } else {
                throw e
            }
        }
    }

    private fun stopCallService() {
        releaseWakeLock()
        if (isInForeground) {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
            isInForeground = false
        }
        stopSelf()
    }

    private fun ensureNotificationChannel() {
        val nm = getSystemService(NotificationManager::class.java) ?: return
        val existing = nm.getNotificationChannel(NOTIFICATION_CHANNEL_ID)
        if (existing != null) return

        // DEFAULT importance with null sound keeps the Samsung ongoing call pill/chip
        // visible in the status bar while staying completely silent.
        val channel = NotificationChannel(
            NOTIFICATION_CHANNEL_ID,
            getString(R.string.call_channel_name),
            NotificationManager.IMPORTANCE_DEFAULT,
        ).apply {
            description = getString(R.string.call_channel_description)
            setSound(null, null)
            enableVibration(false)
            setShowBadge(false)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        }
        nm.createNotificationChannel(channel)
    }

    private fun buildCallNotification(): Notification {
        val title = getString(
            R.string.call_notification_title,
            currentRoomCode.ifBlank { "Voice Room" },
        )
        val deviceText = currentDeviceLabel.ifBlank { getString(R.string.audio_device_auto) }
        val statusText = if (currentMuted) {
            getString(R.string.call_notification_mic_off, deviceText)
        } else {
            getString(R.string.call_notification_mic_on, deviceText)
        }

        val openAppIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val contentPendingIntent = PendingIntent.getActivity(
            this,
            REQ_OPEN_APP,
            openAppIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val hangUpIntent = Intent(this, VoiceCallService::class.java).apply {
            action = ACTION_HANG_UP
        }
        val hangUpPendingIntent = PendingIntent.getService(
            this,
            REQ_HANG_UP,
            hangUpIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val muteIntent = Intent(this, VoiceCallService::class.java).apply {
            action = ACTION_TOGGLE_MUTE
        }
        val mutePendingIntent = PendingIntent.getService(
            this,
            REQ_TOGGLE_MUTE,
            muteIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val callerPerson = Person.Builder()
            .setName(title)
            .setImportant(true)
            .build()

        val muteActionTitle = if (currentMuted) {
            getString(R.string.call_notification_action_unmute)
        } else {
            getString(R.string.call_notification_action_mute)
        }

        return NotificationCompat.Builder(this, NOTIFICATION_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_call_notification)
            .setContentTitle(title)
            .setContentText(statusText)
            .setContentIntent(contentPendingIntent)
            .setOngoing(true)
            .setAutoCancel(false)
            .setSilent(true)
            .setOnlyAlertOnce(true)
            .setUsesChronometer(true)
            .setWhen(callStartTimeMs)
            .setShowWhen(true)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setColor(0xFF1F9D68.toInt())
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setStyle(
                NotificationCompat.CallStyle.forOngoingCall(
                    callerPerson,
                    hangUpPendingIntent,
                )
            )
            .addAction(
                NotificationCompat.Action.Builder(
                    R.drawable.ic_call_notification,
                    muteActionTitle,
                    mutePendingIntent,
                ).build()
            )
            .build()
    }

    private fun acquireWakeLock() {
        if (wakeLock?.isHeld == true) return
        val pm = getSystemService(PowerManager::class.java) ?: return
        wakeLock = pm.newWakeLock(
            PowerManager.PARTIAL_WAKE_LOCK,
            "VoiceRoom:ActiveCallWakeLock",
        ).apply {
            setReferenceCounted(false)
            runCatching { acquire(WAKE_LOCK_TIMEOUT_MS) }
        }
    }

    private fun releaseWakeLock() {
        wakeLock?.let { lock ->
            if (lock.isHeld) {
                runCatching { lock.release() }
            }
        }
        wakeLock = null
    }

    companion object {
        const val ACTION_START_OR_UPDATE = "com.example.rtc.action.START_OR_UPDATE_CALL"
        const val ACTION_TOGGLE_MUTE = "com.example.rtc.action.TOGGLE_MUTE"
        const val ACTION_HANG_UP = "com.example.rtc.action.HANG_UP"
        const val ACTION_STOP = "com.example.rtc.action.STOP_CALL"

        private const val EXTRA_ROOM_CODE = "room_code"
        private const val EXTRA_DEVICE_LABEL = "device_label"
        private const val EXTRA_MUTED = "muted"

        private const val REQ_OPEN_APP = 1001
        private const val REQ_HANG_UP = 1002
        private const val REQ_TOGGLE_MUTE = 1003

        fun hasRecordAudioPermission(context: Context): Boolean =
            ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.RECORD_AUDIO,
            ) == PackageManager.PERMISSION_GRANTED

        fun startOrUpdate(
            context: Context,
            roomCode: String,
            deviceLabel: String,
            muted: Boolean,
        ) {
            if (!hasRecordAudioPermission(context)) return
            val appCtx = context.applicationContext
            val intent = Intent(appCtx, VoiceCallService::class.java).apply {
                action = ACTION_START_OR_UPDATE
                putExtra(EXTRA_ROOM_CODE, roomCode)
                putExtra(EXTRA_DEVICE_LABEL, deviceLabel)
                putExtra(EXTRA_MUTED, muted)
            }
            try {
                ContextCompat.startForegroundService(appCtx, intent)
            } catch (e: RuntimeException) {
                Log.w(CALL_SERVICE_TAG, "Unable to start VoiceCallService", e)
            }
        }

        fun stop(context: Context) {
            val appCtx = context.applicationContext
            val intent = Intent(appCtx, VoiceCallService::class.java).apply {
                action = ACTION_STOP
            }
            runCatching { appCtx.stopService(intent) }
        }
    }
}
