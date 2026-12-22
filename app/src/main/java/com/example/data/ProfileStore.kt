package com.example.data

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.util.Base64
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import kotlin.math.min

private val Context.profileDataStore: DataStore<Preferences> by preferencesDataStore(
    name = "voice_room_profile"
)

class ProfileStore(private val context: Context) {

    private val keyNickname = stringPreferencesKey("nickname")
    private val keyAvatarPath = stringPreferencesKey("avatar_local_path")
    private val keyAvatarBase64 = stringPreferencesKey("avatar_base64")
    private val keyAvatarColorIndex = intPreferencesKey("avatar_color_index")
    private val keySpeakerphone = booleanPreferencesKey("speakerphone_default")

    val profile: Flow<UserProfile> = context.profileDataStore.data.map { prefs ->
        val localPath = prefs[keyAvatarPath]?.takeIf { it.isNotBlank() && File(it).exists() }
        UserProfile(
            nickname = prefs[keyNickname].orEmpty(),
            avatarLocalPath = localPath,
            avatarBase64 = if (localPath != null) prefs[keyAvatarBase64] else null,
            avatarColorIndex = (prefs[keyAvatarColorIndex] ?: 0).coerceIn(0, 7),
            speakerphoneDefault = prefs[keySpeakerphone] ?: true,
        )
    }

    suspend fun saveNickname(nickname: String) {
        val cleaned = nickname.trim().replace(Regex("\\s+"), " ").take(24)
        context.profileDataStore.edit { prefs ->
            prefs[keyNickname] = cleaned
            if (!prefs.contains(keyAvatarColorIndex)) {
                prefs[keyAvatarColorIndex] = (cleaned.hashCode() and 0x7FFFFFFF) % 8
            }
        }
    }

    suspend fun saveSpeakerphoneDefault(enabled: Boolean) {
        context.profileDataStore.edit { prefs ->
            prefs[keySpeakerphone] = enabled
        }
    }

    suspend fun saveAvatarFromUri(uri: Uri): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            val rawBytes = context.contentResolver.openInputStream(uri)?.use { it.readBytes() }
                ?: error("Не удалось открыть выбранное изображение.")
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size, bounds)
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
                error("Файл не является корректным изображением.")
            }
            val sampleSize = computeInSampleSize(bounds.outWidth, bounds.outHeight, 256, 256)
            val decoded = BitmapFactory.decodeByteArray(
                rawBytes,
                0,
                rawBytes.size,
                BitmapFactory.Options().apply { inSampleSize = sampleSize }
            ) ?: error("Не удалось декодировать изображение.")

            val side = min(decoded.width, decoded.height)
            val offsetX = (decoded.width - side) / 2
            val offsetY = (decoded.height - side) / 2
            val cropped = Bitmap.createBitmap(decoded, offsetX, offsetY, side, side)
            val scaled = Bitmap.createScaledBitmap(cropped, 128, 128, true)

            val output = ByteArrayOutputStream()
            var quality = 78
            scaled.compress(Bitmap.CompressFormat.JPEG, quality, output)
            while (output.size() > 60_000 && quality > 40) {
                output.reset()
                quality -= 10
                scaled.compress(Bitmap.CompressFormat.JPEG, quality, output)
            }
            val jpegBytes = output.toByteArray()
            val avatarFile = File(context.filesDir, "profile_avatar.jpg")
            FileOutputStream(avatarFile).use { it.write(jpegBytes) }

            val dataUri = "data:image/jpeg;base64," +
                Base64.encodeToString(jpegBytes, Base64.NO_WRAP)

            if (scaled != cropped) scaled.recycle()
            if (cropped != decoded) cropped.recycle()
            decoded.recycle()

            context.profileDataStore.edit { prefs ->
                prefs[keyAvatarPath] = avatarFile.absolutePath
                prefs[keyAvatarBase64] = dataUri
            }
            Unit
        }
    }

    suspend fun clearAvatar() {
        withContext(Dispatchers.IO) {
            File(context.filesDir, "profile_avatar.jpg").delete()
        }
        context.profileDataStore.edit { prefs ->
            prefs.remove(keyAvatarPath)
            prefs.remove(keyAvatarBase64)
        }
    }

    suspend fun ensureDefaultColorIndex(seed: String) {
        context.profileDataStore.edit { prefs ->
            if (!prefs.contains(keyAvatarColorIndex)) {
                prefs[keyAvatarColorIndex] = (seed.hashCode() and 0x7FFFFFFF) % 8
            }
        }
    }

    private fun computeInSampleSize(width: Int, height: Int, reqW: Int, reqH: Int): Int {
        var inSampleSize = 1
        if (height > reqH || width > reqW) {
            val halfH = height / 2
            val halfW = width / 2
            while ((halfH / inSampleSize) >= reqH && (halfW / inSampleSize) >= reqW) {
                inSampleSize *= 2
            }
        }
        return inSampleSize
    }
}
