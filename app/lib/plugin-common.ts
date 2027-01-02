/**
 * Plugin 公共辅助：路径/模板/办公资源常量与文件流令牌辅助。
 */
import { sha256Hex } from "../lib/hash";
import type { AuthUser } from "../lib/auth";
import { getAppHost } from "../lib/user-system";
import { loadLangPack } from "../lib/i18n-lang";
import { loadPluginLang } from "../lib/plugins";
import { getUserFileKey, keyFromBase } from "../lib/r2";
import { fileStreamResponse } from "../lib/file-stream";
import { getShareByHash } from "../lib/share";
import { getPluginMeta, getUserById, setPluginConfig } from "../lib/db";
import { resolveFileSource } from "../lib/source";
import type { SourceRef } from "../lib/source";
import { AUTH_VIEW, getGroupAuthValue, getPersonalAuthValue, hasAuth } from "../lib/source-auth";
import { ioClientOf } from "../lib/io";
import type { IoClient } from "../lib/io";
import { parseShareLinkRel, joinShareRealPath } from "../lib/share-core";

export type Vars = { currentUser: AuthUser };

export function htmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export async function loadTemplate(assets: Fetcher, path: string): Promise<string | null> {
  try {
    const res = await assets.fetch(new Request(`https://assets.local/${path}`));
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

export function replaceAll(tpl: string, pairs: Array<[string, string]>): string {
  let out = tpl;
  for (const [k, v] of pairs) out = out.split(k).join(v);
  return out;
}

export function fileOutUrl(appHost: string, rawPath: string): string {
  const m = rawPath.match(/\{shareItemLink:([-\w]+)\}/);
  if (m) {
    // 分享落地页 guest 场景: 走公开的 share/fileOut, 无需登录。
    return `${appHost}index.php?explorer/share/fileOut&shareID=${encodeURIComponent(m[1])}&path=${encodeURIComponent(rawPath)}`;
  }
  return `${appHost}index.php?explorer/index/fileOut&path=${encodeURIComponent(rawPath)}`;
}

export function fileOutRel(rawPath: string): string {
  const m = rawPath.match(/\{shareItemLink:([-\w]+)\}/);
  if (m) {
    return `/index.php?explorer/share/fileOut&shareID=${encodeURIComponent(m[1])}&path=${encodeURIComponent(rawPath)}`;
  }
  return `/index.php?explorer/index/fileOut&path=${encodeURIComponent(rawPath)}`;
}

export async function shareFileKeyOf(env: Env, rawPath: string): Promise<string | null> {
  const m = rawPath.match(/\{shareItemLink:([-\w]+)\}/);
  if (!m) return null;
  const share = await getShareByHash(env.DB, m[1]);
  if (!share) return null;
  const rel = parseShareLinkRel(share, rawPath);
  if (rel === null || rel.endsWith("/")) return null;
  const owner = (await getUserById(env.DB, share.userID)) as { username: string } | null;
  if (!owner) return null;
  return getUserFileKey(owner.username, joinShareRealPath(share.sourcePath, rel));
}

export async function resolveFileKey(c: any, rawPath: string): Promise<string | null> {
  if (rawPath.indexOf("{shareItemLink:") === 0) {
    return shareFileKeyOf(c.env, rawPath);
  }
  const user = c.get("currentUser") as { username: string } | undefined;
  return user ? getUserFileKey(user.username, realPathOf(rawPath)) : null;
}

export function realPathOf(raw: string): string {
  let p = (raw || "").replace(/\\/g, "/").replace(/\/+/g, "/");
  if (!p) p = "/";
  const m = p.match(/^\{source:(home|\d+)\}(.*)$/);
  if (m) {
    const rest = m[2].replace(/^\/+/, "");
    return rest ? "/" + rest : "/";
  }
  if (p.startsWith("{")) return "/";
  if (!p.startsWith("/")) p = "/" + p;
  return p;
}

export function errorPage(title: string, message: string): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${htmlEscape(title)}</title>
<style>body{font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#f5f5f5}.box{text-align:center;padding:40px;background:#fff;border-radius:8px;box-shadow:0 2px 12px rgba(0,0,0,.1)}h1{font-size:20px;margin:0 0 12px;color:#333}p{font-size:14px;color:#666}</style>
</head><body><div class="box"><h1>${htmlEscape(title)}</h1><p>${htmlEscape(message)}</p></div></body></html>`;
}

export const HTML_HEADERS = { "Content-Type": "text/html; charset=utf-8" };

export async function officeViewerLng(assets: Fetcher, lang: string): Promise<Record<string, string>> {
  const pack = await loadPluginLang(assets, "officeViewer", lang);
  let commonEdit = lang === "en" ? "Edit" : "编辑";
  let wordLoading = lang === "en" ? "Loading..." : "加载中...";
  const global = await loadLangPack(assets, lang);
  if (global) {
    if (global["common.edit"]) commonEdit = global["common.edit"];
    if (global["explorer.wordLoading"]) wordLoading = global["explorer.wordLoading"];
  }
  pack["common.edit"] = commonEdit;
  pack["explorer.wordLoading"] = wordLoading;
  return pack;
}

export const OFFICE_APP_MAP: Record<string, string> = {
  docx: "mammothjs",
  doc: "mammothjs",
  xlsx: "luckysheet",
  xls: "luckysheet",
  csv: "luckysheet",
  pptx: "pptxjs",
  ppt: "pptxjs",
};

export const OFFICE_APP_ASSETS: Record<string, Array<[string, "css" | "js"]>> = {
  mammothjs: [
    ["mammothjs/mammoth.browser.mb.1.4.20.min.js", "js"],
    ["mammothjs/index.css", "css"],
    ["mammothjs/index.js", "js"],
  ],
  luckysheet: [
    ["luckysheet/plugins/css/pluginsCss.css", "css"],
    ["luckysheet/plugins/plugins.css", "css"],
    ["luckysheet/css/luckysheet.css", "css"],
    ["luckysheet/assets/iconfont/iconfont.min.css", "css"],
    ["luckysheet/index.css", "css"],
    ["luckysheet/plugins/js/plugin.js", "js"],
    ["luckysheet/luckysheet.umd.js", "js"],
    ["luckysheet/luckyexcel.umd.min.js", "js"],
    ["sheetjs/xlsx.core.min.js", "js"],
    ["exceljs/exceljs.min.js", "js"],
    ["luckysheet/utils.js", "js"],
    ["luckysheet/index.js", "js"],
  ],
  pptxjs: [
    ["pptxjs/css/pptxjs.css", "css"],
    ["pptxjs/css/nv.d3.min.css", "css"],
    ["pptxjs/index.css", "css"],
    ["pptxjs/js/jquery-1.11.3.min.js", "js"],
    ["pptxjs/js/jszip.min.js", "js"],
    ["pptxjs/js/filereader.js", "js"],
    ["pptxjs/js/d3.min.js", "js"],
    ["pptxjs/js/nv.d3.min.js", "js"],
    ["pptxjs/js/dingbat.js", "js"],
    ["pptxjs/js/pptxjs.mb.1.21.1.min.js", "js"],
    ["pptxjs/js/divs2slides.min.js", "js"],
    ["pptxjs/utils.js", "js"],
    ["pptxjs/index.js", "js"],
  ],
  sheetjs: [
    ["sheetjs/index.css", "css"],
    ["sheetjs/xlsx.core.min.js", "js"],
    ["sheetjs/index.js", "js"],
  ],
};

export function officeAppAssets(pluginHost: string, app: string): string {
  const assets = OFFICE_APP_ASSETS[app] || [];
  return assets
    .map(([rel, kind]) => {
      const src = pluginHost + "static/weboffice/" + rel;
      return kind === "css"
        ? `<link rel="stylesheet" href="${src}">`
        : `<script src="${src}"></script>`;
    })
    .join("\n\t");
}

export async function pluginFileInfo(c: any, rawPath: string): Promise<{ size: number; contentType: string; lastModified: string | null } | null> {
  if (rawPath.indexOf("{shareItemLink:") === 0) {
    const key = await shareFileKeyOf(c.env, rawPath);
    if (!key) return null;
    const o = await c.env.FILES.head(key).catch(() => null);
    return o ? { size: o.size, contentType: o.httpMetadata?.contentType || "", lastModified: o.uploaded ? o.uploaded.toISOString() : null } : null;
  }
  const user = c.get("currentUser") as AuthUser | undefined;
  if (!user) return null;
  const src = await resolveFileSource(c.env, user, rawPath);
  if (!src.ok) return null;
  const key = keyFromBase(src.source.baseKey, src.relPath);
  const io = ioClientOf(src.source);
  if (io) return io.head(key);
  const o = await c.env.FILES.head(key).catch(() => null);
  return o ? { size: o.size, contentType: o.httpMetadata?.contentType || "", lastModified: o.uploaded ? o.uploaded.toISOString() : null } : null;
}

export async function ensureFileViewApiKey(env: Env): Promise<string> {
  const meta = await getPluginMeta(env.DB, "fileView");
  if (meta?.config?.apiKey) return String(meta.config.apiKey);
  const key = Array.from(crypto.getRandomValues(new Uint8Array(8)))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const cur = await getPluginMeta(env.DB, "fileView");
  if (cur?.config?.apiKey) return String(cur.config.apiKey);
  await setPluginConfig(env.DB, "fileView", { apiKey: key });
  return key;
}

export async function authUserById(env: Env, uid: string | number): Promise<AuthUser | null> {
  const id = parseInt(String(uid), 10);
  if (!Number.isInteger(id) || id <= 0) return null;
  const row: any = await getUserById(env.DB, id);
  if (!row) return null;
  return {
    id: row.id as number,
    username: row.username as string,
    nickname: (row.nickname as string) || (row.username as string),
    email: (row.email as string) || "",
    phone: (row.phone as string) || "",
    avatar: (row.avatar as string) || "",
    sex: (row.sex as number) || 0,
    role: (row.role as string) || "user",
    status: (row.status as number) ?? 1,
    config_json: (row.config_json as string) || "{}",
  };
}

export function s3ConfigOf(source: SourceRef): IoClient | null {
  return ioClientOf(source);
}

export async function sourceAuthOf(env: Env, user: AuthUser, source: SourceRef): Promise<number> {
  if (source.type === "group") return getGroupAuthValue(env, user, source.targetID);
  return getPersonalAuthValue();
}

export async function streamFileByToken(c: any, params: Record<string, any>): Promise<Response> {
  const path = String(params.path ?? "");
  if (!path) return c.json({ code: false, data: "explorer.share.errorParam" });
  const apiKey = await ensureFileViewApiKey(c.env);
  const timeTo = parseInt(String(params.timeTo ?? ""), 10) || 0;
  const token = (await sha256Hex(path + String(timeTo) + apiKey)).slice(0, 32);
  if (token !== String(params.token ?? "")) return c.json({ code: false, data: "token common.error" });
  if (timeTo && timeTo <= Math.floor(Date.now() / 1000)) return c.json({ code: false, data: "token common.expired" });

  const user = await authUserById(c.env, params.uid || "");
  if (!user) return c.json({ code: false, data: "common.pathNotExists" });

  const src = await resolveFileSource(c.env, user, path);
  if (!src.ok) return c.json({ code: false, data: src.error });
  if (!hasAuth(await sourceAuthOf(c.env, user, src.source), AUTH_VIEW)) {
    return c.json({ code: false, data: "common.noPermission" });
  }

  const key = keyFromBase(src.source.baseKey, src.relPath);
  const s3 = s3ConfigOf(src.source);
  let obj: any = null;
  if (s3) {
    const g = await s3.get(key).catch(() => null);
    if (g) obj = { body: g.body, writeHttpMetadata(_h: Headers) {} };
  } else {
    obj = await c.env.FILES.get(key).catch(() => null);
  }
  if (!obj) return c.json({ code: false, data: "Not found" });

  const name = String(params.name || path.split("/").filter(Boolean).pop() || "file");
  return fileStreamResponse(c, obj, name, "inline", false, true);
}

export async function fileViewLinkOut(c: any, rawPath: string, user: AuthUser, name?: string): Promise<string> {
  const apiKey = await ensureFileViewApiKey(c.env);
  const timeTo = Math.floor(Date.now() / 1000) + 7 * 86400;
  const token = (await sha256Hex(rawPath + String(timeTo) + apiKey)).slice(0, 32);
  const enc = encodeURIComponent;
  const pluginName = c.req.param("name") || "";
  let url = `${getAppHost(c)}index.php?plugin/${pluginName}/fileOut&path=${enc(rawPath)}&uid=${user.id}&timeTo=${timeTo}&token=${token}`;
  if (name) url += `&name=${enc(name)}`;
  return url;
}

export async function fileViewSaveUrl(c: any, rawPath: string, user: AuthUser, act = "save"): Promise<string> {
  const apiKey = await ensureFileViewApiKey(c.env);
  const timeTo = Math.floor(Date.now() / 1000) + 7 * 86400;
  const token = (await sha256Hex(rawPath + String(timeTo) + apiKey)).slice(0, 32);
  const enc = encodeURIComponent;
  const pluginName = c.req.param("name") || "";
  return `${getAppHost(c)}index.php?plugin/${pluginName}/${act}&path=${enc(rawPath)}&uid=${user.id}&timeTo=${timeTo}&token=${token}`;
}
