# 配置文章、传图与成片扩展

默认仍是静态网站。执行 `pnpm build` 不需要数据库、统计ID或媒体处理资源；手机传图和成片验证只在完整应用开放。以下能力分别启用，不要求一次配置全部功能。

## 定制文章与外观

在 `src/config/site.ts` 设置 `theme: 'classic' | 'acid'`，默认保持 classic。头脚、文章和双语文案由两种应用模式共用。

文章注册项可填 `cover` 和 `style`。封面使用 `public/` 内图片路径；风格不存在时不展示示例。正文在 `src/content/en/articles.ts`、`zh/articles.ts`，支持可选 FAQ 和段落表格 `{ head, rows }`。列表封面、文章主图、OG 和 Article 结构化数据共用配置；静态文章展示示例，不显示生成入口。

需要封面时运行 `pnpm article:cover <输出.jpg> [选项] <视频@秒或图片>`。工具使用本机 ffmpeg 与 Playwright Chromium，属于显式素材制作，不在默认回归执行。现有视频直接复制，不为迁移重新生成。

## 配置统计与同意

`site.analytics.clarityId` 可选，默认留空；创建新站时清空统计身份。GA4 与 Clarity 共用页脚 Cookie 设置。持久选择优先于地区默认值；撤回时清理归因及统计 Cookie。

- 静态页面和无法获得可信地区的页面默认 denied。不会把构建机器的地区写进产物。
- Workers 动态页面仅使用 `request.cf.country`。欧洲经济区、英国、瑞士及未知地区默认 denied，其他地区默认 granted。原生完整应用的公开页面经过预渲染，默认 denied。
- GA4 在 granted 前不加载。Clarity 按上游设计在配置的正式域名加载，denied 时仍以无 Cookie 模式采集回放；无 Cookie 不表示无数据采集。后台和预览域名不加载 Clarity。
- CSP 在 `src/shared/security-policy.ts` 统一维护，静态构建生成脚本 hash，动态入口使用请求 nonce。

未配置统计ID时不新增第三方统计请求。Umami 同源脚本代理在非 production 返回空脚本；显式公开的 Umami 地址仍遵守原站点配置。

## 手机传图和浏览器草稿

生成器草稿只存在当前浏览器 IndexedDB，保存照片、风格、时长与授权选择。再次进入时丢弃超过24小时的草稿；准入成功或退出后清除。访客草稿可交给首次登录账号，已归属账号的草稿不能交给另一账号。保存和清理按调用顺序执行，存储不可用会记录警告。生成准入成功后立即展示任务，不等待本地清理。只有仍有效的退出才登记原账号草稿清理；条件删除与读取共用事务，不误删其他账号的草稿，也不阻塞匿名状态更新。

完整应用提供 `/phone-upload`。二维码令牌放 URL fragment，接口从正文读取，数据库只保存 SHA-256 摘要。照片先中转至对象存储，桌面取回后仍走正常上传与图片审核，不能直接创建任务。生成器忙碌或会话不可用时暂停新领取；在途请求已经取回的照片暂存在面板内，空闲后再交付，不能清空正在生成的任务状态。

状态在 `photo_handoffs`：pending → uploading → ready → consumed。数据库条件更新决定唯一上传和消费资格，有效期10分钟。消费先认领；对象读取失败不会重新开放令牌，应更换二维码。上传请求仍受类型、大小、可信来源限流和公共CSRF规则约束。

清理任务在令牌过期50分钟后开始删除对象，再删除责任行；删除故障保留行供重试。Workers scheduled 独立装配，VPS沿媒体维护定时任务执行，每轮最多100行。单条失败保留责任并继续其他条目，结束后聚合抛出原异常。定时清理有延迟，不承诺恰好一小时内物理删除。

## 生成同意与举报签名

`POST /api/generations` 必须传布尔 `consent: true`。同意原文由服务端按有效语言读取，与准入和扣费同事务写入 `consent_at`、`consent_text`；客户端传来的原文无效。旧任务字段为 null，不反推历史同意。

举报必须提交电子签名 `signature`，后台可查看。旧举报字段允许 null。回执仍只发给已登录且邮箱匹配的举报人，签名不改变匿名举报和收信权限。

## 配置成片处理

所有适用完成路径按“音乐 → 输出审核 → 可选XMP → 原有完成资格核验”执行，覆盖单步、Yir两步、legacy与mock。共用业务在 `src/server/generations/output-processing.ts`，平台仅装配对象覆盖和抽帧能力。

| 能力 | 开启方法 | 前置条件 |
| --- | --- | --- |
| 背景音乐 | `styles[].music` 按 duration ID 映射文件名 | 商用授权AAC `.m4a` 放 `seed/templates/`，经种子工具上传至 `templates/`；每档配齐 |
| 输出审核 | `OUTPUT_MODERATION=frames` | 有效图片审核服务商；Workers 后端声明 `media.binding=MEDIA_TRANSFORM`，VPS任务机安装 ffmpeg |
| AI元数据与验证 | `site.aiMetadata.enabled=true` | 完整构建；写入XMP并开放 `/verify` 与 `/api/verify/:id` |

`OUTPUT_MODERATION` 缺省 off，完整本地开发默认 mock。production/staging 禁止 mock。frames 缺少能力或审核服务商时报错，不能默认为通过。配置加在 `wrangler.backend.jsonc` 或原生宿主输入，不能加回静态根配置。VPS每次审核只下载一次视频，多帧复用临时文件；提前拒绝或异常时也统一清理。

音乐替换原音轨，视频不重编码。唯一默认降级是视频与音乐合计超出16MiB输入预算（为输出、重排与媒体库预留数倍内存）：记录 too_large，保留原音轨继续审核。音乐缺失、确定的媒体解码错误或不支持的MP4结构按永久错误进入现有失败退款；原异常保留 cause 和日志。未知网络、存储或审核故障继续既有队列重试及耗尽处理，不提前成功。成片拒绝不公开视频，退款仍按原扣费明细幂等执行；后处理前通过prepare-completion幂等登记已花费的服务商成本，暂时故障最终进入死信也不丢成本。拒绝类别只进入内部诊断，用户提示保持通用。失败对象沿既有媒体GC回收。

R2/S3覆盖使用当前对象ETag条件，读取支持range；版本失效不能覆盖新对象。R2的已知长度流桥留在平台层，条件失败会取消生产端。完成写回仍检查原请求、owner、账户、下架与到期资格，不绕过现有事务。

验证只返回仍公开有效成片的品牌、模型、提供商与时间，不返回个人信息。XMP可被复制或移除，验证不是文件签名或防篡改证明，也不是法规合规保证。

## 处理支付风险

争议与欺诈预警仍经 `processPaymentEvent`。业务决议在 `payments/dispute-policy.ts`，D1/PG原子执行在 `platform/database/dispute-store.ts`，不直接改积分余额。

- opened 回收仍能回收的订单积分；lost 记全额退款并回收邀请奖励。won/closed只恢复本争议实际回收且未被退款抵消的积分；订阅恢复保持原到期日。禁用或注销账户不恢复可消费积分。
- 重复事件和相同争议重投不重复变账；终态不被迟到opened或相反终态覆盖。不同支付商的争议键包含provider，避免外部ID碰撞。
- PG沿现有账户锁后重读；D1批次校验订单、账户、订阅有效期及奖励快照。快照竞争可返回失败并重投，不把任意数据库错误当成功重复。
- `fraudWarningAutoRefund` 默认 false。开启后只对具有明确幂等退款合同的Stripe提交剩余金额退款，键为 `fraud_refund:<provider>:<payment>`；其他支付商保留人工核对。请求成功不等于到账，必须等真实退款回调再改订单和积分。

## 迁移与验证

部署完整后端前依次应用D1 `0035`—`0037`，或PostgreSQL `0017`—`0019`。不要重用上游旧编号，不修改历史迁移，也不要在未知数据源自动执行迁移。D1的dispute_guard约束用于事务快照断言，不是给枚举字段添加CHECK。

默认运行 `pnpm lint && pnpm check && pnpm test` 和 `pnpm build`。两库事务专项使用隔离依赖和 `vitest.integration.config.ts`，重点入口为 `upstream-features.test.ts`、`mock-generation-service.test.ts`、`native-media-routes.test.ts`、`takedown-create-store.test.ts`。浏览器按需，目录见 `tests/e2e/CATALOG.md`。真实支付商、外部R2与Workers Media Transformations仍需有凭据时单独验收，本机协议夹具不能替代这些证据。

验证页的非预期查询故障保留原Error并经统一客户端诊断上报；限流仅提示，坏文件保留浏览器警告，不作为严重服务故障上报。
