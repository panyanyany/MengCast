# 运行与维护

本轮完整后端新增D1 0035—0037、PG 0017—0019迁移。启用VPS成片抽帧前安装ffmpeg；Workers只在启用frames时配置MEDIA_TRANSFORM。部署前置及失败边界见 [扩展功能](upstream-features.md)。

按任务进入：[启动本地服务](#本地启动)、[构建与重启](#构建与重启)、[部署](#cloudflare-部署)、[创建资源](#创建-cloudflare-资源)、[安全与保留期](#合规与内容安全)、[邮件](#交易邮件)、[告警](#监控告警)。

## 生产 VPS 环境检查

原生完整应用在部署前运行环境检查，默认只读且不联网。静态站不需要此命令，Workers 继续使用 `pnpm run doctor`。

```bash
pnpm doctor:server
pnpm doctor:server --env-file <env-file> --api-host <api-host.json> --task-host <task-host.json>
# API 启动后，显式验证其 PostgreSQL 和 Redis 健康状态。
pnpm doctor:server --online
# 显式写入唯一临时对象，读回核对并删除；可与 --online 合用。
pnpm doctor:server --r2-write-test
```

默认输入为项目根目录 `.env`、`.local/runtime/api.json` 和 `.local/runtime/task.json`，相对路径以当前工作目录为准。进程环境变量优先于文件，与原生启动入口一致。命令面向生产，要求 `APP_ENV=production`；配置缺失或校验失败时退出码为 `1`。

检查复用后台配置规则和真实宿主解析器，覆盖数据库与 Redis 配置、服务商声明、宿主及备份配置文件可读性、API/任务队列命名空间一致性、Node/pnpm、必要依赖、实际备份使用的 `/usr/lib/postgresql/16/bin/pg_dump`（检查可执行性与版本 16）及 VPS 构建产物。先按下文设置公开地址与目标，再执行 `pnpm build:full`。API 的 `dynamicDirectory` 必须包含动态分享服务产物。

`--online` 请求配置中 HTTPS API 的 `/api/health`，要求数据库和 Redis 都为 ready；不跟随重定向。同时使用当前环境的 R2 凭据列举 `doctor-check/` 前缀，最多取一个对象，不输出已有对象名。列举通过只证明连接与列举权限，不证明对象读写权限。失败时区分地址错误、请求失败或超时、HTTP 状态、响应格式及未就绪依赖；请求未到达服务端时先检查网络和代理。命令不回显远端错误正文、连接 URL 或密钥。

`--r2-write-test` 不要求 API 已启动，仅对 `doctor-check/<随机UUID>.txt` 执行写入、读回内容核对和删除，不操作已有对象。写入失败或超时也尝试删除，清理使用独立超时；删除失败返回错误并提示待清理对象路径。每次请求限时 8 秒，不重试。预期的 SDK、网络和超时错误按阶段报告；检查器的非预期异常在清理后输出安全调用位置，清理失败提示保留，异常正文不输出。错误示范：不能把列举成功当作上传、读取和删除权限都已通过。

检查不会启动服务或消费者，不写配置、不迁移、不部署；仅显式读写参数允许写入临时对象。离线通过不表示依赖已连通；联网通过也不证明迁移完成、未执行的 R2 权限操作、备份可恢复、任务进程存活、第三方配额或回调可用。检查文件存在也不证明产物已按最新配置构建。

## 独立Node API

使用Node 24和仓库指定的pnpm。先按[环境文档](env.md)配置普通变量与密钥，再准备仅部署者可读的宿主JSON。构建和启动：

```bash
pnpm build:api
pnpm start:api /absolute/private/host.json
```

宿主文件必须显式给出以下字段：

- `runtime.project`：本项目命名空间。API和任务进程应使用相同值。
- `runtime.listen.host`和`port`：只允许`127.0.0.1`或`::1`与有效端口。
- `runtime.limits`：分别提供`auth`、`upload`、`generation`、`diagnostics`的`count`和`seconds`；不存在隐式默认限额。
- `dump.service`、`dump.serviceFile`、`dump.schema`：libpq服务名、私有service文件绝对路径、备份schema。
- `dynamicDirectory`：可选的动态分享编译目录绝对路径，例如 `/srv/site/dist/dynamic-share`。完整网站后端需要它；只运行 API 的测试可省略。先以相同公开地址运行 `DEPLOY_TARGET=vps pnpm exec vite build --config vite.share.config.ts`。宿主在监听前校验真实产物，提供 `/v/:id`、语言分享路径和 `/backend-assets/*`。其它页面由静态前端提供。
- `trustedProxyAddresses`：可选，逐个列出可信代理IP；省略时不信任转发IP头。

service文件使用PostgreSQL原生`[服务名]`节与连接参数，权限设为600，保存于仓库外。由libpq解释TLS、证书、`options`等参数；不要把完整连接URI放入`PGDATABASE`，也不要把密码放进启动参数。API的`DATABASE_URL`与备份service是两份明确配置，不能假定Node驱动和libpq参数等价。

API只启动HTTP与队列生产者。`SIGTERM`和`SIGINT`先停止新连接，等待在途响应后释放资源；重复信号共用关闭过程。数据库idle连接致命错误会关闭服务并以状态1退出。前后端部署接线仍在实施，进度见[路线图](../ROADMAP.md)。

## 独立 Node 任务进程

先构建任务产物，再使用独立进程启动。普通环境配置、`runtime.project`、数据库、Redis 和对象存储须与 API 一致。

```bash
pnpm build:task
pnpm start:task /absolute/private/task-host.json
```

任务 JSON 使用上面的宿主字段，另加 `task`：

```json
{
  "task": {
    "maintenanceIntervalMs": 300000,
    "failureScanIntervalMs": 10000
  }
}
```

以上仅展示新增字段，不能替代完整宿主文件。两个周期均为毫秒，必须显式填写，范围为 1 至 86400000 的整数。任务进程复用 API 的配置校验，但不使用 `runtime.listen` 开启 HTTP。

任务进程拥有独立 Redis 消费连接、普通任务消费者、死信消费者和失败扫描器。API 的有界等待连接仍用于生产消息。业务分派依据数据库中的服务商和提交阶段；当前站点开关不改变历史任务。付费 submit 死信先恢复持久责任，未知结果不重新付费。没有持久计划的旧任务保留诊断，并按原创建时间执行 45 分钟终局。

连接和消费者就绪后立即启动一轮维护。维护保持单飞，完成后再等待配置间隔。维护失败保留原错误并记录，后续周期继续运行；就绪日志不代表每项业务维护都成功。`SIGTERM`、`SIGINT`先停止取新任务，再等待在途处理和维护完成，最后释放资源。数据库 idle 致命错误沿相同关闭链以状态 1 退出。

### 原生依赖故障日志

PostgreSQL 取连接失败记录连接池总数、空闲数、排队数和连接期限。查询失败记录调用耗时和可用的 SQLSTATE。池查询的调用耗时包含取连接等待。日志记录已知网络错误码和固定超时原因。普通查询和备份快照查询复用同一诊断。连接池空闲连接错误由原生宿主的退出路径处理。队列失败记录、备份告警和 Redis 中的失败摘要使用安全诊断。业务判断继续使用原始异常。

对象流由 S3 SDK 按 5 MiB 分段，上传期限覆盖读取和发送。超时取消仍在进行的上传请求。已取得上传 ID 时，上传、校验或合并失败都会尝试独立、有期限的分段取消，主错误原样传回。合并回包丢失时，对象可能已写入，分段取消无法确认最终对象状态。未取得上传 ID 的残留分段由存储桶生命周期清理。

## 本地启动

默认纯静态站无需环境文件、数据库或密钥：

```bash
pnpm install --frozen-lockfile
pnpm dev --host 127.0.0.1 --port 3000
```

需要登录、支付和生成时，准备 `.env` 及后端资源后运行 `pnpm dev:full`。完整模式默认网站端口 3000、API 端口 8788；Ctrl+C 停止整组服务。端口冲突先核对归属，不终止其它项目。

```bash
test -e .env || cp .env.example .env
# 编辑完整应用配置和 SESSION_SECRET；已有文件只补缺失字段。
pnpm dev:full
```

VPS 公网使用构建产物，不暴露开发服务器，见 [VPS 公网预览](vps-preview.md)。

## 构建与重启

```bash
pnpm build
pnpm preview --ip 127.0.0.1 --port 8787
```

默认产物在 `dist/site/client`。`preview` 使用根 `wrangler.jsonc` 的 Workers Assets 路由；该配置的 `build.command` 会先构建。健康文件是 `/health.json`；未知及后端路径返回真实 404，不回退首页。编译地址来自进程 `SITE_URL` 或 `site.domain`，运行时改地址不会改写已有产物。

旧同源完整应用保留 `pnpm preview:legacy`，它构建后通过 `scripts/worker-dev.ts` 启动 Wrangler。独立运行可传 `--config`、`--port`、`--persist-to`、`--inspector-port` 和 `--origin`；凭据由 `.env` 在内存中传入，不写进命令行。完整双环境构建见[一次生成完整部署产物](#一次生成完整部署产物)。

重启前核对本项目的进程、端口和启动方式。前台服务停止后重新启动；PM2/systemd 使用已确认的本项目名称。没有现存服务时启动本项目实例并说明情况。代码需求完成后执行检查、构建和重启，再检查健康与受影响页面。纯文档修改无需重启。

## Cloudflare 部署

默认部署纯静态站：

```bash
pnpm run deploy
# Cloudflare 平台的直接入口同样自动构建：
npx wrangler deploy
```

`pnpm deploy` 是 pnpm 自带的工作区命令；运行本项目发布脚本必须写 `pnpm run deploy`。

根 `wrangler.jsonc` 仅部署 Assets，`build.command` 为 `pnpm build`。不需要 doctor、迁移或后端密钥；失败立即退出。默认静态 Worker 名称为 `<name>-site`，后端保留 `<name>`，避免相互覆盖。Node 版本见 `.node-version`，依赖仍使用指定 pnpm。

需要验证而不发布时使用 `pnpm exec wrangler deploy --dry-run --config wrangler.jsonc`。只要求本地开发不代表授权发布。

完整 Workers 后端使用 `wrangler.backend.jsonc`，先配置资源和密钥，再部署：

```bash
pnpm run doctor --offline
pnpm db:migrate:remote
pnpm deploy:backend
```

`deploy:backend` 运行后端 doctor、legacy 构建并显式部署 `dist/server/wrangler.json`。这保留旧同源发布能力；独立双来源部署按下文分别处理前端和后端。后台功能与完整资源要求见[资源配置步骤](#创建-cloudflare-资源)。

预发后端显式选择构建产物，不能依赖插件的自动部署重定向：

```bash
pnpm run doctor -c wrangler.staging.jsonc
pnpm exec vite build --mode staging
pnpm exec wrangler deploy --config dist/server/wrangler.json
```

其它预发命令使用 `-c wrangler.staging.jsonc`。后端构建会清除 `.wrangler/deploy/config.json`，因此裸 Wrangler 发布仍选择默认静态站。从旧模板升级、且已有旧重定向文件时，先运行一次 `pnpm build` 清理，或显式使用 `--config wrangler.jsonc`。部署示例见 `.github/workflows/deploy.yml.example`。

## 合规与内容安全

### AI 标识

生成器和个人中心的播放器左上角有 “AI-generated” 角标，下方提示分享时保留标识。下载文件名为 `<brand>-ai-video-<视频 ID>.mp4`，举报人凭文件名即可定位。

- 成片里没有烧录水印，也没有写入 C2PA（需要 Containers，见 [FEATURES P0-1](SAAS_VIDEO_FEATURES.md)）。分享页同样显示角标和 AI 生成声明，链接预览图左上角也带 AI 标识。

### 数据保留

由 `site.retention` 控制，默认原图 7 天、成片 30 天，隐私政策文案自动读取这两个天数。

- 每 5 分钟的 Cron 删除到期的 R2 对象，并在 D1 记 `expired_at`，每类每次最多处理 90 条。进行中任务用到的原图不删。
- 过期后个人中心显示“已过期”，视频接口返回 410 `media_expired`。订单和积分流水不受影响。
- 另配 R2 生命周期规则兜底，天数比代码多 1 天，避免抢在 D1 标记之前删除。不要给 `templates/` 配规则。
  ```bash
  pnpm exec wrangler r2 bucket lifecycle add <name>-media expire-uploads uploads/ --expire-days 8
  pnpm exec wrangler r2 bucket lifecycle add <name>-media expire-outputs outputs/ --expire-days 31
  ```

### 举报下架

页脚 “Report content” 进入 `/report`，无需登录。

- 表单字段：签名、邮箱、内容定位、原因、未同意声明。提交后写入 `takedown_requests`，截止时间为 48 小时后（`site.takedownSlaHours`）。内容定位里能识别出 `gen_` 视频 ID 或分享链接（`/v/<id>`，可带语言前缀）时自动关联；分享页的举报入口会把分享地址预填进表单。
- 管理员在 `/admin/takedowns` 处理，概览页显示待处理数和超时数。
- 下架：按原图 SHA-256 找出同一张照片的全部上传和成片，然后：
  - 进行中的任务判失败并退积分；
  - 删除 R2 对象（含分享封面）并标记 `removed_at`，分享链接返回 410；
  - 哈希写入 `blocked_media`，此后再上传同一张图返回 422 `content_rejected`。

- 驳回：必须填写原因。
- 两种处理都写入 `admin_audit`。新举报、截止前 12 小时和超时时会给 `ADMIN_EMAILS` 发邮件（见“交易邮件”），但仍需要有人每天看队列。

### 上传审核

用 `MODERATION_PROVIDER` 选择。审核在写 R2 之前完成，不通过的图片不落盘，也不扣积分。

- `openai`：调用 OpenAI `omni-moderation-latest`（免费），需要 `OPENAI_API_KEY`。拦截 sexual、violence/graphic、self-harm 类别。接口失败时拒绝上传，返回 503。
- `none`：不审核。
- `mock`：仅限非 production。
- 未成年人和名人识别不在 OpenAI 的图片类别里，这两类仍依赖同意声明和举报下架。

### Turnstile

在 Cloudflare 控制台创建 widget，站点密钥写进 `vars.TURNSTILE_SITE_KEY`，再执行 `pnpm exec wrangler secret put TURNSTILE_SECRET_KEY -c wrangler.backend.jsonc`。

- 目前只保护联系和举报两个匿名表单。登录和生成依靠 Google 登录加限流；开放免费试用时再接入。
- 配了站点密钥但没配 secret 时，两个表单返回 503，不会静默放行。

### 统计与 Cookie

在 `site.analytics` 配置，隐私政策的“Cookie 与统计”一节会按配置自动调整。

- 推荐只填 `cfBeaconToken`（Cloudflare Web Analytics）：不写 Cookie，不需要同意横幅。
- Umami 公开脚本：静态模式同时填写 `analytics.umamiWebsiteId` 和 `analytics.umamiScriptUrl`；后者是公开 HTTPS 脚本地址，源码可见。只填 ID 时明确报错，不会退回不存在的后端代理。模板默认留空。
- Umami 后端代理（完整模式，未设置公开脚本时）：填 `analytics.umamiWebsiteId` 和 `vars.UMAMI_ORIGIN`（实例地址，如 `https://umami.example.com`）。页面加载本站的 `/s/script.js`，上报到本站的 `/s/api/send`，由 Worker（`src/server/umami.ts`）代理，网页源码和 JS 里看不到实例域名。不写 Cookie，不受同意横幅控制；代理不转发 Cookie，访客 IP（`CF-Connecting-IP`）只用于判断国家和统计独立访客。只有 `APP_ENV=production` 才上报（本地 dev、e2e、staging 不报）。
- Umami 统计覆盖公开和私有页面。请使用支持 `data-before-send` 的跟踪脚本（Umami v2.18.0 或以上）。发送钩子从页面地址和来源地址移除 URL 片段，覆盖 v2.19.0 首次加载时仍使用原始地址的行为。手机传图页面的事件照常上报。
- 新版官方 Google tag：填写 `site.analytics.googleTagId`（例如 `GTM-XXXXXXXX`），与旧 `ga4Id` 二选一。留空不启用；非法 ID 或双填会导致构建失败。静态与完整应用共用此入口。非 `/admin` 及其子路径的初始 HTML 直接输出 `<script async src="https://www.googletagmanager.com/gtm.js?id=…">`，不动态创建脚本，也不限制域名；localhost 和预览流量同样可能进入统计。先初始化同意状态，再执行外部标签。沿用地区默认值和已保存选择，广告项始终 denied。
- Google tag 加载后，撤回会更新同意并删除 GA Cookie，但不会卸载脚本，也不保证停止无 Cookie 请求。SPA 自动页面浏览、后台导航后的事件、URL 脱敏和重复事件由远端容器配置控制；初始 `page_location` 去掉 `email` 参数不代表所有自动事件都已脱敏。启用前在账号中核对触发规则并用 Tag Assistant / GA4 DebugView 验收。模板不填写真实 ID。
- 配置 `googleTagId`、旧 `ga4Id` 或 `clarityId` 任一项时，启用地区同意和页脚 “Cookie settings”。已保存选择优先；EEA、英国、瑞士及未知地区默认 denied，其他地区默认 granted。新版 Google tag 不等待同意才加载；统计同意为 denied 时仍可能发送无 Cookie 的信号。接受或撤回只更新同意，不重复插入新标签。广告类同意项始终 denied；旧 `ga4Id` 使用 gtag.js，仍在统计同意为 granted 时加载。拒绝或撤回时删除 `_ga`、`_ga_*`、`_gid`（当前主机和各级父域）。选择保存在 `localStorage` 的 `consent.analytics`，逻辑见 `src/lib/consent.ts`。
- 网站已有业务事件：`sign_up`、`begin_checkout`、`generate_video`、`purchase`，统一经过 `src/lib/attribution.ts` 的事件入口发送。配置容器时避免为同一业务操作重复生成这些事件；启用后用 Tag Assistant 核对事件次数与参数。
- 来源归因写第一方 Cookie `vt_attr`（90 天）。启用上述任一同意配置时，仅统计同意为 granted 才写入；接受时补记本次访问的来源，拒绝或撤回时删除。没写 Cookie 的访客，注册和订单记为 direct。三项都为空时不启用同意横幅，`vt_attr` 直接写入；需要访客事先同意时应启用同意配置。逻辑见 `src/lib/attribution.ts`。

### 导出我的数据

（GDPR 第 15、20 条）个人中心设置页可下载 JSON（`GET /api/account/export`），包含账号、会话、订单、积分流水与批次、上传与生成记录、留言、本人提交的举报和发信记录；按用户限流。

- 不含 R2 路径、服务商请求 ID、内部错误信息和成本，也不含他人针对本人视频的举报。媒体文件不打包，仍在保留期内的可从个人中心下载。字段清单见 `src/server/account-export.ts`。

### 数据库备份

每 5 分钟的 Cron 发现当天（UTC）还没有备份时，把 D1 导出成 SQL（建表语句加全部数据，`sessions` 只导结构），gzip 后存到 MEDIA 的 `backups/d1/<日期>.sql.gz`，保留 30 天（`src/server/backup.ts`）。

- 当天最多尝试 3 次，第 3 次仍失败时给 `ADMIN_EMAILS` 发 `backup_failed` 告警。`backups/` 没有公开路由，R2 生命周期规则也不要覆盖它。
- 恢复到一个新建的空数据库（不要先跑迁移，备份里带 `d1_migrations` 记录）。先不加 `--apply` 只出计划（下载、统计各表行数、检查目标库为空），确认后再导入：
  ```bash
  node scripts/restore-d1.ts --date 2026-10-21 --remote --database <新库名>
  node scripts/restore-d1.ts --date 2026-10-21 --remote --database <新库名> --apply
  ```
  然后把 `wrangler.backend.jsonc` 的 `database_id` 指向新库并重新部署。备份不含会话，恢复后所有人需要重新登录。

- D1 Time Travel 可以恢复到 30 天内的任意时间点（Workers Free 为 7 天），但会原地覆盖数据库：`pnpm exec wrangler d1 time-travel restore <db> --timestamp=<unix>`。误操作先用 Time Travel；R2 里的备份用于更久的留存、数据库被整个删除或换账号迁移。
- 本地可以 `POST /api/dev/backup` 立即导出一次（只接受本机直连），再用 `--file <路径> --local --persist-to <目录>` 恢复到一份独立的本地状态核对。

## 交易邮件

用 [Cloudflare Email Service](https://developers.cloudflare.com/email-service/)（public beta）从 Worker 直接发信：`send_email` binding 名为 `EMAIL`，发件地址是 `vars.EMAIL_FROM`。

### 发给用户

积分到账、成片完成（附保留截止日期）、生成失败退积分、举报回执（只发给填写本人账号邮箱的登录用户）、举报处理结果、视频因举报被删除。语言跟随用户最近一次下单或生成时所用的界面语言，举报相关邮件用举报时的页面语言。已注销或封禁的用户不发。

### 发给管理员

（`ADMIN_EMAILS`，中文）新举报；截止前 12 小时和超时后各提醒一次；新留言（Reply-To 是留言人）。留言人不会收到自动回复，避免表单被用来向任意邮箱发信。

### 发送方式

业务事件先写入 D1 的 `email_outbox` 表，`dedupe_key` 唯一（如 `order_paid:<订单号>`）。webhook 重放、队列重投、Cron 重叠都只发一封。

- 写入后立即发送。遇到限流、日配额或服务端错误时，按 5、15、45… 分钟退避，最多 5 次，由每 5 分钟的 Cron 补发；发件人未验证等永久错误直接记为失败。
- 发送语义是“至少一次”：邮件已发出、但 Worker 在写回状态前中断时，可能多发一封。
- 发件箱保留 30 天，注销账号时删除该用户的记录。

### 后台

`/admin/emails` 可以按收件人、订单号、举报编号搜索，失败或未发送的邮件可以重发；概览页显示发送失败数。

### 上线配置

1. Cloudflare 控制台 → Compute > Email Service → Onboard Domain，添加站点域名（DNS 必须托管在 Cloudflare），按提示添加 SPF/DKIM 记录。
2. 账号需要 Workers Paid 才能发给任意收件人。每月含 3,000 封，超出部分每千封 $0.35（[价格](https://developers.cloudflare.com/email-service/platform/pricing/)）。
3. `vars.EMAIL_FROM` 改成 `noreply@<domain>`（`new-site.mjs` 会自动改），然后运行 `pnpm db:migrate:remote` 应用待执行的迁移。

### 可选：改走 Resend

（例如 Workers Free 上，Email Service 只能发给 Cloudflare 里已验证的地址）注册 [Resend](https://resend.com/)，在 Domains 验证发件域名，创建 API Key，写进 `.env` 的 `RESEND_API_KEY` 后运行 `node scripts/sync-secrets.ts --apply`（或 `pnpm exec wrangler secret put RESEND_API_KEY -c wrangler.backend.jsonc`）。

- 配了 Key 且 `EMAIL_FROM` 非空时，全部邮件走 Resend，不再用 `send_email` binding（免费档每月 3000 封、每天 100 封；额度用完按限流重试）。到后台对“邮件”点“测试连接”确认，结果会注明走的渠道。不配 Key 则行为不变。
- `EMAIL_FROM` 留空或没有 binding 时不发信，邮件记为“未发送”；配好后可在后台重发。本地 `wrangler dev` 只模拟发送，不要给 binding 加 `"remote": true`。

## 监控告警

每 5 分钟的 Cron 跑一次健康检查（`src/server/alerts.ts`），超过阈值就给 `ADMIN_EMAILS` 发中文告警邮件，同时写一条 `console.error('[alert] …')` 到 Workers 日志：

| 告警 | 条件 | 后台页面 |
| --- | --- | --- |
| 生成失败率 | 最近 1 小时完成的任务里失败 ≥ 3 个且占比 ≥ 30%（不含管理员手动失败、举报下架） | `/admin/generations` |
| 死信 | 最近 1 小时有任务因队列消息重试耗尽被判失败 | `/admin/generations` |
| 视频服务商账户 | 最近 1 小时有任务因没配密钥、密钥失效、yir、NanoAPI 余额不足或 Key 月度额度用完而失败（1 个就告警） | `/admin/generations` |
| 视频服务商余额 | 每小时（UTC 整点那次 Cron）查一次 yir、NanoAPI、fal 的余额，低于 10 美元就告警，不等任务失败；查询失败只写日志 | `/admin/generations` |
| 任务积压 | 有任务创建超过 30 分钟仍未完成 | `/admin/generations` |
| 支付回调 | 最近 24 小时有处理失败的支付回调 | `/admin/events` |
| 付款待核对 | 最近 24 小时有 paid 回调找不到订单，或金额、币种、商品和订单不一致（订单补单或退款后不再计入） | `/admin/events` |
| 邮件 | 最近 6 小时有 ≥ 3 封邮件失败或重试 3 次仍未发出（不含告警邮件本身） | `/admin/emails` |

### 去重

同一类告警每 6 小时（UTC 时间桶）最多发一次，`dedupe_key` 为 `admin_alert:<类型>:<桶>:<管理员邮箱>`。问题持续存在时，下一个时间桶再提醒。

### 死信队列

主队列消息重试 10 次（约 35 分钟）仍失败会进入 `<name>-jobs-dlq`。

- 同一个 Worker 消费死信队列（`src/server.ts` 按队列名的 `-dlq` 后缀分流），把任务判为失败（`error_code = dead_letter`）并退积分，用户会收到生成失败邮件。

- 新站点要同时创建两个队列（见“部署到 Cloudflare”），`new-site.mjs` 会一并改名。

### D1 备份失败

不在上表的健康检查里；当天第 3 次导出仍失败时发一封 `backup_failed` 告警，见“合规与内容安全”的“数据库备份”。

### 付款即时通知

配置 secret `PAYMENT_NOTIFY_WEBHOOK_URL` 后，每笔订单首次入账（含续费和后台补单）往 Telegram、飞书 / Lark、Discord 或 Slack 群发一条消息：金额、套餐、积分、来源和订单号。

- 地址格式见 [devdocs/env.md](env.md)。发送失败只写日志，不影响入账；日志和报错里不出现 webhook 地址（里面带 token）。同一个地址也会收到上表的告警和 D1 备份失败（同一类告警每个时间桶一条，用 KV 去重）；飞书开了关键词校验时要加上“告警”。
- 发信本身出问题（域名未验证、配额用完）时告警邮件也可能发不出去，此时以 Workers 日志里的 `[alert]` 为准。配了 `PAYMENT_NOTIFY_WEBHOOK_URL` 时聊天群就是第二通道；还要第三条通道时，可以用 Workers Logpush 把日志推到外部监控服务，按 `[alert]` 设置通知。

### 前端错误

浏览器里未捕获的异常、未处理的 Promise 拒绝和错误页渲染失败，由 `src/lib/error-report.ts` 用 `sendBeacon` 发到 `/api/client-error`，只写 Workers 日志：`[client-error] id=… kind=error|rejection|boundary page=… message=… stack=…`。

- 错误页显示错误编号，用户反馈时在 Workers Logs 里搜 `id=<编号>` 即可找到堆栈。
- 日志里邮箱打码，URL 去掉账号密码、query 和 hash，堆栈只留前 6 行；同一页面同一个错误只报一次，每页最多 5 条，接口按 IP 限流。跨域脚本的 `Script error.` 不报。
- 线上是打包后的代码，堆栈对应压缩文件的行列号；需要还原源码位置或聚合告警时，可以把发送部分换成 Sentry 等平台的 SDK（记得在 `csp.ts` 的 `connect-src` 里放行）。

## 创建 Cloudflare 资源

纯静态站不需要以下资源。启用完整应用时创建资源（名称与 `wrangler.backend.jsonc` 保持一致）：

```bash
pnpm exec wrangler d1 create <name>                  # 把输出的 database_id 写进 wrangler.backend.jsonc
pnpm exec wrangler r2 bucket create <name>-media
pnpm exec wrangler kv namespace create <name>-kv     # 把 id 写进 wrangler.backend.jsonc；标题在账号内唯一，不要都叫 KV
pnpm exec wrangler queues create <name>-jobs
pnpm exec wrangler queues create <name>-jobs-dlq
pnpm db:migrate:remote                      # 应用所有待执行的迁移
pnpm exec wrangler r2 object put <name>-media/templates/<file>.mp4 --file seed/templates/<file>.mp4 --content-type video/mp4 --remote
```

- `ratelimits[].namespace_id` 在同一账号内要唯一，多个站点不要共用同一组数字。
- 密钥：`SESSION_SECRET`、`GOOGLE_CLIENT_SECRET`、`WAFFO_MERCHANT_ID`、`WAFFO_PRIVATE_KEY`、`DODO_API_KEY`、`DODO_WEBHOOK_SECRET`、`FAL_KEY`；用 Stripe 时是 `STRIPE_SECRET_KEY`、`STRIPE_WEBHOOK_SECRET`；按需加 `YIR_API_KEY`（`VIDEO_PROVIDER=yir`）、`NANOAPI_API_KEY`（`VIDEO_PROVIDER=nanoapi`）、`OPENAI_API_KEY`（图片审核）、`TURNSTILE_SECRET_KEY`。可以逐个 `pnpm exec wrangler secret put <NAME> -c wrangler.backend.jsonc`，也可以用 `scripts/sync-secrets.ts` 一次同步：
  ```bash
  test -e .env || cp .env.example .env  # 在生产实例目录填写生产密钥；已有文件只编辑，不覆盖
  node scripts/sync-secrets.ts                 # 只出计划：新增、已存在、只在远端、同步后仍缺，不打印任何值
  node scripts/sync-secrets.ts --apply         # 写入远端还没有的 secret
  ```
  - 写入时值经 stdin 交给 `wrangler secret bulk`，不落临时文件，wrangler 的输出也会先脱敏再打印。
  - 已存在的 secret 默认不覆盖（换 `SESSION_SECRET` 会让所有登录和已签名的图片地址失效），要覆盖加 `--overwrite`。远端多出来的 secret 只列出，不删除。
  - 写入前会拒绝：文件没被 `.gitignore` 忽略、键名不在 `.env.example` 登记的应用密钥、非空值仍是占位值、`SESSION_SECRET` 太弱。读不到远端列表（未登录，或首次部署时 Worker 还不存在）时，要加 `--overwrite` 才写入；Worker 不存在时 wrangler 会先创建它。
  - 应用 vars、`HOST_KIND`、VPS 凭据及空的可选密钥会跳过，不上传。
  - 预发：在独立预发实例目录执行 `node scripts/sync-secrets.ts -c wrangler.staging.jsonc --file .env`。`-c` 不切换密钥文件，需核对来源；已有开发实例不要复制生产示例覆盖 `.env`。
  - `SESSION_SECRET` 用于签名交给视频服务商的图片地址和视频服务商回调 token，用 `openssl rand -hex 32` 生成。production 和 staging 下，缺失、短于 32 个字符或仍是 `.env.example` 里的值时会被拒绝：任务提交不出去（队列重试完后判失败并退积分，Workers Logs 写明原因），`/media/uploads/*` 返回 503。

- 同时配好 R2 生命周期规则，见下文“合规与内容安全”。
- 发信域名要在 Email Service 完成 Onboard，见下文“交易邮件”。
- 部署前体检：`pnpm run doctor`，`pnpm run deploy:backend` 会先跑它，有错误就停下。
  - 检查 `APP_ENV`、`SITE_URL` 与 `site.domain` 是否一致、是否误用 mock、所选支付/视频/审核服务商需要的密钥、`*_PRODUCTS` 是否覆盖全部积分包、绑定和资源 id 是否还是占位值、Cron 与死信队列、站点文件里没填完的 `TODO(site)`，以及远端 D1 是否还有未应用的 migration。
  - 密钥只用 `wrangler secret list` 核对名字，不读取值。需要已登录 wrangler；首次部署时 Worker 还不存在，先写密钥（`wrangler secret put` 或 `sync-secrets --apply --overwrite`，都会创建 Worker）。`--offline` 跳过所有远端查询，`-c wrangler.staging.jsonc` 检查预发配置。
  - 后台概览的“上线配置检查”卡片按运行时 env 跑同一套规则（规则在 `src/server/config-health.ts`），还会检查 `SESSION_SECRET` 强度；只显示问题，不显示任何值。

- 后端部署：`pnpm run deploy:backend`。在 Cloudflare 控制台给 Worker 绑定自定义域名，`SITE_URL` 和 `site.domain` 要与之一致（canonical、sitemap 和 CSRF 同源校验都依赖它）。
  - 上线时把 `wrangler.backend.jsonc` 的 `vars` 改成生产值（`APP_ENV=production`、正式域名、真实服务商）。dev server（本地开发、e2e、CI）不读这些值：`vite.config.ts` 的 `LOCAL_DEV_VARS` 把环境、域名、服务商、支付商的 test/live 环境（固定为 test）、管理员、发件地址、Google 和 Turnstile 换成开发值，开发登录和 mock 照常可用。要在本地试真实服务商，写进 `.env` 覆盖。

- `APP_ENV=production` 或 `staging` 时，若仍配置 `mock` 支付、`mock` 视频或 `mock` 审核，下单、生成和上传会返回 503；开发登录、mock 支付接口和 `/checkout/mock` 页面返回 404。`robots.txt` 只在 production 放开抓取。
- 部署后巡检：`SMOKE_BASE_URL=https://<domain> pnpm test:smoke`，预发加 `SMOKE_EXPECT=staging`。
- 用 GitHub Actions 发布：站点仓库把 .github/workflows/deploy.yml.example 复制为 `deploy.yml`，手动触发后依次跑 lint、类型检查、单元测试、离线体检、`db:migrate:remote`、`pnpm run deploy:backend` 和部署后巡检（报告作为 artifact 上传）。
  - 在仓库 Settings → Environments 建 `production`（建议加 Required reviewers），放 `CLOUDFLARE_API_TOKEN` 和 `CLOUDFLARE_ACCOUNT_ID`。Token 用“Edit Cloudflare Workers”模板，再加 Account 级的 D1 Edit 和 Queues Edit（模板本身不含这两项）。
  - 运行时密钥不经过 CI，在本地用 sync-secrets 同步；建资源、上传源视频、绑定域名这些首次部署步骤也在本地做完。
  - 巡检失败时新版本已经上线：看 artifact 里的报告，必要时 `pnpm exec wrangler rollback -c wrangler.backend.jsonc` 回到上一版。migration 不会回滚，所以 migration 要兼容上一版代码。

- 上线体检：用 Claude Code 时说“上线检查”。`launch-audit` skill（`.claude/skills/launch-audit/`）依次跑部署前检查（typecheck、test、build、doctor、`TODO(site)`）和线上检查（seo:check、test:smoke、HTTPS 与 R2 源视频、移动端 Lighthouse 和截图），再逐项核对站长平台、真实付款退款、发信域名、R2 生命周期、Google OAuth 等人工项，报告写到 `.tmp/launch-audit/<日期>/report.md`，结论分“可以上线”“可以上线，有待办”“不能上线”。全程只读，不部署、不迁移、不写密钥。
  - 只发 GET 和必然被拒的 POST：不登录、不下单、不写数据，可以随时对正式站跑。浏览器 UA 带 bot 标识，不计入访问报表；发现开发登录开着时直接判失败，不再请求开发接口。
  - 检查 sitemap 里的页面全部 200 且没有脚本错误；中英文首页（含深色模式）水合；开发登录关闭、支付商不是 mock；开发与 mock 接口和 `/checkout/mock` 页面都是 404；跨站 POST 被拦；未签名的支付与视频服务商回调返回 401；安全响应头（https 下含 HSTS）；robots.txt 符合环境。
  - 报告和失败时的 trace 在 `.tmp/smoke-prod/`。

- 自定义域名可用后，在站点的 `wrangler.backend.jsonc` 里设 `"workers_dev": false` 和 `"preview_urls": false`。否则正式 Worker 还会在 `*.workers.dev` 上响应，绕过你在域名上配置的 WAF 和限流规则；每个版本还有一个公开的 [Version URL](https://developers.cloudflare.com/workers/configuration/previews/)，用同一套 D1、R2 运行该版本的代码。模板默认开着 `workers_dev`，是为了新站在绑定域名前也能访问。

### 模板预发（workers.dev）

没有域名时，用 wrangler.staging.jsonc 把模板本身部署到 `https://video-template-staging.<子域名>.workers.dev`，用来验证真实绑定、Google 登录、支付商 test 模式和视频服务商回调。

- `APP_ENV=staging`：和 production 一样禁用 mock 与开发登录，Cookie 加 Secure；但 `robots.txt` 禁止抓取。canonical 仍指向 `site.domain`。
- 资源名都带 `-staging`，与正式站隔离。`tests/unit/staging.test.ts` 会检查它和 `wrangler.backend.jsonc` 的绑定、vars 键是否一致。new-site 会删除这个文件。
- 不发交易邮件（`EMAIL_FROM` 为空），默认不做图片审核（`MODERATION_PROVIDER=none`）。

```bash
pnpm exec wrangler d1 create video-template-staging                # database_id 写进 wrangler.staging.jsonc
pnpm exec wrangler r2 bucket create video-template-staging-media
pnpm exec wrangler kv namespace create video-template-staging-kv   # id 写进 wrangler.staging.jsonc
pnpm exec wrangler queues create video-template-staging-jobs
pnpm exec wrangler queues create video-template-staging-jobs-dlq
pnpm exec wrangler r2 bucket lifecycle add video-template-staging-media expire-uploads uploads/ --expire-days 8
pnpm exec wrangler r2 bucket lifecycle add video-template-staging-media expire-outputs outputs/ --expire-days 31
pnpm exec wrangler d1 migrations apply DB --remote -c wrangler.staging.jsonc
pnpm exec wrangler r2 object put video-template-staging-media/templates/<file>.mp4 --file seed/templates/<file>.mp4 --content-type video/mp4 --remote
pnpm run doctor -c wrangler.staging.jsonc                 # 部署前体检
pnpm exec vite build --mode staging && pnpm exec wrangler deploy --config dist/server/wrangler.json         # deploy 读取构建产物里的 staging 配置
node scripts/sync-secrets.ts -c wrangler.staging.jsonc --file .env --apply   # 或逐个 wrangler secret put <NAME> -c wrangler.staging.jsonc
SMOKE_BASE_URL=https://video-template-staging.<子域名>.workers.dev SMOKE_EXPECT=staging pnpm test:smoke   # 部署后巡检
```

- staging 资源命令都显式带 `-c wrangler.staging.jsonc`；部署带 `--config dist/server/wrangler.json`。不带配置会选择默认静态站。
- 下表的回调地址把 `<domain>` 换成 workers.dev 地址。Waffo 和 Dodo 只用 test 店铺，Stripe 只用沙盒。

### 第三方回调地址

| 服务 | 配置位置 | 地址 |
| --- | --- | --- |
| Google OAuth | Google Cloud Console → Authorized redirect URIs | `https://<domain>/api/auth/google/callback` |
| Waffo Pancake | Dashboard → Settings → Webhooks | `https://<domain>/api/webhooks/waffo` |
| Dodo Payments | Dashboard → Webhooks | `https://<domain>/api/webhooks/dodo` |
| Stripe | Developers → Webhooks（或 `stripe-setup.mjs --webhook`） | `https://<domain>/api/webhooks/stripe` |
| fal.ai | 代码自动带上 | `https://<domain>/api/webhooks/fal` |
| yir.ai | 代码自动带上（只有 https 地址才带，本地开发靠轮询） | `https://<domain>/api/webhooks/yir` |
| NanoAPI | 代码自动带上（只有 https 地址才带，本地开发靠轮询） | `https://<domain>/api/webhooks/nanoapi` |

#### Waffo

`WAFFO_ENVIRONMENT` 为 `test` 或 `prod`。webhook 用 Waffo 公开的 RSA 公钥验签（已内置在 `src/server/payments/waffo.ts`），无需另配密钥。`WAFFO_PRIVATE_KEY` 支持 PKCS1/PKCS8，可以写成单行带 `\n` 的形式。

- 退款是异步的：后台发起后只拿到工单号 `TKT_`，PSP 处理完才生成 `REF_` 并推送 `refund.succeeded`，test 模式实测要等 12–22 分钟。积分在 webhook 到达时才回收。
- 每笔支付只能退款一次（可部分），且须在支付后 14 天内。后台会提前拦截，错误码为 `waffo_refund_exists` / `refund_window_expired`。
- webhook 丢失时用“仅记账”补登，必须填 `REF_` 退款单号（填 `TKT_` 会被拒绝，否则迟到的 webhook 会再扣一次）。
- webhook 由 Upstash QStash 投递，失败重试只发往创建时填的 URL，所以必须用固定域名。

#### 本地联调真实 webhook

`node scripts/webhook-proxy.ts --port 3100` 只转发 `POST /api/webhooks/{waffo,dodo,stripe}`，把隧道指向它，不要直接暴露 dev server。用 sandbox e2e 自动跑一遍收银台和 webhook 的做法见 [devdocs/payments.md](payments.md)。实测 Pinggy 可用（`ssh -p 443 -R0:127.0.0.1:3100 qr@a.pinggy.io`，免费版 60 分钟），localhost.run 经常断线。

#### Dodo

`DODO_ENVIRONMENT` 为 `test` 或 `live`。webhook 按 Standard Webhooks 规范验签，`DODO_WEBHOOK_SECRET` 填控制台给的 `whsec_...`。

- API 密钥按资源授权：`dodo-setup.mjs` 需要 Products 写入，加 `--webhook` 还要 Webhooks 写入；运行时需要 Checkout sessions 和 Refunds 写入，主动对账还要 Checkout sessions 和 Payments 读取；卖订阅还要 Subscriptions 写入（取消续费、撤销）、Customers 写入（客户门户）和 Subscriptions 读取。
- 商户只能在支付后 30 天内退款，可分多次部分退款，但同一时间只能有一笔在处理（[文档](https://docs.dodopayments.com/features/transactions/refunds)）。超过 30 天时后台返回 `refund_window_expired`。
- 退款从商户钱包余额扣。每笔支付扣掉税费和手续费后才入账，test 模式实测要等约 4–5 分钟。余额不够时 Dodo 返回 409 “Insufficient funds in wallet”，后台显示为 `payment_provider_conflict`。新店或刚提现之后，全额退款经常因此失败。
- test 模式下退款接口直接返回 `succeeded`，`refund.succeeded` 约 2 秒后到达。积分仍以 webhook 为准回收。
- webhook 由 Svix 投递。支付事件的 metadata（`orderId` 等）会原样回传；退款事件不带 metadata，靠 `payment_id` 反查订单。隧道换域名后用 `--webhook-id` 改 URL，签名密钥不变。
- 支付成功或失败都会跳回 `return_url`，并追加 `payment_id`、`status`、`email`（买家邮箱）。GA4 的 `page_location` 已去掉 email。
- 收银台显示的商户名取自 Dodo 注册信息。上 live 前在后台改成品牌名。

#### Stripe

`STRIPE_ENVIRONMENT` 为 `test` 或 `live`，要和 Key 前缀（`sk_test_` / `sk_live_`）及 webhook 的 `livemode` 一致。`STRIPE_PRODUCTS` 把积分包和套餐映射到 Price ID。webhook 用 `STRIPE_WEBHOOK_SECRET`（`whsec_...`）验签，checkout session 和账单入账前按固定 API 版本重新取一次。

- Stripe 不是 MoR：销售税和发票由你负责。退款没有固定期限，可多次部分退款；退款从 Stripe 余额扣，余额不足时挂起为 pending。
- 订阅按 `invoice.paid` 入账。客户门户要先在 Settings → Billing → Customer portal 保存一次配置才能打开。受限 Key（`rk_`）需要的权限见 [devdocs/payments.md](payments.md) 的“Stripe”。

#### fal、yir、NanoAPI

webhook 只当作“该查一下了”的信号，结果总是用 `FAL_KEY`、`YIR_API_KEY` 或 `NANOAPI_API_KEY` 重新拉取。另外每 5 分钟的 Cron 会补查卡住的任务，超过 45 分钟判失败并退积分。

## 构建独立 Workers 后端

静态网站单独构建，后端只处理 API、媒体、SEO、统计、动态分享及其配套资产，并保留队列与定时任务。用相同的公开地址构建：

```sh
DEPLOY_TARGET=workers SITE_URL=https://site.example API_URL=https://api.example pnpm exec vite build --config vite.workers.config.ts
```

后端产物在 `dist/workers/server/`，配套 client 在 `dist/workers/client/`。编译器将这三个公开字段投影到实际 Workers 配置；其余业务变量和密钥仍按环境文档配置。普通网站页面在此后端返回404。`pnpm build:full` 生成完整双环境产物，不会自动部署任何目标。旧预览使用 `pnpm build:legacy`。

## 构建 Cloudflare 静态前端

先以与后端相同的公开地址生成静态页面：

```sh
DEPLOY_TARGET=workers SITE_URL=https://site.example API_URL=https://api.example pnpm exec vite build --config vite.static.config.ts
pnpm exec wrangler deploy --dry-run --config wrangler.frontend.jsonc --outdir .tmp/static-frontend-bundle
```

第二条只检查打包，不发布。实际部署前，把 `wrangler.frontend.jsonc` 的 `SITE_URL`、`API_URL` 改成构建使用的地址；两者必须不同，避免分享转发形成环路。前端只绑定 ASSETS，不复制后端密钥、数据库或队列绑定。前端提供公开静态页面和有限私壳，分享、分享资产及 SEO 文件向固定 API 转发。`/api/*` 和私人媒体仍直接访问 API 域名。

## 一次生成完整部署产物

提供公开网站和 API 地址，运行：

```sh
DEPLOY_TARGET=workers SITE_URL=https://site.example API_URL=https://api.example pnpm build:full
DEPLOY_TARGET=vps SITE_URL=https://site.example API_URL=https://api.example pnpm build:full
```

目标省略时选择 `workers`；两个公开地址必须提供且不同。配置错误在编译前失败。Workers 产物为 `dist/frontend/client`、`dist/workers` 和 `dist/frontend-worker`；最后一步是 Wrangler dry-run，不发布。VPS 产物为静态前端、`dist/dynamic-share`、`dist/native-api` 和 `dist/native-task`。任何一步失败立即停止。

旧同源公网预览需要在构建时传入实际网站来源，并清空其它测试环境遗留的 API 地址。例如 `SITE_URL=https://preview.example API_URL= pnpm build:legacy`。运行时修改 `SITE_URL` 不会改写已经编译的浏览器配置；构建后应在浏览器核对 `/api/me` 的实际请求来源。

`pnpm build:full` 是完整双环境构建入口；被替代的 `build:deployment` 已删除。旧同源预览使用 `preview:legacy`，后端发布使用 `deploy:backend`；构建本身不发布。后续启动仍需各宿主的私有运行配置，构建命令不启动 API 或任务。

完整 VPS 应用可在构建后运行 `pnpm nginx:generate`，见 [生成 NGINX 配置](vps-preview.md#配置静态主站与独立-api-域名)。手动配置 NGINX 提供静态前端时，先构建 `vite.static.config.ts`。在 `http` 层引入 `dist/frontend/nginx-static-maps.conf`，在网站 `server` 层引入 `dist/frontend/nginx-static.conf`，并把 `root` 指向同一份 `dist/frontend/client`。清单生成逐页hash CSP、有限私壳及付款query脱敏规则，不提供通用SPA回退；其它静态资源和有限后端转发由站点宿主配置。不要把配置所在的父目录作为公开根。

## 恢复 PostgreSQL 到新空库

先由运维创建一个独立空数据库和私有 libpq service 文件。只使用本项目可信的 `backups/postgres/*.sql.gz`；D1 备份不能导入 PostgreSQL。服务文件保留原生 TLS、证书与连接参数，权限设为 `600`；命令行不传口令。

默认命令只检查备份格式、目标身份和空库条件，不导入数据：

```bash
node scripts/restore-postgres.ts --file /private/backup.sql.gz --service restore --service-file /private/pg_service.conf --database new_restore_database
```

核对目标后，在同一命令末尾加 `--apply` 才导入。工具拒绝系统库和任何已有用户关系的库；导入事务内再次检查空目标。任一 SQL 失败会回滚整个导入。临时解压文件只在 `.tmp/restore-postgres/` 的私有随机目录中生成，完成或失败后清理。

导入使用固定 PostgreSQL 16 `psql`，不读取交互启动文件；子进程只收到明确的 libpq 服务文件和必要系统变量。错误只返回安全退出信息及 SQLSTATE，不输出可能含备份行数据的 stderr。恢复后核对用户余额、积分流水、批次、订单、迁移记录及媒体对象；会话数据按备份合同不恢复。此工具不会自动切换应用连接或改动原库。

真实随机新库已验证：默认计划无写、非空库拒绝、D1格式拒绝、三账逐行恢复和错误SQL整体回滚。真实外部对象存储下载和生产恢复仍由部署者使用对应私有凭据执行，不能将本机隔离库验收当生产恢复完成。

健康接口 `/api/health` 不读取会话。Workers 只读检查 `users` 表可查询，空表仍可就绪；原生检查 PostgreSQL 和 Redis。必要依赖故障返回 503、`live: true` 和固定依赖状态，原始错误只进服务日志；恢复后可直接重新检查，无需先重启。
