import test from "node:test";
import assert from "node:assert/strict";
import { safeZipEntryName, parseZipInnerPath, zipDecodeFileName } from "../../app/lib/zip-path";
import { toUnix, toUnixCN, isoToUnix, nowSec } from "../../app/lib/time";
import { sizeFormat } from "../../app/lib/limit";
import { md5, mcryptEncode, mcryptDecode, hashSimpleBytes } from "../../app/lib/mcrypt";
import { sha256Hex } from "../../app/lib/hash";
import { parseSearchPathSpec, contentSearchSnippet, isSearchableTextFile } from "../../app/lib/explorer-search";
import { hasAuth } from "../../app/lib/source-auth";
import { SCHEMA_STATEMENTS } from "../../app/lib/db-schema";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

test("zip path sanitize and inner path parse", () => {
  assert.equal(safeZipEntryName("../a/./b\\c.txt"), "a/b/c.txt");
  const inner = parseZipInnerPath(
    "explorer/index/unzipList?path=" + encodeURIComponent("{source:home}/x.zip") +
    "&index=" + encodeURIComponent(JSON.stringify([{ index: 0, name: "a" }, { index: 2 }])) +
    "&name=" + encodeURIComponent("/inner.txt")
  );
  assert.deepEqual(inner, { zipPath: "{source:home}/x.zip", indexArray: [0, 2], name: "inner.txt" });
  assert.equal(parseZipInnerPath("no params"), null);
  assert.equal(zipDecodeFileName(new TextEncoder().encode("测试.txt")), "测试.txt");
});

test("time conversions", () => {
  assert.equal(toUnix("1700000000"), 1700000000);
  assert.equal(toUnix("2024-01-01T00:00:00Z"), 1704067200);
  assert.equal(isoToUnix("2024-01-01 00:00:00"), 1704067200);
  assert.equal(isoToUnix(null), 0);
  assert.equal(toUnixCN("2024-01-01 00:00:00"), 1704038400);
  assert.ok(nowSec() > 1700000000);
});

test("size format matches 001 precision semantics", () => {
  assert.equal(sizeFormat(0), "0 B");
  assert.equal(sizeFormat(1023), "1023 B ");
  assert.equal(sizeFormat(1024), "1 kB");
  assert.equal(sizeFormat(1536), "1.5 kB");
  assert.equal(sizeFormat(1048576), "1 MB");
});

test("hash and mcrypt roundtrip", () => {
  assert.equal(md5("abc"), "900150983cd24fb0d6963f7d28e17f72");
  assert.ok(hashSimpleBytes(new TextEncoder().encode("abc")).endsWith("3"));
});

test("sha256 async", async () => {
  assert.equal(await sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("mcrypt roundtrip", () => {
  const enc = mcryptEncode("{source:home}/test.txt", "secret-key");
  assert.equal(mcryptDecode(enc, "secret-key"), "{source:home}/test.txt");
});

test("search helpers", () => {
  const spec = parseSearchPathSpec("{search}/parentPath=/@option=content@words=hello@_values={\"fileTime\":\"\"}");
  assert.equal(spec.parentPath, "/");
  assert.equal(spec.option, "content");
  assert.equal(spec.words, "hello");
  assert.equal(isSearchableTextFile("a.txt"), true);
  assert.equal(isSearchableTextFile("a.png"), false);
  assert.ok(contentSearchSnippet("hello world", "WORLD")?.includes("world"));
  assert.equal(contentSearchSnippet("a\0b", "a"), null);
});

test("auth bitmask", () => {
  assert.equal(hasAuth(3, 1), true);
  assert.equal(hasAuth(3, 2), true);
  assert.equal(hasAuth(3, 4), false);
});

test("db schema statements baseline", () => {
  assert.ok(SCHEMA_STATEMENTS.length > 20);
  assert.ok(SCHEMA_STATEMENTS.some((s) => s.includes("CREATE TABLE IF NOT EXISTS users")));
  assert.ok(SCHEMA_STATEMENTS.some((s) => s.includes("CREATE TABLE IF NOT EXISTS source_history")));
  const tables = SCHEMA_STATEMENTS.map((s) => /CREATE TABLE IF NOT EXISTS\s+([a-zA-Z0-9_]+)/.exec(s)?.[1]).filter(Boolean) as string[];
  assert.equal(new Set(tables).size, tables.length);
});

test("migrations tables covered by db-schema", () => {
  const dir = join(process.cwd(), "migrations");
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql"));
  const schemaTables = new Set(
    SCHEMA_STATEMENTS.map((s) => /CREATE TABLE IF NOT EXISTS\s+([a-zA-Z0-9_]+)/i.exec(s)?.[1]).filter(Boolean) as string[]
  );
  const legacy = new Set(["favorites"]); // 0001_initial 遗留表，当前代码不使用
  for (const file of files) {
    const sql = readFileSync(join(dir, file), "utf8");
    for (const m of sql.matchAll(/CREATE TABLE IF NOT EXISTS\s+([a-zA-Z0-9_]+)/gi)) {
      const name = m[1];
      if (legacy.has(name)) continue;
      assert.ok(schemaTables.has(name), `${file} creates ${name} not present in SCHEMA_STATEMENTS`);
    }
  }
});
