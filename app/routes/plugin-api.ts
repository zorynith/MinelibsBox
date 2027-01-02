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
import {
  msgWarningTableHandler,
  msgWarningActionHandler,
  msgWarningNoticeHandler,
  msgWarningAutoTaskHandler,
  msgWarningTaskInfoHandler,
  msgWarningMessageHandler,
  msgWarningSendTypeHandler,
} from "../lib/msg-warning";
import { htmlEscape, jsEscape, loadTemplate, replaceAll, fileOutUrl, fileOutRel, shareFileKeyOf, resolveFileKey, realPathOf, errorPage, HTML_HEADERS, officeViewerLng, OFFICE_APP_MAP, OFFICE_APP_ASSETS, officeAppAssets, pluginFileInfo, renderPdfjs, jsDoubleEscape, renderEpubReader, readShareFileBytesForCover, epubReaderCoverHandler, epubAttr, epubJoinPath, epubZipFile, extractEpubCover, officeViewerAllowExt, isDomainHost, officeViewerIndex, renderOfficeViewer, renderEmlViewer, renderSimpleClock, renderWebodf, OFFICE_DOC_TYPES, officeDocType, onlyOfficeApiServer, officeFileTypeAlias, officeEditorOpt, onlyOfficeApiKey, ensureFileViewApiKey, onlyOfficeToken, b64urlBytes, b64urlText, onlyOfficeJwt, checkOnlyOfficeToken, authUserById, s3ConfigOf, fileStreamResponse, sourceAuthOf, streamFileByToken, fileViewLinkOut, fileViewSaveUrl, onlyOfficeFileHandler, onlyOfficeSaveHandler, isMobileUA, renderOnlyOffice, readFileText, renderAutoViewer, renderKodApp, renderDrawio, drawioSaveHandler, renderPhotopea, photopeaSaveHandler, b64Encode, b64Decode, renderBisheng, bishengFilePostHandler, bishengSaveHandler, renderOfficeLive, YZ_OFFICE_UPLOAD, YZ_OFFICE_CONVERT, YZ_OFFICE_TTL, pluginCacheGet, pluginCacheSet, pluginCacheDel, yzOfficeTaskKey, readFileBytes, yzOfficeUpload, yzOfficeConvert, yzOfficeNewTask, yzOfficeRunTask, renderYzOffice, yzOfficeTaskHandler, yzOfficeRestartHandler, yzOfficeGetFileHandler, FILETHUMB_WEB_EXTS, fileThumbCoverHandler, fileThumbVideoSmallHandler, oauthCallbackHandler, checkPageHtml, WORKER_MEDIA_LIMIT, fileThumbCheckHandler, fileThumbVideoPreviewHandler, OAUTH_BIND_TYPES, oauthBindHandler, STORE_IMPORT_LIMIT, storeImportCheckHandler, storeImportStartHandler, storeImportLogGetHandler, storeImportFileHashSetHandler, LIBREOFFICE_LIMIT, officeViewerLibreOfficeCheckHandler, onlyOfficeCheckHandler, webdavDownloadHandler, webdavAuthEchoHandler, PLUGIN_CANONICAL_NAMES, normalizePluginName, pluginHandler } from "../lib/plugin-core";
import type { Vars } from "../lib/plugin-core";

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
