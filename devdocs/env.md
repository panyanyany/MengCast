# 环境变量与站点配置

`OUTPUT_MODERATION` 缺省 off；frames 的两宿主依赖、Clarity地区同意、配乐和AI标记见 [扩展功能配置](upstream-features.md)。新增值只属于完整后端，静态站无需配置。

默认纯静态站无需 `.env`、数据库或后端密钥。`pnpm dev`、`pnpm build` 只接收进程中的公开 `SITE_URL`，缺省使用 `https://${site.domain}`；不会读取 `.env`。覆盖 `SITE_URL` 后，SEO 检查需用 `--site-url` 声明相同来源，见 [SEO 检查](SEO_AUDIT.md)。主机身份仍可按下文声明。模式由命令决定：默认静态，`dev:full`、`build:full` 启用完整应用，不新增环境模式开关。

需要完整应用或本机身份时，每个项目实例只使用根目录 `.env`，字段示例放在入库的 `.env.example`。开发 VPS、生产 VPS 和个人电脑使用相同文件名，填写各自的值；不需要 `.env.production`。不要同时保留 `.dev.vars`、`.env.local` 或按 mode 命名的环境文件，避免框架自身的自动加载规则覆盖当前配置。这是项目约定，不另设文件名检查程序。

通过 `pnpm create-project` 创建项目时，创建器自动生成独立的 `SESSION_SECRET`，新建或补写 `.env` 时使用权限 `600`；未修改的已有文件保持原权限，可执行 `chmod 600 .env` 收紧权限。已有键不替换（包括空值），缺失时才补充。命令完成后仅显示密钥“已生成”或“保留已有字段”的状态，不显示值；保留的字段需通过 `pnpm run doctor` 核验。不要再复制示例覆盖它；其它参数按需从 `.env.example` 补充。Google 登录需同时配置 `GOOGLE_CLIENT_ID` 和 `GOOGLE_CLIENT_SECRET`；前者是应用参数，Cloudflare 部署时还需写入后端 `vars`，后者通过密钥同步工具上传。

手动初始化时，首次配置且 `.env` 不存在时再复制。已有文件只补充缺少的字段，不重新覆盖（错误示范：在已有实例直接执行 `cp .env.example .env` 会丢失密钥和主机身份）。

```bash
test -e .env || cp .env.example .env
chmod 600 .env
```

`.env` 同时存放 `HOST_KIND`、应用参数和密钥，供完整应用开发、构建和支付工具使用。完整应用入口和支付配置工具按“进程环境变量 > `.env` > 入口默认值”读取。项目入口统一使用 Node `parseEnv`，变量写成字面量，不使用 `$NAME` 插值。Vite 开发和 Workers 本地入口接收合并后的内存配置，关闭二次 dotenv 自动加载；完整应用不要绕过入口直接用 `wrangler dev`，其原生解析与优先级不同。不要使用 `VITE_*` 存储密钥。修改 `.env` 后重启对应进程。

| 位置 | 用途 |
| --- | --- |
| `.env` | 当前实例的实际配置，不入库；Agent 只读取 `HOST_KIND` 是操作约定，无需程序限制或测试 |
| `.env.example` | 可复制的字段示例，不放真实密钥；应用参数按需取消注释 |
| `wrangler.jsonc` | 默认 Workers 静态资源部署配置，不含后端绑定与 vars |
| `wrangler.backend.jsonc`、`wrangler.staging.jsonc` | 完整应用 Cloudflare 后端配置与非敏感 vars；本地 `.env` 不会自动变成线上 vars。修改线上参数后重新构建部署 |
| Cloudflare Secrets | 线上密钥；`node scripts/sync-secrets.ts` 默认读取 `.env` 只出计划，显式 `--apply` 才写入。不要将开发密钥同步给生产 Worker |
| `src/config/site.ts` | 品牌、域名、价格等站点配置，改完重新构建部署 |

开发、预发和生产若同时运行，分别使用独立项目实例（目录），每个实例维护自己的 `.env`。密钥同步的 `--file` 可指定已忽略的私有文件；`-c wrangler.staging.jsonc` 只选择目标 Worker，不会自动切换密钥来源。不要在同一 `.env` 中来回覆盖开发和生产密钥。

旧实例先将 `.dev.vars` 和 `.env.local` 内容合并到 `.env`，重复字段人工确认后只保留一份，再将旧文件移到 `.local/backups/`。原生入口也从 `.env` 取应用参数和凭据；`.local/runtime/api.json`、`task.json` 等宿主装配文件继续保留。直接运行原生产 Node 产物时使用 `node --env-file=.env <entry>`。

构建只向浏览器注入部署目标、网站地址、API 地址和媒体地址四项公开值。Google Client ID、Turnstile 站点密钥仍由 `/api/me` 返回。密钥不进入公开配置，项目里没有 `VITE_*` 变量。

`pnpm run doctor`（完整应用部署前，默认读取 `wrangler.backend.jsonc`）和后台概览的“上线配置检查”卡片（运行时）共用 `src/server/config-health.ts` 的规则：`APP_ENV` 为 production 或 staging 时，下表标为“上线必填”的缺了会报错。

## 主机身份

在项目根目录不入库的 `.env` 中声明：

```dotenv
HOST_KIND=development-vps
```

| 值 | 操作上下文 |
| --- | --- |
| `development-vps` | 开发 VPS；可以核对本机泛域名、端口和进程后建立独立预览 |
| `production-vps` | 生产 VPS；按生产维护流程操作，不自动建立开发预览 |
| `personal-computer` | 个人电脑；使用本地开发入口，不套用 VPS 的域名、NGINX 或 PM2 配置 |

agent 进入项目先读取该字段。没有声明时视为未知，需要主机操作时先核实；不能按项目目录或操作系统猜测。声明只提供上下文，不代替进程、端口及资源归属检查，也不授予部署权限。读取时不要打印文件中的其它变量。

`HOST_KIND` 是本机工具元数据，与应用的 `APP_ENV` 独立，不加入 Wrangler vars、应用类型或上线检查，不上传 Cloudflare。默认静态预览不使用 `APP_ENV`，由宿主返回 `noindex`；完整应用预览使用 `APP_ENV=staging`。

`create-project` 只读取来源项目当前 `.env` 的有效 `HOST_KIND`，单独写入目标；不复制其它变量或 `.local/`。来源缺失时不生成声明，非法值报错。目标已有有效声明时，即使 force 也保留；没有声明则保留原文件内容并追加。环境文件为链接或非普通文件时拒绝。

Git 克隆不会携带此文件。在个人电脑首次使用时自行声明；整目录搬到另一台机器时，必须修改或删除原声明。本机运维事实仍按 `.local/devdocs/index.md` 查找；没有记录则核对实际环境，不沿用模板实例的域名或进程名。

## vars

以下均为完整应用配置；纯静态站不需要这些值。

| 名称 | 取值 | 上线必填 | 说明 |
| --- | --- | --- | --- |
| `APP_ENV` | `development`、`staging`、`production` | 是 | production 和 staging 下禁用 mock 服务商、开发登录和 `/api/dev/*`，Cookie 加 `Secure`。只有 production 允许搜索引擎抓取 |
| `DEPLOY_TARGET` | `workers`、`vps` | 是，默认 workers | 选择完整构建目标。两种目标均生成静态前端；Workers 生成独立后端，vps 生成 Node API、任务及动态分享产物 |
| `API_URL` | 不带路径的 HTTP(S) origin | 完整双环境构建必填 | 必须与 `SITE_URL` 不同。浏览器 API 和 Google 登录使用此地址并携带凭据；旧同源 legacy 构建允许留空 |
| `R2_ENDPOINT` | 不带路径的 S3 HTTP(S) origin | vps 必填 | 原生存储客户端端点；生产必须 HTTPS。Workers 使用 R2 binding 时留空 |
| `R2_BUCKET_NAME` | 对象存储桶名 | vps 必填 | 原生 S3 客户端桶名；Workers 使用 binding 时留空 |
| `SITE_URL` | `https://<domain>` | 是 | 网站来源，用于 canonical、sitemap、邮件及登录回跳。媒体、生成回调和 OAuth 回调使用公开 API 地址；production 下网站需和 `site.domain` 一致 |
| `PAYMENT_PROVIDER` | `waffo`、`dodo`、`stripe`、`mock` | 是 | 新订单用哪个支付商。旧订单的退款和查单仍找原来的支付商。`mock` 只能在本地使用 |
| `WAFFO_ENVIRONMENT` | `test`、`prod` | 用 Waffo 时 | 决定 API 地址和验签公钥；webhook 里的 `mode` 和它不一致时拒收 |
| `WAFFO_PRODUCTS` | JSON，如 `{"starter":"PROD_xxx"}` | 用 Waffo 时 | 每个积分包和订阅套餐（`site.packages[].id`、`site.plans[].id`）对应的商品 ID，缺任何一个都报错（关掉订阅开关时不检查套餐，但已有订阅续费还要用，别删）。`scripts/waffo-setup.ts` 可以生成 |
| `WAFFO_STORE_ID` | Waffo 的店铺 ID，如 `STO_xxx` | 用 Waffo 且开了订阅时 | 账单页“管理付款”的客户门户要用，空着时扣款失败的用户没法换卡。`scripts/waffo-setup.ts --write-env` 会一起写入 |
| `DODO_ENVIRONMENT` | `test`、`live` | 用 Dodo 时 | 决定 API 地址 |
| `DODO_PRODUCTS` | 同上 | 用 Dodo 时 | `scripts/dodo-setup.ts` 可以生成 |
| `STRIPE_ENVIRONMENT` | `test`、`live` | 用 Stripe 时 | webhook 里的 `livemode` 和它不一致时拒收；上线检查核对 `STRIPE_SECRET_KEY` 的前缀（`sk_test_` / `sk_live_`） |
| `STRIPE_PRODUCTS` | JSON，值是 Price ID，如 `{"starter":"price_xxx"}` | 用 Stripe 时 | 积分包用一次性价格，订阅套餐用 recurring 价格。`scripts/stripe-setup.ts` 可以生成 |
| `VIDEO_PROVIDER` | `fal`、`yir`、`nanoapi`、`mock` | 是 | 模型和单价在 `site.video` 里配置，yir 的配置在 `site.video.yir`，NanoAPI 的在 `site.video.nanoapi` |
| `MODERATION_PROVIDER` | `openai`、`none`、`mock` | 是 | 上传图片的审核方式。`none` 不审核，检查时给出警告 |
| `GOOGLE_CLIENT_ID` | OAuth Client ID | 是 | 站点只有 Google 登录，留空就没人能登录 |
| `UMAMI_ORIGIN` | 不带路径的 https 地址，如 `https://umami.example.com` | 否 | Umami 实例地址，留空则不代理。只在 Worker 端使用（`/s/script.js`、`/s/api/send` 同域代理），不进前端，页面源码里看不到实例域名；格式不对时检查给出警告。实例要带 GeoLite2 数据库（Vercel 上部署时设 `BUILD_GEO=1` 再重新部署）：代理把访客 IP 放进 `payload.ip`，Umami 据此查国家，没有数据库会返回 500。只有 `APP_ENV=production` 才转发上报 |
| `TURNSTILE_SITE_KEY` | 站点密钥 | 否 | 留空则留言和举报表单不做人机校验，检查时给出警告 |
| `ADMIN_EMAILS` | 逗号分隔的邮箱 | 是 | 这些邮箱登录时自动成为管理员，同时接收举报、留言提醒和系统告警。从列表里删掉不会撤销管理员角色 |
| `EMAIL_FROM` | 发件地址 | 否 | 域名要先在 Cloudflare Email Service 完成 Onboard（配了 `RESEND_API_KEY` 时改为在 Resend 验证）。留空则不发信，后台“邮件”页记为 skipped |

## Secret

| 名称 | 什么时候需要 | 说明 |
| --- | --- | --- |
| `SESSION_SECRET` | 完整应用需要 | 用来签名交给视频服务商的图片地址和视频服务商回调 token，用 `openssl rand -hex 32` 生成。production 和 staging 下，少于 32 个字符或仍是 `.env.example` 里的示例值时，生成任务提交不出去，`/media/uploads/*` 返回 503 |
| `GOOGLE_CLIENT_SECRET` | 配了 `GOOGLE_CLIENT_ID` | |
| `WAFFO_MERCHANT_ID`、`WAFFO_PRIVATE_KEY` | `PAYMENT_PROVIDER=waffo` | 私钥支持 PKCS1 和 PKCS8，可以写成一行，换行用 `\n`。验签公钥已内置在代码里 |
| `DODO_API_KEY`、`DODO_WEBHOOK_SECRET` | `PAYMENT_PROVIDER=dodo` | API 密钥需要的权限见 README 的“第三方回调地址”；卖订阅还要 Subscriptions 读写和 Customers 写入，见 [subscriptions.md](subscriptions.md) |
| `STRIPE_SECRET_KEY`、`STRIPE_WEBHOOK_SECRET` | `PAYMENT_PROVIDER=stripe` | secret key（`sk_`）或受限 Key（`rk_`，权限见 [payments.md](payments.md) 的“Stripe”）；webhook 密钥是端点的 `whsec_...`。可选 secret，类型声明在 `src/env.d.ts` |
| `FAL_KEY` | `VIDEO_PROVIDER=fal` | |
| `YIR_API_KEY` | `VIDEO_PROVIDER=yir` | 可选 secret，类型声明在 `src/env.d.ts`。建议在 yir Console 给这个 Key 设月度额度，见 README 的“视频服务商” |
| `NANOAPI_API_KEY` | `VIDEO_PROVIDER=nanoapi` | 可选 secret，类型声明在 `src/env.d.ts`。NanoAPI 没有月度额度，余额用完提交会返回 402，见 README 的“视频服务商” |
| `OPENAI_API_KEY` | `MODERATION_PROVIDER=openai` | 可选 secret，类型声明在 `src/env.d.ts` |
| `TURNSTILE_SECRET_KEY` | 配了 `TURNSTILE_SITE_KEY` | 同上 |
| `PAYMENT_NOTIFY_WEBHOOK_URL` | 可选 | 每笔订单首次入账（含后台补单）时往聊天群发一条付款消息：金额、套餐、积分、来源和订单号。按域名识别：Telegram 填 `https://api.telegram.org/bot<token>/sendMessage?chat_id=<id>`；飞书 / Lark 填自定义机器人地址（不要开“签名校验”，可以用关键词“新付款”）；Discord 填频道 webhook；其他地址（如 Slack Incoming Webhook）发 `{"text": ...}`。发送失败只记日志，不影响入账。也会收到运维告警（健康检查、备份失败、视频服务商余额低于 10 美元；同一类告警每 6 小时最多一条），飞书关键词建议同时加“告警”。地址里带 token，所以放 secret。可选 secret，类型声明在 `src/env.d.ts` |
| `RESEND_API_KEY` | 可选 | 配了且 `EMAIL_FROM` 非空时，全部交易邮件改走 [Resend](https://resend.com/)（`POST /emails`），不再用 `send_email` binding；不配则行为不变。Workers Free 上 Email Service 只能发给 Cloudflare 里已验证的地址，Resend 免费档（每月 3000 封、每天 100 封）可以发给用户。发件域名要先在 Resend 的 Domains 验证，后台“测试连接”会注明走的是哪个渠道。可选 secret，类型声明在 `src/env.d.ts` |

切换支付商后，只要旧支付商还有订单可能退款或需要查单，就保留它的 secret。

### VPS 专用私有配置

PostgreSQL 支持以下分项。密码原样填写，由程序编码；包含空格或 `#` 时使用引号。主机只填域名或 IP，不含协议、认证或端口。

```dotenv
DATABASE_HOST=127.0.0.1
DATABASE_PORT=5432
DATABASE_NAME=app
DATABASE_USER=app
DATABASE_PASSWORD="replace-with-your-password"
DATABASE_SSLMODE=verify-full
```

主机、数据库名、用户名和密码必填，端口默认 `5432`。数据库名不使用 URL 保留字符，如 `/`、`#`、`%`，也不能为 `.` 或 `..`，避免路径规范化或驱动解析到错误数据库。`DATABASE_SSLMODE` 可选，支持 `disable`、`allow`、`prefer`、`require`、`verify-ca`、`verify-full`；按数据库服务要求选择，TLS 证书由驱动处理。

Redis 支持以下分项。主机必填，端口默认 `6379`，数据库编号默认 `0`，认证可选；编号为非负整数，实际范围由服务端决定。`REDIS_TLS=true` 使用加密连接，默认 `false`。

```dotenv
REDIS_HOST=127.0.0.1
REDIS_PORT=6379
REDIS_DB=0
REDIS_USER=
REDIS_PASSWORD=
REDIS_TLS=false
```

旧 `DATABASE_URL`、`REDIS_URL` 保留兼容，包括原有查询参数。每种服务只能选择 URL 或分项中的一种；迁移时删除旧值再填写分项。错误示范：保留旧 URL 又填写分项会报错，程序不会猜测应该连接哪个服务。分项在启动解析时转换为原有连接 URL，业务层接口不变。

数据库和 Redis 的分项及旧 URL、R2 访问凭据只交给 VPS 原生宿主。字段在 `.env.example` 登记，不加入 Workers vars 或公开构建配置；Cloudflare 密钥同步和 Worker 环境加载均跳过这些字段。原生解析器只校验数据，不建立连接。生产 VPS 的默认只读体检使用 `pnpm doctor:server`，见 [服务器检查](operations.md#生产-vps-环境检查)。

原生邮件使用 `EMAIL_FROM` 与 `RESEND_API_KEY`。没有 Resend 配置时按未配置渠道处理；原生进程不能借用 Workers 的 `send_email` binding。

## site.ts 中和上线有关的字段

- `domain`：正式域名，要和 `SITE_URL` 一致。production 下仍是占位值时 doctor 报错。
- `packages`：积分包。`id` 要在 `*_PRODUCTS` 里有对应的商品，页面上的价格要和支付商后台一致。
- `subscriptionsEnabled`、`plans`：订阅开关和套餐（`interval` 为 `month` 或 `year`，`credits` 是每月发放量）。套餐同样要在 `*_PRODUCTS` 里有商品；不卖订阅时把开关设为 `false`。用法见 [subscriptions.md](subscriptions.md)，入账规则见 [payments.md](payments.md) 的“订阅”。
- `video`：模型、源视频帧率和每视频秒的成本，用于估算毛利。
- `analytics`：Google tag、旧 GA4、Clarity、Cloudflare Web Analytics 和 Umami 配置。`googleTagId`、`ga4Id` 或 `clarityId` 任一项非空时启用地区同意和 Cookie 设置；归因 Cookie `vt_attr` 仅在统计同意有效时写入。Google tag 与旧 GA4 二选一；纯静态 Umami 同时填写 ID 与公开脚本地址。具体字段、加载范围及账号侧验收见[统计配置](operations.md#合规与内容安全)。
- `share.enabled`：成片公开分享页，默认开启。换脸、真人类站点风险高时设为 `false`，个人中心的分享按钮和 `/v/<id>` 页面都不出现。
- `seo.googleVerification`、`seo.bingVerification`、`seo.indexNowKey`：站长验证和 IndexNow。用 `new-site.mjs` 派生新站时会被清空。

## 仅脚本和测试使用的变量

| 名称 | 用在哪里 |
| --- | --- |
| `E2E_PORT` | `pnpm test:e2e`，dev server 端口，默认 3000 |
| `SMOKE_BASE_URL`、`SMOKE_EXPECT`、`SMOKE_ALLOW_MOCK` | `pnpm test:smoke`，见 README 的“部署后巡检” |
| `BRAND_NAME` | `scripts/generate-placeholder-media.ts`，占位素材上的品牌名 |

`scripts/waffo-setup.ts`、`scripts/dodo-setup.ts` 和 `scripts/stripe-setup.ts` 从 `.env` 或同名环境变量读取凭据，不会打印密钥。

## 新增变量

### 本地萌宠联播工作台

以下变量只在构建后的工作台或本地 CLI 读取，不进入静态页面或 Workers 配置（`sync-secrets` 自动排除）。工作台服务继续监听回环地址，可由配置好的 HTTPS 域名反代。

| 名称 | 用途 |
| --- | --- |
| `KIE_API_KEY` | 本地萌宠联播 CLI / 工作台通过 Kie.ai 生成主播镜头；优先 `magi-2/reference-to-video`（1080p），主模型明确失败时切换备用 `bytedance/seedance-2-5-flash` |
| `MENGCAST_KIE_FALLBACK_RESOLUTION` | 可选。Kie.ai 备用模型清晰度，默认 `480p`，可设为 `720p` |
| `VIDEO_GENERATION_API_KEY` | 本地萌宠联播 CLI / 工作台通过 H3 生成或恢复旧 H3 任务收据（未配置 `KIE_API_KEY` 时使用） |
| `MENGCAST_TEXT_API_BASE`、`MENGCAST_TEXT_MODEL` | 独立的 OpenAI 兼容采编服务地址和模型 |
| `MENGCAST_TEXT_API_KEY` | 独立采编密钥，和配音密钥分开使用 |
| `FISH_API_KEY` | 工作台配音密钥。设置后使用 Fish Audio |
| `MENGCAST_CAT_VOICE_ID`、`MENGCAST_DOG_VOICE_ID` | 可选。Fish Audio 的猫主播与狗主播音色编号。留空时使用内置固定的中文新闻女声与男声，避免每次请求随机切换音色 |
| `MENGCAST_TEXT_VISION` | 可选。验证独立采编接口支持图片输入后设为 `1`，允许用它分析视频关键帧。缺省只向显式声明支持视觉的备用接口发送关键帧 |
| `MENGCAST_TEXT_FALLBACKS` | 可选，按调用顺序排列的 JSON 数组，最多 3 项。每项私有配置包含 `apiBase`、`apiKey`、`model`；支持图片输入的备用可以加 `vision: true`。只供工作台服务端使用 |
| `SEARCH_PROVIDER` | 全网素材补查服务。可填 `scrappa` 或 `brave`，缺省使用 Brave |
| `SEARCH_API_KEY` | 所选搜索服务的密钥 |
| `BRAVE_SEARCH_API_KEY` | 可选。Scrappa 搜索失败时的 Brave 备用密钥，或在 `SEARCH_PROVIDER=brave` 时使用 |
| `MENGCAST_CHROME_PATH` | 可选。覆盖新闻图卡离线渲染所使用的 Chrome / Chromium 可执行文件路径 |
| `MENGCAST_WORKBENCH_DIR` | 可选。独立验收实例的工作目录，默认 `.local/mengcast-workbench/` |
| `MENGCAST_WORKBENCH_USERNAME` | 可选。工作台唯一管理员的用户名，缺省为 `admin` |
| `MENGCAST_WORKBENCH_PASSWORD_HASH` | 必填。管理员密码的 scrypt 散列，只配置在工作台服务端 |
| `MENGCAST_WORKBENCH_ORIGIN` | 可选。公开反代的完整 HTTPS 来源，例如 `https://studio.example.com`。服务直接在回环使用时可留空 |
| `MENGCAST_WORKBENCH_RELEASE` | 可选。工作台发布标识，用于将诊断记录与部署的构建对应。发布时使用构建摘要 |

具体启动与设置步骤见[制作 CLI](mengcast-cli.md)。

### 环境配置检查

修改环境变量时先核对当前运行目标，不为未使用的部署方式补建配置。新增变量按以下清单处理：

1. Workers 使用的非密钥变量登记在 `wrangler.backend.jsonc` 的 `vars`。仓库保留 `wrangler.staging.jsonc` 时，两份 vars 的键必须一致，`tests/unit/staging.test.ts` 会检查；派生项目已删除预发配置时无需恢复。
2. 如果是 secret，加进 `.env.example`。`scripts/sync-secrets.ts` 会拒绝没登记的键，站点同步模板时也靠它发现新增的密钥。
3. 运行 `pnpm cf:types`，重新生成 `worker-configuration.d.ts`。没写进 `.env` 的可选 secret，在 `src/env.d.ts` 里手动补上类型。
4. 在 `src/server/config-health.ts` 里加上线检查规则，按实际配置风险在 `tests/unit/config-health.test.ts` 里补充用例。
5. 更新本文件。
6. 如果本地与生产需要不同值，更新 `vite.config.ts` 的 `LOCAL_DEV_VARS`。

## 开发开关与上线检查

`isProduction(env)` 在 `APP_ENV` 为 `production` 或 `staging` 时必须拒绝 mock 服务商、开发登录和 `/api/dev/*`。新增开发或 mock 端点第一行调用 `isLocalDevRequest`，并在 `tests/smoke/production.spec.ts` 的 404 列表登记；浏览器专项仍按 [测试指南](testing.md) 的授权范围执行。

`src/server/config-health.ts` 不能有 import，`scripts/doctor.ts` 用 Node 直接加载它。密钥只检查是否存在及强度，不把值放进日志、接口响应或错误信息。
