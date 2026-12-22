package com.example

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.credentials.CredentialManager
import androidx.lifecycle.ViewModelProvider.AndroidViewModelFactory.Companion.APPLICATION_KEY
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import androidx.navigation.toRoute
import com.example.data.DiagnosticsSnapshot
import com.example.data.ProfileStore
import com.example.data.RoomRepository
import com.example.data.authStateFlow
import com.example.data.signOutUser
import com.example.ui.AuthScreen
import com.example.ui.DiagnosticsScreen
import com.example.ui.HomeScreen
import com.example.ui.HomeViewModel
import com.example.ui.RoomScreen
import com.example.ui.RoomViewModel
import com.example.ui.theme.VoiceRoomTheme
import com.google.firebase.Firebase
import com.google.firebase.auth.auth
import com.google.firebase.firestore.FirebaseFirestore
import kotlinx.serialization.Serializable

@Serializable
data object HomeRoute

@Serializable
data class RoomRoute(val roomCode: String, val micGranted: Boolean)

@Serializable
data object DiagnosticsRoute

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            VoiceRoomTheme {
                AppContent()
            }
        }
    }
}

@Composable
private fun AppContent() {
    val auth = remember { Firebase.auth }
    val currentUser by auth.authStateFlow().collectAsStateWithLifecycle(initialValue = auth.currentUser)
    val user = currentUser

    if (user == null) {
        AuthScreen(onAuthSuccess = {})
    } else {
        key(user.uid) {
            AuthenticatedVoiceRoomApp(
                currentUserId = user.uid,
                defaultDisplayName = user.displayName,
            )
        }
    }
}

@Composable
private fun AuthenticatedVoiceRoomApp(
    currentUserId: String,
    defaultDisplayName: String?,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val credentialManager = remember(context) { CredentialManager.create(context) }
    val navController = rememberNavController()
    var latestDiagnostics by remember { mutableStateOf<DiagnosticsSnapshot?>(null) }

    NavHost(
        navController = navController,
        startDestination = HomeRoute,
    ) {
        composable<HomeRoute> {
            val homeViewModel: HomeViewModel = viewModel(
                key = "home_$currentUserId",
                factory = viewModelFactory {
                    initializer {
                        val app = checkNotNull(this[APPLICATION_KEY])
                        val db = FirebaseFirestore.getInstance(
                            app.getString(R.string.firestore_database_id)
                        )
                        HomeViewModel(
                            repository = RoomRepository(db, Firebase.auth),
                            profileStore = ProfileStore(app),
                            currentUserId = currentUserId,
                            defaultDisplayName = defaultDisplayName,
                        )
                    }
                },
            )
            HomeScreen(
                viewModel = homeViewModel,
                onRoomEntered = { roomCode, micGranted ->
                    navController.navigate(RoomRoute(roomCode, micGranted))
                },
                onOpenDiagnostics = {
                    navController.navigate(DiagnosticsRoute)
                },
                onSignOut = {
                    signOutUser(credentialManager, scope)
                },
            )
        }

        composable<RoomRoute> { entry ->
            val route = entry.toRoute<RoomRoute>()
            val roomViewModel: RoomViewModel = viewModel(
                key = "room_${currentUserId}_${route.roomCode}",
                factory = viewModelFactory {
                    initializer {
                        val app = checkNotNull(this[APPLICATION_KEY])
                        val db = FirebaseFirestore.getInstance(
                            app.getString(R.string.firestore_database_id)
                        )
                        RoomViewModel(
                            appContext = app,
                            repository = RoomRepository(db, Firebase.auth),
                            profileStore = ProfileStore(app),
                            currentUserId = currentUserId,
                            roomCode = route.roomCode,
                            initialMicGranted = route.micGranted,
                        )
                    }
                },
            )
            RoomScreen(
                viewModel = roomViewModel,
                currentUserId = currentUserId,
                onDiagnosticsSnapshotChanged = { latestDiagnostics = it },
                onOpenDiagnostics = { navController.navigate(DiagnosticsRoute) },
                onLeaveCompleted = {
                    latestDiagnostics = null
                    navController.popBackStack(HomeRoute, inclusive = false)
                },
            )
        }

        composable<DiagnosticsRoute> {
            DiagnosticsScreen(
                snapshot = latestDiagnostics,
                onBack = { navController.popBackStack() },
            )
        }
    }
}
