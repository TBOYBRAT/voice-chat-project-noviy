// Скопируйте этот файл в config.js (локально) или задайте секрет FIREBASE_WEB_CONFIG_JSON в GitHub Actions.
// Значения берутся из Firebase Console -> Project settings -> Your apps -> Web app (</>).
window.VOICE_ROOM_CONFIG = {
  firebase: {
    apiKey: "YOUR_WEB_API_KEY",
    authDomain: "YOUR_PROJECT_ID.firebaseapp.com",
    projectId: "YOUR_PROJECT_ID",
    appId: "YOUR_WEB_APP_ID",
  },
  databaseId: "YOUR_FIRESTORE_DATABASE_ID",
  turn: {
    url: "",
    username: "",
    credential: "",
  },
};
