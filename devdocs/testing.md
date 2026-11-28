# 测试与检查

上游功能迁移新增两库争议、手机领取、成片拒绝退款与真实路由专项，入口及外部服务证据边界见 [扩展功能验证](upstream-features.md#迁移与验证)。

## 基础检查

默认回归只包含 lint、类型检查、单元测试和构建，不运行浏览器。Playwright e2e、smoke 和支付 sandbox 仅在用户明确要求或任务明确包含相应专项验收时单独执行，不因页面、API 或支付代码改动自动追加。健康接口和受影响页面仍可通过 HTTP 请求检查。

```bash
pnpm lint && pnpm check && pnpm test
pnpm build
```

| 命令 | 检查内容 |
| --- | --- |
| `pnpm lint` | ESLint 检查维护的 JS、TS、TSX 源码和脚本，排除生成文件与工件。 |
| `pnpm check` | 严格类型检查与未使用声明检查，不生成文件。`typecheck` 是兼容入口。 |
| `pnpm test` | Vitest 业务测试，包括 SQLite 账务、支付事件、配置与安全分支。 |
| `pnpm build` | 构建默认纯静态站，无需 `.env` 或后端资源。 |
| `pnpm build:full` | 构建完整前后端；显式提供不同的网站/API地址，省略目标选 Workers。 |

ESLint 的范围与例外见 `eslint.config.ts`。例外用于保留已有实现的明确用途，例如重定向校验中的控制字符、异常日志中的密钥脱敏。hooks 插件用于识别现有指令，当前未启用 hooks 行为检查。

纯文档改动检查本地路径、Markdown 链接、脚本名称和中英文信息一致性；修改依赖、脚本、CI 或工具配置时仍运行基础检查和构建。

共用测试需兼容模板和派生站点。创建项目测试在隔离目录自行生成待删除的预发文件，不要求仓库存在 `wrangler.staging.jsonc`；默认风格键取当前站点配置。SEO 编译测试按域名字段定位替换，分别检查占位域名和真实域名，不依赖 `example.com` 原值。不要恢复站点已删除的配置或跳过用例来规避失败。

验证默认首页或缺省行为时，测试显式清空相应的 `siteUi.Home`、`homeAction`、`navigationLinks`、`footerLinks` 覆盖，结束后恢复原值。工具行为另行设定配置，避免默认模板通过、实际工具站失败。带查询参数和锚点的链接通过真实 Router 核对目标预加载；仅把 `Link` 模拟为 `<a>` 无法覆盖路径匹配。

仓库提供的 GitHub CI 在基础检查后运行默认静态构建，再依次运行 Workers 和 VPS 完整构建。两次完整构建使用 `pnpm build:full`，使用不同的网站/API测试地址；VPS 构建覆盖动态分享、原生 API 和任务进程，无需启动 PostgreSQL 或 Redis。工作流只有被托管平台启用后才执行；其它平台应配置等价检查，本地构建成功不能代替远端执行记录。

## 按改动选择验证

| 改动 | 追加验证 |
| --- | --- |
| 页面、API、支付流程 | 按实际风险补充非浏览器专项；明确要求浏览器验收时再初始化数据并运行 Playwright e2e |
| 支付商、下单、回跳、查单 | 明确要求 sandbox 验收且有相应 test 凭据时运行 |
| 文案、公开路由、SEO | 对运行中的站点执行 `seo:check`；完整宿主追加 `--full`，自定义首页追加 `--custom-home`；默认视频页仍核对原 JSON-LD 类型 |
| 部署后 | 先用 HTTP 检查健康与页面；明确要求浏览器 smoke 时执行，预发注明 `SMOKE_EXPECT=staging` |

## 原生数据库集成

账务、生成和账户适配使用 `tests/integration/` 的真实 D1 SQLite 批次及独立 PostgreSQL/Redis。`pnpm test` 不包含这组测试。先准备独立依赖，再将 `TEST_DATABASE_URL`、`TEST_REDIS_URL` 从受限连接配置注入测试进程；目标必须满足 [集成配置](../vitest.integration.config.ts) 的白名单。

```bash
# 两个 TEST 环境变量已由运行环境注入；命令和日志不包含连接串。
pnpm exec vitest run --config vitest.integration.config.ts --maxWorkers=1 --testTimeout=30000
```

本机全量验证使用单 worker 控制文件并发。真实构建、进程启动和故障恢复用例需要较长等待，显式使用 30 秒单项上限。保留首次失败日志，先区分行为失败和环境超时；不得只增加超时来隐藏持续挂起。测试数量和本轮结果以任务验收记录为准。

原生适配通过只证明实际数据库合同。完整 Workers/VPS HTTP、浏览器、队列恢复和外部服务仍分别验收，见环境验收（本地记录：`../.rope/issues/static-frontend-vps-api/e2e.md`）。

## 编译进程故障回归（按需）

`tests/faults/` 保存真实进程崩溃与 Redis AOF 恢复回归，不属于默认 `pnpm test` 或集成套件。实验只连接批准的独立 PostgreSQL，在随机 schema 中运行；Redis 由实验新建在随机 loopback 端口，只关闭本次拥有的进程，不停止既有 Redis。S3 与 Fal 使用本机合成协议端点，不调用真实收费服务，也不代表真实 R2 验收。

运行前完成以下准备：

1. 使用项目要求的 Node 和 pnpm 安装锁定依赖。系统 `PATH` 中需要 `redis-server`（Redis 7 或兼容版本）；原生宿主的备份工具沿用 PostgreSQL 16 的 `pg_dump` 安装路径。
2. 准备上述批准的独立 PostgreSQL，并授予测试角色创建和删除自身 schema 的权限。
3. 由运行环境注入 `TEST_DATABASE_URL` 与 `TEST_REDIS_URL`。两者仍按 `vitest.integration.config.ts` 校验；Redis 环境值仅用于既有目标配置校验，故障实验实际使用自己启动的 Redis。不要把连接串写进命令或日志。
4. 在仓库根目录执行 `DEPLOY_TARGET=vps SITE_URL=http://127.0.0.1:3000 API_URL=http://127.0.0.1:8788 pnpm build:full`，确认 `dist/native-api/main.mjs` 和 `dist/native-task/main.mjs` 存在。实验期间冻结源码及这些产物，不与其它构建或浏览器套件并发。

```bash
# 无开关只报告两个跳过，不创建测试资源。
pnpm exec vitest run -c vitest.faults.config.ts

# 三个精确窗口：提交事务后入队前、远端响应后收据提交前、任务号提交后轮询入队前。
RUN_ISOLATED_E3=1 pnpm exec vitest run -c vitest.faults.config.ts

# API/消费者分别停止，以及独占 Redis 正常关闭、AOF 载回和消费恢复。
RUN_ISOLATED_E8=1 pnpm exec vitest run -c vitest.faults.config.ts
```

逐条串行执行。E3 保留真实五分钟准入恢复，通常需 5～8 分钟，单项上限 15 分钟；不通过改时间戳、手工补种消息或缩短生产规则冒称自动恢复。未知付费结果的重复消息只验证不再次付费，不声称能自动找回远端任务号。E8 单项上限 3 分钟；正常关闭会刷 AOF，因此只证明 stop/start 恢复，不证明 `everysec` 在任意断电时零丢失。

每次实验在 `.tmp/faults/` 新建目录，保存产物哈希、观察记录、进程日志和权限受限的临时宿主配置；`*-latest.json` 指向最近一次运行。结果必须同时检查测试退出状态和清理结果。不要提交临时配置、连接信息或实验工件。实验首次失败时保留目录，先排查实际断言及子进程日志，不直接延长等待时间。

## 真实 Workers 运行时支撑

```bash
SITE_URL=http://127.0.0.1:3000 API_URL=http://127.0.0.1:8788 pnpm build:full
pnpm test:workers
```

独立专项加载显式完整 Worker 构建，使用 Wrangler 的临时运行时、随机本机端口和原生 D1/R2 bindings。缺少构建时明确失败；不会使用预览实例的持久数据。测试用公开登记键覆盖外发凭据，不读取或输出本机密钥值。现有单元和原生数据库套件不依赖这一步构建。

专项验证迁移、健康接口、存储隔离和现有 scheduled 的正常与失败状态。独立配置允许每项 30 秒完成真实启动及迁移。scheduled 返回的 Promise 完成不代表成功，必须检查 outcome 和持久状态。当前 Wrangler 结构日志未暴露未捕获的 waitUntil 异常，不能将空日志视为无故障。专项还验证默认 scheduled 的下架恢复、旧维护故障隔离、缺举报历史和重放幂等。另有上传保留期原生认领兼容测试：当前 Node 适配器直接调用真实 D1 绑定，检查跨语句计数、批次回滚与恢复，并确认 R2 对象保持。默认 Cron 接线由单独的 Workers 专项验证；适配合同不能代替调度入口测试。这些本机专项不证明外部对象存储、真实发信或公网 VPS 切换。

## 浏览器验收

完整双环境夹具通过锁定的开发依赖 `tsx` 执行 TypeScript 启动脚本，不依赖全局安装。

```bash
pnpm exec playwright install --with-deps chromium
pnpm seed:local
E2E_PORT=3200 pnpm test:e2e
```

端口默认 3000。Playwright 自动启动本地服务，也会复用选定端口已运行的服务；先核对端口属于当前项目，避免误测其他网站。一次只跑一套 e2e，运行时不改 `src/`。

工件位于 `.tmp/video-template-e2e/`：`report/` 为 HTML 报告，`results.json` 为机器可读结果，`test-results/` 保存截图和 trace。每次运行会清空相关输出，禁止并发互删。

验收范围与已知缺口以 [e2e 验收目录](../tests/e2e/CATALOG.md) 为准。用例新增、改名、删除时同步目录；失去覆盖的风险写进“未覆盖”表。`tests/unit/catalog.test.ts` 核对目录与用例。

## 专项检查

```bash
# 需要先启动站点；端口与实际服务保持一致。
pnpm seo:check --base http://127.0.0.1:3200

# 需要 .env 中的 test 凭据；只选择一家，且不能复用已运行的 mock 服务。
SANDBOX_PROVIDER=dodo E2E_PORT=3200 pnpm test:sandbox

# 部署后的只读巡检。
SMOKE_BASE_URL=https://<domain> pnpm test:smoke
```

Sandbox 还支持 `waffo` 和 `stripe`，前提、webhook 模式与测试卡见 [支付文档](payments.md)。没有凭据时明确说明未运行，不把 mock 结果当成真实支付验证。

## 验证静态网站和原生API双来源

设置与原生集成测试相同的 `TEST_DATABASE_URL`、`TEST_REDIS_URL`，先运行 `pnpm seed:local`，再运行 `pnpm test:e2e:native`。专项创建独立PG schema、Redis命名空间和本机SDK对象端点；用预留的两个公开来源重新构建静态与分享产物，启动真实原生API和有限网站。它不使用默认Wrangler全局setup，也不连接预览数据库。

当前覆盖中文公开页、真实订单深路径刷新、跨域凭据、首次会话503原页重试、有限404及付款query脱敏。不要把本机SDK对象端点通过写成真实R2或外部支付联调通过。默认 `pnpm test:e2e` 不包含此独立专项；同一时间仍只运行一套浏览器验收。工件在 `.tmp/static-native-browser/`。

双来源浏览器验收同时检查静态网站和原生 API：实际登录Cookie、成片播放下载、跨来源凭据截帧、后端存储的JPEG字节及前端诊断。S3使用独立本机协议端点，不当作外部R2验收。构建完整模式前端和原生浏览器夹具均写 `dist/frontend/client`，必须串行，不能仅以源码冻结代替产物隔离。

双来源归因专项覆盖客户端同意与撤回、精确预检、真实双库订单归因和 OAuth 注册。静态浏览器用例验证真实页面提交表单及实际 PostgreSQL 订单；只隔离外部 Google SDK 和导航页面，不代表真实 Google 账号联调。两个本地来源使用不同端口；Cookie 不共享的语义另由显式请求字段优先级和陈旧 Cookie 合同测试验证。


## 检查共用代码的依赖边界

运行 `pnpm exec vitest run tests/unit/architecture-boundaries.test.ts`。检查递归解析共用业务、HTTP 工厂与浏览器入口，覆盖普通 import、re-export、动态 import 和类型引用。共用层不能读取平台绑定或导入驱动 SDK；新增路由自动进入检查。原生 HTTP 组装不能导入 Workers 上下文，手写源码必须少于 500 行。

这组检查证明结构边界，不证明业务行为。变更适配器后按实际风险运行真实数据库、Workers 和 HTTP 专项；浏览器验收仍按需单独执行。只把每次实际执行的套件登记为重跑；跨阶段复用结果时记录来源及适用范围。

### 复用完整业务目录验证原生模式

配置隔离的 `TEST_DATABASE_URL` 和 `TEST_REDIS_URL`，运行 `E2E_PORT=39176 pnpm test:e2e:native:full`。测试使用网站端口及其下一个 API 端口；两者必须空闲。它复用默认业务 spec，保留单 worker 和零重试。不能与其它浏览器、构建或源码修改并发。

运行器新建 PostgreSQL schema、Redis 随机 project、本机 S3 HTTP 端点和合成凭据邮件端点。它复用原生初始化上传模板，再启动完整 API、独立任务宿主和新构建的网站。邮件经过生产 mailer 的真实 HTTP 编码和发件箱逻辑，但不证明外部 Resend 送达。

旧业务用例的 Node 控制请求通过测试专用有限代理访问真实 API；Cookie、Origin 和请求体保留，鉴权和数据库写入仍由 API 执行。带 `sec-fetch-mode` 的浏览器请求不使用代理，错误的相对 API 路径仍返回网站 404。独立的 `pnpm test:e2e:native` 专项继续验证没有控制代理的有限网站。不要用完整入口代替它。

静态安全头检查实际 HTML 中每个可执行 inline 脚本的 SHA-256；动态 Workers 页面检查每请求 nonce。两者都保留注入脚本的反向对照。邀请用例严格检查网站到固定 API、再回固定网站的两跳及 API Cookie。

两个完整入口共用宿主生命周期管理。退出后查看 `.tmp/native-full-browser/server-observation.json` 或 `.tmp/workers-full-browser/server-observation.json`：正常运行后应记录 `phase: running-closed` 和 `cleanup: passed`。启动取消、宿主失败和关闭失败有独立回归；失败不能被随后到达的退出信号改成成功。Workers 入口通过独占子进程的 IPC 请求关闭，避开 SDK 同步信号退出对异步清理的截断；必须同时收到实际关闭完成记录和子进程正常退出。宿主先排空，再删除本次随机 Redis project 的键并关闭 schema、对象及邮件端点；不执行共享 Redis 清空。协议端点不能代替真实 R2 或外部邮件验收。

完整静态 Workers 业务入口为 `E2E_PORT=39180 pnpm test:e2e:workers:full`；独立双来源专项为 `pnpm test:e2e:workers`。两者使用实际 workerd、D1、R2、KV 和 Queues。固定回环端口桥完整传递原请求给 Worker；不模拟业务结果。网站浏览器请求仍由静态 Worker 处理，只有 Node 控制请求可进入测试代理。Wrangler 测试宿主出站通过同一合成本机邮件协议端点；不使用真实服务凭据。

端口预留收到 TCP 探针即断开，释放预留不能等待活连接。完整入口在启动资源前注册退出信号，取消构建并等待独占资源清理；`native-browser-startup-shutdown.test.ts` 用真实子进程和 PostgreSQL schema 检查取消结果。

本轮回归：`provider-deadline.test.ts` 验证 API 与下载预算、慢正文及取消；`native-task-startup.test.ts` 验证 Redis 连接后就绪前取消；`video-job-diagnostics.test.ts` 验证失败上下文和原始异常。实际双库的 `single-poll-providers.test.ts` 与 `postgres-single-jobs.test.ts` 分别锁定后续和首次渠道轮询间隔。
