/**
 * User 领域聚合入口。
 * 所有 /user/* 子路由统一在此挂载，api.ts 仅挂载一次 /user。
 * 各子路由自带所需鉴权中间件；本文件保持纯聚合。
 */
import { Hono } from "hono";
import type { Vars } from "../lib/types";
import { userIndexApi } from "./user-index-api";
import { userViewApi } from "./user-view-api";
import { userTaskApi } from "./user-task-api";
import { accountApi } from "./user-account-api";
import { ssoApi } from "./sso-api";
import { msgApi } from "./msg-api";
import { viewImageApi } from "./view-image-api";
import { authRoleApi } from "./auth-role-api";
import { authPluginApi } from "./auth-plugin-api";

const userApi = new Hono<{ Bindings: Env; Variables: Vars }>();

userApi.route("/", userIndexApi);
userApi.route("/", userViewApi);
userApi.route("/", userTaskApi);
userApi.route("/", accountApi);
userApi.route("/", ssoApi);
userApi.route("/", msgApi);
userApi.route("/", viewImageApi);
userApi.route("/", authRoleApi);
userApi.route("/", authPluginApi);

export { userApi };
