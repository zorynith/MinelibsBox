import test from "node:test";
import assert from "node:assert/strict";
import { decodeBase64, uniqueNameInDir, uniqueNameInDirSrc } from "../app/lib/explorer-fs";
import { decodeBase64 as shareDecodeBase64 } from "../app/lib/share-virtual";
import { fileStreamResponse } from "../app/lib/file-stream";

test("decodeBase64 decodes UTF-8 and shares one implementation", () => {
  const encoded = Buffer.from("中文abc", "utf8").toString("base64");
  assert.equal(decodeBase64(encoded), "中文abc");
  assert.equal(shareDecodeBase64(encoded), "中文abc");
});

test("uniqueNameInDir deduplicates files, folders and dotfiles", async () => {
  const keys = new Set(["u/a.txt", "u/a_1.txt", "u/dir/", "u/dir_1/", "u/.env"]);
  const bucket = { head: async (key: string) => (keys.has(key) ? { key } : null) } as any;
  assert.equal(await uniqueNameInDir(bucket, "u/", "/", "a.txt"), "a_2.txt");
  assert.equal(await uniqueNameInDir(bucket, "u/", "/", "dir/"), "dir_2/");
  assert.equal(await uniqueNameInDir(bucket, "u/", "/", ".env"), ".env_1");
  assert.equal(await uniqueNameInDir(bucket, "u/", "/sub/", "new.txt"), "new.txt");
});

test("uniqueNameInDirSrc uses source-aware lookup and same naming rules", async () => {
  const keys = new Set(["alice/docs/", "alice/docs_1/"]);
  const head = async (key: string) => (keys.has(key) ? { size: 1, contentType: "", lastModified: null } : null);
  const c = { env: { FILES: { head } } } as any;
  const src = { sourceId: "home", type: "user", baseKey: "alice/", targetID: 1, displayName: "个人空间" } as any;
  assert.equal(await uniqueNameInDirSrc(c, src, "/", "docs/"), "docs_2/");
  assert.equal(await uniqueNameInDirSrc(c, src, "/", "fresh.txt"), "fresh.txt");
});

test("fileStreamResponse preserves explorer download and plugin CORS behavior", async () => {
  const obj = {
    body: "hello",
    size: 5,
    writeHttpMetadata(headers: Headers) {
      headers.set("Content-Type", "text/plain; charset=utf-8");
    },
  };

  const res = fileStreamResponse({ req: { method: "GET" } }, obj, "a.txt", "attachment", true);
  assert.equal(res.headers.get("Content-Type"), "text/plain; charset=utf-8");
  assert.equal(res.headers.get("Content-Disposition"), 'attachment; filename="a.txt"');
  assert.equal(res.headers.get("Accept-Ranges"), "bytes");
  assert.equal(res.headers.get("Content-Length"), "5");
  assert.equal(res.headers.get("Cache-Control"), "no-store");
  assert.equal(await res.text(), "hello");

  const headRes = fileStreamResponse({ req: { method: "HEAD" } }, obj, "a.txt", "inline");
  assert.equal(headRes.headers.get("Cache-Control"), "public, max-age=3600");
  assert.equal(await headRes.text(), "");

  const pluginRes = fileStreamResponse({ req: { method: "GET" } }, obj, "a.txt", "inline", false, true);
  assert.equal(pluginRes.headers.get("Cache-Control"), "public, max-age=3600");
  assert.equal(pluginRes.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(pluginRes.headers.get("Access-Control-Allow-Methods"), "GET, HEAD, OPTIONS");
  assert.equal(pluginRes.headers.get("Accept-Ranges"), null);
  assert.equal(await pluginRes.text(), "hello");
});
