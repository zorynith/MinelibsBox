/**
 * 通知中心 HTTP 适配层 (plugin/msgWarning/* 路由处理)。
 * 业务逻辑统一位于 msg-warning-core.ts。
 */
import { isAdmin } from "./auth";
import { setSetting } from "./db";
import { t } from "./i18n";
import { getTimezone } from "./timezone";
import * as mw from "./msg-warning-core";

const {
  MSG_WARNING_TASK_EVENT,
  MSG_WARNING_TASK_TIME,
  EVNT_KEY,
  TYPE_KEY,
  NTC_TYPE_LIST,
  NTC_EVNT_LIST,
  PRODUCER_EVENTS,
  msgParamsOf,
  pluginLng,
  translator,
  loadConfig,
  saveConfig,
  logsTable,
  emailGatewayReady,
  allEvents,
  localizeEvents,
  parseDataParam,
  mergeEvnt,
  formatTpl,
  collectFindings,
  runMsgWarningTasks,
} = mw;

// ---------- 路由处理 ----------

/** plugin/msgWarning/table */
export async function msgWarningTableHandler(c: any): Promise<Response> {
  // 事件/网关/日志只在后台管理页使用, 非管理员不下发(日志含其它用户信息)
  const curUser: any = c.get("currentUser");
  if (!curUser || !isAdmin(curUser)) return c.json({ code: false, data: t("explorer.noPermissionAction") });
  const params = await msgParamsOf(c);
  const tab = String(params.tab || "");
  const lng = await pluginLng(c);
  const L = translator(lng);
  const config = await loadConfig(c);

  if (tab === "evnt" || tab === "type" || tab === "logs") {
    if (tab === "logs") {
      const data = await logsTable(c, params, L, await getTimezone(c.env, c.env.DB));
      return c.json({ code: true, data });
    }
    if (tab === "type") {
      const email = await emailGatewayReady(c.env.DB);
      const typeStatus = (config[TYPE_KEY] || {}) as Record<string, any>;
      const list = NTC_TYPE_LIST.map((item) => {
        if (item.type === "ktips" || item.type === "kwarn") {
          return { ...item, name: L(item.name, item.type), desc: L(item.desc), data: 1, status: 1 };
        }
        if (item.type === "email") {
          return { ...item, name: L(item.name, item.type), desc: L(item.desc), data: email.ready ? 1 : 0, status: 1 };
        }
        // weixin / dding / feishu: 依赖 msgGateway 插件, 本版本未内置
        return {
          ...item,
          name: L(item.name, item.type),
          desc: L(item.desc),
          data: 0,
          status: Number(typeStatus[item.type] || 0),
        };
      });
      return c.json({ code: true, data: { list } });
    }
    let list = localizeEvents(allEvents(config[EVNT_KEY] || {}), L);
    const cls = String(params.class || "all");
    const level = String(params.level || "all");
    const status = String(params.status || "all");
    if (cls !== "all" && cls !== "") {
      const classes = cls.split(",").map((s) => s.trim()).filter(Boolean);
      list = list.filter((e) => classes.includes(e.class));
    }
    if (level !== "all" && level !== "") {
      const lv = parseInt(level.replace("level", ""), 10);
      if (!Number.isNaN(lv)) list = list.filter((e) => Number(e.level) === lv);
    }
    if (status === "1" || status === "0") {
      list = list.filter((e) => Number(e.status) === Number(status));
    }
    // 001: 无 cockpit 插件时不下发 dev 类硬件事件
    return c.json({ code: true, data: { list } });
  }
  return c.json({ code: false, data: t("common.illegalRequest") });
}

/** plugin/msgWarning/action */
export async function msgWarningActionHandler(c: any): Promise<Response> {
  // 事件规则/邮件网关配置属于管理操作
  const curUser: any = c.get("currentUser");
  if (!curUser || !isAdmin(curUser)) return c.json({ code: false, data: t("explorer.noPermissionAction") });
  const params = await msgParamsOf(c);
  const tab = String(params.tab || "");
  const action = String(params.action || "");
  const lng = await pluginLng(c);
  const L = translator(lng);
  const config = await loadConfig(c);
  const okMsg = () => c.json({ code: true, data: t("explorer.success") });

  if (tab === "evnt") {
    if (action === "getRawData") {
      const saved = (config[EVNT_KEY] || {}) as Record<string, any>;
      const map: Record<string, string> = {};
      for (const def of NTC_EVNT_LIST) {
        map[def.event] = String(saved[def.event]?.notice?.method ?? def.notice.method);
      }
      return c.json({ code: true, data: map });
    }
    if (action === "setConfig") {
      const event = String(params.event || "");
      const def = NTC_EVNT_LIST.find((e) => e.event === event);
      if (!def) return c.json({ code: false, data: t("common.invalidParam") });
      const data = parseDataParam(params.data);
      if (!data) return c.json({ code: false, data: t("common.invalidParam") });

      const saved = (config[EVNT_KEY] || {}) as Record<string, any>;
      const merged = mergeEvnt(def, saved[event] || {});
      // 001 evntApi::setConfig 的两条频率校验
      if (data.notice && typeof data.notice === "object") {
        const timeFreq = Number(data.notice.timeFreq);
        if (!Number.isNaN(timeFreq)) {
          const useTime = Number((merged.policy?.useTime as any)?.value ?? 0);
          if (["svrCpuErr", "svrMemErr"].includes(event) && useTime && timeFreq < useTime) {
            return c.json({ code: false, data: L("msgWarning.evnt.freqLsUseTimeErr") });
          }
          if (timeFreq < def.taskFreq) {
            return c.json({ code: false, data: formatTpl(L("msgWarning.evnt.freqLsTimeErr"), [def.taskFreq]) });
          }
        }
      }
      config[EVNT_KEY] = { ...saved, [event]: { ...(saved[event] || {}), ...data } };
      await saveConfig(c, config);
      return okMsg();
    }
    return c.json({ code: false, data: t("common.illegalRequest") });
  }

  if (tab === "type") {
    if (action === "getConfig") {
      const type = String(params.type || "");
      if (type !== "email") return c.json({ code: false, data: t("explorer.share.errorParam") });
      const gateway = await emailGatewayReady(c.env.DB);
      return c.json({
        code: true,
        data: {
          type: gateway.type === "1" ? 1 : 0,
          smtp: gateway.config.smtp || "",
          host: gateway.config.host || "",
          email: gateway.config.email || "",
          secure: gateway.config.secure || "",
          password: gateway.config.password || "",
        },
      });
    }
    if (action === "setConfig") {
      const type = String(params.type || "");
      if (!["sms", "email", "weixin", "dding", "feishu"].includes(type)) {
        return c.json({ code: false, data: t("explorer.share.errorParam") });
      }
      const data = parseDataParam(params.data);
      if (!data) return c.json({ code: false, data: t("explorer.share.errorParam") });

      if (type === "sms") return okMsg(); // 001 同样不落库
      if (type === "email") {
        const { type: emailType, tested, ...rest } = data as Record<string, any>;
        if (emailType !== undefined) await setSetting(c.env.DB, "emailType", String(emailType));
        await setSetting(c.env.DB, "email", JSON.stringify(rest));
        return okMsg();
      }
      // weixin / dding / feishu: 需要 msgGateway 插件, 未内置时按 001 提示先配置网关
      const status = Number(data.status) === 1 ? 1 : 0;
      if (status === 1) return c.json({ code: false, data: L("msgWarning.type.setAppFirst") });
      config[TYPE_KEY] = { ...(config[TYPE_KEY] || {}), [type]: 0 };
      await saveConfig(c, config);
      return okMsg();
    }
    return c.json({ code: false, data: t("common.illegalRequest") });
  }
  return c.json({ code: false, data: t("common.illegalRequest") });
}

/**
 * plugin/msgWarning/notice: 前端每 60s 轮询。
 * 先跑一次巡检(受各事件 timeFreq 限制, 不会重复告警), 再取走当前用户的待推送消息。
 * 返回 { ktips?: {event:{title,level,message[]}}, kwarn?: {...} }, 无消息时 []。
 */
export async function msgWarningNoticeHandler(c: any): Promise<Response> {
  const user: any = c.get("currentUser");
  if (!user) return c.json({ code: true, data: [] });
  await runMsgWarningTasks(c).catch(() => null);

  const rows = (await c.env.DB.prepare(
    "SELECT * FROM plugin_msgwarning_notice WHERE userID = ? AND status = 0 ORDER BY id ASC LIMIT 50"
  )
    .bind(user.id)
    .all()) as { results?: any[] };
  const list = rows.results || [];
  if (!list.length) return c.json({ code: true, data: [] });

  const out: Record<string, any> = {};
  const ids: number[] = [];
  for (const row of list) {
    ids.push(Number(row.id));
    const method = row.method === "kwarn" ? "kwarn" : "ktips";
    const bucket = out[method] || (out[method] = {});
    const item = bucket[row.event] || (bucket[row.event] = { title: row.title, level: Number(row.level), message: [] });
    item.message.push(row.message);
  }
  await c.env.DB.prepare(
    `UPDATE plugin_msgwarning_notice SET status = 1 WHERE id IN (${ids.map(() => "?").join(",")})`
  )
    .bind(...ids)
    .run();
  return c.json({ code: true, data: out });
}

/** plugin/msgWarning/autoTask: 计划任务入口, 返回本次巡检摘要 */
export async function msgWarningAutoTaskHandler(c: any): Promise<Response> {
  const summary = await runMsgWarningTasks(c).catch(() => ({ events: 0, messages: 0 }));
  return c.json({ code: true, data: summary });
}

/** plugin/msgWarning/message: 设置页"系统消息"体检; 空对象 → 前端显示"一切正常" */
export async function msgWarningMessageHandler(c: any): Promise<Response> {
  const lng = await pluginLng(c);
  const L = translator(lng);
  const config = await loadConfig(c);
  const saved = (config[EVNT_KEY] || {}) as Record<string, any>;
  const issues: string[] = [];
  for (const def of NTC_EVNT_LIST) {
    if (!PRODUCER_EVENTS.includes(def.event)) continue;
    const tz = await getTimezone(c.env, c.env.DB);
    const texts = await collectFindings(c, def.event, mergeEvnt(def, saved[def.event] || {}), L, tz).catch(
      () => [] as string[]
    );
    issues.push(...texts);
  }
  if (!issues.length) return c.json({ code: true, data: {} });
  return c.json({ code: true, data: { user: issues } });
}

/** plugin/msgWarning/sendType: 可用发送方式, 值为 '1' 才可勾选 */
export async function msgWarningSendTypeHandler(c: any): Promise<Response> {
  const email = await emailGatewayReady(c.env.DB);
  return c.json({
    code: true,
    data: { email: email.ready ? "1" : "0", weChat: "0", dingTalk: "0" },
  });
}

/** plugin/msgWarning/taskInfo: 通知中心的计划任务, 缺失时补建 (001 msgWarningSysTask) */
export async function msgWarningTaskInfoHandler(c: any): Promise<Response> {
  const db = c.env.DB;
  const findTask = async () =>
    (await db
      .prepare("SELECT * FROM system_task WHERE event = ? ORDER BY id ASC")
      .bind(MSG_WARNING_TASK_EVENT)
      .first()) as any;

  let task = await findTask().catch(() => null);
  if (!task) {
    const lng = await pluginLng(c);
    const name = lng["msgWarning.meta.name"] || "通知中心";
    const desc = lng["msgWarning.main.taskDesc"] || "系统消息通知，任务来源于【通知中心】";
    const maxRow = (await db
      .prepare("SELECT COALESCE(MAX(sort), 0) + 1 AS nextSort FROM system_task")
      .first()
      .catch(() => null)) as { nextSort?: number } | null;
    // WHERE NOT EXISTS: 并发打开两次不会建出重复任务
    await db
      .prepare(
        `INSERT INTO system_task (name, type, event, time, desc, enable, system, sort, last_time)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, 0
         WHERE NOT EXISTS (SELECT 1 FROM system_task WHERE event = ?)`
      )
      .bind(
        name, "method", MSG_WARNING_TASK_EVENT, MSG_WARNING_TASK_TIME, desc, 0, 1,
        maxRow?.nextSort ?? 1, MSG_WARNING_TASK_EVENT
      )
      .run()
      .catch(() => null);
    task = await findTask().catch(() => null);
  }
  return c.json({ code: true, data: task || null });
}
