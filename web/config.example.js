// Скопируйте этот файл в config.js (локально) или задайте секрет FIREBASE_WEB_CONFIG_JSON в GitHub Actions.
// Значения берутся из Firebase Console -> Project settings -> Your apps -> Web app (</>).
window.VOICE_ROOM_CONFIG = {
  firebase: {
    apiKey: "YOUR_WEB_API_KEY",
    authDomain: "YOUR_PROJECT_ID.firebaseapp.com",
    projectId: "YOUR_PROJECT_ID",
    appId: "YOUR_WEB_APP_ID",
  },
  databaseId: "ai-studio-android-voicecha-8bebd940-b4b3-4439-b038-de6afb45ec36",
  turn: {
    url: "",
    username: "",
    credential: "",
  },
};
