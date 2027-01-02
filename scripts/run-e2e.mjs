// 本地端到端回归: 启动 wrangler dev (local) 后依次执行 tests/e2e 下的 Python 脚本。
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const port = process.env.E2E_PORT || "8811";
const base = `http://127.0.0.1:${port}`;
const scripts = ["smoke_full.py", "edge_case.py", "plugin_smoke.py", "adminer_repair.py", "share_zip.py"];

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: "inherit", ...opts });
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

async function waitReady(timeoutMs = 60000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${base}/index.php?user/index/index`);
      if (res.ok) return true;
    } catch {
      /* server not ready yet */
    }
    await delay(500);
  }
  return false;
}

const server = spawn("npx", ["wrangler", "dev", "--port", port, "--local", "--var", "STATIC_HOST:/"], {
  stdio: ["ignore", "ignore", "inherit"],
});
let exitCode = 1;
try {
  if (!(await waitReady())) {
    console.error("e2e: local server not ready");
  } else {
    exitCode = 0;
    for (const script of scripts) {
      console.log(`\n=== e2e: ${script} ===`);
      const code = await run("python3", [`tests/e2e/${script}`], { env: { ...process.env, KOD_BASE: base } });
      if (code !== 0) {
        exitCode = code;
        break;
      }
    }
  }
} finally {
  server.kill("SIGTERM");
}
process.exit(exitCode);
