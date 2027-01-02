/**
 * Explorer 左侧块列表与私密保险箱辅助。
 */
import { getIoSourceList, getTagSources, getUserOption, getUserTags } from "./db";
import { listAllFiles, listDirectory } from "./r2";
import { userSource } from "./source";
import { displayPath, fileSourceID, kodFileType } from "./explorer-fs";
import { ioSourceUsedSize } from "./explorer-space";
import { getAppHost } from "./user-system";
import { applyPathInfoCoverBatch } from "./user-view";
import { applyClientThumbCovers } from "./file-thumb";
import { nowSec, toUnix } from "./time";
import { fileItem, folderItem, ioTypeLabel, pathParseOexe, type AppContext, type ExplorerPath, type Vars } from "./explorer-path";

export const FILE_TYPE_BLOCKS: { key: string; name: string; ext: string }[] = [
  { key: "doc", name: "文档", ext: "txt,md,pdf,ofd,doc,docx,xls,xlsx,ppt,pptx,xps,pps,ppsx,ods,odt,odp,docm,dot,dotm,xlsb,xlsm,mht,djvu,wps,dpt,csv,et,ett,pages,numbers,key,dotx,vsd,vsdx,mpp" },
  { key: "image", name: "图片", ext: "jpg,jpeg,png,gif,bmp,ico,svg,webp,tif,tiff,cdr,svgz,xbm,eps,pjepg,heic,raw,psd,ai" },
  { key: "music", name: "音乐", ext: "mp3,wav,wma,m4a,ogg,omf,amr,aa3,flac,aac,cda,aif,aiff,mid,ra,ape" },
  { key: "movie", name: "视频", ext: "mp4,flv,rm,rmvb,avi,mkv,mov,f4v,mpeg,mpg,vob,wmv,ogv,webm,3gp,mts,m2ts,m4v,mpe,3g2,asf,dat,asx,wvx,mpa" },
  { key: "zip", name: "压缩包", ext: "zip,gz,rar,iso,tar,7z,ar,bz,bz2,xz,arj" },
  { key: "others", name: "其他", ext: "" },
];

export function blockName(id: string): string {
  const map: Record<string, string> = {
    root: "全部",
    files: "位置",
    tools: "工具",
    fileType: "文件类型",
    fileTag: "个人标签",
    driver: "挂载",
    safe: "私密保险箱",
  };
  return map[id] || "全部";
}

export async function safePathState(db: D1Database, userId: number): Promise<string> {
  const open = await getUserOption(db, userId, "safe_open", "safe");
  if (open !== "1") return "isNotOpen";
  const unlocked = await getUserOption(db, userId, "safe_unlocked", "safe");
  return unlocked === "1" ? "isLogin" : "isNotLogin";
}

export function blockItems(): Record<string, any> {
  return {
    files: { name: "位置", open: true },
    tools: { name: "工具", open: true },
    fileType: { name: "文件类型", open: false, children: true, pathDesc: "按文件类型浏览" },
    fileTag: { name: "个人标签", open: false, children: true, pathDesc: "按标签浏览" },
    driver: { name: "挂载 (admin)", open: false, pathDesc: "存储挂载" },
  };
}

export async function blockRoot(c: AppContext, user: Vars["currentUser"], isAdmin: boolean): Promise<any[]> {
  const items = blockItems();
  if (!isAdmin) delete items.driver;
  const result: any[] = [];
  for (const [type, item] of Object.entries(items)) {
    const block: any = { ...item, path: `{block:${type}}/`, type: "folder", isParent: true };
    if (block.open || block.children) {
      // 嵌套为 {folderList:[...]} 结构，前端 dataFilterTree 会递归生成
      // _itemDataBefore/isParent/pathFather，既支持展开也支持直点导航。
      block.children = { folderList: await blockChildren(c, user, type, isAdmin), fileList: [], groupList: [] };
    }
    result.push(block);
  }
  return result;
}

export async function blockFiles(c: AppContext, user: Vars["currentUser"]): Promise<any[]> {
  const list: any[] = [
    { name: "收藏夹", path: "{userFav}/", pathDesc: "我的收藏", type: "folder", isParent: true },
    { name: "个人空间", path: "{source:home}/", sourceRoot: "userSelf", open: true, pathDesc: "个人空间", type: "folder", isParent: true },
    { name: "我的部门", path: "{groupRootSelf}/", pathDesc: "所在部门", type: "folder", isParent: true },
    { name: "分享给我的", path: "{shareToMe}/", pathDesc: "他人分享", type: "folder", isParent: true },
    {
      name: "私密保险箱", path: "{block:safe}/", sourceAt: "pathSafeSpace",
      pathSafe: await safePathState(c.env.DB, user.id), icon: "user-folder-safe",
      pathDesc: "私密保险箱", type: "folder", isParent: true,
    },
  ];
  // 子目录通过 {source:home} 等路径异步加载，避免嵌套 children 缺失 _itemDataBefore。
  return list;
}

export function blockTools(): any[] {
  return [
    { name: "最近文档", path: "{userRencent}/", pathDesc: "最近使用", type: "folder", isParent: true },
    { name: "我的相册", path: "{userFileType:photo}/", pathDesc: "图片视频", type: "folder", isParent: true },
    { name: "我分享的", path: "{userShare}/", pathDesc: "分享给他人", type: "folder", isParent: true },
    { name: "外链分享", path: "{userShareLink}/", pathDesc: "外链文件", type: "folder", isParent: true },
    { name: "回收站", path: "{userRecycle}/", pathDesc: "已删除文件", type: "folder", isParent: true },
  ];
}

export function blockFileType(): any[] {
  return FILE_TYPE_BLOCKS.map((t) => ({
    name: t.name,
    path: `{userFileType:${t.key}}/`,
    ext: t.ext,
    extType: t.key,
    type: "folder",
  }));
}

export async function blockFileTag(c: AppContext, user: Vars["currentUser"]): Promise<any[]> {
  const tags = await getUserTags(c.env.DB, user.id);
  const list: any[] = [];
  for (const t of tags as any[]) {
    const sources = await getTagSources(c.env.DB, user.id, t.id);
    list.push({
      name: t.name,
      path: `{userFileTag:${t.id}}/`,
      icon: `tag-label label ${t.style || "label-grey-normal"}`,
      tagInfo: t,
      tagHas: sources.length,
      pathDesc: "按个人标签筛选",
      type: "folder",
    });
  }
  return list;
}

export async function blockDriver(c: AppContext, user: Vars["currentUser"]): Promise<any[]> {
  const isAdmin = user.role === "admin";
  const list = await getIoSourceList(c.env.DB);
  const out: any[] = [];
  for (const s of list) {
    if (parseInt(String(s.status ?? "0"), 10) !== 1) continue;
    const system = parseInt(String(s.system ?? "0"), 10) === 1;
    // 系统内置存储(R2 本地)仅管理员可见, 避免普通用户绕开个人空间前缀
    if (system && !isAdmin) continue;
    out.push({
      name: s.name,
      path: `{io:${s.id}}/`,
      type: "folder",
      isFolder: true,
      isParent: true,
      // 001 listDriver::driverMake: ioType 为驱动类型文案, ioDriver 为驱动原始名
      ioType: ioTypeLabel(String(s.driver || "")),
      ioDriver: s.driver,
      driverType: s.driver,
      ioIsSystem: system ? 1 : 0,
      icon: "io-" + String(s.driver || "").toLowerCase(),
      size: await ioSourceUsedSize(c.env, s),
      driverSpace: Math.round(parseInt(String(s.size_max ?? "0"), 10) * 1024 * 1024 * 1024),
      pathDesc: system ? `系统存储: ${s.name}` : `挂载存储: ${s.name}`,
    });
  }
  return out;
}

export async function blockChildren(c: AppContext, user: Vars["currentUser"], type: string, isAdmin: boolean): Promise<any[]> {
  switch (type) {
    case "root": return blockRoot(c, user, isAdmin);
    case "files": return blockFiles(c, user);
    case "tools": return blockTools();
    case "fileType": return blockFileType();
    case "fileTag": return blockFileTag(c, user);
    case "driver": return blockDriver(c, user);
    case "safe": return blockSafe(c, user);
    default: return [];
  }
}

export async function blockSafe(c: AppContext, user: Vars["currentUser"]): Promise<any[]> {
  const baseKey = `__safe__/${user.id}/`;
  const res = await listDirectory(c.env.FILES, baseKey, "/").catch(() => ({ folders: [], files: [] }));
  const virtualDir = "{block:safe}/";
  const items: any[] = res.folders
    .map((f: any) => f.key.split("/").filter(Boolean).pop() || "")
    .filter((name: string) => name && !name.startsWith("."))
    .map((name: string) => folderItem(name, virtualDir, user.id, "私密保险箱"));
  for (const f of res.files) {
    const n = f.key.split("/").pop() || "";
    if (n === ".keep" || n.endsWith(".keep") || n.startsWith(".")) continue;
    const item = fileItem(f, virtualDir, user.id, "私密保险箱");
    await pathParseOexe(c.env.FILES, baseKey, item);
    items.push(item);
  }
  return items;
}

export async function listBlockData(c: AppContext, user: Vars["currentUser"], parsed: ExplorerPath): Promise<Record<string, unknown>> {
  const blockId = parsed.blockId || "root";
  const isAdmin = user.role === "admin";
  const folderList = await blockChildren(c, user, blockId, isAdmin);
  const data: Record<string, unknown> = {
    current: { name: blockName(blockId), path: parsed.thisPath, pathDisplay: displayPath(parsed.thisPath), type: "folder", isFolder: true, isWriteable: true, isReadable: true, isTruePath: true },
    folderList,
    fileList: [],
    groupList: [],
    pageInfo: { totalNum: folderList.length, pageNum: 500, page: 1, pageTotal: Math.max(1, Math.ceil(folderList.length / 500)) },
    thisPath: parsed.thisPath,
    targetSpace: { sizeMax: 0, sizeUse: 0 },
  };
  if (blockId === "safe") data.pathSafe = await safePathState(c.env.DB, user.id);
  return data;
}

export async function listFilesByType(c: AppContext, user: Vars["currentUser"], parsed: ExplorerPath): Promise<Record<string, unknown>> {
  const typeId = parsed.typeId || "";
  const all = await listAllFiles(c.env.FILES, userSource(user).baseKey).catch(() => [] as R2Object[]);
  const fileList: Record<string, unknown>[] = [];
  for (const o of all) {
    // 跳过文件夹占位对象（R2 中以 / 结尾的 key），避免文件夹被当作文件列入类型分类
    if (o.key.endsWith("/")) continue;
    const rel = o.key.slice(o.key.indexOf("/") + 1);
    const name = rel.split("/").pop() || rel;
    if (!name) continue;
    const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
    const cat = kodFileType(name);
    const match = typeId === "photo" ? cat === "image" || cat === "movie" : cat === typeId;
    if (!match) continue;
    fileList.push({
      name,
      path: "{source:home}/" + rel,
      pathDisplay: displayPath("{source:home}/" + rel),
      type: "file",
      typeCat: cat,
      isFolder: false,
      isWriteable: true,
      isReadable: true,
      isTruePath: true,
      sourceID: fileSourceID("{source:home}/" + rel),
      ext,
      size: o.size,
      modifyTime: toUnix(o.uploaded),
      createTime: nowSec(),
    });
  }
  const typeNames: Record<string, string> = { photo: "我的相册", doc: "文档", image: "图片", music: "音乐", movie: "视频", zip: "压缩包", others: "其他" };
  const typeName = typeNames[typeId] || "文件";
  const totalNum = fileList.length;
  // 自定义封面 + fileThumb 插件(浏览器端转码): 分类目录与普通目录同样需要注入, 否则 pdf/psd/heic 等无封面
  await applyPathInfoCoverBatch(c.env.DB, fileList, getAppHost(c));
  await applyClientThumbCovers(c.env.DB, fileList, getAppHost(c));
  return {
    current: { name: typeName, path: parsed.thisPath, pathDisplay: displayPath(parsed.thisPath), type: "folder", isFolder: true, isWriteable: true, isReadable: true, isTruePath: true },
    folderList: [],
    fileList,
    groupList: [],
    pageInfo: { totalNum, pageNum: 500, page: 1, pageTotal: Math.max(1, Math.ceil(totalNum / 500)) },
    thisPath: parsed.thisPath,
    targetSpace: { sizeMax: 0, sizeUse: 0 },
  };
}

export async function safePasswordHash(db: D1Database, userId: number): Promise<string | null> {
  return getUserOption(db, userId, "safe_password", "safe");
}

export async function moveSafeToUserRoot(env: Env, userId: number, username: string): Promise<void> {
  const safePrefix = `__safe__/${userId}/`;
  const userPrefix = `${username}/`;
  let cursor: string | undefined;
  do {
    const listed = await env.FILES.list({ prefix: safePrefix, cursor, limit: 1000 });
    for (const o of listed.objects) {
      const rel = o.key.slice(safePrefix.length);
      if (!rel) continue;
      const obj = await env.FILES.get(o.key);
      if (!obj) continue;
      let destKey = userPrefix + rel;
      if (await env.FILES.head(destKey)) {
        const dot = destKey.lastIndexOf(".");
        const suffix = `-copy${Date.now()}`;
        destKey = dot > userPrefix.length ? destKey.slice(0, dot) + suffix + destKey.slice(dot) : destKey + suffix;
      }
      await env.FILES.put(destKey, obj.body, { httpMetadata: obj.httpMetadata, customMetadata: obj.customMetadata });
      await env.FILES.delete(o.key);
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
}
