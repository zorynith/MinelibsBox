import test from "node:test";
import assert from "node:assert/strict";
import {
  htmlEscape,
  replaceAll,
  fileOutUrl,
  fileOutRel,
  realPathOf,
  errorPage,
  officeDocType,
  officeFileTypeAlias,
  officeEditorOpt,
  officeViewerAllowExt,
  isDomainHost,
  jsDoubleEscape,
  epubAttr,
  epubJoinPath,
  b64urlText,
  b64Encode,
  b64Decode,
  renderPdfjs,
  renderKodApp,
  renderOnlyOffice,
  renderOfficeLive,
  jsEscape,
  fileStreamResponse,
} from "../../app/lib/plugin-core";
import { htmlEscape as htmlEscapeDirect, replaceAll as replaceAllDirect } from "../../app/lib/plugin-common";
import { renderPdfjs as renderPdfjsDirect } from "../../app/lib/plugin-doc-viewers";
import { renderOnlyOffice as renderOnlyOfficeDirect } from "../../app/lib/plugin-office";
import { renderKodApp as renderKodAppDirect } from "../../app/lib/plugin-apps";
import { ok as httpOk, fail as httpFail, okI18n, failI18n } from "../../app/lib/http";
import { ok as adminOk, fail as adminFail } from "../../app/lib/admin-http";

test("plugin-core keeps re-exported symbols identical to split modules", () => {
  assert.equal(htmlEscape, htmlEscapeDirect);
  assert.equal(replaceAll, replaceAllDirect);
  assert.equal(renderPdfjs, renderPdfjsDirect);
  assert.equal(renderOnlyOffice, renderOnlyOfficeDirect);
  assert.equal(renderKodApp, renderKodAppDirect);
  assert.equal(typeof renderOfficeLive, "function");
  assert.equal(typeof jsEscape, "function");
  assert.equal(typeof fileStreamResponse, "function");
});

test("plugin template and path helpers", () => {
  assert.equal(htmlEscape("<&>\"'"), "&lt;&amp;&gt;&quot;&#39;");
  assert.equal(replaceAll("a@@x@@b@@x@@", [["@@x@@", "y"]]), "ayby");
  assert.equal(jsDoubleEscape("a'b\n"), "a'b\\n");
  assert.equal(fileOutUrl("http://h/", "{source:home}/a b.txt"), "http://h/index.php?explorer/index/fileOut&path=%7Bsource%3Ahome%7D%2Fa%20b.txt");
  assert.equal(fileOutRel("{shareItemLink:abc}/x"), "/index.php?explorer/share/fileOut&shareID=abc&path=%7BshareItemLink%3Aabc%7D%2Fx");
  assert.equal(realPathOf("{source:home}/a//b"), "/a/b");
  assert.equal(realPathOf("{unknown}/x"), "/");
  assert.ok(errorPage("<x>", "msg").includes("&lt;x&gt;"));
});

test("plugin office helpers", () => {
  assert.equal(officeDocType("xlsx"), "cell");
  assert.equal(officeDocType("pptx"), "slide");
  assert.equal(officeDocType("docx"), "word");
  assert.equal(officeFileTypeAlias("docm"), "doc");
  assert.equal(officeFileTypeAlias("xlsm"), "xls");
  assert.equal(officeFileTypeAlias("pptm"), "ppt");
  assert.equal(officeFileTypeAlias("odt"), "odt");
  assert.deepEqual(officeEditorOpt({}), { chat: true, comments: true, help: true });
  assert.deepEqual(officeEditorOpt({ editorOpt: "chat,help" }), { chat: true, comments: false, help: true });
  assert.deepEqual(officeEditorOpt({ chat: "0", comments: "1" }), { chat: false, comments: true, help: true });
  assert.equal(officeViewerAllowExt({ wbFileExt: "docx, pdf" }, "wb", "pdf"), true);
  assert.equal(officeViewerAllowExt({ wbFileExt: "docx" }, "wb", "pdf"), false);
  assert.equal(isDomainHost("https://mb.example.com/"), true);
  assert.equal(isDomainHost("http://127.0.0.1/"), false);
});

test("plugin epub and base64 helpers", () => {
  assert.equal(epubAttr("<item id=\"c1\" href=\"a.xhtml\"/>", "href"), "a.xhtml");
  assert.equal(epubAttr("<item/>", "href"), "");
  assert.equal(epubJoinPath("OEBPS/Text", "../Images/a.png"), "OEBPS/Images/a.png");
  assert.equal(b64urlText("a+b/c"), "YStiL2M");
  assert.equal(b64Decode(b64Encode("中文abc")), "中文abc");
});

test("shared ok/fail helpers keep the same response envelope", () => {
  assert.deepEqual(httpOk({ a: 1 }, { b: 2 }), { code: true, data: { a: 1 }, info: { b: 2 } });
  assert.deepEqual(httpFail({ a: 1 }), { code: false, data: { a: 1 } });
  assert.deepEqual(adminOk({ a: 1 }, { b: 2 }), httpOk({ a: 1 }, { b: 2 }));
  assert.deepEqual(adminFail({ a: 1 }), httpFail({ a: 1 }));
  assert.deepEqual(okI18n("explorer.success"), { code: true, data: "操作成功" });
  assert.deepEqual(okI18n("explorer.success", "i", { more: 1 }), { code: true, data: "操作成功", info: "i", infoMore: { more: 1 } });
  assert.deepEqual(failI18n("common.invalidParam", 2, "i"), { code: 2, data: "无效的参数", info: "i" });
});
