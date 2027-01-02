import test from "node:test";
import assert from "node:assert/strict";
import {
  joinShareRealPath,
  maskName,
  parseShareID,
  parseShareLinkRel,
  shareJoinRel,
  shareStorageKey,
  toRealPath,
} from "../app/lib/share-core";
import { b64decode, b64encode, parseJsonArray, parseShareItemPath } from "../app/lib/share-virtual";
import { DEV_KOD, devLicenseHashes, devLicenseItem } from "../app/lib/license";

test("license dev items and hashes keep the development contract", () => {
  const item = devLicenseItem(5);
  assert.equal(item.versionType, "B");
  assert.equal(item.userUse, 5);
  assert.equal(item.timeTo, 0);
  assert.equal(item.timeToService, 0);
  assert.equal(item.deviceSN, DEV_KOD.kodID);
  assert.ok(item.userLimit >= 10000);

  const hashes = devLicenseHashes();
  assert.ok(hashes.systemHash.length > 0);
  assert.ok(hashes.versionHash.length > 0);
  assert.ok(hashes.versionHashUser.length > 0);
  assert.match(hashes.systemHash, /^[A-Za-z0-9._-]+$/);
  const decodedVh = atob(hashes.versionHash.split("").reverse().join(""));
  assert.match(decodedVh, /^[A-Za-z0-9._-]+$/);
  const decodedVhu = atob(hashes.versionHashUser).split("").reverse().join("");
  assert.match(decodedVhu, /^[A-Za-z0-9._-]+$/);
});

test("share path helpers join and parse relative paths", () => {
  assert.equal(shareJoinRel("a/b", "c.txt"), "a/b/c.txt");
  assert.equal(shareJoinRel("a/b/", "c", true), "a/b/c/");
  assert.equal(shareJoinRel("a/b", "", true), "a/b/");
  assert.equal(joinShareRealPath("/root", "sub/file.txt"), "/root/sub/file.txt");
  assert.equal(joinShareRealPath("/root", "sub", true), "/root/sub/");
  assert.equal(joinShareRealPath("/root/", "", true), "/root/");
  assert.equal(shareStorageKey("alice", "/dir/a.txt"), "alice/dir/a.txt");
});

test("share link and item path parsing", () => {
  const share = { shareHash: "AbC-1" } as any;
  assert.equal(parseShareLinkRel(share, "{shareItemLink:AbC-1}/dir/file.txt"), "dir/file.txt");
  assert.equal(parseShareLinkRel(share, "{shareItemLink:AbC-1}"), "");
  assert.equal(parseShareLinkRel(share, "{shareItemLink:other}/x"), null);
  assert.equal(parseShareLinkRel(share, null as any), null);

  assert.equal(parseShareID({ shareID: "id1" }), "id1");
  assert.equal(parseShareID({ path: "{shareItemLink:hash-x}/a" }), "hash-x");
  assert.equal(parseShareID({ dataArr: JSON.stringify([{ path: "{shareItemLink:arr-1}/x" }]) }), "arr-1");
  assert.equal(parseShareID({ dataArr: "bad" }), "");

  assert.deepEqual(parseShareItemPath("{shareItem:12}/a/b.txt"), { shareID: 12, rel: "a/b.txt" });
  assert.deepEqual(parseShareItemPath("{shareItem:12}"), { shareID: 12, rel: "" });
  assert.equal(parseShareItemPath("/normal/path"), null);
});

test("share misc helpers", () => {
  assert.deepEqual(parseJsonArray([1, 2]), [1, 2]);
  assert.deepEqual(parseJsonArray('["a"]'), ["a"]);
  assert.deepEqual(parseJsonArray("{}"), []);
  assert.deepEqual(parseJsonArray("bad"), []);
  assert.deepEqual(parseJsonArray(null), []);

  const encoded = b64encode("中文abc");
  assert.equal(b64decode(encoded), "中文abc");
  assert.equal(b64decode("!!!"), "");

  assert.equal(maskName("abcdef"), "abc***");
  assert.equal(maskName("abc"), "abc");
  assert.equal(maskName(""), "");

  assert.equal(toRealPath("{source:home}/a//b"), "/a/b");
  assert.equal(toRealPath("{unknown}/x"), "/");
  assert.equal(toRealPath("\\a\\b"), "/a/b");
});
