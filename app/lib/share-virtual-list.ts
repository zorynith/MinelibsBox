/**
 * Share 虚拟目录与"分享给我/我分享的"列表辅助。
 */
import type { AuthUser } from "../lib/auth";
import { getUserById, getSetting, getUserOption } from "../lib/db";
import { t } from "../lib/i18n";
import { toUnix } from "../lib/time";
import type { ShareRow } from "../lib/share";
import { shareOptions, listUserShares, resolveShareSource } from "../lib/share";
import { shareUserInfo } from "./share-core";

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

export function shareToMeUserItem(user: AuthUser, _parentGroup: string): Record<string, unknown> {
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
