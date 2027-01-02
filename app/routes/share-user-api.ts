/**
 * 分享管理路由 (explorer/userShare*, userShareGroup/User), 从 share-api.ts 拆出。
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

const userShareApi = new Hono<{ Bindings: Env; Variables: Vars }>();

userShareApi.use("/userShare/*", async (c, next) => {
  const user = c.get("currentUser");
  if (!user) return next();
  const act = new URL(c.req.url).pathname.split("/").filter(Boolean).pop() || "";
  const allowed = await roleAllowsAction(c.env.DB, user, "explorer.userShare", act);
  if (!allowed) return c.json({ code: false, data: L.noPermission });
  return next();
});

userShareApi.use("/userShare/*", authRequired);

userShareApi.use("/userShareGroup/*", authRequired);

userShareApi.use("/userShareUser/*", authRequired);

userShareApi.all("/userShare/get", async (c) => {
  const user = c.get("currentUser")!;
  const params = await reqParams(c);
  const path = typeof params.path === "string" ? params.path : "";
  if (!path) return c.json({ code: true, data: false });

  // "我分享的"/"外链分享" 列表里的项 path 是 {shareItem:<id>} 虚拟路径（非真实 sourcePath），
  // 编辑分享/快速复制外链时前端会据此调用，这里先解析虚拟路径按 shareID 直查，避免误判为"无分享"。
  let share: ShareRow | null = null;
  const itemMatch = path.match(/^\{shareItem:(\d+)\}/);
  if (itemMatch) {
    const item = await getShareById(c.env.DB, parseInt(itemMatch[1], 10));
    if (item && item.userID === user.id) share = item;
  } else {
    share = await getShareBySourcePath(c.env.DB, user.id, path);
  }
  if (!share) return c.json({ code: true, data: false });

  const source = await resolveShareSourceForUser(c.env, user, share.sourcePath);
  return c.json({ code: true, data: await buildManageShareInfo(c.env, share, source) });
});

userShareApi.all("/userShare/add", async (c) => {
  const user = c.get("currentUser")!;
  const params = await reqParams(c);
  const path = typeof params.path === "string" ? params.path : "";
  if (!path) return c.json({ code: false, data: "参数错误" });
  // 保险箱内容不支持分享 (001 listSafe.authCheck)
  if (path.startsWith("{block:safe}")) return c.json({ code: false, data: "保险箱内容不支持分享" });
  const isLink = String(params.isLink) === "1" ? 1 : 0;

  // 解析分享源（个人空间/部门空间/io 挂载），部门/io 保留虚拟前缀
  const srcRes = await resolveFileSource(c.env, user, path);
  if (!srcRes.ok) return c.json({ code: false, data: L.pathNotExists });
  const src = srcRes.source;
  const relPath = srcRes.relPath;

  // 001 explorer/auth.class.php: 创建分享需角色权限点(explorer.share/shareLink) + 文档 share 位
  if (!(await roleAllowsAction(c.env.DB, user as AuthUser, "explorer.userShare", "add"))) {
    return c.json({ code: false, data: L.noPermission });
  }
  const shareAuthValue = await sourceAuthValueOf(c.env, user as AuthUser, src, pathSourceID(path), relPath);
  if (!hasAuth(shareAuthValue, AUTH_SHARE)) {
    return c.json({ code: false, data: L.noPermission });
  }

  const srcIsFolder = relPath.endsWith("/");
  const existKey = keyFromBase(src.baseKey, relPath);
  const srcIo = src.type === "io" ? ioClientOf(src) : null;
  if (srcIsFolder) {
    const prefix = existKey.endsWith("/") ? existKey : existKey + "/";
    if (srcIo) {
      const listed = await srcIo.list(prefix).catch(() => null);
      if (!listed || (listed.folders.length === 0 && listed.files.length === 0)) return c.json({ code: false, data: L.pathNotExists });
    } else {
      const listed = await c.env.FILES.list({ prefix, limit: 1 });
      if (listed.objects.length === 0 && (listed.delimitedPrefixes || []).length === 0) return c.json({ code: false, data: L.pathNotExists });
    }
  } else {
    if (srcIo) {
      const head = await srcIo.head(existKey).catch(() => null);
      if (!head) return c.json({ code: false, data: L.pathNotExists });
    } else {
      const obj = await c.env.FILES.head(existKey);
      if (!obj) return c.json({ code: false, data: L.pathNotExists });
    }
  }
  const srcName = relPath === "/" ? src.displayName : relPath.split("/").filter(Boolean).pop() || "";
  const sourcePath = src.type === "group" ? `{source:${src.sourceId}}${relPath}` : src.type === "io" ? `{io:${src.sourceId}}${relPath}` : relPath;
  const source: { type: "folder" | "file"; name: string; realPath: string } = { type: srcIsFolder ? "folder" : "file", name: srcName, realPath: sourcePath };

  let options: Record<string, any> = {};
  if (typeof params.options === "string" && params.options) {
    try {
      const o = JSON.parse(params.options);
      if (o && typeof o === "object") options = o;
    } catch {
      /* ignore */
    }
  }

  if (isLink) {
    const shareLinkAllow = (await getSetting(c.env.DB, "shareLinkAllow")) ?? "1";
    if (shareLinkAllow === "0") return c.json({ code: false, data: "外链分享已关闭" });
    const password = typeof params.password === "string" ? params.password : "";
    const allowEmpty = (await getSetting(c.env.DB, "shareLinkPasswordAllowEmpty")) ?? "1";
    if (allowEmpty === "0" && !password) return c.json({ code: false, data: "密码不能为空" });
    const allowGuest = (await getSetting(c.env.DB, "shareLinkAllowGuest")) ?? "1";
    if (allowGuest === "0") options["onlyLogin"] = "1";
  }

  const title = typeof params.title === "string" && params.title ? params.title : source.name;
  const timeTo = parseInt(String(params.timeTo ?? "0"), 10) || 0;
  const shareHash = await generateShareHash(c.env.DB);

  // 内部协作分享: authTo 目标 (isShareTo=1)
  const authTo = parseAuthTo(params.authTo);
  const isShareTo = authTo.length > 0 ? 1 : 0;

  // 协作分享可设置的权限不能超过自己在文档的权限 (001 checkSetAuthAllow)
  if (authTo.length > 0) {
    const allow = await checkSetAuthAllow(c.env, user, path, authTo);
    if (!allow) return c.json({ code: false, data: "admin.auth.errorAdmin" });
  }

  const id = await addShare(c.env.DB, {
    userID: user.id,
    title,
    shareHash,
    sourcePath: source.realPath,
    // 001 userShare.add: io/无类型路径传 '0'; 个人空间/部门等真实源传 sourceID
    sourceID:
      src.type === "io"
        ? "0"
        : String(pathSourceID(src.type === "group" ? `{source:${src.sourceId}}${relPath}` : `{source:home}${relPath}`)),
    isLink,
    isShareTo,
    password: typeof params.password === "string" ? params.password : "",
    timeTo,
    options,
  });
  if (authTo.length > 0) await replaceShareTo(c.env.DB, id, authTo);
  const share = await getShareById(c.env.DB, id);
  if (!share) return c.json({ code: false, data: L.error });
  return c.json({ code: true, data: await buildManageShareInfo(c.env, share, source) });
});

userShareApi.all("/userShare/edit", async (c) => {
  const user = c.get("currentUser")!;
  const params = await reqParams(c);
  const shareID = parseInt(String(params.shareID ?? ""), 10);
  if (!Number.isFinite(shareID) || shareID <= 0) return c.json({ code: false, data: "参数错误" });

  const share = await getShareById(c.env.DB, shareID);
  if (!share || share.userID !== user.id) return c.json({ code: false, data: L.noPermission });

  // filter/limit::checkShareLink - 外链分享文件/夹大小限制
  {
    const raw = params.isLink;
    const isLink = raw === 1 || raw === "1" || raw === true || raw === "true";
    if (isLink) {
      const shareMax = await gbLimit(c.env.DB, "shareLinkSizeMax");
      if (shareMax) {
        const storage = await resolveShareStorage(c.env, user, share);
        let size = 0;
        if (storage) {
          if (storage.type === "file") {
            const head = await shareHeadOf(c.env, user, storage.source, storage.relPath);
            size = head?.size ?? 0;
          } else {
            size = (await shareFolderStats(c.env, user, storage.source, storage.relPath)).bytes;
          }
        }
        if (size > shareMax) {
          return c.json({ code: false, data: t("explorer.filter.shareSizeLimit") + sizeFormat(shareMax) });
        }
      }
    }
  }

  const data: Record<string, any> = {};
  if (params.title !== undefined && params.title !== null && String(params.title) !== "") data.title = String(params.title);
  if (params.shareHash !== undefined && params.shareHash !== null && String(params.shareHash) !== "") {
    data.shareHash = String(params.shareHash).replace(/[^\w\-\._]/g, "_").slice(0, 45);
  }
  if (params.password !== undefined && params.password !== null) data.password = String(params.password);
  if (params.timeTo !== undefined && params.timeTo !== null) data.timeTo = parseInt(String(params.timeTo), 10) || 0;
  if (params.options !== undefined && params.options !== null) {
    let options: Record<string, any> = {};
    if (typeof params.options === "string" && params.options) {
      try {
        const o = JSON.parse(params.options);
        if (o && typeof o === "object") options = o;
      } catch {
        /* ignore */
      }
    } else if (typeof params.options === "object") {
      options = params.options;
    }
    data.options = options;
  }
  if (Object.keys(data).length > 0) await editShare(c.env.DB, shareID, data);

  // 内部协作目标更新 (authTo 为空数组表示清空)
  if (params.authTo !== undefined && params.authTo !== null) {
    const authTo = parseAuthTo(params.authTo);
    if (authTo.length > 0) {
      await replaceShareTo(c.env.DB, shareID, authTo);
      await c.env.DB.prepare("UPDATE share SET isShareTo = 1 WHERE shareID = ?").bind(shareID).run();
    } else {
      await replaceShareTo(c.env.DB, shareID, []);
      await c.env.DB.prepare("UPDATE share SET isShareTo = 0 WHERE shareID = ?").bind(shareID).run();
    }
  }

  const updated = await getShareById(c.env.DB, shareID);
  const source = updated ? await resolveShareSourceForUser(c.env, user, updated.sourcePath) : null;
  if (!updated) return c.json({ code: false, data: L.error });
  return c.json({ code: true, data: await buildManageShareInfo(c.env, updated, source) });
});

userShareApi.all("/userShare/del", async (c) => {
  const user = c.get("currentUser")!;
  const params = await reqParams(c);
  let list: any[] = params.dataArr;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      list = [];
    }
  }
  if (!Array.isArray(list)) list = [];
  if (list.length === 0) return c.json({ code: false, data: "参数错误" });

  const ids: number[] = [];
  for (const item of list) {
    const id = extractShareID(item);
    if (id === null) continue;
    const share = await getShareById(c.env.DB, id);
    if (!share || share.userID !== user.id) continue;
    ids.push(id);
  }
  await removeShares(c.env.DB, ids);
  await removeShareToByShareIds(c.env.DB, ids);
  return c.json({ code: true, data: L.success });
});

userShareApi.all("/userShare/shareDisplay", async (c) => {
  const user = c.get("currentUser")!;
  const params = await reqParams(c);
  const shareArr = parseJsonArray(params.shareArr);
  const isHide = String(params.isHide ?? "1") === "1";
  const hide = await getUserShareHide(c.env.DB, user.id);
  for (const raw of shareArr) {
    const key = String(raw);
    if (isHide) hide[key] = "1";
    else delete hide[key];
  }
  await setUserOption(c.env.DB, user.id, "hideList", JSON.stringify(hide), "shareToMe");
  return c.json({ code: true, data: L.success });
});

userShareApi.all("/userShare/shareExit", async (c) => {
  const user = c.get("currentUser")!;
  const params = await reqParams(c);
  const shareArr = parseJsonArray(params.shareArr);
  const errors: string[] = [];
  for (const raw of shareArr) {
    const shareID = parseInt(String(raw), 10);
    const share = await getShareById(c.env.DB, shareID);
    if (!share || share.isShareTo !== 1) {
      errors.push(t("explorer.share.notExist"));
      continue;
    }
    const targets = await getShareToList(c.env.DB, shareID);
    const selfIndex = targets.findIndex((tt) => tt.targetType === 1 && tt.targetID === user.id);
    if (selfIndex < 0) {
      errors.push("share target not include you");
      continue;
    }
    const rest = targets.filter((_, i) => i !== selfIndex);
    if (rest.length === 0 && share.isLink === 0) {
      await removeShares(c.env.DB, [shareID]);
      await removeShareToByShareIds(c.env.DB, [shareID]);
    } else {
      await replaceShareTo(
        c.env.DB,
        shareID,
        rest.map((tt) => ({ targetType: String(tt.targetType), targetID: String(tt.targetID), authID: String(tt.authID) }))
      );
    }
  }
  const ok = errors.length === 0;
  return c.json({ code: ok, data: ok ? L.success : errors.join(",") });
});

userShareApi.all("/userShare/myShare", async (c) => {
  const user = c.get("currentUser")!;
  const params = await reqParams(c);
  const type = typeof params.type === "string" ? params.type : "";
  const listType = type === "link" || type === "to" ? type : "";
  return c.json({ code: true, data: await myShareList(c.env, user, listType) });
});

userShareApi.all("/userShare/shareToMe", async (c) => {
  const user = c.get("currentUser")!;
  const params = await reqParams(c);
  const type = typeof params.type === "string" ? params.type : "";
  return c.json({ code: true, data: await shareToMeDispatch(c.env, user, type) });
});

userShareApi.all("/userShareGroup/get", async (c) => {
  const user = c.get("currentUser")!;
  const params = await reqParams(c);
  const id = typeof params.id === "string" ? params.id : "";
  return c.json({ code: true, data: await userShareGroupGet(c.env, user, id) });
});

userShareApi.all("/userShareUser/get", async (c) => {
  const user = c.get("currentUser")!;
  const params = await reqParams(c);
  const id = typeof params.id === "string" ? params.id : "";
  return c.json({ code: true, data: await userShareUserGet(c.env, user, id) });
});

export { userShareApi };
