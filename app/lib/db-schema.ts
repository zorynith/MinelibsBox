/**
 * D1 schema + seed statements (extracted from db.ts initDatabase).
 * 与 migrations/ 目录配合使用；修改表结构时保持兼容旧库的 ensureColumns/migrations。
 */
export const SCHEMA_STATEMENTS: string[] = [
    // Users table (replaces system_member.php)
    `CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      nickname TEXT DEFAULT '',
      email TEXT DEFAULT '',
      phone TEXT DEFAULT '',
      avatar TEXT DEFAULT '',
      sex INTEGER DEFAULT 1,
      role TEXT DEFAULT 'user',
      roleID INTEGER DEFAULT 0,
      status INTEGER DEFAULT 1,
      size_max INTEGER DEFAULT 0,
      config_json TEXT DEFAULT '{}',
      last_login INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    )`,

    // User options table (replaces user_option.php, stores per-user setting key/value)
    `CREATE TABLE IF NOT EXISTS user_option (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userID INTEGER NOT NULL,
      type TEXT DEFAULT '',
      key TEXT NOT NULL,
      value TEXT DEFAULT '',
      modifyTime TEXT DEFAULT (datetime('now')),
      createTime TEXT DEFAULT (datetime('now')),
      UNIQUE (userID, type, key)
    )`,

    // Verify codes table (image captcha + message/email codes)
    `CREATE TABLE IF NOT EXISTS verify_code (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code_key TEXT NOT NULL UNIQUE,
      type TEXT DEFAULT '',
      code TEXT NOT NULL,
      cnt INTEGER DEFAULT 0,
      time INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    )`,

    // Groups table (replaces system_group.php)
    `CREATE TABLE IF NOT EXISTS groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      parent_id INTEGER DEFAULT 0,
      size_max INTEGER NOT NULL DEFAULT 0,
      size_use INTEGER NOT NULL DEFAULT 0,
      status INTEGER NOT NULL DEFAULT 1,
      sort INTEGER NOT NULL DEFAULT 0,
      parent_level TEXT NOT NULL DEFAULT ',',
      io_driver INTEGER NOT NULL DEFAULT 0,
      auth_show_type TEXT NOT NULL DEFAULT 'all',
      auth_show_group TEXT NOT NULL DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    )`,

    // Roles table (replaces system_role.php)
    `CREATE TABLE IF NOT EXISTS roles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      display INTEGER NOT NULL DEFAULT 1,
      sort INTEGER NOT NULL DEFAULT 0,
      administrator INTEGER NOT NULL DEFAULT 0,
      "system" INTEGER NOT NULL DEFAULT 0,
      auth TEXT NOT NULL DEFAULT '',
      permissions_json TEXT DEFAULT '{}',
      created_at TEXT DEFAULT (datetime('now'))
    )`,

    // User-Group mapping
    `CREATE TABLE IF NOT EXISTS user_groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      group_id INTEGER NOT NULL,
      authID INTEGER NOT NULL DEFAULT 0,
      sort INTEGER NOT NULL DEFAULT 0,
      UNIQUE (user_id, group_id)
    )`,

    // Group-Role mapping
    `CREATE TABLE IF NOT EXISTS group_roles (
      group_id INTEGER NOT NULL,
      role_id INTEGER NOT NULL,
      PRIMARY KEY (group_id, role_id)
    )`,

    // Jobs (职位, replaces system_job.php)
    `CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      display INTEGER NOT NULL DEFAULT 1,
      sort INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    )`,

    // Permission groups (权限组, replaces system_auth.php; auth is an int bitmask)
    `CREATE TABLE IF NOT EXISTS auths (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      display INTEGER NOT NULL DEFAULT 1,
      sort INTEGER NOT NULL DEFAULT 0,
      auth INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    )`,

    // Sessions table
    `CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL,
      ip TEXT NOT NULL DEFAULT '',
      ua TEXT NOT NULL DEFAULT '',
      platform TEXT NOT NULL DEFAULT '',
      device_json TEXT NOT NULL DEFAULT '',
      login_time INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`,

    // System settings (replaces system_setting.php)
    `CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`,

    // 密码连续错误锁定记录 (mirrors 001 Cache user_login_lock_{userID}_{ip})
    `CREATE TABLE IF NOT EXISTS login_lock (
      lock_key TEXT PRIMARY KEY,
      times TEXT NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT 0
    )`,

    // 请求频率限制记录 (mirrors 001 Session userRequest / userRequestAllow)
    `CREATE TABLE IF NOT EXISTS request_rate (
      rate_key TEXT PRIMARY KEY,
      times TEXT NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT 0
    )`,

    // Favorites (replaces user_fav.php, follows original user_fav table structure)
    `CREATE TABLE IF NOT EXISTS user_fav (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userID INTEGER NOT NULL,
      tagID INTEGER NOT NULL DEFAULT 0,
      name TEXT NOT NULL,
      path TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'folder',
      sort INTEGER NOT NULL DEFAULT 0,
      modifyTime TEXT DEFAULT (datetime('now')),
      createTime TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (userID) REFERENCES users(id) ON DELETE CASCADE
    )`,

    // User tags (个人标签, replaces user_tag.php)
    `CREATE TABLE IF NOT EXISTS user_tag (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userID INTEGER NOT NULL,
      name TEXT NOT NULL,
      style TEXT NOT NULL DEFAULT 'label-blue-normal',
      sort INTEGER NOT NULL DEFAULT 0,
      modifyTime TEXT DEFAULT (datetime('now')),
      createTime TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (userID) REFERENCES users(id) ON DELETE CASCADE
    )`,

    // User tag sources (标签关联文件, replaces user_tag_source.php)
    `CREATE TABLE IF NOT EXISTS user_tag_source (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userID INTEGER NOT NULL,
      tagID INTEGER NOT NULL,
      sourceID TEXT DEFAULT '',
      path TEXT NOT NULL,
      modifyTime TEXT DEFAULT (datetime('now')),
      createTime TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (userID) REFERENCES users(id) ON DELETE CASCADE
    )`,

    // Shares (replaces share.php)
    `CREATE TABLE IF NOT EXISTS shares (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      file_path TEXT NOT NULL,
      is_directory INTEGER DEFAULT 0,
      share_token TEXT NOT NULL UNIQUE,
      password_hash TEXT,
      expires_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`,

    // Share (外链分享/内部协作分享, replaces 001 share table)
    // 注: userID=0 用于站间联合分享(001 系统分享), 故不设 userID 外键
    `CREATE TABLE IF NOT EXISTS share (
      shareID INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL DEFAULT '',
      shareHash TEXT NOT NULL DEFAULT '',
      userID INTEGER NOT NULL,
      sourceID TEXT NOT NULL DEFAULT '0',
      sourcePath TEXT NOT NULL DEFAULT '',
      url TEXT NOT NULL DEFAULT '',
      isLink INTEGER NOT NULL DEFAULT 0,
      isShareTo INTEGER NOT NULL DEFAULT 0,
      password TEXT NOT NULL DEFAULT '',
      timeTo INTEGER NOT NULL DEFAULT 0,
      numView INTEGER NOT NULL DEFAULT 0,
      numDownload INTEGER NOT NULL DEFAULT 0,
      options TEXT NOT NULL DEFAULT '{}',
      createTime TEXT DEFAULT (datetime('now')),
      modifyTime TEXT DEFAULT (datetime('now'))
    )`,

    // Audit logs
    `CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      action TEXT NOT NULL,
      user_id INTEGER,
      path TEXT,
      ip TEXT,
      user_agent TEXT,
      detail TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    )`,

    // Light apps (轻应用, replaces 001 SystemLightApp model)
    `CREATE TABLE IF NOT EXISTS light_app (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      group_name TEXT NOT NULL DEFAULT 'tools',
      desc TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '{}',
      sort INTEGER NOT NULL DEFAULT 0,
      createTime TEXT DEFAULT (datetime('now')),
      modifyTime TEXT DEFAULT (datetime('now'))
    )`,

    // Plugin status & config (插件管理, replaces 001 Model('Plugin') DB storage)
    `CREATE TABLE IF NOT EXISTS plugin (
      id TEXT PRIMARY KEY,
      status INTEGER NOT NULL DEFAULT 1,
      config_json TEXT NOT NULL DEFAULT '{}',
      updateTime TEXT DEFAULT (datetime('now'))
    )`,

    // 存储配置 (001 io_source: 支持 R2/S3/OSS 等对象存储驱动; id=1 系统 R2 默认存储)
    `CREATE TABLE IF NOT EXISTS io_source (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL DEFAULT '',
      driver TEXT NOT NULL DEFAULT 'local',
      size_max INTEGER NOT NULL DEFAULT 0,
      is_default INTEGER NOT NULL DEFAULT 0,
      system INTEGER NOT NULL DEFAULT 0,
      config TEXT NOT NULL DEFAULT '{}',
      status INTEGER NOT NULL DEFAULT 1,
      add_time INTEGER NOT NULL DEFAULT 0,
      edit_time INTEGER NOT NULL DEFAULT 0
    )`,

    // 评论 (001 comment 表)
    `CREATE TABLE IF NOT EXISTS comment (
      commentID INTEGER PRIMARY KEY AUTOINCREMENT,
      pid INTEGER NOT NULL DEFAULT 0,
      userID INTEGER NOT NULL DEFAULT 0,
      targetType INTEGER NOT NULL DEFAULT 0,
      targetID INTEGER NOT NULL DEFAULT 0,
      content TEXT NOT NULL DEFAULT '',
      praiseCount INTEGER NOT NULL DEFAULT 0,
      commentCount INTEGER NOT NULL DEFAULT 0,
      status INTEGER NOT NULL DEFAULT 1,
      modifyTime INTEGER NOT NULL DEFAULT 0,
      createTime INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS comment_praise (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      commentID INTEGER NOT NULL DEFAULT 0,
      userID INTEGER NOT NULL DEFAULT 0,
      createTime INTEGER NOT NULL DEFAULT 0,
      modifyTime INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS comment_meta (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      commentID INTEGER NOT NULL DEFAULT 0,
      key TEXT NOT NULL DEFAULT '',
      value TEXT NOT NULL DEFAULT '',
      createTime INTEGER NOT NULL DEFAULT 0,
      modifyTime INTEGER NOT NULL DEFAULT 0
    )`,

    // 系统公告 (001 admin/notice, SystemNotice)
    `CREATE TABLE IF NOT EXISTS notice (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      auth TEXT NOT NULL DEFAULT '',
      mode TEXT NOT NULL DEFAULT '0',
      time INTEGER NOT NULL DEFAULT 0,
      type INTEGER NOT NULL DEFAULT 1,
      level INTEGER NOT NULL DEFAULT 0,
      enable INTEGER NOT NULL DEFAULT 0,
      sort INTEGER NOT NULL DEFAULT 0,
      createTime INTEGER NOT NULL DEFAULT 0,
      modifyTime INTEGER NOT NULL DEFAULT 0
    )`,
    // 用户收到的公告 (001 SystemNotice.userNotice*, 按用户冗余快照)
    `CREATE TABLE IF NOT EXISTS user_notice (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userID INTEGER NOT NULL DEFAULT 0,
      noticeID INTEGER NOT NULL DEFAULT 0,
      name TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      time INTEGER NOT NULL DEFAULT 0,
      type INTEGER NOT NULL DEFAULT 1,
      level INTEGER NOT NULL DEFAULT 0,
      status INTEGER NOT NULL DEFAULT 0,
      "delete" INTEGER NOT NULL DEFAULT 0,
      createTime INTEGER NOT NULL DEFAULT 0,
      UNIQUE (userID, noticeID)
    )`,

    // Department group meta (mirrors 001 group_meta table, stores groupTag etc.)
    `CREATE TABLE IF NOT EXISTS group_meta (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      groupID INTEGER NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      createTime INTEGER NOT NULL,
      modifyTime INTEGER NOT NULL,
      UNIQUE (groupID, key)
    )`,

    // Department file-tag associations (mirrors 001 GroupTag model)
    `CREATE TABLE IF NOT EXISTS group_tag_file (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      groupID INTEGER NOT NULL,
      path TEXT NOT NULL,
      tagID INTEGER NOT NULL,
      createTime INTEGER NOT NULL,
      UNIQUE (groupID, path, tagID)
    )`,

    // Source file/folder meta (mirrors 001 io_source meta: desc/systemSort/systemLock/folderPassword/user_source*)
    `CREATE TABLE IF NOT EXISTS source_meta (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sourceID TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL DEFAULT '',
      createTime INTEGER NOT NULL DEFAULT 0,
      modifyTime INTEGER NOT NULL DEFAULT 0,
      UNIQUE (sourceID, key)
    )`,

    // 加密文件夹会话 (mirrors 001 Session folderPassword_{sourceID}: 记录已通过校验的文件夹密码)
    `CREATE TABLE IF NOT EXISTS folder_password (
      userID INTEGER NOT NULL,
      sourceID TEXT NOT NULL,
      password TEXT NOT NULL,
      time INTEGER NOT NULL DEFAULT 0,
      UNIQUE (userID, sourceID)
    )`,

    // 文档密级 (mirrors 001 SourceSecret model: sourceID -> typeID)
    `CREATE TABLE IF NOT EXISTS source_secret (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sourceID TEXT NOT NULL,
      typeID TEXT NOT NULL DEFAULT '',
      createUser INTEGER NOT NULL DEFAULT 0,
      createTime INTEGER NOT NULL DEFAULT 0,
      modifyTime INTEGER NOT NULL DEFAULT 0,
      UNIQUE (sourceID)
    )`,

    // 最近访问 (mirrors 001 explorer listRecent: 记录用户最近打开的文件/文件夹)
    `CREATE TABLE IF NOT EXISTS recent (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userID INTEGER NOT NULL,
      path TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'file',
      viewTime INTEGER NOT NULL DEFAULT 0,
      UNIQUE (userID, path)
    )`,

    // Share targets (mirrors 001 share_to: 内部协作分享目标, targetType 1=user 2=group)
    `CREATE TABLE IF NOT EXISTS share_to (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      shareID INTEGER NOT NULL,
      targetType INTEGER NOT NULL,
      targetID INTEGER NOT NULL,
      authID INTEGER NOT NULL,
      authDefine INTEGER NOT NULL DEFAULT 0,
      createTime INTEGER NOT NULL,
      modifyTime INTEGER NOT NULL,
      UNIQUE (shareID, targetType, targetID)
    )`,

    // Share report (分享举报, mirrors 001 share_report; status 0=待处理 1=已处理)
    `CREATE TABLE IF NOT EXISTS share_report (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      shareID INTEGER NOT NULL,
      userID INTEGER NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      status INTEGER NOT NULL DEFAULT 0,
      createTime TEXT DEFAULT (datetime('now'))
    )`,

    // Admin task queue (后台任务, mirrors 001 Task model; status: waiting/running/stop/kill)
    `CREATE TABLE IF NOT EXISTS task (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL DEFAULT '',
      event TEXT NOT NULL DEFAULT '',
      param TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'waiting',
      processID TEXT NOT NULL DEFAULT '',
      userID INTEGER NOT NULL DEFAULT 0,
      result TEXT NOT NULL DEFAULT '',
      timeAdd INTEGER NOT NULL DEFAULT 0,
      timeUpdate INTEGER NOT NULL DEFAULT 0
    )`,

    // 任务结果临时缓存: 跨 Worker isolate 共享, 供前端 abort 后轮询 taskAction 取回
    `CREATE TABLE IF NOT EXISTS task_result (
      id TEXT PRIMARY KEY,
      result TEXT NOT NULL DEFAULT '',
      expire_at INTEGER NOT NULL DEFAULT 0
    )`,

    // 系统计划任务 (镜像 001 SystemTask; admin/autoTask/* 与 001 插件自带任务共用)
    // enable: 0/1; type: method(内部处理器, event 为处理器名) / url(定时请求, event 为地址)
    `CREATE TABLE IF NOT EXISTS system_task (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL DEFAULT '',
      type TEXT NOT NULL DEFAULT 'method',
      event TEXT NOT NULL DEFAULT '',
      time TEXT NOT NULL DEFAULT '',
      desc TEXT NOT NULL DEFAULT '',
      enable INTEGER NOT NULL DEFAULT 0,
      system INTEGER NOT NULL DEFAULT 0,
      sort INTEGER NOT NULL DEFAULT 0,
      last_time INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE INDEX IF NOT EXISTS idx_system_task_event ON system_task(event)`,

    // 通知中心发送日志 (镜像 001 plugins/msgWarning/lib/data/plugin_msgwarning_log)
    `CREATE TABLE IF NOT EXISTS plugin_msgwarning_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event TEXT NOT NULL DEFAULT '',
      userID INTEGER NOT NULL DEFAULT 0,
      method TEXT NOT NULL DEFAULT '',
      target TEXT NOT NULL DEFAULT '',
      status INTEGER NOT NULL DEFAULT 0,
      desc TEXT NOT NULL DEFAULT '',
      createTime INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE INDEX IF NOT EXISTS idx_msgwarning_log_time ON plugin_msgwarning_log(createTime)`,

    // 通知中心待推送消息 (ktips/kwarn), 前端 plugin/msgWarning/notice 轮询取走
    `CREATE TABLE IF NOT EXISTS plugin_msgwarning_notice (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userID INTEGER NOT NULL DEFAULT 0,
      event TEXT NOT NULL DEFAULT '',
      level INTEGER NOT NULL DEFAULT 1,
      method TEXT NOT NULL DEFAULT 'ktips',
      title TEXT NOT NULL DEFAULT '',
      message TEXT NOT NULL DEFAULT '',
      createTime INTEGER NOT NULL DEFAULT 0,
      status INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE INDEX IF NOT EXISTS idx_msgwarning_notice_user ON plugin_msgwarning_notice(userID, status)`,

    // 插件运行时缓存 (镜像 001 pluginCacheFileSet/Cache::set):
    // 供 yzOffice 等需要跨请求保存任务状态的插件使用, 跨 isolate 共享
    `CREATE TABLE IF NOT EXISTS plugin_cache (
      id TEXT PRIMARY KEY,
      data TEXT NOT NULL DEFAULT '',
      expire_at INTEGER NOT NULL DEFAULT 0
    )`,

    // 文件历史版本 (镜像 001 io_source_history; path=文件虚拟路径, fileKey=历史版本在 R2 的 key)
    `CREATE TABLE IF NOT EXISTS source_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT NOT NULL,
      fileKey TEXT NOT NULL,
      size INTEGER NOT NULL DEFAULT 0,
      detail TEXT NOT NULL DEFAULT '',
      createUser INTEGER NOT NULL DEFAULT 0,
      createTime INTEGER NOT NULL DEFAULT 0
    )`,

    // 文档单独权限 (镜像 001 io_source_auth; sourceID=文档虚拟路径 sourceID, targetType 1=用户 2=部门)
    `CREATE TABLE IF NOT EXISTS source_auth (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sourceID TEXT NOT NULL,
      targetType INTEGER NOT NULL,
      targetID INTEGER NOT NULL,
      authID INTEGER NOT NULL DEFAULT 0,
      authDefine INTEGER NOT NULL DEFAULT 0,
      createTime INTEGER NOT NULL DEFAULT 0,
      modifyTime INTEGER NOT NULL DEFAULT 0
    )`,

    // 数据备份记录 (镜像 001 backup 表; 备份内容存 R2 .backup/)
    `CREATE TABLE IF NOT EXISTS backup (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL DEFAULT '',
      type TEXT NOT NULL DEFAULT 'db',
      size INTEGER NOT NULL DEFAULT 0,
      createTime INTEGER NOT NULL DEFAULT 0
    )`,

    // 项目管理: 项目表 (镜像 001/plugins/project plugin_project; desc 为保留字需加引号)
    `CREATE TABLE IF NOT EXISTS plugin_project (
      projectID INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL DEFAULT '',
      "desc" TEXT NOT NULL DEFAULT '',
      status INTEGER NOT NULL DEFAULT 1,
      createUser INTEGER NOT NULL DEFAULT 0,
      modifyUser INTEGER NOT NULL DEFAULT 0,
      createTime INTEGER NOT NULL DEFAULT 0,
      modifyTime INTEGER NOT NULL DEFAULT 0
    )`,

    // 项目管理: 任务表 (isList=1 为分组节点; sort 为同级内从 1 起的连续序号)
    `CREATE TABLE IF NOT EXISTS plugin_project_task (
      taskID INTEGER PRIMARY KEY AUTOINCREMENT,
      projectID INTEGER NOT NULL DEFAULT 0,
      pid INTEGER NOT NULL DEFAULT 0,
      name TEXT NOT NULL DEFAULT '',
      "desc" TEXT NOT NULL DEFAULT '',
      status INTEGER NOT NULL DEFAULT 1,
      isList INTEGER NOT NULL DEFAULT 0,
      sort INTEGER NOT NULL DEFAULT 0,
      ownerUser INTEGER NOT NULL DEFAULT 0,
      createUser INTEGER NOT NULL DEFAULT 0,
      modifyUser INTEGER NOT NULL DEFAULT 0,
      createTime INTEGER NOT NULL DEFAULT 0,
      modifyTime INTEGER NOT NULL DEFAULT 0
    )`,

    // 项目管理: 项目扩展属性 KV (部分 key 以 JSON 存储, 见 ProjectModel metaKeyJson)
    `CREATE TABLE IF NOT EXISTS plugin_project_meta (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      projectID INTEGER NOT NULL DEFAULT 0,
      key TEXT NOT NULL DEFAULT '',
      value TEXT NOT NULL DEFAULT '',
      createTime INTEGER NOT NULL DEFAULT 0,
      modifyTime INTEGER NOT NULL DEFAULT 0,
      UNIQUE (projectID, key)
    )`,

    // 项目管理: 任务扩展属性 KV
    `CREATE TABLE IF NOT EXISTS plugin_project_task_meta (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      taskID INTEGER NOT NULL DEFAULT 0,
      key TEXT NOT NULL DEFAULT '',
      value TEXT NOT NULL DEFAULT '',
      createTime INTEGER NOT NULL DEFAULT 0,
      modifyTime INTEGER NOT NULL DEFAULT 0,
      UNIQUE (taskID, key)
    )`,

    // 项目管理: 成员表 (项目成员 taskID=0; 任务成员 projectID=0; authType 1/2/3)
    `CREATE TABLE IF NOT EXISTS plugin_project_user (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      projectID INTEGER NOT NULL DEFAULT 0,
      taskID INTEGER NOT NULL DEFAULT 0,
      userID INTEGER NOT NULL DEFAULT 0,
      authType INTEGER NOT NULL DEFAULT 1,
      createTime INTEGER NOT NULL DEFAULT 0,
      modifyTime INTEGER NOT NULL DEFAULT 0
    )`,

    // 项目管理: 增量日志 (项目级日志 taskID=0; 前端按 id 增量拉取)
    `CREATE TABLE IF NOT EXISTS plugin_project_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      projectID INTEGER NOT NULL DEFAULT 0,
      taskID INTEGER NOT NULL DEFAULT 0,
      userID INTEGER NOT NULL DEFAULT 0,
      logType TEXT NOT NULL DEFAULT '',
      "desc" TEXT NOT NULL DEFAULT '',
      createTime INTEGER NOT NULL DEFAULT 0,
      modifyTime INTEGER NOT NULL DEFAULT 0
    )`,

    // Indexes
    `CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at)`,
    `CREATE INDEX IF NOT EXISTS idx_shares_token ON shares(share_token)`,
    `CREATE INDEX IF NOT EXISTS idx_share_hash ON share(shareHash)`,
    `CREATE INDEX IF NOT EXISTS idx_share_user ON share(userID)`,
    `CREATE INDEX IF NOT EXISTS idx_user_fav_user ON user_fav(userID)`,
    `CREATE INDEX IF NOT EXISTS idx_user_fav_name ON user_fav(name)`,
    `CREATE INDEX IF NOT EXISTS idx_user_tag_user ON user_tag(userID)`,
    `CREATE INDEX IF NOT EXISTS idx_user_tag_source ON user_tag_source(tagID)`,
    `CREATE INDEX IF NOT EXISTS idx_comment_target ON comment(targetType, targetID)`,
    `CREATE INDEX IF NOT EXISTS idx_comment_user ON comment(userID)`,
    `CREATE INDEX IF NOT EXISTS idx_comment_pid ON comment(pid)`,
    `CREATE INDEX IF NOT EXISTS idx_comment_praise ON comment_praise(commentID)`,
    `CREATE INDEX IF NOT EXISTS idx_group_meta_groupID ON group_meta(groupID, key)`,
    `CREATE INDEX IF NOT EXISTS idx_group_tag_file_group ON group_tag_file(groupID, path)`,
    `CREATE INDEX IF NOT EXISTS idx_source_meta_sourceID ON source_meta(sourceID, key)`,
    `CREATE INDEX IF NOT EXISTS idx_source_secret_sourceID ON source_secret(sourceID)`,
    `CREATE INDEX IF NOT EXISTS idx_share_to_shareID ON share_to(shareID)`,
    `CREATE INDEX IF NOT EXISTS idx_share_to_target ON share_to(targetType, targetID)`,
    `CREATE INDEX IF NOT EXISTS idx_project_status ON plugin_project(status)`,
    `CREATE INDEX IF NOT EXISTS idx_project_createUser ON plugin_project(createUser)`,
    `CREATE INDEX IF NOT EXISTS idx_project_task_project ON plugin_project_task(projectID, status)`,
    `CREATE INDEX IF NOT EXISTS idx_project_task_pid ON plugin_project_task(pid)`,
    `CREATE INDEX IF NOT EXISTS idx_project_task_sort ON plugin_project_task(projectID, pid, sort)`,
    `CREATE INDEX IF NOT EXISTS idx_project_task_meta_key ON plugin_project_task_meta(key)`,
    `CREATE INDEX IF NOT EXISTS idx_project_meta_key ON plugin_project_meta(key)`,
    `CREATE INDEX IF NOT EXISTS idx_project_user_project ON plugin_project_user(projectID, taskID)`,
    `CREATE INDEX IF NOT EXISTS idx_project_user_user ON plugin_project_user(userID)`,
    `CREATE INDEX IF NOT EXISTS idx_project_log_project ON plugin_project_log(projectID, id)`,
    `CREATE INDEX IF NOT EXISTS idx_project_log_user ON plugin_project_log(userID)`,
    `CREATE INDEX IF NOT EXISTS idx_project_log_type ON plugin_project_log(projectID, logType)`,
    `CREATE INDEX IF NOT EXISTS idx_user_notice_user ON user_notice(userID)`,
    `CREATE INDEX IF NOT EXISTS idx_audit_logs_time ON audit_logs(created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_task_result_expire ON task_result(expire_at)`,
    `CREATE INDEX IF NOT EXISTS idx_plugin_cache_expire ON plugin_cache(expire_at)`,
    `CREATE INDEX IF NOT EXISTS idx_source_history_path ON source_history(path)`,
    `CREATE INDEX IF NOT EXISTS idx_source_auth_sourceID ON source_auth(sourceID)`,
    // 秒传 hash 索引 (001 io_file hashSimple/hashMd5 语义, 按用户隔离)
    `CREATE TABLE IF NOT EXISTS file_hash (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL DEFAULT 0,
      hash_md5 TEXT NOT NULL,
      hash_simple TEXT DEFAULT '',
      path TEXT DEFAULT '',
      size INTEGER DEFAULT 0,
      update_time INTEGER DEFAULT 0,
      UNIQUE (user_id, hash_md5)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_file_hash_md5 ON file_hash(user_id, hash_md5)`,
  ];

