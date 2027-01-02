/**
 * Admin group routes (extracted from admin-api.ts).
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

const adminGroupApi = new Hono<{ Bindings: Env; Variables: Vars }>();
adminGroupApi.use("*", authRequired);

adminGroupApi.all("/group/get", async (c) => {
  const user = c.get("currentUser");
  const filtered = await userGroupFilter(c, "admin.group.get", await allParams(c));
  if (filtered.deny) return c.json(filtered.deny);
  const query = filtered.params;

  const cfg = await filterConfig(c.env.DB);
  const requestAdmin = (query.requestFromType || "") === "admin";
  const rawParentID = (query.parentID || "").trim();
  const adminGroups = await userGroupAdmin(c.env.DB, user);
  const atGroups = await userGroupAt(c.env.DB, user);
  const rootShow = await userGroupRootShow(c.env.DB, user, cfg);

  let parentID: string | string[] = rawParentID;
  if (!rawParentID || rawParentID === "root" || rawParentID === "rootOuter") {
    // 后台拉取: 自己为部门管理员的部门; 其他: 自己所在部门根部门
    if (requestAdmin && adminGroups.length) parentID = adminGroups;
    if (!requestAdmin && atGroups.length && parentID !== "rootOuter") parentID = atGroups;
    if (parentID === "rootOuter") parentID = rootShow;
    if (isAdmin(user)) parentID = ["1"];
  }

  let groups: any[] = [];
  if (Array.isArray(parentID)) {
    const ids = parentID.map((v) => parseInt(String(v), 10)).filter((v) => v > 0);
    if (ids.length) {
      const placeholders = ids.map(() => "?").join(",");
      const result = await c.env.DB.prepare(
        `SELECT * FROM groups WHERE id IN (${placeholders}) ORDER BY sort ASC, id ASC`
      ).bind(...ids).all();
      groups = result.results as any[];
    }
  } else if (/^\d+$/.test(parentID)) {
    const pid = parseInt(parentID, 10);
    const result = await c.env.DB.prepare(
      "SELECT * FROM groups WHERE parent_id = ? ORDER BY sort ASC, id ASC"
    ).bind(pid).all();
    groups = result.results as any[];
  }

  let list: any[] = await buildGroupItems(c, groups);

  // 权限设置/分享目标: 追加"对外授权"与"最近使用"节点 (001 rootParam appendShareHistory)
  if (query.rootParam && query.rootParam.includes("appendShareHistory")) {
    const toOuterGroup = {
      groupID: "rootOuter",
      parentID: "root",
      name: t("explorer.auth.toOuter"),
      isParent: true,
      disableSelect: true,
      disableOpen: true, // 禁用自动展开
      nodeAddClass: "node-append-group",
    };
    const shareHistory: any = {
      groupID: "-",
      parentID: "0",
      name: t("explorer.groupAuthRecent"),
      isParent: true,
      disableSelect: true,
      nodeAddClass: "node-append-shareTarget",
      children: await shareTargetRecent(c, 10),
      icon: '<i class="font-icon ri-star-fill"></i>',
    };

    // 权限设置时, parentID 为当前部门; 显示部门最上层
    if (typeof parentID === "string" && /^\d+$/.test(parentID)) {
      list = await groupListByID(c, [parseInt(parentID, 10)]);
    }
    // 自己可见根目录不在当前显示列表中, 则显示对外授权
    const listIds = list.map((item) => String(item.groupID)).join(",");
    if (rootShow.join(",") !== listIds) {
      list.push(toOuterGroup);
    }
    if (shareHistory.children.length > 0) {
      list = [shareHistory, ...list];
    }
  }

  list = await filterGroupList(c.env.DB, user, list, cfg);
  return c.json(ok({ list, pageInfo: {} }));
});

adminGroupApi.all("/group/getByID", async (c) => {
  const user = c.get("currentUser");
  const filtered = await userGroupFilter(c, "admin.group.getByID", await allParams(c));
  if (filtered.deny) return c.json(filtered.deny);
  const query = filtered.params;
  const id = (query.id || "").trim();
  const ids = id.split(",").filter((x) => /^\d+$/.test(x)).map(Number);
  if (ids.length === 0) return c.json(ok([]));
  const list = await filterGroupList(c.env.DB, user, await groupListByID(c, ids), await filterConfig(c.env.DB));
  return c.json(ok(list));
});

adminGroupApi.all("/group/search", async (c) => {
  const user = c.get("currentUser");
  const filtered = await userGroupFilter(c, "admin.group.search", await allParams(c));
  if (filtered.deny) return c.json(filtered.deny);
  const query = filtered.params;
  const words = (query.words || "").trim();
  if (!words) return c.json(ok({ list: [], pageInfo: {} }));
  const parentGroup = (query.parentGroup || "").trim();
  const like = `%${words}%`;
  const result = await c.env.DB.prepare(
    "SELECT * FROM groups WHERE name LIKE ? ORDER BY sort ASC, id ASC LIMIT 100"
  ).bind(like).all();
  let rows = result.results as any[];

  // 指定父部门时仅返回该部门子树内的部门 (001 listSearch 按 parentGroup 逐个搜索)
  const parentIDs = parentGroup.split(",").map((v) => v.trim()).filter((v) => /^\d+$/.test(v));
  if (parentIDs.length) {
    const kept: any[] = [];
    for (const g of rows) {
      const parents = await groupParents(c.env.DB, g.id);
      if (parents.some((p) => parentIDs.includes(p))) kept.push(g);
    }
    rows = kept;
  }

  const list = await filterGroupList(c.env.DB, user, await buildGroupItems(c, rows), await filterConfig(c.env.DB));
  return c.json(ok({ list, pageInfo: { page: 1, pageNum: 100, total: list.length } }));
});

adminGroupApi.all("/group/add", async (c) => {
  const filtered = await userGroupFilter(c, "admin.group.add", await allParams(c));
  if (filtered.deny) return c.json(filtered.deny);
  const query = filtered.params;
  const name = (query.name || "").trim().replace(/\//g, "");
  if (!name) return c.json({ code: false, data: "名称不能为空" });
  const parentID = parseInt(query.parentID || "0", 10) || 0;
  const sizeMax = parseFloat(query.sizeMax || "0") || 0;
  const sort = parseInt(query.sort || "0", 10) || 0;
  const ioDriver = parseInt(query.ioDriver || "0", 10) || 0;
  const authShowType = (query.authShowType || "all").trim() || "all";
  const authShowGroup = (query.authShowGroup || "").trim();

  let parentLevel = ",";
  if (parentID > 0) {
    const parent = await c.env.DB.prepare(
      "SELECT parent_level FROM groups WHERE id = ?"
    ).bind(parentID).first<{ parent_level: string }>();
    parentLevel = parent?.parent_level || ",";
  }

  const result = await c.env.DB.prepare(
    "INSERT INTO groups (name, parent_id, size_max, size_use, status, sort, parent_level, io_driver, auth_show_type, auth_show_group) VALUES (?, ?, ?, 0, 1, ?, '', ?, ?, ?)"
  ).bind(name, parentID, sizeMax, sort, ioDriver, authShowType, authShowGroup).run();
  const meta = result.meta as any;
  const groupID = meta?.last_row_id ?? 0;
  if (!groupID) return c.json({ code: false, data: "添加失败" });

  const fullLevel = parentLevel + groupID + ",";
  await c.env.DB.prepare("UPDATE groups SET parent_level = ? WHERE id = ?").bind(fullLevel, groupID).run();

  // 001 group.class.php folderDefault: 新建部门默认创建共享目录
  const groupDefaultFolders = ["共享资源", "文档", "其他"];
  for (const dir of groupDefaultFolders) {
    await c.env.FILES.put(`__group__/${groupID}/${dir}/.keep`, "").catch(() => {});
  }

  return c.json(ok("explorer.success", groupID));
});

adminGroupApi.all("/group/edit", async (c) => {
  const filtered = await userGroupFilter(c, "admin.group.edit", await allParams(c));
  if (filtered.deny) return c.json(filtered.deny);
  const query = filtered.params;
  const groupID = parseInt(query.groupID || "0", 10);
  if (!groupID) return c.json({ code: false, data: "参数错误" });

  const updates: string[] = [];
  const args: any[] = [];
  if (query.name !== undefined && query.name !== null) {
    updates.push("name = ?");
    args.push((query.name || "").trim().replace(/\//g, ""));
  }
  if (query.sizeMax !== undefined && query.sizeMax !== null && query.sizeMax !== "") {
    updates.push("size_max = ?");
    args.push(parseFloat(query.sizeMax) || 0);
  }
  if (query.sort !== undefined && query.sort !== null && query.sort !== "") {
    updates.push("sort = ?");
    args.push(parseInt(query.sort, 10) || 0);
  }
  if (query.parentID !== undefined && query.parentID !== null && query.parentID !== "") {
    const newParent = parseInt(query.parentID, 10) || 0;
    let parentLevel = ",";
    if (newParent > 0 && newParent !== groupID) {
      const parent = await c.env.DB.prepare(
        "SELECT parent_level FROM groups WHERE id = ?"
      ).bind(newParent).first<{ parent_level: string }>();
      parentLevel = parent?.parent_level || ",";
    }
    updates.push("parent_id = ?");
    args.push(newParent);
    updates.push("parent_level = ?");
    args.push(parentLevel + groupID + ",");
  }
  if (query.ioDriver !== undefined && query.ioDriver !== null && query.ioDriver !== "") {
    updates.push("io_driver = ?");
    args.push(parseInt(query.ioDriver, 10) || 0);
  }
  if (query.authShowType !== undefined && query.authShowType !== null && query.authShowType !== "") {
    updates.push("auth_show_type = ?");
    args.push((query.authShowType || "").trim() || "all");
  }
  if (query.authShowGroup !== undefined && query.authShowGroup !== null) {
    updates.push("auth_show_group = ?");
    args.push((query.authShowGroup || "").trim());
  }
  if (!updates.length) return c.json(ok("explorer.success", groupID));
  await c.env.DB.prepare(`UPDATE groups SET ${updates.join(", ")} WHERE id = ?`).bind(...args, groupID).run();
  return c.json(ok("explorer.success", groupID));
});

adminGroupApi.all("/group/status", async (c) => {
  const filtered = await userGroupFilter(c, "admin.group.status", await allParams(c));
  if (filtered.deny) return c.json(filtered.deny);
  const query = filtered.params;
  const groupID = parseInt(query.groupID || "0", 10);
  if (!groupID) return c.json({ code: false, data: "参数错误" });
  const status = query.status === "1" ? 1 : 0;
  await c.env.DB.prepare("UPDATE groups SET status = ? WHERE id = ?").bind(status, groupID).run();
  return c.json(ok("explorer.success"));
});

adminGroupApi.all("/group/remove", async (c) => {
  const filtered = await userGroupFilter(c, "admin.group.remove", await allParams(c));
  if (filtered.deny) return c.json(filtered.deny);
  const query = filtered.params;
  const ids = (query.groupID || "").split(",").filter((x) => /^\d+$/.test(x)).map(Number);
  if (ids.length === 0) return c.json({ code: false, data: "参数错误" });

  let allIds = ids.slice();
  if (query.delAll === "1") {
    const queue = [...ids];
    while (queue.length) {
      const pid = queue.pop()!;
      const children = await c.env.DB.prepare("SELECT id FROM groups WHERE parent_id = ?").bind(pid).all();
      for (const ch of children.results as any[]) {
        allIds.push(ch.id);
        queue.push(ch.id);
      }
    }
  }
  allIds = [...new Set(allIds)].filter((id) => id !== 1);
  if (allIds.length === 0) return c.json({ code: false, data: "不能删除根部门" });

  const placeholders = allIds.map(() => "?").join(",");
  await c.env.DB.prepare(`DELETE FROM user_groups WHERE group_id IN (${placeholders})`).bind(...allIds).run();
  await c.env.DB.prepare(`DELETE FROM groups WHERE id IN (${placeholders})`).bind(...allIds).run();
  for (const id of allIds) {
    await deleteDirectory(c.env.FILES, `__group__/${id}/`).catch(() => {});
  }
  return c.json(ok("explorer.success"));
});

adminGroupApi.all("/group/sort", async (c) => {
  const filtered = await userGroupFilter(c, "admin.group.sort", await allParams(c));
  if (filtered.deny) return c.json(filtered.deny);
  const query = filtered.params;
  const ids = (query.groupID || "").split(",").filter((x) => /^\d+$/.test(x)).map(Number);
  for (let i = 0; i < ids.length; i++) {
    await c.env.DB.prepare("UPDATE groups SET sort = ? WHERE id = ?").bind(i, ids[i]).run();
  }
  return c.json(ok("explorer.success"));
});

adminGroupApi.all("/group/switchGroup", async (c) => {
  const filtered = await userGroupFilter(c, "admin.group.switchgroup", await allParams(c));
  if (filtered.deny) return c.json(filtered.deny);
  const query = filtered.params;
  const from = parseInt(query.from || "0", 10);
  const to = parseInt(query.to || "0", 10);
  if (!from || !to) return c.json({ code: false, data: "参数错误" });
  await c.env.DB.prepare("UPDATE user_groups SET group_id = ? WHERE group_id = ?").bind(to, from).run();
  return c.json(ok("explorer.success"));
});

export { adminGroupApi };
