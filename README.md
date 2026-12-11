# 慢半拍譜間

> 私人雲端樂譜庫 · 鋼琴 · 吉他

**原始碼：** <https://github.com/KimKingv2/manbanpai-private-score-library>

「慢半拍譜間」是一個為自己與少數朋友打造的私人雲端樂譜庫。專案以 React + TypeScript 建立前端，部署於 Cloudflare Pages，並搭配 Pages Functions、D1 與私有 R2 儲存資料及播放資源。

## 功能特色

- **雲端曲譜收藏：** 集中管理鋼琴、吉他等曲譜，支援曲目資料、分類與搜尋。
- **線上閱讀：** 依曲譜所提供的檔案格式，在瀏覽器中閱讀與查看樂譜。
- **播放與同步：** 對已配置所需音源及播放資料的曲譜，提供線上播放相關功能。
- **樂理輔助：** 依曲譜資料提供和弦標記及相關分析資訊，協助閱讀小節與理解和聲。
- **管理者曲庫管理：** 管理者可新增、編輯、刪除及匯入曲譜，並使用備份功能保存資料。
- **朋友瀏覽：** 朋友以允許清單中的名稱進入，可瀏覽與播放曲譜，不具備曲庫管理權限。
- **個別小紙條：** 可為指定朋友設定不同的歡迎通知、內容與顯示延遲，也能獨立控制是否顯示通知。
- **朋友訪問管理：** 可設定朋友名稱是否允許訪問，以及是否顯示對應的小紙條。
- **動態分頁標題：** 閱讀曲譜時，瀏覽器分頁顯示「曲名｜慢半拍譜間」；返回曲庫後恢復為網站名稱。

> 曲譜能否播放及可用的播放控制，會依該曲譜的檔案、對應資料與音源配置而有所不同。

## 技術架構

| 部分 | 技術／服務 | 用途 |
| --- | --- | --- |
| 前端 | React、TypeScript、Vite | 網站介面與建置 |
| 五線譜顯示 | OpenSheetMusicDisplay | 顯示支援的 MusicXML 樂譜 |
| PDF 顯示 | PDF.js | 瀏覽 PDF 樂譜 |
| MIDI 音訊 | SpessaSynth | MIDI 合成與播放相關功能 |
| 後端 API | Cloudflare Pages Functions | 登入、曲庫 API、資源讀取與權限檢查 |
| 結構化資料 | Cloudflare D1 | 曲目資料、應用狀態及相關設定 |
| 檔案與音源 | Cloudflare R2 | 儲存 MusicXML 與播放所需資源 |
| 自動部署 | GitHub Actions + Cloudflare Wrangler | 推送 `main` 分支後建置並部署 |

## 登入與權限

### 管理者

管理者使用 Cloudflare Pages Secret `APP_PASSWORD` 設定的密碼登入。管理者工作階段另由 `SESSION_SECRET` 簽章；請勿將這些值寫入原始碼或提交至 GitHub。

### 朋友

朋友輸入已在「朋友訪問管理」中啟用的名稱，即可使用訪客權限瀏覽與播放曲譜。訪客無法新增、編輯或刪除全域曲庫資料。

**重要安全說明：朋友登入只核對名稱是否在允許清單中，不會驗證使用者是否為該名稱本人。** 知道網站網址且知道某個已允許名稱的人，可能冒用該名稱進入。請不要把這種登入方式當成實名驗證，也不要把它用於需要嚴格身分認證的內容。若將來需要更強的限制，可考慮增加朋友共用通行碼或 Cloudflare Access。

原始碼儲存庫目前是公開的。公開原始碼不應包含管理者密碼、工作階段密鑰、私人樂譜檔案或其他秘密資料；也請確認你上傳的樂譜、錄音與音源具有合適的使用及分享權限。

## 本機開發

### 環境需求

- Node.js 22（與目前 GitHub Actions 建置環境一致）
- npm
- Windows 使用 PowerShell 時，若系統的執行原則阻擋 `npm.ps1`，請使用 `npm.cmd` 與 `npx.cmd`

### 啟動步驟

在專案根目錄開啟 PowerShell，執行：

```powershell
npm.cmd install
npm.cmd run dev
```

Vite 開發伺服器預設綁定 `127.0.0.1`。依終端機顯示的網址，在本機瀏覽器開啟網站。

### 建置與預覽

```powershell
npm.cmd run build
npm.cmd run preview
```

`npm.cmd run build` 會將網站建置至 `dist/`。如果建置時出現大型 bundle 的提醒，那是打包體積警告，與是否成功建置是兩回事；仍應確認最後是否顯示建置成功。

## PWA（漸進式 Web 應用）

本站可安裝為獨立視窗應用程式，支援桌面與行動裝置的相應安裝方式。Service Worker 會快取公開網站外殼與同源靜態資源，並提供離線提示及手動更新入口。

**離線範圍：**目前只保證網站介面外殼可由快取載入；登入態、D1 曲庫資料、私人樂譜、PDF、MP3、MIDI、封面及雲端 API 不會進入 Service Worker 快取，使用時仍需要網路。這不是完整曲庫離線下載。

安裝方式、快取範圍、更新流程與驗收清單見 [PWA.md](./PWA.md)。

## Cloudflare 部署

目前正式部署使用以下資源名稱：

- **Pages 專案：** `manbanpai`
- **D1 資料庫：** `manbanpai-db`，綁定名稱 `DB`
- **R2 儲存桶：** `manbanpai-assets`，綁定名稱 `DATA`

以 Cloudflare Dashboard 中實際設定的 bindings 與 secrets 為準。R2 中的曲譜或音源資源應維持預期的存取限制，不要為了方便而直接開啟整個儲存桶的公開讀取。

### 自動部署流程

GitHub Actions 工作流程位於 `.github/workflows/pages-deployment.yml`。當程式碼推送至 `main` 分支，工作流程會：

1. 使用 Node.js 22 安裝依賴。
2. 執行 `npm run build`。
3. 使用 Wrangler 將 `dist/` 部署至 Cloudflare Pages 專案 `manbanpai`。

工作流程需要在 GitHub Repository Secrets 中設定：

- `CLOUDFLARE_ACCOUNT_ID`
- `CLOUDFLARE_API_TOKEN`

不要將 API Token 寫進工作流程檔案或提交到儲存庫。推送完成後，可到 GitHub 儲存庫的 **Actions** 頁面檢查部署是否成功。

## 專案目錄概覽

```text
.
├── .github/workflows/       # GitHub Actions 自動部署流程
├── functions/               # Cloudflare Pages Functions 與 API
├── migrations/              # D1 資料庫結構遷移 SQL
├── public/                  # 靜態公開資源
├── scripts/                 # 維護與音源同步相關腳本
├── src/                     # React 前端、曲庫與閱讀器
├── index.html               # 網頁入口與預設標題
├── package.json             # 套件與 npm 指令
├── wrangler.toml            # Cloudflare Pages、D1、R2 設定
└── AUDIO_ATTRIBUTION.md     # 播放音源的來源與署名資訊
```

## 音源授權與致謝

專案使用的鋼琴與吉他取樣音源具有各自的來源與授權條件。請保留 [`AUDIO_ATTRIBUTION.md`](./AUDIO_ATTRIBUTION.md) 中的資訊；若重新散布相關音源，也請遵守其授權要求。

## R2 物件命名與舊資料相容

新上傳或在管理員編輯時重新命名的曲譜檔案會使用可讀的目錄名稱，而不是直接把 UUID 當作物件名稱：

```text
Scores/
├── Piano/
│   └── 夢中的婚禮 - 理查德克萊德曼--a1b2c3d4/
│       ├── MusicXML.musicxml
│       ├── PDF.pdf
│       ├── Audio.mp3
│       └── MIDI.mid
└── Guitar-Fingerstyle/

Covers/
└── 封面原始檔名--e5f6a7b8.webp
```

- 曲譜目錄由譜型、曲名、作者及 8 位短識別碼組成；完整 `scoreId` 仍是 D1／API 中的內部穩定識別碼。
- MusicXML 使用既有 `score_files.object_key`；PDF／MP3／MIDI 及共用封面在既有 D1 Metadata 保存實際邏輯 Object Key，不新增資料表或欄位。
- 新路徑會透過目前活動的 R2 Generation Prefix 定位；不會直接繞過還原版本指標。
- 舊物件不會在部署時批次搬動。讀取與刪除優先使用已保存的 Object Key；未包含 Object Key 的舊 Metadata 仍回退至歷史路徑。
- 編輯既有曲目並儲存時，MusicXML 與附件會在伺服器端搬移到新路徑；上傳時即使用可讀命名。原始檔名仍保存在 Metadata／曲目資料中。
- 共用封面使用原始檔名加短碼；API 回應不暴露內部 R2 Object Key。

## 完整備份與覆蓋還原

管理員頁面將完整資料保護收斂為兩個主要操作：

- **完整備份：** 下載單一 `.tar`，包含 D1 應用資料表分頁，以及 R2 活動版本的全部物件原始 bytes、Object Key、HTTP Metadata 與 Custom Metadata。新格式 v2 對 D1 schema、每頁資料及每個 R2 物件分別計算 SHA-256，並把完整性清單寫入 TAR Manifest。
- **覆蓋還原：** 選擇既有完整 TAR。系統先檢查 TAR 標頭、Manifest、SHA-256（v2）、D1 schema／欄位／分頁筆數、R2 物件大小，以及所有 D1 到 R2 的檔案引用；預檢不通過時不會修改正式資料。
- **暫存與切換：** 還原先將 R2 bytes 寫入獨立 `__mb_generation/{restoreId}/` 前綴，並把 D1 rows 寫入影子表。提交前關閉寫入閘門、等待既有寫入排空，再以單一 D1 batch 切換正式資料與活動 R2 prefix。
- **還原後驗證：** 切換後重新核對正式 D1 schema、各表筆數，以及 R2 的完整物件數、每個 Object Key 與大小。任何驗證失敗且尚未完成最終清理時，系統會自動切回還原前資料；不要求管理員手動回滾。
- **覆蓋完成與續作：** D1／R2 全部通過後，系統清除 D1 暫存／舊快照，再分批刪除舊 R2 版本。清理以持久化標記記錄進度；若中途網路或 Worker 中斷，下一次備份或還原會先自動接續。成功後不保留使用者可管理的 Generation 歷史或回滾版本。
- **舊備份相容：** v1 TAR 仍可匯入，但沒有逐項 SHA-256，只能執行 TAR 標頭、大小、資料分頁及引用檢查。新備份一律使用 v2。舊 JSON 匯出／匯入保留相容用途；JSON 不含 PDF／MP3／MIDI 二進位檔，不是完整備份。

備份使用桌面 Chrome／Edge 的 File System Access API 串流寫入使用者選擇的檔案，不把整個 R2 Bucket 載入記憶體。D1 每頁只讀取 10 筆，避免單次查詢超過 Cloudflare D1 的 50 MB query-result 上限。大 R2 物件使用 Multipart Upload；還原解析 TAR 時以 Blob slice 參照檔案區段，逐件／逐頁提交。

暫存版本位於既有 R2 Bucket，不需另建 D1 或 R2 資源，但還原期間會暫時增加接近一份備份的儲存用量。D1 schema 必須與備份完全相容；還原不會自動建立新 schema 或執行 migrations。舊資料只會在新版本完整驗證後清理，清理中斷則保留續作標記。

TAR 檔本身未加密，內含私人曲譜、音源、封面與應用設定資料；請保存在私人磁碟，避免上傳到公開分享空間。Cloudflare Pages Secrets、密碼、API Token、R2 Access Key 等憑證不會匯出。開始還原前，請先確認有一份可用的完整備份，並暫停其他分頁的編輯／上傳操作。

## 備份與資料維護

- 進行曲庫批次匯入、結構調整或其他大量操作前，先匯出一份備份。
- 不要為了排查問題而直接刪除 D1 資料表或 R2 物件；先確認影響範圍與可還原方式。
- 新增 Cloudflare binding 或修改 Secrets 後，確認正式環境的設定與本專案使用的名稱一致，並重新部署以套用設定。
- 避免將私人曲譜、管理者憑證、Cloudflare Token 或其他敏感資料提交至公開儲存庫。

## 專案狀態

本專案主要供個人與少數朋友使用，並持續調整曲譜閱讀、播放及樂理分析體驗。不同曲譜格式與來源的資料完整度不盡相同，因此不保證每一份檔案都能使用完全相同的播放、同步或分析功能。
