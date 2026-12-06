-- pdfjs 恢复 001 默认 fileExt(pdf,djvu,ofd,ai): 此前被裁成 pdf,ai。
-- 仅当已保存配置仍是旧默认值 "pdf,ai" 时更新, 不覆盖用户自定义扩展名。
UPDATE plugin
SET config_json = json_set(config_json, '$.fileExt', 'pdf,djvu,ofd,ai')
WHERE id = 'pdfjs'
  AND json_valid(config_json)
  AND json_extract(config_json, '$.fileExt') = 'pdf,ai';
