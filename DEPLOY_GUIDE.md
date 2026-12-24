# 天下新聞雷達（CommonWealth News Radar）上線與同步指南

本專案為**純靜態跨平台 PWA（Android / iOS / 電腦通用）**，搭配 **方案 A（GitHub Actions 每 30 分鐘自動爬蟲）** 與 **雙軌多使用者身分系統（本機獨立切換 ＋ 選用 Firebase Google 登入跨裝置同步）**。

---

## 一、專案目錄結構

```text
cw-news-radar-web/
├── index.html                        # PWA 主程式（支援手機全螢幕與電腦響應式多欄）
├── manifest.json                     # PWA 桌面安裝設定檔
├── sw.js                             # Service Worker（/data/ 即時更新、外殼離線啟動）
├── firebase-config.js                # （選填）Firebase Google 登入＋雲端同步金鑰
├── firestore.rules                   # （選填）Firestore 每人 UID 嚴格隔離安全規則
├── icons/                            # Android / iOS / Favicon 官方品牌圖示
├── data/
│   ├── sources_pool.json             # 共用爬蟲池（28 站：你的 26 站 ＋ 商周／今周刊）
│   └── articles.json                 # GitHub Actions 每 30 分鐘自動產出的公開新聞檔
├── scripts/
│   └── fetch-news.mjs                # 零依賴 Node.js 22 爬蟲腳本（含記者署名解析）
└── .github/workflows/
    └── update-news.yml               # GitHub Actions 每 30 分鐘排程（可手動觸發）
```

---

## 二、5 分鐘免費部署上線（推薦 Cloudflare Pages ＋ GitHub Actions）

### Step 1：推上 GitHub
1. 在 GitHub 建立一個新的 Repository（公開或私有皆可），將本資料夾所有檔案推送上去。
2. 到 GitHub Repo 頁面 → **Settings → Actions → General → Workflow permissions**，確認勾選 **Read and write permissions**（讓排程能自動寫回 `data/articles.json`）。
3. 到 **Actions → Update News Feed (Every 30 Minutes)** → 點右上角 **Run workflow** 手動跑第一次測試，約 15 秒後 `data/articles.json` 就會填入真實新聞（之後每 30 分鐘自動更新）。

### Step 2：連動 Cloudflare Pages（免費、不限流量）
1. 登入 [Cloudflare Pages](https://pages.cloudflare.com/) → **Workers & Pages → Create → Pages → Connect to Git**。
2. 選擇剛剛建立的 GitHub Repo：
   - **Framework preset**：None
   - **Build command**：留空
   - **Build output directory**：`/`（或 `.`）
3. 部署完成即取得免費 HTTPS 網址（例如 `https://cw-news-radar.pages.dev`）。之後 GitHub Actions 每 30 分鐘更新 `data/articles.json` 時，Cloudflare Pages 會自動在數秒內完成更新。

### Step 3：同事手機加到主畫面（全螢幕 App 體驗）
- **Android（Chrome）**：開啟網址 → 點「設定與備份 → 一鍵安裝到桌面」（或右上角 `⋮` → 安裝應用程式）。
- **iPhone（Safari）**：務必用 Safari 開啟網址 → 點底部「分享 ⎋」→「加入主畫面」。

---

## 三、多使用者區分方式（雙軌支援，上限 10 人）

### 模式 1：零設定本機多使用者（現在立即可用）
- 點擊右上角 **使用者名稱膠囊** 或到「設定與備份」即可建立最多 **10 位使用者**（各自擁有獨立的關鍵字、追蹤網站、記者名冊、主題與 Lab 排序）。
- 新增同事時可選擇「複製目前範本快速上手」或「從空白清單開始」。
- 支援一鍵 **匯出／匯入 `.json` 個人設定檔**，方便手機與電腦間傳遞或分享範本給新同事。

### 模式 2：啟用 Google 帳號一鍵登入 ＋ 手機／電腦自動雲端同步（免費 Firebase）
若希望每位同事用自己的 Google 帳號登入，在手機改完關鍵字、電腦立刻自動同步：
1. 到 [Firebase Console](https://console.firebase.google.com/) 建立一個免費專案（Spark 方案永久 0 元，10 人用量遠低於免費額度）。
2. **Authentication → Sign-in method** → 啟用 **Google** 登入，並在 **Settings → Authorized domains** 加入你的部署網域（例如 `cw-news-radar.pages.dev`）。
3. **Firestore Database** → 建立資料庫 → 到 **Rules** 分頁，貼上本專案 [firestore.rules](./firestore.rules) 並發佈（確保 A 同事絕對讀不到 B 同事的設定；可依需要取消註解只開放 `@cw.com.tw` 或指定 10 個 Email）。
4. **Project Settings → Your apps → Web (`</>`)** 取得 `apiKey`、`authDomain`、`projectId`、`appId`：
   - 填入本專案的 `firebase-config.js` 後推上 GitHub，所有同事開啟網址就能直接按 **「G 使用 Google 登入同步」**；
   - 或先在網頁「設定與備份 → ⚙ 設定 Firebase 金鑰」貼上測試。

---

## 四、日後擴充共用爬蟲站點

若其他同事想追蹤的新網站目前不在 `data/sources_pool.json` 內，只需在 `data/sources_pool.json` 的 `sources` 陣列補上一筆（填 `name`、`domain`、`url` 與 `gnewsQuery` 或 `rssUrls`），下一次 30 分鐘排程就會自動納入共用新聞池。
