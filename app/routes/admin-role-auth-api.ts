/**
 * Admin role routes (extracted from admin-api.ts).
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
import { shareTargetRecent, buildGroupItems, groupListByID, OBJ_DRIVERS, NET_DRIVERS, ioGroupType, isTrue, storageUseCache, r2TotalUsed, maskSecret, storageProgressKey, readStorageProgress, writeStorageProgress, parseGroupInfo, userGroupSet, memberListByGroup, buildMemberItem, roleFields, countWhere, analysisFileType, ANALYSIS_TYPE_TITLES, bucketStatsCache, BUCKET_STATS_TTL_MS, scanBucketStats, groupSizeCache, scanGroupSizes, scanUserFileTypes, pluginNeedConfig } from "../lib/admin-core";
import type { Vars } from "../lib/admin-core";

const adminRoleAuthApi = new Hono<{ Bindings: Env; Variables: Vars }>();
adminRoleAuthApi.use("*", authRequired);

adminRoleAuthApi.all("/role/get", async (c) => {
  const user = c.get("currentUser");
  const cfg = await filterConfig(c.env.DB);
  const result = await c.env.DB.prepare("SELECT * FROM roles ORDER BY sort ASC, id ASC").all();
  const list: any[] = [];
  // 过滤比自己权限大的角色 (001 adminRole::get)
  for (const r of result.results as any[]) {
    if (!(await allowChangeUserRole(c.env.DB, user, r.id, cfg))) continue;
    list.push({
      id: r.id,
      name: r.name,
      display: r.display ?? 1,
      label: r.label || "",
      sort: r.sort || 0,
      administrator: r.administrator ?? 0,
      system: r.system ?? 0,
      auth: r.auth || "",
    });
  }
  return c.json(ok(list));
});

adminRoleAuthApi.all("/role/add", async (c) => {
  const filtered = await userGroupFilter(c, "admin.role.add", await allParams(c));
  if (filtered.deny) return c.json(filtered.deny);
  const q = filtered.params;
  const name = (q.name || "").trim();
  if (!name) return c.json(fail("explorer.error"));
  const label = q.label || "label-blue-normal";
  const display = q.display === "0" ? 0 : 1;
  const { auth, extra } = roleFields(q);

  const maxRow = await c.env.DB.prepare("SELECT COALESCE(MAX(sort), 0) + 1 AS nextSort FROM roles").first<{ nextSort: number }>();
  const result = await c.env.DB.prepare(
    `INSERT INTO roles (name, label, display, sort, administrator, "system", auth, permissions_json)
     VALUES (?, ?, ?, ?, 0, 0, ?, ?)`
  ).bind(name, label, display, maxRow?.nextSort ?? 0, auth, extra).run();
  const meta = result.meta as any;
  const id = meta?.last_row_id ?? 0;
  if (!id) return c.json(fail("explorer.error"));
  return c.json(ok("explorer.success", id));
});

adminRoleAuthApi.all("/role/edit", async (c) => {
  const filtered = await userGroupFilter(c, "admin.role.edit", await allParams(c));
  if (filtered.deny) return c.json(filtered.deny);
  const q = filtered.params;
  const id = parseInt(q.id || "0", 10);
  if (!id) return c.json(fail("explorer.error"));
  const updates: string[] = [];
  const args: any[] = [];
  if (q.name !== undefined && q.name !== "") {
    updates.push("name = ?");
    args.push((q.name || "").trim());
  }
  if (q.label !== undefined && q.label !== "") {
    updates.push("label = ?");
    args.push(q.label);
  }
  if (q.display !== undefined && q.display !== "") {
    updates.push("display = ?");
    args.push(q.display === "0" ? 0 : 1);
  }
  if (q.auth !== undefined) {
    const { auth, extra } = roleFields(q);
    updates.push("auth = ?");
    args.push(auth);
    updates.push("permissions_json = ?");
    args.push(extra);
  }
  if (updates.length) {
    await c.env.DB.prepare(`UPDATE roles SET ${updates.join(", ")} WHERE id = ?`).bind(...args, id).run();
  }
  return c.json(ok("explorer.success", id));
});

adminRoleAuthApi.all("/role/remove", async (c) => {
  const filtered = await userGroupFilter(c, "admin.role.remove", await allParams(c));
  if (filtered.deny) return c.json(filtered.deny);
  const q = filtered.params;
  const id = parseInt(q.id || "0", 10);
  if (!id) return c.json(fail("explorer.error"));
  const used = await c.env.DB.prepare("SELECT COUNT(*) AS c FROM user_groups WHERE authID = ?").bind(id).first<{ c: number }>();
  if ((used?.c ?? 0) > 0) return c.json(fail("admin.role.delErrTips"));
  await c.env.DB.prepare("DELETE FROM group_roles WHERE role_id = ?").bind(id).run();
  await c.env.DB.prepare("DELETE FROM roles WHERE id = ?").bind(id).run();
  return c.json(ok("explorer.success"));
});

adminRoleAuthApi.all("/role/sort", async (c) => {
  const q = await allParams(c);
  const ids = (q.ids || "").split(",").filter((x) => /^\d+$/.test(x)).map(Number);
  for (let i = 0; i < ids.length; i++) {
    await c.env.DB.prepare("UPDATE roles SET sort = ? WHERE id = ?").bind(i, ids[i]).run();
  }
  return c.json(ok("explorer.success"));
});

adminRoleAuthApi.all("/auth/get", async (c) => {
  const result = await c.env.DB.prepare("SELECT * FROM auths ORDER BY sort ASC, id ASC").all();
  return c.json(ok(result.results));
});

adminRoleAuthApi.all("/auth/add", async (c) => {
  const q = await allParams(c);
  const name = (q.name || "").trim();
  if (!name) return c.json(fail("explorer.error"));
  const label = q.label || "label-blue-normal";
  const display = q.display === "1" ? 1 : 0;
  const auth = parseInt(q.auth || "0", 10) || 0;
  const maxRow = await c.env.DB.prepare("SELECT COALESCE(MAX(sort), 0) + 1 AS nextSort FROM auths").first<{ nextSort: number }>();
  const result = await c.env.DB.prepare("INSERT INTO auths (name, label, display, sort, auth) VALUES (?, ?, ?, ?, ?)")
    .bind(name, label, display, maxRow?.nextSort ?? 0, auth).run();
  const meta = result.meta as any;
  const id = meta?.last_row_id ?? 0;
  return c.json(ok("explorer.success", id));
});

adminRoleAuthApi.all("/auth/edit", async (c) => {
  const q = await allParams(c);
  const id = parseInt(q.id || "0", 10);
  if (!id) return c.json(fail("explorer.error"));
  const updates: string[] = [];
  const args: any[] = [];
  if (q.name !== undefined && q.name !== "") {
    updates.push("name = ?");
    args.push((q.name || "").trim());
  }
  if (q.label !== undefined && q.label !== "") {
    updates.push("label = ?");
    args.push(q.label);
  }
  if (q.display !== undefined && q.display !== "") {
    updates.push("display = ?");
    args.push(q.display === "1" ? 1 : 0);
  }
  if (q.auth !== undefined && q.auth !== "") {
    updates.push("auth = ?");
    args.push(parseInt(q.auth, 10) || 0);
  }
  if (updates.length) {
    await c.env.DB.prepare(`UPDATE auths SET ${updates.join(", ")} WHERE id = ?`).bind(...args, id).run();
  }
  return c.json(ok("explorer.success", id));
});

adminRoleAuthApi.all("/auth/remove", async (c) => {
  const q = await allParams(c);
  const id = parseInt(q.id || "0", 10);
  if (!id) return c.json(fail("explorer.error"));
  if (q.force !== "1") {
    const used = await c.env.DB.prepare("SELECT COUNT(*) AS c FROM user_groups WHERE authID = ?").bind(id).first<{ c: number }>();
    if ((used?.c ?? 0) > 0) return c.json(fail("admin.auth.delErrTips"));
  }
  await c.env.DB.prepare("DELETE FROM auths WHERE id = ?").bind(id).run();
  return c.json(ok("explorer.success"));
});

adminRoleAuthApi.all("/auth/sort", async (c) => {
  const q = await allParams(c);
  const ids = (q.ids || "").split(",").filter((x) => /^\d+$/.test(x)).map(Number);
  for (let i = 0; i < ids.length; i++) {
    await c.env.DB.prepare("UPDATE auths SET sort = ? WHERE id = ?").bind(i, ids[i]).run();
  }
  return c.json(ok("explorer.success"));
});

export { adminRoleAuthApi };
