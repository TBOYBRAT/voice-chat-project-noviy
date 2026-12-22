package com.example.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.BluetoothAudio
import androidx.compose.material.icons.rounded.CallEnd
import androidx.compose.material.icons.rounded.HeadsetMic
import androidx.compose.material.icons.rounded.Hearing
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.MicOff
import androidx.compose.material.icons.rounded.NetworkCheck
import androidx.compose.material.icons.rounded.VolumeUp
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.example.R
import com.example.data.PeerDiagnostics
import com.example.data.RoomParticipant
import com.example.rtc.AudioRouteKind
import com.example.ui.components.ParticipantAvatar
import com.example.ui.components.StatusPill
import com.example.ui.theme.AmberWarn
import com.example.ui.theme.CardInset
import com.example.ui.theme.ElectricViolet
import com.example.ui.theme.MidnightBg
import com.example.ui.theme.MintContainer
import com.example.ui.theme.MintLive
import com.example.ui.theme.RoseContainer
import com.example.ui.theme.RoseDanger
import com.example.ui.theme.SlatePanelHigh
import com.example.ui.theme.VioletContainer
import com.example.ui.theme.VioletSoft
import kotlin.math.roundToInt

@Composable
fun ParticipantCard(
    participant: RoomParticipant,
    isSelf: Boolean,
    isSpeaking: Boolean,
    volume: Float,
    peerDiag: PeerDiagnostics?,
    onVolumeChange: (Float) -> Unit,
    modifier: Modifier = Modifier,
) {
    val (statusText, statusColor) = when {
        !isSelf && (peerDiag?.iceState == "FAILED" || peerDiag?.connectionState == "FAILED") ->
            stringResource(R.string.room_peer_state_failed) to RoseDanger
        participant.audioState == "mic_denied" ->
            stringResource(R.string.room_peer_state_mic_denied) to AmberWarn
        participant.muted ->
            stringResource(R.string.room_peer_state_muted) to MaterialTheme.colorScheme.onSurfaceVariant
        !isSelf && peerDiag != null && peerDiag.iceState != "CONNECTED" && peerDiag.iceState != "COMPLETED" ->
            stringResource(R.string.room_peer_state_connecting) to AmberWarn
        else ->
            stringResource(R.string.room_peer_state_connected) to MintLive
    }

    Surface(
        shape = MaterialTheme.shapes.medium,
        color = CardInset,
        border = BorderStroke(
            width = if (isSpeaking) 1.5.dp else 1.dp,
            color = if (isSpeaking) MintLive.copy(alpha = 0.7f) else MaterialTheme.colorScheme.outline,
        ),
        modifier = modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                modifier = Modifier.fillMaxWidth(),
            ) {
                ParticipantAvatar(
                    displayName = participant.displayName,
                    colorIndex = participant.avatarColorIndex.toInt(),
                    avatarBase64 = participant.avatarBase64,
                    size = 44.dp,
                    isSpeaking = isSpeaking,
                )
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(3.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = participant.displayName + if (isSelf) stringResource(R.string.room_you_suffix) else "",
                            style = MaterialTheme.typography.titleSmall,
                            color = MaterialTheme.colorScheme.onSurface,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                        if (participant.host) {
                            Surface(
                                shape = RoundedCornerShape(6.dp),
                                color = VioletContainer,
                            ) {
                                Text(
                                    text = stringResource(R.string.room_host_badge),
                                    style = MaterialTheme.typography.labelSmall,
                                    color = VioletSoft,
                                    modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                                )
                            }
                        }
                    }
                    StatusPill(
                        label = statusText,
                        dotColor = statusColor,
                        containerColor = if (statusColor == MintLive) MintContainer.copy(alpha = 0.6f)
                        else SlatePanelHigh,
                    )
                }
                Icon(
                    imageVector = if (participant.muted || participant.audioState == "mic_denied") {
                        Icons.Rounded.MicOff
                    } else {
                        Icons.Rounded.Mic
                    },
                    contentDescription = null,
                    tint = if (participant.muted || participant.audioState == "mic_denied") {
                        RoseDanger
                    } else {
                        MintLive
                    },
                    modifier = Modifier.size(20.dp),
                )
            }

            if (!isSelf) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.VolumeUp,
                        contentDescription = stringResource(R.string.room_volume_label),
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(16.dp),
                    )
                    Slider(
                        value = volume,
                        onValueChange = onVolumeChange,
                        valueRange = 0f..1f,
                        colors = SliderDefaults.colors(
                            thumbColor = ElectricViolet,
                            activeTrackColor = ElectricViolet,
                            inactiveTrackColor = MaterialTheme.colorScheme.outlineVariant,
                        ),
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = 48.dp)
                            .testTag("volume_slider_${participant.userId}"),
                    )
                    Text(
                        text = stringResource(
                            R.string.room_volume_value_format,
                            (volume * 100f).roundToInt(),
                        ),
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }
    }
}

@Composable
fun CallControlDock(
    myMuted: Boolean,
    micGranted: Boolean,
    audioRoute: AudioRouteKind,
    isLeaving: Boolean,
    onToggleMute: () -> Unit,
    onToggleSpeakerphone: () -> Unit,
    onOpenDiagnostics: () -> Unit,
    onLeaveClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Surface(
        shape = RoundedCornerShape(28.dp),
        color = SlatePanelHigh.copy(alpha = 0.96f),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        tonalElevation = 8.dp,
        modifier = modifier
            .navigationBarsPadding()
            .padding(horizontal = 16.dp, vertical = 12.dp),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 10.dp),
            horizontalArrangement = Arrangement.SpaceEvenly,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                FilledIconButton(
                    onClick = onToggleMute,
                    enabled = micGranted && !isLeaving,
                    shape = CircleShape,
                    colors = IconButtonDefaults.filledIconButtonColors(
                        containerColor = if (myMuted || !micGranted) RoseContainer else MintContainer,
                        contentColor = if (myMuted || !micGranted) RoseDanger else MintLive,
                    ),
                    modifier = Modifier
                        .size(52.dp)
                        .testTag("mute_toggle_button"),
                ) {
                    Icon(
                        imageVector = if (myMuted || !micGranted) Icons.Rounded.MicOff else Icons.Rounded.Mic,
                        contentDescription = stringResource(R.string.cd_mute_toggle),
                    )
                }
                Text(
                    text = if (myMuted || !micGranted) stringResource(R.string.room_unmute)
                    else stringResource(R.string.room_mute),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }

            val (routeIcon, routeLabel, routeContainer, routeTint) = when (audioRoute) {
                AudioRouteKind.BLUETOOTH -> Quadruple(
                    Icons.Rounded.BluetoothAudio,
                    stringResource(R.string.room_audio_bluetooth),
                    MintContainer,
                    MintLive,
                )
                AudioRouteKind.WIRED,
                AudioRouteKind.USB -> Quadruple(
                    Icons.Rounded.HeadsetMic,
                    stringResource(R.string.room_audio_headset),
                    MintContainer,
                    MintLive,
                )
                AudioRouteKind.SPEAKER -> Quadruple(
                    Icons.Rounded.VolumeUp,
                    stringResource(R.string.room_speaker),
                    VioletContainer,
                    VioletSoft,
                )
                AudioRouteKind.EARPIECE -> Quadruple(
                    Icons.Rounded.Hearing,
                    stringResource(R.string.room_earpiece),
                    CardInset,
                    MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }

            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                FilledIconButton(
                    onClick = onToggleSpeakerphone,
                    enabled = !isLeaving,
                    shape = CircleShape,
                    colors = IconButtonDefaults.filledIconButtonColors(
                        containerColor = routeContainer,
                        contentColor = routeTint,
                    ),
                    modifier = Modifier
                        .size(52.dp)
                        .testTag("speaker_toggle_button"),
                ) {
                    Icon(
                        imageVector = routeIcon,
                        contentDescription = stringResource(R.string.cd_speaker_toggle),
                    )
                }
                Text(
                    text = routeLabel,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                FilledIconButton(
                    onClick = onOpenDiagnostics,
                    enabled = !isLeaving,
                    shape = CircleShape,
                    colors = IconButtonDefaults.filledIconButtonColors(
                        containerColor = CardInset,
                        contentColor = MaterialTheme.colorScheme.onSurface,
                    ),
                    modifier = Modifier
                        .size(52.dp)
                        .testTag("room_diagnostics_button"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.NetworkCheck,
                        contentDescription = stringResource(R.string.cd_diagnostics),
                    )
                }
                Text(
                    text = stringResource(R.string.home_diagnostics_button),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }

            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                FilledIconButton(
                    onClick = onLeaveClick,
                    enabled = !isLeaving,
                    shape = CircleShape,
                    colors = IconButtonDefaults.filledIconButtonColors(
                        containerColor = RoseDanger,
                        contentColor = MidnightBg,
                    ),
                    modifier = Modifier
                        .size(52.dp)
                        .testTag("leave_room_button"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.CallEnd,
                        contentDescription = stringResource(R.string.cd_leave_room),
                    )
                }
                Text(
                    text = stringResource(R.string.room_leave),
                    style = MaterialTheme.typography.bodySmall,
                    color = RoseDanger,
                )
            }
        }
    }
}

private data class Quadruple<A, B, C, D>(
    val first: A,
    val second: B,
    val third: C,
    val fourth: D,
)
