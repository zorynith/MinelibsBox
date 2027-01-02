/**
 * Admin storage routes (extracted from admin-api.ts).
 */
/**
 * Admin API - 用户管理 (admin/group, admin/member, admin/role, admin/job, admin/auth)
 * Mirrors 001 adminGroup/adminMember/adminRole/adminJob/adminAuth controllers.
 */
import { Hono } from "hono";
import { authRequired, hashPassword, isAdmin } from "../lib/auth";
import { getUserByUsername, getUserOption, userSearch, setSetting, getSetting, addAuditLog, getPluginMeta, setPluginStatus, setPluginConfig, getIoSourceList, getIoSourceById, parseSettingValue, normalizeSettingValue } from "../lib/db";
import { parseKodPassword } from "../lib/mcrypt";
import { t } from "../lib/i18n";
import { userDefaultInit } from "../lib/user-init";
import { deleteDirectory, purgeTempFiles, scanBucketUsed } from "../lib/r2";
import { BACKUP_TABLES, runDbBackup, runFileBackup, restoreFileBackup, runSystemRecycleClear, syncBackupTasks, syncRecycleTask } from "../lib/backup";
import { ioClientFromConfig } from "../lib/io";
import { loadPluginPackage, loadPluginLang, buildPluginAppList, defaultPluginConfig, resolvePluginPackage, normalizePluginConfig, resolveLngRaw } from "../lib/plugins";
import { detectLang, loadLangPack } from "../lib/i18n-lang";
import { getStaticHost } from "../lib/user-system";
import { getTimezone, isValidTimezone, DEFAULT_TIMEZONE } from "../lib/timezone";
import { passwordError } from "../lib/user-check";
import { srvGetData, srvStateData } from "./admin-server-api";
import { allParams } from "../lib/http";
import { ok, fail } from "../lib/admin-http";
import { isoToUnix } from "../lib/time";
import { adminLogApi } from "./admin-log-api";
import { adminJobApi } from "./admin-job-api";
import { adminNoticeApi } from "./admin-notice-api";
import {
  userGroupFilter,
  filterGroupList,
  filterUserList,
  filterConfig,
  userGroupAdmin,
  userGroupAt,
  userGroupRootShow,
  allowChangeUserRole,
  groupParents,
} from "../lib/user-group-filter";
import { shareTargetRecent, buildGroupItems, groupListByID, OBJ_DRIVERS, NET_DRIVERS, ioGroupType, isTrue, storageUseCache, r2TotalUsed, maskSecret, storageProgressKey, readStorageProgress, writeStorageProgress, parseGroupInfo, userGroupSet, memberListByGroup, buildMemberItem, roleFields, countWhere, analysisFileType, ANALYSIS_TYPE_TITLES, bucketStatsCache, BUCKET_STATS_TTL_MS, scanBucketStats, groupSizeCache, scanGroupSizes, scanUserFileTypes, pluginNeedConfig } from "../lib/admin-core";
import type { Vars } from "../lib/admin-core";

const adminStorageApi = new Hono<{ Bindings: Env; Variables: Vars }>();
adminStorageApi.use("*", authRequired);

adminStorageApi.all("/storage/systemRecycleClear", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const removed = await runSystemRecycleClear(c.env);
  return c.json(ok("explorer.success", { removed }));
});

adminStorageApi.all("/backup/config", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const q = await allParams(c);
  if (q.data !== undefined && q.data !== null && q.data !== "") {
    await setSetting(c.env.DB, "backupConfig", String(q.data));
    // 001 adminBackup::taskInit: 备份配置变更后同步计划任务 (db/file 备份任务)
    await syncBackupTasks(c.env);
    return c.json(ok("explorer.success"));
  }
  // 001 config() 每次也会执行 taskInit, 这里自愈式同步一次
  await syncBackupTasks(c.env);
  const raw = await getSetting(c.env.DB, "backupConfig");
  try { return c.json(ok(raw ? JSON.parse(raw) : { enable: "0" })); } catch { return c.json(ok({ enable: "0" })); }
});

adminStorageApi.all("/backup/start", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const q = await allParams(c);
  const type = q.type || "db";
  if (type === "file") {
    // 001 adminBackup::start(type=file): 文件实体备份 (R2 快照)
    const r = await runFileBackup(c.env);
    return c.json(ok("explorer.success", { id: r.id, copied: r.copied, size: r.totalSize }));
  }
  const r = await runDbBackup(c.env);
  return c.json(ok("explorer.success", { id: r.id }));
});

adminStorageApi.all("/backup/get", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const rows = await c.env.DB.prepare("SELECT * FROM backup ORDER BY id DESC").all<any>().catch(() => ({ results: [] }));
  return c.json(ok(rows.results || []));
});

adminStorageApi.all("/backup/remove", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const q = await allParams(c);
  const id = parseInt(q.id, 10) || 0;
  const row: any = await c.env.DB.prepare("SELECT * FROM backup WHERE id = ?").bind(id).first().catch(() => null);
  if (row) await c.env.FILES.delete(`.backup/${row.name}.json`).catch(() => {});
  await c.env.DB.prepare("DELETE FROM backup WHERE id = ?").bind(id).run();
  return c.json(ok("explorer.success"));
});

adminStorageApi.all("/backup/restore", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const q = await allParams(c);
  const id = parseInt(q.id, 10) || 0;
  const row: any = await c.env.DB.prepare("SELECT * FROM backup WHERE id = ?").bind(id).first().catch(() => null);
  if (!row) return c.json(fail("explorer.dataNotFull"));
  if (String(row.type) === "file") {
    // 文件实体备份恢复: .backup/<name>/... 复制回原 key
    const r = await restoreFileBackup(c.env, row.name);
    return c.json(ok("explorer.success", { restored: r.restored }));
  }
  const obj = await c.env.FILES.get(`.backup/${row.name}.json`).catch(() => null);
  if (!obj) return c.json(fail("备份文件不存在"));
  let dump: Record<string, any[]>;
  try { dump = JSON.parse(await obj.text()); } catch { return c.json(fail("备份文件损坏")); }
  for (const [table, rows] of Object.entries(dump)) {
    if (!BACKUP_TABLES.includes(table) || !Array.isArray(rows) || rows.length === 0) continue;
    await c.env.DB.prepare(`DELETE FROM ${table}`).run().catch(() => {});
    for (const r of rows) {
      const keys = Object.keys(r);
      const cols = keys.map((k) => `"${k}"`).join(", ");
      const placeholders = keys.map(() => "?").join(", ");
      await c.env.DB.prepare(`INSERT INTO ${table} (${cols}) VALUES (${placeholders})`).bind(...keys.map((k) => r[k])).run().catch(() => {});
    }
  }
  return c.json(ok("explorer.success"));
});

adminStorageApi.all("/backup/kill", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const q = await allParams(c);
  const id = parseInt(q.id, 10) || 0;
  const row = await c.env.DB.prepare("SELECT * FROM backup WHERE id = ?").bind(id).first().catch(() => null);
  if (!row) return c.json(fail("explorer.error"));
  return c.json(ok("explorer.success"));
});

adminStorageApi.all("/storage/get", async (c) => {
  const q = await allParams(c);
  const usage = String(q.usage ?? "") === "1";
  const list = await getIoSourceList(c.env.DB);
  const out: Record<string, unknown>[] = [];
  for (const item of list) {
    let sizeUse = 0, fileNum = 0;
    const isDefault = parseInt(String(item.is_default ?? "0"), 10) === 1;
    const isSystem = parseInt(String(item.system ?? "0"), 10) === 1;
    if (isDefault || isSystem) {
      // R2 本地存储: 全 bucket 扫描统计 (排除隐藏/临时对象)
      const used = await r2TotalUsed(c.env.FILES);
      sizeUse = used.size;
      fileNum = used.fileNum;
    } else if (String(item.driver || "").toLowerCase() !== "minio") {
      // S3 外链存储: 通过 S3 list-all 统计 (带缓存)
      const cacheKey = `storage:${item.id}`;
      const hit = storageUseCache.get(cacheKey);
      if (hit && Date.now() - hit.ts < 60_000) {
        sizeUse = hit.size;
        fileNum = hit.fileNum;
      } else {
        let config: Record<string, unknown> = {};
        try { config = JSON.parse(String(item.config || "{}")); } catch { config = {}; }
        const basePath = String((config as any).basePath || "").replace(/^\/+|\/+$/g, "");
        try {
          const io = ioClientFromConfig(String(item.driver || ""), config);
          if (!io) throw new Error("incomplete io config");
          const all = await io.listAll(basePath ? basePath + "/" : "");
          for (const o of all) { sizeUse += o.size; fileNum++; }
          storageUseCache.set(cacheKey, { size: sizeUse, fileNum, ts: Date.now() });
        } catch { /* 外部存储不可达时按 0 */ }
      }
    }
    out.push({
      id: item.id,
      name: item.name,
      driver: item.driver,
      // 001 原版 GB 语义: DB 以 GB 数值存储, 前端 userSpaceHtml/sizeDisplay 按 ×1024³ 还原字节显示
      sizeMax: parseFloat(String(item.size_max ?? "0")),
      sizeUse,
      fileNum,
      fileUse: usage,
      default: parseInt(String(item.is_default ?? "0"), 10),
      system: parseInt(String(item.system ?? "0"), 10),
      status: parseInt(String(item.status ?? "1"), 10),
      groupType: ioGroupType(String(item.driver || "")),
    });
  }
  return c.json(ok(out));
});

adminStorageApi.all("/storage/getConfig", async (c) => {
  const q = await allParams(c);
  const id = parseInt(String(q.id || "0"), 10);
  const item = await getIoSourceById(c.env.DB, id);
  if (!item) return c.json(fail("explorer.error"));
  let config: Record<string, any> = {};
  try { config = JSON.parse(String(item.config || "{}")); } catch { /* ignore */ }
  return c.json(ok(maskSecret(config)));
});

adminStorageApi.all("/storage/add", async (c) => {
  const q = await allParams(c);
  const name = String(q.name || "").trim();
  const driver = String(q.driver || "").trim();
  if (!name || !driver) return c.json(fail("explorer.error"));
  const sizeMax = parseFloat(String(q.sizeMax || "0")) || 0;
  let config: Record<string, any> = {};
  try { config = JSON.parse(String(q.config || "{}")); } catch { /* ignore */ }
  const now = Math.floor(Date.now() / 1000);
  const res = await c.env.DB.prepare(
    `INSERT INTO io_source (name, driver, size_max, is_default, system, config, status, add_time, edit_time)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`
  ).bind(name, driver, sizeMax, isTrue(q.default), isTrue(q.system), JSON.stringify(config), now, now).run();
  return c.json(ok("explorer.success", res.meta.last_row_id ?? null));
});

adminStorageApi.all("/storage/edit", async (c) => {
  const q = await allParams(c);
  const id = parseInt(String(q.id || "0"), 10);
  if (!id) return c.json(fail("explorer.error"));
  const item = await getIoSourceById(c.env.DB, id);
  if (!item) return c.json(fail("explorer.error"));

  const fields: string[] = [];
  const values: unknown[] = [];
  if (q.name !== undefined) { fields.push("name = ?"); values.push(String(q.name)); }
  if (q.driver !== undefined) { fields.push("driver = ?"); values.push(String(q.driver)); }
  if (q.sizeMax !== undefined) {
    // 001 原版 GB 语义: 直接以 GB 数值存储
    fields.push("size_max = ?");
    values.push(parseFloat(String(q.sizeMax)) || 0);
  }
  if (q.default !== undefined) { fields.push("is_default = ?"); values.push(isTrue(q.default)); }
  if (q.config !== undefined) {
    let config: Record<string, any> = {};
    try { config = JSON.parse(String(q.config)); } catch { /* ignore */ }
    // secret 打码值不覆盖原配置
    for (const key of ["secret", "userpass", "password"]) {
      if (typeof config[key] === "string" && config[key].length > 0 && config[key].split("").every((ch) => ch === "*")) {
        delete config[key];
      }
    }
    let oldConfig: Record<string, any> = {};
    try { oldConfig = JSON.parse(String(item.config || "{}")); } catch { /* ignore */ }
    fields.push("config = ?");
    values.push(JSON.stringify({ ...oldConfig, ...config }));
  }
  if (fields.length > 0) {
    fields.push("edit_time = ?");
    values.push(Math.floor(Date.now() / 1000));
    values.push(id);
    await c.env.DB.prepare(`UPDATE io_source SET ${fields.join(", ")} WHERE id = ?`).bind(...values).run();
  }
  storageUseCache.clear();
  return c.json(ok("explorer.success"));
});

adminStorageApi.all("/storage/remove", async (c) => {
  const q = await allParams(c);
  const id = parseInt(String(q.id || "0"), 10);
  const action = String(q.action || "remove") === "move" ? "move" : "remove";
  if (!id) return c.json(fail("explorer.error"));

  // 1) 迁移进度查询 (迁移完成后存储记录已删除, 进度仍需可查, 置于记录检查之前)
  if (q.progress !== undefined && q.progress !== "") {
    const p = await readStorageProgress(c, id);
    if (!p) return c.json({ code: true, data: null });
    if (p.status === "done") return c.json({ code: true, data: p, info: "1" });
    if (p.status === "error") return c.json({ code: true, data: { ...p }, info: "1" });
    return c.json({ code: true, data: p, info: "0" });
  }

  const item = await getIoSourceById(c.env.DB, id);
  if (!item) return c.json(fail("explorer.error"));
  if (parseInt(String(item.system ?? "0"), 10) === 1 || parseInt(String(item.is_default ?? "0"), 10) === 1) {
    return c.json(fail("系统默认存储不可删除"));
  }

  // 2) 外部存储文件统计 (系统存储走 R2 无外部对象)
  let cfg: Record<string, any> = {};
  try { cfg = JSON.parse(String(item.config || "{}")); } catch { cfg = {}; }
  const client = ioClientFromConfig(String(item.driver || ""), cfg);
  const base = String(cfg.basePath || "").replace(/^\/+|\/+$/g, "");
  const prefix = base ? base + "/" : "";
  const doneFlag = String(q.done ?? "") === "1";

  let files: { key: string; size: number }[] = [];
  let sizeTotal = 0;
  let listFailed = false;
  if (client) {
    try {
      files = await client.listAll(prefix);
      sizeTotal = files.reduce((acc, f) => acc + (Number(f.size) || 0), 0);
    } catch {
      listFailed = true;
    }
  }

  // 无法连接: move 直接失败; remove 需前端确认后强制删除
  if (!client || listFailed) {
    if (action === "move") return c.json(fail("admin.storage.moveErr"));
    if (!doneFlag) return c.json({ code: false, data: t("admin.storage.ifRmErrNow"), info: 100110 });
    await c.env.DB.prepare("DELETE FROM io_source WHERE id = ?").bind(id).run();
    return c.json(ok("explorer.success"));
  }

  // 无文件: 直接删除存储记录
  if (files.length === 0) {
    await c.env.DB.prepare("DELETE FROM io_source WHERE id = ?").bind(id).run();
    return c.json(ok("explorer.success"));
  }

  // 3) action=remove: 有文件需确认 (100110), done=1 后删除外部对象与记录
  if (action === "remove") {
    if (!doneFlag) {
      const msg = t("admin.storage.ifDelWithFile").replace("[1]", String(files.length));
      return c.json({ code: false, data: msg, info: 100110 });
    }
    try { await client.deleteDir(prefix); } catch { /* 个别删除失败忽略 */ }
    await c.env.DB.prepare("DELETE FROM io_source WHERE id = ?").bind(id).run();
    return c.json(ok("explorer.success"));
  }

  // 4) action=move: 迁移到默认存储 (R2 bucket FILES), 同 key 落盘, 成功后删除源对象与记录
  const prog: Record<string, any> = {
    status: "running", total: files.length, done: 0,
    sizeTotal, sizeFinished: 0, currentFileName: "", taskPercent: 0,
  };
  await writeStorageProgress(c, id, prog);
  let errCnt = 0;
  for (const f of files) {
    prog.currentFileName = f.key;
    try {
      const g = await client.get(f.key);
      const buf = await new Response(g.body).arrayBuffer();
      await c.env.FILES.put(f.key, buf, { httpMetadata: { contentType: g.contentType || undefined } });
      await client.delete(f.key).catch(() => {});
      prog.done = Number(prog.done) + 1;
      prog.sizeFinished = Number(prog.sizeFinished) + (Number(f.size) || buf.byteLength);
    } catch {
      errCnt++;
    }
    prog.taskPercent = files.length ? Math.round((Number(prog.done) / files.length) * 100) : 100;
    await writeStorageProgress(c, id, prog);
  }
  if (errCnt > 0) {
    prog.status = "error";
    prog.error = String(t("admin.storage.errMoveCnt")).replace("%s", String(errCnt)) + "; " + String(t("admin.storage.tryOrRmNow"));
    await writeStorageProgress(c, id, prog);
    return c.json({ code: false, data: prog.error, info: 100111 });
  }
  prog.status = "done";
  prog.taskPercent = 100;
  await writeStorageProgress(c, id, prog);
  await c.env.DB.prepare("DELETE FROM io_source WHERE id = ?").bind(id).run();
  return c.json(ok("explorer.success"));
});

export { adminStorageApi };
