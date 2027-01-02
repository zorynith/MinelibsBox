import test from "node:test";
import assert from "node:assert/strict";
import { bindValue, delimitedCell, parseCsv, qi, splitStatements, sqlLiteral, xmlEscape } from "../../app/lib/adminer-sql";

test("adminer SQL identifier quoting and value binding", () => {
  assert.equal(qi("user"), "\"user\"");
  assert.equal(qi("a\"b"), "\"a\"\"b\"");
  assert.equal(bindValue(undefined), null);
  assert.equal(bindValue(true), 1);
  assert.equal(bindValue(false), 0);
  assert.equal(bindValue(10n), "10");
  assert.equal(bindValue({ a: 1 }), "{\"a\":1}");
  assert.equal(bindValue("x"), "x");
});

test("adminer sqlLiteral covers primitives and embedded quotes", () => {
  assert.equal(sqlLiteral(null), "NULL");
  assert.equal(sqlLiteral(Number.NaN), "NULL");
  assert.equal(sqlLiteral(12), "12");
  assert.equal(sqlLiteral(true), "1");
  assert.equal(sqlLiteral("O'Reilly"), "'O''Reilly'");
  assert.equal(sqlLiteral(new Uint8Array([0, 15, 255])), "X'000fff'");
});

test("adminer delimitedCell and xmlEscape quoting", () => {
  assert.equal(delimitedCell(null, ","), "");
  assert.equal(delimitedCell("plain", ","), "plain");
  assert.equal(delimitedCell("a,b", ","), "\"a,b\"");
  assert.equal(delimitedCell("a\"b", ","), "\"a\"\"b\"");
  assert.equal(delimitedCell("a\tb", "\t"), "\"a\tb\"");
  assert.equal(delimitedCell("a,b", "\t"), "a,b");
  assert.equal(xmlEscape("a&<b>\"c"), "a&amp;&lt;b&gt;&quot;c");
});

test("adminer splitStatements respects strings, comments and triggers", () => {
  const stmts = splitStatements("SELECT 1; SELECT 'a;b'; CREATE TRIGGER t AFTER INSERT ON x BEGIN UPDATE x SET a=1; END; PRAGMA foreign_keys=ON;");
  assert.equal(stmts.length, 4);
  assert.equal(stmts[0], "SELECT 1");
  assert.equal(stmts[1], "SELECT 'a;b'");
  assert.match(stmts[2], /^CREATE TRIGGER t/);
  assert.equal(stmts[3], "PRAGMA foreign_keys=ON");

  const withComment = splitStatements("SELECT 1; -- ;\nSELECT 2");
  assert.equal(withComment.length, 2);
  assert.equal(withComment[0], "SELECT 1");
  assert.match(withComment[1], /^-- ;\nSELECT 2$/);
});

test("adminer parseCsv handles quotes and separators", () => {
  assert.deepEqual(parseCsv("id,name\n1,\"a,b\"\n2,\"x\"\"y\"\n", ","), [
    ["id", "name"],
    ["1", "a,b"],
    ["2", "x\"y"],
  ]);
  assert.deepEqual(parseCsv("a\tb\n1\t2", "\t"), [["a", "b"], ["1", "2"]]);
});
