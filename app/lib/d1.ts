/**
 * D1 查询统一辅助: 收敛 prepare/bind/all|first|run 的重复写法, 便于显式声明结果类型。
 */
export async function dbAll<T = Record<string, unknown>>(db: D1Database, sql: string, params: unknown[] = []): Promise<T[]> {
  const stmt = db.prepare(sql);
  const res = params.length ? await stmt.bind(...params).all<T>() : await stmt.all<T>();
  return (res?.results ?? []) as T[];
}

export async function dbFirst<T = Record<string, unknown>>(db: D1Database, sql: string, params: unknown[] = []): Promise<T | null> {
  const stmt = db.prepare(sql);
  const row = params.length ? await stmt.bind(...params).first<T>() : await stmt.first<T>();
  return (row ?? null) as T | null;
}

export async function dbRun(db: D1Database, sql: string, params: unknown[] = []): Promise<D1Result> {
  const stmt = db.prepare(sql);
  return params.length ? await stmt.bind(...params).run() : await stmt.run();
}
