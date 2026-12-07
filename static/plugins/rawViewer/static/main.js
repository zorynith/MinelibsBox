kodReady.push(function(){
	Events.bind('explorer.kodApp.before',function(appList){
		appList.push({
			name:'{{package.id}}',
			title:'{{package.name}}',
			ext:"{{config.fileExt}}",
			sort:"{{config.fileSort}}",
			icon:'{{pluginHost}}static/images/icon.svg',
			callback:function(path,ext,name){
				// libraw-wasm 需要 SharedArrayBuffer, 而 SAB 只在跨域隔离
				// (COOP + COEP) 的顶层文档里可用; 隔离无法只作用于对话框 iframe。
				// 故打开独立页面 /rawviewer(由 worker 输出隔离响应头)。
				var fileUrl = core.path2url(path,true);
				try{ fileUrl = new URL(fileUrl, location.href).href; }catch(e){}
				var q = [
					'url=' + encodeURIComponent(fileUrl),
					'name=' + encodeURIComponent(name || ''),
					'quality=' + encodeURIComponent('{{config.quality}}'),
					'autoWb=' + encodeURIComponent('{{config.autoWb}}')
				].join('&');
				var win = window.open('{{APP_HOST}}rawviewer?' + q, '_blank');
				if(!win){
					var tips = LNG['rawViewer.windowBlocked'] || '浏览器拦截了新窗口, 请允许本站弹出窗口后重试';
					if(window.Tips && Tips.tips){ Tips.tips(tips,'warning'); }
					else{ alert(tips); }
				}
			}
		});
	});
});
