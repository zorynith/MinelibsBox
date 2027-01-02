/**
 * Explorer 文本编辑路由 (editor/*)，从 explorer-api.ts 拆出。
 */
import { Hono } from "hono";
import { authRequired } from "../lib/auth";
import { resolveFileSource } from "../lib/source";
import { checkAllowPassword, parentVirtualDir } from "../lib/folder-password";
import { requireSourceAuth, invalidateSpaceUsageByBase } from "../lib/explorer-space";
import { AUTH_VIEW, AUTH_EDIT } from "../lib/source-auth";
import { fileSourceID, displayPath, readObjectBytes, writeObject, decodeBase64, readZipInnerEntry } from "../lib/explorer-fs";
import { getSourceMeta, getSetting, setUserOption } from "../lib/db";
import { saveFileHistory } from "../lib/explorer-history";
import { decodeBytesToUtf8, encodeUtf8ToBytes } from "../lib/charset";
import { parseZipInnerPath } from "../lib/zip-path";
import { reqParams } from "../lib/http";
import { nowSec } from "../lib/time";
import { addAuditLog } from "../lib/db";
import { rootDisabledActions } from "../lib/explorer-space";
import { explorerRoleGuard } from "./explorer-guard";

type AppContext = any;
type Vars = { currentUser: import("../lib/auth").AuthUser };
const explorerEditorApi = new Hono<{ Bindings: Env; Variables: Vars }>();
explorerEditorApi.use("*", explorerRoleGuard);
explorerEditorApi.use("*", authRequired);

// ============ editor ============

// editor/fileGet - read file content for text editor
async function editorFileGetHandler(c: AppContext) {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = typeof params.path === "string" ? params.path : "";
  const pathUrl = typeof params.pathUrl === "string" ? params.pathUrl : "";
  if (!path) {
    if (pathUrl) return c.json({ code: false, data: "common.pathNotExists" });
    return c.json({ code: false, data: "参数错误" });
  }

  // zip 预览面板内条目: path 是完整 unzipList URL 串
  const zipInner = parseZipInnerPath(path);
  if (zipInner) {
    const r = await readZipInnerEntry(c, user, zipInner.zipPath, zipInner.indexArray);
    if (!r) return c.json({ code: false, data: "common.pathNotExists" });
    const name = zipInner.name || r.name;
    const { content, charset } = decodeBytesToUtf8(new Uint8Array(r.content), params.charset);
    return c.json({
      code: true,
      data: {
        name,
        path,
        pathDisplay: name,
        ext: name.includes(".") ? name.split(".").pop()!.toLowerCase() : "",
        size: r.content.byteLength,
        charset,
        base64: "0",
        pageInfo: { page: 1, pageNum: 1, pageTotal: 1 },
        content,
      },
    });
  }

  const src = await resolveFileSource(c.env, user, path);
  if (!src.ok) return c.json({ code: false, data: src.error });
  // 001 listPassword::authCheck: 上层加密文件夹未通过校验时禁止读取
  const getPass = await checkAllowPassword(c.env, user, src.source, parentVirtualDir(path), typeof params.folderPassword === "string" ? params.folderPassword : "");
  if (getPass) return c.json({ code: false, data: "explorer.folderPass.tips" });
  // 001 auth: 读取文件需 view 权限 (含文档单独权限覆盖)
  const getAuth = await requireSourceAuth(c.env, user, src.source, AUTH_VIEW, "common.noPermission", fileSourceID(path), src.relPath);
  if (!getAuth.ok) return c.json({ code: false, data: getAuth.error });
  const bytes = await readObjectBytes(c, src.source, src.relPath);
  if (!bytes) return c.json({ code: false, data: "common.pathNotExists" });

  const name = path.split("/").filter(Boolean).pop() || path;
  const { content, charset } = decodeBytesToUtf8(bytes, params.charset);
  return c.json({
    code: true,
    data: {
      name,
      path,
      pathDisplay: displayPath(path),
      ext: name.includes(".") ? name.split(".").pop()!.toLowerCase() : "",
      size: bytes.byteLength,
      charset,
      base64: "0",
      pageInfo: { page: 1, pageNum: 1, pageTotal: 1 },
      content,
    },
  });
}

explorerEditorApi.all("/editor/fileGet", editorFileGetHandler);
// fileGetMake - 001 内部复用 fileGet; pathUrl(压缩包内文件/url只读) 走同一读取逻辑
explorerEditorApi.all("/editor/fileGetMake", editorFileGetHandler);

// editor/fileSave - save text editor content
explorerEditorApi.all("/editor/fileSave", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const path = typeof params.path === "string" ? params.path : "";
  if (!path) return c.json({ code: false, data: "参数错误" });

  let content = typeof params.content === "string" ? params.content : "";
  if (params.base64 === "1") {
    content = decodeBase64(content);
  }
  const src = await resolveFileSource(c.env, user, path);
  if (!src.ok) return c.json({ code: false, data: src.error });
  if (rootDisabledActions(src.source, src.relPath, "fileSave")) {
    return c.json({ code: false, data: "explorer.pathNotSupport" });
  }
  // 001 listPassword::authCheck: 上层加密文件夹未通过校验时禁止保存
  const savePass = await checkAllowPassword(c.env, user, src.source, parentVirtualDir(path), typeof params.folderPassword === "string" ? params.folderPassword : "");
  if (savePass) return c.json({ code: false, data: "explorer.folderPass.tips" });
  // 001 auth: 编辑器保存需 edit 权限 (含文档单独权限覆盖)
  const editAuth = await requireSourceAuth(c.env, user, src.source, AUTH_EDIT, "common.noPermission", fileSourceID(path), src.relPath);
  if (!editAuth.ok) return c.json({ code: false, data: editAuth.error });
  // 001 编辑锁拦截: 文件被他人锁定且未超时 (fileEditLockTimeout) 时禁止保存
  {
    const lockMeta = await getSourceMeta(c.env.DB, fileSourceID(path));
    const lockVal = String(lockMeta.systemLock ?? "");
    if (lockVal && lockVal !== "0" && lockVal !== String(user.id)) {
      const lockAt = parseInt(String(lockMeta.systemLockTime ?? "0"), 10) || 0;
      const ttlRaw = parseInt(String((await getSetting(c.env.DB, "fileEditLockTimeout")) ?? ""), 10);
      const timeout = Number.isFinite(ttlRaw) && ttlRaw > 0 ? ttlRaw : 1200;
      if (!(lockAt > 0 && nowSec() - lockAt > timeout)) {
        return c.json({ code: false, data: "explorer.fileLockError" });
      }
    }
  }
  // 001 IO::setContent: 保存前把旧内容写入历史版本
  await saveFileHistory(c, src.source, src.relPath, path, user.id);
  // 001 editor/fileSave: $charset = $charsetSave ? $charsetSave : $charset; 再转回目标编码写入
  const saveCharset = typeof params.charsetSave === "string" && params.charsetSave
    ? params.charsetSave
    : (typeof params.charset === "string" ? params.charset : "");
  const saveBytes = encodeUtf8ToBytes(content, saveCharset);
  const okWrite = await writeObject(c, src.source, src.relPath, saveBytes, "text/plain; charset=utf-8");
  if (!okWrite) return c.json({ code: false, data: "保存失败" });
  await addAuditLog(c.env.DB, "editorSave", user.id, path, null, null, null);
  invalidateSpaceUsageByBase(src.source.baseKey);
  return c.json({ code: true, data: "ok" });
});

// editorConfig - save editor setting (single key/value, mirrored to user_option type='editor')
explorerEditorApi.all("/editor/setConfig", async (c) => {
  const user = c.get("currentUser");
  const params = await reqParams(c);
  const key = typeof params.key === "string" ? params.key.trim() : "";
  if (!key) return c.json({ code: false, data: "参数错误" });
  const value = params.value !== undefined ? String(params.value) : "";
  await setUserOption(c.env.DB, user.id, key, value, "editor");
  return c.json({ code: true, data: "ok" });
});


export { explorerEditorApi };
