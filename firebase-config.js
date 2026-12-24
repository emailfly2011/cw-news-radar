/**
 * 天下新聞雷達 — Google 登入與個人設定雲端同步設定檔（選填）
 *
 * 使用說明：
 * 1. 目前留空即可完全正常使用「本機多使用者切換 ＋ 個人設定匯出／匯入」。
 * 2. 若想啟用「Google 帳號一鍵登入 ＋ 手機／電腦跨裝置自動同步」：
 *    - 到 https://console.firebase.google.com/ 建立免費專案
 *    - 啟用 Authentication → Google 登入
 *    - 啟用 Firestore Database（套用本專案的 firestore.rules）
 *    - 將網頁應用程式的 apiKey / authDomain / projectId 貼到下方即可！
 */
window.CW_FIREBASE_CONFIG = {
  apiKey: '',
  authDomain: '',
  projectId: '',
  appId: ''
};
