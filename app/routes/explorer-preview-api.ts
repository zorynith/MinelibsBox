/**
 * Explorer preview routes (extracted from explorer-api.ts).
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

const explorerPreviewApi = new Hono<{ Bindings: Env; Variables: Vars }>();
explorerPreviewApi.use("*", explorerRoleGuard);
explorerPreviewApi.use("*", authRequired);

explorerPreviewApi.all("/index/fileDownload", (c) => fileOutHandler(c, "attachment"));

explorerPreviewApi.all("/index/fileOut", (c) => fileOutHandler(c, "inline"));

explorerPreviewApi.all("/index/fileOutBy", (c) => fileOutHandler(c, "inline"));

explorerPreviewApi.all("/fileView/index", fileViewHandler);

explorerPreviewApi.all("/autoPathParse/parsePath", async (c) => {
  const params = await reqParams(c);
  const allowNotMatch = String(params.allowNotMatch ?? "") === "1";
  const result = await resolveParsePath(c, String(params.path ?? ""), allowNotMatch);
  if (!result.ok) return c.json({ code: false, data: result.error });
  return c.json({ code: true, data: result.path });
});

explorerPreviewApi.all("/autoPathParse/parseKey", async (c) => {
  const params = await reqParams(c);
  const key = String(params.key ?? "");
  const allowNotMatch = String(params.allowNotMatch ?? "") === "1";
  if (!key || params[key] == null) return c.json({ code: true, data: null });
  const result = await resolveParsePath(c, String(params[key]), allowNotMatch);
  if (!result.ok) return c.json({ code: false, data: result.error });
  return c.json({ code: true, data: result.path });
});

explorerPreviewApi.all("/autoPathParse/parseArr", async (c) => {
  const params = await reqParams(c);
  const key = String(params.key ?? "");
  const allowNotMatch = String(params.allowNotMatch ?? "") === "1";
  if (!key || params[key] == null) return c.json({ code: true, data: [] });
  let arr: any[] = [];
  try {
    arr = JSON.parse(String(params[key]));
  } catch {
    return c.json({ code: true, data: params[key] });
  }
  if (!Array.isArray(arr)) return c.json({ code: true, data: params[key] });
  const out: any[] = [];
  for (const item of arr) {
    if (item && typeof item === "object" && typeof item.path === "string") {
      const result = await resolveParsePath(c, item.path, allowNotMatch);
      out.push({ ...item, path: result.ok ? result.path : item.path });
    } else {
      out.push(item);
    }
  }
  return c.json({ code: true, data: out });
});

explorerPreviewApi.all("/autoPathParse/parseAuto", (c) => {
  return c.json({ code: true, data: "ok" });
});

explorerPreviewApi.all("/api/view", async (c) => {
  const params = await reqParams(c);
  if (!params.path) return c.json({ code: false, data: "explorer.share.errorParam" });
  const check = await checkFileViewToken(c, params);
  if (!check.ok) return c.json({ code: false, data: check.error });
  return c.json({ code: true, data: "ok" });
});

explorerPreviewApi.all("/api/checkAccessToken", async (c) => {
  const params = await reqParams(c);
  const check = await checkFileViewToken(c, params);
  if (!check.ok) return c.json({ code: false, data: check.error });
  return c.json({ code: true, data: "ok" });
});

explorerPreviewApi.all("/download", (c) => fileOutHandler(c, "attachment"));

explorerPreviewApi.all("/fileProxy", (c) => fileOutHandler(c, "inline"));

explorerPreviewApi.all("/image", (c) => fileOutHandler(c, "inline"));

export { explorerPreviewApi };
