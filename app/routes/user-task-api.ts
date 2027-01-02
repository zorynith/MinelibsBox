/**
 * User 任务轮询与终止路由 (复刻 001 user/setting+view taskAction/taskList)。
 */
import { Hono } from "hono";
import type { Vars } from "../lib/types";
import { dbFirst, dbRun } from "../lib/d1";
import { authRequired } from "../lib/auth";
import { taskResultGet } from "../lib/task-result-cache";
import { taskListData } from "./admin-task-api";

const userTaskApi = new Hono<{ Bindings: Env; Variables: Vars }>();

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
    row = await dbFirst(c.env.DB, "SELECT * FROM task WHERE id = ?", [parseInt(id, 10)]).catch(() => null);
  }
  if (!row) return c.json({ code: false, data: "common.notExists", info: "taskEmpty" });

  const now = Math.floor(Date.now() / 1000);
  let result: any = row;
  if (action !== "get") {
    const status = action === "stop" ? "stop" : action === "restart" ? "waiting" : "kill";
    await dbRun(c.env.DB, "UPDATE task SET status = ?, timeUpdate = ? WHERE id = ?", [status, now, row.id]).catch(() => null);
    result = true;
  }
  return c.json({ code: true, data: result, info: row.status === "finished" ? "task_finished" : undefined });
}

// 用户端任务轮询 (登录用户)
userTaskApi.all("/setting/taskAction", authRequired, async (c) => taskActionHandler(c));
// 分享页任务轮询 (guest 可访问; 001 user/view/taskAction 无登录要求)
userTaskApi.all("/view/taskAction", async (c) => taskActionHandler(c));

// ============ taskList / taskKillAll (user/setting) ============
// 复刻 001 user/setting/taskList|taskKillAll -> admin.task.taskList|taskKillAll 传当前用户ID
userTaskApi.all("/setting/taskList", authRequired, async (c) => {
  const user = c.get("currentUser");
  const { list, taskInfo } = await taskListData(c, user.id);
  return c.json({ code: true, data: list, info: taskInfo });
});

userTaskApi.all("/setting/taskKillAll", authRequired, async (c) => {
  const user = c.get("currentUser");
  const now = Math.floor(Date.now() / 1000);
  await dbRun(c.env.DB, "UPDATE task SET status = 'kill', timeUpdate = ? WHERE userID = ?", [now, user.id]).catch(() => null);
  const { list, taskInfo } = await taskListData(c, user.id);
  return c.json({ code: true, data: list, info: taskInfo });
});

export { userTaskApi };
