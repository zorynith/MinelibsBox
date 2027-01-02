// 使用 esbuild 打包 TS 测试后交给 node:test 执行，避免额外测试框架依赖。
import { buildSync } from "esbuild";
import { readdirSync, mkdirSync, rmSync } from "node:fs";
import { join, basename, extname } from "node:path";
import { spawnSync } from "node:child_process";

const root = process.cwd();
const testsDir = join(root, "tests", "unit");
const outDir = join(root, ".wrangler", "tmp", "tests");
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const files = readdirSync(testsDir).filter((f) => f.endsWith(".test.ts")).sort();
if (files.length === 0) {
  console.error("no test files found");
  process.exit(1);
}
const outs = [];
for (const file of files) {
  const out = join(outDir, basename(file, extname(file)) + ".mjs");
  buildSync({ entryPoints: [join(testsDir, file)], bundle: true, platform: "node", format: "esm", outfile: out, logLevel: "silent" });
  outs.push(out);
}
const r = spawnSync(process.execPath, ["--test", ...outs], { stdio: "inherit" });
process.exit(r.status ?? 1);
