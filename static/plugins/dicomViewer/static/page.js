define(function(require, exports){
	/**
	 * DICOM 医学影像预览: dicom-parser 解析数据集, 本文件负责
	 * 像素数据提取(未压缩 / RLE / JPEG 基线)、窗宽窗位映射与多帧浏览。
	 */
	'use strict';

	var PREFIX = 'dicomViewer';

	function T(key, def){
		var pack = window.LNG || {};
		var v = pack[PREFIX + '.' + key];
		return (v === undefined || v === null || v === '') ? def : v;
	}

	function esc(s){
		return String(s == null ? '' : s).replace(/[&<>"]/g, function(c){
			return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];
		});
	}

	var CSS = [
		'.dc-wrap{display:flex;flex-direction:column;width:100%;height:100%;background:#0f1114;color:#d8d9dc;font-size:13px;overflow:hidden;}',
		'.dc-wrap *{box-sizing:border-box;}',
		'.dc-bar{flex:0 0 auto;display:flex;align-items:center;gap:10px;padding:6px 10px;background:#1d2025;border-bottom:1px solid #07080a;flex-wrap:wrap;}',
		'.dc-group{display:flex;align-items:center;gap:6px;}',
		'.dc-grow{flex:1 1 auto;justify-content:center;}',
		'.dc-btn{height:26px;min-width:28px;padding:0 9px;border:1px solid #333841;border-radius:4px;background:#2a2f36;color:#d8d9dc;cursor:pointer;font-size:12px;line-height:1;}',
		'.dc-btn:hover{background:#363c45;}',
		'.dc-wl{font-family:Menlo,Consolas,monospace;color:#8fb6f0;font-size:12px;white-space:nowrap;}',
		'.dc-stage{position:relative;flex:1 1 auto;overflow:hidden;background:#000;cursor:crosshair;}',
		'.dc-stage.grab{cursor:grab;}',
		'.dc-stage.grabbing{cursor:grabbing;}',
		'.dc-canvas{position:absolute;left:50%;top:50%;transform-origin:center center;max-width:none;max-height:none;image-rendering:auto;}',
		'.dc-mask{position:absolute;left:0;top:0;right:0;bottom:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;background:rgba(10,11,13,.9);z-index:3;}',
		'.dc-mask.hide{display:none;}',
		'.dc-spin{width:30px;height:30px;border:3px solid #3a3f47;border-top-color:#25a9c0;border-radius:50%;animation:dc-spin .9s linear infinite;}',
		'@keyframes dc-spin{to{transform:rotate(360deg);}}',
		'.dc-status{color:#c9cbd0;text-align:center;padding:0 24px;line-height:1.7;max-width:600px;word-break:break-word;}',
		'.dc-status .dc-err{color:#ff9a92;}',
		'.dc-status .dc-dim{color:#8d9098;font-size:12px;}',
		'.dc-panel{position:absolute;top:0;right:0;bottom:0;width:320px;max-width:84%;background:rgba(22,24,28,.97);border-left:1px solid #07080a;overflow:auto;padding:10px 12px;z-index:4;display:none;}',
		'.dc-panel.show{display:block;}',
		'.dc-panel table{width:100%;border-collapse:collapse;}',
		'.dc-panel td{padding:4px 2px;vertical-align:top;border-bottom:1px solid #262b31;word-break:break-all;}',
		'.dc-panel td:first-child{color:#868a92;width:96px;white-space:nowrap;}',
		'.dc-panel h4{margin:0 0 8px;font-size:13px;color:#e6e7ea;}',
		'.dc-frames{position:absolute;left:0;right:0;bottom:0;display:none;align-items:center;gap:10px;padding:6px 14px 10px;background:linear-gradient(rgba(0,0,0,0),rgba(0,0,0,.65));z-index:2;}',
		'.dc-frames.show{display:flex;}',
		'.dc-frames input{flex:1 1 auto;}',
		'.dc-frames span{font-family:Menlo,Consolas,monospace;font-size:12px;color:#b9bbc0;min-width:56px;text-align:right;}'
	].join('');

	var styleInjected = false;
	function injectStyle(){
		if(styleInjected) return;
		styleInjected = true;
		try{
			if(!document.getElementById(PREFIX + '-css')){
				var s = document.createElement('style');
				s.id = PREFIX + '-css';
				s.appendChild(document.createTextNode(CSS));
				document.head.appendChild(s);
			}
		}catch(e){ /* ignore */ }
	}

	var HTML = [
		'<div class="dc-wrap">',
		'<div class="dc-bar">',
		'	<div class="dc-group">',
		'		<button type="button" class="dc-btn" data-act="out" title="' + T('zoomOut', '缩小') + '">&minus;</button>',
		'		<button type="button" class="dc-btn" data-act="in" title="' + T('zoomIn', '放大') + '">+</button>',
		'		<button type="button" class="dc-btn" data-act="fit">' + T('fit', '适应窗口') + '</button>',
		'		<button type="button" class="dc-btn" data-act="one">1:1</button>',
		'		<button type="button" class="dc-btn" data-act="invert" title="' + T('invert', '反相') + '">&#9680;</button>',
		'	</div>',
		'	<div class="dc-group dc-grow">',
		'		<span class="dc-wl"></span>',
		'	</div>',
		'	<div class="dc-group">',
		'		<button type="button" class="dc-btn" data-preset="default">' + T('preset.default', '默认') + '</button>',
		'		<button type="button" class="dc-btn" data-preset="soft">' + T('preset.soft', '软组织') + '</button>',
		'		<button type="button" class="dc-btn" data-preset="lung">' + T('preset.lung', '肺窗') + '</button>',
		'		<button type="button" class="dc-btn" data-preset="bone">' + T('preset.bone', '骨窗') + '</button>',
		'		<button type="button" class="dc-btn" data-act="meta">' + T('info', '信息') + '</button>',
		'	</div>',
		'</div>',
		'<div class="dc-stage">',
		'	<canvas class="dc-canvas"></canvas>',
		'	<div class="dc-frames"><input type="range" min="0" max="0" step="1" value="0"><span></span></div>',
		'	<div class="dc-mask"><div class="dc-spin"></div><div class="dc-status"></div></div>',
		'	<div class="dc-panel"></div>',
		'</div>',
		'</div>'
	].join('\n');

	var RLE_UID = '1.2.840.10008.1.2.5';

	var TS_NAME = {
		'1.2.840.10008.1.2': 'Implicit VR Little Endian',
		'1.2.840.10008.1.2.1': 'Explicit VR Little Endian',
		'1.2.840.10008.1.2.1.99': 'Deflated Explicit VR Little Endian',
		'1.2.840.10008.1.2.2': 'Explicit VR Big Endian',
		'1.2.840.10008.1.2.4.50': 'JPEG Baseline',
		'1.2.840.10008.1.2.4.51': 'JPEG Extended',
		'1.2.840.10008.1.2.4.57': 'JPEG Lossless',
		'1.2.840.10008.1.2.4.70': 'JPEG Lossless SV1',
		'1.2.840.10008.1.2.4.80': 'JPEG-LS Lossless',
		'1.2.840.10008.1.2.4.81': 'JPEG-LS Near-lossless',
		'1.2.840.10008.1.2.4.90': 'JPEG 2000 Lossless',
		'1.2.840.10008.1.2.4.91': 'JPEG 2000',
		'1.2.840.10008.1.2.4.92': 'JPEG 2000 Part 2 Lossless',
		'1.2.840.10008.1.2.4.93': 'JPEG 2000 Part 2',
		'1.2.840.10008.1.2.5': 'RLE Lossless'
	};

	function tagStr(ds, tag){
		try{
			var v = ds.string(tag);
			return v == null ? '' : String(v).trim();
		}catch(e){ return ''; }
	}

	function tagNum(ds, tag, def){
		try{
			var v = ds.uint16(tag);
			return (typeof v === 'number' && !isNaN(v)) ? v : def;
		}catch(e){ return def; }
	}

	function tagFloat(ds, tag, def){
		var s = tagStr(ds, tag);
		if(!s) return def;
		var v = parseFloat(s.split('\\')[0]);
		return isFinite(v) ? v : def;
	}

	/** 解 RLE(PackBits) 段到目标缓冲区 */
	function unpackRLE(src, start, dst, length){
		var i = start, o = 0, end = length;
		while(o < end && i < src.length){
			var ctrl = src[i++];
			if(ctrl < 128){
				var n = ctrl + 1;
				while(n-- > 0 && o < end){ dst[o++] = src[i++]; }
			}else if(ctrl > 128){
				var cnt = 257 - ctrl;
				var val = src[i++];
				while(cnt-- > 0 && o < end){ dst[o++] = val; }
			}
			// ctrl === 128 为 noop
		}
	}

	/** RLE Lossless 解出一帧的像素值 */
	function decodeRLE(frame, rows, cols, samples, bits, signed){
		var segCount = samples * (bits === 8 ? 1 : 2);
		var planeLen = rows * cols;
		var dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
		var planes = [];
		for(var s = 0; s < segCount; s++){
			if(4 + s * 4 + 4 > frame.byteLength) break;
			var off = dv.getUint32(4 + s * 4, true);
			var plane = new Uint8Array(planeLen);
			unpackRLE(frame, off, plane, planeLen);
			planes.push(plane);
		}
		if(planes.length < segCount){
			throw new Error('RLE segments incomplete');
		}

		if(bits === 8){
			if(samples === 1) return planes[0];
			var out8 = new Uint8Array(planeLen * samples);
			for(var p = 0, k = 0; p < planeLen; p++){
				for(var c = 0; c < samples; c++){ out8[k++] = planes[c][p]; }
			}
			return out8;
		}

		var out16 = new Uint16Array(planeLen * samples);
		for(var p2 = 0, k2 = 0; p2 < planeLen; p2++){
			for(var c2 = 0; c2 < samples; c2++){
				// 16bit 每采样点两个段: 高字节在前, 低字节在后
				out16[k2++] = (planes[c2 * 2][p2] << 8) | planes[c2 * 2 + 1][p2];
			}
		}
		return signed ? new Int16Array(out16.buffer) : out16;
	}

	function blobToImageData(blob){
		if(window.createImageBitmap){
			return createImageBitmap(blob).then(function(bmp){
				var c = document.createElement('canvas');
				c.width = bmp.width;
				c.height = bmp.height;
				var ctx = c.getContext('2d');
				ctx.drawImage(bmp, 0, 0);
				if(bmp.close) bmp.close();
				return ctx.getImageData(0, 0, c.width, c.height);
			});
		}
		return new Promise(function(resolve, reject){
			var url = URL.createObjectURL(blob);
			var img = new Image();
			img.onload = function(){
				var c = document.createElement('canvas');
				c.width = img.naturalWidth;
				c.height = img.naturalHeight;
				c.getContext('2d').drawImage(img, 0, 0);
				URL.revokeObjectURL(url);
				resolve(c.getContext('2d').getImageData(0, 0, c.width, c.height));
			};
			img.onerror = function(){
				URL.revokeObjectURL(url);
				reject(new Error('bitmap decode failed'));
			};
			img.src = url;
		});
	}

	return function(bases, file){
		injectStyle();

		var dialog = $.dialog({
			simple: true,
			title: file.name,
			width: '82%',
			height: '86%',
			padding: 0,
			fixed: true,
			resize: true,
			content: HTML
		});

		var $wrap = dialog.DOM.wrap.find('.dc-wrap');
		if(!$wrap.length){ return; }

		var canvas = $wrap.find('.dc-canvas')[0];
		var stage = $wrap.find('.dc-stage')[0];
		var maskEl = $wrap.find('.dc-mask')[0];
		var panelEl = $wrap.find('.dc-panel')[0];
		var wlEl = $wrap.find('.dc-wl')[0];
		var framesEl = $wrap.find('.dc-frames')[0];
		var frameInput = $wrap.find('.dc-frames input')[0];
		var frameLabel = $wrap.find('.dc-frames span')[0];

		var state = {
			ds: null,
			info: null,
			width: 0,
			height: 0,
			scale: 1,
			fit: true,
			panX: 0,
			panY: 0,
			wc: 0,
			ww: 0,
			fileWc: 0,
			fileWw: 0,
			hasFileWindow: false,
			invert: false,
			frames: 1,
			frame: 0,
			frameData: null,
			cache: {},
			seq: 0,
			disposed: false
		};

		function dispose(){
			if(state.disposed) return;
			state.disposed = true;
			state.cache = {};
			state.frameData = null;
			$(document).off('mousemove.dc mouseup.dc');
			$(window).off('resize.dc');
			if(watchdog){ clearInterval(watchdog); watchdog = 0; }
		}
		var watchdog = setInterval(function(){
			if(state.disposed) return;
			if(!document.body.contains(stage)) dispose();
		}, 1500);

		// ---------------- 视图 ----------------

		function applyTransform(){
			canvas.style.transform = 'translate(calc(-50% + ' + state.panX + 'px), calc(-50% + ' + state.panY +
				'px)) scale(' + state.scale + ')';
		}

		function doFit(){
			if(!state.width || !state.height) return;
			var sw = stage.clientWidth - 12;
			var sh = stage.clientHeight - 12;
			if(sw <= 0 || sh <= 0) return;
			state.fit = true;
			state.panX = 0;
			state.panY = 0;
			state.scale = Math.min(sw / state.width, sh / state.height);
			applyTransform();
		}

		function zoom(mul){
			state.fit = false;
			state.scale = Math.min(16, Math.max(0.02, state.scale * mul));
			applyTransform();
		}

		// ---------------- 提示 ----------------

		function busy(on, text){
			if(!on){
				maskEl.className = 'dc-mask hide';
				return;
			}
			maskEl.className = 'dc-mask';
			if(!maskEl.querySelector('.dc-spin')){
				maskEl.innerHTML = '<div class="dc-spin"></div><div class="dc-status"></div>';
			}
			var st = maskEl.querySelector('.dc-status');
			if(st && text) st.textContent = text;
		}

		function fail(err){
			var msg = (err && err.message) || String(err || '');
			maskEl.className = 'dc-mask';
			maskEl.innerHTML = '<div class="dc-status">' +
				'<div class="dc-err">' + esc(T('err.decode', '解析失败')) + '</div>' +
				'<div class="dc-dim">' + esc(msg) + '</div>' +
				'</div>';
		}

		// ---------------- 解析器 ----------------

		var parserPromise = null;
		function loadParser(){
			if(window.dicomParser) return Promise.resolve(window.dicomParser);
			if(parserPromise) return parserPromise;
			var list = bases.slice();
			var tryNext = function(){
				if(!list.length){
					return Promise.reject(new Error(T('err.parser', '无法加载 dicom-parser 解析库，请确认静态资源可访问。')));
				}
				var url = list.shift() + 'lib/dicomParser.min.js';
				// 默认 credentials(same-origin): 同源代理带 Cookie, 外部静态域名不带,
				// 避免 CDN 返回 ACAO:* 时因 include 凭据被浏览器拒绝
				return fetch(url).then(function(res){
					if(!res.ok) throw new Error('HTTP ' + res.status);
					return res.text();
				}).then(function(src){
					// UMD 构建: 显式屏蔽 define/module/exports, 强制走 global 分支
					var fn = new Function('define', 'module', 'exports', 'self', 'window', src);
					fn.call(window, undefined, undefined, undefined, window, window);
					if(!window.dicomParser) throw new Error('dicomParser not found');
					return window.dicomParser;
				}).catch(function(){
					return tryNext();
				});
			};
			parserPromise = tryNext();
			return parserPromise;
		}

		// ---------------- 像素提取 ----------------

		function concatFrags(ds, frags){
			var total = 0, i;
			for(i = 0; i < frags.length; i++) total += frags[i].length;
			var out = new Uint8Array(total), o = 0;
			for(i = 0; i < frags.length; i++){
				out.set(ds.byteArray.subarray(frags[i].position, frags[i].position + frags[i].length), o);
				o += frags[i].length;
			}
			return out;
		}

		/** 取某一帧的压缩码流: 一帧可能由一个或多个 fragment 组成 */
		function frameBytes(el, ds, frames, index){
			var frags = el.fragments || [];
			if(!frags.length) return null;
			var bot = el.basicOffsetTable || [];

			// 有基本偏移表时按偏移表切帧(支持一帧跨多个 fragment)
			if(frames > 1 && bot.length >= frames && bot.length <= frags.length){
				var startOff = bot[index];
				var endOff = index + 1 < bot.length ? bot[index + 1] : -1;
				var startIdx = -1, endIdx = frags.length, i;
				for(i = 0; i < frags.length; i++){
					if(frags[i].offset === startOff) startIdx = i;
					if(endOff >= 0 && frags[i].offset === endOff){ endIdx = i; break; }
				}
				if(startIdx >= 0){
					var slice = frags.slice(startIdx, endIdx);
					if(slice.length === 1){
						return ds.byteArray.subarray(slice[0].position, slice[0].position + slice[0].length);
					}
					return concatFrags(ds, slice);
				}
			}

			if(frames > 1 && frags.length === frames){
				var f = frags[index];
				return ds.byteArray.subarray(f.position, f.position + f.length);
			}
			// 单帧(或无法切分): 一个码流可能被切成多个片段, 整体拼接
			return concatFrags(ds, frags);
		}

		function extractNative(ds, el, info, index){
			var frameLen = info.width * info.height * info.bpp;
			var base = el.dataOffset + index * frameLen;
			var bytes = ds.byteArray;
			if(base >= bytes.length) throw new Error(T('err.frame', '帧数据超出文件长度'));
			if(base + frameLen > bytes.length) frameLen = bytes.length - base;
			var dv = new DataView(bytes.buffer, bytes.byteOffset + base, frameLen);
			var n = info.width * info.height;
			var le = info.ts !== '1.2.840.10008.1.2.2';
			var i, out;

			if(info.samples === 1){
				if(info.bits === 8){
					out = info.signed ? new Int8Array(n) : new Uint8Array(n);
					for(i = 0; i < n; i++) out[i] = info.signed ? dv.getInt8(i) : dv.getUint8(i);
				}else{
					out = info.signed ? new Int16Array(n) : new Uint16Array(n);
					for(i = 0; i < n; i++) out[i] = info.signed ? dv.getInt16(i * 2, le) : dv.getUint16(i * 2, le);
				}
				return out;
			}

			var total = n * info.samples;

			// YBR_FULL_422: 每两个像素共用一组 Cb/Cr (Y1 Y2 Cb Cr), 需展开为交织 RGB 源数据
			if(info.bits === 8 && info.photo === 'YBR_FULL_422'){
				var o422 = new Uint8Array(total);
				var pairs = Math.floor(n / 2);
				for(i = 0; i < pairs; i++){
					var so = i * 4, dof = i * 6;
					var y1 = dv.getUint8(so), y2 = dv.getUint8(so + 1);
					var cb = dv.getUint8(so + 2), cr = dv.getUint8(so + 3);
					o422[dof] = y1; o422[dof + 1] = cb; o422[dof + 2] = cr;
					o422[dof + 3] = y2; o422[dof + 4] = cb; o422[dof + 5] = cr;
				}
				return o422;
			}

			// 多通道: 统一转成交织存储
			if(info.bits === 8){
				var o8 = new Uint8Array(total);
				if(info.planar === 1){
					for(var c = 0; c < info.samples; c++){
						for(i = 0; i < n; i++) o8[i * info.samples + c] = dv.getUint8(c * n + i);
					}
				}else{
					for(i = 0; i < total; i++) o8[i] = dv.getUint8(i);
				}
				return o8;
			}
			var o16 = new Uint16Array(total);
			if(info.planar === 1){
				for(var c2 = 0; c2 < info.samples; c2++){
					for(i = 0; i < n; i++) o16[i * info.samples + c2] = dv.getUint16((c2 * n + i) * 2, le);
				}
			}else{
				for(i = 0; i < total; i++) o16[i] = dv.getUint16(i * 2, le);
			}
			return o16;
		}

		function extractCompressed(ds, el, info, index){
			var bytes = frameBytes(el, ds, info.frames, index);
			if(!bytes) throw new Error(T('err.noPixel', '未找到像素数据'));
			var ts = info.ts;

			if(ts === RLE_UID){
				var raw = decodeRLE(bytes, info.height, info.width, info.samples, info.bits, info.signed);
				return Promise.resolve(raw);
			}

			var mime = 'image/jpeg';
			var job = blobToImageData(new Blob([bytes], { type: mime }));
			return job.catch(function(){
				var name = TS_NAME[ts] || ts;
				throw new Error(T('err.compressed', '浏览器无法解码该压缩格式：') + name);
			}).then(function(imageData){
				return { direct: imageData };
			});
		}

		// ---------------- 渲染 ----------------

		function paint(mono, direct){
			var w = state.width, h = state.height;
			var ctx = canvas.getContext('2d');
			canvas.width = w;
			canvas.height = h;

			if(direct){
				ctx.putImageData(new ImageData(new Uint8ClampedArray(direct.data), w, h), 0, 0);
			}else{
				var n = w * h;
				var rgba = new Uint8ClampedArray(n * 4);
				var samples = state.info.samples;

				if(samples === 1){
					var min = state.wc - 0.5 - (state.ww - 1) / 2;
					var max = state.wc - 0.5 + (state.ww - 1) / 2;
					if(!(max > min)) { max = min + 1; }
					var range = max - min;
					var k = 4095 / range;
					var scale255 = 255 / 4095;
					var slope = state.info.slope;
					var intercept = state.info.intercept;
					var inv = state.invert;
					for(var i = 0, p = 0; i < n; i++, p += 4){
						var v = (mono[i] * slope + intercept - min) * k;
						var idx = v < 0 ? 0 : (v > 4095 ? 4095 : v | 0);
						var g = Math.round(idx * scale255);
						if(inv) g = 255 - g;
						rgba[p] = g;
						rgba[p + 1] = g;
						rgba[p + 2] = g;
						rgba[p + 3] = 255;
					}
				}else{
					var photo = state.info.photo || '';
					var ybr = photo.indexOf('YBR_FULL') === 0 || photo.indexOf('YBR_RCT') === 0 || photo.indexOf('YBR_ICT') === 0;
					var is16 = state.info.bits === 16;
					for(var i2 = 0, p2 = 0; i2 < n; i2++, p2 += 4){
						var s = i2 * samples;
						var r = mono[s], g2 = mono[s + 1], b = mono[s + 2];
						if(is16){ r >>= 8; g2 >>= 8; b >>= 8; }
						if(ybr){
							// YCbCr -> RGB
							var yy = r, cb = g2 - 128, cr = b - 128;
							r = yy + 1.402 * cr;
							g2 = yy - 0.344136 * cb - 0.714136 * cr;
							b = yy + 1.772 * cb;
						}
						rgba[p2] = r;
						rgba[p2 + 1] = g2;
						rgba[p2 + 2] = b;
						rgba[p2 + 3] = 255;
					}
				}
				ctx.putImageData(new ImageData(rgba, w, h), 0, 0);
			}

			if(state.fit){ doFit(); }else{ applyTransform(); }
			updateWl();
		}

		function updateWl(){
			if(state.info && state.info.samples === 1 && state.ww > 0){
				wlEl.textContent = 'W ' + Math.round(state.ww) + ' / L ' + Math.round(state.wc) +
					(state.invert ? ' (INV)' : '');
			}else{
				wlEl.textContent = '';
			}
		}

		function autoWindow(values, info){
			var n = info.width * info.height;
			var step = Math.max(1, Math.floor(n / 20000));
			var min = Infinity, max = -Infinity;
			for(var i = 0; i < n; i += step){
				var v = values[i];
				if(v < min) min = v;
				if(v > max) max = v;
			}
			if(!isFinite(min) || !isFinite(max) || max <= min){ min = 0; max = 1; }
			return { wc: (min + max) / 2, ww: Math.max(1, max - min) };
		}

		function showFrame(){
			var index = state.frame;
			var cached = state.cache[index];
			if(cached){
				state.frameData = cached;
				paint(cached.mono, cached.direct);
				return Promise.resolve();
			}
			busy(true, T('decoding', '正在解码图像…'));
			var info = state.info;
			var el = state.ds.elements.x7fe00010;

			var job = Promise.resolve().then(function(){
				if(el.encapsulatedPixelData === true || el.fragments){
					return extractCompressed(state.ds, el, info, index);
				}
				return extractNative(state.ds, el, info, index);
			});

			return job.then(function(res){
				if(state.disposed) return;
				var payload;
				if(res && res.direct){
					state.width = res.direct.width;
					state.height = res.direct.height;
					payload = { direct: res.direct };
				}else{
					payload = { mono: res };
					if(info.samples === 1 && !state.hasFileWindow){
						var win = autoWindow(res, info);
						state.wc = win.wc;
						state.ww = win.ww;
					}
				}
				var keys = Object.keys(state.cache);
				if(keys.length > 24){ delete state.cache[keys[0]]; }
				state.cache[index] = payload;
				state.frameData = payload;
				paint(payload.mono, payload.direct);
				busy(false);
			}).catch(function(err){
				if(state.disposed) return;
				fail(err);
			});
		}

		function gotoFrame(index){
			if(!state.info) return;
			index = Math.max(0, Math.min(state.frames - 1, index));
			state.frame = index;
			frameInput.value = String(index);
			frameLabel.textContent = (index + 1) + ' / ' + state.frames;
			showFrame();
		}

		// ---------------- 元信息 ----------------

		function prettyDate(s){
			if(!s || s.length < 8) return s || '';
			return s.slice(0, 4) + '-' + s.slice(4, 6) + '-' + s.slice(6, 8) +
				(s.length >= 10 ? ' ' + s.slice(8, 10) + ':' + s.slice(10, 12) : '');
		}

		function renderMeta(){
			var ds = state.ds;
			var info = state.info;
			var rows = [];
			var add = function(k, v){
				if(v === undefined || v === null || v === '') return;
				rows.push([k, String(v)]);
			};
			add(T('meta.patient', '患者'), tagStr(ds, 'x00100010'));
			add(T('meta.patientId', '患者 ID'), tagStr(ds, 'x00100020'));
			add(T('meta.sex', '性别'), tagStr(ds, 'x00100040'));
			add(T('meta.modality', '模态'), tagStr(ds, 'x00080060'));
			add(T('meta.study', '检查描述'), tagStr(ds, 'x00081030'));
			add(T('meta.series', '序列描述'), tagStr(ds, 'x0008103e'));
			add(T('meta.studyDate', '检查时间'), prettyDate(tagStr(ds, 'x00080020') + tagStr(ds, 'x00080030')));
			add(T('meta.institution', '机构'), tagStr(ds, 'x00080080'));
			add(T('meta.manufacturer', '设备厂商'), tagStr(ds, 'x00080070'));
			add(T('meta.size', '图像尺寸'), info.width && info.height ? (info.width + ' × ' + info.height) : '');
			add(T('meta.frames', '帧数'), info.frames > 1 ? info.frames : '');
			add(T('meta.pixelSpacing', '像素间距'), tagStr(ds, 'x00280030'));
			add(T('meta.sliceThickness', '层厚'), tagStr(ds, 'x00180050'));
			add(T('meta.photo', '光度解释'), info.photo);
			add(T('meta.bits', '位深'), info.bits + ' bit' + (info.signed ? ' (signed)' : ''));
			add(T('meta.transfer', '传输语法'), (TS_NAME[info.ts] || info.ts || 'Implicit VR Little Endian'));

			var html = ['<h4>' + esc(T('info.title', '影像信息')) + '</h4>', '<table>'];
			for(var i = 0; i < rows.length; i++){
				html.push('<tr><td>' + esc(rows[i][0]) + '</td><td>' + esc(rows[i][1]) + '</td></tr>');
			}
			html.push('</table>');
			panelEl.innerHTML = html.join('');
		}

		// ---------------- 主流程 ----------------

		function applyPreset(name){
			var info = state.info;
			if(!info || info.samples !== 1) return;
			if(name === 'default'){
				state.wc = state.fileWc;
				state.ww = state.fileWw;
			}else if(name === 'soft'){
				state.wc = 40; state.ww = 400;
			}else if(name === 'lung'){
				state.wc = -600; state.ww = 1500;
			}else if(name === 'bone'){
				state.wc = 400; state.ww = 2000;
			}
			if(state.frameData && state.frameData.mono){
				paint(state.frameData.mono, null);
			}
		}

		function start(){
			busy(true, T('loading', '正在读取文件…'));
			fetch(file.url, { credentials: 'include' }).then(function(res){
				if(!res.ok) throw new Error('HTTP ' + res.status);
				return res.arrayBuffer();
			}).then(function(buf){
				return loadParser().then(function(DP){
					if(state.disposed) return null;
					busy(true, T('parsing', '正在解析 DICOM 数据…'));
					state.ds = DP.parseDicom(new Uint8Array(buf));
					return state.ds;
				});
			}).then(function(ds){
				if(!ds || state.disposed) return;

				var rows = tagNum(ds, 'x00280010', 0);
				var cols = tagNum(ds, 'x00280011', 0);
				if(!rows || !cols){
					throw new Error(T('err.noPixel', '未找到像素数据（DICOMDIR 等非图像文件无法预览）'));
				}
				var frames = parseInt(tagStr(ds, 'x00280008') || '1', 10) || 1;
				var samples = tagNum(ds, 'x00280002', 1);
				var bits = tagNum(ds, 'x00280100', 16);
				var photo = tagStr(ds, 'x00280004').toUpperCase();
				// 每像素在文件中的字节数: YBR_FULL_422 为 2 字节/像素(色度共享)
				var bpp = (bits / 8) * samples;
				if(bits === 8 && samples === 3 && photo === 'YBR_FULL_422'){ bpp = 2; }

				state.info = {
					width: cols,
					height: rows,
					frames: frames,
					samples: samples,
					bits: bits,
					bpp: bpp,
					signed: tagNum(ds, 'x00280103', 0) === 1,
					planar: tagNum(ds, 'x00280006', 0),
					photo: photo,
					ts: tagStr(ds, 'x00020010'),
					slope: tagFloat(ds, 'x00281053', 1),
					intercept: tagFloat(ds, 'x00281052', 0)
				};
				if(!state.info.slope) state.info.slope = 1;

				var center = parseFloat((tagStr(ds, 'x00281050') || '').split('\\')[0]);
				var winWidth = parseFloat((tagStr(ds, 'x00281051') || '').split('\\')[0]);
				state.fileWc = isFinite(center) ? center : 0;
				state.fileWw = (isFinite(winWidth) && winWidth > 0) ? winWidth : 0;
				state.hasFileWindow = state.fileWw > 0;
				state.wc = state.fileWc;
				state.ww = state.fileWw;
				state.frames = frames;
				state.width = cols;
				state.height = rows;

				// MONOCHROME1 为反相显示(数值越大越黑)
				if(photo.indexOf('MONOCHROME1') === 0){
					state.invert = true;
					var invBtn = $wrap.find('[data-act=invert]')[0];
					if(invBtn){ invBtn.style.borderColor = '#25a9c0'; }
				}

				if(frames > 1){
					framesEl.className = 'dc-frames show';
					frameInput.max = String(frames - 1);
					frameLabel.textContent = '1 / ' + frames;
				}

				renderMeta();
				return showFrame();
			}).catch(function(err){
				if(state.disposed) return;
				fail(err);
			});
		}

		// ---------------- 交互 ----------------

		$wrap.on('click', '[data-act]', function(){
			var act = this.getAttribute('data-act');
			if(act === 'in'){ zoom(1.25); }
			else if(act === 'out'){ zoom(0.8); }
			else if(act === 'fit'){ doFit(); }
			else if(act === 'one'){
				state.fit = false;
				state.scale = 1;
				state.panX = 0;
				state.panY = 0;
				applyTransform();
			}
			else if(act === 'invert'){
				state.invert = !state.invert;
				this.style.borderColor = state.invert ? '#25a9c0' : '';
				if(state.frameData && state.frameData.mono){
					paint(state.frameData.mono, null);
				}
			}
			else if(act === 'meta'){
				panelEl.className = panelEl.className.indexOf('show') >= 0 ? 'dc-panel' : 'dc-panel show';
			}
		});

		$wrap.on('click', '[data-preset]', function(){
			applyPreset(this.getAttribute('data-preset'));
		});

		$(frameInput).on('input', function(){
			gotoFrame(parseInt(frameInput.value, 10) || 0);
		});

		// 鼠标拖拽: 默认调窗宽窗位(放射阅片习惯), 右键/空格拖动为平移
		var wlDrag = null;
		var panDrag = null;
		$(stage).on('mousedown', function(e){
			if(e.which === 3 || e.which === 2){
				panDrag = { x: e.clientX, y: e.clientY, px: state.panX, py: state.panY };
				stage.className = 'dc-stage grabbing';
				e.preventDefault();
				return;
			}
			if(e.which !== 1) return;
			if(!state.frameData || !state.frameData.mono) return;
			wlDrag = { x: e.clientX, y: e.clientY, wc: state.wc, ww: state.ww };
			stage.className = 'dc-stage grabbing';
			e.preventDefault();
		});
		$(document).on('mousemove.dc', function(e){
			if(wlDrag){
				var info = state.info;
				var speed = (info && info.width ? info.width : 512) / 256;
				var ww = Math.max(1, wlDrag.ww + (e.clientX - wlDrag.x) * speed);
				var wc = wlDrag.wc - (e.clientY - wlDrag.y) * speed;
				state.ww = ww;
				state.wc = wc;
				if(state.frameData && state.frameData.mono){
					paint(state.frameData.mono, null);
				}
				return;
			}
			if(panDrag){
				state.fit = false;
				state.panX = panDrag.px + (e.clientX - panDrag.x);
				state.panY = panDrag.py + (e.clientY - panDrag.y);
				applyTransform();
			}
		});
		$(document).on('mouseup.dc', function(){
			wlDrag = null;
			panDrag = null;
			stage.className = 'dc-stage';
		});
		$(stage).on('contextmenu', function(e){ e.preventDefault(); });
		$(stage).on('wheel', function(e){
			var oe = e.originalEvent || e;
			e.preventDefault();
			// 多帧时滚轮翻帧, 按住 Ctrl/Cmd 叠加滚轮缩放
			if(state.frames > 1 && !oe.ctrlKey && !oe.metaKey){
				gotoFrame(state.frame + (oe.deltaY > 0 ? 1 : -1));
			}else{
				zoom(oe.deltaY > 0 ? 0.9 : 1.1);
			}
		});
		$(stage).on('dblclick', function(){
			if(state.fit){ state.fit = false; state.scale = 1; applyTransform(); }
			else{ doFit(); }
		});

		$(window).on('resize.dc', function(){
			if(state.fit) doFit();
		});

		start();
	};
});
