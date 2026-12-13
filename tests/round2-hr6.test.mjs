// Round-2 收尾回歸測試：Codex 複審 round2-review-6 的 H-R6-01／H-R6-02／H-R6-03＋M-R6-01。
// Run: npm test  （或 node --test tests/*.test.mjs）
// 測試讀取 repo 根目錄 app.js；舊版分頁用
// git show e4f87cd:app.js 取得的真實舊版程式碼跑在第二個 vm context。
import vm from "node:vm";
import fs from "node:fs";
import { execSync } from "node:child_process";

import path from "node:path";
import { fileURLToPath } from "node:url";
// repo 根目錄（由本檔位置推導；CI 與本機皆可用，不再寫死絕對路徑）。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appJs = fs.readFileSync(`${ROOT}/app.js`, "utf8");
const oldAppJs = execSync(`git -C ${ROOT} show e4f87cd:app.js`, { encoding: "utf8" });
const manifest = JSON.parse(fs.readFileSync(`${ROOT}/data/manifest.json`, "utf8"));
const catalog = JSON.parse(fs.readFileSync(`${ROOT}/${manifest.catalog}`, "utf8"));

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
    getItem(k) { if (mode().blocked) throw new Error("denied"); if (mode().failReadCount > 0) { mode().failReadCount--; throw new Error("denied"); } return data.has(k) ? data.get(k) : null; },
    setItem(k, v) { if (mode().blocked || mode().failWrite) throw new Error("denied"); data.set(k, String(v)); },
    // H-R6-01 注入：刪除某 key 後接下來 N 次讀取拋錯（刪後讀回確認失敗）。
    removeItem(k) {
      if (mode().blocked || mode().failWrite) throw new Error("denied");
      data.delete(k);
      if (k === "hsinchu-food-guide:v2" && mode().failReadAfterRemoveMain > 0) mode().failReadCount = mode().failReadAfterRemoveMain;
      if (k === "hsinchu-food-guide:v2:backup" && mode().failReadAfterRemoveBackup > 0) mode().failReadCount = mode().failReadAfterRemoveBackup;
    },
  };
  return st;
}

function makeSharedLocks() {
  const state = new Map();
  function request(name, optionsOrCallback, callback) {
    if (typeof optionsOrCallback === "function") { callback = optionsOrCallback; optionsOrCallback = {}; }
    const options = optionsOrCallback || {};
    return new Promise((resolve, reject) => {
      const st = state.get(name) || { held: false, queue: [] };
      state.set(name, st);
      const entry = { callback, resolve, reject, started: false };
      const onAbort = () => {
        if (entry.started) return;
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
      try { entry.resolve(await entry.callback()); }
      catch (e) { entry.reject(e); }
      finally { st.held = false; pump(st); }
    })();
  }
  return { request };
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
  let blobHook = null;
  const RecordingBlob = class extends globalThis.Blob {
    constructor(parts, opts) {
      super(parts, opts);
      lastBlobText = parts.map((p) => String(p)).join("");
      if (blobHook) blobHook();
    }
  };
  const L = {
    map() { return { setView() { return this; }, fitBounds() {}, invalidateSize() {}, removeLayer() {} }; },
    tileLayer() { return { addTo() { return this; } }; },
    layerGroup() { return { addTo() { return this; }, clearLayers() { markerCount = 0; markers.length = 0; } }; },
    circleMarker(latlng, o) {
      markerCount++;
      const rec = { latlng, opts: o || {}, popup: "" };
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
    AbortSignal: globalThis.AbortSignal,
    crypto: globalThis.crypto, CSS: { escape: (s) => String(s).replace(/["\\]/g, "\\$&") },
    confirm: () => true,
    location: { reload() {}, search: (opts.search || ""), origin: "", pathname: "" },
    localStorage: storage,
    L,
    Blob: RecordingBlob,
    fetch: async (url) => {
      const data = { "data/manifest.json": manifest, [manifest.catalog]: catalog, "data/catalog.v20261213.json": catalog }[url];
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
  const locks = opts.sharedLocks || makeSharedLocks();
  sandbox.navigator = { locks };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(opts.appJs || appJs, ctx, { filename: "app.js" });
  return {
    ctx, el, tabs, panels, mealBtns, storage, docListeners,
    dispatchWindow: sandbox.dispatchWindow, locks,
    get markerCount() { return markerCount; }, markers,
    get lastBlobText() { return lastBlobText; },
    setBlobHook(fn) { blobHook = fn; },
    sandbox,
  };
}

async function waitFor(fn, timeoutMs = 5000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) { if (fn()) return true; await sleep(50); }
  return false;
}
function dispatchFav(built, id) {
  const favBtn = new El("button");
  favBtn.dataset.fav = id;
  favBtn.textContent = "☆ 收藏";
  for (const fn of built.docListeners.click || []) {
    fn({ target: { closest: (sel) => (sel === "[data-fav]" ? favBtn : null) }, preventDefault() {} });
  }
  return favBtn;
}
async function clickFav(built, id) { dispatchFav(built, id); await sleep(80); }
const readMain = (storage) => JSON.parse(storage._data.get("hsinchu-food-guide:v2"));
const MAIN = "hsinchu-food-guide:v2";
const BACKUP = "hsinchu-food-guide:v2:backup";

// ---------- H-R6-02 前置：saveId 與原始 ID 保留（單元層級） ----------
{
  const { ctx } = buildContext(() => ({}));
  await waitFor(() => true);
  const a = ctx.defaultSave();
  const b = ctx.defaultSave();
  check("H-R6-02：每次建立進度 mint 不同 saveId", a.saveId && b.saveId && a.saveId !== b.saveId, `${a.saveId} vs ${b.saveId}`);
  const today = ctx.taipeiToday();
  const raw = JSON.stringify({
    ...ctx.defaultSave(), saveId: undefined, revision: 5,
    draws: [
      { mealDate: today, meal: "lunch", slot: 1, shopId: "shop-142", origShopId: "shop-142", rarityAtDraw: "SSR", cityFilter: "", arrival: "12:30" },
      { mealDate: today, meal: "lunch", slot: 2, shopId: "shop-088", origShopId: "shop-088", rarityAtDraw: "SSR", cityFilter: "", arrival: "12:30" },
    ],
  });
  const v1 = ctx.validateSave(raw, null);
  const v2 = ctx.validateSave(JSON.stringify(v1.save), null);
  check("H-R6-02：無 saveId 舊檔兩次驗證得同一 legacy ID", typeof v1.save.saveId === "string" && v1.save.saveId === v2.save.saveId && v1.save.saveId.startsWith("legacy-"), `${v1.save.saveId} vs ${v2.save.saveId}`);
  check("H-R6-03：驗證輸出保留原始 shopId（142／088）", v1.save.draws.map((d) => d.shopId).join(",") === "shop-142,shop-088" && v1.save.draws.length === 2, JSON.stringify(v1.save.draws));
  check("H-R6-03：驗證冪等（第二次驗證不丟筆、dropped 一致）", v2.save.draws.length === 2 && JSON.stringify(v1.dropped) === JSON.stringify(v2.dropped), JSON.stringify(v2.dropped));
}

// ---------- H-R6-01a：刪前讀取失敗時零刪除 ----------
{
  const modeState = { blocked: false, failReadCount: 0 };
  const mode = () => modeState;
  const built = buildContext(mode);
  const { el, storage } = built;
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  await clickFav(built, "shop-003");
  await clickFav(built, "shop-001"); // 第二次寫入才輪轉備份
  check("H-R6-01a 前置：主檔與備份皆存在", storage._data.has(MAIN) && storage._data.has(BACKUP));
  modeState.failReadCount = 99; // 之後所有讀取皆拋錯
  el("reset-btn").click();
  await sleep(150);
  check("H-R6-01a：刪前讀取失敗時主檔仍在", storage._data.has(MAIN) && readMain(storage).favorites.includes("shop-003"), storage._data.get(MAIN) || "no main");
  check("H-R6-01a：刪前讀取失敗時備份仍在", storage._data.has(BACKUP));
  check("H-R6-01a：訊息說未刪除任何進度、不宣稱已清除", el("save-msg").textContent.includes("未刪除任何進度") && !el("save-msg").textContent.includes("已清除全部進度"), el("save-msg").textContent);
  modeState.failReadCount = 0;
}

// ---------- H-R6-01b：主檔刪後讀回失敗＝不確定，不得宣稱進度還在 ----------
{
  const modeState = { blocked: false, failReadCount: 0, failReadAfterRemoveMain: 0 };
  const mode = () => modeState;
  const built = buildContext(mode);
  const { el, storage } = built;
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  await clickFav(built, "shop-003");
  await clickFav(built, "shop-001");
  modeState.failReadAfterRemoveMain = 1; // 刪主檔後第一次讀回拋錯
  el("reset-btn").click();
  await sleep(150);
  check("H-R6-01b：主檔刪後讀回失敗時主檔確已不存在", !storage._data.has(MAIN));
  check("H-R6-01b：主檔刪後讀回失敗時備份確已不存在", !storage._data.has(BACKUP));
  check("H-R6-01b：訊息說結果無法確認、絕不說進度還在", el("save-msg").textContent.includes("無法確認") && !el("save-msg").textContent.includes("進度還在"), el("save-msg").textContent);
  check("H-R6-01b：訊息說刪除已執行", el("save-msg").textContent.includes("刪除已執行"), el("save-msg").textContent);
  check("H-R6-01b：不確定時抽卡暫停（須重新整理確認）", el("draw-btn").disabled === true, `disabled=${el("draw-btn").disabled}`);
  modeState.failReadAfterRemoveMain = 0;
  modeState.failReadCount = 0;
  // 新分頁重載：空白進度（與舊 VM 顯示一致，不再一頁有、一頁無）。
  const fresh = buildContext(() => ({}), { sharedStorage: storage });
  await waitFor(() => fresh.el("stats").textContent.includes("155 間店"));
  check("H-R6-01b：新分頁重載為空白進度", fresh.el("save-info").textContent.includes("收藏 0 間"), fresh.el("save-info").textContent.slice(0, 120));
}

// ---------- H-R6-01c：備份刪後讀回失敗＝主檔尚未刪除 ----------
{
  const modeState = { blocked: false, failReadCount: 0, failReadAfterRemoveBackup: 0 };
  const mode = () => modeState;
  const built = buildContext(mode);
  const { el, storage } = built;
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  await clickFav(built, "shop-003");
  await clickFav(built, "shop-001");
  modeState.failReadAfterRemoveBackup = 1; // 刪備份後第一次讀回拋錯
  el("reset-btn").click();
  await sleep(150);
  check("H-R6-01c：備份刪後讀回失敗時主檔未被刪除", storage._data.has(MAIN) && readMain(storage).favorites.includes("shop-003"), storage._data.get(MAIN) || "no main");
  check("H-R6-01c：訊息說無法確認且主檔尚未刪除", el("save-msg").textContent.includes("無法確認") && el("save-msg").textContent.includes("主檔尚未刪除"), el("save-msg").textContent);
  modeState.failReadAfterRemoveBackup = 0;
  modeState.failReadCount = 0;
}

// ---------- H-R6-02：清除重建（ABA）時，另一份進度不得被誤標為已備份 ----------
{
  const locks = makeSharedLocks();
  const sharedStorage = makeStorage(() => ({}));
  const A = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  const B = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  await waitFor(() => B.el("stats").textContent.includes("155 間店"));
  await clickFav(A, "shop-003"); // A 的進度：revision 1、003
  const saveIdA = readMain(sharedStorage).saveId;
  check("H-R6-02 前置：A 進度 revision 1、收藏 003", readMain(sharedStorage).revision === 1 && readMain(sharedStorage).favorites.includes("shop-003"));
  // 快照下載與標記日期之間，B 清除並重建（revision 又回到 1、收藏 002）。
  // 以 Blob 建立為交錯點：A 下載當下同步觸發 B 的清除＋收藏，兩者排在 A 的
  // 標記日期交易之前（共用鎖 FIFO）。
  A.setBlobHook(() => {
    B.el("reset-btn").click();
    dispatchFav(B, "shop-002");
  });
  A.el("export-btn").click();
  await sleep(400);
  A.setBlobHook(null);
  check("H-R6-02：下載檔是快照當下的 003 進度", (() => { try { return JSON.parse(A.lastBlobText).favorites.includes("shop-003"); } catch { return false; } })(), A.lastBlobText.slice(0, 120));
  check("H-R6-02：B 重建後主檔 revision 又是 1（ABA 條件成立）", readMain(sharedStorage).revision === 1 && readMain(sharedStorage).favorites.includes("shop-002"), JSON.stringify(readMain(sharedStorage)));
  check("H-R6-02：B 重建的進度換了新 saveId", readMain(sharedStorage).saveId !== saveIdA, `${readMain(sharedStorage).saveId} vs ${saveIdA}`);
  check("H-R6-02：重建的 002 進度未被誤標為已備份", !readMain(sharedStorage).lastExportedAt, `lastExportedAt=${readMain(sharedStorage).lastExportedAt}`);
  check("H-R6-02：匯出提示日期未記錄、請再匯出一次", A.el("save-msg").textContent.includes("未記錄"), A.el("save-msg").textContent);
}

// ---------- M-R6-01：另一頁已清除、事件尚未送達時，不得下載已清除的舊進度 ----------
{
  const locks = makeSharedLocks();
  const sharedStorage = makeStorage(() => ({}));
  const A = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  const B = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  await waitFor(() => B.el("stats").textContent.includes("155 間店"));
  await clickFav(A, "shop-003");
  B.dispatchWindow("storage", { key: MAIN }); // B 收到事件、載入 003 進度
  await sleep(50);
  A.el("reset-btn").click(); // A 清除；B 尚未收到事件
  await sleep(150);
  check("M-R6-01 前置：主檔已被 A 清除", !sharedStorage._data.has(MAIN));
  B.el("export-btn").click(); // B 未收到清除事件就匯出
  await sleep(150);
  check("M-R6-01：已清除的舊進度不得下載", B.lastBlobText === "", B.lastBlobText.slice(0, 120));
  check("M-R6-01：匯出失敗並說明進度已被清除", B.el("save-msg").textContent.includes("匯出失敗") && B.el("save-msg").textContent.includes("清除"), B.el("save-msg").textContent);
  // 同步後再匯出：空白進度可以匯出（報告允許的設計）。
  B.el("export-btn").click();
  await sleep(150);
  check("M-R6-01：同步後匯出空白進度是允許的", (() => { try { return JSON.parse(B.lastBlobText).favorites.length === 0; } catch { return false; } })(), B.lastBlobText.slice(0, 120));
}

// ---------- H-R6-03：舊版分頁（e4f87cd）不得破壞新版雙 ID 歷史 ----------
{
  const locks = makeSharedLocks();
  const sharedStorage = makeStorage(() => ({}));
  const A = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  // 預存合法雙 ID 午餐歷史：舊 142 與 088 各一抽（今天午餐額度已用完）。
  const today = A.ctx.taipeiToday();
  const seeded = A.ctx.defaultSave();
  seeded.revision = 5;
  seeded.draws = [
    { mealDate: today, meal: "lunch", slot: 1, shopId: "shop-142", origShopId: "shop-142", rarityAtDraw: "SSR", cityFilter: "", arrival: "12:30" },
    { mealDate: today, meal: "lunch", slot: 2, shopId: "shop-088", origShopId: "shop-088", rarityAtDraw: "SSR", cityFilter: "", arrival: "12:30" },
  ];
  const seedRes = A.ctx.persistSave(seeded);
  check("H-R6-03 前置：雙 ID 歷史寫入成功", seedRes.ok === true, JSON.stringify(seedRes));
  check("H-R6-03 前置：主檔保留兩筆、原始 ID 各異", readMain(sharedStorage).draws.length === 2
    && readMain(sharedStorage).draws.map((d) => d.shopId).sort().join(",") === "shop-088,shop-142", JSON.stringify(readMain(sharedStorage).draws));
  const B = buildContext(() => ({}), { sharedStorage, sharedLocks: locks, appJs: oldAppJs });
  await waitFor(() => B.el("stats").textContent.includes("155 間店"));
  await clickFav(A, "shop-001"); // A（新版）寫入，rev 7
  check("H-R6-03 前置：A 新版寫入後仍是兩筆", readMain(sharedStorage).draws.length === 2, JSON.stringify(readMain(sharedStorage).draws));
  B.dispatchWindow("storage", { key: MAIN }); // B（舊版）收到新版主檔
  await sleep(50);
  // 舊版分頁看到午餐額度：兩筆都算數，不得釋出。
  B.mealBtns[1].click();
  await sleep(50);
  check("H-R6-03：舊版分頁也認得午餐已抽滿（0 次）", B.el("draw-status").textContent.includes("還能抽 0 次"), B.el("draw-status").textContent);
  await clickFav(B, "shop-002"); // B（舊版）收藏：寫回不得破壞歷史
  await sleep(100);
  const main = readMain(sharedStorage);
  check("H-R6-03：舊版寫回後雙 ID 歷史仍是兩筆", main.draws.length === 2, JSON.stringify(main.draws));
  check("H-R6-03：舊版寫回後原始 ID 仍是 142／088", main.draws.map((d) => d.origShopId || d.shopId).sort().join(",") === "shop-088,shop-142", JSON.stringify(main.draws));
  check("H-R6-03：舊版收藏未寫入（寫回被拒、須重新載入）", !main.favorites.includes("shop-002") && main.favorites.includes("shop-001"), JSON.stringify(main.favorites));
  check("H-R6-03：舊版分頁顯示寫入失敗、不是成功", B.el("save-msg").textContent.includes("失敗"), B.el("save-msg").textContent);
  // A 再抽午餐：額度仍是 0，不得多抽一張。
  A.mealBtns[1].click();
  await sleep(50);
  A.el("draw-btn").click();
  await sleep(150);
  check("H-R6-03：A 午餐仍無額外抽卡", readMain(sharedStorage).draws.length === 2, JSON.stringify(readMain(sharedStorage).draws));
}

// ---------- H-R6-03 對照：兩個新版分頁共存時，舊版被拒的操作在新版可成功 ----------
{
  const locks = makeSharedLocks();
  const sharedStorage = makeStorage(() => ({}));
  const A = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  const today = A.ctx.taipeiToday();
  const seeded = A.ctx.defaultSave();
  seeded.revision = 5;
  seeded.draws = [
    { mealDate: today, meal: "lunch", slot: 1, shopId: "shop-142", origShopId: "shop-142", rarityAtDraw: "SSR", cityFilter: "", arrival: "12:30" },
    { mealDate: today, meal: "lunch", slot: 2, shopId: "shop-088", origShopId: "shop-088", rarityAtDraw: "SSR", cityFilter: "", arrival: "12:30" },
  ];
  A.ctx.persistSave(seeded);
  const B = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  await waitFor(() => B.el("stats").textContent.includes("155 間店"));
  await clickFav(B, "shop-002");
  check("H-R6-03 對照：新版分頁收藏成功且雙 ID 歷史完整", readMain(sharedStorage).favorites.includes("shop-002") && readMain(sharedStorage).draws.length === 2, JSON.stringify(readMain(sharedStorage)));
}

// ---------- 空進度匯出不得被誤判為 export-stale ----------
{
  const built = buildContext(() => ({}));
  const { el, storage } = built;
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  el("export-btn").click();
  await sleep(150);
  check("空進度匯出成功（無誤判 stale）", el("save-msg").textContent.includes("已匯出存檔"), el("save-msg").textContent);
  check("空進度匯出有標記日期", !!readMain(storage).lastExportedAt, storage._data.get(MAIN) || "no main");
}

// ---------- M-R7-01：跨頁清除後，本頁重建出內容相同的進度也不得復用舊 saveId ----------
{
  const locks = makeSharedLocks();
  const sharedStorage = makeStorage(() => ({}));
  const A = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  const B = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  const C = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  await waitFor(() => B.el("stats").textContent.includes("155 間店"));
  await waitFor(() => C.el("stats").textContent.includes("155 間店"));
  await clickFav(A, "shop-003"); // 進度 X：revision 1、收藏 003
  const saveIdX = readMain(sharedStorage).saveId;
  B.dispatchWindow("storage", { key: MAIN });
  C.dispatchWindow("storage", { key: MAIN });
  await sleep(50);
  // C 匯出當下，B 清除並重建出內容完全相同的進度（同樣 revision 1、收藏 003）。
  C.setBlobHook(() => {
    B.el("reset-btn").click();
    dispatchFav(B, "shop-003");
  });
  C.el("export-btn").click();
  await sleep(400);
  C.setBlobHook(null);
  const main = readMain(sharedStorage);
  check("M-R7-01：重建的相同內容進度換了新 saveId", main.saveId !== saveIdX, `${main.saveId} vs ${saveIdX}`);
  check("M-R7-01：重建後內容與快照相同（ABA 條件成立）", main.revision === 1 && main.favorites.join(",") === "shop-003", JSON.stringify(main));
  check("M-R7-01：相同內容重建也不得被誤標為已備份", !main.lastExportedAt, `lastExportedAt=${main.lastExportedAt}`);
  check("M-R7-01：匯出提示日期未記錄", C.el("save-msg").textContent.includes("未記錄"), C.el("save-msg").textContent);
}

// ---------- M-R7-02：匯出檔超過匯入上限時，不得宣稱可匯入、不得標記日期 ----------
{
  const LIMIT = 5 * 1024 * 1024;
  const enc = new TextEncoder();
  const makeOversizedSave = (overBy) => {
    const base = { schemaVersion: 2, revision: 1, updatedAt: "2026-12-13T00:00:00.000Z", favorites: [""], collections: {}, pity: { breakfast: 0, lunch: 0, dinner: 0 }, draws: [], lastExportedAt: null, saveId: "00000000-0000-4000-8000-000000000000" };
    const pad = LIMIT - enc.encode(JSON.stringify(base)).length + overBy;
    base.favorites = ["x".repeat(Math.max(0, pad))];
    return JSON.stringify(base);
  };
  // 超限：下載照常（搶救用），但明示無法匯入、日期未記錄。
  {
    const storage = makeStorage(() => ({}));
    storage._data.set(MAIN, makeOversizedSave(100));
    const built = buildContext(() => ({}), { sharedStorage: storage });
    const { el } = built;
    await waitFor(() => el("stats").textContent.includes("155 間店"));
    el("export-btn").click();
    await sleep(200);
    check("M-R7-02：超限匯出仍有下載（搶救用）", enc.encode(built.lastBlobText).length > LIMIT, `bytes=${enc.encode(built.lastBlobText).length}`);
    check("M-R7-02：超限匯出明示無法匯入", el("save-msg").textContent.includes("超過可匯入上限") && el("save-msg").textContent.includes("無法直接匯入"), el("save-msg").textContent);
    check("M-R7-02：超限匯出不標記日期", !readMain(storage).lastExportedAt, `lastExportedAt=${readMain(storage).lastExportedAt}`);
  }
  // 未超限：正常匯出、可匯入、標記日期。
  {
    const storage = makeStorage(() => ({}));
    storage._data.set(MAIN, makeOversizedSave(-1000));
    const built = buildContext(() => ({}), { sharedStorage: storage });
    const { el } = built;
    await waitFor(() => el("stats").textContent.includes("155 間店"));
    el("export-btn").click();
    await sleep(200);
    check("M-R7-02：未超限匯出成功且可匯入", el("save-msg").textContent.includes("已匯出存檔") && el("save-msg").textContent.includes("可以匯入"), el("save-msg").textContent);
    check("M-R7-02：未超限匯出有標記日期", !!readMain(storage).lastExportedAt, `lastExportedAt=${readMain(storage).lastExportedAt}`);
  }
  // 匯入：正規化後（補正式 UUID＋首次匯出日期）會超限的檔案不得匯入。
  {
    const storage = makeStorage(() => ({}));
    const built = buildContext(() => ({}), { sharedStorage: storage });
    const { el } = built;
    await waitFor(() => el("stats").textContent.includes("155 間店"));
    const base = { schemaVersion: 2, revision: 1, updatedAt: "2026-12-13T00:00:00.000Z", favorites: [""], collections: {}, pity: { breakfast: 0, lunch: 0, dinner: 0 }, draws: [], lastExportedAt: null };
    const pad = LIMIT - enc.encode(JSON.stringify(base)).length - 30; // 無 saveId：補 UUID ＋21、加日期 ＋22 → 超限
    base.favorites = ["x".repeat(Math.max(0, pad))];
    const data = JSON.stringify(base);
    const fileEl = el("import-file");
    fileEl.files = [{ size: enc.encode(data).length, data }];
    fileEl.dispatch("change", { target: fileEl });
    await sleep(200);
    check("M-R7-02：正規化後超限的匯入被拒絕", el("save-msg").textContent.includes("超過可匯入上限") && el("save-msg").textContent.includes("沒有覆蓋現有進度"), el("save-msg").textContent);
    check("M-R7-02：被拒的匯入未寫入主檔", !storage._data.has(MAIN));
  }
}

// ---------- M-R7-01 殘留：清除後匯入舊備份，不得恢復舊世代 ID ----------
{
  const locks = makeSharedLocks();
  const sharedStorage = makeStorage(() => ({}));
  const A = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  const B = buildContext(() => ({}), { sharedStorage, sharedLocks: locks });
  await waitFor(() => A.el("stats").textContent.includes("155 間店"));
  await waitFor(() => B.el("stats").textContent.includes("155 間店"));
  await clickFav(A, "shop-003"); // 進度 X：revision 1、收藏 003
  const saveIdX = readMain(sharedStorage).saveId;
  A.el("export-btn").click(); // 正常匯出，保存 rev 1 備份（ID X、日期 null）
  await sleep(200);
  const backupText = A.lastBlobText;
  check("M-R7-01r 前置：備份檔是 rev 1、ID X、日期 null", (() => { try { const d = JSON.parse(backupText); return d.revision === 1 && d.saveId === saveIdX && d.lastExportedAt === null; } catch { return false; } })(), backupText.slice(0, 120));
  B.dispatchWindow("storage", { key: MAIN });
  await sleep(50);
  B.el("reset-btn").click(); // B 清除
  await sleep(150);
  A.dispatchWindow("storage", { key: MAIN }); // A 收到清除事件、同步為空白
  await sleep(50);
  const fileEl = A.el("import-file");
  fileEl.files = [{ size: new TextEncoder().encode(backupText).length, data: backupText }];
  fileEl.dispatch("change", { target: fileEl }); // A 匯入舊備份重建進度
  await sleep(200);
  const main = readMain(sharedStorage);
  check("M-R7-01r：匯入舊備份成功、內容回來了", A.el("save-msg").textContent.includes("匯入成功") && main.favorites.includes("shop-003"), A.el("save-msg").textContent);
  check("M-R7-01r：匯入後進度換了新世代 ID（舊 ID 不復活）", main.saveId !== saveIdX, `${main.saveId} vs ${saveIdX}`);
  check("M-R7-01r：舊快照的三重比對必有一項失配（saveId 不同）", main.saveId !== saveIdX, `snapshotSaveId=${saveIdX} freshSaveId=${main.saveId}`);
}

// ---------- M-R7-02 殘留 A：接近 5 MiB 的真實下載檔必須能往返 ----------
{
  const LIMIT = 5 * 1024 * 1024;
  const enc = new TextEncoder();
  const makeSave = (revision, targetBytes, opts = {}) => {
    const base = {
      schemaVersion: 2, revision, updatedAt: opts.updatedAt ?? "2026-12-13T00:00:00.000Z",
      favorites: [""], collections: {}, pity: { breakfast: 0, lunch: 0, dinner: 0 }, draws: [],
      lastExportedAt: opts.dateNull === false ? "2026-12-13T00:00:00.000Z" : null,
      saveId: opts.saveId ?? "00000000-0000-4000-8000-000000000000",
    };
    const pad = targetBytes - enc.encode(JSON.stringify(base)).length;
    base.favorites = ["x".repeat(Math.max(0, pad))];
    return JSON.stringify(base);
  };
  const dispatchImport = (built, data) => {
    const fileEl = built.el("import-file");
    fileEl.files = [{ size: enc.encode(data).length, data }];
    fileEl.dispatch("change", { target: fileEl });
  };
  // 5,242,857 bytes、rev 9、日期 null：匯入→匯出→另一分頁重新匯入，全程成功。
  {
    const source = makeSave(9, 5242857);
    check("M-R7-02r 前置：來源檔正好 5,242,857 bytes", enc.encode(source).length === 5242857, `bytes=${enc.encode(source).length}`);
    const T1 = buildContext(() => ({}));
    await waitFor(() => T1.el("stats").textContent.includes("155 間店"));
    dispatchImport(T1, source);
    await sleep(200);
    check("M-R7-02r：邊界檔匯入成功", T1.el("save-msg").textContent.includes("匯入成功"), T1.el("save-msg").textContent);
    check("M-R7-02r：匯入後 revision 9→10", readMain(T1.storage).revision === 10, `rev=${readMain(T1.storage).revision}`);
    T1.el("export-btn").click();
    await sleep(200);
    check("M-R7-02r：匯出下載檔 5,242,858 bytes", enc.encode(T1.lastBlobText).length === 5242858, `bytes=${enc.encode(T1.lastBlobText).length}`);
    check("M-R7-02r：匯出宣稱可匯入且有標記日期", T1.el("save-msg").textContent.includes("可以匯入") && !!readMain(T1.storage).lastExportedAt, T1.el("save-msg").textContent);
    const T2 = buildContext(() => ({}));
    await waitFor(() => T2.el("stats").textContent.includes("155 間店"));
    dispatchImport(T2, T1.lastBlobText);
    await sleep(200);
    check("M-R7-02r：下載檔在另一分頁重新匯入成功（往返成立）", T2.el("save-msg").textContent.includes("匯入成功"), T2.el("save-msg").textContent);
  }
  // 5,242,858 bytes、rev 9、日期 null：重新匯入會超限，匯入端直接拒絕。
  {
    const source = makeSave(9, 5242858);
    const T1 = buildContext(() => ({}));
    await waitFor(() => T1.el("stats").textContent.includes("155 間店"));
    dispatchImport(T1, source);
    await sleep(200);
    check("M-R7-02r：多 1 byte 的邊界檔匯入被拒絕（判定一致）", T1.el("save-msg").textContent.includes("超過可匯入上限"), T1.el("save-msg").textContent);
    check("M-R7-02r：被拒的匯入未寫入主檔", !T1.storage._data.has(MAIN));
  }
}

// ---------- M-R7-02 殘留 B：revision 進位與 updatedAt 正規化都要算進持久化大小 ----------
{
  const LIMIT = 5 * 1024 * 1024;
  const enc = new TextEncoder();
  const makeSave = (revision, targetBytes, opts = {}) => {
    const base = {
      schemaVersion: 2, revision, updatedAt: opts.updatedAt ?? "2026-12-13T00:00:00.000Z",
      favorites: [""], collections: {}, pity: { breakfast: 0, lunch: 0, dinner: 0 }, draws: [],
      lastExportedAt: opts.dateNull === false ? "2026-12-13T00:00:00.000Z" : null,
      saveId: opts.saveId ?? "00000000-0000-4000-8000-000000000000",
    };
    const pad = targetBytes - enc.encode(JSON.stringify(base)).length;
    base.favorites = ["x".repeat(Math.max(0, pad))];
    return JSON.stringify(base);
  };
  const dispatchImport = (built, data) => {
    const fileEl = built.el("import-file");
    fileEl.files = [{ size: enc.encode(data).length, data }];
    fileEl.dispatch("change", { target: fileEl });
  };
  // 現有主檔 rev 99，匯入檔 rev 1、日期已設、5,242,879 bytes：
  // 實際寫入 rev 變 100（＋2 bytes）→ 5,242,881 超限，必須拒絕。
  {
    const storage = makeStorage(() => ({}));
    storage._data.set(MAIN, makeSave(99, 300, { dateNull: false }));
    const built = buildContext(() => ({}), { sharedStorage: storage });
    const { el } = built;
    await waitFor(() => el("stats").textContent.includes("155 間店"));
    dispatchImport(built, makeSave(1, LIMIT - 1, { dateNull: false }));
    await sleep(200);
    check("M-R7-02rB：rev 99→100 進位使實際大小超限，匯入被拒絕", el("save-msg").textContent.includes("超過可匯入上限"), el("save-msg").textContent);
    check("M-R7-02rB：被拒的匯入保留原主檔 rev 99", readMain(storage).revision === 99, `rev=${readMain(storage).revision}`);
  }
  // 同條件但小 2 bytes：實際 5,242,880 正好達上限，應接受。
  {
    const storage = makeStorage(() => ({}));
    storage._data.set(MAIN, makeSave(99, 300, { dateNull: false }));
    const built = buildContext(() => ({}), { sharedStorage: storage });
    const { el } = built;
    await waitFor(() => el("stats").textContent.includes("155 間店"));
    dispatchImport(built, makeSave(1, LIMIT - 2, { dateNull: false }));
    await sleep(200);
    check("M-R7-02rB：正好達上限的匯入被接受", el("save-msg").textContent.includes("匯入成功"), el("save-msg").textContent);
    check("M-R7-02rB：接受後實際主檔正好 5,242,880 bytes", enc.encode(storage._data.get(MAIN)).length === LIMIT, `bytes=${enc.encode(storage._data.get(MAIN)).length}`);
  }
  // updatedAt 為空字串：持久化必改寫成 24 字元 ISO 日期（＋24），舊估算會放行。
  {
    const built = buildContext(() => ({}));
    const { el, storage } = built;
    await waitFor(() => el("stats").textContent.includes("155 間店"));
    dispatchImport(built, makeSave(1, LIMIT - 30, { updatedAt: "" }));
    await sleep(200);
    check("M-R7-02rB：updatedAt 空字串正規化後超限，匯入被拒絕", el("save-msg").textContent.includes("超過可匯入上限"), el("save-msg").textContent);
    check("M-R7-02rB：被拒的匯入未寫入主檔", !storage._data.has(MAIN));
  }
}

console.log(`\n${pass} 通過，${fail} 失敗`);
process.exit(fail ? 1 : 0);
