import os
import urllib.request, urllib.parse, http.cookiejar, json, sys

BASE = os.environ.get("KOD_BASE", "http://127.0.0.1:8811")
cj = http.cookiejar.CookieJar()
op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))

def rq(method, path, data=None, form=False):
    body = None
    h = {}
    if data is not None:
        if form:
            body = urllib.parse.urlencode(data).encode()
            h["Content-Type"] = "application/x-www-form-urlencoded"
        else:
            body = json.dumps(data).encode()
            h["Content-Type"] = "application/json"
    r = urllib.request.Request(BASE + path, data=body, method=method, headers=h)
    try:
        with op.open(r, timeout=30) as resp:
            return resp.status, dict(resp.headers), resp.read()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read()

def check(name, cond, extra=""):
    print(("PASS " if cond else "FAIL ") + name + ((" | " + str(extra)[:200]) if extra else ""))
    if not cond:
        raise SystemExit(1)

rq("GET", "/index.php?user/index/index")
rq("POST", "/index.php?user/index/loginSubmit", {"name": "admin", "password": "admin123"}, form=True)
token = next((c.value for c in cj if c.name == "CSRF_TOKEN"), "")
check("login", bool(token))

st, h, b = rq("GET", "/index.php?plugin/adminer/index")
check("adminer page html", st == 200 and b"<!doctype html" in b.lower(), st)

def post_json(action, params, data):
    q = urllib.parse.urlencode({**params, "CSRF_TOKEN": token})
    return rq("POST", "/index.php?plugin/adminer/" + action + "&" + q, data)

st, h, b = post_json("tables", {}, {})
j = json.loads(b.decode())
check("adminer tables", st == 200 and j.get("code") is True and any(x.get("name") == "users" for x in j.get("data", [])), j.get("code"))

st, h, b = post_json("info", {}, {})
j = json.loads(b.decode())
check("adminer info", st == 200 and j.get("code") is True and "counts" in j.get("data", {}), j.get("code"))

st, h, b = post_json("structure", {"table": "users"}, {})
j = json.loads(b.decode())
cols = [x.get("name") for x in j.get("data", {}).get("columns", [])]
check("adminer structure", st == 200 and j.get("code") is True and "id" in cols and "username" in cols, cols)

st, h, b = post_json("query", {}, {"sql": "SELECT 1 AS one"})
j = json.loads(b.decode())
rows = j.get("data", {}).get("results", [{}])[0].get("rows", [])
check("adminer query", st == 200 and j.get("code") is True and rows and rows[0].get("one") == 1, rows)

st, h, b = post_json("export", {"table": "users", "format": "sql"}, {})
check("adminer export", st == 200 and b.startswith(b"-- MinelibsBox Adminer") and b"CREATE TABLE" in b, (st, len(b)))

# repair: 只测只读/探测型命令, 不带 done 参数, 避免修改数据
def post_repair(action, data):
    q = urllib.parse.urlencode({"CSRF_TOKEN": token})
    body = urllib.parse.urlencode({**data, "CSRF_TOKEN": token}).encode()
    r = urllib.request.Request(BASE + "/index.php?admin/repair/" + action + "&" + q, data=body, method="POST", headers={"Content-Type": "application/x-www-form-urlencoded"})
    try:
        with op.open(r, timeout=30) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()

st, b = post_repair("listFileNotExists", {})
check("repair listFileNotExists", st == 200 and b"</div>" in b, (st, len(b)))

st, b = post_repair("clearUserRecycle", {"limit": "999999"})
check("repair clearUserRecycle dry-run", st == 200 and b"</div>" in b or b"debug" in b, (st, len(b)))

print("ADMINER REPAIR SMOKE OK")
