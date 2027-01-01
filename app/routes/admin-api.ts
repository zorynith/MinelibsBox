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
import { deleteDirectory, purgeTempFiles } from "../lib/r2";
import { BACKUP_TABLES, runDbBackup, runFileBackup, restoreFileBackup, runSystemRecycleClear, syncBackupTasks, syncRecycleTask } from "../lib/backup";
import { ioClientFromConfig } from "../lib/io";
import { loadPluginPackage, loadPluginLang, buildPluginAppList, defaultPluginConfig, resolvePluginPackage, normalizePluginConfig, resolveLngRaw } from "../lib/plugins";
import { detectLang, loadLangPack } from "../lib/i18n-lang";
import { getStaticHost } from "../lib/user-system";
import { handleUserNotice } from "../lib/user-notice";
import { htmlClean } from "../lib/html-filter";
import { toUnixCN } from "../lib/time";
import { getTimezone, isValidTimezone, DEFAULT_TIMEZONE } from "../lib/timezone";
import { passwordError } from "../lib/user-check";
import { srvGetData, srvStateData } from "./admin-server-api";
import { allParams } from "../lib/http";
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

// 001 后台写操作全局 Hook (admin.group.add / admin.member.add / admin.storage.add 等):
// 对白名单内的管理动作, 响应成功 (code === true) 后自动写入 audit_logs。
// 对应 001 中 admin.* 控制器的自动审计钩子, 避免逐个 handler 手动埋点遗漏。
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

// Mirrors 001 show_json($data, $code, $info): data 为已翻译提示文案, info 为附加数据。
// 001 后端在 PHP 端用 LNG() 翻译后返回文案, SPA 直接展示 data(字符串不二次翻译),
// 因此这里把 i18n key 翻译成文案; 对象/数组 data 原样返回(列表等负载)。
function ok(data: any, info?: any) {
  const res: any = { code: true, data: typeof data === "string" ? t(data) : data };
  if (info !== undefined) res.info = info;
  return res;
}

function fail(data: any) {
  return { code: false, data: typeof data === "string" ? t(data) : data };
}

// 参数合并(query + body)统一走 lib/http; 本地 ok/fail 因带 i18n 翻译而保留


// ============ admin/group ============

/** 最近分享目标 (001 explorer.userShareTarget::get(10)) */
async function shareTargetRecent(c: any, limit = 10): Promise<any[]> {
  const user = c.get("currentUser");
  const raw = await getUserOption(c.env.DB, user.id, "saveData", "shareTarget");
  if (!raw) return [];
  let data: Record<string, any>;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!data || typeof data !== "object") return [];
  const list: any[] = [];
  for (const key of Object.keys(data)) {
    if (list.length >= limit) break;
    const value = data[key];
    if (!value || typeof value !== "object") continue;
    value.nodeAddClass = "node-share-item-store";
    value.icon = '<i class="font-icon ri-team-fill"></i>';
    list.push(value);
  }
  return list;
}

/** 部门行 -> 列表项 (001 Group::listData/listChild 输出字段) */
async function buildGroupItems(c: any, groups: any[]): Promise<any[]> {
  const groupSizes = await scanGroupSizes(c.env.FILES);
  const list: any[] = [];
  for (const g of groups) {
    const childCount: any = await c.env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM groups WHERE parent_id = ?"
    ).bind(g.id as number).first();
    const metaInfo: any = await c.env.DB.prepare(
      "SELECT status FROM groups WHERE id = ?"
    ).bind(g.id as number).first();
    list.push({
      groupID: g.id,
      parentID: g.parent_id,
      parentLevel: g.parent_level || ",",
      name: g.name,
      sizeMax: g.size_max || 0,
      sizeUse: groupSizes[String(g.id)] ?? (g.size_use || 0),
      sort: g.sort || 0,
      status: g.status ?? 1,
      hasChildren: (childCount?.cnt || 0) > 0,
      isParent: (childCount?.cnt || 0) > 0,
      metaInfo: {
        status: String(metaInfo?.status ?? g.status ?? 1),
        ioDriver: g.io_driver ?? 0,
        authShowType: g.auth_show_type || "all",
        authShowGroup: g.auth_show_group || "",
      },
      nodeData: { groupID: g.id, parentID: g.parent_id, name: g.name },
    });
  }
  return list;
}

/** 按部门 id 批量获取 (001 Group::listByID) */
async function groupListByID(c: any, ids: number[]): Promise<any[]> {
  if (!ids.length) return [];
  const placeholders = ids.map(() => "?").join(",");
  const result = await c.env.DB.prepare(
    `SELECT * FROM groups WHERE id IN (${placeholders}) ORDER BY sort ASC, id ASC`
  ).bind(...ids).all();
  return buildGroupItems(c, result.results as any[]);
}

/**
 * 部门列表 - admin/group/get (001 adminGroup::get)
 * 参数: parentID, requestFromType, rootParam
 * 后台拉取信息需传入 requestFromType=admin, 即拉取自己为部门管理员的部门。
 * 返回 {list, pageInfo}, list 项含 groupID/parentID/name/hasChildren/sizeMax/sizeUse/status 等。
 */
adminApi.all("/group/get", async (c) => {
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

/**
 * 部门信息 - admin/group/getByID
 */
adminApi.all("/group/getByID", async (c) => {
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

/**
 * 搜索部门 - admin/group/search
 * 参数: words, parentGroup(可选, 支持多个父部门逗号隔开)
 */
adminApi.all("/group/search", async (c) => {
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

/**
 * 添加部门 - admin/group/add
 * 参数: name(必填), parentID(默认0), sizeMax(默认0), sort(默认0)
 * 001: groupAdd 后计算 parent_level（含自身的祖先路径，如 ",1,2,"）
 */
adminApi.all("/group/add", async (c) => {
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

/**
 * 编辑部门 - admin/group/edit
 * 参数: groupID(必填), name/sizeMax/sort/parentID(可选)
 */
adminApi.all("/group/edit", async (c) => {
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

/**
 * 禁/启用部门 - admin/group/status
 * 参数: groupID, status(0|1)
 */
adminApi.all("/group/status", async (c) => {
  const filtered = await userGroupFilter(c, "admin.group.status", await allParams(c));
  if (filtered.deny) return c.json(filtered.deny);
  const query = filtered.params;
  const groupID = parseInt(query.groupID || "0", 10);
  if (!groupID) return c.json({ code: false, data: "参数错误" });
  const status = query.status === "1" ? 1 : 0;
  await c.env.DB.prepare("UPDATE groups SET status = ? WHERE id = ?").bind(status, groupID).run();
  return c.json(ok("explorer.success"));
});

/**
 * 删除部门 - admin/group/remove
 * 参数: groupID(逗号分隔), delAll(1=级联删除子部门)
 */
adminApi.all("/group/remove", async (c) => {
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

/**
 * 排序部门 - admin/group/sort
 * 参数: groupID(逗号分隔的 id 列表，按顺序设置 sort)
 */
adminApi.all("/group/sort", async (c) => {
  const filtered = await userGroupFilter(c, "admin.group.sort", await allParams(c));
  if (filtered.deny) return c.json(filtered.deny);
  const query = filtered.params;
  const ids = (query.groupID || "").split(",").filter((x) => /^\d+$/.test(x)).map(Number);
  for (let i = 0; i < ids.length; i++) {
    await c.env.DB.prepare("UPDATE groups SET sort = ? WHERE id = ?").bind(i, ids[i]).run();
  }
  return c.json(ok("explorer.success"));
});

/**
 * 部门迁移 - admin/group/switchGroup
 * 参数: from, to
 * 将 from 部门的成员迁移到 to 部门
 */
adminApi.all("/group/switchGroup", async (c) => {
  const filtered = await userGroupFilter(c, "admin.group.switchgroup", await allParams(c));
  if (filtered.deny) return c.json(filtered.deny);
  const query = filtered.params;
  const from = parseInt(query.from || "0", 10);
  const to = parseInt(query.to || "0", 10);
  if (!from || !to) return c.json({ code: false, data: "参数错误" });
  await c.env.DB.prepare("UPDATE user_groups SET group_id = ? WHERE group_id = ?").bind(to, from).run();
  return c.json(ok("explorer.success"));
});

// ============ admin/storage ============

// 对象存储驱动 (001 ioGroupType 'obj'), R2 对照 minio
const OBJ_DRIVERS = ["s3", "oss", "cos", "qiniu", "minio", "oos", "uss", "eos", "eds", "obs", "jos", "moss", "nos"];
const NET_DRIVERS = ["ftp", "webdav"];

/** 001 ioGroupType: 存储类别 (loc/obj/net/oth) */
function ioGroupType(driver: string): string {
  const d = String(driver || "").toLowerCase();
  if (d === "local") return "loc";
  if (OBJ_DRIVERS.includes(d)) return "obj";
  if (NET_DRIVERS.includes(d)) return "net";
  return "oth";
}

/** 前端默认值判断: "1"/1/true 视为真 ("0"/""/undefined 为假) */
function isTrue(v: unknown): number {
  return v === 1 || v === true || String(v) === "1" ? 1 : 0;
}

// 默认存储(R2)已用空间统计缓存 (后台低频, 60s 有效)
const storageUseCache = new Map<string, { size: number; fileNum: number; ts: number }>();
async function r2TotalUsed(bucket: R2Bucket): Promise<{ size: number; fileNum: number }> {
  const hit = storageUseCache.get("ALL");
  if (hit && Date.now() - hit.ts < 60_000) return hit;
  let size = 0, fileNum = 0, cursor: string | undefined;
  try {
    do {
      const listed = await bucket.list({ cursor, limit: 1000 });
      for (const o of listed.objects) {
        const name = o.key.split("/").pop() || "";
        if (!name || name.startsWith(".")) continue;
        if (o.key.includes("/.upload_tmp/")) continue;
        size += o.size;
        fileNum++;
      }
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
  } catch { /* R2 不可用时按 0 */ }
  storageUseCache.set("ALL", { size, fileNum, ts: Date.now() });
  return { size, fileNum };
}

/**
 * 存储列表 - admin/storage/get (001 storage get + parseData)
 * 返回 io_source 列表, 字段: id/name/driver/sizeMax(GB)/sizeUse/fileNum/fileUse/default/system/status/groupType
 * fileUse 语义对齐 001 parseData: 本次是否成功获取文件使用统计(usage=1 时前端才启用删除按钮)
 */
// 系统回收站自动清空 (001 adminStorage::systemRecycleClear: 清理超期回收站文件)
adminApi.all("/storage/systemRecycleClear", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const removed = await runSystemRecycleClear(c.env);
  return c.json(ok("explorer.success", { removed }));
});

// ============ 数据备份 (001 adminBackup) ============

// 备份配置读写
adminApi.all("/backup/config", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const q = await allParams(c);
  if (q.data !== undefined && q.data !== null && q.data !== "") {
    await setSetting(c.env.DB, "backupConfig", String(q.data));
    // 001 adminBackup::taskInit: 备份配置变更后同步计划任务 (db/file 备份任务)
    await syncBackupTasks(c.env);
    return c.json(ok("explorer.success"));
  }
  // 001 config() 每次也会执行 taskInit, 这里自愈式同步一次
  await syncBackupTasks(c.env);
  const raw = await getSetting(c.env.DB, "backupConfig");
  try { return c.json(ok(raw ? JSON.parse(raw) : { enable: "0" })); } catch { return c.json(ok({ enable: "0" })); }
});

// 手动备份 (D1 全表导出为 JSON 存 R2 .backup/)
adminApi.all("/backup/start", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const q = await allParams(c);
  const type = q.type || "db";
  if (type === "file") {
    // 001 adminBackup::start(type=file): 文件实体备份 (R2 快照)
    const r = await runFileBackup(c.env);
    return c.json(ok("explorer.success", { id: r.id, copied: r.copied, size: r.totalSize }));
  }
  const r = await runDbBackup(c.env);
  return c.json(ok("explorer.success", { id: r.id }));
});

// 备份列表
adminApi.all("/backup/get", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const rows = await c.env.DB.prepare("SELECT * FROM backup ORDER BY id DESC").all<any>().catch(() => ({ results: [] }));
  return c.json(ok(rows.results || []));
});

// 删除备份
adminApi.all("/backup/remove", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const q = await allParams(c);
  const id = parseInt(q.id, 10) || 0;
  const row: any = await c.env.DB.prepare("SELECT * FROM backup WHERE id = ?").bind(id).first().catch(() => null);
  if (row) await c.env.FILES.delete(`.backup/${row.name}.json`).catch(() => {});
  await c.env.DB.prepare("DELETE FROM backup WHERE id = ?").bind(id).run();
  return c.json(ok("explorer.success"));
});

// 恢复备份
adminApi.all("/backup/restore", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const q = await allParams(c);
  const id = parseInt(q.id, 10) || 0;
  const row: any = await c.env.DB.prepare("SELECT * FROM backup WHERE id = ?").bind(id).first().catch(() => null);
  if (!row) return c.json(fail("explorer.dataNotFull"));
  if (String(row.type) === "file") {
    // 文件实体备份恢复: .backup/<name>/... 复制回原 key
    const r = await restoreFileBackup(c.env, row.name);
    return c.json(ok("explorer.success", { restored: r.restored }));
  }
  const obj = await c.env.FILES.get(`.backup/${row.name}.json`).catch(() => null);
  if (!obj) return c.json(fail("备份文件不存在"));
  let dump: Record<string, any[]>;
  try { dump = JSON.parse(await obj.text()); } catch { return c.json(fail("备份文件损坏")); }
  for (const [table, rows] of Object.entries(dump)) {
    if (!BACKUP_TABLES.includes(table) || !Array.isArray(rows) || rows.length === 0) continue;
    await c.env.DB.prepare(`DELETE FROM ${table}`).run().catch(() => {});
    for (const r of rows) {
      const keys = Object.keys(r);
      const cols = keys.map((k) => `"${k}"`).join(", ");
      const placeholders = keys.map(() => "?").join(", ");
      await c.env.DB.prepare(`INSERT INTO ${table} (${cols}) VALUES (${placeholders})`).bind(...keys.map((k) => r[k])).run().catch(() => {});
    }
  }
  return c.json(ok("explorer.success"));
});

// 终止备份任务 (001 adminBackup::kill; worker 备份为同步执行无后台进程, 兼容返回)
adminApi.all("/backup/kill", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const q = await allParams(c);
  const id = parseInt(q.id, 10) || 0;
  const row = await c.env.DB.prepare("SELECT * FROM backup WHERE id = ?").bind(id).first().catch(() => null);
  if (!row) return c.json(fail("explorer.error"));
  return c.json(ok("explorer.success"));
});

adminApi.all("/storage/get", async (c) => {
  const q = await allParams(c);
  const usage = String(q.usage ?? "") === "1";
  const list = await getIoSourceList(c.env.DB);
  const out: Record<string, unknown>[] = [];
  for (const item of list) {
    let sizeUse = 0, fileNum = 0;
    const isDefault = parseInt(String(item.is_default ?? "0"), 10) === 1;
    const isSystem = parseInt(String(item.system ?? "0"), 10) === 1;
    if (isDefault || isSystem) {
      // R2 本地存储: 全 bucket 扫描统计 (排除隐藏/临时对象)
      const used = await r2TotalUsed(c.env.FILES);
      sizeUse = used.size;
      fileNum = used.fileNum;
    } else if (String(item.driver || "").toLowerCase() !== "minio") {
      // S3 外链存储: 通过 S3 list-all 统计 (带缓存)
      const cacheKey = `storage:${item.id}`;
      const hit = storageUseCache.get(cacheKey);
      if (hit && Date.now() - hit.ts < 60_000) {
        sizeUse = hit.size;
        fileNum = hit.fileNum;
      } else {
        let config: Record<string, unknown> = {};
        try { config = JSON.parse(String(item.config || "{}")); } catch { config = {}; }
        const basePath = String((config as any).basePath || "").replace(/^\/+|\/+$/g, "");
        try {
          const io = ioClientFromConfig(String(item.driver || ""), config);
          if (!io) throw new Error("incomplete io config");
          const all = await io.listAll(basePath ? basePath + "/" : "");
          for (const o of all) { sizeUse += o.size; fileNum++; }
          storageUseCache.set(cacheKey, { size: sizeUse, fileNum, ts: Date.now() });
        } catch { /* 外部存储不可达时按 0 */ }
      }
    }
    out.push({
      id: item.id,
      name: item.name,
      driver: item.driver,
      // 001 原版 GB 语义: DB 以 GB 数值存储, 前端 userSpaceHtml/sizeDisplay 按 ×1024³ 还原字节显示
      sizeMax: parseFloat(String(item.size_max ?? "0")),
      sizeUse,
      fileNum,
      fileUse: usage,
      default: parseInt(String(item.is_default ?? "0"), 10),
      system: parseInt(String(item.system ?? "0"), 10),
      status: parseInt(String(item.status ?? "1"), 10),
      groupType: ioGroupType(String(item.driver || "")),
    });
  }
  return c.json(ok(out));
});

/** secret 等敏感配置打码 (001 storage getConfig) */
function maskSecret(config: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...config };
  for (const key of ["secret", "userpass", "password"]) {
    if (typeof out[key] === "string" && out[key]) {
      out[key] = "*".repeat(Math.min(out[key].length, 20));
    }
  }
  return out;
}

/**
 * 存储配置 - admin/storage/getConfig
 * 参数: id; 返回 config 对象 (secret 打码)
 */
adminApi.all("/storage/getConfig", async (c) => {
  const q = await allParams(c);
  const id = parseInt(String(q.id || "0"), 10);
  const item = await getIoSourceById(c.env.DB, id);
  if (!item) return c.json(fail("explorer.error"));
  let config: Record<string, any> = {};
  try { config = JSON.parse(String(item.config || "{}")); } catch { /* ignore */ }
  return c.json(ok(maskSecret(config)));
});

/**
 * 添加存储 - admin/storage/add
 * 参数: name/sizeMax(GB)/driver/default/system/config(JSON 串)
 * sizeMax 前端表单为 GB, 与 001 原版一致: DB 直接以 GB 数值存储 (groups/users/io 统一 GB 语义)
 */
adminApi.all("/storage/add", async (c) => {
  const q = await allParams(c);
  const name = String(q.name || "").trim();
  const driver = String(q.driver || "").trim();
  if (!name || !driver) return c.json(fail("explorer.error"));
  const sizeMax = parseFloat(String(q.sizeMax || "0")) || 0;
  let config: Record<string, any> = {};
  try { config = JSON.parse(String(q.config || "{}")); } catch { /* ignore */ }
  const now = Math.floor(Date.now() / 1000);
  const res = await c.env.DB.prepare(
    `INSERT INTO io_source (name, driver, size_max, is_default, system, config, status, add_time, edit_time)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`
  ).bind(name, driver, sizeMax, isTrue(q.default), isTrue(q.system), JSON.stringify(config), now, now).run();
  return c.json(ok("explorer.success", res.meta.last_row_id ?? null));
});

/**
 * 编辑存储 - admin/storage/edit
 * 参数: id + 可选字段; secret 打码值(全*)提交时保留原值
 */
adminApi.all("/storage/edit", async (c) => {
  const q = await allParams(c);
  const id = parseInt(String(q.id || "0"), 10);
  if (!id) return c.json(fail("explorer.error"));
  const item = await getIoSourceById(c.env.DB, id);
  if (!item) return c.json(fail("explorer.error"));

  const fields: string[] = [];
  const values: unknown[] = [];
  if (q.name !== undefined) { fields.push("name = ?"); values.push(String(q.name)); }
  if (q.driver !== undefined) { fields.push("driver = ?"); values.push(String(q.driver)); }
  if (q.sizeMax !== undefined) {
    // 001 原版 GB 语义: 直接以 GB 数值存储
    fields.push("size_max = ?");
    values.push(parseFloat(String(q.sizeMax)) || 0);
  }
  if (q.default !== undefined) { fields.push("is_default = ?"); values.push(isTrue(q.default)); }
  if (q.config !== undefined) {
    let config: Record<string, any> = {};
    try { config = JSON.parse(String(q.config)); } catch { /* ignore */ }
    // secret 打码值不覆盖原配置
    for (const key of ["secret", "userpass", "password"]) {
      if (typeof config[key] === "string" && config[key].length > 0 && config[key].split("").every((ch) => ch === "*")) {
        delete config[key];
      }
    }
    let oldConfig: Record<string, any> = {};
    try { oldConfig = JSON.parse(String(item.config || "{}")); } catch { /* ignore */ }
    fields.push("config = ?");
    values.push(JSON.stringify({ ...oldConfig, ...config }));
  }
  if (fields.length > 0) {
    fields.push("edit_time = ?");
    values.push(Math.floor(Date.now() / 1000));
    values.push(id);
    await c.env.DB.prepare(`UPDATE io_source SET ${fields.join(", ")} WHERE id = ?`).bind(...values).run();
  }
  storageUseCache.delete("ALL");
  return c.json(ok("explorer.success"));
});

// ============ admin/storage 删除/迁移 (001 adminStorage::remove + removeWithFile) ============

const storageProgressKey = (id: number) => `storageRemoveProgress_${id}`;

async function readStorageProgress(c: any, id: number): Promise<any | null> {
  const raw = await getSetting(c.env.DB, storageProgressKey(id));
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

async function writeStorageProgress(c: any, id: number, p: Record<string, unknown>): Promise<void> {
  await setSetting(c.env.DB, storageProgressKey(id), JSON.stringify(p)).catch(() => {});
}

/**
 * 删除/迁移存储 - admin/storage/remove
 * 参数: id, action=remove|move, done(确认强制删除), progress(查询迁移进度)
 * 协议对齐前端 storeRemove/storeRmProgress/storeRemoveNow:
 *  - 有文件且 action=remove 未带 done: 返回 info:100110 供前端确认;
 *  - action=move: 文件迁移至默认存储(R2)后删除存储记录; 失败返回 info:100111;
 *  - progress=1: 返回 {code:true, data:进度, info:"0"|"1"} (info=1 表示结束)。
 */
adminApi.all("/storage/remove", async (c) => {
  const q = await allParams(c);
  const id = parseInt(String(q.id || "0"), 10);
  const action = String(q.action || "remove") === "move" ? "move" : "remove";
  if (!id) return c.json(fail("explorer.error"));

  // 1) 迁移进度查询 (迁移完成后存储记录已删除, 进度仍需可查, 置于记录检查之前)
  if (q.progress !== undefined && q.progress !== "") {
    const p = await readStorageProgress(c, id);
    if (!p) return c.json({ code: true, data: null });
    if (p.status === "done") return c.json({ code: true, data: p, info: "1" });
    if (p.status === "error") return c.json({ code: true, data: { ...p }, info: "1" });
    return c.json({ code: true, data: p, info: "0" });
  }

  const item = await getIoSourceById(c.env.DB, id);
  if (!item) return c.json(fail("explorer.error"));
  if (parseInt(String(item.system ?? "0"), 10) === 1 || parseInt(String(item.is_default ?? "0"), 10) === 1) {
    return c.json(fail("系统默认存储不可删除"));
  }

  // 2) 外部存储文件统计 (系统存储走 R2 无外部对象)
  let cfg: Record<string, any> = {};
  try { cfg = JSON.parse(String(item.config || "{}")); } catch { cfg = {}; }
  const client = ioClientFromConfig(String(item.driver || ""), cfg);
  const base = String(cfg.basePath || "").replace(/^\/+|\/+$/g, "");
  const prefix = base ? base + "/" : "";
  const doneFlag = String(q.done ?? "") === "1";

  let files: { key: string; size: number }[] = [];
  let sizeTotal = 0;
  let listFailed = false;
  if (client) {
    try {
      files = await client.listAll(prefix);
      sizeTotal = files.reduce((acc, f) => acc + (Number(f.size) || 0), 0);
    } catch {
      listFailed = true;
    }
  }

  // 无法连接: move 直接失败; remove 需前端确认后强制删除
  if (!client || listFailed) {
    if (action === "move") return c.json(fail("admin.storage.moveErr"));
    if (!doneFlag) return c.json({ code: false, data: t("admin.storage.ifRmErrNow"), info: 100110 });
    await c.env.DB.prepare("DELETE FROM io_source WHERE id = ?").bind(id).run();
    return c.json(ok("explorer.success"));
  }

  // 无文件: 直接删除存储记录
  if (files.length === 0) {
    await c.env.DB.prepare("DELETE FROM io_source WHERE id = ?").bind(id).run();
    return c.json(ok("explorer.success"));
  }

  // 3) action=remove: 有文件需确认 (100110), done=1 后删除外部对象与记录
  if (action === "remove") {
    if (!doneFlag) {
      const msg = t("admin.storage.ifDelWithFile").replace("[1]", String(files.length));
      return c.json({ code: false, data: msg, info: 100110 });
    }
    try { await client.deleteDir(prefix); } catch { /* 个别删除失败忽略 */ }
    await c.env.DB.prepare("DELETE FROM io_source WHERE id = ?").bind(id).run();
    return c.json(ok("explorer.success"));
  }

  // 4) action=move: 迁移到默认存储 (R2 bucket FILES), 同 key 落盘, 成功后删除源对象与记录
  const prog: Record<string, any> = {
    status: "running", total: files.length, done: 0,
    sizeTotal, sizeFinished: 0, currentFileName: "", taskPercent: 0,
  };
  await writeStorageProgress(c, id, prog);
  let errCnt = 0;
  for (const f of files) {
    prog.currentFileName = f.key;
    try {
      const g = await client.get(f.key);
      const buf = await new Response(g.body).arrayBuffer();
      await c.env.FILES.put(f.key, buf, { httpMetadata: { contentType: g.contentType || undefined } });
      await client.delete(f.key).catch(() => {});
      prog.done = Number(prog.done) + 1;
      prog.sizeFinished = Number(prog.sizeFinished) + (Number(f.size) || buf.byteLength);
    } catch {
      errCnt++;
    }
    prog.taskPercent = files.length ? Math.round((Number(prog.done) / files.length) * 100) : 100;
    await writeStorageProgress(c, id, prog);
  }
  if (errCnt > 0) {
    prog.status = "error";
    prog.error = String(t("admin.storage.errMoveCnt")).replace("%s", String(errCnt)) + "; " + String(t("admin.storage.tryOrRmNow"));
    await writeStorageProgress(c, id, prog);
    return c.json({ code: false, data: prog.error, info: 100111 });
  }
  prog.status = "done";
  prog.taskPercent = 100;
  await writeStorageProgress(c, id, prog);
  await c.env.DB.prepare("DELETE FROM io_source WHERE id = ?").bind(id).run();
  return c.json(ok("explorer.success"));
});

// ============ admin/member ============

/**
 * 用户列表 - admin/member/get
 * 参数: groupID(1=全部), fields, status, requestFromType
 * 返回 {list, pageInfo}; list 项含 userID/name/nickName/avatar/roleID/sizeUse/sizeMax/groupInfo/status
 */
adminApi.all("/member/get", async (c) => {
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

/**
 * 用户信息 - admin/member/getByID
 */
adminApi.all("/member/getByID", async (c) => {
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

/**
 * 搜索用户 - admin/member/search
 * 参数: words, status, parentGroup(可选)
 */
adminApi.all("/member/search", async (c) => {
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

/**
 * 解析 groupInfo JSON: 前端提交 {"groupID":"authID"} 或 {"groupID":{authID:xx}}
 */
function parseGroupInfo(raw: string): Record<string, any> {
  try {
    const obj = JSON.parse(raw || "{}");
    if (obj && typeof obj === "object" && !Array.isArray(obj)) return obj;
  } catch { /* ignore */ }
  return {};
}

/** 将用户分配到指定部门(先清空再写入), 对齐 001 userGroupSet */
async function userGroupSet(c: any, userID: number, groupInfo: Record<string, any>, defaultAuth = 3) {
  const target = Object.keys(groupInfo).length ? groupInfo : { "1": defaultAuth };
  await c.env.DB.prepare("DELETE FROM user_groups WHERE user_id = ?").bind(userID).run();
  for (const [gid, auth] of Object.entries(target)) {
    const groupID = parseInt(gid, 10);
    if (!groupID) continue;
    const rawAuth = auth && typeof auth === "object" && "authID" in auth ? auth.authID : auth;
    let authID = parseInt(String(rawAuth ?? 0), 10) || 0;
    if (!authID) authID = defaultAuth;
    await c.env.DB.prepare(
      "INSERT INTO user_groups (user_id, group_id, authID, sort) VALUES (?, ?, ?, 0)"
    ).bind(userID, groupID, authID).run();
  }
}

// 编辑成员前置权限检查 (001 adminMember::authCheck: 内置超级管理员/系统管理员角色不可被编辑)
adminApi.all("/member/authCheck", async (c) => {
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

/**
 * 添加用户 - admin/member/add
 * 参数: name, nickName, password(salt), roleID, sizeMax, email, phone, sex, status, groupInfo(json)
 * 001: userAdd -> userGroupSet -> show_json(success, true, userID)
 */
adminApi.all("/member/add", async (c) => {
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

/**
 * 编辑用户 - admin/member/edit
 * 参数: userID, name/nickName/password/roleID/sizeMax/email/phone/sex/status/groupInfo(可选)
 * 001: userEdit -> userGroupSet -> show_json(success, true, userID)
 */
adminApi.all("/member/edit", async (c) => {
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

/**
 * 禁/启用用户 - admin/member/status
 */
adminApi.all("/member/status", async (c) => {
  const filtered = await userGroupFilter(c, "admin.member.status", await allParams(c));
  if (filtered.deny) return c.json(filtered.deny);
  const q = filtered.params;
  const userID = parseInt(q.userID || "0", 10);
  if (!userID) return c.json(fail("explorer.error"));
  const status = q.status === "1" ? 1 : 0;
  await c.env.DB.prepare("UPDATE users SET status = ? WHERE id = ?").bind(status, userID).run();
  return c.json(ok("explorer.success"));
});

/**
 * 删除用户 - admin/member/remove
 * 参数: userID(逗号分隔)
 */
adminApi.all("/member/remove", async (c) => {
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

/**
 * 用户加入部门 - admin/member/addGroup
 */
adminApi.all("/member/addGroup", async (c) => {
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

/**
 * 用户移出部门 - admin/member/removeGroup
 */
adminApi.all("/member/removeGroup", async (c) => {
  const filtered = await userGroupFilter(c, "admin.member.removegroup", await allParams(c));
  if (filtered.deny) return c.json(filtered.deny);
  const q = filtered.params;
  const userID = parseInt(q.userID || "0", 10);
  const groupID = parseInt(q.groupID || "0", 10);
  if (!userID || !groupID) return c.json(fail("explorer.error"));
  await c.env.DB.prepare("DELETE FROM user_groups WHERE user_id = ? AND group_id = ?").bind(userID, groupID).run();
  return c.json(ok("explorer.success"));
});

/**
 * 用户部门迁移 - admin/member/switchGroup
 */
adminApi.all("/member/switchGroup", async (c) => {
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

/**
 * 用户元信息 - admin/member/metaInfo
 */
adminApi.all("/member/metaInfo", async (c) => {
  return c.json(ok({}));
});

async function memberListByGroup(c: any, groupID: number, statusFilter: string | null) {
  let result: any;
  if (!groupID || groupID === 0) {
    result = await c.env.DB.prepare(
      `SELECT * FROM users ${statusFilter !== null ? "WHERE status = ?" : ""} ORDER BY id ASC LIMIT 500`
    ).bind(...(statusFilter !== null ? [statusFilter] : [])).all();
  } else {
    result = await c.env.DB.prepare(
      `SELECT u.* FROM users u
       JOIN user_groups ug ON u.id = ug.user_id
       WHERE ug.group_id = ?
       ${statusFilter !== null ? "AND u.status = ?" : ""}
       GROUP BY u.id ORDER BY u.id ASC LIMIT 500`
    ).bind(groupID, ...(statusFilter !== null ? [statusFilter] : [])).all();
  }
  const stats = await scanBucketStats(c.env.FILES);
  const list: any[] = [];
  for (const u of result.results as any[]) {
    list.push(await buildMemberItem(c, u, stats.perUser[u.username]?.size || 0));
  }
  return { list, pageInfo: {} };
}

async function buildMemberItem(c: any, u: any, usedSize = 0) {
  const groups = await c.env.DB.prepare(
    `SELECT g.id AS groupID, g.name AS groupName, ug.authID
     FROM user_groups ug JOIN groups g ON ug.group_id = g.id
     WHERE ug.user_id = ? ORDER BY g.sort ASC, g.id ASC`
  ).bind(u.id as number).all();
  const groupInfo: any[] = [];
  for (const grp of groups.results as any[]) {
    // 001: user_groups.authID 指向 auths 表 (部门权限组), 非 roles
    const auth = await c.env.DB.prepare("SELECT * FROM auths WHERE id = ?").bind(grp.authID ?? 0).first();
    groupInfo.push({
      groupID: grp.groupID,
      groupName: grp.groupName,
      authID: grp.authID ?? 0,
      auth: auth
        ? { label: (auth as any).label || "", name: (auth as any).name || "" }
        : { label: "", name: "" },
    });
  }
  return {
    userID: u.id,
    name: u.username,
    nickName: u.nickname || u.username,
    email: u.email || "",
    phone: u.phone || "",
    avatar: u.avatar || "",
    sex: u.sex ?? 1,
    roleID: u.roleID || (u.role === "admin" ? 1 : 3),
    roleName: u.role,
    status: u.status ?? 1,
    sizeMax: u.size_max || 0,
    sizeUse: usedSize,
    groupInfo,
    sourceInfo: [],
    lastLogin: u.last_login || 0,
  };
}

// ============ admin/role ============

/**
 * 角色列表 - admin/role/get
 * 返回数组, 每项含 id/name/label/display/sort/administrator/auth
 */
adminApi.all("/role/get", async (c) => {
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

/** 将 role 表单提交的 auth/ignoreFileSize/desc 落库, auth 为逗号分隔权限点 */
function roleFields(q: Record<string, string>) {
  const auth = (q.auth || "").split(",").map((s) => s.trim()).filter(Boolean).join(",");
  const extra = JSON.stringify({
    desc: q.desc || "",
    ignoreFileSize: q.ignoreFileSize || "0",
  });
  return { auth, extra };
}

/**
 * 添加角色 - admin/role/add
 * 参数: name, label, display, ignoreFileSize, desc, auth(逗号分隔权限点)
 * 001: adminRole add -> show_json(success, true, id)
 */
adminApi.all("/role/add", async (c) => {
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

/**
 * 编辑角色 - admin/role/edit
 * 参数: id, name, label, display, ignoreFileSize, desc, auth
 */
adminApi.all("/role/edit", async (c) => {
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

/**
 * 删除角色 - admin/role/remove
 * 参数: id
 */
adminApi.all("/role/remove", async (c) => {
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

/**
 * 角色排序 - admin/role/sort
 * 参数: ids(逗号分隔)
 */
adminApi.all("/role/sort", async (c) => {
  const q = await allParams(c);
  const ids = (q.ids || "").split(",").filter((x) => /^\d+$/.test(x)).map(Number);
  for (let i = 0; i < ids.length; i++) {
    await c.env.DB.prepare("UPDATE roles SET sort = ? WHERE id = ?").bind(i, ids[i]).run();
  }
  return c.json(ok("explorer.success"));
});

// ============ admin/job ============

/**
 * 职位列表 - admin/job/get
 * 001: adminJob get -> listData()
 */
adminApi.all("/job/get", async (c) => {
  const result = await c.env.DB.prepare("SELECT * FROM jobs ORDER BY sort ASC, id ASC").all();
  return c.json(ok(result.results));
});

/**
 * 添加职位 - admin/job/add
 * 参数: name(必填), display(默认1)
 */
adminApi.all("/job/add", async (c) => {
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
adminApi.all("/job/edit", async (c) => {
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
adminApi.all("/job/remove", async (c) => {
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
adminApi.all("/job/sort", async (c) => {
  const q = await allParams(c);
  const ids = (q.ids || "").split(",").filter((x) => /^\d+$/.test(x)).map(Number);
  for (let i = 0; i < ids.length; i++) {
    await c.env.DB.prepare("UPDATE jobs SET sort = ? WHERE id = ?").bind(i, ids[i]).run();
  }
  return c.json(ok("explorer.success"));
});

// ============ admin/auth ============

/**
 * 权限组列表 - admin/auth/get
 * 001: adminAuth get -> listData(); 权限组 auth 为位掩码(show:1,view:2,download:4,upload:8,edit:16,remove:32,share:64,comment:128,event:256,root:33554432)
 */
adminApi.all("/auth/get", async (c) => {
  const result = await c.env.DB.prepare("SELECT * FROM auths ORDER BY sort ASC, id ASC").all();
  return c.json(ok(result.results));
});

/**
 * 添加权限组 - admin/auth/add
 * 参数: name(必填), label, display(默认0), auth(位掩码, 默认0)
 * 001: auth add -> model->add($data)
 */
adminApi.all("/auth/add", async (c) => {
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

/**
 * 编辑权限组 - admin/auth/edit
 * 参数: id(必填), name/label/display/auth(可选)
 */
adminApi.all("/auth/edit", async (c) => {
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

/**
 * 删除权限组 - admin/auth/remove
 * 参数: id, force(1=强制删除, 跳过使用检查)
 * 001: 检查 SourceAuth.authID 与 user_group.authID 使用情况, 提示 admin.auth.delErrTips
 */
adminApi.all("/auth/remove", async (c) => {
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

/**
 * 权限组排序 - admin/auth/sort
 * 参数: ids(逗号分隔)
 */
adminApi.all("/auth/sort", async (c) => {
  const q = await allParams(c);
  const ids = (q.ids || "").split(",").filter((x) => /^\d+$/.test(x)).map(Number);
  for (let i = 0; i < ids.length; i++) {
    await c.env.DB.prepare("UPDATE auths SET sort = ? WHERE id = ?").bind(i, ids[i]).run();
  }
  return c.json(ok("explorer.success"));
});

// ============ admin/analysis (首页数据看板) ============

function isoToUnix(iso: string | null | undefined): number {
  if (!iso) return 0;
  const t = new Date(iso.replace(" ", "T") + "Z").getTime();
  return Number.isNaN(t) ? 0 : Math.floor(t / 1000);
}

async function countWhere(db: D1Database, table: string, where: string, args: any[] = []): Promise<number> {
  const row = await db.prepare(`SELECT COUNT(*) AS c FROM ${table} ${where}`).bind(...args).first<{ c: number }>();
  return row?.c ?? 0;
}

/** 按扩展名分类文件类型(与 explorer kodFileType 一致) */
function analysisFileType(name: string): string {
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  const image = "jpg,jpeg,png,gif,bmp,ico,svg,webp,tif,tiff,cdr,svgz,xbm,eps,pjepg,heic,raw,psd,ai".split(",");
  const doc = "txt,md,pdf,ofd,doc,docx,xls,xlsx,ppt,pptx,xps,pps,ppsx,ods,odt,odp,docm,dot,dotm,xlsb,xlsm,mht,djvu,wps,dpt,csv,et,ett,pages,numbers,key,dotx,vsd,vsdx,mpp".split(",");
  const music = "mp3,wav,wma,m4a,ogg,omf,amr,aa3,flac,aac,cda,aif,aiff,mid,ra,ape".split(",");
  const movie = "mp4,flv,rm,rmvb,avi,mkv,mov,f4v,mpeg,mpg,vob,wmv,ogv,webm,3gp,mts,m2ts,m4v,mpe,3g2,asf,dat,asx,wvx,mpa".split(",");
  const zip = "zip,gz,rar,iso,tar,7z,ar,bz,bz2,xz,arj".split(",");
  if (image.includes(ext)) return "image";
  if (doc.includes(ext)) return "doc";
  if (music.includes(ext)) return "music";
  if (movie.includes(ext)) return "movie";
  if (zip.includes(ext)) return "zip";
  return "others";
}

const ANALYSIS_TYPE_TITLES: Record<string, string> = {
  image: "图片",
  doc: "文档",
  music: "音乐",
  movie: "视频",
  zip: "压缩包",
  others: "其他",
};

/** R2 全量扫描统计: 总大小/总数/今日新增/按用户(username)汇总 */
const bucketStatsCache = new Map<string, { data: { totalSize: number; totalCnt: number; todaySize: number; perUser: Record<string, { size: number; cnt: number }> }; ts: number }>();
const BUCKET_STATS_TTL_MS = 10_000;

async function scanBucketStats(bucket: R2Bucket) {
  const cacheKey = "bucket";
  const hit = bucketStatsCache.get(cacheKey);
  if (hit && Date.now() - hit.ts < BUCKET_STATS_TTL_MS) return hit.data;
  let totalSize = 0;
  let totalCnt = 0;
  let todaySize = 0;
  const perUser: Record<string, { size: number; cnt: number }> = {};
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  let cursor: string | undefined;
  try {
    do {
      const listed = await bucket.list({ cursor, limit: 1000 });
      for (const o of listed.objects) {
        const name = (o.key.split("/").pop() || "").toLowerCase();
        if (!name || name.startsWith(".")) continue;
        const owner = o.key.split("/")[0];
        if (!owner) continue;
        totalSize += o.size;
        totalCnt++;
        if (o.uploaded && o.uploaded.getTime() >= todayStart.getTime()) todaySize += o.size;
        if (!perUser[owner]) perUser[owner] = { size: 0, cnt: 0 };
        perUser[owner].size += o.size;
        perUser[owner].cnt++;
      }
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
  } catch {
    // R2 不可用时返回全 0, 不阻塞看板
  }
  const data = { totalSize, totalCnt, todaySize, perUser };
  bucketStatsCache.set(cacheKey, { data, ts: Date.now() });
  return data;
}

/**
 * 统计各部门已用空间: 扫描 __group__/<groupID>/ 前缀按部门聚合。
 * 001 groups.size_use 由文件表统计得出; 此处以 R2 前缀扫描复刻, 供部门树/列表展示。
 */
const groupSizeCache = new Map<string, { data: Record<string, number>; ts: number }>();
async function scanGroupSizes(bucket: R2Bucket): Promise<Record<string, number>> {
  const cacheKey = "group";
  const hit = groupSizeCache.get(cacheKey);
  if (hit && Date.now() - hit.ts < BUCKET_STATS_TTL_MS) return hit.data;
  const sizes: Record<string, number> = {};
  let cursor: string | undefined;
  try {
    do {
      const listed = await bucket.list({ prefix: "__group__/", cursor, limit: 1000 });
      for (const o of listed.objects) {
        const name = (o.key.split("/").pop() || "").toLowerCase();
        if (!name || name.startsWith(".")) continue;
        const gid = o.key.split("/")[1];
        if (!gid) continue;
        sizes[gid] = (sizes[gid] || 0) + o.size;
      }
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
  } catch {
    // R2 不可用时返回空, 前端回退 DB size_use
  }
  groupSizeCache.set(cacheKey, { data: sizes, ts: Date.now() });
  return sizes;
}

/** 扫描指定前缀下对象, 按文件类型分类统计 */
async function scanUserFileTypes(bucket: R2Bucket, prefix: string) {
  const byType: Record<string, { size: number; cnt: number }> = {};
  let cursor: string | undefined;
  try {
    do {
      const listed = await bucket.list({ prefix, cursor, limit: 1000 });
      for (const o of listed.objects) {
        const name = (o.key.split("/").pop() || "").toLowerCase();
        if (!name || name.startsWith(".")) continue;
        const t = analysisFileType(name);
        if (!byType[t]) byType[t] = { size: 0, cnt: 0 };
        byType[t].size += o.size;
        byType[t].cnt++;
      }
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
  } catch {
    // ignore
  }
  return byType;
}

/**
 * 首页统计卡片 - admin/analysis/option
 * type: user | file | access | server
 */
// 计划任务写入统计快照 (001 adminAnalysis::record: regist/store)
adminApi.all("/analysis/record", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const q = await allParams(c);
  const type = String(q.type || "regist");
  if (!["regist", "store"].includes(type)) return c.json(fail("explorer.error"));
  await setSetting(c.env.DB, `analysis_record_${type}`, String(Math.floor(Date.now() / 1000)));
  return c.json(ok("explorer.success"));
});

adminApi.all("/analysis/option", async (c) => {
  const q = await allParams(c);
  const type = q.type || "user";
  const DB = c.env.DB;

  if (type === "user") {
    const total = await countWhere(DB, "users", "");
    const active = await countWhere(DB, "users", "WHERE status = 1");
    const disable = await countWhere(DB, "users", "WHERE status = 0");
    const login = await countWhere(DB, "users", "WHERE last_login > 0");
    return c.json(ok({ total, active, disable, login, online: 0 }));
  }

  if (type === "file") {
    const stats = await scanBucketStats(c.env.FILES);
    return c.json(ok({
      sizeTotal: stats.totalSize,
      sizeActual: stats.totalSize,
      sizeSave: 0,
      cntTotal: stats.totalCnt,
      sizeToday: stats.todaySize,
    }));
  }

  if (type === "access") {
    const rows = await DB.prepare(
      "SELECT action, COUNT(*) AS c FROM audit_logs WHERE action IN ('upload','delete','fileSave','editorSave','download') GROUP BY action"
    ).all();
    const cnt: Record<string, number> = { upload: 0, down: 0, remove: 0, edit: 0 };
    for (const r of rows.results as any[]) {
      if (r.action === "upload") cnt.upload = r.c;
      else if (r.action === "delete") cnt.remove = r.c;
      else if (r.action === "download") cnt.down = r.c;
      else if (r.action === "fileSave" || r.action === "editorSave") cnt.edit += r.c;
    }
    const totalRow = await DB.prepare("SELECT COUNT(*) AS c FROM audit_logs").first<{ c: number }>();
    const userRow = await DB.prepare("SELECT COUNT(DISTINCT user_id) AS c FROM audit_logs WHERE user_id IS NOT NULL").first<{ c: number }>();
    return c.json(ok({ ...cnt, total: totalRow?.c ?? 0, user: userRow?.c ?? 0 }));
  }

  if (type === "server") {
    const stats = await scanBucketStats(c.env.FILES);
    return c.json(ok({
      diskSizeUse: stats.totalSize,
      diskSizeMax: 0,
      systemSizeUse: 0,
      systemSizeMax: 0,
      phpBit: 64,
      php: "PHP/8.2",
      cache: "Redis",
      score: 100,
      web: "Nginx/1.24",
      db: "MySQL/8.0",
      serverName: "localhost",
    }));
  }

  return c.json(ok(null));
});

/**
 * 空间占比/文件类型图 - admin/analysis/chart
 * 无参数: 返回 sizeUser/sizeGroup/sizeTotal
 * 带 userID/groupID: 返回 fileTypeAll + 各类型 {title,size}
 */
adminApi.all("/analysis/chart", async (c) => {
  const q = await allParams(c);

  if (q.userID || q.groupID) {
    let prefix: string | undefined;
    if (q.userID) {
      const user = await c.env.DB.prepare("SELECT username FROM users WHERE id = ?").bind(parseInt(q.userID, 10)).first<{ username: string }>();
      if (user) prefix = `${user.username}/`;
      else return c.json(ok({ fileTypeAll: { size: 0, count: 0 }, others: { title: "其他", size: 0 } }));
    } else {
      prefix = `__group__/${parseInt(q.groupID, 10)}/`;
    }
    const byType = await scanUserFileTypes(c.env.FILES, prefix);
    let totalSize = 0;
    const data: Record<string, any> = {};
    for (const t of ["image", "doc", "music", "movie", "zip", "others"]) {
      const v = byType[t] || { size: 0, cnt: 0 };
      totalSize += v.size;
      data[t] = { title: ANALYSIS_TYPE_TITLES[t], size: v.size };
    }
    return c.json(ok({ fileTypeAll: { size: totalSize, count: 0 }, ...data }));
  }

  const stats = await scanBucketStats(c.env.FILES);
  const sizeGroup = stats.perUser["__group__"]?.size || 0;
  const sizeUser = stats.totalSize - sizeGroup;
  return c.json(ok({ sizeUser, sizeGroup, sizeTotal: stats.totalSize }));
});

/**
 * 趋势图 - admin/analysis/trend
 * type: user(用户增长, date*cnt) | store(空间增长, date*size); time: day|week|month|year
 */
adminApi.all("/analysis/trend", async (c) => {
  const q = await allParams(c);
  const type = q.type || "user";
  const days = q.time === "day" ? 1 : q.time === "month" ? 30 : q.time === "year" ? 365 : 7;
  const since = new Date(Date.now() - days * 86400 * 1000);

  if (type === "store") {
    const stats = await scanBucketStats(c.env.FILES);
    const today = new Date().toISOString().slice(0, 10);
    const daysList: any[] = [];
    for (let i = days - 1; i >= 0; i--) {
      const dt = new Date(Date.now() - i * 86400 * 1000);
      daysList.push({ date: dt.toISOString().slice(0, 10), size: 0, title: "空间占用" });
    }
    daysList[daysList.length - 1].size = stats.totalSize;
    return c.json(ok(daysList));
  }

  // 用户趋势: 注册(created_at) + 登录(last_login)
  const regRows = await c.env.DB.prepare(
    "SELECT substr(created_at, 1, 10) AS d, COUNT(*) AS c FROM users WHERE created_at >= ? GROUP BY d"
  ).bind(since.toISOString()).all();
  const loginRows = await c.env.DB.prepare(
    "SELECT datetime(last_login, 'unixepoch') AS d, COUNT(*) AS c FROM users WHERE last_login > ? GROUP BY d"
  ).bind(Math.floor(since.getTime() / 1000)).all();
  const regMap: Record<string, number> = {};
  const loginMap: Record<string, number> = {};
  for (const r of regRows.results as any[]) regMap[r.d] = r.c;
  for (const r of loginRows.results as any[]) loginMap[(r.d || "").slice(0, 10)] = r.c;

  const out: any[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const key = new Date(Date.now() - i * 86400 * 1000).toISOString().slice(0, 10);
    out.push({ date: key, cnt: regMap[key] || 0, title: "用户注册" });
  }
  for (let i = days - 1; i >= 0; i--) {
    const key = new Date(Date.now() - i * 86400 * 1000).toISOString().slice(0, 10);
    out.push({ date: key, cnt: loginMap[key] || 0, title: "用户登录" });
  }
  return c.json(ok(out));
});

/**
 * 首页表格 - admin/analysis/table
 * type: user(用户空间) | group(部门空间)
 */
adminApi.all("/analysis/table", async (c) => {
  const q = await allParams(c);
  const type = q.type || "user";

  if (type === "group") {
    const result = await c.env.DB.prepare("SELECT * FROM groups ORDER BY sort ASC, id ASC").all();
    // 按 R2 `__group__/{id}/` 前缀聚合各部门空间实际占用
    const groupSizes = await scanGroupSizes(c.env.FILES);
    const list = (result.results as any[]).map((g) => ({
      groupID: g.id,
      name: g.name,
      groupPath: g.parent_level || `,${g.id},`,
      sizeUse: groupSizes[g.id] ?? (g.size_use || 0),
      sizeMax: g.size_max || 0,
      createTime: isoToUnix(g.created_at),
    }));
    return c.json(ok({ list, pageInfo: { page: 1, pageNum: list.length, total: list.length } }));
  }

  const stats = await scanBucketStats(c.env.FILES);
  const result = await c.env.DB.prepare(
    "SELECT id, username, nickname, avatar, last_login, created_at FROM users ORDER BY last_login DESC, id ASC LIMIT 500"
  ).all();
  const list = (result.results as any[]).map((u) => ({
    userID: u.id,
    name: u.username,
    nickName: u.nickname || u.username,
    avatar: u.avatar || "",
    sizeUse: stats.perUser[u.username]?.size || 0,
    lastLogin: u.last_login || 0,
    createTime: isoToUnix(u.created_at),
  }));
  return c.json(ok({ list, pageInfo: { page: 1, pageNum: list.length, total: list.length } }));
});

// ============ admin/setting ============

/**
 * 服务器信息 - admin/setting/server
 * 系统服务页(admin/server/index)通过该地址取数(前端 URL 表 server -> admin/setting/server):
 *   action=get         -> { base, cache, db }                     (001 adminServer::get)
 *   action=get&state=1 -> { cpu, memory, server, default, time }  (001 adminServer::getSrvState)
 */
adminApi.all("/setting/server", async (c) => {
  const query = await allParams(c);
  // 图表 5s 轮询: 只返回 CPU/内存等状态, 不要触发数据库统计
  if (String(query.state || "") === "1") return c.json(ok(await srvStateData(c)));
  // 缓存/数据库配置保存(前端同 URL 提交 action=save), 001 语义见 adminServer::save
  if (String(query.action || "") === "save") {
    const tab = String(query.tab || "");
    if (tab === "db" || query.db_dsn || query.db_type) {
      const dbType = String(query.db_dsn || query.db_type || "sqlite");
      return c.json(dbType === "sqlite" ? fail("admin.setting.dbNeedOthers") : fail("common.env.invalidExt"));
    }
    const checking = query.check === "1" || query.check === "true";
    const type = checking ? String(query.type || "") : String(query.cacheType || "");
    if (type && type !== "file" && type !== "save") {
      return c.json(fail(checking ? "admin.install.cacheError" : "common.env.invalidExt"));
    }
    return c.json(ok("explorer.success"));
  }
  return c.json(ok(await srvGetData(c)));
});

/**
 * 系统设置读取 - admin/setting/get
 * settings.value 存 JSON 字符串(对象/数组/数字/布尔)或原始字符串, 读取时按 JSON 优先解析
 */
adminApi.all("/setting/get", async (c) => {
  const rows = await c.env.DB.prepare("SELECT key, value FROM settings").all();
  const map: Record<string, any> = {};
  for (const r of rows.results as any[]) {
    // sourceSecretList 等"JSON 字符串"型配置保持字符串 (001 SystemOption 语义)
    map[r.key] = parseSettingValue(r.key, r.value);
  }
  // 时区: 未显式配置时回填生效值, 便于管理端/接口看到当前实际使用的时区
  if (map.timezone === undefined) map.timezone = (await getTimezone(c.env, c.env.DB)) || DEFAULT_TIMEZONE;
  return c.json(ok(map));
});

/**
 * 系统设置保存 - admin/setting/set (前端 saveConfig)
 * 参数: data=<json 字符串, 包含全部设置项>
 * 001: json_decode(data) -> SystemOption->set($data) -> show_json(success)
 */
adminApi.all("/setting/set", async (c) => {
  const query = await allParams(c);
  const raw = query.data || "";
  let obj: Record<string, any>;
  try {
    obj = JSON.parse(raw);
  } catch {
    return c.json(fail("explorer.error"));
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return c.json(fail("explorer.error"));
  }
  // 时区支持 IANA 名(Asia/Shanghai)或 UTC 偏移小时(8 / +8 / -5 / 5.5), 非法值直接拒绝
  if (obj.timezone !== undefined) {
    const tz = String(obj.timezone).trim();
    if (tz && !isValidTimezone(tz)) {
      return c.json(
        fail("时区格式不正确: 请填写 IANA 时区名(如 Asia/Shanghai) 或 UTC 偏移小时(如 8、+8、-5)")
      );
    }
  }
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    const value = normalizeSettingValue(k, v);
    // 前端 table 组件在密级列表为空时会提交字符串 "null"; 保留旧值, 避免误清空已配置密级
    if (k === "sourceSecretList" && (value === "null" || value === "")) continue;
    await setSetting(c.env.DB, k, value);
  }
  // 设置保存后同步内置计划任务 (001 backup::taskInit / storage::taskInit)
  await syncBackupTasks(c.env).catch(() => {});
  await syncRecycleTask(c.env).catch(() => {});
  return c.json(ok("explorer.success"));
});

// 测试邮件发送 (001 adminSetting::mailTest; worker 无 SMTP 发送能力, 返回提示)
adminApi.all("/setting/mailTest", async (c) => {
  return c.json(fail("邮件服务未配置, 暂不支持测试发送"));
});

// 添加菜单 (001 adminSetting::addMenu: 原版为返回入参的空操作)
adminApi.all("/setting/addMenu", async (c) => {
  return c.json(ok("explorer.success"));
});

// 清空缓存 (001 adminSetting::clearCache: 清理过期 plugin_cache / verify_code / task_result)
// 001 还会清理临时目录(打包下载 zipView)、缩略图缓存、上传分片临时文件、插件目录空目录;
// 本项目无服务端缩略图缓存(image/video 无对象可清), 打包临时 zip 与上传分片存放在 R2 临时前缀, 一并清理。
adminApi.all("/setting/clearCache", async (c) => {
  const q = await allParams(c);
  const type = String(q.type || "");
  const now = Math.floor(Date.now() / 1000);
  if (!type || type === "plugin") {
    await c.env.DB.prepare("DELETE FROM plugin_cache WHERE expire_at > 0 AND expire_at < ?").bind(now).run();
  }
  if (!type || type === "verifyCode") {
    await c.env.DB.prepare("DELETE FROM verify_code WHERE time > 0 AND time < ?").bind(now).run();
  }
  if (!type || type === "taskResult") {
    await c.env.DB.prepare("DELETE FROM task_result WHERE expire_at > 0 AND expire_at < ?").bind(now).run();
  }
  // 临时文件: 打包下载 zip (.temp/archive_*.zip) + 上传分片 (.upload_tmp/)
  if (!type || type === "plugin") {
    await purgeTempFiles(c.env.FILES).catch(() => 0);
  }
  return c.json(ok("explorer.success"));
});

// MySQL 转 mb4 编码 (001 adminSetting::updateMysqlCharset: D1/SQLite 天然 UTF-8, 直接成功)
adminApi.all("/setting/updateMysqlCharset", async (c) => {
  return c.json(ok("explorer.success"));
});

// ============ admin/log ============

/** audit_logs.action → MbesBox 标准操作类型 + 中文标题 */
const LOG_ACTION_MAP: Record<string, { type: string; title: string }> = {
  mkdir: { type: "explorer.index.mkdir", title: "新建文件夹" },
  mkfile: { type: "explorer.index.mkfile", title: "新建文件" },
  rename: { type: "explorer.index.pathRename", title: "重命名" },
  delete: { type: "explorer.index.pathDelete", title: "删除" },
  fileSave: { type: "explorer.editor.fileSave", title: "保存文件" },
  editorSave: { type: "explorer.editor.fileSave", title: "保存文件" },
  upload: { type: "explorer.upload.fileUpload", title: "上传文件" },
  "fav.add": { type: "explorer.fav.add", title: "添加收藏" },
  "fav.del": { type: "explorer.fav.del", title: "取消收藏" },
  login: { type: "user.index.loginSubmit", title: "登录" },
  "user.index.loginSubmit": { type: "user.index.loginSubmit", title: "登录" },
  "user.setUserInfo": { type: "user.setting", title: "修改资料" },
  "user.findPassword": { type: "user.setting", title: "重置密码" },
  "user.setHeadImage": { type: "user.setting", title: "修改头像" },
  "user.uploadHeadImage": { type: "user.setting", title: "上传头像" },
  "user.regist": { type: "user.regist", title: "注册" },
  "user.index.logout": { type: "user.index.logout", title: "退出登录" },
  // 文件预览 (仅 fileViewLog=1 时在 typeList 中展示, 对应 001 admin/log::typeListAll)
  "file.view": { type: "file.view", title: "文件预览" },
  // 历史版本操作
  "explorer.history.remove": { type: "explorer.history.remove", title: "删除历史版本" },
  "explorer.history.rollback": { type: "explorer.history.rollback", title: "回滚历史版本" },
  "explorer.history.clear": { type: "explorer.history.clear", title: "清空历史版本" },
  // 后台管理操作 (全局 Hook 自动记录)
  "admin.group.add": { type: "admin.group.add", title: "新建部门" },
  "admin.group.edit": { type: "admin.group.edit", title: "编辑部门" },
  "admin.group.remove": { type: "admin.group.remove", title: "删除部门" },
  "admin.member.add": { type: "admin.member.add", title: "新建用户" },
  "admin.member.edit": { type: "admin.member.edit", title: "编辑用户" },
  "admin.member.remove": { type: "admin.member.remove", title: "删除用户" },
  "admin.role.add": { type: "admin.role.add", title: "新建角色" },
  "admin.role.edit": { type: "admin.role.edit", title: "编辑角色" },
  "admin.role.remove": { type: "admin.role.remove", title: "删除角色" },
  "admin.auth.add": { type: "admin.auth.add", title: "新建权限" },
  "admin.auth.edit": { type: "admin.auth.edit", title: "编辑权限" },
  "admin.auth.remove": { type: "admin.auth.remove", title: "删除权限" },
  "admin.storage.add": { type: "admin.storage.add", title: "添加存储" },
  "admin.storage.edit": { type: "admin.storage.edit", title: "编辑存储" },
  "admin.storage.remove": { type: "admin.storage.remove", title: "删除存储" },
  "admin.share.remove": { type: "admin.share.remove", title: "删除分享" },
  "admin.share.status": { type: "admin.share.status", title: "修改分享状态" },
  "admin.notice.add": { type: "admin.notice.add", title: "新建公告" },
  "admin.notice.edit": { type: "admin.notice.edit", title: "编辑公告" },
  "admin.notice.remove": { type: "admin.notice.remove", title: "删除公告" },
  "admin.setting.set": { type: "admin.setting.set", title: "修改系统设置" },
  // 其它已埋点动作补齐标题 (避免日志表显示原始 action 字符串)
  download: { type: "explorer.index.fileDownload", title: "下载文件" },
  recycle: { type: "explorer.index.pathDelete", title: "删除" },
  shareFileSave: { type: "explorer.editor.fileSave", title: "保存文件" },
  shareUpload: { type: "explorer.upload.fileUpload", title: "上传文件" },
  shareReport: { type: "explorer.share.report", title: "举报分享" },
  shareMove: { type: "explorer.index.pathCute", title: "移动文件" },
  shareCopy: { type: "explorer.index.pathCopy", title: "复制文件" },
};

/**
 * 操作类型列表 - admin/log/typeList
 * 前端 optgroup 下拉分组：all/file/user/admin
 */
adminApi.all("/log/typeList", async (c) => {
  const list: { id: string; text: string; children: { id: string; text: string }[] }[] = [
    { id: "all", text: "全部", children: [] },
    { id: "file", text: "文件操作", children: [] },
    { id: "user", text: "用户操作", children: [] },
    { id: "admin", text: "管理操作", children: [] },
  ];
  // 001 admin/log::typeListAll: file.view 仅在 fileViewLog=1 时展示
  const fileViewLog = await getSetting(c.env.DB, "fileViewLog");
  for (const [action, m] of Object.entries(LOG_ACTION_MAP)) {
    if (m.type === "file.view" && fileViewLog !== "1") continue;
    const group = m.type.startsWith("explorer.") ? "file" : m.type.startsWith("admin.") ? "admin" : "user";
    const target = list.find((x) => x.id === group)!;
    target.children.push({ id: m.type, text: m.title });
  }
  return c.json(ok(list));
});

/**
 * 操作日志列表 - admin/log/get
 * 参数: page, pageNum, type, userID, path, ip, timeFrom, timeTo
 * 返回 {code:true, data:list, info:pageInfo}
 */
async function auditLogQuery(c: any, q: Record<string, string>) {
  const page = Math.max(1, parseInt(q.page || "1", 10) || 1);
  const pageNum = Math.max(1, parseInt(q.pageNum || "20", 10) || 20);
  const offset = (page - 1) * pageNum;

  const where: string[] = [];
  const args: any[] = [];
  if (q.type) {
    // 支持逗号分隔的合并类型 (如 "explorer.index.fileOut,explorer.index.fileDownload")
    const types = q.type.split(",").map((x) => x.trim()).filter(Boolean);
    const actions = Object.entries(LOG_ACTION_MAP).filter(([, m]) => types.includes(m.type)).map(([a]) => a);
    if (actions.length) {
      where.push(`action IN (${actions.map(() => "?").join(",")})`);
      args.push(...actions);
    }
  }
  if (q.userID) {
    where.push("user_id = ?");
    args.push(parseInt(q.userID, 10) || 0);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

  const totalRow: any = await c.env.DB.prepare(`SELECT COUNT(*) AS total FROM audit_logs ${whereSql}`)
    .bind(...args).first();
  const total = totalRow?.total ?? 0;

  const rows = await c.env.DB.prepare(
    `SELECT id, action, user_id, path, ip, user_agent, detail, created_at FROM audit_logs ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`
  ).bind(...args, pageNum, offset).all();

  const userIds = [...new Set((rows.results as any[]).map((r) => r.user_id).filter(Boolean))];
  const userMap: Record<number, { name: string; nickName: string }> = {};
  if (userIds.length) {
    const users = await c.env.DB.prepare(
      `SELECT id, username, nickname FROM users WHERE id IN (${userIds.map(() => "?").join(",")})`
    ).bind(...userIds).all();
    for (const u of users.results as any[]) {
      userMap[u.id] = { name: u.username, nickName: u.nickname || u.username };
    }
  }

  const list = (rows.results as any[]).map((r) => {
    const m = LOG_ACTION_MAP[r.action] || { type: r.action, title: r.action };
    const userInfo = userMap[r.user_id];
    const ua = r.user_agent || "";
    return {
      id: r.id,
      type: m.type,
      title: m.title,
      desc: { path: r.path || "", type: "folder", ua },
      userID: r.user_id || 0,
      ua,
      userInfo: userInfo
        ? { name: userInfo.name, nickName: userInfo.nickName }
        : { name: "系统" },
      createTime: isoToUnix(r.created_at),
      ip: r.ip || "",
      address: r.ip || "",
    };
  });

  return {
    code: true,
    data: list,
    info: { page, pageNum, total, pageTotal: Math.max(1, Math.ceil(total / pageNum)) },
  };
}

/** 操作日志列表 - admin/log/get (001 admin/log::get) */
adminApi.all("/log/get", async (c) => c.json(await auditLogQuery(c, await allParams(c))));

/**
 * 个人中心-用户文档日志 (001 admin/log::userLog)
 * 参数: userID, page, pageNum
 * 返回 {list, pageInfo}, 条目为 {type, createTime, title, address, ...desc}
 */
adminApi.all("/log/userLog", async (c) => {
  const q = await allParams(c);
  const userID = parseInt(q.userID || "0", 10) || 0;
  const page = Math.max(1, parseInt(q.page || "1", 10) || 1);
  const pageNum = Math.max(1, parseInt(q.pageNum || "20", 10) || 20);
  const offset = (page - 1) * pageNum;

  // 文件操作类型: 001 取 typeListAll 中 file.* + 下载/收藏
  const fileActions = Object.entries(LOG_ACTION_MAP)
    .filter(([, m]) => m.type.startsWith("explorer."))
    .map(([a]) => a);
  const args: any[] = [userID];
  let where = "user_id = ?";
  if (fileActions.length) {
    where += ` AND action IN (${fileActions.map(() => "?").join(",")})`;
    args.push(...fileActions);
  }

  const totalRow = await c.env.DB.prepare(`SELECT COUNT(*) AS total FROM audit_logs WHERE ${where}`)
    .bind(...args).first<{ total: number }>();
  const total = totalRow?.total ?? 0;
  const rows = await c.env.DB.prepare(
    `SELECT action, path, ip, user_agent, detail, created_at FROM audit_logs WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`
  ).bind(...args, pageNum, offset).all();

  const list = (rows.results as any[]).map((r) => {
    const m = LOG_ACTION_MAP[r.action] || { type: r.action, title: r.action };
    let desc: Record<string, any> = {};
    try {
      const parsed = JSON.parse(r.detail || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) desc = parsed;
    } catch {
      desc = {};
    }
    return {
      type: m.type,
      createTime: isoToUnix(r.created_at),
      title: m.title,
      address: r.ip || "",
      ...desc,
    };
  });

  return c.json({
    code: true,
    data: list,
    info: { page, pageNum, total, pageTotal: Math.max(1, Math.ceil(total / pageNum)) },
  });
});

/**
 * 个人中心-用户登录日志 (001 admin/log::userLogLogin)
 * 参数: type, userID (均必填)
 */
adminApi.all("/log/userLogLogin", async (c) => {
  const q = await allParams(c);
  const type = (q.type || "").trim();
  const userID = parseInt(q.userID || "0", 10) || 0;
  if (!type || !userID) return c.json(fail("common.invalidParam"));
  return c.json(await auditLogQuery(c, { ...q, userID: String(userID), type }));
});

/**
 * 登录日志写入 (001 admin/log::loginLog)
 * 仅在登录成功(已登录)时写入, 同一次请求内由调用方保证只执行一次。
 */
adminApi.all("/log/loginLog", async (c) => {
  const user = c.get("currentUser");
  if (!user) return c.json(ok(true));
  const body = await allParams(c);
  const ip = c.req.header("cf-connecting-ip") || c.req.header("x-forwarded-for") || "";
  const ua = c.req.header("user-agent") || "";
  const platform = body.HTTP_X_PLATFORM || c.req.header("HTTP_X_PLATFORM") || "";
  const isWap = platform ? true : /mobile|android|iphone|ipad|ipod|wap/i.test(ua);
  await addAuditLog(
    c.env.DB,
    "user.index.loginSubmit",
    user.id,
    null,
    ip,
    ua,
    JSON.stringify({ is_wap: isWap, ua, ...(platform ? { HTTP_X_PLATFORM: platform } : {}) }),
  ).catch(() => {});
  return c.json(ok(true));
});

// ============ admin/plugin (插件管理) ============
// Mirrors 001 admin/plugin controller: appList / changeStatus / getConfig / setConfig / install / unInstall.
// 无服务器环境无在线商店与物理目录, install 返回内置提示; unInstall 降级为禁用(可逆)。

/** 插件启用时检查必填配置缺失 (mirrors 001 changeStatus needConfig 检测). */
function pluginNeedConfig(pkg: any, config: Record<string, any>): boolean {
  const items = pkg.configItem || {};
  for (const [key, item] of Object.entries<any>(items)) {
    if (!item || typeof item !== "object") continue;
    if (!item.require) continue;
    const hasDefault = item.value !== undefined && item.value !== "" && item.value !== null;
    const hasConfig = config[key] !== undefined && config[key] !== "" && config[key] !== null;
    if (!hasDefault && !hasConfig) return true;
  }
  return false;
}

// 主程序升级 (001 adminPlugin::appUpdate: worker 无法在线升级主程序, 返回提示)
adminApi.all("/plugin/appUpdate", async (c) => {
  return c.json(fail("当前部署环境不支持在线升级主程序"));
});

adminApi.all("/plugin/appList", async (c) => {
  const lang = detectLang(c);
  const data = await buildPluginAppList(c.env.ASSETS, c.env.DB, lang, getStaticHost(c));
  return c.json({ code: true, data });
});

adminApi.all("/plugin/changeStatus", async (c) => {
  const body = await allParams(c);
  const app = body.app;
  const status = Number(body.status) ? 1 : 0;
  if (!app) return c.json(fail("explorer.dataNotFull"));
  const pkg = await resolvePluginPackage(c.env.ASSETS, app, detectLang(c));
  if (!pkg) return c.json(fail("admin.plugin.disabled"));
  if (status === 1) {
    const meta = await getPluginMeta(c.env.DB, app);
    if (pluginNeedConfig(pkg, meta.config)) {
      return c.json({ code: false, data: "needConfig" });
    }
  }
  await setPluginStatus(c.env.DB, app, status);
  const data = await buildPluginAppList(c.env.ASSETS, c.env.DB, detectLang(c), getStaticHost(c));
  return c.json({ code: true, data });
});

adminApi.all("/plugin/getConfig", async (c) => {
  const body = await allParams(c);
  const app = body.app;
  if (!app) return c.json(fail("explorer.dataNotFull"));
  const pkg = await resolvePluginPackage(c.env.ASSETS, app, detectLang(c));
  if (!pkg) return c.json(fail("admin.plugin.disabled"));
  const meta = await getPluginMeta(c.env.DB, app);
  const formData: Record<string, any> = {};
  const userSelectInfo = { type: "mutil", user: "mutil", group: "mutil", role: "mutil" };
  // 配置项 display/desc 等文案多为系统 admin 语言 key(如 admin.plugin.auth),
  // 插件语言包不含这些, 需用系统语言包补充解析残留的 {{LNG['...']}} 占位符
  const sysLang = (await loadLangPack(c.env.ASSETS, detectLang(c))) || {};
  // 通用配置项默认文案(001 生态插件系统内置, 不随插件 package.json 分发):
  // 插件复刻时缺省 display/desc/info 会导致配置页出现"无标题选项", 按 key 补齐
  const commonConfigDefault: Record<string, { display?: string; desc?: string; info?: Record<string, string> }> = {
    pluginAuth: { display: "{{LNG['admin.plugin.auth']}}", desc: "{{LNG['admin.plugin.authDesc']}}" },
    openWith: {
      display: "{{LNG['admin.plugin.openWith']}}",
      info: { dialog: "{{LNG['admin.plugin.openWithDilog']}}", window: "{{LNG['admin.plugin.openWithWindow']}}" },
    },
    fileExt: { display: "{{LNG['admin.plugin.fileExt']}}", desc: "{{LNG['admin.plugin.fileExtDesc']}}" },
    fileSort: { display: "{{LNG['admin.plugin.fileSort']}}", desc: "{{LNG['admin.plugin.fileSortDesc']}}" },
  };
  for (const [key, item] of Object.entries<any>(pkg.configItem || {})) {
    // 字符串项(如 client 插件的 sep001 说明)原样保留, 仅解析 {{LNG['...']}} 占位符
    if (typeof item === "string") {
      formData[key] = resolveLngRaw(item, sysLang);
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const def = commonConfigDefault[key];
    const merged: any = { ...item };
    if (def) {
      if (!merged.display && def.display) merged.display = def.display;
      if (!merged.desc && def.desc) merged.desc = def.desc;
      if (def.info) merged.info = { ...def.info, ...(merged.info || {}) };
    }
    const copy = resolveLngRaw(merged, sysLang);
    if (!["html", "button"].includes(copy.type) && meta.config[key] !== undefined) {
      // 规范化文件扩展名值(去点/小写/去重), 避免 tags 控件回写 ".pdf,.PDF" 脏值
      copy.value = normalizePluginConfig({ [key]: meta.config[key] })[key];
    }
    if (copy.type === "userSelect" && !copy.info) {
      copy.info = userSelectInfo;
    }
    formData[key] = copy;
  }
  // configItem 里可能带 {{pluginHost}} / {{staticPath}} 占位符 (如 formStyle.loadFile 指向
  // 插件自带的配置页脚本 config.js / check.js)。001 在 echoFile 阶段替换, 这里等价处理,
  // 否则前端会拿到字面占位符去加载脚本而 404。
  const staticPath = getStaticHost(c);
  const pluginHost = `${staticPath}plugins/${app}/`;
  const replacePathVars = (v: any): any => {
    if (typeof v === "string") {
      return v
        .split("{{pluginHost}}").join(pluginHost)
        .split("{{pluginPath}}").join(`plugins/${app}/`)
        .split("{{staticPath}}").join(staticPath);
    }
    if (Array.isArray(v)) return v.map(replacePathVars);
    if (v && typeof v === "object") {
      const o: Record<string, any> = {};
      for (const [k, val] of Object.entries(v)) o[k] = replacePathVars(val);
      return o;
    }
    return v;
  };
  const data = replacePathVars(formData);
  // 配置页 loadFile 指向的插件脚本(config.js / check.js)同样受 /static/* 的 immutable
  // 长缓存影响, 追加插件版本号, 否则插件升级后前端仍执行旧脚本。
  const loadFile = (data as any)?.formStyle?.loadFile;
  if (typeof loadFile === "string" && loadFile && !loadFile.includes("?")) {
    (data as any).formStyle.loadFile = `${loadFile}?v=${encodeURIComponent(String(pkg.version || "0"))}`;
  }
  return c.json({ code: true, data });
});

adminApi.all("/plugin/setConfig", async (c) => {
  const body = await allParams(c);
  const app = body.app;
  const raw = body.value;
  if (!app || !raw) return c.json(fail("explorer.dataNotFull"));
  const pkg = await resolvePluginPackage(c.env.ASSETS, app, detectLang(c));
  if (!pkg) return c.json(fail("admin.plugin.disabled"));
  let config: Record<string, any>;
  if (raw === "reset") {
    config = defaultPluginConfig(pkg);
  } else {
    try {
      config = JSON.parse(raw);
    } catch {
      return c.json({ code: false, data: raw });
    }
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      return c.json({ code: false, data: raw });
    }
    config = normalizePluginConfig(config);
  }
  await setPluginConfig(c.env.DB, app, config);
  return c.json({ code: true, data: t("explorer.success") });
});

adminApi.all("/plugin/install", async (c) => {
  const body = await allParams(c);
  const app = body.app;
  const step = body.step || "";
  if (!app || !step) return c.json(fail("explorer.dataNotFull"));
  return c.json({ code: false, data: "内置插件已安装, 在线安装/更新商店功能暂不支持" });
});

// 插件资源随 Worker 一起分发(static/plugins 打进 ASSETS), 没有独立目录可删除,
// 卸载在架构上不成立, 故该接口只返回提示, 不再改动插件状态; 停用请走 changeStatus。
adminApi.all("/plugin/unInstall", async (c) => {
  return c.json(fail("内置插件随程序分发, 不支持卸载; 如需停用请使用「禁用」"));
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
adminApi.all("/notice/get", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const rows = await c.env.DB.prepare("SELECT * FROM notice ORDER BY sort ASC, id ASC").all<Record<string, unknown>>().catch(() => ({ results: [] }));
  return c.json(ok((rows.results || []).map(noticeRow)));
});

// 添加公告
adminApi.all("/notice/add", async (c) => {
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
adminApi.all("/notice/edit", async (c) => {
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
adminApi.all("/notice/remove", async (c) => {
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
adminApi.all("/notice/noticeInfo", async (c) => {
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
adminApi.all("/notice/sort", async (c) => {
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
adminApi.all("/notice/enable", async (c) => {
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
adminApi.all("/notice/noticeGet", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const p = await allParams(c);
  return handleUserNotice(c, user, "get", parseInt(p.id, 10) || 0);
});

adminApi.all("/notice/noticeEdit", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const p = await allParams(c);
  return handleUserNotice(c, user, "edit", parseInt(p.id, 10) || 0);
});

adminApi.all("/notice/noticeRemove", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const p = await allParams(c);
  return handleUserNotice(c, user, "remove", parseInt(p.id, 10) || 0);
});

export { adminApi };
