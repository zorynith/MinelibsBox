import test from "node:test";
import assert from "node:assert/strict";
import {
  DESKTOP_FOLDER,
  FILE_TYPE_BLOCKS,
  PHOTO_DEFAULT_EXT,
  RECYCLE_FOLDER,
  blockItems,
  blockName,
  findRecycleEntry,
  groupPhotoData,
  htmlEntities,
  normalizeVirtualPath,
  parseExplorerPath,
  pathAllowCheckName,
  photoImageTime,
  relDirOf,
} from "../../app/lib/explorer-core";
import {
  parseExplorerPath as parseExplorerPathDirect,
  htmlEntities as htmlEntitiesDirect,
} from "../../app/lib/explorer-path";
import { relDirOf as relDirOfDirect } from "../../app/lib/explorer-fileops";
import { findRecycleEntry as findRecycleEntryDirect } from "../../app/lib/explorer-recycle";
import { FILE_TYPE_BLOCKS as blocksDirect } from "../../app/lib/explorer-block";
import { PHOTO_DEFAULT_EXT as photoExtDirect } from "../../app/lib/explorer-photo";

test("explorer-core keeps re-exported helpers identical to split modules", () => {
  assert.equal(parseExplorerPath, parseExplorerPathDirect);
  assert.equal(htmlEntities, htmlEntitiesDirect);
  assert.equal(relDirOf, relDirOfDirect);
  assert.equal(findRecycleEntry, findRecycleEntryDirect);
  assert.equal(FILE_TYPE_BLOCKS, blocksDirect);
  assert.equal(PHOTO_DEFAULT_EXT, photoExtDirect);
  assert.equal(RECYCLE_FOLDER, ".recycle");
  assert.equal(DESKTOP_FOLDER, "桌面");
});

test("parseExplorerPath handles virtual roots and block prefixes", () => {
  assert.deepEqual(parseExplorerPath("{source:home}/dir/"), { kind: "root", realPath: "/dir/", thisPath: "{source:home}/dir/" });
  assert.deepEqual(parseExplorerPath("{source:home}"), { kind: "root", realPath: "/", thisPath: "{source:home}" });
  assert.deepEqual(parseExplorerPath("{source:12}/a"), { kind: "root", realPath: "/a", thisPath: "{source:12}/a" });
  assert.deepEqual(parseExplorerPath("{source:user:9}/a/"), { kind: "root", realPath: "/a/", thisPath: "{source:user:9}/a/" });
  assert.deepEqual(parseExplorerPath("{io:3}/x"), { kind: "root", realPath: "/x", thisPath: "{io:3}/x" });
  assert.deepEqual(parseExplorerPath("{block:safe}"), { kind: "block", realPath: "/", blockId: "safe", thisPath: "{block:safe}" });
  assert.deepEqual(parseExplorerPath("{block:safe}/sub"), { kind: "root", realPath: "/sub", thisPath: "{block:safe}/sub" });
  assert.deepEqual(parseExplorerPath("{block:safe:7}/sub"), { kind: "root", realPath: "/sub", thisPath: "{block:safe:7}/sub" });
  assert.equal(parseExplorerPath("{userRecycle}").kind, "recycle");
  assert.equal(parseExplorerPath("{userFav}").kind, "fav");
  assert.equal(parseExplorerPath("{userRencent}").kind, "recent");
  assert.deepEqual(parseExplorerPath("{userFileType:image}"), { kind: "fileType", realPath: "/", typeId: "image", thisPath: "{userFileType:image}" });
  assert.deepEqual(parseExplorerPath("{userFileTag:tag1}"), { kind: "fileTag", realPath: "/", tagId: "tag1", thisPath: "{userFileTag:tag1}" });
  assert.equal(parseExplorerPath("{other}").kind, "virtual");
  assert.deepEqual(parseExplorerPath("a//b"), { kind: "real", realPath: "/a/b", thisPath: "/a/b" });
});

test("normalizeVirtualPath and path name checks", () => {
  assert.equal(normalizeVirtualPath("{source:home}/a//./b"), "{source:home}/a/b");
  assert.equal(normalizeVirtualPath("/a//b/"), "/a/b");
  assert.equal(normalizeVirtualPath(""), "/");
  assert.equal(htmlEntities("<&>\"'"), "&lt;&amp;&gt;&quot;&#039;");
  assert.equal(pathAllowCheckName("ok.txt"), null);
  assert.equal(pathAllowCheckName(""), null);
  assert.ok(pathAllowCheckName("a/b"));
});

test("findRecycleEntry matches both recycle and original paths ignoring trailing slash", () => {
  const list = { "{source:home}/.recycle/old.txt": "{source:home}/dir/old.txt" };
  assert.equal(findRecycleEntry(list, "{source:home}/.recycle/old.txt"), "{source:home}/.recycle/old.txt");
  assert.equal(findRecycleEntry(list, "{source:home}/dir/old.txt/"), "{source:home}/.recycle/old.txt");
  assert.equal(findRecycleEntry(list, "{source:home}/none.txt"), null);
});

test("relDirOf returns parent directory", () => {
  assert.equal(relDirOf("/a/b/c.txt"), "/a/b/");
  assert.equal(relDirOf("c.txt"), "/");
  assert.equal(relDirOf(""), "/");
});

test("block and photo helpers keep expected grouping", () => {
  assert.equal(blockName("root"), "全部");
  assert.equal(blockName("unknown"), "全部");
  assert.deepEqual(Object.keys(blockItems()), ["files", "tools", "fileType", "fileTag", "driver"]);

  const jan = Date.UTC(2024, 0, 15) / 1000;
  const feb = Date.UTC(2024, 1, 10) / 1000;
  assert.equal(photoImageTime(new Date(jan * 1000)), jan);
  assert.ok(photoImageTime(undefined) > 1700000000);

  const grouped = groupPhotoData(
    [{ name: "a", imageTime: jan }, { name: "b", imageTime: feb }] as any,
    { photoListBy: "month", page: 1, pageNum: 100 }
  );
  assert.deepEqual(grouped.fileList.map((x) => x.name), ["b", "a"]);
  assert.deepEqual(grouped.groupShow.map((x) => x.title), ["2024-02", "2024-01"]);
  assert.deepEqual(grouped.pageInfo, { page: 1, pageTotal: 1, totalNum: 2, pageNum: 100 });
});
