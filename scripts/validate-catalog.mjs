#!/usr/bin/env node
/* 目錄驗證：跑在 GitHub Actions（push / PR）與 Cloudflare Pages 建置時。
 * 失敗 → exit 1 → Pages 建置失敗，舊版繼續跑。
 * 檢查：JSON 正確、店家數與 manifest.count 一致、manifest 統計一致、
 * 上一版目錄檔存在且可載入（P0-2：previous 不能是空殼）、
 * 單店檢查與稀有度公式重算全部共用 scripts/catalog-schema.mjs（與前端同一份）。
 * 警告（不失敗）：疑似重複店家、查核即將到期（< 7 天）、hours 為 null 的店。
 * 用法：node scripts/validate-catalog.mjs
 */
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { validateCatalog, parseCalendarDate, CATALOG_FILE_RE } from "./catalog-schema.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const errors = [];
const warnings = [];
function fail(msg) { errors.push(msg); }
function warn(msg) { warnings.push(msg); }

const manifest = JSON.parse(readFileSync(join(ROOT, "data", "manifest.json"), "utf8"));
if (!manifest.catalog || typeof manifest.catalog !== "string") fail("manifest.json 缺少 catalog 欄位");
else if (!CATALOG_FILE_RE.test(manifest.catalog)) fail(`manifest.catalog 格式錯誤（應為 data/catalog.v<日期>[後綴].json）：${manifest.catalog}`);
if (!manifest.version || typeof manifest.version !== "string") fail("manifest.json 缺少 version 欄位");
if (manifest.previous !== undefined && manifest.previous !== null) {
  if (typeof manifest.previous !== "string") fail("manifest.previous 格式錯誤");
  else if (!CATALOG_FILE_RE.test(manifest.previous)) fail(`manifest.previous 格式錯誤：${manifest.previous}`);
  else if (manifest.previous === manifest.catalog) fail("manifest.previous 與 catalog 指向同一檔案，回退無效");
  else if (!existsSync(join(ROOT, manifest.previous))) fail(`manifest.previous 指向的檔案不存在：${manifest.previous}`);
  if (manifest.previousVersion !== undefined && typeof manifest.previousVersion !== "string") {
    fail("manifest.previousVersion 格式錯誤");
  }
}
const catalogPath = join(ROOT, manifest.catalog);
if (!existsSync(catalogPath)) fail(`目錄檔不存在：${manifest.catalog}`);

let shops = [];
try {
  shops = JSON.parse(readFileSync(catalogPath, "utf8"));
} catch (e) {
  fail(`目錄 JSON 解析失敗：${e.message}`);
}
if (Array.isArray(shops)) {
  const v = validateCatalog(shops);
  for (const e of v.errors) fail(e);
  for (const w of v.warnings) warn(w);
  if (manifest.count !== shops.length) fail(`manifest.count=${manifest.count} 與目錄 ${shops.length} 不符`);
  // manifest 統計一致性
  for (const r of ["R", "SR", "SSR", "UR"]) {
    if (manifest.rarityCounts && manifest.rarityCounts[r] !== v.counts[r]) {
      fail(`manifest.rarityCounts.${r}=${manifest.rarityCounts[r]}，目錄實際 ${v.counts[r]}`);
    }
  }
  if (manifest.cityCounts) {
    for (const [c, n] of Object.entries(manifest.cityCounts)) {
      if ((v.cityCounts[c] || 0) !== n) fail(`manifest.cityCounts.${c}=${n}，目錄實際 ${v.cityCounts[c] || 0}`);
    }
  }
  // 照片：本機檔或 .b64 至少要有一個（瀏覽器驗不到檔案系統，留在這裡檢查）
  for (const s of shops) {
    if (!s.photo) continue;
    const bin = join(ROOT, "images", s.photo);
    if (!existsSync(bin) && !existsSync(bin + ".b64")) fail(`${s.id} 照片檔遺失：images/${s.photo}`);
  }
  // 查核到期提醒
  const todayUtc = Date.parse(new Date().toISOString().slice(0, 10) + "T00:00:00Z");
  let minRemainingDays = Infinity;
  for (const s of shops) {
    const checked = parseCalendarDate(s.checked_date);
    if (!Number.isFinite(checked)) continue;
    if (checked > todayUtc) warn(`${s.id} ${s.name} checked_date 在未來：${s.checked_date}`);
    const remaining = Math.floor((checked + 30 * 86400000 - todayUtc) / 86400000);
    if (remaining < minRemainingDays) minRemainingDays = remaining;
  }
  if (minRemainingDays !== Infinity && minRemainingDays < 7) {
    warn(`查核即將到期：最近到期只剩 ${minRemainingDays} 天，請安排每週更新刷新 checked_date`);
  }
  console.log(`驗證完成：${shops.length} 間，R ${v.counts.R}／SR ${v.counts.SR}／SSR ${v.counts.SSR}／UR ${v.counts.UR}`);
} else if (shops.length === 0 || !Array.isArray(shops)) {
  fail("目錄不是陣列或為空");
}

// 上一版目錄（P0-2）：必須真的存在、可解析、通過同一份 schema 檢查，否則回退是空殼。
if (typeof manifest.previous === "string" && manifest.previous && manifest.previous !== manifest.catalog) {
  const prevPath = join(ROOT, manifest.previous);
  if (existsSync(prevPath)) {
    try {
      const prev = JSON.parse(readFileSync(prevPath, "utf8"));
      const pv = validateCatalog(prev);
      for (const e of pv.errors) fail(`上一版目錄 ${manifest.previous}：${e}`);
      for (const w of pv.warnings) warn(`上一版目錄 ${manifest.previous}：${w}`);
      if (pv.errors.length === 0) {
        console.log(`上一版目錄可載入：${manifest.previous}（${prev.length} 間，版本 ${manifest.previousVersion || "?" }）`);
      }
    } catch (e) {
      fail(`上一版目錄 ${manifest.previous} 解析失敗：${e.message}`);
    }
  }
}

for (const w of warnings) console.log("WARN:", w);
if (errors.length > 0) {
  for (const e of errors) console.error("ERROR:", e);
  console.error(`驗證失敗：${errors.length} 個錯誤，部署中止。`);
  process.exit(1);
}
console.log("驗證通過 ✅");
