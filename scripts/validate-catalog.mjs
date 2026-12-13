#!/usr/bin/env node
/* 目錄驗證：跑在 GitHub Actions（push / PR）與 Cloudflare Pages 建置時。
 * 失敗 → exit 1 → Pages 建置失敗，舊版繼續跑。
 * 檢查：JSON 正確、156 間、id 不重複、必填欄位、rarity 與 scoreRarity 重算一致、
 * score 與公式一致（±0.06）、照片檔存在、遠端圖片網址格式正確。
 * 用法：node scripts/validate-catalog.mjs
 */
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const EXPECTED_COUNT = 156;
const RARITIES = new Set(["R", "SR", "SSR", "UR"]);

// --- scoreRarity 移植（food-system/core/rarity.ts），必須與核心邏輯一致 ---
const MICHELIN_SCORES = { selected: 1, bib_gourmand: 3, starred: 5 };
function scoreRarity(input) {
  const { evidenceAuthors, evidencePlatforms, rating, ratingCount, michelin } = input;
  const social = (36 * Math.log1p(Math.min(evidenceAuthors, 8))) / Math.log(9)
    + (24 * Math.min(evidencePlatforms, 3)) / 3;
  const adjustedRating = rating == null || ratingCount == null
    ? 4.0
    : (ratingCount * rating + 50 * 4.0) / (ratingCount + 50);
  const ratingScore = Math.max(0, Math.min(20, (20 * (adjustedRating - 3.0)) / 1.7));
  const push = Math.min(input.pttPush ?? 0, 12);
  const boo = Math.min(input.pttBoo ?? 0, 12);
  const ptt = (15 * (2 + push)) / (4 + push + boo);
  const michelinScore = michelin == null ? 0 : MICHELIN_SCORES[michelin];
  const total = social + ratingScore + ptt + michelinScore;
  let rarity = "R";
  if (total >= 78 && evidencePlatforms >= 3 && evidenceAuthors >= 7) rarity = "UR";
  else if (total >= 60 && evidencePlatforms >= 2 && evidenceAuthors >= 4) rarity = "SSR";
  else if (total >= 40) rarity = "SR";
  return { total, rarity };
}

const errors = [];
const warnings = [];
function fail(msg) { errors.push(msg); }
function warn(msg) { warnings.push(msg); }

const manifest = JSON.parse(readFileSync(join(ROOT, "data", "manifest.json"), "utf8"));
if (!manifest.catalog) fail("manifest.json 缺少 catalog 欄位");
const catalogPath = join(ROOT, manifest.catalog);
if (!existsSync(catalogPath)) fail(`目錄檔不存在：${manifest.catalog}`);

let shops = [];
try {
  shops = JSON.parse(readFileSync(catalogPath, "utf8"));
} catch (e) {
  fail(`目錄 JSON 解析失敗：${e.message}`);
}
if (!Array.isArray(shops)) fail("目錄不是陣列");
if (Array.isArray(shops) && shops.length !== EXPECTED_COUNT) {
  fail(`店家數 ${shops.length}，預期 ${EXPECTED_COUNT}`);
}
if (manifest.count !== shops.length) fail(`manifest.count=${manifest.count} 與目錄 ${shops.length} 不符`);

const seen = new Set();
const counts = { R: 0, SR: 0, SSR: 0, UR: 0 };
for (const s of shops) {
  const tag = s.id || "(無 id)";
  if (!s.id || typeof s.id !== "string") { fail(`缺少 id：${JSON.stringify(s).slice(0, 80)}`); continue; }
  if (seen.has(s.id)) fail(`id 重複：${s.id}`);
  seen.add(s.id);
  for (const f of ["name", "city", "cuisine", "address", "lat", "lng", "rarity", "score", "meal_tags", "checked_date"]) {
    if (s[f] === undefined || s[f] === null || s[f] === "") fail(`${tag} 缺少欄位：${f}`);
  }
  if (typeof s.lat !== "number" || typeof s.lng !== "number" || s.lat < 22 || s.lat > 26 || s.lng < 118 || s.lng > 123) {
    fail(`${tag} 座標異常：${s.lat}, ${s.lng}`);
  }
  if (!Array.isArray(s.meal_tags) || s.meal_tags.length === 0) fail(`${tag} meal_tags 為空`);
  if (!RARITIES.has(s.rarity)) { fail(`${tag} 稀有度異常：${s.rarity}`); continue; }
  counts[s.rarity]++;

  // rarity / score 與公式一致
  const r = scoreRarity({
    evidenceAuthors: s.evidence_authors ?? 0,
    evidencePlatforms: s.evidence_platforms ?? 0,
    rating: s.rating ?? null,
    ratingCount: s.rating_count ?? null,
    pttPush: s.ptt_push ?? null,
    pttBoo: s.ptt_boo ?? null,
    michelin: s.michelin ?? null,
  });
  if (Number.isNaN(r.total)) { fail(`${tag} 公式算出 NaN（檢查 michelin／evidence 欄位）`); continue; }
  if (r.rarity !== s.rarity) fail(`${tag} ${s.name}：rarity 目錄寫 ${s.rarity}，公式重算 ${r.rarity}`);
  const calcScore = Math.round(r.total * 10) / 10;
  if (Math.abs(calcScore - s.score) > 0.06) fail(`${tag} ${s.name}：score 目錄寫 ${s.score}，公式重算 ${calcScore}`);

  // 照片：本機檔或 .b64 至少要有一個
  if (s.photo) {
    const bin = join(ROOT, "images", s.photo);
    const b64 = bin + ".b64";
    if (!existsSync(bin) && !existsSync(b64)) fail(`${tag} 照片檔遺失：images/${s.photo}`);
  }
  if (s.image_url && !s.image_url.startsWith("https://")) fail(`${tag} image_url 不是 https：${s.image_url}`);
  if (s.hours === null || s.hours === undefined) warn(`${tag} ${s.name} 沒有營業時間，永遠抽不到`);
}

for (const w of warnings) console.log("WARN:", w);
console.log(`驗證完成：${shops.length} 間，R ${counts.R}／SR ${counts.SR}／SSR ${counts.SSR}／UR ${counts.UR}`);
if (errors.length > 0) {
  for (const e of errors) console.error("ERROR:", e);
  console.error(`驗證失敗：${errors.length} 個錯誤，部署中止。`);
  process.exit(1);
}
console.log("驗證通過 ✅");
