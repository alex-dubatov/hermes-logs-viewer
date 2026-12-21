#!/usr/bin/env node
/**
 * Narrow-layout check for the hermes-logs-viewer task list.
 *
 * jsdom applies no media queries and no layout, so the horizontal variants can
 * only be proved in a real browser: this drives the LIVE dashboard at three
 * viewports and measures the rendered list (scroll axis, card width, snap
 * alignment, how many cards are on screen at once, whether a selection moves it
 * sideways). It also checks that the board selector's label actually FITS — a
 * native <select> clips instead of ellipsizing, which is how a cap a few pixels
 * short silently reads as a broken switcher. Exits non-zero if any check fails.
 *
 * Usage:
 *   PLAYWRIGHT_PATH=<path to playwright> CHROME_PATH=<path to chrome> \
 *     node tests/carousel_test.js
 *
 * Authenticates by logging in with the credentials the dashboard itself reads
 * from ~/.hermes/.env — a curl cookie jar is NOT usable here, because curl
 * writes host-only cookies as `Domain=FALSE` and Playwright rejects that shape.
 */
const fs = require("fs");
const { chromium } = require(process.env.PLAYWRIGHT_PATH ||
  "/home/alexander/src/alex-dubatov/hypercube/node_modules/playwright");
const CHROME = process.env.CHROME_PATH ||
  "/home/alexander/.cache/ms-playwright/chromium-1247/chrome-linux64/chrome";
const ENV_FILE = "/home/alexander/.hermes/.env";
const ORIGIN = "http://127.0.0.1:9119";
// The dashboard resolves its own profile from the session; without the explicit
// ?profile=default the browser lands on the default profile's page and the tab
// never mounts (the probe that found this is tools/board_probe.js).
const PAGE_URL = ORIGIN + "/hermes-logs-viewer?profile=default";

// The cookie jar is a curl file whose Domain column is "FALSE" (a host-only
// cookie). Playwright refuses that shape, so the context gets the session by
// logging in for real — same credentials the dashboard itself reads from
// ~/.hermes/.env, never printed.
async function login(page) {
  const env = fs.readFileSync(ENV_FILE, "utf8");
  const val = (k) => {
    const m = env.match(new RegExp("^" + k + "=(.*)$", "m"));
    return m ? m[1].trim().replace(/^["']|["']$/g, "") : "";
  };
  const user = val("HERMES_DASHBOARD_BASIC_AUTH_USERNAME");
  const pass = val("HERMES_DASHBOARD_BASIC_AUTH_PASSWORD");
  if (!user || !pass) throw new Error("нет учётных данных в ~/.hermes/.env");
  await page.goto(ORIGIN + "/login?next=" + encodeURIComponent("/hermes-logs-viewer"),
    { waitUntil: "domcontentloaded" });
  await page.fill('input[name="u"], input[type="text"]', user);
  await page.fill('input[name="p"], input[type="password"]', pass);
  await Promise.all([
    page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 20000 }),
    page.click('button[type="submit"], input[type="submit"]'),
  ]);
}

const results = [];
function check(name, ok, extra) {
  results.push({ name, ok });
  console.log((ok ? "PASS " : "FAIL ") + name + (extra ? "  — " + extra : ""));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Geometry of the list as rendered, plus how many cards are actually on screen.
//
// The CARD is the flex item of the strip: since the row grew a selection
// checkbox, the flex item is `.hlv-row-cell` (checkbox + `<button class=
// "hlv-row">`), and the width / snap-align live on it. Measuring `.hlv-row`
// alone reported "scroll-snap-align: none" — the property had moved one level
// up, and the button inside the cell is only the card's BODY. The row stays as
// a fallback so the probe still reads an older build.
const probeList = (page) => page.evaluate(() => {
  const list = document.querySelector(".hlv-list");
  const cs = getComputedStyle(list);
  const lb = list.getBoundingClientRect();
  const cells = Array.from(list.querySelectorAll(".hlv-row-cell"));
  const rows = cells.length
    ? cells
    : Array.from(list.querySelectorAll(".hlv-row"));
  const rowW = rows.length ? rows[0].getBoundingClientRect().width : 0;
  return {
    flexDirection: cs.flexDirection,
    overflowX: cs.overflowX,
    overflowY: cs.overflowY,
    snapType: cs.scrollSnapType,
    scrollWidth: list.scrollWidth,
    clientWidth: list.clientWidth,
    listWidth: lb.width,
    rowWidth: rowW,
    snapAlign: rows.length ? getComputedStyle(rows[0]).scrollSnapAlign : "",
    // Cards whose box intersects the list's box: what the user actually sees.
    visibleCards: rows.filter((r) => {
      const rb = r.getBoundingClientRect();
      return rb.right > lb.left + 1 && rb.left < lb.right - 1;
    }).length,
    totalCards: rows.length,
  };
});

(async () => {
  const browser = await chromium.launch({
    executablePath: CHROME,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });
  const page = await ctx.newPage();
  await login(page);
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e.message)));
  await page.goto(PAGE_URL, { waitUntil: "domcontentloaded" });
  // Let the task list poll land and the log settle.
  await page.waitForSelector(".hlv-row", { timeout: 20000 });
  await sleep(4000);

  // --- board selector: a horizontal list, labels shown in full ----------
  // The reported "переключатель досок поломался" was a clipped native select;
  // the switcher is now a row of tabs. Check that the row scrolls sideways
  // and that no tab clips its own label (a tab sizes to its content).
  const fit = await page.evaluate(() => {
    const list = document.querySelector(".hlv-board-list");
    const cs = list ? getComputedStyle(list) : null;
    const tabs = Array.from(document.querySelectorAll(".hlv-board-tab"));
    return {
      exists: !!list,
      flexDirection: cs && cs.flexDirection,
      overflowX: cs && cs.overflowX,
      overflowY: cs && cs.overflowY,
      tabs: tabs.length,
      hasSelect: !!document.querySelector(".hlv-board-block select"),
      hasVsyo: list ? list.textContent.indexOf("Все доски") !== -1 : false,
      clipped: tabs.filter((t) => t.scrollWidth > t.clientWidth + 1)
        .map((t) => t.textContent),
      hasTitles: tabs.length > 0 && tabs.every((t) => !!t.title),
      slugPair: tabs.filter((t) =>
        (t.textContent || "").trim() === (t.getAttribute("data-board-slug") || "") ||
        (t.textContent || "").indexOf((t.getAttribute("data-board-slug") || "") + " — ") !== -1
      ).map((t) => t.textContent),
    };
  });
  check("список досок — горизонтальный скроллер",
    fit.exists && fit.flexDirection === "row" && fit.overflowX === "auto" &&
      fit.overflowY === "hidden",
    fit.flexDirection + "/" + fit.overflowX + "/" + fit.overflowY);
  check("комбобокс досок убран", !fit.hasSelect);
  check("в списке досок нет «Все доски»", !fit.hasVsyo);
  check("подписи досок не обрезаны",
    fit.clipped.length === 0,
    fit.clipped.length ? fit.clipped.join(", ") : fit.tabs + " вкладок");
  check("у вкладок есть подсказка с полным именем доски", fit.hasTitles);
  check("в подписях вкладок нет slug", fit.slugPair.length === 0,
    fit.slugPair.length ? fit.slugPair.join(", ") : "только названия досок");

  // --- variant 1: above 380px -> a horizontal LIST ----------------------
  let s = await probeList(page);
  check("список отрисовался", s.totalCards > 1, s.totalCards + " карточек");
  check("список идёт горизонтально", s.flexDirection === "row",
    "flex-direction: " + s.flexDirection);
  check("прокрутка по X", s.overflowX === "auto", "overflow-x: " + s.overflowX);
  check("по Y не прокручивается", s.overflowY === "hidden",
    "overflow-y: " + s.overflowY);
  check("прокручивается по ширине, а не по высоте",
    s.scrollWidth > s.clientWidth + 10,
    "scrollWidth " + s.scrollWidth + " > clientWidth " + s.clientWidth);
  check("выше 380px — это список, а не карусель: нет постраничного snap",
    !/x\s+(mandatory|proximity)/.test(s.snapType),
    "scroll-snap-type: " + s.snapType);
  check("выше 380px в кадре больше одной карточки",
    s.visibleCards >= 2,
    s.visibleCards + " карточек из " + s.totalCards + " в кадре");
  check("карточка заметно уже экрана (иначе это карусель)",
    s.rowWidth < s.listWidth * 0.9,
    Math.round(s.rowWidth) + "px из " + Math.round(s.listWidth) + "px");

  // --- behaviour: does selecting a card move the strip sideways? --------
  const list = await page.$(".hlv-list");
  const before = await list.evaluate((n) => n.scrollLeft);
  const ids = await page.$$eval(".hlv-row", (rs) => rs.map((r) => r.getAttribute("data-task-id")));
  const targetIdx = Math.min(6, ids.length - 1);
  await page.click(`.hlv-row[data-task-id="${ids[targetIdx]}"]`);
  await sleep(1500);
  const after = await list.evaluate((n) => n.scrollLeft);
  check("выбор карточки прокручивает список вбок",
    Math.abs(after - before) > 20,
    "scrollLeft " + Math.round(before) + " → " + Math.round(after));

  // The selected card must actually be on screen afterwards.
  const visible = await page.$eval(`.hlv-row[data-task-id="${ids[targetIdx]}"]`, (n) => {
    const lb = n.parentElement.getBoundingClientRect();
    const rb = n.getBoundingClientRect();
    return rb.right > lb.left && rb.left < lb.right;
  });
  check("выбранная карточка попала в кадр", visible);

  const vert = await list.evaluate((n) => n.scrollTop);
  check("список не прокручивался вертикально", vert === 0, "scrollTop = " + vert);

  // --- priority is on every card ---------------------------------------
  const prio = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll(".hlv-row"));
    const badges = rows.map((r) => {
      const b = r.querySelector(".hlv-row-priority");
      return {
        attr: r.getAttribute("data-priority"),
        text: b ? b.textContent : null,
      };
    });
    // A missing badge counts as drift. Without that, "текст совпадает с
    // data-priority" passes vacuously on a build with no badge at all — which
    // is exactly the build this check exists to catch.
    const drift = badges.filter((b) => b.text === null ||
      b.text.replace(/[^0-9-]/g, "") !== String(b.attr)).length;
    return {
      total: rows.length,
      missing: badges.filter((b) => b.text === null).length,
      drift,
      sample: badges.slice(0, 3).map((b) => b.text + " (attr " + b.attr + ")"),
    };
  });
  check("приоритет подписан на каждой карточке", prio.missing === 0,
    prio.total + " карточек, без подписи: " + prio.missing);
  check("подпись приоритета совпадает с порядком списка", prio.drift === 0,
    prio.sample.join(" · "));

  // --- search by id ----------------------------------------------------
  await page.fill(".hlv-search-input", ids[2]);
  await sleep(700);
  const hits = await page.$$eval(".hlv-row", (rs) => rs.map((r) => r.getAttribute("data-task-id")));
  check("поиск по id находит ровно эту карточку",
    hits.length === 1 && hits[0] === ids[2],
    "запрос " + ids[2] + " → " + hits.length + " совпадений");
  await page.fill(".hlv-search-input", "");
  await sleep(600);

  // --- variant 2: 380px and below -> the carousel comes back -------------
  await page.setViewportSize({ width: 360, height: 800 });
  await sleep(2000);
  const small = await probeList(page);
  check("на 360px список снова карусель: одна карточка, следующая peek-ится",
    small.rowWidth > small.listWidth * 0.7 && small.rowWidth < small.listWidth,
    Math.round(small.rowWidth) + "px из " + Math.round(small.listWidth) + "px");
  check("на 360px карточка примагничивается к левому краю",
    small.snapAlign === "start", "scroll-snap-align: " + small.snapAlign);
  check("на 360px листается по карточкам (scroll-snap)",
    /x\s+mandatory/.test(small.snapType), "scroll-snap-type: " + small.snapType);

  // --- бейдж живых воркеров в узкой шапке -------------------------------
  // На телефоне места в шапке нет, а число задач в предложном падеже
  // («на 3 задачах») длинное: там показывается короткая форма («· 3 задачи»),
  // переключаемая CSS, а сам бейдж обязан остаться в пределах экрана.
  const narrowBadge = await page.evaluate(() => {
    const b = document.querySelector(".hlv-header .hlv-workers");
    if (!b) return null;
    const cs = (sel) => {
      const n = b.querySelector(sel);
      return n ? getComputedStyle(n).display : "missing";
    };
    const r = b.getBoundingClientRect();
    const header = document.querySelector(".hlv-header");
    return {
      text: b.textContent,
      wide: cs(".hlv-workers-tasks-wide"),
      compact: cs(".hlv-workers-tasks-compact"),
      width: Math.round(r.width),
      vw: window.innerWidth,
      overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      headerHeight: Math.round(header.getBoundingClientRect().height),
      height: Math.round(r.height),
    };
  });
  check("на 360px бейдж воркеров на месте", !!narrowBadge);
  check("на 360px бейдж показывает короткую форму числа задач",
    !!narrowBadge && narrowBadge.compact !== "none" && narrowBadge.wide === "none",
    narrowBadge && ("wide: " + narrowBadge.wide + ", compact: " + narrowBadge.compact));
  check("на 360px бейдж влезает в экран (страница не едет по горизонтали)",
    !!narrowBadge && narrowBadge.width <= narrowBadge.vw && !narrowBadge.overflow,
    narrowBadge && (narrowBadge.width + "px из " + narrowBadge.vw + "px"));

  // Тап по бейджу на телефоне — единственный способ увидеть, КТО работает:
  // наведения там нет, title не показывается.
  await page.tap(".hlv-header .hlv-workers").catch(async () => {
    await page.click(".hlv-header .hlv-workers");
  });
  await sleep(500);
  const narrowModal = await page.evaluate(() => {
    const m = document.querySelector(".hlv-workers-modal");
    if (!m) return null;
    const r = m.getBoundingClientRect();
    return {
      width: Math.round(r.width),
      vw: window.innerWidth,
      summary: (m.querySelector(".hlv-modal-hint") || {}).textContent || "",
      rows: m.querySelectorAll(".hlv-worker-row").length,
      title: (m.querySelector(".hlv-modal-title") || {}).textContent || "",
    };
  });
  check("на 360px тап по бейджу открывает панель «кто работает»",
    !!narrowModal, narrowModal && narrowModal.title);
  check("панель влезает в узкий экран",
    !!narrowModal && narrowModal.width <= narrowModal.vw,
    narrowModal && (narrowModal.width + "px из " + narrowModal.vw + "px"));
  check("в сводке панели есть числа процессов и задач",
    !!narrowModal && /\d+ воркер/.test(narrowModal.summary),
    narrowModal && narrowModal.summary);
  const closeBtn = await page.$(".hlv-workers-modal .hlv-btn");
  if (closeBtn) {
    await closeBtn.click();
    await sleep(300);
  }
  check("панель закрывается кнопкой",
    !(await page.$(".hlv-workers-modal")));

  // --- desktop must stay a vertical column (regression guard) -----------
  await page.setViewportSize({ width: 1440, height: 900 });
  await sleep(2500);
  const wide = await page.$eval(".hlv-list", (n) => {
    const cs = getComputedStyle(n);
    return { dir: cs.flexDirection, overflowX: cs.overflowX, overflowY: cs.overflowY };
  });
  check("на десктопе список снова вертикальный",
    wide.dir === "column" && wide.overflowY === "auto",
    "flex-direction: " + wide.dir + ", overflow-y: " + wide.overflowY);

  // На десктопе места хватает на длинную форму числа задач — ту, которую
  // просил владелец: бейдж стоит справа от «N running · N queued · …».
  const wideBadge = await page.evaluate(() => {
    const b = document.querySelector(".hlv-header .hlv-workers");
    if (!b) return null;
    const cs = (sel) => {
      const n = b.querySelector(sel);
      return n ? getComputedStyle(n).display : "missing";
    };
    const r = b.getBoundingClientRect();
    const counter = document.querySelector(".hlv-header .hlv-hints");
    const cr = counter.getBoundingClientRect();
    const hr = document.querySelector(".hlv-header").getBoundingClientRect();
    const mid = (x) => (x.top + x.bottom) / 2;
    return {
      text: b.textContent,
      wide: cs(".hlv-workers-tasks-wide"),
      compact: cs(".hlv-workers-tasks-compact"),
      right: Math.round(r.right),
      headerRight: Math.round(hr.right),
      // Одна строка со счётчиками: шапка выравнивает элементы по центру, а
      // слева стоит высокая стопка доски — поэтому сравниваются середины, а
      // не top.
      sameRowAsCounters: Math.abs(mid(r) - mid(cr)) < 8,
    };
  });
  check("на десктопе бейдж показывает длинную форму («на N задачах»)",
    !!wideBadge && wideBadge.wide !== "none" && wideBadge.compact === "none",
    wideBadge && ("wide: " + wideBadge.wide + ", compact: " + wideBadge.compact));
  check("на десктопе бейдж стоит в строке счётчиков и не вылезает из шапки",
    !!wideBadge && wideBadge.sameRowAsCounters && wideBadge.right <= wideBadge.headerRight,
    wideBadge && (wideBadge.right + "px из " + wideBadge.headerRight + "px"));

  check("нет ошибок JS на странице", errors.length === 0, errors.slice(0, 2).join(" | "));

  await browser.close();
  const failed = results.filter((r) => !r.ok);
  console.log("\n=== " + (results.length - failed.length) + "/" + results.length +
    " checks passed (narrow layout, real Chromium) ===");
  if (failed.length) {
    console.log("FAILED: " + failed.map((f) => f.name).join("; "));
    process.exit(1);
  }
})().catch((e) => {
  console.error("HARNESS ERROR:", e && e.stack ? e.stack : e);
  process.exit(2);
});
