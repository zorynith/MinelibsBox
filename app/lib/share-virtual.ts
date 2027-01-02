/**
 * Share virtual path / zip / clipboard helpers (extracted from share-core.ts).
 */
import { sha256Hex } from "../lib/hash";
import { Hono } from "hono";
import { authOptional, authRequired, getSessionId } from "../lib/auth";
import type { AuthUser } from "../lib/auth";
import { getUserById, addAuditLog, getSetting, getUserOption, setUserOption } from "../lib/db";
import { getAppHost } from "../lib/user-system";
import { apiSignMake } from "../lib/api-sign";
import { t } from "../lib/i18n";
import { getUserFileKey, listDirectory, getFileMimeType, keyFromBase } from "../lib/r2";
import { resolveFileSource, pathSourceID } from "../lib/source";
import type { SourceRef } from "../lib/source";
import { ioClientOf } from "../lib/io";
import { getGroupAuthValue, hasAuth, sourceAuthValueOf, AUTH_SHARE } from "../lib/source-auth";
import { roleAllowsAction } from "../lib/auth-role";
import { sizeFormat, gbLimit } from "../lib/limit";
import { md5, mcryptDecode, mcryptEncode } from "../lib/mcrypt";
import JSZip from "jszip";
import { readZipCentralDirectory } from "../lib/zip-central";
import type { ZipCentralRangeResult } from "../lib/zip-central";
import { safeZipEntryName, zipDecodeFileName, parseZipInnerPath } from "../lib/zip-path";
import { applyEpubReaderCovers } from "../lib/file-thumb";
import { nowSec, toUnix } from "../lib/time";
import type { ShareRow } from "../lib/share";
import {
  shareOptions,
  getShareByHash,
  getShareById,
  getShareBySourcePath,
  listUserShares,
  addShare,
  editShare,
  removeShares,
  incNumView,
  incNumDownload,
  generateShareHash,
  normShareSourcePath,
  resolveShareSource,
  resolveShareStorage,
  shareLinkRoot,
  getUnlockedShares,
  setSharePassUnlocked,
  parsePublishPath,
} from "../lib/share";
import { parseAuthTo, getShareToList, replaceShareTo, removeShareToByShareIds } from "../lib/share-to";
import { sendCheckAuth, sendShareSiteAppend } from "../routes/shareout-api";
import { reqParams } from "../lib/http";
import { L, authCheck, buildManageShareInfo, buildSharePageData, checkSetAuthAllow, decodeSharePassword, extractShareID, initShare, joinShareRealPath, maskName, myShareList, parseDataArr, parseShareID, parseShareLinkRel, resolveShareSourceForUser, shareCanEdit, shareError, shareFileGetZipInner, shareFileOutHandler, shareFolderStats, shareHeadOf, shareItemInfo, shareJoinRel, shareKeyOf, shareLinkPathInfo, shareListDir, shareRangeRead, shareReadBytes, shareStorageKey, shareStreamBytes, shareTargetMake, shareUnzipListHandler, shareUserInfo, shareZipList, shareZipObject, tipsHtml, toRealPath } from "./share-core";
import type { AppContext, InitResult, Vars } from "./share-core";

export function parseShareItemPath(p: string): { shareID: number; rel: string } | null {
  const m = p.match(/^\{shareItem:(\d+)\}(.*)$/);
  if (!m) return null;
  return { shareID: parseInt(m[1], 10), rel: m[2].replace(/^\/+/, "") };
}

export async function listUserShareVirtual(
  env: Env,
  user: AuthUser,
  thisPath: string,
  linkOnly: boolean
): Promise<Record<string, unknown>> {
  const shares = await listUserShares(env.DB, user.id, linkOnly);
  const folderList: Record<string, unknown>[] = [];
  const fileList: Record<string, unknown>[] = [];

  for (const share of shares) {
    const source = await resolveShareSource(env, user, share);
    if (!source) continue;
    const isFolder = source.type === "folder";
    const itemPath = `{shareItem:${share.shareID}}` + (isFolder ? "/" : "");
    const base: Record<string, unknown> = {
      name: source.name,
      path: itemPath,
      pathDisplay: itemPath.replace(/^\{shareItem:\d+\}/, share.title || source.name),
      type: isFolder ? "folder" : "file",
      isFolder,
      isWriteable: true,
      isReadable: true,
      shareID: share.shareID,
      shareCreateTime: toUnix(share.createTime),
      shareModifyTime: toUnix(share.modifyTime),
      sharePathFrom: "分享者(" + (user.nickname || user.username) + ")",
      shareUser: shareUserInfo(user),
      shareFromShow: true,
      sourceInfo: {
        shareInfo: { ...share, options: shareOptions(share) },
        shareIsRoot: true,
      },
    };
    (isFolder ? folderList : fileList).push(base);
  }

  return {
    current: {
      name: linkOnly ? "外链分享" : "我分享的",
      path: thisPath,
      pathDisplay: linkOnly ? "外链分享" : "我分享的",
      type: "folder",
      isFolder: true,
      isWriteable: true,
      isReadable: true,
    },
    folderList,
    fileList,
    groupList: [],
    pageInfo: { totalNum: folderList.length + fileList.length, pageNum: 500, page: 1, pageTotal: 1 },
    thisPath,
    targetSpace: { sizeMax: 0, sizeUse: 0 },
  };
}

export async function getUserGroupIds(db: D1Database, userId: number): Promise<number[]> {
  const rows = (await db
    .prepare("SELECT group_id FROM user_groups WHERE user_id = ?")
    .bind(userId)
    .all()) as unknown as { results: { group_id: number }[] };
  return rows.results.map((r) => r.group_id);
}

export async function getUserRootGroup(db: D1Database, userId: number): Promise<number | null> {
  const groupIds = await getUserGroupIds(db, userId);
  if (groupIds.length === 0) return null;
  const placeholders = groupIds.map(() => "?").join(",");
  const groups = (await db
    .prepare(`SELECT id, parent_id, parent_level FROM groups WHERE id IN (${placeholders})`)
    .bind(...groupIds)
    .all()) as unknown as { results: { id: number; parent_id: number; parent_level: string }[] };
  const root = groups.results.find((g) => g.parent_id === 0);
  if (root) return root.id;
  const chain = groups.results
    .map((g) => parseInt(g.parent_level.split(",")[0], 10) || 0)
    .filter((id) => id > 0);
  return chain[0] ?? null;
}

export async function getUserGroupTree(db: D1Database, userId: number): Promise<number[]> {
  const groupIds = await getUserGroupIds(db, userId);
  const ids = new Set<number>(groupIds);
  if (groupIds.length === 0) return [...ids];
  const placeholders = groupIds.map(() => "?").join(",");
  const groups = (await db
    .prepare(`SELECT id, parent_level FROM groups WHERE id IN (${placeholders})`)
    .bind(...groupIds)
    .all()) as unknown as { results: { id: number; parent_level: string }[] };
  for (const g of groups.results) {
    for (const pid of (g.parent_level || "").split(",").filter(Boolean)) {
      const n = parseInt(pid, 10);
      if (n > 0) ids.add(n);
    }
  }
  return [...ids];
}

export async function listShareToMeForUser(
  db: D1Database,
  userId: number,
  groupTree: number[]
): Promise<ShareRow[]> {
  const conds: string[] = [];
  const args: unknown[] = [];
  conds.push("(targetType = 1 AND targetID = ?)");
  args.push(userId);
  if (groupTree.length > 0) {
    conds.push(`(targetType = 2 AND targetID IN (${groupTree.map(() => "?").join(",")}))`);
    args.push(...groupTree);
  }
  const rows = (await db
    .prepare(
      `SELECT s.* FROM share_to st JOIN share s ON s.shareID = st.shareID
       WHERE ${conds.join(" OR ")} ORDER BY st.createTime DESC`
    )
    .bind(...args)
    .all()) as unknown as { results: ShareRow[] };
  return rows.results;
}

export interface ShareItemUser {
  id: number;
  username: string;
  nickname: string;
}

export async function shareToMeItemMake(
  env: Env,
  share: ShareRow,
  owner: ShareItemUser,
  groupInfo?: { name: string }
): Promise<Record<string, unknown> | null> {
  const source = await resolveShareSource(env, { id: owner.id, username: owner.username, nickname: owner.nickname } as AuthUser, share);
  if (!source) return null;
  const isFolder = source.type === "folder";
  const itemPath = `{shareItem:${share.shareID}}` + (isFolder ? "/" : "");
  return {
    name: source.name,
    path: itemPath,
    pathDisplay: itemPath.replace(/^\{shareItem:\d+\}/, share.title || source.name),
    type: isFolder ? "folder" : "file",
    isFolder,
    isWriteable: false,
    isReadable: true,
    shareID: share.shareID,
    shareCreateTime: toUnix(share.createTime),
    shareModifyTime: toUnix(share.modifyTime),
    sharePathFrom: "分享者(" + (owner.nickname || owner.username) + ")",
    shareUser: shareUserInfo({ id: owner.id, username: owner.username, nickname: owner.nickname } as AuthUser),
    shareFromShow: true,
    shareGroupName: groupInfo?.name,
    sourceInfo: {
      shareInfo: { ...share, options: shareOptions(share) },
      shareIsRoot: true,
    },
  };
}

export function shareToMeUserItem(user: AuthUser, parentGroup: string): Record<string, unknown> {
  return {
    name: user.nickname || user.username,
    path: `{shareToMe:user-${user.id}}/`,
    pathDisplay: "分享者(" + (user.nickname || user.username) + ")",
    type: "folder",
    isFolder: true,
    isWriteable: false,
    isReadable: true,
    icon: "user",
    iconClassName: "avatar",
    shareUser: shareUserInfo(user),
  };
}

export function shareToMeGroupUserItem(user: AuthUser, parentGroup: string): Record<string, unknown> {
  return {
    name: user.nickname || user.username,
    path: `{shareToMe:group-u${user.id}-${parentGroup}}/`,
    pathDisplay: (user.nickname || user.username) + "(分享给我)",
    type: "folder",
    isFolder: true,
    isWriteable: false,
    isReadable: true,
    icon: "user",
    iconClassName: "avatar",
    shareUser: shareUserInfo(user),
  };
}

export async function listShareToMeRoot(
  env: Env,
  user: AuthUser,
  thisPath: string
): Promise<Record<string, unknown>> {
  const groupTree = await getUserGroupTree(env.DB, user.id);
  const shares = await listShareToMeForUser(env.DB, user.id, groupTree);

  const userSet = new Map<number, ShareItemUser>();
  for (const share of shares) {
    if (userSet.has(share.userID)) continue;
    const u = (await getUserById(env.DB, share.userID)) as unknown as { id: number; username: string; nickname: string } | null;
    if (!u) continue;
    userSet.set(share.userID, { id: u.id, username: u.username, nickname: u.nickname || u.username });
  }

  const groupList: Record<string, unknown>[] = [];
  const folderList: Record<string, unknown>[] = [];
  const shareUserIds: number[] = [];
  const seenGroups = new Set<number>();

  for (const [uid, uinfo] of userSet) {
    const uGroups = await getUserGroupIds(env.DB, uid);
    const rootGid = await getUserRootGroup(env.DB, uid);
    shareUserIds.push(uid);
    if (rootGid && !seenGroups.has(rootGid)) {
      const g = (await env.DB.prepare("SELECT id, name FROM groups WHERE id = ?").bind(rootGid).first()) as
        | { id: number; name: string }
        | null;
      if (g) {
        seenGroups.add(rootGid);
        groupList.push({
          name: g.name,
          path: `{shareToMe:group-g${g.id}}/`,
          pathDisplay: g.name,
          type: "folder",
          isFolder: true,
          isWriteable: false,
          isReadable: true,
        });
      }
    }
    folderList.push(shareToMeGroupUserItem({ id: uid, username: uinfo.username, nickname: uinfo.nickname } as AuthUser, String(rootGid ?? 0)));
    void uGroups;
  }

  return {
    current: {
      name: "分享给我的",
      path: thisPath,
      pathDisplay: "分享给我的",
      type: "folder",
      isFolder: true,
      isWriteable: false,
      isReadable: true,
    },
    folderList,
    fileList: [],
    groupList,
    pageInfo: { totalNum: folderList.length + groupList.length, pageNum: 500, page: 1, pageTotal: 1 },
    thisPath,
    targetSpace: { sizeMax: 0, sizeUse: 0 },
    groupShow: {
      groupRootShow: true,
      userGroupShow: true,
      userGroup: true,
      userGroupRoot: true,
      childGroup: seenGroups.size > 0,
      childUser: folderList.length > 0,
      childUserOuter: false,
      childContent: false,
    },
    shareUserIds,
  };
}

export async function listShareToMeByUser(
  env: Env,
  user: AuthUser,
  shareUserID: number,
  thisPath: string
): Promise<Record<string, unknown>> {
  const groupTree = await getUserGroupTree(env.DB, user.id);
  const shares = (await listShareToMeForUser(env.DB, user.id, groupTree)).filter((s) => s.userID === shareUserID);
  const owner = (await getUserById(env.DB, shareUserID)) as ShareItemUser | null;
  const ownerInfo = owner ? { id: owner.id, username: owner.username, nickname: owner.nickname || owner.username } : null;

  const folderList: Record<string, unknown>[] = [];
  const fileList: Record<string, unknown>[] = [];
  for (const share of shares) {
    if (!ownerInfo) continue;
    const item = await shareToMeItemMake(env, share, ownerInfo);
    if (!item) continue;
    (item.isFolder ? folderList : fileList).push(item);
  }

  return {
    current: {
      name: ownerInfo ? ownerInfo.nickname : "分享者",
      path: thisPath,
      pathDisplay: ownerInfo ? "分享者(" + ownerInfo.nickname + ")" : "分享者",
      type: "folder",
      isFolder: true,
      isWriteable: false,
      isReadable: true,
      icon: "user",
      iconClassName: "avatar",
      currentFieldAdd: ownerInfo ? { name: ownerInfo.nickname, path: thisPath, type: "folder" } : undefined,
    },
    folderList,
    fileList,
    groupList: [],
    pageInfo: { totalNum: folderList.length + fileList.length, pageNum: 500, page: 1, pageTotal: 1 },
    thisPath,
    targetSpace: { sizeMax: 0, sizeUse: 0 },
  };
}

export async function listShareToMeByGroup(
  env: Env,
  user: AuthUser,
  groupID: number,
  thisPath: string
): Promise<Record<string, unknown>> {
  const group = (await env.DB.prepare("SELECT id, name FROM groups WHERE id = ?").bind(groupID).first()) as
    | { id: number; name: string }
    | null;
  const groupTree = await getUserGroupTree(env.DB, user.id);
  const shares = (await listShareToMeForUser(env.DB, user.id, groupTree)).filter((s) => s.userID !== user.id);

  const memberShareUsers = new Set<number>();
  for (const share of shares) {
    const uGroups = await getUserGroupIds(env.DB, share.userID);
    if (uGroups.includes(groupID) || (await getUserRootGroup(env.DB, share.userID)) === groupID) {
      memberShareUsers.add(share.userID);
    }
  }

  const folderList: Record<string, unknown>[] = [];
  const fileList: Record<string, unknown>[] = [];
  for (const uid of memberShareUsers) {
    const u = (await getUserById(env.DB, uid)) as ShareItemUser | null;
    if (!u) continue;
    folderList.push(
      shareToMeGroupUserItem({ id: u.id, username: u.username, nickname: u.nickname || u.username } as AuthUser, String(groupID))
    );
  }
  for (const share of shares) {
    if (!memberShareUsers.has(share.userID)) continue;
    const u = (await getUserById(env.DB, share.userID)) as ShareItemUser | null;
    if (!u) continue;
    const item = await shareToMeItemMake(env, share, { id: u.id, username: u.username, nickname: u.nickname || u.username }, group ? { name: group.name } : undefined);
    if (!item) continue;
    (item.isFolder ? folderList : fileList).push(item);
  }

  return {
    current: {
      name: group ? group.name : "部门",
      path: thisPath,
      pathDisplay: group ? group.name : "部门",
      type: "folder",
      isFolder: true,
      isWriteable: false,
      isReadable: true,
    },
    folderList,
    fileList,
    groupList: [],
    pageInfo: { totalNum: folderList.length + fileList.length, pageNum: 500, page: 1, pageTotal: 1 },
    thisPath,
    targetSpace: { sizeMax: 0, sizeUse: 0 },
    groupShow: {
      groupRootShow: true,
      userGroupShow: true,
      userGroup: true,
      userGroupRoot: false,
      childGroup: false,
      childUser: folderList.length > 0,
      childUserOuter: false,
      childContent: fileList.length > 0,
    },
  };
}

export async function listShareToMeVirtual(
  env: Env,
  user: AuthUser,
  thisPath: string
): Promise<Record<string, unknown>> {
  const p = thisPath.replace(/\/+/g, "/");
  const gMatch = p.match(/^\{shareToMe:group-g(\d+)\}/);
  if (gMatch) {
    return listShareToMeByGroup(env, user, parseInt(gMatch[1], 10), thisPath);
  }
  const uMatch = p.match(/^\{shareToMe:(?:group-u|user-)(\d+)(?:-\d+)?\}/);
  if (uMatch) {
    return listShareToMeByUser(env, user, parseInt(uMatch[1], 10), thisPath);
  }
  return listShareToMeRoot(env, user, thisPath);
}

export function parseJsonArray(raw: any): any[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== "string" || !raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

export async function getUserShareHide(db: D1Database, userId: number): Promise<Record<string, string>> {
  const raw = await getUserOption(db, userId, "hideList", "shareToMe");
  if (!raw) return {};
  try {
    const o = JSON.parse(raw);
    return o && typeof o === "object" ? (o as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export type ShareListItem = Record<string, unknown>;

export async function shareToMeListMake(
  env: Env,
  user: AuthUser,
  type: string
): Promise<Record<string, unknown>> {
  const groupTree = await getUserGroupTree(env.DB, user.id);
  const shares = await listShareToMeForUser(env.DB, user.id, groupTree);
  const hide = await getUserShareHide(env.DB, user.id);
  const folderList: ShareListItem[] = [];
  const fileList: ShareListItem[] = [];

  for (const share of shares) {
    const opts = shareOptions(share);
    const timeout = parseInt(String(opts.shareToTimeout ?? "0"), 10) || 0;
    if (timeout > 0 && timeout < Math.floor(Date.now() / 1000)) continue;

    // 系统分享 (userID=0): 001 getInfoSimpleOuter(0) 返回系统用户;
    let ownerInfo: { id: number; username: string; nickname: string };
    if (share.userID === 0) {
      ownerInfo = { id: 0, username: "system", nickname: "system" };
    } else {
      const owner = (await getUserById(env.DB, share.userID)) as ShareItemUser | null;
      if (!owner) continue;
      ownerInfo = { id: owner.id, username: owner.username, nickname: owner.nickname || owner.username };
    }
    const item = await shareToMeItemMake(env, share, ownerInfo);
    if (!item) continue;

    const shareHide = hide[String(share.shareID)] ? 1 : 0;
    item.shareHide = shareHide;
    if (type === "" && shareHide) continue;
    if (type === "hide" && !shareHide) continue;

    if (share.userID === 0) item.isFromSystem = "1";
    (item.isFolder ? folderList : fileList).push(item);
  }

  const result: Record<string, unknown> = {
    folderList,
    fileList,
    currentFieldAdd: {
      pathDesc: "[" + t("admin.setting.shareToMeList") + "]," + t("explorer.pathDesc.shareToMe"),
    },
  };
  // 001 shareToMeListMake: 数量 > 3 时按 用户/系统/外部分享 分组展示。
  const length = folderList.length + fileList.length;
  if (length > 3) {
    result.groupShow = [
      {
        type: "userData",
        title: t("explorer.toolbar.shareToMe"),
        filter: { shareID: "", isFromSystem: "_null_", isShareOut: "_null_" },
      },
      {
        type: "systemData",
        title: t("explorer.share.shareSystem"),
        desc: t("explorer.share.shareSystemDesc"),
        filter: { isFromSystem: "", isShareOut: "_null_" },
      },
      {
        type: "outerData",
        title: t("explorer.shareOut.titlePath"),
        desc: t("explorer.shareOut.titlePathDesc"),
        filter: { isShareOut: "" },
      },
    ];
  }
  return result;
}

export async function listShareToMeUserRoot(
  env: Env,
  user: AuthUser,
  thisPath: string
): Promise<Record<string, unknown>> {
  const groupTree = await getUserGroupTree(env.DB, user.id);
  const shares = await listShareToMeForUser(env.DB, user.id, groupTree);
  const userIds: number[] = [];
  for (const s of shares) if (!userIds.includes(s.userID)) userIds.push(s.userID);

  const folderList: ShareListItem[] = [];
  for (const uid of userIds) {
    const u = (await getUserById(env.DB, uid)) as ShareItemUser | null;
    if (!u) continue;
    folderList.push(shareToMeUserItem({ id: u.id, username: u.username, nickname: u.nickname || u.username } as AuthUser, "0"));
  }

  return {
    current: {
      name: t("explorer.toolbar.shareToMe"),
      path: thisPath,
      pathDisplay: t("explorer.toolbar.shareToMe"),
      type: "folder",
      isFolder: true,
      isWriteable: false,
      isReadable: true,
    },
    folderList,
    fileList: [],
    groupList: [],
    pageInfo: { totalNum: folderList.length, pageNum: 500, page: 1, pageTotal: 1 },
    thisPath,
    targetSpace: { sizeMax: 0, sizeUse: 0 },
    currentFieldAdd: {
      pathDesc: "[" + t("admin.setting.shareToMeUser") + "]," + t("explorer.pathDesc.shareToMeUser"),
    },
  };
}

export async function userShareGroupGet(
  env: Env,
  user: AuthUser,
  id: string
): Promise<Record<string, unknown>> {
  const groupPre = "group-g";
  const userPre = "group-u";
  if (!id || id === "group") {
    const data = await listShareToMeRoot(env, user, "{shareToMe}");
    data.currentFieldAdd = {
      pathDesc: "[" + t("admin.setting.shareToMeGroup") + "]," + t("explorer.pathDesc.shareToMeGroup"),
    };
    return data;
  }
  if (id.startsWith(groupPre)) {
    const gid = parseInt(id.slice(groupPre.length), 10);
    return listShareToMeByGroup(env, user, gid, `{shareToMe:group-g${gid}}/`);
  }
  if (id.startsWith(userPre)) {
    const rest = id.slice(userPre.length);
    const uid = parseInt(rest.split("-")[0], 10);
    return listShareToMeByUser(env, user, uid, `{shareToMe:group-u${rest}}/`);
  }
  return listShareToMeRoot(env, user, "{shareToMe}");
}

export async function userShareUserGet(
  env: Env,
  user: AuthUser,
  id: string
): Promise<Record<string, unknown>> {
  if (!id || id === "user") {
    return listShareToMeUserRoot(env, user, "{shareToMe:user}");
  }
  const uid = parseInt(id.startsWith("user-") ? id.slice("user-".length) : id, 10);
  return listShareToMeByUser(env, user, uid, `{shareToMe:user-${uid}}/`);
}

export async function shareToMeDispatch(
  env: Env,
  user: AuthUser,
  type: string
): Promise<Record<string, unknown> | false> {
  type = type || "";
  const allowTree = (await getSetting(env.DB, "shareToMeAllowTree")) ?? "1";
  let showType = (await getUserOption(env.DB, user.id, "shareToMeShowType")) || "list";
  if (allowTree === "0") showType = "list";
  if (showType === "group" || type.startsWith("group")) return userShareGroupGet(env, user, type);
  if (showType === "user" || type.startsWith("user")) return userShareUserGet(env, user, type);
  return shareToMeListMake(env, user, type);
}

export async function link(env: Env, appHost: string, path: string, downFilename = ""): Promise<string> {
  const pass = (await getSetting(env.DB, "systemPassword", true)) || "";
  const hash = mcryptEncode(path, pass);
  const name = path.split("/").filter(Boolean).pop() || "";
  const addParam = downFilename
    ? "&downFilename=" + encodeURIComponent(downFilename)
    : "&name=/" + encodeURIComponent(name);
  return appHost + "index.php?explorer/share/file&hash=" + encodeURIComponent(hash) + addParam;
}

export async function linkFile(env: Env, appHost: string, file: string, addParam = ""): Promise<string> {
  const pass = (await getSetting(env.DB, "systemPassword", true)) || "";
  const hash = mcryptEncode(file, pass);
  return appHost + "index.php?explorer/share/file&hash=" + encodeURIComponent(hash) + (addParam ? "&" + addParam : "");
}

export async function linkSafe(
  c: AppContext,
  user: AuthUser | undefined,
  path: string,
  downFilename = ""
): Promise<string> {
  if (!user) return link(c.env, getAppHost(c), path, downFilename);
  if (!path) return "";
  const name = path.split("/").filter(Boolean).pop() || "";
  // 001: apiSignMake('explorer/index/fileOut', array('path'=>$path))
  let url = await apiSignMake(c, "explorer/index/fileOut", { path }, user.id);
  url += "&name=/" + encodeURIComponent(name);
  if (downFilename) url += "&downFilename=" + encodeURIComponent(downFilename);
  return url;
}

export async function linkOut(
  c: AppContext,
  path: string,
  token = false,
  info?: { name?: string; modifyTime?: string; size?: number }
): Promise<string> {
  const isSharePath = path.startsWith("{shareItemLink:") || path.startsWith("{shareItem:");
  const apiKey = isSharePath ? "explorer/share/fileOut" : "explorer/index/fileOut";
  let etag = md5(path).slice(0, 5);
  let name = c.req?.query?.("name") ? encodeURIComponent(String(c.req.query("name"))) : "";
  if (info) {
    name = encodeURIComponent(info.name || "");
    etag = md5(String(info.modifyTime ?? "") + String(info.size ?? "")).slice(0, 5);
  }
  let url =
    getAppHost(c) +
    "index.php?" +
    apiKey +
    "&path=" +
    encodeURIComponent(path) +
    "&et=" +
    etag +
    "&name=/" +
    name;
  if (token) url += "&accessToken=" + encodeURIComponent(getSessionId(c) || "");
  return url;
}

export async function shareItemFileOut(
  env: Env,
  user: AuthUser,
  shareID: number,
  rel: string
): Promise<{ obj: R2ObjectBody; name: string; isFolder: boolean } | null> {
  const share = await getShareById(env.DB, shareID);
  if (!share) return null;
  const isOwner = share.userID === user.id;
  if (!isOwner) {
    const groupTree = await getUserGroupTree(env.DB, user.id);
    const targets = await getShareToList(env.DB, shareID);
    const hit = targets.some(
      (t) =>
        (t.targetType === 1 && t.targetID === user.id) ||
        (t.targetType === 2 && groupTree.includes(t.targetID))
    );
    if (!hit) return null;
  }
  const owner = (await getUserById(env.DB, share.userID)) as { username: string } | null;
  if (!owner) return null;

  const realPath = joinShareRealPath(share.sourcePath, rel);
  const isFolder = realPath.endsWith("/");
  const key = shareStorageKey(owner.username, realPath);
  if (isFolder) return null;
  const obj = await env.FILES.get(key);
  if (!obj) return null;
  const name = realPath.split("/").filter(Boolean).pop() || "file";
  return { obj, name, isFolder };
}

export async function listShareItemDir(
  env: Env,
  user: AuthUser,
  shareID: number,
  rel: string,
  thisPath: string
): Promise<Record<string, unknown> | null> {
  const share = await getShareById(env.DB, shareID);
  if (!share) return null;
  const isOwner = share.userID === user.id;
  if (!isOwner) {
    const groupTree = await getUserGroupTree(env.DB, user.id);
    const targets = await getShareToList(env.DB, shareID);
    const hit = targets.some(
      (t) =>
        (t.targetType === 1 && t.targetID === user.id) ||
        (t.targetType === 2 && groupTree.includes(t.targetID))
    );
    if (!hit) return null;
  }
  const owner = (await getUserById(env.DB, share.userID)) as { username: string } | null;
  if (!owner) return null;

  const realDir = joinShareRealPath(share.sourcePath, rel, true);
  const virtualDir = `{shareItem:${shareID}}` + (rel ? "/" + rel.replace(/\/+$/, "") + "/" : "/");
  const displayRoot = share.title || share.sourcePath.split("/").filter(Boolean).pop() || "分享";
  const displayPath = (virtual: string) => virtual.replace(/^\{shareItem:\d+\}/, displayRoot);
  try {
    // 发布临时目录的 realDir 为 {publish:...} 虚拟前缀, 展开为 __publish__ 前缀列出
    const pub = parsePublishPath(realDir);
    const listBase = pub ? "" : owner.username;
    const listDir = pub ? pub.key + "/" : realDir;
    const { folders, files } = await listDirectory(env.FILES, listBase, listDir);
    const folderList = folders
      .map((f) => f.key.split("/").filter(Boolean).pop() || "")
      .filter((name) => name && !name.startsWith("."))
      .map((name) => ({
        name,
        path: virtualDir + name + "/",
        pathDisplay: displayPath(virtualDir + name + "/"),
        type: "folder",
        isFolder: true,
        isWriteable: true,
        isReadable: true,
        ext: "folder",
        size: 0,
        modifyTime: nowSec(),
        createTime: nowSec(),
      }));
    const fileList = files
      .filter((f) => {
        const n = f.key.split("/").pop() || "";
        return n !== ".keep" && !n.startsWith(".");
      })
      .map((f) => {
        const name = f.key.split("/").pop() || f.key;
        return {
          name,
          path: virtualDir + name,
          pathDisplay: displayPath(virtualDir + name),
          type: "file",
          isFolder: false,
          isWriteable: true,
          isReadable: true,
          ext: name.includes(".") ? name.split(".").pop()!.toLowerCase() : "",
          size: f.size,
          modifyTime: toUnix(f.uploaded),
          createTime: nowSec(),
        };
      });
    const curRel = rel.replace(/\/+$/, "");
    return {
      current: {
        name: curRel ? curRel.split("/").pop()! : share.title,
        path: virtualDir,
        pathDisplay: displayPath(virtualDir),
        type: "folder",
        isFolder: true,
        isWriteable: true,
        isReadable: true,
      },
      folderList,
      fileList,
      groupList: [],
      pageInfo: { totalNum: folderList.length + fileList.length, pageNum: 500, page: 1, pageTotal: 1 },
      thisPath,
      targetSpace: { sizeMax: 0, sizeUse: 0 },
    };
  } catch {
    return null;
  }
}

export function decodeBase64(s: string): string {
  const binary = atob(s);
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export async function mergeChunks(bucket: R2Bucket, keys: string[], size: number, key: string, metadata: R2PutOptions): Promise<void> {
  const fixed = new FixedLengthStream(size);
  const writePromise = (async () => {
    const writer = fixed.writable.getWriter();
    try {
      for (const k of keys) {
        const obj = await bucket.get(k);
        if (!obj) throw new Error(`missing chunk: ${k}`);
        const reader = obj.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            await writer.write(value);
          }
        } finally {
          reader.releaseLock();
        }
      }
      await writer.close();
    } catch (err) {
      await writer.abort(err).catch(() => {});
      throw err;
    }
  })();

  try {
    await bucket.put(key, fixed.readable, metadata);
  } catch (err) {
    await writePromise.catch(() => {});
    throw err;
  }
  await writePromise;
}

export async function listAllKeys(bucket: R2Bucket, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix, cursor });
    for (const o of listed.objects) keys.push(o.key);
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  return keys;
}

export async function deleteR2Directory(bucket: R2Bucket, prefix: string): Promise<void> {
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix, cursor });
    const keys = listed.objects.map((o) => o.key);
    if (keys.length > 0) await Promise.all(keys.map((k) => bucket.delete(k)));
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
}

export const SHARE_CLIP_COOKIE = "shareClip";

export function b64encode(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/=+$/, "");
}

export function b64decode(s: string): string {
  try {
    const padded = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
    const bin = atob(padded);
    const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return "";
  }
}

export function getShareClip(c: AppContext): { type: string; list: { path: string }[] } {
  const cookie = c.req.header("Cookie") || "";
  const m = cookie.match(/(?:^|;\s*)shareClip=([^;]+)/);
  if (!m) return { type: "", list: [] };
  try {
    const j = JSON.parse(b64decode(m[1]));
    return { type: j.type || "", list: Array.isArray(j.list) ? j.list : [] };
  } catch {
    return { type: "", list: [] };
  }
}

export function setShareClip(c: AppContext, type: string, list: { path: string }[]): void {
  const val = b64encode(JSON.stringify({ type, list }));
  c.header("Set-Cookie", `${SHARE_CLIP_COOKIE}=${val}; Path=/; Max-Age=86400; SameSite=Lax`);
}

export function clearShareClip(c: AppContext): void {
  c.header("Set-Cookie", `${SHARE_CLIP_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`);
}

export function shareRelKey(owner: AuthUser, share: ShareRow, rel: string, isDir: boolean): string {
  return shareStorageKey(owner.username, joinShareRealPath(share.sourcePath, rel, isDir));
}

export async function shareDestConflict(c: AppContext, owner: AuthUser, share: ShareRow, destDirRel: string, name: string): Promise<boolean> {
  const dirClean = destDirRel.replace(/\/+$/, "");
  const rel = (dirClean ? dirClean + "/" : "") + name;
  const fileKey = shareStorageKey(owner.username, joinShareRealPath(share.sourcePath, rel, false));
  if (await c.env.FILES.head(fileKey)) return true;
  const dirKey = shareRelKey(owner, share, rel, true);
  const listed = await c.env.FILES.list({ prefix: dirKey.endsWith("/") ? dirKey : dirKey + "/", limit: 1 });
  return listed.objects.length > 0 || (listed.delimitedPrefixes || []).length > 0;
}

export async function uniqueShareName(c: AppContext, owner: AuthUser, share: ShareRow, destDirRel: string, name: string): Promise<string> {
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  let n = name;
  let i = 1;
  while (await shareDestConflict(c, owner, share, destDirRel, n)) {
    n = `${base}_${i}${ext}`;
    i++;
    if (i > 999) break;
  }
  return n;
}

export async function deleteShareEntry(c: AppContext, owner: AuthUser, share: ShareRow, rel: string): Promise<void> {
  const isDir = rel.endsWith("/");
  const key = shareRelKey(owner, share, rel, isDir);
  if (isDir) await deleteR2Directory(c.env.FILES, key.endsWith("/") ? key : key + "/");
  else await c.env.FILES.delete(key);
}

export async function copyShareEntry(c: AppContext, owner: AuthUser, share: ShareRow, srcRel: string, destDirRel: string, repeat: string): Promise<string | null> {
  const isDir = srcRel.endsWith("/");
  const name = srcRel.replace(/\/+$/, "").split("/").pop() || "";
  if (!name) return null;
  const dirClean = destDirRel.replace(/\/+$/, "");
  let finalName = name;
  if (await shareDestConflict(c, owner, share, destDirRel, name)) {
    if (repeat === "skip") return null;
    if (repeat === "replace") {
      await deleteShareEntry(c, owner, share, (dirClean ? dirClean + "/" : "") + name + (isDir ? "/" : ""));
    } else {
      finalName = await uniqueShareName(c, owner, share, destDirRel, name);
    }
  }
  const destRel = (dirClean ? dirClean + "/" : "") + finalName;
  if (srcRel.replace(/\/+$/, "") === destRel.replace(/\/+$/, "")) return null;
  const srcKey = shareRelKey(owner, share, srcRel, isDir);
  const destKey = shareRelKey(owner, share, destRel, isDir);
  if (isDir) {
    const prefix = srcKey.endsWith("/") ? srcKey : srcKey + "/";
    const dstPrefix = destKey.endsWith("/") ? destKey : destKey + "/";
    let cursor: string | undefined;
    let count = 0;
    do {
      const batch = await c.env.FILES.list({ prefix, cursor });
      for (const o of batch.objects) {
        const sub = o.key.slice(prefix.length);
        const data = await c.env.FILES.get(o.key);
        if (data) {
          await c.env.FILES.put(dstPrefix + sub, data.body, { httpMetadata: o.httpMetadata, customMetadata: o.customMetadata });
          count++;
        }
      }
      cursor = batch.truncated ? batch.cursor : undefined;
    } while (cursor);
    if (count === 0) return null;
    return destRel + "/";
  }
  const obj = await c.env.FILES.get(srcKey);
  if (!obj) return null;
  await c.env.FILES.put(destKey, obj.body, { httpMetadata: obj.httpMetadata, customMetadata: obj.customMetadata });
  return destRel;
}

export async function moveShareEntry(c: AppContext, owner: AuthUser, share: ShareRow, srcRel: string, destDirRel: string, repeat: string): Promise<string | null> {
  const destRel = await copyShareEntry(c, owner, share, srcRel, destDirRel, repeat);
  if (!destRel) return null;
  await deleteShareEntry(c, owner, share, srcRel);
  return destRel;
}

export async function runSharePaste(
  c: AppContext,
  init: Extract<InitResult, { ok: true }>,
  params: Record<string, any>,
  copyType: "copy" | "cute",
  list: { path: string }[]
): Promise<Response> {
  const { share, owner } = init;
  const targetRel = parseShareLinkRel(share, typeof params.path === "string" ? params.path : "");
  if (targetRel === null) return c.json({ code: false, data: L.noPermission });
  if (list.length === 0) return c.json({ code: false, data: "剪贴板为空" });

  const repeat = typeof params.fileRepeat === "string" && params.fileRepeat ? params.fileRepeat : "rename";
  const out: string[] = [];
  for (const it of list) {
    const srcRel = parseShareLinkRel(share, it.path);
    if (!srcRel) continue;
    const r = copyType === "cute"
      ? await moveShareEntry(c, owner, share, srcRel, targetRel, repeat)
      : await copyShareEntry(c, owner, share, srcRel, targetRel, repeat);
    if (r) out.push(shareLinkRoot(share.shareHash) + r);
  }
  await addAuditLog(c.env.DB, copyType === "cute" ? "shareMove" : "shareCopy", owner.id, share.sourcePath, null, null, `to:${targetRel}`);
  if (out.length === 0) return c.json({ code: false, data: L.error });
  return c.json({ code: 1, data: copyType === "cute" ? "移动成功" : "复制成功", info: out });
}

export async function shareZipCollect(
  c: AppContext,
  owner: AuthUser,
  share: ShareRow,
  source: { type: "folder" | "file"; name: string; realPath: string },
  storage: { source: SourceRef | null; relPath: string },
  rel: string,
  zipName: string,
  out: Record<string, unknown>[]
): Promise<void> {
  const isFolder = rel.endsWith("/") || (rel === "" && source.type === "folder");
  const now = nowSec();
  if (!isFolder) {
    const fullRel = shareJoinRel(storage.relPath, rel);
    const head = await shareHeadOf(c.env, owner, storage.source, fullRel);
    out.push({
      path: zipName,
      folder: false,
      filePath: shareLinkRoot(share.shareHash) + rel,
      size: head?.size ?? 0,
      modifyTime: toUnix(head?.lastModified),
    });
    return;
  }
  out.push({ path: zipName, folder: true, modifyTime: now });
  const fullDir = shareJoinRel(storage.relPath, rel, true);
  const list = await shareListDir(c.env, owner, storage.source, fullDir);
  if (!list) return;
  const baseRel = rel.replace(/\/+$/, "");
  for (const f of list.folders) {
    const n = f.name;
    if (!n || n.startsWith(".")) continue;
    const zipBase = zipName.replace(/\/+$/, "");
    await shareZipCollect(c, owner, share, source, storage, (baseRel ? baseRel + "/" : "") + n + "/", zipBase + "/" + n + "/", out);
  }
  for (const f of list.files) {
    const n = f.name;
    if (n === ".keep" || n.startsWith(".")) continue;
    const zipBase = zipName.replace(/\/+$/, "");
    out.push({
      path: zipBase + "/" + n,
      folder: false,
      filePath: shareLinkRoot(share.shareHash) + (baseRel ? baseRel + "/" : "") + n,
      size: f.size,
      modifyTime: toUnix(f.uploaded),
    });
  }
}

