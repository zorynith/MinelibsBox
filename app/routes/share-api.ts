/**
 * 分享外链公开路由 (explorer/share/*), 从 share-api.ts 拆出。
 */
/**
 * 分享路由：explorer/share/*（外链落地页，公开）+ explorer/userShare/*（分享管理，需登录）
 *
 * 复刻 001 的 explorer/share 与 explorer/userShare 控制器。
 * 前端契约（decoded from static/app/dist）：
 *  - 外链落地页 hash 路由 `#s/<shareHash>`，落地页 pathModel 所有请求自动附带 shareID=<shareHash>。
 *  - 落地页 API：get / pathList / pathInfo / fileOut / fileOutBy / fileDownload / fileGet / fileSave /
 *    fileUpload / mkdir / mkfile / pathRename / pathDelete / report / zipDownload / unzipList。
 *  - 管理 API：userShare/get|add|edit|del|shareDisplay|shareExit（POST form，accessToken 自动带上）。
 *  - 错误码：30100 不存在、30101 过期、30102 下载超限、30103 需登录、30104 需密码。
 */
import { sha256Hex } from "../lib/hash";
import { Hono } from "hono";
import { authOptional, authRequired, getSessionId } from "../lib/auth";
import type { AuthUser } from "../lib/auth";
import { getUserById, addAuditLog, getSetting, getUserOption, setUserOption } from "../lib/db";
import { getAppHost } from "../lib/user-system";
import { apiSignMake } from "../lib/api-sign";
import { t } from "../lib/i18n";
import { getUserFileKey, listDirectory, getFileMimeType, keyFromBase } from "../lib/r2";
import { resolveFileSource, pathSourceID } from "../lib/source";
import type { SourceRef } from "../lib/source";
import { ioClientOf } from "../lib/io";
import { getGroupAuthValue, hasAuth, sourceAuthValueOf, AUTH_SHARE } from "../lib/source-auth";
import { roleAllowsAction } from "../lib/auth-role";
import { sizeFormat, gbLimit } from "../lib/limit";
import { md5, mcryptDecode, mcryptEncode } from "../lib/mcrypt";
import JSZip from "jszip";
import { readZipCentralDirectory } from "../lib/zip-central";
import type { ZipCentralRangeResult } from "../lib/zip-central";
import { safeZipEntryName, zipDecodeFileName, parseZipInnerPath } from "../lib/zip-path";
import { applyEpubReaderCovers } from "../lib/file-thumb";
import { nowSec, toUnix } from "../lib/time";
import type { ShareRow } from "../lib/share";
import {
  shareOptions,
  getShareByHash,
  getShareById,
  getShareBySourcePath,
  listUserShares,
  addShare,
  editShare,
  removeShares,
  incNumView,
  incNumDownload,
  generateShareHash,
  normShareSourcePath,
  resolveShareSource,
  resolveShareStorage,
  shareLinkRoot,
  getUnlockedShares,
  setSharePassUnlocked,
  parsePublishPath,
} from "../lib/share";
import { parseAuthTo, getShareToList, replaceShareTo, removeShareToByShareIds } from "../lib/share-to";
import { sendCheckAuth, sendShareSiteAppend } from "./shareout-api";
import { reqParams } from "../lib/http";
import { L, shareStreamBytes, shareJoinRel, shareKeyOf, shareHeadOf, shareReadBytes, shareListDir, shareFolderStats, shareLinkPathInfo, shareStorageKey, toRealPath, parseShareID, parseShareLinkRel, joinShareRealPath, decodeSharePassword, maskName, shareUserInfo, shareCanEdit, shareItemInfo, buildSharePageData, buildManageShareInfo, shareError, initShare, authCheck, shareFileOutHandler, tipsHtml, parseDataArr, extractShareID, checkSetAuthAllow, resolveShareSourceForUser, shareZipList, shareRangeRead, shareZipObject, shareFileGetZipInner, shareUnzipListHandler, shareTargetMake, myShareList } from "../lib/share-core";
import { parseShareItemPath, listUserShareVirtual, getUserGroupIds, getUserRootGroup, getUserGroupTree, listShareToMeForUser, shareToMeItemMake, shareToMeUserItem, shareToMeGroupUserItem, listShareToMeRoot, listShareToMeByUser, listShareToMeByGroup, listShareToMeVirtual, parseJsonArray, getUserShareHide, shareToMeListMake, listShareToMeUserRoot, userShareGroupGet, userShareUserGet, shareToMeDispatch, link, linkFile, linkSafe, linkOut, shareItemFileOut, listShareItemDir, decodeBase64, mergeChunks, listAllKeys, deleteR2Directory, SHARE_CLIP_COOKIE, b64encode, b64decode, getShareClip, setShareClip, clearShareClip, shareRelKey, shareDestConflict, uniqueShareName, deleteShareEntry, copyShareEntry, moveShareEntry, runSharePaste, shareZipCollect } from "../lib/share-virtual";
import type { Vars, AppContext, InitResult } from "../lib/share-core";
import type { ShareItemUser, ShareListItem } from "../lib/share-virtual";

const shareApi = new Hono<{ Bindings: Env; Variables: Vars }>();

shareApi.use("/share/*", authOptional);

shareApi.all("/share/file", async (c) => {
  const params = await reqParams(c);
  const hash = typeof params.hash === "string" ? params.hash : "";
  if (!hash || hash.length > 5000) return c.json({ code: false, data: L.pathNotExists });
  const pass = (await getSetting(c.env.DB, "systemPassword", true)) || "";
  const path = hash ? mcryptDecode(hash, pass) : "";
  if (!path) return c.json({ code: false, data: "common.pathNotExists" });
  const isDownload = String(params.download ?? "") === "1";
  const downFilename = typeof params.downFilename === "string" ? params.downFilename : "";
  const rawName = typeof params.name === "string" ? params.name.replace(/^\/+/, "") : "";
  const name = downFilename || rawName || undefined;
  const { fileOutHandler } = await import("../lib/explorer-core");
  return fileOutHandler(c, isDownload ? "attachment" : "inline", { path, name });
});

shareApi.all("/share/get", async (c) => {
  const params = await reqParams(c);
  const init = await initShare(c, params);
  if (!init.ok) return init.response;
  await incNumView(c.env.DB, init.share.shareID);
  const data = await buildSharePageData(c.env, init.share, init.owner, init.source, init.storage);
  if (data.sourceInfo) await applyEpubReaderCovers(c.env.DB, [data.sourceInfo as Record<string, any>], getAppHost(c));
  return c.json({ code: 1, data });
});

shareApi.all("/share/pathList", async (c) => {
  const params = await reqParams(c);
  const init = await initShare(c, params);
  if (!init.ok) return init.response;
  const { share, owner, source, storage } = init;

  const rawPath = typeof params.path === "string" ? params.path : "";
  const rel = parseShareLinkRel(share, rawPath);
  if (rel === null) return c.json({ code: false, data: L.noPermission });

  const fullDir = shareJoinRel(storage.relPath, rel, true);
  const virtualDir = shareLinkRoot(share.shareHash) + (rel ? rel.replace(/\/+$/, "") + "/" : "");
  const canEdit = await shareCanEdit(c.env, share);

  try {
    const list = await shareListDir(c.env, owner, storage.source, fullDir);
    if (!list) return c.json({ code: false, data: L.pathNotExists });
    const { folders, files } = list;

    const folderList = folders
      .filter((f) => f.name && !f.name.startsWith("."))
      .map((f) =>
        shareItemInfo(share, source.name, {
          name: f.name,
          relPath: (rel ? rel.replace(/\/+$/, "") + "/" : "") + f.name,
          isFolder: true,
          size: 0,
          modifyTime: new Date().toISOString(),
          canEdit,
        })
      );

    const fileList = files
      .filter((f) => f.name !== ".keep" && !f.name.startsWith("."))
      .map((f) =>
        shareItemInfo(share, source.name, {
          name: f.name,
          relPath: (rel ? rel.replace(/\/+$/, "") + "/" : "") + f.name,
          isFolder: false,
          size: f.size,
          modifyTime: f.uploaded ? f.uploaded : new Date().toISOString(),
          canEdit,
        })
      );

    await applyEpubReaderCovers(c.env.DB, fileList, getAppHost(c));

    const curRel = rel.replace(/\/+$/, "");
    const current = {
      name: curRel ? curRel.split("/").pop()! : source.name,
      path: virtualDir,
      pathDisplay: source.name + (curRel ? "/" + curRel : "") + "/",
      type: "folder",
      isFolder: true,
      isWriteable: canEdit,
      isReadable: true,
    };

    const totalNum = folderList.length + fileList.length;
    return c.json({
      code: 1,
      data: {
        current,
        folderList,
        fileList,
        groupList: [],
        pageInfo: { totalNum, pageNum: 500, page: 1, pageTotal: 1 },
        thisPath: rawPath || shareLinkRoot(share.shareHash),
      },
    });
  } catch (err: any) {
    return c.json({ code: false, data: err.message });
  }
});

shareApi.all("/share/pathInfo", async (c) => {
  const params = await reqParams(c);
  const init = await initShare(c, params);
  if (!init.ok) return init.response;
  const { share, owner, source, storage } = init;

  const items = parseDataArr(params.dataArr);
  if (items.length === 0) return c.json({ code: false, data: L.error });

  const canEdit = await shareCanEdit(c.env, share);
  const result: Record<string, unknown>[] = [];
  for (const item of items) {
    const rel = parseShareLinkRel(share, item.path);
    if (rel === null) continue;
    // 空 rel 表示分享源本身（文件分享的根路径）
    const isFolder = rel.endsWith("/") || (rel === "" && init.source.type === "folder");
    const fullRel = shareJoinRel(storage.relPath, rel, isFolder);
    const name = rel === "" ? source.name : rel.replace(/\/+$/, "").split("/").pop() || "";
    if (isFolder) {
      const list = await shareListDir(c.env, owner, storage.source, fullRel);
      if (!list || (list.folders.length === 0 && list.files.length === 0)) continue;
      result.push(
        shareItemInfo(share, source.name, {
          name,
          relPath: rel.replace(/\/+$/, ""),
          isFolder: true,
          size: 0,
          modifyTime: new Date().toISOString(),
          canEdit,
        })
      );
    } else {
      const head = await shareHeadOf(c.env, owner, storage.source, fullRel);
      if (!head) continue;
      const info = shareItemInfo(share, source.name, {
        name,
        relPath: rel,
        isFolder: false,
        size: head.size,
        modifyTime: head.lastModified || new Date().toISOString(),
        canEdit,
      });
      const outerAuth = (share as unknown as { __outerAuth?: string }).__outerAuth;
      const canDownload = shareOptions(share).notDownload !== "1" || !!outerAuth;
      if (canDownload) {
        const fileOutPath = shareLinkRoot(share.shareHash) + rel;
        info["downloadPath"] =
          `explorer/share/fileOut?shareID=${encodeURIComponent(share.shareHash)}` +
          `&path=${encodeURIComponent(fileOutPath)}` +
          `&name=${encodeURIComponent("/" + name)}`;
      }
      result.push(info);
    }
  }

  if (items.length === 1) {
    if (result.length === 0) return c.json({ code: false, data: L.pathNotExists });
    return c.json({ code: 1, data: result[0] });
  }
  return c.json({ code: 1, data: result });
});

shareApi.all("/share/fileOut", (c) => shareFileOutHandler(c, "inline"));

shareApi.all("/share/fileDownload", (c) => shareFileOutHandler(c, "attachment"));

shareApi.all("/share/link", async (c) => {
  const params = await reqParams(c);
  const path = typeof params.path === "string" ? params.path : "";
  if (!path) return c.text("");
  return c.text(await link(c.env, getAppHost(c), path, typeof params.downFilename === "string" ? params.downFilename : ""));
});

shareApi.all("/share/linkFile", async (c) => {
  const params = await reqParams(c);
  const file = typeof params.file === "string" ? params.file : "";
  if (!file) return c.text("");
  return c.text(await linkFile(c.env, getAppHost(c), file, typeof params.addParam === "string" ? params.addParam : ""));
});

shareApi.all("/share/linkSafe", async (c) => {
  const params = await reqParams(c);
  const path = typeof params.path === "string" ? params.path : "";
  if (!path) return c.text("");
  const user = c.get("currentUser") as AuthUser | undefined;
  return c.text(await linkSafe(c, user, path, typeof params.downFilename === "string" ? params.downFilename : ""));
});

shareApi.all("/share/linkOut", async (c) => {
  const params = await reqParams(c);
  const path = typeof params.path === "string" ? params.path : "";
  if (!path) return c.text("");
  const token = params.token === "1" || params.token === "true" || params.token === true;
  return c.text(await linkOut(c, path, token));
});

shareApi.all("/share/fileOutBy", async (c) => {
  // 文档内相对资源：path 指向分享文档，add 为相对父级路径
  const params = await reqParams(c);
  const init = await initShare(c, params);
  if (!init.ok) return await tipsHtml(c, init.response);
  const { share, owner, storage } = init;
  const rel = parseShareLinkRel(share, typeof params.path === "string" ? params.path : "");
  if (rel === null) return c.json({ code: false, data: L.noPermission });

  let realRel = rel;
  if (typeof params.add === "string" && params.add) {
    const add = params.add.replace(/^\/+/, "").replace(/\\/g, "/");
    const parent = rel.replace(/\/[^/]*$/, "");
    realRel = (parent ? parent + "/" : "") + add;
  }

  const errMsg = authCheck(c, share, "fileout", params);
  if (errMsg) return await tipsHtml(c, c.json({ code: false, data: errMsg }));

  const fullRel = shareJoinRel(storage.relPath, realRel);
  const io = storage.source ? ioClientOf(storage.source) : null;
  const key = shareKeyOf(owner, storage.source, fullRel);

  const name = realRel.split("/").filter(Boolean).pop() || "file";
  const headers = new Headers();
  headers.set("Content-Type", getFileMimeType(name));
  headers.set("Content-Disposition", `inline; filename="${encodeURIComponent(name)}"`);
  headers.set("Cache-Control", "public, max-age=3600");

  if (io) {
    const g = await io.get(key).catch(() => null);
    if (!g) return await tipsHtml(c, c.json({ code: false, data: L.pathNotExists }));
    if (g.contentType) headers.set("Content-Type", g.contentType);
    return new Response(g.body, { headers });
  }
  const obj = await c.env.FILES.get(key).catch(() => null);
  if (!obj) return await tipsHtml(c, c.json({ code: false, data: L.pathNotExists }));
  obj.writeHttpMetadata(headers);
  return new Response(obj.body, { headers });
});

shareApi.all("/share/fileGet", async (c) => {
  const params = await reqParams(c);
  const init = await initShare(c, params);
  if (!init.ok) return init.response;
  const { share, owner, storage } = init;
  const errMsg = authCheck(c, share, "fileget", params);
  if (errMsg) return c.json({ code: false, data: errMsg });

  const path = typeof params.path === "string" ? params.path : "";
  // zip 预览面板内条目: path 是完整 unzipList URL 串
  const zipRes = await shareFileGetZipInner(c, share, owner, storage, path);
  if (zipRes) return zipRes;

  const rel = parseShareLinkRel(share, path);
  if (rel === null) return c.json({ code: false, data: L.pathNotExists });
  // 空 rel 表示分享源本身（文件分享的根路径）
  const fullRel = shareJoinRel(storage.relPath, rel);
  const bytes = await shareReadBytes(c.env, owner, storage.source, fullRel);
  if (!bytes) return c.json({ code: false, data: L.pathNotExists });
  const head = await shareHeadOf(c.env, owner, storage.source, fullRel);

  const name = rel.split("/").filter(Boolean).pop() || (rel === "" ? share.title : "");
  const content = new TextDecoder().decode(bytes);
  return c.json({
    code: 1,
    data: {
      name,
      path: shareLinkRoot(share.shareHash) + rel,
      pathDisplay: share.title + "/" + rel,
      ext: name.includes(".") ? name.split(".").pop()!.toLowerCase() : "",
      size: head?.size ?? bytes.byteLength,
      charset: "utf-8",
      base64: "0",
      pageInfo: { page: 1, pageNum: 1, pageTotal: 1 },
      content,
    },
  });
});

shareApi.all("/share/fileSave", async (c) => {
  const params = await reqParams(c);
  const init = await initShare(c, params);
  if (!init.ok) return init.response;
  const { share, owner } = init;
  const errMsg = authCheck(c, share, "filesave", params);
  if (errMsg) return c.json({ code: false, data: errMsg });

  const rel = parseShareLinkRel(share, typeof params.path === "string" ? params.path : "");
  if (rel === null) return c.json({ code: false, data: L.pathNotExists });
  let content = typeof params.content === "string" ? params.content : "";
  if (params.base64 === "1") content = decodeBase64(content);
  const realPath = joinShareRealPath(share.sourcePath, rel);
  const key = shareStorageKey(owner.username, realPath);
  await c.env.FILES.put(key, content);
  await addAuditLog(c.env.DB, "shareFileSave", owner.id, realPath, null, null, null);
  return c.json({ code: 1, data: "ok", info: shareLinkRoot(share.shareHash) + rel });
});

shareApi.all("/share/mkdir", async (c) => {
  const params = await reqParams(c);
  const init = await initShare(c, params);
  if (!init.ok) return init.response;
  const { share, owner } = init;
  const errMsg = authCheck(c, share, "mkdir", params);
  if (errMsg) return c.json({ code: false, data: errMsg });

  const rel = parseShareLinkRel(share, typeof params.path === "string" ? params.path : "");
  if (rel === null) return c.json({ code: false, data: L.noPermission });
  const realDir = joinShareRealPath(share.sourcePath, rel, true);
  await c.env.FILES.put(getUserFileKey(owner.username, realDir + ".keep"), "");
  return c.json({ code: 1, data: "ok", info: realDir });
});

shareApi.all("/share/mkfile", async (c) => {
  const params = await reqParams(c);
  const init = await initShare(c, params);
  if (!init.ok) return init.response;
  const { share, owner } = init;
  const errMsg = authCheck(c, share, "mkfile", params);
  if (errMsg) return c.json({ code: false, data: errMsg });

  const rel = parseShareLinkRel(share, typeof params.path === "string" ? params.path : "");
  if (rel === null || !rel) return c.json({ code: false, data: L.pathNotExists });
  let content = typeof params.content === "string" ? params.content : "";
  if (params.base64 === "1") content = decodeBase64(content);
  const realPath = joinShareRealPath(share.sourcePath, rel);
  await c.env.FILES.put(shareStorageKey(owner.username, realPath), content);
  return c.json({ code: 1, data: "ok", info: shareLinkRoot(share.shareHash) + rel });
});

shareApi.all("/share/pathRename", async (c) => {
  const params = await reqParams(c);
  const init = await initShare(c, params);
  if (!init.ok) return init.response;
  const { share, owner } = init;
  const errMsg = authCheck(c, share, "pathrename", params);
  if (errMsg) return c.json({ code: false, data: errMsg });

  const rel = parseShareLinkRel(share, typeof params.path === "string" ? params.path : "");
  const newName = typeof params.newName === "string" ? params.newName : "";
  if (rel === null || !rel || !newName || newName.includes("/")) return c.json({ code: false, data: "参数错误" });

  // 001 explorerIndex::pathAllowCheck: 非法字符
  const notAllow = ["/", "\\", ":", "*", "?", '"', "<", ">", "|"];
  const checkedName = [...newName].map((ch) => (notAllow.includes(ch) ? "_" : ch)).join("");
  if (checkedName !== newName) {
    return c.json({ code: false, data: t("explorer.charNoSupport") + notAllow.join(",") });
  }

  const isFolder = rel.endsWith("/");
  const realPath = joinShareRealPath(share.sourcePath, rel, isFolder);
  const parent = realPath.substring(0, realPath.lastIndexOf("/") + 1);
  const newPath = parent + newName + (isFolder ? "/" : "");
  const oldKey = shareStorageKey(owner.username, realPath);
  const newKey = getUserFileKey(owner.username, newPath);

  // 001 pathRename: 目标已存在则失败 (避免静默覆盖)
  if (newKey !== oldKey) {
    let exists = false;
    if (isFolder) {
      const prefix = newKey.endsWith("/") ? newKey : newKey + "/";
      const listed = await c.env.FILES.list({ prefix, limit: 1 });
      exists = listed.objects.length > 0 || (listed.delimitedPrefixes || []).length > 0;
    } else {
      exists = !!(await c.env.FILES.head(newKey).catch(() => null));
    }
    if (exists) return c.json({ code: false, data: "explorer.pathExists" });
  }

  if (isFolder) {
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
  return c.json({ code: 1, data: "ok", info: shareLinkRoot(share.shareHash) + (newPath.startsWith("/") ? newPath.slice(1) : newPath) });
});

shareApi.all("/share/pathDelete", async (c) => {
  const params = await reqParams(c);
  const init = await initShare(c, params);
  if (!init.ok) return init.response;
  const { share, owner } = init;
  const errMsg = authCheck(c, share, "pathdelete", params);
  if (errMsg) return c.json({ code: false, data: errMsg });

  const items = parseDataArr(params.dataArr);
  if (items.length === 0) return c.json({ code: false, data: "参数错误" });
  for (const item of items) {
    const rel = parseShareLinkRel(share, item.path);
    if (rel === null) return c.json({ code: false, data: L.noPermission });
    const isFolder = rel.endsWith("/");
    const realPath = joinShareRealPath(share.sourcePath, rel, isFolder);
    const key = shareStorageKey(owner.username, realPath);
    if (isFolder) {
      await deleteR2Directory(c.env.FILES, key.endsWith("/") ? key : key + "/");
    } else {
      await c.env.FILES.delete(key);
    }
  }
  return c.json({ code: 1, data: "ok" });
});

shareApi.all("/share/pathCopy", async (c) => {
  const params = await reqParams(c);
  const init = await initShare(c, params);
  if (!init.ok) return init.response;
  const errMsg = authCheck(c, init.share, "pathcopy", params);
  if (errMsg) return c.json({ code: false, data: errMsg });
  const items = parseDataArr(params.dataArr);
  if (items.length === 0) return c.json({ code: false, data: L.error });
  for (const it of items) {
    if (parseShareLinkRel(init.share, it.path) === null) return c.json({ code: false, data: L.noPermission });
  }
  setShareClip(c, "copy", items);
  return c.json({ code: 1, data: "复制成功" });
});

shareApi.all("/share/pathCute", async (c) => {
  const params = await reqParams(c);
  const init = await initShare(c, params);
  if (!init.ok) return init.response;
  const errMsg = authCheck(c, init.share, "pathcute", params);
  if (errMsg) return c.json({ code: false, data: errMsg });
  const items = parseDataArr(params.dataArr);
  if (items.length === 0) return c.json({ code: false, data: L.error });
  for (const it of items) {
    if (parseShareLinkRel(init.share, it.path) === null) return c.json({ code: false, data: L.noPermission });
  }
  setShareClip(c, "cute", items);
  return c.json({ code: 1, data: "剪切成功" });
});

shareApi.all("/share/pathPast", async (c) => {
  const params = await reqParams(c);
  const init = await initShare(c, params);
  if (!init.ok) return init.response;
  const errMsg = authCheck(c, init.share, "pathpast", params);
  if (errMsg) return c.json({ code: false, data: errMsg });
  const clip = getShareClip(c);
  if (clip.list.length === 0) return c.json({ code: false, data: "剪贴板为空" });
  const res = await runSharePaste(c, init, params, clip.type === "cute" ? "cute" : "copy", clip.list);
  if (clip.type === "cute") clearShareClip(c);
  return res;
});

shareApi.all("/share/pathCopyTo", async (c) => {
  const params = await reqParams(c);
  const init = await initShare(c, params);
  if (!init.ok) return init.response;
  const errMsg = authCheck(c, init.share, "pathcopyto", params);
  if (errMsg) return c.json({ code: false, data: errMsg });
  return runSharePaste(c, init, params, "copy", parseDataArr(params.dataArr));
});

shareApi.all("/share/pathCuteTo", async (c) => {
  const params = await reqParams(c);
  const init = await initShare(c, params);
  if (!init.ok) return init.response;
  const errMsg = authCheck(c, init.share, "pathcuteto", params);
  if (errMsg) return c.json({ code: false, data: errMsg });
  return runSharePaste(c, init, params, "cute", parseDataArr(params.dataArr));
});

shareApi.post("/share/fileUpload", async (c) => {
  const params = await reqParams(c);
  // filter/limit::checkUpload - 上传大小限制 (001 过滤器先于分享初始化/权限校验执行)
  {
    const uploadMax = await gbLimit(c.env.DB, "ignoreFileSize");
    const inputSize = parseFloat(String(params.size ?? "0")) || 0;
    if (inputSize && uploadMax && inputSize > uploadMax) {
      return c.json({ code: false, data: t("explorer.filter.uploadSizeLimit") + sizeFormat(uploadMax) });
    }
  }
  const init = await initShare(c, params);
  if (!init.ok) return init.response;
  const { share, owner } = init;
  const errMsg = authCheck(c, share, "fileupload", params);
  if (errMsg) return c.json({ code: false, data: errMsg });

  const contentType = c.req.header("Content-Type") || "";
  let path = "/", name = "", size = 0, chunk = 0, chunks = 1, chunkSizeParam = 0, checkType = "";
  let file: File | null = null;

  const isMultipart = contentType.includes("multipart/form-data");
  const isUrlencoded = contentType.includes("application/x-www-form-urlencoded");
  if (!isMultipart && !isUrlencoded) {
    // sendAsBinary 模式: 表单参数拼入 URL query, 请求体为文件二进制流
    // (浏览器请求 Content-Type 为文件自身 MIME, 如 text/plain; 而非 application/octet-stream)
    const q = c.req.query();
    path = q.path || "/";
    name = q.name || "";
    size = parseInt(q.size || "0", 10);
    chunk = parseInt(q.chunk || "0", 10);
    chunks = parseInt(q.chunks || "1", 10);
    chunkSizeParam = parseInt(q.chunkSize || "0", 10);
    checkType = q.checkType || "";
    if (name) {
      const buf = await c.req.arrayBuffer();
      file = new File([buf], name, { type: q.type || "application/octet-stream" });
    }
  } else {
    const body = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>;
    const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string) : "");
    path = str("path") || "/";
    name = str("name");
    size = parseInt(str("size") || "0", 10);
    chunk = parseInt(str("chunk") || "0", 10);
    chunks = parseInt(str("chunks") || "1", 10);
    chunkSizeParam = parseInt(str("chunkSize") || "0", 10);
    checkType = str("checkType");
    file = body["file"] instanceof File ? (body["file"] as File) : null;
  }
  if (chunkSizeParam > 0 && size > 0 && chunkSizeParam >= size) chunks = 1;

  if (checkType) {
    return c.json({
      code: 1,
      data: "success",
      info: {
        checkChunkArray: {},
        checkFileHash: { hashSimple: null, hashMd5: null },
        uploadLinkInfo: false,
        uploadToKod: true,
        uploadChunkSize: "10",
        kodDriverType: "Local",
      },
    });
  }
  if (!file) return c.json({ code: false, data: "No file" });

  const rel = parseShareLinkRel(share, path);
  if (rel === null) return c.json({ code: false, data: L.noPermission });
  const realDir = joinShareRealPath(share.sourcePath, rel, true);
  const fileName = name || file.name;
  const key = getUserFileKey(owner.username, realDir + fileName);

  try {
    if (chunks > 1) {
      // 分片上传: 每个分片独立暂存为临时对象, 全部到达后按序流式合并,
      // 规避 R2 multipart 每 part 最小 5MiB 的限制(前端默认分片仅 2MB)。
      const sessionId = await sha256Hex(`${owner.username}|${realDir}|${fileName}|${size}`);
      const tmpPrefix = getUserFileKey(owner.username, `/.upload_tmp/${sessionId}/`);
      const chunkKey = `${tmpPrefix}chunk_${chunk}`;
      const mergedKey = `${tmpPrefix}merged`;

      if (chunk === 0 && (await c.env.FILES.head(mergedKey))) {
        const staleKeys = await listAllKeys(c.env.FILES, tmpPrefix);
        if (staleKeys.length > 0) await c.env.FILES.delete(staleKeys);
      }

      await c.env.FILES.put(chunkKey, file.stream(), { httpMetadata: { contentType: file.type || getFileMimeType(fileName) } });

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
        return c.json({ code: 1, data: `chunk_success_${chunk}` });
      }

      const mergedObj = await c.env.FILES.head(mergedKey);
      if (!mergedObj) {
        try {
          await mergeChunks(c.env.FILES, chunkKeys, size, key, { httpMetadata: { contentType: file.type || getFileMimeType(fileName) } });
          await c.env.FILES.put(mergedKey, "1");
        } catch (err) {
          if (!(await c.env.FILES.head(mergedKey))) throw err;
        }
      }

      const tmpKeys = await listAllKeys(c.env.FILES, tmpPrefix);
      if (tmpKeys.length > 0) await c.env.FILES.delete(tmpKeys);
    } else {
      await c.env.FILES.put(key, file.stream(), { httpMetadata: { contentType: file.type || getFileMimeType(fileName) } });
    }
    await addAuditLog(c.env.DB, "shareUpload", owner.id, realDir + fileName, null, null, `Size: ${size || file.size}`);
    return c.json({ code: 1, data: "上传成功", info: shareLinkRoot(share.shareHash) + rel.replace(/\/+$/, "") + "/" + fileName });
  } catch (err: any) {
    return c.json({ code: false, data: err.message });
  }
});

shareApi.all("/share/report", async (c) => {
  const params = await reqParams(c);
  const init = await initShare(c, params);
  if (!init.ok) return init.response;
  await addAuditLog(c.env.DB, "shareReport", null, init.share.sourcePath, null, null, `type:${params.type || ""} desc:${params.desc || ""}`);
  return c.json({ code: true, data: "OK" });
});

shareApi.all("/share/zipDownload", async (c) => {
  const params = await reqParams(c);
  const init = await initShare(c, params);
  if (!init.ok) return init.response;
  const errMsg = authCheck(c, init.share, "zipdownload", params);
  if (errMsg) return c.json({ code: false, data: errMsg });
  if (String(params.zipClient) !== "1") return c.json({ code: false, data: "暂不支持" });

  const items = parseDataArr(params.dataArr);
  if (items.length === 0) return c.json({ code: false, data: L.error });
  const out: Record<string, unknown>[] = [];
  for (const it of items) {
    const rel = parseShareLinkRel(init.share, it.path);
    if (rel === null) continue;
    const name = rel ? rel.replace(/\/+$/, "").split("/").pop()! : init.source.name;
    await shareZipCollect(c, init.owner, init.share, init.source, init.storage, rel, "/" + name, out);
  }
  return c.json({ code: true, data: out });
});

shareApi.all("/share/unzipList", shareUnzipListHandler);

shareApi.all("/share/unzipListHash", shareUnzipListHandler);

shareApi.all("/share/fileGetHash", async (c) => {
  const params = await reqParams(c);
  const init = await initShare(c, params);
  if (!init.ok) return init.response;
  const { share, owner, storage } = init;
  const errMsg = authCheck(c, share, "fileget", params);
  if (errMsg) return c.json({ code: false, data: errMsg });
  const path = typeof params.path === "string" ? params.path : "";
  const zipRes = await shareFileGetZipInner(c, share, owner, storage, path);
  if (zipRes) return zipRes;
  return c.json({ code: false, data: L.pathNotExists });
});

shareApi.all("/share/fileDownloadRemove", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = typeof params.path === "string" ? params.path : "";
  if (!user || !path) return c.json({ code: false, data: L.pathNotExists });
  const src = await resolveFileSource(c.env, user, path);
  if (!src.ok) return c.json({ code: false, data: src.error });
  const key = keyFromBase(src.source.baseKey, src.relPath);
  const obj = await c.env.FILES.get(key).catch(() => null);
  if (!obj) return c.json({ code: false, data: L.pathNotExists });
  const name = path.split("/").filter(Boolean).pop() || "archive.zip";
  await c.env.FILES.delete(key).catch(() => undefined);
  const headers = new Headers();
  headers.set("Content-Type", "application/zip");
  headers.set("Content-Disposition", `attachment; filename="${encodeURIComponent(name)}"`);
  headers.set("Cache-Control", "no-store");
  obj.writeHttpMetadata(headers);
  return new Response(obj.body, { headers });
});

export { shareApi };
