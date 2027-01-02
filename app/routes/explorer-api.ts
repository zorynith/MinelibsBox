/**
 * Explorer 领域聚合入口。
 * 所有 /explorer/* 子路由统一在此挂载，api.ts 仅挂载一次 /explorer。
 * 各子路由自带 explorerRoleGuard + authRequired 中间件，本文件保持纯聚合。
 *
 * Frontend contract (decoded from static/app/dist):
 *  - All data requests go through `requestSend` -> `urlMake` -> `ajax`.
 *  - URL is `{API_HOST}?MOD/ST/ACT` (route only, no business params in query).
 *  - Method is POST with `application/x-www-form-urlencoded` body (jQuery default).
 *  - Scalar params are strings; object/array params (e.g. `dataArr`) are
 *    JSON-encoded strings by `requestFilterParam`.
 *  - Both the main list and the sidebar tree use `explorer/list/path`.
 *  - `fileDownload` / `fileOut` are GET links built via `urlMake` (params in query).
 */
/**
 * Explorer API - file operations for 003 SPA
 *
 * Frontend contract (decoded from static/app/dist):
 *  - All data requests go through `requestSend` -> `urlMake` -> `ajax`.
 *  - URL is `{API_HOST}?MOD/ST/ACT` (route only, no business params in query).
 *  - Method is POST with `application/x-www-form-urlencoded` body (jQuery default).
 *  - Scalar params are strings; object/array params (e.g. `dataArr`) are
 *    JSON-encoded strings by `requestFilterParam`.
 *  - Both the main list and the sidebar tree use `explorer/list/path`.
 *  - `fileDownload` / `fileOut` are GET links built via `urlMake` (params in query).
 */
import { Hono } from "hono";
import { nowSec, toUnix } from "../lib/time";
import type { Vars } from "../lib/types";
import { shareApi } from "./share-api";
import { userShareApi } from "./share-user-api";
import { publishApi } from "./publish-api";
import { tagGroupApi } from "./tag-group-api";
import { explorerListApi } from "./explorer-list-api";
import { explorerFileopsApi } from "./explorer-fileops-api";
import { explorerPreviewApi } from "./explorer-preview-api";
import { explorerMiscApi } from "./explorer-misc-api";
import { explorerAttachmentApi } from "./explorer-attachment-api";
import { explorerHistoryApi } from "./explorer-history-api";
import { explorerSearchApi } from "./explorer-search-api";
import { explorerEditorApi } from "./explorer-editor-api";
import { explorerUploadApi } from "./explorer-upload-api";
import { explorerZipApi } from "./explorer-zip-api";

export { nowSec, toUnix };

const explorerApi = new Hono<{ Bindings: Env; Variables: Vars }>();

explorerApi.route("/", shareApi);
explorerApi.route("/", userShareApi);
explorerApi.route("/", publishApi);
explorerApi.route("/", explorerListApi);
explorerApi.route("/", explorerFileopsApi);
explorerApi.route("/", explorerPreviewApi);
explorerApi.route("/", explorerMiscApi);
explorerApi.route("/", explorerAttachmentApi);
explorerApi.route("/", explorerHistoryApi);
explorerApi.route("/", explorerSearchApi);
explorerApi.route("/", explorerEditorApi);
explorerApi.route("/", explorerUploadApi);
explorerApi.route("/", explorerZipApi);
explorerApi.route("/", tagGroupApi);

export { explorerApi };
