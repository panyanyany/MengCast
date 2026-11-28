# ROADMAP

## 萌宠联播产品方向

萌宠联播（MengCast.com）计划作为开源的新闻节目制作工具，采集网上的资讯和媒体素材，制作由一只猫和一只狗共同主持的新闻联播。节目采用正式的新闻演播室风格。猫主播、狗主播和演播室背景均可更换。

计划使用 [TrendRadar](https://github.com/sansan0/TrendRadar) 发现资讯，用文本大模型整理资讯和编写播报稿，用图片大模型制作主播与演播室素材，用 [MiniMax H3](https://github.com/MiniMax-AI/MiniMax-H3) 生成播报镜头。

当前仓库已初始化空白静态站。首集主题、节目时长、资讯与媒体来源，以及具体的文本和图片模型待定。

节目功能和流程规划依据[新闻采编与视频制作知识底座](devdocs/editorial-production.md)。

本地 CLI 和工作台共享生成前的默认配音语速、逐段生成和合成节目。本地网页工作台接入 RSS 选题、自定义主题采集、栏目信源与事件补查、串联单溯源、最多两条新闻的声画规划、全网素材补查（Scrappa 或 Brave）、Kie.ai（含备用切换）与 H3 主播视频生成、隔离的 2D HTML/SVG 动态信息图渲染（兼容旧 Three.js 模块）、防串台主播镜头共享缓存及设置页清理、逐段重生成、整期网页播放和后台诊断日志。通过 PM2 启动构建产物。见 [制作 CLI](devdocs/mengcast-cli.md)。

工作台提供中英文界面、节目串联单和声画对照稿。主播预览补齐台标、新闻标题条和栏目日期。统一工作台通过单管理员登录访问，内置三期示例和预制成片。

工作台支持通过服务端密钥启用 Fish Audio 配音，语速在合成时应用，猫和狗可分别设置音色。

工作台支持独立节目草稿链接与节目历史。逐段预览按播出顺序显示选用的素材，采集后可在后台准备可播放的简版动画。

草稿运行诊断记录采集、编排、取材和保存过程，区分供应商重试、业务校验失败和局部结果保留。草稿页显示摘要与运行编号，后台可通过草稿地址查询时间线。

手机端草稿首屏集中显示节目、进度和可用操作。画面任务、现有素材判断、补材、终稿编排和审核分次请求。背景素材不抵扣关键画面缺口。

工作台代码已纳入画面需求、补材与选用记录，支持原文图卡、视频时间码和 X 公开取材。已实测 Scrappa 原帖、线程和分页回复，以及当前采编模型的关键帧分析（本地记录：`.rope/research/editorial-capabilities.md`）。

## ShrimpReel 模板记录

2026-11-22：补齐 S3 合并失败后的分段清理与 PostgreSQL 任务、备份错误脱敏。Umami 首屏也移除 URL 片段，经营报表漏斗按各步骤实际分母显示标签。

2026-11-22：VPS 对象流按段上传并在超时后取消请求，PostgreSQL 运行日志区分取连接与查询失败。经营报表增加交易概览并注明 CSV 时间口径，Umami 上报适用于公开与私有页面，页面地址排除 URL 片段。

原生 VPS 支持 `pnpm nginx:generate`，从完整构建产物、公开地址和 API 宿主监听生成 HTTP 配置。PM2 入口限制继承的环境变量，Node 从 `.env` 读取应用配置。见 [VPS 预览指南](devdocs/vps-preview.md#配置静态主站与独立-api-域名)。
2026-11-15：`doctor:server --online` 增加 R2 只读列举；显式 `--r2-write-test` 验证唯一临时对象写入、读回核对与删除，清理失败单独报告。

2026-11-15：原生 VPS 新增只读 `doctor:server`（默认离线，显式 `--online` 检查 API 依赖）；支持 PostgreSQL/Redis 分项连接配置，兼容旧 URL，拒绝同服务混填，并阻止原生字段进入 Worker 密钥同步。

## 静态单工具站接入（本地实施，2026-11-14）

每站可在 `src/content/site-ui.tsx` 提供一个工具首页及可选导航页脚；文案和 SEO 数据保持独立。公开首页、文章和政策页共用站点外壳，保留双语、条件 Cookie 设置与完整模式状态提示。站点链接按语言和现有页面范围解析；未配置组件时保留默认页面，组件损坏时明确报错。接入方法见[开发说明](devdocs/development.md#使用独立的浏览器工具首页)。第三方静态脚本仍需保留来源和许可证。

最小示例用于验证页面装配，不包含图片压缩或文档处理算法。本轮不拆分后端、不改统计策略。原实施的独立审查及 Workers 完整构建通过，自定义首页异常的真实构建负例已验证为失败并保留原堆栈。

维护性复审后的修复已完成：共用测试隔离站点覆盖配置，页脚完整地址按 Router 约定解析，登录测试注释与纯文案边界一致。SEO 检查新增 `--custom-home`，自定义首页可自选 JSON-LD 类型，默认视频、文章及通用检查保留；完整宿主独立使用 `--full`。本轮 lint、类型检查、180 文件 1518 项单元测试、派生工具站 86 项专项及默认静态、legacy 预览构建通过。重启本地完整预览后，健康与双语页面通过；静态页面范围通过，SEO 静态 12 页及完整 20 页均为 0 error，分别保留 5、2 条提示。未运行浏览器或真实外部业务，未发布线上版本。

后续规划：让纯静态站按业务需要分别接入用户、任务、支付等能力，并尽量复用既有系统。能力开关、依赖边界及启用条件尚未设计和实施；当前完整模式仍启动整套后端。

2026-11-06：移除仓库内的 README 宣传媒体和模板生成源视频；`seed/templates/` 仅保留目录，完整生成前需自行放入已授权素材。`.rope/` 保留本地文件，停止 Git 跟踪。已有 Git 历史不改写。

已修复手机传图与生成忙碌状态的交叉，以及退出草稿清理的身份边界；本地清理不再阻塞生成或退出状态更新。lint、类型检查、174文件1423项单元测试及默认静态构建通过；浏览器未执行。

## 外部上游功能迁移（2026-11-04，本地实施与默认验收完成）

已在隔离同步分支适配至bbe93e0的16项提交，保留默认静态及Workers/VPS架构。文章、主题统计、草稿手机传图、同意签名、输出处理和支付风险实现见 [扩展功能](devdocs/upstream-features.md)。已通过lint、类型检查、171文件1410项单元测试、静态及双目标完整构建、双库及成片专项；本项目预览已迁移并重启，14项HTTP检查通过。浏览器与真实外部服务未验收；未提交、未合回dev，未发布。

本轮维护性修复MAINT-UP-001—007已完成：后处理前记录实际成本、配乐合计输入预算16MiB、单项清理错误隔离、审核及验证诊断、VPS多帧单次下载、PG专用SQL边界。lint/check及172文件1415单元、70项隔离集成、静态和双目标完整构建通过。文章默认展示保持不变，浏览器未执行。

## 默认静态网站与可选完整应用（本地实施与验收完成，2026-11-04）

默认 `dev`、`build`、`preview`、`deploy` 使用纯静态模式，无需 `.env`、数据库或后端密钥。完整应用使用 `dev:full`、`build:full`，由 `DEPLOY_TARGET` 选择 Workers 或 VPS。根 `wrangler.jsonc` 发布 Assets，后端绑定保留在 `wrangler.backend.jsonc`；`deploy:backend` 显式发布后端。

共用页面按集中配置决定可用范围。静态站保留介绍、示例、指南、文章和政策页，后端功能不显示，受限路径返回404。开发 VPS 新站默认提供禁止收录的静态 HTTPS 预览；公开 Umami 地址与网站 ID 成对配置。

已通过lint、类型检查、164个文件1344项单元测试、静态与Workers/VPS完整构建。真实静态dev/preview、404及安全头、隔离创建和Git合并，以及普通/CI下Wrangler自动构建dry-run均通过。本项目既有预览已重启并通过12项健康与页面检查；未运行浏览器或线上部署。范围与验收入口见 .rope/issues/default-static-site/prd.md（本地记录：`.rope/issues/default-static-site/prd.md`） 和 验收清单（本地记录：`.rope/issues/default-static-site/e2e.md`）。

## 单命令创建站点（本地实施与验收完成，2026-10-31）

创建器将模板的 `origin` 设置为新站的 `upstream`，不继承模板自身的外部上游；缺少 `origin` 时明确报错，已有站点的远端冲突保护保持不变。

新增 `pnpm create-project <域名> "<品牌>"`，从本地已提交 HEAD 创建同级项目并配置站点，保留共同历史和 `upstream`。品牌原样保留，关键词可覆盖；`--force` 支持保留 Git、私有配置和独有文件的覆盖。无关历史和远端冲突在写入前拒绝。旧 `new-site` 入口兼容，不自动安装、提交、推送或部署。

已通过 lint、类型检查及151个文件1281项测试，模板与完整生成项目构建、真实后续模板合并及覆盖失败保护验收均通过。本地服务已重启，健康接口及首页、中文页和后台正常；未提交、推送或部署。最终证据见 .rope/issues/create-project/verify.md（本地记录：`.rope/issues/create-project/verify.md`），使用方法见 [定制热词站](devdocs/development.md#定制热词站)。

2026-10-31 补充：创建链路已修复资源 ID 重置依赖排版、全局替换误改、清理失败不可见及错误诊断不足，并收敛配置参数边界。最终151文件1286项测试、构建、完整生成项目类型检查和本地预览健康检查通过；详见 可维护性修复记录（本地记录：`.rope/issues/create-project/maintainability-fixes.md`）。

2026-11-05 补充：创建器在目标 `.env` 缺少 `SESSION_SECRET` 时自动生成独立的32字节随机密钥，权限为600；覆盖保留已有值，不继承来源密钥或输出密钥；完成后提示生成或保留状态。权限600仅适用于新建或补写的环境文件，未修改的文件保留原权限。`.env.example` 补齐 Google 登录的 Client ID，并说明与 Client Secret 的配置位置。

2026-10-31 补充：使用不入库的 `.env` 声明 `HOST_KIND`，agent 先识别主机上下文；创建器仅白名单继承该字段，保留目标已有声明和其它私有内容。151文件1289项测试、构建及既有站点受控覆盖验证通过，详见 主机身份记录（本地记录：`.rope/issues/create-project/host-kind.md`）。

## 维护脚本统一为 TypeScript（2026-10-31）

手写 Node 脚本、测试子进程和后处理容器入口统一使用 `.ts`，原 `.d.mts` 的公开类型合入实现，调用路径、镜像和开发文档同步更新。Node.js 24 直接运行可擦除类型语法，ESLint 配置使用 `.ts` 与 jiti。PM2 配置入口继续使用 `.cjs`，构建生成的 `.mjs` 保留。默认回归不运行浏览器。

验证：lint、类型检查、154 个文件的 1297 项单元测试、4 项相关进程集成测试及 Workers/兼容预览构建通过；支付配置脚本只读预览、后处理入口健康与六组转码参数对比通过。本项目预览已切换到 `.ts` 入口，本地健康接口、首页、中文页、后台页与公网健康接口均返回 HTTP 200，未运行浏览器。

2026-10-31 可维护性补充：TS-M01/04 统一默认非浏览器回归指引、ESLint 配置路径与 Node 24 说明；TS-M02 修复 Waffo 缺值店铺参数的 TypeError；TS-M03 直接复用同步计划的配置规则、缩小导出范围并删除闲置函数。真实 CLI 负例与隔离执行用例已先复现再通过。最终 lint、类型检查、155 文件 1299 项单元测试、Workers 和兼容预览构建通过；仅重启本项目预览，本地健康接口、首页、中文页、后台页及公网健康接口均返回 HTTP 200，未运行浏览器。

## 实例环境统一（2026-10-31）

每个实例统一使用 `.env` / `.env.example`，保持个人小项目快速开发、约定优先的基调。开发规范已明确：Agent 只读 `HOST_KIND` 属于操作约定，不增加专门的执行程序或测试。默认回归不包含浏览器；浏览器 e2e、smoke 和支付 sandbox 按明确任务单独执行。

本轮修复 ENV-M01 至 ENV-M04：Node 统一解析与合并环境值，Vite 开发及 Wrangler SDK 本地入口接收内存配置；密钥绑定展示覆盖长值截断和转义。初始化文档先判断文件是否存在，并明确不同实例的密钥来源。密钥同步复用 Node 解析并保留无值诊断，三个支付工具共用单字段写回，保留其他配置、注释和换行，拒绝重复声明。当前用法见[环境文档](devdocs/env.md)和[运行维护](devdocs/operations.md)。

验证：lint、类型检查、154 个文件的 1297 项单元测试、Workers 构建及兼容预览构建通过。本项目预览已切换到统一入口，本地健康接口、首页、中文页、后台页及公网健康接口均返回 HTTP 200。浏览器回归按用户要求中止，不作为本轮完整通过项。

## 可维护性调整（本地实施与验收完成，2026-10-30）

本轮收敛支付命令、平台装配与旧兼容入口，修正服务商协议、恢复结果、语言链接和进程期限。保留账务原子性与付费幂等；不增加统计缓存或通知可靠性基础设施。实施状态和实际验证见 `.rope/issues/static-frontend-vps-api/maintainability-review/change-plan.md`。

补充修复 MAINT-010：生成或付款后的普通余额刷新不再阻止成功退出；重新登录和账号切换仍隔离旧退出结果。MAINT-005 补齐下单、付款失败记录、备份及队列关闭的次生异常日志；MAINT-011 在仓库提供的 CI 中追加 VPS 完整构建。验证状态见同一实施记录。

2026-10-30 历史记录（现已改为显式 `build:full`、`dev:full`）：当时默认 `pnpm build` 接入完整双环境构建，网站与API地址须显式提供且不同；`build:legacy` 保留当前Wrangler预览。默认 `pnpm dev` 也已接入统一构建、初始化和前端/API/任务生命周期；原同源入口保留 `dev:legacy`。最终原生公网部署验收仍在实施。

## 开发工具与文档入口

实现与操作说明见 [开发流程](devdocs/development.md)。项目开发文档统一放入 `devdocs/`，外部参考资料放入 `references/`，本机和私有资料放入不入库的 `.local/`。VPS 预览的通用维护方法见 [VPS 预览指南](devdocs/vps-preview.md)。

后台配置检查使用 `pnpm run doctor`。Node.js 24 为推荐及已验证版本。依赖使用 pnpm，基础检查为 `pnpm lint && pnpm check && pnpm test`。文档写作规范采用 GOV.UK 的任务组织方法，并结合 ASD-STE100 的清晰表达原则。


## 双环境改造（进行中，2026-10-29）

当前阶段：双环境本地实现和验收已完成，包括浏览器、会话故障恢复、持久提交、双库到期清理和宿主生命周期。当前公网预览仍为 Wrangler。真实 R2、外部 OAuth/支付/生成联调及公网原生切换尚未完成，不能据此声明整体上线通过。证据与外部条件见 `.rope/issues/static-frontend-vps-api/verify.md`。

### 历史阶段记录

以下内容保留各阶段当时的进度和验证范围，不表示当前仍待实现；当前状态以上段及验收记录为准。

阶段记录：完整17组路由的独立 Node API 已提供构建及启动命令，真实进程验证了请求排空、重复终止信号及数据库故障退出。静态页面与动态分享已完成配对 TCP 验证；原生 API 已验证编译分享、配套资产及原生资格查询挂载。完整浏览器流程仍待验收。Fal 默认 Workers 和原生 PostgreSQL/BullMQ 轮询已接线；NanoAPI、Yir 单阶段持久提交及 Yir 视频独立提交、只读查询已通过专项。独立 Node 任务进程已提供构建/启动命令并通过实际消费、双 SIGTERM 排空及致命错误退出验证；Yir 两阶段原生具体服务、历史 provider 分派、定时恢复及 submit 死信恢复已通过专项。Workers 对应接线、完整浏览器验收和部署仍待交付，当前预览仍为 Wrangler。下方早期阶段记录按当时验收范围保留。

会话与查询状态已补首次错误、旧数据提示及身份代次隔离；页面接线与真实浏览器故障验证正在进行。服务商已返回成功后的保存和轮询入队故障不再将任务改回待提交，定时维护也不盲目重发未知提交。D1 到期计划原子收尾通过87项合同；PostgreSQL收尾、物理执行与恢复仍在实施。S3成熟SDK流适配已完成本机HTTP验证，条件范围响应和真实R2链路仍须验收。

成片到期原子认领已完成 D1/PostgreSQL 内部实现，先持久冻结待删双键再标记过期，重复调用及来源删除后保持原计划；损坏计划拒绝和原生约束失败整退。阶段通过683项单元、309项集成及19项真实Workers，预览重启健康正常。成片责任继承已完成两库内部实现及默认 Workers/R2 专项，来源指针清空仍沿冻结键清理且保留旧冲突。本阶段整组通过683项单元、364项集成、21项真实Workers及20项浏览器（1项单风格跳过），预览重启健康正常。另有4项真实 PostgreSQL 用例通过，覆盖同源双认领、同上传独立提交和账号注销双向提交。尚未接入默认到期维护，新增3项真实PostgreSQL验证已覆盖认领与捕获交错及实际注销后的无来源继承进展。分享及完成竞争、注销与捕获同时提交、到期计划自身的物理清理恢复仍待完成，见[架构说明](devdocs/architecture.md)。

分享与完成写回已加原生资格复核，晚到写入不能恢复下架或到期视频；同key合法并发完成保留成片，只有写回赢家通知。阶段检查通过：624项单元、90项双库专项、11项浏览器验收，1项多风格配置用例跳过；预览重启及健康检查通过，无新迁移。持久清理和对象对账仍在实施。

举报创建已接入双库存储、共用服务及独立 HTTP 入口，保持生成编号定位、本人邮箱回执和验证码顺序。阶段检查通过：624 项单元、50 项双库专项、8 项浏览器验收；预览重启及页面健康通过。下架与保留期并发恢复仍在实施。

上传现按审核、pending 预约、对象写入、ready 激活顺序处理；生成事务拒绝尚未激活的图片，不创建任务或扣费。阶段检查通过：624 项单元、93 项双库专项、11 项浏览器验收，1 项多风格配置用例跳过。本地预览已应用 0027 迁移，重启与健康检查通过；对象清理恢复和晚到写入回收仍在实施。

已完成原生 D1/PostgreSQL 账务、付款退款、订阅状态和补发，以及注册、注销、个人导出、兑换、后台账务和生成创建/失败退款适配。并发注册只赠送一次；注销的数据库变更与已有会话撤销共同提交，媒体失败边界见 [账号事务与导出](devdocs/architecture.md#账号事务与导出)。

生成创建会在事务内复核并发资格与扣费；入队失败调用原生退款，退款故障保留待补偿任务并上报原错，见[生成事务](devdocs/architecture.md#生成)。

已接入原生账单、邀请、兑换、订单查询、主动查单和下单路由；真实会话HTTP覆盖本人隔离、重复入账及失败分支。下单失败标记不能覆盖已付款回调，二次故障保留原始异常。运营设置已接入共享严格解析、双库原子保存审计及版本缓存；旧回填不覆盖新版本，后台原生HTTP已接线。后台用户读写已接原生双库能力；状态、封禁撤销会话和审计原子提交，角色变更在旧会话下一请求生效。后台订单查询、补单、查单与退款已接入原生能力；本地退款与审计共同提交，支付商退款保留外部请求与本地审计的独立失败边界。后台留言、支付事件和审计查询已接原生能力，留言状态与审计原子提交。后台兑换码管理与邀请统计已接原生双库能力；创建与首次停用审计失败全部回滚，兑换及邀请真实浏览器阶段验收通过。经营报表及订单CSV已接原生双库能力，来源归因和真实浏览器阶段验收通过。账号导出与注销、联系留言、访问计数及诊断HTTP已接原生能力；89项双库专项、17项浏览器用例及1项设置页导出注销补充验收通过。完整VPS入口、真实Redis及外部服务验证继续实施。

2026-10-27：业务通知和举报提醒已接原生双库查询及同组邮件能力；提醒阶段单调推进，入箱失败不推进，Cron提醒故障不阻断邮件维护。通知阶段624单元、65双库专项、9浏览器用例及本地预览重启健康通过；完整VPS与真实外部邮件继续单独验收。

健康告警与后台依赖探测已接完整原生能力和独立审计。624 项单元、71 项专项、9 项浏览器回归及本地预览重启健康通过；对象存储、缓存及外部协议仍有受控夹具边界，真实依赖继续单独验收。

完整 VPS API、队列、静态构建和部署接线仍在实施。原生适配测试通过不代表 VPS 已上线；当前交付记录和剩余验收见 .rope 任务（本地记录：`.rope/issues/static-frontend-vps-api/tasks.md`）及环境验收（本地记录：`.rope/issues/static-frontend-vps-api/e2e.md`）。

## 当前状态（2026-10-24）

本地全部可用。模板本身不部署上线（2026-10-20 决定），线上验证随第一个热词站进行。下文提到的 `.tmp/` 工件不入库，只在作者本机。

- 已验证：
  - 检查与构建：`npm run typecheck`；`npm test`（239 个单元测试）；`npm run build`。
  - e2e：`npm run test:e2e`（64 个用例全部通过，2026-10-24）。
  - SEO：`npm run seo:check`（20 个页面 0 error）。
  - 支付商 sandbox（2026-10-21，`SANDBOX_WEBHOOK=1`，经隧道收真实 webhook）：Dodo 付款、拒付、部分退款 3 个用例通过，订阅用例的首付、激活、积分和门户通过，取消续费因 test 密钥缺 Subscriptions 写入返回 403；Waffo 付款、拒付和订阅 3 个用例全部通过。
- 模板全面评审（2026-10-20）中不需要产品决策的 P0/P1 已在本地完成：
  - 工程：GitHub Actions CI（typecheck、单元测试、build，e2e 单独一个 job 并上传报告；Playwright 在 CI 重试 1 次）；README 改为 upstream remote 的多站升级流程。
  - SEO 与内链：文章改为可扩展集合（`site.articles`）；`/guides` 列表页进入导航和页脚；文章页有相关文章和可见面包屑，价格页面包屑与 BreadcrumbList 一致；FAQ、价格页、联系页链接到文章；语言切换改为可抓取的 `<a hreflang>`；sitemap `lastmod` 按页面取。
  - 性能：`public/_headers` 给 `/assets/*` 长缓存，`/demo/*`、`/og.png` 缓存 7 天；文案按语言拆包，首屏共享 i18n chunk 从 gzip 43.9 kB 降到约 27 kB，另加当前语言 9–10 kB。
  - 无障碍：文字用的强调色加深（`--accent-text`），标题层级、上传控件 label、Logo 可访问名称已修。
  - 运维与安全：告警与死信队列、前端错误上报、错误页只显示错误 ID、CSP（Report-Only）与 Permissions-Policy、后台服务商成本与毛利。
  - 合规：GA4 同意横幅、导出我的数据。
- P0 合规已在本地完成，工件在 `.tmp/template-gaps/`：
  - AI 标识：播放器角标、分享提示，下载文件名带视频 ID。
  - 数据保留：Cron 清理，个人中心显示“已过期”。
  - 举报下架：`/report` 加 `/admin/takedowns`，48 小时队列，按原图哈希删除全部副本并拉黑。
  - 上传审核：OpenAI omni-moderation 或 mock。
  - 联系和举报表单接入 Turnstile；支付结果页从地址栏去掉 `email`。
  - 说明见 README 的“合规与内容安全”。
- P1-9 交易邮件已在本地完成（Cloudflare Email Service，D1 发件箱去重、退避重试、后台邮件页），工件在 `.tmp/transactional-email/`。说明见 README 的“交易邮件”。随后加了可选的 Resend 发信渠道（`RESEND_API_KEY`，单元测试覆盖，未实测真实发信）。
  - 2026-10-27：补齐 D1/PostgreSQL 发件箱原生入箱、随机领取身份与条件写回；旧真实投递入口的过期结果覆盖问题已复现并修复，双库服务回归通过。补发与后台重试也已完成原生接线；完整单测624项、邮件双库专项126项和浏览器12项通过，本地预览应用0026后健康验证通过。尚未验证真实外部邮件投递。
- 监控告警已在本地完成：Cron 健康检查（生成失败率、死信、积压、支付回调、付款待核对、邮件），按 6 小时时间桶去重发给 `ADMIN_EMAILS`；死信队列由同一 Worker 消费，判失败并退积分。说明见 README 的“监控告警”。
- 新版 Google tag 空槽位已提供：`analytics.googleTagId` 与旧 `ga4Id` 二选一，非后台首屏直接输出异步脚本，不限制域名；加载前初始化地区同意和已保存选择，拒绝时也可能发送无 Cookie 信号，接受和撤回不重复加载；加载后自动事件由账号侧管理，真实收数需单独验收。
- GA4 同意横幅已在本地完成：Consent Mode v2 basic 模式，接受前不加载 gtag.js，撤回时删除 `_ga` 系列 Cookie；页脚可重新打开；隐私政策按统计配置自动调整。默认配置不启用 GA4（推荐 Cloudflare Web Analytics），浏览器流程用临时 `ga4Id` 验证过一次。说明见 README 的“合规与内容安全”。
- 可选的 Umami 统计已完成并在 christmasdanceai 上线（2026-10-26）：只有 production 上报，`/admin` 不上报；`analytics.umamiWebsiteId` 加 `UMAMI_ORIGIN`，Worker 同域代理 `/s/script.js` 和 `/s/api/send`（不转发 Cookie、只回传状态码 / body / Content-Type、5 秒超时 502），实例域名不进前端；隐私政策按配置调整，单元测试覆盖。说明见 README 的“统计与 Cookie”。
- CSP 与 Permissions-Policy 已在本地完成：页面下发 `Content-Security-Policy-Report-Only`，内联脚本用每次请求的 nonce，违规写 `[csp]` 日志。dev 与生产构建下公开页、生成流程、后台、GA4 同意后加载均为零违规。**仍是 Report-Only**，上线观察无误报后再改为强制执行。说明见 README 的“关键设计”。
- 开源前安全排查（2026-10-20）已在本地完成，报告在 `.tmp/security-audit/report.md`（只在作者本机，不入库）：
  - 已修复：
    - 登录后 `redirect` 的开放重定向，包括 `/\evil`、`/..//evil` 等写法；
    - 登录页 `?error=__proto__` 崩溃；
    - 5xx 的错误详情只返回给管理员；
    - production/staging 拒绝弱 `SESSION_SECRET`；
    - 开发登录和 mock 支付拒绝带 `X-Forwarded-For` 的请求，防止 ngrok 把 Host 改成 localhost 后绕过本机检查；
    - 新增 [SECURITY.md](SECURITY.md)；
    - CI checkout 不保留 Git 凭据。

    回归测试在 `tests/unit/security.test.ts`、`tests/e2e/sign-in.spec.ts` 和 `tests/e2e/attribution.spec.ts`。
  - 核实没有问题：
    - `npm audit` 0 个漏洞；
    - 会入库的文件里没有密钥和个人信息；
    - Google ID token 校验了签名、`iss`、`aud`、`exp` 和 `email_verified`；
    - 邮件模板转义了用户输入；
    - 后处理容器不经 shell 调用 ffmpeg，输入有大小上限。
- 订单与用户数据管理已在本地完成（2026-10-21），工件在 `.tmp/admin-data/`（只在作者本机）：
  - 用户侧：账单显示实付和退款，订单与积分流水分页加载；新增订单详情页 `/dashboard/orders/:id`，可打印，他人订单返回 404。
  - 后台：用户列表加付费、角色筛选和排序，详情页加累计付款、生成统计和审计；新增订单详情页（支付回调、积分、管理员操作、邮件合成时间线，可退款、补单）；订单和生成列表支持按支付商流水号、服务商请求 ID 搜索。
  - 后台列表连续切换筛选时，先发出的请求后返回会覆盖新结果，已改为只采用最后一次请求。
  - 迁移 `0007_admin_lookup.sql` 只加索引，部署前执行 `npm run db:migrate:remote`。
- 成片后处理的技术验证已在本地完成，代码在 `containers/postprocess/`（ffmpeg 烧录水印、c2patool 写 C2PA、封面和 3 秒预览）：
  - Windows 原生 42 项检查通过，包括篡改检测、特殊字符水印、并发 503 和未配置证书时拒绝。
  - 性能和成本：720p 10 秒约 3.2 CPU 秒；每 1000 个任务 $0.13–0.41。
  - 报告和工件在 `.tmp/postprocess/`（`report.md`）。
  - Docker 镜像没有构建过，因为本机 Docker 引擎缺 Virtual Machine Platform；Worker 侧尚未接入。
- workers.dev 预发配置保留但不使用（模板不上线），没有创建资源：
  - 配置文件 `wrangler.staging.jsonc`，用 `APP_ENV=staging` 运行，用法见 README 的“模板预发”。
  - `vite build --mode staging` 加 `wrangler deploy --dry-run` 已确认读取 staging 配置，绑定全部指向 `-staging` 资源。
- Waffo test 模式真实联调已跑通，三笔订单覆盖：
  - 真实收银台支付 → webhook 入账；
  - 部分退款与全额退款 → `refund.succeeded` webhook 回收积分；
  - webhook 丢失时按 `REF_` 补登；
  - 二次退款被 Waffo 以 409 拒绝。

  工件在 `.tmp/template-review/waffo-e2e/`。
- Dodo test 模式真实联调已跑通（商品与 webhook 由 `scripts/dodo-setup.ts` 创建），三笔订单覆盖：
  - 真实收银台支付 → Svix webhook 入账，metadata 原样回传；
  - 同一笔支付两次部分退款，再退剩余全额 → `refund.succeeded` 按比例回收积分；
  - 同号补登幂等；钱包余额不足时退款被 409 拒绝；
  - 拒付卡 → `payment.failed` → 订单 failed。

  工件在 `.tmp/template-review/dodo-e2e/`。
- 模板增强计划 #2 支付回调一致性已在本地完成（2026-10-21），工件在 `.tmp/payment-consistency/`：paid 事件入账前核对商品和同币种实收金额，不符记 `mismatch`、找不到订单记 `orphan`，新增“付款待核对”告警和后台筛选；退款先于付款到达时返回 5xx 等支付商重试（之前会丢掉这笔退款）。说明见 README 的“关键设计”。
- 模板增强计划 #1 主动对账已在本地完成（2026-10-21），工件在 `.tmp/order-reconcile/`：`PaymentProvider.fetchPaidEvent` 向支付商查单（Dodo 查 checkout session 再取 payment，Waffo 用 GraphQL 按商户订单号查），查到的付款复用 `processPaymentEvent` 入账；成功页 pending 约 15 秒和 60 秒时各查一次，5 分钟 Cron 按指数退避扫 10 分钟到 24 小时的 pending 订单，后台订单详情加“查单”。用 test 凭据对本地 6 笔真实 Waffo/Dodo test 订单只读查单，金额、支付单号、商品 ID 与本地记录一致，失败订单查不到付款。迁移 `0008_order_reconcile.sql` 给 orders 加 `last_reconciled_at`，部署前执行 `npm run db:migrate:remote`。说明见 README 的“关键设计”。
- 模板增强计划 #3 部署前体检已在本地完成（2026-10-21），工件在 `.tmp/config-doctor/`：`npm run doctor`（`npm run deploy` 先跑）按 wrangler 配置检查 `APP_ENV`、站点域名、误用 mock、所选服务商的密钥名（`wrangler secret list`）、商品映射、绑定与占位资源 id、Cron 与死信队列、远端未应用的 migration；后台概览加“上线配置检查”卡片，按运行时 env 跑同一套规则（`src/server/config-health.ts`），只显示问题不显示值。远端分支只验证了“查不到 Worker、查不到 D1”时的报错；已部署 Worker 的 secret 列表和远端 migration 输出要等第一个热词站核对。说明见 README 的“部署到 Cloudflare”。
- 模板增强计划 #4 线上只读巡检已在本地完成（2026-10-21），工件在 `.tmp/smoke-prod/`：`SMOKE_BASE_URL=<地址> npm run test:smoke`（独立配置 `playwright.smoke.config.ts`，用例在 `tests/smoke/`），只发 GET 和必然被拒的 POST，UA 带 bot 标识不计入访问报表。生产环境的 `/checkout/mock` 页面改为直接 404。用本机生产模式预览（`wrangler dev` + https）验证：production 和 staging 各 9 个通过；故意留 mock 支付商、把 staging 当 production 巡检、对开发模式巡检，分别报出对应的失败项，开发模式下没有发出任何开发接口请求。真实域名上的巡检随第一个热词站进行。说明见 README 的“部署到 Cloudflare”。
- 模板增强计划 #5 已完成（2026-10-21），工件在 `.tmp/agent-docs/`：根目录 `AGENTS.md` 只写代码里看不出来的约定（积分走 `ledgerStatements`、支付事件走 `processPaymentEvent` 及两处有据可查的例外、新增环境变量要同步的位置、生产环境必须关闭的入口、双语文案、迁移命名、e2e 单实例），`CLAUDE.md` 只引用它；`devdocs/env.md` 列出全部 vars、secret、`site.ts` 上线字段和它们的生效时机；`devdocs/payments.md` 写明支付商代码的职责、webhook 返回码语义和新增支付商的清单。文档里引用的路径和符号已逐一核对。
- 模板增强计划 #14 已完成（2026-10-21），工件在 `.tmp/e2e-catalog/`：`tests/e2e/CATALOG.md` 把 48 个 e2e 用例和 4 个巡检用例按风险归类（P0：资金与积分、权限与安全、合规与用户数据、主路径；P1：邮件、告警、安全响应头、SEO、运营），每条写断言要点；另列只由单元测试覆盖的逻辑，以及 12 项没有 e2e 的风险、原因和计划（真实支付商、真实视频生成与 fal 回调、真实发信、Google 登录、Turnstile、OpenAI 审核、限流、真实队列与 Cron、争议、Cookie 横幅、移动端与其他浏览器、线上巡检）。`tests/unit/catalog.test.ts` 双向核对：目录引用的标题必须存在，`tests/e2e` 的每个用例必须登记；故意写错标题、删掉一条登记都能报出来。
- 模板增强计划 #25 已完成（2026-10-21），工件在 `.tmp/new-hot-site/`：Claude Code skill `.claude/skills/new-hot-site/` 入库（`.gitignore` 只放行这一个 skill），把一句话需求整理成站点简介，按白名单只改站点差异文件，缺的信息写成 `TODO(site): …`；`npm run doctor` 扫描 `site.ts`、`src/content/*.ts`、`wrangler.jsonc` 里的 `TODO(site)`，正式环境报错、其它环境提醒。在模板快照的沙箱里按 skill 派生了 Moon Hop 站（域名未定、没有素材），typecheck、单元测试、build、seo:check（0 error、0 warn）都通过，doctor 列出的 4 处 TODO 和写入的一致。实测修了模板的 4 个问题：派生站删掉 `wrangler.staging.jsonc` 后 `npm test` 会失败（跳过的 describe 仍会读文件）；占位素材脚本和 e2e 的 global-setup 写死了 `neon-shuffle-v1-*` 文件名，改为跟 `site.durations` 走；价格、隐私、条款、退款页的中文描述和英文联系页描述在品牌名较短时低于 70 个宽度，已加长。
- 模板增强计划 #11 已完成（2026-10-21），工件在 `.tmp/sync-upstream/`（同步）和 `.tmp/launch-audit/`（上线体检）：
  - 同步：`scripts/sync-plan.ts` 只读出同步计划。基线取 `git merge-base HEAD upstream/main`，所以站点只能 `git merge`。计划把模板改动分成共用代码、站点层、站点已删除、依赖锁四层，列出两边都改过的文件、站点改过的共用文件、新 migration、新增 vars 和密钥。skill `.claude/skills/sync-upstream/` 用模板最新版的脚本出计划，按层解决冲突、补本地配置、跑完整验证，合并停在暂存区；提交带 `Template-sync: <sha>` trailer。
  - 同步的沙箱验证：从模板快照派生 Moon Hop 站，站点改了文案和主色；模板再加一个提交（新 var、新密钥、改 staging 配置）。计划正确分层，标出站点改过的 `src/styles.css`。合并出现 en.ts 和 staging 配置两个冲突，按 skill 处理后 typecheck、单元测试、build、seed、e2e 48 个、seo:check 都通过，提交后再出计划显示已是最新。没有共同历史、目标 ref 不存在都给出明确报错。e2e 的新 global-setup 暴露了测试站的源视频没按新 `template.id` 改名，已写进 skill。另外发现 Windows Git Bash 会改写 `git show <ref>:<路径>`，要加 `MSYS_NO_PATHCONV=1`。
  - 上线体检：skill `.claude/skills/launch-audit/` 只读，依次跑部署前检查、线上检查（seo:check、smoke、HTTPS、R2 源视频、移动端 Lighthouse 和截图）和人工清单，报告给出三档结论。对本机生产模式预览实跑一遍：smoke 9 个通过，Lighthouse 移动端 95 分，故意缺的 18s 源视频被查出 404，在线 doctor 和 R2 生命周期对未部署的模板给出明确失败，结论“不能上线”符合预期。PageSpeed Insights API 不带 key 返回 429，skill 改为优先用 `PSI_API_KEY`，没有 key 时用本地 Lighthouse。
  - 未验证：依赖锁冲突后 `npm install` 的路径；真实域名上的上线体检，随第一个热词站进行。
- 模板增强计划 #12 已完成（2026-10-21），工件在 `.tmp/deploy-workflow/`：
  - 密钥同步：`scripts/sync-secrets.ts` 读 `.env`，对比 `wrangler secret list` 出计划（新增、已存在、只在远端、按所选服务商算出的同步后仍缺），只列名字。`--apply` 经 stdin 交给 `wrangler secret bulk`，输出脱敏；已存在的默认不覆盖，远端多出的不删除。文件没被 `.gitignore` 忽略、键名未登记或是 var、空值、占位值、弱 `SESSION_SECRET` 时拒绝写入；读不到远端列表时要加 `--overwrite`。单元测试用 fake wrangler 覆盖这些分支和脱敏；真实 wrangler 跑了 dry-run 和三种拒绝路径，日志里没有出现值。
  - 部署 workflow：`.github/workflows/deploy.yml.example`，站点复制为 `deploy.yml` 后手动触发：typecheck、单元测试、离线 doctor、`db:migrate:remote`、`npm run deploy`、线上巡检并上传报告。Cloudflare 的“Edit Cloudflare Workers” token 模板不含 D1 和 Queues，README 写明要加 D1 Edit 和 Queues Edit。核对了 wrangler 4.151 源码：CI 里 `d1 migrations apply` 的确认按 yes 继续；`secret bulk` 是 merge-patch，只改列出的键，Worker 不存在时会创建。
  - 未验证：真实 GitHub Actions 运行、真实 `secret bulk` 写入（都要真实站点，随第一个热词站进行）；actionlint（本机 Docker 未运行，只用 YAML 解析检查过）。
- Stripe 支付（2026-10-24，开源用户要求）：`src/server/payments/stripe.ts` 接入积分包、订阅、退款、查单、取消/撤销续费和客户门户，webhook 路由 `/api/webhooks/stripe`；`STRIPE_PRODUCTS` 存 Price ID，`scripts/stripe-setup.ts` 建 Product/Price 和 webhook；上线检查核对 Key 前缀与 `STRIPE_ENVIRONMENT`，测试连接逐个核对 Price 的金额、币种、类型和周期。单元测试 `stripe.test.ts`，sandbox 用例 `tests/sandbox/stripe.spec.ts` 4 个。说明见 `devdocs/payments.md` 的“Stripe”。
  - 沙盒实测（2026-10-24，工件在 `.tmp/stripe-payments/`）：`stripe-setup.mjs` 建了 5 个 Price，重跑时按 lookup_key 复用；没有 webhook 时，付款、拒付 2 个用例通过；`SANDBOX_WEBHOOK=1` 经 Pinggy 隧道时 4 个用例全部通过（付款、拒付、部分退款、月付订阅的取消续费、撤销和门户），webhook 全部返回 200，没有 failed 或 mismatch；后台“测试连接”用真实 Price 返回 ok。临时 webhook 端点已删除。
  - 未验证：真实续费和扣款失败（要等一个计费周期）；live 模式；异步付款方式（银行转账等）；退款成功后又失败时积分不会自动恢复。
- 依赖：TanStack Start 1.169、`@cloudflare/vite-plugin` 1.64（miniflare 5 beta）、wrangler 4.151、Vite 8。

## 未验证

- Dodo：`payment.cancelled`、`refund.failed`、争议事件、收银台折扣码（入账核对靠 `discount_id`/`discounts` 判断用了折扣码，字段取自文档和本地 payload，未用真实折扣码验证）；live 模式（需要开通 live payments）。
- Waffo 下单时 `language` 参数是否生效；争议/拒付事件（test 模式无法触发）。
- fal.ai 真实生成：入参和出参按文档实现，没有用真实 `FAL_KEY` 跑过。
- Google OAuth 和 One Tap 的线上回调。
- 合规相关：
  - OpenAI 图片审核没有用真实 `OPENAI_API_KEY` 调用过。请求格式按官方文档实现，单元测试只验证了响应解析。
  - Turnstile 没有用真实站点密钥在浏览器里跑过。服务端校验只有单元测试。
  - R2 生命周期规则还没有在线上 bucket 配置。
- 交易邮件：本地只模拟发送。还没有 Onboard 发信域名、真实发出过邮件，也没有验证垃圾箱投递率和 Gmail/Outlook 的显示效果；需要 Workers Paid。
- Cloudflare 线上部署：D1/R2/KV/Queues/Rate Limiting/Cron 的实际绑定、自定义域名、HSTS、`robots.txt` 和 sitemap 的线上输出、Core Web Vitals。
- 线上 D1 执行迁移 0014、0015（需要 `npm run db:migrate:remote`）。
- 成片分享：社交平台（X、Facebook、Telegram、微信等）抓取 OG 预览；Safari 上的封面截帧（不支持 canvas `filter` 的 Safari 版本上背景不会模糊，但仍能截出封面）。
- D1 备份：线上 Cron 每天写入 R2、30 天清理，以及 `scripts/restore-d1.ts --remote` 恢复到新建的线上库。
- 付款即时通知：没有往真实的 Telegram、飞书、Discord webhook 发过消息。

## 已知问题

- 本地 dev 下，miniflare 5 beta 在 Worker 不读完请求体就返回时，会让同一连接上的下一个请求出错。`src/server.ts` 里的 `drainUnreadBody` 是仅 dev 生效的规避代码。2026-10-21 在 `@cloudflare/vite-plugin` 1.64.0（miniflare 5.20261019.0-beta）上复测仍需要：去掉后同一连接连发跨域 JSON POST，结果是 403、500 交替，恢复后全是 403。下次升级用同样的办法复测（keep-alive 连接上连发 6 个带 JSON body、`Origin` 为外站的 POST）。
- e2e 偶发 `page.goto: net::ERR_ABORTED`：2026-10-20 全量跑出现过 1 次（25/27），之后没有复现。可能的原因已在 2026-10-21 找到并修复：Tailwind v4 默认扫描整个仓库，样式经 `?url` 引入、不能热替换，所以 e2e 运行期间改 README 或 docs 会让 dev 页面整页刷新（同一天的举报用例偶发失败就是这样复现的）。`src/styles.css` 改为 `source('.')` 只扫描 `src/`。CI 里 Playwright 仍重试 1 次并保留 trace。
- 用隧道联调时，支付商后台的 test webhook 指向临时地址，隧道失效后要更新 URL（Dodo 用 `dodo-setup.mjs --webhook-id`，Stripe 用 `stripe-setup.mjs --webhook-id`）。
- Dodo 收银台显示的商户名取自注册信息，上 live 前在 Dodo 后台改成品牌名。
- Dodo 回跳 URL 带买家邮箱（`?email=`）。Worker 在渲染前 302 去掉，页面、GA4 和浏览器历史里都没有；但 Workers 日志里第一次请求的 URL 仍带邮箱。
- 安全排查中暂未改动的项：
  - 邮箱移出 `ADMIN_EMAILS` 后不会自动降级，要在后台手动取消管理员（README 已写明）。
  - 后端 `wrangler.backend.jsonc` 默认 `APP_ENV=development`，部署时必须改成 `production`（README 部署第 5 步）。否则 Cookie 不带 Secure，mock 服务商和弱 `SESSION_SECRET` 也不会被拦截。后端 `pnpm run deploy:backend` 先跑的 doctor 会拦下；绕过体检直接部署后端则不会。默认静态部署不包含这些后端能力。
- D1 备份在 Worker 内存里拼出整库 SQL 再压缩，适合几十 MB 以内的库（本地 1.4 万行、压缩后约 0.8 MB 时正常）。数据量接近 Worker 内存上限（128 MB）前要改成按表分段写入 R2 multipart，或改用 Cloudflare 的 D1 导出 API。

## 模板增强计划（2026-10-21）

来源是对多款商业 SaaS 模板的对标，只借鉴思路，不复制代码。详细分析在 `.tmp/template-benchmark/report.md`（只在作者本机）。编号沿用报告编号，按批次顺序落地：

1. 第一批，第一个热词站上线前完成：
   - ~~#2~~ 已完成（2026-10-21）。支付回调一致性：找不到订单的 paid 事件记为 orphan 并告警（不返回 5xx，多个站可能共用商户号）；实付金额或币种和订单不一致时不入账、标记并告警；补乱序、金额不符、孤儿事件测试。
   - ~~#1~~ 已完成（2026-10-21）。支付回跳主动对账：`PaymentProvider` 增加查单方法；成功页长时间 pending 时由服务端向支付商查单，复用 `processPaymentEvent` 入账；Cron 兜底扫描 pending 订单；后台订单详情可手动查单。
   - ~~#3~~ 已完成（2026-10-21）。部署前体检 `npm run doctor`：检查 `APP_ENV`、所选服务商的必填 secret（只核对名字）、绑定、误用 mock、域名一致；`npm run deploy` 先跑；后台显示配置健康状态。
   - ~~#4~~ 已完成（2026-10-21）。线上只读 smoke：独立的 Playwright 配置指向线上地址，只做只读断言，包括 mock 和测试接口在生产返回 404。
   - ~~#5~~ 已完成（2026-10-21）。`AGENTS.md`（`CLAUDE.md` 只引用它）加按模块拆分的 docs：`devdocs/env.md` 环境变量表、`devdocs/payments.md` 支付商接入。派生新站的流程 README 已经写全，没有再拆一份。
   - ~~#14~~ 已完成（2026-10-21）。e2e 验收目录 `tests/e2e/CATALOG.md`：按 P0/P1 列出每个风险对应的用例和断言要点，单列未覆盖项和原因；单元测试核对目录和用例一致。
2. 第二批，多站复用：
   - ~~#25~~ 已完成（2026-10-21）。新站 quick-start skill `.claude/skills/new-hot-site/`：一句话需求整理成固定字段的站点简介，只改白名单文件，缺失信息写成 `TODO(site)`（doctor 在正式环境拦下），最后 typecheck、test、build、`seo:check` 和离线 doctor。
   - ~~#11~~ 已完成（2026-10-21）。上游同步 skill `sync-upstream` 和同步计划脚本 `scripts/sync-plan.ts`（按层合并，基线取 merge-base，提交带 `Template-sync` trailer）；上线体检 skill `launch-audit`（只读，报告给出能否上线的结论）。
   - ~~#12~~ 已完成（2026-10-21）。部署 workflow 示例（手动触发：migrate → deploy → smoke）和 secrets 同步脚本（先 dry-run 列差异）。
   - ~~#13~~ 已完成（2026-10-21）。Waffo 与 Dodo 的 sandbox e2e（`tests/sandbox`，`npm run test:sandbox`）：真实收银台和测试卡，验证成功卡只入账一次、拒付不入账；没有隧道时靠查单入账，`SANDBOX_WEBHOOK=1` 时再验证 webhook 去重和 Dodo 部分退款。默认不进 CI，说明见 `devdocs/payments.md`。webhook 模式已手动跑过（2026-10-21），两家 setup 脚本都支持 `--webhook-id` 改 test webhook 地址。
   - ~~#26~~ 已完成（2026-10-21）。首页可选转化区块：痛点（`problem`）和“自己拍 vs 用本站”逐行对比（`withWithout`），文案设为 `null` 就不渲染；套餐可选 `anchorPriceCents` 划线原价和“Save X%”，只能填真实卖过的价格。不加评价区块：新站没有真实评价。
   - ~~#33~~ 已完成（2026-10-21）。可选的 yir.ai 视频服务商，见下文。
   - ~~#34~~ 已完成（2026-10-25）。可选的 NanoAPI 视频服务商，见下文。
   - ~~#35~~ 已完成（2026-10-25）。多舞蹈风格（`site.styles`），见下文。
3. 第三批，变现：
   - ~~#6~~ 已完成（2026-10-21）。积分分批次与过期，见下文。
   - ~~#9~~ 已完成（2026-10-21）。兑换码，见下文。
   - ~~#8~~ 已完成（2026-10-21）。邀请奖励（只发积分，不发现金），见下文。
   - ~~#10~~ 已完成（2026-10-21）。后台运营参数与服务商连接测试（密钥不进数据库），见下文。
   - ~~#7~~ 已完成（2026-10-21）。订阅（月付、年付），见下文。
4. P2 按需：运维脚本、~~群聊付款通知~~（已完成，见下文）、营销邮件订阅、多家统计、在线客服、~~`llms.txt`~~（已完成，见 #36）、协作模板、Demo 模式、RBAC、只读的“以用户身份查看”、AdSense 开关、回信转发、仅邀请注册、注册来源问卷、dependabot。

**#33 yir.ai 视频服务商**（群友建议，2026-10-21 评估并接入）

- 第二个可选 `VideoProvider`（`VIDEO_PROVIDER=yir`，密钥 `YIR_API_KEY`，配置 `site.video.yir`），默认仍用 fal。用法见 README 的“视频服务商”。
- 不替换 fal 的原因：yir 没有 fal `wan/v2.2-14b/animate/replace` 这类角色替换模型。接入用 Kling 2.6 Motion Control（reference 模式：照片 + 模板源视频）。
- 已实现：
  - 提交带 `Idempotency-Key`（任务 id）；照片签名地址按任务创建时间生成，重新提交时请求体不变，避免 409。
  - webhook（`/api/webhooks/yir`，只有 https 地址才带）只作为“该去查了”的信号，结果用密钥重新拉取；成片出来后立即转存 R2。
  - 失败一律退积分，按 yir 的 `retryable` 决定重投还是判失败；账单已结算时记实际成本，否则按 `costCentsPerSecond` 估算。
  - 没配 Key、Key 失效、余额不足、Key 月度额度用完时触发“视频服务商账户”告警，1 个就告警；doctor 和后台配置检查要求 `YIR_API_KEY`。
  - 测试：`tests/unit/yir.test.ts` 按 yir 文档构造响应，覆盖提交、查询、错误映射和成本；smoke 巡检检查未签名的 yir 回调返回 401。
- 和原计划不同的地方：
  - 不带 `max_cost`：yir 对用 URL 引用素材的请求拒绝 `max_cost`。单价按参考视频秒数计，模板源视频时长固定；整体花费改为在 yir Console 给 Key 设月度额度。
  - `routing.only` 默认不限定（`routingOnly: null`，按 Key 的 Routing Profile 选，可故障切换）：Kling Motion Control 在 yir 上有哪些渠道还没确认，锁死渠道后无法切换。需要限定时填渠道 ID，隐私政策列出实际渠道。
- 未验证（2026-10-21 决定模板不做实测，只交付功能）：没有用真实 key 跑过；Motion Control 的效果、单价（`costCentsPerSecond: 7` 是估算）和结算时机，由选用 yir 的热词站自己用 3–5 条真实素材验证。
- README 里的 yir 链接是作者的推荐链接，已在 README 中披露；代码和默认配置不带推荐标识。
- 2026-10-24 补充两步走（`site.video.yir.scene`，默认关闭）：Christmas Dance AI 实测发现 Motion Control 的成片背景取自用户照片，和“跳源视频里的舞”不符。先用图片模型把人合成进源视频首帧，再做动作参考，背景和动作都对上了（6 秒约 $0.012 + $0.33）。
  - 第一步的合成图传进 yir Files API，第二步用固定 `file_id` 引用（结果地址每次查询都重新签名，直接用会让幂等请求体变化）。`VideoStatus` 的 pending 可带 `next`，jobs.ts 按旧任务 id 抢占后写回下一步的任务。
  - 测试：`yir.test.ts` 覆盖两步的请求体、幂等键、重复推进不重复 PUT、文件未就绪、合成失败和成本合计；`jobs.test.ts` 覆盖进入下一步和并发推进只写一次。
  - 同期评估过 MiniMax H3 作为动作参考模型：中途硬切场景、动作跟不上、时长不准、最长 15 秒，不采用。

**#34 NanoAPI 视频服务商**（2026-10-25）
- 第三个可选 `VideoProvider`（`VIDEO_PROVIDER=nanoapi`，密钥 `NANOAPI_API_KEY`，配置 `site.video.nanoapi`），默认仍用 fal。用 genjutsu-1.0 的 `motion_control` 或 `replace_object`，用法见 README 的“视频服务商”。
  - 创建任务没有幂等键，重复提交会重复扣费：创建前先列出最近 3 小时（最多 5 页）的任务，`input.image_urls` 含本任务的签名图片地址且 `input.video_url` 相同就沿用它的 id；列表查不了就按错误映射抛错，不盲目创建。
  - webhook（`/api/webhooks/nanoapi`）同 fal、yir，只当“该查了”的信号；轮询间隔 30 秒；成片出来后立即转存 R2。`billing.charged` 作为实际成本，没有则按 `costCentsPerSecond` 估算。
  - 没配 Key、Key 失效、余额不足、账户停用时触发“视频服务商账户”告警；doctor 和后台配置检查要求 `NANOAPI_API_KEY`；测试连接查 `/v1/balance`。
  - 测试：`tests/unit/nanoapi.test.ts` 按 NanoAPI 文档构造响应，覆盖创建请求体、去重（命中、分页、列表失败）、错误映射、状态和成本；smoke 巡检检查未签名的回调返回 401。
- 实测（2026-10-25，480p）：
  - 模板完整流程跑通一单：dev server + 白名单代理 + localhost.run 隧道，`VIDEO_PROVIDER=nanoapi`。创建、webhook、轮询、转存 R2 都正常，`provider_cost_cents` 记的是实扣的 70 美分（6 秒 $0.702）。真实列表接口按 `created_after` 过滤，返回的 `input` 里有 `image_urls` 和 `video_url`，去重能匹配上。
  - 效果：用精灵装源视频加一张普通照片测试。`motion_control` 保留人脸和场景，但衣服是照片里的；`replace_object` 保留服装，但人脸像原舞者。先用 nano-banana-2 给照片换装，再跑 `motion_control`，能做到“本人穿精灵装跳舞”。
  - 计费：`replace_object` 向上取整（6.04 秒按 7 秒）；`billing.charged` 在任务成功时已结算。
  - 媒体：NanoAPI 下载素材用浏览器 UA，读视频要 Range。不支持 Range 或不带扩展名的视频地址都以 `internal_error` 失败，并全额退款。
  - 未验证：后台“测试连接”按钮没有点过（直接调 `/v1/balance` 正常）；换装这一步没有接进 NanoAPI provider。


**#35 多舞蹈风格**（2026-10-25）

- 一个站点可以配多种风格（如“精灵舞”和“圣诞派对舞”）：`site.styles[]` 每项有自己的 `id`（写入 `generations.template_id`）、各时长档位的源视频 `sources`、可选的 `prompt`、yir 两步走的 `scene`（首帧 + 合成 prompt）和首页素材 `examples`。第一个是默认风格；只有一种时界面和以前一样。
- 配置迁移：`template.id` 和 `durations[].source` 移到 `styles[0]`；`site.examples` 只留全站共用的 `ideas`；`site.video.yir.scene` 拆成共用的 `sceneImage`（模型、分辨率、成本）和风格自己的 `scene`。导出 `Style`、`findStyle`、`defaultStyle`。
- 服务端：`POST /api/generations` 接受 `styleId`，缺省用默认风格，不存在返回 400 `invalid_style`；`jobs.ts` 按 `template_id` 找源视频，风格或源视频没了按 `invalid_input` 失败退积分；`VideoProvider.costCents(seconds, styleId)`，yir 只在该风格有 `scene` 时加合成图费用。积分、幂等键、两步走的固定 `file_id` 与写回逻辑没有改动。
- 前端：生成器多于一种风格时在时长上方出现风格单选（`?style=<id>` 预选）；首页 hero 加风格标签（`tablist`，方向键可用）并与生成器同步；“Made with”每种风格一行（服务端渲染）；`seo.ts` 用默认风格的素材。
- 测试：`tests/unit/styles.test.ts`（id 不重复、sources 覆盖所有时长、en/zh 文案齐全）、yir 与 nanoapi 的按风格 prompt、两步走判断、`jobs.test.ts` 风格缺失时失败；e2e 2 个（API 的默认风格与 `invalid_style`；多风格站点的标签、选择和记录，模板只有一种风格时跳过）。
- 未验证：多风格界面只在临时加第二个风格的配置下跑过 e2e，模板默认仍是一种风格；真实 provider 没有按风格实测。

**#36 转化、GEO 与告警通道**（2026-10-25，按 web.cafe 新词站复盘的结论）

- 付费墙放在想生成的那一刻：已登录且余额不足时，生成器主按钮直接下单够用的最便宜的积分包（`cheapestPackageCovering`），下方链接到价格页；没有够用的包时仍跳价格页。下单逻辑抽成 `src/lib/checkout.ts` 的 `useCheckout`，价格页和生成器共用，暂停收款规则不变。
- 价格页：`pricing.approx` 换成 `pricing.makes`，按 `packageMakes` 列出买得起的最长和最短时长各能做几条；网格列数按包数（2、3、4）排列。单条包（正好一条最短时长）由站点在 `site.packages` 里加。
- `/llms.txt`：由 `site` 和英文文案生成（关键事实、页面、指南、条款），`seo:check` 和线上 smoke 检查它。复盘里没有证据表明它带来推荐，作为低成本项。
- 告警通道：所有告警和 D1 备份失败同时发到 `PAYMENT_NOTIFY_WEBHOOK_URL`（KV 去重）；新增“视频服务商余额”告警，每小时查一次，低于 10 美元告警。余额查询抽成 `src/server/video-balance.ts`，测试连接共用。
- 测试：`tests/unit/pricing.test.ts`（`packageMakes`、`cheapestPackageCovering`）、`tests/unit/llms.test.ts`、`tests/unit/alerts.test.ts`（余额阈值、聊天群去重）；e2e 2 个（生成器就地购买到积分到账；暂停收款时就地购买禁用）。
- 未验证：线上聊天群实际收到告警（飞书关键词）；余额告警在真实 yir 账户上触发。

**#6 积分分批次与过期**（2026-10-21）

- 迁移 `0009_credit_grants.sql`：批次表 `credit_grants`、扣减明细 `credit_allocations`、断言表 `credit_guard`；现有余额转成永不过期的 `legacy` 批次。
- 扣费先扣最早到期的批次（永不过期的最后扣），分配用窗口函数在 SQL 里算，`credit_guard` 的 CHECK 保证扣足，否则整个 batch 回滚；不需要应用层先读后写，并发不会超扣。
- 生成失败按明细原路退回（迁移前扣费的任务退成新批次）；退款回收先扣该订单的批次；Cron 每 5 分钟作废到期批次并写 `expire` 流水，扣费前也先作废该用户的到期批次。
- 入口：`site.signupBonusValidDays`、后台补发有效期、账单页到期提示、后台用户详情的批次表、导出数据含 `creditGrants`。
- 测试：`tests/unit/credits.test.ts`（`node:sqlite` 上执行全部迁移，每步核对流水之和 = 缓存余额 = 批次剩余之和）；e2e `credits.spec.ts`（先扣限时积分、失败原路退回、到期作废、并发扣费）。
- 未验证：线上 D1 执行迁移 0009 和窗口函数（本地 miniflare 已通过）；单个用户批次很多时的扣费性能（每次扣费扫描该用户剩余 > 0 的批次，有 `(user_id, expires_at)` 索引）。上线前需要 `npm run db:migrate:remote`。

**#9 兑换码**（2026-10-21）

- 迁移 `0010_redeem_codes.sql`：`redeem_codes`（积分、可用次数、已用次数、积分有效期、兑换截止、停用时间）和 `redeem_uses`（每个账号每个码一行，主键 `(code, user_id)`）。
- 后台 `/admin/redeem-codes`：一次生成最多 1000 个随机码（一条 `json_each` 语句插入整批，不受 D1 查询数和参数个数限制）或一个指定活动码，按批导出 CSV（BOM、防公式注入），停用；生成和停用写审计日志。
- 用户在设置页兑换（`POST /api/redeem`），按用户和 IP 限流，配置了 Turnstile 时需要人机验证。兑换得到 `redeem` 批次，复用 #6 的到期与扣费规则。
- 并发：预检查只用来给出准确错误码；batch 里带条件写兑换记录，`credit_guard` 断言写入成功，再加次数（`used_count <= max_uses` 的 CHECK 兜底）和发积分。
- 测试：`tests/unit/redeem.test.ts`（码的格式；在 `node:sqlite` 上跑兑换，包括预检查之后码被用完或停用）；e2e `redeem.spec.ts`（后台生成、CSV、停用、设置页兑换、各种拒绝、5 人并发兑换 3 次的活动码）。
- 未验证：线上 D1 执行迁移 0010（需要 `npm run db:migrate:remote`）；配置 Turnstile 后的兑换（与留言、举报共用同一套校验，单元测试覆盖）。

**#8 邀请奖励**（2026-10-21）

- 迁移 `0011_referrals.sql`：`users.referral_code`（唯一，第一次打开设置页时生成）和 `referrals`（每个被邀请人一行，记邀请人、IP 哈希、状态、奖励订单）。
- 流程：`/i/<码>` 写 `vt_ref` Cookie（30 天）→ 新用户注册时在同一个 batch 里绑定 → 首单付款时和购买入账同一个 batch 给邀请人发 `referral` 积分 → 奖励订单退款时整笔回收（`referral_refund`，最多扣到 0）。
- 规则在 `site`：`referralRewardCredits`（默认 10，0 = 关闭）、`referralMaxPerIp`（同一邀请人同一 IP 最多 3 个注册，超出的记为拒绝）、`referralMonthlyCap`（每个邀请人任意 30 天最多 20 次奖励，已回收的也计入）。付款时邀请人已封禁或注销则不发。
- 并发：发奖励和回收都带 `credit_guard` 断言，断言失败时去掉奖励部分重跑 batch，购买入账和退款本身不受影响；同一被邀请人两单并发入账只发一次，两笔退款并发只回收一次。
- 入口：设置页邀请卡片（链接、复制、统计），后台 `/admin/referrals`（按时间范围的邀请人排行和最近邀请），导出数据含双方各自一侧的记录，隐私政策在功能开启时说明 Cookie 和 IP 哈希。
- 测试：`tests/unit/referrals.test.ts`（在 `node:sqlite` 上跑绑定、发奖、上限、并发、回收）；e2e `referrals.spec.ts`（链接注册、首单奖励、退款回收、无效码和老用户、同 IP 上限、后台页面、导出数据）。
- 未验证：线上 D1 执行迁移 0011（需要 `npm run db:migrate:remote`）；线上 `cf-connecting-ip` 的真实取值（本地只能模拟回环地址）；奖励金额和上限是默认值，热词站按客单价调整。

**#10 运营设置与测试连接**（2026-10-21）

- 迁移 `0012_settings.sql`：`settings`（key、JSON 值、修改人、修改时间），另给 `generations.created_at` 加索引供每日上限计数。
- 参数（`src/server/settings.ts`，后台 `/admin/settings`）：维护模式、暂停收款、收款渠道、各语言全站公告、注册赠送积分与有效期、邀请奖励积分、全站每日生成上限。只存和 `site.ts` 不同的值，保存成默认值时删行；读取走 KV（`settings:v1`，`cacheTtl` 60 秒），保存时用 D1 当前值刷新 KV；存值不合法或字段已删除时回退默认值。每次修改写审计，记录前后值；只写有变化的项。
- 生效点：维护模式拦生成和下单（503，管理员放行），支付回调、登录、查看照常；暂停收款只拦下单（503 `checkout_paused`，管理员放行），价格页按钮显示“支付即将开放”；收款渠道覆盖 `PAYMENT_PROVIDER`，只影响新订单（下单、`/api/me`、后台配置检查和支付测试连接），保存前用 `checkConfig` 检查目标支付商，旧订单按 `getOrderProvider` 找原支付商；公告和维护提示经 `/api/me` 下发；每日上限按 UTC 自然日计数，预检查给出 429，并发由 batch 里的 `credit_guard` 断言兜底；注册赠送、邀请奖励改读运营参数。`site.referralRewardCredits` 为 0 时邀请奖励锁定为 0（隐私政策按 `site.ts` 生成）；运营参数设为 0 时暂停邀请，暂停期间付款的首单记为 `paused` 拒绝，恢复后不会用之后的订单补发。
- 测试连接（`src/server/probes.ts`）：R2、KV 写读删；发信给管理员发测试邮件；Dodo 逐个套餐查商品核对价格和币种（低于 `site.ts` 为失败，因为付款会被判金额不符）；Waffo 用不存在的订单号查单验证签名；fal、yir 查余额（低于 10 美元提示，2026-10-25 起与余额告警共用阈值，fal Key 没有 billing 权限时只提示）；OpenAI 查审核模型。只读或自行清理，说明里的密钥值替换为 `***`，每次测试写审计。
- 测试：`tests/unit/settings.test.ts`（提交校验、合并、KV 缓存、每日上限在 SQLite 上回滚）、`tests/unit/probes.test.ts`（各服务商分支与脱敏）、`tests/unit/referrals.test.ts` 新增暂停用例；e2e `settings.spec.ts` 6 个（权限与校验、注册赠送与审计、维护模式、公告、每日上限、后台页面与测试连接）。另用 `.env` 的 test 凭据实测 Dodo、Waffo 的支付探测，结果都是正常，输出里没有密钥值。
- 测试单元的 D1 外壳补了 `first(column)` 语义和 KV 外壳；`admin.spec.ts` 的密钥泄露检查原来只去双引号，`.env` 里单引号的值实际没被检查，已修正。
- 未验证：线上 D1 执行迁移 0012（需要 `npm run db:migrate:remote`）；线上 KV `cacheTtl` 60 秒的实际生效延迟；fal、yir、OpenAI 的真实探测（需要真实 key）；真实发信的测试邮件投递。

**#7 订阅**（2026-10-21）

- 迁移 `0013_subscriptions.sql`：`subscriptions`（支付商订阅号、套餐、锁定的每期价格、状态、到期取消、当期起止、当期订单、年付补发进度、最近状态事件时间），`orders.subscription_id`。
- 开关 `site.subscriptionsEnabled`（默认开），套餐在 `site.plans`，默认月付 $14.90、年付 $149，每月都发 60 积分。关掉开关只停卖新订阅（定价页、条款和 FAQ 隐藏，下单拒绝套餐，doctor、测试连接和 setup 跳过套餐），已有订阅照常续费和管理。使用手册 [devdocs/subscriptions.md](devdocs/subscriptions.md)，规则和两家支付商的差异见 [devdocs/payments.md](devdocs/payments.md) 的“订阅”。
- 每次扣款一张订单（续费订单号由支付商付款 ID 派生，重复投递只建一次），积分是当月结束作废的 `subscription` 批次，复用 #6 的到期与扣费规则；年付由 Cron 按月补发。状态事件按发生时间防乱序。退款只回收这张订单发过的订阅批次，之后停止补发。
- 入口：定价页的订阅区（年付显示相对月付的折扣）；账单页订阅卡片（续费日、到期取消与撤销、扣款失败提示、客户门户）；后台用户详情的订阅表；同一时间只能有一个订阅，还会续费时不能注销账号。条款、退款政策和 FAQ 按是否开订阅生成。
- 支付商：Dodo 用 API 取消和撤销，门户按客户 ID 现取；Waffo 用 API 取消，撤销只能在客户门户里操作，门户需要新变量 `WAFFO_STORE_ID`。setup 脚本为套餐建订阅商品并订阅相关 webhook 事件；doctor 检查套餐有商品、Waffo 有 `WAFFO_STORE_ID`；Dodo 测试连接也核对套餐价格。
- 测试：`tests/unit/subscriptions.test.ts`（日历月相加、补发窗口、首付、续费、金额不符、逾期恢复、乱序、退款、Dodo 和 Waffo 事件映射）；e2e `subscriptions.spec.ts` 2 个（月付全流程含账单页操作、年付补发与退款），截图在 `.tmp/subscriptions/`；新的 mock 和 dev 端点（连同 #6 的 `/api/dev/expire-credits`）登记进了 smoke 的 404 列表。
- 不支持：换套餐（在支付商门户里关掉）、试用期、暂停。
- test 店铺实测（2026-10-21）：两家都用 setup 脚本建了月付、年付商品，sandbox 订阅用例经隧道收真实 webhook。Waffo 首付、激活、当月积分、门户、取消续费全部通过；Dodo 首付、激活、积分和门户地址通过，取消续费返回 403（test 密钥缺 Subscriptions 写入）。
- 实测发现并修复：Waffo 首付事件不带周期，本站先按付款时间推算，之后状态事件给出的周期只到日期，当月积分的到期时间和当期结束对不上。现在状态事件校正周期时，和订阅的更新放进同一个 batch 对齐当期批次的到期时间（`alignSubscriptionGrantStatement`，乱序的旧事件不改），有单元测试；测试用的 D1 外壳 batch 补上每条语句的 `meta.changes`。
- 未验证：真实续费和扣款失败（test 模式触发不了）；Dodo 的取消与撤销（补上密钥权限后重跑 `--grep 订阅`）；Dodo 订阅商品的 `subscription_period_count` 设成 10 年是否合适；线上 D1 执行迁移 0013（需要 `npm run db:migrate:remote`）。默认开启订阅和定价是产品取舍，热词站按需调整。

**安全待决策项处理**（2026-10-21）

- 账号以 Google `sub` 为准：同一邮箱换了 `sub` 返回 409 `account_conflict`（登录页提示联系客服），已封禁或注销的账号返回 403 `account_disabled`；dev 登录建的账号第一次 Google 登录时绑定 `sub`。
- 迁移 `0014_deleted_accounts.sql`：注销时记录邮箱的加盐哈希（盐是 `SESSION_SECRET`），同一邮箱重新注册不发注册赠送、不绑定邀请人。设置页注销说明和隐私政策已写明。
- Google 授权码流程加 PKCE（S256）和 nonce，cookie 里存 `state|verifier|nonce|redirect`；One Tap 先请求 `/api/auth/google/nonce`（cookie 限 `/api/auth/google`、`SameSite=Strict`、10 分钟），提交时核对 id_token 的 nonce。旧格式 cookie 按登录过期处理。
- 举报回执只发给已登录、且填写本人账号邮箱（忽略大小写）的举报人；管理员提醒和处理结果照发。
- 上传缺 `Content-Length` 返回 411，超限 413，都不读请求体；成片超过 100 MB 判失败退积分，没有长度时边读边计数，48 MB 停止。
- 支付结果页带 `order` 以外的参数时 Worker 302 去掉，替代原来的前端去参数。
- 测试：`tests/unit/auth.test.ts`、`google.test.ts`（本地 RSA 密钥签 id_token）、`output-download.test.ts`，`security.test.ts` 跟着 cookie 格式更新；e2e 的举报邮件和支付结果页用例补了断言。工件在 `.tmp/security-fixes/`。
- 未验证：线上 Google 回调和 One Tap（要真实 client id）；上传 411 没有自动化测试（浏览器总会带长度）；线上 D1 执行迁移 0014（需要 `npm run db:migrate:remote`）。

**依赖与 CI**（2026-10-21）

- `@playwright/test` 升到 1.64.1（支持 Ubuntu 26.04），CI 和部署示例的 job 改回 `ubuntu-latest`。
- `src/styles.css` 的 Tailwind 只扫描 `src/`：之前会把 README、docs 里像类名的词编进 CSS（构建产物少了约 1.3 KB），dev 下改文档还会让页面整页刷新。

**成片分享、D1 备份、付款通知、归因 Cookie**（2026-10-22）

- 成片分享页 `/v/<id>`：个人中心“分享”生成 16 位随机链接，可复制、停止分享（旧链接 404，重新分享换新链接）。页面显示视频、AI 标识、引导制作和举报入口，响应头和 meta 都是 noindex，不含用户信息和 generation id。封面由浏览器截一帧（1200×630 JPEG），服务端校验类型、大小并过内容审核（不通过 422 `share_rejected`），截帧失败就用站点默认 OG 图。成片到期或被下架后页面和媒体 410；举报可以只给分享链接，后台下架时自动定位视频。开关 `site.share.enabled`；迁移 `0015_shares.sql`；导出数据和隐私政策已更新。
- D1 每日备份：Cron 每天（UTC）把整库导出成 SQL、gzip 后写到 R2 的 `backups/d1/<日期>.sql.gz`，保留 30 天；`sessions` 只导结构；每天最多试 3 次，失败发 `backup_failed` 告警。`scripts/restore-d1.ts` 只往空库恢复（目标库非空时拒绝）。本地往返核对：导出 23 张表、1.4 万行，恢复到空库后除 `sessions` 外逐表行数和内容哈希一致，积分余额与批次剩余之和一致，迁移记录完整。
- 付款即时通知：配置密钥 `PAYMENT_NOTIFY_WEBHOOK_URL` 后，每笔订单首次入账（含续费和后台补单）发一条消息，按地址识别 Telegram、飞书、Discord；发送失败只写日志，不影响入账，报错里不带地址。
- `vt_attr` 归因 Cookie 改为同意后才写入：没开同意横幅时照旧；开了横幅时先暂存在页面内存，接受后写入，拒绝或撤回时删除。
- 测试：e2e `share.spec.ts` 2 个；单元测试 `backup.test.ts`、`chat-notify.test.ts`、`attribution-consent.test.ts`。工件在 `.tmp/security-fixes/` 和 `.tmp/restore-d1/`。
- 未验证：见上文“未验证”的分享、备份、付款通知三条。

**宣传视频**（2026-10-22）

- `devdocs/media/shrimpreel-promo-{en,zh}.mp4`（72 秒，1080p，无声），README 两份顶部嵌入播放器。画面是本地 dev 环境的真实截图（mock 支付和 mock 视频服务商造的演示数据），示例站和素材是占位演示。
- README 里嵌的是 GitHub 附件链接（`user-attachments`），仓库里的 mp4 GitHub 只给下载、不能播放。重录后要把新 mp4 重新上传成附件并替换 README 两份里的链接。
- 界面或功能有大改时重录。上述宣传媒体已于2026-11-06移除，不再随模板分发。

## 下一步

按上面的“模板增强计划”推进（第一、二、三批已完成，剩 P2 按需项）。其余事项按 [devdocs/SAAS_VIDEO_FEATURES.md](devdocs/SAAS_VIDEO_FEATURES.md) 的“建议顺序”推进：

1. 第一个热词站 [Christmas Dance AI](https://christmasdanceai.com) 已于 2026-10-24 上线（yir 两步走，2026-10-25 加精灵舞风格），线上 smoke 9/9、`seo:check` 0 error；README 两份的“用 ShrimpReel 做的站”保留站点文字链接，卡片图已于2026-11-06移除。剩余：
   - 线上真实付款和真实生成未验证（支付只在 Dodo、Waffo 沙盒跑过）。
   - 运行 `npm run seo:check -- --base https://<domain> --production` 和 `/seo-audit https://<domain>`（含 Core Web Vitals）。
2. P0 剩余项：
   - C2PA 加成片内烧录水印：本地技术验证已完成。接下来在 Docker 里实测，再接入 Worker（`POSTPROCESS_PROVIDER`，默认关闭，因为开启后 deploy 需要 Docker 和 Workers Paid）；生产签名证书见 [devdocs/SAAS_VIDEO_FEATURES.md](devdocs/SAAS_VIDEO_FEATURES.md) 的 P0-1。
   - 未成年人和名人检测：OpenAI 的图片类别不覆盖这两类。
3. P1：
   - 首单转化：2026-10-25 定为不做免费生成（成本高、易被刷），改用站点层的单条积分包和生成器就地购买（见 #36）；带水印的免费试用不再计划。
   - 分享页开放索引：目前一律 noindex，等有了人工挑选的优质成片再决定是否开放部分页面。
   - 上线时确认使用 Workers Paid，否则 D1 Time Travel 只有 7 天。
   - 错误追踪：前端错误目前只进 Workers Logs，堆栈是压缩后的行列号；需要 source map 还原或聚合告警时换成 Sentry。
   - 订单详情页提供发票下载：Dodo 可由服务端代理 `GET /invoices/payments/{payment_id}`（返回 PDF，每条记录每分钟限 5 次），未实测；Waffo 由支付商直接给买家发收据和发票，没有找到公开的下载接口，详情页继续提示查收邮件。
4. P2（等有数据再定）：每篇文章单独的 og 图、视频 sitemap、`apple-touch-icon` 与 web manifest、海报改 webp/avif、公开页 SSR HTML 边缘缓存、邮箱 magic link 登录、营销邮件、后台 webhook 手动重放与复购 cohort。


2026-10-27：持久清理结构与举报预约阶段 stage-cleanup-claims 通过：lint/check、完整unit 73文件624项、真实双库4文件47项、build/seed均退出0；generation/compliance/share浏览器11通过，1项多风格配置跳过。531源码测试及40迁移文件哈希零变化。核对name/cwd/script后仅向本项目预览本地D1应用0028_media_cleanup.sql，重启及Worker/本机NGINX健康、中英文首页、后台均通过。E2E日志有一次session load failed/Failed to fetch，相关分享用例仍通过；保留日志，不将单次现象解释为已修复会话故障。无远端迁移或发布。原生预约尚未接入实际下架处理，默认Workers浏览器不证明新预约HTTP、完整VPS或真实对象存储恢复；后继目标捕获、退款编排及GC仍待实现。证据：`.tmp/static-frontend-vps-api/stage-cleanup-claims/summary.json`。阶段冻结已解除，继续S36.1.4.10。

2026-10-27：目标捕获阶段 stage-cleanup-capture 通过：lint/check、完整unit 73文件624项、真实数据库专项10文件122项、build/seed均退出0；generation/compliance/share浏览器11通过，1项多风格配置跳过（2.3分钟）。539源码测试及40迁移文件哈希零变化，工件保存。核对PM2 name/cwd/script归属及本地无待迁移项，仅重启本项目预览；Worker与本机NGINX健康ok=true，中英文首页和后台均通过。无远端迁移或发布。原生capture与任务门禁已验证，但新下架处理入口、退款及物理删除恢复尚未接入；默认Workers浏览器不替代完整VPS或真实R2/S3。证据：`.tmp/static-frontend-vps-api/stage-cleanup-capture/summary.json`。阶段冻结解除，继续原生完成写回工程切片。

2026-10-27：单计划完成写回阶段 stage-cleanup-finish 通过：lint/check、完整unit 73文件624项、真实数据库专项13文件203项、build/seed均0；generation/compliance/share浏览器11通过，1项多风格配置跳过（2.3分钟）。546源码测试及40迁移文件哈希零变化，工件保存。核对PM2 name/cwd/script及本地无待迁移项后仅重启本项目预览；Worker、本机NGINX健康ok=true，中英文首页和后台通过，无远端迁移或发布。D1/PG同组完成合同和真实竞争已验证；实际执行器、跨举报物理恢复、保留期及GC仍未接入，浏览器默认Workers不替代完整VPS或真实对象存储验收。证据：`.tmp/static-frontend-vps-api/stage-cleanup-finish/summary.json`。冻结解除，继续跨举报恢复工程细分。

- 2026-10-27：双环境清理目标来源分类完成阶段验收（624单元、211原生、浏览器11通过/1配置跳过）。增量迁移及预览重启健康通过；跨举报继承和实际恢复执行器仍在实施，未发布远端版本。

- 2026-10-28：双环境跨举报目标继承及完成/准入并发已通过阶段检查、构建及浏览器回归；预览重启健康通过，无新增迁移或远端发布。实际清理执行器及保留期/GC仍在实施。

- 2026-10-28：双环境退款历史与清理退款编排边界已通过阶段检查、构建和浏览器回归；预览重启健康通过，无新增迁移或远端发布。实际对象删除、清理恢复与保留期/GC仍在实施。

- 2026-10-28：双环境 prepared 清理执行器边界已通过阶段检查、构建和浏览器回归；预览重启健康通过，无新增迁移或远端发布。实际接线、清理恢复与保留期/GC仍在实施。

- 2026-10-28：双环境冻结来源哈希准备边界已通过阶段检查、构建和浏览器回归；预览重启健康通过，无新增迁移或远端发布。实际接线、清理恢复与保留期/GC仍在实施。

- 2026-10-28：双环境可空举报记录通知边界已通过阶段检查、构建和浏览器回归；预览重启健康通过，无新增迁移或远端发布。实际接线、清理恢复与保留期/GC仍在实施。

- 2026-10-28：双环境下架决议领域边界已通过阶段检查、构建和浏览器回归；预览重启健康通过，无新增迁移或远端发布。实际接线、清理恢复与保留期/GC仍在实施。

- 2026-10-28：双环境提交后下架决议效果边界已通过阶段检查、构建和浏览器回归；预览重启健康通过，无新增迁移或远端发布。实际接线、清理恢复与保留期/GC仍在实施。

- 2026-10-28：后台下架实际POST已切换持久决议，双库66项HTTP合同和124项相关回归通过。同动作完成重放返回持久状态，不重复副作用；反动作返回冲突。默认Workers浏览器与阶段全检正在准备，公平恢复及保留期/GC仍待实施。

- 2026-10-28：后台下架真实HTTP接线已通过阶段检查、构建和浏览器回归；预览重启健康通过，无新增迁移或远端发布。公平清理恢复、保留期/GC及完整VPS装配仍在实施。

- 2026-10-28：下架恢复原生存储阶段 stage-takedown-recovery-store 通过：lint/check/unit/build均exit0；unit Test Files  76 passed (76)；Tests  683 passed (683)；恢复及直接关联原生专项 Test Files  4 passed (4)；Tests  41 passed (41)；608源码测试及42SQL冻结零变化。本组只新增未接线store，不改变实际HTTP/页面，复用上一HTTP阶段浏览器实证，没有重复运行，也不证明未来runner/Cron。PM2归属与无待迁移核对后仅重启本项目预览；Worker及本机NGINX健康、中英文首页/后台通过。本地仍0029，无新增迁移或远端发布。候选、原子尝试记录、冷却窗口竞争已验收，自动公平执行、Workers/VPS接线、retention/GC仍待后继工程拆分。证据：`.tmp/static-frontend-vps-api/stage-takedown-recovery-store/summary.json`。阶段冻结解除。

- 2026-10-28：下架恢复执行器阶段 stage-takedown-recovery-runner 通过：lint/check/unit/build均exit0；unit Test Files  76 passed (76)；Tests  683 passed (683)；恢复及直接关联原生专项 Test Files  3 passed (3)；Tests  49 passed (49)；614源码测试及42SQL冻结零变化。本组新增未接线内部runner，不改变实际HTTP/页面，复用上一HTTP阶段浏览器实证，没有重复运行，也不证明未来Cron接线。PM2归属与无待迁移核对后仅重启本项目预览；Worker及本机NGINX健康、中英文首页/后台通过。本地仍0029，无新增迁移或远端发布。内部公平批次执行及失败隔离已验收；Workers/VPS真实入口接线、retention/GC仍待后继工程拆分。证据：`.tmp/static-frontend-vps-api/stage-takedown-recovery-runner/summary.json`。阶段冻结解除。

- 2026-10-28：真实Workers运行时支撑阶段 stage-workers-runtime-support 通过：lint/check/unit/build均exit0；unit Test Files  76 passed (76)；Tests  683 passed (683)；真实Workers支撑 Test Files  1 passed (1)；Tests  4 passed (4)；624源码/测试/配置及42SQL冻结零变化。本组新增运行时支撑与独立test:workers测试入口，不改变实际HTTP/页面，复用上一HTTP阶段浏览器实证，没有重复运行，也不证明未来恢复Cron接线。PM2归属与无待迁移核对后仅重启本项目预览；Worker及本机NGINX健康、中英文首页/后台通过。本地仍0029，无新增迁移或远端发布。真实默认Worker迁移、D1/R2、现有scheduled及后台故障观测以实际支撑用例为准；恢复业务seed/平台提取/第五waitUntil接线、完整VPS与retention/GC仍待后继工程拆分。证据：`.tmp/static-frontend-vps-api/stage-workers-runtime-support/summary.json`。阶段冻结解除。

- 2026-10-28：默认 Workers 已接入独立定时下架恢复；真实构建三场景业务红转绿，覆盖原生维护故障隔离、缺举报历史与重放幂等。组末回归和预览重启待执行；完整 VPS、保留期/GC及外部服务验收仍在实施。

- 2026-10-28：默认Workers下架恢复阶段 stage-workers-takedown-recovery 通过：lint/check/unit/原生/build/Workers/seed均exit0；unit Test Files  76 passed (76)；Tests  683 passed (683)；原生 Test Files  6 passed (6)；Tests  121 passed (121)；真实Workers Test Files  4 passed (4)；Tests  11 passed (11)；生成/举报/分享浏览器1 skipped、11 passed (2.3m)。629源码/测试/配置及42SQL冻结零变化。本轮浏览器未记录session load failed；此前会话故障状态仍由S52.2验收。核对PM2归属及无待迁移后只重启本项目预览，Worker和本机NGINX健康、中英文首页/后台通过，本地仍0029，无新增迁移/远端发布。默认scheduled第五独立waitUntil的真实业务red→构建green，以及真实R2未知hash/退款/冻结身份/维护故障隔离/缺报告/重复执行证据以29.4原raw为准；完整VPS、retention/GC、远端R2/S3和真实发信仍未闭合。证据`.tmp/static-frontend-vps-api/stage-workers-takedown-recovery/summary.json`，冻结解除。

2026-10-28：上传保留期认领阶段 stage-retention-upload-claim 通过：lint/check/unit/原生/build/Workers均exit0；unit Test Files  76 passed (76)；Tests  683 passed (683)；原生 Test Files  7 passed (7)；Tests  117 passed (117)；真实Workers Test Files  5 passed (5)；Tests  14 passed (14)。638源码/测试/配置及42SQL冻结零变化。核对PM2归属及无待迁移后仅重启本项目预览，Worker/本机NGINX健康、中英文首页/后台通过；本地仍0029，无新迁移/远端发布。本组只新增未接线上传claim及共用校验，HTTP/页面无变更，复用29.4阶段浏览器证据，不重复seed/browser；本轮全Workers覆盖原默认下架恢复及新D1真实绑定批次兼容。原生并发、成片认领、finish/执行/恢复、跨kind继承、默认retention接线、GC及完整VPS仍后继，不能以此证明自动到期删除完成。证据`.tmp/static-frontend-vps-api/stage-retention-upload-claim/summary.json`；冻结解除。

2026-10-28：上传到期目标继承阶段 stage-retention-inheritance 通过：lint/check/unit/原生/build/Workers/seed与浏览器均exit0；unit Test Files  76 passed (76)；Tests  683 passed (683)；原生 Test Files  14 passed (14)；Tests  205 passed (205)；真实Workers Test Files  6 passed (6)；Tests  16 passed (16)；生成/举报/分享/设置浏览器20 passed、1 skipped（4.5m）。656源码/测试/配置及42SQL冻结零变化。双库上传到期目标继承、损坏资格与原生回滚、真实认领/捕获及注销/捕获竞争、部分对象失败恢复、新工厂重放和默认scheduled真实R2执行已分别验收；并修复D1注销未沿可信命令时间作废积分与空哈希阻断统计错误。核对PM2归属及无待迁移后仅重启本项目预览，Worker/本机NGINX健康、中英文首页/后台通过；本地仍0029，无新迁移或远端发布。邮件只验证未配置时skipped，不代表真实发信；A到期执行器、默认retention接线、成片认领、finish/恢复、无生成只读进展、GC与完整VPS仍后继，不能将Aprepared及对象在场冒充A物理失败。证据`.tmp/static-frontend-vps-api/stage-retention-inheritance/summary.json`；冻结解除。

2026-10-29：生成器的会话失败门禁及身份隔离已通过真实浏览器验证；服务商完成后的余额刷新失败保留结果并显示重试。媒体保留期执行器与恢复候选已完成双库合同，默认定时清理接线与GC仍在实施。Redis API原子限流及有界连接通过真实依赖专项，完整Node宿主503接线待后继验收。

2026-10-29：NanoAPI列表缺字段、重复游标及五页截断时停止付费创建；21项单元测试通过。双库GC权威保护与revision CAS的10项专项通过，对象执行及默认GC仍待接线，完整服务商不确定提交恢复仍未完成。

2026-10-29：默认Workers对象GC完成真实R2跨页、引用保护、维护失败隔离及尾页重扫验证。账单4项与订单2项故障恢复浏览器通过；812单元、103原生集成及23Workers通过，本地0030迁移及预览重启健康通过。提交计划schema和注销退休完成；原生提交执行抢占、消费者/DLQ、独立到期恢复及完整VPS入口仍在实施。

支付结果故障恢复已完成：真实3业务RED后3浏览器GREEN，原主动查单和幂等回归保留。本阶段812单元/259原生/11浏览器及构建通过，771源文件/44SQL冻结零变化，本地预览仍0030，已重启健康。原生VPS宿主、失败扫描与服务商闭环继续实施。

2026-10-29 stage-settings-preflight-scanner-final-browser PASS：815单元、43真实PG/Redis、8真实浏览器与lint/check/build/seed均通过；未改Workers复用24项SHA实证。780源码配置及44SQL冻结零变化，仅own预览重启及9项健康通过，本地0030无待迁移，未远端部署。此前两次类型检查及一次文案键测试失败完整保留，最终浏览器8/8。账户设置故障恢复与会话退出竞态已验收；原生HTTP、收据持久化、真实进程恢复继续实施。证据 `.tmp/static-frontend-vps-api/stage-settings-preflight-scanner-final-browser/summary.json`。阶段冻结解除。

2026-10-29：联系、举报及登录会话故障恢复完成。阶段 `stage-public-session-start-lease` 通过 lint/check、815 单元、110 原生集成、新构建 24 Workers 与 13 浏览器验收；1 项既有多风格 UI 因当前单风格配置跳过。808 源文件与45份SQL冻结零差异。本项目本地预览仅应用0031、重启及12项健康/页面检查通过。原生VPS完整任务与HTTP宿主尚未完成，不代表远端发布。

2026-10-29：原生双库任务原子启动、共用退出登录及后台权限故障恢复阶段通过 lint/check、819 单元、72 原生集成、构建与13浏览器验收。814源码/测试配置和45SQL冻结零变；本项目预览无待迁移，重启及12健康检查通过。Workers沿用未变化路径的上阶段实际24项证据，不记本轮重跑。原生VPS完整宿主与服务商提交接线仍在实施。证据 `.tmp/static-frontend-vps-api/stage-start-logout-admin-recheck/summary.json`。

2026-10-29：收据应用、原生会话签发、启动真实锁竞争及后台用户页阶段通过 lint/check、819 单元、109 双库集成、构建和17浏览器验收。822源码配置及45SQL冻结零变，预览无待迁移，重启及12健康检查通过。未改Cron/清理路径沿用前阶段24项实际Workers证据，默认签发由真实Workers浏览器登录回归覆盖。完整任务宿主、服务商接线及远端验证继续实施。证据 `.tmp/static-frontend-vps-api/stage-accepted-issuance-admin-users/summary.json`。

2026-10-29：冻结历史读取、可信登录元数据及共享订单动作阶段通过 lint/check、819单元、52双库集成、构建及20浏览器用例。825源码测试配置及45SQL冻结零变，本项目预览无待迁移，重启及12健康检查通过。未变化Cron/清理沿用此前实际24项Workers证据；默认登录由真实Workers浏览器回归。完整VPS宿主及付费提交接线继续实施。证据 `.tmp/static-frontend-vps-api/stage-read-metadata-admin-orders/summary.json`。

2026-10-29：认证工厂、初始提交服务和后台订单/生成/留言/邮件读取/举报故障阶段通过lint/check、819单元、163双库集成、构建及42浏览器验收，零跳过。837源码配置及45SQL冻结零变；本项目预览无待迁移，重启与12健康检查通过。未变Cron沿用既有24项实际Workers证据，非本轮重跑。初始提交服务尚未接jobs，邮件重发、完整VPS宿主及外部Google/支付/存储/发信仍待后继。证据 `.tmp/static-frontend-vps-api/stage-auth-initial-admin-actions/summary.json`。

2026-10-29：Fal 与完整后台工厂阶段通过。845单元、60原生集成及构建复用同产品版本的 typed 阶段实证；本轮重跑 lint/check、4项新增真实Workers与28项浏览器全部通过，旧24项Workers沿用未变化路径的实际证据。849源码配置及45SQL冻结零差异。本地0031、无待迁移，预览重启和12项健康检查通过；未部署远端。完整原生主应用、VPS宿主及Yir/NanoAPI仍待实施。

2026-10-29 `stage-native-http-shared-fal-typed` PASS：全新 lint/check、847单元、181原生集成、构建、29真实Workers、seed和28浏览器均通过，零跳过，无复用检查。862源码配置及45SQL冻结零变化；本项目预览重启和12健康检查通过，本地0031无待迁移或远端发布。首次临时健康脚本缺失已保留错误记录，补复制后仅重跑健康，不重复重启。共享Fal/PG提交、poll读写门、17组主应用工厂及可信元数据通过；完整poll和完整原生宿主仍待完成。证据 `.tmp/static-frontend-vps-api/stage-native-http-shared-fal-typed/summary.json`。

2026-10-29 `stage-fal-poll-native-metadata-typed-final` PASS：全新 lint/check、853单元、368双库集成、构建、31真实Workers、seed与41浏览器全部通过，零跳过，无检查复用；871源码配置及45SQL冻结零变化。仅重启本项目预览，12健康与页面检查通过，本地0031无待迁移，无远端发布。两次类型检查失败及修正保留；最终证据 `.tmp/static-frontend-vps-api/stage-fal-poll-native-metadata-typed-final/summary.json`。共享Fal轮询服务已验收，默认Workers和原生消费者接线仍在后继实施，当前预览仍Wrangler。

2026-10-29：Fal 默认 Workers 与原生 BullMQ 消费轮询、普通支付配置、PostgreSQL 备份及 Yir/Nano 冻结首提合同阶段通过全新 lint/check、860 单元、391 原生集成、构建、32 Workers 和13浏览器验收，零跳过；884源码配置及45SQL冻结零变。本项目预览重启与12健康检查通过，本地0031无待迁移，未发布远端。Fal 已有真实PG/BullMQ及对象存储SDK闭环；Yir/Nano新方法尚未接入完整持久宿主，预览仍为Wrangler。证据 `.tmp/static-frontend-vps-api/stage-fal-consumers-backup-providers-typed/summary.json`。

2026-10-29：Files责任表、原生服务与通知依赖、普通视频配置、可信Umami、D1备份恢复和公共地址纯合同阶段通过全新lint/check、886单元、516双库集成、构建、33真实Workers与13浏览器测试，零跳过；894源码配置及47SQL冻结零变。本项目预览仅应用0032本地迁移，无待迁移，重启与12健康检查通过，未发布远端。预览仍为Wrangler；完整原生宿主、Files后继及跨域地址调用点继续实施。证据 `.tmp/static-frontend-vps-api/stage-files-native-services-urls-typed/summary.json`。

2026-10-29：Files准备/注册认领/收据/ready、原生账户账单媒体与事件组装、mock维护SDK、严格商品映射及公开构建纯合同阶段完成全新lint/check、909单元、757原生集成、构建、33真实Workers和23适用浏览器验收，零跳过；首轮单风格不适用多风格项已单独记录，未当通过。926源码配置及47SQL冻结零变，仅重启本项目预览，12健康检查通过，本地0032无待迁移、本轮无SQL或远端发布。完整原生宿主、Files外发及静态构建继续实施；证据 `.tmp/static-frontend-vps-api/stage-native-route-files-ready-typed/summary.json`。

2026-10-29：跨域安全边界、浏览器公开配置、原生完整后台、Files外发资格及注销退休、PG常规维护和独立公开构建阶段通过全新lint/check、982单元、875双库集成、构建、33真实Workers和23适用浏览器验收，零跳过。957源码配置及47SQL冻结零变，本项目预览无待迁移，重启与12健康检查通过；无远端发布。另存实际VPS公开构建22份HTML证据，但默认Workers公开SSR仍为过渡，完整原生宿主、两阶段生成及最终静态接线继续实施。首轮5项单元失败及12行类型/夹具修正证据保留。阶段证据 `.tmp/static-frontend-vps-api/stage-native-cors-static-public-typed/summary.json`。

2026-10-29 静态前端接线阶段：共用有限静态与网站路由、Cloudflare ASSETS前端、公开分享/资产/SEO有界转发已落地，真实双Wrangler配对与dry-run通过；网络及超时503、未知错误继续抛出。新鲜全库lint/check、116文件1073单元及默认build通过；双来源原生浏览器4项通过，1140文件hash冻结。预览独立状态补0034，仅本项目重启和12健康/页面检查通过。当前567done/55汇总pending，构建编排新增叶另验，完整Workers仍运行；无远端部署。

2026-10-29：双目标完整构建编排、concurrently进程树管理、原生开发seed和统一开发命令已接线。真实Workers完整启动/初始化/停止、隔离项目副本原生三服务/队列消费者/停止通过；NGINX完整静态/API及停机503、PM2独立重启通过。共用Node/Workers SEO转发真实HTTP和配对Workers回归通过。最新静态配对浏览器4项通过，1156源码哈希不变；119文件1078单元、lint/check/build及现有预览重启12健康检查通过。之后补开发私人路径入口，专项和最终基础检查正在重跑；不把较早阶段绿灯当该修正最终结果。默认build/dev切换、PG生产恢复防误目标、完整合同与实际VPS切换仍未验收；真实外部凭据缺口仍保留，无远端部署。

2026-10-30：查单边界及恢复候选阶段完成lint/check、119文件1079单测、build、实际Workers8项和浏览器23项0skip，1189源码配置哈希冻结不变；仅本项目Wrangler预览重启及12健康通过。双库恢复14项、查单与订单HTTP46项、独立库恢复CLI3项已有专项证据。未切换公网原生API/任务宿主，未发布远端；完整双环境最终验收仍待完成。

2026-10-30：支付选择器去除KV平台桥后，stage-payment-provider-boundaries完成lint/check、119文件1080单测、build、实际Workers8项、支付与订阅浏览器11项0skip（1190源码配置哈希冻结）；仅本项目Wrangler预览重启及12健康通过。真实双库支付查单85项、登录与上传审核61项通过；S36.3–S36.5父逐项审阅后验收。未切公网原生宿主或执行远端发布。

2026-10-30：邮件平台桥移除及死信结果修复阶段，stage-email-provider-boundaries-fixed完成lint/check、120文件1081单测、build、实际Workers8项、邮件与告警browser7项0skip（1192哈希冻结）及owned Wrangler重启12健康。原浏览器死信返回{}失败已保留，由真实入账/准入单测RED→GREEN后原用例恢复，不能把首次失败阶段当PASS。邮件79项双库合同沿相同源SHA证据复用。未切公网原生宿主或发布远端。

2026-10-30：已修正新生成任务的双地址职责：签名上传、模板及首提回调指向 API；持久请求计划不改写。完整地址矩阵与真实部署验收仍按双环境任务推进。

2026-10-30：OAuth 已按网站/API 分离规则接线；保留 PKCE、nonce、state 及站内回跳校验。真实 Google 账号联调仍需外部凭据，测试使用独立 RSA 签名与隔离 token/JWKS 响应。

2026-10-30：补齐浏览器成片播放、下载、跨来源分享截帧及诊断的 API 地址接线，分享链接固定网站。新增真实双来源成片/JPEG 分享与诊断浏览器验收；全量交付仍按双环境任务收口。

- 跨来源登录和归因：共用登录表单、受限请求字段及撤回同意语义已接入，专项验收证据见双环境任务包。

- 健康诊断：Workers 已接 D1 必要表只读探针，原生保留 PostgreSQL/Redis 就绪检查；故障与恢复验收见双环境任务包。

2026-10-30：双环境本地完整验收已通过。Workers与VPS各139项完整浏览器通过、1项既有单风格跳过，另各7项独立双来源通过。最新Redis故障分类修复后重新通过1172单元、16集成、三种构建和双环境相关浏览器；此前359文件集成按358不变绿文件加修正文件7项记录，未伪称再次全量运行。前端单独发布、API/任务交叉停启、真实Redis AOF停启和三个精确崩溃窗口均通过，未知服务商结果不盲目重提。手写源码536文件均少于500行。实际R2、公网原生切换及外部服务联调仍未完成，现有预览保持Wrangler；详见验收记录（本地记录：`.rope/issues/static-frontend-vps-api/e2e.md`）。

- 实例配置统一为 `.env` / `.env.example`；开发、构建和支付工具共用读取方式，Cloudflare 同步跳过主机参数与 VPS 凭据。
