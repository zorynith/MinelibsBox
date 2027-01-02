/**
 * Share 剪贴板、条目复制移动与打包辅助。
 */
import type { AuthUser } from "../lib/auth";
import { addAuditLog } from "../lib/db";
import type { SourceRef } from "../lib/source";
import { nowSec, toUnix } from "../lib/time";
import type { ShareRow } from "../lib/share";
import { shareLinkRoot } from "../lib/share";
import { L, joinShareRealPath, parseShareLinkRel, shareHeadOf, shareJoinRel, shareListDir, shareStorageKey } from "./share-core";
import type { AppContext, InitResult } from "./share-core";

export async function deleteR2Directory(bucket: R2Bucket, prefix: string): Promise<void> {
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix, cursor });
    const keys = listed.objects.map((o) => o.key);
    if (keys.length > 0) await Promise.all(keys.map((k) => bucket.delete(k)));
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
}

export const SHARE_CLIP_COOKIE = "shareClip";

export function b64encode(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/=+$/, "");
}

export function b64decode(s: string): string {
  try {
    const padded = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
    const bin = atob(padded);
    const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return "";
  }
}

export function getShareClip(c: AppContext): { type: string; list: { path: string }[] } {
  const cookie = c.req.header("Cookie") || "";
  const m = cookie.match(/(?:^|;\s*)shareClip=([^;]+)/);
  if (!m) return { type: "", list: [] };
  try {
    const j = JSON.parse(b64decode(m[1]));
    return { type: j.type || "", list: Array.isArray(j.list) ? j.list : [] };
  } catch {
    return { type: "", list: [] };
  }
}

export function setShareClip(c: AppContext, type: string, list: { path: string }[]): void {
  const val = b64encode(JSON.stringify({ type, list }));
  c.header("Set-Cookie", `${SHARE_CLIP_COOKIE}=${val}; Path=/; Max-Age=86400; SameSite=Lax`);
}

export function clearShareClip(c: AppContext): void {
  c.header("Set-Cookie", `${SHARE_CLIP_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`);
}

export function shareRelKey(owner: AuthUser, share: ShareRow, rel: string, isDir: boolean): string {
  return shareStorageKey(owner.username, joinShareRealPath(share.sourcePath, rel, isDir));
}

export async function shareDestConflict(c: AppContext, owner: AuthUser, share: ShareRow, destDirRel: string, name: string): Promise<boolean> {
  const dirClean = destDirRel.replace(/\/+$/, "");
  const rel = (dirClean ? dirClean + "/" : "") + name;
  const fileKey = shareStorageKey(owner.username, joinShareRealPath(share.sourcePath, rel, false));
  if (await c.env.FILES.head(fileKey)) return true;
  const dirKey = shareRelKey(owner, share, rel, true);
  const listed = await c.env.FILES.list({ prefix: dirKey.endsWith("/") ? dirKey : dirKey + "/", limit: 1 });
  return listed.objects.length > 0 || (listed.delimitedPrefixes || []).length > 0;
}

export async function uniqueShareName(c: AppContext, owner: AuthUser, share: ShareRow, destDirRel: string, name: string): Promise<string> {
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  let n = name;
  let i = 1;
  while (await shareDestConflict(c, owner, share, destDirRel, n)) {
    n = `${base}_${i}${ext}`;
    i++;
    if (i > 999) break;
  }
  return n;
}

export async function deleteShareEntry(c: AppContext, owner: AuthUser, share: ShareRow, rel: string): Promise<void> {
  const isDir = rel.endsWith("/");
  const key = shareRelKey(owner, share, rel, isDir);
  if (isDir) await deleteR2Directory(c.env.FILES, key.endsWith("/") ? key : key + "/");
  else await c.env.FILES.delete(key);
}

export async function copyShareEntry(c: AppContext, owner: AuthUser, share: ShareRow, srcRel: string, destDirRel: string, repeat: string): Promise<string | null> {
  const isDir = srcRel.endsWith("/");
  const name = srcRel.replace(/\/+$/, "").split("/").pop() || "";
  if (!name) return null;
  const dirClean = destDirRel.replace(/\/+$/, "");
  let finalName = name;
  if (await shareDestConflict(c, owner, share, destDirRel, name)) {
    if (repeat === "skip") return null;
    if (repeat === "replace") {
      await deleteShareEntry(c, owner, share, (dirClean ? dirClean + "/" : "") + name + (isDir ? "/" : ""));
    } else {
      finalName = await uniqueShareName(c, owner, share, destDirRel, name);
    }
  }
  const destRel = (dirClean ? dirClean + "/" : "") + finalName;
  if (srcRel.replace(/\/+$/, "") === destRel.replace(/\/+$/, "")) return null;
  const srcKey = shareRelKey(owner, share, srcRel, isDir);
  const destKey = shareRelKey(owner, share, destRel, isDir);
  if (isDir) {
    const prefix = srcKey.endsWith("/") ? srcKey : srcKey + "/";
    const dstPrefix = destKey.endsWith("/") ? destKey : destKey + "/";
    let cursor: string | undefined;
    let count = 0;
    do {
      const batch = await c.env.FILES.list({ prefix, cursor });
      for (const o of batch.objects) {
        const sub = o.key.slice(prefix.length);
        const data = await c.env.FILES.get(o.key);
        if (data) {
          await c.env.FILES.put(dstPrefix + sub, data.body, { httpMetadata: o.httpMetadata, customMetadata: o.customMetadata });
          count++;
        }
      }
      cursor = batch.truncated ? batch.cursor : undefined;
    } while (cursor);
    if (count === 0) return null;
    return destRel + "/";
  }
  const obj = await c.env.FILES.get(srcKey);
  if (!obj) return null;
  await c.env.FILES.put(destKey, obj.body, { httpMetadata: obj.httpMetadata, customMetadata: obj.customMetadata });
  return destRel;
}

export async function moveShareEntry(c: AppContext, owner: AuthUser, share: ShareRow, srcRel: string, destDirRel: string, repeat: string): Promise<string | null> {
  const destRel = await copyShareEntry(c, owner, share, srcRel, destDirRel, repeat);
  if (!destRel) return null;
  await deleteShareEntry(c, owner, share, srcRel);
  return destRel;
}

export async function runSharePaste(
  c: AppContext,
  init: Extract<InitResult, { ok: true }>,
  params: Record<string, any>,
  copyType: "copy" | "cute",
  list: { path: string }[]
): Promise<Response> {
  const { share, owner } = init;
  const targetRel = parseShareLinkRel(share, typeof params.path === "string" ? params.path : "");
  if (targetRel === null) return c.json({ code: false, data: L.noPermission });
  if (list.length === 0) return c.json({ code: false, data: "剪贴板为空" });

  const repeat = typeof params.fileRepeat === "string" && params.fileRepeat ? params.fileRepeat : "rename";
  const out: string[] = [];
  for (const it of list) {
    const srcRel = parseShareLinkRel(share, it.path);
    if (!srcRel) continue;
    const r = copyType === "cute"
      ? await moveShareEntry(c, owner, share, srcRel, targetRel, repeat)
      : await copyShareEntry(c, owner, share, srcRel, targetRel, repeat);
    if (r) out.push(shareLinkRoot(share.shareHash) + r);
  }
  await addAuditLog(c.env.DB, copyType === "cute" ? "shareMove" : "shareCopy", owner.id, share.sourcePath, null, null, `to:${targetRel}`);
  if (out.length === 0) return c.json({ code: false, data: L.error });
  return c.json({ code: 1, data: copyType === "cute" ? "移动成功" : "复制成功", info: out });
}

export async function shareZipCollect(
  c: AppContext,
  owner: AuthUser,
  share: ShareRow,
  source: { type: "folder" | "file"; name: string; realPath: string },
  storage: { source: SourceRef | null; relPath: string },
  rel: string,
  zipName: string,
  out: Record<string, unknown>[]
): Promise<void> {
  const isFolder = rel.endsWith("/") || (rel === "" && source.type === "folder");
  const now = nowSec();
  if (!isFolder) {
    const fullRel = shareJoinRel(storage.relPath, rel);
    const head = await shareHeadOf(c.env, owner, storage.source, fullRel);
    out.push({
      path: zipName,
      folder: false,
      filePath: shareLinkRoot(share.shareHash) + rel,
      size: head?.size ?? 0,
      modifyTime: toUnix(head?.lastModified),
    });
    return;
  }
  out.push({ path: zipName, folder: true, modifyTime: now });
  const fullDir = shareJoinRel(storage.relPath, rel, true);
  const list = await shareListDir(c.env, owner, storage.source, fullDir);
  if (!list) return;
  const baseRel = rel.replace(/\/+$/, "");
  for (const f of list.folders) {
    const n = f.name;
    if (!n || n.startsWith(".")) continue;
    const zipBase = zipName.replace(/\/+$/, "");
    await shareZipCollect(c, owner, share, source, storage, (baseRel ? baseRel + "/" : "") + n + "/", zipBase + "/" + n + "/", out);
  }
  for (const f of list.files) {
    const n = f.name;
    if (n === ".keep" || n.startsWith(".")) continue;
    const zipBase = zipName.replace(/\/+$/, "");
    out.push({
      path: zipBase + "/" + n,
      folder: false,
      filePath: shareLinkRoot(share.shareHash) + (baseRel ? baseRel + "/" : "") + n,
      size: f.size,
      modifyTime: toUnix(f.uploaded),
    });
  }
}
