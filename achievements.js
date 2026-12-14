/* 稱號邏輯只讀取主存檔和目錄；解鎖與保存由 app.js 的存檔交易處理。 */
(function (root) {
  "use strict";

  var DAY = 86400000;
  var grades = ["UR", "SSR", "SR", "R"];
  var levels = ["普通", "稀有", "傳說"];
  var groups = ["抽卡手氣", "圖鑑收集", "地區制霸", "吃貨毅力", "隱藏彩蛋"];
  var displayedIds = [];
  var last = null;
  var albumCity = "";
  var albumStatus = "";
  var queue = [];
  var celebrating = false;

  function record(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  function filled(value) {
    return typeof value === "string" && value.trim().length > 0;
  }

  function canonical(id) {
    return id === "shop-142" ? "shop-088" : id;
  }

  function dayNumber(date) {
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return NaN;
    var time = Date.parse(date + "T00:00:00Z");
    if (!isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date) return NaN;
    return time / DAY;
  }

  function today() {
    return Math.floor((Date.now() + 8 * 3600000) / DAY);
  }

  var PILGRIMAGE_STAMPS = 2;
  var mealKeys = ["breakfast", "lunch", "dinner"];

  // 每餐每天只蓋一次；店家日後從目錄下架，不撤回已完成的巡禮。
  // 陌生的舊餐別或未來日期不算，依台北日界。沿用已驗證的抽卡紀錄。
  function pilgrimageProgress(save, day) {
    var through = day === undefined ? today() : dayNumber(day);
    var stampsByDay = new Map();
    (save.draws || []).forEach(function (draw) {
      var when = dayNumber(draw.mealDate);
      if (!(when <= through) || mealKeys.indexOf(draw.meal) < 0) return;
      if (!stampsByDay.has(when)) stampsByDay.set(when, new Set());
      stampsByDay.get(when).add(draw.meal);
    });
    var stamped = stampsByDay.get(through) || new Set();
    var finished = 0;
    stampsByDay.forEach(function (stampSet) { if (stampSet.size >= PILGRIMAGE_STAMPS) finished++; });
    return {
      meals: mealKeys.filter(function (meal) { return stamped.has(meal); }),
      stamps: Math.min(PILGRIMAGE_STAMPS, stamped.size),
      target: PILGRIMAGE_STAMPS,
      complete: stamped.size >= PILGRIMAGE_STAMPS,
      days: finished
    };
  }

  function bucket() {
    return { count: 0, shops: [], missing: [] };
  }

  function add(set, shop, owned) {
    set.shops.push(shop);
    if (owned) set.count += 1;
    else set.missing.push(shop);
  }

  // 集滿條件必須有完整的分組欄位，不能因資料殘缺而縮小分母。
  function summarize(save, shops) {
    if (!record(save) || !record(save.collections) || !Array.isArray(save.favorites) ||
        !Array.isArray(save.draws) || !Array.isArray(shops) || !shops.length) return null;

    var s = {
      byId: Object.create(null), owned: Object.create(null),
      all: bucket(), ramen: bucket(), temple: bucket(), east: bucket(), north: bucket(),
      UR: bucket(), SSR: bucket(), SR: bucket(), R: bucket(),
      pilgrimageDays: pilgrimageProgress(save).days,
      favorites: 0, repeat: 0, cities: 0, best: 0, streak: 0, firstR: 0, firstUR: 0
    };
    var currentDay = today();
    var favorites = Object.create(null);
    var i, shop, id, entry, owned, first;
    for (i = 0; i < shops.length; i += 1) {
      shop = shops[i];
      if (!record(shop) || !filled(shop.id) || !filled(shop.name) ||
          grades.indexOf(shop.rarity) < 0 || !filled(shop.city) ||
          !filled(shop.address) || !filled(shop.cuisine)) return null;
      id = canonical(shop.id);
      if (s.byId[id]) return null;
      s.byId[id] = shop;
      entry = Object.prototype.hasOwnProperty.call(save.collections, id) ? save.collections[id] : null;
      first = record(entry) ? dayNumber(entry.firstDrawnOn) : NaN;
      owned = first <= currentDay && grades.indexOf(entry.rarityAtDraw) !== -1;
      if (owned) {
        s.owned[id] = entry;
        if (entry.rarityAtDraw === "R") s.firstR = 1;
        if (entry.rarityAtDraw === "UR") s.firstUR = 1;
      }
      add(s.all, shop, owned);
      add(s[shop.rarity], shop, owned);
      if (shop.cuisine.indexOf("拉麵") !== -1) add(s.ramen, shop, owned);
      if (shop.city === "新竹市" && shop.address.indexOf("中山路") !== -1) add(s.temple, shop, owned);
      if (shop.city === "新竹市" && shop.district === "東區") add(s.east, shop, owned);
      if (shop.city === "竹北") add(s.north, shop, owned);
    }
    save.favorites.forEach(function (raw) {
      var key = canonical(raw);
      if (filled(key) && s.byId[key] && !favorites[key]) {
        favorites[key] = true;
        s.favorites += 1;
      }
    });
    summarizeDraws(s, save.draws, currentDay);
    return s;
  }

  function summarizeDraws(s, draws, currentDay) {
    var slots = Object.create(null);
    var seen = Object.create(null);
    var days = Object.create(null);
    draws.forEach(function (d) {
      if (!record(d) || !filled(d.shopId) || grades.indexOf(d.rarityAtDraw) < 0 ||
          ["breakfast", "lunch", "dinner"].indexOf(d.meal) < 0 ||
          (d.slot !== 1 && d.slot !== 2)) return;
      var id = canonical(d.shopId);
      var shop = s.byId[id];
      var day = dayNumber(d.mealDate);
      var slot = day + "/" + d.meal + "/" + d.slot;
      if (!shop || !(day <= currentDay) || slots[slot]) return;
      slots[slot] = true;
      if (d.rarityAtDraw === "R") s.firstR = 1;
      if (d.rarityAtDraw === "UR") s.firstUR = 1;
      // 首抽可能已超過 90 天；較早的入圖鑑日期仍能證明這次是二刷。
      if (seen[id] || (s.owned[id] && s.owned[id].firstDrawnOn < d.mealDate)) s.repeat = 2;
      else if (!s.repeat) s.repeat = 1;
      seen[id] = true;
      if (!days[day]) days[day] = Object.create(null);
      if (shop.city === "新竹市" || shop.city === "竹北") days[day][shop.city] = true;
      s.cities = Math.max(s.cities, Object.keys(days[day]).length);
    });
    if (s.all.count && !s.repeat) s.repeat = 1;
    var previous = null;
    var run = 0;
    Object.keys(days).map(Number).sort(function (a, b) { return a - b; }).forEach(function (day) {
      run = day === previous + 1 ? run + 1 : 1;
      previous = day;
      s.best = Math.max(s.best, run);
    });
    // 歷史連勝可補發，但中斷後的提示只算今天還能接續的天數。
    if (previous !== null && previous >= currentDay - 1) s.streak = run;
    if (s.cities < 2) s.cities = days[currentDay] ? Object.keys(days[currentDay]).length : 0;
  }

  // 所有條件和提示共用同一份計數。沒有適用店家的任務不參與目標排序。
  function progress(current, target, hint, candidates) {
    var remaining = Math.max(0, target - current);
    return {
      current: current, target: target, remaining: remaining,
      text: remaining ? hint.replace("#", remaining) : "已達成",
      available: target > 0 && (!candidates || candidates.shops.length >= target),
      missing: candidates ? candidates.missing : []
    };
  }

  function collect(key, number, hint) {
    return function (s) {
      var set = s[key];
      return progress(set.count, number || set.shops.length, hint, set);
    };
  }

  function consecutive(n) {
    return function (s) {
      return progress(s.best >= n ? n : s.streak, n, s.streak ? "再連抽 # 天，每天至少 1 抽" : "連續 # 天，每天至少 1 抽");
    };
  }

  function badge(id, category, level, priority, icon, title, description, cheer, measure) {
    return {
      id: id, category: groups[category], rarity: levels[level], priority: priority,
      icon: icon, title: title, description: description, cheer: cheer, progress: measure,
      condition: function (s) {
        if (!s) return false;
        var p = measure(s);
        return p.available && p.remaining === 0;
      }
    };
  }

  var badges = [
    badge("first-r", 0, 0, 1, "🥢", "初入江湖", "抽到第一張 R，巷口的才是內行。", "筷子拆好了，風城江湖請多指教！", function (s) {
      return progress(s.firstR, 1, "還差 # 張 R 卡", s.R);
    }),
    badge("purple", 0, 1, 4, "🔮", "紫到發光", "集到 3 間 SSR，紫光照到隔壁桌。", "這桌不用開燈，你的卡就夠亮了！",
      collect("SSR", 3, "還差 # 間不同的 SSR 店家")),
    badge("gold", 0, 2, 2, "👑", "美食傳說", "抽到 UR，連九降風都要讓路。", "金光閃到竹北，今晚你揪團！", function (s) {
      return progress(s.firstUR, 1, "還差 # 張 UR 卡", s.UR);
    }),

    badge("five", 1, 0, 2, "🛵", "巷口探路仔", "集到 5 間店，出門買醬油順便繞五攤。", "醬油忘了買，口袋倒是多了五間店！",
      collect("all", 5, "再抽到 # 間新店就解鎖")),
    badge("thirty", 1, 1, 6, "📆", "整月不撞菜", "集到 30 間，排一個月的午餐剛剛好。", "同事問明天吃啥，你連月底都排好了！",
      collect("all", 30, "再抽到 # 間新店就解鎖")),
    badge("ramen", 1, 1, 7, "🍜", "拉麵狂熱者", "集滿所有拉麵店，湯頭比星座還熟。", "全新竹的麵都吸完了，老闆，再加麵！",
      collect("ramen", 0, "還差 # 間拉麵店")),
    badge("complete", 1, 2, 3, "🏆", "風城總舖師", "集滿整本圖鑑，換你來辦桌！", "最後一格也亮了！新竹這桌，你坐主位。",
      collect("all", 0, "再抽到 # 間新店就全圖鑑制霸")),

    badge("temple", 2, 1, 8, "🏮", "城隍廟制霸", "集滿新竹市中山路的店，廟口走到變灶跤。", "米粉、潤餅、燒麻糬，城隍爺都想跟單！",
      collect("temple", 0, "還差 # 間新竹市中山路店家")),
    badge("east", 2, 1, 2, "💻", "東區揪團王", "集到東區 10 間，比開會還會揪飯。", "會議可以改期，午餐團已經成行！",
      collect("east", 10, "還差 # 間新竹市東區店家")),
    badge("zhubei", 2, 1, 3, "🚄", "竹北飽站", "集到竹北 10 間，下車一路吃到飽。", "列車即將抵達竹北，請鬆開皮帶！",
      collect("north", 10, "還差 # 間竹北店家")),

    badge("favorites", 3, 0, 4, "⭐", "口袋名單王", "按星星收藏 10 間，再也不說隨便。", "口袋塞滿了，下次聚餐你說了算！", function (s) {
      return progress(s.favorites, 10, "再按星星收藏 # 間店", s.all);
    }),
    badge("pilgrimage-first", 3, 0, 6, "🎐", "風城巡禮者", "同一天在任兩個不同餐別各抽一張。", "兩站都蓋好章了，你的第一趟風城巡禮完成！", function (s) {
      return progress(s.pilgrimageDays, 1, "完成今日巡禮 1 次");
    }),
    badge("pilgrimage-three", 3, 1, 5, "🏮", "巡禮常客", "90 天內在 3 個不同日子完成今日巡禮，不用連續。", "從早市到夜市，連攤主都認得你了。", function (s) {
      return progress(s.pilgrimageDays, 3, "再完成 # 天巡禮（不用連續）");
    }),
    badge("three-days", 3, 0, 5, "🍙", "天天吃貨", "連續 3 天抽卡，比打卡上班還準時。", "三天全勤！胃比鬧鐘還可靠。", consecutive(3)),
    badge("week", 3, 2, 1, "🔥", "呷飯皇帝大", "連續 7 天抽卡，風再大也吹不散飯局。", "七天都到齊，這禮拜的全勤獎加顆滷蛋！", consecutive(7)),

    badge("return", 4, 0, 3, "🔁", "回頭客", "同一家抽到兩次，老闆直接問「老樣子？」", "不用看菜單了，老闆已經在煎你的蛋！", function (s) {
      return progress(s.repeat, 2, s.repeat ? "再抽中已入圖鑑的店 # 次" : "同一家店累計抽中 # 次");
    }),
    badge("bridge", 4, 1, 5, "🌉", "頭前溪兩岸通", "同一天抽到新竹市和竹北，胃有過橋通行證。", "一餐一邊，頭前溪也攔不住你的胃！", function (s) {
      return progress(s.cities, 2, s.cities ? "今天再抽到另 # 個城市的店" : "同日抽到 # 個城市的店各 1 間");
    })
  ];

  function rank(a, b) {
    return levels.indexOf(b.rarity) - levels.indexOf(a.rarity) || b.priority - a.priority;
  }

  function achievementsFor(ids) {
    return badges.filter(function (a) { return ids.indexOf(a.id) !== -1; }).sort(rank);
  }

  function earnedAchievements(save, shops) {
    var ids = save.achievementIds || [];
    var s = summarize(save, shops);
    return s ? badges.filter(function (a) {
      return ids.indexOf(a.id) < 0 && a.condition(s);
    }).sort(rank) : [];
  }

  function syncAchievementView(save, shops) {
    last = summarize(save, shops);
    displayedIds = save.achievementIds || [];
  }

  function nearest(s, unlocked) {
    var best = null;
    badges.forEach(function (a) {
      if (unlocked.indexOf(a) !== -1) return;
      var p = a.progress(s);
      if (!p.available || !p.remaining) return;
      // 同差距時優先一般、容易開始的挑戰，避免 UR 長期占住提示。
      var weight = levels.indexOf(a.rarity);
      if (best && (p.remaining > best.remaining ||
          (p.remaining === best.remaining && weight >= levels.indexOf(best.achievement.rarity)))) return;
      best = { achievement: a, title: a.title, remaining: p.remaining,
        text: p.text, current: p.current, target: p.target };
    });
    return best;
  }

  function getNextGoal(save, shops) {
    var s = summarize(save, shops);
    return s ? nearest(s, achievementsFor(save.achievementIds || [])) : null;
  }

  // 以文字節點放入店名及其他目錄內容。
  function put(parent, tag, className, text) {
    var el = root.document.createElement(tag);
    el.className = className;
    if (text !== undefined) el.textContent = text;
    parent.appendChild(el);
    return el;
  }

  function decor(parent, className, text) {
    var el = put(parent, "span", className, text);
    el.setAttribute("aria-hidden", "true");
    return el;
  }

  function tone(a) {
    return " hfa-" + ["r", "ssr", "ur"][levels.indexOf(a.rarity)];
  }

  function overview(parent, s, unlocked) {
    var top = unlocked[0];
    var summary = put(parent, "div", "album-overview");
    var ribbon = put(summary, "div", "album-ribbon");
    decor(ribbon, "album-insignia", top ? top.icon : "🥣");
    var title = put(ribbon, "div", "album-rank");
    put(title, "div", "album-eyebrow", "最高稱號");
    put(title, "h3", "", top ? top.title : "新手巡禮");
    put(title, "div", "album-rarity", top ? top.rarity + "稱號" : "尚未解鎖稱號");
    var collection = put(summary, "div", "album-count");
    put(collection, "div", "album-eyebrow", "已收集");
    put(collection, "strong", "", s.all.count + " / " + s.all.shops.length);
    var progress = put(collection, "progress", "album-meter");
    progress.max = s.all.shops.length;
    progress.value = s.all.count;
    progress.setAttribute("aria-label", "店家圖鑑收集進度");

    var goal = nearest(s, unlocked);
    var box = put(summary, "div", "album-goal");
    put(box, "div", "album-eyebrow", goal ? "下一個目標" : "稱號進度");
    if (goal) {
      var line = put(box, "div", "album-goal-line");
      put(line, "strong", "", goal.title);
      put(line, "span", "", goal.text);
      var draw = put(summary, "button", "album-draw", "前往抽卡");
      draw.type = "button";
      draw.dataset.action = "goto-tab";
      draw.dataset.tab = "draw";
    } else {
      put(box, "strong", "", unlocked.length === badges.length ? "所有稱號已解鎖！" : "目前沒有新的稱號目標");
    }
  }

  function tile(grid, a, s, active) {
    var p = a.progress(s);
    var el = put(grid, "article", "hfa-tile" + tone(a) + (active ? " hfa-lit" : " hfa-locked"));
    var meta = put(el, "div", "hfa-meta");
    put(meta, "span", "", a.rarity);
    put(meta, "span", "", active ? "✓ 已解鎖" : "未解鎖");
    decor(el, "hfa-icon", active ? a.icon : "?");
    put(el, "h5", "hfa-name", !active && a.category === groups[4] ? "神祕稱號" : a.title);
    if (active || a.category !== groups[4]) put(el, "div", "hfa-desc", a.description);
    if (!active) {
      put(el, "div", "hfa-hint", p.available ? p.text : "目前目錄不足，尚未開放");
      if (p.available && p.missing.length && p.missing.length <= 10 && p.missing.length === p.remaining) {
        var more = put(el, "details", "hfa-missing");
        put(more, "summary", "", "還缺哪幾間？");
        put(more, "div", "", p.missing.map(function (x) { return x.name; }).join("、"));
      }
    }
  }

  function deck(parent, grade, s) {
    var set = bucket();
    s[grade].shops.forEach(function (shop) {
      if (!albumCity || shop.city === albumCity) add(set, shop, !!s.owned[canonical(shop.id)]);
    });
    var shown = set.shops.filter(function (shop) {
      if (!albumStatus) return true;
      return !!s.owned[canonical(shop.id)] === (albumStatus === "owned");
    });
    if (!shown.length) return 0;
    var row = put(parent, "section", "hfa-row hfa-" + grade.toLowerCase());
    var title = put(row, "h5", "hfa-row-title");
    put(title, "strong", "", grade + "  " + set.count + " / " + set.shops.length);
    put(title, "span", "", set.missing.length ? "還差 " + set.missing.length + " 間" : "✦ 全收集");
    var grid = put(row, "div", "hfa-slots");
    var cardInfo = put(row, "div", "hfa-card-info");
    var label = put(cardInfo, "div", "hfa-selection");
    label.setAttribute("aria-live", "polite");
    var inspect = put(cardInfo, "button", "hfa-inspect", "翻開店家卡");
    inspect.type = "button";
    inspect.hidden = true;
    inspect.dataset.action = "shop-detail";
    var selected;
    shown.forEach(function (shop, index) {
      var entry = s.owned[canonical(shop.id)];
      var text = shop.name + "  ·  " + shop.city + "  ·  " +
        (entry ? entry.firstDrawnOn + " 入手" : "尚未抽到");
      var button = put(grid, "button", "hfa-slot" + (entry ? " hfa-owned" : ""), entry ? "✦" : "?");
      button.type = "button";
      button.title = text;
      button.setAttribute("aria-label", grade + " 第 " + (index + 1) + " 格，" + text);
      button.tabIndex = index === 0 ? 0 : -1;
      function select() {
        if (selected) selected.removeAttribute("aria-current");
        grid.children[0].tabIndex = -1;
        if (selected) selected.tabIndex = -1;
        selected = button;
        selected.tabIndex = 0;
        selected.setAttribute("aria-current", "true");
        label.textContent = text;
        inspect.hidden = false;
        inspect.dataset.shop = shop.id;
        inspect.setAttribute("aria-label", "翻開店家卡：" + shop.name);
      }
      button.onclick = select;
      button.onfocus = select;
      button.onkeydown = function (e) {
        var columns = Math.max(1, Math.round((grid.clientWidth + 5) / (button.offsetWidth + 5)));
        var moves = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns };
        if (typeof moves[e.key] !== "number") return;
        e.preventDefault();
        var next = grid.children[index + moves[e.key]];
        if (next) next.focus();
      };
    });
    return shown.length;
  }

  function albumIndex(album, s) {
    var controls = put(album, "div", "hfa-album-controls");
    function picker(label, values, current) {
      var wrap = put(controls, "label", "", label);
      var select = put(wrap, "select", "");
      select.setAttribute("aria-label", label);
      values.forEach(function (pair) {
        var option = put(select, "option", "", pair[1]);
        option.value = pair[0];
      });
      select.value = current;
      return select;
    }
    var cities = picker("地區", [["", "新竹市＋竹北"], ["新竹市", "新竹市"], ["竹北", "竹北"]], albumCity);
    var states = picker("收集狀態", [["", "全部卡位"], ["owned", "已入冊"], ["missing", "待探索"]], albumStatus);
    var progress = put(album, "p", "hfa-index-status");
    progress.setAttribute("role", "status");
    var draw = put(album, "button", "hfa-inspect hfa-district-draw", "");
    draw.type = "button";
    draw.addEventListener("click", function () {
      if (!albumCity) return;
      var selector = root.document.getElementById("draw-city");
      var tab = root.document.getElementById("tab-btn-draw");
      if (!selector || !tab || !Array.from(selector.options).some(function (option) { return option.value === albumCity; })) return;
      tab.click();
      selector.value = albumCity;
      selector.dispatchEvent(new Event("change", { bubbles:true }));
      var primary = root.document.getElementById("draw-btn");
      if (primary && !primary.disabled) primary.focus();
      else tab.focus();
    });
    var rows = put(album, "div", "hfa-index-decks");
    function update() {
      albumCity = cities.value;
      albumStatus = states.value;
      rows.replaceChildren();
      var total = s.all.shops.filter(function (shop) { return !albumCity || shop.city === albumCity; });
      var got = total.filter(function (shop) { return !!s.owned[canonical(shop.id)]; }).length;
      var visible = grades.reduce(function (n, grade) { return n + deck(rows, grade, s); }, 0);
      progress.textContent = (albumCity || "兩地合計") + "已入冊 " + got + " / " + total.length + "・顯示 " + visible + " 格";
      draw.hidden = !albumCity;
      draw.textContent = albumCity ? "前往" + albumCity + "抽卡" : "";
      if (!visible) put(rows, "p", "hfa-sub", albumStatus === "owned" ? "這裡還沒有入冊的卡，試試「待探索」看看下一站。" : "這個篩選沒有卡位，換個地區或收集狀態看看。");
    }
    cities.addEventListener("change", update);
    states.addEventListener("change", update);
    update();
  }

  function renderAchievements(container, overviewEl) {
    if (!root.document || !container) return;
    var unlocked = achievementsFor(displayedIds);
    var fragment = root.document.createDocumentFragment();
    var wall = put(fragment, "div", "hfa-wall");
    var albumWasOpen = !!container.querySelector(".hfa-album:not(.hfa-titles)[open]");
    var titlesWereOpen = !!container.querySelector(".hfa-titles[open]");
    if (overviewEl) {
      overviewEl.textContent = "";
      if (last) overview(overviewEl, last, unlocked);
    }
    if (last) {
      var album = put(wall, "details", "hfa-album");
      album.open = albumWasOpen;
      put(album, "summary", "", "查看完整店家圖鑑");
      put(album, "div", "hfa-sub", "找一區補齊卡位。點卡位可翻開店卡，問號是還沒抽到。");
      albumIndex(album, last);

      var titles = put(wall, "details", "hfa-album hfa-titles");
      titles.open = titlesWereOpen;
      put(titles, "summary", "", "稱號簿　" + unlocked.length + " / " + badges.length);
      groups.forEach(function (group) {
        var section = put(titles, "section", "hfa-group");
        put(section, "h4", "hfa-heading", group);
        var grid = put(section, "div", "hfa-grid");
        badges.forEach(function (a) {
          if (a.category === group) tile(grid, a, last, unlocked.indexOf(a) !== -1);
        });
      });
    }
    container.replaceChildren(fragment);
  }

  function celebrateNext() {
    if (celebrating || !queue.length) return;
    celebrating = true;
    var a = queue.shift();
    var doc = root.document;
    var previous = doc.activeElement;
    var overlay = put(doc.body, "div", "hfa-overlay");
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-labelledby", "hfa-new-title");
    overlay.setAttribute("aria-describedby", "hfa-cheer");
    var sparks = decor(overlay, "hfa-sparks");
    var i;
    for (i = 0; i < 28; i += 1) {
      var ray = decor(sparks, "hfa-ray");
      ray.style.transform = "rotate(" + (i * 360 / 28) + "deg)";
      var star = decor(ray, "hfa-star", i % 3 ? "✦" : "◆");
      star.style.animationDelay = ((i * 7) % 11) * 0.06 + "s";
    }
    var card = put(overlay, "div", "hfa-popup" + tone(a));
    put(card, "div", "hfa-kicker", "✦  " + a.rarity + "稱號解鎖  ✦");
    decor(card, "hfa-crown", a.icon);
    put(card, "h3", "hfa-title", a.title).id = "hfa-new-title";
    put(card, "div", "hfa-cheer", a.cheer).id = "hfa-cheer";
    var ok = put(card, "button", "hfa-ok", "收下稱號");
    ok.type = "button";
    var timer;
    function dismiss() {
      if (!overlay.parentNode) return;
      root.clearTimeout(timer);
      doc.removeEventListener("keydown", keys, true);
      overlay.parentNode.removeChild(overlay);
      if (previous && previous.focus && doc.documentElement.contains(previous)) previous.focus();
      celebrating = false;
      celebrateNext();
    }
    function keys(e) {
      if (e.key === "Escape" || e.key === "Tab") {
        e.preventDefault();
        e.stopPropagation();
        if (e.key === "Escape") dismiss();
        else ok.focus();
      }
    }
    doc.addEventListener("keydown", keys, true);
    overlay.onclick = function (e) { if (e.target === overlay) dismiss(); };
    ok.onclick = dismiss;
    ok.focus();
    timer = root.setTimeout(dismiss, 5200);
  }

  function showUnlockToast(achievement) {
    if (!root.document || !root.document.body || !record(achievement)) return;
    badges.some(function (a) {
      if (a.id !== achievement.id) return false;
      queue.push(a);
      celebrateNext();
      return true;
    });
  }

  root.pilgrimageProgress = pilgrimageProgress;
  root.earnedAchievements = earnedAchievements;
  root.syncAchievementView = syncAchievementView;
  root.getNextGoal = getNextGoal;
  root.renderAchievements = renderAchievements;
  root.showUnlockToast = showUnlockToast;
}(typeof window !== "undefined" ? window : this));
