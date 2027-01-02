/**
 * Explorer preview routes (extracted from explorer-api.ts).
 */
/**
 * Explorer API - file operations for 003 SPA
 *
 * Frontend contract (decoded from static/app/dist):
 *  - All data requests go through `requestSend` -> `urlMake` -> `ajax`.
 *  - URL is `{API_HOST}?MOD/ST/ACT` (route only, no business params in query).
 *  - Method is POST with `application/x-www-form-urlencoded` body (jQuery default).
 *  - Scalar params are strings; object/array params (e.g. `dataArr`) are
 *    JSON-encoded strings by `requestFilterParam`.
 *  - Both the main list and the sidebar tree use `explorer/list/path`.
 *  - `fileDownload` / `fileOut` are GET links built via `urlMake` (params in query).
 */
import { Hono } from "hono";
import { authRequired } from "../lib/auth";
import { reqParams } from "../lib/http";
import { explorerRoleGuard } from "../lib/explorer-guard";
import { fileOutHandler, fileViewHandler, resolveParsePath, checkFileViewToken } from "../lib/explorer-core";
import type { Vars } from "../lib/explorer-core";

const explorerPreviewApi = new Hono<{ Bindings: Env; Variables: Vars }>();
explorerPreviewApi.use("*", explorerRoleGuard);
explorerPreviewApi.use("*", authRequired);

explorerPreviewApi.all("/index/fileDownload", (c) => fileOutHandler(c, "attachment"));

explorerPreviewApi.all("/index/fileOut", (c) => fileOutHandler(c, "inline"));

explorerPreviewApi.all("/index/fileOutBy", (c) => fileOutHandler(c, "inline"));

explorerPreviewApi.all("/fileView/index", fileViewHandler);

explorerPreviewApi.all("/autoPathParse/parsePath", async (c) => {
  const params = await reqParams(c);
  const allowNotMatch = String(params.allowNotMatch ?? "") === "1";
  const result = await resolveParsePath(c, String(params.path ?? ""), allowNotMatch);
  if (!result.ok) return c.json({ code: false, data: result.error });
  return c.json({ code: true, data: result.path });
});

explorerPreviewApi.all("/autoPathParse/parseKey", async (c) => {
  const params = await reqParams(c);
  const key = String(params.key ?? "");
  const allowNotMatch = String(params.allowNotMatch ?? "") === "1";
  if (!key || params[key] == null) return c.json({ code: true, data: null });
  const result = await resolveParsePath(c, String(params[key]), allowNotMatch);
  if (!result.ok) return c.json({ code: false, data: result.error });
  return c.json({ code: true, data: result.path });
});

explorerPreviewApi.all("/autoPathParse/parseArr", async (c) => {
  const params = await reqParams(c);
  const key = String(params.key ?? "");
  const allowNotMatch = String(params.allowNotMatch ?? "") === "1";
  if (!key || params[key] == null) return c.json({ code: true, data: [] });
  let arr: any[] = [];
  try {
    arr = JSON.parse(String(params[key]));
  } catch {
    return c.json({ code: true, data: params[key] });
  }
  if (!Array.isArray(arr)) return c.json({ code: true, data: params[key] });
  const out: any[] = [];
  for (const item of arr) {
    if (item && typeof item === "object" && typeof item.path === "string") {
      const result = await resolveParsePath(c, item.path, allowNotMatch);
      out.push({ ...item, path: result.ok ? result.path : item.path });
    } else {
      out.push(item);
    }
  }
  return c.json({ code: true, data: out });
});

explorerPreviewApi.all("/autoPathParse/parseAuto", (c) => {
  return c.json({ code: true, data: "ok" });
});

explorerPreviewApi.all("/api/view", async (c) => {
  const params = await reqParams(c);
  if (!params.path) return c.json({ code: false, data: "explorer.share.errorParam" });
  const check = await checkFileViewToken(c, params);
  if (!check.ok) return c.json({ code: false, data: check.error });
  return c.json({ code: true, data: "ok" });
});

explorerPreviewApi.all("/api/checkAccessToken", async (c) => {
  const params = await reqParams(c);
  const check = await checkFileViewToken(c, params);
  if (!check.ok) return c.json({ code: false, data: check.error });
  return c.json({ code: true, data: "ok" });
});

explorerPreviewApi.all("/download", (c) => fileOutHandler(c, "attachment"));

explorerPreviewApi.all("/fileProxy", (c) => fileOutHandler(c, "inline"));

explorerPreviewApi.all("/image", (c) => fileOutHandler(c, "inline"));

export { explorerPreviewApi };
