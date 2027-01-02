/**
 * Explorer 文件历史版本路由 (history/*)，从 explorer-api.ts 拆出。
 */
import { Hono } from "hono";
import { authRequired } from "../lib/auth";
import type { AuthUser } from "../lib/auth";
import { addAuditLog } from "../lib/db";
import { keyFromBase } from "../lib/r2";
import { readObjectBytes, writeObject } from "../lib/explorer-fs";
import { invalidateSpaceUsageByBase } from "../lib/explorer-space";
import { saveFileHistory, historyResolve, simpleUserMap, historyRow, historyCurrentInfo } from "../lib/explorer-history";
import { reqParams } from "../lib/http";
import { t } from "../lib/i18n";
import { explorerRoleGuard } from "./explorer-guard";

type Vars = { currentUser: AuthUser };
const explorerHistoryApi = new Hono<{ Bindings: Env; Variables: Vars }>();
explorerHistoryApi.use("*", explorerRoleGuard);
explorerHistoryApi.use("*", authRequired);

explorerHistoryApi.all("/history/get", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = String(params.path || "");
  if (!path) return c.json({ code: false, data: "参数错误" });
  const r = await historyResolve(c, user, path);
  if (r instanceof Response) return r;
  const rows = (await c.env.DB.prepare("SELECT * FROM source_history WHERE path = ? ORDER BY id DESC").bind(path).all<any>()).results as any[];
  const users = await simpleUserMap(c.env.DB, [...rows.map((row) => Number(row.createUser)), user.id]);

  // 001 array_page_split: pageNum 默认/下限 5, 上限 5000; page 夹在 [1, pageTotal]
  const pageNumRaw = parseInt(String(params.pageNum ?? ""), 10);
  const pageNum = !pageNumRaw || pageNumRaw <= 5 ? 5 : Math.min(pageNumRaw, 5000);
  const pageTotal = Math.max(1, Math.ceil(rows.length / pageNum));
  const pageRaw = parseInt(String(params.page ?? ""), 10);
  const page = Math.min(!pageRaw || pageRaw <= 1 ? 1 : pageRaw, pageTotal);
  const list = rows.slice((page - 1) * pageNum, page * pageNum);

  const ownerId = rows.length > 0 ? Number(rows[0].createUser) : user.id;
  const current = await historyCurrentInfo(c, r.src, r.relPath, path, ownerId, users);
  return c.json({
    code: true,
    data: {
      list: list.map((row) => historyRow(row, users)),
      current,
      pageInfo: { totalNum: rows.length, pageNum, page, pageTotal },
    },
  });
});

explorerHistoryApi.all("/history/remove", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = String(params.path || "");
  const id = parseInt(String(params.id || ""), 10);
  if (!path || !Number.isInteger(id) || id <= 0) return c.json({ code: false, data: "参数错误" });
  const r = await historyResolve(c, user, path);
  if (r instanceof Response) return r;
  const row = await c.env.DB.prepare("SELECT * FROM source_history WHERE id = ? AND path = ?").bind(id, path).first<any>();
  if (!row) return c.json({ code: false, data: "explorer.dataError" });
  if (row.fileKey) await c.env.FILES.delete(keyFromBase(r.src.baseKey, row.fileKey)).catch(() => {});
  await c.env.DB.prepare("DELETE FROM source_history WHERE id = ?").bind(id).run();
  await addAuditLog(c.env.DB, "explorer.history.remove", user.id, path, null, null, `id:${id}`).catch(() => {});
  return c.json({ code: true, data: t("explorer.success") });
});

explorerHistoryApi.all("/history/clear", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = String(params.path || "");
  if (!path) return c.json({ code: false, data: "参数错误" });
  const r = await historyResolve(c, user, path);
  if (r instanceof Response) return r;
  const rows = await c.env.DB.prepare("SELECT * FROM source_history WHERE path = ?").bind(path).all<any>();
  for (const row of rows.results) {
    if (row.fileKey) await c.env.FILES.delete(keyFromBase(r.src.baseKey, row.fileKey)).catch(() => {});
  }
  await c.env.DB.prepare("DELETE FROM source_history WHERE path = ?").bind(path).run();
  await addAuditLog(c.env.DB, "explorer.history.clear", user.id, path, null, null, null).catch(() => {});
  return c.json({ code: true, data: t("explorer.success") });
});

explorerHistoryApi.all("/history/rollback", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = String(params.path || "");
  const id = parseInt(String(params.id || ""), 10);
  if (!path || !Number.isInteger(id) || id <= 0) return c.json({ code: false, data: "参数错误" });
  const r = await historyResolve(c, user, path);
  if (r instanceof Response) return r;
  const row = await c.env.DB.prepare("SELECT * FROM source_history WHERE id = ? AND path = ?").bind(id, path).first<any>();
  if (!row || !row.fileKey) return c.json({ code: false, data: "explorer.dataError" });
  const histBytes = await readObjectBytes(c, r.src, row.fileKey);
  if (!histBytes) return c.json({ code: false, data: "explorer.dataError" });
  // 回退前保存当前内容为历史（可再回退）
  await saveFileHistory(c, r.src, r.relPath, path, user.id);
  const ok = await writeObject(c, r.src, r.relPath, histBytes, "application/octet-stream");
  if (!ok) return c.json({ code: false, data: "保存失败" });
  invalidateSpaceUsageByBase(r.src.baseKey);
  await addAuditLog(c.env.DB, "explorer.history.rollback", user.id, path, null, null, `id:${id}`).catch(() => {});
  return c.json({ code: true, data: t("explorer.success") });
});

explorerHistoryApi.all("/history/setDetail", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = String(params.path || "");
  const id = parseInt(String(params.id || ""), 10);
  if (!path || !Number.isInteger(id) || id <= 0) return c.json({ code: false, data: "参数错误" });
  const r = await historyResolve(c, user, path);
  if (r instanceof Response) return r;
  const detail = String(params.detail || "").slice(0, 1024);
  await c.env.DB.prepare("UPDATE source_history SET detail = ? WHERE id = ? AND path = ?").bind(detail, id, path).run();
  return c.json({ code: true, data: t("explorer.success") });
});

explorerHistoryApi.all("/history/fileOut", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = String(params.path || "");
  const id = parseInt(String(params.id || ""), 10);
  if (!path || !Number.isInteger(id) || id <= 0) return c.json({ code: false, data: "参数错误" });
  const r = await historyResolve(c, user, path);
  if (r instanceof Response) return r;
  const row = await c.env.DB.prepare("SELECT * FROM source_history WHERE id = ? AND path = ?").bind(id, path).first<any>();
  if (!row || !row.fileKey) return c.json({ code: false, data: "explorer.dataError" });
  const bytes = await readObjectBytes(c, r.src, row.fileKey);
  if (!bytes) return c.json({ code: false, data: "explorer.dataError" });
  const name = path.split("/").filter(Boolean).pop() || "file";
  const download = params.download === "1";
  const headers: Record<string, string> = { "Content-Type": "application/octet-stream" };
  if (download) headers["Content-Disposition"] = `attachment; filename="${encodeURIComponent(name)}"`;
  return new Response(bytes.buffer as ArrayBuffer, { headers });
});

explorerHistoryApi.all("/history/fileInfo", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = String(params.path || "");
  const id = parseInt(String(params.id || ""), 10);
  if (!path || !Number.isInteger(id) || id <= 0) return c.json({ code: false, data: "参数错误" });
  const r = await historyResolve(c, user, path);
  if (r instanceof Response) return r;
  const row = await c.env.DB.prepare("SELECT * FROM source_history WHERE id = ? AND path = ?").bind(id, path).first<any>();
  if (!row) return c.json({ code: false, data: "explorer.dataError" });
  const users = await simpleUserMap(c.env.DB, [Number(row.createUser)]);
  return c.json({ code: true, data: historyRow(row, users) });
});


export { explorerHistoryApi };
