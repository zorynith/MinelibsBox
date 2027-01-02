/**
 * Explorer list routes (extracted from explorer-api.ts).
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

const explorerListApi = new Hono<{ Bindings: Env; Variables: Vars }>();
explorerListApi.use("*", explorerRoleGuard);
explorerListApi.use("*", authRequired);

explorerListApi.all("/index/desktopApp", async (c) => {
  const user = c.get("currentUser");
  const staticPath = getStaticHost(c);
  const isAdmin = user.role === "admin";

  const desktopApps: Record<string, any> = {
    myComputer: {
      name: "我的电脑",
      type: "path",
      value: "{source:home}/",
      icon: staticPath + "images/file_icon/icon_others/computer.png",
      menuType: "menu-default",
    },
    recycle: {
      name: "回收站",
      type: "path",
      value: "{userRecycle}",
      icon: "recycle",
      className: "file-folder",
      menuType: "menu-recycle-tree",
    },
    appStore: {
      name: "轻应用",
      type: "doAction",
      value: "appInstall",
      icon: staticPath + "images/file_icon/icon_others/appStore.png",
      menuType: "menu-default",
    },
    userPhoto: {
      name: "我的相册",
      type: "path",
      value: "{userFileType:photo}/",
      icon: staticPath + "images/file_icon/icon_file/gif.png",
      menuType: "menu-default",
    },
    userHelp: {
      name: "使用帮助",
      type: "url",
      value: "https://static.minelibs.eu.org/docs",
      icon: staticPath + "images/file_icon/icon_file/hlp.png",
      menuType: "menu-default",
    },
  };

  if (isAdmin) {
    desktopApps.PluginCenter = {
      name: "插件中心",
      type: "url",
      value: "./#admin/plugin",
      rootNeed: 1,
      icon: staticPath + "images/file_icon/icon_others/plugins.png",
      menuType: "menu-default",
    };
    desktopApps.setting = {
      name: "系统设置",
      type: "url",
      rootNeed: 1,
      value: "./#admin",
      icon: staticPath + "images/file_icon/icon_others/setting.png",
      menuType: "menu-default",
    };
    desktopApps.adminLog = {
      name: "操作日志",
      type: "url",
      rootNeed: 1,
      value: "./#admin/log",
      icon: staticPath + "images/file_icon/icon_app/text.png",
      menuType: "menu-default",
    };
  }

  return c.json({ code: true, data: desktopApps });
});

explorerListApi.all("/listSafe/action", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const type = String(params.type || "");
  const db = c.env.DB;

  switch (type) {
    case "open": {
      // 首次启用保险箱: 需已绑定邮箱 + 设置密码
      const password = String(params.password || "");
      if (!password) return c.json({ code: false, data: "请设置保险箱密码" });
      if (await safePasswordHash(db, user.id)) {
        return c.json({ code: false, data: "保险箱已启用" });
      }
      if (!user.email) {
        return c.json({ code: false, data: "请先绑定邮箱后再启用保险箱" });
      }
      await setUserOption(db, user.id, "safe_password", await hashPassword(password), "safe");
      await setUserOption(db, user.id, "safe_open", "1", "safe");
      await setUserOption(db, user.id, "safe_unlocked", "1", "safe");
      return c.json({ code: true, data: "保险箱启用成功" });
    }
    case "login": {
      const password = String(params.password || "");
      const hash = await safePasswordHash(db, user.id);
      if (!hash) return c.json({ code: false, data: "保险箱尚未启用" });
      if (!password || !(await verifyPassword(password, hash))) {
        return c.json({ code: false, data: "保险箱密码错误" });
      }
      await setUserOption(db, user.id, "safe_unlocked", "1", "safe");
      return c.json({ code: true, data: "" });
    }
    case "resetPassword": {
      const oldPwd = String(params.passwordOld || "");
      const newPwd = String(params.password || "");
      const hash = await safePasswordHash(db, user.id);
      if (!hash) return c.json({ code: false, data: "保险箱尚未启用" });
      if (!oldPwd || !(await verifyPassword(oldPwd, hash))) {
        return c.json({ code: false, data: "原密码错误" });
      }
      if (!newPwd) return c.json({ code: false, data: "请设置新密码" });
      await setUserOption(db, user.id, "safe_password", await hashPassword(newPwd), "safe");
      return c.json({ code: true, data: "保险箱密码修改成功" });
    }
    case "findPasswordSendCode": {
      if (!user.email) return c.json({ code: false, data: "请先绑定邮箱后再找回密码" });
      const code = String(Math.floor(100000 + Math.random() * 900000));
      await setVerifyCode(db, `safe_find_${user.id}`, code, "safe_find");
      return c.json({ code: true, data: "验证码已发送至邮箱，请查收" });
    }
    case "findPasswordReset": {
      const checkCode = String(params.checkCode || "").trim();
      const newPwd = String(params.password || "");
      const row: any = await getVerifyCode(db, `safe_find_${user.id}`);
      if (!row || String(row.code) !== checkCode) {
        return c.json({ code: false, data: "验证码错误" });
      }
      if (Math.floor(Date.now() / 1000) - (row.time || 0) > 600) {
        return c.json({ code: false, data: "验证码已过期" });
      }
      if (!newPwd) return c.json({ code: false, data: "请设置新密码" });
      await setUserOption(db, user.id, "safe_password", await hashPassword(newPwd), "safe");
      await deleteVerifyCode(db, `safe_find_${user.id}`);
      return c.json({ code: true, data: "保险箱密码已重置" });
    }
    case "logout": {
      await setUserOption(db, user.id, "safe_unlocked", "0", "safe");
      return c.json({ code: true, data: "已退出保险箱" });
    }
    case "close": {
      if (!(await safePasswordHash(db, user.id))) return c.json({ code: false, data: "保险箱尚未启用" });
      await moveSafeToUserRoot(c.env, user.id, user.username);
      await deleteUserOption(db, user.id, "safe_password", "safe");
      await deleteUserOption(db, user.id, "safe_open", "safe");
      await deleteUserOption(db, user.id, "safe_unlocked", "safe");
      return c.json({ code: true, data: "保险箱已关闭" });
    }
    default:
      return c.json({ code: false, data: "参数错误" });
  }
});

explorerListApi.all("/listSafe/listRoot", async (c) => {
  const user = c.get("currentUser");
  const unlocked = await getUserOption(c.env.DB, user.id, "safe_unlocked", "safe");
  if (unlocked !== "1") {
    return c.json({ code: true, data: emptyListData("{block:safe}/", "私密保险箱", user.id) });
  }
  const src = await resolveFileSource(c.env, user, "{block:safe}/");
  if (!src.ok) return c.json({ code: false, data: src.error });
  const res = await listDirectory(c.env.FILES, src.source.baseKey, "/");
  const folderList = res.folders
    .map((f) => f.key.split("/").filter(Boolean).pop() || "")
    .filter((name) => name && !name.startsWith("."))
    .map((name) => folderItem(name, "{block:safe}/", user.id, "私密保险箱", "safe"));
  const fileList = res.files
    .filter((f) => { const n = f.key.split("/").pop() || ""; return n !== ".keep" && !n.startsWith("."); })
    .map((f) => fileItem(f, "{block:safe}/", user.id, "私密保险箱", "safe"));
  return c.json({ code: true, data: { current: { name: "私密保险箱", path: "{block:safe}/", pathDisplay: "私密保险箱", type: "folder", isFolder: true }, folderList, fileList } });
});

explorerListApi.all("/listView/dataSave", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  await listViewSave(c.env.DB, user.id, {
    clearListView: params.clearListView,
    listViewKey: params.listViewKey,
    listViewValue: params.listViewValue,
    listViewPath: params.listViewPath,
  });
  return c.json({ code: true, data: t("explorer.success") });
});

explorerListApi.all("/listRecent/listData", handleListRecent);

explorerListApi.all("/listRecent/listRecentWith", handleListRecent);

explorerListApi.all("/listDriver/get", listDriverRoot);

explorerListApi.all("/listDriver/rootList", listDriverRoot);

explorerListApi.all("/list/path", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const rawPath = typeof params.path === "string" ? params.path : "/";
  const page = Math.max(1, parseInt(String(params.page ?? "1"), 10) || 1);
  const pageNum = Math.max(1, parseInt(String(params.pageNum ?? "500"), 10) || 500);

  // 001 listSearch: 前端搜索框走 explorer/list/path, path={search}/parentPath=..@option=..@words=..
  if (/^\{search\}(?:\/|$)/.test(rawPath)) {
    return c.json({ code: true, data: await listSearchData(c, rawPath, page, pageNum) });
  }

  const parsed = parseExplorerPath(rawPath);

  if (parsed.kind === "block") {
    return c.json({ code: true, data: await listBlockData(c, user, parsed) });
  }

  if (parsed.kind === "recycle") {
    return c.json({ code: true, data: await listRecycleData(c, user, parsed.thisPath) });
  }
  if (parsed.kind === "fav") {
    return listFav(c, user, parsed.thisPath);
  }
  if (parsed.kind === "fileType") {
    // 001 list.class.php: KOD_USER_FILE_TYPE 统一走 listFileType->get(),
    // 其中 type=photo 走 getPhoto() 返回相册模式(listTypePhoto/listTypeSet=icon/按月分组)。
    if (parsed.typeId === "photo") {
      return c.json({ code: true, data: await listPhotoData(c, user, parsed.thisPath, params) });
    }
    return c.json({ code: true, data: await listFilesByType(c, user, parsed) });
  }
  if (parsed.kind === "fileTag") {
    return c.json({ code: true, data: await listTagSourcesData(c, user, parsed) });
  }
  if (parsed.kind === "recent") {
    return c.json({ code: true, data: await listRecentData(c, user, parsed) });
  }
  if (parsed.kind === "virtual") {
    const cleanPath = parsed.thisPath.replace(/\/+$/, "");
    const shareItem = parseShareItemPath(cleanPath);
    if (shareItem) {
      const data = await listShareItemDir(c.env, user, shareItem.shareID, shareItem.rel, parsed.thisPath);
      if (data) return c.json({ code: true, data });
      return c.json({ code: false, data: "分享不存在！" });
    }
    const virtualNames: Record<string, string> = {
      "{userShare}": "我分享的",
      "{userShareLink}": "外链分享",
      "{shareToMe}": "分享给我的",
      "{groupRootSelf}": "我的部门",
      "{search}": "搜索",
    };
    if (cleanPath === "{userShare}") {
      const data = await listUserShareVirtual(c.env, user, parsed.thisPath, false);
      return c.json({ code: true, data });
    }
    if (cleanPath === "{userShareLink}") {
      const data = await listUserShareVirtual(c.env, user, parsed.thisPath, true);
      return c.json({ code: true, data });
    }
    if (cleanPath === "{shareToMe}" || cleanPath.startsWith("{shareToMe:")) {
      const data = await listShareToMeVirtual(c.env, user, parsed.thisPath);
      return c.json({ code: true, data });
    }
    if (cleanPath === "{groupRootSelf}") {
      return c.json({ code: true, data: await listGroupSelf(c.env, user, parsed.thisPath) });
    }
    const vname = virtualNames[cleanPath] || "";
    return c.json({ code: true, data: emptyListData(parsed.thisPath, vname, user.id) });
  }

  const src = await resolveFileSource(c.env, user, rawPath);
  if (!src.ok) return c.json({ code: false, data: src.error });
  const source = src.source;

  // 部门空间列出需 show 权限 (001: 无权限时静默不显示, 返回 pathNotExists)
  if (source.type === "group") {
    const authCheck = await requireSourceAuth(c.env, user, source, AUTH_SHOW, "common.pathNotExists");
    if (!authCheck.ok) return c.json({ code: false, data: authCheck.error });
  }

  const dirPath = normDirPath(src.relPath);
  // 前端依赖虚拟路径（如 {source:home}/桌面/）进行导航；真实路径仅用于 R2 访问。
  const virtualDir = parsed.thisPath.endsWith("/") ? parsed.thisPath : parsed.thisPath + "/";

  // 部门空间的面包屑链显示 (个人空间显示 "个人空间")
  let pathDisplayBase = "个人空间";
  let groupMeta: { groupPathRoot: string; groupPathDisplay: string; parentLevel: string } | null = null;
  let groupParentID: number | string = 0;
  if (source.type === "group") {
    const chain = await groupChain(c.env, source.targetID);
    groupMeta = groupChainMeta(chain);
    pathDisplayBase = groupMeta.groupPathDisplay;
    groupParentID = chain.length > 1 ? chain[chain.length - 2].id : 0;
  } else if (source.type === "io") {
    pathDisplayBase = source.displayName;
  } else if (source.type === "safe") {
    pathDisplayBase = "私密保险箱";
  }

  try {
    if (dirPath === "/" && source.type === "user") await ensureDesktopFolder(c.env, source.baseKey);
    let folders: R2Object[], files: R2Object[];
    const io = externalIoOf(source);
    if (io) {
      // 外部存储挂载: 通过 io 客户端 list (S3 list-objects-v2 / 七牛 RS / 又拍云 REST, delimiter 目录语义)
      const prefix = keyFromBase(source.baseKey, dirPath);
      const res = await io.list(prefix);
      folders = res.folders.map((p) => toR2LikeObject(p, 0, "inode/directory"));
      // 过滤目录占位对象自身 (key 恰等于 prefix, 如 mkdir 创建的 "dir/"), 避免目录内显示自身
      files = res.files.filter((f) => f.key !== prefix && f.key !== prefix.replace(/\/$/, "")).map((f) => toR2LikeObject(f.key, f.size));
    } else {
      const res = await listDirectory(c.env.FILES, source.baseKey, dirPath);
      folders = res.folders;
      files = res.files;
    }

    const folderList = folders
      .map((f) => f.key.split("/").filter(Boolean).pop() || "")
      .filter((name) => name && !name.startsWith("."))
      .map((name) => folderItem(name, virtualDir, user.id, pathDisplayBase));

    // 001 listSafe.appendSafe: 个人空间根目录追加保险箱入口
    // 001 listSafe.appendSafeUserRootAdmin: 管理员浏览他人根目录时显示该用户的保险箱 (ADMIN_ALLOW_USER_SAFE)
    if (dirPath === "/" && source.type === "user" && page === 1) {
      const isOtherRoot = source.targetID !== user.id;
      if (isOtherRoot) {
        const allow = await getSetting(c.env.DB, "ADMIN_ALLOW_USER_SAFE");
        const ownerSafe = allow === "1" ? await getUserOption(c.env.DB, source.targetID, "safe_open", "safe") : null;
        if (allow === "1" && ownerSafe === "1") {
          folderList.push({
            name: "私密保险箱",
            path: `{block:safe:${source.targetID}}/`,
            type: "folder",
            isFolder: true,
            pathDesc: "私密保险箱",
            pathSafe: "isLogin",
            pathReadOnly: true,
            metaInfo: { systemSort: 3000000000, systemSortHidden: true },
          });
        }
      } else {
        const safeOpen = await getUserOption(c.env.DB, user.id, "safe_open", "safe");
        if (safeOpen === "1") {
          const safeUnlocked = await getUserOption(c.env.DB, user.id, "safe_unlocked", "safe");
          folderList.push({
            name: "私密保险箱",
            path: "{block:safe}/",
            type: "folder",
            isFolder: true,
            pathDesc: "私密保险箱",
            pathSafe: safeUnlocked === "1" ? "isLogin" : "isNotLogin",
            pathReadOnly: true,
            metaInfo: { systemSort: 3000000000, systemSortHidden: true },
          });
        }
      }
    }

    const fileList: any[] = [];
    for (const f of files) {
      const n = f.key.split("/").pop() || "";
      if (n === ".keep" || n.startsWith(".")) continue;
      const item = fileItem(f, virtualDir, user.id, pathDisplayBase);
      if (!io) await pathParseOexe(c.env.FILES, source.baseKey, item);
      fileList.push(item);
    }
    // 001 pathInfoCover: 自定义封面 (user_sourceCover) 注入 fileThumb/fileThumbCover
    await applyPathInfoCoverBatch(c.env.DB, [...folderList, ...fileList], getAppHost(c));
    // 001 fileThumb 插件: 服务端无解码器, 交由前端 coverConvert.js 转码, 这里只补原文件 URL
    await applyClientThumbCovers(c.env.DB, fileList, getAppHost(c));

    const currentName = dirPath === "/" ? (source.type === "group" || source.type === "io" || source.type === "safe" ? source.displayName : rootName(user)) : dirPath.split("/").filter(Boolean).pop() || rootName(user);
    const current: Record<string, unknown> = {
      name: currentName,
      path: parsed.thisPath,
      pathDisplay: itemPathDisplay(parsed.thisPath, pathDisplayBase),
      type: "folder",
      isFolder: true,
      isWriteable: true,
      isReadable: true,
      isTruePath: true,
      targetType: source.type,
      targetID: source.type === "group" || source.type === "io" ? source.targetID : user.id,
    };
    if (source.type === "group" && groupMeta) {
      current.groupPathRoot = groupMeta.groupPathRoot;
      current.groupPathDisplay = groupMeta.groupPathDisplay;
      current.hasFolder = true;
      current.hasFile = true;
      current.ioDriver = source.ioDriver ?? 0;
      if (src.relPath === "/") {
        // 部门根目录才有 sourceID/parentID(父部门), 供前端根图标与重命名判定
        current.sourceID = source.targetID;
        current.sourceRoot = "groupPath";
        current.parentID = groupParentID;
      }
    }

    const totalNum = folderList.length + fileList.length;
    const pageTotal = Math.max(1, Math.ceil(totalNum / pageNum));

    // 001 appendChildren: 部门根目录罗列子部门 (对齐 groupArray),
    // 受 enableListGroup / groupListChild 配置控制
    let groupList: Record<string, unknown>[] = [];
    let groupShow: Record<string, unknown>[] | undefined;
    const enableListGroup = await getSetting(c.env.DB, "enableListGroup");
    const groupListChild = await getSetting(c.env.DB, "groupListChild");
    // 001: groupListChild 未配置时默认罗列; '0'/'2' 不罗列 (2 仅树目录罗列)
    const showChildren = source.type === "group" && dirPath === "/" && enableListGroup !== "0" && groupListChild !== "0" && groupListChild !== "2";
    if (showChildren) {
      const children: any = await c.env.DB.prepare(
        "SELECT id, name, parent_id, sort, status FROM groups WHERE parent_id = ? AND status = 1 ORDER BY sort, id"
      ).bind(source.targetID).all();
      for (const child of children.results) {
        const cchain = await groupChain(c.env, child.id);
        const cmeta = groupChainMeta(cchain);
        groupList.push({
          name: child.name,
          path: `{source:${child.id}}/`,
          pathDisplay: cmeta.groupPathDisplay + "/",
          pathFather: parsed.thisPath,
          type: "folder",
          isFolder: true,
          isParent: true,
          hasChildren: true,
          hasFolder: true,
          hasFile: true,
          isWriteable: true,
          isReadable: true,
          isTruePath: true,
          targetType: "group",
          targetID: child.id,
          sourceID: child.id,
          parentID: child.parent_id,
          sourceRoot: "groupPath",
          ioDriver: 0,
          groupPathRoot: cmeta.groupPathRoot,
          groupPathDisplay: cmeta.groupPathDisplay,
          ext: "",
          size: 0,
          modifyTime: nowSec(),
          createTime: nowSec(),
        });
      }
      if (groupList.length > 0) {
        groupShow = [
          { type: "childGroup", title: "子部门", filter: { sourceRoot: "groupPath" } },
          { type: "childContent", title: "部门内容", filter: { sourceRoot: "!=groupPath" } },
        ];
      }
    }

    // 001 groupSpaceLimit: 部门空间配额展示; 个人空间显示默认存储(R2 10G)总容量与已用
    let targetSpace = { sizeMax: 0, sizeUse: 0 };
    if (source.type === "group") {
      const gSize = await c.env.DB.prepare(
        "SELECT size_max, size_use FROM groups WHERE id = ?"
      ).bind(source.targetID).first<{ size_max: number; size_use: number }>();
      if (gSize) {
        const used = await sourceUsedSize(c.env, source);
        // 001 groups.size_max 以 GB 存储, 返回前换算字节 (对齐 targetSpace 字节语义)
        targetSpace = { sizeMax: Math.round((gSize.size_max ?? 0) * 1024 * 1024 * 1024), sizeUse: used };
      }
    } else if (source.type === "io") {
      const io = await getIoSourceById(c.env.DB, source.targetID);
      // 001 io_source.size_max 以 GB 存储, 返回前换算字节 (对齐 targetSpace 字节语义)
      const sizeMax = io ? Math.round(parseInt(String(io.size_max ?? "0"), 10) * 1024 * 1024 * 1024) : 0;
      // 系统内置 R2 存储走原生扫描; 外链存储走 list-all 统计
      const used = parseInt(String(source.system ?? "0"), 10) === 1
        ? await sourceUsedSize(c.env, source)
        : await ioSpaceUsed(ioClientOf(source), source.baseKey);
      targetSpace = { sizeMax, sizeUse: used };
    } else {
      const io = await getDefaultIoSource(c.env.DB);
      // 001 io_source.size_max 以 GB 存储, 返回前换算字节 (对齐 targetSpace 字节语义)
      const sizeMax = io ? Math.round(parseInt(String(io.size_max ?? "0"), 10) * 1024 * 1024 * 1024) : 0;
      targetSpace = { sizeMax, sizeUse: await sourceUsedSize(c.env, source) };
    }

    // 附加存储空间字段 (前端 bindEventSpace 优先读 current.driverSpace + current.size 显示"已用/总量")
    (current as Record<string, unknown>).driverSpace = targetSpace.sizeMax;
    (current as Record<string, unknown>).size = targetSpace.sizeUse;

    // 001 tagAppendItem: 部门空间注入公共标签展示信息
    if (source.type === "group") {
      const tagData = await getGroupTag(c.env.DB, source.targetID);
      const isRoot = await isGroupAdmin(c.env, user, source.targetID);
      const hasTag = Array.isArray(tagData.list) && tagData.list.length > 0;
      const baseSourceInfo: Record<string, unknown> = { isGroupRoot: isRoot, isGroupHasTag: hasTag };
      if (src.relPath === "/") {
        (current as Record<string, unknown>).sourceInfo = {
          ...baseSourceInfo,
          groupTagList: { ...tagData, isGroupRoot: isRoot, isGroupHasTag: hasTag },
        };
      }
      const groupItems = [...folderList, ...fileList, ...groupList] as Record<string, unknown>[];
      const tagMap = hasTag ? await sourceTagMap(c.env.DB, source.targetID) : {};
      for (const item of groupItems) {
        const info: Record<string, unknown> = { ...baseSourceInfo };
        const sid = String(item.sourceID ?? "");
        const tags = tagMap[sid];
        if (tags && tags.length > 0) info.groupTagInfo = getTags(tagData, tags);
        item.sourceInfo = info;
      }
    }

    // 001 fav::favAppendItem: 标记已收藏项 (列表中显示收藏状态)
    const favList = await getFavorites(c.env.DB, user.id).catch(() => [] as any[]);
    if (favList.length > 0) {
      const favMap = new Map<string, any>();
      for (const f of favList) {
        favMap.set(f.path, f);
        favMap.set(f.path.replace(/\/+$/, ""), f);
      }
      for (const item of [...folderList, ...fileList] as Record<string, unknown>[]) {
        const p = String(item.path ?? "");
        const fav = favMap.get(p) || favMap.get(p.replace(/\/+$/, ""));
        if (fav) {
          item.sourceInfo = { ...(item.sourceInfo as Record<string, unknown> || {}), isFav: 1, favName: fav.name, favID: fav.id };
        }
      }
    }

    // 001 list::parseData 附加项: 分享角标(sourceInfo.shareInfo) 与 历史版本数(historyCount)
    // 001 list::parseData: 按系统设置 pathHidden 隐藏文件 (默认 Thumb.db,.DS_Store,.git,...)
    {
      const hiddenPatterns = String((await getSetting(c.env.DB, "pathHidden")) || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      // 内部临时目录(打包下载产物) 始终隐藏, 不受后台 pathHidden 配置影响
      if (!hiddenPatterns.includes(".temp")) hiddenPatterns.push(".temp");
      if (hiddenPatterns.length > 0) {
        const isHidden = (name: string) =>
          hiddenPatterns.some((p) => (p.startsWith("*") ? name.endsWith(p.slice(1)) : name === p));
        for (let i = folderList.length - 1; i >= 0; i--) {
          if (isHidden(String((folderList[i] as any)?.name || ""))) folderList.splice(i, 1);
        }
        for (let i = fileList.length - 1; i >= 0; i--) {
          if (isHidden(String((fileList[i] as any)?.name || ""))) fileList.splice(i, 1);
        }
      }
    }

    const allItems = [...folderList, ...fileList] as Record<string, any>[];
    await applyShareInfoBatch(c.env.DB, user.id, allItems);
    await applyHistoryCountBatch(c.env.DB, allItems);
    // 001 文档密级: 列表项注入 metaInfo.user_sourceSecret, 前端据此渲染密级徽标
    await applySourceSecretBatch(c.env.DB, allItems);
    // 001 编辑锁: systemLock 为他人设置且未超时时 isWriteable=false
    await applySystemLockBatch(c.env.DB, user.id, allItems);

    // 001 listDriver::parsePathIO: 外部存储项补 io 驱动信息 (图标/类型列/属性面板)
    if (source.type === "io") {
      const ioLabel = ioTypeLabel(String(source.driver || ""));
      const ioConfig = (source.ioConfig as Record<string, any>) || {};
      for (const item of allItems) {
        item.ioDriver = source.driver ?? "";
        item.ioType = ioLabel;
        item.ioIsSystem = parseInt(String(source.system ?? "0"), 10) === 1 ? 1 : 0;
        if (ioConfig.domain) item.ioDomain = String(ioConfig.domain);
        if (ioConfig.bucket) item.ioBucket = String(ioConfig.bucket);
        if (ioConfig.basePath) item.ioBasePath = String(ioConfig.basePath);
      }
    }

    // 001 listView::listDataSet: 当前路径生效的显示模式/排序偏好
    const listView = await listViewApply(c.env.DB, user.id, parsed.thisPath);

    const responseData: Record<string, unknown> = {
      current,
      folderList,
      fileList,
      groupList,
      groupShow,
      pageInfo: { totalNum: totalNum + groupList.length, pageNum, page, pageTotal },
      thisPath: parsed.thisPath,
      targetSpace,
      ...listView,
    };

    // 001 listPassword::appendSafe: 当前(或上层)文件夹需要密码时清空列表并下发提示
    const passInput = typeof params.folderPassword === "string" ? params.folderPassword : "";
    const passInfo = await checkAllowPassword(c.env, user, source, virtualDir, passInput);
    if (passInfo) {
      const tips = "explorer.folderPass.tips;" + htmlEntities(passInfo.folderPasswordDesc || "");
      responseData.folderList = [];
      responseData.fileList = [];
      responseData.groupList = [];
      delete responseData.groupShow;
      responseData.pageInfo = { totalNum: 0, pageNum, page, pageTotal: 1 };
      responseData.folderTips = tips;
      responseData.pathDesc = tips;
      responseData.folderPasswordNeed = folderPasswordNeed(passInfo);
    }

    return c.json({ code: true, data: responseData });
  } catch (err: any) {
    return c.json({ code: false, data: err.message });
  }
});

explorerListApi.all("/list/tree", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = normDirPath(typeof params.path === "string" ? params.path : "/");

  try {
    const { folders } = await listDirectory(c.env.FILES, userSource(user).baseKey, path);
    const dirs = folders.map((p) => {
      const name = p.key.split("/").filter(Boolean).pop() || "";
      return folderItem(name, path, user.id);
    });
    return c.json({ code: true, data: dirs });
  } catch (err: any) {
    return c.json({ code: false, data: err.message });
  }
});

explorerListApi.all("/listFileType/block", async (c) => {
  return c.json({ code: true, data: blockFileType() });
});

explorerListApi.all("/listFileType/get", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const type = typeof params.type === "string" ? params.type : "";
  const rawPath = typeof params.path === "string" && params.path ? params.path : `{userFileType:${type}}/`;
  if (type === "photo") {
    return c.json({ code: true, data: await listPhotoData(c, user, rawPath, params) });
  }
  const parsed: ExplorerPath = { kind: "fileType", realPath: "/", typeId: type, thisPath: rawPath };
  return c.json({ code: true, data: await listFilesByType(c, user, parsed) });
});

explorerListApi.all("/index/pathInfo", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const items = parseDataArr(params.dataArr);
  if (items.length === 0) return c.json({ code: false, data: "No data" });

  const result: any[] = [];
  for (const item of items) {
    const path = item.path;
    if (!path) continue;
    const isFolder = path.endsWith("/");
    const name = path.split("/").filter(Boolean).pop() || path;
    const meta = await getSourceMeta(c.env.DB, fileSourceID(path));

    if (isFolder) {
      const src = await resolveFileSource(c.env, user, path);
      if (!src.ok) continue;
      if (rootDisabledActions(src.source, src.relPath, "pathInfo")) {
        continue;
      }
      const infoAuth = await requireSourceAuth(c.env, user, src.source, AUTH_VIEW, undefined, undefined, src.relPath);
      if (!infoAuth.ok) continue;
      result.push({
        name,
        path,
        pathDisplay: displayPath(path),
        type: "folder",
        isFolder: true,
        isParent: true,
        hasChildren: true,
        isWriteable: true,
        isReadable: true,
        isTruePath: true,
        sourceID: fileSourceID(path),
        targetType: src.source.type,
        targetID: src.source.targetID,
        size: 0,
        ext: "",
        modifyTime: nowSec(),
        createTime: nowSec(),
        metaInfo: meta,
        desc: meta.desc || "",
      });
    } else {
      const src = await resolveFileSource(c.env, user, path);
      if (!src.ok) continue;
      const infoAuth = await requireSourceAuth(c.env, user, src.source, AUTH_VIEW, undefined, undefined, src.relPath);
      if (!infoAuth.ok) continue;
      const key = keyFromBase(src.source.baseKey, src.relPath);
      const io = externalIoOf(src.source);
      let obj: { size: number; uploaded?: Date } | null = null;
      if (io) {
        const h = await io.head(key);
        if (h) obj = { size: h.size, uploaded: h.lastModified ? new Date(h.lastModified) : undefined };
      } else {
        obj = await c.env.FILES.head(key).catch(() => null);
      }
      if (obj) {
        const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
        result.push({
          name,
          path,
          pathDisplay: displayPath(path),
          type: "file",
          typeCat: kodFileType(name),
          isFolder: false,
          isWriteable: true,
          isReadable: true,
          isTruePath: true,
          sourceID: fileSourceID(path),
          targetType: src.source.type,
          targetID: src.source.targetID,
          size: obj.size,
          ext,
          modifyTime: toUnix(obj.uploaded),
          createTime: nowSec(),
          metaInfo: meta,
          desc: meta.desc || "",
          downloadPath: await fileHashLink(c, path),
        });
      }
    }
  }

  if (result.length === 0) return c.json({ code: false, data: "路径不存在" });
  await applyPathInfoCoverBatch(c.env.DB, result, getAppHost(c));
  await applyClientThumbCovers(c.env.DB, result, getAppHost(c));
  // 001 index::fileInfoAddHistory + userShare::shareAppendItem + 文档密级: 详情项同样需要这些字段
  await applyHistoryCountBatch(c.env.DB, result);
  await applyShareInfoBatch(c.env.DB, user.id, result);
  await applySourceSecretBatch(c.env.DB, result);
  await applySystemLockBatch(c.env.DB, user.id, result);
  if (result.length === 1) return c.json({ code: true, data: result[0] });
  return c.json({ code: true, data: result });
});

export { explorerListApi };
