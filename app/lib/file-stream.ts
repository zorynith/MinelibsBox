/**
 * 文件流响应公共辅助: explorer 下载/预览与插件查看器共用。
 */
import { getFileMimeType } from "./r2";

export function fileStreamResponse(
  c: any,
  obj: any,
  name: string,
  disposition: "inline" | "attachment" = "inline",
  noStore = false,
  cors = false
) {
  const headers = new Headers();
  headers.set("Content-Type", getFileMimeType(name));
  headers.set("Content-Disposition", `${disposition}; filename="${encodeURIComponent(name)}"`);
  if (cors) {
    headers.set("Cache-Control", "public, max-age=3600");
    // 插件前端(Photopea 等)部署在 static 域 iframe, 跨域读取文件流需要 CORS
    headers.set("Access-Control-Allow-Origin", "*");
    headers.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "*");
  }
  if (obj.writeHttpMetadata) obj.writeHttpMetadata(headers);
  if (cors) return new Response(obj.body, { headers });
  // 001 index::fileDownload: 声明支持分段, 浏览器才能拖动视频进度 / 断点续传
  headers.set("Accept-Ranges", "bytes");
  if (typeof obj.size === "number") headers.set("Content-Length", String(obj.size));
  if (noStore) headers.set("Cache-Control", "no-store");
  else if (disposition === "inline") headers.set("Cache-Control", "public, max-age=3600");
  return new Response(c.req.method === "HEAD" ? null : obj.body, { headers });
}
