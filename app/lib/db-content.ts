/**
 * D1 收藏、标签、轻应用与插件元数据辅助。
 */
import { getUserOption, setUserOption } from "./db-user";

// User fav helpers (follows 001 user_fav model behavior)
export async function getFavorites(db: D1Database, userId: number) {
  const result = await db.prepare(
    "SELECT * FROM user_fav WHERE userID = ? AND tagID = 0 ORDER BY sort ASC, id ASC"
  ).bind(userId).all();
  return result.results;
}

export async function addFavorite(db: D1Database, userId: number, filePath: string, fileName: string, favType: string = "folder") {
  const now = new Date().toISOString();
  const sortRow = await db.prepare(
    "SELECT COALESCE(MAX(sort), 0) + 1 AS nextSort FROM user_fav WHERE userID = ? AND tagID = 0"
  ).bind(userId).first<{ nextSort: number }>();
  return db.prepare(
    "INSERT INTO user_fav (userID, tagID, name, path, type, sort, modifyTime, createTime) VALUES (?, 0, ?, ?, ?, ?, ?, ?)"
  ).bind(userId, fileName, filePath, favType, sortRow?.nextSort ?? 0, now, now).run();
}

export async function removeFavoriteByName(db: D1Database, userId: number, name: string) {
  return db.prepare("DELETE FROM user_fav WHERE userID = ? AND name = ?")
    .bind(userId, name).run();
}

export async function renameFavorite(db: D1Database, userId: number, name: string, newName: string) {
  const now = new Date().toISOString();
  return db.prepare("UPDATE user_fav SET name = ?, modifyTime = ? WHERE userID = ? AND name = ?")
    .bind(newName, now, userId, name).run();
}

export async function favMoveTop(db: D1Database, userId: number, name: string) {
  const minRow = await db.prepare(
    "SELECT COALESCE(MIN(sort), 0) AS minSort FROM user_fav WHERE userID = ? AND tagID = 0"
  ).bind(userId).first<{ minSort: number }>();
  const now = new Date().toISOString();
  return db.prepare(
    "UPDATE user_fav SET sort = ?, modifyTime = ? WHERE userID = ? AND name = ? AND tagID = 0"
  ).bind((minRow?.minSort ?? 0) - 1, now, userId, name).run();
}

export async function favMoveBottom(db: D1Database, userId: number, name: string) {
  const maxRow = await db.prepare(
    "SELECT COALESCE(MAX(sort), 0) AS maxSort FROM user_fav WHERE userID = ? AND tagID = 0"
  ).bind(userId).first<{ maxSort: number }>();
  const now = new Date().toISOString();
  return db.prepare(
    "UPDATE user_fav SET sort = ?, modifyTime = ? WHERE userID = ? AND name = ? AND tagID = 0"
  ).bind((maxRow?.maxSort ?? 0) + 1, now, userId, name).run();
}

export async function favResetSort(db: D1Database, userId: number, idArray: Array<number | string>) {
  const now = new Date().toISOString();
  let idx = 0;
  for (const id of idArray) {
    await db.prepare("UPDATE user_fav SET sort = ?, modifyTime = ? WHERE userID = ? AND id = ?")
      .bind(idx++, now, userId, id).run();
  }
  return { success: true };
}

// ============ User tags (个人标签) ============

const DEFAULT_TAGS: { name: string; style: string }[] = [
  { name: "学习资料", style: "label-blue-normal" },
  { name: "工作资料", style: "label-red-normal" },
  { name: "个人资料", style: "label-yellow-normal" },
  { name: "其他", style: "label-green-normal" },
];

/** List a user's tags (creating default tags on first access). */
export async function getUserTags(db: D1Database, userID: number) {
  await initDefaultTags(db, userID);
  const result = await db.prepare(
    "SELECT * FROM user_tag WHERE userID = ? ORDER BY sort ASC, id ASC"
  ).bind(userID).all();
  return result.results;
}

/** Seed default tags when the user has none (mirrors 001 tag.initUserData). */
export async function initDefaultTags(db: D1Database, userID: number) {
  const done = await getUserOption(db, userID, "userTagInit", "flag");
  if (done === "ok") return;
  const existing = await db.prepare("SELECT COUNT(*) AS c FROM user_tag WHERE userID = ?").bind(userID).first<{ c: number }>();
  if ((existing?.c ?? 0) > 0) {
    await setUserOption(db, userID, "userTagInit", "ok", "flag");
    return;
  }
  const now = new Date().toISOString();
  let sort = 0;
  for (const t of DEFAULT_TAGS) {
    await db.prepare(
      "INSERT INTO user_tag (userID, name, style, sort, modifyTime, createTime) VALUES (?, ?, ?, ?, ?, ?)"
    ).bind(userID, t.name, t.style, sort++, now, now).run();
  }
  await setUserOption(db, userID, "userTagInit", "ok", "flag");
}

export async function addTag(db: D1Database, userID: number, name: string, style: string) {
  await initDefaultTags(db, userID);
  const dup = await db.prepare("SELECT id FROM user_tag WHERE userID = ? AND name = ?").bind(userID, name).first();
  if (dup) return null;
  const now = new Date().toISOString();
  const sortRow = await db.prepare(
    "SELECT COALESCE(MAX(sort), 0) + 1 AS nextSort FROM user_tag WHERE userID = ?"
  ).bind(userID).first<{ nextSort: number }>();
  const res = await db.prepare(
    "INSERT INTO user_tag (userID, name, style, sort, modifyTime, createTime) VALUES (?, ?, ?, ?, ?, ?)"
  ).bind(userID, name, style, sortRow?.nextSort ?? 0, now, now).run();
  return res.meta.last_row_id as number;
}

export async function editTag(db: D1Database, userID: number, tagID: number, data: { name?: string; style?: string }) {
  const now = new Date().toISOString();
  const sets: string[] = [];
  const params: (string | number)[] = [];
  if (data.name !== undefined) { sets.push("name = ?"); params.push(data.name); }
  if (data.style !== undefined) { sets.push("style = ?"); params.push(data.style); }
  if (sets.length === 0) return { success: true };
  sets.push("modifyTime = ?"); params.push(now);
  params.push(userID, tagID);
  return db.prepare(`UPDATE user_tag SET ${sets.join(", ")} WHERE userID = ? AND id = ?`).bind(...params).run();
}

export async function removeTag(db: D1Database, userID: number, tagID: number) {
  await db.prepare("DELETE FROM user_tag_source WHERE tagID = ? AND userID = ?").bind(tagID, userID).run();
  return db.prepare("DELETE FROM user_tag WHERE id = ? AND userID = ?").bind(tagID, userID).run();
}

export async function tagMoveTop(db: D1Database, userID: number, tagID: number) {
  const minRow = await db.prepare(
    "SELECT COALESCE(MIN(sort), 0) AS minSort FROM user_tag WHERE userID = ?"
  ).bind(userID).first<{ minSort: number }>();
  const now = new Date().toISOString();
  return db.prepare("UPDATE user_tag SET sort = ?, modifyTime = ? WHERE userID = ? AND id = ?")
    .bind((minRow?.minSort ?? 0) - 1, now, userID, tagID).run();
}

export async function tagMoveBottom(db: D1Database, userID: number, tagID: number) {
  const maxRow = await db.prepare(
    "SELECT COALESCE(MAX(sort), 0) AS maxSort FROM user_tag WHERE userID = ?"
  ).bind(userID).first<{ maxSort: number }>();
  const now = new Date().toISOString();
  return db.prepare("UPDATE user_tag SET sort = ?, modifyTime = ? WHERE userID = ? AND id = ?")
    .bind((maxRow?.maxSort ?? 0) + 1, now, userID, tagID).run();
}

export async function tagResetSort(db: D1Database, userID: number, idArray: Array<number | string>) {
  const now = new Date().toISOString();
  let idx = 0;
  for (const id of idArray) {
    await db.prepare("UPDATE user_tag SET sort = ?, modifyTime = ? WHERE userID = ? AND id = ?")
      .bind(idx++, now, userID, id).run();
  }
  return { success: true };
}

/** List the file paths associated with a tag. */
export async function getTagSources(db: D1Database, userID: number, tagID: number) {
  const result = await db.prepare(
    "SELECT * FROM user_tag_source WHERE userID = ? AND tagID = ? ORDER BY id ASC"
  ).bind(userID, tagID).all();
  return result.results;
}

export async function tagAddSources(db: D1Database, userID: number, tagID: number, files: string[]) {
  const now = new Date().toISOString();
  for (const f of files) {
    const path = f.endsWith("/") ? f.slice(0, -1) : f;
    const dup = await db.prepare(
      "SELECT id FROM user_tag_source WHERE userID = ? AND tagID = ? AND path = ?"
    ).bind(userID, tagID, path).first();
    if (dup) continue;
    await db.prepare(
      "INSERT INTO user_tag_source (userID, tagID, sourceID, path, modifyTime, createTime) VALUES (?, ?, '', ?, ?, ?)"
    ).bind(userID, tagID, path, now, now).run();
  }
  return { success: true };
}

export async function tagRemoveSources(db: D1Database, userID: number, tagID: number, files: string[]) {
  for (const f of files) {
    const path = f.endsWith("/") ? f.slice(0, -1) : f;
    await db.prepare(
      "DELETE FROM user_tag_source WHERE userID = ? AND tagID = ? AND path = ?"
    ).bind(userID, tagID, path).run();
  }
  return { success: true };
}

// LightApp helpers (mirrors 001 SystemLightApp model)
export interface LightAppItem {
  id?: number;
  name: string;
  group: string;
  desc: string;
  content: {
    type: string;
    value: string;
    icon: string;
    options: Record<string, any>;
  };
}

export async function getLightApps(db: D1Database, group: string = "all"): Promise<LightAppItem[]> {
  const rows = await db.prepare(
    "SELECT * FROM light_app ORDER BY sort ASC, id ASC"
  ).all<Record<string, any>>();
  const out: LightAppItem[] = [];
  for (const r of rows.results) {
    if (group !== "all" && r.group_name !== group) continue;
    out.push({
      id: r.id,
      name: r.name,
      group: r.group_name,
      desc: r.desc || "",
      content: safeParseJson(r.content) as LightAppItem["content"],
    });
  }
  return out;
}

export async function addLightApp(db: D1Database, app: LightAppItem): Promise<number | null> {
  const dup = await db.prepare("SELECT id FROM light_app WHERE name = ?").bind(app.name).first();
  if (dup) return null;
  const sortRow = await db.prepare(
    "SELECT COALESCE(MAX(sort), 0) + 1 AS nextSort FROM light_app"
  ).first<{ nextSort: number }>();
  const now = new Date().toISOString();
  const res = await db.prepare(
    "INSERT INTO light_app (name, group_name, desc, content, sort, createTime, modifyTime) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).bind(app.name, app.group || "tools", app.desc || "", JSON.stringify(app.content || {}), sortRow?.nextSort ?? 0, now, now).run();
  return res.meta.last_row_id as number;
}

export async function updateLightApp(db: D1Database, name: string, app: LightAppItem): Promise<boolean> {
  const target = await db.prepare("SELECT id FROM light_app WHERE name = ?").bind(name).first();
  if (!target) return false;
  const now = new Date().toISOString();
  await db.prepare(
    "UPDATE light_app SET name = ?, group_name = ?, desc = ?, content = ?, modifyTime = ? WHERE name = ?"
  ).bind(app.name, app.group || "tools", app.desc || "", JSON.stringify(app.content || {}), now, name).run();
  return true;
}

export async function removeLightApp(db: D1Database, name: string): Promise<boolean> {
  const res = await db.prepare("DELETE FROM light_app WHERE name = ?").bind(name).run();
  return (res.meta.changes ?? 0) > 0;
}

// Plugin status/config helpers (mirrors 001 Model('Plugin'))
export async function getPluginMeta(db: D1Database, id: string): Promise<{ status: number; config: Record<string, any> }> {
  const row = await db.prepare("SELECT status, config_json FROM plugin WHERE id = ?").bind(id).first<{ status: number; config_json: string }>();
  return {
    status: row ? row.status : 1,
    config: row ? safeParseJson(row.config_json) : {},
  };
}

/**
 * 一次性读取全部插件配置。
 * renderPluginsJs / buildPluginAppList 原先在 31 个插件的循环里各查一次单行,
 * 每次请求 31 次 D1 查询; 改为一次全表查询(通常不足 10 行)。
 */
export async function getPluginMetaAll(db: D1Database): Promise<Map<string, { status: number; config: Record<string, any> }>> {
  const map = new Map<string, { status: number; config: Record<string, any> }>();
  try {
    const rows = await db
      .prepare("SELECT id, status, config_json FROM plugin")
      .all<{ id: string; status: number; config_json: string }>();
    for (const r of rows.results || []) {
      map.set(String(r.id), { status: r.status, config: safeParseJson(r.config_json) });
    }
  } catch {
    /* 查询失败返回空表, 调用方按默认(启用/空配置)处理 */
  }
  return map;
}

export async function setPluginStatus(db: D1Database, id: string, status: number) {
  const now = new Date().toISOString();
  return db.prepare(
    "INSERT INTO plugin (id, status, config_json, updateTime) VALUES (?, ?, '{}', ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, updateTime = excluded.updateTime"
  ).bind(id, status, now).run();
}

export async function setPluginConfig(db: D1Database, id: string, config: Record<string, any>) {
  const now = new Date().toISOString();
  return db.prepare(
    "INSERT INTO plugin (id, status, config_json, updateTime) VALUES (?, 1, ?, ?) ON CONFLICT(id) DO UPDATE SET config_json = excluded.config_json, updateTime = excluded.updateTime"
  ).bind(id, JSON.stringify(config || {}), now).run();
}

function safeParseJson(s: string): any {
  try {
    return JSON.parse(s || "{}");
  } catch {
    return {};
  }
}
