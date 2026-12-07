/**
 * 文件封面(缩略图)浏览器端转换层
 *
 * Worker 里没有 ImageMagick/Imaginary/ffmpeg, 服务端只能把原文件丢给浏览器。
 * 这里在 <img> 加载失败时按扩展名选择解码器, 把原文件转成 JPEG 缩略图后回填,
 * 从而让 heic / tif / tga / ppm / psd / pdf / 字体 等格式也有封面。
 *
 * 依赖(按需懒加载, 全部在 ./lib/ 下):
 *   heic2any.min.js   MIT + 内置 libheif(LGPL-3.0)   heic/heif
 *   UTIF.js           MIT                            tif/tiff
 *   ag-psd.bundle.js  MIT                            psd/psb
 *   pdfjs            复用 plugins/pdfjs 构建产物      pdf
 * 许可证见同目录 lib/LICENSE-*。
 */
(function () {
  if (window.__coverConvertReady) return;
  window.__coverConvertReady = true;

  var MAX_BYTES = 80 * 1024 * 1024; // 超过则不做封面, 直接退回图标
  var MAX_EDGE = 640;               // 缩略图最长边
  var CONCURRENCY = 2;

  var base = ""; // 本脚本所在目录, 依赖库相对它定位
  var me = document.currentScript;
  if (me && me.src) base = me.src.replace(/coverConvert\.js(?:\?.*)?$/, "");

  var EXT_RE = /\.([a-z0-9]{2,5})$/i;
  var cache = {};    // 原文件 url -> 缩略图 blob url
  var inflight = {}; // 原文件 url -> Promise
  var loading = {};  // 依赖库 url -> Promise
  var queue = [];
  var running = 0;

  /* ---------------- 基础设施 ---------------- */

  function extOf(url) {
    var raw = String(url || "");
    // 封面 URL 形如 index.php?explorer/index/fileOut&path=%2Fa.pdf&etag=1,
    // 必须先取 path 参数再判扩展名, 否则会误判成 URL 自身的 .php
    var m = /[?&]path=([^&#]*)/i.exec(raw);
    var target = m ? m[1] : raw.replace(/[?#].*$/, "");
    try {
      target = decodeURIComponent(target);
    } catch (e) {
      /* 非法转义按原串判断 */
    }
    var ext = EXT_RE.exec(target.replace(/[?#].*$/, ""));
    return ext ? ext[1].toLowerCase() : "";
  }

  function loadScript(url) {
    if (loading[url]) return loading[url];
    loading[url] = new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = url;
      s.async = true;
      s.onload = function () {
        resolve();
      };
      s.onerror = function () {
        // 失败不要缓存: 一次网络抖动不应让本页后续所有同类封面全部失败
        delete loading[url];
        reject(new Error("load failed: " + url));
      };
      (document.head || document.documentElement).appendChild(s);
    });
    return loading[url];
  }

  function makeCanvas(w, h) {
    var c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(w || 1));
    c.height = Math.max(1, Math.round(h || 1));
    return c;
  }

  /** 等比缩小到 MAX_EDGE 以内 */
  function fitCanvas(src) {
    var w = src.width || 1;
    var h = src.height || 1;
    var scale = Math.min(1, MAX_EDGE / Math.max(w, h));
    if (scale >= 1) return src;
    var c = makeCanvas(w * scale, h * scale);
    var ctx = c.getContext("2d");
    ctx.drawImage(src, 0, 0, c.width, c.height);
    return c;
  }

  function canvasFromRgba(rgba, w, h) {
    var c = makeCanvas(w, h);
    var ctx = c.getContext("2d");
    var img = ctx.createImageData(c.width, c.height);
    img.data.set(rgba.subarray ? rgba.subarray(0, img.data.length) : rgba);
    ctx.putImageData(img, 0, 0);
    return c;
  }

  function blobToCanvas(blob) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(blob);
      var img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        resolve(fitCanvas(img));
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(new Error("image decode failed"));
      };
      img.src = url;
    });
  }

  function canvasToUrl(canvas) {
    return new Promise(function (resolve, reject) {
      var c = fitCanvas(canvas);
      if (!c.toBlob) return reject(new Error("no toBlob"));
      c.toBlob(
        function (blob) {
          if (!blob) return reject(new Error("toBlob failed"));
          resolve(URL.createObjectURL(blob));
        },
        "image/jpeg",
        0.85
      );
    });
  }

  /* ---------------- 各格式解码器 ---------------- */

  // heic / heif
  // 优先 heic-to(内置 libheif 较新, 支持带 tmap 增益图的 HDR HEIC; iPhone 新机型照片常见),
  // 失败再退回 heic2any(体积小, 但老版 libheif 对 tmap 会报 ERR_LIBHEIF format not supported)。
  function decodeHeic(buf) {
    return loadScript(base + "lib/heic-to.js")
      .then(function () {
        if (typeof window.HeicTo !== "function") throw new Error("HeicTo missing");
        return window.HeicTo({ blob: new Blob([buf]), type: "image/jpeg", quality: 0.85 });
      })
      .catch(function () {
        return loadScript(base + "lib/heic2any.min.js").then(function () {
          return window.heic2any({ blob: new Blob([buf]), toType: "image/jpeg", quality: 0.85, multiple: false });
        });
      })
      .then(function (out) {
        var blob = out && out.length ? out[0] : out;
        if (!blob) throw new Error("heic convert failed");
        return blobToCanvas(blob);
      });
  }

  // tif / tiff: 取面积最大的一帧(多页 TIFF 常见)
  function decodeTiff(buf) {
    return loadScript(base + "lib/UTIF.js").then(function () {
      var IFD = window.UTIF;
      var ifds = IFD.decode(buf);
      if (!ifds || !ifds.length) throw new Error("tiff: no ifd");
      var best = ifds[0];
      var bestArea = 0;
      for (var i = 0; i < ifds.length; i++) {
        var area = (ifds[i].width || 0) * (ifds[i].height || 0);
        if (area > bestArea) {
          bestArea = area;
          best = ifds[i];
        }
      }
      IFD.decodeImage(buf, best, ifds);
      var rgba = IFD.toRGBA8(best);
      if (!rgba || !rgba.length) throw new Error("tiff: empty");
      return canvasFromRgba(rgba, best.width, best.height);
    });
  }

  // tga: 支持 2/10(真彩) 与 3/11(灰度), 24/32bpp
  function decodeTga(buf) {
    var d = new Uint8Array(buf);
    if (d.length < 18) throw new Error("tga: header");
    var idLen = d[0];
    var cmapType = d[1];
    var type = d[2];
    var w = d[12] | (d[13] << 8);
    var h = d[14] | (d[15] << 8);
    var bpp = d[16];
    var desc = d[17];
    if (cmapType !== 0 || !w || !h) throw new Error("tga: unsupported");
    var pos = 18 + idLen + cmapType * 0;
    var bytesPP = bpp >> 3;
    if (bytesPP !== 3 && bytesPP !== 4 && bytesPP !== 1) throw new Error("tga: bpp");
    var total = w * h;
    var pixels = new Uint8Array(total * 3);
    var rle = type === 10 || type === 11;
    var gray = type === 3 || type === 11;
    var i = 0;
    function put(r, g, b) {
      var o = i * 3;
      pixels[o] = r;
      pixels[o + 1] = g;
      pixels[o + 2] = b;
      i++;
    }
    function readPixel() {
      var off = pos;
      pos += bytesPP;
      if (gray) {
        var v = d[off];
        put(v, v, v);
      } else {
        put(d[off + 2], d[off + 1], d[off]);
      }
    }
    while (i < total) {
      if (!rle) {
        readPixel();
        continue;
      }
      var head = d[pos++];
      var count = (head & 0x7f) + 1;
      if (head & 0x80) {
        var off = pos;
        pos += bytesPP;
        var r, g, b;
        if (gray) {
          r = g = b = d[off];
        } else {
          r = d[off + 2];
          g = d[off + 1];
          b = d[off];
        }
        for (var k = 0; k < count && i < total; k++) put(r, g, b);
      } else {
        for (var j = 0; j < count && i < total; j++) readPixel();
      }
    }
    var canvas = makeCanvas(w, h);
    var ctx = canvas.getContext("2d");
    var img = ctx.createImageData(w, h);
    var flipY = !(desc & 0x20);
    for (var y = 0; y < h; y++) {
      var srcRow = (flipY ? y : h - 1 - y) * w * 3;
      var dstRow = y * w * 4;
      for (var x = 0; x < w; x++) {
        var s = srcRow + x * 3;
        var t = dstRow + x * 4;
        img.data[t] = pixels[s];
        img.data[t + 1] = pixels[s + 1];
        img.data[t + 2] = pixels[s + 2];
        img.data[t + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return canvas;
  }

  // ppm/pgm/pbm (P2 P3 P5 P6)
  function decodePnm(buf) {
    var d = new Uint8Array(buf);
    var pos = 0;
    var fields = [];
    function skip() {
      while (pos < d.length) {
        var c = d[pos];
        if (c === 35) {
          while (pos < d.length && d[pos] !== 10) pos++;
        } else if (c === 32 || c === 9 || c === 10 || c === 13) {
          pos++;
        } else break;
      }
    }
    skip();
    var magic = String.fromCharCode(d[pos++], d[pos++]);
    for (var f = 0; f < 3; f++) {
      skip();
      var start = pos;
      while (pos < d.length && d[pos] > 32) pos++;
      fields.push(parseInt(String.fromCharCode.apply(null, d.subarray(start, pos)), 10));
    }
    var w = fields[0];
    var h = fields[1];
    var maxv = fields[2] || 255;
    if (!w || !h) throw new Error("pnm: size");
    var canvas = makeCanvas(w, h);
    var ctx = canvas.getContext("2d");
    var img = ctx.createImageData(w, h);
    var ascii = magic === "P2" || magic === "P3";
    var gray = magic === "P2" || magic === "P5";
    var scale = 255 / (maxv || 255);
    var vals = 0;
    var need = w * h * (gray ? 1 : 3);
    function nextVal() {
      if (ascii) {
        skip();
        var s = pos;
        while (pos < d.length && d[pos] > 32) pos++;
        return parseInt(String.fromCharCode.apply(null, d.subarray(s, pos)), 10) * scale;
      }
      if (gray) return d[pos++] * scale;
      var v = (d[pos] << 8) | d[pos + 1];
      pos += 2;
      return v / (maxv >= 256 ? 1 : 1) * (maxv >= 256 ? 255 / maxv : 1);
    }
    for (var p = 0; p < w * h; p++) {
      var t = p * 4;
      if (gray) {
        var g = nextVal();
        img.data[t] = img.data[t + 1] = img.data[t + 2] = g;
      } else {
        img.data[t] = nextVal();
        img.data[t + 1] = nextVal();
        img.data[t + 2] = nextVal();
      }
      img.data[t + 3] = 255;
      vals += gray ? 1 : 3;
      if (vals >= need) break;
    }
    ctx.putImageData(img, 0, 0);
    return canvas;
  }

  // psd / psb
  function decodePsd(buf) {
    return loadScript(base + "lib/ag-psd.bundle.js").then(function () {
      var psd = window.agPsd.readPsd(new DataView(buf), {
        skipLayerImageData: true,
        skipThumbnail: false,
        skipLinkedFilesData: true,
      });
      if (psd && psd.canvas) return psd.canvas;
      if (psd && psd.imageData) {
        return canvasFromRgba(psd.imageData.data, psd.imageData.width, psd.imageData.height);
      }
      throw new Error("psd: no image");
    });
  }

  // pdf: 渲染第 1 页 (直接给 pdf.js URL, 由它按 Range 只取首页需要的分片)
  function decodePdf(url) {
    var pdfBase = base;
    try {
      // base 形如 <static>/app/vender/thumb/, 向上三级即静态站根
      pdfBase = new URL("../../../plugins/pdfjs/static/pdfjs/", base).href;
    } catch (e) {
      pdfBase = base.replace(/app\/vender\/thumb\/$/, "plugins/pdfjs/static/pdfjs/");
    }
    var buildDir = pdfBase + "build/";
    var webDir = pdfBase + "web/";
    return loadScript(buildDir + "pdf.js")
      .then(function () {
        var lib = window.pdfjsLib;
        if (!lib) throw new Error("pdfjs missing");
        try {
          lib.GlobalWorkerOptions.workerSrc = buildDir + "pdf.worker.js";
        } catch (e) {
          /* 老版本无该字段 */
        }
        return lib.getDocument({
          // 用 url 而不是整包 data: fileOut 已支持 Range/206, pdf.js 只会取渲染首页
          // 需要的分片(几十 MB 的 PDF 通常只需几百 KB), 明显省流量和解析时间。
          url: url,
          rangeChunkSize: 262144,
          disableAutoFetch: true,
          // 必须同时关掉流式: 否则 pdf.js 会先用一个不带 Range 的整包 GET 探测
          // Accept-Ranges 并把它当作 full stream, 整本文件照样被下载(实测 8.4MB 全下)。
          disableStream: true,
          // 静态资源在独立域, pdf.js 跨域时改用 blob worker, 相对默认值(../web/...)无法解析,
          // 必须显式给绝对地址: cmaps 决定中日韩 CID 字体能否解码, standard_fonts 决定
          // 未嵌入的标准 14 字体能否显示, wasm 用于 ICC 色彩转换。
          cMapUrl: webDir + "cmaps/",
          cMapPacked: true,
          standardFontDataUrl: webDir + "standard_fonts/",
          wasmUrl: webDir + "wasm/",
          isEvalSupported: false,
        }).promise;
      })
      .then(function (doc) {
        return doc
          .getPage(1)
          .then(function (page) {
            var vp = page.getViewport({ scale: 1 });
            var scale = Math.min(1.5, MAX_EDGE / Math.max(vp.width, vp.height));
            vp = page.getViewport({ scale: Math.max(scale, 0.2) });
            var c = makeCanvas(vp.width, vp.height);
            return page.render({ canvasContext: c.getContext("2d"), viewport: vp }).promise.then(function () {
              return c;
            });
          })
          .then(function (canvas) {
            try {
              doc.destroy();
            } catch (e) {
              /* ignore */
            }
            return canvas;
          });
      });
  }
  decodePdf.useUrl = true;

  // ttf/otf/woff/woff2: 用字体自身渲染一个样张
  function decodeFont(buf) {
    if (!window.FontFace) return Promise.reject(new Error("no FontFace"));
    var name = "mbCoverFont" + Math.random().toString(36).slice(2);
    var face = new window.FontFace(name, buf);
    return face
      .load()
      .then(function (f) {
        document.fonts.add(f);
        var c = makeCanvas(MAX_EDGE, Math.round(MAX_EDGE * 0.62));
        var ctx = c.getContext("2d");
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, c.width, c.height);
        ctx.fillStyle = "#333333";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.font = "120px " + name;
        ctx.fillText("Aa", c.width * 0.28, c.height * 0.45);
        ctx.font = "56px " + name;
        ctx.fillText("字体预览 Aa 0123", c.width * 0.5, c.height * 0.78);
        try {
          document.fonts["delete"](f);
        } catch (e) {
          /* ignore */
        }
        return c;
      })
      .catch(function (err) {
        throw err;
      });
  }

  var DECODERS = {
    heic: decodeHeic,
    heif: decodeHeic,
    tif: decodeTiff,
    tiff: decodeTiff,
    tga: decodeTga,
    ppm: decodePnm,
    pgm: decodePnm,
    pbm: decodePnm,
    pnm: decodePnm,
    psd: decodePsd,
    psb: decodePsd,
    pdf: decodePdf,
    ttf: decodeFont,
    otf: decodeFont,
    woff: decodeFont,
    woff2: decodeFont,
  };

  /* ---------------- 调度 ---------------- */

  function convert(url) {
    if (cache[url]) return Promise.resolve(cache[url]);
    if (inflight[url]) return inflight[url];
    var ext = extOf(url);
    var dec = DECODERS[ext];
    if (!dec) return Promise.reject(new Error("unsupported ext: " + ext));
    var p;
    if (dec.useUrl) {
      // 解码器自带分片加载(pdf.js Range), 不要把整个文件读进内存
      p = Promise.resolve().then(function () {
        return dec(url);
      });
    } else {
      p = fetch(url, { credentials: "same-origin" })
        .then(function (res) {
          if (!res.ok) throw new Error("HTTP " + res.status);
          return res.blob();
        })
        .then(function (blob) {
          if (!blob || !blob.size) throw new Error("empty file");
          if (blob.size > MAX_BYTES) throw new Error("file too large");
          return blob.arrayBuffer().then(function (buf) {
            return dec(buf);
          });
        });
    }
    p = p
      .then(canvasToUrl)
      .then(function (objUrl) {
        cache[url] = objUrl;
        return objUrl;
      });
    inflight[url] = p;
    // 失败后移除, 否则同一 URL 在本页内会一直命中失败的 Promise
    p.catch(function () {
      delete inflight[url];
    });
    return p;
  }

  function finish(img) {
    var holder = img.parentNode;
    if (holder && holder.classList) {
      try {
        holder.classList.remove("loading");
      } catch (e) {
        /* 老浏览器忽略 */
      }
    }
  }

  /** 退回文件类型图标(与列表自身 loadImage 的失败处理保持一致, 避免残留空白块) */
  function fallbackIcon(img) {
    var holder = img.parentNode; // .picture.ico
    var ico = holder && holder.parentNode; // .path-ico
    if (ico) {
      var icon = ico.querySelector(".x-item-icon");
      if (icon && icon.classList) icon.classList.remove("hidden");
    }
    finish(img);
    if (holder && holder.parentNode) holder.parentNode.removeChild(holder);
  }

  function apply(img, url) {
    convert(url)
      .then(function (objUrl) {
        img.removeAttribute("data-original");
        img.src = objUrl;
        img.style.visibility = "";
        finish(img);
        var ico = img.parentNode && img.parentNode.parentNode;
        if (ico && ico.classList) ico.classList.add("path-ico-image");
      })
      .catch(function () {
        // 无法转换时退回文件类型图标, 避免裂图
        img.style.visibility = "hidden";
        fallbackIcon(img);
      })
      .then(function () {
        running--;
        next();
      });
  }

  function next() {
    while (running < CONCURRENCY && queue.length) {
      var job = queue.shift();
      running++;
      apply(job[0], job[1]);
    }
  }

  function enqueue(img, url) {
    queue.push([img, url]);
    next();
  }

  document.addEventListener(
    "error",
    function (e) {
      var el = e.target;
      if (!el || el.tagName !== "IMG" || el.__coverTried) return;
      var url = el.currentSrc || el.getAttribute("src") || el.getAttribute("data-original") || "";
      if (!url || !DECODERS[extOf(url)]) return;
      el.__coverTried = true;
      enqueue(el, url);
    },
    true
  );

  /**
   * 列表缩略图接管。
   *
   * 文件列表渲染完成后会给 `img.lazyload-ready[data-original]` 做一次预加载:
   * 用一个游离的 <img>(不在文档里) 试探原文件, 非图片格式必然 error, 回调里
   * 直接把封面容器 `.picture` 删除并露出类型图标 —— 那个游离元素不参与文档事件流,
   * 上面 document 级 error 监听收不到, 真正的 <img> 也从未被赋 src,
   * 结果是 pdf/psd/tif/heic 这类格式永远只显示图标(先出现一块空白再变图标)。
   *
   * 这里在 DOM 插入的微任务阶段抢先摘掉 `lazyload-ready`, 让列表的预加载跳过该元素,
   * 再由本模块转码后回填 src。预加载是 setTimeout 50ms 的宏任务, 时序上必然晚于这里。
   */
  function adopt(img) {
    if (!img || img.__coverTried) return;
    if (img.classList && !img.classList.contains("lazyload-ready")) return;
    var url = img.getAttribute("data-original") || "";
    if (!url || !DECODERS[extOf(url)]) return;
    img.__coverTried = true;
    if (img.classList) img.classList.remove("lazyload-ready");
    enqueue(img, url);
  }

  function adoptAll(root) {
    if (!root || root.nodeType !== 1) return;
    if (root.tagName === "IMG") {
      adopt(root);
      return;
    }
    if (!root.querySelectorAll) return;
    var list = root.querySelectorAll("img.lazyload-ready[data-original]");
    for (var i = 0; i < list.length; i++) adopt(list[i]);
  }

  if (window.MutationObserver) {
    new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        var added = records[i].addedNodes;
        for (var j = 0; j < added.length; j++) adoptAll(added[j]);
      }
    }).observe(document.documentElement, { childList: true, subtree: true });
  }

  // 供其它模块主动取缩略图
  window.coverConvertUrl = function (url) {
    return DECODERS[extOf(url)] ? convert(url) : Promise.resolve(url);
  };
})();
