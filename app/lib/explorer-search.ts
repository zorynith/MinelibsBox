/**
 * Explorer 文件搜索公共辅助 (从 explorer-api 拆出)。
 */
import { requireSourceAuth } from "./explorer-space";
import { userSource, resolveFileSource } from "./source";
import { getIoSourceList } from "./db";
import { keyFromBase } from "./r2";
import { toUnix } from "./time";
import { kodFileType } from "./explorer-fs";
import { AUTH_VIEW } from "./source-auth";
import type { AppContext } from "./types";

// ============ search ============

type SearchOpts = { content?: boolean; sizeFrom?: number; sizeTo?: number; timeFrom?: number; timeTo?: number };

/** 001 is_text_file 常见文本扩展名集合 (全文搜索判定用) */
const SEARCH_TEXT_EXTS = new Set([
  "txt", "md", "markdown", "json", "xml", "html", "htm", "css", "scss", "less", "js", "mjs", "cjs", "ts", "tsx", "jsx", "vue",
  "php", "py", "java", "c", "h", "cpp", "hpp", "cc", "cs", "go", "rs", "rb", "swift", "kt", "kts", "sql", "sh", "bash", "zsh",
  "bat", "cmd", "ps1", "yml", "yaml", "toml", "ini", "cfg", "conf", "env", "log", "csv", "tsv", "svg", "gitignore", "gitattributes",
  "editorconfig", "dockerfile", "makefile", "nginx", "htaccess", "properties", "gradle", "lock", "diff", "patch", "rst", "tex", "lua",
  "pl", "r", "dart", "scala",
]);

export function isSearchableTextFile(name: string): boolean {
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : name.toLowerCase();
  return SEARCH_TEXT_EXTS.has(ext);
}

/** 001 content_search: 忽略大小写取命中位置附近片段 (最多约 505 字符) */
export function contentSearchSnippet(content: string, word: string): string | null {
  if (!content || !word) return null;
  if (content.includes("\0")) return null; // 二进制内容
  const pos = content.toLowerCase().indexOf(word.toLowerCase());
  if (pos < 0) return null;
  const start = Math.max(0, pos - 60);
  const end = Math.min(content.length, pos + word.length + 505);
  let snippet = content.slice(start, end);
  if (start > 0) snippet = "..." + snippet;
  if (end < content.length) snippet += "...";
  return snippet;
}

/** 在单个存储前缀内按文件名(忽略大小写)搜索, 结果写入 results, 上限 200。
 *  opts.content=true 时复刻 001 listSearch::searchFile: 只在文本文件中做内容全文匹配,
 *  命中项附带 searchTextFile 片段字段 (001 content_search)。 */
export async function searchSourcePrefix(
  bucket: R2Bucket,
  baseKey: string,
  keyword: string,
  virtualPrefix: string,
  results: Array<Record<string, unknown>>,
  limit = 200,
  opts: SearchOpts = {},
): Promise<void> {
  const prefix = keyFromBase(baseKey, "/");
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix, cursor, limit: 1000 });
    for (const obj of listed.objects) {
      if (results.length >= limit) return;
      const name = obj.key.split("/").pop() || "";
      if (name === ".keep" || name.startsWith(".")) continue;
      const rel = obj.key.slice(prefix.length);
      if (rel.split("/").some((seg) => seg.startsWith("."))) continue;
      const size = obj.size;
      const mtime = toUnix(obj.uploaded);
      if (opts.sizeFrom !== undefined && size < opts.sizeFrom) continue;
      if (opts.sizeTo !== undefined && size > opts.sizeTo) continue;
      if (opts.timeFrom && mtime < opts.timeFrom) continue;
      if (opts.timeTo && mtime > opts.timeTo) continue;

      let snippet: string | null = null;
      if (opts.content) {
        // 001 searchFile: 文件需 > 3B 且 < 10MB, 仅文本文件按内容匹配
        if (size <= 3 || size > 10 * 1024 * 1024) continue;
        if (!isSearchableTextFile(name)) continue;
        let text = "";
        try {
          const body = await bucket.get(obj.key);
          if (!body) continue;
          text = await body.text();
        } catch {
          continue;
        }
        snippet = contentSearchSnippet(text, keyword);
        if (!snippet) continue;
      } else if (!name.toLowerCase().includes(keyword)) {
        continue;
      }

      const item: Record<string, unknown> = {
        name,
        path: virtualPrefix + rel,
        size,
        type: "file",
        typeCat: kodFileType(name),
        modifyTime: mtime,
      };
      if (snippet) item.searchTextFile = snippet;
      results.push(item);
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
}

/** 001 listSearch/searchData: 按关键字搜索文件。
 *  path 为根(/ 或 {block:root})时跨用户可见存储搜索(个人空间 + 挂载的 R2 存储, admin 含系统存储);
 *  否则仅搜索指定路径前缀内文件。
 */
export async function runListSearch(
  c: AppContext,
  keywordRaw: string,
  pathRaw: string,
  opts: SearchOpts = {},
): Promise<Array<Record<string, unknown>>> {
  const user = c.get("currentUser");
  const keyword = (typeof keywordRaw === "string" ? keywordRaw : "").toLowerCase().trim();
  if (!keyword) return [];

  const results: Array<Record<string, unknown>> = [];
  const path = typeof pathRaw === "string" ? pathRaw : "/";
  const isRoot = path === "/" || path === "" || path === "root" || path === "{block:root}" || path === "{block:files}";

  if (isRoot) {
    // 跨存储搜索: 遍历已启用的 R2 存储(系统存储仅 admin 可见) + 个人空间
    const sources = await getIoSourceList(c.env.DB);
    for (const s of sources) {
      if (results.length >= 200) break;
      if (parseInt(String(s.status ?? "0"), 10) !== 1) continue;
      const system = parseInt(String(s.system ?? "0"), 10) === 1;
      if (system && user.role !== "admin") continue;
      // 仅 R2 本地桶可搜 (S3/OSS 外链数据不在 FILES 桶, 跳过)
      if (String(s.driver ?? "") !== "minio") continue;
      let config: Record<string, unknown> = {};
      try {
        config = JSON.parse(String(s.config ?? "{}"));
      } catch {
        config = {};
      }
      const base = String(config.basePath || "").replace(/^\/+|\/+$/g, "");
      const baseKey = base ? base + "/" : "";
      await searchSourcePrefix(c.env.FILES, baseKey, keyword, `{io:${s.id}}/`, results, 200, opts);
    }
    const personal = userSource(user);
    await searchSourcePrefix(c.env.FILES, personal.baseKey, keyword, `{source:${personal.sourceId}}/`, results, 200, opts);
    return results;
  }

  // 单路径搜索 (001 auth: 搜索需 view 权限)
  try {
    const src = await resolveFileSource(c.env, user, path);
    if (!src.ok) return [];
    const searchAuth = await requireSourceAuth(c.env, user, src.source, AUTH_VIEW, undefined, undefined, src.relPath);
    if (!searchAuth.ok) return [];
    const virtualPrefix = src.source.type === "io" ? `{io:${src.source.sourceId}}/` : `{source:${src.source.sourceId}}/`;
    await searchSourcePrefix(
      c.env.FILES,
      keyFromBase(src.source.baseKey, src.relPath),
      keyword,
      virtualPrefix,
      results,
      200,
      opts,
    );
  } catch {
    return [];
  }
  return results;
}

/** 001 listSearch::parseSearch: 解析 "{search}/parentPath=../@option=content@words=xx@_values={json}" */
export function parseSearchPathSpec(rawPath: string): Record<string, string> {
  const out: Record<string, string> = {};
  const idx = rawPath.indexOf("/");
  if (idx < 0) return out;
  const spec = rawPath.slice(idx + 1).replace(/^\/+/, "");
  for (const part of spec.split("@")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    let v = part.slice(eq + 1).trim();
    if (!k || !v) continue;
    try {
      v = decodeURIComponent(v);
    } catch {
      /* keep raw */
    }
    if (v) out[k] = v;
  }
  return out;
}

/**
 * 001 listSearch::listSearchPath - 前端搜索框走 explorer/list/path, path 形如:
 *   {search}/parentPath=/@option=content@words=hello@_values={"fileTime":"","fileSize":""}
 * 支持: option=content 全文搜索(仅文本文件)、option=mutil + wordsMutil 多词、size/time 过滤。
 * 返回结构对齐 listData (fileList/folderList/pageInfo/searchParam/listTypeSet)。
 */
export async function listSearchData(
  c: AppContext,
  rawPath: string,
  page: number,
  pageNum: number,
): Promise<Record<string, unknown>> {
  const user = c.get("currentUser");
  const spec = parseSearchPathSpec(rawPath);
  const option = String(spec.option || "").split(",").map((x) => x.trim()).filter(Boolean);
  const content = option.includes("content");
  const words = String(spec.words || "").trim();
  const parentPath = spec.parentPath || "/";
  const sizeFrom = parseFloat(spec.sizeFrom || "") || undefined;
  const sizeTo = parseFloat(spec.sizeTo || "") || undefined;
  const timeFrom = parseFloat(spec.timeFrom || "") || undefined;
  const timeTo = parseFloat(spec.timeTo || "") || undefined;
  const opts: SearchOpts = { content, sizeFrom, sizeTo, timeFrom, timeTo };

  let results: Array<Record<string, unknown>> = [];
  const wordsMutil = String(spec.wordsMutil || "").split("\n").map((x) => x.trim()).filter(Boolean);
  if (option.includes("mutil") && wordsMutil.length) {
    const merged: Array<Record<string, unknown>> = [];
    for (const w of wordsMutil.slice(0, 100)) {
      const found = await runListSearch(c, w, parentPath, opts);
      for (const r of found) r.searchWords = w;
      merged.push(...found);
    }
    results = Array.from(new Map(merged.map((r) => [String(r.path), r])).values());
  } else if (words) {
    results = await runListSearch(c, words, parentPath, opts);
  }

  const total = results.length;
  const totalPages = Math.max(1, Math.ceil(total / pageNum));
  const curPage = Math.min(Math.max(1, page), totalPages);
  const slice = results.slice((curPage - 1) * pageNum, curPage * pageNum);

  const data: Record<string, unknown> = {
    current: {
      name: "搜索",
      path: rawPath,
      pathDisplay: "搜索",
      type: "folder",
      isFolder: true,
      isWriteable: false,
      isReadable: true,
      isTruePath: true,
      targetType: "user",
      targetID: user.id,
    },
    folderList: [],
    fileList: slice,
    groupList: [],
    pageInfo: { totalNum: total, pageNum, page: curPage, pageTotal: totalPages },
    thisPath: rawPath,
    searchParam: spec,
  };
  // 001: 内容搜索强制列表显示
  if (content) data.listTypeSet = "list";
  return data;
}

