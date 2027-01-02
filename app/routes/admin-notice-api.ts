/**
 * Admin 公告管理路由 (admin/notice/*)，从 admin-api.ts 拆出。
 */
import { Hono } from "hono";
import { authRequired, isAdmin } from "../lib/auth";
import { allParams } from "../lib/http";
import { ok, fail } from "../lib/admin-http";
import { htmlClean } from "../lib/html-filter";
import { toUnixCN } from "../lib/time";
import { handleUserNotice } from "../lib/user-notice";

type Vars = { currentUser: import("../lib/auth").AuthUser };
const adminNoticeApi = new Hono<{ Bindings: Env; Variables: Vars }>();
adminNoticeApi.use("*", authRequired);
adminNoticeApi.use("*", async (c, next) => {
  if (!isAdmin(c.get("currentUser"))) return c.json(fail("explorer.noPermissionAction"));
  await next();
});

// ============ admin/notice 公告管理 ============
// 复刻 001 adminNotice 控制器; 用户端展示见 user/setting/notice。

function noticeAuthCheck(user: import("../lib/auth").AuthUser, auth: string): boolean {
  if (isAdmin(user)) return true;
  if (!auth) return true;
  let obj: Record<string, any> = {};
  try {
    const parsed = JSON.parse(auth);
    if (parsed && typeof parsed === "object") obj = parsed;
  } catch {
    return true; // 非法 JSON 按全用户可见处理
  }
  if (obj.all === "1" || obj.all === 1) return true;
  if (obj.user === "all") return true;
  if (obj.user === "admin") return isAdmin(user);
  const users = String(obj.user || "").split(",").filter(Boolean);
  if (users.map(Number).includes(user.id)) return true;
  // role / group 匹配 (worker roles 表 id 对齐 001 roleID)
  const roles = String(obj.role || "").split(",").filter(Boolean).map(Number);
  const groups = String(obj.group || "").split(",").filter(Boolean).map(Number);
  const roleID = user.role === "admin" ? 1 : 3;
  if (roles.includes(roleID)) return true;
  return false;
}

function noticeRow(r: Record<string, unknown>): Record<string, unknown> {
  return {
    id: Number(r.id),
    name: r.name,
    content: r.content,
    auth: r.auth,
    mode: r.mode,
    time: Number(r.time || 0),
    type: Number(r.type ?? 1),
    level: Number(r.level ?? 0),
    enable: Number(r.enable ?? 0),
    sort: Number(r.sort || 0),
    createTime: Number(r.createTime || 0),
    modifyTime: Number(r.modifyTime || 0),
  };
}

// 公告列表 (管理员管理页)
adminNoticeApi.all("/notice/get", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const rows = await c.env.DB.prepare("SELECT * FROM notice ORDER BY sort ASC, id ASC").all<Record<string, unknown>>().catch(() => ({ results: [] }));
  return c.json(ok((rows.results || []).map(noticeRow)));
});

// 添加公告
adminNoticeApi.all("/notice/add", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const p = await allParams(c);
  if (!p.name || !p.content) return c.json(fail("explorer.dataNotFull"));
  // 001 filter/html: admin.notice.add 的 content 走 Html::clean
  const content = await htmlClean(p.content);
  const ts = Math.floor(Date.now() / 1000);
  const res: any = await c.env.DB.prepare(
    `INSERT INTO notice (name, content, auth, mode, time, type, level, enable, sort, createTime, modifyTime)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
  )
    .bind(
      p.name,
      content,
      p.auth || "",
      p.mode || "0",
      toUnixCN(p.time),
      parseInt(p.type, 10) || 1,
      parseInt(p.level, 10) || 0,
      p.enable === "1" || p.enable === "true" ? 1 : 0,
      ts,
      ts
    )
    .run();
  const id = Number(res.meta?.last_row_id ?? 0);
  const row: any = await c.env.DB.prepare("SELECT * FROM notice WHERE id = ?").bind(id).first().catch(() => null);
  return c.json(ok("explorer.success", row ? noticeRow(row) : { id }));
});

// 编辑公告
adminNoticeApi.all("/notice/edit", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const p = await allParams(c);
  const id = parseInt(p.id, 10) || 0;
  if (!id) return c.json(fail("explorer.dataNotFull"));
  if (!p.name || !p.content) return c.json(fail("explorer.dataNotFull"));
  // 001 filter/html: admin.notice.edit 的 content 走 Html::clean
  const content = await htmlClean(p.content);
  await c.env.DB.prepare(
    `UPDATE notice SET name = ?, content = ?, auth = ?, mode = ?, time = ?, type = ?, level = ?, enable = ?, modifyTime = ? WHERE id = ?`
  )
    .bind(
      p.name,
      content,
      p.auth || "",
      p.mode || "0",
      toUnixCN(p.time),
      parseInt(p.type, 10) || 1,
      parseInt(p.level, 10) || 0,
      p.enable === "1" || p.enable === "true" ? 1 : 0,
      Math.floor(Date.now() / 1000),
      id
    )
    .run();
  return c.json(ok("explorer.success"));
});

// 删除公告
adminNoticeApi.all("/notice/remove", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const p = await allParams(c);
  const id = parseInt(p.id, 10) || 0;
  if (!id) return c.json(fail("explorer.dataNotFull"));
  await c.env.DB.prepare("DELETE FROM notice WHERE id = ?").bind(id).run();
  await c.env.DB.prepare("DELETE FROM user_notice WHERE noticeID = ?").bind(id).run();
  return c.json(ok("explorer.success"));
});

// 用户通知详情 (001 adminNotice::noticeInfo: user_notice 详情 + 补公告 content)
adminNoticeApi.all("/notice/noticeInfo", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const q = await allParams(c);
  const id = parseInt(q.id, 10) || 0;
  if (!id) return c.json(fail("explorer.share.errorParam"));
  const notice: any = await c.env.DB.prepare("SELECT * FROM user_notice WHERE id = ?").bind(id).first().catch(() => null);
  if (!notice) return c.json(ok(null));
  const src: any = await c.env.DB.prepare("SELECT content FROM notice WHERE id = ?").bind(notice.noticeID).first().catch(() => null);
  if (!src) return c.json(ok(null));
  notice.content = src.content;
  return c.json(ok(notice));
});

// 排序
adminNoticeApi.all("/notice/sort", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const p = await allParams(c);
  const ids = (p.ids || "").split(",").map(Number).filter((n) => Number.isFinite(n) && n > 0);
  for (let i = 0; i < ids.length; i++) {
    await c.env.DB.prepare("UPDATE notice SET sort = ? WHERE id = ?").bind(i, ids[i]).run();
  }
  return c.json(ok("explorer.success"));
});

// 启/禁用公告
adminNoticeApi.all("/notice/enable", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const p = await allParams(c);
  const id = parseInt(p.id, 10) || 0;
  if (!id) return c.json(fail("explorer.dataNotFull"));
  const enable = p.enable === "1" || p.enable === "true" ? 1 : 0;
  await c.env.DB.prepare("UPDATE notice SET enable = ? WHERE id = ?").bind(enable, id).run();
  return c.json(ok("explorer.success"));
});

// 用户通知列表/已读/删除 (001 adminNotice::noticeGet/noticeEdit/noticeRemove)
// 与 user/setting/notice 共用 app/lib/user-notice.ts 实现
adminNoticeApi.all("/notice/noticeGet", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const p = await allParams(c);
  return handleUserNotice(c, user, "get", parseInt(p.id, 10) || 0);
});

adminNoticeApi.all("/notice/noticeEdit", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const p = await allParams(c);
  return handleUserNotice(c, user, "edit", parseInt(p.id, 10) || 0);
});

adminNoticeApi.all("/notice/noticeRemove", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const p = await allParams(c);
  return handleUserNotice(c, user, "remove", parseInt(p.id, 10) || 0);
});


export { adminNoticeApi };
