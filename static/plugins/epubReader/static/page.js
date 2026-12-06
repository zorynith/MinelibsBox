define(function(require, exports){
	var CSS = '.epubReader-dialog .aui-content{overflow:hidden;}'
		+ '.epubReader-box{display:flex;flex-direction:column;height:100%;background:#fff;overflow:hidden;}'
		+ '.epubReader-bar{flex:0 0 40px;display:flex;align-items:center;gap:8px;padding:0 10px;'
		+ 'border-bottom:1px solid #eee;font-size:13px;color:#666;}'
		+ '.epubReader-bar a{cursor:pointer;padding:2px 8px;border-radius:4px;user-select:none;}'
		+ '.epubReader-bar a:hover{background:#f2f2f2;}'
		+ '.epubReader-title{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#333;}'
		+ '.epubReader-body{flex:1 1 auto;display:flex;min-height:0;overflow:hidden;}'
		+ '.epubReader-toc{flex:0 0 220px;overflow-y:auto;overflow-x:hidden;border-right:1px solid #eee;padding:8px;'
		+ 'font-size:13px;display:none;}'
		+ '.epubReader-toc.open{display:block;}'
		+ '.epubReader-toc a{display:block;padding:4px 6px;color:#444;border-radius:3px;}'
		+ '.epubReader-toc a:hover{background:#f5f5f5;}'
		+ '.epubReader-view{flex:1 1 auto;min-width:0;min-height:0;position:relative;overflow:hidden;}';

	var addCSS = function(){
		if(document.getElementById('epubReaderStyle')){ return; }
		var dom = document.createElement('style');
		dom.id = 'epubReaderStyle';
		dom.innerHTML = CSS;
		document.head.appendChild(dom);
	};

	// 普通窗口(非 simple): 与文件管理/使用帮助/draw.io 一致, 标题栏独立成行不覆盖内容;
	// simple 弹窗的标题栏是浮在内容上的横条, 会挡住目录与翻页按钮。
	var createBox = function(title,onResize){
		addCSS();
		var dialog = $.dialog({
			ico:core.icon('epub'),
			title:title,
			width:'80%',
			height:'85%',
			content:'<div class="epubReader-box">'
				+ '<div class="epubReader-bar">'
				+ '<a class="epubReader-prev">&#8249;</a>'
				+ '<span class="epubReader-title"></span>'
				+ '<span class="epubReader-percent"></span>'
				+ '<a class="epubReader-toc-btn">'+(LNG['epubReader.tips.toc'] || '目录')+'</a>'
				+ '<a class="epubReader-next">&#8250;</a>'
				+ '</div>'
				+ '<div class="epubReader-body">'
				+ '<div class="epubReader-toc"></div>'
				+ '<div class="epubReader-view"></div>'
				+ '</div></div>',
			resize:true,
			padding:0,
			fixed:true,
			// .aui-main 只设了高度, .aui-content 高度为 auto; 不同步会导致目录过长时
			// 内容撑破窗口(底部边框消失), 因此按 .aui-main 的高度固定内容区。
			resizeCallback:function(){
				var main = this.DOM.main[0];
				this.DOM.wrap.find('.aui-content').css('height',main.style.height || '');
				if(typeof onResize === 'function'){ onResize(); }
			}
		});
		dialog.DOM.wrap.addClass('epubReader-dialog');
		return dialog;
	};

	var playStart = function(fileInfo){
		var rendition = null;
		var book = null;
		var view = null;
		var lastSize = {width:0,height:0};
		var resizeTimer = null;
		var observer = null;
		var dialog = null;

		var measure = function(){
			if(!view){ return {width:0,height:0}; }
			var rect = view.getBoundingClientRect();
			return {width:Math.max(1,Math.floor(rect.width)),height:Math.max(1,Math.floor(rect.height))};
		};
		// 弹窗尺寸变化/目录展开后按新的容器尺寸重新分页, 否则页面内容会错位。
		var applySize = function(){
			if(!rendition){ return; }
			var size = measure();
			if(size.width < 40 || size.height < 40){ return; }
			if(size.width === lastSize.width && size.height === lastSize.height){ return; }
			lastSize = size;
			try{ rendition.resize(size.width,size.height); }catch(e){}
		};
		var onViewChange = function(){
			clearTimeout(resizeTimer);
			resizeTimer = setTimeout(applySize,120);
		};

		dialog = createBox(fileInfo.name,applySize);
		var $wrap = dialog.DOM.wrap;
		$wrap.find('.aui-content').css('height',dialog.DOM.main[0].style.height || '');
		$wrap.find('.epubReader-title').text(fileInfo.name);
		view = $wrap.find('.epubReader-view').get(0);

		var closeFn = function(){
			clearTimeout(resizeTimer);
			if(observer){ try{ observer.disconnect(); }catch(e){} observer = null; }
			$(window).off('resize',onViewChange);
			try{ if(book){ book.destroy(); } }catch(e){}
			rendition = null;
			book = null;
		};
		var oldClose = dialog.close;
		dialog.close = function(){
			closeFn();
			return oldClose.apply(dialog,arguments);
		};

		var tips = function(text){
			$wrap.find('.epubReader-view').html('<div style="padding:20px;color:#999;">'
				+ (text || LNG['epubReader.tips.loadError'] || '电子书加载失败') + '</div>');
		};

		// 弹窗有显示动画, 容器尺寸未就绪时 epub.js 会按错误宽高分页(翻页内容错位),
		// 因此等容器尺寸稳定后再渲染。
		var waitCount = 0;
		var renderStart = function(){
			var size = measure();
			if((size.width < 40 || size.height < 40) && waitCount++ < 40){
				return setTimeout(renderStart,50);
			}
			if(typeof window.ePub !== 'function'){ return tips(); }
			try{
				book = window.ePub(fileInfo.url);
			}catch(e){ return tips(); }

			try{
				rendition = book.renderTo(view,{
					width:size.width,
					height:size.height,
					flow:'paginated',
					spread:'none'
				});
			}catch(e){ return tips(); }
			lastSize = size;
			rendition.display().catch(function(){ tips(); });

			if(window.ResizeObserver){
				observer = new ResizeObserver(onViewChange);
				observer.observe(view);
			}else{
				$(window).on('resize',onViewChange);
			}

			rendition.on('relocated',function(location){
				var percent = location && location.start && location.start.percentage;
				$wrap.find('.epubReader-percent').text(percent ? Math.round(percent * 100) + '%' : '');
			});

			$wrap.find('.epubReader-prev').on('click',function(){ rendition.prev(); });
			$wrap.find('.epubReader-next').on('click',function(){ rendition.next(); });
			$wrap.find('.epubReader-toc-btn').on('click',function(){
				$wrap.find('.epubReader-toc').toggleClass('open');
			});

			book.loaded.navigation.then(function(nav){
				var html = '';
				(nav.toc || []).forEach(function(item){
					var pad = item.level ? (item.level - 1) * 12 : 0;
					html += '<a href="javascript:;" data-href="' + _.escape(item.href) + '"'
						+ ' style="padding-left:' + (6 + pad) + 'px;">'
						+ _.escape(item.label) + '</a>';
				});
				var $toc = $wrap.find('.epubReader-toc').html(html || '');
				$toc.find('a').on('click',function(){
					rendition.display($(this).data('href'));
				});
				if(!html){ $wrap.find('.epubReader-toc-btn').hide(); }
			}).catch(function(){});

			book.ready.then(function(){
				var meta = book.packaging && book.packaging.metadata;
				if(meta && meta.title){ $wrap.find('.epubReader-title').text(meta.title); }
			}).catch(function(){});
		};
		setTimeout(renderStart,50);
	};

	var playReady = function(appStatic,fileInfo){
		requireAsync([appStatic + 'lib/jszip.min.js',appStatic + 'lib/epub.min.js'],function(){
			playStart(fileInfo);
		});
	};
	return playReady;
});
