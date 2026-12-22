package com.example.ui.theme

import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.unit.dp

private val VoiceRoomDarkColorScheme = darkColorScheme(
    primary = ElectricViolet,
    onPrimary = MidnightBg,
    primaryContainer = VioletContainer,
    onPrimaryContainer = VioletSoft,
    secondary = MintLive,
    onSecondary = MidnightBg,
    secondaryContainer = MintContainer,
    onSecondaryContainer = MintLive,
    tertiary = AmberWarn,
    onTertiary = MidnightBg,
    tertiaryContainer = AmberContainer,
    onTertiaryContainer = AmberWarn,
    background = MidnightBg,
    onBackground = TextPrimary,
    surface = SlatePanel,
    onSurface = TextPrimary,
    surfaceVariant = SlatePanelHigh,
    onSurfaceVariant = TextMuted,
    surfaceContainerLowest = CardInset,
    surfaceContainerLow = MidnightBg,
    surfaceContainer = SlatePanel,
    surfaceContainerHigh = SlatePanelHigh,
    outline = LineBorder,
    outlineVariant = LineBorderBright,
    error = RoseDanger,
    onError = MidnightBg,
    errorContainer = RoseContainer,
    onErrorContainer = RoseDanger,
)

private val VoiceRoomShapes = Shapes(
    small = RoundedCornerShape(10.dp),
    medium = RoundedCornerShape(14.dp),
    large = RoundedCornerShape(20.dp),
    extraLarge = RoundedCornerShape(26.dp),
)

@Composable
fun VoiceRoomTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = VoiceRoomDarkColorScheme,
        typography = VoiceRoomTypography,
        shapes = VoiceRoomShapes,
        content = content,
    )
}
