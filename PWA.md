# 慢半拍譜間 PWA

## 功能
- 可安裝為獨立視窗應用程式，支援 Android、iOS/iPadOS、Chrome、Edge 與 macOS Safari 的相應安裝方式。
- Service Worker 快取網站外殼、建置後的同源靜態資源、Manifest、圖示與離線提示頁。
- 網路狀態提示；新版 Service Worker 安裝完成後，使用者可按「更新版本」才切換。
- Service Worker 不會自動略過 waiting 階段，避免在編輯期間突然刷新頁面。

## 離線與隱私邊界
目前 PWA 提供的是網站外殼離線能力，不是完整曲庫離線下載。以下路徑不會進入 Service Worker 快取：
- /api/
- /media/
- /scores/
- /score-assets/
- /shared-covers/
- /__mb_generation/

登入態、D1 資料、私人樂譜、PDF、MP3、MIDI、封面及雲端 API 仍依照原有認證和雲端服務處理。離線時不能保證曲庫資料或媒體可讀取／播放，也不會把上述私人路徑複製到 Cache Storage。

## 圖示
Manifest 同時提供 192x192 與 512x512 PNG 圖示，另保留 SVG 向量圖示；iOS 主畫面圖示使用 192x192 PNG。

## 安裝
- Android：Chrome → 網站選單 →「安裝應用程式」或「加入主畫面」。
- iPhone / iPad：Safari 分享 →「加入主畫面」。
- Windows / macOS Chrome 或 Edge：網址列安裝圖示或瀏覽器選單中的安裝項目。
- macOS Safari：依 Safari 版本，使用「檔案」→「加入 Dock」。

## 更新策略
首頁採 network-first；Vite 靜態資源採 cache-first。Service Worker、安裝腳本與 Manifest 使用 no-cache 標頭。新 Worker 先進入 waiting，使用者按「更新版本」後才啟動並重新載入。啟動新版時會清除本應用程式上一代的快取。

## Production 驗收
1. Manifest 回傳有效 JSON。
2. /sw.js 可讀取，Service Worker scope 為 /。
3. Chrome DevTools → Application → Manifest / Service Workers 顯示正常。
4. 第一次連線後重新載入首頁，再測試離線開啟網站外殼。
5. 確認 API、私人樂譜、PDF、MP3、MIDI 不會在離線時被錯誤呈現為可用。
6. 推送新版本後，先出現更新提示；只有點擊「更新版本」才刷新。
