-- epubReader 对齐官方插件: fileExt 由旧默认值 epub 扩展为多种电子书格式。
-- 仅当已保存配置仍是旧默认值 "epub" 时更新, 不覆盖用户自定义扩展名。
UPDATE plugin
SET config_json = json_set(config_json, '$.fileExt', 'epub,mobi,azw,azw3,cbz,fb2,fbz,kf8')
WHERE id = 'epubReader'
  AND json_valid(config_json)
  AND json_extract(config_json, '$.fileExt') = 'epub';
