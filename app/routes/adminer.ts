/**
 * Adminer (D1) —— 复刻 001 plugins/adminer。
 *
 * 001: adminer 是 PHP 版 Adminer(index.php 包裹 + adminer.php.txt), 由 PHP 驱动 MySQL。
 * Workers 环境无 PHP / MySQL, 这里改为驱动 D1(SQLite)。能力参照 adminer.php.txt 内置的
 * SQLite 驱动: 表/视图列举、结构(列/索引/外键/触发器/DDL)、数据分页浏览、行增删改、
 * SQL 执行(多语句)、整库/单表导出、SQL 导入、删除对象。
 *
 * 访问控制: 与 001 adminerPlugin::echoJs / index.php KodSSO::check('user:admin') 一致, 仅管理员。
 */
import type { AuthUser } from "../lib/auth";
import { getPluginMeta } from "../lib/db";
import { loadPluginPackage } from "../lib/plugins";
import { renderAdminer } from "../lib/adminer-page";

// no-store: 页面里的资源版本号随插件版本变化, HTML 若被浏览器缓存会导致仍引用旧版本资源
const HTML_HEADERS = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" };

function adminerIsAdmin(user: AuthUser | undefined): boolean {
  return !!user && (user.role === "admin" || user.role === "root");
}

function currentAdmin(c: any): AuthUser | null {
  const u = c.get("currentUser") as AuthUser | undefined;
  return adminerIsAdmin(u) ? (u as AuthUser) : null;
}

function deny(c: any): Response {
  return c.json({ code: false, data: "explorer.noPermissionAction" });
}

function fail(c: any, msg: string, extra?: Record<string, unknown>): Response {
  return c.json(Object.assign({ code: false, data: msg }, extra || {}));
}

/** 001 adminerPlugin::debugSet: 读取插件 config.debug(默认 0) 决定是否输出错误信息。 */
async function adminerDebugOn(c: any): Promise<boolean> {
  try {
    const meta = await getPluginMeta(c.env.DB, "adminer");
    return Number((meta.config || {}).debug) === 1;
  } catch {
    return false;
  }
}

// ---------- SQL 基础 ----------

/** SQLite 标识符引用(双引号, 内部双引号翻倍)。 */
function qi(name: string): string {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

/** JS 值 -> D1 可绑定值。 */
function bindValue(v: any): any {
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "bigint") return v.toString();
  if (v instanceof ArrayBuffer || v instanceof Uint8Array) return v;
  if (typeof v === "object") {
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  }
  return v;
}

async function allStmt(c: any, sql: string, params: any[] = []): Promise<any[]> {
  const stmt = c.env.DB.prepare(sql);
  const r = params.length ? await stmt.bind(...params.map(bindValue)).all() : await stmt.all();
  return (r && (r.results as any[])) || [];
}

async function safeAll(c: any, sql: string, params: any[] = []): Promise<any[]> {
  try {
    return await allStmt(c, sql, params);
  } catch {
    return [];
  }
}

async function runStmt(c: any, sql: string, params: any[] = []): Promise<any> {
  const stmt = c.env.DB.prepare(sql);
  return params.length ? await stmt.bind(...params.map(bindValue)).run() : await stmt.run();
}

/** 读取对象定义(type/DDL/是否 WITHOUT ROWID)。 */
async function objectMeta(c: any, name: string): Promise<{ type: string; sql: string; withoutRowid: boolean; columns: any[]; pk: string[]; canRowid: boolean }> {
  const metaRows = await safeAll(c, "SELECT type, sql FROM sqlite_master WHERE name = ? AND type IN ('table','view')", [name]);
  const type = metaRows[0]?.type || "";
  const sql = metaRows[0]?.sql || "";
  const columns = await safeAll(c, `PRAGMA table_info(${qi(name)})`);
  const colNames = columns.map((x: any) => x.name);
  const pk = columns.filter((x: any) => x.pk > 0).sort((a: any, b: any) => a.pk - b.pk).map((x: any) => x.name);
  const withoutRowid = /WITHOUT\s+ROWID/i.test(sql);
  const canRowid = type === "table" && !withoutRowid && !colNames.includes("rowid") && !colNames.includes("_rowid_") && !colNames.includes("oid");
  return { type, sql, withoutRowid, columns, pk, canRowid };
}

/** 拆分 SQL 脚本为单条语句(识别字符串/注释, 并处理 CREATE TRIGGER ... BEGIN ... END;)。 */
function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let cur = "";
  let i = 0;
  const n = sql.length;
  let inSingle = false;
  let inDouble = false;
  let inBack = false;
  let inBracket = false;
  let inLineComment = false;
  let inBlockComment = false;
  let trigger = false;
  const endsWithEnd = (s: string) => /end\s*$/i.test(s.trim());
  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (inLineComment) {
      cur += ch;
      if (ch === "\n") inLineComment = false;
      i++;
      continue;
    }
    if (inBlockComment) {
      cur += ch;
      if (ch === "*" && next === "/") {
        cur += next;
        i += 2;
        inBlockComment = false;
        continue;
      }
      i++;
      continue;
    }
    if (inSingle) {
      cur += ch;
      if (ch === "'") {
        if (next === "'") {
          cur += next;
          i += 2;
          continue;
        }
        inSingle = false;
      }
      i++;
      continue;
    }
    if (inDouble) {
      cur += ch;
      if (ch === '"') {
        if (next === '"') {
          cur += next;
          i += 2;
          continue;
        }
        inDouble = false;
      }
      i++;
      continue;
    }
    if (inBack) {
      cur += ch;
      if (ch === "`") {
        if (next === "`") {
          cur += next;
          i += 2;
          continue;
        }
        inBack = false;
      }
      i++;
      continue;
    }
    if (inBracket) {
      cur += ch;
      if (ch === "]") inBracket = false;
      i++;
      continue;
    }
    if (ch === "-" && next === "-") {
      inLineComment = true;
      cur += ch;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      cur += ch;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      cur += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      cur += ch;
      i++;
      continue;
    }
    if (ch === "`") {
      inBack = true;
      cur += ch;
      i++;
      continue;
    }
    if (ch === "[") {
      inBracket = true;
      cur += ch;
      i++;
      continue;
    }
    if (ch === ";") {
      if (trigger && !endsWithEnd(cur)) {
        cur += ch;
        i++;
        continue;
      }
      const s = cur.trim();
      if (s) out.push(s);
      cur = "";
      trigger = false;
      i++;
      continue;
    }
    cur += ch;
    i++;
    if (!trigger && /^create\s+(temp\s+|temporary\s+)?trigger\b/i.test(cur.trim())) trigger = true;
  }
  const tail = cur.trim();
  if (tail) out.push(tail);
  return out;
}

// ---------- handlers ----------

/** 表/视图列表。 */
async function adminerTables(c: any): Promise<Response> {
  if (!currentAdmin(c)) return deny(c);
  const rows = await safeAll(
    c,
    "SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY type DESC, name"
  );
  return c.json({ code: true, data: rows });
}

/** 服务器信息。 */
async function adminerInfo(c: any): Promise<Response> {
  if (!currentAdmin(c)) return deny(c);
  const v = (await safeAll(c, "SELECT sqlite_version() AS version"))[0]?.version || "";
  const counts = await safeAll(
    c,
    "SELECT type, COUNT(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' GROUP BY type ORDER BY type"
  );
  return c.json({ code: true, data: { version: v, counts } });
}

/** 结构: 列 / 索引 / 外键 / 触发器 / DDL。 */
async function adminerStructure(c: any): Promise<Response> {
  if (!currentAdmin(c)) return deny(c);
  const table = c.req.query("table") || "";
  if (!table) return fail(c, "missing table");
  const meta = await objectMeta(c, table);
  if (!meta.type) return fail(c, "object not found: " + table);
  const columns = meta.columns;
  const idxList = await safeAll(c, `PRAGMA index_list(${qi(table)})`);
  const indexes: Array<{ name: string; unique: boolean; origin: string; partial: boolean; columns: string[] }> = [];
  for (const ix of idxList) {
    const info = await safeAll(c, `PRAGMA index_info(${qi(ix.name)})`);
    indexes.push({
      name: String(ix.name),
      unique: !!ix.unique,
      origin: String(ix.origin || ""),
      partial: !!ix.partial,
      columns: info.map((x: any) => String(x.name)),
    });
  }
  const foreignKeys = await safeAll(c, `PRAGMA foreign_key_list(${qi(table)})`);
  const triggers = await safeAll(c, "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?", [table]);
  return c.json({
    code: true,
    data: {
      table,
      type: meta.type,
      columns,
      indexes,
      foreignKeys,
      triggers,
      sql: meta.sql,
      pk: meta.pk,
      canRowid: meta.canRowid,
    },
  });
}

/** 数据浏览(分页/排序/可选 where)。 */
async function adminerData(c: any): Promise<Response> {
  if (!currentAdmin(c)) return deny(c);
  const table = c.req.query("table") || "";
  if (!table) return fail(c, "missing table");
  const meta = await objectMeta(c, table);
  if (!meta.type) return fail(c, "object not found: " + table);
  const colNames = meta.columns.map((x: any) => x.name);
  const size = Math.min(1000, Math.max(1, parseInt(c.req.query("size") || "50", 10) || 50));
  const page = Math.max(1, parseInt(c.req.query("page") || "1", 10) || 1);
  const orderCols = (c.req.query("order") || "").split(",").map((s: string) => s.trim()).filter((col: string) => colNames.includes(col));
  const dirs = (c.req.query("dir") || "").split(",").map((s: string) => s.trim().toLowerCase());
  const where = (c.req.query("where") || "").trim();
  const whereSql = where ? ` WHERE ${where}` : "";
  const countRow = (await safeAll(c, `SELECT COUNT(*) AS n FROM ${qi(table)}${whereSql}`))[0];
  const total = countRow ? Number(countRow.n) : 0;
  const select = meta.canRowid ? "rowid AS __rowid__, *" : "*";
  const orderSql = orderCols.length
    ? ` ORDER BY ${orderCols.map((col: string, i: number) => `${qi(col)} ${dirs[i] === "desc" ? "DESC" : "ASC"}`).join(", ")}`
    : "";
  const offset = (page - 1) * size;
  const rows = await safeAll(c, `SELECT ${select} FROM ${qi(table)}${whereSql}${orderSql} LIMIT ${size} OFFSET ${offset}`);
  return c.json({
    code: true,
    data: { table, type: meta.type, columns: meta.columns, pk: meta.pk, canRowid: meta.canRowid, page, size, total, where, order: orderCols.join(","), dir: dirs.join(","), rows },
  });
}

/** 跨表搜索: 在所有表的文本列中 LIKE 匹配。 */
async function adminerSearch(c: any): Promise<Response> {
  if (!currentAdmin(c)) return deny(c);
  const q = String(c.req.query("q") || "").trim();
  if (!q) return fail(c, "empty query");
  const tables = await safeAll(c, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
  const results: Array<{ table: string; columns: string[]; rows: any[] }> = [];
  for (const t of tables) {
    const meta = await objectMeta(c, String(t.name));
    const textCols = meta.columns.filter((col: any) => /TEXT|CHAR|CLOB/i.test(String(col.type || ""))).map((col: any) => String(col.name));
    if (!textCols.length) continue;
    const where = textCols.map((col: string) => `${qi(col)} LIKE ?`).join(" OR ");
    const rows = await safeAll(c, `SELECT * FROM ${qi(String(t.name))} WHERE ${where} LIMIT 100`, textCols.map(() => `%${q}%`));
    if (rows.length) results.push({ table: String(t.name), columns: meta.columns.map((col: any) => String(col.name)), rows });
  }
  return c.json({ code: true, data: { q, results } });
}

/** SQL 执行(支持多语句)。 */
async function adminerQuery(c: any): Promise<Response> {
  if (!currentAdmin(c)) return deny(c);
  let sql = c.req.query("sql") || "";
  if (!sql) {
    try {
      const body = await c.req.json();
      sql = String((body as any).sql || "");
    } catch {
      /* no body */
    }
  }
  if (!sql.trim()) return fail(c, "empty sql");
  const statements = splitStatements(sql);
  const results: Array<Record<string, unknown>> = [];
  for (const st of statements) {
    const lower = st.trim().toLowerCase();
    const returnsRows = /^(select|pragma|with|explain|values|table)\b/.test(lower);
    try {
      if (returnsRows) {
        const r = await c.env.DB.prepare(st).all();
        const rows = (r.results as any[]) || [];
        results.push({ sql: st, columns: rows.length ? Object.keys(rows[0]) : [], rows });
      } else {
        const r = await c.env.DB.prepare(st).run();
        results.push({ sql: st, changes: r.meta?.changes ?? 0, lastRowId: r.meta?.last_row_id ?? null });
      }
    } catch (e: any) {
      return fail(c, String(e?.message || e), { results });
    }
  }
  return c.json({ code: true, data: { results } });
}

/** 单行增/删/改。 */
async function adminerRow(c: any): Promise<Response> {
  if (!currentAdmin(c)) return deny(c);
  let body: any = {};
  try {
    body = await c.req.json();
  } catch {
    /* empty */
  }
  const action = String(body.action || "");
  const table = String(body.table || "");
  if (!table) return fail(c, "missing table");
  const meta = await objectMeta(c, table);
  if (!meta.type) return fail(c, "object not found: " + table);
  if (meta.type !== "table") return fail(c, "not editable: " + table);

  const colNames = meta.columns.map((x: any) => x.name);
  const values = body.values && typeof body.values === "object" ? (body.values as Record<string, any>) : {};
  const providedCols = Object.keys(values).filter((k) => colNames.includes(k));
  // update: 不修改主键列; insert: 主键列留空时省略(交由默认值/自增), 填写时写入。
  const setCols = providedCols.filter((k) => !meta.pk.includes(k));
  const insertCols = providedCols.filter((k) => {
    const v = values[k];
    if (v === undefined) return false;
    if (meta.pk.includes(k) && (v === null || v === "")) return false;
    return true;
  });

  // WHERE: 优先主键, 无主键时用 rowid (仅 update/delete 需要)
  let whereSql = "";
  let whereParams: any[] = [];
  if (action === "update" || action === "delete") {
    if (meta.pk.length) {
      const pkObj = body.pk && typeof body.pk === "object" ? (body.pk as Record<string, any>) : {};
      const missing = meta.pk.filter((k: string) => pkObj[k] === undefined || pkObj[k] === null);
      if (missing.length) return fail(c, "missing primary key: " + missing.join(", "));
      whereSql = meta.pk.map((k: string) => `${qi(k)} = ?`).join(" AND ");
      whereParams = meta.pk.map((k: string) => pkObj[k]);
    } else if (meta.canRowid && body.rowid !== undefined && body.rowid !== null) {
      whereSql = "rowid = ?";
      whereParams = [body.rowid];
    }
  }

  try {
    if (action === "insert") {
      if (!insertCols.length) {
        const r = await runStmt(c, `INSERT INTO ${qi(table)} DEFAULT VALUES`);
        return c.json({ code: true, data: { changes: r.meta?.changes ?? 0, lastRowId: r.meta?.last_row_id ?? null } });
      }
      const placeholders = insertCols.map(() => "?").join(", ");
      const r = await runStmt(
        c,
        `INSERT INTO ${qi(table)} (${insertCols.map(qi).join(", ")}) VALUES (${placeholders})`,
        insertCols.map((k) => values[k])
      );
      return c.json({ code: true, data: { changes: r.meta?.changes ?? 0, lastRowId: r.meta?.last_row_id ?? null } });
    }
    if (!whereSql) return fail(c, "no primary key / rowid to locate row");
    if (action === "update") {
      if (!setCols.length) return fail(c, "no changes");
      const r = await runStmt(
        c,
        `UPDATE ${qi(table)} SET ${setCols.map((k) => `${qi(k)} = ?`).join(", ")} WHERE ${whereSql}`,
        [...setCols.map((k) => values[k]), ...whereParams]
      );
      return c.json({ code: true, data: { changes: r.meta?.changes ?? 0 } });
    }
    if (action === "delete") {
      const r = await runStmt(c, `DELETE FROM ${qi(table)} WHERE ${whereSql}`, whereParams);
      return c.json({ code: true, data: { changes: r.meta?.changes ?? 0 } });
    }
    return fail(c, "unknown action: " + action);
  } catch (e: any) {
    return fail(c, String(e?.message || e));
  }
}

/** 删除对象(表/视图/索引/触发器)。 */
async function adminerDrop(c: any): Promise<Response> {
  if (!currentAdmin(c)) return deny(c);
  let body: any = {};
  try {
    body = await c.req.json();
  } catch {
    /* empty */
  }
  const type = String(body.type || "table").toLowerCase();
  const name = String(body.name || "");
  if (!["table", "view", "index", "trigger"].includes(type)) return fail(c, "bad type");
  if (!name) return fail(c, "missing name");
  try {
    await runStmt(c, `DROP ${type.toUpperCase()} IF EXISTS ${qi(name)}`);
    return c.json({ code: true });
  } catch (e: any) {
    return fail(c, String(e?.message || e));
  }
}

/** SQL 值字面量。 */
function sqlLiteral(v: any): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "NULL";
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "boolean") return v ? "1" : "0";
  if (v instanceof Uint8Array) return "X'" + Array.from(v).map((b) => b.toString(16).padStart(2, "0")).join("") + "'";
  if (v instanceof ArrayBuffer) return "X'" + Array.from(new Uint8Array(v)).map((b) => b.toString(16).padStart(2, "0")).join("") + "'";
  const s = typeof v === "object" ? JSON.stringify(v) : String(v);
  return "'" + s.replace(/'/g, "''") + "'";
}

/** CSV/TSV 单元格转义。 */
function delimitedCell(v: any, sep: string): string {
  let s: string;
  if (v === null || v === undefined) return "";
  if (v instanceof Uint8Array || v instanceof ArrayBuffer) s = "[BLOB]";
  else if (typeof v === "object") s = JSON.stringify(v);
  else s = String(v);
  if (sep === "\t") {
    if (/[\t\n\r"]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  } else if (/[",\n\r]/.test(s)) {
    s = '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

/** XML 文本转义。 */
function xmlEscape(v: any): string {
  const s = v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** 导出(整库/多表), 支持 sql/csv/tsv/json/xml。 */
async function adminerExport(c: any): Promise<Response> {
  if (!currentAdmin(c)) return deny(c);
  const format = (c.req.query("format") || "sql").toLowerCase();
  const mode = (c.req.query("mode") || "both").toLowerCase();
  const includeStructure = mode !== "data";
  const includeData = mode !== "structure";
  const tablesParam = c.req.query("tables") || "";
  const only = c.req.query("table") || "";
  const selected = (tablesParam ? tablesParam.split(",") : only ? [only] : [])
    .map((s: string) => s.trim())
    .filter(Boolean);
  const wanted = (n: string) => selected.length === 0 || selected.includes(n);
  const columnsParam = String(c.req.query("columns") || "").trim();
  const wantedCols = columnsParam ? columnsParam.split(",").map((s: string) => s.trim()).filter(Boolean) : null;
  const pickCols = (all: string[]): string[] => {
    if (!wantedCols) return all;
    const valid = new Set(all);
    return wantedCols.filter((col) => valid.has(col));
  };

  const objects = await safeAll(
    c,
    "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'view' THEN 1 WHEN 'index' THEN 2 WHEN 'trigger' THEN 3 ELSE 4 END, name"
  );
  const tables = objects.filter((o: any) => o.type === "table" && wanted(String(o.name)));
  const others = objects.filter(
    (o: any) => o.type !== "table" && (selected.length === 0 || selected.includes(String(o.name)) || selected.includes(String(o.tbl_name)))
  );

  const readRows = async (name: string): Promise<{ columns: string[]; rows: any[] }> => {
    const meta = await objectMeta(c, name);
    const columns = pickCols(meta.columns.map((x: any) => x.name));
    if (!columns.length) return { columns: [], rows: [] };
    const rows = await safeAll(c, `SELECT ${columns.map(qi).join(", ")} FROM ${qi(name)}`);
    return { columns, rows };
  };

  let body = "";
  let ext = "sql";
  let contentType = "application/sql; charset=utf-8";

  if (format === "csv" || format === "tsv") {
    const sep = format === "tsv" ? "\t" : ",";
    ext = format;
    contentType = format === "tsv" ? "text/tab-separated-values; charset=utf-8" : "text/csv; charset=utf-8";
    const chunks: string[] = [];
    for (const t of tables) {
      const { columns, rows } = await readRows(String(t.name));
      if (!columns.length) continue;
      if (selected.length === 0) chunks.push("# " + t.name);
      chunks.push(columns.map((col: string) => delimitedCell(col, sep)).join(sep));
      for (const row of rows) chunks.push(columns.map((col: string) => delimitedCell(row[col], sep)).join(sep));
    }
    body = chunks.join("\n") + (chunks.length ? "\n" : "");
  } else if (format === "json") {
    ext = "json";
    contentType = "application/json; charset=utf-8";
    const out: any[] = [];
    for (const t of tables) {
      const { columns, rows } = await readRows(String(t.name));
      out.push({ table: t.name, columns, rows });
    }
    body = JSON.stringify(out, null, 2);
  } else if (format === "xml") {
    ext = "xml";
    contentType = "application/xml; charset=utf-8";
    const out: string[] = ['<?xml version="1.0" encoding="utf-8"?>', "<database>"];
    for (const t of tables) {
      const { columns, rows } = await readRows(String(t.name));
      out.push('  <table name="' + xmlEscape(t.name) + '">');
      for (const row of rows) {
        out.push("    <row>");
        for (const col of columns) out.push('      <col name="' + xmlEscape(col) + '">' + xmlEscape(row[col]) + "</col>");
        out.push("    </row>");
      }
      out.push("  </table>");
    }
    out.push("</database>");
    body = out.join("\n") + "\n";
  } else {
    const out: string[] = [];
    out.push("-- MinelibsBox Adminer (D1/SQLite) export");
    out.push("-- " + new Date().toISOString());
    out.push("PRAGMA foreign_keys=OFF;");
    out.push("BEGIN TRANSACTION;");
    for (const t of tables) {
      const name = String(t.name);
      out.push("");
      if (includeStructure) {
        out.push(`DROP TABLE IF EXISTS ${qi(name)};`);
        out.push(String(t.sql || `CREATE TABLE ${qi(name)} ();`) + ";");
      }
      if (includeData) {
        const meta = await objectMeta(c, name);
        const colNames = pickCols(meta.columns.map((x: any) => x.name));
        if (colNames.length) {
          const colSel = colNames.map(qi).join(", ");
          const step = 500;
          for (let offset = 0; ; offset += step) {
            const rows = await safeAll(c, `SELECT ${colSel} FROM ${qi(name)} LIMIT ${step} OFFSET ${offset}`);
            if (!rows.length) break;
            for (const row of rows) {
              const vals = colNames.map((col: string) => sqlLiteral(row[col]));
              out.push(`INSERT INTO ${qi(name)} (${colSel}) VALUES (${vals.join(", ")});`);
            }
            if (rows.length < step) break;
          }
        }
      }
    }
    if (includeStructure) {
      for (const o of others) {
        if (!o.sql) continue;
        out.push("");
        out.push(String(o.sql) + ";");
      }
    }
    out.push("COMMIT;");
    out.push("");
    body = out.join("\n");
  }

  const gzipOn = c.req.query("gzip") === "1" || c.req.query("gzip") === "true";
  const label = selected.length ? selected.join("_") : "all";
  const filename = `adminer-${label}-${Date.now()}.${ext}${gzipOn ? ".gz" : ""}`;
  const headers: Record<string, string> = {
    "Content-Type": gzipOn ? "application/gzip" : contentType,
    "Content-Disposition": `attachment; filename="${filename}"`,
  };
  if (gzipOn) {
    const stream = new Response(body).body!.pipeThrough(new CompressionStream("gzip"));
    const buf = await new Response(stream).arrayBuffer();
    return c.body(buf, 200, headers);
  }
  return c.body(body, 200, headers);
}

/** 简易 CSV/TSV 解析(支持引号包裹与转义)。 */
function parseCsv(text: string, sep: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      cell += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      i++;
      continue;
    }
    if (ch === sep) {
      row.push(cell);
      cell = "";
      i++;
      continue;
    }
    if (ch === "\r") {
      i++;
      continue;
    }
    if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i++;
      continue;
    }
    cell += ch;
    i++;
  }
  if (cell !== "" || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

/** 导入 SQL 脚本或 CSV/TSV 数据。 */
async function adminerImport(c: any): Promise<Response> {
  if (!currentAdmin(c)) return deny(c);
  let sql = "";
  let format = "sql";
  let table = "";
  let skipErrors = false;
  const ct = c.req.header("content-type") || "";
  try {
    if (ct.includes("multipart/form-data")) {
      const fd = await c.req.formData();
      format = String(fd.get("format") || "sql");
      table = String(fd.get("table") || "");
      skipErrors = String(fd.get("skipErrors") || "") === "1";
      const f: any = fd.get("file");
      if (f && typeof f === "object" && typeof f.text === "function") sql = await f.text();
      else sql = String(fd.get("sql") || "");
    } else {
      try {
        const body: any = await c.req.json();
        sql = String(body.sql || "");
        format = String(body.format || "sql");
        table = String(body.table || "");
        skipErrors = body.skipErrors === true || body.skipErrors === "1";
      } catch {
        sql = await c.req.text();
      }
    }
  } catch {
    return fail(c, "cannot read import body");
  }
  if (!sql.trim()) return fail(c, "empty input");

  if (format === "csv" || format === "tsv") {
    if (!table) return fail(c, "missing table");
    const rows = parseCsv(sql, format === "tsv" ? "\t" : ",");
    if (rows.length < 2) return fail(c, "no data rows");
    const header = rows[0].map((x) => String(x).trim());
    const data = rows.slice(1).filter((r) => r.length && !(r.length === 1 && r[0] === ""));
    const placeholders = header.map(() => "?").join(", ");
    const stmt = `INSERT INTO ${qi(table)} (${header.map(qi).join(", ")}) VALUES (${placeholders})`;
    let executed = 0;
    const errors: string[] = [];
    const chunkSize = 100;
    for (let i = 0; i < data.length; i += chunkSize) {
      const chunk = data.slice(i, i + chunkSize);
      if (skipErrors) {
        for (let j = 0; j < chunk.length; j++) {
          try {
            await c.env.DB.prepare(stmt).bind(...header.map((_, k) => bindValue(chunk[j][k]))).run();
            executed++;
          } catch (e: any) {
            errors.push(String(e?.message || e));
          }
        }
      } else {
        const prepared = chunk.map((r) => c.env.DB.prepare(stmt).bind(...header.map((_, j) => bindValue(r[j]))));
        try {
          await c.env.DB.batch(prepared);
          executed += chunk.length;
        } catch (e: any) {
          return fail(c, String(e?.message || e), { executed });
        }
      }
    }
    return c.json({ code: true, data: { executed, errors } });
  }

  const statements = splitStatements(sql);
  if (!statements.length) return fail(c, "no statements");
  let executed = 0;
  const errors: string[] = [];
  const chunkSize = 50;
  for (let i = 0; i < statements.length; i += chunkSize) {
    const chunk = statements.slice(i, i + chunkSize);
    if (skipErrors) {
      for (const s of chunk) {
        try {
          await c.env.DB.prepare(s).run();
          executed++;
        } catch (e: any) {
          errors.push(String(e?.message || e));
        }
      }
    } else {
      const prepared = chunk.map((s) => c.env.DB.prepare(s));
      try {
        await c.env.DB.batch(prepared);
        executed += chunk.length;
      } catch (e: any) {
        return fail(c, String(e?.message || e), { executed, failedAt: chunk[0] });
      }
    }
  }
  return c.json({ code: true, data: { executed, errors } });
}

/** 建表(列定义 + 可选索引)。 */
async function adminerCreate(c: any): Promise<Response> {
  if (!currentAdmin(c)) return deny(c);
  let body: any = {};
  try {
    body = await c.req.json();
  } catch {
    /* empty */
  }
  const name = String(body.name || "").trim();
  if (!name) return fail(c, "missing table name");
  const cols: any[] = Array.isArray(body.columns) ? body.columns : [];
  const defs: string[] = [];
  const pkCols: string[] = [];
  let autoCol = "";
  for (const col of cols) {
    const cn = String(col.name || "").trim();
    if (!cn) continue;
    let type = String(col.type || "TEXT").trim() || "TEXT";
    if (col.length && !/\(/.test(type)) type += "(" + parseInt(String(col.length), 10) + ")";
    if (col.autoIncrement) {
      defs.push(qi(cn) + " INTEGER PRIMARY KEY AUTOINCREMENT");
      autoCol = cn;
      continue;
    }
    let def = qi(cn) + " " + type;
    if (col.notnull) def += " NOT NULL";
    if (col.default !== undefined && col.default !== null && col.default !== "") def += " DEFAULT " + String(col.default);
    if (col.foreignKey && col.foreignKey.refTable) {
      def += ` REFERENCES ${qi(String(col.foreignKey.refTable))}${col.foreignKey.refColumn ? `(${qi(String(col.foreignKey.refColumn))})` : ""}`;
    }
    if (col.pk) pkCols.push(cn);
    defs.push(def);
  }
  if (!defs.length) return fail(c, "no columns");
  if (pkCols.length && !autoCol) defs.push("PRIMARY KEY (" + pkCols.map(qi).join(", ") + ")");
  const fks: any[] = Array.isArray(body.foreignKeys) ? body.foreignKeys : [];
  for (const fk of fks) {
    const fkCols: string[] = Array.isArray(fk.columns) ? fk.columns.filter(Boolean) : [];
    if (!fkCols.length || !fk.refTable) continue;
    const refCols: string[] = Array.isArray(fk.refColumns) ? fk.refColumns.filter(Boolean) : [];
    defs.push(`FOREIGN KEY (${fkCols.map(qi).join(", ")}) REFERENCES ${qi(String(fk.refTable))}${refCols.length ? ` (${refCols.map(qi).join(", ")})` : ""}`);
  }
  const createSql = `CREATE TABLE ${body.ifNotExists ? "IF NOT EXISTS " : ""}${qi(name)} (\n  ${defs.join(",\n  ")}\n)`;
  const executed: string[] = [createSql];
  try {
    await runStmt(c, createSql);
    const idxs: any[] = Array.isArray(body.indexes) ? body.indexes : [];
    for (const ix of idxs) {
      const ixCols: string[] = Array.isArray(ix.columns) ? ix.columns.filter(Boolean) : [];
      if (!ixCols.length) continue;
      const ixName = String(ix.name || "").trim() || `${name}_${ixCols.join("_")}_idx`;
      const s = `CREATE ${ix.unique ? "UNIQUE " : ""}INDEX ${qi(ixName)} ON ${qi(name)} (${ixCols.map(qi).join(", ")})`;
      executed.push(s);
      await runStmt(c, s);
    }
  } catch (e: any) {
    return fail(c, String(e?.message || e), { executed });
  }
  return c.json({ code: true, data: { executed } });
}

/** 改表: 增/删/改名 列, 改名表, 增/删索引。 */
async function adminerAlter(c: any): Promise<Response> {
  if (!currentAdmin(c)) return deny(c);
  let body: any = {};
  try {
    body = await c.req.json();
  } catch {
    /* empty */
  }
  const table = String(body.table || "").trim();
  if (!table) return fail(c, "missing table");
  const op = String(body.op || "");
  try {
    if (op === "addColumn") {
      const cn = String(body.name || "").trim();
      if (!cn) return fail(c, "missing column name");
      let type = String(body.type || "TEXT").trim() || "TEXT";
      if (body.length && !/\(/.test(type)) type += "(" + parseInt(String(body.length), 10) + ")";
      let s = `ALTER TABLE ${qi(table)} ADD COLUMN ${qi(cn)} ${type}`;
      if (body.notnull) s += " NOT NULL";
      if (body.default !== undefined && body.default !== null && body.default !== "") s += " DEFAULT " + String(body.default);
      await runStmt(c, s);
      return c.json({ code: true, data: { executed: [s] } });
    }
    if (op === "dropColumn") {
      const cn = String(body.name || "").trim();
      if (!cn) return fail(c, "missing column name");
      const s = `ALTER TABLE ${qi(table)} DROP COLUMN ${qi(cn)}`;
      await runStmt(c, s);
      return c.json({ code: true, data: { executed: [s] } });
    }
    if (op === "renameColumn") {
      const from = String(body.from || "").trim();
      const to = String(body.to || "").trim();
      if (!from || !to) return fail(c, "missing column name");
      const s = `ALTER TABLE ${qi(table)} RENAME COLUMN ${qi(from)} TO ${qi(to)}`;
      await runStmt(c, s);
      return c.json({ code: true, data: { executed: [s] } });
    }
    if (op === "renameTable") {
      const to = String(body.to || "").trim();
      if (!to) return fail(c, "missing new name");
      const s = `ALTER TABLE ${qi(table)} RENAME TO ${qi(to)}`;
      await runStmt(c, s);
      return c.json({ code: true, data: { executed: [s], renameTo: to } });
    }
    if (op === "addIndex") {
      const cols: string[] = Array.isArray(body.columns) ? body.columns.filter(Boolean) : [];
      if (!cols.length) return fail(c, "no columns");
      const nm = String(body.name || "").trim() || `${table}_${cols.join("_")}_idx`;
      const s = `CREATE ${body.unique ? "UNIQUE " : ""}INDEX ${qi(nm)} ON ${qi(table)} (${cols.map(qi).join(", ")})`;
      await runStmt(c, s);
      return c.json({ code: true, data: { executed: [s] } });
    }
    if (op === "dropIndex") {
      const nm = String(body.name || "").trim();
      if (!nm) return fail(c, "missing index name");
      const s = `DROP INDEX ${qi(nm)}`;
      await runStmt(c, s);
      return c.json({ code: true, data: { executed: [s] } });
    }
    return fail(c, "unknown op: " + op);
  } catch (e: any) {
    return fail(c, String(e?.message || e));
  }
}

/** 创建/替换视图。 */
async function adminerCreateView(c: any): Promise<Response> {
  if (!currentAdmin(c)) return deny(c);
  let body: any = {};
  try {
    body = await c.req.json();
  } catch {
    /* empty */
  }
  const name = String(body.name || "").trim();
  const selectSql = String(body.sql || "").trim();
  if (!name) return fail(c, "missing view name");
  if (!selectSql) return fail(c, "missing SELECT sql");
  if (!/^select\b/i.test(selectSql)) return fail(c, "view SQL must be a SELECT");
  try {
    const executed: string[] = [];
    if (body.replace === true) {
      const dropSql = `DROP VIEW IF EXISTS ${qi(name)}`;
      await runStmt(c, dropSql);
      executed.push(dropSql);
    }
    const createSql = `CREATE VIEW ${qi(name)} AS ${selectSql}`;
    await runStmt(c, createSql);
    executed.push(createSql);
    return c.json({ code: true, data: { executed } });
  } catch (e: any) {
    return fail(c, String(e?.message || e));
  }
}

/** 创建触发器。 */
async function adminerCreateTrigger(c: any): Promise<Response> {
  if (!currentAdmin(c)) return deny(c);
  let body: any = {};
  try {
    body = await c.req.json();
  } catch {
    /* empty */
  }
  const name = String(body.name || "").trim();
  const table = String(body.table || "").trim();
  const timing = String(body.timing || "BEFORE").toUpperCase();
  const event = String(body.event || "INSERT").toUpperCase();
  const sql = String(body.sql || "").trim();
  if (!name || !table) return fail(c, "missing name/table");
  if (!["BEFORE", "AFTER", "INSTEAD OF"].includes(timing)) return fail(c, "bad timing");
  if (!["INSERT", "UPDATE", "DELETE"].includes(event)) return fail(c, "bad event");
  if (!sql) return fail(c, "missing trigger body");
  try {
    const body = sql.replace(/;+\s*$/, "");
    const s = `CREATE TRIGGER ${qi(name)} ${timing} ${event} ON ${qi(table)} BEGIN ${body}; END`;
    await runStmt(c, s);
    return c.json({ code: true, data: { executed: [s] } });
  } catch (e: any) {
    return fail(c, String(e?.message || e));
  }
}

// ---------- dispatcher ----------

export async function handleAdminer(c: any, act: string, appHost: string, staticPath: string): Promise<Response> {
  try {
    switch (act) {
      case "tables":
        return adminerTables(c);
      case "info":
        return adminerInfo(c);
      case "structure":
        return adminerStructure(c);
      case "data":
        return adminerData(c);
      case "query":
        return adminerQuery(c);
      case "search":
        return adminerSearch(c);
      case "row":
        return adminerRow(c);
      case "create":
        return adminerCreate(c);
      case "createView":
        return adminerCreateView(c);
      case "createTrigger":
        return adminerCreateTrigger(c);
      case "alter":
        return adminerAlter(c);
      case "drop":
        return adminerDrop(c);
      case "export":
        return adminerExport(c);
      case "import":
        return adminerImport(c);
      default:
        return renderAdminer(c, appHost, staticPath);
    }
  } catch (e: any) {
    const debug = await adminerDebugOn(c);
    return c.json({ code: false, data: debug ? String((e && e.stack) || e) : "adminer.execError" });
  }
}
