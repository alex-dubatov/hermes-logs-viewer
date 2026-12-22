(function () {
  "use strict";

  var SDK = window.__HERMES_PLUGIN_SDK__;
  if (!SDK) {
    window.console.error("[hermes-logs-viewer] __HERMES_PLUGIN_SDK__ missing");
    return;
  }
  var R = SDK.React;
  var hooks = SDK.hooks;
  var useState = hooks.useState;
  var useEffect = hooks.useEffect;
  var useRef = hooks.useRef;
  var useCallback = hooks.useCallback;
  var fetchJSON = SDK.fetchJSON;
  // Raw authenticated fetch for the files tab: an upload has to be sent as
  // multipart (the browser owns the boundary, so fetchJSON's JSON encoding
  // cannot be used) and a download has to be read as a blob. The host's
  // authedFetch is the only way to carry the dashboard's auth in BOTH modes
  // (loopback token / gated cookie). The fallback keeps an older dashboard
  // from taking the whole tab down: `window.fetch` at least carries the cookie.
  var authedFetch = SDK.authedFetch || function (p, opts) {
    return window.fetch(p, opts);
  };

  var API = "/api/plugins/hermes-logs-viewer";
  // Boards, profiles, task creation and the log itself are served by the
  // bundled kanban plugin, which is mounted at process start and therefore
  // already live. This plugin only owns what the bundled one has no route for
  // (a flat task list across every board, and the live comment thread), so the
  // panel never depends on this plugin's own backend routes going live — those
  // would need a dashboard restart, which is not always available to us.
  var KANBAN_API = "/api/plugins/kanban";
  // Bytes of the log shown when the file is not expanded. The bundled route
  // returns the whole file when `tail` is omitted, which is what "развернуть"
  // asks for; logs rotate at 2 MiB, so an untruncated read stays bounded.
  var TAIL_BYTES = 512 * 1024;
  var MAX_LINES = 3000;
  var MAX_LINES_FULL = 40000;  // cap once the log is expanded from the top
  var TASK_POLL_MS = 2000;
  var LOG_POLL_MS = 1200;
  var TRANSCRIPT_POLL_MS = 2000;  // the live transcript pane, same cadence as the list
  // The model's own tokens (the live reasoning block). Polled faster than the
  // transcript: this is the one thing on the pane that changes every token,
  // and a 2 s beat would make a live stream look like a slideshow.
  var LIVE_POLL_MS = 1000;
  // Persisted "the live strip is collapsed" flag (per browser, not per card:
  // it is a reading preference, like the board filter).
  var LIVE_COLLAPSED_KEY = "hlv.liveCollapsed";
  var BOARDS_POLL_MS = 15000;   // the board list changes rarely
  // The gateway can be stopped/started from a shell, a timer or a crash, so its
  // badge is polled on its own short beat — slower than the task list (nothing
  // changes second to second) and faster than the board list (an operator who
  // just clicked "стоп" expects to see it land).
  var GATEWAY_POLL_MS = 5000;
  var PROFILES_POLL_MS = 30000; // installed profiles change even more rarely
  var FOLLOW_MS = 500;          // autoscroll watchdog cadence
  var BOTTOM_THRESHOLD = 80; // px from the bottom that still counts as "at bottom"
  var ALL_BOARDS = "";       // no board selected: the merged view of every board
  var BOARD_KEY = "hlv.board";      // localStorage key for the board filter
  // How many transcript messages one poll asks for. The store's message ids
  // are monotonic, so a poll only ever asks for what came AFTER the last id
  // it saw — the pane grows, it never re-reads itself.
  var TRANSCRIPT_LIMIT = 200;
  // How many messages the pane RENDERS at once. The cursor keeps advancing
  // past everything that came in, so nothing is skipped — the oldest messages
  // just leave the view, and the DOM cannot grow without bound on a card that
  // works for hours.
  var TRANSCRIPT_MAX_RENDERED = 500;

  var STATUS_LABEL = {
    running: "running",
    scheduled: "scheduled",
    ready: "ready",
    blocked: "blocked",
    review: "review",
    triage: "triage",
    todo: "todo",
    done: "done",
    archived: "archived",
  };

  // What the per-comment delivery chip says. The state is computed by the
  // backend (`_comment_delivery`), which looks for the comment's TEXT in the
  // card's own transcript: the worker's spawn prompt carries the thread, and
  // the mid-run bridge steers new notes in — so "not found" means no worker has
  // read it yet, and deleting it before the next poll genuinely cancels the
  // delivery.
  var COMMENT_DELIVERY = {
    pending: {
      text: "не доставлен",
      title: "воркер ещё не получил этот комментарий — удаление отменит доставку",
    },
    delivered: {
      text: "агент видел",
      title: "комментарий уже в контексте воркера (стартовое задание или заметка в ходе работы) — удаление уберёт только запись",
    },
    own: {
      text: "от воркера",
      title: "это комментарий самого воркера, а не сообщение оператора",
    },
    unknown: {
      text: "доставка ?",
      title: "транскрипт карточки прочитать не удалось — проверить доставку нельзя",
    },
  };

  // Every status gets its own class so each badge is tinted — the colours live
  // in style.css and mirror the bundled Kanban plugin's column dots.
  function statusClass(s) {
    switch (s) {
      case "triage": return "hlv-status triage";
      case "todo": return "hlv-status todo";
      case "scheduled": return "hlv-status scheduled";
      case "ready": return "hlv-status ready";
      case "running": return "hlv-status running";
      case "blocked": return "hlv-status blocked";
      case "review": return "hlv-status review";
      case "done": return "hlv-status done";
      case "archived": return "hlv-status archived";
      default: return "hlv-status idle";
    }
  }

  function timeAgo(ts) {
    if (!ts) return "";
    var d = Date.now() / 1000 - ts;
    if (d < 0) d = 0;
    if (d < 60) return Math.floor(d) + "s";
    if (d < 3600) return Math.floor(d / 60) + "m";
    if (d < 86400) return Math.floor(d / 3600) + "h";
    return Math.floor(d / 86400) + "d";
  }

  // The host's ``fetchJSON`` THROWS on non-2xx (`Error("<status>: <body>")`) and
  // this plugin's own routes answer refusals with `{"error": "..."}` — so a
  // refusal reaches a pane as `409: {"error":"у задачи нет живого воркера…"}`.
  // Unwrap it into the sentence the route actually wrote; anything unparseable
  // is passed through as it came. FastAPI's own `{"detail": "..."}` is read too,
  // because the bundled routes answer in that shape.
  function apiErrorText(res, fallback) {
    var raw = (res && (res.error || res.detail || res.__error)) || fallback || "нет ответа";
    var m = /^\d{3}:\s*([\s\S]*)$/.exec(String(raw));
    if (!m) return String(raw);
    var body = m[1];
    try {
      var parsed = JSON.parse(body);
      if (parsed && typeof parsed.error === "string") return parsed.error;
      if (parsed && typeof parsed.detail === "string") return parsed.detail;
      // FastAPI's 422 detail is a LIST of {loc, msg, type}. Unwrap it into
      // "field: message" so a settings form can show WHICH field was refused
      // (an unsupported key included) instead of raw JSON.
      if (parsed && Array.isArray(parsed.detail)) {
        var parts = [];
        parsed.detail.forEach(function (d) {
          var loc = d && Array.isArray(d.loc) ? d.loc.slice(1).join(".") : "";
          var msg = (d && d.msg) || "недопустимое значение";
          parts.push((loc ? loc + ": " : "") + msg);
        });
        if (parts.length) return parts.join("; ");
      }
    } catch (e) { /* not JSON — fall through to the raw body */ }
    return body || String(raw);
  }

  // Byte counts, shown next to the лог/комментарии tabs. Exact bytes with a
  // thin-space thousands separator — a log window is only meaningful against
  // the file's true size, and a rounded "1.1 МБ" cannot be compared with a
  // byte offset. fmtHuman is the same number for a human, kept in the tooltip.
  var NBSP = " ";

  function fmtBytes(n) {
    n = Math.max(0, Math.floor(Number(n) || 0));
    return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, NBSP) + NBSP + "Б";
  }

  function fmtHuman(n) {
    n = Math.max(0, Number(n) || 0);
    if (n < 1024) return n + " Б";
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + " КБ";
    return (n / 1048576).toFixed(n < 10485760 ? 2 : 1) + " МБ";
  }

  // A duration in seconds as one short token: `42s`, `7m`, `2.4h`. Used by the
  // run history, where the useful question is "how long did that attempt
  // take", not an exact second count.
  function fmtDuration(secs) {
    var s = Math.max(0, Math.floor(Number(secs) || 0));
    if (s < 60) return s + "s";
    if (s < 3600) return Math.round(s / 60) + "m";
    return (s / 3600).toFixed(1) + "h";
  }

  // Русская форма числа: 1 воркер / 2 воркера / 5 воркеров. Правила у всех
  // таких слов (воркер, задача) совпадают — различаются только окончания,
  // поэтому одна функция на все. 11–14 — исключение: «11 воркеров».
  function plural(n, one, few, many) {
    var abs = Math.abs(Math.floor(Number(n) || 0)) % 100;
    if (abs >= 11 && abs <= 14) return many;
    switch (abs % 10) {
      case 1: return one;
      case 2: case 3: case 4: return few;
      default: return many;
    }
  }

  // Фазы живой записи (см. `_worker_rows` в plugin_api.py): процесс работает
  // по своей карточке, процесс доделывает карточку, ушедшую из running, или
  // карточка числится running, а процесса уже нет.
  var WORKER_PHASE_LABEL = {
    running: "работает",
    after: "доделывает",
    stale: "без воркера",
  };

  // An epoch-second timestamp as a local `дд.мм чч:мм`. The run list is read
  // next to a relative age, and "2d" alone cannot say WHICH day an attempt ran.
  function fmtDateTime(ts) {
    var t = Number(ts) || 0;
    if (!t) return "";
    var d = new Date(t * 1000);
    function p2(n) { return (n < 10 ? "0" : "") + n; }
    return p2(d.getDate()) + "." + p2(d.getMonth() + 1) + " " +
      p2(d.getHours()) + ":" + p2(d.getMinutes());
  }

  // An epoch-second timestamp as a local `дд.мм.гггг чч:мм:сс`. The task list
  // must show WHEN a card was created, and a day without hours/minutes/seconds
  // cannot separate two cards made in the same minute — which is exactly the
  // case when a burst of cards is created by one dispatch.
  function fmtDateTimeFull(ts) {
    var t = Number(ts) || 0;
    if (!t) return "";
    var d = new Date(t * 1000);
    function p2(n) { return (n < 10 ? "0" : "") + n; }
    return p2(d.getDate()) + "." + p2(d.getMonth() + 1) + "." + d.getFullYear() +
      " " + p2(d.getHours()) + ":" + p2(d.getMinutes()) + ":" + p2(d.getSeconds());
  }

  // The colour class of a finished run, by the outcome the dispatcher wrote.
  // Three buckets rather than one per word: what a reader needs is "it worked",
  // "it stopped and asked for something" or "it died", and the exact word is
  // printed on the row anyway.
  function runOutcomeClass(name) {
    switch (name) {
      case "completed":
      case "success":
      case "done":
        return "ok";
      case "blocked":
      case "review_requested":
      case "changes_requested":
      case "scheduled":
        return "warn";
      case "crashed":
      case "timed_out":
      case "gave_up":
      case "failed":
      case "spawn_failed":
      case "refused":
      case "interrupted":
      case "reclaimed":
        return "err";
      default:
        return "muted";
    }
  }

  // UTF-8 byte length of a string. The log route reports the file size in
  // bytes while the content arrives as text, so the window's start offset can
  // only be derived by measuring what actually came back.
  var ENCODER = typeof TextEncoder === "function" ? new TextEncoder() : null;

  function byteLen(str) {
    if (!str) return 0;
    if (ENCODER) return ENCODER.encode(str).length;
    // Fallback for a browser without TextEncoder: count the non-ASCII code
    // points as their 2- and 3-byte forms.
    var n = 0;
    for (var i = 0; i < str.length; i++) {
      var c = str.codePointAt(i);
      if (c > 0xffff) i++;
      n += c < 0x80 ? 1 : c < 0x800 ? 2 : 3;
    }
    return n;
  }

  function emptyLog() {
    return {
      lines: [], headTruncated: false, tailDropped: 0, exists: false, size: 0,
      // Where the window begins in the file; 0 = the very first byte. The first
      // read of a window fills it in.
      start: null, loaded: false, expanded: false,
    };
  }

  function readStoredBoard() {
    try {
      return window.localStorage.getItem(BOARD_KEY) || ALL_BOARDS;
    } catch (e) {
      return ALL_BOARDS;
    }
  }

  // The execution-time cap in MINUTES, for the card pane's field. The column
  // behind it speaks seconds; the field speaks minutes — what a human plans
  // in, the same unit the create dialog uses. Both conversions live here, so
  // the two places that show the cap cannot drift apart.
  //
  // A cap that is not a whole number of minutes (the CLI takes seconds) is
  // shown as the exact minute value with a fraction, so nothing is silently
  // rounded on the way in.
  function runtimeMinutes(seconds) {
    var s = Number(seconds) || 0;
    if (!s) return 0;
    var m = s / 60;
    return Number.isInteger(m) ? m : Math.round(m * 100) / 100;
  }

  // The same cap as the field shows it: "∞" for no cap, else the minutes.
  function runtimeLabel(seconds) {
    var s = Number(seconds) || 0;
    if (!s) return "∞";
    return runtimeMinutes(s) + " мин";
  }

  function storeBoard(value) {
    try {
      window.localStorage.setItem(BOARD_KEY, value || ALL_BOARDS);
    } catch (e) {
      /* private mode / disabled storage — the filter just won't persist */
    }
  }

  function boardSlug(t) {
    return t.board || "default";
  }

  // Ключ выбора карточки в левом списке. Голого id мало: «все доски» показывают
  // карточки нескольких досок сразу, а id уникален только внутри доски.
  function taskKey(t) {
    return boardSlug(t) + "/" + (t.id || "");
  }

  // Display order, mirroring the backend's _sort_key, so a task inserted
  // optimistically after create lands where the next poll would put it
  // instead of jumping to the bottom of the list.
  //
  // Within one status: finished cards (done/archived) by completion time,
  // newest first; everything still in flight by priority, highest first. The
  // `ready` group is the exception — see taskSortKey.
  //
  // Status group order. `scheduled` sits AFTER `ready` on purpose: a scheduled
  // card is parked waiting on time and is not dispatchable, so it must not read
  // as "next up" — while the `ready` lane IS the dispatch queue (see
  // taskSortKey, which mirrors the dispatcher's own ORDER BY for that group).
  var STATUS_ORDER = {
    running: 0, ready: 1, scheduled: 2, blocked: 3,
    review: 4, triage: 5, todo: 6, done: 7, archived: 8,
  };

  // Same set the backend uses (plugin_api._CLOSED_STATUSES).
  var CLOSED_STATUSES = { done: 1, archived: 1 };

  // Sort-key backfill cache: taskId -> {priority, completed_at}.
  //
  // /tasks/all is the canonical source of these two fields and it carries them
  // cheaply (one indexed query per board). But the plugin's own Python route is
  // imported when the dashboard PROCESS starts, so a freshly edited
  // plugin_api.py only reaches the browser after
  // `systemctl --user restart hermes-dashboard` — until then /tasks/all answers
  // without them and every priority sorts as 0.
  //
  // The bundled kanban `/board` route returns priority and completed_at and is
  // mounted at process start, so it is ALWAYS live. It is ~4x heavier
  // (169 KB and 25 ms per board against 41 KB / 8 ms), which is why it is only
  // used as a fallback, on a slow 15 s tick, and only for boards that actually
  // have visible tasks — never on the 2 s list poll.
  //
  // `SORT_KEYS_NATIVE` latches as soon as /tasks/all reports the fields
  // themselves; the backfill then stops entirely, so a restarted dashboard
  // pays nothing and this file's fallback becomes dead weight rather than a
  // permanent tax.
  var SORT_KEYS = Object.create(null);
  var SORT_KEYS_NATIVE = false;
  var SORT_KEYS_POLL_MS = 15000;

  // The sort inputs for a task, preferring what /tasks/all reported and
  // falling back to the backfill cache. One place, so the list order, the
  // optimistic insert after create and the rendered data-attributes can never
  // disagree about a card's priority.
  function sortInputs(t) {
    var back = SORT_KEYS[t.id];
    if (back) {
      return {
        priority: t.priority != null ? t.priority : back.priority,
        completed_at: t.completed_at != null ? t.completed_at : back.completed_at,
      };
    }
    return { priority: t.priority || 0, completed_at: t.completed_at || 0 };
  }

  // Board slug as a LATE tiebreak for the merged "все доски" list. It sorts
  // after the card's own keys, so the merged view obeys the single-board rule
  // (status group, then priority / completion) and only falls back to the board
  // when two cards are genuinely equal — which keeps their relative order
  // stable instead of letting the sort shuffle them on every poll. `default`
  // first, then alphabetical: the selector's own order.
  function boardRank(t) {
    var slug = boardSlug(t);
    return [slug === "default" ? 0 : 1, slug];
  }

  function taskSortKey(t) {
    var closed = !!CLOSED_STATUSES[t.status];
    var inp = sortInputs(t);
    var group = STATUS_ORDER[t.status] == null ? 99 : STATUS_ORDER[t.status];
    // `group` is FIRST — status groups are the rule on a single board and stay
    // the rule on "все доски", so a running card from the last board still sits
    // above a done card from the first. Boards do not get a block of their own
    // any more: they only break ties (see boardRank).
    // The `ready` group is the dispatch queue, so it is ordered by the
    // dispatcher's OWN rule — `ORDER BY priority DESC, created_at ASC`
    // (kanban_db_dispatch._lane_rows). The generic keys below tie-break equal
    // priorities by newest activity first, which is the opposite direction; used
    // here the list would advertise an in-progress order the dispatcher does
    // not honour. Mirroring it exactly means the first ready row really is the
    // card that goes in-progress next.
    if (t.status === "ready") {
      return [group,
        -(inp.priority || 0),  // priority DESC
        t.created_at || 0,     // created_at ASC (oldest first)
      ].concat(boardRank(t), [t.id || ""]);
    }
    // A RUNNING card must not move because its worker spoke. The generic keys
    // below tie-break on last_heartbeat_at, which changes on every heartbeat —
    // two equally-prioritised running cards used to swap places whenever either
    // one reported in, reshuffling the list under the cursor. Started-at is
    // stable for the whole run and still meaningful (longest-running first).
    if (t.status === "running") {
      return [group,
        -(inp.priority || 0),
        t.started_at || t.created_at || 0,   // ASC, and never negated
      ].concat(boardRank(t), [t.id || ""]);
    }
    return [group,
      // negated so the array sorts ascending = "highest first"
      closed ? -(inp.completed_at || 0) : -(inp.priority || 0),
      -(t.last_heartbeat_at || 0), -(t.started_at || 0), -(t.created_at || 0),
    ].concat(boardRank(t), [t.id || ""]);
  }

  function compareTasks(a, b) {
    var ka = taskSortKey(a);
    var kb = taskSortKey(b);
    for (var i = 0; i < ka.length; i++) {
      if (ka[i] < kb[i]) return -1;
      if (ka[i] > kb[i]) return 1;
    }
    return 0;
  }

  // The task list scrolls on ONE axis at a time: a vertical column on desktop,
// a horizontal strip on mobile (see the media queries in style.css) — a
// horizontal LIST of several cards above 380px and a one-card CAROUSEL at or
// below it. Everything that moves the list — autoscroll, "did the user take
// over?" — asks which axis is live instead of assuming scrollTop, otherwise a
// selection on a phone scrolls the strip sideways while the code tries to move
// it vertically.
var MOBILE_QUERY = "(max-width: 1023px)";

// "Is the list horizontal?" — true for BOTH mobile variants (list and
// carousel): they differ only in how many cards fit, never in the axis.
function isCarousel() {
  try {
    if (window.matchMedia) return window.matchMedia(MOBILE_QUERY).matches;
  } catch (e) {
    /* no matchMedia — fall through to the width check */
  }
  return (window.innerWidth || 0) < 1024;
}

// Current scroll offset of the list on whichever axis it scrolls.
function listPos(list) {
  if (!list) return 0;
  return isCarousel() ? list.scrollLeft : list.scrollTop;
}

function Page() {
    var tasksState = useState([]);
    var tasks = tasksState[0];
    var setTasks = tasksState[1];
    var tasksRef = useRef([]);
    tasksRef.current = tasks;

    var tasksErrorState = useState("");
    var tasksError = tasksErrorState[0];
    var setTasksError = tasksErrorState[1];

    // Живые процессы-воркеры из `/tasks/all` (см. `_worker_rows` на бэкенде).
    // Это НЕ карточки в running: процесс может ещё доделывать карточку, которая
    // уже ушла из running, — ровно тот случай, ради которого бейдж в шапке и
    // появился. Приходит тем же опросом, что и список задач, отдельного запроса
    // нет. `null` — маршрут ещё не отдаёт `workers` (старый бэкенд после
    // обновления фронтенда): бейджа не будет вовсе, потому что «0 воркеров» в
    // таком случае было бы выдумкой.
    var workersState = useState(null);
    var workers = workersState[0];
    var setWorkers = workersState[1];
    // Открыта панель «кто именно работает» (клик по бейджу).
    var workersOpenState = useState(false);
    var workersOpen = workersOpenState[0];
    var setWorkersOpen = workersOpenState[1];

    // Гейтвей (messaging gateway): state of the systemd --user unit behind the
    // header's start/stop buttons, and whether an action is in flight.
    // `null` means "the backend did not answer" (old build, no systemd) — the
    // block is then not drawn at all rather than showing buttons that would
    // promise something the host cannot do.
    var gatewayState = useState(null);
    var gateway = gatewayState[0];
    var setGateway = gatewayState[1];
    var gatewayBusyState = useState(false);
    var gatewayBusy = gatewayBusyState[0];
    var setGatewayBusy = gatewayBusyState[1];
    // Last answer to a start/stop click, shown next to the buttons.
    var gatewayNoteState = useState({ kind: "", text: "" });
    var gatewayNote = gatewayNoteState[0];
    var setGatewayNote = gatewayNoteState[1];

    var selectedState = useState(null);
    var selected = selectedState[0];
    var setSelected = selectedState[1];
    var selectedRef = useRef(null);
    selectedRef.current = selected;

    // --- Мультивыбор карточек ---------------------------------------------
    // Открыть карточку и ВЫБРАТЬ карточку — разные действия: клик по строке
    // по-прежнему открывает её, галочка слева отмечает для групповой смены
    // состояния. Ключ — «доска/id»: на «все доски» в списке лежат карточки
    // нескольких досок, и голого id для уникальности не хватает.
    var pickedState = useState({});
    var picked = pickedState[0];
    var setPicked = pickedState[1];
    // Групповая запись уходит одним `POST /tasks/bulk` на доску; флаг гасит
    // повторный клик, пока пачка не доехала.
    var pickBusyState = useState(false);
    var pickBusy = pickBusyState[0];
    var setPickBusy = pickBusyState[1];
    // Итог последней групповой смены состояния: «N задач → done» или отказ.
    var pickNoteState = useState({ kind: "", text: "" });
    var pickNote = pickNoteState[0];
    var setPickNote = pickNoteState[1];

    // «Done -> Archive» выбранной доски: own route архивирует все её done
    // карточки. Флаг гасит повторный клик, заметка под кнопкой показывает
    // итог/ошибку; `reloadTasksRef` даёт немедленное обновление списка, не
    // дожидаясь двухсекундного опроса.
    var archiveDoneBusyState = useState(false);
    var archiveDoneBusy = archiveDoneBusyState[0];
    var setArchiveDoneBusy = archiveDoneBusyState[1];
    var archiveDoneNoteState = useState({ kind: "", text: "" });
    var archiveDoneNote = archiveDoneNoteState[0];
    var setArchiveDoneNote = archiveDoneNoteState[1];
    var reloadTasksRef = useRef(null);

    // Отмеченные карточки, сверенные с ТЕКУЩИМ списком: ключи карточек, которых
    // в списке уже нет (доска удалена, карточку убрали), в счёт не идут, и
    // групповая запись по ним не пойдёт.
    function pickTargets() {
      var out = [];
      for (var i = 0; i < tasks.length; i++) {
        if (picked[taskKey(tasks[i])]) out.push(tasks[i]);
      }
      return out;
    }

    function togglePick(t) {
      var key = taskKey(t);
      setPicked(function (prev) {
        var next = {};
        for (var k in prev) {
          if (Object.prototype.hasOwnProperty.call(prev, k)) next[k] = prev[k];
        }
        if (next[key]) delete next[key];
        else next[key] = true;
        return next;
      });
      setPickNote({ kind: "", text: "" });
    }

    function clearPicks() {
      setPicked({});
      setPickNote({ kind: "", text: "" });
    }

    var logState = useState(emptyLog());
    var log = logState[0];
    var setLog = logState[1];
    // Source of truth for the active task's log (state mirrors it for render).
    var logRef = useRef(emptyLog());

    var busyState = useState(false);
    var logBusy = busyState[0];
    var setLogBusy = busyState[1];

    // Comment thread for the selected task (mirrors the built-in Kanban plugin).
    var commentsState = useState([]);
    var comments = commentsState[0];
    var setComments = commentsState[1];
    // A comment POST is in flight (disables the send button).
    var commentBusyState = useState(false);
    var commentBusy = commentBusyState[0];
    var setCommentBusy = commentBusyState[1];
    // Inline error / success line under the composer.
    var commentNoteState = useState({ kind: "", text: "" });
    var commentNote = commentNoteState[0];
    var setCommentNote = commentNoteState[1];
    // Composer draft (controlled textarea).
    var draftState = useState("");
    var draft = draftState[0];
    var setDraft = draftState[1];

    // --- Live transcript (the owner session's own store) ------------------
    //
    // Since v0.22.3 the card is executed by the owner gateway of a profile
    // and the dispatcher only starts a thin client that waits for a receipt —
    // that client writes ONE line into the card's log file, so the worker log
    // (which used to BE the transcript) is now almost empty while the card is
    // still working. The transcript itself lives in the owner profile's
    // session store, and THIS plugin's `/transcript` route reads it.
    //
    // `source` says where the answer came from:
    //   "owner_session" — the store was read (new scheme);
    //   "worker_log"    — the old scheme: the card ran as a worker PROCESS and
    //                     its stdout is the transcript, which the bundled
    //                     kanban route serves — the log pane already shows it;
    //   "none"          — nothing to show.
    var transcriptState = useState({
      messages: [], source: "", session_id: "", store: "",
      next_after: 0, loaded: false, error: "", has_more: false, gen: 0,
      live: {}, events: [], total: 0, segments: [], profiles: [],
    });
    var transcript = transcriptState[0];
    var setTranscript = transcriptState[1];
    // The LIVE layer on top of the transcript: what the agent is doing right
    // now (its activity stamp and counters) and the run's trail of model
    // calls and tools.
    //
    // WHY IT IS NEEDED: the transcript itself is a HISTORY — a message row
    // appears when the model call that produced it ENDS, so between two
    // messages (a long call can take minutes) the pane looks frozen even
    // though the agent is working. The owner session's activity stamp and
    // the profile's log answer "is it alive and what is it doing" without
    // pretending the reasoning itself streams.
    //
    // The events are keyed by their position in the list, so the poll
    // REPLACES them wholesale: the route returns the newest N, and a
    // shrinking trail (rotation) must not leave stale lines behind.
    var transcriptLive = transcript.live || {};
    var transcriptEvents = transcript.events || [];
    // Живой поток модели: токены ТЕКУЩЕГО вызова, пока модель их печатает.
    //
    // Транскрипт — история: строка ассистента появляется, когда вызов модели
    // ЗАКОНЧИЛСЯ. Токены при этом уже есть — их отдаёт ядро подписчикам
    // потока, и плагин один из них (его __init__.py пишет их в plugin-data
    // профиля-владельца). Роут /tasks/{id}/live собирает этот файл в текст
    // текущего вызова, а панель рисует его последним блоком списка.
    var liveStreamState = useState({
      task_id: "", available: false, streaming: false, reasoning: "", text: "",
      reason: "", model: "", turn_id: "", iteration: 0, ended: false,
      age_s: null, error: "", reasoning_enabled: true,
    });
    var liveStream = liveStreamState[0];
    var setLiveStream = liveStreamState[1];
    // Свёрнута ли верхняя полоса (та, где active activity и след запуска).
    // Это читательская настройка, а не свойство карточки: состояние живёт в
    // localStorage, чтобы не разворачивать полосу заново на каждой карточке.
    var liveCollapsedState = useState(function () {
      try {
        return window.localStorage.getItem(LIVE_COLLAPSED_KEY) === "1";
      } catch (e) {
        return false;
      }
    });
    var liveCollapsed = liveCollapsedState[0];
    var setLiveCollapsed = liveCollapsedState[1];
    // Bumped whenever NEW messages arrive. The auto-scroll effect keys on it
    // instead of the message COUNT: the pane renders at most
    // TRANSCRIPT_MAX_RENDERED messages, so on a long-running card the count
    // stops changing while the content keeps growing — and an effect keyed on
    // the count would stop following the tail exactly when the card gets
    // interesting.
    var transcriptGenRef = useRef(0);
    // The transcript of the card that is on screen. Kept next to the log's own
    // cache, so switching cards back and forth does not re-read the store.
    // Value: {messages: [...], cursor: <last message id>}.
    var transcriptCacheRef = useRef(new Map());
    // The DOM element that scrolls the transcript pane.
    var transcriptScrollRef = useRef(null);
    // scrollTop this plugin last set on the TRANSCRIPT pane. A scroll event
    // landing on it is ours — including the browser's clamp-to-0 when the
    // pane's content is swapped for a shorter one — and must not read as
    // "the user took over".
    var selfTranscriptScrollRef = useRef(0);
    // Whether a transcript fetch is in flight (one at a time, like the log).
    var transcriptBusyRef = useRef(false);
    // Whether the transcript pane is pinned to its newest message. A manual
    // scroll drops the pin until the user jumps back down.
    var transcriptAtBottomState = useState(true);
    var transcriptAtBottom = transcriptAtBottomState[0];
    var setTranscriptAtBottom = transcriptAtBottomState[1];
    // The SAME flag through a ref: the transcript poll does not depend on it
    // (adding it would restart the 2 s poll on every scroll), so the state it
    // closes over would be frozen. The ref always answers for right now.
    var transcriptAtBottomRef = useRef(true);
    transcriptAtBottomRef.current = transcriptAtBottom;
    // PER-CARD scroll mode, exactly like the log pane's `modeRef`: "bottom"
    // follows the tail, "fixed" means the reader picked a spot and the pane
    // stays there.
    //
    // Why per card and not one global flag: the flag used to be global, so
    // scrolling up on one card left it "not at the bottom" for the NEXT card
    // too — and a card that opens at its first message instead of its last
    // reads as "autoscroll is broken". Each card now follows its own tail.
    var transcriptModeRef = useRef(new Map());
    var transcriptTopRef = useRef(new Map());
    // The events box of the live strip: a short, scrolling window on the
    // run's trail. It is pinned to its NEWEST line — the trail reads top
    // down, and the line that matters is the last one.
    var transcriptEventsRef = useRef(null);
    // Whether the reader scrolled the trail AWAY from its bottom. The box
    // re-pins itself only while they have not; once they pick a spot, it
    // stays there instead of yanking them back on every poll.
    var transcriptEventsPinnedRef = useRef(true);
    // scrollTop this plugin last set on the trail: a scroll event landing
    // on it is ours and must not read as "the reader took over".
    var selfEventsScrollRef = useRef(0);
    // The reasoning of a message opens ITSELF.
    //
    // The operator asked for the reasoning blocks to be expanded by default
    // ("блок рассуждений всегда должен быть по умолчанию развернут"), so
    // EVERY reasoning block opens, not only the newest one.
    //
    // The open is done in a MOUNT callback, not an ``open`` prop: the pane
    // re-renders on every poll, and a prop would be re-applied each time —
    // quietly re-opening a block the reader had just folded away. The mount
    // callback fires once, when the block appears; after that the reader is
    // in charge of it.
    var autoOpenReasoning = useCallback(function (node) {
      if (!node) return;
      node.open = true;
    }, []);

    // --- Task card: the "основное" tab ------------------------------------
    // Read/written through the bundled plugin's task routes: GET /tasks/{id}
    // carries the full body, PATCH /tasks/{id} with {body}/{title}/{priority}
    // saves it — all already live, so no route is added here.
    var descState = useState(null);
    var desc = descState[0];
    var setDesc = descState[1];
    // Editor mode + its own draft, so polling never clobbers what is typed.
    var descEditState = useState(false);
    var descEdit = descEditState[0];
    var setDescEdit = descEditState[1];
    // The SAME flag through a ref. The description poller below must read it
    // live, and it cannot: that effect deliberately leaves `descEdit` out of
    // its deps (adding it would restart the 5 s poll on every keystroke), so
    // the `descEdit` it closes over is frozen at mount time — `false`, because
    // the editor only opens later. Its "never overwrite an open editor" guard
    // was therefore dead code, and every tick overwrote the textarea with the
    // server body — mid-edit text vanished within 5 s, and on a card whose
    // body was empty the field went blank. The ref has no such restriction: it
    // always answers for right now, and the poller keeps its cadence.
    var descEditRef = useRef(false);
    descEditRef.current = descEdit;
    var descDraftState = useState("");
    var descDraft = descDraftState[0];
    var setDescDraft = descDraftState[1];
    // ONE busy flag for every write of this pane (body, title, priority,
    // state): they all go through the same PATCH route, and two of them in
    // flight at once would race each other over the same row.
    //
    // Named `cardBusy`, not `busy`: the log poller above already owns a
    // `busyState` pair for its own fetch flag, and two `var busyState` in one
    // scope would silently shadow the first — the log's spinner would freeze
    // on the first render that reached the second declaration.
    var cardBusyState = useState(false);
    var cardBusy = cardBusyState[0];
    var setCardBusy = cardBusyState[1];
    // ONE note line for all of them: the last write's result, or the refusal
    // the route answered with.
    var noteState = useState({ kind: "", text: "" });
    var note = noteState[0];
    var setNote = noteState[1];

    // --- Run history + attachments (their own tabs) -------------------------
    // Both lists come from the SAME bundled `GET /tasks/{id}` the card pane
    // already reads: it returns `runs` and `attachments` alongside the task,
    // so neither tab needs a route of its own (a route of ours would only go
    // live after a dashboard restart). The poll below fills them together.
    var runsState = useState([]);
    var runs = runsState[0];
    var setRuns = runsState[1];
    var attsState = useState([]);
    var attachments = attsState[0];
    var setAttachments = attsState[1];
    // Upload/delete of the files tab: one busy flag and one note line, the same
    // shape the card pane uses for its writes.
    var attBusyState = useState(false);
    var attBusy = attBusyState[0];
    var setAttBusy = attBusyState[1];
    var attNoteState = useState({ kind: "", text: "" });
    var attNote = attNoteState[0];
    var setAttNote = attNoteState[1];
    // The hidden <input type="file"> the "загрузить файл" button clicks.
    var attFileRef = useRef(null);
    // Re-reads the card detail NOW (set by the poller's effect). Upload and
    // delete call it so the row appears/disappears without waiting a tick.
    var detailReloadRef = useRef(null);

    // --- Title editing (the pencil next to the title) ----------------------
    // The draft lives apart from `desc`, so the 5 s poll cannot overwrite what
    // is being typed. The pencil opens the field and becomes the save ("✓").
    var titleEditState = useState(false);
    var titleEdit = titleEditState[0];
    var setTitleEdit = titleEditState[1];
    // Same ref trick as `descEdit`: the poller must see the CURRENT flag, and
    // the closed-over value would be frozen at mount time.
    var titleEditRef = useRef(false);
    titleEditRef.current = titleEdit;
    var titleDraftState = useState("");
    var titleDraft = titleDraftState[0];
    var setTitleDraft = titleDraftState[1];

    // --- Priority (the pencil next to the priority value) ------------------
    // A plain PATCH /tasks/{id} call against the bundled plugin — the same
    // route the body editor already uses. The poll must not overwrite an open
    // field, so the flag is read through a ref (same trick as `descEdit`).
    var metaEditState = useState(false);
    var metaEdit = metaEditState[0];
    var setMetaEdit = metaEditState[1];
    var metaEditRef = useRef(false);
    metaEditRef.current = metaEdit;
    var metaDraftState = useState("0");
    var metaDraft = metaDraftState[0];
    var setMetaDraft = metaDraftState[1];

    // --- Runtime (the execution-time cap) --------------------------------
    // The cap is NOT editable through the bundled plugin: its PATCH body has
    // no such field, so this plugin writes the column through its own route
    // (PATCH /tasks/{id}/runtime). The field speaks MINUTES — what a human
    // plans in, the same unit as the create dialog — and the route speaks
    // seconds, so the conversion happens here, once.
    var runtimeEditState = useState(false);
    var runtimeEdit = runtimeEditState[0];
    var setRuntimeEdit = runtimeEditState[1];
    var runtimeEditRef = useRef(false);
    runtimeEditRef.current = runtimeEdit;
    var runtimeDraftState = useState("0");
    var runtimeDraft = runtimeDraftState[0];
    var setRuntimeDraft = runtimeDraftState[1];

    // --- Executor (the pencil next to the assignee) -----------------------
    // Written through the SAME bundled PATCH: its body already carries
    // `assignee` (an empty string unassigns), so no route of our own is
    // needed. The editor is a combobox of installed profiles — the same list
    // the create form offers — rather than a free-text field, because a typo
    // in a profile name leaves the card in `ready` with nobody to run it.
    var assigneeEditState = useState(false);
    var assigneeEdit = assigneeEditState[0];
    var setAssigneeEdit = assigneeEditState[1];
    // Same ref trick as the other editors: the poller reads the CURRENT flag.
    var assigneeEditRef = useRef(false);
    assigneeEditRef.current = assigneeEdit;
    var assigneeDraftState = useState("");
    var assigneeDraft = assigneeDraftState[0];
    var setAssigneeDraft = assigneeDraftState[1];

    var showArchivedState = useState(false);
    var showArchived = showArchivedState[0];
    var setShowArchived = showArchivedState[1];
    var showArchivedRef = useRef(showArchived);
    showArchivedRef.current = showArchived;

    // Bumped by the sort-key backfill when it fills priority/completed_at
    // from the bundled /board route, so the list re-renders in the new order.
    var sortTickState = useState(0);
    var sortTick = sortTickState[0];
    var setSortTick = sortTickState[1];

    // Board filter for the left list. ALL_BOARDS ("") = no board selected,
    // which is the merged view of every board; a horizontal board list at the
    // top selects one board at a time, with no separate "all boards" item.
    var boardState = useState(readStoredBoard());
    var board = boardState[0];
    var setBoard = boardState[1];
    var boardRef = useRef(board);
    boardRef.current = board;

    var boardsState = useState([]);
    var boards = boardsState[0];
    var setBoards = boardsState[1];

    // Board view: "tasks" is the usual list + card panes, "settings" shows the
    // selected board's own properties. Only meaningful while a board is
    // selected; clearing the board falls back to the tasks view.
    var boardViewState = useState("tasks");
    var boardView = boardViewState[0];
    var setBoardView = boardViewState[1];
    // Board archive confirmation dialog: null = closed, else the board slug
    // whose modal is open. The board is only archived after the explicit
    // confirm button — opening the modal changes nothing on the server.
    var archiveBoardState = useState(null);
    var archiveBoard = archiveBoardState[0];
    var setArchiveBoard = archiveBoardState[1];
    var archiveBoardBusyState = useState(false);
    var archiveBoardBusy = archiveBoardBusyState[0];
    var setArchiveBoardBusy = archiveBoardBusyState[1];
    var archiveBoardErrorState = useState("");
    var archiveBoardError = archiveBoardErrorState[0];
    var setArchiveBoardError = archiveBoardErrorState[1];
    // Short-lived outcome note in the board block ("доска … в архиве").
    var boardNoteState = useState({ kind: "", text: "" });
    var boardNote = boardNoteState[0];
    var setBoardNote = boardNoteState[1];
    // Board settings draft: the EDITABLE subset of the selected board (the six
    // fields the strict PATCH /boards/{slug} accepts). `null` (or a draft of
    // another board) means "no unsaved edits" — the pane then shows the board's
    // current values. Read-only fields never enter the draft.
    var boardDraftState = useState(null);
    var boardDraft = boardDraftState[0];
    var setBoardDraft = boardDraftState[1];
    var boardSaveBusyState = useState(false);
    var boardSaveBusy = boardSaveBusyState[0];
    var setBoardSaveBusy = boardSaveBusyState[1];
    var boardSaveErrorState = useState("");
    var boardSaveError = boardSaveErrorState[0];
    var setBoardSaveError = boardSaveErrorState[1];

    // One mapper for the bundled `/boards` payload. The settings pane reads
    // every field, so the full board object is kept here (not only the four
    // fields the switcher itself needed).
    function mapBoard(b) {
      // Title is the human-readable board name; never fall back to the raw
      // slug here — boardTitle() humanizes a missing name instead.
      var boardTitleText = String(b.title || b.name || "").trim();
      return {
        slug: b.slug,
        name: b.name || boardTitleText,
        title: boardTitleText,
        description: b.description || "",
        icon: b.icon || "",
        color: b.color || "",
        default_workdir: b.default_workdir || "",
        default_workspace_kind: b.default_workspace_kind || "scratch",
        project_id: b.project_id || "",
        project_name: b.project_name || "",
        created_at: b.created_at || null,
        archived: b.archived === true,
        is_current: b.is_current === true,
        counts: b.counts || {},
        total: typeof b.total === "number" ? b.total : 0,
        db_path: b.db_path || "",
      };
    }

    // The editable subset of a board for the settings form. Only the six
    // fields the strict PATCH accepts go in; read-only attributes (slug,
    // created_at, archived, db_path, is_current, counts, total,
    // default_workspace_kind, project_name) are never part of a draft and
    // therefore can never be sent back.
    function boardDraftFrom(b) {
      if (!b) return null;
      return {
        slug: b.slug,
        name: b.name || "",
        description: b.description || "",
        icon: b.icon || "",
        color: b.color || "",
        default_workdir: b.default_workdir || "",
        project_id: b.project_id || "",
      };
    }

    // Pull the board list now (used by the poller and right after archiving a
    // board so the tab disappears without waiting for the 15 s tick).
    function loadBoards() {
      return fetchJSON(KANBAN_API + "/boards").then(function (r) {
        if (!r || r.__error || !r.boards) return r;
        setBoards(r.boards.map(mapBoard));
        setCurrentBoard(r.current || "");
        return r;
      });
    }

    // --- Search over title + description ----------------------------------
    // Filters the left list as the user types (no debounce, no Enter).
    var queryState = useState("");
    var query = queryState[0];
    var setQuery = queryState[1];
    var queryRef = useRef(query);
    queryRef.current = query;
    // taskId -> lowercased `body`, used for description matches. The bundled
    // `/board` route is the only one that returns the FULL body, so it is read
    // from there — lazily, the first time a query is typed, and cached after
    // that. Title matches need no fetch at all, so typing never waits on it.
    var searchRef = useRef({ bodies: new Map(), loading: false, refreshing: false });
    // Bumped when the description index lands so the render re-runs.
    var searchTickState = useState(0);
    var searchTick = searchTickState[0];
    var setSearchTick = searchTickState[1];

    // The board the bundled route reports as current (`GET /boards` → `current`).
    // The create form offers it as a hint, but never selects it implicitly.
    var currentBoardState = useState("");
    var currentBoard = currentBoardState[0];
    var setCurrentBoard = currentBoardState[1];

    // Installed Hermes profiles — the create form's assignee picker. Each entry
    // carries the profile's own `model` + `provider` (the bundled route reads
    // them off the profile's config.yaml), which is the create form's DEFAULT
    // model: a card with no override runs on exactly that pair.
    var profilesState = useState([]);
    var profiles = profilesState[0];
    var setProfiles = profilesState[1];

    // Providers + their curated models for the create form's model picker.
    // `null` = not fetched yet; the list is static enough to keep forever.
    var modelCatalogState = useState(null);
    var modelCatalog = modelCatalogState[0];
    var setModelCatalog = modelCatalogState[1];

    // Projects for the create form's project picker, each carrying the board it
    // belongs to. Read from THIS plugin's `/projects`, not the bundled kanban
    // one: that route lists every project but omits `board_slug`, so it cannot
    // answer "which projects does this board have" (see plugin_api.py).
    var projectsState = useState([]);
    var projects = projectsState[0];
    var setProjects = projectsState[1];

    // --- New-task form -------------------------------------------------
    var createOpenState = useState(false);
    var createOpen = createOpenState[0];
    var setCreateOpen = createOpenState[1];
    var draftTitleState = useState("");
    var draftTitle = draftTitleState[0];
    var setDraftTitle = draftTitleState[1];
    var draftBodyState = useState("");
    var draftBody = draftBodyState[0];
    var setDraftBody = draftBodyState[1];
    var draftAssigneeState = useState("");
    var draftAssignee = draftAssigneeState[0];
    var setDraftAssignee = draftAssigneeState[1];
    // The model pair the card will run with. Both start EMPTY (no profile, so
    // no pair to show); picking a profile fills them from that profile, which
    // is why an untouched picker means "the worker's own model" and writes
    // nothing to the card. "" provider = "как в профиле".
    var draftProviderState = useState("");
    var draftProvider = draftProviderState[0];
    var setDraftProvider = draftProviderState[1];
    var draftModelState = useState("");
    var draftModel = draftModelState[0];
    var setDraftModel = draftModelState[1];
    var draftPriorityState = useState("0");
    var draftPriority = draftPriorityState[0];
    var setDraftPriority = draftPriorityState[1];
    // Default board for the create form: the board selected in the header
    // filter, or empty (ALL_BOARDS — the merged view) when none is selected.
    // The form still requires an explicit board: with a header selection it
    // opens on that board, and with none it opens empty (no silent fallback
    // to `default`). `boardHint` only names where the task would land.
    var draftBoardState = useState("");
    var draftBoard = draftBoardState[0];
    var setDraftBoard = draftBoardState[1];
    // Project this card belongs to, as a project id ("" = no project). Stored
    // by id, never by slug: the payload is a contract with
    // `kanban_db.create_task`, and an id is the only form it can resolve
    // without a slug→id lookup that could drift.
    var draftProjectState = useState("");
    var draftProject = draftProjectState[0];
    var setDraftProject = draftProjectState[1];
    // Per-task runtime cap in MINUTES; 0 = бесконечно (no cap). The bundled
    // POST /tasks takes max_runtime_seconds, so the form collects minutes (what
    // a human plans in) and converts once on submit.
    var draftRuntimeState = useState("0");
    var draftRuntime = draftRuntimeState[0];
    var setDraftRuntime = draftRuntimeState[1];
    // Initial status: `ready` (default), `todo`, `triage`, `blocked` or
    // `scheduled`. The core create route only parks a task in triage/blocked;
    // `todo` and `scheduled` are reached by a follow-up PATCH, exactly as a
    // drag to that column does in the built-in plugin.
    var draftStatusState = useState("ready");
    var draftStatus = draftStatusState[0];
    var setDraftStatus = draftStatusState[1];
    var draftWsKindState = useState("scratch");
    var draftWsKind = draftWsKindState[0];
    var setDraftWsKind = draftWsKindState[1];
    var draftWsPathState = useState("");
    var draftWsPath = draftWsPathState[0];
    var setDraftWsPath = draftWsPathState[1];
    var createBusyState = useState(false);
    var createBusy = createBusyState[0];
    var setCreateBusy = createBusyState[1];
    var createNoteState = useState({ kind: "", text: "" });
    var createNote = createNoteState[0];
    var setCreateNote = createNoteState[1];

    // "развернуть лог": load the file from byte 0 instead of only its tail.
    // Per task (taskId -> bool) and mirrored into `expanded` for rendering.
    var expandState = useState({});
    var expanded = expandState[0];
    var setExpanded = expandState[1];
    // Bumped by toggleExpand to re-run the log-polling effect with the new
    // expanded flag. Declared here (with the other state) because the log
    // effect below lists it in its deps — a `var` assigned further down would
    // still be undefined when that deps array is evaluated.
    var expandTickState = useState(0);
    var expandTick = expandTickState[0];
    var setExpandTick = expandTickState[1];

    var atBottomState = useState(true);
    var atBottom = atBottomState[0];
    var setAtBottom = atBottomState[1];

    // Which pane the right side shows: "main" (the card itself), "log" (live
    // tail), "transcript" (the card's conversation), "comments" (the thread),
    // "runs" (its attempts) or "files" (its attachments).
    //
    // "основное" is BOTH the first tab and the default: a card is opened to be
    // read and acted on (state, priority, «оборвать воркер»), not to watch its
    // log. The log is one click away and keeps its own scroll/poll behaviour.
    var paneState = useState("main");
    var pane = paneState[0];
    var setPane = paneState[1];
    // The SAME through a ref: the transcript's watchdog runs on a timer that
    // must not be restarted on every pane switch, so it cannot close over
    // `pane` (that value would be frozen at mount time).
    var paneRef = useRef(pane);
    paneRef.current = pane;

    // The DOM element that scrolls.
    var scrollRef = useRef(null);
    // The left task list: its scrolling element plus a taskId -> row lookup so
    // autoscroll can ask "is the selected row still on screen?".
    var listRef = useRef(null);
    var rowRefs = useRef(new Map());
    // Auto-scroll arm for the list: re-armed on every selection / board switch,
    // dropped as soon as the user scrolls the list themselves.
    var listFollowRef = useRef(true);
    // scrollTop (desktop) / scrollLeft (mobile carousel) we set ourselves. A
    // scroll event that lands on it is our own jump — including the clamp the
    // browser fires when a re-render shrinks the list — and must not read as
    // "the user took over".
    var selfScrollTopRef = useRef(0);
    // The comments thread scroll container (auto-follow the newest comment).
    var commentsScrollRef = useRef(null);
    // Re-reads the thread now (set by the poller's effect). Used after a
    // successful POST so the new comment appears without waiting a tick.
    var commentsReloadRef = useRef(null);
    // scrollTop this plugin last set on the LOG pane. A scroll event landing on
    // it is ours — including the browser's clamp-to-0 when the pane's content
    // is swapped for a shorter window — and must not be read as "the user took
    // over" (which would unpin an expanded window from its top anchor).
    var selfLogScrollRef = useRef(0);
    // Whether a log fetch for the active task is in flight.
    var busyRef = useRef(false);

    // Per-task memory so switching back "continues from where you left off".
    // cache:  taskId -> {lines, headTruncated, exists, size, offset, loaded}
    // mode:   taskId -> "bottom" (auto-follow) | "fixed" (reading a spot)
    // top:    taskId -> scrollTop px (meaningful only when mode === "fixed")
    var cacheRef = useRef(new Map());
    var modeRef = useRef(new Map());
    var topRef = useRef(new Map());
    // Pending one-shot scroll restoration {id, mode, top} applied after the
    // restored content has actually painted.
    var restoreRef = useRef(null);
    // Per-task "развернуть лог" flag; `expanded` state mirrors it for render.
    // Read through a ref so flipping it can restart the log poller without
    // re-running (and re-selecting) anything else.
    var expandRef = useRef({});
    expandRef.current = expanded;

    var api = useCallback(
      function (path, opts) {
        return fetchJSON(API + path, opts).catch(function (e) {
          return { __error: String((e && e.message) || e) };
        });
      },
      []
    );

    // Board a task belongs to (log files live per board).
    var boardOf = useCallback(function (taskId) {
      var list = tasksRef.current;
      for (var i = 0; i < list.length; i++) {
        if (list[i].id === taskId) return list[i].board || "default";
      }
      return "default";
    }, []);

    // All tasks across every board, polled.
    useEffect(function () {
      var stop = false;
      function tick() {
        api("/tasks/all").then(function (r) {
          if (stop) return;
          if (r.__error) {
            setTasksError(r.__error);
            return;
          }
          setTasksError("");
          setTasks(r.tasks || []);
          setWorkers(Array.isArray(r.workers) ? r.workers : null);
          if (!selectedRef.current && r.tasks && r.tasks.length) {
            // first selection: the most recently active, non-archived task
            // (restricted to the chosen board, when one is chosen)
            var filter = boardRef.current;
            var pick = r.tasks.filter(function (t) {
              if (t.status === "archived") return false;
              return filter === ALL_BOARDS || boardSlug(t) === filter;
            })[0];
            if (pick) setSelected(pick.id);
          }
        });
      }
      tick();
      reloadTasksRef.current = tick;
      var h = setInterval(tick, TASK_POLL_MS);
      return function () {
        stop = true;
        reloadTasksRef.current = null;
        clearInterval(h);
      };
    }, [api]);

    // Board list for the selector. Boards come and go rarely — poll slowly.
    // Each entry keeps board.json's `default_workdir` (the project directory) and
    // `default_workspace_kind`, which the bundled route derives by probing the
    // workdir for a git toplevel: worktree for a repo, dir otherwise. The create
    // form copies both straight into its workspace row, so the form offers a
    // git worktree for a repo-backed board without re-probing anything here.
    useEffect(function () {
      var stop = false;
      function tick() {
        if (stop) return;
        loadBoards().catch(function () {});
      }
      tick();
      var h = setInterval(tick, BOARDS_POLL_MS);
      return function () {
        stop = true;
        clearInterval(h);
      };
    }, []);

    // Состояние гейтвея. Own route (`/gateway`), because the bundled kanban
    // plugin knows nothing about systemd units. An answer without `state` (an
    // older backend still running from before this route existed) clears the
    // value, so the header hides the block instead of drawing dead buttons.
    useEffect(function () {
      var stop = false;
      function tick() {
        api("/gateway").then(function (r) {
          if (stop) return;
          if (r && r.__error) { setGateway(null); return; }
          if (!r || !r.state) { setGateway(null); return; }
          setGateway(r);
        });
      }
      tick();
      var h = setInterval(tick, GATEWAY_POLL_MS);
      return function () {
        stop = true;
        clearInterval(h);
      };
    }, [api]);

    // Start / stop the gateway. The answer carries the state read AFTER the
    // action, so the badge shows what actually happened rather than what was
    // asked for; a failure keeps systemctl's own words in the note.
    function controlGateway(action) {
      if (gatewayBusy) return;
      setGatewayBusy(true);
      setGatewayNote({ kind: "", text: "" });
      api("/gateway/" + action, { method: "POST" }).then(function (r) {
        setGatewayBusy(false);
        if (!r || r.__error) {
          setGatewayNote({ kind: "err", text: (r && r.__error) || "нет ответа" });
          return;
        }
        if (r.state) setGateway(r);
        if (r.ok === false) {
          setGatewayNote({
            kind: "err",
            text: "не удалось: " + (r.error || r.stderr || r.stdout || "?"),
          });
        } else {
          setGatewayNote({
            kind: "ok",
            text: action === "stop" ? "остановлен" : "запущен",
          });
        }
        setTimeout(function () {
          setGatewayNote(function (n) {
            return n.kind === "ok" ? { kind: "", text: "" } : n;
          });
        }, 2500);
      });
    }

    // Project list for the create form, on the same slow cadence as boards.
    // Fetched unfiltered (every project at once) and narrowed to the chosen
    // board in the browser: the picker only ever shows one board's projects, so
    // a refetch on every board switch would be a round-trip for a set that is
    // already in memory. `board_slug` is what makes that narrowing correct.
    useEffect(function () {
      var stop = false;
      function tick() {
        fetchJSON(API + "/projects").then(function (r) {
          if (stop || r.__error || !r.projects) return;
          setProjects(
            r.projects.map(function (p) {
              return {
                id: p.id,
                slug: p.slug,
                name: p.name || p.slug,
                primary_path: p.primary_path || "",
                board_slug: p.board_slug || "",
                // Server-side git probe. Coerced to a strict boolean and
                // defaulted to false: the field is optional by contract, and a
                // missing/null value must read as "not a repo" so the form
                // falls back to the board's own recommendation.
                primary_is_repo: p.primary_is_repo === true,
              };
            })
          );
        }).catch(function () {});
      }
      tick();
      var h = setInterval(tick, BOARDS_POLL_MS);
      return function () {
        stop = true;
        clearInterval(h);
      };
    }, []);

    // Description index for search, built lazily on the first non-empty query.
    //
    // `/tasks/all` (this plugin's route) carries title but not the body, so
    // description matches need the bundled `/board` route, which returns the
    // full body per card. That route is per-board, so one request per board is
    // fired once and cached in `searchRef` — typing never re-fetches. A stale
    // body (edited on the description tab, or a task created since) is picked up
    // by the periodic refresh below.
    useEffect(function () {
      var q = (query || "").trim();
      if (!q) return;
      var index = searchRef.current;
      if (index.loading || index.refreshing) return;
      // A board may not have been listed yet on the very first keystroke; wait
      // for the boards poll rather than indexing nothing.
      if (!boards.length) return;
      index.loading = true;
      Promise.all(
        boards.map(function (b) {
          return fetchJSON(
            KANBAN_API + "/board?include_archived=true&board=" + encodeURIComponent(b.slug)
          ).then(function (r) {
            var out = [];
            if (!r || r.__error || !r.columns) return out;
            for (var i = 0; i < r.columns.length; i++) {
              var ts = r.columns[i].tasks || [];
              for (var j = 0; j < ts.length; j++) {
                if (ts[j].id) out.push([ts[j].id, (ts[j].body || "").toLowerCase()]);
              }
            }
            return out;
          }).catch(function () { return []; });
        })
      ).then(function (perBoard) {
        var bodies = new Map();
        for (var i = 0; i < perBoard.length; i++) {
          for (var j = 0; j < perBoard[i].length; j++) {
            bodies.set(perBoard[i][j][0], perBoard[i][j][1]);
          }
        }
        index.bodies = bodies;
        index.loading = false;
        setSearchTick(function (n) { return n + 1; });
      });
    }, [query, boards]);

    // Keep the index honest while a query is active: a card whose body was
    // edited (or created) after the index was built would otherwise never match
    // on description. 15 s mirrors the boards poll — search stays responsive and
    // this costs one request per board only while the user is typing.
    useEffect(function () {
      if (!(query || "").trim()) return;
      var index = searchRef.current;
      var h = setInterval(function () {
        if (index.loading || index.refreshing) return;
        index.refreshing = true;
        fetchJSON(KANBAN_API + "/board?include_archived=true&board=" +
          encodeURIComponent(board === ALL_BOARDS ? (currentBoard || "default") : board))
          .then(function (r) {
            index.refreshing = false;
            if (!r || r.__error || !r.columns) return;
            for (var i = 0; i < r.columns.length; i++) {
              var ts = r.columns[i].tasks || [];
              for (var j = 0; j < ts.length; j++) {
                if (ts[j].id) index.bodies.set(ts[j].id, (ts[j].body || "").toLowerCase());
              }
            }
            setSearchTick(function (n) { return n + 1; });
          }).catch(function () { index.refreshing = false; });
      }, 15000);
      return function () { clearInterval(h); };
    }, [query, board, currentBoard]);

    // Match a task against the query. The id is searched as well as the title
    // and the body: an id is how a task is referred to everywhere else (board
    // links, log filenames, chat), so pasting `t_2d2e4f8f` into the search box
    // has to find that one card — and unlike the body, the id needs no index,
    // so the hit appears on the very first keystroke.
    function matchesQuery(t) {
      var q = (query || "").trim().toLowerCase();
      if (!q) return true;
      if ((t.id || "").toLowerCase().indexOf(q) !== -1) return true;
      if ((t.title || "").toLowerCase().indexOf(q) !== -1) return true;
      var body = searchRef.current.bodies.get(t.id);
      return !!(body && body.indexOf(q) !== -1);
    }

    // Installed profiles for the create form's assignee picker.
    useEffect(function () {
      var stop = false;
      function tick() {
        fetchJSON(KANBAN_API + "/profiles").then(function (r) {
          if (stop || r.__error || !r.profiles) return;
          setProfiles(r.profiles);
        }).catch(function () {});
      }
      tick();
      var h = setInterval(tick, PROFILES_POLL_MS);
      return function () {
        stop = true;
        clearInterval(h);
      };
    }, []);

    // Providers + curated models for the create form's model picker, from the
    // bundled kanban plugin's `/model-options` (the same substrate as the
    // Models page, so the picker cannot offer a pair Hermes rejects). Fetched
    // lazily when the dialog opens, and only while the catalog is missing: a
    // failed fetch is retried on the next open instead of being cached empty.
    useEffect(function () {
      if (!createOpen || modelCatalog) return;
      var stop = false;
      fetchJSON(KANBAN_API + "/model-options").then(function (r) {
        if (stop || r.__error || !Array.isArray(r.providers)) return;
        setModelCatalog(r.providers);
      }).catch(function () {});
      return function () { stop = true; };
    }, [createOpen, modelCatalog]);

    // A board that vanished (deleted/renamed) must not stay selected, or the
    // list would sit empty with no way back except the reload.
    useEffect(function () {
      if (!board || !boards.length) return;
      if (boards.some(function (b) { return b.slug === board; })) return;
      setBoard(ALL_BOARDS);
      storeBoard(ALL_BOARDS);
      setBoardView("tasks");
      setBoardDraft(null);
      setBoardSaveError("");
    }, [boards, board]);

    // Escape closes the archive-board confirmation (unless the archive call is
    // already in flight, where a dismiss would hide the outcome).
    useEffect(function () {
      if (!archiveBoard) return;
      function onKey(e) {
        if (e.key === "Escape" && !archiveBoardBusy) {
          setArchiveBoard(null);
          setArchiveBoardError("");
        }
      }
      window.addEventListener("keydown", onKey);
      return function () { window.removeEventListener("keydown", onKey); };
    }, [archiveBoard, archiveBoardBusy]);

    // Switching boards must not leave the right pane on a task that the left
    // panel no longer lists — take that board's first visible task instead.
    // (Reading the selection through a ref keeps this out of the deps: the
    // effect must not re-run — and re-pick — on every manual selection.)
    useEffect(function () {
      if (board === ALL_BOARDS || !tasks.length) return;
      var cur = selectedRef.current;
      // Keep the current selection only if it is still listed and on this board.
      if (
        cur &&
        boardOf(cur) === board &&
        tasks.some(function (t) {
          return t.id === cur;
        })
      ) {
        return;
      }
      var pool = tasks.filter(function (t) {
        return boardSlug(t) === board &&
          (showArchived || t.status !== "archived");
      });
      setSelected(pool.length ? pool[0].id : null);
    }, [board, tasks, showArchived, boardOf]);

    // --- Autoscroll ------------------------------------------------------
    // Move the list just enough to bring the selected row back on screen, along
    // whichever axis the list scrolls on (vertical desktop column, horizontal
    // mobile carousel).
    // Never uses scrollIntoView: that would also scroll the page around it.
    function ensureRowVisible() {
      var list = listRef.current;
      var id = selectedRef.current;
      if (!list || !id) return;
      var row = rowRefs.current.get(id);
      if (!row) return;
      var lb = list.getBoundingClientRect();
      var rb = row.getBoundingClientRect();
      if (isCarousel()) {
        if (rb.left >= lb.left && rb.right <= lb.right) return;
        list.scrollLeft += rb.left < lb.left
          ? rb.left - lb.left
          : rb.right - lb.right;
        // Read back: the browser clamps, and the event we are about to cause
        // reports the clamped value.
        selfScrollTopRef.current = list.scrollLeft;
        return;
      }
      if (rb.top >= lb.top && rb.bottom <= lb.bottom) return;
      list.scrollTop += rb.top < lb.top
        ? rb.top - lb.top
        : rb.bottom - lb.bottom;
      // Read back: the browser clamps, and the event we are about to cause
      // reports the clamped value.
      selfScrollTopRef.current = list.scrollTop;
    }

    // A manual scroll of the list wins until the next selection / board switch.
    function onListScroll(e) {
      var node = e.currentTarget || e.target;
      if (Math.abs(listPos(node) - selfScrollTopRef.current) < 2) return;
      listFollowRef.current = false;
    }

    // Selecting a task (or switching boards) puts its row back on screen.
    useEffect(function () {
      listFollowRef.current = true;
      if (listRef.current) selfScrollTopRef.current = listPos(listRef.current);
      ensureRowVisible();
    }, [selected, board]);

    // Programmatic scroll of the log pane. Recording the value we set is what
    // lets onScroll tell our own jump (or the browser's clamp after it) apart
    // from a real user scroll.
    function scrollLogTo(el, top) {
      if (!el) return;
      el.scrollTop = top;
      // Read back: the browser clamps, and the event we are about to cause
      // reports the clamped value.
      selfLogScrollRef.current = el.scrollTop;
    }

    // 0.5s watchdog. Two things move content out from under the user between
    // renders: the task list re-sorts when a task changes status (it jumps
    // between the running/queued/archived groups), and the log grows between
    // its 1.2s polls. Both are cheap no-ops when nothing needs moving.
    useEffect(function () {
      var h = setInterval(function () {
        if (listFollowRef.current) ensureRowVisible();
        var id = selectedRef.current;
        var logPane = scrollRef.current;
        if (!logPane || !id) return;
        // Only "bottom" follows the tail. "fixed" = the user is reading a spot,
        // "top" = the expanded window, anchored at the file's first line.
        if (modeRef.current.get(id) !== "bottom") return;
        var gap = logPane.scrollHeight - logPane.scrollTop - logPane.clientHeight;
        if (gap > 1 && logPane.scrollHeight > logPane.clientHeight) {
          scrollLogTo(logPane, logPane.scrollHeight);
        }
      }, FOLLOW_MS);
      return function () {
        clearInterval(h);
      };
    }, []);

    // Coming back from the comments tab remounts the log pane, which starts
    // at scrollTop 0 — re-pin it if it was following the bottom (and re-anchor
    // at the top for an expanded window).
    useEffect(function () {
      if (pane !== "log") return;
      var id = selectedRef.current;
      if (!id) return;
      var el = scrollRef.current;
      if (!el) return;
      var mode = modeRef.current.get(id);
      if (mode === "bottom") {
        scrollLogTo(el, el.scrollHeight);
        setAtBottom(true);
      } else if (mode === "top") {
        scrollLogTo(el, 0);
        setAtBottom(false);
      }
    }, [pane]);

    // The same for the transcript pane: switching to it mounts a fresh
    // element that starts at scrollTop 0, so re-pin it to the newest message
    // if the reader was following the tail.
    useEffect(function () {
      if (pane !== "transcript") return;
      var el = transcriptScrollRef.current;
      if (!el) return;
      pinTranscriptToBottom();
    }, [pane]);

    // On (re)selection: load the cached log (if any) and queue scroll restore.
    useEffect(function () {
      if (!selected) {
        logRef.current = emptyLog();
        setLog(emptyLog());
        restoreRef.current = null;
        return;
      }
      var cached = cacheRef.current.get(selected);
      var next = cached
        ? {
            lines: cached.lines,
            headTruncated: cached.headTruncated,
            tailDropped: cached.tailDropped,
            exists: cached.exists,
            size: cached.size,
            start: cached.start,
            loaded: cached.loaded,
            expanded: cached.expanded,
          }
        : emptyLog();
      logRef.current = next;
      setLog(next);
      var mode = modeRef.current.get(selected) || "bottom";
      setAtBottom(mode === "bottom");
      restoreRef.current = {
        id: selected,
        mode: mode,
        top: topRef.current.get(selected) || 0,
      };
    }, [selected]);

    // Apply the queued scroll restore once the restored content has painted.
    useEffect(function () {
      var want = restoreRef.current;
      if (!want || want.id !== selected) return;
      // While the rendered `log` still lags the logical logRef.current the
      // new task's content hasn't painted yet — measuring scrollHeight now
      // would be against the previous task's DOM. Wait one more paint.
      if (log !== logRef.current) return;
      var el = scrollRef.current;
      if (!el) return;
      // A not-yet-loaded (empty) log keeps "bottom" as its resting spot; the
      // first chunk's auto-pin (or this effect re-running once it loads) takes
      // care of it. No need to place the scrollbar on an empty pane.
      if (log.lines.length === 0 && !log.loaded) return;
      restoreRef.current = null;
      if (want.mode === "bottom") {
        scrollLogTo(el, el.scrollHeight);
      } else if (want.mode === "top") {
        scrollLogTo(el, 0);
      } else {
        scrollLogTo(el, want.top);
      }
    }, [selected, log]);

    // Log window for the selected task, polled.
    //
    // The bundled route answers with the whole window on every call (`tail`
    // for the tail view, the entire file once expanded), so there is no offset
    // to carry between polls and nothing to merge: both windows are suffixes of
    // one growing file, which means each response already contains everything
    // the previous one did. That also makes rotation a non-event — the window
    // simply describes the file that is there now.
    useEffect(function () {
      if (!selected) return;
      var stop = false;
      var expanded = !!expandRef.current[selected];

      function tick() {
        if (busyRef.current) return;
        var taskId = selectedRef.current;
        if (!taskId) return;
        busyRef.current = true;
        setLogBusy(true);
        fetchJSON(
          KANBAN_API + "/tasks/" + encodeURIComponent(taskId) + "/log?board=" +
          encodeURIComponent(boardOf(taskId)) +
          (expanded ? "" : "&tail=" + TAIL_BYTES)
        ).then(function (r) {
          // Always release the busy flag first (even for a stale response),
          // otherwise switching tasks mid-fetch would wedge polling forever.
          busyRef.current = false;
          setLogBusy(false);
          if (stop || selectedRef.current !== taskId) return;
          var detail = r && (r.detail || r.error);
          if (detail) {
            setTasksError(String(detail));
            return;
          }
          var content = r.content || "";
          var lines = content ? content.split("\n") : [];
          // A trailing newline leaves a final empty element that is not a line.
          if (lines.length && lines[lines.length - 1] === "") lines.pop();

          var size = r.size_bytes || 0;
          // `truncated` is the route's own "the file is bigger than the window
          // you asked for" flag, so the window begins at byte 0 exactly when it
          // is false. Do NOT derive that by subtracting the returned length
          // from the file size: the route reads in text mode, so universal
          // newlines rewrite each CRLF as LF and a COMPLETE read comes back
          // ~1 byte per line pair short of `size_bytes`. Subtraction would then
          // invent a non-zero start for a window that began at byte 0.
          var windowStart = r.truncated ? Math.max(0, size - byteLen(content)) : 0;

          // An expanded window starts at byte 0, so it keeps the FIRST lines and
          // only the tail view trims from the end.
          var cap = expanded ? MAX_LINES_FULL : MAX_LINES;
          var tailDropped = 0;
          if (lines.length > cap) {
            tailDropped = lines.length - cap;
            lines = expanded ? lines.slice(0, cap) : lines.slice(tailDropped);
          }

          var next = {
            lines: lines,
            headTruncated: windowStart > 0,
            tailDropped: tailDropped,
            exists: !!r.exists,
            size: size,
            start: windowStart,
            loaded: true,
            expanded: expanded,
          };
          logRef.current = next;
          cacheRef.current.set(taskId, next);
          setLog(next);
          // Following the bottom? Keep pinned. ("fixed" = the user is reading a
          // specific spot; "top" = the expanded window, anchored at byte 0.)
          if (modeRef.current.get(taskId) === "bottom") {
            var el = scrollRef.current;
            if (el && content) scrollLogTo(el, el.scrollHeight);
          }
        }).catch(function (e) {
          busyRef.current = false;
          setLogBusy(false);
          if (stop || selectedRef.current !== taskId) return;
          setTasksError(String((e && e.message) || e));
        });
      }
      tick();
      var h = setInterval(tick, LOG_POLL_MS);
      return function () {
        stop = true;
        clearInterval(h);
      };
    }, [selected, boardOf, expandTick]);

    // Comment thread for the selected task, polled (workers post comments live,
    // so this mirrors the task-log tail but on a slower cadence).
    var COMMENT_POLL_MS = 5000;
    useEffect(function () {
      if (!selected) {
        setComments([]);
        setCommentNote({ kind: "", text: "" });
        commentsReloadRef.current = null;
        return;
      }
      var stop = false;
      function load() {
        api("/tasks/" + encodeURIComponent(selected) + "/comments?board=" +
          encodeURIComponent(boardOf(selected))).then(function (r) {
          if (stop || selectedRef.current !== selected) return;
          if (r.__error) return; // transient — keep the last good list
          setComments(r.comments || []);
        });
      }
      // The composer posts through the bundled route and then asks the thread
      // to re-read itself, so a fresh comment shows up at once instead of on
      // the next tick.
      commentsReloadRef.current = load;
      load();
      var h = setInterval(load, COMMENT_POLL_MS);
      return function () {
        stop = true;
        commentsReloadRef.current = null;
        clearInterval(h);
      };
    }, [selected, api, boardOf]);

    // Auto-scroll the comments pane to the newest comment when it changes or
    // when the user switches to the comments pane.
    useEffect(function () {
      if (pane !== "comments") return;
      var el = commentsScrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    }, [pane, comments.length]);

    // The same for the transcript pane — but it must run AFTER the new
    // messages are PAINTED, not when the response arrives: pinning the
    // scroll position to the OLD scrollHeight would leave the pane a screen
    // behind the newest message. The generation counter is the signal that
    // the content grew (the message COUNT stops changing once the pane hits
    // its render cap).
    useEffect(function () {
      if (pane !== "transcript") return;
      pinTranscriptToBottom();
    }, [pane, transcript.gen]);

    // The live strip's event trail follows its own tail: it is a short
    // scrolling window (the newest lines are the ones that matter), and
    // the newest line arrives at the BOTTOM of the box. Without this the
    // window sits on its oldest entry and the reader sees a stale trail.
    //
    // A reader who scrolled UP in the trail keeps their place: the box is
    // re-pinned only while it was already following the tail.
    useEffect(function () {
      var box = transcriptEventsRef.current;
      if (!box) return;
      if (!transcriptEventsPinnedRef.current) return;
      box.scrollTop = box.scrollHeight;
      selfEventsScrollRef.current = box.scrollTop;
    }, [pane, transcript.events]);

    // The reader scrolled the trail. Our own scroll (the pin above) must
    // not read as "they took over" — otherwise the very act of following
    // the tail would switch the pin off and freeze the box.
    function onTranscriptEventsScroll(e) {
      var node = e.target;
      if (Math.abs(node.scrollTop - selfEventsScrollRef.current) < 2) return;
      var gap = node.scrollHeight - node.scrollTop - node.clientHeight;
      transcriptEventsPinnedRef.current = gap < 24;
    }

    // --- Live transcript of the selected card ------------------------------
    //
    // Polled every 2 s, the same cadence as the task list. The route answers
    // with the messages that came AFTER the cursor, so the pane only ever
    // grows: the ids in the store are monotonic, and the cursor is the last
    // id the pane has shown.
    //
    // The poll runs ONLY while the transcript pane is open — the same rule the
    // "основное" pane's detail poll follows. Reading the store is cheap (one
    // indexed SELECT), but RENDERING it is not: a card that has worked for an
    // hour has hundreds of messages, and re-rendering that tree every 2 s
    // while the user reads another tab steals the frame budget from the pane
    // they are actually looking at. The pane therefore loads when it is
    // opened and keeps itself fresh while it stays open.
    //
    // The cursor and the messages are cached PER CARD: switching cards must
    // not leave the next card's poll reading from the previous card's cursor
    // (that would skip messages) nor re-reading a card from the beginning.
    useEffect(function () {
      if (!selected) {
        transcriptCacheRef.current.clear();
        transcriptModeRef.current.clear();
        transcriptTopRef.current.clear();
        // A new card gets a fresh trail that follows its own tail.
        transcriptEventsPinnedRef.current = true;
        setTranscript({
          task_id: "", messages: [], source: "", session_id: "", store: "",
          next_after: 0, loaded: false, error: "", has_more: false, gen: 0,
          live: {}, events: [], total: 0, segments: [], profiles: [],
        });
        return;
      }
      if (pane !== "transcript") return;
      var stop = false;
      var taskId = selected;

      function tick() {
        if (transcriptBusyRef.current) return;
        if (selectedRef.current !== taskId) return;
        transcriptBusyRef.current = true;
        var cached = transcriptCacheRef.current.get(taskId) || { messages: [], cursor: 0 };
        var after = cached.cursor;
        api("/transcript?board=" + encodeURIComponent(boardOf(taskId)) +
          "&task_id=" + encodeURIComponent(taskId) +
          "&after=" + after + "&limit=" + TRANSCRIPT_LIMIT
        ).then(function (r) {
          transcriptBusyRef.current = false;
          if (stop || selectedRef.current !== taskId) return;
          if (r.__error) {
            // Transient (the dashboard is restarting, the network hiccuped):
            // keep the last good transcript rather than blanking the pane.
            return;
          }
          var fresh = r.messages || [];
          var messages = cached.messages.concat(fresh);
          // The pane renders only the newest slice; the cursor still walks
          // over EVERY id, so nothing is skipped — the oldest messages just
          // leave the view once the card has produced a lot of them.
          if (messages.length > TRANSCRIPT_MAX_RENDERED) {
            messages = messages.slice(messages.length - TRANSCRIPT_MAX_RENDERED);
          }
          // The cursor only ever moves forward.
          var nextAfter = Math.max(after, r.next_after || 0);
          transcriptCacheRef.current.set(taskId, { messages: messages, cursor: nextAfter });
          // The generation counter moves whenever something NEW arrived — even
          // when the RENDERED count did not (the pane caps what it renders).
          // It is what tells the auto-scroll effect that the content grew.
          if (fresh.length) transcriptGenRef.current += 1;
          setTranscript({
            task_id: taskId,
            messages: messages,
            source: r.source || "none",
            session_id: r.session_id || "",
            store: r.store || "",
            next_after: nextAfter,
            loaded: true,
            error: r.error || "",
            has_more: !!r.has_more,
            live: r.live || {},
            events: r.events || [],
            // The card's WHOLE message count (all sessions of the card) and
            // the stretches it is made of. The tab's counter reads `total`,
            // not the rendered slice — the slice is capped at
            // TRANSCRIPT_MAX_RENDERED, and a counter that stopped at 500 read
            // as "the card only has 500 messages".
            total: typeof r.total === "number" ? r.total : messages.length,
            segments: r.segments || [],
            profiles: r.profiles || [],
            gen: transcriptGenRef.current,
          });
          // Following the newest message? Keep pinned. (The effect above
          // pins AFTER the new content is painted — pinning here would use the
          // OLD scrollHeight and leave the pane a screen behind.)
        }).catch(function () {
          transcriptBusyRef.current = false;
        });
      }
      tick();
      var h = setInterval(tick, TRANSCRIPT_POLL_MS);
      return function () {
        stop = true;
        clearInterval(h);
      };
    }, [selected, pane, api, boardOf]);

    // --- Живой поток модели (токены текущего вызова) ------------------------
    //
    // Опрашивается чаще транскрипта и ТОЛЬКО пока открыта вкладка: это
    // единственное, что на панели меняется с каждым токеном. Роут читает
    // маленький NDJSON-файл в plugin-data профиля-владельца, а не стор, так
    // что частый опрос дешёвый.
    //
    // Ответ для ЧУЖОЙ карточки не показывается: состояние принадлежит той
    // карточке, для которой пришёл ответ (`task_id`), и при переключении
    // панель ждёт следующего опроса, а не рисует поток предыдущей.
    useEffect(function () {
      if (!selected) {
        setLiveStream({
          task_id: "", available: false, streaming: false, reasoning: "",
          text: "", reason: "", model: "", turn_id: "", iteration: 0,
          ended: false, age_s: null, error: "",
        });
        return;
      }
      if (pane !== "transcript") return;
      var stop = false;
      var busy = false;
      var taskId = selected;

      function tick() {
        if (busy) return;
        if (selectedRef.current !== taskId) return;
        busy = true;
        api("/tasks/" + encodeURIComponent(taskId) + "/live?board=" +
          encodeURIComponent(boardOf(taskId))
        ).then(function (r) {
          busy = false;
          if (stop || selectedRef.current !== taskId) return;
          // Транзиентная ошибка (дашборд перезапускается): оставляем прошлый
          // ответ как есть, а не гасим блок.
          if (r.__error) return;
          setLiveStream({
            task_id: taskId,
            available: !!r.available,
            streaming: !!r.streaming,
            reasoning: r.reasoning || "",
            text: r.text || "",
            reason: r.reason || "",
            model: r.model || "",
            turn_id: r.turn_id || "",
            iteration: r.iteration || 0,
            ended: !!r.ended,
            age_s: typeof r.age_s === "number" ? r.age_s : null,
            error: r.stream_error || "",
            reasoning_enabled: r.reasoning_enabled !== false,
          });
        }).catch(function () {
          busy = false;
        });
      }
      tick();
      var h = setInterval(tick, LIVE_POLL_MS);
      return function () {
        stop = true;
        clearInterval(h);
      };
    }, [selected, pane, api, boardOf]);

    // A newly selected card starts at its TAIL, not at its first message —
    // and it follows the tail from then on. The mode is per card, so a card
    // the reader scrolled up on stays where they left it when they come back
    // to it, while a card they have not touched yet opens at the end.
    useEffect(function () {
      if (!selected) return;
      if (!transcriptModeRef.current.has(selected)) {
        transcriptModeRef.current.set(selected, "bottom");
      }
      setTranscriptAtBottom(true);
    }, [selected]);

    // Full detail of the selected task, polled while a pane that reads the
    // whole card is open — «основное» and the two lists that come with it
    // («запуски», «файлы»). The route is the bundled one
    // (GET /tasks/{id}?board=), which returns the FULL body (the list route
    // only carries a 200-char preview) plus the title, priority and status the
    // controls here write, and the card's `runs` and `attachments` arrays.
    var DESC_POLL_MS = 5000;
    // One read feeds three tabs, so the poll runs while ANY of them is open.
    // The log and comments panes do not need it and must not pay for it.
    var DETAIL_PANES = { main: 1, runs: 1, files: 1 };
    useEffect(function () {
      if (!selected || !DETAIL_PANES[pane]) {
        setDesc(null);
        setRuns([]);
        setAttachments([]);
        setDescEdit(false);
        setTitleEdit(false);
        setMetaEdit(false);
        setAssigneeEdit(false);
        detailReloadRef.current = null;
        return;
      }
      var stop = false;
      function load() {
        fetchJSON(
          KANBAN_API + "/tasks/" + encodeURIComponent(selected) + "?board=" +
          encodeURIComponent(boardOf(selected))
        ).then(function (r) {
          if (stop || selectedRef.current !== selected) return;
          if (r.__error || !r.task) return;
          // Runs arrive in START order (kanban_db.list_runs: started_at ASC);
          // the list is rendered newest-first, so the order is flipped once
          // here rather than in three places.
          setRuns((r.runs || []).slice().reverse());
          setAttachments(r.attachments || []);
          setDesc({
            id: r.task.id,
            title: r.task.title || "",
            body: r.task.body || "",
            status: r.task.status,
            assignee: r.task.assignee || "",
            priority: r.task.priority == null ? 0 : r.task.priority,
            workspace: (r.task.workspace_kind || "scratch") +
              (r.task.workspace_path ? " · " + r.task.workspace_path : ""),
            runtime: r.task.max_runtime_seconds || 0,
            // Per-task model override (set on the create form). Empty = the
            // card runs on its profile's own model, which is the normal case
            // and therefore shows nothing.
            model: r.task.model_override || "",
            model_provider: r.task.provider_override || "",
          });
          // Never overwrite an open editor with a poll result. Read through
          // the ref: the closed-over `descEdit` is the mount-time value.
          if (!descEditRef.current) setDescDraft(r.task.body || "");
          // Same rule for the title and the priority field: an open editor
          // keeps what is typed until it is saved or cancelled.
          if (!titleEditRef.current) setTitleDraft(r.task.title || "");
          if (!metaEditRef.current) setMetaDraft(String(r.task.priority || 0));
          // The runtime field follows the same rule as the others: an open
          // editor keeps what is typed until it is saved or cancelled.
          if (!runtimeEditRef.current) {
            setRuntimeDraft(String(runtimeMinutes(r.task.max_runtime_seconds || 0)));
          }
          // The executor picker follows the same rule: an open combobox keeps
          // what was picked until it is saved or cancelled.
          if (!assigneeEditRef.current) setAssigneeDraft(r.task.assignee || "");
        }).catch(function () {});
      }
      // The files tab re-reads the card after an upload/delete without
      // waiting for the next tick, the same way the comments tab does.
      detailReloadRef.current = load;
      load();
      var h = setInterval(load, DESC_POLL_MS);
      return function () {
        stop = true;
        detailReloadRef.current = null;
        clearInterval(h);
      };
      // descEdit / titleEdit / metaEdit are read through refs above; re-running
      // on them would restart the poller on every keystroke, so they are
      // intentionally absent.
    }, [selected, pane, boardOf]);

    function startDescEdit() {
      if (!desc) return;
      setDescDraft(desc.body || "");
      setNote({ kind: "", text: "" });
      setDescEdit(true);
    }

    function cancelDescEdit() {
      setDescEdit(false);
      setDescDraft(desc ? desc.body || "" : "");
      setNote({ kind: "", text: "" });
    }

    // One PATCH helper for every write of this pane (body, title, priority,
    // state): they all go through the same route, so the busy flag, the
    // success note and the error shape (the route answers 400/409 with
    // `detail`, 200 with `{task}`) are handled in exactly one place.
    function patchTask(patch, okText, onOk) {
      var id = selectedRef.current;
      if (!id || cardBusy) return;
      setCardBusy(true);
      setNote({ kind: "", text: "" });
      fetchJSON(
        KANBAN_API + "/tasks/" + encodeURIComponent(id) + "?board=" +
        encodeURIComponent(boardOf(id)),
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(patch),
        }
      ).then(function (r) {
        setCardBusy(false);
        if (r.__error || r.detail || !r.task) {
          setNote({
            kind: "err",
            // 409 carries the actionable refusal text (e.g. which parent blocks
            // `ready`), so `detail` is preferred over our generic text.
            text: r.detail || r.error || r.__error || "не удалось применить изменение",
          });
          return;
        }
        setNote({ kind: "ok", text: okText });
        if (onOk) onOk(r.task);
        setTimeout(function () {
          setNote(function (n) {
            return n.kind === "ok" ? { kind: "", text: "" } : n;
          });
        }, 2500);
      }).catch(function (e) {
        setCardBusy(false);
        setNote({ kind: "err", text: String((e && e.message) || e) });
      });
    }

    // Merge one field of the fresh task into `desc`, keeping the rest — the
    // detail poller owns the other keys and would otherwise blank them for a
    // tick if we replaced the object wholesale.
    function setDescField(key, value) {
      setDesc(function (prev) {
        if (!prev) return prev;
        var next = {};
        for (var k in prev) {
          if (Object.prototype.hasOwnProperty.call(prev, k)) next[k] = prev[k];
        }
        next[key] = value;
        return next;
      });
    }

    function saveDesc() {
      patchTask({ body: descDraft }, "описание сохранено", function (task) {
        setDescField("body", task.body || "");
        setDescEdit(false);
      });
    }

    function onDescKeyDown(e) {
      // Ctrl/Cmd+Enter saves, Esc leaves the editor — same keys as the comment
      // composer, so the two panes behave alike.
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        saveDesc();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        cancelDescEdit();
      }
    }

    // --- Title: the pencil next to the title --------------------------------
    // The pencil opens an input; while it is open the pencil becomes "✓"
    // (save). The list on the left shows the new title on the next poll, and
    // the header here updates at once.
    function startTitleEdit() {
      if (!desc) return;
      setTitleDraft(desc.title || "");
      setNote({ kind: "", text: "" });
      setTitleEdit(true);
    }

    function cancelTitleEdit() {
      setTitleEdit(false);
      setTitleDraft(desc ? desc.title || "" : "");
      setNote({ kind: "", text: "" });
    }

    function saveTitle() {
      var raw = (titleDraft || "").trim();
      if (!raw) {
        setNote({ kind: "err", text: "заголовок не может быть пустым" });
        return;
      }
      if (raw === (desc ? desc.title || "" : "")) {
        // Nothing to write — a PATCH would only add an `edited` event.
        setTitleEdit(false);
        setNote({ kind: "", text: "" });
        return;
      }
      patchTask({ title: raw }, "заголовок сохранён", function (task) {
        setDescField("title", task.title || raw);
        setTitleEdit(false);
      });
    }

    function onTitleKeyDown(e) {
      // Enter saves (a title is one line — no newline to keep), Esc cancels.
      if (e.key === "Enter") {
        e.preventDefault();
        saveTitle();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        cancelTitleEdit();
      }
    }

    // --- Priority: the pencil next to the priority value --------------------
    function startMetaEdit() {
      if (!desc) return;
      setMetaDraft(String(desc.priority || 0));
      setNote({ kind: "", text: "" });
      setMetaEdit(true);
    }

    function cancelMetaEdit() {
      setMetaEdit(false);
      setMetaDraft(desc ? String(desc.priority || 0) : "0");
      setNote({ kind: "", text: "" });
    }

    // An empty / non-numeric field would send NaN, and `Number("")||0` would
    // silently write 0 over a real priority. Refuse it and say why instead.
    function saveMeta() {
      var raw = (metaDraft || "").trim();
      if (!/^-?\d+$/.test(raw)) {
        setNote({ kind: "err", text: "приоритет — целое число (сейчас «" + raw + "»)" });
        return;
      }
      var n = parseInt(raw, 10);
      patchTask({ priority: n }, "приоритет сохранён: " + n, function (task) {
        setDescField("priority", task.priority == null ? 0 : task.priority);
        setMetaEdit(false);
      });
    }

    // --- Files: upload / download / delete ---------------------------------
    //
    // All three go through the BUNDLED kanban routes, for the same reason every
    // other write here does: they are mounted at process start, so they are
    // live without a dashboard restart.
    //
    // Upload must be multipart — the browser has to own the boundary, so it
    // cannot go through fetchJSON. Download must be a blob: a plain <a href>
    // carries no auth in the dashboard's token mode, so the file is fetched
    // with authedFetch and handed to the browser through an object URL.

    function fileBoard() {
      var id = selectedRef.current;
      return id ? boardOf(id) : "default";
    }

    function fileNote(kind, text) {
      setAttNote({ kind: kind, text: text });
    }

    // The route answers a refusal as JSON `{detail}`; read it once, so the note
    // shows the route's own words instead of a bare status code.
    function fileResponseOrError(resp) {
      if (resp && resp.ok) return Promise.resolve(resp);
      var status = resp && resp.status ? resp.status : 0;
      var text = function () {
        return resp && resp.text ? resp.text() : Promise.resolve("");
      };
      return text().then(function (body) {
        var detail = body;
        try {
          var parsed = JSON.parse(body);
          if (parsed && parsed.detail) detail = parsed.detail;
        } catch (e) { /* not JSON — the body itself is the message */ }
        throw new Error((detail || "не удалось получить файл") +
          (status ? " (HTTP " + status + ")" : ""));
      });
    }

    function uploadAttachments(fileList) {
      var id = selectedRef.current;
      var files = Array.prototype.slice.call(fileList || []);
      if (!id || !files.length || attBusy) return;
      setAttBusy(true);
      fileNote("", "");
      var url = KANBAN_API + "/tasks/" + encodeURIComponent(id) +
        "/attachments?board=" + encodeURIComponent(boardOf(id));
      var done = 0;
      // One file at a time: a partial failure then names the file it stopped
      // on, and a big upload does not fight the others for bandwidth.
      var chain = Promise.resolve();
      files.forEach(function (f) {
        chain = chain.then(function () {
          var fd = new FormData();
          fd.append("file", f, f.name || "file");
          return authedFetch(url, { method: "POST", body: fd })
            .then(fileResponseOrError)
            .then(function () { done += 1; });
        });
      });
      chain.then(function () {
        setAttBusy(false);
        fileNote("ok", done === 1 ? "файл загружен" : "загружено файлов: " + done);
        if (detailReloadRef.current) detailReloadRef.current();
      }).catch(function (e) {
        setAttBusy(false);
        fileNote("err", String((e && e.message) || e || "не удалось загрузить"));
      });
    }

    function downloadAttachment(a) {
      if (!a || a.id == null) return;
      fileNote("", "");
      var url = KANBAN_API + "/attachments/" + encodeURIComponent(a.id) +
        "?board=" + encodeURIComponent(fileBoard());
      authedFetch(url)
        .then(fileResponseOrError)
        .then(function (resp) { return resp.blob(); })
        .then(function (blob) {
          var objUrl = URL.createObjectURL(blob);
          var link = document.createElement("a");
          link.href = objUrl;
          link.download = a.filename || "attachment";
          document.body.appendChild(link);
          link.click();
          document.body.removeChild(link);
          // The browser reads the blob after the click; one timer frees it.
          setTimeout(function () { URL.revokeObjectURL(objUrl); }, 10000);
        })
        .catch(function (e) {
          fileNote("err", String((e && e.message) || e || "не удалось скачать"));
        });
    }

    function deleteAttachment(a) {
      if (!a || a.id == null) return;
      if (!window.confirm(
        "Удалить файл «" + a.filename + "»? Он снимается и с диска.")) {
        return;
      }
      fileNote("", "");
      fetchJSON(
        KANBAN_API + "/attachments/" + encodeURIComponent(a.id) +
        "?board=" + encodeURIComponent(fileBoard()),
        { method: "DELETE" }
      ).then(function (r) {
        if (r.__error || r.detail || r.ok === false) {
          fileNote("err", r.__error || r.detail || "не удалось удалить файл");
          return;
        }
        fileNote("ok", "файл удалён");
        if (detailReloadRef.current) detailReloadRef.current();
      }).catch(function (e) {
        fileNote("err", String((e && e.message) || e || "не удалось удалить файл"));
      });
    }

    function setStatus(status) {
      // `done` / `archived` / `blocked` release the worker's claim and can
      // promote children — the bundled plugin confirms exactly these three, and
      // so do we, rather than silently performing the same thing from a button.
      var destructive = status === "done" || status === "archived" || status === "blocked";
      if (destructive && !window.confirm(
        "Перевести задачу в " + status + "? Действие отпустит Claim воркера.")) {
        return;
      }
      // Архив идёт пачкой (`bulk` c `archive: true`) даже для одной карточки:
      // так же, как в панели выбора, он сначала спрашивает, кого разбудит
      // ядро, и предлагает забрать в архив и потомков. Одной карточке это
      // стоит одного лишнего запроса, зато оба пути архива ведут себя
      // одинаково (см. `archiveCards`).
      if (status === "archived") {
        var id = selectedRef.current;
        if (!id) return;
        archiveCards([{ id: id, board: boardOf(id) }], {
          busy: setCardBusy,
          report: function (res) {
            if (res.fails.length) {
              setNote({
                kind: "err",
                text: "не удалось: " + res.fails.slice(0, 3).join("; "),
              });
              return;
            }
            applyLocalStatus(res.okKeys, "archived");
            setDescField("status", "archived");
            setNote({
              kind: "ok",
              text: res.withChildren && res.woken.length
                ? "в архиве, вместе с " + res.woken.length + " " +
                  plural(res.woken.length, "потомком", "потомками", "потомками")
                : "состояние: archived",
            });
            setTimeout(function () {
              setNote(function (n) {
                return n.kind === "ok" ? { kind: "", text: "" } : n;
              });
            }, 2500);
            if (detailReloadRef.current) detailReloadRef.current();
          },
        });
        return;
      }
      patchTask({ status: status }, "состояние: " + status, function (task) {
        setDescField("status", task.status);
      });
    }

    // --- «Оборвать воркер» -------------------------------------------------
    //
    // Смена состояния ТОЛЬКО отпускает claim: карточка уезжает из running, а
    // процесс продолжает жить — писать в лог профиля и ходить в модель
    // (t_6ba39266, 12.11: blocked, claim снят, pid 15661 работал ещё минуты).
    // Эта кнопка — явное «останови процесс»: маршрут убивает дерево процессов
    // и приводит доску в согласованное состояние (claim снят, run закрыт,
    // карточка в sticky blocked).
    //
    // Кнопка живёт там же, где состояние, и включается только тогда, когда
    // убивать есть кого: запись воркера со state alive. `remote` и `unknown`
    // не притворяются — у них своя подпись и они неактивны.
    function liveWorkerFor(taskId, boardSlug) {
      var list = (workers || []).filter(function (w) {
        return w.task_id === taskId && w.board === boardSlug;
      });
      // У карточки бывает несколько записей (run, переживший переход, плюс
      // текущий). Для убийства годится только та, где есть живой pid; при
      // равенстве `alive` важнее `unknown` (его хотя бы можно проверить), а
      // `remote` — последний: его нельзя оборвать отсюда.
      var rank = { alive: 0, unknown: 1, remote: 2 };
      var best = null;
      list.forEach(function (w) {
        if (w.state !== "alive" && w.state !== "unknown" && w.state !== "remote") return;
        if (!best || rank[w.state] < rank[best.state]) best = w;
      });
      return best;
    }

    // Подпись и доступность кнопки: одна функция, чтобы она и тултип не
    // разошлись в том, что считают «живым воркером».
    function killButtonState(w) {
      if (!w) {
        return { disabled: true, title: "у задачи нет живого воркера" };
      }
      if (w.state === "remote") {
        return { disabled: true, title: "воркер на другой машине, отсюда не оборвать" };
      }
      if (w.state === "unknown") {
        return {
          disabled: true,
          title: "процесс заспавнен без fingerprint — нельзя доказать, что это воркер задачи",
        };
      }
      if (!w.pid) {
        return { disabled: true, title: "у задачи нет живого воркера" };
      }
      return {
        disabled: false,
        title: "оборвать воркер этой задачи (pid " + w.pid + "): SIGTERM дереву " +
          "процессов, затем SIGKILL; claim будет снят, карточка останется в блокировке",
      };
    }

    function killWorkerOfCard() {
      var id = selectedRef.current;
      if (!id || cardBusy) return;
      var w = liveWorkerFor(id, boardOf(id));
      var ui = killButtonState(w);
      if (ui.disabled) {
        setNote({ kind: "err", text: ui.title });
        return;
      }
      if (!window.confirm(
        "Оборвать воркер задачи " + id + " (pid " + w.pid + ")? " +
        "Процесс будет убит, claim снят, карточка останется в блокировке")) {
        return;
      }
      setCardBusy(true);
      setNote({ kind: "", text: "" });
      api("/tasks/" + encodeURIComponent(id) + "/kill-worker?board=" +
          encodeURIComponent(boardOf(id)), { method: "POST" }
      ).then(function (r) {
        setCardBusy(false);
        if (!r || r.__error || r.error || r.ok === false) {
          var text = apiErrorText(r, "не удалось оборвать воркер");
          // 404 от этого маршрута — это старый dashboard: новые маршруты
          // появляются только при перезапуске процесса, а страница берётся с
          // диска. Единственное, что панель может тут сказать, — перезапустить.
          if (/^Not Found$/i.test(text)) {
            text = "маршрут «оборвать воркер» ещё не загружен — перезапустите dashboard";
          }
          setNote({ kind: "err", text: text });
          return;
        }
        setDescField("status", r.status || "blocked");
        setNote({ kind: "ok", text: r.message || "воркер оборван" });
        // Бейдж «кто работает» должен обновиться сразу, а не через опрос:
        // процесс убит, и следующий /tasks/all это подтвердит.
        var b = boardOf(id);
        setWorkers(function (prev) {
          if (!Array.isArray(prev)) return prev;
          return prev.filter(function (x) {
            return !(x.task_id === id && x.board === b);
          });
        });
        if (detailReloadRef.current) detailReloadRef.current();
        setTimeout(function () {
          setNote(function (n) {
            return n.kind === "ok" ? { kind: "", text: "" } : n;
          });
        }, 2500);
      });
    }

    function onMetaKeyDown(e) {
      // Enter saves, with or without Ctrl/Cmd. The field is one number with
      // nothing to wrap, so a bare Enter has no other meaning here; requiring
      // Ctrl made the obvious key silently do nothing. Ctrl+Enter still works,
      // for muscle memory from the other editors of this pane.
      if (e.key === "Enter") {
        e.preventDefault();
        saveMeta();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        cancelMetaEdit();
      }
    }

    // --- Runtime: the pencil next to the execution-time cap ---------------
    //
    // The write goes to THIS plugin's route, not the bundled one: the
    // bundled PATCH body has no `max_runtime_seconds` field, so the cap of
    // an existing card can only be changed through a route that writes the
    // column itself.
    function startRuntimeEdit() {
      if (!desc) return;
      setRuntimeDraft(String(runtimeMinutes(desc.runtime || 0)));
      setNote({ kind: "", text: "" });
      setRuntimeEdit(true);
    }

    function cancelRuntimeEdit() {
      setRuntimeEdit(false);
      setRuntimeDraft(desc ? String(runtimeMinutes(desc.runtime || 0)) : "0");
      setNote({ kind: "", text: "" });
    }

    function saveRuntime() {
      var raw = (runtimeDraft || "").trim();
      // An empty / non-numeric field would send NaN, and `Number("")||0` would
      // silently write "no cap" over a real limit. Refuse it and say why.
      if (!/^\d+(\.\d+)?$/.test(raw)) {
        setNote({ kind: "err", text: "время выполнения — число минут (0 — без ограничения)" });
        return;
      }
      var minutes = parseFloat(raw);
      var seconds = Math.round(minutes * 60);
      var id = selectedRef.current;
      if (!id || cardBusy) return;
      setCardBusy(true);
      setNote({ kind: "", text: "" });
      api("/tasks/" + encodeURIComponent(id) + "/runtime?board=" +
          encodeURIComponent(boardOf(id)),
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ max_runtime_seconds: seconds }),
        }
      ).then(function (r) {
        setCardBusy(false);
        if (r.__error || r.error) {
          setNote({ kind: "err", text: r.error || r.__error || "не удалось изменить время выполнения" });
          return;
        }
        setNote({ kind: "ok", text: "время выполнения: " + runtimeLabel(seconds) });
        setDescField("runtime", seconds);
        setRuntimeEdit(false);
        setTimeout(function () {
          setNote(function (n) {
            return n.kind === "ok" ? { kind: "", text: "" } : n;
          });
        }, 2500);
      }).catch(function (e) {
        setCardBusy(false);
        setNote({ kind: "err", text: String((e && e.message) || e) });
      });
    }

    function onRuntimeKeyDown(e) {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        saveRuntime();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        cancelRuntimeEdit();
      }
    }

    // --- Executor: the pencil next to the assignee ------------------------
    // The value shown is `@profile` (or "не назначен"). The editor is a
    // <select> of installed profiles plus an explicit "no executor" option:
    // PATCH accepts `assignee: ""`, and that is how a card is unassigned.
    function assigneeLabel(name) {
      return name ? "@" + name : "не назначен";
    }

    // The model the card will ACTUALLY run on, shown under the executor: the
    // per-task override when the card has one, otherwise the model of the
    // assigned profile (the bundled `/profiles` route reads it off the
    // profile's config.yaml). A profile pinned to a model the route cannot
    // read, or one that is no longer installed, yields no pair — the line then
    // says so instead of showing a model nobody assigned.
    function executorModel(name) {
      if (!name) return { text: "модель: не назначена", title: "исполнитель не выбран — карточку некому запускать", override: false };
      if (desc && desc.model && name === (desc.assignee || "")) {
        return {
          text: "модель: " + (desc.model_provider ? desc.model_provider + " · " : "") + desc.model,
          title: "модель переопределена для этой задачи (model_override)",
          override: true,
        };
      }
      var pair = profileModel(name);
      if (!pair.model) {
        return {
          text: "модель: не известна",
          title: "профиль @" + name + " не установлен или не называет модель в config.yaml — " +
            "воркер возьмёт модель из своего окружения",
          override: false,
        };
      }
      return {
        text: "модель: " + (pair.provider ? pair.provider + " · " : "") + pair.model,
        title: "модель профиля @" + name + " (config.yaml); model_override у задачи нет",
        override: false,
      };
    }

    function startAssigneeEdit() {
      if (!desc) return;
      setAssigneeDraft(desc.assignee || "");
      setNote({ kind: "", text: "" });
      setAssigneeEdit(true);
    }

    function cancelAssigneeEdit() {
      setAssigneeEdit(false);
      setAssigneeDraft(desc ? desc.assignee || "" : "");
      setNote({ kind: "", text: "" });
    }

    function saveAssignee() {
      var next = (assigneeDraft || "").trim();
      var current = desc ? desc.assignee || "" : "";
      if (next === current) {
        // Nothing to write — a PATCH would only add an `edited` event.
        setAssigneeEdit(false);
        setNote({ kind: "", text: "" });
        return;
      }
      patchTask({ assignee: next }, "исполнитель: " + assigneeLabel(next), function (task) {
        setDescField("assignee", task.assignee || "");
        setAssigneeEdit(false);
      });
    }

    function onAssigneeKeyDown(e) {
      // Enter saves, Esc cancels — the same keys as the other editors of this
      // pane. A native <select> uses Enter for its own dropdown, so the save
      // also has the "✓" pencil, which is always reachable.
      if (e.key === "Enter") {
        e.preventDefault();
        saveAssignee();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        cancelAssigneeEdit();
      }
    }

    // Append a comment (the one write the plugin performs). Called from the
    // send button and from onDraftKeyDown (Ctrl/Cmd+Enter). The draft lives in
    // `draft` state, not in the event, so a stale/absent event is harmless.
    //
    // The POST goes to the BUNDLED kanban plugin's route, not to this plugin's
    // own `POST /tasks/{id}/comments`. Both write the same two rows (the
    // comment and the `commented` event), but the bundled router is mounted at
    // process start, so it is live without a dashboard restart — the same
    // reason the task list, the log tail and the task edits all go through
    // `KANBAN_API`. (2026-10-26: this plugin's own route answered `200 null`
    // and wrote nothing — its async wrapper had lost its `return await
    // asyncio.to_thread(_run)`; the UI kept "working" against the route that
    // stayed live.)
    //
    // The reply carries no comment id, so the thread is REFETCHED right after
    // a successful post instead of being appended to optimistically: the poll
    // owns the list, and re-reading it cannot render a duplicate row.
    function submitComment() {
      var id = selectedRef.current;
      if (!id || commentBusy) return;
      var text = draft.trim();
      if (!text) {
        setCommentNote({ kind: "err", text: "пустой комментарий" });
        return;
      }
      setCommentBusy(true);
      setCommentNote({ kind: "", text: "" });
      setDraft("");
      fetchJSON(KANBAN_API + "/tasks/" + encodeURIComponent(id) + "/comments?board=" +
        encodeURIComponent(boardOf(id)), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ body: text }),
        }).catch(function (e) {
          return { __error: String((e && e.message) || e) };
        }).then(function (r) {
          setCommentBusy(false);
          var failed = r.__error || r.error || r.detail || r.ok === false;
          if (failed) {
            // restore the draft on failure so nothing is lost
            setDraft(text);
            setCommentNote({
              kind: "err",
              text: r.__error || r.detail || r.error || "не удалось отправить",
            });
            return;
          }
          setCommentNote({ kind: "ok", text: "комментарий добавлен" });
          if (commentsReloadRef.current) commentsReloadRef.current();
          // Clear the success note after a beat.
          setTimeout(function () {
            setCommentNote(function (n) {
              return n.kind === "ok" ? { kind: "", text: "" } : n;
            });
          }, 2500);
        });
    }

    function onDraftKeyDown(e) {
      // Ctrl/Cmd+Enter sends from the textarea; plain Enter inserts a newline.
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        submitComment();
      }
    }

    // Delete one comment. Goes to this plugin's OWN route (the bundled kanban
    // plugin has no delete at all), which also removes the paired `commented`
    // activity row.
    //
    // The backend refuses (409) a comment the worker has ALREADY seen unless
    // the caller passes force=1 — deleting such a comment rewrites the history,
    // it does not take the text out of the agent's context. So the question the
    // operator is asked depends on the delivery state the thread already
    // reports: a pending comment is cancelled, a delivered one is only erased
    // from the record.
    var COMMENT_DELETE_QUESTION = {
      pending: "Удалить комментарий? Воркер его ещё не получил — он не будет доставлен.",
      delivered: "Агент уже видел этот комментарий (он в его контексте). Удалить его только из записи задачи?",
      own: "Удалить комментарий воркера из записи задачи?",
      unknown: "Доставку проверить не удалось — агент мог уже видеть этот текст. Удалить?",
    };

    function deleteComment(c) {
      var id = selectedRef.current;
      if (!id || !c || commentBusy) return;
      if (!window.confirm(COMMENT_DELETE_QUESTION[c.delivery] ||
        COMMENT_DELETE_QUESTION.unknown)) {
        return;
      }
      postDeleteComment(c, false);
    }

    function postDeleteComment(c, force) {
      var id = selectedRef.current;
      if (!id) return;
      setCommentBusy(true);
      fetchJSON(API + "/tasks/" + encodeURIComponent(id) + "/comments/" +
        encodeURIComponent(c.id) + "?board=" + encodeURIComponent(boardOf(id)) +
        (force ? "&force=1" : ""),
        { method: "DELETE" }
      ).then(function (r) {
        setCommentBusy(false);
        if (r && (r.error || r.detail || r.ok === false)) {
          setCommentNote({
            kind: "err",
            text: r.error || r.detail || "не удалось удалить комментарий",
          });
          return;
        }
        setCommentNote({ kind: "ok", text: "комментарий удалён" });
        if (commentsReloadRef.current) commentsReloadRef.current();
        setTimeout(function () {
          setCommentNote(function (n) {
            return n.kind === "ok" ? { kind: "", text: "" } : n;
          });
        }, 2500);
      }).catch(function (e) {
        setCommentBusy(false);
        // 409: the worker picked the comment up between the poll and the
        // click. Ask the narrower question once and retry with force.
        if (e && e.status === 409 && !force && window.confirm(
          "Воркер уже получил этот комментарий — текст останется в его контексте. " +
          "Удалить запись?")) {
          postDeleteComment(c, true);
          return;
        }
        setCommentNote({
          kind: "err",
          text: String((e && e.message) || e || "не удалось удалить комментарий"),
        });
      });
    }

    function onScroll(e) {
      var el = e.target;
      var id = selectedRef.current;
      if (!id) return;
      // Our own jump (and the clamp that follows it) is not the user taking over.
      if (Math.abs(el.scrollTop - selfLogScrollRef.current) < 2) return;
      var atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_THRESHOLD;
      setAtBottom(atBottom);
      // Three resting spots: the tail (follow), the file's first line ("top"),
      // and a spot the user picked.
      if (atBottom) {
        modeRef.current.set(id, "bottom");
      } else if (el.scrollTop < BOTTOM_THRESHOLD) {
        modeRef.current.set(id, "top");
        topRef.current.set(id, 0);
      } else {
        modeRef.current.set(id, "fixed");
        topRef.current.set(id, el.scrollTop);
      }
    }

    function jumpToBottom() {
      var el = scrollRef.current;
      var id = selectedRef.current;
      if (id) modeRef.current.set(id, "bottom");
      scrollLogTo(el, el ? el.scrollHeight : 0);
      setAtBottom(true);
    }

    // --- Transcript pane scrolling ------------------------------------------
    //
    // The same logic as the log pane, but for the transcript's own scroll
    // container: pinned to the newest message, or held where the user left
    // it. The pane's own scrollTop is tracked so a programmatic jump is not
    // mistaken for the user taking over.
    //
    // TWO THINGS THE LOG PANE DOES THAT THE FIRST VERSION OF THIS DID NOT,
    // and both are why "autoscroll does not work" was reported:
    //
    //  1. PER-CARD MODE. The log remembers, per task, whether the reader
    //     follows the tail ("bottom") or picked a spot ("fixed"). One global
    //     flag meant that scrolling up on one card left the NEXT card
    //     unpinned — and a transcript that opens at its first message reads
    //     as broken autoscroll even though the code is "following".
    //  2. A WATCHDOG. The log re-pins to the tail every 500 ms, so content
    //     that grew between two renders (a long line wrapping, an image
    //     loading, a message that was still being written) is caught. The
    //     transcript only re-pinned when the message COUNT changed, which
    //     misses every growth that does not add a message.

    function scrollTranscriptTo(el, top) {
      if (!el) return;
      el.scrollTop = top;
      selfTranscriptScrollRef.current = el.scrollTop;
    }

    function onTranscriptScroll(e) {
      var node = e.target;
      var id = selectedRef.current;
      if (!id) return;
      // Our own jump (and the clamp that follows it) is not the user taking over.
      if (Math.abs(node.scrollTop - selfTranscriptScrollRef.current) < 2) return;
      var gap = node.scrollHeight - node.scrollTop - node.clientHeight;
      var atBottom = gap < BOTTOM_THRESHOLD;
      setTranscriptAtBottom(atBottom);
      if (atBottom) {
        transcriptModeRef.current.set(id, "bottom");
        transcriptTopRef.current.delete(id);
      } else {
        transcriptModeRef.current.set(id, "fixed");
        transcriptTopRef.current.set(id, node.scrollTop);
      }
    }

    // Свернуть/развернуть верхнюю полосу вкладки «транскрипт». Настройка
    // читателя, а не карточки, поэтому живёт в localStorage: свернув полосу
    // один раз, её не приходится сворачивать на каждой карточке заново.
    function toggleLiveCollapsed() {
      setLiveCollapsed(function (prev) {
        var next = !prev;
        try {
          window.localStorage.setItem(LIVE_COLLAPSED_KEY, next ? "1" : "0");
        } catch (e) {
          // Приватный режим без localStorage: полоса просто не запомнится.
        }
        return next;
      });
    }

    function jumpTranscriptToBottom() {
      var el = transcriptScrollRef.current;
      var id = selectedRef.current;
      if (id) {
        transcriptModeRef.current.set(id, "bottom");
        transcriptTopRef.current.delete(id);
      }
      scrollTranscriptTo(el, el ? el.scrollHeight : 0);
      setTranscriptAtBottom(true);
    }

    // Pin the transcript to the tail of the card on screen, unless the reader
    // picked a spot on it. Called after the new content is painted.
    function pinTranscriptToBottom() {
      var id = selectedRef.current;
      if (!id) return;
      var el = transcriptScrollRef.current;
      if (!el) return;
      var mode = transcriptModeRef.current.get(id) || "bottom";
      if (mode !== "bottom") {
        // The reader is somewhere in the middle: hold that spot.
        var top = transcriptTopRef.current.get(id);
        if (top != null) scrollTranscriptTo(el, top);
        return;
      }
      scrollTranscriptTo(el, el.scrollHeight);
      setTranscriptAtBottom(true);
    }

    // 0.5 s watchdog — the same cadence as the log pane's. Content grows
    // between renders for reasons the message count cannot see (a wrapped
    // line, a still-streaming message), and without this the pane silently
    // stops following the tail.
    useEffect(function () {
      var h = setInterval(function () {
        if (paneRef.current !== "transcript") return;
        var id = selectedRef.current;
        if (!id) return;
        if ((transcriptModeRef.current.get(id) || "bottom") !== "bottom") return;
        var el = transcriptScrollRef.current;
        if (!el) return;
        var gap = el.scrollHeight - el.scrollTop - el.clientHeight;
        if (gap > 1 && el.scrollHeight > el.clientHeight) {
          scrollTranscriptTo(el, el.scrollHeight);
        }
      }, FOLLOW_MS);
      return function () {
        clearInterval(h);
      };
    }, []);

    // "развернуть лог" / "свернуть": drop the cached window for this task and
    // restart the poll from byte 0 (expanded) or from the tail. Bumping
    // `expandTick` re-runs the log effect, which re-reads the flag from
    // expandRef — no other effect (and no re-selection) is disturbed.
    function toggleExpand() {
      var id = selectedRef.current;
      if (!id) return;
      var next = {};
      for (var k in expandRef.current) {
        if (Object.prototype.hasOwnProperty.call(expandRef.current, k)) {
          next[k] = expandRef.current[k];
        }
      }
      next[id] = !next[id];
      setExpanded(next);
      // The cached window was read with the other mode — drop it so the
      // re-run refetches instead of showing the previous mode's bytes.
      cacheRef.current.delete(id);
      var fresh = emptyLog();
      fresh.expanded = !!next[id];
      logRef.current = fresh;
      setLog(fresh);
      // Expanding shows the file's beginning: land there, not at the bottom.
      modeRef.current.set(id, next[id] ? "top" : "bottom");
      topRef.current.set(id, 0);
      setAtBottom(!next[id]);
      // Swapping the content for an empty one makes the browser clamp scrollTop
      // to 0 and fire a scroll event. Record 0 as "ours" so onScroll leaves the
      // mode alone and the expanded window stays anchored at its first line.
      if (next[id]) selfLogScrollRef.current = 0;
      restoreRef.current = null;
      setExpandTick(function (n) { return n + 1; });
    }

    // Board labels show the human-readable title only, never the slug. The
    // board payload names the title `name` (some callers send `title`); a
    // missing title falls back to a humanized slug, then to a neutral label —
    // the raw slug itself is never rendered.
    function boardTitle(b) {
      if (!b) return "";
      var raw = String(b.title || b.name || "").trim();
      return raw || humanizeBoardSlug(b.slug);
    }
    function humanizeBoardSlug(slug) {
      var words = String(slug || "").replace(/[-_]+/g, " ").trim();
      if (!words) return "Без названия";
      return words.split(/\s+/).map(function (w) {
        return w.charAt(0).toUpperCase() + w.slice(1);
      }).join(" ");
    }

    // --- New task -------------------------------------------------------
    // The board a fresh form would land on: the board the header filter
    // points at, else the route's current board. With a header selection the
    // form opens on that board (seed in openCreate); with none `draftBoard`
    // starts empty so the board must be chosen explicitly.
    function boardHint() {
      var slug = (board !== ALL_BOARDS && board) ? board
        : (currentBoard || (boards.length ? boards[0].slug : ""));
      if (!slug) return "";
      for (var i = 0; i < boards.length; i++) {
        if (boards[i].slug === slug) return boardTitle(boards[i]);
      }
      return humanizeBoardSlug(slug);
    }

    // Copy a board's workspace defaults into the form. `default_workspace_kind`
    // is the bundled route's own recommendation: worktree when the board's
    // project directory is a git repo, dir otherwise, scratch without one.
    // Called both on open and whenever the board select changes, so switching
    // boards re-proposes the right workspace instead of keeping the old one.
    //
    // RETURNS the kind it applied. The caller needs it immediately: on a board
    // switch the project re-anchors right after this, and reading `draftWsKind`
    // there would return the PREVIOUS render's value — a setState from this very
    // call has not landed yet. That staleness is not cosmetic: with a project
    // selected it left `worktree` paired with the project's `primary_path`,
    // and a path sent to create_task is exactly what suppresses the project
    // worktree anchor.
    function applyBoardWorkspace(slug) {
      var meta = null;
      for (var i = 0; i < boards.length; i++) {
        if (boards[i].slug === slug) meta = boards[i];
      }
      var workdir = meta ? meta.default_workdir : "";
      if (!workdir) {
        setDraftWsKind("scratch");
        setDraftWsPath("");
        return "scratch";
      }
      var kind = meta.default_workspace_kind === "dir" ? "dir" : "worktree";
      setDraftWsKind(kind);
      setDraftWsPath(workdir);
      return kind;
    }

    // Projects in picker order: the chosen board's own first, then projects
    // bound to another board, then unbound ones.
    //
    // NOT filtered by board, deliberately. `projects.board_slug` names where a
    // project is *used*, not where it *may* be used: the column is nullable (a
    // project created without `--board` has NULL there, and would be
    // unreachable behind a filter), and `_resolve_project_link` validates
    // nothing about board membership — a card may legitimately carry a project
    // that names some other board. Filtering would forbid a legal call.
    //
    // Stable within each group, so the list does not reshuffle between renders.
    function orderedProjects(slug) {
      var rank = function (p) {
        if (!p.board_slug) return 2;          // unbound goes last
        return p.board_slug === slug ? 0 : 1; // ours first, then other boards
      };
      return projects
        .map(function (p, i) { return { p: p, i: i }; })
        .sort(function (a, b) {
          var d = rank(a.p) - rank(b.p);
          return d !== 0 ? d : a.i - b.i;
        })
        .map(function (w) { return w.p; });
    }

    // The project object behind `draftProject`, or null when none is chosen
    // (or when it vanished from the list — a project archived mid-form must
    // degrade to "no project", never to a dangling id in the payload).
    function findProject(id) {
      for (var i = 0; i < projects.length; i++) {
        if (projects[i].id === id) return projects[i];
      }
      return null;
    }

    // Re-derive the workspace PATH from the chosen project.
//
//    A project is an ANCHOR, and `kanban_db._resolve_project_link` anchors it
//    differently per workspace kind — the form has to follow, or the card runs
//    somewhere the picker never promised:
//
//      worktree — the project's repo becomes the root. `create_task` builds
//        `<primary>/.worktrees/<task-id>` and the deterministic
//        `<project-slug>/<task-id>-<title-slug>` branch, but ONLY while no
//        path is sent: `_resolve_project_link` sets `project_repo` under
//        `workspace_path is None`. So the path is cleared here — a stale
//        `board.default_workdir` would otherwise win, and for board `ff` that
//        is /home/alexander/src/ff, a container that is not a git repo at all.
//
//      dir — the project supplies NO path. `create_task` falls straight through
//        to `board.default_workdir`, which for `ff` is that same container:
//        picking `ff-front` + dir would then run in /home/alexander/src/ff
//        rather than in /home/alexander/src/ff/ff-front-v1. Sending the
//        project's own `primary_path` is what makes `dir` mean what the
//        picker says. A manual edit afterwards still wins — this only sets
//        the default, it does not lock the field.
//
//      scratch — no path is sent and no project either, so nothing to derive.
//
//    `kind` is passed in rather than read from state: this also runs from the
//    workspace-kind select, whose new value has not reached state yet.
    function applyProjectAnchor(projectId, kind) {
      var proj = findProject(projectId);
      if (!proj) return;
      if (kind === "worktree") {
        setDraftWsPath("");
      } else if (kind === "dir" && proj.primary_path) {
        setDraftWsPath(proj.primary_path);
      }
    }

    // The workspace kind a chosen project implies, overriding the board's own
    // recommendation.
    //
    // `primary_is_repo` comes from this plugin's /projects route (a git probe,
    // cached server-side). A project whose repo EXISTS should default to a
    // worktree even when the board's directory is not one — board `ff`'s
    // `default_workdir` is the container /home/alexander/src/ff, so its
    // `default_workspace_kind` is always `dir` and every project on it would
    // otherwise be offered a plain directory despite having a repo to branch.
    //
    // Only a DEFAULT: a project without a repo keeps the board's answer, and the
    // user can always override the kind by hand.
    function kindForProject(projectId, boardKind) {
      var proj = findProject(projectId);
      if (!proj) return boardKind;
      if (proj.primary_is_repo) return "worktree";
      return boardKind;
    }

    // --- Model override of a new card (ТЗ: provider first, then its model) ---
    // The pair the picked profile itself runs with. This is the form's DEFAULT:
    // an untouched picker means "whatever the worker would use anyway", so the
    // card is created with `model_override` NULL and keeps following the
    // profile if its config changes later.
    function profileModel(name) {
      var found = profiles.filter(function (p) { return p.name === name; })[0];
      return {
        provider: (found && found.provider) || "",
        model: (found && found.model) || "",
      };
    }

    // One provider row from the catalog. A profile may name a provider the
    // curated catalog does not list (a local endpoint, e.g. `rig`/`kosareva`):
    // the row is synthesised so the closed select shows the real value instead
    // of jumping to the first entry — the same rule the assignee combobox
    // applies to a profile that is no longer installed.
    function providerRow(slug) {
      var rows = modelCatalog || [];
      for (var i = 0; i < rows.length; i++) {
        if (rows[i].slug === slug) return rows[i];
      }
      return { slug: slug, label: slug, models: [] };
    }

    // Models to offer for a provider, keeping the currently picked one in the
    // list even when the catalog does not carry it: a profile pinned to a
    // model outside the curated set must not be silently replaced by the
    // first entry.
    function modelChoices(slug) {
      var models = (providerRow(slug).models || []).slice();
      if (draftModel && models.indexOf(draftModel) === -1) models.unshift(draftModel);
      return models;
    }

    // Picking a profile re-initialises the picker with THAT profile's pair, so
    // the field opens on the worker's default model rather than empty.
    function applyProfileModel(name) {
      var pair = profileModel(name);
      setDraftProvider(pair.provider);
      setDraftModel(pair.model);
    }

    // What the picker asks for, in the shape `create_task` takes. All-empty =
    // no override: the pair still equals the profile's own model, so nothing
    // is written and the card stays on the worker default.
    function modelOverride() {
      var pair = profileModel(draftAssignee);
      var provider = (draftProvider || "").trim();
      var model = (draftModel || "").trim();
      if (!model) return { provider: "", model: "" };
      if (model === (pair.model || "") && provider === (pair.provider || "")) {
        return { provider: "", model: "" };
      }
      return { provider: provider, model: model };
    }

    function openCreate() {
      // Default to the board selected in the header list (if any). With no
      // board selected (ALL_BOARDS) this stays empty, preserving the explicit
      // pick requirement; a selected board can still be changed in the picker.
      var seedBoard = boardRef.current || ALL_BOARDS;
      setDraftBoard(seedBoard);
      applyBoardWorkspace(seedBoard);
      // No project until a board is chosen, same reason the workspace starts
      // empty: a project is bound to one board, and there is no board yet.
      setDraftProject("");
      setDraftTitle("");
      setDraftBody("");
      setDraftAssignee("");
      applyProfileModel("");
      setDraftPriority("0");
      setDraftRuntime("0");
      setDraftStatus("ready");
      setCreateNote({ kind: "", text: "" });
      setCreateOpen(true);
    }

    function closeCreate() {
      if (createBusy) return;
      setCreateOpen(false);
    }

    function submitCreate() {
      if (createBusy) return;
      var title = draftTitle.trim();
      if (!title) {
        setCreateNote({ kind: "err", text: "нужен заголовок" });
        return;
      }
      // The board is explicit by design (ТЗ) — no implicit fallback to the
      // filter or to `default`, which is how tasks used to land on the wrong one.
      if (!draftBoard) {
        setCreateNote({ kind: "err", text: "выберите доску явно" });
        return;
      }
      // The profile is explicit too (ТЗ): an unassigned card sits in `ready`
      // forever — the dispatcher skips it unless `kanban.default_assignee` is
      // configured, and that setting is not this form's business. The picker
      // is marked red and the button stays disabled until one is picked, so
      // this guard is the backstop for the Enter key (which submits without
      // going through the button).
      if (!draftAssignee) {
        setCreateNote({ kind: "err", text: "выберите профиль — без него задачу никто не выполнит" });
        return;
      }
      if (draftWsKind === "dir" && !draftWsPath.trim()) {
        setCreateNote({ kind: "err", text: "нужен путь к каталогу" });
        return;
      }
      // The provider only means something together with a model: the core
      // refuses `provider_override` without `model_override`
      // (`kanban_db._validate_model_override`) — a bare provider would
      // re-resolve the profile's model against another backend. The model
      // select is filled by the provider change, so this is the backstop.
      var override = modelOverride();
      if (!(draftModel || "").trim() && (draftProvider || "").trim()) {
        setCreateNote({ kind: "err", text: "выберите модель для выбранного провайдера" });
        return;
      }
      // A project that vanished from the list (archived mid-form) must not be sent
      // as a dangling id. Board membership is deliberately NOT checked: a card
      // may legitimately carry a project bound to another board — or to none —
      // and `_resolve_project_link` imposes no such rule.
      var project = findProject(draftProject);
      if (draftProject && !project) {
        setCreateNote({
          kind: "err",
          text: "выбранный проект больше недоступен — выберите заново",
        });
        return;
      }
      // A project without `primary_path` cannot anchor anything: for worktree
      // `create_task` would fall back to the board's default_workdir, and for
      // dir it would land on the same board directory. Refuse rather than
      // create a card whose workspace nobody chose.
      if (project && !project.primary_path) {
        setCreateNote({
          kind: "err",
          text: "у проекта «" + project.name + "» не задан primary_path — задайте его в настройках проекта",
        });
        return;
      }
      // `scratch` is an explicit opt-out from the project (#106342): the core
      // reads a project as "anchor me to that repo", and scratch means the
      // opposite. Sending both would have `create_task` either upgrade the kind
      // or invent a worktree, so the project is simply not sent — and the form
      // says so on screen rather than dropping it behind the user's back.
      var sendProject = project && draftWsKind !== "scratch";
      // Runtime cap in MINUTES; 0 or blank = бесконечно. Reject negatives and
      // junk early rather than sending them to the dispatcher. The API speaks
      // seconds (`max_runtime_seconds`), so the conversion happens here — once,
      // in one place.
      var minutes = parseInt(draftRuntime, 10);
      if (isNaN(minutes) || minutes < 0) {
        setCreateNote({ kind: "err", text: "время должно быть числом минут (0 = бесконечно)" });
        return;
      }
      var runtimeSeconds = minutes * 60;
      setCreateBusy(true);
      setCreateNote({ kind: "", text: "" });
      var payload = {
        title: title,
        body: draftBody,
        assignee: draftAssignee || null,
        priority: parseInt(draftPriority, 10) || 0,
        // 0 means "no cap" — the column stays NULL so the dispatcher's
        // `max_runtime_seconds IS NOT NULL` guard skips the task entirely.
        max_runtime_seconds: runtimeSeconds > 0 ? runtimeSeconds : null,
      };
      // The model override goes out ONLY when the picker differs from the
      // profile's own pair (see modelOverride). `provider_override` is sent
      // with it on purpose: the pair is what the gateway applies as a unit,
      // and a model without its provider would be resolved against the
      // profile's backend instead.
      if (override.model) {
        payload.model_override = override.model;
        if (override.provider) payload.provider_override = override.provider;
      }
      // `triage` and `blocked` are create-time states in the core; `todo` and
      // `scheduled` are reached by the follow-up PATCH below.
      if (draftStatus === "triage") payload.triage = true;
      if (draftWsKind) payload.workspace_kind = draftWsKind;
      // The project goes out ONLY when one was picked. An empty picker means
      // "no project" and the key is omitted entirely — which is also what
      // keeps the card off the board's own `project_id` (see create_task: it
      // only fills that in when `project_id is None` and the kind is not
      // scratch). An explicit `project_id` always beats the board default, so
      // the form never depends on what `board.json.project_id` happens to be.
      if (sendProject) payload.project_id = project.id;
      // A path only means something for a persistent workspace; sending one
      // with scratch would pin a scratch task to a directory.
      //
      // For a project-linked WORKTREE the path must not go, whatever the form
      // state says: `create_task` derives `<primary>/.worktrees/<task-id>` and
      // the deterministic branch only while `workspace_path is None`
      // (`_resolve_project_link`), and a path would suppress that anchor and
      // point the card at whatever directory is in the field. The field shows a
      // read-only preview here, but the rule is repeated on submit so the
      // guarantee does not rest on that field being read-only.
      //
      // A worktree with NO project is the other case: there the path is the
      // repository to branch from, and it must be sent — that is the long
      // standing behaviour for a repo-backed board.
      var pathForWorktree = draftWsKind === "worktree" && !sendProject;
      if (draftWsKind !== "scratch" && draftWsPath.trim() &&
          (pathForWorktree || draftWsKind !== "worktree")) {
        payload.workspace_path = draftWsPath.trim();
      }
      fetchJSON(
        KANBAN_API + "/tasks?board=" + encodeURIComponent(draftBoard),
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }
      ).then(function (r) {
        setCreateBusy(false);
        if (!r.task) {
          setCreateNote({
            kind: "err",
            text: r.detail || r.error || r.__error || "не удалось создать задачу",
          });
          return;
        }
        var created = r.task;
        // `todo`, `scheduled` and `blocked` are not create-time states in the
        // core, so the card is created and then moved through the very same
        // PATCH the built-in plugin uses for a drag into that column. `ready`
        // (default) and `triage` (sent as a flag) need no second call.
        //
        // `wantStatus` is captured here rather than read off `draftStatus` at
        // every step, so one render's value drives the whole sequence.
        var wantStatus = draftStatus;
        var wantsMove =
          wantStatus === "todo" ||
          wantStatus === "scheduled" ||
          wantStatus === "blocked";
        var patchStatus = function () {
          return fetchJSON(
            KANBAN_API + "/tasks/" + encodeURIComponent(created.id) + "?board=" +
            encodeURIComponent(draftBoard),
            {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ status: wantStatus }),
            }
          ).then(function (m) {
            return {
              task: m && m.task ? m.task : null,
              why: (m && (m.detail || m.error)) || "",
            };
          }).catch(function (e) {
            return { task: null, why: String((e && e.message) || e) };
          });
        };
        var finish = function (patched, why) {
          if (patched && patched.status) created.status = patched.status;
          insertCreated(created);
          // A card that did not reach the requested state is a real failure.
          // Reporting "создано" alone would leave the user believing the card is
          // in the column they picked, so the note names the state it is
          // actually in. Set AFTER insertCreated, which writes its own success
          // note; the header keeps showing this one because the modal is closed
          // by then.
          if (wantsMove && created.status !== wantStatus) {
            setCreateNote({
              kind: "err",
              text: "создано как " + created.status + ", а не " + wantStatus +
                (why ? " (" + why + ")" : "") + " — перетащите карточку вручную",
            });
          }
        };
        if (!wantsMove) {
          finish(null, "");
          return;
        }
        patchStatus().then(function (first) {
          if (first.task && first.task.status === wantStatus) return finish(first.task, "");
          // One retry: a single dropped or refused PATCH must not silently
          // strand the card in `ready`.
          return patchStatus().then(function (second) {
            finish(second.task, first.why || second.why);
          });
        });
      }).catch(function (e) {
        setCreateBusy(false);
        setCreateNote({ kind: "err", text: String((e && e.message) || e) });
      });

      // Two things the bundled serializer does not give us:
      //  - `board`, which this panel resolves from the list it holds — without
      //    it boardOf() answers "default" for a task created on another board
      //    and the log/comments polls ask the wrong board (404);
      //  - the row itself, which only the next 2s poll would deliver. It is
      //    inserted here (sorted like the backend does) so the task is visible
      //    and selectable at once, for the same boardOf() reason.
      function insertCreated(created) {
        setCreateBusy(false);
        created.board = draftBoard;
        setTasks(function (prev) {
          if (prev.some(function (t) { return t.id === created.id; })) return prev;
          return prev.concat([created]).sort(compareTasks);
        });
        if (board !== ALL_BOARDS && boardSlug(created) !== board) {
          setBoard(boardSlug(created));
          storeBoard(boardSlug(created));
        }
        // A freshly created card must be visible: leave the board settings
        // pane (if it was open) and show the task again.
        setBoardView("tasks");
        setSelected(created.id);
        setPane("log");
        setCreateOpen(false);
        setCreateNote({ kind: "ok", text: "создано: " + created.id });
      }
    }

    function onCreateKeyDown(e) {
      // Enter submits (Shift+Enter keeps the newline), Esc closes.
      if (e.key === "Enter" && !e.shiftKey && e.target &&
          e.target.tagName === "INPUT") {
        e.preventDefault();
        submitCreate();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        closeCreate();
      }
    }

    // Rows are rendered from the SORTED list, and the sort inputs come from the
    // backfill cache when /tasks/all does not carry them yet — so the rendered
    // data-attributes below always describe the numbers the order was built
    // from, never a stale 0.
    var sortedTasks = tasks.slice().sort(compareTasks);

    function visibleTasks() {
      var filter = board === ALL_BOARDS ? null : board;
      var q = (query || "").trim();
      // De-duplicated by board+id: one board's db can only hold a task once, but
      // a board whose slug is listed twice (the `boards/default/` directory
      // next to the legacy `<root>/kanban.db`) made the backend answer with the
      // same card twice, and a list must never show a card twice no matter what
      // the payload says.
      var seen = {};
      return sortedTasks.filter(function (t) {
        var key = boardSlug(t) + "/" + t.id;
        if (seen[key]) return false;
        if (filter && boardSlug(t) !== filter) return false;
        if (!showArchived && t.status === "archived") return false;
        if (q && !matchesQuery(t)) return false;
        seen[key] = true;
        return true;
      });
    }

    // --- Sort-key backfill ---------------------------------------------------
    // /tasks/all sorts by priority and completion time, but those fields only
    // reach the browser after the dashboard process re-imports this plugin's
    // Python (i.e. after a restart). Until then it answers without them, and a
    // priority-ordered list is indistinguishable from an unsorted one.
    //
    // The bundled kanban `/board` route carries both fields and is mounted at
    // process start, so it is always live — at ~4x the payload, on a 15 s tick,
    // and only for boards that currently show tasks. As soon as one /tasks/all
    // response carries the fields natively, the whole backfill shuts down.
    useEffect(function () {
      if (SORT_KEYS_NATIVE) return;
      var stop = false;
      var busy = false;
      function tick() {
        if (busy) return;
        // Boards that actually contribute rows right now — a board filtered out
        // (or holding no visible task) costs no request.
        var needed = {};
        tasksRef.current.forEach(function (t) {
          if (boardRef.current !== ALL_BOARDS && boardSlug(t) !== boardRef.current) return;
          if (!showArchivedRef.current && t.status === "archived") return;
          if (!(queryRef.current || "").trim()) return;
          needed[t.board || "default"] = true;
        });
        var slugs = Object.keys(needed);
        if (!slugs.length) return;
        busy = true;
        Promise.all(slugs.map(function (slug) {
          return fetchJSON(
            KANBAN_API + "/board?include_archived=true&board=" + encodeURIComponent(slug)
          ).then(function (r) {
            if (!r || r.__error || !r.columns) return null;
            var out = [];
            for (var i = 0; i < r.columns.length; i++) {
              var ts = r.columns[i].tasks || [];
              for (var j = 0; j < ts.length; j++) {
                if (!ts[j].id) continue;
                out.push([ts[j].id, ts[j].priority || 0, ts[j].completed_at || 0]);
              }
            }
            return out;
          }).catch(function () { return null; });
        })).then(function (perBoard) {
          busy = false;
          if (stop) return;
          for (var i = 0; i < perBoard.length; i++) {
            for (var j = 0; j < (perBoard[i] || []).length; j++) {
              var e = perBoard[i][j];
              SORT_KEYS[e[0]] = { priority: e[1], completed_at: e[2] };
            }
          }
          setSortTick(function (n) { return n + 1; });
        });
      }
      tick();
      var h = setInterval(tick, SORT_KEYS_POLL_MS);
      return function () {
        stop = true;
        clearInterval(h);
      };
    }, [tasks, board, showArchived, query]);

    // Latch off the backfill the moment the cheap route reports the fields
    // itself. Read off the task payload rather than a probe request: the very
    // poll that delivers a native priority is already in hand.
    if (!SORT_KEYS_NATIVE && tasks.length && tasks[0] &&
        tasks[0].priority != null) {
      SORT_KEYS_NATIVE = true;
    }

    // Counters describe what the list is showing: with a board chosen they
    // count that board only.
    function counts() {
      var c = { running: 0, other: 0, archived: 0 };
      tasks.forEach(function (t) {
        if (board !== ALL_BOARDS && boardSlug(t) !== board) return;
        if (t.status === "running" || t.status === "scheduled") c.running++;
        else if (t.status === "archived") c.archived++;
        else c.other++;
      });
      return c;
    }

    var c = counts();
    // The element factory is needed from here on (the header, the worker badge),
    // not only further down the render body.
    var el = R.createElement;

    // --- Живые воркеры ---------------------------------------------------
    //
    // «N running» выше считает КАРТОЧКИ, а бейдж — ПРОЦЕССЫ. Совпадать они
    // обязаны не всегда: воркер, который пережил уход своей карточки из
    // running, продолжает работать (иногда минутами), а карточка без процесса
    // продолжает числиться running. Оба расхождения видны сразу: первое —
    // пометкой «доделывает», второе — пометкой «без воркера».
    function liveWorkers() {
      return (workers || []).filter(function (w) {
        return board === ALL_BOARDS || w.board === board;
      });
    }

    function workerStats() {
      var list = liveWorkers();
      var seen = {};
      var stats = { n: list.length, tasks: 0, after: 0, stale: 0, remote: 0 };
      list.forEach(function (w) {
        seen[w.board + "/" + w.task_id] = true;
        if (w.phase === "after") stats.after++;
        else if (w.phase === "stale") stats.stale++;
        if (w.state === "remote") stats.remote++;
      });
      stats.tasks = Object.keys(seen).length;
      return stats;
    }

    // Карточки по статусам для той же выборки. Нужны, чтобы объяснить разницу
    // со счётчиком слева: он кладёт `scheduled` в «running», а запланированную
    // карточку никто не выполняет — процесса у неё нет и быть не должно.
    function cardStats() {
      var s = { running: 0, scheduled: 0 };
      tasks.forEach(function (t) {
        if (board !== ALL_BOARDS && boardSlug(t) !== board) return;
        if (t.status === "running") s.running++;
        else if (t.status === "scheduled") s.scheduled++;
      });
      return s;
    }

    // Карточку из панели воркеров открываем там, где она действительно есть:
    // поиск сбрасывается, а доска переключается только если выбранная доска
    // эту карточку скрывает (когда доска не выбрана, переключать нечего).
    function openWorkerCard(w) {
      if (board !== ALL_BOARDS && w.board && w.board !== board) {
        setBoard(w.board);
        storeBoard(w.board);
      }
      setQuery("");
      setBoardView("tasks");
      setSelected(w.task_id);
      setWorkersOpen(false);
    }

    var ws = workerStats();
    var cs = cardStats();
    var wList = liveWorkers();
    // У одной карточки может оказаться несколько записей (повторные запуски):
    // на строке списка нужна самая требующая внимания, а не последняя.
    var workerByTask = {};
    wList.forEach(function (w) {
      var key = w.board + "/" + w.task_id;
      var prev = workerByTask[key];
      if (!prev || (prev.phase === "running" && w.phase !== "running")) {
        workerByTask[key] = w;
      }
    });

    // Подпись бейджа: «2 воркера на 2 задачах» + пометки расхождений. Число
    // задач сидит в отдельном спэне, чтобы на узком экране от него осталась
    // короткая форма («· 2 задачи») — место в шапке там дорогое, а само число
    // воркеров должно читаться первым.
    var workerFace = ws.n + " " + plural(ws.n, "воркер", "воркера", "воркеров");
    // При нуле задач вторая половина не нужна: «0 воркеров на 0 задачах» —
    // два слова про одно и то же.
    var workerTasksWide = ws.n ? " на " + ws.tasks + " " +
      plural(ws.tasks, "задаче", "задачах", "задачах") : "";
    var workerTasksCompact = ws.n ? " · " + ws.tasks + " " +
      plural(ws.tasks, "задача", "задачи", "задач") : "";
    var workerFlags = [];
    if (ws.after) {
      workerFlags.push(ws.after + " " +
        plural(ws.after, "доделывает", "доделывают", "доделывают"));
    }
    if (ws.stale) {
      workerFlags.push(ws.stale + " " + plural(ws.stale, "без воркера", "без воркера", "без воркера"));
    }
    var workersTitle =
      "живых процессов-воркеров: " + ws.n + " · задач: " + ws.tasks +
      "\nкарточек в running: " + cs.running +
      (cs.scheduled
        ? " (ещё " + cs.scheduled + " запланированных — счётчик слева считает и их, " +
          "но процесса у них нет и быть не должно)"
        : "") +
      (ws.after
        ? "\nдоделывают карточку, которая уже не в running: " + ws.after +
          " — это и есть «ушёл из in progress, а всё ещё работает»"
        : "") +
      (ws.stale
        ? "\nкарточек в running без живого процесса: " + ws.stale +
          " (claim протух или reap не успел)"
        : "") +
      (ws.remote
        ? "\nна другой машине (отсюда не проверить): " + ws.remote
        : "") +
      "\nнажмите, чтобы посмотреть, кто именно работает";

    // Сводка для панели: одной строкой, что именно показывают числа.
    var workerSummary = ws.n
      ? workerFace + workerTasksWide +
        (ws.after
          ? " · " + ws.after + " " +
            plural(ws.after, "доделывает", "доделывают", "доделывают") +
            " карточку вне running"
          : "") +
        (ws.stale ? " · " + ws.stale + " в running без процесса" : "")
      : "процессов нет: ни одна карточка сейчас никем не выполняется";

    var workersReady = Array.isArray(workers);
    var workersBadge = !workersReady ? null : el(
      "button",
      {
        type: "button",
        className: "hlv-workers" +
          (ws.after || ws.stale ? " hlv-workers-alert" : "") +
          (ws.n ? "" : " hlv-workers-idle"),
        title: workersTitle,
        "aria-label": "живые воркеры: " + workersTitle,
        onClick: function () { setWorkersOpen(true); },
        "data-workers": String(ws.n),
        "data-workers-after": String(ws.after),
        "data-workers-stale": String(ws.stale),
      },
      el("span", { className: "hlv-workers-face" }, workerFace),
      el("span", { className: "hlv-workers-tasks-wide" }, workerTasksWide),
      el("span", { className: "hlv-workers-tasks-compact" }, workerTasksCompact),
      workerFlags.length
        ? el("span", { className: "hlv-workers-flag" }, " · " + workerFlags.join(" · "))
        : null
    );
    // `sortTick` is read here (not merely declared) so the backfill's state bump
    // re-renders the rows in their new priority/completion order. Without this
    // reference the value would be dead and the fill-in would only show up on
    // the next 2 s list poll.
    if (sortTick < 0) return null;
    var vt = visibleTasks();

    // Board switcher — a horizontal list at the very top of the tab. There is
    // no "all boards" item: no selected board is the merged view, so clicking
    // the active board clears the selection and returns to it. The list
    // scrolls sideways when there are more boards than fit.
    //
    // The label is the board's title only (never the "slug — name" pair the
    // old selector printed); the same string goes into `title`.
    var boardLabel = boardTitle;
    var boardList = el(
      "div",
      {
        className: "hlv-board-list",
        role: "group",
        "aria-label": board
          ? "доски, выбрана " + (boards.filter(function (b) {
              return b.slug === board;
            }).map(boardTitle)[0] || "выбранная доска")
          : "доски, ни одна не выбрана",
        "data-active-board": board,
      },
      boards.map(function (b) {
        var active = board === b.slug;
        return el(
          "button",
          {
            key: b.slug,
            type: "button",
            className: "hlv-board-tab" + (active ? " active" : ""),
            "data-board-slug": b.slug,
            "aria-pressed": active ? "true" : "false",
            title: active
              ? boardLabel(b) + " — нажмите, чтобы снять выбор"
              : "показать задачи доски " + boardLabel(b),
            onClick: function () {
              var next = active ? ALL_BOARDS : b.slug;
              setBoard(next);
              storeBoard(next);
              if (!next) setBoardView("tasks");
              setBoardNote({ kind: "", text: "" });
              setArchiveDoneNote({ kind: "", text: "" });
              // A draft belongs to one board: never carry edits across a switch.
              setBoardDraft(null);
              setBoardSaveError("");
            },
          },
          boardLabel(b)
        );
      })
    );

    // The board row, the "archived" checkbox and (once a board is selected)
    // the tasks/settings switch share one block at the top.
    var boardBlock = el(
      "div",
      { className: "hlv-board-block" },
      boardList,
      el(
        "label",
        { className: "hlv-check" },
        el("input", {
          type: "checkbox",
          checked: showArchived,
          onChange: function (e) { setShowArchived(e.target.checked); },
        }),
        " archived"
      ),
      // The view switch only exists for a selected board: without one there
      // are no board settings to show (the merged task view is the only view).
      board
        ? el(
            "div",
            {
              className: "hlv-board-view-switch",
              role: "group",
              "aria-label": "вид выбранной доски",
            },
            el(
              "button",
              {
                type: "button",
                className: "hlv-board-view-btn" + (boardView === "tasks" ? " active" : ""),
                "data-board-view": "tasks",
                "aria-pressed": boardView === "tasks" ? "true" : "false",
                title: "обычный вид: список задач и карточка",
                onClick: function () { setBoardView("tasks"); },
              },
              "задачи"
            ),
            el(
              "button",
              {
                type: "button",
                className: "hlv-board-view-btn" + (boardView === "settings" ? " active" : ""),
                "data-board-view": "settings",
                "aria-pressed": boardView === "settings" ? "true" : "false",
                title: "настройки выбранной доски",
                onClick: function () {
                  setBoardNote({ kind: "", text: "" });
                  setBoardSaveError("");
                  setBoardDraft(selectedBoard ? boardDraftFrom(selectedBoard) : null);
                  setBoardView("settings");
                },
              },
              "настройки"
            )
          )
        : null,
      boardNote.text
        ? el("span", { className: "hlv-board-note " + boardNote.kind }, boardNote.text)
        : null
    );

    // --- Гейтвей -----------------------------------------------------------
    // Two explicit buttons rather than one toggle: a toggle changes its face
    // with the state, so the very control you reach for is the one you cannot
    // read at a glance. The inapplicable button is DISABLED rather than hidden,
    // so the strip does not jump when the state flips.
    //
    // `null` (the route did not answer — an older backend, a host without
    // systemd) draws nothing at all: buttons that cannot do anything would
    // promise more than the host can keep.
    var gwUnit = gateway ? (gateway.unit || "hermes-gateway.service") : "";
    var gwState = gateway ? (gateway.state || "") : "";
    var gwLabel = !gateway
      ? ""
      : gateway.active
        ? "запущен"
        : gateway.known === false
          ? "не найден"
          : gwState === "activating"
            ? "запускается…"
            : gwState === "deactivating"
              ? "останавливается…"
              : "остановлен";
    var gatewayBadge = !gateway ? null : el(
      "div",
      {
        className: "hlv-gateway" + (gateway.active ? " on" : " off"),
        title: "гейтвей (messaging): " + gwUnit +
          " · состояние: " + (gwState || "?") +
          (gateway.sub ? "/" + gateway.sub : "") +
          (gateway.known === false && gateway.error ? " · " + gateway.error : ""),
        "data-gateway-state": gwState,
        "data-gateway-active": gateway.active ? "1" : "0",
      },
      el("span", { className: "hlv-gateway-face" }, "гейтвей"),
      el("span", { className: "hlv-gateway-state" }, gwLabel),
      el("button", {
        type: "button",
        className: "hlv-gateway-btn",
        disabled: gatewayBusy || !!gateway.active || gateway.known === false,
        title: "запустить гейтвей (systemctl --user start " + gwUnit + ")",
        "data-gateway-action": "start",
        onClick: function () { controlGateway("start"); },
      }, "▶"),
      el("button", {
        type: "button",
        className: "hlv-gateway-btn",
        disabled: gatewayBusy || !gateway.active || gateway.known === false,
        title: "остановить гейтвей (systemctl --user stop " + gwUnit + ")",
        "data-gateway-action": "stop",
        onClick: function () { controlGateway("stop"); },
      }, "⏹"),
      gatewayNote.text
        ? el("span", { className: "hlv-gateway-note " + gatewayNote.kind },
            gatewayNote.text)
        : null
    );

    var header = el(
      "div",
      { className: "hlv-header" },
      el("span", { className: "hlv-hints" },
        c.running + " running · " + c.other + " queued · " + c.archived + " archived"),
      workersBadge,
      gatewayBadge,
      el("div", { className: "hlv-header-actions" },
        createNote.text && !createOpen ? el("span", {
          className: "hlv-hints hlv-create-flash " + createNote.kind,
          title: "последний результат создания задачи",
        }, createNote.text) : null,
        el("button", {
          type: "button",
          className: "hlv-btn",
          title: "создать задачу (Enter — создать, Esc — закрыть)",
          onClick: openCreate,
        }, "+ Новая задача"),
        el("span", {
          className: "hlv-dot" + (logBusy ? " hlv-dot-busy" : ""),
          title: logBusy ? "загрузка лога…" : "idle"
        })
      )
    );

    // Search field, directly above the task list (left column). Filters on every
    // keystroke — no debounce, no Enter. Matches the title and the description;
    // the clear button only appears once there is something to clear.
    var searchBox = el(
      "div",
      { className: "hlv-search" },
      el("input", {
        className: "hlv-input hlv-search-input",
        type: "search",
        value: query,
        placeholder: "поиск: название, описание, id задачи…",
        "aria-label": "поиск задач по названию, описанию и id",
        onChange: function (e) { setQuery(e.target.value); },
      }),
      query
        ? el("button", {
            type: "button",
            className: "hlv-search-clear",
            title: "очистить поиск",
            onClick: function () { setQuery(""); },
          }, "×")
        : null
    );

    var list = el(
      "div",
      { className: "hlv-list", ref: listRef, onScroll: onListScroll },
      vt.length === 0
        ? el("div", { className: "hlv-empty" },
            tasksError
              ? "error: " + tasksError
              : (query || "").trim()
                // A search that matched nothing is a different message from an
                // empty board — say which, so the user knows to clear the filter.
                ? "по запросу «" + query.trim() + "» ничего не найдено"
                : board === ALL_BOARDS
                  ? "no tasks"
                  : "на доске «" + (boards.filter(function (b) {
                      return b.slug === board;
                    }).map(boardTitle)[0] || "Без названия") + "» задач нет")
        : vt.map(function (t) {
            var active = t.id === selected;
            var inp = sortInputs(t);
            var pickKey = taskKey(t);
            var on = !!picked[pickKey];
            return el(
              "div",
              {
                key: t.id,
                // Строка = ячейка галочки + сама кнопка-карточка. Кнопка внутри
                // кнопки была бы невалидным HTML, поэтому обёртка — div.
                className: "hlv-row-cell" + (on ? " picked" : ""),
                "data-pick-key": pickKey,
              },
              el("input", {
                type: "checkbox",
                className: "hlv-row-check",
                checked: on,
                "data-pick-id": t.id,
                title: on
                  ? "снять отметку с задачи " + t.id
                  : "отметить задачу " + t.id + " для групповой смены состояния",
                "aria-label": "выбрать задачу " + t.id,
                onChange: function () { togglePick(t); },
              }),
              el("button",
              {
                key: t.id,
                type: "button",
                "data-task-id": t.id,
                // Mirror of the sort inputs, so the ordering rule can be
                // asserted from the DOM instead of inferred from the titles.
                "data-status": t.status || "",
                "data-priority": String(inp.priority),
                "data-completed-at": String(inp.completed_at),
                // The `ready` lane is ordered by created_at ASC (see taskSortKey),
                // so the row has to carry it — without this attribute the DOM
                // cannot show which of two equal-priority cards goes first, and
                // the render test can only re-derive the order by re-implementing
                // the rule instead of reading it off the page.
                "data-created-at": String(t.created_at || 0),
                className: "hlv-row" + (active ? " active" : ""),
                ref: function (node) {
                  if (node) rowRefs.current.set(t.id, node);
                  else rowRefs.current.delete(t.id);
                },
                onClick: function () { setSelected(t.id); },
                title: t.id + (t.board ? " · board " + t.board : ""),
              },
              el("span", { className: "hlv-row-title" }, t.title),
              // Id + creation stamp, always visible: the id is how a card is
              // referred to everywhere else (board links, log filenames, chat,
              // «задача t_…»), and the creation moment separates cards that a
              // single dispatch created within the same minute.
              el("span", { className: "hlv-row-sub" },
                el("span", { className: "hlv-row-id", title: "id задачи" }, t.id),
                el("span", {
                  className: "hlv-row-created",
                  title: "создана: " + (fmtDateTimeFull(t.created_at) || "?"),
                }, fmtDateTimeFull(t.created_at))
              ),
              el("span", { className: "hlv-row-meta" },
                el("span", { className: statusClass(t.status) }, STATUS_LABEL[t.status] || t.status),
                // Живой воркер, о котором статус НЕ говорит: карточка уже не в
                // running, а процесс всё ещё её доделывает (или наоборот —
                // карточка в running, а процесса нет). Ровно тот случай, ради
                // которого завели эту метку: по статусу его не видно.
                (function () {
                  var w = workerByTask[boardSlug(t) + "/" + t.id];
                  if (!w || w.phase === "running") return null;
                  return el("span", {
                    className: "hlv-row-worker " + w.phase,
                    title: w.phase === "after"
                      ? "воркер всё ещё работает, хотя карточка уже не в running: " +
                        fmtDuration(w.since_s) + " (pid " + w.pid + ", завершение: " +
                        (w.outcome || w.run_status || "?") + ")"
                      : "карточка в running, но живого процесса нет уже " +
                        fmtDuration(w.since_s),
                    "data-worker-phase": w.phase,
                  }, WORKER_PHASE_LABEL[w.phase]);
                })(),
                // The priority the list is ORDERED by, not the raw field:
                // sortInputs() already folds in the backfill cache, so this
                // badge can never disagree with the row's position or with
                // data-priority. Shown even at 0 — a card with no explicit
                // priority is still ordered by one, and "no badge" would read
                // as "the value is unknown".
                el("span", {
                  className: "hlv-row-priority",
                  title: "приоритет: чем выше, тем раньше dispatcher возьмёт задачу",
                }, "прио " + (inp.priority || 0)),
                t.board ? el("span", { className: "hlv-row-board" }, t.board) : null,
                t.assignee ? el("span", { className: "hlv-row-assignee" }, "@" + t.assignee) : null,
                t.comment_count ? el("span", {
                  className: "hlv-row-comments",
                  title: t.comment_count + " комментар.",
                }, "✉ " + t.comment_count) : null,
                el("span", { className: "hlv-row-time" }, timeAgo(t.last_heartbeat_at || t.started_at || t.created_at))
              )
              )
            );
          })
    );

    var preloader = el(
      "div",
      { className: "hlv-preloader" },
      el("span", { className: "hlv-spinner" }),
      el("span", null, "загрузка лога…")
    );

    // --- Log size + "развернуть лог" -------------------------------------
    // Sits on the same row as the лог/комментарии tabs, right-aligned: the file's
    // exact size in bytes, how much of it is on screen, and the toggle that loads
    // the whole file from byte 0 instead of only its tail.
    var isExpanded = !!expanded[selected];
    var logSize = log.size || 0;
    // `start` is where the window begins in the file; 0 = the very first byte.
    var logStart = log.start || 0;
    // How much of the file this window actually covers. Measured from the
    // rendered lines because the line cap can drop the end of a window: the
    // bytes that reached the screen are the file's bytes up to that drop.
    var windowBytes = log.loaded ? byteLen(log.lines.join("\n")) : 0;
    var shownBytes = log.loaded ? Math.min(logSize, logStart + windowBytes) : 0;
    var canExpand = !!selected && log.loaded && log.exists !== false &&
      (isExpanded || logStart > 0);
    var byteTitle = log.loaded && log.exists !== false
      ? "файл: " + logSize + " байт (" + fmtHuman(logSize) + ")" +
        (logStart > 0 ? " · показано с " + logStart + " байт" : " · показано с начала") +
        " · на экране: " + shownBytes + " байт" +
        (log.lines.length ? " · строк: " + log.lines.length : "")
      : "";
    var sizeInfo = selected && log.loaded && log.exists !== false
      ? el("span", { className: "hlv-bytes", title: byteTitle },
          fmtBytes(logSize) +
          (logStart > 0 ? " · " + fmtBytes(shownBytes) : ""))
      : null;
    var expandBtn = canExpand ? el("button", {
      type: "button",
      className: "hlv-expand",
      title: isExpanded
        ? "вернуться к хвосту лога"
        : "показать лог с начала (вместо " + fmtBytes(logSize) + " хвоста)",
      onClick: toggleExpand,
    }, isExpanded ? "свернуть ⤡" : "развернуть ⤢") : null;

    var logContent;
    if (!selected) {
      logContent = el("div", { className: "hlv-empty" }, "выберите задачу слева");
    } else if (!log.loaded) {
      logContent = preloader;
    } else if (log.exists === false) {
      logContent = el("div", { className: "hlv-empty" },
        "файла лога пока нет — он появится, когда воркер запустит задачу");
    } else if (log.lines.length) {
      logContent = el("pre", { className: "hlv-log-pre" }, log.lines.join("\n"));
    } else {
      logContent = el("div", { className: "hlv-empty" }, "лог пока пуст…");
    }

    // The new scheme leaves the card's log file nearly empty: the thin
    // worker client writes ONE line ("Session: local-…") into it and then
    // waits for the receipt. The transcript lives in the owner profile's
    // store instead, so the log pane says so rather than looking broken.
    //
    // The check needs the transcript of THIS card, and the transcript is only
    // loaded while its pane is open — so the note appears once the reader has
    // been to that tab, and never claims a wrong card's transcript.
    var transcriptIsLive = transcript.loaded && transcript.task_id === selected &&
      transcript.source === "owner_session";
    var logIsStub = transcriptIsLive && log.loaded && log.exists !== false &&
      log.lines.length <= 2;
    var logStubNote = logIsStub ? el("div", { className: "hlv-log-head-note" },
      "воркер-процесс пишет в этот файл только строку сессии — полный текст работы " +
      "карточки в вкладке «транскрипт»") : null;

    var logPane = el(
      "div",
      {
        className: "hlv-log",
        ref: scrollRef,
        onScroll: onScroll,
      },
      log.loaded && (log.headTruncated || (isExpanded && log.tailDropped)) &&
        el("div", { className: "hlv-log-head-note" },
          isExpanded
            ? "… показан кусок файла с начала — конец обрезан лимитом в " +
              log.tailDropped + " строк …"
            : "… начало файла отсечено (показан хвост) — «развернуть» покажет его с начала …"),
      logStubNote,
      logContent,
      selected && log.loaded && log.lines.length && !atBottom && el("button", {
        type: "button",
        className: "hlv-jump",
        onClick: jumpToBottom,
      }, "вниз ↓")
    );

    // --- Transcript pane ----------------------------------------------------
    //
    // The live conversation of the card: what the agent said and what its
    // tools answered. It comes from THIS plugin's `/transcript` route, which
    // reads the owner profile's session store — the place the transcript went
    // when the card stopped running as a separate worker process.
    //
    // Which source the transcript came from decides what the pane shows:
    //   "owner_session" — the store was read; the messages are here;
    //   "worker_log"    — the card ran the OLD way, as a worker process whose
    //                     stdout IS the transcript. That log is already in the
    //                     "лог" tab, so the pane points at it instead of
    //                     pretending to have nothing;
    //   "none"          — nothing to show.
    // The transcript belongs to ONE card. When the selection moves, the state
    // still describes the previous card until the new poll answers — showing
    // another card's messages would be a lie, so the pane waits instead.
    var transcriptIsForSelected = transcript.task_id === selected;
    var transcriptMessages = transcriptIsForSelected ? (transcript.messages || []) : [];
    var transcriptSource = transcriptIsForSelected ? (transcript.source || "") : "";

    // Живой поток модели — ПОСЛЕДНИЙ блок списка, который обновляется в
    // прямом эфире. Транскрипт выше — история: строка ассистента попадает в
    // него, когда вызов модели закончился. Здесь же токены текущего вызова.
    //
    // Ответ чужой карточки не показывается: при переключении панель ждёт
    // своего опроса, как и с транскриптом.
    var liveForSelected = !!selected && liveStream.task_id === selected;
    var liveText = liveForSelected ? (liveStream.text || "") : "";
    var liveReasoning = liveForSelected ? (liveStream.reasoning || "") : "";
    // Блок живёт, пока идёт вызов. После его конца текст остаётся ещё
    // несколько секунд: та же строка доезжает в транскрипт отдельным
    // сообщением, и мгновенное исчезновение читалось бы как сбой.
    var liveVisible = liveForSelected && liveStream.available &&
      (liveStream.streaming ||
        ((liveText || liveReasoning) && (liveStream.age_s == null || liveStream.age_s < 5)));
    var liveBlock = null;
    if (liveVisible) {
      var liveState = liveStream.streaming ? "пишет…" : "ответ закончен";
      if (liveStream.iteration) liveState += " · вызов #" + liveStream.iteration;
      liveBlock = el(
        "div",
        { className: "hlv-transcript-msg hlv-role-assistant hlv-live-msg" },
        el("div", { className: "hlv-transcript-head" },
          el("span", { className: "hlv-transcript-role" }, "--- assistant (поток)"),
          el("span", { className: "hlv-live-msg-state" }, liveState)),
        el("div", { className: "hlv-transcript-inner" },
          liveReasoning
            ? el("div", { className: "hlv-live-reasoning" },
                el("div", { className: "hlv-live-reasoning-label" }, "рассуждения"),
                el("pre", { className: "hlv-transcript-reasoning-text" }, liveReasoning))
            : null,
          liveText ? el("pre", { className: "hlv-transcript-text" }, liveText) : null,
          (!liveReasoning && !liveText)
            ? el("div", { className: "hlv-transcript-text hlv-transcript-empty" },
                "вызов начался — первых токенов ещё нет…")
            : null,
          // Модель думает, но рассуждения до плагина не доходят: это не
          // «ничего не думала», а настройка профиля — и читатель должен
          // видеть, какая именно.
          (!liveReasoning && liveText && !liveStream.reasoning_enabled)
            ? el("div", { className: "hlv-live-hint" },
                "рассуждения в профиле-владельце не отдаются плагину " +
                "(plugins.stream_reasoning_deltas: true)")
            : null,
          liveStream.error
            ? el("div", { className: "hlv-live-hint" }, "поток прервался: " + liveStream.error)
            : null));
    }

    var transcriptBody;
    if (!selected) {
      transcriptBody = el("div", { className: "hlv-empty" }, "выберите задачу слева");
    } else if (!transcript.loaded || !transcriptIsForSelected) {
      transcriptBody = el("div", { className: "hlv-preloader" },
        el("span", { className: "hlv-spinner" }),
        el("span", null, "загрузка транскрипта…"));
    } else if (transcriptSource === "worker_log") {
      transcriptBody = el("div", { className: "hlv-empty" },
        "карточка выполнена воркер-процессом — её транскрипт целиком в логе на вкладке «лог»");
    } else if (transcript.error) {
      transcriptBody = el("div", { className: "hlv-empty" },
        "транскрипт недоступен: " + transcript.error);
    } else if (!transcriptMessages.length && !liveBlock) {
      transcriptBody = el("div", { className: "hlv-empty" },
        "транскрипта пока нет — он появится, когда воркер начнёт работу");
    } else {
      // A card that went through review changed hands: the route returns the
      // messages of EVERY session that worked it, in claim order, each signed
      // with its profile. The divider marks where the card passed to the next
      // profile — the reader sees that the reviewer's stretch began here.
      var segmentHeads = {};
      (transcript.segments || []).forEach(function (s) {
        if (s && typeof s.index === "number") segmentHeads[s.index] = s;
      });
      var multiSegment = (transcript.segments || []).length > 1;
      var transcriptRows = [];
      var lastSegDrawn = -1;
      function segmentDivider(seg) {
        var bits = ["сессия " + (seg.index + 1)];
        if (seg.profile) bits.push(seg.profile);
        if (seg.model) bits.push("модель: " + seg.model);
        if (seg.at) bits.push(new Date(seg.at * 1000).toLocaleString());
        if (typeof seg.count === "number") bits.push("сообщений: " + seg.count);
        if (seg.error) bits.push("недоступна: " + seg.error);
        return el("div", { key: "seg-" + seg.index, className: "hlv-transcript-seg" },
          el("span", { className: "hlv-transcript-seg-text" }, bits.join(" · ")));
      }
      transcriptMessages.forEach(function (m) {
          var role = m.role || "";
          // The row's OWN id in its store — the global id the pane keys and
          // the cursor use is segment-scoped and would read as a huge number.
          var head = "--- " + role + " #" +
            (m.local_id != null ? m.local_id : m.id);
          if (m.tool_name) head += " (" + m.tool_name + ")";
          // Which PROFILE wrote this message. Messages of several profiles
          // share one list, so without the label the reader cannot tell whose
          // step it is. The name comes from the store path the board recorded
          // (`/profiles/<name>/state.db`), never from the card's assignee —
          // after a handoff those differ.
          var profileChip = m.profile
            ? el("span", {
                className: "hlv-transcript-profile",
                title: "профиль, который работал над этим сообщением: " + m.profile +
                  (m.session_id ? " · сессия " + m.session_id : ""),
              }, m.profile)
            : null;
          // Which MODEL the call was made on, when the store says it. The
          // route takes it from the session row (every turn of a claim runs
          // on that model) or, for a failed turn, from the row's own record —
          // `model_source` tells which, and the title says it in words. No
          // model in the store means no chip: an invented model name would be
          // worse than the silence.
          var modelChip = m.model
            ? el("span", {
                className: "hlv-transcript-model",
                title: "модель вызова: " + m.model +
                  (m.model_provider ? " · " + m.model_provider : "") +
                  (m.model_source === "call"
                    ? " (записана в самой строке — так была сделана эта попытка)"
                    : " (модель сессии)"),
              }, m.model)
            : null;
          if (multiSegment) {
            var segIdx = typeof m.segment === "number" ? m.segment : 0;
            var segMeta = segmentHeads[segIdx];
            if (segMeta && lastSegDrawn !== segIdx) {
              lastSegDrawn = segIdx;
              transcriptRows.push(segmentDivider(segMeta));
            }
          }
          // The READABLE body: the route unwrapped the tool result's JSON
          // envelope, so the reader sees the tool's own output with real
          // line breaks instead of a brace-wrapped blob whose newlines are
          // spelled "\n".
          var body = m.text || m.content || "";
          // The agent's reasoning — what the old worker log showed while it
          // streamed. It is a separate column of the assistant's row.
          var reasoning = m.reasoning || "";
          // A turn that only CALLS tools has an empty body; the calls live in
          // their own column, and without this the pane shows a blank row.
          var calls = m.tool_calls || [];
          // Only the AGENT's own steps are open by default. Everything else
          // — the user's turn, a tool's answer — is folded: the operator
          // asked for "все что не assistant шаги" to be collapsed, and a
          // transcript is mostly tool output that would drown the reasoning
          // if every block were open.
          //
          // The fold is a `<details>` WITHOUT an `open` prop on purpose:
          // React would re-apply the prop on every poll and slam the block
          // shut again the moment the reader opened it. Uncontrolled, the
          // browser keeps whatever the reader did.
          var isAgentStep = role === "assistant";
          var bodyNode = body
            ? el("pre", { className: "hlv-transcript-text" }, body)
            : el("div", { className: "hlv-transcript-text hlv-transcript-empty" },
                m.preview || (calls.length ? "" : "(пусто)"));
          var inner = isAgentStep
            ? el("div", { className: "hlv-transcript-inner" },
                reasoning
                  ? el("details", {
                      className: "hlv-transcript-reasoning",
                      // The reasoning opens itself (see autoOpenReasoning):
                      // the operator asked for the reasoning blocks to be
                      // expanded by default.
                      ref: autoOpenReasoning,
                      "data-msg-id": String(m.id),
                    },
                      el("summary", null, "рассуждения"),
                      el("pre", { className: "hlv-transcript-reasoning-text" }, reasoning),
                      m.reasoning_truncated
                        ? el("span", { className: "hlv-transcript-cut" }, "обрезано")
                        : null)
                  : null,
                calls.length
                  ? el("div", { className: "hlv-transcript-calls" },
                      calls.map(function (c) {
                        return el("div", { key: c.name, className: "hlv-transcript-call" },
                          "→ " + c.name + (c.arguments ? " " + c.arguments : ""));
                      }))
                  : null,
                bodyNode)
            : el("details", { className: "hlv-transcript-fold" },
                el("summary", { className: "hlv-transcript-fold-summary" },
                  el("span", { className: "hlv-transcript-role" }, head),
                  profileChip,
                  modelChip,
                  m.timestamp
                    ? el("span", { className: "hlv-transcript-time" },
                        new Date(m.timestamp * 1000).toLocaleTimeString())
                    : null,
                  m.truncated
                    ? el("span", {
                        className: "hlv-transcript-cut",
                        title: "сообщение длиннее лимита — показана только его часть",
                      }, "обрезано")
                    : null,
                  // A one-line digest of what the step said, so the folded
                  // row still says something. The route already computes it
                  // (``preview``); CSS truncates it to one line.
                  m.preview
                    ? el("span", { className: "hlv-transcript-fold-preview" }, m.preview)
                    : null,
                  el("span", { className: "hlv-transcript-fold-hint" }, "развернуть")),
                bodyNode);
          transcriptRows.push(el(
            "div",
            {
              key: String(m.id), className: "hlv-transcript-msg hlv-role-" + role,
              // Which stretch of the card's history this row belongs to, and
              // whose work it is. Machine-readable on purpose: the browser
              // stand checks the pane against the route message by message.
              "data-segment": String(typeof m.segment === "number" ? m.segment : 0),
              "data-local-id": String(m.local_id != null ? m.local_id : m.id),
              "data-profile": m.profile || "",
              // The model of the call, machine-readable for the browser stand.
              "data-model": m.model || "",
            },
            isAgentStep
              ? el("div", { className: "hlv-transcript-head" },
                  el("span", { className: "hlv-transcript-role" }, head),
                  profileChip,
                  modelChip,
                  m.timestamp
                    ? el("span", { className: "hlv-transcript-time" },
                        new Date(m.timestamp * 1000).toLocaleTimeString())
                    : null,
                  m.truncated
                    ? el("span", {
                        className: "hlv-transcript-cut",
                        title: "сообщение длиннее лимита — показана только его часть",
                      }, "обрезано")
                    : null)
              : null,
            inner
          ));
      });
      if (liveBlock) transcriptRows.push(liveBlock);
      transcriptBody = el("div", { className: "hlv-transcript-list" }, transcriptRows);
    }

    // Whose work this transcript is. A card claimed once belongs to one
    // profile and one session; a card that went through review was worked by
    // several (executor → reviewer → …), and the header has to say that
    // instead of naming only the last session as if it were the whole story.
    var transcriptMeta = null;
    if (transcript.loaded && transcriptIsForSelected && transcriptSource === "owner_session") {
      var segmentList = transcript.segments || [];
      var profileList = transcript.profiles || [];
      var metaBits = [];
      if (segmentList.length > 1) {
        metaBits.push("сессий: " + segmentList.length);
        if (profileList.length) metaBits.push("профили: " + profileList.join(", "));
      } else {
        var onlySegment = segmentList[0] || {};
        if (onlySegment.profile) metaBits.push("профиль: " + onlySegment.profile);
        metaBits.push("сессия: " + (transcript.session_id || "?"));
      }
      transcriptMeta = el("div", { className: "hlv-transcript-meta" },
        el("span", null, metaBits.join(" · ")),
        transcript.store && segmentList.length <= 1
          ? el("span", { className: "hlv-transcript-store" }, transcript.store)
          : null,
        segmentList.length > 1
          ? el("span", {
              className: "hlv-transcript-seg-list",
              title: segmentList.map(function (s) {
                return "сессия " + (s.index + 1) + ": " + (s.profile || "?") +
                  " · " + (s.session_id || "?") + (s.error ? " · " + s.error : "");
              }).join("\n"),
            }, " · " + segmentList.map(function (s) {
              return (s.profile || "?") + " (" + (s.count == null ? "?" : s.count) + ")";
            }).join(" → "))
          : null);
    }

    // The pane renders at most TRANSCRIPT_MAX_RENDERED messages (the cursor
    // still walks over EVERY id, so nothing is skipped). When the card has
    // more, the pane SAYS so — a silently cut list is what made the tab's
    // counter read as "the card has only 500 messages".
    //
    // While the pane is still walking forward through a long history it does
    // not hold the LAST messages yet, so it does not pretend to: it says how
    // many it has read. Only once the walk is done is the window the tail.
    var transcriptCapNote = null;
    if (transcript.loaded && transcriptIsForSelected &&
        transcriptSource === "owner_session" && transcriptMessages.length &&
        typeof transcript.total === "number" &&
        transcript.total > transcriptMessages.length) {
      transcriptCapNote = el("div", { className: "hlv-transcript-cap" },
        transcript.has_more
          ? "прочитано " + transcriptMessages.length + " из " +
            transcript.total + " сообщений — история дочитывается"
          : "показаны последние " + transcriptMessages.length + " из " +
            transcript.total + " сообщений");
    }

    // --- The live strip ---------------------------------------------------
    //
    // What the agent is doing RIGHT NOW, and the run's trail of model calls
    // and tools. The transcript itself only grows when a model call ENDS, so
    // without this the pane looks dead during a long call even though the
    // agent is working hard.
    //
    // The activity description comes from the runtime ("receiving stream
    // response", "terminal command running (40s elapsed)", …). It is shown
    // as it is — the plugin does not translate the runtime's own words, and
    // an untranslated string is still readable where a wrong translation
    // would not be.
    var liveActivity = transcriptLive.last_activity_description || "";
    var liveAge = transcriptLive.activity_age;
    var transcriptLiveStrip = null;
    if (transcript.loaded && transcriptIsForSelected && transcriptSource === "owner_session") {
      var liveBits = [];
      if (liveActivity) liveBits.push(liveActivity);
      if (transcriptLive.model) liveBits.push(transcriptLive.model);
      if (transcriptLive.api_call_count != null) {
        liveBits.push("вызовов: " + transcriptLive.api_call_count);
      }
      if (transcriptLive.tool_call_count != null) {
        liveBits.push("инструментов: " + transcriptLive.tool_call_count);
      }
      if (liveAge != null) {
        liveBits.push("активность " + Math.round(liveAge) + " с назад");
      }
      if (transcriptLive.ended_at) {
        liveBits.push("сессия завершена");
      }
      var liveHeadText = liveBits.length ? liveBits.join(" · ") : "сессия без активности";
      // Свёрнутая полоса оставляет ОДНУ строку: что агент делает и жив ли
      // поток. Остальное (модель, счётчики, возраст активности, след запуска)
      // — в подсказке и в развёрнутом виде: полоса занимает верх панели, а
      // читают ради транскрипта.
      var liveShortBits = [];
      if (liveActivity) liveShortBits.push(liveActivity);
      if (liveForSelected && liveStream.streaming) liveShortBits.push("поток модели");
      var liveHeadShort = liveShortBits.join(" · ") || "полоса свёрнута";
      transcriptLiveStrip = el(
        "div",
        { className: "hlv-transcript-live" + (transcriptLive.running ? " hlv-live-on" : "") +
            (liveCollapsed ? " hlv-live-collapsed" : "") },
        el("div", { className: "hlv-transcript-live-head" },
          el("span", { className: "hlv-live-dot" }),
          el("span", {
            className: "hlv-live-head-text",
            title: liveCollapsed ? liveHeadText : "",
          }, liveCollapsed ? liveHeadShort : liveHeadText),
          el("button", {
            type: "button",
            className: "hlv-live-toggle",
            title: liveCollapsed ? "развернуть верхнюю полосу" : "свернуть верхнюю полосу",
            "data-collapsed": liveCollapsed ? "1" : "0",
            onClick: toggleLiveCollapsed,
          }, liveCollapsed ? "развернуть" : "свернуть")),
        !liveCollapsed && transcriptEvents.length
          ? el("div", {
              className: "hlv-transcript-events",
              ref: transcriptEventsRef,
              onScroll: onTranscriptEventsScroll,
            },
              transcriptEvents.map(function (ev, i) {
                return el(
                  "div",
                  {
                    key: String(i),
                    className: "hlv-transcript-event hlv-ev-" + (ev.kind || "info"),
                  },
                  el("span", { className: "hlv-transcript-event-time" }, ev.time || ""),
                  el("span", { className: "hlv-transcript-event-text" }, ev.short || ev.text || "")
                );
              }))
          : null
      );
    }

    // Живого потока нет — и панель говорит, почему. Ответ /live приходит с
    // available:false и точной причиной (нет файла, выключены рассуждения,
    // плагин не установлен), но раньше эта причина оставалась в стейте: блок
    // не рисовался, и читатель видел пустое место там, где ждал рассуждения.
    // Показываем её только на РАБОТАЮЩЕЙ карточке: у завершённой «агент сейчас
    // не вызывает модель» — не диагноз, а шум.
    var liveAbsentNotice = liveForSelected && !liveStream.available &&
      liveStream.reason && transcriptLive.running
      ? el("div", { className: "hlv-live-hint hlv-live-absent" }, liveStream.reason)
      : null;

    var transcriptPane = el(
      "div",
      {
        className: "hlv-log hlv-transcript",
        ref: transcriptScrollRef,
        onScroll: onTranscriptScroll,
      },
      transcriptLiveStrip,
      transcriptMeta,
      transcriptCapNote,
      liveAbsentNotice,
      transcriptBody,
      selected && transcript.loaded && transcriptMessages.length &&
        !transcriptAtBottom && el("button", {
          type: "button",
          className: "hlv-jump",
          onClick: jumpTranscriptToBottom,
        }, "вниз ↓")
    );

    // --- Comments pane ------------------------------------------------------
    var commentsPane;
    if (!selected) {
      commentsPane = el("div", { className: "hlv-empty" }, "выберите задачу слева");
    } else {
      // The body sits in its own node so long bodies wrap and stay scrollable.
      commentsPane = el(
        "div",
        { className: "hlv-log hlv-comments", ref: commentsScrollRef },
        comments.length === 0
          ? el("div", { className: "hlv-empty" }, "комментариев пока нет")
          : el("div", { className: "hlv-comment-list" },
              comments.map(function (c) {
                // `delivery` says whether the WORKER has seen this comment
                // (computed by the backend from the card's own transcript:
                // the spawn prompt or the mid-run steer note). It decides what
                // the delete button MEANS: a pending comment is cancelled
                // before delivery, a delivered one is only removed from the
                // history — the agent already has the text.
                var state = c.delivery || "unknown";
                // A worker's own comment is not a message FOR the worker: it is
                // never "delivered" and never "not delivered", so it carries no
                // delivery chip at all. Showing «не доставлен» on it was the
                // wrong question — nobody was supposed to deliver it.
                var chip = state === "own" ? null : (COMMENT_DELIVERY[state] || COMMENT_DELIVERY.unknown);
                var chipTitle = chip ? chip.title : "";
                if (state === "delivered") {
                  // WHERE it was found decides the wording: the spawn prompt, a
                  // mid-run steer note, or the card's log (the old
                  // child-process scheme, where the log WAS the transcript).
                  if (c.delivered_channel === "spawn") {
                    chipTitle = "было в стартовом задании воркера — он прочитал это до начала работы";
                  } else if (c.delivered_channel === "mid_run") {
                    chipTitle = "воркер получил это заметкой в ходе работы";
                  } else if (c.delivered_channel === "worker_log") {
                    chipTitle = "текст есть в логе воркера (схема без owner-сессии)";
                  }
                  if (c.delivered_at) {
                    chipTitle += " (" + timeAgo(c.delivered_at) + " назад)";
                  }
                }
                return el(
                  "div",
                  { key: c.id, className: "hlv-comment" },
                  el("div", { className: "hlv-comment-head" },
                    el("span", { className: "hlv-comment-author" }, "@" + (c.author || "?")),
                    el("span", { className: "hlv-comment-time" }, timeAgo(c.created_at)),
                    chip ? el("span", {
                      className: "hlv-comment-delivery " + state,
                      title: chipTitle,
                    }, chip.text) : null,
                    // The ✕ exists for ONE case: an operator message the worker
                    // has not received yet, where deleting really cancels the
                    // delivery. A delivered comment is already in the agent's
                    // context (deleting only rewrites history), and a worker's
                    // own comment is not ours to cancel — neither gets a ✕.
                    state === "pending" ? el("button", {
                      type: "button",
                      className: "hlv-comment-del",
                      title: "удалить комментарий — воркер его ещё не получил",
                      onClick: function () { deleteComment(c); },
                    }, "✕") : null),
                  el("div", { className: "hlv-comment-body" }, c.body)
                );
              }))
      );
    }

    // The composer (textarea + send) under the comments pane.
    var composer = el(
      "div",
      { className: "hlv-composer" },
      el("textarea", {
        className: "hlv-composer-input",
        placeholder: "написать комментарий… (Ctrl+Enter — отправить)",
        rows: 2,
        value: draft,
        onChange: function (e) { setDraft(e.target.value); },
        onKeyDown: onDraftKeyDown,
      }),
      el("div", { className: "hlv-composer-row" },
        commentNote.text ? el("span", {
          className: "hlv-composer-note " + commentNote.kind,
        }, commentNote.text) : null,
        el("button", {
          type: "button",
          className: "hlv-composer-send",
          disabled: commentBusy,
          onClick: submitComment,
        }, commentBusy ? "отправка…" : "отправить")
      )
    );

    var commentsView = el(
      "div",
      { className: "hlv-comments-wrap" },
      commentsPane,
      composer
    );

    // --- «запуски» pane: the card's attempts --------------------------------
    //
    // One row per `task_runs` attempt, newest first: the outcome, who ran it,
    // how long it took, the handoff summary and the error. All of it already
    // arrives with GET /tasks/{id} (`runs`), so the tab has no route of its
    // own — and a route of ours would need a dashboard restart to go live.
    //
    // The summary is the point of the tab: a worker hands off through it, and
    // in the built-in drawer it is the only place the text is readable.
    var runsPane;
    if (!selected) {
      runsPane = el("div", { className: "hlv-empty" }, "выберите задачу слева");
    } else if (!runs.length) {
      runsPane = el("div", { className: "hlv-run-list" },
        el("div", { className: "hlv-empty" },
          "запусков пока нет: карточку ещё не брал воркер"));
    } else {
      runsPane = el("div", { className: "hlv-run-list" },
        runs.map(function (r) {
          var active = !r.ended_at;
          var outcomeName = active ? "идёт" : (r.outcome || r.status || "завершён");
          var elapsed = r.started_at
            ? fmtDuration((r.ended_at || Math.floor(Date.now() / 1000)) - r.started_at)
            : "";
          // One line of plain facts, so the head stays scannable: when it
          // started and ended, the cap it ran under, the worker pid.
          var facts = [];
          if (r.started_at) facts.push("начат " + fmtDateTime(r.started_at));
          if (r.ended_at) facts.push("закончен " + fmtDateTime(r.ended_at));
          if (r.max_runtime_seconds) facts.push("лимит " + fmtDuration(r.max_runtime_seconds));
          if (r.worker_pid) facts.push("pid " + r.worker_pid);
          var metaJson = (r.metadata && Object.keys(r.metadata).length)
            ? JSON.stringify(r.metadata, null, 2)
            : "";
          return el(
            "div",
            {
              key: r.id,
              className: "hlv-run hlv-run-" + (active ? "active" : runOutcomeClass(outcomeName)),
              "data-run-id": String(r.id),
              "data-run-outcome": outcomeName,
            },
            el("div", { className: "hlv-run-head" },
              el("span", { className: "hlv-run-outcome" }, outcomeName),
              el("span", { className: "hlv-run-profile" },
                r.profile ? "@" + r.profile : "без профиля"),
              elapsed ? el("span", { className: "hlv-run-elapsed", title: "длительность запуска" }, elapsed) : null,
              r.started_at ? el("span", { className: "hlv-run-when", title: fmtDateTime(r.started_at) },
                timeAgo(r.started_at) + " назад") : null
            ),
            facts.length ? el("div", { className: "hlv-run-facts" }, facts.join(" · ")) : null,
            r.summary
              ? el("div", { className: "hlv-run-summary" }, r.summary)
              : null,
            r.error
              ? el("div", { className: "hlv-run-error" }, r.error)
              : null,
            metaJson
              ? el("details", {
                  className: "hlv-run-meta-block",
                  // Short metadata is readable as it is; a long one starts
                  // folded so one attempt cannot swallow the whole tab.
                  open: metaJson.length <= 300,
                },
                el("summary", { className: "hlv-run-meta-label" }, "metadata"),
                el("code", { className: "hlv-run-meta" }, metaJson))
              : null
          );
        })
      );
    }

    // --- «файлы» pane: attachments, upload / download / delete -------------
    //
    // Upload is multipart (the browser owns the boundary) and download is a
    // blob handed to the browser through an object URL — both need the host's
    // authedFetch, because a plain <a href> carries no auth in token mode.
    var filesPane;
    if (!selected) {
      filesPane = el("div", { className: "hlv-empty" }, "выберите задачу слева");
    } else {
      filesPane = el(
        "div",
        { className: "hlv-files-wrap" },
        el("div", { className: "hlv-files-bar" },
          el("input", {
            ref: attFileRef,
            type: "file",
            multiple: true,
            className: "hlv-files-input",
            onChange: function (e) {
              uploadAttachments(e.target.files);
              // Reset, so picking the same file again still fires onChange.
              try { e.target.value = ""; } catch (err) { /* ignore */ }
            },
          }),
          el("button", {
            type: "button",
            className: "hlv-btn hlv-btn-upload",
            disabled: attBusy,
            title: "загрузить файл на карточку",
            onClick: function () {
              if (attFileRef.current) attFileRef.current.click();
            },
          }, attBusy ? "загрузка…" : "загрузить файл"),
          el("span", { className: "hlv-field-hint" },
            "файл кладётся рядом с карточкой; воркер читает его как обычный файл")
        ),
        attNote.text
          ? el("div", { className: "hlv-files-note " + attNote.kind }, attNote.text)
          : null,
        attachments.length === 0
          ? el("div", { className: "hlv-empty" }, "файлов пока нет")
          : el("div", { className: "hlv-file-list" },
              attachments.map(function (a) {
                return el(
                  "div",
                  {
                    key: a.id,
                    className: "hlv-file",
                    "data-attachment-id": String(a.id),
                  },
                  el("button", {
                    type: "button",
                    className: "hlv-file-name",
                    title: "скачать «" + a.filename + "»",
                    onClick: function () { downloadAttachment(a); },
                  }, a.filename),
                  el("span", { className: "hlv-file-size", title: fmtBytes(a.size) },
                    fmtHuman(a.size)),
                  el("span", { className: "hlv-file-meta" },
                    (a.uploaded_by ? "@" + a.uploaded_by + " · " : "") +
                    fmtDateTime(a.created_at)),
                  el("button", {
                    type: "button",
                    className: "hlv-file-del",
                    title: "удалить файл с карточки",
                    onClick: function () { deleteAttachment(a); },
                  }, "✕")
                );
              }))
      );
    }

    // --- "Основное" pane ---------------------------------------------------
    // The whole card in one place: the title (editable), the meta line, the
    // body (editable), the priority and the state.
    //
    // The two pencils do the editing IN PLACE, next to the value they change:
    // "✎" opens the field, "✓" saves it, "✕" cancels. Nothing is hidden in a
    // separate mode, so the value is always on screen and always readable.
    var STATUS_BUTTONS = [
      { value: "triage", label: "→ triage", title: "вернуть в разбор" },
      { value: "todo", label: "→ todo", title: "в бэклог" },
      { value: "ready", label: "→ ready", title: "поставить в очередь на запуск" },
      { value: "scheduled", label: "→ scheduled", title: "отложить (ждёт времени)" },
      { value: "blocked", label: "→ blocked", title: "заблокировать (отпустит claim воркера)" },
      { value: "review", label: "→ review", title: "отправить на проверку" },
      { value: "done", label: "→ done", title: "завершить (отпустит claim воркера)" },
      { value: "archived", label: "→ archived", title: "в архив" },
    ];

    // The pencil that opens a field. While the field is open the pencil turns
    // into the save ("✓"); the cancel ("✕") sits next to it. The button keeps
    // its size so the row does not jump when it changes its glyph.
    function pencilBtn(edit, onOpen, onSave, onCancel, title, cls) {
      return el(
        "span",
        { className: "hlv-pencil-group" + (cls ? " " + cls : "") },
        el("button", {
          type: "button",
          className: "hlv-pencil" + (edit ? " hlv-pencil-on" : ""),
          disabled: cardBusy || (!edit && !desc),
          title: edit ? title + " (Enter — сохранить, Esc — отмена)" : title,
          onClick: edit ? onSave : onOpen,
        }, edit ? "✓" : "✎"),
        edit ? el("button", {
          type: "button",
          className: "hlv-pencil hlv-pencil-cancel",
          disabled: cardBusy,
          title: "отмена",
          onClick: onCancel,
        }, "✕") : null
      );
    }

    var mainView;
    if (!selected) {
      mainView = el("div", { className: "hlv-empty" }, "выберите задачу слева");
    } else if (!desc) {
      mainView = el("div", { className: "hlv-empty" }, "загрузка…");
    } else {
      var curStatus = desc.status;
      // The worker this card's «оборвать» button would kill, if any. A card in
      // blocked / review whose process outlived its transition still has one —
      // that is exactly the case the button exists for.
      var cardWorker = liveWorkerFor(selected, boardOf(selected));
      var cardKill = killButtonState(cardWorker);
      // The title row: the title itself, the pencil that edits it, and the
      // meta line (status, assignee, workspace, time limit).
      var titleRow = el(
        "div",
        { className: "hlv-main-title-row" },
        titleEdit
          ? el("input", {
              className: "hlv-input hlv-title-input",
              type: "text",
              value: titleDraft,
              autoFocus: true,
              "aria-label": "заголовок задачи",
              onChange: function (e) { setTitleDraft(e.target.value); },
              onKeyDown: onTitleKeyDown,
            })
          : el("span", { className: "hlv-desc-title" }, desc.title || desc.id),
        pencilBtn(
          titleEdit,
          startTitleEdit,
          saveTitle,
          cancelTitleEdit,
          "править заголовок задачи"
        )
      );
      // The model the card runs on, shown under the executor. While the
      // combobox is open it follows the DRAFT profile, so picking another
      // executor immediately shows what that profile would run — the saved
      // card is untouched until the pencil's check is pressed.
      var execModel = executorModel(assigneeEdit ? assigneeDraft : desc.assignee);
      mainView = el(
        "div",
        // `hlv-card`, not `hlv-main`: the layout wrapper owns `.hlv-main`, and
        // its `display: flex` (row) rule would lay this pane's children out
        // side by side instead of stacked.
        { className: "hlv-log hlv-card" },
        el("div", { className: "hlv-desc-head" },
          titleRow,
          el("span", { className: "hlv-desc-meta" },
            el("span", { className: statusClass(curStatus) },
              STATUS_LABEL[curStatus] || curStatus),
            desc.assignee ? el("span", null, "@" + desc.assignee) : null,
            el("span", null, "воркспейс: " + desc.workspace),
            desc.model
              ? el("span", { className: "hlv-desc-model",
                  title: "модель переопределена для этой задачи (model_override)" },
                  "модель: " +
                  (desc.model_provider ? desc.model_provider + " · " : "") + desc.model)
              : null
          )
        ),
        el("div", { className: "hlv-field-row" },
          el("span", { className: "hlv-field-label" }, "приоритет"),
          metaEdit
            ? el("input", {
                className: "hlv-input hlv-prio-input",
                type: "number",
                step: "1",
                value: metaDraft,
                autoFocus: true,
                "aria-label": "приоритет задачи",
                onChange: function (e) { setMetaDraft(e.target.value); },
                onKeyDown: onMetaKeyDown,
              })
            : el("span", { className: "hlv-prio-value" },
                String(desc.priority == null ? 0 : desc.priority)),
          pencilBtn(
            metaEdit,
            startMetaEdit,
            saveMeta,
            cancelMetaEdit,
            "править приоритет"
          ),
          el("span", { className: "hlv-field-hint" },
            "чем выше, тем раньше воркер возьмёт задачу; порядок ready — как в диспетчере")
        ),
        el("div", { className: "hlv-field-row" },
          el("span", { className: "hlv-field-label" }, "время выполнения"),
          runtimeEdit
            ? el("input", {
                className: "hlv-input hlv-runtime-input",
                type: "number",
                step: "1",
                min: "0",
                value: runtimeDraft,
                autoFocus: true,
                "aria-label": "время выполнения задачи, минут",
                onChange: function (e) { setRuntimeDraft(e.target.value); },
                onKeyDown: onRuntimeKeyDown,
              })
            : el("span", { className: "hlv-runtime-value" },
                runtimeLabel(desc.runtime || 0)),
          pencilBtn(
            runtimeEdit,
            startRuntimeEdit,
            saveRuntime,
            cancelRuntimeEdit,
            "править время выполнения (Ctrl+Enter — сохранить, Esc — отмена)"
          ),
          el("span", { className: "hlv-field-hint" },
            "через сколько минут воркер будет прерван; 0 — без ограничения. Понижение лимита у уже идущей задачи останавливает воркер")
        ),
        el("div", { className: "hlv-field-row" },
          el("span", { className: "hlv-field-label" }, "исполнитель"),
          assigneeEdit
            ? el("select", {
                className: "hlv-input hlv-assignee-select",
                value: assigneeDraft,
                autoFocus: true,
                "aria-label": "исполнитель задачи — профиль Hermes",
                onChange: function (e) { setAssigneeDraft(e.target.value); },
                onKeyDown: onAssigneeKeyDown,
              },
              el("option", { value: "" }, "— не назначен —"),
              // The current executor can be a profile that is no longer
              // installed. Keeping it as an option makes the closed control
              // show the real value instead of the first entry of the list.
              (desc.assignee && !profiles.some(function (p) { return p.name === desc.assignee; }))
                ? el("option", { key: desc.assignee, value: desc.assignee },
                    "@" + desc.assignee + " (не установлен)")
                : null,
              profiles.map(function (p) {
                return el(
                  "option",
                  { key: p.name, value: p.name, title: p.description || "" },
                  "@" + p.name + (p.description ? " — " + p.description : "")
                );
              })
            )
            : el("span", { className: "hlv-assignee-value" }, assigneeLabel(desc.assignee)),
          pencilBtn(
            assigneeEdit,
            startAssigneeEdit,
            saveAssignee,
            cancelAssigneeEdit,
            "править исполнителя"
          ),
          // Under the executor, on its own line: which model the card will
          // run on. The model belongs to the profile (or to the task's
          // override), and until now it was visible only in the create form —
          // the reader of a live card had to guess it.
          el("span", {
            className: "hlv-assignee-model" + (execModel.override ? " hlv-assignee-model-override" : ""),
            title: execModel.title,
          }, execModel.text),
          el("span", { className: "hlv-field-hint" },
            "профиль Hermes, который возьмёт задачу из очереди; без исполнителя карточка не уходит в работу")
        ),
        el("div", { className: "hlv-field-row" },
          el("span", { className: "hlv-field-label" }, "состояние"),
          el("div", { className: "hlv-status-btns" },
            STATUS_BUTTONS.map(function (b) {
              return el("button", {
                key: b.value,
                type: "button",
                className: "hlv-btn" + (curStatus === b.value ? " hlv-btn-current" : ""),
                title: b.title,
                disabled: cardBusy || curStatus === b.value,
                onClick: function () { setStatus(b.value); },
              }, b.label);
            })
          ),
          // «оборвать воркер» sits with the state buttons because it is the
          // other half of the same decision: the buttons release the claim,
          // this one also stops the process. Inactive — with the reason in its
          // title — when there is nothing to kill; `remote` never pretends.
          el("button", {
            type: "button",
            className: "hlv-btn hlv-btn-kill",
            title: cardKill.title,
            disabled: cardBusy || cardKill.disabled,
            "data-kill-worker-pid": cardWorker && cardWorker.pid ? String(cardWorker.pid) : "",
            "data-kill-worker-state": cardWorker ? String(cardWorker.state) : "",
            onClick: killWorkerOfCard,
          }, "оборвать воркер")
        ),
        descEdit
          ? el("textarea", {
              className: "hlv-desc-editor",
              value: descDraft,
              autoFocus: true,
              placeholder: "описание задачи…",
              onChange: function (e) { setDescDraft(e.target.value); },
              onKeyDown: onDescKeyDown,
            })
          : desc.body
            ? el("div", { className: "hlv-desc-body" }, desc.body)
            : el("div", { className: "hlv-empty" }, "описания пока нет")
      );
    }

    // One action row under the card. It carries the note of the last write
    // (success or refusal) and the two body buttons — the description editor
    // has its own buttons, but the title and the priority are edited in place.
    var mainActions = el(
      "div",
      { className: "hlv-desc-actions" },
      note.text ? el("span", { className: "hlv-desc-note " + note.kind }, note.text) : null,
      descEdit
        ? el("button", {
            type: "button",
            className: "hlv-btn",
            disabled: cardBusy,
            onClick: cancelDescEdit,
          }, "отмена")
        : el("button", {
            type: "button",
            className: "hlv-btn",
            disabled: !desc,
            onClick: startDescEdit,
            title: "править описание задачи (Ctrl+Enter — сохранить, Esc — отмена)",
          }, "редактировать"),
      descEdit ? el("button", {
        type: "button",
        className: "hlv-btn hlv-btn-primary",
        disabled: cardBusy,
        onClick: saveDesc,
      }, cardBusy ? "сохранение…" : "сохранить") : null
    );

    var mainPane = el(
      "div",
      { className: "hlv-desc-wrap" },
      mainView,
      mainActions
    );

    // Tab bar above the right pane.
    //
    // The "транскрипт" tab carries the live conversation of the card, read
    // from the owner profile's session store. The "лог" tab stays: a card
    // executed the OLD way (as a worker process) has its transcript in the
    // log file, and the two tabs cover both schemes without either hiding
    // the other.
    // The count on the tab is the number of messages of the SELECTED card —
    // another card's count would be a lie about what is on screen.
    //
    // It is the CARD's total (the route's `total`, summed over every session
    // that worked the card), NOT the length of the rendered slice: the pane
    // renders at most TRANSCRIPT_MAX_RENDERED messages, and using that length
    // made the counter freeze at 500 on a long card — which reads as "the
    // transcript only has 500 messages".
    var transcriptCount = (transcript.task_id === selected)
      ? (typeof transcript.total === "number" && transcript.total >= 0
          ? transcript.total
          : (transcript.messages || []).length)
      : 0;
    var rightPane = el(
      "div",
      { className: "hlv-right" },
      el("div", { className: "hlv-tabs" },
        // Six tabs do not fit a phone (nor a 360px carousel frame), so the
        // buttons live in their own sideways-scrolling box. The right-hand
        // block sits OUTSIDE it: log size and «развернуть» must stay reachable
        // when the tab strip is scrolled.
        el("div", { className: "hlv-tabs-list" },
          // "основное" first: it is the default pane, and the tab order should
          // read the way the card does — the card itself, then its evidence.
          el("button", {
            type: "button",
            className: "hlv-tab" + (pane === "main" ? " active" : ""),
            onClick: function () { setPane("main"); },
            title: "карточка задачи: заголовок, описание, приоритет и состояние",
          }, "основное"),
          el("button", {
            type: "button",
            className: "hlv-tab" + (pane === "log" ? " active" : ""),
            onClick: function () { setPane("log"); },
          }, "лог"),
          el("button", {
            type: "button",
            className: "hlv-tab" + (pane === "transcript" ? " active" : ""),
            onClick: function () { setPane("transcript"); },
            title: "живой транскрипт карточки: что говорит агент и что отвечают инструменты",
          }, "транскрипт" + (transcriptCount ? " · " + transcriptCount : "")),
          el("button", {
            type: "button",
            className: "hlv-tab" + (pane === "comments" ? " active" : ""),
            onClick: function () { setPane("comments"); },
          }, "комментарии" + (comments.length ? " · " + comments.length : "")),
          el("button", {
            type: "button",
            className: "hlv-tab" + (pane === "runs" ? " active" : ""),
            onClick: function () { setPane("runs"); },
            title: "история запусков карточки: кто, чем закончилось, сколько шло, что передал воркер",
          }, "запуски" + (runs.length ? " · " + runs.length : "")),
          el("button", {
            type: "button",
            className: "hlv-tab" + (pane === "files" ? " active" : ""),
            onClick: function () { setPane("files"); },
            title: "файлы карточки: загрузить, скачать, удалить",
          }, "файлы" + (attachments.length ? " · " + attachments.length : ""))
        ),
        el("div", { className: "hlv-tabs-right" },
          sizeInfo,
          expandBtn
        )
      ),
      pane === "log" ? logPane
        : pane === "transcript" ? transcriptPane
        : pane === "main" ? mainPane
        : pane === "runs" ? runsPane
        : pane === "files" ? filesPane
        : commentsView
    );

    // The project picker, next to the board picker. Every project is offered —
    // the chosen board's first, then other boards', then unbound — because
    // `board_slug` says where a project is used, not where it may be used. Each
    // option is labelled with its board so the choice stays meaningful.
    //
    // It stays disabled until a board is picked: with no board chosen there is
    // nothing to order by and nothing to anchor the workspace against.
    //
    // `scratch` disables it too, and says why: a scratch card is an explicit
    // opt-out from the project (#106342), so offering one there would promise
    // a link the payload deliberately omits.
    var ordered = orderedProjects(draftBoard);
    var scratchProjectless = draftWsKind === "scratch";
    // Resolved once here: the path field, its hint and its title all need the
    // same project, and re-looking it up three times invites them to disagree.
    var selectedProject = findProject(draftProject);
    // The worktree preview. Shown read-only in the path field so it reads as a
    // filled value instead of "unset"; the placeholder stands in for the task
    // id because it is only known after the card exists.
    var previewWorktreePath = (draftWsKind === "worktree" && selectedProject && selectedProject.primary_path)
      ? selectedProject.primary_path + "/.worktrees/<id-задачи>"
      : "";
    // "привязан к этой доске" — the group a project belongs to, for the hint.
    var mineCount = ordered.filter(function (p) { return p.board_slug === draftBoard; }).length;
    var foreignCount = ordered.filter(function (p) {
      return p.board_slug && p.board_slug !== draftBoard;
    }).length;
    var projectOptions = el(
      "select",
      {
        className: "hlv-select hlv-input",
        value: draftProject,
        disabled: !draftBoard || scratchProjectless,
        title: !draftBoard
          ? "сначала выберите доску"
          : scratchProjectless
            ? "scratch — проект не привязывается, воркспейс одноразовый"
            : "проект, к которому привязывается задача; пусто = без проекта",
        onChange: function (e) {
          var next = e.target.value;
          setDraftProject(next);
          // Re-derive the path from the new anchor right away, so the field
          // never shows one project's directory while another is selected.
          // The kind can change too: a project WITH a repo defaults to a
          // worktree even where the board itself would have said `dir`.
          // `kindForProject` resolves against the CURRENT kind, which is what
          // the field is about to be anchored for.
          var kind = kindForProject(next, draftWsKind);
          if (kind !== draftWsKind) setDraftWsKind(kind);
          applyProjectAnchor(next, kind);
        },
        onKeyDown: onCreateKeyDown,
      },
      el(
        "option",
        { value: "" },
        ordered.length ? "— без проекта —" : "— проектов нет —"
      ),
      ordered.map(function (p) {
        return el(
          "option",
          { key: p.id, value: p.id, title: p.primary_path || "" },
          (p.name === p.slug ? p.slug : p.slug + " — " + p.name) +
            " · " + (p.board_slug || "без доски")
        );
      })
    );

    // The board picker defaults to the board selected in the header list and
    // opens empty when no board is selected there; either way it can be
    // changed here. The empty option stays available: choosing it flags the
    // field required and submit refuses until a board is picked.
        var boardOptions = el(
          "select",
          {
            className:
              "hlv-select hlv-input" + (draftBoard ? "" : " hlv-required"),
            value: draftBoard,
            title: draftBoard
              ? "доска, на которой появится задача"
              : "обязательно выберите доску: задача не создастся на «default» молча",
            onChange: function (e) {
              var next = e.target.value;
              setDraftBoard(next);
              // Re-propose the workspace from the newly chosen board: a board
              // with a project directory gets a git worktree (or dir), one
              // without falls back to scratch.
              var boardKind = applyBoardWorkspace(next);
              // The project is KEPT across a board switch — it names a repo, not
              // a board, and a card may carry a project of another board. Only a
              // project that disappeared from the list is dropped.
              //
              // Order matters: applyBoardWorkspace just overwrote the path with
              // the board's own, so the surviving project has to re-anchor it
              // afterwards — otherwise the field would show the board directory
              // while the payload claims the project. `boardKind` (not the stale
              // `draftWsKind`) drives that re-anchor: the new kind has not
              // reached state yet at this point.
              if (findProject(draftProject)) {
                var kind = kindForProject(draftProject, boardKind);
                if (kind !== boardKind) setDraftWsKind(kind);
                applyProjectAnchor(draftProject, kind);
              } else if (draftProject) {
                setDraftProject("");
              }
            },
            onKeyDown: onCreateKeyDown,
          },
          el(
            "option",
            { value: "" },
            draftBoard
              ? "— выберите доску —"
              : boardHint() ? "— выберите доску (сейчас: " + boardHint() + ") —" : "— выберите доску —"
          ),
          boards.map(function (b) {
            return el(
              "option",
              { key: b.slug, value: b.slug },
              boardTitle(b)
            );
          })
        );

    // --- Board settings view and archive confirmation ----------------------
    // The selected board's own metadata (from the bundled `/boards`) is shown
    // read-only in a pane of its own; the tasks/settings switch above decides
    // which pane replaces the usual task list + card view. Archiving is a
    // two-step action: the settings button only opens the confirmation modal,
    // and the DELETE route is called from the modal's confirm button.
    var selectedBoard = null;
    if (board) {
      for (var sbi = 0; sbi < boards.length; sbi++) {
        if (boards[sbi].slug === board) { selectedBoard = boards[sbi]; break; }
      }
    }

    function boardSettingRow(key, label, value, opts) {
      opts = opts || {};
      var text = value == null ? "" : String(value);
      return el(
        "div",
        { className: "hlv-board-setting", "data-board-setting": key },
        el("span", { className: "hlv-board-setting-label" }, label),
        el(
          "span",
          {
            className: "hlv-board-setting-value" +
              (opts.mono ? " hlv-board-setting-mono" : ""),
          },
          text.length ? text : "—"
        )
      );
    }

    // One EDITABLE settings row: label on the left, control (input / textarea
    // / select) + hint on the right. Read-only attributes keep using
    // boardSettingRow — a read-only value never gets an input, so it can never
    // be put into the PATCH payload either.
    function boardSettingField(key, label, control, hint) {
      return el(
        "div",
        {
          className: "hlv-board-setting hlv-board-setting-field",
          "data-board-setting": key,
        },
        el("span", { className: "hlv-board-setting-label" }, label),
        el(
          "span",
          { className: "hlv-board-setting-control" },
          control,
          hint
            ? el("span", { className: "hlv-board-setting-hint" }, hint)
            : null
        )
      );
    }

    // Re-read the annotated board list after a save and refresh the draft from
    // the returned board: the server strips the name, resolves a workdir path
    // and mirrors a project's primary path, so its answer is the truth.
    function resyncBoardDraft(slug) {
      loadBoards().then(function (r) {
        if (!r || !r.boards) return;
        for (var i = 0; i < r.boards.length; i++) {
          if (r.boards[i].slug === slug) {
            setBoardDraft(boardDraftFrom(mapBoard(r.boards[i])));
            return;
          }
        }
      }).catch(function () {});
    }

    // Save the edited board settings: PATCH the strict own route with ONLY the
    // fields that changed (omitted = unchanged, "" = clear). No optimistic
    // update — on an error the draft stays as typed and the message is shown
    // inline; on success the draft is rebuilt from the returned board.
    function saveBoardSettings() {
      if (!selectedBoard || boardSaveBusy) return;
      var base = boardDraftFrom(selectedBoard);
      var draft = (boardDraft && boardDraft.slug === selectedBoard.slug)
        ? boardDraft
        : base;
      var patch = {};
      var name = String(draft.name == null ? "" : draft.name).trim();
      if (!name) {
        setBoardSaveError("Название доски не может быть пустым.");
        return;
      }
      if (name !== String(base.name || "").trim()) patch.name = name;
      if (String(draft.description || "") !== String(base.description || "")) {
        patch.description = String(draft.description || "");
      }
      if (String(draft.icon || "") !== String(base.icon || "")) {
        patch.icon = String(draft.icon || "");
      }
      if (String(draft.color || "") !== String(base.color || "")) {
        patch.color = String(draft.color || "");
      }
      var wd = String(draft.default_workdir || "").trim();
      // Same rule the backend enforces (absolute, `~` expanded by the server),
      // checked here first so an obviously bad path does not cost a round trip.
      if (wd && wd.charAt(0) !== "/" && wd.charAt(0) !== "~") {
        setBoardSaveError(
          "Рабочая папка должна быть абсолютным путём — например, /home/user/project."
        );
        return;
      }
      if (wd !== String(base.default_workdir || "")) patch.default_workdir = wd;
      var pid = String(draft.project_id || "");
      if (pid !== String(base.project_id || "")) patch.project_id = pid;
      if (!Object.keys(patch).length) {
        setBoardNote({ kind: "ok", text: "изменений нет — сохранять нечего" });
        return;
      }
      var slug = selectedBoard.slug;
      setBoardSaveBusy(true);
      setBoardSaveError("");
      setBoardNote({ kind: "", text: "" });
      api("/boards/" + encodeURIComponent(slug), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      }).then(function (r) {
        setBoardSaveBusy(false);
        if (!r || r.__error || r.error || r.detail) {
          var text = apiErrorText(r, "не удалось сохранить настройки доски");
          // 404 от живого маршрута = старая копия роутера в процессе: как и у
          // kill-worker, новый маршрут доезжает только после рестарта.
          if (/^(Not Found|Method Not Allowed)$/i.test(text)) {
            text = "маршрут сохранения настроек ещё не загружен — перезапустите dashboard";
          }
          setBoardSaveError(text);
          return;
        }
        var saved = r.board || null;
        if (saved) setBoardDraft(boardDraftFrom(saved));
        setBoardNote({ kind: "ok", text: "настройки доски сохранены" });
        resyncBoardDraft(slug);
        setTimeout(function () {
          setBoardNote(function (n) {
            return n.kind === "ok" && n.text === "настройки доски сохранены"
              ? { kind: "", text: "" }
              : n;
          });
        }, 4000);
      });
    }

    var boardSettingsView = null;
    if (boardView === "settings" && selectedBoard) {
      var sbCounts = selectedBoard.counts || {};
      var sbOrder = [
        "running", "scheduled", "ready", "blocked", "review",
        "triage", "todo", "done", "archived",
      ];
      var sbBits = [];
      sbOrder.forEach(function (st) {
        if (sbCounts[st]) sbBits.push(st + ": " + sbCounts[st]);
      });
      Object.keys(sbCounts).forEach(function (st) {
        if (sbOrder.indexOf(st) === -1 && sbCounts[st]) {
          sbBits.push(st + ": " + sbCounts[st]);
        }
      });
      var sbCanArchive = selectedBoard.slug !== "default" && !selectedBoard.archived;
      var sbArchiveHint = selectedBoard.slug === "default"
        ? "Доску default архивировать нельзя — это встроенная доска ядра."
        : selectedBoard.archived
          ? "Доска уже в архиве."
          : "Перед архивацией появится подтверждение. Задачи и файлы доски сохранятся.";

      // Current draft of the EDITABLE fields; falls back to the board's own
      // values when there are no unsaved edits (or the selection changed).
      var sbDraft = (boardDraft && boardDraft.slug === selectedBoard.slug)
        ? boardDraft
        : boardDraftFrom(selectedBoard);
      var sbSync = function (key, value) {
        var next = Object.assign({}, sbDraft);
        next[key] = value;
        setBoardDraft(next);
        if (boardSaveError) setBoardSaveError("");
      };
      var sbKeyDown = function (e) {
        // Enter in a single-line input saves; Shift+Enter / textarea keep the
        // newline. Escape leaves the draft alone.
        if (e.key === "Enter" && e.target && e.target.tagName === "INPUT") {
          e.preventDefault();
          saveBoardSettings();
        }
      };
      var sbNameInput = el("input", {
        type: "text",
        className: "hlv-input hlv-board-setting-input",
        "data-board-setting-input": "name",
        value: sbDraft.name,
        disabled: boardSaveBusy,
        placeholder: "название доски",
        title: "Название доски (пустым быть не может)",
        onChange: function (e) { sbSync("name", e.target.value); },
        onKeyDown: sbKeyDown,
      });
      var sbDescInput = el("textarea", {
        className: "hlv-input hlv-textarea hlv-board-setting-input",
        "data-board-setting-input": "description",
        rows: 2,
        value: sbDraft.description,
        disabled: boardSaveBusy,
        placeholder: "описание доски (можно оставить пустым)",
        onChange: function (e) { sbSync("description", e.target.value); },
      });
      var sbIconInput = el("input", {
        type: "text",
        className: "hlv-input hlv-board-setting-input hlv-board-setting-input-narrow",
        "data-board-setting-input": "icon",
        value: sbDraft.icon,
        maxLength: 4,
        disabled: boardSaveBusy,
        placeholder: "эмодзи",
        title: "Короткая иконка-эмодзи, до 4 символов",
        onChange: function (e) { sbSync("icon", e.target.value); },
        onKeyDown: sbKeyDown,
      });
      var sbColorInput = el("input", {
        type: "text",
        className: "hlv-input hlv-board-setting-input hlv-board-setting-input-narrow",
        "data-board-setting-input": "color",
        value: sbDraft.color,
        disabled: boardSaveBusy,
        placeholder: "#RRGGBB",
        title: "Цвет доски (обычно hex, например #8b5cf6)",
        onChange: function (e) { sbSync("color", e.target.value); },
        onKeyDown: sbKeyDown,
      });
      var sbWorkdirInput = el("input", {
        type: "text",
        className: "hlv-input hlv-board-setting-input hlv-board-setting-input-mono",
        "data-board-setting-input": "default_workdir",
        value: sbDraft.default_workdir,
        disabled: boardSaveBusy,
        placeholder: "/абсолютный/путь",
        title: "Абсолютный путь к существующей папке; пустое поле снимает значение",
        onChange: function (e) { sbSync("default_workdir", e.target.value); },
        onKeyDown: sbKeyDown,
      });
      var sbProjectOptions = [
        el("option", { key: "__none", value: "" }, "— без проекта —"),
      ];
      var sbProjectSeen = !sbDraft.project_id;
      (projects || []).forEach(function (p) {
        if (p.id === sbDraft.project_id) sbProjectSeen = true;
        sbProjectOptions.push(el(
          "option",
          { key: p.id, value: p.id, title: p.primary_path || "" },
          p.name || p.slug || p.id
        ));
      });
      // The bound project may be missing from the live list (archived project,
      // another profile's store): keep it visible instead of silently showing
      // a different project as selected.
      if (!sbProjectSeen) {
        sbProjectOptions.push(el(
          "option",
          { key: sbDraft.project_id, value: sbDraft.project_id },
          selectedBoard.project_name || sbDraft.project_id
        ));
      }
      var sbProjectSelect = el("select", {
        className: "hlv-select hlv-input hlv-board-setting-input",
        "data-board-setting-input": "project_id",
        value: sbDraft.project_id,
        disabled: boardSaveBusy,
        title: "Привязка доски к проекту Hermes; пусто — без привязки",
        onChange: function (e) { sbSync("project_id", e.target.value); },
      }, sbProjectOptions);

      boardSettingsView = el(
        "div",
        {
          className: "hlv-board-settings",
          "data-board-settings": selectedBoard.slug,
        },
        el(
          "div",
          { className: "hlv-board-settings-head" },
          el(
            "div",
            { className: "hlv-board-settings-title" },
            (selectedBoard.icon ? selectedBoard.icon + " " : "") + boardTitle(selectedBoard)
          ),
          el(
            "button",
            {
              type: "button",
              className: "hlv-btn",
              "data-board-settings-back": "1",
              title: "вернуться к списку задач и карточке",
              onClick: function () { setBoardView("tasks"); },
            },
            "← к задачам"
          )
        ),
        el(
          "div",
          { className: "hlv-board-settings-grid" },
          boardSettingField("name", "Название", sbNameInput),
          boardSettingRow("slug", "Слаг", selectedBoard.slug, { mono: true }),
          boardSettingField("description", "Описание", sbDescInput),
          boardSettingField("project", "Проект", sbProjectSelect,
            "Проект этого профиля. Смена привязки без правки рабочей папки подставит его основной путь."),
          boardSettingField("workdir", "Рабочая папка", sbWorkdirInput,
            "Абсолютный путь к существующей папке. Пустое поле снимает значение."),
          boardSettingRow("workspace_kind", "Воркспейс по умолчанию", selectedBoard.default_workspace_kind),
          boardSettingField("icon", "Иконка", sbIconInput, "Эмодзи до 4 символов."),
          boardSettingField("color", "Цвет", sbColorInput, "Обычно hex вида #8b5cf6."),
          boardSettingRow("created", "Создана", fmtDateTimeFull(selectedBoard.created_at)),
          boardSettingRow("current", "Текущая доска ядра", selectedBoard.is_current ? "да" : "нет"),
          boardSettingRow("total", "Задач (без архива)", String(selectedBoard.total)),
          boardSettingRow("counts", "Задачи по статусам",
            sbBits.length ? sbBits.join(" · ") : "нет задач"),
          boardSettingRow("db_path", "База данных", selectedBoard.db_path, { mono: true }),
          boardSettingRow("archived", "В архиве", selectedBoard.archived ? "да" : "нет")
        ),
        boardSaveError
          ? el(
              "div",
              {
                className: "hlv-board-save-error",
                role: "alert",
                "data-board-save-error": "1",
              },
              boardSaveError
            )
          : null,
        el(
          "div",
          { className: "hlv-board-settings-actions" },
          el(
            "button",
            {
              type: "button",
              className: "hlv-btn hlv-btn-primary hlv-board-save",
              disabled: boardSaveBusy,
              "data-board-save": "1",
              title: "сохранить изменённые поля доски",
              onClick: function () { saveBoardSettings(); },
            },
            boardSaveBusy ? "сохранение…" : "Сохранить"
          ),
          el(
            "button",
            {
              type: "button",
              className: "hlv-btn hlv-board-save-reset",
              disabled: boardSaveBusy,
              "data-board-reset": "1",
              title: "вернуть значения доски без сохранения",
              onClick: function () {
                setBoardDraft(boardDraftFrom(selectedBoard));
                setBoardSaveError("");
              },
            },
            "Сбросить"
          ),
          el(
            "button",
            {
              type: "button",
              className: "hlv-btn hlv-btn-danger hlv-board-archive",
              disabled: !sbCanArchive || archiveBoardBusy,
              title: selectedBoard.slug === "default"
                ? "доску default архивировать нельзя"
                : selectedBoard.archived
                  ? "доска уже в архиве"
                  : "отправить доску в архив (с подтверждением)",
              "data-board-archive": selectedBoard.slug,
              onClick: function () {
                setArchiveBoardError("");
                setArchiveBoard(selectedBoard.slug);
              },
            },
            "Отправить в архив"
          ),
          el("span", { className: "hlv-modal-hint" }, sbArchiveHint)
        )
      );
    }

    var archiveTarget = null;
    if (archiveBoard) {
      for (var abi = 0; abi < boards.length; abi++) {
        if (boards[abi].slug === archiveBoard) { archiveTarget = boards[abi]; break; }
      }
      if (!archiveTarget && selectedBoard && selectedBoard.slug === archiveBoard) {
        archiveTarget = selectedBoard;
      }
    }

    function closeArchiveBoard() {
      if (archiveBoardBusy) return;
      setArchiveBoard(null);
      setArchiveBoardError("");
    }

    function confirmArchiveBoard() {
      if (!archiveTarget || archiveBoardBusy) return;
      var slug = archiveTarget.slug;
      var title = boardTitle(archiveTarget);
      setArchiveBoardBusy(true);
      setArchiveBoardError("");
      fetchJSON(KANBAN_API + "/boards/" + encodeURIComponent(slug), {
        method: "DELETE",
      }).then(function (r) {
        setArchiveBoardBusy(false);
        if (!r || r.__error || r.detail || (r.result && r.result.action !== "archived")) {
          setArchiveBoardError(
            (r && (r.detail || r.__error || r.error)) ||
            "не удалось архивировать доску"
          );
          return;
        }
        setArchiveBoard(null);
        // The board is gone from the list now: drop its cards immediately,
        // clear a selection/picks that pointed at it, restore the merged task
        // view and refresh the board tabs from the server without waiting for
        // the 15 s poll.
        var sel = selectedRef.current;
        if (sel) {
          for (var ti = 0; ti < tasksRef.current.length; ti++) {
            if (tasksRef.current[ti].id === sel &&
                boardSlug(tasksRef.current[ti]) === slug) {
              setSelected(null);
              break;
            }
          }
        }
        setTasks(function (prev) {
          return prev.filter(function (t) { return boardSlug(t) !== slug; });
        });
        setPicked(function (prev) {
          var next = {};
          for (var k in prev) {
            if (Object.prototype.hasOwnProperty.call(prev, k) &&
                k.indexOf(slug + "/") !== 0) {
              next[k] = prev[k];
            }
          }
          return next;
        });
        if (boardRef.current === slug) {
          setBoard(ALL_BOARDS);
          storeBoard(ALL_BOARDS);
        }
        setBoardView("tasks");
        setBoardNote({ kind: "ok", text: "доска «" + title + "» в архиве" });
        setTimeout(function () {
          setBoardNote(function (n) {
            return n.kind === "ok" ? { kind: "", text: "" } : n;
          });
        }, 4000);
        loadBoards().catch(function () {});
      }).catch(function (e) {
        setArchiveBoardBusy(false);
        setArchiveBoardError(String((e && e.message) || e));
      });
    }

    var archiveBoardDialog = (!archiveBoard || !archiveTarget) ? null : el(
      "div",
      {
        className: "hlv-modal-backdrop hlv-board-archive-backdrop",
        onClick: function (e) {
          if (e.target === e.currentTarget) closeArchiveBoard();
        },
      },
      el(
        "div",
        {
          className: "hlv-modal hlv-board-archive-modal",
          role: "dialog",
          "aria-modal": "true",
          "aria-label": "Подтверждение архивации доски",
          "data-archive-board": archiveTarget.slug,
        },
        el("div", { className: "hlv-modal-title" }, "Отправить доску в архив?"),
        el(
          "div",
          { className: "hlv-modal-hint" },
          "Доска «" + boardTitle(archiveTarget) + "» будет перемещена в архив. " +
            "Задачи и файлы сохранятся, но доска пропадёт из списка."
        ),
        archiveBoardError
          ? el(
              "div",
              {
                className: "hlv-modal-hint hlv-board-archive-error",
                "data-board-archive-error": "1",
              },
              archiveBoardError
            )
          : null,
        el(
          "div",
          { className: "hlv-modal-row" },
          el(
            "button",
            {
              type: "button",
              className: "hlv-btn",
              disabled: archiveBoardBusy,
              autoFocus: true,
              "data-board-archive-cancel": "1",
              onClick: closeArchiveBoard,
            },
            "Отмена"
          ),
          el(
            "button",
            {
              type: "button",
              className: "hlv-btn hlv-btn-danger",
              disabled: archiveBoardBusy,
              "data-board-archive-confirm": "1",
              onClick: confirmArchiveBoard,
            },
            archiveBoardBusy ? "архивирую…" : "В архив"
          )
        )
      )
    );

    // --- New-task dialog --------------------------------------------------
    var createDialog = !createOpen ? null : el(
      "div",
      {
        className: "hlv-modal-backdrop",
        onClick: function (e) {
          if (e.target === e.currentTarget) closeCreate();
        },
      },
      el("div", { className: "hlv-modal", role: "dialog", "aria-label": "Новая задача" },
        el("div", { className: "hlv-modal-title" }, "Новая задача"),
        el("label", { className: "hlv-field" },
          el("span", { className: "hlv-field-label" }, "Заголовок"),
          el("input", {
            className: "hlv-input",
            value: draftTitle,
            autoFocus: true,
            placeholder: "что нужно сделать…",
            onChange: function (e) { setDraftTitle(e.target.value); },
            onKeyDown: onCreateKeyDown,
          })
        ),
        el("label", { className: "hlv-field" },
          el("span", { className: "hlv-field-label" }, "Описание"),
          el("textarea", {
            className: "hlv-input hlv-textarea",
            rows: 5,
            value: draftBody,
            placeholder: "детали, критерии готовности, ссылки…",
            onChange: function (e) { setDraftBody(e.target.value); },
            onKeyDown: onCreateKeyDown,
          })
        ),
        el("label", { className: "hlv-field" },
          el("span", { className: "hlv-field-label" }, "Профиль"),
          el(
            "select",
            {
              // The red outline says "this one is still required" — the same
              // signal the dashboard's own invalid fields give. It disappears
              // the moment a profile is picked.
              className:
                "hlv-select hlv-input" + (draftAssignee ? "" : " hlv-required"),
              value: draftAssignee,
              title: draftAssignee
                ? "кто выполнит задачу"
                : "обязательно выберите профиль: без него задача останется в ready и её никто не выполнит",
              onChange: function (e) {
                var next = e.target.value;
                setDraftAssignee(next);
                // The model the card will run with belongs to the profile, so
                // a different profile means a different default pair. Doing it
                // here (not in an effect) keeps the pair and the profile from
                // ever being read one render apart.
                applyProfileModel(next);
              },
              onKeyDown: onCreateKeyDown,
            },
            el("option", { value: "" }, "— выберите профиль —"),
            profiles.map(function (p) {
              return el(
                "option",
                { key: p.name, value: p.name, title: p.description || "" },
                "@" + p.name + (p.description ? " — " + p.description : "")
              );
            })
          ),
          !draftAssignee
            ? el("span", { className: "hlv-modal-hint hlv-required-hint" },
                "профиль обязателен — задача без него не уйдёт в работу")
            : null
        ),
        // --- Model: provider first, then ITS models (ТЗ) ----------------
        // The pair opens on the selected profile's own model — that IS the
        // worker's default — so the field answers "what will run this card"
        // without a click. Changing it writes a per-task override; leaving it
        // alone writes nothing (the card follows the profile).
        el("div", { className: "hlv-field" },
          el("span", { className: "hlv-field-label" }, "Модель"),
          el("div", { className: "hlv-field-row" },
            el("label", { className: "hlv-field hlv-field-model-provider" },
              el("span", { className: "hlv-field-label" }, "провайдер"),
              el(
                "select",
                {
                  className: "hlv-select hlv-input hlv-model-provider",
                  value: draftProvider,
                  // Locked until a profile is picked: the "как в профиле"
                  // answer has no meaning before there is a profile.
                  disabled: !draftAssignee,
                  title: draftAssignee
                    ? "сначала провайдер, затем его модель; «как в профиле» — override не пишется"
                    : "сначала выберите профиль — модель берётся из него",
                  onChange: function (e) {
                    var next = e.target.value;
                    setDraftProvider(next);
                    if (!next) {
                      // Back to the profile's model: nothing to pick, and the
                      // model select goes back to being locked.
                      setDraftModel("");
                      return;
                    }
                    var choices = providerRow(next).models || [];
                    var pair = profileModel(draftAssignee);
                    // Prefer the profile's own model when it belongs to this
                    // provider; otherwise its first model. A provider is
                    // never left chosen without a model — the core refuses
                    // that pair.
                    setDraftModel(
                      choices.indexOf(pair.model) !== -1 ? pair.model : (choices[0] || "")
                    );
                  },
                  onKeyDown: onCreateKeyDown,
                },
                el("option", { value: "" }, "— как в профиле —"),
                (function () {
                  var rows = (modelCatalog || []).slice();
                  var cur = (draftProvider || "").trim();
                  // A provider the profile names but the curated catalog does
                  // not list stays selectable, otherwise the closed control
                  // would show a different provider than the card would use.
                  if (cur && !rows.some(function (r) { return r.slug === cur; })) {
                    rows.unshift(providerRow(cur));
                  }
                  return rows.map(function (r) {
                    return el(
                      "option",
                      { key: r.slug, value: r.slug },
                      r.label && r.label !== r.slug ? r.slug + " — " + r.label : r.slug
                    );
                  });
                })()
              )
            ),
            el("label", { className: "hlv-field" },
              el("span", { className: "hlv-field-label" }, "модель"),
              el(
                "select",
                {
                  className: "hlv-select hlv-input hlv-model-name",
                  value: draftModel,
                  disabled: !draftAssignee || !draftProvider,
                  title: draftProvider
                    ? "модели провайдера " + draftProvider
                    : "сначала выберите провайдера — список моделей принадлежит ему",
                  onChange: function (e) { setDraftModel(e.target.value); },
                  onKeyDown: onCreateKeyDown,
                },
                !draftModel ? el("option", { value: "" }, "— как в профиле —") : null,
                modelChoices(draftProvider).map(function (m) {
                  return el("option", { key: m, value: m }, m);
                })
              )
            )
          ),
          (function () {
            var ov = modelOverride();
            var pair = profileModel(draftAssignee);
            if (!draftAssignee) {
              return el("span", { className: "hlv-modal-hint" },
                "модель берётся из профиля — сначала выберите профиль");
            }
            if (ov.model) {
              return el("span", { className: "hlv-modal-hint hlv-model-override" },
                "переопределение: " + (ov.provider ? ov.provider + " · " : "") + ov.model +
                " — задача запишет model_override" +
                (pair.model
                  ? " (у профиля " + (pair.provider ? pair.provider + " · " : "") + pair.model + ")"
                  : ""));
            }
            return el("span", { className: "hlv-modal-hint" },
              pair.model
                ? "по умолчанию — модель профиля @" + draftAssignee + ": " +
                  (pair.provider ? pair.provider + " · " : "") + pair.model +
                  "; переопределение не пишется"
                : "у профиля @" + draftAssignee + " модель не задана — воркер возьмёт модель по умолчанию Hermes");
          })()
        ),
        el("div", { className: "hlv-field-row" },
          el("label", { className: "hlv-field hlv-field-narrow" },
            el("span", { className: "hlv-field-label" }, "Приоритет"),
            el("input", {
              className: "hlv-input",
              type: "number",
              value: draftPriority,
              placeholder: "0",
              title: "выше — раньше dispatcher возьмёт задачу",
              onChange: function (e) { setDraftPriority(e.target.value); },
              onKeyDown: onCreateKeyDown,
            })
          ),
          el("label", { className: "hlv-field hlv-field-narrow" },
            el("span", { className: "hlv-field-label" }, "Время, мин"),
            el("input", {
              className: "hlv-input",
              type: "number",
              min: "0",
              value: draftRuntime,
              placeholder: "0",
              title: "лимит времени воркера в минутах; 0 = бесконечно",
              onChange: function (e) { setDraftRuntime(e.target.value); },
              onKeyDown: onCreateKeyDown,
            })
          ),
          el("label", { className: "hlv-field" },
            el("span", { className: "hlv-field-label" }, "Состояние"),
            el(
              "select",
              {
                className: "hlv-select hlv-input",
                value: draftStatus,
                title: "в каком состоянии создать задачу (по умолчанию ready)",
                onChange: function (e) { setDraftStatus(e.target.value); },
                onKeyDown: onCreateKeyDown,
              },
              el("option", { value: "ready" }, "ready — сразу в работу"),
              el("option", { value: "todo" }, "todo — в очередь"),
              el("option", { value: "scheduled" }, "scheduled — отложена, не запустится сама"),
              el("option", { value: "triage" }, "triage — на уточнение"),
              el("option", { value: "blocked" }, "blocked — ждёт человека")
            )
          )
        ),
        el("label", { className: "hlv-field" },
          el("span", { className: "hlv-field-label" }, "Доска"),
          boardOptions,
          el("span", { className: "hlv-modal-hint" },
            draftBoard
              ? "доска выбрана — задача появится на ней; можно сменить в списке"
              : "доску нужно выбрать явно — задача не создастся на «" +
                (boardHint() || "default") + "» молча")
        ),
        el("label", { className: "hlv-field" },
          el("span", { className: "hlv-field-label" }, "Проект"),
          projectOptions,
          scratchProjectless
            ? el("span", { className: "hlv-modal-hint" },
                "воркспейс scratch — проект не привязывается, карточка одноразовая")
            : !draftBoard
              ? el("span", { className: "hlv-modal-hint" },
                  "доска не выбрана — список проектов появится после её выбора")
              : !ordered.length
                ? el("span", { className: "hlv-modal-hint" },
                    "проектов нет — задача будет без проекта")
                : el("span", { className: "hlv-modal-hint" },
                    "проект задаёт корень воркспейса; пусто = задача без проекта" +
                    (foreignCount
                      ? " · " + foreignCount + " из " + ordered.length +
                        " привязаны к другой доске, " + (mineCount || "ни один") +
                        " — к этой"
                      : mineCount
                        ? " · все " + mineCount + " привязаны к этой доске"
                        : " · ни один не привязан к этой доске"))
        ),
        el("div", { className: "hlv-field-row" },
          el("label", { className: "hlv-field" },
            el("span", { className: "hlv-field-label" }, "Воркспейс"),
            // The workspace is derived from the board, so it stays locked until
            // a board is picked (ТЗ): a value chosen before that would be
            // silently replaced by the board's defaults one click later.
            el(
              "select",
              {
                className: "hlv-select hlv-input",
                value: draftWsKind,
                disabled: !draftBoard,
                title: draftBoard
                  ? "временный каталог удаляется после завершения; dir/worktree — сохраняются"
                  : "сначала выберите доску — воркспейс берётся из неё",
                // Changing the kind re-anchors the path: the project means a
                // different directory per kind (dir → primary_path, worktree →
                // none, scratch → nothing), so a path left over from the old
                // kind would be the one thing the new kind must not send.
                onChange: function (e) {
                  var next = e.target.value;
                  setDraftWsKind(next);
                  applyProjectAnchor(draftProject, next);
                },
                onKeyDown: onCreateKeyDown,
              },
              el("option", { value: "scratch" }, "временный (scratch)"),
              el("option", { value: "dir" }, "каталог (dir)"),
              el("option", { value: "worktree" }, "git worktree")
            ),
            !draftBoard ? el("span", { className: "hlv-modal-hint" },
              "доска не выбрана — воркспейс станет доступен") : null
          ),
          draftWsKind !== "scratch" ? el("label", { className: "hlv-field" },
            el("span", { className: "hlv-field-label" },
              // "Предпросмотр" in the label for a worktree: the field is filled
              // but read-only, and nothing typed here reaches the card.
              draftWsKind === "worktree" && selectedProject
                ? "Путь (предпросмотр)"
                : "Путь"),
            el("input", {
              className: "hlv-input",
              // The worktree preview is derived, so it is shown INSTEAD of the
              // empty state and cannot be edited. An empty field read as
              // "unset", and the obvious fix — typing the board directory in —
              // is precisely what breaks the project anchor.
              value: previewWorktreePath || draftWsPath,
              // readOnly, not disabled: a disabled input is skipped by
              // assistive tech and cannot be focused to read the value, which
              // is the one thing this field is for.
              readOnly: !!previewWorktreePath,
              disabled: !draftBoard,
              title: previewWorktreePath
                ? "предпросмотр: create_task создаст этот каталог и ветку " +
                  (selectedProject ? selectedProject.slug + "/<id-задачи>" : "") +
                  ". Значение не уходит в задачу и не редактируется."
                : "",
              placeholder: draftWsKind === "dir"
                ? "/путь/к/каталогу"
                : "/путь/к/репозиторию",
              onChange: function (e) { setDraftWsPath(e.target.value); },
              onKeyDown: onCreateKeyDown,
            }),
            // Why the preview is what it is. Kept alongside the field rather
            // than replacing it: the field says WHAT will exist, this says
            // WHY it cannot be typed.
            (draftBoard && selectedProject)
              ? el("span", { className: "hlv-modal-hint" },
                  draftWsKind === "worktree"
                    ? "путь и ветку создаст create_task — в задачу они не уходят, " +
                      "поэтому поле только для чтения: " +
                      previewWorktreePath + " и ветка " +
                      (selectedProject.slug || "") + "/<id-задачи>"
                    : "путь взят из primary_path проекта «" +
                      selectedProject.name + "»; его можно изменить")
              : null
          ) : null
        ),
        draftWsKind === "scratch" ? el("div", { className: "hlv-warn" },
          "воркспейс и все файлы в нём будут удалены после завершения задачи") : null,
        el("div", { className: "hlv-modal-row" },
          createNote.text ? el("span", {
            className: "hlv-composer-note " + createNote.kind,
          }, createNote.text) : null,
          el("button", {
            type: "button",
            className: "hlv-btn",
            disabled: createBusy,
            onClick: closeCreate,
          }, "отмена"),
          el("button", {
            type: "button",
            className: "hlv-btn hlv-btn-primary",
            // The button is dead until the two REQUIRED picks are made: a board
            // (where the card lands) and a profile (who runs it). A greyed-out
            // button says "not yet" without a click and without a rejected
            // submit; the red outline on the two comboboxes says which ones.
            disabled: createBusy || !draftBoard || !draftAssignee,
            title: !draftBoard
              ? "сначала выберите доску"
              : !draftAssignee
                ? "сначала выберите профиль"
                : "создать задачу (Enter — создать, Esc — закрыть)",
            onClick: submitCreate,
          }, createBusy ? "создание…" : "создать")
        ),
        el("div", { className: "hlv-modal-hint" },
          !draftBoard
            ? "выберите доску и профиль — до этого задача не создаётся"
            : !draftAssignee
              ? "выберите профиль — без него задача останется в ready и её никто не выполнит"
              : draftStatus === "ready"
                ? "состояние ready — задачу сразу подхватит dispatcher"
                : draftStatus === "scheduled"
                  ? "состояние scheduled — задача отложена и не запустится сама, " +
                    "пока её не переведут в ready"
                  : "задача создастся в состоянии " + draftStatus + " и не уйдёт в работу сама")
      )
    );

    // Панель «кто именно работает». Строка — кнопка: клик открывает карточку
    // (и переключает доску, если процесс работает на другой). На узком экране
    // это обычный модал — наведение там недоступно, поэтому детали живут за
    // кликом, а не в title.
    function onWorkersKeyDown(e) {
      if (e.key === "Escape") {
        e.preventDefault();
        setWorkersOpen(false);
      }
    }

    var workersDialog = !workersOpen || !workersReady ? null : el(
      "div",
      {
        className: "hlv-modal-backdrop",
        onClick: function (e) {
          if (e.target === e.currentTarget) setWorkersOpen(false);
        },
      },
      el("div", {
          className: "hlv-modal hlv-workers-modal",
          role: "dialog",
          "aria-label": "Кто сейчас работает",
        },
        el("div", { className: "hlv-modal-title" }, "Кто сейчас работает"),
        el("div", { className: "hlv-modal-hint", "data-workers-summary": "1" },
          workerSummary),
        // Счётчик в шапке называет «running» и запланированные карточки. Без
        // этой строки разница «7 running / 3 воркера» читалась бы как поломка.
        cs.scheduled ? el("div", { className: "hlv-modal-hint hlv-workers-sched" },
          "счётчик «N running» слева включает запланированные: их " +
          cs.scheduled + ", процесса у них нет и быть не должно") : null,
        wList.length
          ? el("div", { className: "hlv-workers-list" },
              wList.map(function (w) {
                return el("button", {
                    key: w.board + "/" + w.task_id + "/" + (w.pid || 0) + "/" + w.run_id,
                    type: "button",
                    className: "hlv-worker-row " + w.phase,
                    title: "открыть карточку " + w.task_id,
                    "data-worker-task": w.task_id,
                    "data-worker-phase": w.phase,
                    onClick: function () { openWorkerCard(w); },
                  },
                  el("span", { className: "hlv-worker-title" }, w.title),
                  el("span", { className: "hlv-worker-meta" },
                    el("span", { className: "hlv-worker-phase " + w.phase },
                      WORKER_PHASE_LABEL[w.phase] || w.phase),
                    el("span", null,
                      (w.phase === "running"
                        ? "в работе "
                        : w.phase === "stale"
                          ? "нет процесса "
                          : "после перехода ") + fmtDuration(w.since_s)),
                    el("span", null, "@" + (w.profile || "?")),
                    el("span", null, w.task_status + " · " + w.board),
                    w.state === "remote"
                      ? el("span", { className: "hlv-worker-note" },
                          "не проверено: процесс на другом хосте")
                      : null,
                    w.state === "unknown"
                      ? el("span", { className: "hlv-worker-note" },
                          "не проверено: fingerprint спавна не снят")
                      : null,
                    w.pid ? el("span", null, "pid " + w.pid) : null
                  )
                );
              })
            )
          : el("div", { className: "hlv-empty" },
              "живых воркеров нет — ни один процесс не работает над карточкой"),
        el("div", { className: "hlv-modal-row" },
          el("button", {
            type: "button",
            className: "hlv-btn",
            autoFocus: true,
            onKeyDown: onWorkersKeyDown,
            onClick: function () { setWorkersOpen(false); },
          }, "закрыть")
        )
      )
    );

    // --- Панель выбора ----------------------------------------------------
    // Стоит ВНИЗУ левой панели, вне `.hlv-list`: кнопки должны быть на месте,
    // до какой бы строки список ни долистали, и не уезжать вместе с ним.
    //
    // «Все» отмечает ровно те карточки, что сейчас видно, — с учётом доски и
    // поиска. Отметки карточек, скрытых фильтром, при этом сохраняются: иначе
    // сужение поиска молча теряло бы уже сделанный выбор.
    var pickedList = pickTargets();
    var pickedCount = pickedList.length;
    var visibleKeys = {};
    vt.forEach(function (t) { visibleKeys[taskKey(t)] = true; });
    var allVisiblePicked = vt.length > 0 && vt.every(function (t) {
      return !!picked[taskKey(t)];
    });
    var someVisiblePicked = vt.some(function (t) { return !!picked[taskKey(t)]; });

    function pickAllVisible() {
      var next = {};
      var k;
      if (allVisiblePicked) {
        for (k in picked) {
          if (Object.prototype.hasOwnProperty.call(picked, k) && !visibleKeys[k]) next[k] = true;
        }
      } else {
        for (k in picked) {
          if (Object.prototype.hasOwnProperty.call(picked, k)) next[k] = true;
        }
        vt.forEach(function (t) { next[taskKey(t)] = true; });
      }
      setPicked(next);
      setPickNote({ kind: "", text: "" });
    }

    // --- Архивирование: не оставлять за собой запущенных потомков ---------
    // `archived` — терминальное состояние родителя для ядра, поэтому архив
    // карточки-родителя в ТУ ЖЕ секунду снимает гейт с её `todo`-потомков
    // (`recompute_ready` внутри `kanban_db.archive_task`): они уходят в
    // `ready`, диспетчер забирает их — и оператор видит, что «отправленные в
    // архив» карточки пошли в работу. Поэтому перед архивом считаем, кого
    // пачка разбудит, и предлагаем забрать в архив и их — одной пачкой, где
    // потомки идут ПЕРВЫМИ (иначе между двумя `archive_task` кто-то успеет
    // стартовать).
    //
    // Считаем в браузере по `links` из ядрового `GET /tasks/{id}`, а не своим
    // маршрутом плагина: маршрут, добавленный в plugin_api.py, доезжает до
    // страницы только после перезапуска дашборда, а архив обязан перестать
    // будить потомков сразу.
    //
    // Порядок обхода — волнами от выбранных карточек вниз. Ребёнок попадает в
    // пачку, только если ВСЕ его родители либо выбраны (и уже уходят в архив),
    // либо давно завершены (`done`/`archived`): карточка, которая ждёт ещё
    // один незакрытый родитель, не должна уехать в архив вместе с этим.
    function archiveImpact(slug, ids) {
      var known = {};    // id -> {status, title}
      var edges = {};    // id -> {parents, children}
      tasks.forEach(function (t) {
        if (boardSlug(t) === slug) known[t.id] = { status: t.status, title: t.title };
      });

      function readLinks(tid) {
        if (edges[tid]) return Promise.resolve(edges[tid]);
        return fetchJSON(
          KANBAN_API + "/tasks/" + encodeURIComponent(tid) + "?board=" +
          encodeURIComponent(slug)
        ).then(function (r) {
          var l = (r && r.links) || {};
          if (r && r.task) {
            known[tid] = { status: r.task.status, title: r.task.title || tid };
          }
          edges[tid] = { parents: l.parents || [], children: l.children || [] };
          return edges[tid];
        }).catch(function () {
          edges[tid] = { parents: [], children: [] };
          return edges[tid];
        });
      }

      function settled(tid) {
        var s = (known[tid] || {}).status || "";
        return s === "done" || s === "archived";
      }

      var archiving = {};
      var depth = {};
      var woken = [];
      ids.forEach(function (id) {
        archiving[id] = true;
        depth[id] = 0;
      });

      function wave(nodes) {
        if (!nodes.length) return Promise.resolve();
        return Promise.all(nodes.map(readLinks)).then(function (all) {
          var candidates = [];
          all.forEach(function (e) {
            (e.children || []).forEach(function (cid) {
              if (candidates.indexOf(cid) === -1) candidates.push(cid);
            });
          });
          return Promise.all(candidates.map(readLinks)).then(function () {
            var added = candidates.filter(function (cid) {
              if (archiving[cid]) return false;
              if ((known[cid] || {}).status !== "todo") return false;
              var ps = (edges[cid] || {}).parents || [];
              if (!ps.length) return false;
              return ps.every(function (p) { return archiving[p] || settled(p); });
            });
            added.forEach(function (cid) {
              archiving[cid] = true;
              woken.push(cid);
              var ps = edges[cid].parents;
              depth[cid] = Math.max.apply(null, ps.map(function (p) {
                return (depth[p] || 0) + 1;
              }));
            });
            return wave(added);
          });
        });
      }

      return wave(ids.slice()).then(function () {
        var byDepth = function (a, b) {
          var d = (depth[b] || 0) - (depth[a] || 0);
          return d !== 0 ? d : (a < b ? -1 : a > b ? 1 : 0);
        };
        return {
          ids: Object.keys(archiving).sort(byDepth),
          woken: woken.sort(byDepth).map(function (id) {
            return {
              id: id,
              title: (known[id] || {}).title || id,
              status: (known[id] || {}).status || "",
            };
          }),
        };
      });
    }

    // Одна пачка на доску: `{ids, archive: true}` → встроенный POST /tasks/bulk.
    // `busy(true/false)` гасит повторный клик, `report` получает итог (включая
    // список потомков, которых пачка разбудила бы, и решение оператора).
    function archiveCards(targets, opts) {
      var byBoard = {};
      var order = [];
      targets.forEach(function (t) {
        var b = t.board || "default";
        if (!byBoard[b]) { byBoard[b] = []; order.push(b); }
        byBoard[b].push(t.id);
      });
      if (!order.length) return;
      opts.busy(true);
      Promise.all(order.map(function (b) {
        return archiveImpact(b, byBoard[b]);
      })).then(function (impacts) {
        var extra = {};
        var woken = [];
        order.forEach(function (b, i) {
          extra[b] = impacts[i].ids;
          woken = woken.concat(impacts[i].woken);
        });
        var withChildren = false;
        if (woken.length && window.confirm(
          "Вместе с выбранным в архив " +
          plural(woken.length, "уйдёт", "уйдут", "уйдут") + " " + woken.length + " " +
          plural(woken.length, "потомок", "потомка", "потомков") +
          " — ядро запустило бы их сразу, потому что родитель стал архивным:\n\n" +
          woken.slice(0, 6).map(function (w) {
            return "• " + (w.title || w.id);
          }).join("\n") + (woken.length > 6 ? "\n…" : "") +
          "\n\nАрхивировать вместе с ними?")) {
          withChildren = true;
        }
        var okKeys = {};
        var okCount = 0;
        var fails = [];
        var idx = 0;

        function done() {
          opts.busy(false);
          opts.report({
            ok: okCount,
            fails: fails,
            woken: woken,
            withChildren: withChildren,
            okKeys: okKeys,
          });
        }

        function step() {
          if (idx >= order.length) { done(); return; }
          var b = order[idx++];
          // With the children: `archiveImpact` already returned the ordered
          // union (descendants first). Without them the operator keeps the old
          // behaviour — and `report` says what will now start.
          var ids = withChildren ? extra[b] : byBoard[b];
          fetchJSON(
            KANBAN_API + "/tasks/bulk?board=" + encodeURIComponent(b),
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ ids: ids, archive: true }),
            }
          ).then(function (r) {
            if (r.__error || r.detail || !r.results) {
              fails.push("доска " + b + ": " +
                (r.detail || r.error || r.__error || "нет ответа"));
              step();
              return;
            }
            r.results.forEach(function (e) {
              if (e && e.ok) {
                okCount++;
                okKeys[b + "/" + e.id] = true;
              } else {
                fails.push((e && e.id ? e.id : "?") + " (" +
                  ((e && e.error) || "отказ") + ")");
              }
            });
            step();
          }).catch(function (e) {
            fails.push("доска " + b + ": " + String((e && e.message) || e));
            step();
          });
        }
        step();
      });
    }

    // Локальная правка состояния у тех карточек, которые сервер принял: строки
    // переставляются сразу, а не через 2 секунды до следующего опроса (опрос
    // остаётся источником истины и всё равно перезапишет список).
    function applyLocalStatus(okKeys, status) {
      setTasks(function (prev) {
        var next = prev.map(function (t) {
          if (!okKeys[taskKey(t)]) return t;
          var copy = {};
          for (var f in t) {
            if (Object.prototype.hasOwnProperty.call(t, f)) copy[f] = t[f];
          }
          copy.status = status;
          if (status === "done" || status === "archived") {
            copy.completed_at = copy.completed_at || Math.floor(Date.now() / 1000);
          }
          return copy;
        });
        return next.sort(compareTasks);
      });
    }

    // Групповая смена состояния через ОДИН маршрут на доску — встроенный
    // `POST /tasks/bulk`: он применяет патч к каждому id независимо и отвечает
    // по каждому (`{results: [{id, ok, error}]}`), поэтому частичный отказ
    // видно, а не угадывать. Маршрут живёт в пределах одной доски, поэтому
    // выбор на «все доски» делится по доскам.
    //
    // `done` / `archived` / `blocked` отпускают Claim воркера, поэтому пачка
    // спрашивает подтверждение ровно там, где спрашивает одиночная смена.
    function bulkSetStatus(status) {
      var targets = pickTargets();
      if (!targets.length || pickBusy) return;
      var destructive = status === "done" || status === "archived" || status === "blocked";
      if (destructive && !window.confirm(
        "Перевести " + targets.length + " " +
        plural(targets.length, "задачу", "задачи", "задач") + " в " + status +
        "? Действие отпустит Claim воркеров.")) {
        return;
      }
      setPickNote({ kind: "", text: "" });

      // Архив идёт своим путём: см. `archiveCards` — ядро иначе запустит
      // потомков выбранных карточек, и оператор увидит их «в работе».
      if (status === "archived") {
        archiveCards(targets, {
          busy: setPickBusy,
          report: function (res) {
            if (res.ok) {
              applyLocalStatus(res.okKeys, "archived");
              setDescField("status", "archived");
            }
            var kids = res.withChildren && res.woken.length
              ? ", вместе с " + res.woken.length + " " +
                plural(res.woken.length, "потомком", "потомками", "потомками")
              : "";
            if (res.fails.length) {
              setPickNote({
                kind: "err",
                text: res.ok + " → archived" + kids + "; не удалось: " +
                  res.fails.slice(0, 3).join("; ") + (res.fails.length > 3 ? " …" : ""),
              });
            } else if (!res.withChildren && res.woken.length) {
              // Отказались от потомков: говорим прямо, что они сейчас начнут.
              setPickNote({
                kind: "err",
                text: res.ok + " → archived" + kids + "; " + res.woken.length + " " +
                  plural(res.woken.length, "потомок остался", "потомка остались",
                         "потомков остались") + " в очереди и запустятся",
              });
            } else {
              setPickNote({
                kind: "ok",
                text: res.ok + " " + plural(res.ok, "задача", "задачи", "задач") +
                  " → archived" + kids,
              });
            }
          },
        });
        return;
      }

      setPickBusy(true);

      var byBoard = {};
      var order = [];
      targets.forEach(function (t) {
        var b = boardSlug(t);
        if (!byBoard[b]) { byBoard[b] = []; order.push(b); }
        byBoard[b].push(t);
      });

      var okKeys = {};
      var okCount = 0;
      var fails = [];
      var idx = 0;

      function finish() {
        setPickBusy(false);
        if (okCount) {
          applyLocalStatus(okKeys, status);
          setDescField("status", status);
        }
        if (fails.length) {
          setPickNote({
            kind: "err",
            text: okCount + " → " + status + "; не удалось: " +
              fails.slice(0, 3).join("; ") + (fails.length > 3 ? " …" : ""),
          });
        } else {
          setPickNote({
            kind: "ok",
            text: okCount + " " + plural(okCount, "задача", "задачи", "задач") +
              " → " + status,
          });
        }
      }

      function step() {
        if (idx >= order.length) { finish(); return; }
        var b = order[idx++];
        var payload = { ids: byBoard[b].map(function (t) { return t.id; }) };
        payload.status = status;
        fetchJSON(
          KANBAN_API + "/tasks/bulk?board=" + encodeURIComponent(b),
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          }
        ).then(function (r) {
          if (r.__error || r.detail || !r.results) {
            fails.push("доска " + b + ": " +
              (r.detail || r.error || r.__error || "нет ответа"));
            step();
            return;
          }
          r.results.forEach(function (e) {
            if (e && e.ok) {
              okCount++;
              okKeys[b + "/" + e.id] = true;
            } else {
              fails.push((e && e.id ? e.id : "?") + " (" +
                ((e && e.error) || "отказ") + ")");
            }
          });
          step();
        }).catch(function (e) {
          fails.push("доска " + b + ": " + String((e && e.message) || e));
          step();
        });
      }
      step();
    }

    // «Done -> Archive»: one click archives EVERY card whose status is
    // exactly `done`, server-side, in a single route call. With a board
    // selected the call is scoped to that board; with no board (the merged
    // view) it archives done cards on every board via own POST /archive-done.
    // Confirmation first (same window.confirm the other destructive actions
    // use), then a busy state on the button until the answer lands; the list
    // is refreshed immediately and the board counts are re-read so the header
    // and settings pane agree with the server.
    function archiveDoneForBoard() {
      var slug = boardRef.current;
      if (archiveDoneBusy) return;
      var allBoards = !slug || slug === ALL_BOARDS;
      var bmeta = null;
      var label = "";
      if (!allBoards) {
        for (var bi = 0; bi < boards.length; bi++) {
          if (boards[bi].slug === slug) { bmeta = boards[bi]; break; }
        }
        label = bmeta ? boardTitle(bmeta) : slug;
      }
      if (!window.confirm(allBoards
        ? "Отправить все задачи в статусе done в архив на всех досках?"
        : "Отправить все задачи в статусе done в архив на доске «" + label + "»?")) {
        return;
      }
      setArchiveDoneNote({ kind: "", text: "" });
      setArchiveDoneBusy(true);
      api(allBoards
        ? "/archive-done"
        : "/boards/" + encodeURIComponent(slug) + "/archive-done", {
        method: "POST",
      }).then(function (r) {
        setArchiveDoneBusy(false);
        if (!r || r.__error || r.detail || r.error || r.ok !== true) {
          var why = (r && (r.detail || r.error || r.__error)) || "нет ответа";
          // A 404 on this route means the running dashboard predates the
          // route (plugin_api.py is mounted at process start): name the one
          // action that fixes it instead of leaking raw HTTP plumbing.
          if (r && r.__error && /^404\b/.test(String(r.__error))) {
            why = "маршрут архивации появился после перезапуска dashboard — " +
              "перезапустите dashboard";
          }
          setArchiveDoneNote({
            kind: "err",
            text: "не удалось архивировать: " + why,
          });
          return;
        }
        var n = typeof r.archived === "number" ? r.archived : 0;
        setArchiveDoneNote({
          kind: "ok",
          text: n
            ? "архивировано " + n + " " + plural(n, "задача", "задачи", "задач")
            : "готовых задач нет — архивировать нечего",
        });
        if (n) {
          var okKeys = {};
          if (allBoards) {
            // Every moved id needs its board slug for taskKey(); the route
            // answers by_board for exactly this.
            var byBoard = r.by_board || {};
            for (var bs in byBoard) {
              if (!Object.prototype.hasOwnProperty.call(byBoard, bs)) continue;
              (byBoard[bs] || []).forEach(function (id) {
                okKeys[bs + "/" + id] = true;
              });
            }
          } else if (Array.isArray(r.ids)) {
            r.ids.forEach(function (id) { okKeys[slug + "/" + id] = true; });
          }
          applyLocalStatus(okKeys, "archived");
        }
        if (reloadTasksRef.current) reloadTasksRef.current();
        loadBoards().catch(function () {});
      });
    }

    // «Done -> Archive» видна при любом выборе доски: без выбранной доски
    // кнопка применяется ко всем done-карточкам всех досок, с выбранной —
    // только к её done-карточкам. Стоит под списком задач, над pick bar.
    var archiveDoneBar = el(
      "div",
      { className: "hlv-archive-done-bar" },
      el(
        "button",
        {
          type: "button",
          className: "hlv-btn hlv-archive-done",
          disabled: archiveDoneBusy,
          title: board
            ? "отправить все задачи статуса done в архив выбранной доски"
            : "отправить все задачи статуса done в архив всех досок",
          "data-archive-done": board,
          onClick: archiveDoneForBoard,
        },
        archiveDoneBusy ? "архивирую…" : "Done -> Archive"
      ),
      archiveDoneNote.text
        ? el(
            "span",
            { className: "hlv-archive-done-note " + archiveDoneNote.kind },
            archiveDoneNote.text
          )
        : null
    );

    var pickBar = el(
      "div",
      { className: "hlv-pickbar", "data-picked": String(pickedCount) },
      el("label", { className: "hlv-check" },
        el("input", {
          type: "checkbox",
          className: "hlv-pick-all",
          checked: allVisiblePicked,
          disabled: pickBusy || !vt.length,
          // Третье состояние нативного чекбокса ставится только свойством DOM —
          // атрибутом его не выразить. `someVisiblePicked` читается здесь, чтобы
          // перерисовка пересчитывала галочку.
          ref: function (node) {
            if (node) node.indeterminate = someVisiblePicked && !allVisiblePicked;
          },
          title: allVisiblePicked
            ? "снять отметки с видимых карточек"
            : "отметить все видимые карточки (" + vt.length + ")",
          "aria-label": "выбрать все видимые задачи",
          onChange: pickAllVisible,
        }),
        " все"
      ),
      el("span", { className: "hlv-pick-count" },
        pickedCount
          ? "выбрано: " + pickedCount + " из " + vt.length
          : "не выбрано"),
      pickedCount
        ? el("button", {
            type: "button",
            className: "hlv-btn hlv-pick-clear",
            disabled: pickBusy,
            title: "снять все отметки",
            onClick: clearPicks,
          }, "снять")
        : null,
      pickNote.text
        ? el("span", { className: "hlv-pick-note " + pickNote.kind }, pickNote.text)
        : null,
      pickedCount
        ? el("div", { className: "hlv-pick-status" },
            el("span", { className: "hlv-pick-status-label" },
              "состояние для " + pickedCount + " " +
              plural(pickedCount, "выбранной", "выбранных", "выбранных") + ":"),
            STATUS_BUTTONS.map(function (b) {
              return el("button", {
                key: b.value,
                type: "button",
                className: "hlv-btn",
                disabled: pickBusy,
                title: b.title + " — для всех выбранных карточек",
                "data-bulk-status": b.value,
                onClick: function () { bulkSetStatus(b.value); },
              }, b.value);
            }),
            pickBusy ? el("span", { className: "hlv-pick-busy" }, "…") : null
          )
        : null
    );

    // Left column: the search field sits above the scrolling task list and does
    // not scroll with it; the selection bar sits BELOW the list, also outside
    // the scroller.
    var leftColumn = el(
      "div",
      { className: "hlv-left" },
      searchBox,
      list,
      archiveDoneBar,
      pickBar
    );

    // The settings pane replaces the whole task view (header + list + card),
    // not just the right side: the switch is "current view" vs "board
    // settings", and the board row stays on top in both so another board can
    // be picked without leaving the settings pane first.
    if (boardSettingsView) {
      return el(
        "div",
        { className: "hlv-root hlv-root-settings" },
        boardBlock,
        boardSettingsView,
        createDialog,
        workersDialog,
        archiveBoardDialog
      );
    }

    return el(
      "div",
      { className: "hlv-root" },
      boardBlock,
      header,
      el("div", { className: "hlv-main" }, leftColumn, rightPane),
      createDialog,
      workersDialog,
      archiveBoardDialog
    );
  }

  var reg = window.__HERMES_PLUGINS__;
  if (reg && reg.register) {
    reg.register("hermes-logs-viewer", Page);
  } else {
    window.console.error("[hermes-logs-viewer] __HERMES_PLUGINS__.register missing");
  }
})();
