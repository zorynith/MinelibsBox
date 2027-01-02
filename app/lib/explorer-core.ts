/**
 * Explorer core helpers (extracted from explorer-api.ts).
 *
 * 已按职责拆分:
 *  - explorer-path.ts   路径解析/列表项/跨源复制
 *  - explorer-fileops.ts R2 复制/移动
 *  - explorer-recycle.ts 回收站
 *  - explorer-block.ts  左侧块列表/保险箱
 *  - explorer-photo.ts  相册时间线
 * 本文件保留最近/收藏/分组/文件输出/预览等剩余逻辑并统一再导出。
 */
import { sha256Hex } from "../lib/hash";
import { keyFromBase, getFileMimeType } from "../lib/r2";
import { resolveFileSource, userSource, toRealPath, groupChainMeta } from "../lib/source";
import { getGroupAuthValue, AUTH_VIEW, AUTH_DOWNLOAD } from "../lib/source-auth";
import { addAuditLog, getFavorites, getUserOption, getUserTags, getTagSources, getSetting, getIoSourceById, getIoSourceList, getPluginMeta, setSourceMeta } from "../lib/db";
import { ioClientOf } from "../lib/io";
import { ALL_PLUGINS, loadPluginPackage, defaultPluginConfig, normalizePluginConfig } from "../lib/plugins";
import { getAppHost } from "../lib/user-system";
import { applyPathInfoCoverBatch } from "../lib/user-view";
import { applyClientThumbCovers } from "../lib/file-thumb";
import { parseShareItemPath, shareItemFileOut } from "../lib/share-virtual";
import { checkAllowPassword, parentVirtualDir } from "../lib/folder-password";
import { nowSec, toUnix } from "../lib/time";
import { parseZipInnerPath } from "../lib/zip-path";
import { reqParams } from "../lib/http";
import { headObject, mapSourceIDToPaths, readObjectRangeWithTotal, normDirPath, fileSourceID, displayPath, kodFileType, readZipInnerEntry } from "../lib/explorer-fs";
import { fileStreamResponse } from "../lib/file-stream";
import { requireSourceAuth, ioSourceUsedSize, rootDisabledActions } from "../lib/explorer-space";
import { groupChain, ioTypeLabel, parseExplorerPath } from "./explorer-path";
import type { AppContext, ExplorerPath, Vars } from "./explorer-path";

export { uniqueNameInDir } from "../lib/explorer-fs";
export { fileStreamResponse };

export * from "./explorer-path";
export * from "./explorer-fileops";
export * from "./explorer-recycle";
export * from "./explorer-block";
export * from "./explorer-photo";

export async function isFolderVirtualPath(env: Env, baseKey: string, p: string): Promise<boolean> {
  const realPath = toRealPath(p).replace(/\/+$/, "");
  const rel = realPath.replace(/^\/+/, "");
  if (!rel) return false;
  const prefix = keyFromBase(baseKey, rel + "/");
  const listed = await env.FILES.list({ prefix, limit: 1 }).catch(() => null);
  return !!listed && listed.objects.length > 0;
}

export async function listTagSourcesData(c: AppContext, user: Vars["currentUser"], parsed: ExplorerPath): Promise<Record<string, unknown>> {
  const tagId = parseInt(parsed.tagId || "0", 10);
  const tags = await getUserTags(c.env.DB, user.id);
  const tagInfo = (tags as any[]).find((t) => t.id === tagId);
  const sources = Number.isInteger(tagId) && tagId > 0 ? await getTagSources(c.env.DB, user.id, tagId) : [];
  // 兼容历史脏数据：path 字段可能被写成 sourceID（纯数字），反查为真实路径后再展示
  const numericSourceIDs = new Set<number>();
  for (const s of sources as any[]) {
    const p = String(s.path || "").replace(/\/+$/, "");
    if (/^\d+$/.test(p)) numericSourceIDs.add(parseInt(p, 10));
  }
  const idToPath = numericSourceIDs.size > 0 ? await mapSourceIDToPaths(c.env, user, [...numericSourceIDs]) : new Map<number, string>();
  const folderList: Record<string, unknown>[] = [];
  const fileList: Record<string, unknown>[] = [];
  for (const s of sources as any[]) {
    let rawPath = (s.path || "").replace(/\/+$/, "");
    if (/^\d+$/.test(rawPath)) {
      const real = idToPath.get(parseInt(rawPath, 10));
      if (real) rawPath = real;
    }
    const isFolder = await isFolderVirtualPath(c.env, userSource(user).baseKey, rawPath);
    const name = rawPath.split("/").filter(Boolean).pop() || rawPath;
    if (isFolder) {
      folderList.push({
        name,
        path: rawPath + "/",
        pathDisplay: displayPath(rawPath + "/"),
        type: "folder",
        isFolder: true,
        isParent: true,
        hasChildren: true,
        isWriteable: true,
        isReadable: true,
        isTruePath: true,
        sourceID: fileSourceID(rawPath + "/"),
        ext: "",
        size: 0,
        modifyTime: toUnix(s.modifyTime || undefined),
        createTime: toUnix(s.createTime || undefined),
        sourceInfo: { listTag: "1" },
      });
    } else {
      const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
      fileList.push({
        name,
        path: rawPath,
        pathDisplay: displayPath(rawPath),
        type: "file",
        typeCat: kodFileType(name),
        isFolder: false,
        isWriteable: true,
        isReadable: true,
        isTruePath: true,
        sourceID: fileSourceID(rawPath),
        ext,
        size: 0,
        modifyTime: toUnix(s.modifyTime || undefined),
        createTime: toUnix(s.createTime || undefined),
        sourceInfo: { listTag: "1" },
      });
    }
  }
  const totalNum = folderList.length + fileList.length;
  await applyPathInfoCoverBatch(c.env.DB, [...folderList, ...fileList], getAppHost(c));
  await applyClientThumbCovers(c.env.DB, fileList, getAppHost(c));
  return {
    current: {
      name: tagInfo?.name ? `个人标签 - ${tagInfo.name}` : "个人标签",
      path: parsed.thisPath,
      pathDisplay: displayPath(parsed.thisPath),
      type: "folder",
      isFolder: true,
      isWriteable: true,
      isReadable: true,
      isTruePath: true,
      pathAddress: [
        { name: "个人标签", path: "{block:fileTag}/" },
        { name: tagInfo?.name || "个人标签", path: parsed.thisPath },
      ],
    },
    folderList,
    fileList,
    groupList: [],
    pageInfo: { totalNum, pageNum: 500, page: 1, pageTotal: Math.max(1, Math.ceil(totalNum / 500)) },
    thisPath: parsed.thisPath,
    targetSpace: { sizeMax: 0, sizeUse: 0 },
  };
}

export async function handleListRecent(c: AppContext) {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const raw = typeof params.path === "string" && params.path ? String(params.path) : "{userRencent}";
  const parsed = parseExplorerPath(raw);
  return c.json({ code: true, data: await listRecentData(c, user, parsed) });
}

export function driverGroupShow(folderList: any[]): any[] {
  const notEqual = { driverDefault: { "!=": "1" } };
  const groups: any[] = [
    { type: "io-type-default", title: "当前存储", filter: { driverDefault: { "=": "1" } } },
  ];
  if (folderList.length <= 5) {
    groups.push({ type: "io-type-others", title: "其他", filter: notEqual });
    return groups;
  }
  const groupMinNumber = 3;
  const countByDriver = new Map<string, number>();
  for (const x of folderList) {
    const k = String(x.driverType ?? "");
    countByDriver.set(k, (countByDriver.get(k) || 0) + 1);
  }
  const others: string[] = [];
  for (const [k, n] of countByDriver) {
    if (n < groupMinNumber) {
      others.push(k);
      continue;
    }
    groups.push({
      type: "io-type-" + k,
      title: ioTypeLabel(k),
      filter: { ioDriver: { "=": k }, ...notEqual },
    });
  }
  if (others.length > 0) {
    groups.push({ type: "io-type-others", title: "其他", filter: { ioDriver: { in: others }, ...notEqual } });
  }
  return groups;
}

export async function listDriverRoot(c: AppContext): Promise<Response> {
  const user = c.get("currentUser");
  if (user.role !== "admin" && user.role !== "root") return c.json({ code: false, data: "explorer.noPermissionAction" });
  const list = await getIoSourceList(c.env.DB);
  const active = list.filter((s: any) => parseInt(String(s.status ?? "0"), 10) === 1);
  const folderList: any[] = [];
  for (const s of active) {
    folderList.push({
      name: s.name,
      path: `{io:${s.id}}/`,
      size: await ioSourceUsedSize(c.env, s),
      driverSpace: Math.round(parseInt(String(s.size_max ?? "0"), 10) * 1024 * 1024 * 1024),
      // io_source 表字段为 is_default (001 io_source.default 语义)
      driverDefault: parseInt(String((s as any).is_default ?? "0"), 10) === 1 ? "1" : "0",
      driverType: s.driver,
      ioDriver: s.driver,
      ioType: ioTypeLabel(String(s.driver || "")),
      ioIsSystem: parseInt(String(s.system ?? "0"), 10) === 1 ? 1 : 0,
      icon: "io-" + String(s.driver || "").toLowerCase(),
      isParent: true,
    });
  }
  return c.json({ code: true, data: { folderList, fileList: [], groupShow: driverGroupShow(folderList) } });
}

export async function listFav(c: AppContext, user: Vars["currentUser"], thisPath: string) {
  const list = await getFavorites(c.env.DB, user.id);
  const folderList: Record<string, unknown>[] = [];
  const fileList: Record<string, unknown>[] = [];
  for (const item of list as any[]) {
    const isFolder = item.type === "folder" || item.path.endsWith("/");
    const base: Record<string, unknown> = {
      name: item.name,
      path: item.path,
      type: isFolder ? "folder" : "file",
      typeCat: isFolder ? "" : kodFileType(item.name),
      isFolder,
      isWriteable: true,
      isReadable: true,
      sourceID: fileSourceID(isFolder ? item.path.replace(/\/?$/, "/") : item.path),
      targetType: "user",
      targetID: user.id,
      modifyTime: toUnix(item.modifyTime || undefined),
      createTime: toUnix(item.createTime || undefined),
      sourceInfo: { isFav: 1, favName: item.name, favID: item.id },
    };
    if (isFolder) {
      base.isParent = true;
      base.hasChildren = true;
      folderList.push(base);
    } else {
      base.ext = item.name.includes(".") ? item.name.split(".").pop()!.toLowerCase() : "";
      fileList.push(base);
    }
  }
  const totalNum = folderList.length + fileList.length;
  await applyPathInfoCoverBatch(c.env.DB, [...folderList, ...fileList], getAppHost(c));
  await applyClientThumbCovers(c.env.DB, fileList, getAppHost(c));
  return c.json({
    code: true,
    data: {
      current: { name: "收藏夹", path: thisPath, pathDisplay: displayPath(thisPath), type: "folder", isFolder: true, isWriteable: true, isReadable: true, isTruePath: true, targetType: "user", targetID: user.id },
      folderList,
      fileList,
      groupList: [],
      pageInfo: { totalNum, pageNum: 500, page: 1, pageTotal: Math.max(1, Math.ceil(totalNum / 500)) },
      thisPath,
      targetSpace: { sizeMax: 0, sizeUse: 0 },
    },
  });
}

export async function listGroupSelf(env: Env, user: Vars["currentUser"], thisPath: string): Promise<Record<string, unknown>> {
  const rows: any = await env.DB.prepare(
    "SELECT g.id, g.name, g.parent_id, g.sort, g.status, g.io_driver, g.size_max, g.size_use FROM groups g JOIN user_groups ug ON ug.group_id = g.id WHERE ug.user_id = ? AND g.status = 1 ORDER BY g.sort, g.id"
  ).bind(user.id).all();

  const groupList: Record<string, unknown>[] = [];
  for (const g of rows.results) {
    const chain = await groupChain(env, g.id);
    const meta = groupChainMeta(chain);
    groupList.push({
      name: g.name,
      path: `{source:${g.id}}/`,
      pathDisplay: meta.groupPathDisplay + "/",
      pathFather: thisPath,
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
      targetID: g.id,
      sourceID: g.id,
      parentID: g.parent_id,
      sourceRoot: "groupPath",
      sourceRootSelf: "self",
      ioDriver: g.io_driver,
      groupPathRoot: meta.groupPathRoot,
      groupPathDisplay: meta.groupPathDisplay,
      ext: "",
      size: 0,
      modifyTime: nowSec(),
      createTime: nowSec(),
      sourceInfo: { sourceID: g.id, sourceRoot: "groupPath", authValue: 63 },
    });
  }

  // 001 groupSelfAppendAllow: 罗列自己所在部门的上级部门通路 (有权限访问的祖先部门),
  // 使组织结构可见。用 sourceRootSelf!="self" 区分于直接所在部门。
  const seen = new Set<number>(groupList.map((x) => x.targetID as number));
  const appendList: Record<string, unknown>[] = [];
  for (const g of rows.results) {
    const chain = await groupChain(env, g.id);
    for (const anc of chain) {
      if (anc.id === g.id || seen.has(anc.id)) continue;
      const ancAuth = await getGroupAuthValue(env, user, anc.id);
      if (ancAuth <= 0) continue;
      seen.add(anc.id);
      const achain = await groupChain(env, anc.id);
      const ameta = groupChainMeta(achain);
      appendList.push({
        name: anc.name,
        path: `{source:${anc.id}}/`,
        pathDisplay: ameta.groupPathDisplay + "/",
        pathFather: thisPath,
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
        targetID: anc.id,
        sourceID: anc.id,
        parentID: (await env.DB.prepare("SELECT parent_id FROM groups WHERE id = ?").bind(anc.id).first<{ parent_id: number }>())?.parent_id ?? 0,
        sourceRoot: "groupPath",
        sourceRootSelf: "!=self",
        ioDriver: 0,
        groupPathRoot: ameta.groupPathRoot,
        groupPathDisplay: ameta.groupPathDisplay,
        ext: "",
        size: 0,
        modifyTime: nowSec(),
        createTime: nowSec(),
      });
    }
  }

  const groupShow: Record<string, unknown>[] = [
    { type: "childGroupSelf", title: "我所在部门", filter: { sourceRootSelf: "self" } },
  ];
  if (appendList.length > 0) {
    groupShow.push({ type: "childGroupAllow", title: "部门通路", desc: "(有权限访问的上级部门)", filter: { sourceRootSelf: "!=self" } });
  }

  return {
    current: { name: "我的部门", path: thisPath, pathDisplay: "我的部门", type: "folder", isFolder: true, isWriteable: true, isReadable: true, isTruePath: true },
    folderList: [],
    fileList: [],
    groupList: groupList.concat(appendList),
    groupShow,
    pageInfo: { totalNum: groupList.length + appendList.length, pageNum: 500, page: 1, pageTotal: Math.max(1, Math.ceil((groupList.length + appendList.length) / 500)) },
    thisPath,
    targetSpace: { sizeMax: 0, sizeUse: 0 },
  };
}

export function pathAllowCheckName(name: string): string | null {
  const notAllow = ["/", "\\", ":", "*", "?", "\"", "<", ">", "|"];
  const trimmed = (name || "").trim();
  if (!trimmed) return null;
  let check = "";
  for (const ch of trimmed) check += notAllow.includes(ch) ? "_" : ch;
  if (check !== trimmed) return "explorer.charNoSupport" + notAllow.join(",");
  return null;
}

export function metaSourceID(path: string): number {
  return fileSourceID(path);
}

export const lastOpenThrottle = new Map<string, number>();

export const LAST_OPEN_WINDOW = 5 * 60 * 1000;

export async function updateLastOpen(db: D1Database, path: string, userID?: number): Promise<void> {
  if (!path || path.endsWith("/")) return;
  const key = `${userID ?? 0}:${path}`;
  const now = Date.now();
  const prev = lastOpenThrottle.get(key);
  if (prev && now - prev < LAST_OPEN_WINDOW) return;
  if (lastOpenThrottle.size > 2000) lastOpenThrottle.clear();
  lastOpenThrottle.set(key, now);
  await setSourceMeta(db, metaSourceID(path), "viewTime", String(Math.floor(now / 1000)));
  if (userID) await touchRecent(db, userID, path, "file");
}

export async function touchRecent(db: D1Database, userID: number, path: string, type: string): Promise<void> {
  if (!userID || !path) return;
  const now = Math.floor(Date.now() / 1000);
  await db
    .prepare(
      "INSERT INTO recent (userID, path, type, viewTime) VALUES (?, ?, ?, ?) ON CONFLICT(userID, path) DO UPDATE SET type = excluded.type, viewTime = excluded.viewTime"
    )
    .bind(userID, path, type, now)
    .run()
    .catch(() => {});
}

export async function listRecentData(c: AppContext, user: Vars["currentUser"], parsed: ExplorerPath): Promise<Record<string, unknown>> {
  const rows = (await c.env.DB.prepare("SELECT path, type, viewTime FROM recent WHERE userID = ? ORDER BY viewTime DESC LIMIT 500")
    .bind(user.id)
    .all()
    .catch(() => ({ results: [] }))).results as Array<{ path: string; type: string; viewTime: number }>;
  const folderList: Record<string, unknown>[] = [];
  const fileList: Record<string, unknown>[] = [];
  for (const r of rows || []) {
    const raw = String(r.path || "").replace(/\/+$/, "");
    if (!raw) continue;
    const name = raw.split("/").filter(Boolean).pop() || raw;
    let isFolder = raw.endsWith("/");
    if (!isFolder) {
      try {
        const src = await resolveFileSource(c.env, user, raw);
        if (!src.ok) continue;
        if (src.source.type === "user" || src.source.type === "group" || src.source.type === "io" || src.source.type === "safe") {
          const info = await headObject(c, src.source, normDirPath(src.relPath).replace(/^\//, ""));
          if (!info) {
            isFolder = await isFolderVirtualPath(c.env, src.source.baseKey, raw);
            if (!isFolder) continue;
          } else {
            fileList.push({
              name,
              path: raw,
              pathDisplay: displayPath(raw),
              type: "file",
              typeCat: kodFileType(name),
              isFolder: false,
              isWriteable: true,
              isReadable: true,
              isTruePath: true,
              sourceID: fileSourceID(raw),
              ext: name.includes(".") ? name.split(".").pop()!.toLowerCase() : "",
              size: info.size,
              modifyTime: toUnix(info.lastModified),
              createTime: toUnix(info.lastModified),
              viewTime: r.viewTime,
            });
            continue;
          }
        } else {
          continue;
        }
      } catch {
        continue;
      }
    }
    if (isFolder) {
      folderList.push({
        name,
        path: raw + "/",
        pathDisplay: displayPath(raw + "/"),
        type: "folder",
        isFolder: true,
        isWriteable: true,
        isReadable: true,
        isTruePath: true,
        sourceID: fileSourceID(raw + "/"),
        viewTime: r.viewTime,
      });
    }
  }
  const totalNum = folderList.length + fileList.length;
  await applyPathInfoCoverBatch(c.env.DB, [...folderList, ...fileList], getAppHost(c));
  await applyClientThumbCovers(c.env.DB, fileList, getAppHost(c));
  return {
    current: { name: "最近文档", path: parsed.thisPath, pathDisplay: displayPath(parsed.thisPath), type: "folder", isFolder: true, isWriteable: false, isReadable: true, isTruePath: true },
    folderList,
    fileList,
    groupList: [],
    pageInfo: { totalNum, pageNum: 500, page: 1, pageTotal: Math.max(1, Math.ceil(totalNum / 500)) },
    thisPath: parsed.thisPath,
    targetSpace: { sizeMax: 0, sizeUse: 0 },
  };
}

export function metaTruthy(v: unknown): boolean {
  return v !== undefined && v !== null && v !== "" && v !== "0" && v !== 0 && v !== false;
}

export const SOURCE_META_KEYS = new Set([
  "systemSort", "systemLock", "systemLockTime",
  "folderPassword", "folderPasswordDesc", "folderPasswordTimeTo",
  "user_sourceAlias", "user_sourceCover", "user_sourceNumber", "user_sourceParticipant",
]);

export async function fileOutHandler(
  c: AppContext,
  disposition: "inline" | "attachment",
  _opts?: { path?: string; name?: string }
) {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  // 使用 arguments[2] 读取可选覆盖参数：Vite/SSR 打包器会误判仅静态调用两参而裁掉对第三形参的读取
  const opts = (arguments as unknown as Array<{ path?: string; name?: string } | undefined>)[2];
  let path = typeof params.path === "string" ? params.path : "";
  if (opts && typeof opts.path === "string" && opts.path) path = opts.path;
  if (!path) return c.json({ code: false, data: "参数错误" });

  // 分享给我的项: {shareItem:<id>}/... 下载/预览
  const shareItemPath = parseShareItemPath(path);
  if (shareItemPath) {
    const r = await shareItemFileOut(c.env, user, shareItemPath.shareID, shareItemPath.rel);
    if (!r) return c.json({ code: false, data: "common.pathNotExists" });
    if (disposition === "attachment") {
      await addAuditLog(c.env.DB, "download", user.id, path, null, null, null);
    }
    return fileStreamResponse(c, r.obj, r.name, disposition);
  }

  // zip 预览面板内条目: path 是完整 unzipList URL 串
  const zipInner = parseZipInnerPath(path);
  if (zipInner) {
    const r = await readZipInnerEntry(c, user, zipInner.zipPath, zipInner.indexArray);
    if (!r) return c.json({ code: false, data: "common.pathNotExists" });
    const name = zipInner.name || r.name;
    if (disposition === "attachment") {
      await addAuditLog(c.env.DB, "download", user.id, path, null, null, null);
    }
    const headers = new Headers();
    headers.set("Content-Type", getFileMimeType(name));
    headers.set("Content-Disposition", `${disposition}; filename="${encodeURIComponent(name)}"`);
    if (disposition === "inline") headers.set("Cache-Control", "public, max-age=3600");
    return new Response(new Blob([r.content]), { headers });
  }

  const src = await resolveFileSource(c.env, user, path);
  if (!src.ok) return c.json({ code: false, data: src.error });
  if (rootDisabledActions(src.source, src.relPath, disposition === "attachment" ? "fileDownload" : "fileOut")) {
    return c.json({ code: false, data: "explorer.pathNotSupport" });
  }
  // 001 listPassword::authCheck: 上层加密文件夹未通过校验时禁止预览/下载
  const passInput = typeof params.folderPassword === "string" ? params.folderPassword : "";
  const passInfo = await checkAllowPassword(c.env, user, src.source, parentVirtualDir(path), passInput);
  if (passInfo) return c.json({ code: false, data: "explorer.folderPass.tips" });
  // 001 auth: 下载/预览需 download 权限 (含文档单独权限覆盖)
  const dlAuth = await requireSourceAuth(c.env, user, src.source, AUTH_DOWNLOAD, "common.noPermission", fileSourceID(path), src.relPath);
  if (!dlAuth.ok) return c.json({ code: false, data: dlAuth.error });
  const key = keyFromBase(src.source.baseKey, src.relPath);
  const io = ioClientOf(src.source);
  const fileName = (opts && opts.name) || ((typeof params.name === "string" && params.name) ? params.name : path.split("/").filter(Boolean).pop() || "file");
  const noStore = /(^|\/)\.system\/avatar\//.test(src.relPath);

  // 001 index::fileDownload: HTTP Range 支持 (视频拖动进度 / 断点续传 / 下载器分段)
  const rangeHeader = (c.req.header("range") || "").trim();
  const rangeMatch = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
  if (rangeMatch && (rangeMatch[1] || rangeMatch[2])) {
    const head = io ? await io.head(key).catch(() => null) : await c.env.FILES.head(key).catch(() => null);
    const total = head && typeof head.size === "number" ? head.size : null;
    if (total !== null) {
      let start = rangeMatch[1] ? parseInt(rangeMatch[1], 10) : 0;
      let end = rangeMatch[2] ? parseInt(rangeMatch[2], 10) : total - 1;
      if (!rangeMatch[1]) {
        // bytes=-N: 末尾 N 字节
        start = Math.max(0, total - (rangeMatch[2] ? parseInt(rangeMatch[2], 10) : 0));
        end = total - 1;
      }
      if (start > end || start >= total) {
        return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${total}` } });
      }
      end = Math.min(end, total - 1);
      const part = await readObjectRangeWithTotal(c, src.source, src.relPath, start, end, total);
      if (!part.bytes) return c.json({ code: false, data: "Not found" });
      const headers = new Headers();
      headers.set("Content-Type", getFileMimeType(fileName));
      headers.set("Content-Disposition", `${disposition}; filename="${encodeURIComponent(fileName)}"`);
      headers.set("Accept-Ranges", "bytes");
      headers.set("Content-Range", `bytes ${start}-${end}/${total}`);
      headers.set("Content-Length", String(part.bytes.byteLength));
      if (disposition === "inline") headers.set("Cache-Control", "public, max-age=3600");
      return new Response(new Blob([part.bytes as BlobPart]), { status: 206, headers });
    }
  }

  let obj: any = null;
  if (io) {
    const g = await io.get(key).catch(() => null);
    if (g) obj = { body: g.body, size: g.totalSize, writeHttpMetadata(_h: Headers) {} };
  } else {
    obj = await c.env.FILES.get(key).catch(() => null);
  }
  if (!obj) return c.json({ code: false, data: "Not found" });

  // 001 fileOutUpdate -> updateLastOpen: 记录最近打开时间
  if (user) await updateLastOpen(c.env.DB, path, user.id).catch(() => {});

  if (disposition === "attachment" && user) {
    await addAuditLog(c.env.DB, "download", user.id, path, null, null, null);
  }
  // 001 fileViewLog 开关: 开启后记录文件预览日志 (file.view); 官方在 typeList 中仅此时展示该类型
  if (disposition === "inline" && user) {
    const fileViewLog = await getSetting(c.env.DB, "fileViewLog");
    if (fileViewLog === "1") {
      await addAuditLog(c.env.DB, "file.view", user.id, path, null, null, null).catch(() => {});
    }
  }
  // 头像等用户资料图不缓存, 保证重新上传后立即刷新(同一 URL 会命中旧缓存)
  return fileStreamResponse(c, obj, fileName, disposition, noStore);
}

export async function fileViewHandler(c: AppContext): Promise<Response> {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = typeof params.path === "string" ? params.path : "";
  const name = path.split("/").filter(Boolean).pop() || "";
  const extMatch = name.match(/\.([^./]+)$/);
  const ext = extMatch ? extMatch[1].toLowerCase() : "";

  if (!ext) return c.json({ code: true, data: null });

  try {
    const src = await resolveFileSource(c.env, user, path);
    if (!src.ok) return c.json({ code: true, data: null });
    // 001 IO::info: 文件不存在则无预览入口 (R2 或 io 外链均检查)
    const head = await headObject(c, src.source, src.relPath);
    if (!head) return c.json({ code: true, data: null });
    const viewAuth = await requireSourceAuth(c.env, user, src.source, AUTH_VIEW, undefined, undefined, src.relPath);
    if (!viewAuth.ok) return c.json({ code: true, data: null });

    const appHost = getAppHost(c);
    const list: Array<Record<string, unknown>> = [];
    for (const pluginName of ALL_PLUGINS) {
      const meta = await getPluginMeta(c.env.DB, pluginName);
      if (!meta || meta.status !== 1) continue;
      const pkg = await loadPluginPackage(c.env.ASSETS, pluginName);
      if (!pkg) continue;
      const config = normalizePluginConfig({ ...defaultPluginConfig(pkg), ...meta.config });
      const fileExt = String(config.fileExt || "")
        .split(/[,\s，;]+/)
        .map((x) => x.trim().replace(/^\.+/, "").toLowerCase())
        .filter(Boolean);
      if (!fileExt.includes(ext)) continue;
      const fileOpenSort = parseInt(String(config.fileSort ?? pkg.configItem?.fileSort ?? 0), 10) || 0;
      list.push({
        app: pluginName,
        name: pluginName,
        fileOpenSort,
        link: `${appHost}index.php?plugin/${pluginName}/&path=${encodeURIComponent(path)}&ext=${encodeURIComponent(ext)}&name=${encodeURIComponent(name)}`,
      });
    }
    if (list.length === 0) return c.json({ code: true, data: null });
    list.sort((a, b) => (b.fileOpenSort as number) - (a.fileOpenSort as number));

    // 用户默认打开方式 kodAppDefault: {"ext":"appName"}
    let app = list[0].app as string;
    const kodAppDefault = await getUserOption(c.env.DB, user.id, "kodAppDefault").catch(() => null);
    if (kodAppDefault) {
      try {
        const map = JSON.parse(kodAppDefault);
        if (map && typeof map === "object" && typeof map[ext] === "string" && list.some((x) => x.app === map[ext])) {
          app = map[ext];
        }
      } catch {
        // ignore malformed
      }
    }
    const chosen = list.find((x) => x.app === app) || list[0];
    return c.json({ code: true, data: { ...chosen, ext, list } });
  } catch (err: any) {
    return c.json({ code: false, data: err.message });
  }
}

export function normalizeVirtualPath(raw: string): string {
  const prefixMatch = (raw || "").match(/^(\{source:(home|\d+)\}|\{io:\d+\}|\{search\}[^/]*)(.*)$/);
  const prefix = prefixMatch ? prefixMatch[1] : "";
  let rest = prefixMatch ? prefixMatch[3] : raw || "";
  const segs = rest.replace(/\\/g, "/").split("/").filter((s) => s && s !== ".");
  rest = segs.join("/");
  const cleaned = rest ? "/" + rest.replace(/\/+/g, "/") : "/";
  return prefix ? prefix + cleaned : "/" + cleaned.replace(/^\/+/, "");
}

export async function resolveParsePath(c: AppContext, raw: string, allowNotMatch: boolean): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const cleaned = normalizeVirtualPath(raw);
  const m = cleaned.match(/^(\{source:(home|\d+)\}|\{io:\d+\})/);
  if (m) {
    const prefix = m[1];
    if (prefix === "{source:home}") return { ok: true, path: cleaned };
    const ioM = prefix.match(/^\{io:(\d+)\}$/);
    const srcM = prefix.match(/^\{source:(\d+)\}$/);
    let exists = false;
    if (ioM) {
      const io = await getIoSourceById(c.env.DB, parseInt(ioM[1], 10)).catch(() => null);
      exists = !!io && parseInt(String(io.status ?? "0"), 10) === 1;
    } else if (srcM) {
      const g = await c.env.DB.prepare("SELECT status FROM groups WHERE id = ?")
        .bind(parseInt(srcM[1], 10)).first().catch(() => null);
      exists = !!g && (g as any).status !== 0;
    }
    if (exists) return { ok: true, path: cleaned };
    if (allowNotMatch) return { ok: true, path: prefix + "/" };
    return { ok: false, error: "common.pathNotExists" };
  }
  return { ok: true, path: cleaned };
}

export async function checkFileViewToken(c: AppContext, params: Record<string, any>): Promise<{ ok: true } | { ok: false; error: string }> {
  const path = String(params.path ?? "");
  if (!path) return { ok: false, error: "explorer.share.errorParam" };
  const meta = await getPluginMeta(c.env.DB, "fileView");
  const apiKey = meta?.config?.apiKey;
  if (!apiKey) return { ok: false, error: "fileView not open ,or apiKey is empty!" };
  const timeTo = parseInt(String(params.timeTo ?? ""), 10) || 0;
  const token = (await sha256Hex(path + String(timeTo) + apiKey)).slice(0, 32);
  if (token !== String(params.token ?? "")) return { ok: false, error: "token common.error" };
  if (timeTo && timeTo <= Math.floor(Date.now() / 1000)) return { ok: false, error: "token common.expired" };
  return { ok: true };
}
