#!/usr/bin/env node
/* 目錄驗證：跑在 GitHub Actions（push / PR）與 Cloudflare Pages 建置時。
 * 失敗 → exit 1 → Pages 建置失敗，舊版繼續跑。
 * 檢查：JSON 正確、店家數與 manifest.count 一致、id 不重複且格式正確、
 * 必填欄位、型別與範圍（score 為 0–100 有限數、checked_date 為真實日期、
 * hours 7 天齊全、meal_tags／city 為合法值）、rarity 與 scoreRarity 重算一致
 * （score 誤差 ±0.06）、照片檔存在、遠端圖片網址格式正確、manifest 統計一致。
 * 警告（不失敗）：疑似重複店家、查核即將到期（< 7 天）、hours 為 null 的店。
 * 用法：node scripts/validate-catalog.mjs
 */
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RARITIES = new Set(["R", "SR", "SSR", "UR"]);
const MEALS = new Set(["breakfast", "lunch", "dinner"]);
const CITIES = new Set(["新竹市", "竹北"]);
const MICHELIN = new Set(["selected", "bib_gourmand", "starred"]);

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

function parseCalendarDate(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return NaN;
  const t = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== date) return NaN;
  return t;
}
function parseTime(time) {
  if (typeof time !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) return NaN;
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
}
function isNonNegInt(v) { return Number.isInteger(v) && v >= 0; }
function isStringArray(v) { return Array.isArray(v) && v.every((x) => typeof x === "string"); }

const manifest = JSON.parse(readFileSync(join(ROOT, "data", "manifest.json"), "utf8"));
if (!manifest.catalog || typeof manifest.catalog !== "string") fail("manifest.json 缺少 catalog 欄位");
if (!manifest.version || typeof manifest.version !== "string") fail("manifest.json 缺少 version 欄位");
if (manifest.previous !== undefined && manifest.previous !== null) {
  if (typeof manifest.previous !== "string") fail("manifest.previous 格式錯誤");
  else if (manifest.previous === manifest.catalog) fail("manifest.previous 與 catalog 指向同一檔案，回退無效");
  else if (!existsSync(join(ROOT, manifest.previous))) fail(`manifest.previous 指向的檔案不存在：${manifest.previous}`);
}
const catalogPath = join(ROOT, manifest.catalog);
if (!existsSync(catalogPath)) fail(`目錄檔不存在：${manifest.catalog}`);

let shops = [];
try {
  shops = JSON.parse(readFileSync(catalogPath, "utf8"));
} catch (e) {
  fail(`目錄 JSON 解析失敗：${e.message}`);
}
if (!Array.isArray(shops)) fail("目錄不是陣列");
if (Array.isArray(shops) && shops.length === 0) fail("目錄是空陣列");
if (manifest.count !== shops.length) fail(`manifest.count=${manifest.count} 與目錄 ${shops.length} 不符`);

const seen = new Set();
const counts = { R: 0, SR: 0, SSR: 0, UR: 0 };
const cityCounts = {};
const seenPlace = new Map();
let minRemainingDays = Infinity;
const todayUtc = Date.parse(new Date().toISOString().slice(0, 10) + "T00:00:00Z");
for (const s of shops) {
  const tag = s.id || "(無 id)";
  if (!s.id || typeof s.id !== "string") { fail(`缺少 id：${JSON.stringify(s).slice(0, 80)}`); continue; }
  if (!/^shop-\d{3}$/.test(s.id)) fail(`${tag} id 格式錯誤（應為 shop-XXX）`);
  if (seen.has(s.id)) fail(`id 重複：${s.id}`);
  seen.add(s.id);
  for (const f of ["name", "city", "cuisine", "address", "lat", "lng", "rarity", "score", "meal_tags", "checked_date"]) {
    if (s[f] === undefined || s[f] === null || s[f] === "") fail(`${tag} 缺少欄位：${f}`);
  }
  if (typeof s.lat !== "number" || typeof s.lng !== "number" || s.lat < 22 || s.lat > 26 || s.lng < 118 || s.lng > 123) {
    fail(`${tag} 座標異常：${s.lat}, ${s.lng}`);
  }
  if (!CITIES.has(s.city)) fail(`${tag} 城市不合法：${s.city}`);
  if (!Array.isArray(s.meal_tags) || s.meal_tags.length === 0) fail(`${tag} meal_tags 為空`);
  else if (!s.meal_tags.every((m) => MEALS.has(m))) fail(`${tag} meal_tags 有不合法餐別：${s.meal_tags.join(",")}`);
  if (typeof s.score !== "number" || !Number.isFinite(s.score) || s.score < 0 || s.score > 100) {
    fail(`${tag} score 格式錯誤：${JSON.stringify(s.score)}`);
  }
  if (!Number.isFinite(parseCalendarDate(s.checked_date))) {
    fail(`${tag} checked_date 不是真實日期：${s.checked_date}`);
  } else {
    const checked = parseCalendarDate(s.checked_date);
    if (checked > todayUtc) warn(`${tag} ${s.name} checked_date 在未來：${s.checked_date}`);
    const remaining = Math.floor((checked + 30 * 86400000 - todayUtc) / 86400000);
    if (remaining < minRemainingDays) minRemainingDays = remaining;
  }
  if (!RARITIES.has(s.rarity)) { fail(`${tag} 稀有度異常：${s.rarity}`); continue; }
  counts[s.rarity]++;
  cityCounts[s.city] = (cityCounts[s.city] || 0) + 1;

  // 型別檢查（F02：先驗型別再算公式，避免 NaN 比較失效）
  let typedOk = true;
  for (const [f, v] of [["evidence_authors", s.evidence_authors], ["evidence_platforms", s.evidence_platforms]]) {
    if (v !== undefined && v !== null && !isNonNegInt(v)) { fail(`${tag} ${f} 應為非負整數：${JSON.stringify(v)}`); typedOk = false; }
  }
  for (const f of ["ptt_push", "ptt_boo"]) {
    if (s[f] !== undefined && s[f] !== null && !isNonNegInt(s[f])) { fail(`${tag} ${f} 應為非負整數：${JSON.stringify(s[f])}`); typedOk = false; }
  }
  if (s.rating !== undefined && s.rating !== null && (typeof s.rating !== "number" || s.rating < 0 || s.rating > 5)) {
    fail(`${tag} rating 應為 0–5 的數字：${JSON.stringify(s.rating)}`); typedOk = false;
  }
  if (s.rating_count !== undefined && s.rating_count !== null && !isNonNegInt(s.rating_count)) {
    fail(`${tag} rating_count 應為非負整數：${JSON.stringify(s.rating_count)}`); typedOk = false;
  }
  if (s.michelin !== undefined && s.michelin !== null && !MICHELIN.has(s.michelin)) {
    fail(`${tag} michelin 欄位不合法：${JSON.stringify(s.michelin)}`); typedOk = false;
  }
  for (const f of ["must_order", "push_points", "boo_points"]) {
    if (s[f] !== undefined && s[f] !== null && !isStringArray(s[f])) {
      fail(`${tag} ${f} 應為字串陣列`); typedOk = false;
    }
  }

  // 營業時間：7 天 key 齊全，否則該店永遠抽不到（C05）
  if (s.hours === null || s.hours === undefined) {
    warn(`${tag} ${s.name} 沒有營業時間，永遠抽不到`);
  } else if (typeof s.hours !== "object" || Array.isArray(s.hours)) {
    fail(`${tag} hours 格式錯誤`);
  } else {
    for (let d = 0; d <= 6; d++) {
      const h = s.hours[String(d)];
      if (h === undefined) { fail(`${tag} hours 缺少星期 ${d}`); continue; }
      if (h === "closed") continue;
      if (!Array.isArray(h) || h.length === 0) { fail(`${tag} hours 星期 ${d} 格式錯誤`); continue; }
      for (const r of h) {
        if (!r || typeof r !== "object" || !Number.isFinite(parseTime(r.opens)) || !Number.isFinite(parseTime(r.closes))) {
          fail(`${tag} hours 星期 ${d} 時間格式錯誤：${JSON.stringify(r)}`);
        }
      }
    }
  }

  // 疑似重複店家（C08）：同地址＋同座標只警告，合併需人工確認
  const placeKey = `${s.address || ""}|${s.lat},${s.lng}`;
  if (seenPlace.has(placeKey)) warn(`${tag} ${s.name} 疑似與 ${seenPlace.get(placeKey)} 為同一家店（同地址＋同座標），請人工確認是否合併`);
  else seenPlace.set(placeKey, `${s.id} ${s.name}`);

  // rarity / score 與公式一致（型別有問題時跳過，避免 NaN 比較失效）
  if (!typedOk || typeof s.score !== "number") continue;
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

  // 照片：本機檔或 .b64 至少要有一個；檔名格式限制（B02）
  if (s.photo) {
    if (!/^[A-Za-z0-9._-]+\.(webp|jpg|jpeg|png)$/.test(s.photo)) fail(`${tag} photo 檔名格式錯誤：${s.photo}`);
    else {
      const bin = join(ROOT, "images", s.photo);
      const b64 = bin + ".b64";
      if (!existsSync(bin) && !existsSync(b64)) fail(`${tag} 照片檔遺失：images/${s.photo}`);
    }
  }
  if (s.image_url) {
    try {
      const u = new URL(s.image_url);
      if (u.protocol !== "https:") fail(`${tag} image_url 不是 https：${s.image_url}`);
    } catch {
      fail(`${tag} image_url 格式錯誤：${s.image_url}`);
    }
  }
}

// manifest 統計一致性
for (const r of ["R", "SR", "SSR", "UR"]) {
  if (manifest.rarityCounts && manifest.rarityCounts[r] !== counts[r]) {
    fail(`manifest.rarityCounts.${r}=${manifest.rarityCounts[r]}，目錄實際 ${counts[r]}`);
  }
}
if (manifest.cityCounts) {
  for (const [c, n] of Object.entries(manifest.cityCounts)) {
    if ((cityCounts[c] || 0) !== n) fail(`manifest.cityCounts.${c}=${n}，目錄實際 ${cityCounts[c] || 0}`);
  }
}
if (minRemainingDays !== Infinity && minRemainingDays < 7) {
  warn(`查核即將到期：最近到期只剩 ${minRemainingDays} 天，請安排每週更新刷新 checked_date`);
}

for (const w of warnings) console.log("WARN:", w);
console.log(`驗證完成：${shops.length} 間，R ${counts.R}／SR ${counts.SR}／SSR ${counts.SSR}／UR ${counts.UR}`);
if (errors.length > 0) {
  for (const e of errors) console.error("ERROR:", e);
  console.error(`驗證失敗：${errors.length} 個錯誤，部署中止。`);
  process.exit(1);
}
console.log("驗證通過 ✅");
