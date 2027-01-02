/**
 * Explorer 上传/秒传/分片公共辅助 (从 explorer-api 拆出)。
 */
import { getSetting, getSourceMeta, getUserOption } from "./db";
import { keyFromBase, getFileMimeType } from "./r2";
import { ioClientOf } from "./io";
import { resolveFileSource, toRealPath, userSource } from "./source";
import type { SourceRef } from "./source";
import type { AuthUser } from "./auth";
import { sha256Hex } from "./hash";
import { normDirPath, uploadPathAllowReplace, externalIoOf, uniqueNameInDirSrc, headObject, uploadInfoJson, writeObject, listAllKeys, fileSourceID, displayPath, readObjectBytes } from "./explorer-fs";
import { saveFileHistory } from "./explorer-history";
import { requireSourceAuth, checkSpaceQuota, invalidateSpaceUsageByBase } from "./explorer-space";
import { addAuditLog } from "./db";
import { nowSec } from "./time";

type AppContext = any;

// ============ upload ============

/** 001 契约: fileInfo=1 时 info 返回文件信息对象, 否则返回最终文件虚拟路径字符串。 */

/** 列出某前缀下所有对象 key（处理 list 分页），用于收集 multipart part 或清理临时对象。 */

/** 按序流式拼接多个 R2 对象的 body 写入目标 key。
 *  R2 put 要求 body 是已知长度的流, 用 FixedLengthStream 包装合并流,
 *  规避 multipart 每 part 最小 5MiB 的限制(前端默认分片仅 2MB)。 */
export async function mergeChunks(bucket: R2Bucket, keys: string[], size: number, key: string, metadata: R2PutOptions): Promise<void> {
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
export async function findFileHash(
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
export async function recordFileHash(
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
export async function readChunkHashMap(bucket: R2Bucket, tmpPrefix: string): Promise<Record<string, string>> {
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
export async function fastUploadCopy(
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

