# 维护 VPS 公网预览

新站默认提供纯静态 HTTPS 公网预览，无需数据库、后端密钥或 `APP_ENV`。预览使用构建产物，由 NGINX 和 PM2 托管；正式 Workers 部署见[运行维护](operations.md#cloudflare-部署)。

通过 `new-hot-site` 在开发 VPS 创建新站时，默认配置独立的泛域名预览并交付可点击地址。只启动 localhost 不算完成公网预览。个人电脑、生产 VPS 或未知主机不直接套用此流程；缺少环境、域名或权限时明确记录阻塞。用户明确要求仅本地创建时按其范围执行。

## 先确认运行配置

先按[主机身份](env.md#主机身份)读取 `.env` 的 `HOST_KIND`，再查阅 `.local/devdocs/index.md`（若存在）。缺少记录时核对实际进程、监听端口、NGINX 配置和证书；不沿用模板实例的值。

| 项目 | 需要确认的内容 |
| --- | --- |
| 域名与证书 | DNS、HTTPS 证书、续期方式及 NGINX 站点文件 |
| 进程 | 本项目的 PM2 名称、启动用户、项目目录及回环端口 |
| 静态产物 | `dist/site/client`，通过根 `wrangler.jsonc` 运行 |
| 完整模式（按需） | 后端配置、独立持久化目录及服务商参数，不与开发或测试数据混用 |

本机实际值写入 `.local/devdocs/`，不在维护文档保存密钥。

## 构建并启动静态预览

在项目根目录运行，替换预览域名和已经确认的空闲端口：

```bash
pnpm lint && pnpm check && pnpm test
SITE_URL=https://<preview-domain> pnpm build
SITE_URL=https://<preview-domain> pnpm exec vite preview --config vite.site.config.ts --host 127.0.0.1 --port <port> --strictPort
```

PM2 用上述 Vite preview 命令读取已构建的静态文件。进程使用同一个公开 `SITE_URL` 校验预览域名。更新时先构建再重启。制作工作台的独立 PM2 入口见[本地网页工作台](mengcast-cli.md#本地网页工作台)。

### 登录后使用工作台

使用已配置管理员账号的 `mengcast-studio`。工作台继续监听回环地址。将 `MENGCAST_WORKBENCH_ORIGIN` 设为预览站的确切 HTTPS 来源。代理使用该域名作为 `Host`，保留浏览器发送的 `Origin`，并关闭缓存。代理须用 `$remote_addr` 覆盖 `X-Real-IP` 供登录限流使用，避免透传客户端提供的值。设置、主题采集、媒体、任务与三期示例均走这个工作台，并由应用检查会话。

从旧预览切换时，备份当前 NGINX 和构建产物。移除旧的匿名主题代理和固定公开状态响应，再将工作台域名代理至同一个回环服务。验证未登录时首页进入登录页，直接访问工作台 API、样例和媒体被拒绝。验证登录、退出和 HTTPS 会话后再关闭旧的 `mengcast-public-topics` 实例。单独检查现有静态站和健康检查的代理职责。

### 旧版公开主题采集

启用公开主题采集时，使用 `ops/mengcast-public-topics.config.cjs` 启动工作台构建中的独立回环服务。它在端口 `4179` 读取 `.local/runtime/public-topics.env`，只配置 `MENGCAST_PUBLIC_TOPICS_ORIGIN`、独立文本服务的 `MENGCAST_TEXT_API_BASE`、`MENGCAST_TEXT_API_KEY`、`MENGCAST_TEXT_MODEL` 和 Scrappa 的 `SEARCH_API_KEY`。该文件不入库。

公开反代只转发 `/api/public/topics` 及其任务 ID 路径，保留请求的 `Origin` 并关闭缓存。主题服务仅提供采集和结果查询。本地设置、媒体及视频生成仍由回环工作台提供。上线前以两个独立会话验证互相无法读取结果，并确认默认示例可以打开。

公开采集失败时，可以用页面显示的任务编号在 `pm2 logs mengcast-public-topics` 中查找对应的 JSON 事件。日志记录阶段、供应商、HTTP 状态、重试序号、候选编号、来源域名和筛选结果。查询词、完整链接和原文不写入诊断日志。

NGINX 只代理已确认的回环端口，不映射仓库根目录，不暴露开发服务器。预览宿主添加：

```nginx
add_header X-Robots-Tag "noindex, nofollow" always;
```

检查实际页面和资源都收到该响应头；子 location 自己设置 `add_header` 时不能假设继承父级。正式静态产物的 `robots.txt` 允许抓取，不把开发预览限制写入正式产物，也不增加应用模式开关。

修改代码并构建后，使用已核实属于本项目的 PM2 名称重启。进程不存在时先核对启动配置，再建立本项目实例；不要重启其它项目。

## 验证访问

将 `<domain>` 替换为预览域名：

```bash
curl --fail https://<domain>/health.json
curl -I https://<domain>/
curl -I https://<domain>/zh/
curl -I https://<domain>/sign-in
curl -I https://<domain>/api/health
curl -I https://<domain>/missing-page
```

健康文件返回 `ok: true`，中英文首页正常；登录、API 与未知路径返回真实 404。核对 HTTPS 跳转、安全响应头和宿主 `noindex`。默认不运行浏览器 smoke；需要时按[测试指南](testing.md)单独验收。

## 按需预览完整应用

完整前后端使用 `pnpm build:full`，按目标准备后端与独立 API 来源，见[运行维护](operations.md#一次生成完整部署产物)。

既有同源 Wrangler 预览仍可用，不自动切换现存实例：

```bash
SITE_URL=https://<preview-domain> API_URL= pnpm build:legacy
node scripts/worker-dev.ts --config dist/server/wrangler.json --port <port> --persist-to <persist-dir> --origin https://<preview-domain>
```

完整预览使用 `APP_ENV=staging`，禁用开发登录、mock 支付与 `/api/dev/*`，服务商不得使用 mock；凭据由 `.env` 在内存中传入。需要迁移时显式使用生成配置和预览数据目录：

```bash
pnpm exec wrangler d1 migrations apply DB --local --persist-to <persist-dir> -c dist/server/wrangler.json
```

检查 `/api/health`、`/api/me`、开发路径 404 及禁止收录。未登录会话应为 `user: null`、`devLogin: false`；本地 Wrangler 不自动触发 Cron。能打开页面不代表支付、登录或生成已接通。

## 修改 NGINX 和证书

1. 确认本项目的站点配置，再修改该文件。
2. 运行 `sudo nginx -t`。
3. 检查通过后，运行 `sudo systemctl reload nginx`。
4. 按上面的验证步骤检查公网访问。

使用 Certbot webroot 验证时，保留 `/.well-known/acme-challenge/` 入口。确认自动续期和续期后的证书加载方式。

访问出现 502 时，先检查本项目的 PM2 状态、日志和本机健康接口，再核对 NGINX、证书与 DNS。具体进程名和日志路径从本机记录中获取。

## 原生 API 与任务的 PM2 配置

完整双目标构建通过后，可使用 `ops/ecosystem.config.cjs`。该模板分别运行 `dist/native-api/main.mjs` 和 `dist/native-task/main.mjs`；进程名来自 `package.json` 的 `name`，后缀分别为 `-api`、`-task`。它不会替换现存预览进程，切换前先核对归属。

在项目根目录准备权限为 `600` 的 `.env`，并在 `.local/runtime/` 准备 `api.json`、`task.json` 和libpq服务文件。字段按[运行维护](operations.md)中的原生宿主输入填写。Node通过 `--env-file` 自行加载应用配置，PM2配置不内嵌凭据。不要把私有文件提交到仓库。

```sh
pm2 start ops/ecosystem.config.cjs
pm2 restart ops/ecosystem.config.cjs --only <package-name>-api
pm2 restart ops/ecosystem.config.cjs --only <package-name>-task
```

应用环境由 Node 每次启动时从 `.env` 加载。PM2 从启动终端只保留系统路径、语言、时区和证书等变量。旧进程如果继承过应用变量，安排维护窗口，用新配置重新创建对应的两个进程并更新本机 PM2 保存状态。隔离验证使用 PM2 6.0.14。该版本保存时会将旧 `dump.pm2` 复制为 `dump.pm2.bak`。在对应的 `PM2_HOME` 核验两个文件中本项目进程的应用环境，只报告敏感键是否残留。按本机凭据处置流程处理仍含旧值的快照。

模板关闭PM2 IO代理（`pmx: false`），避免其IPC监听阻止原生排空后的自然退出；PM2仍负责进程管理。`kill_timeout` 为120秒，给HTTP和队列排空留出时间。隔离验收已验证两个真实产物分别重启，不改变另一进程PID；该验收使用独立PM2_HOME与本地测试依赖，不代表当前公网预览已切换原生后端。

## 配置静态主站与独立 API 域名

使用同一组公开地址构建并生成配置。默认从项目 `.env` 读取地址，进程环境中的同名变量优先。主站和 API 使用不同域名。

```sh
DEPLOY_TARGET=vps pnpm build:full
pnpm nginx:generate
```

生成器从 `.local/runtime/api.json` 读取回环地址和端口，把 HTTP 配置写到 `.tmp/nginx/<主站域名>.conf`。可通过 `--env-file`、`--api-host` 和 `--output` 指定路径。配置供 NGINX 的 `http` 层引入，同一个 NGINX 实例只引入一份使用该模板固定上游名的配置。HTTPS 和证书续期沿用宿主的配置。

生成前核对 `dist/frontend/nginx-build.json` 中的部署目标和两个公开地址。旧产物缺少该文件时重新构建。生成结果引用同一次构建的三个片段。`nginx-static-maps.conf` 在 `http` 层，`nginx-static.conf` 和 `nginx-public-proxy.conf` 在网站 `server` 层。网站根指向 `dist/frontend/client`。公开分享、配套分享资产和 SEO 文件由固定 API 上游处理，浏览器直接访问 API 域名。

API域名通过NGINX代理回环API监听。NGINX覆盖单值 `X-Real-IP` 并清除可伪造代理头；私有 `api.json` 的 `trustedProxyAddresses` 只登记实际本机代理地址。开发登录、mock支付、`/api/dev/*` 和Wrangler控制路径在公网入口返回404。

变更前备份现有站点和PM2配置。先执行 `nginx -t`，再按机器现有方式reload。验证主站公开页、私人深路径、API健康、404/410分享和独立重启。后端停机时静态页应保持200，API及公开动态转发应返回503。预发环境还须保留全站禁止索引规则；生成位置含自己的响应头，不能假设继承server层的 `add_header`。本段配置已在隔离NGINX与真实Native API验证，当前公网是否切换以 `.local/devdocs/` 事实记录为准。
