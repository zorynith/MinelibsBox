import test from "node:test";
import assert from "node:assert/strict";
import { csrfCheck } from "../../app/lib/csrf";
import { publishFinalName } from "../../app/routes/publish-api";

function csrfContext(path: string) {
  const req = { path, method: "POST", header: () => "", query: (_key?: string) => undefined, raw: new Request("http://local" + path, { method: "POST" }) };
  return {
    env: {
      DB: {
        prepare: () => ({
          bind: () => ({ first: async () => ({ value: "1" }) }),
        }),
      },
    },
    get: () => false,
    req,
  } as any;
}

test("seo routes bypass CSRF for anonymous crawlers", async () => {
  assert.equal(await csrfCheck(csrfContext("/api/seo/check")), null);
  assert.equal(await csrfCheck(csrfContext("/api/seo/siteMap")), null);
});

test("regular POST still requires CSRF token", async () => {
  assert.equal(await csrfCheck(csrfContext("/api/explorer/index/mkdir")), "error");
});

test("publishFinalName restores original source filename", () => {
  assert.equal(publishFinalName(JSON.stringify({ publishData: { fromPath: "/a/b/发布 文件.txt" } }), "temp_123"), "发布 文件.txt");
  assert.equal(publishFinalName(JSON.stringify({ publishData: { fromPath: "/a/文件夹/" } }), "temp_123"), "文件夹");
  assert.equal(publishFinalName(JSON.stringify({ publishData: { fromPath: "/a/a*b?.txt" } }), "temp_123"), "a_b_.txt");
  assert.equal(publishFinalName("bad-json", "temp_123"), "temp_123");
  assert.equal(publishFinalName(JSON.stringify({ publishData: {} }), "temp_123"), "temp_123");
});
