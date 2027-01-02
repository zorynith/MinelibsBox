import os
import urllib.request, urllib.parse, http.cookiejar, json
BASE=os.environ.get("KOD_BASE", "http://127.0.0.1:8811"); cj=http.cookiejar.CookieJar(); op=urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
def rq(method,path,data=None,headers=None):
    body=None; h=dict(headers or {})
    if data is not None: body=urllib.parse.urlencode(data).encode(); h.setdefault("Content-Type","application/x-www-form-urlencoded")
    r=urllib.request.Request(BASE+path,data=body,method=method,headers=h)
    try:
        with op.open(r,timeout=30) as resp: return resp.status, dict(resp.headers), resp.read()
    except urllib.error.HTTPError as e: return e.code, dict(e.headers), e.read()
def tok():
    for c in cj:
        if c.name=="CSRF_TOKEN": return c.value
    return ""
rq("GET","/index.php?user/index/index"); rq("POST","/index.php?user/index/loginSubmit",{"name":"admin","password":"admin123"})
t=tok()
def post(a,d={}):
    st,h,b=rq("POST","/index.php?"+a+"&CSRF_TOKEN="+urllib.parse.quote(t),{**d,"CSRF_TOKEN":t})
    try: return json.loads(b.decode())
    except: return {"_raw":b[:200].decode('utf-8','replace')}
root="{source:home}/smoke_plugin/"
files={"pdf":(root+"doc.pdf","%PDF-1.4 smoke"),"txt":(root+"note.txt","hello"),"png":(root+"p.png","pngdata"),"eml":(root+"m.eml","Subject: hi\r\n\r\nbody"),"epub":(root+"b.epub","fake-epub")}
for p,c in files.values(): post("explorer/index/pathDelete",{"path":p,"shiftDelete":"1"})
post("explorer/index/pathDelete",{"path":root,"shiftDelete":"1"})
post("explorer/index/mkdir",{"path":root})
for p,c in files.values(): post("explorer/index/mkfile",{"path":p,"content":c})
checks=[]
def getp(name,params,expect=None,label=None):
    path="/index.php?plugin/"+name
    if params: path+="&"+urllib.parse.urlencode(params)
    st,h,b=rq("GET",path)
    ok = st<500 and (expect(st,h,b) if expect else st in (200,302,400,404))
    print(("PASS " if ok else "FAIL ")+(label or name)+" st="+str(st)+" ct="+str(h.get("Content-Type"))+" len="+str(len(b)))
    checks.append(ok)
def is_html(st,h,b): return st==200 and (b"<html" in b.lower() or b"<!doctype html" in b.lower())
def page(name,key,*extra):
    p=files[key][0]
    getp(name,{"path":p,"name":p.split('/')[-1],"ext":key, **({} if not extra else extra[0])},is_html,name+"("+key+")")
page("pdfjs","pdf")
page("officeViewer","pdf")
page("webodf","txt")
page("emlViewer","eml")
page("epubReader","epub")
page("autoViewer","pdf")
page("drawio","txt")
page("Photopea","png")
page("bisheng","pdf")
page("excalidraw","txt")
page("minder","txt")
page("tuiImage","png")
page("svgEditor","png")
p=files["png"][0]
getp("fileThumb/cover",{"path":p},lambda st,h,b: st==200 and b==b"pngdata","fileThumb cover")
p=files["pdf"][0]
getp("OnlyOffice",{"path":p,"name":"doc.pdf","ext":"pdf"},is_html,"OnlyOffice")
getp("officeLive",{"path":p,"name":"doc.pdf"},lambda st,h,b: st in (200,302),"officeLive")
for p,c in files.values(): post("explorer/index/pathDelete",{"path":p,"shiftDelete":"1"})
post("explorer/index/pathDelete",{"path":root,"shiftDelete":"1"})
print("PLUGIN SMOKE", "OK" if all(checks) else "FAILED")
