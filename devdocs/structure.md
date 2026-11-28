# 查看项目结构

先按任务定位入口。页面在 `src/routes/`，业务规则在 `src/server/`，站点差异在配置、文案和素材目录。独立浏览器工具的首页组件及样式放在 `src/content/`，通过 `site-ui.tsx` 接入；文案工厂只保留纯数据。公开模型和预编译浏览器模块放在 `public/`。具体接法见[工具首页开发说明](development.md#使用独立的浏览器工具首页)。

## 文件树

下列树展示维护入口。业务目录按模块归纳；依赖、生成文件与测试工件只记录用途。

```text
shrimpreel-starter/
├── AGENTS.md                         # 通用工作约定、安全红线与任务入口
├── CLAUDE.md                         # 引用 AGENTS.md 的 Claude 入口
├── README.md                         # 英文介绍、建站与部署操作入口
├── README.zh-CN.md                   # 中文介绍、建站与部署操作入口
├── ROADMAP.md                        # 进度、验证状态与规划
├── CHANGELOG.md                      # 版本历史
├── SECURITY.md                       # 安全问题报告方式
├── LICENSE                           # MIT 许可证
├── .tasks/                           # 可执行任务清单、审核记录与进度日志
├── devdocs/                          # 公开、通用的项目开发文档
│   ├── mengcast-cli.md              # 配音、单镜头生成与节目合成
│   ├── development.md               # 环境、开发流程与站点定制
│   ├── editorial-production.md      # 萌宠联播采编、制作与发布的生命周期
│   ├── template-maintenance.md      # 按需模板维护、来源及同步分层
│   ├── upstream-features.md          # 文章、统计、手机传图、成片处理与支付风险
│   ├── architecture.md              # 核心业务机制与服务商实现
│   ├── runtime-contracts.md         # 浏览器故障与原生运行合同
│   ├── maintainability.md           # 定向可维护性检查方法与结果入口
│   ├── testing.md                   # 检查、单元测试与浏览器验收
│   ├── operations.md                # 启动、构建、重启、部署与维护
│   ├── vps-preview.md               # VPS 预览的通用维护要求与验证
│   ├── troubleshooting.md           # 已知问题与验证方法
│   ├── writing.md                   # 内容组织与清晰表达规范
│   ├── structure.md                 # 本文件：文件树与关键入口
│   ├── env.md                       # 环境变量、密钥与站点配置
│   ├── payments.md                  # 支付接入、事件契约与 sandbox
│   ├── subscriptions.md             # 订阅配置与操作
│   ├── SEO_AUDIT.md                 # SEO 规则与审计说明
│   └── SAAS_VIDEO_FEATURES.md        # 功能建议与规划背景
├── references/                       # 可公开的外部参考资料
│   ├── news-production/              # 按生命周期整理的教材、课程和手册
│   │   ├── public-demo.md            # 三期示例新闻的事实来源和图片、视频署名
│   │   └── source-notes.md           # 来源链接、可查阅范围与知识要点
│   └── index.md                     # 保存方法、来源登记与资料索引
├── .rope/                            # 本地需求与架构过程记录，Git 忽略
├── .local/                           # 本机和私有资料，不入库
│   ├── devdocs/                     # 本机开发与运维记录
│   │   └── index.md                 # 本机记录入口，按环境维护
│   └── references/                  # 私有外部参考资料
├── src/
│   ├── blank-site/                  # 默认空白站的中英文 HTML 与健康文件
│   ├── build/                       # 实例环境读取、公开配置、构建角色及静态产物
│   │   ├── static-server.ts         # 预渲染服务入口；构建使用严格 SSR，开发保留既有 handler
│   │   ├── static-render.ts         # 等待组件完成，保留注水与响应信息，传播原始渲染异常
│   │   └── static-site-assets.ts    # 纯静态404、健康、SEO辅助文件及Assets响应头
│   ├── runtime/                     # 原生配置、独立API/任务进程、共用编译分享加载及有限静态宿主
│   ├── config/site.ts               # 品牌、套餐、文章、风格与模型配置
│   ├── config/pages.ts              # 公开页面、模式可用性与收录规则
│   ├── content/                     # 站点层：双语纯文案及独立 UI 入口
│   │   ├── en.ts                   # 英文内容组装与 Content 类型
│   │   ├── site-ui.tsx             # 可选 Home、Nav、Footer；不进入纯文案依赖链
│   │   ├── en/
│   │   │   ├── account.ts           # 英文登录、账户与账单文案
│   │   │   └── legal.ts             # 英文法务、隐私与退款文案
│   │   ├── zh.ts                   # 中文内容组装，受 Content 类型约束
│   │   └── zh/
│   │       ├── account.ts           # 中文登录、账户与账单文案
│   │       └── legal.ts             # 中文法务、隐私与退款文案
│   ├── components/                  # 共用界面组件
│   │   └── SiteFrame.tsx           # 公开外壳；定制导航页脚及完整模式状态提示
│   ├── lib/                         # i18n、请求、归因与浏览器工具
│   │   ├── umami-tracker.ts        # 首屏与切页的统计 URL 片段处理
│   │   ├── site-links.ts           # 站点链接的语言、页面过滤与首页行动目标
│   │   ├── dashboard-identity.tsx  # 路由拆包后仍共享的布局身份Context
│   │   ├── application-mode.ts       # 编译期静态与完整应用能力选择
│   │   ├── public-configuration.ts   # 浏览器固定API地址、导航与跨域凭据策略
│   │   ├── session-state.ts        # 会话状态、普通刷新及重新登录与退出并发隔离
│   │   └── remote-data.ts          # 按账号与身份代次隔离的查询状态和 React hook
│   ├── shared/
│   │   ├── public-configuration.ts # 网站基础配置与完整应用API配置合同
│   │   ├── private-shells.ts        # 构建和运行时共用的有限私人壳路径
│   │   ├── sitemap.ts               # 静态文件与完整应用共用的双语sitemap XML生成
│   │   ├── static-artifact-pages.ts # 构建生成与运行时校验共用的页面产物映射
│   │   ├── security-policy.ts       # 构建和运行时共用的安全策略
│   │   ├── urls.ts                 # 网站、API、媒体及回调地址合同
│   │   └── contracts.ts            # 浏览器与后端共用的公开数据类型
│   ├── routes/
│   │   ├── __root.tsx               # 根布局、全局 head 与错误页
│   │   ├── {-$locale}/              # 带可选语言前缀的公开页与个人中心
│   │   └── admin/                   # 中文管理后台
│   ├── server/
│   │   ├── http-application.ts      # 十七路由组、安全边界及可信来源CORS
│   │   ├── job-recovery.ts          # 漏投、超时及持久提交恢复
│   │   ├── app.ts                   # 公共中间件与 API 路由组装
│   │   ├── auth-dependencies.ts     # 原生认证能力装配与每次登录配置读取契约
│   │   ├── billing-query-store.ts  # 本人流水、到期积分、余额、订单及订阅首单查询
│   │   ├── checkout-store.ts       # 服务端下单、会话、失败标记与语言写入契约
│   │   ├── referral-query-store.ts # 邀请码认领、精确碰撞及本人汇总契约
│   │   ├── reconcile-store.ts      # 查单条件认领、复核与节流结果契约
│   │   ├── subscription-account-store.ts # 本人最新/有效订阅及取消标记契约
│   │   ├── routes/
│   │   │   ├── auth.ts              # Google、开发登录与登出接口
│   │   │   ├── generation-create.ts # 图片上传、生成创建与扣费入队
│   │   │   ├── generations.ts       # 生成归属、视频读取、删除与分享
│   │   │   ├── credits.ts           # 积分查询、邀请与兑换
│   │   │   ├── checkout.ts          # 服务器定价与下单
│   │   │   ├── subscriptions.ts     # 订阅查询、取消、恢复与门户
│   │   │   ├── orders.ts            # 账单归属与主动查单
│   │   │   ├── mock-payments.ts     # 仅限本机开发的模拟支付事件
│   │   │   ├── webhooks.ts          # 支付签名与视频任务回调
│   │   │   ├── contact.ts           # 联系表单与内容举报
│   │   │   ├── account.ts           # 账户导出、注销与会话撤销
│   │   │   ├── dev-maintenance.ts   # 仅限本机开发的维护验证入口
│   │   │   ├── media.ts             # 模板、签名上传与分享媒体
│   │   │   └── diagnostics.ts       # 报告与访问统计
│   │   ├── platform/
│   │   │   ├── native-*.ts          # 原生账户、账单、媒体、事件、完整后台与通知组装
│   │   │   ├── workers-*-routes.ts # 默认Workers路由装配；共用工厂在routes与admin-routes
│   │   │   ├── workers-settings.ts # D1/KV设置读取与后台保存装配
│   │   │   ├── workers-notifications.ts # 查询、邮件、管理员与聊天默认装配
│   │   │   ├── workers-alerts.ts # 默认健康统计、邮件和KV告警能力
│   │   │   ├── workers-media.ts # R2到共用流响应的默认桥
│   │   │   ├── workers-http.ts # Workers限流、开发资格、旧审计和语言写入
│   │   │   ├── d1-single-jobs.ts      # D1三家单阶段持久首提与只读轮询
│   │   │   ├── d1-yir-jobs.ts         # D1场景、Files与视频持久流程组装
│   │   │   ├── postgres-takedown-resolution.ts # PG决议、审计及对象清理完整组合
│   │   │   ├── contracts.ts         # 普通配置、运行时能力与必需能力校验
│   │   │   ├── cache.ts             # 缓存契约与显式告警去重保证
│   │   │   ├── cloudflare-cache.ts  # KV缓存与最佳努力去重
│   │   │   ├── redis-api.ts        # API有界连接、命令等待及显式关闭
│   │   │   ├── redis-errors.ts     # 无连接依赖的Redis故障类型，共用HTTP精确映射503
│   │   │   ├── redis-rate-limit.ts # 项目与策略隔离的Lua原子限流
│   │   │   ├── redis-cache.ts      # 独立用途缓存与原子告警去重
│   │   │   ├── queue.ts            # 内部消息校验与平台无关分发
│   │   │   ├── cloudflare-queue.ts # Workers确认、退避与死信生命周期
│   │   │   ├── rate-limit.ts        # 必需Cloudflare限流能力适配
│   │   │   ├── storage.ts           # HTTP 条件与范围读取的流对象契约
│   │   │   ├── cloudflare-storage.ts # 原生 R2 流适配
│   │   │   ├── s3-storage.ts        # SDK流适配、PUT独立期限、条件拒绝与强ETag范围恢复
│   │   │   ├── d1-takedown-resolution.ts # D1决议六能力、审计与完整通知组合
│   │   │   ├── workers-takedown.ts # 默认 Workers 的 D1、R2及通知完整装配
│   │   │   └── database/
│   │   │       ├── contracts.ts     # 共用数据库操作能力
│   │   │       ├── d1.ts            # D1 参数绑定查询与写入适配
│   │   │       ├── generation-guards.ts # D1同批账户、上传和每日额度断言
│   │   │       ├── d1-referral-ledger.ts # D1注册绑定、付款奖励与退款回收语句
│   │   │       ├── errors.ts        # 精确约束身份与原异常识别
│   │   │       ├── transactions.ts  # 领域账务步骤与账户声明
│   │   │       ├── d1-transactions.ts # D1 原子账务批次
│   │   │       ├── postgres.ts      # 原生 PostgreSQL 绑定读写
│   │   │       ├── postgres-pool.ts # 连接池取连接故障诊断
│   │   │       ├── postgres-transactions.ts # 专用连接事务与错误保留
│   │   │       ├── account-locks.ts # 多账户固定顺序加锁
│   │   │       ├── postgres-credits.ts # 加锁入账、扣费与单账户到期基础
│   │   │       ├── postgres-refunds.ts # 生成失败原路退款与旧任务兼容
│   │   │       ├── postgres-expiry.ts # 到期、订阅对齐与订单优先回收
│   │   │       ├── subscription-grant-write.ts # 无事件月度补发、候选读取及原子游标
│   │   │       ├── subscription-state-write.ts # 状态、有效期及事件原子提交
│   │   │       ├── subscription-snapshot.ts # 固定订阅快照比较及D1同批断言
│   │   │       ├── payment-event-write.ts # 平台内部支付事件写入构造
│   │   │       ├── payment-store.ts  # 支付事件、账务、订单与推荐奖励原子提交
│   │   │       ├── account-identity-locks.ts # 注册与注销共用的有序身份事务锁
│   │   │       ├── postgres-signup-store.ts # 身份重定位、账户锁与PG原子注册
│   │   │       ├── account-export-store.ts # 本人数据投影、D1快照与PG只读可重复读
│   │   │       ├── postgres-account-deletion-store.ts # 身份锁与PG注销事务
│   │   │       ├── d1-account-deletion-store.ts # 注销资格复核、全额回收与会话原子撤销
│   │   │       ├── d1-signup-store.ts # 身份、注销记录断言与原子注册赠送
│   │   │       ├── d1-session-store.ts # 同语句有效账户资格、会话加载及精确撤销
│   │   │       ├── postgres-session-store.ts # 账户锁内检查资格、创建及精确撤销会话
│   │   │       ├── generation-access-store.ts # 固定双库SQL及本人访问写入条件
│   │   │       ├── generation-completion-store.ts # 双库完成资格、有效输出及成本补记
│   │   │       ├── cleanup-refund-identity-store.ts # 清理退款当前身份的双库单语句读取
│   │   │       ├── media-cleanup-query-store.ts # 清理快照的双库原生只读定位
│   │   │       ├── postgres-takedown-recovery-store.ts # PostgreSQL原生候选及条件尝试记录
│   │   │       ├── d1-takedown-recovery-store.ts # 下架到期轮转与条件尝试时间写入
│   │   │       ├── d1-media-cleanup-report-store.ts # 原子批次冻结举报动作与来源
│   │   │       ├── d1-media-gc-store.ts # D1有效媒体与未完成责任保护、分页CAS
│   │   │       ├── postgres-media-gc-store.ts # PostgreSQL同义原生保护与分页CAS
│   │   │       ├── d1-media-retention-upload-store.ts # D1 到期上传原子认领
│   │   │       ├── d1-media-retention-output-store.ts # D1 到期成片原子认领
│   │   │       ├── d1-media-retention-finish-store.ts # D1 到期计划核验与原子完成
│   │   │       ├── d1-media-retention-recovery-store.ts # D1到期责任轮转与条件尝试认领
│   │   │       ├── d1-media-retention-candidate-store.ts # D1上传和成片到期只读候选
│   │   │       ├── media-retention.ts # 两库保留期原生能力装配
│   │   │       ├── d1-media-cleanup-capture-store.ts # 目标与逻辑标记原子捕获
│   │   │       ├── d1-media-cleanup-finish-store.ts # 稳定资格批次完成写回
│   │   │       ├── postgres-media-cleanup-finish-store.ts # 目标行锁后复核及事务收尾
│   │   │       ├── postgres-media-cleanup-capture-store.ts # 共用哈希及媒体锁后的当前目标捕获
│   │   │       ├── postgres-media-cleanup-report-store.ts # 原生事务及举报认领锁
│   │   │       ├── postgres-media-retention-upload-store.ts # PostgreSQL 到期上传原子认领
│   │   │       ├── postgres-media-retention-output-store.ts # PostgreSQL 到期成片原子认领
│   │   │       ├── postgres-media-retention-finish-store.ts # PostgreSQL 到期计划锁定核验与原子完成
│   │   │       ├── postgres-media-retention-recovery-store.ts # PostgreSQL到期责任轮转与条件尝试认领
│   │   │       ├── postgres-media-retention-candidate-store.ts # PostgreSQL上传和成片到期只读候选
│   │   │       ├── media-cleanup-operation-locks.ts # 清理操作稳定事务锁键
│   │   │       ├── billing-query-store.ts # 双库固定查询、数字聚合及账户过滤
│   │   │       ├── checkout-store.ts # 双库下单写入与仅待付款失败更新
│   │   │       ├── referral-query-store.ts # 双库条件认领、精确索引识别及数字汇总
│   │   │       ├── reconcile-store.ts # 双库原子查单认领与最新订单返回
│   │   │       ├── subscription-account-store.ts # 双库有效订阅查询与本人条件更新
│   │   │       ├── admin-audit-store.ts # 独立后台动作审计原生追加
│   │   │       ├── admin-order-query-store.ts # 后台订单列表、详情摘要与动作预检
│   │   │       ├── admin-stats-store.ts # 后台收入、成本与待办原生聚合
│   │   │       ├── admin-generation-query-store.ts # 后台任务列表与输出对象定位
│   │   │       ├── admin-operations-store.ts # 留言、支付事件摘要与审计原生查询
│   │   │       ├── admin-takedown-query-store.ts # 举报关联排障与期限排序查询
│   │   │       ├── admin-email-query-store.ts # 邮件摘要、搜索与分页原生查询
│   │   │       ├── email-outbox-store.ts # 双库发件箱入箱事务、领取与条件写回
│   │   │       ├── notification-query-store.ts # 通知对象读取、举报提醒候选和阶段推进
│   │   │       ├── health-query-store.ts # 健康告警十项原生统计查询
│   │   │       ├── takedown-create-store.ts # 举报固定字段写入与分享编号定位
│   │   │       ├── d1-upload-write-store.ts # D1上传预约、激活与阻断复核
│   │   │       ├── postgres-upload-write-store.ts # PG上传预约和激活的原生事务
│   │   │       ├── media-hash-locks.ts # 上传及下架共用的媒体哈希事务锁
│   │   │       ├── d1-admin-redeem-store.ts # 兑换码管理与审计同批提交
│   │   │       ├── postgres-admin-redeem-store.ts # 兑换码管理原生事务与首次停用行锁
│   │   │       ├── admin-redeem-query-store.ts # 兑换码列表与固定十列导出查询
│   │   │       ├── admin-referral-query-store.ts # 邀请排行、近期记录与完整总计查询
│   │   │       ├── admin-report-query-store.ts # 经营报表聚合与订单固定列导出查询
│   │   │       ├── contact-message-store.ts # 双库留言单行绑定与原始异常
│   │   │       ├── visit-stats-store.ts # 双库原子UPSERT访问计数
│   │   │       ├── d1-admin-user-mutation-store.ts # 用户状态、会话撤销与审计同批提交
│   │   │       ├── postgres-admin-user-mutation-store.ts # 用户行锁、会话撤销与审计同事务
│   │   │       ├── admin-user-query-store.ts # 后台用户原生查询与受控筛选
│   │   │       ├── settings-store.ts # 原生设置行与修改元信息读取
│   │   │       ├── d1-settings-save-store.ts # 完整快照比较、设置审计与版本同批提交
│   │   │       ├── postgres-settings-save-store.ts # 设置锁、审计与版本原生事务
│   │   │       ├── d1-generation-create-store.ts # 任务、准入、扣费及返回行同批提交
│   │   │       ├── d1-generation-failure-store.ts # 批内身份与分配断言、失败退款及完整证明
│   │   │       ├── postgres-generation-create-store.ts # 日额度、账户及上传锁后的原子创建
│   │   │       ├── postgres-generation-failure-store.ts # 账户与任务行锁、失败退款及完整证明
│   │   │       ├── d1-redeem-store.ts # 兑换资格和奖励完整快照、同批入账
│   │   │       ├── postgres-redeem-store.ts # 账户及兑换码行锁、兑换与账务原子提交
│   │   │       ├── d1-admin-credit-store.ts # 后台调整、补单及审计同批提交
│   │   │       ├── postgres-admin-credit-store.ts # 后台调整、补单及账户锁审计事务
│   │   │       ├── d1-refund-store.ts # D1 原子快照校验、退款与后台审计
│   │   │       └── postgres-refund-store.ts # PG 锁后退款计算与后台审计同事务
│   │   ├── account-deletion.ts      # 注销预检、分页媒体清理及最终原子提交
│   │   ├── http-context.ts         # 双宿主中性会话与能力变量
│   │   ├── http-dependencies.ts    # 固定能力与逐请求装配的共用选择器
│   │   ├── image-type.ts           # 图片魔数识别纯函数
│   │   ├── backup-contract.ts      # 备份完成结果，不携带连接绑定
│   │   ├── accounts/                # 注册与注销的明确领域能力
│   │   │   ├── export-store.ts      # 本人数据13个快照分区的中性合同
│   │   │   ├── deletion-store.ts    # 媒体前预检、最终身份与注销提交契约
│   │   │   ├── signup-store.ts      # 注册命令、快照与原子注册能力
│   │   │   └── session-store.ts     # 令牌哈希、原子会话资格及加载撤销契约
│   │   ├── generations/             # 生成任务的具体原生能力
│   │   │   ├── video-job-handlers.ts  # 双平台持久provider与阶段分派
│   │   │   ├── yir-jobs.ts            # 双平台Yir阶段服务与协议组装
│   │   │   ├── workers-video-jobs.ts  # Workers原生能力及完整付费任务装配
│   │   │   ├── access-store.ts      # 本人生成查询、分享字段及上传定位具体契约
│   │   │   ├── creation-store.ts     # 固定创建命令及事务内任务结果
│   │   │   ├── completion-store.ts   # 完成写回资格与当前有效成片契约
│   │   │   ├── failure-store.ts      # 失败命令、原子退款及完整历史证明
│   │   │   ├── submission-store.ts   # 冻结计划、启动认领及持久收据事实
│   │   │   └── submission-application-store.ts # 收据应用的完整live资格命令
│   │   ├── signup-policy.ts         # 身份、资料与注册权益共用纯政策
│   │   ├── redeem-policy.ts         # 兑换资格优先级、积分与有效期纯政策
│   │   ├── redeem-store.ts          # 兑换命令、权益快照与原子执行接口
│   │   ├── admin-credit-store.ts    # 后台积分操作命令、稳定审计与原子能力
│   │   ├── admin-credit-adjustment.ts # 调整输入规则、固定时间及单次操作键
│   │   ├── admin-order-payment.ts   # 补单事务入口与提交后通知
│   │   ├── generation-create.ts     # 原子创建后入队、入队失败原生退款补偿
│   │   ├── generation-failure.ts    # 原生退款提交后的单次任务通知
│   │   ├── credits.ts               # 积分流水、批次、扣费与退回
│   │   ├── orders.ts                # 支付事件核对与幂等入账
│   │   ├── order-payment.ts         # 双数据库共用一次性付款规则
│   │   ├── order-refund-policy.ts   # 共用退款比例、封顶与输入契约
│   │   ├── order-refund.ts          # 双数据库共用退款事件处理
│   │   ├── order-payment-helpers.ts # 共用核价、订单查询与可选账务步骤
│   │   ├── order-subscription-start.ts # 订阅首付与首批积分
│   │   ├── order-subscription-renewal.ts # 订阅续费与当期批次
│   │   ├── order-subscription-renewal-policy.ts # 共用续费核价、周期与命令计划
│   │   ├── order-subscription-state-policy.ts # 订阅乱序、套餐与周期校正纯计划
│   │   ├── order-subscription-state.ts # 订阅状态与批次到期校正
│   │   ├── subscription-grant-policy.ts # 单月补发资格、过期跳过与游标计划
│   │   ├── subscription-grants.ts  # 共用扫描、逐月重读与有界补发恢复
│   │   ├── subscriptions.ts        # 订阅周期、查询及维护入口
│   │   ├── reconcile.ts             # 主动查单与补偿
│   │   ├── payments/                # 支付商适配与付款持久化端口
│   │   ├── video/                   # fal、yir、NanoAPI 与 mock 适配
│   │   ├── jobs.ts                  # 队列、死信与定时任务
│   │   ├── admin.ts                 # 后台接口组装、管理员中间件与运营操作
│   │   ├── admin-routes/
│   │   │   ├── users.ts             # 后台用户查询、积分与账号状态操作
│   │   │   ├── orders.ts            # 后台订单、查单、退款与补单
│   │   │   ├── stats.ts             # 后台统计、设置与配置摘要接线
│   │   │   ├── operations.ts # 留言、支付事件与审计HTTP及原子状态接线
│   │   │   ├── takedowns.ts # 举报原生查询、持久决议HTTP及Workers装配
│   │   │   ├── emails.ts # 邮件摘要、原生重试HTTP与独立审计
│   │   │   └── generations.ts       # 后台任务查询、私有预览与失败操作
│   │   ├── config-health.ts         # 无 import 的配置检查规则
│   │   ├── admin-audit-store.ts # 可信独立动作审计具体命令
│   │   ├── admin-order-query-store.ts # 后台订单查询与时间线具体契约
│   │   ├── admin-stats-store.ts # 后台统计时间边界及数值契约
│   │   ├── admin-generation-query-store.ts # 后台任务筛选与输出定位契约
│   │   ├── admin-operations-store.ts # 后台留言、支付事件及审计查询契约
│   │   ├── admin-takedown-query-store.ts # 举报原生只读结果契约
│   │   ├── admin-email-query-store.ts # 邮件摘要只读契约
│   │   ├── admin-redeem-store.ts # 兑换码创建、首次停用命令及列表导出查询契约
│   │   ├── admin-referral-query-store.ts # 邀请统计只读结果合同
│   │   ├── admin-report-query-store.ts # 经营报表与订单导出结果合同
│   │   ├── contact-message-store.ts # 联系留言可信写入契约
│   │   ├── visit-stats-store.ts # 访问五维联合键计数契约
│   │   ├── admin-user-mutation-store.ts # 后台用户状态与角色具体动作
│   │   ├── admin-user-query-store.ts # 后台用户列表与详情查询契约
│   │   ├── settings.ts              # 运营参数与缓存
│   │   ├── settings-admin-routes.ts # 运营设置原生后台HTTP与权限检查
│   │   ├── settings-schema.ts       # 运营参数定义、严格解析与默认值
│   │   ├── settings-store.ts        # 运营参数原始行与修改元信息契约
│   │   ├── probes.ts                # 服务商与绑定连接检查
│   │   ├── email.ts                 # 发件箱、渠道与重试
│   │   ├── email-outbox-store.ts    # 可信邮件行、批量入箱与领取写回契约
│   │   ├── notification-query-store.ts # 通知查询与举报提醒存储契约
│   │   ├── health-query-store.ts # 统计窗口、纯告警数据与查询契约
│   │   ├── takedown-create-store.ts # 举报创建及分享定位存储契约
│   │   ├── uploads.ts              # 上传校验、审核、预约及对象写入激活
│   │   ├── takedown-resolution-effects.ts # 完成赢家的独立审计及既有通知编排
│   │   ├── takedown-recovery-store.ts # 有界到期候选及原子尝试认领契约
│   │   ├── takedown-recovery.ts # 单页持久恢复与原错隔离聚合编排
│   │   ├── takedown-resolution.ts # 原生认领、持久恢复与两动作共用决议编排
│   │   ├── media-cleanup-prepare.ts # 冻结来源哈希到原生捕获的共用准备编排
│   │   ├── media-cleanup-hash.ts    # 沿冻结来源准备哈希与保留对象读取原错
│   │   ├── media-cleanup-executor.ts # 全量目标授权、退款证明、冻结键删除与完成重放
│   │   ├── cleanup-refund.ts        # 显式身份、原生退款及历史证明编排
│   │   ├── media-cleanup-store.ts   # 清理来源、物理目标、捕获与完成写回契约
│   │   ├── media-gc-store.ts # GC权威保护及分页revision契约
│   │   ├── media-gc.ts # 每前缀逐键保护核验、删除及整页CAS
│   │   ├── media-retention-store.ts # 上传与成片到期认领接口，Workers默认到期维护已接线
│   │   ├── media-retention-finish-store.ts # 仅接计划编号的到期收尾契约
│   │   ├── media-retention-executor.ts # 冻结到期目标逐键删除与失败后恢复
│   │   ├── media-retention-recovery-store.ts # prepared到期责任候选与条件尝试契约
│   │   ├── media-retention-candidate-store.ts # 未到期来源的只读候选接口
│   │   ├── media-retention.ts # 有界公平恢复、到期认领与错误聚合编排
│   │   ├── media-retention-upload-plan.ts # 双库共用冻结上传计划校验
│   │   ├── media-retention-output-plan.ts # 双库共用冻结成片计划自证校验
│   │   ├── upload-write-store.ts   # 上传预约/激活可信命令与具体结果
│   │   ├── email-templates.ts       # 双语邮件模板
│   │   ├── alerts.ts                # 健康检查与告警
│   │   ├── postgres-diagnostics.ts # PostgreSQL 运行日志诊断
│   │   ├── safe-error-stack.ts      # 过滤异常堆栈的敏感内容
│   │   └── backup.ts                # D1 导出与 R2 备份
│   ├── server.ts                    # Worker 请求、API 与任务入口
│   ├── router.tsx                   # TanStack 路由与 SSR 配置
│   ├── workbench/                   # 双语工作台界面、节目预览与猫狗参考图
│   │   ├── api.js                   # 统一请求封装、401 登录跳转与媒体路径工具
│   │   ├── diagnostics.js           # 前后端诊断码、阶段文案与草稿进度渲染
│   │   ├── language.js              # 中英文切换与界面文案本地化
│   │   ├── manual.js                # 手动分镜制作面板与浏览器本地草稿
│   │   ├── production.js            # 声画对照稿、预览播放器与素材卡渲染
│   │   ├── research.js              # 调研来源路径、画面取材记录与依据弹窗
│   │   ├── settings.js              # 设置弹窗表单、栏目 RSS 解析与主播缓存清空
│   │   ├── studio.js                # 工作台入口装配、草稿主视图与状态轮询
│   │   └── demo/                    # 三期公开样例、编排数据与媒体
│   ├── styles.css                   # 共用样式
│   ├── env.d.ts                     # 可选密钥与环境类型补充
│   └── routeTree.gen.ts             # TanStack 自动生成的路由树
├── scripts/
│   ├── build-workbench.ts           # 编译工作台的浏览器资源与 Node 入口
│   ├── editorial-model.ts           # OpenAI 兼容文本模型调用、重试、备用切换与端点校验
│   ├── editorial-plan.ts            # 文本模型选题和声画计划校验
│   ├── editorial-review.ts          # 独立审稿与单次视觉/节奏自动修订
│   ├── editorial-topic-plan.ts      # 主题分析、宽泛栏目源与事件检索编排
│   ├── editorial-topic-news.ts      # Scrappa 新闻/网页检索与原文日期核对
│   ├── editorial-topic-research.ts  # 主题调研留痕与待核问题补查状态
│   ├── editorial-topic-diagnostics.ts # 编排校验原因和步骤关联
│   ├── editorial-research-feeds.ts  # 栏目 RSS/Atom 订阅解析与轮流采样
│   ├── editorial-research-inquiry.ts # 具体事件的追问与补查调度
│   ├── editorial-http.ts            # 公网 HTTPS SSRF 校验、DNS 固定连接与有界响应体读取
│   ├── editorial-discovery.ts       # 全网素材补查、页面媒体解析与魔数校验下载
│   ├── editorial-retry.ts           # 采编调用的重试、超时和按序供应商切换
│   ├── editorial-x.ts               # Scrappa 公开帖子、作者线程与回复
│   ├── editorial-visual-sourcing-schema.ts # 画面取材提示词与响应字段校验契约
│   ├── editorial-visual-sourcing.ts # 逐条新闻的画面需求、补材和选用记录
│   ├── editorial-visual-coverage.ts # 逐段关键画面覆盖检查
│   ├── editorial-workbench-visual.ts # 组装工作台的取材、加工与供应商调用
│   ├── editorial-source-card-template.ts # 广播级静态新闻图卡 HTML/CSS 版式模板
│   ├── editorial-source-card.ts     # 已核实原文摘录遮挡、Chrome 渲染与 FFmpeg 回退
│   ├── editorial-video-excerpt.ts   # 关键帧、原片时间码及本地剪辑
│   ├── editorial-render.ts          # 禁网容器内渲染逐段示意动画
│   ├── editorial-make-shot.ts       # 资料镜头配音与合成
│   ├── mengcast-anchor-cache.ts     # 主播镜头共享缓存隔离键、统计、淘汰与清理
│   ├── mengcast-episode-collect.ts  # RSS 解析、远程请求与单期专题采集草稿落盘
│   ├── mengcast-episode-production.ts # 逐段配音、动画、资料合成、主播缓存复用与合片
│   ├── mengcast-episode.ts          # 本机设置、预览队列与自动节目 HTTP 路由
│   ├── mengcast-subtitles.ts        # 中文广播短句切分与 SRT 字幕生成
│   ├── mengcast-drafts.ts           # 独立节目草稿、历史和旧数据迁移
│   ├── mengcast-diagnostics.ts      # 单期脱敏诊断与运行关联
│   ├── mengcast-diagnostic-report.ts # 通过草稿链接或运行编号查询日志
│   ├── mengcast-public-topics.ts    # 历史独立公开主题采集服务入口
│   ├── mengcast-workbench-auth.ts   # 工作台单管理员登录、会话与同源保护
│   ├── mengcast-workbench-login.ts  # 工作台双语登录页模板
│   ├── mengcast-workbench.ts        # 工作台 HTTP 服务与 CLI 调用
│   ├── mengcast.ts                  # 生成前变速、主播镜头建单与节目导出
│   ├── build.ts                     # 默认纯静态构建与失败传递
│   ├── build-full.ts                # 完整双目标构建编排与公开地址校验
│   ├── dev.ts                       # 统一开发入口
│   ├── development-processes.ts     # 开发进程组与信号管理
│   ├── restore-postgres.ts          # 空 PostgreSQL 数据库恢复
│   ├── create-project.ts            # 单命令从本地 HEAD 创建站点与覆盖入口
│   ├── create-project-git.ts        # 独立模板副本、共同历史与远端检查
│   ├── create-project-files.ts      # 私有文件过滤、发布预检与覆盖保护
│   ├── new-site.ts                 # 兼容旧站点配置命令，默认预览
│   ├── new-site-core.ts            # 共享站点配置变换与人工待办
│   ├── site-config-edit.ts         # 按语法节点定位配置并局部编辑
│   ├── seed-local.ts               # 本地迁移与模板素材上传
│   ├── sync-plan.ts                # 模板同步计划与文件分层
│   ├── sync-secrets.ts             # 密钥同步计划与写入
│   ├── worker-dev.ts               # Wrangler 内存绑定开发与预览入口
│   ├── doctor.ts                   # Workers 部署配置检查
│   ├── nginx-generate.ts           # 从 VPS 构建片段和 API 宿主输入生成 NGINX HTTP 配置
│   ├── doctor-server.ts            # 原生生产 VPS 配置、产物及显式联网检查
│   ├── doctor-r2.ts                # R2 只读列举与显式临时对象读写、清理检查
│   ├── seo-check.ts                # 公开页面 SEO 检查
│   ├── indexnow.ts                 # IndexNow URL 提交
│   ├── restore-d1.ts               # D1 备份恢复
│   ├── migrate-postgres.ts         # PostgreSQL 专用连接迁移与校验和检查
│   ├── webhook-proxy.ts            # 本地支付回调转发
│   ├── *-setup.ts                  # 支付商商品与 webhook 配置
│   └── generate-placeholder-media.ts # 生成站点占位素材
├── tests/
│   ├── fixtures/                   # 非生产示例与测试输入
│   │   ├── site-tool.tsx           # 最小本地选文件首页及定制导航页脚，不含处理算法
│   │   ├── site-tool-content.ts    # 工具示例的双语纯文案与 SEO 数据
│   │   └── site-tool.css           # 由示例 UI 直接导入的样式
│   ├── workers/                    # 完整默认 Worker 的临时真实运行时专项
│   │   ├── retention-inheritance-seed.ts # 真实D1账务、上传认领与未捕获下架计划种子
│   │   ├── retention-inheritance.test.ts # 默认scheduled继承捕获、真实R2删除及重复调度
│   │   ├── retention-output.test.ts # 真实Workers D1成片认领、尾约束回滚及原R2保持
│   │   ├── retention-output-inheritance.test.ts # 默认恢复继承成片冻键并删除真实 R2 对象
│   │   ├── takedown-runtime-fixture.ts # 原生绑定、迁移和受控维护故障
│   │   ├── runtime-support.test.ts # 健康、D1/R2、隔离及 scheduled 结果
│   │   ├── takedown-recovery-seed.ts # 原生扣费、冻结计划及未知哈希媒体种子
│   │   ├── recovery-seed-support.test.ts # 种子初始状态与缺举报历史支撑
│   │   ├── takedown-factory.test.ts # 完整 Env 的生产工厂、R2与通知组合
│   │   ├── takedown-recovery.test.ts # 实际构建 scheduled 恢复与维护故障隔离
│   │   └── retention-upload.test.ts # 真实 D1 绑定的上传认领批次兼容
│   ├── unit/                       # Vitest 测试与 SQLite 辅助工具
│   │   ├── static-ssr-errors.test.ts # Suspense 异常负例及正常异步 SSR、注水和404回归
│   │   ├── site-tool-integration.test.ts # 真实内存路由、公开外壳与双语 head 组合
│   │   ├── site-layout.test.ts     # 定制外壳、公共控件及错误边界
│   │   ├── site-links.test.ts      # 导航资源、页面过滤及默认首页兼容
│   │   ├── site-article-actions.test.ts # 文章与付款回跳规则
│   │   ├── site-account-actions.test.ts # 账户及正常、失效分享的首页行动目标
│   │   ├── generation-refund-history.test.ts # 无当前任务状态的退款历史断言
│   │   └── generation-refund-debit.test.ts # 原扣费独立确定退款费用
│   ├── integration/                # 显式隔离目标的真实依赖测试
│   │   ├── d1-cleanup-refund-interleavings.test.ts # 原子批次交错、原错传播与真实重试
│   │   ├── postgres-cleanup-refund-races.test.ts # 退款、注销、历史与终态删除的真实锁竞争
│   │   ├── media-cleanup-executor-d1.test.ts # D1 原生依赖的执行器合同
│   │   ├── media-cleanup-executor-postgres.test.ts # PostgreSQL 原生依赖的执行器合同
│   │   ├── media-cleanup-prepare-d1.test.ts # D1 原生准备合同注册
│   │   ├── media-cleanup-prepare-postgres.test.ts # PostgreSQL 原生准备合同注册
│   │   ├── takedown-resolution-d1.test.ts # D1 决议动作和恢复合同注册
│   │   ├── takedown-resolution-postgres.test.ts # PostgreSQL 决议动作和恢复合同注册
│   │   ├── takedown-resolution-concurrency.test.ts # 对象读取与删除门外的双库唯一完成验证
│   │   ├── takedown-resolution-action-contract.ts # 新认领、冻结动作与完成重放共享合同
│   │   ├── takedown-resolution-recovery-contract.ts # 历史来源、退款证明及物理失败恢复共享合同
│   │   ├── takedown-resolution-effects-d1.test.ts # D1 提交后决议效果合同注册
│   │   ├── takedown-resolution-effects-postgres.test.ts # PostgreSQL 提交后决议效果合同注册
│   │   ├── takedown-resolution-effects-contract.ts # 完成赢家审计通知及故障保留业务共享合同
│   │   ├── takedown-resolution-effects-fixture.ts # 原生审计、通知发件箱与提交后故障支撑
│   │   ├── takedown-recovery-store-concurrency.test.ts # 冷却认领与PG真实行锁等待及独立计划进展
│   │   ├── takedown-recovery-store-postgres.test.ts # PostgreSQL恢复存储共享合同注册
│   │   ├── takedown-recovery-store-d1.test.ts # D1恢复轮转与原子尝试共享合同注册
│   │   ├── takedown-recovery-store-contract.ts # 原生候选轮转、条件认领与错误共享合同
│   │   ├── takedown-recovery-store-fixture.ts # 多计划完整快照与原生尝试约束故障支撑
│   │   ├── takedown-recovery-fixture.ts # 同库恢复批次、真实决议及提交后效果支撑
│   │   ├── takedown-recovery-action-contract.ts # 恢复批次动作、冻结身份及跨轮公平共享合同
│   │   ├── takedown-recovery-error-contract.ts # 单计划失败隔离、原错聚合及prepared退款恢复共享合同
│   │   ├── takedown-recovery-d1.test.ts # D1真实恢复动作及故障合同注册
│   │   ├── takedown-recovery-postgres.test.ts # PostgreSQL真实恢复动作及故障合同注册
│   │   ├── takedown-resolution-fixture.ts # 决议认领、共享对象桶与原生收尾故障支撑
│   │   ├── takedown-resolution-notifications.test.ts # 稳定举报编号、可空记录与真实发件箱故障
│   │   ├── notification-dependencies.test.ts # 完整通知依赖委派、语言及配置去重政策
│   │   ├── d1-takedown-resolution.test.ts # 真实D1组合、退款历史及审计故障恢复
│   │   ├── admin-takedown-resolution-http-d1.test.ts # D1真实决议HTTP动作与恢复合同注册
│   │   ├── admin-takedown-resolution-http-postgres.test.ts # PostgreSQL真实决议HTTP动作与恢复合同注册
│   │   ├── admin-takedown-resolution-http-fixture.ts # 真实双库会话、原生观测及限定HTTP宿主
│   │   ├── admin-takedown-resolution-http-action-contract.ts # 权限、输入与错误码及完整副作用动作合同
│   │   ├── admin-takedown-resolution-http-recovery-contract.ts # 冻结恢复、两动作重放与失败持久边界合同
│   │   ├── media-cleanup-prepare-contract.ts # 冻结来源、合法删除与原生捕获共享合同
│   │   ├── media-cleanup-prepare-fixture.ts # 双库冻结哈希来源与合法删除支撑
│   │   ├── media-retention-executor-contract.ts # 双库真实计划执行、部分失败与收尾回滚合同
│   │   ├── media-retention-executor-recovery-contract.ts # 双库重叠计划及部分删除失败恢复
│   │   ├── d1-media-retention-executor-recovery.test.ts # D1重叠到期执行合同
│   │   ├── postgres-media-retention-executor-recovery.test.ts # PostgreSQL重叠到期执行合同
│   │   ├── postgres-media-retention-finish-races.test.ts # 同源计划真实源锁竞争与独立提交
│   │   ├── media-retention-recovery-store.test.ts # 双库轮转与条件尝试原生错误
│   │   ├── media-retention-candidates.test.ts # 双库到期阈值及用户范围只读筛选
│   │   ├── redis-dependency.test.ts # 独立Redis真实连接及超时探针
│   │   ├── redis-rate-limit.test.ts # 并发额度和API连接故障
│   │   ├── redis-cache.test.ts # TTL、原子去重与命名空间清理
│   │   ├── redis-api-recovery.test.ts # 损坏连接恢复与关闭资源
│   │   ├── storage-list.test.ts # S3真实HTTP分页及R2结构适配
│   │   ├── media-retention-recovery-scope.test.ts # 恢复候选和认领共同限定用户范围
│   │   ├── media-retention-runner.test.ts # 双库持久到期清理编排
│   │   ├── d1-media-retention-executor.test.ts # D1到期执行器合同
│   │   ├── postgres-media-retention-executor.test.ts # PostgreSQL到期执行器合同
│   │   ├── media-retention-fixture.ts # 双库到期上传、任务与三账隔离种子
│   │   ├── media-retention-output-fixture.ts # 成片到期认领的真实完成分享种子与字面期望
│   │   ├── media-retention-output-inheritance-fixture.ts # 成片认领与后继举报预约的双库真实种子
│   │   ├── media-retention-output-inheritance-fixture.test.ts # 双库摘要三态种子与独立期望验证
│   │   ├── media-retention-output-inheritance-contract.ts # 成片责任继承的共享正向合同
│   │   ├── media-retention-output-inheritance-error-contract.ts # 坏成片计划、旧责任冲突及原生回滚合同
│   │   ├── media-cleanup-legacy-output-conflict-contract.ts # 旧目标完整投影冲突与成片补键回归
│   │   ├── d1-media-cleanup-legacy-output-conflicts.test.ts # D1 原生目标主键冲突与去重验证
│   │   ├── postgres-media-cleanup-legacy-output-conflicts.test.ts # PostgreSQL 原生目标主键冲突与去重验证
│   │   ├── media-retention-output-contract.ts # 成片到期认领的共享正向与资格合同
│   │   ├── media-retention-output-error-contract.ts # 成片损坏计划拒绝及原生尾约束回滚合同
│   │   ├── d1-account-deletion-clock.test.ts # 注销可信时间、到期作废及回收分配回归
│   │   ├── media-retention-inheritance-fixture.ts # 真实认领后举报保留的上传继承种子
│   │   ├── media-retention-inheritance-contract.ts # 上传到期目标继承的共享正向合同
│   │   ├── media-retention-deletion-support.ts # 真实注销种子、独立账务期望与快照归一化
│   │   ├── media-retention-inheritance-execution.test.ts # 双库实际执行继承目标、部分删除失败恢复和重放
│   │   ├── media-retention-inheritance-deletion.test.ts # 双库实际注销后的冻结上传目标继承
│   │   ├── media-retention-inheritance-error-contract.ts # 上传继承的持久损坏及原生错误回滚合同
│   │   ├── d1-media-retention-output.test.ts # D1 成片到期原子认领的正反原生合同
│   │   ├── postgres-media-retention-output.test.ts # PostgreSQL 成片到期原子认领的正反原生合同
│   │   ├── d1-media-retention-output-inheritance.test.ts # D1 成片责任继承正反原生合同
│   │   ├── postgres-media-retention-output-inheritance.test.ts # PostgreSQL 成片责任继承正反原生合同
│   │   ├── postgres-media-retention-output-inheritance-claim-races.test.ts # 成片认领与捕获双向真实提交及独立进展
│   │   ├── postgres-media-retention-output-inheritance-deleted-source.test.ts # 实际注销后冻结目标继承与无来源重放
│   │   ├── postgres-media-retention-output-claim-races.test.ts # 同源成片认领串行与同上传独立提交
│   │   ├── postgres-media-retention-output-deletion-races.test.ts # 注销与成片认领双向提交及上传只读进展
│   │   ├── d1-media-retention-inheritance.test.ts # D1 上传到期目标继承的原生合同
│   │   ├── postgres-media-retention-inheritance.test.ts # PostgreSQL 上传到期目标继承的原生合同
│   │   ├── media-gc-store.test.ts # 双库权威保护、原生writer、CAS和原错回滚
│   │   ├── media-retention-upload-contract.ts # 上传到期原子认领的共享行为合同
│   │   ├── media-retention-race-support.ts # 真实提交门、指定PID阻塞和完整状态核对
│   │   ├── media-retention-claim-races.test.ts # 同源唯一认领与独立上传事务进度
│   │   ├── postgres-media-retention-admission-races.test.ts # 生成准入与到期认领双向锁等待及扣费原子性
│   │   ├── postgres-media-retention-activation-races.test.ts # 上传激活与到期认领双向锁等待及过期保护
│   │   ├── postgres-media-retention-capture-races.test.ts # 到期认领与下架捕获双向锁等待及目标分类
│   │   ├── postgres-media-retention-inheritance-deletion-races.test.ts # 注销与继承捕获双向等待及冻结目标保留
│   │   ├── postgres-media-retention-deletion-races.test.ts # 注销与到期认领双向等待、真实回收及计划保留
│   │   ├── media-cleanup-executor-concurrency.test.ts # 双库重复执行、外部边界与跨计划恢复
│   │   ├── media-cleanup-executor-contract.ts # 全量退款、冻结键、完成重放与原错恢复合同
│   │   ├── media-cleanup-executor-fixture.ts # 原生大集合与共享物理状态的继承夹具
│   │   ├── cleanup-refund-service-contract.ts # 原生退款编排共用合同与实际交错支撑
│   │   ├── cleanup-refund-service-d1.test.ts # D1原生依赖的退款编排合同
│   │   ├── cleanup-refund-service-postgres.test.ts # PostgreSQL原生依赖的退款编排合同
│   │   ├── cleanup-refund-identity.test.ts # 双库单语句身份、空值、归属及原始读错
│   │   ├── missing-generation-refund-contract.ts # 缺失任务退款历史共用合同与真实夹具
│   │   ├── missing-generation-refund-d1.test.ts # D1同批次缺行退款历史核验
│   │   ├── missing-generation-refund-postgres.test.ts # PG缺行历史事务、错误及连接释放
│   │   ├── postgres-media-cleanup-inheritance-completion-races.test.ts # 继承与完成的真实提交竞争
│   │   └── postgres-media-cleanup-inheritance-admission-races.test.ts # 继承与注销、上传及生成准入竞争
│   ├── e2e/                        # 本地 mock 浏览器验收
│   │   └── CATALOG.md              # 风险分类、断言要点与覆盖缺口
│   ├── smoke/                      # 部署后的只读巡检
│   ├── sandbox/                    # 真实支付商 test 模式验收
│   └── fixtures/                   # 测试图片
├── migrations/                      # 根目录为按编号递增的 D1 SQL 迁移
│   ├── 0028_media_cleanup.sql       # 清理计划、物理目标与分页修订进度
│   ├── 0029_cleanup_captured_live.sql # 目标首次捕获来源；历史未知保持 NULL
│   └── postgres/                   # 独立登记的 PostgreSQL 原生迁移
│       ├── 0012_media_cleanup.sql   # PostgreSQL 清理数据结构
│       └── 0013_cleanup_captured_live.sql # PostgreSQL 目标捕获来源
├── seed/templates/                  # 自行放入已授权源视频与可选场景首帧，仓库仅保留目录
├── public/                          # 示例视频、海报、OG 图和图标
│   └── _headers                    # 共用安全与缓存响应头
├── containers/postprocess/          # 实验性成片后处理，Worker 尚未接入
├── .agents/skills/                  # 项目的 agent skills
├── .claude/skills/                  # Claude 侧对应 skills
├── .github/workflows/
│   ├── ci.yml                      # pnpm 检查、构建与 e2e
│   └── deploy.yml.example          # 手动触发的站点部署示例
├── package.json                     # pnpm 版本、依赖与可执行脚本
├── pnpm-lock.yaml                   # 唯一维护的依赖锁
├── pnpm-workspace.yaml              # 允许执行安装脚本的依赖
├── eslint.config.ts                # JS/TS 检查规则与明确例外
├── tsconfig.json                    # 严格类型与未使用声明检查
├── vite.config.ts                   # Vite、Cloudflare 与本地环境覆盖
├── vite.workers.config.ts            # 独立Workers后端及配套分享资产
├── playwright.native.config.ts       # 静态与原生API双来源浏览器专项
├── playwright.native-full.config.ts  # 复用完整业务目录的原生双来源配置
├── playwright.workers-full.config.ts # 复用完整业务目录的静态Workers双来源配置
├── playwright.workers.config.ts      # 相同七项双来源合同的真实Workers专项
├── vite.task.config.ts               # 独立Node任务产物
├── vite.api.config.ts               # 独立Node API产物，不加载Workers/Start插件
├── .node-version                    # Node版本约定
├── vite.site.config.ts              # 默认无后端静态站构建
├── vite.static.config.ts            # 完整应用的静态前端及安全头清单
├── vite.share.config.ts             # 真实Start动态分享与配套客户端
├── vitest.config.ts                 # 单元测试配置
├── vitest.workers.config.ts         # 独立 Workers 专项，先构建后运行
├── vitest.integration.config.ts     # 独立依赖测试入口与目标身份校验
├── playwright.config.ts             # 本地 e2e 配置
├── playwright.smoke.config.ts       # 线上只读巡检配置
├── playwright.sandbox.config.ts     # 真实支付 sandbox 配置
├── wrangler.jsonc                   # 默认纯 Assets 静态部署
├── wrangler.backend.jsonc           # 完整后端 Worker 与绑定配置
├── worker-configuration.d.ts         # Wrangler 生成的绑定类型
├── .env.example                     # 主机身份、应用参数与密钥示例
├── .gitignore                       # 密钥、依赖与临时文件排除规则
├── node_modules/                    # 本地依赖，不入库
├── dist/                            # 构建产物，不入库
├── .wrangler/                       # 本地 Worker、D1 与 R2 状态，不入库
└── .tmp/                            # 任务日志、截图与测试工件，不入库
```

## 按任务找入口

| 任务 | 入口 |
| --- | --- |
| 修改品牌、套餐、风格或模型 | `src/config/site.ts` |
| 修改用户可见文案 | `src/content/en.ts`、`src/content/zh.ts` |
| 修改用户页面 | `src/routes/{-$locale}/` |
| 修改后台页面 | `src/routes/admin/` |
| 修改支付入账或积分规则 | `src/server/orders.ts`、`src/server/credits.ts` |
| 添加环境变量 | [环境文档](env.md#新增变量) |
| 验证与维护 | [测试指南](testing.md)、[运行维护](operations.md) |

项目文件新增、重命名或删除时更新这份树。业务模块内部文件较多时，保留模块说明和关键入口。

本次新增入口：`src/lib/dashboard-identity.tsx` 保存布局与子路由共用身份 Context；`src/server/media-gc.ts` 每轮逐前缀处理一页并提交游标；`tests/unit/media-gc.test.ts` 验证部分删除与游标恢复；`tests/integration/bullmq-dependency.test.ts` 验证真实 Redis 即时及延迟任务兼容。

提交与队列新增：`src/server/generations/submission-store.ts` 定义逐字冻结合同；`src/server/platform/database/d1-generation-submission-store.ts` 原生冻结及唯一认领；`tests/integration/submission-initial-contract.ts` 共用行为验收；`tests/integration/submission-initial-d1.test.ts` D1 接入；`src/server/platform/bullmq-queue.ts` 有界生产者；`src/server/platform/bullmq-worker.ts` 消费与重试；`tests/integration/bullmq-worker.test.ts` 真实 Redis 验收。

原生后继：`src/server/platform/database/postgres-generation-submission-store.ts` 冻结请求和认领的 PostgreSQL 事务；`tests/integration/submission-initial-postgres*.test.ts` 共用合同及十八表整退；`src/server/platform/bullmq-failures.ts` 失败消息持久移交；`tests/integration/bullmq-failures.test.ts` 真实 Redis 责任保留；`tests/integration/node-entry-dependency.test.ts` Node HTTP 流与断连探针；`tests/e2e/checkout-result-failure.spec.ts` 支付结果故障恢复。

原生预检与恢复：`src/server/generations/create-preflight-store.ts` 定义生成创建预检；`src/server/platform/database/d1-generation-create-preflight-store.ts` 和 `postgres-generation-create-preflight-store.ts` 分别实现原生查询；`tests/integration/generation-create-preflight.test.ts` 验证双库行为。`src/server/platform/bullmq-failure-scanner.ts` 周期分页移交失败消息；`tests/integration/bullmq-failure-scanner.test.ts` 验证公平扫描、持久化和关闭责任。`tests/integration/submission-initial-postgres-races.test.ts` 与 `submission-initial-postgres-deletion-races.test.ts` 验证真实锁竞争和注销边界。

公开表单故障覆盖：`tests/e2e/public-form-failure.spec.ts` 验证联系与举报的配置门禁和提交恢复；`tests/e2e/sign-in-failure.spec.ts` 验证登录后会话读取故障的独立处理。`migrations/0031_generation_start_guard.sql` 为 D1 后继原子启动提供命名批内断言，`tests/integration/generation-start-guard.test.ts` 验证空表、失败回滚与损坏残留；实际双库启动与 Fal 默认 Workers 接线现已完成。

原子启动新增 `d1-generation-start-store.ts` 与 `postgres-generation-start-store.ts`，用单一事务提交计划领取与 processing/attempts 状态；`tests/integration/submission-start.test.ts` 验证双库两行全退。`tests/integration/session-logout-http.test.ts` 覆盖显式 Cookie 策略与真实撤销。后台共享故障边界复用 `src/lib/remote-data.ts`，`tests/unit/admin-data-state.test.ts` 检查权限错误与连接故障区别，`tests/e2e/admin-failure.spec.ts` 验证真实页面。

收据与会话后继：`d1-submission-application-store.ts`、`postgres-submission-application-store.ts` 实现完整 live 资格下的收据应用；`tests/integration/submission-application.test.ts` 检查原文和双库整退。`tests/integration/submission-start-postgres-races.test.ts` 与 `submission-start-postgres-deletion-races.test.ts` 验证指定连接的启动和注销锁竞争。`tests/integration/session-issuance-http.test.ts` 验证真实注册后签发与数据库失败无 Cookie；`tests/e2e/admin-users-failure.spec.ts` 验证后台用户页重试、互斥与迟到响应隔离。

恢复与可信来源：`tests/integration/submission-read-initial.test.ts` 验证两库冻结历史及退休墓碑只读；`tests/integration/auth-request-metadata.test.ts` 验证显式可信国家与IP及实际注册回滚；`tests/e2e/admin-orders-failure.spec.ts` 覆盖共享订单互斥、失败恢复及迟到响应。

本阶段新增 `src/server/routes/auth-login.ts`（开发登录、One Tap 与 OAuth 共用具体工厂）和 `src/server/generations/initial-submission-service.ts`（原生事实优先的初始提交编排，Fal 已接默认 Workers 任务入口）。双库合同位于 `tests/integration/*initial-submission-service*` 及登录HTTP专项；后台读取与动作故障验收位于 `tests/e2e/admin-*-failure.spec.ts`。

Fal 与后台聚合入口：`src/server/platform/d1-single-jobs.ts` 组合 D1 持久提交与 Fal 冻结执行，`src/server/jobs.ts` 接入首提、死信及恢复。`tests/integration/fal-submission-http.test.ts` 验证冻结请求的隔离 HTTP；双库事务由 initial-submission-service 合同验证；`tests/workers/fal-runtime-fixture.ts`、`fal-initial-submission.test.ts` 验证默认 Workers 实际队列。`src/server/admin.ts` 提供完整具体依赖工厂；`tests/integration/admin-composition-fixture.ts`、`admin-composition.test.ts` 验证真实双库聚合与19表。`tests/e2e/admin-settings-failure.spec.ts`、`admin-redeem-failure.spec.ts`、`admin-referrals-failure.spec.ts`、`admin-reports-events-failure.spec.ts` 和 `admin-audit-failure.spec.ts` 覆盖本批故障恢复。原生主应用17路由组已接入独立API宿主；独立任务宿主已接入真实队列、维护与恢复。

本阶段原生接线：`src/server/http-application.ts` 组装完整17路由组与显式安全策略；`src/server/generations/single-initial-submission.ts` 共用冻结请求资格；`src/server/platform/postgres-single-jobs.ts` 提供实际PG装配；`src/server/generations/poll-store.ts` 限定原行读取与请求身份更新时间；`src/server/media-signatures.ts` 独立媒体签名配置。`tests/unit/seo-native.test.ts` 验证无Env的公开抓取路由。

共享轮询与原生读取：`src/server/generations/single-poll.ts` 组合持久提交、状态、条件完成及退款；`generations/output-download.ts` 有界下载；`reconcile-store.ts`、`platform/database/reconcile-store.ts` 与 `dev-email-query.ts` 提供具体查询；双库及真实 Workers 合同在 `tests/integration/fal-poll.test.ts` 和 `tests/workers/output-download.test.ts`。

本阶段新增：`src/server/platform/postgres-single-jobs.ts` 组装原生轮询；`postgres-backup.ts` 与 `postgres-dump.ts` 管理一致快照备份；`src/server/platform/d1-single-jobs.ts` 接通默认Workers；`dev-maintenance-dependencies.ts` 和 `platform/cloudflare-dev-maintenance.ts` 保持完整开发维护操作边界。对应真实集成验证保存在 `tests/integration/` 和 `tests/workers/`。

Files与服务装配：`migrations/0032_generation_scene_files.sql`、`migrations/postgres/0015_generation_scene_files.sql` 和 `generations/scene-file-store.ts` 定义冻结文件责任；`platform/native-services.ts`、`native-notifications.ts` 组装真实原生依赖；`src/shared/urls.ts` 定义公开地址角色纯合同。`tests/workers/d1-backup-restore*.ts` 验证实际备份恢复，`tests/integration/umami-http.test.ts` 验证原生逐请求地址边界。

公开配置纯合同：`src/shared/public-configuration.ts` 按模式解析公开配置（`src/build/public-configuration.ts` 保留构建导出入口）：静态站只输出网站地址，完整应用再输出目标、API地址及相对请求策略；`tests/unit/public-build-configuration.test.ts` 验证独立API来源、白名单和冻结快照，Vite按角色注入，浏览器和原生配置读取同一份纯合同。

静态构建入口：`vite.static.config.ts` 显式选择 `src/build/build-roles.ts` 的 app-frontend 角色。产物为 `dist/frontend/client` 与构建用 `dist/frontend/render`。`build/static-pages.ts`、`shared/private-shells.ts` 定义公开页面与有限私有壳；`static-artifacts.ts` 用直接构建依赖 parse5 解析落盘 HTML，生成 `static-security-headers.json`；页面到文件的映射统一在 `shared/static-artifact-pages.ts`，运行时清单校验直接复用。默认 `pnpm build` 使用 `vite.site.config.ts` 构建 `src/blank-site/` 极简中英文空白站到 `dist/site/client`（随 `src/blank-site/public/` 复制 `health.json`、`404.html` 与 `_headers`）。完整应用的 app-frontend 角色继续保留有限私有壳；后台使用独立壳，与用户页分开，避免后台首屏加载 Google tag。

Yir只读场景协议位于 `src/server/video/yir-scene.ts`。两阶段成本列迁移为 `migrations/0033_generation_video_cost.sql` 与 `migrations/postgres/0016_generation_video_cost.sql`；不修改旧迁移。

原生 HTTP：`platform/native-application.ts` 组合完整产品路由，`native-health.ts` 生成依赖就绪结果。`runtime/native-resources.ts` 拥有真实连接，`native-request-metadata.ts` 按实际 socket 与显式代理白名单定位请求，`native-http.ts` 使用已安装的 Hono Node adapter。`native-api-host.ts` 组合完整API与资源，`native-api-main.ts` 提供真正Node进程和SIGTERM/SIGINT退出；`native-host-input.ts` 解析私有宿主JSON，备份使用原生libpq service文件。`native-task-host.ts` 与 `native-task-main.ts` 已提供独立队列、恢复扫描和维护任务进程。

静态与分享宿主：`runtime/static-application.ts` 维护有限静态路由，`runtime/static-handler.ts` 提供安全磁盘读取，并读取 `static-header-manifest.ts` 校验的逐页清单。`server/share-renderer.ts` 处理有限动态分享边界；`build/dynamic-share-server.ts` 为真正 Start 入口，`vite.share.config.ts` 将其编译到 `dist/dynamic-share/server`，配套客户端在 `dist/dynamic-share/client/backend-assets`。

网站实际监听：`runtime/website-host.ts` 加载明确的编译分享产物，复用`website-application.ts`、`backend-assets.ts`和`native-http.ts`，不拥有数据库。`tests/integration/website-host.test.ts`验证新鲜配对构建与真实PG/TCP；`native-api-artifact.test.ts`验证独立API产物及真实子进程退出。

Cloudflare 静态前端：`src/frontend-worker.ts` 通过 `runtime/cloudflare-frontend.ts` 接入 ASSETS，复用 `runtime/website-router.ts` 的有限网站路由。`wrangler.frontend.jsonc` 为独立前端配置；真实双 Worker 传输测试位于 `tests/workers/static-frontend.test.ts`。

完整部署构建：`scripts/build-full.ts` 校验构建目标及公开地址，顺序选择共用静态前端与对应后端产物，类型直接定义在实现中。`tests/unit/deployment-build.test.ts` 检查目标隔离和真实CLI配置拒绝。

NGINX静态清单：`build/nginx-static.ts` 复用 `shared/private-shells.ts` 的路径声明，生成 `dist/frontend/nginx-static.conf`（server层）和 `nginx-static-maps.conf`（http层）。两个配置都位于公开client目录之外。`tests/integration/nginx-static.test.ts` 用真实隔离NGINX核对hash头、有限私壳、付款query与404。

原生PM2：`ops/ecosystem.config.cjs` 管理编译API/任务双进程；`tests/integration/pm2-native.test.ts` 使用独立PM2_HOME、真实原生依赖和PID验证分别重启，私有运行文件仅放`.local/runtime/`。

制作工作台：`ops/mengcast-studio.config.cjs` 启动工作台构建产物（`ops/mengcast-public-topics.config.cjs` 为历史匿名公开主题进程配置）。`ops/editorial-render.Dockerfile` 与 `ops/editorial-render.mjs` 提供 2D HTML/SVG 动态信息图渲染容器（兼容旧 Three.js 模块）。节目草稿、媒体和后台日志保存在本机忽略目录。

开发进程：`scripts/dev.ts` 选择双环境并顺序构建初始化；`development-processes.ts` 复用 concurrently 管理信号与整棵进程树。`runtime/native-development-seed.ts` 复用原生配置和事务迁移，`native-seed-main.ts` / `vite.seed.config.ts` 提供独立初始化产物；对应真实测试为 `development-processes.test.ts` 和 `native-development-seed.test.ts`。

独立开发渲染：`build/development-server.ts` 仅用于静态角色的实际Vite开发服务，复用网站有限路由并保留私人深路径和固定API的公开转发。预渲染与其内部preview仍使用 `build/static-server.ts`，不会要求不存在的开发编译产物。

公开转发配置：`build/nginx-proxy.ts` 生成 `dist/frontend/nginx-public-proxy.conf`，只允许分享、配套资源和精确SEO路径；`shared/share-path.ts` 共用分享路径表达式。`ops/nginx.conf.example` 将三个生成配置接到静态主站和独立 API。生成前核对 `dist/frontend/nginx-build.json` 的目标与两个公开地址，联测见 `nginx-ops.test.ts`。

探测平台边界：`server/platform/workers-probes.ts` 持有Workers绑定与按请求探测注册；`server/probes.ts` 只接完整探测及审计能力。`server/google.ts` 的配置函数使用普通 `GoogleConfiguration`，不引用平台Env。

PostgreSQL恢复：`scripts/restore-postgres.ts` 提供默认只计划的空库恢复入口；原生libpq与psql16执行事务导入，`postgres-restore-command.test.ts` 验证真实备份三账恢复、防误目标和失败回滚。

恢复候选适配：`src/server/platform/database/d1-job-recovery-store.ts` 与 `postgres-job-recovery-store.ts` 在分页前过滤失效任务；`tests/integration/job-recovery-candidates.test.ts` 验证两库真实准入历史不会挤占恢复预算。

Workers 查单适配：`src/server/platform/workers-reconcile.ts` 为订单HTTP、后台、Cron和开发维护构造查单及入账依赖；`src/server/reconcile.ts` 保留平台无关的认领与退避编排。

支付平台装配：`src/server/platform/workers-payment-providers.ts` 提供Workers支付商选择与KV查单能力；共用 `payments/index.ts` 不再识别KV或平台绑定。

邮件平台装配：`src/server/platform/workers-email.ts` 保留Workers邮件配置优先级并构造D1发件箱能力；通知、告警、后台重试、探测及备份使用该入口，共用 `email.ts` 只处理发件箱领域流程。

浏览器公开地址：`lib/public-configuration.ts` 统一API、媒体与网站导航；`tests/unit/client-media-urls.test.ts`、`share-poster.test.ts`、`error-report.test.ts` 检查角色、截帧失败释放及诊断凭据。`tests/e2e/static-native-hydration.spec.ts` 验证独立网站/API的真实成片、隔离S3对象JPEG字节及诊断地址。

登录导航与归因：`src/lib/sign-in.tsx` 统一链接和表单导航；`src/shared/attribution-contract.ts` 定义受限传输字段；`tests/unit/signin-navigation.test.ts` 与 `tests/unit/attribution-client.test.ts` 核对浏览器协议。

`src/server/platform/workers-readiness.ts`：Workers D1 必要表只读就绪探针；`tests/workers/dependency-health.test.ts`：真实 D1 结构故障与恢复验证。

中性内部领域合同在 `src/server/domain/`：`rows.ts` 描述数据库业务行，`ledger.ts` 描述账务命令，`referral.ts` 描述注册邀请线索，`subscription-calendar.ts` 定义月末与订阅积分窗口。公开浏览器类型仍在 `src/shared/contracts.ts`。`tests/unit/architecture-boundaries.test.ts` 检查本仓库传递导入，包括类型引用；D1 可选批处理在 `src/server/platform/database/payment-optional.ts`。

Workers 付款装配在 `src/server/platform/workers-payment-events.ts`，将 D1、通知与设置接入共用 `orders.processPaymentEvent`。历史 D1 退款便利函数也留在该适配层。

认证默认装配在 `src/server/platform/workers-auth.ts`；`auth.ts` 与 `auth-dependencies.ts` 仅接收显式能力及普通配置。`http-context.ts` 定义共用HTTP变量，`types.ts` 为Workers追加绑定，`http-application.ts` 按宿主上下文组装路由与安全边界。

`platform/workers-generation.ts` 为Workers队列与HTTP入口装配D1创建、退款及通知能力；共用 `generation-create.ts`、`generation-failure.ts` 保留创建补偿和退款规则，不读取平台绑定。生成读写合同、持久首提、恢复与清理服务直接使用中性领域行。

运营设置、保留及通知装配：`platform/workers-settings.ts`、`workers-retention.ts`、`workers-notifications.ts`、`workers-alerts.ts` 保存 Workers 默认绑定。`platform/database/generation-guards.ts` 保存 D1 同批原子准入断言。`image-type.ts` 保存图片魔数识别；`platform/workers-uploads.ts`、`workers-shares.ts`、`workers-takedown-create.ts` 和 `workers-subscriptions.ts` 装配对应默认业务能力。

完整原生浏览器：`tests/e2e/native-full-server.ts` 与 Workers runner 共用 `paired-browser-server.ts` 管理独占宿主生命周期；`native-full-support.ts` 提供仅 Node 控制请求可用的有限代理、本机邮件协议和随机 Redis 清理。`static-native-fixture.ts` 复用实际 API、任务、原生初始化与有限网站。`tests/unit/native-full-support.test.ts`、`native-s3-fixture.test.ts` 验证真实 TCP 控制合同及 SDK MIME。

静态 Workers 浏览器：`tests/e2e/static-workers-fixture.ts` 构建并拥有真实前后 Worker 及固定端口桥；`workers-full-server.ts` 管理完整入口，`workers-browser-process.ts` 隔离 SDK 子进程并通过 IPC 等待关闭。`static-browser-fixture.ts` 只按实际 D1/R2 或 PostgreSQL/S3 分别建立种子和读取持久结果，原双来源 spec 的用户行为断言共用。`tests/integration/native-browser-startup-shutdown.test.ts` 验证启动取消及独占资源释放。`tests/unit/paired-browser-server.test.ts` 用真实子进程验证启动、取消、关闭失败及 fatal 后退出状态。`tests/unit/workers-browser-lifecycle.test.ts` 运行实际 Wrangler SDK，验证父信号、意外退出及 IPC 断连后的真实清理。

跨来源导航回归：`tests/unit/admin-report-links.test.ts`、`admin-video-links.test.ts` 渲染实际后台组件；`native-http-response-security.test.ts` 验证真实 TCP 的安全头和异常响应。开发收银台映射沿 `src/shared/private-shells.ts` 的显式选项传给静态宿主，不生成额外公开页面。

静态首帧与故障分类回归：`tests/unit/signin-hydration.test.ts` 验证登录query首帧一致和错误码白名单；`language-navigation.test.ts` 验证语言链接SSR首帧；浏览器验收验证实际query/hash和新窗口打开；`http-dependency-errors.test.ts` 验证设置缓存故障503、未知异常500、原堆栈与CORS。


## 可维护性调整入口

- `src/server/generations/single-jobs.ts`：两平台共用单阶段提交和轮询连接，平台工厂只提供实际能力。
- `src/server/video/http.ts`：服务商默认请求期限和错误响应解析，保留协议原错。
- `src/server/platform/database/payment-commit.ts`：按支付命令分派平台写入。
- `src/server/platform/database/payment-order-steps.ts`、`payment-renewal-identity.ts`：共用写入内容及续费身份核验。
- `src/server/platform/database/d1-payment-order.ts`、`postgres-payment-order.ts`：两平台付款与订阅激活原子写入。
- `src/server/platform/database/d1-payment-renewal.ts`、`postgres-payment-renewal.ts`：两平台订阅续费事务。
- `tests/faults/`、`vitest.faults.config.ts`：按开关运行编译产物崩溃窗口与自有 Redis AOF 实验，工件仍放 `.tmp/`。
- `tests/unit/video-protocol.test.ts`、`submission-recovery-result.test.ts`、`transaction-diagnostics.test.ts`、`native-process.test.ts`：协议、恢复结果、次生错误及进程终止边界。

本轮新增：`devdocs/runtime-contracts.md` 保存从架构说明迁出的运行合同；`src/server/generations/poll-delay.ts` 保存渠道轮询间隔；`tests/unit/provider-deadline.test.ts` 、`native-task-startup.test.ts` 和 `video-job-diagnostics.test.ts` 验证下载期限与启动取消。

退出与次生异常回归：`tests/unit/session-logout-race.test.ts` 连接实际 HTTP 路由和 D1 SQLite 会话；`bullmq-producer-errors.test.ts` 与 `postgres-backup-errors.test.ts` 验证主次异常优先级、完整日志及清理；浏览器交错验证在 `tests/e2e/session-failure.spec.ts`。

实例配置放在根目录 `.env`（不入库）。`src/build/project-environment.ts` 负责开发、构建和支付工具读取，显式进程变量优先于文件。`environment-file.ts` 复用 Node 解析并提供支付配置单字段写回；`worker-environment.ts` 只投影已登记的 Worker 参数和密钥。`scripts/worker-dev.ts` 使用 Wrangler SDK 在内存中传递绑定；Vite serve 关闭二次 dotenv 读取，并脱敏绑定展示，构建不投影密钥。

## 上游功能迁移模块

```text
scripts/article-cover.ts                      # 显式生成文章封面
src/components/article-content.tsx            # 文章示例与表格
src/components/use-generator-draft.ts         # 身份归属与草稿恢复
src/components/PhoneUploadPanel.tsx           # 扫码及一次领取
src/content/{en,zh}/articles.ts               # 双语共用文章正文
src/lib/{theme,ask-ai,photo-draft,music-mux,xmp}.ts # 外观、浏览器草稿及纯媒体处理
src/server/handoff.ts                         # 手机中转业务与过期清理
src/server/generations/output-processing.ts   # 共用成片处理顺序
src/server/generations/prepare-completion.ts  # 成本幂等记录、输出处理失败与内部审核诊断
src/server/generations/output-storage.ts      # 版本与流式覆盖能力
src/server/output-moderation.ts               # 共用审核模式和采样规则
src/server/routes/verify.ts                   # 最小公开来源查询
src/server/order-risk.ts                      # 支付风险编排
src/server/payments/dispute-{policy,store}.ts  # 争议规则与存储合同
src/server/payments/risk-refund.ts            # 幂等自动退款请求
src/server/platform/*-output-{storage,processing}.ts # R2/S3条件覆盖与两宿主抽帧
src/server/platform/database/{dispute-store,handoff-store,verify-store}.ts # 双库持久适配
migrations/0035_*.sql—0037_*.sql               # D1追加迁移
migrations/postgres/0017_*.sql—0019_*.sql      # PostgreSQL追加迁移
```

配置和失败合同见 [扩展功能](upstream-features.md)。
