/**
 * Explorer API aggregator: middleware + split subrouters (list/fileops/preview/misc/attachment/history/editor/search/upload/zip).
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
import { authRequired } from "../lib/auth";
import { nowSec, toUnix } from "../lib/time";
import { explorerRoleGuard } from "./explorer-guard";

import { explorerListApi } from "./explorer-list-api";
import { explorerFileopsApi } from "./explorer-fileops-api";
import { explorerPreviewApi } from "./explorer-preview-api";

export { nowSec, toUnix };

type Vars = { currentUser: import("../lib/auth").AuthUser };
const explorerApi = new Hono<{ Bindings: Env; Variables: Vars }>();

explorerApi.use("*", explorerRoleGuard);

explorerApi.use("*", authRequired);

explorerApi.route("/", explorerListApi);
explorerApi.route("/", explorerFileopsApi);
explorerApi.route("/", explorerPreviewApi);

export { explorerApi };
