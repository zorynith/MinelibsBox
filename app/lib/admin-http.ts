/**
 * Admin 路由统一响应构造 (带 i18n 翻译, 语义同 001 show_json)。
 */
import { t } from "./i18n";
import { ok as rawOk, fail as rawFail } from "./http";

/** 成功响应: { code: true, data, info? } */
export function ok(data: any, info?: any) {
  return rawOk(typeof data === "string" ? t(data) : data, info);
}

/** 失败响应: { code: false, data } */
export function fail(data: any) {
  return rawFail(typeof data === "string" ? t(data) : data);
}
