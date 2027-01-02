/**
 * D1 用户与用户选项查询辅助。
 */
// User helpers
export async function getUserById(db: D1Database, id: number) {
  return db.prepare("SELECT * FROM users WHERE id = ?").bind(id).first();
}

export async function getUserByUsername(db: D1Database, username: string) {
  return db.prepare("SELECT * FROM users WHERE username = ?").bind(username).first();
}

/**
 * Search users by any identity field (name/username/email/phone).
 * Mirrors 001 Model('User')->userSearch($where, $field)
 */
export async function userSearch(db: D1Database, where: Record<string, string>, field: string = "userID") {
  const fields: string[] = [];
  const values: string[] = [];
  for (const [k, v] of Object.entries(where)) {
    if (!v) continue;
    fields.push(k);
    values.push(v);
  }
  if (fields.length === 0) return null;
  // 001 uses 001 column names in $where/$field; map them to the DB schema
  const colMap: Record<string, string> = {
    name: "username",
    nickName: "nickname",
    userID: "id",
    sizeMax: "size_max",
    lastLogin: "last_login",
  };
  const whereSql = fields.map((f) => `${colMap[f] || f} = ?`).join(" AND ");
  const selectCols = field.split(",").map((f) => colMap[f.trim()] || f.trim()).join(", ");
  return db.prepare(`SELECT ${selectCols} FROM users WHERE ${whereSql} LIMIT 1`).bind(...values).first();
}

/**
 * Update a user's fields, e.g. {nickName: 'x', email: 'y', avatar: 'z'}
 * Accepts both 001 field names (nickName) and DB column names (nickname).
 */
export async function userEdit(db: D1Database, userId: number, data: Record<string, string | number>) {
  const fieldMap: Record<string, string> = {
    nickName: "nickname",
    sizeMax: "size_max",
    lastLogin: "last_login",
  };
  const sets: string[] = [];
  const params: (string | number)[] = [];
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue;
    const col = fieldMap[k] || k;
    sets.push(`${col} = ?`);
    params.push(v as string | number);
  }
  if (sets.length === 0) return { success: true, meta: { changes: 0 } };
  params.push(userId);
  return db.prepare(`UPDATE users SET ${sets.join(", ")}, updated_at = datetime('now') WHERE id = ?`).bind(...params).run();
}

// User options (mirrors 001 Model('UserOption'))
export async function getUserOption(db: D1Database, userId: number, key: string, type: string = "") {
  const row = await db.prepare("SELECT value FROM user_option WHERE userID = ? AND type = ? AND key = ?")
    .bind(userId, type, key).first<{ value: string }>();
  return row?.value ?? null;
}

export async function getAllUserOptions(db: D1Database, userId: number, type: string = "") {
  const result = await db.prepare("SELECT key, value FROM user_option WHERE userID = ? AND type = ?")
    .bind(userId, type).all<{ key: string; value: string }>();
  const map: Record<string, string> = {};
  for (const r of result.results) map[r.key] = r.value;
  return map;
}

export async function setUserOption(db: D1Database, userId: number, key: string, value: string, type: string = "") {
  const now = new Date().toISOString();
  return db.prepare(
    `INSERT INTO user_option (userID, type, key, value, modifyTime, createTime) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(userID, type, key) DO UPDATE SET value = excluded.value, modifyTime = excluded.modifyTime`
  ).bind(userId, type, key, value, now, now).run();
}

export async function deleteUserOption(db: D1Database, userId: number, key: string, type: string = "") {
  return db.prepare("DELETE FROM user_option WHERE userID = ? AND type = ? AND key = ?")
    .bind(userId, type, key).run();
}
