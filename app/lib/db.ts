/**
 * D1 Database initialization and helper functions
 */

import { toUnix } from "./time";

export async function initDatabase(db: D1Database): Promise<void> {
  const stmts = [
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

  // 批量建表/索引: 单次 D1 round-trip 完成, 显著降低 worker 冷启动时间
  await db.batch(stmts.map((s) => db.prepare(s)));

  // Backward-compatible column additions for existing tables
  const ensureColumns = async (table: string, cols: Array<[string, string]>) => {
    const rows = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
    const names = new Set(rows.results.map((r) => r.name));
    const missing = cols.filter(([c]) => !names.has(c));
    if (missing.length > 0) {
      await db.batch(missing.map(([, ddl]) => db.prepare(`ALTER TABLE ${table} ADD COLUMN ${ddl}`)));
    }
  };
  await ensureColumns("groups", [
    ["size_max", "size_max INTEGER NOT NULL DEFAULT 0"],
    ["size_use", "size_use INTEGER NOT NULL DEFAULT 0"],
    ["status", "status INTEGER NOT NULL DEFAULT 1"],
    ["sort", "sort INTEGER NOT NULL DEFAULT 0"],
    ["parent_level", "parent_level TEXT NOT NULL DEFAULT ','"],
    ["io_driver", "io_driver INTEGER NOT NULL DEFAULT 0"],
    ["auth_show_type", "auth_show_type TEXT NOT NULL DEFAULT 'all'"],
    ["auth_show_group", "auth_show_group TEXT NOT NULL DEFAULT ''"],
  ]);
  await ensureColumns("roles", [
    ["label", "label TEXT NOT NULL DEFAULT ''"],
    ["display", "display INTEGER NOT NULL DEFAULT 1"],
    ["sort", "sort INTEGER NOT NULL DEFAULT 0"],
    ["administrator", "administrator INTEGER NOT NULL DEFAULT 0"],
    ["system", '"system" INTEGER NOT NULL DEFAULT 0'],
    ["auth", "auth TEXT NOT NULL DEFAULT ''"],
  ]);
  await ensureColumns("user_groups", [
    ["authID", "authID INTEGER NOT NULL DEFAULT 0"],
    ["sort", "sort INTEGER NOT NULL DEFAULT 0"],
  ]);
  await ensureColumns("sessions", [
    ["ip", "ip TEXT NOT NULL DEFAULT ''"],
    ["ua", "ua TEXT NOT NULL DEFAULT ''"],
    ["platform", "platform TEXT NOT NULL DEFAULT ''"],
    ["device_json", "device_json TEXT NOT NULL DEFAULT ''"],
    ["login_time", "login_time INTEGER NOT NULL DEFAULT 0"],
  ]);
  await ensureColumns("users", [
    ["roleID", "roleID INTEGER NOT NULL DEFAULT 0"],
  ]);

  // Seed root department (groupID=1), mirrors 001 install addGroup()
  // Seed default admin user (密码 admin123), 幂等重建: 部署重置清空数据后自动恢复登录。
  // mirrors migrations/0002_seed.sql
  // Seed default roles / user_groups / auths; 全部 batch 单次往返
  await db.batch([
    db.prepare(
      `INSERT OR IGNORE INTO groups (id, name, parent_id, parent_level, size_max, size_use, status, sort)
       VALUES (1, '根部门', 0, ',1,', 0, 0, 1, 0)`
    ),
    db.prepare(
      `INSERT OR IGNORE INTO users (username, password_hash, nickname, role, status)
       VALUES ('admin', '240be518fabd2724ddb6f04eeb1da5967448d7e831c08c8fa822809f74c720a9', 'Administrator', 'admin', 1)`
    ),
    db.prepare(
      `INSERT OR IGNORE INTO roles (id, name, label, display, sort, administrator, "system", auth)
       VALUES
         (1, 'Administrator', 'label-green-deep', 1, 2, 1, 1, ?),
         (2, '部门管理员', 'label-blue-deep', 1, 1, 0, 1, ?),
         (3, '默认用户', 'label-blue-normal', 1, 0, 0, 1, ?)`
    ).bind(
      "explorer.add,explorer.upload,explorer.view,explorer.download,explorer.share,explorer.shareLink,explorer.remove,explorer.edit,explorer.move,explorer.serverDownload,explorer.search,explorer.unzip,explorer.zip,user.edit,user.fav,admin.index.dashboard,admin.index.setting,admin.index.loginLog,admin.index.log,admin.index.server,admin.role.list,admin.role.edit,admin.job.list,admin.job.edit,admin.member.list,admin.member.userEdit,admin.member.userAuth,admin.member.groupEdit,admin.auth.list,admin.auth.edit,admin.plugin.list,admin.plugin.edit,admin.storage.list,admin.storage.edit,admin.autoTask.list,admin.autoTask.edit",
      "explorer.add,explorer.upload,explorer.view,explorer.download,explorer.share,explorer.shareLink,explorer.remove,explorer.edit,explorer.move,explorer.serverDownload,explorer.search,explorer.unzip,explorer.zip,user.edit,user.fav,admin.index.loginLog,admin.index.log,admin.member.list,admin.member.userEdit,admin.member.userAuth,admin.member.groupEdit,admin.auth.list",
      "explorer.add,explorer.upload,explorer.view,explorer.download,explorer.share,explorer.shareLink,explorer.remove,explorer.edit,explorer.move,explorer.serverDownload,explorer.search,explorer.unzip,explorer.zip,user.edit,user.fav"
    ),
    db.prepare(
      `INSERT OR IGNORE INTO user_groups (user_id, group_id, authID, sort)
       SELECT id, 1, 1, 0 FROM users WHERE username = 'admin'`
    ),
    db.prepare(
      `INSERT OR IGNORE INTO auths (id, name, label, display, sort, auth)
       VALUES
         (1, '完全控制', 'label-green-deep', 1, 2, 33554943),
         (2, '只读', 'label-blue-normal', 1, 0, 391),
         (3, '可读写', 'label-blue-deep', 1, 1, 511)`
    ),
    // Seed 默认 R2 存储 (001 io_source): 容量 10G (R2 账号级配额上限), driver 归类为对象存储(minio 兼容 S3)
    // 001 io_source.size_max 以 GB 存储 (groups/users/io 统一 GB 语义), 前端按 ×1024³ 还原字节
    db.prepare(
      `INSERT OR IGNORE INTO io_source (id, name, driver, size_max, is_default, system, config, status, add_time, edit_time)
       VALUES (1, '系统存储', 'minio', 10, 1, 1, '{}', 1, 0, 0)`
    ),
    // 修复历史脏数据: 早期种子误将系统存储 size_max 按字节写入(10737418240), 按 GB 语义修正为 10
    db.prepare(
      `UPDATE io_source SET size_max = 10 WHERE id = 1 AND size_max = 10737418240`
    ),
    // 修复历史脏数据: 仅当 authID 为空/0 或引用了不存在的 auths 记录时才回填为默认用户(3);
    // 绝不覆盖合法的 authID(1/2/3 及自定义角色)，否则每次冷启动都会破坏成员权限(对齐 001 角色持久语义)。
    db.prepare(
      `UPDATE user_groups SET authID = 3
       WHERE authID IS NULL OR authID = 0 OR authID NOT IN (SELECT id FROM auths)`
    ),
  ]);

  // 老数据回填 roleID 主角色: admin→1, user→3 (roleID 列新增前创建的存量用户)
  await db.batch([
    db.prepare(`UPDATE users SET roleID = 1 WHERE role = 'admin' AND roleID = 0`),
    db.prepare(`UPDATE users SET roleID = 3 WHERE role = 'user' AND roleID = 0`),
  ]);
}

// Storage (io_source) helpers - 001 io_source 存储配置
export async function getDefaultIoSource(db: D1Database): Promise<Record<string, any> | null> {
  return db.prepare(
    "SELECT * FROM io_source WHERE status = 1 ORDER BY is_default DESC, id ASC LIMIT 1"
  ).first<Record<string, any>>().catch(() => null);
}

export async function getIoSourceById(db: D1Database, id: number): Promise<Record<string, any> | null> {
  if (!id || id <= 0) return null;
  return db.prepare("SELECT * FROM io_source WHERE id = ?").bind(id).first<Record<string, any>>().catch(() => null);
}

export async function getIoSourceList(db: D1Database): Promise<Record<string, any>[]> {
  return db.prepare("SELECT * FROM io_source ORDER BY id ASC").all<Record<string, any>>().then((r) => r.results).catch(() => []);
}

// User helpers
export async function getUserById(db: D1Database, id: number) {
  return db.prepare("SELECT * FROM users WHERE id = ?").bind(id).first();
}

export async function getUserByUsername(db: D1Database, username: string) {
  return db.prepare("SELECT * FROM users WHERE username = ?").bind(username).first();
}

/**
 * Search users by any identity field (name/username/email/phone).
 * Mirrors 001 Model('User')->userSearch($where, $field)
 */
export async function userSearch(db: D1Database, where: Record<string, string>, field: string = "userID") {
  const fields: string[] = [];
  const values: string[] = [];
  for (const [k, v] of Object.entries(where)) {
    if (!v) continue;
    fields.push(k);
    values.push(v);
  }
  if (fields.length === 0) return null;
  // 001 uses 001 column names in $where/$field; map them to the DB schema
  const colMap: Record<string, string> = {
    name: "username",
    nickName: "nickname",
    userID: "id",
    sizeMax: "size_max",
    lastLogin: "last_login",
  };
  const whereSql = fields.map((f) => `${colMap[f] || f} = ?`).join(" AND ");
  const selectCols = field.split(",").map((f) => colMap[f.trim()] || f.trim()).join(", ");
  return db.prepare(`SELECT ${selectCols} FROM users WHERE ${whereSql} LIMIT 1`).bind(...values).first();
}

/**
 * Update a user's fields, e.g. {nickName: 'x', email: 'y', avatar: 'z'}
 * Accepts both 001 field names (nickName) and DB column names (nickname).
 */
export async function userEdit(db: D1Database, userId: number, data: Record<string, string | number>) {
  const fieldMap: Record<string, string> = {
    nickName: "nickname",
    sizeMax: "size_max",
    lastLogin: "last_login",
  };
  const sets: string[] = [];
  const params: (string | number)[] = [];
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue;
    const col = fieldMap[k] || k;
    sets.push(`${col} = ?`);
    params.push(v as string | number);
  }
  if (sets.length === 0) return { success: true, meta: { changes: 0 } };
  params.push(userId);
  return db.prepare(`UPDATE users SET ${sets.join(", ")}, updated_at = datetime('now') WHERE id = ?`).bind(...params).run();
}

// User options (mirrors 001 Model('UserOption'))
export async function getUserOption(db: D1Database, userId: number, key: string, type: string = "") {
  const row = await db.prepare("SELECT value FROM user_option WHERE userID = ? AND type = ? AND key = ?")
    .bind(userId, type, key).first<{ value: string }>();
  return row?.value ?? null;
}

export async function getAllUserOptions(db: D1Database, userId: number, type: string = "") {
  const result = await db.prepare("SELECT key, value FROM user_option WHERE userID = ? AND type = ?")
    .bind(userId, type).all<{ key: string; value: string }>();
  const map: Record<string, string> = {};
  for (const r of result.results) map[r.key] = r.value;
  return map;
}

export async function setUserOption(db: D1Database, userId: number, key: string, value: string, type: string = "") {
  const now = new Date().toISOString();
  return db.prepare(
    `INSERT INTO user_option (userID, type, key, value, modifyTime, createTime) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(userID, type, key) DO UPDATE SET value = excluded.value, modifyTime = excluded.modifyTime`
  ).bind(userId, type, key, value, now, now).run();
}

export async function deleteUserOption(db: D1Database, userId: number, key: string, type: string = "") {
  return db.prepare("DELETE FROM user_option WHERE userID = ? AND type = ? AND key = ?")
    .bind(userId, type, key).run();
}

// Source meta (mirrors 001 io_source meta columns: desc, systemSort, systemLock, folderPassword, user_source*)
export async function getSourceMeta(db: D1Database, sourceID: string | number): Promise<Record<string, string>> {
  const rows = await db.prepare("SELECT key, value FROM source_meta WHERE sourceID = ?")
    .bind(String(sourceID)).all<{ key: string; value: string }>();
  const map: Record<string, string> = {};
  for (const r of rows.results) map[r.key] = r.value;
  return map;
}

export async function getSourceMetaValue(db: D1Database, sourceID: string | number, key: string): Promise<string | null> {
  const row = await db.prepare("SELECT value FROM source_meta WHERE sourceID = ? AND key = ?")
    .bind(String(sourceID), key).first<{ value: string }>();
  return row?.value ?? null;
}

export async function setSourceMeta(db: D1Database, sourceID: string | number, key: string, value: string | null | undefined) {
  const sid = String(sourceID);
  if (value === null || value === undefined || value === "") {
    return db.prepare("DELETE FROM source_meta WHERE sourceID = ? AND key = ?").bind(sid, key).run();
  }
  const now = Math.floor(Date.now() / 1000);
  return db.prepare(
    `INSERT INTO source_meta (sourceID, key, value, createTime, modifyTime) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(sourceID, key) DO UPDATE SET value = excluded.value, modifyTime = excluded.modifyTime`
  ).bind(sid, key, String(value), now, now).run();
}

export async function setSourceMetaBulk(db: D1Database, sourceID: string | number, obj: Record<string, any>) {
  for (const [k, v] of Object.entries(obj)) {
    await setSourceMeta(db, sourceID, k, v === null || v === undefined ? "" : String(v));
  }
}

// 加密文件夹会话 (mirrors 001 Session folderPassword_{sourceID})
export async function getFolderPasswordSession(db: D1Database, userID: number, sourceID: string | number): Promise<string | null> {
  const row = await db.prepare("SELECT password FROM folder_password WHERE userID = ? AND sourceID = ?")
    .bind(userID, String(sourceID)).first<{ password: string }>()
    .catch(() => null);
  return row?.password ?? null;
}

export async function setFolderPasswordSession(db: D1Database, userID: number, sourceID: string | number, password: string) {
  const now = Math.floor(Date.now() / 1000);
  return db.prepare(
    `INSERT INTO folder_password (userID, sourceID, password, time) VALUES (?, ?, ?, ?)
     ON CONFLICT(userID, sourceID) DO UPDATE SET password = excluded.password, time = excluded.time`
  ).bind(userID, String(sourceID), password, now).run();
}

// Verify codes (image captcha + message codes) - mirrors 001 Session/Cache
export async function setVerifyCode(db: D1Database, key: string, code: string, type: string = "") {
  const now = Math.floor(Date.now() / 1000);
  return db.prepare(
    `INSERT INTO verify_code (code_key, type, code, cnt, time, created_at) VALUES (?, ?, ?, 0, ?, datetime('now'))
     ON CONFLICT(code_key) DO UPDATE SET code = excluded.code, cnt = 0, time = excluded.time, type = excluded.type`
  ).bind(key, type, code, now).run();
}

export async function getVerifyCode(db: D1Database, key: string) {
  return db.prepare("SELECT * FROM verify_code WHERE code_key = ?").bind(key).first();
}

export async function updateVerifyCodeCnt(db: D1Database, key: string, cnt: number) {
  return db.prepare("UPDATE verify_code SET cnt = ? WHERE code_key = ?").bind(cnt, key).run();
}

export async function deleteVerifyCode(db: D1Database, key: string) {
  return db.prepare("DELETE FROM verify_code WHERE code_key = ?").bind(key).run();
}

// Device list helpers (mirrors 001 Model('SystemLog')->deviceList)
// 001 中 desc 是登录时记录的设备数组 {is_wap, ua, HTTP_X_PLATFORM}, 前端据此解析
// 浏览器/系统; 这里从 detail (JSON) 还原, 无 detail 时回退到 user_agent。
function parseLoginDesc(detail: string | null, userAgent: string | null) {
  let data: any = null;
  if (detail) {
    try { data = JSON.parse(detail); } catch { data = null; }
  }
  if (!data || typeof data !== "object") {
    data = { ua: userAgent || "" };
  } else if (!data.ua) {
    data.ua = userAgent || "";
  }
  return data;
}

export async function getDeviceList(db: D1Database, userId: number, fromTime: number) {
  const result = await db.prepare(
    `SELECT id, created_at AS createTime, user_agent, detail, ip
     FROM audit_logs WHERE user_id = ? AND created_at >= ? AND action IN ('login', 'user.index.loginSubmit')
     GROUP BY ip, user_agent ORDER BY createTime DESC`
  ).bind(userId, new Date(fromTime * 1000).toISOString()).all();
  return (result.results as any[]).map((r) => ({
    id: r.id,
    createTime: toUnix(r.createTime),
    desc: parseLoginDesc(r.detail, r.user_agent),
    ip: r.ip || "",
    browser: "",
    os: "",
    address: r.ip || "",
  }));
}

export async function getUserLogs(db: D1Database, userId: number, page: number = 1, pageNum: number = 10, action?: string) {
  const offset = (page - 1) * pageNum;
  const where = action ? "AND action = ?" : "";
  const args = action ? [userId, action, pageNum, offset] : [userId, pageNum, offset];
  const result = await db.prepare(
    `SELECT id, action, path, ip, user_agent, detail, created_at AS createTime
     FROM audit_logs WHERE user_id = ? ${where} ORDER BY createTime DESC LIMIT ? OFFSET ?`
  ).bind(...(args as any)).all();
  const totalRow = await db.prepare(
    `SELECT COUNT(*) AS total FROM audit_logs WHERE user_id = ? ${where}`
  ).bind(...(action ? [userId, action] : [userId]) as any).first<{ total: number }>();
  // 登录日志: desc 需要是设备对象, 供前端解析出浏览器/系统; 其他日志 desc 仍为 action 名
  const list = (result.results as any[]).map((r) => {
    const isLogin = r.action === "user.index.loginSubmit" || r.action === "login";
    return {
      ...r,
      desc: isLogin ? parseLoginDesc(r.detail, r.user_agent) : r.action,
      createTime: toUnix(r.createTime),
      address: r.ip || "",
    };
  });
  return { list, total: totalRow?.total ?? 0 };
}

// Session helpers
export async function createSession(db: D1Database, userId: number, expiresHours: number = 24): Promise<string> {
  const id = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + expiresHours * 3600 * 1000).toISOString();
  await db.prepare("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)")
    .bind(id, userId, expiresAt).run();
  return id;
}

export async function getSession(db: D1Database, sessionId: string) {
  return db.prepare(`
    SELECT s.*, u.username, u.nickname, u.role, u.roleID, u.config_json, u.email, u.phone, u.avatar, u.sex, u.status, u.size_max, u.last_login
    FROM sessions s JOIN users u ON s.user_id = u.id
    WHERE s.id = ? AND s.expires_at > datetime('now')
  `).bind(sessionId).first();
}

export async function deleteSession(db: D1Database, sessionId: string) {
  return db.prepare("DELETE FROM sessions WHERE id = ?").bind(sessionId).run();
}

// Settings helpers
/**
 * settings 全表内存缓存(TTL 30s)。
 * 单个请求链路里 getSetting 会被调用多次(explorer/sign/csrf/login-state 等),
 * 单行查询各自计费; 改为 30s 读一次全表, 其余请求走内存查找。写入时立即失效。
 */
let settingsCache: { at: number; map: Map<string, string> } | null = null;
const SETTINGS_CACHE_TTL = 30_000;

async function loadAllSettings(db: D1Database): Promise<Map<string, string> | null> {
  if (settingsCache && Date.now() - settingsCache.at < SETTINGS_CACHE_TTL) return settingsCache.map;
  try {
    const rows = await db.prepare("SELECT key, value FROM settings").all<{ key: string; value: string }>();
    const map = new Map<string, string>();
    for (const r of rows.results || []) map.set(r.key, r.value);
    settingsCache = { at: Date.now(), map };
    return map;
  } catch {
    return null;
  }
}

/**
 * 读取设置项。
 * fresh=true 时跳过 30s 缓存直接查库, 供安装状态、CSRF 开关、签名密钥等
 * "改动后需要立即生效"的场景使用。
 */
export async function getSetting(db: D1Database, key: string, fresh = false): Promise<string | null> {
  if (!fresh) {
    const map = await loadAllSettings(db);
    if (map && map.size > 0) return map.get(key) ?? null;
  }
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

export async function setSetting(db: D1Database, key: string, value: string) {
  settingsCache = null;
  return db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").bind(key, value).run();
}

/**
 * 001 SystemOption 中语义为 "JSON 字符串" 的配置项。
 * 前端 (admin 表单 / 属性面板) 用 jsonDecode(...) 解析这些值, 因此下发时必须保持字符串,
 * 不能像其它配置那样 JSON.parse 成数组/对象。
 */
export const RAW_STRING_SETTING_KEYS = new Set(["sourceSecretList", "sourceSecretSetUser"]);

/** settings.value 的读取解析: JSON 优先, 但 sourceSecretList 等保持原始字符串。 */
export function parseSettingValue(key: string, raw: string): any {
  if (RAW_STRING_SETTING_KEYS.has(key)) return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** 写入前的归一化: 保证 sourceSecretList 始终以 JSON 字符串落库 (001 SystemOption 行为)。 */
export function normalizeSettingValue(key: string, value: any): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

// User fav helpers (follows 001 user_fav model behavior)
export async function getFavorites(db: D1Database, userId: number) {
  const result = await db.prepare(
    "SELECT * FROM user_fav WHERE userID = ? AND tagID = 0 ORDER BY sort ASC, id ASC"
  ).bind(userId).all();
  return result.results;
}

export async function addFavorite(db: D1Database, userId: number, filePath: string, fileName: string, favType: string = "folder") {
  const now = new Date().toISOString();
  const sortRow = await db.prepare(
    "SELECT COALESCE(MAX(sort), 0) + 1 AS nextSort FROM user_fav WHERE userID = ? AND tagID = 0"
  ).bind(userId).first<{ nextSort: number }>();
  return db.prepare(
    "INSERT INTO user_fav (userID, tagID, name, path, type, sort, modifyTime, createTime) VALUES (?, 0, ?, ?, ?, ?, ?, ?)"
  ).bind(userId, fileName, filePath, favType, sortRow?.nextSort ?? 0, now, now).run();
}

export async function removeFavoriteByName(db: D1Database, userId: number, name: string) {
  return db.prepare("DELETE FROM user_fav WHERE userID = ? AND name = ?")
    .bind(userId, name).run();
}

export async function renameFavorite(db: D1Database, userId: number, name: string, newName: string) {
  const now = new Date().toISOString();
  return db.prepare("UPDATE user_fav SET name = ?, modifyTime = ? WHERE userID = ? AND name = ?")
    .bind(newName, now, userId, name).run();
}

export async function favMoveTop(db: D1Database, userId: number, name: string) {
  const minRow = await db.prepare(
    "SELECT COALESCE(MIN(sort), 0) AS minSort FROM user_fav WHERE userID = ? AND tagID = 0"
  ).bind(userId).first<{ minSort: number }>();
  const now = new Date().toISOString();
  return db.prepare(
    "UPDATE user_fav SET sort = ?, modifyTime = ? WHERE userID = ? AND name = ? AND tagID = 0"
  ).bind((minRow?.minSort ?? 0) - 1, now, userId, name).run();
}

export async function favMoveBottom(db: D1Database, userId: number, name: string) {
  const maxRow = await db.prepare(
    "SELECT COALESCE(MAX(sort), 0) AS maxSort FROM user_fav WHERE userID = ? AND tagID = 0"
  ).bind(userId).first<{ maxSort: number }>();
  const now = new Date().toISOString();
  return db.prepare(
    "UPDATE user_fav SET sort = ?, modifyTime = ? WHERE userID = ? AND name = ? AND tagID = 0"
  ).bind((maxRow?.maxSort ?? 0) + 1, now, userId, name).run();
}

export async function favResetSort(db: D1Database, userId: number, idArray: Array<number | string>) {
  const now = new Date().toISOString();
  let idx = 0;
  for (const id of idArray) {
    await db.prepare("UPDATE user_fav SET sort = ?, modifyTime = ? WHERE userID = ? AND id = ?")
      .bind(idx++, now, userId, id).run();
  }
  return { success: true };
}

// Audit log helper
export async function addAuditLog(db: D1Database, action: string, userId: number | null, path: string | null, ip: string | null, ua: string | null, detail: string | null) {
  return db.prepare("INSERT INTO audit_logs (action, user_id, path, ip, user_agent, detail) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(action, userId, path, ip, ua, detail).run();
}

// ============ User tags (个人标签) ============

const DEFAULT_TAGS: { name: string; style: string }[] = [
  { name: "学习资料", style: "label-blue-normal" },
  { name: "工作资料", style: "label-red-normal" },
  { name: "个人资料", style: "label-yellow-normal" },
  { name: "其他", style: "label-green-normal" },
];

/** List a user's tags (creating default tags on first access). */
export async function getUserTags(db: D1Database, userID: number) {
  await initDefaultTags(db, userID);
  const result = await db.prepare(
    "SELECT * FROM user_tag WHERE userID = ? ORDER BY sort ASC, id ASC"
  ).bind(userID).all();
  return result.results;
}

/** Seed default tags when the user has none (mirrors 001 tag.initUserData). */
export async function initDefaultTags(db: D1Database, userID: number) {
  const done = await getUserOption(db, userID, "userTagInit", "flag");
  if (done === "ok") return;
  const existing = await db.prepare("SELECT COUNT(*) AS c FROM user_tag WHERE userID = ?").bind(userID).first<{ c: number }>();
  if ((existing?.c ?? 0) > 0) {
    await setUserOption(db, userID, "userTagInit", "ok", "flag");
    return;
  }
  const now = new Date().toISOString();
  let sort = 0;
  for (const t of DEFAULT_TAGS) {
    await db.prepare(
      "INSERT INTO user_tag (userID, name, style, sort, modifyTime, createTime) VALUES (?, ?, ?, ?, ?, ?)"
    ).bind(userID, t.name, t.style, sort++, now, now).run();
  }
  await setUserOption(db, userID, "userTagInit", "ok", "flag");
}

export async function addTag(db: D1Database, userID: number, name: string, style: string) {
  await initDefaultTags(db, userID);
  const dup = await db.prepare("SELECT id FROM user_tag WHERE userID = ? AND name = ?").bind(userID, name).first();
  if (dup) return null;
  const now = new Date().toISOString();
  const sortRow = await db.prepare(
    "SELECT COALESCE(MAX(sort), 0) + 1 AS nextSort FROM user_tag WHERE userID = ?"
  ).bind(userID).first<{ nextSort: number }>();
  const res = await db.prepare(
    "INSERT INTO user_tag (userID, name, style, sort, modifyTime, createTime) VALUES (?, ?, ?, ?, ?, ?)"
  ).bind(userID, name, style, sortRow?.nextSort ?? 0, now, now).run();
  return res.meta.last_row_id as number;
}

export async function editTag(db: D1Database, userID: number, tagID: number, data: { name?: string; style?: string }) {
  const now = new Date().toISOString();
  const sets: string[] = [];
  const params: (string | number)[] = [];
  if (data.name !== undefined) { sets.push("name = ?"); params.push(data.name); }
  if (data.style !== undefined) { sets.push("style = ?"); params.push(data.style); }
  if (sets.length === 0) return { success: true };
  sets.push("modifyTime = ?"); params.push(now);
  params.push(userID, tagID);
  return db.prepare(`UPDATE user_tag SET ${sets.join(", ")} WHERE userID = ? AND id = ?`).bind(...params).run();
}

export async function removeTag(db: D1Database, userID: number, tagID: number) {
  await db.prepare("DELETE FROM user_tag_source WHERE tagID = ? AND userID = ?").bind(tagID, userID).run();
  return db.prepare("DELETE FROM user_tag WHERE id = ? AND userID = ?").bind(tagID, userID).run();
}

export async function tagMoveTop(db: D1Database, userID: number, tagID: number) {
  const minRow = await db.prepare(
    "SELECT COALESCE(MIN(sort), 0) AS minSort FROM user_tag WHERE userID = ?"
  ).bind(userID).first<{ minSort: number }>();
  const now = new Date().toISOString();
  return db.prepare("UPDATE user_tag SET sort = ?, modifyTime = ? WHERE userID = ? AND id = ?")
    .bind((minRow?.minSort ?? 0) - 1, now, userID, tagID).run();
}

export async function tagMoveBottom(db: D1Database, userID: number, tagID: number) {
  const maxRow = await db.prepare(
    "SELECT COALESCE(MAX(sort), 0) AS maxSort FROM user_tag WHERE userID = ?"
  ).bind(userID).first<{ maxSort: number }>();
  const now = new Date().toISOString();
  return db.prepare("UPDATE user_tag SET sort = ?, modifyTime = ? WHERE userID = ? AND id = ?")
    .bind((maxRow?.maxSort ?? 0) + 1, now, userID, tagID).run();
}

export async function tagResetSort(db: D1Database, userID: number, idArray: Array<number | string>) {
  const now = new Date().toISOString();
  let idx = 0;
  for (const id of idArray) {
    await db.prepare("UPDATE user_tag SET sort = ?, modifyTime = ? WHERE userID = ? AND id = ?")
      .bind(idx++, now, userID, id).run();
  }
  return { success: true };
}

/** List the file paths associated with a tag. */
export async function getTagSources(db: D1Database, userID: number, tagID: number) {
  const result = await db.prepare(
    "SELECT * FROM user_tag_source WHERE userID = ? AND tagID = ? ORDER BY id ASC"
  ).bind(userID, tagID).all();
  return result.results;
}

export async function tagAddSources(db: D1Database, userID: number, tagID: number, files: string[]) {
  const now = new Date().toISOString();
  for (const f of files) {
    const path = f.endsWith("/") ? f.slice(0, -1) : f;
    const dup = await db.prepare(
      "SELECT id FROM user_tag_source WHERE userID = ? AND tagID = ? AND path = ?"
    ).bind(userID, tagID, path).first();
    if (dup) continue;
    await db.prepare(
      "INSERT INTO user_tag_source (userID, tagID, sourceID, path, modifyTime, createTime) VALUES (?, ?, '', ?, ?, ?)"
    ).bind(userID, tagID, path, now, now).run();
  }
  return { success: true };
}

export async function tagRemoveSources(db: D1Database, userID: number, tagID: number, files: string[]) {
  for (const f of files) {
    const path = f.endsWith("/") ? f.slice(0, -1) : f;
    await db.prepare(
      "DELETE FROM user_tag_source WHERE userID = ? AND tagID = ? AND path = ?"
    ).bind(userID, tagID, path).run();
  }
  return { success: true };
}

// LightApp helpers (mirrors 001 SystemLightApp model)
export interface LightAppItem {
  id?: number;
  name: string;
  group: string;
  desc: string;
  content: {
    type: string;
    value: string;
    icon: string;
    options: Record<string, any>;
  };
}

export async function getLightApps(db: D1Database, group: string = "all"): Promise<LightAppItem[]> {
  const rows = await db.prepare(
    "SELECT * FROM light_app ORDER BY sort ASC, id ASC"
  ).all<Record<string, any>>();
  const out: LightAppItem[] = [];
  for (const r of rows.results) {
    if (group !== "all" && r.group_name !== group) continue;
    out.push({
      id: r.id,
      name: r.name,
      group: r.group_name,
      desc: r.desc || "",
      content: safeParseJson(r.content) as LightAppItem["content"],
    });
  }
  return out;
}

export async function addLightApp(db: D1Database, app: LightAppItem): Promise<number | null> {
  const dup = await db.prepare("SELECT id FROM light_app WHERE name = ?").bind(app.name).first();
  if (dup) return null;
  const sortRow = await db.prepare(
    "SELECT COALESCE(MAX(sort), 0) + 1 AS nextSort FROM light_app"
  ).first<{ nextSort: number }>();
  const now = new Date().toISOString();
  const res = await db.prepare(
    "INSERT INTO light_app (name, group_name, desc, content, sort, createTime, modifyTime) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).bind(app.name, app.group || "tools", app.desc || "", JSON.stringify(app.content || {}), sortRow?.nextSort ?? 0, now, now).run();
  return res.meta.last_row_id as number;
}

export async function updateLightApp(db: D1Database, name: string, app: LightAppItem): Promise<boolean> {
  const target = await db.prepare("SELECT id FROM light_app WHERE name = ?").bind(name).first();
  if (!target) return false;
  const now = new Date().toISOString();
  await db.prepare(
    "UPDATE light_app SET name = ?, group_name = ?, desc = ?, content = ?, modifyTime = ? WHERE name = ?"
  ).bind(app.name, app.group || "tools", app.desc || "", JSON.stringify(app.content || {}), now, name).run();
  return true;
}

export async function removeLightApp(db: D1Database, name: string): Promise<boolean> {
  const res = await db.prepare("DELETE FROM light_app WHERE name = ?").bind(name).run();
  return (res.meta.changes ?? 0) > 0;
}

// Plugin status/config helpers (mirrors 001 Model('Plugin'))
export async function getPluginMeta(db: D1Database, id: string): Promise<{ status: number; config: Record<string, any> }> {
  const row = await db.prepare("SELECT status, config_json FROM plugin WHERE id = ?").bind(id).first<{ status: number; config_json: string }>();
  return {
    status: row ? row.status : 1,
    config: row ? safeParseJson(row.config_json) : {},
  };
}

/**
 * 一次性读取全部插件配置。
 * renderPluginsJs / buildPluginAppList 原先在 31 个插件的循环里各查一次单行,
 * 每次请求 31 次 D1 查询; 改为一次全表查询(通常不足 10 行)。
 */
export async function getPluginMetaAll(db: D1Database): Promise<Map<string, { status: number; config: Record<string, any> }>> {
  const map = new Map<string, { status: number; config: Record<string, any> }>();
  try {
    const rows = await db
      .prepare("SELECT id, status, config_json FROM plugin")
      .all<{ id: string; status: number; config_json: string }>();
    for (const r of rows.results || []) {
      map.set(String(r.id), { status: r.status, config: safeParseJson(r.config_json) });
    }
  } catch {
    /* 查询失败返回空表, 调用方按默认(启用/空配置)处理 */
  }
  return map;
}

export async function setPluginStatus(db: D1Database, id: string, status: number) {
  const now = new Date().toISOString();
  return db.prepare(
    "INSERT INTO plugin (id, status, config_json, updateTime) VALUES (?, ?, '{}', ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, updateTime = excluded.updateTime"
  ).bind(id, status, now).run();
}

export async function setPluginConfig(db: D1Database, id: string, config: Record<string, any>) {
  const now = new Date().toISOString();
  return db.prepare(
    "INSERT INTO plugin (id, status, config_json, updateTime) VALUES (?, 1, ?, ?) ON CONFLICT(id) DO UPDATE SET config_json = excluded.config_json, updateTime = excluded.updateTime"
  ).bind(id, JSON.stringify(config || {}), now).run();
}

function safeParseJson(s: string): any {
  try {
    return JSON.parse(s || "{}");
  } catch {
    return {};
  }
}
