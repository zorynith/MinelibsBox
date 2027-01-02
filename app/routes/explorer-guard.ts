/**
 * Explorer 路由通用中间件: 复刻 001 explorer/auth.class.php::autoCheck 的角色权限点拦截。
 * 供 explorer-api 与拆分出的 explorer 子路由共用。
 */
import { roleAllowsAction } from "../lib/auth-role";
import { t } from "../lib/i18n";

export async function explorerRoleGuard(c: any, next: any) {
  const user = c.get("currentUser");
  if (!user) return next();
  const segs = new URL(c.req.url).pathname.split("/").filter(Boolean);
  const act = segs[segs.length - 1] || "";
  const st = segs[segs.length - 2] || "";
  if (!act || !st) return next();
  const allowed = await roleAllowsAction(c.env.DB, user, `explorer.${st}`, act);
  if (!allowed) return c.json({ code: false, data: t("explorer.noPermissionAction") });
  return next();
}
