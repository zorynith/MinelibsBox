kodReady.push(function(){
	//if(!$.supportCanvas())return;

	//菜单追加到参数中; 监听被动触发;
	Events.bind("admin.leftMenu.before",function(menuList){
		menuList.push({
			title:"{{package.name}}",
			icon:"ri-image-fill",
			link:"admin/storage/waterMark",
			after:'admin/log',//after/before; 插入菜单所在位置;
			pluginName:"{{pluginName}}",
		});
	});
	
	var options = jsonDecode(urlDecode("{{options}}"));
	if(options.fileEncodeAllow == '1'){// 文件输出加密解密处理;
		requireAsync("{{pluginHost}}static/fileOut.min.js");
	}
	
	var $warterBox = false; // 暗水印添加;
	var waterMarkHideMake = function(){
		var styleView = 'position:fixed;z-index:99999;pointer-events:none;width:120%;height:120%;overflow:hidden;opacity:0.01;';
		var styleNode = 'width:auto;height:auto;max-width: 200px;max-height: 50px;overflow: hidden;white-space: nowrap;float:left;';
		var styleNode = styleNode +'margin:0 5px 5px 0;padding:5px 0 5px 5px;font-size:14px;font-weight:800;transform:rotateZ(-20deg);';
		var styleNode = styleNode +'margin:0 10px 10px 0;padding:10px 0 10px 5px;font-size:16px;font-weight:800;transform:rotateZ(-20deg);';
		var colorMap  = [
			'color:#000;text-shadow: 1px 1px #fff;2px 2px #fff;',
			'color:#fff;text-shadow: 1px 1px #000;2px 2px #000;',
			// 'color:#00f;text-shadow: 1px 1px #ff0;2px 2px #ff0;',
			// 'color:#0f0;text-shadow: 1px 1px #f0f;2px 2px #f0f;',
			// 'color:#f00;text-shadow: 1px 1px #0ff;2px 2px #0ff;',
		];
		var html = '',length = roundFromTo(130,180);
		for(var i = 0; i < length; i++){
			var text = '<div>'+options.text1+'</div><div>'+options.text2+'</div>';
			var color = (i % colorMap.length); color = roundFromTo(0,colorMap.length - 1);
			html += '<div i="'+i+'" style="pointer-events:none;'+styleNode+colorMap[color]+'">'+text+'</div>'
		}
		if($warterBox){$warterBox.remove();}
		$warterBox = $('<div style="'+styleView+'"></div>').appendTo('body');
		$warterBox.html(html);//console.log(222,options);
	};
	if(options.waterMarkerHidden == '1'){// 文件输出加密解密处理;
		if(!$.hasKey('waterMarkerHidden')){waterMarkHideMake();}
	}
});
