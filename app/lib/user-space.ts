/**
 * 用户空间已用容量统计 (带短 TTL 缓存, 供 user/index 与 user/view 共用)。
 */
const userSpaceCache = new Map<string, { sizeUse: number; ts: number }>();
const USER_SPACE_TTL = 10_000;

export async function userSpaceUsed(env: Env, username: string): Promise<number> {
  const hit = userSpaceCache.get(username);
  if (hit && Date.now() - hit.ts < USER_SPACE_TTL) return hit.sizeUse;
  let size = 0;
  try {
    const prefix = `${username}/`;
    let cursor: string | undefined;
    do {
      const listed = await env.FILES.list({ prefix, cursor, limit: 1000 });
      for (const o of listed.objects) size += o.size;
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
  } catch {
    // R2 不可用时不阻塞登录
  }
  userSpaceCache.set(username, { sizeUse: size, ts: Date.now() });
  return size;
}
