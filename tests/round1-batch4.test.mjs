// Round-1 regression test for food-guide-static/app.js (DOM stub, no browser).
// Run: npm test  （或 node --test tests/*.test.mjs）
// 第二輪第一批更新：155 間（C08 shop-088 SSR 67 分（對齊現目錄 v20261213b））、
// 目錄檔改由 manifest.catalog 讀取、標記層數量＝篩選後卡片數量、
// P0-1 跨分頁衝突、P0-3 查核過期停用抽卡。
// 第二輪第三批更新：位置排序＋「現在有開」篩選、deep link 分享、深色模式手動切換、
// 跨午夜 closed 修復、24:00 前後端共用時間解析。
// 第四批（H01–H03＋M01／M02／M03／M09）更新：shop-088 合併補完（推噓合併、
// PTT 2015 排除、作者 5 位／平台 3 個、67.0 分 SSR）、雙分頁共用儲存＋共用
// Web Locks 模擬、收藏／匯出／匯入改非同步（測試須 await）、M03 id alias、M09 型別驗證。
// 2026-12-13 第五批移植進 repo tests/（node:test＋DOM stub）。
import vm from "node:vm";
import fs from "node:fs";
import { parseTime as schemaParseTime, validateShopEntry, validateCatalog as schemaValidateCatalog, scoreRarity as schemaScoreRarity } from "../scripts/catalog-schema.mjs";

import path from "node:path";
import { fileURLToPath } from "node:url";
// repo 根目錄（由本檔位置推導；CI 與本機皆可用，不再寫死絕對路徑）。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appJs = fs.readFileSync(`${ROOT}/app.js`, "utf8");
const manifest = JSON.parse(fs.readFileSync(`${ROOT}/data/manifest.json`, "utf8"));
const catalog = JSON.parse(fs.readFileSync(`${ROOT}/${manifest.catalog}`, "utf8"));
const oldCatalog = JSON.parse(fs.readFileSync(`${ROOT}/data/catalog.v20261213.json`, "utf8")); // 上一版 156 間（含 shop-142），供備援目錄回歸測試用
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
    // failReadAfterWrite：主檔寫入後接下來 N 次讀取拋錯（M-R06 讀回失敗注入）；
    // failBackupDelete：刪除備份拋錯（M-R07 注入）。
    getItem(k) { if (mode().blocked) throw new Error("denied"); if (mode().failReadCount > 0) { mode().failReadCount--; throw new Error("denied"); } return data.has(k) ? data.get(k) : null; },
    setItem(k, v) { if (mode().blocked || mode().failWrite) throw new Error("denied"); if (mode().failBackup && k === "hsinchu-food-guide:v2:backup") throw new Error("denied"); data.set(k, String(v)); if (mode().failReadAfterWrite && k === "hsinchu-food-guide:v2") mode().failReadCount = mode().failReadAfterWrite; },
    removeItem(k) { if (mode().blocked || mode().failWrite) throw new Error("denied"); if (mode().failBackupDelete && k === "hsinchu-food-guide:v2:backup") throw new Error("denied"); data.delete(k); },
  };
  return st;
}

/* ---------- 雙分頁模擬：共用 Web Locks（跨 context 的 FIFO 互斥鎖） ----------
 * 兩個 vm context 各有自己的 navigator，但共用這把鎖，才能重現真實瀏覽器裡
 * 兩個分頁搶同一把 hsinchu-food-guide:save 鎖的情況。支援 options.signal
 *（AbortSignal.timeout 的等候逾時）與 callback 回傳 Promise 時持續佔鎖。 */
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

/* ---------- 假時間（§5-9 跨日測試用）：Date.now／new Date() 由測試控制 ---------- */
function makeFakeDate(initialMs) {
  let nowMs = initialMs;
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [nowMs])); }
    static now() { return nowMs; }
  }
  FakeDate._setNow = (ms) => { nowMs = ms; };
  return FakeDate;
}

function buildContext(mode, opts = {}) {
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
  const storage = opts.sharedStorage || makeStorage(mode);
  const sandbox = {
    console, setTimeout, clearTimeout, Intl, TextEncoder, JSON, Math, Date,
    URL: globalThis.URL, URLSearchParams: globalThis.URLSearchParams, Blob: globalThis.Blob, AbortController: globalThis.AbortController,
    AbortSignal: opts.abortSignal || globalThis.AbortSignal,
    crypto: globalThis.crypto, CSS: { escape: (s) => String(s).replace(/["\\]/g, "\\$&") },
    confirm: () => true,
    location: { reload() {}, search: (opts.search || ""), origin: "", pathname: "" },
    localStorage: storage,
    L,
    Blob: RecordingBlob,
    fetch: async (url) => {
      if (opts.catalogOverride && url !== "data/manifest.json") {
        return { ok: true, json: async () => JSON.parse(JSON.stringify(opts.catalogOverride)) };
      }
      if (mode().failCatalog) return { ok: false, status: 500, json: async () => { throw new Error("500"); } };
      if (mode().failMainCatalog && url === manifest.catalog) return { ok: false, status: 500, json: async () => { throw new Error("500"); } };
      let data = { "data/manifest.json": manifest, [manifest.catalog]: catalog, "data/catalog.v20261213.json": mode().oldFallbackCatalog ? oldCatalog : catalog }[url];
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
  // 預設提供 Web Locks（現代瀏覽器皆有）；opts.noLocks 模擬不支援的舊環境，
  // opts.sharedLocks 供雙分頁測試共用同一把鎖。H-R02 修復後，無鎖環境的寫入
  // 一律明確拒絕，不再走同步 fallback——既有測試預設跑在有鎖模式。
  const locks = opts.noLocks ? null : (opts.sharedLocks || makeSharedLocks());
  if (locks) sandbox.navigator = { locks };
  if (opts.fakeDate) sandbox.Date = opts.fakeDate;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(appJs, ctx, { filename: "app.js" });
  return { ctx, el, tabs, panels, mealBtns, storage, docListeners, dispatchWindow: sandbox.dispatchWindow, locks, get markerCount() { return markerCount; }, markers, get lastBlobText() { return lastBlobText; }, sandbox };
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

  // C08 合併（第四批補完 M01／M02：推噓合併、PTT 2015 排除、作者 5 位／平台 3 個、67.0 分）
  const s088 = catalog.find((s) => s.id === "shop-088");
  check("C08：shop-142 已刪除", !catalog.some((s) => s.id === "shop-142"));
  check("C08：shop-088 合併後為 SSR 67.0 分", s088 && s088.rarity === "SSR" && s088.score === 67, JSON.stringify(s088 && { rarity: s088.rarity, score: s088.score }));
  check("C08：shop-088 評分 3.5／1151 則、素食潤餅", s088 && s088.rating === 3.5 && s088.rating_count === 1151 && s088.must_order.includes("素食潤餅"), JSON.stringify(s088 && { rating: s088.rating, rating_count: s088.rating_count, must_order: s088.must_order }));
  check("C08：shop-088 證據作者 5 位、平台 3 個（PTT 2015 已排除）", s088 && s088.evidence_authors === 5 && s088.evidence_platforms === 3, JSON.stringify(s088 && { evidence_authors: s088.evidence_authors, evidence_platforms: s088.evidence_platforms }));
  check("M02：shop-088 platforms_detail 無 ptt、fb 2 位、blog 2 位（M-R09：FB 賴本原 2026-11-21＋Heui-ping Li 2026-11-14 兩位皆已查證，ig 2 含 bravejim 跨平台重複計 1 位作者）", s088 && s088.platforms_detail.ptt === undefined && s088.platforms_detail.blog === 2 && s088.platforms_detail.fb === 2 && s088.platforms_detail.ig === 2, JSON.stringify(s088 && s088.platforms_detail));
  check("M02：shop-088 公式重算與目錄一致（67.0／SSR）", (() => {
    const r = schemaScoreRarity({ evidenceAuthors: s088.evidence_authors, evidencePlatforms: s088.evidence_platforms, rating: s088.rating, ratingCount: s088.rating_count, pttPush: s088.ptt_push, pttBoo: s088.ptt_boo, michelin: s088.michelin });
    return Math.round(r.total * 10) / 10 === 67 && r.rarity === "SSR";
  })(), JSON.stringify(s088 && { score: s088.score, rarity: s088.rarity }));
  check("M01：shop-088 推點補齊 142 的素食選項與排隊快", s088 && s088.push_points.some((p) => p.includes("素食選項")) && s088.push_points.some((p) => p.includes("排隊人潮不斷但店家手腳快")) && s088.push_points.some((p) => p.includes("菜量爆多")), JSON.stringify(s088 && s088.push_points));
  check("M01：shop-088 噓點補齊 142 的豆芽菜偏多與菜汁泡軟", s088 && s088.boo_points.some((p) => p.includes("豆芽菜為主、沒什麼肉")) && s088.boo_points.some((p) => p.includes("菜汁會泡軟餅皮")), JSON.stringify(s088 && s088.boo_points));
  check("M01：shop-088 保留 088 原推點（百年老店／紅醬）", s088 && s088.push_points.includes("百年老店傳承5代") && s088.push_points.includes("獨家粉色甜辣醬（紅醬）"), JSON.stringify(s088 && s088.push_points));
  check("M02：shop-088 notes 載明 PTT 2015 排除與證據日期", s088 && s088.notes.includes("2015") && s088.notes.includes("2026-09-10") && s088.notes.includes("2026-12-08") && s088.notes.includes("單一口味"), s088 ? s088.notes.slice(0, 120) : "no shop-088");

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
  // 第四批：收藏改走非同步鎖交易，須等 microtask／交易完成才斷言（H03：測試配合產品行為）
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
  el("export-btn").click();
  await sleep(50); // 第六批：匯出改三步（快照→下載→標記日期），寫入在下載後才發生，等它完成再斷言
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
  el("export-btn").click();
  await sleep(50); // 第四批：匯出日期更新改走非同步鎖交易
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
  el("export-btn").click();
  await sleep(50); // 第五批：匯出快照改在鎖內取，下載在鎖成功後才發生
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
  el("export-btn").click();
  await sleep(50); // 第四批：匯出日期更新改走非同步鎖交易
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
  el("export-btn").click();
  await sleep(50); // 第六批：匯出改三步（快照→下載→標記日期），寫入在下載後才發生，等它完成再斷言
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
  el("export-btn").click();
  await sleep(50); // 第五批：匯出日期更新為非同步鎖交易，等它完成再斷言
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
  el("export-btn").click();
  await sleep(50); // 第四批：匯出日期更新改走非同步鎖交易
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

// ---------- 第二輪第三批：共用時間解析（24:00） ----------
{
  const { ctx } = buildContext(() => ({}));
  // parseTime 是純函式，不需等 init 完成即可測
  const cases = [
    ["00:00", false, 0], ["08:30", false, 510], ["23:59", false, 1439],
    ["24:00", false, NaN], ["24:00", true, 1440], ["24:30", true, NaN],
    ["00:00", true, 0], ["7:30", false, NaN], ["12:60", false, NaN], ["", false, NaN],
    [null, false, NaN], ["23:59", true, 1439],
  ];
  const eq = (x, y) => (Number.isNaN(x) && Number.isNaN(y)) || x === y;
  let allOk = true;
  for (const [input, allow24, expected] of cases) {
    const a = ctx.parseTime(input, { allow24 });
    const b = schemaParseTime(input, { allow24 });
    if (!eq(a, expected) || !eq(b, expected)) { allOk = false; console.log(`  parseTime 不一致：${input} allow24=${allow24} app=${a} schema=${b} 預期=${expected}`); }
  }
  check("parseTime 前後端共用邏輯一致（含 24:00 只當結束時間）", allOk);
  const base = JSON.parse(JSON.stringify(catalog[0]));
  const v1 = { ...base, hours: { ...base.hours, "1": [{ opens: "11:00", closes: "24:00" }] } };
  check("驗證接受 closes 24:00", validateShopEntry(v1).length === 0, JSON.stringify(validateShopEntry(v1)));
  const v2 = { ...base, hours: { ...base.hours, "1": [{ opens: "24:00", closes: "01:00" }] } };
  check("驗證拒絕 opens 24:00", validateShopEntry(v2).some((e) => e.includes("時間格式錯誤")), JSON.stringify(validateShopEntry(v2)));
  const v3 = { ...base, hours: { ...base.hours, "1": [{ opens: "00:00", closes: "00:00" }] } };
  check("驗證拒絕開關時間相同（00:00–00:00）", validateShopEntry(v3).some((e) => e.includes("開關時間相同")), JSON.stringify(validateShopEntry(v3)));
}

// ---------- 第二輪第三批：跨午夜 closed 修復＋getOpenStatus ----------
{
  const { ctx, el } = buildContext(() => ({}));
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  const s113 = catalog.find((s) => s.id === "shop-113");
  // 2026-12-13 是週日；shop-113 週六 16:00–00:30、週日 closed
  check("shop-113 週日 00:15 仍算營業中（週六跨午夜延續）", ctx.getOpenStatus(s113, new Date("2026-12-13T00:15:00+08:00")).status === "open");
  const st0015 = ctx.getOpenStatus(s113, new Date("2026-12-13T00:15:00+08:00"));
  check("shop-113 週日 00:15 剩 15 分鐘", st0015.remainingMinutes === 15, JSON.stringify(st0015));
  check("shop-113 週日 00:45 已休息", ctx.getOpenStatus(s113, new Date("2026-12-13T00:45:00+08:00")).status === "closed");
  check("shop-113 週日中午休息（當日 closed、無延續）", ctx.getOpenStatus(s113, new Date("2026-12-13T12:00:00+08:00")).status === "closed");
  check("shop-113 週一 18:00 營業中", ctx.getOpenStatus(s113, new Date("2026-12-14T18:00:00+08:00")).status === "open");
  const expired = { ...s113, checked_date: "2026-11-01" };
  const stExp = ctx.getOpenStatus(expired, new Date("2026-12-14T18:00:00+08:00"));
  check("查核過期的店不算有開", stExp.status === "closed" && stExp.reason === "verification_expired", JSON.stringify(stExp));
  check("無營業時間回傳 unknown", ctx.getOpenStatus({ ...s113, hours: null }, new Date("2026-12-14T18:00:00+08:00")).status === "unknown");
  // 合成店：週六 22:00–08:00、週日 closed；週日 07:00 早餐應可抽（舊程式會因週日 closed 直接擋掉）
  const synth = {
    ...s113, meal_tags: ["breakfast"], checked_date: "2026-12-12",
    hours: { "0": "closed", "1": "closed", "2": "closed", "3": "closed", "4": "closed", "5": "closed", "6": [{ opens: "22:00", closes: "08:00" }] },
  };
  const elig = ctx.checkEligibility(synth, "breakfast", new Date("2026-12-13T07:00:00+08:00"));
  check("跨午夜＋當日 closed：週日 07:00 早餐可抽", elig.eligible === true, JSON.stringify(elig));
  const elig2 = ctx.checkEligibility(synth, "breakfast", new Date("2026-12-13T07:45:00+08:00"));
  check("跨午夜剩不到 30 分鐘不可抽", elig2.eligible === false && elig2.reason === "insufficient_open_time", JSON.stringify(elig2));
}

// ---------- 第二輪第三批：「現在有開」篩選 ----------
{
  const { ctx, el } = buildContext(() => ({}));
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  const now = new Date();
  const expected = catalog.filter((s) => ctx.getOpenStatus(s, now).status === "open").length;
  el("f-open").checked = true;
  el("f-open").dispatch("change");
  await sleep(50);
  check("現在有開篩選筆數與 getOpenStatus 一致", el("count").textContent.includes(`共 ${expected} 間`), `expected=${expected} got=${el("count").textContent}`);
  check("現在有開卡片都有營業中徽章", el("cards").innerHTML.includes("營業中") || expected === 0);
  el("f-open").checked = false;
  el("f-open").dispatch("change");
  await sleep(50);
  check("取消現在有開後回到 155 間", el("count").textContent.includes("共 155 間"), el("count").textContent);
}

// ---------- 第二輪第三批：位置排序 ----------
{
  const built = buildContext(() => ({}));
  const { ctx, el, sandbox } = built;
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  check("距離格式：850 公尺", ctx.formatDistance(850, false) === "約 850 公尺", ctx.formatDistance(850, false));
  check("距離格式：1.5 公里", ctx.formatDistance(1500, false) === "約 1.5 公里", ctx.formatDistance(1500, false));
  check("距離格式：約略座標標示約略", ctx.formatDistance(1500, true) === "約 1.5 公里（位置約略）", ctx.formatDistance(1500, true));
  // 模擬定位在東門市場附近
  sandbox.navigator = {
    geolocation: {
      getCurrentPosition: (ok) => ok({ coords: { latitude: 24.8047, longitude: 120.9707 } }),
    },
  };
  el("f-sort").value = "nearby";
  el("f-sort").dispatch("change");
  await sleep(50);
  const R = 6371000;
  const hav = (la1, lo1, la2, lo2) => {
    const dLa = (la2 - la1) * Math.PI / 180, dLo = (lo2 - lo1) * Math.PI / 180;
    const a = Math.sin(dLa / 2) ** 2 + Math.cos(la1 * Math.PI / 180) * Math.cos(la2 * Math.PI / 180) * Math.sin(dLo / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  };
  const sorted = [...catalog].sort((a, b) => hav(24.8047, 120.9707, a.lat, a.lng) - hav(24.8047, 120.9707, b.lat, b.lng));
  const firstH3 = el("cards").innerHTML.match(/<h3>([^<]+)/);
  check("離我最近排序：最近的店排第一", firstH3 && firstH3[1].includes(sorted[0].name), `first=${firstH3 && firstH3[1]} expect=${sorted[0].name}`);
  check("定位後卡片顯示距離", /📍 約 [\d.]+ (公里|公尺)/.test(el("cards").innerHTML), el("cards").innerHTML.slice(0, 400));
  check("定位成功狀態列顯示", el("location-status").textContent.includes("已依你的位置排序"), el("location-status").textContent);
  el("f-sort").value = "";
  el("f-sort").dispatch("change");
  await sleep(50);
  const firstH3b = el("cards").innerHTML.match(/<h3>([^<]+)/);
  check("切回預設排序後第一間是目錄第一間", firstH3b && firstH3b[1].includes(catalog[0].name), `first=${firstH3b && firstH3b[1]}`);
}

// ---------- 第二輪第三批：定位拒絕／不支援時安靜降級 ----------
{
  const built = buildContext(() => ({}));
  const { el, sandbox } = built;
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  sandbox.navigator = { geolocation: { getCurrentPosition: (ok, err) => err({ code: 1, message: "denied" }) } };
  el("f-sort").value = "nearby";
  el("f-sort").dispatch("change");
  await sleep(50);
  check("定位被拒時恢復預設排序", el("f-sort").value === "", `sort=${el("f-sort").value}`);
  check("定位被拒時列表仍是 155 間", el("count").textContent.includes("共 155 間"), el("count").textContent);
  check("定位被拒時狀態列說明、無全站橫幅", el("location-status").textContent.includes("無法取得位置") && el("global-error").textContent === "", `status=${el("location-status").textContent} banner=${el("global-error").textContent}`);
}
{
  const built = buildContext(() => ({}));
  const { el, sandbox } = built;
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  sandbox.navigator = {};
  el("f-sort").value = "nearby";
  el("f-sort").dispatch("change");
  await sleep(50);
  check("不支援定位時恢復預設排序", el("f-sort").value === "" && el("count").textContent.includes("共 155 間"), `sort=${el("f-sort").value}`);
  check("不支援定位時無全站橫幅", el("global-error").textContent === "", el("global-error").textContent);
}

// ---------- 第二輪第三批：deep link ?shop=xxx ----------
{
  const { ctx, el } = buildContext(() => ({}));
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  check("readShopParam 接受存在的 id", ctx.readShopParam("?shop=shop-073") === "shop-073");
  check("readShopParam 拒絕不存在的 id", ctx.readShopParam("?shop=shop-999") === null);
  check("readShopParam 拒絕 XSS 字串", ctx.readShopParam("?shop=<script>alert(1)</script>") === null);
  check("readShopParam 拒絕空值", ctx.readShopParam("?shop=") === null);
  check("readShopParam 拒絕多個 shop 參數", ctx.readShopParam("?shop=shop-073&shop=shop-001") === null);
  check("readShopParam 拒絕無參數", ctx.readShopParam("") === null);
  check("readShopParam 拒絕大小寫不同", ctx.readShopParam("?shop=SHOP-073") === null);
  check("readShopParam 拒絕非數字後綴", ctx.readShopParam("?shop=shop-abc") === null);
}
{
  // 開啟 ?shop=shop-073 時定位到該店卡片
  const built = buildContext(() => ({}), { search: "?shop=shop-073" });
  const { el, sandbox } = built;
  let scrolled = false, focused = false;
  const fakeCard = new El("article");
  fakeCard.scrollIntoView = () => { scrolled = true; };
  fakeCard.focus = () => { focused = true; };
  sandbox.document.querySelector = (sel) => (sel.includes("shop-073") ? fakeCard : null);
  const ok = await waitFor(() => el("stats").textContent.includes("155 間店"));
  check("deep link 載入正常", ok);
  await sleep(50);
  check("deep link 捲動＋聚焦到目標卡片", scrolled && focused, `scrolled=${scrolled} focused=${focused}`);
}
{
  // 非法 deep link 不影響載入、不報錯
  const built = buildContext(() => ({}), { search: "?shop=<script>alert(1)</script>" });
  const { el } = built;
  const ok = await waitFor(() => el("stats").textContent.includes("155 間店"));
  check("非法 deep link 不影響載入", ok, el("stats").textContent);
  check("非法 deep link 不報錯（無全站橫幅）", el("global-error").textContent === "", el("global-error").textContent);
}
{
  // 目標不在目前篩選內時，先清空篩選再定位
  const built = buildContext(() => ({}));
  const { ctx, el, sandbox } = built;
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  el("f-city").value = "竹北";
  el("f-city").dispatch("input");
  await sleep(50);
  check("前置：篩選竹北 66 間", el("count").textContent.includes("共 66 間"), el("count").textContent);
  let calls = 0;
  const fakeCard = new El("article");
  fakeCard.scrollIntoView = () => {};
  fakeCard.focus = () => {};
  sandbox.document.querySelector = () => (++calls === 1 ? null : fakeCard);
  const found = ctx.focusShopCard("shop-001"); // shop-001 是新竹市，不在竹北篩選內
  check("目標不在篩選內時先清空篩選再定位", found === true && calls === 2 && el("f-city").value === "", `found=${found} calls=${calls} city=${el("f-city").value}`);
  check("清空篩選後回到 155 間", el("count").textContent.includes("共 155 間"), el("count").textContent);
}

// ---------- 第二輪第三批：分享按鈕＋複製連結 ----------
{
  const built = buildContext(() => ({}));
  const { el, sandbox, docListeners } = built;
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  check("卡片有分享按鈕", el("cards").innerHTML.includes('data-share="shop-001"'), el("cards").innerHTML.slice(0, 500));
  sandbox.location.origin = "https://hsinchu-food-guide.pages.dev";
  sandbox.location.pathname = "/";
  let copied = null;
  sandbox.navigator = { clipboard: { writeText: async (t) => { copied = t; } } };
  const shareBtn = new El("button");
  shareBtn.dataset.share = "shop-073";
  shareBtn.textContent = "🔗 分享";
  for (const fn of docListeners.click || []) {
    fn({ target: { closest: (sel) => (sel === "[data-share]" ? shareBtn : null) }, preventDefault() {} });
  }
  await sleep(50);
  check("分享複製正確連結（origin＋?shop=）", copied === "https://hsinchu-food-guide.pages.dev/?shop=shop-073", `copied=${copied}`);
  check("複製成功有明確回饋（提示列）", el("share-toast").textContent.includes("已複製") && el("share-toast").hidden === false, el("share-toast").textContent);
  check("複製成功按鈕文字同步改為已複製", shareBtn.textContent === "✅ 已複製", shareBtn.textContent);
}
{
  // clipboard 失敗 → 顯示連結手動複製
  const built = buildContext(() => ({}));
  const { el, sandbox, docListeners } = built;
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  sandbox.location.origin = "https://hsinchu-food-guide.pages.dev";
  sandbox.location.pathname = "/";
  sandbox.navigator = { clipboard: { writeText: async () => { throw new Error("denied"); } } };
  const shareBtn = new El("button");
  shareBtn.dataset.share = "shop-001";
  shareBtn.textContent = "🔗 分享";
  for (const fn of docListeners.click || []) {
    fn({ target: { closest: (sel) => (sel === "[data-share]" ? shareBtn : null) }, preventDefault() {} });
  }
  await sleep(50);
  check("clipboard 失敗時提示列顯示完整連結", el("share-toast").textContent.includes("手動複製") && el("share-toast").textContent.includes("?shop=shop-001"), el("share-toast").textContent);
}
{
  // 無 clipboard API → 同樣降級
  const built = buildContext(() => ({}));
  const { el, sandbox, docListeners } = built;
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  sandbox.location.origin = "https://hsinchu-food-guide.pages.dev";
  sandbox.location.pathname = "/";
  sandbox.navigator = {};
  const shareBtn = new El("button");
  shareBtn.dataset.share = "shop-001";
  shareBtn.textContent = "🔗 分享";
  for (const fn of docListeners.click || []) {
    fn({ target: { closest: (sel) => (sel === "[data-share]" ? shareBtn : null) }, preventDefault() {} });
  }
  await sleep(50);
  check("無 clipboard API 時降級顯示連結", el("share-toast").textContent.includes("手動複製"), el("share-toast").textContent);
}

// ---------- 第二輪第三批：深色模式手動切換（三態） ----------
{
  const built = buildContext(() => ({}));
  const { ctx, el, sandbox, storage } = built;
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  sandbox.document.documentElement = new El("html");
  check("主題按鈕初始為跟隨系統", el("theme-btn").textContent.includes("跟隨系統"), el("theme-btn").textContent);
  check("預設（系統淺色）解析為淺色", ctx.applyTheme() === "light");
  ctx.setThemePreference("dark");
  check("手動切深色寫入獨立 key", storage._data.get("hsinchu-food-guide:theme") === "dark", storage._data.get("hsinchu-food-guide:theme"));
  check("手動切深色解析為深色", ctx.applyTheme() === "dark" && sandbox.document.documentElement.getAttribute("data-theme") === "dark", sandbox.document.documentElement.getAttribute("data-theme"));
  check("深色按鈕顯示深色", el("theme-btn").textContent.includes("深色"), el("theme-btn").textContent);
  ctx.setThemePreference("light");
  check("手動切淺色解析為淺色", ctx.applyTheme() === "light" && sandbox.document.documentElement.getAttribute("data-theme") === "light");
  // 三態循環：system → light → dark → system
  storage._data.delete("hsinchu-food-guide:theme");
  ctx.cycleThemePreference();
  check("循環：跟隨系統→淺色", storage._data.get("hsinchu-food-guide:theme") === "light", storage._data.get("hsinchu-food-guide:theme"));
  ctx.cycleThemePreference();
  check("循環：淺色→深色", storage._data.get("hsinchu-food-guide:theme") === "dark", storage._data.get("hsinchu-food-guide:theme"));
  ctx.cycleThemePreference();
  check("循環：深色→跟隨系統", storage._data.get("hsinchu-food-guide:theme") === "system", storage._data.get("hsinchu-food-guide:theme"));
  storage._data.set("hsinchu-food-guide:theme", "bogus");
  check("非法主題值回到跟隨系統", ctx.getThemePreference() === "system", ctx.getThemePreference());
  // 主題偏好不進遊戲存檔：抽一張後檢查存檔內容
  el("draw-btn").click();
  await sleep(50);
  const rawMain = storage._data.get("hsinchu-food-guide:v2");
  check("主題偏好不進遊戲存檔", typeof rawMain === "string" && !rawMain.includes("theme"), rawMain ? rawMain.slice(0, 120) : "no save");
}
{
  // 另一分頁改主題時本頁同步
  const built = buildContext(() => ({}));
  const { el, sandbox, storage, dispatchWindow } = built;
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  sandbox.document.documentElement = new El("html");
  storage._data.set("hsinchu-food-guide:theme", "dark");
  dispatchWindow("storage", { key: "hsinchu-food-guide:theme" });
  check("另一分頁改主題時本頁同步", sandbox.document.documentElement.getAttribute("data-theme") === "dark" && el("theme-btn").textContent.includes("深色"), `theme=${sandbox.document.documentElement.getAttribute("data-theme")} btn=${el("theme-btn").textContent}`);
}

// ---------- 第四批：H01–H03 雙分頁回歸測試（報告 §5 驗收案例 1–9）＋ M03／M09 ----------
/* 以假按鈕觸發某個 context 的收藏 handler（與 A03 測試同一手法） */
async function clickFav(built, id) {
  const favBtn = new El("button");
  favBtn.dataset.fav = id;
  favBtn.textContent = "☆ 收藏";
  for (const fn of built.docListeners.click || []) {
    fn({ target: { closest: (sel) => (sel === "[data-fav]" ? favBtn : null) }, preventDefault() {} });
  }
  await sleep(80);
  return favBtn;
}
const readMain = (storage) => JSON.parse(storage._data.get("hsinchu-food-guide:v2"));

// §5-1（H01）：雙分頁同時首次收藏不同店家——共用鎖
{
  const locks = makeSharedLocks();
  const sharedStorage = makeStorage(() => ({}));
  const A = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  const B = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  await waitFor(() => B.el("stats").textContent.includes("155 間店"));
  await clickFav(A, "shop-001");
  // 不派 storage 事件：模擬 B 還沒收到事件的情況（H01 原始重現條件）
  await clickFav(B, "shop-002");
  const main = readMain(sharedStorage);
  check("H01（有鎖）：雙分頁首次收藏不同店，兩筆都在", main.favorites.includes("shop-001") && main.favorites.includes("shop-002"), JSON.stringify(main.favorites));
  check("H01（有鎖）：首次寫入後 revision 遞增", main.revision >= 2, `rev=${main.revision}`);
  check("H01（有鎖）：第二分頁沒有衝突誤報", B.el("global-error").textContent === "", B.el("global-error").textContent);
}
// §5-1（H01）：雙分頁同時首次收藏——無 Web Locks 時寫入明確拒絕、不假裝成功（H-R02）
// 舊行為（同步 fallback、兩筆都在）已由 Codex 再複審推翻：無鎖時兩個分頁可能
// 各自顯示成功、最後只留一筆，靜默遺失無法用多比對幾次修掉，故改為停寫＋明示。
{
  const sharedStorage = makeStorage(() => ({}));
  const A = buildContext(() => ({}), { sharedStorage, noLocks: true });
  const B = buildContext(() => ({}), { sharedStorage, noLocks: true });
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  await waitFor(() => B.el("stats").textContent.includes("155 間店"));
  check("H-R02：無鎖環境啟動即顯示跨分頁鎖定警告", A.el("global-error").textContent.includes("不支援跨分頁鎖定"), A.el("global-error").textContent);
  await clickFav(A, "shop-001");
  await clickFav(B, "shop-002");
  check("H-R02：無鎖環境收藏被明確拒絕、不寫入", !sharedStorage._data.has("hsinchu-food-guide:v2"), `main=${sharedStorage._data.get("hsinchu-food-guide:v2")}`);
  check("H-R02：無鎖環境收藏失敗有明確提示", A.el("save-msg").textContent.includes("不支援跨分頁鎖定"), A.el("save-msg").textContent);
}
// §5-2（H02）：雙分頁初始保底 3，連續抽兩張卡，第二張必須符合最新保底
{
  const locks = makeSharedLocks();
  const sharedStorage = makeStorage(() => ({}));
  const zeroCrypto = { getRandomValues(a) { a[0] = 0; return a; } };
  const A = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  const B = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  A.sandbox.crypto = zeroCrypto;
  B.sandbox.crypto = zeroCrypto;
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  await waitFor(() => B.el("stats").textContent.includes("155 間店"));
  const seed = { ...A.ctx.defaultSave(), pity: { breakfast: 3, lunch: 0, dinner: 0 } };
  sharedStorage._data.set("hsinchu-food-guide:v2", JSON.stringify(seed));
  A.ctx.loadSave();
  B.ctx.loadSave();
  A.ctx.refreshDrawUI();
  B.ctx.refreshDrawUI();
  A.el("draw-btn").click();
  await sleep(100);
  check("H02：保底 3 時第一抽為 R（亂數固定 0）", /抽到 R，/.test(A.el("draw-announcement").textContent), A.el("draw-announcement").textContent);
  check("H02：第一抽後保底變 4", readMain(sharedStorage).pity.breakfast === 4, JSON.stringify(readMain(sharedStorage).pity));
  B.el("draw-btn").click();
  await sleep(100);
  check("H02：保底滿格時第二抽必出 SSR/UR", /抽到 (SSR|UR)，/.test(B.el("draw-announcement").textContent), B.el("draw-announcement").textContent);
  const afterB = readMain(sharedStorage);
  check("H02：兩次抽卡都有紀錄", afterB.draws.length === 2, JSON.stringify(afterB.draws.map((d) => `${d.shopId}:${d.rarityAtDraw}`)));
  check("H02：第二抽後保底歸零", afterB.pity.breakfast === 0, JSON.stringify(afterB.pity));
}
// §5-3（H02）：雙分頁選中同店時，不得出現成功訊息與紀錄數不符
// （雙店目錄覆寫：午餐 12:30 只有 shop-041 符合，shop-012 只賣早餐）
{
  const locks = makeSharedLocks();
  const sharedStorage = makeStorage(() => ({}));
  const two = [catalog.find((s) => s.id === "shop-041"), catalog.find((s) => s.id === "shop-012")];
  const A = buildContext(() => ({}), { sharedStorage, sharedLocks: locks, catalogOverride: two });
  const B = buildContext(() => ({}), { sharedStorage, sharedLocks: locks, catalogOverride: two });
  await waitFor(() => A.el("stats").textContent.includes("2 間店"));
  await waitFor(() => B.el("stats").textContent.includes("2 間店"));
  A.mealBtns[1].click();
  B.mealBtns[1].click();
  await sleep(50);
  check("H02 前置：午餐候選池只有 shop-041", A.ctx.drawCandidates("lunch", "12:30", "").candidates.map((c) => c.id).join(",") === "shop-041");
  A.el("draw-btn").click();
  await sleep(100);
  check("H02：第一分頁抽到 shop-041 成功", /抽到/.test(A.el("draw-announcement").textContent) && readMain(sharedStorage).draws.length === 1, A.el("draw-announcement").textContent);
  B.el("draw-btn").click();
  await sleep(100);
  const main = readMain(sharedStorage);
  check("H02：雙分頁同店時紀錄仍只有一筆", main.draws.length === 1, JSON.stringify(main.draws));
  check("H02：第二分頁不得顯示成功", !/抽到/.test(B.el("draw-announcement").textContent), B.el("draw-announcement").textContent);
  check("H02：第二分頁顯示無店可抽", B.el("draw-result").innerHTML.includes("沒有符合的店"), B.el("draw-result").innerHTML.slice(0, 120));
}
// §5-3 後盾：重複抽卡紀錄（同一餐同一槽位）的寫入被拒絕，不回報成功
{
  const { ctx, el, storage } = buildContext(() => ({}));
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  const dup = {
    ...ctx.defaultSave(),
    draws: [
      { mealDate: "2026-12-13", meal: "breakfast", slot: 1, shopId: "shop-041", rarityAtDraw: "R", cityFilter: "", arrival: "08:30" },
      { mealDate: "2026-12-13", meal: "breakfast", slot: 1, shopId: "shop-042", rarityAtDraw: "R", cityFilter: "", arrival: "08:30" },
    ],
  };
  const r = ctx.persistSave(dup);
  check("H02 後盾：重複槽位抽卡紀錄的寫入被拒絕（不回報成功）", r.ok === false && r.reason === "dropped", JSON.stringify(r));
  check("H02 後盾：拒絕後主檔未被寫入", !storage._data.has("hsinchu-food-guide:v2"));
}
// §5-4（H03）：抽卡與收藏同時進行，兩種更新均完整保留
{
  const locks = makeSharedLocks();
  const sharedStorage = makeStorage(() => ({}));
  const A = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  const B = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  await waitFor(() => B.el("stats").textContent.includes("155 間店"));
  A.el("draw-btn").click();
  await clickFav(B, "shop-002");
  await sleep(100);
  const main = readMain(sharedStorage);
  check("H03：抽卡與收藏同時進行，兩種更新都在", main.draws.length === 1 && main.favorites.includes("shop-002"), JSON.stringify({ draws: main.draws.length, favorites: main.favorites }));
}
// §5-5（H03）：reset 與備份輪轉交錯，不得復活舊進度
{
  const locks = makeSharedLocks();
  const sharedStorage = makeStorage(() => ({}));
  const A = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  const B = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  await waitFor(() => B.el("stats").textContent.includes("155 間店"));
  const seed = {
    ...A.ctx.defaultSave(),
    favorites: ["shop-001"],
    draws: [{ mealDate: "2026-12-13", meal: "breakfast", slot: 1, shopId: "shop-001", rarityAtDraw: "R", cityFilter: "", arrival: "08:30" }],
  };
  sharedStorage._data.set("hsinchu-food-guide:v2", JSON.stringify(seed));
  A.ctx.loadSave();
  B.ctx.loadSave();
  // 順序一：先清除、後抽卡（B 還沒收到 storage 事件）→ 抽卡被拒、主檔不復活
  A.el("reset-btn").click();
  B.el("draw-btn").click();
  await sleep(150);
  check("H03：清除後未同步分頁的抽卡被拒、主檔不復活", !sharedStorage._data.has("hsinchu-food-guide:v2") && B.el("draw-result").innerHTML.includes("沒存下來"), B.el("draw-result").innerHTML.slice(0, 120));
  // B 收到清除事件、重讀後再抽 → 全新進度，舊收藏不復活
  B.dispatchWindow("storage", { key: "hsinchu-food-guide:v2" });
  B.el("draw-btn").click();
  await sleep(100);
  const main = readMain(sharedStorage);
  check("H03：同步清除後再抽，舊收藏不復活", main && !main.favorites.includes("shop-001") && main.draws.length === 1, JSON.stringify(main));
  check("H03：同步清除後再抽，備份未復活舊進度", !sharedStorage._data.has("hsinchu-food-guide:v2:backup"));
  // 順序二：先抽卡、後清除 → 主檔與備份皆清除
  const sharedStorage2 = makeStorage(() => ({}));
  const C = buildContext(() => ({}), { sharedStorage: sharedStorage2, sharedLocks: locks });
  const D = buildContext(() => ({}), { sharedStorage: sharedStorage2, sharedLocks: locks });
  await waitFor(() => C.el("stats").textContent.includes("155 間店"));
  await waitFor(() => D.el("stats").textContent.includes("155 間店"));
  sharedStorage2._data.set("hsinchu-food-guide:v2", JSON.stringify(seed));
  C.ctx.loadSave();
  D.ctx.loadSave();
  C.el("draw-btn").click();
  D.el("reset-btn").click();
  await sleep(150);
  check("H03：先抽卡後清除，主檔已清除", !sharedStorage2._data.has("hsinchu-food-guide:v2"));
  check("H03：先抽卡後清除，備份已清除", !sharedStorage2._data.has("hsinchu-food-guide:v2:backup"));
}
// §5-6（M07）：Web Locks 不可用、拒絕及等待過久時，均有可理解的錯誤處理
{
  // 6a. 無 Web Locks：寫入明確拒絕、不假裝成功（H-R02；舊「退化同步交易仍成功」已推翻）
  const sharedStorage = makeStorage(() => ({}));
  const A = buildContext(() => ({}), { sharedStorage, noLocks: true });
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  check("M07：無 Web Locks 時啟動即顯示警告", A.el("global-error").textContent.includes("不支援跨分頁鎖定"), A.el("global-error").textContent);
  await clickFav(A, "shop-001");
  check("M07：無 Web Locks 時收藏被拒絕、不寫入", !sharedStorage._data.has("hsinchu-food-guide:v2"));
  check("M07：無 Web Locks 時收藏失敗有明確提示", A.el("save-msg").textContent.includes("不支援跨分頁鎖定"), A.el("save-msg").textContent);
  A.el("draw-btn").click();
  await sleep(100);
  check("M07：無 Web Locks 時抽卡被拒絕、不寫入", !sharedStorage._data.has("hsinchu-food-guide:v2") && A.el("draw-result").innerHTML.includes("不支援跨分頁鎖定"), A.el("draw-result").innerHTML.slice(0, 120));
  check("M07：無 Web Locks 時抽卡不顯示成功", !/抽到/.test(A.el("draw-announcement").textContent), A.el("draw-announcement").textContent);
  // 無鎖時匯出仍可使用（唯讀）：重讀主檔後下載，不寫上次匯出日期
  const seedNoLock = { ...A.ctx.defaultSave(), favorites: ["shop-001"] };
  sharedStorage._data.set("hsinchu-food-guide:v2", JSON.stringify(seedNoLock));
  A.ctx.loadSave();
  A.el("export-btn").click();
  await sleep(50);
  check("M07：無 Web Locks 時匯出仍可下載最新主檔", (() => { try { return JSON.parse(A.lastBlobText).favorites.includes("shop-001"); } catch { return false; } })(), A.lastBlobText.slice(0, 120));
  check("M07：無 Web Locks 時匯出不寫上次匯出日期", !JSON.parse(sharedStorage._data.get("hsinchu-food-guide:v2")).lastExportedAt, sharedStorage._data.get("hsinchu-food-guide:v2").slice(0, 120));
  // 6b. 鎖請求被拒：抽卡明確報錯、不記錄、不顯示成功、按鈕恢復
  const rejectingLocks = { request: async () => { throw new Error("lock denied"); } };
  const B = buildContext(() => ({}), { sharedLocks: rejectingLocks });
  await waitFor(() => B.el("stats").textContent.includes("155 間店"));
  B.el("draw-btn").click();
  await sleep(100);
  check("M07：鎖被拒時抽卡顯示失敗", B.el("draw-result").innerHTML.includes("抽卡失敗"), B.el("draw-result").innerHTML.slice(0, 120));
  check("M07：鎖被拒時沒有抽卡紀錄", !B.storage._data.has("hsinchu-food-guide:v2"));
  check("M07：鎖被拒後按鈕恢復可用", B.el("draw-btn").disabled === false, `disabled=${B.el("draw-btn").disabled}`);
  // 6c. 等候逾時（AbortError）：明確提示等候逾時
  const timeoutLocks = { request: async () => { const e = new Error("aborted"); e.name = "AbortError"; throw e; } };
  const C = buildContext(() => ({}), { sharedLocks: timeoutLocks });
  await waitFor(() => C.el("stats").textContent.includes("155 間店"));
  C.el("draw-btn").click();
  await sleep(100);
  check("M07：鎖等候逾時時顯示等候逾時", C.el("draw-result").innerHTML.includes("等候逾時"), C.el("draw-result").innerHTML.slice(0, 120));
  check("M07：鎖等候逾時時沒有抽卡紀錄", !C.storage._data.has("hsinchu-food-guide:v2"));
}
// §5-7（M03）：含 shop-142 的 v2 存檔能在 088 正確顯示
{
  const { ctx, el, storage } = buildContext(() => ({}));
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  const legacy = {
    ...ctx.defaultSave(),
    favorites: ["shop-142"],
    collections: { "shop-142": { firstDrawnOn: "2026-12-12", rarityAtDraw: "SR" } },
    draws: [{ mealDate: "2026-12-13", meal: "breakfast", slot: 1, shopId: "shop-142", rarityAtDraw: "SR", cityFilter: "", arrival: "08:30" }],
  };
  storage._data.set("hsinchu-food-guide:v2", JSON.stringify(legacy));
  const loaded = ctx.loadSave();
  check("M03：含 shop-142 的舊存檔可載入", loaded === true);
  const v = ctx.validateSave(JSON.stringify(legacy), null);
  // H-R6-03：抽卡紀錄的 shopId 持久化保留原始 ID（shop-142），不是正規化後
  // 的 088——舊版分頁以 shopId 當原始 ID 去重，寫成 088 會在舊版載入當下
  // 丟掉第二筆；收藏／圖鑑仍正規化合併為 088，查詢時再正規化。
  check("M03：舊 id 正規化後無丟棄", v && v.dropped.length === 0 && v.save.collections["shop-088"] && !v.save.collections["shop-142"] && v.save.draws[0].shopId === "shop-142", JSON.stringify(v && v.save));
  ctx.renderCollection();
  check("M03：shop-142 的圖鑑在 088 卡片顯示已抽到", el("collection-cards").innerHTML.includes("郭家元祖潤餅") && el("collection-cards").innerHTML.includes("已抽到"), el("collection-cards").innerHTML.slice(0, 300));
  check("M03：shop-142 的收藏在 088 卡片顯示", el("fav-cards").innerHTML.includes("郭家元祖潤餅"), el("fav-cards").innerHTML.slice(0, 300));
  check("M03：當日已抽 142，088 不再列入候選", !ctx.drawCandidates("breakfast", "08:30", "").candidates.some((c) => c.id === "shop-088"));
  // 雙 id 同時存在：收藏去重、圖鑑保留最早日期與稀有度；
  // 抽卡紀錄各自保留（H-R03）：舊 142 與 088 是兩次不同的抽卡，合併為一筆
  // 會無聲釋出一次已消耗額度（舊測試預期已由 Codex 再複審推翻）。
  const both = {
    ...ctx.defaultSave(),
    favorites: ["shop-142", "shop-088"],
    collections: {
      "shop-142": { firstDrawnOn: "2026-12-11", rarityAtDraw: "SR" },
      "shop-088": { firstDrawnOn: "2026-12-12", rarityAtDraw: "SSR" },
    },
    draws: [
      { mealDate: "2026-12-13", meal: "breakfast", slot: 1, shopId: "shop-142", rarityAtDraw: "SR", cityFilter: "", arrival: "08:30" },
      { mealDate: "2026-12-13", meal: "breakfast", slot: 2, shopId: "shop-088", rarityAtDraw: "SSR", cityFilter: "", arrival: "08:30" },
    ],
  };
  const v2 = ctx.validateSave(JSON.stringify(both), null);
  check("M03：雙 id 合併無丟棄", v2 && v2.dropped.length === 0, JSON.stringify(v2 && v2.dropped));
  check("M03：雙 id 收藏合併為一筆 088", v2 && v2.save.favorites.length === 1 && v2.save.favorites[0] === "shop-088", JSON.stringify(v2 && v2.save.favorites));
  check("M03：雙 id 圖鑑保留最早日期與稀有度", v2 && v2.save.collections["shop-088"].firstDrawnOn === "2026-12-11" && v2.save.collections["shop-088"].rarityAtDraw === "SR", JSON.stringify(v2 && v2.save.collections));
  check("H-R03：雙 id 同餐兩筆抽卡紀錄各自保留（不釋出已消耗次數）", v2 && v2.save.draws.length === 2 && v2.save.draws[0].shopId === "shop-142" && v2.save.draws[1].shopId === "shop-088", JSON.stringify(v2 && v2.save.draws));
  check("H-R03：雙 id 同餐抽完後當日已無剩餘次數", v2 && v2.save.draws.filter((d) => d.mealDate === "2026-12-13" && d.meal === "breakfast").length === 2, JSON.stringify(v2 && v2.save.draws));
}
// §5-8（M09）：錯誤型別的目錄欄位確實被拒絕
{
  const base = JSON.parse(JSON.stringify(catalog[0]));
  const bad = (mut) => validateShopEntry({ ...base, ...mut });
  check("M09：id 為陣列被拒絕", bad({ id: ["shop-001"] }).some((e) => e.includes("id 格式錯誤")), JSON.stringify(bad({ id: ["shop-001"] })));
  check("M09：name 為數字被拒絕", bad({ name: 5 }).some((e) => e.includes("name 應為字串")), JSON.stringify(bad({ name: 5 })));
  check("M09：coord_estimated 為字串 false 被拒絕", bad({ coord_estimated: "false" }).some((e) => e.includes("coord_estimated 應為布林值")), JSON.stringify(bad({ coord_estimated: "false" })));
  check("M09：drawPaused 為字串 false 被拒絕", bad({ drawPaused: "false" }).some((e) => e.includes("drawPaused 應為布林值")), JSON.stringify(bad({ drawPaused: "false" })));
  check("M09：cuisine 為數字被拒絕", bad({ cuisine: 7 }).some((e) => e.includes("cuisine 應為字串")), JSON.stringify(bad({ cuisine: 7 })));
  check("M09：布林值 true 合法", bad({ drawPaused: true, coord_estimated: true }).length === 0, JSON.stringify(bad({ drawPaused: true, coord_estimated: true })));
  check("M09：整份目錄含錯誤型別店家被拒絕", (() => {
    const broken = JSON.parse(JSON.stringify(catalog));
    broken[0].id = ["shop-001"];
    return schemaValidateCatalog(broken).errors.length > 0;
  })());
}
// §5-9（M08）：2027-01-11 跨入 01-12 的等待中抽卡不得提交過期結果
{
  const locks = makeSharedLocks();
  const sharedStorage = makeStorage(() => ({}));
  const fakeDate = makeFakeDate(Date.parse("2027-01-11T15:59:00Z")); // 台北 2027-01-11 23:59
  const A = buildContext(() => ({}), { sharedStorage, sharedLocks: locks, fakeDate });
  const B = buildContext(() => ({}), { sharedStorage, sharedLocks: locks, fakeDate });
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  await waitFor(() => B.el("stats").textContent.includes("155 間店"));
  // A 先佔住鎖；B 在 01-11 23:59 按下抽卡、等鎖
  let releaseHold;
  const holdDone = new Promise((r) => { releaseHold = r; });
  const holdP = locks.request("hsinchu-food-guide:save", async () => { await holdDone; });
  B.el("draw-btn").click();
  await sleep(50);
  check("M08 前置：B 抽卡等待鎖時尚未寫入", !sharedStorage._data.has("hsinchu-food-guide:v2"));
  // 跨入 01-12（查核全過期）後才放行鎖
  fakeDate._setNow(Date.parse("2027-01-11T16:01:00Z")); // 台北 2027-01-12 00:01
  releaseHold();
  await holdP;
  await sleep(100);
  check("§5-9：跨日等待的抽卡不得提交過期結果", !sharedStorage._data.has("hsinchu-food-guide:v2"));
  check("§5-9：跨日等待的抽卡顯示無店可抽", B.el("draw-result").innerHTML.includes("沒有符合的店"), B.el("draw-result").innerHTML.slice(0, 120));
  check("§5-9：跨日後抽卡狀態顯示查核已過期", B.el("draw-status").textContent.includes("查核已過期"), B.el("draw-status").textContent);
}

// ---------- 第五批：Codex 再複審 H-R01–H-R03＋M-R01／M-R02／M-R03 回歸測試（報告 §13 R01–R17） ----------
// 未處理 rejection 計數：M-R01 要求五種寫入操作皆無未處理 rejection，
// vm 內的 rejection 會冒到 host process，計數為 0 才算通過。
let unhandledRejections = 0;
process.on("unhandledRejection", () => { unhandledRejections++; });

function dispatchFav(built, id) {
  const favBtn = new El("button");
  favBtn.dataset.fav = id;
  favBtn.textContent = "☆ 收藏";
  for (const fn of built.docListeners.click || []) {
    fn({ target: { closest: (sel) => (sel === "[data-fav]" ? favBtn : null) }, preventDefault() {} });
  }
  return favBtn;
}

// R01：備份修復排隊在 reset 之後時，reset 勝出後修復不得復活舊進度（§5-5 未通過項）
{
  const locks = makeSharedLocks();
  const sharedStorage = makeStorage(() => ({}));
  const A = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  const B = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  await waitFor(() => B.el("stats").textContent.includes("155 間店"));
  const backupSave = { ...A.ctx.defaultSave(), revision: 5, favorites: ["shop-003"] };
  sharedStorage._data.set("hsinchu-food-guide:v2", "💥損壞💥");
  sharedStorage._data.set("hsinchu-food-guide:v2:backup", JSON.stringify(backupSave));
  let releaseHold;
  const holdDone = new Promise((r) => { releaseHold = r; });
  const holdP = locks.request("hsinchu-food-guide:save", async () => { await holdDone; });
  B.el("reset-btn").click(); // 清除排隊在前
  A.dispatchWindow("storage", { key: "hsinchu-food-guide:v2" }); // A 收到事件、修復排隊在後
  await sleep(50);
  check("R01 前置：修復與清除排隊等鎖時主檔仍損壞", sharedStorage._data.get("hsinchu-food-guide:v2") === "💥損壞💥");
  releaseHold();
  await holdP;
  await sleep(150);
  check("R01：reset 勝出後主檔維持清除", !sharedStorage._data.has("hsinchu-food-guide:v2"));
  check("R01：reset 勝出後備份維持清除", !sharedStorage._data.has("hsinchu-food-guide:v2:backup"));
  await sleep(100);
  check("R01：修復未在事後復活舊進度", !sharedStorage._data.has("hsinchu-food-guide:v2") && !sharedStorage._data.has("hsinchu-food-guide:v2:backup"));
  check("R01：清除成功訊息仍顯示", B.el("save-msg").textContent.includes("已清除全部進度"), B.el("save-msg").textContent);
  await clickFav(A, "shop-001"); // A 記憶體仍是舊備份內容，下一次寫入必須被拒
  check("R01：修復取消後 A 的舊進度寫入被拒、不得寫回", !sharedStorage._data.has("hsinchu-food-guide:v2"));
}
// R02：備份修復排隊在另一分頁的收藏之後時，新收藏必須保留、revision 不倒退
{
  const locks = makeSharedLocks();
  const sharedStorage = makeStorage(() => ({}));
  const A = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  const B = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  await waitFor(() => B.el("stats").textContent.includes("155 間店"));
  const backupSave = { ...A.ctx.defaultSave(), revision: 5, favorites: ["shop-003"] };
  sharedStorage._data.set("hsinchu-food-guide:v2", "💥損壞💥");
  sharedStorage._data.set("hsinchu-food-guide:v2:backup", JSON.stringify(backupSave));
  let releaseHold;
  const holdDone = new Promise((r) => { releaseHold = r; });
  const holdP = locks.request("hsinchu-food-guide:save", async () => { await holdDone; });
  dispatchFav(B, "shop-001"); // 收藏排隊在前
  A.dispatchWindow("storage", { key: "hsinchu-food-guide:v2" }); // 修復排隊在後
  await sleep(50);
  releaseHold();
  await holdP;
  await sleep(150);
  const main = readMain(sharedStorage);
  check("R02：修復不覆蓋另一分頁剛成功的收藏", main.favorites.includes("shop-001") && main.favorites.includes("shop-003"), JSON.stringify(main.favorites));
  check("R02：修復後 revision 不倒退", main.revision > 5, `rev=${main.revision}`);
}
// H-R01：主檔被刪、備份還在時，loadSave 不得從備份復活舊進度
{
  const { ctx, el, storage } = buildContext(() => ({}));
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  const seed = { ...ctx.defaultSave(), favorites: ["shop-001"] };
  storage._data.set("hsinchu-food-guide:v2:backup", JSON.stringify(seed));
  storage._data.delete("hsinchu-food-guide:v2");
  const loaded = ctx.loadSave();
  check("H-R01：主檔被刪時不從備份復活", loaded === false);
  const r = ctx.persistSave({ ...ctx.defaultSave(), favorites: ["shop-002"] });
  const written = JSON.parse(storage._data.get("hsinchu-food-guide:v2"));
  check("H-R01：主檔被刪後寫入新進度成功、不復活舊收藏", r.ok === true && written.favorites.includes("shop-002") && !written.favorites.includes("shop-001"), JSON.stringify(written.favorites));
}
// H-R01：備份修復等鎖期間不寫入（修復走同一把鎖）
{
  const locks = makeSharedLocks();
  const sharedStorage = makeStorage(() => ({}));
  const A = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  const backupSave = { ...A.ctx.defaultSave(), revision: 5, favorites: ["shop-003"] };
  sharedStorage._data.set("hsinchu-food-guide:v2", "💥損壞💥");
  sharedStorage._data.set("hsinchu-food-guide:v2:backup", JSON.stringify(backupSave));
  let releaseHold;
  const holdDone = new Promise((r) => { releaseHold = r; });
  const holdP = locks.request("hsinchu-food-guide:save", async () => { await holdDone; });
  A.dispatchWindow("storage", { key: "hsinchu-food-guide:v2" });
  await sleep(100);
  check("H-R01：修復等鎖期間主檔仍損壞（未鎖外寫回）", sharedStorage._data.get("hsinchu-food-guide:v2") === "💥損壞💥");
  check("H-R01：修復等鎖期間畫面已從備份還原", A.ctx.loadSave() === true);
  releaseHold();
  await holdP;
  await sleep(100);
  const repaired = JSON.parse(sharedStorage._data.get("hsinchu-food-guide:v2"));
  check("H-R01：放行鎖後修復完成、主檔＝備份內容", repaired.favorites.includes("shop-003") && repaired.revision === 5, JSON.stringify(repaired.favorites));
}
// R04：無鎖環境雙分頁同時抽卡，兩邊都明確拒絕、不得兩次成功一筆紀錄
{
  const sharedStorage = makeStorage(() => ({}));
  const A = buildContext(() => ({}), { sharedStorage, noLocks: true });
  const B = buildContext(() => ({}), { sharedStorage, noLocks: true });
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  await waitFor(() => B.el("stats").textContent.includes("155 間店"));
  A.el("draw-btn").click();
  B.el("draw-btn").click();
  await sleep(150);
  check("R04：無鎖雙分頁抽卡皆被拒、無紀錄", !sharedStorage._data.has("hsinchu-food-guide:v2"));
  check("R04：無鎖雙分頁抽卡皆不顯示成功", !/抽到/.test(A.el("draw-announcement").textContent) && !/抽到/.test(B.el("draw-announcement").textContent), `${A.el("draw-announcement").textContent} / ${B.el("draw-announcement").textContent}`);
}
// R08：同店 slot 1、slot 9——異常紀錄不得無聲消失並匯入成功
{
  const { ctx, storage } = buildContext(() => ({}));
  const bad = {
    ...ctx.defaultSave(),
    draws: [
      { mealDate: "2026-12-13", meal: "breakfast", slot: 1, shopId: "shop-041", rarityAtDraw: "R", cityFilter: "", arrival: "08:30" },
      { mealDate: "2026-12-13", meal: "breakfast", slot: 9, shopId: "shop-041", rarityAtDraw: "R", cityFilter: "", arrival: "08:30" },
    ],
  };
  const v = ctx.validateSave(JSON.stringify(bad), null);
  check("R08：同店 slot 9 非法紀錄進 dropped、合法那筆保留", v && v.dropped.includes("抽卡紀錄") && v.save.draws.length === 1 && v.save.draws[0].slot === 1, JSON.stringify(v && v.save.draws));
  const r = ctx.persistSave(bad);
  check("R08：含非法槽位的存檔寫入被拒", r.ok === false && r.reason === "dropped", JSON.stringify(r));
  check("R08：拒絕後主檔未被寫入", !storage._data.has("hsinchu-food-guide:v2"));
}
// R09：同店有效 slot 2、非法 slot 1（稀有度 bad）——保留有效紀錄，非法進 dropped
{
  const { ctx } = buildContext(() => ({}));
  const mixed = {
    ...ctx.defaultSave(),
    draws: [
      { mealDate: "2026-12-13", meal: "breakfast", slot: 2, shopId: "shop-041", rarityAtDraw: "R", cityFilter: "", arrival: "08:30" },
      { mealDate: "2026-12-13", meal: "breakfast", slot: 1, shopId: "shop-041", rarityAtDraw: "bad", cityFilter: "", arrival: "08:30" },
    ],
  };
  const v = ctx.validateSave(JSON.stringify(mixed), null);
  check("R09：非法紀錄排擠有效紀錄時保留有效那筆", v && v.save.draws.length === 1 && v.save.draws[0].slot === 2, JSON.stringify(v && v.save.draws));
  check("R09：非法紀錄仍進 dropped", v && v.dropped.includes("抽卡紀錄"), JSON.stringify(v && v.dropped));
}
// H-R03：一般重複店家紀錄（041 slot 1＋041 slot 2）不得繞過 dropped
{
  const { ctx, storage } = buildContext(() => ({}));
  const dup = {
    ...ctx.defaultSave(),
    draws: [
      { mealDate: "2026-12-13", meal: "breakfast", slot: 1, shopId: "shop-041", rarityAtDraw: "R", cityFilter: "", arrival: "08:30" },
      { mealDate: "2026-12-13", meal: "breakfast", slot: 2, shopId: "shop-041", rarityAtDraw: "R", cityFilter: "", arrival: "08:30" },
    ],
  };
  const v = ctx.validateSave(JSON.stringify(dup), null);
  check("H-R03：同店同餐兩筆紀錄進 dropped", v && v.dropped.includes("抽卡紀錄"), JSON.stringify(v && v.dropped));
  const r = ctx.persistSave(dup);
  check("H-R03：同店同餐兩筆紀錄的寫入被拒", r.ok === false && r.reason === "dropped", JSON.stringify(r));
  check("H-R03：拒絕後主檔未被寫入", !storage._data.has("hsinchu-food-guide:v2"));
}
// R10：舊 142＋088 同餐兩次合法抽卡，遷移後當日已無剩餘次數（不釋出已消耗次數）
{
  const { ctx, el, storage } = buildContext(() => ({}));
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  const legacy = {
    ...ctx.defaultSave(),
    draws: [
      { mealDate: "2026-12-13", meal: "breakfast", slot: 1, shopId: "shop-142", rarityAtDraw: "SR", cityFilter: "", arrival: "08:30" },
      { mealDate: "2026-12-13", meal: "breakfast", slot: 2, shopId: "shop-088", rarityAtDraw: "SR", cityFilter: "", arrival: "08:30" },
    ],
  };
  storage._data.set("hsinchu-food-guide:v2", JSON.stringify(legacy));
  ctx.loadSave();
  check("R10：舊雙 ID 抽卡遷移後仍是兩筆", ctx.drawsToday("breakfast").length === 2, JSON.stringify(ctx.drawsToday("breakfast")));
  ctx.refreshDrawUI();
  check("R10：舊雙 ID 抽卡遷移後當日顯示剩 0 次", el("draw-status").textContent.includes("還能抽 0 次"), el("draw-status").textContent);
  const before = storage._data.get("hsinchu-food-guide:v2");
  el("draw-btn").click();
  await sleep(50);
  check("R10：舊雙 ID 抽卡遷移後再抽不寫入", storage._data.get("hsinchu-food-guide:v2") === before);
}
// R05：真正的 10 秒逾時（AbortSignal.timeout）——抽卡明確提示等候逾時、無紀錄、按鈕恢復、舊請求不寫入
{
  const locks = makeSharedLocks();
  const sharedStorage = makeStorage(() => ({}));
  const A = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  let releaseHold;
  const holdDone = new Promise((r) => { releaseHold = r; });
  const holdP = locks.request("hsinchu-food-guide:save", async () => { await holdDone; });
  const t0 = Date.now();
  A.el("draw-btn").click();
  await sleep(200);
  check("R05 前置：等鎖期間尚未寫入", !sharedStorage._data.has("hsinchu-food-guide:v2"));
  await sleep(10500); // 不放行鎖，讓 AbortSignal.timeout(10000) 真的跑完
  const elapsed = Date.now() - t0;
  check("R05：真正等候逾時（約 10 秒）", elapsed >= 10000 && elapsed < 14000, `elapsed=${elapsed}`);
  check("R05：逾時後抽卡顯示等候逾時", A.el("draw-result").innerHTML.includes("等候逾時"), A.el("draw-result").innerHTML.slice(0, 120));
  check("R05：逾時後沒有抽卡紀錄", !sharedStorage._data.has("hsinchu-food-guide:v2"));
  check("R05：逾時後按鈕恢復可用", A.el("draw-btn").disabled === false, `disabled=${A.el("draw-btn").disabled}`);
  releaseHold();
  await holdP;
  await sleep(100);
  check("R05：逾時後舊請求未再寫入", !sharedStorage._data.has("hsinchu-food-guide:v2"));
  A.el("draw-btn").click();
  await sleep(100);
  check("R05：逾時後重新抽卡成功", /抽到/.test(A.el("draw-announcement").textContent), A.el("draw-announcement").textContent);
}
// R06：鎖請求被拒（SecurityError）時五種寫入操作皆無未處理 rejection、皆有明確提示
{
  const rejectingLocks = { request: async () => { const e = new Error("lock denied"); e.name = "SecurityError"; throw e; } };
  const sharedStorage = makeStorage(() => ({}));
  const A = buildContext(() => ({}), { sharedStorage, sharedLocks: rejectingLocks });
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  A.el("draw-btn").click();
  await sleep(100);
  check("R06：鎖被拒時抽卡顯示失敗、不寫入", A.el("draw-result").innerHTML.includes("抽卡失敗") && !sharedStorage._data.has("hsinchu-food-guide:v2"), A.el("draw-result").innerHTML.slice(0, 120));
  await clickFav(A, "shop-001");
  check("R06：鎖被拒時收藏顯示失敗、不寫入", A.el("save-msg").textContent.includes("失敗") && !sharedStorage._data.has("hsinchu-food-guide:v2"), A.el("save-msg").textContent);
  A.el("export-btn").click();
  await sleep(100);
  check("R06：鎖被拒時匯出顯示失敗、不下載舊快照", A.el("save-msg").textContent.includes("匯出失敗") && A.lastBlobText === "", A.el("save-msg").textContent);
  const fileEl = A.el("import-file");
  fileEl.files = [{ size: 200, data: JSON.stringify({ ...A.ctx.defaultSave(), favorites: ["shop-001"] }) }];
  fileEl.dispatch("change", { target: fileEl });
  await sleep(100);
  check("R06：鎖被拒時匯入顯示失敗、不寫入", A.el("save-msg").textContent.includes("匯入失敗") && !sharedStorage._data.has("hsinchu-food-guide:v2"), A.el("save-msg").textContent);
  A.el("reset-btn").click();
  await sleep(100);
  check("R06：鎖被拒時清除顯示失敗", A.el("save-msg").textContent.includes("清除失敗"), A.el("save-msg").textContent);
  check("R06：五種操作皆無未處理 rejection", unhandledRejections === 0, `unhandled=${unhandledRejections}`);
}
// R07：支援 Web Locks 但不支援原生 AbortSignal.timeout 時，備援計時器仍能逾時取消等待
{
  const locks = makeSharedLocks();
  const sharedStorage = makeStorage(() => ({}));
  const A = buildContext(() => ({}), { sharedStorage, sharedLocks: locks, abortSignal: {} });
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  let releaseHold;
  const holdDone = new Promise((r) => { releaseHold = r; });
  const holdP = locks.request("hsinchu-food-guide:save", async () => { await holdDone; });
  const t0 = Date.now();
  dispatchFav(A, "shop-001");
  await sleep(200);
  check("R07 前置：等鎖期間收藏尚未寫入", !sharedStorage._data.has("hsinchu-food-guide:v2"));
  await sleep(10500); // 備援 AbortController 計時器同樣是 10 秒
  const elapsed = Date.now() - t0;
  check("R07：備援計時器同樣約 10 秒逾時", elapsed >= 10000 && elapsed < 14000, `elapsed=${elapsed}`);
  check("R07：逾時後收藏顯示等候逾時、不寫入", A.el("save-msg").textContent.includes("等候逾時") && !sharedStorage._data.has("hsinchu-food-guide:v2"), A.el("save-msg").textContent);
  releaseHold();
  await holdP;
  await sleep(100);
  check("R07：逾時後舊請求未再寫入", !sharedStorage._data.has("hsinchu-food-guide:v2"));
  dispatchFav(A, "shop-001");
  await sleep(100);
  check("R07：逾時後重新收藏成功", JSON.parse(sharedStorage._data.get("hsinchu-food-guide:v2")).favorites.includes("shop-001"));
}
// R13：A 收藏後 B 未收到 storage 事件就匯出，JSON 必須包含最新收藏（M-R02）
{
  const locks = makeSharedLocks();
  const sharedStorage = makeStorage(() => ({}));
  const A = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  const B = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  await waitFor(() => B.el("stats").textContent.includes("155 間店"));
  await clickFav(A, "shop-001");
  B.el("export-btn").click(); // 不派 storage 事件給 B
  await sleep(100);
  check("R13：匯出 JSON 包含另一分頁剛成功的收藏", (() => { try { return JSON.parse(B.lastBlobText).favorites.includes("shop-001"); } catch { return false; } })(), B.lastBlobText.slice(0, 120));
  check("R13：匯出後主檔仍有該收藏", readMain(sharedStorage).favorites.includes("shop-001"));
}
// R11／R12：主目錄失敗、回退到上一版 156 間目錄（含 shop-142）時，收藏與抽卡正常（M-R03）
{
  const mode = () => ({ failMainCatalog: true, oldFallbackCatalog: true });
  const built = buildContext(mode);
  const { ctx, el, storage } = built;
  const ok = await waitFor(() => el("stats").textContent.includes("155 間店"));
  check("R11：回退目錄載入後仍是 155 間（142 已合併）", ok && el("stats").textContent.includes("155 間店"), el("stats").textContent);
  check("R11：回退目錄不含 shop-142、含 shop-088", !el("cards").innerHTML.includes('data-fav="shop-142"') && el("cards").innerHTML.includes('data-fav="shop-088"'), el("cards").innerHTML.slice(0, 200));
  check("R11：舊連結 ?shop=shop-142 導向 088", ctx.readShopParam("?shop=shop-142") === "shop-088");
  check("R11：回退目錄候選池不含 142", !ctx.drawCandidates("lunch", "12:30", "").candidates.some((c) => c.id === "shop-142"));
  await clickFav(built, "shop-088");
  check("R11：回退目錄收藏 088 成功", JSON.parse(storage._data.get("hsinchu-food-guide:v2")).favorites.includes("shop-088"));
  await clickFav(built, "shop-088");
  check("R11：回退目錄再點一次可取消收藏", !JSON.parse(storage._data.get("hsinchu-food-guide:v2")).favorites.includes("shop-088"));
  el("draw-btn").click();
  await sleep(100);
  check("R12：回退目錄抽卡成功、有紀錄", /抽到/.test(el("draw-announcement").textContent) && readMain(storage).draws.length === 1, el("draw-announcement").textContent);
}
// R14：同店兩個入口在等待鎖期間連續操作，不得反向取消（M-R04）
{
  const locks = makeSharedLocks();
  const sharedStorage = makeStorage(() => ({}));
  const A = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  let releaseHold;
  const holdDone = new Promise((r) => { releaseHold = r; });
  const holdP = locks.request("hsinchu-food-guide:save", async () => { await holdDone; });
  dispatchFav(A, "shop-001"); // 第一個入口按下
  await sleep(50);
  dispatchFav(A, "shop-001"); // 第二個入口在交易進行中又按下
  await sleep(50);
  releaseHold();
  await holdP;
  await sleep(150);
  check("R14：同店兩入口連續操作後收藏仍在（未反向取消）", JSON.parse(sharedStorage._data.get("hsinchu-food-guide:v2")).favorites.includes("shop-001"));
  check("R14：同店兩入口連續操作只寫入一筆", JSON.parse(sharedStorage._data.get("hsinchu-food-guide:v2")).favorites.length === 1);
}
// R14b：雙分頁同時按下同一店收藏，意圖皆為「收藏」時不得互相抵銷（M-R04）
{
  const locks = makeSharedLocks();
  const sharedStorage = makeStorage(() => ({}));
  const A = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  const B = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  await waitFor(() => B.el("stats").textContent.includes("155 間店"));
  let releaseHold;
  const holdDone = new Promise((r) => { releaseHold = r; });
  const holdP = locks.request("hsinchu-food-guide:save", async () => { await holdDone; });
  dispatchFav(A, "shop-001");
  dispatchFav(B, "shop-001");
  await sleep(50);
  releaseHold();
  await holdP;
  await sleep(150);
  check("R14b：雙分頁同時收藏同店後仍是已收藏", JSON.parse(sharedStorage._data.get("hsinchu-food-guide:v2")).favorites.includes("shop-001"));
}
// R15：等鎖期間切換午餐→晚餐，交易以最新餐別為準（M-R05）
{
  const locks = makeSharedLocks();
  const sharedStorage = makeStorage(() => ({}));
  const A = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  let releaseHold;
  const holdDone = new Promise((r) => { releaseHold = r; });
  const holdP = locks.request("hsinchu-food-guide:save", async () => { await holdDone; });
  A.mealBtns[1].click(); // 午餐
  await sleep(20);
  A.el("draw-btn").click();
  await sleep(50);
  A.mealBtns[2].click(); // 等鎖期間切到晚餐（抵達時間自動改 18:30）
  await sleep(20);
  releaseHold();
  await holdP;
  await sleep(150);
  const main = readMain(sharedStorage);
  check("R15：等鎖期間切換餐別後抽卡以最新餐別計", main.draws.length === 1 && main.draws[0].meal === "dinner" && main.draws[0].arrival === "18:30", JSON.stringify(main.draws));
  check("R15：等鎖期間切換餐別後抽卡成功、不顯示無店可抽", /抽到/.test(A.el("draw-announcement").textContent), A.el("draw-announcement").textContent);
}
// R16：主檔寫入成功後讀回暫時失敗，不得誤稱「未計入」誘導重複扣除（M-R06）
{
  const modeState = { blocked: false, failWrite: false, failReadAfterWrite: 0, failReadCount: 0 };
  const mode = () => modeState;
  const { el, storage } = buildContext(mode);
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  modeState.failReadAfterWrite = 2; // 主檔寫入後接下來兩次讀取失敗（讀回＋重讀皆失敗）
  el("draw-btn").click();
  await sleep(150);
  check("R16：讀回失敗時不誤稱未計入", !el("draw-result").innerHTML.includes("未計入") && el("draw-result").innerHTML.includes("無法確認"), el("draw-result").innerHTML.slice(0, 150));
  check("R16：讀回失敗時主檔其實已有該筆抽卡", (() => { try { return JSON.parse(storage._data.get("hsinchu-food-guide:v2")).draws.length === 1; } catch { return false; } })(), storage._data.get("hsinchu-food-guide:v2"));
  modeState.failReadAfterWrite = 0;
  modeState.failReadCount = 0;
}
// R17：刪除備份失敗時立即中止，不得繼續刪主檔（M-R07）
{
  const modeState = { blocked: false, failWrite: false, failBackupDelete: false };
  const mode = () => modeState;
  const { el, storage } = buildContext(mode);
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  el("draw-btn").click(); await sleep(50);
  el("draw-btn").click(); await sleep(50); // 第二次寫入才輪轉備份
  check("R17 前置：主檔與備份皆存在", storage._data.has("hsinchu-food-guide:v2") && storage._data.has("hsinchu-food-guide:v2:backup"));
  modeState.failBackupDelete = true;
  el("reset-btn").click();
  await sleep(100);
  check("R17：刪除備份失敗時主檔保持完整（兩筆抽卡都在）", (() => { try { return JSON.parse(storage._data.get("hsinchu-food-guide:v2")).draws.length === 2; } catch { return false; } })(), storage._data.get("hsinchu-food-guide:v2"));
  check("R17：刪除備份失敗時顯示清除失敗、不謊報成功", el("save-msg").textContent.includes("清除失敗") && !el("save-msg").textContent.includes("已清除全部進度"), el("save-msg").textContent);
}
// R20／L-R04：降級 schema 與共用 schema 的異常輸入處理（M-R10／L-R04）
{
  const { ctx } = buildContext(() => ({}));
  check("R20：缺 meal_tags 的店家不通過輕量檢查", ctx.isValidCatalog([{ id: "shop-099", name: "X", rarity: "R", score: 20 }]) === false);
  const broken = JSON.parse(JSON.stringify(catalog));
  delete broken[0].meal_tags;
  const bad = buildContext(() => ({}), { catalogOverride: broken });
  const ok = await waitFor(() => bad.el("stats").textContent.includes("目錄載不進來"));
  check("R20：缺 meal_tags 的目錄載入失敗、不當機", ok && bad.el("global-error").textContent.includes("目錄載入失敗"), bad.el("stats").textContent);
  const base = JSON.parse(JSON.stringify(catalog[0]));
  const nullRange = validateShopEntry({ ...base, hours: { ...base.hours, "0": [null] } });
  check("L-R04：hours 出現 null 時回傳錯誤、不拋例外", Array.isArray(nullRange) && nullRange.length > 0, JSON.stringify(nullRange));
}
// L-R02：跨分頁清除後，另一頁的舊抽卡結果卡片也要清掉
{
  const locks = makeSharedLocks();
  const sharedStorage = makeStorage(() => ({}));
  const A = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  const B = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  await waitFor(() => B.el("stats").textContent.includes("155 間店"));
  A.el("draw-btn").click();
  await sleep(100);
  check("L-R02 前置：A 抽卡後有結果卡片", A.el("draw-result").innerHTML.includes("reveal-banner") || A.el("draw-result").innerHTML.includes("card"), A.el("draw-result").innerHTML.slice(0, 120));
  B.el("reset-btn").click();
  await sleep(100);
  A.dispatchWindow("storage", { key: "hsinchu-food-guide:v2" });
  await sleep(50);
  check("L-R02：跨分頁清除後舊抽卡結果已清掉", A.el("draw-result").innerHTML === "", A.el("draw-result").innerHTML.slice(0, 120));
}
// M-R08：匯入確認期間另一分頁有更新，匯入取消、不覆蓋新進度
{
  const locks = makeSharedLocks();
  const sharedStorage = makeStorage(() => ({}));
  const A = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  const B = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  await waitFor(() => B.el("stats").textContent.includes("155 間店"));
  await clickFav(A, "shop-001"); // A 先有進度
  // 確認期間的寫入：先讓 A 的收藏排隊，再讓 B 讀檔（基準＝當下主檔）排隊；
  // 放行後 A 先寫入、B 的匯入交易才執行，必須看到主檔已變動而取消。
  const fileEl = B.el("import-file");
  const imported = { ...B.ctx.defaultSave(), favorites: ["shop-002"] };
  fileEl.files = [{ size: 200, data: JSON.stringify(imported) }];
  let releaseHold;
  const holdDone = new Promise((r) => { releaseHold = r; });
  const holdP = locks.request("hsinchu-food-guide:save", async () => { await holdDone; });
  const favP = clickFav(A, "shop-003"); // A 的收藏排隊在前
  fileEl.dispatch("change", { target: fileEl }); // B 的匯入讀檔、排隊在後
  await favP;
  releaseHold();
  await holdP;
  await sleep(200);
  const main = readMain(sharedStorage);
  check("M-R08：確認期間有新寫入時匯入取消、新進度未被覆蓋", main.favorites.includes("shop-001") && main.favorites.includes("shop-003") && !main.favorites.includes("shop-002"), JSON.stringify(main.favorites));
  check("M-R08：匯入取消有明確提示", B.el("save-msg").textContent.includes("另一分頁剛更新了進度"), B.el("save-msg").textContent);
}

// ---------- 第六批：Codex 再複審 H-R5-01／H-R5-02／M-R5-01＋M-R5-02–05／L-R5-01–04 回歸測試（報告 §12 R21–R34） ----------
// R21–R24 用假時間固定在 2026-12-13（台北午餐前後），避免測試日期漂移（L-R5-05）。
const fakeDate1213 = () => makeFakeDate(Date.parse("2026-12-13T04:00:00Z")); // 台北 2026-12-13 12:00
const dualIdLegacy = (ctx) => ({
  ...ctx.defaultSave(),
  draws: [
    { mealDate: "2026-12-13", meal: "lunch", slot: 1, shopId: "shop-142", rarityAtDraw: "SR", cityFilter: "", arrival: "12:30" },
    { mealDate: "2026-12-13", meal: "lunch", slot: 2, shopId: "shop-088", rarityAtDraw: "SR", cityFilter: "", arrival: "12:30" },
  ],
  pity: { breakfast: 0, lunch: 2, dinner: 0 },
});

// R21：雙 ID 合法存檔連續驗證兩次——驗證器必須冪等（H-R5-01）
{
  const { ctx } = buildContext(() => ({}), { fakeDate: fakeDate1213() });
  const legacy = dualIdLegacy(ctx);
  const first = ctx.validateSave(JSON.stringify(legacy), null);
  check("R21：雙 ID 第一次驗證保留兩筆、無 dropped", first && first.dropped.length === 0 && first.save.draws.length === 2, JSON.stringify(first && { dropped: first.dropped, draws: first.save.draws }));
  check("R21：輸出保留原始 ID（origShopId）", first && first.save.draws[0].origShopId === "shop-142" && first.save.draws[1].origShopId === "shop-088" && first.save.draws[0].shopId === "shop-142" && first.save.draws[1].shopId === "shop-088", JSON.stringify(first && first.save.draws));
  const second = ctx.validateSave(JSON.stringify(first.save), null);
  check("R21：雙 ID 第二次驗證仍是兩筆、無 dropped", second && second.dropped.length === 0 && second.save.draws.length === 2, JSON.stringify(second && { dropped: second.dropped, draws: second.save.draws }));
  check("R21：驗證器冪等（第二次輸出＝第一次輸出）", second && JSON.stringify(second.save) === JSON.stringify(first.save), `first=${first && JSON.stringify(first.save).length} second=${second && JSON.stringify(second.save).length}`);
  const third = ctx.validateSave(JSON.stringify(second.save), null);
  check("R21：雙 ID 第三次驗證仍冪等", third && third.dropped.length === 0 && JSON.stringify(third.save) === JSON.stringify(first.save));
  const dup = {
    ...ctx.defaultSave(),
    draws: [
      { mealDate: "2026-12-13", meal: "lunch", slot: 1, shopId: "shop-041", rarityAtDraw: "R", cityFilter: "", arrival: "12:30" },
      { mealDate: "2026-12-13", meal: "lunch", slot: 2, shopId: "shop-041", rarityAtDraw: "R", cityFilter: "", arrival: "12:30" },
    ],
  };
  const dupV = ctx.validateSave(JSON.stringify(dup), null);
  check("R21：一般同店同餐兩筆仍進 dropped（不放寬）", dupV && dupV.dropped.includes("抽卡紀錄"), JSON.stringify(dupV && dupV.dropped));
  const forged = {
    ...ctx.defaultSave(),
    draws: [
      { mealDate: "2026-12-13", meal: "lunch", slot: 1, shopId: "shop-041", origShopId: "shop-142", rarityAtDraw: "R", cityFilter: "", arrival: "12:30" },
    ],
  };
  const forgedV = ctx.validateSave(JSON.stringify(forged), null);
  check("R21：origShopId 與 shopId 無別名關係時丟棄該筆", forgedV && forgedV.dropped.includes("抽卡紀錄") && forgedV.save.draws.length === 0, JSON.stringify(forgedV && forgedV.save.draws));
}
// R22：雙 ID 主檔載入後收藏另一店——收藏成功，原抽卡兩筆仍在（H-R5-01）
{
  const built = buildContext(() => ({}), { fakeDate: fakeDate1213() });
  const { ctx, el, storage } = built;
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  storage._data.set("hsinchu-food-guide:v2", JSON.stringify(dualIdLegacy(ctx)));
  ctx.loadSave();
  check("R22 前置：雙 ID 載入後午餐兩筆", ctx.drawsToday("lunch").length === 2, JSON.stringify(ctx.drawsToday("lunch")));
  await clickFav(built, "shop-001");
  const main = readMain(storage);
  check("R22：雙 ID 主檔載入後收藏成功", main.favorites.includes("shop-001"), JSON.stringify(main.favorites));
  check("R22：收藏後原雙 ID 抽卡兩筆仍在", main.draws.length === 2 && main.draws[0].origShopId === "shop-142" && main.draws[1].origShopId === "shop-088", JSON.stringify(main.draws));
  check("R22：收藏後保底不變", main.pity.lunch === 2, JSON.stringify(main.pity));
}
// R23：雙 ID 主檔隔餐及隔日抽卡——正常提交，不釋出舊額度（H-R5-01）
{
  const fakeDate = fakeDate1213();
  const built = buildContext(() => ({}), { fakeDate });
  const { ctx, el, storage } = built;
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  storage._data.set("hsinchu-food-guide:v2", JSON.stringify(dualIdLegacy(ctx)));
  ctx.loadSave();
  built.mealBtns[2].click(); // 晚餐
  await sleep(20);
  el("draw-btn").click();
  await sleep(100);
  let main = readMain(storage);
  check("R23：雙 ID 主檔隔餐抽卡成功", /抽到/.test(el("draw-announcement").textContent) && main.draws.length === 3, el("draw-announcement").textContent);
  check("R23：隔餐抽卡後午餐兩筆仍在、保底不變", main.draws.filter((d) => d.meal === "lunch").length === 2 && main.pity.lunch === 2, JSON.stringify(main.draws));
  check("R23：隔餐抽卡記為晚餐", main.draws.some((d) => d.meal === "dinner" && d.mealDate === "2026-12-13"), JSON.stringify(main.draws));
  fakeDate._setNow(Date.parse("2026-12-14T04:00:00Z")); // 隔日台北 12:00
  built.mealBtns[0].click(); // 早餐
  ctx.refreshDrawUI();
  await sleep(20);
  el("draw-btn").click();
  await sleep(100);
  main = readMain(storage);
  check("R23：雙 ID 主檔隔日抽卡成功", /抽到/.test(el("draw-announcement").textContent) && main.draws.length === 4, el("draw-announcement").textContent);
  check("R23：隔日抽卡後舊三筆仍在", main.draws.filter((d) => d.mealDate === "2026-12-13").length === 3, JSON.stringify(main.draws));
  check("R23：隔日抽卡記為 2026-12-14 早餐", main.draws.some((d) => d.mealDate === "2026-12-14" && d.meal === "breakfast"), JSON.stringify(main.draws));
}
// R24：雙 ID 舊檔匯入、匯出、重載——完整往返，歷史與保底不變（H-R5-01）
{
  const built = buildContext(() => ({}), { fakeDate: fakeDate1213() });
  const { ctx, el, storage } = built;
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  const fileEl = el("import-file");
  fileEl.files = [{ size: 300, data: JSON.stringify(dualIdLegacy(ctx)) }];
  fileEl.dispatch("change", { target: fileEl });
  await sleep(100);
  check("R24：雙 ID 舊檔匯入成功", el("save-msg").textContent.includes("匯入成功"), el("save-msg").textContent);
  el("export-btn").click();
  await sleep(100);
  const exported = (() => { try { return JSON.parse(built.lastBlobText); } catch { return null; } })();
  check("R24：匯出 JSON 仍是雙 ID 兩筆、原始 ID 保留", exported && exported.draws.length === 2 && exported.draws[0].origShopId === "shop-142" && exported.draws[1].origShopId === "shop-088", built.lastBlobText.slice(0, 200));
  check("R24：匯出 JSON 保底不變", exported && exported.pity.lunch === 2, JSON.stringify(exported && exported.pity));
  fileEl.files = [{ size: built.lastBlobText.length, data: built.lastBlobText }];
  fileEl.dispatch("change", { target: fileEl });
  await sleep(100);
  check("R24：匯出的檔可再匯入（往返成功）", el("save-msg").textContent.includes("匯入成功"), el("save-msg").textContent);
  ctx.loadSave();
  check("R24：重載後雙 ID 兩筆與保底仍在", ctx.drawsToday("lunch").length === 2 && readMain(storage).pity.lunch === 2, JSON.stringify(ctx.drawsToday("lunch")));
}
// R25：主檔連續讀取例外，寫入仍可用時必須拒絕修改、不得建立空白主檔（H-R5-02）
{
  const modeState = { blocked: false, failWrite: false, failReadCount: 0 };
  const mode = () => modeState;
  const built = buildContext(mode);
  const { ctx, el, storage } = built;
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  const seed = { ...ctx.defaultSave(), revision: 5, favorites: ["shop-003"] };
  storage._data.set("hsinchu-food-guide:v2", JSON.stringify(seed));
  ctx.loadSave();
  modeState.failReadCount = 5; // 連續讀取失敗
  await clickFav(built, "shop-001");
  const main = JSON.parse(storage._data.get("hsinchu-food-guide:v2"));
  check("R25：讀取失敗時收藏被拒、主檔不被空白覆蓋", main.revision === 5 && main.favorites.length === 1 && main.favorites[0] === "shop-003", JSON.stringify(main));
  check("R25：讀取失敗時沒有建立空白主檔／備份", !storage._data.has("hsinchu-food-guide:v2:backup"), `backup=${storage._data.get("hsinchu-food-guide:v2:backup")}`);
  check("R25：讀取失敗時有明確提示", el("save-msg").textContent.includes("讀取") || el("global-error").textContent.includes("讀取"), `${el("save-msg").textContent} / ${el("global-error").textContent}`);
  modeState.failReadCount = 0;
  await clickFav(built, "shop-001");
  check("R25：讀取恢復後收藏成功、舊收藏保留", JSON.parse(storage._data.get("hsinchu-food-guide:v2")).favorites.includes("shop-001") && JSON.parse(storage._data.get("hsinchu-food-guide:v2")).favorites.includes("shop-003"));
}
// R26：無鎖唯讀匯出時主檔讀取失敗，不得成功匯出空白備份（H-R5-02）
{
  const modeState = { blocked: false, failWrite: false, failReadCount: 0 };
  const sharedStorage = makeStorage(() => modeState);
  const built = buildContext(() => ({}), { sharedStorage, noLocks: true });
  const { ctx, el } = built;
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  const seed = { ...ctx.defaultSave(), revision: 5, favorites: ["shop-003"] };
  sharedStorage._data.set("hsinchu-food-guide:v2", JSON.stringify(seed));
  ctx.loadSave();
  modeState.failReadCount = 1;
  el("export-btn").click();
  await sleep(50);
  check("R26：無鎖唯讀匯出時讀取失敗不下載空白備份", built.lastBlobText === "", built.lastBlobText.slice(0, 80));
  check("R26：無鎖唯讀匯出時讀取失敗有明確提示", el("save-msg").textContent.includes("讀取"), el("save-msg").textContent);
  check("R26：無鎖唯讀匯出時讀取失敗不動主檔", JSON.parse(sharedStorage._data.get("hsinchu-food-guide:v2")).favorites.includes("shop-003"));
  modeState.failReadCount = 0;
  el("export-btn").click();
  await sleep(50);
  check("R26：讀取恢復後無鎖匯出可下載最新主檔", (() => { try { return JSON.parse(built.lastBlobText).favorites.includes("shop-003"); } catch { return false; } })(), built.lastBlobText.slice(0, 120));
}
// R27：匯出日期寫入容量不足——有可信最新快照時仍可下載（M-R5-01）
{
  const modeState = { blocked: false, failWrite: false, failBackup: false };
  const mode = () => modeState;
  const built = buildContext(mode);
  const { el, storage } = built;
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  el("draw-btn").click(); await sleep(50);
  modeState.failWrite = true; // 此後所有寫入失敗；快照與下載本身不寫入
  el("export-btn").click();
  await sleep(100);
  check("R27：日期寫入容量不足時仍可下載最新快照", (() => { try { return JSON.parse(built.lastBlobText).draws.length === 1; } catch { return false; } })(), built.lastBlobText.slice(0, 120));
  check("R27：日期寫入失敗時不留已備份標記", !JSON.parse(storage._data.get("hsinchu-food-guide:v2")).lastExportedAt, storage._data.get("hsinchu-food-guide:v2").slice(0, 120));
  check("R27：日期寫入失敗有明示", el("save-msg").textContent.includes("日期") && el("save-msg").textContent.includes("未記錄"), el("save-msg").textContent);
  modeState.failWrite = false;
}
// R28：匯出日期寫入後讀回失敗——不得出現已備份但沒有檔案的誤導狀態（M-R5-01）
{
  const modeState = { blocked: false, failWrite: false, failReadAfterWrite: 0, failReadCount: 0 };
  const mode = () => modeState;
  const built = buildContext(mode);
  const { el } = built;
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  el("draw-btn").click(); await sleep(50);
  modeState.failReadAfterWrite = 2; // 日期寫入後接下來兩次讀取失敗（讀回確認失敗）
  el("export-btn").click();
  await sleep(100);
  check("R28：日期寫入後讀回失敗時仍有下載檔案", (() => { try { return JSON.parse(built.lastBlobText).draws.length === 1; } catch { return false; } })(), built.lastBlobText.slice(0, 120));
  check("R28：日期寫入後讀回失敗時明示無法確認、不謊稱已備份", el("save-msg").textContent.includes("無法確認") && !el("save-msg").textContent.includes("上次匯出日期已記錄"), el("save-msg").textContent);
  modeState.failReadAfterWrite = 0;
  modeState.failReadCount = 0;
}
// R29：Blob URL 建立失敗——明確錯誤、無未處理 rejection、不留已備份標記（M-R5-01）
{
  const built = buildContext(() => ({}));
  const { el, storage, sandbox } = built;
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  el("draw-btn").click(); await sleep(50);
  const origCreate = sandbox.URL.createObjectURL;
  sandbox.URL.createObjectURL = () => { throw new Error("object URL unavailable"); };
  const beforeRejections = unhandledRejections;
  el("export-btn").click();
  await sleep(100);
  check("R29：Blob URL 建立失敗時顯示匯出失敗", el("save-msg").textContent.includes("匯出失敗"), el("save-msg").textContent);
  check("R29：Blob URL 建立失敗時不留已備份標記", !JSON.parse(storage._data.get("hsinchu-food-guide:v2")).lastExportedAt, storage._data.get("hsinchu-food-guide:v2").slice(0, 120));
  check("R29：Blob URL 建立失敗時無未處理 rejection", unhandledRejections === beforeRejections, `unhandled=${unhandledRejections}`);
  sandbox.URL.createObjectURL = origCreate;
  el("export-btn").click();
  await sleep(100);
  check("R29：恢復後匯出成功", el("save-msg").textContent.includes("已匯出存檔"), el("save-msg").textContent);
}
// R30：舊收藏按鈕與記憶體不同步——點「收藏」不得執行成取消（M-R5-02）
{
  const locks = makeSharedLocks();
  const sharedStorage = makeStorage(() => ({}));
  const A = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  const B = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  await waitFor(() => B.el("stats").textContent.includes("155 間店"));
  await clickFav(B, "shop-001"); // B 收藏 001
  await clickFav(A, "shop-002"); // A 沒收到事件，但交易重讀後記憶體已有 001、002
  // A 畫面上的 001 按鈕仍顯示 ☆（還沒同步），此時點它：意圖是「收藏」，不得變成取消
  const staleBtn = new El("button");
  staleBtn.dataset.fav = "shop-001";
  staleBtn.textContent = "☆ 收藏";
  staleBtn.setAttribute("aria-pressed", "false");
  for (const fn of A.docListeners.click || []) {
    fn({ target: { closest: (sel) => (sel === "[data-fav]" ? staleBtn : null) }, preventDefault() {} });
  }
  await sleep(100);
  const main = readMain(sharedStorage);
  check("R30：按鈕顯示 ☆ 時點下去是收藏、不得變成取消", main.favorites.includes("shop-001") && main.favorites.includes("shop-002"), JSON.stringify(main.favorites));
}
// R31：記憶體模式且 LockManager 拒絕——保留單分頁記憶體操作能力（M-R5-04）
{
  const mode = () => ({ blocked: true });
  const rejectingLocks = { request: async () => { const e = new Error("lock denied"); e.name = "SecurityError"; throw e; } };
  const built = buildContext(mode, { sharedLocks: rejectingLocks });
  const { ctx, el } = built;
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  el("draw-btn").click(); await sleep(100);
  check("R31：記憶體模式＋Web Locks 被拒時抽卡仍成功", /抽到/.test(el("draw-announcement").textContent), el("draw-announcement").textContent);
  await clickFav(built, "shop-001");
  ctx.renderCollection();
  check("R31：記憶體模式＋Web Locks 被拒時收藏仍成功", el("fav-cards").innerHTML.includes(catalog.find((s) => s.id === "shop-001").name), el("fav-cards").innerHTML.slice(0, 200));
  const fileEl = el("import-file");
  fileEl.files = [{ size: 200, data: JSON.stringify({ ...ctx.defaultSave(), favorites: ["shop-002"] }) }];
  fileEl.dispatch("change", { target: fileEl });
  await sleep(100);
  check("R31：記憶體模式＋Web Locks 被拒時匯入仍成功", el("save-msg").textContent.includes("匯入成功"), el("save-msg").textContent);
}
// R32：共用 schema 失敗加非法巢狀資料——安全拒絕或回退，無啟動 TypeError（M-R5-03）
{
  const { ctx } = buildContext(() => ({}));
  const base = JSON.parse(JSON.stringify(catalog[0]));
  check("R32：hours 出現 [null] 不通過輕量檢查", ctx.isValidCatalog([{ ...base, hours: { ...base.hours, "0": [null] } }]) === false);
  check("R32：must_order 為字串不通過輕量檢查", ctx.isValidCatalog([{ ...base, must_order: "X" }]) === false);
  check("R32：push_points 為字串不通過輕量檢查", ctx.isValidCatalog([{ ...base, push_points: "X" }]) === false);
  check("R32：boo_points 為字串不通過輕量檢查", ctx.isValidCatalog([{ ...base, boo_points: "X" }]) === false);
  check("R32：hours 時段缺 closes 不通過輕量檢查", ctx.isValidCatalog([{ ...base, hours: { ...base.hours, "0": [{ opens: "11:00" }] } }]) === false);
  check("R32：合法目錄通過輕量檢查", ctx.isValidCatalog(catalog) === true);
  const brokenHours = JSON.parse(JSON.stringify(catalog));
  brokenHours[0].hours = { ...brokenHours[0].hours, "0": [null] };
  const badHours = buildContext(() => ({}), { catalogOverride: brokenHours });
  const okHours = await waitFor(() => badHours.el("stats").textContent.includes("目錄載不進來"));
  check("R32：hours 含 null 的目錄載入失敗、不當機", okHours && badHours.el("global-error").textContent.includes("目錄載入失敗"), badHours.el("stats").textContent);
  const brokenMust = JSON.parse(JSON.stringify(catalog));
  brokenMust[0].must_order = "X";
  const badMust = buildContext(() => ({}), { catalogOverride: brokenMust });
  const okMust = await waitFor(() => badMust.el("stats").textContent.includes("目錄載不進來"));
  check("R32：must_order 為字串的目錄載入失敗、不當機", okMust && badMust.el("global-error").textContent.includes("目錄載入失敗"), badMust.el("stats").textContent);
}
// R33：另一分頁匯入空白進度——舊結果、動畫及朗讀內容全部清理（L-R5-03）
{
  const locks = makeSharedLocks();
  const sharedStorage = makeStorage(() => ({}));
  const A = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  const B = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  await waitFor(() => B.el("stats").textContent.includes("155 間店"));
  A.el("draw-btn").click();
  await sleep(100);
  check("R33 前置：A 抽卡後有結果與朗讀", A.el("draw-result").innerHTML.includes("reveal-banner") && A.el("draw-announcement").textContent.includes("抽到"), A.el("draw-result").innerHTML.slice(0, 120));
  const fileEl = B.el("import-file");
  fileEl.files = [{ size: 200, data: JSON.stringify(B.ctx.defaultSave()) }];
  fileEl.dispatch("change", { target: fileEl });
  await sleep(100);
  check("R33 前置：B 匯入空白進度成功", B.el("save-msg").textContent.includes("匯入成功"), B.el("save-msg").textContent);
  A.dispatchWindow("storage", { key: "hsinchu-food-guide:v2" });
  await sleep(50);
  check("R33：另一分頁匯入空白進度後舊結果卡片清掉", A.el("draw-result").innerHTML === "", A.el("draw-result").innerHTML.slice(0, 120));
  check("R33：另一分頁匯入空白進度後朗讀區清掉", A.el("draw-announcement").textContent === "", A.el("draw-announcement").textContent);
}
// R34：寫入結果不確定後，抽卡暫停直到重新同步成功（M-R5-05）
{
  const modeState = { blocked: false, failWrite: false, failReadAfterWrite: 0, failReadCount: 0 };
  const mode = () => modeState;
  const built = buildContext(mode);
  const { el, storage, dispatchWindow } = built;
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  modeState.failReadAfterWrite = 4; // 寫入後連續 4 次讀取失敗：讀回 2 次＋重新同步 1 次都失敗
  el("draw-btn").click();
  await sleep(150);
  check("R34：寫入不確定且重同步失敗時不誤稱未計入", !el("draw-result").innerHTML.includes("未計入") && el("draw-result").innerHTML.includes("無法確認"), el("draw-result").innerHTML.slice(0, 150));
  check("R34：寫入不確定且重同步失敗時抽卡按鈕暫停", el("draw-btn").disabled === true, `disabled=${el("draw-btn").disabled}`);
  check("R34：寫入不確定且重同步失敗時按鈕提示重新整理", el("draw-btn").textContent.includes("重新整理"), el("draw-btn").textContent);
  modeState.failReadAfterWrite = 0;
  modeState.failReadCount = 0;
  dispatchWindow("storage", { key: "hsinchu-food-guide:v2" }); // 儲存恢復後同步
  await sleep(50);
  check("R34：儲存恢復同步後抽卡按鈕恢復", el("draw-btn").disabled === false, `disabled=${el("draw-btn").disabled}`);
  check("R34：恢復後主檔確有該筆抽卡", (() => { try { return JSON.parse(storage._data.get("hsinchu-food-guide:v2")).draws.length === 1; } catch { return false; } })(), storage._data.get("hsinchu-food-guide:v2"));
}
// L-R5-01：無鎖提示不得暗示「只開一個分頁」就能恢復寫入
{
  const built = buildContext(() => ({}), { noLocks: true });
  const { el } = built;
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  check("L-R5-01：無鎖啟動警告不暗示關閉分頁可恢復", !el("global-error").textContent.includes("只開一個分頁") && el("global-error").textContent.includes("不支援跨分頁鎖定"), el("global-error").textContent);
  await clickFav(built, "shop-001");
  check("L-R5-01：無鎖收藏失敗提示不暗示關閉分頁可恢復", !el("save-msg").textContent.includes("只開一個分頁"), el("save-msg").textContent);
  el("draw-btn").click();
  await sleep(100);
  check("L-R5-01：無鎖抽卡失敗提示不暗示關閉分頁可恢復", !el("draw-result").innerHTML.includes("只開一個分頁"), el("draw-result").innerHTML.slice(0, 150));
}
// L-R5-04：整批查核過期時，朗讀內容與視覺提示一致（等每週更新，不是換時間）
{
  const { ctx, el } = buildContext(() => ({ expiredCatalog: true }));
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  await ctx.doDraw();
  await sleep(100);
  check("L-R5-04：查核過期時朗讀提示等每週更新（不說換時間）", el("draw-announcement").textContent.includes("等每週目錄更新"), el("draw-announcement").textContent);
}

check("M-R01：全段測試無未處理 rejection", unhandledRejections === 0, `unhandled=${unhandledRejections}`);

console.log(`\n結果：${pass} 通過，${fail} 失敗`);
process.exit(fail ? 1 : 0);
