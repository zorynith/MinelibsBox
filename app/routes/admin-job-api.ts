/**
 * Admin 职位管理路由 (admin/job/*)，从 admin-api.ts 拆出。
 */
import { Hono } from "hono";
import { authRequired } from "../lib/auth";
import { allParams } from "../lib/http";
import { ok, fail } from "../lib/admin-http";

type Vars = { currentUser: import("../lib/auth").AuthUser };
const adminJobApi = new Hono<{ Bindings: Env; Variables: Vars }>();
adminJobApi.use("*", authRequired);

// ============ admin/job ============

/**
 * 职位列表 - admin/job/get
 * 001: adminJob get -> listData()
 */
adminJobApi.all("/job/get", async (c) => {
  const result = await c.env.DB.prepare("SELECT * FROM jobs ORDER BY sort ASC, id ASC").all();
  return c.json(ok(result.results));
});

/**
 * 添加职位 - admin/job/add
 * 参数: name(必填), display(默认1)
 */
adminJobApi.all("/job/add", async (c) => {
  const q = await allParams(c);
  const name = (q.name || "").trim();
  if (!name) return c.json(fail("explorer.error"));
  const display = q.display === "0" ? 0 : 1;
  const maxRow = await c.env.DB.prepare("SELECT COALESCE(MAX(sort), 0) + 1 AS nextSort FROM jobs").first<{ nextSort: number }>();
  const result = await c.env.DB.prepare("INSERT INTO jobs (name, display, sort) VALUES (?, ?, ?)")
    .bind(name, display, maxRow?.nextSort ?? 0).run();
  const meta = result.meta as any;
  const id = meta?.last_row_id ?? 0;
  return c.json(ok("explorer.success", id));
});

/**
 * 编辑职位 - admin/job/edit
 * 参数: id(必填), name/display(可选)
 */
adminJobApi.all("/job/edit", async (c) => {
  const q = await allParams(c);
  const id = parseInt(q.id || "0", 10);
  if (!id) return c.json(fail("explorer.error"));
  const updates: string[] = [];
  const args: any[] = [];
  if (q.name !== undefined && q.name !== "") {
    updates.push("name = ?");
    args.push((q.name || "").trim());
  }
  if (q.display !== undefined && q.display !== "") {
    updates.push("display = ?");
    args.push(q.display === "0" ? 0 : 1);
  }
  if (updates.length) {
    await c.env.DB.prepare(`UPDATE jobs SET ${updates.join(", ")} WHERE id = ?`).bind(...args, id).run();
  }
  return c.json(ok("explorer.success", id));
});

/**
 * 删除职位 - admin/job/remove
 * 参数: id
 */
adminJobApi.all("/job/remove", async (c) => {
  const q = await allParams(c);
  const id = parseInt(q.id || "0", 10);
  if (!id) return c.json(fail("explorer.error"));
  await c.env.DB.prepare("DELETE FROM jobs WHERE id = ?").bind(id).run();
  return c.json(ok("explorer.success"));
});

/**
 * 职位排序 - admin/job/sort
 * 参数: ids(逗号分隔)
 */
adminJobApi.all("/job/sort", async (c) => {
  const q = await allParams(c);
  const ids = (q.ids || "").split(",").filter((x) => /^\d+$/.test(x)).map(Number);
  for (let i = 0; i < ids.length; i++) {
    await c.env.DB.prepare("UPDATE jobs SET sort = ? WHERE id = ?").bind(i, ids[i]).run();
  }
  return c.json(ok("explorer.success"));
});


export { adminJobApi };
