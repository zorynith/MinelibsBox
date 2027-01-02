import os
import urllib.request, urllib.parse, http.cookiejar, json, base64, uuid, sys
BASE=os.environ.get("KOD_BASE", "http://127.0.0.1:8811")
cj=http.cookiejar.CookieJar(); op=urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
def rq(method,path,data=None,headers=None,raw=False,opener=None):
    o=opener or op
    body=None; h=dict(headers or {})
    if data is not None and not isinstance(data,(bytes,bytearray)):
        body=urllib.parse.urlencode(data).encode(); h.setdefault("Content-Type","application/x-www-form-urlencoded")
    elif data is not None:
        body=data
    r=urllib.request.Request(BASE+path,data=body,method=method,headers=h)
    try:
        with o.open(r,timeout=30) as resp: return resp.status, dict(resp.headers), resp.read()
    except urllib.error.HTTPError as e: return e.code, dict(e.headers), e.read()
def newop():
    c=http.cookiejar.CookieJar(); return urllib.request.build_opener(urllib.request.HTTPCookieProcessor(c)), c
def tok(jar=cj):
    for c in jar:
        if c.name=="CSRF_TOKEN": return c.value
    return ""
checks=[]
def chk(name,cond,extra=""):
    print(("PASS " if cond else "FAIL ")+name+((" | "+str(extra)[:220]) if extra else ""))
    checks.append((bool(cond),name))
def post(action,data=None,raw=False,csrf_override=None,opener=None,jar=cj):
    t=tok(jar); use=t if csrf_override is None else csrf_override
    st,h,b=rq("POST","/index.php?"+action+"&CSRF_TOKEN="+urllib.parse.quote(use),{**(data or {}),"CSRF_TOKEN":use},opener=opener)
    if raw: return st,h,b
    try: return st,json.loads(b.decode())
    except Exception: return st,{"_raw":b[:200].decode('utf-8','replace')}
def get(action,params=None,raw=False,opener=None):
    path="/index.php?"+action
    if params: path+="&"+urllib.parse.urlencode(params)
    st,h,b=rq("GET",path,opener=opener)
    if raw: return st,h,b
    try: return st,json.loads(b.decode())
    except Exception: return st,{"_raw":b[:200].decode('utf-8','replace')}

rq("GET","/index.php?user/index/index"); rq("POST","/index.php?user/index/loginSubmit",{"name":"admin","password":"admin123"})
root="{source:home}/smoke_edge/"
sub=root+"目录 空格 (1)/"
f_special=sub+"特殊 文件 (1).txt"
f_empty=sub+"empty.txt"
f_rename=root+"rename_a.txt"
f_rename_b=root+"rename_b.txt"
d_src=root+"src/"
f_src=d_src+"move.txt"
d_copy=root+"copy_target/"
d_move=root+"move_target/"
f_pub_src=root+"pub_src.txt"
d_pub_target=root+"pub_target/"
f_pub_dest=d_pub_target+"pub_src.txt"
for p in [f_special,f_empty,f_rename,f_rename_b,f_src,d_src,d_copy,d_move,f_pub_src,f_pub_dest,d_pub_target,sub,root]:
    try: post("explorer/index/pathDelete",{"path":p,"shiftDelete":"1"})
    except Exception: pass

# --- SEO anonymous (CSRF exempt) ---
st,h,b=rq("GET","/seo/check")
j=json.loads(b.decode()) if st==200 else {}
chk("seo/check anonymous", st==200 and j.get("code") is True and j.get("data")=="ok", (st,b[:120]))
st,h,b=rq("GET","/seo/makeFooter")
chk("seo/makeFooter anonymous", st==200 and b"MinelibsBox" in b, (st,b[:80]))
st,h,b=rq("GET","/seo/echoContent")
chk("seo/echoContent anonymous", st==200 and b==b"", (st,b[:80]))
st,h,b=rq("GET","/seo/siteMap")
chk("seo/siteMap disabled 404", st==404 and b"Not allow robots" in b, (st,b[:80]))

# --- setup edge files ---
st,j=post("explorer/index/mkdir",{"path":root}); chk("mkdir root",j.get("code") is True,j)
st,j=post("explorer/index/mkdir",{"path":sub}); chk("mkdir unicode/space dir",j.get("code") is True,j)
st,j=post("explorer/index/mkfile",{"path":f_special,"content":"edge-content"}); chk("mkfile special/unicode",j.get("code") is True,j)
st,j=post("explorer/index/mkfile",{"path":f_empty,"content":""}); chk("mkfile empty",j.get("code") is True,j)
st,j=post("explorer/list/path",{"path":sub})
names=[x.get("name") for x in j.get("data",{}).get("fileList",[])]
chk("list special dir", j.get("code") is True and "特殊 文件 (1).txt" in names and "empty.txt" in names, names)
st,h,b=rq("GET","/index.php?explorer/index/fileOut&path="+urllib.parse.quote(f_special))
chk("fileOut special", st==200 and b==b"edge-content", (st,b))
st,h,b=rq("GET","/index.php?explorer/index/fileOut&path="+urllib.parse.quote(f_special),headers={"Range":"bytes=999-1000"})
chk("fileOut invalid range 416", st==416 and h.get("Content-Range")=="bytes */12", (st,h.get("Content-Range")))
st,h,b=rq("GET","/index.php?explorer/index/fileOut&path="+urllib.parse.quote(f_special),headers={"Range":"bytes=0-3"})
chk("fileOut range small", st==206 and b==b"edge", (st,b))
st,h,b=rq("HEAD","/index.php?explorer/index/fileOut&path="+urllib.parse.quote(f_empty))
chk("empty file HEAD", st==200 and b==b"" and h.get("Content-Length")=="0", (st,h.get("Content-Length")))
st,h,b=rq("GET","/index.php?explorer/index/fileDownload&path="+urllib.parse.quote(f_special))
chk("download special encoded header", st==200 and b==b"edge-content" and "%E7%89%B9%E6%AE%8A" in h.get("Content-Disposition",""), h.get("Content-Disposition"))

# --- rename edge ---
st,j=post("explorer/index/mkfile",{"path":f_rename,"content":"a"}); chk("mkfile rename_a",j.get("code") is True,j)
st,j=post("explorer/index/mkfile",{"path":f_rename_b,"content":"b"}); chk("mkfile rename_b",j.get("code") is True,j)
st,j=post("explorer/index/pathRename",{"path":f_rename,"newName":"bad*name.txt"})
chk("rename invalid char",j.get("code") is False,j)
st,j=post("explorer/index/pathRename",{"path":f_rename,"newName":"rename_b.txt"})
chk("rename existing target refused",j.get("code") is False and j.get("data")=="explorer.pathExists",j)
st,j=post("explorer/index/pathRename",{"path":f_rename,"newName":"rename_c.txt"})
chk("rename ok",j.get("code") is True,j)
f_rename_c=root+"rename_c.txt"

# --- copyTo / cuteTo ---
st,j=post("explorer/index/mkdir",{"path":d_src}); chk("mkdir src",j.get("code") is True,j)
st,j=post("explorer/index/mkdir",{"path":d_copy}); chk("mkdir copy_target",j.get("code") is True,j)
st,j=post("explorer/index/mkdir",{"path":d_move}); chk("mkdir move_target",j.get("code") is True,j)
st,j=post("explorer/index/mkfile",{"path":f_src,"content":"move-me"}); chk("mkfile src",j.get("code") is True,j)
st,j=post("explorer/index/pathCopyTo",{"dataArr":json.dumps([{"path":f_src}]),"path":d_copy})
chk("pathCopyTo",j.get("code") is True,j)
st,j=post("explorer/list/path",{"path":d_copy})
names=[x.get("name") for x in j.get("data",{}).get("fileList",[])]
chk("copyTo created file", "move.txt" in names, names)
st,j=post("explorer/index/pathCuteTo",{"dataArr":json.dumps([{"path":f_src}]),"path":d_move})
chk("pathCuteTo",j.get("code") is True,j)
st,j=post("explorer/list/path",{"path":d_move})
names=[x.get("name") for x in j.get("data",{}).get("fileList",[])]
chk("cuteTo moved file", "move.txt" in names, names)
st,j=post("explorer/list/path",{"path":d_src})
names=[x.get("name") for x in j.get("data",{}).get("fileList",[])]
chk("cuteTo removed source", "move.txt" not in names, names)

# --- publish flow ---
st,j=post("explorer/index/mkdir",{"path":d_pub_target}); chk("mkdir pub_target",j.get("code") is True,j)
st,j=post("explorer/index/mkfile",{"path":f_pub_src,"content":"published-data"}); chk("mkfile pub_src",j.get("code") is True,j)
st,j=post("explorer/publish/makeTemp",{"fromPath":f_pub_src,"publishPath":d_pub_target,"userAuth":json.dumps({"1":1})})
chk("publish makeTemp", j.get("code") is True and isinstance(j.get("data"),dict) and j.get("data",{}).get("tempPath"), j)
temp_path = j.get("data",{}).get("tempPath") if isinstance(j.get("data"),dict) else None
if temp_path:
    st,j=post("explorer/publish/finished",{"tempPath":temp_path})
    chk("publish finished", j.get("code") is True, j)
    st,h,b=rq("GET","/index.php?explorer/index/fileOut&path="+urllib.parse.quote(f_pub_dest))
    chk("published file exists", st==200 and b==b"published-data", (st,b))
st,j=post("explorer/publish/makeTemp",{"fromPath":f_pub_src,"publishPath":d_pub_target,"userAuth":json.dumps({"1":1})})
chk("publish makeTemp 2", j.get("code") is True, j)
temp_path2 = j.get("data",{}).get("tempPath") if isinstance(j.get("data"),dict) else None
if temp_path2:
    st,j=post("explorer/publish/cancle",{"tempPath":temp_path2})
    chk("publish cancle", j.get("code") is True, j)
st,j=post("explorer/publish/makeTemp",{})
chk("publish invalid params", j.get("code") is False, j)

# --- SEO with allowSEO=1 and real share ---
file_share=root+"seo_share.txt"
st,j=post("explorer/index/mkfile",{"path":file_share,"content":"seo-share-body"}); chk("mkfile seo share",j.get("code") is True,j)
st,j=post("explorer/userShare/add",{"path":file_share,"isLink":"1"}); chk("create seo share",j.get("code") is True,j)
share_hash = j.get("data",{}).get("shareHash") if isinstance(j.get("data"),dict) else None
share_id = j.get("data",{}).get("shareID") if isinstance(j.get("data"),dict) else None
st,j=post("admin/setting/set",{"data":json.dumps({"allowSEO":"1"})}); chk("enable allowSEO",j.get("code") is True,j)
st,h,b=rq("GET","/seo/siteMap?st=index")
chk("seo/siteMap index enabled", st==200 and b"<html" in b.lower(), (st,b[:80]))
if share_hash:
    st,h,b=rq("GET","/seo/siteMap?st=share&act="+urllib.parse.quote(share_hash))
    chk("seo/siteMap share view", st==200 and b"seo-share-body" in b, (st,b[:120]))
    st,h,b=rq("GET","/seo/siteMap?st=file&act="+urllib.parse.quote(share_hash))
    chk("seo/siteMap file download", st==200 and b==b"seo-share-body", (st,b[:80]))
st,j=post("admin/setting/set",{"data":json.dumps({"allowSEO":"0"})}); chk("restore allowSEO",j.get("code") is True,j)
if share_id is not None:
    st,j=post("explorer/userShare/del",{"dataArr":json.dumps([share_id])}); chk("delete seo share",j.get("code") is True,j)

# --- attachment upload + commentLink/commentClear ---
boundary="----edge"+uuid.uuid4().hex
content=b"\x89PNG\r\n\x1a\nfake"
parts=[]
def field(name,val): parts.append(f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{val}\r\n".encode())
field("name","edge.png")
parts.append(f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"edge.png\"\r\nContent-Type: image/png\r\n\r\n".encode()+content+b"\r\n")
parts.append(f"--{boundary}--\r\n".encode())
t=tok()
st,h,b=rq("POST","/index.php?explorer/attachment/upload&CSRF_TOKEN="+urllib.parse.quote(t),b"".join(parts),headers={"Content-Type":"multipart/form-data; boundary="+boundary})
try: j=json.loads(b.decode())
except: j={}
chk("attachment upload", st==200 and j.get("code") is True, j)
attach_info=j.get("info")
attach_path = attach_info.get("path") if isinstance(attach_info,dict) else attach_info
if attach_path:
    ccontent=f'<img src="{attach_path}">'
    st,j=post("comment/index/add",{"targetType":"1","targetID":"424244","content":ccontent})
    chk("comment with attachment", j.get("code") is True, j)
    cid=j.get("data",{}).get("commentID") if isinstance(j.get("data"),dict) else None
    if cid:
        st,j=post("explorer/attachment/commentLink",{"id":str(cid)})
        chk("attachment commentLink", j.get("code") is True and j.get("data") is True, j)
        st,j=post("comment/index/listData",{"targetType":"1","targetID":"424244"})
        lst=j.get("data",{}).get("list",[]) if isinstance(j.get("data"),dict) else []
        found=[x for x in lst if x.get("commentID")==cid]
        chk("comment content moved to attachment dir", bool(found) and "/attachment/" in str(found[0].get("content","")), found[0].get("content") if found else "")
        st,j=post("explorer/attachment/commentClear",{"id":str(cid)})
        chk("attachment commentClear", j.get("code") is True and j.get("data") is True, j)
        post("comment/index/remove",{"id":str(cid)})
st,j=post("explorer/attachment/clearCache")
chk("attachment clearCache", st==200 and j.get("code") is True, j)

# --- CSRF wrong token / unauth admin / logout ---
csrfop, csrfjar = newop()
rq("GET","/index.php?user/index/index",opener=csrfop)
rq("POST","/index.php?user/index/loginSubmit",{"name":"admin","password":"admin123"},opener=csrfop)
st,j=post("explorer/index/mkdir",{"path":root+"csrf_should_not_exist/"},csrf_override="WRONGTOKEN",opener=csrfop,jar=csrfjar)
chk("wrong CSRF rejected", j.get("code") is False and "CSRF_TOKEN" in str(j.get("data")), j)
st,j=post("explorer/list/path",{"path":root})
data_root=j.get("data") if isinstance(j.get("data"),dict) else {}
chk("mkdir not created after CSRF fail", not any(x.get("name")=="csrf_should_not_exist" for x in data_root.get("folderList",[])), j.get("code"))

anon, anonjar = newop()
st,j=post("admin/storage/get",{},opener=anon,jar=anonjar)
chk("anon admin blocked", j.get("code") is False, j)
st,j=post("explorer/list/path",{"path":"{source:home}/"},opener=anon,jar=anonjar)
chk("anon explorer blocked", j.get("code") is False, j)

# logout flow with separate session
lo, lojar = newop()
rq("GET","/index.php?user/index/index",opener=lo)
rq("POST","/index.php?user/index/loginSubmit",{"name":"admin","password":"admin123"},opener=lo)
st,h,b=rq("GET","/index.php?user/index/loginCheck",opener=lo); j=json.loads(b.decode())
chk("secondary loginCheck", j.get("code") is True and j.get("data",{}).get("name")=="admin", j)
st,h,b=rq("GET","/index.php?user/index/logout",opener=lo); j=json.loads(b.decode())
chk("logout", j.get("code") is True, j)
st,h,b=rq("GET","/index.php?user/index/loginCheck",opener=lo); j=json.loads(b.decode())
chk("loginCheck after logout", j.get("code") is True and j.get("data") is None, j)
st,h,b=rq("POST","/index.php?admin/storage/get&CSRF_TOKEN="+urllib.parse.quote(tok(lojar)),{"CSRF_TOKEN":tok(lojar)},opener=lo); j=json.loads(b.decode())
chk("admin blocked after logout", j.get("code") is False or j.get("code") == "NOT_LOGIN", j)

# --- cleanup ---
for p in [f_special,f_empty,f_rename_b,f_rename_c,f_src,d_src,d_copy,d_move,f_pub_src,f_pub_dest,d_pub_target,file_share,sub,root,root+"csrf_should_not_exist/"]:
    try: post("explorer/index/pathDelete",{"path":p,"shiftDelete":"1"})
    except Exception: pass
failed=[n for ok,n in checks if not ok]
print("FAILED:",failed)
print("TOTAL",len(checks),"FAIL",len(failed))
