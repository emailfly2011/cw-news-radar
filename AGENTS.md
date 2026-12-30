# 新聞雷達（News Radar）協作開發與上線指南

本檔案供所有協作者在 Antigravity 開啟本專案時自動載入，確保多人修改同一網站（https://cw-news-radar.vercel.app）時維持一致的架構、設計規範與安全上線流程。

---

## 1. 專案架構與核心檔案

- **`index.html`**：單檔跨平台暗色 PWA 主程式（HTML + CSS + Vanilla JS，含預設 33 追蹤網站、125 關鍵字、24 位記者名冊、關鍵字「主體／議題」複合篩選、本機免登即開＋選配 Google 雲端同步、管理者控制中心、手機觸控微震動、設定頁彩蛋藍主題切換）。
- **`api/news.mjs`**：Vercel Serverless Live API（`/api/news`），15 分鐘 Vercel Edge CDN 快取（`s-maxage=900`），支援 `?force=1` 即時重爬。
- **`scripts/crawler-core.mjs`** & **`scripts/fetch-news.mjs`**：共用爬蟲核心與 GitHub Actions 備援爬蟲。
- **`.github/workflows/update-news.yml`**：每小時 15 分、45 分自動執行爬蟲並直接 commit `data/articles.json` 至 `main` 分支。
- **`data/sources_pool.json`** & **`data/articles.json`**：追蹤媒體池與備援新聞 JSON。
- **`sw.js`**：Service Worker（`/api/news` 與 `/data/` 採 network-first）。
- **`manifest.json`** & **`icons/`**：PWA 圖示與桌面安裝設定（品牌名稱為「新聞雷達」，純紅方形 Logo `#D60C17`）。
- **`vercel.json`**：Vercel Serverless 設定（`api/news.mjs` `maxDuration: 30`、`includeFiles: "data/**"`）。
- **`firebase-config.js`** & **`firestore.rules`**：選配 Google 雲端同步與管理者權限規則。
- **`versions/`**：各正式版 `index.html` 歷史備份快照（例如 `versions/cw_news_radar_v2.5.html`）。

---

## 2. 開發與上線工作流程（必遵守）

1. **先預覽，獲得使用者明確確認後再上線**：
   - 修改介面、文案、互動或功能時，先提供可互動的預覽（或清楚說明改動與範例），等使用者明確說「OK」、「上線」後，再推送至 `main`。
2. **修改 `index.html` 時同步更新版號與快取**：
   - 更新設定頁底部 Colophon 卡片的版本號與日期（例如 `v2.5.0 | YYYY/MM/DD`）。
   - **務必遞增 `sw.js` 第 1 行的 `CACHE_NAME`**（例如 `cw-news-radar-shell-v2-24` → `v2-25`），確保已安裝 PWA 的手機與電腦會抓到新版程式。
   - 若為重要版本里程碑，可同步另存一份備份至 `versions/`。
3. **上線前驗證**：
   - 用 Node 解析 `index.html` 內嵌 `<script>` 確認無語法錯誤。
   - 確認前端公開檔案（`index.html`、`firebase-config.js`）**絕對不含任何明碼管理者 Email**。
   - 確認 `#dev-preview-toolbar` 在正式網域（非 `localhost` / `file:`）會被自動移除。
4. **Git 推送與部署到 `https://cw-news-radar.vercel.app`**：
   - 因為 GitHub Actions 每 30 分鐘會自動 commit `data/articles.json` 到 `main`，**每次 `git push` 前務必先執行 `git pull --rebase origin main`**，避免衝突：
     ```bash
     git add <變更檔案>
     git commit -m "簡述本次修改"
     git pull --rebase origin main
     git push origin main
     ```
   - 推送至 `main` 後，Vercel 會於約 30 秒內自動建置並更新 **`https://cw-news-radar.vercel.app`**。
   - 推送後請回報使用者最新 commit / 版號，並提醒重新整理頁面檢查底部版本號。

---

## 3. 既定產品與設計規範（非經使用者要求請勿更動）

- **語言與名稱**：全站使用繁體中文，網站名稱為「**新聞雷達**」（非「天下新聞雷達」，但追蹤媒體清單內保留天下雜誌與親子天下）。
- **統一用語**：「追蹤網站」（非指定媒體）、「記者名冊」（非記者署名）、「全抓文章」（非全抓獨家）、「主體／議題」（非條件 1／條件 2）。
- **僅限暗色模式 & 固定 30 分鐘自動更新**：勿重新加回淺色主題切換或自動更新頻率選單。
- **保留既有彩蛋與體驗細節**：
  - 左上角紅色方形 Logo 超連結。
  - 設定頁 Credits 卡片小方塊點擊可切換 KGI 藍（`#00367B`）毛玻璃主題（`data-accent="blue"`）。
  - 設定頁 Credits 卡片保留 `張方毓` 連結與英文署名 `Idea by Fionna Chang · Designed by Chen-Sheng Chiu`。
  - 保留「立即更新」按鈕 15 秒冷卻灰底半透明倒數遮罩。
  - 保留 0 秒本機免登即開＋選配 Google 雲端同步機制（`#auth-gate-overlay` 預設必須帶有 `hidden` class）。
  - 保留手機觸控微震動回饋與設定開關（預設開啟）。
- **隱私與安全**：管理者身分於前端一律使用加鹽 SHA-256 雜湊比對（`ADMIN_EMAIL_SALT` + `ADMIN_EMAIL_HASHES`），嚴禁在 `index.html`、`firebase-config.js` 或其他前端公開檔案寫入明碼 Email。
