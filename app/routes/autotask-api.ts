/**
 * AutoTask API - 计划任务 (复刻 001 admin/autoRun + admin/autoTask)
 *
 * - admin/autoRun/index: 检查所有启用的任务, 到期则执行 (外部 cron / 前端轮询触发)
 * - admin/autoTask/get|add|edit|enable|remove|run|taskSwitch|taskRestart|sort
 *
 * 任务周期 time 为 JSON 字符串, 支持:
 *   {"type":"minute","minute":"5"}                   每 N 分钟
 *   {"type":"day","day":"02:00"}                     每天 HH:MM
 *   {"type":"week","week":"1","day":"02:00"}         每周第 N 天 HH:MM (1=周一..7=周日)
 *   {"type":"month","month":"1","day":"02:00"}       每月第 N 日 HH:MM
 * type=url 执行 HTTP 请求; type=method 执行注册的 worker 内部任务处理器。
 */
import { Hono } from "hono";
import { authRequired, isAdmin, type AuthUser } from "../lib/auth";
import { getSetting, setSetting } from "../lib/db";
import { t } from "../lib/i18n";

type Vars = { currentUser: AuthUser };

const autoTaskApi = new Hono<{ Bindings: Env; Variables: Vars }>();

autoTaskApi.use("*", authRequired);


function ok(data: any, info?: any) {
  const res: any = { code: true, data: typeof data === "string" ? t(data) : data };
  if (info !== undefined) res.info = info;
  return res;
}

function fail(data: any) {
  return { code: false, data: typeof data === "string" ? t(data) : data };
}

async function parseBody(c: any): Promise<Record<string, string>> {
  const body: Record<string, string> = {};
  // 前端 kodApi.requestSend 可能以 JSON 提交 (如插件传 {id, enable:1}), 需与 form 一并兼容,
  // 否则参数读不到会退化成 id=0 -> 「无效的参数」。
  const ct = (c.req.header("content-type") || "").toLowerCase();
  if (ct.includes("application/json")) {
    const json = await c.req.json().catch(() => null);
    if (json && typeof json === "object") {
      for (const [k, v] of Object.entries(json as Record<string, unknown>)) {
        if (v === null || v === undefined) continue;
        body[k] = typeof v === "string" ? v : String(v);
      }
    }
    return body;
  }
  const rawBody = await c.req.parseBody().catch(() => ({}));
  for (const [k, v] of Object.entries(rawBody)) body[k] = typeof v === "string" ? v : "";
  return body;
}

async function allParams(c: any): Promise<Record<string, string>> {
  return { ...c.req.query(), ...(await parseBody(c)) };
}

/** 校验当前用户为系统管理员。 */
function adminGuard(c: any): boolean {
  return isAdmin(c.get("currentUser") as AuthUser);
}

// ============ 计划任务执行器 (核心逻辑在 lib/autotask.ts) ============
import {
  METHOD_HANDLERS, registerMethodTask, taskDue, taskNextTime, parseTaskTime, checkTaskEvent, runTask, runDueTasks as runDueTasksCore,
  type TaskRow,
} from "../lib/autotask";

// 通知中心计划任务 (plugin/msgWarning/taskInfo 建的任务, event 固定为 msgWarningPlugin.autoTask)。
// 001 由 msgWarningSysTask::autoTask 分发通知; worker 侧执行真实巡检
// (管理员未绑定邮箱、当日下载超限), 其余宿主指标类事件无数据源。
registerMethodTask("msgWarningPlugin.autoTask", async (c) => {
  const { runMsgWarningTasks } = await import("../lib/msg-warning");
  const summary = await runMsgWarningTasks(c);
  return summary.events >= 0;
});

// 数据备份计划任务 (001 adminBackup::autoTask / fileTask)
registerMethodTask("admin.backup.autoTask", async (c) => {
  const { runDbBackup } = await import("../lib/backup");
  const r = await runDbBackup(c.env);
  return r.ok;
});
registerMethodTask("admin.backup.fileTask", async (c) => {
  const { runFileBackup } = await import("../lib/backup");
  const r = await runFileBackup(c.env);
  return r.ok;
});

// 系统回收站自动清空计划任务 (001 adminStorage::systemRecycleClear)
registerMethodTask("admin.storage.systemRecycleClear", async (c) => {
  const { runSystemRecycleClear } = await import("../lib/backup");
  await runSystemRecycleClear(c.env);
  return true;
});

async function getTask(db: D1Database, id: number): Promise<TaskRow | null> {
  return (await db.prepare("SELECT * FROM system_task WHERE id = ?").bind(id).first()) as unknown as TaskRow | null;
}

/** add/edit 时校验任务值: url 类型校验地址, method 类型校验处理器存在。 */
function checkEvent(c: any, type: string, event: string): string | null {
  if (type === "url") {
    try {
      const u = new URL(event);
      if (u.protocol !== "http:" && u.protocol !== "https:") return "url error!";
      return null;
    } catch {
      return "url error!";
    }
  }
  if (!METHOD_HANDLERS[event]) return `[${event}] method not exists!`;
  return null;
}

// ============ admin/autoRun ============

/**
 * 自动执行入口 (001 adminAutoRun::index 绑定日志 hook 并让任务循环执行)。
 * 检查所有启用任务, 到期即执行; 返回本次执行摘要。
 */
autoTaskApi.all("/autoRun/index", async (c) => {
  const user = c.get("currentUser") as AuthUser;
  const now = Math.floor(Date.now() / 1000);
  const summary = await runDueTasksCore(c, now);
  const result = {
    user: user?.username || "",
    runCount: summary.length,
    list: summary,
  };
  return c.json(ok(result));
});

// ============ admin/autoTask ============

/** 计划任务列表 - admin/autoTask/get */
autoTaskApi.all("/autoTask/get", async (c) => {
  if (!adminGuard(c)) return c.json(fail("common.invalidRequest"));
  const rows = (await c.env.DB.prepare("SELECT * FROM system_task ORDER BY sort ASC, id ASC").all()) as unknown as {
    results: TaskRow[];
  };
  const list = rows.results.map((r) => ({
    ...r,
    nextTime: taskNextTime(r),
  }));
  return c.json(ok(list));
});

/** 添加计划任务 - admin/autoTask/add */
autoTaskApi.all("/autoTask/add", async (c) => {
  if (!adminGuard(c)) return c.json(fail("common.invalidRequest"));
  const q = await allParams(c);
  const name = (q.name || "").trim();
  const type = (q.type || "").trim();
  const event = (q.event || "").trim();
  const time = (q.time || "").trim();
  if (!name || !type || !event || !time) return c.json(fail("common.invalidParam"));
  if (!parseTaskTime(time)) return c.json(fail("common.invalidParam"));
  const err = checkTaskEvent(type, event);
  if (err) return c.json(fail(err));

  const dup = await c.env.DB.prepare("SELECT id FROM system_task WHERE name = ?").bind(name).first();
  if (dup) return c.json(fail("explorer.repeatError"));

  const maxRow = await c.env.DB.prepare("SELECT COALESCE(MAX(sort), 0) + 1 AS nextSort FROM system_task").first<{ nextSort: number }>();
  const result = await c.env.DB.prepare(
    "INSERT INTO system_task (name, type, event, time, desc, enable, system, sort) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ).bind(name, type, event, time, q.desc || "", q.enable === "1" ? 1 : 0, q.system === "1" ? 1 : 0, maxRow?.nextSort ?? 0).run();
  const meta = result.meta as any;
  return c.json(ok("explorer.success", meta?.last_row_id ?? 0));
});

/** 更新计划任务 - admin/autoTask/edit */
autoTaskApi.all("/autoTask/edit", async (c) => {
  if (!adminGuard(c)) return c.json(fail("common.invalidRequest"));
  const q = await allParams(c);
  const id = parseInt(q.id || "0", 10);
  if (!id) return c.json(fail("common.invalidParam"));
  const name = (q.name || "").trim();
  const type = (q.type || "").trim();
  const event = (q.event || "").trim();
  const time = (q.time || "").trim();
  if (!name || !type || !event || !time) return c.json(fail("common.invalidParam"));
  if (!parseTaskTime(time)) return c.json(fail("common.invalidParam"));
  const err = checkTaskEvent(type, event);
  if (err) return c.json(fail(err));

  const result = await c.env.DB.prepare(
    "UPDATE system_task SET name = ?, type = ?, event = ?, time = ?, desc = ?, enable = ? WHERE id = ?"
  ).bind(name, type, event, time, q.desc || "", q.enable === "1" ? 1 : 0, id).run();
  return c.json(ok(result.meta?.changes ? "explorer.success" : "explorer.error"));
});

/** 启动/关闭任务 - admin/autoTask/enable */
autoTaskApi.all("/autoTask/enable", async (c) => {
  if (!adminGuard(c)) return c.json(fail("common.invalidRequest"));
  const q = await allParams(c);
  const id = parseInt(q.id || "0", 10);
  if (!id) return c.json(fail("common.invalidParam"));
  const enable = q.enable === "1" || q.enable === "true" ? 1 : 0;
  const result = await c.env.DB.prepare("UPDATE system_task SET enable = ? WHERE id = ?").bind(enable, id).run();
  return c.json(ok(result.meta?.changes ? "explorer.success" : "explorer.error"));
});

/** 删除计划任务 - admin/autoTask/remove */
autoTaskApi.all("/autoTask/remove", async (c) => {
  if (!adminGuard(c)) return c.json(fail("common.invalidRequest"));
  const q = await allParams(c);
  const id = parseInt(q.id || "0", 10);
  if (!id) return c.json(fail("common.invalidParam"));
  const result = await c.env.DB.prepare("DELETE FROM system_task WHERE id = ?").bind(id).run();
  return c.json(ok(result.meta?.changes ? "explorer.success" : "explorer.error"));
});

/** 手动立即执行某个任务 - admin/autoTask/run */
autoTaskApi.all("/autoTask/run", async (c) => {
  if (!adminGuard(c)) return c.json(fail("common.invalidRequest"));
  const q = await allParams(c);
  const id = parseInt(q.id || "0", 10);
  const task = id ? await getTask(c.env.DB, id) : null;
  if (!task) return c.json(fail("explorer.error"));
  const res = await runTask(c, task);
  return c.json(res.code ? ok("explorer.success") : fail(res.data));
});

/** 开启/关闭计划任务总开关 - admin/autoTask/taskSwitch */
autoTaskApi.all("/autoTask/taskSwitch", async (c) => {
  if (!adminGuard(c)) return c.json(fail("common.invalidRequest"));
  const q = await allParams(c);
  const status = q.status === "1" || q.status === "true" ? "1" : "0";
  const delay = parseInt(q.delay || "10", 10) || 10;
  await setSetting(c.env.DB, "autoTaskStatus", status);
  await setSetting(c.env.DB, "autoTaskDelay", String(delay));
  return c.json(ok({ status, delay }));
});

/** 重启计划任务 - admin/autoTask/taskRestart (worker 无常驻进程, 等价确认开关状态) */
autoTaskApi.all("/autoTask/taskRestart", async (c) => {
  if (!adminGuard(c)) return c.json(fail("common.invalidRequest"));
  const status = (await getSetting(c.env.DB, "autoTaskStatus")) ?? "1";
  const delay = (await getSetting(c.env.DB, "autoTaskDelay")) ?? "10";
  return c.json(ok({ status, delay }));
});

/** 拖拽排序 - admin/autoTask/sort (ids 逗号分隔) */
autoTaskApi.all("/autoTask/sort", async (c) => {
  if (!adminGuard(c)) return c.json(fail("common.invalidRequest"));
  const q = await allParams(c);
  const ids = (q.ids || "").split(",").filter((x) => /^\d+$/.test(x)).map(Number);
  for (let i = 0; i < ids.length; i++) {
    await c.env.DB.prepare("UPDATE system_task SET sort = ? WHERE id = ?").bind(i, ids[i]).run();
  }
  return c.json(ok("explorer.success"));
});

export { autoTaskApi };
