/**
 * 天下新聞雷達 — Google 強制登入、管理者權限與個人雲端同步設定檔
 *
 * 使用說明（僅網站管理者需要設定一次）：
 * 1. 到 https://console.firebase.google.com/ 建立免費專案
 * 2. 啟用 Authentication → 登入方式 → 開啟「Google」
 * 3. 啟用 Firestore Database，並將本專案的 firestore.rules 貼到「規則」分頁並發布
 * 4. 在專案設定 → 新增「網頁應用程式 (</>)」，把 apiKey / authDomain / projectId / appId 貼到下方
 * 5. 重新部署網站後，所有同事進入網址都必須先用 Google 登入；只有下方的 adminEmail 會看到管理者與 Firebase 介面。
 */
window.CW_FIREBASE_CONFIG = {
  apiKey: '',
  authDomain: '',
  projectId: '',
  appId: '',
  adminEmail: 'emailfly2011@gmail.com'
};
