import os
import urllib.request, urllib.parse, http.cookiejar, json, sys, base64

BASE = os.environ.get("KOD_BASE", "http://127.0.0.1:8811")
cj = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))

def new_opener():
    c = http.cookiejar.CookieJar()
    return urllib.request.build_opener(urllib.request.HTTPCookieProcessor(c)), c

def request_with(op, method, path, data=None, headers=None, timeout=30):
    body = None
    h = dict(headers or {})
    if data is not None:
        body = urllib.parse.urlencode(data).encode("utf-8")
        h.setdefault("Content-Type", "application/x-www-form-urlencoded")
    r = urllib.request.Request(BASE + path, data=body, method=method, headers=h)
    try:
        with op.open(r, timeout=timeout) as resp:
            return resp.status, dict(resp.headers), resp.read()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read()

def req(method, path, data=None, headers=None):
    return request_with(opener, method, path, data, headers)

def csrf_from(jar):
    for c in jar:
        if c.name == "CSRF_TOKEN":
            return c.value
    return ""

def token_now():
    return csrf_from(cj)

def check(name, cond, extra=""):
    print(("PASS " if cond else "FAIL ") + name + ((" | " + str(extra)) if extra else ""))
    if not cond:
        raise SystemExit(1)

def post_api(action, data=None, raw=False):
    tok = token_now()
    q = urllib.parse.quote(tok)
    st, h, b = req("POST", "/index.php?" + action + "&CSRF_TOKEN=" + q, {**(data or {}), "CSRF_TOKEN": tok})
    if raw:
        return st, h, b
    try:
        j = json.loads(b.decode("utf-8"))
    except Exception:
        j = {"raw": b[:300].decode("utf-8", "replace")}
    return st, j

def get_api(action, params=None, raw=False):
    path = "/index.php?" + action
    if params:
        path += "&" + urllib.parse.urlencode(params)
    st, h, b = req("GET", path)
    if raw:
        return st, h, b
    try:
        j = json.loads(b.decode("utf-8"))
    except Exception:
        j = {"raw": b[:300].decode("utf-8", "replace")}
    return st, j

def list_path(path, **extra):
    st, j = post_api("explorer/list/path", {"path": path, **extra})
    return st, j

# ---- auth ----
st, h, b = req("GET", "/index.php?user/index/index")
check("GET index", st == 200 and b)
check("CSRF cookie", bool(csrf_from(cj)))
st, h, b = req("POST", "/index.php?user/index/loginSubmit", {"name": "admin", "password": "admin123"})
j = json.loads(b.decode("utf-8"))
check("login", st == 200 and j.get("code") is True, j)
check("session cookie", any(c.name == "kod_session" for c in cj))

# ---- cleanup leftovers ----
root_dir = "{source:home}/smoke_full/"
target_dir = "{source:home}/smoke_full_target/"
f_edit = root_dir + "edited.txt"
f_copy = target_dir + "edited.txt"
f_renamed = target_dir + "renamed.txt"
f_share = root_dir + "share.txt"
f_png = root_dir + "pic.png"
f_pdf = root_dir + "doc.pdf"
for p in [f_edit, f_share, f_png, f_pdf, root_dir, f_copy, f_renamed, target_dir]:
    try:
        post_api("explorer/index/pathDelete", {"path": p, "shiftDelete": "1"})
    except Exception:
        pass

# ---- basic file ops ----
st, j = post_api("explorer/index/mkdir", {"path": root_dir}); check("mkdir root", j.get("code") is True, j)
st, j = post_api("explorer/index/mkdir", {"path": target_dir}); check("mkdir target", j.get("code") is True, j)
st, j = post_api("explorer/index/mkfile", {"path": f_edit, "content": "version-one"}); check("mkfile edited", j.get("code") is True, j)
st, j = post_api("explorer/index/mkfile", {"path": f_share, "content": "share-data"}); check("mkfile share", j.get("code") is True, j)
st, j = post_api("explorer/index/mkfile", {"path": f_png, "content": "fake-png"}); check("mkfile png", j.get("code") is True, j)
st, j = post_api("explorer/index/mkfile", {"path": f_pdf, "content": "%PDF-1.4 smoke"}); check("mkfile pdf", j.get("code") is True, j)

st, j = list_path(root_dir)
names = [x.get("name") for x in j.get("data", {}).get("fileList", [])]
check("list root dir", j.get("code") is True and "edited.txt" in names and "share.txt" in names, names)

st, j = post_api("explorer/index/setDesc", {"path": f_edit, "desc": "smoke-desc"})
check("setDesc", j.get("code") is True, j)
st, j = post_api("explorer/index/pathInfo", {"dataArr": json.dumps([{"path": f_edit}])})
pdata = j.get("data")
check("pathInfo desc", j.get("code") is True and pdata and "smoke-desc" in json.dumps(pdata, ensure_ascii=False), pdata)

# ---- editor + history ----
st, j = post_api("explorer/editor/fileGet", {"path": f_edit})
check("editor fileGet", j.get("code") is True and j.get("data", {}).get("content") == "version-one", j.get("data"))
st, j = post_api("explorer/editor/fileSave", {"path": f_edit, "content": "version-two"})
check("editor fileSave", j.get("code") is True, j)
st, j = post_api("explorer/editor/fileGet", {"path": f_edit})
check("editor content updated", j.get("code") is True and j.get("data", {}).get("content") == "version-two", j.get("data"))

st, j = post_api("explorer/history/get", {"path": f_edit})
hlist = j.get("data", {}).get("list", [])
check("history get", j.get("code") is True and len(hlist) >= 1 and "pageInfo" in j.get("data", {}), (j.get("code"), len(hlist)))
hid = hlist[0].get("id") or hlist[0].get("historyID")
if hid is not None:
    st, h, b = req("GET", "/index.php?explorer/history/fileOut&path=" + urllib.parse.quote(f_edit) + "&id=" + str(hid))
    check("history fileOut", st == 200 and b == b"version-one", (st, b))
    st, j = post_api("explorer/history/rollback", {"path": f_edit, "id": str(hid)})
    check("history rollback", j.get("code") is True, j)
    st, j = post_api("explorer/editor/fileGet", {"path": f_edit})
    check("rolled back content", j.get("code") is True and j.get("data", {}).get("content") == "version-one", j.get("data"))
st, j = post_api("explorer/history/clear", {"path": f_edit})
check("history clear", j.get("code") is True, j)

# ---- preview / range / download ----
st, h, b = req("GET", "/index.php?explorer/index/fileOut&path=" + urllib.parse.quote(f_edit))
check("fileOut full", st == 200 and b == b"version-one")
st, h, b = req("GET", "/index.php?explorer/index/fileOut&path=" + urllib.parse.quote(f_edit), headers={"Range": "bytes=0-4"})
check("fileOut range 206", st == 206 and b == b"versi" and h.get("Content-Range", "").startswith("bytes 0-4/11"), (st, b, h.get("Content-Range")))
st, h, b = req("HEAD", "/index.php?explorer/index/fileOut&path=" + urllib.parse.quote(f_edit))
check("fileOut HEAD", st == 200 and b == b"" and h.get("Content-Length") == "11", (st, b, h.get("Content-Length")))
st, h, b = req("GET", "/index.php?explorer/index/fileDownload&path=" + urllib.parse.quote(f_edit))
check("fileDownload", st == 200 and b == b"version-one" and "attachment" in h.get("Content-Disposition", ""), h.get("Content-Disposition"))
st, j = get_api("explorer/fileView/index", {"path": f_edit})
check("fileView/index", st == 200 and j.get("code") is True, j)

# ---- search ----
st, j = post_api("explorer/index/search", {"keyword": "edited", "path": "/"})
check("search", j.get("code") is True, j)

# ---- copy/paste/rename/recycle ----
st, j = post_api("explorer/index/pathCopy", {"dataArr": json.dumps([{"path": f_edit}])})
check("pathCopy", j.get("code") is True, j)
st, j = post_api("explorer/index/pathPast", {"path": target_dir})
check("pathPast", j.get("code") is True, j)
st, j = list_path(target_dir)
names = [x.get("name") for x in j.get("data", {}).get("fileList", [])]
check("copied file present", "edited.txt" in names, names)
st, j = post_api("explorer/index/pathRename", {"path": f_copy, "newName": "renamed.txt"})
check("rename copied", j.get("code") is True, j)
st, j = post_api("explorer/index/pathDelete", {"path": f_renamed})
check("delete to recycle", j.get("code") is True, j)
st, j = list_path("{userRecycle}")
check("recycle contains renamed", j.get("code") is True and any(str(x.get("pathDisplay", "")).endswith("smoke_full_target/renamed.txt") for x in j.get("data", {}).get("fileList", [])))
st, j = post_api("explorer/index/recycleRestore", {"dataArr": json.dumps([{"path": f_renamed}])})
check("recycle restore", j.get("code") is True, j)
st, j = list_path(target_dir)
names = [x.get("name") for x in j.get("data", {}).get("fileList", [])]
check("restored file present", "renamed.txt" in names, names)

# ---- fav ----
fav_name = "smoke-fav"
post_api("explorer/fav/del", {"name": fav_name})
st, j = post_api("explorer/fav/add", {"path": f_edit, "name": fav_name, "type": "file"})
check("fav add", j.get("code") is True, j)
st, j = post_api("explorer/fav/get")
check("fav get", j.get("code") is True and any(x.get("name") == fav_name for x in j.get("data", [])))
st, j = post_api("explorer/fav/rename", {"name": fav_name, "newName": fav_name + "2"})
check("fav rename", j.get("code") is True, j)
fav_name2 = fav_name + "2"
st, j = post_api("explorer/fav/moveTop", {"name": fav_name2}); check("fav moveTop", j.get("code") is True, j)
st, j = post_api("explorer/fav/moveBottom", {"name": fav_name2}); check("fav moveBottom", j.get("code") is True, j)
st, j = post_api("explorer/fav/del", {"name": fav_name2}); check("fav del", j.get("code") is True, j)

# ---- tag ----
tag_name = "smoke-tag"
st, j = post_api("explorer/tag/add", {"name": tag_name})
check("tag add", j.get("code") is True, j)
tags = j.get("info", [])
tag_id = None
for t in tags:
    if t.get("name") == tag_name:
        tag_id = t.get("tagID") or t.get("id")
if tag_id is not None:
    st, j = post_api("explorer/tag/filesAddToTag", {"tagID": str(tag_id), "files": f_edit})
    check("tag add file", j.get("code") is True, j)
    st, j = list_path("{userFileTag:%s}" % tag_id)
    check("tag list path", j.get("code") is True and any(x.get("name") == "edited.txt" for x in j.get("data", {}).get("fileList", [])), j.get("code"))
    st, j = post_api("explorer/tag/filesRemoveFromTag", {"tagID": str(tag_id), "files": f_edit})
    check("tag remove file", j.get("code") is True, j)
    st, j = post_api("explorer/tag/remove", {"tagID": str(tag_id)})
    check("tag remove", j.get("code") is True, j)
else:
    check("tag id found", False, tags)

# ---- lightApp ----
app_name = "smoke-app"
post_api("explorer/lightApp/del", {"name": app_name})
data = json.dumps({"name": app_name, "group": "tools", "desc": "smoke", "content": {"type": "url", "value": "https://example.com", "icon": "", "options": {}}})
st, j = post_api("explorer/lightApp/add", {"data": data})
check("lightApp add", j.get("code") is True, j)
st, j = post_api("explorer/lightApp/get", {"group": "all"})
check("lightApp get", j.get("code") is True and any(x.get("name") == app_name for x in j.get("data", [])), [x.get("name") for x in j.get("data", [])][:10])
data2 = json.dumps({"name": app_name + "2", "group": "tools", "desc": "smoke2", "content": {"type": "url", "value": "https://example.com/2", "icon": "", "options": {}}})
st, j = post_api("explorer/lightApp/edit", {"name": app_name, "beforeName": app_name, "data": data2})
check("lightApp edit", j.get("code") is True, j)
st, j = post_api("explorer/lightApp/del", {"name": app_name + "2"})
check("lightApp del", j.get("code") is True, j)

# ---- comment ----
st, j = post_api("comment/index/add", {"targetType": "1", "targetID": "424242", "content": "smoke comment"})
check("comment add", j.get("code") is True, j)
citem = j.get("data", {})
cid = citem.get("commentID")
if cid:
    st, j = post_api("comment/index/listData", {"targetType": "1", "targetID": "424242"})
    comments = j.get("data", {}).get("list", []) if isinstance(j.get("data"), dict) else []
    check("comment list", j.get("code") is True and any(x.get("commentID") == cid for x in comments), j.get("code"))
    st, j = post_api("comment/index/prasise", {"id": str(cid)})
    check("comment praise", j.get("code") is True, j)
    st, j = post_api("comment/index/edit", {"id": str(cid), "content": "smoke edited"})
    check("comment edit", j.get("code") is True, j)
    st, j = post_api("comment/index/remove", {"id": str(cid)})
    check("comment remove", j.get("code") is True, j)
else:
    check("comment id returned", False, citem)

# ---- share ----
st, j = post_api("explorer/userShare/add", {"path": f_share, "isLink": "1"})
check("userShare add", j.get("code") is True, j)
sdata = j.get("data", {}) if isinstance(j.get("data"), dict) else {}
share_hash = sdata.get("shareHash")
share_id = sdata.get("shareID")
check("share hash returned", bool(share_hash), sdata)
if share_hash:
    anon, _ = new_opener()
    st, h, b = request_with(anon, "GET", "/index.php?explorer/share/get&shareID=" + urllib.parse.quote(share_hash))
    try:
        jp = json.loads(b.decode("utf-8"))
    except Exception:
        jp = {"raw": b[:200]}
    check("public share get", st == 200 and jp.get("code") in (1, True), jp)
    st, jp = get_api("explorer/share/get", {"shareID": share_hash})
    check("share get authed", st == 200 and jp.get("code") in (1, True), jp.get("code"))
    st, h, b = request_with(anon, "GET", "/index.php?explorer/share/fileOut&shareID=" + urllib.parse.quote(share_hash) + "&path=" + urllib.parse.quote("{shareItemLink:%s}" % share_hash))
    check("public share fileOut", st == 200 and b == b"share-data", (st, b))
if share_id is not None:
    st, j = post_api("explorer/userShare/del", {"dataArr": json.dumps([share_id])})
    check("userShare del", j.get("code") is True, j)

# ---- plugin pages ----
st, h, b = get_api("explorer/fileView/index", {"path": f_pdf}, raw=True)
hl = {k.lower(): v for k, v in h.items()}
check("fileView/index raw", st == 200 and b.startswith(b"{"), (st, b[:80]))
st, h, b = req("GET", "/index.php?plugin/pdfjs&path=" + urllib.parse.quote(f_pdf) + "&name=doc.pdf&ext=pdf")
check("plugin pdfjs page", st == 200 and b"<html" in b.lower(), (st, len(b)))
st, h, b = req("GET", "/index.php?plugin/fileThumb/cover&path=" + urllib.parse.quote(f_png))
check("plugin fileThumb cover", st == 200 and b == b"fake-png", (st, b))
st, h, b = req("GET", "/index.php?plugin/simpleClock")
check("plugin simpleClock", st in (200, 404), st)

# ---- admin ----
for action, data, key in [("admin/storage/get", {}, "code"), ("admin/setting/get", {}, "code"), ("admin/group/get", {"requestFromType": "admin"}, "code"), ("admin/member/get", {}, "code"), ("admin/plugin/appList", {}, "code"), ("admin/share/get", {}, "code")]:
    st, j = post_api(action, data)
    check(action, st == 200 and isinstance(j, dict) and (j.get("code") is True or "data" in j), j)

# ---- webdav ----
auth = base64.b64encode(b"admin:admin123").decode()
st, h, b = req("PROPFIND", "/dav/", headers={"Authorization": "Basic " + auth, "Depth": "1"})
check("webdav PROPFIND responded", st in (200, 207, 401, 403, 404), st)
st, h, b = req("OPTIONS", "/plugin/webdav/")
check("webdav OPTIONS responded", st in (200, 204, 401, 403, 404), st)

# ---- cleanup ----
for p in [f_edit, f_share, f_png, f_pdf, root_dir, f_copy, f_renamed, target_dir]:
    post_api("explorer/index/pathDelete", {"path": p, "shiftDelete": "1"})
print("FULL SMOKE OK")
