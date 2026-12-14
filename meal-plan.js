/* 餐單只記今天「想吃」的選擇，不是訂位、到訪紀錄、收藏或抽卡。 */
(() => {
  "use strict";
  const home = document.getElementById("meal-plan-home");
  const menu = document.getElementById("meal-plan-draw");
  const result = document.getElementById("draw-result");
  const history = document.getElementById("draw-history");
  if (!home || !menu || !result || !history || typeof taipeiToday !== "function") return;
  const key = "hsinchu-food-guide:meal-plan";
  let fallback = null, canPersist = true, previous = "";
  function current() {
    const day = taipeiToday();
    const choices = save.draws.filter(({ mealDate, meal, shopId }) =>
      mealDate === day && MEALS_LIST.includes(meal) && shopById.has(canonicalShopId(shopId)));
    let stored = fallback;
    if (canPersist) {
      try { stored = JSON.parse(localStorage.getItem(key)); } catch (_) { /* retain current tab if needed */ }
    }
    const wanted = stored?.day === day && stored?.saveId === save.saveId ? stored.picks : null;
    const picks = Object.fromEntries(MEALS_LIST.flatMap((meal) => {
      const hit = choices.find((d) => d.meal === meal && candidateId(d) === wanted?.[meal]);
      return hit ? [[meal, hit]] : [];
    }));
    return { day, choices, picks };
  }
  function candidateId(d) { return `${d.slot}:${canonicalShopId(d.shopId)}`; }
  function heading(id, title, note) {
    return `<div class="meal-plan-head"><span aria-hidden="true">✦</span><div><h3 id="${id}">${title}</h3><p>${note}</p></div></div>`;
  }
  function actions(draw, chosen, reveal = false) {
    const shop = shopById.get(canonicalShopId(draw.shopId));
    const same = chosen && candidateId(draw) === candidateId(chosen);
    const label = same ? "取消這餐安排" : chosen ? "改成這家" : "排進今日餐單";
    return `<button type="button" class="meal-plan-pick${same ? " is-chosen" : ""}" aria-label="${label}：${esc(shop.name)}"
      data-meal-pick="${draw.meal}" data-meal-choice="${esc(candidateId(draw))}">${reveal && same ? "已排進餐單・取消安排" : label}</button>`;
  }
  function decorateResult(state) {
    const body = result.querySelector(".reward-result");
    if (!body) return;
    const toolRow = body.querySelector(".reward-tools");
    const rawId = toolRow?.querySelector("[data-fav]")?.dataset.fav;
    const draw = rawId && [...state.choices].reverse().find((d) => canonicalShopId(d.shopId) === rawId);
    let holder = body.querySelector(".meal-plan-reveal");
    if (!draw || !toolRow) { holder?.remove(); return; }
    if (!holder) {
      holder = document.createElement("div");
      holder.className = "meal-plan-reveal";
      toolRow.before(holder);
    }
    const html = actions(draw, state.picks[draw.meal], true);
    if (holder.dataset.markup !== html) {
      holder.dataset.markup = html;
      holder.innerHTML = html;
    }
  }
  function render() {
    const state = current();
    const signature = JSON.stringify([state.day, state.choices, state.picks, canPersist]);
    if (signature !== previous) {
      previous = signature;
      const picked = MEALS_LIST.map((meal) => state.picks[meal]).filter(Boolean);
      home.hidden = !picked.length;
      const status = canPersist ? "從已抽到的店選一間；每餐可換、可取消。" : "無法保存餐單，選擇只留在目前分頁。";
      home.innerHTML = picked.length ? heading("meal-plan-home-title", "今日餐單", "今天想吃的店，不是已到訪紀錄。")
        + '<ul class="meal-plan-list">' + picked.map((d) => {
          const shop = shopById.get(canonicalShopId(d.shopId));
          const ts = /^\d\d:\d\d$/.test(d.arrival || "") ? ` · ${esc(d.arrival)}` : "";
          return `<li><div><small>${MEALS[d.meal].label}${ts}</small><strong>${esc(shop.name)}</strong></div>
             <a href="${esc(directionsUrl(shop))}" target="_blank" rel="noopener" aria-label="導航到${esc(shop.name)}">導航 ↗</a></li>`;
        }).join("") + '</ul><button type="button" class="meal-plan-manage">調整餐單</button>' : "";
      menu.hidden = !state.choices.length;
      menu.innerHTML = state.choices.length ? heading("meal-plan-draw-title", "今天吃哪家？", status)
        + MEALS_LIST.map((meal) => {
          const group = state.choices.filter((d) => d.meal === meal);
          if (!group.length) return "";
          return `<div class="meal-plan-group"><h4>${MEALS[meal].label}</h4><ul class="meal-plan-list">${group.map((d) => {
            const shop = shopById.get(canonicalShopId(d.shopId));
            const chosen = state.picks[meal] && candidateId(state.picks[meal]) === candidateId(d);
            const time = /^\d\d:\d\d$/.test(d.arrival || "") ? `${d.arrival} 抵達` : "";
            const where = [shop.city, time].filter(Boolean).join("・");
            const dish = (shop.must_order || []).find((item) => item.trim() && !/(?:\d[\d,.]*\s*元|[＄$]|NTD\s*\d)/i.test(item));
            return `<li class="${chosen ? "is-chosen" : ""}">
              <button type="button" class="meal-plan-shop" data-action="shop-detail" data-shop="${esc(shop.id)}">
                <span class="meal-plan-still"><img src="${rewardArtFor(shop)}" alt="" width="42" height="42" loading="lazy">
                  <span>示意</span></span>
                <span class="meal-plan-shop-copy"><small>${chosen ? "已安排" : "第 " + d.slot + " 抽"}${where ? " · " + esc(where) : ""}</small>
                  <strong>${esc(shop.name)} <span aria-hidden="true">›</span></strong>
                  ${dish ? `<small>圖鑑推薦：${esc(dish)}</small>` : ""}</span>
              </button>${actions(d, state.picks[meal])}</li>`;
          }).join("")}</ul></div>`;
        }).join("") : "";
    }
    decorateResult(state);
  }

  function say(text) {
    const scene = result.closest("dialog");
    // Modal 在場時用它自己的 live region，避免朗讀器把背景當 inert。
    const el = scene?.open ? document.getElementById("meal-plan-modal-status") : document.getElementById("meal-plan-status");
    if (el) el.textContent = text;
  }
  document.addEventListener("click", (event) => {
    const jump = event.target.closest?.(".meal-plan-manage");
    if (jump) {
      if (selectTab(document.getElementById("tab-btn-draw")) === false) return;
      const target = menu.querySelector("[data-meal-pick]");
      if (target) target.focus();
      return;
    }
    const button = event.target.closest?.("[data-meal-pick]");
    if (!button || (!menu.contains(button) && !result.contains(button))) return;
    const { day, choices, picks } = current();
    const meal = button.dataset.mealPick;
    const id = button.dataset.mealChoice;
    const draw = choices.find((d) => d.meal === meal && candidateId(d) === id);
    if (!draw) { render(); return; }
    const same = picks[meal] && candidateId(picks[meal]) === id;
    const next = Object.fromEntries(Object.entries(picks).map(([m, d]) => [m, candidateId(d)]));
    if (same) delete next[meal]; else next[meal] = id;
    fallback = { day, saveId: save.saveId, picks: next };
    try { localStorage.setItem(key, JSON.stringify(fallback)); }
    catch (_) { canPersist = false; }
    const parent = menu.contains(button) ? menu : result;
    render();
    const newButton = [...parent.querySelectorAll("[data-meal-pick]")]
      .find((el) => el.dataset.mealPick === meal && el.dataset.mealChoice === id);
    newButton?.focus({ preventScroll: true });
    const shop = shopById.get(canonicalShopId(draw.shopId));
    say((same ? `已取消：${shop.name}。` : `已安排${MEALS[meal].label}：${shop.name}。`)
      + (canPersist ? "" : "只保留在目前分頁。"));
  });
  const observer = new MutationObserver(render);
  observer.observe(result, { childList: true });
  observer.observe(history, { childList: true });
  window.addEventListener("storage", (e) => { if (e.key === key || e.key === null) render(); });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) render(); });
  setInterval(() => { if (!document.hidden) render(); }, 30000);
  render();
})();
