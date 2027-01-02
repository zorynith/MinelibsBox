import test from "node:test";
import assert from "node:assert/strict";
import { decodeBase64, parseDataArr, uniqueNameInDir, uniqueNameInDirSrc, mergeChunks } from "../../app/lib/explorer-fs";
import { decodeBase64 as shareDecodeBase64 } from "../../app/lib/share-virtual";
import { parseDataArr as shareParseDataArr } from "../../app/lib/share-core";
import { fileStreamResponse } from "../../app/lib/file-stream";
import { jsEscape } from "../../app/lib/plugins";
import { parseGroupInfo } from "../../app/lib/user-group-filter";
import { sha256Hex } from "../../app/lib/hash";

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

test("sha256Hex supports strings and byte views", async () => {
  const expected = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  const bytes = new TextEncoder().encode("xabc").subarray(1);
  assert.equal(await sha256Hex("abc"), expected);
  assert.equal(await sha256Hex(bytes), expected);
  assert.equal(await sha256Hex(new TextEncoder().encode("abc").buffer as ArrayBuffer), expected);
});

test("parseDataArr accepts JSON arrays, strings, objects and rejects garbage", () => {
  assert.deepEqual(
    parseDataArr("[\"a\",{\"path\":\"/b\",\"name\":\"b\",\"type\":\"file\"},{\"name\":\"no-path\"},null]"),
    [{ path: "a" }, { path: "/b", name: "b", type: "file" }]
  );
  assert.deepEqual(parseDataArr("{bad json"), []);
  assert.deepEqual(parseDataArr("{}"), []);
  assert.deepEqual(parseDataArr(null), []);
  assert.equal(shareParseDataArr, parseDataArr);
});

test("jsEscape escapes quotes, backslashes and newlines", () => {
  assert.equal(jsEscape("a\\b'c\nd\r"), "a\\\\b\\'c\\nd");
});

test("parseGroupInfo returns plain objects only", () => {
  assert.deepEqual(parseGroupInfo("{\"1\":3}"), { "1": 3 });
  assert.deepEqual(parseGroupInfo("[1,2]"), {});
  assert.deepEqual(parseGroupInfo("bad"), {});
  assert.deepEqual(parseGroupInfo(null), {});
});

test("mergeChunks streams ordered chunks into target key", async () => {
  const prev = (globalThis as any).FixedLengthStream;
  (globalThis as any).FixedLengthStream = class {
    readable: ReadableStream<Uint8Array>;
    writable: WritableStream<Uint8Array>;
    constructor(_size: number) {
      const ts = new TransformStream<Uint8Array, Uint8Array>();
      this.readable = ts.readable;
      this.writable = ts.writable;
    }
  };
  try {
    const enc = new TextEncoder();
    const store = new Map<string, Uint8Array>([
      ["tmp/a", enc.encode("ab")],
      ["tmp/b", enc.encode("cd")],
    ]);
    const bucket = {
      async get(key: string) {
        const v = store.get(key);
        if (!v) return null;
        return {
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(v);
              controller.close();
            },
          }),
        };
      },
      async put(key: string, body: ReadableStream<Uint8Array>) {
        const reader = body.getReader();
        const chunks: Uint8Array[] = [];
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }
        const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
        let off = 0;
        for (const c of chunks) {
          out.set(c, off);
          off += c.byteLength;
        }
        store.set(key, out);
      },
    } as any;
    await mergeChunks(bucket, ["tmp/a", "tmp/b"], 4, "final/out.txt", {});
    assert.equal(new TextDecoder().decode(store.get("final/out.txt")), "abcd");
  } finally {
    if (prev === undefined) delete (globalThis as any).FixedLengthStream;
    else (globalThis as any).FixedLengthStream = prev;
  }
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
  assert.equal(res.headers.get("Content-Disposition"), "attachment; filename=\"a.txt\"");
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
