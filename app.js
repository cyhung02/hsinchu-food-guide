/* 新竹美食圖鑑 — 靜態版
 * 抽卡／保底／資格規則移植自 food-system/core/（draw.ts、eligibility.ts）。
 * 個人進度只存在瀏覽器 localStorage，附雙備份與匯出／匯入。
 */
"use strict";

const MANIFEST_URL = "data/manifest.json";
// 寫死備援檔刻意指向上一版目錄（目前 v20261213）：manifest 壞掉時才走這裡，
// 指向上一版才能保證它是上線驗證過的已知良好版本；新版由 manifest.catalog 指定。
const FALLBACK_CATALOG = "data/catalog.v20261213.json";
const SCHEMA_VERSION = 2;
const SAVE_KEY = "hsinchu-food-guide:v2";
const BACKUP_KEY = "hsinchu-food-guide:v2:backup";
const SAVE_LOCK_NAME = "hsinchu-food-guide:save";
/* 店家 ID 合併對照（M03）：shop-142 郭家潤餅已併入 shop-088 郭家元祖潤餅
 *（同地址、同座標，第二輪第一批 C08）。舊存檔裡的 shop-142 在驗證時正規化為
 * shop-088，收藏／圖鑑／抽卡紀錄合併顯示，不視為未知 ID 丟棄。 */
const SHOP_ID_ALIASES = { "shop-142": "shop-088" };
function canonicalShopId(id) {
  // 用 hasOwn 查表：直接索引會把繼承屬性（例如 "toString"）誤認成別名。
  return typeof id === "string" && Object.hasOwn(SHOP_ID_ALIASES, id) ? SHOP_ID_ALIASES[id] : id;
}
/* 備援目錄正規化（M-R03）：上一版目錄仍含 shop-142 時，與主目錄一致合併——
 * 正規店家已存在就捨棄別名那筆；只有別名時把該筆改名為正規 id，
 * 不讓別名出現在 shopById、候選池或按鈕上。 */
function canonicalizeCatalog(list) {
  const ids = new Set(list.map((s) => s.id));
  const out = [];
  for (const s of list) {
    const canon = canonicalShopId(s.id);
    if (canon === s.id) { out.push(s); continue; }
    if (ids.has(canon)) continue;
    out.push({ ...s, id: canon });
  }
  return out;
}
const MAX_DRAWS_PER_MEAL = 2;
const PITY_TRIGGER = 4;
const PITY_MIN_HIGH = 3;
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
/* 稀有度標記色（跟 styles.css 的 --r-* token 同步）。 */
function rarityColor(rarity) {
  const colors = { R: "#7d828c", SR: "#0e9f8a", SSR: "#7c3aed", UR: "#c79a00" };
  return colors[rarity] || "#7d828c";
}
const MARKER_STYLE = {
  R: { radius: 5, weight: 1.5 },
  SR: { radius: 7, weight: 2 },
  SSR: { radius: 9, weight: 2.5 },
  UR: { radius: 11, weight: 3 },
};

let shops = [];
let manifest = null;
let shopById = new Map();
let map = null;
let markerLayer = null;
/* 地圖可視範圍篩選：開啟時列表只留地圖框得住的店，拖地圖、縮放就跟著換一批。 */
let mapBoundsOnly = false;
let currentMeal = "breakfast";
let appReady = false;
let storageAvailable = true;
let lastGoodMainRaw = null;
/* H01：本分頁最後一次觀察到的主檔內容（三態，缺一不可）——
 * undefined＝從未觀察（還沒跑過 loadSave）；null＝已確認沒有主檔；
 * 字串＝已確認的主檔內容。persistSave 只在「現況＝基準」時才寫入，
 * 否則就是另一分頁在我們讀取後寫入或清除了，必須拒絕、不得靜默覆蓋。
 * 注意它與 lastGoodMainRaw 不同：後者是「上一份有效存檔」，主檔被刪時會
 * 刻意保留舊值當作「已清除」標記；前者是「主檔現在長什麼樣子」的觀察。 */
let lastSeenMainRaw;

/* ---------- 第二批：抽卡揭曉狀態機（結果與動畫分離） ----------
 * drawPhase: "idle"（可抽）| "committing"（寫入存檔中，暫時不可按）| "revealing"（揭曉動畫中，再按＝跳過）。
 * 抽卡結果（亂數、扣次數、保底、寫入）只在 doDraw 裡發生一次；動畫函式只負責顯示與清理，
 * 永遠不碰存檔。activeReveal 帶 id，非同步回呼（計時器／事件）都要對 id，避免上一抽結束下一抽的動畫。 */
let drawPhase = "idle";
let activeReveal = null;
let revealSequence = 0;
let lastResultShop = null;
/* 隱藏分頁的待更新標記（Codex 1.2）：抽卡成功後只標 dirty，切到該分頁才重繪，
 * 不在揭曉當下重建 156 張卡搶主執行緒。 */
let collectionDirty = false;
/* 揭曉節奏（毫秒）：約 2 秒五段式（UR 2000、SSR 1500），R／SR 維持短節奏、凸顯稀有卡。
 * 五段各佔總時長 20%：變暗浮起 → 蓄力震動＋光柱 → 3D 翻牌＋閃光 → 星星花瓣爆發 → 大卡回彈＋金光掃過。
 * 段落由 startReveal 的計時器在 .draw-stage 上疊加 phase-* class 驅動；finishReveal／cancelReveal 一併清掉計時器。 */
const REVEAL_MS = { R: 2000, SR: 2000, SSR: 2200, UR: 2600 };
/* 粒子數（上限 24）：R 0、SR 5、SSR 10、UR 24，只用 transform／opacity。
 * 稀有度越高越浮誇：UR 拉滿 24 顆。 */
const REVEAL_PARTICLES = { R: 0, SR: 5, SSR: 10, UR: 24 };
/* 揭曉中的懸念文案：每 350ms 換一句，稀有度越高越吊胃口；結束時清掉計時器。 */
const REVEAL_TEASERS = {
  R: ["翻開看看今天吃什麼…", "洗牌中…", "就決定是你了…"],
  SR: ["好料正在上桌…", "香氣飄出來了…", "老闆正在備料…"],
  SSR: ["稀有之光正在凝聚…", "紫光越來越亮…", "快了、快了…"],
  UR: ["傳說之卡，即將現身…", "金光閃閃…", "全站唯一的傳說…", "深呼吸…"],
};
/* 動畫開關與 CSS 條件一致：prefers-reduced-motion: no-preference 才播動畫；
 * 沒有 matchMedia 的舊環境／測試 stub 一律視為不可動畫（立即顯示）。 */
const motionQuery = (typeof window !== "undefined" && window.matchMedia)
  ? window.matchMedia("(prefers-reduced-motion: no-preference)") : null;
function canAnimate() {
  return motionQuery ? motionQuery.matches === true : false;
}
/* ---------- 日系天空粒子：櫻花瓣＋星星 ----------
 * 手機維持 10～15 顆（窄螢幕 10 顆、寬螢幕 14 顆）；每顆的大小、落速、
 * 延遲、左右晃幅都是亂數，負延遲讓首屏一開始就散佈在各高度。
 * reduced-motion 時不產生（CSS 也會把整層藏起來）。 */
function initSkyFx() {
  if (typeof document === "undefined") return;
  const layer = document.getElementById("sky-fx");
  if (!layer || layer.childNodes.length > 0) return;
  if (!canAnimate()) return;
  const narrow = typeof window !== "undefined" && window.innerWidth && window.innerWidth < 480;
  const count = narrow ? 30 : 44;
  for (let i = 0; i < count; i++) {
    const bit = document.createElement("span");
    const isStar = Math.random() < 0.45;
    bit.className = "sky-bit " + (isStar ? "star" : "petal");
    bit.setAttribute("aria-hidden", "true");
    setCssVar(bit, "--x", `${Math.floor(Math.random() * 100)}%`);
    setCssVar(bit, "--s", `${isStar ? 12 + Math.floor(Math.random() * 12) : 18 + Math.floor(Math.random() * 16)}px`);
    setCssVar(bit, "--d", `${8 + Math.floor(Math.random() * 9)}s`);
    setCssVar(bit, "--dl", `${-Math.floor(Math.random() * 18)}s`);
    setCssVar(bit, "--sw", `${(Math.random() < 0.5 ? -1 : 1) * (12 + Math.floor(Math.random() * 28))}px`);
    layer.appendChild(bit);
  }
}
if (typeof document !== "undefined") initSkyFx();

/* ---------- 儲存轉接層（A02：localStorage 被封鎖時降級為記憶體暫存） ----------
 * 讀寫分開判斷：空間滿了只是「寫不進去」，讀通常還通——
 * 寫入探測失敗時再探一次讀取，讀得到就保留 localStorage 讀取（進度看得到、
 * 匯得出），寫入一律明確回 quota，絕不能靜默把進度丟進空的記憶體暫存，
 * 否則使用者會看到空白進度、還能匯出空白檔。 */
const store = (() => {
  const mem = new Map();
  let available = true; // 讀得到
  let writable = true; // 寫得進去
  try {
    const probe = "__hfg_probe__";
    localStorage.setItem(probe, "1");
    localStorage.removeItem(probe);
  } catch {
    try {
      localStorage.getItem(SAVE_KEY);
      writable = false; // 滿了：讀得到、寫不進去
    } catch {
      available = false;
      writable = false; // 真的被封鎖：讀寫都不通才走記憶體暫存
    }
  }
  storageAvailable = available;
  return {
    available: () => available,
    /* 寫得進去嗎（滿了時為 false，呼叫端要明確告訴使用者、不得假裝成功）。 */
    writeAvailable: () => writable,
    /* 讀取三態（H-R5-02）：{ ok:true, value }＝讀到（含 null＝確認無此 key）、
     * { ok:false, reason:"read-error" }＝讀取失敗。絕不能把讀取失敗當成 null，
     * 否則「讀不到主檔」會被誤判為「沒有主檔」，交易可能用空白進度覆寫有效進度。
     * 記憶體模式（localStorage 被封鎖）讀 mem，不碰 localStorage。 */
    getResult(key) {
      if (!available) return { ok: true, value: mem.has(key) ? mem.get(key) : null };
      try {
        return { ok: true, value: localStorage.getItem(key) };
      } catch {
        return { ok: false, reason: "read-error" };
      }
    },
    set(key, value) {
      // 儲存可讀但已滿時不要再嘗試寫入（每次都會拋錯），直接明確回 quota；
      // 真的被封鎖的記憶體模式（available=false）仍要寫進 mem，不受影響。
      if (available && !writable) return { ok: false, reason: "quota" };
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
  const forceHigh = pityCount >= PITY_TRIGGER && pools.SSR.length + pools.UR.length >= PITY_MIN_HIGH;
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
/* 時間解析：與 scripts/catalog-schema.mjs 的 parseTime 同一份邏輯（單一來源），
 * 只有結束時間可傳 "24:00"（＝1440，午夜收尾），開門時間用 "24:00" 是非法的。
 * 測試會斷言兩邊對同一組輸入回傳一致；改一邊要同步改另一邊。 */
function parseTime(time, { allow24 = false } = {}) {
  if (typeof time !== "string") return NaN;
  if (allow24 && time === "24:00") return 1440;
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
    const end = parseTime(closes, { allow24: true });
    if (!Number.isFinite(start) || !Number.isFinite(end) || start === end) continue;
    ranges.push([offset + start, offset + end + (end < start ? MINUTES_PER_DAY : 0)]);
  }
  return ranges;
}
/* 昨天＋今天的營業時段（分鐘，昨天以 -1440 偏移；跨午夜時段 end 可能 > 1440）。
 * closed 的那天貢獻 0 個時段，但不抹掉昨天的跨午夜延續（第三批修復：
 * closed 只表示當天沒有新開門時段，前一天跨午夜的時段仍然有效）。 */
function openRangesForDay(weekly, dayStartMs) {
  const today = getDayHours(weekly, dayStartMs);
  const yesterday = getDayHours(weekly, dayStartMs - MS_PER_DAY);
  const ranges = [...toRanges(yesterday, -MINUTES_PER_DAY), ...toRanges(today, 0)]
    .sort(([a], [b]) => a - b);
  return { today, ranges };
}
/* 「現在有開」判斷（第三批）：當下台北時間、不含抽卡的餐別／30 分鐘／保底條件，
 * 只看營業時間＋查核是否過期。回傳 { status: "open"|"closed"|"unknown", closesAt?, remainingMinutes?, reason? }。
 * closesAt 是當地午夜起算分鐘，可能 > 1440（跨午夜到隔日）。 */
function getOpenStatus(shop, now = new Date()) {
  if (!shop || shop.hours === null || shop.hours === undefined) return { status: "unknown", reason: "hours_unknown" };
  const local = taipeiParts(now);
  const todayDay = parseCalendarDate(`${local.year}-${local.month}-${local.day}`);
  if (!Number.isFinite(todayDay)) return { status: "unknown", reason: "invalid_check_date" };
  const checkedDay = shop.checked_date == null ? NaN : parseCalendarDate(shop.checked_date);
  // 查核日在「未來」不判異常：裝置時鐘往回調時，查核日會看起來在未來；
  // 判異常會讓整批店家瞬間變成「查核異常」抽不到。過期只看「超過 30 天」。
  if (!Number.isFinite(checkedDay)) return { status: "unknown", reason: "invalid_check_date" };
  if (todayDay - checkedDay > 30 * MS_PER_DAY) return { status: "closed", reason: "verification_expired" };
  const minute = Number(local.hour) * 60 + Number(local.minute);
  const { ranges } = openRangesForDay(shop.hours, todayDay);
  for (const [start, end] of ranges) {
    if (minute >= start && minute < end) {
      return { status: "open", closesAt: end, remainingMinutes: end - minute };
    }
  }
  return { status: "closed", reason: "outside_hours" };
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
  // 查核日在「未來」不判異常：裝置時鐘往回調時，查核日會看起來在未來；
  // 判異常會讓整批店家瞬間失去抽卡資格。過期只看「超過 30 天」。
  if (!Number.isFinite(checkedDay)) return { eligible: false, reason: "invalid_check_date" };
  if (arrivalDay - checkedDay > 30 * MS_PER_DAY) return { eligible: false, reason: "verification_expired" };
  // 目錄裡的 hours 就是週營業時間表本身（key "0"=週日 … "6"=週六），
  // 不是 { weekly } 包裝；Space 版是在 actions.ts 包裝後才傳入。
  const weekly = shop.hours;
  if (weekly === null || weekly === undefined) return { eligible: false, reason: "hours_unknown" };
  // 跨午夜契約：closed 只表示當天沒有新開門時段，前一天跨午夜的時段仍然有效
  //（例 shop-113 週六 16:00–00:30，週日 00:00–00:30 仍算開）。所以不再一看到
  // closed 就先回傳，要先把昨天＋今天的時段合併再判斷；都沒有時段才回 closed。
  const { ranges } = openRangesForDay(weekly, arrivalDay);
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
/* 候選池為空時的原因排序：查核過期、公休這類「整批被擋」的因素優先於
 * 「這一餐沒賣」（多數店本來就不賣早餐，列為主因會誤導）。 */
const REASON_SEVERITY = [
  "verification_expired", "invalid_check_date", "paused", "closed", "hours_unknown",
  "outside_hours", "insufficient_open_time", "outside_meal_window", "meal_tag_mismatch",
  "invalid_arrival",
];
function topReason(reasons) {
  let best = null;
  for (const [reason, n] of Object.entries(reasons || {})) {
    if (!REASON_TEXT[reason]) continue;
    const sev = REASON_SEVERITY.indexOf(reason);
    if (!best) { best = [reason, n]; continue; }
    const bestSev = REASON_SEVERITY.indexOf(best[0]);
    if (sev < bestSev || (sev === bestSev && n > best[1])) best = [reason, n];
  }
  return best;
}

/* ---------- 位置排序（第三批）：只放記憶體，絕不寫 localStorage、不進存檔、不上傳 ----------
 * 位置由使用者主動選「離我最近」才請求；拒絕／不支援／逾時時安靜降級為預設排序，
 * 只在篩選列旁的小字狀態列說明，不擋使用、不顯示全站錯誤橫幅。 */
let userLocation = null; // { lat, lng } | null
let userDistances = new Map(); // shopId -> 公尺（Haversine 直線距離）
function formatDistance(meters, estimated) {
  const text = meters < 1000
    ? `約 ${Math.max(10, Math.round(meters / 10) * 10)} 公尺`
    : `約 ${(meters / 1000).toFixed(1)} 公里`;
  return estimated ? `${text}（位置約略）` : text;
}
function setUserLocation(lat, lng) {
  userLocation = { lat, lng };
  userDistances = new Map(shops.map((s) => [s.id, haversineMeters(lat, lng, s.lat, s.lng)]));
}
function setLocationStatus(text) {
  const statusEl = document.getElementById("location-status");
  if (!statusEl) return;
  statusEl.hidden = !text;
  statusEl.textContent = text || "";
}
function resetSortToDefault() {
  const sortEl = document.getElementById("f-sort");
  if (sortEl) sortEl.value = "";
  if (appReady) renderCards({ refit: false });
}
function requestUserLocation() {
  if (!appReady) {
    setLocationStatus("目錄載入中，請稍後再試。");
    resetSortToDefault();
    return;
  }
  if (typeof navigator === "undefined" || !navigator.geolocation) {
    setLocationStatus("此裝置不支援定位，已恢復預設排序。");
    resetSortToDefault();
    return;
  }
  setLocationStatus("正在取得你的位置…");
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const coords = pos.coords || {};
      if (!Number.isFinite(coords.latitude) || !Number.isFinite(coords.longitude)) {
        setLocationStatus("定位回傳的座標異常，已恢復預設排序。");
        resetSortToDefault();
        return;
      }
      setUserLocation(coords.latitude, coords.longitude);
      const btn = document.getElementById("relocate-btn");
      if (btn) btn.hidden = false;
      setLocationStatus("📍 已依你的位置排序（直線距離，僅供參考）。");
      renderCards({ refit: false });
    },
    () => {
      setLocationStatus("無法取得位置，已恢復預設排序（可在瀏覽器設定允許位置權限後再試）。");
      resetSortToDefault();
    },
    { enableHighAccuracy: false, timeout: 8000, maximumAge: 300000 },
  );
}

/* ---------- 分享 deep link（第三批）：?shop=xxx ----------
 * shop 參數嚴格驗證：只接受 shop-\d+ 且存在於目錄的 id；多個 shop 參數、
 * 空值、不存在的 id、任意字串一律視為無效，安靜忽略，不報錯、不影響載入。 */
function readShopParam(search) {
  const q = search ?? (typeof location !== "undefined" ? location.search || "" : "");
  let values;
  try {
    values = new URLSearchParams(q).getAll("shop");
  } catch {
    return null;
  }
  if (values.length !== 1) return null;
  const rawId = values[0];
  if (!/^shop-\d+$/.test(rawId)) return null;
  // 舊分享連結 ?shop=shop-142 要導向合併後的 shop-088（M-R03／L-R05）。
  const id = canonicalShopId(rawId);
  if (!shopById.has(id)) return null;
  return id;
}
function shareUrlFor(id) {
  const origin = (typeof location !== "undefined" && location.origin) || "";
  const path = (typeof location !== "undefined" && location.pathname) || "";
  return `${origin}${path}?shop=${encodeURIComponent(id)}`;
}
let toastTimer = null;
function showToast(text, ms = 3500) {
  const toast = document.getElementById("share-toast");
  if (!toast) return;
  toast.textContent = text;
  toast.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; toast.textContent = ""; }, ms);
}
/* 定位到圖鑑裡的卡片（與地圖 popup「看卡片」同一流程，第三批抽成共用函式）：
 * 先在目前篩選結果裡找；找不到才清空篩選再找（不要讓使用者失去瀏覽條件，
 * 但 deep link 的目標店一定要找得到）。只找圖鑑分頁的卡片，不找隱藏分頁的。 */
function focusShopCard(id) {
  let card = document.querySelector(`#cards .card[data-id="${CSS.escape(id)}"]`);
  if (!card) {
    clearFilters();
    card = document.querySelector(`#cards .card[data-id="${CSS.escape(id)}"]`);
  }
  if (!card) return false;
  card.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "center" });
  card.setAttribute("tabindex", "-1");
  card.focus({ preventScroll: true });
  return true;
}
function handleDeepLink() {
  const raw = typeof location !== "undefined" ? location.search || "" : "";
  const id = readShopParam(raw);
  if (id) {
    const guideBtn = tabButtons.find((b) => b.dataset.tab === "guide");
    if (guideBtn) selectTab(guideBtn);
    focusShopCard(id);
    return;
  }
  // 非法 shop 值：安靜清掉參數，不報錯（保留其他參數）。
  if (raw) {
    try {
      if (new URLSearchParams(raw).has("shop")
        && typeof history !== "undefined" && history.replaceState
        && typeof location !== "undefined" && location.href) {
        const url = new URL(location.href);
        url.searchParams.delete("shop");
        history.replaceState(null, "", url.toString());
      }
    } catch { /* 忽略 */ }
  }
}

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
    favorites: [], collections: {}, achievementIds: [],
    pity: { breakfast: 0, lunch: 0, dinner: 0 },
    draws: [], lastExportedAt: null,
    /* 進度世代識別（H-R6-02）：每份進度建立時 mint 一個唯一 ID，清除後重建
     * 必換新 ID；revision 清除後會從 1 重用，不能只比 revision 區分兩份進度。 */
    saveId: newSaveId(),
  };
}
/* 唯一進度 ID：crypto.randomUUID 優先，舊環境用時間＋亂數 fallback。
 * 只要求同一瀏覽器內清除前後不重複，不當作跨裝置同步鍵。 */
function newSaveId() {
  try {
    if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  } catch { /* fallback */ }
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
/* 無 saveId 的舊檔：由原始文字算確定性 legacy ID（H-R6-02）——同一份檔案
 * 每次載入得到同一個 ID，匯出比對才不會誤判；寫入時 persistSave 會換成真 ID。 */
function legacySaveId(raw) {
  let h = 0x811c9dc5;
  const s = String(raw);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `legacy-${(h >>> 0).toString(16).padStart(8, "0")}`;
}
function pruneDraws(draws) {
  const cutoff = taipeiToday(-DRAWS_KEEP_DAYS);
  const kept = draws.filter((d) => d.mealDate >= cutoff);
  kept.sort((a, b) => (`${a.mealDate}${a.meal}${a.slot}`).localeCompare(`${b.mealDate}${b.meal}${b.slot}`));
  return kept.slice(-DRAWS_MAX);
}
const LEGACY_ACHIEVEMENT_KEY = "hsinchu-food-guide:achievements:v1";
function isAchievementId(id) {
  return typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/.test(id);
}
/* 舊本機存檔沒有稱號欄位：只在實際讀到有進度的舊主檔／備份時帶回舊稱號。
 * 匯入舊檔不讀本機舊稱號；沒有主檔時也不能把清除前的稱號帶回來。 */
function withLocalAchievements(raw, clean) {
  if (!Object.hasOwn(JSON.parse(raw), "achievementIds") && !isEmptySave(clean)) {
    try {
      const legacy = JSON.parse(store.getResult(LEGACY_ACHIEVEMENT_KEY).value || "null");
      if (Array.isArray(legacy) && legacy.length <= 128) {
        clean.achievementIds = [...new Set(legacy.filter(isAchievementId))];
      }
    } catch { /* 舊稱號不可讀時，仍保留主進度。 */ }
  }
  applyEarnedAchievements(clean);
  return clean;
}
function applyEarnedAchievements(progress) {
  const earned = window.earnedAchievements?.(progress, shops) || [];
  if (earned.length) progress.achievementIds = [...new Set([...earned.map((a) => a.id), ...progress.achievementIds])].slice(0, 128);
  return earned;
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
  if (d.achievementIds !== undefined) {
    if (!Array.isArray(d.achievementIds) || d.achievementIds.length > 128 || !d.achievementIds.every(isAchievementId)) {
      dropped.push("稱號");
    } else clean.achievementIds = [...new Set(d.achievementIds)];
  }
  clean.revision = Number.isInteger(d.revision) ? d.revision : 0;
  clean.updatedAt = typeof d.updatedAt === "string" ? d.updatedAt : clean.updatedAt;
  clean.lastExportedAt = typeof d.lastExportedAt === "string" ? d.lastExportedAt : null;
  /* 世代 ID（H-R6-02）：檔案自帶就保留；沒有的舊檔用確定性 legacy ID，
   * 同一份檔案每次驗證結果一致，不得每次 mint 新 ID（否則匯出比對永遠失配）。 */
  clean.saveId = typeof d.saveId === "string" && d.saveId ? d.saveId : legacySaveId(raw);

  const checkId = shopIds ? (id) => typeof id === "string" && shopIds.has(id) : (id) => typeof id === "string";
  /* C08 合併（M03）：先把舊 id 正規化為新 id，之後的所有去重／計數都以正規化後的
   * id 為準；同一間店兩個舊 id 同時存在時視為同一間店合併，不是「異常資料」，
   * 不計入 dropped。 */
  const canon = (id) => canonicalShopId(id);
  clean.favorites = [...new Set(d.favorites.map(canon).filter(checkId))];
  if (clean.favorites.length !== new Set(d.favorites.map(canon)).size) dropped.push("收藏");

  /* 日期在「未來」不丟棄：裝置時鐘往回調時，合法的舊紀錄會看起來像未來
   * 日期；因為這個原因清掉圖鑑／抽卡紀錄，等於時鐘一亂就清空進度，
   * 再收藏兩次連備份也被覆蓋。格式非法才丟，未來日期一律保留。 */
  for (const [rawId, v] of Object.entries(d.collections)) {
    const id = canon(rawId);
    if (!checkId(id) || !v || typeof v !== "object") { dropped.push("圖鑑"); continue; }
    if (!RARITIES.includes(v.rarityAtDraw)) { dropped.push("圖鑑"); continue; }
    if (typeof v.firstDrawnOn !== "string" || !Number.isFinite(parseCalendarDate(v.firstDrawnOn))) { dropped.push("圖鑑"); continue; }
    const prev = clean.collections[id];
    // 同一間店兩個舊 id 同時存在時合併：保留最早取得日期及當時的稀有度。
    if (!prev || v.firstDrawnOn < prev.firstDrawnOn) {
      clean.collections[id] = { firstDrawnOn: v.firstDrawnOn, rarityAtDraw: v.rarityAtDraw };
    }
  }
  for (const m of MEALS_LIST) {
    const n = d.pity[m];
    clean.pity[m] = Number.isInteger(n) && n >= 0 && n <= PITY_TRIGGER ? n : 0;
    if (clean.pity[m] !== n) dropped.push("保底");
  }

  const seenSlot = new Set();
  const seenOrigShopPerMealDay = new Set();
  const perDayMealCount = new Map();
  /* 抽卡紀錄分階段處理（H-R03）：別名遷移、異常清理、歷史保存、每日額度是
   * 四件不同的事，不得混在同一預先去重流程——
   * ① 逐筆驗證：型別、槽位、稀有度、日期、城市、抵達時間，非法的一律進 dropped，
   *    不得在驗證前被任何合併吃掉；
   * ② 別名遷移：原始 ID 不同的兩筆紀錄（例如舊 142 與 088）是兩次不同的抽卡，
   *    各自保留，不因正規化後同店而合併，已消耗的次數不釋出；
   * ③ 同一原始店家同餐重複、同一槽位重複、單餐超過兩次，才是異常，進 dropped。
   * H-R5-01：輸出必須保留原始 ID（origShopId），否則第一次驗證把 142／088
   * 都寫成 088，第二次驗證就分不出兩筆、判一筆異常並拒寫——驗證器必須冪等，
   * validateSave(validateSave(x).save) 的 dropped 與 save 都要與第一次一致。
   * H-R6-03：輸出的 shopId 也必須是原始 ID，不是正規化後的 ID。舊版分頁
   *（e4f87cd）驗證時以 shopId 當原始 ID 去重：新版若把兩筆都寫成 088，
   * 舊版載入當下就會把第二筆當重複丟掉，之後的寫回更把午餐額度釋出。
   * 寫成原始 ID 時舊版載入保留兩筆，其寫回驗證會因正規化後重複而拒寫
   *（dropped），不會靜默破壞新格式歷史；查詢／顯示時一律再正規化。 */
  for (const dr of d.draws) {
    const bad = () => { dropped.push("抽卡紀錄"); };
    if (!dr || typeof dr !== "object") { bad(); continue; }
    // 沒有 origShopId 的舊檔：shopId 本身就是原始 ID；新檔以 origShopId 為準。
    const origShopId = typeof dr.origShopId === "string" ? dr.origShopId : dr.shopId;
    const shopId = canon(origShopId);
    if (typeof origShopId !== "string" || !checkId(shopId)) { bad(); continue; }
    // shopId 只能是原始 ID 或其正規化結果，否則是竄改的紀錄（例如 orig 142 配 shop 041）。
    if (dr.shopId !== undefined && dr.shopId !== origShopId && dr.shopId !== shopId) { bad(); continue; }
    if (!MEALS_LIST.includes(dr.meal)) { bad(); continue; }
    if (!RARITIES.includes(dr.rarityAtDraw)) { bad(); continue; }
    if (typeof dr.mealDate !== "string" || !Number.isFinite(parseCalendarDate(dr.mealDate))) { bad(); continue; }
    if (dr.slot !== 1 && dr.slot !== 2) { bad(); continue; }
    if (dr.cityFilter !== undefined && dr.cityFilter !== "" && !CITIES.includes(dr.cityFilter)) { bad(); continue; }
    if (dr.arrival !== undefined && dr.arrival !== "" && !Number.isFinite(parseTime(dr.arrival))) { bad(); continue; }
    const slotKey = `${dr.mealDate}|${dr.meal}|${dr.slot}`;
    if (seenSlot.has(slotKey)) { bad(); continue; }
    // 同餐同店重複以「原始 ID」判斷：舊 142 與 088 是不同店的兩次抽卡，各自保留。
    const shopKey = `${dr.mealDate}|${dr.meal}|${origShopId}`;
    if (seenOrigShopPerMealDay.has(shopKey)) { bad(); continue; }
    const countKey = `${dr.mealDate}|${dr.meal}`;
    const n = (perDayMealCount.get(countKey) || 0) + 1;
    if (n > MAX_DRAWS_PER_MEAL) { bad(); continue; }
    seenSlot.add(slotKey);
    seenOrigShopPerMealDay.add(shopKey);
    perDayMealCount.set(countKey, n);
    clean.draws.push({
      mealDate: dr.mealDate, meal: dr.meal, slot: dr.slot,
      shopId: origShopId, origShopId, rarityAtDraw: dr.rarityAtDraw,
      cityFilter: dr.cityFilter || "", arrival: dr.arrival || "",
    });
  }
  clean.draws = pruneDraws(clean.draws);
  return { save: clean, dropped: [...new Set(dropped)] };
}
let save = defaultSave();
let saveLoaded = false; // loadSave() 跑過才為 true；跑之前禁止匯出／清除，避免空白存檔覆蓋原進度
let saveReadFailed = false; // 最近一次 loadSave 讀取主檔／備份失敗（H-R5-02）：讀不到≠沒有，交易必須中止
let saveUncertain = false; // 寫入結果不確定（M-R5-05）：重新同步成功前暫停抽卡
/* 備份修復待辦（H-R01）：loadSave 發現主檔損壞、備份有效時，只記下備份內容，
 * 絕不在這裡寫回——修復必須走同一把鎖，寫前重讀確認主檔仍損壞、備份仍是
 * 同一份，否則清除成功後舊進度會復活。null＝不需要修復。 */
let mainNeedsRepairRaw = null;
/* withSaveLock 執行交易期間的深度（H-R01）：鎖內呼叫 loadSave 時修復直接在
 * 鎖內同步做，不得再取同一把非重入鎖；鎖外才排程非同步修復。 */
let saveLockDepth = 0;
function loadSave() {
  // 主檔只讀一次，當作本次快照與寫入基準（L-R01）：讀兩次會讓基準與記憶體
  // 來自不同快照，誤報衝突。即使主檔損壞、讀不到有效存檔，基準仍是
  // 「當下看到的主檔內容」，不是「沒有主檔」（H01）。
  // H-R5-02：讀取失敗時回傳 false 但不動記憶體、不清標記、不設 saveLoaded——
  // 讀不到絕不能當成「沒有主檔」，否則後續寫入會用空白進度覆寫有效進度。
  const mainRes = store.getResult(SAVE_KEY);
  if (!mainRes.ok) {
    saveReadFailed = true;
    saveUncertain = true;
    globalError("⚠️ 讀取存檔失敗（瀏覽器儲存無法讀取），為避免覆蓋進度，寫入已暫停。請重新整理頁面後再試。", "storage");
    return false;
  }
  saveReadFailed = false;
  saveUncertain = false;
  const mainRaw = mainRes.value;
  lastSeenMainRaw = mainRaw;
  mainNeedsRepairRaw = null;
  if (mainRaw) {
    const result = validateSave(mainRaw, null);
    if (result) {
      save = withLocalAchievements(mainRaw, result.save);
      lastGoodMainRaw = mainRaw;
      saveLoaded = true;
      if (result.dropped.length) saveMsg(`已清理異常資料（${result.dropped.join("、")}）。`);
      return true;
    }
  }
  // 主檔存在但損壞時才從備份還原；主檔已被刪（null）時絕不讀備份——
  // 那代表另一分頁已清除進度，讀備份會讓舊進度在下次寫入時復活（H-R01）。
  // 備份讀取失敗時同樣不得當成「沒有備份」而回預設值：記憶體保持原樣、交易中止。
  if (mainRaw !== null) {
    const backupRes = store.getResult(BACKUP_KEY);
    if (!backupRes.ok) {
      saveReadFailed = true;
      saveUncertain = true;
      globalError("⚠️ 讀取備份存檔失敗（瀏覽器儲存無法讀取），為避免覆蓋進度，寫入已暫停。請重新整理頁面後再試。", "storage");
      return false;
    }
    const backupRaw = backupRes.value;
    if (backupRaw) {
      const result = validateSave(backupRaw, null);
      if (result) {
        save = withLocalAchievements(backupRaw, result.save);
        lastGoodMainRaw = backupRaw;
        saveLoaded = true;
        mainNeedsRepairRaw = backupRaw;
        saveMsg("主存檔損壞，已從備份還原。建議重新下載一份備份檔。");
        if (result.dropped.length) saveMsg(`已清理異常資料（${result.dropped.join("、")}）。`);
        // 修復主檔：鎖內同步做（已持有鎖時），鎖外排程非同步修復；修復函式
        // 寫前會重讀確認，絕不覆蓋清除或較新的進度。
        if (saveLockDepth > 0) repairMainFromBackupSync(backupRaw);
        else scheduleBackupRepair(backupRaw);
        return true;
      }
    }
  }
  const prevSave = save;
  /* M-R7-01：只有記憶體裡已經是空白預設進度時，才沿用既有 saveId（讓空進度
   * 兩次載入的 ID 一致，匯出不誤判 stale）。若記憶體裡是剛被清除的有效進度，
   * 絕對不得沿用舊 ID：否則清除後重建出內容相同的進度時，舊快照的
   * saveId＋revision＋內容鍵三者全數相符，ABA 比對會被繞過。 */
  const prevIsEmptyDefault = prevSave && prevSave.revision === 0
    && Array.isArray(prevSave.favorites) && prevSave.favorites.length === 0
    && prevSave.collections && Object.keys(prevSave.collections).length === 0
    && Array.isArray(prevSave.draws) && prevSave.draws.length === 0
    && prevSave.achievementIds.length === 0;
  const prevSaveId = prevIsEmptyDefault && typeof prevSave.saveId === "string" && prevSave.saveId
    ? prevSave.saveId : null;
  save = defaultSave();
  // 讀不到任何有效存檔：同步清空上一次有效主檔的快取，否則跨分頁清除後，
  // 本分頁下次寫入會把已刪除的舊備份復活。
  lastGoodMainRaw = null;
  // 空進度沒有持久化檔案可錨定世代 ID：只有沿用空白預設的 ID，才不會讓
  // 空進度匯出因兩次載入 ID 不同而誤判 export-stale（見上方 M-R7-01）。
  if (prevSaveId) save.saveId = prevSaveId;
  // lastSeenMainRaw 保持入口處觀察到的主檔現況（null＝確認無主檔，損壞字串＝
  // 主檔損壞待覆寫），不要清成 null，否則損壞主檔會被誤判為「從未存在」。
  saveLoaded = true;
  return false;
}
/* 備份修復（H-R01，必須在鎖內呼叫）：重讀主檔與備份，確認主檔仍損壞、
 * 備份仍是 loadSave 看到的那一份，才寫回；主檔已被清除或已有新內容時
 * 絕不動手。回傳 { ok, reason }，reason 僅供除錯，不當成功回報。 */
function repairMainFromBackupSync(expectedBackupRaw) {
  if (!expectedBackupRaw) return { ok: false, reason: "no-backup" };
  const mainRes = store.getResult(SAVE_KEY);
  if (!mainRes.ok) return { ok: false, reason: "read-error" };
  const mainRaw = mainRes.value;
  if (mainRaw === null) return { ok: false, reason: "cleared" };
  if (validateSave(mainRaw, null)) return { ok: true, reason: "already-ok" };
  const backupRes = store.getResult(BACKUP_KEY);
  if (!backupRes.ok) return { ok: false, reason: "read-error" };
  const backupRaw = backupRes.value;
  if (backupRaw !== expectedBackupRaw) return { ok: false, reason: "changed" };
  if (!validateSave(backupRaw, null)) return { ok: false, reason: "invalid-backup" };
  const w = store.set(SAVE_KEY, backupRaw);
  if (!w.ok) return w;
  const verifyRes = store.getResult(SAVE_KEY);
  if (!verifyRes.ok || verifyRes.value !== backupRaw) return { ok: false, reason: "verify" };
  lastSeenMainRaw = backupRaw;
  lastGoodMainRaw = backupRaw;
  mainNeedsRepairRaw = null;
  return { ok: true };
}
/* 待處理修復去重（L-R5-02）：同一份備份的修復只排一次，storage 事件連發
 * 不會堆出多個鎖請求；修復本身寫前仍會重讀確認，過期待辦自行取消。 */
let pendingRepairRaw = null;
async function scheduleBackupRepair(expectedBackupRaw) {
  if (!expectedBackupRaw) return;
  if (pendingRepairRaw === expectedBackupRaw) return;
  pendingRepairRaw = expectedBackupRaw;
  let r;
  try {
    r = await withSaveLock(() => repairMainFromBackupSync(expectedBackupRaw));
  } catch {
    r = { ok: false, reason: "lock-error" };
  } finally {
    if (pendingRepairRaw === expectedBackupRaw) pendingRepairRaw = null;
  }
  if (r && !r.ok && (r.reason === "invalid-backup" || r.reason === "verify" || r.reason === "unavailable" || r.reason === "quota" || r.reason === "read-error")) {
    globalError("⚠️ 主存檔損壞，已從備份還原到畫面，但寫回主檔失敗，請立刻下載備份檔保存進度。", "storage");
  }
}
/* 寫入 next（預設為目前 save）：先驗證、再寫主檔、讀回確認、最後才輪轉備份（A01、A03）。
 * 驗證時不過濾店家 ID（傳 null）：目錄回退舊版時，未知 ID 的紀錄要保留，
 * 否則寫入後會永久遺失；顯示時本來就會過濾未知店家。
 * 寫入前比對主檔是否變動（H01、P0-1）：基準是本分頁最後一次觀察到的主檔內容
 *（lastSeenMainRaw，三態：從未觀察／確認無主檔／已確認的內容）。
 * 另一分頁寫入了更新的進度、或在別處清除了進度時，本分頁的寫入必須拒絕，
 * 不得靜悄悄覆蓋別人的進度或把已清除的舊進度寫回去復活。
 * 驗證器清掉任何紀錄時也拒絕（H02 後盾）：記憶體裡的 save 一律是 loadSave
 * 清理過的乾淨版本，這裡出現 dropped 代表本次要寫入的內容本身有問題
 *（例如另一分頁剛抽了同一間店），必須拒絕、不得回報成功。
 * H-R5-02：主檔讀取失敗時立即回傳 read-error，不得用「沒有主檔」當基準寫入。 */
function persistSave(next = save) {
  const raw = JSON.stringify(next);
  const check = validateSave(raw, null);
  if (!check) return { ok: false, reason: "invalid" };
  if (check.dropped.length > 0) return { ok: false, reason: "dropped", dropped: check.dropped };
  const cleaned = check.save;
  const earned = applyEarnedAchievements(cleaned);
  // 無 ID 或只有確定性 legacy ID 的舊檔：寫入時 mint 一個真實世代 ID 存檔，
  // 之後載入就以此為準；清除後重建的進度一定是新的 defaultSave ID，不會重用。
  if (!cleaned.saveId || typeof cleaned.saveId !== "string" || cleaned.saveId.startsWith("legacy-")) {
    cleaned.saveId = newSaveId();
  }
  // 主檔 revision（P0-1）：匯入舊備份後寫入時 revision 不可倒退，要以目前主檔為基準遞增。
  const curRes = store.getResult(SAVE_KEY);
  if (!curRes.ok) return { ok: false, reason: "read-error" };
  const currentRaw = curRes.value;
  const baseRaw = currentRaw || lastGoodMainRaw;
  let baseRev = 0;
  if (baseRaw) {
    try {
      const d = JSON.parse(baseRaw);
      if (Number.isInteger(d.revision) && d.revision >= 0) baseRev = d.revision;
    } catch { /* 損壞的主檔視為 revision 0；基準比對在下方仍會處理 */ }
  }
  cleaned.revision = Math.max(
    Number.isInteger(next.revision) ? next.revision : 0,
    baseRev,
  ) + 1;
  cleaned.updatedAt = new Date().toISOString();
  const cleanedRaw = JSON.stringify(cleaned);
  const prevGood = lastGoodMainRaw;
  if (lastSeenMainRaw === undefined) {
    // 從未觀察過主檔：絕不能假設它是空的。主檔已存在時拒絕寫入，交給呼叫端
    // 先 loadSave 再重做；確認沒有主檔時才建立基準、放行首次寫入。
    if (currentRaw !== null) return { ok: false, reason: "conflict" };
    lastSeenMainRaw = null;
  }
  if (currentRaw !== lastSeenMainRaw) {
    // 不要清掉 lastGoodMainRaw：它是「記憶體裡的進度已過期」的標記，清掉後
    // 下一次寫入就會把舊進度寫回去復活。保留標記，直到 storage 事件或重載同步狀態。
    return { ok: false, reason: currentRaw === null ? "cleared" : "conflict" };
  }
  const w = store.set(SAVE_KEY, cleanedRaw);
  if (!w.ok) return w;
  const back1 = store.getResult(SAVE_KEY);
  if (!back1.ok || back1.value !== cleanedRaw) {
    // 讀回可能只是短暫失敗：再讀一次才定論；仍不一致視為「寫入結果不確定」，
    // 呼叫端不得宣稱「未計入」（M-R06），要請使用者重新整理確認。
    const back2 = store.getResult(SAVE_KEY);
    if (!back2.ok || back2.value !== cleanedRaw) return { ok: false, reason: "verify" };
  }
  let backupOk = true;
  if (prevGood && prevGood !== cleanedRaw) {
    // 備份寫入失敗不能靜悄悄當成功（容量不足時主檔已存、備份沒存）。
    backupOk = store.set(BACKUP_KEY, prevGood).ok;
  }
  lastGoodMainRaw = cleanedRaw;
  lastSeenMainRaw = cleanedRaw;
  save = cleaned;
  return { ok: true, backupOk, earned };
}
/* 統一的進度交易入口（H03）：所有修改主檔或備份的操作——抽卡、收藏、匯入、
 * 匯出日期、清除進度、備份修復——都走同一把 Web Lock，在鎖內才
 *「讀最新存檔 → 算下一狀態 → 寫入 → 驗證」，讀寫之間沒有競爭窗口。
 * 注意：主檔被刪且之前有有效存檔時不重讀，保留「已清除」標記，交給 persistSave 拒絕；
 * 否則 loadSave 會把標記清掉、讓舊進度復活（第四次複審回歸）。 */
const SAVE_LOCK_TIMEOUT_MS = 10000;
function locksSupported() {
  return typeof navigator !== "undefined" && navigator.locks
    && typeof navigator.locks.request === "function";
}
/* 無鎖降級是否必須停寫（H-R02）：本地儲存是跨分頁共用的，但瀏覽器不支援
 * Web Locks 時，讀→算→寫之間沒有任何互斥保證，兩個分頁可能各自顯示成功、
 * 最後只留下一份進度——靜默遺失無法用「多比對幾次」修掉。與其假裝成功，
 * 不如明確停寫：抽卡、收藏、匯入、清除一律拒絕並提示原因，瀏覽、搜尋、
 * 匯出（唯讀）仍可使用。localStorage 被封鎖時是單分頁記憶體暫存，沒有
 * 跨分頁競態，不受限。 */
function saveWritesBlocked() {
  return store.available() && !locksSupported();
}
async function withSaveLock(fn) {
  if (saveWritesBlocked()) return { ok: false, reason: "no-lock" };
  if (!store.available()) {
    // 記憶體模式（M-R5-04）：localStorage 被封鎖時是單分頁暫存，根本不與
    // 其他分頁共用儲存，Web Locks 沒有意義——即使鎖 API 存在且會拒絕，
    // 也不該擋住記憶體操作。
    saveLockDepth++;
    try {
      return await fn();
    } finally {
      saveLockDepth--;
    }
  }
  if (locksSupported()) {
    // 等候逾時（M-R01）：AbortSignal.timeout 優先；不支援的環境用
    // AbortController＋計時器模擬，逾時要真的取消等待中的請求，不能只
    // 用 Promise.race 回傳逾時、卻把舊請求留在佇列裡繼續執行。
    let signal;
    let timedOut = false;
    let timer = null;
    let ctrl = null;
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
      signal = AbortSignal.timeout(SAVE_LOCK_TIMEOUT_MS);
    } else if (typeof AbortController !== "undefined") {
      ctrl = new AbortController();
      signal = ctrl.signal;
      timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, SAVE_LOCK_TIMEOUT_MS);
    }
    const options = signal ? { signal } : {};
    let callbackError = null;
    try {
      return await navigator.locks.request(SAVE_LOCK_NAME, options, async () => {
        saveLockDepth++;
        try {
          return await fn();
        } catch (e) {
          callbackError = e;
          throw e;
        } finally {
          saveLockDepth--;
        }
      });
    } catch (e) {
      if (callbackError && e === callbackError) {
        // 交易本身的錯誤（例如 abortTransaction 的 reason）：照原樣回傳，
        // 不是鎖的問題；沒有 reason 的程式錯誤仍拋出，保持可診斷性。
        if (e && typeof e.reason === "string") return { ok: false, reason: e.reason };
        throw e;
      }
      // 鎖請求本身被拒或逾時：一律轉為明確原因，不拋未處理 rejection（M-R01）。
      // AbortSignal.timeout 產生 TimeoutError；AbortController 備援產生 AbortError。
      if (timedOut || (e && (e.name === "TimeoutError" || e.name === "AbortError"))) {
        return { ok: false, reason: "lock-timeout" };
      }
      return { ok: false, reason: "lock-error" };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  saveLockDepth++;
  try {
    return await fn();
  } finally {
    saveLockDepth--;
  }
}
/* 在交易內中止：buildNext 丟出帶 reason 的錯誤，persistUnderLock 轉為
 * { ok:false, reason }，不寫入、不回報成功。 */
function abortTransaction(reason) {
  const e = new Error(reason);
  e.reason = reason;
  throw e;
}
/* 鎖內重讀最新存檔（H-R5-02）：讀取失敗時回傳 read-error，呼叫端必須中止交易，
 * 不得把讀不到的主檔當成空白進度。主檔被刪且之前有有效存檔時不重讀，保留
 * 「已清除」標記，交給 persistSave 拒絕；否則 loadSave 會把標記清掉、讓舊進度復活
 *（第四次複審回歸）。 */
function refreshSaveUnderLock() {
  const curRes = store.getResult(SAVE_KEY);
  if (!curRes.ok) return { ok: false, reason: "read-error" };
  if (curRes.value !== null || lastGoodMainRaw === null) {
    loadSave();
    if (saveReadFailed) return { ok: false, reason: "read-error" };
  }
  return { ok: true };
}
async function persistUnderLock(buildNext) {
  const run = () => {
    try {
      const fresh = refreshSaveUnderLock();
      if (!fresh.ok) return fresh;
      const next = buildNext(save);
      if (!next) return { ok: false, reason: "conflict" };
      return persistSave(next);
    } catch (e) {
      if (e && typeof e.reason === "string") return { ok: false, reason: e.reason };
      throw e;
    }
  };
  return withSaveLock(run);
}
function persistFailureText(r) {
  return r.reason === "quota" ? "瀏覽器儲存空間不足"
    : r.reason === "invalid" ? "存檔內容驗證失敗"
    : r.reason === "dropped" ? "部分紀錄驗證失敗（可能另一分頁剛抽了同一間店）"
    : r.reason === "cleared" ? "進度已在另一分頁清除"
    : r.reason === "conflict" ? "進度已被另一分頁更新"
    : r.reason === "lock-timeout" ? "另一分頁正在寫入，等候逾時"
    : r.reason === "lock-error" ? "跨分頁鎖定失敗"
    : r.reason === "no-lock" ? "此瀏覽器不支援跨分頁鎖定，寫入已停用（請改用新版瀏覽器）"
    : r.reason === "verify" ? "寫入後讀回確認失敗，結果不確定"
    : r.reason === "read-error" ? "讀取存檔失敗（儲存無法讀取）"
    : r.reason === "export-stale" ? "匯出期間進度已有更新"
    : r.reason === "import-stale" ? "另一分頁剛更新了進度"
    : r.reason === "import-too-large" ? "這個備份檔還原後會太大"
    : r.reason === "date-changed" ? "抽卡期間已跨日"
    : "瀏覽器儲存不可用";
}
/* 寫入失敗的統一處理：失敗時絕對不顯示成功（A03）。
 * 衝突時重讀最新存檔、更新畫面，提示使用者再操作一次；
 * 已清除時不重讀（保留標記，避免把舊進度寫回去復活），提示重新整理。
 * 文字要精確：操作是「未套用」，不是「只暫存在這個分頁」（舊文案有誤，
 * 失敗的操作根本沒有被套用，也沒有東西可匯出保住它）。 */
function reportPersistFailure(r, saveMessage) {
  if (r.reason === "conflict") {
    loadSave();
    renderAll({ refit: false });
    globalError("⚠️ 另一分頁剛更新了進度，已重新載入最新進度，請再操作一次。", "storage");
    saveMsg("⚠️ 進度已被另一分頁更新，請再操作一次。");
    return false;
  }
  if (r.reason === "cleared") {
    globalError("⚠️ 進度已在另一分頁清除。請重新整理頁面後再操作。", "storage");
    saveMsg("⚠️ 進度已在另一分頁清除，請重新整理頁面後再操作。");
    return false;
  }
  if (r.reason === "verify") {
    // 寫入結果不確定：主檔可能已寫入成功，不得宣稱「未套用」誘導重做（M-R06）。
    // 先重新同步核對（M-R5-05）：同步成功時記憶體已是最新主檔；仍讀不到時
    // 暫停抽卡，直到重新載入或恢復同步（saveUncertain 由 loadSave 清除）。
    saveUncertain = true;
    loadSave();
    renderAll({ refit: false });
    globalError("⚠️ 寫入結果無法確認（寫入後讀回失敗）。已重新載入最新進度，請先確認進度是否已有本次操作，再決定是否重做。", "storage");
    saveMsg("⚠️ 寫入結果無法確認，請先查看最新進度再重做。");
    return false;
  }
  if (r.reason === "import-stale") {
    loadSave();
    renderAll({ refit: false });
    globalError("⚠️ 另一分頁剛更新了進度，還原已取消（目前進度未被覆蓋）。請確認最新進度後，再還原一次。", "storage");
    saveMsg("⚠️ 另一分頁剛更新了進度，還原已取消，請確認後再還原一次。");
    return false;
  }
  if (r.reason === "no-lock") {
    globalError("⚠️ 此瀏覽器不支援跨分頁鎖定（Web Locks），寫入已停用。請改用支援跨分頁鎖定的新版瀏覽器；瀏覽、搜尋與匯出仍可使用。", "storage");
    saveMsg("⚠️ 此瀏覽器不支援跨分頁鎖定，寫入已停用。");
    return false;
  }
  const why = persistFailureText(r);
  globalError(`⚠️ 進度沒存下來（${why}）。本次操作未套用，請再試一次；需要備份可到「手帖 → 存檔與備份」下載備份檔。`, "storage");
  saveMsg(saveMessage || `⚠️ 存檔寫入失敗（${why}），進度尚未保存。`);
  return false;
}
function saveMsg(t) {
  const el = document.getElementById("save-msg");
  if (el) el.textContent = t;
}
/* 主檔＋備份實際佔用的位元組數（A09：不再宣稱固定上限）。 */
function saveBytes() {
  const enc = new TextEncoder();
  const mainRes = store.getResult(SAVE_KEY);
  const backupRes = store.getResult(BACKUP_KEY);
  const main = mainRes.ok ? (mainRes.value || "") : "";
  const backup = backupRes.ok ? (backupRes.value || "") : "";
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
/* 目錄執行期驗證（P0-2）：優先用與驗證腳本共用的 scripts/catalog-schema.mjs；
 * 動態 import 失敗（舊瀏覽器／離線快取缺檔）時退回舊的輕量檢查，不得因此整站掛掉。 */
let catalogSchemaPromise = null;
function loadCatalogSchema() {
  if (!catalogSchemaPromise) {
    // 動態 import 加 5 秒逾時（M-R10）；失敗不永久快取，下次呼叫可重試。
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("schema 載入逾時")), 5000));
    catalogSchemaPromise = Promise.race([import("./scripts/catalog-schema.mjs"), timeout]).catch((e) => {
      console.warn("共用目錄 schema 載入失敗，改用輕量檢查：", e);
      catalogSchemaPromise = null;
      return null;
    });
  }
  return catalogSchemaPromise;
}
function isValidCatalog(data) {
  if (!Array.isArray(data) || data.length === 0) return false;
  // 輕量檢查也要涵蓋渲染與抽卡必填的結構（M-R10／M-R5-03）：缺 meal_tags 的目錄
  // 會讓 checkEligibility 在 includes 上拋 TypeError，不得放行；hours 出現 [null]、
  // must_order／push_points／boo_points 不是字串陣列同樣會在渲染時拋 TypeError。
  const isStrArray = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");
  const validHours = (hours) => {
    if (hours === null || hours === undefined) return true;
    if (typeof hours !== "object" || Array.isArray(hours)) return false;
    for (const h of Object.values(hours)) {
      if (h === "closed") continue;
      if (!Array.isArray(h) || h.length === 0) return false;
      for (const r of h) {
        if (!r || typeof r !== "object") return false;
        const o = parseTime(r.opens);
        const c = parseTime(r.closes, { allow24: true });
        if (!Number.isFinite(o) || !Number.isFinite(c) || o === c) return false;
      }
    }
    return true;
  };
  return data.every((s) => s && typeof s === "object"
    && typeof s.id === "string" && typeof s.name === "string"
    && RARITIES.includes(s.rarity)
    && typeof s.score === "number" && Number.isFinite(s.score)
    && Array.isArray(s.meal_tags)
    && validHours(s.hours)
    && (s.must_order === undefined || s.must_order === null || isStrArray(s.must_order))
    && (s.push_points === undefined || s.push_points === null || isStrArray(s.push_points))
    && (s.boo_points === undefined || s.boo_points === null || isStrArray(s.boo_points))
    && typeof s.lat === "number" && typeof s.lng === "number"
    && typeof s.city === "string" && typeof s.cuisine === "string");
}
async function loadCatalog() {
  const schema = await loadCatalogSchema();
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
      if (schema) {
        // 共用 schema：單店欄位＋公式重算＋筆數與 manifest 一致，任一項不過就進備援。
        const v = schema.validateCatalog(data);
        if (v.errors.length > 0) throw new Error(`目錄內容格式錯誤：${v.errors[0]}`);
        if (manifestData && manifestData.count && v.counts.total !== manifestData.count
          && url === manifestData.catalog) {
          throw new Error(`目錄筆數 ${v.counts.total} 與 manifest.count=${manifestData.count} 不符`);
        }
      } else if (!isValidCatalog(data)) {
        throw new Error("目錄內容格式錯誤");
      }
      // 備援目錄可能仍含已合併的別名店家（M-R03）：先正規化再用，別名不得
      // 出現在 shopById、候選池或按鈕上。
      shops = canonicalizeCatalog(data);
      const usingPrevious = manifestData && url === manifestData.previous;
      manifest = manifestData || {
        version: "?", updatedAt: "?", count: shops.length,
        catalog: url, previous: null,
      };
      shopById = new Map(shops.map((s) => [s.id, s]));
      return {
        ok: true, usedUrl: url,
        fromFallback: !manifestData || url !== manifestData.catalog,
        // 回退時顯示實際使用的版本，不拿新版日期配舊版資料（P0-2）。
        usedVersion: usingPrevious
          ? (manifestData.previousVersion || `上一版 ${url}`)
          : manifest.version,
      };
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
/* 揭曉／彈窗前先預載照片（最多等 800ms）：照片沒到就翻牌，使用者會先看到灰色空白區。 */
function preloadPhoto(url) {
  return new Promise((resolve) => {
    if (!url) return resolve();
    const im = new Image();
    const done = () => resolve();
    im.onload = done; im.onerror = done;
    im.src = url;
    setTimeout(done, 800);
  });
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
function directionsUrl(shop) {
  const u = new URL("https://www.google.com/maps/dir/");
  u.searchParams.set("api", "1");
  u.searchParams.set("destination", shop.coord_estimated || !Number.isFinite(shop.lat) || !Number.isFinite(shop.lng)
    ? [shop.name, shop.address, shop.city].filter(Boolean).join(" ")
    : `${shop.lat},${shop.lng}`);
  return u.toString();
}
function resultVisitHTML(shop, visit) {
  if (!visit) return "";
  const date = visit.date === taipeiToday() ? "今天" : visit.date;
  const dish = (shop.must_order || []).find((m) => typeof m === "string" && m.trim());
  return `<div class="result-visit">
    <p><strong>${esc(date)} ${esc(visit.time)} 抵達</strong><span>依已查核時段，預計有營業</span></p>
    ${dish ? `<p class="result-dish"><strong>推薦必點</strong><span>${esc(dish)}</span></p>` : ""}
    <a class="result-directions" href="${esc(directionsUrl(shop))}" target="_blank" rel="noopener"
       aria-label="去這家：用 Google 地圖導航到${esc(shop.name)}">去這家 <span aria-hidden="true">↗</span></a>
    ${shop.coord_estimated ? '<small>店家位置約略，出發前請確認地址。</small>' : ""}
  </div>`;
}
/* 五星顯示：評分四捨五入成滿 5 顆星（小卡／大卡的主角列），數字評分仍在 aria-label 裡。 */
function starsHTML(shop) {
  const r = Number(shop.rating);
  const filled = Number.isFinite(r) ? Math.max(0, Math.min(5, Math.round(r))) : 0;
  const label = Number.isFinite(r) ? `評分 ${r} 分（${shop.rating_count || 0} 則）` : "尚無評分";
  return `<span class="stars" role="img" aria-label="${esc(label)}">${"★".repeat(filled)}${"☆".repeat(5 - filled)}</span>`;
}
/* 16～24 字一句話介紹：取第一則推文（去掉【Google評論】前綴），
 * 沒有推文就用料理＋必點湊一句，超過 24 字截斷加刪節號。 */
function shortIntro(shop) {
  const raw = ((shop.push_points || [])[0] || "").replace(/^【[^】]*】\s*/, "").trim()
    || ((shop.must_order || [])[0] ? `${shop.cuisine}必點${shop.must_order[0]}` : shop.cuisine || "");
  const text = raw.replace(/\s+/g, "");
  return text.length > 24 ? text.slice(0, 24) + "…" : text;
}

/* ---------- 卡片 ----------
 * opts.eager：抽卡揭曉的當次卡片用 eager（不要等 lazy 觸發才載圖）；列表維持 lazy。
 * opts.compact：下方小卡（圖鑑列表／收藏）：代表色＋圓形食物照＋店名＋地區＋星星，
 *   詳細資訊不塞卡面，點卡片開彈窗再看。
 * opts.big：揭曉／結果的大卡：食物照約佔卡面 60%＋店名＋五星＋16～24 字介紹，
 *   詳細資訊同樣點「詳細資訊」開彈窗再看。預設（無 opts）是完整詳細卡，只用在彈窗裡。 */
function cardHTML(shop, opts = {}) {
  const photo = photoFor(shop);
  const category = cuisineCategory(shop.cuisine);
  const emoji = CUISINE_EMOJI[category] || "🍽️";
  const media = photo
    ? `<img src="${esc(photo)}" alt="${esc(shop.name)}" loading="${opts.eager ? "eager" : "lazy"}" decoding="async" data-emoji="${esc(emoji)}" data-category="${esc(category)}">`
    : `<div class="no-photo"><span class="no-photo-emoji">${esc(emoji)}</span><span class="no-photo-label">${esc(category)}</span></div>`;
  const got = save.collections[shop.id];
  const faved = save.favorites.includes(shop.id);
  const rarity = RARITIES.includes(shop.rarity) ? shop.rarity : "R";
  const score = Number.isFinite(Number(shop.score)) ? Number(shop.score) : 0;
  /* 第三批：營業狀態（當下台北時間，查核過期算休息中）＋距離（有定位才顯示，約略座標標示約略）。 */
  const openStatus = getOpenStatus(shop);
  const openBadge = openStatus.status === "open"
    ? `<span class="open-status open">🟢 營業中</span>`
    : openStatus.status === "closed"
      ? `<span class="open-status closed">⚫ 休息中</span>`
      : "";
  const dist = userLocation && userDistances.has(shop.id)
    ? `<span class="distance">📍 ${esc(formatDistance(userDistances.get(shop.id), shop.coord_estimated))}</span>`
    : "";
  const statusRow = (openBadge || dist)
    ? `<div class="card-status">${openBadge}${dist}</div>` : "";
  const favBtn = `<button class="fav-btn ${faved ? "faved" : ""}" data-fav="${esc(shop.id)}" aria-pressed="${faved}">${faved ? "★ 已收藏" : "☆ 收藏"}</button>`;
  /* 小卡：圓形食物照＋店名＋地區＋星星，代表色在圓框與左緣；點整張卡開彈窗。 */
  if (opts.compact) {
    const compactCard = `<article class="card compact rarity-${rarity}${got ? " is-owned" : ""}" data-id="${esc(shop.id)}" tabindex="0" role="button" aria-label="${esc(shop.name)}，點開看詳細資訊">
    <div class="card-media">${media}<span class="rarity ${rarity}">${rarity}</span></div>
    <div class="card-body">
      <h3>${esc(shop.name)}${got ? '<span class="got-badge">已抽到</span>' : ""}</h3>
      <div class="compact-meta">${esc(shop.city)} ${esc(shop.district || "")}</div>
      <div class="compact-stars">${starsHTML(shop)}<span class="compact-rating">${esc(ratingText(shop))}</span></div>
      ${statusRow}
    </div>
    <div class="card-actions">${favBtn}</div>
  </article>`;
    if (rarity === "UR") {
      return `<div class="card-wrap slim rarity-UR"><i class="card-corner c-tl" aria-hidden="true"></i><i class="card-corner c-tr" aria-hidden="true"></i><i class="card-corner c-bl" aria-hidden="true"></i><i class="card-corner c-br" aria-hidden="true"></i><i class="card-ribbon" aria-hidden="true"></i>${compactCard}</div>`;
    }
    return compactCard;
  }
  /* 大卡：食物照＋店名＋五星＋一句話介紹；詳細資訊收進彈窗。 */
  if (opts.big) {
    const bigCard = `<article class="card big rarity-${rarity}${got ? " is-owned" : ""}" data-id="${esc(shop.id)}">
    <div class="card-media">${media}<span class="rarity ${rarity}">${rarity}</span><span class="score-chip">${esc(score)} 分</span></div>
    <div class="card-body">
      <h3>${esc(shop.name)}${got ? '<span class="got-badge">已抽到</span>' : ""}</h3>
      <div class="big-stars">${starsHTML(shop)}</div>
      <p class="card-intro">${esc(shortIntro(shop))}</p>
      ${resultVisitHTML(shop, opts.visit)}
      <div class="card-actions">
        ${favBtn}
        <button class="share-btn" data-share="${esc(shop.id)}" aria-label="分享 ${esc(shop.name)} 的連結">🔗 分享</button>
        <button class="btn detail-btn" data-action="shop-detail" data-shop="${esc(shop.id)}">📖 詳細資訊</button>
      </div>
    </div>
  </article>`;
    /* UR 大卡同樣包九宮格金框（揭曉區的大卡容器已限寬置中）。 */
    if (rarity === "UR") {
      return `<div class="card-wrap rarity-UR"><i class="card-corner c-tl" aria-hidden="true"></i><i class="card-corner c-tr" aria-hidden="true"></i><i class="card-corner c-bl" aria-hidden="true"></i><i class="card-corner c-br" aria-hidden="true"></i><i class="card-ribbon" aria-hidden="true"></i>${bigCard}</div>`;
    }
    return bigCard;
  }
  const must = (shop.must_order || []).slice(0, 5).map((m) => `<span>${esc(m)}</span>`).join("");
  const push = (shop.push_points || []).slice(0, 3);
  const boo = (shop.boo_points || []).slice(0, 3);
  const card = `<article class="card rarity-${rarity}${got ? " is-owned" : ""}" data-id="${esc(shop.id)}">
    <div class="card-media">${media}<span class="rarity ${rarity}">${rarity}</span><span class="score-chip">圖鑑評分 ${esc(score)} 分</span></div>
    <div class="card-body">
      <h3>${esc(shop.name)}${got ? '<span class="got-badge">已抽到</span>' : ""}</h3>
      <div class="rating-line">${shop.rating != null ? "店家星等 " : ""}${esc(ratingText(shop))}</div>
      ${statusRow}
      <p class="meta">${esc(shop.city)} ${esc(shop.district || "")} · ${esc(shop.cuisine)}<br>${esc(shop.address || "")}${shop.coord_estimated ? "（位置約略）" : ""}<br>🕒 ${esc(shop.hours_text || "營業時間見店家公告")}</p>
      ${must ? `<div class="must">必點：${must}</div>` : ""}
      ${(push.length || boo.length) ? `<details><summary>網友怎麼說</summary>
        ${push.length ? `<div>👍 推：<ul>${push.map((p) => `<li>${esc(p)}</li>`).join("")}</ul></div>` : ""}
        ${boo.length ? `<div>👎 噓：<ul>${boo.map((p) => `<li>${esc(p)}</li>`).join("")}</ul></div>` : ""}
      </details>` : ""}
      <div class="card-actions">
        ${favBtn}
        <button class="share-btn" data-share="${esc(shop.id)}" aria-label="分享 ${esc(shop.name)} 的連結">🔗 分享</button>
        <a href="${esc(mapsUrl(shop))}" target="_blank" rel="noopener">📍 Google 地圖</a>
      </div>
    </div>
  </article>`;
  /* UR 大卡：外層容器包九宮格金框（避開 .card 的 overflow: hidden），
   * 四角雕花同一張 gold-corner.svg 用 CSS 翻轉套用，頂部再壓一條金色緞帶。 */
  if (rarity === "UR") {
    return `<div class="card-wrap rarity-UR"><i class="card-corner c-tl" aria-hidden="true"></i><i class="card-corner c-tr" aria-hidden="true"></i><i class="card-corner c-bl" aria-hidden="true"></i><i class="card-corner c-br" aria-hidden="true"></i><i class="card-ribbon" aria-hidden="true"></i>${card}</div>`;
  }
  return card;
}
/* 店家詳細資訊彈窗：點小卡／大卡的「詳細資訊」開啟，內容就是完整詳細卡。
 * 彈窗內的收藏／分享沿用文件層級委派，不另接線；關閉時焦點回到觸發的卡片。 */
let dialogReturnFocus = null;
function openShopDialog(shop, trigger) {
  const dlg = document.getElementById("shop-dialog");
  const body = document.getElementById("shop-dialog-body");
  if (!dlg || !body || !shop) return;
  dialogReturnFocus = trigger && trigger.isConnected ? trigger : null;
  body.innerHTML = cardHTML(shop, { eager: true });
  if (typeof dlg.showModal === "function") dlg.showModal();
  else dlg.setAttribute("open", "");
  const closeBtn = dlg.querySelector(".dialog-close");
  if (closeBtn) closeBtn.focus();
}
function closeShopDialog() {
  const dlg = document.getElementById("shop-dialog");
  if (!dlg || !dlg.open) return;
  dlg.close();
  if (dialogReturnFocus && dialogReturnFocus.focus) dialogReturnFocus.focus();
  dialogReturnFocus = null;
}
document.addEventListener("click", (e) => {
  const t = e.target;
  if (!t || typeof t.closest !== "function") return;
  /* 彈窗內的按鈕／連結／details 不觸發開窗；小卡的收藏鈕也不觸發（只收藏）。 */
  if (t.closest("button, a, summary, input, select, textarea, [data-action]")) return;
  const card = t.closest(".card.compact, .card.big");
  if (!card) return;
  const shop = shopById.get(card.dataset.id || "");
  if (shop) openShopDialog(shop, card);
});
document.addEventListener("keydown", (e) => {
  if ((e.key === "Enter" || e.key === " ") && e.target && e.target.classList && e.target.classList.contains("compact")) {
    e.preventDefault();
    const shop = shopById.get(e.target.dataset.id || "");
    if (shop) openShopDialog(shop, e.target);
  }
});
document.getElementById("shop-dialog").addEventListener("click", (e) => {
  if (e.target === e.currentTarget) closeShopDialog();
});
document.getElementById("shop-dialog").addEventListener("close", () => {
  if (dialogReturnFocus && dialogReturnFocus.focus) dialogReturnFocus.focus();
  dialogReturnFocus = null;
});
/* 圖片載入失敗時換成料理 emoji 佔位（D06：集中在捕獲階段處理，不用 inline onerror） */
document.addEventListener("error", (e) => {
  const img = e.target;
  if (!img || img.tagName !== "IMG" || !img.dataset.emoji) return;
  const div = document.createElement("div");
  div.className = "no-photo";
  const emoji = document.createElement("span");
  emoji.className = "no-photo-emoji";
  emoji.textContent = img.dataset.emoji;
  div.appendChild(emoji);
  if (img.dataset.category) {
    const label = document.createElement("span");
    label.className = "no-photo-label";
    label.textContent = img.dataset.category;
    div.appendChild(label);
  }
  img.replaceWith(div);
}, true);
/* 有趣空狀態（第二批 D）：每種都有 emoji 視覺＋標題＋文案＋下一步按鈕，不要留白。
 * data-action 由文件層級的 delegated listener 處理（見「空狀態按鈕」一節）。 */
function emptyStateHTML(visual, title, text, actionLabel, action, tab) {
  const btn = action === "clear-filters"
    ? `<button class="btn" data-action="clear-filters">${esc(actionLabel)}</button>`
    : `<button class="btn" data-action="goto-tab" data-tab="${esc(tab || "")}">${esc(actionLabel)}</button>`;
  return `<div class="empty-state" role="status">
    <div class="empty-visual" aria-hidden="true">${esc(visual)}</div>
    <p class="empty-title">${esc(title)}</p>
    <p class="empty-text">${esc(text)}</p>
    ${btn}
  </div>`;
}
function getFilters() {
  return {
    q: (document.getElementById("q").value || "").trim().toLowerCase(),
    city: document.getElementById("f-city").value,
    meal: document.getElementById("f-meal").value,
    rarity: document.getElementById("f-rarity").value,
    cuisine: document.getElementById("f-cuisine").value,
    sort: document.getElementById("f-sort").value,
    openOnly: !!document.getElementById("f-open").checked,
  };
}
function filteredShops() {
  const f = getFilters();
  let list = shops.filter((s) => {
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
  /* 第三批：「現在有開」只看當下台北時間＋查核未過期（不含抽卡的餐別／30 分鐘條件）。 */
  if (f.openOnly) list = list.filter((s) => getOpenStatus(s).status === "open");
  /* 地圖可視範圍篩選：開啟時只留地圖框得住的店（用真實座標判，不用位移後的標記位置）。 */
  if (mapBoundsOnly && map && typeof map.getBounds === "function") {
    try {
      const bounds = map.getBounds();
      if (bounds && typeof bounds.contains === "function") {
        list = list.filter((s) => bounds.contains([s.lat, s.lng]));
      }
    } catch { /* 地圖還沒準備好時不篩選 */ }
  }
  /* 第三批：「離我最近」依直線距離排序（只在前端算）；同距離時維持目錄順序。 */
  if (f.sort === "nearby" && userLocation) {
    list = list.map((s, i) => [s, i])
      .sort(([a, ia], [b, ib]) => {
        const da = userDistances.get(a.id) ?? Infinity;
        const db = userDistances.get(b.id) ?? Infinity;
        return (da - db) || (ia - ib);
      })
      .map(([s]) => s);
  }
  return list;
}
/* 清除全部篩選（第三批：含排序與「現在有開」；位置本身保留，不必重新授權）。
 * opts 透傳給 renderCards（例如清除按鈕要列表淡入動畫）。 */
function clearFilters(opts = {}) {
  document.getElementById("q").value = "";
  document.getElementById("f-city").value = "";
  document.getElementById("f-meal").value = "";
  document.getElementById("f-rarity").value = "";
  document.getElementById("f-cuisine").value = "";
  document.getElementById("f-sort").value = "";
  document.getElementById("f-open").checked = false;
  mapBoundsOnly = false;
  const boundsBtn = document.getElementById("map-bounds-btn");
  if (boundsBtn) {
    boundsBtn.classList.remove("active");
    boundsBtn.setAttribute("aria-pressed", "false");
    boundsBtn.textContent = "🗺️ 只看地圖裡的店";
  }
  setLocationStatus("");
  renderCards(opts);
}
/* 「營業中／休息中」每分鐘重算（第三批）：只更新徽章文字，不重建卡片；
 * 若「現在有開」篩選開著，成員可能變動，改走整列重繪（不重設地圖視角）。 */
function refreshOpenStatus() {
  if (!appReady) return;
  const openEl = document.getElementById("f-open");
  if (openEl && openEl.checked) { renderCards({ refit: false }); return; }
  const badges = document.querySelectorAll ? document.querySelectorAll("#cards .open-status") : [];
  for (const badge of badges) {
    const card = badge.closest ? badge.closest(".card") : null;
    const shop = card && card.dataset ? shopById.get(card.dataset.id) : null;
    if (!shop) continue;
    const st = getOpenStatus(shop);
    badge.classList.toggle("open", st.status === "open");
    badge.classList.toggle("closed", st.status === "closed");
    badge.textContent = st.status === "open" ? "🟢 營業中" : st.status === "closed" ? "⚫ 休息中" : "";
    badge.hidden = st.status === "unknown";
  }
}
/* 搜尋無結果的空狀態梗：同一組篩選條件看到同一句，換條件就換一句。 */
const EMPTY_JOKES = [
  "這個組合連新竹都找不到——你是不是在找火星美食？",
  "查無此店！但你的想像力值得一張 R 卡。",
  "空空如也，連老闆都去吃飯了。換個關鍵字試試？",
  "這間店可能還沒開，或只存在你的夢裡。",
  "搜尋結果：0 間。建議：放寬條件，或直接去抽卡讓命運決定。",
];
function renderCards(opts = {}) {
  const list = filteredShops();
  document.getElementById("count").textContent = `共 ${list.length} 間（全部 ${shops.length} 間）${mapBoundsOnly ? " · 只顯示地圖範圍內的店" : ""}`;
  const cardsEl = document.getElementById("cards");
  const joke = EMPTY_JOKES[hashString(JSON.stringify(getFilters())) % EMPTY_JOKES.length];
  cardsEl.innerHTML = list.map((s) => cardHTML(s, { compact: true })).join("")
    || emptyStateHTML("🔍", "找不到符合的店",
      joke, "🧹 清除全部篩選", "clear-filters");
  /* 篩選變更過渡：只動列表容器本身（短淡入），不逐張動畫 156 張卡；搜尋輸入不觸發（避免打字時閃爍）。 */
  if (opts.animate && canAnimate()) {
    cardsEl.classList.remove("cards-in");
    void cardsEl.offsetWidth; // 強制重排，讓動畫重新播放
    cardsEl.classList.add("cards-in");
  }
  renderMapMarkers(list, opts.refit !== false);
}
/* 空狀態按鈕（delegated）：清除篩選／跳分頁。target 沒有 closest 時（測試 stub 的自訂 target）直接略過。 */
document.addEventListener("click", (e) => {
  const t = e.target;
  if (!t || typeof t.closest !== "function") return;
  const btn = t.closest("[data-action]");
  if (!btn) return;
  const action = btn.dataset.action;
  if (action === "clear-filters") {
    clearFilters({ animate: true });
  } else if (action === "goto-shop") {
    /* 幸運店：把店名填進搜尋框、切到圖鑑分頁，讓使用者直接看到那間店。 */
    const shop = shopById.get(btn.dataset.shop || "");
    const qEl = document.getElementById("q");
    if (shop && qEl) {
      clearFilters();
      qEl.value = shop.name;
      const tabBtn = tabButtons.find((b) => b.dataset.tab === "guide");
      if (tabBtn) selectTab(tabBtn, true);
      renderCards({ animate: true });
    }
  } else if (action === "alternate-draw" && drawPhase === "idle") {
    const arrival = document.getElementById("arrival");
    const city = document.getElementById("draw-city");
    const next = alternateDrawFilters(currentMeal, arrival.value, city.value);
    if (next && next.time === btn.dataset.time && next.city === btn.dataset.city) {
      arrival.value = next.time;
      city.value = next.city;
    }
    refreshDrawUI();
    const focus = document.querySelector("#draw-btn:not(:disabled), #draw-note button");
    if (focus) focus.focus();
  } else if (action === "goto-tab") {
    const tabBtn = tabButtons.find((b) => b.dataset.tab === btn.dataset.tab);
    if (tabBtn) selectTab(tabBtn, true);
  } else if (action === "tasting-draw") {
    const book = TASTING_BOOKS.find(({ key }) => key === btn.dataset.book);
    if (!book) return;
    const plan = tastingDrawPlan(tastingAlbum(save, book), book.city);
    if (!plan) { renderTastingAlbum(book); return; }
    selectTab(document.getElementById("tab-btn-draw"));
    document.querySelector(`#meal-pick [data-meal="${plan.meal}"]`).click();
    document.getElementById("arrival").value = plan.time;
    document.getElementById("draw-city").value = book.city;
    document.getElementById("pool-preview-stamps").checked = true;
    document.getElementById("pool-preview").open = true;
    refreshDrawUI();
    document.getElementById("draw-btn").focus({ preventScroll: true });
  } else if (action === "reveal-skip") {
    finishReveal();
  } else if (action === "reveal-close") {
    closeRevealScene();
  } else if (action === "reveal-pilgrimage") {
    const today = taipeiToday();
    const progress = window.pilgrimageProgress?.(save, today);
    const plan = btn.dataset.day === today && progress?.stamps === 1 && !progress.complete
      ? pilgrimageDrawPlan(progress) : null;
    if (!plan || plan.meal !== btn.dataset.meal || plan.time !== btn.dataset.time || plan.city !== btn.dataset.city) {
      const note = document.createElement("p");
      note.className = "reward-pilgrimage";
      note.setAttribute("role", "status");
      btn.replaceWith(note);
      note.textContent = "巡禮進度或卡池已變更，可回抽卡頁確認。";
      document.querySelector('#draw-result [data-action="reveal-close"]')?.focus({ preventScroll: true });
      return;
    }
    closeRevealScene(false);
    applyPilgrimageDrawPlan(plan);
  } else if (action === "reveal-reopen") {
    if (lastResultShop && drawPhase === "idle") openRevealScene(true);
  } else if (action === "reveal-collection") {
    closeRevealScene(false);
    selectTab(document.getElementById("tab-btn-collection"), true);
  } else if (action === "shop-detail") {
    const shop = shopById.get(btn.dataset.shop || "");
    if (shop) openShopDialog(shop, btn);
  } else if (action === "close-dialog") {
    closeShopDialog();
  }
});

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
    // 可視範圍篩選開著時，拖地圖、縮放就重篩列表（不重設視角，避免自己觸發自己）。
    if (typeof map.on === "function") {
      map.on("moveend", () => { if (mapBoundsOnly) renderCards({ refit: false }); });
    }
    document.getElementById("map").insertAdjacentHTML("afterend",
      '<p class="map-legend">標記大小＝稀有度：<span><i class="dot r"></i>R 小</span><span><i class="dot sr"></i>SR</span><span><i class="dot ssr"></i>SSR</span><span><i class="dot ur"></i>UR 大＋金圈</span><span><i class="dot est"></i>虛線＝位置約略</span><span>同一點多間店時，點標記看全部</span></p>');
    return true;
  } catch (e) {
    console.warn("地圖初始化失敗：", e);
    map = null;
    markerLayer = null;
    fallback();
    return false;
  }
}
/* ---------- 地圖標記：座標相近的店要各自可點 ----------
 * 定因（第二輪第一批，靜態盤點）：155 間都有合法座標、相異座標 155 組；
 * 12 個「消失」標記中 1 個是同座標重疊（shop-088／142，本批已合併），
 * 其餘 11 個是 60 公尺內成群的店（最大一群在城隍廟中山路 75 號一帶，合併後仍有 7 間擠在 74 公尺內），
 * 在預設縮放下標記互相蓋住、只有最上面那個點得到。
 * 修法：(1) 50 公尺內的成員各從自己的真實座標往外位移約 16 公尺（角度依 id 排序均分，可重現）；
 * (2) 同群店家的 popup 列出該群全部店家，每間都有「看卡片」連結，任何縮放都點得到；
 * (3) R／SR／SSR／UR 半徑 5／7／9／11＋邊框粗細區分，不再只靠顏色；
 * (4) coord_estimated 的店用虛線邊框；(5) UR 加一圈金色光暈（裝飾用，加在 map 上，不佔 markerLayer 數量）。
 * 驗收：markerLayer.getLayers().length ＝ 篩選後卡片數；實機要再數一次可視 distinct 標記數。 */
const MARKER_GROUP_METERS = 50;
const MARKER_JITTER_METERS = 16;
function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
/* Union-Find：兩兩距離 < 50 公尺就併成同一群。 */
function proximityGroups(list) {
  const parent = new Map(list.map((s) => [s.id, s.id]));
  const find = (x) => {
    while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); }
    return x;
  };
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      if (haversineMeters(list[i].lat, list[i].lng, list[j].lat, list[j].lng) < MARKER_GROUP_METERS) {
        const ri = find(list[i].id), rj = find(list[j].id);
        if (ri !== rj) parent.set(ri, rj);
      }
    }
  }
  const groups = new Map();
  for (const s of list) {
    const r = find(s.id);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(s);
  }
  return groups;
}
/* 同群成員各從自己的真實座標往外移 16 公尺，角度依 id 排序均分（確定性、可重現）。 */
function spreadPositions(list, groups) {
  const pos = new Map();
  for (const members of groups.values()) {
    const sorted = [...members].sort((a, b) => a.id.localeCompare(b.id));
    sorted.forEach((s, i) => {
      if (sorted.length === 1) { pos.set(s.id, [s.lat, s.lng]); return; }
      const angle = (2 * Math.PI * i) / sorted.length;
      const dLat = (MARKER_JITTER_METERS * Math.cos(angle)) / 111320;
      const dLng = (MARKER_JITTER_METERS * Math.sin(angle)) / (111320 * Math.cos((s.lat * Math.PI) / 180));
      pos.set(s.id, [s.lat + dLat, s.lng + dLng]);
    });
  }
  return pos;
}
function markerPopup(shop, group) {
  const score = Number.isFinite(Number(shop.score)) ? Number(shop.score) : 0;
  let html = `<b>${esc(shop.name)}</b><br>${esc(shop.rarity)} · ${esc(score)} 分 · ${esc(shop.cuisine)}${shop.coord_estimated ? " · 位置約略" : ""}<br><a href="#" data-shop="${esc(shop.id)}">看卡片 ↓</a>`;
  if (group.length > 1) {
    const others = group.filter((g) => g.id !== shop.id).sort((a, b) => a.id.localeCompare(b.id));
    html += `<hr>📍 這裡還有 ${others.length} 間店：<br>`
      + others.map((o) => `<a href="#" data-shop="${esc(o.id)}">${esc(o.name)}</a>（${esc(o.rarity)}）`).join("<br>");
  }
  return html;
}
let urHalos = [];
function renderMapMarkers(list, refit = true) {
  if (!map || !markerLayer) return;
  markerLayer.clearLayers();
  for (const h of urHalos) map.removeLayer(h);
  urHalos = [];
  const groups = proximityGroups(list);
  const positions = spreadPositions(list, groups);
  const groupOf = new Map();
  for (const members of groups.values()) for (const s of members) groupOf.set(s.id, members);
  for (const s of list) {
    const color = rarityColor(s.rarity);
    const style = MARKER_STYLE[s.rarity] || MARKER_STYLE.R;
    const opts = {
      radius: style.radius, color, weight: style.weight,
      fillColor: color, fillOpacity: 0.7,
    };
    if (s.coord_estimated) opts.dashArray = "4 3";
    const m = L.circleMarker(positions.get(s.id), opts);
    m.bindPopup(markerPopup(s, groupOf.get(s.id) || [s]));
    m.addTo(markerLayer);
    if (s.rarity === "UR" && typeof L.circle === "function") {
      urHalos.push(L.circle(positions.get(s.id), {
        radius: 45, color, weight: 2, fill: false, interactive: false,
      }).addTo(map));
    }
  }
  if (refit && list.length > 0) {
    const bounds = L.latLngBounds(list.map((s) => positions.get(s.id)));
    map.fitBounds(bounds.pad(0.08));
  }
}
document.getElementById("map").addEventListener("click", (e) => {
  const a = e.target.closest("[data-shop]");
  if (!a) return;
  e.preventDefault();
  focusShopCard(a.dataset.shop);
});

/* ---------- 分享連結（第三批）：複製 ?shop=xxx ----------
 * 成功：提示列＋按鈕文字雙重回饋（不要只改按鈕文字一瞬間）；
 * clipboard 失敗／不可用：把完整連結顯示在提示列（停留 8 秒），讓使用者手動複製。 */
document.addEventListener("click", async (e) => {
  const t = e.target;
  if (!t || typeof t.closest !== "function") return;
  const btn = t.closest("[data-share]");
  if (!btn) return;
  const url = shareUrlFor(btn.dataset.share);
  let copied = false;
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(url);
      copied = true;
    }
  } catch { copied = false; }
  if (copied) {
    showToast(`✅ 連結已複製：${url}`);
    const original = btn.textContent;
    btn.textContent = "✅ 已複製";
    setTimeout(() => { btn.textContent = original; }, 2500);
  } else {
    showToast(`複製失敗，請手動複製連結：${url}`, 8000);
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

/* 地圖可視範圍篩選：開著時列表只留地圖框得住的店，拖地圖、縮放就跟著換一批；
 * 關掉就回到全部。地圖還沒建好時按了也沒關係，建好後下次 render 才生效。 */
document.getElementById("map-bounds-btn").addEventListener("click", (e) => {
  const btn = e.currentTarget;
  mapBoundsOnly = !mapBoundsOnly;
  btn.classList.toggle("active", mapBoundsOnly);
  btn.setAttribute("aria-pressed", String(mapBoundsOnly));
  btn.textContent = mapBoundsOnly ? "🗺️ 只看地圖裡的店 ✓" : "🗺️ 只看地圖裡的店";
  renderCards({ refit: false });
});

/* ---------- 收藏切換（先確認存檔成功才更新畫面，A03；只更新按鈕，不重建卡片與地圖，D02） ----------
 * H03：收藏走同一把鎖，在鎖內讀最新存檔再決定加／取消；未確認寫入成功前
 * 不更新按鈕，寫入中按鈕停用、忽略連點。寫入失敗時按鈕維持原狀。 */
/* 同店待處理集合（M-R04）：同一店家在圖鑑卡片、收藏頁、抽卡結果可能同時
 * 有多顆按鈕，只鎖單一 DOM 按鈕擋不住連續反向切換；同店交易進行中，
 * 所有入口一律忽略。 */
const pendingFavShops = new Set();
document.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-fav]");
  if (!btn) return;
  const id = btn.dataset.fav;
  if (btn.disabled || pendingFavShops.has(id)) return; // 交易進行中，忽略連點
  // 操作意圖以按下當下按鈕顯示的狀態為準（M-R5-02）：按鈕顯示 ☆（aria-pressed=false）
  // 時是「收藏」，即使記憶體已含該店——另一分頁剛收藏、本站按鈕還沒同步時，
  // 以記憶體推導意圖會把「收藏」執行成「取消」。沒有 aria-pressed 的舊按鈕
  // 才退回以記憶體判斷。鎖內對最新進度冪等執行，兩個分頁同時按下「收藏」
  // 不會互相抵銷成取消（M-R04）。
  const pressed = btn.getAttribute("aria-pressed");
  const intended = pressed === "true" ? false : pressed === "false" ? true : !save.favorites.includes(id);
  pendingFavShops.add(id);
  const shopBtns = [...document.querySelectorAll(`[data-fav="${CSS.escape(id)}"]`)];
  for (const b of shopBtns) b.disabled = true;
  btn.disabled = true;
  try {
    let r;
    try {
      r = await persistUnderLock((fresh) => {
        const hasFresh = fresh.favorites.includes(id);
        const nextFavs = intended
          ? (hasFresh ? fresh.favorites : [...fresh.favorites, id])
          : fresh.favorites.filter((x) => x !== id);
        return { ...fresh, favorites: nextFavs };
      });
    } catch (err) {
      // 未預期的寫入錯誤：不讓 Promise rejection 懸在外面（M-R01），明示失敗。
      reportPersistFailure({ ok: false, reason: "lock-error" }, "⚠️ 收藏切換失敗（寫入錯誤），沒有更動。");
      return;
    }
    if (!r.ok) {
      reportPersistFailure(r, `⚠️ 收藏切換失敗（${persistFailureText(r)}），沒有更動。`);
      return;
    }
    if (r.backupOk === false) {
      globalError("⚠️ 主存檔已儲存，但備份寫入失敗（可能是儲存空間不足）。請到「手帖 → 存檔與備份」下載備份檔。", "storage");
      saveMsg("⚠️ 備份寫入失敗，請盡快下載一份備份檔。");
    } else if (storageAvailable) {
      clearWarning("storage");
    }
    const faved = save.favorites.includes(id);
    document.querySelectorAll(`[data-fav="${CSS.escape(id)}"]`).forEach((b) => {
      b.classList.toggle("faved", faved);
      b.setAttribute("aria-pressed", String(faved));
      b.textContent = faved ? "★ 已收藏" : "☆ 收藏";
      /* 星星切換動畫：只彈被點的那顆星（250ms token）；結束後移除 class，免得下次不播。 */
      if (canAnimate()) {
        b.classList.remove("just-toggled");
        void b.offsetWidth;
        b.classList.add("just-toggled");
        setTimeout(() => b.classList.remove("just-toggled"), 300);
      }
    });
    /* 交易重讀到其他店家的收藏變動時，也同步刷新相關按鈕（M-R5-02）：
     * 只更新狀態、不播動畫，否則舊按鈕會一直顯示與記憶體不符的狀態。 */
    document.querySelectorAll("[data-fav]").forEach((b) => {
      if (b.dataset.fav === id) return;
      const fav = save.favorites.includes(b.dataset.fav);
      b.classList.toggle("faved", fav);
      b.setAttribute("aria-pressed", String(fav));
      b.textContent = fav ? "★ 已收藏" : "☆ 收藏";
    });
    celebrateAchievements(r.earned);
    /* 收藏頁／存檔頁在眼前才即時重繪，否則標 dirty、切過去再繪（抽卡揭曉時不搶主執行緒）。 */
    if (document.getElementById("tab-collection").classList.contains("active")) renderCollection();
    else collectionDirty = true;
    if (document.getElementById("tab-save").open) renderSaveInfo();
  } finally {
    pendingFavShops.delete(id);
    for (const b of shopBtns) b.disabled = false;
    btn.disabled = false;
  }
});

/* ---------- 抽卡 ---------- */
function drawsToday(meal) {
  const today = taipeiToday();
  return save.draws.filter((d) => d.mealDate === today && d.meal === meal);
}
function drawCandidates(meal, arrivalTime, cityFilter) {
  return drawCandidatesFrom(save, meal, arrivalTime, cityFilter, taipeiToday());
}
/* 以指定的存檔狀態算候選池：UI 用目前 save；抽卡交易在鎖內用 fresh 存檔重算（H02），
 * 所以另一分頁剛抽過的店一定會被排除，不會抽出重複店家。 */
function drawCandidatesFrom(saveObj, meal, arrivalTime, cityFilter, today) {
  const arrival = new Date(`${today}T${arrivalTime}:00+08:00`);
  const drawnToday = new Set(saveObj.draws
    .filter((d) => d.mealDate === today && d.meal === meal)
    .map((d) => canonicalShopId(d.shopId)));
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
/* 保留既有「近七天沒抽過優先」與保底規則；主題提示和正式抽卡共用。 */
function prioritizeNewShops(candidates, progress, meal) {
  const weekAgo = taipeiToday(-7);
  const recentIds = new Set(progress.draws
    .filter((d) => d.mealDate >= weekAgo).map((d) => canonicalShopId(d.shopId)));
  const freshPool = candidates.filter((c) => !recentIds.has(c.id));
  const highCount = (list) => list.filter((c) => c.rarity === "SSR" || c.rarity === "UR").length;
  if (freshPool.length && !(progress.pity[meal] >= PITY_TRIGGER && highCount(freshPool) < PITY_MIN_HIGH && highCount(candidates) >= PITY_MIN_HIGH)) {
    return freshPool;
  }
  return candidates;
}
/* Only suggest settings that produce a real pool. Keep the chosen meal and
 * prefer the selected city; widen the area only if no time works there. */
function alternateDrawFilters(meal, time, city) {
  const today = taipeiToday();
  const minute = parseTime(time);
  const times = [...MEALS[meal].times].sort((a, b) =>
    Math.abs(parseTime(a) - minute) - Math.abs(parseTime(b) - minute)
      || parseTime(b) - parseTime(a));
  for (const candidateCity of city ? [city, ""] : [""]) {
    for (const candidateTime of times) {
      if (candidateCity === city && candidateTime === time) continue;
      const { candidates } = drawCandidatesFrom(save, meal, candidateTime, candidateCity, today);
      if (candidates.length) return { time: candidateTime, city: candidateCity };
    }
  }
  return null;
}
/* ---------- 今日巡禮 ---------- */
let pilgrimageDay = "";
function pilgrimageDrawPlan(progress) {
  if (!appReady || saveUncertain || saveWritesBlocked()) return null;
  const date = taipeiToday();
  const city = document.getElementById("draw-city").value;
  for (const poolCity of city ? [city, ""] : [""]) {
    for (const meal of MEALS_LIST) {
      if (progress.meals.includes(meal)) continue;
      const { def, times } = MEALS[meal];
      for (const time of [def, ...times.filter((t) => t !== def)]) {
        if (drawCandidatesFrom(save, meal, time, poolCity, date).candidates.length) {
          return { meal, time, city: poolCity };
        }
      }
    }
  }
  return null;
}
function renderPilgrimage() {
  const el = document.getElementById("daily-pilgrimage");
  const date = taipeiToday();
  const state = window.pilgrimageProgress?.(save, date);
  if (!el || !appReady || !state) return;
  pilgrimageDay = date;
  const total = el.querySelector("#pilgrimage-total");
  const goal = el.querySelector("#pilgrimage-goal");
  const list = el.querySelector("#pilgrimage-stamps");
  const btn = el.querySelector("#pilgrimage-go");
  el.hidden = false;
  el.classList.toggle("is-complete", state.complete);
  total.textContent = state.complete ? "今日完成" : `${state.stamps} / ${state.target}`;
  list.innerHTML = MEALS_LIST.map((meal) => {
    const done = state.meals.includes(meal);
    return `<li class="${done ? "is-stamped" : ""}"><span aria-hidden="true">${done ? "✓" : "○"}</span><span>${MEALS[meal].label}</span><span class="sr-only">${done ? "已蓋章" : "尚未蓋章"}</span></li>`;
  }).join("");
  if (state.complete) {
    btn.hidden = false;
    btn.textContent = "看我的收藏";
    goal.textContent = save.achievementIds.includes("pilgrimage-three")
      ? "「巡禮常客」已解鎖，明天再一起逛！"
      : `這趟完成了！「巡禮常客」 ${state.days} / 3 天`;
    return;
  }
  const plan = pilgrimageDrawPlan(state);
  btn.hidden = !plan;
  if (plan) btn.textContent = `去蓋${MEALS[plan.meal].label}章`;
  goal.textContent = !plan ? "目前沒有其他可抽的餐別。"
    : !save.achievementIds.includes("pilgrimage-first") ? "首趟完成可獲得稱號「風城巡禮者」。"
    : save.achievementIds.includes("pilgrimage-three") ? "「巡禮常客」已解鎖，今天再走一趟。"
    : `「巡禮常客」 ${state.days} / 3 天，不用連續。`;
}
document.getElementById("pilgrimage-go").addEventListener("click", () => {
  const state = window.pilgrimageProgress?.(save);
  if (!state) return;
  if (state.complete) {
    selectTab(document.getElementById("tab-btn-collection"), true);
    return;
  }
  const plan = pilgrimageDrawPlan(state); // 重新核對候選；不替玩家送出抽卡。
  if (!plan) { renderPilgrimage(); return; }
  applyPilgrimageDrawPlan(plan);
});
function applyPilgrimageDrawPlan(plan) {
  selectTab(document.getElementById("tab-btn-draw"));
  document.querySelector(`#meal-pick [data-meal="${plan.meal}"]`).click();
  document.getElementById("arrival").value = plan.time;
  document.getElementById("draw-city").value = plan.city;
  document.getElementById("pool-preview-stamps").checked = false;
  refreshDrawUI();
  window.scrollTo({ top: 0, behavior: "instant" });
  document.getElementById("draw-btn").focus({ preventScroll: true });
}
/* 保底是否真的會觸發：保底進度滿了，且目前候選池高稀有店 ≥ 3 間（C04；抽卡與 UI 共用同一判斷）。 */
function isPityAvailable(candidates, pityCount) {
  if (pityCount < PITY_TRIGGER) return false;
  return candidates.filter((c) => c.rarity === "SSR" || c.rarity === "UR").length >= PITY_MIN_HIGH;
}
/* 抽卡按鈕的統一狀態（Codex 3.2）：揭曉期間按鈕保持可用、文字變「立即揭曉」；
 * 寫入中才暫時停用；次數用完或候選池為空時停用——但最後一抽的揭曉期間仍可按（left 已是 0，
 * 若只看 left 會把「立即揭曉」也停用）。 */
function renderPoolFeature(available, preferred = new Map()) {
  const feature = document.getElementById("pool-feature");
  if (!feature || drawPhase !== "idle" || !document.getElementById("tab-draw").classList.contains("active")) return;
  const relevant = preferred.size ? available.filter(({ id }) => preferred.has(id)) : available;
  const first = [...RARITIES].reverse().map((rank) => relevant.find(({ rarity }) => rarity === rank)).find(Boolean);
  const shop = first && shopById.get(first.id);
  feature.hidden = !shop;
  if (!shop) return;
  const stamp = preferred.get(shop.id);
  const key = `${shop.id}:${stamp || ""}`;
  if (feature.dataset.feature === key) return;
  feature.dataset.feature = key;
  const rarity = shop.rarity;
  const [tier, sigils] = REWARD_RANK[rarity];
  const category = cuisineCategory(shop.cuisine);
  feature.innerHTML = `<button type="button" class="pool-feature-card rarity-${rarity}"
    data-action="shop-detail" data-shop="${esc(shop.id)}" aria-label="查看卡池預覽：${esc(shop.name)}">
    <span class="pool-feature-portrait">
      <img src="${rewardArtFor(shop)}" alt="" width="120" height="150" decoding="async">
      <span class="pool-feature-caption">料理示意</span>
    </span>
    <span class="pool-feature-copy">
      <span class="pool-feature-heading">✦ ${stamp ? `${esc(stamp)}食印` : "卡池精選"}</span>
      <span class="pool-feature-rank">${rarity}・${tier} <span aria-hidden="true">${sigils}</span></span>
      <strong>${esc(shop.name)}</strong>
      <small>${esc([shop.city, category === "其他" ? null : category].filter(Boolean).join("・"))}</small>
      <span class="pool-feature-link">查看店卡 ›</span>
      <small>抽卡候選，非保證獎勵</small>
    </span>
  </button>`;
}
function renderPoolPreview(candidates, meal, left) {
  const preview = document.getElementById("pool-preview");
  if (!preview) return;
  const pool = appReady && left > 0 && !saveUncertain && drawPhase === "idle"
    ? prioritizeNewShops(candidates, save, meal) : [];
  const available = isPityAvailable(pool, save.pity[meal])
    ? pool.filter((card) => card.rarity === "SSR" || card.rarity === "UR") : pool;
  preview.hidden = !available.length;
  if (preview.hidden) { renderPoolFeature([]); return; }
  const count = `${available.length} 間`;
  const badge = document.getElementById("pool-preview-count");
  if (badge.textContent !== count) badge.textContent = count;
  const onlyStamps = document.getElementById("pool-preview-stamps").checked;
  const groups = new Map(TASTING_BOOKS.flatMap((book) => tastingAlbum(save, book)).filter((slot) => !slot.collected.length)
    .map((slot) => [slot.label, available.filter((card) => slot.ids.includes(card.id))]));
  const stampById = new Map([...groups].flatMap(([label, cards]) => cards.map(({ id }) => [id, label])));
  renderPoolFeature(available, onlyStamps ? stampById : undefined);
  const poolNote = document.getElementById("pool-preview-stamp-note");
  const stampNote = stampById.size
    ? `本池有 ${stampById.size} 間可補食印的店。只篩預覽，不影響抽卡。`
    : "這池沒有能補新食印的店。只篩預覽，不影響抽卡。";
  if (poolNote.textContent !== stampNote) poolNote.textContent = stampNote;
  const list = document.getElementById("pool-preview-cards");
  let cards;
  if (onlyStamps) {
    // 每種尚缺食印至少秀一間；其餘店家接在後面，不漏掉可收集的目標。
    cards = [...groups.values()].flatMap((group) => group.slice(0, 1))
      .concat([...groups.values()].flatMap((group) => group.slice(1)));
  } else {
    const byRank = [...RARITIES].reverse().map((rank) =>
      available.filter((card) => card.rarity === rank));
    cards = byRank.flatMap((tier) => tier.slice(0, 1));
    if (cards.length < 3) cards.push(...byRank.flatMap((tier) => tier.slice(1)).slice(0, 3 - cards.length));
    cards = cards.slice(0, 3);
  }
  list.hidden = cards.length === 0;
  const ids = cards.map((card) => card.id);
  const key = ids.map((id) => `${id}:${stampById.get(id) || ""}`).join(",");
  if (list.dataset.cards === key) return;
  list.dataset.cards = key;
  list.innerHTML = ids.map((id) => {
    const shop = shopById.get(id);
    if (!shop) return "";
    return `<li class="pool-preview-card rarity-${shop.rarity}">
      <button type="button" data-action="shop-detail" data-shop="${esc(id)}">
        <img src="${rewardArtFor(shop)}" alt="" width="120" height="80" loading="lazy">
        <span class="pool-preview-rank">${shop.rarity}</span>
        <strong>${esc(shop.name)}</strong><small>${esc(shop.city)}</small>
        ${stampById.has(id) ? `<span class="pool-preview-food-stamp">${esc(stampById.get(id))}食印</span>` : ""}
      </button>
    </li>`;
  }).join("");
}

function refreshDrawUI(opts = {}) {
  const meal = currentMeal;
  const info = MEALS[meal];
  const sel = document.getElementById("arrival");
  const prevArrival = sel.value;
  sel.innerHTML = info.times.map((t) => `<option value="${t}">${t}</option>`).join("");
  sel.value = info.times.includes(prevArrival) ? prevArrival : info.def;
  const used = drawsToday(meal).length;
  const left = Math.max(0, MAX_DRAWS_PER_MEAL - used);
  const remainingByMeal = Object.fromEntries(MEALS_LIST.map((m) =>
    [m, m === meal ? left : Math.max(0, MAX_DRAWS_PER_MEAL - drawsToday(m).length)]));
  const otherMealsLeft = MEALS_LIST.some((m) => m !== meal && remainingByMeal[m] > 0);
  for (const mealButton of document.querySelectorAll("#meal-pick .meal-btn")) {
    const count = mealButton.querySelector(".meal-count");
    if (count) {
      const label = `剩 ${remainingByMeal[mealButton.dataset.meal]} 次`;
      if (count.textContent !== label) count.textContent = label;
    }
  }
  const pity = save.pity[meal];
  const cityFilter = document.getElementById("draw-city").value;
  const { candidates, reasons } = appReady
    ? drawCandidates(meal, sel.value, cityFilter)
    : { candidates: [], reasons: {} };
  const pityReady = isPityAvailable(candidates, pity);
  renderPoolPreview(candidates, meal, left);
  let status = `今天${info.label}還能抽 ${left} 次 · 保底進度 ${pity}/${PITY_TRIGGER}`;
  if (pity >= PITY_TRIGGER) {
    status += pityReady
      ? (left ? "（本次必出 SSR／UR）" : "（保底已滿，留到下次可抽）")
      : `（保底已滿；目前可抽的 SSR／UR 店家不足 ${PITY_MIN_HIGH} 間，保底保留）`;
  }
  if (left <= 0) status += otherMealsLeft ? " · 可切換其他餐別" : " · 今天三餐的次數都已用完";
  // 候選池為空時停用抽卡按鈕並顯示具體原因（P0-3：例如查核過期導致全空）。
  const poolEmpty = appReady && candidates.length === 0;
  if (poolEmpty) {
    const top = topReason(reasons);
    // 「主要原因」是按嚴重程度排的，不是數量最多的那個（M-R11）；
    // 查核整批過期時，換地區／時間也沒用，直接提示等每週更新。
    const hint = top && top[0] === "verification_expired" ? "請等每週目錄更新後再來抽。" : "換個地區或抵達時間試試。";
    status += ` —— 這個時間沒有符合的店可以抽${top ? `（主要原因：${REASON_TEXT[top[0]]}，${top[1]} 間）` : ""}，${hint}`;
  }
  document.getElementById("draw-status").textContent = status;
  /* 華麗橢圓保底進度條：進度由 --pity-pct 控制（0～100%），末端星星跟著進度走；
   * 只呈現規則本身（4 次保底 SSR 或 UR），不寫「還差幾次 UR 確定」。 */
  const pityBar = document.getElementById("pity-bar");
  if (pityBar) {
    const pct = Math.min(100, Math.round((pity / PITY_TRIGGER) * 100));
    pityBar.style.setProperty("--pity-pct", `${pct}%`);
    const countEl = document.getElementById("pity-bar-count");
    if (countEl) countEl.textContent = `${pity} / ${PITY_TRIGGER}（${pct}%）`;
    const noteEl = document.getElementById("pity-bar-note");
    if (noteEl) {
      noteEl.textContent = pity >= PITY_TRIGGER
        ? (pityReady ? (left ? "本次保底：必出 SSR／UR" : "保底已滿，留到下次可抽")
          : `保底已滿，等可抽的 SSR／UR 店家滿 ${PITY_MIN_HIGH} 間`)
        : `同餐連抽 ${PITY_TRIGGER} 次 R／SR，卡池滿 ${PITY_MIN_HIGH} 間 SSR／UR 才發動`;
    }
  }
  const btn = document.getElementById("draw-btn");
  /* M-R5-05：寫入結果不確定且重同步失敗時暫停抽卡，直到重新載入或恢復同步，
   * 否則畫面次數可能與主檔不同、重抽會重複扣次數。 */
  btn.disabled = !appReady
    || saveUncertain
    || drawPhase === "committing"
    || (drawPhase !== "revealing" && (left <= 0 || poolEmpty));
  /* 抽卡按鈕是大字＋副標兩層（.draw-btn-label／.draw-btn-sub），只改文字不動結構，
   * 否則副標的抵達設定會被 textContent 蓋掉。 */
  const btnLabel = btn.querySelector(".draw-btn-label");
  const btnSub = btn.querySelector(".draw-btn-sub");
  const labelText = drawPhase === "revealing" ? "✨ 立即揭曉"
    : drawPhase === "committing" ? "抽卡中…"
    : saveUncertain ? "⚠️ 請重新整理確認進度"
    : left <= 0 ? `${info.label}抽完囉`
    : lastResultShop ? "🎲 再抽一張！"
    : "🎲 抽一張！";
  if (btnLabel) btnLabel.textContent = labelText;
  else btn.textContent = labelText;
  if (btnSub) {
    btnSub.textContent = drawPhase === "revealing" ? "點按立即揭曉"
      : left <= 0 ? (otherMealsLeft ? "切換上方餐別，看看其他時段" : "明天再來，保底進度會留著")
      : `${sel.value} 抵達 · ${cityFilter || "新竹市＋竹北"}`;
  }
  /* 抽完／空池的有趣提示面板（第二批 D）：不是按鈕單純變灰，要說明＋下一步。 */
  const noteEl = document.getElementById("draw-note");
  if (noteEl) {
    if (!appReady) {
      noteEl.innerHTML = "";
    } else if (left <= 0) {
      // 揭曉進行中不列店名：第二抽的店名會在結果揭曉前先洩漏（L-R06）。
      const names = drawPhase === "revealing" ? null : drawsToday(meal)
        .map((d) => { const s = shopById.get(canonicalShopId(d.shopId)); return s ? s.name : d.shopId; });
      const nextHint = otherMealsLeft ? "其他餐別還有剩餘次數。" : "明天再來抽，保底進度會留著。";
      noteEl.innerHTML = emptyStateHTML("🎉", `今天${info.label}的機會已用完`,
        names === null ? "這張卡即將揭曉！"
          : `這餐抽到：${names.join("、") || "—"}。${nextHint}`,
        "⭐ 看看我的圖鑑", "goto-tab", "collection");
    } else if (poolEmpty) {
      const top = topReason(reasons);
      const next = drawPhase === "idle" ? alternateDrawFilters(meal, sel.value, cityFilter) : null;
      if (next) {
        noteEl.innerHTML = `<div class="empty-state">
          <p class="empty-title">這個時段抽不到，試試這個？</p>
          <p class="empty-text">保留${esc(info.label)}，套用後再決定要不要抽，不會扣次數。</p>
          <button type="button" class="btn" data-action="alternate-draw" data-time="${esc(next.time)}" data-city="${esc(next.city)}">改用 ${esc(next.time)} · ${esc(next.city || "新竹市＋竹北")}</button>
        </div>`;
      } else {
        const hint = top && top[0] === "verification_expired" ? "查核已過期，請等每週目錄更新後再來抽。" : "這餐目前沒有其他可抽的時段。可換個餐別，或到圖鑑直接找店。";
        noteEl.innerHTML = emptyStateHTML("😴", "這個時間沒有可以抽的店",
          `${top ? `主要原因：${REASON_TEXT[top[0]]}（${top[1]} 間）。` : ""}${hint}`,
          "🗺️ 去圖鑑逛逛", "goto-tab", "guide");
      }
    } else {
      noteEl.innerHTML = "";
    }
  }
  /* 抽卡歷史等揭曉完成才更新（Codex 3.5）：揭曉前更新會在結果區下方先洩漏答案。
   * doDraw 成功路徑與 startReveal 會傳 updateHistory: false；showFinalResult 再補一次。 */
  if (opts.updateHistory !== false) renderHistory();
  renderCurrency();
}
/* HUD 只呈現已入冊和當日抽卡次數，不把它們看成貨幣。 */
function renderCurrency() {
  const bar = document.getElementById("currency-bar");
  if (!bar) return;
  const today = taipeiToday();
  const drawnToday = save.draws.filter((d) => d.mealDate === today).length;
  const left = Math.max(0, MAX_DRAWS_PER_MEAL * 3 - drawnToday);
  bar.innerHTML = `<span class="currency-pill hud-tally">圖鑑 <b>${ownedCollectionIds().length}/${shops.length}</b></span>
    <span class="currency-pill hud-tally">今日剩 <b>${left} 抽</b></span>`;
}
/* ---------- 小禾：美食圖鑑嚮導 ----------
 * 抽卡時搖晃蓄力跳、抽到 UR 跳起旋轉冒愛心星星、解鎖成就時慶祝＋對話泡泡；
 * 其他分頁縮成角落陪伴角色（body.mascot-corner，見 selectTab 與啟動時的預設）。
 * reduced-motion 時動畫由全域規則停掉，泡泡照常顯示。 */
const MASCOT_LINES = [
  "今天吃什麼？交給我吧！",
  "抽卡交給我，運氣交給你！",
  "新竹最好吃的，我都記得！",
  "餓了嗎？去抽一張！",
  "要不要看看巷子裡有什麼好吃的？",
];
let mascotBubbleTimer = null;
function mascotEl() { return document.querySelector(".hero .mascot"); }
function mascotWrapEl() { return document.querySelector(".mascot-wrap"); }
function setMascotMood(mood) {
  const m = mascotEl();
  const w = mascotWrapEl();
  if (!m) return;
  m.classList.remove("mascot-charging", "mascot-celebrate", "mascot-cheer");
  if (w) w.classList.remove("celebrating");
  if (!mood) return;
  m.classList.add("mascot-" + mood);
  if (mood === "celebrate" && w) w.classList.add("celebrating");
  if (mood === "celebrate" || mood === "cheer") {
    /* 一次性動作播完就收掉，回到待機動畫；charging 由 finishReveal／cancelReveal 收掉。 */
    setTimeout(() => {
      m.classList.remove("mascot-" + mood);
      if (w) w.classList.remove("celebrating");
    }, mood === "celebrate" ? 1000 : 750);
  }
}
function showMascotBubble(text, ms = 2600) {
  const b = document.getElementById("mascot-bubble");
  if (!b) return;
  b.textContent = text;
  b.hidden = false;
  if (mascotBubbleTimer) clearTimeout(mascotBubbleTimer);
  mascotBubbleTimer = setTimeout(() => { b.hidden = true; }, ms);
}
/* 點吉祥物：隨機一句打氣；角落模式也一樣能點。 */
document.querySelector(".hero .mascot").addEventListener("click", () => {
  setMascotMood("cheer");
  showMascotBubble(MASCOT_LINES[Math.floor(Math.random() * MASCOT_LINES.length)]);
});
/* 預設分頁是圖鑑：吉祥物一開始就是角落陪伴模式，切到抽卡分頁才回到主角位置（selectTab 切換）。 */
document.body.classList.add("mascot-corner");
/* ---------- 抽卡揭曉（第二批 A／B） ----------
 * 流程：doDraw 先寫入進度、成功才呼叫 startReveal；動畫只負責顯示，永遠不碰存檔。
 * 退出路徑：按鈕再按（handleDrawClick）、舞台內的立即揭曉鈕、Escape、切分頁、切餐別、
 * 改地區／抵達時間、切到背景分頁、系統切換 reduced-motion、計時器保底——全部走 finishReveal()。
 * finishReveal 可安全重複呼叫；計時器是主要結束條件，不依賴 animationend
 *（CSS 停動畫時 JS 不會空等，否則按鈕可能永久無法恢復）。 */
/* 揭曉用料理類型插畫，不冒充店家實拍或保證店家有販售圖中的餐點。 */
const REWARD_FOOD_ART = {
  "早餐": "breakfast", "拉麵": "ramen", "麵食": "noodles", "飯食": "rice",
  "火鍋": "hotpot", "咖啡": "cafe", "甜點烘焙": "cafe", "小吃": "snacks",
  "餃子包子": "snacks", "燒肉串燒": "grill", "印度": "curry", "義式": "pasta",
};
const REWARD_RANK = {
  R: ["稀有", "◆"], SR: ["特稀有", "◆◆"],
  SSR: ["極稀有", "◆◆◆"], UR: ["超稀有", "◆◆◆◆"],
};
const BREAD_STAMP = { label: "麵包", art: "bread-stamp", ids: ["shop-004", "shop-105"] };
function rewardArtFor(shop) {
  const art = BREAD_STAMP.ids.includes(shop.id) ? BREAD_STAMP.art
    : REWARD_FOOD_ART[cuisineCategory(shop.cuisine)] || "tasting";
  return `images/gacha/rewards/${art}.webp`;
}
function rewardCardHTML(shop) {
  const rarity = RARITIES.includes(shop.rarity) ? shop.rarity : "R";
  const [tier, sigils] = REWARD_RANK[rarity];
  const category = cuisineCategory(shop.cuisine);
  return `<article class="reward-card rarity-${rarity}">
    <div class="card-media reward-media">
      <img class="reward-art" src="${rewardArtFor(shop)}" alt="" decoding="async">
      <span class="reward-seal"><b>${rarity}</b> ${tier}</span>
      <span class="reward-art-note">料理示意</span>
    </div>
    <div class="reward-card-copy">
      <span class="reward-sigils" aria-hidden="true">${sigils}</span>
      <h3>${esc(shop.name)}</h3>
      <p>${esc([shop.city, category === "其他" ? "在地美食" : category].filter(Boolean).join("・"))}</p>
    </div>
  </article>`;
}
function openRevealScene(complete = false) {
  if (!document.getElementById("tab-draw").classList.contains("active")) return;
  const scene = document.getElementById("draw-reveal");
  if (!scene.open) scene.showModal();
  if (complete) scene.querySelector('[data-action="reveal-close"]')?.focus({ preventScroll: true });
  else scene.querySelector('[data-action="reveal-skip"]')?.focus({ preventScroll: true });
}
function closeRevealScene(restore = true) {
  const scene = document.getElementById("draw-reveal");
  if (!scene.open) return;
  scene.close();
  if (restore) {
    const primary = document.getElementById("draw-btn");
    const focus = primary.disabled ? document.querySelector("#meal-pick .meal-btn.active") : primary;
    focus?.focus({ preventScroll: true });
  }
}
document.getElementById("draw-reveal").addEventListener("cancel", (event) => {
  event.preventDefault();
  if (drawPhase === "revealing") finishReveal();
  else closeRevealScene();
});
function revealStageHTML(shop, pityWasReady) {
  const rarity = shop.rarity;
  const back = {
    R: ["🎴", "翻開看看今天吃什麼…"],
    SR: ["✨", "好料正在上桌…"],
    SSR: ["💜", "稀有之光正在凝聚…"],
    UR: ["👑", "傳說之卡，即將現身…"],
  }[rarity] || ["🎴", "翻開看看今天吃什麼…"];
  const pityNote = pityWasReady
    ? `<p class="pity-note">🔥 保底發動！這張必是 SSR 或 UR！</p>` : "";
  /* 金色光柱（R 沒有，SR 細一點、SSR／UR 粗）：蓄力段由 CSS 點亮，翻牌後淡出。 */
  const beam = rarity === "R" ? "" : `<div class="draw-beam" aria-hidden="true"></div>`;
  return `${pityNote}<div class="draw-stage is-playing phase-dim" data-rarity="${esc(rarity)}">
    ${beam}
    <div class="draw-flipper">
      <div class="draw-face draw-back" aria-hidden="true">
        <div class="draw-back-inner summoning-card">
          <div class="summoning-scene">
            <i class="summoning-ring"></i>
            <i class="summoning-column"></i>
            <img class="summoning-mascot" src="images/gacha/guide-xiaohe-cel.webp" alt="" width="112" height="112">
          </div>
          <span class="draw-back-text">${back[0]} ${back[1]}</span><span class="draw-back-hint">點按可立即揭曉</span>
        </div>
      </div>
      <div class="draw-face draw-front" inert>${rewardCardHTML(shop)}</div>
    </div>
  </div>
  <button class="btn draw-skip" data-action="reveal-skip">✨ 立即揭曉</button>`;
}
/* 依稀有度在圖片區放粒子＋光暈（SSR／UR 才有光暈）：數量上限 24，只用 transform／opacity；
 * 尺寸先讀一次、方向在記憶體算好、一次加入，不在迴圈裡反覆讀寫 DOM。 */
function setCssVar(el, name, value) {
  if (el.style && typeof el.style.setProperty === "function") el.style.setProperty(name, value);
  else if (el.style) el.style[name] = value;
}
function buildRevealFx(box, rarity) {
  const n = REVEAL_PARTICLES[rarity] || 0;
  const media = box.querySelector ? box.querySelector(".card-media") : null;
  if (!media) return;
  const fx = document.createElement("div");
  fx.className = "draw-fx";
  fx.setAttribute("aria-hidden", "true");
  if (rarity === "SSR" || rarity === "UR") {
    const glow = document.createElement("div");
    glow.className = "draw-glow";
    glow.setAttribute("aria-hidden", "true");
    fx.appendChild(glow);
  }
  const frag = (typeof document.createDocumentFragment === "function")
    ? document.createDocumentFragment() : null;
  const parent = frag || fx;
  const glyphs = ["✦", "★", "✧"];
  for (let i = 0; i < n; i++) {
    const p = document.createElement("span");
    p.className = "draw-particle";
    p.textContent = glyphs[i % glyphs.length];
    const angle = Math.random() * Math.PI * 2;
    const dist = 60 + Math.random() * 110;
    setCssVar(p, "--px", `${Math.round(Math.cos(angle) * dist)}px`);
    setCssVar(p, "--py", `${Math.round(Math.sin(angle) * dist - 30)}px`);
    setCssVar(p, "--pr", `${Math.floor(Math.random() * 360 - 180)}deg`);
    p.style.animationDelay = `${Math.floor(Math.random() * 180)}ms`;
    p.style.animationDuration = `${650 + Math.floor(Math.random() * 450)}ms`;
    p.style.fontSize = `${12 + Math.floor(Math.random() * 8)}px`;
    parent.appendChild(p);
  }
  if (frag) fx.appendChild(frag);
  media.appendChild(fx);
}
function startReveal(shop, pityWasReady, visit, collectionChange, earned) {
  document.getElementById("draw-announcement").textContent = "";
  if (!canAnimate()) {
    /* reduced-motion：立即顯示完整結果，靜態稀有度效果（金箔卡框、皇冠、專屬文案）完整保留。 */
    showFinalResult(shop, pityWasReady, visit, collectionChange, earned);
    refreshDrawUI();
    return;
  }
  const id = ++revealSequence;
  drawPhase = "revealing";
  const box = document.getElementById("draw-result");
  box.innerHTML = revealStageHTML(shop, pityWasReady);
  openRevealScene();
  buildRevealFx(box, shop.rarity);
  setMascotMood("charging"); // 吉祥物跟著蓄力搖晃跳，揭曉結束（finish／cancel）才收掉
  /* 五段節奏：各段佔總時長 20%，在舞台上疊加 phase-* class；CSS 依段落開關變暗、震動、光柱、翻牌、爆發、回彈。
   * 計時器全部記在 activeReveal，finishReveal／cancelReveal 一併清掉，不留殘留 class 或殘留動畫。 */
  const total = REVEAL_MS[shop.rarity] || 500;
  const stage = box.querySelector(".draw-stage");
  const phaseTimers = [];
  if (stage) {
    const at = (frac, cls) => phaseTimers.push(setTimeout(() => stage.classList.add(cls), Math.round(total * frac)));
    at(0.2, "phase-charge");
    at(0.4, "phase-flip");
    at(0.6, "phase-burst");
    at(0.8, "phase-settle");
  }
  // 懸念文案輪播：翻牌期間每 350ms 換一句，結束／取消時一定要清掉計時器。
  const teasers = REVEAL_TEASERS[shop.rarity] || REVEAL_TEASERS.R;
  let teaserIdx = 0;
  const teaserTimer = typeof setInterval === "function" ? setInterval(() => {
    const t = box.querySelector ? box.querySelector(".draw-back-text") : null;
    if (!t) return;
    teaserIdx = (teaserIdx + 1) % teasers.length;
    t.textContent = teasers[teaserIdx];
  }, 350) : null;
  activeReveal = {
    id, shop, pityWasReady, visit, collectionChange, earned, teaserTimer, phaseTimers,
    /* 計時器是主要結束條件（也是 2 秒上限的保證）；背景分頁節流時由 visibilitychange 補上。 */
    timer: setTimeout(() => finishReveal(id), REVEAL_MS[shop.rarity] || 500),
  };
  refreshDrawUI({ updateHistory: false });
}
function finishReveal(id = activeReveal ? activeReveal.id : undefined) {
  const reveal = activeReveal;
  if (!reveal || (id !== undefined && reveal.id !== id)) return;
  activeReveal = null;
  clearTimeout(reveal.timer);
  if (reveal.teaserTimer) clearInterval(reveal.teaserTimer);
  if (reveal.phaseTimers) reveal.phaseTimers.forEach((t) => clearTimeout(t));
  setMascotMood(null);
  if (drawPhase === "revealing") drawPhase = "idle";
  showFinalResult(reveal.shop, reveal.pityWasReady, reveal.visit, reveal.collectionChange, reveal.earned);
  refreshDrawUI();
}
/* 作廢揭曉（清除進度／匯入時）：不清掉就顯示最終結果，計時器與狀態一併清掉。 */
function cancelReveal() {
  closeRevealScene(false);
  document.getElementById("draw-reopen").hidden = true;
  const reveal = activeReveal;
  if (!reveal) return;
  activeReveal = null;
  clearTimeout(reveal.timer);
  if (reveal.teaserTimer) clearInterval(reveal.teaserTimer);
  if (reveal.phaseTimers) reveal.phaseTimers.forEach((t) => clearTimeout(t));
  setMascotMood(null);
  if (drawPhase === "revealing") drawPhase = "idle";
}
/* 揭曉完成才顯示最終結果，並只在這裡朗讀一次（aria-live 不朗讀中間狀態）。
 * SSR／UR 追加大字慶祝＋好玩文案；重複入手的卡加一句二刷梗。 */
function showFinalResult(shop, pityWasReady, visit, collectionChange, earned = []) {
  const goal = typeof window.getNextGoal === "function" ? window.getNextGoal(save, shops) : null;
  const box = document.getElementById("draw-result");
  const progress = collectionChange.isNew ? `${collectionChange.before} → ${collectionChange.after}` : collectionChange.after;
  const status = collectionChange.isNew ? "新卡入冊" : "再次遇見";
  const date = visit.date === taipeiToday() ? "今天" : visit.date;
  const favorite = save.favorites.includes(shop.id);
  const stamp = collectionChange.pilgrimage;
  const pilgrimageTitle = earned.find((a) => a.id === "pilgrimage-first" || a.id === "pilgrimage-three");
  const announcement = stamp?.complete
    ? `今日巡禮完成${pilgrimageTitle ? `・稱號「${pilgrimageTitle.title}」` : ""}`
    : stamp ? `巡禮蓋章 ${stamp.stamps} / ${stamp.target}` : "";
  const nextStamp = stamp && !stamp.complete && visit.date === taipeiToday()
    ? pilgrimageDrawPlan(stamp) : null;
  const tasting = collectionChange.tasting;
  const tastingNote = tasting?.complete ? `${tasting.title}集滿・小禾的明信片已解鎖`
    : tasting ? `收下「${tasting.stamp}」食印・${tasting.title} ${tasting.count} / 3` : "";
  box.innerHTML = `<div class="reward-result" data-rarity="${esc(shop.rarity)}">
    <p class="reward-kicker">${status}${pityWasReady ? "・保底達成" : ""}</p>
    ${rewardCardHTML(shop)}
    <div class="reward-progress"><strong>圖鑑 ${progress} / ${shops.length}</strong>
      <small>${earned.length ? `稱號解鎖「${esc(earned[0].title)}」` : goal ? `下一個稱號：${esc(goal.title)}・${esc(goal.text)}` : "已保留在圖鑑中"}</small></div>
    ${nextStamp ? `<button type="button" class="reward-pilgrimage reward-pilgrimage-next" data-action="reveal-pilgrimage"
        data-day="${esc(visit.date)}" data-meal="${esc(nextStamp.meal)}" data-time="${esc(nextStamp.time)}" data-city="${esc(nextStamp.city)}">
      <span>${esc(announcement)} · ${esc(nextStamp.city || "新竹市＋竹北")} ${esc(nextStamp.time)}</span>
      <strong>去蓋${MEALS[nextStamp.meal].label}章 <span aria-hidden="true">›</span></strong>
    </button>` : announcement ? `<p class="reward-pilgrimage"${pilgrimageTitle ? ` data-story-unlock="${esc(pilgrimageTitle.id)}"` : ""}>${esc(announcement)}</p>` : ""}
    ${tastingNote ? `<p class="reward-pilgrimage">${esc(tastingNote)}</p>` : ""}
    <p class="reward-visit">${esc(date)} ${esc(visit.time)} 抵達・依已查核時段預計有營業</p>
    <a class="result-directions reward-directions" href="${esc(directionsUrl(shop))}" target="_blank" rel="noopener"
       aria-label="去這家：用 Google 地圖導航到${esc(shop.name)}">去這家 <span aria-hidden="true">↗</span></a>
    <div class="reward-tools">
      <button class="fav-btn ${favorite ? "faved" : ""}" data-fav="${esc(shop.id)}" aria-pressed="${favorite}">${favorite ? "★ 已收藏" : "☆ 收藏"}</button>
      <button class="btn" type="button" data-action="shop-detail" data-shop="${esc(shop.id)}">店家詳情</button>
      <button class="btn" type="button" data-action="reveal-collection">查看卡冊</button>
    </div>
    <button class="btn reward-close" type="button" data-action="reveal-close">返回抽卡</button>
  </div>`;
  lastResultShop = shop;
  document.getElementById("draw-reopen").hidden = false;
  openRevealScene(true);
  document.getElementById("draw-announcement").textContent = `抽到 ${shop.rarity}，${shop.name}。${status}，圖鑑已收集 ${collectionChange.after} 間。${announcement ? announcement + "。" : ""}${tastingNote ? tastingNote + "。" : ""}`;
  renderHistory();
}
/* 抽卡按鈕的統一入口：揭曉期間再按＝跳過，不重複扣次數；寫入中忽略連點。 */
function handleDrawClick() {
  if (drawPhase === "revealing") {
    finishReveal();
    return;
  }
  if (drawPhase !== "idle") return;
  doDraw();
}
async function doDraw() {
  if (!appReady || drawPhase !== "idle") return;
  const meal = currentMeal;
  /* 快捷擋：本分頁已知次數已用完時直接返回，不碰結果區（按鈕本來就是停用的，
   * 這裡只防鍵盤／程式重複觸發蓋掉正在顯示的揭曉）。權威檢查仍在鎖內重做，
   * 另一分頁剛抽滿時以鎖內結果為準。 */
  const usedSlots = new Set(drawsToday(meal).map((d) => d.slot));
  if (usedSlots.size >= MAX_DRAWS_PER_MEAL) return;
  drawPhase = "committing";
  refreshDrawUI();
  const box = document.getElementById("draw-feedback");
  box.textContent = "";
  try {
    /* H02：抽卡的全部決策都在鎖內完成——讀最新存檔、取最新台北日期、
     * 檢查剩餘次數、重建候選池與近期排除清單、依最新保底執行 drawCard、
     * 建立下一份進度並驗證新增紀錄確實保留，才寫入；寫入成功後才揭曉。
     * 等鎖期間使用者改了餐別／地區／抵達時間，或跨了台北午夜，鎖內一律重算，
     * 不會提交舊條件或過期的抽卡（M08）。鎖請求被拒或等候逾時時回傳明確原因，
     * 不讓抽卡無聲卡住（M07）。 */
    let outcome = null; // { shop, pityWasReady, visit } | { empty, reasons } | { error }
    const r = await persistUnderLock((fresh) => {
      // 餐別、地區、抵達時間一律在鎖內重讀最新值（M-R05）：等鎖期間切換餐別時，
      // 不得用舊餐別配新抵達時間抽卡。
      const meal = currentMeal;
      const today = taipeiToday();
      const arrivalTime = document.getElementById("arrival").value;
      const cityFilter = document.getElementById("draw-city").value;
      const used = fresh.draws.filter((d) => d.mealDate === today && d.meal === meal);
      if (used.length >= MAX_DRAWS_PER_MEAL) abortTransaction("no-draws-left");
      const { candidates, reasons } = drawCandidatesFrom(fresh, meal, arrivalTime, cityFilter, today);
      if (candidates.length === 0) {
        outcome = { empty: true, reasons };
        abortTransaction("empty");
      }
      const pity = fresh.pity[meal];
      const pool = prioritizeNewShops(candidates, fresh, meal);
      /* 保底提示與實際候選池共用同一判斷（C04）：在鎖內以最新候選池算一次，揭曉前顯示，之後不再重算。 */
      const pityWasReady = isPityAvailable(pool, pity);
      let result;
      try {
        result = drawCard(pool, pity, cryptoRandom);
      } catch (e) {
        outcome = { error: e.message };
        abortTransaction("draw-failed");
      }
      if (!result.card) {
        outcome = { empty: true, reasons };
        abortTransaction("empty");
      }
      const shop = shopById.get(result.card.id);
      if (!shop) {
        outcome = { error: "抽到的店不在目錄裡" };
        abortTransaction("draw-failed");
      }
      // 在鎖內用最新存檔重算 slot 與保底（P0-1）：另一分頁可能剛抽過，
      // slot 取最小未用者（不是「已抽次數＋1」），保底以最新進度為準。
      const usedSlots = new Set(used.map((d) => d.slot));
      const slot = usedSlots.has(1) ? 2 : 1;
      const nextLow = pity < PITY_TRIGGER ? pity + 1 : pity;
      const nextPity = result.card.rarity === "SSR" || result.card.rarity === "UR" ? 0 : nextLow;
      const newDraw = {
        mealDate: today, meal, slot, shopId: shop.id, origShopId: shop.id,
        rarityAtDraw: result.card.rarity, cityFilter, arrival: arrivalTime,
      };
      const next = {
        ...fresh,
        draws: pruneDraws([...fresh.draws, newDraw]),
        pity: { ...fresh.pity, [meal]: nextPity },
        collections: fresh.collections[shop.id] ? fresh.collections : {
          ...fresh.collections,
          [shop.id]: { firstDrawnOn: today, rarityAtDraw: result.card.rarity },
        },
      };
      /* 驗證本次新增紀錄確實保留在清理後的存檔裡（H02）：若被驗證器丟棄，
       * 寧可整個交易失敗、明確報錯，也不得回報成功。 */
      const check = validateSave(JSON.stringify(next), null);
      const kept = check && check.save.draws.some((d) => d.mealDate === today && d.meal === meal
        && d.slot === slot && canonicalShopId(d.shopId) === shop.id);
      if (!kept) abortTransaction("dropped");
      // 交易是同步執行的，日期理應不變；仍在寫入前再確認一次，避免極窄的
      // 跨日窗口提交過期抽卡（L-R03）。
      if (taipeiToday() !== today) abortTransaction("date-changed");
      const before = ownedCollectionIds(fresh).length;
      const after = ownedCollectionIds(check.save).length;
      const previousStamps = window.pilgrimageProgress?.(fresh, today);
      const newStamps = window.pilgrimageProgress?.(check.save, today);
      const pilgrimage = previousStamps && newStamps?.stamps > previousStamps.stamps ? newStamps : null;
      const book = TASTING_BOOKS.find((item) => item.slots.some(({ ids }) => ids.includes(shop.id)));
      let tasting = null;
      if (book) {
        const beforeTasting = tastingAlbum(fresh, book);
        const afterTasting = tastingAlbum(check.save, book);
        const added = afterTasting.find((slot, index) => slot.collected.length && !beforeTasting[index].collected.length);
        if (added) tasting = {
          title: book.title, stamp: added.label,
          count: afterTasting.filter((slot) => slot.collected.length).length,
          complete: afterTasting.every((slot) => slot.collected.length),
        };
      }
      outcome = { shop, pityWasReady, visit: { date: newDraw.mealDate, time: newDraw.arrival },
        collectionChange: { before, after, isNew: after > before, pilgrimage, tasting } };
      return next;
    });
    if (outcome && outcome.empty) {
      const top = topReason(outcome.reasons);
      const hint = top && top[0] === "verification_expired" ? "查核已過期，請等每週目錄更新後再來抽。" : "換個地區或抵達時間試試。";
      box.innerHTML = `<p>😢 這個時間沒有符合的店，${hint}${top ? `（主要原因：${REASON_TEXT[top[0]]}，${top[1]} 間）` : ""}</p>`;
      // L-R5-04：朗讀內容與視覺提示共用同一份 hint，查核整批過期時不要再說換時間。

      return;
    }
    if (outcome && outcome.error) {
      box.innerHTML = `<p>抽卡失敗，再按一次試試。（${esc(outcome.error)}）</p>`;

      return;
    }
    if (!r.ok) {
      if (r.reason === "conflict") {
        loadSave();
        renderAll({ refit: false });
        box.innerHTML = "<p>⚠️ 另一分頁剛更新了進度（可能剛抽過卡），已重新載入最新進度，請再按一次抽卡。</p>";

      } else if (r.reason === "cleared") {
        box.innerHTML = "<p>⚠️ 進度沒存下來（進度已在另一分頁清除），請重新整理頁面後再抽卡。</p>";

      } else if (r.reason === "lock-timeout") {
        box.innerHTML = "<p>⚠️ 另一分頁正在寫入，等候逾時，請再按一次抽卡。</p>";

      } else if (r.reason === "lock-error") {
        box.innerHTML = "<p>⚠️ 抽卡失敗（跨分頁鎖定失敗），請再按一次抽卡。</p>";

      } else if (r.reason === "no-lock") {
        box.innerHTML = "<p>⚠️ 此瀏覽器不支援跨分頁鎖定，抽卡已停用；請改用支援跨分頁鎖定的新版瀏覽器。</p>";

      } else if (r.reason === "verify") {
        // M-R5-05：寫入結果不確定時先重新同步核對（loadSave 成功即清掉
        // saveUncertain、記憶體已是最新主檔）；仍讀不到時暫停抽卡，直到
        // 重新載入或恢復同步。絕不宣稱「未計入」誘導重抽。
        saveUncertain = true;
        loadSave();
        renderAll({ refit: false });
        box.innerHTML = "<p>⚠️ 抽卡可能已存入、但無法確認寫入結果，請重新整理頁面查看抽卡紀錄，不要重複按抽卡。</p>";

      } else if (r.reason === "read-error") {
        box.innerHTML = "<p>⚠️ 抽卡失敗（讀取存檔失敗），請重新整理頁面後再抽卡。</p>";

      } else if (r.reason === "date-changed") {
        box.innerHTML = "<p>⚠️ 抽卡期間已跨日，請再按一次抽卡。</p>";

      } else if (r.reason === "no-draws-left") {
        box.innerHTML = "<p>🎲 這一餐的兩次機會都用完了，明天再來！</p>";

      } else if (r.reason === "dropped" || r.reason === "empty") {
        box.innerHTML = "<p>⚠️ 抽到了，但抽卡紀錄驗證失敗、沒有存下來。本次抽卡未計入，請再按一次。</p>";

      } else {
        const why = persistFailureText(r);
        globalError(`⚠️ 進度沒存下來（${why}）。本次抽卡未計入，請再按一次；需要備份可到「手帖 → 存檔與備份」下載備份檔。`, "storage");
        saveMsg(`⚠️ 存檔寫入失敗（${why}），進度尚未保存。`);
        box.innerHTML = "<p>⚠️ 抽到了，但進度沒存下來（見上方提示）。本次抽卡未計入，請再按一次。</p>";

      }
      return;
    }
    if (!outcome || !outcome.shop) {
      // 理論上不會發生：交易成功卻沒有抽卡結果。寧可報錯，不顯示假結果。
      box.innerHTML = "<p>⚠️ 抽卡結果異常，請再按一次。</p>";

      return;
    }
    if (r.backupOk === false) {
      globalError("⚠️ 主存檔已儲存，但備份寫入失敗（可能是儲存空間不足）。請到「手帖 → 存檔與備份」下載備份檔。", "storage");
      saveMsg("⚠️ 備份寫入失敗，請盡快下載一份備份檔。");
    }
    /* 結果已寫入進度，動畫才開始：收藏頁／存檔頁標 dirty、切過去再繪，不在揭曉當下重建全部卡片。 */
    collectionDirty = true;
    refreshDrawUI({ updateHistory: false });
    await preloadPhoto(rewardArtFor(outcome.shop));
    startReveal(outcome.shop, outcome.pityWasReady, outcome.visit, outcome.collectionChange, r.earned);
  } catch (e) {
    /* 鎖請求本身被拒等未預期錯誤：顯示明確訊息，不讓抽卡無聲卡住（M07）。 */
    box.innerHTML = `<p>⚠️ 抽卡失敗（${esc(e && e.message ? e.message : "寫入錯誤")}），再按一次試試。</p>`;

  } finally {
    /* 寫入階段（committing）結束時恢復 idle；揭曉已開始（revealing）或已立即顯示（idle）時不動。 */
    if (drawPhase === "committing") {
      drawPhase = "idle";
      refreshDrawUI();
    }
  }
}
function renderHistory() {
  const el = document.getElementById("draw-history");
  const recent = [...save.draws].reverse().slice(0, 10);
  el.innerHTML = recent.length
    ? recent.map((d) => {
        const s = shopById.get(canonicalShopId(d.shopId));
        return `<li>${d.mealDate} ${MEALS[d.meal].emoji}${MEALS[d.meal].label} · <b>${esc(s ? s.name : d.shopId)}</b> <span class="rarity ${d.rarityAtDraw}">${d.rarityAtDraw}</span>（第 ${d.slot} 抽）</li>`;
      }).join("")
    : '<li class="empty">🎴 還沒有抽卡紀錄，來抽第一張吧！說不定第一抽就是 SSR！</li>';
}

/* ---------- 每日幸運店 ---------- */
/* 每天一間，同一天所有人看到同一間（日期雜湊決定，不用亂數、不占抽卡次數）。
 * 純推薦、不檢查營業時間：想吃就去，抽卡前還是要看有沒有開。 */
const LUCKY_LINES = [
  "今天吃這間，連排隊都會剛好輪到你。",
  "老闆今天心情好，份量可能偷偷多一點。",
  "點招牌就對了，猶豫只會讓你更餓。",
  "這間店今天跟你特別合，連紅綠燈都會配合你。",
  "吃完這間，今晚睡覺都會笑。",
  "別滑了，就是這間，命運已經幫你選好了。",
  "今天的幸運關鍵字：加點一份，不要客氣。",
  "帶朋友去吃這間，友誼直接升級。",
];
function hashString(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
  return h;
}
function renderLuckyShop() {
  const el = document.getElementById("lucky-shop");
  if (!el || !shops.length) return;
  el.hidden = false; // 目錄到齊才顯示，載入前不留空白虛線佔位框
  const today = taipeiToday();
  const shop = shops[hashString(today) % shops.length];
  const line = LUCKY_LINES[hashString(today + shop.id) % LUCKY_LINES.length];
  el.innerHTML = `<p class="lucky-title">🍀 今日幸運店 <span class="lucky-date">${esc(today)}</span></p>
    <p class="lucky-name"><span class="rarity ${esc(shop.rarity)}">${esc(shop.rarity)}</span> <b>${esc(shop.name)}</b></p>
    <p class="lucky-line">${esc(line)}</p>
    <p class="lucky-meta">${esc(shop.city)} · ${esc(shop.cuisine || "")}</p>
    <button class="btn small" type="button" data-action="goto-shop" data-shop="${esc(shop.id)}">🗺️ 在圖鑑找這間店</button>`;
}

/* ---------- 稱號簿 ---------- */
/* 畫面只跟主存檔同步，不額外寫入或繼承另一個稱號存檔。 */
function syncAchievements() {
  if (!shops.length || !window.syncAchievementView || !window.renderAchievements) return;
  const overview = document.getElementById("achievement-overview");
  window.syncAchievementView(save, shops);
  window.renderAchievements(document.getElementById("achievement-wall"), overview);
  document.getElementById("progress").hidden = !!overview?.childElementCount;
}
function celebrateAchievements(earned) {
  if (!earned?.length) return;
  earned.forEach((a) => window.showUnlockToast?.(a));
  setMascotMood("celebrate");
  showMascotBubble(`🎉 稱號解鎖「${earned[0].title}」！`, 3200);
}

/* ---------- 收藏頁 ----------
 * 已收集的定義與 achievements.js 的 summarize 同一份規則：店家還在目錄裡、
 * firstDrawnOn 是合法日期且不是未來、rarityAtDraw 合法。稱號牆 album 的
 * 「店家圖鑑 x / 155」與下方進度列的「已收集 x / 155」用同一條規則算，不再各算各的。 */
function ownedCollectionIds(progress = save) {
  const todayMs = parseCalendarDate(taipeiToday());
  return Object.keys(progress.collections).filter((id) => {
    const s = shopById.get(id);
    const e = progress.collections[id];
    return !!s && !!e && RARITIES.includes(e.rarityAtDraw)
      && Number.isFinite(parseCalendarDate(e.firstDrawnOn))
      && parseCalendarDate(e.firstDrawnOn) <= todayMs;
  });
}
/* 以已入冊的真實店卡計算，收藏星星不算。每間店最多解一種食印。 */
const TASTING_BOOKS = [
  { key: "hsinchu", title: "風城小吃帖", city: "新竹市", issue: "第一帖", section: "tasting-album", journal: "journal-album", slots: [
    { label: "米粉", art: "noodles", ids: ["shop-136", "shop-141", "shop-022", "shop-087"] },
    { label: "肉圓", art: "snacks", ids: ["shop-007", "shop-045", "shop-139", "shop-140"] },
    { label: "丸湯", art: "tasting", ids: ["shop-005", "shop-089"] },
  ] },
  { key: "zhubei", title: "竹北三味散步", city: "竹北", issue: "第二帖", section: "zhubei-album", journal: "journal-zhubei", slots: [
    BREAD_STAMP,
    { label: "拉麵", art: "ramen", ids: ["shop-096", "shop-097"] },
    { label: "炭火", art: "grill", ids: ["shop-031", "shop-100"] },
  ] },
];
function tastingAlbum(progress, book) {
  const owned = new Set(ownedCollectionIds(progress));
  return book.slots.map((slot) => {
    const members = slot.ids.map((id) => shopById.get(id)).filter(Boolean);
    return { ...slot, members, collected: members.filter((s) => owned.has(s.id)) };
  });
}
function renderJournalFoodStamps() {
  if (!appReady) return;
  for (const book of TASTING_BOOKS) {
    const entry = document.getElementById(book.journal);
    const note = entry?.querySelector("small");
    const arrow = entry?.querySelector(".journal-arrow");
    if (!note || !arrow) continue;
    const album = tastingAlbum(save, book);
    const missing = album.filter((slot) => !slot.collected.length);
    const count = album.length - missing.length;
    let stamp = entry.querySelector(".journal-stamp-count");
    if (!stamp) {
      stamp = document.createElement("span");
      stamp.className = "journal-stamp-count";
      arrow.before(stamp);
    }
    const visibleCount = missing.length ? `${count}/${album.length}` : "✓";
    const accessibleCount = `已收 ${count} 枚，共 ${album.length} 枚食印`;
    if (stamp.dataset.progress !== visibleCount) {
      stamp.dataset.progress = visibleCount;
      stamp.innerHTML = `<span class="sr-only">${accessibleCount}</span><span aria-hidden="true">${visibleCount}</span>`;
    }
    entry.classList.toggle("journal-stamps-complete", !missing.length);
    const text = !missing.length ? "明信片已解鎖，翻開來看" : `還缺：${missing.map(({ label }) => label).join("、")}`;
    if (note.textContent !== text) note.textContent = text;
  }
}
function tastingDrawPlan(album, city) {
  if (!appReady || saveUncertain || saveWritesBlocked() || drawPhase !== "idle") return null;
  const missing = new Set(album.filter((slot) => !slot.collected.length).flatMap((slot) => slot.members.map((s) => s.id)));
  if (!missing.size) return null;
  const date = taipeiToday();
  let best = null;
  for (const meal of ["lunch", "breakfast", "dinner"]) {
    if (drawsToday(meal).length >= MAX_DRAWS_PER_MEAL) continue;
    const { def, times } = MEALS[meal];
    for (const time of [def, ...times.filter((t) => t !== def)]) {
      const { candidates } = drawCandidatesFrom(save, meal, time, city, date);
      const pool = prioritizeNewShops(candidates, save, meal);
      const eligible = isPityAvailable(pool, save.pity[meal])
        ? pool.filter((c) => c.rarity === "SSR" || c.rarity === "UR") : pool;
      const inPool = eligible.filter((s) => missing.has(s.id)).length;
      if (inPool && (!best || inPool > best.inPool)) best = { meal, time, inPool };
    }
  }
  return best;
}
function renderTastingAlbum(book) {
  const section = document.getElementById(book.section);
  if (!shops.length) { section.hidden = true; return; }
  const body = section.querySelector(".tasting-content");
  const detailsOpen = body.querySelector("details")?.open;
  const album = tastingAlbum(save, book);
  const count = album.filter((slot) => slot.collected.length).length;
  const done = count === album.length;
  const plan = done ? null : tastingDrawPlan(album, book.city);
  section.hidden = false;
  body.innerHTML = `<div class="tasting-top">
      <div><small>主題圖鑑・${book.issue}</small><h3 id="${section.getAttribute("aria-labelledby")}">${book.title}</h3></div>
      <strong aria-label="已收集 ${count} 枚，共 ${album.length} 枚食印">${count} / ${album.length}</strong>
    </div>
    <p>每種抽到任一家就能蓋章；集齊三味，解鎖小禾的明信片。 <small>料理示意</small></p>
    <ul class="tasting-slots" aria-label="小吃食印">
      ${album.map((slot) => `<li class="${slot.collected.length ? "filled" : ""}">
        <img src="images/gacha/rewards/${slot.art}.webp" alt="" loading="lazy" width="64" height="44">
        <b>${slot.label}</b><small>${slot.collected.length ? "已蓋章" : "待收集"}</small></li>`).join("")}
    </ul>
    ${done ? (book.key === "hsinchu" ? `<figure class="tasting-postcard">
      <img src="images/lobby/temple-market.webp" alt="夜色中亮起燈籠的城隍廟街景插畫" loading="lazy">
      <figcaption><strong>小禾的明信片・三味一城</strong><br>「下次來廟口，你想先吃哪一味？」<br><small>已收進小吃帖，不必再抽。</small></figcaption>
    </figure>` : `<figure class="tasting-postcard zhubei-postcard">
      <div class="zhubei-triptych" aria-hidden="true">${book.slots.map(({ art }) => `<img src="images/gacha/rewards/${art}.webp" alt="" loading="lazy" width="116" height="79">`).join("")}</div>
      <figcaption><strong>小禾的明信片・從麵包香走到炭火</strong><br>「早上帶一塊麵包上路，午餐喝光拉麵湯，晚一點再聽炭火劈啪響。」<br><small>已收進竹北三味散步・料理示意</small></figcaption>
    </figure>`) : plan ? `<button class="btn tasting-go" type="button" data-action="tasting-draw" data-book="${book.key}">去抽${book.city}${MEALS[plan.meal].label}・${esc(plan.time)}</button>
      <p class="tasting-hint">這個時段的卡池有 ${plan.inPool} 間可補印的店。不會替你抽，照原本機率開卡。</p>`
      : '<p class="tasting-hint">目前沒有可補印的抽卡場次。可以先看看名單，等下一餐或明天再來。</p>'}
    <details ${detailsOpen ? "open" : ""} class="tasting-members"><summary>查看本帖店卡</summary>
      ${album.map((slot) => `<div><b>${slot.label}</b><ul>${slot.members.map((shop) => {
        const got = slot.collected.some((s) => s.id === shop.id);
        return `<li><button type="button" data-action="shop-detail" data-shop="${esc(shop.id)}">${esc(shop.name)}<small>${got ? "已入冊" : "未入冊"}</small></button></li>`;
      }).join("")}</ul></div>`).join("")}
    </details>`;
}
function renderAlbumShelf(gotShops) {
  const shelf = document.getElementById("album-shelf");
  if (!shelf) return;
  shelf.hidden = gotShops.length === 0;
  if (shelf.hidden) return;
  const justRevealed = lastResultShop?.id;
  // 日期是卡冊既有的首次入手日；同一天先放剛揭曉的卡，其餘保持固定順序。
  const recent = [...gotShops].sort((a, b) =>
    save.collections[b.id].firstDrawnOn.localeCompare(save.collections[a.id].firstDrawnOn)
    || Number(b.id === justRevealed) - Number(a.id === justRevealed)
    || a.id.localeCompare(b.id)).slice(0, 3);
  const list = document.getElementById("album-shelf-cards");
  const key = recent.map(({ id, name, city }) => `${id}:${name}:${city}:${save.collections[id].rarityAtDraw}`).join("|");
  if (list.dataset.cards === key) return;
  list.dataset.cards = key;
  list.innerHTML = recent.map((shop) => {
    const rarity = save.collections[shop.id].rarityAtDraw;
    return `<li class="pool-preview-card rarity-${rarity}">
      <button type="button" data-action="shop-detail" data-shop="${esc(shop.id)}">
        <span class="album-shelf-art"><img src="${rewardArtFor(shop)}" alt="" width="120" height="110" loading="lazy">
          <span class="pool-preview-rank" aria-label="入冊時稀有度 ${rarity}">${rarity}</span>
          <span class="album-shelf-note">料理示意</span></span>
        <strong>${esc(shop.name)}</strong><small>${esc(shop.city)}</small>
      </button>
    </li>`;
  }).join("");
}
document.getElementById("album-shelf-all")?.addEventListener("click", (event) => {
  const all = document.getElementById("collection-unlocked");
  if (!all) return;
  event.preventDefault();
  all.focus();
  all.scrollIntoView({ block: "start" });
});
function renderCollection() {
  TASTING_BOOKS.forEach(renderTastingAlbum);
  renderJournalFoodStamps();
  const totals = { R: 0, SR: 0, SSR: 0, UR: 0 };
  for (const s of shops) totals[s.rarity]++;
  const got = { R: 0, SR: 0, SSR: 0, UR: 0 };
  for (const id of ownedCollectionIds()) {
    const s = shopById.get(id);
    if (s) got[s.rarity]++;
  }
  const totalGot = Object.values(got).reduce((a, b) => a + b, 0);
  const totalPct = shops.length ? Math.round((totalGot / shops.length) * 100) : 0;
  const completeLines = {
    R: "🎴 R 全收集！連巷口小店都吃透透，真・吃貨！",
    SR: "✨ SR 全收集！好料一間都沒放過！",
    SSR: "💜 SSR 全數入手！稀有卡一張不少，稀有獵人認證！",
    UR: "👑 UR 全收集！全站唯一的傳說卡被你收服了，新竹傳說就是你！",
  };
  const complete = RARITIES.filter((r) => totals[r] > 0 && got[r] >= totals[r]);
  const allDone = shops.length > 0 && totalGot >= shops.length;
  /* 稱號＋下一個里程碑（只有呈現，沒有新系統：稱號依完成度換句話，
   * 里程碑永遠指「剩最少間的那個稀有度」，讓人想回來補齊）。 */
  const tier = totalPct === 0 ? "🎴 還沒開張——第一張卡永遠最難忘，去抽一張吧！"
    : totalPct < 25 ? "🌱 見習吃貨：圖鑑剛發芽，繼續吃！"
    : totalPct < 50 ? "🍜 巷口熟客：已經吃出心得了！"
    : totalPct < 75 ? "😋 新竹通：過半了，好吃的都快被你吃完了！"
    : totalPct < 100 ? "🔥 只差一點點就制霸新竹！"
    : "🏆 全圖鑑制霸！";
  const nextMilestone = RARITIES
    .map((r) => ({ r, left: totals[r] - got[r] }))
    .filter((x) => x.left > 0)
    .sort((a, b) => a.left - b.left)[0];
  const milestoneLine = allDone || !nextMilestone ? ""
    : `<p class="milestone">🎯 下一個里程碑：${nextMilestone.r} 再 ${nextMilestone.left} 間就集滿！</p>`;
  document.getElementById("progress").innerHTML =
    `<div class="total-progress"><p class="total-progress-title">📖 圖鑑完成度：已收集 <b>${totalGot} / ${shops.length}</b>（${totalPct}%）</p><div class="bar total-bar"><i style="width:${totalPct}%"></i></div><p class="tier-line">${esc(tier)}</p>${milestoneLine}</div>`
    + RARITIES.map((r) => {
      const pct = totals[r] ? Math.round((got[r] / totals[r]) * 100) : 0;
      const done = totals[r] > 0 && got[r] >= totals[r];
      return `<div class="prow prow-${r}"><span class="rarity ${r}">${r}</span><div class="bar"><i style="width:${pct}%"></i></div><span>${got[r]} / ${totals[r]}（${pct}%）${done ? " 🎉 集滿！" : ` · 還差 ${totals[r] - got[r]} 間`}</span></div>`;
    }).join("")
    + complete.map((r) => `<p class="complete-cheer">${esc(completeLines[r])}</p>`).join("")
    + (allDone ? `<p class="complete-cheer complete-all">🏆 全圖鑑制霸！${shops.length} 間全部收集，整個新竹都被你吃完了！</p>` : "");
  const gotShops = ownedCollectionIds().map((id) => shopById.get(id)).filter(Boolean);
  renderAlbumShelf(gotShops);
  document.getElementById("collection-cards").innerHTML =
    gotShops.map((s) => cardHTML(s, { compact: true })).join("")
    || emptyStateHTML("🎴", "圖鑑還是空的",
      "還沒抽到任何卡！去抽一張，開始你的美食圖鑑吧。", "🎲 去抽第一張", "goto-tab", "draw");
  const favShops = save.favorites.map((id) => shopById.get(id)).filter(Boolean);
  document.getElementById("fav-cards").innerHTML =
    favShops.map((s) => cardHTML(s, { compact: true })).join("")
    || emptyStateHTML("⭐", "還沒有收藏",
      "在卡片上按 ☆，把想吃的店先收進口袋名單，下次不知道吃什麼就來這裡挑。",
      "🗺️ 去圖鑑逛逛", "goto-tab", "guide");
  syncAchievements();
}

/* ---------- 存檔頁 ---------- */
function renderSaveInfo() {
  const el = document.getElementById("save-info");
  if (!el) return;
  const kb = (saveBytes() / 1024).toFixed(1);
  const lastExport = save.lastExportedAt ? new Date(save.lastExportedAt) : null;
  const exportDays = lastExport ? Math.floor((Date.now() - lastExport.getTime()) / 86400000) : null;
  const lastExportText = lastExport ? lastExport.toLocaleDateString("zh-TW") : "還沒備份過";
  const backupNote = !storageAvailable
    ? "⚠️ 瀏覽器儲存不能用，進度只留在這個分頁，關掉就不見了，請立刻下載備份檔。"
    : !store.writeAvailable()
      ? "⚠️ 儲存空間已滿：進度看得到，但新進度存不下來，請先下載備份檔、再清理瀏覽器空間。"
      : "瀏覽器裡會自動留一份備份，主存檔壞掉時會拿它還原。";
  el.innerHTML = `進度大小約 ${kb} KB<br>
    收藏 ${save.favorites.length} 間 · 已抽到 ${ownedCollectionIds().length} 間 · 稱號 ${save.achievementIds.length} 個 · 抽卡紀錄 ${save.draws.length} 筆（只留最近 ${DRAWS_KEEP_DAYS} 天、最多 ${DRAWS_MAX} 筆）<br>
    保底進度：早餐 ${save.pity.breakfast}/4 · 午餐 ${save.pity.lunch}/4 · 晚餐 ${save.pity.dinner}/4<br>
    上次備份：${lastExportText}${exportDays !== null && exportDays >= 14 ? " —— 已經超過 14 天沒備份了，建議現在下載一份！" : ""}<br>
    ${backupNote}`;
}
/* 統一的畫面更新入口（C06）：存檔被取代時也要清空舊抽卡結果。全部都重繪了，dirty 標記一併清掉。 */
function renderAll(opts = {}) {
  renderCards(opts);
  refreshDrawUI();
  renderLuckyShop();
  renderPilgrimage();
  renderCollection();
  renderSaveInfo();
  collectionDirty = false;
}
/* 匯出快照內容鍵（H-R6-02）：只比進度實質內容（revision＋收藏／圖鑑／
 * 保底／抽卡紀錄），不比 updatedAt／lastExportedAt／saveId——前兩者是寫入
 * 附帶欄位，saveId 另由快照單獨比對。 */
function exportSnapshotKey(s) {
  return JSON.stringify({
    revision: s.revision, favorites: s.favorites,
    collections: s.collections, achievementIds: s.achievementIds, pity: s.pity, draws: s.draws,
  });
}
function isEmptySave(s) {
  return !!s && Array.isArray(s.favorites) && s.favorites.length === 0
    && s.collections && Object.keys(s.collections).length === 0
    && Array.isArray(s.draws) && s.draws.length === 0 && s.achievementIds.length === 0;
}
/* 瀏覽器裡是否還存著一份「有內容」的進度（用來擋空白匯出）：
 * 畫面是空白、但儲存裡明明有進度時，匯出空白檔會害使用者拿空白檔覆蓋備份。 */
function storedSaveHasProgress() {
  const res = store.getResult(SAVE_KEY);
  if (!res.ok || !res.value) return false;
  const v = validateSave(res.value, null);
  return !!v && !isEmptySave(v.save);
}
document.getElementById("export-btn").addEventListener("click", async () => {
  // 目錄載入前存檔還沒讀進來：此時匯出會把空白存檔寫回並覆蓋原進度，先擋下。
  if (!saveLoaded) {
    saveMsg("❌ 目錄還沒載入完成，請稍後再匯出。");
    return;
  }
  // 無鎖環境：匯出是唯讀操作，仍可使用——先重讀最新主檔再下載；但不寫
  // 上次匯出日期（寫入已停用），也不謊稱已備份（H-R02）。
  // 讀取失敗時不得匯出空白備份（H-R5-02／R26）。
  if (saveWritesBlocked()) {
    loadSave();
    if (saveReadFailed) {
      saveMsg("❌ 匯出失敗（讀取存檔失敗），請重新整理後再試一次。");
      renderSaveInfo();
      return;
    }
    // 畫面空白、但瀏覽器裡明明有進度時，絕不匯出空白檔（會害使用者拿空白檔覆蓋備份）。
    if (isEmptySave(save) && storedSaveHasProgress()) {
      saveMsg("❌ 匯出已擋下：瀏覽器裡明明還有進度，但目前畫面是空白的——匯出空白檔會害你丟掉備份。請重新整理頁面，確認進度回來後再匯出。");
      renderSaveInfo();
      return;
    }
    let dl;
    try {
      dl = downloadSaveBlob(JSON.stringify(save));
    } catch {
      dl = { ok: false };
    }
    if (!dl.ok) {
      saveMsg("❌ 匯出失敗（下載無法建立），請再試一次。");
      renderSaveInfo();
      return;
    }
    // M-R7-02：超限檔案已下載（搶救用），但不得宣稱可匯入、不得標記日期。
    // 以重新匯入時的實際持久化大小判定，不只看本次下載檔大小。
    if (dl.tooLarge || normalizedSaveBytes(save, 0) > IMPORT_MAX_BYTES) {
      saveMsg(`⚠️ 備份檔已下載（${(dl.bytes / 1024).toFixed(0)} KB），但檔案已超過可還原上限（${(IMPORT_MAX_BYTES / 1024).toFixed(0)} KB），此檔太大，換手機時無法直接用它還原；上次備份日期未記錄。`);
      renderSaveInfo();
      return;
    }
    saveMsg("✅ 備份檔已下載，收好它，換手機時可以拿它還原。（此瀏覽器不支援跨分頁鎖定，上次備份日期未記錄。）");
    renderSaveInfo();
    return;
  }
  // M-R02／M-R5-01：匯出分三步，日期只在下載成功後才標記——
  // ① 鎖內取已驗證的最新快照（不寫日期）；
  // ② 下載 Blob（失敗不留標記、無未處理 rejection）；
  // ③ 下載成功後再走一次受保護的交易標記 lastExportedAt——主檔已更新時
  //    不把尚未匯出的新進度標成已備份。
  // 匯出用緊湊 JSON（不縮排）：縮排版會比匯入上限大，導致匯出的檔無法重新匯入。
  // H-R6-02：快照比對不能只比 revision——清除後重建的進度 revision 會從 1
  // 重用（ABA）。三者都要一致才標記：世代 ID（saveId）、revision、內容
  //（收藏／圖鑑／保底／抽卡紀錄；updatedAt／lastExportedAt 是寫入附帶欄位，
  // 不進內容比對）。任一不符都視為另一份進度，回傳 export-stale。
  let snapshotRaw = null;
  let snapshotRevision = -1;
  let snapshotSaveId = null;
  let snapshotContentKey = null;
  let snapshotEstBytes = 0;
  let r;
  try {
    r = await withSaveLock(() => {
      // M-R6-01：主檔已消失、但本分頁仍持有舊進度（另一頁已清除、事件尚未
      // 送達）時，不得下載記憶體裡的舊進度。先中止並同步最新狀態；已同步為
      // 空白進度（lastGoodMainRaw 已是 null）時才允許匯出空進度。
      const curRes = store.getResult(SAVE_KEY);
      if (!curRes.ok) return { ok: false, reason: "read-error" };
      if (curRes.value === null && lastGoodMainRaw !== null) {
        return { ok: false, reason: "cleared" };
      }
      const fresh = refreshSaveUnderLock();
      if (!fresh.ok) return fresh;
      // 畫面空白、但瀏覽器裡明明有進度時，絕不匯出空白檔（會害使用者拿空白檔覆蓋備份）。
      if (isEmptySave(save) && storedSaveHasProgress()) return { ok: false, reason: "export-blank" };
      snapshotRaw = JSON.stringify(save);
      snapshotRevision = save.revision;
      snapshotSaveId = save.saveId;
      snapshotContentKey = exportSnapshotKey(save);
      // M-R7-02：匯出是否「可再匯入」，以換裝置重新匯入時的實際持久化大小為準
      //（新裝置 baseRev 視為 0），不是只看本次下載檔大小——下載檔 5,242,858
      // bytes 時，重新匯入還要加日期 ＋22、revision 進位，實際會超限。
      snapshotEstBytes = normalizedSaveBytes(save, 0);
      return { ok: true };
    });
  } catch {
    saveMsg("❌ 匯出失敗（寫入錯誤），請再試一次。");
    renderSaveInfo();
    return;
  }
  if (!r.ok) {
    if (r.reason === "export-blank") {
      saveMsg("❌ 匯出已擋下：瀏覽器裡明明還有進度，但目前畫面是空白的——匯出空白檔會害你丟掉備份。請重新整理頁面，確認進度回來後再匯出。");
      renderSaveInfo();
      return;
    }
    if (r.reason === "conflict" || r.reason === "cleared" || r.reason === "verify" || r.reason === "read-error") {
      loadSave();
      renderAll({ refit: false });
    }
    saveMsg(`❌ 匯出失敗（${persistFailureText(r)}），請再試一次。`);
    renderSaveInfo();
    return;
  }
  // 下載（M-R5-01）：建立 Blob URL 失敗時不得留下已備份標記，也不得有未處理 rejection。
  let dl;
  try {
    dl = downloadSaveBlob(snapshotRaw);
  } catch {
    dl = { ok: false };
  }
  if (!dl.ok) {
    saveMsg("❌ 匯出失敗（下載無法建立），沒有留下已備份標記，請再試一次。");
    renderSaveInfo();
    return;
  }
  // M-R7-02：超限檔案已下載（搶救用），但不得宣稱可匯入、不得標記日期。
  // 以重新匯入時的實際持久化大小判定，不只看本次下載檔大小。
  if (dl.tooLarge || snapshotEstBytes > IMPORT_MAX_BYTES) {
    saveMsg(`⚠️ 備份檔已下載（${(dl.bytes / 1024).toFixed(0)} KB），但檔案已超過可還原上限（${(IMPORT_MAX_BYTES / 1024).toFixed(0)} KB），此檔太大，換手機時無法直接用它還原；上次備份日期未記錄，請再下載一次。`);
    renderSaveInfo();
    return;
  }
  // 下載成功才標記日期：主檔仍是取快照時的版本才寫；期間有新進度時不標記，
  // 容量不足／讀回失敗時也只明示日期未記錄，不謊稱已備份。
  let r2;
  try {
    r2 = await persistUnderLock((fresh) => {
      if (fresh.revision !== snapshotRevision
        || fresh.saveId !== snapshotSaveId
        || exportSnapshotKey(fresh) !== snapshotContentKey) abortTransaction("export-stale");
      return { ...fresh, lastExportedAt: new Date().toISOString() };
    });
  } catch {
    saveMsg("✅ 備份檔已下載，收好它，換手機時可以拿它還原。（但上次備份日期寫入失敗，下次仍會提醒備份。）");
    renderSaveInfo();
    return;
  }
  if (!r2.ok) {
    if (r2.reason === "export-stale") {
      saveMsg("✅ 備份檔已下載，收好它，換手機時可以拿它還原。（下載期間進度有更新，上次備份日期未記錄，請再下載一次。）");
    } else if (r2.reason === "verify") {
      saveMsg("✅ 備份檔已下載，收好它，換手機時可以拿它還原。（上次備份日期是否寫入無法確認，請重新整理確認後再下載一次。）");
    } else {
      saveMsg(`✅ 備份檔已下載，收好它，換手機時可以拿它還原。（但上次備份日期未記錄：${persistFailureText(r2)}，下次仍會提醒備份。）`);
    }
    renderSaveInfo();
    return;
  }
  // 匯出檔案本身已下載成功；上次匯出日期寫不寫得進去不影響備份，只影響提醒文字。
  // 但備份寫入失敗要明示（persistSave 只回傳 .ok 會漏掉 backupOk=false）。
  if (r2.backupOk === false) {
    globalError("⚠️ 備份寫入失敗（可能是儲存空間不足）。下載的備份檔是好的，請收好它。", "storage");
    saveMsg("✅ 備份檔已下載，收好它，換手機時可以拿它還原。（但備份寫入失敗，請盡快再下載一份。）");
  } else {
    if (storageAvailable) clearWarning("storage");
    saveMsg("✅ 備份檔已下載，收好它，換手機時可以拿它還原。");
  }
  renderSaveInfo();
});
/* 匯出下載（共用）：建立 Blob、下載、釋放 URL。回傳 { ok, bytes, tooLarge }；
 * 建立 Blob URL 失敗時拋例外，由呼叫端捕捉——不得留下已備份標記、不得有未處理 rejection（M-R5-01）。
 * M-R7-02：檔案超過匯入上限（IMPORT_MAX_BYTES）時仍下載（可能是使用者唯一
 * 的搶救機會），但呼叫端不得宣稱「換裝置可以匯入」、不得標記 lastExportedAt。 */
function downloadSaveBlob(text) {
  const blob = new Blob([text], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `hsinchu-food-guide-save-${taipeiToday()}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
  return { ok: true, bytes: blob.size, tooLarge: blob.size > IMPORT_MAX_BYTES };
}
/* 實際持久化大小（M-R7-02）：精確算出這份進度寫入主檔後的大小，不是估算——
 * 與 persistSave 完全相同的轉換：legacy ID 換 36 字元正式 UUID、revision 取
 * max(檔案 revision, 現有主檔 revision)＋1、updatedAt 一律改寫成 24 字元完整
 * ISO 日期；再加首次匯出時 lastExportedAt 由 null 變日期的 ＋22 bytes。
 * 匯出與匯入共用此判定：任何此值超限的檔案都不得宣稱可直接匯入。 */
function normalizedSaveBytes(validatedSave, baseRev = 0) {
  const copy = JSON.parse(JSON.stringify(validatedSave));
  if (!copy.saveId || typeof copy.saveId !== "string" || copy.saveId.startsWith("legacy-")) {
    copy.saveId = "00000000-0000-4000-8000-000000000000";
  }
  const rev = Number.isInteger(copy.revision) ? copy.revision : 0;
  const base = Number.isInteger(baseRev) ? baseRev : 0;
  copy.revision = Math.max(rev, base) + 1;
  copy.updatedAt = "2000-01-01T00:00:00.000Z";
  const bytes = new TextEncoder().encode(JSON.stringify(copy)).length;
  return bytes + (copy.lastExportedAt ? 0 : 22);
}
document.getElementById("import-btn").addEventListener("click", () => {
  document.getElementById("import-file").click();
});
document.getElementById("import-file").addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (!file) return;
  if (!appReady) {
    saveMsg("❌ 目錄還沒載入完成，現在不能還原（避免覆蓋掉有效進度），請重新整理後再試。");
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
  reader.onload = async () => {
    // 匯入基準（M-R08）：使用者按下確認時的主檔內容；鎖內發現主檔已變動，
    // 代表另一分頁在確認期間寫入了新進度，必須取消匯入、請使用者重新確認，
    // 不得無條件覆蓋確認時尚不存在的新進度。
    // H-R5-02：基準讀取失敗時不得拿 null 當基準——那會讓鎖內比對誤判為「無主檔」。
    const importBaselineRes = store.getResult(SAVE_KEY);
    if (!importBaselineRes.ok) {
      saveMsg("❌ 還原失敗（備份檔讀取失敗），現有進度不受影響。");
      e.target.value = "";
      return;
    }
    const importBaselineRaw = importBaselineRes.value;
    // 與 loadSave／persistSave 一致：驗證時不過濾店家 ID（傳 null），未知 ID 予以保留；
    // 否則匯出的檔案在回退目錄下會被整份拒絕匯入。
    const result = validateSave(reader.result, null);
    if (!result || result.dropped.length) {
      saveMsg(!result
        ? "❌ 這個檔案不是有效的圖鑑存檔（版本不符或格式錯誤），沒有覆蓋現有進度。"
        : `❌ 存檔裡有異常資料（${result.dropped.join("、")}），為了安全起見沒有匯入。請檢查檔案來源。`);
    } else {
      const imported = result.save;
      applyEarnedAchievements(imported);
      // M-R7-01 殘留：匯入視為建立新的本機進度世代，一律 mint 新 saveId——
      // 清除後匯入舊備份不得恢復舊世代 ID，否則舊快照的三重比對會全數通過、
      // 把已清除進度的備份日期標記到重建的進度上。
      imported.saveId = newSaveId();
      // M-R7-02：正規化後（補 ID、首次匯出加日期）會超過匯入上限的檔案不得匯入，
      // 否則匯入成功後產品立刻產出自己無法重新匯入的存檔。預估以目前主檔
      // revision 為準；鎖內寫入前還會以最新主檔再算一次（見下方）。
      let baseRev = 0;
      try {
        const cur = JSON.parse(importBaselineRaw || "null");
        if (cur && Number.isInteger(cur.revision)) baseRev = cur.revision;
      } catch { /* 損壞的主檔視為 revision 0 */ }
      const estBytes = normalizedSaveBytes(imported, baseRev);
      if (estBytes > IMPORT_MAX_BYTES) {
        saveMsg(`❌ 這個備份檔整理後約 ${(estBytes / 1024).toFixed(0)} KB，超過可還原上限（${(IMPORT_MAX_BYTES / 1024).toFixed(0)} KB），為了避免還原後無法再備份，沒有覆蓋現有進度。`);
        e.target.value = "";
        return;
      }
      const summary = `收藏 ${imported.favorites.length} 間、已抽到 ${Object.keys(imported.collections).length} 間、稱號 ${imported.achievementIds.length} 個、抽卡紀錄 ${imported.draws.length} 筆`;
      if (!confirm(`確定要用這個備份檔覆蓋目前進度嗎？\n${summary}\n（目前進度會被取代，建議先下載備份檔！）`)) {
        saveMsg("已取消匯入，現有進度不受影響。");
      } else {
        /* H03：匯入走同一把鎖；以目前主檔為基準遞增 revision（persistSave 處理），
         * 另一分頁剛寫入時以鎖內最新狀態為準，不靜默覆蓋。 */
        let r;
        try {
          r = await persistUnderLock((fresh) => {
            const curRes = store.getResult(SAVE_KEY);
            if (!curRes.ok) abortTransaction("read-error");
            if (curRes.value !== importBaselineRaw) abortTransaction("import-stale");
            // M-R7-02：在鎖內、寫入主檔之前，以最新主檔 revision 再算一次實際
            // 持久化大小；超限時保留原主檔。
            if (normalizedSaveBytes(imported, fresh.revision) > IMPORT_MAX_BYTES) abortTransaction("import-too-large");
            return imported;
          });
        } catch {
          saveMsg("❌ 還原失敗（寫入錯誤），現有進度不受影響。");
          e.target.value = "";
          return;
        }
        if (r.ok) {
          if (r.backupOk === false) {
            globalError("⚠️ 主存檔已儲存，但備份寫入失敗（可能是儲存空間不足）。請到「手帖 → 存檔與備份」下載備份檔。", "storage");
            saveMsg("⚠️ 還原成功，但備份寫入失敗，請盡快下載一份備份檔。");
          } else {
            saveMsg("✅ 還原成功！進度已拿回來了。");
            if (storageAvailable) clearWarning("storage");
          }
          clearDrawResultArea();
          renderAll();
        } else {
          reportPersistFailure(r, `⚠️ 還原失敗（${persistFailureText(r)}），現有進度不受影響。`);
        }
      }
    }
    e.target.value = "";
  };
  reader.readAsText(file);
});
document.getElementById("reset-btn").addEventListener("click", async () => {
  if (!saveLoaded) {
    saveMsg("❌ 目錄還沒載入完成，請稍後再清除。");
    return;
  }
  // 降級模式下清除只清得到記憶體，原存檔仍在瀏覽器裡：不可謊報清除成功。
  if (!storageAvailable) {
    saveMsg("❌ 本地儲存無法使用，無法確認已儲存的進度是否清除（原存檔可能仍在瀏覽器裡）。請先恢復瀏覽器儲存空間再試。");
    return;
  }
  if (!confirm("確定要清除全部進度嗎？收藏、圖鑑、稱號、保底、抽卡紀錄都會不見。建議先下載備份檔！")) return;
  /* H03：清除走同一把鎖——先刪備份再刪主檔，且記憶體狀態也在鎖內清空，
   * 不讓另一分頁的寫入或備份輪轉在中間把舊進度復活。
   * H-R6-01：刪除已經完成後，讀回失敗只能表示「無法確認結果」，不能證明
   * 資料仍存在——絕不能再宣稱「清除失敗，進度還在」。因此：
   * ① 刪前先確認主檔與備份均可讀取，任一讀取失敗時零刪除並中止；
   * ② 刪後讀回失敗回傳獨立的 verify 狀態（分備份／主檔兩階段），訊息必須
   * 與實際狀態一致：備份階段失敗＝主檔尚未刪除；主檔階段失敗＝刪除已執行、
   * 記憶體同步為已清除，但結果無法確認，設不確定旗標、提示重新整理確認；
   * ③ 成功清除時同步重設讀取及不確定旗標。 */
  let r;
  try {
    r = await withSaveLock(() => {
      const mainPre = store.getResult(SAVE_KEY);
      const backupPre = store.getResult(BACKUP_KEY);
      if (!mainPre.ok || !backupPre.ok) {
        return { ok: false, reason: "read-error" };
      }
      // 先刪備份再刪主檔：storage 事件是逐 key 派發，若先刪主檔，另一分頁可能在
      // 備份還沒刪掉之間收到事件、從備份把主檔重建回來。
      // 備份刪不掉時立即中止、不得繼續刪主檔，否則最新主檔遺失、只剩舊備份（M-R07）。
      const backup = store.remove(BACKUP_KEY);
      if (!backup.ok) return { ok: false, reason: "unavailable" };
      const backupCheck = store.getResult(BACKUP_KEY);
      if (!backupCheck.ok) return { ok: false, reason: "verify", stage: "backup" };
      if (backupCheck.value !== null) return { ok: false, reason: "unavailable" };
      const main = store.remove(SAVE_KEY);
      if (!main.ok) return { ok: false, reason: "unavailable" };
      const mainCheck = store.getResult(SAVE_KEY);
      if (!mainCheck.ok) {
        // 主檔刪除呼叫已成功，只有讀回確認失敗：記憶體同步為已清除，但結果
        // 無法確認——設不確定旗標，抽卡暫停，直到重新整理確認。
        save = defaultSave();
        lastGoodMainRaw = null;
        lastSeenMainRaw = null;
        mainNeedsRepairRaw = null;
        saveReadFailed = true;
        saveUncertain = true;
        return { ok: false, reason: "verify", stage: "main" };
      }
      if (mainCheck.value !== null) return { ok: false, reason: "unavailable" };
      // 舊稱號已不參與沒有主檔的空進度；清掉僅供本機舊檔遷移的副本。
      store.remove(LEGACY_ACHIEVEMENT_KEY);
      save = defaultSave();
      lastGoodMainRaw = null;
      lastSeenMainRaw = null;
      mainNeedsRepairRaw = null;
      saveReadFailed = false;
      saveUncertain = false;
      return { ok: true };
    });
  } catch {
    saveMsg("❌ 清除失敗（寫入錯誤），進度還在。請再試一次。");
    return;
  }
  if (!r.ok) {
    if (r.reason === "lock-timeout") saveMsg("❌ 清除逾時（另一分頁正在寫入），請再試一次。");
    else if (r.reason === "lock-error") saveMsg("❌ 清除失敗（跨分頁鎖定失敗），請再試一次。");
    else if (r.reason === "no-lock") saveMsg("❌ 此瀏覽器不支援跨分頁鎖定，清除已停用；請改用新版瀏覽器。");
    else if (r.reason === "read-error") saveMsg("❌ 清除失敗（讀取存檔失敗），未刪除任何進度。請重新整理後再試一次。");
    else if (r.reason === "verify" && r.stage === "main") {
      cancelReveal();
      lastResultShop = null;
      document.getElementById("draw-result").innerHTML = "";
      const ann = document.getElementById("draw-announcement");
      if (ann) ann.textContent = "";
      renderAll();
      globalError("⚠️ 清除結果無法確認：刪除已執行，但讀回確認失敗。請重新整理頁面，確認進度是否已清除後再操作。", "storage");
      saveMsg("⚠️ 清除結果無法確認：刪除已執行，但讀回確認失敗，請重新整理確認進度是否已清除。");
    }
    else if (r.reason === "verify") {
      globalError("⚠️ 清除結果無法確認：備份刪除後讀回確認失敗，主檔尚未刪除。請重新整理頁面確認後再試一次。", "storage");
      saveMsg("⚠️ 清除結果無法確認：備份刪除後讀回確認失敗，主檔尚未刪除，請重新整理確認後再試一次。");
    }
    else saveMsg("❌ 清除失敗，進度還在。請再試一次。");
    return;
  }
  cancelReveal();
  lastResultShop = null;
  document.getElementById("draw-result").innerHTML = "";
  const ann = document.getElementById("draw-announcement");
  if (ann) ann.textContent = "";
  clearWarning("storage");
  renderAll();
  saveMsg("已清除全部進度。");
});

/* Backups are a utility, not a primary gameplay tab. */
const savePanel = document.getElementById("tab-save");
document.getElementById("save-open").addEventListener("click", () => {
  renderSaveInfo();
  if (!savePanel.open) savePanel.showModal();
});
document.getElementById("save-close").addEventListener("click", () => savePanel.close());

/* ---------- 分頁與篩選事件 ---------- */
/* 完整 ARIA Tabs：aria-selected／tabindex 同步、方向鍵／Home／End 切換（E01）。 */
const tabButtons = [...document.querySelectorAll(".tab")];
function selectTab(btn, focusIt = false) {
  const changingPage = btn.getAttribute("aria-selected") !== "true";
  /* 動畫中切分頁：立即完成揭曉、停止特效，不留殘留遮罩或重複結果（Codex 3.3）。 */
  finishReveal();
  if (changingPage) closeRevealScene(false);
  tabButtons.forEach((b) => {
    const selected = b === btn;
    b.classList.toggle("active", selected);
    b.setAttribute("aria-selected", String(selected));
    b.tabIndex = selected ? 0 : -1;
  });
  document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
  document.getElementById("tab-" + btn.dataset.tab).classList.add("active");
  /* 吉祥物位置：抽卡分頁是主角（回到 hero 中央），其他分頁縮成角落陪伴角色。 */
  document.body.classList.toggle("mascot-corner", btn.dataset.tab !== "draw");
  if (btn.dataset.tab === "guide") {
    renderPilgrimage();
    if (map) setTimeout(() => map.invalidateSize(), 50);
  }
  if (btn.dataset.tab === "journal") renderJournalFoodStamps();
  if (btn.dataset.tab === "draw") refreshDrawUI(); // 跨日後回到抽卡頁即刷新（C07）
  /* 隱藏分頁的待更新在這裡一次 flush（抽卡成功後只標 dirty，見 Codex 1.2）。 */
  if (btn.dataset.tab === "collection" && collectionDirty) {
    renderCollection();
    collectionDirty = false;
  }
  if (focusIt) btn.focus({ preventScroll: true });
  if (changingPage) window.scrollTo({ top: 0, behavior: "instant" });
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
document.getElementById("guide-draw-entry")?.addEventListener("click", () => {
  selectTab(document.getElementById("tab-btn-draw"), true);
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
  /* 篩選變更過渡：列表容器短淡入（renderCards 的 animate 選項；搜尋輸入不觸發）。 */
  document.getElementById(id).addEventListener("input", () => renderCards({ animate: true }));
}
/* 第三批：排序（離我最近要先拿到位置）與「現在有開」篩選。 */
document.getElementById("f-sort").addEventListener("change", (e) => {
  if (e.target.value === "nearby") {
    if (userLocation) {
      setLocationStatus("📍 已依你的位置排序（直線距離，僅供參考）。");
      renderCards({ animate: true });
    } else {
      requestUserLocation();
    }
  } else {
    setLocationStatus("");
    renderCards({ animate: true });
  }
});
document.getElementById("f-open").addEventListener("change", () => renderCards({ animate: true }));
document.getElementById("relocate-btn").addEventListener("click", requestUserLocation);
document.querySelectorAll(".meal-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    /* 切餐別先完成原本的揭曉（Codex 3.3），不要讓舊動畫殘留在新餐別的結果區。 */
    finishReveal();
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
/* 揭曉期間再按＝跳過，不重複扣次數（handleDrawClick）；寫入中忽略連點。 */
document.getElementById("draw-btn").addEventListener("click", handleDrawClick);
/* 地區／抵達時間改了要立刻重算候選池與保底提示，否則提示會是舊條件的結果；
 * 揭曉進行中先完成舊揭曉（停止舊特效、刷新條件）。 */
document.getElementById("draw-city").addEventListener("change", () => { finishReveal(); refreshDrawUI(); });
document.getElementById("arrival").addEventListener("change", () => { finishReveal(); refreshDrawUI(); });
document.getElementById("pool-preview-stamps").addEventListener("change", () => refreshDrawUI());

/* 清掉抽卡結果區、朗讀與揭曉狀態（L-R5-03）：進度被取代／清除時舊結果已失效，
 * 結果卡片、動畫與朗讀區要一併清掉，不得只清一半。 */
function clearDrawResultArea() {
  cancelReveal();
  lastResultShop = null;
  const box = document.getElementById("draw-result");
  if (box) box.innerHTML = "";
  const ann = document.getElementById("draw-announcement");
  if (ann) ann.textContent = "";
}

/* 多分頁同步（A08）：其他分頁寫入存檔時，本分頁重新載入並重繪（不重設地圖視角）。
 * 目錄還沒載入完成也要同步載入存檔（只載入、不重繪）：否則另一分頁清除後，
 * 本頁匯出會把舊進度寫回主檔、復活已刪除的存檔。
 * 揭曉進行中先完成揭曉（已寫入的抽卡有效），再依新存檔重繪。 */
window.addEventListener("storage", (e) => {
  // key 為 null 代表整個網站儲存被清除（clear site data），也要同步，不得忽略。
  if (e.key !== null && e.key !== SAVE_KEY) return;
  loadSave();
  // 主檔與備份都沒了（另一分頁清除）：舊抽卡結果已失效，連同揭曉狀態一起清掉，
  // 不留上一份進度的結果卡片（L-R02）。
  const mainRes = store.getResult(SAVE_KEY);
  const backupRes = store.getResult(BACKUP_KEY);
  if (mainRes.ok && backupRes.ok && !mainRes.value && !backupRes.value) {
    clearDrawResultArea();
  } else if (lastResultShop && !save.draws.some((d) => canonicalShopId(d.shopId) === lastResultShop.id)) {
    // 另一分頁匯入了不含舊結果的進度（L-R5-03）：舊結果卡片與朗讀一併清掉。
    clearDrawResultArea();
  }
  if (!appReady) return;
  finishReveal();
  renderAll({ refit: false });
});
/* 跨日刷新（C07）：分頁回到可見、或從快取恢復時，重新計算今日抽卡次數。
 * 切到背景分頁時先完成揭曉、停止特效（計時器在背景會被節流，不能只靠它結束動畫）。 */
document.addEventListener("visibilitychange", () => {
  if (document.hidden) { finishReveal(); return; }
  if (appReady) { refreshDrawUI(); refreshOpenStatus(); renderPilgrimage(); }
});
/* 系統切換 reduced-motion 時立即揭曉。 */
if (motionQuery && typeof motionQuery.addEventListener === "function") {
  motionQuery.addEventListener("change", (e) => {
    if (!e.matches) finishReveal();
  });
} else if (motionQuery && typeof motionQuery.addListener === "function") {
  motionQuery.addListener((e) => {
    if (!e.matches) finishReveal();
  });
}
window.addEventListener("pageshow", () => {
  if (appReady) { refreshDrawUI(); refreshOpenStatus(); renderPilgrimage(); }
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
    globalError("⚠️ 本地儲存無法使用（被瀏覽器封鎖）：可以瀏覽、搜尋與抽卡，但進度只暫存在這個分頁，關掉就不見了。請到「手帖 → 存檔與備份」下載備份檔。", "storage");
  } else if (!store.writeAvailable()) {
    // 儲存空間已滿：進度讀得到、看得到，但新進度存不下來——啟動時就明說，
    // 不要等使用者抽了卡才發現沒存下來。
    globalError("⚠️ 瀏覽器儲存空間已滿：你的進度還在、看得到，但新的抽卡、收藏存不下來。請先到「手帖 → 存檔與備份」下載備份檔，再清理瀏覽器儲存空間。", "storage");
  } else if (saveWritesBlocked()) {
    // 無 Web Locks：寫入已停用（H-R02），啟動時就明說，不要等使用者操作才發現。
    globalError("⚠️ 此瀏覽器不支援跨分頁鎖定（Web Locks）：為避免多分頁同時操作遺失進度，抽卡、收藏、匯入與清除已停用；瀏覽、搜尋與匯出仍可使用。請改用新版瀏覽器。", "storage");
  }
  const counts = { R: 0, SR: 0, SSR: 0, UR: 0 };
  for (const s of shops) counts[s.rarity]++;
  const cityHsinchu = shops.filter((s) => s.city === "新竹市").length;
  const cityZhubei = shops.filter((s) => s.city === "竹北").length;
  // 稀有度包成 chip（innerHTML，但 textContent 與舊版純文字格式一致，測試不斷言 HTML）。
  document.getElementById("stats").innerHTML =
    `${shops.length} 間店 · <span class="stat-chip stat-ur">UR ${counts.UR}</span> · <span class="stat-chip stat-ssr">SSR ${counts.SSR}</span> · <span class="stat-chip stat-sr">SR ${counts.SR}</span> · <span class="stat-chip stat-r">R ${counts.R}</span>（新竹市 ${cityHsinchu}／竹北 ${cityZhubei}）`;
  document.getElementById("dateline").textContent =
    `目錄版本 ${catalog.usedVersion || manifest.version} · 更新於 ${manifest.updatedAt}${manifest.previous ? ` · 上一版 ${manifest.previousVersion || manifest.previous}` : ""}${catalog.fromFallback ? " · 目前使用備援目錄" : ""}`;
  const cuisines = [...new Set(shops.map((s) => cuisineCategory(s.cuisine)))].sort();
  document.getElementById("f-cuisine").innerHTML =
    '<option value="">全部料理</option>' + cuisines.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join("");
  appReady = true;
  renderPilgrimage();
  renderCards();
  refreshDrawUI();
  renderCollection();
  renderSaveInfo();
  initMap(); // 地圖最後初始化，失敗不影響其他功能（C02）
  // 地圖在 renderCards() 之後才建立，建好後要補一次標記，否則首屏地圖是空的。
  if (map) renderMapMarkers(filteredShops());
  // 地圖尺寸補救：#map 高度用 svh，字體／手機工具列變化會讓容器在 Leaflet
  // 量完尺寸後才長高——fitBounds 若用 0 高度算，就會縮成世界視角、底部圖磚也載不進來。
  // 所以排版穩定後再量一次尺寸、重框新竹；視窗大小變化時也只重算尺寸、不動使用者正在看的位置。
  if (map) {
    const settleMap = () => { map.invalidateSize(); renderMapMarkers(filteredShops()); };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(settleMap);
    setTimeout(settleMap, 500);
    let mapResizeTimer = null;
    window.addEventListener("resize", () => {
      if (mapResizeTimer) clearTimeout(mapResizeTimer);
      mapResizeTimer = setTimeout(() => { if (map) map.invalidateSize(); }, 200);
    });
  }
  // 第三批：deep link ?shop=xxx（目錄載入後才定位）；營業狀態每分鐘重算。
  handleDeepLink();
  if (typeof setInterval === "function") setInterval(() => {
    refreshOpenStatus();
    if (pilgrimageDay && pilgrimageDay !== taipeiToday()) {
      renderPilgrimage();
      refreshDrawUI();
    }
  }, 60000);
})();
