import test from "node:test";
import assert from "node:assert/strict";
import { shareZipList } from "../../app/lib/share-zip";
import { shareJoinRel, shareStorageKey, shareStorageKey as storageKeyDirect } from "../../app/lib/share-storage";
import { shareJoinRel as coreJoinRel, shareStorageKey as coreStorageKey } from "../../app/lib/share-core";
import { dbAll, dbFirst, dbRun } from "../../app/lib/d1";

test("share zip list maps entries to 001 unzipList records", () => {
  const list = shareZipList([
    { name: "dir/", dir: true, size: 0, mtimeSec: 100 },
    { name: "dir/a.txt", dir: false, size: 12, mtimeSec: 101 },
    { name: "../evil.txt", dir: false, size: 3, mtimeSec: 102 },
  ]);
  assert.equal(list.length, 3);
  assert.deepEqual(list[0], { filename: "dir", stored_filename: "dir", folder: true, index: 0, mtime: 100, size: 0 });
  assert.deepEqual(list[1], { filename: "dir/a.txt", stored_filename: "dir/a.txt", folder: false, index: 1, mtime: 101, size: 12 });
  assert.equal(list[2].filename, "evil.txt");
  assert.equal(list[2].index, 2);
});

test("share-core re-exports share storage helpers from one implementation", () => {
  assert.equal(coreJoinRel, shareJoinRel);
  assert.equal(coreStorageKey, storageKeyDirect);
  assert.equal(shareJoinRel("a/b", "c.txt"), "a/b/c.txt");
  assert.equal(shareStorageKey("alice", "/dir/a.txt"), "alice/dir/a.txt");
});

test("d1 helpers bind params and return typed results", async () => {
  const calls: Array<{ sql: string; params: unknown[]; op: string }> = [];
  const db = {
    prepare(sql: string) {
      let stored: unknown[] = [];
      return {
        bind(...params: unknown[]) {
          stored = params;
          return this;
        },
        async all<T>() {
          calls.push({ sql, params: stored, op: "all" });
          return { results: [{ ok: 1 }] as T[], success: true, meta: {} };
        },
        async first<T>() {
          calls.push({ sql, params: stored, op: "first" });
          return { ok: 1 } as T;
        },
        async run() {
          calls.push({ sql, params: stored, op: "run" });
          return { success: true, meta: { changes: 1 } };
        },
      };
    },
  } as any;
  const rows = await dbAll<{ ok: number }>(db, "SELECT ok FROM t WHERE a = ?", [7]);
  assert.deepEqual(rows, [{ ok: 1 }]);
  const row = await dbFirst<{ ok: number }>(db, "SELECT ok FROM t WHERE id = ?", [8]);
  assert.deepEqual(row, { ok: 1 });
  const runRes = await dbRun(db, "DELETE FROM t WHERE id = ?", [9]);
  assert.equal(runRes.meta.changes, 1);
  assert.deepEqual(calls.map((c) => [c.op, c.params]), [["all", [7]], ["first", [8]], ["run", [9]]]);
  const rowsNoParams = await dbAll(db, "SELECT 1");
  assert.deepEqual(rowsNoParams, [{ ok: 1 }]);
});
