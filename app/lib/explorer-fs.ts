/**
 * Explorer 文件系统公共辅助: 供 explorer-api 与拆分后的 explorer 子路由共用。
 */
import type { AuthUser } from "./auth";
import { keyFromBase, listAllFiles } from "./r2";
import { ioClientOf } from "./io";
import { pathSourceID, userSource } from "./source";
import type { SourceRef } from "./source";

/** head 对象 (R2 或 io), 返回 size/contentType/lastModified; 不存在返回 null。 */
export async function headObject(c: { env: Env }, src: SourceRef, relPath: string): Promise<{ size: number; contentType: string; lastModified: string | null } | null> {
  const key = keyFromBase(src.baseKey, relPath);
  const io = ioClientOf(src);
  if (io) return io.head(key);
  const o = await c.env.FILES.head(key).catch(() => null);
  if (!o) return null;
  return { size: o.size, contentType: o.httpMetadata?.contentType || "", lastModified: o.uploaded ? o.uploaded.toISOString() : null };
}
/**
 * 将 sourceID（path 的 FNV-1a hash，前端 filesAddToTag/filesRemoveFromTag 传的是 sourceID）
 * 反查为用户空间内的真实虚拟路径。仅用于普通数字 sourceID；非数字视为 path 原样返回。
 */
export async function mapSourceIDToPaths(env: Env, user: AuthUser, ids: number[]): Promise<Map<number, string>> {
  const map = new Map<number, string>();
  if (ids.length === 0) return map;
  const wanted = new Set(ids);
  const all = await listAllFiles(env.FILES, userSource(user).baseKey).catch(() => [] as R2Object[]);
  for (const o of all) {
    const rel = o.key.slice(o.key.indexOf("/") + 1);
    const path = "{source:home}/" + rel;
    const h = pathSourceID(path);
    if (wanted.has(h)) map.set(h, path.replace(/\/+$/, ""));
  }
  return map;
}
