export function parseLooseJson(raw: string): Record<string, any> {
  // Strip comments (//... and /*...*/) and trailing commas ONLY outside string literals.
  let out = "";
  let inStr = false;
  let i = 0;
  const n = raw.length;
  while (i < n) {
    const ch = raw[i];
    if (inStr) {
      // 字符串内裸控制字符 (001 package.json 多行字符串如 fileThumb.desc) 需转义,
      // 否则 JSON.parse 报错。\n -> 换行、\t -> 制表符、\r 跳过 (CRLF)。
      if (ch === "\n") {
        out += "\\n";
        i++;
        continue;
      }
      if (ch === "\r") {
        i++;
        continue;
      }
      if (ch === "\t") {
        out += "\\t";
        i++;
        continue;
      }
      out += ch;
      if (ch === "\\" && i + 1 < n) {
        out += raw[i + 1];
        i += 2;
        continue;
      }
      if (ch === "\"") inStr = false;
      i++;
      continue;
    }
    if (ch === "\"") {
      inStr = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "/") {
      while (i < n && raw[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "*") {
      i += 2;
      while (i < n && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === ",") {
      // 跳过尾随空白与注释后再判断是否为尾逗号 (官方 waterMark/package.json 存在
      // `"attr":{...},\n // 注释\n },` 这种「逗号后跟注释再跟 }」的写法)
      let j = i + 1;
      while (j < n) {
        const c = raw[j];
        if (c === " " || c === "\t" || c === "\n" || c === "\r") {
          j++;
          continue;
        }
        if (c === "/" && raw[j + 1] === "/") {
          while (j < n && raw[j] !== "\n") j++;
          continue;
        }
        if (c === "/" && raw[j + 1] === "*") {
          j += 2;
          while (j < n && !(raw[j] === "*" && raw[j + 1] === "/")) j++;
          j += 2;
          continue;
        }
        break;
      }
      if (raw[j] === "}" || raw[j] === "]") {
        i++;
        continue;
      }
      out += ch;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return JSON.parse(out);
}
