/**
 * Admin member routes (extracted from admin-api.ts).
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

const adminMemberApi = new Hono<{ Bindings: Env; Variables: Vars }>();
adminMemberApi.use("*", authRequired);

adminMemberApi.all("/member/get", async (c) => {
  const user = c.get("currentUser");
  const filtered = await userGroupFilter(c, "admin.member.get", await allParams(c));
  if (filtered.deny) return c.json(filtered.deny);
  const query = filtered.params;
  const groupID = (query.groupID || "").trim();
  const statusFilter = query.status !== undefined && query.status !== "" ? query.status : null;

  // 001: groupID 为空返回空数组; 根部门(id=1)获取全部用户
  if (!groupID || groupID === "0") return c.json(ok([]));
  const gid = groupID === "1" ? 0 : parseInt(groupID, 10) || 0;
  const result: any = await memberListByGroup(c, gid, statusFilter);
  result.list = await filterUserList(c.env.DB, user, result.list || [], query, await filterConfig(c.env.DB));
  return c.json(ok(result));
});

adminMemberApi.all("/member/getByID", async (c) => {
  const user = c.get("currentUser");
  const filtered = await userGroupFilter(c, "admin.member.getByID", await allParams(c));
  if (filtered.deny) return c.json(filtered.deny);
  const query = filtered.params;
  const id = (query.id || "").trim();
  const ids = id.split(",").filter((x) => /^\d+$/.test(x)).map(Number);
  if (ids.length === 0) return c.json(ok([]));
  const placeholders = ids.map(() => "?").join(",");
  const result = await c.env.DB.prepare(
    `SELECT * FROM users WHERE id IN (${placeholders})`
  ).bind(...ids).all();
  const stats = await scanBucketStats(c.env.FILES);
  let list: any[] = [];
  for (const u of result.results as any[]) {
    list.push(await buildMemberItem(c, u, stats.perUser[u.username]?.size || 0));
  }
  list = await filterUserList(c.env.DB, user, list, query, await filterConfig(c.env.DB));
  return c.json(ok(list));
});

adminMemberApi.all("/member/search", async (c) => {
  const user = c.get("currentUser");
  const filtered = await userGroupFilter(c, "admin.member.search", await allParams(c));
  if (filtered.deny) return c.json(filtered.deny);
  const query = filtered.params;
  const words = (query.words || "").trim();
  const statusFilter = query.status !== undefined && query.status !== "" ? query.status : null;
  const parentGroup = (query.parentGroup || "").trim();

  if (!words) return c.json(ok({ list: [], pageInfo: {} }));
  const like = `%${words}%`;
  const parentIDs = parentGroup.split(",").map((v) => v.trim()).filter((v) => /^\d+$/.test(v));
  const matchWords = "u.username LIKE ? OR u.nickname LIKE ? OR u.email LIKE ? OR u.phone LIKE ?";

  let rows: any[] = [];
  if (parentIDs.length && !parentIDs.includes("1")) {
    // 支持多个父部门; 每个部门包含其子部门 (001 listSearch 逐个 parentGroup 搜索后合并)
    const seen = new Set<number>();
    for (const pid of parentIDs) {
      const result = await c.env.DB.prepare(
        `SELECT DISTINCT u.* FROM users u
         JOIN user_groups ug ON u.id = ug.user_id
         JOIN groups g ON g.id = ug.group_id
         WHERE (ug.group_id = ? OR g.parent_level LIKE ?) AND (${matchWords})
         ${statusFilter !== null ? "AND u.status = ?" : ""}
         ORDER BY u.id ASC LIMIT 200`
      ).bind(parseInt(pid, 10), `%,${pid},%`, like, like, like, like, ...(statusFilter !== null ? [statusFilter] : [])).all();
      for (const u of result.results as any[]) {
        if (seen.has(u.id)) continue;
        seen.add(u.id);
        rows.push(u);
      }
    }
  } else {
    const result = await c.env.DB.prepare(
      `SELECT * FROM users u WHERE (${matchWords})
       ${statusFilter !== null ? "AND u.status = ?" : ""}
       ORDER BY u.id ASC LIMIT 200`
    ).bind(like, like, like, like, ...(statusFilter !== null ? [statusFilter] : [])).all();
    rows = result.results as any[];
  }

  const stats = await scanBucketStats(c.env.FILES);
  let list: any[] = [];
  for (const u of rows) {
    list.push(await buildMemberItem(c, u, stats.perUser[u.username]?.size || 0));
  }
  list = await filterUserList(c.env.DB, user, list, query, await filterConfig(c.env.DB));
  return c.json(ok({ list, pageInfo: { page: 1, pageNum: 200, total: list.length } }));
});

adminMemberApi.all("/member/authCheck", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const q = await allParams(c);
  const userID = q.userID ? parseInt(q.userID, 10) : null;
  const roleID = q.roleID ? parseInt(q.roleID, 10) : 0;
  if (userID !== null && userID === 1) return c.json(fail("admin.member.editNoAuth"));
  if (roleID) {
    const role = await c.env.DB.prepare("SELECT administrator FROM roles WHERE id = ?").bind(roleID).first<{ administrator: number }>().catch(() => null);
    if (role && Number(role.administrator) === 1) return c.json(fail("admin.member.editNoAuth"));
  }
  return c.json(ok("explorer.success"));
});

adminMemberApi.all("/member/add", async (c) => {
  const filtered = await userGroupFilter(c, "admin.member.add", await allParams(c));
  if (filtered.deny) return c.json(filtered.deny);
  const q = filtered.params;
  const name = (q.name || "").trim();
  const nickName = (q.nickName || "").trim() || name;
  const roleID = parseInt(q.roleID || "0", 10) || 0;
  const sizeMax = parseFloat(q.sizeMax || "0") || 0;
  const email = (q.email || "").trim();
  const phone = (q.phone || "").trim();
  const sex = q.sex === "0" ? 0 : 1;
  const status = q.status === "0" ? 0 : 1;

  if (!name) return c.json(fail("explorer.error"));

  const dup = await getUserByUsername(c.env.DB, name);
  if (dup) return c.json(fail("user.nameExists"));

  const salt = q.salt === "1" ? "1" : undefined;
  const plain = parseKodPassword(q.password || "", salt);
  if (!plain) return c.json(fail("user.pwdError"));
  // filter/userCheck::password - 管理员添加用户强度校验
  const pwdError = await passwordError(c.env.DB, plain);
  if (pwdError) return c.json(fail(pwdError));

  const passwordHash = await hashPassword(plain);
  const role = roleID === 1 ? "admin" : "user";

  const result = await c.env.DB.prepare(
    `INSERT INTO users (username, password_hash, nickname, email, phone, sex, role, roleID, status, size_max)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(name, passwordHash, nickName, email, phone, sex, role, roleID, status, sizeMax).run();
  const meta = result.meta as any;
  const userID = meta?.last_row_id ?? 0;
  if (!userID) return c.json(fail("explorer.error"));

  const groupInfo = parseGroupInfo(q.groupInfo || "");
  const groupMap = Object.keys(groupInfo).length ? groupInfo : { "1": roleID || 3 };
  await userGroupSet(c, userID, groupMap, roleID || 3);

  await userDefaultInit(c.env.DB, c.env.FILES, userID, name);

  await addAuditLog(c.env.DB, "user.regist", userID, null, null, null, "admin add user");
  return c.json(ok("explorer.success", userID));
});

adminMemberApi.all("/member/edit", async (c) => {
  const filtered = await userGroupFilter(c, "admin.member.edit", await allParams(c));
  if (filtered.deny) return c.json(filtered.deny);
  const q = filtered.params;
  const userID = parseInt(q.userID || "0", 10);
  if (!userID) return c.json(fail("explorer.error"));

  const updates: string[] = [];
  const args: any[] = [];
  if (q.name !== undefined && q.name !== null && q.name !== "") {
    updates.push("username = ?");
    args.push((q.name || "").trim());
  }
  if (q.nickName !== undefined && q.nickName !== null && q.nickName !== "") {
    updates.push("nickname = ?");
    args.push((q.nickName || "").trim());
  }
  if (q.email !== undefined && q.email !== null) {
    updates.push("email = ?");
    args.push((q.email || "").trim());
  }
  if (q.phone !== undefined && q.phone !== null) {
    updates.push("phone = ?");
    args.push((q.phone || "").trim());
  }
  if (q.sex !== undefined && q.sex !== "") {
    updates.push("sex = ?");
    args.push(q.sex === "0" ? 0 : 1);
  }
  if (q.status !== undefined && q.status !== "") {
    updates.push("status = ?");
    args.push(q.status === "0" ? 0 : 1);
  }
  if (q.sizeMax !== undefined && q.sizeMax !== "") {
    updates.push("size_max = ?");
    args.push(parseFloat(q.sizeMax) || 0);
  }
  if (q.roleID !== undefined && q.roleID !== "") {
    const rID = parseInt(q.roleID, 10) || 0;
    updates.push("role = ?");
    args.push(rID === 1 ? "admin" : "user");
    updates.push("roleID = ?");
    args.push(rID);
  }
  if (q.password) {
    const salt = q.salt === "1" ? "1" : undefined;
    const plain = parseKodPassword(q.password, salt);
    if (plain) {
      // filter/userCheck::password - 管理员修改用户强度校验
      const pwdError = await passwordError(c.env.DB, plain);
      if (pwdError) return c.json(fail(pwdError));
      updates.push("password_hash = ?");
      args.push(await hashPassword(plain));
    }
  }
  if (updates.length) {
    updates.push("updated_at = datetime('now')");
    await c.env.DB.prepare(`UPDATE users SET ${updates.join(", ")} WHERE id = ?`).bind(...args, userID).run();
    // 001 userHash 机制等价实现: 管理员重置密码后旧会话立即失效
    if (q.password) {
      await c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userID).run().catch(() => undefined);
    }
  }
  if (q.groupInfo !== undefined && q.groupInfo !== null) {
    const groupInfo = parseGroupInfo(q.groupInfo);
    if (Object.keys(groupInfo).length) {
      await userGroupSet(c, userID, groupInfo);
    }
  }
  await addAuditLog(c.env.DB, "user.setUserInfo", userID, null, null, null, "admin edit user");
  return c.json(ok("explorer.success", userID));
});

adminMemberApi.all("/member/status", async (c) => {
  const filtered = await userGroupFilter(c, "admin.member.status", await allParams(c));
  if (filtered.deny) return c.json(filtered.deny);
  const q = filtered.params;
  const userID = parseInt(q.userID || "0", 10);
  if (!userID) return c.json(fail("explorer.error"));
  const status = q.status === "1" ? 1 : 0;
  await c.env.DB.prepare("UPDATE users SET status = ? WHERE id = ?").bind(status, userID).run();
  return c.json(ok("explorer.success"));
});

adminMemberApi.all("/member/remove", async (c) => {
  const filtered = await userGroupFilter(c, "admin.member.remove", await allParams(c));
  if (filtered.deny) return c.json(filtered.deny);
  const q = filtered.params;
  // 禁止删除管理员账号：admin 被删后 initDatabase 会按 seed 重建为默认 admin123，导致密码与设置"变回"
  const adminRows = await c.env.DB.prepare("SELECT id FROM users WHERE role IN ('admin','root')").all<{ id: number }>();
  const protectedIDs = new Set(adminRows.results.map((r) => r.id));
  const ids = (q.userID || "").split(",").filter((x) => /^\d+$/.test(x)).map(Number).filter((id) => id !== 1 && !protectedIDs.has(id));
  if (ids.length === 0) return c.json(fail("explorer.error"));
  const placeholders = ids.map(() => "?").join(",");

  // 清理 R2 存储: 删除用户空间全部对象 (防止删除账号后 R2 残留用户文件夹)
  const users = await c.env.DB.prepare(`SELECT id, username FROM users WHERE id IN (${placeholders})`).bind(...ids).all<{ id: number; username: string }>();
  for (const u of users.results) {
    await deleteDirectory(c.env.FILES, `${u.username}/`).catch(() => {});
  }

  await c.env.DB.prepare(`DELETE FROM shares WHERE user_id IN (${placeholders})`).bind(...ids).run();
  await c.env.DB.prepare(`DELETE FROM share WHERE userID IN (${placeholders})`).bind(...ids).run();
  await c.env.DB.prepare(`DELETE FROM user_groups WHERE user_id IN (${placeholders})`).bind(...ids).run();
  await c.env.DB.prepare(`DELETE FROM user_option WHERE userID IN (${placeholders})`).bind(...ids).run();
  await c.env.DB.prepare(`DELETE FROM sessions WHERE user_id IN (${placeholders})`).bind(...ids).run();
  await c.env.DB.prepare(`DELETE FROM users WHERE id IN (${placeholders})`).bind(...ids).run();
  return c.json(ok("explorer.success"));
});

adminMemberApi.all("/member/addGroup", async (c) => {
  const filtered = await userGroupFilter(c, "admin.member.addgroup", await allParams(c));
  if (filtered.deny) return c.json(filtered.deny);
  const q = filtered.params;
  const userID = parseInt(q.userID || "0", 10);
  if (!userID) return c.json(fail("explorer.error"));
  const groupInfo = parseGroupInfo(q.groupInfo || "");
  for (const [gid, auth] of Object.entries(groupInfo)) {
    const groupID = parseInt(gid, 10);
    if (!groupID) continue;
    const rawAuth = auth && typeof auth === "object" && "authID" in auth ? auth.authID : auth;
    const authID = parseInt(String(rawAuth ?? 0), 10) || 0;
    await c.env.DB.prepare(
      "INSERT OR IGNORE INTO user_groups (user_id, group_id, authID, sort) VALUES (?, ?, ?, 0)"
    ).bind(userID, groupID, authID).run();
  }
  return c.json(ok("explorer.success"));
});

adminMemberApi.all("/member/removeGroup", async (c) => {
  const filtered = await userGroupFilter(c, "admin.member.removegroup", await allParams(c));
  if (filtered.deny) return c.json(filtered.deny);
  const q = filtered.params;
  const userID = parseInt(q.userID || "0", 10);
  const groupID = parseInt(q.groupID || "0", 10);
  if (!userID || !groupID) return c.json(fail("explorer.error"));
  await c.env.DB.prepare("DELETE FROM user_groups WHERE user_id = ? AND group_id = ?").bind(userID, groupID).run();
  return c.json(ok("explorer.success"));
});

adminMemberApi.all("/member/switchGroup", async (c) => {
  const filtered = await userGroupFilter(c, "admin.member.switchgroup", await allParams(c));
  if (filtered.deny) return c.json(filtered.deny);
  const q = filtered.params;
  const userID = parseInt(q.userID || "0", 10);
  const from = parseInt(q.from || "0", 10);
  const to = parseInt(q.to || "0", 10);
  if (!userID || !from || !to) return c.json(fail("explorer.error"));
  await c.env.DB.prepare("UPDATE user_groups SET group_id = ? WHERE user_id = ? AND group_id = ?")
    .bind(to, userID, from).run();
  return c.json(ok("explorer.success"));
});

adminMemberApi.all("/member/metaInfo", async (c) => {
  return c.json(ok({}));
});

export { adminMemberApi };
