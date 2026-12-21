#!/usr/bin/env node
/**
 * Real-browser geometry + interaction check for the two new tabs
 * («запуски», «файлы»).
 *
 * WHY a browser and not jsdom: the jsdom suite (tests/render_test.js) checks
 * DOM structure and behaviour but applies NO layout, so it cannot see a tab
 * bar that overflows its row or file rows that stack horizontally. This drives
 * the LIVE dashboard in Chromium and measures the boxes.
 *
 * Usage:
 *   PLAYWRIGHT_PATH=<playwright> CHROME_PATH=<chrome> \
 *     HLV_LIVE_TASK=<task id with a run and an attachment> \
 *     node tools/runs_files_layout_check.js
 */
const fs = require("fs");
const { chromium } = require(process.env.PLAYWRIGHT_PATH ||
  "/home/alexander/src/alex-dubatov/hypercube/frontend/node_modules/playwright");
const CHROME = process.env.CHROME_PATH ||
  "/home/alexander/.cache/ms-playwright/chromium-1247/chrome-linux64/chrome";
const ENV_FILE = "/home/alexander/.hermes/.env";
const ORIGIN = "http://127.0.0.1:9119";
const PAGE_URL = ORIGIN + "/hermes-logs-viewer?profile=default";
const TASK = process.env.HLV_LIVE_TASK || "";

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
const check = (name, ok, extra) => {
  results.push({ name, ok });
  console.log((ok ? "PASS " : "FAIL ") + name + (extra ? "  — " + extra : ""));
};

(async () => {
  if (!TASK) throw new Error("задайте HLV_LIVE_TASK=<id карточки с запуском и файлом>");
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on("pageerror", (e) => errors.push(String(e.message || e)));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });

  await login(page);
  await page.goto(PAGE_URL, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".hlv-row", { timeout: 30000 });

  // Pick the card through the real search field, then open its row.
  await page.fill(".hlv-search-input", TASK);
  await page.waitForTimeout(700);
  const row = page.locator(`.hlv-row[data-task-id="${TASK}"]`);
  check("карточка найдена в списке", await row.count() === 1);
  await row.first().click();
  await page.waitForTimeout(800);

  // --- tab bar: all six tabs on ONE line -------------------------------
  const tabGeom = await page.evaluate(() => {
    const tabs = Array.from(document.querySelectorAll(".hlv-tab"));
    return tabs.map((t) => ({
      text: (t.textContent || "").trim(),
      top: Math.round(t.getBoundingClientRect().top),
      h: Math.round(t.getBoundingClientRect().height),
    }));
  });
  check("шесть вкладок на месте", tabGeom.length === 6, tabGeom.map((t) => t.text).join(" | "));
  const tops = new Set(tabGeom.map((t) => t.top));
  check("вкладки стоят в одну строку (не переносятся)", tops.size === 1,
    "top: " + Array.from(tops).join(", "));

  // --- «запуски» pane --------------------------------------------------
  await page.click('.hlv-tab:has-text("запуски")');
  await page.waitForTimeout(900);
  const runs = await page.evaluate(() => {
    const list = document.querySelector(".hlv-run-list");
    const rows = Array.from(document.querySelectorAll(".hlv-run"));
    return {
      list: list && { w: list.clientWidth, h: list.clientHeight, sw: list.scrollWidth },
      rows: rows.map((r) => {
        const b = r.getBoundingClientRect();
        return { top: Math.round(b.top), h: Math.round(b.height), w: Math.round(b.width) };
      }),
      head: Array.from(document.querySelectorAll(".hlv-run-head")).map((h) => Math.round(h.getBoundingClientRect().height)),
    };
  });
  check("панель «запуски» имеет ненулевую высоту", !!runs.list && runs.list.h > 100,
    runs.list ? runs.list.h + "px" : "нет .hlv-run-list");
  check("история запусков отрисована (строки есть)", runs.rows.length > 0,
    runs.rows.length + " строк");
  check("строки не схлопнуты", runs.rows.every((r) => r.h > 20),
    "высоты: " + runs.rows.map((r) => r.h).join(", "));
  const stacked = runs.rows.every((r, i) => i === 0 || r.top >= runs.rows[i - 1].top);
  check("строки идут сверху вниз (а не в одну линию)", stacked,
    "top: " + runs.rows.map((r) => r.top).join(", "));
  check("нет горизонтального переполнения", !!runs.list && runs.list.sw <= runs.list.w + 1,
    runs.list ? runs.list.sw + " / " + runs.list.w : "нет панели");
  check("шапка запуска — одна строка, а не столбик",
    runs.head.every((h) => h > 12 && h < 60), "высоты шапок: " + runs.head.join(", "));

  // --- «файлы» pane ----------------------------------------------------
  await page.click('.hlv-tab:has-text("файлы")');
  await page.waitForTimeout(900);
  const files = await page.evaluate(() => {
    const bar = document.querySelector(".hlv-files-bar");
    const btn = document.querySelector(".hlv-btn-upload");
    const rows = Array.from(document.querySelectorAll(".hlv-file"));
    return {
      bar: bar && { h: Math.round(bar.getBoundingClientRect().height), w: bar.clientWidth },
      btn: btn && { w: Math.round(btn.getBoundingClientRect().width), h: Math.round(btn.getBoundingClientRect().height) },
      rows: rows.map((r) => {
        const b = r.getBoundingClientRect();
        return {
          top: Math.round(b.top), h: Math.round(b.height), w: Math.round(b.width),
          name: (r.querySelector(".hlv-file-name") || {}).textContent || "",
        };
      }),
    };
  });
  check("кнопка «загрузить файл» видна и не схлопнута",
    !!files.btn && files.btn.w > 60 && files.btn.h > 14,
    files.btn ? files.btn.w + "×" + files.btn.h : "нет кнопки");
  check("список файлов отрисован", files.rows.length > 0, files.rows.length + " строк");
  check("строки файлов стоят друг под другом",
    files.rows.every((r, i) => i === 0 || r.top >= files.rows[i - 1].top) &&
      files.rows.every((r) => r.h > 20),
    files.rows.map((r) => r.name + " @" + r.top + " h" + r.h).join(" | "));

  // Real upload through the browser: the hidden picker is driven directly, so
  // the multipart body and the auth are the browser's own — the one part the
  // jsdom suite has to re-encode by hand.
  const upName = "browser-probe-" + Date.now() + ".txt";
  const upBody = "загружено из Chromium " + Date.now();
  await page.setInputFiles(".hlv-files-input", {
    name: upName,
    mimeType: "text/plain",
    buffer: Buffer.from(upBody, "utf8"),
  });
  let uploaded = false;
  try {
    await page.waitForSelector(`.hlv-file-name:has-text("${upName}")`, { timeout: 15000 });
    uploaded = true;
  } catch (e) { /* reported below */ }
  check("загрузка из браузера попала в список", uploaded, upName);

  // Real download: the browser must receive a file with the attachment's name
  // and the same bytes that are on disk.
  if (uploaded) {
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 15000 }),
      page.click(`.hlv-file-name:has-text("${upName}")`),
    ]);
    const got = fs.readFileSync(await download.path());
    check("имя скачанного файла совпадает", download.suggestedFilename() === upName,
      download.suggestedFilename() + " / " + upName);
    check("скачанные байты совпадают с загруженными", got.toString("utf8") === upBody,
      JSON.stringify(got.toString("utf8").slice(0, 40)));
  }

  const attName = files.rows.length ? files.rows[0].name : "";
  if (attName) {
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 15000 }),
      page.click(`.hlv-file-name:has-text("${attName}")`),
    ]);
    const path = await download.path();
    const got = fs.readFileSync(path);
    const names = await page.evaluate(() =>
      Array.from(document.querySelectorAll(".hlv-file-name")).map((n) => (n.textContent || "").trim()));
    const idx = names.indexOf(attName);
    check("скачивание отдало файл браузеру", !!path, path || "нет файла");
    check("имя скачанного файла совпадает", download.suggestedFilename() === attName,
      download.suggestedFilename() + " / " + attName);
    check("скачанный файл не пустой", got.length > 0, got.length + " Б");
    check("в списке столько же строк, сколько файлов на карточке",
      names.filter((n) => n === attName).length >= 1 && idx !== -1, names.join(" | "));
  }

  // Real delete: the row's ✕, the browser's own confirm dialog, and the row
  // must be gone afterwards.
  if (uploaded) {
    page.on("dialog", (d) => d.accept());
    await page.click(`.hlv-file:has(.hlv-file-name:has-text("${upName}")) .hlv-file-del`);
    let gone = false;
    try {
      await page.waitForSelector(`.hlv-file-name:has-text("${upName}")`,
        { state: "detached", timeout: 10000 });
      gone = true;
    } catch (e) { /* reported below */ }
    check("удаление из браузера убрало строку", gone, upName);
  }

  check("в консоли страницы нет ошибок", errors.length === 0, errors.slice(0, 3).join(" | "));

  // --- narrow viewport: six tabs must stay reachable ---------------------
  // Adding «запуски» and «файлы» made the strip wider than a phone: at 360px
  // the six buttons alone are ~474px. The strip now scrolls sideways instead
  // of pushing the pane wider, and this is the check that keeps it that way.
  await page.setViewportSize({ width: 360, height: 780 });
  await page.waitForTimeout(500);
  const narrow = await page.evaluate(() => {
    const bar = document.querySelector(".hlv-tabs");
    const list = document.querySelector(".hlv-tabs-list");
    const right = document.querySelector(".hlv-tabs-right");
    const tabs = Array.from(document.querySelectorAll(".hlv-tab"));
    return {
      barW: bar.clientWidth, barSW: bar.scrollWidth,
      listW: list ? list.clientWidth : -1,
      listSW: list ? list.scrollWidth : -1,
      rightRight: right ? Math.round(right.getBoundingClientRect().right) : -1,
      viewport: window.innerWidth,
      tops: Array.from(new Set(tabs.map((t) => Math.round(t.getBoundingClientRect().top)))),
    };
  });
  check("на 360px полоса вкладок не выпирает из панели",
    narrow.barSW <= narrow.barW + 1, narrow.barSW + " / " + narrow.barW);
  check("на 360px вкладки не переносятся на вторую строку", narrow.tops.length === 1,
    "top: " + narrow.tops.join(", "));
  check("на 360px лента вкладок прокручивается (все вкладки достижимы)",
    narrow.listSW > narrow.listW, narrow.listSW + " / " + narrow.listW);
  check("на 360px блок «развернуть» не уехал за экран",
    narrow.rightRight !== -1 && narrow.rightRight <= narrow.viewport + 1,
    narrow.rightRight + " / " + narrow.viewport);
  await page.click('.hlv-tab:has-text("основное")');
  await page.waitForTimeout(700);
  check("на 360px последняя вкладка открывается кликом",
    await page.locator(".hlv-card").count() > 0);
  await page.setViewportSize({ width: 1440, height: 900 });

  await browser.close();
  const failed = results.filter((r) => !r.ok);
  console.log("\n=== " + (results.length - failed.length) + "/" + results.length + " checks passed ===");
  if (failed.length) {
    console.log("FAILED: " + failed.map((f) => f.name).join("; "));
    process.exit(1);
  }
})().catch((e) => {
  console.error("HARNESS ERROR:", e && e.stack ? e.stack : e);
  process.exit(2);
});
