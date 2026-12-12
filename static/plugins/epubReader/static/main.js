kodReady.push(function(){
	if( !$.supportCanvas() ) return;
	Events.bind('explorer.kodApp.before',function(appList){
		appList.push({
			name:'{{package.id}}',
			title:'{{package.name}}',
			ext:"{{config.fileExt}}",
			sort:"{{config.fileSort}}",
			icon:'{{pluginHost}}static/images/icon.png',
			callback:function(){
				core.openFile('{{pluginApi}}',"{{config.openWith}}",_.toArray(arguments));
			}
		});		
	});
	$.addStyle("body .x-item-icon.x-epub,.x-item-icon.x-mobi,.x-item-icon.x-cbz,.x-item-icon.x-fb2,.x-item-icon.x-fbz,\
		.x-item-icon.x-kf8,.x-item-icon.x-azw,.x-item-icon.x-azw3{background-image:url('{{pluginHost}}static/images/icon.png');}");
});
