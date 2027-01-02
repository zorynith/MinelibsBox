/**
 * D1 io_source 存储配置查询辅助。
 */
// Storage (io_source) helpers - 001 io_source 存储配置
export async function getDefaultIoSource(db: D1Database): Promise<Record<string, any> | null> {
  return db.prepare(
    "SELECT * FROM io_source WHERE status = 1 ORDER BY is_default DESC, id ASC LIMIT 1"
  ).first<Record<string, any>>().catch(() => null);
}

export async function getIoSourceById(db: D1Database, id: number): Promise<Record<string, any> | null> {
  if (!id || id <= 0) return null;
  return db.prepare("SELECT * FROM io_source WHERE id = ?").bind(id).first<Record<string, any>>().catch(() => null);
}

export async function getIoSourceList(db: D1Database): Promise<Record<string, any>[]> {
  return db.prepare("SELECT * FROM io_source ORDER BY id ASC").all<Record<string, any>>().then((r) => r.results).catch(() => []);
}
