/**
 * Explorer 压缩/解压/打包下载路由 (index/zip、unzip、zipDownload 等)，从 explorer-api.ts 拆出。
 */
import { Hono } from "hono";
import JSZip from "jszip";
import { authRequired } from "../lib/auth";
import type { AuthUser } from "../lib/auth";
import { resolveFileSource, toRealPath, userSource } from "../lib/source";
import type { SourceRef } from "../lib/source";
import { keyFromBase, getFileMimeType, deleteDirectory, listDirectory } from "../lib/r2";
import { ioClientOf } from "../lib/io";
import { addAuditLog, getSetting, getUserOption, getSourceMeta } from "../lib/db";
import { sizeFormat, gbLimit } from "../lib/limit";
import { requireSourceAuth, checkSpaceQuota, invalidateSpaceUsageByBase, rootDisabledActions } from "../lib/explorer-space";
import { AUTH_VIEW, AUTH_DOWNLOAD, AUTH_UPLOAD, AUTH_EDIT } from "../lib/source-auth";
import { fileSourceID, displayPath, readObjectBytes, writeObject, headObject, listAllKeys, uploadInfoJson, readZipInnerEntry, streamToBytes, uniqueNameInDirSrc, parseDataArr, toR2LikeObject, readObjectRangeWithTotal, normDirPath } from "../lib/explorer-fs";
import { saveFileHistory } from "../lib/explorer-history";
import { reqParams } from "../lib/http";
import { taskResultSet } from "../lib/task-result-cache";
import { readZipCentralDirectory } from "../lib/zip-central";
import { parentVirtualDir, checkAllowPassword, folderPasswordChildNeed } from "../lib/folder-password";
import { toUnix } from "../lib/time";
import { t } from "../lib/i18n";
import { nowSec } from "../lib/time";
import { safeZipEntryName, zipDecodeFileName, parseZipInnerPath } from "../lib/zip-path";
import { explorerRoleGuard } from "./explorer-guard";

type Vars = { currentUser: AuthUser };
type AppContext = any;
const explorerZipApi = new Hono<{ Bindings: Env; Variables: Vars }>();
explorerZipApi.use("*", explorerRoleGuard);
explorerZipApi.use("*", authRequired);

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
explorerZipApi.all("/index/zip", async (c) => {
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
explorerZipApi.all("/index/unzip", async (c) => {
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
explorerZipApi.all("/index/unzipList", async (c) => {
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
explorerZipApi.all("/index/zipDownload", async (c) => {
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
explorerZipApi.all("/index/zipDownloadClient", async (c) => {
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

export { explorerZipApi };
