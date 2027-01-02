/**
 * Explorer 个人应用类接口: 轻应用 (lightApp)、收藏 (fav)、个人标签 (tag)。
 * 从 explorer-api.ts 拆出，路由路径、鉴权与响应保持完全一致。
 */
import { Hono } from "hono";
import { authRequired } from "../lib/auth";
import { addAuditLog, getFavorites, addFavorite, removeFavoriteByName, renameFavorite, favMoveTop, favMoveBottom, favResetSort, getUserTags, addTag, editTag, removeTag, tagMoveTop, tagMoveBottom, tagResetSort, getTagSources, tagAddSources, tagRemoveSources, getLightApps, addLightApp, updateLightApp, removeLightApp } from "../lib/db";
import type { LightAppItem } from "../lib/db";
import { keyFromBase } from "../lib/r2";
import { resolveFileSource } from "../lib/source";
import { ioClientOf } from "../lib/io";
import { BUILTIN_LIGHT_APPS } from "../lib/light-apps-data";
import { t } from "../lib/i18n";
import { toUnix } from "../lib/time";
import { reqParams } from "../lib/http";
import { headObject, mapSourceIDToPaths } from "../lib/explorer-fs";
import { explorerRoleGuard } from "./explorer-guard";

type Vars = { currentUser: import("../lib/auth").AuthUser };
type AppContext = any;
const explorerMiscApi = new Hono<{ Bindings: Env; Variables: Vars }>();

explorerMiscApi.use("*", explorerRoleGuard);
explorerMiscApi.use("*", authRequired);

// ============ lightApp (轻应用) ============

/** Seed built-in light apps when the table is empty (mirrors 001 initApp). */
async function seedLightAppsIfEmpty(db: D1Database) {
  const row = await db.prepare("SELECT COUNT(*) AS c FROM light_app").first<{ c: number }>();
  if ((row?.c ?? 0) > 0) return;
  for (const app of BUILTIN_LIGHT_APPS) {
    await addLightApp(db, app);
  }
}

/**
 * Parse the front-end light app form payload into the stored structure.
 * Front end submits a flat object: { name, group, desc, type, value, icon, openType, width, height, resize, simple, ... }
 * Stored structure nests everything except name/group/desc into content: { type, value, icon, options }.
 */
function parseLightAppData(raw: unknown): LightAppItem | null {
  if (typeof raw !== "string" || !raw) return null;
  let d: any;
  try {
    d = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!d || typeof d !== "object" || Array.isArray(d) || !d.name) return null;
  // 前端实际提交的是嵌套结构 { name, group, desc, content: { type, value, icon, options } }
  // （见 static main.js parseData: t.content = _.pick(e, "type","value","icon")）；
  // 这里展平 content 到顶层，兼容扁平结构与嵌套结构两种格式，避免 value/icon 丢失。
  const content = d.content && typeof d.content === "object" ? d.content : {};
  const flat = { ...d, ...content };
  const options: Record<string, any> = {};
  const skip = new Set(["name", "group", "desc", "type", "value", "icon", "content", "options"]);
  for (const [k, v] of Object.entries(flat)) {
    if (!skip.has(k)) options[k] = v;
  }
  if (content.options && typeof content.options === "object") {
    Object.assign(options, content.options);
  }
  return {
    name: String(flat.name),
    group: typeof flat.group === "string" && flat.group ? flat.group : "tools",
    desc: typeof flat.desc === "string" ? flat.desc : "",
    content: {
      type: typeof flat.type === "string" ? flat.type : "url",
      value: typeof flat.value === "string" ? flat.value : "",
      icon: typeof flat.icon === "string" ? flat.icon : "",
      options,
    },
  };
}

explorerMiscApi.all("/lightApp/get", async (c) => {
  const params = await reqParams(c);
  const group = typeof params.group === "string" && params.group ? params.group : "all";
  await seedLightAppsIfEmpty(c.env.DB);
  const list = await getLightApps(c.env.DB, group);
  return c.json({ code: true, data: list });
});

explorerMiscApi.all("/lightApp/add", async (c) => {
  const params = await reqParams(c);
  const app = parseLightAppData(params.data);
  if (!app) return c.json({ code: false, data: "explorer.error" });
  const id = await addLightApp(c.env.DB, app);
  if (!id) return c.json({ code: false, data: "explorer.repeatError" });
  return c.json({ code: true, data: t("explorer.success") });
});

explorerMiscApi.all("/lightApp/edit", async (c) => {
  const params = await reqParams(c);
  const beforeName = typeof params.beforeName === "string" && params.beforeName
    ? params.beforeName
    : typeof params.name === "string" ? params.name : "";
  const app = parseLightAppData(params.data);
  if (!app || !beforeName) return c.json({ code: false, data: "explorer.error" });
  const dup = await c.env.DB.prepare("SELECT id FROM light_app WHERE name = ? AND name != ?").bind(app.name, beforeName).first();
  if (dup) return c.json({ code: false, data: "explorer.repeatError" });
  const updated = await updateLightApp(c.env.DB, beforeName, app);
  if (!updated) return c.json({ code: false, data: "common.notExists" });
  return c.json({ code: true, data: t("explorer.success") });
});

explorerMiscApi.all("/lightApp/del", async (c) => {
  const params = await reqParams(c);
  const name = typeof params.name === "string" ? params.name : "";
  if (!name) return c.json({ code: false, data: "explorer.error" });
  const removed = await removeLightApp(c.env.DB, name);
  if (!removed) return c.json({ code: false, data: "common.notExists" });
  return c.json({ code: true, data: t("explorer.success") });
});

/** Base64-encode an ArrayBuffer (Worker-safe). */
function encodeBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

explorerMiscApi.all("/lightApp/getUrlContent", async (c) => {
  const params = await reqParams(c);
  const url = typeof params.url === "string" ? params.url : "";
  if (!/^https?:\/\//i.test(url)) return c.json({ code: false, data: {} });
  try {
    const res = await fetch(url, { redirect: "follow" });
    const header: Record<string, string> = {};
    res.headers.forEach((v, k) => { header[k] = v; });
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    const headerAll = { all: header };
    if (ct.includes("text/html")) {
      const html = await res.text();
      return c.json({ code: true, data: { html, header: headerAll } });
    }
    if (ct.includes("image")) {
      const buf = await res.arrayBuffer();
      return c.json({ code: true, data: { content: encodeBase64(buf), isBase64: true, header: headerAll } });
    }
    return c.json({ code: true, data: { header: headerAll } });
  } catch {
    return c.json({ code: false, data: {} });
  }
});

// ============ fav (favorites) ============

async function favParams(c: AppContext): Promise<any> {
  return reqParams(c);
}

explorerMiscApi.all("/fav/get", async (c) => {
  const user = c.get("currentUser");
  const list = await getFavorites(c.env.DB, user.id);

  const items: any[] = [];
  for (const item of list as any[]) {
    const path = item.path;
    const name = item.name;
    const isFolder = item.type === "folder" || path.endsWith("/");

    let info: any = {
      name,
      path,
      type: item.type === "file" ? "file" : "folder",
      modifyTime: toUnix(item.modifyTime),
      createTime: toUnix(item.createTime),
      isFolder: isFolder,
    };
    info.sourceInfo = { isFav: 1, favName: name, favID: item.id };

    const src = await resolveFileSource(c.env, user, path);
    let key: string | null = null;
    if (src.ok) key = keyFromBase(src.source.baseKey, src.relPath);
    if (!key || !src.ok) {
      info.exists = false;
      items.push(info);
      continue;
    }
    if (isFolder) {
      const prefix = key.endsWith("/") ? key : key + "/";
      const io = ioClientOf(src.source);
      if (io) {
        const listed = await io.list(prefix);
        if (listed.folders.length === 0 && listed.files.length === 0) info.exists = false;
      } else {
        const listed = await c.env.FILES.list({ prefix, limit: 1 });
        if (listed.objects.length === 0 && (listed.delimitedPrefixes?.length ?? 0) === 0) {
          info.exists = false;
        }
      }
    } else {
      const obj = await headObject(c, src.source, src.relPath);
      if (!obj) {
        info.exists = false;
      } else {
        info.type = "file";
        info.size = obj.size;
        info.ext = name.includes(".") ? name.split(".").pop()?.toLowerCase() || "" : "";
      }
    }
    items.push(info);
  }

  return c.json({ code: true, data: items });
});

explorerMiscApi.all("/fav/add", async (c) => {
  const user = c.get("currentUser");
  const body = await favParams(c);
  const path = body.path;
  const name = body.name;
  const favType = body.type || "folder";

  if (!path || !name) return c.json({ code: false, data: "参数错误" });

  const list = await getFavorites(c.env.DB, user.id);
  if (list.length > 1000) return c.json({ code: false, data: "数量已达上限" });
  for (const item of list as any[]) {
    if (item.path === path) return c.json({ code: false, data: "该路径已收藏" });
  }

  await addFavorite(c.env.DB, user.id, path, name, favType);
  await addAuditLog(c.env.DB, "fav.add", user.id, path, null, null, name);
  return c.json({ code: true, data: "添加收藏成功" });
});

explorerMiscApi.all("/fav/del", async (c) => {
  const user = c.get("currentUser");
  const body = await favParams(c);
  const name = body.name;
  if (!name) return c.json({ code: false, data: "参数错误" });

  await removeFavoriteByName(c.env.DB, user.id, name);
  await addAuditLog(c.env.DB, "fav.del", user.id, null, null, null, name);
  return c.json({ code: true, data: "取消收藏成功" });
});

explorerMiscApi.all("/fav/rename", async (c) => {
  const user = c.get("currentUser");
  const body = await favParams(c);
  const name = body.name;
  const newName = body.newName;
  if (!name || !newName) return c.json({ code: false, data: "参数错误" });

  const list = await getFavorites(c.env.DB, user.id);
  for (const item of list as any[]) {
    if (item.name === newName && item.name !== name) return c.json({ code: false, data: "名称已存在" });
  }

  await renameFavorite(c.env.DB, user.id, name, newName);
  return c.json({ code: true, data: body.path || false });
});

explorerMiscApi.all("/fav/moveTop", async (c) => {
  const user = c.get("currentUser");
  const body = await favParams(c);
  const name = body.name;
  if (!name) return c.json({ code: false, data: "参数错误" });

  await favMoveTop(c.env.DB, user.id, name);
  return c.json({ code: true, data: "success" });
});

explorerMiscApi.all("/fav/moveBottom", async (c) => {
  const user = c.get("currentUser");
  const body = await favParams(c);
  const name = body.name;
  if (!name) return c.json({ code: false, data: "参数错误" });

  await favMoveBottom(c.env.DB, user.id, name);
  return c.json({ code: true, data: "success" });
});

explorerMiscApi.all("/fav/resetSort", async (c) => {
  const user = c.get("currentUser");
  const body = await favParams(c);
  const favList = body.favList;
  if (!favList) return c.json({ code: false, data: "参数错误" });

  const idArray = String(favList).split(",").filter(Boolean);
  if (idArray.length === 0) return c.json({ code: false, data: "参数错误" });

  await favResetSort(c.env.DB, user.id, idArray);
  return c.json({ code: true, data: "success" });
});

// ============ tag (个人标签) ============

/** 解析 tag/files 请求体（POST 或 GET，含 __*@*__ 逗号转义）。 */
async function tagParams(c: AppContext): Promise<Record<string, any>> {
  return reqParams(c);
}

function parseTagFiles(raw: any): string[] {
  const s = String(raw || "").replace(/__\*@\*__/g, ",");
  return s.split(",").map((x) => x.trim()).filter(Boolean);
}

explorerMiscApi.all("/tag/get", async (c) => {
  const user = c.get("currentUser");
  const list = await getUserTags(c.env.DB, user.id);
  return c.json({ code: true, data: list });
});

explorerMiscApi.all("/tag/add", async (c) => {
  const user = c.get("currentUser");
  const body = await tagParams(c);
  const name = String(body.name || "").trim();
  const style = String(body.style || "label-grey-normal");
  if (!name) return c.json({ code: false, data: "参数错误" });
  const id = await addTag(c.env.DB, user.id, name, style);
  if (id === null) return c.json({ code: false, data: "标签已存在" });
  const list = await getUserTags(c.env.DB, user.id);
  return c.json({ code: true, data: "success", info: list });
});

explorerMiscApi.all("/tag/edit", async (c) => {
  const user = c.get("currentUser");
  const body = await tagParams(c);
  const tagID = parseInt(String(body.tagID ?? ""), 10);
  if (!Number.isInteger(tagID) || tagID <= 0) return c.json({ code: false, data: "参数错误" });
  const data: { name?: string; style?: string } = {};
  if (body.name !== undefined && body.name !== null && String(body.name).trim() !== "") data.name = String(body.name).trim();
  if (body.style !== undefined && body.style !== null) data.style = String(body.style);
  await editTag(c.env.DB, user.id, tagID, data);
  const list = await getUserTags(c.env.DB, user.id);
  return c.json({ code: true, data: "success", info: list });
});

explorerMiscApi.all("/tag/remove", async (c) => {
  const user = c.get("currentUser");
  const body = await tagParams(c);
  const tagID = parseInt(String(body.tagID ?? ""), 10);
  if (!Number.isInteger(tagID) || tagID <= 0) return c.json({ code: false, data: "参数错误" });
  await removeTag(c.env.DB, user.id, tagID);
  const list = await getUserTags(c.env.DB, user.id);
  return c.json({ code: true, data: "success", info: list });
});

explorerMiscApi.all("/tag/moveTop", async (c) => {
  const user = c.get("currentUser");
  const body = await tagParams(c);
  const tagID = parseInt(String(body.tagID ?? ""), 10);
  if (!Number.isInteger(tagID) || tagID <= 0) return c.json({ code: false, data: "参数错误" });
  await tagMoveTop(c.env.DB, user.id, tagID);
  const list = await getUserTags(c.env.DB, user.id);
  return c.json({ code: true, data: "success", info: list });
});

explorerMiscApi.all("/tag/moveBottom", async (c) => {
  const user = c.get("currentUser");
  const body = await tagParams(c);
  const tagID = parseInt(String(body.tagID ?? ""), 10);
  if (!Number.isInteger(tagID) || tagID <= 0) return c.json({ code: false, data: "参数错误" });
  await tagMoveBottom(c.env.DB, user.id, tagID);
  const list = await getUserTags(c.env.DB, user.id);
  return c.json({ code: true, data: "success", info: list });
});

explorerMiscApi.all("/tag/resetSort", async (c) => {
  const user = c.get("currentUser");
  const body = await tagParams(c);
  const idArray = String(body.tagList || "").split(",").map((x: string) => x.trim()).filter(Boolean);
  if (idArray.length === 0) return c.json({ code: false, data: "参数错误" });
  await tagResetSort(c.env.DB, user.id, idArray);
  const list = await getUserTags(c.env.DB, user.id);
  return c.json({ code: true, data: "success", info: list });
});

explorerMiscApi.all("/tag/filesAddToTag", async (c) => {
  const user = c.get("currentUser");
  const body = await tagParams(c);
  const tagID = parseInt(String(body.tagID ?? ""), 10);
  const files = parseTagFiles(body.files);
  if (!Number.isInteger(tagID) || tagID <= 0 || files.length === 0) return c.json({ code: false, data: "参数错误" });
  // 保险箱内容不支持添加标签 (001 listSafe.authCheckAllow)
  if (files.some((f) => f.startsWith("{block:safe}"))) return c.json({ code: false, data: "explorer.pathNotSupport" });
  const numericIds: number[] = [];
  const plain: string[] = [];
  for (const f of files) {
    if (/^\d+$/.test(f)) numericIds.push(parseInt(f, 10));
    else plain.push(f);
  }
  const map = numericIds.length > 0 ? await mapSourceIDToPaths(c.env, user, numericIds) : new Map<number, string>();
  const resolved = plain.concat(numericIds.map((n) => map.get(n)).filter((p): p is string => !!p));
  await tagAddSources(c.env.DB, user.id, tagID, resolved);
  return c.json({ code: true, data: "success" });
});

explorerMiscApi.all("/tag/filesRemoveFromTag", async (c) => {
  const user = c.get("currentUser");
  const body = await tagParams(c);
  const tagID = parseInt(String(body.tagID ?? ""), 10);
  const files = parseTagFiles(body.files);
  if (!Number.isInteger(tagID) || tagID <= 0 || files.length === 0) return c.json({ code: false, data: "参数错误" });
  const numericIds: number[] = [];
  const plain: string[] = [];
  for (const f of files) {
    if (/^\d+$/.test(f)) numericIds.push(parseInt(f, 10));
    else plain.push(f);
  }
  const map = numericIds.length > 0 ? await mapSourceIDToPaths(c.env, user, numericIds) : new Map<number, string>();
  // 删除时同时按真实 path 与原始 sourceID 处理，兼容历史脏数据（path 被写成 sourceID）
  const resolved = plain.concat(numericIds.map((n) => map.get(n) || String(n)));
  await tagRemoveSources(c.env.DB, user.id, tagID, resolved);
  return c.json({ code: true, data: "success" });
});


export { explorerMiscApi };
