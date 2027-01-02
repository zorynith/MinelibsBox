/**
 * Plugin cloud services: yzOffice / online converters (extracted from plugin-core.ts).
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

export const YZ_OFFICE_UPLOAD = "https://www.yozodcs.com/fcscloud/file/upload";

export const YZ_OFFICE_CONVERT = "https://www.yozodcs.com/fcscloud/composite/convert";

export const YZ_OFFICE_TTL = 2 * 3600;

export async function pluginCacheGet(db: D1Database, id: string): Promise<any | null> {
  const now = Math.floor(Date.now() / 1000);
  const row = await db
    .prepare(`SELECT data FROM plugin_cache WHERE id = ? AND expire_at > ?`)
    .bind(id, now)
    .first()
    .catch(() => null);
  if (!row) return null;
  try {
    return JSON.parse((row as { data: string }).data);
  } catch {
    return null;
  }
}

export async function pluginCacheSet(db: D1Database, id: string, value: any, ttlSec = YZ_OFFICE_TTL): Promise<void> {
  const expireAt = Math.floor(Date.now() / 1000) + ttlSec;
  await db
    .prepare(
      `INSERT INTO plugin_cache (id, data, expire_at) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET data = excluded.data, expire_at = excluded.expire_at`
    )
    .bind(id, JSON.stringify(value), expireAt)
    .run()
    .catch(() => null);
}

export async function pluginCacheDel(db: D1Database, id: string): Promise<void> {
  await db.prepare(`DELETE FROM plugin_cache WHERE id = ?`).bind(id).run().catch(() => null);
}

export function yzOfficeTaskKey(userID: number, rawPath: string): string {
  return "yzOffice:" + userID + ":" + md5(realPathOf(rawPath));
}

export async function readFileBytes(c: any, user: AuthUser, rawPath: string, name?: string): Promise<{ buf: ArrayBuffer; name: string } | null> {
  const src = await resolveFileSource(c.env, user, rawPath);
  if (!src.ok) return null;
  const key = keyFromBase(src.source.baseKey, src.relPath);
  const s3 = s3ConfigOf(src.source);
  let buf: ArrayBuffer | null = null;
  if (s3) {
    const g = await s3.get(key).catch(() => null);
    if (g) buf = await new Response(g.body).arrayBuffer();
  } else {
    const o = await c.env.FILES.get(key).catch(() => null);
    if (o) buf = await o.arrayBuffer();
  }
  if (!buf) return null;
  const fname = name || src.relPath.split("/").filter(Boolean).pop() || "file";
  return { buf, name: fname };
}

export async function yzOfficeUpload(c: any, user: AuthUser, rawPath: string, name: string): Promise<{ data: any } | null> {
  const f = await readFileBytes(c, user, rawPath, name);
  if (!f) return null;
  const fd = new FormData();
  fd.append("file", new Blob([f.buf]), f.name);
  const res = await fetch(YZ_OFFICE_UPLOAD, { method: "POST", body: fd }).catch(() => null);
  if (!res || !res.ok) return null;
  const j = await res.json().catch(() => null);
  if (!j) return null;
  return { data: j };
}

export async function yzOfficeConvert(task: any): Promise<{ data: any } | null> {
  const rel = task?.steps?.[0]?.result?.data?.data;
  if (!rel) return null;
  const body = new URLSearchParams({
    srcRelativePath: String(rel),
    convertType: "61",
    isDccAsync: "1",
    isCopy: "1",
    isShowTitle: "0",
    isDelSrc: "1",
  }).toString();
  const res = await fetch(YZ_OFFICE_CONVERT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
    body,
  }).catch(() => null);
  if (!res || !res.ok) return null;
  const j = await res.json().catch(() => null);
  if (!j) return null;
  return { data: j };
}

export function yzOfficeNewTask(rawPath: string): any {
  return {
    currentStep: 0,
    success: 0,
    taskUuid: md5(rawPath + String(Date.now()) + String(Math.random())),
    steps: [
      { name: "upload", process: "uploadProcess", status: 0, result: "" },
      { name: "convert", process: "convert", status: 0, result: "" },
    ],
  };
}

export async function yzOfficeRunTask(c: any, user: AuthUser, rawPath: string, fileName: string): Promise<{ task?: any; error?: string }> {
  const key = yzOfficeTaskKey(user.id, rawPath);
  let task = await pluginCacheGet(c.env.DB, key);
  if (!task || !Array.isArray(task.steps)) {
    task = yzOfficeNewTask(rawPath);
  }

  for (let i = task.currentStep || 0; i < task.steps.length; i++) {
    const item = task.steps[i];
    task.currentStep = i;
    if (item.status === 2) continue;
    const result = item.name === "upload" ? await yzOfficeUpload(c, user, rawPath, fileName) : await yzOfficeConvert(task);
    if (!result || result.data === undefined) {
      await pluginCacheSet(c.env.DB, key, task);
      return { error: "explorer.error" };
    }
    item.result = result.data;
    item.status = 2;
    await pluginCacheSet(c.env.DB, key, task);
  }

  task.currentStep = task.steps.length - 1;
  task.success = 1;
  await pluginCacheSet(c.env.DB, key, task);
  return { task };
}

export async function renderYzOffice(c: any, params: { rawPath: string; fileName: string; appHost: string; staticPath: string; lang: string }) {
  const { rawPath, fileName, appHost, staticPath, lang } = params;
  const lng = await loadPluginLang(c.env.ASSETS, "yzOffice", lang);
  const title = lng["yzOffice.meta.title"] || "永中office在线预览";
  const isShare = rawPath.indexOf("{shareItemLink:") === 0;
  const user = c.get("currentUser") as AuthUser | undefined;
  if (!rawPath) return c.body(errorPage(title, "explorer.share.errorParam"), 200, HTML_HEADERS);
  if (!isShare && !user) return c.body(errorPage(title, "未登录"), 200, HTML_HEADERS);

  // 已完成: 读取缓存的 viewUrl
  if (user) {
    const key = yzOfficeTaskKey(user.id, rawPath);
    const task = await pluginCacheGet(c.env.DB, key);
    if (task && task.success) {
      const info = task.steps[task.steps.length - 1]?.result;
      const viewUrl = info && info.data && info.data.viewUrl;
      if (info && (info.errorcode || !viewUrl)) {
        await pluginCacheDel(c.env.DB, key);
        return c.body(errorPage(title, info.message || lng["yzOffice.Main.invalidUrl"] || "无效的请求地址"), 200, HTML_HEADERS);
      }
      if (viewUrl) return c.redirect(viewUrl, 302);
    }
  }

  const tpl = await loadTemplate(c.env.ASSETS, "plugins/yzOffice/static/index.html");
  if (!tpl) return c.json({ code: false, data: "yzOffice template not found" });

  const pluginHost = `${staticPath}plugins/yzOffice/`;
  const apiBase = `${appHost}index.php?plugin/yzOffice/`;

  const html = replaceAll(tpl, [
    ["@@title@@", htmlEscape(title)],
    ["@@pluginHost@@", pluginHost],
    ["@@appName@@", htmlEscape(lng["yzOffice.meta.name"] || "永中office")],
    ["@@pathJs@@", jsEscape(rawPath)],
    ["@@apiBase@@", jsEscape(apiBase)],
    ["@@lngTransfer@@", htmlEscape(lng["yzOffice.Main.transfer"] || "1.数据传输中,请稍后...")],
    ["@@LNG@@", JSON.stringify({
      error: lng["explorer.error"] || (lang === "en" ? "Operation failed" : "操作失败！"),
      transfer: lng["yzOffice.Main.transfer"] || "1.数据传输中,请稍后...",
      converting: lng["yzOffice.Main.converting"] || "2.文件转换中,请稍后...",
      uploadError: lng["yzOffice.Main.uploadError"] || "上传失败!",
      convert: lng["yzOffice.Main.convert"] || "正在转换,请稍后...",
      transferAgain: lng["yzOffice.Main.transferAgain"] || "重新转换",
    })],
  ]);
  return c.body(html, 200, HTML_HEADERS);
}

export async function yzOfficeTaskHandler(c: any): Promise<Response> {
  const rawPath = c.req.query("path") || "";
  const fileName = c.req.query("name") || "";
  const user = c.get("currentUser") as AuthUser | undefined;
  if (!user) return c.json({ code: false, data: "common.noPermission" });
  if (!rawPath) return c.json({ code: false, data: "explorer.share.errorParam" });
  const res = await yzOfficeRunTask(c, user, rawPath, fileName);
  if (res.error) return c.json({ code: false, data: res.error });
  return c.json({ code: true, data: res.task });
}

export async function yzOfficeRestartHandler(c: any): Promise<Response> {
  const rawPath = c.req.query("path") || "";
  const user = c.get("currentUser") as AuthUser | undefined;
  if (!user || !rawPath) return c.json({ code: false, data: "explorer.share.errorParam" });
  await pluginCacheDel(c.env.DB, yzOfficeTaskKey(user.id, rawPath));
  return c.json({ code: true, data: "success" });
}

export async function yzOfficeGetFileHandler(c: any): Promise<Response> {
  const rawPath = c.req.query("path") || "";
  const file = c.req.query("file") || "";
  const user = c.get("currentUser") as AuthUser | undefined;
  if (!user || !rawPath || !file) return c.json({ code: false, data: "explorer.share.errorParam" });
  const task = await pluginCacheGet(c.env.DB, yzOfficeTaskKey(user.id, rawPath));
  const viewUrl = task?.steps?.slice(-1)?.[0]?.result?.data?.viewUrl;
  if (!viewUrl) return c.json({ code: false, data: "explorer.error" });
  const base = String(viewUrl).replace(/\/[^/]*$/, "/");
  let target = "";
  try {
    target = new URL(file.replace(/^\.\//, ""), base).toString();
  } catch {
    return c.json({ code: false, data: "explorer.share.errorParam" });
  }
  const res = await fetch(target).catch(() => null);
  if (!res || !res.ok) return c.json({ code: false, data: "common.pathNotExists" });
  const headers = new Headers();
  const ct = res.headers.get("Content-Type");
  if (ct) headers.set("Content-Type", ct);
  return new Response(res.body, { status: res.status, headers });
}
