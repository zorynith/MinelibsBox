/**
 * Admin core helpers (helpers/types/constants extracted from admin-api.ts).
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
import { srvGetData, srvStateData } from "../routes/admin-server-api";
import { allParams } from "../lib/http";
import { ok, fail } from "../lib/admin-http";
import { isoToUnix } from "../lib/time";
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

export type Vars = { currentUser: import("../lib/auth").AuthUser };

export async function shareTargetRecent(c: any, limit = 10): Promise<any[]> {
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

export async function buildGroupItems(c: any, groups: any[]): Promise<any[]> {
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

export async function groupListByID(c: any, ids: number[]): Promise<any[]> {
  if (!ids.length) return [];
  const placeholders = ids.map(() => "?").join(",");
  const result = await c.env.DB.prepare(
    `SELECT * FROM groups WHERE id IN (${placeholders}) ORDER BY sort ASC, id ASC`
  ).bind(...ids).all();
  return buildGroupItems(c, result.results as any[]);
}

export const OBJ_DRIVERS = ["s3", "oss", "cos", "qiniu", "minio", "oos", "uss", "eos", "eds", "obs", "jos", "moss", "nos"];

export const NET_DRIVERS = ["ftp", "webdav"];

export function ioGroupType(driver: string): string {
  const d = String(driver || "").toLowerCase();
  if (d === "local") return "loc";
  if (OBJ_DRIVERS.includes(d)) return "obj";
  if (NET_DRIVERS.includes(d)) return "net";
  return "oth";
}

export function isTrue(v: unknown): number {
  return v === 1 || v === true || String(v) === "1" ? 1 : 0;
}

export const storageUseCache = new Map<string, { size: number; fileNum: number; ts: number }>();

export const r2TotalUsed = scanBucketUsed;

export function maskSecret(config: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...config };
  for (const key of ["secret", "userpass", "password"]) {
    if (typeof out[key] === "string" && out[key]) {
      out[key] = "*".repeat(Math.min(out[key].length, 20));
    }
  }
  return out;
}

export const storageProgressKey = (id: number) => `storageRemoveProgress_${id}`;

export async function readStorageProgress(c: any, id: number): Promise<any | null> {
  const raw = await getSetting(c.env.DB, storageProgressKey(id));
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

export async function writeStorageProgress(c: any, id: number, p: Record<string, unknown>): Promise<void> {
  await setSetting(c.env.DB, storageProgressKey(id), JSON.stringify(p)).catch(() => {});
}

export function parseGroupInfo(raw: string): Record<string, any> {
  try {
    const obj = JSON.parse(raw || "{}");
    if (obj && typeof obj === "object" && !Array.isArray(obj)) return obj;
  } catch { /* ignore */ }
  return {};
}

export async function userGroupSet(c: any, userID: number, groupInfo: Record<string, any>, defaultAuth = 3) {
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

export async function memberListByGroup(c: any, groupID: number, statusFilter: string | null) {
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

export async function buildMemberItem(c: any, u: any, usedSize = 0) {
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

export function roleFields(q: Record<string, string>) {
  const auth = (q.auth || "").split(",").map((s) => s.trim()).filter(Boolean).join(",");
  const extra = JSON.stringify({
    desc: q.desc || "",
    ignoreFileSize: q.ignoreFileSize || "0",
  });
  return { auth, extra };
}

export async function countWhere(db: D1Database, table: string, where: string, args: any[] = []): Promise<number> {
  const row = await db.prepare(`SELECT COUNT(*) AS c FROM ${table} ${where}`).bind(...args).first<{ c: number }>();
  return row?.c ?? 0;
}

export function analysisFileType(name: string): string {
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

export const ANALYSIS_TYPE_TITLES: Record<string, string> = {
  image: "图片",
  doc: "文档",
  music: "音乐",
  movie: "视频",
  zip: "压缩包",
  others: "其他",
};

export const bucketStatsCache = new Map<string, { data: { totalSize: number; totalCnt: number; todaySize: number; perUser: Record<string, { size: number; cnt: number }> }; ts: number }>();

export const BUCKET_STATS_TTL_MS = 10_000;

export async function scanBucketStats(bucket: R2Bucket) {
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

export const groupSizeCache = new Map<string, { data: Record<string, number>; ts: number }>();

export async function scanGroupSizes(bucket: R2Bucket): Promise<Record<string, number>> {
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

export async function scanUserFileTypes(bucket: R2Bucket, prefix: string) {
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

export function pluginNeedConfig(pkg: any, config: Record<string, any>): boolean {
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
