/**
 * Explorer 上传路由 (upload/*)，从 explorer-api.ts 拆出。
 */
import { Hono } from "hono";
import { authRequired } from "../lib/auth";
import type { AuthUser } from "../lib/auth";
import { resolveFileSource } from "../lib/source";
import { keyFromBase, getFileMimeType, cleanupStaleUploadTmp } from "../lib/r2";
import { ioClientOf } from "../lib/io";
import { buildS3Config, s3PresignPut, s3CreateMultipart, s3ListParts, s3SignedHeaders, s3ObjectUrl } from "../lib/s3";
import { addAuditLog, getSetting, getUserOption, getSourceMeta } from "../lib/db";
import { sizeFormat, gbLimit } from "../lib/limit";
import { hashSimpleBytes } from "../lib/mcrypt";
import { requireSourceAuth, checkSpaceQuota, invalidateSpaceUsageByBase } from "../lib/explorer-space";
import { normDirPath, uploadPathAllowReplace, fileSourceID, externalIoOf, uniqueNameInDirSrc, readObjectBytes, writeObject, headObject, uploadInfoJson, listAllKeys, decodeBase64 } from "../lib/explorer-fs";
import { mergeChunks, findFileHash, recordFileHash, readChunkHashMap, fastUploadCopy } from "../lib/explorer-upload";
import { saveFileHistory } from "../lib/explorer-history";
import { reqParams } from "../lib/http";
import { sha256Hex } from "../lib/hash";
import { AUTH_UPLOAD } from "../lib/source-auth";
import { getSourceMeta as _getSourceMeta } from "../lib/db";
import { t } from "../lib/i18n";
import { nowSec } from "../lib/time";
import { explorerRoleGuard } from "./explorer-guard";

type Vars = { currentUser: AuthUser };
const explorerUploadApi = new Hono<{ Bindings: Env; Variables: Vars }>();
explorerUploadApi.use("*", explorerRoleGuard);
explorerUploadApi.use("*", authRequired);

explorerUploadApi.post("/upload/fileUpload", async (c) => {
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
        let destDir = normDirPath(preSrc.relPath);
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
explorerUploadApi.all("/upload/pathAllowReplace", async (c) => {
  const params = await reqParams(c);
  const path = String(params.path ?? "");
  return c.json({ code: true, data: uploadPathAllowReplace(path) });
});

// fileUploadTemp - 上传获取临时文件 (复刻 001 explorer/upload::fileUploadTemp, 供插件/编辑器使用)
explorerUploadApi.post("/upload/fileUploadTemp", async (c) => {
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
explorerUploadApi.post("/upload/serverDownload", async (c) => {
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


export { explorerUploadApi };
