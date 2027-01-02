/**
 * Explorer 文件系统公共辅助: 供 explorer-api 与拆分后的 explorer 子路由共用。
 */
import JSZip from "jszip";
import type { AuthUser } from "./auth";
import { keyFromBase, listAllFiles } from "./r2";
import { getSetting } from "./db";
import { mcryptEncode } from "./mcrypt";
import { getAppHost } from "./user-system";
import { requireSourceAuth } from "./explorer-space";
import { AUTH_VIEW } from "./source-auth";
import { safeZipEntryName, zipDecodeFileName } from "./zip-path";
import type { ZipCentralRangeResult } from "./zip-central";
import { ioClientOf } from "./io";
import { pathSourceID, userSource } from "./source";
import { resolveFileSource, toRealPath } from "./source";
import type { IoClient } from "./io";
import type { SourceRef } from "./source";
import type { AppContext } from "./types";

/** head 对象 (R2 或 io), 返回 size/contentType/lastModified; 不存在返回 null。 */
export async function headObject(c: { env: Env }, src: SourceRef, relPath: string): Promise<{ size: number; contentType: string; lastModified: string | null } | null> {
  const key = keyFromBase(src.baseKey, relPath);
  const io = ioClientOf(src);
  if (io) return io.head(key);
  const o = await c.env.FILES.head(key).catch(() => null);
  if (!o) return null;
  return { size: o.size, contentType: o.httpMetadata?.contentType || "", lastModified: o.uploaded ? o.uploaded.toISOString() : null };
}
/**
 * 将 sourceID（path 的 FNV-1a hash，前端 filesAddToTag/filesRemoveFromTag 传的是 sourceID）
 * 反查为用户空间内的真实虚拟路径。仅用于普通数字 sourceID；非数字视为 path 原样返回。
 */
export async function mapSourceIDToPaths(env: Env, user: AuthUser, ids: number[]): Promise<Map<number, string>> {
  const map = new Map<number, string>();
  if (ids.length === 0) return map;
  const wanted = new Set(ids);
  const all = await listAllFiles(env.FILES, userSource(user).baseKey).catch(() => [] as R2Object[]);
  for (const o of all) {
    const rel = o.key.slice(o.key.indexOf("/") + 1);
    const path = "{source:home}/" + rel;
    const h = pathSourceID(path);
    if (wanted.has(h)) map.set(h, path.replace(/\/+$/, ""));
  }
  return map;
}


export const fileSourceID = pathSourceID;

export async function fileHashLink(c: AppContext, path: string, downFilename = ""): Promise<string> {
  const pass = (await getSetting(c.env.DB, "systemPassword", true)) || "";
  const hash = mcryptEncode(path, pass);
  const name = path.split("/").filter(Boolean).pop() || "";
  const addParam = downFilename
    ? "&downFilename=" + encodeURIComponent(downFilename)
    : "&name=/" + encodeURIComponent(name);
  return getAppHost(c) + "index.php?explorer/share/file&hash=" + encodeURIComponent(hash) + addParam;
}

export async function streamToBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const ch of chunks) {
    out.set(ch, off);
    off += ch.byteLength;
  }
  return out;
}

export async function readObjectBytes(c: AppContext, src: SourceRef, relPath: string): Promise<Uint8Array | null> {
  const key = keyFromBase(src.baseKey, relPath);
  const io = ioClientOf(src);
  if (io) {
    const g = await io.get(key).catch(() => null);
    if (!g) return null;
    return streamToBytes(g.body);
  }
  const o = await c.env.FILES.get(key).catch(() => null);
  if (!o) return null;
  return new Uint8Array(await o.arrayBuffer());
}

export async function writeObject(c: AppContext, src: SourceRef, relPath: string, body: string | ArrayBuffer | Uint8Array, contentType?: string): Promise<boolean> {
  const key = keyFromBase(src.baseKey, relPath);
  const io = ioClientOf(src);
  if (io) {
    const r = await io.put(key, body, contentType).catch(() => ({ ok: false } as { ok: boolean }));
    return !!r.ok;
  }
  await c.env.FILES.put(key, body, contentType ? { httpMetadata: { contentType } } : undefined);
  return true;
}

export function kodFileType(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() || "";
  const doc = "txt,md,pdf,ofd,doc,docx,xls,xlsx,ppt,pptx,xps,pps,ppsx,ods,odt,odp,docm,dot,dotm,xlsb,xlsm,mht,djvu,wps,dpt,csv,et,ett,pages,numbers,key,dotx,vsd,vsdx,mpp".split(",");
  const image = "jpg,jpeg,png,gif,bmp,ico,svg,webp,tif,tiff,cdr,svgz,xbm,eps,pjepg,heic,raw,psd,ai".split(",");
  const music = "mp3,wav,wma,m4a,ogg,omf,amr,aa3,flac,aac,cda,aif,aiff,mid,ra,ape".split(",");
  const movie = "mp4,flv,rm,rmvb,avi,mkv,mov,f4v,mpeg,mpg,vob,wmv,ogv,webm,3gp,mts,m2ts,m4v,mpe,3g2,asf,dat,asx,wvx,mpa".split(",");
  const zip = "zip,gz,rar,iso,tar,7z,ar,bz,bz2,xz,arj".split(",");
  if (image.includes(ext)) return "image";
  if (doc.includes(ext)) return "doc";
  if (music.includes(ext)) return "music";
  if (movie.includes(ext)) return "movie";
  if (zip.includes(ext)) return "zip";
  return "others";
}

export function displayPath(virtualPath: string): string {
  if (virtualPath.startsWith("{source:home}")) {
    return virtualPath.replace("{source:home}", "个人空间");
  }
  return virtualPath;
}

export async function uploadInfoJson(c: AppContext, virtualDir: string, fileName: string, size: number, fileInfo: string): Promise<string | Record<string, unknown>> {
  const fullPath = virtualDir + fileName;
  if (fileInfo === "1") {
    return {
      name: fileName,
      size,
      path: fullPath,
      pathDisplay: displayPath(fullPath),
      ext: fileName.includes(".") ? fileName.split(".").pop()!.toLowerCase() : "",
      createTime: Math.floor(Date.now() / 1000),
      downloadPath: await fileHashLink(c, fullPath),
    };
  }
  return fullPath;
}

export async function listAllKeys(bucket: R2Bucket, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix, cursor, limit: 1000 });
    for (const o of listed.objects) keys.push(o.key);
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  return keys;
}

/** 按序流式拼接多个 R2 对象的 body 写入目标 key。
 *  R2 put 要求 body 是已知长度的流, 用 FixedLengthStream 包装合并流,
 *  规避 multipart 每 part 最小 5MiB 的限制(前端默认分片仅 2MB)。 */
export async function mergeChunks(bucket: R2Bucket, keys: string[], size: number, key: string, metadata: R2PutOptions): Promise<void> {
  const fixed = new FixedLengthStream(size);
  const writePromise = (async () => {
    const writer = fixed.writable.getWriter();
    try {
      for (const k of keys) {
        const obj = await bucket.get(k);
        if (!obj) throw new Error(`missing chunk: ${k}`);
        const reader = obj.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            await writer.write(value);
          }
        } finally {
          reader.releaseLock();
        }
      }
      await writer.close();
    } catch (err) {
      await writer.abort(err).catch(() => {});
      throw err;
    }
  })();

  try {
    await bucket.put(key, fixed.readable, metadata);
  } catch (err) {
    await writePromise.catch(() => {});
    throw err;
  }
  await writePromise;
}

/** Decode a base64 string into a UTF-8 string (Worker-safe, no Buffer). */
export function decodeBase64(s: string): string {
  const binary = atob(s);
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}
export async function readZipInnerEntry(c: AppContext, user: any, zipPath: string, indexArray: number[]): Promise<{ name: string; content: ArrayBuffer } | null> {
  const src = await resolveFileSource(c.env, user, zipPath);
  if (!src.ok) return null;
  const zAuth = await requireSourceAuth(c.env, user, src.source, AUTH_VIEW, undefined, undefined, src.relPath);
  if (!zAuth.ok) return null;
  const bytes = await readObjectBytes(c, src.source, src.relPath);
  if (!bytes) return null;
  const zip = await JSZip.loadAsync(bytes, { decodeFileName: zipDecodeFileName });
  const entries = Object.values(zip.files);
  const last = indexArray[indexArray.length - 1];
  const entry = entries[last];
  if (!entry || entry.dir) return null;
  const entryBytes = await entry.async("uint8array").catch(() => null);
  if (!entryBytes) return null;
  const content = new ArrayBuffer(entryBytes.byteLength);
  new Uint8Array(content).set(entryBytes);
  return { name: safeZipEntryName(entry.name), content };
}


export function normDirPath(p: string): string {
  return toRealPath(p);
}

export function uploadPathAllowReplace(p: string): string {
  const notAllow = ["\\", ":", "*", "?", "\"", "<", ">", "|", "\r", "\n"];
  let out = "";
  for (const ch of p) out += notAllow.includes(ch) ? "_" : ch;
  return out;
}

export function externalIoOf(source: SourceRef): IoClient | null {
  return ioClientOf(source);
}

async function uniqueNameBy(name: string, exists: (fullName: string) => Promise<boolean>): Promise<string> {
  const isFolder = name.endsWith("/");
  const clean = isFolder ? name.slice(0, -1) : name;
  let candidate = clean;
  let i = 1;
  for (;;) {
    const full = candidate + (isFolder ? "/" : "");
    if (!(await exists(full))) return full;
    candidate = isFolder ? `${clean}_${i}` : renameWithExt(clean, i);
    i++;
  }
}

export async function uniqueNameInDir(bucket: R2Bucket, baseKey: string, destDir: string, name: string): Promise<string> {
  return uniqueNameBy(name, async (full) => !!(await bucket.head(keyFromBase(baseKey, destDir + full)).catch(() => null)));
}

export async function uniqueNameInDirSrc(c: AppContext, src: SourceRef, destDir: string, name: string): Promise<string> {
  return uniqueNameBy(name, async (full) => !!(await headObject(c, src, destDir + full)));
}

export function renameWithExt(name: string, i: number): string {
  const dot = name.lastIndexOf(".");
  if (dot > 0) return name.slice(0, dot) + "_" + i + name.slice(dot);
  return name + "_" + i;
}


export async function readObjectRangeWithTotal(c: AppContext, src: SourceRef, relPath: string, start: number, endInclusive: number, knownTotal?: number | null): Promise<ZipCentralRangeResult> {
  const key = keyFromBase(src.baseKey, relPath);
  const io = ioClientOf(src);
  if (io) {
    const g = await io.get(key, { range: [start, endInclusive] }).catch(() => null);
    if (!g) return { bytes: null, totalSize: null };
    return { bytes: await streamToBytes(g.body), totalSize: g.totalSize ?? null };
  }
  // 调用方已 head 过时直接复用 total, 避免同一 key 再打一次 R2 HEAD (视频拖动每次都触发)
  let total = knownTotal ?? null;
  if (total === null) {
    const o = await c.env.FILES.head(key).catch(() => null);
    if (!o) return { bytes: null, totalSize: null };
    total = o.size;
  }
  const r = await c.env.FILES.get(key, { range: { offset: start, length: endInclusive - start + 1 } }).catch(() => null);
  if (!r) return { bytes: null, totalSize: null };
  return { bytes: new Uint8Array(await r.arrayBuffer()), totalSize: total };
}

export function toR2LikeObject(key: string, size: number, contentType?: string): R2Object {
  return {
    key,
    size,
    uploaded: new Date(),
    httpMetadata: { contentType: contentType || "" } as R2HTTPMetadata,
    customMetadata: {} as Record<string, string>,
    version: "",
    checksums: {} as R2Checksums,
    httpEtag: "",
    etag: "",
    storageClass: "STANDARD" as const,
    writeHttpMetadata(_headers: Headers) {},
  } as unknown as R2Object;
}

export function parseDataArr(dataArr: any): { path: string; name?: string; type?: string }[] {
  let arr = dataArr;
  if (typeof arr === "string") {
    try {
      arr = JSON.parse(arr);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(arr)) return [];
  const out: { path: string; name?: string; type?: string }[] = [];
  for (const it of arr) {
    if (typeof it === "string" && it) out.push({ path: it });
    else if (it && typeof it.path === "string" && it.path) out.push({ path: it.path, name: it.name, type: it.type });
  }
  return out;
}
