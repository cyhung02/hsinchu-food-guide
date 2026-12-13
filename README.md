# 新竹美食圖鑑 🏮

新竹市＋竹北 155 間美食卡冊，純靜態網站，部署在 Cloudflare Pages（免費），原始碼在這裡。

- 🌐 線上版：https://hsinchu-food-guide.pages.dev（Cloudflare Pages 預設網域）
- 🗺️ 地圖＋店家卡片（R／SR／SSR／UR 稀有度、評分、必點、推噓）
- 🎴 早／午／晚抽卡（資格檢查、保底各自獨立，每餐 2 次）
- ⭐ 收藏、抽卡紀錄、保底存在瀏覽器 localStorage，可匯出／匯入備份

## 架構（每月 NT$0）

```text
GitHub（版本管理）
  ↓ push 觸發
GitHub Actions：驗證目錄（只驗證，不改內容）
  ↓
Cloudflare Pages：建置（解碼圖片＋再驗一次目錄）→ 部署靜態站
  ↓
使用者瀏覽器
  ├─ JSON 目錄（Brotli 壓縮後約 48KB）
  ├─ WebP／JPG 照片（延遲載入）
  ├─ 前端抽卡（crypto.getRandomValues）
  └─ localStorage 個人進度（約 37KB，雙備份＋匯出／匯入）
```

不需後端、不需資料庫、不需帳號。抽卡機率與保底規則攤在前端，定位是休閒收藏遊戲；
未來若有付費抽卡、實體兌獎或排行榜，抽卡與保底必須移至後端。

## 目錄與版本

- `data/manifest.json`：版本號、更新時間、店家數、目前目錄檔名、上一版目錄檔名
- `data/catalog.v20261213b.json`：版本化目錄（店家數見 `manifest.count`）；上一版 `data/catalog.v20261213.json` 保留在 repo 內供回退，CI 驗證它可載入
- `scripts/catalog-schema.mjs`：目錄 schema 與 `scoreRarity` 公式，前端與驗證腳本共用同一份
- `scripts/check-expiry.mjs`：抽卡資格有效期檢查（`node scripts/check-expiry.mjs`；2027-01-12 起抽卡池歸零，見 `.github/workflows/catalog-health.yml`）
- `fonts/`：自託管 woff2 字體子集（Noto Sans TC 500／700＋Zen Maru Gothic 拉丁字母，見 `fonts/README.md`）
- 稀有度與分數以 `food-system/core/rarity.ts` 的 `scoreRarity` 公式為唯一來源，
  每次更新都要重算；驗證腳本會擋下不一致的版本。

### 2026-12-13 第二輪第一批（視覺重設計＋地圖標記修復＋C08 合併＋Codex P0 三項）

- 整站視覺重設計：遊戲卡風，`styles.css` 以 CSS 變數建立完整設計 token（淺／深雙主題、
  字體、字階、間距、圓角、陰影、動畫曲線與時長）；深色主題改 `[data-theme="dark"]`＋變數覆蓋，
  `prefers-color-scheme` 只當預設值（第三批手動切換的前置）；對比度全數 WCAG AA 4.5:1
- 字體自託管：Noto Sans TC 500／700 子集（1696 字元）＋ Zen Maru Gothic 拉丁字母子集，
  見 `fonts/README.md`；Zen Maru Gothic 缺 89 個繁中常用字（含 麵、雞、咖、啡），故中文不用它
- 地圖標記修復：50 公尺內成群的店各從真實座標位移約 16 公尺、同群 popup 列出全部店家、
  稀有度半徑 5／7／9／11＋邊框粗細區分、位置約略虛線邊框、UR 金色光暈；
  標記層數量＝篩選後卡片數量（155／竹北 66／UR 1）
- C08 合併：shop-142 郭家潤餅併入 shop-088 郭家元祖潤餅（同地址同座標），155 間；
  評分 3.5／1151 則、證據作者 4 位、平台 4 個，公式重算 64.0 分，SR→SSR
- Codex P0-1：寫入前比對主檔是否變動，衝突時重讀、更新畫面、提示重做；
  抽卡走 `navigator.locks.request()` 包讀→算→寫→驗；revision 以目前主檔為基準遞增
- Codex P0-2：前端與驗證腳本共用 `scripts/catalog-schema.mjs`；
  上一版目錄檔保留在 repo 內，CI 驗證可載入；回退時顯示實際使用的版本
- Codex P0-3：`scripts/check-expiry.mjs`＋`catalog-health.yml` 有效期檢查；
  候選池為空時停用抽卡按鈕並顯示具體原因（2027-01-12 歸零，2027-01-11 仍有 112 間至少一餐可抽）

### 2026-12-13 第一輪改進（與 Codex 遞迴審查）

Codex 審查評分 58/100，40 項問題（高 8／中 22／低 10）。本輪修掉全部 8 項高嚴重度：

- 存檔改 schema v2（嚴格驗證、revision、抽卡紀錄業務規則驗證；未正式 release，不需舊版遷移）
- 寫入流程改為「驗證 → 寫主檔 → 讀回確認 → 才輪轉備份」，寫入失敗絕不顯示成功
- localStorage 被封鎖時降級為記憶體暫存，瀏覽／搜尋／抽卡照常，全站顯示警告
- 目錄載入加逾時、manifest 驗證、三層回退（manifest → previous → 寫死版本化檔案），失敗時顯示重試且仍可匯出原始存檔
- Leaflet 改為最後初始化、失敗時只顯示地圖無法載入，其餘功能正常
- 動態 HTML 全部跳脫（id／分數／評分／popup）、Google Maps 連結用 URL API 組裝、圖片 URL 驗證
- shop-011 和食川上補齊 7 天營業時間（17:30–23:00，週一公休），之前永遠抽不到
- 保底提示與實際候選池共用同一判斷，不再出現「必出」卻抽到 SR 的情況

另修：搜尋 debounce、收藏切換不再重建地圖、分頁完整 ARIA、對比度（深色 UR 標籤原 1.32:1）、
320px 排版、地圖手機高度與收合、抽卡紀錄只留最近 90 天／200 筆、清除進度連備份一起清並驗證。

### 2026-12-13 修正紀錄（搬家時修）

用 `scoreRarity` 重算後修正：

| 店家 | 修正前 | 修正後 |
|---|---|---|
| 阿婆早餐麵店 shop-039 | SR／41.2 | **R／39.8** |
| 阿胖豆漿 shop-040 | R／39.2 | **SR／41.9** |
| 獅頭山黑豆漿 shop-042 | R／38.6 | **SR／41.5** |
| 黑皮驊魯肉飯 shop-046 | 米其林欄位為中文敘述，公式無法計分 | 正規化為 `selected`，分數 29.6 → **30.6** |

另外：目錄裡 shop-070～156 原本沒有 rarity／score 欄位，本次一併用公式補上；
shop-001～069 的分數也以公式重算（與 Space 即時計算的顯示一致）。
修正後分布：UR 1／SSR 24／SR 87／R 44，新竹市 90／竹北 66。

## 每週更新流程（人工，不排程）

1. Muse 查社群與 Google Maps 評價，更新店家資料（新增、歇業、評分、證據數）。
2. 用公式重算全部 rarity／score，產生新的 `data/catalog.vYYYYMMDD.json`，
   更新 `data/manifest.json`（版本號、更新時間、店家數）。
   **上一版目錄檔要留在 repo 內**，並把 `manifest.previous` 指向上一個版本檔名，
   前端載入失敗時才有真正的上一版可回退（不可與目前目錄指向同一檔案）。
3. 推上 GitHub → Actions 先驗證 → Cloudflare Pages 建置時再驗一次 → 部署。
4. 注意：抽卡資格查核 30 天有效（`checked_date`），更新時要一併刷新查核日期，
   否則過期後抽卡池會是空的。

## 失敗保護

- `scripts/validate-catalog.mjs` 檢查：JSON 正確、店家數與 manifest 一致、id 不重複且格式正確、
  必填欄位、型別與範圍（score 0–100、checked_date 為真實日期、hours 7 天齊全、
  meal_tags／city 為合法值）、rarity／score 與公式一致、照片檔存在、遠端圖片為 https、
  manifest 統計一致；疑似重複店家與查核即將到期只警告。
- GitHub Actions 在每次 push／PR 跑一次驗證；Cloudflare Pages 建置指令
  `node scripts/build.mjs` 會先解碼圖片、再跑一次驗證，驗證失敗建置就失敗，
  舊版繼續跑。
- 每次部署保留前一版目錄；新目錄載入失敗時前端自動讀取上一份有效版本
  （`manifest.previous`）；上線後異常可用 Cloudflare Rollback 回復。

## 圖片為什麼是 .b64

GitHub 的 API 工具只能推送文字檔，二進制圖片（WebP／JPG）無法直接推。
所以圖片以 base64 文字檔（`images/*.b64`）存放在 repo，
Pages 建置時由 `scripts/build.mjs` 解碼回圖片檔，驗證通過後刪除 `.b64`。
本機開發時直接放圖片檔即可，建置腳本會跳過已存在的圖片。

若之後改用瀏覽器上傳真實圖片檔到 repo（取代 `.b64`），建置腳本同樣適用，
不需要改程式。

## 本機預覽

```sh
python3 -m http.server 8123
# 打開 http://localhost:8123/
```

## 稀有度評分（100 分制）

評可查證的推薦強度，不是聲量：社群共識 60（近一年獨立作者數與平台分散度，
防灌水上限，店家自貼／業配／抽獎／純轉貼不計）、地點評分 20、
PTT 推噓 15、米其林 5（入選 1、必比登 3、星級 5）。
分級：UR ≥78 分＋3 平台＋7 位作者；SSR ≥60 分＋2 平台＋4 位作者；
SR ≥40 分；其餘 R。讚數不進分數。
