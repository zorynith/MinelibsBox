/**
 * API routes - handles 003 MbesBox SPA API calls
 * Pattern: /index.php?MOD/ST/ACT&params
 */
import { Hono } from "hono";
import { userApi } from "./user-api";
import { ssoApi } from "./sso-api";
import { explorerApi } from "./explorer-api";
import { explorerMiscApi } from "./explorer-misc-api";
import { explorerAttachmentApi } from "./explorer-attachment-api";
import { explorerHistoryApi } from "./explorer-history-api";
import { explorerSearchApi } from "./explorer-search-api";
import { explorerEditorApi } from "./explorer-editor-api";
import { explorerUploadApi } from "./explorer-upload-api";
import { explorerZipApi } from "./explorer-zip-api";
import { tagGroupApi } from "./taggroup-api";
import { shareApi } from "./share-api";
import { userShareApi } from "./share-user-api";
import { publishApi } from "./publish-api";
import { adminApi } from "./admin-api";
import { repairApi } from "./repair-api";
import { installApi } from "./install-api";
import { autoTaskApi } from "./autotask-api";
import { msgApi } from "./msg-api";
import { pluginApi } from "./plugin-api";
import { commentApi } from "./comment-api";
import { viewImageApi } from "./viewimage-api";
import { authRoleApi } from "./authrole-api";
import { authPluginApi } from "./authplugin-api";
import { seoApi } from "./seo-api";
import { adminShareApi } from "./admin-share-api";
import { adminTaskApi } from "./admin-task-api";
import { adminServerApi } from "./admin-server-api";
import { shareOutRouter } from "./shareout-api";
import { authRequired, isAdmin } from "../lib/auth";
import { csrfCheck, readCsrfCookie, setCsrfCookie, clearCsrfCookie, randomCsrfToken } from "../lib/csrf";
import { t } from "../lib/i18n";
import { loginIpAllowed } from "../lib/user-check";
import { apiSignCheck } from "../lib/api-sign";
import { requestRateLimited } from "../lib/request-rate";

const apiRoutes = new Hono<{ Bindings: Env }>();

// API 动态数据默认禁止缓存: 避免 CDN/浏览器缓存旧响应导致"接口已修但页面不更新"
// 这类难以定位的问题(如后台插件列表)。文件下载等已显式设置 Cache-Control 的
// 非 JSON 响应不受影响。
apiRoutes.use("*", async (c, next) => {
  await next();
  const ct = c.res.headers.get("Content-Type") || "";
  if (!c.res.headers.has("Cache-Control") && ct.includes("application/json")) {
    c.res.headers.set("Cache-Control", "no-store");
  }
});

// API 签名 - 复刻 001 user/index::apiSignCheck (initSession 阶段, 先于 filters)。
// 携带 actionToken/actionKey 的请求以签名用户身份执行, 不写 Cookie, 允许跨域。
apiRoutes.use("*", async (c, next) => {
  const result = await apiSignCheck(c);
  if (result.signed) {
    c.set("apiSignSigned" as never, true as never);
    c.header("Access-Control-Allow-Origin", "*");
  }
  if (result.error !== undefined) {
    return c.json({ code: false, data: t("explorer.systemError") + ".[apiSignCheck]" });
  }
  if (result.user) (c.set as any)("currentUser", result.user);
  await next();
});

// CSRF 防护 - 复刻 001 filter/post.class.php::check, 在鉴权之前执行。
// 校验失败时删除 CSRF_TOKEN cookie 并返回 show_json('CSRF_TOKEN error!', false)。
apiRoutes.use("*", async (c, next) => {
  const result = await csrfCheck(c);
  if (result === "error") {
    clearCsrfCookie(c);
    return c.json({ code: false, data: "CSRF_TOKEN error!" });
  }
  await next();
  // 复刻 001 user/index initSession: 缺失时下发 CSRF_TOKEN cookie (rand_string(16))
  if (!readCsrfCookie(c)) {
    setCsrfCookie(c, randomCsrfToken(16));
  }
});

// filter/userRequest::checkRequestMany - 请求频率限制 (管理员不受限, 未配置时不生效)
apiRoutes.use("*", async (c, next) => {
  if (await requestRateLimited(c)) return c.json({ code: false, data: "request too many!" });
  await next();
});

// filter/userCheck::ipCheck - 全局 IP+设备黑名单 (仅 userSelect.all=1 的规则), 复刻 001 在鉴权前拦截。
apiRoutes.use("*", async (c, next) => {
  const blocked = await loginIpAllowed(c.env.DB, c.req.raw);
  if (blocked) return c.json({ code: false, data: blocked });
  await next();
});

// /admin 前缀统一鉴权: 登录 + admin 角色。autoRun 为 cron/前端轮询触发, 排除 admin 校验。
async function adminGate(c: any, next: any) {
  if (String(c.req.path).includes("/autoRun/")) return next();
  const u = c.get("currentUser");
  if (!u || !isAdmin(u)) {
    return c.json({ code: false, data: t("explorer.noPermissionAction") });
  }
  await next();
}
apiRoutes.use("/admin/*", authRequired);
apiRoutes.use("/admin/*", adminGate);

// Mount user API
apiRoutes.route("/user", userApi);
// Mount SSO API
apiRoutes.route("/user", ssoApi);
// Mount explorer API
apiRoutes.route("/explorer", shareApi);
apiRoutes.route("/explorer", userShareApi);
// Mount explorer publish API
apiRoutes.route("/explorer", publishApi);
// Mount explorer API
apiRoutes.route("/explorer", explorerApi);
apiRoutes.route("/explorer", explorerMiscApi);
apiRoutes.route("/explorer", explorerAttachmentApi);
apiRoutes.route("/explorer", explorerHistoryApi);
apiRoutes.route("/explorer", explorerSearchApi);
apiRoutes.route("/explorer", explorerEditorApi);
apiRoutes.route("/explorer", explorerUploadApi);
apiRoutes.route("/explorer", explorerZipApi);
// Mount explorer seo API (匿名: 独立 /seo 前缀, 避开 authRequired 前缀拦截)
apiRoutes.route("/seo", seoApi);
// Mount explorer shareOut API (站间联合分享, 匿名: 独立 /shareOut 前缀, 避开 authRequired 前缀拦截)
apiRoutes.route("/shareOut", shareOutRouter);
// Mount explorer tagGroup / userShareTarget API
apiRoutes.route("/explorer", tagGroupApi);
// Mount admin API (用户管理)
apiRoutes.route("/admin", adminApi);
// Mount admin share API (分享管理)
apiRoutes.route("/admin", adminShareApi);
// Mount admin task API (后台任务管理)
apiRoutes.route("/admin", adminTaskApi);
// Mount admin server API (服务器信息/缓存/数据库)
apiRoutes.route("/admin", adminServerApi);
// Mount install API (001 install/index: 安装向导, 已安装时全部拒绝)
apiRoutes.route("/install", installApi);
// Mount admin repair API (异常数据修复)
apiRoutes.route("/admin", repairApi);
// Mount admin autoTask API (计划任务)
apiRoutes.route("/admin", autoTaskApi);
// Mount user msg API (短信/邮件发送)
apiRoutes.route("/user", msgApi);
// Mount plugin API (officeViewer / pdfjs viewers)
apiRoutes.route("/plugin", pluginApi);
// Mount comment API (评论/聊天面板)
apiRoutes.route("/comment", commentApi);
// Mount user viewImage API (壁纸图片转发)
apiRoutes.route("/user", viewImageApi);
// Mount user authRole API (角色权限)
apiRoutes.route("/user", authRoleApi);
// Mount user authPlugin API (插件权限)
apiRoutes.route("/user", authPluginApi);

// Catch-all for other MOD/ST/ACT patterns
apiRoutes.all("/:mod/:st/:act", async (c) => {
  const { mod, st, act } = c.req.param();
  const query = c.req.query();

  // Return appropriate default responses based on the module
  // This prevents the SPA from crashing on unimplemented features
  if (mod === "explorer") {
    if (st === "fav") {
      return c.json({ code: true, data: [] });
    }
    if (st === "tag") {
      return c.json({ code: true, data: [] });
    }
    if (st === "userShare") {
      return c.json({ code: true, data: [] });
    }
    if (st === "share") {
      return c.json({ code: true, data: [] });
    }
    if (st === "recycleDriver") {
      return c.json({ code: true, data: [] });
    }
    if (st === "auth") {
      return c.json({ code: true, data: { read: 1, write: 1, upload: 1, download: 1, delete: 1, share: 1, move: 1, edit: 1, remove: 1 } });
    }
    return c.json({ code: true, data: null });
  }

  if (mod === "user") {
    if (st === "setting") {
      return c.json({ code: true, data: null });
    }
    if (st === "authRole") {
      return c.json({ code: true, data: { roleList: { explorer: { read: 1, write: 1, upload: 1, download: 1, delete: 1, share: 1, move: 1, edit: 1, remove: 1 }, user: { edit: 1, fav: 1 } }, roleAuth: {} } });
    }
    return c.json({ code: true, data: null });
  }

  if (mod === "admin") {
    return c.json({ code: true, data: null });
  }

  if (mod === "setting") {
    return c.json({ code: true, data: null });
  }

  if (mod === "fav") {
    return c.json({ code: true, data: [] });
  }

  if (mod === "share") {
    return c.json({ code: true, data: [] });
  }

  if (mod === "desktop") {
    return c.json({ code: true, data: {} });
  }

  // Forward all unknown API calls with empty/default responses
  // This lets the SPA continue loading without breaking
  return c.json({
    code: true,
    data: null,
  });
});

export { apiRoutes };
