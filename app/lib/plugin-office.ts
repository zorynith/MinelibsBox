/**
 * Plugin Office 与 ONLYOFFICE / OfficeLive 查看器。
 */
import { sha256Hex } from "../lib/hash";
import type { AuthUser } from "../lib/auth";
import { loadLangPack } from "../lib/i18n-lang";
import { getFileMimeType, keyFromBase } from "../lib/r2";
import { getPluginMeta } from "../lib/db";
import { md5 } from "../lib/mcrypt";
import { resolveFileSource } from "../lib/source";
import { AUTH_DOWNLOAD, AUTH_EDIT, AUTH_VIEW, hasAuth } from "../lib/source-auth";
import { htmlEscape, loadTemplate, replaceAll, fileOutUrl, errorPage, HTML_HEADERS, pluginFileInfo, ensureFileViewApiKey, authUserById, s3ConfigOf, sourceAuthOf, streamFileByToken, fileViewLinkOut } from "./plugin-common";

export const OFFICE_DOC_TYPES: Record<string, string[]> = {
  word: ["doc", "docx", "docm", "dot", "dotm", "dotx", "odt", "rtf", "txt", "html", "htm", "mht", "epub", "pdf", "djvu", "xps", "fodt", "ott"],
  cell: ["xls", "xlsx", "xlsm", "xlsb", "csv", "ods", "fods", "xlt", "xltm", "xltx", "ots"],
  slide: ["ppt", "pptx", "pptm", "pps", "ppsm", "ppsx", "pot", "potm", "potx", "odp", "fodp", "otp"],
};

export function officeDocType(ext: string): string {
  for (const [t, exts] of Object.entries(OFFICE_DOC_TYPES)) if (exts.includes(ext)) return t;
  return "word";
}

export async function onlyOfficeApiServer(env: Env, appHost: string): Promise<string> {
  const meta = await getPluginMeta(env.DB, "OnlyOffice");
  const config = meta?.config || {};
  const serverApi = String(config.serverApi || "").trim();
  const http = String(config["apiServer-http"] || "").trim();
  const https = String(config["apiServer-https"] || "").trim();
  const legacy = appHost.startsWith("https://") ? (https || http) : (http || https);
  const server = serverApi || legacy;
  if (!server) return "";
  return server.indexOf("://") >= 0 ? server : (appHost.startsWith("https://") ? "https://" : "http://") + server;
}

export function officeFileTypeAlias(ext: string): string {
  if (".docm.dotm.dot.wps.wpt".indexOf("." + ext) !== -1) return "doc";
  if (".xlt.xltx.xlsm.et.ett".indexOf("." + ext) !== -1) return "xls";
  if (".pot.potx.pptm.ppsm.potm.dps.dpt".indexOf("." + ext) !== -1) return "ppt";
  return ext;
}

export function officeEditorOpt(config: Record<string, any>): { chat: boolean; comments: boolean; help: boolean } {
  if (config.editorOpt === undefined && (config.chat !== undefined || config.comments !== undefined)) {
    const on = (k: string) => (config[k] === undefined ? true : String(config[k]) === "1");
    return { chat: on("chat"), comments: on("comments"), help: true };
  }
  if (config.editorOpt === undefined) return { chat: true, comments: true, help: true };
  const opt = String(config.editorOpt).split(",").map((x) => x.trim()).filter(Boolean);
  return { chat: opt.includes("chat"), comments: opt.includes("comments"), help: opt.includes("help") };
}

export async function onlyOfficeApiKey(env: Env): Promise<string> {
  return ensureFileViewApiKey(env);
}

export async function onlyOfficeToken(env: Env, path: string, timeTo: number): Promise<string> {
  const apiKey = await onlyOfficeApiKey(env);
  return (await sha256Hex(path + String(timeTo) + apiKey)).slice(0, 32);
}

export function b64urlBytes(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlText(text: string): string {
  return b64urlBytes(new TextEncoder().encode(text));
}

export async function onlyOfficeJwt(payload: Record<string, unknown>, secret: string): Promise<string> {
  const head = b64urlText(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64urlText(JSON.stringify(payload));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64urlBytes(new Uint8Array(sig))}`;
}

export async function checkOnlyOfficeToken(env: Env, params: Record<string, any>): Promise<{ ok: true } | { ok: false; error: string }> {
  const path = String(params.path ?? "");
  if (!path) return { ok: false, error: "explorer.share.errorParam" };
  let token = "";
  try {
    const timeTo = parseInt(String(params.timeTo ?? ""), 10) || 0;
    token = await onlyOfficeToken(env, path, timeTo);
    if (token !== String(params.token ?? "")) return { ok: false, error: "token common.error" };
    if (timeTo && timeTo <= Math.floor(Date.now() / 1000)) return { ok: false, error: "token common.expired" };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  return { ok: true };
}

export async function onlyOfficeFileHandler(c: any) {
  const params = c.req.query();
  const check = await checkOnlyOfficeToken(c.env, params);
  if (!check.ok) return c.json({ code: false, data: check.error });
  return streamFileByToken(c, { ...params, token: params.token, timeTo: params.timeTo, uid: params.uid });
}

export async function onlyOfficeSaveHandler(c: any) {
  const params = c.req.query();
  const check = await checkOnlyOfficeToken(c.env, params);
  if (!check.ok) return c.json({ error: 1, message: check.error });

  const rawPath = String(params.path ?? "");
  const user = await authUserById(c.env, params.uid || "");
  if (!user) return c.json({ error: 1, message: "user not found" });

  const body: any = await c.req.json().catch(() => null);
  if (!body || body.status !== 2 || !body.url) return c.json({ error: 0 });

  const src = await resolveFileSource(c.env, user, rawPath);
  if (!src.ok) return c.json({ error: 1, message: src.error });

  const content = await fetch(body.url).then((r) => (r.ok ? r.arrayBuffer() : null)).catch(() => null);
  if (content === null) return c.json({ error: 1, message: "download failed" });

  const key = keyFromBase(src.source.baseKey, src.relPath);
  const s3 = s3ConfigOf(src.source);
  if (s3) {
    await s3.put(key, content, getFileMimeType(rawPath)).catch(() => {});
  } else {
    await c.env.FILES.put(key, content).catch(() => {});
  }
  return c.json({ error: 0 });
}

export function isMobileUA(c: any): boolean {
  const ua = c.req.header("User-Agent") || "";
  return /Mobile|Android|iPhone|iPad|iPod/i.test(ua);
}

export async function renderOnlyOffice(c: any, params: { rawPath: string; fileName: string; ext: string; appHost: string; staticPath: string; lang: string }) {
  const { rawPath, fileName, ext, appHost, lang } = params;
  const title = "ONLYOFFICE Document Server";

  const meta = await getPluginMeta(c.env.DB, "OnlyOffice");
  const config = meta?.config || {};

  // 001 原插件: 按站点协议选择 Document Server 地址
  const apiServer = await onlyOfficeApiServer(c.env, appHost);
  if (!apiServer) {
    return c.body(errorPage(title, "OnlyOffice 服务地址未配置，请先在插件管理中设置 apiServer"), 200, HTML_HEADERS);
  }

  const isShare = rawPath.indexOf("{shareItemLink:") === 0;
  const user = c.get("currentUser") as AuthUser | undefined;
  if (!isShare && !user) return c.body(errorPage(title, "未登录"), 200, HTML_HEADERS);

  // 文件存在性检查 (R2 或 io 外链)
  const info = await pluginFileInfo(c, rawPath);
  if (!info) {
    const global = await loadLangPack(c.env.ASSETS, lang);
    const msg = (global && global["common.pathNotExists"]) || "文件不存在";
    return c.body(errorPage(title, msg), 200, HTML_HEADERS);
  }

  // 读写/下载权限: 分享 guest 只读不可下载; 登录用户按源权限位
  let canRead = true;
  let canWrite = false;
  let canDownload = false;
  let canPrint = false;
  if (!isShare && user) {
    const src = await resolveFileSource(c.env, user, rawPath);
    if (src.ok) {
      const auth = await sourceAuthOf(c.env, user, src.source);
      canRead = hasAuth(auth, AUTH_VIEW);
      canWrite = hasAuth(auth, AUTH_EDIT);
      canDownload = hasAuth(auth, AUTH_DOWNLOAD);
      canPrint = canDownload;
    }
  }
  if (!canRead) return c.body(errorPage(title, "没有预览权限"), 200, HTML_HEADERS);
  // 001 previewMode: 预览模式强制只读
  if (parseInt(String(config.previewMode ?? "0"), 10) === 1) canWrite = false;

  // 文档 key: 只读用内容变更时间/大小保证同文件同 key; 可编辑追加时间戳强制刷新
  const etag = String(info.lastModified || info.size || "");
  const docKey = canWrite ? md5(etag + String(Math.floor(Date.now() / 1000))) : md5(etag || rawPath);

  // 文件 URL / 保存回调 URL
  const timeTo = Math.floor(Date.now() / 1000) + 7 * 86400;
  let fileUrl: string;
  let callbackUrl = "";
  if (isShare) {
    fileUrl = fileOutUrl(appHost, rawPath);
  } else {
    const uid = String((user as AuthUser).id);
    const token = await onlyOfficeToken(c.env, rawPath, timeTo);
    const enc = encodeURIComponent;
    fileUrl = `${appHost}index.php?plugin/OnlyOffice/file&path=${enc(rawPath)}&uid=${uid}&timeTo=${timeTo}&token=${token}`;
    if (canWrite) {
      callbackUrl = `${appHost}index.php?plugin/OnlyOffice/save&path=${enc(rawPath)}&uid=${uid}&timeTo=${timeTo}&token=${token}`;
    }
  }

  const mode = canWrite ? "edit" : "view";
  const documentType = officeDocType(ext);
  const uidJs = isShare ? "guest" : String((user as AuthUser).id);
  const userName = isShare ? "guest" : ((user as AuthUser).nickname || (user as AuthUser).username);

  // 001 openWith=dialog: 紧凑显示 + 标题留空; 移动端同样紧凑
  const openWith = String(config.openWith || "dialog");
  const compact = openWith === "dialog" || isMobileUA(c);
  const docTitle = openWith === "dialog" ? " " : fileName;

  // 001 editorOpt: chat/comments/help 开关 (缺省对齐 package.json 默认全开)
  const editorOpt = officeEditorOpt(config);

  // JWT: 2.50 起支持 jwtOpen/jwtSecret, Document Server 开启 JWT 后配置必须带签名 token,
  // 否则编辑器报 "The document security token is not correctly formed"。
  // 载荷字段与弹窗里的配置保持一致, 避免签名与实体不匹配被拒。
  const jwtSecret = String(config.jwtSecret || "").trim();
  const jwtOn = config.jwtOpen === undefined ? true : String(config.jwtOpen) === "1";
  let tokenLine = "";
  if (jwtOn && jwtSecret) {
    const isEdit = canWrite;
    const canCopy = isEdit ? true : String(config.canCopy || "0") === "1";
    const canChat = isEdit && (config.chat === undefined ? true : String(config.chat) === "1");
    const canComment = isEdit && (config.comments === undefined ? true : String(config.comments) === "1");
    const token = await onlyOfficeJwt(
      {
        document: {
          key: docKey,
          url: fileUrl,
          permissions: {
            canCopy,
            copy: canCopy,
            edit: isEdit,
            print: canDownload,
            review: canDownload,
            download: canDownload,
            chat: canChat,
            comment: canComment,
          },
        },
        editorConfig: { callbackUrl: isEdit ? callbackUrl : "", mode },
      },
      jwtSecret
    );
    tokenLine = `                "token": ${JSON.stringify(token)},`;
  }

  const tpl = await loadTemplate(c.env.ASSETS, "plugins/OnlyOffice/static/office.tpl.html");
  if (!tpl) return c.json({ code: false, data: "OnlyOffice template not found" });

  const j = (v: string) => JSON.stringify(v);
  const html = replaceAll(tpl, [
    ["@@apiServer@@", htmlEscape(apiServer.replace(/\/+$/, ""))],
    ["@@fileType@@", j(officeFileTypeAlias(ext))],
    ["@@key@@", j(docKey)],
    ["@@title@@", j(docTitle)],
    ["@@url@@", j(fileUrl)],
    ["@@tokenLine@@", tokenLine],
    ["@@canDownloadJs@@", canDownload ? "true" : "false"],
    ["@@canEditJs@@", canWrite ? "true" : "false"],
    ["@@canPrintJs@@", canPrint ? "true" : "false"],
    ["@@documentType@@", j(documentType)],
    ["@@type@@", j("desktop")],
    ["@@callbackUrl@@", j(callbackUrl)],
    ["@@lang@@", j(lang)],
    ["@@mode@@", j(mode)],
    ["@@UID@@", j(uidJs)],
    ["@@user@@", j(userName)],
    ["@@chat@@", editorOpt.chat ? "true" : "false"],
    ["@@comments@@", editorOpt.comments ? "true" : "false"],
    ["@@help@@", editorOpt.help ? "true" : "false"],
    ["@@compact@@", compact ? "1" : "0"],
  ]);
  return c.body(html, 200, HTML_HEADERS);
}

export async function renderOfficeLive(c: any, params: { rawPath: string; fileName: string; appHost: string }) {
  const { rawPath, fileName, appHost } = params;
  if (!rawPath) return c.json({ code: false, data: "explorer.share.errorParam" });

  const isShare = rawPath.indexOf("{shareItemLink:") === 0;
  const user = c.get("currentUser") as AuthUser | undefined;
  if (!isShare && !user) return c.body(errorPage("officeLive", "未登录"), 200, HTML_HEADERS);

  const meta = await getPluginMeta(c.env.DB, "officeLive");
  const config = meta?.config || {};
  const apiServer = String(config.apiServer || "https://view.officeapps.live.com/op/embed.aspx?src=");

  const fileUrl = isShare
    ? fileOutUrl(appHost, rawPath)
    : await fileViewLinkOut(c, rawPath, user as AuthUser, fileName);

  return c.redirect(apiServer + encodeURIComponent(fileUrl), 302);
}
