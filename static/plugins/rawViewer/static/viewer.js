/**
 * RAW 相机原始格式查看器（独立页面）。
 *
 * 为什么要独立页面：libraw-wasm 的 wasm 模块导入的线性内存声明为 shared，
 * 必须用 SharedArrayBuffer 分配；而浏览器只在“跨域隔离”的文档里开放 SAB
 * （COOP: same-origin + COEP: require-corp），且隔离状态要求整棵框架树都被
 * 隔离，无法只对对话框里的 iframe 生效。因此由 /rawviewer 路由单独输出本页，
 * 只给它设置隔离响应头，主站其余页面不受 COEP 影响。
 *
 * 查询参数: url(文件地址) / name(文件名) / quality(auto|half|full) / autoWb(0|1)
 */
const ZH = {
	zoomIn: '放大', zoomOut: '缩小', fit: '适应窗口', rotate: '旋转',
	half: '半尺寸', autoWb: '自动白平衡', ev: '曝光', info: '信息',
	infoTitle: '图像信息',
	camera: '相机', lens: '镜头', shutter: '快门', aperture: '光圈', focal: '焦距',
	time: '拍摄时间', size: '输出尺寸', rawSize: '原始尺寸', software: '软件',
	artist: '作者', desc: '描述',
	loading: '正在读取文件…',
	loadingLib: '正在加载解码模块（首次需下载 wasm，约 1.4MB）…',
	decoding: '正在解码 RAW 文件…',
	decodingHalf: '图像较大，正在以半尺寸重新解码…',
	rendering: '正在生成图像…',
	retry: '重试',
	noIsolation: '当前页面没有跨域隔离（COOP/COEP），SharedArrayBuffer 不可用，RAW 解码会失败。请确认 /rawviewer 的响应头未被反向代理移除。',
	errEnv: '当前浏览器不支持 WebAssembly 或 Web Worker，无法预览 RAW 文件。',
	errDecode: '解码失败',
	errNotRaw: '该文件不是可识别的 RAW 图像（LibRaw 未能解析出像素数据）。',
	errDecodeHint: '该相机型号或压缩方式可能不被当前 LibRaw 版本支持。',
	errWorker: '无法加载 libraw 解码模块（wasm），请确认静态资源可访问。',
	errParam: '缺少文件地址参数，无法打开。'
};
const EN = {
	zoomIn: 'Zoom in', zoomOut: 'Zoom out', fit: 'Fit', rotate: 'Rotate',
	half: 'Half size', autoWb: 'Auto WB', ev: 'Exposure', info: 'Info',
	infoTitle: 'Image info',
	camera: 'Camera', lens: 'Lens', shutter: 'Shutter', aperture: 'Aperture', focal: 'Focal length',
	time: 'Taken at', size: 'Output size', rawSize: 'Raw size', software: 'Software',
	artist: 'Artist', desc: 'Description',
	loading: 'Reading file…',
	loadingLib: 'Loading decoder (first run downloads ~1.4MB wasm)…',
	decoding: 'Decoding RAW file…',
	decodingHalf: 'Large image, decoding again at half size…',
	rendering: 'Rendering…',
	retry: 'Retry',
	noIsolation: 'This page is not cross-origin isolated (COOP/COEP), so SharedArrayBuffer is unavailable and RAW decoding will fail. Make sure the /rawviewer response headers are not stripped by a proxy.',
	errEnv: 'This browser does not support WebAssembly or Web Worker, RAW preview is unavailable.',
	errDecode: 'Decode failed',
	errNotRaw: 'This file is not a recognizable RAW image (LibRaw returned no pixel data).',
	errDecodeHint: 'This camera model or compression may not be supported by the bundled LibRaw build.',
	errWorker: 'Failed to load the libraw wasm module, please check static asset access.',
	errParam: 'Missing file URL parameter.'
};

const LANG = (function(){
	const l = (navigator.language || 'en').toLowerCase();
	return l.indexOf('zh') === 0 ? ZH : EN;
})();
const T = (k) => LANG[k] || k;

const AUTO_HALF_PIXELS = 24 * 1000 * 1000;

const CSS = `
*{box-sizing:border-box;}
html,body{margin:0;padding:0;height:100%;background:#1b1c1f;color:#d8d9dc;
  font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,"PingFang SC","Microsoft YaHei",sans-serif;
  overflow:hidden;-webkit-font-smoothing:antialiased;}
.rv-wrap{display:flex;flex-direction:column;height:100%;width:100%;}
.rv-bar{flex:0 0 auto;display:flex;align-items:center;gap:10px;padding:7px 12px;background:#26282c;border-bottom:1px solid #101114;flex-wrap:wrap;}
.rv-name{font-weight:600;max-width:34vw;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#e6e7ea;}
.rv-group{display:flex;align-items:center;gap:6px;}
.rv-grow{flex:1 1 auto;justify-content:center;}
.rv-btn{height:26px;min-width:28px;padding:0 9px;border:1px solid #3b3e44;border-radius:4px;background:#33363c;color:#d8d9dc;cursor:pointer;font-size:12px;line-height:1;}
.rv-btn:hover{background:#3f434a;}
.rv-chk{display:flex;align-items:center;gap:5px;white-space:nowrap;cursor:pointer;color:#b9bbc0;}
.rv-chk input[type=checkbox]{margin:0;}
.rv-range{width:96px;vertical-align:middle;}
.rv-ev{display:inline-block;min-width:30px;text-align:right;color:#8fb6f0;}
.rv-stage{position:relative;flex:1 1 auto;overflow:hidden;background-color:#1f2125;
  background-image:linear-gradient(45deg,#24262b 25%,transparent 25%),linear-gradient(-45deg,#24262b 25%,transparent 25%),
  linear-gradient(45deg,transparent 75%,#24262b 75%),linear-gradient(-45deg,transparent 75%,#24262b 75%);
  background-size:18px 18px;background-position:0 0,0 9px,9px -9px,-9px 0;cursor:grab;}
.rv-stage.drag{cursor:grabbing;}
.rv-canvas{position:absolute;left:50%;top:50%;transform-origin:center center;max-width:none;max-height:none;}
.rv-mask{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;background:rgba(20,21,24,.86);z-index:3;}
.rv-mask.hide{display:none;}
.rv-spin{width:30px;height:30px;border:3px solid #4a4d55;border-top-color:#2f6fd0;border-radius:50%;animation:rv-spin .9s linear infinite;}
@keyframes rv-spin{to{transform:rotate(360deg);}}
.rv-status{color:#c9cbd0;text-align:center;padding:0 24px;line-height:1.7;max-width:620px;word-break:break-word;}
.rv-status .rv-err{color:#ff9a92;}
.rv-status .rv-dim{color:#8d9098;font-size:12px;}
.rv-warn{flex:0 0 auto;padding:6px 12px;background:#5a3b00;color:#ffcf7a;font-size:12px;}
.rv-panel{position:absolute;top:0;right:0;bottom:0;width:320px;max-width:84%;background:rgba(26,27,30,.97);
  border-left:1px solid #101114;overflow:auto;padding:10px 12px;z-index:4;display:none;}
.rv-panel.show{display:block;}
.rv-panel table{width:100%;border-collapse:collapse;}
.rv-panel td{padding:4px 2px;vertical-align:top;border-bottom:1px solid #2c2f34;word-break:break-all;}
.rv-panel td:first-child{color:#8d9098;width:92px;white-space:nowrap;}
.rv-panel h4{margin:0 0 8px;font-size:13px;color:#e6e7ea;}
`;

const params = new URLSearchParams(location.search);
const FILE = {
	url: params.get('url') || '',
	name: params.get('name') || 'RAW',
	quality: params.get('quality') || 'auto',
	autoWb: params.get('autoWb') || '0'
};

function el(tag, cls, text){
	const node = document.createElement(tag);
	if(cls) node.className = cls;
	if(text != null) node.textContent = text;
	return node;
}

function esc(s){
	return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function fmtShutter(v){
	if(!v || !isFinite(v) || v <= 0) return '';
	if(v >= 1) return (Math.round(v * 10) / 10) + 's';
	return '1/' + Math.round(1 / v) + 's';
}

function fmtTime(v){
	if(!v) return '';
	try{
		const d = v instanceof Date ? v : new Date(v);
		if(isNaN(d.getTime())) return '';
		const p = (n) => (n < 10 ? '0' : '') + n;
		return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
			p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
	}catch(e){ return ''; }
}

function boot(){
	if(!FILE.url){ fatal(T('errParam')); return; }
	if(!window.Worker || !window.WebAssembly){ fatal(T('errEnv')); return; }

	const style = document.createElement('style');
	style.textContent = CSS;
	document.head.appendChild(style);
	document.title = FILE.name;

	const wrap = el('div', 'rv-wrap');
	const bar = el('div', 'rv-bar');
	const stage = el('div', 'rv-stage');
	const canvas = el('canvas', 'rv-canvas');
	const mask = el('div', 'rv-mask');
	const spin = el('div', 'rv-spin');
	const status = el('div', 'rv-status');
	const panel = el('div', 'rv-panel');
	mask.append(spin, status);
	stage.append(canvas, mask, panel);

	if(!window.crossOriginIsolated){
		const warn = el('div', 'rv-warn', T('noIsolation'));
		wrap.append(warn);
	}

	// ---- 工具栏 ----
	const btn = (act, label, title) => {
		const b = el('button', 'rv-btn', label);
		b.type = 'button';
		b.dataset.act = act;
		if(title) b.title = title;
		return b;
	};
	const g1 = el('div', 'rv-group');
	g1.append(btn('out', '−', T('zoomOut')), btn('in', '+', T('zoomIn')), btn('fit', T('fit')), btn('one', '1:1'), btn('rotate', '⟳', T('rotate')));

	const g2 = el('div', 'rv-group rv-grow');
	const halfChk = document.createElement('input');
	halfChk.type = 'checkbox';
	halfChk.dataset.act = 'half';
	const lblHalf = el('label', 'rv-chk');
	lblHalf.append(halfChk, document.createTextNode(T('half')));
	const wbChk = document.createElement('input');
	wbChk.type = 'checkbox';
	wbChk.dataset.act = 'autoWb';
	const lblWb = el('label', 'rv-chk');
	lblWb.append(wbChk, document.createTextNode(T('autoWb')));
	const evRange = document.createElement('input');
	evRange.type = 'range';
	evRange.className = 'rv-range';
	evRange.min = '-2';
	evRange.max = '2';
	evRange.step = '0.1';
	evRange.value = '0';
	evRange.dataset.act = 'ev';
	const evLabel = el('b', 'rv-ev', '0.0');
	const lblEv = el('label', 'rv-chk');
	lblEv.append(document.createTextNode(T('ev')), evRange, evLabel);
	g2.append(lblHalf, lblWb, lblEv);

	const g3 = el('div', 'rv-group');
	g3.append(btn('meta', T('info')));

	const nameEl = el('div', 'rv-name', FILE.name);
	bar.append(nameEl, g1, g2, g3);
	wrap.append(bar, stage);
	document.body.appendChild(wrap);

	const state = {
		blob: null,
		LibRaw: null,
		raw: null,
		width: 0,
		height: 0,
		scale: 1,
		fit: true,
		rotate: 0,
		panX: 0,
		panY: 0,
		meta: null,
		seq: 0,
		queue: Promise.resolve(),
		halfTouched: false,
		disposed: false,
		timer: 0
	};

	function applyTransform(){
		canvas.style.transform = 'translate(calc(-50% + ' + state.panX + 'px), calc(-50% + ' + state.panY +
			'px)) rotate(' + state.rotate + 'deg) scale(' + state.scale + ')';
	}

	function fitScale(){
		if(!state.width || !state.height) return 1;
		const sw = stage.clientWidth - 16;
		const sh = stage.clientHeight - 16;
		if(sw <= 0 || sh <= 0) return 1;
		const upright = (state.rotate % 180) === 0;
		const w = upright ? state.width : state.height;
		const h = upright ? state.height : state.width;
		return Math.min(sw / w, sh / h, 1) || 1;
	}

	function doFit(){
		state.fit = true;
		state.panX = 0;
		state.panY = 0;
		state.scale = fitScale();
		applyTransform();
	}

	function zoom(mul){
		state.fit = false;
		state.scale = Math.min(8, Math.max(0.03, state.scale * mul));
		applyTransform();
	}

	function setOne(){
		state.fit = false;
		state.scale = 1;
		state.panX = 0;
		state.panY = 0;
		applyTransform();
	}

	function busy(on, text){
		if(!on){ mask.classList.add('hide'); return; }
		mask.classList.remove('hide');
		if(!mask.querySelector('.rv-spin')){ mask.innerHTML = ''; mask.append(spin, status); }
		if(text) status.textContent = text;
	}

	function fatal(msg){
		document.body.innerHTML = '';
		const box = el('div', 'rv-status');
		box.style.cssText = 'margin:15vh auto;max-width:640px;';
		box.innerHTML = '<div class="rv-err">' + esc(msg) + '</div>';
		const st = el('style');
		st.textContent = CSS;
		document.head.appendChild(st);
		document.body.appendChild(box);
	}

	function fail(err){
		const msg = (err && err.message) || String(err || '');
		mask.classList.remove('hide');
		mask.innerHTML = '<div class="rv-status">' +
			'<div class="rv-err">' + esc(T('errDecode')) + '</div>' +
			'<div class="rv-dim">' + esc(msg) + '</div>' +
			'<div class="rv-dim">' + esc(T('errDecodeHint')) + '</div>' +
			'</div>';
		const again = el('button', 'rv-btn', T('retry'));
		again.type = 'button';
		again.style.marginTop = '12px';
		again.onclick = () => requestDecode();
		mask.querySelector('.rv-status').appendChild(again);
	}

	function buildOptions(quality){
		const ev = parseFloat(evRange.value) || 0;
		return {
			halfSize: quality === 'half',
			useAutoWb: !!wbChk.checked,
			useCameraWb: !wbChk.checked,
			outputBps: 8,
			outputColor: 1,
			userQual: quality === 'half' ? 1 : 3,
			userFlip: -1,
			expCorrec: ev !== 0,
			expShift: Math.pow(2, ev),
			expPreser: ev > 0 ? 0.6 : 0
		};
	}

	function loadLibRaw(){
		if(state.LibRaw) return Promise.resolve(state.LibRaw);
		return import('./lib/libraw/index.js').then((mod) => {
			const Ctor = mod && (mod.default || mod);
			if(typeof Ctor !== 'function') throw new Error(T('errWorker'));
			state.LibRaw = Ctor;
			return Ctor;
		});
	}

	function loadBlob(){
		if(state.blob) return Promise.resolve(state.blob);
		return fetch(FILE.url, { credentials: 'include' }).then((res) => {
			if(!res.ok) throw new Error('HTTP ' + res.status);
			return res.blob();
		}).then((b) => { state.blob = b; return b; });
	}

	function draw(img){
		const w = img.width | 0;
		const h = img.height | 0;
		const colors = (img.colors | 0) || 3;
		const src = img.data;
		if(!w || !h || !src) throw new Error('empty image');

		const n = w * h;
		const rgba = new Uint8ClampedArray(n * 4);
		const wide = src.BYTES_PER_ELEMENT === 2;
		let i, j, k;

		if(colors >= 3){
			if(wide){
				for(i = 0, j = 0, k = 0; i < n; i++, j += colors, k += 4){
					rgba[k] = src[j] >> 8;
					rgba[k + 1] = src[j + 1] >> 8;
					rgba[k + 2] = src[j + 2] >> 8;
					rgba[k + 3] = 255;
				}
			}else{
				for(i = 0, j = 0, k = 0; i < n; i++, j += colors, k += 4){
					rgba[k] = src[j];
					rgba[k + 1] = src[j + 1];
					rgba[k + 2] = src[j + 2];
					rgba[k + 3] = 255;
				}
			}
		}else{
			for(i = 0, j = 0, k = 0; i < n; i++, j++, k += 4){
				const g = wide ? (src[j] >> 8) : src[j];
				rgba[k] = g;
				rgba[k + 1] = g;
				rgba[k + 2] = g;
				rgba[k + 3] = 255;
			}
		}

		canvas.width = w;
		canvas.height = h;
		canvas.getContext('2d').putImageData(new ImageData(rgba, w, h), 0, 0);
		state.width = w;
		state.height = h;
		if(state.fit){ doFit(); } else { applyTransform(); }
	}

	function renderMeta(){
		const m = state.meta;
		if(!m) return;
		const rows = [];
		const add = (k, v) => {
			if(v === undefined || v === null || v === '') return;
			rows.push([k, String(v)]);
		};
		add(T('camera'), [m.camera_make, m.camera_model].filter(Boolean).join(' ').trim());
		if(m.lens && m.lens.Lens) add(T('lens'), m.lens.Lens);
		add('ISO', m.iso_speed);
		add(T('shutter'), fmtShutter(m.shutter));
		add(T('aperture'), m.aperture ? 'f/' + (Math.round(m.aperture * 10) / 10) : '');
		add(T('focal'), m.focal_len ? (Math.round(m.focal_len * 10) / 10) + ' mm' : '');
		add(T('time'), fmtTime(m.timestamp));
		add(T('size'), m.width && m.height ? m.width + ' × ' + m.height : '');
		add(T('rawSize'), m.raw_width && m.raw_height ? m.raw_width + ' × ' + m.raw_height : '');
		add(T('software'), m.software);
		add(T('artist'), m.artist);
		add(T('desc'), m.desc);
		if(m.gps_data && m.gps_data.gpsparsed){
			const g = m.gps_data;
			const dms = (a) => (a ? a[0] + '°' + a[1] + "'" + (Math.round(a[2] * 100) / 100) + '"' : '');
			add('GPS', dms(g.latitude) + ' ' + (g.latref || '') + ', ' + dms(g.longitude) + ' ' + (g.longref || ''));
		}
		const html = ['<h4>' + esc(T('infoTitle')) + '</h4><table>'];
		for(const r of rows) html.push('<tr><td>' + esc(r[0]) + '</td><td>' + esc(r[1]) + '</td></tr>');
		html.push('</table>');
		panel.innerHTML = html.join('');
	}

	function doDecode(seq){
		if(state.disposed || seq !== state.seq) return Promise.resolve();
		busy(true, T('loading'));

		return loadBlob().then((blob) => {
			if(seq !== state.seq || state.disposed) return null;
			busy(true, T('loadingLib'));
			return loadLibRaw().then((LibRaw) => {
				if(!state.raw) state.raw = new LibRaw();
				if(seq !== state.seq || state.disposed) return null;
				busy(true, T('decoding'));
				const quality = halfChk.checked ? 'half' : 'full';
				return blob.arrayBuffer()
					.then((buf) => state.raw.open(new Uint8Array(buf), buildOptions(quality)))
					.then(() => state.raw.metadata(true))
					.then((meta) => {
						state.meta = meta || {};
						const m = state.meta;
						// 超大图首解后自动降为半尺寸，避免长时间黑屏
						if(FILE.quality === 'auto' && !state.halfTouched &&
							m.width && m.height && m.width * m.height > AUTO_HALF_PIXELS && !halfChk.checked){
							state.halfTouched = true;
							halfChk.checked = true;
							busy(true, T('decodingHalf'));
							return blob.arrayBuffer()
								.then((buf2) => state.raw.open(new Uint8Array(buf2), buildOptions('half')))
								.then(() => state.raw.metadata(true))
								.then((meta2) => { state.meta = meta2 || state.meta; });
						}
						return null;
					})
					.then(() => {
						if(seq !== state.seq || state.disposed) return null;
						busy(true, T('rendering'));
						return state.raw.imageData().then((img) => {
							if(seq !== state.seq || state.disposed) return;
							if(!img || !img.data) throw new Error(T('errNotRaw'));
							draw(img);
							renderMeta();
							busy(false);
						});
					});
			});
		}).catch((err) => {
			if(state.disposed || seq !== state.seq) return;
			try{ if(state.raw) state.raw.dispose(); }catch(e){ /* ignore */ }
			state.raw = null;
			fail(err);
		});
	}

	function requestDecode(){
		const seq = ++state.seq;
		state.queue = state.queue.then(() => doDecode(seq)).catch(() => {});
		return state.queue;
	}

	function scheduleDecode(){
		if(state.timer) clearTimeout(state.timer);
		state.timer = setTimeout(() => {
			state.timer = 0;
			requestDecode();
		}, 400);
	}

	// ---- 交互 ----
	bar.addEventListener('click', (e) => {
		const target = e.target.closest('[data-act]');
		if(!target || target.tagName === 'INPUT') return;
		const act = target.dataset.act;
		if(act === 'in'){ zoom(1.25); }
		else if(act === 'out'){ zoom(0.8); }
		else if(act === 'fit'){ doFit(); }
		else if(act === 'one'){ setOne(); }
		else if(act === 'rotate'){
			state.rotate = (state.rotate + 90) % 360;
			if(state.fit) doFit(); else applyTransform();
		}
		else if(act === 'meta'){ panel.classList.toggle('show'); }
	});

	halfChk.addEventListener('change', () => { state.halfTouched = true; requestDecode(); });
	wbChk.addEventListener('change', () => requestDecode());
	evRange.addEventListener('input', () => {
		evLabel.textContent = (parseFloat(evRange.value) || 0).toFixed(1);
		scheduleDecode();
	});

	let drag = null;
	stage.addEventListener('mousedown', (e) => {
		if(e.button !== 0) return;
		drag = { x: e.clientX, y: e.clientY, px: state.panX, py: state.panY };
		stage.classList.add('drag');
		e.preventDefault();
	});
	window.addEventListener('mousemove', (e) => {
		if(!drag) return;
		state.fit = false;
		state.panX = drag.px + (e.clientX - drag.x);
		state.panY = drag.py + (e.clientY - drag.y);
		applyTransform();
	});
	window.addEventListener('mouseup', () => {
		if(!drag) return;
		drag = null;
		stage.classList.remove('drag');
	});
	stage.addEventListener('wheel', (e) => {
		e.preventDefault();
		zoom(e.deltaY > 0 ? 0.9 : 1.1);
	}, { passive: false });
	stage.addEventListener('dblclick', () => { if(state.fit) setOne(); else doFit(); });
	window.addEventListener('resize', () => { if(state.fit) doFit(); });
	window.addEventListener('beforeunload', () => {
		try{ if(state.raw) state.raw.dispose(); }catch(e){ /* ignore */ }
	});

	if(FILE.autoWb === '1') wbChk.checked = true;
	if(FILE.quality === 'half') halfChk.checked = true;

	requestDecode();
}

boot();
