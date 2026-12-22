# Keep WebRTC classes for JNI
-keep class org.webrtc.** { *; }
-dontwarn org.webrtc.**

# Keep Firestore models
-keepclassmembers class * {
    @com.google.firebase.firestore.DocumentId <fields>;
    @com.google.firebase.firestore.ServerTimestamp <fields>;
    @com.google.firebase.firestore.PropertyName <methods>;
    @com.google.firebase.firestore.PropertyName <fields>;
}
