# 字體（自託管 woff2 子集）

本目錄的字體是從 Google Fonts 官方 repo 下載的 OFL 授權字體，
以 fontTools 子集化後自託管，不走 Google Fonts CDN（離線可用、無外部依賴）。

- `NotoSansTC-500.woff2`／`NotoSansTC-700.woff2`：Noto Sans TC，
  來源 `google/fonts` 的 `NotoSansTC[wght].ttf` 變數字體，
  以 `fontTools.varLib.instancer` 取出 500／700 兩個字重，再子集化。
  覆蓋全站出現過的 1696 個字元（含整份目錄的店名、料理、必點）。
- `ZenMaruGothic-500.woff2`／`ZenMaruGothic-700.woff2`：Zen Maru Gothic，
  來源 `google/fonts` 的 `ZenMaruGothic-*.ttf`，只取拉丁字母＋數字（約 7KB），
  用在標題、按鈕、稀有度徽章的拉丁字母與數字，呈現圓體手感。
  不用它顯示中文：實測它缺 89／1118 個顯示用字（含 麵、雞、咖、啡 等常用字），
  中文一律由 Noto Sans TC 顯示，避免同一行混兩種字體。

子集字元表見 `SUBSET-CHARS.txt`（由當時全站 `index.html`＋`app.js`＋目錄 JSON 的字元聯集產生）。
目錄或文案新增罕用字時，用同一份字元表重新子集化即可：

```sh
python3 -m fontTools.subset NotoSansTC-700.ttf --output-file=NotoSansTC-700.woff2 \
  --flavor=woff2 --text-file=SUBSET-CHARS.txt --layout-features='kern,liga' \
  --no-hinting --desubroutinize
```

注意：`専`（如「専門店」的日式寫法）不在 Noto Sans TC 字集中，
該字會退回系統字體顯示，屬已知限制。
