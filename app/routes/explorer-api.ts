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
import { addAuditLog, getFavorites, addFavorite, removeFavoriteByName, renameFavorite, favMoveTop, favMoveBottom, favResetSort, getUserOption, setUserOption, deleteUserOption, getUserTags, addTag, editTag, removeTag, tagMoveTop, tagMoveBottom, tagResetSort, getTagSources, tagAddSources, tagRemoveSources, getSetting, getLightApps, addLightApp, updateLightApp, removeLightApp, getDefaultIoSource, getIoSourceById, getIoSourceList, getPluginMeta, setVerifyCode, getVerifyCode, deleteVerifyCode, getSourceMeta, setSourceMeta, setSourceMetaBulk } from "../lib/db";
import type { LightAppItem } from "../lib/db";
import { getGroupTag, sourceTagMap, getTags, isGroupAdmin } from "../lib/group-tag";
import { ioClientOf } from "../lib/io";
import type { IoClient } from "../lib/io";
import { readZipCentralDirectory } from "../lib/zip-central";
import type { ZipCentralRangeResult } from "../lib/zip-central";
import { BUILTIN_LIGHT_APPS } from "../lib/light-apps-data";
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
import { parseShareItemPath, listUserShareVirtual, listShareItemDir, listShareToMeVirtual, shareItemFileOut, shareLinkPathInfo } from "./share-api";
import { checkAllowPassword, folderPasswordNeed, folderPasswordChildNeed, parentVirtualDir } from "../lib/folder-password";
import { t } from "../lib/i18n";
import { nowSec, toUnix } from "../lib/time";
import { safeZipEntryName, zipDecodeFileName, parseZipInnerPath } from "../lib/zip-path";
import { decodeBytesToUtf8, encodeUtf8ToBytes } from "../lib/charset";
import { buildS3Config, s3PresignPut, s3CreateMultipart, s3ListParts, s3SignedHeaders, s3ObjectUrl } from "../lib/s3";

export { nowSec, toUnix };

type Vars = { currentUser: import("../lib/auth").AuthUser };
const explorerApi = new Hono<{ Bindings: Env; Variables: Vars }>();

/**
 * 001 explorer/auth.class.php::autoCheck → Action('user.authRole')->canCheckRole($action):
 * 角色权限点拦截。未登记在 AUTH_ROLE_ACTION 的动作不拦; 管理员直接放行。
 */
explorerApi.use("*", async (c, next) => {
  const user = c.get("currentUser");
  if (!user) return next();
  const segs = new URL(c.req.url).pathname.split("/").filter(Boolean);
  const act = segs[segs.length - 1] || "";
  const st = segs[segs.length - 2] || "";
  if (!act || !st) return next();
  const allowed = await roleAllowsAction(c.env.DB, user, `explorer.${st}`, act);
  if (!allowed) return c.json({ code: false, data: t("explorer.noPermissionAction") });
  return next();
});

// All explorer routes require auth
explorerApi.use("*", authRequired);
// ============ helpers ============

type AppContext = any;

/** 001 explorer/share::link - 生成加密外链 (mcrypt path -> /share/file?hash=)。 */
async function fileHashLink(c: AppContext, path: string, downFilename = ""): Promise<string> {
  const pass = (await getSetting(c.env.DB, "systemPassword", true)) || "";
  const hash = mcryptEncode(path, pass);
  const name = path.split("/").filter(Boolean).pop() || "";
  const addParam = downFilename
    ? "&downFilename=" + encodeURIComponent(downFilename)
    : "&name=/" + encodeURIComponent(name);
  return getAppHost(c) + "index.php?explorer/share/file&hash=" + encodeURIComponent(hash) + addParam;
}

/** Merge query + form-encoded body + json body into a single params object. */
async function reqParams(c: AppContext): Promise<Record<string, any>> {
  const result: Record<string, any> = {};
  for (const [k, v] of Object.entries(c.req.query())) result[k] = v;

  const method = c.req.method;
  if (method === "POST" || method === "PUT" || method === "PATCH") {
    const ct = c.req.header("content-type") || "";
    if (ct.includes("application/json")) {
      const j = await c.req.json().catch(() => ({}));
      if (j && typeof j === "object") Object.assign(result, j);
    } else {
      const body = await c.req.parseBody().catch(() => ({}));
      for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
        if (typeof v === "string") result[k] = v;
      }
    }
  }
  return result;
}

/** Decode a base64 string into a UTF-8 string (Worker-safe, no Buffer). */
function decodeBase64(s: string): string {
  const binary = atob(s);
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/** Normalize a virtual/real path to a trailing-slash directory path. */
function normDirPath(p: string): string {
  return toRealPath(p);
}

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
function uploadPathAllowReplace(p: string): string {
  const notAllow = ["\\", ":", "*", "?", '"', "<", ">", "|", "\r", "\n"];
  let out = "";
  for (const ch of p) out += notAllow.includes(ch) ? "_" : ch;
  return out;
}

/** {io:N} 外部存储挂载: 返回统一 io 客户端; 非外部存储(本地/R2/未知驱动) 返回 null */
function externalIoOf(source: SourceRef): IoClient | null {
  return ioClientOf(source);
}

/** 把 ReadableStream 收集为 Uint8Array。 */
async function streamToBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const ch of chunks) {
    out.set(ch, off);
    off += ch.byteLength;
  }
  return out;
}

/** 从 R2 或外部存储(io)读取对象完整字节; 不存在返回 null。 */
async function readObjectBytes(c: AppContext, src: SourceRef, relPath: string): Promise<Uint8Array | null> {
  const key = keyFromBase(src.baseKey, relPath);
  const io = ioClientOf(src);
  if (io) {
    const g = await io.get(key).catch(() => null);
    if (!g) return null;
    return streamToBytes(g.body);
  }
  const o = await c.env.FILES.get(key).catch(() => null);
  if (!o) return null;
  return new Uint8Array(await o.arrayBuffer());
}

/** Range 读取对象部分字节 (R2 或 io), 区间为 [start, endInclusive]; 失败 bytes 为 null。 */
async function readObjectRangeWithTotal(c: AppContext, src: SourceRef, relPath: string, start: number, endInclusive: number, knownTotal?: number | null): Promise<ZipCentralRangeResult> {
  const key = keyFromBase(src.baseKey, relPath);
  const io = ioClientOf(src);
  if (io) {
    const g = await io.get(key, { range: [start, endInclusive] }).catch(() => null);
    if (!g) return { bytes: null, totalSize: null };
    return { bytes: await streamToBytes(g.body), totalSize: g.totalSize ?? null };
  }
  // 调用方已 head 过时直接复用 total, 避免同一 key 再打一次 R2 HEAD (视频拖动每次都触发)
  let total = knownTotal ?? null;
  if (total === null) {
    const o = await c.env.FILES.head(key).catch(() => null);
    if (!o) return { bytes: null, totalSize: null };
    total = o.size;
  }
  const r = await c.env.FILES.get(key, { range: { offset: start, length: endInclusive - start + 1 } }).catch(() => null);
  if (!r) return { bytes: null, totalSize: null };
  return { bytes: new Uint8Array(await r.arrayBuffer()), totalSize: total };
}

/** 写入对象到 R2 或外部存储(io)。 */
async function writeObject(c: AppContext, src: SourceRef, relPath: string, body: string | ArrayBuffer | Uint8Array, contentType?: string): Promise<boolean> {
  const key = keyFromBase(src.baseKey, relPath);
  const io = ioClientOf(src);
  if (io) {
    const r = await io.put(key, body, contentType).catch(() => ({ ok: false } as { ok: boolean }));
    return !!r.ok;
  }
  await c.env.FILES.put(key, body, contentType ? { httpMetadata: { contentType } } : undefined);
  return true;
}

/** head 对象 (R2 或 io), 返回 size/contentType/lastModified; 不存在返回 null。 */
async function headObject(c: AppContext, src: SourceRef, relPath: string): Promise<{ size: number; contentType: string; lastModified: string | null } | null> {
  const key = keyFromBase(src.baseKey, relPath);
  const io = ioClientOf(src);
  if (io) return io.head(key);
  const o = await c.env.FILES.head(key).catch(() => null);
  if (!o) return null;
  return { size: o.size, contentType: o.httpMetadata?.contentType || "", lastModified: o.uploaded ? o.uploaded.toISOString() : null };
}

/** 计算目标目录内不冲突名 (R2 或 io), name, name_1, name_2, ... */
async function uniqueNameInDirSrc(c: AppContext, src: SourceRef, destDir: string, name: string): Promise<string> {
  const isFolder = name.endsWith("/");
  const clean = isFolder ? name.slice(0, -1) : name;
  let candidate = clean;
  let i = 1;
  for (;;) {
    const exists = await headObject(c, src, destDir + candidate + (isFolder ? "/" : ""));
    if (!exists) return candidate + (isFolder ? "/" : "");
    candidate = isFolder ? `${clean}_${i}` : renameWithExt(clean, i);
    i++;
  }
}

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
function toR2LikeObject(key: string, size: number, contentType?: string): R2Object {
  return {
    key,
    size,
    uploaded: new Date(),
    httpMetadata: { contentType: contentType || "" } as R2HTTPMetadata,
    customMetadata: {} as Record<string, string>,
    version: "",
    checksums: {} as R2Checksums,
    httpEtag: "",
    etag: "",
    storageClass: "STANDARD" as const,
    writeHttpMetadata(_headers: Headers) {},
  } as unknown as R2Object;
}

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

function kodFileType(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() || "";
  const doc = "txt,md,pdf,ofd,doc,docx,xls,xlsx,ppt,pptx,xps,pps,ppsx,ods,odt,odp,docm,dot,dotm,xlsb,xlsm,mht,djvu,wps,dpt,csv,et,ett,pages,numbers,key,dotx,vsd,vsdx,mpp".split(",");
  const image = "jpg,jpeg,png,gif,bmp,ico,svg,webp,tif,tiff,cdr,svgz,xbm,eps,pjepg,heic,raw,psd,ai".split(",");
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
const fileSourceID = pathSourceID;

/**
 * 将 sourceID（path 的 FNV-1a hash，前端 filesAddToTag/filesRemoveFromTag 传的是 sourceID）
 * 反查为用户空间内的真实虚拟路径。仅用于普通数字 sourceID；非数字视为 path 原样返回。
 */
async function mapSourceIDToPaths(env: Env, user: Vars["currentUser"], ids: number[]): Promise<Map<number, string>> {
  const map = new Map<number, string>();
  if (ids.length === 0) return map;
  const wanted = new Set(ids);
  const all = await listAllFiles(env.FILES, userSource(user).baseKey).catch(() => [] as R2Object[]);
  for (const o of all) {
    const rel = o.key.slice(o.key.indexOf("/") + 1);
    const path = "{source:home}/" + rel;
    const h = fileSourceID(path);
    if (wanted.has(h)) map.set(h, path.replace(/\/+$/, ""));
  }
  return map;
}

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

/** Parse `dataArr` param (JSON string or array) into {path,name,type}[] */
function parseDataArr(dataArr: any): { path: string; name?: string; type?: string }[] {
  let arr = dataArr;
  if (typeof arr === "string") {
    try {
      arr = JSON.parse(arr);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(arr)) return [];
  const out: { path: string; name?: string; type?: string }[] = [];
  for (const it of arr) {
    if (typeof it === "string" && it) out.push({ path: it });
    else if (it && typeof it.path === "string" && it.path) out.push({ path: it.path, name: it.name, type: it.type });
  }
  return out;
}

function rootName(user: Vars["currentUser"]): string {
  return "个人空间";
}

/** 将虚拟路径中的 {source:home} 前缀替换为根目录显示名，用于面包屑 pathDisplay。 */
function displayPath(virtualPath: string): string {
  if (virtualPath.startsWith("{source:home}")) {
    return virtualPath.replace("{source:home}", "个人空间");
  }
  return virtualPath;
}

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

// ============ 部门空间权限检测 (对齐 001 SourceAuth / auth.class.php autoCheck) ============

/** 权限位计算已抽到 lib/source-auth (share-api 也需要同一套语义) */
const sourceAuthValue = sourceAuthValueOf;

/** 检测操作是否被授权; 否则返回 {ok:false,error}, 可附带 msg 覆盖默认错误提示。 */
async function requireSourceAuth(
  env: Env,
  user: Vars["currentUser"],
  source: SourceRef,
  bit: number,
  error = "common.noPermission",
  sourceID?: number,
  relPath?: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const authValue = await sourceAuthValue(env, user, source, sourceID, relPath);
  if (!hasAuth(authValue, bit)) return { ok: false, error };
  return { ok: true };
}

/** 001 pathRootCheck: 部门根/用户个人空间根禁止 重命名/删除/复制/剪切/下载/分享/压缩下载。 */
function isSourceRootPath(source: SourceRef, relPath: string): boolean {
  return relPath === "/";
}

/** 禁止作用于 source 根目录的操作 (对齐 001 pathRootCheck disable 列表)。 */
function rootDisabledActions(source: SourceRef, relPath: string, action: string): boolean {
  if (!isSourceRootPath(source, relPath)) return false;
  const disabled = new Set([
    "pathRename", "pathDelete", "pathCopy", "pathCute", "pathCopyTo", "pathCuteTo",
    "fileDownload", "fileOut", "zipDownload", "pathInfo", "shareAdd", "userShare",
  ]);
  return disabled.has(action);
}

/** 空间用量统计缓存: 避免每次上传/打开部门根目录都全量扫描 R2 (高频时易触发 Worker 超时)。 */
const sizeCache = new Map<string, { size: number; ts: number }>();
const SIZE_CACHE_TTL_MS = 10_000;

/** 计算 source 空间已用大小 (R2 前缀扫描, 带短期缓存)。 */
async function sourceUsedSize(env: Env, source: SourceRef): Promise<number> {
  // 部门空间绑定外部存储: 用量统计走 io 客户端
  if (source.ioMounted) {
    return ioSpaceUsed(ioClientOf(source), source.baseKey);
  }
  const key = source.baseKey;
  const hit = sizeCache.get(key);
  if (hit && Date.now() - hit.ts < SIZE_CACHE_TTL_MS) return hit.size;

  const prefix = keyFromBase(source.baseKey, "/");
  let size = 0;
  let cursor: string | undefined;
  let scanned = 0;
  try {
    do {
      const listed = await env.FILES.list({ prefix, cursor, limit: 1000 });
      for (const o of listed.objects) {
        const name = o.key.split("/").pop() || "";
        if (!name || name.startsWith(".")) continue;
        // 排除分片上传临时对象 (/.upload_tmp/), 避免在途/残留分片计入已用空间
        if (o.key.includes("/.upload_tmp/")) continue;
        size += o.size;
        scanned++;
        // 扫描上限兜底: 超大量对象时停止近似统计, 防止单请求耗时过长
        if (scanned >= 50_000) break;
      }
      if (scanned >= 50_000) break;
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
  } catch { /* R2 不可用时按 0 处理 */ }

  sizeCache.set(key, { size, ts: Date.now() });
  return size;
}

/**
 * 单个挂载存储 (io_source) 的已用空间。
 * 001 listDriver::rootList 通过 STORE_WITH_SIZEUSE 为每个存储附带 size=sizeUse,
 * 前端 applyDriverSpace/bindEventSpace 依赖该字段绘制容量进度条。
 * 系统 R2 存储走前缀扫描, 外部驱动走 list-all, 均带 TTL 缓存。
 */
async function ioSourceUsedSize(env: Env, s: Record<string, any>): Promise<number> {
  let config: Record<string, unknown> = {};
  try { config = JSON.parse(String(s.config || "{}")); } catch { config = {}; }
  const base = String((config as any).basePath || "").replace(/^\/+|\/+$/g, "");
  const baseKey = base ? base + "/" : "";
  const system = parseInt(String(s.system ?? "0"), 10) === 1;
  const source: SourceRef = {
    sourceId: String(s.id),
    type: "io",
    baseKey,
    targetID: Number(s.id),
    displayName: String(s.name ?? ""),
    driver: String(s.driver ?? ""),
    ioConfig: config,
    system: system ? 1 : 0,
  };
  return system ? sourceUsedSize(env, source) : ioSpaceUsed(ioClientOf(source), baseKey);
}

const s3SizeCache = new Map<string, { size: number; ts: number }>();

/** 失效某存储根的空间用量缓存 (R2 sizeCache + S3 s3SizeCache) */
export function invalidateSpaceUsageByBase(baseKey: string) {
  sizeCache.delete(baseKey);
  for (const k of s3SizeCache.keys()) {
    if (k.endsWith(`:${baseKey}`)) s3SizeCache.delete(k);
  }
}

/** 失效全部空间用量缓存 (001 repair resetSizeById: 目录大小动态计算, 重置即失效缓存) */
export function invalidateAllSpaceUsage() {
  sizeCache.clear();
  s3SizeCache.clear();
}

/** 统计外部存储挂载已用空间 (实时 list-all, 带 TTL 缓存); 配置缺失时返回 0 */
async function ioSpaceUsed(io: IoClient | null, baseKey: string): Promise<number> {
  if (!io) return 0;
  const key = `io:${baseKey}`;
  const hit = s3SizeCache.get(key);
  if (hit && Date.now() - hit.ts < SIZE_CACHE_TTL_MS) return hit.size;
  let size = 0;
  try {
    const all = await io.listAll(baseKey);
    for (const o of all) size += o.size;
  } catch { /* 外部存储不可达时按 0 处理 */ }
  s3SizeCache.set(key, { size, ts: Date.now() });
  return size;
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
function renameWithExt(name: string, i: number): string {
  const dot = name.lastIndexOf(".");
  if (dot > 0) return name.slice(0, dot) + "_" + i + name.slice(dot);
  return name + "_" + i;
}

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

/** 部门空间配额检测: 写入类操作前检查 size_max 上限 (对齐 001 checkSpaceOnCreate)。 */
async function checkSpaceQuota(env: Env, source: SourceRef, extraBytes: number, dirPath: string): Promise<{ ok: true } | { ok: false; error: string }> {
  if (source.type !== "group") return { ok: true };
  const group: any = await env.DB.prepare("SELECT size_max, size_use FROM groups WHERE id = ?")
    .bind(source.targetID)
    .first()
    .catch(() => null);
  if (!group) return { ok: true };
  const sizeMaxGB = parseFloat(group.size_max || "0");
  if (sizeMaxGB <= 0) return { ok: true }; // 0 表示不限制
  // 001 groups.size_max 以 GB 存储, 与字节计数比较前换算
  const sizeMax = Math.round(sizeMaxGB * 1024 * 1024 * 1024);
  const used = await sourceUsedSize(env, source);
  if (used + extraBytes > sizeMax) {
    return { ok: false, error: "空间不足" };
  }
  void dirPath;
  return { ok: true };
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

// ============ zip / unzip (对齐 001 IOArchive) ============

type ZipContext = { zip: JSZip; total: number; error?: string; maxTotal?: number };

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return (bytes / (1024 * 1024 * 1024)).toFixed(2) + " GB";
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(2) + " MB";
  if (bytes >= 1024) return (bytes / 1024).toFixed(2) + " KB";
  return bytes + " B";
}

/** 虚拟路径的父目录 (带 source 前缀, 保留尾斜杠)。 */
function dirOfVPath(vPath: string): string {
  const m = vPath.match(/^(\{[^}]+\}\/)/);
  const prefix = m ? m[1] : "";
  const rest = vPath.slice(prefix.length).replace(/\/+$/, "");
  const idx = rest.lastIndexOf("/");
  // 根目录文件: prefix 已带尾斜杠, 直接返回, 避免拼出 {source:x}// 双斜杠
  if (idx < 0) return prefix || "/";
  return prefix + rest.slice(0, idx + 1);
}

export { safeZipEntryName, zipDecodeFileName, parseZipInnerPath };


/** 从 zip 中按条目索引读取单个文件内容 (对齐 unzipList 的 index 顺序)。 */
async function readZipInnerEntry(c: AppContext, user: any, zipPath: string, indexArray: number[]): Promise<{ name: string; content: ArrayBuffer } | null> {
  const src = await resolveFileSource(c.env, user, zipPath);
  if (!src.ok) return null;
  const zAuth = await requireSourceAuth(c.env, user, src.source, AUTH_VIEW, undefined, undefined, src.relPath);
  if (!zAuth.ok) return null;
  const bytes = await readObjectBytes(c, src.source, src.relPath);
  if (!bytes) return null;
  const zip = await JSZip.loadAsync(bytes, { decodeFileName: zipDecodeFileName });
  const entries = Object.values(zip.files);
  const last = indexArray[indexArray.length - 1];
  const entry = entries[last];
  if (!entry || entry.dir) return null;
  const entryBytes = await entry.async("uint8array").catch(() => null);
  if (!entryBytes) return null;
  const content = new ArrayBuffer(entryBytes.byteLength);
  new Uint8Array(content).set(entryBytes);
  return { name: safeZipEntryName(entry.name), content };
}

/** 解析 unzipPart: "-1" 或空返回 null(全部解压); JSON 数组返回部分解压的 index 集合。 */
function parseUnzipPart(raw: any): Set<number> | null {
  if (raw === "-1" || raw == null || raw === "") return null;
  let arr = raw;
  if (typeof arr === "string") {
    try {
      arr = JSON.parse(arr);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(arr)) return null;
  const set = new Set<number>();
  for (const it of arr) {
    if (it && typeof it === "object" && "index" in it) {
      const idx = Number((it as any).index);
      if (Number.isInteger(idx)) set.add(idx);
    } else {
      const n = Number(it);
      if (Number.isInteger(n)) set.add(n);
    }
  }
  return set;
}

/** 把一个 item (文件/文件夹) 收集进 zip, zip 内以 item.name 为根。 */
async function zipAddItem(c: AppContext, user: Vars["currentUser"], ctx: ZipContext, item: { path: string; name?: string; type?: string }): Promise<void> {
  const src = await resolveFileSource(c.env, user, item.path);
  if (!src.ok) {
    ctx.error = src.error;
    return;
  }
  const dlAuth = await requireSourceAuth(c.env, user, src.source, AUTH_DOWNLOAD, undefined, undefined, src.relPath);
  if (!dlAuth.ok) {
    ctx.error = dlAuth.error;
    return;
  }
  if (rootDisabledActions(src.source, src.relPath, "zipDownload")) {
    ctx.error = "explorer.pathNotSupport";
    return;
  }
  const setLimitError = () => {
    ctx.error = t("explorer.filter.zipSizeLimit") + sizeFormat(ctx.maxTotal || 0);
  };
  const overLimit = () => {
    if (!ctx.maxTotal || ctx.total <= ctx.maxTotal) return false;
    setLimitError();
    return true;
  };
  const isFolder = item.type === "folder" || src.relPath.endsWith("/");
  const baseName = (item.name || src.relPath.split("/").filter(Boolean).pop() || "item").replace(/\/+$/, "");
  const key = keyFromBase(src.source.baseKey, src.relPath);

  if (isFolder) {
    const prefix = key.endsWith("/") ? key : key + "/";
    const zipPrefix = baseName.endsWith("/") ? baseName : baseName + "/";
    const io = ioClientOf(src.source);
    let cnt = 0;
    if (io) {
      const all = await io.listAll(prefix);
      for (const o of all) {
        const rel = o.key.slice(prefix.length);
        if (!rel || rel.split("/").some((seg: string) => seg.startsWith("."))) continue;
        if (ctx.maxTotal && ctx.total + (o.size || 0) > ctx.maxTotal) {
          setLimitError();
          return;
        }
        const g = await io.get(o.key).catch(() => null);
        if (!g) continue;
        const buf = await streamToBytes(g.body).catch(() => null);
        if (buf) {
          ctx.zip.file(zipPrefix + rel, buf);
          ctx.total += buf.byteLength;
          if (overLimit()) return;
        }
        cnt++;
        if (cnt > 100000) break;
      }
    } else {
      let cursor: string | undefined;
      do {
        const listed = await c.env.FILES.list({ prefix, cursor });
        for (const o of listed.objects) {
          const rel = o.key.slice(prefix.length);
          if (!rel || rel.split("/").some((seg: string) => seg.startsWith("."))) continue;
          if (ctx.maxTotal && ctx.total + (o.size || 0) > ctx.maxTotal) {
            setLimitError();
            return;
          }
          const obj = await c.env.FILES.get(o.key).catch(() => null);
          if (!obj) continue;
          const buf = await obj.arrayBuffer().catch(() => null);
          if (buf) {
            ctx.zip.file(zipPrefix + rel, buf);
            ctx.total += buf.byteLength;
            if (overLimit()) return;
          }
          cnt++;
          if (cnt > 100000) break;
        }
        cursor = listed.truncated ? listed.cursor : undefined;
        if (cnt > 100000) cursor = undefined;
      } while (cursor);
    }
  } else {
    const bytes = await readObjectBytes(c, src.source, src.relPath);
    if (!bytes) {
      ctx.error = "common.pathNotExists";
      return;
    }
    ctx.zip.file(baseName, bytes);
    ctx.total += bytes.byteLength;
    if (overLimit()) return;
  }
}

// zip - 将选中项压缩为 zip 存到目标目录
explorerApi.all("/index/zip", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const emit = async (code: boolean, data: unknown, info?: string | number) => {
    if (typeof params.longTaskID === "string" && params.longTaskID) {
      await taskResultSet(c.env.DB, params.longTaskID, JSON.stringify({ code, data, ...(info !== undefined ? { info } : {}) }));
    }
    return c.json({ code, data, ...(info !== undefined ? { info } : {}) });
  };
  const items = parseDataArr(params.dataArr);
  if (items.length === 0) return emit(false, "参数错误");
  const type = params.type === "tar" || params.type === "tgz" ? params.type : "zip";
  if (type !== "zip") return emit(false, "仅支持 zip 格式");

  // filter/limit::checkZip - 压缩文件大小限制在 zipAddItem 收集时增量校验, 避免重复遍历
  try {
    const zip = new JSZip();
    // 001 filter/limit::checkZip: downloadZipLimit(GB) 为后台"打包下载限制", 优先于 zipFileSizeMax
    const zipLimit = await gbLimit(c.env.DB, "downloadZipLimit");
    const zipMax = await gbLimit(c.env.DB, "zipFileSizeMax");
    const ctx: ZipContext = { zip, total: 0, maxTotal: zipLimit || zipMax || undefined };
    for (const it of items) {
      await zipAddItem(c, user, ctx, it);
      if (ctx.error) return emit(false, ctx.error);
    }

    // 目标目录: zipPath 给定用其目录; 否则用第一个 item 的父目录 (保留 {io:N}/{source:...} 前缀)
    let targetVPath = "";
    let zipName = "archive.zip";
    if (typeof params.zipPath === "string" && params.zipPath) {
      targetVPath = dirOfVPath(params.zipPath);
      const b = params.zipPath.split("/").filter(Boolean).pop() || "";
      if (b) zipName = b.endsWith(".zip") ? b : b + ".zip";
    } else {
      targetVPath = dirOfVPath(items[0].path);
    }
    const tsrc = await resolveFileSource(c.env, user, targetVPath);
    if (!tsrc.ok) return emit(false, tsrc.error);
    const upAuth = await requireSourceAuth(c.env, user, tsrc.source, AUTH_UPLOAD, undefined, undefined, tsrc.relPath);
    if (!upAuth.ok) return emit(false, upAuth.error);
    const quota = await checkSpaceQuota(c.env, tsrc.source, ctx.total, toRealPath(targetVPath));
    if (!quota.ok) return emit(false, quota.error);

    const blob = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
    if (blob.byteLength > 1024 * 1024 * 1024) return emit(false, "压缩文件过大");
    const destRel = toRealPath(targetVPath);
    const outName = await uniqueNameInDirSrc(c, tsrc.source, destRel, zipName);
    const okWrite = await writeObject(c, tsrc.source, destRel + outName, blob, "application/zip");
    if (!okWrite) return emit(false, "压缩文件写入失败");
    invalidateSpaceUsageByBase(tsrc.source.baseKey);
    const outVPath = targetVPath.replace(/\/$/, "") + "/" + outName;
    return emit(true, "压缩成功。文件大小:" + formatSize(blob.byteLength), outVPath);
  } catch (err: any) {
    return emit(false, err.message);
  }
});

// unzip - 解压 zip 到 pathTo
explorerApi.all("/index/unzip", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const emit = async (code: boolean, data: unknown, info?: string | number) => {
    if (typeof params.longTaskID === "string" && params.longTaskID) {
      await taskResultSet(c.env.DB, params.longTaskID, JSON.stringify({ code, data, ...(info !== undefined ? { info } : {}) }));
    }
    return c.json({ code, data, ...(info !== undefined ? { info } : {}) });
  };
  const zipPath = typeof params.path === "string" ? params.path : "";
  const pathTo = typeof params.pathTo === "string" ? params.pathTo : "";
  if (!zipPath || !pathTo) return emit(false, "参数错误");
  const unzipPart = params.unzipPart ?? "-1";

  // filter/limit::checkUnzip - 解压文件大小限制
  {
    const unzipMax = await gbLimit(c.env.DB, "unzipFileSizeMax");
    if (unzipMax) {
      const info = await resolveFileSource(c.env, user, zipPath);
      const head = info.ok ? await headObject(c, info.source, info.relPath) : null;
      if (head && head.size > unzipMax) {
        return emit(false, t("explorer.filter.unzipSizeLimit") + sizeFormat(unzipMax));
      }
    }
  }

  try {
    const zsrc = await resolveFileSource(c.env, user, zipPath);
    if (!zsrc.ok) return emit(false, zsrc.error);
    const zAuth = await requireSourceAuth(c.env, user, zsrc.source, AUTH_VIEW, undefined, undefined, zsrc.relPath);
    if (!zAuth.ok) return emit(false, zAuth.error);
    if (rootDisabledActions(zsrc.source, zsrc.relPath, "unzip")) return emit(false, "explorer.pathNotSupport");

    const tsrc = await resolveFileSource(c.env, user, pathTo);
    if (!tsrc.ok) return emit(false, tsrc.error);
    const upAuth = await requireSourceAuth(c.env, user, tsrc.source, AUTH_UPLOAD, undefined, undefined, tsrc.relPath);
    if (!upAuth.ok) return emit(false, upAuth.error);
    if (rootDisabledActions(tsrc.source, toRealPath(pathTo), "unzip")) return emit(false, "explorer.pathNotSupport");

    const zbytes = await readObjectBytes(c, zsrc.source, zsrc.relPath);
    if (!zbytes) return emit(false, "common.pathNotExists");
    const zip = await JSZip.loadAsync(zbytes, { decodeFileName: zipDecodeFileName });

    const partSet = parseUnzipPart(unzipPart);
    const toDir = toRealPath(pathTo).replace(/\/$/, "") + "/";

    const entries = Object.values(zip.files);
    let written = 0;
    let totalBytes = 0;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e.dir) continue;
      if (partSet && !partSet.has(i)) continue;
      const rel = safeZipEntryName(e.name);
      if (!rel) continue;
      const content = await e.async("uint8array").catch(() => null);
      if (!content) continue;
      totalBytes += content.byteLength;
      if (totalBytes > 2 * 1024 * 1024 * 1024) return emit(false, "解压文件过大");
      const quota = await checkSpaceQuota(c.env, tsrc.source, totalBytes, toDir);
      if (!quota.ok) return emit(false, quota.error);
      const okWrite = await writeObject(c, tsrc.source, toDir + rel, content, getFileMimeType(rel));
      if (!okWrite) return emit(false, "解压文件写入失败");
      written++;
    }
    invalidateSpaceUsageByBase(tsrc.source.baseKey);
    return emit(true, "解压成功。共解压 " + written + " 个文件", written);
  } catch (err: any) {
    return emit(false, err.message);
  }
});

// unzipList - 返回压缩包内文件列表 (扁平数组, 对齐前端 makeTree)
explorerApi.all("/index/unzipList", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = typeof params.path === "string" ? params.path : "";
  if (!path) return c.json({ code: false, data: "参数错误" });

  // 001 语义: 携带 longTaskID 时, 同步执行完成的结果写入 result_<id> 缓存,
  // 供前端 abort 后轮询 taskAction get 取回 (返回 info:"task_finished")。
  const emit = async (code: boolean, data: unknown) => {
    if (typeof params.longTaskID === "string" && params.longTaskID) {
      await taskResultSet(c.env.DB, params.longTaskID, JSON.stringify({ code, data }));
    }
    return c.json({ code, data });
  };

  // 统一列表构建: index 取条目在源数组中的原始下标 (与 JSZip Object.values 索引一致)
  const buildList = (entries: Array<{ name: string; dir: boolean; size: number; mtimeSec: number }>) => {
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
  };

  try {
    const src = await resolveFileSource(c.env, user, path);
    if (!src.ok) return emit(false, src.error);
    const zAuth = await requireSourceAuth(c.env, user, src.source, AUTH_VIEW, undefined, undefined, src.relPath);
    if (!zAuth.ok) return emit(false, zAuth.error);

    // 优先只读 central directory (Range 下载, 规避全量下载慢导致前端长任务轮询超时)
    const central = await readZipCentralDirectory({
      readRange: (s, e) => readObjectRangeWithTotal(c, src.source, src.relPath, s, e),
    }).catch(() => null);
    if (central && central.length > 0) {
      return emit(true, buildList(central));
    }

    // 回退: 全量下载 + JSZip 解析
    const bytes = await readObjectBytes(c, src.source, src.relPath);
    if (!bytes) return emit(false, "common.pathNotExists");
    const zip = await JSZip.loadAsync(bytes, { decodeFileName: zipDecodeFileName });
    const entries = Object.values(zip.files);
    const list = buildList(
      entries.map((e) => ({
        name: e.name,
        dir: e.dir,
        size: e.dir ? 0 : ((e as any)._data?.uncompressedSize ?? 0),
        mtimeSec: e.date ? Math.floor(e.date.getTime() / 1000) : 0,
      })),
    );
    return emit(true, list);
  } catch (err: any) {
    return emit(false, err.message);
  }
});

/**
 * 清理用户临时目录中过期的打包产物 (/.temp/archive_*.zip)。
 * zipDownload 每次生成一个临时 zip 供前端二次下载, 无人删除会无限累积占用存储;
 * 生成新文件前顺带清理, 保留最近 3 小时的文件, 避免并发/延迟下载被误删。
 */
async function cleanTempArchive(c: AppContext, src: SourceRef, keepMs = 3 * 60 * 60 * 1000): Promise<void> {
  const prefix = keyFromBase(src.baseKey, "/.temp/");
  const cutoff = Date.now() - keepMs;
  const isArchive = (key: string) => /^archive_[a-z0-9]+\.zip$/i.test(key.split("/").pop() || "");
  const isExpired = (t: string | Date | null | undefined) => {
    const ms = t ? Date.parse(String(t)) : NaN;
    return !Number.isFinite(ms) || ms < cutoff;
  };
  const io = ioClientOf(src);
  if (io) {
    const listed = await io.list(prefix).catch(() => null);
    if (!listed) return;
    for (const f of listed.files) {
      if (!isArchive(f.key)) continue;
      const head = await io.head(f.key).catch(() => null);
      if (!isExpired(head?.lastModified ?? null)) continue;
      await io.delete(f.key).catch(() => undefined);
    }
    return;
  }
  const listed = await c.env.FILES.list({ prefix, limit: 100 }).catch(() => null);
  if (!listed) return;
  for (const obj of listed.objects) {
    if (!isArchive(obj.key)) continue;
    if (!isExpired(obj.uploaded)) continue;
    await c.env.FILES.delete(obj.key).catch(() => undefined);
  }
}

// zipDownload - 多文件/文件夹压缩下载: 生成临时 zip, 前端随后经 share/fileDownloadRemove 下载
explorerApi.all("/index/zipDownload", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const emit = async (code: boolean, data: unknown, info?: string) => {
    if (typeof params.longTaskID === "string" && params.longTaskID) {
      await taskResultSet(c.env.DB, params.longTaskID, JSON.stringify({ code, data, ...(info ? { info } : {}) }));
    }
    return c.json({ code, data, ...(info ? { info } : {}) });
  };
  const items = parseDataArr(params.dataArr);
  if (items.length === 0) return emit(false, "参数错误");

  // 001 index::zipDownload: zipClient=1 (且系统开启 downloadZipClient) 时走客户端打包,
  // 返回文件清单由前端生成 zip, 避免大目录在服务端全量打包超时
  if (String(params.zipClient) === "1" || String(params.zipClient) === "true") {
    const clientEnabled = String((await getSetting(c.env.DB, "downloadZipClient")) ?? "1") !== "0";
    if (clientEnabled) {
      const out: Record<string, unknown>[] = [];
      try {
        for (const it of items) {
          const nm = it.name || it.path.split("/").filter(Boolean).pop() || "file";
          await zipClientCollect(c, user, it.path, "/" + nm, out, it.type === "folder" || it.path.endsWith("/"));
        }
        return emit(true, out);
      } catch (err: any) {
        return emit(false, err.message);
      }
    }
  }

  // filter/limit::checkZip - 压缩文件大小限制在 zipAddItem 收集时增量校验, 避免重复遍历

  // 001 listPassword::authCheck: 压缩下载前校验加密文件夹
  {
    const zipPw = typeof params.folderPassword === "string" ? params.folderPassword : "";
    for (const it of items) {
      const zsrc = await resolveFileSource(c.env, user, it.path);
      if (!zsrc.ok) continue;
      const zdir = it.path.endsWith("/") ? it.path : parentVirtualDir(it.path);
      if (await checkAllowPassword(c.env, user, zsrc.source, zdir, zipPw)) return emit(false, "explorer.folderPass.tips");
      if (it.path.endsWith("/") && await folderPasswordChildNeed(c.env, user, zsrc.source, zdir)) {
        return emit(false, "explorer.folderPass.tipsHas");
      }
    }
  }

  try {
    const zip = new JSZip();
    // 001 filter/limit::checkZip: downloadZipLimit(GB) 为后台"打包下载限制", 优先于 zipFileSizeMax
    const zipLimit = await gbLimit(c.env.DB, "downloadZipLimit");
    const zipMax = await gbLimit(c.env.DB, "zipFileSizeMax");
    const ctx: ZipContext = { zip, total: 0, maxTotal: zipLimit || zipMax || undefined };
    for (const it of items) {
      await zipAddItem(c, user, ctx, it);
      if (ctx.error) return emit(false, ctx.error);
    }
    const blob = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
    const first = await resolveFileSource(c.env, user, items[0].path);
    if (!first.ok) return emit(false, first.error);
    await cleanTempArchive(c, first.source).catch(() => undefined);
    const token = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const tempName = `archive_${token}.zip`;
    const okWrite = await writeObject(c, first.source, `/.temp/${tempName}`, blob, "application/zip");
    if (!okWrite) return emit(false, "临时压缩文件写入失败");
    const tempVPath = `{source:${first.source.sourceId}}/.temp/${tempName}`;
    return emit(true, "压缩成功", tempVPath);
  } catch (err: any) {
    return emit(false, err.message);
  }
});

/** 001 explorer/upload::zipDownloadClient: 递归收集文件清单, 供前端自行打包下载。 */
async function zipClientCollect(
  c: AppContext,
  user: Vars["currentUser"],
  path: string,
  zipName: string,
  out: Record<string, unknown>[],
  isFolderOverride?: boolean
): Promise<void> {
  const isFolder = isFolderOverride ?? path.endsWith("/");
  if (!isFolder) {
    const src = await resolveFileSource(c.env, user, path);
    const h = src.ok ? await headObject(c, src.source, src.relPath) : null;
    out.push({
      path: zipName,
      folder: false,
      filePath: path,
      size: h?.size ?? 0,
      modifyTime: toUnix(h?.lastModified),
    });
    return;
  }
  out.push({ path: zipName, folder: true, modifyTime: nowSec() });

  const dirPath = path.endsWith("/") ? path : path + "/";
  const src = await resolveFileSource(c.env, user, dirPath);
  if (!src.ok) return;
  const dir = normDirPath(src.relPath);
  const io = ioClientOf(src.source);
  let folders: R2Object[] = [];
  let files: R2Object[] = [];
  if (io) {
    const res = await io.list(keyFromBase(src.source.baseKey, dir));
    folders = res.folders.map((p) => toR2LikeObject(p, 0, "inode/directory"));
    files = res.files
      .filter((f) => f.key !== keyFromBase(src.source.baseKey, dir))
      .map((f) => toR2LikeObject(f.key, f.size));
  } else {
    const res = await listDirectory(c.env.FILES, src.source.baseKey, dir);
    folders = res.folders;
    files = res.files;
  }
  const base = dirPath;
  const zipBase = zipName.replace(/\/+$/, "");
  for (const f of folders) {
    const n = f.key.split("/").filter(Boolean).pop() || "";
    if (!n || n.startsWith(".")) continue;
    await zipClientCollect(c, user, base + n + "/", zipBase + "/" + n + "/", out);
  }
  for (const f of files) {
    const n = f.key.split("/").pop() || "";
    if (n === ".keep" || n.startsWith(".")) continue;
    out.push({
      path: zipBase + "/" + n,
      folder: false,
      filePath: base + n,
      size: f.size,
      modifyTime: toUnix(f.uploaded),
    });
  }
}

// zipDownloadClient - 客户端打包文件清单 (复刻 001 explorer/upload::zipDownloadClient)
explorerApi.all("/index/zipDownloadClient", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const items = parseDataArr(params.dataArr);
  if (items.length === 0) return c.json({ code: false, data: "参数错误" });
  const out: Record<string, unknown>[] = [];
  try {
    for (const it of items) {
      const name = it.name || it.path.split("/").filter(Boolean).pop() || "file";
      await zipClientCollect(c, user, it.path, "/" + name, out, it.type === "folder" || it.path.endsWith("/"));
    }
    return c.json({ code: true, data: out });
  } catch (err: any) {
    return c.json({ code: false, data: err.message });
  }
});

// fileSave - save text content to file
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

// ============ 文件历史版本 (001 explorer/history + historyLocal) ============

/** 保存当前文件内容为历史版本（写入新内容前调用; 失败不影响主流程）。 */
async function saveFileHistory(c: AppContext, src: SourceRef, relPath: string, path: string, userId: number): Promise<void> {
  try {
    const oldBytes = await readObjectBytes(c, src, relPath);
    if (!oldBytes || oldBytes.byteLength === 0) return;
    const now = Math.floor(Date.now() / 1000);
    const res = await c.env.DB.prepare(
      "INSERT INTO source_history (path, fileKey, size, detail, createUser, createTime) VALUES (?, ?, ?, '', ?, ?)"
    ).bind(path, "", oldBytes.byteLength, userId, now).run();
    const historyId = res.meta?.last_row_id as number | undefined;
    if (!historyId) return;
    const fileKey = `.history/${historyId}`;
    const ok = await writeObject(c, src, fileKey, oldBytes, "application/octet-stream");
    if (ok) {
      await c.env.DB.prepare("UPDATE source_history SET fileKey = ? WHERE id = ?").bind(fileKey, historyId).run();
      // 001 fileHistoryMax: 超出版本上限时清理最旧的版本 (避免 source_history/.history 无限膨胀)
      const maxRaw = parseInt(String((await getSetting(c.env.DB, "fileHistoryMax")) ?? "0"), 10);
      if (Number.isFinite(maxRaw) && maxRaw > 0) {
        const rows = (await c.env.DB.prepare(
          "SELECT id, fileKey FROM source_history WHERE path = ? ORDER BY id DESC LIMIT -1 OFFSET ?"
        ).bind(path, maxRaw).all().catch(() => null)) as unknown as { results: { id: number; fileKey: string }[] } | null;
        const stale = rows?.results || [];
        if (stale.length > 0) {
          const histIo = ioClientOf(src);
          for (const row of stale) {
            if (!row.fileKey) continue;
            const histKey = keyFromBase(src.baseKey, row.fileKey);
            if (histIo) await histIo.delete(histKey).catch(() => undefined);
            else await c.env.FILES.delete(histKey).catch(() => undefined);
          }
          await c.env.DB.prepare(
            `DELETE FROM source_history WHERE id IN (${stale.map(() => "?").join(",")})`
          ).bind(...stale.map((r) => r.id)).run().catch(() => undefined);
        }
      }
    } else {
      await c.env.DB.prepare("DELETE FROM source_history WHERE id = ?").bind(historyId).run();
    }
  } catch {
    /* ignore */
  }
}

/** 解析 history 请求的文件源并校验 edit 权限; 失败返回 Response。 */
async function historyResolve(c: AppContext, user: Vars["currentUser"], path: string): Promise<{ src: SourceRef; relPath: string } | Response> {
  const src = await resolveFileSource(c.env, user, path);
  if (!src.ok) return c.json({ code: false, data: src.error });
  const auth = await requireSourceAuth(c.env, user, src.source, AUTH_EDIT, undefined, undefined, src.relPath);
  if (!auth.ok) return c.json({ code: false, data: auth.error });
  return { src: src.source, relPath: src.relPath };
}

/** 001 User::getInfoSimpleOuter: 批量查询 {userID,name,nickName,avatar} 供历史列表渲染。 */
async function simpleUserMap(db: D1Database, ids: number[]): Promise<Map<number, Record<string, unknown>>> {
  const map = new Map<number, Record<string, unknown>>();
  const uniq = [...new Set(ids.filter((n) => Number.isInteger(n) && n > 0))];
  if (uniq.length === 0) return map;
  const rows = await db
    .prepare(`SELECT id, username, nickname, avatar FROM users WHERE id IN (${uniq.map(() => "?").join(",")})`)
    .bind(...uniq)
    .all<any>();
  for (const u of rows.results as any[]) {
    map.set(u.id, { userID: u.id, name: u.username, nickName: u.nickname || u.username, avatar: u.avatar || "" });
  }
  return map;
}

function simpleUserOf(id: number, users: Map<number, Record<string, unknown>>): Record<string, unknown> {
  return users.get(id) || { userID: id, name: "", nickName: "", avatar: "" };
}

function historyRow(row: any, users?: Map<number, Record<string, unknown>>): Record<string, unknown> {
  const createUser = users ? simpleUserOf(Number(row.createUser), users) : row.createUser;
  return { id: row.id, path: row.path, size: row.size, detail: row.detail, createUser, createTime: row.createTime };
}

/** 001 IO::info($path): 当前文件信息 (历史面板头部/"当前版本"行使用)。 */
async function historyCurrentInfo(
  c: AppContext,
  src: SourceRef,
  relPath: string,
  path: string,
  ownerId: number,
  users: Map<number, Record<string, unknown>>
): Promise<Record<string, unknown>> {
  const isFolder = path.endsWith("/");
  const name = path.split("/").filter(Boolean).pop() || path;
  const ext = !isFolder && name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  const meta = await getSourceMeta(c.env.DB, fileSourceID(path));
  let size = 0;
  let modifyTime = nowSec();
  if (!isFolder) {
    const obj = await headObject(c, src, relPath);
    if (obj) {
      size = obj.size;
      modifyTime = toUnix(obj.lastModified);
    }
  }
  const owner = simpleUserOf(ownerId, users);
  return {
    name,
    path,
    pathDisplay: displayPath(path),
    type: isFolder ? "folder" : "file",
    typeCat: isFolder ? "" : kodFileType(name),
    isFolder,
    isWriteable: true,
    isReadable: true,
    isTruePath: true,
    sourceID: fileSourceID(path),
    size,
    ext,
    modifyTime,
    createTime: modifyTime,
    metaInfo: meta,
    desc: meta.desc || "",
    createUser: owner,
    modifyUser: owner,
  };
}

explorerApi.all("/history/get", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = String(params.path || "");
  if (!path) return c.json({ code: false, data: "参数错误" });
  const r = await historyResolve(c, user, path);
  if (r instanceof Response) return r;
  const rows = (await c.env.DB.prepare("SELECT * FROM source_history WHERE path = ? ORDER BY id DESC").bind(path).all<any>()).results as any[];
  const users = await simpleUserMap(c.env.DB, [...rows.map((row) => Number(row.createUser)), user.id]);

  // 001 array_page_split: pageNum 默认/下限 5, 上限 5000; page 夹在 [1, pageTotal]
  const pageNumRaw = parseInt(String(params.pageNum ?? ""), 10);
  const pageNum = !pageNumRaw || pageNumRaw <= 5 ? 5 : Math.min(pageNumRaw, 5000);
  const pageTotal = Math.max(1, Math.ceil(rows.length / pageNum));
  const pageRaw = parseInt(String(params.page ?? ""), 10);
  const page = Math.min(!pageRaw || pageRaw <= 1 ? 1 : pageRaw, pageTotal);
  const list = rows.slice((page - 1) * pageNum, page * pageNum);

  const ownerId = rows.length > 0 ? Number(rows[0].createUser) : user.id;
  const current = await historyCurrentInfo(c, r.src, r.relPath, path, ownerId, users);
  return c.json({
    code: true,
    data: {
      list: list.map((row) => historyRow(row, users)),
      current,
      pageInfo: { totalNum: rows.length, pageNum, page, pageTotal },
    },
  });
});

explorerApi.all("/history/remove", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = String(params.path || "");
  const id = parseInt(String(params.id || ""), 10);
  if (!path || !Number.isInteger(id) || id <= 0) return c.json({ code: false, data: "参数错误" });
  const r = await historyResolve(c, user, path);
  if (r instanceof Response) return r;
  const row = await c.env.DB.prepare("SELECT * FROM source_history WHERE id = ? AND path = ?").bind(id, path).first<any>();
  if (!row) return c.json({ code: false, data: "explorer.dataError" });
  if (row.fileKey) await c.env.FILES.delete(keyFromBase(r.src.baseKey, row.fileKey)).catch(() => {});
  await c.env.DB.prepare("DELETE FROM source_history WHERE id = ?").bind(id).run();
  await addAuditLog(c.env.DB, "explorer.history.remove", user.id, path, null, null, `id:${id}`).catch(() => {});
  return c.json({ code: true, data: t("explorer.success") });
});

explorerApi.all("/history/clear", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = String(params.path || "");
  if (!path) return c.json({ code: false, data: "参数错误" });
  const r = await historyResolve(c, user, path);
  if (r instanceof Response) return r;
  const rows = await c.env.DB.prepare("SELECT * FROM source_history WHERE path = ?").bind(path).all<any>();
  for (const row of rows.results) {
    if (row.fileKey) await c.env.FILES.delete(keyFromBase(r.src.baseKey, row.fileKey)).catch(() => {});
  }
  await c.env.DB.prepare("DELETE FROM source_history WHERE path = ?").bind(path).run();
  await addAuditLog(c.env.DB, "explorer.history.clear", user.id, path, null, null, null).catch(() => {});
  return c.json({ code: true, data: t("explorer.success") });
});

explorerApi.all("/history/rollback", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = String(params.path || "");
  const id = parseInt(String(params.id || ""), 10);
  if (!path || !Number.isInteger(id) || id <= 0) return c.json({ code: false, data: "参数错误" });
  const r = await historyResolve(c, user, path);
  if (r instanceof Response) return r;
  const row = await c.env.DB.prepare("SELECT * FROM source_history WHERE id = ? AND path = ?").bind(id, path).first<any>();
  if (!row || !row.fileKey) return c.json({ code: false, data: "explorer.dataError" });
  const histBytes = await readObjectBytes(c, r.src, row.fileKey);
  if (!histBytes) return c.json({ code: false, data: "explorer.dataError" });
  // 回退前保存当前内容为历史（可再回退）
  await saveFileHistory(c, r.src, r.relPath, path, user.id);
  const ok = await writeObject(c, r.src, r.relPath, histBytes, "application/octet-stream");
  if (!ok) return c.json({ code: false, data: "保存失败" });
  invalidateSpaceUsageByBase(r.src.baseKey);
  await addAuditLog(c.env.DB, "explorer.history.rollback", user.id, path, null, null, `id:${id}`).catch(() => {});
  return c.json({ code: true, data: t("explorer.success") });
});

explorerApi.all("/history/setDetail", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = String(params.path || "");
  const id = parseInt(String(params.id || ""), 10);
  if (!path || !Number.isInteger(id) || id <= 0) return c.json({ code: false, data: "参数错误" });
  const r = await historyResolve(c, user, path);
  if (r instanceof Response) return r;
  const detail = String(params.detail || "").slice(0, 1024);
  await c.env.DB.prepare("UPDATE source_history SET detail = ? WHERE id = ? AND path = ?").bind(detail, id, path).run();
  return c.json({ code: true, data: t("explorer.success") });
});

explorerApi.all("/history/fileOut", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = String(params.path || "");
  const id = parseInt(String(params.id || ""), 10);
  if (!path || !Number.isInteger(id) || id <= 0) return c.json({ code: false, data: "参数错误" });
  const r = await historyResolve(c, user, path);
  if (r instanceof Response) return r;
  const row = await c.env.DB.prepare("SELECT * FROM source_history WHERE id = ? AND path = ?").bind(id, path).first<any>();
  if (!row || !row.fileKey) return c.json({ code: false, data: "explorer.dataError" });
  const bytes = await readObjectBytes(c, r.src, row.fileKey);
  if (!bytes) return c.json({ code: false, data: "explorer.dataError" });
  const name = path.split("/").filter(Boolean).pop() || "file";
  const download = params.download === "1";
  const headers: Record<string, string> = { "Content-Type": "application/octet-stream" };
  if (download) headers["Content-Disposition"] = `attachment; filename="${encodeURIComponent(name)}"`;
  return new Response(bytes.buffer as ArrayBuffer, { headers });
});

explorerApi.all("/history/fileInfo", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = String(params.path || "");
  const id = parseInt(String(params.id || ""), 10);
  if (!path || !Number.isInteger(id) || id <= 0) return c.json({ code: false, data: "参数错误" });
  const r = await historyResolve(c, user, path);
  if (r instanceof Response) return r;
  const row = await c.env.DB.prepare("SELECT * FROM source_history WHERE id = ? AND path = ?").bind(id, path).first<any>();
  if (!row) return c.json({ code: false, data: "explorer.dataError" });
  const users = await simpleUserMap(c.env.DB, [Number(row.createUser)]);
  return c.json({ code: true, data: historyRow(row, users) });
});

// ============ editor ============

// editor/fileGet - read file content for text editor
async function editorFileGetHandler(c: AppContext) {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = typeof params.path === "string" ? params.path : "";
  const pathUrl = typeof params.pathUrl === "string" ? params.pathUrl : "";
  if (!path) {
    if (pathUrl) return c.json({ code: false, data: "common.pathNotExists" });
    return c.json({ code: false, data: "参数错误" });
  }

  // zip 预览面板内条目: path 是完整 unzipList URL 串
  const zipInner = parseZipInnerPath(path);
  if (zipInner) {
    const r = await readZipInnerEntry(c, user, zipInner.zipPath, zipInner.indexArray);
    if (!r) return c.json({ code: false, data: "common.pathNotExists" });
    const name = zipInner.name || r.name;
    const { content, charset } = decodeBytesToUtf8(new Uint8Array(r.content), params.charset);
    return c.json({
      code: true,
      data: {
        name,
        path,
        pathDisplay: name,
        ext: name.includes(".") ? name.split(".").pop()!.toLowerCase() : "",
        size: r.content.byteLength,
        charset,
        base64: "0",
        pageInfo: { page: 1, pageNum: 1, pageTotal: 1 },
        content,
      },
    });
  }

  const src = await resolveFileSource(c.env, user, path);
  if (!src.ok) return c.json({ code: false, data: src.error });
  // 001 listPassword::authCheck: 上层加密文件夹未通过校验时禁止读取
  const getPass = await checkAllowPassword(c.env, user, src.source, parentVirtualDir(path), typeof params.folderPassword === "string" ? params.folderPassword : "");
  if (getPass) return c.json({ code: false, data: "explorer.folderPass.tips" });
  // 001 auth: 读取文件需 view 权限 (含文档单独权限覆盖)
  const getAuth = await requireSourceAuth(c.env, user, src.source, AUTH_VIEW, "common.noPermission", fileSourceID(path), src.relPath);
  if (!getAuth.ok) return c.json({ code: false, data: getAuth.error });
  const bytes = await readObjectBytes(c, src.source, src.relPath);
  if (!bytes) return c.json({ code: false, data: "common.pathNotExists" });

  const name = path.split("/").filter(Boolean).pop() || path;
  const { content, charset } = decodeBytesToUtf8(bytes, params.charset);
  return c.json({
    code: true,
    data: {
      name,
      path,
      pathDisplay: displayPath(path),
      ext: name.includes(".") ? name.split(".").pop()!.toLowerCase() : "",
      size: bytes.byteLength,
      charset,
      base64: "0",
      pageInfo: { page: 1, pageNum: 1, pageTotal: 1 },
      content,
    },
  });
}

explorerApi.all("/editor/fileGet", editorFileGetHandler);
// fileGetMake - 001 内部复用 fileGet; pathUrl(压缩包内文件/url只读) 走同一读取逻辑
explorerApi.all("/editor/fileGetMake", editorFileGetHandler);

// editor/fileSave - save text editor content
explorerApi.all("/editor/fileSave", async (c) => {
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
  // 001 listPassword::authCheck: 上层加密文件夹未通过校验时禁止保存
  const savePass = await checkAllowPassword(c.env, user, src.source, parentVirtualDir(path), typeof params.folderPassword === "string" ? params.folderPassword : "");
  if (savePass) return c.json({ code: false, data: "explorer.folderPass.tips" });
  // 001 auth: 编辑器保存需 edit 权限 (含文档单独权限覆盖)
  const editAuth = await requireSourceAuth(c.env, user, src.source, AUTH_EDIT, "common.noPermission", fileSourceID(path), src.relPath);
  if (!editAuth.ok) return c.json({ code: false, data: editAuth.error });
  // 001 编辑锁拦截: 文件被他人锁定且未超时 (fileEditLockTimeout) 时禁止保存
  {
    const lockMeta = await getSourceMeta(c.env.DB, fileSourceID(path));
    const lockVal = String(lockMeta.systemLock ?? "");
    if (lockVal && lockVal !== "0" && lockVal !== String(user.id)) {
      const lockAt = parseInt(String(lockMeta.systemLockTime ?? "0"), 10) || 0;
      const ttlRaw = parseInt(String((await getSetting(c.env.DB, "fileEditLockTimeout")) ?? ""), 10);
      const timeout = Number.isFinite(ttlRaw) && ttlRaw > 0 ? ttlRaw : 1200;
      if (!(lockAt > 0 && nowSec() - lockAt > timeout)) {
        return c.json({ code: false, data: "explorer.fileLockError" });
      }
    }
  }
  // 001 IO::setContent: 保存前把旧内容写入历史版本
  await saveFileHistory(c, src.source, src.relPath, path, user.id);
  // 001 editor/fileSave: $charset = $charsetSave ? $charsetSave : $charset; 再转回目标编码写入
  const saveCharset = typeof params.charsetSave === "string" && params.charsetSave
    ? params.charsetSave
    : (typeof params.charset === "string" ? params.charset : "");
  const saveBytes = encodeUtf8ToBytes(content, saveCharset);
  const okWrite = await writeObject(c, src.source, src.relPath, saveBytes, "text/plain; charset=utf-8");
  if (!okWrite) return c.json({ code: false, data: "保存失败" });
  await addAuditLog(c.env.DB, "editorSave", user.id, path, null, null, null);
  invalidateSpaceUsageByBase(src.source.baseKey);
  return c.json({ code: true, data: "ok" });
});

// editorConfig - save editor setting (single key/value, mirrored to user_option type='editor')
explorerApi.all("/editor/setConfig", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const key = typeof params.key === "string" ? params.key.trim() : "";
  if (!key) return c.json({ code: false, data: "参数错误" });
  const value = params.value !== undefined ? String(params.value) : "";
  await setUserOption(c.env.DB, user.id, key, value, "editor");
  return c.json({ code: true, data: "ok" });
});

// ============ search ============

type SearchOpts = { content?: boolean; sizeFrom?: number; sizeTo?: number; timeFrom?: number; timeTo?: number };

/** 001 is_text_file 常见文本扩展名集合 (全文搜索判定用) */
const SEARCH_TEXT_EXTS = new Set([
  "txt", "md", "markdown", "json", "xml", "html", "htm", "css", "scss", "less", "js", "mjs", "cjs", "ts", "tsx", "jsx", "vue",
  "php", "py", "java", "c", "h", "cpp", "hpp", "cc", "cs", "go", "rs", "rb", "swift", "kt", "kts", "sql", "sh", "bash", "zsh",
  "bat", "cmd", "ps1", "yml", "yaml", "toml", "ini", "cfg", "conf", "env", "log", "csv", "tsv", "svg", "gitignore", "gitattributes",
  "editorconfig", "dockerfile", "makefile", "nginx", "htaccess", "properties", "gradle", "lock", "diff", "patch", "rst", "tex", "lua",
  "pl", "r", "dart", "scala",
]);

function isSearchableTextFile(name: string): boolean {
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : name.toLowerCase();
  return SEARCH_TEXT_EXTS.has(ext);
}

/** 001 content_search: 忽略大小写取命中位置附近片段 (最多约 505 字符) */
function contentSearchSnippet(content: string, word: string): string | null {
  if (!content || !word) return null;
  if (content.includes("\0")) return null; // 二进制内容
  const pos = content.toLowerCase().indexOf(word.toLowerCase());
  if (pos < 0) return null;
  const start = Math.max(0, pos - 60);
  const end = Math.min(content.length, pos + word.length + 505);
  let snippet = content.slice(start, end);
  if (start > 0) snippet = "..." + snippet;
  if (end < content.length) snippet += "...";
  return snippet;
}

/** 在单个存储前缀内按文件名(忽略大小写)搜索, 结果写入 results, 上限 200。
 *  opts.content=true 时复刻 001 listSearch::searchFile: 只在文本文件中做内容全文匹配,
 *  命中项附带 searchTextFile 片段字段 (001 content_search)。 */
async function searchSourcePrefix(
  bucket: R2Bucket,
  baseKey: string,
  keyword: string,
  virtualPrefix: string,
  results: Array<Record<string, unknown>>,
  limit = 200,
  opts: SearchOpts = {},
): Promise<void> {
  const prefix = keyFromBase(baseKey, "/");
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix, cursor, limit: 1000 });
    for (const obj of listed.objects) {
      if (results.length >= limit) return;
      const name = obj.key.split("/").pop() || "";
      if (name === ".keep" || name.startsWith(".")) continue;
      const rel = obj.key.slice(prefix.length);
      if (rel.split("/").some((seg) => seg.startsWith("."))) continue;
      const size = obj.size;
      const mtime = toUnix(obj.uploaded);
      if (opts.sizeFrom !== undefined && size < opts.sizeFrom) continue;
      if (opts.sizeTo !== undefined && size > opts.sizeTo) continue;
      if (opts.timeFrom && mtime < opts.timeFrom) continue;
      if (opts.timeTo && mtime > opts.timeTo) continue;

      let snippet: string | null = null;
      if (opts.content) {
        // 001 searchFile: 文件需 > 3B 且 < 10MB, 仅文本文件按内容匹配
        if (size <= 3 || size > 10 * 1024 * 1024) continue;
        if (!isSearchableTextFile(name)) continue;
        let text = "";
        try {
          const body = await bucket.get(obj.key);
          if (!body) continue;
          text = await body.text();
        } catch {
          continue;
        }
        snippet = contentSearchSnippet(text, keyword);
        if (!snippet) continue;
      } else if (!name.toLowerCase().includes(keyword)) {
        continue;
      }

      const item: Record<string, unknown> = {
        name,
        path: virtualPrefix + rel,
        size,
        type: "file",
        typeCat: kodFileType(name),
        modifyTime: mtime,
      };
      if (snippet) item.searchTextFile = snippet;
      results.push(item);
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
}

/** 001 listSearch/searchData: 按关键字搜索文件。
 *  path 为根(/ 或 {block:root})时跨用户可见存储搜索(个人空间 + 挂载的 R2 存储, admin 含系统存储);
 *  否则仅搜索指定路径前缀内文件。
 */
async function runListSearch(
  c: AppContext,
  keywordRaw: string,
  pathRaw: string,
  opts: SearchOpts = {},
): Promise<Array<Record<string, unknown>>> {
  const user = c.get("currentUser");
  const keyword = (typeof keywordRaw === "string" ? keywordRaw : "").toLowerCase().trim();
  if (!keyword) return [];

  const results: Array<Record<string, unknown>> = [];
  const path = typeof pathRaw === "string" ? pathRaw : "/";
  const isRoot = path === "/" || path === "" || path === "root" || path === "{block:root}" || path === "{block:files}";

  if (isRoot) {
    // 跨存储搜索: 遍历已启用的 R2 存储(系统存储仅 admin 可见) + 个人空间
    const sources = await getIoSourceList(c.env.DB);
    for (const s of sources) {
      if (results.length >= 200) break;
      if (parseInt(String(s.status ?? "0"), 10) !== 1) continue;
      const system = parseInt(String(s.system ?? "0"), 10) === 1;
      if (system && user.role !== "admin") continue;
      // 仅 R2 本地桶可搜 (S3/OSS 外链数据不在 FILES 桶, 跳过)
      if (String(s.driver ?? "") !== "minio") continue;
      let config: Record<string, unknown> = {};
      try {
        config = JSON.parse(String(s.config ?? "{}"));
      } catch {
        config = {};
      }
      const base = String(config.basePath || "").replace(/^\/+|\/+$/g, "");
      const baseKey = base ? base + "/" : "";
      await searchSourcePrefix(c.env.FILES, baseKey, keyword, `{io:${s.id}}/`, results, 200, opts);
    }
    const personal = userSource(user);
    await searchSourcePrefix(c.env.FILES, personal.baseKey, keyword, `{source:${personal.sourceId}}/`, results, 200, opts);
    return results;
  }

  // 单路径搜索 (001 auth: 搜索需 view 权限)
  try {
    const src = await resolveFileSource(c.env, user, path);
    if (!src.ok) return [];
    const searchAuth = await requireSourceAuth(c.env, user, src.source, AUTH_VIEW, undefined, undefined, src.relPath);
    if (!searchAuth.ok) return [];
    const virtualPrefix = src.source.type === "io" ? `{io:${src.source.sourceId}}/` : `{source:${src.source.sourceId}}/`;
    await searchSourcePrefix(
      c.env.FILES,
      keyFromBase(src.source.baseKey, src.relPath),
      keyword,
      virtualPrefix,
      results,
      200,
      opts,
    );
  } catch {
    return [];
  }
  return results;
}

/** 001 listSearch::parseSearch: 解析 "{search}/parentPath=../@option=content@words=xx@_values={json}" */
function parseSearchPathSpec(rawPath: string): Record<string, string> {
  const out: Record<string, string> = {};
  const idx = rawPath.indexOf("/");
  if (idx < 0) return out;
  const spec = rawPath.slice(idx + 1).replace(/^\/+/, "");
  for (const part of spec.split("@")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    let v = part.slice(eq + 1).trim();
    if (!k || !v) continue;
    try {
      v = decodeURIComponent(v);
    } catch {
      /* keep raw */
    }
    if (v) out[k] = v;
  }
  return out;
}

/**
 * 001 listSearch::listSearchPath - 前端搜索框走 explorer/list/path, path 形如:
 *   {search}/parentPath=/@option=content@words=hello@_values={"fileTime":"","fileSize":""}
 * 支持: option=content 全文搜索(仅文本文件)、option=mutil + wordsMutil 多词、size/time 过滤。
 * 返回结构对齐 listData (fileList/folderList/pageInfo/searchParam/listTypeSet)。
 */
async function listSearchData(
  c: AppContext,
  rawPath: string,
  page: number,
  pageNum: number,
): Promise<Record<string, unknown>> {
  const user = c.get("currentUser");
  const spec = parseSearchPathSpec(rawPath);
  const option = String(spec.option || "").split(",").map((x) => x.trim()).filter(Boolean);
  const content = option.includes("content");
  const words = String(spec.words || "").trim();
  const parentPath = spec.parentPath || "/";
  const sizeFrom = parseFloat(spec.sizeFrom || "") || undefined;
  const sizeTo = parseFloat(spec.sizeTo || "") || undefined;
  const timeFrom = parseFloat(spec.timeFrom || "") || undefined;
  const timeTo = parseFloat(spec.timeTo || "") || undefined;
  const opts: SearchOpts = { content, sizeFrom, sizeTo, timeFrom, timeTo };

  let results: Array<Record<string, unknown>> = [];
  const wordsMutil = String(spec.wordsMutil || "").split("\n").map((x) => x.trim()).filter(Boolean);
  if (option.includes("mutil") && wordsMutil.length) {
    const merged: Array<Record<string, unknown>> = [];
    for (const w of wordsMutil.slice(0, 100)) {
      const found = await runListSearch(c, w, parentPath, opts);
      for (const r of found) r.searchWords = w;
      merged.push(...found);
    }
    results = Array.from(new Map(merged.map((r) => [String(r.path), r])).values());
  } else if (words) {
    results = await runListSearch(c, words, parentPath, opts);
  }

  const total = results.length;
  const totalPages = Math.max(1, Math.ceil(total / pageNum));
  const curPage = Math.min(Math.max(1, page), totalPages);
  const slice = results.slice((curPage - 1) * pageNum, curPage * pageNum);

  const data: Record<string, unknown> = {
    current: {
      name: "搜索",
      path: rawPath,
      pathDisplay: "搜索",
      type: "folder",
      isFolder: true,
      isWriteable: false,
      isReadable: true,
      isTruePath: true,
      targetType: "user",
      targetID: user.id,
    },
    folderList: [],
    fileList: slice,
    groupList: [],
    pageInfo: { totalNum: total, pageNum, page: curPage, pageTotal: totalPages },
    thisPath: rawPath,
    searchParam: spec,
  };
  // 001: 内容搜索强制列表显示
  if (content) data.listTypeSet = "list";
  return data;
}

explorerApi.all("/index/search", async (c) => {
  const params = await reqParams(c);
  const option = String(params.option ?? "").split(",").map((x) => x.trim());
  const results = await runListSearch(
    c,
    String(params.keyword ?? params.words ?? ""),
    String(params.path ?? params.parentPath ?? "/"),
    { content: option.includes("content") },
  );
  return c.json({ code: true, data: results });
});

// 001 listSearch action 别名
explorerApi.all("/listSearch/listSearch", async (c) => {
  const params = await reqParams(c);
  const results = await runListSearch(c, String(params.keyword ?? ""), String(params.path ?? "/"));
  return c.json({ code: true, data: results });
});

explorerApi.all("/listSearch/searchData", async (c) => {
  const params = await reqParams(c);
  const results = await runListSearch(c, String(params.keyword ?? ""), String(params.path ?? "/"));
  return c.json({ code: true, data: results });
});

explorerApi.all("/listSearch/listSearchPath", async (c) => {
  const params = await reqParams(c);
  const results = await runListSearch(c, String(params.keyword ?? ""), String(params.path ?? "/"));
  return c.json({ code: true, data: results });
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

// ============ upload ============

async function sha256Hex(s: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 001 契约: fileInfo=1 时 info 返回文件信息对象, 否则返回最终文件虚拟路径字符串。 */
async function uploadInfoJson(c: AppContext, virtualDir: string, fileName: string, size: number, fileInfo: string): Promise<string | Record<string, unknown>> {
  const fullPath = virtualDir + fileName;
  if (fileInfo === "1") {
    return {
      name: fileName,
      size,
      path: fullPath,
      pathDisplay: displayPath(fullPath),
      ext: fileName.includes(".") ? fileName.split(".").pop()!.toLowerCase() : "",
      createTime: Math.floor(Date.now() / 1000),
      downloadPath: await fileHashLink(c, fullPath),
    };
  }
  return fullPath;
}

/** 列出某前缀下所有对象 key（处理 list 分页），用于收集 multipart part 或清理临时对象。 */
async function listAllKeys(bucket: R2Bucket, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix, cursor, limit: 1000 });
    for (const o of listed.objects) keys.push(o.key);
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  return keys;
}

/** 按序流式拼接多个 R2 对象的 body 写入目标 key。
 *  R2 put 要求 body 是已知长度的流, 用 FixedLengthStream 包装合并流,
 *  规避 multipart 每 part 最小 5MiB 的限制(前端默认分片仅 2MB)。 */
async function mergeChunks(bucket: R2Bucket, keys: string[], size: number, key: string, metadata: R2PutOptions): Promise<void> {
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
    // 消费失败(如并发合并时临时对象已被清理), 结束写入线程避免悬挂
    await writePromise.catch(() => {});
    throw err;
  }
  await writePromise;
}

// ============ 秒传 / 断点续传辅助 (001 explorer/upload::fileUploadCheckExist) ============

/** 查询本用户已上传文件的 hash 记录 (秒传候选) */
async function findFileHash(
  env: Env,
  userId: number,
  hashMd5: string,
): Promise<{ hashSimple: string; path: string; size: number } | null> {
  const row = await env.DB.prepare(
    "SELECT hash_simple, path, size FROM file_hash WHERE user_id = ? AND hash_md5 = ? LIMIT 1"
  ).bind(userId, hashMd5).first<any>().catch(() => null);
  if (!row || !row.path) return null;
  return { hashSimple: String(row.hash_simple || ""), path: String(row.path), size: Number(row.size || 0) };
}

/** 记录上传完成文件的 hash (前端 checkHashMd5/checkHashSimple 参数) */
async function recordFileHash(
  c: AppContext,
  user: AuthUser,
  virtualPath: string,
  hashMd5: string,
  hashSimple: string,
  size: number,
): Promise<void> {
  if (!hashMd5 || !virtualPath) return;
  await c.env.DB.prepare(
    `INSERT INTO file_hash (user_id, hash_md5, hash_simple, path, size, update_time) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, hash_md5) DO UPDATE SET hash_simple = excluded.hash_simple, path = excluded.path, size = excluded.size, update_time = excluded.update_time`
  ).bind(user.id, hashMd5, hashSimple || "", virtualPath, size || 0, nowSec()).run().catch(() => {});
}

/** 读取已上传分片 hash 登记: hash_<index> → { part_<index>: hashSimple } */
async function readChunkHashMap(bucket: R2Bucket, tmpPrefix: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const listed = await bucket.list({ prefix: `${tmpPrefix}hash_`, limit: 1000 }).catch(() => null);
  if (!listed) return out;
  for (const o of listed.objects) {
    const idx = o.key.slice(`${tmpPrefix}hash_`.length);
    if (!/^\d+$/.test(idx)) continue;
    const obj = await bucket.get(o.key).catch(() => null);
    const v = obj ? (await obj.text()).trim() : "";
    if (v) out[`part_${idx}`] = v;
  }
  return out;
}

/** 001 IO::uploadFileByID: 秒传 - 把已存在的同 md5 文件复制到目标路径, 返回 uploadInfo (失败返回 null) */
async function fastUploadCopy(
  c: AppContext,
  user: AuthUser,
  destSrc: { source: SourceRef; relPath: string },
  rec: { hashSimple: string; path: string; size: number },
  opts: { path: string; name: string; fullPath: string; repeatParam: string },
): Promise<any | null> {
  try {
    const oldSrc = await resolveFileSource(c.env, user, rec.path);
    if (!oldSrc.ok) return null;
    const oldKey = keyFromBase(oldSrc.source.baseKey, oldSrc.relPath);
    const oldObj = await c.env.FILES.get(oldKey);
    if (!oldObj) {
      // 记录已失效 (文件被删除), 清掉索引
      await c.env.DB.prepare("DELETE FROM file_hash WHERE user_id = ? AND path = ?").bind(user.id, rec.path).run().catch(() => {});
      return null;
    }
    const realDir = normDirPath(destSrc.relPath);
    const virtualDir = opts.path.endsWith("/") ? opts.path : opts.path + "/";
    let destDir = realDir;
    let respVirtualDir = virtualDir;
    let destName = uploadPathAllowReplace(opts.name || rec.path.split("/").filter(Boolean).pop() || "file");
    if (opts.fullPath) {
      const fp = uploadPathAllowReplace(opts.fullPath).replace(/^\/+/, "").replace(/\/+$/, "");
      const father = fp.includes("/") ? fp.slice(0, fp.lastIndexOf("/") + 1) : "";
      destDir = realDir + father;
      respVirtualDir = virtualDir + father;
    }
    const repeat = opts.repeatParam || (await getUserOption(c.env.DB, user.id, "fileRepeat")) || "replace";
    const exist = await headObject(c, destSrc.source, destDir + destName);
    if (exist) {
      if (repeat === "skip") {
        return await uploadInfoJson(c, respVirtualDir, destName, rec.size || oldObj.size, "0");
      }
      if (repeat === "rename") {
        destName = await uniqueNameInDirSrc(c, destSrc.source, destDir, destName);
      } else {
        await saveFileHistory(c, destSrc.source, destDir + destName, respVirtualDir + destName, user.id);
      }
    }
    const destKey = keyFromBase(destSrc.source.baseKey, destDir + destName);
    await c.env.FILES.put(destKey, oldObj.body, { httpMetadata: oldObj.httpMetadata });
    await addAuditLog(c.env.DB, "upload", user.id, destDir + destName, null, null, `Size: ${oldObj.size} (secPass)`);
    invalidateSpaceUsageByBase(destSrc.source.baseKey);
    return await uploadInfoJson(c, respVirtualDir, destName, oldObj.size, "0");
  } catch {
    return null;
  }
}

explorerApi.post("/upload/fileUpload", async (c) => {
  const user = c.get("currentUser");
  const contentType = c.req.header("Content-Type") || "";

  let path = "/", name = "", size = 0, chunk = 0, chunks = 1, chunkSizeParam = 0;
  let checkType = "", fileInfo = "";
  let fullPath = "", fileSave = "", repeatParam = "";
  let checkHashSimple = "", checkHashMd5 = "";
  let authorizeParam = "", paramMoreRaw = "";
  let paramMoreFlat: Record<string, string> = {};
  let file: File | null = null;

  const isMultipart = contentType.includes("multipart/form-data");
  const isUrlencoded = contentType.includes("application/x-www-form-urlencoded");
  if (!isMultipart && !isUrlencoded) {
    // sendAsBinary 模式: webuploader 将表单参数拼入 URL query, 请求体为文件二进制流
    // (浏览器请求 Content-Type 为文件自身 MIME, 如 text/plain; 而非 application/octet-stream)
    const q = c.req.query();
    path = q.path || "/";
    name = q.name || "";
    size = parseInt(q.size || "0", 10);
    chunk = parseInt(q.chunk || "0", 10);
    chunks = parseInt(q.chunks || "1", 10);
    chunkSizeParam = parseInt(q.chunkSize || "0", 10);
    checkType = q.checkType || "";
    fileInfo = q.fileInfo || "";
    fullPath = q.fullPath || "";
    fileSave = q.fileSave || "";
    repeatParam = q.repeatType || q.fileRepeat || "";
    checkHashSimple = q.checkHashSimple || "";
    checkHashMd5 = q.checkHashMd5 || "";
    authorizeParam = q.authorize || "";
    paramMoreRaw = q.paramMore || "";
    for (const [k, v] of Object.entries(q)) {
      const m = /^paramMore\[(.+?)\]$/.exec(k);
      if (m) paramMoreFlat[m[1]] = String(v);
    }
    if (name) {
      const buf = await c.req.arrayBuffer();
      file = new File([buf], name, { type: q.type || "application/octet-stream" });
    }
  } else {
    // parseBody 同时支持 multipart/form-data 与 application/x-www-form-urlencoded(预检请求)
    const body = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>;
    const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string) : "");
    path = str("path") || "/";
    name = str("name");
    size = parseInt(str("size") || "0", 10);
    chunk = parseInt(str("chunk") || "0", 10);
    chunks = parseInt(str("chunks") || "1", 10);
    chunkSizeParam = parseInt(str("chunkSize") || "0", 10);
    checkType = str("checkType");
    fileInfo = str("fileInfo");
    fullPath = str("fullPath");
    fileSave = str("fileSave");
    repeatParam = str("repeatType") || str("fileRepeat");
    checkHashSimple = str("checkHashSimple");
    checkHashMd5 = str("checkHashMd5");
    authorizeParam = str("authorize");
    paramMoreRaw = str("paramMore");
    for (const [k, v] of Object.entries(body)) {
      const m = /^paramMore\[(.+?)\]$/.exec(k);
      if (m && typeof v === "string") paramMoreFlat[m[1]] = v;
    }
    file = body["file"] instanceof File ? (body["file"] as File) : null;
  }
  // 对齐 001 逻辑: 分片大小不小于文件大小时视为不分片, 避免小文件触发 R2 multipart 最小 5MiB 限制
  if (chunkSizeParam > 0 && size > 0 && chunkSizeParam >= size) chunks = 1;

  // filter/limit::checkUpload - 上传大小限制
  {
    const uploadMax = await gbLimit(c.env.DB, "ignoreFileSize");
    if (size && uploadMax && size > uploadMax) {
      return c.json({ code: false, data: t("explorer.filter.uploadSizeLimit") + sizeFormat(uploadMax) });
    }
  }

  // 001 authorizeCheck: 前端 S3 兼容驱动直传签名请求 (分片签名 / 完成签名)
  if (authorizeParam === "1") {
    const aSrc = await resolveFileSource(c.env, user, path || "/").catch(() => null);
    const aCfg = aSrc && aSrc.ok && !externalIoOf(aSrc.source) ? null : (aSrc && aSrc.ok ? buildS3Config(aSrc.source.ioConfig || {}) : null);
    if (!aSrc || !aSrc.ok || !aCfg) return c.json({ code: false, data: "explorer.error" });
    const pm: Record<string, string> = paramMoreRaw
      ? (() => { try { const o = JSON.parse(paramMoreRaw); return o && typeof o === "object" ? o : {}; } catch { return {}; } })()
      : paramMoreFlat;
    const key = String(pm.key || "");
    // 只允许对本 io baseKey 前缀内的对象签名
    if (!key || !key.startsWith(aSrc.source.baseKey)) return c.json({ code: false, data: "explorer.error" });
    if (pm.partNumber && pm.uploadId) {
      // UploadPart: 返回前端 PUT 分片所需的签名头
      const data = await s3SignedHeaders(aCfg, "PUT", key, { partNumber: String(pm.partNumber), uploadId: String(pm.uploadId) }, "UNSIGNED-PAYLOAD");
      return c.json({ code: true, data });
    }
    if (pm.uploadId) {
      // 完成: ListParts + CompleteMultipartUpload 的签名头 (前端拼 XML POST)
      const [xmlList, headers] = await Promise.all([
        s3ListParts(aCfg, key, String(pm.uploadId)),
        s3SignedHeaders(aCfg, "POST", key, { uploadId: String(pm.uploadId) }, "UNSIGNED-PAYLOAD"),
      ]);
      return c.json({ code: true, data: { ...headers, xmlList } });
    }
    return c.json({ code: false, data: "explorer.error" });
  }

  // 上传预检(秒传/断点续传/直传授权): 001 explorer/upload::fileUploadCheckExist
  // 1) checkChunkArray: 已上传分片的 hashSimple 表, 前端同 hash 分片直接跳过 (断点续传)
  // 2) checkFileHash: 已存在相同 md5 文件的 hash, 前端比对一致后发起 checkType=matchMd5 秒传
  // 3) S3 兼容驱动直传: 返回 presigned 上传凭证 (uploadLinkInfo), 大文件绕过 Worker 中转
  if (checkType) {
    let checkChunkArray: Record<string, string> = {};
    let checkFileHash: { hashSimple: string | null; hashMd5: string | null } = { hashSimple: null, hashMd5: null };
    let hashRec: { hashSimple: string; path: string; size: number } | null = null;
    const preSrc = await resolveFileSource(c.env, user, path).catch(() => null);
    if (preSrc && preSrc.ok) {
      // 001 auth/space: 预检同样需要上传权限与配额校验 (直传成功后后端不再经手文件)
      const upAuth = await requireSourceAuth(c.env, user, preSrc.source, AUTH_UPLOAD, undefined, undefined, preSrc.relPath);
      if (!upAuth.ok) return c.json({ code: false, data: upAuth.error });
      const quota = await checkSpaceQuota(c.env, preSrc.source, size || 0, normDirPath(preSrc.relPath));
      if (!quota.ok) return c.json({ code: false, data: quota.error });
    }
    let uploadLinkInfo: any = false;
    let uploadToKod = true;
    let kodDriverType = "Local";
    if (preSrc && preSrc.ok && !externalIoOf(preSrc.source)) {
      const destDir = normDirPath(preSrc.relPath);
      const destName = uploadPathAllowReplace(name || "");
      if (checkHashSimple && chunks > 1 && destName) {
        const sessionId = await sha256Hex(`${preSrc.source.baseKey}|${destDir}|${destName}|${size}`);
        const tmpPrefix = keyFromBase(preSrc.source.baseKey, `/.upload_tmp/${sessionId}/`);
        checkChunkArray = await readChunkHashMap(c.env.FILES, tmpPrefix);
      }
      if (checkHashMd5) {
        hashRec = await findFileHash(c.env, user.id, checkHashMd5);
        if (hashRec) checkFileHash = { hashSimple: hashRec.hashSimple || null, hashMd5: checkHashMd5 };
      }
    } else if (preSrc && preSrc.ok) {
      // S3 兼容驱动直传授权 (001 IO::uploadLink): 仅 s3/minio 驱动 (前端 x-amz-date 分支)
      const driverLower = String(preSrc.source.driver || "").toLowerCase();
      const aCfg = buildS3Config(preSrc.source.ioConfig || {});
      if (["s3", "minio"].includes(driverLower) && aCfg && size > 0) {
        const destDir = normDirPath(preSrc.relPath);
        let destName = uploadPathAllowReplace(name || "");
        if (fullPath) {
          const fp2 = uploadPathAllowReplace(fullPath).replace(/^\/+/, "").replace(/\/+$/, "");
          const father = fp2.includes("/") ? fp2.slice(0, fp2.lastIndexOf("/") + 1) : "";
          destDir += father;
        }
        if (destName) {
          const key = keyFromBase(preSrc.source.baseKey, destDir + destName);
          // 前端直传分片大小固定 10MB (parseChunkSize)
          const S3_DIRECT_CHUNK = 10 * 1024 * 1024;
          if (size <= S3_DIRECT_CHUNK) {
            // 单文件: 预签名 PUT URL
            const host = await s3PresignPut(aCfg, key);
            uploadLinkInfo = { host, key, driver: driverLower, isThird: 1 };
          } else {
            // 分片: 后端发起 CreateMultipartUpload, 前端按需请求分片签名
            const uploadId = await s3CreateMultipart(aCfg, key);
            uploadLinkInfo = { host: s3ObjectUrl(aCfg, key), key, driver: driverLower, isThird: 1, uploadId };
          }
          if (uploadLinkInfo) {
            uploadToKod = false;
            kodDriverType = String(preSrc.source.driver || driverLower);
          }
        }
      }
    }
    // 秒传落实: 前端 md5 比对一致后再次请求 checkType=matchMd5, 直接复制已有文件
    if (checkType === "matchMd5" && checkHashMd5 && hashRec && preSrc && preSrc.ok) {
      const copied = await fastUploadCopy(c, user, preSrc, hashRec, { path, name, fullPath, repeatParam });
      if (copied !== null) {
        return c.json({ code: true, data: t("explorer.upload.secPassSuccess"), info: copied });
      }
    }
    return c.json({
      code: true,
      data: "success",
      info: {
        checkChunkArray,
        checkFileHash,
        uploadLinkInfo,
        uploadToKod,
        uploadChunkSize: "10",
        kodDriverType,
      },
    });
  }

  if (!file) return c.json({ code: false, data: "No file" });

  const src = await resolveFileSource(c.env, user, path);
  if (!src.ok) return c.json({ code: false, data: src.error });
  const realDir = normDirPath(src.relPath);

  // 001 auth: 上传需 upload 权限
  const upAuth = await requireSourceAuth(c.env, user, src.source, AUTH_UPLOAD, undefined, undefined, src.relPath);
  if (!upAuth.ok) return c.json({ code: false, data: upAuth.error });
  // 001 checkSpace: 部门配额检测 (按文件总大小)
  const quota = await checkSpaceQuota(c.env, src.source, size || file.size, realDir);
  if (!quota.ok) return c.json({ code: false, data: quota.error });

  const virtualDir = path.endsWith("/") ? path : path + "/";
  let destDir = realDir;
  let destName = uploadPathAllowReplace(name || file.name);
  let respVirtualDir = virtualDir;

  // 001 fullPath: 带文件夹上传, 在目标目录下重建父级目录
  if (fullPath) {
    const fp = uploadPathAllowReplace(fullPath).replace(/^\/+/, "").replace(/\/+$/, "");
    const father = fp.includes("/") ? fp.slice(0, fp.lastIndexOf("/") + 1) : "";
    destDir = realDir + father;
    respVirtualDir = virtualDir + father;
  }

  let willOverwrite = false;
  if (fileSave === "1") {
    // 001 fileSave: 保存内容到已存在文件 (编辑器保存), 强制覆盖
    const tsrc = await resolveFileSource(c.env, user, path);
    if (!tsrc.ok) return c.json({ code: false, data: tsrc.error });
    // 001 编辑锁拦截: 他人锁定且未超时禁止覆盖保存
    {
      const lockMeta = await getSourceMeta(c.env.DB, fileSourceID(path));
      const lockVal = String(lockMeta.systemLock ?? "");
      if (lockVal && lockVal !== "0" && lockVal !== String(user.id)) {
        const lockAt = parseInt(String(lockMeta.systemLockTime ?? "0"), 10) || 0;
        const ttlRaw = parseInt(String((await getSetting(c.env.DB, "fileEditLockTimeout")) ?? ""), 10);
        const timeout = Number.isFinite(ttlRaw) && ttlRaw > 0 ? ttlRaw : 1200;
        if (!(lockAt > 0 && nowSec() - lockAt > timeout)) {
          return c.json({ code: false, data: "explorer.fileLockError" });
        }
      }
    }
    const rel = tsrc.relPath.replace(/\/+$/, "");
    const idx = rel.lastIndexOf("/");
    destDir = idx >= 0 ? rel.slice(0, idx + 1) : "/";
    destName = rel.slice(idx + 1);
    respVirtualDir = path.slice(0, path.lastIndexOf("/") + 1);
    willOverwrite = (await headObject(c, src.source, destDir + destName)) !== null;
  } else {
    // 001 同名文件处理: replace(默认覆盖) / rename / skip
    const repeat = repeatParam || (await getUserOption(c.env.DB, user.id, "fileRepeat")) || "replace";
    const exist = await headObject(c, src.source, destDir + destName);
    if (exist) {
      if (repeat === "skip") {
        return c.json({ code: true, data: "skiped", info: await uploadInfoJson(c, respVirtualDir, destName, size || file.size, fileInfo) });
      }
      if (repeat === "rename") {
        destName = await uniqueNameInDirSrc(c, src.source, destDir, destName);
      } else {
        willOverwrite = true;
      }
    }
  }

  const fileName = destName;
  const virtualTargetPath = respVirtualDir + fileName;
  const key = keyFromBase(src.source.baseKey, destDir + fileName);
  const io = ioClientOf(src.source);

  // 001 IO::setContent: 覆盖写入前把旧内容存为历史版本 (分片上传只在真正合并时存一次)
  let historySaved = false;
  const saveHistoryOnce = async () => {
    if (!willOverwrite || historySaved) return;
    historySaved = true;
    await saveFileHistory(c, src.source, destDir + fileName, virtualTargetPath, user.id);
  };

  try {
    // 每个文件的第一个分片(含单分片)到达时顺带清理过期残留分片
    // (上传取消/中断遗留), 防止 R2 堆积"正在上传"的临时对象
    if (chunk === 0) {
      await cleanupStaleUploadTmp(c.env.FILES, src.source.baseKey).catch(() => {});
    }

    if (io) {
      // 外链存储上传: 分片暂存 R2 临时区, 全部到齐后一次性上传 (对象存储需整体 body)
      if (chunks > 1) {
        const sessionId = await sha256Hex(`${src.source.baseKey}|${destDir}|${fileName}|${size}`);
        const tmpPrefix = keyFromBase(src.source.baseKey, `/.upload_tmp/${sessionId}/`);
        const mergedKey = `${tmpPrefix}merged`;
        await c.env.FILES.put(`${tmpPrefix}chunk_${chunk}`, file.stream(), { httpMetadata: { contentType: file.type || getFileMimeType(fileName) } });

        let allPresent = true;
        for (let i = 0; i < chunks; i++) {
          if (!(await c.env.FILES.head(`${tmpPrefix}chunk_${i}`))) {
            allPresent = false;
            break;
          }
        }
        if (!allPresent) return c.json({ code: true, data: `chunk_success_${chunk}` });

        if (!(await c.env.FILES.head(mergedKey))) {
          const parts: Uint8Array[] = [];
          let total = 0;
          for (let i = 0; i < chunks; i++) {
            const o = await c.env.FILES.get(`${tmpPrefix}chunk_${i}`);
            const b = o ? await o.arrayBuffer() : new ArrayBuffer(0);
            const u = new Uint8Array(b);
            parts.push(u);
            total += u.byteLength;
          }
          const merged = new Uint8Array(total);
          let off = 0;
          for (const p of parts) {
            merged.set(p, off);
            off += p.byteLength;
          }
          await saveHistoryOnce();
          const resp = await io.put(key, merged.buffer, file.type || getFileMimeType(fileName));
          if (!resp.ok) throw new Error("外部存储上传失败: " + resp.status);
          await c.env.FILES.put(mergedKey, "1");
        }
        const tmpKeys = await listAllKeys(c.env.FILES, tmpPrefix);
        if (tmpKeys.length > 0) await c.env.FILES.delete(tmpKeys);
      } else {
        const buf = await file.arrayBuffer();
        await saveHistoryOnce();
        const resp = await io.put(key, buf, file.type || getFileMimeType(fileName));
        if (!resp.ok) throw new Error("外部存储上传失败: " + resp.status);
      }
    } else if (chunks > 1) {
      // 分片上传: 每个分片独立暂存为临时对象, 全部到达后按序流式合并,
      // 规避 R2 multipart 每 part 最小 5MiB 的限制(前端默认分片仅 2MB)。
      const sessionId = await sha256Hex(`${src.source.baseKey}|${destDir}|${fileName}|${size}`);
      const tmpPrefix = keyFromBase(src.source.baseKey, `/.upload_tmp/${sessionId}/`);
      const chunkKey = `${tmpPrefix}chunk_${chunk}`;
      const mergedKey = `${tmpPrefix}merged`;

      // 上次会话已完整合并过(merged 存在)才清理, 否则保留在途/残留分片
      // (断点续传语义: 分片并发上传时不得删掉已在途的其他分片)
      if (chunk === 0 && (await c.env.FILES.head(mergedKey))) {
        const staleKeys = await listAllKeys(c.env.FILES, tmpPrefix);
        if (staleKeys.length > 0) await c.env.FILES.delete(staleKeys);
      }

      // 暂存当前分片 (覆盖式, 分片并发/重试时幂等)
      const chunkBuf = new Uint8Array(await file.arrayBuffer());
      await c.env.FILES.put(chunkKey, chunkBuf, { httpMetadata: { contentType: file.type || getFileMimeType(fileName) } });
      // 断点续传: 登记本分片 hashSimple (前端 blockHash 算法一致), 预检 checkChunkArray 返回后可跳过重传
      await c.env.FILES.put(`${tmpPrefix}hash_${chunk}`, hashSimpleBytes(chunkBuf)).catch(() => {});

      // 检查全部分片是否已到齐
      const chunkKeys: string[] = [];
      for (let i = 0; i < chunks; i++) chunkKeys.push(`${tmpPrefix}chunk_${i}`);
      let allPresent = true;
      for (const k of chunkKeys) {
        if (!(await c.env.FILES.head(k))) {
          allPresent = false;
          break;
        }
      }
      if (!allPresent) {
        return c.json({ code: true, data: `chunk_success_${chunk}` });
      }

      // 已合并完成则跳过, 否则按序流式合并写入最终 key
      const mergedObj = await c.env.FILES.head(mergedKey);
      if (!mergedObj) {
        try {
          await saveHistoryOnce();
          await mergeChunks(c.env.FILES, chunkKeys, size, key, { httpMetadata: { contentType: file.type || getFileMimeType(fileName) } });
          await c.env.FILES.put(mergedKey, "1");
        } catch (err) {
          // 并发分片可能同时触发合并; 若已由其他请求完成则视为成功
          if (!(await c.env.FILES.head(mergedKey))) throw err;
        }
      }

      // 清理临时对象 (分片 + merged 标记)
      const tmpKeys = await listAllKeys(c.env.FILES, tmpPrefix);
      if (tmpKeys.length > 0) await c.env.FILES.delete(tmpKeys);
    } else {
      await saveHistoryOnce();
      await c.env.FILES.put(key, file.stream(), { httpMetadata: { contentType: file.type || getFileMimeType(fileName) } });
    }

    if (checkHashMd5) {
      await recordFileHash(c, user, respVirtualDir + fileName, checkHashMd5, checkHashSimple, size || file.size);
    }
    await addAuditLog(c.env.DB, "upload", user.id, destDir + fileName, null, null, `Size: ${size || file.size}`);
    invalidateSpaceUsageByBase(src.source.baseKey);
    return c.json({ code: true, data: "上传成功", info: await uploadInfoJson(c, respVirtualDir, fileName, size || file.size, fileInfo) });
  } catch (err: any) {
    return c.json({ code: false, data: err.message });
  }
});

// pathAllowReplace - 文件名非法字符替换 (复刻 001 explorer/upload::pathAllowReplace)
explorerApi.all("/upload/pathAllowReplace", async (c) => {
  const params = await reqParams(c);
  const path = String(params.path ?? "");
  return c.json({ code: true, data: uploadPathAllowReplace(path) });
});

// fileUploadTemp - 上传获取临时文件 (复刻 001 explorer/upload::fileUploadTemp, 供插件/编辑器使用)
explorerApi.post("/upload/fileUploadTemp", async (c) => {
  const user = c.get("currentUser");
  const contentType = c.req.header("Content-Type") || "";
  let file: File | null = null;
  let name = "";
  if (contentType.includes("multipart/form-data")) {
    const body = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>;
    const f = Object.values(body).find((v) => v instanceof File) as File | undefined;
    if (f) {
      file = f;
      name = f.name;
    }
  }
  if (!file) return c.json({ code: false, data: "No file" });
  const src = await resolveFileSource(c.env, user, "{source:home}/");
  if (!src.ok) return c.json({ code: false, data: src.error });
  const rand = Math.random().toString(36).substring(2, 10);
  const safeName = uploadPathAllowReplace(name || "temp.tmp");
  const rel = `.upload_temp/${rand}_${safeName}`;
  await writeObject(c, src.source, rel, await file.arrayBuffer(), file.type || getFileMimeType(safeName));
  return c.json({ code: true, data: `{source:home}/${rel}` });
});

// serverDownload - 远程 URL 下载到网盘 (复刻 001 explorer/upload::serverDownload)
explorerApi.post("/upload/serverDownload", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const url = String(params.url ?? "");
  const rawPath = String(params.path ?? "");
  if (!url || !rawPath) return c.json({ code: false, data: "download_error_exists" });

  let resp: Response;
  try {
    resp = await fetch(url, { redirect: "follow", headers: { "User-Agent": "MinelibsBox" } });
  } catch {
    return c.json({ code: false, data: "download_error_exists" });
  }
  if (!resp.ok) return c.json({ code: false, data: "download_error_exists" });

  let fileName = String(params.name ?? "").trim();
  if (!fileName) {
    const cd = resp.headers.get("content-disposition") || "";
    const m = cd.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)/i);
    if (m) {
      try { fileName = decodeURIComponent(m[1]); } catch { fileName = m[1]; }
    }
  }
  if (!fileName) {
    try { fileName = decodeURIComponent(new URL(url).pathname.split("/").pop() || ""); } catch { /* keep */ }
  }
  if (!fileName) fileName = "download";
  fileName = uploadPathAllowReplace(fileName);

  const src = await resolveFileSource(c.env, user, rawPath);
  if (!src.ok) return c.json({ code: false, data: src.error });
  const dir = normDirPath(src.relPath);
  const repeat = (await getUserOption(c.env.DB, user.id, "fileRepeat")) || "rename";
  let finalName = fileName;
  const exist = await headObject(c, src.source, dir + finalName);
  if (exist && repeat !== "replace") finalName = await uniqueNameInDirSrc(c, src.source, dir, finalName);

  try {
    const buf = await resp.arrayBuffer();
    const ok = await writeObject(c, src.source, dir + finalName, buf, resp.headers.get("content-type") || getFileMimeType(finalName));
    if (!ok) return c.json({ code: false, data: "explorer.upload.error" });
  } catch (err: any) {
    return c.json({ code: false, data: err.message });
  }
  invalidateSpaceUsageByBase(src.source.baseKey);
  const fullPath = (rawPath.endsWith("/") ? rawPath : rawPath + "/") + finalName;
  return c.json({ code: true, data: "explorer.downloaded", info: fullPath });
});

// ============ explorer/attachment (图片附件上传/关联) ============
const ATTACH_IMAGE_EXT = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico"];
const ATTACH_LOCAL_PREFIX = ["http://127.0.0.1/", "https://127.0.0.1/", "//127.0.0.1/", "http://localhost/", "https://localhost/", "//localhost/"];
const ATTACH_PROXY_DOMAINS = ["douban.com", "doubanio.com", "qq.com"];

function attachRandString(len: number): string {
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  let out = "";
  for (let i = 0; i < len; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

function attachDateTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}`;
}

// 提取虚拟目录 path 中的 {source:...} 与实际相对路径
async function attachResolveHome(c: Context, user: AuthUser) {
  const home = userSource(user);
  if (!home) return { ok: false as const, error: "user.homeDir not set" };
  return { ok: true as const, source: home };
}

// 001 attachment.upload: 图片扩展名白名单; 改名 YmdHi+6随机; 存入 attachmentTemp 临时池
explorerApi.post("/attachment/upload", async (c) => {
  const user = c.get("currentUser");
  const body = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>;
  const file = body["file"] instanceof File ? (body["file"] as File) : null;
  if (!file) return c.json({ code: false, data: "No file" });

  const origName = typeof body["name"] === "string" && body["name"] ? (body["name"] as string) : file.name;
  const ext = origName.includes(".") ? origName.split(".").pop()!.toLowerCase() : "";
  if (!ATTACH_IMAGE_EXT.includes(ext)) return c.json({ code: false, data: "only support image" });

  const homeRes = await attachResolveHome(c, user);
  if (!homeRes.ok) return c.json({ code: false, data: homeRes.error });
  const home = homeRes.source;

  const dir = "attachmentTemp/";
  const fileName = attachDateTime(Date.now()) + attachRandString(6) + "." + ext;
  const relPath = dir + fileName;
  const key = keyFromBase(home.baseKey, relPath);
  const io = ioClientOf(home);

  const upAuth = await requireSourceAuth(c.env, user, home, AUTH_UPLOAD);
  if (!upAuth.ok) return c.json({ code: false, data: upAuth.error });
  const quota = await checkSpaceQuota(c.env, home, file.size, dir);
  if (!quota.ok) return c.json({ code: false, data: quota.error });

  try {
    if (io) {
      const buf = await file.arrayBuffer();
      const resp = await io.put(key, buf, file.type || getFileMimeType(fileName));
      if (!resp.ok) throw new Error("外部存储上传失败: " + resp.status);
    } else {
      await c.env.FILES.put(key, file.stream(), {
        httpMetadata: { contentType: file.type || getFileMimeType(fileName) },
        customMetadata: { uploadTime: String(Date.now()), attach: "1" },
      });
    }
    await addAuditLog(c.env.DB, "upload", user.id, relPath, null, null, `Size: ${file.size}`);
    invalidateSpaceUsageByBase(home.baseKey);
    return c.json({ code: true, data: "上传成功", info: await uploadInfoJson(c, "/attachmentTemp/", fileName, file.size, body["fileInfo"] === "1" ? "1" : "") });
  } catch (err: any) {
    return c.json({ code: false, data: err.message });
  }
});

// 001 attachment.clearCache: 清理超过24h未转移的临时附件
explorerApi.post("/attachment/clearCache", async (c) => {
  const user = c.get("currentUser");
  const homeRes = await attachResolveHome(c, user);
  if (!homeRes.ok) return c.json({ code: true, data: true });
  const home = homeRes.source;
  if (ioClientOf(home)) return c.json({ code: true, data: true });
  const cutoff = Date.now() - 3600 * 24 * 1000;
  const prefix = keyFromBase(home.baseKey, "attachmentTemp/");
  const keys = await listAllKeys(c.env.FILES, prefix);
  let removed = 0;
  for (const k of keys) {
    const obj = await c.env.FILES.head(k);
    const up = parseInt(obj?.customMetadata?.uploadTime || "0", 10);
    if (up && up < cutoff) {
      await c.env.FILES.delete(k);
      removed++;
    }
  }
  return c.json({ code: true, data: true, removed });
});

// 解析内容中的图片; 本地临时附件移动到附件区并记录关联 meta
async function attachLinkTarget(c: Context, id: number, content: string, targetType: string): Promise<{ contentNew: string; moved: string[] }> {
  const moved: string[] = [];
  const imgRe = /<img.*?src=[\'|\"](.*?)[\'|\"].*?[\/]?>/gi;
  const matches: Array<{ html: string; src: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = imgRe.exec(content)) !== null) {
    matches.push({ html: m[0], src: m[1] });
  }
  if (matches.length === 0) return { contentNew: content, moved };
  const homeRes = await attachResolveHome(c, userOf(c));
  if (!homeRes.ok) return { contentNew: content, moved };
  const home = homeRes.source;
  if (ioClientOf(home)) return { contentNew: content, moved };

  const attachPrefix = "attachmentTemp/";
  const storePath = `attachment/${attachDateTime(Date.now()).slice(0, 6)}/`;
  const replaceMap: Record<string, string> = {};
  for (const img of matches) {
    let src = img.src;
    let linkNew = src;
    for (const p of ATTACH_LOCAL_PREFIX) {
      if (src.startsWith(p)) {
        linkNew = src.slice(p.length);
        break;
      }
    }
    const tempIdx = linkNew.indexOf(attachPrefix);
    if (tempIdx >= 0) {
      const rel = linkNew.slice(tempIdx + attachPrefix.length);
      if (rel && !rel.includes("/")) {
        const fromKey = keyFromBase(home.baseKey, attachPrefix + rel);
        const head = await c.env.FILES.head(fromKey);
        if (head) {
          const fileName = rel.split("/").pop() || rel;
          const toKey = keyFromBase(home.baseKey, storePath + fileName);
          const srcObj = await c.env.FILES.get(fromKey);
          if (srcObj) {
            await c.env.FILES.put(toKey, srcObj.body, { httpMetadata: { contentType: srcObj.httpMetadata?.contentType || getFileMimeType(fileName) } });
            await c.env.FILES.delete(fromKey);
            moved.push(toKey);
          }
          const newPath = `{source:home}/${storePath}${fileName}`;
          linkNew = newPath;
        }
      }
    }
    if (linkNew !== img.src) replaceMap[img.html] = img.html.replace(img.src, linkNew);
  }
  let contentNew = content;
  for (const [from, to] of Object.entries(replaceMap)) contentNew = contentNew.split(from).join(to);
  return { contentNew, moved };
}

function userOf(c: Context): AuthUser {
  return c.get("currentUser");
}

// 001 attachment.commentLink: 解析评论内容图片并关联
explorerApi.all("/attachment/commentLink", async (c) => {
  const id = parseInt(String((await c.req.parseBody().catch(() => ({})) as any)?.id ?? c.req.query("id") ?? "0"), 10);
  if (!id) return c.json({ code: false, data: "id required" });
  const rows = await c.env.DB.prepare("SELECT * FROM comment WHERE commentID = ?").bind(id).all();
  const data = (rows.results as any[])[0];
  if (!data) return c.json({ code: true, data: null });
  const r = await attachLinkTarget(c, id, data.content || "", "comment");
  if (r.contentNew !== (data.content || "")) {
    await c.env.DB.prepare("UPDATE comment SET content = ? WHERE commentID = ?").bind(r.contentNew, id).run();
  }
  for (const key of r.moved) {
    await c.env.DB.prepare("INSERT INTO comment_meta (commentID, key, value, createTime) VALUES (?, 'attachment_comment', ?, ?)").bind(id, key, Math.floor(Date.now() / 1000)).run();
  }
  return c.json({ code: true, data: true });
});

// 001 attachment.commentClear: 删除评论关联附件
explorerApi.all("/attachment/commentClear", async (c) => {
  const id = parseInt(String((await c.req.parseBody().catch(() => ({})) as any)?.id ?? c.req.query("id") ?? "0"), 10);
  await attachClearTarget(c, id, "comment");
  return c.json({ code: true, data: true });
});

// 001 attachment.noticeLink: 解析公告内容图片并关联
explorerApi.all("/attachment/noticeLink", async (c) => {
  const id = parseInt(String((await c.req.parseBody().catch(() => ({})) as any)?.id ?? c.req.query("id") ?? "0"), 10);
  if (!id) return c.json({ code: false, data: "id required" });
  const rows = await c.env.DB.prepare("SELECT * FROM notice WHERE id = ?").bind(id).all();
  const data = (rows.results as any[])[0];
  if (!data) return c.json({ code: true, data: null });
  const r = await attachLinkTarget(c, id, data.content || "", "notice");
  if (r.contentNew !== (data.content || "")) {
    await c.env.DB.prepare("UPDATE notice SET content = ? WHERE id = ?").bind(r.contentNew, id).run();
  }
  for (const key of r.moved) {
    await c.env.DB.prepare("INSERT INTO comment_meta (commentID, key, value, createTime) VALUES (?, 'attachment_notice', ?, ?)").bind(id, key, Math.floor(Date.now() / 1000)).run();
  }
  return c.json({ code: true, data: true });
});

// 001 attachment.noticeClear: 删除公告关联附件
explorerApi.all("/attachment/noticeClear", async (c) => {
  const id = parseInt(String((await c.req.parseBody().catch(() => ({})) as any)?.id ?? c.req.query("id") ?? "0"), 10);
  await attachClearTarget(c, id, "notice");
  return c.json({ code: true, data: true });
});

async function attachClearTarget(c: Context, id: number, targetType: string): Promise<void> {
  const metaKey = "attachment_" + targetType;
  const user = userOf(c);
  const homeRes = await attachResolveHome(c, user);
  const rows = await c.env.DB.prepare("SELECT value FROM comment_meta WHERE key = ? AND value IN (SELECT value FROM comment_meta WHERE key = ? AND commentID = ?)").bind(metaKey, metaKey, id).all();
  for (const row of rows.results as any[]) {
    const key = row.value as string;
    if (homeRes.ok && key.startsWith(keyFromBase(homeRes.source.baseKey, "/"))) {
      await c.env.FILES.delete(key).catch(() => {});
    }
    await c.env.DB.prepare("DELETE FROM comment_meta WHERE key = ? AND value = ?").bind(metaKey, key).run();
  }
}

// legacy download / fileProxy / image routes (kept for compatibility)
explorerApi.all("/download", (c) => fileOutHandler(c, "attachment"));
explorerApi.all("/fileProxy", (c) => fileOutHandler(c, "inline"));
explorerApi.all("/image", (c) => fileOutHandler(c, "inline"));

// ============ lightApp (轻应用) ============

/** Seed built-in light apps when the table is empty (mirrors 001 initApp). */
async function seedLightAppsIfEmpty(db: D1Database) {
  const row = await db.prepare("SELECT COUNT(*) AS c FROM light_app").first<{ c: number }>();
  if ((row?.c ?? 0) > 0) return;
  for (const app of BUILTIN_LIGHT_APPS) {
    await addLightApp(db, app);
  }
}

/**
 * Parse the front-end light app form payload into the stored structure.
 * Front end submits a flat object: { name, group, desc, type, value, icon, openType, width, height, resize, simple, ... }
 * Stored structure nests everything except name/group/desc into content: { type, value, icon, options }.
 */
function parseLightAppData(raw: unknown): LightAppItem | null {
  if (typeof raw !== "string" || !raw) return null;
  let d: any;
  try {
    d = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!d || typeof d !== "object" || Array.isArray(d) || !d.name) return null;
  // 前端实际提交的是嵌套结构 { name, group, desc, content: { type, value, icon, options } }
  // （见 static main.js parseData: t.content = _.pick(e, "type","value","icon")）；
  // 这里展平 content 到顶层，兼容扁平结构与嵌套结构两种格式，避免 value/icon 丢失。
  const content = d.content && typeof d.content === "object" ? d.content : {};
  const flat = { ...d, ...content };
  const options: Record<string, any> = {};
  const skip = new Set(["name", "group", "desc", "type", "value", "icon", "content", "options"]);
  for (const [k, v] of Object.entries(flat)) {
    if (!skip.has(k)) options[k] = v;
  }
  if (content.options && typeof content.options === "object") {
    Object.assign(options, content.options);
  }
  return {
    name: String(flat.name),
    group: typeof flat.group === "string" && flat.group ? flat.group : "tools",
    desc: typeof flat.desc === "string" ? flat.desc : "",
    content: {
      type: typeof flat.type === "string" ? flat.type : "url",
      value: typeof flat.value === "string" ? flat.value : "",
      icon: typeof flat.icon === "string" ? flat.icon : "",
      options,
    },
  };
}

explorerApi.all("/lightApp/get", async (c) => {
  const params = await reqParams(c);
  const group = typeof params.group === "string" && params.group ? params.group : "all";
  await seedLightAppsIfEmpty(c.env.DB);
  const list = await getLightApps(c.env.DB, group);
  return c.json({ code: true, data: list });
});

explorerApi.all("/lightApp/add", async (c) => {
  const params = await reqParams(c);
  const app = parseLightAppData(params.data);
  if (!app) return c.json({ code: false, data: "explorer.error" });
  const id = await addLightApp(c.env.DB, app);
  if (!id) return c.json({ code: false, data: "explorer.repeatError" });
  return c.json({ code: true, data: t("explorer.success") });
});

explorerApi.all("/lightApp/edit", async (c) => {
  const params = await reqParams(c);
  const beforeName = typeof params.beforeName === "string" && params.beforeName
    ? params.beforeName
    : typeof params.name === "string" ? params.name : "";
  const app = parseLightAppData(params.data);
  if (!app || !beforeName) return c.json({ code: false, data: "explorer.error" });
  const dup = await c.env.DB.prepare("SELECT id FROM light_app WHERE name = ? AND name != ?").bind(app.name, beforeName).first();
  if (dup) return c.json({ code: false, data: "explorer.repeatError" });
  const updated = await updateLightApp(c.env.DB, beforeName, app);
  if (!updated) return c.json({ code: false, data: "common.notExists" });
  return c.json({ code: true, data: t("explorer.success") });
});

explorerApi.all("/lightApp/del", async (c) => {
  const params = await reqParams(c);
  const name = typeof params.name === "string" ? params.name : "";
  if (!name) return c.json({ code: false, data: "explorer.error" });
  const removed = await removeLightApp(c.env.DB, name);
  if (!removed) return c.json({ code: false, data: "common.notExists" });
  return c.json({ code: true, data: t("explorer.success") });
});

/** Base64-encode an ArrayBuffer (Worker-safe). */
function encodeBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

explorerApi.all("/lightApp/getUrlContent", async (c) => {
  const params = await reqParams(c);
  const url = typeof params.url === "string" ? params.url : "";
  if (!/^https?:\/\//i.test(url)) return c.json({ code: false, data: {} });
  try {
    const res = await fetch(url, { redirect: "follow" });
    const header: Record<string, string> = {};
    res.headers.forEach((v, k) => { header[k] = v; });
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    const headerAll = { all: header };
    if (ct.includes("text/html")) {
      const html = await res.text();
      return c.json({ code: true, data: { html, header: headerAll } });
    }
    if (ct.includes("image")) {
      const buf = await res.arrayBuffer();
      return c.json({ code: true, data: { content: encodeBase64(buf), isBase64: true, header: headerAll } });
    }
    return c.json({ code: true, data: { header: headerAll } });
  } catch {
    return c.json({ code: false, data: {} });
  }
});

// ============ fav (favorites) ============

async function favParams(c: AppContext): Promise<any> {
  return reqParams(c);
}

explorerApi.all("/fav/get", async (c) => {
  const user = c.get("currentUser");
  const list = await getFavorites(c.env.DB, user.id);

  const items: any[] = [];
  for (const item of list as any[]) {
    const path = item.path;
    const name = item.name;
    const isFolder = item.type === "folder" || path.endsWith("/");

    let info: any = {
      name,
      path,
      type: item.type === "file" ? "file" : "folder",
      modifyTime: toUnix(item.modifyTime),
      createTime: toUnix(item.createTime),
      isFolder: isFolder,
    };
    info.sourceInfo = { isFav: 1, favName: name, favID: item.id };

    const src = await resolveFileSource(c.env, user, path);
    let key: string | null = null;
    if (src.ok) key = keyFromBase(src.source.baseKey, src.relPath);
    if (!key || !src.ok) {
      info.exists = false;
      items.push(info);
      continue;
    }
    if (isFolder) {
      const prefix = key.endsWith("/") ? key : key + "/";
      const io = ioClientOf(src.source);
      if (io) {
        const listed = await io.list(prefix);
        if (listed.folders.length === 0 && listed.files.length === 0) info.exists = false;
      } else {
        const listed = await c.env.FILES.list({ prefix, limit: 1 });
        if (listed.objects.length === 0 && (listed.delimitedPrefixes?.length ?? 0) === 0) {
          info.exists = false;
        }
      }
    } else {
      const obj = await headObject(c, src.source, src.relPath);
      if (!obj) {
        info.exists = false;
      } else {
        info.type = "file";
        info.size = obj.size;
        info.ext = name.includes(".") ? name.split(".").pop()?.toLowerCase() || "" : "";
      }
    }
    items.push(info);
  }

  return c.json({ code: true, data: items });
});

explorerApi.all("/fav/add", async (c) => {
  const user = c.get("currentUser");
  const body = await favParams(c);
  const path = body.path;
  const name = body.name;
  const favType = body.type || "folder";

  if (!path || !name) return c.json({ code: false, data: "参数错误" });

  const list = await getFavorites(c.env.DB, user.id);
  if (list.length > 1000) return c.json({ code: false, data: "数量已达上限" });
  for (const item of list as any[]) {
    if (item.path === path) return c.json({ code: false, data: "该路径已收藏" });
  }

  await addFavorite(c.env.DB, user.id, path, name, favType);
  await addAuditLog(c.env.DB, "fav.add", user.id, path, null, null, name);
  return c.json({ code: true, data: "添加收藏成功" });
});

explorerApi.all("/fav/del", async (c) => {
  const user = c.get("currentUser");
  const body = await favParams(c);
  const name = body.name;
  if (!name) return c.json({ code: false, data: "参数错误" });

  await removeFavoriteByName(c.env.DB, user.id, name);
  await addAuditLog(c.env.DB, "fav.del", user.id, null, null, null, name);
  return c.json({ code: true, data: "取消收藏成功" });
});

explorerApi.all("/fav/rename", async (c) => {
  const user = c.get("currentUser");
  const body = await favParams(c);
  const name = body.name;
  const newName = body.newName;
  if (!name || !newName) return c.json({ code: false, data: "参数错误" });

  const list = await getFavorites(c.env.DB, user.id);
  for (const item of list as any[]) {
    if (item.name === newName && item.name !== name) return c.json({ code: false, data: "名称已存在" });
  }

  await renameFavorite(c.env.DB, user.id, name, newName);
  return c.json({ code: true, data: body.path || false });
});

explorerApi.all("/fav/moveTop", async (c) => {
  const user = c.get("currentUser");
  const body = await favParams(c);
  const name = body.name;
  if (!name) return c.json({ code: false, data: "参数错误" });

  await favMoveTop(c.env.DB, user.id, name);
  return c.json({ code: true, data: "success" });
});

explorerApi.all("/fav/moveBottom", async (c) => {
  const user = c.get("currentUser");
  const body = await favParams(c);
  const name = body.name;
  if (!name) return c.json({ code: false, data: "参数错误" });

  await favMoveBottom(c.env.DB, user.id, name);
  return c.json({ code: true, data: "success" });
});

explorerApi.all("/fav/resetSort", async (c) => {
  const user = c.get("currentUser");
  const body = await favParams(c);
  const favList = body.favList;
  if (!favList) return c.json({ code: false, data: "参数错误" });

  const idArray = String(favList).split(",").filter(Boolean);
  if (idArray.length === 0) return c.json({ code: false, data: "参数错误" });

  await favResetSort(c.env.DB, user.id, idArray);
  return c.json({ code: true, data: "success" });
});

// ============ tag (个人标签) ============

/** 解析 tag/files 请求体（POST 或 GET，含 __*@*__ 逗号转义）。 */
async function tagParams(c: AppContext): Promise<Record<string, any>> {
  return reqParams(c);
}

function parseTagFiles(raw: any): string[] {
  const s = String(raw || "").replace(/__\*@\*__/g, ",");
  return s.split(",").map((x) => x.trim()).filter(Boolean);
}

explorerApi.all("/tag/get", async (c) => {
  const user = c.get("currentUser");
  const list = await getUserTags(c.env.DB, user.id);
  return c.json({ code: true, data: list });
});

explorerApi.all("/tag/add", async (c) => {
  const user = c.get("currentUser");
  const body = await tagParams(c);
  const name = String(body.name || "").trim();
  const style = String(body.style || "label-grey-normal");
  if (!name) return c.json({ code: false, data: "参数错误" });
  const id = await addTag(c.env.DB, user.id, name, style);
  if (id === null) return c.json({ code: false, data: "标签已存在" });
  const list = await getUserTags(c.env.DB, user.id);
  return c.json({ code: true, data: "success", info: list });
});

explorerApi.all("/tag/edit", async (c) => {
  const user = c.get("currentUser");
  const body = await tagParams(c);
  const tagID = parseInt(String(body.tagID ?? ""), 10);
  if (!Number.isInteger(tagID) || tagID <= 0) return c.json({ code: false, data: "参数错误" });
  const data: { name?: string; style?: string } = {};
  if (body.name !== undefined && body.name !== null && String(body.name).trim() !== "") data.name = String(body.name).trim();
  if (body.style !== undefined && body.style !== null) data.style = String(body.style);
  await editTag(c.env.DB, user.id, tagID, data);
  const list = await getUserTags(c.env.DB, user.id);
  return c.json({ code: true, data: "success", info: list });
});

explorerApi.all("/tag/remove", async (c) => {
  const user = c.get("currentUser");
  const body = await tagParams(c);
  const tagID = parseInt(String(body.tagID ?? ""), 10);
  if (!Number.isInteger(tagID) || tagID <= 0) return c.json({ code: false, data: "参数错误" });
  await removeTag(c.env.DB, user.id, tagID);
  const list = await getUserTags(c.env.DB, user.id);
  return c.json({ code: true, data: "success", info: list });
});

explorerApi.all("/tag/moveTop", async (c) => {
  const user = c.get("currentUser");
  const body = await tagParams(c);
  const tagID = parseInt(String(body.tagID ?? ""), 10);
  if (!Number.isInteger(tagID) || tagID <= 0) return c.json({ code: false, data: "参数错误" });
  await tagMoveTop(c.env.DB, user.id, tagID);
  const list = await getUserTags(c.env.DB, user.id);
  return c.json({ code: true, data: "success", info: list });
});

explorerApi.all("/tag/moveBottom", async (c) => {
  const user = c.get("currentUser");
  const body = await tagParams(c);
  const tagID = parseInt(String(body.tagID ?? ""), 10);
  if (!Number.isInteger(tagID) || tagID <= 0) return c.json({ code: false, data: "参数错误" });
  await tagMoveBottom(c.env.DB, user.id, tagID);
  const list = await getUserTags(c.env.DB, user.id);
  return c.json({ code: true, data: "success", info: list });
});

explorerApi.all("/tag/resetSort", async (c) => {
  const user = c.get("currentUser");
  const body = await tagParams(c);
  const idArray = String(body.tagList || "").split(",").map((x: string) => x.trim()).filter(Boolean);
  if (idArray.length === 0) return c.json({ code: false, data: "参数错误" });
  await tagResetSort(c.env.DB, user.id, idArray);
  const list = await getUserTags(c.env.DB, user.id);
  return c.json({ code: true, data: "success", info: list });
});

explorerApi.all("/tag/filesAddToTag", async (c) => {
  const user = c.get("currentUser");
  const body = await tagParams(c);
  const tagID = parseInt(String(body.tagID ?? ""), 10);
  const files = parseTagFiles(body.files);
  if (!Number.isInteger(tagID) || tagID <= 0 || files.length === 0) return c.json({ code: false, data: "参数错误" });
  // 保险箱内容不支持添加标签 (001 listSafe.authCheckAllow)
  if (files.some((f) => f.startsWith("{block:safe}"))) return c.json({ code: false, data: "explorer.pathNotSupport" });
  const numericIds: number[] = [];
  const plain: string[] = [];
  for (const f of files) {
    if (/^\d+$/.test(f)) numericIds.push(parseInt(f, 10));
    else plain.push(f);
  }
  const map = numericIds.length > 0 ? await mapSourceIDToPaths(c.env, user, numericIds) : new Map<number, string>();
  const resolved = plain.concat(numericIds.map((n) => map.get(n)).filter((p): p is string => !!p));
  await tagAddSources(c.env.DB, user.id, tagID, resolved);
  return c.json({ code: true, data: "success" });
});

explorerApi.all("/tag/filesRemoveFromTag", async (c) => {
  const user = c.get("currentUser");
  const body = await tagParams(c);
  const tagID = parseInt(String(body.tagID ?? ""), 10);
  const files = parseTagFiles(body.files);
  if (!Number.isInteger(tagID) || tagID <= 0 || files.length === 0) return c.json({ code: false, data: "参数错误" });
  const numericIds: number[] = [];
  const plain: string[] = [];
  for (const f of files) {
    if (/^\d+$/.test(f)) numericIds.push(parseInt(f, 10));
    else plain.push(f);
  }
  const map = numericIds.length > 0 ? await mapSourceIDToPaths(c.env, user, numericIds) : new Map<number, string>();
  // 删除时同时按真实 path 与原始 sourceID 处理，兼容历史脏数据（path 被写成 sourceID）
  const resolved = plain.concat(numericIds.map((n) => map.get(n) || String(n)));
  await tagRemoveSources(c.env.DB, user.id, tagID, resolved);
  return c.json({ code: true, data: "success" });
});

// ============ explorer/shareOut (站间联合分享, 匿名) ============
// 挂载于独立 /shareOut 前缀(见 api.ts), 规避 /explorer 下 authRequired 前缀传播

export { explorerApi };
