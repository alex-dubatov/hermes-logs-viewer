#!/usr/bin/env python3
"""Tests for ``POST /boards/{slug}/archive-done`` — the "Done -> Archive" button.

The board panel archives every card of the selected board whose status is
exactly ``done`` through this route. What it must do — and must NOT do — is
pinned against real SQLite board databases in a throwaway HERMES_KANBAN_HOME:

  * success: every ``done`` card of the named board becomes ``archived``, its
    claim/worker fields are cleared, an open run (if a forced completion left
    one) is closed, and one ``archived`` event is appended per card;
  * board scoping: other boards keep their ``done`` cards untouched — the
    route opens only the requested board's database;
  * only ``done`` moves: todo / triage / review / ready / running cards of the
    SAME board keep their status, and already-archived cards are not re-evented;
  * empty list: a board with no done cards answers 200 ``archived: 0, ids: []``;
  * idempotent: a second call for the same board answers 0 and adds no events;
  * failures: malformed slug -> 400, unknown board -> 404, missing tasks table
    -> 500, and a mid-transaction error (missing task_events) -> 500 with the
    card left ``done`` (all-or-nothing transaction).

Usage:
  python3 tests/test_archive_done.py
"""

from __future__ import annotations

import importlib.util
import os
import sqlite3
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
PLUGIN_API = HERE.parent / "dashboard" / "plugin_api.py"

RESULTS = []


def check(name, ok, extra: object = ""):
    RESULTS.append((name, bool(ok)))
    print(("PASS " if ok else "FAIL ") + name + (("  — " + str(extra)) if extra else ""))


def load_plugin_api():
    spec = importlib.util.spec_from_file_location("hlv_plugin_api_archive_done", PLUGIN_API)
    if spec is None or spec.loader is None:
        raise ImportError(f"cannot load {PLUGIN_API}")
    module = importlib.util.module_from_spec(spec)
    sys.modules["hlv_plugin_api_archive_done"] = module
    spec.loader.exec_module(module)
    return module


BOARD_SCHEMA = """
CREATE TABLE tasks (
    id                 TEXT PRIMARY KEY,
    title              TEXT NOT NULL,
    status             TEXT NOT NULL,
    priority           INTEGER DEFAULT 0,
    created_at         INTEGER NOT NULL,
    completed_at       INTEGER,
    claim_lock         TEXT,
    claim_expires      INTEGER,
    worker_pid         INTEGER,
    worker_started_at  INTEGER,
    current_run_id     INTEGER
);
CREATE TABLE task_runs (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id       TEXT NOT NULL,
    profile       TEXT,
    status        TEXT,
    outcome       TEXT,
    summary       TEXT,
    ended_at      INTEGER,
    claim_expires INTEGER
);
CREATE TABLE task_events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id    TEXT NOT NULL,
    run_id     INTEGER,
    kind       TEXT NOT NULL,
    payload    TEXT,
    created_at INTEGER NOT NULL
);
"""


def make_board(path: Path, schema: str = BOARD_SCHEMA):
    path.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(path))
    con.executescript(schema)
    con.commit()
    con.close()


def add_task(path: Path, task_id: str, status: str, *, completed_at=None,
             claim_lock=None, worker_pid=None, worker_started_at=None,
             current_run_id=None):
    con = sqlite3.connect(str(path))
    con.row_factory = sqlite3.Row
    con.execute(
        "INSERT INTO tasks (id, title, status, priority, created_at, completed_at, "
        "claim_lock, claim_expires, worker_pid, worker_started_at, current_run_id) "
        "VALUES (?, ?, ?, 0, 1700000000, ?, ?, NULL, ?, ?, ?)",
        (task_id, f"card {task_id}", status, completed_at, claim_lock,
         worker_pid, worker_started_at, current_run_id),
    )
    con.commit()
    con.close()


def add_open_run(path: Path, task_id: str) -> int:
    con = sqlite3.connect(str(path))
    cur = con.execute(
        "INSERT INTO task_runs (task_id, profile, status, outcome, summary, ended_at, claim_expires) "
        "VALUES (?, 'executor', 'running', NULL, NULL, NULL, 1700000999)",
        (task_id,),
    )
    rid = int(cur.lastrowid or 0)
    con.commit()
    con.close()
    return rid


def status_of(path: Path, task_id: str):
    con = sqlite3.connect(str(path))
    con.row_factory = sqlite3.Row
    row = con.execute(
        "SELECT status, claim_lock, claim_expires, worker_pid, worker_started_at, "
        "current_run_id FROM tasks WHERE id = ?", (task_id,),
    ).fetchone()
    con.close()
    return dict(row) if row else None


def archived_event_count(path: Path, task_id: str) -> int:
    con = sqlite3.connect(str(path))
    n = con.execute(
        "SELECT COUNT(*) FROM task_events WHERE task_id = ? AND kind = 'archived'",
        (task_id,),
    ).fetchone()[0]
    con.close()
    return int(n)


def run_state(path: Path, run_id: int):
    con = sqlite3.connect(str(path))
    con.row_factory = sqlite3.Row
    row = con.execute(
        "SELECT status, outcome, ended_at FROM task_runs WHERE id = ?", (run_id,),
    ).fetchone()
    con.close()
    return dict(row) if row else None


def main() -> int:
    api = load_plugin_api()
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    tmp = Path(tempfile.mkdtemp(prefix="hlv-archive-done-"))
    root = tmp / "hermes"
    root.mkdir(parents=True)
    os.environ["HERMES_KANBAN_HOME"] = str(root)

    # --- boards ------------------------------------------------------------
    default_db = root / "kanban.db"
    make_board(default_db)
    add_task(default_db, "t_defdone1", "done", completed_at=1700000100)

    alpha_db = root / "kanban" / "boards" / "alpha" / "kanban.db"
    beta_db = root / "kanban" / "boards" / "beta" / "kanban.db"
    gamma_db = root / "kanban" / "boards" / "gamma" / "kanban.db"
    broken_db = root / "kanban" / "boards" / "broken" / "kanban.db"
    half_db = root / "kanban" / "boards" / "half" / "kanban.db"
    for p in (alpha_db, beta_db, gamma_db):
        make_board(p)

    # alpha: two done + one done with a leaked open run, plus cards that MUST
    # stay put (todo / triage / review / ready / running) and an archived card.
    add_task(alpha_db, "t_a_done1", "done", completed_at=1700000100,
             claim_lock="Alex-U:1", worker_pid=111, worker_started_at="boot:1")
    add_task(alpha_db, "t_a_done2", "done", completed_at=1700000200)
    add_task(alpha_db, "t_a_done3", "done", completed_at=1700000300,
             current_run_id=77)
    run_id = add_open_run(alpha_db, "t_a_done3")
    add_task(alpha_db, "t_a_todo", "todo")
    add_task(alpha_db, "t_a_triage", "triage")
    add_task(alpha_db, "t_a_review", "review")
    add_task(alpha_db, "t_a_ready", "ready")
    add_task(alpha_db, "t_a_running", "running", claim_lock="Alex-U:2")
    add_task(alpha_db, "t_a_oldarch", "archived", completed_at=1700000010)
    con = sqlite3.connect(str(alpha_db))
    con.execute(
        "INSERT INTO task_events (task_id, run_id, kind, payload, created_at) "
        "VALUES ('t_a_oldarch', NULL, 'archived', NULL, 1700000010)"
    )
    con.commit()
    con.close()

    # beta: done cards that another board's call must never touch.
    add_task(beta_db, "t_b_done1", "done", completed_at=1700000400)
    add_task(beta_db, "t_b_done2", "done", completed_at=1700000500)

    # gamma: no done cards at all (empty case).
    add_task(gamma_db, "t_g_todo", "todo")

    # broken: database without a tasks table (query failure -> 500).
    make_board(broken_db, schema="CREATE TABLE not_tasks (id TEXT PRIMARY KEY);")

    # half: tasks exist but task_events does not -> INSERT fails mid-txn and
    # the status flip must roll back (atomicity failure case).
    make_board(half_db, schema="""
CREATE TABLE tasks (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL,
    priority INTEGER DEFAULT 0, created_at INTEGER NOT NULL,
    completed_at INTEGER, claim_lock TEXT, claim_expires INTEGER,
    worker_pid INTEGER, worker_started_at INTEGER, current_run_id INTEGER
);
CREATE TABLE task_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, profile TEXT,
    status TEXT, outcome TEXT, summary TEXT, ended_at INTEGER, claim_expires INTEGER
);
""")
    add_task(half_db, "t_half001", "done", completed_at=1700000600)

    app = FastAPI()
    app.include_router(api.router)
    client = TestClient(app)

    def archive(slug):
        return client.post(f"/boards/{slug}/archive-done")

    # --- 1. success + board scoping + only done moves ----------------------
    r = archive("alpha")
    body = r.json()
    check("alpha: 200 OK", r.status_code == 200, r.status_code)
    check("alpha: ok=true and board echoed", body.get("ok") is True and body.get("board") == "alpha", body)
    check("alpha: archived=3", body.get("archived") == 3, body)
    check("alpha: ids are exactly the three done cards",
          set(body.get("ids") or []) == {"t_a_done1", "t_a_done2", "t_a_done3"}, body.get("ids"))

    for tid in ("t_a_done1", "t_a_done2", "t_a_done3"):
        st = status_of(alpha_db, tid)
        check(f"alpha: {tid} -> archived", st and st["status"] == "archived", st)
        check(f"alpha: {tid} cleared claim/worker fields",
              st and st["claim_lock"] is None and st["claim_expires"] is None and
              st["worker_pid"] is None and st["worker_started_at"] is None and
              st["current_run_id"] is None, st)
        check(f"alpha: {tid} has exactly one archived event",
              archived_event_count(alpha_db, tid) == 1, archived_event_count(alpha_db, tid))

    rs = run_state(alpha_db, run_id)
    check("alpha: open run of done card closed as reclaimed",
          rs and rs["outcome"] == "reclaimed" and rs["ended_at"] is not None, rs)

    for tid, want in (("t_a_todo", "todo"), ("t_a_triage", "triage"),
                      ("t_a_review", "review"), ("t_a_ready", "ready"),
                      ("t_a_running", "running"), ("t_a_oldarch", "archived")):
        st = status_of(alpha_db, tid)
        check(f"alpha: {tid} stays {want}", st and st["status"] == want, st)
    check("alpha: already-archived card got no second event",
          archived_event_count(alpha_db, "t_a_oldarch") == 1,
          archived_event_count(alpha_db, "t_a_oldarch"))

    check("beta: done cards untouched by alpha call",
          status_of(beta_db, "t_b_done1")["status"] == "done" and
          status_of(beta_db, "t_b_done2")["status"] == "done")
    check("default: done card untouched by alpha call",
          status_of(default_db, "t_defdone1")["status"] == "done")

    # --- 2. idempotent repeat ---------------------------------------------
    r2 = archive("alpha")
    b2 = r2.json()
    check("alpha repeat: 200 with archived=0 and empty ids",
          r2.status_code == 200 and b2.get("archived") == 0 and b2.get("ids") == [], b2)
    check("alpha repeat: no duplicate archived events",
          archived_event_count(alpha_db, "t_a_done1") == 1 and
          archived_event_count(alpha_db, "t_a_done2") == 1 and
          archived_event_count(alpha_db, "t_a_done3") == 1)

    # --- 3. the same route on another board (scope is per slug) -----------
    rb = archive("beta")
    bb = rb.json()
    check("beta: archives only its own done cards",
          rb.status_code == 200 and bb.get("archived") == 2 and
          set(bb.get("ids") or []) == {"t_b_done1", "t_b_done2"}, bb)
    check("beta: its done cards are now archived",
          status_of(beta_db, "t_b_done1")["status"] == "archived" and
          status_of(beta_db, "t_b_done2")["status"] == "archived")

    # --- 4. empty list -----------------------------------------------------
    rg = archive("gamma")
    bg = rg.json()
    check("gamma (no done cards): 200, archived=0, ids=[]",
          rg.status_code == 200 and bg.get("archived") == 0 and bg.get("ids") == [], bg)
    check("gamma: its todo card untouched", status_of(gamma_db, "t_g_todo")["status"] == "todo")

    # --- 5. default board works too ---------------------------------------
    rd = archive("default")
    bd = rd.json()
    check("default: archives its done card",
          rd.status_code == 200 and bd.get("archived") == 1 and
          bd.get("ids") == ["t_defdone1"], bd)
    check("default: done card is archived",
          status_of(default_db, "t_defdone1")["status"] == "archived")

    # --- 6. failure cases --------------------------------------------------
    r_bad = archive("Bad_Slug!")
    check("malformed slug -> 400", r_bad.status_code == 400, r_bad.status_code)

    r_missing = archive("no-such-board")
    check("unknown board -> 404", r_missing.status_code == 404, r_missing.status_code)

    r_broken = archive("broken")
    check("DB without tasks table -> 500", r_broken.status_code == 500, r_broken.status_code)
    check("  error names the write failure",
          "write failed" in (r_broken.json().get("error") or ""), r_broken.json())

    r_half = archive("half")
    check("mid-transaction DB error -> 500", r_half.status_code == 500, r_half.status_code)
    check("  failed transaction rolled back: card stays done",
          status_of(half_db, "t_half001")["status"] == "done",
          status_of(half_db, "t_half001"))

    # --- 7. no board selected: POST /archive-done --------------------------
    # «Done -> Archive» on the merged (no board) view archives done cards on
    # EVERY board in one call. The per-board route above is untouched; this
    # section walks a fresh HERMES_KANBAN_HOME so the broken/half boards of the
    # earlier sections do not interfere.
    def archive_all():
        return client.post("/archive-done")

    root_all = tmp / "hermes-all"
    root_all.mkdir()
    os.environ["HERMES_KANBAN_HOME"] = str(root_all)

    all_default_db = root_all / "kanban.db"
    all_alpha_db = root_all / "kanban" / "boards" / "alpha" / "kanban.db"
    all_beta_db = root_all / "kanban" / "boards" / "beta" / "kanban.db"
    all_empty_db = root_all / "kanban" / "boards" / "empty" / "kanban.db"
    for p in (all_default_db, all_alpha_db, all_beta_db, all_empty_db):
        make_board(p)

    add_task(all_default_db, "t_all_done1", "done", completed_at=1700000100,
             claim_lock="Alex-U:9", worker_pid=222, worker_started_at="boot:9")
    add_task(all_default_db, "t_all_todo", "todo")
    add_task(all_default_db, "t_all_oldarch", "archived", completed_at=1700000001)
    con = sqlite3.connect(str(all_default_db))
    con.execute(
        "INSERT INTO task_events (task_id, run_id, kind, payload, created_at) "
        "VALUES ('t_all_oldarch', NULL, 'archived', NULL, 1700000001)"
    )
    con.commit()
    con.close()

    add_task(all_alpha_db, "t_al_done1", "done", completed_at=1700000200,
             current_run_id=88)
    add_task(all_alpha_db, "t_al_done2", "done", completed_at=1700000150)
    add_task(all_alpha_db, "t_al_ready", "ready")
    al_run_id = add_open_run(all_alpha_db, "t_al_done1")

    add_task(all_beta_db, "t_be_done1", "done", completed_at=1700000300)
    add_task(all_beta_db, "t_be_review", "review")
    add_task(all_beta_db, "t_be_blocked", "blocked")

    add_task(all_empty_db, "t_em_todo", "todo")

    r_all = archive_all()
    body_all = r_all.json()
    check("all boards: 200 OK", r_all.status_code == 200, r_all.status_code)
    check("all boards: ok=true, board=null",
          body_all.get("ok") is True and body_all.get("board") is None, body_all)
    check("all boards: boards lists every board consulted",
          body_all.get("boards") == ["default", "alpha", "beta", "empty"],
          body_all.get("boards"))
    check("all boards: archived=4 across the three boards with done cards",
          body_all.get("archived") == 4, body_all)
    check("all boards: ids are exactly the four done cards in board order",
          body_all.get("ids") == [
              "t_all_done1", "t_al_done2", "t_al_done1", "t_be_done1"],
          body_all.get("ids"))
    check("all boards: by_board names only boards that had done cards",
          body_all.get("by_board") == {
              "default": ["t_all_done1"],
              "alpha": ["t_al_done2", "t_al_done1"],
              "beta": ["t_be_done1"],
          }, body_all.get("by_board"))

    for path, tid in ((all_default_db, "t_all_done1"),
                      (all_alpha_db, "t_al_done1"),
                      (all_alpha_db, "t_al_done2"),
                      (all_beta_db, "t_be_done1")):
        st = status_of(path, tid)
        check(f"all boards: {tid} -> archived", st and st["status"] == "archived", st)
        check(f"all boards: {tid} cleared claim/worker fields",
              st and st["claim_lock"] is None and st["claim_expires"] is None and
              st["worker_pid"] is None and st["worker_started_at"] is None and
              st["current_run_id"] is None, st)
        check(f"all boards: {tid} has exactly one archived event",
              archived_event_count(path, tid) == 1,
              archived_event_count(path, tid))
    rs_al = run_state(all_alpha_db, al_run_id)
    check("all boards: open run of archived card closed as reclaimed",
          rs_al and rs_al["outcome"] == "reclaimed" and rs_al["ended_at"] is not None,
          rs_al)

    for path, tid, want in (
            (all_default_db, "t_all_todo", "todo"),
            (all_default_db, "t_all_oldarch", "archived"),
            (all_alpha_db, "t_al_ready", "ready"),
            (all_beta_db, "t_be_review", "review"),
            (all_beta_db, "t_be_blocked", "blocked"),
            (all_empty_db, "t_em_todo", "todo")):
        st = status_of(path, tid)
        check(f"all boards: {tid} stays {want}", st and st["status"] == want, st)
    check("all boards: already-archived card got no second event",
          archived_event_count(all_default_db, "t_all_oldarch") == 1,
          archived_event_count(all_default_db, "t_all_oldarch"))

    r_all2 = archive_all()
    b_all2 = r_all2.json()
    check("all boards repeat: 200 with archived=0, ids=[], by_board={}",
          r_all2.status_code == 200 and b_all2.get("archived") == 0 and
          b_all2.get("ids") == [] and b_all2.get("by_board") == {}, b_all2)
    check("all boards repeat: no duplicate archived events",
          archived_event_count(all_default_db, "t_all_done1") == 1 and
          archived_event_count(all_alpha_db, "t_al_done1") == 1 and
          archived_event_count(all_beta_db, "t_be_done1") == 1)

    # A malformed board (no tasks table) anywhere makes the WHOLE call fail
    # and rolls the already-updated boards back: no half-archived state.
    root_fail = tmp / "hermes-all-fail"
    fail_alpha_db = root_fail / "kanban" / "boards" / "alpha" / "kanban.db"
    fail_broken_db = root_fail / "kanban" / "boards" / "broken" / "kanban.db"
    make_board(fail_alpha_db)
    make_board(fail_broken_db, schema="CREATE TABLE not_tasks (id TEXT PRIMARY KEY);")
    add_task(fail_alpha_db, "t_fa_done1", "done", completed_at=1700000100)
    os.environ["HERMES_KANBAN_HOME"] = str(root_fail)
    r_fail = archive_all()
    check("all boards with one broken DB -> 500", r_fail.status_code == 500, r_fail.status_code)
    check("  error names the write failure",
          "write failed" in (r_fail.json().get("error") or ""), r_fail.json())
    check("  healthy board rolled back: its card stays done",
          status_of(fail_alpha_db, "t_fa_done1")["status"] == "done",
          status_of(fail_alpha_db, "t_fa_done1"))
    check("  healthy board got no archived event",
          archived_event_count(fail_alpha_db, "t_fa_done1") == 0,
          archived_event_count(fail_alpha_db, "t_fa_done1"))

    # No boards at all: an ordinary empty answer, not an error.
    root_none = tmp / "hermes-all-empty"
    root_none.mkdir()
    os.environ["HERMES_KANBAN_HOME"] = str(root_none)
    r_none = archive_all()
    b_none = r_none.json()
    check("no boards at all: 200 with archived=0, ids=[], by_board={}",
          r_none.status_code == 200 and b_none.get("ok") is True and
          b_none.get("archived") == 0 and b_none.get("ids") == [] and
          b_none.get("by_board") == {} and b_none.get("boards") == [], b_none)

    # The per-board route still scopes to one board from this same home.
    root_scope = tmp / "hermes-scope"
    sc_a = root_scope / "kanban" / "boards" / "alpha" / "kanban.db"
    sc_b = root_scope / "kanban" / "boards" / "beta" / "kanban.db"
    make_board(sc_a)
    make_board(sc_b)
    add_task(sc_a, "t_sc_a_done", "done", completed_at=1700000100)
    add_task(sc_b, "t_sc_b_done", "done", completed_at=1700000200)
    os.environ["HERMES_KANBAN_HOME"] = str(root_scope)
    r_sc = archive("alpha")
    b_sc = r_sc.json()
    check("per-board route still archives only the named board",
          r_sc.status_code == 200 and b_sc.get("archived") == 1 and
          b_sc.get("ids") == ["t_sc_a_done"] and
          status_of(sc_a, "t_sc_a_done")["status"] == "archived" and
          status_of(sc_b, "t_sc_b_done")["status"] == "done", b_sc)

    failed = [n for n, ok in RESULTS if not ok]
    print(f"\n=== {len(RESULTS) - len(failed)}/{len(RESULTS)} checks passed ===")
    if failed:
        print("FAILED: " + "; ".join(failed))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
