/**
 * Cloudflare GraphQL Analytics - Workers 调用指标 (CPU / 内存)
 *
 * 数据源: workersInvocationsAdaptive 数据集 (最近 1 小时窗口, isolate 内缓存 60s)
 *  - CPU 使用率 = 单次调用 CPU 时间 / 墙钟时间 (P50 分位, 0~1)
 *  - 内存占用   = 单次调用内存使用 (P50 分位, 字节; memoryUsageBytesP50)
 * 文档: https://developers.cloudflare.com/analytics/graphql-api/tutorials/querying-workers-metrics/
 *
 * 需在部署环境提供环境变量 (缺省时返回 null, 由调用方回退为 0):
 *  - CF_ACCOUNT_ID      Cloudflare 账号 ID
 *  - CF_ANALYTICS_TOKEN API Token, 权限 Account Analytics: Read
 *  - CF_SCRIPT_NAME     可选, 只统计指定 Worker; 不填则聚合账号下全部 Worker
 */
export interface WorkersMetrics {
  /** CPU 时间占墙钟时间的比例 (0~1, P50) */
  cpu: number;
  /** 单次调用内存使用 (字节, P50) */
  memoryBytes: number;
  /** 窗口内调用次数 */
  requests: number;
}

const GRAPHQL_ENDPOINT = "https://api.cloudflare.com/client/v4/graphql";
const WINDOW_MS = 60 * 60 * 1000;
const TTL_OK = 60 * 1000;
const TTL_FAIL = 120 * 1000;
const FETCH_TIMEOUT_MS = 5000;
const QUERY_LIMIT = 1000;

interface MetricsRow {
  sum?: { requests?: number };
  quantiles?: {
    cpuTimeP50?: number;
    wallTimeP50?: number;
    memoryUsageBytesP50?: number;
  };
}

interface CacheEntry {
  key: string;
  at: number;
  ok: boolean;
  data: WorkersMetrics | null;
}

let cache: CacheEntry | null = null;

/** 清空 isolate 内缓存 (测试用) */
export function clearWorkersMetricsCache(): void {
  cache = null;
}

function envString(env: Record<string, unknown> | undefined, name: string): string {
  const value = env?.[name];
  return value == null ? "" : String(value).trim();
}

/** 构造 GraphQL 查询; scriptName 为空时不带该过滤条件 (聚合账号下全部 Worker) */
export function buildWorkersMetricsQuery(withScript: boolean): string {
  const filter = [
    "datetime_geq: $start",
    "datetime_leq: $end",
    ...(withScript ? ["scriptName: $scriptName"] : []),
  ].join(", ");
  const vars = withScript
    ? "$accountTag: string, $start: string, $end: string, $scriptName: string"
    : "$accountTag: string, $start: string, $end: string";
  return `query WorkersMetrics(${vars}) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      workersInvocationsAdaptive(limit: ${QUERY_LIMIT}, filter: { ${filter} }) {
        sum { requests }
        quantiles { cpuTimeP50 wallTimeP50 memoryUsageBytesP50 }
      }
    }
  }
}`;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n) || n < 0) return 0;
  return n > 1 ? 1 : n;
}

/** 解析 GraphQL 响应, 汇总多行采样数据; 出错或结构异常返回 null */
export function parseWorkersMetrics(payload: unknown): WorkersMetrics | null {
  const p = payload as any;
  if (!p || (Array.isArray(p.errors) && p.errors.length > 0)) return null;
  const accounts = p?.data?.viewer?.accounts;
  if (!Array.isArray(accounts) || accounts.length === 0) return null;
  const rows = accounts[0]?.workersInvocationsAdaptive;
  if (!Array.isArray(rows)) return null;

  let requests = 0;
  let cpuWeighted = 0;
  let wallWeighted = 0;
  let memWeighted = 0;
  let memWeight = 0;

  for (const row of rows as MetricsRow[]) {
    const r = Math.max(0, Number(row?.sum?.requests ?? 0) || 0);
    requests += r;
    const weight = r > 0 ? r : 1;
    const q = row?.quantiles || {};
    const cpu = Number(q.cpuTimeP50 ?? 0) || 0;
    const wall = Number(q.wallTimeP50 ?? 0) || 0;
    if (wall > 0 && cpu >= 0) {
      cpuWeighted += cpu * weight;
      wallWeighted += wall * weight;
    }
    const mem = Number(q.memoryUsageBytesP50 ?? 0) || 0;
    if (mem > 0) {
      memWeighted += mem * weight;
      memWeight += weight;
    }
  }

  return {
    cpu: wallWeighted > 0 ? clamp01(cpuWeighted / wallWeighted) : 0,
    memoryBytes: memWeight > 0 ? Math.round(memWeighted / memWeight) : 0,
    requests,
  };
}

/**
 * 获取最近 1 小时 Workers 调用指标。
 * 未配置环境变量时返回 null; 查询失败时也返回 null (带失败缓存, 避免轮询打爆接口)。
 */
export async function getWorkersMetrics(
  env: Record<string, unknown> | undefined
): Promise<WorkersMetrics | null> {
  const accountId = envString(env, "CF_ACCOUNT_ID");
  const token = envString(env, "CF_ANALYTICS_TOKEN");
  if (!accountId || !token) return null;
  const scriptName = envString(env, "CF_SCRIPT_NAME");

  const key = `${accountId}|${scriptName}`;
  const now = Date.now();
  if (cache && cache.key === key && now - cache.at < (cache.ok ? TTL_OK : TTL_FAIL)) {
    return cache.data;
  }

  const withScript = scriptName !== "";
  const variables: Record<string, string> = {
    accountTag: accountId,
    start: new Date(now - WINDOW_MS).toISOString(),
    end: new Date(now).toISOString(),
  };
  if (withScript) variables.scriptName = scriptName;

  let data: WorkersMetrics | null = null;
  try {
    const res = await fetch(GRAPHQL_ENDPOINT, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ query: buildWorkersMetricsQuery(withScript), variables }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const payload = await res.json().catch(() => null);
    if (!res.ok) {
      console.warn("[cf-analytics] workers metrics HTTP " + res.status);
    } else {
      data = parseWorkersMetrics(payload);
      if (!data) {
        const errors = (payload as any)?.errors;
        console.warn("[cf-analytics] workers metrics query failed: " + JSON.stringify(errors ?? null));
      }
    }
  } catch (err) {
    console.warn("[cf-analytics] workers metrics request error: " + String((err as Error)?.message || err));
  }

  cache = { key, at: Date.now(), ok: data !== null, data };
  return data;
}
