/**
 * Explorer core helpers (extracted from explorer-api.ts).
 */
/**
 * Explorer API - file operations for 003 SPA
 *
 * Frontend contract (decoded from static/app/dist):
 *  - All data requests go through `requestSend` -> `urlMake` -> `ajax`.
 *  - URL is `{API_HOST}?MOD/ST/ACT` (route only, no business params in query).
 *  - Method is POST with `application/x-www-form-urlencoded` body (jQuery default).
 *  - Scalar params are strings; object/array params (e.g. `dataArr`) are
 *    JSON-encoded strings by `requestFilterParam`.
 *  - Both the main list and the sidebar tree use `explorer/list/path`.
 *  - `fileDownload` / `fileOut` are GET links built via `urlMake` (params in query).
 */
import { sha256Hex } from "../lib/hash";
import { Hono } from "hono";
import type { Context } from "hono";
import JSZip from "jszip";
import { authRequired } from "../lib/auth";
import type { AuthUser } from "../lib/auth";
import { hashPassword, verifyPassword } from "../lib/auth";
import { keyFromBase, listDirectory, listAllFiles, deleteDirectory, getFileMimeType, cleanupStaleUploadTmp } from "../lib/r2";
import { resolveFileSource, userSource, toRealPath, groupChainMeta, pathSourceID } from "../lib/source";
import type { SourceRef } from "../lib/source";
import { getGroupAuthValue, getPersonalAuthValue, hasAuth, sourceAuthValueOf, AUTH_SHOW, AUTH_VIEW, AUTH_DOWNLOAD, AUTH_UPLOAD, AUTH_EDIT, AUTH_REMOVE, AUTH_SHARE, AUTH_ROOT } from "../lib/source-auth";
import { sizeFormat, gbLimit } from "../lib/limit";
import { addAuditLog, getFavorites, getUserOption, setUserOption, deleteUserOption, getUserTags, getTagSources, getSetting, getDefaultIoSource, getIoSourceById, getIoSourceList, getPluginMeta, setVerifyCode, getVerifyCode, deleteVerifyCode, getSourceMeta, setSourceMeta, setSourceMetaBulk } from "../lib/db";
import { getGroupTag, sourceTagMap, getTags, isGroupAdmin } from "../lib/group-tag";
import { ioClientOf } from "../lib/io";
import type { IoClient } from "../lib/io";
import { readZipCentralDirectory } from "../lib/zip-central";
import type { ZipCentralRangeResult } from "../lib/zip-central";
import { ALL_PLUGINS, loadPluginPackage, defaultPluginConfig, normalizePluginConfig } from "../lib/plugins";
import { getStaticHost, getAppHost } from "../lib/user-system";
import { applyPathInfoCover, applyPathInfoCoverBatch } from "../lib/user-view";
import { applyClientThumbCovers } from "../lib/file-thumb";
import { applySourceSecret, applySourceSecretBatch, applySourceSecretItem } from "../lib/source-secret";
import { applyShareInfoBatch, applyHistoryCountBatch } from "../lib/list-extra";
import { isAdministrator, hasRolePermission, roleAllowsAction } from "../lib/auth-role";
import { taskResultSet } from "../lib/task-result-cache";
import { listViewSave, listViewApply } from "../lib/list-view";
import { mcryptEncode, mcryptDecode, hashSimpleBytes } from "../lib/mcrypt";
import { shareLinkPathInfo } from "../lib/share-core";
import { parseShareItemPath, listUserShareVirtual, listShareItemDir, listShareToMeVirtual, shareItemFileOut } from "../lib/share-virtual";
import { checkAllowPassword, folderPasswordNeed, folderPasswordChildNeed, parentVirtualDir } from "../lib/folder-password";
import { t } from "../lib/i18n";
import { nowSec, toUnix } from "../lib/time";
import { safeZipEntryName, zipDecodeFileName, parseZipInnerPath } from "../lib/zip-path";
import { decodeBytesToUtf8, encodeUtf8ToBytes } from "../lib/charset";
import { buildS3Config, s3PresignPut, s3CreateMultipart, s3ListParts, s3SignedHeaders, s3ObjectUrl } from "../lib/s3";
import { reqParams } from "../lib/http";
import { headObject, mapSourceIDToPaths, readObjectRangeWithTotal, toR2LikeObject, parseDataArr, normDirPath, uploadPathAllowReplace, externalIoOf, uniqueNameInDirSrc, renameWithExt, streamToBytes, fileSourceID, displayPath, kodFileType, readObjectBytes, writeObject, fileHashLink, uploadInfoJson, listAllKeys, decodeBase64, readZipInnerEntry } from "../lib/explorer-fs";
import { requireSourceAuth, sourceUsedSize, ioSourceUsedSize, ioSpaceUsed, checkSpaceQuota, invalidateSpaceUsageByBase, invalidateAllSpaceUsage, isSourceRootPath, rootDisabledActions } from "../lib/explorer-space";
import { explorerRoleGuard } from "../routes/explorer-guard";
import { saveFileHistory } from "../lib/explorer-history";
import { listSearchData } from "../lib/explorer-search";

export type Vars = { currentUser: import("../lib/auth").AuthUser };

export type AppContext = any;

export function htmlEntities(s: string): string {
  return (s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

export async function listRelAll(c: AppContext, src: SourceRef, relPath: string): Promise<Array<{ key: string; rel: string }>> {
  const key = keyFromBase(src.baseKey, relPath);
  const prefix = key.endsWith("/") ? key : key + "/";
  const io = ioClientOf(src);
  if (io) {
    const all = await io.listAll(prefix);
    return all.map((o) => ({ key: o.key, rel: o.key.slice(prefix.length) }));
  }
  const keys = await listAllKeys(c.env.FILES, prefix);
  return keys.map((k) => ({ key: k, rel: k.slice(prefix.length) }));
}

export async function copyObjectCross(c: AppContext, src: SourceRef, srcRel: string, dst: SourceRef, dstRel: string): Promise<boolean> {
  const sio = ioClientOf(src);
  const dio = ioClientOf(dst);
  const sKey = keyFromBase(src.baseKey, srcRel);
  const dKey = keyFromBase(dst.baseKey, dstRel);
  if (sio && dio && src.sourceId === dst.sourceId) {
    try {
      await sio.copy(sKey, dKey);
      return true;
    } catch {
      /* fall through to byte copy */
    }
  }
  const bytes = await readObjectBytes(c, src, srcRel);
  if (!bytes) return false;
  return writeObject(c, dst, dstRel, bytes);
}

export async function copyRelCross(c: AppContext, src: SourceRef, srcRel: string, dst: SourceRef, destDir: string): Promise<boolean> {
  const parts = srcRel.split("/").filter(Boolean);
  if (!parts.length) return false;
  const name = parts.pop()!;
  const destRel = destDir + name + (srcRel.endsWith("/") ? "/" : "");
  if (srcRel.endsWith("/")) {
    const items = await listRelAll(c, src, srcRel);
    for (const it of items) {
      if (!it.rel || it.rel.split("/").some((seg: string) => seg.startsWith("."))) continue;
      const ok = await copyObjectCross(c, src, srcRel + it.rel, dst, destRel + it.rel);
      if (!ok) return false;
    }
    return true;
  }
  return copyObjectCross(c, src, srcRel, dst, destRel);
}

export async function moveRelCross(c: AppContext, src: SourceRef, srcRel: string, dst: SourceRef, destDir: string): Promise<boolean> {
  const ok = await copyRelCross(c, src, srcRel, dst, destDir);
  if (!ok) return false;
  const io = ioClientOf(src);
  if (srcRel.endsWith("/")) {
    const key = keyFromBase(src.baseKey, srcRel);
    if (io) await io.deleteDir(key.endsWith("/") ? key : key + "/");
    else await deleteDirectory(c.env.FILES, key.endsWith("/") ? key : key + "/");
  } else {
    const key = keyFromBase(src.baseKey, srcRel);
    if (io) await io.delete(key);
    else await c.env.FILES.delete(key);
  }
  return true;
}

export type ExplorerPath = {
  kind: "root" | "recycle" | "fav" | "fileType" | "fileTag" | "recent" | "block" | "virtual" | "real";
  realPath: string;
  typeId?: string;
  blockId?: string;
  tagId?: string;
  thisPath: string;
};

export function parseExplorerPath(raw: string): ExplorerPath {
  let p = (raw || "").replace(/\\/g, "/").replace(/\/+/g, "/");
  if (!p) p = "/";
  const blockMatch = p.match(/^\{block:(\w+)\}\/?$/);
  if (blockMatch) {
    return { kind: "block", realPath: "/", blockId: blockMatch[1], thisPath: p };
  }
  // {block:safe}/sub/path - 私密保险箱子目录
  const safeSubMatch = p.match(/^\{block:safe\}\/(.*)$/);
  if (safeSubMatch) {
    const rest = safeSubMatch[1].replace(/\/+$/, "");
    return { kind: "root", realPath: rest ? "/" + rest : "/", thisPath: p };
  }
  // {block:safe:<uid>}/... - 管理员访问指定用户的私密保险箱 (ADMIN_ALLOW_USER_SAFE 开关)
  const safeUserMatch = p.match(/^\{block:safe:(\d+)\}(?:\/(.*))?$/);
  if (safeUserMatch) {
    const rest = (safeUserMatch[2] || "").replace(/\/+$/, "");
    return { kind: "root", realPath: rest ? "/" + rest : "/", thisPath: p };
  }
  // {source:user:<uid>}/... - 管理员访问指定用户的个人空间 (ADMIN_ALLOW_USER_SAFE 开关)
  const srcUserMatch = p.match(/^\{source:user:(\d+)\}(.*)$/);
  if (srcUserMatch) {
    const rest = srcUserMatch[2].replace(/^\/+/, "");
    return { kind: "root", realPath: rest ? "/" + rest : "/", thisPath: p };
  }
  // {io:ID} external storage mount (S3 etc.)
  const ioMatch = p.match(/^\{io:(\d+)\}(.*)$/);
  if (ioMatch) {
    const rest = ioMatch[2].replace(/^\/+/, "");
    return { kind: "root", realPath: rest ? "/" + rest : "/", thisPath: p };
  }
  // {source:home} / {source:ID} map to the user's own space root;
  // a trailing subpath (e.g. {source:home}/桌面/) is kept as a real path.
  const srcMatch = p.match(/^\{source:(home|\d+)\}(.*)$/);
  if (srcMatch) {
    const rest = srcMatch[2].replace(/^\/+/, "");
    const realPath = rest ? "/" + rest : "/";
    return { kind: "root", realPath, thisPath: p };
  }
  if (p.startsWith("{userRecycle}") || p.startsWith("{io:systemRecycle}")) {
    return { kind: "recycle", realPath: "/", thisPath: p };
  }
  if (p.startsWith("{userFav}")) {
    return { kind: "fav", realPath: "/", thisPath: p };
  }
  const ft = p.match(/^\{userFileType:(\w+)\}/);
  if (ft) {
    return { kind: "fileType", realPath: "/", typeId: ft[1], thisPath: p };
  }
  const tag = p.match(/^\{userFileTag:([^/}]+)\}/);
  if (tag) {
    return { kind: "fileTag", realPath: "/", tagId: tag[1], thisPath: p };
  }
  if (p.startsWith("{userRencent}")) {
    return { kind: "recent", realPath: "/", thisPath: p };
  }
  if (p.startsWith("{")) {
    return { kind: "virtual", realPath: "/", thisPath: p };
  }
  if (!p.startsWith("/")) p = "/" + p;
  return { kind: "real", realPath: p, thisPath: p };
}

export const DESKTOP_FOLDER = "桌面";

export async function ensureDesktopFolder(env: Env, baseKey: string): Promise<void> {
  const key = keyFromBase(baseKey, "/" + DESKTOP_FOLDER + "/.keep");
  try {
    const existing = await env.FILES.head(key);
    if (!existing) await env.FILES.put(key, "");
  } catch {
    // ignore transient storage errors; the folder will be created on first write
  }
}

export function itemPathDisplay(path: string, pathDisplayBase?: string): string {
  if (pathDisplayBase) {
    const rel = path.replace(/^\{(?:source:[^}]+|io:\d+)\}/, "");
    return pathDisplayBase + rel;
  }
  return displayPath(path);
}

export function ioTypeLabel(driver: string): string {
  const name = String(driver || "");
  if (!name) return "";
  const key = "admin.storage." + name.toLowerCase();
  const val = t(key);
  return val && val !== key ? val : name;
}

export function folderItem(name: string, dirPath: string, targetID?: string | number, pathDisplayBase?: string, targetType: string = "user"): Record<string, unknown> {
  const path = dirPath + name + "/";
  return {
    name,
    path,
    pathDisplay: itemPathDisplay(path, pathDisplayBase),
    type: "folder",
    isFolder: true,
    isParent: true,
    hasChildren: true,
    isWriteable: true,
    isReadable: true,
    isTruePath: true,
    sourceID: fileSourceID(path),
    targetType,
    targetID,
    ext: "",
    size: 0,
    modifyTime: nowSec(),
    createTime: nowSec(),
  };
}

export function fileItem(obj: R2Object, dirPath: string, targetID?: string | number, pathDisplayBase?: string, targetType: string = "user"): Record<string, unknown> {
  const name = obj.key.split("/").pop() || obj.key;
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  const path = dirPath + name;
  return {
    name,
    path,
    pathDisplay: itemPathDisplay(path, pathDisplayBase),
    type: "file",
    typeCat: kodFileType(name),
    isFolder: false,
    isWriteable: true,
    isReadable: true,
    isTruePath: true,
    sourceID: fileSourceID(path),
    targetType,
    targetID,
    ext,
    size: obj.size,
    modifyTime: toUnix(obj.uploaded),
    createTime: nowSec(),
  };
}

export async function applySystemLockBatch(db: D1Database, userId: number, items: any[]): Promise<void> {
  if (!items.length) return;
  const ids = items.map((it) => String(it?.sourceID ?? "")).filter(Boolean);
  if (!ids.length) return;
  const map: Record<string, { lock: string; time: string }> = {};
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const rs = await db.prepare(
      `SELECT sourceID, key, value FROM source_meta WHERE sourceID IN (${chunk.map(() => "?").join(",")}) AND key IN ('systemLock','systemLockTime')`
    ).bind(...chunk).all<any>();
    for (const r of rs.results || []) {
      const id = String(r.sourceID);
      map[id] = map[id] || { lock: "", time: "" };
      if (r.key === "systemLock") map[id].lock = String(r.value ?? "");
      if (r.key === "systemLockTime") map[id].time = String(r.value ?? "");
    }
  }
  const ttlRaw = parseInt(String((await getSetting(db, "fileEditLockTimeout")) ?? ""), 10);
  const timeout = Number.isFinite(ttlRaw) && ttlRaw > 0 ? ttlRaw : 1200;
  const now = nowSec();
  for (const it of items) {
    const m = map[String(it?.sourceID ?? "")];
    if (!m || !m.lock || m.lock === "0") continue;
    const lockAt = parseInt(m.time || "0", 10) || 0;
    if (lockAt > 0 && now - lockAt > timeout) continue; // 锁已超时失效
    it.metaInfo = { ...(it.metaInfo || {}), systemLock: m.lock, systemLockTime: lockAt || m.time };
    if (String(m.lock) !== String(userId)) it.isWriteable = false;
  }
}

export function emptyListData(thisPath: string, name?: string, targetID?: string | number): Record<string, unknown> {
  return {
    current: {
      name: name || "",
      path: thisPath,
      pathDisplay: displayPath(thisPath),
      type: "folder",
      isFolder: true,
      isWriteable: true,
      isReadable: true,
      isTruePath: true,
      targetType: "user",
      targetID,
    },
    folderList: [],
    fileList: [],
    groupList: [],
    pageInfo: { totalNum: 0, pageNum: 500, page: 1, pageTotal: 1 },
    thisPath,
    targetSpace: { sizeMax: 0, sizeUse: 0 },
  };
}

export async function pathParseOexe(bucket: R2Bucket, baseKey: string, item: any): Promise<void> {
  if (item.ext !== "oexe" || !item.size || item.size > 1024 * 1024) return;
  const key = keyFromBase(baseKey, toRealPath(item.path));
  let obj: R2ObjectBody | null;
  try {
    obj = await bucket.get(key);
  } catch {
    return;
  }
  if (!obj) return;
  let text: string;
  try {
    text = await obj.text();
  } catch {
    return;
  }
  if (!text) return;
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object") return;
  item.oexeContent = parsed;
}

export function rootName(user: Vars["currentUser"]): string {
  return "个人空间";
}

export async function groupChain(env: Env, groupID: number): Promise<{ id: number; name: string }[]> {
  const chain: { id: number; name: string }[] = [];
  let cur: number | null = groupID;
  let guard = 0;
  while (cur && guard++ < 20) {
    const g: any = await env.DB.prepare("SELECT id, name, parent_id FROM groups WHERE id = ?")
      .bind(cur)
      .first()
      .catch(() => null);
    if (!g) break;
    chain.unshift({ id: g.id, name: g.name });
    cur = g.parent_id;
  }
  return chain;
}

export const RECYCLE_FOLDER = ".recycle";

export type RecycleMap = Record<string, string>;

export async function readRecycleList(db: D1Database, userId: number): Promise<RecycleMap> {
  const raw = await getUserOption(db, userId, "recycleList", "recycle");
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw);
    return obj && typeof obj === "object" ? (obj as RecycleMap) : {};
  } catch {
    return {};
  }
}

export async function writeRecycleList(db: D1Database, userId: number, list: RecycleMap) {
  const json = JSON.stringify(list);
  if (json.length > 1024 * 1024) throw new Error("explorer.recycleClearForce");
  await setUserOption(db, userId, "recycleList", json, "recycle");
}

export function recycleRootVPath(source: SourceRef): string {
  return `{source:${source.sourceId}}/${RECYCLE_FOLDER}/`;
}

export async function uniqueNameInDir(bucket: R2Bucket, baseKey: string, destDir: string, name: string): Promise<string> {
  const isFolder = name.endsWith("/");
  const clean = isFolder ? name.slice(0, -1) : name;
  let candidate = clean;
  let i = 1;
  for (;;) {
    const key = keyFromBase(baseKey, destDir + candidate + (isFolder ? "/" : ""));
    const exists = await bucket.head(key).catch(() => null);
    if (!exists) return candidate + (isFolder ? "/" : "");
    candidate = isFolder ? `${clean}_${i}` : renameWithExt(clean, i);
    i++;
  }
}

export async function moveToRecycle(c: AppContext, user: Vars["currentUser"], source: SourceRef, relPath: string, originalVPath: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const srcName = relPath.split("/").filter(Boolean).pop() || relPath;
  const isFolder = relPath.endsWith("/");
  const targetName = await uniqueNameInDir(c.env.FILES, source.baseKey, `/${RECYCLE_FOLDER}/`, srcName + (isFolder ? "/" : ""));
  const recycleVPath = recycleRootVPath(source) + targetName;

  const list = await readRecycleList(c.env.DB, user.id);
  list[recycleVPath] = originalVPath;
  try {
    await writeRecycleList(c.env.DB, user.id, list);
  } catch (err: any) {
    return { ok: false, error: err.message };
  }

  const movedName = await movePathSafe(c.env.FILES, source.baseKey, relPath, source.baseKey, `/${RECYCLE_FOLDER}/`, targetName);
  if (!movedName) {
    delete list[recycleVPath];
    await writeRecycleList(c.env.DB, user.id, list).catch(() => undefined);
    return { ok: false, error: "移动失败" };
  }
  return { ok: true };
}

export async function selfHealRecycle(c: AppContext, user: Vars["currentUser"], list: RecycleMap, recyclePath: string): Promise<RecycleMap> {
  const src = await resolveFileSource(c.env, user, recyclePath);
  if (!src.ok) return list;
  const prefix = keyFromBase(src.source.baseKey, `/${RECYCLE_FOLDER}/`);
  const bucket = c.env.FILES;
  let keys: string[] = [];
  let cursor: string | undefined;
  try {
    do {
      const batch = await bucket.list({ prefix, cursor });
      keys.push(...batch.objects.map((o: { key: string }) => o.key));
      cursor = batch.truncated ? batch.cursor : undefined;
    } while (cursor);
  } catch {
    return list;
  }
  let changed = false;
  for (const key of keys) {
    const rel = key.slice(prefix.length);
    if (!rel) continue;
    const segs = rel.split("/").filter(Boolean);
    if (segs.length !== 1) continue;
    const name = segs[0];
    const isFolder = rel.endsWith("/");
    const vpath = `{source:${src.source.sourceId}}/${RECYCLE_FOLDER}/` + name + (isFolder ? "/" : "");
    if (!list[vpath]) {
      list[vpath] = vpath;
      changed = true;
    }
  }
  if (changed) {
    await writeRecycleList(c.env.DB, user.id, list);
  }
  return list;
}

export async function listRecycleData(c: AppContext, user: Vars["currentUser"], thisPath: string): Promise<Record<string, unknown>> {
  const list = await selfHealRecycle(c, user, await readRecycleList(c.env.DB, user.id), thisPath);
  const folderList: Record<string, unknown>[] = [];
  const fileList: Record<string, unknown>[] = [];
  const removeKeys: string[] = [];

  for (const [recycleVPath, originalVPath] of Object.entries(list)) {
    const src = await resolveFileSource(c.env, user, recycleVPath);
    if (!src.ok) {
      removeKeys.push(recycleVPath);
      continue;
    }
    const key = keyFromBase(src.source.baseKey, src.relPath);
    const isFolder = src.relPath.endsWith("/");
    let exists = true;
    let objSize = 0;
    let objTime: Date | null = null;
    if (isFolder) {
      const listed = await c.env.FILES.list({ prefix: key.endsWith("/") ? key : key + "/", limit: 1 }).catch(() => null);
      if (!listed || listed.objects.length === 0) exists = false;
    } else {
      const obj = await c.env.FILES.head(key).catch(() => null);
      if (!obj) exists = false;
      else {
        objSize = obj.size;
        objTime = obj.uploaded;
      }
    }
    if (!exists) {
      removeKeys.push(recycleVPath);
      continue;
    }
    const name = originalVPath.split("/").filter(Boolean).pop() || src.relPath.split("/").filter(Boolean).pop() || "";
    const base: Record<string, unknown> = {
      name,
      path: recycleVPath,
      pathDisplay: originalVPath.replace(/\/+$/, ""),
      type: isFolder ? "folder" : "file",
      typeCat: isFolder ? "" : kodFileType(name),
      isFolder,
      isWriteable: true,
      isReadable: true,
      isTruePath: true,
      sourceID: fileSourceID(recycleVPath),
      ext: isFolder ? "" : name.includes(".") ? name.split(".").pop()!.toLowerCase() : "",
      size: isFolder ? 0 : objSize,
      modifyTime: toUnix(objTime),
      createTime: nowSec(),
    };
    if (isFolder) folderList.push(base);
    else fileList.push(base);
  }

  if (removeKeys.length > 0) {
    const cleaned: RecycleMap = { ...list };
    for (const k of removeKeys) delete cleaned[k];
    await writeRecycleList(c.env.DB, user.id, cleaned).catch(() => undefined);
  }

  const totalNum = folderList.length + fileList.length;
  return {
    current: { name: "回收站", path: thisPath, pathDisplay: "回收站", type: "folder", isFolder: true, isWriteable: true, isReadable: true, isTruePath: true },
    folderList,
    fileList,
    groupList: [],
    pageInfo: { totalNum, pageNum: 500, page: 1, pageTotal: Math.max(1, Math.ceil(totalNum / 500)) },
    thisPath,
    targetSpace: { sizeMax: 0, sizeUse: 0 },
  };
}

export const FILE_TYPE_BLOCKS: { key: string; name: string; ext: string }[] = [
  { key: "doc", name: "文档", ext: "txt,md,pdf,ofd,doc,docx,xls,xlsx,ppt,pptx,xps,pps,ppsx,ods,odt,odp,docm,dot,dotm,xlsb,xlsm,mht,djvu,wps,dpt,csv,et,ett,pages,numbers,key,dotx,vsd,vsdx,mpp" },
  { key: "image", name: "图片", ext: "jpg,jpeg,png,gif,bmp,ico,svg,webp,tif,tiff,cdr,svgz,xbm,eps,pjepg,heic,raw,psd,ai" },
  { key: "music", name: "音乐", ext: "mp3,wav,wma,m4a,ogg,omf,amr,aa3,flac,aac,cda,aif,aiff,mid,ra,ape" },
  { key: "movie", name: "视频", ext: "mp4,flv,rm,rmvb,avi,mkv,mov,f4v,mpeg,mpg,vob,wmv,ogv,webm,3gp,mts,m2ts,m4v,mpe,3g2,asf,dat,asx,wvx,mpa" },
  { key: "zip", name: "压缩包", ext: "zip,gz,rar,iso,tar,7z,ar,bz,bz2,xz,arj" },
  { key: "others", name: "其他", ext: "" },
];

export function blockName(id: string): string {
  const map: Record<string, string> = {
    root: "全部",
    files: "位置",
    tools: "工具",
    fileType: "文件类型",
    fileTag: "个人标签",
    driver: "挂载",
    safe: "私密保险箱",
  };
  return map[id] || "全部";
}

export async function safePathState(db: D1Database, userId: number): Promise<string> {
  const open = await getUserOption(db, userId, "safe_open", "safe");
  if (open !== "1") return "isNotOpen";
  const unlocked = await getUserOption(db, userId, "safe_unlocked", "safe");
  return unlocked === "1" ? "isLogin" : "isNotLogin";
}

export function blockItems(): Record<string, any> {
  return {
    files: { name: "位置", open: true },
    tools: { name: "工具", open: true },
    fileType: { name: "文件类型", open: false, children: true, pathDesc: "按文件类型浏览" },
    fileTag: { name: "个人标签", open: false, children: true, pathDesc: "按标签浏览" },
    driver: { name: "挂载 (admin)", open: false, pathDesc: "存储挂载" },
  };
}

export async function blockRoot(c: AppContext, user: Vars["currentUser"], isAdmin: boolean): Promise<any[]> {
  const items = blockItems();
  if (!isAdmin) delete items.driver;
  const result: any[] = [];
  for (const [type, item] of Object.entries(items)) {
    const block: any = { ...item, path: `{block:${type}}/`, type: "folder", isParent: true };
    if (block.open || block.children) {
      // 嵌套为 {folderList:[...]} 结构，前端 dataFilterTree 会递归生成
      // _itemDataBefore/isParent/pathFather，既支持展开也支持直点导航。
      block.children = { folderList: await blockChildren(c, user, type, isAdmin), fileList: [], groupList: [] };
    }
    result.push(block);
  }
  return result;
}

export async function blockFiles(c: AppContext, user: Vars["currentUser"]): Promise<any[]> {
  const list: any[] = [
    { name: "收藏夹", path: "{userFav}/", pathDesc: "我的收藏", type: "folder", isParent: true },
    { name: "个人空间", path: "{source:home}/", sourceRoot: "userSelf", open: true, pathDesc: "个人空间", type: "folder", isParent: true },
    { name: "我的部门", path: "{groupRootSelf}/", pathDesc: "所在部门", type: "folder", isParent: true },
    { name: "分享给我的", path: "{shareToMe}/", pathDesc: "他人分享", type: "folder", isParent: true },
    {
      name: "私密保险箱", path: "{block:safe}/", sourceAt: "pathSafeSpace",
      pathSafe: await safePathState(c.env.DB, user.id), icon: "user-folder-safe",
      pathDesc: "私密保险箱", type: "folder", isParent: true,
    },
  ];
  // 子目录通过 {source:home} 等路径异步加载，避免嵌套 children 缺失 _itemDataBefore。
  return list;
}

export function blockTools(): any[] {
  return [
    { name: "最近文档", path: "{userRencent}/", pathDesc: "最近使用", type: "folder", isParent: true },
    { name: "我的相册", path: "{userFileType:photo}/", pathDesc: "图片视频", type: "folder", isParent: true },
    { name: "我分享的", path: "{userShare}/", pathDesc: "分享给他人", type: "folder", isParent: true },
    { name: "外链分享", path: "{userShareLink}/", pathDesc: "外链文件", type: "folder", isParent: true },
    { name: "回收站", path: "{userRecycle}/", pathDesc: "已删除文件", type: "folder", isParent: true },
  ];
}

export function blockFileType(): any[] {
  return FILE_TYPE_BLOCKS.map((t) => ({
    name: t.name,
    path: `{userFileType:${t.key}}/`,
    ext: t.ext,
    extType: t.key,
    type: "folder",
  }));
}

export async function blockFileTag(c: AppContext, user: Vars["currentUser"]): Promise<any[]> {
  const tags = await getUserTags(c.env.DB, user.id);
  const list: any[] = [];
  for (const t of tags as any[]) {
    const sources = await getTagSources(c.env.DB, user.id, t.id);
    list.push({
      name: t.name,
      path: `{userFileTag:${t.id}}/`,
      icon: `tag-label label ${t.style || "label-grey-normal"}`,
      tagInfo: t,
      tagHas: sources.length,
      pathDesc: "按个人标签筛选",
      type: "folder",
    });
  }
  return list;
}

export async function blockDriver(c: AppContext, user: Vars["currentUser"]): Promise<any[]> {
  const isAdmin = user.role === "admin";
  const list = await getIoSourceList(c.env.DB);
  const out: any[] = [];
  for (const s of list) {
    if (parseInt(String(s.status ?? "0"), 10) !== 1) continue;
    const system = parseInt(String(s.system ?? "0"), 10) === 1;
    // 系统内置存储(R2 本地)仅管理员可见, 避免普通用户绕开个人空间前缀
    if (system && !isAdmin) continue;
    out.push({
      name: s.name,
      path: `{io:${s.id}}/`,
      type: "folder",
      isFolder: true,
      isParent: true,
      // 001 listDriver::driverMake: ioType 为驱动类型文案, ioDriver 为驱动原始名
      ioType: ioTypeLabel(String(s.driver || "")),
      ioDriver: s.driver,
      driverType: s.driver,
      ioIsSystem: system ? 1 : 0,
      icon: "io-" + String(s.driver || "").toLowerCase(),
      size: await ioSourceUsedSize(c.env, s),
      driverSpace: Math.round(parseInt(String(s.size_max ?? "0"), 10) * 1024 * 1024 * 1024),
      pathDesc: system ? `系统存储: ${s.name}` : `挂载存储: ${s.name}`,
    });
  }
  return out;
}

export async function blockChildren(c: AppContext, user: Vars["currentUser"], type: string, isAdmin: boolean): Promise<any[]> {
  switch (type) {
    case "root": return blockRoot(c, user, isAdmin);
    case "files": return blockFiles(c, user);
    case "tools": return blockTools();
    case "fileType": return blockFileType();
    case "fileTag": return blockFileTag(c, user);
    case "driver": return blockDriver(c, user);
    case "safe": return blockSafe(c, user);
    default: return [];
  }
}

export async function blockSafe(c: AppContext, user: Vars["currentUser"]): Promise<any[]> {
  const baseKey = `__safe__/${user.id}/`;
  const res = await listDirectory(c.env.FILES, baseKey, "/").catch(() => ({ folders: [], files: [] }));
  const virtualDir = "{block:safe}/";
  const items: any[] = res.folders
    .map((f: any) => f.key.split("/").filter(Boolean).pop() || "")
    .filter((name: string) => name && !name.startsWith("."))
    .map((name: string) => folderItem(name, virtualDir, user.id, "私密保险箱"));
  for (const f of res.files) {
    const n = f.key.split("/").pop() || "";
    if (n === ".keep" || n.endsWith(".keep") || n.startsWith(".")) continue;
    const item = fileItem(f, virtualDir, user.id, "私密保险箱");
    await pathParseOexe(c.env.FILES, baseKey, item);
    items.push(item);
  }
  return items;
}

export async function listBlockData(c: AppContext, user: Vars["currentUser"], parsed: ExplorerPath): Promise<Record<string, unknown>> {
  const blockId = parsed.blockId || "root";
  const isAdmin = user.role === "admin";
  const folderList = await blockChildren(c, user, blockId, isAdmin);
  const data: Record<string, unknown> = {
    current: { name: blockName(blockId), path: parsed.thisPath, pathDisplay: displayPath(parsed.thisPath), type: "folder", isFolder: true, isWriteable: true, isReadable: true, isTruePath: true },
    folderList,
    fileList: [],
    groupList: [],
    pageInfo: { totalNum: folderList.length, pageNum: 500, page: 1, pageTotal: Math.max(1, Math.ceil(folderList.length / 500)) },
    thisPath: parsed.thisPath,
    targetSpace: { sizeMax: 0, sizeUse: 0 },
  };
  if (blockId === "safe") data.pathSafe = await safePathState(c.env.DB, user.id);
  return data;
}

export async function listFilesByType(c: AppContext, user: Vars["currentUser"], parsed: ExplorerPath): Promise<Record<string, unknown>> {
  const typeId = parsed.typeId || "";
  const all = await listAllFiles(c.env.FILES, userSource(user).baseKey).catch(() => [] as R2Object[]);
  const fileList: Record<string, unknown>[] = [];
  for (const o of all) {
    // 跳过文件夹占位对象（R2 中以 / 结尾的 key），避免文件夹被当作文件列入类型分类
    if (o.key.endsWith("/")) continue;
    const rel = o.key.slice(o.key.indexOf("/") + 1);
    const name = rel.split("/").pop() || rel;
    if (!name) continue;
    const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
    const cat = kodFileType(name);
    const match = typeId === "photo" ? cat === "image" || cat === "movie" : cat === typeId;
    if (!match) continue;
    fileList.push({
      name,
      path: "{source:home}/" + rel,
      pathDisplay: displayPath("{source:home}/" + rel),
      type: "file",
      typeCat: cat,
      isFolder: false,
      isWriteable: true,
      isReadable: true,
      isTruePath: true,
      sourceID: fileSourceID("{source:home}/" + rel),
      ext,
      size: o.size,
      modifyTime: toUnix(o.uploaded),
      createTime: nowSec(),
    });
  }
  const typeNames: Record<string, string> = { photo: "我的相册", doc: "文档", image: "图片", music: "音乐", movie: "视频", zip: "压缩包", others: "其他" };
  const typeName = typeNames[typeId] || "文件";
  const totalNum = fileList.length;
  // 自定义封面 + fileThumb 插件(浏览器端转码): 分类目录与普通目录同样需要注入, 否则 pdf/psd/heic 等无封面
  await applyPathInfoCoverBatch(c.env.DB, fileList, getAppHost(c));
  await applyClientThumbCovers(c.env.DB, fileList, getAppHost(c));
  return {
    current: { name: typeName, path: parsed.thisPath, pathDisplay: displayPath(parsed.thisPath), type: "folder", isFolder: true, isWriteable: true, isReadable: true, isTruePath: true },
    folderList: [],
    fileList,
    groupList: [],
    pageInfo: { totalNum, pageNum: 500, page: 1, pageTotal: Math.max(1, Math.ceil(totalNum / 500)) },
    thisPath: parsed.thisPath,
    targetSpace: { sizeMax: 0, sizeUse: 0 },
  };
}

export const PHOTO_DEFAULT_EXT = "jpg,jpeg,png,gif,bmp,heic,webp,mov,mp4";

export type PhotoItem = Record<string, unknown> & { imageTime: number };

export function photoImageTime(uploaded: Date | undefined): number {
  return uploaded ? Math.floor(uploaded.getTime() / 1000) : Math.floor(Date.now() / 1000);
}

export function groupPhotoData(fileList: PhotoItem[], params: Record<string, any>): {
  fileList: PhotoItem[];
  groupShow: Record<string, unknown>[];
  pageInfo: Record<string, number>;
} {
  const sorted = [...fileList].sort((a, b) => b.imageTime - a.imageTime);
  const groupBy = ["year", "month", "day"].includes(String(params.photoListBy)) ? String(params.photoListBy) : "month";
  const pageNumRaw = parseInt(String(params.pageNum ?? "500"), 10);
  const pageNum = !pageNumRaw || pageNumRaw <= 100 ? 100 : pageNumRaw;
  const pageTotal = Math.max(1, Math.ceil(sorted.length / pageNum));
  let page = parseInt(String(params.page ?? "1"), 10) || 1;
  page = page <= 1 ? 1 : page >= pageTotal ? pageTotal : page;
  const listPage = sorted.slice(pageNum * (page - 1), pageNum * page);

  const groupMap = new Map<string, { type: string; title: string; desc: string; count: number; filter: Record<string, unknown> }>();
  for (const file of listPage) {
    const d = new Date(file.imageTime * 1000);
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, "0");
    const day = String(d.getUTCDate()).padStart(2, "0");
    let key: string;
    let timeStart: number;
    let timeTo: number;
    if (groupBy === "year") {
      key = String(y);
      timeStart = Date.UTC(y, 0, 1) / 1000;
      timeTo = Date.UTC(y + 1, 0, 1) / 1000;
    } else if (groupBy === "day") {
      key = `${y}-${m}-${day}`;
      timeStart = Date.UTC(y, d.getUTCMonth(), d.getUTCDate()) / 1000;
      timeTo = timeStart + 86400;
    } else {
      key = `${y}-${m}`;
      timeStart = Date.UTC(y, d.getUTCMonth(), 1) / 1000;
      timeTo = Date.UTC(y, d.getUTCMonth() + 1, 1) / 1000;
    }
    let g = groupMap.get(key);
    if (!g) {
      g = { type: "photo-group-" + timeStart, title: key, desc: "", count: 0, filter: { imageTime: { ">": timeStart, "<": timeTo } } };
      groupMap.set(key, g);
    }
    g.count += 1;
    g.desc = g.count + " " + t("common.items");
  }
  return { fileList: listPage, groupShow: [...groupMap.values()], pageInfo: { page, pageTotal, totalNum: sorted.length, pageNum } };
}

export async function listPhotoData(
  c: AppContext,
  user: Vars["currentUser"],
  rawPath: string,
  params: Record<string, any>
): Promise<Record<string, unknown>> {
  let option: Record<string, any> | null = null;
  const rawOption = await getUserOption(c.env.DB, user.id, "photoConfig");
  if (rawOption) {
    try {
      const o = JSON.parse(rawOption);
      if (o && typeof o === "object") option = o;
    } catch {
      /* ignore */
    }
  }
  let homePath = "/";
  let sizeFrom = 100;
  let fileType = PHOTO_DEFAULT_EXT;
  if (option) {
    if (typeof option.pathRoot === "string" && option.pathRoot) homePath = option.pathRoot;
    if (option.fileSize !== undefined) sizeFrom = (parseInt(String(option.fileSize), 10) || 0) * 1024;
    if (typeof option.fileType === "string" && option.fileType) fileType = option.fileType;
  }

  const sub = rawPath.replace(/^\{userFileType:photo\}/, "").replace(/^\/+/, "").replace(/\/+$/, "");
  const scanRoot = sub ? "/" + sub : homePath;

  // 仅支持个人空间路径; 其他根路径给出提示 (001 fileCanRead 失败分支)。
  const isPersonal = scanRoot === "/" || (!scanRoot.startsWith("{") && !scanRoot.startsWith("/{"));
  const photoCurrent = (name: string, pathDesc: string): Record<string, unknown> => ({
    path: rawPath,
    name,
    pathDesc,
    type: "folder",
    pathAddress: [{ name: t("explorer.toolbar.photo"), path: rawPath }],
  });
  if (!isPersonal) {
    return {
      fileList: [],
      folderList: [],
      current: photoCurrent(t("explorer.toolbar.photo"), t("explorer.photo.desc")),
      folderTips: t("explorer.noPermissionAction"),
    };
  }

  const exts = new Set(fileType.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
  const baseKey = userSource(user).baseKey;
  const all = await listAllFiles(c.env.FILES, baseKey).catch(() => [] as R2Object[]);
  const rootPrefix = scanRoot === "/" ? "" : scanRoot.replace(/^\/+/, "").replace(/\/+$/, "") + "/";
  const fileList: PhotoItem[] = [];
  for (const o of all) {
    if (o.key.endsWith("/")) continue;
    const rel = o.key.slice(o.key.indexOf("/") + 1);
    if (rootPrefix && !rel.startsWith(rootPrefix)) continue;
    const name = rel.split("/").pop() || rel;
    const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
    if (!exts.has(ext)) continue;
    if (sizeFrom > 0 && o.size < sizeFrom) continue;
    const imageTime = photoImageTime(o.uploaded);
    fileList.push({
      name,
      path: "{source:home}/" + rel,
      pathDisplay: displayPath("{source:home}/" + rel),
      type: "file",
      typeCat: "image",
      isFolder: false,
      isWriteable: true,
      isReadable: true,
      isTruePath: true,
      sourceID: fileSourceID("{source:home}/" + rel),
      ext,
      size: o.size,
      modifyTime: toUnix(o.uploaded),
      createTime: toUnix(o.uploaded),
      imageTime,
    });
  }

  const grouped = groupPhotoData(fileList, params);
  const subName = sub ? sub.split("/").filter(Boolean).pop() || sub : "";
  const name = subName ? t("explorer.toolbar.folder") + " - " + subName : t("explorer.toolbar.photo");
  const pathDesc = sub ? displayPath("{source:home}/" + sub) : t("explorer.photo.desc");
  return {
    fileList: grouped.fileList,
    folderList: [],
    groupList: [],
    groupShow: grouped.groupShow,
    pageSizeArray: [100, 200, 500, 1000, 2000, 5000],
    disableSort: 1,
    listTypePhoto: 1,
    listTypeSet: "icon",
    current: photoCurrent(name, pathDesc),
    pageInfo: grouped.pageInfo,
  };
}

export async function isFolderVirtualPath(env: Env, baseKey: string, p: string): Promise<boolean> {
  const realPath = toRealPath(p).replace(/\/+$/, "");
  const rel = realPath.replace(/^\/+/, "");
  if (!rel) return false;
  const prefix = keyFromBase(baseKey, rel + "/");
  const listed = await env.FILES.list({ prefix, limit: 1 }).catch(() => null);
  return !!listed && listed.objects.length > 0;
}

export async function listTagSourcesData(c: AppContext, user: Vars["currentUser"], parsed: ExplorerPath): Promise<Record<string, unknown>> {
  const tagId = parseInt(parsed.tagId || "0", 10);
  const tags = await getUserTags(c.env.DB, user.id);
  const tagInfo = (tags as any[]).find((t) => t.id === tagId);
  const sources = Number.isInteger(tagId) && tagId > 0 ? await getTagSources(c.env.DB, user.id, tagId) : [];
  // 兼容历史脏数据：path 字段可能被写成 sourceID（纯数字），反查为真实路径后再展示
  const numericSourceIDs = new Set<number>();
  for (const s of sources as any[]) {
    const p = String(s.path || "").replace(/\/+$/, "");
    if (/^\d+$/.test(p)) numericSourceIDs.add(parseInt(p, 10));
  }
  const idToPath = numericSourceIDs.size > 0 ? await mapSourceIDToPaths(c.env, user, [...numericSourceIDs]) : new Map<number, string>();
  const folderList: Record<string, unknown>[] = [];
  const fileList: Record<string, unknown>[] = [];
  for (const s of sources as any[]) {
    let rawPath = (s.path || "").replace(/\/+$/, "");
    if (/^\d+$/.test(rawPath)) {
      const real = idToPath.get(parseInt(rawPath, 10));
      if (real) rawPath = real;
    }
    const isFolder = await isFolderVirtualPath(c.env, userSource(user).baseKey, rawPath);
    const name = rawPath.split("/").filter(Boolean).pop() || rawPath;
    if (isFolder) {
      folderList.push({
        name,
        path: rawPath + "/",
        pathDisplay: displayPath(rawPath + "/"),
        type: "folder",
        isFolder: true,
        isParent: true,
        hasChildren: true,
        isWriteable: true,
        isReadable: true,
        isTruePath: true,
        sourceID: fileSourceID(rawPath + "/"),
        ext: "",
        size: 0,
        modifyTime: toUnix(s.modifyTime || undefined),
        createTime: toUnix(s.createTime || undefined),
        sourceInfo: { listTag: "1" },
      });
    } else {
      const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
      fileList.push({
        name,
        path: rawPath,
        pathDisplay: displayPath(rawPath),
        type: "file",
        typeCat: kodFileType(name),
        isFolder: false,
        isWriteable: true,
        isReadable: true,
        isTruePath: true,
        sourceID: fileSourceID(rawPath),
        ext,
        size: 0,
        modifyTime: toUnix(s.modifyTime || undefined),
        createTime: toUnix(s.createTime || undefined),
        sourceInfo: { listTag: "1" },
      });
    }
  }
  const totalNum = folderList.length + fileList.length;
  await applyPathInfoCoverBatch(c.env.DB, [...folderList, ...fileList], getAppHost(c));
  await applyClientThumbCovers(c.env.DB, fileList, getAppHost(c));
  return {
    current: {
      name: tagInfo?.name ? `个人标签 - ${tagInfo.name}` : "个人标签",
      path: parsed.thisPath,
      pathDisplay: displayPath(parsed.thisPath),
      type: "folder",
      isFolder: true,
      isWriteable: true,
      isReadable: true,
      isTruePath: true,
      pathAddress: [
        { name: "个人标签", path: "{block:fileTag}/" },
        { name: tagInfo?.name || "个人标签", path: parsed.thisPath },
      ],
    },
    folderList,
    fileList,
    groupList: [],
    pageInfo: { totalNum, pageNum: 500, page: 1, pageTotal: Math.max(1, Math.ceil(totalNum / 500)) },
    thisPath: parsed.thisPath,
    targetSpace: { sizeMax: 0, sizeUse: 0 },
  };
}

export async function safePasswordHash(db: D1Database, userId: number): Promise<string | null> {
  return getUserOption(db, userId, "safe_password", "safe");
}

export async function moveSafeToUserRoot(env: Env, userId: number, username: string): Promise<void> {
  const safePrefix = `__safe__/${userId}/`;
  const userPrefix = `${username}/`;
  let cursor: string | undefined;
  do {
    const listed = await env.FILES.list({ prefix: safePrefix, cursor, limit: 1000 });
    for (const o of listed.objects) {
      const rel = o.key.slice(safePrefix.length);
      if (!rel) continue;
      const obj = await env.FILES.get(o.key);
      if (!obj) continue;
      let destKey = userPrefix + rel;
      if (await env.FILES.head(destKey)) {
        const dot = destKey.lastIndexOf(".");
        const suffix = `-copy${Date.now()}`;
        destKey = dot > userPrefix.length ? destKey.slice(0, dot) + suffix + destKey.slice(dot) : destKey + suffix;
      }
      await env.FILES.put(destKey, obj.body, { httpMetadata: obj.httpMetadata, customMetadata: obj.customMetadata });
      await env.FILES.delete(o.key);
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
}

export async function handleListRecent(c: AppContext) {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const raw = typeof params.path === "string" && params.path ? String(params.path) : "{userRencent}";
  const parsed = parseExplorerPath(raw);
  return c.json({ code: true, data: await listRecentData(c, user, parsed) });
}

export function driverGroupShow(folderList: any[]): any[] {
  const notEqual = { driverDefault: { "!=": "1" } };
  const groups: any[] = [
    { type: "io-type-default", title: "当前存储", filter: { driverDefault: { "=": "1" } } },
  ];
  if (folderList.length <= 5) {
    groups.push({ type: "io-type-others", title: "其他", filter: notEqual });
    return groups;
  }
  const groupMinNumber = 3;
  const countByDriver = new Map<string, number>();
  for (const x of folderList) {
    const k = String(x.driverType ?? "");
    countByDriver.set(k, (countByDriver.get(k) || 0) + 1);
  }
  const others: string[] = [];
  for (const [k, n] of countByDriver) {
    if (n < groupMinNumber) {
      others.push(k);
      continue;
    }
    groups.push({
      type: "io-type-" + k,
      title: ioTypeLabel(k),
      filter: { ioDriver: { "=": k }, ...notEqual },
    });
  }
  if (others.length > 0) {
    groups.push({ type: "io-type-others", title: "其他", filter: { ioDriver: { in: others }, ...notEqual } });
  }
  return groups;
}

export async function listDriverRoot(c: AppContext): Promise<Response> {
  const user = c.get("currentUser");
  if (user.role !== "admin" && user.role !== "root") return c.json({ code: false, data: "explorer.noPermissionAction" });
  const list = await getIoSourceList(c.env.DB);
  const active = list.filter((s: any) => parseInt(String(s.status ?? "0"), 10) === 1);
  const folderList: any[] = [];
  for (const s of active) {
    folderList.push({
      name: s.name,
      path: `{io:${s.id}}/`,
      size: await ioSourceUsedSize(c.env, s),
      driverSpace: Math.round(parseInt(String(s.size_max ?? "0"), 10) * 1024 * 1024 * 1024),
      // io_source 表字段为 is_default (001 io_source.default 语义)
      driverDefault: parseInt(String((s as any).is_default ?? "0"), 10) === 1 ? "1" : "0",
      driverType: s.driver,
      ioDriver: s.driver,
      ioType: ioTypeLabel(String(s.driver || "")),
      ioIsSystem: parseInt(String(s.system ?? "0"), 10) === 1 ? 1 : 0,
      icon: "io-" + String(s.driver || "").toLowerCase(),
      isParent: true,
    });
  }
  return c.json({ code: true, data: { folderList, fileList: [], groupShow: driverGroupShow(folderList) } });
}

export async function listFav(c: AppContext, user: Vars["currentUser"], thisPath: string) {
  const list = await getFavorites(c.env.DB, user.id);
  const folderList: Record<string, unknown>[] = [];
  const fileList: Record<string, unknown>[] = [];
  for (const item of list as any[]) {
    const isFolder = item.type === "folder" || item.path.endsWith("/");
    const base: Record<string, unknown> = {
      name: item.name,
      path: item.path,
      type: isFolder ? "folder" : "file",
      typeCat: isFolder ? "" : kodFileType(item.name),
      isFolder,
      isWriteable: true,
      isReadable: true,
      sourceID: fileSourceID(isFolder ? item.path.replace(/\/?$/, "/") : item.path),
      targetType: "user",
      targetID: user.id,
      modifyTime: toUnix(item.modifyTime || undefined),
      createTime: toUnix(item.createTime || undefined),
      sourceInfo: { isFav: 1, favName: item.name, favID: item.id },
    };
    if (isFolder) {
      base.isParent = true;
      base.hasChildren = true;
      folderList.push(base);
    } else {
      base.ext = item.name.includes(".") ? item.name.split(".").pop()!.toLowerCase() : "";
      fileList.push(base);
    }
  }
  const totalNum = folderList.length + fileList.length;
  await applyPathInfoCoverBatch(c.env.DB, [...folderList, ...fileList], getAppHost(c));
  await applyClientThumbCovers(c.env.DB, fileList, getAppHost(c));
  return c.json({
    code: true,
    data: {
      current: { name: "收藏夹", path: thisPath, pathDisplay: displayPath(thisPath), type: "folder", isFolder: true, isWriteable: true, isReadable: true, isTruePath: true, targetType: "user", targetID: user.id },
      folderList,
      fileList,
      groupList: [],
      pageInfo: { totalNum, pageNum: 500, page: 1, pageTotal: Math.max(1, Math.ceil(totalNum / 500)) },
      thisPath,
      targetSpace: { sizeMax: 0, sizeUse: 0 },
    },
  });
}

export async function listGroupSelf(env: Env, user: Vars["currentUser"], thisPath: string): Promise<Record<string, unknown>> {
  const rows: any = await env.DB.prepare(
    "SELECT g.id, g.name, g.parent_id, g.sort, g.status, g.io_driver, g.size_max, g.size_use FROM groups g JOIN user_groups ug ON ug.group_id = g.id WHERE ug.user_id = ? AND g.status = 1 ORDER BY g.sort, g.id"
  ).bind(user.id).all();

  const groupList: Record<string, unknown>[] = [];
  for (const g of rows.results) {
    const chain = await groupChain(env, g.id);
    const meta = groupChainMeta(chain);
    groupList.push({
      name: g.name,
      path: `{source:${g.id}}/`,
      pathDisplay: meta.groupPathDisplay + "/",
      pathFather: thisPath,
      type: "folder",
      isFolder: true,
      isParent: true,
      hasChildren: true,
      hasFolder: true,
      hasFile: true,
      isWriteable: true,
      isReadable: true,
      isTruePath: true,
      targetType: "group",
      targetID: g.id,
      sourceID: g.id,
      parentID: g.parent_id,
      sourceRoot: "groupPath",
      sourceRootSelf: "self",
      ioDriver: g.io_driver,
      groupPathRoot: meta.groupPathRoot,
      groupPathDisplay: meta.groupPathDisplay,
      ext: "",
      size: 0,
      modifyTime: nowSec(),
      createTime: nowSec(),
      sourceInfo: { sourceID: g.id, sourceRoot: "groupPath", authValue: 63 },
    });
  }

  // 001 groupSelfAppendAllow: 罗列自己所在部门的上级部门通路 (有权限访问的祖先部门),
  // 使组织结构可见。用 sourceRootSelf!="self" 区分于直接所在部门。
  const seen = new Set<number>(groupList.map((x) => x.targetID as number));
  const appendList: Record<string, unknown>[] = [];
  for (const g of rows.results) {
    const chain = await groupChain(env, g.id);
    for (const anc of chain) {
      if (anc.id === g.id || seen.has(anc.id)) continue;
      const ancAuth = await getGroupAuthValue(env, user, anc.id);
      if (ancAuth <= 0) continue;
      seen.add(anc.id);
      const achain = await groupChain(env, anc.id);
      const ameta = groupChainMeta(achain);
      appendList.push({
        name: anc.name,
        path: `{source:${anc.id}}/`,
        pathDisplay: ameta.groupPathDisplay + "/",
        pathFather: thisPath,
        type: "folder",
        isFolder: true,
        isParent: true,
        hasChildren: true,
        hasFolder: true,
        hasFile: true,
        isWriteable: true,
        isReadable: true,
        isTruePath: true,
        targetType: "group",
        targetID: anc.id,
        sourceID: anc.id,
        parentID: (await env.DB.prepare("SELECT parent_id FROM groups WHERE id = ?").bind(anc.id).first<{ parent_id: number }>())?.parent_id ?? 0,
        sourceRoot: "groupPath",
        sourceRootSelf: "!=self",
        ioDriver: 0,
        groupPathRoot: ameta.groupPathRoot,
        groupPathDisplay: ameta.groupPathDisplay,
        ext: "",
        size: 0,
        modifyTime: nowSec(),
        createTime: nowSec(),
      });
    }
  }

  const groupShow: Record<string, unknown>[] = [
    { type: "childGroupSelf", title: "我所在部门", filter: { sourceRootSelf: "self" } },
  ];
  if (appendList.length > 0) {
    groupShow.push({ type: "childGroupAllow", title: "部门通路", desc: "(有权限访问的上级部门)", filter: { sourceRootSelf: "!=self" } });
  }

  return {
    current: { name: "我的部门", path: thisPath, pathDisplay: "我的部门", type: "folder", isFolder: true, isWriteable: true, isReadable: true, isTruePath: true },
    folderList: [],
    fileList: [],
    groupList: groupList.concat(appendList),
    groupShow,
    pageInfo: { totalNum: groupList.length + appendList.length, pageNum: 500, page: 1, pageTotal: Math.max(1, Math.ceil((groupList.length + appendList.length) / 500)) },
    thisPath,
    targetSpace: { sizeMax: 0, sizeUse: 0 },
  };
}

export function pathAllowCheckName(name: string): string | null {
  const notAllow = ["/", "\\", ":", "*", "?", '"', "<", ">", "|"];
  const trimmed = (name || "").trim();
  if (!trimmed) return null;
  let check = "";
  for (const ch of trimmed) check += notAllow.includes(ch) ? "_" : ch;
  if (check !== trimmed) return "explorer.charNoSupport" + notAllow.join(",");
  return null;
}

export function metaSourceID(path: string): number {
  return fileSourceID(path);
}

export const lastOpenThrottle = new Map<string, number>();

export const LAST_OPEN_WINDOW = 5 * 60 * 1000;

export async function updateLastOpen(db: D1Database, path: string, userID?: number): Promise<void> {
  if (!path || path.endsWith("/")) return;
  const key = `${userID ?? 0}:${path}`;
  const now = Date.now();
  const prev = lastOpenThrottle.get(key);
  if (prev && now - prev < LAST_OPEN_WINDOW) return;
  if (lastOpenThrottle.size > 2000) lastOpenThrottle.clear();
  lastOpenThrottle.set(key, now);
  await setSourceMeta(db, metaSourceID(path), "viewTime", String(Math.floor(now / 1000)));
  if (userID) await touchRecent(db, userID, path, "file");
}

export async function touchRecent(db: D1Database, userID: number, path: string, type: string): Promise<void> {
  if (!userID || !path) return;
  const now = Math.floor(Date.now() / 1000);
  await db
    .prepare(
      "INSERT INTO recent (userID, path, type, viewTime) VALUES (?, ?, ?, ?) ON CONFLICT(userID, path) DO UPDATE SET type = excluded.type, viewTime = excluded.viewTime"
    )
    .bind(userID, path, type, now)
    .run()
    .catch(() => {});
}

export async function listRecentData(c: AppContext, user: Vars["currentUser"], parsed: ExplorerPath): Promise<Record<string, unknown>> {
  const rows = (await c.env.DB.prepare("SELECT path, type, viewTime FROM recent WHERE userID = ? ORDER BY viewTime DESC LIMIT 500")
    .bind(user.id)
    .all()
    .catch(() => ({ results: [] }))).results as Array<{ path: string; type: string; viewTime: number }>;
  const folderList: Record<string, unknown>[] = [];
  const fileList: Record<string, unknown>[] = [];
  for (const r of rows || []) {
    const raw = String(r.path || "").replace(/\/+$/, "");
    if (!raw) continue;
    const name = raw.split("/").filter(Boolean).pop() || raw;
    let isFolder = raw.endsWith("/");
    if (!isFolder) {
      try {
        const src = await resolveFileSource(c.env, user, raw);
        if (!src.ok) continue;
        if (src.source.type === "user" || src.source.type === "group" || src.source.type === "io" || src.source.type === "safe") {
          const info = await headObject(c, src.source, normDirPath(src.relPath).replace(/^\//, ""));
          if (!info) {
            isFolder = await isFolderVirtualPath(c.env, src.source.baseKey, raw);
            if (!isFolder) continue;
          } else {
            fileList.push({
              name,
              path: raw,
              pathDisplay: displayPath(raw),
              type: "file",
              typeCat: kodFileType(name),
              isFolder: false,
              isWriteable: true,
              isReadable: true,
              isTruePath: true,
              sourceID: fileSourceID(raw),
              ext: name.includes(".") ? name.split(".").pop()!.toLowerCase() : "",
              size: info.size,
              modifyTime: toUnix(info.lastModified),
              createTime: toUnix(info.lastModified),
              viewTime: r.viewTime,
            });
            continue;
          }
        } else {
          continue;
        }
      } catch {
        continue;
      }
    }
    if (isFolder) {
      folderList.push({
        name,
        path: raw + "/",
        pathDisplay: displayPath(raw + "/"),
        type: "folder",
        isFolder: true,
        isWriteable: true,
        isReadable: true,
        isTruePath: true,
        sourceID: fileSourceID(raw + "/"),
        viewTime: r.viewTime,
      });
    }
  }
  const totalNum = folderList.length + fileList.length;
  await applyPathInfoCoverBatch(c.env.DB, [...folderList, ...fileList], getAppHost(c));
  await applyClientThumbCovers(c.env.DB, fileList, getAppHost(c));
  return {
    current: { name: "最近文档", path: parsed.thisPath, pathDisplay: displayPath(parsed.thisPath), type: "folder", isFolder: true, isWriteable: false, isReadable: true, isTruePath: true },
    folderList,
    fileList,
    groupList: [],
    pageInfo: { totalNum, pageNum: 500, page: 1, pageTotal: Math.max(1, Math.ceil(totalNum / 500)) },
    thisPath: parsed.thisPath,
    targetSpace: { sizeMax: 0, sizeUse: 0 },
  };
}

export function metaTruthy(v: unknown): boolean {
  return v !== undefined && v !== null && v !== "" && v !== "0" && v !== 0 && v !== false;
}

export const SOURCE_META_KEYS = new Set([
  "systemSort", "systemLock", "systemLockTime",
  "folderPassword", "folderPasswordDesc", "folderPasswordTimeTo",
  "user_sourceAlias", "user_sourceCover", "user_sourceNumber", "user_sourceParticipant",
]);

export function findRecycleEntry(list: RecycleMap, path: string): string | null {
  const p = (path || "").replace(/\/+$/, "");
  for (const [rv, ov] of Object.entries(list)) {
    if (rv.replace(/\/+$/, "") === p || ov.replace(/\/+$/, "") === p) return rv;
  }
  return null;
}

export function relDirOf(relPath: string): string {
  const rest = (relPath || "").replace(/\/+$/, "");
  const idx = rest.lastIndexOf("/");
  return idx >= 0 ? rest.slice(0, idx + 1) : "/";
}

export async function movePathSafe(bucket: R2Bucket, srcBaseKey: string, srcPath: string, destBaseKey: string, destDir: string, targetName?: string): Promise<string | null> {
  const srcKey = keyFromBase(srcBaseKey, srcPath);
  const srcName = srcPath.split("/").filter(Boolean).pop() || srcPath;
  const isFolder = srcPath.endsWith("/");
  const tname = targetName || await uniqueNameInDir(bucket, destBaseKey, destDir, srcName + (isFolder ? "/" : ""));
  const destKey = keyFromBase(destBaseKey, destDir + tname);

  if (isFolder) {
    if (destKey.startsWith(srcKey.endsWith("/") ? srcKey : srcKey + "/")) return null; // 移入自身子树
    const prefix = srcKey.endsWith("/") ? srcKey : srcKey + "/";
    const destPrefix = destKey.endsWith("/") ? destKey : destKey + "/";
    let cursor: string | undefined;
    do {
      const batch = await bucket.list({ prefix, cursor });
      for (const o of batch.objects) {
        const rel = o.key.slice(prefix.length);
        await copyObject(bucket, o.key, destPrefix + rel);
        await bucket.delete(o.key);
      }
      cursor = batch.truncated ? batch.cursor : undefined;
    } while (cursor);
    return tname;
  }
  const ok = await copyObject(bucket, srcKey, destKey);
  if (ok) await bucket.delete(srcKey);
  return ok ? tname : null;
}

export async function copyObject(bucket: R2Bucket, srcKey: string, destKey: string): Promise<boolean> {
  const obj = await bucket.get(srcKey);
  if (!obj) return false;
  await bucket.put(destKey, obj.body, { httpMetadata: obj.httpMetadata, customMetadata: obj.customMetadata });
  return true;
}

export async function copyPath(bucket: R2Bucket, srcBaseKey: string, srcPath: string, destBaseKey: string, destDir: string): Promise<boolean> {
  const srcKey = keyFromBase(srcBaseKey, srcPath);
  const srcName = srcPath.split("/").filter(Boolean).pop() || srcPath;
  const isFolder = srcPath.endsWith("/");
  const destPath = destDir + srcName + (isFolder ? "/" : "");
  const destKey = keyFromBase(destBaseKey, destPath);

  if (isFolder) {
    const prefix = srcKey.endsWith("/") ? srcKey : srcKey + "/";
    const destPrefix = destKey.endsWith("/") ? destKey : destKey + "/";
    let cursor: string | undefined;
    do {
      const batch = await bucket.list({ prefix, cursor });
      for (const o of batch.objects) {
        const relPath = o.key.slice(prefix.length);
        await copyObject(bucket, o.key, destPrefix + relPath);
      }
      cursor = batch.truncated ? batch.cursor : undefined;
    } while (cursor);
    return true;
  }
  return copyObject(bucket, srcKey, destKey);
}

export async function movePath(bucket: R2Bucket, srcBaseKey: string, srcPath: string, destBaseKey: string, destDir: string): Promise<boolean> {
  const srcKey = keyFromBase(srcBaseKey, srcPath);
  const srcName = srcPath.split("/").filter(Boolean).pop() || srcPath;
  const isFolder = srcPath.endsWith("/");
  const destPath = destDir + srcName + (isFolder ? "/" : "");
  const destKey = keyFromBase(destBaseKey, destPath);

  if (isFolder && destKey.startsWith(srcKey.endsWith("/") ? srcKey : srcKey + "/")) {
    return false; // moving a dir into its own subtree
  }

  if (isFolder) {
    const prefix = srcKey.endsWith("/") ? srcKey : srcKey + "/";
    const destPrefix = destKey.endsWith("/") ? destKey : destKey + "/";
    let cursor: string | undefined;
    do {
      const batch = await bucket.list({ prefix, cursor });
      for (const o of batch.objects) {
        const relPath = o.key.slice(prefix.length);
        await copyObject(bucket, o.key, destPrefix + relPath);
        await bucket.delete(o.key);
      }
      cursor = batch.truncated ? batch.cursor : undefined;
    } while (cursor);
    return true;
  }
  const ok = await copyObject(bucket, srcKey, destKey);
  if (ok) await bucket.delete(srcKey);
  return ok;
}

export function fileStreamResponse(c: AppContext, obj: any, name: string, disposition: "inline" | "attachment", noStore = false) {
  const headers = new Headers();
  headers.set("Content-Type", getFileMimeType(name));
  headers.set("Content-Disposition", `${disposition}; filename="${encodeURIComponent(name)}"`);
  obj.writeHttpMetadata(headers);
  // 001 index::fileDownload: 声明支持分段, 浏览器才能拖动视频进度 / 断点续传
  headers.set("Accept-Ranges", "bytes");
  if (typeof obj.size === "number") headers.set("Content-Length", String(obj.size));
  if (noStore) headers.set("Cache-Control", "no-store");
  else if (disposition === "inline") headers.set("Cache-Control", "public, max-age=3600");
  return new Response(c.req.method === "HEAD" ? null : obj.body, { headers });
}

export async function fileOutHandler(
  c: AppContext,
  disposition: "inline" | "attachment",
  _opts?: { path?: string; name?: string }
) {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  // 使用 arguments[2] 读取可选覆盖参数：Vite/SSR 打包器会误判仅静态调用两参而裁掉对第三形参的读取
  const opts = (arguments as unknown as Array<{ path?: string; name?: string } | undefined>)[2];
  let path = typeof params.path === "string" ? params.path : "";
  if (opts && typeof opts.path === "string" && opts.path) path = opts.path;
  if (!path) return c.json({ code: false, data: "参数错误" });

  // 分享给我的项: {shareItem:<id>}/... 下载/预览
  const shareItemPath = parseShareItemPath(path);
  if (shareItemPath) {
    const r = await shareItemFileOut(c.env, user, shareItemPath.shareID, shareItemPath.rel);
    if (!r) return c.json({ code: false, data: "common.pathNotExists" });
    if (disposition === "attachment") {
      await addAuditLog(c.env.DB, "download", user.id, path, null, null, null);
    }
    return fileStreamResponse(c, r.obj, r.name, disposition);
  }

  // zip 预览面板内条目: path 是完整 unzipList URL 串
  const zipInner = parseZipInnerPath(path);
  if (zipInner) {
    const r = await readZipInnerEntry(c, user, zipInner.zipPath, zipInner.indexArray);
    if (!r) return c.json({ code: false, data: "common.pathNotExists" });
    const name = zipInner.name || r.name;
    if (disposition === "attachment") {
      await addAuditLog(c.env.DB, "download", user.id, path, null, null, null);
    }
    const headers = new Headers();
    headers.set("Content-Type", getFileMimeType(name));
    headers.set("Content-Disposition", `${disposition}; filename="${encodeURIComponent(name)}"`);
    if (disposition === "inline") headers.set("Cache-Control", "public, max-age=3600");
    return new Response(new Blob([r.content]), { headers });
  }

  const src = await resolveFileSource(c.env, user, path);
  if (!src.ok) return c.json({ code: false, data: src.error });
  if (rootDisabledActions(src.source, src.relPath, disposition === "attachment" ? "fileDownload" : "fileOut")) {
    return c.json({ code: false, data: "explorer.pathNotSupport" });
  }
  // 001 listPassword::authCheck: 上层加密文件夹未通过校验时禁止预览/下载
  const passInput = typeof params.folderPassword === "string" ? params.folderPassword : "";
  const passInfo = await checkAllowPassword(c.env, user, src.source, parentVirtualDir(path), passInput);
  if (passInfo) return c.json({ code: false, data: "explorer.folderPass.tips" });
  // 001 auth: 下载/预览需 download 权限 (含文档单独权限覆盖)
  const dlAuth = await requireSourceAuth(c.env, user, src.source, AUTH_DOWNLOAD, "common.noPermission", fileSourceID(path), src.relPath);
  if (!dlAuth.ok) return c.json({ code: false, data: dlAuth.error });
  const key = keyFromBase(src.source.baseKey, src.relPath);
  const io = ioClientOf(src.source);
  const fileName = (opts && opts.name) || ((typeof params.name === "string" && params.name) ? params.name : path.split("/").filter(Boolean).pop() || "file");
  const noStore = /(^|\/)\.system\/avatar\//.test(src.relPath);

  // 001 index::fileDownload: HTTP Range 支持 (视频拖动进度 / 断点续传 / 下载器分段)
  const rangeHeader = (c.req.header("range") || "").trim();
  const rangeMatch = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
  if (rangeMatch && (rangeMatch[1] || rangeMatch[2])) {
    const head = io ? await io.head(key).catch(() => null) : await c.env.FILES.head(key).catch(() => null);
    const total = head && typeof head.size === "number" ? head.size : null;
    if (total !== null) {
      let start = rangeMatch[1] ? parseInt(rangeMatch[1], 10) : 0;
      let end = rangeMatch[2] ? parseInt(rangeMatch[2], 10) : total - 1;
      if (!rangeMatch[1]) {
        // bytes=-N: 末尾 N 字节
        start = Math.max(0, total - (rangeMatch[2] ? parseInt(rangeMatch[2], 10) : 0));
        end = total - 1;
      }
      if (start > end || start >= total) {
        return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${total}` } });
      }
      end = Math.min(end, total - 1);
      const part = await readObjectRangeWithTotal(c, src.source, src.relPath, start, end, total);
      if (!part.bytes) return c.json({ code: false, data: "Not found" });
      const headers = new Headers();
      headers.set("Content-Type", getFileMimeType(fileName));
      headers.set("Content-Disposition", `${disposition}; filename="${encodeURIComponent(fileName)}"`);
      headers.set("Accept-Ranges", "bytes");
      headers.set("Content-Range", `bytes ${start}-${end}/${total}`);
      headers.set("Content-Length", String(part.bytes.byteLength));
      if (disposition === "inline") headers.set("Cache-Control", "public, max-age=3600");
      return new Response(new Blob([part.bytes as BlobPart]), { status: 206, headers });
    }
  }

  let obj: any = null;
  if (io) {
    const g = await io.get(key).catch(() => null);
    if (g) obj = { body: g.body, size: g.totalSize, writeHttpMetadata(_h: Headers) {} };
  } else {
    obj = await c.env.FILES.get(key).catch(() => null);
  }
  if (!obj) return c.json({ code: false, data: "Not found" });

  // 001 fileOutUpdate -> updateLastOpen: 记录最近打开时间
  if (user) await updateLastOpen(c.env.DB, path, user.id).catch(() => {});

  if (disposition === "attachment" && user) {
    await addAuditLog(c.env.DB, "download", user.id, path, null, null, null);
  }
  // 001 fileViewLog 开关: 开启后记录文件预览日志 (file.view); 官方在 typeList 中仅此时展示该类型
  if (disposition === "inline" && user) {
    const fileViewLog = await getSetting(c.env.DB, "fileViewLog");
    if (fileViewLog === "1") {
      await addAuditLog(c.env.DB, "file.view", user.id, path, null, null, null).catch(() => {});
    }
  }
  // 头像等用户资料图不缓存, 保证重新上传后立即刷新(同一 URL 会命中旧缓存)
  return fileStreamResponse(c, obj, fileName, disposition, noStore);
}

export async function fileViewHandler(c: AppContext): Promise<Response> {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = typeof params.path === "string" ? params.path : "";
  const name = path.split("/").filter(Boolean).pop() || "";
  const extMatch = name.match(/\.([^./]+)$/);
  const ext = extMatch ? extMatch[1].toLowerCase() : "";

  if (!ext) return c.json({ code: true, data: null });

  try {
    const src = await resolveFileSource(c.env, user, path);
    if (!src.ok) return c.json({ code: true, data: null });
    // 001 IO::info: 文件不存在则无预览入口 (R2 或 io 外链均检查)
    const head = await headObject(c, src.source, src.relPath);
    if (!head) return c.json({ code: true, data: null });
    const viewAuth = await requireSourceAuth(c.env, user, src.source, AUTH_VIEW, undefined, undefined, src.relPath);
    if (!viewAuth.ok) return c.json({ code: true, data: null });

    const appHost = getAppHost(c);
    const list: Array<Record<string, unknown>> = [];
    for (const pluginName of ALL_PLUGINS) {
      const meta = await getPluginMeta(c.env.DB, pluginName);
      if (!meta || meta.status !== 1) continue;
      const pkg = await loadPluginPackage(c.env.ASSETS, pluginName);
      if (!pkg) continue;
      const config = normalizePluginConfig({ ...defaultPluginConfig(pkg), ...meta.config });
      const fileExt = String(config.fileExt || "")
        .split(/[,\s，;]+/)
        .map((x) => x.trim().replace(/^\.+/, "").toLowerCase())
        .filter(Boolean);
      if (!fileExt.includes(ext)) continue;
      const fileOpenSort = parseInt(String(config.fileSort ?? pkg.configItem?.fileSort ?? 0), 10) || 0;
      list.push({
        app: pluginName,
        name: pluginName,
        fileOpenSort,
        link: `${appHost}index.php?plugin/${pluginName}/&path=${encodeURIComponent(path)}&ext=${encodeURIComponent(ext)}&name=${encodeURIComponent(name)}`,
      });
    }
    if (list.length === 0) return c.json({ code: true, data: null });
    list.sort((a, b) => (b.fileOpenSort as number) - (a.fileOpenSort as number));

    // 用户默认打开方式 kodAppDefault: {"ext":"appName"}
    let app = list[0].app as string;
    const kodAppDefault = await getUserOption(c.env.DB, user.id, "kodAppDefault").catch(() => null);
    if (kodAppDefault) {
      try {
        const map = JSON.parse(kodAppDefault);
        if (map && typeof map === "object" && typeof map[ext] === "string" && list.some((x) => x.app === map[ext])) {
          app = map[ext];
        }
      } catch {
        // ignore malformed
      }
    }
    const chosen = list.find((x) => x.app === app) || list[0];
    return c.json({ code: true, data: { ...chosen, ext, list } });
  } catch (err: any) {
    return c.json({ code: false, data: err.message });
  }
}

export function normalizeVirtualPath(raw: string): string {
  const prefixMatch = (raw || "").match(/^(\{source:(home|\d+)\}|\{io:\d+\}|\{search\}[^/]*)(.*)$/);
  const prefix = prefixMatch ? prefixMatch[1] : "";
  let rest = prefixMatch ? prefixMatch[3] : raw || "";
  const segs = rest.replace(/\\/g, "/").split("/").filter((s) => s && s !== ".");
  rest = segs.join("/");
  const cleaned = rest ? "/" + rest.replace(/\/+/g, "/") : "/";
  return prefix ? prefix + cleaned : "/" + cleaned.replace(/^\/+/, "");
}

export async function resolveParsePath(c: AppContext, raw: string, allowNotMatch: boolean): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const cleaned = normalizeVirtualPath(raw);
  const m = cleaned.match(/^(\{source:(home|\d+)\}|\{io:\d+\})/);
  if (m) {
    const prefix = m[1];
    if (prefix === "{source:home}") return { ok: true, path: cleaned };
    const ioM = prefix.match(/^\{io:(\d+)\}$/);
    const srcM = prefix.match(/^\{source:(\d+)\}$/);
    let exists = false;
    if (ioM) {
      const io = await getIoSourceById(c.env.DB, parseInt(ioM[1], 10)).catch(() => null);
      exists = !!io && parseInt(String(io.status ?? "0"), 10) === 1;
    } else if (srcM) {
      const g = await c.env.DB.prepare("SELECT status FROM groups WHERE id = ?")
        .bind(parseInt(srcM[1], 10)).first().catch(() => null);
      exists = !!g && (g as any).status !== 0;
    }
    if (exists) return { ok: true, path: cleaned };
    if (allowNotMatch) return { ok: true, path: prefix + "/" };
    return { ok: false, error: "common.pathNotExists" };
  }
  return { ok: true, path: cleaned };
}

export async function checkFileViewToken(c: AppContext, params: Record<string, any>): Promise<{ ok: true } | { ok: false; error: string }> {
  const path = String(params.path ?? "");
  if (!path) return { ok: false, error: "explorer.share.errorParam" };
  const meta = await getPluginMeta(c.env.DB, "fileView");
  const apiKey = meta?.config?.apiKey;
  if (!apiKey) return { ok: false, error: "fileView not open ,or apiKey is empty!" };
  const timeTo = parseInt(String(params.timeTo ?? ""), 10) || 0;
  const token = (await sha256Hex(path + String(timeTo) + apiKey)).slice(0, 32);
  if (token !== String(params.token ?? "")) return { ok: false, error: "token common.error" };
  if (timeTo && timeTo <= Math.floor(Date.now() / 1000)) return { ok: false, error: "token common.expired" };
  return { ok: true };
}
