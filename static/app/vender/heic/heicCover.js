/**
 * HEIC/HEIF 封面与预览兼容层
 *
 * 浏览器(除 Safari)无法解码 HEIC, 文件列表封面、图片预览都会是空白。
 * 这里在 <img> 加载失败时, 按需加载同目录 heic2any(libheif wasm), 把原图转成 JPEG
 * 后用 blob URL 回填, 从而让封面/预览正常显示; 转换失败则隐藏 img 退回文件类型图标。
 *
 * 依赖: heic2any.min.js (MIT) + 其内置 libheif (LGPL-3.0), 见同目录 LICENSE-heic2any.md。
 */
(function () {
  if (window.__heicCoverReady) return;
  window.__heicCoverReady = true;

  var HEIC_RE = /\.(?:heic|heif)(?=$|[?#&])/i;
  var MAX_BYTES = 80 * 1024 * 1024;
  var CONCURRENCY = 2;

  var libUrl = "";
  var libPromise = null;
  var queue = [];
  var running = 0;
  var cache = {};     // 原图 url -> 转换后的 blob url
  var inflight = {};  // 原图 url -> Promise

  var self = document.currentScript;
  if (self && self.src) libUrl = self.src.replace(/heicCover\.js(?:\?.*)?$/, "heic2any.min.js");

  function isHeicUrl(url) {
    if (!url) return false;
    var s = url;
    try {
      s = decodeURIComponent(url);
    } catch (e) {
      /* 非法转义时直接用原串判断 */
    }
    return HEIC_RE.test(s);
  }

  function loadLib() {
    if (libPromise) return libPromise;
    libPromise = new Promise(function (resolve, reject) {
      if (typeof window.heic2any === "function") return resolve(window.heic2any);
      if (!libUrl) return reject(new Error("heic2any url unknown"));
      var s = document.createElement("script");
      s.src = libUrl;
      s.async = true;
      s.onload = function () {
        typeof window.heic2any === "function" ? resolve(window.heic2any) : reject(new Error("heic2any missing"));
      };
      s.onerror = function () {
        reject(new Error("heic2any load failed"));
      };
      (document.head || document.documentElement).appendChild(s);
    });
    return libPromise;
  }

  function convert(url) {
    if (cache[url]) return Promise.resolve(cache[url]);
    if (inflight[url]) return inflight[url];
    var p = fetch(url, { credentials: "same-origin" })
      .then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.blob();
      })
      .then(function (blob) {
        if (!blob || !blob.size) throw new Error("empty file");
        if (blob.size > MAX_BYTES) throw new Error("file too large");
        return loadLib().then(function (heic2any) {
          return heic2any({ blob: blob, toType: "image/jpeg", quality: 0.85, multiple: false });
        });
      })
      .then(function (out) {
        var blob = out && out.length ? out[0] : out;
        if (!blob || typeof blob.size !== "number") throw new Error("convert failed");
        var objUrl = URL.createObjectURL(blob);
        cache[url] = objUrl;
        return objUrl;
      });
    inflight[url] = p;
    return p;
  }

  function finish(img) {
    var holder = img.parentNode;
    if (holder && holder.classList) {
      try {
        holder.classList.remove("loading");
      } catch (e) {
        /* 老浏览器无 classList.remove, 忽略 */
      }
    }
  }

  function apply(img, url) {
    convert(url)
      .then(function (objUrl) {
        img.removeAttribute("data-original");
        img.src = objUrl;
        img.style.visibility = "";
        finish(img);
      })
      .catch(function () {
        // 转换不可用时退回文件类型图标, 避免出现破图
        img.style.visibility = "hidden";
        finish(img);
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
      if (!el || el.tagName !== "IMG" || el.__heicTried) return;
      var url = el.currentSrc || el.getAttribute("src") || el.getAttribute("data-original") || "";
      if (!isHeicUrl(url)) return;
      el.__heicTried = true;
      enqueue(el, url);
    },
    true
  );

  // 供其它模块复用(如需要主动取一张 HEIC 的 JPEG 版本)
  window.heicCoverUrl = function (url) {
    return isHeicUrl(url) ? convert(url) : Promise.resolve(url);
  };
})();
