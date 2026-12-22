package com.example.ui

import android.net.Uri
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.example.data.ProfileStore
import com.example.data.RoomRepository
import com.example.data.UserProfile
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class HomeUiState(
    val nicknameInput: String = "",
    val roomCodeInput: String = "",
    val nicknameInitialized: Boolean = false,
    val isBusy: Boolean = false,
    val isSavingAvatar: Boolean = false,
    val errorMessage: String? = null,
    val infoMessage: String? = null,
)

class HomeViewModel(
    private val repository: RoomRepository,
    private val profileStore: ProfileStore,
    private val currentUserId: String,
    private val defaultDisplayName: String?,
) : ViewModel() {

    val profile: StateFlow<UserProfile> = profileStore.profile.stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(5000L),
        initialValue = UserProfile(),
    )

    private val _uiState = MutableStateFlow(HomeUiState())
    val uiState: StateFlow<HomeUiState> = _uiState.asStateFlow()

    private val _navigateToRoom = MutableSharedFlow<String>(extraBufferCapacity = 1)
    val navigateToRoom: SharedFlow<String> = _navigateToRoom.asSharedFlow()

    init {
        viewModelScope.launch {
            profileStore.ensureDefaultColorIndex(currentUserId)
            profile.collect { stored ->
                if (!_uiState.value.nicknameInitialized) {
                    val initial = stored.nickname.ifBlank {
                        defaultDisplayName?.trim()?.take(24).orEmpty()
                    }
                    if (stored.nickname.isBlank() && initial.isNotBlank()) {
                        profileStore.saveNickname(initial)
                    }
                    _uiState.update {
                        it.copy(
                            nicknameInput = initial,
                            nicknameInitialized = true,
                        )
                    }
                }
            }
        }
    }

    fun onNicknameChange(value: String) {
        val trimmed = value.take(24)
        _uiState.update { it.copy(nicknameInput = trimmed, errorMessage = null) }
    }

    fun saveNickname() {
        val clean = _uiState.value.nicknameInput.trim().replace(Regex("\\s+"), " ").take(24)
        if (clean.isNotEmpty()) {
            viewModelScope.launch {
                profileStore.saveNickname(clean)
            }
        }
    }

    fun onRoomCodeChange(value: String) {
        val filtered = value.uppercase().replace(Regex("[^A-Z0-9]"), "").take(16)
        _uiState.update { it.copy(roomCodeInput = filtered, errorMessage = null) }
    }

    fun onAvatarSelected(uri: Uri) {
        viewModelScope.launch {
            _uiState.update { it.copy(isSavingAvatar = true, errorMessage = null) }
            val result = profileStore.saveAvatarFromUri(uri)
            _uiState.update { state ->
                if (result.isSuccess) {
                    state.copy(isSavingAvatar = false, infoMessage = "Аватар сохранён")
                } else {
                    state.copy(
                        isSavingAvatar = false,
                        errorMessage = "Не удалось обработать изображение. Попробуйте другое фото.",
                    )
                }
            }
        }
    }

    fun removeAvatar() {
        viewModelScope.launch {
            profileStore.clearAvatar()
            _uiState.update { it.copy(infoMessage = "Аватар удалён") }
        }
    }

    fun clearMessages() {
        _uiState.update { it.copy(errorMessage = null, infoMessage = null) }
    }

    fun createRoom(micGranted: Boolean) {
        if (_uiState.value.isBusy) return
        val nickname = _uiState.value.nicknameInput.trim().replace(Regex("\\s+"), " ").take(24)
        if (nickname.isEmpty()) {
            _uiState.update { it.copy(errorMessage = "Введите никнейм (от 1 до 24 символов).") }
            return
        }
        viewModelScope.launch {
            _uiState.update { it.copy(isBusy = true, errorMessage = null) }
            profileStore.saveNickname(nickname)
            val currentProfile = profile.value.copy(nickname = nickname)
            val result = repository.createRoom(currentProfile, micGranted)
            result.onSuccess { roomCode ->
                _uiState.update { it.copy(isBusy = false) }
                _navigateToRoom.tryEmit(roomCode)
            }.onFailure { error ->
                _uiState.update {
                    it.copy(
                        isBusy = false,
                        errorMessage = error.message ?: "Не удалось создать комнату.",
                    )
                }
            }
        }
    }

    fun joinRoom(micGranted: Boolean) {
        if (_uiState.value.isBusy) return
        val nickname = _uiState.value.nicknameInput.trim().replace(Regex("\\s+"), " ").take(24)
        if (nickname.isEmpty()) {
            _uiState.update { it.copy(errorMessage = "Введите никнейм (от 1 до 24 символов).") }
            return
        }
        val code = repository.normalizeRoomCode(_uiState.value.roomCodeInput)
        if (!repository.isValidRoomCode(code)) {
            _uiState.update {
                it.copy(errorMessage = "Код комнаты должен содержать 4–16 латинских букв или цифр.")
            }
            return
        }
        viewModelScope.launch {
            _uiState.update { it.copy(isBusy = true, errorMessage = null) }
            profileStore.saveNickname(nickname)
            val currentProfile = profile.value.copy(nickname = nickname)
            val result = repository.joinRoom(code, currentProfile, micGranted)
            result.onSuccess { roomCode ->
                _uiState.update { it.copy(isBusy = false) }
                _navigateToRoom.tryEmit(roomCode)
            }.onFailure { error ->
                _uiState.update {
                    it.copy(
                        isBusy = false,
                        errorMessage = error.message ?: "Не удалось войти в комнату.",
                    )
                }
            }
        }
    }
}
