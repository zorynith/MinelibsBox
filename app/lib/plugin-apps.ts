/**
 * Plugin 应用查看器与保存处理：AutoViewer / KodApp / Drawio / Photopea / Bisheng。
 */
import { sha256Hex } from "../lib/hash";
import { STATIC_VERSION } from "../lib/version";
import type { AuthUser } from "../lib/auth";
import { loadLangPack } from "../lib/i18n-lang";
import { jsEscape, loadPluginLang } from "../lib/plugins";
import { getFileMimeType, keyFromBase } from "../lib/r2";
import { getPluginMeta } from "../lib/db";
import { AUTO_VIEWER_CAD_FONTS } from "../lib/autoviewer-fonts";
import { md5, hmacMd5 } from "../lib/mcrypt";
import { resolveFileSource } from "../lib/source";
import { AUTH_EDIT, AUTH_VIEW, hasAuth } from "../lib/source-auth";
import { loadTemplate, replaceAll, fileOutUrl, fileOutRel, shareFileKeyOf, resolveFileKey, errorPage, HTML_HEADERS, ensureFileViewApiKey, authUserById, s3ConfigOf, sourceAuthOf, fileViewLinkOut, fileViewSaveUrl } from "./plugin-common";

export async function readFileText(c: any, rawPath: string): Promise<string | null> {
  if (rawPath.indexOf("{shareItemLink:") === 0) {
    const key = await shareFileKeyOf(c.env, rawPath);
    if (!key) return null;
    const obj = await c.env.FILES.get(key).catch(() => null);
    return obj ? await obj.text() : null;
  }
  const user = c.get("currentUser") as AuthUser | undefined;
  if (!user) return null;
  const src = await resolveFileSource(c.env, user, rawPath);
  if (!src.ok) return null;
  const key = keyFromBase(src.source.baseKey, src.relPath);
  const s3 = s3ConfigOf(src.source);
  if (s3) {
    const g = await s3.get(key).catch(() => null);
    return g ? await new Response(g.body).text() : null;
  }
  const obj = await c.env.FILES.get(key).catch(() => null);
  return obj ? await obj.text() : null;
}

export async function renderAutoViewer(c: any, params: { rawPath: string; fileName: string; ext: string; appHost: string; staticPath: string; lang: string }) {
  const { rawPath, fileName, appHost, staticPath, lang } = params;
  const lng = await loadPluginLang(c.env.ASSETS, "autoViewer", lang);
  const title = lng["autoViewer.meta.title"] || "3D/CAD Smart Viewer";
  const isShare = rawPath.indexOf("{shareItemLink:") === 0;
  const user = c.get("currentUser") as AuthUser | undefined;
  if (!isShare && !user) return c.body(errorPage(title, "未登录"), 200, HTML_HEADERS);

  const key = await resolveFileKey(c, rawPath);
  const obj = key ? await c.env.FILES.head(key).catch(() => null) : null;
  if (!obj) {
    const global = await loadLangPack(c.env.ASSETS, lang);
    const msg = (global && global["common.pathNotExists"]) || "文件不存在";
    return c.body(errorPage(title, msg), 200, HTML_HEADERS);
  }

  // 插件页与文件流同源, 用 explorer 根相对 fileOut URL(浏览器自动带 cookie), 与 demo 一致;
  // 该前缀同时被 index.js 的 getRelativePath 识别, 否则多文件模型(如 obj/mtl)会拼接出错误 URL。
  const fileUrl = fileOutRel(rawPath) + "&name=/" + encodeURIComponent(fileName);

  const rawHash = String((obj as any).httpEtag || (obj as any).etag || `${rawPath}:${(obj as any).size || 0}`);
  const appHostSlash = appHost.endsWith("/") ? appHost : appHost + "/";
  const pluginHost = `${staticPath}plugins/autoViewer/`;
  const pluginStatic = `${pluginHost}static/`;

  const info = {
    fileUrl,
    fileName,
    fileHash: rawHash.replace(/"/g, ""),
    apiCoverSave: "",
  };

  const html = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1.0,maximum-scale=1.0,user-scalable=no">
<meta name="mobile-web-app-capable" content="yes">
<title>${title}</title>
<link rel="icon" href="${pluginStatic}images/icon.svg" sizes="any" type="image/svg+xml">
<link rel="stylesheet" href="${staticPath}style/dist/sdk.css?v=${STATIC_VERSION}" type="text/css">
<link rel="stylesheet" href="${pluginStatic}index.css" type="text/css">
<link rel="stylesheet" href="${pluginStatic}iconfont/index.css" type="text/css">
</head><body viewer-type="cad">
<div id="app"></div>
<script>
var kodSdkConfig={api:${JSON.stringify(appHostSlash)},pluginApi:${JSON.stringify(appHostSlash + "index.php?plugin/autoViewer/")}};
var FILE_INFO=${JSON.stringify(info)};
var appLang=${JSON.stringify(lang)};
window.APP_LIB_PATH=${JSON.stringify(pluginStatic)};
window.CAD_FONT_LIST=${JSON.stringify(JSON.stringify(AUTO_VIEWER_CAD_FONTS))};
window._VIEWER_DEBUG=0;
if(localStorage.getItem('auto-viewer-theme') === 'light'){document.body.classList.add('mode-light');}
</script>
<script src="${staticPath}app/dist/vendor.js" type="text/javascript" charset="utf-8"></script>
<script src="${staticPath}app/dist/sdk.js?v=${STATIC_VERSION}" type="text/javascript" charset="utf-8"></script>
<script type="importmap">{"imports":{"three":"${pluginHost}dev/threejs/export.js","three/addons/":"${pluginHost}dev/threejs/","three/examples/jsm/":"${pluginHost}dev/threejs/","fflate":"${pluginHost}dev/threejs/libs/fflate.module.js"}}</script>
<script type="module">import ${JSON.stringify(pluginStatic + "index.js?v=1.13")};</script>
</body></html>`;
  return c.body(html, 200, HTML_HEADERS);
}

export async function renderKodApp(
  c: any,
  params: { rawPath: string; fileName: string; appHost: string; staticPath: string; lang: string },
  id: string,
  tplRel = "static/app/index.tpl.html"
) {
  const { rawPath, fileName, appHost, staticPath, lang } = params;
  const lng = await loadPluginLang(c.env.ASSETS, id, lang);
  const title = lng[`${id}.meta.title`] || lng[`${id}.meta.name`] || id;
  const isShare = rawPath.indexOf("{shareItemLink:") === 0;
  const user = c.get("currentUser") as AuthUser | undefined;
  if (!isShare && !user) return c.body(errorPage(title, "未登录"), 200, HTML_HEADERS);

  // 左侧菜单直接点插件图标时没有 path 参数(001 同样如此): 此时应渲染空编辑器,
  // 由前端「新建/选择文件」发起后续操作, 不能按「文件不存在」报错。
  let fileUrl = "";
  let canWrite = false;
  if (rawPath) {
    const key = await resolveFileKey(c, rawPath);
    const obj = key ? await c.env.FILES.head(key).catch(() => null) : null;
    if (!obj) {
      const global = await loadLangPack(c.env.ASSETS, lang);
      const msg = (global && global["common.pathNotExists"]) || "文件不存在";
      return c.body(errorPage(title, msg), 200, HTML_HEADERS);
    }

    if (!isShare) {
      const src = await resolveFileSource(c.env, user as AuthUser, rawPath);
      if (src.ok) canWrite = hasAuth(await sourceAuthOf(c.env, user as AuthUser, src.source), AUTH_EDIT);
    }

    // 页面自身由 Worker 渲染(与 appHost 同源), 但插件资源在 static 域, 用带签名的匿名链接
    // 可以避免 iframe 内跨域丢 cookie 导致的 401。
    fileUrl = isShare
      ? fileOutUrl(appHost, rawPath)
      : await fileViewLinkOut(c, rawPath, user as AuthUser, fileName);
  }

  const pluginHost = `${staticPath}plugins/${id}/`;
  const pluginApi = `${appHost}index.php?plugin/${id}/`;
  const tpl = await loadTemplate(c.env.ASSETS, `plugins/${id}/${tplRel}`);
  if (!tpl) return c.json({ code: false, data: `${id} template not found` });

  const globalLng = (await loadLangPack(c.env.ASSETS, lang)) || {};
  const lngAll = JSON.stringify({ ...globalLng, ...lng }).replace(/</g, "\\u003c");
  const html = replaceAll(tpl, [
    ["@@title@@", title],
    ["@@lang@@", jsEscape(lang)],
    ["@@staticPath@@", staticPath],
    ["@@appHost@@", appHost],
    ["@@pluginHost@@", pluginHost],
    ["@@pluginApi@@", pluginApi],
    ["@@fileUrl@@", jsEscape(fileUrl)],
    ["@@fileName@@", jsEscape(fileName)],
    ["@@savePath@@", jsEscape(canWrite ? rawPath : "")],
    ["@@canWrite@@", canWrite ? "true" : "false"],
    ["@@lngJson@@", lngAll],
  ]);
  return c.body(html, 200, HTML_HEADERS);
}

export async function renderDrawio(c: any, params: { rawPath: string; fileName: string; appHost: string; staticPath: string; lang: string }) {
  const { rawPath, staticPath, lang } = params;
  const lng = await loadPluginLang(c.env.ASSETS, "drawio", lang);
  const title = lng["drawio.meta.title"] || "Draw.io";
  const isShare = rawPath.indexOf("{shareItemLink:") === 0;
  const user = c.get("currentUser") as AuthUser | undefined;
  if (!isShare && !user) return c.body(errorPage(title, "未登录"), 200, HTML_HEADERS);

  const meta = await getPluginMeta(c.env.DB, "drawio");
  const config = meta?.config || {};
  const theme = String(config.theme || "kennedy").trim();
  const autoSave = parseInt(String(config.autoSave ?? "1"), 10) === 1;

  const content = await readFileText(c, rawPath);
  if (content === null) {
    const global = await loadLangPack(c.env.ASSETS, lang);
    const msg = (global && global["common.pathNotExists"]) || "文件不存在";
    return c.body(errorPage(title, msg), 200, HTML_HEADERS);
  }

  // 001: 仅登录可写用户显示嵌入编辑界面; 其余(分享/只读)显示只读预览
  let canWrite = false;
  if (!isShare) {
    const src = await resolveFileSource(c.env, user as AuthUser, rawPath);
    if (src.ok) canWrite = hasAuth(await sourceAuthOf(c.env, user as AuthUser, src.source), AUTH_EDIT);
  }

  const lngShort = lang.slice(0, 2);
  let serverAddr = String(config.serverAddr || "").trim();
  // www.draw.io 现 301 到 app.diagrams.net, 后者的 frame-ancestors CSP 只放行微软系域名,
  // 第三方 iframe 嵌入会被浏览器直接拦截成空白。改用官方嵌入域 embed.diagrams.net
  // (无 CSP/X-Frame-Options, 支持相同的 embed=1&proto=json 协议)。
  if (!serverAddr) serverAddr = "https://embed.diagrams.net";
  if (canWrite) {
    serverAddr += `?embed=1&ui=${encodeURIComponent(theme)}&lang=${lngShort}&spin=1&proto=json&editable=false`;
  } else {
    serverAddr += `?embed=1&ui=${encodeURIComponent(theme)}&lang=${lngShort}&proto=json&lightbox=1&highlight=0000ff&layers=1&nav=1&chrome=0`;
  }

  const newfile = content.indexOf("<diagram") === -1;
  const global = await loadLangPack(c.env.ASSETS, lang);
  const lngSaving = (global && global["explorer.saving"]) || "文件保存中...";
  const lngSaved = (global && global["explorer.saved"]) || "保存成功";

  const pluginHost = `${staticPath}plugins/drawio/`;
  const saveUrl = `/index.php?plugin/drawio/save&path=${encodeURIComponent(rawPath)}`;

  const tpl = await loadTemplate(c.env.ASSETS, "plugins/drawio/static/template.html");
  if (!tpl) return c.json({ code: false, data: "drawio template not found" });

  const html = replaceAll(tpl, [
    ["@@editorJs@@", JSON.stringify(serverAddr)],
    ["@@newfileJs@@", newfile ? "true" : "false"],
    ["@@autosaveJs@@", autoSave ? "true" : "false"],
    ["@@contentJs@@", JSON.stringify(content)],
    ["@@saveUrl@@", jsEscape(saveUrl)],
    ["@@lngSaving@@", jsEscape(lngSaving)],
    ["@@lngSaved@@", jsEscape(lngSaved)],
    ["@@pluginHost@@", pluginHost],
  ]);
  return c.body(html, 200, HTML_HEADERS);
}

export async function drawioSaveHandler(c: any): Promise<Response> {
  const rawPath = c.req.query("path") || "";
  const user = c.get("currentUser") as AuthUser | undefined;
  if (!user || !rawPath) return c.body("", 200, { "Content-Type": "text/plain" });
  const src = await resolveFileSource(c.env, user, rawPath);
  if (!src.ok) return c.body("", 200, { "Content-Type": "text/plain" });
  if (!hasAuth(await sourceAuthOf(c.env, user, src.source), AUTH_EDIT)) {
    return c.body("", 200, { "Content-Type": "text/plain" });
  }

  const newcontent = await c.req.text();
  const key = keyFromBase(src.source.baseKey, src.relPath);
  const s3 = s3ConfigOf(src.source);
  if (s3) {
    await s3.put(key, newcontent, getFileMimeType(rawPath)).catch(() => {});
  } else {
    await c.env.FILES.put(key, newcontent).catch(() => {});
  }
  return c.body("", 200, { "Content-Type": "text/plain" });
}

export async function renderPhotopea(c: any, params: { rawPath: string; fileName: string; ext: string; appHost: string; staticPath: string; lang: string }) {
  const { rawPath, fileName, ext, appHost, lang } = params;
  const lng = await loadPluginLang(c.env.ASSETS, "Photopea", lang);
  const title = lng["Photopea.meta.title"] || "Photopea";
  const isShare = rawPath.indexOf("{shareItemLink:") === 0;
  const user = c.get("currentUser") as AuthUser | undefined;
  if (!isShare && !user) return c.body(errorPage(title, "未登录"), 200, HTML_HEADERS);

  const key = await resolveFileKey(c, rawPath);
  const obj = key ? await c.env.FILES.head(key).catch(() => null) : null;
  if (!obj) {
    const global = await loadLangPack(c.env.ASSETS, lang);
    const msg = (global && global["common.pathNotExists"]) || "文件不存在";
    return c.body(errorPage(title, msg), 200, HTML_HEADERS);
  }

  // WebViewer/Photopea 界面位于 GitHub Pages(static 域) iframe, 无会话 cookie,
  // 文件加载必须用带签名 token 的匿名 URL: 分享场景走公开 share/fileOut, 登录场景走 fileView apiKey 签名。
  const fileUrl = isShare
    ? fileOutUrl(appHost, rawPath) + "&name=/" + encodeURIComponent(fileName)
    : await fileViewLinkOut(c, rawPath, user as AuthUser, fileName);

  // 可写 → saveImg 写回; 只读/分享 → unwritable
  let canWrite = false;
  if (!isShare) {
    const src = await resolveFileSource(c.env, user as AuthUser, rawPath);
    if (src.ok) canWrite = hasAuth(await sourceAuthOf(c.env, user as AuthUser, src.source), AUTH_EDIT);
  }
  const saveUrl = canWrite
    ? await fileViewSaveUrl(c, rawPath, user as AuthUser, "saveImg")
    : `/index.php?plugin/Photopea/saveImg&unwritable=1`;

  const meta = await getPluginMeta(c.env.DB, "Photopea");
  const config = meta?.config || {};
  const theme = String(config.theme ?? "1");

  const fullUri = JSON.stringify({
    files: [fileUrl],
    resources: [],
    server: { version: 1, url: saveUrl, formats: [ext] },
    environment: { theme, lang },
    script: "",
  });

  // 原版 app.php 自带官方 photopea.com 备选(本地途图图构建带登录门控, 免登录不可用);
  // 改用官方在线编辑器, 同一份 config JSON(files/server/environment) 协议完全兼容。
  // pp.js 用 JSON.parse(decodeURI(location.hash)) 解析启动配置; 必须用 encodeURI(保留 : / ? & = ,)。
  // 直接 302 到带 fragment 的跨域地址时, 部分浏览器会在重定向中丢失或破坏 #, 导致 photopea 空白。
  // 改为返回极简跳转页, 由 JS location.replace 设置完整地址(含 fragment), 保证配置送达。
  const target = "https://www.photopea.com/#" + encodeURI(fullUri);
  const jump = `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><script>location.replace(${JSON.stringify(target)});</script></body></html>`;
  return c.body(jump, 200, HTML_HEADERS);
}

export async function photopeaSaveHandler(c: any): Promise<Response> {
  if (c.req.query("unwritable")) return c.json({ message: "Unwritable!" });
  const rawPath = c.req.query("path") || "";
  let user = c.get("currentUser") as AuthUser | undefined;
  const uid = String(c.req.query("uid") || "");
  const token = String(c.req.query("token") || "");
  const timeTo = parseInt(String(c.req.query("timeTo") || ""), 10) || 0;
  if (!user && uid && token) {
    const apiKey = await ensureFileViewApiKey(c.env);
    const expect = (await sha256Hex(rawPath + String(timeTo) + apiKey)).slice(0, 32);
    if (expect === token && (!timeTo || timeTo > Math.floor(Date.now() / 1000))) {
      const u = await authUserById(c.env, uid);
      if (u) user = u;
    }
  }
  if (!user || !rawPath) return c.json({ message: "Unwritable!" });

  const src = await resolveFileSource(c.env, user, rawPath);
  if (!src.ok) return c.json({ message: "Unwritable!" });
  if (!hasAuth(await sourceAuthOf(c.env, user, src.source), AUTH_EDIT)) {
    return c.json({ message: "Unwritable!" });
  }

  const body = await c.req.arrayBuffer();
  const content = body.slice(2000);
  const key = keyFromBase(src.source.baseKey, src.relPath);
  const s3 = s3ConfigOf(src.source);
  if (s3) {
    await s3.put(key, content, getFileMimeType(rawPath)).catch(() => {});
  } else {
    await c.env.FILES.put(key, content).catch(() => {});
  }
  return c.json({ message: "Saved!" });
}

export function b64Encode(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

export function b64Decode(b64: string): string {
  let b = b64;
  const mod = b.length % 4;
  if (mod === 2) b += "==";
  else if (mod === 3) b += "=";
  const bin = atob(b);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export async function renderBisheng(c: any, params: { rawPath: string; fileName: string; ext: string; appHost: string; staticPath: string; lang: string }) {
  const { rawPath, fileName, appHost, lang } = params;
  const lng = await loadPluginLang(c.env.ASSETS, "bisheng", lang);
  const title = lng["bisheng.meta.title"] || "Bisheng Office";
  const isShare = rawPath.indexOf("{shareItemLink:") === 0;
  const user = c.get("currentUser") as AuthUser | undefined;
  if (!isShare && !user) return c.body(errorPage(title, "未登录"), 200, HTML_HEADERS);

  const meta = await getPluginMeta(c.env.DB, "bisheng");
  const config = meta?.config || {};
  const apiServer = String(config.apiServer || "").replace(/\/+$/, "");
  if (!apiServer) return c.body(errorPage(title, "bisheng Document Server is not available."), 200, HTML_HEADERS);
  const apiKey = String(config.apiKey || "");
  const previewMode = parseInt(String(config.previewMode ?? "0"), 10) === 1;

  const key = await resolveFileKey(c, rawPath);
  const obj = key ? await c.env.FILES.head(key).catch(() => null) : null;
  if (!obj) {
    const global = await loadLangPack(c.env.ASSETS, lang);
    const msg = (global && global["common.pathNotExists"]) || "文件不存在";
    return c.body(errorPage(title, msg), 200, HTML_HEADERS);
  }

  const fileUrl = isShare
    ? fileOutUrl(appHost, rawPath)
    : await fileViewLinkOut(c, rawPath, user as AuthUser, fileName);

  const viewtype = c.req.query("viewtype") || "";
  const pdfViewer = viewtype === "pdf";

  let canRead = true;
  let canWrite = false;
  if (!isShare) {
    const src = await resolveFileSource(c.env, user as AuthUser, rawPath);
    if (src.ok) {
      const auth = await sourceAuthOf(c.env, user as AuthUser, src.source);
      canRead = hasAuth(auth, AUTH_VIEW);
      canWrite = hasAuth(auth, AUTH_EDIT);
    }
  }
  if (!canRead) return c.body(errorPage(title, "没有预览权限"), 200, HTML_HEADERS);

  // 001: 默认最低权限 FILE_READ; 可读追加下载/打印; 可写且非预览模式追加写权限
  const privilege = ["FILE_READ"];
  if (canRead) privilege.push("FILE_DOWNLOAD", "FILE_PRINT");
  const openEditor = !previewMode && canWrite && !pdfViewer;
  if (openEditor) privilege.push("FILE_WRITE");

  const enc = encodeURIComponent;
  const docId = md5(rawPath);
  const uidJs = isShare ? "guest" : String((user as AuthUser).id);
  const nickName = isShare ? "guest" : ((user as AuthUser).nickname || (user as AuthUser).username) + " (" + (user as AuthUser).username + ")";

  const options: any = {
    doc: { docId, title: fileName, fetchUrl: fileUrl, callback: "", pdf_viewer: pdfViewer },
    user: { uid: uidJs, nickName, avatar: isShare ? "" : (user as AuthUser).avatar, privilege },
  };
  if (openEditor) {
    options.doc.callback = `${appHost}index.php?plugin/bisheng/save&path=${enc(rawPath)}&api=${enc(apiServer)}`;
  }

  const data = b64Encode(JSON.stringify(options));
  const postUrl = `${appHost}index.php?plugin/bisheng/filePost&data=${data}`;
  const callURL = b64Encode(postUrl);
  const editorBase = apiServer + (openEditor ? "/apps/editor/openEditor?callURL=" : "/apps/editor/openPreview?callURL=");
  let target = editorBase + callURL;
  if (apiKey) target += "&sign=" + hmacMd5(apiKey, callURL);
  return c.redirect(target, 302);
}

export async function bishengFilePostHandler(c: any): Promise<Response> {
  const data = c.req.query("data") || "";
  let decoded = "";
  try {
    decoded = b64Decode(data);
  } catch {
    return c.json({ code: false, data: "bad data" });
  }
  return c.body(decoded, 200, { "Content-Type": "application/json; charset=utf-8" });
}

export async function bishengSaveHandler(c: any): Promise<Response> {
  const rawPath = c.req.query("path") || "";
  const api = c.req.query("api") || "";
  const user = c.get("currentUser") as AuthUser | undefined;
  if (!user || !rawPath || !api) return c.text("{\"error\":0}", 200, { "Content-Type": "application/json" });

  let data: any = null;
  try {
    data = await c.req.json();
  } catch {
    return c.text("{\"error\":0}", 200, { "Content-Type": "application/json" });
  }
  if (!data || !data.data || data.data.unchanged || !data.data.docURL) {
    return c.text("{\"error\":0}", 200, { "Content-Type": "application/json" });
  }

  const src = await resolveFileSource(c.env, user, rawPath);
  if (!src.ok) return c.text("{\"error\":0}", 200, { "Content-Type": "application/json" });
  if (!hasAuth(await sourceAuthOf(c.env, user, src.source), AUTH_EDIT)) {
    return c.text("{\"error\":0}", 200, { "Content-Type": "application/json" });
  }

  const content = await fetch(api + data.data.docURL)
    .then((r) => (r.ok ? r.arrayBuffer() : null))
    .catch(() => null);
  if (content === null) return c.text("{\"error\":0}", 200, { "Content-Type": "application/json" });

  const key = keyFromBase(src.source.baseKey, src.relPath);
  const s3 = s3ConfigOf(src.source);
  if (s3) {
    await s3.put(key, content, getFileMimeType(rawPath)).catch(() => {});
  } else {
    await c.env.FILES.put(key, content).catch(() => {});
  }
  return c.text("{\"error\":0}", 200, { "Content-Type": "application/json" });
}
