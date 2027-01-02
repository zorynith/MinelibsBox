/**
 * Share 存储读取与路径辅助: 分享文件流/列表/统计/路径键处理。
 */
import type { AuthUser } from "../lib/auth";
import { getUserFileKey, keyFromBase } from "../lib/r2";
import { ioClientOf } from "../lib/io";
import { md5, mcryptDecode } from "../lib/mcrypt";
import { normShareSourcePath, parsePublishPath } from "../lib/share";
import type { ShareRow } from "../lib/share";
import type { SourceRef } from "../lib/source";

export async function shareStreamBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) { chunks.push(value); total += value.byteLength; }
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const ch of chunks) { out.set(ch, off); off += ch.byteLength; }
  return out;
}

export function shareJoinRel(baseRel: string, rel: string, isDir = false): string {
  const base = baseRel.replace(/\/+$/, "");
  if (!rel) return isDir ? base + "/" : base;
  return isDir ? base + "/" + rel.replace(/\/+$/, "") + "/" : base + "/" + rel;
}

export function shareKeyOf(owner: AuthUser, source: SourceRef | null, relPath: string): string {
  if (source) return keyFromBase(source.baseKey, relPath);
  if (relPath.startsWith("__publish__/")) return relPath;
  return getUserFileKey(owner.username, relPath);
}

export async function shareHeadOf(env: Env, owner: AuthUser, source: SourceRef | null, relPath: string): Promise<{ size: number; contentType: string; lastModified: string | null } | null> {
  const key = shareKeyOf(owner, source, relPath);
  const io = source ? ioClientOf(source) : null;
  if (io) return io.head(key).catch(() => null);
  const o = await env.FILES.head(key).catch(() => null);
  if (!o) return null;
  return { size: o.size, contentType: o.httpMetadata?.contentType || "", lastModified: o.uploaded ? o.uploaded.toISOString() : null };
}

export async function shareReadBytes(env: Env, owner: AuthUser, source: SourceRef | null, relPath: string): Promise<Uint8Array | null> {
  const key = shareKeyOf(owner, source, relPath);
  const io = source ? ioClientOf(source) : null;
  if (io) {
    const g = await io.get(key).catch(() => null);
    if (!g) return null;
    return shareStreamBytes(g.body);
  }
  const o = await env.FILES.get(key).catch(() => null);
  if (!o) return null;
  return new Uint8Array(await o.arrayBuffer());
}

export async function shareListDir(env: Env, owner: AuthUser, source: SourceRef | null, relPath: string): Promise<{ folders: { name: string }[]; files: { name: string; size: number; uploaded?: string }[] } | null> {
  const key = shareKeyOf(owner, source, relPath);
  const prefix = key.endsWith("/") ? key : key + "/";
  const io = source ? ioClientOf(source) : null;
  if (io) {
    const listed = await io.list(prefix).catch(() => null);
    if (!listed) return null;
    const folders = listed.folders.map((k) => ({ name: k.split("/").filter(Boolean).pop() || k }));
    // 过滤目录占位对象自身 (key 恰等于 prefix), 对齐 explorer list/path 的处理
    const files = listed.files
      .filter((f) => f.key !== prefix && f.key !== prefix.replace(/\/$/, ""))
      .map((f) => ({ name: f.key.split("/").pop() || f.key, size: f.size }));
    return { folders, files };
  }
  const listed = await env.FILES.list({ prefix, delimiter: "/" });
  const folders = (listed.delimitedPrefixes || []).map((p) => ({ name: p.split("/").filter(Boolean).pop() || p }));
  const files = listed.objects.filter((o) => o.key !== prefix).map((o) => ({ name: o.key.split("/").pop() || o.key, size: o.size, uploaded: o.uploaded ? o.uploaded.toISOString() : undefined }));
  return { folders, files };
}

export async function shareFolderStats(env: Env, owner: AuthUser, source: SourceRef | null, relPath: string, depth = 0): Promise<{ files: number; bytes: number }> {
  if (depth > 100) return { files: 0, bytes: 0 };
  const dir = relPath.endsWith("/") ? relPath : relPath + "/";
  const list = await shareListDir(env, owner, source, dir);
  if (!list) return { files: 0, bytes: 0 };
  let files = 0;
  let bytes = 0;
  for (const f of list.files) {
    files += 1;
    bytes += f.size || 0;
  }
  for (const sub of list.folders) {
    const st = await shareFolderStats(env, owner, source, dir + sub.name + "/", depth + 1);
    files += st.files;
    bytes += st.bytes;
  }
  return { files, bytes };
}

export function shareStorageKey(username: string, realPath: string): string {
  const pub = parsePublishPath(realPath);
  if (pub) {
    const rest = realPath.slice(realPath.indexOf("}") + 1).replace(/^\/+/, "");
    return pub.key + (rest ? "/" + rest : "");
  }
  return getUserFileKey(username, realPath);
}

/** 分享路径归一化: 去掉 source 前缀并规范斜杠; 非 source 路径统一回落根目录。 */
export function shareToRealPath(p: string): string {
  let s = (p || "/").replace(/\\/g, "/").replace(/\/+/g, "/");
  const src = s.match(/^\{source:(home|\d+)\}(.*)$/);
  if (src) s = src[2].replace(/^\/+/, "") || "/";
  if (s.startsWith("{")) return "/";
  if (!s.startsWith("/")) s = "/" + s;
  return s;
}

export function parseShareLinkRel(share: ShareRow, path: string): string | null {
  const prefix = `{shareItemLink:${share.shareHash}}`;
  if (typeof path !== "string" || !path.startsWith(prefix)) return null;
  return path.slice(prefix.length).replace(/^\/+/, "");
}

export function joinShareRealPath(sourcePath: string, rel: string, isDir = false): string {
  const base = normShareSourcePath(sourcePath).replace(/\/+$/, "");
  if (!rel) return isDir ? base + "/" : base;
  return isDir ? base + "/" + rel.replace(/\/+$/, "") + "/" : base + "/" + rel;
}

export function decodeSharePassword(pwd: string): string {
  const kodID = "DEV-MB-0001";
  return mcryptDecode(pwd, md5(kodID));
}

export function maskName(name: string): string {
  if (!name) return "";
  return name.length > 3 ? name.slice(0, 3) + "***" : name;
}
