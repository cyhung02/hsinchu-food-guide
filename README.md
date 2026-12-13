# 新竹美食圖鑑 🏮

新竹市＋竹北 156 間美食卡冊，純靜態網站，部署在 Cloudflare Pages（免費），原始碼在這裡。

- 🌐 線上版：https://hsinchu-food-guide.pages.dev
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

- `data/manifest.json`：版本號、更新時間、店家數、目前目錄檔名
- `data/catalog.v20261213.json`：版本化目錄（156 間）
- 稀有度與分數以 `food-system/core/rarity.ts` 的 `scoreRarity` 公式為唯一來源，
  每次更新都要重算；驗證腳本會擋下不一致的版本。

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
3. 推上 GitHub → Actions 先驗證 → Cloudflare Pages 建置時再驗一次 → 部署。
4. 注意：抽卡資格查核 30 天有效（`checked_date`），更新時要一併刷新查核日期，
   否則過期後抽卡池會是空的。

## 失敗保護

- `scripts/validate-catalog.mjs` 檢查：JSON 正確、156 間、id 不重複、必填欄位、
  rarity／score 與公式一致、照片檔存在、遠端圖片為 https。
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
