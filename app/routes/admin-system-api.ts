/**
 * Admin system routes (extracted from admin-api.ts).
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

const adminSystemApi = new Hono<{ Bindings: Env; Variables: Vars }>();
adminSystemApi.use("*", authRequired);

adminSystemApi.all("/analysis/record", async (c) => {
  const user = c.get("currentUser");
  if (!isAdmin(user)) return c.json(fail("explorer.noPermissionAction"));
  const q = await allParams(c);
  const type = String(q.type || "regist");
  if (!["regist", "store"].includes(type)) return c.json(fail("explorer.error"));
  await setSetting(c.env.DB, `analysis_record_${type}`, String(Math.floor(Date.now() / 1000)));
  return c.json(ok("explorer.success"));
});

adminSystemApi.all("/analysis/option", async (c) => {
  const q = await allParams(c);
  const type = q.type || "user";
  const DB = c.env.DB;

  if (type === "user") {
    const total = await countWhere(DB, "users", "");
    const active = await countWhere(DB, "users", "WHERE status = 1");
    const disable = await countWhere(DB, "users", "WHERE status = 0");
    const login = await countWhere(DB, "users", "WHERE last_login > 0");
    return c.json(ok({ total, active, disable, login, online: 0 }));
  }

  if (type === "file") {
    const stats = await scanBucketStats(c.env.FILES);
    return c.json(ok({
      sizeTotal: stats.totalSize,
      sizeActual: stats.totalSize,
      sizeSave: 0,
      cntTotal: stats.totalCnt,
      sizeToday: stats.todaySize,
    }));
  }

  if (type === "access") {
    const rows = await DB.prepare(
      "SELECT action, COUNT(*) AS c FROM audit_logs WHERE action IN ('upload','delete','fileSave','editorSave','download') GROUP BY action"
    ).all();
    const cnt: Record<string, number> = { upload: 0, down: 0, remove: 0, edit: 0 };
    for (const r of rows.results as any[]) {
      if (r.action === "upload") cnt.upload = r.c;
      else if (r.action === "delete") cnt.remove = r.c;
      else if (r.action === "download") cnt.down = r.c;
      else if (r.action === "fileSave" || r.action === "editorSave") cnt.edit += r.c;
    }
    const totalRow = await DB.prepare("SELECT COUNT(*) AS c FROM audit_logs").first<{ c: number }>();
    const userRow = await DB.prepare("SELECT COUNT(DISTINCT user_id) AS c FROM audit_logs WHERE user_id IS NOT NULL").first<{ c: number }>();
    return c.json(ok({ ...cnt, total: totalRow?.c ?? 0, user: userRow?.c ?? 0 }));
  }

  if (type === "server") {
    const stats = await scanBucketStats(c.env.FILES);
    return c.json(ok({
      diskSizeUse: stats.totalSize,
      diskSizeMax: 0,
      systemSizeUse: 0,
      systemSizeMax: 0,
      phpBit: 64,
      php: "PHP/8.2",
      cache: "Redis",
      score: 100,
      web: "Nginx/1.24",
      db: "MySQL/8.0",
      serverName: "localhost",
    }));
  }

  return c.json(ok(null));
});

adminSystemApi.all("/analysis/chart", async (c) => {
  const q = await allParams(c);

  if (q.userID || q.groupID) {
    let prefix: string | undefined;
    if (q.userID) {
      const user = await c.env.DB.prepare("SELECT username FROM users WHERE id = ?").bind(parseInt(q.userID, 10)).first<{ username: string }>();
      if (user) prefix = `${user.username}/`;
      else return c.json(ok({ fileTypeAll: { size: 0, count: 0 }, others: { title: "其他", size: 0 } }));
    } else {
      prefix = `__group__/${parseInt(q.groupID, 10)}/`;
    }
    const byType = await scanUserFileTypes(c.env.FILES, prefix);
    let totalSize = 0;
    const data: Record<string, any> = {};
    for (const t of ["image", "doc", "music", "movie", "zip", "others"]) {
      const v = byType[t] || { size: 0, cnt: 0 };
      totalSize += v.size;
      data[t] = { title: ANALYSIS_TYPE_TITLES[t], size: v.size };
    }
    return c.json(ok({ fileTypeAll: { size: totalSize, count: 0 }, ...data }));
  }

  const stats = await scanBucketStats(c.env.FILES);
  const sizeGroup = stats.perUser["__group__"]?.size || 0;
  const sizeUser = stats.totalSize - sizeGroup;
  return c.json(ok({ sizeUser, sizeGroup, sizeTotal: stats.totalSize }));
});

adminSystemApi.all("/analysis/trend", async (c) => {
  const q = await allParams(c);
  const type = q.type || "user";
  const days = q.time === "day" ? 1 : q.time === "month" ? 30 : q.time === "year" ? 365 : 7;
  const since = new Date(Date.now() - days * 86400 * 1000);

  if (type === "store") {
    const stats = await scanBucketStats(c.env.FILES);
    const today = new Date().toISOString().slice(0, 10);
    const daysList: any[] = [];
    for (let i = days - 1; i >= 0; i--) {
      const dt = new Date(Date.now() - i * 86400 * 1000);
      daysList.push({ date: dt.toISOString().slice(0, 10), size: 0, title: "空间占用" });
    }
    daysList[daysList.length - 1].size = stats.totalSize;
    return c.json(ok(daysList));
  }

  // 用户趋势: 注册(created_at) + 登录(last_login)
  const regRows = await c.env.DB.prepare(
    "SELECT substr(created_at, 1, 10) AS d, COUNT(*) AS c FROM users WHERE created_at >= ? GROUP BY d"
  ).bind(since.toISOString()).all();
  const loginRows = await c.env.DB.prepare(
    "SELECT datetime(last_login, 'unixepoch') AS d, COUNT(*) AS c FROM users WHERE last_login > ? GROUP BY d"
  ).bind(Math.floor(since.getTime() / 1000)).all();
  const regMap: Record<string, number> = {};
  const loginMap: Record<string, number> = {};
  for (const r of regRows.results as any[]) regMap[r.d] = r.c;
  for (const r of loginRows.results as any[]) loginMap[(r.d || "").slice(0, 10)] = r.c;

  const out: any[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const key = new Date(Date.now() - i * 86400 * 1000).toISOString().slice(0, 10);
    out.push({ date: key, cnt: regMap[key] || 0, title: "用户注册" });
  }
  for (let i = days - 1; i >= 0; i--) {
    const key = new Date(Date.now() - i * 86400 * 1000).toISOString().slice(0, 10);
    out.push({ date: key, cnt: loginMap[key] || 0, title: "用户登录" });
  }
  return c.json(ok(out));
});

adminSystemApi.all("/analysis/table", async (c) => {
  const q = await allParams(c);
  const type = q.type || "user";

  if (type === "group") {
    const result = await c.env.DB.prepare("SELECT * FROM groups ORDER BY sort ASC, id ASC").all();
    // 按 R2 `__group__/{id}/` 前缀聚合各部门空间实际占用
    const groupSizes = await scanGroupSizes(c.env.FILES);
    const list = (result.results as any[]).map((g) => ({
      groupID: g.id,
      name: g.name,
      groupPath: g.parent_level || `,${g.id},`,
      sizeUse: groupSizes[g.id] ?? (g.size_use || 0),
      sizeMax: g.size_max || 0,
      createTime: isoToUnix(g.created_at),
    }));
    return c.json(ok({ list, pageInfo: { page: 1, pageNum: list.length, total: list.length } }));
  }

  const stats = await scanBucketStats(c.env.FILES);
  const result = await c.env.DB.prepare(
    "SELECT id, username, nickname, avatar, last_login, created_at FROM users ORDER BY last_login DESC, id ASC LIMIT 500"
  ).all();
  const list = (result.results as any[]).map((u) => ({
    userID: u.id,
    name: u.username,
    nickName: u.nickname || u.username,
    avatar: u.avatar || "",
    sizeUse: stats.perUser[u.username]?.size || 0,
    lastLogin: u.last_login || 0,
    createTime: isoToUnix(u.created_at),
  }));
  return c.json(ok({ list, pageInfo: { page: 1, pageNum: list.length, total: list.length } }));
});

adminSystemApi.all("/setting/server", async (c) => {
  const query = await allParams(c);
  // 图表 5s 轮询: 只返回 CPU/内存等状态, 不要触发数据库统计
  if (String(query.state || "") === "1") return c.json(ok(await srvStateData(c)));
  // 缓存/数据库配置保存(前端同 URL 提交 action=save), 001 语义见 adminServer::save
  if (String(query.action || "") === "save") {
    const tab = String(query.tab || "");
    if (tab === "db" || query.db_dsn || query.db_type) {
      const dbType = String(query.db_dsn || query.db_type || "sqlite");
      return c.json(dbType === "sqlite" ? fail("admin.setting.dbNeedOthers") : fail("common.env.invalidExt"));
    }
    const checking = query.check === "1" || query.check === "true";
    const type = checking ? String(query.type || "") : String(query.cacheType || "");
    if (type && type !== "file" && type !== "save") {
      return c.json(fail(checking ? "admin.install.cacheError" : "common.env.invalidExt"));
    }
    return c.json(ok("explorer.success"));
  }
  return c.json(ok(await srvGetData(c)));
});

adminSystemApi.all("/setting/get", async (c) => {
  const rows = await c.env.DB.prepare("SELECT key, value FROM settings").all();
  const map: Record<string, any> = {};
  for (const r of rows.results as any[]) {
    // sourceSecretList 等"JSON 字符串"型配置保持字符串 (001 SystemOption 语义)
    map[r.key] = parseSettingValue(r.key, r.value);
  }
  // 时区: 未显式配置时回填生效值, 便于管理端/接口看到当前实际使用的时区
  if (map.timezone === undefined) map.timezone = (await getTimezone(c.env, c.env.DB)) || DEFAULT_TIMEZONE;
  return c.json(ok(map));
});

adminSystemApi.all("/setting/set", async (c) => {
  const query = await allParams(c);
  const raw = query.data || "";
  let obj: Record<string, any>;
  try {
    obj = JSON.parse(raw);
  } catch {
    return c.json(fail("explorer.error"));
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return c.json(fail("explorer.error"));
  }
  // 时区支持 IANA 名(Asia/Shanghai)或 UTC 偏移小时(8 / +8 / -5 / 5.5), 非法值直接拒绝
  if (obj.timezone !== undefined) {
    const tz = String(obj.timezone).trim();
    if (tz && !isValidTimezone(tz)) {
      return c.json(
        fail("时区格式不正确: 请填写 IANA 时区名(如 Asia/Shanghai) 或 UTC 偏移小时(如 8、+8、-5)")
      );
    }
  }
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    const value = normalizeSettingValue(k, v);
    // 前端 table 组件在密级列表为空时会提交字符串 "null"; 保留旧值, 避免误清空已配置密级
    if (k === "sourceSecretList" && (value === "null" || value === "")) continue;
    await setSetting(c.env.DB, k, value);
  }
  // 设置保存后同步内置计划任务 (001 backup::taskInit / storage::taskInit)
  await syncBackupTasks(c.env).catch(() => {});
  await syncRecycleTask(c.env).catch(() => {});
  return c.json(ok("explorer.success"));
});

adminSystemApi.all("/setting/mailTest", async (c) => {
  return c.json(fail("邮件服务未配置, 暂不支持测试发送"));
});

adminSystemApi.all("/setting/addMenu", async (c) => {
  return c.json(ok("explorer.success"));
});

adminSystemApi.all("/setting/clearCache", async (c) => {
  const q = await allParams(c);
  const type = String(q.type || "");
  const now = Math.floor(Date.now() / 1000);
  if (!type || type === "plugin") {
    await c.env.DB.prepare("DELETE FROM plugin_cache WHERE expire_at > 0 AND expire_at < ?").bind(now).run();
  }
  if (!type || type === "verifyCode") {
    await c.env.DB.prepare("DELETE FROM verify_code WHERE time > 0 AND time < ?").bind(now).run();
  }
  if (!type || type === "taskResult") {
    await c.env.DB.prepare("DELETE FROM task_result WHERE expire_at > 0 AND expire_at < ?").bind(now).run();
  }
  // 临时文件: 打包下载 zip (.temp/archive_*.zip) + 上传分片 (.upload_tmp/)
  if (!type || type === "plugin") {
    await purgeTempFiles(c.env.FILES).catch(() => 0);
  }
  return c.json(ok("explorer.success"));
});

adminSystemApi.all("/setting/updateMysqlCharset", async (c) => {
  return c.json(ok("explorer.success"));
});

adminSystemApi.all("/plugin/appUpdate", async (c) => {
  return c.json(fail("当前部署环境不支持在线升级主程序"));
});

adminSystemApi.all("/plugin/appList", async (c) => {
  const lang = detectLang(c);
  const data = await buildPluginAppList(c.env.ASSETS, c.env.DB, lang, getStaticHost(c));
  return c.json({ code: true, data });
});

adminSystemApi.all("/plugin/changeStatus", async (c) => {
  const body = await allParams(c);
  const app = body.app;
  const status = Number(body.status) ? 1 : 0;
  if (!app) return c.json(fail("explorer.dataNotFull"));
  const pkg = await resolvePluginPackage(c.env.ASSETS, app, detectLang(c));
  if (!pkg) return c.json(fail("admin.plugin.disabled"));
  if (status === 1) {
    const meta = await getPluginMeta(c.env.DB, app);
    if (pluginNeedConfig(pkg, meta.config)) {
      return c.json({ code: false, data: "needConfig" });
    }
  }
  await setPluginStatus(c.env.DB, app, status);
  const data = await buildPluginAppList(c.env.ASSETS, c.env.DB, detectLang(c), getStaticHost(c));
  return c.json({ code: true, data });
});

adminSystemApi.all("/plugin/getConfig", async (c) => {
  const body = await allParams(c);
  const app = body.app;
  if (!app) return c.json(fail("explorer.dataNotFull"));
  const pkg = await resolvePluginPackage(c.env.ASSETS, app, detectLang(c));
  if (!pkg) return c.json(fail("admin.plugin.disabled"));
  const meta = await getPluginMeta(c.env.DB, app);
  const formData: Record<string, any> = {};
  const userSelectInfo = { type: "mutil", user: "mutil", group: "mutil", role: "mutil" };
  // 配置项 display/desc 等文案多为系统 admin 语言 key(如 admin.plugin.auth),
  // 插件语言包不含这些, 需用系统语言包补充解析残留的 {{LNG['...']}} 占位符
  const sysLang = (await loadLangPack(c.env.ASSETS, detectLang(c))) || {};
  // 通用配置项默认文案(001 生态插件系统内置, 不随插件 package.json 分发):
  // 插件复刻时缺省 display/desc/info 会导致配置页出现"无标题选项", 按 key 补齐
  const commonConfigDefault: Record<string, { display?: string; desc?: string; info?: Record<string, string> }> = {
    pluginAuth: { display: "{{LNG['admin.plugin.auth']}}", desc: "{{LNG['admin.plugin.authDesc']}}" },
    openWith: {
      display: "{{LNG['admin.plugin.openWith']}}",
      info: { dialog: "{{LNG['admin.plugin.openWithDilog']}}", window: "{{LNG['admin.plugin.openWithWindow']}}" },
    },
    fileExt: { display: "{{LNG['admin.plugin.fileExt']}}", desc: "{{LNG['admin.plugin.fileExtDesc']}}" },
    fileSort: { display: "{{LNG['admin.plugin.fileSort']}}", desc: "{{LNG['admin.plugin.fileSortDesc']}}" },
  };
  for (const [key, item] of Object.entries<any>(pkg.configItem || {})) {
    // 字符串项(如 client 插件的 sep001 说明)原样保留, 仅解析 {{LNG['...']}} 占位符
    if (typeof item === "string") {
      formData[key] = resolveLngRaw(item, sysLang);
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const def = commonConfigDefault[key];
    const merged: any = { ...item };
    if (def) {
      if (!merged.display && def.display) merged.display = def.display;
      if (!merged.desc && def.desc) merged.desc = def.desc;
      if (def.info) merged.info = { ...def.info, ...(merged.info || {}) };
    }
    const copy = resolveLngRaw(merged, sysLang);
    if (!["html", "button"].includes(copy.type) && meta.config[key] !== undefined) {
      // 规范化文件扩展名值(去点/小写/去重), 避免 tags 控件回写 ".pdf,.PDF" 脏值
      copy.value = normalizePluginConfig({ [key]: meta.config[key] })[key];
    }
    if (copy.type === "userSelect" && !copy.info) {
      copy.info = userSelectInfo;
    }
    formData[key] = copy;
  }
  // configItem 里可能带 {{pluginHost}} / {{staticPath}} 占位符 (如 formStyle.loadFile 指向
  // 插件自带的配置页脚本 config.js / check.js)。001 在 echoFile 阶段替换, 这里等价处理,
  // 否则前端会拿到字面占位符去加载脚本而 404。
  const staticPath = getStaticHost(c);
  const pluginHost = `${staticPath}plugins/${app}/`;
  const replacePathVars = (v: any): any => {
    if (typeof v === "string") {
      return v
        .split("{{pluginHost}}").join(pluginHost)
        .split("{{pluginPath}}").join(`plugins/${app}/`)
        .split("{{staticPath}}").join(staticPath);
    }
    if (Array.isArray(v)) return v.map(replacePathVars);
    if (v && typeof v === "object") {
      const o: Record<string, any> = {};
      for (const [k, val] of Object.entries(v)) o[k] = replacePathVars(val);
      return o;
    }
    return v;
  };
  const data = replacePathVars(formData);
  // 配置页 loadFile 指向的插件脚本(config.js / check.js)同样受 /static/* 的 immutable
  // 长缓存影响, 追加插件版本号, 否则插件升级后前端仍执行旧脚本。
  const loadFile = (data as any)?.formStyle?.loadFile;
  if (typeof loadFile === "string" && loadFile && !loadFile.includes("?")) {
    (data as any).formStyle.loadFile = `${loadFile}?v=${encodeURIComponent(String(pkg.version || "0"))}`;
  }
  return c.json({ code: true, data });
});

adminSystemApi.all("/plugin/setConfig", async (c) => {
  const body = await allParams(c);
  const app = body.app;
  const raw = body.value;
  if (!app || !raw) return c.json(fail("explorer.dataNotFull"));
  const pkg = await resolvePluginPackage(c.env.ASSETS, app, detectLang(c));
  if (!pkg) return c.json(fail("admin.plugin.disabled"));
  let config: Record<string, any>;
  if (raw === "reset") {
    config = defaultPluginConfig(pkg);
  } else {
    try {
      config = JSON.parse(raw);
    } catch {
      return c.json({ code: false, data: raw });
    }
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      return c.json({ code: false, data: raw });
    }
    config = normalizePluginConfig(config);
  }
  await setPluginConfig(c.env.DB, app, config);
  return c.json({ code: true, data: t("explorer.success") });
});

adminSystemApi.all("/plugin/install", async (c) => {
  const body = await allParams(c);
  const app = body.app;
  const step = body.step || "";
  if (!app || !step) return c.json(fail("explorer.dataNotFull"));
  return c.json({ code: false, data: "内置插件已安装, 在线安装/更新商店功能暂不支持" });
});

adminSystemApi.all("/plugin/unInstall", async (c) => {
  return c.json(fail("内置插件随程序分发, 不支持卸载; 如需停用请使用「禁用」"));
});

export { adminSystemApi };
