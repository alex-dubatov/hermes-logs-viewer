#!/usr/bin/env python3
"""Tests for ``PATCH /boards/{slug}`` — the strict board settings update.

The route writes the six editable fields into ``board.json`` (boards are
directories with a metadata file, not DB rows) and must reject anything else.
Pinned here against a throwaway HERMES_KANBAN_HOME / HERMES_HOME:

  * all six editable fields update, persist to board.json and come back in the
    response (slug stays put, created_at is set once, pre-existing unknown
    keys are preserved, non-ASCII survives, no temp files left behind);
  * omitted fields are unchanged; ``""`` clears description / icon / color /
    default_workdir / project_id; a blank name falls back to the default
    title-cased slug;
  * unsupported keys (slug, created_at, archived, db_path, counts,
    default_workspace_kind, project_name, arbitrary junk) are rejected with
    422 and the file is NOT modified;
  * wrong JSON types are 422; relative/nonexistent workdir and unknown
    project are 400 with the core's messages, and a failed validation on one
    field does not apply the other fields of the same request;
  * workdir expands ``~`` and stores the resolved absolute path; project_id
    resolves by id and by lowercased slug, mirrors primary_path into
    default_workdir only when workdir was omitted, and clearing project_id
    leaves workdir alone;
  * unknown board -> 404, malformed slug -> 400, archived board -> 404,
    corrupt board.json -> 500 without overwriting it; the ``default`` board is
    editable and creates its board.json on first write;
  * a stale ``db_path`` key already sitting in board.json is dropped on the
    next save (it is derived on read, never persisted).

Usage:
  python3 tests/test_board_settings_update.py
"""

from __future__ import annotations

import importlib.util
import json
import os
import sqlite3
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
PLUGIN_API = HERE.parent / "dashboard" / "plugin_api.py"

RESULTS = []


def check(name, ok, extra: object = ""):
    RESULTS.append((name, bool(ok)))
    print(("PASS " if ok else "FAIL ") + name + (("  — " + str(extra)) if extra else ""))


def load_plugin_api():
    spec = importlib.util.spec_from_file_location("hlv_plugin_api_board_settings", PLUGIN_API)
    if spec is None or spec.loader is None:
        raise ImportError(f"cannot load {PLUGIN_API}")
    module = importlib.util.module_from_spec(spec)
    sys.modules["hlv_plugin_api_board_settings"] = module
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


def main() -> int:
    api = load_plugin_api()
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    tmp = Path(tempfile.mkdtemp(prefix="hlv-board-settings-"))
    root = tmp / "hermes"
    profile = tmp / "profile"
    root.mkdir()
    workdir_a = tmp / "workdir-a"
    workdir_a.mkdir()
    workdir_b = tmp / "workdir-b"
    workdir_b.mkdir()
    project_dir = tmp / "project-repo"
    project_dir.mkdir()

    # Board metadata now lives in HERMES_KANBAN_HOME; projects.db in HERMES_HOME.
    os.environ["HERMES_KANBAN_HOME"] = str(root)
    os.environ["HERMES_HOME"] = str(profile)

    make_projects_db(profile, [
        {"id": "p_one", "slug": "proj-one", "name": "Proj One", "primary_path": str(project_dir)},
        {"id": "p_bare", "slug": "proj-bare", "name": "Proj Bare", "primary_path": None},
        {"id": "p_old", "slug": "proj-old", "name": "Proj Old", "primary_path": None, "archived": 1},
    ])

    alpha_path = write_board(root, "alpha", {
        "slug": "alpha",
        "name": "Alpha",
        "description": "old description",
        "icon": "A",
        "color": "#111111",
        "default_workdir": None,
        "project_id": None,
        "created_at": 1700000001,
        "archived": False,
        "custom_legacy_key": "keep me",
    })
    write_board(root, "beta", {
        "slug": "beta", "name": "Beta", "description": "", "icon": "", "color": "",
        "default_workdir": None, "project_id": None, "created_at": 1700000002,
        "archived": False,
    })
    write_board(root, "old", {
        "slug": "old", "name": "Old", "description": "", "icon": "", "color": "",
        "default_workdir": None, "project_id": None, "created_at": 1700000003,
        "archived": True,
    })
    stale_path = write_board(root, "stale", {
        "slug": "stale",
        "name": "Stale",
        "description": "",
        "icon": "",
        "color": "",
        "default_workdir": None,
        "project_id": None,
        "created_at": 1700000004,
        "archived": False,
        # A derived read-side annotation that an older build (or a manual edit)
        # could have left in the metadata file. Saving must drop it.
        "db_path": "/tmp/stale-should-be-dropped",
    })
    corrupt_path = root / "kanban" / "boards" / "corrupt" / "board.json"
    corrupt_path.parent.mkdir(parents=True, exist_ok=True)
    corrupt_path.write_text("{not json", encoding="utf-8")

    app = FastAPI()
    app.include_router(api.router)
    client = TestClient(app)

    def patch(slug, body):
        return client.patch(f"/boards/{slug}", json=body)

    def disk(slug="alpha"):
        return json.loads((root / "kanban" / "boards" / slug / "board.json").read_text(encoding="utf-8"))

    # --- 1. happy path: all six fields persist, response carries them -------
    r = patch("alpha", {
        "name": "  Alpha Prime  ",
        "description": "line one\nстрока два",
        "icon": "🧪",
        "color": "#8b5cf6",
        "default_workdir": str(workdir_a),
        "project_id": "proj-one",  # slug -> resolved id
    })
    body = r.json()
    board = body.get("board", {})
    check("all fields: 200", r.status_code == 200, r.status_code)
    check("all fields: response board has updated values",
          board.get("name") == "Alpha Prime"
          and board.get("description") == "line one\nстрока два"
          and board.get("icon") == "🧪"
          and board.get("color") == "#8b5cf6"
          and board.get("default_workdir") == str(workdir_a.resolve())
          and board.get("project_id") == "p_one", board)
    check("all fields: annotations present",
          board.get("slug") == "alpha"
          and board.get("project_name") == "Proj One"
          and board.get("default_workspace_kind") == "dir"
          and board.get("db_path", "").endswith("/kanban/boards/alpha/kanban.db"), board)
    saved = disk()
    check("all fields: persisted to board.json",
          saved["name"] == "Alpha Prime"
          and saved["description"] == "line one\nстрока два"
          and saved["icon"] == "🧪"
          and saved["color"] == "#8b5cf6"
          and saved["default_workdir"] == str(workdir_a.resolve())
          and saved["project_id"] == "p_one", saved)
    check("all fields: created_at kept, archived kept, slug unchanged",
          saved["created_at"] == 1700000001 and saved["archived"] is False
          and saved["slug"] == "alpha", saved)
    check("all fields: pre-existing unknown key preserved",
          saved.get("custom_legacy_key") == "keep me", saved.get("custom_legacy_key"))
    check("all fields: non-ASCII stored verbatim in the file",
          "строка два" in alpha_path.read_text(encoding="utf-8"))
    check("all fields: db_path never written to board.json",
          "db_path" not in saved)
    check("all fields: no temp files left in the board dir",
          sorted(p.name for p in alpha_path.parent.iterdir()) == ["board.json"],
          sorted(p.name for p in alpha_path.parent.iterdir()))

    # --- 2. omitted fields stay; blank name falls back to the default --------
    r = patch("alpha", {"description": "only description"})
    b = r.json().get("board", {})
    check("partial update: 200 and other fields preserved",
          r.status_code == 200 and b.get("description") == "only description"
          and b.get("name") == "Alpha Prime" and b.get("icon") == "🧪"
          and b.get("color") == "#8b5cf6" and b.get("project_id") == "p_one"
          and b.get("default_workdir") == str(workdir_a.resolve()), b)
    r = patch("alpha", {"name": "   "})
    b = r.json().get("board", {})
    check("blank name: falls back to default title-cased slug",
          r.status_code == 200 and b.get("name") == "Alpha", b)
    check("blank name: stored as default too", disk()["name"] == "Alpha")
    r = patch("alpha", {"name": None, "description": None})
    check("explicit null: treated as unchanged",
          r.status_code == 200 and r.json()["board"]["name"] == "Alpha"
          and r.json()["board"]["description"] == "only description", r.json())
    r = patch("alpha", {})
    check("empty body: 200 and board unchanged",
          r.status_code == 200 and r.json()["board"]["name"] == "Alpha"
          and r.json()["board"]["custom_legacy_key"] == "keep me", r.json())

    # --- 3. clearing with "" --------------------------------------------------
    r = patch("alpha", {
        "description": "", "icon": "", "color": "",
        "default_workdir": "", "project_id": "",
    })
    b = r.json().get("board", {})
    check("clear: 200, text fields empty, refs null",
          r.status_code == 200 and b.get("description") == "" and b.get("icon") == ""
          and b.get("color") == "" and b.get("default_workdir") is None
          and b.get("project_id") is None, b)
    check("clear: annotations reset",
          b.get("default_workspace_kind") == "scratch" and b.get("project_name") is None, b)
    saved = disk()
    check("clear: persisted",
          saved["description"] == "" and saved["icon"] == "" and saved["color"] == ""
          and saved["default_workdir"] is None and saved["project_id"] is None, saved)

    # --- 4. unsupported keys are rejected, file untouched --------------------
    snapshot = alpha_path.read_text(encoding="utf-8")
    for bad_key, bad_val in (
        ("slug", "hacked"),
        ("created_at", 5),
        ("archived", True),
        ("db_path", "/tmp/x"),
        ("counts", {"done": 1}),
        ("total", 3),
        ("is_current", True),
        ("default_workspace_kind", "worktree"),
        ("project_name", "Fake"),
        ("bogus", 1),
    ):
        r = patch("alpha", {bad_key: bad_val})
        detail = json.dumps(r.json().get("detail", ""), ensure_ascii=False)
        check(f"unsupported key {bad_key!r}: 422 naming the key",
              r.status_code == 422 and bad_key in detail, (r.status_code, r.json()))
    check("unsupported keys: file not modified",
          alpha_path.read_text(encoding="utf-8") == snapshot)
    r = patch("alpha", {"name": "Should Not Land", "archived": True})
    check("unsupported key beside a valid one: whole request 422",
          r.status_code == 422 and disk().get("name") == "Alpha", (r.status_code, r.json()))

    # --- 5. wrong types --------------------------------------------------------
    for bad_body in (
        {"name": 123},
        {"description": ["x"]},
        {"icon": {"a": 1}},
        {"color": 5},
        {"default_workdir": 7},
        {"project_id": False},
    ):
        r = patch("alpha", bad_body)
        check(f"wrong type {list(bad_body)[0]}: 422",
              r.status_code == 422, (r.status_code, r.json()))
    check("wrong types: file not modified",
          alpha_path.read_text(encoding="utf-8") == snapshot)

    # --- 6. workdir validation -------------------------------------------------
    r = patch("alpha", {"name": "Nope", "default_workdir": "relative/path"})
    check("relative workdir: 400 with the core's message",
          r.status_code == 400
          and "absolute path" in (r.json().get("error") or r.json().get("detail") or ""),
          r.json())
    check("relative workdir: name in the same request NOT applied",
          disk().get("name") == "Alpha", disk().get("name"))
    r = patch("alpha", {"default_workdir": str(tmp / "does-not-exist")})
    check("missing workdir: 400 existing directory",
          r.status_code == 400
          and "existing directory" in (r.json().get("error") or r.json().get("detail") or ""),
          r.json())
    r = patch("alpha", {"default_workdir": f"  {workdir_b}  "})
    check("workdir whitespace stripped and resolved",
          r.status_code == 200 and r.json()["board"]["default_workdir"] == str(workdir_b.resolve()),
          r.json().get("board", {}).get("default_workdir"))
    home = Path.home()
    r = patch("alpha", {"default_workdir": "~"})
    check("workdir ~ expands to home",
          r.status_code == 200 and r.json()["board"]["default_workdir"] == str(home.resolve()),
          (r.status_code, r.json()))
    r = patch("alpha", {"default_workdir": str(workdir_a)})

    # --- 7. project validation / resolution / mirroring ------------------------
    r = patch("alpha", {"project_id": "no-such-project"})
    check("unknown project: 400 with the core's message",
          r.status_code == 400
          and "does not exist" in (r.json().get("error") or r.json().get("detail") or ""),
          r.json())
    check("unknown project: nothing changed", disk().get("project_id") is None)

    # Clear first, then bind by id with workdir OMITTED -> primary_path mirrored.
    r = patch("alpha", {"project_id": ""})
    check("project cleared before bind", r.status_code == 200 and r.json()["board"]["project_id"] is None)
    r = patch("alpha", {"project_id": "p_one"})
    b = r.json().get("board", {})
    check("bind by id: resolves id, mirrors primary_path into workdir",
          r.status_code == 200 and b.get("project_id") == "p_one"
          and b.get("default_workdir") == str(project_dir)
          and b.get("project_name") == "Proj One", b)

    # Explicit workdir alongside a project: mirroring must NOT overwrite it.
    r = patch("alpha", {"project_id": "proj-one", "default_workdir": str(workdir_b)})
    b = r.json().get("board", {})
    check("bind + explicit workdir: explicit value wins, no mirroring",
          r.status_code == 200 and b.get("project_id") == "p_one"
          and b.get("default_workdir") == str(workdir_b.resolve()), b)

    # Explicit "" workdir alongside a project: stays empty, no mirroring.
    r = patch("alpha", {"project_id": "p_one", "default_workdir": ""})
    b = r.json().get("board", {})
    check("bind + explicit '' workdir: nothing mirrored",
          r.status_code == 200 and b.get("project_id") == "p_one"
          and b.get("default_workdir") is None, b)

    # Clearing project_id alone leaves workdir untouched.
    patch("alpha", {"default_workdir": str(workdir_a)})
    r = patch("alpha", {"project_id": "p_one"})
    patch("alpha", {"project_id": "", "default_workdir": str(workdir_a)})
    r = patch("alpha", {"project_id": ""})
    b = r.json().get("board", {})
    check("clear project_id alone: workdir kept",
          r.status_code == 200 and b.get("project_id") is None
          and b.get("default_workdir") == str(workdir_a.resolve()), b)

    # Project without a primary path: binding does not invent a workdir.
    patch("alpha", {"default_workdir": ""})
    r = patch("alpha", {"project_id": "p_bare"})
    b = r.json().get("board", {})
    check("project without primary_path: workdir stays null",
          r.status_code == 200 and b.get("project_id") == "p_bare"
          and b.get("default_workdir") is None, b)

    # Archived project still resolves by id, like the core get_project.
    r = patch("alpha", {"project_id": "p_old"})
    check("archived project resolves as in the core",
          r.status_code == 200 and r.json()["board"]["project_id"] == "p_old", r.json())

    # --- 8. board-level errors -------------------------------------------------
    r = patch("nope", {"name": "x"})
    check("unknown board: 404", r.status_code == 404, (r.status_code, r.json()))
    r = patch("Bad_Slug!", {"name": "x"})
    check("malformed slug: 400", r.status_code == 400, (r.status_code, r.json()))
    r = patch("a" * 65, {"name": "x"})
    check("65-char slug: 400 (core's 1-64 rule)", r.status_code == 400, (r.status_code, r.json()))
    r = patch("old", {"name": "x"})
    check("archived board: 404", r.status_code == 404, (r.status_code, r.json()))

    # --- 9. default board is editable and gets its board.json ------------------
    r = patch("default", {"name": "Default Board", "description": "main"})
    b = r.json().get("board", {})
    check("default board: 200, values returned",
          r.status_code == 200 and b.get("name") == "Default Board"
          and b.get("description") == "main" and b.get("slug") == "default", b)
    default_meta_path = root / "kanban" / "boards" / "default" / "board.json"
    check("default board: board.json created on first write",
          default_meta_path.exists()
          and json.loads(default_meta_path.read_text(encoding="utf-8"))["name"] == "Default Board")
    check("default board: created_at set",
          isinstance(b.get("created_at"), int) and b["created_at"] > 0, b.get("created_at"))

    # --- 10. corrupt metadata is a 500 and is not overwritten ------------------
    corrupt_before = corrupt_path.read_text(encoding="utf-8")
    r = patch("corrupt", {"name": "x"})
    check("corrupt board.json: 500", r.status_code == 500, (r.status_code, r.json()))
    check("corrupt board.json: file not overwritten",
          corrupt_path.read_text(encoding="utf-8") == corrupt_before)

    # --- 11. a board without board.json is unknown (core's identity marker) ----
    (root / "kanban" / "boards" / "stub").mkdir(parents=True, exist_ok=True)
    r = patch("stub", {"name": "x"})
    check("directory without board.json: 404", r.status_code == 404, (r.status_code, r.json()))

    # --- 12. stale derived keys already in board.json are dropped on write -----
    # pins _write_board_meta's meta.pop("db_path", None): the file starts WITH
    # a stale db_path, so the plain "db_path not in saved" check after a
    # write-less test would be vacuous.
    check("stale db_path fixture: key really present before the save",
          json.loads(stale_path.read_text(encoding="utf-8")).get("db_path")
          == "/tmp/stale-should-be-dropped")
    r = patch("stale", {"name": "Stale Fixed"})
    b = r.json().get("board", {})
    saved = disk("stale")
    check("stale db_path: PATCH one field succeeds", r.status_code == 200, (r.status_code, r.json()))
    check("stale db_path: dropped from board.json on save",
          "db_path" not in saved, saved.get("db_path"))
    check("stale db_path: response carries the derived path, not the stale one",
          b.get("db_path") == str(root / "kanban" / "boards" / "stale" / "kanban.db")
          and b.get("db_path") != "/tmp/stale-should-be-dropped", b.get("db_path"))
    check("stale db_path: the requested field is saved",
          saved.get("name") == "Stale Fixed", saved.get("name"))
    check("stale db_path: no temp files left in the board dir",
          sorted(p.name for p in stale_path.parent.iterdir()) == ["board.json"],
          sorted(p.name for p in stale_path.parent.iterdir()))

    failed = [n for n, ok in RESULTS if not ok]
    print(f"\n=== {len(RESULTS) - len(failed)}/{len(RESULTS)} checks passed ===")
    if failed:
        print("FAILED: " + "; ".join(failed))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
