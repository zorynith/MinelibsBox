/**
 * 数据备份与系统清理 (001 admin/backup + admin/storage::systemRecycleClear)
 * - runDbBackup: D1 全表导出 JSON 存 R2 .backup/
 * - runFileBackup: R2 文件实体快照到 .backup/<name>/ 前缀
 * - restoreFileBackup: 从文件快照恢复
 * - runSystemRecycleClear: 清理超期回收站 (系统回收站)
 * - syncBackupTasks / syncRecycleTask: 计划任务自动注册/移除
 *   (001 adminBackup::taskInit / adminStorage::taskInit)
 */
import { getSetting } from "./db";

/** D1 备份表清单 (与 /backup/start 导出范围一致) */
export const BACKUP_TABLES = ["users", "user_option", "verify_code", "groups", "roles", "user_groups", "group_roles", "auths", "jobs", "sessions", "settings", "user_fav", "user_tag", "user_tag_source", "shares", "share", "share_to", "share_report", "audit_logs", "light_app", "plugin", "io_source", "comment", "comment_praise", "comment_meta", "notice", "user_notice", "group_meta", "group_tag_file", "source_meta", "source_history", "source_auth", "task", "task_result", "plugin_cache"];

/** 数据库备份: D1 全表导出为 JSON 存入 R2 .backup/, 并写 backup 记录 */
export async function runDbBackup(env: Env): Promise<{ ok: boolean; id?: number; name?: string }> {
  const dump: Record<string, any[]> = {};
  for (const table of BACKUP_TABLES) {
    const rows = await env.DB.prepare(`SELECT * FROM ${table}`).all<any>().catch(() => ({ results: [] as any[] }));
    dump[table] = rows.results || [];
  }
  const json = JSON.stringify(dump);
  const ts = Math.floor(Date.now() / 1000);
  const name = `backup_db_${ts}`;
  await env.FILES.put(`.backup/${name}.json`, json, { httpMetadata: { contentType: "application/json" } });
  const res = await env.DB.prepare("INSERT INTO backup (name, type, size, createTime) VALUES (?, ?, ?, ?)")
    .bind(name, "db", json.length, ts).run();
  return { ok: true, id: res.meta?.last_row_id, name };
}

/** 文件实体备份: 把 R2 全部用户/部门文件快照复制到 .backup/<name>/ 前缀 */
export async function runFileBackup(env: Env): Promise<{ ok: boolean; id?: number; name?: string; copied?: number; totalSize?: number }> {
  const ts = Math.floor(Date.now() / 1000);
  const name = `backup_files_${ts}`;
  const destPrefix = `.backup/${name}/`;
  let copied = 0;
  let totalSize = 0;
  let cursor: string | undefined;
  do {
    const listed = await env.FILES.list({ cursor, limit: 1000 });
    for (const o of listed.objects) {
      const k = o.key;
      if (k.startsWith(".backup/")) continue;
      if (k.includes("/.upload_tmp/") || k.includes("/.temp/")) continue;
      const obj = await env.FILES.get(k);
      if (!obj) continue;
      await env.FILES.put(destPrefix + k, obj.body, { httpMetadata: obj.httpMetadata });
      copied++;
      totalSize += o.size;
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  const res = await env.DB.prepare("INSERT INTO backup (name, type, size, createTime) VALUES (?, ?, ?, ?)")
    .bind(name, "file", totalSize, ts).run();
  return { ok: true, id: res.meta?.last_row_id, name, copied, totalSize };
}

/** 从文件实体快照恢复: .backup/<name>/<原始key> → <原始key> */
export async function restoreFileBackup(env: Env, name: string): Promise<{ ok: boolean; restored: number }> {
  const prefix = `.backup/${name}/`;
  let restored = 0;
  let cursor: string | undefined;
  do {
    const listed = await env.FILES.list({ prefix, cursor, limit: 1000 });
    for (const o of listed.objects) {
      const target = o.key.slice(prefix.length);
      if (!target) continue;
      const obj = await env.FILES.get(o.key);
      if (!obj) continue;
      await env.FILES.put(target, obj.body, { httpMetadata: obj.httpMetadata });
      restored++;
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  return { ok: true, restored };
}

/** 系统回收站超期清理 (001 adminStorage::systemRecycleClear), 返回删除对象数 */
export async function runSystemRecycleClear(env: Env): Promise<number> {
  const open = await getSetting(env.DB, "systemRecycleOpen");
  if (open !== "1") return 0;
  const clearDay = parseInt((await getSetting(env.DB, "systemRecycleClear")) ?? "0", 10);
  if (!Number.isFinite(clearDay) || clearDay <= 0) return 0;
  const cutoff = Date.now() - clearDay * 24 * 3600 * 1000;
  const prefixes: string[] = [];
  const users = await env.DB.prepare("SELECT username FROM users").all<{ username: string }>().catch(() => ({ results: [] as any[] }));
  for (const u of users.results) prefixes.push(`${u.username}/.recycle/`);
  const groups = await env.DB.prepare("SELECT id FROM groups").all<{ id: number }>().catch(() => ({ results: [] as any[] }));
  for (const g of groups.results) prefixes.push(`__group__/${g.id}/.recycle/`);
  let removed = 0;
  for (const prefix of prefixes) {
    let cursor: string | undefined;
    do {
      const listed = await env.FILES.list({ prefix, cursor, limit: 1000 });
      for (const o of listed.objects) {
        if (new Date(o.uploaded).getTime() < cutoff) {
          await env.FILES.delete(o.key);
          removed++;
        }
      }
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
  }
  return removed;
}

async function ensureSystemTask(
  env: Env,
  event: string,
  name: string,
  desc: string,
  time: string,
  enable = 1,
): Promise<void> {
  const row = await env.DB.prepare("SELECT id FROM system_task WHERE event = ?").bind(event).first<any>().catch(() => null);
  if (row) {
    await env.DB.prepare("UPDATE system_task SET name = ?, desc = ?, time = ?, enable = ? WHERE id = ?")
      .bind(name, desc, time, enable, row.id).run().catch(() => {});
    return;
  }
  const maxRow = await env.DB.prepare("SELECT COALESCE(MAX(sort), 0) + 1 AS nextSort FROM system_task")
    .first<{ nextSort: number }>().catch(() => null);
  await env.DB.prepare(
    "INSERT INTO system_task (name, type, event, time, desc, enable, system, sort) VALUES (?, 'method', ?, ?, ?, ?, 1, ?)"
  ).bind(name, event, time, desc, enable, maxRow?.nextSort ?? 0).run().catch(() => {});
}

async function removeSystemTask(env: Env, event: string): Promise<void> {
  await env.DB.prepare("DELETE FROM system_task WHERE event = ?").bind(event).run().catch(() => {});
}

/**
 * 备份计划任务同步 (001 adminBackup::taskInit):
 * - backupConfig.enable != 1: 移除 db/file 备份任务
 * - enable == 1: 按 config.time 注册/更新数据库备份任务; content === 'all' 时额外注册文件备份任务
 */
export async function syncBackupTasks(env: Env): Promise<void> {
  let cfg: any = {};
  try {
    cfg = JSON.parse((await getSetting(env.DB, "backupConfig")) || "{}");
  } catch {
    cfg = {};
  }
  const enable = String(cfg?.enable ?? "0") === "1";
  const dbEvent = "admin.backup.autoTask";
  const fileEvent = "admin.backup.fileTask";
  if (!enable) {
    await removeSystemTask(env, dbEvent);
    await removeSystemTask(env, fileEvent);
    return;
  }
  const timeObj = cfg?.time && typeof cfg.time === "object" ? cfg.time : { type: "day", day: "02:00" };
  await ensureSystemTask(env, dbEvent, "数据备份", "数据库备份", JSON.stringify(timeObj));
  if (String(cfg?.content ?? "sql") === "all") {
    await ensureSystemTask(env, fileEvent, "数据备份 (文件)", "文件实体备份", JSON.stringify({ type: "minute", minute: 1 }));
  } else {
    await removeSystemTask(env, fileEvent);
  }
}

/** 系统回收站自动清理任务同步 (001 adminStorage::taskInit) */
export async function syncRecycleTask(env: Env): Promise<void> {
  const event = "admin.storage.systemRecycleClear";
  const open = (await getSetting(env.DB, "systemRecycleOpen")) === "1";
  if (!open) {
    await removeSystemTask(env, event);
    return;
  }
  await ensureSystemTask(env, event, "系统回收站清理", "自动删除超过设置时间的回收站内容,释放存储空间", JSON.stringify({ type: "day", day: "02:00" }));
}
