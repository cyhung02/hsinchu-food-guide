# 測試

跑全部測試：

```sh
npm test          # node --test tests/*.test.mjs
```

也可單跑一檔：`node --test tests/round1.test.mjs`。

## 做法

- `node:test` 執行器＋自寫 DOM stub（`El`、`localStorage`、`fetch`、`navigator.locks` 的 Web Locks 模擬、`Leaflet` 樁），在 `node:vm` 裡跑真實 `app.js`，不用瀏覽器。
- 每檔沿用舊的 `check()` 計數 harness，結尾 `process.exit(fail ? 1 : 0)`；node:test 以結束碼判定該檔通過／失敗。
- 路徑皆由本檔位置推導 repo 根目錄，不寫死絕對路徑；CI（Node 20）與本機皆可跑。

## 各檔

| 檔案 | 內容 | 數量 |
| --- | --- | --- |
| `round1.test.mjs` | Round-1 回歸：載入 155 間、篩選、抽卡、保底、存檔驗證 | 104 |
| `round1-batch3.test.mjs` | 第三批：位置排序、「現在有開」、deep link、分享、深色模式 | 165 |
| `round1-batch4.test.mjs` | 第四批：Codex 複審 H01–H03／M01–M03／M09 回歸 | 363 |
| `round2-hr6.test.mjs` | H-R6／M-R6／M-R7 回歸：清除 verify、saveId、shopId 別名 | 67 |
| `round2-reveal.test.mjs` | 揭曉動畫：reduced-motion 切換立即揭曉 | 21 |
| `round2-reveal-exits.test.mjs` | 揭曉動畫：切餐別／離開後舊計時器不再觸發 | 6 |
| 合計 | | **726** |

