-- fileThumb 插件默认扩展名补齐 otf/woff/woff2 与 pgm/pbm/pnm/heif。
-- coverConvert.js 的解码器早已支持这些格式, 但插件配置里没有列出时
-- explorer 列表不会注入 fileThumb, 表现为字体/PNM 文件没有封面。
-- 仅当已保存配置里还缺 woff2 时追加, 不覆盖用户的其它自定义项。
UPDATE plugin
SET config_json = json_set(
  config_json,
  '$.fileThumb',
  json_extract(config_json, '$.fileThumb') || ',otf,woff,woff2,pgm,pbm,pnm,heif'
)
WHERE id = 'fileThumb'
  AND json_valid(config_json)
  AND json_type(config_json, '$.fileThumb') = 'text'
  AND instr(json_extract(config_json, '$.fileThumb'), 'woff2') = 0;
