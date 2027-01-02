/**
 * Admin 领域聚合入口。
 * 所有 /admin/* 子路由统一在此挂载，api.ts 仅挂载一次 /admin。
 * 各子路由自带 authRequired 中间件；本文件负责聚合与后台操作审计。
 * Mirrors 001 adminGroup/adminMember/adminRole/adminJob/adminAuth controllers.
 */
import { Hono } from "hono";
import { addAuditLog } from "../lib/db";
import type { Vars } from "../lib/types";
import { adminJobApi } from "./admin-job-api";
import { adminNoticeApi } from "./admin-notice-api";
import { adminLogApi } from "./admin-log-api";
import { adminGroupApi } from "./admin-group-api";
import { adminMemberApi } from "./admin-member-api";
import { adminRoleAuthApi } from "./admin-role-auth-api";
import { adminStorageApi } from "./admin-storage-api";
import { adminSystemApi } from "./admin-system-api";
import { adminShareApi } from "./admin-share-api";
import { adminTaskApi } from "./admin-task-api";
import { adminServerApi } from "./admin-server-api";
import { repairApi } from "./repair-api";
import { autoTaskApi } from "./auto-task-api";

const adminApi = new Hono<{ Bindings: Env; Variables: Vars }>();

const ADMIN_AUDITED_ROUTES = new Set([
  "group/add", "group/edit", "group/remove", "group/status", "group/sort",
  "member/add", "member/edit", "member/remove", "member/status", "member/addGroup", "member/removeGroup", "member/switchGroup",
  "role/add", "role/edit", "role/remove",
  "auth/add", "auth/edit", "auth/remove",
  "storage/add", "storage/edit", "storage/remove",
  "share/remove", "share/status",
  "notice/add", "notice/edit", "notice/remove",
  "setting/set",
]);

adminApi.use("*", async (c, next) => {
  await next();
  const p = c.req.path || "";
  const idx = p.indexOf("/admin/");
  if (idx < 0) return;
  const route = p.slice(idx + "/admin/".length).replace(/\/+$/, "");
  if (!ADMIN_AUDITED_ROUTES.has(route)) return;
  const res = c.res;
  if (!res || !(res.headers.get("content-type") || "").includes("json")) return;
  try {
    const body = (await res.clone().json()) as any;
    if (body && body.code === true) {
      const user = c.get("currentUser");
      const ip = c.req.header("cf-connecting-ip") || c.req.header("x-forwarded-for") || "";
      const ua = c.req.header("user-agent") || "";
      await addAuditLog(c.env.DB, "admin." + route.replace(/\//g, "."), user?.id ?? null, null, ip, ua, null);
    }
  } catch {
    /* 审计日志写入失败不影响主流程 */
  }
});

adminApi.route("/", adminJobApi);
adminApi.route("/", adminNoticeApi);
adminApi.route("/", adminLogApi);
adminApi.route("/", adminGroupApi);
adminApi.route("/", adminMemberApi);
adminApi.route("/", adminRoleAuthApi);
adminApi.route("/", adminStorageApi);
adminApi.route("/", adminSystemApi);
adminApi.route("/", adminShareApi);
adminApi.route("/", adminTaskApi);
adminApi.route("/", adminServerApi);
adminApi.route("/", repairApi);
adminApi.route("/", autoTaskApi);

export { adminApi };
