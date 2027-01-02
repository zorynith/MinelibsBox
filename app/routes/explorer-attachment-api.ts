/**
 * Explorer 图片附件接口 (attachment/*)，从 explorer-api.ts 拆出。
 */
import { Hono } from "hono";
import type { Context } from "hono";
import { authRequired } from "../lib/auth";
import type { AuthUser } from "../lib/auth";
import { addAuditLog } from "../lib/db";
import { keyFromBase, getFileMimeType } from "../lib/r2";
import { userSource } from "../lib/source";
import { ioClientOf } from "../lib/io";
import { requireSourceAuth, checkSpaceQuota, invalidateSpaceUsageByBase } from "../lib/explorer-space";
import { AUTH_UPLOAD } from "../lib/source-auth";
import { uploadInfoJson, listAllKeys } from "../lib/explorer-fs";
import { explorerRoleGuard } from "./explorer-guard";

type Vars = { currentUser: AuthUser };
const explorerAttachmentApi = new Hono<{ Bindings: Env; Variables: Vars }>();
explorerAttachmentApi.use("*", explorerRoleGuard);
explorerAttachmentApi.use("*", authRequired);

// ============ explorer/attachment (图片附件上传/关联) ============
const ATTACH_IMAGE_EXT = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico"];
const ATTACH_LOCAL_PREFIX = ["http://127.0.0.1/", "https://127.0.0.1/", "//127.0.0.1/", "http://localhost/", "https://localhost/", "//localhost/"];
const ATTACH_PROXY_DOMAINS = ["douban.com", "doubanio.com", "qq.com"];

function attachRandString(len: number): string {
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  let out = "";
  for (let i = 0; i < len; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

function attachDateTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}`;
}

// 提取虚拟目录 path 中的 {source:...} 与实际相对路径
async function attachResolveHome(c: Context, user: AuthUser) {
  const home = userSource(user);
  if (!home) return { ok: false as const, error: "user.homeDir not set" };
  return { ok: true as const, source: home };
}

// 001 attachment.upload: 图片扩展名白名单; 改名 YmdHi+6随机; 存入 attachmentTemp 临时池
explorerAttachmentApi.post("/attachment/upload", async (c) => {
  const user = c.get("currentUser");
  const body = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>;
  const file = body["file"] instanceof File ? (body["file"] as File) : null;
  if (!file) return c.json({ code: false, data: "No file" });

  const origName = typeof body["name"] === "string" && body["name"] ? (body["name"] as string) : file.name;
  const ext = origName.includes(".") ? origName.split(".").pop()!.toLowerCase() : "";
  if (!ATTACH_IMAGE_EXT.includes(ext)) return c.json({ code: false, data: "only support image" });

  const homeRes = await attachResolveHome(c, user);
  if (!homeRes.ok) return c.json({ code: false, data: homeRes.error });
  const home = homeRes.source;

  const dir = "attachmentTemp/";
  const fileName = attachDateTime(Date.now()) + attachRandString(6) + "." + ext;
  const relPath = dir + fileName;
  const key = keyFromBase(home.baseKey, relPath);
  const io = ioClientOf(home);

  const upAuth = await requireSourceAuth(c.env, user, home, AUTH_UPLOAD);
  if (!upAuth.ok) return c.json({ code: false, data: upAuth.error });
  const quota = await checkSpaceQuota(c.env, home, file.size, dir);
  if (!quota.ok) return c.json({ code: false, data: quota.error });

  try {
    if (io) {
      const buf = await file.arrayBuffer();
      const resp = await io.put(key, buf, file.type || getFileMimeType(fileName));
      if (!resp.ok) throw new Error("外部存储上传失败: " + resp.status);
    } else {
      await c.env.FILES.put(key, file.stream(), {
        httpMetadata: { contentType: file.type || getFileMimeType(fileName) },
        customMetadata: { uploadTime: String(Date.now()), attach: "1" },
      });
    }
    await addAuditLog(c.env.DB, "upload", user.id, relPath, null, null, `Size: ${file.size}`);
    invalidateSpaceUsageByBase(home.baseKey);
    return c.json({ code: true, data: "上传成功", info: await uploadInfoJson(c, "/attachmentTemp/", fileName, file.size, body["fileInfo"] === "1" ? "1" : "") });
  } catch (err: any) {
    return c.json({ code: false, data: err.message });
  }
});

// 001 attachment.clearCache: 清理超过24h未转移的临时附件
explorerAttachmentApi.post("/attachment/clearCache", async (c) => {
  const user = c.get("currentUser");
  const homeRes = await attachResolveHome(c, user);
  if (!homeRes.ok) return c.json({ code: true, data: true });
  const home = homeRes.source;
  if (ioClientOf(home)) return c.json({ code: true, data: true });
  const cutoff = Date.now() - 3600 * 24 * 1000;
  const prefix = keyFromBase(home.baseKey, "attachmentTemp/");
  const keys = await listAllKeys(c.env.FILES, prefix);
  let removed = 0;
  for (const k of keys) {
    const obj = await c.env.FILES.head(k);
    const up = parseInt(obj?.customMetadata?.uploadTime || "0", 10);
    if (up && up < cutoff) {
      await c.env.FILES.delete(k);
      removed++;
    }
  }
  return c.json({ code: true, data: true, removed });
});

// 解析内容中的图片; 本地临时附件移动到附件区并记录关联 meta
async function attachLinkTarget(c: Context, id: number, content: string, targetType: string): Promise<{ contentNew: string; moved: string[] }> {
  const moved: string[] = [];
  const imgRe = /<img.*?src=[\'|\"](.*?)[\'|\"].*?[\/]?>/gi;
  const matches: Array<{ html: string; src: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = imgRe.exec(content)) !== null) {
    matches.push({ html: m[0], src: m[1] });
  }
  if (matches.length === 0) return { contentNew: content, moved };
  const homeRes = await attachResolveHome(c, userOf(c));
  if (!homeRes.ok) return { contentNew: content, moved };
  const home = homeRes.source;
  if (ioClientOf(home)) return { contentNew: content, moved };

  const attachPrefix = "attachmentTemp/";
  const storePath = `attachment/${attachDateTime(Date.now()).slice(0, 6)}/`;
  const replaceMap: Record<string, string> = {};
  for (const img of matches) {
    let src = img.src;
    let linkNew = src;
    for (const p of ATTACH_LOCAL_PREFIX) {
      if (src.startsWith(p)) {
        linkNew = src.slice(p.length);
        break;
      }
    }
    const tempIdx = linkNew.indexOf(attachPrefix);
    if (tempIdx >= 0) {
      const rel = linkNew.slice(tempIdx + attachPrefix.length);
      if (rel && !rel.includes("/")) {
        const fromKey = keyFromBase(home.baseKey, attachPrefix + rel);
        const head = await c.env.FILES.head(fromKey);
        if (head) {
          const fileName = rel.split("/").pop() || rel;
          const toKey = keyFromBase(home.baseKey, storePath + fileName);
          const srcObj = await c.env.FILES.get(fromKey);
          if (srcObj) {
            await c.env.FILES.put(toKey, srcObj.body, { httpMetadata: { contentType: srcObj.httpMetadata?.contentType || getFileMimeType(fileName) } });
            await c.env.FILES.delete(fromKey);
            moved.push(toKey);
          }
          const newPath = `{source:home}/${storePath}${fileName}`;
          linkNew = newPath;
        }
      }
    }
    if (linkNew !== img.src) replaceMap[img.html] = img.html.replace(img.src, linkNew);
  }
  let contentNew = content;
  for (const [from, to] of Object.entries(replaceMap)) contentNew = contentNew.split(from).join(to);
  return { contentNew, moved };
}

function userOf(c: Context): AuthUser {
  return c.get("currentUser");
}

// 001 attachment.commentLink: 解析评论内容图片并关联
explorerAttachmentApi.all("/attachment/commentLink", async (c) => {
  const id = parseInt(String((await c.req.parseBody().catch(() => ({})) as any)?.id ?? c.req.query("id") ?? "0"), 10);
  if (!id) return c.json({ code: false, data: "id required" });
  const rows = await c.env.DB.prepare("SELECT * FROM comment WHERE commentID = ?").bind(id).all();
  const data = (rows.results as any[])[0];
  if (!data) return c.json({ code: true, data: null });
  const r = await attachLinkTarget(c, id, data.content || "", "comment");
  if (r.contentNew !== (data.content || "")) {
    await c.env.DB.prepare("UPDATE comment SET content = ? WHERE commentID = ?").bind(r.contentNew, id).run();
  }
  for (const key of r.moved) {
    await c.env.DB.prepare("INSERT INTO comment_meta (commentID, key, value, createTime) VALUES (?, 'attachment_comment', ?, ?)").bind(id, key, Math.floor(Date.now() / 1000)).run();
  }
  return c.json({ code: true, data: true });
});

// 001 attachment.commentClear: 删除评论关联附件
explorerAttachmentApi.all("/attachment/commentClear", async (c) => {
  const id = parseInt(String((await c.req.parseBody().catch(() => ({})) as any)?.id ?? c.req.query("id") ?? "0"), 10);
  await attachClearTarget(c, id, "comment");
  return c.json({ code: true, data: true });
});

// 001 attachment.noticeLink: 解析公告内容图片并关联
explorerAttachmentApi.all("/attachment/noticeLink", async (c) => {
  const id = parseInt(String((await c.req.parseBody().catch(() => ({})) as any)?.id ?? c.req.query("id") ?? "0"), 10);
  if (!id) return c.json({ code: false, data: "id required" });
  const rows = await c.env.DB.prepare("SELECT * FROM notice WHERE id = ?").bind(id).all();
  const data = (rows.results as any[])[0];
  if (!data) return c.json({ code: true, data: null });
  const r = await attachLinkTarget(c, id, data.content || "", "notice");
  if (r.contentNew !== (data.content || "")) {
    await c.env.DB.prepare("UPDATE notice SET content = ? WHERE id = ?").bind(r.contentNew, id).run();
  }
  for (const key of r.moved) {
    await c.env.DB.prepare("INSERT INTO comment_meta (commentID, key, value, createTime) VALUES (?, 'attachment_notice', ?, ?)").bind(id, key, Math.floor(Date.now() / 1000)).run();
  }
  return c.json({ code: true, data: true });
});

// 001 attachment.noticeClear: 删除公告关联附件
explorerAttachmentApi.all("/attachment/noticeClear", async (c) => {
  const id = parseInt(String((await c.req.parseBody().catch(() => ({})) as any)?.id ?? c.req.query("id") ?? "0"), 10);
  await attachClearTarget(c, id, "notice");
  return c.json({ code: true, data: true });
});

async function attachClearTarget(c: Context, id: number, targetType: string): Promise<void> {
  const metaKey = "attachment_" + targetType;
  const user = userOf(c);
  const homeRes = await attachResolveHome(c, user);
  const rows = await c.env.DB.prepare("SELECT value FROM comment_meta WHERE key = ? AND value IN (SELECT value FROM comment_meta WHERE key = ? AND commentID = ?)").bind(metaKey, metaKey, id).all();
  for (const row of rows.results as any[]) {
    const key = row.value as string;
    if (homeRes.ok && key.startsWith(keyFromBase(homeRes.source.baseKey, "/"))) {
      await c.env.FILES.delete(key).catch(() => {});
    }
    await c.env.DB.prepare("DELETE FROM comment_meta WHERE key = ? AND value = ?").bind(metaKey, key).run();
  }
}


export { explorerAttachmentApi };
