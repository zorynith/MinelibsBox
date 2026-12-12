window.appView = {
	isLoad:false,
	initView:async function(){
		this.resetMethod();
		this.bookStyle();
		this.bindEvent();

		// var link = "https://cdn.jsdelivr.net/npm/eruda/eruda.min.js";
		// requireAsync(link,function(){eruda.init();});
	},
	bindEvent:function(){
		this.$title   = $('<div class="book-title"></div>').appendTo("#header-bar");
		this.$percent = $('<div class="percent"></div>').appendTo("#header-bar");
		$('#progress-slider').bind('change input',function(e){
			var val = ($(this).val() * 100) + '%';
			$.setStyle('body{--process-value:'+val+'}','book-body');
		});
	},
	load:function(reader){
		this.reader = reader;
		var self = this;
		var pageChange  = this.debounce(function(evt){
			var e = evt ? evt.originalEvent : false;
			if(!e || !e.detail || !e.detail.cfi){return;}
			// console.log(302,self.isLoad,e.detail.cfi, e.detail);
			if(!self.isLoad){
				setTimeout(function(){
					self.isLoad = true;
					self.pageLoadInit();
				},200);
				return;
			}
			self.pageStore(e.detail.cfi);
			self.pageChangeNow(e.detail);
		},50,this);
		$(reader.view).bind('relocate',pageChange);
	},
	pageLoadInit:function(){
		var bookView = this.reader.view;
		var pageAt   = this.pageStore();
		if(pageAt){bookView.goTo(pageAt);}
		$(".loading").delay(100).fadeOut(300);
		
		// 限流处理;
		bookView.goToFraction = this.debounce(bookView.goToFraction,20,bookView);
		bookView.renderer.setStyles(this.bookStyle());
		this.bindOptions();
	},
	
	pageChangeNow:function(detail){
		var percent = (detail.fraction <= 0) ? 0 :( detail.fraction >= 1 ? 1:detail.fraction);
		var title   = detail.tocItem ? detail.tocItem.label:'';
		var percent = parseFloat(percent * 100).toFixed(1);
		$.setStyle('body{--process-value:'+percent + '%}','book-body');
		this.$title.html(htmlEncode(title || ''));
		this.$percent.html(percent+' %');
	},
	pageStore:function(pageTo){
		var storeKey = "epubReaderPage." + window.appOptions.filePath;
		if(!pageTo){return localStorage.getItem(storeKey);}
		localStorage.setItem(storeKey,pageTo);
	},
	
	bindOptions:function(){
		var self 		= this,$menu = $(".menu"),html = '';
		var options 	= this.bookStyle(false,true);
		var bookView 	= this.reader.view;
		var langKey 	= (appOptions.lang || 'zh-cn').indexOf('zh') === -1 ? 'titleEn':'title';
		var fieldMap 	= {
			fontSize:{title:'字号',titleEn:'Font Size',type:'number',min:10,max:48,step:1},
			fontFamily:{title:'字体',titleEn:'Font',type:'select'},
			lineHeight:{title:'行距',titleEn:'Line Height',type:'select'},
			textIndent:{title:'缩进',titleEn:'Indent',type:'select'},
			pageFlip:{title:'翻页',titleEn:'Page Flip',type:'select'},
			theme:{title:'主题',titleEn:'Theme',type:'select'},
		};
		// $menu.css({visibility:'visible',opacity:1});
		
		$.each(fieldMap,function(key,field){
			var option = value = options[key];
			if(!field || !option){return;}
			html += '<div class="menu-item" data-key="'+key+'" data-value="'+value+'">';
			html += '<span class="item-title">'+field[langKey]+'</span><span class="item-content">';
			if(field.type == 'select'){
				html += '<span class="select-group">';
				$.each(options.dataMap[key],function(k,v){
					var className = value == k ? 'select':'';
					var attr = 'class="select-item '+className+'" title="'+v[langKey]+'" data-value="'+k+'"';
					html += '<span '+attr+'><span class="name">'+v[langKey]+'</span></span>';
				});
				html += '</span>';
			}else if(field.type == 'number'){
				html += `<span class="input-number">
					<span class="input-number-btn" data-type="down">-</span>
					<input type="text" value="`+value+`" />
					<span class="input-number-btn" data-type="up">+</span>
				</span>`;
			}
			html += "</span></div>";
		});$menu.html("<div class='menu-view'>"+html+"</div>");
		var valueChange = function(key,value){
			var optionSet = {},field = fieldMap[key];
			if(!field){return;}
			if(field.min && value <= field.min){value = field.min;}
			if(field.max && value >= field.max){value = field.max;}
			if(key == 'pageFlip'){pageFlipChange(value);}
			
			optionSet[key] = value;
			self.bookStyle(optionSet);
			bookView.renderer.setStyles(self.bookStyle());
			return value;
		};
		var pageFlipChange = function(value){
			if(!bookView.renderer){return;}
			bookView.renderer.setAttribute('flow',value);
			bookView.renderer.setStyles(self.bookStyle());
		};
		
		$menu.find(".select-item").bind('click',function(e){
			var $row   	  = $(this).parents('.menu-item'),fieldKey = $row.attr('data-key');
			var valueOld  = $row.attr('data-value'),value = $(this).attr('data-value');
			if(value == valueOld){return;}

			$row.find('.select-item').removeClass('select');
			$row.attr('data-value',value);$(this).addClass('select');
			valueChange(fieldKey,value);
		});
		$menu.find(".input-number-btn").bind('click',function(e){
			var $row   	  = $(this).parents('.menu-item'),fieldKey = $row.attr('data-key');
			var valueOld  = parseInt($row.attr('data-value') || 0);
			var isAdd 	  = $(this).attr('data-type') == 'up';
			var valueAdd  = isAdd ? 1 : -1;
			if(fieldKey == 'fontSize'){
				if(valueOld >= 28){valueAdd  = isAdd ? 4 : -4;}
				if(valueOld >= 18 && valueOld < 28){valueAdd  = isAdd ? 2 : -2;}
			}
			var value = valueChange(fieldKey,valueOld + valueAdd);
			$row.attr('data-value',value).find("input").val(value);
		});
		$menu.find("input").bind('change',function(){
			var $row = $(this).parents('.menu-item'),fieldKey = $row.attr('data-key');
			var valueOld  = parseInt($row.attr('data-value') || 0);
			var value = valueChange(fieldKey,parseInt($(this).val()) || valueOld);
			$row.attr('data-value',value).find("input").val(value);
		});
		pageFlipChange(options.pageFlip);
	},
	
	bookStyle:function(setOption,getOption){
		var optionDefault = {
			fontSize:'15',			// 字号; 12,13,14,15,16  18/20/24 28/32/36/40/44 +2/+4
			fontFamily:'normal',	// 字体; normal song thin
			lineHeight:'1.6',		// 行距;
			pageFlip:'paginated',	// 翻页; paginated=翻页,scrolled=垂直滚动
			textIndent:'2em',		// 缩进; 0,2em
			theme:'auto',			// 主题; auto, dark,light,lightYellow,lightGreen
		};
		var dataMap = {
			fontFamily:{
				normal:{val:'"MiSans L3",serif',title:"默认",titleEn:"Default"},
				song:{val:'宋体,SimSun,"Songti SC",SimSun-ExtB,"Heiti SC","STHeiti Light"',title:"宋体",titleEn:"SimSun"},
				thin:{val:'"Arial","Lantinghei SC",PingFangSC-light, PingFangTC-light,"PingFang SC",Optima-Regular, "Microsoft Yahei","WenQuanYi Micro Hei",微软雅黑,STXihei,"WenQuanYi Micro Hei",Arial,sans-serif',title:"细体",titleEn:"Thin"},
			},
			lineHeight:{
				'1.3':{title:"紧凑",titleEn:"Compact"},
				'1.6':{title:"适中",titleEn:"Normal"},
				'1.8':{title:"宽松",titleEn:"Loose"},
			},
			pageFlip:{
				paginated:{title:"水平",titleEn:"Horizontal"},
				scrolled:{title:"垂直",titleEn:"Vertical"},
			},
			textIndent:{
				'0':{title:"关闭",titleEn:"None"},
				'2em':{title:"启用",titleEn:"Normal"},
			},
			theme:{
				auto:{title:"默认",titleEn:"Default"}, //自动; 跟随系统主题[深色=dark;浅色=light], 其他则自动处理;
				dark:{dark:1,color:'#eee',background:'#223',title:"深色",titleEn:"Dark"},
				light:{dark:0,color:'#222',background:'#fff',title:"浅色",titleEn:"Light"},
				lightYellow:{dark:0,color:'#5d4e3c',background:'#f0e7d8',title:"古典",titleEn:"Yellow"},
				lightGreen:{dark:0,color:'#2a352d',background:'#e0ede4',title:"清新",titleEn:"Green"},
			}
		};
		var option = {}, storeKey = 'epubReaderStyle';
		var optionStore = jsonDecode(localStorage.getItem(storeKey)) || {};
		if(setOption){
			option = $.extend({},optionDefault,optionStore,setOption);
			localStorage.setItem(storeKey,jsonEncode(option));
		}else{
			option = $.extend({},optionDefault,optionStore);
		}
		option.fontFamilyInfo = dataMap.fontFamily[option.fontFamily] || dataMap.fontFamily.normal;
		option.themeInfo  = dataMap.theme[option.theme];
		if(!option.themeInfo || option.theme == 'auto'){
			var isDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
			var themeDark = appOptions.theme == 'dark-mode' ? true: (appOptions.theme == 'auto' && isDark);
			option.themeInfo = themeDark ? dataMap.theme.dark : dataMap.theme.light;
		}
		if(getOption){return $.extend({},option,{dataMap:dataMap});}
		
		var $main = $('body'),$toolbar = $('#header-bar,#nav-bar');
		option.themeInfo.dark ? $main.addClass('dark-mode'):$main.removeClass('dark-mode');
		$main.css('background',option.themeInfo.background);
		$toolbar.css('background',option.themeInfo.background);
		var style = this.bookStyleMake(option); // console.log('bookStyle:',option,setOption,style);
		return style;
	},
	bookStyleMake:function(option){
		// text-size-adjust 避免字体自适应缩放(切换到滚动模式,移动端文字大小异常)
		return `
		body{
			color:`+option.themeInfo.color+`;background:none !important;
			text-size-adjust: 100%;-webkit-text-size-adjust: 100%;
			font-size:`+option.fontSize+`px !important;line-height: `+option.lineHeight+`;
			/* content-visibility:auto; 会导致部分页面切换后空白的问题 */ 
		}
		body,body *{font-weight:300;font-family:`+option.fontFamilyInfo.val+`;}
		b,strong,h1,h2,h3,h4,h5,h6,.bold,.strong{font-weight:600;}
		h3,h4,h5{margin-top:1.5em;}
		p,blockquote,p.content{
			line-height: `+option.lineHeight+`;text-indent:`+option.textIndent+`;
			margin:0.8em 0;font-size:1em;text-align: inherit;
		}
		blockquote{text-indent:0;}
		.calibre,.calibre,
		.calibre2,calibre_2,.calibre3,.calibre_3,
		.calibre4,calibre_4,.calibre5,.calibre_5,
		.calibre6,.calibre_6,.calibre7,.calibre_7,
		.calibre8,.calibre_9,.calibre9,.calibre_9,
		.calibre10,.calibre_10,.calibre11,.calibre_11,
		.calibre12,.calibre_12,.calibre13,.calibre_13,
		.calibre14,.calibre_14,.calibre15,.calibre_15,
		.calibre16,.calibre_16,.calibre17,.calibre_17,
		.calibre18,.calibre_18,.calibre19,.calibre_19{
			line-height: `+option.lineHeight+`;
		}
		p.calibre2,calibre_2,p.calibre3,p.calibre_3,
		p.calibre4,calibre_4,p.calibre5,p.calibre_5,
		p.calibre6,p.calibre_6,p.calibre7,p.calibre_7,
		p.calibre8,p.calibre_9,p.calibre9,p.calibre_9,
		p.calibre10,p.calibre_10,p.calibre11,p.calibre_11,
		p.calibre12,p.calibre_12,p.calibre13,p.calibre_13,
		p.calibre14,p.calibre_14,p.calibre15,p.calibre_15,
		p.calibre16,p.calibre_16,p.calibre17,p.calibre_17,
		p.calibre18,p.calibre_18,p.calibre19,p.calibre_19{
			line-height: `+option.lineHeight+`;text-indent:`+option.textIndent+`;
			margin:0.8em 0;font-size:1em;text-align: inherit;
		}	
		
		blockquote.calibre2,calibre_2,blockquote.calibre3,blockquote.calibre_3,
		blockquote.calibre4,calibre_4,blockquote.calibre5,blockquote.calibre_5,
		blockquote.calibre6,blockquote.calibre_6,blockquote.calibre7,blockquote.calibre_7,
		blockquote.calibre8,blockquote.calibre_9,blockquote.calibre9,blockquote.calibre_9,
		blockquote.calibre10,blockquote.calibre_10,blockquote.calibre11,blockquote.calibre_11,
		blockquote.calibre12,blockquote.calibre_12,blockquote.calibre13,blockquote.calibre_13,
		blockquote.calibre14,blockquote.calibre_14,blockquote.calibre15,blockquote.calibre_15,
		blockquote.calibre16,blockquote.calibre_16,blockquote.calibre17,blockquote.calibre_17,
		blockquote.calibre18,blockquote.calibre_18,blockquote.calibre19,blockquote.calibre_19{
			line-height: `+option.lineHeight+`;text-indent:`+option.textIndent+`;opacity:0.7;
			/* margin-left: 0;padding-left: 1em;text-indent: 0;
			border-left: 3px solid currentColor;*/
		}
		
		ul li{text-indent:0;line-height: `+option.lineHeight+`;}
		div.copyright-text p{margin:0.5em 0}	
		
		font[size="1"]{font-size: 0.8em;}
		font[size="2"]{font-size: 0.95em;}
		font[size="3"]{font-size: 1.1em;}
		font[size="4"]{font-size: 1.25em;}
		font[size="5"]{font-size: 1.4em;}
		font[size="6"]{font-size: 1.55em;}
		font[size="7"]{font-size: 1.8em;}
		font[size="8"]{font-size: 2em;}
		
		li p,p[align="center"]{text-indent: 0;}
		a p{color:`+option.themeInfo.color+`;}
		p.copyright-text {margin: 0em 0.3em;}
		p.preface,p.text{text-indent:`+option.textIndent+`;line-height: `+option.lineHeight+`;}
		/* p.p-text{margin: 0.4em 0;} */
		
		a{text-decoration:none;color: #1890ff;}
		a[href]:hover{opacity:0.6;}
		a[filepos]{margin-right:0.5em;letter-spacing:0.02em;}
		.underline{text-decoration:none;border-bottom:0.5px solid currentColor;padding-bottom: 0.1em;}
		u{
			padding-bottom:0.15em;text-decoration: none;
			border-bottom:0.5px solid currentColor;
		}
		pre{padding:0.5em;}
		code,pre{
			font-size:0.9em;border-radius: 4px;
		    font-family: Menlo,Consolas,source-code-pro,Monaco,'Liberation Mono','Ubuntu Mono',monospace,`+option.fontFamilyInfo.val+`;
		}
		code pre,.code pre{padding:0.5em;border-radius: 4px;}
		pre code{padding:0;}
		hr{border:none;border-bottom:0.6px solid currentColor;opacity:0.4;margin:1.2em 0;}
		
		body table{font-size:1em;border-collapse:collapse !important;border-spacing:0;}
		body table thead{background: #eee;}
		body table td,body table th{padding:0.2em .5em;border:1px solid #ddd;line-height:1.5;}
		body table tr td{min-width:20px;max-width: 50vw;}
		
		::-webkit-scrollbar-track-piece{
			background-color: rgba(180,180,180,0.06);
			border-radius:3px;
		}
		::-webkit-scrollbar{width:10px;height:10px;}
		::-webkit-scrollbar-thumb{
			background-color:rgba(180,180,180,0.2);
			border-radius: 12px;
			background-clip:padding-box;
			border:1px solid rgba(180,180,180,0.4);min-height: 28px;
		}
		::-webkit-scrollbar-thumb:hover {
			background-color:rgba(180,180,180,0.4);
			border:1px solid rgba(180,180,180,0.7);
		}

		[align="left"] { text-align: left; }
		[align="right"] { text-align: right; }
		[align="center"] { text-align: center; }
		[align="justify"] { text-align: justify; }
		pre {white-space: pre-wrap !important;}
		aside[epub|type~="endnote"],
		aside[epub|type~="footnote"],
		aside[epub|type~="note"],
		aside[epub|type~="rearnote"] {display: none;}		
		`;
	},
	
	resetMethod:function(){
		var self = this;
		var $loadingText = $(".loading .text");

		// 浏览器中的内容过滤插件会消耗阅读器内容iframe的once监听，导致章节内容为空
		functionHook(HTMLIFrameElement.prototype, 'addEventListener', function(type, listener, options) {
			// 仅当是load事件且iframe.part=filter时才介入；不满足条件时，返回undefined——使用原始参数
			var isReaderFrame = type === 'load' && this.getAttribute('part') === 'filter';
			if (!isReaderFrame || typeof listener !== 'function') return;

			var frame = this;
			// 处理once选项
			var once = options === true ? false : !!_.get(options,'once',false);
			var listenerOptions = options;
			if (once) {
				listenerOptions = $.extend({},options,{once:false});
			}
			// 包装监听器，跳过 about:blank 的初始加载
			var wrappedListener = function(event) {
				var doc = frame.contentDocument;
				var isEmptyInitialLoad = doc && doc.URL === 'about:blank' &&
					(!doc.body || !doc.body.childNodes.length);
				if (isEmptyInitialLoad) return;
				// 如果原本有once，在首次触发后移除包装监听器（因为once已被设为false）
				if (once) {frame.removeEventListener(type, wrappedListener, listenerOptions);}
				// 调用原始监听器，保持上下文
				return listener.call(frame, event);
			};
			// 返回修改后的参数数组（替换 listener 和 options）
			return [type, wrappedListener, listenerOptions];
		});

		// 窗口变化限流处理;避免卡顿;
		var _ResizeObserver = window.ResizeObserver;
		window.ResizeObserver = function(callback){
			var observer = new _ResizeObserver(self.throttle(callback,50));
			var _unobserve = observer.unobserve;
			observer.unobserve = function(target){
				if(!target){return;}
				return _unobserve.apply(observer,arguments);
			};
			return observer;
		};

		// 拦截fetch(支持进度条; 确保uc/夸克等浏览器默认内置fetch调用异常情况);
		window.fetch = function(url,option){
			var makeResponse = function(blob,head){
				var methods  = 'text,json,blob,arrayBuffer,bytes'.split(',');
				var bodyRead = function(){
					return new Promise(function(resolve,reject){
						blob.arrayBuffer().then(function(res){
							resolve({done:false,value:new Uint8Array(res)});
						});
					});
				};
				var response = {
					body:{getReader:function(){return {read:bodyRead}}},
					bodyUsed:false,headers:{},url:url,status:head.status,statusText:head.statusText,type:"basic",
					ok:head.status >= 200 && head.status < 300,
				};
				response.body = {getReader:function(){return {read:bodyRead}}};
				if(window.Response){response.body = (new Response(blob)).body;}
				
				$.each(methods,function(i,method){
					response[method] = function(){
						return new Promise(function(resolve,reject){
							if(method == 'text' || method == 'json'){
								blob.text().then(function(txt){
									if(method == 'text'){return resolve(txt);}
									resolve(jsonDecode(txt));
								});
							}else if(method == 'bytes'){
								blob.arrayBuffer().then(function(res){
									resolve(new Uint8Array(res));
								})
							}
							if(method == 'arrayBuffer'){blob.arrayBuffer().then(resolve);}
							if(method == 'blob'){resolve(blob);}
						});
					};
				});
				return response;
			};
			return new Promise(function(resolve, reject){
				$.ajax({
					url:url,type:"GET",dataType:"binary",
					processDownload:function(percent){
						percent = (parseFloat(percent) || 0) * 100;
						percent = percent > 100 ? 100 : (percent <= 0 ? 0 : percent);
						if(url == appOptions.filePath){$loadingText.html(percent.toFixed(0)+' %');}
					},
					error:function(){reject(arguments);},
					success:function(data,type,head){resolve(makeResponse(data,head));}
				});
			});
		};
		
		// var html = '<h1>Hello1</h1>',blobUrl = URL.createObjectURL(new Blob([html], {type:"text/html"}));
		// var $iframe = $('<iframe class="iframe-test"></iframe>').appendTo('body'),doc = $iframe.get(0).contentDocument;
		// $iframe.attr('src','data:text/html;charset=utf-8,'+encodeURIComponent(html));
		// $iframe.attr('src',blobUrl);$iframe.attr('srcdoc',html);	// 不兼容情况:uc/微信webview/android; 微信webview支持srcdoc;
		// doc.open();doc.write(html);doc.close();
		
		// fetch(blobUrl).then(function(res){
		// 	return res.blob();
		// }).then(function(res){
		// 	var reader = new FileReader();
		// 	reader.readAsText(res);
		// 	reader.onloadend = function(){
		// 		console.log(123,reader.result);
		// 		doc.open();doc.write(reader.result);doc.close();
		// 	}
		// });
		
		functionHook(DOMParser.prototype,'parseFromString',function(html,type){
			if(html){
				html = self.htmlSafe(html);
				html = html.replace(/　/g,' ');
			}
			if(html && html.indexOf('<p') == -1 && html.indexOf('<br>') > 1){
				html = html.replace(/<br>\s*(&nbsp;){2,4}/ig,'</p><p class="p-text">');
				html = html.replace(/<br>\s*( ){2,4}/ig,'</p><p class="p-text">');
				html = html.replace("<body>",'<body><p>').replace("</body>",'</p></body>');
				if(!html.indexOf('</body>')){html += "</p>";}
			} // 纯txt情况处理;
	
			// console.error('load html:',[arguments,html]);
			return [html,type];
		});
	},
	
	debounce:function(func,delay,context){
		var timer = false,self = context || this,args = [];
		return function(){
			args = arguments;
			clearTimeout(timer);
			timer = setTimeout(function(){
				func.apply(self,args);
			},delay);
		};
	},
	throttle:function(func,delay,context){
		var timer = false,self = context || this,args = [];
		return function(e){
			args = arguments;
			if(timer){return;}
			func.apply(self,args);
			timer = setTimeout(function(){timer = false;},delay);
		};
	},
	
	htmlSafe:function(html){
		html = html.replace(/[\s\/]+on(\w+)[\s\/]*=/ig,' _on$1=');// onxxx;=>_onxxx
		html = html.replace(/data:text\/html/ig,'data:text/text');// data:text/text
		html = html.replace(/<script/ig,'<_script').replace(/<\/script/ig,'</_script'); // script => _script
		
		var resetAttr = 'onclick,srcdoc,formaction'.split(','),regStr = resetAttr[0];
		for (var i = 1; i < resetAttr.length; i++) {
			regStr += '|'+resetAttr[i];
		}
		html = html.replace(new RegExp('[\\s\\/]+('+regStr+')[\\s\\/]*=','ig'),' _$1='); //
		
		var script = 'javascript',regStr = '';
		for (var i = 0; i < script.length; i++) {
			regStr += script[i]+'[\x09\x0a\x0d]*';
		}
		html = html.replace(new RegExp('('+regStr+':)','ig'),'_'+script+'_:');
		var script = 'vbscript',regStr = '';
		for (var i = 0; i < script.length; i++) {
			regStr += script[i]+'[\x09\x0a\x0d]*';
		}
		html = html.replace(new RegExp('('+regStr+':)','ig'),'_'+script+'_:');
		return html;
	}	
};appView.initView();