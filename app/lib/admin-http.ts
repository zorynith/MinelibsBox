/**
 * Admin 路由统一响应构造 (带 i18n 翻译, 语义同 001 show_json)。
 * 统一实现位于 http.ts, 此处保留导出入口供 admin 路由引用。
 */
import { okI18n, failI18n } from "./http";

/** 成功响应: { code: true, data, info? } */
export function ok(data: any, info?: any) {
  return okI18n(data, info);
}

/** 失败响应: { code: false, data } */
export function fail(data: any) {
  return failI18n(data);
}
