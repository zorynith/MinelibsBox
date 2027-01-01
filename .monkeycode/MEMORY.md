# User Instruction Memory

This file records user instructions, preferences, and teachings for reference in future interactions.

## Format

### User Instruction Entry
User instruction entries should follow this format:

[User Instruction Summary]
- Date: [YYYY-MM-DD]
- Context: [Mentioned scenario or time]
- Instructions:
  - [Content of user teaching or instruction, described line by line]

### Project Knowledge Entry
Entries discovered by the Agent during task execution should follow this format:

[Project Knowledge Summary]
- Date: [YYYY-MM-DD]
- Context: Discovered by Agent while performing [specific task description]
- Category: [Operations & Deployment|Build Methods|Testing Methods|Troubleshooting & Debugging|Workflow & Collaboration|Environment Configuration]
- Instructions:
  - [Specific knowledge points, described line by line]

## Deduplication Strategy
- Before adding a new entry, check for similar or identical instructions.
- If a duplicate is found, skip the new entry or merge it with the existing one.
- When merging, update the context or date information.
- This helps avoid redundant entries and keeps the memory file tidy.

## Entries

[前端 dist 三处文件同步规则]
- Date: 2026-08-19 / 2026-12-06（用户重申并补充三处同步要求）
- Context: 用户明确要求的目录组织约定
- Instructions:
  - 三处默认全部禁止改动：static/app/dist/ 根目录（外面本体）、static/app/dist/dev/（反混淆版，仅用于定位参考）、static/app/dist/orig/（原版混淆备份）。
  - 若确需改动，必须三处同时改（根目录 + dev + orig），漏改任一处即视为未完成。
  - static/app/dist/dev/ 存放的永远是反混淆版文件；dev 里的反混淆文件仅用于定位参考（辅助理解混淆代码逻辑、定位代码位置），不得当作运行版直接替换进 dist 根目录。
  - static/app/dist/orig/ 存放的永远是原版混淆文件。
  - dev/ 与 orig/ 目录比备份文件还重要，绝不可轻易改动；根目录文件同样不得擅自改动。
  - dist 根目录文件「该用 dev 版还是 orig 版」由用户决定（只有用户知道哪些文件好坏），Agent 不得自行判断好坏、不得擅自替换任何 dist 根目录文件，必须等用户明确指示。
  - 注意：本条为 2026-08-19「只允许改 dist 根目录」的修订版，dev/orig 不再是绝对禁区，但必须与根目录同步改。

[Project Knowledge Summary]
- Date: 2026-08-15
- Context: Discovered by Agent while performing fav(收藏夹)功能本地冒烟测试
- Category: Build Methods
- Instructions:
  - 本地 dev 必须先用 `npm run build` 生成 dist 产物，再执行 `npm run dev`（即 `wrangler dev`）。此时 wrangler 读取 `dist/ssr/wrangler.json` 并自动绑定本地 D1/R2/ASSETS 环境，API 才能正常响应。
  - 缺少根目录 `wrangler.jsonc` 时 `npm run build` 只生成 dist/client（无 ssr worker bundle），wrangler dev 会 404；必须先 `cp wrangler.jsonc.example wrangler.jsonc` 再 build。
  - 本地 dev 时 ASSETS 绑定指向 `dist/client`，`static/` 源目录内容必须通过 `vite.config.ts` 的 `publicDir: "static"` 复制进 dist/client，否则前端与插件静态资源全部 404（线上部署用 wrangler.jsonc.example 的 assets.directory=./static，与本地机制不同）。
  - build 生成的 `dist/ssr/wrangler.json` 会自动继承根 `wrangler.jsonc` 的 `compatibility_flags`（含 `nodejs_compat`），重新 build 后无需手动 patch；此前 build 丢失 flag 是改 wrangler.jsonc 之前的旧产物所致。
  - 后端返回的每个文件列表项 `type` 字段必须保持 001 语义的 `"file"`/`"folder"` 二值（普通文件 `"file"`），不得填扩展名类别；前端大量逻辑（右键菜单类型、路径处理等）依赖 `type == "file"` 判断，填类别会导致文件被当作文件夹处理（如右键无"打开为"）。扩展名类别如需保留，用单独字段（如 `typeCat`）承载。
  - `npx vite dev` 只启动前端静态服务，worker API（/api/...、/index.php?MOD/ST/ACT）全部 404，不能用于后端接口测试。
  - 需要本地 D1/R2 绑定前，先执行 `cp wrangler.jsonc.example wrangler.jsonc`；该文件已被 .gitignore 忽略，测试后可删除。
  - 001 前端接口参数可通过 query（`/index.php?explorer/fav/add&path=...&name=...`）或 JSON body 传递，后端路由需兼容两种方式。

[Project Knowledge Summary]
- Date: 2026-08-15
- Context: Discovered by Agent while performing 001 插件系统复刻（纯前端五件套 DPlayer/jPlayer/photoSwipe/picasa/htmlEditor）
- Category: Build Methods
- Instructions:
  - `/api/user/view/plugins` 输出格式为 `var kodReady=[];` + 各插件 echoJs 拼接，Content-Type application/javascript；003 前端 `loadPlugin()` 遍历 `window.kodReady` 逐个执行。
  - 插件模板替换（001 PluginBase echoFile 顺序）：先 parseFile（`{{pluginHost}}`/`{{pluginHostDefault}}`/`{{pluginApi}}`/`{{pluginName}}`/`{{pluginPath}}`/`{{APP_HOST}}`/`{{staticPath}}` + `{{LNG}}`整体 + `{{config}}`整体），再 parseLang（`{{LNG['key']}}`）、parseConfig（`{{config.key}}`）、parsePackage（`{{package.key}}`）；`{{LNG}}` 替换为 urlencoded JSON 语言包、`{{config}}` 替换为 urlencoded JSON 配置。
  - 插件 package.json 是无效 JSON（`//`注释、行尾逗号、键无引号场景），须用逐字符容错解析（字符串外才剥离注释/尾逗号），勿直接 JSON.parse。
  - 插件 package.json 的 name/title 等字段本身含 `{{LNG['xxx']}}`，替换 `{{package.*}}` 前必须先对该字段做语言解析（001 appPackage 先 parseFile+parseLang 再 json_decode）。
  - 插件静态资源挂 `static/plugins/{name}/`，模板 `{{pluginHost}}` 替换为 `${appHost}plugins/{name}/`（001 中 pluginHost 指向 `?plugin/{name}/`，本实现用 ASSETS 静态直服）。
  - 插件 i18n 存 `static/plugins/i18n/{name}.{lang}.json`（从 001 `{name}/i18n/{lang}.php` 转换），语言检测复用 i18n-lang 的 detectLang。

[User Instruction Summary]
- Date: 2026-08-22
- Context: 用户明确推送范围（2027-01-01 更新：双端提交 cnb 与 github）
- Instructions:
  - 每次 `git push` 必须双端提交：CNB（origin，https://cnb.cool/Zephriel/MinelibsBox.git）和 GitHub（https://github.com/zorynith/MinelibsBox.git）。
  - origin 已配置两个 pushurl（cnb + github），`git push origin` 会同时推送两端；也可用 `git push origin HEAD && git push github HEAD:main`。
  - GitHub 认证凭据保存在本地 `.git/.git-credentials`（不入库），token 严禁泄露、严禁写入仓库或聊天输出。

[Project Knowledge Summary]
- Date: 2026-08-20
- Context: 用户提供新主域名（替换旧主域名）
- Category: Operations & Deployment
- Instructions:
  - 主域名已更换为 https://cloud.minelibs.eu.org/，需要测试时直接使用该地址（旧 mbos.minelibs.eu.org 不再作为主域名）。
  - 静态文件域名保持 https://static.minelibs.eu.org/ 不变。
  - 主域名通过 Cloudflare 控制台/DNS 绑定，仓库代码无主域名硬编码（getAppHost 动态生成）。

[Project Knowledge Summary]
- Date: 2026-08-15
- Context: Discovered by Agent while performing 001 用户系统核心账户接口复刻
- Category: Troubleshooting & Debugging
- Instructions:
  - 001 用户接口响应格式统一 `{code:true/false, data:...}`；登录返回 `{code:true, data:{userID,name,nickname,...}}`，失败 `{code:false, data:"错误文案"}`。
  - 前端密码一律 `authCrypt.encode(plain, rand5+"2&$%@(*@(djfhj1923")` 并以 `salt:1` 发送，后端用 `parseKodPassword(pass, salt)` 解码；salt 非 "1" 时按明文处理。
  - 图形验证码存 D1 `verify_code` 表（`captcha_{key}` + `kod_captcha` cookie 对 key），发送消息码必须先校验图形码。
  - `setVerifyCode` 参数顺序为 `(key, type, code)`，曾因顺序颠倒导致验证码存储错乱。
  - 找回密码两步：step0 `{type:'email'|'phone', input, msgCode}` 返回 md5 token 存 D1；step1 `{token, password, salt:1}` 重置密码。`/index/findPassword` 与 `/setting/findPassword` 双路由共用 handler。
  - userLog/userDevice 分页返回 `{list, info:{totalNum, pageNum, pageTotal, page}}`，前端消费 `pageInfo.totalNum` 而非 `total`。
  - userSearch 需将 001 列名映射为 DB 列名（name→username, nickName→nickname, userID→id, sizeMax→size_max, lastLogin→last_login）。
   - 本地 D1 状态早于 schema 扩展时，需手工 `ALTER TABLE` 补列；CI 部署仅应用 migration（D1 重置已移除，2026-08-26），线上靠 `initDatabase()` 自动建表（CREATE TABLE IF NOT EXISTS）。

[Project Knowledge Summary]
- Date: 2026-08-15
- Context: Discovered by Agent while performing 静态文件托管从 R2 切换至 GitHub Pages
- Category: Operations & Deployment
- Instructions:
  - 静态文件（static/ 目录）托管于 GitHub Pages https://static.minelibs.eu.org/（`.github/workflows/deploy-pages.yml` 将 ./static 上传发布），Worker 仅保留 API + SPA index.html 生成。
  - 静态基址由 `getStaticHost(c)` 决定：设置 `STATIC_HOST` 环境变量时返回该域名，未设置时返回 `"/"`（ASSETS binding 将 ./static 映射到 worker 根，本地 dev 兜底）。GitHub vars 已显式配置 `STATIC_HOST=https://static.minelibs.eu.org/`，CI deploy.yml 的 `--var "STATIC_HOST:${STATIC_HOST:-https://static.minelibs.eu.org/}"` 优先读 vars，缺省时用默认值兜底。
  - `wrangler.jsonc` / `wrangler.jsonc.example` 均为 .gitignore 生成物，但 `npm run typecheck` 会从 example 重新生成 worker-configuration.d.ts，新增环境变量必须同步修改 example，否则类型检查报 Env 缺字段。
  - Worker `/static/*` 路由不再读 R2，改为代理到 STATIC_HOST（前端 main.js 硬编码 `./static/...` 相对路径仍会命中该路由）；R2 FILES bucket 仅存用户数据（key 为 `{username}/...` 前缀），与 static 前缀无冲突。
  - 切换涉及点：pages.ts 的 linkHref/systemLogo/STATIC_PATH/STATIC_PATH_ALL、user-api.ts 的 kod.staticPath/logo/favicon/systemLogo/manifest icons、explorer-api.ts desktopApp 图标、plugins.ts pluginHost，全部拼 getStaticHost(c)。
  - `window.STATIC_PATH_ALL` 必须随 STATIC_PATH 一并设置指向 Pages，否则 main.js 回退到 `G.kod.APP_HOST+"static/"`（katex 等资源 404）。

[Project Knowledge Summary]
- Date: 2026-08-15
- Context: Discovered by Agent while performing 用户管理/账号设置页接口排查与 adminModel(模块 7) apiConfig 解码
- Category: Troubleshooting & Debugging
- Instructions:
  - 前端 adminModel(模块 7) 的 URL 在压缩混淆产物里是 apiConfig 对象，映射 `groupList→admin/group/get、memberList→admin/member/get、roleList→admin/role/get、jobList→admin/job/get、authList→admin/auth/get` 等；解码方法见 `/tmp/opencode/decode_root_mod7.js`（旋转 381 + RC4）。
  - 用户管理页前端用 adminModel 的 groupList/memberList/roleList，账号设置页用 userModel 的 user/setting/*（setConfig/setUserInfo/sendMsg 等），两者 URL 与 001 完全一致。
  - 后端 admin API 必须注册 `all` 路由并同时兼容 query 与 body 参数（`{...c.req.query(), ...(await parseBody(c))}`），因为前端 GET/POST 均可能使用；仅注册 get 时 POST 请求会落入 catch-all 返回 `data:null`，表现为用户目录为空。
  - 前端请求 URL 形如 `/index.php?admin/group/get&parentID=root`（参数用 `&` 分隔拼在 MOD/ST/ACT 后，不是第二个 `?`）；用 `?` 拼参数会被 URL 重写当成路径编码（`%3F`），导致参数丢失返回 data:null。
  - 根目录 `static/app/dist/main.js` 模块数组拆分不可靠（混淆代码含字符串内括号/正则），朴素括号计数会合并错模块；按 `i(4)` 引用定位模块边界或以 var s,r=[ 混淆块锚定更稳。

[Project Knowledge Summary]
- Date: 2026-08-16
- Context: Discovered by Agent while performing 账号设置无反应排查与 versionType 功能解锁
- Category: Troubleshooting & Debugging
- Instructions:
  - 账号中心「账号设置」页 init 读 `G.system.options.loginConfig.allowPhone`，根目录 options 缺 `loginConfig` 键会 TypeError 渲染中断（点击无反应）；补齐 `loginConfig:{loginWith:[],allowPhone:"1",openRegist:"0"}` 即可，无需改 handler。
  - 前端 `authCrypt.encode` 生成的 base64 去掉了 `=` padding（url-safe），后端 `atob` 直接解码报 `invalid base64` 500；`base64ToBytes` 需按 `length%4` 补 padding（mod2 补 `==`、mod3 补 `=`）。
  - `G.kod.versionType` 控制功能限制（比较值仅 `"A"` 与 `"T"`）：`"A"==` 时回收站清空/配置、用户导入、bakSupFile 备份等被 `LNG["common.version.notSupport"]` 拦截；设为非 "A" 非 "T" 值（如 `"B"`）即解锁且不影响 app 市场 `"T"!=` 判断。需同步改 `options.kod.versionType`、`system.options.versionType`、`pages.ts` SSR 预置三处。
  - 001 后端对 versionType 的限制全部是 `== 'A'` 判断（historyLocal、msg、storeImport、lightApp、msgWarning），非 A 即完整版，无其他语义。
  - 登录接口 `/user/index/loginSubmit` 未传 salt 时密码按明文处理（`parseKodPassword` salt!="1" 直接返回原文），curl 测试登录用明文即可；改密码接口必须带 `salt=1` 加密值。
   - 部署触发链：GitHub Actions `deploy.yml` 在 push 到 main 分支时自动 build + D1 迁移 + `wrangler deploy` 到 Cloudflare Worker；功能分支改动必须合并到 main 并 push 才会生效，仅 push 功能分支不会触发线上更新。CI 部署的 D1 重置步骤已于 2026-08-26 移除，线上数据保留、admin/admin123 密码不再每次重置。
  - 登录后「密码强度不足」提示是 001 预期行为：登录成功走 `passwordCheckTips`，admin123 不满足 `passwordRule:strongMore` 规则（需大小写+数字），弹窗确定后 `Router.go("setting/user/account")` 跳转账号设置页并自动聚焦改密框；该弹窗与账号设置页空白无因果关系。
  - R2 免费版额度有限，需防目录自嵌套导致对象指数膨胀：paste/cut 目录到自身子树（如 A 粘贴到 A/B 下）时前端无防护，后端 `/paste` 必须检查 `destKey.startsWith(srcKey+"/")` 并拒绝；`/rename` 同样需拒绝 `newName` 为空/含 `/`/newKey 在 oldKey 子树内。错误码用 001 现成 `explorer.moveSubPathError`（父目录不能移动到子目录）与 `common.invalidParam`。
  - `deleteDirectory`（r2.ts）默认 `maxObjects=100000, maxRounds=1000` 保护，防止活锁/并发写入时游标追着新对象无限删；正常删除大目录不受影响。
   - R2 mkdir 用 `.keep` 占位文件表示空目录，`listDirectory` 的 folders 从 `delimitedPrefixes` 解析；测试时若把 mkdir 的 `path` 与 `name` 合并传入会生成 `undefined` 名称脏对象。
   - R2 中除 `.keep` 占位外，导入/迁移还可能产生 `{dir}/` 空对象占位（key 以 `/` 结尾、size 0，如 `admin/发布目录/`）。凡遍历 R2 全部对象（`listAllFiles`）再按名归类的接口（`listFilesByType`）必须跳过 `o.key.endsWith("/")`，否则文件夹被当文件：name 带尾斜杠、`kodFileType` 判为 others 落入「其他」分类，点击走文件编辑器打开失败。
   - 个人标签的 `filesAddToTag`/`filesRemoveFromTag`：前端（main.js `tagChangeRequest`）在项有 `sourceID` 时传的是 **sourceID**（= path 的 FNV-1a hash，`fileSourceID` 不可逆），只有无 sourceID 时才传 path。后端必须遍历用户 R2 按 hash 反查真实 path（`mapSourceIDToPaths`）再读写 `user_tag_source.path`，否则把 hash 当 path 存 → 标签列表显示一串数字（如 `2184162075`），点击报 `common.pathNotExists`。读取（`listTagSourcesData`）需对纯数字 path 做反查以兼容历史脏数据；删除时同时按真实 path 与原始 sourceID 删除。

[Project Knowledge Summary]
- Date: 2026-08-16
- Context: Discovered by Agent while performing 去除前端授权/版权校验机制（checkLang/showError/checkVersion）
- Category: Troubleshooting & Debugging
- Instructions:
  - 前端授权/版权校验集中在 main.js 模块 34（License 类，`ClassBase.extend(r)` 定义，被模块 145/380/547/552 以 c(34) 引用）。核心方法：`checkVersion`（versionType==="A" 或 `G.kod` 无 versionHash 时走 free 分支 `addApp=""` 后 return，不校验）、`checkLang`（仅 `!support()` 即 version==="A" 时执行，校验 5 个 `common.copyright.*` 文案是否含 kodcloud/kodbox，否则延迟 `showError(true)`）、`checkBefore`（versionHash 二次解密校验，free 分支下不会被调用）、`showError`（所有授权错误统一出口：重置版本、清 addApp、跳 `user/license&reset=1`）。
  - 压缩混淆产物中 checkLang/showError/lisenseStyleSet/checkVersion 等方法名均为编码串，正文按字面量搜索为 0 次，不能直接按方法名 patch；需先 `node deobfuscate.js 34 > mod34_deob.js` 反混淆定位，仅 `support` 为明文。
  - Backbone（vendor.js 末尾 `window.ClassBase=Backbone.View`）的 extend 实现为 `child.prototype=_.create(parent.prototype, protoProps)` 原地复制 protoProps 自有属性。因此可在 vendor.js 加载后、main.js 加载前 hook `window.ClassBase.extend`，在调用前改写传入的 protoProps（如把 `protoProps.checkLang/showError` 替换为 no-op），即可在不改压缩 dist 的前提下禁用特定类的方法——这是改造混淆产物的通用手段。
  - 该方法仅匹配 `protoProps.checkLang` 为 function 的类（只有模块 34），不会误伤其它类；Backbone extend 的 `_.extend(child,parent,staticProps)` 会把父级静态属性复制到 child，但 hook 只作用于 `ClassBase.extend` 入口，不影响继承链。

[Project Knowledge Summary]
- Date: 2026-08-16
- Context: Discovered by Agent while performing 预览环境登录失败排查（卡登录页）
- Category: Troubleshooting & Debugging
- Instructions:
  - `getAppHost` 严禁回退到 `PUBLIC_HOST` 环境变量：预览代理不转发 X-Forwarded-Host，回退 PUBLIC_HOST 会使 `window.API_HOST`/`options.kod.appApi`/`APP_HOST` 全部指向线上域名，登录请求打不到本地 worker，表现为卡在登录页。
  - 预览代理 https 终止后以 http 转发到本地 worker，`c.req.url` 的 protocol 是 http；getAppHost 必须对非 localhost 主机强制 https，否则 https 页面发 http 请求会被浏览器按混合内容拦截，登录仍失败。
  - 正确实现：有 X-Forwarded-Host 用 `(X-Forwarded-Proto||"https")+"://"+forwardedHost`；否则用 `c.req.url` 的 host，hostname 为 localhost/127.0.0.1 时用 http，其余强制 https。
  - getAppHost 共三处需同步修改：pages.ts 内联实现、user-system.ts 的 getAppHost、user-api.ts 的 view/options 与 view/manifest 内联逻辑（后两处曾硬编码 PUBLIC_HOST，漏改会导致 appApi 仍指向线上）。
  - 本地调试登录 curl 用 `Cookie: kod_session=<sessionId>`（登录时 accessToken 与 kod_session 值相同）；`kod_session` 为 HttpOnly、`accessToken` 供前端 JS 读取。
  - wrangler dev 偶发 miniflare loopback 崩溃（报 "Network connection lost"、预览 530），多为环境内存紧张（balloon）导致 workerd 被杀；重启 `npx wrangler dev --port 8787` 即可恢复，非代码问题。
  - wrangler dev 的 esbuild watcher 在向 `static/` 批量新增大量文件（插件字体/wasm 等）时会 Go panic（栈含 `esbuild/internal/bundler`）并退出，期间请求返回 500；应在静态文件全部落盘、代码改完后再启动/重启 dev server，测试与改文件不要交叉进行。
  - 应用商店插件（autoViewer/drawio/Photopea 等）不在 kodbox 核心仓库内，官方 demo `http://demo.kodcloud.com/plugins/<name>/` 是权威来源；同一版本下 `index.js` 与本地字节一致，可用于比对并补齐缺失资源（字体/`lib/` 依赖/截图等）。

[Project Knowledge Summary]
- Date: 2026-08-17
- Context: Discovered by Agent while performing 左侧分类点击报「此类型目录不支持该操作」、面包屑显示 {block:root}>桌面>桌面>桌面、点击无反应空白警告排查
- Category: Troubleshooting & Debugging
- Instructions:
  - user/view 返回的 `io` 字段（前端 `G.io`）值必须是实际 path 类型字符串（`{source}`/`{block}`/`{userRencent}`/`{shareToMe}`/`{userFileTag}`/`{userFileType}` 等），不能是 `"KOD_SOURCE"` 字面量；值错误会让前端 pathInfoParse 的 switch、parsePathAuth、parse 的 isTruePath 全部走 default，表现为分类点击弹「此类型目录不支持该操作」、面包屑渲染异常。
  - 前端 parse path 用正则 `^\{(\w+):?(\d|[-\w]+)?\}(.*)$`，type = `{`+单词+`}`；KOD 常量值必须与之一致（KOD_USER_RECENT=`{userRencent}`、KOD_USER_SHARE_TO_ME=`{shareToMe}`、KOD_BLOCK=`{block}` 等）。
  - 虚拟路径拼写易错点：`{shareToMe}`（非 {userShareToMe}）、`{userRencent}`（非 {userRecent}）；分享落地页前缀枚举 KOD_SHARE_LINK 必须为 `{shareItemLink}`（分享目录→点文件报「此类型目录不支持操作」、右键菜单空的根因），KOD_SHARE_ITEM=`{shareItem}`、KOD_SHARE_OUTER=`{shareOuter}`，后端 user-api.ts 的 options.io 与前端落地页生成路径必须一致。
  - 分享项 `{shareItem:<id>}` 的列表/目录 pathDisplay 严禁用 `{shareItem:<id>}/...` 字面量：前端 pathInfoParse 的 f(e)（KOD_SHARE_ITEM case）用 pathDisplay 各段名做面包屑 name，字面量会导致面包屑显示 `我的协作>{shareItem:10}`；正确做法是 `pathDisplay = path.replace(/^\{shareItem:\d+\}/, share.title)`（用分享标题替换虚拟段，段数不变即兼容 f/p 两函数）。
  - 面包屑（addressChildren）由前端 pathInfoParse 的 f(e) 用 pathDisplay 生成；source 路径缺 pathDisplay 时会显示 `{source:home}` 字面量，需给 current/folderItem/fileItem 补 pathDisplay，把 `{source:home}` 前缀替换为 rootPath 显示名（"个人空间"）。
  - block 根/子节点响应严禁内嵌 `children`（无论是布尔哨兵 `children:true` 还是数组嵌套）：前端 zTree `beforeAsync` 用 `_.isEmpty(n.children)` 判断是否丢弃 async 结果，`children:true` 会判为非空导致 `t=[]` 丢弃真实子节点（文件类型/个人标签展开无反应）；内嵌数组则因 item 未走 `dataFilterTree` 递归而缺 `_itemDataBefore`/`isTreeNode`，直点导航 getSourceInfo 返回 UNDEFINED → 空白警告。正确做法是 block 节点只返回 `type/isParent/path` 不内嵌 children，子节点统一由前端展开时请求 `{block:xxx}` / `{source:home}` 异步加载。

[Project Knowledge Summary]
- Date: 2026-08-20
- Context: Discovered by Agent while performing 后台新建部门/用户/角色空成功提示、系统设置保存刷新还原排查
- Category: Troubleshooting & Debugging
- Instructions:
  - 001 后端 `show_json($data, $code, $info)` 的 `data` 是 **PHP 端已翻译文案**（LNG() 翻译后的字符串），不是 i18n key；SPA 直接 `Tips.close(data, code)` 展示 data。因此 Worker 后端返回 `"explorer.success"` 这类 key 会导致前端要么显示 key 字面量、要么因 data 非字符串回退成 `LNG["explorer.success/error"]`，表现为空成功提示/提示无文案。
  - 前端 `Tips.close`/`parseMsg` 在 vendor.js module 657：只把「字符串 data」当文案展示，不二次翻译；data 为对象/数组/空时按 `code` 回退成 `LNG["explorer.success/error"]`。所以列表类负载（对象/数组）必须直接放 data，文案类才放字符串。
  - 修复方案：新增 `app/lib/i18n.ts` 提供同步 `t(key, lang)`（内置 zh-CN/en 最小映射，缺省原样返回 key），`admin-api.ts` 与 `user-account-api.ts` 的 `ok/fail` 对「字符串 data」调用 `t()` 翻译成文案后再返回；对象/数组 data 原样返回。硬编码中文文案经 `t()` 原样透传，无需单独处理。
  - 前端 API 映射（api.js / main.js adminModel 模块 7 apiConfig）：`groupList→admin/group/get、memberList→admin/member/get、roleList→admin/role/get、jobList→admin/job/get、authList→admin/auth/get`；写接口 `admin/group/add|edit|status|remove|sort|switchGroup`、`admin/member/add|edit|status|remove|addGroup|removeGroup|switchGroup|metaInfo`、`admin/role/add|edit|remove|sort`、`admin/job/*`、`admin/auth/*`、`admin/setting/get|set`、`admin/storage/get`、`admin/server/analysis` 均已在 `app/routes/admin-api.ts` 实现，写接口成功返回 `ok("explorer.success", 回插ID?)`。
  - `admin/setting/set` 前端参数名为 `data=<json>`，Worker 逐键 UPSERT 到 `settings` 表（key=value），`admin/setting/get` JSON 优先解析返回；`allParams` 同时合并 query 与 body 以兼容前端 GET/POST。
  - `admin/member/add` 密码 `salt==="1"` 时用 `parseKodPassword` 解密，否则按明文；`groupInfo` 接受 `{"groupID":"authID"}` 或 `{"groupID":{authID:xx}}`，缺失时 fallback `{"1": roleID||3}`；写 `user_groups` 前先 `DELETE WHERE user_id=?` 再重建，`authID` 空则写 0。

[Project Knowledge Summary]
- Date: 2026-08-21
- Context: Discovered by Agent while performing 新建普通用户后桌面「我的电脑/回收站/我的相册/轻应用/使用帮助」点击报无权限/不支持/无写权限排查
- Category: Troubleshooting & Debugging
- Instructions:
  - `G.user.role`（user/view/options 注入）契约是扁平 `{权限点: 0|1}` 对象：前端 `allow(e)=G.user.isRoot==1 || !!G.user.role[e]==1`、`adminAuth/initAuth` 直接按 key 取。严禁把嵌套 `{info, allowAction, roleList}` 塞给前端（全 undefined → 一切操作判失败）。权限点来源：普通用户 `user_groups.authID` → `roles.auth`（逗号分隔权限点），admin 固定角色 1；缺省权限点必须补 0。
  - 前端 `parseSourceAuth`（KOD_SOURCE/{source:home} 权限）对非 root 用户要求 item 满足 `targetType=="user" && targetID==G.user.userID`，否则返回空 auth（「没有权限」）。explorer list 的 current/folderItem/fileItem/emptyListData/fav 项必须带 `targetType:"user"`、`targetID: user.id`（fileItem/folderItem 需透传 userID 参数）；回收站/相册走 pathAuthList 不依赖 targetType。
  - 前端 `authCheck` 是无条件 `e!="unzip"` 的 stub；`parsePathAuth` 返回 `{auth, errorMsg, sourceInfo}`，errorMsg 仅在 auth 为空时弹「无权限/不支持」提示。

[Project Knowledge Summary]
- Date: 2026-08-22
- Context: Discovered by Agent while performing 后台 job/auth/analysis 实现与本地验证
- Category: Testing Methods
- Instructions:
  - 本地 D1 查改：`npx wrangler d1 execute minelibsbox --local --command "SQL"`（用 database 名 `minelibsbox`，非 binding `local-dev`）。
  - 本地 R2 对象核验：`npx wrangler r2 object get "minelibsbox-files/{key}" --local`；或读 `.wrangler/state/v3/r2/miniflare-R2BucketObject/*.sqlite`（python3 sqlite3 查 `_mf_objects.key`）。
  - curl 测试登录：`curl -c <cookie> -X POST /api/user/index/loginSubmit -d "name=admin&password=admin123"`（明文即可，不带 salt）；`-c` 会整体覆盖 cookie 文件，多用户并发测试必须用独立 cookie 文件（-c/-b 指向不同路径），否则后登录覆盖前 session，后续请求全以最后登录用户身份。
  - 上传测试文件到指定用户空间：`curl -b cookie -X POST /api/explorer/upload/fileUpload -F "path={source:home}/桌面/" -F "name=x.txt" -F "size=N" -F "chunks=1" -F "chunk=0" -F "file=@f"`。
  - curl 测 GET/query 里含 `{source:home}`/`{userRecycle}` 等虚拟路径必须 URL 编码花括号（`%7B...%7D`），否则服务器端收到丢 `{}` 的路径被当 real 路径解析；POST 表单体（dataArr 等 JSON）无需编码。回收站/压缩验证用 `pathDelete`（无 shiftDelete 进回收站）、`recycleRestore`/`recycleDelete`、`index/zip`/`index/unzip`/`index/unzipList`/`index/zipDownload`（经 share/fileDownloadRemove 下载并自删临时 zip）。
  - 001 新用户默认初始化三件套（settingDefault 32 项 user_option + folderDefault 我的文档/图片/音乐 + lightAppDefault 桌面高德地图/icloud.oexe）在 `app/lib/user-init.ts`，member/add 与 regist 创建用户后调用。

[Project Knowledge Summary]
- Date: 2026-08-23
- Context: Discovered by Agent while performing 轻应用/插件管理系统上线验证
- Category: Operations & Deployment / Troubleshooting & Debugging
- Instructions:
   - deploy.yml 曾含 Reset D1 步骤（硬编码 TABLES 列表，2026-08-26 已整体移除），移除后所有表数据跨部署持久保留，不再清空。
  - seedLightAppsIfEmpty 首次冷启动时顺序 INSERT 24 个内置轻应用，实际可能中途中断只落库前 17 个且接口仍返回 200（无报错）；表非空后 seed 不再执行。规避：线上通过 explorer/lightApp/add 手动补齐缺失项（内置项 sort 会排末尾，可接受）。插件状态/轻应用数据因表持久，补齐后不再复发。
  - user/view/pluginDesc 是 JSONP 接口：必须带 `callback` 参数，返回 `callback("<base64>")`，base64 内容为 `# 插件名\n\n插件描述`（描述来自 plugins/{app}/lang 的 `${app}.meta.desc` 或 package.json description）；无 callback 时返回 `("...")` 无法按 JSON 解析。测试该类接口需带 callback 并用正则提取 base64。

[Project Knowledge Summary]
- Date: 2026-08-23
- Context: Discovered by Agent while performing S3 外链存储数据面实现与本地验证
- Category: Testing Methods / Troubleshooting & Debugging
- Instructions:
  - 本地验证 S3 数据面（{io:N} 挂载的 list/upload/rename/delete）需起 mock S3：`node /tmp/opencode/mock-s3.js`（node http 监听 :9123，模拟 list-objects-v2/head/get/put/delete/copy），io_source 的 config.endpoint 配 `http://localhost:9123`（buildS3Config 支持 http:// 前缀，生产 S3 用 https）。mock 存于内存，重启即清空。
  - workerd dev 对无效域名（如 test.example.invalid）fetch 抛 `jsgInternalError`（DNS lookup failed）会绕过 JS try/catch 直接 500 返回 `internal error; reference=...`；本地必须用真实可达的 mock 端点测试，无法用假域名验证 S3 链路。
  - `keyFromBase` 对空 baseKey 不得加前导斜杠（外链存储 basePath 为空时 key 若变 `/x`，uriPath 会拼出 `//bucket/` 双斜杠导致 S3 请求 404/UNHANDLED）。
  - S3 mkdir 用 `fullPath/` 占位对象（delimiter 列表以 CommonPrefix 呈现为空目录），与 R2 的 `.keep` 占位不同；S3 目录 key 必须保留尾斜杠，否则被当成文件列出。
  - Cloudflare R2 的 SigV4 签名 region **必须为 `auto`**，填 `us-east-1` 等任何 region 都会导致 `SignatureDoesNotMatch` 403（list 报 `S3 list failed: 403`）。`buildS3Config`（app/lib/s3.ts）已对 `.r2.cloudflarestorage.com` 结尾的 endpoint 强制 region=`auto`（覆盖用户填的/默认 us-east-1），其余 S3 兼容服务仍用配置值；所有 S3 请求统一走 `signedFetch`，无需其他签名路径。

[Project Knowledge Summary]
- Date: 2026-08-23
- Context: Discovered by Agent while performing 修复空间显示 0B/不限制 与系统R2存储纳入挂载
- Category: Troubleshooting & Debugging / Operations & Deployment
- Instructions:
  - 前端空间条显示"0B/不限制"的根因是 `G.user.targetSpace`（user/view/options 注入）为 `{sizeMax:0,sizeUse:0}`；左侧树空间条（bindUserSpace）只读该注入值，与 explorer list 响应的 current.driverSpace/targetSpace 无关。修复须在 user/view/options 用默认存储配额+用户已用注入（getDefaultIoSource().size_max + R2 前缀扫描，带 TTL 缓存），目录面板右上的空间条才走 list 的 current.driverSpace。
  - 系统内置存储（io_source.system=1, driver=minio）"参考 S3 改进 R2"的落地：resolveIoSource 放行 system=1 让 `{io:1}` 可浏览（走 worker 原生 R2 API，s3ConfigOf 对 system=1 返回 null）；非 admin 禁止访问（noPermission），blockDriver 仅 admin 可见系统存储，防止普通用户绕开个人空间前缀。系统存储 basePath 为空 → baseKey=""。
  - `listDirectory`（app/lib/r2.ts）对空 baseKey（存储根）时 `keyFromBase` 返回空串，若补成 `/` 前缀会导致与无前导斜杠的写入 key（如 `testdir2/.keep`）不匹配，目录列不出；空 baseKey 必须保持 prefix=""。
  - explorer list 对 io 源 targetSpace 的 sizeUse：系统 R2 走 sourceUsedSize（R2 扫描），外链 S3 走 s3ListAll 统计（s3SizeCache，key 以 `:baseKey` 结尾）；写操作后统一用 `invalidateSpaceUsageByBase(baseKey)` 同时失效 R2 sizeCache 与 s3SizeCache（R2 的 sizeCache 只按 baseKey 索引，失效 S3 需遍历 s3SizeCache 匹配后缀）。

[Project Knowledge Summary]
- Date: 2026-08-24
- Context: Discovered by Agent while performing explorer/shareOut 与 explorer/seo 匿名接口复刻
- Category: Troubleshooting & Debugging
- Instructions:
  - Hono 多个子 app 挂同一前缀（api.ts 中 route("/explorer", shareApi/publishApi/explorerApi/tagGroupApi) 并存）时，各子 app 的 `use("*")` 中间件相互干扰，新增匿名路由挂 `/explorer/xxx` 会被先注册子 app 的 `use("*", authRequired)` 前缀传播拦截（即使在本 app 中间件里做路径放行也不可靠）。匿名/站间接口必须挂独立前缀：seo→`/seo`、shareOut→`/shareOut`，并在 workers/app.ts 直连段白名单数组加入该前缀。
  - shareOut 站间联合分享的 `{source}` 站点探测 URL 为 `{siteFrom}/index.php?shareOut/sendCheckAllow`（GET），对应 worker 路由必须注册 `all` 而非 `post`，否则站间探测 404。
  - worker share 表建表时严禁给 userID 设外键：001 用 userID=0 表示系统级站间协作分享，FK 会导致 shareMake 插入报 `FOREIGN KEY constraint failed`。
  - Mcrypt 签名（001 站间密钥交换）worker 端用"明文+HMAC-SHA256"自洽方案：encode(data,key,expireSec)=b64url(payload|hmac)，payload 带过期时间戳时格式 `data\n ts\n expire`；decode 校验 hmac 与过期。仅 worker↔worker 可互操作，不与 PHP Mcrypt 兼容。

[User Instruction Summary]
- Date: 2026-08-24
- Context: 用户因功能分支未触发线上部署（CI deploy.yml 仅监听 main/master push）而不满，明确要求"以后不可以再有这样的情况"
- Instructions:
  - 所有代码改动一律直接提交到 `main` 分支并 push，**严禁擅自创建功能分支**（即使遵守了某些仓库规范）。
  - push 到 main 后必须主动确认 GitHub Actions 部署已触发并检查结果，确保改动真正上线。
  - 仅当用户明确要求创建分支时才创建；不得自行判断或套用外部分支规范。
   - 线上部署的 D1 重置已移除（2026-08-26），数据持久保留；部署仅应用 migration，新表由 worker 冷启动时 initDatabase() 自动建立。
   - admin 密码/设置"变回默认"排查：后端 initDatabase/seed/migrations 全幂等（INSERT OR IGNORE / CREATE TABLE IF NOT EXISTS），无任何自动重置逻辑；唯一能把 admin 重置为 admin123 的路径是 admin 用户被删除后 seed 重建。`admin/member/remove` 曾只排除 id=1，admin 若 id≠1 可被误删（重建后密码变回 admin123、user_option 因新 id 失效）——已加固为禁止删除 role in ('admin','root') 的用户。线上改密/重置记录在 `audit_logs`（action=user.setUserInfo / user.findPassword / admin edit user），可据此核对时间线。线上核对铁证：seed 首用户 admin 应为 userID=1，若线上 admin userID 远大于 1（实测 1418）即证明被单行 DELETE 后重建过（AUTOINCREMENT 不回退）；用 admin123 登录后可调 `GET /api/admin/member/get?groupID=1` 看全量用户 id。另发现回收站开关读写 type 不一致 bug：`user/setting/setConfig` 与 `settingDefault` 写 user_option 时 type 均为空串，explorer 删除接口却用 `getUserOption(...,"recycleOpen","config")` 读取 → 永远读不到、回收站恒为开启（表现为"关不掉/设置变回"）；读取处已改 type 空串并兼容历史 "config" 数据（explorer-api.ts:2016 区域）。又发现"设置保存后刷新全部变回"根因：`setConfig` 只写 user_option，而前端刷新后从 `user/view/options` 与 `user/index/userInfo` 的 `user.config` 读设置，这两处此前只返回硬编码默认/config_json，未合并 user_option → 保存值刷新即丢；已在这两处合并 `getAllUserOptions(type='')` 覆盖默认（user-api.ts）。编辑器配置同理：前端 `explorer/editor/setConfig`（单 key/value）此前后端无路由、被通配路由吞掉静默失败，且 `/view/options` 的 `editorConfig` 返回空对象 → 编辑器设置同样刷新丢失；已补后端路由存 `user_option(type='editor')`，并在 `/view/options` 返回 `editorConfig` 时合并该类型（explorer-api.ts /editor/setConfig）。头像走 users.avatar 直接读写，无此问题。

[Project Knowledge Summary]
- Date: 2026-08-25
- Context: Discovered by Agent while performing 复刻 5 个 kodbox 插件 (CADViewer/drawio/Photopea/bisheng/PDFTron)
- Category: Troubleshooting & Debugging / Testing Methods
- Instructions:
  - plugin-api 的通用匿名文件流端点 (act===fileOut, streamFileByToken) 必须放在 pluginHandler 最前（所有插件 render 分支之前）分发，否则 fileViewLinkOut 生成的 fileOut URL 会被 CADViewer/drawio/Photopea/bisheng/PDFTron 各自的 render 分支拦截而返回错误页。
  - curl 用 sendAsBinary 模式上传测试文件（/api/explorer/upload/fileUpload）时，必须显式 `-H "Content-Type: application/octet-stream"`：`--data-binary` 默认 Content-Type 为 application/x-www-form-urlencoded，会走 parseBody 分支导致 "No file"。
  - 分享单文件的外链落地 path 是 `{shareItemLink:hash}`（不含文件名后缀），shareFileKeyOf/parseShareLinkRel 按此解析；带后缀的 path 会被 joinShareRealPath 拼成错误的 `/test.docx/test.docx`。
  - drawio 复刻：001 template.php 的 `$content` 由 app.php 定义为文件原文（`file_get_contents(filePathLinkOut)`），worker 端 edit() 传 JSON.stringify(文件文本) 加载已有图表，newfile 由内容是否含 `<diagram>` 决定；模板中 001 的 `$.ajax`（依赖 app/dist/lib.js 的 jQuery）在独立 iframe 页面不可用，worker 版 template.html 用原生 fetch 替换。
  - HMAC-MD5（PHP hash_hmac('md5')，bisheng callURL 签名）worker 端实现：mcrypt.ts 的 md5 已重构出 md5Core(bytes) 支持字节输入，新增导出 hmacMd5(key,msg)；WebCrypto 不支持 MD5，必须用纯 JS。
  - 线上 Worker 域名 minelibsbox.minelibs.workers.dev；本沙箱对 *.workers.dev 的 DNS 返回污染 IP（face:b00c），需先经 DoH（https://dns.google/resolve）取真实 Cloudflare IP，再用 `curl --resolve host:443:<ip>` 或 playwright `--host-resolver-rules=MAP host <ip>` 访问；playwright 需 `channel:'chromium'`（新版默认找缺失的 headless_shell）。
  - Photopea 插件 static 是途图图（tuyitu）定制版：pp.js 的 NJ.zC 仅当 NJ.rk()（localStorage key `0_token` 未过期）为真才执行启动回调，否则 setTimeout 轮询；未登录 ps.tuyitu.com 时停在启动欢迎页、不自动打开 files（fileUrl 仍会 200）。属插件原版行为，改用官方 https://www.photopea.com/#<config> 才免登录。
  - CADViewer 的 sharecad `/cadframe/load?url=` 页在顶层窗口会执行 `if(window.self===window.top)location.href="/Viewer"+hash`（hash 为空→丢文件），仅在 iframe 内才渲染查看器；故 renderCADViewer 必须返回承载 iframe 的 HTML，不能 302 跳到 sharecad。
  - autoViewer（官方 3D/CAD Smart Viewer v1.11，纯前端 libredwg WASM）要求 DXF 结构完整：必须含 `HEADER` + `TABLES`（至少 `LTYPE`、`LAYER` 各一条记录）+ `ENTITIES`。仅 `ENTITIES` 段的精简 DXF 会一直卡在 `Rendering ...`；`TABLES` 段为空时会在官方 `index.js` 的 `resultParse`（约 line 5738）循环 `itemData.values.length` 抛 `Cannot read properties of undefined (reading 'length')`。属官方插件固有行为、非集成 bug，排查"DXF 打不开"应先检查文件是否缺段，而非改集成代码；测试用 DXF 需带完整 TABLES。线上主域 `https://cloud.minelibs.eu.org/`（workers.dev 需 DoH 取真实 IP 再 --resolve）。

[User Instruction Summary]
- Date: 2026-08-25
- Context: 用户因 getStaticHost 曾被改成返回 "/"（worker 根/ASSETS 加载静态资源）导致线上全部静态资源 404、图标全变文件夹、大量功能无法打开而明确重申
- Instructions:
  - 主站（Cloudflare Worker）绝对不能存/加载静态文件，静态资源一律全部托管在 GitHub Pages（https://static.minelibs.eu.org/），`getStaticHost` 必须始终返回 STATIC_HOST 域名，严禁改成返回 "/" 或走 worker ASSETS。
  - 任何时候都不允许把插件静态资源、前端 CSS/JS、图标等改为主站同源加载；这类改动会因 Worker 静态资源不全导致全站损坏。
  - 跨域问题（如插件 WebViewer iframe 在静态域发起数据请求）必须用「带签名 token 的匿名文件流 URL / CORS」等数据面方案解决，不得靠改静态资源归属解决。

[Project Knowledge Summary]
- Date: 2026-08-25
- Context: Discovered by Agent while performing 修复 PDFTron 预览语言始终英文（WebViewer 渲染页 cloud 域与 UI static 域跨域）
- Category: Troubleshooting & Debugging
- Instructions:
  - WebViewer 渲染页（cloud 域）加载的库从 static 域拉取时 UI iframe 位于不同域名，WebViewer() 的 promise 会被 reject（console 报 "Viewer is on a different domain...cross domain permissions"），`.then(instance => ...)` 永远不执行 → `instance.setLanguage()` 等 API 从未调用 → UI 保持英文。服务端渲染页即使输出 `setLanguage("zh_cn")` 也无效。
  - 官方跨域方案（见 docs.apryse.com/web/guides/remote-lib 与 config-files）：WebViewer `config` 选项指向一个 JS 文件，该文件在 UI iframe 上下文内执行，可用 `readerControl` 全 API（setLanguage/setTheme/disableElements/setHeaderItems 等）。加载链路：UI 发 requestConfig → 主库回 responseConfig（config URL）→ UI 用 script 标签加载执行；若主库（app）与 UI 跨域，必须把 app origin 写进 `lib/ui/configorigin.txt`（每行一个，支持通配符），否则 UI 拒绝加载并 console.warn。
  - 数据传递：WebViewer `custom` 选项（字符串）经 `_getHTML5OptionsURL` 拼进 UI iframe URL `&custom=`，config 内用 `readerControl.getCustomData()` 读取；适合把 lang/theme/权限/saveUrl 等按用户动态生成的 JSON 传进去。
  - 实施要点：config.js 是静态文件必须放 GitHub Pages（与 UI 同域，script 加载无 CORS）；template.html 不再在 `.then()` 里调 API（跨域不执行），改为 `WebViewer({..., config:"<static>/.../config.js", custom: JSON.stringify({...})}).catch(()=>{})`；config 里用"readerControl 已就绪直接执行 + viewerLoaded 监听 + 500ms 轮询兜底"三重保障处理时序竞态。
  - 无头浏览器验证 PDFTron 语言：全局 playwright（NODE_PATH=/usr/local/lib/node_modules）加载线上渲染页（先 form 登录 admin/admin123，loginSubmit 要求 form 编码而非 JSON），进 iframe 查 `window.readerControl.i18n.language`；服务端 detectLang 按 Accept-Language（=playwright locale），中文用户场景用 `newContext({locale:'zh-CN'})`，无语言 cookie + D1 重置后语言由 Accept-Language 决定。

[Project Knowledge Summary]
- Date: 2026-08-25
- Context: Discovered by Agent while performing 多云存储驱动适配层（S3兼容系+七牛+又拍云）实现与端到端验证
- Category: Testing Methods / Troubleshooting & Debugging
- Instructions:
  - 驱动全集契约（app/lib/io.ts ioDriverKind）：S3 兼容系 13 个（s3/oss/cos/obs/oos/jos/minio/eos/eds/moss/nos），前端表单字段统一 `accessKey/secret/bucket/domain(即endpoint)/basePath/ioUploadServer/ioFileOutServer`；qiniu 加 `signVer`（region z0/z1/z2/na0/as0，管理API走 rs.qiniu.com，上传 upload.qiniup.com 按 region 分端）；uss 为 `bucket/username/userpass/domain/token`，管理 API api.upyun.com + 新版 HMAC-SHA1 签名（见下条）；ftp/webdav 因 Worker 无出站 TCP 直接拦截提示（FTP_UNSUPPORTED_MSG）；baidu/onedrive 不在前端存储表单驱动列表内不处理。ioGroupType 分组 loc/obj/net/oth。
  - 端到端验证链（本地 dev :8799）：POST form-urlencoded 登录 → `admin/storage/add`（config 为 JSON 字符串，直接存前端表单字段原名，domain 即 endpoint）→ `{io:N}` 浏览/mkdir/上传/下载/rename/delete → `admin/storage/get` 的 sizeUse/fileNum 走 ioClientFromConfig+listAll 实时统计。mock S3（node /tmp/opencode/mock-s3.js :9123）验证全链路。
  - 前端存储表单无头验证要点：驱动下拉是 select2 隐藏控件（原生 select aria-hidden），须点击 `.store-type-box .select2-container .select2-selection` 展开再点 `.select2-results__option`（jQuery .val().trigger('change') 不触发 formBanner onChange，字段不渲染）；保存用 `.form-save-button`（DOM click 即可，POST 发 admin/storage/add）；前端保存后 driver 存驼峰（oss→Oss），后端统计按小写匹配需兼容。
  - 七牛签名规范（401/404 根因，2026-08-26 官方 SDK 逐行对齐确认）：新版默认 **Qiniu 时间戳签名**，sign = b64url(hmac_sha1(SK, `"<METHOD> <path?query>\nHost: <host>\nContent-Type: <ct>\nX-Qiniu-Date: <date>\n\n"`))，Authorization 头 `Qiniu AK:sign` 并带 `X-Qiniu-Date` 头；签名 base64 **必须保留 `=` padding**（只有 URL 里才可去 padding）。旧版 QBox 签名串 = `path?query+\n`（**含 query**）可作参考但官方 SDK 默认已不用。管理/列举端点域名是 **qbox.me 后缀**（华东 rs/rsf.qbox.me、华北 rs-z1/rsf-z1、华南 -z2、北美 -na0、新加坡 -as0），**不是 qiniu.com**；**列举走 RSF 服务（rsf-*），stat/delete/copy 走 RS 服务（rs-*），host 不同**，bucket 区域不符返回 401/631。上传凭证 sign = b64url(hmac(SK, putPolicy_b64)) 无换行且保留 padding。排查方法：pip 装官方 qiniu SDK 用同 AK/SK 跑 bucket.list，通则凭证有效、问题在实现细节。
  - 又拍云 uss 签名规范（2026-08-26 对齐官方 upyun npm SDK）：新版签名 sign = **base64(hmac_sha1(操作员密码, `<METHOD>&<uri>&<date>`))**，Authorization 头 `UPYUN <操作员名>:<sign>` + `X-Date` 头（GMT 字符串，值=签名里的 date）；**不含 content_type/content_md5**（GET/PUT 都不参与）。uri 用**未编码原始路径**（形如 `/bucket/dir/文件名.txt`），请求 URL 再 percent-encode，服务端按解码后 URI 校验。字符串按 `charCodeAt&0xFF`（latin1）处理而非 UTF-8——签名算法已原样移植到 app/lib/hmac-sha1.ts（b64HmacSha1，与官方 hmacsha1 包逐字节一致，含中文路径全部 MATCH）。旧式 MD5 链 `md5(pwdMd5&uri&method&contentMd5&contentType&date)` 已弃用；若误用会 401。下载走用户 domain 或 `{bucket}.b0.upaiyun.com`（公开直链）。

[Project Knowledge Summary]
- Date: 2026-08-26
- Context: Discovered by Agent while performing 修复 io 外链存储(zip/文档阅读器/编辑)功能缺失
- Category: Workflow & Collaboration / Architecture
- Instructions:
  - explorer-api 中所有对文件对象的操作(读/写/head/list/delete)必须同时具备 R2 与 io 两条分支: 用 `ioClientOf(src.source)`(别名 externalIoOf) 判断, io 非空走 io 接口, 否则走 c.env.FILES。任何新增 R2-only 的 explorer 操作都会导致 {io:N} 挂载(七牛/又拍/S3)功能报错。
  - 已抽统一 helper(explorer-api.ts 顶部): readObjectBytes(c,src,relPath)/writeObject(c,src,relPath,body,ct)/headObject(c,src,relPath)/uniqueNameInDirSrc(c,src,dir,name), 新增 io 读写一律复用, 不要手写 R2 分支。
  - 虚拟路径 {io:N}/xxx 或 {source:home}/xxx 必须保留前缀传给 resolveFileSource; 严禁先用 toRealPath/normDirPath 剥掉前缀再解析(会把目标目录解析到个人 R2 空间)。仅 baseKey 拼接相对路径时才用 toRealPath。
  - io 目录占位对象(dir/, mkdir 创建)在列出该目录自身时会被 io.list 当作子项返回, 须按 f.key===prefix 过滤(explorer-api /list/path io 分支)。
   - zip/unzipList/zipDownload/zip/unzip 与 editor/fileGet|fileSave、index/fileSave、fileView/index、fav/get 历史上均为 R2-only, 已全部修复(2026-08-26, commit 4b5e48b); 分享(share-api)对 io 挂载文件的分享仍未支持, 属已知缺口。


[Project Knowledge Summary]
- Date: 2026-08-26
- Context: Discovered by Agent while performing 修复删除/清空回收站报"参数错误"、长任务 abort 后"操作失败"误报排查
- Category: Troubleshooting & Debugging / Operations & Deployment
- Instructions:
  - 前端长任务机制：所有写操作(rename/pathPast/pathCuteTo/pathCopyTo/pathDelete/recycleDelete/recycleRestore/zip/unzipList/unzip/zipDownload 共 11 个)经 pathModel 包装，参数自动加 `longTaskID=<操作>_<md5>`，请求发出 500ms 后 xhr.abort()，随后轮询 `user/setting/taskAction?action=get&id=<longTaskID>`（5 秒窗口内重试，超时只显示"操作失败"）。后端契约：接口带 longTaskID 时必须把结果写入跨请求共享缓存；taskAction 命中缓存返回 `{code:true,data:结果,info:"task_finished"}`（未命中返回 taskEmpty 且前端不替换已显示的错误）。回收站清空/还原全量操作发 `{all:1}`（无 dataArr），后端 recycleDelete/recycleRestore 必须支持 all=1 分支，否则报"参数错误"。
  - **Cloudflare Workers 多 isolate 下模块级内存 Map 跨请求不共享**：内存缓存把 pathDelete（写）与 taskAction（轮询）常分到不同 isolate → 永远 miss → 误报"操作失败"。跨请求状态一律必须落 D1 持久化，不能存模块级内存。修复：`app/lib/task-result-cache.ts` 的 `taskResultSet(db,id,value,ttlSec=300)`(INSERT ON CONFLICT DO UPDATE) 与 `taskResultGet(db,id)`（读取即删、读时清过期），explorer-api 11 个 emit 点、user-api taskActionHandler、share 页 user/view/taskAction 共用此缓存。
  - 本地 wrangler dev 是单 isolate，内存缓存测试全会通过，会掩盖跨 isolate bug；涉及跨请求缓存/状态的机制必须线上验证（实测法：curl pathDelete 一个不存在文件触发长任务 + taskAction 轮询，看是否 task_finished 而非 taskEmpty）。
  - D1 表结构变更（新增表/列）必须同步加 `migrations/000x_*.sql` 并在 `initDatabase()` 建表（CREATE TABLE IF NOT EXISTS），本地 dev 已有旧 schema 时需手工 ALTER 补列。
   - D1 单值写入有大小上限，超大结果（如巨大 zip 的 unzipList 列表）写 task_result 会被拒导致 abort 后 miss；此类结果需控制体积或跳过缓存，不能无界直写。

[Project Knowledge Summary]
- Date: 2026-09-13
- Context: Discovered by Agent while performing 复刻 officeLive/yzOffice 两个在线预览插件
- Category: Troubleshooting & Debugging / Testing Methods
- Instructions:
  - 001 插件 package.json 可能存在字符串内**字面换行**（如 officeLive 的多行 networkDesc），`parseLooseJson` 只容错注释/尾逗号，不支持字符串内裸换行，会导致整个插件被跳过（appList 缺项）；复刻时须把多行字符串合并为单行。
  - admin `plugin/getConfig` 的 `formStyle.tabs` 标签是**对象键**上的 `{{LNG['admin.setting.base']}}`：`resolveLngRaw`（`app/lib/plugins.ts`）必须同时对键名做 parseLangRaw 解析，否则配置弹窗 tab 显示占位符字面量。
  - 插件运行时状态需跨 Worker isolate 持久化：新增 D1 表 `plugin_cache(id,data,expire_at)`（`migrations/0006_plugin_cache.sql` + `initDatabase`），提供读写而非删除语义（与 `task_result` 的读删不同）。
  - yzOffice 复刻要点：`app.php index()` 未完成时渲染进度页（每 600ms 轮询 `yzOffice/task`），完成时 302 跳转 viewUrl；接口为 yozodcs `file/upload`（multipart，返回 `{data:{data:"<hash>/name"}}`）与 `composite/convert`（x-www-form-urlencoded，body `srcRelativePath=<上传返回路径>&convertType=61&isDccAsync=1&isCopy=1&isShowTitle=0&isDelSrc=1`，返回 `{data:{viewUrl,errorcode,...}}`）。原版 task 分 upload/convert 两步且步骤内阻塞；Worker 版在单次 task 请求内顺序跑完两步并落库。
  - officeLive 复刻要点：`index()` 直接 `302 Location: <config.apiServer>+urlencode(filePathLinkOut)`，无本地页面；`apiServer` 默认 `https://view.officeapps.live.com/op/embed.aspx?src=`，src 用 fileView apiKey 签名的匿名 fileOut URL（外部服务无 cookie）。
  - 打开方式菜单不显示新插件的排查点：`static/plugins/officeViewer/static/main.js` 内有「屏蔽已包含的打开方式」逻辑，会在 explorer.kodApp.before 后 100ms 调 `kodApp.remove('officeLive')`/`remove('yzOffice')`/`remove('googleDocs')`，把独立插件从 kodApp 列表中删掉。新增独立预览插件时必须检查该处；已移除对 officeLive/yzOffice 的 remove（保留 googleDocs）。

[Project Knowledge Summary]
- Date: 2026-09-25
- Context: Discovered by Agent while diagnosing why officeLive/yzOffice 在用户端打开方式与后台插件列表同时缺失
- Category: Troubleshooting & Debugging / Build Methods
- Instructions:
  - **Cloudflare Workers 单次调用子请求数有上限（免费版约 50）**。凡在请求内按列表逐项 `ASSETS.fetch` 的代码（如 `renderPluginsJs`、`buildPluginAppList` 每插件取 package.json/main.js/i18n），一旦总次数触顶，**末尾项的 fetch 会静默失败并被 `continue` 跳过**，表现为"列表最后几个插件莫名消失"，且本地 Miniflare 无此限制、无法复现，极难定位。排查手法：加临时公共路由输出 `ALL_PLUGINS` 总数与逐项加载成功标志，对比线上/本地。
  - 修复模式：构建期把每个插件的 package.json/main.js/i18n 合并为 `static/plugins/__assets__.json`（`scripts/gen-plugin-assets.mjs`，随 `npm run build` 生成并部署进 ASSETS），运行时每个 isolate 只 fetch 一次；`loadPluginPackage/Lang/MainJs` 优先读聚合包、缺失回退单独 fetch。今后新增插件只需追加 `ALL_PLUGINS`，位置不再影响加载。
  - 判断插件缺失是否为"末尾截断"：若缺失项恰好是 `ALL_PLUGINS` 末尾连续若干个，优先怀疑子请求超限，而非插件本身数据/状态问题。
  - 所有 JSON API 响应统一加 `Cache-Control: no-store`（`app/routes/api.ts` 全局中间件，仅对未显式设置缓存头的 `application/json` 生效），避免 CDN(EdgeOne)/浏览器缓存旧接口结果造成"代码已修但页面不更新"的假象。

[Project Knowledge Summary]
- Date: 2026-10-04
- Context: Discovered by Agent while performing 对照 001(4e484d3) 逐项调研未复刻接口
- Category: Troubleshooting & Debugging / Workflow & Collaboration
- Instructions:
  - `/workspace/001` 只包含控制器/插件/静态资源源码，**不含核心框架**（`Controller`/`Application`/`Model`/`ModelBase`/`IO`/`KodIO`/`Session`/`Auth` 等类定义均缺失，`app/core` 与 `app/model` 目录不存在）。因此契约细节需结合 `/workspace/app/routes/*.ts` 现有实现与 001 控制器源码交叉推断，不能直接读框架基类。
  - 001 action 命名规则：文件 `app/controller/{mod}/{sub}.class.php` 的类 `{mod}{Sub}`，public 方法即 action；URL 形如 `{mod}/{sub}/{method}`（如 `explorer/listDriver/get`）。父类 `Controller` 的构造会解析 `$this->in`（合并 query+POST）并做权限/登录校验，Worker 端在各自 `*Api.all(...)` 里等价处理。
  - 用户给出的「未复刻清单」是按 001 私有方法名在 Worker 源码里 grep 命中数（多为 0）生成的，**并不代表功能完全缺失**：`listDriver/get`、`listDriver/rootList`、`listRecent/listData`、`listSafe/*`、`listGroup/self`、`listView/dataSave/fileList`、`attachment/upload|commentLink|noticeLink|clearCache`、`plugin` 系列 `client/oauth/msgWarning/fileThumb` 后端、`adminer` 等均已存在。核对缺口时应以 001 public action 列表 vs Worker 路由注册（`app/routes/*.ts` 的 `.all("/mod/sub/act")`）为准，而非按私有 helper 名判断。
  - 001 部分控制器/插件依赖 `filter/*` hook 机制（如 `filter.userGroup`、`filter.attachment`）；Worker 无通用 hook 体系，相关逻辑需在对应 handler 内联实现或显式调用。
  - 复刻后的前端资源仍以 `static/app/dist` 根目录为准，`dist/dev` 反混淆文件仅用于定位参考。


[Project Knowledge Summary]
- Date: 2026-10-04
- Context: Discovered by Agent while implementing explorer/listPassword (加密文件夹密码)
- Category: Build Methods / Testing Methods / Troubleshooting & Debugging
- Instructions:
  - 本仓库未提交 `wrangler.jsonc`（gitignore）。本地启动服务：`cp wrangler.jsonc.example wrangler.jsonc`（示例 database_id 为占位符，local 模式可用），再 `npx wrangler dev --port 8787 --local`；首次请求会跑 `initDatabase()` 并 seed admin（admin/admin123）。D1/R2 状态持久化在 `.wrangler/state`，重启 dev 不丢数据。
  - 验证接口用 URL 形如 `/index.php?{mod}/{sub}/{act}`，admin 登录 `explorer` 需带 cookie（`curl -c jar -b jar`）。测试只读成员权限时注意：`initDatabase()` 的 seed 批量里含 `UPDATE user_groups SET authID = CASE WHEN authID IN (1,2) THEN 1 WHEN authID=3 THEN 3 ELSE 3 END`，**每次 worker 冷启动/重启都会执行**，会把成员 authID=2 强制改成 1（完全控制）→ 只读成员实际拥有 edit 权限。本地测试只读成员需临时 `UPDATE auths SET auth=391 WHERE id=3`（391=show/view/download/comment/event，不含 edit=16）后把成员设为 authID=3。
  - 加密文件夹复刻：`app/lib/folder-password.ts`（`checkAllowPassword`/`folderPasswordNeed`/`folderPasswordChildNeed`/`folderPathChain`/`parentVirtualDir`；sourceID 用与 explorer-api `fileSourceID` 相同的 FNV-1a 路径 hash），会话表 `folder_password(userID,sourceID,password)`（`migrations/0008_folder_password.sql` + `initDatabase`）。挂载点：`/list/path` 的 `appendSafe`（清空列表+`folderTips`/`folderPasswordNeed`）、`fileOutHandler`、`editor/fileGet`、`editor/fileSave`、`zipDownload`。R2 目录占位 key 以 `/` 结尾，扫描子目录密码时判断 `inner.endsWith("/")` 才能保留目录段，否则 `pop()` 会把目录名丢掉。

[User Instruction Summary]
- Date: 2026-10-11
- Context: 用户多次重申复刻总原则（最初因 Agent 发现 `userShareGroup`/`userShareUser`/`linkSafe`/`linkOut` 接口前端未调用而停下询问）
- Instructions:
  - 一切以「按 001 完整复刻」为准：只要 001 中存在该接口/行为，就要在 Worker 中复刻，不管前端当前是否调用、是否是死代码。
  - 复刻必须完全遵循 001 的逻辑与 UI，禁止私自添加任何文字、表情、界面。
  - 禁止再因为「该接口前端没用到/可能是死代码/是否值得做」这类判断停下询问；按既定批次直接做完，全部做完后再停下汇报。
  - 用户不想重复陈述同一个要求，后续自主执行。

[User Instruction Summary]
- Date: 2026-10-04
- Context: 用户明确要求回复语言
- Instructions:
  - 所有回复与思考过程一律使用中文。

[Project Knowledge Summary]
- Date: 2026-11-18
- Context: Batch6 全量接口审计（001 public action 565 vs Worker 路由 378）与补齐
- Category: Implementation Details / Architecture
- Instructions:
  - 审计结论：001 共 565 个 public function；前端 `static/app/dist/dev/api.js` 声明 260 个 endpoint（真正的对外契约）。**前端调用的 001 action 已 100% 实现**，230 个未命中项均为内部 helper（`Action()/ActionCall()` 调用，如 explorer/auth 权限位、explorer/list* 组装、explorer/authUser/canShare、admin/log/loginLog、install/index 内部初始化步骤、filter/* 全为钩子），其行为已由 `app/lib/*` 与中间件等价实现，不需要补路由。
  - 本轮新增：`explorer/userShare/myShare`（share-api.ts `myShareList`，type 空/link/to；条目含 sharePath `{shareItem:id}`、shareInfo、shareTarget 部门在前用户在后；groupShow 按 001 规则 `length>3 && 分组数>1` 才返回）；`user/index/autoLogin`（302：已登录跳 link 可附 kodTokenApi，否则跳 `/#user/login&link=`）；`user/index/accessToken`（纯文本输出会话 id）。
  - myShare 已知差异：无法判定“部门来源”的 `groupParentLevel`，个人来源置 null（对应 selfData 分组）；ioData 依据 `sourceID=="0"` 计数，故通常只剩 selfData → 与 001 一致地不输出 groupShow。
  - `explorer/userShare/shareToMe` 的分组展示已由 `shareToMeDispatch` + userShareGroup/userShareUser 覆盖。
  - 仍未复刻的差异项（属框架/客户端能力，非 UI 接口）：API 签名体系（apiSignMake/apiSignCheck/appKeySecret）、install/index 内部初始化 16 步（Worker 由 install-api 一次性实现）、admin/log 的历史日志动作（loginLog/userLog/userLogLogin，等价行为在 loginSubmit 的 addAuditLog 与 log/get）。
  - 回归脚本要点：`pathRename` 用 `newName`；`userShare/del`、`index/pathDelete` 用 `dataArr` JSON；`mkfile` 需传含文件名的完整 `path`；二进制上传用 `-H Content-Type:application/octet-stream` 且 CSRF_TOKEN 放 query。

[Project Knowledge Summary]
- Date: 2026-11-18
- Context: 补齐“仍存差异”：API 签名体系、admin/log 历史动作、myShare 分组语义
- Category: Implementation Details / Security
- Instructions:
  - `app/lib/api-sign.ts` 已接入请求链：`hashEncode/hashDecode`(base64 → _a/_b/_c，UTF-8 安全)、`appKeySecret`(空 appKey=md5(systemPassword)，否则读 settings.appKeySecret JSON)、`signQuery` 核心、`apiSignMake(c,...)`、`apiSignUrl(db,...)`(无 Context 场景)、`apiSignCheck(c)`、`apiSignParse(db,...)`、`makeAccessToken/checkAccessToken`(001 accessToken)。
  - 中间件顺序（api.ts）：apiSignCheck 必须在 csrfCheck 之前；签名成功时 `c.set("apiSignSigned")` + `c.set("currentUser")` + `Access-Control-Allow-Origin: *`；`authRequired/authOptional` 开头判断 currentUser 已存在则直接 next；`csrfCheck` 对 apiSignSigned 直接放行。
  - 性能要点：apiSignCheck 仅当 query 含 actionToken/actionKey 才解析 body（POST 且 content-length ≤ 200000），否则立即返回，避免上传大文件被 clone().formData() 拖垮。
  - `share/linkSafe` 已改为 apiSignMake 生成签名链接（001 explorer/share::linkSafe 语义），无 Cookie 可直接访问 fileOut；`linkOut` 仍用 accessToken（001 本身也如此）。
  - admin/log 新增 `userLog`（userID + 文件类 action 过滤，返回 list+pageInfo）、`userLogLogin`（type+userID 必填）、`loginLog`（写 user.index.loginSubmit 审计）；`log/get` 抽出 `auditLogQuery(c,q)` 复用。
  - myShare 的 `groupParentLevel`：001 由 Source 模型按“是否部门空间源”填充；Worker 无部门空间存储 → 恒 null（归 selfData），groupData 分组仅在有该字段时出现。
  - 验证方式：`/tmp/sign.mjs` 用 node crypto 按 001 算法生成签名 URL（appSecret=md5(systemPassword)），可验证 GET/POST 免 Cookie、篡改返回 `explorer.systemError.[apiSignCheck]`。

[Project Knowledge Summary]
- Date: 2026-11-18
- Context: Discovered by Agent while performing filter/userGroup 复刻与 admin group/member/role 接入
- Category: Build Methods / Troubleshooting & Debugging
- Instructions:
  - `app/lib/user-group-filter.ts` 为 filter/userGroup 全套实现（groupMerge/parentInGroup/groupShowRoot/userGroupAdmin|At|RootShow/allowViewGroup|User/allowChangeGroupArray/userAuthEditCheck/filterGroupList/filterUserList）；001 核心模型 Group/SystemRole/Auth 缺失，语义按调用契约实现：groupMerge 用 parent_level 剔除已被祖先覆盖的 id；groupShowRoot 在 groupCompany=0 时返回 `["1"]`，开启时返回最上层非根祖先；findAuthMinDefault=auths 中 auth 位最小项（本库为 id2 只读）；findRoleDefault=administrator=0 且 sort 最小的角色（id3）。
  - admin 路由接入方式：每个 handler 开头 `userGroupFilter(c, "admin.xxx.yyy", await allParams(c))`，用返回的 `filtered.params` 替代原 query（filter 会按 001 语义裁剪/改写 roleID、groupInfo）；`filtered.deny` 为 show_json 等价负载（列表类返回空 list+info:"empty"）。action 名与 001 一致用小写，如 `admin.member.addgroup`、`admin.group.switchgroup`。
  - adminGroup::get 的 parentID 解析顺序与 001 一致（requestFromType=admin→userGroupAdmin；否则→userGroupAt；rootOuter→userGroupRootShow；isRoot 强制 ["1"]），rootParam 含 appendShareHistory 时追加 `rootOuter`(对外授权) 与 `-`(最近使用，读 user_option type=shareTarget key=saveData) 节点。
  - 目录 `dist/dev`、`dist/orig` 仍禁改；本仓库 `git config` 由 CNB 令牌自动生成（user.name=cnb.xxx），提交必须用该身份否则 cnb-gpgsign 报 403 invalid signature author；origin 为 cnb.cool，github remote 需单独凭据（.git/.git-credentials 仅有 cnb.cool）。

[Project Knowledge Summary]
- Date: 2026-11-18
- Context: Discovered by Agent while performing 插件市场物料获取（列表筛选 + 单插件下载）
- Category: Operations & Deployment
- Instructions:
  - 官方 API 基址 `https://api.kodcloud.com/?`（001/config/setting.php:56 注释：QQ微信登录/邮件发送/插件-列表等）；响应统一信封 `{code,timeUse,timeNow,data}`。
  - 插件列表接口路径未确证：`?pluginV5/list` 的 GET/POST 实测均返回 404。此前遗留的 pluginlist.json 即该 API 家族响应，共 111 条，字段为 id/name/title/version/category/description/keywords/auther/source/hidden/menu/server{version,versionTime,price,network,downloadCount,commentCount,userScore,sort,size}。
  - 列表筛选口径：`server.price===0` 为免费；`hidden===1` 为内部不展示；`category` 含 buy 为收费、含 oem 为定制。
  - 单插件下载信息：`POST ?pluginV5/install`，参数 app/version/versionHash/code/deviceUUID/systemOS/phpVersion/channel/lang（001/app/controller/admin/plugin.class.php:164-183），返回 data 为 JSON 字符串，内含下载地址，交给 Downloader::start 使用。
  - 实测结果：缺参返回 `data:"param error!"`；versionHash/code 为假值返回 `data:"该插件与您的版本不兼容,\n请先将kodbox升级到最新版再试!"`，说明服务端强校验授权，无合法授权拿不到下载地址。
  - 官方安装流程：check→download→fileSize→unzip→remove；zip 落 `<pluginDir>/<app>.zip`，解压到 `<pluginDir>/<app>/`。主程序升级另走固定地址 `http://static.kodcloud.com/update/update/<文件名>`。
  - 无授权时的复刻落地：资源放 `static/plugins/<id>/`（至少 package.json + static/main.js），注册进 `app/lib/plugins.ts` 的 ALL_PLUGINS（未配置过的插件 getPluginMeta 默认 status=1，即默认启用），语言包放 `static/plugins/i18n/<id>.<lang>.json`；main.js 在 `explorer.kodApp.before` 中 push {name,title,ext,sort,icon,callback}，callback 内用 `requireAsync(pluginHost+'page.js?v=版本')` 载入预览页。
  - `static/plugins/__assets__.json` 被 .gitignore 忽略、由 `npm run build` 生成；CI 必须跑 build，否则运行时退化为逐插件 fetch，接近 Workers 子请求上限。
  - `/tmp` 会被环境清理（本轮 pluginlist.json 与解压包均丢失），抓到列表或插件包后需立即转存到仓库或工作目录。

[Project Knowledge Summary]
- Date: 2026-11-18
- Context: 修复桌面右下角“风车”点击后一直旋转、壁纸不变
- Category: Troubleshooting & Debugging
- Instructions:
  - 元素定位：`.random-wallpaper`（CSS `bottom:30px;right:25px`）内的 `<img class="flower animated-1000" src=".../images/common/desktop/fengche.png">`；点击处理器在 `static/app/dist/main.js` 桌面模块 `bindEvent`（`this.$(".random-wallpaper .flower")`）。
  - “一直转”的机制：点击时加 `moveCircle`（`animation: moveCircleLoop 1.4s infinite linear`），仅在该请求的 success 回调里 removeClass；回调不执行就永久旋转。
  - 根因：pathModel 的 `randomImage` 把 URL 拼成 `"&lang=" + G.lang + "&callback=?"`，漏掉 `G.system.settings.kodApiServer + "wallpage/index"`，`$.getJSON` 变成对当前页的相对 JSONP → parsererror，success 回调永不触发。
  - 正确地址：`(G.system.settings.kodApiServer || "") + "wallpage/index&lang=" + G.lang + "&callback=?"`；实测 `curl "https://api.kodcloud.com/?wallpage/index&lang=zh-CN&callback=cb"` 返回 `cb("https://wallpaper.../1513.jpg")`，回调参数直接是壁纸 URL 字符串，交给 `changeBackground(url)`。
  - 修复要点：`randomImage` 返回 jqXHR；点击处理器加 moveCircle 重入保护、回调内先解除动画再 changeBackground（仅当值是字符串）、`.fail` 用 `Tips.tips(LNG["user.wall.random"]+" "+LNG["common.fail"],"warning")` 提示、10s 兜底定时器强制解除动画。
  - 改动范围：仅 `static/app/dist/main.js`；`dist/dev`、`dist/orig` 保持只读对照（dev 内同样留有错误 URL，仅作反混淆参考）。

[Project Knowledge Summary]
- Date: 2026-11-18
- Context: 定位“改了代码但线上无变化”的真因：只推了 cnb，没推部署源仓库
- Category: Operations & Deployment
- Instructions:
  - 两个 remote：`origin` = cnb.cool/Zephriel/MinelibsBox（代码托管）；`github` = github.com/zorynith/MinelibsBox（**实际部署源**）。仓库内无 `.cnb.yml`，CI 仅有 `.github/workflows/deploy.yml`（Cloudflare Workers）与 `deploy-pages.yml`（把 `./static` 发布到 GitHub Pages，供 `STATIC_HOST` 使用），触发条件均为 **GitHub 端 main 的 push**。
  - 因此 `git push origin main` 线上不会有任何变化；必须 `git push github main`（建议两处都推）才会触发构建部署。
  - 更正旧结论：`.git/.git-credentials` 现已包含 github.com 凭据，`git push github main` 可直接成功，无需额外配置。
  - 部署链路：wrangler.jsonc 的 `assets.directory=./static`，CI 中 `npm run build`（vite，publicDir=static）后 deploy；`dist/` 不入库，改 `static/**` 后 push 即由 CI 打包。
  - 校验方式：提交后 `git ls-remote github refs/heads/main` 确认远端 commit 已更新；若 GitHub Actions 未跑或失败，线上仍旧版。

[Project Knowledge Summary]
- Date: 2026-11-18
- Context: 全量复核 001 与 Worker 的剩余差异（脚本化 action 对账 + 子代理逐条归类）
- Category: Architecture / Implementation Details
- Instructions:
  - 对账方法：`/tmp/audit2.js` 解析 `app/routes/*.ts` 的 `.all/get/post("/path")` 并按 `X.route(prefix,Y)` 递归还原挂载前缀（注意 `userApi.route("/", accountApi)` 这类嵌套挂载），得 Worker 370 条路由；001 侧按 `001/app/controller/{mod}/{st}.class.php` 的 `public function` 生成 567 个 action。
  - 关键结论：567 − 370 的 225 条“缺失 action”全部未被前端按路径引用（对 dev/main.js+api.js 做 `"path"` 精确匹配命中 0），均为内部 helper / filter 钩子 / 死代码；分模块：explorer 112、filter 43、admin 24、user 29、install 16、comment 1。前端 apiConfig 声明的 264 个端点里，唯一真实错配是 `user/license/index`（Worker 只有 `/user/license`），其余 27 条（admin/setting/*、storage/*、tools/*、member/*、setting/*）是客户端页面路由而非 API。
  - 真实功能缺口（按影响排序）：① 文档密级 SourceSecret —— 前端有完整 UI（sourceSecret/sourceSecretList/sourceSecretSetUser 等），Worker 仅在 user-api 默认 options 里 seed 值，`explorer-api.ts:2443` 直接 `delete meta["user_sourceSecret"]`，无 SourceSecret 模型与校验；② `001/plugins/client`(v1.47 客户端下载) 未随包分发，且不在 ALL_PLUGINS；③ 修复工具 9 个动作是空实现（resetSourceFile/resetFileHash/resetFileLink/updateSourceLevel/resetSourceLevel/resetSourceEmpty/clearSameFile/errData2Recycle，另 clearSource/resetSizeById 降级），admin UI 只调 `admin/repair/autoReset` 故无可见影响；④ 平台限制：FTP/SFTP 驱动、SMTP 自定义发信、redis/memcached 缓存、主程序在线升级、插件商店在线安装/更新、服务器 CPU/内存/磁盘监控(占位)、D1 切换、分享服务端打包(仅 zipClient=1 客户端打包)。
  - 字段级小缺口（子代理核实，无 404）：列表项分享角标 `userShare::shareAppendItem`、列表项历史版本数 `list::fileInfoAddHistory`、外链存储路径信息补全 `listDriver::parsePathIO/parsePathChildren`。
  - 属“等价实现而非缺失”的命名差异：`explorer/historyLocal/*` → Worker 统一在 `/explorer/history/*`；`explorer/seo/*` → `/seo/*`；`explorer/shareOut/*` → `/shareOut/*`；`explorer/index/fileThumb` → `/plugin/fileThumb/cover`。

[Project Knowledge Summary]
- Date: 2026-11-18
- Context: 按“client 插件不要，其余都补齐”完成 001 差异补齐（密级/授权入口/列表附加字段/repair）
- Category: Architecture / Implementation Details
- Instructions:
  - 文档密级：新表 source_secret(sourceID,typeID,createUser,createTime,modifyTime,UNIQUE sourceID；migrations/0012) + app/lib/source-secret.ts。写入口在 `explorer/index/setMeta`→applySourceSecret：先从 meta 摘除 user_sourceSecret，再判断 source.type==='group' && settings.sourceSecret==='1' && (管理员||sourceSecretSetUser 白名单) 才落库（对齐 001 index::sourceSecretApply）。读侧在 list/path(folderList+fileList) 与 pathInfo 批量注入 metaInfo.user_sourceSecret；pathInfo 项补 targetType/targetID（前端 sourceSecretAllow 依赖 pathInfo.targetType=='group'）。
  - 关键坑：`G.system.options` 与 `admin/setting/get` 会对 settings 值做 JSON.parse，会把 sourceSecretList 变成数组、sourceSecretSetUser "3" 变成数字 3，前端 jsonDecode/.split 直接崩。已在 db.ts 增加 RAW_STRING_SETTING_KEYS(["sourceSecretList","sourceSecretSetUser"]) + parseSettingValue/normalizeSettingValue，并在 setting/set 跳过前端 table 组件提交的字符串 "null"。
  - 列表附加字段：新 app/lib/list-extra.ts。applyShareInfoBatch 复刻 userShare::shareAppendItem（注入 sourceInfo.shareInfo，剔除 password；注意个人空间 share.sourcePath 不带 {source:home} 前缀，需按相对路径二次匹配）；applyHistoryCountBatch 复刻 list::addHistoryCount（source_history 按 path 计数，文件项显式 historyCount，无历史为 0）。
  - 外链存储：itemPathDisplay 支持剥除 {io:N} 前缀；list/path 在 source.type==='io' 时补 ioDriver/ioType(LNG admin.storage.<driver>)/ioIsSystem/ioDomain/ioBucket/ioBasePath；listDriverRoot 的 driverDefault 改读 io_source.is_default（原先误读 s.default 恒为 0）；blockDriver 的 ioType 由 storage id 改为驱动文案并补 driverType/ioIsSystem/icon。
  - 授权：新增 userApi GET/POST `/license/index`（前端 licenseRegister 调它），返回 code:true + common.version.authorizeSuccess 文案（新 i18n key，中英各一条）。
  - repair：storageBases 补部门空间 __group__/<gid>/ 与保险箱 __safe__/<uid>/ 及其 vpath；新增 findPathsBySourceIDs 做 sourceID→vpath 反查（全量枚举，200k 上限，含祖先目录推导）；clearSource 改为真删（deleteVPath + source_meta/source_secret/folder_password/recent/share 清理）；resetSizeById 改真失效缓存（explorer-api 导出 invalidateSpaceUsageByBase/invalidateAllSpaceUsage）。其余 9 条按“worker 无 io_file/io_source 文档表”的事实输出准确说明，不再假装成功。
  - 本地验证（省时要点）：`cp wrangler.jsonc.example wrangler.jsonc` → 删 `.wrangler/deploy`（否则 wrangler 重定向到 dist/wrangler.json，无 D1/R2 绑定）→ `npx wrangler dev --port 8789 --local`；POST 需带 cookie 里的 CSRF_TOKEN。已实测通过：密级仅 group 生效/home 被忽略、list 与 pathInfo 均返回 metaInfo.user_sourceSecret、shareInfo/historyCount/targetType、license/index、resetSizeById 反查路径、clearSource（含分享记录清理）。
  - 仍保留的差异：client 插件（用户明确不要）；myShare 的 groupParentLevel（worker 无部门空间 io_source 模型，恒 null）。

[Project Knowledge Summary]
- Date: 2026-11-18
- Context: 第二轮深度差异审计（行为/参数/权限/插件资产），接口 action 层已无缺口
- Category: Troubleshooting & Debugging
- Instructions:
  - 已证伪的误报：`explorer/index/fileDownloadRemove` 并不缺 —— 前端 apiConfig 实际映射 `explorer/share/fileDownloadRemove`，对应 share-api.ts:1474，打包下载链路正常。以后审计“路由缺失”必须先核对前端常量值，不能只看 action 名。
  - P0：`user/view/sendCode` 把验证码放进响应 `data.code`（user-account-api.ts:130 `ok({send:true, code})`），配合两步 findpwd 可接管任意账号。
  - P1：① 登录验证码假开关（needCheckCode 仅存在于 user-api.ts:626 默认值，loginSubmit 不校验 checkCode，前端 main.js:79146/90204 会渲染并传值）；② 禁用用户仍可登录/继续操作（user-api.ts loginSubmit 与 lib/auth.ts:52-81 均不看 status）；③ 改密后旧会话不失效（无 001 userHash 机制）且前端传 `rememberPassword` 而 Worker 读 `remember`（user-api.ts:70）；④ 权限四缺：角色级 canCheckRole 未接（lib/auth-role-config.ts 仅后台展示）、sourceAuth 无父级继承（explorer-api.ts:598 精确 sourceID）、io 挂载对任意登录用户全放行（:586）、AUTH_SHARE 位未用于 userShare/add；且 mkdir/mkfile 用 AUTH_EDIT、粘贴用 AUTH_UPLOAD，与 001 相反；⑤ pathRename 无重名/非法字符/长度校验→静默覆盖（:2660+，/share/pathRename:1135 同病）；⑥ 分享三降级：shareLinkAllowEdit 未在 edit 动作校验、分享者权限被收回后旧外链仍可用、numDownload 把 HEAD/Range 也计数。
  - P2：上传无秒传/断点续传（explorer-api.ts:4578-4591 恒空）、modifyTime 忽略、settings.upload 一组 DB 值未回填（恒用 user-api.ts:558 硬编码）；下载无 Range（视频不能拖动）、无 type=image 缩略、fileOutBy 忽略 add、zipClient/downloadZipLimit 未实现；pathHidden 未过滤、newUserFolder/newUserApp 硬编码（lib/user-init.ts:45-97）、fileHistoryMax 不裁剪、groupSpaceLimit 系列未消费；粘贴后不清剪贴板、同目录复制不克隆、fileRepeat 被忽略。
  - 插件资产：pdfjs 缺 Djvu/ofd 且 fileExt 裁成 pdf,ai；officeViewer 缺 jsoffice/libreoffice（只剩 webOffice 只读）；storeImport/start、oauth/bind、msgWarning/table|action、fileThumb/check 在 plugin-api.ts 无分支（前端点击即“未知插件”）。
  - 已核实一致、无需重复审计：密码锁定/强度/CSRF/并发登录/踢设备/登录日志、找回密码两步、图形验证码生成与校验机制本身、分享密码/期限/权限位字段、回收站与恢复自动重命名、zip/unzip、8 个权限位常量与主要调用点。

[User Instruction Summary]
- Date: 2026-12-06
- Context: 用户确认 github 远端已恢复可用，并约定环境重置后的处理流程
- Instructions:
  - 若环境重置导致 `github` remote 再次丢失，Agent 必须先执行 `git remote add github https://github.com/zorynith/MinelibsBox.git`（仅添加远端配置）。
  - 首次 `git push github main` 必须由用户本人执行：只有用户执行才会弹出授权窗口并完成凭据授权。
  - 授权窗口完成后，后续推送由 Agent 自己执行，且必须双端推送：`git push origin main` + `git push github main`，不要只推一端。
  - 提交前确认本地与远端状态；当前验证结果：`github` fetch 可达，远端 main = 9c6f7e1（与本地一致）。
  - 事实更正：`origin` 实际为 https://cnb.cool/minelibs/MinelibsBox.git（非 Zephriel/MinelibsBox）。

[Project Knowledge Summary]
- Date: 2026-12-06
- Context: 修复 epubReader 窗口异常（翻页错位/长目录撑破窗口/按钮被横条挡住），并按用户要求对齐官方插件的 fileExt 与 openWith
- Category: Troubleshooting & Debugging / Implementation Details
- Instructions:
  - artDialog 传 `simple:true` 会给 wrap 加 `dialog-simple`，其 `.aui-title-bar` 绝对定位浮在内容之上（实测占顶部约 31px），会挡住内容区按钮；要普通窗口（同文件管理/使用帮助/drawio）时不要传 simple。
  - 普通弹窗的 `.aui-main`（td）只有行内 height，`.aui-content` 高度是 auto，子元素 `height:100%` 解析不到定高 → 长列表会把内容撑破窗口（底部边框消失）。需用 `.aui-main` 的 inline height 同步 `.aui-content` 高度。
  - epub.js 分页依赖容器实际像素尺寸，且**只在 window resize 时自动重排**：目录面板展开/收起只改变阅读容器宽度、不触发 window resize，若只听 window 事件，iframe 内栏宽保持旧值（实测 view 1043 而 iframe 仍 2560），翻页步长按旧宽度走 → 偏移 237px(目录宽) 表现为内容错位；关闭目录后同样错位。必须用 `ResizeObserver` 监听阅读容器并调 `rendition.resize(w,h)`（内部 clear+updateLayout+按当前 cfi 重新 display，位置可保留），且按尺寸去重防抖。
  - epubReader 已改为官方插件结构：package.json 增加 `openWith`（dialog/window）与 `fileExt`（epub,mobi,azw,azw3,cbz,fb2,fbz,kf8），main.js 用 `core.openFile('{{pluginApi}}','{{config.openWith}}',_.toArray(arguments))`；页面由 plugin-api 的 `renderEpubReader` 渲染 `static/plugins/epubReader/static/template.html`（与 drawio 同模式），原纯前端 `static/page.js` 已删除。
  - 模板内脚本路径必须是 `{{pluginHost}}static/lib/...`（pluginHost 已包含 `plugins/{name}/`，漏掉 `static/` 会 404）。
  - 旧实例 DB 里已存的 `fileExt='epub'` 会覆盖 package.json 新默认值，`migrations/0017_epubreader_config.sql` 用 `json_set` 仅在值仍为旧默认时更新，不覆盖用户自定义。
[Project Knowledge Summary]
- Date: 2026-12-07
- Context: Discovered by Agent while performing 补齐 001 pdfjs 插件 djvu/ofd 预览分支
- Category: Implementation Details / Troubleshooting & Debugging
- Instructions:
  - 001 `pdfjsPlugin::index()` 按 ext 分发 `php/{pdf|djvu|ofd}.php`（`ai` 归 pdf，其它类型不输出任何内容＝空白页）；worker 原先只渲染 pdf.js 的 `viewer.tpl.html`，并把 package.json 的 `fileExt` 裁成 `pdf,ai`（裁掉的正是 djvu/ofd 分支）。
  - 复刻落点：新增 `static/plugins/pdfjs/static/pdfjs/djvu.tpl.html`、`ofd.tpl.html`（逐行对齐 001 php 模板，`link()` 按扩展名展开为 `<script>`/`<link>`；占位符 `@@fileName@@`/`@@pluginHost@@`/`@@canDownload@@`/`@@fileUrl@@`），`app/routes/plugin-api.ts` 的 `renderPdfjs` 按 ext 分发，`pluginHandler` 需把 `ext` 传进去（前端 `core.openFile` 必带 `&ext=`）。
  - ofd 模板必须保持 001 顺序：`<div id="root">` + inline `ofdReaderParams` → load.js → vendor.js → main.js → add.js（main.js 在 componentDidMount 读 `window.ofdReaderParams`）；djvu 的 `DJVU_CONTEXT` 定义在 body 内、由 ready 后读取。ofd 的 `<!DOCTYPE>`（无 html）与 djvu 的 doctype 均按 001 原样保留，避免 quirks 模式差异。
  - `fileExt` 改回 `pdf,djvu,ofd,ai` 后必须配 `migrations/0018_pdfjs_config.sql`（仅当已存插件配置仍为 `pdf,ai` 时 `json_set` 更新），否则后台曾保存过的 config 会覆盖 package.json 默认值导致扩展名不生效。
  - 环境重置后 `node_modules` 缺失需先 `npm ci`（否则 `npm run typecheck` 报 `wrangler: 未找到命令`）；本地验证流程仍为 `cp wrangler.jsonc.example wrangler.jsonc` + `npm run build` + `npx wrangler dev --port 8789 --local`，登录后按 ext 请求 `/index.php?plugin/pdfjs&path=..&name=..&ext=ofd` 可核对模板分支。
  - 2026-12-07：用户主动清空过 GitHub 端历史，`github/main` 变成孤立单提交 `78bbe74 "Update"`（tree 与本地 `af86a8c` 完全一致、无共同祖先）；用户明确「以本仓库为主」，用 `git push --force-with-lease=main:78bbe74... github main` 覆盖成功，两个 workflow（Deploy to Cloudflare Workers / Deploy Static to GitHub Pages）均 success。
  - 工作目录 `/workspace` 不在 `/workspace/001` 内；`MEMORY.md` 实际路径为 `/workspace/.monkeycode/MEMORY.md`（根目录下没有该文件）。
[Project Knowledge Summary]
- Date: 2026-12-07
- Context: Discovered by Agent while performing 全量差异审计(以 pdfjs djvu/ofd 为线索)与批量补齐
- Category: Implementation Details / Troubleshooting & Debugging
- Instructions:
  - 审计结论(接口层已无缺口)：001 共 592 个 public action，worker 406 条路由；未命中的 224 个全是内部 helper(`__construct`/`autoCheck`/`canXxx`/`filter/*`/install 内部步骤)，前端 main.js+api.js 精确字符串命中 0 条；`explorer/shareOut/*` 3 个只是挂到 `/shareOut/*` 前缀。脚本思路：解析 `app/routes/*.ts` 的 `.all/get/post("/x")`，配合 import 别名把 `X.route("/p", Y)` 递归展开成完整路径(注意多个子 app 挂同一前缀、`userApi.route("/", accountApi)` 嵌套挂载、prefix+"/" 会产生 `//` 需折叠)。
  - 001 每个插件都带 13 种语言 `plugins/<p>/i18n/<lang>.php`，worker 原先只有 zh-CN/en；已按 php 批量转出 `static/plugins/i18n/{p}.{lang}.json` 88 个文件。**001 的 php 里键与值的引号可混用**(如 `'officeViewer.libreOffice.check' => "服务器检测"`)，解析必须覆盖单/双引号四种组合，否则会静默漏键(officeViewer 就漏了 22 个)。
  - 全局语言包 `static/config/i18n/<lang>/index.json` 与 001 差 59 个 key；**补 key 时不要整体 `JSON.stringify` 重排**(会改缩进产生 6 万行 diff)，应在最后一个 `}` 前按原 2 空格缩进追加。
  - 插件 package.json **不要擅自裁剪 001 的字段**：`admin/plugin/getConfig` 有 `commonConfigDefault` 兜底 pluginAuth/openWith/fileExt/fileSort 的 display/desc/info，所以缺 display 不致命；但 **pluginAuth 整项缺失会导致后台没有"使用权限"配置**(pdfjs/officeViewer 曾如此)。worker 端不要把 001 没有的配置项(如 pdfjs 的 openWith、fileThumb 的 imgnryConc)加回去，会多出后台字段。
  - officeViewer 复刻：001 `index()` 用 `openType`(wb/lb/ol/yz，旧值 js→wb)选择，wb 时按 wb→lb→ol→yz 顺序回退，按 `{type}Open != 0` 与 `{type}FileExt` 含 ext 过滤；lb 需服务器 soffice(Worker 无解，直接跳过)，ol 复用 officeLive(302 到 apiServer，需主机是域名而非 localhost/IP)，yz 复用 yzOffice 上传转换；package.json 已恢复 001 原文件(19 个配置项)。`skip=wb` 应按 001 语义继续尝试后续方式。
  - htmlEditor 的跨域代理页**不要**指 `static.kodcloud.com`(kod 停服即失效)：改为 `(G.kod.staticPath || G.kod.APP_HOST+'static/') + 'plugins/htmlEditor/static/'`，静态域与应用域不同源，同样满足 `allow-same-origin` 的资源缓存需求；`iframe-proxy.html` 自包含、已随仓库分发。另注：`window.kodHasNetWork` 在 worker 端从不置真，该 CDN 分支实际不会执行。
  - 001 插件静态文件历史上有若干 worker 端私改，已回退：DPlayer/jPlayer `page.js` 的 `kodApp.videoLoadReady` postMessage(003 前端无监听，属死代码)、photoSwipe 动效时长与几何计算、storeImport 的 taskId 分隔符与进度文案、webdav `main.js` 追加的客户端"本地打开"代码块(依赖未复刻的 client 插件)。

[User Instruction Summary]
- Date: 2026-12-07
- Context: 用户明确提交信息规范
- Instructions:
  - 之后所有 git commit 的提交信息一律只用 `Update`，不再写 feat/fix/docs 等前缀或描述正文。
  - 该规则覆盖此前所有提交信息写法约定。

[Project Knowledge Summary]
- Date: 2026-12-07
- Context: Discovered by Agent while performing 全站 kod- → mb- 前缀重命名(静态资源)
- Category: Implementation Details / Troubleshooting & Debugging
- Instructions:
  - 已完成 28 个静态文件 + `app/routes/plugin-api.ts` 共 1331 处替换(脚本按 `grep -rIl "kod-" static` 取文件再整体替换)。`001/` 目录不动。
  - 字体族 `kod-svg-font`→`mb-svg-font` **必须原子改完**：`style/lib/alifont/iconfont.css`(@font-face + `.kod-svg-font` 类 + 240 个 `.kod-<icon>` 类)、`style/dist/main.css`(14 处 font-family)、`style/dist/sdk.css`(4 处，含 base64 内联 @font-face)、`iconfont.json`/`iconfont.svg`(各 2 处元数据)；漏一处会导致全站图标全部失效(class 对不上家族名)。
  - 改名顺带修复的历史 bug：前端 JS 早已输出 `<i class="font-icon kod-svg-font mb-cloud-sync-blue">`(图标名已 mb-)，但 CSS 只有 `.kod-cloud-sync-blue`，该图标一直是空白；`.kod-*` → `.mb-*` 后自动接上。核对方式：从 dist 提取 `font-icon ... mb-<name>` 与 iconfont.css 的类名集合比对。
  - `kod-lang` 是 body 上的**属性名**，三处必须同改：`static/404.html` 的 `kod-lang="zh-CN"`、dist JS 里 `$("body").attr("kod-lang", G.lang)`、`style/dist/main.css` 的 14 条 `[kod-lang="xx"]` 属性选择器(现均为 `mb-lang`)。
  - 刻意保留未改：localStorage 键 `kod-search-history`(改了会清空用户搜索历史；dist 里 `this.storeKey`/`var t` 两处)、`app/lib/kod-diff.ts` 文件名(模块名不是前缀)。
  - 三份 dist(root / dev / orig)**内容本就不同**(dev 未压缩、orig 为 001 原版)，重命名必须三份分别执行，不能只改 root；`static/plugins/__assets__.json` 是构建产物(不入库)，改完 `npm run build` 会自动重建。
  - 冲突已核验：240 个图标名与现有 `.mb-5`~`.mb-50` 边距工具类无交集，图标名里没有纯数字，不会互相覆盖；`text/mb-copy`、`text/mb-list`、`text/mb-win-name` 等剪贴板/拖拽 MIME 只在本应用内部收发，一起改即闭环(上线瞬间旧标签页间拖拽需刷新)。
  - 本地验证技巧：把 `wrangler.jsonc` 的 `STATIC_HOST` 临时改为 `/`，dev 就会用 ASSETS 里的本地静态资源(不再拉线上 Pages)，可验证 CSS/JS 改动；验证完记得改回 `https://static.minelibs.eu.org/`。

[Project Knowledge Summary]
- Date: 2026-12-07
- Context: Discovered by Agent while performing 全站 kod-→mb- 改动后的全量回归验证(Playwright 真机页面)
- Category: Troubleshooting & Debugging / Implementation Details
- Instructions:
  - 验证用浏览器：环境无 chromium，可 `apt-get install -y libglib2.0-0 libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libpango-1.0-0 libcairo2 libasound2` 后 `npx playwright@1.49.1 install chromium` 即可跑(装在 /tmp 下避免污染 package.json)。
  - 回归发现并修复的历史缺陷(与本次改名前无关)：所有插件预览页(pdfjs/officeViewer/minder/excalidraw/tuiImage/svgEditor)都会 404 `appHost + "static/style/dist/sdk.css"` 和 `static/images/common/loading-pin3.gif`。根因是模板里 `kodSdkConfig = {api:'@@appHost@@'}` 缺少 `cdn`，sdk.js 由此推导 `STATIC_PATH = kodSdkConfig.cdn || api + "static/"`(001 的静态目录恰在应用根下故可用)；本部署静态在独立域/根，需补 `cdn:'@@staticPath@@'`。已在这 6 个模板补上，实测 4xx 归零。
  - 主页控制台仍有一条 404：`/app/dist/?v=<HHMMSS>.js`，来源是 003 前端的 seajs 网络探测(`requireAsync("?v="+_ktime)`)，404 属预期探测行为，与 kod-/mb- 无关。
  - `static/404.html` 引用 `/plugins/client/static/style.css` 会 404，因为 `client` 插件按用户要求未复刻，属已知引用残留。
  - 改名正确性证据(可复用)：`.mb-svg-font` 的 computed font-family 为 `mb-svg-font`，`mb-cloud-sync-blue` 的 `::before content` 已非 none(修复了此前图标名 mb- 而 CSS 仍是 kod- 的空白图标)；body 的 `mb-lang` 属性随语言切换(ja 时标题为日文)，CSS 中 `[mb-lang]` 规则 4 条、`[kod-lang]` 0 条；`use[href^="#mb-"]` 16 处且无 `#kod-`。
  - 替换纯净性校验方法：对每个改动文件执行 `git show HEAD~1:file | sed 's/kod-/mb-/g; s/mb-search-history/kod-search-history/g'` 与现文件 diff，应完全一致(可证明只有前缀替换、无夹带改动)。

[Project Knowledge Summary]
- Date: 2026-12-07
- Context: Discovered by Agent while performing 第二批 kod 前缀清理(极易项)
- Category: Implementation Details
- Instructions:
  - 已完成：`app/lib/kod-diff.ts`→`mb-diff.ts`(同步 `app/routes/taggroup-api.ts` 的 import)；`plugins/jPlayer/static/jPlayer/kod.flat/`→`mb.flat/`(仅 `jPlayer/static/page.js` 6 处引用, 目录内无自引用)；officeViewer 的 `mammoth.browser.kod.1.4.20.min.js`/`pptxjs.kod.1.21.1.min.js` 全部改名 `*.mb.*`(weboffice 各 1, jsoffice 各 3 个变体)，引用点只有 `plugin-api.ts` 的 `OFFICE_APP_ASSETS` 2 处 + `jsoffice/template.html` 4 处 + 两个 index.js 的构建注释；localStorage 键 `kod-search-history`→`mb-search-history`(6 份 dist 各 2 处)。
  - 删除三处无引用文件：`static/images/common/logo-kod-blue.png`、`static/images/icon/kod.ico`、`static/app/vender/ace/kod_change.md`(grep 确认 0 引用)。
  - 已完成(2026-12-07)：`vender/tinymce/kod/`→`mb/`(`git mv` 保留历史；6 份 dist(main/api/dev×2/orig×2) 各 4 处路径全改 `tinymce/mb/`：style.css、media.js、content.css×2；目录内 4 处 `kod` 是 `kodApi` 全局变量非路径，保留——`window.kodApi` 仍在 dist/api.js 定义，media.js 依赖成立)
  - 刻意未动(待定)：`images/common/logo-kod.png`(6 份 dist 共 10 处, 且图片内容仍是 kod 水印)、`iconfont.eot/.ttf` 内部字体家族名(浏览器按 CSS 家族名匹配, 改无收益)。
  - 回归验证手法：jPlayer 不打开页面也能测——在页面上下文 `window.requireAsync('/plugins/jPlayer/static/page.js', cb)` 后 `app.init(appStatic, appStaticDefault)` + `app.play([{url:core.path2url(path,true),path,ext:'mp3',name}])`，即可观察 `mb.flat/{template.js,control.js,style.css,images/sound-playing.gif}` 全部 200；office 预览看 `mammoth.browser.mb.*`/`pptxjs.mb.*` 是否 200；搜索历史键实测写入 `minelibs-<hash>-mb-search-history`。
[Project Knowledge Summary]
- Date: 2026-12-07
- Context: Discovered by Agent while fixing missing file covers (heic)
- Category: Implementation Details
- Instructions:
  - 根因：`plugins/fileThumb` 的扩展名清单（psd/ai/tif/raw/dcm/heic…）只声明「哪些格式需要封面」，真正转码在服务端 ImageMagick/Imaginary(libvips)/ffmpeg；Worker 无这些二进制，`plugin-api.ts::fileThumbCoverHandler` 对非 web 原生格式一律返回 `convert error!`，且 001 的 `explorer.list.itemParse`（往列表项注入 fileThumb）未复刻 → 列表只能走 `core.pathImage()` 的 `/index/fileOut?type=image&width=250`（服务端忽略 width 直接回原图），浏览器解不了就没有封面。
  - 前端还有一层门槛：`vendor.js` 的 `imageExt` 只有 png,jpg,jpeg,gif,ico,webp,cur,svg,bmp,apng,avif，heic/tif/tiff 仅 `$.browserIS.ios` 时追加 → 非 iOS 连 `<img>` 都不会创建。
  - 已做(仅 HEIC 封面)：`static/app/vender/heic/{heic2any.min.js(1.35MB, MIT, 内置 libheif),heicCover.js}`；`pages.ts` 在 `app/dist/main.js` 之前引入 heicCover.js；三份 vendor(`vendor.js`/`orig/`/`dev/`) 的 `imageExt` 追加 `,heic,heif` 并把 iOS 分支的 heic 去掉；`r2.ts` 补 avif/heic/heif/tif mime。
  - heicCover.js 机制：document 捕获阶段监听 `<img>` error → 判断 URL(解码后) 以 .heic/.heif 结尾 → fetch 原图 → heic2any 转 JPEG → blob URL 回填；失败/超 80MB 则隐藏 img 退回文件类型图标；并发 2，URL→blobURL 会话内缓存；同时导出 `window.heicCoverUrl`。
  - 未做(用户选择暂缓)：psd/psb/ai/tif/raw/cr2/nef/dcm/eps/pdf/视频 等封面需要 Imaginary/libvips 服务（或 Cloudflare Images 绑定，仅 jpg/png/gif/webp/svg/avif/heic），届时需实现「列表注入 fileThumb + cover 转码 + R2 缓存」。
[Project Knowledge Summary]
- Date: 2026-12-07
- Context: Discovered by Agent — 推送远程与凭据约定
- Category: Workflow
- Instructions:
  - git 远程与推送指令：
    - `origin`  = `https://cnb.cool/minelibs/MinelibsBox.git`（凭据已存在 `/workspace/.git/.git-credentials`，可直接推）
    - `github` = `https://github.com/zorynith/MinelibsBox.git`（本地 .git 被环境清理后需重新添加：`git remote add github https://github.com/zorynith/MinelibsBox.git`；推送需要 PAT/SSH 凭据，凭据文件里只有 cnb.cool 时 `git push github` 会报 `could not read Username`）
    - 标准推送流程：`git add -A && git commit -m "<title>" && git push origin HEAD && git push github HEAD:main`
  - 环境坑：本工作区会周期性清理 gitignore 的产物(`node_modules`、`dist`、`wrangler.jsonc`、`.wrangler`)与部分 git 配置(如 github 远程)，遇到 `vite: 未找到命令` 先 `npm install`，遇到远程缺失先 `git remote add` 再推。
[Project Knowledge Summary]
- Date: 2026-12-07
- Context: Discovered by Agent while 补齐第二批封面格式
- Category: Implementation Details
- Instructions:
  - 服务端 `app/lib/file-thumb.ts::applyClientThumbCovers(db, items, appHost)`：按插件配置 `fileThumb` 与 `CLIENT_THUMB_EXTS` 的交集，给列表项注入 `item.fileThumb = ${appHost}index.php?explorer/index/fileOut&path=<enc>&etag=<modifyTime>`；插件 status!=1 时不注入；已有 fileThumb(用户自定义封面) 不覆盖；size<=100 跳过。调用点：`explorer-api.ts` 列表（applyPathInfoCoverBatch 之后）与 pathInfo 详情。
  - 前端 `static/app/vender/thumb/coverConvert.js`（原 `vender/heic/heicCover.js` 已并入，pages.ts 引用已改）：统一转换层，`DECODERS` 注册 heic/heif(heic2any)、tif/tiff(UTIF.js)、tga(手写 2/10/3/11)、ppm/pgm/pbm/pnm(手写 P2/P3/P5/P6)、psd/psb(ag-psd bundle)、pdf(pdfjs，复用 `plugins/pdfjs/static/pdfjs/build/{pdf.js,pdf.worker.js}`)、ttf/otf/woff/woff2(FontFace+canvas 样张)。失败统一隐藏 img 退回类型图标；并发 2，按 url 缓存 blob URL，>80MB 跳过。
  - 依赖体积：`vender/thumb/lib/` 共 2.4MB（heic2any 1.35MB + ag-psd.bundle 1MB + UTIF 58KB），均按需懒加载，许可证在同目录 LICENSE-*。
  - 仍未覆盖：eps/ps/ps2/ps3、ai(仅 PDF 兼容型可用 pdfjs 试)、cdr、plt/tst、xps、RAW 全系(cr2/nef/arw/dng…需 libraw ~1.5MB)、dcm、视频(mp4/webm 可用 <video> 截帧)。
[Project Knowledge Summary]
- Date: 2026-12-07
- Context: Discovered by Agent — pdf/psd/tif 封面不生效的根因
- Category: Implementation Details
- Instructions:
  - 根因：`coverConvert.js` 的 `extOf()` 用 `/\.([a-z0-9]{2,5})(?=$|[?#&])/` 直接匹配整个 URL，而封面 URL 是 `index.php?explorer/index/fileOut&path=%2Fa.pdf&etag=..`，先命中 `index.php` 得到 `php` → 无解码器 → 直接放弃（heic 走 `core.pathImage` 的 `?explorer/...` 形式没有 `index.php`，所以只有 heic 生效）。修复：先取 `[?&]path=([^&#]*)` 再解析扩展名，无 path 参数时回退到去掉 query 的 URL。
  - 本地复现环境的搭法(可复用)：`wrangler.jsonc` 用 example 内容(本地 D1/R2)；因 `0004_size_max_gb_units.sql` 在有 `io_source` 之前 UPDATE 会中断 `d1 migrations apply`，改为逐个 `wrangler d1 execute --local --file=migrations/*.sql` 忽略报错；`seed.sql` 建 admin/admin123；`wrangler r2 object put minelibsbox-files/admin/test.pdf --file=x.pdf --local` 直接放文件(个人空间 key = `{username}/{相对路径}`)；`wrangler dev --port 8787` 后 `POST index.php?user/index/loginSubmit` (name/password) 拿 cookie，列表接口需带 `CSRF_TOKEN` 参数。
  - 前端自检手法：页面上下文 `window.coverConvertUrl(url)` 返回原 url 说明没匹配到解码器，返回 `blob:` 说明成功；也可造一个 `<img src=fileOutUrl>` 观察 src 是否变 blob。
  - 注意：模板里脚本 URL 是 `?v=<version>`（当前恒为 `mb`），静态站有缓存，发版后需强刷或等缓存过期才生效。

[Project Knowledge Summary]
- Date: 2026-12-07
- Context: Discovered by Agent while 排查「pdf 等格式在部分目录看不到封面」
- Category: Implementation Details / Troubleshooting & Debugging
- Instructions:
  - 结论：`fileThumb` 注入只在 `/list/path` 主分支等 3 处调用，**分类目录(`{userFileType:doc|image|music|movie|zip|others|photo}`，`listFilesByType`)、最近文档(`listRecentData`)、个人标签(`listTagSourcesData`)、收藏夹(`listFav`) 四类列表完全没有注入**；实测线上 `{userFileType:doc}` 返回的 9 个 pdf 与 `{userFileType:image}` 的 4 个 heic 全部 `fileThumb` 缺失（普通目录同名文件却有），表现为"这些位置看不到封面"。已在这四处补 `applyPathInfoCoverBatch` + `applyClientThumbCovers`（`listFav` 顺带补 `ext` 字段，否则注入判定取不到扩展名）。
  - 排查手法（无需本地起服务）：用 curl 登录线上拿 cookie（`kod_session`/`CSRF_TOKEN` 都在 `-c` 的 jar 里，注意 `#HttpOnly_` 前缀行要手工剥掉才能拼 Cookie 头），分别调 `explorer/list/path` 比对 `fileThumb` 有无；再用 headless chrome + CDP（`--remote-debugging-port`，Node 22+ 自带 WebSocket 即可写最小客户端）在页面上下文执行 `window.coverConvertUrl(fileThumbUrl)` 看是否返回 `blob:`，把 blob 画进 canvas 数非白像素即可判断缩略图是否空白。
  - pdf.js 的 `cMapUrl`/`standardFontDataUrl` **在本部署下不是必需**：`build/` 与 `web/` 同级，pdf.js 默认相对路径 `../web/cmaps/`、`../web/standard_fonts/` 能正确解析（实测加与不加，标准字体 PDF 与非嵌入 CJK 字体 PDF 的渲染像素完全一致）；但静态站在独立域、跨域时 pdf.js 会退化成 blob worker，显式绝对路径可消除对目录布局的隐式依赖（与 `viewer.tpl.html` 的做法保持一致），另补 `wasmUrl`（ICC）与 `isEvalSupported:false`。
  - 用 python `http.server` 搭静态域会缺失 CORS 头，pdf.js 跨域 fallback 的 `import(pdf.worker.js)` 会报 `Failed to fetch dynamically imported module` 而失败——这是测试环境假象；GitHub Pages 自带 `access-control-allow-origin: *`，实测线上转换成功。
  - **关键**：`coverConvert.js` 靠 document 冒泡的 img `error` 兜底对**文件列表完全无效**。`dist/main.js` 的 `loadImage`（监听 `list.childChange`，debounce 50ms）用 `$("<img/>").attr("src", data-original)` 生成**游离**探路元素预加载原文件，error 回调 `a()` 会执行 `e.parent().parent().find(".x-item-icon").removeClass("hidden")` + `e.parent().remove()`（删掉 `.picture` 容器），随后 `trigger("fileList.image.load")`；游离元素不参与文档事件流，coverConvert 收不到，真正的列表 `<img>` 从未被赋 src → 现象是「先出现一块空白，再变成文件类型图标」。
  - 修复：coverConvert 增加 `MutationObserver`（childList+subtree）在 DOM 插入的**微任务**阶段抢先摘掉 `img.lazyload-ready`（列表预加载是 50ms 宏任务，必晚于微任务），改为自己转码后回填 `src` + `finish()` 去掉 `loading` + 给 `.path-ico` 加 `path-ico-image`；解码失败时按列表同样方式露出 `.x-item-icon` 并删除 `.picture` 容器，避免残留空白。只接管 `DECODERS` 里有的扩展名，jpg/png 等原生图片不受影响。
  - 验证手法（可复用，无需进 SPA）：在真实域名页面上下文手动构造列表项 HTML（`div.path-ico > i.x-item-icon.hidden + div.picture.ico.loading > img.lazyload-ready[data-original]`）+ 复刻 50ms 探路逻辑，再读 `.picture` 是否存在、`img.src` 是否 blob、`naturalWidth`、`.x-item-icon` 是否仍 hidden。正常应为容器保留、src=blob、图标仍隐藏；损坏文件应为容器消失、图标显示。
  - 封面成本控制（2026-12-07 追加）：① 服务端 `MAX_CLIENT_THUMB_BYTES = 10MB`，超出的文件不注入 `fileThumb`（为一个 250px 缩略图拉几十 MB 不划算）；② `decodePdf` 改用 `getDocument({url, rangeChunkSize:262144, disableAutoFetch:true, disableStream:true})`，**`disableStream` 必须为 true**——只设 `disableAutoFetch` 时 pdf.js 仍会先发一个不带 Range 的整包 GET 并把它当 full stream，8.45MB 测试文件照样全下（实测 8.78MB）；加上 `disableStream` 后同一文件只传 3.14MB（含一个被 ABORT 的探测 GET，约 2.8MB）且正常渲染。`fileOut` 已支持 Range/206/Accept-Ranges 与 `Content-Length`，是这套方案的前提。
  - 量测方法：自建 node 静态服务支持 Range 并按路径累加实际发送字节（`createReadStream`+`res.write` 返压，`res.on("close")` 时用 `res.writableFinished` 判断 finished/ABORTED），页面里调 `pdfjsLib.getDocument` 后读服务端 `/__stats`，即可对比不同 options 的真实传输量。
  - 封面是否能显示取决于**两层白名单的交集**：`app/lib/file-thumb.ts::CLIENT_THUMB_EXTS`（解码器支持的 16 个）∩ 插件 `fileThumb` 配置（`static/plugins/fileThumb/package.json` 与 DB 里已保存的 config）。2026-12-07 实测发现 `otf,woff,woff2,pgm,pbm,pnm,heif` 解码器支持但配置未列出，列表因此不注入 fileThumb（字体文件没有封面）；已补 package.json 默认值并新增 `migrations/0019_filethumb_font_exts.sql`（`json_type(...)='text'` + `instr(...)='woff2'` 不存在时才追加，幂等）。
  - 全格式封面实测结果（本地探针逐个 `window.coverConvertUrl()` + canvas 数非白像素）：tif/tiff/tga/ppm/pgm/pbm/pnm/psd/psb/pdf/ttf/otf/woff/woff2 全部出图。样本来源：psd 用 `static/plugins/Photopea/static/photopea/images/demo.psd`（真实 346KB PSD），woff/woff2 用 `001/plugins/officeViewer/.../fontawesome-webfont.*`，heic 从线上 `我的图片` 下载真实文件；pgm/pbm/pnm/tga/tif 为手写极小样本；psb/otf 是 psd/ttf 改名（环境无真样本），只能验证扩展名路由 + 解码路径。
  - 校验迁移脚本可用 Node 内置 `node:sqlite`（`DatabaseSync` 内存库）跑一遍，检查追加结果、其它键保留、幂等、无匹配行不报错，比起 wrangler 快得多。

[Project Knowledge Summary]
- Date: 2026-12-07
- Context: Discovered by Agent while 排查「HEIC 文件 1-2MB 也不生成封面」
- Category: Troubleshooting & Debugging / Implementation Details
- Instructions:
  - 先分层定位再改代码: 用登录 cookie 直接 `curl 'https://cloud.minelibs.eu.org/index.php?explorer/list/path&path={source:home}/我的图片/'` 看 `fileList[].fileThumb`。存在 → 服务端注入没问题(10MB 上限/扩展名白名单均命中), 问题在前端解码。
  - 根因: iPhone 新照片 HEIC 的 ftyp 兼容列表含 `tmap`(Apple HDR 增益图/tone-mapped 派生图), `heic2any@0.0.4` 内置的老版 libheif 直接报 `ERR_LIBHEIF format not supported`; 非 HDR 的老 HEIC 正常, 因此表现为「之前能用突然不行」(换机型/开 HDR 后才出现)。判据: `xxd -l 32 x.heic` 能看到 `...mif1tmap`。
  - 修复: 引入 `static/app/vender/thumb/lib/heic-to.js`(heic-to 1.6.7 IIFE 构建, 3.2MB 内联 wasm, LGPL-3.0), `decodeHeic` 优先 heic-to、失败再回退 heic2any(体积小, 仅兜底); 同时 `loadScript` 失败时 `delete loading[url]`、`convert` 失败时清 `inflight[url]`, 避免一次抖动让本页永久失败。
  - 静态站(EdgeOne)对同一 URL 的 600s 缓存是**边缘节点各自计算**: 改完脚本后 `curl '...coverConvert.js?v=mb'` 可能已是新版, 但浏览器命中的节点仍旧, 页面照旧执行旧逻辑(典型表现: 修好的代码线上「没生效」)。解法是改 URL: `pages.ts` 里给 coverConvert.js 单独用 `?v=${version}2`, 不要再共用 `?v=mb`。
  - 验证链路(可复用): Playwright chromium 在 `/root/.cache/ms-playwright/chromium-1148/chrome-linux/chrome`, `--headless=new --remote-debugging-port=<p> --user-data-dir=<tmp>`; 配 `/tmp/tt/cdp2.mjs`(设 cookie→navigate→Runtime.evaluate, awaitPromise) 直接在线上页面调 `window.coverConvertUrl(url)` 比对; 本地复现用 `python3 -m http.server` + `page/photo.heic`(1.35MB HDR 样本) + 手动构造 `.path-ico/.picture/img.lazyload-ready` 验证 DOM 接管。
  - 体积取舍: heic-to 3.2MB > heic2any 1.35MB, 只在首次遇到 HEIC 时懒加载一次; 若以后要省流量, 可考虑外置 wasm 的 libheif 构建而非内联。

[Project Knowledge Summary]
- Date: 2026-12-12
- Context: Discovered by Agent while 按官方 1.46 补齐 epubReader（图标/名称/阅读器 UI/封面）
- Category: Implementation Details / Troubleshooting & Debugging
- Instructions:
  - 官方 demo 的插件目录列表 403，但**已知文件名可直接 GET**；`php/template.html`、`static/app/{style.css,page.js,index.js}`、`static/images/{icon.svg,screenshot1.png,screenshot2.png}` 均可从 `http://demo.kodcloud.com/plugins/epubReader/...` 下载；`i18n/*.php` 会被执行返回空，需用镜像或运行时语言包取值。
  - 1.46 与旧镜像 (v1.36) 是两套实现：1.36 用 static/epub + static/app/page.js（epub.js reader.min.js），1.46 改为 **static/app/{index.js(328KB, 内置 Foliate),page.js,style.css} + php/template.html**；当前 worker 原先是自写的精简 epub.js 模板，已整体替换为 1.46 结构。
  - 1.46 模板占位符：fileName/APP_HOST/pluginHost/pluginApi/fileUrl/STATIC_PATH/I18n::getType()/userOption theme；worker 侧用 `@@...@@` 替换。`kodSdkConfig` 必须补 `cdn:'@@staticPath@@'`，否则 sdk.css 404（与其它插件页同一坑）。
  - `filePath` 必须传**绝对 URL** (`fileOutUrl(appHost,rawPath)`)，Foliate 内部 `new URL()` 不接受根相对路径；传 `fileOutRel` 会报 Invalid URL 且 loading 不消失。
  - 官方 app.php 的 `explorer.list.itemParse` 仍存在：列表 epub 项会带 `fileThumb=...?plugin/epubReader/cover&path=..&size=800&etag=<size>_<modifyTime>&actionToken=...`。demo 实测（demo/demo 登录，个人空间路径是 `{source:26}/`）上传 epub 后列表立即出现该字段。
  - worker 已补 `epubReaderCoverHandler`（JSZip 解析 container.xml→opf→cover-image/id=cover/meta cover/cover.jpg 兜底）与 `applyEpubReaderCovers`（在 `applyClientThumbCovers` 开头调用，独立于 fileThumb 开关；share-api 的 pathList 也单独调用）。外链分享路径 `{shareItemLink:hash}/...` 由 `readShareFileBytesForCover` 用 `resolveShareStorage` 解析分享者真实存储后提取封面（支持个人/部门/io/发布目录），中间件已放行 shareItemLink 路径，故 001 语义下外链分享也应显示封面。封面无 ImageMagick 缩放，直接回原图（等价 001 无缩略图组件时的回退）。
  - 图标改为 `static/images/icon.png`（用户提供，160px 红底开卷），package.json `source.icon` 与 main.js 的 `x-epub/x-mobi/...` 文件图标都指它；旧 icon.svg 及自写的 epub.min.js/jszip.min.js 已删除。
  - 插件名走官方结构 `name:{{LNG['epubReader.meta.title']}}`；已按 21 个受支持语种各建 `static/plugins/i18n/epubReader.<lang>.json`，名称分别为 zh-CN 阅读 / zh-TW 閱讀 / en Read / ja 読む / ko 읽기 / de Lesen / fr Lire / es Leer / it Leggi / pt Ler / ru Читать / pl Czytaj / uk Читати / tr Oku / ar قراءة / hi पढ़ें / bn পড়ুন / ta படிக்க / th อ่าน / vi Đọc / id Baca（描述字段仍沿用官方英文，仅名称本地化）。
  - 验证：本地 `npm run build` + `wrangler dev --var STATIC_HOST:/`，Playwright 登录后打开 `index.php?plugin/epubReader&path={source:home}/testcover.epub&name=...&ext=epub`，应显示 Foliate 侧栏/封面/目录、`loading` 隐藏；列表 testcover.epub 的 fileThumb 返回 image/png 9855B。移动端 390px 无横向溢出。
  - 封面响应使用 `Cache-Control: private, max-age=86400`，避免公共边缘缓存把私有文件封面缓存给未登录用户；OPF/container 解析同时兼容 `opf:` 命名空间前缀。
  - 移动端进度条与桌面不一致的根因: `style.css` 的 `@media (max-width:768px)` 把 `#progress-slider`/track/thumb 的 appearance 重置为 auto(原生控件)；删除该媒体查询后移动端复用同一套自定义细轨+蓝色圆点样式。
  - Foliate 水平翻页缓动: 只给 `<foliate-view>` 加 `animated` 不够，paginator 的 `hasAttribute("animated")` 读的是 renderer 自身；必须在创建 `foliate-paginator` 后同时 `renderer.setAttribute("animated","")`。动画条件必须限定为 `("page"===n||r)`：按钮/键盘 320ms cubic-out；拖拽的 `snap` 不能二次动画，否则会和 jQuery 松手动画抢 scrollLeft，导致闪回/抖动/快速连续滑动失效。拖拽松手为 jQuery animate 220ms(swing)，并在 touchstart 用 `stop(true,true)` 结束上一段动画、先提交上一页，保证连续滑动每次都生效。
  - 开启 `animated` 后拖拽松手会闪回旧页: 官方 touchend 逻辑先 jQuery 动画到目标页, 回调里 `scrollLeft=a` 重置回起点再 `snap`, 而 animated 让 snap 从起点重新跑一段动画 → 视觉上闪回。修复: 回调不再重置 scrollLeft, 改为 `snap(0,0)` 按已到达的目标位置吸附(避免速度重复计算导致多翻一页)。
  - 该修复上线后用户仍看到闪回: 静态站对同 URL 的 600s 边缘缓存导致浏览器继续执行旧 index.js；已在 template 给 style.css/page.js/index.js 加 `?v=1.46.5` 强制换 URL。以后改这三个文件必须同步升该版本号。
  - EPUB 文件类型图标改为 `static/images/file_icon/icon_file/epub.svg`（用户提供），旧 `epub.png` 已删除；`static/style/dist/main.css` 的 `.x-item-icon.x-epub` 指向新 SVG，epubReader `main.js` 不再覆盖 `.x-epub`（仅 mobi/azw/azw3/cbz/fb2/fbz/kf8 继续用插件 icon.png）。pages.ts 全局静态版本 `mb→mb2`，避免旧 main.css 缓存继续请求已删除的 epub.png。
  - 分享封面另一个坑: `resolveShareStorage` 对个人空间分享返回 source=null 且 relPath 是 `/`/`/file.epub`（不含用户名），不能把拼接后的 full 直接当 R2 key；个人空间需 `getUserFileKey(owner.username, full)`，只有发布目录 (`__publish__/`) 才是完整 key。否则 cover 返回 Invalid file path，前端先闪一下图片再回退默认图标。
  - 首/末页滑动会翻到空白页再闪回: paginator 的 `atStart/atEnd` 为 true 时，touchend 仍按 pageWidth 计算 target（0 或 max，是封面/尾页后的空列）；已在 ze 中拦截该情况，不滚 scrollLeft，改为给容器加 `translateX(±50%页宽)` 160ms 出、240ms cubic 回弹，视觉最多半页且平滑划回。
