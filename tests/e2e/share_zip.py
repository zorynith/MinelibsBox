import os
import urllib.request, urllib.parse, http.cookiejar, json, io, zipfile, uuid, sys

BASE = os.environ.get("KOD_BASE", "http://127.0.0.1:8811")
cj = http.cookiejar.CookieJar()
op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))

def check(name, cond, extra=""):
    print(("PASS " if cond else "FAIL ") + name + ((" | " + str(extra)[:200]) if extra else ""))
    if not cond:
        raise SystemExit(1)

def req(method, path, data=None, headers=None, raw_body=False, opener=None):
    o = opener or op
    body = None
    h = dict(headers or {})
    if data is not None and not raw_body:
        body = urllib.parse.urlencode(data).encode()
        h.setdefault("Content-Type", "application/x-www-form-urlencoded")
    elif data is not None:
        body = data
    r = urllib.request.Request(BASE + path, data=body, method=method, headers=h)
    try:
        with o.open(r, timeout=30) as resp:
            return resp.status, dict(resp.headers), resp.read()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read()

req("GET", "/index.php?user/index/index")
req("POST", "/index.php?user/index/loginSubmit", {"name": "admin", "password": "admin123"})
token = next((c.value for c in cj if c.name == "CSRF_TOKEN"), "")
check("login", bool(token))

def post(action, data=None):
    st, h, b = req("POST", "/index.php?" + action + "&CSRF_TOKEN=" + urllib.parse.quote(token), {**(data or {}), "CSRF_TOKEN": token})
    try:
        return st, json.loads(b.decode())
    except Exception:
        return st, {"raw": b[:200].decode("utf-8", "replace")}

anon_op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
def anon(action, params):
    body = urllib.parse.urlencode(params).encode()
    r = urllib.request.Request(BASE + "/index.php?" + action, data=body, method="POST", headers={"Content-Type": "application/x-www-form-urlencoded"})
    try:
        with anon_op.open(r, timeout=30) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()

root = "{source:home}/e2e_share_zip/"
zname = "archive.zip"
share_id = None
try:
    post("explorer/index/pathDelete", {"path": root + zname, "shiftDelete": "1"})
    post("explorer/index/pathDelete", {"path": root, "shiftDelete": "1"})
    st, j = post("explorer/index/mkdir", {"path": root})
    check("mkdir", j.get("code") is True, j)

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("docs/", "")
        z.writestr("hello.txt", "hello-from-zip")
        z.writestr("dir/data.bin", b"\x00\x01\x02abc")
    zbytes = buf.getvalue()
    boundary = "----e2e" + uuid.uuid4().hex
    parts = []
    def field(n, v):
        parts.append(f"--{boundary}\r\nContent-Disposition: form-data; name=\"{n}\"\r\n\r\n{v}\r\n".encode())
    field("path", root)
    field("name", zname)
    field("size", str(len(zbytes)))
    field("chunks", "1")
    parts.append(f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{zname}\"\r\nContent-Type: application/zip\r\n\r\n".encode() + zbytes + b"\r\n")
    parts.append(f"--{boundary}--\r\n".encode())
    st, h, b = req("POST", "/index.php?explorer/upload/fileUpload&CSRF_TOKEN=" + urllib.parse.quote(token), b"".join(parts),
                   headers={"Content-Type": "multipart/form-data; boundary=" + boundary}, raw_body=True)
    check("upload zip", st == 200 and json.loads(b.decode()).get("code") is True, b[:120])

    st, j = post("explorer/userShare/add", {"path": root + zname, "isLink": "1"})
    check("create link share", j.get("code") is True, j)
    data = j.get("data", {})
    shash = data.get("shareHash")
    share_id = data.get("shareID")
    check("share hash present", bool(shash), data)

    st, b = anon("explorer/share/get", {"shareID": shash})
    jg = json.loads(b.decode())
    check("anonymous share get", st == 200 and jg.get("code") == 1, jg)

    zip_path = "{shareItemLink:%s}" % shash
    st, b = anon("explorer/share/unzipList", {"shareID": shash, "path": zip_path})
    jl = json.loads(b.decode())
    entries = jl.get("data", [])
    check("share unzipList", st == 200 and jl.get("code") is True and any(e.get("filename") == "hello.txt" for e in entries), entries)
    idx = next(e["index"] for e in entries if e.get("filename") == "hello.txt")
    index_param = urllib.parse.quote(json.dumps([{"index": idx, "name": "/hello.txt"}]))
    inner = "?path=%s&index=%s&name=%s" % (urllib.parse.quote(zip_path), index_param, urllib.parse.quote("/hello.txt"))
    st, b = anon("explorer/share/fileGet", {"shareID": shash, "path": inner})
    ji = json.loads(b.decode())
    content = ji.get("data", {}).get("content") if isinstance(ji.get("data"), dict) else None
    check("share zip inner fileGet", st == 200 and ji.get("code") is True and content == "hello-from-zip", ji)
finally:
    if share_id is not None:
        post("explorer/userShare/del", {"dataArr": json.dumps([share_id])})
    post("explorer/index/pathDelete", {"path": root + zname, "shiftDelete": "1"})
    post("explorer/index/pathDelete", {"path": root, "shiftDelete": "1"})

print("SHARE ZIP SMOKE OK")
