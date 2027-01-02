/**
 * Share core helpers (helpers/types/constants extracted from share-api.ts).
 */
/**
 * 分享路由：explorer/share/*（外链落地页，公开）+ explorer/userShare/*（分享管理，需登录）
 *
 * 复刻 001 的 explorer/share 与 explorer/userShare 控制器。
 * 前端契约（decoded from static/app/dist）：
 *  - 外链落地页 hash 路由 `#s/<shareHash>`，落地页 pathModel 所有请求自动附带 shareID=<shareHash>。
 *  - 落地页 API：get / pathList / pathInfo / fileOut / fileOutBy / fileDownload / fileGet / fileSave /
 *    fileUpload / mkdir / mkfile / pathRename / pathDelete / report / zipDownload / unzipList。
 *  - 管理 API：userShare/get|add|edit|del|shareDisplay|shareExit（POST form，accessToken 自动带上）。
 *  - 错误码：30100 不存在、30101 过期、30102 下载超限、30103 需登录、30104 需密码。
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

export type Vars = { currentUser?: AuthUser };

export type AppContext = any;

export const L = {  notExist: "分享不存在！",
  expiredTips: "抱歉，该分享已过期,请联系分享者！",
  downExceedTips: "抱歉，该分享下载次数超过分享者设置的上限",
  loginTips: "抱歉，该分享必须登录用户才能访问！",
  needPwd: "该分享需要密码",
  errorPwd: "密码错误!",
  noDownTips: "抱歉，该分享被设置为不允许下载！",
  noViewTips: "抱歉，该分享被设置为不允许预览！",
  noPermission: "没有该操作权限",
  noPermissionWriteAll: "没有写权限",
  pathNotExists: "该路径不存在！",
  error: "操作失败",
  success: "操作成功",
};

export async function shareStreamBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) { chunks.push(value); total += value.byteLength; }
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const ch of chunks) { out.set(ch, off); off += ch.byteLength; }
  return out;
}

export function shareJoinRel(baseRel: string, rel: string, isDir = false): string {
  const base = baseRel.replace(/\/+$/, "");
  if (!rel) return isDir ? base + "/" : base;
  return isDir ? base + "/" + rel.replace(/\/+$/, "") + "/" : base + "/" + rel;
}

export function shareKeyOf(owner: AuthUser, source: SourceRef | null, relPath: string): string {
  if (source) return keyFromBase(source.baseKey, relPath);
  if (relPath.startsWith("__publish__/")) return relPath;
  return getUserFileKey(owner.username, relPath);
}

export async function shareHeadOf(env: Env, owner: AuthUser, source: SourceRef | null, relPath: string): Promise<{ size: number; contentType: string; lastModified: string | null } | null> {
  const key = shareKeyOf(owner, source, relPath);
  const io = source ? ioClientOf(source) : null;
  if (io) return io.head(key).catch(() => null);
  const o = await env.FILES.head(key).catch(() => null);
  if (!o) return null;
  return { size: o.size, contentType: o.httpMetadata?.contentType || "", lastModified: o.uploaded ? o.uploaded.toISOString() : null };
}

export async function shareReadBytes(env: Env, owner: AuthUser, source: SourceRef | null, relPath: string): Promise<Uint8Array | null> {
  const key = shareKeyOf(owner, source, relPath);
  const io = source ? ioClientOf(source) : null;
  if (io) {
    const g = await io.get(key).catch(() => null);
    if (!g) return null;
    return shareStreamBytes(g.body);
  }
  const o = await env.FILES.get(key).catch(() => null);
  if (!o) return null;
  return new Uint8Array(await o.arrayBuffer());
}

export async function shareListDir(env: Env, owner: AuthUser, source: SourceRef | null, relPath: string): Promise<{ folders: { name: string }[]; files: { name: string; size: number; uploaded?: string }[] } | null> {
  const key = shareKeyOf(owner, source, relPath);
  const prefix = key.endsWith("/") ? key : key + "/";
  const io = source ? ioClientOf(source) : null;
  if (io) {
    const listed = await io.list(prefix).catch(() => null);
    if (!listed) return null;
    const folders = listed.folders.map((k) => ({ name: k.split("/").filter(Boolean).pop() || k }));
    // 过滤目录占位对象自身 (key 恰等于 prefix), 对齐 explorer list/path 的处理
    const files = listed.files
      .filter((f) => f.key !== prefix && f.key !== prefix.replace(/\/$/, ""))
      .map((f) => ({ name: f.key.split("/").pop() || f.key, size: f.size }));
    return { folders, files };
  }
  const listed = await env.FILES.list({ prefix, delimiter: "/" });
  const folders = (listed.delimitedPrefixes || []).map((p) => ({ name: p.split("/").filter(Boolean).pop() || p }));
  const files = listed.objects.filter((o) => o.key !== prefix).map((o) => ({ name: o.key.split("/").pop() || o.key, size: o.size, uploaded: o.uploaded ? o.uploaded.toISOString() : undefined }));
  return { folders, files };
}

export async function shareFolderStats(env: Env, owner: AuthUser, source: SourceRef | null, relPath: string, depth = 0): Promise<{ files: number; bytes: number }> {
  if (depth > 100) return { files: 0, bytes: 0 };
  const dir = relPath.endsWith("/") ? relPath : relPath + "/";
  const list = await shareListDir(env, owner, source, dir);
  if (!list) return { files: 0, bytes: 0 };
  let files = 0;
  let bytes = 0;
  for (const f of list.files) {
    files += 1;
    bytes += f.size || 0;
  }
  for (const sub of list.folders) {
    const st = await shareFolderStats(env, owner, source, dir + sub.name + "/", depth + 1);
    files += st.files;
    bytes += st.bytes;
  }
  return { files, bytes };
}

export async function shareLinkPathInfo(c: AppContext, path: string): Promise<{ error: string } | { type: "folder" | "file"; fileNum: number }> {
  const m = (path || "").match(/^\{shareItemLink:([^}]+)\}/);
  if (!m) return { error: L.notExist };
  const share = await getShareByHash(c.env.DB, m[1]);
  if (!share || share.isLink !== 1) return { error: L.notExist };
  const owner = (await getUserById(c.env.DB, share.userID)) as AuthUser | null;
  if (!owner || (owner.status ?? 1) !== 1) return { error: L.notExist };
  const now = Math.floor(Date.now() / 1000);
  if (share.timeTo && share.timeTo > 0 && share.timeTo < now) return { error: L.expiredTips };
  const storage = await resolveShareStorage(c.env, owner, share);
  if (!storage) return { error: L.notExist };
  const rel = parseShareLinkRel(share, path);
  if (rel === null) return { error: L.notExist };
  const isFolder = rel === "" ? storage.type === "folder" : rel.endsWith("/");
  if (!isFolder) return { type: "file", fileNum: 1 };
  const fullRel = shareJoinRel(storage.relPath, rel, true);
  const stat = await shareFolderStats(c.env, owner, storage.source, fullRel);
  return { type: "folder", fileNum: stat.files };
}

export function shareStorageKey(username: string, realPath: string): string {
  const pub = parsePublishPath(realPath);
  if (pub) {
    const rest = realPath.slice(realPath.indexOf("}") + 1).replace(/^\/+/, "");
    return pub.key + (rest ? "/" + rest : "");
  }
  return getUserFileKey(username, realPath);
}

export function toRealPath(p: string): string {
  let s = (p || "/").replace(/\\/g, "/").replace(/\/+/g, "/");
  const src = s.match(/^\{source:(home|\d+)\}(.*)$/);
  if (src) s = src[2].replace(/^\/+/, "") || "/";
  if (s.startsWith("{")) return "/";
  if (!s.startsWith("/")) s = "/" + s;
  return s;
}

export function parseShareID(params: Record<string, any>): string {
  if (typeof params.shareID === "string" && params.shareID) return params.shareID;
  const path = typeof params.path === "string" ? params.path : "";
  const m = path.match(/\{shareItemLink:([-\w]+)\}/);
  if (m) return m[1];
  if (params.dataArr) {
    try {
      const arr = JSON.parse(params.dataArr);
      if (Array.isArray(arr) && arr[0] && typeof arr[0].path === "string") {
        const m2 = arr[0].path.match(/\{shareItemLink:([-\w]+)\}/);
        if (m2) return m2[1];
      }
    } catch {
      /* ignore */
    }
  }
  return "";
}

export function parseShareLinkRel(share: ShareRow, path: string): string | null {
  const prefix = `{shareItemLink:${share.shareHash}}`;
  if (typeof path !== "string" || !path.startsWith(prefix)) return null;
  return path.slice(prefix.length).replace(/^\/+/, "");
}

export function joinShareRealPath(sourcePath: string, rel: string, isDir = false): string {
  const base = normShareSourcePath(sourcePath).replace(/\/+$/, "");
  if (!rel) return isDir ? base + "/" : base;
  return isDir ? base + "/" + rel.replace(/\/+$/, "") + "/" : base + "/" + rel;
}

export function decodeSharePassword(pwd: string): string {
  const kodID = "DEV-MB-0001";
  return mcryptDecode(pwd, md5(kodID));
}

export function maskName(name: string): string {
  if (!name) return "";
  return name.length > 3 ? name.slice(0, 3) + "***" : name;
}

export function shareUserInfo(user: AuthUser): Record<string, unknown> {
  const name = user.nickname || user.username;
  return {
    userID: user.id,
    name: user.username,
    nickname: name,
    nameDisplay: maskName(name),
    avatar: user.avatar || "",
  };
}

export async function shareCanEdit(env: Env, share: ShareRow): Promise<boolean> {
  const opts = shareOptions(share);
  if (opts.canEditSave !== "1") return false;
  const allowEdit = (await getSetting(env.DB, "shareLinkAllowEdit")) ?? "1";
  return allowEdit !== "0";
}

export function shareItemInfo(
  share: ShareRow,
  sourceName: string,
  o: { name: string; relPath: string; isFolder: boolean; size: number; modifyTime: string | number | Date | null | undefined; canEdit: boolean }
): Record<string, unknown> {
  const root = shareLinkRoot(share.shareHash);
  const rel = o.relPath || "";
  // 文件夹: root 本身以 / 结尾, rel 空时不再追加; 文件: root + rel
  const path = o.isFolder ? root + (rel ? rel.replace(/\/+$/, "") + "/" : "") : root + rel;
  const pathDisplay = sourceName + (rel ? "/" + rel : "") + (o.isFolder ? "/" : "");
  // type 为基础类型(file/folder, 与 001 IO::info 一致), ext 才是扩展名;
  // 落地页据此判断文件/文件夹分享, 应用类型(如 doc/image)属于 UI 展示, 不应覆盖 type。
  return {
    name: o.name,
    path,
    pathDisplay,
    type: o.isFolder ? "folder" : "file",
    isFolder: o.isFolder,
    ext: o.isFolder ? "folder" : (o.name.includes(".") ? o.name.split(".").pop()!.toLowerCase() : ""),
    size: o.size,
    modifyTime: toUnix(o.modifyTime),
    createTime: toUnix(o.modifyTime),
    sourceID: share.sourceID,
    isReadable: true,
    isWriteable: o.canEdit,
  };
}

export async function buildSharePageData(
  env: Env,
  share: ShareRow,
  owner: AuthUser,
  source: { type: "folder" | "file"; name: string; realPath: string },
  storage?: { source: SourceRef | null; relPath: string }
): Promise<Record<string, unknown>> {
  const canEdit = await shareCanEdit(env, share);
  let size = 0;
  let modifyTime = share.modifyTime;
  if (source.type === "file") {
    const head = storage ? await shareHeadOf(env, owner, storage.source, storage.relPath) : null;
    if (head) {
      size = head.size;
      if (head.lastModified) modifyTime = head.lastModified;
    } else if (!storage) {
      const obj = await env.FILES.head(shareStorageKey(owner.username, source.realPath));
      if (obj) {
        size = obj.size;
        if (obj.uploaded) modifyTime = new Date(obj.uploaded).toISOString();
      }
    }
  }
  const info: Record<string, unknown> = {
    shareHash: share.shareHash,
    title: share.title,
    isLink: share.isLink,
    timeTo: share.timeTo,
    numView: share.numView,
    numDownload: share.numDownload,
    options: shareOptions(share),
    createTime: toUnix(share.createTime),
    sourceInfo: shareItemInfo(share, source.name, {
      name: source.name,
      relPath: "",
      isFolder: source.type === "folder",
      size,
      modifyTime,
      canEdit,
    }),
    shareUser: shareUserInfo(owner),
  };
  if (source.type === "file" && shareOptions(share).notDownload !== "1") {
    const fileOutPath = shareLinkRoot(share.shareHash);
    info["downloadPath"] =
      `explorer/share/fileOut?shareID=${encodeURIComponent(share.shareHash)}` +
      `&path=${encodeURIComponent(fileOutPath)}` +
      `&name=${encodeURIComponent("/" + source.name)}`;
    (info.sourceInfo as Record<string, unknown>)["downloadPath"] = info["downloadPath"];
  }
  return info;
}

export async function buildManageShareInfo(env: Env, share: ShareRow, source: { type: "folder" | "file"; name: string; realPath: string } | null): Promise<Record<string, unknown>> {
  const shareToList = await getShareToList(env.DB, share.shareID);
  const authList = shareToList.map((t) => ({
    targetType: String(t.targetType),
    targetID: String(t.targetID),
    authID: String(t.authID),
    authDefine: t.authDefine,
  }));
  const info: Record<string, unknown> = {
    shareID: share.shareID,
    title: share.title,
    shareHash: share.shareHash,
    userID: share.userID,
    sourceID: share.sourceID,
    sourcePath: share.sourcePath,
    url: share.url,
    isLink: share.isLink,
    isShareTo: share.isShareTo,
    authList,
    password: share.password,
    timeTo: share.timeTo,
    numView: share.numView,
    numDownload: share.numDownload,
    options: shareOptions(share),
    createTime: toUnix(share.createTime),
    modifyTime: toUnix(share.modifyTime),
    sourceInfo: source
      ? {
          name: source.name,
          path: source.realPath,
          type: source.type,
          isFolder: source.type === "folder",
          ext: source.type === "folder" ? "folder" : (source.name.includes(".") ? source.name.split(".").pop()!.toLowerCase() : ""),
          size: 0,
          modifyTime: toUnix(share.modifyTime),
          isReadable: true,
          isWriteable: true,
        }
      : {
          // 源解析失败（如历史数据 sourcePath 格式异常 / 源已被删除）时返回占位 sourceInfo，
          // 避免前端据此提示"该路径不存在"阻断分享管理。
          name: share.sourcePath.split("/").filter(Boolean).pop() || share.title || "分享",
          path: share.sourcePath,
          type: "folder",
          isFolder: true,
          ext: "folder",
          size: 0,
          modifyTime: toUnix(share.modifyTime),
          isReadable: true,
          isWriteable: true,
        },
  };
  return sendShareSiteAppend(env, info);
}

export function shareError(c: AppContext, code: number | false, msg: string, info?: any) {
  return { ok: false as const, response: c.json({ code, data: msg, info }) };
}

export type InitResult =
  | { ok: true; share: ShareRow; owner: AuthUser; source: { type: "folder" | "file"; name: string; realPath: string }; storage: { source: SourceRef | null; relPath: string } }
  | { ok: false; response: Response };

export async function initShare(c: AppContext, params: Record<string, any>): Promise<InitResult> {
  const hash = parseShareID(params);
  const share = await getShareByHash(c.env.DB, hash);
  if (!share || share.isLink !== 1) return shareError(c, 30100, L.notExist);

  const owner = (await getUserById(c.env.DB, share.userID)) as AuthUser | null;
  if (!owner || (owner.status ?? 1) !== 1) return shareError(c, 30100, L.notExist);
  // 001 share::initShare: 分享者已不具备"分享"角色权限时, 旧外链立即失效
  if (!(await roleAllowsAction(c.env.DB, owner, "explorer.userShare", "add"))) {
    return shareError(c, 30100, L.notExist);
  }

  // 001 share::authCheck: 系统关闭"外链允许编辑"后, 所有编辑类动作一律拒绝
  (share as unknown as { __allowEditGlobal?: boolean }).__allowEditGlobal =
    ((await getSetting(c.env.DB, "shareLinkAllowEdit")) ?? "1") !== "0";

  const storage = await resolveShareStorage(c.env, owner, share);
  if (!storage) return shareError(c, 30100, L.notExist);
  const source = { type: storage.type, name: storage.name, realPath: storage.realPath };

  const opts = shareOptions(share);
  const now = Math.floor(Date.now() / 1000);
  if (share.timeTo && share.timeTo > 0 && share.timeTo < now) {
    const info = await buildSharePageData(c.env, share, owner, source, { source: storage.source, relPath: storage.relPath });
    return shareError(c, 30101, L.expiredTips, info);
  }
  // 外站联合分享鉴权 (001 shareOuterAuth): 校验通过则跳过下载次数/登录/密码限制。
  const outerAuth = await sendCheckAuth(c.env, share, typeof params.sk === "string" ? params.sk : "");
  if (outerAuth) {
    (share as unknown as { __outerAuth?: string }).__outerAuth = outerAuth;
    return { ok: true, share, owner, source, storage: { source: storage.source, relPath: storage.relPath } };
  }
  if (opts.downloadNumber && Number(opts.downloadNumber) <= share.numDownload) {
    const info = await buildSharePageData(c.env, share, owner, source, { source: storage.source, relPath: storage.relPath });
    return shareError(c, 30102, L.downExceedTips, info);
  }

  const user = c.get("currentUser") as AuthUser | undefined;
  if (opts.onlyLogin === "1" && !user) {
    const info = await buildSharePageData(c.env, share, owner, source, { source: storage.source, relPath: storage.relPath });
    return shareError(c, 30103, L.loginTips, info);
  }

  if (share.password) {
    const unlocked = getUnlockedShares(c).has(share.shareHash);
    if (!unlocked) {
      const pwd = params.password;
      if (typeof pwd === "string" && pwd.length > 0 && pwd.length < 500) {
        const decoded = decodeSharePassword(pwd);
        if (decoded && decoded === share.password) {
          setSharePassUnlocked(c, share.shareHash);
        } else {
          return shareError(c, false, L.errorPwd);
        }
      } else {
        const info = await buildSharePageData(c.env, share, owner, source, { source: storage.source, relPath: storage.relPath });
        return shareError(c, 30104, L.needPwd, info);
      }
    }
  }

  return { ok: true, share, owner, source, storage: { source: storage.source, relPath: storage.relPath } };
}

export function authCheck(c: AppContext, share: ShareRow, act: string, params: Record<string, any>): string | null {
  const opts = shareOptions(share);
  let canUpload = opts.canUpload === "1";
  let canEdit = opts.canEditSave === "1";
  let canView = opts.notView !== "1";
  let canDownload = opts.notDownload !== "1";
  // 外站联合分享通过鉴权后按外站权限放开 (001 shareOuterAuth)
  const outerAuth = (share as unknown as { __outerAuth?: string }).__outerAuth;
  if (outerAuth === "read" || outerAuth === "write") {
    canView = true;
    canDownload = true;
  }
  if (outerAuth === "write") {
    canEdit = true;
    canUpload = true;
  }

  const actionUpload = ["fileupload", "mkdir", "mkfile"];
  const actionEdit = ["fileupload", "mkdir", "mkfile", "pathrename", "pathdelete", "pathcopy", "pathcute", "pathcuteto", "pathcopyto", "pathpast", "filesave"];

  const isDownload = (act === "fileout" && params.download === "1") || act === "filedownload" || act === "zipdownload";
  if (!canDownload && isDownload) return L.noDownTips;
  if (!canView && ["fileget", "fileout", "unziplist"].includes(act)) return L.noViewTips;

  if (actionUpload.includes(act) && !canEdit) {
    if (!canUpload) return L.noPermissionWriteAll;
  }
  // 001 authCheck: 系统级 shareLinkAllowEdit=0 时, 外链一律只读 (不看单条分享的 canEditSave)
  const allowEditGlobal = (share as unknown as { __allowEditGlobal?: boolean }).__allowEditGlobal;
  if (allowEditGlobal === false && outerAuth !== "write" && actionEdit.includes(act)) {
    return L.noPermissionWriteAll;
  }
  if (actionEdit.includes(act) && !actionUpload.includes(act)) {
    if (!canEdit) return L.noPermissionWriteAll;
  }
  return null;
}

export async function shareFileOutHandler(c: AppContext, disposition: "inline" | "attachment") {
  const params = await reqParams(c);
  const init = await initShare(c, params);
  if (!init.ok) return await tipsHtml(c, init.response);
  const { share, owner, storage } = init;
  const rel = parseShareLinkRel(share, typeof params.path === "string" ? params.path : "");
  if (rel === null) return c.json({ code: false, data: L.noPermission });

  const isDir = rel === "" ? init.source.type === "folder" : false;
  if (isDir) return c.json({ code: false, data: L.pathNotExists });

  const errMsg = authCheck(c, share, disposition === "attachment" ? "filedownload" : "fileout", params);
  if (errMsg) return await tipsHtml(c, c.json({ code: false, data: errMsg }));

  const fullRel = shareJoinRel(storage.relPath, rel);
  const io = storage.source ? ioClientOf(storage.source) : null;
  const key = shareKeyOf(owner, storage.source, fullRel);

  // 001 share::authCheck: 仅完整下载(非 HEAD、非 Range 续传)才计入下载次数,
  // 否则一次多线程/断点下载就会把"限 N 次"的分享耗尽
  const isDownload = disposition === "attachment" || params.download === "1";
  const isPartial = !!c.req.header("range") || !!c.req.header("if-range");
  const isHead = c.req.method === "HEAD";
  if (isDownload && !isPartial && !isHead) await incNumDownload(c.env.DB, share.shareID);

  const fileName = fullRel.split("/").filter(Boolean).pop() || "file";
  let name = typeof params.name === "string" && params.name ? params.name.replace(/^\/+/, "") : fileName;
  if (!name) name = fileName;

  const headers = new Headers();
  headers.set("Content-Type", getFileMimeType(name));
  headers.set("Content-Disposition", `${disposition}; filename="${encodeURIComponent(name)}"`);
  if (disposition === "inline") headers.set("Cache-Control", "public, max-age=3600");

  if (io) {
    const g = await io.get(key).catch(() => null);
    if (!g) return await tipsHtml(c, c.json({ code: false, data: L.pathNotExists }));
    if (g.contentType) headers.set("Content-Type", g.contentType);
    return new Response(g.body, { headers });
  }
  const obj = await c.env.FILES.get(key).catch(() => null);
  if (!obj) return await tipsHtml(c, c.json({ code: false, data: L.pathNotExists }));
  obj.writeHttpMetadata(headers);
  return new Response(obj.body, { headers });
}

export async function tipsHtml(c: AppContext, res: Response): Promise<Response> {
  let msg = "请求失败";
  try {
    const clone = res.clone();
    const body: any = await clone.json().catch(() => null);
    if (body && typeof body.data === "string" && body.data) msg = body.data;
  } catch {
    /* ignore */
  }
  return new Response(
    `<html><head><meta charset="utf-8"><title>MbesBox</title><style>body{font-family:sans-serif;text-align:center;padding-top:100px;color:#666}</style></head><body>${msg}</body></html>`,
    { headers: { "Content-Type": "text/html;charset=utf-8" } }
  );
}

export function parseDataArr(dataArr: any): { path: string }[] {
  let arr = dataArr;
  if (typeof arr === "string") {
    try {
      arr = JSON.parse(arr);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(arr)) return [];
  const out: { path: string }[] = [];
  for (const it of arr) {
    if (typeof it === "string" && it) out.push({ path: it });
    else if (it && typeof it.path === "string" && it.path) out.push({ path: it.path });
  }
  return out;
}

export function extractShareID(item: any): number | null {
  if (typeof item === "number") return Number.isFinite(item) && item > 0 ? item : null;
  if (typeof item === "string") {
    const n = parseInt(item, 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  if (item && typeof item === "object") {
    if (item.shareID) {
      const n = parseInt(String(item.shareID), 10);
      if (Number.isFinite(n) && n > 0) return n;
    }
    if (typeof item.path === "string") {
      const m = item.path.match(/\{shareItem:(\d+)\}/);
      if (m) return parseInt(m[1], 10);
    }
  }
  return null;
}

export async function checkSetAuthAllow(env: Env, user: AuthUser, path: string, authTo: any[]): Promise<boolean> {
  if (!authTo || authTo.length === 0) return true;
  // 仅部门文档需要检查(个人空间/io 全权限)
  const groupMatch = path.match(/^\{source:(\d+)\}/);
  if (!groupMatch) return true;
  const groupID = parseInt(groupMatch[1], 10);
  const selfAuth = await getGroupAuthValue(env, user, groupID);
  for (const item of authTo) {
    if (!item || !item.authID) continue;
    const row = await env.DB.prepare("SELECT auth FROM auths WHERE id = ?").bind(Number(item.authID)).first<{ auth: number }>().catch(() => null);
    if (!row) continue;
    const targetAuth = Number(row.auth) || 0;
    if ((targetAuth | selfAuth) !== selfAuth) return false;
  }
  return true;
}

export async function resolveShareSourceForUser(env: Env, user: AuthUser, path: string): Promise<{ type: "folder" | "file"; name: string; realPath: string } | null> {
  // 部门/io 虚拟路径: 用 resolveFileSource 解析到 baseKey + relPath
  if (path.startsWith("{source:") || path.startsWith("{io:")) {
    const r = await resolveFileSource(env, user, path);
    if (!r.ok) return null;
    const rel = r.relPath;
    const isFolder = rel.endsWith("/");
    const key = keyFromBase(r.source.baseKey, rel);
    const io = ioClientOf(r.source);
    if (isFolder) {
      const prefix = key.endsWith("/") ? key : key + "/";
      if (io) {
        const listed = await io.list(prefix).catch(() => null);
        if (!listed || (listed.folders.length === 0 && listed.files.length === 0)) return null;
      } else {
        const listed = await env.FILES.list({ prefix, limit: 1 });
        if (listed.objects.length === 0 && (listed.delimitedPrefixes || []).length === 0) return null;
      }
      const name = rel === "/" ? r.source.displayName : rel.split("/").filter(Boolean).pop() || rel;
      return { type: "folder", name, realPath: path };
    }
    if (io) {
      const head = await io.head(key).catch(() => null);
      if (!head) return null;
    } else {
      const obj = await env.FILES.head(key);
      if (!obj) return null;
    }
    const name = rel.split("/").filter(Boolean).pop() || rel;
    return { type: "file", name, realPath: path };
  }

  // 个人空间: 相对路径 (001 中 sourcePath 对文件夹带尾斜杠)
  const norm = normShareSourcePath(path);
  const dirPath = norm.endsWith("/") ? norm : norm + "/";
  const dirKey = getUserFileKey(user.username, dirPath);
  const dirListed = await env.FILES.list({ prefix: dirKey, limit: 1 });
  if (dirListed.objects.length > 0 || (dirListed.delimitedPrefixes || []).length > 0) {
    const name = dirPath.split("/").filter(Boolean).pop() || dirPath;
    return { type: "folder", name, realPath: dirPath };
  }
  const filePath = norm.replace(/\/+$/, "");
  const obj = await env.FILES.head(getUserFileKey(user.username, filePath));
  if (!obj) return null;
  const name = filePath.split("/").filter(Boolean).pop() || filePath;
  return { type: "file", name, realPath: filePath };
}

export function shareZipList(entries: Array<{ name: string; dir: boolean; size: number; mtimeSec: number }>): Record<string, unknown>[] {
  const list: Record<string, unknown>[] = [];
  for (let i = 0; i < entries.length; i++) {
    const en = entries[i];
    const filename = safeZipEntryName(en.name);
    if (!filename) continue;
    list.push({
      filename,
      stored_filename: filename,
      folder: en.dir,
      index: i,
      mtime: en.mtimeSec,
      size: en.size,
    });
  }
  return list;
}

export async function shareRangeRead(c: AppContext, owner: AuthUser, source: SourceRef | null, relPath: string, start: number, endInclusive: number): Promise<ZipCentralRangeResult> {
  const key = shareKeyOf(owner, source, relPath);
  const io = source ? ioClientOf(source) : null;
  if (io) {
    const g = await io.get(key, { range: [start, endInclusive] }).catch(() => null);
    if (!g) return { bytes: null, totalSize: null };
    return { bytes: await shareStreamBytes(g.body), totalSize: g.totalSize ?? null };
  }
  const head = await c.env.FILES.head(key).catch(() => null);
  if (!head) return { bytes: null, totalSize: null };
  const r = await c.env.FILES.get(key, { range: { offset: start, length: endInclusive - start + 1 } }).catch(() => null);
  if (!r) return { bytes: null, totalSize: null };
  return { bytes: new Uint8Array(await r.arrayBuffer()), totalSize: head.size };
}

export async function shareZipObject(c: AppContext, owner: AuthUser, storage: { source: SourceRef | null; relPath: string }, rel: string): Promise<{ key: string; bytes: Uint8Array } | null> {
  const fullRel = shareJoinRel(storage.relPath, rel);
  const io = storage.source ? ioClientOf(storage.source) : null;
  const key = shareKeyOf(owner, storage.source, fullRel);
  if (io) {
    const g = await io.get(key).catch(() => null);
    if (!g) return null;
    return { key, bytes: await shareStreamBytes(g.body) };
  }
  const obj = await c.env.FILES.get(key).catch(() => null);
  if (!obj) return null;
  const bytes = await obj.arrayBuffer().catch(() => null);
  if (!bytes) return null;
  return { key, bytes: new Uint8Array(bytes) };
}

export async function shareFileGetZipInner(c: AppContext, share: ShareRow, owner: AuthUser, storage: { source: SourceRef | null; relPath: string }, rawPath: string): Promise<Response | null> {
  const zipInner = parseZipInnerPath(rawPath);
  if (!zipInner) return null;
  const rel = parseShareLinkRel(share, zipInner.zipPath);
  if (rel === null) return null;
  const zo = await shareZipObject(c, owner, storage, rel);
  if (!zo) return null;
  const zip = await JSZip.loadAsync(zo.bytes, { decodeFileName: zipDecodeFileName });
  const entries = Object.values(zip.files);
  const last = zipInner.indexArray[zipInner.indexArray.length - 1];
  const entry = entries[last];
  if (!entry || entry.dir) return null;
  const entryBytes = await entry.async("uint8array").catch(() => null);
  if (!entryBytes) return null;
  const name = zipInner.name || safeZipEntryName(entry.name);
  const content = new TextDecoder().decode(entryBytes);
  return c.json({
    code: true,
    data: {
      name,
      path: rawPath,
      pathDisplay: name,
      ext: name.includes(".") ? name.split(".").pop()!.toLowerCase() : "",
      size: entryBytes.byteLength,
      charset: "utf-8",
      base64: "0",
      pageInfo: { page: 1, pageNum: 1, pageTotal: 1 },
      content,
    },
  });
}

export async function shareUnzipListHandler(c: AppContext): Promise<Response> {
  const params = await reqParams(c);
  const init = await initShare(c, params);
  if (!init.ok) return init.response;
  const { share, owner, storage } = init;
  const errMsg = authCheck(c, share, "fileget", params);
  if (errMsg) return c.json({ code: false, data: errMsg });

  const path = typeof params.path === "string" ? params.path : "";
  const rel = parseShareLinkRel(share, path);
  if (rel === null) return c.json({ code: false, data: L.pathNotExists });
  const fullRel = shareJoinRel(storage.relPath, rel);

  // 优先只读 central directory (Range 下载, 规避全量下载慢)
  const central = await readZipCentralDirectory({
    readRange: (s, e) => shareRangeRead(c, owner, storage.source, fullRel, s, e),
  }).catch(() => null);
  if (central && central.length > 0) return c.json({ code: true, data: shareZipList(central) });

  // 回退: 全量下载 + JSZip 解析
  const zo = await shareZipObject(c, owner, storage, rel);
  if (!zo) return c.json({ code: false, data: L.pathNotExists });
  const zip = await JSZip.loadAsync(zo.bytes, { decodeFileName: zipDecodeFileName });
  const entries = Object.values(zip.files);
  const list = shareZipList(entries.map((e: any) => ({
    name: e.name,
    dir: e.dir,
    size: e.dir ? 0 : ((e._data?.uncompressedSize ?? 0)),
    mtimeSec: e.date ? Math.floor(e.date.getTime() / 1000) : 0,
  })));
  return c.json({ code: true, data: list });
}

export async function shareTargetMake(env: Env, shareID: number): Promise<Record<string, unknown>[]> {
  const targets = await getShareToList(env.DB, shareID);
  const groupArr: Record<string, unknown>[] = [];
  const userArr: Record<string, unknown>[] = [];
  for (const tt of targets) {
    const auth = { authID: String(tt.authID), authDefine: tt.authDefine };
    if (Number(tt.targetType) === 2) {
      const g = await env.DB.prepare("SELECT id, name FROM groups WHERE id = ?")
        .bind(tt.targetID)
        .first<{ id: number; name: string }>()
        .catch(() => null);
      if (!g) continue;
      groupArr.push({ groupID: g.id, name: g.name, auth });
    } else {
      const u = await env.DB.prepare("SELECT id, name, nickname, avatar FROM users WHERE id = ?")
        .bind(tt.targetID)
        .first<{ id: number; name: string; nickname: string; avatar: string }>()
        .catch(() => null);
      if (!u) continue;
      userArr.push({ userID: u.id, name: u.name, nickName: u.nickname, avatar: u.avatar, auth });
    }
  }
  return [...groupArr, ...userArr];
}

export async function myShareList(env: Env, user: AuthUser, type: string): Promise<Record<string, unknown>> {
  let shares = await listUserShares(env.DB, user.id, type === "link");
  if (type === "to") shares = shares.filter((s) => s.isShareTo === 1);
  else if (type === "") shares = shares.filter((s) => s.isLink === 1 || s.isShareTo === 1);

  const folderList: Record<string, unknown>[] = [];
  const fileList: Record<string, unknown>[] = [];
  let sourceCountGroup = 0;
  let sourceCountIO = 0;

  for (const share of shares) {
    const source = await resolveShareSource(env, user, share);
    if (!source) continue; // 源不存在/无权限 -> 001 notExist, 跳过
    const isFolder = source.type === "folder";
    const item: Record<string, unknown> = {
      shareID: share.shareID,
      title: share.title,
      isLink: share.isLink,
      isShareTo: share.isShareTo,
      password: share.password,
      timeTo: share.timeTo,
      numView: share.numView,
      numDownload: share.numDownload,
      options: shareOptions(share),
      userID: share.userID,
      sourceID: share.sourceID,
      sourcePath: share.sourcePath,
      url: share.url,
      createTime: toUnix(share.createTime),
      modifyTime: toUnix(share.modifyTime),

      name: source.name,
      path: share.sourcePath,
      pathDisplay: share.title || source.name,
      type: source.type,
      isFolder,
      ext: isFolder ? "folder" : source.name.includes(".") ? source.name.split(".").pop()!.toLowerCase() : "",
      size: 0,
      isReadable: true,
      isWriteable: true,
      // 001 中该字段由 Source 模型按“源是否属于部门空间”填充;
      // Worker 未实现部门空间存储, 分享源均为个人/IO 源 -> 恒为 null (归入 selfData 分组)
      groupParentLevel: null,

      sharePath: `{shareItem:${share.shareID}}` + (isFolder ? "/" : ""),
      shareInfo: { ...share, options: shareOptions(share) },
      shareUser: shareUserInfo(user),
      shareFromShow: true,
      sourceInfo: { shareIsRoot: true },
      shareTarget: await shareTargetMake(env, share.shareID),
    };
    (isFolder ? folderList : fileList).push(item);
    if (!share.sourceID || String(share.sourceID) === "0") sourceCountIO++;
    if (item.groupParentLevel) sourceCountGroup++;
  }

  const result: Record<string, unknown> = {
    fileList,
    folderList,
    pageInfo: {
      totalNum: folderList.length + fileList.length,
      pageNum: 5000,
      page: 1,
      pageTotal: 1,
    },
  };

  const groupShow: Record<string, unknown>[] = [
    {
      type: "selfData",
      title: t("explorer.pathGroup.shareSelf"),
      filter: { groupParentLevel: "_null_", sourceID: "" },
    },
    {
      type: "groupData",
      title: t("explorer.pathGroup.shareGroup"),
      filter: { groupParentLevel: "", sourceID: "" },
    },
    {
      type: "ioData",
      title: t("admin.storage.localStore") + "/IO",
      filter: { sourceID: "_null_" },
    },
  ];
  const length = folderList.length + fileList.length;
  const show = groupShow.filter((g) => g.type !== "groupData" || sourceCountGroup > 0)
    .filter((g) => g.type !== "ioData" || sourceCountIO > 0);
  if (length > 3 && show.length > 1) result.groupShow = show;
  return result;
}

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

