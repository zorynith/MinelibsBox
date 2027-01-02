/**
 * Explorer 搜索路由 (index/search、listSearch/*)，从 explorer-api.ts 拆出。
 */
import { Hono } from "hono";
import { authRequired } from "../lib/auth";
import { reqParams } from "../lib/http";
import { runListSearch } from "../lib/explorer-search";
import { explorerRoleGuard } from "./explorer-guard";

type Vars = { currentUser: import("../lib/auth").AuthUser };
const explorerSearchApi = new Hono<{ Bindings: Env; Variables: Vars }>();
explorerSearchApi.use("*", explorerRoleGuard);
explorerSearchApi.use("*", authRequired);

explorerSearchApi.all("/index/search", async (c) => {
  const params = await reqParams(c);
  const option = String(params.option ?? "").split(",").map((x) => x.trim());
  const results = await runListSearch(
    c,
    String(params.keyword ?? params.words ?? ""),
    String(params.path ?? params.parentPath ?? "/"),
    { content: option.includes("content") },
  );
  return c.json({ code: true, data: results });
});

// 001 listSearch action 别名
explorerSearchApi.all("/listSearch/listSearch", async (c) => {
  const params = await reqParams(c);
  const results = await runListSearch(c, String(params.keyword ?? ""), String(params.path ?? "/"));
  return c.json({ code: true, data: results });
});

explorerSearchApi.all("/listSearch/searchData", async (c) => {
  const params = await reqParams(c);
  const results = await runListSearch(c, String(params.keyword ?? ""), String(params.path ?? "/"));
  return c.json({ code: true, data: results });
});

explorerSearchApi.all("/listSearch/listSearchPath", async (c) => {
  const params = await reqParams(c);
  const results = await runListSearch(c, String(params.keyword ?? ""), String(params.path ?? "/"));
  return c.json({ code: true, data: results });
});


export { explorerSearchApi };
