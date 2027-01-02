/**
 * User 登录、会话、授权与初始化路由 (复刻 001 user/index 控制器)。
 */
import { Hono } from "hono";
import type { Vars } from "../lib/types";
import { getUserByUsername, createSession, deleteSession, getUserById, getSetting, setSetting, getSession, getAllUserOptions, addAuditLog } from "../lib/db";
import { getSessionId, clearSessionCookie, setSessionCookie, verifyPassword, authRequired, sessionTtlHours } from "../lib/auth";
import { parseKodPassword } from "../lib/mcrypt";
import { t } from "../lib/i18n";
import { normalizeLang } from "../lib/i18n-lang";
import { checkImgCode } from "../lib/user-system";
import { clientIp, loginLockCheck, userLoginCheck, platformJsonOf } from "../lib/user-check";
import { loginStateCheck } from "../lib/login-state";

const userIndexApi = new Hono<{ Bindings: Env; Variables: Vars }>();

// ============ index ============

// loginSubmit
userIndexApi.post("/index/loginSubmit", async (c) => {
  const body: Record<string, string> = {};
  const rawBody = await c.req.parseBody().catch(() => ({}));
  for (const [k, v] of Object.entries(rawBody)) {
    body[k] = typeof v === "string" ? v : "";
  }
  const username = body.name || body.username || "";
  const password = body.password || "";
  const salt = body.salt || "";
  // 前端登录表单字段名为 rememberPassword (001 同), 老客户端可能传 remember
  const remember =
    body.rememberPassword === "1" ||
    body.rememberPassword === "true" ||
    body.remember === "1" ||
    body.remember === "true";

  if (!username || !password) {
    return c.json({ code: false, data: "用户名或密码错误!" });
  }

  // 001 helper::need_check_code: 系统开启 needCheckCode 时登录必须校验图形验证码
  if (String((await getSetting(c.env.DB, "needCheckCode")) ?? "0") === "1") {
    const cap = await checkImgCode(c as any, body.checkCode || "");
    if (!cap.ok) return c.json({ code: false, data: cap.msg });
  }

  const plainPassword = parseKodPassword(password, salt);
  if (!plainPassword) {
    return c.json({ code: false, data: "用户名或密码错误!" });
  }

  const user = await getUserByUsername(c.env.DB, username);
  if (!user) {
    return c.json({ code: false, data: "用户名或密码错误!" });
  }

  // 001 userDataInit: status=0 (禁用/未启用) 不允许登录
  if (Number(user.status ?? 1) === 0) {
    return c.json({ code: false, data: t("user.userEnabled") });
  }

  const valid = await verifyPassword(plainPassword, user.password_hash as string);
  // filter/userCheck::loginSubmitBefore - 密码连续错误锁定 (按 userID+IP)
  const lockError = await loginLockCheck(c.env.DB, Number(user.id), clientIp(c.req.raw), valid);
  if (lockError) {
    return c.json({ code: false, data: lockError });
  }
  if (!valid) {
    return c.json({ code: false, data: "用户名或密码错误!" });
  }

  // filter/userCheck::loginBefore - 登录 IP/设备限制
  const loginError = await userLoginCheck(c.env.DB, Number(user.id), c.req.raw);
  if (loginError) {
    return c.json({ code: false, data: loginError });
  }

  // 001 SystemOption sessionTime: 普通会话按配置时长(默认 4h, 滑动续期), 勾选"保持登录"30 天
  const ttlHours = await sessionTtlHours(c.env.DB);
  // Cookie Max-Age 必须是整数秒, ttlHours 可能是 0.5 这类小数
  const maxAge = remember ? 30 * 86400 : Math.floor(ttlHours * 3600);
  const sessionId = await createSession(c.env.DB, user.id as number, remember ? 720 : ttlHours);
  // filter/userLoginState::checkLimit - 同账号并发登录限制 + 记录登录设备
  await loginStateCheck(c.env.DB, Number(user.id), sessionId, c.req.raw);
  setSessionCookie(c, sessionId, maxAge);

  // 登录时若显式设置了 kodUserLanguage cookie, 持久化到用户配置(跨会话/设备兜底)。
  const cookieHeader = c.req.header("cookie") || "";
  const cookieLangRaw = (cookieHeader.match(/(?:^|;\s*)kodUserLanguage=([^;]+)/) || [])[1] || "";
  const cookieLang = cookieLangRaw ? normalizeLang(cookieLangRaw) : "";
  if (cookieLang) {
    try {
      const cfg = JSON.parse(String(user.config_json || "{}"));
      if (typeof cfg === "object" && cfg !== null && cfg.language !== cookieLang) {
        cfg.language = cookieLang;
        await c.env.DB.prepare("UPDATE users SET config_json = ? WHERE id = ?")
          .bind(JSON.stringify(cfg), user.id)
          .run()
          .catch(() => {});
      }
    } catch {
      // ignore malformed config
    }
  }

  // Set accessToken cookie too (003 SPA checks this).
  // Must append, otherwise it overwrites the kod_session Set-Cookie above.
  c.header("Set-Cookie", `accessToken=${sessionId}; HttpOnly; Path=/; Max-Age=${maxAge}; SameSite=Lax`, { append: true });

  // 登录日志 (001 admin/log::loginLog → model->addLog('user.index.loginSubmit', ...))
  const ip = c.req.header("cf-connecting-ip") || c.req.header("x-forwarded-for") || "";
  const ua = c.req.header("user-agent") || "";
  // 001 admin/log::loginLog - detail 记录 {is_wap, ua, HTTP_X_PLATFORM}, 供登录设备/日志解析
  const platformRaw = platformJsonOf(c.req.raw);
  const loginDetail: Record<string, any> = { is_wap: false, ua };
  if (platformRaw) {
    loginDetail.is_wap = true;
    loginDetail.HTTP_X_PLATFORM = platformRaw;
  }
  await addAuditLog(c.env.DB, "user.index.loginSubmit", user.id as number, null, ip, ua, JSON.stringify(loginDetail)).catch(() => {});

  // 001: show_json('ok', true, accessToken) —— data 固定 'ok', info 为 accessToken, 官方客户端据此认证。
  // worker accessToken 即会话 id (与 kod_session cookie 等价), 供客户端通过 query accessToken 携带。
  return c.json({
    code: true,
    data: "ok",
    info: sessionId,
  });
});

// accessTokenGet - 001 user/index/accessTokenGet: 返回当前会话 accessToken (官方客户端登录后调用)
userIndexApi.get("/index/accessTokenGet", authRequired, async (c) => {
  const sessionId = getSessionId(c) || "";
  return c.json({ code: true, data: sessionId });
});

// logout
userIndexApi.get("/index/logout", async (c) => {
  const sessionId = getSessionId(c);
  if (sessionId) {
    // 001 全局 Hook 自动记录登出日志 (user.index.logout)
    const sess = await getSession(c.env.DB, sessionId).catch(() => null);
    if (sess?.user_id) {
      const ip = c.req.header("cf-connecting-ip") || c.req.header("x-forwarded-for") || "";
      const ua = c.req.header("user-agent") || "";
      await addAuditLog(c.env.DB, "user.index.logout", sess.user_id as number, null, ip, ua, null).catch(() => {});
    }
    await deleteSession(c.env.DB, sessionId);
  }
  clearSessionCookie(c);
  c.header("Set-Cookie", "accessToken=; Path=/; Max-Age=0; SameSite=Lax", { append: true });
  return c.json({ code: true, data: "ok" });
});

// maintenance - 001 user/index::maintenance: 系统维护模式开关 (SystemOption.maintenance)
//  不带 update: 返回当前状态; ?update=1&value=1 开启 / ?update=1&value=0 关闭 (仅管理员可改)
userIndexApi.all("/index/maintenance", async (c) => {
  const params: Record<string, string> = {};
  const body = await c.req.parseBody().catch(() => ({}));
  for (const [k, v] of Object.entries(body)) params[k] = typeof v === "string" ? v : "";
  for (const [k, v] of Object.entries(c.req.query())) params[k] = typeof v === "string" ? v : "";

  const isUpdate = params.update === "1" || params.update === "true";
  if (!isUpdate) {
    const cur = await getSetting(c.env.DB, "maintenance");
    return c.json({ code: true, data: { maintenance: cur === "1" || cur === "true" ? 1 : 0 } });
  }
  const sid = getSessionId(c);
  const sess = sid ? await getSession(c.env.DB, sid) : null;
  const isRoot = !!sess && (sess.role === "admin" || sess.role === "root");
  if (!isRoot) return c.json({ code: false, data: t("explorer.noPermissionAction") });
  const val = params.value === "1" || params.value === "true" ? "1" : "0";
  await setSetting(c.env.DB, "maintenance", val);
  return c.json({ code: true, data: "ok" });
});

// accessToken - 001 user/index/accessToken: 输出当前会话 token (纯文本)
// Worker 中 accessToken 即会话 id (与 kod_session cookie 等价, 见 sso-api)。
userIndexApi.all("/index/accessToken", async (c) => {
  const sessionId = getSessionId(c);
  const session = sessionId ? await getSession(c.env.DB, sessionId) : null;
  if (!sessionId || !session) {
    return c.json({ code: false, data: t("user.loginFirst") });
  }
  return c.body(sessionId);
});

// autoLogin - 001 user/index/autoLogin: 登录校验并自动跳转
// 已登录(且非登录错误标记)则跳转 link, 可附带 kodTokenApi; 未登录跳转登录页并携带 link。
userIndexApi.all("/index/autoLogin", async (c) => {
  const query = c.req.query();
  const link = query.link || "";
  if (!link) return c.body(null);

  const errorTips = (query.msg || "") === "[API LOGIN]" ? "" : query.msg || "";
  const sessionId = getSessionId(c);
  const session = sessionId ? await getSession(c.env.DB, sessionId) : null;
  if (session && !errorTips) {
    let target = link;
    if (query.callbackToken === "1") {
      const param = "kodTokenApi=" + encodeURIComponent(sessionId || "");
      target += target.includes("?") ? "&" + param : "?" + param;
    }
    return c.redirect(target, 302);
  }

  let hash = "#user/login&link=" + encodeURIComponent(link);
  if (query.msg !== undefined) hash += "&msg=" + query.msg;
  if (query.callbackToken !== undefined) hash += "&callbackToken=1";
  const origin = new URL(c.req.url).origin;
  return c.redirect(origin + "/" + hash, 302);
});

// loginCheck - returns current user info or null
userIndexApi.get("/index/loginCheck", async (c) => {
  const sessionId = getSessionId(c);
  if (!sessionId) {
    return c.json({ code: true, data: null });
  }

  const session = await getSession(c.env.DB, sessionId);
  if (!session) {
    return c.json({ code: true, data: null });
  }

  const user = await getUserById(c.env.DB, session.user_id as number);
  if (!user) {
    return c.json({ code: true, data: null });
  }

  return c.json({
    code: true,
    data: {
      userID: user.id,
      name: user.username,
      nickname: user.nickname,
      email: user.email,
      avatar: user.avatar,
      role: user.role,
      status: user.status,
    },
  });
});

// userInfo
// 001: 用户配置 = config_json 默认值 合并 user_option(type='') 覆盖项;
// setConfig 只写 user_option, 此处必须合并, 否则刷新后所有设置"变回"。
userIndexApi.get("/index/userInfo", authRequired, async (c) => {
  const u = c.get("currentUser");
  const userOptions = await getAllUserOptions(c.env.DB, u.id);
  return c.json({
    code: true,
    data: {
      userID: u.id,
      name: u.username,
      nickname: u.nickname,
      role: u.role,
      config: { ...JSON.parse(u.config_json || "{}"), ...userOptions },
    },
  });
});

// license - returns license status (GET/POST)
userIndexApi.get("/license", async (c) => {
  return c.json({ code: true, data: { valid: true, type: "dev", expired: false, versionType: "B", versionText: "开发版" } });
});
userIndexApi.post("/license", async (c) => {
  return c.json({ code: true, data: { valid: true, type: "dev", expired: false, versionType: "B", versionText: "开发版" } });
});
// license/index - 前端 apiConfig 的 licenseRegister 指向 user/license/index (001 商业授权模块,
// 本仓库不含该模块源码; 开发版一律视为已授权, 返回前端弹窗可直接展示的文案)
const licenseRegisterHandler = async (c: any) => {
  return c.json({ code: true, data: t("common.version.authorizeSuccess") });
};
userIndexApi.get("/license/index", licenseRegisterHandler);
userIndexApi.post("/license/index", licenseRegisterHandler);


// setup - ensure admin user exists (call once to initialize)
userIndexApi.post("/setup", async (c) => {
  const { username, password } = await c.req.json().catch(() => ({ username: "admin", password: "admin123" }));
  const encoder = new TextEncoder();
  const hashBuffer = await crypto.subtle.digest("SHA-256", encoder.encode(password));
  const passwordHash = Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  await c.env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      nickname TEXT DEFAULT '',
      email TEXT DEFAULT '',
      role TEXT DEFAULT 'user',
      config_json TEXT DEFAULT '{}',
      status INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    )`
  ).run();
  await c.env.DB.prepare(
    `INSERT OR IGNORE INTO users (username, password_hash, nickname, role, status) VALUES (?, ?, 'Administrator', 'admin', 1)`
  ).bind(username, passwordHash).run();
  return c.json({ code: true, data: "Admin user ready" });
});

export { userIndexApi };
