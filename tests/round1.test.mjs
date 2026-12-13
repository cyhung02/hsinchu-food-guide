// Round-1 regression test for food-guide-static/app.js (DOM stub, no browser).
// Run: npm test  （或 node --test tests/*.test.mjs）
// 第二輪第一批更新：155 間（C08 shop-088 SSR 67 分（對齊現目錄 v20261213b））、
// 目錄檔改由 manifest.catalog 讀取、標記層數量＝篩選後卡片數量、
// P0-1 跨分頁衝突、P0-3 查核過期停用抽卡。
// 2026-12-13 第五批移植進 repo tests/（node:test＋DOM stub）。
import vm from "node:vm";
import fs from "node:fs";

import path from "node:path";
import { fileURLToPath } from "node:url";
// repo 根目錄（由本檔位置推導；CI 與本機皆可用，不再寫死絕對路徑）。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appJs = fs.readFileSync(`${ROOT}/app.js`, "utf8");
const manifest = JSON.parse(fs.readFileSync(`${ROOT}/data/manifest.json`, "utf8"));
const catalog = JSON.parse(fs.readFileSync(`${ROOT}/${manifest.catalog}`, "utf8"));
const shopIds = new Set(catalog.map((s) => s.id));

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`✔ ${name}`); }
  else { fail++; console.log(`✘ ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class El {
  constructor(tag, id) {
    this.tagName = (tag || "div").toUpperCase();
    this.id = id || "";
    this.children = [];
    this._listeners = {};
    this._attrs = {};
    this.dataset = {};
    this.style = {};
    const set = new Set();
    this.classList = {
      add: (...c) => c.forEach((x) => set.add(x)),
      remove: (...c) => c.forEach((x) => set.delete(x)),
      toggle: (c, f) => { if (f === undefined) f = !set.has(c); f ? set.add(c) : set.delete(c); return f; },
      contains: (c) => set.has(c),
    };
    this._html = "";
    this.textContent = "";
    this.value = "";
    this.disabled = false;
    this.hidden = false;
    this.tabIndex = 0;
  }
  get innerHTML() { return this._html; }
  // stub 同步 textContent（去標籤），讓 textContent 斷言在 innerHTML 渲染下仍有效。
  set innerHTML(v) { this._html = String(v); this.textContent = String(v).replace(/<[^>]*>/g, ""); }
  addEventListener(t, fn) { (this._listeners[t] ??= []).push(fn); }
  dispatch(type, ev = {}) {
    for (const fn of this._listeners[type] || []) fn({ ...ev, target: ev.target || this, currentTarget: this, preventDefault() {} });
  }
  click() { this.dispatch("click"); }
  focus() {}
  scrollIntoView() {}
  setAttribute(k, v) { this._attrs[k] = String(v); }
  getAttribute(k) { return this._attrs[k] ?? null; }
  insertAdjacentHTML(_pos, html) { this._html += html; this.textContent = this._html.replace(/<[^>]*>/g, ""); }
  replaceWith() {}
  querySelector() { return null; }
  querySelectorAll() { return []; }
}

function makeStorage(mode) {
  const data = new Map();
  const st = {
    _data: data,
    getItem(k) { if (mode().blocked) throw new Error("denied"); return data.has(k) ? data.get(k) : null; },
    setItem(k, v) { if (mode().blocked || mode().failWrite) throw new Error("denied"); if (mode().failBackup && k === "hsinchu-food-guide:v2:backup") throw new Error("denied"); data.set(k, String(v)); },
    removeItem(k) { if (mode().blocked || mode().failWrite) throw new Error("denied"); data.delete(k); },
  };
  return st;
}

function makeSharedLocks() {
  const state = new Map(); // name -> { held, queue: [] }
  function request(name, optionsOrCallback, callback) {
    if (typeof optionsOrCallback === "function") { callback = optionsOrCallback; optionsOrCallback = {}; }
    const options = optionsOrCallback || {};
    return new Promise((resolve, reject) => {
      const st = state.get(name) || { held: false, queue: [] };
      state.set(name, st);
      const entry = { callback, resolve, reject, started: false };
      const onAbort = () => {
        if (entry.started) return; // 已開始執行不中斷，只取消等待中的請求
        const i = st.queue.indexOf(entry);
        if (i >= 0) st.queue.splice(i, 1);
        const reason = (options.signal && options.signal.reason)
          || Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
        reject(reason);
      };
      if (options.signal) {
        if (options.signal.aborted) { onAbort(); return; }
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
      st.queue.push(entry);
      pump(st);
    });
  }
  function pump(st) {
    if (st.held) return;
    const entry = st.queue.shift();
    if (!entry) return;
    entry.started = true;
    st.held = true;
    (async () => {
      try {
        entry.resolve(await entry.callback());
      } catch (e) {
        entry.reject(e);
      } finally {
        st.held = false;
        pump(st);
      }
    })();
  }
  return { request };
}

function buildContext(mode) {
  const els = new Map();
  const el = (id, tag = "div") => { if (!els.has(id)) els.set(id, new El(tag, id)); return els.get(id); };
  const tabs = ["guide", "draw", "collection", "save"].map((t) => {
    const b = el(`tab-btn-${t}`, "button"); b.dataset.tab = t; return b;
  });
  const panels = ["guide", "draw", "collection", "save"].map((t) => el(`tab-${t}`, "section"));
  const mealBtns = ["breakfast", "lunch", "dinner"].map((m) => {
    const b = new El("button"); b.dataset.meal = m; return b;
  });
  const docListeners = {};
  const winListeners = {};
  let markerCount = 0;
  const markers = [];
  let lastBlobText = "";
  const RecordingBlob = class extends globalThis.Blob {
    constructor(parts, opts) { super(parts, opts); lastBlobText = parts.map((p) => String(p)).join(""); }
  };
  const L = {
    map() { return { setView() { return this; }, fitBounds() {}, invalidateSize() {}, removeLayer() {} }; },
    tileLayer() { return { addTo() { return this; } }; },
    layerGroup() { return { addTo() { return this; }, clearLayers() { markerCount = 0; markers.length = 0; } }; },
    circleMarker(latlng, opts) {
      markerCount++;
      const rec = { latlng, opts: opts || {}, popup: "" };
      markers.push(rec);
      return { bindPopup(html) { rec.popup = html; return this; }, addTo() { return this; } };
    },
    circle() { return { addTo() { return this; } }; },
    latLngBounds() { return { pad() { return this; } }; },
  };
  const storage = makeStorage(mode);
  const sandbox = {
    console, setTimeout, clearTimeout, Intl, TextEncoder, JSON, Math, Date,
    URL: globalThis.URL, Blob: globalThis.Blob, AbortController: globalThis.AbortController,
    crypto: globalThis.crypto, CSS: { escape: (s) => String(s).replace(/["\\]/g, "\\$&") },
    confirm: () => true,
    location: { reload() {} },
    localStorage: storage,
    L,
    Blob: RecordingBlob,
    fetch: async (url) => {
      if (mode().failCatalog) return { ok: false, status: 500, json: async () => { throw new Error("500"); } };
      let data = { "data/manifest.json": manifest, [manifest.catalog]: catalog, "data/catalog.v20261213.json": catalog }[url];
      if (mode().expiredCatalog && url === manifest.catalog) {
        data = JSON.parse(JSON.stringify(catalog));
        for (const s of data) s.checked_date = "2026-11-01";
      }
      if (data) return { ok: true, json: async () => JSON.parse(JSON.stringify(data)) };
      return { ok: false, status: 404, json: async () => { throw new Error("404"); } };
    },
    FileReader: class { readAsText(file) { this.result = file.data; if (this.onload) this.onload(); } },
    document: {
      getElementById: (id) => el(id),
      querySelectorAll: (sel) => {
        if (sel === ".tab") return tabs;
        if (sel === ".panel") return panels;
        if (sel === ".meal-btn") return mealBtns;
        return [];
      },
      querySelector: () => null,
      createElement: (tag) => new El(tag),
      addEventListener: (t, fn) => { (docListeners[t] ??= []).push(fn); },
      dispatch: (type, ev) => { for (const fn of docListeners[type] || []) fn(ev); },
      hidden: false,
    },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener: (t, fn) => { (winListeners[t] ??= []).push(fn); },
    dispatchWindow: (type, ev) => { for (const fn of winListeners[type] || []) fn(ev); },
  };
  sandbox.window = sandbox;
  sandbox.URL.createObjectURL = () => "blob:test";
  sandbox.URL.revokeObjectURL = () => {};
  sandbox.document.defaultView = sandbox;
  // DOM stub 補 navigator.locks（Web Locks）：無鎖時 app.js 會停用抽卡；
  // 既有測試預設跑在有鎖模式（沿用 batch4 的 makeSharedLocks）。
  const locks = makeSharedLocks();
  sandbox.navigator = { locks };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(appJs, ctx, { filename: "app.js" });
  return { ctx, el, tabs, panels, storage, docListeners, dispatchWindow: sandbox.dispatchWindow, locks, get markerCount() { return markerCount; }, markers, get lastBlobText() { return lastBlobText; }, sandbox };
}

async function waitFor(fn, timeoutMs = 5000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) { if (fn()) return true; await sleep(50); }
  return false;
}

// ---------- 主流程：正常 localStorage ----------
{
  const mode = () => ({});
  const built = buildContext(mode);
  const { ctx, el, tabs, storage, markers } = built;
  const ok = await waitFor(() => el("stats").textContent.includes("155 間店"));
  check("init 載入 155 間店", ok, el("stats").textContent);
  check("stats 稀有度分布", el("stats").textContent.includes("UR 1 · SSR 25 · SR 85 · R 44"), el("stats").textContent);
  check("卡片渲染", el("cards").innerHTML.includes(catalog[0].name), el("count").textContent);
  check("首屏地圖標記 155 個 (C02 回歸)", built.markerCount === 155, `markers=${built.markerCount}`);
  check("count 文字", el("count").textContent.includes("共 155 間"), el("count").textContent);

  // 第二輪第一批：標記層數量＝卡片數量、群組 popup、位移、虛線、半徑區分
  const guo = markers.find((m) => m.popup.includes("郭家元祖潤餅"));
  check("城隍廟群組 popup 列出同點店家", guo && ["林家肉圓", "柳家肉燥飯", "王記蚵仔煎", "阿城號米粉", "周家燒麻糬", "阿忠冰店"].every((n) => guo.popup.includes(n)), guo ? guo.popup.slice(0, 300) : "no marker");
  check("群組 popup 每間都有看卡片連結", guo && ["shop-045", "shop-087", "shop-089", "shop-136", "shop-143", "shop-090"].every((id) => guo.popup.includes(`data-shop="${id}"`)), guo ? guo.popup.slice(0, 300) : "no marker");
  const clusterMarkers = markers.filter((m) => m.popup.includes("郭家元祖潤餅"));
  const distinctPos = new Set(clusterMarkers.map((m) => `${m.latlng[0]},${m.latlng[1]}`));
  check("同群標記位移後座標各不相同", clusterMarkers.length >= 7 && distinctPos.size === clusterMarkers.length, `n=${clusterMarkers.length} distinct=${distinctPos.size}`);
  const estIdx = catalog.findIndex((s) => s.coord_estimated);
  check("位置約略標記有虛線邊框", estIdx >= 0 && markers[estIdx].opts.dashArray === "4 3", `idx=${estIdx} dash=${markers[estIdx] && markers[estIdx].opts.dashArray}`);
  const rIdx = catalog.findIndex((s) => s.rarity === "R");
  const srIdx = catalog.findIndex((s) => s.rarity === "SR");
  const ssrIdx = catalog.findIndex((s) => s.rarity === "SSR");
  const urIdx = catalog.findIndex((s) => s.rarity === "UR");
  check("稀有度標記半徑 R<S<SSR<UR", markers[rIdx].opts.radius === 5 && markers[srIdx].opts.radius === 7 && markers[ssrIdx].opts.radius === 9 && markers[urIdx].opts.radius === 11,
    `R=${markers[rIdx].opts.radius} SR=${markers[srIdx].opts.radius} SSR=${markers[ssrIdx].opts.radius} UR=${markers[urIdx].opts.radius}`);

  // C08 合併
  const s088 = catalog.find((s) => s.id === "shop-088");
  check("C08：shop-142 已刪除", !catalog.some((s) => s.id === "shop-142"));
  check("C08：shop-088 為 SSR 67 分", s088 && s088.rarity === "SSR" && s088.score === 67, JSON.stringify(s088 && { rarity: s088.rarity, score: s088.score }));
  check("C08：shop-088 評分 3.5／1151 則、素食潤餅", s088 && s088.rating === 3.5 && s088.rating_count === 1151 && s088.must_order.includes("素食潤餅"), JSON.stringify(s088 && { rating: s088.rating, rating_count: s088.rating_count, must_order: s088.must_order }));
  check("C08：shop-088 證據作者 5 位、平台 3 個", s088 && s088.evidence_authors === 5 && s088.evidence_platforms === 3, JSON.stringify(s088 && { evidence_authors: s088.evidence_authors, evidence_platforms: s088.evidence_platforms }));

  // 篩選：標記層數量＝篩選後卡片數量
  el("f-city").value = "竹北";
  el("f-city").dispatch("input");
  await sleep(50);
  check("篩選竹北 66 間", el("count").textContent.includes("共 66 間"), el("count").textContent);
  check("篩選竹北後標記層＝66", built.markerCount === 66, `markers=${built.markerCount}`);
  el("f-city").value = "";
  el("f-rarity").value = "UR";
  el("f-rarity").dispatch("input");
  await sleep(50);
  check("篩選 UR 1 間", el("count").textContent.includes("共 1 間"), el("count").textContent);
  check("篩選 UR 後標記層＝1", built.markerCount === 1, `markers=${built.markerCount}`);
  el("f-rarity").value = "";
  el("f-rarity").dispatch("input");
  await sleep(50);
  check("清除篩選後標記層回到 155", built.markerCount === 155, `markers=${built.markerCount}`);

  // 抽卡：早餐預設 08:30，抽 2 次，第 3 次擋下
  el("draw-btn").click();
  await sleep(50);
  el("draw-btn").click();
  await sleep(50);
  const hist1 = (el("draw-history").innerHTML.match(/<li>/g) || []).length;
  check("抽卡 2 次有紀錄", hist1 === 2, el("draw-history").innerHTML.slice(0, 200));
  check("抽完顯示剩 0 次", el("draw-status").textContent.includes("還能抽 0 次"), el("draw-status").textContent);
  el("draw-btn").click();
  await sleep(50);
  const hist2 = (el("draw-history").innerHTML.match(/<li>/g) || []).length;
  check("第 3 次抽卡被擋下", hist2 === 2);

  // 第二輪第二批：揭曉結果（stub 視為 reduced-motion，立即顯示）＋抽完提示
  check("揭曉結果有稀有度橫幅", el("draw-result").innerHTML.includes("reveal-banner"), el("draw-result").innerHTML.slice(0, 200));
  check("揭曉只朗讀一次最終結果", el("draw-announcement").textContent.includes("抽到") && el("draw-announcement").textContent.includes("已收入圖鑑"), el("draw-announcement").textContent);
  check("抽完提示明天再來＋已抽紀錄", el("draw-note").innerHTML.includes("用完") && el("draw-note").innerHTML.includes("明天"), el("draw-note").innerHTML.slice(0, 200));
  check("抽完提示有下一步按鈕", el("draw-note").innerHTML.includes("看看我的圖鑑"), el("draw-note").innerHTML.slice(0, 200));

  // 保底
  const cands = [
    ...catalog.filter((s) => s.rarity === "SSR").slice(0, 5).map((s) => ({ id: s.id, rarity: s.rarity })),
    ...catalog.filter((s) => s.rarity === "UR").map((s) => ({ id: s.id, rarity: s.rarity })),
    ...catalog.filter((s) => s.rarity === "R").slice(0, 10).map((s) => ({ id: s.id, rarity: s.rarity })),
    ...catalog.filter((s) => s.rarity === "SR").slice(0, 10).map((s) => ({ id: s.id, rarity: s.rarity })),
  ];
  check("保底判斷可用", ctx.isPityAvailable(cands, 4) === true);
  check("保底未滿不可用", ctx.isPityAvailable(cands, 3) === false);
  const pityResult = ctx.drawCard(cands, 4, () => 0.999);
  check("保底強制出 SSR/UR", pityResult.card && (pityResult.card.rarity === "SSR" || pityResult.card.rarity === "UR"), JSON.stringify(pityResult.card));
  check("保底出高稀有後歸零", pityResult.pityCount === 0);

  // shop-011 現在晚餐可抽（之前永遠抽不到）
  const s011 = catalog.find((s) => s.id === "shop-011");
  const elig = ctx.checkEligibility(s011, "dinner", new Date("2026-12-13T18:30:00+08:00"));
  check("shop-011 週日晚餐可抽", elig.eligible === true, JSON.stringify(elig));

  // 存檔驗證
  const rawMain = storage._data.get("hsinchu-food-guide:v2");
  check("抽卡後主存檔已寫入", typeof rawMain === "string" && rawMain.includes('"schemaVersion":2'));
  const valid = ctx.validateSave(rawMain, shopIds);
  check("現有存檔驗證通過且無丟棄", valid && valid.dropped.length === 0, JSON.stringify(valid && valid.dropped));
  check("validateSave 拒收非 JSON", ctx.validateSave("not json", shopIds) === null);
  check("validateSave 拒收舊版 schema", ctx.validateSave(JSON.stringify({ ...JSON.parse(rawMain), schemaVersion: 1 }), shopIds) === null);
  const future = JSON.parse(rawMain);
  future.draws = [{ mealDate: "2999-01-01", meal: "breakfast", slot: 1, shopId: future.draws[0]?.shopId || "shop-001", rarityAtDraw: "R", cityFilter: "", arrival: "08:30" }];
  const futRes = ctx.validateSave(JSON.stringify(future), shopIds);
  check("未來日期抽卡紀錄被丟棄", futRes && futRes.dropped.includes("抽卡紀錄") && futRes.save.draws.length === 0);

  // P0-1：跨分頁寫入後，本頁寫入被拒絕（conflict），不覆蓋他頁進度
  const other = JSON.parse(rawMain);
  other.favorites = ["shop-002"];
  other.revision = 99;
  storage._data.set("hsinchu-food-guide:v2", JSON.stringify(other));
  const conflictRes = ctx.persistSave({ ...ctx.defaultSave(), favorites: ["shop-001"] });
  check("跨分頁寫入後本頁寫入被拒絕（conflict）", conflictRes.ok === false && conflictRes.reason === "conflict", JSON.stringify(conflictRes));
  check("衝突寫入未覆蓋他頁進度", JSON.parse(storage._data.get("hsinchu-food-guide:v2")).favorites.includes("shop-002"));
  // revision 以主檔為基準遞增，不倒退
  ctx.loadSave();
  const revRes = ctx.persistSave({ ...JSON.parse(storage._data.get("hsinchu-food-guide:v2")), revision: 2, favorites: ["shop-003"] });
  check("revision 以主檔為基準遞增不倒退", revRes.ok === true && JSON.parse(storage._data.get("hsinchu-food-guide:v2")).revision === 100,
    `rev=${JSON.parse(storage._data.get("hsinchu-food-guide:v2")).revision}`);

  // 備份還原（A01）：主檔損壞 → 讀備份
  const backupRaw = storage._data.get("hsinchu-food-guide:v2:backup");
  check("雙備份存在", typeof backupRaw === "string" && backupRaw.length > 0);
  storage._data.set("hsinchu-food-guide:v2", "💥損壞💥");
  const restored = ctx.loadSave();
  check("主檔損壞時從備份還原", restored === true);
  check("還原後主檔被修復", (() => { try { JSON.parse(storage._data.get("hsinchu-food-guide:v2")); return true; } catch { return false; } })());
  check("還原訊息顯示", el("save-msg").textContent.includes("備份還原"), el("save-msg").textContent);

  // 雙損壞 → 預設值
  storage._data.set("hsinchu-food-guide:v2", "💥");
  storage._data.set("hsinchu-food-guide:v2:backup", "💥");
  const restored2 = ctx.loadSave();
  check("雙損壞時回預設值", restored2 === false);
  ctx.renderSaveInfo();
  check("預設存檔收藏 0 間", el("save-info").innerHTML.includes("收藏 0 間"), el("save-info").innerHTML.slice(0, 200));

  // 分頁 ARIA 切換
  tabs[1].click();
  await sleep(20);
  check("分頁切換 aria-selected", tabs[1].getAttribute("aria-selected") === "true" && tabs[0].getAttribute("aria-selected") === "false");
  check("分頁切換 panel active", el("tab-draw").classList.contains("active") && !el("tab-guide").classList.contains("active"));
}

// ---------- localStorage 被封鎖 → 記憶體降級（A02） ----------
{
  const mode = () => ({ blocked: true });
  const { el } = buildContext(mode);
  const ok = await waitFor(() => el("stats").textContent.includes("155 間店"));
  check("儲存被封鎖時仍可載入目錄", ok, el("stats").textContent);
  check("儲存被封鎖時顯示警告", el("global-error").textContent.includes("封鎖"), el("global-error").textContent);
  el("draw-btn").click();
  await sleep(50);
  const hist = (el("draw-history").innerHTML.match(/<li>/g) || []).length;
  check("儲存被封鎖時抽卡照常（記憶體暫存）", hist === 1, el("draw-history").innerHTML.slice(0, 200));
}

// ---------- 寫入失敗不顯示成功（A03） ----------
{
  const modeState = { blocked: false, failWrite: false };
  const mode = () => modeState;
  const { ctx, el, docListeners } = buildContext(mode);
  const ok = await waitFor(() => el("stats").textContent.includes("155 間店"));
  check("A03 測試站載入", ok);
  modeState.failWrite = true;
  const favBtn = new El("button");
  favBtn.dataset.fav = "shop-001";
  favBtn.textContent = "☆ 收藏";
  for (const fn of docListeners.click || []) {
    fn({ target: { closest: (sel) => (sel === "[data-fav]" ? favBtn : null) }, preventDefault() {} });
  }
  // 寫入走 Web Locks 非同步：等 persist 完成再斷言（補 locks 後的時序修正）。
  await sleep(50);
  check("寫入失敗時顯示未存下來", el("global-error").textContent.includes("進度沒存下來"), el("global-error").textContent);
  check("寫入失敗時按鈕不變已收藏", favBtn.textContent === "☆ 收藏", favBtn.textContent);
}

// ---------- Codex 再審查修復的回歸測試 ----------
// 1. 目錄載入前按匯出，不可覆蓋原進度
{
  const mode = () => ({});
  const { el, storage } = buildContext(mode);
  el("export-btn").click(); // init 還在等 fetch，saveLoaded 仍為 false
  check("載入前匯出被擋下", el("save-msg").textContent.includes("還沒載入完成"), el("save-msg").textContent);
  check("載入前匯出未寫入存檔", !storage._data.has("hsinchu-food-guide:v2"));
  const ok = await waitFor(() => el("stats").textContent.includes("155 間店"));
  check("擋下後仍可正常載入", ok);
}

{
  const mode = () => ({});
  const { ctx, el, storage } = buildContext(mode);
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  el("draw-btn").click(); await sleep(50);
  check("前置：抽卡已寫入主檔", storage._data.has("hsinchu-food-guide:v2"));
  // 模擬另一分頁清掉進度
  storage._data.delete("hsinchu-food-guide:v2");
  storage._data.delete("hsinchu-food-guide:v2:backup");
  const loaded = ctx.loadSave();
  check("讀不到存檔時回傳 false", loaded === false);
  const next = { ...ctx.defaultSave(), favorites: ["shop-001"] };
  const r = ctx.persistSave(next);
  check("清除後寫入成功", r.ok === true);
  check("清除後寫入不復活舊備份", !storage._data.has("hsinchu-food-guide:v2:backup"));

  // 3. 目錄回退時未知 ID 紀錄要保留
  const keep = { ...ctx.defaultSave(), favorites: ["shop-001", "shop-999"], collections: { "shop-999": { firstDrawnOn: "2026-12-13", rarityAtDraw: "SR" } } };
  storage._data.set("hsinchu-food-guide:v2", JSON.stringify(keep));
  storage._data.delete("hsinchu-food-guide:v2:backup");
  ctx.loadSave();
  const r2 = ctx.persistSave({ ...ctx.defaultSave(), favorites: ["shop-001", "shop-999"], collections: { "shop-999": { firstDrawnOn: "2026-12-13", rarityAtDraw: "SR" } } });
  check("未知 ID 寫入成功", r2.ok === true);
  check("未知 ID 紀錄未被丟棄", storage._data.get("hsinchu-food-guide:v2").includes("shop-999"));

  // 4. 槽位取最小未用者：只剩第 2 格時下一抽補第 1 格，不會無限抽
  const today = "2026-12-13";
  const slotSave = { ...ctx.defaultSave(), draws: [{ mealDate: today, meal: "breakfast", slot: 2, shopId: "shop-001", rarityAtDraw: "R", cityFilter: "", arrival: "08:30" }] };
  storage._data.set("hsinchu-food-guide:v2", JSON.stringify(slotSave));
  storage._data.delete("hsinchu-food-guide:v2:backup");
  ctx.loadSave();
  el("draw-btn").click(); await sleep(50);
  const hist = el("draw-history").innerHTML;
  check("只剩第 2 格時補第 1 格", hist.includes("第 1 抽") && hist.includes("第 2 抽"), hist.slice(0, 300));
  el("draw-btn").click(); await sleep(50);
  const histCount = (el("draw-history").innerHTML.match(/<li>/g) || []).length;
  check("補滿兩格後不再能抽", histCount === 2, `li=${histCount}`);

  // 5. 地區／抵達時間改變時保底提示即時重算
  const pitySave = { ...ctx.defaultSave(), pity: { breakfast: 4, lunch: 0, dinner: 0 } };
  storage._data.set("hsinchu-food-guide:v2", JSON.stringify(pitySave));
  storage._data.delete("hsinchu-food-guide:v2:backup");
  ctx.loadSave();
  ctx.refreshDrawUI();
  const allHigh = ctx.drawCandidates("breakfast", "08:30", "").candidates.filter((c) => c.rarity === "SSR" || c.rarity === "UR").length;
  const zbHigh = ctx.drawCandidates("breakfast", "08:30", "竹北").candidates.filter((c) => c.rarity === "SSR" || c.rarity === "UR").length;
  const statusAll = el("draw-status").textContent;
  el("draw-city").value = "竹北";
  el("draw-city").dispatch("change");
  await sleep(20);
  const statusZb = el("draw-status").textContent;
  const expectAll = allHigh >= 3 ? "下一抽必出" : "保底會保留";
  const expectZb = zbHigh >= 3 ? "下一抽必出" : "保底會保留";
  check("保底提示依地區重算（全部）", statusAll.includes(expectAll), `allHigh=${allHigh} status=${statusAll}`);
  check("保底提示依地區重算（竹北）", statusZb.includes(expectZb), `zbHigh=${zbHigh} status=${statusZb}`);

  // 6. 備份寫入失敗要明示，不可回報成功
  const mode2 = { blocked: false, failWrite: false, failBackup: false };
  const b2 = buildContext(() => mode2);
  await waitFor(() => b2.el("stats").textContent.includes("155 間店"));
  mode2.failBackup = true;
  b2.el("draw-btn").click(); await sleep(50);
  b2.el("draw-btn").click(); await sleep(50); // 第二次寫入才輪轉備份
  check("備份寫入失敗有警告", b2.el("global-error").textContent.includes("備份寫入失敗"), b2.el("global-error").textContent);
}

// ---------- 記憶體降級時成功寫入不可清掉警告 ----------
{
  const mode = () => ({ blocked: true });
  const { el } = buildContext(mode);
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  check("降級警告初始顯示", el("global-error").textContent.includes("無法使用"), el("global-error").textContent);
  el("draw-btn").click(); await sleep(50);
  check("降級模式抽卡成功後警告仍在", el("global-error").textContent.includes("無法使用"), el("global-error").textContent);
}

// ---------- Codex 第二次複審修復的回歸測試 ----------
// 1. 目錄載入失敗時，跨分頁清除後匯出不可復活舊進度
{
  const mode = () => ({ failCatalog: true });
  const { ctx, el, storage, dispatchWindow } = buildContext(mode);
  const seed = { ...ctx.defaultSave(), favorites: ["shop-001"] };
  storage._data.set("hsinchu-food-guide:v2", JSON.stringify(seed));
  const ok = await waitFor(() => el("stats").textContent.includes("目錄載不進來"));
  check("目錄失敗時顯示錯誤", ok, el("stats").textContent);
  storage._data.delete("hsinchu-food-guide:v2");
  storage._data.delete("hsinchu-food-guide:v2:backup");
  dispatchWindow("storage", { key: "hsinchu-food-guide:v2" });
  el("export-btn").click(); await sleep(100);
  const written = JSON.parse(storage._data.get("hsinchu-food-guide:v2"));
  check("跨分頁清除後匯出不復活舊進度", written.favorites.length === 0, JSON.stringify(written.favorites));
}

// 2. 降級模式清除不可謊報成功
{
  const mode = () => ({ blocked: true });
  const { el } = buildContext(mode);
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  el("reset-btn").click();
  check("降級模式清除被拒絕", el("save-msg").textContent.includes("無法使用"), el("save-msg").textContent);
  check("降級模式清除不謊報成功", !el("save-msg").textContent.includes("已清除全部進度"));
  check("降級模式清除後警告仍在", el("global-error").textContent.includes("無法使用"), el("global-error").textContent);
}

// 3. 含未知 ID 的存檔可匯入（與匯出／載入一致）
{
  const mode = () => ({});
  const { ctx, el, storage } = buildContext(mode);
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  const imp = { ...ctx.defaultSave(), favorites: ["shop-001", "shop-999"], draws: [{ mealDate: "2026-12-13", meal: "breakfast", slot: 1, shopId: "shop-999", rarityAtDraw: "SR", cityFilter: "", arrival: "08:30" }] };
  const fileEl = el("import-file");
  fileEl.files = [{ size: 200, data: JSON.stringify(imp) }];
  fileEl.dispatch("change", { target: fileEl });
  await sleep(50);
  check("含未知 ID 的存檔可匯入", el("save-msg").textContent.includes("匯入成功"), el("save-msg").textContent);
  check("匯入後未知 ID 保留", storage._data.get("hsinchu-food-guide:v2").includes("shop-999"));
}

// 4. 匯出時備份寫入失敗要明示
{
  const modeState = { blocked: false, failWrite: false, failBackup: false };
  const mode = () => modeState;
  const { el } = buildContext(mode);
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  el("draw-btn").click(); await sleep(50);
  modeState.failBackup = true;
  el("export-btn").click(); await sleep(100);
  check("匯出時備份失敗有明示", el("save-msg").textContent.includes("備份寫入失敗"), el("save-msg").textContent);
}

// ---------- Codex 第三次複審修復的回歸測試 ----------
// 1. 主檔在別處被刪後，本頁寫入不可把舊進度寫回去復活
{
  const mode = () => ({});
  const { el, storage } = buildContext(mode);
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  el("draw-btn").click(); await sleep(50);
  check("前置：抽卡已寫入", storage._data.has("hsinchu-food-guide:v2"));
  storage._data.delete("hsinchu-food-guide:v2");
  storage._data.delete("hsinchu-food-guide:v2:backup");
  el("draw-btn").click(); await sleep(50);
  check("外部清除後寫入被拒絕", el("draw-result").innerHTML.includes("沒存下來"), el("draw-result").innerHTML.slice(0, 120));
  check("外部清除後主檔未被復活", !storage._data.has("hsinchu-food-guide:v2"));
}

// 2. 匯出用緊湊 JSON、匯入上限 5 MiB
{
  const mode = () => ({});
  const built = buildContext(mode);
  const { ctx, el } = built;
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  el("draw-btn").click(); await sleep(50);
  el("export-btn").click(); await sleep(100);
  check("匯出為緊湊 JSON（無換行）", !built.lastBlobText.includes("\n"), built.lastBlobText.slice(0, 80));
  check("匯出的 JSON 可解析", (() => { try { JSON.parse(built.lastBlobText); return true; } catch { return false; } })());
  const big = { ...ctx.defaultSave(), favorites: ["shop-001"] };
  const fileEl = el("import-file");
  fileEl.files = [{ size: 2 * 1024 * 1024, data: JSON.stringify(big) }];
  fileEl.dispatch("change", { target: fileEl });
  await sleep(50);
  check("2 MiB 存檔可匯入（上限已放寬至 5 MiB）", el("save-msg").textContent.includes("匯入成功"), el("save-msg").textContent);
}

// 3. 匯出成功要清掉舊的備份失敗橫幅
{
  const modeState = { blocked: false, failWrite: false, failBackup: false };
  const mode = () => modeState;
  const { el } = buildContext(mode);
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  modeState.failBackup = true;
  el("draw-btn").click(); await sleep(50);
  el("draw-btn").click(); await sleep(50);
  check("前置：備份失敗橫幅已顯示", el("global-error").textContent.includes("備份寫入失敗"), el("global-error").textContent);
  modeState.failBackup = false;
  el("export-btn").click(); await sleep(100);
  check("匯出成功後舊橫幅已清除", el("global-error").textContent === "", el("global-error").textContent);
}

// ---------- Codex 第四次複審修復的回歸測試 ----------
// 1. 清除全部網站資料（storage 事件 key=null）也要同步
{
  const mode = () => ({ failCatalog: true });
  const { ctx, el, storage, dispatchWindow } = buildContext(mode);
  const seed = { ...ctx.defaultSave(), favorites: ["shop-001"] };
  storage._data.set("hsinchu-food-guide:v2", JSON.stringify(seed));
  const ok = await waitFor(() => el("stats").textContent.includes("目錄載不進來"));
  check("前置：目錄失敗", ok);
  storage._data.delete("hsinchu-food-guide:v2");
  storage._data.delete("hsinchu-food-guide:v2:backup");
  dispatchWindow("storage", { key: null });
  el("export-btn").click(); await sleep(100);
  const written = JSON.parse(storage._data.get("hsinchu-food-guide:v2"));
  check("key=null 事件同步後匯出不復活舊進度", written.favorites.length === 0, JSON.stringify(written.favorites));
}

// 2. 寫入被拒後，過期標記要保留，之後匯出也不可寫回舊進度
{
  const mode = () => ({});
  const { el, storage } = buildContext(mode);
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  el("draw-btn").click(); await sleep(50);
  storage._data.delete("hsinchu-food-guide:v2");
  storage._data.delete("hsinchu-food-guide:v2:backup");
  el("draw-btn").click(); await sleep(50);
  check("寫入被拒後仍顯示未存下來", el("draw-result").innerHTML.includes("沒存下來"));
  el("export-btn").click(); await sleep(100);
  check("寫入被拒後匯出也不復活舊進度", !storage._data.has("hsinchu-food-guide:v2"));
}

// 3. 目錄失敗警告不可被匯出成功清掉
{
  const mode = () => ({ failCatalog: true });
  const { ctx, el, storage } = buildContext(mode);
  const seed = { ...ctx.defaultSave(), favorites: ["shop-001"] };
  storage._data.set("hsinchu-food-guide:v2", JSON.stringify(seed));
  const ok = await waitFor(() => el("stats").textContent.includes("目錄載不進來"));
  check("前置：目錄失敗警告顯示", ok && el("global-error").textContent.includes("目錄載入失敗"), el("global-error").textContent);
  el("export-btn").click(); await sleep(100);
  check("匯出成功", el("save-msg").textContent.includes("已匯出存檔"), el("save-msg").textContent);
  check("匯出成功後目錄失敗警告仍在", el("global-error").textContent.includes("目錄載入失敗"), el("global-error").textContent);
}

// ---------- 第二輪第一批：P0-3 查核過期，候選池為空時停用抽卡 ----------
// 全部 checked_date 都過期（模擬 2027-01-12 之後）：按鈕停用、顯示具體原因。
{
  const mode = () => ({ expiredCatalog: true });
  const { el } = buildContext(mode);
  const ok = await waitFor(() => el("stats").textContent.includes("155 間店"));
  check("查核全過期時仍可載入目錄", ok, el("stats").textContent);
  check("候選池為空時抽卡按鈕停用", el("draw-btn").disabled === true, `disabled=${el("draw-btn").disabled}`);
  check("候選池為空時顯示過期原因", el("draw-status").textContent.includes("查核已過期"), el("draw-status").textContent);
  check("候選池為空時有原因＋下一步提示", el("draw-note").innerHTML.includes("查核已過期") && el("draw-note").innerHTML.includes("去圖鑑逛逛"), el("draw-note").innerHTML.slice(0, 200));
}

// ---------- 第二輪第二批：有趣空狀態、清除篩選、保底揭曉提示 ----------
{
  const mode = () => ({});
  const { ctx, el, storage, docListeners } = buildContext(mode);
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  // 收藏頁空狀態（還沒抽到卡／還沒收藏）
  ctx.renderCollection();
  check("收藏頁空狀態：還沒抽到卡", el("collection-cards").innerHTML.includes("圖鑑還是空的") && el("collection-cards").innerHTML.includes("去抽第一張"), el("collection-cards").innerHTML.slice(0, 200));
  check("收藏頁空狀態：還沒收藏", el("fav-cards").innerHTML.includes("還沒有收藏") && el("fav-cards").innerHTML.includes("去圖鑑逛逛"), el("fav-cards").innerHTML.slice(0, 200));
  // 搜尋無結果＋清除篩選按鈕
  el("q").value = "不存在的店名zzz";
  el("q").dispatch("input");
  await sleep(250); // 搜尋 debounce 200ms
  check("搜尋無結果有清除篩選按鈕", el("cards").innerHTML.includes("清除全部篩選"), el("cards").innerHTML.slice(0, 200));
  const clearBtn = { dataset: { action: "clear-filters" } };
  for (const fn of docListeners.click || []) {
    fn({ target: { closest: (sel) => (sel === "[data-action]" ? clearBtn : null) }, preventDefault() {} });
  }
  await sleep(50);
  check("清除篩選後回到 155 間", el("count").textContent.includes("共 155 間"), el("count").textContent);
  check("清除篩選後搜尋框已清空", el("q").value === "", `q=${el("q").value}`);
  // 保底揭曉提示（與實際候選池共用同一判斷）
  const high = ctx.drawCandidates("breakfast", "08:30", "").candidates.filter((c) => c.rarity === "SSR" || c.rarity === "UR").length;
  check("保底測試前置：早餐高稀有候選 ≥3", high >= 3, `high=${high}`);
  const pitySave = { ...ctx.defaultSave(), pity: { breakfast: 4, lunch: 0, dinner: 0 } };
  storage._data.set("hsinchu-food-guide:v2", JSON.stringify(pitySave));
  storage._data.delete("hsinchu-food-guide:v2:backup");
  ctx.loadSave();
  el("draw-btn").click();
  await sleep(50);
  check("保底觸發時揭曉前有提示", el("draw-result").innerHTML.includes("保底發動"), el("draw-result").innerHTML.slice(0, 300));
  check("保底抽到 SSR/UR", /SSR|UR/.test(el("draw-announcement").textContent), el("draw-announcement").textContent);
}

console.log(`\n結果：${pass} 通過，${fail} 失敗`);
process.exit(fail ? 1 : 0);
