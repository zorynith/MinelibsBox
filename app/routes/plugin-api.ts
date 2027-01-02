/**
 * Plugin routes: middleware + catch-all dispatch (helpers/renderers in lib/plugin-core.ts).
 */
/**
 * Plugin API - renders plugin viewer pages (pdfjs / officeViewer).
 *
 * The 003 SPA registers a plugin via core.openFile('{{pluginApi}}', ...) which
 * builds `/index.php?plugin/{name}/&path=..&name=..&ext=..`. The worker rewrite
 * turns that into `/api/plugin/{name}/`, so we render the viewer HTML here.
 *
 * Both viewers fetch the raw file through the authenticated `explorer/index/fileOut`
 * endpoint (same origin, session cookie), so the rendered page just needs the
 * file URL, file name and the correct static asset base paths.
 */
import { sha256Hex } from "../lib/hash";
import { STATIC_VERSION } from "../lib/version";
import { Hono } from "hono";
import JSZip from "jszip";
import { authRequired } from "../lib/auth";
import type { AuthUser } from "../lib/auth";
import { getAppHost, getStaticHost } from "../lib/user-system";
import { detectLang, loadLangPack } from "../lib/i18n-lang";
import { t } from "../lib/i18n";
import { defaultPluginConfig, loadPluginLang, resolvePluginPackage } from "../lib/plugins";
import { getFileMimeType, getUserFileKey, keyFromBase } from "../lib/r2";
import { getShareByHash, resolveShareStorage } from "../lib/share";
import { getPluginMeta, getUserById, setPluginConfig, getAllUserOptions, deleteUserOption } from "../lib/db";
import { AUTO_VIEWER_CAD_FONTS } from "../lib/autoviewer-fonts";
import { md5, hmacMd5 } from "../lib/mcrypt";
import { resolveFileSource } from "../lib/source";
import type { SourceRef } from "../lib/source";
import { AUTH_DOWNLOAD, AUTH_EDIT, AUTH_VIEW, getGroupAuthValue, getPersonalAuthValue, hasAuth } from "../lib/source-auth";
import { ioClientOf } from "../lib/io";
import type { IoClient } from "../lib/io";
import { parseShareLinkRel, joinShareRealPath } from "../lib/share-core";
import { handleAdminer } from "./adminer";
import { msgWarningTableHandler, msgWarningActionHandler, msgWarningNoticeHandler, msgWarningAutoTaskHandler, msgWarningTaskInfoHandler, msgWarningMessageHandler, msgWarningSendTypeHandler } from "../lib/msg-warning";
import { HTML_HEADERS, OFFICE_APP_ASSETS, OFFICE_APP_MAP, OFFICE_DOC_TYPES, authUserById, b64Decode, b64Encode, b64urlBytes, b64urlText, bishengFilePostHandler, bishengSaveHandler, checkOnlyOfficeToken, drawioSaveHandler, ensureFileViewApiKey, epubAttr, epubJoinPath, epubReaderCoverHandler, epubZipFile, errorPage, extractEpubCover, fileOutRel, fileOutUrl, fileStreamResponse, fileViewLinkOut, fileViewSaveUrl, htmlEscape, isDomainHost, isMobileUA, jsDoubleEscape, jsEscape, loadTemplate, officeAppAssets, officeDocType, officeEditorOpt, officeFileTypeAlias, officeViewerAllowExt, officeViewerIndex, officeViewerLng, onlyOfficeApiKey, onlyOfficeApiServer, onlyOfficeFileHandler, onlyOfficeJwt, onlyOfficeSaveHandler, onlyOfficeToken, photopeaSaveHandler, pluginFileInfo, readFileText, readShareFileBytesForCover, realPathOf, renderAutoViewer, renderBisheng, renderDrawio, renderEmlViewer, renderEpubReader, renderKodApp, renderOfficeLive, renderOfficeViewer, renderOnlyOffice, renderPdfjs, renderPhotopea, renderSimpleClock, renderWebodf, replaceAll, resolveFileKey, s3ConfigOf, shareFileKeyOf, sourceAuthOf, streamFileByToken } from "../lib/plugin-core";
import type { Vars } from "../lib/plugin-core";
import { YZ_OFFICE_CONVERT, YZ_OFFICE_TTL, YZ_OFFICE_UPLOAD, pluginCacheDel, pluginCacheGet, pluginCacheSet, readFileBytes, renderYzOffice, yzOfficeConvert, yzOfficeGetFileHandler, yzOfficeNewTask, yzOfficeRestartHandler, yzOfficeRunTask, yzOfficeTaskHandler, yzOfficeTaskKey, yzOfficeUpload } from "../lib/plugin-cloud";
import { FILETHUMB_WEB_EXTS, LIBREOFFICE_LIMIT, OAUTH_BIND_TYPES, PLUGIN_CANONICAL_NAMES, STORE_IMPORT_LIMIT, WORKER_MEDIA_LIMIT, checkPageHtml, fileThumbCheckHandler, fileThumbCoverHandler, fileThumbVideoPreviewHandler, fileThumbVideoSmallHandler, normalizePluginName, oauthBindHandler, oauthCallbackHandler, officeViewerLibreOfficeCheckHandler, onlyOfficeCheckHandler, pluginHandler, storeImportCheckHandler, storeImportFileHashSetHandler, storeImportLogGetHandler, storeImportStartHandler, webdavAuthEchoHandler, webdavDownloadHandler } from "../lib/plugin-tools";

const pluginApi = new Hono<{ Bindings: Env; Variables: Vars }>();

pluginApi.use("*", async (c, next) => {
  const pathname = new URL(c.req.url).pathname;
  const segs = pathname.split("/").filter(Boolean);
  const pname = segs[segs.length - 2];
  const pact = segs[segs.length - 1];
  if (pname === "OnlyOffice" && (pact === "file" || pact === "save")) return next();
  // 通用匿名文件流端点(001 filePathLinkOut): 外部服务/前端无会话 cookie, 用 fileView apiKey 签名
  if (pact === "fileOut") return next();
  // Photopea 只读模式(分享 guest)的 saveImg 探活回调: 无 cookie, 应放行让 handler 返回 Unwritable;
  // 可写模式: static 域 iframe 无会话 cookie, 用 fileView token 签名认证
  if (pname === "Photopea" && pact === "saveImg" && (c.req.query("unwritable") || c.req.query("token"))) return next();
  // oauth 第三方登录回调: 第三方服务重定向回来无会话 cookie, 放行让前端 index.html 处理
  if (pname === "oauth" && pact === "callback") return next();
  const rawPath = c.req.query("path") || "";
  if (rawPath.indexOf("{shareItemLink:") === 0) return next();
  return authRequired(c, next);
});

pluginApi.all("/:name", (c) => pluginHandler(c));

pluginApi.all("/:name/", (c) => pluginHandler(c));

pluginApi.all("/:name/:act", (c) => pluginHandler(c));

pluginApi.all("/:name/:act/*", (c) => pluginHandler(c));

export { pluginApi };
