package com.example.ui

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.ContextCompat
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.ChatBubbleOutline
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.Group
import androidx.compose.material.icons.rounded.MicOff
import androidx.compose.material.icons.rounded.Share
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.example.R
import com.example.data.DiagnosticsSnapshot
import com.example.data.MAX_ROOM_PARTICIPANTS
import com.example.ui.components.StatusPill
import com.example.ui.components.VoiceRoomBackdrop
import com.example.ui.theme.AmberContainer
import com.example.ui.theme.AmberWarn
import com.example.ui.theme.MidnightBg
import com.example.ui.theme.MintLive
import com.example.ui.theme.RoseDanger
import com.example.ui.theme.SlatePanel
import com.example.ui.theme.VioletContainer
import com.example.ui.theme.VioletSoft
import kotlinx.coroutines.launch

@Composable
fun RoomScreen(
    viewModel: RoomViewModel,
    currentUserId: String,
    onDiagnosticsSnapshotChanged: (DiagnosticsSnapshot) -> Unit,
    onOpenDiagnostics: () -> Unit,
    onLeaveCompleted: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val uiState by viewModel.uiState.collectAsStateWithLifecycle()
    val snackbarHostState = remember { SnackbarHostState() }

    var selectedTab by remember { mutableIntStateOf(0) }
    var showLeaveDialog by remember { mutableStateOf(false) }

    val micPermissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        viewModel.onMicPermissionResult(granted)
    }

    val callPermissionsLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestMultiplePermissions(),
    ) { results ->
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
            results[Manifest.permission.BLUETOOTH_CONNECT] == true
        ) {
            viewModel.onBluetoothPermissionResult()
        }
    }

    LaunchedEffect(uiState.roomCode) {
        val needed = buildList {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                ContextCompat.checkSelfPermission(
                    context,
                    Manifest.permission.POST_NOTIFICATIONS,
                ) != PackageManager.PERMISSION_GRANTED
            ) {
                add(Manifest.permission.POST_NOTIFICATIONS)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                ContextCompat.checkSelfPermission(
                    context,
                    Manifest.permission.BLUETOOTH_CONNECT,
                ) != PackageManager.PERMISSION_GRANTED
            ) {
                add(Manifest.permission.BLUETOOTH_CONNECT)
            }
        }
        if (needed.isNotEmpty()) {
            callPermissionsLauncher.launch(needed.toTypedArray())
        }
    }

    LaunchedEffect(uiState.shouldExitRoom) {
        if (uiState.shouldExitRoom) {
            onLeaveCompleted()
        }
    }

    LaunchedEffect(uiState.diagnostics) {
        onDiagnosticsSnapshotChanged(uiState.diagnostics)
    }

    val inviteCopiedFmt = stringResource(R.string.room_invite_copied, uiState.roomCode)
    val shareText = stringResource(R.string.room_share_text, uiState.roomCode)

    fun copyInviteCode() {
        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        cm.setPrimaryClip(ClipData.newPlainText("Код комнаты Voice Room", uiState.roomCode))
        scope.launch { snackbarHostState.showSnackbar(inviteCopiedFmt) }
    }

    fun shareInviteCode() {
        val intent = Intent(Intent.ACTION_SEND).apply {
            type = "text/plain"
            putExtra(Intent.EXTRA_TEXT, shareText)
        }
        context.startActivity(Intent.createChooser(intent, uiState.roomCode))
    }

    fun performLeave() {
        showLeaveDialog = false
        scope.launch {
            viewModel.leaveRoomCleanly()
            onLeaveCompleted()
        }
    }

    BackHandler {
        showLeaveDialog = true
    }

    val statusDotColor = when {
        !uiState.micPermissionGranted -> AmberWarn
        uiState.signalingStatus == "error" -> RoseDanger
        uiState.myMuted -> MaterialTheme.colorScheme.onSurfaceVariant
        uiState.signalingStatus == "connected" -> MintLive
        else -> AmberWarn
    }
    val statusLabel = when {
        !uiState.micPermissionGranted -> stringResource(R.string.room_status_mic_denied)
        uiState.signalingStatus == "error" -> stringResource(R.string.state_offline)
        uiState.signalingStatus != "connected" -> stringResource(R.string.room_status_connecting)
        uiState.myMuted -> stringResource(R.string.room_status_muted)
        else -> stringResource(R.string.room_status_connected)
    }

    VoiceRoomBackdrop {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .windowInsetsPadding(WindowInsets.safeDrawing)
                .imePadding(),
        ) {
            // Room Top Header
            Surface(
                shape = RoundedCornerShape(bottomStart = 22.dp, bottomEnd = 22.dp),
                color = SlatePanel.copy(alpha = 0.94f),
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Column(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = stringResource(R.string.room_eyebrow),
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.primary,
                            )
                            Surface(
                                shape = RoundedCornerShape(20.dp),
                                color = VioletContainer,
                            ) {
                                Text(
                                    text = stringResource(
                                        R.string.room_count_format,
                                        uiState.participants.size.coerceAtLeast(1),
                                        MAX_ROOM_PARTICIPANTS,
                                    ),
                                    style = MaterialTheme.typography.labelSmall,
                                    color = VioletSoft,
                                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                                )
                            }
                        }
                        Text(
                            text = stringResource(R.string.room_title_format, uiState.roomCode),
                            style = MaterialTheme.typography.titleLarge,
                            color = MaterialTheme.colorScheme.onSurface,
                        )
                        StatusPill(label = statusLabel, dotColor = statusDotColor)
                    }

                    Row(verticalAlignment = Alignment.CenterVertically) {
                        IconButton(
                            onClick = ::copyInviteCode,
                            modifier = Modifier.testTag("copy_invite_button"),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.ContentCopy,
                                contentDescription = stringResource(R.string.cd_copy_code),
                                tint = VioletSoft,
                            )
                        }
                        IconButton(
                            onClick = ::shareInviteCode,
                            modifier = Modifier.testTag("share_invite_button"),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Share,
                                contentDescription = stringResource(R.string.cd_share_code),
                                tint = VioletSoft,
                            )
                        }
                    }
                }
            }

            // Mic Permission Denied Banner
            AnimatedVisibility(visible = !uiState.micPermissionGranted) {
                Surface(
                    shape = MaterialTheme.shapes.medium,
                    color = AmberContainer,
                    border = BorderStroke(1.dp, AmberWarn.copy(alpha = 0.45f)),
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 8.dp),
                ) {
                    Column(
                        modifier = Modifier.padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.MicOff,
                                contentDescription = null,
                                tint = AmberWarn,
                                modifier = Modifier.size(18.dp),
                            )
                            Text(
                                text = stringResource(R.string.error_mic_denied_banner),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurface,
                                modifier = Modifier.weight(1f),
                            )
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            TextButton(
                                onClick = { micPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO) },
                            ) {
                                Text(stringResource(R.string.error_mic_grant_action), color = AmberWarn)
                            }
                            TextButton(
                                onClick = {
                                    val intent = Intent(
                                        Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                                        Uri.fromParts("package", context.packageName, null),
                                    )
                                    context.startActivity(intent)
                                },
                            ) {
                                Text(stringResource(R.string.error_mic_settings_action), color = VioletSoft)
                            }
                        }
                    }
                }
            }

            // Error notice
            AnimatedVisibility(visible = uiState.errorMessage != null) {
                Surface(
                    shape = MaterialTheme.shapes.medium,
                    color = MaterialTheme.colorScheme.errorContainer,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 6.dp),
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = uiState.errorMessage.orEmpty(),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onErrorContainer,
                            modifier = Modifier.weight(1f),
                        )
                        TextButton(onClick = viewModel::dismissError) {
                            Text(stringResource(R.string.common_ok), color = MaterialTheme.colorScheme.onErrorContainer)
                        }
                    }
                }
            }

            // Adaptive Main Body: Expanded split-pane vs Compact tabbed view
            BoxWithConstraints(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 10.dp),
            ) {
                val isWide = maxWidth >= 680.dp
                if (isWide) {
                    Row(
                        modifier = Modifier.fillMaxSize(),
                        horizontalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        Surface(
                            shape = MaterialTheme.shapes.large,
                            color = SlatePanel.copy(alpha = 0.92f),
                            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline),
                            modifier = Modifier
                                .weight(1.1f)
                                .fillMaxHeight(),
                        ) {
                            ParticipantsListContent(
                                uiState = uiState,
                                currentUserId = currentUserId,
                                onVolumeChange = viewModel::setParticipantVolume,
                            )
                        }
                        Surface(
                            shape = MaterialTheme.shapes.large,
                            color = SlatePanel.copy(alpha = 0.92f),
                            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline),
                            modifier = Modifier
                                .weight(0.9f)
                                .fillMaxHeight(),
                        ) {
                            ChatPane(
                                messages = uiState.messages,
                                myUserId = currentUserId,
                                chatInput = uiState.chatInput,
                                isSending = uiState.isSendingMessage,
                                onChatInputChange = viewModel::onChatInputChange,
                                onSend = viewModel::sendChatMessage,
                                modifier = Modifier.padding(14.dp),
                            )
                        }
                    }
                } else {
                    Column(
                        modifier = Modifier.fillMaxSize(),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        SingleChoiceSegmentedButtonRow(modifier = Modifier.fillMaxWidth()) {
                            SegmentedButton(
                                selected = selectedTab == 0,
                                onClick = { selectedTab = 0 },
                                shape = SegmentedButtonDefaults.itemShape(index = 0, count = 2),
                                icon = {
                                    Icon(
                                        imageVector = Icons.Rounded.Group,
                                        contentDescription = null,
                                        modifier = Modifier.size(18.dp),
                                    )
                                },
                                modifier = Modifier.testTag("tab_participants"),
                            ) {
                                Text(
                                    "${stringResource(R.string.room_tab_voice)} (${uiState.participants.size.coerceAtLeast(1)})",
                                    style = MaterialTheme.typography.labelLarge,
                                )
                            }
                            SegmentedButton(
                                selected = selectedTab == 1,
                                onClick = { selectedTab = 1 },
                                shape = SegmentedButtonDefaults.itemShape(index = 1, count = 2),
                                icon = {
                                    Icon(
                                        imageVector = Icons.Rounded.ChatBubbleOutline,
                                        contentDescription = null,
                                        modifier = Modifier.size(18.dp),
                                    )
                                },
                                modifier = Modifier.testTag("tab_chat"),
                            ) {
                                Text(
                                    stringResource(R.string.room_tab_chat),
                                    style = MaterialTheme.typography.labelLarge,
                                )
                            }
                        }

                        Surface(
                            shape = MaterialTheme.shapes.large,
                            color = SlatePanel.copy(alpha = 0.92f),
                            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline),
                            modifier = Modifier
                                .weight(1f)
                                .fillMaxWidth(),
                        ) {
                            if (selectedTab == 0) {
                                ParticipantsListContent(
                                    uiState = uiState,
                                    currentUserId = currentUserId,
                                    onVolumeChange = viewModel::setParticipantVolume,
                                )
                            } else {
                                ChatPane(
                                    messages = uiState.messages,
                                    myUserId = currentUserId,
                                    chatInput = uiState.chatInput,
                                    isSending = uiState.isSendingMessage,
                                    onChatInputChange = viewModel::onChatInputChange,
                                    onSend = viewModel::sendChatMessage,
                                    modifier = Modifier.padding(14.dp),
                                )
                            }
                        }
                    }
                }
            }

            SnackbarHost(hostState = snackbarHostState)

            // Floating Control Dock
            CallControlDock(
                myMuted = uiState.myMuted,
                micGranted = uiState.micPermissionGranted,
                audioRoute = uiState.audioRoute,
                isLeaving = uiState.isLeaving,
                onToggleMute = viewModel::toggleMute,
                onToggleSpeakerphone = viewModel::toggleSpeakerphone,
                onOpenDiagnostics = onOpenDiagnostics,
                onLeaveClick = { showLeaveDialog = true },
            )
        }
    }

    if (showLeaveDialog) {
        AlertDialog(
            onDismissRequest = { showLeaveDialog = false },
            containerColor = SlatePanel,
            title = { Text(stringResource(R.string.room_close_dialog_title)) },
            text = { Text(stringResource(R.string.room_close_dialog_body)) },
            confirmButton = {
                Button(
                    onClick = ::performLeave,
                    colors = ButtonDefaults.buttonColors(
                        containerColor = RoseDanger,
                        contentColor = MidnightBg,
                    ),
                    modifier = Modifier.testTag("confirm_leave_button"),
                ) {
                    Text(stringResource(R.string.room_close_confirm))
                }
            },
            dismissButton = {
                TextButton(onClick = { showLeaveDialog = false }) {
                    Text(stringResource(R.string.room_cancel))
                }
            },
        )
    }

    val closedReason = uiState.roomClosedReason
    if (closedReason != null && !uiState.isLeaving) {
        AlertDialog(
            onDismissRequest = ::performLeave,
            containerColor = SlatePanel,
            title = { Text(closedReason) },
            confirmButton = {
                Button(onClick = ::performLeave) {
                    Text(stringResource(R.string.room_leave))
                }
            },
        )
    }
}

@Composable
private fun ParticipantsListContent(
    uiState: RoomUiState,
    currentUserId: String,
    onVolumeChange: (String, Float) -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        LazyColumn(
            modifier = Modifier.weight(1f),
            contentPadding = PaddingValues(vertical = 2.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            items(items = uiState.participants, key = { it.userId }) { participant ->
                val diag = uiState.diagnostics.peers.firstOrNull { it.peerUid == participant.userId }
                ParticipantCard(
                    participant = participant,
                    isSelf = participant.userId == currentUserId,
                    isSpeaking = participant.userId in uiState.speakingUids,
                    volume = uiState.volumes[participant.userId] ?: 1f,
                    peerDiag = diag,
                    onVolumeChange = { vol -> onVolumeChange(participant.userId, vol) },
                )
            }
        }
        Spacer(modifier = Modifier.size(0.dp))
        Text(
            text = stringResource(R.string.room_mesh_hint),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}
