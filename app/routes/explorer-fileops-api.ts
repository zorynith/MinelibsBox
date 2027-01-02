/**
 * Explorer fileops routes (extracted from explorer-api.ts).
 */
/**
 * Explorer API - file operations for 003 SPA
 *
 * Frontend contract (decoded from static/app/dist):
 *  - All data requests go through `requestSend` -> `urlMake` -> `ajax`.
 *  - URL is `{API_HOST}?MOD/ST/ACT` (route only, no business params in query).
 *  - Method is POST with `application/x-www-form-urlencoded` body (jQuery default).
 *  - Scalar params are strings; object/array params (e.g. `dataArr`) are
 *    JSON-encoded strings by `requestFilterParam`.
 *  - Both the main list and the sidebar tree use `explorer/list/path`.
 *  - `fileDownload` / `fileOut` are GET links built via `urlMake` (params in query).
 */
import { sha256Hex } from "../lib/hash";
import { Hono } from "hono";
import type { Context } from "hono";
import JSZip from "jszip";
import { authRequired } from "../lib/auth";
import type { AuthUser } from "../lib/auth";
import { hashPassword, verifyPassword } from "../lib/auth";
import { keyFromBase, listDirectory, listAllFiles, deleteDirectory, getFileMimeType, cleanupStaleUploadTmp } from "../lib/r2";
import { resolveFileSource, userSource, toRealPath, groupChainMeta, pathSourceID } from "../lib/source";
import type { SourceRef } from "../lib/source";
import { getGroupAuthValue, getPersonalAuthValue, hasAuth, sourceAuthValueOf, AUTH_SHOW, AUTH_VIEW, AUTH_DOWNLOAD, AUTH_UPLOAD, AUTH_EDIT, AUTH_REMOVE, AUTH_SHARE, AUTH_ROOT } from "../lib/source-auth";
import { sizeFormat, gbLimit } from "../lib/limit";
import { addAuditLog, getFavorites, getUserOption, setUserOption, deleteUserOption, getUserTags, getTagSources, getSetting, getDefaultIoSource, getIoSourceById, getIoSourceList, getPluginMeta, setVerifyCode, getVerifyCode, deleteVerifyCode, getSourceMeta, setSourceMeta, setSourceMetaBulk } from "../lib/db";
import { getGroupTag, sourceTagMap, getTags, isGroupAdmin } from "../lib/group-tag";
import { ioClientOf } from "../lib/io";
import type { IoClient } from "../lib/io";
import { readZipCentralDirectory } from "../lib/zip-central";
import type { ZipCentralRangeResult } from "../lib/zip-central";
import { ALL_PLUGINS, loadPluginPackage, defaultPluginConfig, normalizePluginConfig } from "../lib/plugins";
import { getStaticHost, getAppHost } from "../lib/user-system";
import { applyPathInfoCover, applyPathInfoCoverBatch } from "../lib/user-view";
import { applyClientThumbCovers } from "../lib/file-thumb";
import { applySourceSecret, applySourceSecretBatch, applySourceSecretItem } from "../lib/source-secret";
import { applyShareInfoBatch, applyHistoryCountBatch } from "../lib/list-extra";
import { isAdministrator, hasRolePermission, roleAllowsAction } from "../lib/auth-role";
import { taskResultSet } from "../lib/task-result-cache";
import { listViewSave, listViewApply } from "../lib/list-view";
import { mcryptEncode, mcryptDecode, hashSimpleBytes } from "../lib/mcrypt";
import { shareLinkPathInfo } from "../lib/share-core";
import { parseShareItemPath, listUserShareVirtual, listShareItemDir, listShareToMeVirtual, shareItemFileOut } from "../lib/share-virtual";
import { checkAllowPassword, folderPasswordNeed, folderPasswordChildNeed, parentVirtualDir } from "../lib/folder-password";
import { t } from "../lib/i18n";
import { nowSec, toUnix } from "../lib/time";
import { safeZipEntryName, zipDecodeFileName, parseZipInnerPath } from "../lib/zip-path";
import { decodeBytesToUtf8, encodeUtf8ToBytes } from "../lib/charset";
import { buildS3Config, s3PresignPut, s3CreateMultipart, s3ListParts, s3SignedHeaders, s3ObjectUrl } from "../lib/s3";
import { reqParams } from "../lib/http";
import { headObject, mapSourceIDToPaths, readObjectRangeWithTotal, toR2LikeObject, parseDataArr, normDirPath, uploadPathAllowReplace, externalIoOf, uniqueNameInDirSrc, renameWithExt, streamToBytes, fileSourceID, displayPath, kodFileType, readObjectBytes, writeObject, fileHashLink, uploadInfoJson, listAllKeys, decodeBase64, readZipInnerEntry } from "../lib/explorer-fs";
import { requireSourceAuth, sourceUsedSize, ioSourceUsedSize, ioSpaceUsed, checkSpaceQuota, invalidateSpaceUsageByBase, invalidateAllSpaceUsage, isSourceRootPath, rootDisabledActions } from "../lib/explorer-space";
import { explorerRoleGuard } from "./explorer-guard";
import { saveFileHistory } from "../lib/explorer-history";
import { listSearchData } from "../lib/explorer-search";
import { htmlEntities, listRelAll, copyObjectCross, copyRelCross, moveRelCross, parseExplorerPath, DESKTOP_FOLDER, ensureDesktopFolder, itemPathDisplay, ioTypeLabel, folderItem, fileItem, applySystemLockBatch, emptyListData, pathParseOexe, rootName, groupChain, RECYCLE_FOLDER, readRecycleList, writeRecycleList, recycleRootVPath, uniqueNameInDir, moveToRecycle, selfHealRecycle, listRecycleData, FILE_TYPE_BLOCKS, blockName, safePathState, blockItems, blockRoot, blockFiles, blockTools, blockFileType, blockFileTag, blockDriver, blockChildren, blockSafe, listBlockData, listFilesByType, PHOTO_DEFAULT_EXT, photoImageTime, groupPhotoData, listPhotoData, isFolderVirtualPath, listTagSourcesData, safePasswordHash, moveSafeToUserRoot, handleListRecent, driverGroupShow, listDriverRoot, listFav, listGroupSelf, pathAllowCheckName, metaSourceID, lastOpenThrottle, LAST_OPEN_WINDOW, updateLastOpen, touchRecent, listRecentData, metaTruthy, SOURCE_META_KEYS, findRecycleEntry, relDirOf, movePathSafe, copyObject, copyPath, movePath, fileStreamResponse, fileOutHandler, fileViewHandler, normalizeVirtualPath, resolveParsePath, checkFileViewToken } from "../lib/explorer-core";
import type { Vars, AppContext, ExplorerPath, RecycleMap, PhotoItem } from "../lib/explorer-core";

const explorerFileopsApi = new Hono<{ Bindings: Env; Variables: Vars }>();
explorerFileopsApi.use("*", explorerRoleGuard);
explorerFileopsApi.use("*", authRequired);

explorerFileopsApi.all("/index/setDesc", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = String(params.path ?? "");
  const desc = String(params.desc ?? "");
  if (!path) return c.json({ code: false, data: "explorer.error" });

  const maxLen = parseInt(String((await getSetting(c.env.DB, "fileDescLengthMax")) ?? "0"), 10);
  const limit = maxLen > 0 ? maxLen : 2000;
  if (desc.length > limit) return c.json({ code: false, data: `explorer.descTooLong(explorer.noMoreThan${limit})` });

  const src = await resolveFileSource(c.env, user, path);
  if (!src.ok) return c.json({ code: false, data: src.error });
  await setSourceMeta(c.env.DB, metaSourceID(path), "desc", desc);
  return c.json({ code: true, data: desc });
});

explorerFileopsApi.all("/index/setMeta", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = String(params.path ?? "");
  const raw = params.data;
  if (!path || !raw) return c.json({ code: false, data: "explorer.error" });

  let meta: Record<string, any>;
  try {
    meta = JSON.parse(String(raw));
  } catch {
    return c.json({ code: false, data: "explorer.error" });
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return c.json({ code: false, data: "explorer.error" });

  const src = await resolveFileSource(c.env, user, path);
  if (!src.ok) return c.json({ code: false, data: src.error });

  const sid = metaSourceID(path);
  const existing = await getSourceMeta(c.env.DB, sid);
  // 001 index::sourceSecretApply: 先摘出 user_sourceSecret 落 source_secret 表
  // (仅部门空间 + 系统开启密级 + 管理员/白名单用户才写库, 但该 key 始终不进入 source_meta)
  await applySourceSecret(c.env.DB, user, sid, src.source.type, meta);

  // 001 thumbClear: clear=1 时清空封面与缓存时间
  if (String(params.clear ?? "") === "1") {
    await setSourceMeta(c.env.DB, sid, "user_sourceCover", "");
    await setSourceMeta(c.env.DB, sid, "modifyTimeShow", String(Math.floor(Date.now() / 1000)));
  }

  const bulk: Record<string, any> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (!SOURCE_META_KEYS.has(key)) return c.json({ code: false, data: "key error!" });
    if (key === "systemLock" && metaTruthy(value) && metaTruthy(existing.systemLock)) {
      return c.json({ code: false, data: "explorer.fileLockError" });
    }
    bulk[key] = value === "" || value === null || value === undefined
      ? null
      : (typeof value === "object" ? JSON.stringify(value) : value);
  }
  // 设置文件夹密码时自动记录设置人
  if (Object.prototype.hasOwnProperty.call(meta, "folderPassword")) {
    bulk["folderPasswordUser"] = metaTruthy(meta["folderPassword"]) ? user.id : null;
  }
  await setSourceMetaBulk(c.env.DB, sid, bulk);

  const infoMeta = await getSourceMeta(c.env.DB, sid);
  return c.json({ code: true, data: { path, sourceID: sid, metaInfo: infoMeta, desc: infoMeta.desc || "" } });
});

explorerFileopsApi.all("/index/pathLog", async (c) => {
  const params = await reqParams(c);
  const path = String(params.path ?? "");
  if (!path) return c.json({ code: false, data: "path error" });
  const base = path.replace(/\/+$/, "");
  const rows: any = await c.env.DB.prepare(
    "SELECT id, action, user_id, path, detail, created_at FROM audit_logs WHERE path = ? OR path LIKE ? ORDER BY id DESC LIMIT 50"
  ).bind(path, base + "/%").all();
  const list = rows.results.map((r: any) => ({
    id: r.id,
    type: r.action,
    action: r.action,
    userID: r.user_id,
    path: r.path,
    desc: r.detail || "",
    time: toUnix(r.created_at),
    createTime: toUnix(r.created_at),
  }));
  return c.json({
    code: true,
    data: {
      list,
      pageInfo: { totalNum: list.length, page: 1, pageNum: 50, pageTotal: 1 },
    },
  });
});

explorerFileopsApi.all("/index/pathCrypt", async (c) => {
  const params = await reqParams(c);
  const path = String(params.path ?? "");
  const en = String(params.en ?? "1") !== "0";
  const pass = ((await getSetting(c.env.DB, "systemPassword", true)) ?? "") + "encode";
  if (!path) return c.json({ code: true, data: "" });
  return c.json({ code: true, data: en ? mcryptEncode(path, pass) : mcryptDecode(path, pass) });
});

explorerFileopsApi.all("/index/pathAllowCheck", async (c) => {
  const params = await reqParams(c);
  const path = String(params.path ?? "");
  const name = path.replace(/\/+$/, "").split("/").pop() || "";
  const err = pathAllowCheckName(name);
  if (err) return c.json({ code: false, data: err });
  return c.json({ code: true, data: t("explorer.success") });
});

explorerFileopsApi.all("/index/updateLastOpen", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  await updateLastOpen(c.env.DB, String(params.path ?? ""), user?.id);
  return c.json({ code: true, data: t("explorer.success") });
});

explorerFileopsApi.all("/index/mkdir", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const rawPath = typeof params.path === "string" ? params.path : "/";
  const src = await resolveFileSource(c.env, user, rawPath);
  if (!src.ok) return c.json({ code: false, data: src.error });
  const fullPath = normDirPath(src.relPath);

  // 001 auth: 新建文件夹需 edit 权限
  const mkAuth = await requireSourceAuth(c.env, user, src.source, AUTH_UPLOAD, undefined, undefined, src.relPath);
  if (!mkAuth.ok) return c.json({ code: false, data: mkAuth.error });

  try {
    // 对象存储(含 R2)无目录概念: 创建 `fullPath/` 占位对象 (以 "/" 结尾),
    // R2/S3 list 用 delimiter="/" 时该 key 会出现在 delimitedPrefixes 中, 前端识别为文件夹。
    const dirKey = keyFromBase(src.source.baseKey, fullPath + "/");
    const io = externalIoOf(src.source);
    if (io) {
      await io.put(dirKey, new Uint8Array(0));
    } else {
      await c.env.FILES.put(dirKey, "");
    }
    await addAuditLog(c.env.DB, "mkdir", user.id, fullPath, null, null, null);
    invalidateSpaceUsageByBase(src.source.baseKey);
    return c.json({ code: true, data: "ok", info: fullPath });
  } catch (err: any) {
    return c.json({ code: false, data: err.message });
  }
});

explorerFileopsApi.all("/index/mkfile", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const rawPath = typeof params.path === "string" ? params.path : "";
  if (!rawPath) return c.json({ code: false, data: "参数错误" });
  const src = await resolveFileSource(c.env, user, rawPath);
  if (!src.ok) return c.json({ code: false, data: src.error });
  const fullPath = src.relPath;

  // 001 auth: 新建文件需 edit 权限
  const mkAuth = await requireSourceAuth(c.env, user, src.source, AUTH_UPLOAD, undefined, undefined, src.relPath);
  if (!mkAuth.ok) return c.json({ code: false, data: mkAuth.error });

  try {
    let content = typeof params.content === "string" ? params.content : "";
    if (params.base64 === "1") {
      content = decodeBase64(content);
    }
    const key = keyFromBase(src.source.baseKey, fullPath);
    const io = externalIoOf(src.source);
    if (io) {
      await io.put(key, new TextEncoder().encode(content), "text/plain; charset=utf-8");
    } else {
      await c.env.FILES.put(key, content);
    }
    await addAuditLog(c.env.DB, "mkfile", user.id, fullPath, null, null, null);
    invalidateSpaceUsageByBase(src.source.baseKey);
    return c.json({ code: true, data: "ok", info: fullPath });
  } catch (err: any) {
    return c.json({ code: false, data: err.message });
  }
});

explorerFileopsApi.all("/index/pathRename", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const emit = async (code: boolean, data: unknown, info?: string) => {
    if (typeof params.longTaskID === "string" && params.longTaskID) {
      await taskResultSet(c.env.DB, params.longTaskID, JSON.stringify({ code, data, ...(info ? { info } : {}) }));
    }
    return c.json({ code, data, ...(info ? { info } : {}) });
  };
  const path = typeof params.path === "string" ? params.path : "";
  const newName = typeof params.newName === "string" ? params.newName : "";
  if (!path || !newName) return emit(false, "common.invalidParam");
  if (newName.includes("/")) return emit(false, "common.invalidParam");

  // 001 explorerIndex::pathAllowCheck: 非法字符 + 名称长度上限
  const nameError = pathAllowCheckName(newName);
  if (nameError) return emit(false, nameError);
  const nameMaxLength = parseInt(String((await getSetting(c.env.DB, "fileNameLengthMax")) ?? "0"), 10);
  if (nameMaxLength > 0 && [...newName].length > nameMaxLength) {
    return emit(false, t("common.lengthLimit") + ` (max=${nameMaxLength})`);
  }

  const src = await resolveFileSource(c.env, user, path);
  if (!src.ok) return emit(false, src.error);
  const baseKey = src.source.baseKey;
  const realPath = src.relPath;
  const isFolder = realPath.endsWith("/");
  const parentPath = realPath.substring(0, realPath.lastIndexOf("/") + 1);
  const newPath = parentPath + newName + (isFolder ? "/" : "");

  // 001 pathRootCheck: 根目录禁止重命名
  if (rootDisabledActions(src.source, realPath, "pathRename")) {
    return emit(false, "explorer.pathNotSupport");
  }
  // 001 auth: 重命名需 edit 权限
  const renameAuth = await requireSourceAuth(c.env, user, src.source, AUTH_EDIT, undefined, undefined, src.relPath);
  if (!renameAuth.ok) return emit(false, renameAuth.error);

  try {
    const oldKey = keyFromBase(baseKey, realPath);
    const newKey = keyFromBase(baseKey, newPath);
    const io = externalIoOf(src.source);

    // 001 pathRename: 目标已存在则直接失败 (避免静默覆盖同名文件)
    if (newKey !== oldKey) {
      const destPrefix = newKey.endsWith("/") ? newKey : newKey + "/";
      let exists = false;
      if (isFolder) {
        if (io) {
          const listed = await io.list(destPrefix).catch(() => null);
          exists = !!listed && (listed.folders.length > 0 || listed.files.length > 0);
        } else {
          const listed = await c.env.FILES.list({ prefix: destPrefix, limit: 1 });
          exists = listed.objects.length > 0 || (listed.delimitedPrefixes || []).length > 0;
        }
      } else if (io) {
        exists = !!(await io.head(newKey).catch(() => null));
      } else {
        exists = !!(await c.env.FILES.head(newKey).catch(() => null));
      }
      if (exists) return emit(false, "explorer.pathExists");
    }

    if (io) {
      // 外部存储: io copy + delete (文件夹遍历前缀逐个迁移)
      if (isFolder) {
        const prefix = oldKey.endsWith("/") ? oldKey : oldKey + "/";
        const destPrefix = newKey.endsWith("/") ? newKey : newKey + "/";
        const all = await io.listAll(prefix);
        for (const o of all) {
          const rel = o.key.slice(prefix.length);
          await io.copy(o.key, destPrefix + rel);
          await io.delete(o.key);
        }
        await io.delete(oldKey);
      } else {
        await io.copy(oldKey, newKey);
        await io.delete(oldKey);
      }
    } else if (isFolder) {
      const prefix = oldKey.endsWith("/") ? oldKey : oldKey + "/";
      const destPrefix = newKey.endsWith("/") ? newKey : newKey + "/";
      let cursor: string | undefined;
      do {
        const batch = await c.env.FILES.list({ prefix, cursor });
        for (const o of batch.objects) {
          const relPath = o.key.slice(prefix.length);
          const data = await c.env.FILES.get(o.key);
          if (data) {
            await c.env.FILES.put(destPrefix + relPath, data.body, { httpMetadata: o.httpMetadata, customMetadata: o.customMetadata });
            await c.env.FILES.delete(o.key);
          }
        }
        cursor = batch.truncated ? batch.cursor : undefined;
      } while (cursor);
    } else {
      const obj = await c.env.FILES.get(oldKey);
      if (obj) {
        await c.env.FILES.put(newKey, obj.body, { httpMetadata: obj.httpMetadata, customMetadata: obj.customMetadata });
        await c.env.FILES.delete(oldKey);
      }
    }

    await addAuditLog(c.env.DB, "rename", user.id, path, null, null, `New: ${newName}`);
    const virtualNewPath = path.substring(0, path.lastIndexOf("/") + 1) + newName + (isFolder ? "/" : "");
    return emit(true, "ok", virtualNewPath);
  } catch (err: any) {
    return emit(false, err.message);
  }
});

explorerFileopsApi.all("/index/pathDelete", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  // 001 语义: 带 longTaskID 的写操作, 同步结果写入 result_<id> 缓存, 供前端 abort 后轮询取回
  const emit = async (code: boolean, data: unknown) => {
    if (typeof params.longTaskID === "string" && params.longTaskID) {
      await taskResultSet(c.env.DB, params.longTaskID, JSON.stringify({ code, data }));
    }
    return c.json({ code, data });
  };
  let items = parseDataArr(params.dataArr);
  // 兼容单文件 path 参数 (部分场景前端可能只传 path)
  if (items.length === 0 && typeof params.path === "string" && params.path) {
    items = [{ path: params.path }];
  }
  if (items.length === 0) return emit(false, "参数错误");

  // 001: Shift+删除 硬删; 否则按用户配置 recycleOpen 决定是否进回收站 (默认进回收站)
  // 写入(setConfig/userDefaultInit)均为 type=''; 读取必须同 type, 否则永远读不到而恒为开启。兼容历史 config 类型数据。
  const shiftDelete = params.shiftDelete === "1" || params.shiftDelete === true;
  let recycleOpenVal = await getUserOption(c.env.DB, user.id, "recycleOpen");
  if (recycleOpenVal === null) {
    recycleOpenVal = await getUserOption(c.env.DB, user.id, "recycleOpen", "config");
  }
  const recycleOpen = recycleOpenVal !== "0";
  const toRecycle = !shiftDelete && recycleOpen;

  try {
    for (const item of items) {
      const src = await resolveFileSource(c.env, user, item.path);
      if (!src.ok) continue;
      const path = src.relPath;
      // 001 pathRootCheck: 根目录禁止删除
      if (rootDisabledActions(src.source, path, "pathDelete")) {
        return emit(false, "explorer.pathNotSupport");
      }
      // 001 auth: 删除需 remove 权限
      const delAuth = await requireSourceAuth(c.env, user, src.source, AUTH_REMOVE, undefined, undefined, src.relPath);
      if (!delAuth.ok) return emit(false, delAuth.error);

      // 回收站内删除 / 硬删 / 外链存储: 直接删除
      const io = externalIoOf(src.source);
      if (io || !toRecycle || path.startsWith(`/${RECYCLE_FOLDER}/`)) {
        const key = keyFromBase(src.source.baseKey, path);
        if (io) {
          // 外链存储: 删除占位对象 + 目录下全部对象
          if (path.endsWith("/")) await io.deleteDir(key.endsWith("/") ? key : key + "/");
          else await io.delete(key);
        } else if (path.endsWith("/")) {
          await deleteDirectory(c.env.FILES, key.endsWith("/") ? key : key + "/");
        } else {
          await c.env.FILES.delete(key);
        }
        await addAuditLog(c.env.DB, "delete", user.id, path, null, null, null);
        invalidateSpaceUsageByBase(src.source.baseKey);
        continue;
      }

      // 进回收站: 移动 + 记录映射
      const mv = await moveToRecycle(c, user, src.source, path, item.path);
      if (!mv.ok) return emit(false, mv.error);
      await addAuditLog(c.env.DB, "recycle", user.id, path, null, null, null);
      invalidateSpaceUsageByBase(src.source.baseKey);
    }
    return emit(true, "ok");
  } catch (err: any) {
    return emit(false, err.message);
  }
});

explorerFileopsApi.all("/index/recycleDelete", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const emit = async (code: boolean, data: unknown) => {
    if (typeof params.longTaskID === "string" && params.longTaskID) {
      await taskResultSet(c.env.DB, params.longTaskID, JSON.stringify({ code, data }));
    }
    return c.json({ code, data });
  };

  const list = await readRecycleList(c.env.DB, user.id);
  const listNew: RecycleMap = { ...list };
  const isAll = params.all === "1" || params.all === 1 || params.all === "true";
  let items = parseDataArr(params.dataArr);
  if (items.length === 0 && !isAll) return emit(false, "参数错误");
  if (isAll) items = Object.keys(list).map((k) => ({ path: k }));

  try {
    for (const item of items) {
      // 匹配: 传入回收站路径或原路径
      const matchKey = findRecycleEntry(list, item.path);
      if (!matchKey) continue;
      const recycleVPath = matchKey;
      const src = await resolveFileSource(c.env, user, recycleVPath);
      if (!src.ok) continue;
      const key = keyFromBase(src.source.baseKey, src.relPath);
      if (src.relPath.endsWith("/")) {
        await deleteDirectory(c.env.FILES, key.endsWith("/") ? key : key + "/");
      } else {
        await c.env.FILES.delete(key);
      }
      delete listNew[recycleVPath];
      invalidateSpaceUsageByBase(src.source.baseKey);
    }
    await writeRecycleList(c.env.DB, user.id, listNew);
    return emit(true, "ok");
  } catch (err: any) {
    return emit(false, err.message);
  }
});

explorerFileopsApi.all("/index/recycleRestore", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const emit = async (code: boolean, data: unknown) => {
    if (typeof params.longTaskID === "string" && params.longTaskID) {
      await taskResultSet(c.env.DB, params.longTaskID, JSON.stringify({ code, data }));
    }
    return c.json({ code, data });
  };

  const list = await readRecycleList(c.env.DB, user.id);
  const listNew: RecycleMap = { ...list };
  const isAll = params.all === "1" || params.all === 1 || params.all === "true";
  let items = parseDataArr(params.dataArr);
  if (items.length === 0 && !isAll) return emit(false, "参数错误");
  if (isAll) items = Object.keys(list).map((k) => ({ path: k }));

  try {
    for (const item of items) {
      const matchKey = findRecycleEntry(list, item.path);
      if (!matchKey) continue;
      const recycleVPath = matchKey;
      const originalVPath = list[recycleVPath];
      const rsrc = await resolveFileSource(c.env, user, recycleVPath);
      const osrc = await resolveFileSource(c.env, user, originalVPath);
      if (!rsrc.ok || !osrc.ok) continue;
      // 001 auth: 还原目标需 upload 权限
      const tarAuth = await requireSourceAuth(c.env, user, osrc.source, AUTH_EDIT, undefined, undefined, osrc.relPath);
      if (!tarAuth.ok) return emit(false, tarAuth.error);
      // 原位置已存在同名时自动重命名
      const moved = await movePathSafe(c.env.FILES, rsrc.source.baseKey, rsrc.relPath, osrc.source.baseKey, relDirOf(osrc.relPath));
      if (!moved) continue;
      delete listNew[recycleVPath];
      invalidateSpaceUsageByBase(rsrc.source.baseKey);
      invalidateSpaceUsageByBase(osrc.source.baseKey);
    }
    await writeRecycleList(c.env.DB, user.id, listNew);
    return emit(true, "ok");
  } catch (err: any) {
    return emit(false, err.message);
  }
});

explorerFileopsApi.all("/index/pathCopy", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const items = parseDataArr(params.dataArr);
  const paths = items.map((it) => it.path);
  await setUserOption(c.env.DB, user.id, "pathCopy", JSON.stringify(paths), "clipboard");
  await setUserOption(c.env.DB, user.id, "pathCopyType", "copy", "clipboard");
  return c.json({ code: true, data: "ok" });
});

explorerFileopsApi.all("/index/pathCute", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const items = parseDataArr(params.dataArr);
  const paths = items.map((it) => it.path);
  await setUserOption(c.env.DB, user.id, "pathCopy", JSON.stringify(paths), "clipboard");
  await setUserOption(c.env.DB, user.id, "pathCopyType", "cut", "clipboard");
  return c.json({ code: true, data: "ok" });
});

explorerFileopsApi.all("/index/clipboard", async (c) => {
  const user = c.get("currentUser");
  const raw = await getUserOption(c.env.DB, user.id, "pathCopy", "clipboard");
  const type = await getUserOption(c.env.DB, user.id, "pathCopyType", "clipboard");
  const paths = raw ? JSON.parse(raw) : [];
  return c.json({ code: true, data: { type, dataArr: paths } });
});

explorerFileopsApi.all("/index/pathPast", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const emit = async (code: boolean, data: unknown, info?: string) => {
    if (typeof params.longTaskID === "string" && params.longTaskID) {
      await taskResultSet(c.env.DB, params.longTaskID, JSON.stringify({ code, data, ...(info ? { info } : {}) }));
    }
    return c.json({ code, data, ...(info ? { info } : {}) });
  };
  const targetSrc = await resolveFileSource(c.env, user, typeof params.path === "string" ? params.path : "/");
  if (!targetSrc.ok) return emit(false, targetSrc.error);
  const target = normDirPath(targetSrc.relPath);
  // 001 auth: 粘贴目标需 upload 权限
  const targetAuth = await requireSourceAuth(c.env, user, targetSrc.source, AUTH_EDIT, undefined, undefined, targetSrc.relPath);
  if (!targetAuth.ok) return emit(false, targetAuth.error);
  const raw = await getUserOption(c.env.DB, user.id, "pathCopy", "clipboard");
  const type = await getUserOption(c.env.DB, user.id, "pathCopyType", "clipboard");
  const paths: string[] = raw ? JSON.parse(raw) : [];
  for (const p of paths) {
    const src = await resolveFileSource(c.env, user, p);
    if (!src.ok) continue;
    if (rootDisabledActions(src.source, src.relPath, type === "cut" ? "pathCute" : "pathCopy")) {
      return emit(false, "explorer.pathNotSupport");
    }
    const srcAuth = await requireSourceAuth(c.env, user, src.source, type === "cut" ? AUTH_REMOVE : AUTH_DOWNLOAD, undefined, undefined, src.relPath);
    if (!srcAuth.ok) return emit(false, srcAuth.error);
    if (type === "cut") await moveRelCross(c, src.source, src.relPath, targetSrc.source, target);
    else await copyRelCross(c, src.source, src.relPath, targetSrc.source, target);
    invalidateSpaceUsageByBase(src.source.baseKey);
    invalidateSpaceUsageByBase(targetSrc.source.baseKey);
  }
  return emit(true, "ok", target);
});

explorerFileopsApi.all("/index/pathCopyTo", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const emit = async (code: boolean, data: unknown, info?: string) => {
    if (typeof params.longTaskID === "string" && params.longTaskID) {
      await taskResultSet(c.env.DB, params.longTaskID, JSON.stringify({ code, data, ...(info ? { info } : {}) }));
    }
    return c.json({ code, data, ...(info ? { info } : {}) });
  };
  const items = parseDataArr(params.dataArr);
  // filter/limit::checkShareCopy - 分享转存文件个数限制
  {
    const storeMax = parseInt((await getSetting(c.env.DB, "storeFileNumberMax")) ?? "0", 10);
    if (storeMax) {
      for (const it of items) {
        if (typeof it.path !== "string" || !it.path.startsWith("{shareItemLink:")) continue;
        const info = await shareLinkPathInfo(c, it.path);
        if ("error" in info) return emit(false, info.error);
        if (info.type === "folder" && info.fileNum > storeMax) {
          return emit(false, t("explorer.filter.shareCopyLimit") + storeMax);
        }
      }
    }
  }
  const targetSrc = await resolveFileSource(c.env, user, typeof params.path === "string" ? params.path : "/");
  if (!targetSrc.ok) return emit(false, targetSrc.error);
  const target = normDirPath(targetSrc.relPath);
  // 001 auth: 复制到目标需目标空间 upload 权限
  const targetAuth = await requireSourceAuth(c.env, user, targetSrc.source, AUTH_EDIT, undefined, undefined, targetSrc.relPath);
  if (!targetAuth.ok) return emit(false, targetAuth.error);
  for (const it of items) {
    const src = await resolveFileSource(c.env, user, it.path);
    if (!src.ok) continue;
    if (rootDisabledActions(src.source, src.relPath, "pathCopyTo")) {
      return emit(false, "explorer.pathNotSupport");
    }
    // 001 auth: 复制来源需 download 权限
    const srcAuth = await requireSourceAuth(c.env, user, src.source, AUTH_DOWNLOAD, undefined, undefined, src.relPath);
    if (!srcAuth.ok) return emit(false, srcAuth.error);
    await copyRelCross(c, src.source, src.relPath, targetSrc.source, target);
    invalidateSpaceUsageByBase(src.source.baseKey);
    invalidateSpaceUsageByBase(targetSrc.source.baseKey);
  }
  return emit(true, "ok", target);
});

explorerFileopsApi.all("/index/pathCuteTo", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const emit = async (code: boolean, data: unknown, info?: string) => {
    if (typeof params.longTaskID === "string" && params.longTaskID) {
      await taskResultSet(c.env.DB, params.longTaskID, JSON.stringify({ code, data, ...(info ? { info } : {}) }));
    }
    return c.json({ code, data, ...(info ? { info } : {}) });
  };
  const items = parseDataArr(params.dataArr);
  const targetSrc = await resolveFileSource(c.env, user, typeof params.path === "string" ? params.path : "/");
  if (!targetSrc.ok) return emit(false, targetSrc.error);
  const target = normDirPath(targetSrc.relPath);
  // 001 auth: 移动目标需目标空间 upload 权限
  const targetAuth = await requireSourceAuth(c.env, user, targetSrc.source, AUTH_EDIT, undefined, undefined, targetSrc.relPath);
  if (!targetAuth.ok) return emit(false, targetAuth.error);
  for (const it of items) {
    const src = await resolveFileSource(c.env, user, it.path);
    if (!src.ok) continue;
    if (rootDisabledActions(src.source, src.relPath, "pathCuteTo")) {
      return emit(false, "explorer.pathNotSupport");
    }
    // 001 auth: 移动来源需 remove 权限
    const srcAuth = await requireSourceAuth(c.env, user, src.source, AUTH_REMOVE, undefined, undefined, src.relPath);
    if (!srcAuth.ok) return emit(false, srcAuth.error);
    await moveRelCross(c, src.source, src.relPath, targetSrc.source, target);
    invalidateSpaceUsageByBase(src.source.baseKey);
    invalidateSpaceUsageByBase(targetSrc.source.baseKey);
  }
  return emit(true, "ok", target);
});

explorerFileopsApi.all("/index/setAuth", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = String(params.path || "");
  const action = String(params.action || "");
  if (!path) return c.json({ code: false, data: "参数错误" });

  const src = await resolveFileSource(c.env, user, path);
  if (!src.ok) return c.json({ code: false, data: src.error });
  if (src.source.type !== "group") return c.json({ code: false, data: "仅部门文档支持设置权限" });
  // 需部门管理员权限 (001 auth.actionPathCheck root)
  const rootAuth = await requireSourceAuth(c.env, user, src.source, AUTH_ROOT, undefined, undefined, src.relPath);
  if (!rootAuth.ok) return c.json({ code: false, data: rootAuth.error });

  const sourceID = fileSourceID(path);
  const db = c.env.DB;

  if (action === "getData") {
    const list = await db.prepare("SELECT * FROM source_auth WHERE sourceID = ? ORDER BY id").bind(String(sourceID)).all<any>();
    return c.json({ code: true, data: list.results.map((r: any) => ({ id: r.id, targetType: r.targetType, targetID: r.targetID, authID: r.authID, authDefine: r.authDefine })) });
  }

  if (action === "clearChildren") {
    await db.prepare("DELETE FROM source_auth WHERE sourceID = ?").bind(String(sourceID)).run();
    return c.json({ code: true, data: t("explorer.success") });
  }

  // 默认: setAuth 设置权限
  let auth: any[] = [];
  if (typeof params.auth === "string" && params.auth) {
    try { const p = JSON.parse(params.auth); if (Array.isArray(p)) auth = p; } catch { /* ignore */ }
  }
  const now = Math.floor(Date.now() / 1000);
  await db.prepare("DELETE FROM source_auth WHERE sourceID = ?").bind(String(sourceID)).run();
  for (const item of auth) {
    if (!item || item.targetID === undefined || item.targetType === undefined) continue;
    await db.prepare("INSERT INTO source_auth (sourceID, targetType, targetID, authID, authDefine, createTime, modifyTime) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(String(sourceID), Number(item.targetType), Number(item.targetID), Number(item.authID || 0), Number(item.authDefine || 0), now, now).run();
  }
  return c.json({ code: true, data: t("explorer.success") });
});

explorerFileopsApi.all("/index/fileSave", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = typeof params.path === "string" ? params.path : "";
  if (!path) return c.json({ code: false, data: "参数错误" });

  let content = typeof params.content === "string" ? params.content : "";
  if (params.base64 === "1") {
    content = decodeBase64(content);
  }
  const src = await resolveFileSource(c.env, user, path);
  if (!src.ok) return c.json({ code: false, data: src.error });
  if (rootDisabledActions(src.source, src.relPath, "fileSave")) {
    return c.json({ code: false, data: "explorer.pathNotSupport" });
  }
  // 001 auth: 保存文件需 edit 权限 (含文档单独权限覆盖)
  const saveAuth = await requireSourceAuth(c.env, user, src.source, AUTH_EDIT, "common.noPermission", fileSourceID(path), src.relPath);
  if (!saveAuth.ok) return c.json({ code: false, data: saveAuth.error });
  // 001: 保存前将旧内容写入历史版本
  await saveFileHistory(c, src.source, src.relPath, path, user.id);
  const okWrite = await writeObject(c, src.source, src.relPath, content, "text/plain; charset=utf-8");
  if (!okWrite) return c.json({ code: false, data: "保存失败" });
  await addAuditLog(c.env.DB, "fileSave", user.id, path, null, null, null);
  invalidateSpaceUsageByBase(src.source.baseKey);
  return c.json({ code: true, data: "ok" });
});

export { explorerFileopsApi };
