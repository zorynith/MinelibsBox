/**
 * Plugin infrastructure - mirrors 001 PluginBase echoFile template replacement.
 *
 * 001 flow (user.view.class.php plugins()):
 *   echo 'var kodReady=[];' -> Hook::trigger('user.commonJs.insert')
 *   -> each plugin app.php registers 'user.commonJs.insert' => 'xxxPlugin.echoJs'
 *   -> PluginBase::echoJs() renders static/main.js through echoFile():
 *      parseFile -> parseLang -> parseConfig -> parsePackage
 */
import { parseLooseJson } from "./loose-json";
import { getPluginMetaAll } from "./db";

export interface PluginPackage {
  id: string;
  name: string;
  title: string;
  version: string;
  description?: string;
  source?: Record<string, any>;
  configItem?: Record<string, any>;
  [key: string]: any;
}

export interface PluginContext {
  appHost: string; // trailing slash, e.g. "https://mbos.minelibs.eu.org/"
  staticPath: string; // e.g. "https://mbos.minelibs.eu.org/static/"
  lang: string; // detected lang, e.g. "zh-CN"
}

/** All plugins shipped with the worker (served from ASSETS static/plugins). */
export const ALL_PLUGINS = ["DPlayer", "jPlayer", "photoSwipe", "picasa", "htmlEditor", "officeViewer", "pdfjs", "simpleClock", "toolsCommon", "webodf", "OnlyOffice", "drawio", "Photopea", "bisheng", "excalidraw", "minder", "svgEditor", "tuiImage", "officeLive", "yzOffice", "adminer", "fileThumb", "msgWarning", "oauth", "storeImport", "webdav", "autoViewer", "flashPlayer", "waterMark", "epubReader", "emlViewer", "rawViewer", "dicomViewer"];
// 已移除: "client" (客户端·系统增强) — 扫码登录/TFA/客户端同步等功能依赖 App 与
// 外部短信/邮件 API, 本项目不使用, 故不注册该插件 (服务端 handler 一并删除)。

// {{{ helpers mirroring 001 array_get_value/_get }}}
function arrayGet(obj: any, key: string): any {
  if (!key) return undefined;
  const segs = key.split(".");
  let cur = obj;
  for (const s of segs) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = cur[s];
  }
  return cur;
}

function isPlainObj(v: any): boolean {
  return v != null && typeof v === "object" && !Array.isArray(v);
}

/** Encode for JS context (mirrors 001 parseLang str_replace escaping). */
export function jsEscape(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\n/g, "\\n").replace(/\r/g, "");
}

/**
 * Mirrors 001 PluginBase::parseLang: replaces {{LNG['key']}} with LNG(key) value.
 * Note: {{LNG}} (whole pack) is handled in parseFile, NOT here.
 */
function parseLang(tpl: string, langArr: Record<string, string>): string {
  const re = /\{\{LNG\['([^']+)'\]\}\}/g;
  return tpl.replace(re, (m, key: string) => {
    const v = langArr[key] ?? m;
    return jsEscape(v);
  });
}

/** Mirrors 001 PluginBase::parseConfig: {{config.xxx}} -> _get(config, 'xxx'). */
function parseConfig(tpl: string, config: Record<string, any>): string {
  const re = /\{\{config\.([^}]+)\}\}/g;
  return tpl.replace(re, (m, key: string) => {
    const v = arrayGet(config, key);
    if (v == null) return m;
    if (isPlainObj(v) || Array.isArray(v)) return JSON.stringify(v);
    return String(v);
  });
}

/** Mirrors 001 PluginBase::parsePackage: {{package.xxx}} -> _get(appPackage, 'xxx'). */
function parsePackage(tpl: string, pkg: PluginPackage): string {
  const re = /\{\{package\.([^}]+)\}\}/g;
  return tpl.replace(re, (m, key: string) => {
    const v = arrayGet(pkg, key);
    if (v == null) return m;
    if (isPlainObj(v) || Array.isArray(v)) return JSON.stringify(v);
    return String(v);
  });
}

/**
 * Resolve plugin config defaults from package.json configItem.
 * 001 stores per-plugin config in DB (System.pluginList optionType); here we
 * fall back to configItem default values (no user-customized UI this round).
 */
export function defaultPluginConfig(pkg: PluginPackage): Record<string, any> {
  const config: Record<string, any> = {};
  const items = pkg.configItem || {};
  for (const [k, v] of Object.entries(items)) {
    if (isPlainObj(v) && "value" in (v as any)) {
      config[k] = (v as any).value;
    } else if (isPlainObj(v) || Array.isArray(v)) {
      config[k] = v;
    } else {
      config[k] = v;
    }
  }
  return config;
}

/**
 * 构建期生成的插件资源聚合包(static/plugins/__assets__.json)。
 * 见 scripts/gen-plugin-assets.mjs: Cloudflare Workers 单次调用子请求数量
 * 受限(免费版约 50), 逐插件 3 次 ASSETS fetch 会超限并静默丢弃末尾插件,
 * 故合并为单文件, 运行时每个 isolate 只取一次。
 */
type PluginBundleEntry = { pkg?: string; main?: string; langs?: Record<string, Record<string, string>> };
type PluginAssetsBundle = { plugins?: Record<string, PluginBundleEntry> };

let pluginBundlePromise: Promise<PluginAssetsBundle> | null = null;

export function loadPluginBundle(assets: Fetcher): Promise<PluginAssetsBundle> {
  if (!pluginBundlePromise) {
    pluginBundlePromise = (async () => {
      try {
        const res = await assets.fetch(new Request("https://assets.local/plugins/__assets__.json"));
        if (!res.ok) {
          pluginBundlePromise = null;
          return {};
        }
        return (await res.json<PluginAssetsBundle>()) || {};
      } catch {
        pluginBundlePromise = null;
        return {};
      }
    })();
  }
  return pluginBundlePromise;
}

/**
 * Load plugin package.json. 优先取聚合包, 缺失时回退到单独 ASSETS fetch
 * (本地未执行构建脚本 / 聚合包缺失时仍可工作)。Returns null on failure.
 */
/**
 * 聚合包内容在 isolate 生命周期内不变(构建期快照), 解析结果可直接缓存,
 * 避免 renderPluginsJs 每次请求对 31 个 package.json 重复 parseLooseJson。
 */
const pkgCache = new Map<string, PluginPackage>();
/** 插件语言包合并结果缓存(key: `${name}:${lang}`), 同聚合包生命周期内有效 */
const langPackCache = new Map<string, Record<string, string>>();

export async function loadPluginPackage(assets: Fetcher, name: string): Promise<PluginPackage | null> {
  const entry = (await loadPluginBundle(assets)).plugins?.[name];
  if (entry && typeof entry.pkg === "string") {
    const cached = pkgCache.get(name);
    if (cached) return cached;
    try {
      const pkg = parseLooseJson(entry.pkg) as PluginPackage;
      pkgCache.set(name, pkg);
      return pkg;
    } catch {
      /* fall through to direct fetch */
    }
  }
  try {
    const res = await assets.fetch(new Request(`https://assets.local/plugins/${name}/package.json`));
    if (!res.ok) return null;
    const raw = await res.text();
    return parseLooseJson(raw) as PluginPackage;
  } catch {
    return null;
  }
}

/**
 * 插件语言包兜底顺序: 目标语言 -> en -> zh-CN。
 * 全局支持 21 种语言(static/config/i18n), 而插件语言包基本只有 zh-CN/en;
 * 缺目标语言时不兜底会让 {{LNG['xxx']}} 原样残留, 后台插件列表与文件打开菜单
 * 直接显示占位符。仅用聚合包(构建期快照)内的语言做合并, 不额外发子请求。
 */
const PLUGIN_LANG_FALLBACK = ["en", "zh-CN"];

async function fetchPluginLangFile(assets: Fetcher, name: string, lang: string): Promise<Record<string, string> | null> {
  try {
    const res = await assets.fetch(new Request(`https://assets.local/plugins/i18n/${name}.${lang}.json`));
    if (!res.ok) return null;
    return (await res.json<Record<string, string>>()) || null;
  } catch {
    return null;
  }
}

/** Load plugin language pack for a given lang (falls back to en / zh-CN). Returns {} on failure. */
export async function loadPluginLang(assets: Fetcher, name: string, lang: string): Promise<Record<string, string>> {
  const entry = (await loadPluginBundle(assets)).plugins?.[name];
  const bundled = entry?.langs || {};
  // 聚合包无该插件(本地未执行构建脚本): 退回旧行为, 只取目标语言, 避免放大多语言子请求
  if (!Object.keys(bundled).length) {
    return (await fetchPluginLangFile(assets, name, lang)) || {};
  }
  // 合并结果只依赖聚合包, 按 插件+语言 缓存, 避免每次请求重复合并
  const cacheKey = `${name}:${lang}`;
  const cached = langPackCache.get(cacheKey);
  if (cached) return cached;
  const out: Record<string, string> = {};
  for (const l of [lang, ...PLUGIN_LANG_FALLBACK.filter((x) => x !== lang)]) {
    const pack = bundled[l];
    if (!pack) continue;
    for (const [k, v] of Object.entries(pack)) {
      if (typeof v === "string" && !(k in out)) out[k] = v;
    }
  }
  langPackCache.set(cacheKey, out);
  return out;
}

/**
 * 001 Model('Plugin')->init(): 把所有插件的 i18n 合并进全局语言包。
 * view/lang 与 view/options?full=1 返回前调用, 使前端 window.LNG 包含插件 key
 * (webdav 等插件的 main.js/user.js 直接运行时访问 LNG['xxx.meta.name'], 不经 {{LNG}} 模板)。
 */
export async function mergePluginLang(assets: Fetcher, list: Record<string, string>, lang: string): Promise<void> {
  const bundle = await loadPluginBundle(assets);
  for (const name of ALL_PLUGINS) {
    const entry = bundle.plugins?.[name];
    let pluginLang = entry?.langs?.[lang];
    if (!pluginLang) {
      // 聚合包缺失该插件语言时回退单独 fetch (本地未 build 场景)
      pluginLang = await loadPluginLang(assets, name, lang);
    }
    if (!pluginLang) continue;
    for (const [k, v] of Object.entries(pluginLang)) {
      list[k] = v;
    }
  }
}

/**
 * Load plugin main.js template. Returns null on failure.
 * 001 个别插件把入口放在 static/app/main.js (如 tuiImage), 这里按顺序回退。
 */
const PLUGIN_MAIN_PATHS = ["static/main.js", "static/app/main.js"];

export async function loadPluginMainJs(assets: Fetcher, name: string): Promise<string | null> {
  const entry = (await loadPluginBundle(assets)).plugins?.[name];
  if (entry && typeof entry.main === "string") return entry.main;
  for (const rel of PLUGIN_MAIN_PATHS) {
    try {
      const res = await assets.fetch(new Request(`https://assets.local/plugins/${name}/${rel}`));
      if (res.ok) return await res.text();
    } catch {
      /* try next */
    }
  }
  return null;
}

/**
 * Render a plugin's echoJs output, mirroring 001 PluginBase::echoJs().
 *
 * Replacement order (001 echoFile):
 *   1. parseFile: {{pluginHost}}/{{pluginHostDefault}}/{{pluginApi}}/{{pluginName}}/
 *      {{pluginPath}}/{{APP_HOST}}/{{staticPath}} + {{LNG}} + {{config}} whole-pack
 *   2. parseLang:  {{LNG['key']}}
 *   3. parseConfig: {{config.key}}
 *   4. parsePackage: {{package.key}}
 */
export function renderPluginJs(
  tpl: string,
  pkg: PluginPackage,
  config: Record<string, any>,
  langArr: Record<string, string>,
  ctx: PluginContext,
  extraVars?: Record<string, string>
): string {
  const name = pkg.id || pkg.name;
  const pluginHost = `${ctx.staticPath}plugins/${name}/`;

  // parseFile base replacements
  let out = tpl;
  const basePairs: Array<[string, string]> = [
    ["{{pluginHost}}", pluginHost],
    ["{{pluginHostDefault}}", pluginHost],
    ["{{pluginApi}}", `${ctx.appHost}index.php?plugin/${name}/`],
    ["{{pluginName}}", name],
    ["{{pluginPath}}", `plugins/${name}/`],
    ["{{APP_HOST}}", ctx.appHost],
    ["{{staticPath}}", ctx.staticPath],
  ];
  for (const [k, v] of basePairs) {
    out = out.split(k).join(v);
  }

  // 插件特有变量 (001 各插件 echoJs 传入 $assign 的额外占位符, 如 webdav 的
  // {{isAllow}}/{{systemAutoMount}}/{{pathAllow}}/{{webdavName}})
  if (extraVars) {
    for (const [k, v] of Object.entries(extraVars)) {
      out = out.split(k).join(v);
    }
  }

  // {{LNG}} whole pack -> urlencoded JSON (photoSwipe LNG.set(jsonDecode(urlDecode(...))))
  if (out.includes("{{LNG}}")) {
    out = out.split("{{LNG}}").join(encodeURIComponent(JSON.stringify(langArr)));
  }

  // {{config}} whole pack -> urlencoded JSON
  if (out.includes("{{config}}")) {
    out = out.split("{{config}}").join(encodeURIComponent(JSON.stringify(config)));
  }

  out = parseLang(out, langArr);
  out = parseConfig(out, config);
  out = parsePackage(out, resolvePkgLng(pkg, langArr));
  return out;
}

/** 001 appPackage() runs parseLang on package.json before decode; mirror here. */
function resolvePkgLng(pkg: PluginPackage, langArr: Record<string, string>): PluginPackage {
  const copy: any = Array.isArray(pkg) ? [] : {};
  for (const [k, v] of Object.entries(pkg)) {
    if (typeof v === "string") {
      copy[k] = parseLang(v, langArr);
    } else if (isPlainObj(v) || Array.isArray(v)) {
      copy[k] = resolvePkgLng(v as any, langArr);
    } else {
      copy[k] = v;
    }
  }
  return copy;
}

/** Same as resolvePkgLng but without JS-string escaping (for JSON payloads). */
function parseLangRaw(tpl: string, langArr: Record<string, string>): string {
  const re = /\{\{LNG\['([^']+)'\]\}\}/g;
  return tpl.replace(re, (m, key: string) => langArr[key] ?? m);
}

/** Deep-resolve {{LNG['key']}} placeholders in any JSON payload (no JS escaping). */
export function resolveLngRaw(obj: any, langArr: Record<string, string>): any {
  if (typeof obj === "string") return parseLangRaw(obj, langArr);
  if (Array.isArray(obj)) return obj.map((x) => resolveLngRaw(x, langArr));
  if (obj && typeof obj === "object") {
    const copy: any = {};
    // 键名同样可能含 {{LNG['...']}} (如 formStyle.tabs 的标签), 需一并解析
    for (const [k, v] of Object.entries(obj)) copy[parseLangRaw(k, langArr)] = resolveLngRaw(v, langArr);
    return copy;
  }
  return obj;
}

function resolvePkgLngRaw(pkg: PluginPackage, langArr: Record<string, string>): PluginPackage {
  const copy: any = Array.isArray(pkg) ? [] : {};
  for (const [k, v] of Object.entries(pkg)) {
    // 对象键同样可能含 {{LNG['key']}} (如 formStyle.tabs 的标签名), 需一并替换
    const key = parseLangRaw(k, langArr);
    if (typeof v === "string") {
      copy[key] = parseLangRaw(v, langArr);
    } else if (isPlainObj(v) || Array.isArray(v)) {
      copy[key] = resolvePkgLngRaw(v as any, langArr);
    } else {
      copy[key] = v;
    }
  }
  return copy;
}

/**
 * Build the admin plugin app list payload: { id: pluginObj }.
 * Mirrors 001 Model('Plugin')->viewList() + admin plugin appList().
 * status: 1 enabled / 0 disabled (persisted in DB, default enabled).
 */
export async function buildPluginAppList(assets: Fetcher, db: D1Database, lang: string, staticPath = "/"): Promise<Record<string, any>> {
  const out: Record<string, any> = {};
  const metas = await getPluginMetaAll(db);
  for (const name of ALL_PLUGINS) {
    const pkg = await loadPluginPackage(assets, name);
    if (!pkg) continue;
    const langArr = await loadPluginLang(assets, name, lang);
    const resolved = resolvePkgLngRaw(pkg, langArr);
    const meta = metas.get(name) ?? { status: 1, config: {} };
    // {{pluginHost}}/{{staticPath}} -> 可访问静态路径 (001 admin appList 返回已替换的 icon/screenshoot 路径, 前端直接作 img src)
    const pluginHost = `${staticPath}plugins/${name}/`;
    const src = resolved.source as Record<string, any>;
    if (src && typeof src === "object") {
      const replacePath = (x: string) =>
        x.split("{{pluginHost}}").join(pluginHost).split("{{staticPath}}").join(staticPath);
      for (const k of Object.keys(src)) {
        const v = src[k];
        if (Array.isArray(v)) {
          src[k] = v.map((x) => (typeof x === "string" ? replacePath(x) : x));
        } else if (typeof v === "string") {
          src[k] = replacePath(v);
        }
      }
    }
    out[name] = { ...resolved, status: meta.status };
  }
  return out;
}

/** Load a single plugin package with {{LNG}} keys resolved for JSON payloads. */
export async function resolvePluginPackage(assets: Fetcher, name: string, lang: string): Promise<PluginPackage | null> {
  const pkg = await loadPluginPackage(assets, name);
  if (!pkg) return null;
  const langArr = await loadPluginLang(assets, name, lang);
  return resolvePkgLngRaw(pkg, langArr);
}

/**
 * 规范化文件扩展名配置值: 去除前导点号/空白, 转小写, 去重。
 * 001 默认 configItem.fileExt 为无点小写(如 "pdf,ai"); 管理端 tags 控件
 * 保存时可能回写 ".pdf,.PDF" 带点格式, 导致前端 kodApp 以 ext 为 key
 * 的 openDefault 匹配不到文件扩展名, 打开方式全部失效。
 */
function normalizeExtStr(s: string): string {
  const parts = s
    .split(/[,\s，;]+/)
    .filter(Boolean)
    .map((x) => x.trim().replace(/^\.+/, "").toLowerCase())
    .filter((x, i, a) => a.indexOf(x) === i);
  return parts.join(",");
}

export function normalizePluginConfig(config: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(config)) {
    if (Array.isArray(v)) {
      out[k] = v.map((x) => (typeof x === "string" && /^\./.test(x.trim()) ? x.trim().replace(/^\.+/, "").toLowerCase() : x));
    } else if (typeof v === "string" && /^\./.test(v.trim())) {
      // 仅对以点开头的字符串做扩展名规范化(文件类型相关字段)
      out[k] = normalizeExtStr(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * 001 webdavPlugin::authCheck: 当前用户是否有权限使用 webdav 插件。
 * 镜像 001 user/authPlugin.checkAuth + checkAuthValue (pluginAuth 配置解析)。
 */
async function webdavAuthCheck(
  db: D1Database | undefined,
  config: Record<string, any>,
  currentUser: { id: number; role: string } | null | undefined,
  isRoot?: boolean
): Promise<boolean> {
  if (config.pluginAuthOpen) return true;
  if (isRoot) return true;
  const auth = config.pluginAuth;
  if (!auth) return false;
  let parsed: Record<string, any> | null = null;
  if (typeof auth === "string") {
    try {
      parsed = JSON.parse(auth);
    } catch {
      parsed = null;
    }
  } else if (auth && typeof auth === "object") {
    parsed = auth as Record<string, any>;
  }
  if (!parsed) return false;
  if (parsed.all === "1" || parsed.all === 1) return true; // 全部(含未登录)
  if (!currentUser) return false;
  if (parsed.user === "all") return true;
  if (parsed.user === "admin" && isRoot) return true;
  if (parsed.role === "1" && isRoot) return true;

  const userList = (parsed.user ? String(parsed.user).split(",") : [])
    .map((x) => parseInt(x, 10)).filter(Number.isInteger);
  const roleList = (parsed.role ? String(parsed.role).split(",") : [])
    .map((x) => parseInt(x, 10)).filter(Number.isInteger);
  const groupList = (parsed.group ? String(parsed.group).split(",") : [])
    .map((x) => parseInt(x, 10)).filter(Number.isInteger);

  if (userList.includes(currentUser.id)) return true;
  const roleId = currentUser.role === "admin" || currentUser.role === "root" ? 1 : 3;
  if (roleList.includes(roleId)) return true;
  if (groupList.length && db) {
    const rows = await db.prepare("SELECT group_id FROM user_groups WHERE user_id = ?")
      .bind(currentUser.id).all().catch(() => ({ results: [] as any[] }));
    const groupIds = (rows.results || []).map((r: any) => r.group_id);
    if (groupList.some((gid) => groupIds.includes(gid))) return true;
  }
  return false;
}

/**
 * 001 webdavPlugin::echoJs 的 $assign: {{isAllow}}/{{systemAutoMount}}/{{pathAllow}}/{{webdavName}}。
 */
async function webdavEchoVars(
  db: D1Database | undefined,
  config: Record<string, any>,
  currentUser: { id: number; role: string } | null | undefined,
  isRoot?: boolean
): Promise<Record<string, string>> {
  const isOpen = String(config.isOpen) === "1";
  const allow = isOpen && (await webdavAuthCheck(db, config, currentUser, isRoot));
  // 001: systemAutoMount = config.systemAutoMount !== '0', 且服务未开放时强制关闭
  const systemAutoMount = (String(config.systemAutoMount) !== "0") && allow;
  return {
    "{{isAllow}}": allow ? "1" : "0",
    "{{systemAutoMount}}": systemAutoMount ? "1" : "0",
    "{{pathAllow}}": config.pathAllow ? String(config.pathAllow) : "all",
    "{{webdavName}}": config.webdavName ? String(config.webdavName) : "kodbox",
  };
}

/**
 * Render the /api/user/view/plugins output body. Only enabled (DB status=1) plugins load.
 * isRoot: 当前用户是否管理员。用于 adminer 等 root-only 插件 (001 echoJs: if(isRoot!=1) return)。
 * currentUser: 当前登录用户 (webdav 等插件 echoJs 需要按 pluginAuth 判断权限)。
 */
export async function renderPluginsJs(
  assets: Fetcher,
  ctx: PluginContext,
  db?: D1Database,
  isRoot?: boolean,
  currentUser?: { id: number; role: string } | null
): Promise<string> {
  let body = "var kodReady=[];";
  // 一次取全部插件配置(原实现循环内逐插件查询, 每次请求 31 次 D1 单行查询)
  const metas = db ? await getPluginMetaAll(db) : null;
  for (const name of ALL_PLUGINS) {
    // adminer 仅管理员可见 (001 adminerPlugin::echoJs 硬编码 isRoot 判断)
    if (name === "adminer" && isRoot !== true) continue;
    let meta: { status: number; config: Record<string, any> } | null = null;
    if (metas) {
      meta = metas.get(name) ?? { status: 1, config: {} };
      if (meta.status !== 1) continue;
    }
    const [pkg, langArr, tpl] = await Promise.all([
      loadPluginPackage(assets, name),
      loadPluginLang(assets, name, ctx.lang),
      loadPluginMainJs(assets, name),
    ]);
    if (!pkg || tpl == null) continue;
    // DB 持久化 config 覆盖默认 configItem 值: 防止 DB config 缺字段时
    // main.js 模板里的 {{config.fileExt}} 等残留为字面量, 导致插件注册的
    // 文件打开方式 ext 全部失效(图片/视频/Office 等 app 匹配不到文件)
    const config = { ...defaultPluginConfig(pkg), ...(meta ? meta.config : {}) };
    // webdav 特有变量 (001 webdavPlugin::echoJs $assign)
    const extraVars =
      name === "webdav"
        ? await webdavEchoVars(db, config, currentUser, isRoot)
        : name === "waterMark"
          ? { "{{options}}": encodeURIComponent(JSON.stringify(config)) }
          : undefined;
    body += "\n" + renderPluginJs(tpl, pkg, normalizePluginConfig(config), langArr, ctx, extraVars);
  }
  return body;
}
