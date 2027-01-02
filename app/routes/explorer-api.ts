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
import { parseShareItemPath, listUserShareVirtual, listShareItemDir, listShareToMeVirtual, shareItemFileOut, shareLinkPathInfo } from "../lib/share-core";
import { checkAllowPassword, folderPasswordNeed, folderPasswordChildNeed, parentVirtualDir } from "../lib/folder-password";
import { t } from "../lib/i18n";
import { nowSec, toUnix } from "../lib/time";
import { safeZipEntryName, zipDecodeFileName, parseZipInnerPath } from "../lib/zip-path";
import { decodeBytesToUtf8, encodeUtf8ToBytes } from "../lib/charset";
import { buildS3Config, s3PresignPut, s3CreateMultipart, s3ListParts, s3SignedHeaders, s3ObjectUrl } from "../lib/s3";
import { reqParams } from "../lib/http";
import { headObject, mapSourceIDToPaths, readObjectRangeWithTotal, toR2LikeObject, parseDataArr, normDirPath, uploadPathAllowReplace, externalIoOf, uniqueNameInDirSrc, renameWithExt, streamToBytes, fileSourceID, displayPath, kodFileType, readObjectBytes, writeObject, fileHashLink, uploadInfoJson, listAllKeys, decodeBase64, readZipInnerEntry } from "../lib/explorer-fs";
import { requireSourceAuth, sourceUsedSize, ioSourceUsedSize, ioSpaceUsed, checkSpaceQuota, invalidateSpaceUsageByBase, invalidateAllSpaceUsage, isSourceRootPath, rootDisabledActions } from "../lib/explorer-space";
import { explorerRoleGuard } from "./explorer-guard";
import { saveFileHistory } from "../lib/explorer-history";
import { listSearchData } from "../lib/explorer-search";

export { nowSec, toUnix };

type Vars = { currentUser: import("../lib/auth").AuthUser };
const explorerApi = new Hono<{ Bindings: Env; Variables: Vars }>();

/**
 * 001 explorer/auth.class.php::autoCheck → Action('user.authRole')->canCheckRole($action):
 * 角色权限点拦截。未登记在 AUTH_ROLE_ACTION 的动作不拦; 管理员直接放行。
 */
explorerApi.use("*", explorerRoleGuard);

// All explorer routes require auth
explorerApi.use("*", authRequired);
// ============ helpers ============

type AppContext = any;

/** 001 explorer/share::link - 生成加密外链 (mcrypt path -> /share/file?hash=)。 */

/** Merge query + form-encoded body + json body into a single params object. */

/** Normalize a virtual/real path to a trailing-slash directory path. */

/** 对齐 PHP htmlentities (folderTips 描述转义)。 */
function htmlEntities(s: string): string {
  return (s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

/** 001 explorerUpload::pathAllowReplace: 将文件名非法字符替换为下划线。 */

/** {io:N} 外部存储挂载: 返回统一 io 客户端; 非外部存储(本地/R2/未知驱动) 返回 null */

/** 把 ReadableStream 收集为 Uint8Array。 */

/** 从 R2 或外部存储(io)读取对象完整字节; 不存在返回 null。 */

/** Range 读取对象部分字节 (R2 或 io), 区间为 [start, endInclusive]; 失败 bytes 为 null。 */

/** 写入对象到 R2 或外部存储(io)。 */


/** 计算目标目录内不冲突名 (R2 或 io), name, name_1, name_2, ... */

/** 列出某 SourceRef+relPath 下的全部对象 (目录带尾斜杠时递归其前缀)。 */
async function listRelAll(c: AppContext, src: SourceRef, relPath: string): Promise<Array<{ key: string; rel: string }>> {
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

/** 单对象跨源复制 (R2↔R2 走服务端; 同 io 挂载走 copy; 其余读-写)。 */
async function copyObjectCross(c: AppContext, src: SourceRef, srcRel: string, dst: SourceRef, dstRel: string): Promise<boolean> {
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

/** 跨源复制路径 (目录递归)。destDir 为目标目录, 目标文件名沿用源。 */
async function copyRelCross(c: AppContext, src: SourceRef, srcRel: string, dst: SourceRef, destDir: string): Promise<boolean> {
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

/** 跨源移动路径 (复制后删除源)。destDir 为目标目录。 */
async function moveRelCross(c: AppContext, src: SourceRef, srcRel: string, dst: SourceRef, destDir: string): Promise<boolean> {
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

/** 把 S3 列表/对象元数据伪装成 R2Object 结构, 供现有 item 构造逻辑使用 */

type ExplorerPath = {
  kind: "root" | "recycle" | "fav" | "fileType" | "fileTag" | "recent" | "block" | "virtual" | "real";
  realPath: string;
  typeId?: string;
  blockId?: string;
  tagId?: string;
  thisPath: string;
};

function parseExplorerPath(raw: string): ExplorerPath {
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

/** MbesBox standard file category id (matches options.documentType). */
const DESKTOP_FOLDER = "桌面";

/** Ensure the user's desktop folder placeholder exists under the given storage root. */
async function ensureDesktopFolder(env: Env, baseKey: string): Promise<void> {
  const key = keyFromBase(baseKey, "/" + DESKTOP_FOLDER + "/.keep");
  try {
    const existing = await env.FILES.head(key);
    if (!existing) await env.FILES.put(key, "");
  } catch {
    // ignore transient storage errors; the folder will be created on first write
  }
}


/**
 * 组装列表项的 pathDisplay: 传入源显示名链(pathDisplayBase)时替换 `{source:...}`/`{io:N}` 前缀;
 * 否则用 displayPath 兜底。001 listDriver::parsePathIO 对外部存储路径做同样的前缀替换。
 */
function itemPathDisplay(path: string, pathDisplayBase?: string): string {
  if (pathDisplayBase) {
    const rel = path.replace(/^\{(?:source:[^}]+|io:\d+)\}/, "");
    return pathDisplayBase + rel;
  }
  return displayPath(path);
}

/** 001 listDriver::parsePathIO: 存储驱动 -> LNG('admin.storage.<driver>'), 无翻译回退驱动名。 */
function ioTypeLabel(driver: string): string {
  const name = String(driver || "");
  if (!name) return "";
  const key = "admin.storage." + name.toLowerCase();
  const val = t(key);
  return val && val !== key ? val : name;
}

/**
 * 稳定数字 sourceID (001 Source.sourceID 语义): 由虚拟路径确定性 hash 生成。
 * 001 文件评论 (TYPE_SOURCE) 以 sourceID 为目标标识; worker 以虚拟路径驱动,
 * 故对每个文件/文件夹注入稳定 sourceID, 供评论面板 targetID 使用。
 */


function folderItem(name: string, dirPath: string, targetID?: string | number, pathDisplayBase?: string, targetType: string = "user"): Record<string, unknown> {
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

function fileItem(obj: R2Object, dirPath: string, targetID?: string | number, pathDisplayBase?: string, targetType: string = "user"): Record<string, unknown> {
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

/** 批量注入编辑锁信息 (001 list::pathInfoItem: systemLock 非本人时 isWriteable=false;
 *  超过 fileEditLockTimeout 的锁自动失效)。 */
async function applySystemLockBatch(db: D1Database, userId: number, items: any[]): Promise<void> {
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

function emptyListData(thisPath: string, name?: string, targetID?: string | number): Record<string, unknown> {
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

/**
 * 追加 oexe 应用内容(001 pathParseOexe): 读取 <=1MB 的 oexe 文件内容解析为 oexeContent,
 * 使前端可识别桌面轻应用(.oexe)并双击打开; 内容非法/过大时跳过。
 */
async function pathParseOexe(bucket: R2Bucket, baseKey: string, item: any): Promise<void> {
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


function rootName(user: Vars["currentUser"]): string {
  return "个人空间";
}

/** 将虚拟路径中的 {source:home} 前缀替换为根目录显示名，用于面包屑 pathDisplay。 */

/** 从根到当前部门的父级链 (用于 groupPathRoot/groupPathDisplay 面包屑)。 */
async function groupChain(env: Env, groupID: number): Promise<{ id: number; name: string }[]> {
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

// ============ recycle bin (对齐 001 recycleDriver: 删除进回收站, 记录用户映射) ============

const RECYCLE_FOLDER = ".recycle";

type RecycleMap = Record<string, string>; // recycleVirtualPath -> originalVirtualPath

async function readRecycleList(db: D1Database, userId: number): Promise<RecycleMap> {
  const raw = await getUserOption(db, userId, "recycleList", "recycle");
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw);
    return obj && typeof obj === "object" ? (obj as RecycleMap) : {};
  } catch {
    return {};
  }
}

async function writeRecycleList(db: D1Database, userId: number, list: RecycleMap) {
  const json = JSON.stringify(list);
  if (json.length > 1024 * 1024) throw new Error("explorer.recycleClearForce");
  await setUserOption(db, userId, "recycleList", json, "recycle");
}

/** 回收站虚拟目录根: {source:home}/.recycle/ 或 {source:ID}/.recycle/ */
function recycleRootVPath(source: SourceRef): string {
  return `{source:${source.sourceId}}/${RECYCLE_FOLDER}/`;
}

/** 文件重命名: 序号插入扩展名前 (archive.zip -> archive_1.zip); 无扩展名直接追加。 */

/** 计算目标目录内不冲突名: name, name_1, name_2, ... */
async function uniqueNameInDir(bucket: R2Bucket, baseKey: string, destDir: string, name: string): Promise<string> {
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

/** 将文件/文件夹移入回收站并记录映射。先写映射再移动, 移动失败回滚, 保证不产生"对象已移走但映射缺失"的孤儿。 */
async function moveToRecycle(c: AppContext, user: Vars["currentUser"], source: SourceRef, relPath: string, originalVPath: string): Promise<{ ok: true } | { ok: false; error: string }> {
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

/** 自愈: 扫描回收站目录, 把"对象存在但映射缺失"的孤儿(历史 bug/写映射失败残留)补回映射, 使其在回收站可见可删。 */
async function selfHealRecycle(c: AppContext, user: Vars["currentUser"], list: RecycleMap, recyclePath: string): Promise<RecycleMap> {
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

/** 回收站列表项: 以回收站路径访问, 展示删除前位置/名称。 */
async function listRecycleData(c: AppContext, user: Vars["currentUser"], thisPath: string): Promise<Record<string, unknown>> {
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


// ============ 左侧栏 (listBlock: 位置/工具/文件类型/个人标签/挂载) ============

const FILE_TYPE_BLOCKS: { key: string; name: string; ext: string }[] = [
  { key: "doc", name: "文档", ext: "txt,md,pdf,ofd,doc,docx,xls,xlsx,ppt,pptx,xps,pps,ppsx,ods,odt,odp,docm,dot,dotm,xlsb,xlsm,mht,djvu,wps,dpt,csv,et,ett,pages,numbers,key,dotx,vsd,vsdx,mpp" },
  { key: "image", name: "图片", ext: "jpg,jpeg,png,gif,bmp,ico,svg,webp,tif,tiff,cdr,svgz,xbm,eps,pjepg,heic,raw,psd,ai" },
  { key: "music", name: "音乐", ext: "mp3,wav,wma,m4a,ogg,omf,amr,aa3,flac,aac,cda,aif,aiff,mid,ra,ape" },
  { key: "movie", name: "视频", ext: "mp4,flv,rm,rmvb,avi,mkv,mov,f4v,mpeg,mpg,vob,wmv,ogv,webm,3gp,mts,m2ts,m4v,mpe,3g2,asf,dat,asx,wvx,mpa" },
  { key: "zip", name: "压缩包", ext: "zip,gz,rar,iso,tar,7z,ar,bz,bz2,xz,arj" },
  { key: "others", name: "其他", ext: "" },
];

function blockName(id: string): string {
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

/** 私密保险箱状态: isNotOpen(未启用) / isNotLogin(未解锁) / isLogin(已解锁) */
async function safePathState(db: D1Database, userId: number): Promise<string> {
  const open = await getUserOption(db, userId, "safe_open", "safe");
  if (open !== "1") return "isNotOpen";
  const unlocked = await getUserOption(db, userId, "safe_unlocked", "safe");
  return unlocked === "1" ? "isLogin" : "isNotLogin";
}

function blockItems(): Record<string, any> {
  return {
    files: { name: "位置", open: true },
    tools: { name: "工具", open: true },
    fileType: { name: "文件类型", open: false, children: true, pathDesc: "按文件类型浏览" },
    fileTag: { name: "个人标签", open: false, children: true, pathDesc: "按标签浏览" },
    driver: { name: "挂载 (admin)", open: false, pathDesc: "存储挂载" },
  };
}

async function blockRoot(c: AppContext, user: Vars["currentUser"], isAdmin: boolean): Promise<any[]> {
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

async function blockFiles(c: AppContext, user: Vars["currentUser"]): Promise<any[]> {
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

function blockTools(): any[] {
  return [
    { name: "最近文档", path: "{userRencent}/", pathDesc: "最近使用", type: "folder", isParent: true },
    { name: "我的相册", path: "{userFileType:photo}/", pathDesc: "图片视频", type: "folder", isParent: true },
    { name: "我分享的", path: "{userShare}/", pathDesc: "分享给他人", type: "folder", isParent: true },
    { name: "外链分享", path: "{userShareLink}/", pathDesc: "外链文件", type: "folder", isParent: true },
    { name: "回收站", path: "{userRecycle}/", pathDesc: "已删除文件", type: "folder", isParent: true },
  ];
}

function blockFileType(): any[] {
  return FILE_TYPE_BLOCKS.map((t) => ({
    name: t.name,
    path: `{userFileType:${t.key}}/`,
    ext: t.ext,
    extType: t.key,
    type: "folder",
  }));
}

async function blockFileTag(c: AppContext, user: Vars["currentUser"]): Promise<any[]> {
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

/** 挂载块: 列出外部存储 (io_source) 供 {block:driver} 浏览 */
async function blockDriver(c: AppContext, user: Vars["currentUser"]): Promise<any[]> {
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

async function blockChildren(c: AppContext, user: Vars["currentUser"], type: string, isAdmin: boolean): Promise<any[]> {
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

/** 保险箱根目录内容: 列出独立 baseKey 下的文件夹/文件 */
async function blockSafe(c: AppContext, user: Vars["currentUser"]): Promise<any[]> {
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

async function listBlockData(c: AppContext, user: Vars["currentUser"], parsed: ExplorerPath): Promise<Record<string, unknown>> {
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

/** 按文件类型分类列出用户空间内所有匹配的文件。 */
async function listFilesByType(c: AppContext, user: Vars["currentUser"], parsed: ExplorerPath): Promise<Record<string, unknown>> {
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

/** 001 listFileType 默认相册扫描类型。 */
const PHOTO_DEFAULT_EXT = "jpg,jpeg,png,gif,bmp,heic,webp,mov,mp4";

type PhotoItem = Record<string, unknown> & { imageTime: number };

/** 相册图片时间处理 (001 resetImageTime); 缺少 EXIF 时回退到上传时间。 */
function photoImageTime(uploaded: Date | undefined): number {
  return uploaded ? Math.floor(uploaded.getTime() / 1000) : Math.floor(Date.now() / 1000);
}

/** 按 year/month/day 分组 + 分页 (001 groupData)。 */
function groupPhotoData(fileList: PhotoItem[], params: Record<string, any>): {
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

/** 001 listFileType::getPhoto - 相册模式列表 (个人空间 + photoConfig 配置)。 */
async function listPhotoData(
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

/** 判断一个前端路径（虚拟或真实）是否为文件夹，依据 R2 中是否存在该目录前缀的对象。 */
async function isFolderVirtualPath(env: Env, baseKey: string, p: string): Promise<boolean> {
  const realPath = toRealPath(p).replace(/\/+$/, "");
  const rel = realPath.replace(/^\/+/, "");
  if (!rel) return false;
  const prefix = keyFromBase(baseKey, rel + "/");
  const listed = await env.FILES.list({ prefix, limit: 1 }).catch(() => null);
  return !!listed && listed.objects.length > 0;
}

/** 列出某个个人标签下的文件/文件夹。 */
async function listTagSourcesData(c: AppContext, user: Vars["currentUser"], parsed: ExplorerPath): Promise<Record<string, unknown>> {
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

// ============ index ============

// desktopApp - desktop shortcut icons (frontend uses POST)
explorerApi.all("/index/desktopApp", async (c) => {
  const user = c.get("currentUser");
  const staticPath = getStaticHost(c);
  const isAdmin = user.role === "admin";

  const desktopApps: Record<string, any> = {
    myComputer: {
      name: "我的电脑",
      type: "path",
      value: "{source:home}/",
      icon: staticPath + "images/file_icon/icon_others/computer.png",
      menuType: "menu-default",
    },
    recycle: {
      name: "回收站",
      type: "path",
      value: "{userRecycle}",
      icon: "recycle",
      className: "file-folder",
      menuType: "menu-recycle-tree",
    },
    appStore: {
      name: "轻应用",
      type: "doAction",
      value: "appInstall",
      icon: staticPath + "images/file_icon/icon_others/appStore.png",
      menuType: "menu-default",
    },
    userPhoto: {
      name: "我的相册",
      type: "path",
      value: "{userFileType:photo}/",
      icon: staticPath + "images/file_icon/icon_file/gif.png",
      menuType: "menu-default",
    },
    userHelp: {
      name: "使用帮助",
      type: "url",
      value: "https://static.minelibs.eu.org/docs",
      icon: staticPath + "images/file_icon/icon_file/hlp.png",
      menuType: "menu-default",
    },
  };

  if (isAdmin) {
    desktopApps.PluginCenter = {
      name: "插件中心",
      type: "url",
      value: "./#admin/plugin",
      rootNeed: 1,
      icon: staticPath + "images/file_icon/icon_others/plugins.png",
      menuType: "menu-default",
    };
    desktopApps.setting = {
      name: "系统设置",
      type: "url",
      rootNeed: 1,
      value: "./#admin",
      icon: staticPath + "images/file_icon/icon_others/setting.png",
      menuType: "menu-default",
    };
    desktopApps.adminLog = {
      name: "操作日志",
      type: "url",
      rootNeed: 1,
      value: "./#admin/log",
      icon: staticPath + "images/file_icon/icon_app/text.png",
      menuType: "menu-default",
    };
  }

  return c.json({ code: true, data: desktopApps });
});

// ============ 私密保险箱 (explorer/listSafe/action) ============

/** 读取保险箱密码哈希 (未启用返回 null) */
async function safePasswordHash(db: D1Database, userId: number): Promise<string | null> {
  return getUserOption(db, userId, "safe_password", "safe");
}

/** 关闭保险箱: 将保险箱内容移回个人空间根目录 (目标冲突追加 -copy 后缀)。 */
async function moveSafeToUserRoot(env: Env, userId: number, username: string): Promise<void> {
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

explorerApi.all("/listSafe/action", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const type = String(params.type || "");
  const db = c.env.DB;

  switch (type) {
    case "open": {
      // 首次启用保险箱: 需已绑定邮箱 + 设置密码
      const password = String(params.password || "");
      if (!password) return c.json({ code: false, data: "请设置保险箱密码" });
      if (await safePasswordHash(db, user.id)) {
        return c.json({ code: false, data: "保险箱已启用" });
      }
      if (!user.email) {
        return c.json({ code: false, data: "请先绑定邮箱后再启用保险箱" });
      }
      await setUserOption(db, user.id, "safe_password", await hashPassword(password), "safe");
      await setUserOption(db, user.id, "safe_open", "1", "safe");
      await setUserOption(db, user.id, "safe_unlocked", "1", "safe");
      return c.json({ code: true, data: "保险箱启用成功" });
    }
    case "login": {
      const password = String(params.password || "");
      const hash = await safePasswordHash(db, user.id);
      if (!hash) return c.json({ code: false, data: "保险箱尚未启用" });
      if (!password || !(await verifyPassword(password, hash))) {
        return c.json({ code: false, data: "保险箱密码错误" });
      }
      await setUserOption(db, user.id, "safe_unlocked", "1", "safe");
      return c.json({ code: true, data: "" });
    }
    case "resetPassword": {
      const oldPwd = String(params.passwordOld || "");
      const newPwd = String(params.password || "");
      const hash = await safePasswordHash(db, user.id);
      if (!hash) return c.json({ code: false, data: "保险箱尚未启用" });
      if (!oldPwd || !(await verifyPassword(oldPwd, hash))) {
        return c.json({ code: false, data: "原密码错误" });
      }
      if (!newPwd) return c.json({ code: false, data: "请设置新密码" });
      await setUserOption(db, user.id, "safe_password", await hashPassword(newPwd), "safe");
      return c.json({ code: true, data: "保险箱密码修改成功" });
    }
    case "findPasswordSendCode": {
      if (!user.email) return c.json({ code: false, data: "请先绑定邮箱后再找回密码" });
      const code = String(Math.floor(100000 + Math.random() * 900000));
      await setVerifyCode(db, `safe_find_${user.id}`, code, "safe_find");
      return c.json({ code: true, data: "验证码已发送至邮箱，请查收" });
    }
    case "findPasswordReset": {
      const checkCode = String(params.checkCode || "").trim();
      const newPwd = String(params.password || "");
      const row: any = await getVerifyCode(db, `safe_find_${user.id}`);
      if (!row || String(row.code) !== checkCode) {
        return c.json({ code: false, data: "验证码错误" });
      }
      if (Math.floor(Date.now() / 1000) - (row.time || 0) > 600) {
        return c.json({ code: false, data: "验证码已过期" });
      }
      if (!newPwd) return c.json({ code: false, data: "请设置新密码" });
      await setUserOption(db, user.id, "safe_password", await hashPassword(newPwd), "safe");
      await deleteVerifyCode(db, `safe_find_${user.id}`);
      return c.json({ code: true, data: "保险箱密码已重置" });
    }
    case "logout": {
      await setUserOption(db, user.id, "safe_unlocked", "0", "safe");
      return c.json({ code: true, data: "已退出保险箱" });
    }
    case "close": {
      if (!(await safePasswordHash(db, user.id))) return c.json({ code: false, data: "保险箱尚未启用" });
      await moveSafeToUserRoot(c.env, user.id, user.username);
      await deleteUserOption(db, user.id, "safe_password", "safe");
      await deleteUserOption(db, user.id, "safe_open", "safe");
      await deleteUserOption(db, user.id, "safe_unlocked", "safe");
      return c.json({ code: true, data: "保险箱已关闭" });
    }
    default:
      return c.json({ code: false, data: "参数错误" });
  }
});

// listSafe/listRoot - 保险箱根目录 (未解锁返回提示列表)
explorerApi.all("/listSafe/listRoot", async (c) => {
  const user = c.get("currentUser");
  const unlocked = await getUserOption(c.env.DB, user.id, "safe_unlocked", "safe");
  if (unlocked !== "1") {
    return c.json({ code: true, data: emptyListData("{block:safe}/", "私密保险箱", user.id) });
  }
  const src = await resolveFileSource(c.env, user, "{block:safe}/");
  if (!src.ok) return c.json({ code: false, data: src.error });
  const res = await listDirectory(c.env.FILES, src.source.baseKey, "/");
  const folderList = res.folders
    .map((f) => f.key.split("/").filter(Boolean).pop() || "")
    .filter((name) => name && !name.startsWith("."))
    .map((name) => folderItem(name, "{block:safe}/", user.id, "私密保险箱", "safe"));
  const fileList = res.files
    .filter((f) => { const n = f.key.split("/").pop() || ""; return n !== ".keep" && !n.startsWith("."); })
    .map((f) => fileItem(f, "{block:safe}/", user.id, "私密保险箱", "safe"));
  return c.json({ code: true, data: { current: { name: "私密保险箱", path: "{block:safe}/", pathDisplay: "私密保险箱", type: "folder", isFolder: true }, folderList, fileList } });
});

// ============ list (main list + sidebar tree) ============

// listView/dataSave - 保存文件夹显示模式/排序偏好 (复刻 001 explorer/listView::dataSave)
explorerApi.all("/listView/dataSave", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  await listViewSave(c.env.DB, user.id, {
    clearListView: params.clearListView,
    listViewKey: params.listViewKey,
    listViewValue: params.listViewValue,
    listViewPath: params.listViewPath,
  });
  return c.json({ code: true, data: t("explorer.success") });
});

// listRecent - 最近文档 (001 explorer/listRecent: listData / listRecentWith)
async function handleListRecent(c: AppContext) {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const raw = typeof params.path === "string" && params.path ? String(params.path) : "{userRencent}";
  const parsed = parseExplorerPath(raw);
  return c.json({ code: true, data: await listRecentData(c, user, parsed) });
}
explorerApi.all("/listRecent/listData", handleListRecent);
explorerApi.all("/listRecent/listRecentWith", handleListRecent);

// listDriver - 存储挂载列表 (001 explorer/listDriver get/rootList; 仅管理员)
// 001 listDriver::driverListGroup: 同类型多存储按 driverType 归类 (超过 5 个才细分, 同类型 <3 个归入其他)
function driverGroupShow(folderList: any[]): any[] {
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
async function listDriverRoot(c: AppContext): Promise<Response> {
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
explorerApi.all("/listDriver/get", listDriverRoot);
explorerApi.all("/listDriver/rootList", listDriverRoot);

explorerApi.all("/list/path", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const rawPath = typeof params.path === "string" ? params.path : "/";
  const page = Math.max(1, parseInt(String(params.page ?? "1"), 10) || 1);
  const pageNum = Math.max(1, parseInt(String(params.pageNum ?? "500"), 10) || 500);

  // 001 listSearch: 前端搜索框走 explorer/list/path, path={search}/parentPath=..@option=..@words=..
  if (/^\{search\}(?:\/|$)/.test(rawPath)) {
    return c.json({ code: true, data: await listSearchData(c, rawPath, page, pageNum) });
  }

  const parsed = parseExplorerPath(rawPath);

  if (parsed.kind === "block") {
    return c.json({ code: true, data: await listBlockData(c, user, parsed) });
  }

  if (parsed.kind === "recycle") {
    return c.json({ code: true, data: await listRecycleData(c, user, parsed.thisPath) });
  }
  if (parsed.kind === "fav") {
    return listFav(c, user, parsed.thisPath);
  }
  if (parsed.kind === "fileType") {
    // 001 list.class.php: KOD_USER_FILE_TYPE 统一走 listFileType->get(),
    // 其中 type=photo 走 getPhoto() 返回相册模式(listTypePhoto/listTypeSet=icon/按月分组)。
    if (parsed.typeId === "photo") {
      return c.json({ code: true, data: await listPhotoData(c, user, parsed.thisPath, params) });
    }
    return c.json({ code: true, data: await listFilesByType(c, user, parsed) });
  }
  if (parsed.kind === "fileTag") {
    return c.json({ code: true, data: await listTagSourcesData(c, user, parsed) });
  }
  if (parsed.kind === "recent") {
    return c.json({ code: true, data: await listRecentData(c, user, parsed) });
  }
  if (parsed.kind === "virtual") {
    const cleanPath = parsed.thisPath.replace(/\/+$/, "");
    const shareItem = parseShareItemPath(cleanPath);
    if (shareItem) {
      const data = await listShareItemDir(c.env, user, shareItem.shareID, shareItem.rel, parsed.thisPath);
      if (data) return c.json({ code: true, data });
      return c.json({ code: false, data: "分享不存在！" });
    }
    const virtualNames: Record<string, string> = {
      "{userShare}": "我分享的",
      "{userShareLink}": "外链分享",
      "{shareToMe}": "分享给我的",
      "{groupRootSelf}": "我的部门",
      "{search}": "搜索",
    };
    if (cleanPath === "{userShare}") {
      const data = await listUserShareVirtual(c.env, user, parsed.thisPath, false);
      return c.json({ code: true, data });
    }
    if (cleanPath === "{userShareLink}") {
      const data = await listUserShareVirtual(c.env, user, parsed.thisPath, true);
      return c.json({ code: true, data });
    }
    if (cleanPath === "{shareToMe}" || cleanPath.startsWith("{shareToMe:")) {
      const data = await listShareToMeVirtual(c.env, user, parsed.thisPath);
      return c.json({ code: true, data });
    }
    if (cleanPath === "{groupRootSelf}") {
      return c.json({ code: true, data: await listGroupSelf(c.env, user, parsed.thisPath) });
    }
    const vname = virtualNames[cleanPath] || "";
    return c.json({ code: true, data: emptyListData(parsed.thisPath, vname, user.id) });
  }

  const src = await resolveFileSource(c.env, user, rawPath);
  if (!src.ok) return c.json({ code: false, data: src.error });
  const source = src.source;

  // 部门空间列出需 show 权限 (001: 无权限时静默不显示, 返回 pathNotExists)
  if (source.type === "group") {
    const authCheck = await requireSourceAuth(c.env, user, source, AUTH_SHOW, "common.pathNotExists");
    if (!authCheck.ok) return c.json({ code: false, data: authCheck.error });
  }

  const dirPath = normDirPath(src.relPath);
  // 前端依赖虚拟路径（如 {source:home}/桌面/）进行导航；真实路径仅用于 R2 访问。
  const virtualDir = parsed.thisPath.endsWith("/") ? parsed.thisPath : parsed.thisPath + "/";

  // 部门空间的面包屑链显示 (个人空间显示 "个人空间")
  let pathDisplayBase = "个人空间";
  let groupMeta: { groupPathRoot: string; groupPathDisplay: string; parentLevel: string } | null = null;
  let groupParentID: number | string = 0;
  if (source.type === "group") {
    const chain = await groupChain(c.env, source.targetID);
    groupMeta = groupChainMeta(chain);
    pathDisplayBase = groupMeta.groupPathDisplay;
    groupParentID = chain.length > 1 ? chain[chain.length - 2].id : 0;
  } else if (source.type === "io") {
    pathDisplayBase = source.displayName;
  } else if (source.type === "safe") {
    pathDisplayBase = "私密保险箱";
  }

  try {
    if (dirPath === "/" && source.type === "user") await ensureDesktopFolder(c.env, source.baseKey);
    let folders: R2Object[], files: R2Object[];
    const io = externalIoOf(source);
    if (io) {
      // 外部存储挂载: 通过 io 客户端 list (S3 list-objects-v2 / 七牛 RS / 又拍云 REST, delimiter 目录语义)
      const prefix = keyFromBase(source.baseKey, dirPath);
      const res = await io.list(prefix);
      folders = res.folders.map((p) => toR2LikeObject(p, 0, "inode/directory"));
      // 过滤目录占位对象自身 (key 恰等于 prefix, 如 mkdir 创建的 "dir/"), 避免目录内显示自身
      files = res.files.filter((f) => f.key !== prefix && f.key !== prefix.replace(/\/$/, "")).map((f) => toR2LikeObject(f.key, f.size));
    } else {
      const res = await listDirectory(c.env.FILES, source.baseKey, dirPath);
      folders = res.folders;
      files = res.files;
    }

    const folderList = folders
      .map((f) => f.key.split("/").filter(Boolean).pop() || "")
      .filter((name) => name && !name.startsWith("."))
      .map((name) => folderItem(name, virtualDir, user.id, pathDisplayBase));

    // 001 listSafe.appendSafe: 个人空间根目录追加保险箱入口
    // 001 listSafe.appendSafeUserRootAdmin: 管理员浏览他人根目录时显示该用户的保险箱 (ADMIN_ALLOW_USER_SAFE)
    if (dirPath === "/" && source.type === "user" && page === 1) {
      const isOtherRoot = source.targetID !== user.id;
      if (isOtherRoot) {
        const allow = await getSetting(c.env.DB, "ADMIN_ALLOW_USER_SAFE");
        const ownerSafe = allow === "1" ? await getUserOption(c.env.DB, source.targetID, "safe_open", "safe") : null;
        if (allow === "1" && ownerSafe === "1") {
          folderList.push({
            name: "私密保险箱",
            path: `{block:safe:${source.targetID}}/`,
            type: "folder",
            isFolder: true,
            pathDesc: "私密保险箱",
            pathSafe: "isLogin",
            pathReadOnly: true,
            metaInfo: { systemSort: 3000000000, systemSortHidden: true },
          });
        }
      } else {
        const safeOpen = await getUserOption(c.env.DB, user.id, "safe_open", "safe");
        if (safeOpen === "1") {
          const safeUnlocked = await getUserOption(c.env.DB, user.id, "safe_unlocked", "safe");
          folderList.push({
            name: "私密保险箱",
            path: "{block:safe}/",
            type: "folder",
            isFolder: true,
            pathDesc: "私密保险箱",
            pathSafe: safeUnlocked === "1" ? "isLogin" : "isNotLogin",
            pathReadOnly: true,
            metaInfo: { systemSort: 3000000000, systemSortHidden: true },
          });
        }
      }
    }

    const fileList: any[] = [];
    for (const f of files) {
      const n = f.key.split("/").pop() || "";
      if (n === ".keep" || n.startsWith(".")) continue;
      const item = fileItem(f, virtualDir, user.id, pathDisplayBase);
      if (!io) await pathParseOexe(c.env.FILES, source.baseKey, item);
      fileList.push(item);
    }
    // 001 pathInfoCover: 自定义封面 (user_sourceCover) 注入 fileThumb/fileThumbCover
    await applyPathInfoCoverBatch(c.env.DB, [...folderList, ...fileList], getAppHost(c));
    // 001 fileThumb 插件: 服务端无解码器, 交由前端 coverConvert.js 转码, 这里只补原文件 URL
    await applyClientThumbCovers(c.env.DB, fileList, getAppHost(c));

    const currentName = dirPath === "/" ? (source.type === "group" || source.type === "io" || source.type === "safe" ? source.displayName : rootName(user)) : dirPath.split("/").filter(Boolean).pop() || rootName(user);
    const current: Record<string, unknown> = {
      name: currentName,
      path: parsed.thisPath,
      pathDisplay: itemPathDisplay(parsed.thisPath, pathDisplayBase),
      type: "folder",
      isFolder: true,
      isWriteable: true,
      isReadable: true,
      isTruePath: true,
      targetType: source.type,
      targetID: source.type === "group" || source.type === "io" ? source.targetID : user.id,
    };
    if (source.type === "group" && groupMeta) {
      current.groupPathRoot = groupMeta.groupPathRoot;
      current.groupPathDisplay = groupMeta.groupPathDisplay;
      current.hasFolder = true;
      current.hasFile = true;
      current.ioDriver = source.ioDriver ?? 0;
      if (src.relPath === "/") {
        // 部门根目录才有 sourceID/parentID(父部门), 供前端根图标与重命名判定
        current.sourceID = source.targetID;
        current.sourceRoot = "groupPath";
        current.parentID = groupParentID;
      }
    }

    const totalNum = folderList.length + fileList.length;
    const pageTotal = Math.max(1, Math.ceil(totalNum / pageNum));

    // 001 appendChildren: 部门根目录罗列子部门 (对齐 groupArray),
    // 受 enableListGroup / groupListChild 配置控制
    let groupList: Record<string, unknown>[] = [];
    let groupShow: Record<string, unknown>[] | undefined;
    const enableListGroup = await getSetting(c.env.DB, "enableListGroup");
    const groupListChild = await getSetting(c.env.DB, "groupListChild");
    // 001: groupListChild 未配置时默认罗列; '0'/'2' 不罗列 (2 仅树目录罗列)
    const showChildren = source.type === "group" && dirPath === "/" && enableListGroup !== "0" && groupListChild !== "0" && groupListChild !== "2";
    if (showChildren) {
      const children: any = await c.env.DB.prepare(
        "SELECT id, name, parent_id, sort, status FROM groups WHERE parent_id = ? AND status = 1 ORDER BY sort, id"
      ).bind(source.targetID).all();
      for (const child of children.results) {
        const cchain = await groupChain(c.env, child.id);
        const cmeta = groupChainMeta(cchain);
        groupList.push({
          name: child.name,
          path: `{source:${child.id}}/`,
          pathDisplay: cmeta.groupPathDisplay + "/",
          pathFather: parsed.thisPath,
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
          targetID: child.id,
          sourceID: child.id,
          parentID: child.parent_id,
          sourceRoot: "groupPath",
          ioDriver: 0,
          groupPathRoot: cmeta.groupPathRoot,
          groupPathDisplay: cmeta.groupPathDisplay,
          ext: "",
          size: 0,
          modifyTime: nowSec(),
          createTime: nowSec(),
        });
      }
      if (groupList.length > 0) {
        groupShow = [
          { type: "childGroup", title: "子部门", filter: { sourceRoot: "groupPath" } },
          { type: "childContent", title: "部门内容", filter: { sourceRoot: "!=groupPath" } },
        ];
      }
    }

    // 001 groupSpaceLimit: 部门空间配额展示; 个人空间显示默认存储(R2 10G)总容量与已用
    let targetSpace = { sizeMax: 0, sizeUse: 0 };
    if (source.type === "group") {
      const gSize = await c.env.DB.prepare(
        "SELECT size_max, size_use FROM groups WHERE id = ?"
      ).bind(source.targetID).first<{ size_max: number; size_use: number }>();
      if (gSize) {
        const used = await sourceUsedSize(c.env, source);
        // 001 groups.size_max 以 GB 存储, 返回前换算字节 (对齐 targetSpace 字节语义)
        targetSpace = { sizeMax: Math.round((gSize.size_max ?? 0) * 1024 * 1024 * 1024), sizeUse: used };
      }
    } else if (source.type === "io") {
      const io = await getIoSourceById(c.env.DB, source.targetID);
      // 001 io_source.size_max 以 GB 存储, 返回前换算字节 (对齐 targetSpace 字节语义)
      const sizeMax = io ? Math.round(parseInt(String(io.size_max ?? "0"), 10) * 1024 * 1024 * 1024) : 0;
      // 系统内置 R2 存储走原生扫描; 外链存储走 list-all 统计
      const used = parseInt(String(source.system ?? "0"), 10) === 1
        ? await sourceUsedSize(c.env, source)
        : await ioSpaceUsed(ioClientOf(source), source.baseKey);
      targetSpace = { sizeMax, sizeUse: used };
    } else {
      const io = await getDefaultIoSource(c.env.DB);
      // 001 io_source.size_max 以 GB 存储, 返回前换算字节 (对齐 targetSpace 字节语义)
      const sizeMax = io ? Math.round(parseInt(String(io.size_max ?? "0"), 10) * 1024 * 1024 * 1024) : 0;
      targetSpace = { sizeMax, sizeUse: await sourceUsedSize(c.env, source) };
    }

    // 附加存储空间字段 (前端 bindEventSpace 优先读 current.driverSpace + current.size 显示"已用/总量")
    (current as Record<string, unknown>).driverSpace = targetSpace.sizeMax;
    (current as Record<string, unknown>).size = targetSpace.sizeUse;

    // 001 tagAppendItem: 部门空间注入公共标签展示信息
    if (source.type === "group") {
      const tagData = await getGroupTag(c.env.DB, source.targetID);
      const isRoot = await isGroupAdmin(c.env, user, source.targetID);
      const hasTag = Array.isArray(tagData.list) && tagData.list.length > 0;
      const baseSourceInfo: Record<string, unknown> = { isGroupRoot: isRoot, isGroupHasTag: hasTag };
      if (src.relPath === "/") {
        (current as Record<string, unknown>).sourceInfo = {
          ...baseSourceInfo,
          groupTagList: { ...tagData, isGroupRoot: isRoot, isGroupHasTag: hasTag },
        };
      }
      const groupItems = [...folderList, ...fileList, ...groupList] as Record<string, unknown>[];
      const tagMap = hasTag ? await sourceTagMap(c.env.DB, source.targetID) : {};
      for (const item of groupItems) {
        const info: Record<string, unknown> = { ...baseSourceInfo };
        const sid = String(item.sourceID ?? "");
        const tags = tagMap[sid];
        if (tags && tags.length > 0) info.groupTagInfo = getTags(tagData, tags);
        item.sourceInfo = info;
      }
    }

    // 001 fav::favAppendItem: 标记已收藏项 (列表中显示收藏状态)
    const favList = await getFavorites(c.env.DB, user.id).catch(() => [] as any[]);
    if (favList.length > 0) {
      const favMap = new Map<string, any>();
      for (const f of favList) {
        favMap.set(f.path, f);
        favMap.set(f.path.replace(/\/+$/, ""), f);
      }
      for (const item of [...folderList, ...fileList] as Record<string, unknown>[]) {
        const p = String(item.path ?? "");
        const fav = favMap.get(p) || favMap.get(p.replace(/\/+$/, ""));
        if (fav) {
          item.sourceInfo = { ...(item.sourceInfo as Record<string, unknown> || {}), isFav: 1, favName: fav.name, favID: fav.id };
        }
      }
    }

    // 001 list::parseData 附加项: 分享角标(sourceInfo.shareInfo) 与 历史版本数(historyCount)
    // 001 list::parseData: 按系统设置 pathHidden 隐藏文件 (默认 Thumb.db,.DS_Store,.git,...)
    {
      const hiddenPatterns = String((await getSetting(c.env.DB, "pathHidden")) || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      // 内部临时目录(打包下载产物) 始终隐藏, 不受后台 pathHidden 配置影响
      if (!hiddenPatterns.includes(".temp")) hiddenPatterns.push(".temp");
      if (hiddenPatterns.length > 0) {
        const isHidden = (name: string) =>
          hiddenPatterns.some((p) => (p.startsWith("*") ? name.endsWith(p.slice(1)) : name === p));
        for (let i = folderList.length - 1; i >= 0; i--) {
          if (isHidden(String((folderList[i] as any)?.name || ""))) folderList.splice(i, 1);
        }
        for (let i = fileList.length - 1; i >= 0; i--) {
          if (isHidden(String((fileList[i] as any)?.name || ""))) fileList.splice(i, 1);
        }
      }
    }

    const allItems = [...folderList, ...fileList] as Record<string, any>[];
    await applyShareInfoBatch(c.env.DB, user.id, allItems);
    await applyHistoryCountBatch(c.env.DB, allItems);
    // 001 文档密级: 列表项注入 metaInfo.user_sourceSecret, 前端据此渲染密级徽标
    await applySourceSecretBatch(c.env.DB, allItems);
    // 001 编辑锁: systemLock 为他人设置且未超时时 isWriteable=false
    await applySystemLockBatch(c.env.DB, user.id, allItems);

    // 001 listDriver::parsePathIO: 外部存储项补 io 驱动信息 (图标/类型列/属性面板)
    if (source.type === "io") {
      const ioLabel = ioTypeLabel(String(source.driver || ""));
      const ioConfig = (source.ioConfig as Record<string, any>) || {};
      for (const item of allItems) {
        item.ioDriver = source.driver ?? "";
        item.ioType = ioLabel;
        item.ioIsSystem = parseInt(String(source.system ?? "0"), 10) === 1 ? 1 : 0;
        if (ioConfig.domain) item.ioDomain = String(ioConfig.domain);
        if (ioConfig.bucket) item.ioBucket = String(ioConfig.bucket);
        if (ioConfig.basePath) item.ioBasePath = String(ioConfig.basePath);
      }
    }

    // 001 listView::listDataSet: 当前路径生效的显示模式/排序偏好
    const listView = await listViewApply(c.env.DB, user.id, parsed.thisPath);

    const responseData: Record<string, unknown> = {
      current,
      folderList,
      fileList,
      groupList,
      groupShow,
      pageInfo: { totalNum: totalNum + groupList.length, pageNum, page, pageTotal },
      thisPath: parsed.thisPath,
      targetSpace,
      ...listView,
    };

    // 001 listPassword::appendSafe: 当前(或上层)文件夹需要密码时清空列表并下发提示
    const passInput = typeof params.folderPassword === "string" ? params.folderPassword : "";
    const passInfo = await checkAllowPassword(c.env, user, source, virtualDir, passInput);
    if (passInfo) {
      const tips = "explorer.folderPass.tips;" + htmlEntities(passInfo.folderPasswordDesc || "");
      responseData.folderList = [];
      responseData.fileList = [];
      responseData.groupList = [];
      delete responseData.groupShow;
      responseData.pageInfo = { totalNum: 0, pageNum, page, pageTotal: 1 };
      responseData.folderTips = tips;
      responseData.pathDesc = tips;
      responseData.folderPasswordNeed = folderPasswordNeed(passInfo);
    }

    return c.json({ code: true, data: responseData });
  } catch (err: any) {
    return c.json({ code: false, data: err.message });
  }
});

async function listFav(c: AppContext, user: Vars["currentUser"], thisPath: string) {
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

/** "我的部门" ({groupRootSelf}): 罗列当前用户所在部门 (部门根目录项, path 为 {source:ID}/)。 */
async function listGroupSelf(env: Env, user: Vars["currentUser"], thisPath: string): Promise<Record<string, unknown>> {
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

// treeList - legacy sidebar folder tree (frontend actually uses /list/path)
explorerApi.all("/list/tree", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = normDirPath(typeof params.path === "string" ? params.path : "/");

  try {
    const { folders } = await listDirectory(c.env.FILES, userSource(user).baseKey, path);
    const dirs = folders.map((p) => {
      const name = p.key.split("/").filter(Boolean).pop() || "";
      return folderItem(name, path, user.id);
    });
    return c.json({ code: true, data: dirs });
  } catch (err: any) {
    return c.json({ code: false, data: err.message });
  }
});

// ============ listFileType (001 explorer/listFileType) ============

// block - 文件类型列表
explorerApi.all("/listFileType/block", async (c) => {
  return c.json({ code: true, data: blockFileType() });
});

// get - 按类型列出 (type=photo 时相册模式)
explorerApi.all("/listFileType/get", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const type = typeof params.type === "string" ? params.type : "";
  const rawPath = typeof params.path === "string" && params.path ? params.path : `{userFileType:${type}}/`;
  if (type === "photo") {
    return c.json({ code: true, data: await listPhotoData(c, user, rawPath, params) });
  }
  const parsed: ExplorerPath = { kind: "fileType", realPath: "/", typeId: type, thisPath: rawPath };
  return c.json({ code: true, data: await listFilesByType(c, user, parsed) });
});

// pathInfo - file/folder detail (right-click context menu)
explorerApi.all("/index/pathInfo", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const items = parseDataArr(params.dataArr);
  if (items.length === 0) return c.json({ code: false, data: "No data" });

  const result: any[] = [];
  for (const item of items) {
    const path = item.path;
    if (!path) continue;
    const isFolder = path.endsWith("/");
    const name = path.split("/").filter(Boolean).pop() || path;
    const meta = await getSourceMeta(c.env.DB, fileSourceID(path));

    if (isFolder) {
      const src = await resolveFileSource(c.env, user, path);
      if (!src.ok) continue;
      if (rootDisabledActions(src.source, src.relPath, "pathInfo")) {
        continue;
      }
      const infoAuth = await requireSourceAuth(c.env, user, src.source, AUTH_VIEW, undefined, undefined, src.relPath);
      if (!infoAuth.ok) continue;
      result.push({
        name,
        path,
        pathDisplay: displayPath(path),
        type: "folder",
        isFolder: true,
        isParent: true,
        hasChildren: true,
        isWriteable: true,
        isReadable: true,
        isTruePath: true,
        sourceID: fileSourceID(path),
        targetType: src.source.type,
        targetID: src.source.targetID,
        size: 0,
        ext: "",
        modifyTime: nowSec(),
        createTime: nowSec(),
        metaInfo: meta,
        desc: meta.desc || "",
      });
    } else {
      const src = await resolveFileSource(c.env, user, path);
      if (!src.ok) continue;
      const infoAuth = await requireSourceAuth(c.env, user, src.source, AUTH_VIEW, undefined, undefined, src.relPath);
      if (!infoAuth.ok) continue;
      const key = keyFromBase(src.source.baseKey, src.relPath);
      const io = externalIoOf(src.source);
      let obj: { size: number; uploaded?: Date } | null = null;
      if (io) {
        const h = await io.head(key);
        if (h) obj = { size: h.size, uploaded: h.lastModified ? new Date(h.lastModified) : undefined };
      } else {
        obj = await c.env.FILES.head(key).catch(() => null);
      }
      if (obj) {
        const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
        result.push({
          name,
          path,
          pathDisplay: displayPath(path),
          type: "file",
          typeCat: kodFileType(name),
          isFolder: false,
          isWriteable: true,
          isReadable: true,
          isTruePath: true,
          sourceID: fileSourceID(path),
          targetType: src.source.type,
          targetID: src.source.targetID,
          size: obj.size,
          ext,
          modifyTime: toUnix(obj.uploaded),
          createTime: nowSec(),
          metaInfo: meta,
          desc: meta.desc || "",
          downloadPath: await fileHashLink(c, path),
        });
      }
    }
  }

  if (result.length === 0) return c.json({ code: false, data: "路径不存在" });
  await applyPathInfoCoverBatch(c.env.DB, result, getAppHost(c));
  await applyClientThumbCovers(c.env.DB, result, getAppHost(c));
  // 001 index::fileInfoAddHistory + userShare::shareAppendItem + 文档密级: 详情项同样需要这些字段
  await applyHistoryCountBatch(c.env.DB, result);
  await applyShareInfoBatch(c.env.DB, user.id, result);
  await applySourceSecretBatch(c.env.DB, result);
  await applySystemLockBatch(c.env.DB, user.id, result);
  if (result.length === 1) return c.json({ code: true, data: result[0] });
  return c.json({ code: true, data: result });
});

// ============ index meta (setDesc / setMeta / pathLog / pathCrypt / pathAllowCheck / updateLastOpen) ============

/** 001 explorerIndex::pathAllowCheck: 校验文件名非法字符; 无错误返回 null。 */
function pathAllowCheckName(name: string): string | null {
  const notAllow = ["/", "\\", ":", "*", "?", '"', "<", ">", "|"];
  const trimmed = (name || "").trim();
  if (!trimmed) return null;
  let check = "";
  for (const ch of trimmed) check += notAllow.includes(ch) ? "_" : ch;
  if (check !== trimmed) return "explorer.charNoSupport" + notAllow.join(",");
  return null;
}

/** 解析路径对应的稳定 sourceID (worker 以虚拟路径 hash 驱动, 与列表项/pathInfo 一致)。 */
function metaSourceID(path: string): number {
  return fileSourceID(path);
}

/**
 * 同一用户同一文件 5 分钟内只记录一次最近打开时间。
 * fileOut 每发一次请求都会调用(视频拖动进度会产生几十个 Range 请求),
 * 原先每次都写 2 次 D1(source_meta + recent), 节流后写入量大幅下降。
 */
const lastOpenThrottle = new Map<string, number>();
const LAST_OPEN_WINDOW = 5 * 60 * 1000;

/** 001 explorerIndex::updateLastOpen: 记录文件最近打开时间 (仅文件)。 */
async function updateLastOpen(db: D1Database, path: string, userID?: number): Promise<void> {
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

/** 记录最近访问 (mirrors 001 listRecent; upsert 同一用户同一路径仅保留最新时间)。 */
async function touchRecent(db: D1Database, userID: number, path: string, type: string): Promise<void> {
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

/** 001 listRecent/listData: 按最近打开时间列出文件/文件夹。 */
async function listRecentData(c: AppContext, user: Vars["currentUser"], parsed: ExplorerPath): Promise<Record<string, unknown>> {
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

function metaTruthy(v: unknown): boolean {
  return v !== undefined && v !== null && v !== "" && v !== "0" && v !== 0 && v !== false;
}

const SOURCE_META_KEYS = new Set([
  "systemSort", "systemLock", "systemLockTime",
  "folderPassword", "folderPasswordDesc", "folderPasswordTimeTo",
  "user_sourceAlias", "user_sourceCover", "user_sourceNumber", "user_sourceParticipant",
]);

// setDesc - 设置文档描述 (复刻 001 explorer/index::setDesc)
explorerApi.all("/index/setDesc", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = String(params.path ?? "");
  const desc = String(params.desc ?? "");
  if (!path) return c.json({ code: false, data: "explorer.error" });

  const maxLen = parseInt(String((await getSetting(c.env.DB, "fileDescLengthMax")) ?? "0"), 10);
  const limit = maxLen > 0 ? maxLen : 2000;
  if (desc.length > limit) return c.json({ code: false, data: `explorer.descTooLong(explorer.noMoreThan${limit})` });

  const src = await resolveFileSource(c.env, user, path);
  if (!src.ok) return c.json({ code: false, data: src.error });
  await setSourceMeta(c.env.DB, metaSourceID(path), "desc", desc);
  return c.json({ code: true, data: desc });
});

// setMeta - 设置文档元信息 (复刻 001 explorer/index::setMeta)
explorerApi.all("/index/setMeta", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = String(params.path ?? "");
  const raw = params.data;
  if (!path || !raw) return c.json({ code: false, data: "explorer.error" });

  let meta: Record<string, any>;
  try {
    meta = JSON.parse(String(raw));
  } catch {
    return c.json({ code: false, data: "explorer.error" });
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return c.json({ code: false, data: "explorer.error" });

  const src = await resolveFileSource(c.env, user, path);
  if (!src.ok) return c.json({ code: false, data: src.error });

  const sid = metaSourceID(path);
  const existing = await getSourceMeta(c.env.DB, sid);
  // 001 index::sourceSecretApply: 先摘出 user_sourceSecret 落 source_secret 表
  // (仅部门空间 + 系统开启密级 + 管理员/白名单用户才写库, 但该 key 始终不进入 source_meta)
  await applySourceSecret(c.env.DB, user, sid, src.source.type, meta);

  // 001 thumbClear: clear=1 时清空封面与缓存时间
  if (String(params.clear ?? "") === "1") {
    await setSourceMeta(c.env.DB, sid, "user_sourceCover", "");
    await setSourceMeta(c.env.DB, sid, "modifyTimeShow", String(Math.floor(Date.now() / 1000)));
  }

  const bulk: Record<string, any> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (!SOURCE_META_KEYS.has(key)) return c.json({ code: false, data: "key error!" });
    if (key === "systemLock" && metaTruthy(value) && metaTruthy(existing.systemLock)) {
      return c.json({ code: false, data: "explorer.fileLockError" });
    }
    bulk[key] = value === "" || value === null || value === undefined
      ? null
      : (typeof value === "object" ? JSON.stringify(value) : value);
  }
  // 设置文件夹密码时自动记录设置人
  if (Object.prototype.hasOwnProperty.call(meta, "folderPassword")) {
    bulk["folderPasswordUser"] = metaTruthy(meta["folderPassword"]) ? user.id : null;
  }
  await setSourceMetaBulk(c.env.DB, sid, bulk);

  const infoMeta = await getSourceMeta(c.env.DB, sid);
  return c.json({ code: true, data: { path, sourceID: sid, metaInfo: infoMeta, desc: infoMeta.desc || "" } });
});

// pathLog - 文件操作日志 (复刻 001 explorer/index::pathLog, 数据源为 audit_logs)
explorerApi.all("/index/pathLog", async (c) => {
  const params = await reqParams(c);
  const path = String(params.path ?? "");
  if (!path) return c.json({ code: false, data: "path error" });
  const base = path.replace(/\/+$/, "");
  const rows: any = await c.env.DB.prepare(
    "SELECT id, action, user_id, path, detail, created_at FROM audit_logs WHERE path = ? OR path LIKE ? ORDER BY id DESC LIMIT 50"
  ).bind(path, base + "/%").all();
  const list = rows.results.map((r: any) => ({
    id: r.id,
    type: r.action,
    action: r.action,
    userID: r.user_id,
    path: r.path,
    desc: r.detail || "",
    time: toUnix(r.created_at),
    createTime: toUnix(r.created_at),
  }));
  return c.json({
    code: true,
    data: {
      list,
      pageInfo: { totalNum: list.length, page: 1, pageNum: 50, pageTotal: 1 },
    },
  });
});

// pathCrypt - 文件名加解密 (复刻 001 explorer/index::pathCrypt)
explorerApi.all("/index/pathCrypt", async (c) => {
  const params = await reqParams(c);
  const path = String(params.path ?? "");
  const en = String(params.en ?? "1") !== "0";
  const pass = ((await getSetting(c.env.DB, "systemPassword", true)) ?? "") + "encode";
  if (!path) return c.json({ code: true, data: "" });
  return c.json({ code: true, data: en ? mcryptEncode(path, pass) : mcryptDecode(path, pass) });
});

// pathAllowCheck - 文件名合法性校验 (复刻 001 explorer/index::pathAllowCheck)
explorerApi.all("/index/pathAllowCheck", async (c) => {
  const params = await reqParams(c);
  const path = String(params.path ?? "");
  const name = path.replace(/\/+$/, "").split("/").pop() || "";
  const err = pathAllowCheckName(name);
  if (err) return c.json({ code: false, data: err });
  return c.json({ code: true, data: t("explorer.success") });
});

// updateLastOpen - 更新文件最近打开时间 (复刻 001 explorer/index::updateLastOpen)
explorerApi.all("/index/updateLastOpen", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  await updateLastOpen(c.env.DB, String(params.path ?? ""), user?.id);
  return c.json({ code: true, data: t("explorer.success") });
});

// mkdir - create folder (path is full path including new folder name)
explorerApi.all("/index/mkdir", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const rawPath = typeof params.path === "string" ? params.path : "/";
  const src = await resolveFileSource(c.env, user, rawPath);
  if (!src.ok) return c.json({ code: false, data: src.error });
  const fullPath = normDirPath(src.relPath);

  // 001 auth: 新建文件夹需 edit 权限
  const mkAuth = await requireSourceAuth(c.env, user, src.source, AUTH_UPLOAD, undefined, undefined, src.relPath);
  if (!mkAuth.ok) return c.json({ code: false, data: mkAuth.error });

  try {
    // 对象存储(含 R2)无目录概念: 创建 `fullPath/` 占位对象 (以 "/" 结尾),
    // R2/S3 list 用 delimiter="/" 时该 key 会出现在 delimitedPrefixes 中, 前端识别为文件夹。
    const dirKey = keyFromBase(src.source.baseKey, fullPath + "/");
    const io = externalIoOf(src.source);
    if (io) {
      await io.put(dirKey, new Uint8Array(0));
    } else {
      await c.env.FILES.put(dirKey, "");
    }
    await addAuditLog(c.env.DB, "mkdir", user.id, fullPath, null, null, null);
    invalidateSpaceUsageByBase(src.source.baseKey);
    return c.json({ code: true, data: "ok", info: fullPath });
  } catch (err: any) {
    return c.json({ code: false, data: err.message });
  }
});

// mkfile - create file (path is full path including new file name)
explorerApi.all("/index/mkfile", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const rawPath = typeof params.path === "string" ? params.path : "";
  if (!rawPath) return c.json({ code: false, data: "参数错误" });
  const src = await resolveFileSource(c.env, user, rawPath);
  if (!src.ok) return c.json({ code: false, data: src.error });
  const fullPath = src.relPath;

  // 001 auth: 新建文件需 edit 权限
  const mkAuth = await requireSourceAuth(c.env, user, src.source, AUTH_UPLOAD, undefined, undefined, src.relPath);
  if (!mkAuth.ok) return c.json({ code: false, data: mkAuth.error });

  try {
    let content = typeof params.content === "string" ? params.content : "";
    if (params.base64 === "1") {
      content = decodeBase64(content);
    }
    const key = keyFromBase(src.source.baseKey, fullPath);
    const io = externalIoOf(src.source);
    if (io) {
      await io.put(key, new TextEncoder().encode(content), "text/plain; charset=utf-8");
    } else {
      await c.env.FILES.put(key, content);
    }
    await addAuditLog(c.env.DB, "mkfile", user.id, fullPath, null, null, null);
    invalidateSpaceUsageByBase(src.source.baseKey);
    return c.json({ code: true, data: "ok", info: fullPath });
  } catch (err: any) {
    return c.json({ code: false, data: err.message });
  }
});

// pathRename - rename file/folder
explorerApi.all("/index/pathRename", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const emit = async (code: boolean, data: unknown, info?: string) => {
    if (typeof params.longTaskID === "string" && params.longTaskID) {
      await taskResultSet(c.env.DB, params.longTaskID, JSON.stringify({ code, data, ...(info ? { info } : {}) }));
    }
    return c.json({ code, data, ...(info ? { info } : {}) });
  };
  const path = typeof params.path === "string" ? params.path : "";
  const newName = typeof params.newName === "string" ? params.newName : "";
  if (!path || !newName) return emit(false, "common.invalidParam");
  if (newName.includes("/")) return emit(false, "common.invalidParam");

  // 001 explorerIndex::pathAllowCheck: 非法字符 + 名称长度上限
  const nameError = pathAllowCheckName(newName);
  if (nameError) return emit(false, nameError);
  const nameMaxLength = parseInt(String((await getSetting(c.env.DB, "fileNameLengthMax")) ?? "0"), 10);
  if (nameMaxLength > 0 && [...newName].length > nameMaxLength) {
    return emit(false, t("common.lengthLimit") + ` (max=${nameMaxLength})`);
  }

  const src = await resolveFileSource(c.env, user, path);
  if (!src.ok) return emit(false, src.error);
  const baseKey = src.source.baseKey;
  const realPath = src.relPath;
  const isFolder = realPath.endsWith("/");
  const parentPath = realPath.substring(0, realPath.lastIndexOf("/") + 1);
  const newPath = parentPath + newName + (isFolder ? "/" : "");

  // 001 pathRootCheck: 根目录禁止重命名
  if (rootDisabledActions(src.source, realPath, "pathRename")) {
    return emit(false, "explorer.pathNotSupport");
  }
  // 001 auth: 重命名需 edit 权限
  const renameAuth = await requireSourceAuth(c.env, user, src.source, AUTH_EDIT, undefined, undefined, src.relPath);
  if (!renameAuth.ok) return emit(false, renameAuth.error);

  try {
    const oldKey = keyFromBase(baseKey, realPath);
    const newKey = keyFromBase(baseKey, newPath);
    const io = externalIoOf(src.source);

    // 001 pathRename: 目标已存在则直接失败 (避免静默覆盖同名文件)
    if (newKey !== oldKey) {
      const destPrefix = newKey.endsWith("/") ? newKey : newKey + "/";
      let exists = false;
      if (isFolder) {
        if (io) {
          const listed = await io.list(destPrefix).catch(() => null);
          exists = !!listed && (listed.folders.length > 0 || listed.files.length > 0);
        } else {
          const listed = await c.env.FILES.list({ prefix: destPrefix, limit: 1 });
          exists = listed.objects.length > 0 || (listed.delimitedPrefixes || []).length > 0;
        }
      } else if (io) {
        exists = !!(await io.head(newKey).catch(() => null));
      } else {
        exists = !!(await c.env.FILES.head(newKey).catch(() => null));
      }
      if (exists) return emit(false, "explorer.pathExists");
    }

    if (io) {
      // 外部存储: io copy + delete (文件夹遍历前缀逐个迁移)
      if (isFolder) {
        const prefix = oldKey.endsWith("/") ? oldKey : oldKey + "/";
        const destPrefix = newKey.endsWith("/") ? newKey : newKey + "/";
        const all = await io.listAll(prefix);
        for (const o of all) {
          const rel = o.key.slice(prefix.length);
          await io.copy(o.key, destPrefix + rel);
          await io.delete(o.key);
        }
        await io.delete(oldKey);
      } else {
        await io.copy(oldKey, newKey);
        await io.delete(oldKey);
      }
    } else if (isFolder) {
      const prefix = oldKey.endsWith("/") ? oldKey : oldKey + "/";
      const destPrefix = newKey.endsWith("/") ? newKey : newKey + "/";
      let cursor: string | undefined;
      do {
        const batch = await c.env.FILES.list({ prefix, cursor });
        for (const o of batch.objects) {
          const relPath = o.key.slice(prefix.length);
          const data = await c.env.FILES.get(o.key);
          if (data) {
            await c.env.FILES.put(destPrefix + relPath, data.body, { httpMetadata: o.httpMetadata, customMetadata: o.customMetadata });
            await c.env.FILES.delete(o.key);
          }
        }
        cursor = batch.truncated ? batch.cursor : undefined;
      } while (cursor);
    } else {
      const obj = await c.env.FILES.get(oldKey);
      if (obj) {
        await c.env.FILES.put(newKey, obj.body, { httpMetadata: obj.httpMetadata, customMetadata: obj.customMetadata });
        await c.env.FILES.delete(oldKey);
      }
    }

    await addAuditLog(c.env.DB, "rename", user.id, path, null, null, `New: ${newName}`);
    const virtualNewPath = path.substring(0, path.lastIndexOf("/") + 1) + newName + (isFolder ? "/" : "");
    return emit(true, "ok", virtualNewPath);
  } catch (err: any) {
    return emit(false, err.message);
  }
});

// pathDelete - delete files/folders (default: move to recycle bin; shiftDelete: hard delete)
explorerApi.all("/index/pathDelete", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  // 001 语义: 带 longTaskID 的写操作, 同步结果写入 result_<id> 缓存, 供前端 abort 后轮询取回
  const emit = async (code: boolean, data: unknown) => {
    if (typeof params.longTaskID === "string" && params.longTaskID) {
      await taskResultSet(c.env.DB, params.longTaskID, JSON.stringify({ code, data }));
    }
    return c.json({ code, data });
  };
  let items = parseDataArr(params.dataArr);
  // 兼容单文件 path 参数 (部分场景前端可能只传 path)
  if (items.length === 0 && typeof params.path === "string" && params.path) {
    items = [{ path: params.path }];
  }
  if (items.length === 0) return emit(false, "参数错误");

  // 001: Shift+删除 硬删; 否则按用户配置 recycleOpen 决定是否进回收站 (默认进回收站)
  // 写入(setConfig/userDefaultInit)均为 type=''; 读取必须同 type, 否则永远读不到而恒为开启。兼容历史 config 类型数据。
  const shiftDelete = params.shiftDelete === "1" || params.shiftDelete === true;
  let recycleOpenVal = await getUserOption(c.env.DB, user.id, "recycleOpen");
  if (recycleOpenVal === null) {
    recycleOpenVal = await getUserOption(c.env.DB, user.id, "recycleOpen", "config");
  }
  const recycleOpen = recycleOpenVal !== "0";
  const toRecycle = !shiftDelete && recycleOpen;

  try {
    for (const item of items) {
      const src = await resolveFileSource(c.env, user, item.path);
      if (!src.ok) continue;
      const path = src.relPath;
      // 001 pathRootCheck: 根目录禁止删除
      if (rootDisabledActions(src.source, path, "pathDelete")) {
        return emit(false, "explorer.pathNotSupport");
      }
      // 001 auth: 删除需 remove 权限
      const delAuth = await requireSourceAuth(c.env, user, src.source, AUTH_REMOVE, undefined, undefined, src.relPath);
      if (!delAuth.ok) return emit(false, delAuth.error);

      // 回收站内删除 / 硬删 / 外链存储: 直接删除
      const io = externalIoOf(src.source);
      if (io || !toRecycle || path.startsWith(`/${RECYCLE_FOLDER}/`)) {
        const key = keyFromBase(src.source.baseKey, path);
        if (io) {
          // 外链存储: 删除占位对象 + 目录下全部对象
          if (path.endsWith("/")) await io.deleteDir(key.endsWith("/") ? key : key + "/");
          else await io.delete(key);
        } else if (path.endsWith("/")) {
          await deleteDirectory(c.env.FILES, key.endsWith("/") ? key : key + "/");
        } else {
          await c.env.FILES.delete(key);
        }
        await addAuditLog(c.env.DB, "delete", user.id, path, null, null, null);
        invalidateSpaceUsageByBase(src.source.baseKey);
        continue;
      }

      // 进回收站: 移动 + 记录映射
      const mv = await moveToRecycle(c, user, src.source, path, item.path);
      if (!mv.ok) return emit(false, mv.error);
      await addAuditLog(c.env.DB, "recycle", user.id, path, null, null, null);
      invalidateSpaceUsageByBase(src.source.baseKey);
    }
    return emit(true, "ok");
  } catch (err: any) {
    return emit(false, err.message);
  }
});

// recycleDelete - permanently delete from recycle bin (params: dataArr of original paths; all=1: clear all)
explorerApi.all("/index/recycleDelete", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const emit = async (code: boolean, data: unknown) => {
    if (typeof params.longTaskID === "string" && params.longTaskID) {
      await taskResultSet(c.env.DB, params.longTaskID, JSON.stringify({ code, data }));
    }
    return c.json({ code, data });
  };

  const list = await readRecycleList(c.env.DB, user.id);
  const listNew: RecycleMap = { ...list };
  const isAll = params.all === "1" || params.all === 1 || params.all === "true";
  let items = parseDataArr(params.dataArr);
  if (items.length === 0 && !isAll) return emit(false, "参数错误");
  if (isAll) items = Object.keys(list).map((k) => ({ path: k }));

  try {
    for (const item of items) {
      // 匹配: 传入回收站路径或原路径
      const matchKey = findRecycleEntry(list, item.path);
      if (!matchKey) continue;
      const recycleVPath = matchKey;
      const src = await resolveFileSource(c.env, user, recycleVPath);
      if (!src.ok) continue;
      const key = keyFromBase(src.source.baseKey, src.relPath);
      if (src.relPath.endsWith("/")) {
        await deleteDirectory(c.env.FILES, key.endsWith("/") ? key : key + "/");
      } else {
        await c.env.FILES.delete(key);
      }
      delete listNew[recycleVPath];
      invalidateSpaceUsageByBase(src.source.baseKey);
    }
    await writeRecycleList(c.env.DB, user.id, listNew);
    return emit(true, "ok");
  } catch (err: any) {
    return emit(false, err.message);
  }
});

// recycleRestore - restore from recycle bin (params: dataArr of original paths; all=1: restore all)
explorerApi.all("/index/recycleRestore", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const emit = async (code: boolean, data: unknown) => {
    if (typeof params.longTaskID === "string" && params.longTaskID) {
      await taskResultSet(c.env.DB, params.longTaskID, JSON.stringify({ code, data }));
    }
    return c.json({ code, data });
  };

  const list = await readRecycleList(c.env.DB, user.id);
  const listNew: RecycleMap = { ...list };
  const isAll = params.all === "1" || params.all === 1 || params.all === "true";
  let items = parseDataArr(params.dataArr);
  if (items.length === 0 && !isAll) return emit(false, "参数错误");
  if (isAll) items = Object.keys(list).map((k) => ({ path: k }));

  try {
    for (const item of items) {
      const matchKey = findRecycleEntry(list, item.path);
      if (!matchKey) continue;
      const recycleVPath = matchKey;
      const originalVPath = list[recycleVPath];
      const rsrc = await resolveFileSource(c.env, user, recycleVPath);
      const osrc = await resolveFileSource(c.env, user, originalVPath);
      if (!rsrc.ok || !osrc.ok) continue;
      // 001 auth: 还原目标需 upload 权限
      const tarAuth = await requireSourceAuth(c.env, user, osrc.source, AUTH_EDIT, undefined, undefined, osrc.relPath);
      if (!tarAuth.ok) return emit(false, tarAuth.error);
      // 原位置已存在同名时自动重命名
      const moved = await movePathSafe(c.env.FILES, rsrc.source.baseKey, rsrc.relPath, osrc.source.baseKey, relDirOf(osrc.relPath));
      if (!moved) continue;
      delete listNew[recycleVPath];
      invalidateSpaceUsageByBase(rsrc.source.baseKey);
      invalidateSpaceUsageByBase(osrc.source.baseKey);
    }
    await writeRecycleList(c.env.DB, user.id, listNew);
    return emit(true, "ok");
  } catch (err: any) {
    return emit(false, err.message);
  }
});

/** 在回收站映射中查找条目: 传入路径匹配回收站路径或原路径, 返回回收站路径。 */
function findRecycleEntry(list: RecycleMap, path: string): string | null {
  const p = (path || "").replace(/\/+$/, "");
  for (const [rv, ov] of Object.entries(list)) {
    if (rv.replace(/\/+$/, "") === p || ov.replace(/\/+$/, "") === p) return rv;
  }
  return null;
}

/** 相对路径的父目录 (保留尾斜杠)。 */
function relDirOf(relPath: string): string {
  const rest = (relPath || "").replace(/\/+$/, "");
  const idx = rest.lastIndexOf("/");
  return idx >= 0 ? rest.slice(0, idx + 1) : "/";
}

/** 移动并处理目标重名 (避免覆盖); 返回实际落盘目标名或 null。 */
async function movePathSafe(bucket: R2Bucket, srcBaseKey: string, srcPath: string, destBaseKey: string, destDir: string, targetName?: string): Promise<string | null> {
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

// ============ copy / cut / paste ============

async function copyObject(bucket: R2Bucket, srcKey: string, destKey: string): Promise<boolean> {
  const obj = await bucket.get(srcKey);
  if (!obj) return false;
  await bucket.put(destKey, obj.body, { httpMetadata: obj.httpMetadata, customMetadata: obj.customMetadata });
  return true;
}

async function copyPath(bucket: R2Bucket, srcBaseKey: string, srcPath: string, destBaseKey: string, destDir: string): Promise<boolean> {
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

async function movePath(bucket: R2Bucket, srcBaseKey: string, srcPath: string, destBaseKey: string, destDir: string): Promise<boolean> {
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

// pathCopy - store copy clipboard server-side
explorerApi.all("/index/pathCopy", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const items = parseDataArr(params.dataArr);
  const paths = items.map((it) => it.path);
  await setUserOption(c.env.DB, user.id, "pathCopy", JSON.stringify(paths), "clipboard");
  await setUserOption(c.env.DB, user.id, "pathCopyType", "copy", "clipboard");
  return c.json({ code: true, data: "ok" });
});

// pathCute - store cut clipboard server-side
explorerApi.all("/index/pathCute", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const items = parseDataArr(params.dataArr);
  const paths = items.map((it) => it.path);
  await setUserOption(c.env.DB, user.id, "pathCopy", JSON.stringify(paths), "clipboard");
  await setUserOption(c.env.DB, user.id, "pathCopyType", "cut", "clipboard");
  return c.json({ code: true, data: "ok" });
});

// clipboard - query clipboard state (frontend uses POST)
explorerApi.all("/index/clipboard", async (c) => {
  const user = c.get("currentUser");
  const raw = await getUserOption(c.env.DB, user.id, "pathCopy", "clipboard");
  const type = await getUserOption(c.env.DB, user.id, "pathCopyType", "clipboard");
  const paths = raw ? JSON.parse(raw) : [];
  return c.json({ code: true, data: { type, dataArr: paths } });
});

// pathPast - paste from clipboard
explorerApi.all("/index/pathPast", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const emit = async (code: boolean, data: unknown, info?: string) => {
    if (typeof params.longTaskID === "string" && params.longTaskID) {
      await taskResultSet(c.env.DB, params.longTaskID, JSON.stringify({ code, data, ...(info ? { info } : {}) }));
    }
    return c.json({ code, data, ...(info ? { info } : {}) });
  };
  const targetSrc = await resolveFileSource(c.env, user, typeof params.path === "string" ? params.path : "/");
  if (!targetSrc.ok) return emit(false, targetSrc.error);
  const target = normDirPath(targetSrc.relPath);
  // 001 auth: 粘贴目标需 upload 权限
  const targetAuth = await requireSourceAuth(c.env, user, targetSrc.source, AUTH_EDIT, undefined, undefined, targetSrc.relPath);
  if (!targetAuth.ok) return emit(false, targetAuth.error);
  const raw = await getUserOption(c.env.DB, user.id, "pathCopy", "clipboard");
  const type = await getUserOption(c.env.DB, user.id, "pathCopyType", "clipboard");
  const paths: string[] = raw ? JSON.parse(raw) : [];
  for (const p of paths) {
    const src = await resolveFileSource(c.env, user, p);
    if (!src.ok) continue;
    if (rootDisabledActions(src.source, src.relPath, type === "cut" ? "pathCute" : "pathCopy")) {
      return emit(false, "explorer.pathNotSupport");
    }
    const srcAuth = await requireSourceAuth(c.env, user, src.source, type === "cut" ? AUTH_REMOVE : AUTH_DOWNLOAD, undefined, undefined, src.relPath);
    if (!srcAuth.ok) return emit(false, srcAuth.error);
    if (type === "cut") await moveRelCross(c, src.source, src.relPath, targetSrc.source, target);
    else await copyRelCross(c, src.source, src.relPath, targetSrc.source, target);
    invalidateSpaceUsageByBase(src.source.baseKey);
    invalidateSpaceUsageByBase(targetSrc.source.baseKey);
  }
  return emit(true, "ok", target);
});

// pathCopyTo - copy directly to a target folder
explorerApi.all("/index/pathCopyTo", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const emit = async (code: boolean, data: unknown, info?: string) => {
    if (typeof params.longTaskID === "string" && params.longTaskID) {
      await taskResultSet(c.env.DB, params.longTaskID, JSON.stringify({ code, data, ...(info ? { info } : {}) }));
    }
    return c.json({ code, data, ...(info ? { info } : {}) });
  };
  const items = parseDataArr(params.dataArr);
  // filter/limit::checkShareCopy - 分享转存文件个数限制
  {
    const storeMax = parseInt((await getSetting(c.env.DB, "storeFileNumberMax")) ?? "0", 10);
    if (storeMax) {
      for (const it of items) {
        if (typeof it.path !== "string" || !it.path.startsWith("{shareItemLink:")) continue;
        const info = await shareLinkPathInfo(c, it.path);
        if ("error" in info) return emit(false, info.error);
        if (info.type === "folder" && info.fileNum > storeMax) {
          return emit(false, t("explorer.filter.shareCopyLimit") + storeMax);
        }
      }
    }
  }
  const targetSrc = await resolveFileSource(c.env, user, typeof params.path === "string" ? params.path : "/");
  if (!targetSrc.ok) return emit(false, targetSrc.error);
  const target = normDirPath(targetSrc.relPath);
  // 001 auth: 复制到目标需目标空间 upload 权限
  const targetAuth = await requireSourceAuth(c.env, user, targetSrc.source, AUTH_EDIT, undefined, undefined, targetSrc.relPath);
  if (!targetAuth.ok) return emit(false, targetAuth.error);
  for (const it of items) {
    const src = await resolveFileSource(c.env, user, it.path);
    if (!src.ok) continue;
    if (rootDisabledActions(src.source, src.relPath, "pathCopyTo")) {
      return emit(false, "explorer.pathNotSupport");
    }
    // 001 auth: 复制来源需 download 权限
    const srcAuth = await requireSourceAuth(c.env, user, src.source, AUTH_DOWNLOAD, undefined, undefined, src.relPath);
    if (!srcAuth.ok) return emit(false, srcAuth.error);
    await copyRelCross(c, src.source, src.relPath, targetSrc.source, target);
    invalidateSpaceUsageByBase(src.source.baseKey);
    invalidateSpaceUsageByBase(targetSrc.source.baseKey);
  }
  return emit(true, "ok", target);
});

// pathCuteTo - move directly to a target folder
explorerApi.all("/index/pathCuteTo", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const emit = async (code: boolean, data: unknown, info?: string) => {
    if (typeof params.longTaskID === "string" && params.longTaskID) {
      await taskResultSet(c.env.DB, params.longTaskID, JSON.stringify({ code, data, ...(info ? { info } : {}) }));
    }
    return c.json({ code, data, ...(info ? { info } : {}) });
  };
  const items = parseDataArr(params.dataArr);
  const targetSrc = await resolveFileSource(c.env, user, typeof params.path === "string" ? params.path : "/");
  if (!targetSrc.ok) return emit(false, targetSrc.error);
  const target = normDirPath(targetSrc.relPath);
  // 001 auth: 移动目标需目标空间 upload 权限
  const targetAuth = await requireSourceAuth(c.env, user, targetSrc.source, AUTH_EDIT, undefined, undefined, targetSrc.relPath);
  if (!targetAuth.ok) return emit(false, targetAuth.error);
  for (const it of items) {
    const src = await resolveFileSource(c.env, user, it.path);
    if (!src.ok) continue;
    if (rootDisabledActions(src.source, src.relPath, "pathCuteTo")) {
      return emit(false, "explorer.pathNotSupport");
    }
    // 001 auth: 移动来源需 remove 权限
    const srcAuth = await requireSourceAuth(c.env, user, src.source, AUTH_REMOVE, undefined, undefined, src.relPath);
    if (!srcAuth.ok) return emit(false, srcAuth.error);
    await moveRelCross(c, src.source, src.relPath, targetSrc.source, target);
    invalidateSpaceUsageByBase(src.source.baseKey);
    invalidateSpaceUsageByBase(targetSrc.source.baseKey);
  }
  return emit(true, "ok", target);
});

// ============ file output / download ============

function fileStreamResponse(c: AppContext, obj: any, name: string, disposition: "inline" | "attachment", noStore = false) {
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
  overrides?: { path?: string; name?: string }
) {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = overrides?.path ?? (typeof params.path === "string" ? params.path : "");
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
  const fileName = overrides?.name || ((typeof params.name === "string" && params.name) ? params.name : path.split("/").filter(Boolean).pop() || "file");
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

explorerApi.all("/index/fileDownload", (c) => fileOutHandler(c, "attachment"));
explorerApi.all("/index/fileOut", (c) => fileOutHandler(c, "inline"));
explorerApi.all("/index/fileOutBy", (c) => fileOutHandler(c, "inline"));

// ============ index setAuth (文档单独权限, 001 explorerIndex::setAuth) ============

explorerApi.all("/index/setAuth", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = String(params.path || "");
  const action = String(params.action || "");
  if (!path) return c.json({ code: false, data: "参数错误" });

  const src = await resolveFileSource(c.env, user, path);
  if (!src.ok) return c.json({ code: false, data: src.error });
  if (src.source.type !== "group") return c.json({ code: false, data: "仅部门文档支持设置权限" });
  // 需部门管理员权限 (001 auth.actionPathCheck root)
  const rootAuth = await requireSourceAuth(c.env, user, src.source, AUTH_ROOT, undefined, undefined, src.relPath);
  if (!rootAuth.ok) return c.json({ code: false, data: rootAuth.error });

  const sourceID = fileSourceID(path);
  const db = c.env.DB;

  if (action === "getData") {
    const list = await db.prepare("SELECT * FROM source_auth WHERE sourceID = ? ORDER BY id").bind(String(sourceID)).all<any>();
    return c.json({ code: true, data: list.results.map((r: any) => ({ id: r.id, targetType: r.targetType, targetID: r.targetID, authID: r.authID, authDefine: r.authDefine })) });
  }

  if (action === "clearChildren") {
    await db.prepare("DELETE FROM source_auth WHERE sourceID = ?").bind(String(sourceID)).run();
    return c.json({ code: true, data: t("explorer.success") });
  }

  // 默认: setAuth 设置权限
  let auth: any[] = [];
  if (typeof params.auth === "string" && params.auth) {
    try { const p = JSON.parse(params.auth); if (Array.isArray(p)) auth = p; } catch { /* ignore */ }
  }
  const now = Math.floor(Date.now() / 1000);
  await db.prepare("DELETE FROM source_auth WHERE sourceID = ?").bind(String(sourceID)).run();
  for (const item of auth) {
    if (!item || item.targetID === undefined || item.targetType === undefined) continue;
    await db.prepare("INSERT INTO source_auth (sourceID, targetType, targetID, authID, authDefine, createTime, modifyTime) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(String(sourceID), Number(item.targetType), Number(item.targetID), Number(item.authID || 0), Number(item.authDefine || 0), now, now).run();
  }
  return c.json({ code: true, data: t("explorer.success") });
});

explorerApi.all("/index/fileSave", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = typeof params.path === "string" ? params.path : "";
  if (!path) return c.json({ code: false, data: "参数错误" });

  let content = typeof params.content === "string" ? params.content : "";
  if (params.base64 === "1") {
    content = decodeBase64(content);
  }
  const src = await resolveFileSource(c.env, user, path);
  if (!src.ok) return c.json({ code: false, data: src.error });
  if (rootDisabledActions(src.source, src.relPath, "fileSave")) {
    return c.json({ code: false, data: "explorer.pathNotSupport" });
  }
  // 001 auth: 保存文件需 edit 权限 (含文档单独权限覆盖)
  const saveAuth = await requireSourceAuth(c.env, user, src.source, AUTH_EDIT, "common.noPermission", fileSourceID(path), src.relPath);
  if (!saveAuth.ok) return c.json({ code: false, data: saveAuth.error });
  // 001: 保存前将旧内容写入历史版本
  await saveFileHistory(c, src.source, src.relPath, path, user.id);
  const okWrite = await writeObject(c, src.source, src.relPath, content, "text/plain; charset=utf-8");
  if (!okWrite) return c.json({ code: false, data: "保存失败" });
  await addAuditLog(c.env.DB, "fileSave", user.id, path, null, null, null);
  invalidateSpaceUsageByBase(src.source.baseKey);
  return c.json({ code: true, data: "ok" });
});

// ============ fileView ============

/** 001 fileView/index: 按扩展名匹配已启用预览插件, 读取用户默认打开方式(kodAppDefault),
 *  返回匹配插件列表与默认插件预览链接。
 *  001 为 302 跳转; worker 以 JSON 返回(003 SPA 消费), 无匹配/文件不存在返回 data:null。 */
async function fileViewHandler(c: AppContext): Promise<Response> {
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

explorerApi.all("/fileView/index", fileViewHandler);

// ============ autoPathParse ============

/** 规范化虚拟路径: 去反斜杠/重复斜杠/`.`段, 保留 {source:..}/{io:N}/{search} 前缀。 */
function normalizeVirtualPath(raw: string): string {
  const prefixMatch = (raw || "").match(/^(\{source:(home|\d+)\}|\{io:\d+\}|\{search\}[^/]*)(.*)$/);
  const prefix = prefixMatch ? prefixMatch[1] : "";
  let rest = prefixMatch ? prefixMatch[3] : raw || "";
  const segs = rest.replace(/\\/g, "/").split("/").filter((s) => s && s !== ".");
  rest = segs.join("/");
  const cleaned = rest ? "/" + rest.replace(/\/+/g, "/") : "/";
  return prefix ? prefix + cleaned : "/" + cleaned.replace(/^\/+/, "");
}

/** 001 autoPathParse/parsePath: 解析并校验 {source:..}/{io:N} 前缀存在性。
 *  worker 无 Source 表(路径即最终形态), 仅校验 source/io 前缀; 不存在的 source 返回错误,
 *  allowNotMatch 时截断到已存在前缀。 */
async function resolveParsePath(c: AppContext, raw: string, allowNotMatch: boolean): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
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

explorerApi.all("/autoPathParse/parsePath", async (c) => {
  const params = await reqParams(c);
  const allowNotMatch = String(params.allowNotMatch ?? "") === "1";
  const result = await resolveParsePath(c, String(params.path ?? ""), allowNotMatch);
  if (!result.ok) return c.json({ code: false, data: result.error });
  return c.json({ code: true, data: result.path });
});

explorerApi.all("/autoPathParse/parseKey", async (c) => {
  const params = await reqParams(c);
  const key = String(params.key ?? "");
  const allowNotMatch = String(params.allowNotMatch ?? "") === "1";
  if (!key || params[key] == null) return c.json({ code: true, data: null });
  const result = await resolveParsePath(c, String(params[key]), allowNotMatch);
  if (!result.ok) return c.json({ code: false, data: result.error });
  return c.json({ code: true, data: result.path });
});

explorerApi.all("/autoPathParse/parseArr", async (c) => {
  const params = await reqParams(c);
  const key = String(params.key ?? "");
  const allowNotMatch = String(params.allowNotMatch ?? "") === "1";
  if (!key || params[key] == null) return c.json({ code: true, data: [] });
  let arr: any[] = [];
  try {
    arr = JSON.parse(String(params[key]));
  } catch {
    return c.json({ code: true, data: params[key] });
  }
  if (!Array.isArray(arr)) return c.json({ code: true, data: params[key] });
  const out: any[] = [];
  for (const item of arr) {
    if (item && typeof item === "object" && typeof item.path === "string") {
      const result = await resolveParsePath(c, item.path, allowNotMatch);
      out.push({ ...item, path: result.ok ? result.path : item.path });
    } else {
      out.push(item);
    }
  }
  return c.json({ code: true, data: out });
});

explorerApi.all("/autoPathParse/parseAuto", (c) => {
  return c.json({ code: true, data: "ok" });
});

// ============ api (通用文件预览 token) ============

/** 001 explorer/api checkAccessToken: 用 fileView 插件 apiKey 校验 token。
 *  token = sha256截断32位(path + timeTo + apiKey); timeTo 为过期时间戳(可选)。 */
async function checkFileViewToken(c: AppContext, params: Record<string, any>): Promise<{ ok: true } | { ok: false; error: string }> {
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

explorerApi.all("/api/view", async (c) => {
  const params = await reqParams(c);
  if (!params.path) return c.json({ code: false, data: "explorer.share.errorParam" });
  const check = await checkFileViewToken(c, params);
  if (!check.ok) return c.json({ code: false, data: check.error });
  return c.json({ code: true, data: "ok" });
});

explorerApi.all("/api/checkAccessToken", async (c) => {
  const params = await reqParams(c);
  const check = await checkFileViewToken(c, params);
  if (!check.ok) return c.json({ code: false, data: check.error });
  return c.json({ code: true, data: "ok" });
});

// legacy download / fileProxy / image routes (kept for compatibility)
explorerApi.all("/download", (c) => fileOutHandler(c, "attachment"));
explorerApi.all("/fileProxy", (c) => fileOutHandler(c, "inline"));
explorerApi.all("/image", (c) => fileOutHandler(c, "inline"));

// ============ explorer/shareOut (站间联合分享, 匿名) ============
// 挂载于独立 /shareOut 前缀(见 api.ts), 规避 /explorer 下 authRequired 前缀传播

export { explorerApi };
