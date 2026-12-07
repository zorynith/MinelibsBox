kodReady.push(function(){
	Events.bind('explorer.kodApp.before',function(appList){
		appList.push({
			name:'{{package.id}}',
			title:'{{package.name}}',
			ext:"{{config.fileExt}}",
			sort:"{{config.fileSort}}",
			icon:'{{pluginHost}}static/images/icon.svg',
			callback:function(path,ext,name){
				var file = {
					url:core.path2url(path,true),
					name:name,
					path:path,
					ext:ext
				};
				// 解析器优先走 /static/ 同源代理(无跨域/CORS 顾虑), 外部静态域名做兜底
				var bases = [];
				var addBase = function(u){
					var p = u.replace(/^[a-z]+:\/\/[^/]+/i,'');
					for(var i = 0; i < bases.length; i++){
						if(bases[i].replace(/^[a-z]+:\/\/[^/]+/i,'') === p){ return; }
					}
					bases.push(u);
				};
				addBase('{{APP_HOST}}static/plugins/{{package.id}}/static/');
				addBase('{{pluginHost}}static/');

				var appStatic = '{{pluginHost}}static/';
				requireAsync(appStatic+'page.js'+"?v={{package.version}}",function(show){
					show(bases,file);
				});
			}
		});
	});
});
