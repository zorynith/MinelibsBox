import test from "node:test";
import assert from "node:assert/strict";
import {
  buildWorkersMetricsQuery,
  clearWorkersMetricsCache,
  getWorkersMetrics,
  parseWorkersMetrics,
} from "../../app/lib/cf-analytics";

const MB = 1024 * 1024;

function mockResponse(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  } as any;
}

test("buildWorkersMetricsQuery omits scriptName filter when not provided", () => {
  const all = buildWorkersMetricsQuery(false);
  assert.ok(!all.includes("$scriptName"));
  assert.ok(!all.includes("scriptName:"));
  assert.ok(all.includes("memoryUsageBytesP50"));
  assert.ok(all.includes("cpuTimeP50"));
  assert.ok(all.includes("wallTimeP50"));

  const one = buildWorkersMetricsQuery(true);
  assert.ok(one.includes("$scriptName"));
  assert.ok(one.includes("scriptName: $scriptName"));
});

test("parseWorkersMetrics combines sampled rows weighted by requests", () => {
  const payload = {
    data: {
      viewer: {
        accounts: [
          {
            workersInvocationsAdaptive: [
              {
                sum: { requests: 10 },
                quantiles: { cpuTimeP50: 2000, wallTimeP50: 10000, memoryUsageBytesP50: 20 * MB },
              },
              {
                sum: { requests: 30 },
                quantiles: { cpuTimeP50: 1000, wallTimeP50: 5000, memoryUsageBytesP50: 40 * MB },
              },
            ],
          },
        ],
      },
    },
  };
  const m = parseWorkersMetrics(payload);
  assert.ok(m);
  assert.equal(m!.requests, 40);
  // (2000*10 + 1000*30) / (10000*10 + 5000*30) = 0.2
  assert.equal(m!.cpu, 0.2);
  // (20MB*10 + 40MB*30) / 40 = 35MB
  assert.equal(m!.memoryBytes, 35 * MB);
});

test("parseWorkersMetrics clamps cpu ratio and handles empty/failed payloads", () => {
  assert.equal(parseWorkersMetrics(null), null);
  assert.equal(parseWorkersMetrics({ errors: [{ message: "denied" }] }), null);
  assert.equal(parseWorkersMetrics({ data: { viewer: { accounts: [] } } }), null);

  const over = parseWorkersMetrics({
    data: {
      viewer: {
        accounts: [
          {
            workersInvocationsAdaptive: [
              { sum: { requests: 1 }, quantiles: { cpuTimeP50: 5000, wallTimeP50: 1000, memoryUsageBytesP50: 0 } },
            ],
          },
        ],
      },
    },
  });
  assert.ok(over);
  assert.equal(over!.cpu, 1);
  assert.equal(over!.memoryBytes, 0);

  const empty = parseWorkersMetrics({ data: { viewer: { accounts: [{ workersInvocationsAdaptive: [] }] } } });
  assert.deepEqual(empty, { cpu: 0, memoryBytes: 0, requests: 0 });
});

test("getWorkersMetrics returns null without credentials and skips fetch", async () => {
  clearWorkersMetricsCache();
  const origFetch = globalThis.fetch;
  let calls = 0;
  (globalThis as any).fetch = async () => {
    calls++;
    return mockResponse({ data: {} });
  };
  try {
    assert.equal(await getWorkersMetrics({}), null);
    assert.equal(await getWorkersMetrics({ CF_ACCOUNT_ID: "acc" }), null);
    assert.equal(await getWorkersMetrics({ CF_ANALYTICS_TOKEN: "tok" }), null);
    assert.equal(calls, 0);
  } finally {
    (globalThis as any).fetch = origFetch;
  }
});

test("getWorkersMetrics queries GraphQL with bearer token and caches per script", async () => {
  clearWorkersMetricsCache();
  const origFetch = globalThis.fetch;
  let calls = 0;
  const bodies: any[] = [];
  (globalThis as any).fetch = async (url: string, init: any) => {
    calls++;
    bodies.push({ url, init, body: JSON.parse(init.body) });
    return mockResponse({
      data: {
        viewer: {
          accounts: [
            {
              workersInvocationsAdaptive: [
                {
                  sum: { requests: 5 },
                  quantiles: { cpuTimeP50: 1500, wallTimeP50: 10000, memoryUsageBytesP50: 32 * MB },
                },
              ],
            },
          ],
        },
      },
    });
  };
  try {
    const env1 = { CF_ACCOUNT_ID: "acc-1", CF_ANALYTICS_TOKEN: "tok-1", CF_SCRIPT_NAME: "worker-a" };
    const m1 = await getWorkersMetrics(env1);
    assert.ok(m1);
    assert.equal(m1!.cpu, 0.15);
    assert.equal(m1!.memoryBytes, 32 * MB);
    assert.equal(calls, 1);

    assert.equal(bodies[0].url, "https://api.cloudflare.com/client/v4/graphql");
    assert.equal(bodies[0].init.headers.authorization, "Bearer tok-1");
    assert.equal(bodies[0].body.variables.accountTag, "acc-1");
    assert.equal(bodies[0].body.variables.scriptName, "worker-a");
    const start = Date.parse(bodies[0].body.variables.start);
    const end = Date.parse(bodies[0].body.variables.end);
    assert.ok(end - start === 60 * 60 * 1000);

    // 相同配置命中 isolate 缓存
    await getWorkersMetrics(env1);
    assert.equal(calls, 1);

    // 换一个 scriptName 重新查询, 且不带 scriptName 变量
    const m2 = await getWorkersMetrics({ CF_ACCOUNT_ID: "acc-1", CF_ANALYTICS_TOKEN: "tok-1" });
    assert.ok(m2);
    assert.equal(calls, 2);
    assert.equal("scriptName" in bodies[1].body.variables, false);
    assert.ok(!String(bodies[1].body.query).includes("$scriptName"));
  } finally {
    (globalThis as any).fetch = origFetch;
  }
});

test("getWorkersMetrics caches failures to avoid hammering the API", async () => {
  clearWorkersMetricsCache();
  const origFetch = globalThis.fetch;
  let calls = 0;
  (globalThis as any).fetch = async () => {
    calls++;
    return mockResponse({ errors: [{ message: "auth error" }] }, 400);
  };
  try {
    const env = { CF_ACCOUNT_ID: "acc-fail", CF_ANALYTICS_TOKEN: "bad-token" };
    assert.equal(await getWorkersMetrics(env), null);
    assert.equal(await getWorkersMetrics(env), null);
    assert.equal(calls, 1);
  } finally {
    (globalThis as any).fetch = origFetch;
    clearWorkersMetricsCache();
  }
});
