/* A replayable side story derived from the existing pilgrimage titles. No new save data. */
(() => {
  "use strict";

  const episodes = [
    {
      title: "序章・風把菜單吹走了",
      body: "廟口的燈剛亮，風就把小禾畫了一下午的菜單吹散了。她壓住最後一張紙，抬頭看你：「先別追風。只記得一個味道的話，你想先找哪一道？」",
      routes: [
        ["先找一碗熱的", "「去東門吧。」小禾把紙折成一條細細的路。市場裡白霧漫過碗沿，芋頭沉在米粉湯底。她在菜單上畫了一圈：這一頁，叫做『風再大，湯還是熱的』。", "shop-141"],
        ["先找一口甜的", "小禾在紙角畫了兩顆麻糬：「甜的先找回來也行。」熱麻糬裹上粉，雙手捧著剛好暖。她笑著把菜單塞進袖口：「這次風拿不走。」", "shop-143"],
      ],
    },
    {
      title: "第一話・把兩個時辰放進同一本",
      badge: "pilgrimage-first",
      gate: "完成 1 次今日巡禮",
      body: "小禾接過你蓋了兩枚章的手帖。「同一座新竹，早上和晚上聞起來不一樣。這兩枚章之間，要夾進什麼味道？」",
      routes: [
        ["夾一頁廟口鴨香", "飯碗在桌面轉了半圈，小禾把蛋黃戳開。「早上忙著出門，晚上終於能坐下。」她在兩枚章之間，畫了兩雙沒有急著收起來的筷子。", "shop-022"],
        ["夾一頁魚丸熱湯", "魚丸咬下去才露出餡。小禾推過自己的碗讓你看：「手帖也是這樣。今天以為只有兩個章，翻開，裡面還有一整天。」", "shop-005"],
      ],
    },
    {
      title: "第二話・一盞留到下次的燈",
      badge: "pilgrimage-three",
      gate: "在 3 個不同日子完成巡禮",
      body: "第三趟回來，廟口已快收攤。小禾還留著一盞小燈。「不用天天報到。我只是好奇，如果把風城裝進信封寄出去，你會留下什麼？」",
      routes: [
        ["留下巷口的鹹香", "她寫下『打開時請趁熱』，想了想，又把這一行劃掉。「信不用趁熱，下次來再一起吃。」風晃了晃燈穗，沒把信吹走。", "shop-140"],
        ["留一點晚風與甜味", "小禾沒有畫食物，只在信紙角落畫了兩張板凳。「要寄的是一個位子。新竹的風有點大，下次你坐裡面。」她把信收進手帖，合起來剛剛好。", null],
      ],
    },
  ];

  const trigger = document.getElementById("story-open");
  const dialog = document.getElementById("story-dialog");
  const page = document.getElementById("story-page");
  const scene = dialog.querySelector(".story-scene");
  const unlocked = ({ badge }) => !badge || save.achievementIds.includes(badge);
  let entry = trigger;

  function addText(tag, value, className) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.textContent = value;
    page.append(node);
    return node;
  }
  function addButton(label, action, meta) {
    const button = addText("button", label, "story-option");
    button.type = "button";
    if (meta) button.append(Object.assign(document.createElement("small"), { textContent: meta }));
    button.disabled = !action;
    if (action) button.addEventListener("click", action);
    return button;
  }
  function begin(title, showScene) {
    page.replaceChildren();
    scene.hidden = !showScene;
    const heading = addText("h3", title);
    heading.tabIndex = -1;
    heading.focus();
    dialog.scrollTop = 0;
  }
  function list() {
    begin("選一頁手帖", false);
    addText("p", "和小禾在新竹走一小段。可以重讀，故事裡的選擇不耗抽數。");
    for (const chapter of episodes) {
      const ready = unlocked(chapter);
      addButton(chapter.title, ready ? () => read(chapter) : null, ready ? "可閱讀" : chapter.gate + "後解鎖");
    }
  }
  function read(chapter) {
    if (!unlocked(chapter)) return list();
    begin(chapter.title, true);
    addText("p", chapter.body, "story-dialogue");
    for (const route of chapter.routes) addButton(route[0], () => ending(chapter, route));
    addButton("回章節選單", list);
  }
  function ending(chapter, route) {
    begin(chapter.title, true);
    addText("p", route[1], "story-dialogue");
    const shop = route[2] && shopById.get(route[2]);
    if (shop) addButton("翻開店家卡：" + shop.name, () => {
      dialog.close();
      openShopDialog(shop, entry);
    });
    addButton("看看另一個選擇", () => read(chapter));
    addButton("回章節選單", list);
  }
  function openStory(from, chapter) {
    if (dialog.open) return;
    entry = from;
    dialog.showModal();
    if (chapter) read(chapter);
    else list();
  }
  function offerNewChapter() {
    const reward = result.querySelector("[data-story-unlock]");
    if (!reward || result.querySelector(".reward-story-link")) return;
    const chapter = episodes.find((episode) => episode.badge === reward.dataset.storyUnlock);
    if (!chapter || !unlocked(chapter)) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "reward-story-link";
    btn.textContent = "新章節解鎖・閱讀" + (chapter === episodes[1] ? "第一話" : "第二話");
    btn.setAttribute("aria-haspopup", "dialog");
    btn.addEventListener("click", () => {
      if (unlocked(chapter)) openStory(btn, chapter);
    });
    reward.after(btn);
  }
  const result = document.getElementById("draw-result");
  new MutationObserver(offerNewChapter).observe(result, { childList: true });
  offerNewChapter();
  trigger.addEventListener("click", () => openStory(trigger));
  document.getElementById("story-close").addEventListener("click", () => dialog.close());
  // Existing native dialogs form a stack: closing the story restores the reward button.
  dialog.addEventListener("close", () => {
    if (entry.isConnected) entry.focus({ preventScroll: true });
  });
  trigger.disabled = false;
})();
