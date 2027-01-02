/**
 * Admin 路由统一响应构造 (带 i18n 翻译, 语义同 001 show_json)。
 */
import { t } from "./i18n";

/** 成功响应: { code: true, data, info? } */
export function ok(data: any, info?: any) {
  const res: any = { code: true, data: typeof data === "string" ? t(data) : data };
  if (info !== undefined) res.info = info;
  return res;
}

/** 失败响应: { code: false, data } */
export function fail(data: any) {
  return { code: false, data: typeof data === "string" ? t(data) : data };
}
