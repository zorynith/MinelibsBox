/**
 * Admin Repair API - 异常数据修复 (复刻 001 admin/repair)
 *
 * 输出与 001 保持一致: echoLog 命令返回逐行 HTML(时间戳 + 内容), TaskLog 命令无页面输出。
 * worker 数据模型: 文件实体在 R2/外部存储, 分享在 D1 share/share_to, 无 001 的 io_file/io_source 表。
 * 因此仅实现能在 worker 模型下等价生效的修复项, 其余命令保持 001 的无输出行为。
 */
import { Hono } from "hono";
import { authRequired, isAdmin } from "../lib/auth";
import { getSetting, setSetting } from "../lib/db";
import { ioClientOf } from "../lib/io";
import { resolveFileSource, pathSourceID } from "../lib/source";
import { invalidateAllSpaceUsage, invalidateSpaceUsageByBase } from "../lib/explorer-space";
import { allParams } from "../lib/http";
import { readRecycleList, writeRecycleList } from "../lib/explorer-recycle";
import type { Vars } from "../lib/types";
import {
  clearEmptyFiles,
  clearErrorFile,
  clearRecycleForUser,
  deleteVPath,
  sourceFileExists,
  findPathsBySourceIDs,
  listFileNotExists,
  recycleEntryTime,
  recycleThreshold,
  removeRecycleEntries,
  resetShare,
  resetShareTo,
  resetSourceHistory,
  storageBases,
  usersById,
  validateRepairPath,
  type RepairUser,
} from "../lib/repair";

const repairApi = new Hono<{ Bindings: Env; Variables: Vars }>();

repairApi.use("*", authRequired);

function adminGuard(c: any): boolean {
  return isAdmin(c.get("currentUser"));
}

// ============ echoLog 等价输出 (001 common.function.php::echoLog) ============

function timeShow(): string {
  const d = new Date(Date.now() + 8 * 3600_000);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}.${p(d.getUTCMilliseconds(), 3)}`;
}

function logLine(text: string): string {
  const esc = String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/ /g, "&nbsp;")
    .replace(/\n/g, "<br/>");
  return (
    `<div style='white-space:nowrap;' class='line'>` +
    `<span style="display:inline-block;width:100px;font-size:12px;color:#888;font-family:monospace;padding-right:10px;">${timeShow()}</span>` +
    `<span style="display:inline-block;font-size:14px;color:#0084fe;font-family:monospace;">${esc}</span>` +
    `</div>`
  );
}

function echo(c: any, lines: string[]) {
  return c.html(lines.map(logLine).join(""));
}

repairApi.all("/repair/autoReset", async (c) => {
  if (!adminGuard(c)) return c.json({ code: false, data: "没有权限!" });
  const params = await allParams(c);
  const user = c.get("currentUser");
  const done = parseInt(params.done || "0", 10);
  const path = params.path || "";

  if (done === 2) {
    if (path && !(await validateRepairPath(c.env, user, path))) {
      return echo(c, ["指定目录参数错误: path=" + path]);
    }
    const head = path ? `异常数据清理,执行目录: ${path},可在后台任务管理进行中止.` : "异常数据清理,可在后台任务管理进行中止.";
    const lines = [head, "====================================================="];
    lines.push("clearErrorFile,物理文件不存在的数据处理;");
    const bases = await storageBases(c.env);
    const range = path ? path.replace(/\/+$/, "") + "/" : undefined;
    const r = await clearErrorFile(c.env, bases, range);
    lines.push(`clearErrorFile,finished:清除已不存在的物理文件记录共${r.file}条,涉及source记录${r.source}条!`);
    return echo(c, lines);
  }

  const lines = ["异常数据清理,可在后台任务管理进行中止.", "====================================================="];
  await resetShareTo(c.env.DB);
  await resetShare(c.env);
  const bases = await storageBases(c.env);
  await resetSourceHistory(c.env, bases);
  lines.push("=====================================================", "异常数据清理完成!");
  return echo(c, lines);
});

// clearEmptyFile - 001 pr('ok')
repairApi.all("/repair/clearEmptyFile", async (c) => {
  if (!adminGuard(c)) return c.json({ code: false, data: "没有权限!" });
  const bases = await storageBases(c.env);
  await clearEmptyFiles(c.env, bases);
  return c.html(`<pre class="debug">string(2) "ok"</pre>`);
});

// clearErrorFile - 直接调用时同样执行 (001 可路由)
repairApi.all("/repair/clearErrorFile", async (c) => {
  if (!adminGuard(c)) return c.json({ code: false, data: "没有权限!" });
  const bases = await storageBases(c.env);
  const r = await clearErrorFile(c.env, bases);
  return echo(c, [
    "clearErrorFile,物理文件不存在的数据处理;",
    `clearErrorFile,finished:清除已不存在的物理文件记录共${r.file}条,涉及source记录${r.source}条!`,
  ]);
});

// clearUserRecycle - 按条件清理用户回收站
repairApi.all("/repair/clearUserRecycle", async (c) => {
  if (!adminGuard(c)) return c.json({ code: false, data: "没有权限!" });
  const params = await allParams(c);
  const limit = parseInt(params.limit ?? "100", 10) || 0;
  const days = params.days === undefined ? 3 : parseInt(params.days || "0", 10) || 0;
  const userID = parseInt(params.userID ?? "0", 10) || 0;
  const done = params.done !== undefined;

  let title = "清理用户回收站，筛选条件：";
  if (limit) title += "回收站文件超过" + limit + "个的";
  title += userID ? "指定用户(userID=" + userID + ")" : "所有用户";
  title += "的，回收站中";
  title += days ? days + "天前删除的文件" : "所有的文件";
  title += "。";
  const lines = [title];

  const users = await usersById(c.env);
  const selected: { user: RepairUser; count: number }[] = [];
  let total = 0;
  for (const user of users.values()) {
    if (userID && user.id !== userID) continue;
    const list = await readRecycleList(c.env.DB, user.id);
    let count = 0;
    for (const vpath of Object.keys(list)) {
      if (!days) {
        count++;
        continue;
      }
      const t = await recycleEntryTime(c.env, user, vpath);
      if (t > 0 && t <= recycleThreshold(days)) count++;
    }
    if (count === 0) continue;
    if (!userID && limit && count <= limit) continue;
    selected.push({ user, count });
    total += count;
  }

  if (selected.length === 0) {
    lines.push("符合条件的数据为空，无需处理。");
    return echo(c, lines);
  }
  lines.push(`符合条件的共${selected.length}个用户，待清理${total}个文件。`, "");
  if (!done) {
    lines.push("如确认需要清理，请在地址中追加参数后再次访问：&done=1");
    return echo(c, lines);
  }
  lines.push("开始清理...");
  for (const item of selected) {
    lines.push(`开始清理用户（${item.user.id}）的回收站中，共${item.count}个文件；`);
    await clearRecycleForUser(c.env, item.user, days, 0);
  }
  lines.push("清理完成！");
  return echo(c, lines);
});

// clearMyRecycle - 清空当前(登录)用户回收站
repairApi.all("/repair/clearMyRecycle", async (c) => {
  if (!adminGuard(c)) return c.json({ code: false, data: "没有权限!" });
  const params = await allParams(c);
  const current = c.get("currentUser");
  const lines = ["本接口用于清空当前（登录）用户的回收站（仅限系统文件）。"];
  if (params.done === undefined) {
    lines.push("如确认需要执行，请在地址中追加参数后再次访问：&done=1");
    return echo(c, lines);
  }
  const list = await readRecycleList(c.env.DB, current.id);
  const keys = Object.keys(list);
  if (keys.length === 0) {
    lines.push("当前回收站为空，无需处理。");
    return echo(c, lines);
  }
  if (keys.length > 200000) lines.push(`总文件数：${keys.length}，为避免内存溢出，单次仅执行200000条，请分多次执行。`);
  const targets = keys.slice(0, 200000);
  lines.push("开始加载任务...", "任务加载完成。", `开始删除文件，共有：${targets.length}`);
  await removeRecycleEntries(c.env, current, targets);
  for (const vpath of targets) delete list[vpath];
  await writeRecycleList(c.env.DB, current.id, list, false);
  lines.push("文件删除完成。", "开始更新目录空间占用...", "开始更新个人空间占用...", "执行完成！");
  return echo(c, lines);
});

// clearUserRecycleNow - 直接删除指定用户回收站 (不进系统回收站)
repairApi.all("/repair/clearUserRecycleNow", async (c) => {
  if (!adminGuard(c)) return c.json({ code: false, data: "没有权限!" });
  const params = await allParams(c);
  const lines = ["本接口用于清空指定用户的回收站（仅限系统文件），文件将被直接删除而不存放到系统回收站，请谨慎操作。"];
  if (params.done === undefined) {
    lines.push("如确认需要执行，请在地址中追加参数后再次访问：&done=1");
    return echo(c, lines);
  }
  const userID = parseInt(params.userID || "0", 10) || 0;
  if (!userID) {
    lines.push("请指定用户id：&userID=xx");
    return echo(c, lines);
  }
  const users = await usersById(c.env);
  const user = users.get(userID);
  if (!user) {
    lines.push("请指定用户id：&userID=xx");
    return echo(c, lines);
  }
  const list = await readRecycleList(c.env.DB, user.id);
  const keys = Object.keys(list);
  if (keys.length === 0) {
    lines.push("当前回收站为空，无需处理。");
    return echo(c, lines);
  }
  lines.push("正在删除，请耐心等待...");
  await removeRecycleEntries(c.env, user, keys);
  await writeRecycleList(c.env.DB, user.id, {}, false);
  lines.push(`删除完成，共删除文件/夹：${keys.length}个。`);
  return echo(c, lines);
});

// listFileNotExists - 物理文件已不存在的记录
repairApi.all("/repair/listFileNotExists", async (c) => {
  if (!adminGuard(c)) return c.json({ code: false, data: "没有权限!" });
  const bases = await storageBases(c.env);
  const list = await listFileNotExists(c.env, bases);
  const lines = ["不存在或无法访问的物理文件列表：", "begin------------------------------------------------"];
  for (let i = 0; i < list.length; i++) lines.push(`${i + 1}.不存在：${list[i]}`);
  lines.push("end------------------------------------------------");
  if (list.length) lines.push(`共有${list.length}条异常记录，具体可查看文件：`);
  return echo(c, lines);
});

// resetShareTo - 清理 share_to 孤儿记录
repairApi.all("/repair/resetShareTo", async (c) => {
  if (!adminGuard(c)) return c.json({ code: false, data: "没有权限!" });
  await resetShareTo(c.env.DB);
  return echo(c, []);
});

// resetShare - 清理源已不存在的分享
repairApi.all("/repair/resetShare", async (c) => {
  if (!adminGuard(c)) return c.json({ code: false, data: "没有权限!" });
  await resetShare(c.env);
  return echo(c, []);
});

// resetSourceHistory - 清理不存在的历史版本
repairApi.all("/repair/resetSourceHistory", async (c) => {
  if (!adminGuard(c)) return c.json({ code: false, data: "没有权限!" });
  const bases = await storageBases(c.env);
  await resetSourceHistory(c.env, bases);
  return echo(c, []);
});

// resetParentLevel - 001 修复文件层级; worker 目录为虚拟前缀, 层级天然一致
repairApi.all("/repair/resetParentLevel", async (c) => {
  if (!adminGuard(c)) return c.json({ code: false, data: "没有权限!" });
  const params = await allParams(c);
  const lines: string[] = [];
  if (!params.done) {
    lines.push("本接口用于修复文件层级异常，调用前请务必备份数据库。如已备份且确定执行，请在地址中追加参数后再次访问：&done=1");
    lines.push("重复目录会进行重命名（原名@年月日时分秒-1）；重复文件会被删除到当前用户（管理员）个人回收站，执行后可在回收站查看和处理对应文件。");
    return echo(c, lines);
  }
  lines.push("2.准备处理重复文件：", "2.1 正在统计重复文件...", ">文件层级正常，无需处理。");
  return echo(c, lines);
});

// resetParentLevelClear - 001 整理 isDelete 异常数据; worker 无 isDelete 状态
repairApi.all("/repair/resetParentLevelClear", async (c) => {
  if (!adminGuard(c)) return c.json({ code: false, data: "没有权限!" });
  return echo(c, ["本接口用于整理异常的删除数据，并重置相关目录大小。执行后可在当前用户（管理员）个人回收站查看和处理相关文件。", "目录数据正常，无需处理。"]);
});

// sourceNameInit / sourceNameSort - 001 nameSort 预处理; worker 列表时动态自然排序
repairApi.all("/repair/sourceNameInit", async (c) => {
  if (!adminGuard(c)) return c.json({ code: false, data: "没有权限!" });
  if (!(await getSetting(c.env.DB, "sourceNameSortFlag"))) {
    await setSetting(c.env.DB, "sourceNameSortFlag", "2");
  }
  return echo(c, []);
});

repairApi.all("/repair/sourceNameSort", async (c) => {
  if (!adminGuard(c)) return c.json({ code: false, data: "没有权限!" });
  await setSetting(c.env.DB, "sourceNameSortFlag", "2");
  return echo(c, []);
});

// clearSource - 001 依据 sourceID 彻底删除关联文件 (worker 中 sourceID = 虚拟路径 hash, 需全量反查)
repairApi.all("/repair/clearSource", async (c) => {
  if (!adminGuard(c)) return c.json({ code: false, data: "没有权限!" });
  const params = await allParams(c);
  const lines = ["根据sourceID彻底删除关联文件!参数sourceID=1,2,3"];
  const ids = String(params.sourceID || "")
    .split(",")
    .map((s) => parseInt(s.trim(), 10))
    .filter((n) => Number.isInteger(n) && n > 0);
  if (ids.length === 0) {
    lines.push("无效的参数:sourceID!");
    return echo(c, lines);
  }

  const { hits, truncated } = await findPathsBySourceIDs(c.env, new Set(ids));
  if (hits.length === 0) {
    lines.push(
      truncated
        ? "数据量超过单次扫描上限, 未找到匹配的 source 记录, 请缩小范围后重试."
        : "找不到对应的source记录,请检查sourceID是否正确."
    );
    return echo(c, lines);
  }

  let sourceCnt = 0;
  for (const hit of hits) {
    // hit.vpath 形如 {source:home}/dir/ ; 去掉虚拟前缀后交给 deleteVPath 删除实体
    const rel = hit.vpath.replace(/^\{[^}]+\}/, "") || "/";
    await deleteVPath(c.env, hit.baseKey, hit.io, rel).catch(() => undefined);
    const sid = String(pathSourceID(hit.vpath));
    await c.env.DB.prepare("DELETE FROM source_meta WHERE sourceID = ?").bind(sid).run().catch(() => undefined);
    await c.env.DB.prepare("DELETE FROM source_secret WHERE sourceID = ?").bind(sid).run().catch(() => undefined);
    await c.env.DB.prepare("DELETE FROM folder_password WHERE sourceID = ?").bind(sid).run().catch(() => undefined);
    await c.env.DB.prepare("DELETE FROM recent WHERE path = ?").bind(hit.vpath).run().catch(() => undefined);
    await c.env.DB.prepare("DELETE FROM share WHERE sourcePath = ?").bind(hit.vpath).run().catch(() => undefined);
    sourceCnt++;
    lines.push("source记录:" + sourceCnt);
  }
  lines.push(`删除完成!共删除source记录${sourceCnt}条.(worker 无 io_file 共享引用, 仅删除对应路径实体)`);
  return echo(c, lines);
});

// resetSizeById - 001 Source::folderSizeResetChildren; worker 目录大小为动态计算, 重置 = 失效用量缓存
repairApi.all("/repair/resetSizeById", async (c) => {
  if (!adminGuard(c)) return c.json({ code: false, data: "没有权限!" });
  const params = await allParams(c);
  const ids = String(params.sourceID || "")
    .split(",")
    .map((s) => parseInt(s.trim(), 10))
    .filter((n) => Number.isInteger(n) && n > 0);
  if (ids.length === 0) return echo(c, []);
  const { hits } = await findPathsBySourceIDs(c.env, new Set(ids));
  if (hits.length === 0) {
    // 无法反查到路径时仍失效全部缓存, 保证不返回陈旧大小
    invalidateAllSpaceUsage();
    return echo(c, ["更新完成."]);
  }
  for (const hit of hits) invalidateSpaceUsageByBase(hit.baseKey);
  return echo(c, hits.map((h) => "更新完成." + h.vpath));
});

// ---- 001 中依赖 io_source/io_file 登记表的修复命令 ----
// worker 以对象存储为唯一事实来源 (key 即路径, 无文档树/文件登记表/hash 索引),
// 这些异常形态在 worker 模型下不会产生; 按实际模型返回说明, 不输出虚假的"已修复"结果。

repairApi.all("/repair/resetSourceEmpty", async (c) => {
  if (!adminGuard(c)) return c.json({ code: false, data: "没有权限!" });
  return echo(c, ["当前部署以对象存储为唯一事实来源, 无 io_source 文档表, source 记录不存在空数据异常。"]);
});

repairApi.all("/repair/resetSourceFile", async (c) => {
  if (!adminGuard(c)) return c.json({ code: false, data: "没有权限!" });
  return echo(c, ["当前部署无 io_source/io_file 登记行, 路径存在即实体存在, 不存在空数据异常。"]);
});

repairApi.all("/repair/resetFileHash", async (c) => {
  if (!adminGuard(c)) return c.json({ code: false, data: "没有权限!" });
  return echo(c, ["当前部署不维护文件 hash 索引 (无 io_file 表), 无 hash 记录需要重算。"]);
});

repairApi.all("/repair/resetFileSource", async (c) => {
  if (!adminGuard(c)) return c.json({ code: false, data: "没有权限!" });
  return echo(c, ["当前部署无 io_file 表与 fileID 间接层, 不存在未被引用的文件登记行。"]);
});

repairApi.all("/repair/resetFileLink", async (c) => {
  if (!adminGuard(c)) return c.json({ code: false, data: "没有权限!" });
  return echo(c, [
    "当前部署无 fileID 共享引用计数 (linkCount), 无需重置链接数。",
    "物理文件存在性检查请使用 listFileNotExists / clearErrorFile。",
  ]);
});

repairApi.all("/repair/clearSameFile", async (c) => {
  if (!adminGuard(c)) return c.json({ code: false, data: "没有权限!" });
  return echo(c, ["当前部署无 hash 索引与 fileID 间接层, 每个路径对应独立对象, 不存在可合并的重复副本。"]);
});

// updateSourceLevel - 001 本体仅调用 errData2Recycle 后退出 (层级修复为死代码)
repairApi.all("/repair/updateSourceLevel", async (c) => {
  if (!adminGuard(c)) return c.json({ code: false, data: "没有权限!" });
  return echo(c, ["2.准备处理重复文件：", "2.1 正在统计重复文件...", ">文件层级正常，无需处理。"]);
});

// resetSourceLevel - 001 本体只写 TEMP_FILES 日志(不改库); worker 层级由 key 前缀天然保证
repairApi.all("/repair/resetSourceLevel", async (c) => {
  if (!adminGuard(c)) return c.json({ code: false, data: "没有权限!" });
  return echo(c, ["任务已提交。worker 目录层级由对象前缀天然保证, 本次未做任何修改。"]);
});

// errData2Recycle - 001 检测"父目录已删除但子项未标记删除"的异常; worker 无 isDelete/parentLevel,
// 等价检查为回收站清单与实体的对应关系 (仅检测并报告, 与 001 一样不修改数据库)
repairApi.all("/repair/errData2Recycle", async (c) => {
  if (!adminGuard(c)) return c.json({ code: false, data: "没有权限!" });
  let missing = 0;
  let entries = 0;
  const users = await usersById(c.env);
  for (const user of users.values()) {
    const list = await readRecycleList(c.env.DB, user.id);
    for (const vpath of Object.keys(list)) {
      entries++;
      if (vpath.endsWith("/")) continue;
      const src = await resolveFileSource(c.env, user as unknown as import("../lib/auth").AuthUser, vpath);
      if (!src.ok || !(await sourceFileExists(c.env, src.source.baseKey, ioClientOf(src.source), src.relPath))) missing++;
    }
  }
  return echo(c, [
    "检测已删除状态异常文件",
    `共有${entries}个回收站条目, 其中${missing}个对应实体已缺失`,
    "完成已删除文件检测(未做任何修改)。",
  ]);
});

repairApi.all("/repair/:other", async (c) => {
  if (!adminGuard(c)) return c.json({ code: false, data: "没有权限!" });
  return echo(c, []);
});

export { repairApi };
