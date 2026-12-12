/**
 * 客户端封面注入 (对应 001 plugins/fileThumb 的 explorer.list.itemParse)。
 *
 * 001 由服务端用 ImageMagick/Imaginary 生成 250px 封面并写入缓存目录, 列表项带
 * `fileThumb` 指向 `plugin/fileThumb/cover`。Worker 没有这些二进制, 无法在服务端解码,
 * 因此这里只负责把「需要封面」的列表项指向原文件 URL, 由前端
 * `static/app/vender/thumb/coverConvert.js` 在 <img> 加载失败后本地解码并回填。
 *
 * 参与范围由插件配置 `fileThumb`(扩展名清单)与本文件可解码清单的交集决定;
 * 插件被禁用时不注入。
 */
import { getPluginMetaAll } from "./db";

/** 前端 coverConvert.js 可解码的扩展名 */
export const CLIENT_THUMB_EXTS = [
  "heic",
  "heif",
  "tif",
  "tiff",
  "tga",
  "ppm",
  "pgm",
  "pbm",
  "pnm",
  "psd",
  "psb",
  "pdf",
  "ttf",
  "otf",
  "woff",
  "woff2",
];

const CLIENT_SET = new Set(CLIENT_THUMB_EXTS);

/**
 * 列表封面的体积上限。
 * 封面由浏览器下载原文件后本地转码, 超过该值就不再注入 fileThumb:
 * 为一个 250px 缩略图拉取几十 MB 大文件不划算(流量/内存/耗时都不可控),
 * 这类文件直接显示类型图标。
 */
export const MAX_CLIENT_THUMB_BYTES = 10 * 1024 * 1024;

/** 解析插件配置里的 tags 扩展名串 (可能带点/空格/大写) */
function parseExts(value: unknown): string[] {
  if (typeof value !== "string") return [];
  return value
    .split(/[,\s，;]+/)
    .map((x) => x.trim().replace(/^\.+/, "").toLowerCase())
    .filter(Boolean);
}

/**
 * 给列表项补 `fileThumb`(原文件 URL)。前端 <img> 失败时由 coverConvert.js 转码。
 * 已有 fileThumb(用户自定义封面) 的项不覆盖。
 */
export async function applyClientThumbCovers(
  db: D1Database,
  items: Array<Record<string, any> | null | undefined>,
  appHost: string
): Promise<void> {
  // 001 epubReader 独立挂 itemParse, 不受 fileThumb 插件开关影响。
  await applyEpubReaderCovers(db, items, appHost);

  let exts: Set<string> = CLIENT_SET;
  try {
    const metas = await getPluginMetaAll(db);
    const meta = metas.get("fileThumb");
    if (meta && meta.status !== 1) return; // 插件被禁用
    const configured = parseExts(meta?.config?.["fileThumb"]);
    if (configured.length) {
      const allow = new Set(configured.filter((e) => CLIENT_SET.has(e)));
      if (allow.size) exts = allow;
    }
  } catch {
    /* 读配置失败时按默认可解码清单处理 */
  }

  for (const item of items) {
    if (!item || item.fileThumb || item.type !== "file") continue;
    const ext = String(item.ext || "").toLowerCase();
    if (!exts.has(ext)) continue;
    if (typeof item.size === "number" && item.size <= 100) continue;
    if (typeof item.size === "number" && item.size > MAX_CLIENT_THUMB_BYTES) continue;
    const query = `path=${encodeURIComponent(String(item.path || ""))}&etag=${item.modifyTime || ""}`;
    item.fileThumb = `${appHost}index.php?explorer/index/fileOut&${query}`;
  }
}

/**
 * 001 epubReaderPlugin::itemParse: epub 文件列表封面指向插件 cover 接口。
 * 与 fileThumb 插件相互独立(001 两个插件各自挂 itemParse)。
 */
export async function applyEpubReaderCovers(
  db: D1Database,
  items: Array<Record<string, any> | null | undefined>,
  appHost: string
): Promise<void> {
  try {
    const metas = await getPluginMetaAll(db);
    const meta = metas.get("epubReader");
    if (meta && meta.status !== 1) return;
  } catch {
    /* 读配置失败时按启用处理 */
  }

  for (const item of items) {
    if (!item || item.fileThumb || item.type !== "file") continue;
    if (String(item.ext || "").toLowerCase() !== "epub") continue;
    if (typeof item.size === "number" && item.size <= 0) continue;
    const itemPath = String(item.path || "");
    // 分享路径 ({shareItemLink:...}) 不在本函数解析范围内, 避免注入必然 404 的封面。
    if (!/^\{(?:source|block:safe|io):/i.test(itemPath)) continue;
    const etag = `${item.size || 0}_${item.modifyTime || ""}`;
    item.fileThumb =
      `${appHost}index.php?plugin/epubReader/cover` +
      `&path=${encodeURIComponent(itemPath)}&size=800&etag=${encodeURIComponent(etag)}`;
  }
}
