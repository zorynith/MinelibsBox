/**
 * Plugin routes: middleware + catch-all dispatch (helpers/renderers in lib/plugin-core.ts).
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
import { Hono } from "hono";
import { authRequired } from "../lib/auth";
import type { Vars } from "../lib/plugin-core";
import { pluginHandler } from "../lib/plugin-tools";

const pluginApi = new Hono<{ Bindings: Env; Variables: Vars }>();

pluginApi.use("*", async (c, next) => {
  const pathname = new URL(c.req.url).pathname;
  const segs = pathname.split("/").filter(Boolean);
  const pname = segs[segs.length - 2];
  const pact = segs[segs.length - 1];
  if (pname === "OnlyOffice" && (pact === "file" || pact === "save")) return next();
  // 通用匿名文件流端点(001 filePathLinkOut): 外部服务/前端无会话 cookie, 用 fileView apiKey 签名
  if (pact === "fileOut") return next();
  // Photopea 只读模式(分享 guest)的 saveImg 探活回调: 无 cookie, 应放行让 handler 返回 Unwritable;
  // 可写模式: static 域 iframe 无会话 cookie, 用 fileView token 签名认证
  if (pname === "Photopea" && pact === "saveImg" && (c.req.query("unwritable") || c.req.query("token"))) return next();
  // oauth 第三方登录回调: 第三方服务重定向回来无会话 cookie, 放行让前端 index.html 处理
  if (pname === "oauth" && pact === "callback") return next();
  const rawPath = c.req.query("path") || "";
  if (rawPath.indexOf("{shareItemLink:") === 0) return next();
  return authRequired(c, next);
});

pluginApi.all("/:name", (c) => pluginHandler(c));

pluginApi.all("/:name/", (c) => pluginHandler(c));

pluginApi.all("/:name/:act", (c) => pluginHandler(c));

pluginApi.all("/:name/:act/*", (c) => pluginHandler(c));

export { pluginApi };
