/**
 * 共享 Hono 上下文类型定义。
 * 各路由与业务模块统一从此处引用 Vars / AppContext, 避免重复声明导致类型漂移。
 */
import type { AuthUser } from "./auth";

/** Hono 上下文变量: 登录后由鉴权中间件写入 currentUser。 */
export type Vars = { currentUser: AuthUser };

/** 通用上下文别名 (对齐 001 动态调用风格)。 */
export type AppContext = any;
