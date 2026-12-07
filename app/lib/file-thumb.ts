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
