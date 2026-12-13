#!/usr/bin/env python3
"""End-to-end check of project workspaces against a running Runverse (Docker Compose with workspaces on).

Creates a PHP project, starts it, works with its files, runs its dev server and opens the preview, uses a
terminal, then adds each database engine (SQLite, PostgreSQL, MariaDB, Redis, MongoDB), uses it and removes
it, and finally deletes the project. Needs sign-in off (RUNVERSE_AUTH=false) and `pip install websockets`.

Usage: python3 scripts/ci/e2e.py [base-url]   (default http://localhost:8085)
"""
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

from websockets.sync.client import connect

BASE = (sys.argv[1] if len(sys.argv) > 1 else "http://localhost:8085").rstrip("/")
HOST = urllib.parse.urlsplit(BASE)
TOKEN = None
step_started = time.time()


def step(name):
    global step_started
    print(f"\n== {name}", flush=True)
    step_started = time.time()


def ok(msg):
    print(f"✓ {msg} ({time.time() - step_started:.1f}s)", flush=True)


class Fail(Exception):
    pass


def check(cond, msg):
    if not cond:
        raise Fail(msg)


def call(method, path, body=None, raw=None, headers=None, expect=(200, 201, 202, 204), host=None, parse=True):
    """One request; waits and retries on 429 (the fair-sharing buckets), fails on any other unexpected status."""
    h = dict(headers or {})
    if TOKEN:
        h["x-workspace-token"] = TOKEN
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        h["content-type"] = "application/json"
    elif raw is not None:
        data = raw
        h["content-type"] = "application/octet-stream"
    if host:
        h["host"] = host
    for _ in range(20):
        req = urllib.request.Request(BASE + path, data=data, method=method, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=180) as r:
                status, text = r.status, r.read()
        except urllib.error.HTTPError as e:
            status, text = e.code, e.read()
        if status == 429:
            wait = 5
            try:
                wait = max(1, min(60, int(json.loads(text).get("retryAfter", 5))))
            except Exception:
                pass
            print(f"  (429 on {method} {path}, waiting {wait}s)", flush=True)
            time.sleep(wait)
            continue
        break
    if status not in expect:
        raise Fail(f"{method} {path} -> {status}: {text[:500]!r}")
    if not parse:
        return status, text
    if status == 204 or not text:
        return None
    try:
        return json.loads(text)
    except ValueError:
        return text


def wait_for(what, fn, timeout=300, every=3):
    end = time.time() + timeout
    last = None
    while time.time() < end:
        last = fn()
        if last:
            return last
        time.sleep(every)
    raise Fail(f"timed out waiting for {what} (last: {last!r})")


def main():
    global TOKEN

    step("API reachable")
    wait_for("/api/health", lambda: call("GET", "/api/health", expect=(200, 502, 503, 504)) == {"ok": True}, 180)
    ok("health")
    tpl = call("GET", "/api/workspaces/templates")
    check(tpl["enabled"] is True, f"workspaces are off: {tpl}")
    check(any(t["id"] == "php" for t in tpl["templates"]), "no php template")
    ok("workspaces on, php template listed")

    step("Create and start a PHP project")
    created = call("POST", "/api/workspaces", {"template": "php", "expiresIn": "1d"})
    ws, TOKEN = created["id"], created["deleteToken"]
    print(f"  project {ws}")
    info = call("GET", f"/api/workspaces/{ws}")
    check(info["owner"] is True and info["template"]["id"] == "php", f"info: {info}")
    ok("created")
    r = call("POST", f"/api/workspaces/{ws}/start")
    print(f"  start: {r}")
    wait_for("the project to run", lambda: call("GET", f"/api/workspaces/{ws}")["running"], 300)
    ok("running")

    step("Files")
    tree = call("GET", f"/api/workspaces/{ws}/tree?path=")
    names = [e["name"] for e in tree["entries"]]
    check("index.php" in names, f"tree: {names}")
    call("POST", f"/api/workspaces/{ws}/fs", {"op": "mkdir", "path": "notes"})
    call("PUT", f"/api/workspaces/{ws}/file?path=notes/hello.txt", raw=b"hello from ci\n")
    f = call("GET", f"/api/workspaces/{ws}/file?path=notes/hello.txt")
    check(f["content"] == "hello from ci\n" and f["binary"] is False, f"file: {f}")
    call("POST", f"/api/workspaces/{ws}/fs", {"op": "move", "path": "notes/hello.txt", "to": "notes/moved.txt"})
    names = [e["name"] for e in call("GET", f"/api/workspaces/{ws}/tree?path=notes")["entries"]]
    check(names == ["moved.txt"], f"after move: {names}")
    status, body = call("GET", f"/api/workspaces/{ws}/zip?path=", parse=False)
    check(body[:2] == b"PK", "zip does not start with PK")
    call("POST", f"/api/workspaces/{ws}/fs", {"op": "delete", "path": "notes"})
    names = [e["name"] for e in call("GET", f"/api/workspaces/{ws}/tree?path=")["entries"]]
    check("notes" not in names, f"after delete: {names}")
    ok("write, read, move, zip, delete")

    step("Dev server and preview")
    dev = call("GET", f"/api/workspaces/{ws}/dev")
    print(f"  dev: {dev}")
    call("PUT", f"/api/workspaces/{ws}/file?path=index.php", raw=b"<?php echo 'Hello from the preview ' . (6 * 7);\n")
    r = call("POST", f"/api/workspaces/{ws}/dev/start")
    print(f"  dev start: {r}")
    wait_for("port 8080", lambda: 8080 in call("GET", f"/api/workspaces/{ws}/ports")["ports"], 120)
    preview_host = f"rv-{ws}-8080.ci.test"

    def preview():
        status, body = call("GET", "/", host=preview_host, expect=(200, 502, 503, 504), parse=False)
        return status == 200 and b"Hello from the preview 42" in body and body

    wait_for("the preview", preview, 120)
    ok("preview answers through the proxy")

    step("Terminal")
    ws_url = f"ws://{HOST.netloc}/api/workspaces/{ws}/terminal?token={urllib.parse.quote(TOKEN)}&cols=80&rows=24"
    with connect(ws_url, open_timeout=60, max_size=None) as sock:
        first = json.loads(sock.recv(timeout=60))
        check(first.get("type") == "session", f"first frame: {first}")
        sock.send(b"echo rv-$((6*7))\r")
        out = b""
        end = time.time() + 60
        while b"rv-42" not in out and time.time() < end:
            m = sock.recv(timeout=60)
            if isinstance(m, bytes):
                out += m
        check(b"rv-42" in out, f"terminal output: {out[-500:]!r}")
        sock.send(json.dumps({"type": "close"}))
    ok("shell echoes")

    step("Databases")
    db = f"/api/ws/{ws}/db"
    ov = call("GET", db)
    check(ov["docker"] is True, f"overview: {ov}")

    def status_of(engine):
        for e in call("GET", db)["engines"]:
            if e["engine"] == engine:
                if e["status"] == "error":
                    raise Fail(f"{engine} failed: {e.get('error')}")
                return e["status"] == "running" and e
        return None

    def sql(engine, dbname, text):
        r = call("POST", f"{db}/{engine}/query", {"db": dbname, "sql": text, "limit": 100})
        check(r["error"] is None, f"{engine} query error: {r['error']}")
        return r["results"]

    def first_query(engine, dbname):
        # A server can report running a moment before it takes connections.
        last = None
        for _ in range(20):
            r = call("POST", f"{db}/{engine}/query", {"db": dbname, "sql": "SELECT 1 AS one", "limit": 1}, expect=(200, 400, 500, 502, 503))
            if isinstance(r, dict) and r.get("error") is None and r.get("results"):
                return
            last = r
            time.sleep(3)
        raise Fail(f"{engine} never answered: {last}")

    for engine in ("sqlite", "postgres", "mariadb"):
        call("POST", f"{db}/{engine}", {})
        entry = wait_for(f"{engine} to run", lambda: status_of(engine), 400, 5)
        dbname = "" if engine == "sqlite" else entry["info"]["database"]
        print(f"  {engine} database: {dbname or 'database.sqlite'}")
        first_query(engine, dbname)
        res = sql(engine, dbname, "CREATE TABLE ci_t (a INT); INSERT INTO ci_t VALUES (1), (2); SELECT SUM(a) AS s FROM ci_t;")
        got = res[-1]["rows"][0][0]
        check(str(got) == "3", f"{engine} sum: {res[-1]}")
        schema = call("GET", f"{db}/{engine}/schema?db={dbname}")
        check(any(t["name"] == "ci_t" for t in schema["tables"]), f"{engine} schema: {schema}")
        call("POST", f"{db}/{engine}/mock", {"db": dbname, "table": "ci_t", "collection": "ci_t", "count": 5})
        rows = call("GET", f"{db}/{engine}/rows?db={dbname}&table=ci_t&page=0&size=50")
        check(rows["total"] == 7, f"{engine} rows after mock: {rows['total']}")
        if engine != "sqlite":
            call("GET", f"{db}/{engine}/usage")
            call("POST", f"{db}/{engine}/stop", {})
        call("DELETE", f"{db}/{engine}", {"confirm": engine})
        ok(f"{engine}: query, schema, mock rows, remove")

    call("POST", f"{db}/redis", {})
    wait_for("redis to run", lambda: status_of("redis"), 400, 5)
    r = call("POST", f"{db}/redis/command", {"db": 0, "command": "SET ci:key hello"})
    print(f"  redis SET: {r['reply']}")
    v = call("GET", f"{db}/redis/key?db=0&key=ci%3Akey")
    check(v["value"] == "hello" and v["type"] == "string", f"redis key: {v}")
    call("POST", f"{db}/redis/stop", {})
    call("DELETE", f"{db}/redis", {"confirm": "redis"})
    ok("redis: command, key, remove")

    call("POST", f"{db}/mongo", {})
    wait_for("mongo to run", lambda: status_of("mongo"), 400, 5)
    call("POST", f"{db}/mongo/docs", {"db": "app", "collection": "ci", "document": '{"a": 1, "name": "ci"}'})
    found = call("POST", f"{db}/mongo/find", {"db": "app", "collection": "ci", "limit": 10, "skip": 0})
    check(found["total"] == 1 and found["documents"][0]["name"] == "ci", f"mongo find: {found}")
    call("POST", f"{db}/mongo/stop", {})
    call("DELETE", f"{db}/mongo", {"confirm": "mongo"})
    ok("mongo: insert, find, remove")

    step("Stop and delete the project")
    call("POST", f"/api/workspaces/{ws}/stop")
    wait_for("the project to stop", lambda: not call("GET", f"/api/workspaces/{ws}")["running"], 120)
    call("DELETE", f"/api/workspaces/{ws}")
    call("GET", f"/api/workspaces/{ws}", expect=(404,))
    ok("stopped and deleted")
    print("\nAll end-to-end checks passed.")


if __name__ == "__main__":
    try:
        main()
    except Fail as e:
        print(f"✗ {e}", flush=True)
        sys.exit(1)
