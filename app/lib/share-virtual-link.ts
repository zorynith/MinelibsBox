/**
 * Share 外链/内部分享链接生成与分享项文件浏览。
 */
import { getSessionId } from "../lib/auth";
import type { AuthUser } from "../lib/auth";
import { getUserById, getSetting } from "../lib/db";
import { getAppHost } from "../lib/user-system";
import { apiSignMake } from "../lib/api-sign";
import { listDirectory } from "../lib/r2";
import { md5, mcryptEncode } from "../lib/mcrypt";
import { nowSec, toUnix } from "../lib/time";
import { getShareById, parsePublishPath } from "../lib/share";
import { getShareToList } from "../lib/share-to";
import { joinShareRealPath, shareStorageKey } from "./share-core";
import type { AppContext } from "./share-core";
import { getUserGroupTree } from "./share-virtual-list";

export async function link(env: Env, appHost: string, path: string, downFilename = ""): Promise<string> {
  const pass = (await getSetting(env.DB, "systemPassword", true)) || "";
  const hash = mcryptEncode(path, pass);
  const name = path.split("/").filter(Boolean).pop() || "";
  const addParam = downFilename
    ? "&downFilename=" + encodeURIComponent(downFilename)
    : "&name=/" + encodeURIComponent(name);
  return appHost + "index.php?explorer/share/file&hash=" + encodeURIComponent(hash) + addParam;
}

export async function linkFile(env: Env, appHost: string, file: string, addParam = ""): Promise<string> {
  const pass = (await getSetting(env.DB, "systemPassword", true)) || "";
  const hash = mcryptEncode(file, pass);
  return appHost + "index.php?explorer/share/file&hash=" + encodeURIComponent(hash) + (addParam ? "&" + addParam : "");
}

export async function linkSafe(
  c: AppContext,
  user: AuthUser | undefined,
  path: string,
  downFilename = ""
): Promise<string> {
  if (!user) return link(c.env, getAppHost(c), path, downFilename);
  if (!path) return "";
  const name = path.split("/").filter(Boolean).pop() || "";
  // 001: apiSignMake('explorer/index/fileOut', array('path'=>$path))
  let url = await apiSignMake(c, "explorer/index/fileOut", { path }, user.id);
  url += "&name=/" + encodeURIComponent(name);
  if (downFilename) url += "&downFilename=" + encodeURIComponent(downFilename);
  return url;
}

export async function linkOut(
  c: AppContext,
  path: string,
  token = false,
  info?: { name?: string; modifyTime?: string; size?: number }
): Promise<string> {
  const isSharePath = path.startsWith("{shareItemLink:") || path.startsWith("{shareItem:");
  const apiKey = isSharePath ? "explorer/share/fileOut" : "explorer/index/fileOut";
  let etag = md5(path).slice(0, 5);
  let name = c.req?.query?.("name") ? encodeURIComponent(String(c.req.query("name"))) : "";
  if (info) {
    name = encodeURIComponent(info.name || "");
    etag = md5(String(info.modifyTime ?? "") + String(info.size ?? "")).slice(0, 5);
  }
  let url =
    getAppHost(c) +
    "index.php?" +
    apiKey +
    "&path=" +
    encodeURIComponent(path) +
    "&et=" +
    etag +
    "&name=/" +
    name;
  if (token) url += "&accessToken=" + encodeURIComponent(getSessionId(c) || "");
  return url;
}

export async function shareItemFileOut(
  env: Env,
  user: AuthUser,
  shareID: number,
  rel: string
): Promise<{ obj: R2ObjectBody; name: string; isFolder: boolean } | null> {
  const share = await getShareById(env.DB, shareID);
  if (!share) return null;
  const isOwner = share.userID === user.id;
  if (!isOwner) {
    const groupTree = await getUserGroupTree(env.DB, user.id);
    const targets = await getShareToList(env.DB, shareID);
    const hit = targets.some(
      (t) =>
        (t.targetType === 1 && t.targetID === user.id) ||
        (t.targetType === 2 && groupTree.includes(t.targetID))
    );
    if (!hit) return null;
  }
  const owner = (await getUserById(env.DB, share.userID)) as { username: string } | null;
  if (!owner) return null;

  const realPath = joinShareRealPath(share.sourcePath, rel);
  const isFolder = realPath.endsWith("/");
  const key = shareStorageKey(owner.username, realPath);
  if (isFolder) return null;
  const obj = await env.FILES.get(key);
  if (!obj) return null;
  const name = realPath.split("/").filter(Boolean).pop() || "file";
  return { obj, name, isFolder };
}

export async function listShareItemDir(
  env: Env,
  user: AuthUser,
  shareID: number,
  rel: string,
  thisPath: string
): Promise<Record<string, unknown> | null> {
  const share = await getShareById(env.DB, shareID);
  if (!share) return null;
  const isOwner = share.userID === user.id;
  if (!isOwner) {
    const groupTree = await getUserGroupTree(env.DB, user.id);
    const targets = await getShareToList(env.DB, shareID);
    const hit = targets.some(
      (t) =>
        (t.targetType === 1 && t.targetID === user.id) ||
        (t.targetType === 2 && groupTree.includes(t.targetID))
    );
    if (!hit) return null;
  }
  const owner = (await getUserById(env.DB, share.userID)) as { username: string } | null;
  if (!owner) return null;

  const realDir = joinShareRealPath(share.sourcePath, rel, true);
  const virtualDir = `{shareItem:${shareID}}` + (rel ? "/" + rel.replace(/\/+$/, "") + "/" : "/");
  const displayRoot = share.title || share.sourcePath.split("/").filter(Boolean).pop() || "分享";
  const displayPath = (virtual: string) => virtual.replace(/^\{shareItem:\d+\}/, displayRoot);
  try {
    // 发布临时目录的 realDir 为 {publish:...} 虚拟前缀, 展开为 __publish__ 前缀列出
    const pub = parsePublishPath(realDir);
    const listBase = pub ? "" : owner.username;
    const listDir = pub ? pub.key + "/" : realDir;
    const { folders, files } = await listDirectory(env.FILES, listBase, listDir);
    const folderList = folders
      .map((f) => f.key.split("/").filter(Boolean).pop() || "")
      .filter((name) => name && !name.startsWith("."))
      .map((name) => ({
        name,
        path: virtualDir + name + "/",
        pathDisplay: displayPath(virtualDir + name + "/"),
        type: "folder",
        isFolder: true,
        isWriteable: true,
        isReadable: true,
        ext: "folder",
        size: 0,
        modifyTime: nowSec(),
        createTime: nowSec(),
      }));
    const fileList = files
      .filter((f) => {
        const n = f.key.split("/").pop() || "";
        return n !== ".keep" && !n.startsWith(".");
      })
      .map((f) => {
        const name = f.key.split("/").pop() || f.key;
        return {
          name,
          path: virtualDir + name,
          pathDisplay: displayPath(virtualDir + name),
          type: "file",
          isFolder: false,
          isWriteable: true,
          isReadable: true,
          ext: name.includes(".") ? name.split(".").pop()!.toLowerCase() : "",
          size: f.size,
          modifyTime: toUnix(f.uploaded),
          createTime: nowSec(),
        };
      });
    const curRel = rel.replace(/\/+$/, "");
    return {
      current: {
        name: curRel ? curRel.split("/").pop()! : share.title,
        path: virtualDir,
        pathDisplay: displayPath(virtualDir),
        type: "folder",
        isFolder: true,
        isWriteable: true,
        isReadable: true,
      },
      folderList,
      fileList,
      groupList: [],
      pageInfo: { totalNum: folderList.length + fileList.length, pageNum: 500, page: 1, pageTotal: 1 },
      thisPath,
      targetSpace: { sizeMax: 0, sizeUse: 0 },
    };
  } catch {
    return null;
  }
}
