/* 新竹美食圖鑑 — 靜態版
 * 抽卡／保底／資格規則移植自 food-system/core/（draw.ts、eligibility.ts）。
 * 個人進度只存在瀏覽器 localStorage，附雙備份與匯出／匯入。
 */
"use strict";

const MANIFEST_URL = "data/manifest.json";
const FALLBACK_CATALOG = "data/catalog.v20261213.json";
const SCHEMA_VERSION = 2;
const SAVE_KEY = "hsinchu-food-guide:v2";
const BACKUP_KEY = "hsinchu-food-guide:v2:backup";
const MAX_DRAWS_PER_MEAL = 2;
const PITY_TRIGGER = 4;
const IMPORT_MAX_BYTES = 5 * 1024 * 1024;
const DRAWS_KEEP_DAYS = 90;
const DRAWS_MAX = 200;
const FETCH_TIMEOUT_MS = 8000;
const MEALS_LIST = ["breakfast", "lunch", "dinner"];
const CITIES = ["新竹市", "竹北"];

const MEALS = {
  breakfast: { label: "早餐", emoji: "🌅", def: "08:30", times: ["06:30", "07:00", "07:30", "08:00", "08:30", "09:00", "09:30", "10:00", "10:30"] },
  lunch: { label: "午餐", emoji: "☀️", def: "12:30", times: ["11:00", "11:30", "12:00", "12:30", "13:00", "13:30", "14:00", "14:30"] },
  dinner: { label: "晚餐", emoji: "🌙", def: "18:30", times: ["17:00", "17:30", "18:00", "18:30", "19:00", "19:30", "20:00", "20:30"] },
};
const RARITIES = ["R", "SR", "SSR", "UR"];
const RARITY_COLOR = { R: "#8a8a8a", SR: "#0e9f8a", SSR: "#7c3aed", UR: "#e8b93c" };

let shops = [];
let manifest = null;
let shopById = new Map();
let map = null;
let markerLayer = null;
let currentMeal = "breakfast";
let appReady = false;
let storageAvailable = true;
let lastGoodMainRaw = null;

/* ---------- 儲存轉接層（A02：localStorage 被封鎖時降級為記憶體暫存） ---------- */
const store = (() => {
  const mem = new Map();
  let available = true;
  try {
    const probe = "__hfg_probe__";
    localStorage.setItem(probe, "1");
    localStorage.removeItem(probe);
  } catch {
    available = false;
  }
  storageAvailable = available;
  return {
    available: () => available,
    get(key) {
      try {
        return available ? localStorage.getItem(key) : (mem.has(key) ? mem.get(key) : null);
      } catch {
        return mem.has(key) ? mem.get(key) : null;
      }
    },
    set(key, value) {
      try {
        if (available) localStorage.setItem(key, value);
        else mem.set(key, value);
        return { ok: true };
      } catch (e) {
        return { ok: false, reason: e && e.name === "QuotaExceededError" ? "quota" : "unavailable" };
      }
    },
    remove(key) {
      try {
        if (available) localStorage.removeItem(key);
        else mem.delete(key);
        return { ok: true };
      } catch {
        return { ok: false, reason: "unavailable" };
      }
    },
  };
})();

/* 全站錯誤橫幅（所有分頁都看得到；E03）。
 * 警告分種類：匯出成功這類操作只可清除「儲存」類警告，不可清掉「目錄載入失敗」
 * 這種仍有效的警告。 */
let warningKind = null;
function globalError(text, kind = null) {
  const el = document.getElementById("global-error");
  if (!el) return;
  if (!text) {
    el.hidden = true;
    el.textContent = "";
    warningKind = null;
    return;
  }
  el.hidden = false;
  el.textContent = text;
  warningKind = kind;
}
function clearWarning(kind) {
  if (warningKind === kind) globalError("");
}

/* ---------- 台北時間 ---------- */
const taipeiFmt = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});
function taipeiParts(date) {
  const p = {};
  for (const { type, value } of taipeiFmt.formatToParts(date)) p[type] = value;
  return p;
}
function taipeiToday(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  const p = taipeiParts(d);
  return `${p.year}-${p.month}-${p.day}`;
}

/* ---------- 亂數：crypto.getRandomValues ---------- */
function cryptoRandom() {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return a[0] / 4294967296;
}

/* ---------- draw.ts 移植 ---------- */
const BASE_WEIGHTS = { R: 55, SR: 30, SSR: 12, UR: 3 };
function drawCard(candidates, pityCount, random) {
  if (candidates.length === 0) return { card: null, pityCount };
  const pools = { R: [], SR: [], SSR: [], UR: [] };
  for (const c of candidates) pools[c.rarity].push(c);
  const forceHigh = pityCount >= PITY_TRIGGER && pools.SSR.length + pools.UR.length >= 3;
  const lowR = !forceHigh && pools.R.length > 0 ? BASE_WEIGHTS.R : 0;
  const lowSR = !forceHigh && pools.SR.length > 0 ? BASE_WEIGHTS.SR : 0;
  const lowTotal = lowR + lowSR;
  const fullWeight = 300;
  const ssr = BASE_WEIGHTS.SSR * Math.min(pools.SSR.length, 3);
  const ur = BASE_WEIGHTS.UR * Math.min(pools.UR.length, 3);
  const remaining = fullWeight - ssr - ur;
  const weights = {
    R: remaining * lowR,
    SR: remaining * lowSR,
    SSR: ssr * (lowTotal || 1),
    UR: ur * (lowTotal || 1),
  };
  const totalWeight = lowTotal === 0 ? ssr + ur : fullWeight * lowTotal;
  const roll = random();
  let cumulative = 0;
  const rarity = RARITIES.find((level) => {
    cumulative += weights[level];
    return roll < cumulative / totalWeight;
  });
  if (rarity === undefined || roll < 0) throw new RangeError("Random values must be in [0, 1).");
  const pool = pools[rarity];
  const card = pool[Math.floor(random() * pool.length)];
  if (card === undefined) throw new RangeError("Random values must be in [0, 1).");
  const nextLow = pityCount < PITY_TRIGGER ? pityCount + 1 : pityCount;
  return { card, pityCount: rarity === "SSR" || rarity === "UR" ? 0 : nextLow };
}

/* ---------- eligibility.ts 移植 ---------- */
const MEAL_WINDOWS = { breakfast: [360, 660], lunch: [660, 900], dinner: [1020, 1260] };
const MINUTES_PER_DAY = 1440;
const MS_PER_DAY = 86400000;
function parseCalendarDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return NaN;
  const t = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== date) return NaN;
  return t;
}
function parseTime(time) {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) return NaN;
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
}
function getDayHours(weekly, timestamp) {
  const date = new Date(timestamp);
  return weekly?.[date.getUTCDay()] ?? [];
}
function toRanges(hours, offset) {
  if (hours === "closed" || !hours) return [];
  const ranges = [];
  for (const { opens, closes } of hours) {
    const start = parseTime(opens);
    const end = closes === "24:00" ? MINUTES_PER_DAY : parseTime(closes);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start === end) continue;
    ranges.push([offset + start, offset + end + (end < start ? MINUTES_PER_DAY : 0)]);
  }
  return ranges;
}
function checkEligibility(shop, meal, arrival) {
  if (!Number.isFinite(arrival.getTime())) return { eligible: false, reason: "invalid_arrival" };
  if (shop.drawPaused) return { eligible: false, reason: "paused" };
  if (!shop.meal_tags.includes(meal)) return { eligible: false, reason: "meal_tag_mismatch" };
  const local = taipeiParts(arrival);
  const arrivalMinute = Number(local.hour) * 60 + Number(local.minute)
    + (Number(local.second) * 1000 + arrival.getUTCMilliseconds()) / 60000;
  const arrivalDay = parseCalendarDate(`${local.year}-${local.month}-${local.day}`);
  if (!Number.isFinite(arrivalDay) || !Number.isFinite(arrivalMinute)) return { eligible: false, reason: "invalid_arrival" };
  const [mealStart, mealEnd] = MEAL_WINDOWS[meal];
  if (arrivalMinute < mealStart || arrivalMinute >= mealEnd) return { eligible: false, reason: "outside_meal_window" };
  const checkedDay = shop.checked_date == null ? NaN : parseCalendarDate(shop.checked_date);
  if (!Number.isFinite(checkedDay) || checkedDay > arrivalDay) return { eligible: false, reason: "invalid_check_date" };
  if (arrivalDay - checkedDay > 30 * MS_PER_DAY) return { eligible: false, reason: "verification_expired" };
  // 目錄裡的 hours 就是週營業時間表本身（key "0"=週日 … "6"=週六），
  // 不是 { weekly } 包裝；Space 版是在 actions.ts 包裝後才傳入。
  const weekly = shop.hours;
  if (weekly === null || weekly === undefined) return { eligible: false, reason: "hours_unknown" };
  const today = getDayHours(weekly, arrivalDay);
  if (today === "closed") return { eligible: false, reason: "closed" };
  const yesterday = getDayHours(weekly, arrivalDay - MS_PER_DAY);
  const ranges = [...toRanges(yesterday, -MINUTES_PER_DAY), ...toRanges(today, 0)]
    .sort(([a], [b]) => a - b);
  if (ranges.length === 0) return { eligible: false, reason: "closed" };
  let openUntil = arrivalMinute;
  for (const [start, end] of ranges) {
    if (start > openUntil) break;
    openUntil = Math.max(openUntil, end);
    if (openUntil >= arrivalMinute + 30) return { eligible: true, reason: null };
  }
  return { eligible: false, reason: openUntil > arrivalMinute ? "insufficient_open_time" : "outside_hours" };
}
const REASON_TEXT = {
  paused: "暫停抽卡", meal_tag_mismatch: "這一餐沒賣", outside_meal_window: "不在用餐時段",
  invalid_check_date: "查核日期異常", verification_expired: "查核已過期（30 天有效，等每週更新）",
  hours_unknown: "營業時間未知", closed: "今天公休", outside_hours: "這個時間沒開",
  insufficient_open_time: "抵達後開不到 30 分鐘",
  invalid_arrival: "抵達時間異常",
};

/* ---------- 存檔（schema v2，嚴格驗證＋雙備份） ----------
 * 未正式 release，schema 可直接改版，不需舊版遷移。
 * v1 存檔／匯出檔與 v2 不相容是刻意的（使用者 2026-12-13 確認），不要補遷移。
 * 寫入流程：產生 next → 完整驗證 → 寫入主檔 → 讀回確認 → 才輪轉備份（A01）。
 * 任何寫入失敗都回傳 { ok, reason }，呼叫端不得顯示成功（A03）。
 * 未知店家 ID 予以保留（只在顯示時過濾）：目錄回退到舊版時若丟棄新店家的
 * 收藏／抽卡紀錄，之後寫入會造成永久遺失。
 */
function defaultSave() {
  return {
    schemaVersion: SCHEMA_VERSION, revision: 0, updatedAt: new Date().toISOString(),
    favorites: [], collections: {},
    pity: { breakfast: 0, lunch: 0, dinner: 0 },
    draws: [], lastExportedAt: null,
  };
}
function pruneDraws(draws) {
  const cutoff = taipeiToday(-DRAWS_KEEP_DAYS);
  const kept = draws.filter((d) => d.mealDate >= cutoff);
  kept.sort((a, b) => (`${a.mealDate}${a.meal}${a.slot}`).localeCompare(`${b.mealDate}${b.meal}${b.slot}`));
  return kept.slice(-DRAWS_MAX);
}
/* 嚴格驗證：結構損壞回傳 null（整份拒收，改讀備份）；單筆異常則丟棄該筆並記錄原因（A04、A06）。
 * shopIds 為 null 時（目錄尚未載入）只檢查型別、不過濾店家 ID，讓匯出仍能保住原始進度（A05）。 */
function validateSave(raw, shopIds) {
  let d;
  try { d = JSON.parse(raw); } catch { return null; }
  if (!d || typeof d !== "object" || Array.isArray(d)) return null;
  if (d.schemaVersion !== SCHEMA_VERSION) return null;
  if (!Array.isArray(d.favorites) || !d.collections || typeof d.collections !== "object" || Array.isArray(d.collections)) return null;
  if (!d.pity || typeof d.pity !== "object" || !Array.isArray(d.draws)) return null;
  if (d.revision !== undefined && (!Number.isInteger(d.revision) || d.revision < 0)) return null;
  if (d.updatedAt !== undefined && typeof d.updatedAt !== "string") return null;
  if (d.lastExportedAt !== undefined && d.lastExportedAt !== null
    && (typeof d.lastExportedAt !== "string" || Number.isNaN(Date.parse(d.lastExportedAt)))) return null;

  const clean = defaultSave();
  const dropped = [];
  clean.revision = Number.isInteger(d.revision) ? d.revision : 0;
  clean.updatedAt = typeof d.updatedAt === "string" ? d.updatedAt : clean.updatedAt;
  clean.lastExportedAt = typeof d.lastExportedAt === "string" ? d.lastExportedAt : null;

  const checkId = shopIds ? (id) => typeof id === "string" && shopIds.has(id) : (id) => typeof id === "string";
  clean.favorites = [...new Set(d.favorites.filter(checkId))];
  if (clean.favorites.length !== d.favorites.length) dropped.push("收藏");

  const today = taipeiToday();
  for (const [id, v] of Object.entries(d.collections)) {
    if (!checkId(id) || !v || typeof v !== "object") { dropped.push("圖鑑"); continue; }
    if (!RARITIES.includes(v.rarityAtDraw)) { dropped.push("圖鑑"); continue; }
    if (typeof v.firstDrawnOn !== "string" || !Number.isFinite(parseCalendarDate(v.firstDrawnOn)) || v.firstDrawnOn > today) { dropped.push("圖鑑"); continue; }
    clean.collections[id] = { firstDrawnOn: v.firstDrawnOn, rarityAtDraw: v.rarityAtDraw };
  }
  for (const m of MEALS_LIST) {
    const n = d.pity[m];
    clean.pity[m] = Number.isInteger(n) && n >= 0 && n <= PITY_TRIGGER ? n : 0;
    if (clean.pity[m] !== n) dropped.push("保底");
  }

  const seenSlot = new Set();
  const seenShopPerMealDay = new Set();
  const perDayMealCount = new Map();
  for (const dr of d.draws) {
    const bad = () => { dropped.push("抽卡紀錄"); };
    if (!dr || typeof dr !== "object") { bad(); continue; }
    if (!checkId(dr.shopId)) { bad(); continue; }
    if (!MEALS_LIST.includes(dr.meal)) { bad(); continue; }
    if (!RARITIES.includes(dr.rarityAtDraw)) { bad(); continue; }
    if (typeof dr.mealDate !== "string" || !Number.isFinite(parseCalendarDate(dr.mealDate)) || dr.mealDate > today) { bad(); continue; }
    if (dr.slot !== 1 && dr.slot !== 2) { bad(); continue; }
    const slotKey = `${dr.mealDate}|${dr.meal}|${dr.slot}`;
    if (seenSlot.has(slotKey)) { bad(); continue; }
    const shopKey = `${dr.mealDate}|${dr.meal}|${dr.shopId}`;
    if (seenShopPerMealDay.has(shopKey)) { bad(); continue; }
    const countKey = `${dr.mealDate}|${dr.meal}`;
    const n = (perDayMealCount.get(countKey) || 0) + 1;
    if (n > MAX_DRAWS_PER_MEAL) { bad(); continue; }
    if (dr.cityFilter !== undefined && dr.cityFilter !== "" && !CITIES.includes(dr.cityFilter)) { bad(); continue; }
    if (dr.arrival !== undefined && dr.arrival !== "" && !Number.isFinite(parseTime(dr.arrival))) { bad(); continue; }
    seenSlot.add(slotKey);
    seenShopPerMealDay.add(shopKey);
    perDayMealCount.set(countKey, n);
    clean.draws.push({
      mealDate: dr.mealDate, meal: dr.meal, slot: dr.slot,
      shopId: dr.shopId, rarityAtDraw: dr.rarityAtDraw,
      cityFilter: dr.cityFilter || "", arrival: dr.arrival || "",
    });
  }
  clean.draws = pruneDraws(clean.draws);
  return { save: clean, dropped: [...new Set(dropped)] };
}
let save = defaultSave();
let saveLoaded = false; // loadSave() 跑過才為 true；跑之前禁止匯出／清除，避免空白存檔覆蓋原進度
function loadSave() {
  for (const key of [SAVE_KEY, BACKUP_KEY]) {
    const raw = store.get(key);
    if (!raw) continue;
    const result = validateSave(raw, null);
    if (result) {
      save = result.save;
      lastGoodMainRaw = raw;
      saveLoaded = true;
      if (key === BACKUP_KEY) {
        saveMsg("主存檔損壞，已從備份還原。建議重新匯出備份。");
        // 從備份恢復後優先修復主檔（A01）；修不好就明說，不要靜悄悄爛掉。
        const repaired = store.set(SAVE_KEY, raw);
        if (!repaired.ok) globalError("⚠️ 備份已還原，但主存檔寫回失敗，請立刻匯出 JSON 備份保存進度。", "storage");
      }
      if (result.dropped.length) saveMsg(`已清理異常資料（${result.dropped.join("、")}）。`);
      return true;
    }
  }
  save = defaultSave();
  // 讀不到任何有效存檔：同步清空上一次有效主檔的快取，否則跨分頁清除後，
  // 本分頁下次寫入會把已刪除的舊備份復活。
  lastGoodMainRaw = null;
  saveLoaded = true;
  return false;
}
/* 寫入 next（預設為目前 save）：先驗證、再寫主檔、讀回確認、最後才輪轉備份（A01、A03）。
 * 驗證時不過濾店家 ID（傳 null）：目錄回退舊版時，未知 ID 的紀錄要保留，
 * 否則寫入後會永久遺失；顯示時本來就會過濾未知店家。
 * 若主檔在別處被刪（另一分頁清除、瀏覽器清除資料），不要把記憶體裡的舊進度
 * 寫回去復活它：直接拒絕，交給 storage 事件同步清除後的狀態。 */
function persistSave(next = save) {
  const raw = JSON.stringify(next);
  const check = validateSave(raw, null);
  if (!check) return { ok: false, reason: "invalid" };
  const cleaned = check.save;
  cleaned.revision = (Number.isInteger(next.revision) ? next.revision : 0) + 1;
  cleaned.updatedAt = new Date().toISOString();
  const cleanedRaw = JSON.stringify(cleaned);
  const prevGood = lastGoodMainRaw;
  if (prevGood !== null && store.get(SAVE_KEY) === null) {
    // 不要清掉 lastGoodMainRaw：它是「記憶體裡的進度已過期」的標記，清掉後
    // 下一次寫入就會把舊進度寫回去復活。保留標記，直到 storage 事件或重載同步狀態。
    return { ok: false, reason: "cleared" };
  }
  const w = store.set(SAVE_KEY, cleanedRaw);
  if (!w.ok) return w;
  if (store.get(SAVE_KEY) !== cleanedRaw) return { ok: false, reason: "verify" };
  let backupOk = true;
  if (prevGood && prevGood !== cleanedRaw) {
    // 備份寫入失敗不能靜悄悄當成功（容量不足時主檔已存、備份沒存）。
    backupOk = store.set(BACKUP_KEY, prevGood).ok;
  }
  lastGoodMainRaw = cleanedRaw;
  save = cleaned;
  return { ok: true, backupOk };
}
/* 依寫入結果顯示訊息：失敗時絕對不顯示成功（A03）。
 * 記憶體降級模式下不要清掉儲存警告：進度只是暫存，成功寫入記憶體不代表安全。 */
function persistOrReport(next, okMsg) {
  const r = persistSave(next);
  if (r.ok) {
    if (r.backupOk === false) {
      globalError("⚠️ 主存檔已儲存，但備份寫入失敗（可能是儲存空間不足）。請到「存檔」分頁匯出 JSON 備份。", "storage");
      saveMsg("⚠️ 備份寫入失敗，請盡快匯出 JSON 備份。");
    } else {
      if (okMsg) saveMsg(okMsg);
      if (storageAvailable) clearWarning("storage");
    }
    return true;
  }
  const why = r.reason === "quota" ? "瀏覽器儲存空間不足" : r.reason === "invalid" ? "存檔內容驗證失敗" : r.reason === "cleared" ? "進度已在另一分頁清除" : "瀏覽器儲存不可用";
  globalError(`⚠️ 進度沒存下來（${why}）。請到「存檔」分頁匯出 JSON 備份，本次操作只暫存在這個分頁。`, "storage");
  saveMsg(`⚠️ 存檔寫入失敗（${why}），進度尚未保存。`);
  return false;
}
function saveMsg(t) {
  const el = document.getElementById("save-msg");
  if (el) el.textContent = t;
}
/* 主檔＋備份實際佔用的位元組數（A09：不再宣稱固定上限）。 */
function saveBytes() {
  const enc = new TextEncoder();
  const main = store.get(SAVE_KEY) || "";
  const backup = store.get(BACKUP_KEY) || "";
  return enc.encode(main).length + enc.encode(backup).length;
}

/* ---------- 資料載入（manifest → 上一版 → 寫死版本化檔案，三層回退；C01） ---------- */
async function fetchJson(url, timeoutMs = FETCH_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}
function isValidCatalog(data) {
  if (!Array.isArray(data) || data.length === 0) return false;
  return data.every((s) => s && typeof s === "object"
    && typeof s.id === "string" && typeof s.name === "string"
    && RARITIES.includes(s.rarity)
    && typeof s.score === "number" && Number.isFinite(s.score));
}
async function loadCatalog() {
  const candidates = [];
  let manifestData = null;
  try {
    const m = await fetchJson(MANIFEST_URL);
    if (!m || typeof m !== "object" || typeof m.catalog !== "string" || !m.catalog) {
      throw new Error("manifest 格式錯誤");
    }
    manifestData = m;
    candidates.push(m.catalog);
    if (typeof m.previous === "string" && m.previous && m.previous !== m.catalog) {
      candidates.push(m.previous);
    }
  } catch (e) {
    console.warn("manifest 載入失敗：", e);
  }
  if (!candidates.includes(FALLBACK_CATALOG)) candidates.push(FALLBACK_CATALOG);
  let lastErr = null;
  for (const url of candidates) {
    try {
      const data = await fetchJson(url);
      if (!isValidCatalog(data)) throw new Error("目錄內容格式錯誤");
      shops = data;
      manifest = manifestData || {
        version: "?", updatedAt: "?", count: shops.length,
        catalog: url, previous: null,
      };
      shopById = new Map(shops.map((s) => [s.id, s]));
      return { ok: true, usedUrl: url, fromFallback: !manifestData || url !== manifestData.catalog };
    } catch (e) {
      lastErr = e;
      console.warn("目錄載入失敗：", url, e);
    }
  }
  throw lastErr || new Error("目錄載入失敗");
}

/* ---------- 料理分類（篩選用） ---------- */
const CUISINE_RULES = [
  [/拉麵/, "拉麵"], [/燒肉|燒烤|串燒|居酒屋/, "燒肉串燒"], [/火鍋|鍋物/, "火鍋"], [/咖啡/, "咖啡"],
  [/甜點|冰店|豆花|麻糬|蛋糕|麵包|烘焙/, "甜點烘焙"], [/早餐|早午餐|蛋餅|飯糰|豆漿|小籠包|水煎包/, "早餐"],
  [/壽司|丼|日式/, "日式"], [/麵/, "麵食"], [/飯|米粉|粥|滷肉飯/, "飯食"],
  [/餃|包子|餛飩|鍋貼/, "餃子包子"], [/肉圓|小吃|滷味|鹽酥雞|臭豆腐/, "小吃"],
  [/義大利|義式/, "義式"], [/印度/, "印度"], [/美式|漢堡/, "美式"], [/韓式/, "韓式"],
];
const CUISINE_EMOJI = {
  "拉麵": "🍜", "燒肉串燒": "🥩", "火鍋": "🍲", "咖啡": "☕", "甜點烘焙": "🍰",
  "早餐": "🌅", "日式": "🍣", "麵食": "🍜", "飯食": "🍚", "餃子包子": "🥟",
  "小吃": "🍢", "義式": "🍝", "印度": "🍛", "美式": "🍔", "韓式": "🍗",
};
function cuisineCategory(cuisine) {
  for (const [re, label] of CUISINE_RULES) if (re.test(cuisine || "")) return label;
  return "其他";
}
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function photoFor(shop) {
  if (shop.photo) {
    if (!/^[A-Za-z0-9._-]+\.(webp|jpg|jpeg|png)$/.test(shop.photo)) return null;
    return `images/${shop.photo}`;
  }
  if (shop.image_url) {
    try {
      const u = new URL(shop.image_url);
      if (u.protocol !== "https:") return null;
      if (!/\.(webp|jpg|jpeg|png)(\?|#|$)/i.test(u.pathname)) return null;
      return shop.image_url;
    } catch {
      return null;
    }
  }
  return null;
}
function ratingText(shop) {
  if (shop.rating == null) return "尚無評分";
  const r = Number(shop.rating);
  if (!Number.isFinite(r)) return "尚無評分";
  const c = Number(shop.rating_count);
  const count = Number.isFinite(c) ? `（${Math.trunc(c)} 則）` : "";
  return `★ ${r}${count}`;
}
function mapsUrl(shop) {
  const u = new URL("https://www.google.com/maps/search/");
  u.searchParams.set("api", "1");
  if (shop.coord_estimated) {
    u.searchParams.set("query", `${shop.name} ${shop.address || ""}`);
  } else {
    u.searchParams.set("query", `${shop.lat},${shop.lng}`);
  }
  return u.toString();
}

/* ---------- 卡片 ---------- */
function cardHTML(shop) {
  const photo = photoFor(shop);
  const emoji = CUISINE_EMOJI[cuisineCategory(shop.cuisine)] || "🍽️";
  const img = photo
    ? `<img src="${esc(photo)}" alt="${esc(shop.name)}" loading="lazy" decoding="async" data-emoji="${esc(emoji)}">`
    : `<div class="no-photo">${esc(emoji)}</div>`;
  const got = save.collections[shop.id];
  const faved = save.favorites.includes(shop.id);
  const must = (shop.must_order || []).slice(0, 5).map((m) => `<span>${esc(m)}</span>`).join("");
  const push = (shop.push_points || []).slice(0, 3);
  const boo = (shop.boo_points || []).slice(0, 3);
  const rarity = RARITIES.includes(shop.rarity) ? shop.rarity : "R";
  const score = Number.isFinite(Number(shop.score)) ? Number(shop.score) : 0;
  return `<article class="card" data-id="${esc(shop.id)}">
    ${img}
    <div class="card-body">
      <h3>${esc(shop.name)}${got ? '<span class="got-badge">已抽到</span>' : ""}</h3>
      <div><span class="rarity ${rarity}">${rarity}</span><span class="score">${esc(score)} 分</span> · ${esc(ratingText(shop))}</div>
      <p class="meta">${esc(shop.city)} ${esc(shop.district || "")} · ${esc(shop.cuisine)}<br>${esc(shop.address || "")}${shop.coord_estimated ? "（位置約略）" : ""}<br>🕒 ${esc(shop.hours_text || "營業時間見店家公告")}</p>
      ${must ? `<div class="must">必點：${must}</div>` : ""}
      ${(push.length || boo.length) ? `<details><summary>網友怎麼說</summary>
        ${push.length ? `<div>👍 推：<ul>${push.map((p) => `<li>${esc(p)}</li>`).join("")}</ul></div>` : ""}
        ${boo.length ? `<div>👎 噓：<ul>${boo.map((p) => `<li>${esc(p)}</li>`).join("")}</ul></div>` : ""}
      </details>` : ""}
      <div class="card-actions">
        <button class="fav-btn ${faved ? "faved" : ""}" data-fav="${esc(shop.id)}" aria-pressed="${faved}">${faved ? "★ 已收藏" : "☆ 收藏"}</button>
        <a href="${esc(mapsUrl(shop))}" target="_blank" rel="noopener">📍 Google 地圖</a>
      </div>
    </div>
  </article>`;
}
/* 圖片載入失敗時換成料理 emoji 佔位（D06：集中在捕獲階段處理，不用 inline onerror） */
document.addEventListener("error", (e) => {
  const img = e.target;
  if (!img || img.tagName !== "IMG" || !img.dataset.emoji) return;
  const div = document.createElement("div");
  div.className = "no-photo";
  div.textContent = img.dataset.emoji;
  img.replaceWith(div);
}, true);
function getFilters() {
  return {
    q: (document.getElementById("q").value || "").trim().toLowerCase(),
    city: document.getElementById("f-city").value,
    meal: document.getElementById("f-meal").value,
    rarity: document.getElementById("f-rarity").value,
    cuisine: document.getElementById("f-cuisine").value,
  };
}
function filteredShops() {
  const f = getFilters();
  return shops.filter((s) => {
    if (f.city && s.city !== f.city) return false;
    if (f.meal && !s.meal_tags.includes(f.meal)) return false;
    if (f.rarity && s.rarity !== f.rarity) return false;
    if (f.cuisine && cuisineCategory(s.cuisine) !== f.cuisine) return false;
    if (f.q) {
      const hay = [s.name, s.cuisine, s.address, s.district, (s.must_order || []).join(" ")].join(" ").toLowerCase();
      if (!hay.includes(f.q)) return false;
    }
    return true;
  });
}
function renderCards(opts = {}) {
  const list = filteredShops();
  document.getElementById("count").textContent = `共 ${list.length} 間（全部 ${shops.length} 間）`;
  document.getElementById("cards").innerHTML = list.map(cardHTML).join("") || "<p>沒有符合的店，換個條件試試。</p>";
  renderMapMarkers(list, opts.refit !== false);
}

/* ---------- 地圖 ---------- */
function prefersReducedMotion() {
  return window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
function initMap() {
  const el = document.getElementById("map");
  const fallback = () => {
    el.innerHTML = '<p class="map-fallback">🗺️ 地圖暫時無法載入（地圖套件連不上），但下方店家卡片、抽卡、收藏都能正常使用。</p><p><button id="map-retry" class="btn">重新載入頁面</button></p>';
    document.getElementById("map-retry").addEventListener("click", () => location.reload());
  };
  if (typeof L === "undefined" || !el) {
    fallback();
    return false;
  }
  try {
    map = L.map("map").setView([24.8, 120.97], 12);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    }).addTo(map);
    markerLayer = L.layerGroup().addTo(map);
    document.getElementById("map").insertAdjacentHTML("afterend",
      '<p class="map-legend">● 顏色＝稀有度：灰 R · 綠 SR · 紫 SSR · 金 UR（點標記看店名）</p>');
    return true;
  } catch (e) {
    console.warn("地圖初始化失敗：", e);
    map = null;
    markerLayer = null;
    fallback();
    return false;
  }
}
function renderMapMarkers(list, refit = true) {
  if (!map || !markerLayer) return;
  markerLayer.clearLayers();
  for (const s of list) {
    const m = L.circleMarker([s.lat, s.lng], {
      radius: s.rarity === "UR" ? 10 : s.rarity === "SSR" ? 8 : 6,
      color: RARITY_COLOR[s.rarity], weight: 2, fillColor: RARITY_COLOR[s.rarity], fillOpacity: 0.7,
    });
    m.bindPopup(`<b>${esc(s.name)}</b><br>${esc(s.rarity)} · ${esc(Number.isFinite(Number(s.score)) ? Number(s.score) : 0)} 分 · ${esc(s.cuisine)}<br><a href="#" data-shop="${esc(s.id)}">看卡片 ↓</a>`);
    m.addTo(markerLayer);
  }
  if (refit && list.length > 0) {
    const bounds = L.latLngBounds(list.map((s) => [s.lat, s.lng]));
    map.fitBounds(bounds.pad(0.08));
  }
}
document.getElementById("map").addEventListener("click", (e) => {
  const a = e.target.closest("[data-shop]");
  if (!a) return;
  e.preventDefault();
  const id = a.dataset.shop;
  // 先在目前篩選結果裡找；找不到才清空篩選（E07：不要讓使用者失去瀏覽條件）。
  let card = document.querySelector(`.card[data-id="${CSS.escape(id)}"]`);
  if (!card) {
    document.getElementById("q").value = "";
    document.getElementById("f-city").value = "";
    document.getElementById("f-meal").value = "";
    document.getElementById("f-rarity").value = "";
    document.getElementById("f-cuisine").value = "";
    renderCards();
    card = document.querySelector(`.card[data-id="${CSS.escape(id)}"]`);
  }
  if (card) {
    card.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "center" });
    card.setAttribute("tabindex", "-1");
    card.focus({ preventScroll: true });
  }
});

/* 地圖收合（E06：手機上地圖不用一直佔 420px） */
document.getElementById("map-toggle").addEventListener("click", (e) => {
  const btn = e.currentTarget;
  const collapsed = document.body.classList.toggle("map-collapsed");
  btn.setAttribute("aria-expanded", String(!collapsed));
  btn.textContent = collapsed ? "🗺️ 展開地圖" : "🗺️ 收合地圖";
  if (!collapsed && map) setTimeout(() => map.invalidateSize(), 50);
});

/* ---------- 收藏切換（先確認存檔成功才更新畫面，A03；只更新按鈕，不重建卡片與地圖，D02） ---------- */
document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-fav]");
  if (!btn) return;
  const id = btn.dataset.fav;
  const has = save.favorites.includes(id);
  const nextFavs = has ? save.favorites.filter((x) => x !== id) : [...save.favorites, id];
  if (!persistOrReport({ ...save, favorites: nextFavs })) return;
  const faved = !has;
  document.querySelectorAll(`[data-fav="${CSS.escape(id)}"]`).forEach((b) => {
    b.classList.toggle("faved", faved);
    b.setAttribute("aria-pressed", String(faved));
    b.textContent = faved ? "★ 已收藏" : "☆ 收藏";
  });
  renderCollection();
  renderSaveInfo();
});

/* ---------- 抽卡 ---------- */
function drawsToday(meal) {
  const today = taipeiToday();
  return save.draws.filter((d) => d.mealDate === today && d.meal === meal);
}
function drawCandidates(meal, arrivalTime, cityFilter) {
  const today = taipeiToday();
  const arrival = new Date(`${today}T${arrivalTime}:00+08:00`);
  const drawnToday = new Set(drawsToday(meal).map((d) => d.shopId));
  const out = [];
  const reasons = {};
  for (const s of shops) {
    if (cityFilter && s.city !== cityFilter) continue;
    if (drawnToday.has(s.id)) continue;
    const r = checkEligibility(s, meal, arrival);
    if (r.eligible) out.push({ id: s.id, rarity: s.rarity });
    else reasons[r.reason] = (reasons[r.reason] || 0) + 1;
  }
  return { candidates: out, reasons };
}
/* 保底是否真的會觸發：保底進度滿了，且目前候選池高稀有店 ≥ 3 間（C04；抽卡與 UI 共用同一判斷）。 */
function isPityAvailable(candidates, pityCount) {
  if (pityCount < PITY_TRIGGER) return false;
  return candidates.filter((c) => c.rarity === "SSR" || c.rarity === "UR").length >= 3;
}
function refreshDrawUI() {
  const meal = currentMeal;
  const info = MEALS[meal];
  const sel = document.getElementById("arrival");
  const prevArrival = sel.value;
  sel.innerHTML = info.times.map((t) => `<option value="${t}">${t}</option>`).join("");
  sel.value = info.times.includes(prevArrival) ? prevArrival : info.def;
  const used = drawsToday(meal).length;
  const left = Math.max(0, MAX_DRAWS_PER_MEAL - used);
  const pity = save.pity[meal];
  const { candidates } = appReady
    ? drawCandidates(meal, sel.value, document.getElementById("draw-city").value)
    : { candidates: [] };
  const pityReady = isPityAvailable(candidates, pity);
  let status = `今天${info.label}還能抽 ${left} 次 · 保底進度 ${pity}/${PITY_TRIGGER}`;
  if (pity >= PITY_TRIGGER) {
    status += pityReady
      ? "（下一抽必出 SSR 或 UR！）"
      : "（保底已滿，但此時段高稀有店不足 3 間，保底會保留到符合時）";
  }
  if (left <= 0) status += " —— 這一餐的兩次機會都用完了，圖鑑已解鎖，去吃吧！";
  document.getElementById("draw-status").textContent = status;
  document.getElementById("draw-btn").disabled = !appReady || left <= 0;
  renderHistory();
}
function doDraw() {
  if (!appReady) return;
  const meal = currentMeal;
  const usedSlots = new Set(drawsToday(meal).map((d) => d.slot));
  if (usedSlots.size >= MAX_DRAWS_PER_MEAL) return;
  // 槽位取最小未用者（不是「已抽次數＋1」）：若舊紀錄被清理掉只剩第 2 格，
  // 下一抽應補第 1 格，否則新紀錄重複占第 2 格會被驗證丟棄、保底卻照加，可無限抽。
  const slot = usedSlots.has(1) ? 2 : 1;
  const used = usedSlots.size;
  const arrivalTime = document.getElementById("arrival").value;
  const cityFilter = document.getElementById("draw-city").value;
  const { candidates, reasons } = drawCandidates(meal, arrivalTime, cityFilter);
  const box = document.getElementById("draw-result");
  if (candidates.length === 0) {
    const top = Object.entries(reasons).sort((a, b) => b[1] - a[1])[0];
    box.innerHTML = `<p>😢 這個時間沒有符合的店，換個地區或抵達時間試試。${top ? `（最多是因為：${REASON_TEXT[top[0]]}，${top[1]} 間）` : ""}</p>`;
    return;
  }
  // 優先抽近 7 天沒抽過的店；但保底時不能讓高稀有候選少於 3 間。
  const weekAgo = taipeiToday(-7);
  const recentIds = new Set(save.draws.filter((d) => d.mealDate >= weekAgo).map((d) => d.shopId));
  const fresh = candidates.filter((c) => !recentIds.has(c.id));
  const highCount = (list) => list.filter((c) => c.rarity === "SSR" || c.rarity === "UR").length;
  let pool = candidates;
  const pity = save.pity[meal];
  if (fresh.length > 0 && !(pity >= PITY_TRIGGER && highCount(fresh) < 3 && highCount(candidates) >= 3)) {
    pool = fresh;
  }
  let result;
  try {
    result = drawCard(pool, pity, cryptoRandom);
  } catch (e) {
    box.innerHTML = `<p>抽卡失敗，再按一次試試。（${esc(e.message)}）</p>`;
    return;
  }
  if (!result.card) {
    box.innerHTML = "<p>卡池是空的，換個條件試試。</p>";
    return;
  }
  const shop = shopById.get(result.card.id);
  const today = taipeiToday();
  // 先產生下一份存檔、確認寫入成功，才顯示結果（A03）。
  const next = {
    ...save,
    draws: pruneDraws([...save.draws, {
      mealDate: today, meal, slot, shopId: shop.id,
      rarityAtDraw: result.card.rarity, cityFilter, arrival: arrivalTime,
    }]),
    pity: { ...save.pity, [meal]: result.pityCount },
    collections: save.collections[shop.id] ? save.collections : {
      ...save.collections,
      [shop.id]: { firstDrawnOn: today, rarityAtDraw: result.card.rarity },
    },
  };
  if (!persistOrReport(next)) {
    box.innerHTML = "<p>⚠️ 抽到了，但進度沒存下來（見上方提示）。請先到「存檔」分頁匯出備份，再重新抽一次。</p>";
    return;
  }
  box.innerHTML = `<p>🎉 抽到了！</p>${cardHTML(shop)}`;
  refreshDrawUI();
  renderCollection();
  renderSaveInfo();
}
function renderHistory() {
  const el = document.getElementById("draw-history");
  const recent = [...save.draws].reverse().slice(0, 10);
  el.innerHTML = recent.length
    ? recent.map((d) => {
        const s = shopById.get(d.shopId);
        return `<li>${d.mealDate} ${MEALS[d.meal].emoji}${MEALS[d.meal].label} · <b>${esc(s ? s.name : d.shopId)}</b> <span class="rarity ${d.rarityAtDraw}">${d.rarityAtDraw}</span>（第 ${d.slot} 抽）</li>`;
      }).join("")
    : "<li>還沒有抽卡紀錄，來抽第一張吧！</li>";
}

/* ---------- 收藏頁 ---------- */
function renderCollection() {
  const totals = { R: 0, SR: 0, SSR: 0, UR: 0 };
  for (const s of shops) totals[s.rarity]++;
  const got = { R: 0, SR: 0, SSR: 0, UR: 0 };
  for (const id of Object.keys(save.collections)) {
    const s = shopById.get(id);
    if (s) got[s.rarity]++;
  }
  document.getElementById("progress").innerHTML = RARITIES.map((r) => {
    const pct = totals[r] ? Math.round((got[r] / totals[r]) * 100) : 0;
    return `<div class="prow"><span class="rarity ${r}">${r}</span><div class="bar"><i style="width:${pct}%"></i></div><span>${got[r]} / ${totals[r]}（${pct}%）</span></div>`;
  }).join("");
  const gotShops = Object.keys(save.collections).map((id) => shopById.get(id)).filter(Boolean);
  document.getElementById("collection-cards").innerHTML =
    gotShops.map(cardHTML).join("") || "<p>還沒抽到任何卡，去抽卡吧！</p>";
  const favShops = save.favorites.map((id) => shopById.get(id)).filter(Boolean);
  document.getElementById("fav-cards").innerHTML =
    favShops.map(cardHTML).join("") || "<p>還沒有收藏，按卡片上的 ☆ 就能收藏。</p>";
}

/* ---------- 存檔頁 ---------- */
function renderSaveInfo() {
  const el = document.getElementById("save-info");
  if (!el) return;
  const kb = (saveBytes() / 1024).toFixed(1);
  const lastExport = save.lastExportedAt ? new Date(save.lastExportedAt) : null;
  const exportDays = lastExport ? Math.floor((Date.now() - lastExport.getTime()) / 86400000) : null;
  const lastExportText = lastExport ? lastExport.toLocaleDateString("zh-TW") : "還沒匯出過";
  el.innerHTML = `存檔大小約 ${kb} KB（主檔＋備份合計）<br>
    收藏 ${save.favorites.length} 間 · 已抽到 ${Object.keys(save.collections).length} 間 · 抽卡紀錄 ${save.draws.length} 筆（只保留最近 ${DRAWS_KEEP_DAYS} 天、最多 ${DRAWS_MAX} 筆）<br>
    保底：早餐 ${save.pity.breakfast}/4 · 午餐 ${save.pity.lunch}/4 · 晚餐 ${save.pity.dinner}/4<br>
    上次匯出備份：${lastExportText}${exportDays !== null && exportDays >= 14 ? " —— 已經超過 14 天沒備份了，建議現在匯出一份！" : ""}<br>
    ${storageAvailable ? "備份：主存檔損壞時會自動用上一份有效存檔還原。" : "⚠️ 本地儲存無法使用，進度只暫存在這個分頁，請匯出 JSON 備份。"}`;
}
/* 統一的畫面更新入口（C06）：存檔被取代時也要清空舊抽卡結果。 */
function renderAll(opts = {}) {
  renderCards(opts);
  refreshDrawUI();
  renderCollection();
  renderSaveInfo();
}
document.getElementById("export-btn").addEventListener("click", () => {
  // 目錄載入前存檔還沒讀進來：此時匯出會把空白存檔寫回並覆蓋原進度，先擋下。
  if (!saveLoaded) {
    saveMsg("❌ 目錄還沒載入完成，請稍後再匯出。");
    return;
  }
  // 匯出用緊湊 JSON（不縮排）：縮排版會比匯入上限大，導致匯出的檔無法重新匯入。
  const blob = new Blob([JSON.stringify(save)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `hsinchu-food-guide-save-${taipeiToday()}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
  // 匯出檔案本身已下載成功；上次匯出日期寫不寫得進去不影響備份，只影響提醒文字。
  // 但備份寫入失敗要明示（persistSave 只回傳 .ok 會漏掉 backupOk=false）。
  const r = persistSave({ ...save, lastExportedAt: new Date().toISOString() });
  if (r.ok && r.backupOk === false) {
    globalError("⚠️ 備份寫入失敗（可能是儲存空間不足）。匯出的 JSON 檔是好的，請收好它。", "storage");
    saveMsg("✅ 已匯出存檔，收好這個 JSON 檔，換裝置時可以匯入。（但備份寫入失敗，請盡快再匯出一份。）");
  } else if (r.ok) {
    if (storageAvailable) clearWarning("storage");
    saveMsg("✅ 已匯出存檔，收好這個 JSON 檔，換裝置時可以匯入。");
  } else {
    saveMsg("✅ 已匯出存檔，收好這個 JSON 檔，換裝置時可以匯入。（但上次匯出日期沒存下來，下次記得再備份。）");
  }
  renderSaveInfo();
});
document.getElementById("import-btn").addEventListener("click", () => {
  document.getElementById("import-file").click();
});
document.getElementById("import-file").addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (!file) return;
  if (!appReady) {
    saveMsg("❌ 目錄還沒載入完成，現在不能匯入（避免覆蓋掉有效進度），請重新整理後再試。");
    e.target.value = "";
    return;
  }
  if (file.size > IMPORT_MAX_BYTES) {
    saveMsg(`❌ 檔案太大了（${(file.size / 1024).toFixed(0)} KB，上限 ${(IMPORT_MAX_BYTES / 1024).toFixed(0)} KB），請確認是圖鑑存檔。`);
    e.target.value = "";
    return;
  }
  const reader = new FileReader();
  reader.onerror = () => {
    saveMsg("❌ 讀取檔案失敗，請再試一次。");
    e.target.value = "";
  };
  reader.onabort = () => {
    saveMsg("❌ 讀取檔案被中斷，沒有覆蓋現有進度。");
    e.target.value = "";
  };
  reader.onload = () => {
    // 與 loadSave／persistSave 一致：驗證時不過濾店家 ID（傳 null），未知 ID 予以保留；
    // 否則匯出的檔案在回退目錄下會被整份拒絕匯入。
    const result = validateSave(reader.result, null);
    if (!result || result.dropped.length) {
      saveMsg(!result
        ? "❌ 這個檔案不是有效的圖鑑存檔（版本不符或格式錯誤），沒有覆蓋現有進度。"
        : `❌ 存檔裡有異常資料（${result.dropped.join("、")}），為了安全起見沒有匯入。請檢查檔案來源。`);
    } else {
      const imported = result.save;
      const summary = `收藏 ${imported.favorites.length} 間、已抽到 ${Object.keys(imported.collections).length} 間、抽卡紀錄 ${imported.draws.length} 筆`;
      if (!confirm(`確定要用這個存檔覆蓋目前進度嗎？\n${summary}\n（目前進度會被取代，建議先匯出備份！）`)) {
        saveMsg("已取消匯入，現有進度不受影響。");
      } else if (persistOrReport(imported, "✅ 匯入成功！進度已還原。")) {
        document.getElementById("draw-result").innerHTML = "";
        renderAll();
      }
    }
    e.target.value = "";
  };
  reader.readAsText(file);
});
document.getElementById("reset-btn").addEventListener("click", () => {
  if (!saveLoaded) {
    saveMsg("❌ 目錄還沒載入完成，請稍後再清除。");
    return;
  }
  // 降級模式下清除只清得到記憶體，原存檔仍在瀏覽器裡：不可謊報清除成功。
  if (!storageAvailable) {
    saveMsg("❌ 本地儲存無法使用，無法確認已儲存的進度是否清除（原存檔可能仍在瀏覽器裡）。請先恢復瀏覽器儲存空間再試。");
    return;
  }
  if (!confirm("確定要清除全部進度嗎？收藏、圖鑑、保底、抽卡紀錄都會不見。建議先匯出備份！")) return;
  // 先刪備份再刪主檔：storage 事件是逐 key 派發，若先刪主檔，另一分頁可能在
  // 備份還沒刪掉之間收到事件、從備份把主檔重建回來。
  const backup = store.remove(BACKUP_KEY);
  const main = store.remove(SAVE_KEY);
  if (!main.ok || !backup.ok || store.get(SAVE_KEY) !== null || store.get(BACKUP_KEY) !== null) {
    saveMsg("❌ 清除失敗，進度還在。請再試一次。");
    return;
  }
  save = defaultSave();
  lastGoodMainRaw = null;
  document.getElementById("draw-result").innerHTML = "";
  clearWarning("storage");
  renderAll();
  saveMsg("已清除全部進度。");
});

/* ---------- 分頁與篩選事件 ---------- */
/* 完整 ARIA Tabs：aria-selected／tabindex 同步、方向鍵／Home／End 切換（E01）。 */
const tabButtons = [...document.querySelectorAll(".tab")];
function selectTab(btn, focusIt = false) {
  tabButtons.forEach((b) => {
    const selected = b === btn;
    b.classList.toggle("active", selected);
    b.setAttribute("aria-selected", String(selected));
    b.tabIndex = selected ? 0 : -1;
  });
  document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
  document.getElementById("tab-" + btn.dataset.tab).classList.add("active");
  if (btn.dataset.tab === "guide" && map) setTimeout(() => map.invalidateSize(), 50);
  if (btn.dataset.tab === "draw") refreshDrawUI(); // 跨日後回到抽卡頁即刷新（C07）
  if (focusIt) btn.focus();
}
tabButtons.forEach((btn, i) => {
  btn.addEventListener("click", () => selectTab(btn));
  btn.addEventListener("keydown", (e) => {
    let next = null;
    if (e.key === "ArrowRight") next = tabButtons[(i + 1) % tabButtons.length];
    else if (e.key === "ArrowLeft") next = tabButtons[(i - 1 + tabButtons.length) % tabButtons.length];
    else if (e.key === "Home") next = tabButtons[0];
    else if (e.key === "End") next = tabButtons[tabButtons.length - 1];
    if (next) { e.preventDefault(); selectTab(next, true); }
  });
});
/* 搜尋加 200ms debounce，中文組字期間不重繪（D01）。 */
let searchTimer = null;
let composing = false;
const qInput = document.getElementById("q");
qInput.addEventListener("compositionstart", () => { composing = true; });
qInput.addEventListener("compositionend", () => { composing = false; renderCards(); });
qInput.addEventListener("input", () => {
  if (composing) return;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => renderCards(), 200);
});
for (const id of ["f-city", "f-meal", "f-rarity", "f-cuisine"]) {
  document.getElementById(id).addEventListener("input", () => renderCards());
}
document.querySelectorAll(".meal-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".meal-btn").forEach((b) => {
      b.classList.remove("active");
      b.setAttribute("aria-pressed", "false");
    });
    btn.classList.add("active");
    btn.setAttribute("aria-pressed", "true");
    currentMeal = btn.dataset.meal;
    refreshDrawUI();
  });
});
document.getElementById("draw-btn").addEventListener("click", doDraw);
/* 地區／抵達時間改了要立刻重算候選池與保底提示，否則提示會是舊條件的結果。 */
document.getElementById("draw-city").addEventListener("change", () => refreshDrawUI());
document.getElementById("arrival").addEventListener("change", () => refreshDrawUI());

/* 多分頁同步（A08）：其他分頁寫入存檔時，本分頁重新載入並重繪（不重設地圖視角）。
 * 目錄還沒載入完成也要同步載入存檔（只載入、不重繪）：否則另一分頁清除後，
 * 本頁匯出會把舊進度寫回主檔、復活已刪除的存檔。 */
window.addEventListener("storage", (e) => {
  // key 為 null 代表整個網站儲存被清除（clear site data），也要同步，不得忽略。
  if (e.key !== null && e.key !== SAVE_KEY) return;
  loadSave();
  if (!appReady) return;
  renderAll({ refit: false });
});
/* 跨日刷新（C07）：分頁回到可見、或從快取恢復時，重新計算今日抽卡次數。 */
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && appReady) { refreshDrawUI(); }
});
window.addEventListener("pageshow", () => {
  if (appReady) { refreshDrawUI(); }
});

/* ---------- 啟動 ---------- */
(async function init() {
  let catalog;
  try {
    catalog = await loadCatalog();
  } catch (e) {
    document.getElementById("stats").textContent = "😢 目錄載不進來，請檢查網路後再試一次。";
    document.getElementById("dateline").innerHTML = '<button id="catalog-retry" class="btn">重新載入</button>';
    document.getElementById("catalog-retry").addEventListener("click", () => location.reload());
    document.getElementById("draw-btn").disabled = true;
    globalError("目錄載入失敗，抽卡與匯入已暫停；已儲存的進度不受影響，修好網路後重新整理即可。", "catalog");
    loadSave(); // 目錄失敗時仍載入原始存檔（不過濾店家 ID），讓匯出能保住進度（A05）
    renderSaveInfo();
    return;
  }
  loadSave();
  if (!storageAvailable) {
    globalError("⚠️ 本地儲存無法使用（被瀏覽器封鎖或空間已滿）：可以瀏覽、搜尋與抽卡，但進度只暫存在這個分頁，關掉就不見了。請到「存檔」分頁匯出 JSON 備份。", "storage");
  }
  const counts = { R: 0, SR: 0, SSR: 0, UR: 0 };
  for (const s of shops) counts[s.rarity]++;
  document.getElementById("stats").textContent =
    `${shops.length} 間店 · UR ${counts.UR} · SSR ${counts.SSR} · SR ${counts.SR} · R ${counts.R}（新竹市 ${shops.filter((s) => s.city === "新竹市").length}／竹北 ${shops.filter((s) => s.city === "竹北").length}）`;
  document.getElementById("dateline").textContent =
    `目錄版本 ${manifest.version} · 更新於 ${manifest.updatedAt}${manifest.previous ? ` · 上一版 ${manifest.previous}` : ""}${catalog.fromFallback ? " · 目前使用備援目錄" : ""}`;
  const cuisines = [...new Set(shops.map((s) => cuisineCategory(s.cuisine)))].sort();
  document.getElementById("f-cuisine").innerHTML =
    '<option value="">全部料理</option>' + cuisines.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join("");
  appReady = true;
  renderCards();
  refreshDrawUI();
  renderCollection();
  renderSaveInfo();
  initMap(); // 地圖最後初始化，失敗不影響其他功能（C02）
  // 地圖在 renderCards() 之後才建立，建好後要補一次標記，否則首屏地圖是空的。
  if (map) renderMapMarkers(filteredShops());
})();
