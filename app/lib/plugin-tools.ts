/**
 * Plugin auxiliary handlers (fileThumb/oauth/storeImport/webdav/pluginHandler).
 */
/**
 * Plugin core helpers/renderers (extracted from plugin-api.ts).
 */
/**
 * Plugin API - renders plugin viewer pages (pdfjs / officeViewer).
 *
 * The 003 SPA registers a plugin via core.openFile('{{pluginApi}}', ...) which
 * builds `/index.php?plugin/{name}/&path=..&name=..&ext=..`. The worker rewrite
 * turns that into `/api/plugin/{name}/`, so we render the viewer HTML here.
 *
 * Both viewers fetch the raw file through the authenticated `explorer/index/fileOut`
 * endpoint (same origin, session cookie), so the rendered page just needs the
 * file URL, file name and the correct static asset base paths.
 */
import { sha256Hex } from "../lib/hash";
import { STATIC_VERSION } from "../lib/version";
import { Hono } from "hono";
import JSZip from "jszip";
import { authRequired } from "../lib/auth";
import type { AuthUser } from "../lib/auth";
import { getAppHost, getStaticHost } from "../lib/user-system";
import { detectLang, loadLangPack } from "../lib/i18n-lang";
import { t } from "../lib/i18n";
import { defaultPluginConfig, loadPluginLang, resolvePluginPackage } from "../lib/plugins";
import { getFileMimeType, getUserFileKey, keyFromBase } from "../lib/r2";
import { getShareByHash, resolveShareStorage } from "../lib/share";
import { getPluginMeta, getUserById, setPluginConfig, getAllUserOptions, deleteUserOption } from "../lib/db";
import { AUTO_VIEWER_CAD_FONTS } from "../lib/autoviewer-fonts";
import { md5, hmacMd5 } from "../lib/mcrypt";
import { resolveFileSource } from "../lib/source";
import type { SourceRef } from "../lib/source";
import { AUTH_DOWNLOAD, AUTH_EDIT, AUTH_VIEW, getGroupAuthValue, getPersonalAuthValue, hasAuth } from "../lib/source-auth";
import { ioClientOf } from "../lib/io";
import type { IoClient } from "../lib/io";
import { parseShareLinkRel, joinShareRealPath } from "../lib/share-core";
import { handleAdminer } from "../routes/adminer";
import {
  msgWarningTableHandler,
  msgWarningActionHandler,
  msgWarningNoticeHandler,
  msgWarningAutoTaskHandler,
  msgWarningTaskInfoHandler,
  msgWarningMessageHandler,
  msgWarningSendTypeHandler,
} from "../lib/msg-warning";


import { HTML_HEADERS, OFFICE_APP_ASSETS, OFFICE_APP_MAP, OFFICE_DOC_TYPES, authUserById, b64Decode, b64Encode, b64urlBytes, b64urlText, bishengFilePostHandler, bishengSaveHandler, checkOnlyOfficeToken, drawioSaveHandler, ensureFileViewApiKey, epubAttr, epubJoinPath, epubReaderCoverHandler, epubZipFile, errorPage, extractEpubCover, fileOutRel, fileOutUrl, fileStreamResponse, fileViewLinkOut, fileViewSaveUrl, htmlEscape, isDomainHost, isMobileUA, jsDoubleEscape, jsEscape, loadTemplate, officeAppAssets, officeDocType, officeEditorOpt, officeFileTypeAlias, officeViewerAllowExt, officeViewerIndex, officeViewerLng, onlyOfficeApiKey, onlyOfficeApiServer, onlyOfficeFileHandler, onlyOfficeJwt, onlyOfficeSaveHandler, onlyOfficeToken, photopeaSaveHandler, pluginFileInfo, readFileText, readShareFileBytesForCover, realPathOf, renderAutoViewer, renderBisheng, renderDrawio, renderEmlViewer, renderEpubReader, renderKodApp, renderOfficeLive, renderOfficeViewer, renderOnlyOffice, renderPdfjs, renderPhotopea, renderSimpleClock, renderWebodf, replaceAll, resolveFileKey, s3ConfigOf, shareFileKeyOf, sourceAuthOf, streamFileByToken } from "./plugin-core";
import type { Vars } from "./plugin-core";
import { YZ_OFFICE_CONVERT, YZ_OFFICE_TTL, YZ_OFFICE_UPLOAD, pluginCacheDel, pluginCacheGet, pluginCacheSet, readFileBytes, renderYzOffice, yzOfficeConvert, yzOfficeGetFileHandler, yzOfficeNewTask, yzOfficeRestartHandler, yzOfficeRunTask, yzOfficeTaskHandler, yzOfficeTaskKey, yzOfficeUpload } from "./plugin-cloud";

export const FILETHUMB_WEB_EXTS = ["gif", "png", "bmp", "jpe", "jpeg", "jpg", "webp", "avif"];

export async function fileThumbCoverHandler(c: any): Promise<Response> {
  const rawPath = c.req.query("path") || "";
  const user = c.get("currentUser") as AuthUser | undefined;
  if (!user || !rawPath) return c.body("Invalid file path: " + rawPath, 200, { "Content-Type": "text/plain" });

  const src = await resolveFileSource(c.env, user, rawPath);
  if (!src.ok) return c.body("Invalid file path: " + rawPath, 200, { "Content-Type": "text/plain" });

  const name = src.relPath.split("/").filter(Boolean).pop() || "file";
  const ext = (name.split(".").pop() || "").toLowerCase();

  const key = keyFromBase(src.source.baseKey, src.relPath);
  const s3 = s3ConfigOf(src.source);
  let obj: any = null;
  if (s3) {
    const g = await s3.get(key).catch(() => null);
    if (g) obj = { body: g.body, writeHttpMetadata(_h: Headers) {} };
  } else {
    obj = await c.env.FILES.get(key).catch(() => null);
  }
  if (!obj) return c.body("Invalid file path: " + rawPath, 200, { "Content-Type": "text/plain" });

  if (FILETHUMB_WEB_EXTS.includes(ext)) {
    return fileStreamResponse(c, obj, name, "inline", false, true);
  }
  return c.body("convert error!", 200, { "Content-Type": "text/plain" });
}

export async function fileThumbVideoSmallHandler(c: any): Promise<Response> {
  return c.body("", 200, { "Content-Type": "application/json" });
}

export async function oauthCallbackHandler(c: any): Promise<Response> {
  const tpl = await loadTemplate(c.env.ASSETS, "plugins/oauth/static/oauth/index.html");
  if (!tpl) return c.json({ code: false, data: "oauth template not found" });
  return c.body(tpl, 200, { "Content-Type": "text/html; charset=utf-8" });
}

export function checkPageHtml(title: string, rows: Array<{ label: string; ok: boolean; desc?: string }>): string {
  const items = rows
    .map(
      (r) =>
        `<div class="row"><span class="ico ${r.ok ? "ok" : "err"}">${r.ok ? "✓" : "✕"}</span>` +
        `<b>${r.label}</b>${r.desc ? `<div class="desc">${r.desc}</div>` : ""}</div>`
    )
    .join("");
  return `<!DOCTYPE html><html><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${title}</title><style>
body{margin:0;background:#f0f2f5;font-size:13px;color:#666;font-family:system-ui,-apple-system,sans-serif}
.panel{width:78%;max-width:720px;margin:5% auto;background:#fff;border-radius:4px;padding:32px 40px;box-shadow:0 5px 20px rgba(0,0,0,.05)}
h2{margin:0 0 20px;font-size:20px;color:#222;border-left:4px solid #2196F3;padding-left:12px}
.row{margin-bottom:16px;line-height:22px}
.row b{color:#333;font-weight:500}
.ico{display:inline-block;width:20px;font-weight:700;margin-right:6px}
.ico.ok{color:#52c41a}.ico.err{color:#f5222d}
.desc{color:#999;margin-left:26px}
</style></head><body><div class="panel"><h2>${title}</h2>${items}</div></body></html>`;
}

export const WORKER_MEDIA_LIMIT = "当前运行环境 (Cloudflare Worker) 不支持 shell_exec / ffmpeg / imaginary，无法生成视频截图与视频转码；图片缩略图由浏览器直接加载原图。";

export async function fileThumbCheckHandler(c: any): Promise<Response> {
  if ((c.req.query("action") || "") === "stopAll") {
    return c.body("Success !", 200, { "Content-Type": "text/plain; charset=utf-8" });
  }
  if (c.req.query("check") !== undefined) {
    // 001: 带 check 时返回 JSON 检测结果, 前端据此显示红/绿
    return c.json({ code: false, data: WORKER_MEDIA_LIMIT });
  }
  return c.body(
    checkPageHtml("缩略图服务检测", [
      { label: "imaginary 图片服务", ok: false, desc: "Worker 无外部图片处理服务，图片走原图预览" },
      { label: "ffmpeg 视频转码", ok: false, desc: "Worker 无二进制执行能力，视频不做转码/截图" },
      { label: "shell_exec / proc_open", ok: false, desc: WORKER_MEDIA_LIMIT },
    ]),
    200,
    HTML_HEADERS
  );
}

export async function fileThumbVideoPreviewHandler(c: any): Promise<Response> {
  return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
}

export const OAUTH_BIND_TYPES = ["qq", "weixin", "github", "google", "facebook"];

export async function oauthBindHandler(c: any): Promise<Response> {
  const user = c.get("currentUser") as AuthUser | undefined;
  if (!user) return c.json({ code: false, data: t("user.notLogin") });
  const body = (await c.req.parseBody().catch(() => ({}))) as Record<string, string>;
  const get = (k: string) => String(body[k] ?? c.req.query(k) ?? "");
  const method = get("method");
  const type = get("type");

  if (method === "bindInfo") {
    const opts = await getAllUserOptions(c.env.DB, Number(user.id), "bind");
    const bind: Record<string, number> = {};
    for (const item of OAUTH_BIND_TYPES) bind[`${item}Bind`] = opts[`${item}Unionid`] ? 1 : 0;
    // 001 isEmptyPwd: 空密码账号不允许解绑
    const row = (await c.env.DB.prepare("SELECT password_hash FROM users WHERE id = ?")
      .bind(user.id)
      .first()) as { password_hash?: string } | null;
    const emptyPwd = row?.password_hash ? 0 : 1;
    return c.json({ code: true, data: { bind, emptyPwd } });
  }

  if (method === "unbind") {
    if (!OAUTH_BIND_TYPES.includes(type)) return c.json({ code: false, data: t("user.bindTypeError") });
    const row = (await c.env.DB.prepare("SELECT password_hash FROM users WHERE id = ?")
      .bind(user.id)
      .first()) as { password_hash?: string } | null;
    if (!row?.password_hash) return c.json({ code: false, data: t("user.unbindWarning") });
    await deleteUserOption(c.env.DB, Number(user.id), `${type}Unionid`, "bind");
    await deleteUserOption(c.env.DB, Number(user.id), `${type}Info`, "bind");
    return c.json({ code: true, data: t("explorer.success") });
  }

  // oauth: 001 会向 kodapi 换取第三方授权地址; 本版本未接入第三方开放平台
  if (method === "oauth" || method === "bind" || method === "bindApi") {
    if (!OAUTH_BIND_TYPES.includes(type)) return c.json({ code: false, data: t("common.invalidParam") });
    return c.json({ code: false, data: "第三方账号登录/绑定未接入（当前版本无 kodapi 授权服务）" });
  }
  return c.json({ code: false, data: `${t("common.invalidParam")}[method]` });
}

export const STORE_IMPORT_LIMIT =
  "Cloudflare Worker 环境没有本地文件系统与后台任务队列，无法执行批量存储导入；请在「存储管理」中直接挂载对象存储后使用。";

export async function storeImportCheckHandler(c: any): Promise<Response> {
  const params = (await c.req.parseBody().catch(() => ({}))) as Record<string, string>;
  const pathFrom = String(params.pathFrom || c.req.query("pathFrom") || "");
  // 001 check: 只接受 KodIO 路径 {io:N}/path
  if (!/^\{io:\d+\}/.test(pathFrom)) return c.json({ code: false, data: t("storeImport.main.ioPathErr") });
  return c.json({ code: false, data: STORE_IMPORT_LIMIT });
}

export async function storeImportStartHandler(c: any): Promise<Response> {
  return c.json({ code: false, data: STORE_IMPORT_LIMIT });
}

export async function storeImportLogGetHandler(c: any): Promise<Response> {
  return c.json({ code: true, data: [] });
}

export async function storeImportFileHashSetHandler(c: any): Promise<Response> {
  return c.json({ code: true, data: "" });
}

export const LIBREOFFICE_LIMIT = "当前运行环境 (Cloudflare Worker) 无法执行 soffice 命令，Office 文档不走 LibreOffice 转换；请使用 Office 阅读器或 OnlyOffice 插件预览。";

export async function officeViewerLibreOfficeCheckHandler(c: any): Promise<Response> {
  if (c.req.query("check") !== undefined) return c.json({ code: false, data: LIBREOFFICE_LIMIT });
  return c.body(
    checkPageHtml("LibreOffice 检测", [
      { label: "检测结果", ok: false, desc: "未通过" },
      { label: "soffice 可执行文件", ok: false, desc: LIBREOFFICE_LIMIT },
    ]),
    200,
    HTML_HEADERS
  );
}

export async function onlyOfficeCheckHandler(c: any): Promise<Response> {
  const meta = await getPluginMeta(c.env.DB, "OnlyOffice").catch(() => null);
  const serverApi = String(meta?.config?.serverApi || "").trim().replace(/\/+$/, "");
  if (!serverApi) {
    return c.body(
      checkPageHtml("OnlyOffice 服务检测", [
        { label: "文档服务地址", ok: false, desc: "未配置 serverApi，请先在插件设置中填写 Document Server 地址" },
      ]),
      200,
      HTML_HEADERS
    );
  }
  let ok = false;
  let desc = "";
  try {
    // Document Server 自带的健康检查端点, 返回 true
    const res = await fetch(`${serverApi}/healthcheck`, { signal: AbortSignal.timeout?.(5000) } as any);
    const text = (await res.text()).trim();
    ok = res.ok && /true/i.test(text);
    desc = ok ? "" : `HTTP ${res.status} ${text.slice(0, 120)}`;
  } catch (e: any) {
    desc = String(e?.message || e);
  }
  return c.body(
    checkPageHtml("OnlyOffice 服务检测", [
      { label: "文档服务地址", ok: true, desc: serverApi },
      { label: "健康检查 /healthcheck", ok, desc: desc || "连接正常" },
    ]),
    200,
    HTML_HEADERS
  );
}

export async function webdavDownloadHandler(c: any): Promise<Response> {
  const file = await loadTemplate(c.env.ASSETS, "plugins/webdav/static/webdav.cmd");
  if (!file) return c.json({ code: false, data: "webdav.cmd not found" });
  return c.body(file, 200, {
    "Content-Type": "application/octet-stream",
    "Content-Disposition": 'attachment; filename="webdav.cmd"',
  });
}

export async function webdavAuthEchoHandler(c: any): Promise<Response> {
  const auth = c.req.header("authorization") || "";
  return c.body(auth, 200, { "Content-Type": "text/plain; charset=utf-8" });
}

export const PLUGIN_CANONICAL_NAMES = [
  "pdfjs", "simpleClock", "webodf", "officeViewer", "OnlyOffice", "autoViewer",
  "excalidraw", "minder", "tuiImage", "svgEditor", "drawio", "Photopea", "bisheng",
  "officeLive", "yzOffice", "fileThumb", "adminer", "oauth", "msgWarning", "storeImport", "webdav",
  "epubReader",
];

export function normalizePluginName(raw: string): string {
  const lower = String(raw || "").toLowerCase();
  return PLUGIN_CANONICAL_NAMES.find((n) => n.toLowerCase() === lower) || raw;
}

export async function pluginHandler(c: any) {
  const name = normalizePluginName(c.req.param("name"));
  const act = c.req.param("act") || "";
  const rawPath = c.req.query("path") || "";
  const fileName = c.req.query("name") || "";
  const ext = (c.req.query("ext") || "").toLowerCase();

  const appHost = getAppHost(c);
  const staticPath = getStaticHost(c);
  // 已登录用户优先用其 DB 中保存的语言配置兜底(cookie kodUserLanguage 缺失时,
  // 避免被浏览器 Accept-Language 覆盖成英文/其他语言)。
  const curUser = c.get("currentUser") as AuthUser | undefined;
  let userConfigLang = "";
  if (curUser && curUser.config_json) {
    try {
      userConfigLang = String(JSON.parse(curUser.config_json).language || "");
    } catch {
      userConfigLang = "";
    }
  }
  const lang = detectLang(c, userConfigLang);

  // 通用匿名文件流端点(001 filePathLinkOut 契约, fileView apiKey 签名, 中间件已放行)
  if (act === "fileOut") return streamFileByToken(c, c.req.query());

  if (name === "pdfjs") {
    return renderPdfjs(c, { rawPath, fileName, ext, appHost, staticPath, lang });
  }

  if (name === "simpleClock") {
    return renderSimpleClock(c, { staticPath });
  }

  if (name === "webodf") {
    return renderWebodf(c, { rawPath, fileName, ext, appHost, staticPath, lang });
  }

  if (name === "emlViewer") {
    return renderEmlViewer(c, { rawPath, fileName, ext, appHost, staticPath, lang });
  }

  if (name === "epubReader") {
    if (act === "cover") return epubReaderCoverHandler(c);
    return renderEpubReader(c, { rawPath, fileName, appHost, staticPath, lang });
  }

  if (name === "officeViewer") {
    if (act === "editApp") {
      // no office editor is configured; keep the viewer read-only
      return c.json({ code: false, data: "没有有效的文件编辑方式" });
    }
    // plugin/officeViewer/libreOffice/index/check → 重写后 act=libreOffice
    if (act === "libreOffice") return officeViewerLibreOfficeCheckHandler(c);
    const lng = await officeViewerLng(c.env.ASSETS, lang);
    return officeViewerIndex(c, { rawPath, fileName, ext, appHost, staticPath, lang }, lng);
  }

  if (name === "OnlyOffice") {
    // file/save 为匿名端点(中间件已放行), 这里独立处理
    if (act === "file") return onlyOfficeFileHandler(c);
    if (act === "save") return onlyOfficeSaveHandler(c);
    if (act === "check") return onlyOfficeCheckHandler(c);
    return renderOnlyOffice(c, { rawPath, fileName, ext, appHost, staticPath, lang });
  }

  if (name === "autoViewer") {
    return renderAutoViewer(c, { rawPath, fileName, ext, appHost, staticPath, lang });
  }

  if (name === "excalidraw" || name === "minder" || name === "tuiImage") {
    return renderKodApp(c, { rawPath, fileName, appHost, staticPath, lang }, name);
  }

  if (name === "svgEditor") {
    return renderKodApp(c, { rawPath, fileName, appHost, staticPath, lang }, name, "static/template.tpl.html");
  }

  if (name === "drawio") {
    if (act === "save") return drawioSaveHandler(c);
    return renderDrawio(c, { rawPath, fileName, appHost, staticPath, lang });
  }

  if (name === "Photopea") {
    if (act === "saveImg") return photopeaSaveHandler(c);
    return renderPhotopea(c, { rawPath, fileName, ext, appHost, staticPath, lang });
  }

  if (name === "bisheng") {
    if (act === "save") return bishengSaveHandler(c);
    if (act === "filePost") return bishengFilePostHandler(c);
    return renderBisheng(c, { rawPath, fileName, ext, appHost, staticPath, lang });
  }

  if (name === "officeLive") {
    return renderOfficeLive(c, { rawPath, fileName, appHost });
  }

  if (name === "yzOffice") {
    if (act === "task") return yzOfficeTaskHandler(c);
    if (act === "restart") return yzOfficeRestartHandler(c);
    if (act === "getFile") return yzOfficeGetFileHandler(c);
    return renderYzOffice(c, { rawPath, fileName, appHost, staticPath, lang });
  }

  if (name === "fileThumb") {
    if (act === "cover") return fileThumbCoverHandler(c);
    if (act === "videoSmall") return fileThumbVideoSmallHandler(c);
    if (act === "check") return fileThumbCheckHandler(c);
    if (act === "videoPreview") return fileThumbVideoPreviewHandler(c);
    return c.json({ code: false, data: "未知插件" });
  }

  if (name === "adminer") {
    return handleAdminer(c, act, appHost, staticPath);
  }

  if (name === "oauth") {
    if (act === "callback") return oauthCallbackHandler(c);
    if (act === "bind") return oauthBindHandler(c);
    return c.json({ code: false, data: "未知插件" });
  }

  if (name === "msgWarning") {
    if (act === "table") return msgWarningTableHandler(c);
    if (act === "action") return msgWarningActionHandler(c);
    if (act === "notice") return msgWarningNoticeHandler(c);
    if (act === "autoTask") return msgWarningAutoTaskHandler(c);
    if (act === "taskInfo") return msgWarningTaskInfoHandler(c);
    if (act === "message") return msgWarningMessageHandler(c);
    if (act === "sendType") return msgWarningSendTypeHandler(c);
    return c.json({ code: false, data: "未知插件" });
  }

  if (name === "storeImport") {
    if (act === "check") return storeImportCheckHandler(c);
    if (act === "start") return storeImportStartHandler(c);
    if (act === "logGet") return storeImportLogGetHandler(c);
    if (act === "fileHashSet") return storeImportFileHashSetHandler(c);
    return c.json({ code: false, data: "未知插件" });
  }

  if (name === "webdav") {
    if (act === "download") return webdavDownloadHandler(c);
    if (act === "check") return webdavAuthEchoHandler(c);
    return c.json({ code: false, data: "未知插件" });
  }

  return c.json({ code: false, data: "未知插件" });
}