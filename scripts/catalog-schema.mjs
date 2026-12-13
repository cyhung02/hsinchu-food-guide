/* 目錄 schema（前端 app.js 與 scripts/validate-catalog.mjs 共用，Codex P0-2）。
 * 純 JS、無 Node 依賴：瀏覽器用動態 import("./scripts/catalog-schema.mjs") 載入，
 * 驗證腳本用靜態 import。兩邊跑同一份 scoreRarity 與欄位檢查，
 * 目錄格式壞掉時前端不再只靠 isValidCatalog 的四項檢查就放行。
 */
export const RARITIES = ["R", "SR", "SSR", "UR"];
export const MEALS = ["breakfast", "lunch", "dinner"];
export const CITIES = ["新竹市", "竹北"];
export const MICHELIN = ["selected", "bib_gourmand", "starred"];
export const SHOP_ID_RE = /^shop-\d{3}$/;
export const CATALOG_FILE_RE = /^data\/catalog\.v\d+[a-z0-9-]*\.json$/;
export const PHOTO_RE = /^[A-Za-z0-9._-]+\.(webp|jpg|jpeg|png)$/;
export const CHECK_VALID_DAYS = 30;

const MICHELIN_SCORES = { selected: 1, bib_gourmand: 3, starred: 5 };

/* 稀有度計分公式（food-system/core/rarity.ts）。公式本身不可改；
 * validate-catalog.mjs 與 app.js（經此模組）都用同一份實作。 */
export function scoreRarity(input) {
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

export function parseCalendarDate(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return NaN;
  const t = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== date) return NaN;
  return t;
}

/* 時間解析（前端 app.js 與驗證腳本共用，單一來源——第三批修復前後端對 24:00 不一致）：
 * "HH:MM"，00:00–23:59；只有結束時間可傳 "24:00"（＝1440，午夜收尾），
 * 開門時間用 "24:00" 是非法的。app.js 的 parseTime 是同一份邏輯的副本
 *（app.js 是傳統 script，不能靜態 import；測試會斷言兩邊對同一組輸入回傳一致）。 */
export function parseTime(time, { allow24 = false } = {}) {
  if (typeof time !== "string") return NaN;
  if (allow24 && time === "24:00") return 1440;
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) return NaN;
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
}

function isNonNegInt(v) { return Number.isInteger(v) && v >= 0; }
function isStringArray(v) { return Array.isArray(v) && v.every((x) => typeof x === "string"); }
/* M09：型別必須明確檢查，不能只靠正規表達式或 truthiness——RegExp.test 會對
 * 非字串做隱式轉換（id: ["shop-001"] 會通過），字串 "false" 在條件式裡又是
 * truthy（coord_estimated: "false" 會被當成約略位置）。 */

/* 單一店家檢查。回傳錯誤字串陣列（空陣列＝通過）。
 * 不檢查照片檔是否存在（瀏覽器無法檢查檔案系統；那部分留在 validate-catalog.mjs）。 */
export function validateShopEntry(s) {
  const errors = [];
  const tag = (s && typeof s.id === "string" && s.id) || "(無 id)";
  if (!s || typeof s !== "object" || Array.isArray(s)) return [`${tag} 不是物件`];
  // id 必須先是字串，才驗格式；陣列、數字等非字串一律拒絕。
  if (typeof s.id !== "string" || !SHOP_ID_RE.test(s.id)) { errors.push(`${tag} id 格式錯誤（應為 shop-XXX 字串）：${JSON.stringify(s.id)}`); }
  for (const f of ["name", "city", "cuisine", "address", "lat", "lng", "rarity", "score", "meal_tags", "checked_date"]) {
    if (s[f] === undefined || s[f] === null || s[f] === "") errors.push(`${tag} 缺少欄位：${f}`);
  }
  // 字串欄位必須真的是字串（name: 5 這類數字要拒絕，不能只檢查「有沒有值」）。
  for (const f of ["name", "city", "cuisine", "address"]) {
    if (s[f] !== undefined && s[f] !== null && typeof s[f] !== "string") errors.push(`${tag} ${f} 應為字串：${JSON.stringify(s[f])}`);
  }
  for (const f of ["district", "hours_text", "branch", "heat", "notes", "rating_source"]) {
    if (s[f] !== undefined && s[f] !== null && typeof s[f] !== "string") errors.push(`${tag} ${f} 應為字串：${JSON.stringify(s[f])}`);
  }
  // 布林欄位必須真的是布林值；字串 "false" 是 truthy，絕不能當成 false 用。
  for (const f of ["coord_estimated", "drawPaused"]) {
    if (s[f] !== undefined && s[f] !== null && typeof s[f] !== "boolean") errors.push(`${tag} ${f} 應為布林值：${JSON.stringify(s[f])}`);
  }
  if (s.photo !== undefined && s.photo !== null && typeof s.photo !== "string") errors.push(`${tag} photo 應為字串：${JSON.stringify(s.photo)}`);
  if (s.image_url !== undefined && s.image_url !== null && typeof s.image_url !== "string") errors.push(`${tag} image_url 應為字串：${JSON.stringify(s.image_url)}`);
  if (s.source_links !== undefined && s.source_links !== null && !isStringArray(s.source_links)) errors.push(`${tag} source_links 應為字串陣列`);
  if (typeof s.lat !== "number" || typeof s.lng !== "number" || s.lat < 22 || s.lat > 26 || s.lng < 118 || s.lng > 123) {
    errors.push(`${tag} 座標異常：${s.lat}, ${s.lng}`);
  }
  if (s.city !== undefined && !CITIES.includes(s.city)) errors.push(`${tag} 城市不合法：${s.city}`);
  if (!Array.isArray(s.meal_tags) || s.meal_tags.length === 0) errors.push(`${tag} meal_tags 為空`);
  else if (!s.meal_tags.every((m) => MEALS.includes(m))) errors.push(`${tag} meal_tags 有不合法餐別：${s.meal_tags.join(",")}`);
  if (typeof s.score !== "number" || !Number.isFinite(s.score) || s.score < 0 || s.score > 100) {
    errors.push(`${tag} score 格式錯誤：${JSON.stringify(s.score)}`);
  }
  if (!Number.isFinite(parseCalendarDate(s.checked_date))) {
    errors.push(`${tag} checked_date 不是真實日期：${s.checked_date}`);
  }
  if (!RARITIES.includes(s.rarity)) { errors.push(`${tag} 稀有度異常：${s.rarity}`); return errors; }

  let typedOk = true;
  for (const [f, v] of [["evidence_authors", s.evidence_authors], ["evidence_platforms", s.evidence_platforms]]) {
    if (v !== undefined && v !== null && !isNonNegInt(v)) { errors.push(`${tag} ${f} 應為非負整數：${JSON.stringify(v)}`); typedOk = false; }
  }
  for (const f of ["ptt_push", "ptt_boo"]) {
    if (s[f] !== undefined && s[f] !== null && !isNonNegInt(s[f])) { errors.push(`${tag} ${f} 應為非負整數：${JSON.stringify(s[f])}`); typedOk = false; }
  }
  if (s.rating !== undefined && s.rating !== null && (typeof s.rating !== "number" || s.rating < 0 || s.rating > 5)) {
    errors.push(`${tag} rating 應為 0–5 的數字：${JSON.stringify(s.rating)}`); typedOk = false;
  }
  if (s.rating_count !== undefined && s.rating_count !== null && !isNonNegInt(s.rating_count)) {
    errors.push(`${tag} rating_count 應為非負整數：${JSON.stringify(s.rating_count)}`); typedOk = false;
  }
  if (s.michelin !== undefined && s.michelin !== null && !MICHELIN.includes(s.michelin)) {
    errors.push(`${tag} michelin 欄位不合法：${JSON.stringify(s.michelin)}`); typedOk = false;
  }
  for (const f of ["must_order", "push_points", "boo_points"]) {
    if (s[f] !== undefined && s[f] !== null && !isStringArray(s[f])) {
      errors.push(`${tag} ${f} 應為字串陣列`); typedOk = false;
    }
  }

  if (s.hours === null || s.hours === undefined) {
    // 沒有營業時間的店永遠抽不到：驗證腳本只警告，前端載入時視為可載入（舊資料相容）
  } else if (typeof s.hours !== "object" || Array.isArray(s.hours)) {
    errors.push(`${tag} hours 格式錯誤`);
  } else {
    for (let d = 0; d <= 6; d++) {
      const h = s.hours[String(d)];
      if (h === undefined) { errors.push(`${tag} hours 缺少星期 ${d}`); continue; }
      if (h === "closed") continue;
      if (!Array.isArray(h) || h.length === 0) { errors.push(`${tag} hours 星期 ${d} 格式錯誤`); continue; }
      for (const r of h) {
        // 先確認 r 是物件再讀欄位（L-R04）：[null] 這類非法值要回傳 errors，
        // 不能在 r.opens 上拋 TypeError。
        if (!r || typeof r !== "object") {
          errors.push(`${tag} hours 星期 ${d} 時間格式錯誤：${JSON.stringify(r)}`);
          continue;
        }
        // 結束時間可用 "24:00"（午夜收尾），開門時間不行；開關時間相同是含糊資料（例 00:00–00:00），拒絕。
        const o = parseTime(r.opens);
        const c = parseTime(r.closes, { allow24: true });
        if (!Number.isFinite(o) || !Number.isFinite(c)) {
          errors.push(`${tag} hours 星期 ${d} 時間格式錯誤：${JSON.stringify(r)}`);
        } else if (o === c) {
          errors.push(`${tag} hours 星期 ${d} 開關時間相同（${r.opens}–${r.closes}），請寫 closed 或正確時段`);
        }
      }
    }
  }

  if (s.photo && !PHOTO_RE.test(s.photo)) errors.push(`${tag} photo 檔名格式錯誤：${s.photo}`);
  if (s.image_url) {
    try {
      const u = new URL(s.image_url);
      if (u.protocol !== "https:") errors.push(`${tag} image_url 不是 https：${s.image_url}`);
    } catch {
      errors.push(`${tag} image_url 格式錯誤：${s.image_url}`);
    }
  }

  // rarity / score 與公式一致（型別有問題時跳過，避免 NaN 比較失效）
  if (!typedOk || typeof s.score !== "number") return errors;
  const r = scoreRarity({
    evidenceAuthors: s.evidence_authors ?? 0,
    evidencePlatforms: s.evidence_platforms ?? 0,
    rating: s.rating ?? null,
    ratingCount: s.rating_count ?? null,
    pttPush: s.ptt_push ?? null,
    pttBoo: s.ptt_boo ?? null,
    michelin: s.michelin ?? null,
  });
  if (Number.isNaN(r.total)) { errors.push(`${tag} 公式算出 NaN（檢查 michelin／evidence 欄位）`); return errors; }
  if (r.rarity !== s.rarity) errors.push(`${tag} ${s.name}：rarity 目錄寫 ${s.rarity}，公式重算 ${r.rarity}`);
  const calcScore = Math.round(r.total * 10) / 10;
  if (Math.abs(calcScore - s.score) > 0.06) errors.push(`${tag} ${s.name}：score 目錄寫 ${s.score}，公式重算 ${calcScore}`);
  return errors;
}

/* 整份目錄檢查。回傳 { errors, warnings, counts, cityCounts }。
 * counts 含 total；warnings 含疑似重複店家（同地址＋同座標）與無營業時間提醒。 */
export function validateCatalog(shops) {
  const errors = [];
  const warnings = [];
  const counts = { R: 0, SR: 0, SSR: 0, UR: 0, total: 0 };
  const cityCounts = {};
  if (!Array.isArray(shops)) return { errors: ["目錄不是陣列"], warnings, counts, cityCounts };
  if (shops.length === 0) return { errors: ["目錄是空陣列"], warnings, counts, cityCounts };
  const seen = new Set();
  const seenPlace = new Map();
  for (const s of shops) {
    const tag = (s && typeof s.id === "string" && s.id) || "(無 id)";
    if (!s || typeof s !== "object") { errors.push(`${tag} 不是物件`); continue; }
    if (seen.has(s.id)) errors.push(`id 重複：${s.id}`);
    seen.add(s.id);
    errors.push(...validateShopEntry(s));
    if (RARITIES.includes(s.rarity)) counts[s.rarity]++;
    if (typeof s.city === "string") cityCounts[s.city] = (cityCounts[s.city] || 0) + 1;
    if (s.hours === null || s.hours === undefined) warnings.push(`${tag} ${s.name} 沒有營業時間，永遠抽不到`);
    const placeKey = `${s.address || ""}|${s.lat},${s.lng}`;
    if (seenPlace.has(placeKey)) {
      warnings.push(`${tag} ${s.name} 疑似與 ${seenPlace.get(placeKey)} 為同一家店（同地址＋同座標），請人工確認是否合併`);
    } else seenPlace.set(placeKey, `${s.id} ${s.name}`);
  }
  counts.total = shops.length;
  return { errors, warnings, counts, cityCounts };
}
