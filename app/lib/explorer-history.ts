/**
 * Explorer 文件历史版本公共辅助 (从 explorer-api 拆出)。
 */
import type { AuthUser } from "./auth";
import { getSetting, getSourceMeta } from "./db";
import { ioClientOf } from "./io";
import { keyFromBase } from "./r2";
import { resolveFileSource } from "./source";
import type { SourceRef } from "./source";
import { readObjectBytes, writeObject, headObject, fileSourceID, displayPath, kodFileType } from "./explorer-fs";
import { requireSourceAuth } from "./explorer-space";
import { AUTH_EDIT } from "./source-auth";
import { nowSec, toUnix } from "./time";
import type { AppContext } from "./types";

// ============ 文件历史版本 (001 explorer/history + historyLocal) ============

/** 保存当前文件内容为历史版本（写入新内容前调用; 失败不影响主流程）。 */
export async function saveFileHistory(c: AppContext, src: SourceRef, relPath: string, path: string, userId: number): Promise<void> {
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
export async function historyResolve(c: AppContext, user: AuthUser, path: string): Promise<{ src: SourceRef; relPath: string } | Response> {
  const src = await resolveFileSource(c.env, user, path);
  if (!src.ok) return c.json({ code: false, data: src.error });
  const auth = await requireSourceAuth(c.env, user, src.source, AUTH_EDIT, undefined, undefined, src.relPath);
  if (!auth.ok) return c.json({ code: false, data: auth.error });
  return { src: src.source, relPath: src.relPath };
}

/** 001 User::getInfoSimpleOuter: 批量查询 {userID,name,nickName,avatar} 供历史列表渲染。 */
export async function simpleUserMap(db: D1Database, ids: number[]): Promise<Map<number, Record<string, unknown>>> {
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

export function simpleUserOf(id: number, users: Map<number, Record<string, unknown>>): Record<string, unknown> {
  return users.get(id) || { userID: id, name: "", nickName: "", avatar: "" };
}

export function historyRow(row: any, users?: Map<number, Record<string, unknown>>): Record<string, unknown> {
  const createUser = users ? simpleUserOf(Number(row.createUser), users) : row.createUser;
  return { id: row.id, path: row.path, size: row.size, detail: row.detail, createUser, createTime: row.createTime };
}

/** 001 IO::info($path): 当前文件信息 (历史面板头部/"当前版本"行使用)。 */
export async function historyCurrentInfo(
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

