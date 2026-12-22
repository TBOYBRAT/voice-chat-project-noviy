# Google AI Studio Build prompt: native Android voice rooms

Create a **native Android application**, not a website, using Kotlin and Jetpack Compose. Target modern Android phones and use a single-activity, single-module Gradle project compatible with Google AI Studio's Android Build mode.

## Product
A private group voice-room app. A user can create a room or join one using a short room code. Maximum 10 participants in one room.

## Required features
- First-launch profile: editable nickname and avatar selection from the device gallery. Keep profile locally between launches.
- Create room and generate a short, shareable room code.
- Join an existing room by entering its code. Show clear errors for invalid, expired, or full rooms.
- Live participant list with nickname and avatar.
- Voice chat with live microphone audio, mute/unmute, and clear connection/microphone states.
- Per-participant playback volume slider, implemented locally on the receiving device. Changing one participant's volume must not affect other participants.
- Text chat inside the room, with timestamps and live updates.
- Copy/share room invitation code.
- Leave room and cleanly release microphone, audio tracks, peer connections, and listeners.
- A diagnostics screen showing microphone permission, audio device state, signaling connection, ICE connection state, and a concise troubleshooting explanation.

## Technical requirements
- Use native Android Kotlin + Jetpack Compose. Do not generate React, HTML, JavaScript, a WebView wrapper, or a website.
- Use WebRTC for real-time audio. Use a mesh topology only if it is stable for the 10-person limit; otherwise explain and implement a suitable SFU architecture. Do not pretend a signaling channel itself transports audio.
- Use Firebase Cloud Firestore for room metadata, participant presence, text messages, and WebRTC offer/answer/ICE signaling, with real-time listeners and strict Firestore Security Rules. Use Firebase integration supported by Google AI Studio. Do not put service-account keys, API keys, TURN credentials, or other secrets in source code.
- Use STUN for initial connectivity and make TURN configuration injectable through secure configuration. Explain that reliable connectivity across restrictive NATs/VPNs requires a properly configured TURN service. Do not claim universal connectivity without TURN.
- Enforce the 10-participant room limit atomically on the backend, not only in the UI. Handle stale participants and disconnect cleanup.
- Request RECORD_AUDIO at runtime and handle denied permission gracefully. Configure Android audio mode for two-way voice, echo cancellation, and noise suppression where supported. Restore audio routing when leaving a room.
- Avoid exposing private room data to unauthorised users. Add validation, rate limits where possible, and safe cleanup/expiry for rooms and signaling documents.
- Add meaningful loading, empty, offline, permission-denied, and error states. Do not use fake participants or simulated audio in the finished implementation.

## Build and verification
1. Generate the complete native Android project and make sure Gradle sync/build succeeds.
2. Run the app in the Android emulator and verify navigation, profile, create/join flows, room UI, chat UI, and permission handling.
3. Clearly identify anything that cannot be fully tested in the emulator, especially real microphone routing and multi-device WebRTC.
4. Do not mark voice chat as complete until real audio has been tested between at least two physical Android devices. Document any remaining setup needed for TURN.
5. Keep code modular and readable, with ViewModels and repository abstractions. Add a concise README describing setup, Firebase configuration, Firestore rules, TURN configuration, and test steps.

Preserve this feature list throughout future changes. Prioritise a working, secure native Android application over decorative mockups.
