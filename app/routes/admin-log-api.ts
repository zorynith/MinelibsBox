/**
 * Admin 操作日志路由 (admin/log/*)，从 admin-api.ts 拆出。
 */
import { Hono } from "hono";
import { authRequired } from "../lib/auth";
import { allParams } from "../lib/http";
import { ok, fail } from "../lib/admin-http";
import { getSetting, addAuditLog } from "../lib/db";
import { isoToUnix } from "../lib/time";

type Vars = { currentUser: import("../lib/auth").AuthUser };
const adminLogApi = new Hono<{ Bindings: Env; Variables: Vars }>();
adminLogApi.use("*", authRequired);

// ============ admin/log ============

/** audit_logs.action → MbesBox 标准操作类型 + 中文标题 */
const LOG_ACTION_MAP: Record<string, { type: string; title: string }> = {
  mkdir: { type: "explorer.index.mkdir", title: "新建文件夹" },
  mkfile: { type: "explorer.index.mkfile", title: "新建文件" },
  rename: { type: "explorer.index.pathRename", title: "重命名" },
  delete: { type: "explorer.index.pathDelete", title: "删除" },
  fileSave: { type: "explorer.editor.fileSave", title: "保存文件" },
  editorSave: { type: "explorer.editor.fileSave", title: "保存文件" },
  upload: { type: "explorer.upload.fileUpload", title: "上传文件" },
  "fav.add": { type: "explorer.fav.add", title: "添加收藏" },
  "fav.del": { type: "explorer.fav.del", title: "取消收藏" },
  login: { type: "user.index.loginSubmit", title: "登录" },
  "user.index.loginSubmit": { type: "user.index.loginSubmit", title: "登录" },
  "user.setUserInfo": { type: "user.setting", title: "修改资料" },
  "user.findPassword": { type: "user.setting", title: "重置密码" },
  "user.setHeadImage": { type: "user.setting", title: "修改头像" },
  "user.uploadHeadImage": { type: "user.setting", title: "上传头像" },
  "user.regist": { type: "user.regist", title: "注册" },
  "user.index.logout": { type: "user.index.logout", title: "退出登录" },
  // 文件预览 (仅 fileViewLog=1 时在 typeList 中展示, 对应 001 admin/log::typeListAll)
  "file.view": { type: "file.view", title: "文件预览" },
  // 历史版本操作
  "explorer.history.remove": { type: "explorer.history.remove", title: "删除历史版本" },
  "explorer.history.rollback": { type: "explorer.history.rollback", title: "回滚历史版本" },
  "explorer.history.clear": { type: "explorer.history.clear", title: "清空历史版本" },
  // 后台管理操作 (全局 Hook 自动记录)
  "admin.group.add": { type: "admin.group.add", title: "新建部门" },
  "admin.group.edit": { type: "admin.group.edit", title: "编辑部门" },
  "admin.group.remove": { type: "admin.group.remove", title: "删除部门" },
  "admin.member.add": { type: "admin.member.add", title: "新建用户" },
  "admin.member.edit": { type: "admin.member.edit", title: "编辑用户" },
  "admin.member.remove": { type: "admin.member.remove", title: "删除用户" },
  "admin.role.add": { type: "admin.role.add", title: "新建角色" },
  "admin.role.edit": { type: "admin.role.edit", title: "编辑角色" },
  "admin.role.remove": { type: "admin.role.remove", title: "删除角色" },
  "admin.auth.add": { type: "admin.auth.add", title: "新建权限" },
  "admin.auth.edit": { type: "admin.auth.edit", title: "编辑权限" },
  "admin.auth.remove": { type: "admin.auth.remove", title: "删除权限" },
  "admin.storage.add": { type: "admin.storage.add", title: "添加存储" },
  "admin.storage.edit": { type: "admin.storage.edit", title: "编辑存储" },
  "admin.storage.remove": { type: "admin.storage.remove", title: "删除存储" },
  "admin.share.remove": { type: "admin.share.remove", title: "删除分享" },
  "admin.share.status": { type: "admin.share.status", title: "修改分享状态" },
  "admin.notice.add": { type: "admin.notice.add", title: "新建公告" },
  "admin.notice.edit": { type: "admin.notice.edit", title: "编辑公告" },
  "admin.notice.remove": { type: "admin.notice.remove", title: "删除公告" },
  "admin.setting.set": { type: "admin.setting.set", title: "修改系统设置" },
  // 其它已埋点动作补齐标题 (避免日志表显示原始 action 字符串)
  download: { type: "explorer.index.fileDownload", title: "下载文件" },
  recycle: { type: "explorer.index.pathDelete", title: "删除" },
  shareFileSave: { type: "explorer.editor.fileSave", title: "保存文件" },
  shareUpload: { type: "explorer.upload.fileUpload", title: "上传文件" },
  shareReport: { type: "explorer.share.report", title: "举报分享" },
  shareMove: { type: "explorer.index.pathCute", title: "移动文件" },
  shareCopy: { type: "explorer.index.pathCopy", title: "复制文件" },
};

/**
 * 操作类型列表 - admin/log/typeList
 * 前端 optgroup 下拉分组：all/file/user/admin
 */
adminLogApi.all("/log/typeList", async (c) => {
  const list: { id: string; text: string; children: { id: string; text: string }[] }[] = [
    { id: "all", text: "全部", children: [] },
    { id: "file", text: "文件操作", children: [] },
    { id: "user", text: "用户操作", children: [] },
    { id: "admin", text: "管理操作", children: [] },
  ];
  // 001 admin/log::typeListAll: file.view 仅在 fileViewLog=1 时展示
  const fileViewLog = await getSetting(c.env.DB, "fileViewLog");
  for (const [action, m] of Object.entries(LOG_ACTION_MAP)) {
    if (m.type === "file.view" && fileViewLog !== "1") continue;
    const group = m.type.startsWith("explorer.") ? "file" : m.type.startsWith("admin.") ? "admin" : "user";
    const target = list.find((x) => x.id === group)!;
    target.children.push({ id: m.type, text: m.title });
  }
  return c.json(ok(list));
});

/**
 * 操作日志列表 - admin/log/get
 * 参数: page, pageNum, type, userID, path, ip, timeFrom, timeTo
 * 返回 {code:true, data:list, info:pageInfo}
 */
async function auditLogQuery(c: any, q: Record<string, string>) {
  const page = Math.max(1, parseInt(q.page || "1", 10) || 1);
  const pageNum = Math.max(1, parseInt(q.pageNum || "20", 10) || 20);
  const offset = (page - 1) * pageNum;

  const where: string[] = [];
  const args: any[] = [];
  if (q.type) {
    // 支持逗号分隔的合并类型 (如 "explorer.index.fileOut,explorer.index.fileDownload")
    const types = q.type.split(",").map((x) => x.trim()).filter(Boolean);
    const actions = Object.entries(LOG_ACTION_MAP).filter(([, m]) => types.includes(m.type)).map(([a]) => a);
    if (actions.length) {
      where.push(`action IN (${actions.map(() => "?").join(",")})`);
      args.push(...actions);
    }
  }
  if (q.userID) {
    where.push("user_id = ?");
    args.push(parseInt(q.userID, 10) || 0);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

  const totalRow: any = await c.env.DB.prepare(`SELECT COUNT(*) AS total FROM audit_logs ${whereSql}`)
    .bind(...args).first();
  const total = totalRow?.total ?? 0;

  const rows = await c.env.DB.prepare(
    `SELECT id, action, user_id, path, ip, user_agent, detail, created_at FROM audit_logs ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`
  ).bind(...args, pageNum, offset).all();

  const userIds = [...new Set((rows.results as any[]).map((r) => r.user_id).filter(Boolean))];
  const userMap: Record<number, { name: string; nickName: string }> = {};
  if (userIds.length) {
    const users = await c.env.DB.prepare(
      `SELECT id, username, nickname FROM users WHERE id IN (${userIds.map(() => "?").join(",")})`
    ).bind(...userIds).all();
    for (const u of users.results as any[]) {
      userMap[u.id] = { name: u.username, nickName: u.nickname || u.username };
    }
  }

  const list = (rows.results as any[]).map((r) => {
    const m = LOG_ACTION_MAP[r.action] || { type: r.action, title: r.action };
    const userInfo = userMap[r.user_id];
    const ua = r.user_agent || "";
    return {
      id: r.id,
      type: m.type,
      title: m.title,
      desc: { path: r.path || "", type: "folder", ua },
      userID: r.user_id || 0,
      ua,
      userInfo: userInfo
        ? { name: userInfo.name, nickName: userInfo.nickName }
        : { name: "系统" },
      createTime: isoToUnix(r.created_at),
      ip: r.ip || "",
      address: r.ip || "",
    };
  });

  return {
    code: true,
    data: list,
    info: { page, pageNum, total, pageTotal: Math.max(1, Math.ceil(total / pageNum)) },
  };
}

/** 操作日志列表 - admin/log/get (001 admin/log::get) */
adminLogApi.all("/log/get", async (c) => c.json(await auditLogQuery(c, await allParams(c))));

/**
 * 个人中心-用户文档日志 (001 admin/log::userLog)
 * 参数: userID, page, pageNum
 * 返回 {list, pageInfo}, 条目为 {type, createTime, title, address, ...desc}
 */
adminLogApi.all("/log/userLog", async (c) => {
  const q = await allParams(c);
  const userID = parseInt(q.userID || "0", 10) || 0;
  const page = Math.max(1, parseInt(q.page || "1", 10) || 1);
  const pageNum = Math.max(1, parseInt(q.pageNum || "20", 10) || 20);
  const offset = (page - 1) * pageNum;

  // 文件操作类型: 001 取 typeListAll 中 file.* + 下载/收藏
  const fileActions = Object.entries(LOG_ACTION_MAP)
    .filter(([, m]) => m.type.startsWith("explorer."))
    .map(([a]) => a);
  const args: any[] = [userID];
  let where = "user_id = ?";
  if (fileActions.length) {
    where += ` AND action IN (${fileActions.map(() => "?").join(",")})`;
    args.push(...fileActions);
  }

  const totalRow = await c.env.DB.prepare(`SELECT COUNT(*) AS total FROM audit_logs WHERE ${where}`)
    .bind(...args).first<{ total: number }>();
  const total = totalRow?.total ?? 0;
  const rows = await c.env.DB.prepare(
    `SELECT action, path, ip, user_agent, detail, created_at FROM audit_logs WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`
  ).bind(...args, pageNum, offset).all();

  const list = (rows.results as any[]).map((r) => {
    const m = LOG_ACTION_MAP[r.action] || { type: r.action, title: r.action };
    let desc: Record<string, any> = {};
    try {
      const parsed = JSON.parse(r.detail || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) desc = parsed;
    } catch {
      desc = {};
    }
    return {
      type: m.type,
      createTime: isoToUnix(r.created_at),
      title: m.title,
      address: r.ip || "",
      ...desc,
    };
  });

  return c.json({
    code: true,
    data: list,
    info: { page, pageNum, total, pageTotal: Math.max(1, Math.ceil(total / pageNum)) },
  });
});

/**
 * 个人中心-用户登录日志 (001 admin/log::userLogLogin)
 * 参数: type, userID (均必填)
 */
adminLogApi.all("/log/userLogLogin", async (c) => {
  const q = await allParams(c);
  const type = (q.type || "").trim();
  const userID = parseInt(q.userID || "0", 10) || 0;
  if (!type || !userID) return c.json(fail("common.invalidParam"));
  return c.json(await auditLogQuery(c, { ...q, userID: String(userID), type }));
});

/**
 * 登录日志写入 (001 admin/log::loginLog)
 * 仅在登录成功(已登录)时写入, 同一次请求内由调用方保证只执行一次。
 */
adminLogApi.all("/log/loginLog", async (c) => {
  const user = c.get("currentUser");
  if (!user) return c.json(ok(true));
  const body = await allParams(c);
  const ip = c.req.header("cf-connecting-ip") || c.req.header("x-forwarded-for") || "";
  const ua = c.req.header("user-agent") || "";
  const platform = body.HTTP_X_PLATFORM || c.req.header("HTTP_X_PLATFORM") || "";
  const isWap = platform ? true : /mobile|android|iphone|ipad|ipod|wap/i.test(ua);
  await addAuditLog(
    c.env.DB,
    "user.index.loginSubmit",
    user.id,
    null,
    ip,
    ua,
    JSON.stringify({ is_wap: isWap, ua, ...(platform ? { HTTP_X_PLATFORM: platform } : {}) }),
  ).catch(() => {});
  return c.json(ok(true));
});


export { adminLogApi };
