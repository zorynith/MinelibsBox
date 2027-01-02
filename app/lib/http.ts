/**
 * 路由层通用工具 - 统一 001 show_json 响应结构与参数合并方式
 *
 * 目的: 各 route 文件此前各自复制一份 ok/fail/allParams, 实现虽相同但四处漂移;
 * 这里收敛为一个实现, 新增路由直接 import 即可。
 *
 * 注意: 需要自动 i18n 翻译的响应统一用 admin-http.ts 的 ok/fail 包装;
 * comment-api / user-account-api 有附加的 code/infoMore 参数、adminer 的 fail 直接返回
 * Response, 语义不同保持原样。
 */
import { t } from "./i18n";

/** 成功响应: { code: true, data, info? } */
export function ok(data: any, info?: any) {
  const res: any = { code: true, data };
  if (info !== undefined) res.info = info;
  return res;
}

/** 失败响应: { code: false, data } */
export function fail(data: any) {
  return { code: false, data };
}

/** 带 i18n 翻译的成功响应 (语义同 001 show_json, 支持 infoMore)。 */
export function okI18n(data: any, info?: any, infoMore?: any) {
  const res: any = { code: true, data: typeof data === "string" ? t(data) : data };
  if (info !== undefined) res.info = info;
  if (infoMore !== undefined) res.infoMore = infoMore;
  return res;
}

/** 带 i18n 翻译的失败响应, 支持自定义 code/info。 */
export function failI18n(data: any, code: boolean | number = false, info?: any) {
  const res: any = { code, data: typeof data === "string" ? t(data) : data };
  if (info !== undefined) res.info = info;
  return res;
}

/** 读取表单/ multipart body, 非字符串值按空字符串处理。 */
export async function parseBody(c: any): Promise<Record<string, string>> {
  const body: Record<string, string> = {};
  const rawBody = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
  for (const [k, v] of Object.entries(rawBody)) body[k] = typeof v === "string" ? v : "";
  return body;
}

/**
 * 合并 query 与 body 参数 (body 覆盖 query)。
 * 非字符串值(上传的 File 等)按空字符串处理, 与 001 request 语义一致。
 */
export async function allParams(c: any): Promise<Record<string, string>> {
  return { ...c.req.query(), ...(await parseBody(c)) };
}

/** 合并 query 与 JSON/form body 参数 (body 覆盖 query), 供 explorer/share 等路由使用。 */
export async function reqParams(c: any): Promise<Record<string, any>> {
  const result: Record<string, any> = {};
  for (const [k, v] of Object.entries(c.req.query())) result[k] = v;
  const method = c.req.method;
  if (method === "POST" || method === "PUT" || method === "PATCH") {
    const ct = c.req.header("content-type") || "";
    if (ct.includes("application/json")) {
      const j = await c.req.json().catch(() => ({}));
      if (j && typeof j === "object") Object.assign(result, j);
    } else {
      const body = await c.req.parseBody().catch(() => ({}));
      for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
        if (typeof v === "string") result[k] = v;
      }
    }
  }
  return result;
}

/** 合并表单 body 与 query 参数 (query 覆盖 body), 供 authrole/authplugin 等路由使用。 */
export async function reqParamsQueryFirst(c: any): Promise<Record<string, string>> {
  const body = await c.req.parseBody().catch(() => ({}));
  return { ...(body as Record<string, string>), ...c.req.query() };
}
