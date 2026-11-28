# 开发流程

文章双语正文已收敛至 `src/content/en/articles.ts`、`zh/articles.ts`。配置主题、统计、授权音乐与创建器身份清理见 [扩展功能](upstream-features.md)。

按任务进入：[准备环境](#环境与依赖)、[修改代码](#修改流程)、[维护文档](#文档职责)、[定制站点](#定制热词站)、[接入浏览器工具](#使用独立的浏览器工具首页)、[同步模板](#合并模板更新)、[本地调试](#使用本地调试接口)。

## 环境与依赖

进入项目先读取 `.env` 的 `HOST_KIND`，按[主机身份](env.md#主机身份)确认开发 VPS、生产 VPS 或个人电脑上下文；缺失时不猜测。该声明不代替进程归属检查。

- 脚本、CI 和本地验证使用 Node.js 24。脚本由 Node 原生擦除类型后直接运行，类型检查由 `pnpm check` 完成。pnpm 版本以 `package.json` 的 `packageManager` 为准，当前为 10.33.0。
- 使用 `pnpm install` 安装依赖；CI 和需要严格复现时使用 `pnpm install --frozen-lockfile`。只维护 `pnpm-lock.yaml`，不混用 npm 安装依赖。
- pnpm 通过 `pnpm-workspace.yaml` 的 `onlyBuiltDependencies` 明确允许必要的依赖安装脚本；新增依赖需要构建时先检查用途，不允许所有依赖任意运行安装脚本。
- `doctor` 和 `deploy` 与 pnpm 内置命令重名，必须使用 `pnpm run doctor` 和 `pnpm run deploy`。
- 其他项目脚本用 `pnpm <脚本> <参数>`；本地工具用 `pnpm exec <工具>`。向脚本传参不额外加入 npm 风格的 `--`，例如 `pnpm run doctor --offline`。
- 默认静态站不需要 `.env` 或密钥。完整模式从 `.env.example` 创建 `.env`，至少设置 `SESSION_SECRET`；不覆盖已有配置、不输出密钥。初始化与启动见 [运行维护](operations.md)。

## 默认静态开发与完整应用

`pnpm dev` 开发纯静态站，访问终端显示的本地地址。`pnpm build` 输出 `dist/site/client`；`pnpm preview` 用根 `wrangler.jsonc` 预览实际 Assets 路由。`pnpm run deploy` 或 `npx wrangler deploy` 通过 Wrangler 的构建命令先构建再发布，不要求已有产物。

默认构建不读取 `.env` 和后端绑定，只使用公开进程变量 `SITE_URL`（缺省为 `https://<site.domain>`）。页面规则在 `src/config/pages.ts`：静态模式保留首页、示例、指南、文章、隐私政策和条款；登录、价格、退款、联系表单、举报、订单和后台返回真实404，不初始化会话或业务请求。路由仍由 TanStack 管理，文章从现有配置展开。

静态 Umami 同时配置 `site.analytics.umamiScriptUrl` 与 `umamiWebsiteId`，两项默认留空。公开脚本必须是无凭据的 HTTP(S) URL。只填一项时构建明确报错；完整模式未设公开地址时仍可使用原代理。

完整应用使用 `pnpm dev:full` 和 `pnpm build:full`，`DEPLOY_TARGET` 只在完整模式选择 Workers 或 VPS。统一入口先构建和初始化，再启动前端与所选后端；任一服务退出会停止整组。原同源开发和预览保留 `dev:legacy`、`build:legacy`、`preview:legacy`。后端配置在 `wrangler.backend.jsonc`，后端发布使用 `pnpm run deploy:backend`。

Workers 模式默认使用 `http://127.0.0.1:3000` 和 API 的 `http://127.0.0.1:8788`。本地 D1、R2 和 Worker 共用 `.wrangler/state`；准备 `.env` 后执行：

```bash
DEPLOY_TARGET=workers pnpm dev:full
```

原生模式先按[运行维护](operations.md)准备 `.env`、`api.json`、`task.json` 和 libpq service 文件。配置均留在本机，权限设为 `600`。环境文件明确设置开发服务商和数据库、Redis、对象存储凭据；API JSON 的回环监听端口必须等于 `API_URL`。目标 schema 必须已经存在，初始化不会自动改为 `public`。

```bash
DEPLOY_TARGET=vps pnpm dev:full
```

原生初始化使用同一个配置解析器和 PostgreSQL 迁移器，只覆盖 `seed/templates` 下的 MP4、JPG 模板对象，不重置用户、订单或积分。生产和预发拒绝运行该初始化。上传失败会原样报错；可修正依赖后重跑。统一开发入口只接受带显式端口的 IPv4 回环 HTTP 地址，不用于公网预览。

## 维护共用代码与适配器

公共和后台路由工厂接收显式能力，使用 `HttpAppContext`。数据库、存储、队列、限流和宿主可信元数据在平台入口装配；Workers 默认入口放在 `src/server/platform/workers-*.ts`。同一请求保留局部依赖，不跨请求修改身份或元数据。

先搜索现有业务能力和测试，再决定是否增加接口。共享行为使用同一工厂和合同测试，具体 SQL 与连接策略留在适配器。函数、文件按职责拆分，手写源码少于 500 行；不能用泛型仓库、异常兜底或类型断言隐藏平台差异。验证方法见 [测试指南](testing.md#检查共用代码的依赖边界)。

## 修改流程

1. 阅读 AGENTS.md、相关专题文档与目标代码，搜索已有实现和测试。
2. 按当前需求定位修改入口，直接在当前仓库修复。只有明确创建站点或同步模板时，才按 [模板维护](template-maintenance.md) 核对分层和来源。
3. 优先使用现有项目能力与成熟方案，控制改动范围。函数和关键步骤加中文注释，重点说明业务约束、幂等要求、边界和设计原因。
4. 为代码改动补充或调整单元测试，覆盖实际行为和关键失败分支；按 [测试指南](testing.md) 运行检查并修复。
5. 将当前机制与已验证的排障经验写入对应开发文档。文件结构变化更新 [项目结构](structure.md)，文档增删或重命名更新 AGENTS.md 索引。
6. 代码改动完成后构建、重启当前项目本地服务并检查健康接口和受影响页面；线上部署按 [运行维护](operations.md) 执行。
7. 交付说明改动、验证结果与实际限制。未经用户明确要求不执行 commit 或 push。

## 按写作规范维护文档

按 [文档写作规范](writing.md) 组织内容。先说明读者任务，再写前提、操作与验证结果。使用短句、主动句和一致术语。

## 文档职责

| 位置 | 维护内容 |
| --- | --- |
| `AGENTS.md` | 通用工作约定、安全红线与按任务必读入口 |
| `README.md`、`README.zh-CN.md` | 对应语言的项目介绍、使用入口、快速开始与部署说明 |
| `devdocs/` | 公开、通用的项目开发文档，包括环境、实现、支付、测试、运维与排障 |
| `references/` | 公开的外部参考资料及来源索引；不作为本项目实现状态的说明 |
| `.local/devdocs/` | 仅适用于本机或私有环境的开发与运维文档，不入库 |
| `.local/references/` | 私有外部参考资料，不入库 |
| `ROADMAP.md` | 进度、验证状态与未来规划 |
| `CHANGELOG.md` | 发布历史 |
| `.tmp/<task-slug>/` | 临时计划、日志、截图、检查报告等任务工件 |

文档直接描述当前有效行为，避免“这次改了什么”“以后准备做什么”。排障内容写明现象、适用条件、原因、处理和验证方式；未验证的猜测留在任务工件中。纯文档修改核对链接、命令和双语一致性，不为文字变化补业务测试或重启服务。

先按用途选择 `devdocs/` 或 `references/`，再判断内容能否公开。本机实际域名、路径、进程名称和维护记录写入 `.local/devdocs/`，通用文档使用占位符。外部资料的保存方法见 参考资料索引。

操作本机或 VPS 前，先查看 `.local/devdocs/index.md`（若存在）。公开文档只说明该查找约定，不链接到被忽略的文件。不要在文档中保存密钥。

## 定制热词站

本节仅适用于明确创建或定制站点的任务。由模板创建的站点是独立仓库，以来源模板为 `upstream`。当前仓库的修复可直接完成；是否向模板回流由独立任务决定，不作为本次修复的前置条件。

使用仓库自带的 `new-hot-site` skill 创建和定制站点。视频站的素材默认复制，不重新生成；纯浏览器工具按[工具首页接入](#使用独立的浏览器工具首页)定制，无需准备生成源视频。缺的信息写成 `TODO(site): …`。开发 VPS 默认建立静态 HTTPS 公网预览，由宿主禁止收录；主机身份未知时先核实环境，不按路径猜测。见 [VPS 预览](vps-preview.md)。创建器不自动提交或发布。

以下后端定价、资源和支付配置仅在需要完整应用时执行，静态站可跳过。

### 1. 创建并配置站点仓库

先在本地准备一次模板和依赖。将 `<owner>` 换成自己的 GitHub 账号：

```bash
git clone https://github.com/qianshuixia/shrimpreel.git shrimpreel
cd shrimpreel
pnpm install --frozen-lockfile
pnpm create-project moonhop.ai "Moon Hop"
cd ../moonhop.ai
pnpm install --frozen-lockfile
git remote add origin git@github.com:<owner>/moonhop.git
```

命令从本地已提交的 HEAD 创建同级目录 `../moonhop.ai`，并完成站点配置。品牌和默认关键词都是 `Moon Hop`，不追加 `AI`。关键词不同可加 `--keyword "Moon Hop Dance"`；中文名称无法生成资源名时，加 `--slug moon-hop`。生成过程不下载远端、不安装依赖、不提交、不推送、不部署。

新项目保留共同 Git 历史。新站的 `upstream` 取模板的 `origin` 地址；模板缺少 `origin` 时直接报错，不继承模板自身的外部上游。未提交改动和本机私有文件不复制；唯一例外是 `.env` 中的有效 `HOST_KIND`，创建器仅白名单继承该字段，已有目标声明保持不变。创建器还会在目标 `.env` 缺少 `SESSION_SECRET` 时生成32字节随机数（64位十六进制），以权限 `600` 写入；不继承来源密钥，不输出密钥，不替换已有值（包括空值）；生成器使用当前实现处理 HEAD 的模板文件，因此新写但未提交的生成器文件也不会出现在新项目中。不要使用 GitHub 的 “Use this template”，否则会失去共同历史。

目标已存在时默认报错。明确需要覆盖时，运行：

```bash
pnpm create-project moonhop.ai "Moon Hop" --force
```

`--force` 覆盖模板中对应的普通文件，包括这些文件已有的个性化修改；保留私有配置、依赖、独有文件及 `.git`，但删除模板专用的 `wrangler.staging.jsonc`。已有仓库的分支、HEAD、暂存区和 `origin` 保持不变，覆盖内容留在工作区，不自动暂存。无共同历史、`upstream` 冲突或 `.git` 为链接式 worktree 指针文件时拒绝覆盖；没有 Git 的目录会建立模板历史。覆盖写入中途失败可能已部分更新，不提供事务回滚。

已有 `origin` 时跳过绑定命令。生成后按输出清单补齐双语文案、素材、定价、私有配置和云资源，再完成检查与构建。后续模板更新仍用 `git fetch upstream` 和 `git merge`。

旧入口 `node scripts/new-site.ts` 继续支持在已有站点中配置，默认只预览，加 `--write` 才写入。它仍默认把关键词加上 ` AI` 作为品牌；需要原样品牌时显式传 `--brand "Moon Hop"`。

模板历史检查会拒绝可达提交中出现过的私有路径（含后来删除或合并引入的文件），避免私有内容随 Git 对象传播。只携带当前 HEAD 历史，不携带其它分支与标签，也不自动改写历史。构建产物按根目录过滤，`src/build` 等源码目录保留。

配置修改按字段定位，保留其他风格、正文、注释及无关变量。DB、KV、MEDIA 和生成队列按绑定身份定位；必要字段缺失或绑定重复时，在写入前拒绝。JSONC 的换行和字段顺序不影响资源 ID 重置。

排查创建失败时，查看终端堆栈、Git 操作名和退出码。Git 原始参数及 stderr 不输出，避免泄露远端凭据。清理失败会另外报告残留路径及原因，不覆盖原始失败；按提示检查残留后再重试。实现与负例见 创建命令可维护性修复（本地记录：`../.rope/issues/create-project/maintainability-fixes.md`）。


### 2. 核对配置与定价

脚本一次改好以下内容，并列出剩下必须人工完成的清单：

- `site.ts`：关键词、品牌、域名、邮箱、默认风格的 `id`（`styles[0].id`）、文章 slug、长尾词、发布/更新日期；同时清空旧站的站长验证、IndexNow key 和统计 ID。
- `src/content/en.ts`、`zh.ts`：同步默认风格的关联键，保留正文及其他风格文案。
- `wrangler.jsonc`：静态 Worker 名称；`wrangler.backend.jsonc`：后端资源名和 ratelimit `namespace_id`，D1/KV id 重置为占位值。
- `package.json`：`name`。
- 删除 `wrangler.staging.jsonc`（模板自身的预发配置）。

需要完整视频应用时，在 `src/config/site.ts` 配置价格和生成参数：

| 字段 | 用途 |
| --- | --- |
| `packages` | 积分包与价格 |
| `subscriptionsEnabled`、`plans` | 订阅开关与套餐；开关为 `false` 时只卖积分包 |
| `durations` | 可选视频时长与积分消耗 |
| `video.falModel` | fal 使用的生成模型 |
| `anchorPriceCents` | 可选划线原价，只能填写该套餐真实卖过的价格 |

价格页根据余额可购买的最长和最短时长显示可生成数量。生成器余额不足时，直接下单够用的最便宜积分包。

### 3. 改文案

`src/content/en.ts`、`src/content/zh.ts`。文案通过 `{keyword}` 等变量套用。每个词至少要重写 hero、whatIs、ideas、FAQ 和两篇文章，首页正文要自然覆盖长尾词。首页的痛点（`problem`）和对比（`withWithout`）区块按新趋势改，写不出真实内容就设为 `null`，不渲染。整站只换关键词会被 Google 判为 [scaled content abuse](https://developers.google.com/search/docs/essentials/spam-policies#scaled-content)。

- **文章**：在 `site.ts` 的 `articles` 加一项（`key`、`slug`、发布和更新日期，可选 `related`），再在每种语言的 `articles` 里补同名 key，缺了 typecheck 会报错。文章页地址是 `/<slug>`，自动进入 `/guides` 列表、sitemap 和其它文章的“相关文章”。`trend`、`howTo` 两篇被首页直接链接，不要删。建议每站至少一篇 1,200 词以上的支柱页，加 4–6 篇长尾页（教程、灵感、排错、对比）。
- 文案按语言拆包，浏览器只下载当前语言（含法律页全文）。组件里照常用 `getContent(locale)`；只有在根路由之外、渲染之前要用文案时，才需要先 `await loadContent(locale)`。
- 加一种语言：在 `site.ts` 的 `LOCALES` 和 `LOCALE_META` 里登记，新建 `src/content/<locale>.ts`（类型与 `en.ts` 一致），再在 `src/lib/i18n.ts` 的 `loaders` 里加一行动态 import。

### 4. 换素材

以下视频素材要求适用于视频站。纯浏览器工具只需准备实际使用的静态资源、分享预览图和图标。

- `seed/templates/<风格 id>-<秒数>s.mp4`：生成用的源视频，每种风格的每个时长档位一段（`site.styles[].sources`），部署后上传到 R2 的 `templates/`。
- `public/demo/*`：首页展示视频和海报。必须是自有或已获授权的素材，在 `site.styles[].examples.*.credit` 写明来源。
- `public/og.png`、`public/favicon.svg`。
- **多种舞蹈风格**（可选）：在 `site.styles` 里加项。每项有 `id`（写入 `generations.template_id`，发布后不要改）、`sources`（每个 `durations[].id` 一个文件）、`prompt`（`null` = 用 `video.yir.prompt` / `video.nanoapi.prompt`）、`scene`（yir 两步走的 `{ frame, prompt }`，`null` = 单步）和 `examples`（`original`、`aiVersions`、`madeWith`）。第一项是默认风格。同时在 `en.ts`、`zh.ts` 补 `styles['<id>'] = { name, tagline }`。只有一种风格时界面没有风格选择；多于一种时生成器出现选择（`/?style=<id>` 预选），首页 hero 出现风格标签，“Made with”每种风格一行。
- `node scripts/generate-placeholder-media.ts`（需要 ffmpeg）按 `site.styles[].sources` 的文件名和品牌名重新生成原创占位素材。之后删掉 `seed/templates/` 里旧风格的文件。

### 5. 按需配置后端 `wrangler.backend.jsonc` 的 `vars`

`SITE_URL`、`APP_ENV=production`、`PAYMENT_PROVIDER`、`VIDEO_PROVIDER`、`MODERATION_PROVIDER`、`TURNSTILE_SITE_KEY`、`ADMIN_EMAILS`、`EMAIL_FROM`、`*_PRODUCTS`、`GOOGLE_CLIENT_ID`；创建资源后把 D1/KV id 写回（见下文）。

### 6. 在支付商后台建商品

为每个积分包创建一次性商品。订阅开启时，为每个订阅套餐创建订阅商品。

将 ID 写入 `WAFFO_PRODUCTS`、`DODO_PRODUCTS` 或 `STRIPE_PRODUCTS`。Stripe 使用 Price ID（`price_...`）。页面价格与支付商配置必须一致，实际收费以支付商后台为准。

| 支付商 | 创建商品的工具 | 补充配置 |
| --- | --- | --- |
| Waffo | `node scripts/waffo-setup.ts --store STO_xxx --apply` | 订阅客户门户需要 `WAFFO_STORE_ID` |
| Dodo | `node scripts/dodo-setup.ts --apply --write-env` | `--webhook <url>` 同时创建 webhook；多站点共用 business 时用 `--brand <brand_id>` |
| Stripe | `node scripts/stripe-setup.ts --apply --write-env` | `--webhook <url>` 同时创建 webhook |

这些命令会写入服务商配置。`--write-env` 会更新本地配置；不要将密钥加入版本控制。关闭订阅开关时，setup 脚本不创建订阅商品。

### 7. 本地验证

运行 `pnpm lint && pnpm check && pnpm test && pnpm build`。默认不运行浏览器；e2e、smoke 和支付 sandbox 按专项任务单独验收。SEO 检查对已启动的站点运行。静态发布用 `pnpm run deploy`，后端发布用 `pnpm run deploy:backend`，后者先执行部署体检。

### 8. 上线后

- 运行 `pnpm seo:check --base https://<domain> --production`。
- 在 Search Console 和 Bing Webmaster 验证站点，提交 `https://<domain>/sitemap.xml`。
- 配置了 `site.seo.indexNowKey` 时，运行 `pnpm seo:indexnow --submit`。
- 用 Claude Code 时，`launch-audit` skill 会一次跑完这些检查和其余上线清单（见“部署到 Cloudflare”）。

### 模板源仓库维护

仅维护模板源仓库及其外部上游时，读取 [模板维护](template-maintenance.md#模板源仓库的远端)。这里的远端记录不决定派生仓库的身份。

### 合并模板更新

仅在用户明确要求从模板同步更新时执行。先核对目标仓库与来源；下列 `upstream/main` 是示例引用，应替换为核实后的远端与分支，不能据远端名称判断仓库身份。

用 Claude Code 时直接说“同步模板”。`sync-upstream` skill（`.claude/skills/sync-upstream/`）会先出同步计划，再合并、按下面的分层解决冲突、补本地配置并跑完整验证，合并结果停在暂存区等你确认后再提交。站点里还没有这个 skill 时，让它读模板里的版本：`git show upstream/main:.claude/skills/sync-upstream/SKILL.md`（Windows Git Bash 前面加 `MSYS_NO_PATHCONV=1`）。

手工合并前确认工作区干净。依赖按站点当前的锁文件准备：已有依赖可直接复用；旧 npm 站点缺少依赖时用 `npm ci`，不要提前运行 `pnpm install`。否则新生成的锁文件可能阻止合并。

手工合并：

```bash
git fetch upstream
mkdir -p .tmp
mkdir -p .tmp/sync-upstream/template
git archive upstream/main scripts/sync-plan.ts src/build/worker-environment.ts .env.example | tar -x -C .tmp/sync-upstream/template
node .tmp/sync-upstream/template/scripts/sync-plan.ts   # 同步计划，只读
git merge --no-ff --no-commit upstream/main
```

按同步计划解决冲突后再安装依赖：`package.json` 只保留站点的 `name`，其余依赖与脚本取模板；采用模板的 `pnpm-lock.yaml`。首次从 npm 迁移时，模板已删除 `package-lock.json`；若它出现修改/删除冲突，用 `git rm package-lock.json` 接受删除。依赖声明与锁文件处理完后，运行 `pnpm install --frozen-lockfile`，再运行基础检查与构建。仅完整模式需要初始化本地数据；按需浏览器验收前运行 `pnpm seed:local`。

新迁移只在本地验证时使用 `pnpm db:migrate:local`。远端迁移放在已授权的部署步骤中执行。

- 同步计划用模板最新版的 `scripts/sync-plan.ts`，列出：同步基线、模板的新提交、按层归类的改动（共用代码 / 站点层 / 站点已删除 / 依赖锁）、两边都改过的文件、站点改过的共用文件、新 migration、新增的 vars 和密钥。`--json` 输出机器可读结果。
- 基线是 `git merge-base HEAD upstream/main`，只能用 `git merge` 同步。squash、rebase 或 cherry-pick 模板提交会让基线停在原地，下次计划会重复列出已合过的提交。
- 合并提交信息末尾加一行 `Template-sync: <模板 commit sha>`（计划最后会打印），`git log --grep "Template-sync:"` 可以查历次同步。
- 同步分层见 [模板维护](template-maintenance.md#创建与同步的分层约定)。站点值按分层保留；站点已修复的共用代码需逐项核对后保留或采用模板的等效修复，不能因文件归属直接覆盖。向模板回流另行安排。
- 这些文件冲突时，保留站点自己的值，同时接受模板新增的键；文案缺键时 typecheck 会报错。
- 模板改了 `wrangler.staging.jsonc` 时，站点里会出现“修改/删除”冲突，用 `git rm wrangler.staging.jsonc` 解决。

## 使用本地调试接口

以下接口仅在完整模式存在，且仅接受本机直连。生产与预发环境返回 404。

| 接口或设置 | 用途 |
| --- | --- |
| `POST /api/auth/dev-login` | 开发登录；本地管理员邮箱为 `admin@example.com` |
| 上传表单的 `mockOutcome=reject` | 在 mock 审核下模拟拒绝图片 |
| `POST /api/dev/sweep`，请求体 `{"days":8}` | 模拟保留期清理，仅处理当前用户的媒体 |
| `GET /api/dev/emails?to=<email>&ref=<id>` | 查看本地模拟发件箱 |
| `POST /api/dev/takedown-reminders` | 用 `takedownId`、`hours` 模拟举报超时提醒 |

本地邮件只模拟发送，以发件箱为准。`TURNSTILE_SITE_KEY` 留空时关闭本地人机验证。

`ADMIN_EMAILS` 中的邮箱登录时会获得管理员角色。移除邮箱不会撤销已有角色，还需要在 `/admin/users` 的详情页取消管理员。

## 脚本格式与执行

维护中的 Node 脚本统一使用 `.ts`，类型与实现放在同一个文件，不再维护 `.mjs` 配套的 `.d.mts`。使用 Node.js 24 直接运行，例如 `node scripts/doctor.ts --offline`；仅使用可擦除的 TypeScript 类型语法，类型检查仍由 `pnpm check` 完成。ESLint 的 TypeScript 配置由 jiti 加载。

SEO 脚本校验域名时使用 `string` 类型的局部变量，保留站点配置的字面量类型。不要直接将 `site.domain` 与 `example.com` 比较：派生站点换成真实域名后会触发 TS2367。单元测试通过编译器内替换真实域名检查两个脚本，不请求搜索引擎。

同步计划直接复用 `src/build/worker-environment.ts` 的密钥登记规则；隔离执行只需导出计划脚本、该模块和 `.env.example`，不加载支付同步或站点配置。支付脚本的宽松参数解析可能把缺值参数记为布尔值，读取字符串参数时先判断真实类型，不能用类型断言代替检查。

PM2 的 `ops/ecosystem.config.cjs` 保留其配置入口格式。Vite 编译生成的 `dist/**/main.mjs` 是部署产物，不是手写脚本，不修改产物扩展名。

### 排查完整构建失败

`pnpm build:full` 失败时，异常包含部署目标和当前配置文件名，并保留退出状态、信号或原始启动错误。结合前面的子进程输出排查对应步骤；不增加自动重试或降级，也不输出完整环境变量。

## 使用独立的浏览器工具首页

每个站点接入一个核心工具首页，辅助说明继续使用现有文章、指南和政策路由。默认 `pnpm dev`、`pnpm build` 不需要后端配置。模板不提供具体图片压缩或文档处理算法。

### 接入首页与文案

1. 在 `src/content/` 编写工具组件，使用 `useContent()` 读取双语文案。组件可以直接导入自己的 CSS；公开模型、字体或预编译脚本可放在 `public/`。
2. 在 `src/content/site-ui.tsx` 的 `siteUi` 对象设置 `Home`。组件只输出正文，共用外壳负责导航、页脚和主内容容器。
3. 修改 `src/content/en.ts`、`zh.ts` 的纯文案工厂。不要从它们导入组件、CSS 或浏览器模块：构建工具与后端也会调用这些工厂。
4. 按真实用途改写首页元信息，并按需填写以下接入字段。可选组件与数据可分别省略，不需要建立额外配置框架。

| 位置或字段 | 用途 |
| --- | --- |
| `siteUi.Home` | 工具首页正文；省略时使用模板默认首页 |
| `siteUi.Nav`、`siteUi.Footer` | 分别替换全部公开页面的导航或页脚；省略的一项保留模板组件 |
| `Content.meta.homeTitle`、`homeDescription`、`ogImageAlt` | 双语首页元信息及分享图说明 |
| `Content.homePageJsonLd` | 自定义首页的结构化数据；省略时不输出默认视频结构化数据 |
| `Content.navigationLinks` | 模板导航的完整资源列表；空数组可清空 |
| `Content.footerLinks` | 仅替换模板页脚的资源列；法务、语言和条件 Cookie 设置仍保留 |
| `Content.homeAction` | 文章、账户、付款成功及分享页返回工具的目标，例如 `/#compress` |

站内链接使用无语言前缀的根相对路径，例如 `/guides`、`/#compress`。模板解析后得到当前语言的路径，并根据 `src/config/pages.ts` 过滤当前模式不可用的页面。查询参数和锚点保留；`#compress` 表示首页锚点，外部网址和 `mailto:` 保持原样。定制导航页脚使用 `availableSiteLinks` 或 `siteLinkHref` 复用这套规则，见 `src/lib/site-links.ts`。

自定义首页未设置 `homeAction` 时，行动入口返回对应语言首页，不猜测视频的 `#create`。显式目标在静态模式不可用时隐藏对应入口。默认视频站的完整模式仍使用 `#create`，并保留文章风格预选参数；默认静态视频站不新增创建按钮。

错误示范：把首页组件放进文案工厂会让构建工具和后端被迫加载 UI；替换工具正文却保留 `#create` 会产生无效入口。组件缺省可以使用默认页，已配置组件的导入或渲染异常必须保留原错误，不能捕获后静默改回默认页。根错误页使用模板外壳展示故障，避免坏定制外壳反复抛错。

### 保留公共控件

首页、文章、指南和政策页统一使用 `SiteFrame`。完整模式的 `SiteNotice`、`SupportButton` 由外壳保留，不由定制导航页脚替代。专用后台布局保持不变。

只调整链接时，优先保留模板导航页脚。需要替换组件时，遵守以下接入约定：

- 从 `src/components/Nav.tsx` 复用 `LanguageSwitcher` 或 `LanguageLinks`；可同时复用 `ThemeToggle`。
- 从 `src/components/Footer.tsx` 复用 `CookieSettingsButton`，仅在 `CONSENT_REQUIRED` 为真时渲染。该控件打开现有同意设置，不另建事件或横幅。
- 仅在 `hasBackend()` 为真时渲染 `AccountButton`，避免静态页读取会话。保留站点实际需要的法务链接。

最小接法见 `tests/fixtures/site-tool.tsx`，纯数据示例见 `site-tool-content.ts`，样式见 `site-tool.css`。示例只选择本地文件并展示文件名，不执行压缩或上传。移入 `src/content/` 后调整相对导入，再从 `site-ui.tsx` 引用；测试夹具不会自动成为默认站点。

### 核对内容与产物

替换首页不会自动清除模板业务内容。两种语言均需重写 SEO、政策、文章、导航和页脚文案，按实际文件处理及上传行为描述隐私。共用法务工厂测试独立核对模板政策，不验证派生站自写政策的法律或业务准确性。静态 `llms.txt` 的摘要来自英文 `whatIs.paragraphs[0]`，也要同步改写；共享页面的可用范围仍由页面注册表维护。

运行 `pnpm lint && pnpm check && pnpm test && pnpm build`，再用 `pnpm preview` 检查双语首页、指南、政策、`/health.json`、页面元信息及 CSS 产物。配置同意统计时核对 Cookie 设置入口；浏览器交互按专项任务验收。组件导入失败或异常应留下可定位的诊断。完整应用兼容验证使用 `pnpm build:full`，配置前提见[运行维护](operations.md)。

对运行中的工具站执行 `pnpm seo:check --base http://127.0.0.1:8787 --custom-home`；完整宿主另加 `--full`。该参数只取消首页的固定 JSON-LD 类型要求，保留格式错误、通用 SEO 及文章检查，见 [SEO 检查规则](SEO_AUDIT.md#结论)。错误示范：工具首页已用 `WebPage`，却为通过默认视频检查补入不存在的报价或 FAQ。

`pnpm create-project` 只复制已提交 HEAD，未提交的工具接入不会进入新站。后续复用用户、任务或支付系统仍需按现有完整模式准备后端；逐项启用能力属于后续规划，本轮未提供这种装配能力。

第三方预编译脚本放在 `public/**/vendor/`，保留许可证及来源。该目录不参与 ESLint；自己维护的浏览器模块仍参与检查。
