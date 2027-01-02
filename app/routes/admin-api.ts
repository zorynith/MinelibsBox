/**
 * Admin API aggregator: middleware + split subrouters (group/member/role/storage/system/job/notice/log).
 * Mirrors 001 admin controllers.
 */
/**
 * Admin API - 用户管理 (admin/group, admin/member, admin/role, admin/job, admin/auth)
 * Mirrors 001 adminGroup/adminMember/adminRole/adminJob/adminAuth controllers.
 */
import { Hono } from "hono";
import { authRequired, hashPassword, isAdmin } from "../lib/auth";
import { getUserByUsername, getUserOption, userSearch, setSetting, getSetting, addAuditLog, getPluginMeta, setPluginStatus, setPluginConfig, getIoSourceList, getIoSourceById, parseSettingValue, normalizeSettingValue } from "../lib/db";
import { parseKodPassword } from "../lib/mcrypt";
import { t } from "../lib/i18n";
import { userDefaultInit } from "../lib/user-init";
import { deleteDirectory, purgeTempFiles, scanBucketUsed } from "../lib/r2";
import { BACKUP_TABLES, runDbBackup, runFileBackup, restoreFileBackup, runSystemRecycleClear, syncBackupTasks, syncRecycleTask } from "../lib/backup";
import { ioClientFromConfig } from "../lib/io";
import { loadPluginPackage, loadPluginLang, buildPluginAppList, defaultPluginConfig, resolvePluginPackage, normalizePluginConfig, resolveLngRaw } from "../lib/plugins";
import { detectLang, loadLangPack } from "../lib/i18n-lang";
import { getStaticHost } from "../lib/user-system";
import { getTimezone, isValidTimezone, DEFAULT_TIMEZONE } from "../lib/timezone";
import { passwordError } from "../lib/user-check";
import { srvGetData, srvStateData } from "./admin-server-api";
import { allParams } from "../lib/http";
import { ok, fail } from "../lib/admin-http";
import { isoToUnix } from "../lib/time";
import { adminLogApi } from "./admin-log-api";
import { adminJobApi } from "./admin-job-api";
import { adminNoticeApi } from "./admin-notice-api";
import {
  userGroupFilter,
  filterGroupList,
  filterUserList,
  filterConfig,
  userGroupAdmin,
  userGroupAt,
  userGroupRootShow,
  allowChangeUserRole,
  groupParents,
} from "../lib/user-group-filter";

type Vars = { currentUser: import("../lib/auth").AuthUser };
const adminApi = new Hono<{ Bindings: Env; Variables: Vars }>();

adminApi.use("*", authRequired);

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

import { adminGroupApi } from "./admin-group-api";
import { adminMemberApi } from "./admin-member-api";
import { adminRoleAuthApi } from "./admin-role-auth-api";
import { adminStorageApi } from "./admin-storage-api";
import { adminSystemApi } from "./admin-system-api";
adminApi.route("/", adminGroupApi);
adminApi.route("/", adminMemberApi);
adminApi.route("/", adminRoleAuthApi);
adminApi.route("/", adminStorageApi);
adminApi.route("/", adminSystemApi);

export { adminApi };
