/**
 * Explorer 空间权限/配额/用量缓存公共辅助 (从 explorer-api 拆出)。
 */
import type { AuthUser } from "./auth";
import { hasAuth, sourceAuthValueOf } from "./source-auth";
import type { SourceRef } from "./source";
import { ioClientOf } from "./io";
import type { IoClient } from "./io";
import { keyFromBase } from "./r2";

// ============ 部门空间权限检测 (对齐 001 SourceAuth / auth.class.php autoCheck) ============

/** 权限位计算已抽到 lib/source-auth (share-api 也需要同一套语义) */
const sourceAuthValue = sourceAuthValueOf;

/** 检测操作是否被授权; 否则返回 {ok:false,error}, 可附带 msg 覆盖默认错误提示。 */
export async function requireSourceAuth(
  env: Env,
  user: AuthUser,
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


/** 空间用量统计缓存: 避免每次上传/打开部门根目录都全量扫描 R2 (高频时易触发 Worker 超时)。 */
const sizeCache = new Map<string, { size: number; ts: number }>();
const SIZE_CACHE_TTL_MS = 10_000;

/** 计算 source 空间已用大小 (R2 前缀扫描, 带短期缓存)。 */
export async function sourceUsedSize(env: Env, source: SourceRef): Promise<number> {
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
export async function ioSourceUsedSize(env: Env, s: Record<string, any>): Promise<number> {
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
export async function ioSpaceUsed(io: IoClient | null, baseKey: string): Promise<number> {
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


/** 部门空间配额检测: 写入类操作前检查 size_max 上限 (对齐 001 checkSpaceOnCreate)。 */
export async function checkSpaceQuota(env: Env, source: SourceRef, extraBytes: number, dirPath: string): Promise<{ ok: true } | { ok: false; error: string }> {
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

/** 001 pathRootCheck: 部门根/用户个人空间根禁止 重命名/删除/复制/剪切/下载/分享/压缩下载。 */
export function isSourceRootPath(_source: SourceRef, relPath: string): boolean {
  return relPath === "/";
}

/** 禁止作用于 source 根目录的操作 (对齐 001 pathRootCheck disable 列表)。 */
export function rootDisabledActions(source: SourceRef, relPath: string, action: string): boolean {
  if (!isSourceRootPath(source, relPath)) return false;
  const disabled = new Set([
    "pathRename", "pathDelete", "pathCopy", "pathCute", "pathCopyTo", "pathCuteTo",
    "fileDownload", "fileOut", "zipDownload", "pathInfo", "shareAdd", "userShare",
  ]);
  return disabled.has(action);
}

