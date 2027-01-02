/**
 * Admin 异常数据修复核心逻辑 (存储枚举、回收站/分享/文件修复辅助)。
 * 路由层 repair-api.ts 仅保留鉴权、HTTP 输出与路由分发。
 */
import { getIoSourceList, getUserOption, setUserOption } from "./db";
import { deleteDirectory, keyFromBase } from "./r2";
import { ioClientOf, type IoClient } from "./io";
import { resolveFileSource, pathSourceID, type SourceRef } from "./source";
import { resolveShareSource } from "./share";
import type { AuthUser } from "./auth";

export type RepairUser = { id: number; username: string; role: string };

// ============ 存储枚举 ============

export type BaseRef = { base: string; io: IoClient | null; vpath: string };

/**
 * 所有可存放文件数据的存储根: 用户个人空间 + 部门空间 + 私密保险箱 + io_source 挂载。
 * vpath 为该存储根对应的虚拟路径前缀, 用于把对象 key 还原成 sourceID(路径 hash)。
 */
export async function storageBases(env: Env, users?: RepairUser[]): Promise<BaseRef[]> {
  const list: BaseRef[] = [];
  const rows = users ?? ((await env.DB.prepare("SELECT id, username, role FROM users").all()) as any).results as RepairUser[];
  for (const u of rows) {
    list.push({ base: `${u.username}/`, io: null, vpath: "{source:home}/" });
    // 001 私密保险箱: 独立前缀 __safe__/<userID>/, 虚拟路径 {block:safe}/
    list.push({ base: `__safe__/${u.id}/`, io: null, vpath: "{block:safe}/" });
  }
  // 001 部门空间: __group__/<groupID>/, 虚拟路径 {source:<groupID>}/
  const groups = (await env.DB.prepare("SELECT id FROM groups").all().catch(() => ({ results: [] }))) as unknown as {
    results: { id: number }[];
  };
  for (const g of groups.results || []) {
    list.push({ base: `__group__/${g.id}/`, io: null, vpath: `{source:${g.id}}/` });
  }
  for (const s of await getIoSourceList(env.DB)) {
    let config: Record<string, any> = {};
    try {
      config = JSON.parse(String(s.config || "{}"));
    } catch {
      config = {};
    }
    const base = String(config.basePath || "").replace(/^\/+|\/+$/g, "");
    const prefix = base ? base + "/" : "";
    const source: SourceRef = {
      sourceId: String(s.id),
      type: "io",
      baseKey: prefix,
      targetID: Number(s.id),
      displayName: String(s.name || ""),
      driver: String(s.driver || ""),
      ioConfig: config,
      system: parseInt(String(s.system ?? "0"), 10),
    };
    list.push({ base: prefix, io: ioClientOf(source), vpath: `{io:${s.id}}/` });
  }
  return list;
}

/** 遍历全部存储根, 把 target 里的 sourceID(路径 hash) 反查为虚拟路径。 */
export async function findPathsBySourceIDs(
  env: Env,
  targets: Set<number>,
  cap = 200_000
): Promise<{ hits: { vpath: string; baseKey: string; io: IoClient | null }[]; truncated: boolean }> {
  const hits: { vpath: string; baseKey: string; io: IoClient | null }[] = [];
  let seen = 0;
  let truncated = false;
  const bases = await storageBases(env);

  const matched = (vpath: string) => targets.has(pathSourceID(vpath));
  const collect = (base: BaseRef, rel: string) => {
    if (!rel || rel.endsWith("/")) return; // 目录由下面的祖先推导覆盖
    const vpath = base.vpath + rel;
    if (matched(vpath)) hits.push({ vpath, baseKey: base.base, io: base.io });
    const parts = rel.split("/").filter(Boolean);
    for (let i = 1; i < parts.length; i++) {
      const dir = base.vpath + parts.slice(0, i).join("/") + "/";
      if (matched(dir)) hits.push({ vpath: dir, baseKey: base.base, io: base.io });
    }
  };

  for (const b of bases) {
    if (b.io) {
      const all = await b.io.listAll(b.base).catch(() => [] as { key: string; size: number }[]);
      for (const o of all) {
        seen++;
        collect(b, o.key.slice(b.base.length));
        if (seen > cap) {
          truncated = true;
          break;
        }
      }
    } else {
      let cursor: string | undefined;
      do {
        const batch = await env.FILES.list({ prefix: b.base, cursor, limit: 1000 });
        for (const o of batch.objects) {
          seen++;
          collect(b, o.key.slice(b.base.length));
          if (seen > cap) {
            truncated = true;
            break;
          }
        }
        if (truncated) break;
        cursor = batch.truncated ? batch.cursor : undefined;
      } while (cursor);
    }
    if (truncated) break;
  }
  return { hits, truncated };
}

/** 历史版本 fileKey 为相对 key, 在任一存储根下存在即保留。 */
export async function historyFileKeyExists(env: Env, bases: BaseRef[], fileKey: string): Promise<boolean> {
  if (!fileKey) return false;
  for (const b of bases) {
    const key = b.base + fileKey.replace(/^\/+/, "");
    if (b.io) {
      const head = await b.io.head(key).catch(() => null);
      if (head) return true;
    } else {
      const head = await env.FILES.head(key).catch(() => null);
      if (head) return true;
    }
  }
  return false;
}

/** 删除虚拟路径对应的实体 (文件或目录前缀)。 */
export async function deleteVPath(env: Env, baseKey: string, io: IoClient | null, relPath: string): Promise<void> {
  const key = keyFromBase(baseKey, relPath);
  if (relPath.endsWith("/")) {
    const prefix = key.endsWith("/") ? key : key + "/";
    if (io) await io.deleteDir(prefix);
    else await deleteDirectory(env.FILES, prefix);
    return;
  }
  if (io) await io.delete(key);
  else await env.FILES.delete(key);
}

/** 文件实体是否存在 (只判断文件, 目录由调用方决定是否跳过)。 */
export async function fileExists(env: Env, baseKey: string, io: IoClient | null, relPath: string): Promise<boolean> {
  const key = keyFromBase(baseKey, relPath);
  if (io) return !!(await io.head(key).catch(() => null));
  return !!(await env.FILES.head(key).catch(() => null));
}

// ============ resetShareTo - share_to 中 share 不存在的记录清理 ============

export async function resetShareTo(db: D1Database, pathPrefix?: string): Promise<number> {
  if (pathPrefix) {
    // 001 pathWhere(shareTo): 仅处理该目录下 share 的记录; share 存在则不会删除, 结果与无 path 时该范围内一致。
    return 0;
  }
  const res = await db.prepare("DELETE FROM share_to WHERE shareID NOT IN (SELECT shareID FROM share)").run();
  return res.meta.changes ?? 0;
}

// ============ resetShare - 分享源在 R2/外部存储已不存在的分享清理 ============

/**
 * 001 中 share.sourceID 为 '0' 表示 io/物理路径分享 (不参与 source 存在性校验);
 * 个人空间/部门分享存真实 sourceID。早期数据一律写成 '0', 这里对无虚拟前缀的
 * 个人空间路径补算 sourceID, 使其与 001 判定口径一致。
 */
export function effectiveShareSourceID(share: { sourceID: string; sourcePath: string }): string {
  const sid = String(share.sourceID || "0");
  if (sid !== "0") return sid;
  const path = share.sourcePath || "";
  if (!path.startsWith("/") || path.includes("{")) return "0";
  return String(pathSourceID("{source:home}" + path));
}

export type ShareRowFull = import("../lib/share").ShareRow & { username: string; ownerID: number; ownerRole: string };

export async function resetShare(env: Env, pathPrefix?: string): Promise<{ share: number; shareTo: number }> {
  const rows = (await env.DB.prepare(
    "SELECT s.*, u.username, u.id AS ownerID, u.role AS ownerRole FROM share s JOIN users u ON u.id = s.userID"
  ).all()) as unknown as { results: ShareRowFull[] };
  const removedIds: number[] = [];
  for (const share of rows.results) {
    // 001: sourceID == '0' (io/URL 分享) 不处理
    if (effectiveShareSourceID(share) === "0") continue;
    if (pathPrefix && !(share.sourcePath === pathPrefix || share.sourcePath.startsWith(pathPrefix.endsWith("/") ? pathPrefix : pathPrefix + "/"))) continue;
    const source = await resolveShareSource(
      env,
      { id: share.ownerID, username: share.username, role: share.ownerRole } as AuthUser,
      share
    );
    if (!source) removedIds.push(share.shareID);
  }
  let shareToNum = 0;
  for (let i = 0; i < removedIds.length; i += 500) {
    const chunk = removedIds.slice(i, i + 500);
    const ph = chunk.map(() => "?").join(",");
    const r = await env.DB.prepare(`DELETE FROM share_to WHERE shareID IN (${ph})`).bind(...chunk).run();
    shareToNum += r.meta.changes ?? 0;
  }
  for (let i = 0; i < removedIds.length; i += 500) {
    const chunk = removedIds.slice(i, i + 500);
    const ph = chunk.map(() => "?").join(",");
    await env.DB.prepare(`DELETE FROM share WHERE shareID IN (${ph})`).bind(...chunk).run();
  }
  return { share: removedIds.length, shareTo: shareToNum };
}

// ============ resetSourceHistory - 历史版本不存在的数据清理 ============

export async function resetSourceHistory(env: Env, bases: BaseRef[], pathPrefix?: string): Promise<number> {
  const rows = (await env.DB.prepare("SELECT id, path, fileKey FROM source_history").all()) as unknown as {
    results: { id: number; path: string; fileKey: string }[];
  };
  let removed = 0;
  for (const row of rows.results) {
    if (pathPrefix && !(row.path === pathPrefix || row.path.startsWith(pathPrefix.endsWith("/") ? pathPrefix : pathPrefix + "/"))) continue;
    if (await historyFileKeyExists(env, bases, row.fileKey)) continue;
    await env.DB.prepare("DELETE FROM source_history WHERE id = ?").bind(row.id).run();
    removed++;
  }
  return removed;
}

// ============ 回收站 ============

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
  await setUserOption(db, userId, "recycleList", JSON.stringify(list), "recycle");
}

export async function usersById(env: Env): Promise<Map<number, RepairUser>> {
  const rows = (await env.DB.prepare("SELECT id, username, role FROM users").all()) as unknown as { results: RepairUser[] };
  const map = new Map<number, RepairUser>();
  for (const u of rows.results) map.set(u.id, u);
  return map;
}

export async function recycleEntryTime(env: Env, user: RepairUser, vpath: string): Promise<number> {
  const src = await resolveFileSource(env, user as unknown as AuthUser, vpath);
  if (!src.ok) return 0;
  const io = ioClientOf(src.source);
  const key = keyFromBase(src.source.baseKey, src.relPath);
  if (vpath.endsWith("/")) {
    if (io) return 0;
    let max = 0;
    let cursor: string | undefined;
    do {
      const batch = await env.FILES.list({ prefix: key.endsWith("/") ? key : key + "/", cursor });
      for (const o of batch.objects) max = Math.max(max, o.uploaded.getTime());
      cursor = batch.truncated ? batch.cursor : undefined;
    } while (cursor);
    return max;
  }
  if (io) {
    const head = await io.head(key).catch(() => null);
    if (!head) return 0;
    const ms = new Date(head.lastModified).getTime();
    return Number.isNaN(ms) ? 0 : ms;
  }
  const head = await env.FILES.head(key).catch(() => null);
  return head ? head.uploaded.getTime() : 0;
}

/** 删除回收站条目对应的实体, 返回删除的条目数。 */
export async function removeRecycleEntries(env: Env, user: RepairUser, vpaths: string[]): Promise<number> {
  let removed = 0;
  for (const vpath of vpaths) {
    const src = await resolveFileSource(env, user as unknown as AuthUser, vpath);
    if (src.ok) {
      await deleteVPath(env, src.source.baseKey, ioClientOf(src.source), src.relPath).catch(() => undefined);
    }
    removed++;
  }
  return removed;
}

/** 清理用户回收站 (可选时间阈值/条目数量阈值), 返回清理条目数。 */
export async function clearRecycleForUser(env: Env, user: RepairUser, days: number, userLimit: number): Promise<number> {
  const list = await readRecycleList(env.DB, user.id);
  const keys = Object.keys(list);
  if (keys.length === 0) return 0;
  if (userLimit && keys.length <= userLimit) return 0;

  const threshold = days > 0 ? recycleThreshold(days) : 0;
  const targets: string[] = [];
  for (const vpath of keys) {
    if (!days) {
      targets.push(vpath);
      continue;
    }
    const t = await recycleEntryTime(env, user, vpath);
    if (t > 0 && t <= threshold) targets.push(vpath);
  }
  if (targets.length === 0) return 0;

  const removed = await removeRecycleEntries(env, user, targets);
  for (const vpath of targets) delete list[vpath];
  await writeRecycleList(env.DB, user.id, list);
  return removed;
}

/** 001 getRecycleList: N天前删除的截止时间 (当天 23:59:59, 时区 UTC+8)。 */
export function recycleThreshold(days: number): number {
  const d = new Date(Date.now() + 8 * 3600_000);
  d.setUTCDate(d.getUTCDate() - days);
  d.setUTCHours(23, 59, 59, 999);
  return d.getTime() - 8 * 3600_000;
}

// ============ clearEmptyFile - 清理空文件 (001 Model('File')->clearEmpty(0)) ============

export async function clearEmptyFiles(env: Env, bases: BaseRef[]): Promise<number> {
  let removed = 0;
  // R2 全量一次扫描 (用户个人空间与系统存储都在同一 bucket)
  let cursor: string | undefined;
  do {
    const batch = await env.FILES.list({ cursor });
    for (const o of batch.objects) {
      if (o.size !== 0 || o.key.endsWith("/") || o.key.endsWith(".keep")) continue;
      await env.FILES.delete(o.key);
      removed++;
    }
    cursor = batch.truncated ? batch.cursor : undefined;
  } while (cursor);
  // 外部存储挂载
  for (const b of bases) {
    if (!b.io) continue;
    const all = await b.io.listAll(b.base).catch(() => [] as { key: string; size: number }[]);
    for (const o of all) {
      if (o.size !== 0 || o.key.endsWith("/") || o.key.endsWith(".keep")) continue;
      await b.io.delete(o.key).catch(() => undefined);
      removed++;
    }
  }
  return removed;
}

// ============ listFileNotExists - 物理文件已不存在的记录 ============

export async function listFileNotExists(env: Env, bases: BaseRef[]): Promise<string[]> {
  const out: string[] = [];
  const rows = (await env.DB.prepare(
    "SELECT s.shareID, s.title, s.sourceID, s.sourcePath, u.username, u.id AS ownerID, u.role AS ownerRole FROM share s JOIN users u ON u.id = s.userID"
  ).all()) as unknown as {
    results: { shareID: number; title: string; sourceID: string; sourcePath: string; username: string; ownerID: number; ownerRole: string }[];
  };
  const seen = new Set<string>();
  for (const r of rows.results) {
    if (effectiveShareSourceID(r) === "0") continue;
    const share = {
      shareID: r.shareID,
      title: r.title,
      sourcePath: r.sourcePath,
      sourceID: r.sourceID,
      userID: r.ownerID,
      shareHash: "",
      url: "",
      isLink: 0,
      isShareTo: 0,
      password: "",
      timeTo: 0,
      numView: 0,
      numDownload: 0,
      options: "{}",
      createTime: "",
      modifyTime: "",
    } as unknown as import("../lib/share").ShareRow;
    const src = await resolveShareSource(env, { id: r.ownerID, username: r.username, role: r.ownerRole } as AuthUser, share);
    if (!src && !seen.has(r.sourcePath)) {
      seen.add(r.sourcePath);
      out.push(r.sourcePath);
    }
  }
  // 历史版本实体缺失的记录
  const hist = (await env.DB.prepare("SELECT path, fileKey FROM source_history").all()) as unknown as {
    results: { path: string; fileKey: string }[];
  };
  for (const h of hist.results) {
    if (!(await historyFileKeyExists(env, bases, h.fileKey)) && !seen.has(h.path)) {
      seen.add(h.path);
      out.push(h.path);
    }
  }
  return out;
}

// ============ clearErrorFile - 删除物理文件不存在的记录 ============

export async function clearErrorFile(env: Env, bases: BaseRef[], pathPrefix?: string): Promise<{ file: number; source: number }> {
  const share = await resetShare(env, pathPrefix);
  const history = await resetSourceHistory(env, bases, pathPrefix);

  let recycle = 0;
  const users = await usersById(env);
  for (const user of users.values()) {
    const list = await readRecycleList(env.DB, user.id);
    const missing: string[] = [];
    for (const vpath of Object.keys(list)) {
      if (pathPrefix && !(vpath === pathPrefix || vpath.startsWith(pathPrefix.endsWith("/") ? pathPrefix : pathPrefix + "/"))) continue;
      if (vpath.endsWith("/")) continue;
      const src = await resolveFileSource(env, user as unknown as AuthUser, vpath);
      if (!src.ok || !(await fileExists(env, src.source.baseKey, ioClientOf(src.source), src.relPath))) missing.push(vpath);
    }
    if (missing.length) {
      for (const vpath of missing) delete list[vpath];
      await writeRecycleList(env.DB, user.id, list);
      recycle += missing.length;
    }
  }
  return { file: share.share + history + recycle, source: share.share + share.shareTo };
}

// ============ autoReset ============

export async function validateRepairPath(env: Env, user: AuthUser, path: string): Promise<boolean> {
  if (!path) return true;
  const src = await resolveFileSource(env, user, path);
  if (!src.ok) return false;
  if (src.source.type === "io" && ioClientOf(src.source)) {
    const listed = await ioClientOf(src.source)!.list(keyFromBase(src.source.baseKey, src.relPath)).catch(() => null);
    return !!listed && (listed.folders.length > 0 || listed.files.length > 0);
  }
  const key = keyFromBase(src.source.baseKey, src.relPath);
  const listed = await env.FILES.list({ prefix: key.endsWith("/") ? key : key + "/", limit: 1 });
  return listed.objects.length > 0 || (listed.delimitedPrefixes || []).length > 0;
}
