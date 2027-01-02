/**
 * Explorer 路径解析、列表项构造与跨源复制等基础辅助。
 */
import type { AuthUser } from "./auth";
import { deleteDirectory, keyFromBase } from "./r2";
import { toRealPath } from "./source";
import type { SourceRef } from "./source";
import { getSetting } from "./db";
import { ioClientOf } from "./io";
import { t } from "./i18n";
import { nowSec, toUnix } from "./time";
import { displayPath, fileSourceID, kodFileType, listAllKeys, readObjectBytes, writeObject } from "./explorer-fs";

export type Vars = { currentUser: AuthUser };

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

export function rootName(_user: Vars["currentUser"]): string {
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
