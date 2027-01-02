/**
 * D1 Database initialization and helper functions
 */

import { SCHEMA_STATEMENTS } from "./db-schema";

export * from "./db-io";
export * from "./db-user";
export * from "./db-log";
export * from "./db-content";

export async function initDatabase(db: D1Database): Promise<void> {
  // 批量建表/索引: 单次 D1 round-trip 完成, 显著降低 worker 冷启动时间
  await db.batch(SCHEMA_STATEMENTS.map((s) => db.prepare(s)));

  // Backward-compatible column additions for existing tables
  const ensureColumns = async (table: string, cols: Array<[string, string]>) => {
    const rows = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
    const names = new Set(rows.results.map((r) => r.name));
    const missing = cols.filter(([c]) => !names.has(c));
    if (missing.length > 0) {
      await db.batch(missing.map(([, ddl]) => db.prepare(`ALTER TABLE ${table} ADD COLUMN ${ddl}`)));
    }
  };
  await ensureColumns("groups", [
    ["size_max", "size_max INTEGER NOT NULL DEFAULT 0"],
    ["size_use", "size_use INTEGER NOT NULL DEFAULT 0"],
    ["status", "status INTEGER NOT NULL DEFAULT 1"],
    ["sort", "sort INTEGER NOT NULL DEFAULT 0"],
    ["parent_level", "parent_level TEXT NOT NULL DEFAULT ','"],
    ["io_driver", "io_driver INTEGER NOT NULL DEFAULT 0"],
    ["auth_show_type", "auth_show_type TEXT NOT NULL DEFAULT 'all'"],
    ["auth_show_group", "auth_show_group TEXT NOT NULL DEFAULT ''"],
  ]);
  await ensureColumns("roles", [
    ["label", "label TEXT NOT NULL DEFAULT ''"],
    ["display", "display INTEGER NOT NULL DEFAULT 1"],
    ["sort", "sort INTEGER NOT NULL DEFAULT 0"],
    ["administrator", "administrator INTEGER NOT NULL DEFAULT 0"],
    ["system", "\"system\" INTEGER NOT NULL DEFAULT 0"],
    ["auth", "auth TEXT NOT NULL DEFAULT ''"],
  ]);
  await ensureColumns("user_groups", [
    ["authID", "authID INTEGER NOT NULL DEFAULT 0"],
    ["sort", "sort INTEGER NOT NULL DEFAULT 0"],
  ]);
  await ensureColumns("sessions", [
    ["ip", "ip TEXT NOT NULL DEFAULT ''"],
    ["ua", "ua TEXT NOT NULL DEFAULT ''"],
    ["platform", "platform TEXT NOT NULL DEFAULT ''"],
    ["device_json", "device_json TEXT NOT NULL DEFAULT ''"],
    ["login_time", "login_time INTEGER NOT NULL DEFAULT 0"],
  ]);
  await ensureColumns("users", [
    ["roleID", "roleID INTEGER NOT NULL DEFAULT 0"],
  ]);

  // Seed root department (groupID=1), mirrors 001 install addGroup()
  // Seed default admin user (密码 admin123), 幂等重建: 部署重置清空数据后自动恢复登录。
  // mirrors migrations/0002_seed.sql
  // Seed default roles / user_groups / auths; 全部 batch 单次往返
  await db.batch([
    db.prepare(
      `INSERT OR IGNORE INTO groups (id, name, parent_id, parent_level, size_max, size_use, status, sort)
       VALUES (1, '根部门', 0, ',1,', 0, 0, 1, 0)`
    ),
    db.prepare(
      `INSERT OR IGNORE INTO users (username, password_hash, nickname, role, status)
       VALUES ('admin', '240be518fabd2724ddb6f04eeb1da5967448d7e831c08c8fa822809f74c720a9', 'Administrator', 'admin', 1)`
    ),
    db.prepare(
      `INSERT OR IGNORE INTO roles (id, name, label, display, sort, administrator, "system", auth)
       VALUES
         (1, 'Administrator', 'label-green-deep', 1, 2, 1, 1, ?),
         (2, '部门管理员', 'label-blue-deep', 1, 1, 0, 1, ?),
         (3, '默认用户', 'label-blue-normal', 1, 0, 0, 1, ?)`
    ).bind(
      "explorer.add,explorer.upload,explorer.view,explorer.download,explorer.share,explorer.shareLink,explorer.remove,explorer.edit,explorer.move,explorer.serverDownload,explorer.search,explorer.unzip,explorer.zip,user.edit,user.fav,admin.index.dashboard,admin.index.setting,admin.index.loginLog,admin.index.log,admin.index.server,admin.role.list,admin.role.edit,admin.job.list,admin.job.edit,admin.member.list,admin.member.userEdit,admin.member.userAuth,admin.member.groupEdit,admin.auth.list,admin.auth.edit,admin.plugin.list,admin.plugin.edit,admin.storage.list,admin.storage.edit,admin.autoTask.list,admin.autoTask.edit",
      "explorer.add,explorer.upload,explorer.view,explorer.download,explorer.share,explorer.shareLink,explorer.remove,explorer.edit,explorer.move,explorer.serverDownload,explorer.search,explorer.unzip,explorer.zip,user.edit,user.fav,admin.index.loginLog,admin.index.log,admin.member.list,admin.member.userEdit,admin.member.userAuth,admin.member.groupEdit,admin.auth.list",
      "explorer.add,explorer.upload,explorer.view,explorer.download,explorer.share,explorer.shareLink,explorer.remove,explorer.edit,explorer.move,explorer.serverDownload,explorer.search,explorer.unzip,explorer.zip,user.edit,user.fav"
    ),
    db.prepare(
      `INSERT OR IGNORE INTO user_groups (user_id, group_id, authID, sort)
       SELECT id, 1, 1, 0 FROM users WHERE username = 'admin'`
    ),
    db.prepare(
      `INSERT OR IGNORE INTO auths (id, name, label, display, sort, auth)
       VALUES
         (1, '完全控制', 'label-green-deep', 1, 2, 33554943),
         (2, '只读', 'label-blue-normal', 1, 0, 391),
         (3, '可读写', 'label-blue-deep', 1, 1, 511)`
    ),
    // Seed 默认 R2 存储 (001 io_source): 容量 10G (R2 账号级配额上限), driver 归类为对象存储(minio 兼容 S3)
    // 001 io_source.size_max 以 GB 存储 (groups/users/io 统一 GB 语义), 前端按 ×1024³ 还原字节
    db.prepare(
      `INSERT OR IGNORE INTO io_source (id, name, driver, size_max, is_default, system, config, status, add_time, edit_time)
       VALUES (1, '系统存储', 'minio', 10, 1, 1, '{}', 1, 0, 0)`
    ),
    // 修复历史脏数据: 早期种子误将系统存储 size_max 按字节写入(10737418240), 按 GB 语义修正为 10
    db.prepare(
      `UPDATE io_source SET size_max = 10 WHERE id = 1 AND size_max = 10737418240`
    ),
    // 修复历史脏数据: 仅当 authID 为空/0 或引用了不存在的 auths 记录时才回填为默认用户(3);
    // 绝不覆盖合法的 authID(1/2/3 及自定义角色)，否则每次冷启动都会破坏成员权限(对齐 001 角色持久语义)。
    db.prepare(
      `UPDATE user_groups SET authID = 3
       WHERE authID IS NULL OR authID = 0 OR authID NOT IN (SELECT id FROM auths)`
    ),
  ]);

  // 老数据回填 roleID 主角色: admin→1, user→3 (roleID 列新增前创建的存量用户)
  await db.batch([
    db.prepare(`UPDATE users SET roleID = 1 WHERE role = 'admin' AND roleID = 0`),
    db.prepare(`UPDATE users SET roleID = 3 WHERE role = 'user' AND roleID = 0`),
  ]);
}

// Source meta (mirrors 001 io_source meta columns: desc, systemSort, systemLock, folderPassword, user_source*)
export async function getSourceMeta(db: D1Database, sourceID: string | number): Promise<Record<string, string>> {
  const rows = await db.prepare("SELECT key, value FROM source_meta WHERE sourceID = ?")
    .bind(String(sourceID)).all<{ key: string; value: string }>();
  const map: Record<string, string> = {};
  for (const r of rows.results) map[r.key] = r.value;
  return map;
}

export async function getSourceMetaValue(db: D1Database, sourceID: string | number, key: string): Promise<string | null> {
  const row = await db.prepare("SELECT value FROM source_meta WHERE sourceID = ? AND key = ?")
    .bind(String(sourceID), key).first<{ value: string }>();
  return row?.value ?? null;
}

export async function setSourceMeta(db: D1Database, sourceID: string | number, key: string, value: string | null | undefined) {
  const sid = String(sourceID);
  if (value === null || value === undefined || value === "") {
    return db.prepare("DELETE FROM source_meta WHERE sourceID = ? AND key = ?").bind(sid, key).run();
  }
  const now = Math.floor(Date.now() / 1000);
  return db.prepare(
    `INSERT INTO source_meta (sourceID, key, value, createTime, modifyTime) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(sourceID, key) DO UPDATE SET value = excluded.value, modifyTime = excluded.modifyTime`
  ).bind(sid, key, String(value), now, now).run();
}

export async function setSourceMetaBulk(db: D1Database, sourceID: string | number, obj: Record<string, any>) {
  for (const [k, v] of Object.entries(obj)) {
    await setSourceMeta(db, sourceID, k, v === null || v === undefined ? "" : String(v));
  }
}

// 加密文件夹会话 (mirrors 001 Session folderPassword_{sourceID})
export async function getFolderPasswordSession(db: D1Database, userID: number, sourceID: string | number): Promise<string | null> {
  const row = await db.prepare("SELECT password FROM folder_password WHERE userID = ? AND sourceID = ?")
    .bind(userID, String(sourceID)).first<{ password: string }>()
    .catch(() => null);
  return row?.password ?? null;
}

export async function setFolderPasswordSession(db: D1Database, userID: number, sourceID: string | number, password: string) {
  const now = Math.floor(Date.now() / 1000);
  return db.prepare(
    `INSERT INTO folder_password (userID, sourceID, password, time) VALUES (?, ?, ?, ?)
     ON CONFLICT(userID, sourceID) DO UPDATE SET password = excluded.password, time = excluded.time`
  ).bind(userID, String(sourceID), password, now).run();
}

// Verify codes (image captcha + message codes) - mirrors 001 Session/Cache
export async function setVerifyCode(db: D1Database, key: string, code: string, type: string = "") {
  const now = Math.floor(Date.now() / 1000);
  return db.prepare(
    `INSERT INTO verify_code (code_key, type, code, cnt, time, created_at) VALUES (?, ?, ?, 0, ?, datetime('now'))
     ON CONFLICT(code_key) DO UPDATE SET code = excluded.code, cnt = 0, time = excluded.time, type = excluded.type`
  ).bind(key, type, code, now).run();
}

export async function getVerifyCode(db: D1Database, key: string) {
  return db.prepare("SELECT * FROM verify_code WHERE code_key = ?").bind(key).first();
}

export async function updateVerifyCodeCnt(db: D1Database, key: string, cnt: number) {
  return db.prepare("UPDATE verify_code SET cnt = ? WHERE code_key = ?").bind(cnt, key).run();
}

export async function deleteVerifyCode(db: D1Database, key: string) {
  return db.prepare("DELETE FROM verify_code WHERE code_key = ?").bind(key).run();
}

// Session helpers
export async function createSession(db: D1Database, userId: number, expiresHours: number = 24): Promise<string> {
  const id = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + expiresHours * 3600 * 1000).toISOString();
  await db.prepare("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)")
    .bind(id, userId, expiresAt).run();
  return id;
}

export async function getSession(db: D1Database, sessionId: string) {
  return db.prepare(`
    SELECT s.*, u.username, u.nickname, u.role, u.roleID, u.config_json, u.email, u.phone, u.avatar, u.sex, u.status, u.size_max, u.last_login
    FROM sessions s JOIN users u ON s.user_id = u.id
    WHERE s.id = ? AND s.expires_at > datetime('now')
  `).bind(sessionId).first();
}

export async function deleteSession(db: D1Database, sessionId: string) {
  return db.prepare("DELETE FROM sessions WHERE id = ?").bind(sessionId).run();
}

// Settings helpers
/**
 * settings 全表内存缓存(TTL 30s)。
 * 单个请求链路里 getSetting 会被调用多次(explorer/sign/csrf/login-state 等),
 * 单行查询各自计费; 改为 30s 读一次全表, 其余请求走内存查找。写入时立即失效。
 */
let settingsCache: { at: number; map: Map<string, string> } | null = null;
const SETTINGS_CACHE_TTL = 30_000;

async function loadAllSettings(db: D1Database): Promise<Map<string, string> | null> {
  if (settingsCache && Date.now() - settingsCache.at < SETTINGS_CACHE_TTL) return settingsCache.map;
  try {
    const rows = await db.prepare("SELECT key, value FROM settings").all<{ key: string; value: string }>();
    const map = new Map<string, string>();
    for (const r of rows.results || []) map.set(r.key, r.value);
    settingsCache = { at: Date.now(), map };
    return map;
  } catch {
    return null;
  }
}

/**
 * 读取设置项。
 * fresh=true 时跳过 30s 缓存直接查库, 供安装状态、CSRF 开关、签名密钥等
 * "改动后需要立即生效"的场景使用。
 */
export async function getSetting(db: D1Database, key: string, fresh = false): Promise<string | null> {
  if (!fresh) {
    const map = await loadAllSettings(db);
    if (map && map.size > 0) return map.get(key) ?? null;
  }
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

export async function setSetting(db: D1Database, key: string, value: string) {
  settingsCache = null;
  return db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").bind(key, value).run();
}

/**
 * 001 SystemOption 中语义为 "JSON 字符串" 的配置项。
 * 前端 (admin 表单 / 属性面板) 用 jsonDecode(...) 解析这些值, 因此下发时必须保持字符串,
 * 不能像其它配置那样 JSON.parse 成数组/对象。
 */
export const RAW_STRING_SETTING_KEYS = new Set(["sourceSecretList", "sourceSecretSetUser"]);

/** settings.value 的读取解析: JSON 优先, 但 sourceSecretList 等保持原始字符串。 */
export function parseSettingValue(key: string, raw: string): any {
  if (RAW_STRING_SETTING_KEYS.has(key)) return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** 写入前的归一化: 保证 sourceSecretList 始终以 JSON 字符串落库 (001 SystemOption 行为)。 */
export function normalizeSettingValue(_key: string, value: any): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

