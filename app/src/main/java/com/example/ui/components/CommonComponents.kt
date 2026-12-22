package com.example.ui.components

import android.graphics.BitmapFactory
import android.util.Base64
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.spring
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.GraphicEq
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil.compose.AsyncImage
import coil.request.ImageRequest
import com.example.R
import com.example.ui.theme.AtmosphericGlow
import com.example.ui.theme.AvatarPalette
import com.example.ui.theme.ElectricViolet
import com.example.ui.theme.ElectricVioletDeep
import com.example.ui.theme.MidnightBg
import com.example.ui.theme.MintLive
import java.io.File

@Composable
fun VoiceRoomBackdrop(
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit,
) {
    Box(
        modifier = modifier
            .fillMaxSize()
            .background(
                Brush.verticalGradient(
                    colors = listOf(
                        AtmosphericGlow.copy(alpha = 0.65f),
                        MidnightBg,
                        MidnightBg,
                    )
                )
            )
    ) {
        content()
    }
}

@Composable
fun BrandLogoMark(
    size: Dp = 44.dp,
    modifier: Modifier = Modifier,
) {
    Box(
        modifier = modifier
            .size(size)
            .clip(RoundedCornerShape(size * 0.34f))
            .background(
                Brush.linearGradient(
                    colors = listOf(ElectricViolet, ElectricVioletDeep)
                )
            ),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = Icons.Rounded.GraphicEq,
            contentDescription = stringResource(R.string.cd_logo),
            tint = Color.White,
            modifier = Modifier.size(size * 0.56f),
        )
    }
}

@Composable
fun ParticipantAvatar(
    displayName: String,
    colorIndex: Int,
    avatarLocalPath: String? = null,
    avatarBase64: String? = null,
    size: Dp = 48.dp,
    isSpeaking: Boolean = false,
    modifier: Modifier = Modifier,
) {
    val ringWidth by animateDpAsState(
        targetValue = if (isSpeaking) 2.5.dp else 1.dp,
        animationSpec = spring(),
        label = "speaking_ring",
    )
    val borderColor = if (isSpeaking) MintLive else MaterialTheme.colorScheme.outline
    val bgColor = AvatarPalette[colorIndex.coerceIn(0, AvatarPalette.lastIndex)]
    val initial = displayName.trim().firstOrNull()?.uppercaseChar()?.toString() ?: "?"

    val decodedBitmap = remember(avatarBase64) {
        if (avatarBase64.isNullOrBlank()) null
        else runCatching {
            val pureBase64 = avatarBase64.substringAfter("base64,", avatarBase64)
            val bytes = Base64.decode(pureBase64, Base64.DEFAULT)
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
        }.getOrNull()
    }

    Box(
        modifier = modifier
            .size(size + 6.dp)
            .border(width = ringWidth, color = borderColor, shape = CircleShape)
            .padding(3.dp)
            .clip(CircleShape)
            .background(bgColor),
        contentAlignment = Alignment.Center,
    ) {
        when {
            avatarLocalPath != null && File(avatarLocalPath).exists() -> {
                AsyncImage(
                    model = ImageRequest.Builder(LocalContext.current)
                        .data(File(avatarLocalPath))
                        .crossfade(true)
                        .build(),
                    contentDescription = stringResource(R.string.cd_avatar),
                    contentScale = ContentScale.Crop,
                    modifier = Modifier.fillMaxSize(),
                )
            }
            decodedBitmap != null -> {
                Image(
                    bitmap = decodedBitmap,
                    contentDescription = stringResource(R.string.cd_avatar),
                    contentScale = ContentScale.Crop,
                    modifier = Modifier.fillMaxSize(),
                )
            }
            else -> {
                Text(
                    text = initial,
                    style = MaterialTheme.typography.titleMedium.copy(
                        fontSize = (size.value * 0.42f).sp,
                        fontWeight = FontWeight.Bold,
                    ),
                    color = Color.White,
                )
            }
        }
    }
}

@Composable
fun StatusPill(
    label: String,
    dotColor: Color,
    containerColor: Color = MaterialTheme.colorScheme.surfaceContainerHigh,
    contentColor: Color = MaterialTheme.colorScheme.onSurface,
    modifier: Modifier = Modifier,
) {
    Surface(
        shape = CircleShape,
        color = containerColor,
        border = BorderStroke(1.dp, dotColor.copy(alpha = 0.35f)),
        modifier = modifier,
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(7.dp)
                    .clip(CircleShape)
                    .background(dotColor)
            )
            Text(
                text = label,
                style = MaterialTheme.typography.labelMedium,
                color = contentColor,
            )
        }
    }
}
