/* 七個在地食謎。店名與推薦菜用當版目錄，不改抽卡、收藏或備份。 */
(() => {
  "use strict";
  const week = [
    { shop:"shop-034", art:"breakfast", answer:"粉漿蛋餅", others:["飯糰","小籠包"],
      clue:"不是把現成餅皮往鍋裡放，而是倒上粉漿，等邊緣熟了再裹蛋。是哪道早餐？",
      hint:"第一個字就是那鍋粉漿的「粉」。", dish:"粉漿蛋餅" },
    { shop:"shop-141", art:"noodles", answer:"海鮮芋頭米粉湯", others:["貢丸米粉湯","鴨肉炒米粉"],
      clue:"小禾在東門市場找到一碗：細細的米粉、海鮮，湯裡還藏著一塊鬆綿的紫色根莖。是哪一道？",
      hint:"那塊鬆綿的，是芋頭。", dish:"海鮮芋頭米粉湯" },
    { shop:"shop-005", art:"tasting", answer:"包餡魚丸", others:["紅糟肉圓","手工蒸餃"],
      clue:"第一口吃到彈牙的魚漿，再咬下去才發現裡面還有餡。是哪一道？",
      hint:"這道菜看起來像一顆丸子；魚漿包住餡。", dish:"包餡魚丸" },
    { shop:"shop-022", art:"rice", answer:"鴨香飯加半熟蛋", others:["滷肉飯加豆干","雞肉飯加荷包蛋"],
      clue:"廟口的一碗飯，主角不是雞肉。把上面的蛋戳開，蛋黃會順著飯粒流下去。是哪一道？",
      hint:"這家店的卡片把鴨香飯搭半熟蛋列在必點第一項。", dish:"鴨香飯加半熟蛋" },
    { shop:"shop-140", art:"snacks", answer:"肉圓", others:["水晶餃","湯圓"],
      clue:"小禾點了一顆有嚼勁的半透明外皮，剪開裡頭有鹹肉餡；店家還推薦搭貢丸湯。是哪一道？",
      hint:"店名裡也有同一道菜。外皮晶亮，裡面是鹹肉餡，不是湯圓。", dish:"肉圓" },
    { shop:"shop-114", art:"tasting", answer:"麻香鹽酥雞", others:["炙烤雞串","剝皮辣椒雞湯"],
      clue:"在竹北拿到熱騰騰的紙袋：切成小塊、炸得酥脆，這一家的必點清單特別寫了麻香。是哪一道？",
      hint:"沒有竹籤，也沒有湯，是台式鹹酥攤常見的雞肉。", dish:"麻香鹽酥雞" },
    { shop:"shop-072", art:"ramen", answer:"泡系雞白湯拉麵", others:["清燉牛肉麵","麻醬乾麵"],
      clue:"這一碗的湯是用雞做的，白白的表面像披了一層細泡。是哪一道？",
      hint:"店家還有「炎泡系」和「山泡系」兩款。", dish:"泡系雞白湯拉麵" },
  ];
  const panel = document.getElementById("food-riddle");
  if (!panel || typeof taipeiToday !== "function") return;
  const get = (id) => document.getElementById("riddle-" + id);
  const key = "hsinchu-food-guide:food-riddle";
  const albumKey = key + ":album";
  const weekdayNames = ["週日", "週一", "週二", "週三", "週四", "週五", "週六"];
  let day = "", item = null, solved = false;
  const collected = new Set();
  function mergeAlbum() {
    try {
      const saved = JSON.parse(localStorage.getItem(albumKey) || "[]");
      if (Array.isArray(saved)) for (const entry of week) {
        if (saved.includes(entry.shop)) collected.add(entry.shop);
      }
      // The previous version remembered only the last solved day.
      const oldDate = localStorage.getItem(key) || "";
      if (/^\d{4}-\d{2}-\d{2}$/.test(oldDate) && oldDate <= day) {
        const oldEntry = week[new Date(oldDate + "T00:00:00Z").getUTCDay()];
        if (oldEntry) collected.add(oldEntry.shop);
      }
    } catch (_) { /* food riddles still play without local storage */ }
  }
  function renderAlbum() {
    get("album-count").textContent = `${collected.size} / ${week.length}`;
    get("album-prize").hidden = collected.size !== week.length;
    get("album-slots").replaceChildren(...[1, 2, 3, 4, 5, 6, 0].map((i) => {
      const entry = week[i];
      const found = collected.has(entry.shop);
      const slot = document.createElement("li");
      const dayName = document.createElement("small");
      dayName.textContent = weekdayNames[i];
      slot.append(dayName);
      if (found) {
        slot.className = "is-found";
        const art = document.createElement("img");
        art.src = "images/gacha/rewards/" + entry.art + ".webp";
        art.alt = "";
        art.width = 64;
        art.height = 48;
        art.loading = "lazy";
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = entry.answer;
        button.dataset.action = "shop-detail";
        button.dataset.shop = entry.shop;
        button.disabled = !shopById.has(entry.shop);
        slot.append(art, button);
      } else {
        const mark = document.createElement("span");
        mark.textContent = "待解";
        slot.append(mark);
      }
      return slot;
    }));
  }
  function showReward() {
    get("tagline").textContent = "今天已解開・明天再來";
    get("reward").hidden = false;
    get("answer").textContent = item.answer;
    get("art").src = "images/gacha/rewards/" + item.art + ".webp";
    const shop = shopById.get(item.shop);
    get("taste").textContent = shop
      ? `小禾這一站：${shop.name}。卡片推薦 ${item.dish}。`
      : "小禾還會帶你猜下一道。明天見！";
    get("shop").dataset.shop = item.shop;
    get("shop").hidden = !shop;
    get("hint").hidden = true;
    get("extra").hidden = true;
    get("hint").setAttribute("aria-expanded", "false");
    for (const button of get("options").children) {
      button.setAttribute("aria-disabled", "true");
      button.classList.toggle("is-answer", button.textContent === item.answer);
    }
  }
  function refresh() {
    const date = taipeiToday();
    if (date === day) {
      if (get("album").open && get("album-slots").querySelector("button:disabled")) renderAlbum();
      if (solved && get("shop").hidden && shopById.has(item.shop)) showReward();
      return;
    }
    day = date;
    const dateMs = Date.parse(date + "T00:00:00Z");
    const weekday = new Date(dateMs).getUTCDay();
    item = week[weekday];
    const offset = Math.floor(dateMs / 86400000) % 3;
    const answers = [item.answer, ...item.others];
    const rotated = [...answers.slice(offset), ...answers.slice(0, offset)];
    let stored;
    try { stored = localStorage.getItem(key); } catch (_) { /* private mode still plays */ }
    solved = stored === day;
    mergeAlbum();
    renderAlbum();
    get("tagline").textContent = "猜一道菜，不耗抽數";
    get("clue").textContent = item.clue;
    get("extra").textContent = item.hint;
    get("extra").hidden = true;
    get("hint").hidden = false;
    get("hint").textContent = "小禾，給我提示";
    get("hint").setAttribute("aria-expanded", "false");
    get("feedback").textContent = "";
    get("reward").hidden = true;
    get("options").replaceChildren(...rotated.map((label) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      return button;
    }));
    if (solved) showReward();
    panel.hidden = false;
  }
  get("hint").addEventListener("click", () => {
    refresh();
    if (solved) return;
    const extra = get("extra");
    extra.hidden = !extra.hidden;
    get("hint").setAttribute("aria-expanded", String(!extra.hidden));
    get("hint").textContent = extra.hidden ? "小禾，給我提示" : "收起提示";
  });
  get("options").addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button || button.getAttribute("aria-disabled") === "true" || !get("options").contains(button)) return;
    refresh();
    if (solved || !button.isConnected) return;
    if (button.textContent !== item.answer) {
      button.classList.add("is-miss");
      button.setAttribute("aria-disabled", "true");
      get("feedback").textContent = `不是「${button.textContent}」。可以看小禾的提示，再猜一次。`;
      return;
    }
    solved = true;
    mergeAlbum();
    const first = !collected.has(item.shop);
    collected.add(item.shop);
    try {
      localStorage.setItem(albumKey, JSON.stringify([...collected]));
      localStorage.setItem(key, day);
    } catch (_) { /* current tab still keeps answer */ }
    renderAlbum();
    showReward();
    get("feedback").textContent = `答對了！是「${item.answer}」。${first ? "新菜頁已收進七味食謎帖。" : "這一味已在七味食謎帖裡。"}`;
  });
  get("album").addEventListener("toggle", () => {
    if (!get("album").open) return;
    mergeAlbum();
    renderAlbum();
  });
  window.addEventListener("storage", (event) => {
    if (event.key !== albumKey && event.key !== key) return;
    mergeAlbum();
    if (event.key === key && event.newValue === day && !solved) {
      solved = true;
      showReward();
    }
    renderAlbum();
  });
  panel.addEventListener("toggle", refresh);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
  setInterval(() => { if (!document.hidden) refresh(); }, 30000);
  refresh();
})();
