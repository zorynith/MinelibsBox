/**
 * Plugin 文档查看器：PDF / EPUB / OfficeViewer / EML / WebODF / 时钟。
 */
import { renderOfficeLive } from "./plugin-office";
import JSZip from "jszip";
import type { AuthUser } from "../lib/auth";
import { loadLangPack } from "../lib/i18n-lang";
import { defaultPluginConfig, jsEscape, loadPluginLang, resolvePluginPackage } from "../lib/plugins";
import { getFileMimeType, getUserFileKey, keyFromBase } from "../lib/r2";
import { getShareByHash, resolveShareStorage } from "../lib/share";
import { getPluginMeta, getUserById, getAllUserOptions } from "../lib/db";
import { resolveFileSource } from "../lib/source";
import { parseShareLinkRel } from "../lib/share-core";
import { htmlEscape, loadTemplate, replaceAll, fileOutUrl, fileOutRel, errorPage, HTML_HEADERS, OFFICE_APP_MAP, officeAppAssets, pluginFileInfo, s3ConfigOf } from "./plugin-common";

export async function renderPdfjs(c: any, params: { rawPath: string; fileName: string; ext: string; appHost: string; staticPath: string; lang: string }) {
  const { rawPath, fileName, appHost, staticPath, lang } = params;
  const fileType = params.ext === "ai" ? "pdf" : params.ext;

  if (fileType === "djvu" || fileType === "ofd") {
    const tpl = await loadTemplate(c.env.ASSETS, `plugins/pdfjs/static/pdfjs/${fileType}.tpl.html`);
    if (!tpl) return c.json({ code: false, data: "pdfjs template not found" });

    const html = replaceAll(tpl, [
      ["@@fileName@@", htmlEscape(fileName)],
      ["@@pluginHost@@", `${staticPath}plugins/pdfjs/`],
      ["@@canDownload@@", "1"],
      ["@@fileUrl@@", fileOutRel(rawPath)],
    ]);
    return c.body(html, 200, { "Content-Type": "text/html; charset=utf-8" });
  }

  if (fileType !== "pdf") return c.body("", 200, { "Content-Type": "text/html; charset=utf-8" });

  const tpl = await loadTemplate(c.env.ASSETS, "plugins/pdfjs/static/pdfjs/viewer.tpl.html");
  if (!tpl) return c.json({ code: false, data: "pdfjs template not found" });

  const pluginHost = `${staticPath}plugins/pdfjs/`;
  const html = replaceAll(tpl, [
    ["@@fileName@@", htmlEscape(fileName)],
    ["@@pluginHost@@", pluginHost],
    ["@@staticPath@@", staticPath],
    ["@@appHost@@", appHost],
    ["@@lang@@", lang],
    ["@@canDownload@@", "1"],
    ["@@fileUrl@@", fileOutRel(rawPath)],
  ]);
  return c.body(html, 200, { "Content-Type": "text/html; charset=utf-8" });
}

export function jsDoubleEscape(s: string): string {
  return JSON.stringify(s).slice(1, -1);
}

export async function renderEpubReader(c: any, params: { rawPath: string; fileName: string; appHost: string; staticPath: string; lang: string }) {
  const { rawPath, fileName, appHost, staticPath, lang } = params;
  const tpl = await loadTemplate(c.env.ASSETS, "plugins/epubReader/static/template.html");
  if (!tpl) return c.json({ code: false, data: "epubReader template not found" });

  const lng = await loadPluginLang(c.env.ASSETS, "epubReader", lang);
  const global = await loadLangPack(c.env.ASSETS, lang);
  const title = lng["epubReader.meta.title"] || "阅读";
  const lngLoading = global?.["explorer.wordLoading"] || "加载中...";

  let theme = "auto";
  const curUser = c.get("currentUser") as AuthUser | undefined;
  if (curUser) {
    const opts = await getAllUserOptions(c.env.DB, Number(curUser.id));
    if (opts.theme) theme = opts.theme;
  }

  const pluginHost = `${staticPath}plugins/epubReader/`;
  const pluginApi = `${appHost}index.php?plugin/epubReader`;

  const html = replaceAll(tpl, [
    ["@@titleHtml@@", htmlEscape(fileName || title)],
    ["@@lngLoadingHtml@@", htmlEscape(lngLoading)],
    ["@@fileUrlJs@@", jsDoubleEscape(fileOutUrl(appHost, rawPath))],
    ["@@pluginHost@@", pluginHost],
    ["@@pluginApi@@", pluginApi],
    ["@@staticPath@@", staticPath],
    ["@@appHost@@", appHost],
    ["@@theme@@", jsDoubleEscape(theme)],
    ["@@lang@@", jsDoubleEscape(lang)],
  ]);
  return c.body(html, 200, { ...HTML_HEADERS, "Cache-Control": "no-store" });
}

export async function readShareFileBytesForCover(env: Env, rawPath: string): Promise<ArrayBuffer | null> {
  const m = rawPath.match(/^\{shareItemLink:([-\w]+)\}/);
  if (!m) return null;
  const share = await getShareByHash(env.DB, m[1]);
  if (!share || share.isLink !== 1) return null;
  const now = Math.floor(Date.now() / 1000);
  if (share.timeTo && share.timeTo > 0 && share.timeTo < now) return null;
  const rel = parseShareLinkRel(share, rawPath);
  if (rel === null) return null;
  const owner = (await getUserById(env.DB, share.userID)) as AuthUser | null;
  if (!owner || (owner.status ?? 1) !== 1) return null;
  const storage = await resolveShareStorage(env, owner, share);
  if (!storage) return null;
  const base = (storage.relPath || "").replace(/\/+$/, "");
  const full = rel ? (base ? base + "/" + rel : rel) : base;
  if (!full || full.endsWith("/")) return null;

  if (!storage.source) {
    // 个人空间分享 storage.source 为 null 且 relPath 不含用户名; 发布临时目录已是完整 key。
    const objKey = full.startsWith("__publish__/") ? full : getUserFileKey(owner.username, full);
    const obj = await env.FILES.get(objKey).catch(() => null);
    return obj ? await obj.arrayBuffer() : null;
  }
  const key = keyFromBase(storage.source.baseKey, full);
  const s3 = s3ConfigOf(storage.source);
  if (s3) {
    const g = await s3.get(key).catch(() => null);
    return g ? await new Response(g.body).arrayBuffer() : null;
  }
  const obj = await env.FILES.get(key).catch(() => null);
  return obj ? await obj.arrayBuffer() : null;
}

export async function epubReaderCoverHandler(c: any): Promise<Response> {
  const rawPath = c.req.query("path") || "";
  if (!rawPath) return c.body("Invalid file path: " + rawPath, 200, { "Content-Type": "text/plain" });

  let buf: ArrayBuffer | null = null;
  if (rawPath.startsWith("{shareItemLink:")) {
    buf = await readShareFileBytesForCover(c.env, rawPath);
  } else {
    const user = c.get("currentUser") as AuthUser | undefined;
    if (!user) return c.body("Invalid file path: " + rawPath, 200, { "Content-Type": "text/plain" });
    const src = await resolveFileSource(c.env, user, rawPath);
    if (!src.ok) return c.body("Invalid file path: " + rawPath, 200, { "Content-Type": "text/plain" });
    const key = keyFromBase(src.source.baseKey, src.relPath);
    const s3 = s3ConfigOf(src.source);
    if (s3) {
      const g = await s3.get(key).catch(() => null);
      if (g) buf = await new Response(g.body).arrayBuffer();
    } else {
      const obj = await c.env.FILES.get(key).catch(() => null);
      if (obj) buf = await obj.arrayBuffer();
    }
  }
  if (!buf) return c.body("Invalid file path: " + rawPath, 200, { "Content-Type": "text/plain" });

  const cover = await extractEpubCover(buf).catch(() => null);
  if (!cover) return c.body("not found!", 200, { "Content-Type": "text/plain" });
  return new Response(cover.data, {
    headers: {
      "Content-Type": cover.type,
      "Cache-Control": "private, max-age=86400",
    },
  });
}

export function epubAttr(tag: string, name: string): string {
  const m = tag.match(new RegExp("(?:^|\\s)" + name + "\\s*=\\s*[\"']([^\"']*)", "i"));
  return m ? m[1] : "";
}

export function epubJoinPath(baseDir: string, href: string): string {
  let hrefDecoded = href;
  try {
    hrefDecoded = decodeURIComponent(href);
  } catch {
    hrefDecoded = href;
  }
  const parts = (baseDir ? baseDir + "/" : "") + hrefDecoded;
  const out: string[] = [];
  for (const part of parts.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}

export function epubZipFile(zip: JSZip, path: string): JSZip.JSZipObject | null {
  const direct = zip.file(path);
  if (direct) return direct;
  const lower = path.toLowerCase();
  const hit = Object.keys(zip.files).find((k) => k.toLowerCase() === lower);
  return hit ? zip.file(hit) : null;
}

export async function extractEpubCover(buf: ArrayBuffer): Promise<{ data: ArrayBuffer; type: string } | null> {
  const zip = await JSZip.loadAsync(buf);

  const candidates: string[] = [];
  let opfPath = "";

  const container = await epubZipFile(zip, "META-INF/container.xml")?.async("string");
  if (container) {
    const rootfile = container.match(/<(?:\w+:)?rootfile\b[^>]*>/i);
    if (rootfile) opfPath = epubAttr(rootfile[0], "full-path");
  }
  if (!opfPath) {
    const hit = Object.keys(zip.files).find((k) => /\.opf$/i.test(k));
    if (hit) opfPath = hit;
  }

  if (opfPath) {
    const opf = await epubZipFile(zip, opfPath)?.async("string");
    if (opf) {
      const baseDir = opfPath.includes("/") ? opfPath.slice(0, opfPath.lastIndexOf("/")) : "";
      const items: Array<Record<string, string>> = [];
      for (const tag of opf.match(/<(?:\w+:)?item\b[^>]*>/gi) || []) {
        items.push({
          id: epubAttr(tag, "id"),
          href: epubAttr(tag, "href"),
          properties: epubAttr(tag, "properties"),
        });
      }
      const metaCover = (opf.match(/<(?:\w+:)?meta\b[^>]*name\s*=\s*["']cover["'][^>]*>/i) || [])[0] || "";
      const metaCoverID = metaCover ? epubAttr(metaCover, "content") : "";

      const push = (href: string) => {
        if (!href) return;
        const p = epubJoinPath(baseDir, href);
        if (p && !candidates.includes(p)) candidates.push(p);
      };
      for (const item of items) {
        if (/\bcover-image\b/i.test(item.properties)) push(item.href);
      }
      if (metaCoverID) {
        const item = items.find((x) => x.id === metaCoverID);
        if (item) push(item.href);
      }
      for (const item of items) {
        if (item.id.toLowerCase() === "cover") push(item.href);
      }
      for (const item of items) {
        if (/cover\.(jpe?g|png|gif|webp|bmp|svg)$/i.test(item.href)) push(item.href);
      }
      for (const rel of ["images/cover.jpg", "cover.jpg", "OEBPS/images/cover.jpg", "OEBPS/Images/cover.jpg"]) {
        const p = epubJoinPath(baseDir, rel);
        if (!candidates.includes(p)) candidates.push(p);
      }
    }
  }
  for (const rel of ["images/cover.jpg", "cover.jpg", "OEBPS/images/cover.jpg", "OEBPS/Images/cover.jpg"]) {
    if (!candidates.includes(rel)) candidates.push(rel);
  }

  const mimeOf = (name: string): string => {
    const ext = (name.split(".").pop() || "").toLowerCase();
    if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
    if (ext === "png") return "image/png";
    if (ext === "gif") return "image/gif";
    if (ext === "webp") return "image/webp";
    if (ext === "bmp") return "image/bmp";
    if (ext === "svg") return "image/svg+xml";
    return getFileMimeType(name) || "application/octet-stream";
  };

  for (const path of candidates) {
    const file = epubZipFile(zip, path);
    if (!file || file.dir) continue;
    const data = await file.async("arraybuffer");
    if (data.byteLength < 100) continue;
    return { data, type: mimeOf(file.name) };
  }
  return null;
}

export function officeViewerAllowExt(config: Record<string, any>, type: string, ext: string): boolean {
  const raw = String(config[`${type}FileExt`] || "");
  if (!raw) return false;
  return raw
    .split(",")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean)
    .includes(ext);
}

export function isDomainHost(appHost: string): boolean {
  try {
    const host = new URL(appHost).hostname;
    if (!host || host === "localhost") return false;
    return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(host) && !/^\d+(\.\d+){3}$/.test(host);
  } catch {
    return false;
  }
}

export async function officeViewerIndex(
  c: any,
  params: { rawPath: string; fileName: string; ext: string; appHost: string; staticPath: string; lang: string },
  lng: Record<string, string>
) {
  const title = lng["officeViewer.meta.name"] || "Office阅读器";
  const pkg = await resolvePluginPackage(c.env.ASSETS, "officeViewer", params.lang);
  const meta = await getPluginMeta(c.env.DB, "officeViewer");
  const config: Record<string, any> = { ...(pkg ? defaultPluginConfig(pkg) : {}), ...meta.config };

  const rawType = String(config.openType || "wb");
  const openType = rawType === "js" ? "wb" : rawType; // 兼容旧版
  const order = ["wb", "lb", "ol", "yz"];
  const types = openType === "wb" ? order : [openType];
  const skipWb = c.req.query("skip") === "wb";

  for (const type of types) {
    if (type === "wb" && skipWb) continue;
    if (String(config[`${type}Open`] ?? "1") === "0") continue;
    if (!officeViewerAllowExt(config, type, params.ext)) continue;
    if (type === "lb") continue; // 无 soffice 可执行文件
    if (type === "ol") {
      if (!isDomainHost(params.appHost)) continue;
      return renderOfficeLive(c, { rawPath: params.rawPath, fileName: params.fileName, appHost: params.appHost });
    }
    if (type === "yz") {
      const { renderYzOffice } = await import("./plugin-cloud");
      return renderYzOffice(c, {
        rawPath: params.rawPath,
        fileName: params.fileName,
        appHost: params.appHost,
        staticPath: params.staticPath,
        lang: params.lang,
      });
    }
    return renderOfficeViewer(c, params, lng);
  }

  return c.body(errorPage(title, lng["officeViewer.main.invalidType"] || "无法预览"), 200, HTML_HEADERS);
}

export async function renderOfficeViewer(c: any, params: { rawPath: string; fileName: string; ext: string; appHost: string; staticPath: string; lang: string }, lng: Record<string, string>) {
  const { rawPath, fileName, ext, appHost, staticPath, lang } = params;
  const title = lng["officeViewer.meta.name"] || "Office阅读器";

  const app = OFFICE_APP_MAP[ext];
  if (!app) {
    return c.body(errorPage(title, lng["officeViewer.main.invalidExt"] || `Unsupported file type: ${ext}`), 200, HTML_HEADERS);
  }

  // 文件检查：不存在或空文件直接报错，避免前端解析器死循环
  const info = await pluginFileInfo(c, rawPath);
  if (!info) {
    const global = await loadLangPack(c.env.ASSETS, lang);
    const msg = (global && global["common.pathNotExists"]) || "文件不存在";
    return c.body(errorPage(title, msg), 200, HTML_HEADERS);
  }
  if (info.size === 0) {
    return c.body(errorPage(title, lng["officeViewer.main.fileSizeErr"] || "文件已损坏（size=0），无法预览！"), 200, HTML_HEADERS);
  }

  const tpl = await loadTemplate(c.env.ASSETS, "plugins/officeViewer/static/weboffice/template.html");
  if (!tpl) return c.json({ code: false, data: "officeViewer template not found" });

  const pluginHost = `${staticPath}plugins/officeViewer/`;

  const html = replaceAll(tpl, [
    ["@@fileName@@", jsEscape(fileName)],
    ["@@fileNameHtml@@", htmlEscape(fileName)],
    ["@@fileUrl@@", jsEscape(fileOutRel(rawPath))],
    ["@@filePath@@", jsEscape(rawPath)],
    ["@@fileApp@@", app],
    ["@@fileExt@@", jsEscape(ext)],
    ["@@canWrite@@", "0"],
    ["@@fileAppBoxClass@@", `mb-${app}-box ${ext}`],
    ["@@pluginHost@@", pluginHost],
    ["@@pluginApi@@", `/index.php?plugin/officeViewer/`],
    ["@@staticPath@@", staticPath],
    ["@@appHost@@", appHost],
    ["@@lang@@", lang],
    ["@@LNG@@", JSON.stringify(lng)],
    ["@@commonEdit@@", lng["common.edit"] || "编辑"],
    ["@@appAssets@@", officeAppAssets(pluginHost, app)],
  ]);
  return c.body(html, 200, { "Content-Type": "text/html; charset=utf-8" });
}

export async function renderEmlViewer(c: any, params: { rawPath: string; fileName: string; ext: string; appHost: string; staticPath: string; lang: string }) {
  const { rawPath, fileName, ext, appHost, staticPath, lang } = params;
  const tpl = await loadTemplate(c.env.ASSETS, "plugins/emlViewer/static/template.html");
  if (!tpl) return c.json({ code: false, data: "emlViewer template not found" });

  const lng = await loadPluginLang(c.env.ASSETS, "emlViewer", lang);
  const global = await loadLangPack(c.env.ASSETS, lang);
  const title = lng["emlViewer.meta.title"] || "EML 邮件在线预览";
  const lngAll = JSON.stringify({ ...global, ...lng }).replace(/</g, "\\u003c");
  const pluginHost = `${staticPath}plugins/emlViewer/`;
  const pluginApi = `${appHost}index.php?plugin/emlViewer/`;

  const html = replaceAll(tpl, [
    ["@@fileNameHtml@@", htmlEscape(fileName || title)],
    ["@@lngJson@@", lngAll],
    ["@@fileUrlJs@@", jsEscape(fileOutRel(rawPath))],
    ["@@fileNameJs@@", jsEscape(fileName)],
    ["@@filePathJs@@", jsEscape(rawPath)],
    ["@@extJs@@", jsEscape(ext)],
    ["@@pluginHost@@", pluginHost],
    ["@@pluginApi@@", pluginApi],
    ["@@staticPath@@", staticPath],
    ["@@appHost@@", appHost],
  ]);
  return c.body(html, 200, HTML_HEADERS);
}

export async function renderSimpleClock(c: any, params: { staticPath: string }) {
  const { staticPath } = params;
  const tpl = await loadTemplate(c.env.ASSETS, "plugins/simpleClock/static/page.html");
  if (!tpl) return c.json({ code: false, data: "simpleClock template not found" });

  const pluginHost = `${staticPath}plugins/simpleClock/`;
  const html = replaceAll(tpl, [["@@pluginHost@@", pluginHost]]);
  return c.body(html, 200, { "Content-Type": "text/html; charset=utf-8" });
}

export async function renderWebodf(c: any, params: { rawPath: string; fileName: string; ext: string; appHost: string; staticPath: string; lang: string }) {
  const { rawPath, fileName, ext, staticPath, lang } = params;
  const title = "Opendocument Viewer";

  // 文件检查：不存在或空文件直接报错
  const info = await pluginFileInfo(c, rawPath);
  if (!info) {
    const global = await loadLangPack(c.env.ASSETS, lang);
    const msg = (global && global["common.pathNotExists"]) || "文件不存在";
    return c.body(errorPage(title, msg), 200, HTML_HEADERS);
  }
  if (info.size === 0) {
    return c.body(errorPage(title, "文件已损坏（size=0），无法预览！"), 200, HTML_HEADERS);
  }

  const tpl = await loadTemplate(c.env.ASSETS, "plugins/webodf/static/template.html");
  if (!tpl) return c.json({ code: false, data: "webodf template not found" });

  const pluginHost = `${staticPath}plugins/webodf/`;
  const odtStyle = ext === "odt"
    ? `<style type="text/css">#theBODY{margin:0;padding:0;background:#f0f0f0;}#odf{text-align:center;width:100%;display:block !important;}#odf > div{text-align:center;width:100%;background:#f0f0f0 !important;}document{margin:20px 0;background:#fff;border-bottom:1px solid rgb(217,217,217);box-shadow:rgb(204,204,204) 0px 1px 6px;}</style>`
    : "";

  const html = replaceAll(tpl, [
    ["@@pluginHost@@", pluginHost],
    ["@@fileNameHtml@@", htmlEscape(fileName)],
    ["@@fileUrl@@", jsEscape(fileOutRel(rawPath))],
    ["@@odtStyle@@", odtStyle],
  ]);
  return c.body(html, 200, { "Content-Type": "text/html; charset=utf-8" });
}
