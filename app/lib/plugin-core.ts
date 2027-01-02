/**
 * Plugin core 聚合入口。
 *
 * 已按职责拆分:
 *  - plugin-common.ts      公共辅助/资源常量/文件流令牌
 *  - plugin-doc-viewers.ts PDF/EPUB/OfficeViewer/EML/WebODF/SimpleClock
 *  - plugin-office.ts      OnlyOffice/OfficeLive
 *  - plugin-apps.ts        AutoViewer/KodApp/Drawio/Photopea/Bisheng
 */
export * from "./plugin-common";
export * from "./plugin-doc-viewers";
export * from "./plugin-office";
export * from "./plugin-apps";
export { jsEscape } from "../lib/plugins";
export { fileStreamResponse } from "../lib/file-stream";
