/**
 * MinelibsBox Worker - Cloudflare Workers entry point
 * Serves 003 MbesBox SPA frontend + API backend
 */
import { Hono } from "hono";
import { cors } from "hono/cors";
import { poweredBy } from "hono/powered-by";
import { apiRoutes } from "../app/routes/api";
import { pageRoutes } from "../app/routes/pages";
import { webdavApi } from "../app/routes/webdav-api";
import { initDatabase } from "../app/lib/db";
import { markInstalled } from "../app/routes/install-api";
import { maybeAutoRun } from "../app/lib/autotask";

const app = new Hono<{ Bindings: Env }>();

// WebDAV (001 plugins/webdav): 独立协议模块, 需绕过 CORS 中间件 (OPTIONS 能力探测
// 与浏览器 preflight 冲突), 在其它中间件之前直接分发。
app.use("*", async (c, next) => {
  const path = new URL(c.req.url).pathname;
  if (
    path === "/dav" || path.startsWith("/dav/") ||
    path === "/index.php/dav" || path.startsWith("/index.php/dav/") ||
    path === "/plugin/webdav" || path.startsWith("/plugin/webdav/") ||
    path === "/index.php/plugin/webdav" || path.startsWith("/index.php/plugin/webdav/")
  ) {
    return webdavApi.fetch(c.req.raw, c.env, c.executionCtx);
  }
  await next();
});

// Middleware
// 注: 不挂 logger() - Cloudflare 平台已记录请求日志, 每请求再拼一次日志只增加 CPU/日志量。
app.use("*", poweredBy());
app.use("*", cors({
  origin: "*",
  allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS", "PROPFIND", "PROPPATCH", "MKCOL", "MOVE", "COPY", "LOCK", "UNLOCK", "HEAD"],
  allowHeaders: ["Content-Type", "Authorization", "X-Requested-With", "Depth", "Destination", "Overwrite", "X-Expected-Entity-Length"],
  credentials: true,
}));

// URL Rewrite: 003 SPA calls API_HOST + "user/view/options"
// API_HOST = "/index.php?" so the URL looks like: /index.php?user/view/options
// We need to rewrite this to: /api/user/view/options
app.use("*", async (c, next) => {
  const url = new URL(c.req.url);
  const path = url.pathname;

  // Handle /index.php?MOD/ST/ACT&params
  // 001 的 index.php 按查询串首段解析路由, 与 URL 路径无关 (Apache rewrite 后 "/" 也是 index.php),
  // 因此站点根 "/" 必须同样处理: 轻应用里的相对地址 (如时钟 "./?plugin/simpleClock") 会请求
  // "/?plugin/simpleClock", 只认 "/index.php" 时该请求会落到 SPA, iframe 里便又渲染出一个桌面。
  if ((path === "/" || path === "/index.php") && url.search) {
    const query = url.search.slice(1); // e.g., "user/view/options&key=val"
    const parts = query.split("&");
    const routePart = parts[0]; // e.g., "user/view/options"

    // Parse MOD/ST/ACT from route (can be 2 or 3 segments)
    const segments = routePart.split("/");
    const restParams = parts.slice(1).join("&");

    // 首段含 "=" 说明是普通页面查询参数 (?foo=bar), 不是 MOD/ST/ACT 路由, 保持 SPA 渲染。
    if (!routePart.includes("=") && segments.length >= 2) {
      // 001 控制器目录为 explorer/seo 与 explorer/shareOut, 但 Worker 用独立前缀
      // (/seo, /shareOut) 避开 explorer 前缀下的鉴权中间件, 此处还原 001 原始 URL。
      let targetSegs = segments;
      if (segments[0] === "explorer" && (segments[1] === "seo" || segments[1] === "shareOut")) {
        targetSegs = [segments[1], ...segments.slice(2)];
      }
      // 001 explorer/historyLocal 与 explorer/history 方法完全一致, worker 统一走 /history
      if (segments[0] === "explorer" && segments[1] === "historyLocal") {
        targetSegs = ["explorer", "history", ...segments.slice(2)];
      }
      const newPath = "/api/" + targetSegs.join("/");
      url.pathname = newPath;
      url.search = restParams ? `?${restParams}` : "";
      const newReq = new Request(url.toString(), c.req.raw);
      return app.fetch(newReq, c.env, c.executionCtx);
    }
  }

  // Handle direct paths: /user/view/options -> /api/user/view/options
  const firstSeg = path.split("/")[1];
  if (path.startsWith("/explorer/seo/") || path.startsWith("/explorer/shareOut/")) {
    url.pathname = "/api" + path.replace("/explorer/", "/");
    const newReq = new Request(url.toString(), c.req.raw);
    return app.fetch(newReq, c.env, c.executionCtx);
  }
  if (path.startsWith("/explorer/historyLocal/")) {
    url.pathname = "/api" + path.replace("/explorer/historyLocal/", "/explorer/history/");
    const newReq = new Request(url.toString(), c.req.raw);
    return app.fetch(newReq, c.env, c.executionCtx);
  }
  if (firstSeg && ["user", "explorer", "admin", "setting", "fav", "share", "desktop", "seo", "shareOut", "install"].includes(firstSeg)) {
    url.pathname = "/api" + path;
    const newReq = new Request(url.toString(), c.req.raw);
    return app.fetch(newReq, c.env, c.executionCtx);
  }

  await next();
});

// API routes
app.route("/api", apiRoutes);

// Page routes (SPA index.html)
app.route("/", pageRoutes);

// Static file serving via Cloudflare assets
// (handled by wrangler.jsonc assets.directory config)

// Static file serving: GitHub Pages (STATIC_HOST) hosts ./static content at its root.
// Legacy /static/* paths (hardcoded in main.js as ./static/...) are proxied to it.
// Falls back to the ASSETS binding in local dev where STATIC_HOST is unset.
/**
 * 需要作为 Worker 脚本加载的插件资源前缀。
 *
 * 在 Cross-Origin-Embedder-Policy: require-corp 的文档里, Chrome 对 worker 脚本
 * 的响应会做 COEP 校验(blockedReason = coep-frame-resource-needs-coep-header),
 * 缺少 Cross-Origin-Embedder-Policy 响应头时直接 net::ERR_BLOCKED_BY_RESPONSE。
 * libraw-wasm 在 /rawviewer(隔离页面)内会 new Worker(worker.js) 并另起 pthread
 * worker(libraw.js), 故这些目录下的资源必须带上该头。
 */
const COEP_WORKER_ASSET_PREFIXES = ["plugins/rawViewer/"];

/** 静态资源统一响应头: 缓存策略 + CORP (+ COEP, 仅 worker 脚本目录) */
function staticAssetHeaders(src: Headers, rel: string): Headers {
  const headers = new Headers(src);
  // 插件目录不设 immutable: 插件升级/回退只换文件内容, 其内部资源(pdfjs/officeViewer
  // 等的 js/css)引用路径不带版本号, 1 年强缓存会让旧文件长期驻留浏览器与边缘节点。
  const isPlugin = rel.startsWith("plugins/");
  headers.set(
    "Cache-Control",
    isPlugin ? "public, max-age=3600, stale-while-revalidate=86400" : "public, max-age=31536000, immutable"
  );
  // 隔离页面里的子资源需要显式声明可被嵌入
  headers.set("Cross-Origin-Resource-Policy", "cross-origin");
  if (COEP_WORKER_ASSET_PREFIXES.some((p) => rel.startsWith(p))) {
    headers.set("Cross-Origin-Embedder-Policy", "require-corp");
  }
  return headers;
}

app.get("/static/*", async (c) => {
  const rel = c.req.path.replace(/^\/static\//, "");
  try {
    const staticHost = String(c.env.STATIC_HOST || "");
    // 仅绝对 URL 视为独立静态域; "/" 或相对路径回退到本地 ASSETS (便于本地 dev 调试)
    if (staticHost && staticHost !== "/" && !staticHost.startsWith("/")) {
      const res = await fetch(new URL(rel, staticHost));
      if (res.ok) {
        return new Response(res.body, { headers: staticAssetHeaders(res.headers, rel) });
      }
      return c.notFound();
    }
    const obj = await c.env.ASSETS.fetch(new Request(`https://assets.local/${rel}`));
    if (!obj.ok) return c.notFound();
    return new Response(obj.body, { headers: staticAssetHeaders(obj.headers, rel) });
  } catch {
    return c.notFound();
  }
});

let dbInitPromise: Promise<void> | null = null;

async function ensureDatabaseReady(env: Env): Promise<void> {
  if (!dbInitPromise) {
    dbInitPromise = (async () => {
      await initDatabase(env.DB);

      // Seed admin user with the original MbesBox default credentials.
      // 仅在 admin 不存在时创建 (ON CONFLICT DO NOTHING)；绝不覆盖已存在用户修改过的密码。
      // 此前用 ON CONFLICT DO UPDATE 覆盖 password_hash，导致每次 worker 冷启动
      // (isolate 回收/新部署/新增 isolate) 都把线上 admin 密码重置回 admin123。
      const username = "admin";
      const password = "admin123";
      const encoder = new TextEncoder();
      const hashBuffer = await crypto.subtle.digest("SHA-256", encoder.encode(password));
      const passwordHash = Array.from(new Uint8Array(hashBuffer))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");

      await env.DB.prepare(
        `INSERT INTO users (username, password_hash, nickname, role, roleID, status) VALUES (?, ?, ?, 'admin', 1, 1)
         ON CONFLICT(username) DO NOTHING`
      ).bind(username, passwordHash, "Administrator").run();

      // 001 install.lock: Worker 由平台预置 D1/存储, 启动即视为已完成安装,
      // 等价 001 安装成功后写入 install.lock (安装向导随之关闭)。
      await markInstalled(env.DB);
    })().catch((err) => {
      // 初始化失败时允许后续请求重试，避免缓存 rejected Promise
      dbInitPromise = null;
      throw err;
    });
  }
  await dbInitPromise;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    await ensureDatabaseReady(env);
    // 计划任务自运行 (无外部 cron 时的兜底): 30 秒节流, 异步执行到期任务
    // (自动备份 / 系统回收站清理 / 通知巡检等), 不阻塞当前请求
    try {
      ctx.waitUntil(maybeAutoRun(env));
    } catch {
      /* ignore */
    }
    return app.fetch(request, env, ctx);
  },

  // Cron Trigger 定时入口 (wrangler triggers.crons 配置): 直接执行到期计划任务
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(maybeAutoRun(env));
  },
} satisfies ExportedHandler<Env>;
