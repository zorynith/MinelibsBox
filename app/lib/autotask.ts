/**
 * 计划任务核心逻辑 (001 AutoTask / SystemTask)
 * - 任务注册: registerMethodTask (type=method 任务处理器)
 * - 到期判定: taskDue / taskNextTime
 * - 执行: runDueTasks / maybeAutoRun (请求触发的节流自运行) / Cron Trigger scheduled
 */
import { getSetting, setSetting } from "./db";

export interface TaskRow {
  id: number;
  name: string;
  type: string;
  event: string;
  time: string;
  desc: string;
  enable: number;
  system: number;
  sort: number;
  last_time: number;
}

export interface TaskTime {
  type?: string;
  month?: string;
  week?: string;
  day?: string;
  minute?: string;
}

/** type=method 任务处理器注册表 */
export const METHOD_HANDLERS: Record<string, (c: any) => Promise<boolean>> = {};

export function registerMethodTask(event: string, handler: (c: any) => Promise<boolean>) {
  METHOD_HANDLERS[event] = handler;
}

export function parseTaskTime(raw: string): TaskTime | null {
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw) as TaskTime;
    return typeof obj === "object" && obj !== null ? obj : null;
  } catch {
    return null;
  }
}

/** 解析 "HH:MM" 时刻。 */
function parseHHMM(s: string | undefined): { h: number; m: number } | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec((s || "").trim());
  if (!m) return null;
  return { h: parseInt(m[1], 10), m: parseInt(m[2], 10) };
}

/** 本地日期键 YYYY-MM-DD。 */
function dateKey(tsSec: number): string {
  const d = new Date(tsSec * 1000);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

function minutesOfDay(d: Date): number {
  return d.getHours() * 60 + d.getMinutes();
}

/** 判断任务是否到期 (nowSec 秒时间戳)。 */
export function taskDue(task: Pick<TaskRow, "time" | "last_time">, nowSec: number): boolean {
  const time = parseTaskTime(task.time);
  if (!time) return false;
  const type = time.type || "minute";
  const last = Number(task.last_time) || 0;

  if (type === "minute") {
    const interval = Math.max(1, parseInt(time.minute || "1", 10) || 1) * 60;
    return nowSec - last >= interval;
  }

  const hm = parseHHMM(time.day);
  if (!hm) return false;
  // 定点类型: 当日该时刻已过且今天尚未执行过
  if (dateKey(last) === dateKey(nowSec)) return false;
  const now = new Date(nowSec * 1000);
  if (minutesOfDay(now) < hm.h * 60 + hm.m) return false;

  if (type === "day") return true;
  if (type === "week") {
    let wd = now.getDay();
    if (wd === 0) wd = 7;
    return wd === parseInt(time.week || "0", 10);
  }
  if (type === "month") {
    return now.getDate() === parseInt(time.month || "0", 10);
  }
  return false;
}

/** 计算任务下次执行时间的可读描述。 */
export function taskNextTime(task: Pick<TaskRow, "time">): string {
  const time = parseTaskTime(task.time);
  if (!time) return "";
  const type = time.type || "minute";
  if (type === "minute") return `every ${parseInt(time.minute || "1", 10) || 1} min`;
  const hm = parseHHMM(time.day);
  if (!hm) return "";
  const hh = String(hm.h).padStart(2, "0");
  const mm = String(hm.m).padStart(2, "0");
  if (type === "day") return `every day ${hh}:${mm}`;
  if (type === "week") return `every week day ${time.week || "-"} ${hh}:${mm}`;
  if (type === "month") return `every month day ${time.month || "-"} ${hh}:${mm}`;
  return "";
}

/** 校验任务值: url 类型校验地址, method 类型校验处理器存在。 */
export function checkTaskEvent(type: string, event: string): string | null {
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

/** 执行单个任务, 返回 {code, data}。执行成功后更新 last_time。 */
export async function runTask(c: any, task: TaskRow): Promise<{ code: boolean; data: string }> {
  let res: { code: boolean; data: string };
  if (task.type === "url") {
    try {
      const r = await fetch(task.event, { method: "GET", signal: AbortSignal.timeout(30000) });
      res = { code: r.ok, data: r.ok ? "ok" : `HTTP ${r.status}` };
    } catch {
      res = { code: false, data: "network error" };
    }
  } else {
    const handler = METHOD_HANDLERS[task.event];
    if (!handler) {
      res = { code: false, data: `[${task.event}] method not exists!` };
    } else {
      try {
        res = { code: await handler(c), data: "ok" };
      } catch {
        res = { code: false, data: "error" };
      }
    }
  }
  if (res.code) {
    await c.env.DB.prepare("UPDATE system_task SET last_time = ? WHERE id = ?")
      .bind(Math.floor(Date.now() / 1000), task.id).run();
  }
  return res;
}

export interface TaskRunSummary {
  id: number;
  name: string;
  event: string;
  type: string;
  run: boolean;
  code: boolean;
  data: string;
}

/** 检查并执行所有到期任务。 */
export async function runDueTasks(c: any, now = Math.floor(Date.now() / 1000)): Promise<TaskRunSummary[]> {
  const rows = (await c.env.DB.prepare("SELECT * FROM system_task WHERE enable = 1 ORDER BY sort ASC, id ASC").all()) as unknown as {
    results: TaskRow[];
  };
  const summary: TaskRunSummary[] = [];
  for (const task of rows.results) {
    if (!taskDue(task, now)) continue;
    const res = await runTask(c, task);
    summary.push({ id: task.id, name: task.name, event: task.event, type: task.type, run: true, code: res.code, data: res.data });
  }
  return summary;
}

/**
 * 请求触发的计划任务自运行 (无外部 cron 时兜底):
 * - autoTaskStatus === '0' 关闭;
 * - 30 秒节流, 通过 settings.autoTaskLastRun 记录上次检查时间;
 * - 异步执行 (调用方用 ctx.waitUntil)。
 */
export async function maybeAutoRun(env: Env): Promise<void> {
  try {
    const status = (await getSetting(env.DB, "autoTaskStatus")) ?? "1";
    if (status === "0") return;
    const now = Math.floor(Date.now() / 1000);
    const last = parseInt((await getSetting(env.DB, "autoTaskLastRun")) || "0", 10) || 0;
    if (now - last < 30) return;
    await setSetting(env.DB, "autoTaskLastRun", String(now));
    await runDueTasks({ env }, now);
  } catch {
    /* 自动任务失败不影响请求 */
  }
}
