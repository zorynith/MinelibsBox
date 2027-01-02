/**
 * User API - login, options, lang, plugins
 * These are the critical APIs the 003 SPA needs to bootstrap
 */
import { Hono } from "hono";
import { getUserByUsername, createSession, deleteSession, getUserById, getSetting, setSetting, getSession, getDefaultIoSource, getUserOption, getAllUserOptions, addAuditLog, parseSettingValue } from "../lib/db";
import { getSessionId, clearSessionCookie, setSessionCookie, verifyPassword, authRequired, sessionTtlHours } from "../lib/auth";
import { parseKodPassword } from "../lib/mcrypt";
import { DEV_KOD, devLicenseHashes } from "../lib/license";
import { t } from "../lib/i18n";
import { detectLang, loadLangPack, normalizeLang } from "../lib/i18n-lang";
import { renderPluginsJs, mergePluginLang } from "../lib/plugins";
import { taskResultGet } from "../lib/task-result-cache";
import { accountApi } from "./user-account-api";
import { ssoApi } from "./sso-api";
import { msgApi } from "./msg-api";
import { viewImageApi } from "./view-image-api";
import { authRoleApi } from "./auth-role-api";
import { authPluginApi } from "./auth-plugin-api";
import { taskListData } from "./admin-task-api";
import { getAppHost, getStaticHost, checkImgCode } from "../lib/user-system";
import { clientIp, loginLockCheck, userLoginCheck, platformJsonOf } from "../lib/user-check";
import { loginStateCheck } from "../lib/login-state";
import type { Vars } from "../lib/types";

const userApi = new Hono<{ Bindings: Env; Variables: Vars }>();

// Keys persisted in the `settings` table that mirror 001 language-pack keys.
// When the admin edits enterprise info (copyright/powerBy/desc/contact/...), the
// SPA sends these dotted keys to admin/setting/set; the Worker must overlay them
// onto the returned language pack so window.LNG reflects the saved values after
// a refresh (otherwise the copyright dialog keeps showing the static default).
const COPYRIGHT_LNG_KEYS = [
  "common.copyright.name",
  "common.copyright.nameTitle",
  "common.copyright.nameDesc",
  "common.copyright.desc",
  "common.copyright.contact",
  "common.copyright.powerBy",
  "common.copyright.homepage",
  "common.copyright.metaKeywords",
  "common.copyright.metaName",
];

// Read the full `settings` table into a map, JSON-first deserialization
// (same semantics as admin/setting/get). String values stay raw strings.
async function loadSettingsMap(db: D1Database): Promise<Record<string, any>> {
  const rows = await db.prepare("SELECT key, value FROM settings").all();
  const map: Record<string, any> = {};
  for (const r of rows.results as any[]) {
    // sourceSecretList 等"JSON 字符串"型配置保持字符串, 否则前端 jsonDecode 拿到数组会解析失败
    map[r.key] = parseSettingValue(r.key, r.value);
  }
  return map;
}

// Overlay saved copyright/language-pack keys onto a language pack list.
function overlayCopyright(list: Record<string, any>, settings: Record<string, any>): void {
  for (const k of COPYRIGHT_LNG_KEYS) {
    if (settings[k] !== undefined) list[k] = settings[k];
  }
}

// ============ index ============

// loginSubmit
userApi.post("/index/loginSubmit", async (c) => {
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
userApi.get("/index/accessTokenGet", authRequired, async (c) => {
  const sessionId = getSessionId(c) || "";
  return c.json({ code: true, data: sessionId });
});

// logout
userApi.get("/index/logout", async (c) => {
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
userApi.all("/index/maintenance", async (c) => {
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
userApi.all("/index/accessToken", async (c) => {
  const sessionId = getSessionId(c);
  const session = sessionId ? await getSession(c.env.DB, sessionId) : null;
  if (!sessionId || !session) {
    return c.json({ code: false, data: t("user.loginFirst") });
  }
  return c.body(sessionId);
});

// autoLogin - 001 user/index/autoLogin: 登录校验并自动跳转
// 已登录(且非登录错误标记)则跳转 link, 可附带 kodTokenApi; 未登录跳转登录页并携带 link。
userApi.all("/index/autoLogin", async (c) => {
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
userApi.get("/index/loginCheck", async (c) => {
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
userApi.get("/index/userInfo", authRequired, async (c) => {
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

const userSpaceCache = new Map<string, { sizeUse: number; ts: number }>();
const USER_SPACE_TTL = 10_000;

async function userSpaceUsed(env: Env, username: string): Promise<number> {
  const hit = userSpaceCache.get(username);
  if (hit && Date.now() - hit.ts < USER_SPACE_TTL) return hit.sizeUse;
  let size = 0;
  try {
    const prefix = `${username}/`;
    let cursor: string | undefined;
    do {
      const listed = await env.FILES.list({ prefix, cursor, limit: 1000 });
      for (const o of listed.objects) size += o.size;
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
  } catch {
    // R2 不可用时不阻塞登录
  }
  userSpaceCache.set(username, { sizeUse: size, ts: Date.now() });
  return size;
}

// license - returns license status (GET/POST)
userApi.get("/license", async (c) => {
  return c.json({ code: true, data: { valid: true, type: "dev", expired: false, versionType: "B", versionText: "开发版" } });
});
userApi.post("/license", async (c) => {
  return c.json({ code: true, data: { valid: true, type: "dev", expired: false, versionType: "B", versionText: "开发版" } });
});
// license/index - 前端 apiConfig 的 licenseRegister 指向 user/license/index (001 商业授权模块,
// 本仓库不含该模块源码; 开发版一律视为已授权, 返回前端弹窗可直接展示的文案)
const licenseRegisterHandler = async (c: any) => {
  return c.json({ code: true, data: t("common.version.authorizeSuccess") });
};
userApi.get("/license/index", licenseRegisterHandler);
userApi.post("/license/index", licenseRegisterHandler);

// call - system call endpoint (seajs uses eval, must return JS)
userApi.get("/view/call", async (c) => {
  return c.body("define({});", 200, { "Content-Type": "application/javascript" });
});

// setup - ensure admin user exists (call once to initialize)
userApi.post("/setup", async (c) => {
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

// ============ view ============

// options - CRITICAL: returns all system/user config for SPA bootstrap
// Must exactly match the original PHP format to prevent SPA crashes
userApi.get("/view/options", async (c) => {
  const appHost = getAppHost(c);
  const staticPath = getStaticHost(c);
  const lang = detectLang(c);

  // Build permission roleList (flat key-value object as in original PHP)
  const permList: Record<string, number> = {
    "explorer.add": 1, "explorer.upload": 1, "explorer.view": 1,
    "explorer.download": 1, "explorer.edit": 1, "explorer.remove": 1,
    "explorer.share": 1, "explorer.move": 1, "explorer.server": 0,
    "explorer.recycle": 1, "explorer.fav": 1, "explorer.tag": 1,
    "explorer.comment": 1, "explorer.copy": 1, "explorer.clone": 1,
    "explorer.searchContent": 1, "explorer.fileLog": 1,
    "explorer.fileOutLink": 1, "explorer.fileInLink": 0,
    "explorer.setBackground": 1, "explorer.pathInfo": 1,
    "explorer.unzipList": 1,
    "user.edit": 1, "user.fav": 1, "user.share": 1,
    "admin.setting": 0, "admin.member": 0, "admin.group": 0,
    "admin.role": 0, "admin.auth": 0, "admin.plugin": 0,
    "admin.storage": 0, "admin.share": 0, "admin.loginCheck": 0,
    "admin.log": 0, "admin.task": 0, "admin.backup": 0,
  };

  const userRoleAuth = {
    info: { roleID: "0", roleName: "user" },
    allowAction: {
      "explorer.add": 1, "explorer.upload": 1, "explorer.view": 1,
      "explorer.download": 1, "explorer.edit": 1, "explorer.remove": 1,
      "explorer.share": 1, "explorer.move": 1, "explorer.server": 0,
      "explorer.recycle": 1, "explorer.fav": 1, "explorer.tag": 1,
      "explorer.comment": 1, "explorer.copy": 1, "explorer.clone": 1,
      "explorer.searchContent": 1, "explorer.fileLog": 1,
      "explorer.fileOutLink": 1, "explorer.fileInLink": 0,
      "explorer.setBackground": 1, "explorer.pathInfo": 1,
      "explorer.unzipList": 1,
      "user.edit": 1, "user.fav": 1, "user.share": 1,
      "admin.setting": 0, "admin.member": 0, "admin.group": 0,
      "admin.role": 0, "admin.auth": 0, "admin.plugin": 0,
      "admin.storage": 0, "admin.share": 0, "admin.loginCheck": 0,
      "admin.log": 0, "admin.task": 0, "admin.backup": 0,
    },
    roleList: permList,
  };

  // Check session
  const defaultIo = await getDefaultIoSource(c.env.DB);
  const defaultSizeMax = defaultIo ? parseInt(String((defaultIo as any).size_max ?? "0"), 10) : 0;
  const defaultTargetSpace = { sizeMax: defaultSizeMax * 1024 * 1024 * 1024, sizeUse: 0 };

  let userObj: any = {
    userID: "",
    myhome: "{source:home}",
    desktop: "{source:home}/桌面/",
    isRoot: 0,
    info: { userID: "", name: "", nickName: "", nickname: "", role: "", sex: 0, email: "", phone: "", avatar: "", sizeMax: 0, sizeUse: 0 },
    role: userRoleAuth,
    config: {
      listType: "icon", listSortField: "name", listSortOrder: "up",
      fileIconSize: "80", fileOpenClick: "dbclick", fileShowDesc: "0",
      fileShowRename: "1", animateOpen: "1", soundOpen: "0",
      theme: "auto", themeImage: "", wall: "4", language: lang,
      listTypeKeep: "1", listSortKeep: "1", menuBarAutoHide: "0",
      pathSafeSpaceShow: "1", themeStyle: "theme-windows",
      fileRepeat: "replace", recycleOpen: "1", kodAppDefault: "",
      fileIconSizeDesktop: "70", fileIconSizePhoto: "120",
      photoConfig: "", imageThumb: "1", fileSelect: "1",
      displayHideFile: "0", filePanel: "1",
      shareToMeShowType: "list", messageSendType: "enter",
      loginDevice: "",
      resizeConfig: JSON.stringify({
        filename: 250, filetype: 80, filesize: 80, filetime: 215,
        editorTreeWidth: 220, explorerTreeWidth: 220,
      }),
    },
    editorConfig: {},
    isRootAllowIO: 0,
    isRootAllowAll: 1,
    targetSpace: defaultTargetSpace,
    isOpenSafeSpace: false,
  };

  const sessionId = getSessionId(c);
  if (sessionId) {
    const session = await getSession(c.env.DB, sessionId);
    if (session) {
      const isAdmin = session.role === "admin";
      const sessionUsername = String(session.username);
      const userSpaceUsedBytes = await userSpaceUsed(c.env, sessionUsername);

      // Build admin permissions if user is admin
      if (isAdmin) {
        Object.keys(permList).forEach(k => { (permList as Record<string, number>)[k] = 1; });
        Object.keys(userRoleAuth.allowAction).forEach(k => { (userRoleAuth.allowAction as Record<string, number>)[k] = 1; });
      }

      // G.user.role 必须是扁平权限对象 {key: 0|1}（前端 allow()/adminAuth()/initAuth() 直接按 key 取值）。
      // 001 语义: 权限点来自 users.roleID 的主角色(roles.auth), 与 user_groups.authID(部门权限组, auths 表)无关。
      // 部门权限组影响的是部门内文件权限(explorer.*), 不影响 admin.* 全局权限。
      const roleAuth: Record<string, number> = {};
      try {
        let primaryRole = Number(session.roleID ?? 0) || 0;
        if (!primaryRole) primaryRole = isAdmin ? 1 : 3;
        const roleInfo = await c.env.DB.prepare("SELECT auth FROM roles WHERE id = ?").bind(primaryRole).first<{ auth: string }>();
        for (const p of String(roleInfo?.auth || "").split(",").map(x => x.trim()).filter(Boolean)) roleAuth[p] = 1;
      } catch {
        // roles 表不可用时回退为仅给基础用户权限
      }
      for (const k of Object.keys(permList)) if (roleAuth[k] !== 1) roleAuth[k] = 0;

      userObj = {
        userID: session.user_id,
        myhome: "{source:home}",
        desktop: "{source:home}/桌面/",
        isRoot: isAdmin ? 1 : 0,
        info: {
          userID: session.user_id,
          name: session.username,
          nickName: session.nickname || session.username,
          nickname: session.nickname || session.username,
          role: session.role,
          sex: 0, email: session.email || "", phone: "", avatar: session.avatar || "",
          sizeMax: defaultSizeMax, sizeUse: userSpaceUsedBytes, status: 1,
        },
        role: roleAuth,
        config: {
          ...{
          listType: "icon", listSortField: "name", listSortOrder: "up",
          fileIconSize: "80", fileOpenClick: "dbclick", fileShowDesc: "0",
          fileShowRename: "1", animateOpen: "1", soundOpen: "0",
          theme: "auto", themeImage: "", wall: "4", language: lang,
          listTypeKeep: "1", listSortKeep: "1", menuBarAutoHide: "0",
          pathSafeSpaceShow: "1", themeStyle: "theme-windows",
          fileRepeat: "replace", recycleOpen: "1", kodAppDefault: "",
          fileIconSizeDesktop: "70", fileIconSizePhoto: "120",
          photoConfig: "", imageThumb: "1", fileSelect: "1",
          displayHideFile: "0", filePanel: "1",
          shareToMeShowType: "list", messageSendType: "enter",
          loginDevice: "",
          resizeConfig: JSON.stringify({
            filename: 250, filetype: 80, filesize: 80, filetime: 215,
            editorTreeWidth: 220, explorerTreeWidth: 220,
          }),
        },
          // 001: 用户配置默认值之上合并 user_option(type='') 覆盖项, 否则刷新后设置全部"变回"默认
          ...(await getAllUserOptions(c.env.DB, session.user_id as number)),
        },
        editorConfig: await getAllUserOptions(c.env.DB, session.user_id as number, "editor"),
        isRootAllowIO: isAdmin ? 1 : 0,
        isRootAllowAll: isAdmin ? 1 : 1,
        targetSpace: { sizeMax: defaultSizeMax * 1024 * 1024 * 1024, sizeUse: userSpaceUsedBytes },
        isOpenSafeSpace: (await getUserOption(c.env.DB, session.user_id as number, "safe_open", "safe")) === "1",
      };
    }
  }

  const licenseHashes = devLicenseHashes();

  const options = {
    kod: {
      systemOS: "-",
      phpVersion: "-",
      appApi: appHost + "index.php?",
      APP_HOST: appHost,
      APP_HOST_LINK: appHost,
      ENV_DEV: false,
      staticPath: staticPath,
      version: DEV_KOD.version,
      build: DEV_KOD.build,
      channel: DEV_KOD.channel,
      kodID: DEV_KOD.kodID,
      versionType: DEV_KOD.versionType,
      versionHash: licenseHashes.versionHash,
      versionHashUser: licenseHashes.versionHashUser,
    },
    io: {
      KOD_SOURCE: "{source}",
      KOD_IO: "{io}",
      KOD_SHARE_ITEM: "{shareItem}",
      KOD_SHARE_LINK: "{shareItemLink}",
      KOD_SHARE_OUTER: "{shareOuter}",
      KOD_USER_RECYCLE: "{userRecycle}",
      KOD_USER_FAV: "{userFav}",
      KOD_USER_SHARE: "{userShare}",
      KOD_USER_FILE_TAG: "{userFileTag}",
      KOD_USER_FILE_TYPE: "{userFileType}",
      KOD_GROUP_ROOT_SELF: "{groupRootSelf}",
      KOD_USER_DRIVER: "{userDriver}",
      KOD_USER_DRIVER_ITEM: "{userDriverItem}",
      KOD_USER_RECENT: "{userRencent}",
      KOD_USER_SHARE_TO_ME: "{shareToMe}",
      KOD_USER_SHARE_LINK: "{userShareLink}",
      KOD_SEARCH: "{search}",
      KOD_BLOCK: "{block}",
    },
    user: userObj,
    system: {
      version: "",
      build: "",
      name: "MbesBox",
      desc: "——Minelibs资源管理器",
      logo: staticPath + "images/common/logo.png",
      favicon: staticPath + "images/icon/fav.png",
      copyright: "MbesBox",
      powerBy: "MbesBox",
      language: lang,
      theme: "win10",
      wallpaper: "",
      recycleOpen: 1,
      recycleDay: 30,
      chunkSize: 4194304,
      uploadThreads: 3,
      checkChunk: 1,
      soundOpen: 0,
      animateOpen: 1,
      fileSelect: 1,
      imageThumb: 1,
      officePreview: "0",
      paramRewrite: "1",
      pluginServer: "",
      appType: {
        tools: { type: "tools", name: "explorer.app.groupTools", class: "ri-tools-fill" },
        game: { type: "game", name: "explorer.app.groupGame", class: "ri-gamepad-fill" },
        movie: { type: "movie", name: "explorer.app.groupMovie", class: "ri-film-line" },
        music: { type: "music", name: "explorer.app.groupMusic", class: "ri-music-fill-2" },
        life: { type: "life", name: "explorer.app.groupLife", class: "ri-map-pin-fill-2" },
        others: { type: "others", name: "common.others", class: "ri-more-fill" },
      },
      versionHash: "",
      versionHashUser: "",
      settings: {
        upload: {
          chunkSize: 10485760, threads: 10,
          ignoreName: ".DS_Store,Thumb.db", chunkRetry: 2,
          sendAsBinary: 1, httpSendFile: false,
          ignoreExt: "", allowExt: "", downloadSpeed: 0, ignoreFileSize: 0,
        },
        downloadUrlTime: 0, apiLoginToken: "", paramRewrite: false,
        ioAvailed: "local,ftp,oss,qiniu,cos,s3,oos,uss,minio,eos,eds,obs,jos",
        ioFileOutServer: false, ioUploadServer: false,
        fileEditLockTimeout: 1200, fileHistoryMax: 500, fileHistoryLocal: 1,
        uploadFileNumberMax: 0, storeFileNumberMax: 0,
        shareLinkSizeMax: 0, unzipFileSizeMax: 0, zipFileSizeMax: 0,
        groupCompany: 0, shareLinkExpireTime: 0, userLoginLimit: 5,
        pathShowUrlParam: 0, ioReadMax: 31457280,
        staticPath: staticPath,
        kodApiServer: "https://api.kodcloud.com/?",
        allowHeaderCookie: "1", searchContent: 1, searchMutil: 1,
        allowSEO: 1, systemBackup: 1, bigFileForce: 0, fileViewLog: 0,
        appType: {
          tools: { type: "tools", name: "explorer.app.groupTools", class: "ri-tools-fill" },
          game: { type: "game", name: "explorer.app.groupGame", class: "ri-gamepad-fill" },
          movie: { type: "movie", name: "explorer.app.groupMovie", class: "ri-film-line" },
          music: { type: "music", name: "explorer.app.groupMusic", class: "ri-music-fill-2" },
          life: { type: "life", name: "explorer.app.groupLife", class: "ri-map-pin-fill-2" },
          others: { type: "others", name: "common.others", class: "ri-more-fill" },
        },
        documentType: {
          doc: { name: "文档", ext: "txt,md,pdf,ofd,doc,docx,xls,xlsx,ppt,pptx,xps,pps,ppsx,ods,odt,odp,docm,dot,dotm,xlsb,xlsm,mht,djvu,wps,dpt,csv,et,ett,pages,numbers,key,dotx,vsd,vsdx,mpp" },
          image: { name: "图片", ext: "jpg,jpeg,png,gif,bmp,ico,svg,webp,tif,tiff,cdr,svgz,xbm,eps,pjepg,heic,raw,psd,ai" },
          music: { name: "音乐", ext: "mp3,wav,wma,m4a,ogg,omf,amr,aa3,flac,aac,cda,aif,aiff,mid,ra,ape" },
          movie: { name: "视频", ext: "mp4,flv,rm,rmvb,avi,mkv,mov,f4v,mpeg,mpg,vob,wmv,ogv,webm,3gp,mts,m2ts,m4v,mpe,3g2,asf,dat,asx,wvx,mpa" },
          zip: { name: "压缩包", ext: "zip,gz,rar,iso,tar,7z,ar,bz,bz2,xz,arj" },
          others: { name: "其他", ext: "" },
        },
        sourceMeta: {
          configItem: { defaultShow: "user_sourceAlias,user_sourceCover", fileAllow: "user_sourceAlias,user_sourceCover,user_sourceNumber,user_sourceParticipant", folderAllow: "user_sourceAlias,user_sourceCover,user_sourceParticipant" },
          user_sourceAlias: {
            type: "fileSelect", value: "", display: "关联文件(附件)",
            info: { single: false, type: "all", makeUrl: false, valueKey: "path", valueShowKey: "name", title: "关联文件(附件)", authCheck: "read" },
          },
          user_sourceCover: {
            type: "fileSelect", value: "", display: "文档封面",
            info: { single: true, type: "file", makeUrl: true, valueKey: "downloadPath", valueShowKey: "name", title: "文档封面", authCheck: "read" },
          },
          user_sourceNumber: { type: "input", value: "", display: "宗卷编号" },
          user_sourceParticipant: { type: "user", value: "", display: "参与者", selectType: "mutil" },
        },
        userDefaultTag: [
          { name: "explorer.tag.default1", style: "label-blue-normal" },
          { name: "explorer.tag.default2", style: "label-red-normal" },
          { name: "explorer.tag.default3", style: "label-yellow-normal" },
          { name: "common.others", style: "label-green-normal" },
        ],
        ioClassList: {
          local: "Local", ftp: "FTP", oss: "OSS", qiniu: "Qiniu", cos: "COS", s3: "S3",
          oos: "OOS", uss: "USS", minio: "MinIO", eos: "EOS", eds: "EDS", obs: "OBS", jos: "JOS",
          moss: "MOSS", nos: "NOS", baidu: "Baidu", onedrive: "OneDrive",
          base: "Base", bases3: "BaseS3", db: "DB", dbshareitem: "DbShareItem", dbsharelink: "DbShareLink",
          drivershareitem: "DriverShareItem", driversharelink: "DriverShareLink", drivershareouter: "DriverShareOuter",
          stream: "Stream", url: "Url",
        },
      },
      options: {
        systemPassword: "", systemName: "MbesBox", systemDesc: "——Minelibs资源管理器",
        systemNameType: "image",
        systemLogo: staticPath + "images/common/logo.png",
        systemLogoMenu: staticPath + "images/common/logo-kod.png",
        adminTheme: "black",
        pathHidden: "Thumb.db,.DS_Store,.gitignore,.git,*.temp,*.tmp",
        autoLogin: "0", needCheckCode: "0", firstIn: "explorer",
        globalIcp: "", globalCss: "", globalHtml: "",
        newUserApp: "高德地图,icloud",
        newUserFolder: "我的文档,我的图片,我的音乐",
        newGroupFolder: "共享资源,文档,其他",
        groupRootName: "企业网盘",
        versionType: "B", rootListUser: 0, rootListGroup: 0,
        groupAuthOuther: 1, currentVersion: "",
        orderSort: "desc", dateFormat: "Y-m-d",
        fileEncryption: "all",
        passwordErrorLock: "1", passwordLockNumber: "5", passwordLockTime: "60",
        passwordRule: "strongMore", loginCheckAllow: "",
        csrfProtect: "1", downloadZipClient: "1", downloadZipLimit: "0",
        dragDownload: "1", dragDownloadZip: "0", dragDownloadLimit: 20,
        showFileLink: "1", showFileMd5: "1",
        systemRecycleOpen: "0", systemRecycleClear: "180", systemBackup: "1",
        groupTagAllow: "0", groupSpaceLimit: "0", groupSpaceLimitLevel: "5",
        pathSafeSpaceEnable: "1", shareToMeAllowTree: "1",
        shareLinkAllow: "1", shareLinkZip: "1", shareLinkPasswordAllowEmpty: "1",
        shareLinkAllowGuest: "1", shareLinkUserDisableSkip: "1", shareLinkAllowEdit: "1",
        shareOutAllowSend: "1", shareOutAllowRecive: "1",
        shareOutSiteSafe: "", shareOutSiteApiKey: "",
        desktopAppDisable: "",
        treeOpen: "my,myFav,myGroup,rootGroup,recentDoc,fileType,fileTag,driver",
        groupListChild: "1", groupRootListChild: "1",
        wallpageDesktop: "1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17",
        wallpageLogin: "2,3,6,8,9,11,12,16,17",
        emailType: "0", email: "",
        sourceSecret: "0", sourceSecretSetUser: "", sourceSecretMaxID: "0",
        sourceSecretList: "[{\"id\":\"\",\"title\":\"A-绝密\",\"style\":\"#E64A19\",\"auth\":\"\"},{\"id\":\"\",\"title\":\"B-机密\",\"style\":\"#FF5722\",\"auth\":\"\"},{\"id\":\"\",\"title\":\"C-秘密\",\"style\":\"#E57754\",\"auth\":\"\"}]",
        loginConfig: { loginWith: [], allowPhone: "1", openRegist: "0" },
        regist: { openRegist: "0", checkRegist: "0", sizeMax: "0", roleID: "", groupInfo: "{\"1\":\"\"}", allowPhone: "1" },
        allowNickNameRpt: false,
        menu: [
          { name: "desktop", type: "system", url: "desktop", target: "_self", use: "1" },
          { name: "explorer", type: "system", url: "explorer", target: "_self", use: "1" },
          { name: "editor", type: "", url: "editor", target: "_self", use: "0" },
          { name: "官网", url: "", icon: "ri-home-line-3", target: "inline", use: "0" },
        ],
        searchFulltext: 0, searchNumberUseLike: 0,
        searchFulltextForce: 0, searchFulltextInnodb: 0,
      },
      all: {
        hash: licenseHashes.systemHash,
        theme: "mac,win10,win7,metro,metro_green,metro_purple,metro_pink,metro_orange,alpha_image,alpha_image_sun,alpha_image_sky,diy",
        codeTheme: "chrome,clouds,crimson_editor,eclipse,github,kuroir,solarized_light,tomorrow,xcode,gruvbox_light_hard,cloud9_day,ambiance,monokai,idle_fingers,pastel_on_dark,solarized_dark,twilight,tomorrow_night_blue,tomorrow_night_eighties,github_dark,cloud9_night,gruvbox_dark_hard",
        codeFont: "Source Code Pro,Consolas,Courier,DejaVu Sans Mono,Liberation Mono,Menlo,Monaco,Monospace",
        language: {
          "zh-CN": ["简体中文", "简体中文", "Simplified Chinese", "cn"],
          "zh-TW": ["繁體中文", "繁體中文", "Traditional Chinese", "tw"],
          "en": ["English", "英语", "English", "us"],
          "ar": ["العربية", "阿拉伯语", "Arabic", "sa"],
          "ja": ["日本語", "日语", "Japanese", "jp"],
          "ko": ["한국어", "韩语", "Korean", "kr"],
          "fr": ["Français", "法语", "French", "fr"],
          "de": ["Deutsch", "德语", "German", "de"],
          "ru": ["Русский", "俄语", "Russian", "ru"],
          "es": ["Español", "西班牙语", "Spanish", "es"],
          "it": ["Italiano", "意大利语", "Italian", "it"],
          "pt": ["Português", "葡萄牙语", "Portuguese", "pt"],
          "vi": ["Tiếng Việt", "越南语", "Vietnamese", "vn"],
          "th": ["ไทย", "泰语", "Thai", "th"],
          "id": ["Bahasa Indonesia", "印尼语", "Indonesian", "id"],
        },
      },
    },
    lang,
  };

  // Merge persisted system settings onto the hard-coded defaults so edits to
  // systemName/systemDesc/wallpageDesktop/wallpageLogin/... survive a refresh.
  // 001: system.options = settingSystemDefault merged with SystemOption->get().
  const settingsMap = await loadSettingsMap(c.env.DB);
  const sysOptions = (options as any).system.options;
  for (const [k, v] of Object.entries(settingsMap)) {
    if (k.startsWith("common.copyright.")) continue; // language-pack keys, not options
    sysOptions[k] = v;
  }
  // kodApiServer 等平台级配置在 system.settings 层, 同样允许后台覆盖(壁纸/插件/邮件等依赖)
  const sysSettings = (options as any).system.settings;
  if (settingsMap.kodApiServer !== undefined) sysSettings.kodApiServer = settingsMap.kodApiServer;

  // 001 user/index::index: 把后台的传输配置回填到 client 实际读取的 system.settings.upload
  // (此前这些值只进了 system.options, 前端读 settings.upload.* 永远是硬编码, 后台开关全部失效)
  {
    const up = sysSettings.upload;
    const num = (k: string) => {
      const n = parseInt(String(settingsMap[k] ?? ""), 10);
      return Number.isFinite(n) && n >= 0 ? n : null;
    };
    const str = (k: string) => {
      const v = settingsMap[k];
      return typeof v === "string" ? v : null;
    };
    const chunkSize = num("chunkSize");
    if (chunkSize && chunkSize > 0) up.chunkSize = chunkSize;
    const threads = num("threads");
    if (threads && threads > 0) up.threads = threads;
    const chunkRetry = num("chunkRetry");
    if (chunkRetry !== null) up.chunkRetry = chunkRetry;
    const ignoreName = str("ignoreName");
    if (ignoreName !== null) up.ignoreName = ignoreName;
    const ignoreExt = str("ignoreExt");
    if (ignoreExt !== null) up.ignoreExt = ignoreExt;
    const allowExt = str("allowExt");
    if (allowExt !== null) up.allowExt = allowExt;
    const downloadSpeed = num("downloadSpeed");
    if (downloadSpeed !== null) up.downloadSpeed = downloadSpeed;
    const ignoreFileSize = num("ignoreFileSize");
    if (ignoreFileSize !== null) up.ignoreFileSize = ignoreFileSize;
    const httpSendFile = settingsMap.httpSendFile;
    if (httpSendFile !== undefined) up.httpSendFile = String(httpSendFile) === "1" || httpSendFile === true;
    const fileHistoryMax = num("fileHistoryMax");
    if (fileHistoryMax !== null) sysSettings.fileHistoryMax = fileHistoryMax;
    // 登录/注册相关: allowPhone / loginWith 由 regist 配置决定 (001 config.setting)
    const loginConfig = (options as any).loginConfig;
    if (loginConfig) {
      const allowPhone = settingsMap["regist.allowPhone"] ?? settingsMap.allowPhone;
      if (allowPhone !== undefined) loginConfig.allowPhone = String(allowPhone) === "1" || allowPhone === true ? "1" : "0";
    }
  }

  // options?full=1 also includes the complete language pack (mirrors 001 user/view/options)
  const full = c.req.query("full") === "1";
  if (full) {
    let list = await loadLangPack(c.env.ASSETS, lang);
    if (!list && lang !== "zh-CN") list = await loadLangPack(c.env.ASSETS, "zh-CN");
    if (!list) list = {};
    // 合并插件语言包 (001 Model('Plugin')->init()): webdav 等插件 key 依赖 window.LNG
    await mergePluginLang(c.env.ASSETS, list, lang);
    overlayCopyright(list, settingsMap);
    (options as any)._lang = { list, lang };
  }

  return c.json({ code: true, data: options });
});

// lang - returns the full i18n language pack (mirrors 001 I18n::getAll)
// The SPA loads this via user/view/lang and merges it into window.LNG
userApi.get("/view/lang", async (c) => {
  const lang = detectLang(c);

  // 仅当用户显式设置了 kodUserLanguage cookie 时才持久化语言到 DB,
  // 避免把 Accept-Language 推断的语言固化, 覆盖用户真实设置。
  const cookieHeader = c.req.header("cookie") || "";
  const cookieLangRaw = (cookieHeader.match(/(?:^|;\s*)kodUserLanguage=([^;]+)/) || [])[1] || "";
  const cookieLang = cookieLangRaw ? normalizeLang(cookieLangRaw) : "";
  if (cookieLang) {
    const sessionId = getSessionId(c);
    if (sessionId) {
      const session = await getSession(c.env.DB, sessionId);
      if (session && session.user_id) {
        const row = await getUserById(c.env.DB, session.user_id as number);
        if (row) {
          try {
            const cfg = JSON.parse(String(row.config_json || "{}"));
            if (typeof cfg === "object" && cfg !== null && cfg.language !== cookieLang) {
              cfg.language = cookieLang;
              await c.env.DB.prepare("UPDATE users SET config_json = ? WHERE id = ?")
                .bind(JSON.stringify(cfg), session.user_id)
                .run()
                .catch(() => {});
            }
          } catch {
            // ignore malformed config
          }
        }
      }
    }
  }

  let list = await loadLangPack(c.env.ASSETS, lang);

  // Fall back to zh-CN if the requested language pack is missing
  if (!list && lang !== "zh-CN") {
    list = await loadLangPack(c.env.ASSETS, "zh-CN");
  }
  if (!list) list = {};

  // 合并插件语言包 (001 Model('Plugin')->init()): webdav 等插件 key 依赖 window.LNG
  await mergePluginLang(c.env.ASSETS, list, lang);

  // Overlay saved enterprise/copyright info so window.LNG reflects admin edits.
  const settingsMap = await loadSettingsMap(c.env.DB);
  overlayCopyright(list, settingsMap);

  return c.json({
    code: true,
    data: {
      list,
      lang,
    },
  });
});

// plugins - returns plugin list (seajs uses eval, must return JS)
// Mirrors 001 user.view.class.php plugins(): 'var kodReady=[];' + each plugin's echoJs
userApi.get("/view/plugins", async (c) => {
  const lang = detectLang(c);
  // 判断当前用户是否管理员 (adminer 等 root-only 插件仅管理员加载),
  // 并携带当前用户信息供 webdav 等插件按 pluginAuth 判断权限。
  let isRoot = false;
  let currentUser: { id: number; role: string } | null = null;
  const sessionId = getSessionId(c);
  if (sessionId) {
    const session = await getSession(c.env.DB, sessionId);
    if (session) {
      currentUser = { id: session.user_id as number, role: session.role as string };
      if (session.role === "admin" || session.role === "root") isRoot = true;
    }
  }
  const body = await renderPluginsJs(c.env.ASSETS, {
    appHost: getAppHost(c),
    staticPath: getStaticHost(c),
    lang,
  }, c.env.DB, isRoot, currentUser);
  return c.body(body, 200, { "Content-Type": "application/javascript" });
});

// manifest - PWA manifest
userApi.get("/view/manifest", async (c) => {
  const origin = getAppHost(c).replace(/\/$/, "");
  return c.json({
    name: "MbesBox",
    short_name: "MbesBox",
    description: "——Minelibs资源管理器",
    start_url: origin + "/",
    display: "standalone",
    background_color: "#ffffff",
    theme_color: "#1b6de1",
    icons: [
      { src: getStaticHost(c) + "images/icon/icon_192.png", sizes: "192x192", type: "image/png" },
      { src: getStaticHost(c) + "images/icon/icon_512.png", sizes: "512x512", type: "image/png" },
    ],
  });
});

// manifestJS - service worker
userApi.get("/view/manifestJS", async (c) => {
  return c.body("self.addEventListener('install', function(){}); self.addEventListener('fetch', function(){});", 200, {
    "Content-Type": "application/javascript",
  });
});

// ============ taskAction (user/setting + user/view) ============
// 复刻 001 user/setting/taskAction -> admin.task.taskActionRun 语义:
//  1) 任务已完成的结果缓存 (result_<longTaskID>, 由 unzipList 等写入) -> task_finished
//  2) task 表任务记录 (数字 id)
//  3) 无任务 -> taskEmpty (前端 notifyView 据此重轮询, 等待结果缓存写入)
async function taskActionHandler(c: any): Promise<Response> {
  const params: Record<string, string> = {};
  const body = await c.req.parseBody().catch(() => ({}));
  for (const [k, v] of Object.entries(body)) params[k] = typeof v === "string" ? v : "";
  for (const [k, v] of Object.entries(c.req.query())) params[k] = typeof v === "string" ? v : "";

  const action = params.action || "";
  const id = params.id || "";
  if (!["get", "kill", "stop", "restart"].includes(action)) return c.json({ code: false, data: "common.notExists" });

  if (action === "get") {
    const cached = await taskResultGet(c.env.DB, id);
    if (cached !== undefined) {
      let data: any = cached;
      try {
        data = JSON.parse(cached);
      } catch {
        // keep raw string
      }
      return c.json({ code: true, data, info: "task_finished" });
    }
  }

  let row: any = null;
  if (/^\d+$/.test(id)) {
    row = await c.env.DB.prepare("SELECT * FROM task WHERE id = ?").bind(parseInt(id, 10)).first().catch(() => null);
  }
  if (!row) return c.json({ code: false, data: "common.notExists", info: "taskEmpty" });

  const now = Math.floor(Date.now() / 1000);
  let result: any = row;
  if (action !== "get") {
    const status = action === "stop" ? "stop" : action === "restart" ? "waiting" : "kill";
    await c.env.DB.prepare("UPDATE task SET status = ?, timeUpdate = ? WHERE id = ?").bind(status, now, row.id).run().catch(() => null);
    result = true;
  }
  return c.json({ code: true, data: result, info: row.status === "finished" ? "task_finished" : undefined });
}

// 用户端任务轮询 (登录用户)
userApi.all("/setting/taskAction", authRequired, async (c) => taskActionHandler(c));
// 分享页任务轮询 (guest 可访问; 001 user/view/taskAction 无登录要求)
userApi.all("/view/taskAction", async (c) => taskActionHandler(c));

// ============ taskList / taskKillAll (user/setting) ============
// 复刻 001 user/setting/taskList|taskKillAll -> admin.task.taskList|taskKillAll 传当前用户ID
userApi.all("/setting/taskList", authRequired, async (c) => {
  const user = c.get("currentUser");
  const { list, taskInfo } = await taskListData(c, user.id);
  return c.json({ code: true, data: list, info: taskInfo });
});

userApi.all("/setting/taskKillAll", authRequired, async (c) => {
  const user = c.get("currentUser");
  const now = Math.floor(Date.now() / 1000);
  await c.env.DB.prepare("UPDATE task SET status = 'kill', timeUpdate = ? WHERE userID = ?")
    .bind(now, user.id).run().catch(() => null);
  const { list, taskInfo } = await taskListData(c, user.id);
  return c.json({ code: true, data: list, info: taskInfo });
});

// ============ account (setting/regist/bind/view) ============
userApi.route("/", accountApi);
// ============ 其他 user 域子路由 (统一在此聚合) ============
userApi.route("/", ssoApi);
userApi.route("/", msgApi);
userApi.route("/", viewImageApi);
userApi.route("/", authRoleApi);
userApi.route("/", authPluginApi);

export { userApi };
