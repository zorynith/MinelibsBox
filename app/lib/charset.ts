/**
 * 001 app/function/helper.function.php::get_charset / checkGBK
 *   + 001 app/controller/explorer/editor.class.php::fileGetMake / fileSave
 * 的编码探测与转码等价实现（Workers 无 mbstring，用 iconv-lite 替代）。
 */
import iconv from "iconv-lite";
import { Buffer } from "buffer";

// 001 checkGBK 的常用汉字表（用于区分 gbk 与 iso-8859-x 编码重合区间）
const GBK_COMMON_CHARS =
  "的一了是我不在人们有他这上着个地到大里说就去子得也和那要下看天时过出小么起你都把好还多没为又可家学只以主会样年想能生同老中十从自面前头道它后然走很像见两用她国动进成回什边作对开而己些现山民候经发工向事命给长水几义三声于高正妈手知理眼志点心战二问但身方实吃做叫当住听革打呢真党全才四已所敌之最光产情路分总条白话东席次亲如被花口放儿常西气五第使写军吧文运再果怎定许快明行因别飞外树物活部门无往船望新带队先力完间却站代员机更九您每风级跟笑啊孩万少直意夜比阶连车重便斗马哪化太指变社似士者干石满日决百原拿群究各六本思解立河爸村八难早论吗根共让相研今其书坐接应关信觉死步反处记将千找争领或师结块跑谁草越字加脚紧爱等习阵怕月青半火法题建赶位唱海七女任件感准张团屋爷离色脸片科倒睛利世病刚且由送切星导晚表够整认响雪流未场该并底深刻平伟忙提确近亮轻讲农古黑告界拉名呀土清阳照办史改历转画造嘴此治北必服雨穿父内识验传业菜爬睡兴形量咱观苦体众通冲合破友度术饭公旁房极南枪读沙岁线野坚空收算至政城劳落钱特围弟胜教热展包歌类渐强数乡呼性音答哥际旧神座章帮啦受系令跳非何牛取入岸敢掉忽种装顶急林停息句娘区衣般报叶压母慢叔背细的";

// 001 checkGBK 命中的二字节 GBK 序列集合
const GBK_COMMON_BYTES = new Set<string>();
{
  const enc = iconv.encode(GBK_COMMON_CHARS, "gbk");
  for (let i = 0; i + 1 < enc.length; i += 2) {
    GBK_COMMON_BYTES.add(`${enc[i]},${enc[i + 1]}`);
  }
}

/** 001 checkGBK：原文中命中常用字 ≥3 个即判定为 GBK。 */
function checkGBK(bytes: Uint8Array): boolean {
  let hits = 0;
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    if (GBK_COMMON_BYTES.has(`${bytes[i]},${bytes[i + 1]}`)) {
      hits++;
      if (hits >= 3) return true;
    }
  }
  return false;
}

/**
 * 把前端（PHP mbstring 风格）的编码名归一化为 iconv-lite 可用的标签。
 * 无法识别的返回 null（调用方按默认 utf-8 处理）。
 */
export function normalizeCharset(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  if (!s || s === "auto" || s === "ascii") return null;
  // iconv-lite 不识别 ISO-2022-JP，001 支持；utf-8 兜底不会抛错
  if (s.replace(/[-_ ]/g, "") === "iso2022jp") return "utf-8";
  // iconv-lite 对 utf-16 需显式带 BOM 或用别名；用 utf-16le 兼容无 BOM 文件
  return iconv.encodingExists(s) ? s : null;
}

/** 严格按 UTF-8 校验（拒绝非法字节序列）。 */
function isValidUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * 001 get_charset：BOM 优先 → UTF-8 严格校验 → GBK/GB18030 常用字启发式 → utf-8 兜底。
 * 返回小写编码名（与 001 返回值风格一致）。
 */
export function detectCharset(bytes: Uint8Array): string {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf-8";
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xfe && bytes[2] === 0x00 && bytes[3] === 0x00) return "utf-32le";
  if (bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0xfe && bytes[3] === 0xff) return "utf-32be";
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  if (bytes.length === 0) return "utf-8";
  if (isValidUtf8(bytes)) return "utf-8";
  // 001：cp936/euc-cn 有交叉，优先用常用字表判 gbk
  if (checkGBK(bytes)) return "gbk";
  return "utf-8";
}

/**
 * 001 fileGetMake：按 charset 把原始字节解码为 UTF-8 文本。
 * charset 为空/AUTO 时自动探测；返回实际使用的编码名供前端回显。
 */
export function decodeBytesToUtf8(bytes: Uint8Array, charsetRaw?: unknown): { content: string; charset: string } {
  const explicit = normalizeCharset(charsetRaw);
  const charset = explicit || detectCharset(bytes);
  if (charset === "utf-8") {
    return { content: new TextDecoder("utf-8").decode(bytes), charset: "utf-8" };
  }
  try {
    return { content: iconv.decode(Buffer.from(bytes), charset), charset };
  } catch {
    return { content: new TextDecoder("utf-8").decode(bytes), charset: "utf-8" };
  }
}

/**
 * 001 fileSave（$charset = $charsetSave ? $charsetSave : $charset）：
 * 把编辑器返回的 UTF-8 文本编码为目标编码字节；utf-8/ascii 直接写 UTF-8。
 */
export function encodeUtf8ToBytes(text: string, charsetRaw?: unknown): Uint8Array {
  const charset = normalizeCharset(charsetRaw);
  if (!charset || charset === "utf-8") return new TextEncoder().encode(text);
  try {
    return new Uint8Array(iconv.encode(text, charset));
  } catch {
    return new TextEncoder().encode(text);
  }
}
