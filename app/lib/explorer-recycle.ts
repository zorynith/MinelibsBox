/**
 * Explorer 回收站辅助。
 */
import { getUserOption, setUserOption } from "./db";
import { keyFromBase } from "./r2";
import { resolveFileSource } from "./source";
import type { SourceRef } from "./source";
import { fileSourceID, kodFileType, uniqueNameInDir } from "./explorer-fs";
import { nowSec, toUnix } from "./time";
import { movePathSafe } from "./explorer-fileops";
import type { AppContext, Vars } from "./explorer-path";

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

export async function writeRecycleList(db: D1Database, userId: number, list: RecycleMap, enforceLimit = true) {
  const json = JSON.stringify(list);
  if (enforceLimit && json.length > 1024 * 1024) throw new Error("explorer.recycleClearForce");
  await setUserOption(db, userId, "recycleList", json, "recycle");
}

export function recycleRootVPath(source: SourceRef): string {
  return `{source:${source.sourceId}}/${RECYCLE_FOLDER}/`;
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

export function findRecycleEntry(list: RecycleMap, path: string): string | null {
  const p = (path || "").replace(/\/+$/, "");
  for (const [rv, ov] of Object.entries(list)) {
    if (rv.replace(/\/+$/, "") === p || ov.replace(/\/+$/, "") === p) return rv;
  }
  return null;
}
