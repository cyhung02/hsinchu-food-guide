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

/* 簡易共用 Web Locks（跨 context 的 FIFO 互斥鎖，與 batch4 測試同一份邏輯）：
 * 第五批起 app.js 要求寫入走 Web Locks，無鎖環境寫入一律拒絕，
 * 故測試 harness 預設提供鎖，模擬現代瀏覽器。 */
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
    AbortSignal: globalThis.AbortSignal,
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
    matchMedia: (q) => {
      const m = { matches: String(q).includes("no-preference"), _ls: [],
        addEventListener(t, fn) { this._ls.push(fn); },
        addListener(fn) { this._ls.push(fn); },
        _fire(matches) { this.matches = matches; for (const fn of this._ls) fn({ matches }); } };
      (globalThis.__mqs ??= []).push(m);
      return m;
    },
    addEventListener: (t, fn) => { (winListeners[t] ??= []).push(fn); },
    dispatchWindow: (type, ev) => { for (const fn of winListeners[type] || []) fn(ev); },
  };
  sandbox.window = sandbox;
  sandbox.URL.createObjectURL = () => "blob:test";
  sandbox.URL.revokeObjectURL = () => {};
  sandbox.document.defaultView = sandbox;
  sandbox.navigator = { locks: makeSharedLocks() };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(appJs, ctx, { filename: "app.js" });
  return { ctx, el, tabs, panels, storage, docListeners, dispatchWindow: sandbox.dispatchWindow, get markerCount() { return markerCount; }, markers, get lastBlobText() { return lastBlobText; }, sandbox };
}

async function waitFor(fn, timeoutMs = 5000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) { if (fn()) return true; await sleep(50); }
  return false;
}

// ---------- 主流程：正常 localStorage ----------

// ---------- 背景分頁、切餐別退出路徑 ----------
{
  const mode = () => ({});
  const built = buildContext(mode);
  const { el, sandbox } = built;
  await waitFor(() => el("stats").textContent.includes("155 間店"));
  const doc = sandbox.document;
  // 背景分頁
  el("draw-btn").click();
  await sleep(50);
  check("背景分頁前在揭曉中", el("draw-result").innerHTML.includes("draw-stage is-playing"));
  doc.hidden = true;
  doc.dispatch("visibilitychange", {});
  await sleep(20);
  check("切到背景分頁立即揭曉", el("draw-result").innerHTML.includes("reveal-banner"), el("draw-result").innerHTML.slice(0, 200));
  doc.hidden = false;
  doc.dispatch("visibilitychange", {});
  // 切餐別（第二抽：早餐還有一次機會）
  el("draw-btn").click();
  await sleep(50);
  check("切餐別前在揭曉中", el("draw-result").innerHTML.includes("draw-stage is-playing"));
  const mealBtns = doc.querySelectorAll(".meal-btn");
  mealBtns[2].click(); // 晚餐
  await sleep(20);
  check("切餐別後舊揭曉完成", el("draw-result").innerHTML.includes("reveal-banner"), el("draw-result").innerHTML.slice(0, 200));
  check("切餐別後狀態切到晚餐", el("draw-status").textContent.includes("晚餐"), el("draw-status").textContent);
  // 舊計時器不應再干擾：等超過 R 時長，結果仍在、沒有重複揭曉
  await sleep(600);
  check("舊計時器未重複觸發", el("draw-result").innerHTML.includes("reveal-banner") && !el("draw-result").innerHTML.includes("draw-stage is-playing"));
}

console.log(`\n結果：${pass} 通過，${fail} 失敗`);
process.exit(fail ? 1 : 0);
