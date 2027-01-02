/**
 * Share ZIP 内浏览与解压列表辅助。
 */
import type { AuthUser } from "../lib/auth";
import JSZip from "jszip";
import { readZipCentralDirectory } from "../lib/zip-central";
import type { ZipCentralRangeResult } from "../lib/zip-central";
import { safeZipEntryName, zipDecodeFileName, parseZipInnerPath } from "../lib/zip-path";
import { reqParams } from "../lib/http";
import { ioClientOf } from "../lib/io";
import type { ShareRow } from "../lib/share";
import type { SourceRef } from "../lib/source";
import type { AppContext } from "./types";
import { shareJoinRel, shareKeyOf, parseShareLinkRel, shareStreamBytes } from "./share-storage";
import { L, initShare, authCheck } from "./share-core";

export function shareZipList(entries: Array<{ name: string; dir: boolean; size: number; mtimeSec: number }>): Record<string, unknown>[] {
  const list: Record<string, unknown>[] = [];
  for (let i = 0; i < entries.length; i++) {
    const en = entries[i];
    const filename = safeZipEntryName(en.name);
    if (!filename) continue;
    list.push({
      filename,
      stored_filename: filename,
      folder: en.dir,
      index: i,
      mtime: en.mtimeSec,
      size: en.size,
    });
  }
  return list;
}

export async function shareRangeRead(c: AppContext, owner: AuthUser, source: SourceRef | null, relPath: string, start: number, endInclusive: number): Promise<ZipCentralRangeResult> {
  const key = shareKeyOf(owner, source, relPath);
  const io = source ? ioClientOf(source) : null;
  if (io) {
    const g = await io.get(key, { range: [start, endInclusive] }).catch(() => null);
    if (!g) return { bytes: null, totalSize: null };
    return { bytes: await shareStreamBytes(g.body), totalSize: g.totalSize ?? null };
  }
  const head = await c.env.FILES.head(key).catch(() => null);
  if (!head) return { bytes: null, totalSize: null };
  const r = await c.env.FILES.get(key, { range: { offset: start, length: endInclusive - start + 1 } }).catch(() => null);
  if (!r) return { bytes: null, totalSize: null };
  return { bytes: new Uint8Array(await r.arrayBuffer()), totalSize: head.size };
}

export async function shareZipObject(c: AppContext, owner: AuthUser, storage: { source: SourceRef | null; relPath: string }, rel: string): Promise<{ key: string; bytes: Uint8Array } | null> {
  const fullRel = shareJoinRel(storage.relPath, rel);
  const io = storage.source ? ioClientOf(storage.source) : null;
  const key = shareKeyOf(owner, storage.source, fullRel);
  if (io) {
    const g = await io.get(key).catch(() => null);
    if (!g) return null;
    return { key, bytes: await shareStreamBytes(g.body) };
  }
  const obj = await c.env.FILES.get(key).catch(() => null);
  if (!obj) return null;
  const bytes = await obj.arrayBuffer().catch(() => null);
  if (!bytes) return null;
  return { key, bytes: new Uint8Array(bytes) };
}

export async function shareFileGetZipInner(c: AppContext, share: ShareRow, owner: AuthUser, storage: { source: SourceRef | null; relPath: string }, rawPath: string): Promise<Response | null> {
  const zipInner = parseZipInnerPath(rawPath);
  if (!zipInner) return null;
  const rel = parseShareLinkRel(share, zipInner.zipPath);
  if (rel === null) return null;
  const zo = await shareZipObject(c, owner, storage, rel);
  if (!zo) return null;
  const zip = await JSZip.loadAsync(zo.bytes, { decodeFileName: zipDecodeFileName });
  const entries = Object.values(zip.files);
  const last = zipInner.indexArray[zipInner.indexArray.length - 1];
  const entry = entries[last];
  if (!entry || entry.dir) return null;
  const entryBytes = await entry.async("uint8array").catch(() => null);
  if (!entryBytes) return null;
  const name = zipInner.name || safeZipEntryName(entry.name);
  const content = new TextDecoder().decode(entryBytes);
  return c.json({
    code: true,
    data: {
      name,
      path: rawPath,
      pathDisplay: name,
      ext: name.includes(".") ? name.split(".").pop()!.toLowerCase() : "",
      size: entryBytes.byteLength,
      charset: "utf-8",
      base64: "0",
      pageInfo: { page: 1, pageNum: 1, pageTotal: 1 },
      content,
    },
  });
}

export async function shareUnzipListHandler(c: AppContext): Promise<Response> {
  const params = await reqParams(c);
  const init = await initShare(c, params);
  if (!init.ok) return init.response;
  const { share, owner, storage } = init;
  const errMsg = authCheck(c, share, "fileget", params);
  if (errMsg) return c.json({ code: false, data: errMsg });

  const path = typeof params.path === "string" ? params.path : "";
  const rel = parseShareLinkRel(share, path);
  if (rel === null) return c.json({ code: false, data: L.pathNotExists });
  const fullRel = shareJoinRel(storage.relPath, rel);

  // 优先只读 central directory (Range 下载, 规避全量下载慢)
  const central = await readZipCentralDirectory({
    readRange: (s, e) => shareRangeRead(c, owner, storage.source, fullRel, s, e),
  }).catch(() => null);
  if (central && central.length > 0) return c.json({ code: true, data: shareZipList(central) });

  // 回退: 全量下载 + JSZip 解析
  const zo = await shareZipObject(c, owner, storage, rel);
  if (!zo) return c.json({ code: false, data: L.pathNotExists });
  const zip = await JSZip.loadAsync(zo.bytes, { decodeFileName: zipDecodeFileName });
  const entries = Object.values(zip.files);
  const list = shareZipList(entries.map((e: any) => ({
    name: e.name,
    dir: e.dir,
    size: e.dir ? 0 : ((e._data?.uncompressedSize ?? 0)),
    mtimeSec: e.date ? Math.floor(e.date.getTime() / 1000) : 0,
  })));
  return c.json({ code: true, data: list });
}
