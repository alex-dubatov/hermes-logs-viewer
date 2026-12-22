#!/usr/bin/env python3
"""End-to-end HTTP integration tests for the board settings editing flow.

``tests/test_board_settings_update.py`` pins the route's validation rules with
FastAPI's in-process ``TestClient``. This suite is the integration counterpart:
the plugin router is mounted the way the real dashboard mounts it — under the
``/api/plugins/hermes-logs-viewer`` prefix — and served over a real HTTP socket
by uvicorn. Against that stand it walks the SAME request sequence the settings
pane sends from the browser:

  * the six supported fields save one call at a time (only changed fields in
    the body), persist to ``board.json`` on disk and come back in the response
    the pane re-renders from (including the derived annotations the board list
    shows: ``db_path``, ``default_workspace_kind``, ``project_name``);
  * ``""`` clears a field, a blank name falls back to the default title, a
    project binding mirrors its ``primary_path`` only when workdir was not sent;
  * unsupported keys (slug, archived, db_path, junk) are 422 naming the key,
    wrong types are 422, invalid workdir/project are 400 with the core's
    message — and in every refusal the file on disk is byte-identical;
  * a stale ``db_path`` already in ``board.json`` is dropped by the save;
  * the route is reachable ONLY under the plugin prefix;
  * a dashboard restart (fresh module import + fresh app + fresh server on the
    same directories) still returns the saved values and accepts the next save,
    so persistence does not depend on process memory.

Usage:
  python3 tests/test_board_settings_integration.py
"""

from __future__ import annotations

import importlib.util
import json
import os
import socket
import sqlite3
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
PLUGIN_API = HERE.parent / "dashboard" / "plugin_api.py"

# How the dashboard mounts a plugin router: <prefix>/<plugin name>, and the
# plugin calls are prefixed with /api/plugins/<name> in the browser.
PLUGIN_PREFIX = "/api/plugins/hermes-logs-viewer"

RESULTS = []


def check(name, ok, extra: object = ""):
    RESULTS.append((name, bool(ok)))
    print(("PASS " if ok else "FAIL ") + name + (("  — " + str(extra)) if extra else ""))


def load_plugin_api(module_name: str = "hlv_plugin_api_board_settings_integration"):
    spec = importlib.util.spec_from_file_location(module_name, PLUGIN_API)
    if spec is None or spec.loader is None:
        raise ImportError(f"cannot load {PLUGIN_API}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    spec.loader.exec_module(module)
    return module


def write_board(root: Path, slug: str, meta: dict) -> Path:
    path = root / "kanban" / "boards" / slug / "board.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(meta, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return path


def make_projects_db(profile_home: Path, projects: list[dict]):
    profile_home.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(profile_home / "projects.db"))
    con.executescript(
        """
        CREATE TABLE projects (
            id TEXT PRIMARY KEY,
            slug TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            description TEXT,
            icon TEXT,
            color TEXT,
            board_slug TEXT,
            primary_path TEXT,
            created_at INTEGER NOT NULL,
            archived INTEGER NOT NULL DEFAULT 0
        );
        """
    )
    for p in projects:
        con.execute(
            "INSERT INTO projects (id, slug, name, board_slug, primary_path, created_at, archived) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            (
                p["id"], p["slug"], p["name"], p.get("board_slug"),
                p.get("primary_path"), p.get("created_at", 1700000000),
                int(p.get("archived", False)),
            ),
        )
    con.commit()
    con.close()


class Stand:
    """A real uvicorn server with the plugin router under its dashboard prefix."""

    def __init__(self, module):
        from fastapi import FastAPI
        import uvicorn

        app = FastAPI()
        app.include_router(module.router, prefix=PLUGIN_PREFIX)
        self._sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._sock.bind(("127.0.0.1", 0))
        self.port = self._sock.getsockname()[1]
        config = uvicorn.Config(app, log_level="error", access_log=False)
        self._server = uvicorn.Server(config)
        self._thread = threading.Thread(
            target=self._server.run,
            kwargs={"sockets": [self._sock]},
            daemon=True,
        )
        self._thread.start()
        deadline = time.time() + 10
        while not self._server.started:
            if time.time() > deadline or not self._thread.is_alive():
                raise RuntimeError("uvicorn stand did not start")
            time.sleep(0.02)

    def request(self, method: str, path: str, body=None) -> tuple[int, dict]:
        url = f"http://127.0.0.1:{self.port}{path}"
        data = None if body is None else json.dumps(body).encode("utf-8")
        req = urllib.request.Request(url, data=data, method=method)
        if data is not None:
            req.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                parsed = json.loads(resp.read().decode("utf-8"))
                return resp.status, parsed if isinstance(parsed, dict) else {"raw": parsed}
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8")
            try:
                parsed = json.loads(raw)
            except ValueError:
                parsed = raw
            return e.code, parsed if isinstance(parsed, dict) else {"raw": parsed}

    def patch(self, slug: str, body) -> tuple[int, dict]:
        return self.request("PATCH", f"{PLUGIN_PREFIX}/boards/{slug}", body)

    def close(self):
        self._server.should_exit = True
        self._thread.join(timeout=10)
        try:
            self._sock.close()
        except OSError:
            pass


def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="hlv-board-settings-integration-"))
    root = tmp / "hermes"
    profile = tmp / "profile"
    root.mkdir()
    workdir_a = tmp / "workdir-a"
    workdir_a.mkdir()
    project_dir = tmp / "project-repo"
    project_dir.mkdir()

    # Board metadata now lives in HERMES_KANBAN_HOME; projects.db in HERMES_HOME.
    os.environ["HERMES_KANBAN_HOME"] = str(root)
    os.environ["HERMES_HOME"] = str(profile)

    make_projects_db(profile, [
        {"id": "p_one", "slug": "proj-one", "name": "Proj One", "primary_path": str(project_dir)},
        {"id": "p_bare", "slug": "proj-bare", "name": "Proj Bare", "primary_path": None},
    ])

    gamma_path = write_board(root, "gamma", {
        "slug": "gamma",
        "name": "Gamma",
        "description": "orig desc",
        "icon": "G",
        "color": "#222222",
        "default_workdir": None,
        "project_id": None,
        "created_at": 1700000010,
        "archived": False,
        "custom_legacy_key": "keep me",
    })
    stale_path = write_board(root, "stale", {
        "slug": "stale", "name": "Stale", "description": "", "icon": "", "color": "",
        "default_workdir": None, "project_id": None, "created_at": 1700000011,
        "archived": False, "db_path": "/tmp/stale-should-be-dropped",
    })
    write_board(root, "old", {
        "slug": "old", "name": "Old", "description": "", "icon": "", "color": "",
        "default_workdir": None, "project_id": None, "created_at": 1700000012,
        "archived": True,
    })

    def disk(slug="gamma"):
        return json.loads((root / "kanban" / "boards" / slug / "board.json").read_text(encoding="utf-8"))

    stand = Stand(load_plugin_api())
    try:
        # --- 1. the mount prefix is the live path, and the bare path is not ----
        r = stand.request("PATCH", "/boards/gamma", {"name": "Bare"})
        check("без префикса плагина маршрута нет (404)", r[0] == 404, r)
        r = stand.patch("gamma", {})
        check("через префикс плагина пустой PATCH отвечает 200", r[0] == 200, r)
        b = (r[1] or {}).get("board", {})
        check("пустой PATCH возвращает текущие значения доски",
              b.get("name") == "Gamma" and b.get("description") == "orig desc"
              and b.get("icon") == "G" and b.get("color") == "#222222"
              and b.get("project_id") is None and b.get("default_workdir") is None, b)
        check("ответ несёт аннотации, из которых панель перерисовывается",
              b.get("slug") == "gamma"
              and b.get("created_at") == 1700000010
              and b.get("archived") is False
              and b.get("default_workspace_kind") == "scratch"
              and b.get("db_path") == str(root / "kanban" / "boards" / "gamma" / "kanban.db"), b)

        # --- 2. UI flow: save changed text fields only -------------------------
        new_desc = "строка один\nстрока два из формы"
        r = stand.patch("gamma", {
            "description": new_desc, "icon": "🧪", "color": "#8b5cf6",
        })
        b = (r[1] or {}).get("board", {})
        check("сохранение изменённых полей: 200 и значения в ответе",
              r[0] == 200 and b.get("description") == new_desc
              and b.get("icon") == "🧪" and b.get("color") == "#8b5cf6"
              and b.get("name") == "Gamma", b)
        saved = disk()
        check("сохранение изменённых полей: записано в board.json",
              saved["description"] == new_desc and saved["icon"] == "🧪"
              and saved["color"] == "#8b5cf6" and saved["name"] == "Gamma", saved)
        check("неизвестные ключи и created_at пережили сохранение",
              saved.get("custom_legacy_key") == "keep me"
              and saved.get("created_at") == 1700000010, saved)

        # rename only
        r = stand.patch("gamma", {"name": "Gamma Prime"})
        b = (r[1] or {}).get("board", {})
        check("переименование: 200, имя в ответе и на диске",
              r[0] == 200 and b.get("name") == "Gamma Prime"
              and disk()["name"] == "Gamma Prime"
              and b.get("description") == new_desc, b)

        # --- 3. unsupported fields / wrong types, nothing written --------------
        snapshot = gamma_path.read_text(encoding="utf-8")
        for bad_key, bad_val in (
            ("slug", "hacked"),
            ("created_at", 1),
            ("archived", True),
            ("db_path", "/tmp/x"),
            ("counts", {"done": 1}),
            ("bogus", 1),
        ):
            r = stand.patch("gamma", {bad_key: bad_val})
            detail = json.dumps((r[1] or {}).get("detail", ""), ensure_ascii=False)
            check(f"неподдерживаемое поле {bad_key!r}: 422 с именем поля",
                  r[0] == 422 and bad_key in detail, (r[0], r[1]))
        r = stand.patch("gamma", {"name": "Half Applied", "archived": True})
        check("валидное поле рядом с неподдерживаемым: весь запрос 422",
              r[0] == 422, (r[0], r[1]))
        for bad_body in ({"name": 123}, {"description": ["x"]}, {"project_id": False}):
            r = stand.patch("gamma", bad_body)
            check(f"неверный тип {list(bad_body)[0]}: 422",
                  r[0] == 422, (r[0], r[1]))
        check("после всех отказов файл на диске не изменён",
              gamma_path.read_text(encoding="utf-8") == snapshot)

        # --- 4. invalid values -> 400 with the core's message ----------------
        r = stand.patch("gamma", {"name": "Nope", "default_workdir": "relative/path"})
        msg = (r[1] or {}).get("error") or (r[1] or {}).get("detail") or ""
        check("относительная рабочая папка: 400 и сообщение ядра",
              r[0] == 400 and "absolute path" in msg, r)
        check("относительная рабочая папка: имя из того же запроса не применено",
              disk()["name"] == "Gamma Prime"
              and gamma_path.read_text(encoding="utf-8") == snapshot)
        r = stand.patch("gamma", {"default_workdir": str(tmp / "nope-dir")})
        msg = (r[1] or {}).get("error") or (r[1] or {}).get("detail") or ""
        check("несуществующая рабочая папка: 400 и сообщение ядра",
              r[0] == 400 and "existing directory" in msg, r)
        r = stand.patch("gamma", {"project_id": "no-such-project"})
        msg = (r[1] or {}).get("error") or (r[1] or {}).get("detail") or ""
        check("несуществующий проект: 400 и сообщение ядра",
              r[0] == 400 and "does not exist" in msg, r)
        check("после невалидных значений файл не изменён",
              gamma_path.read_text(encoding="utf-8") == snapshot)

        # --- 5. workdir set / clear round-trip --------------------------------
        r = stand.patch("gamma", {"default_workdir": f"  {workdir_a}  "})
        b = (r[1] or {}).get("board", {})
        check("валидная рабочая папка: 200, путь нормализован",
              r[0] == 200 and b.get("default_workdir") == str(workdir_a.resolve())
              and b.get("default_workspace_kind") == "dir", b)
        check("валидная рабочая папка: записана на диск",
              disk()["default_workdir"] == str(workdir_a.resolve()))
        r = stand.patch("gamma", {"default_workdir": ""})
        b = (r[1] or {}).get("board", {})
        check("очистка рабочей папки пустой строкой: null в ответе и на диске",
              r[0] == 200 and b.get("default_workdir") is None
              and b.get("default_workspace_kind") == "scratch"
              and disk()["default_workdir"] is None, b)

        # --- 6. project binding mirrors the primary path only without workdir --
        r = stand.patch("gamma", {"project_id": "p_one"})
        b = (r[1] or {}).get("board", {})
        check("привязка проекта: id, имя и зеркальный workdir в ответе",
              r[0] == 200 and b.get("project_id") == "p_one"
              and b.get("project_name") == "Proj One"
              and b.get("default_workdir") == str(project_dir)
              and b.get("default_workspace_kind") == "dir", b)
        check("привязка проекта: записана на диск",
              disk()["project_id"] == "p_one"
              and disk()["default_workdir"] == str(project_dir))
        r = stand.patch("gamma", {"project_id": ""})
        b = (r[1] or {}).get("board", {})
        check("снятие проекта: project_id null, рабочая папка сохранена",
              r[0] == 200 and b.get("project_id") is None
              and b.get("project_name") is None
              and b.get("default_workdir") == str(project_dir), b)

        # --- 7. blank name falls back to the default title ---------------------
        r = stand.patch("gamma", {"name": "   "})
        b = (r[1] or {}).get("board", {})
        check("пустое имя: возвращается имя по умолчанию из слага",
              r[0] == 200 and b.get("name") == "Gamma"
              and disk()["name"] == "Gamma", b)

        # --- 8. board-level errors --------------------------------------------
        r = stand.patch("nope", {"name": "x"})
        check("несуществующая доска: 404", r[0] == 404, r)
        r = stand.patch("Bad_Slug!", {"name": "x"})
        check("некорректный слаг: 400", r[0] == 400, r)
        r = stand.patch("old", {"name": "x"})
        check("архивная доска: 404", r[0] == 404, r)

        # --- 9. stale db_path already in board.json is dropped ----------------
        r = stand.patch("stale", {"name": "Stale Fixed"})
        saved = disk("stale")
        check("устаревший db_path в board.json удаляется при сохранении",
              r[0] == 200 and saved.get("name") == "Stale Fixed"
              and "db_path" not in saved, saved.get("db_path"))
        check("ответ на сохранение отдаёт производный db_path, а не устаревший",
              (r[1] or {}).get("board", {}).get("db_path")
              == str(root / "kanban" / "boards" / "stale" / "kanban.db")
              and (r[1] or {}).get("board", {}).get("db_path")
              != "/tmp/stale-should-be-dropped",
              (r[1] or {}).get("board", {}).get("db_path"))

        # --- 10. no temp files left behind ------------------------------------
        check("во временных каталогах досок не осталось temp-файлов",
              sorted(p.name for p in gamma_path.parent.iterdir()) == ["board.json"]
              and sorted(p.name for p in stale_path.parent.iterdir()) == ["board.json"],
              (sorted(p.name for p in gamma_path.parent.iterdir()),
               sorted(p.name for p in stale_path.parent.iterdir())))
    finally:
        stand.close()

    # --- 11. restart: fresh module, fresh app, fresh server, same disks --------
    stand = Stand(load_plugin_api("hlv_plugin_api_board_settings_integration_restart"))
    try:
        r = stand.patch("gamma", {})
        b = (r[1] or {}).get("board", {})
        check("после перезапуска дашборда значения читаются с диска",
              r[0] == 200 and b.get("name") == "Gamma"
              and b.get("description") == new_desc
              and b.get("icon") == "🧪" and b.get("color") == "#8b5cf6"
              and b.get("project_id") is None
              and b.get("default_workdir") == str(project_dir)
              and b.get("custom_legacy_key") == "keep me", b)
        r = stand.patch("gamma", {"description": ""})
        b = (r[1] or {}).get("board", {})
        check("после перезапуска следующее сохранение работает",
              r[0] == 200 and b.get("description") == ""
              and disk()["description"] == "" and disk()["icon"] == "🧪", b)
        check("после перезапуска db_path в файле по-прежнему не появился",
              "db_path" not in disk() and "db_path" not in disk("stale"))
    finally:
        stand.close()

    failed = [n for n, ok in RESULTS if not ok]
    print(f"\n=== {len(RESULTS) - len(failed)}/{len(RESULTS)} checks passed ===")
    if failed:
        print("FAILED: " + "; ".join(failed))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
