package com.example.ui

import android.Manifest
import android.content.pm.PackageManager
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Hub
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.Router
import androidx.compose.material.icons.rounded.SpeakerPhone
import androidx.compose.material.icons.rounded.Warning
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import com.example.BuildConfig
import com.example.R
import com.example.data.DiagnosticsSnapshot
import com.example.ui.components.StatusPill
import com.example.ui.components.VoiceRoomBackdrop
import com.example.ui.theme.AmberWarn
import com.example.ui.theme.CardInset
import com.example.ui.theme.MintLive
import com.example.ui.theme.RoseDanger
import com.example.ui.theme.SlatePanel

@Composable
fun DiagnosticsScreen(
    snapshot: DiagnosticsSnapshot?,
    onBack: () -> Unit,
) {
    val context = LocalContext.current
    BackHandler(onBack = onBack)

    val micGranted = snapshot?.micPermissionGranted
        ?: (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED)

    val turnConfigured = snapshot?.turnConfigured
        ?: (BuildConfig.TURN_URL.isNotBlank() &&
            BuildConfig.TURN_USERNAME.isNotBlank() &&
            BuildConfig.TURN_CREDENTIAL.isNotBlank())

    val signalingLabel = when (snapshot?.signalingStatus) {
        "connected" -> stringResource(R.string.state_ok)
        "connecting" -> stringResource(R.string.room_status_connecting)
        "error" -> stringResource(R.string.state_offline)
        else -> stringResource(R.string.state_idle)
    }
    val signalingColor = when (snapshot?.signalingStatus) {
        "connected" -> MintLive
        "error" -> RoseDanger
        "connecting" -> AmberWarn
        else -> MaterialTheme.colorScheme.onSurfaceVariant
    }

    VoiceRoomBackdrop {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .windowInsetsPadding(WindowInsets.safeDrawing),
            contentAlignment = Alignment.TopCenter,
        ) {
            Column(
                modifier = Modifier
                    .widthIn(max = 620.dp)
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 16.dp, vertical = 12.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    IconButton(
                        onClick = onBack,
                        modifier = Modifier.testTag("diagnostics_back_button"),
                    ) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Rounded.ArrowBack,
                            contentDescription = stringResource(R.string.cd_back),
                            tint = MaterialTheme.colorScheme.onBackground,
                        )
                    }
                    Column {
                        Text(
                            text = stringResource(R.string.diag_title),
                            style = MaterialTheme.typography.headlineSmall,
                            color = MaterialTheme.colorScheme.onBackground,
                        )
                        Text(
                            text = stringResource(R.string.diag_subtitle),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }

                DiagnosticItemCard(
                    icon = Icons.Rounded.Mic,
                    title = stringResource(R.string.diag_mic_permission),
                    value = if (micGranted) stringResource(R.string.state_granted)
                    else stringResource(R.string.state_denied),
                    accent = if (micGranted) MintLive else RoseDanger,
                )

                DiagnosticItemCard(
                    icon = Icons.Rounded.SpeakerPhone,
                    title = stringResource(R.string.diag_audio_device),
                    value = "${snapshot?.audioDeviceLabel ?: "Режим ожидания"} · ${snapshot?.audioModeLabel ?: "Обычный режим"}",
                    accent = MintLive,
                )

                DiagnosticItemCard(
                    icon = Icons.Rounded.Hub,
                    title = stringResource(R.string.diag_signaling),
                    value = buildString {
                        append(signalingLabel)
                        snapshot?.activeRoomCode?.let { append(" · Комната $it") }
                    },
                    accent = signalingColor,
                )

                DiagnosticItemCard(
                    icon = Icons.Rounded.Router,
                    title = stringResource(R.string.diag_ice_servers),
                    value = if (turnConfigured) stringResource(R.string.diag_turn_configured)
                    else stringResource(R.string.diag_turn_missing),
                    accent = if (turnConfigured) MintLive else AmberWarn,
                )

                DiagnosticItemCard(
                    icon = Icons.Rounded.Info,
                    title = stringResource(R.string.diag_topology),
                    value = stringResource(R.string.diag_topology_value),
                    accent = MaterialTheme.colorScheme.primary,
                )

                // Per-peer ICE states
                Surface(
                    shape = MaterialTheme.shapes.large,
                    color = SlatePanel.copy(alpha = 0.94f),
                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier.padding(18.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text(
                            text = stringResource(R.string.diag_ice_state),
                            style = MaterialTheme.typography.titleMedium,
                            color = MaterialTheme.colorScheme.onSurface,
                        )
                        val peers = snapshot?.peers.orEmpty()
                        if (peers.isEmpty()) {
                            Text(
                                text = stringResource(R.string.diag_no_peers),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        } else {
                            peers.forEach { peer ->
                                val iceColor = when (peer.iceState) {
                                    "CONNECTED", "COMPLETED" -> MintLive
                                    "FAILED", "CLOSED", "DISCONNECTED" -> RoseDanger
                                    else -> AmberWarn
                                }
                                Surface(
                                    shape = MaterialTheme.shapes.medium,
                                    color = CardInset,
                                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline),
                                    modifier = Modifier.fillMaxWidth(),
                                ) {
                                    Column(
                                        modifier = Modifier.padding(12.dp),
                                        verticalArrangement = Arrangement.spacedBy(4.dp),
                                    ) {
                                        Row(
                                            modifier = Modifier.fillMaxWidth(),
                                            horizontalArrangement = Arrangement.SpaceBetween,
                                            verticalAlignment = Alignment.CenterVertically,
                                        ) {
                                            Text(
                                                text = stringResource(R.string.diag_peer_label, peer.peerUid.take(8)),
                                                style = MaterialTheme.typography.labelSmall,
                                                color = MaterialTheme.colorScheme.onSurface,
                                            )
                                            StatusPill(label = localizeRtcState(peer.iceState), dotColor = iceColor)
                                        }
                                        Text(
                                            text = stringResource(
                                                R.string.diag_peer_details_format,
                                                localizeRtcState(peer.connectionState),
                                                localizeRtcState(peer.signalingState),
                                                stringResource(
                                                    if (peer.hasRemoteAudioTrack) R.string.diag_audio_yes
                                                    else R.string.diag_audio_no
                                                ),
                                            ),
                                            style = MaterialTheme.typography.bodySmall,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }

                // Troubleshooting guide
                Surface(
                    shape = MaterialTheme.shapes.large,
                    color = SlatePanel.copy(alpha = 0.94f),
                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier.padding(18.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Icon(
                                imageVector = if (turnConfigured) Icons.Rounded.CheckCircle else Icons.Rounded.Warning,
                                contentDescription = null,
                                tint = if (turnConfigured) MintLive else AmberWarn,
                                modifier = Modifier.size(20.dp),
                            )
                            Text(
                                text = stringResource(R.string.diag_troubleshooting_title),
                                style = MaterialTheme.typography.titleMedium,
                                color = MaterialTheme.colorScheme.onSurface,
                            )
                        }
                        Text(
                            text = stringResource(R.string.diag_troubleshooting_body),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun DiagnosticItemCard(
    icon: ImageVector,
    title: String,
    value: String,
    accent: Color,
) {
    Surface(
        shape = MaterialTheme.shapes.medium,
        color = SlatePanel.copy(alpha = 0.94f),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            modifier = Modifier.padding(16.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = accent,
                modifier = Modifier.size(24.dp),
            )
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = title,
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Text(
                    text = value,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurface,
                )
            }
        }
    }
}

private fun localizeRtcState(raw: String): String = when (raw.uppercase()) {
    "NEW" -> "Ожидание"
    "CHECKING", "CONNECTING" -> "Подключение…"
    "CONNECTED" -> "Подключено"
    "COMPLETED" -> "Готово"
    "DISCONNECTED" -> "Разъединено"
    "FAILED" -> "Ошибка связи"
    "CLOSED" -> "Закрыто"
    "STABLE" -> "Стабильно"
    "HAVE_LOCAL_OFFER" -> "Отправлен запрос"
    "HAVE_REMOTE_OFFER" -> "Получен запрос"
    "HAVE_LOCAL_PRANSWER", "HAVE_REMOTE_PRANSWER" -> "Предв. ответ"
    else -> raw
}
