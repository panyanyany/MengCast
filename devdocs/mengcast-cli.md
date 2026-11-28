# 萌宠联播制作 CLI

CLI 接收已经录制或用文本转语音（TTS）生成的原始配音。用 `--speed` 在生成视频前调整语速，保留音高。默认沿用工作台「设置 → 默认播报语速」，未配置时为 `1.0`，范围为 `0.5` 到 `2.0`。配置 `KIE_API_KEY` 后优先通过 Kie.ai 生成对口型主播镜头（主模型失败时自动切换备用），未配置时沿用 H3。每次从同一份原始配音开始，因此从 `1.0` 改为 `1.5` 时不会累积变速。

准备 Node 24、pnpm、FFmpeg 和 FFprobe。给整期成片烧录中文字幕还需要带 libass 的 FFmpeg 和 Noto Sans CJK SC 字体。

## 先试听配音

```bash
pnpm mengcast prepare --audio narration.wav --speed 1.5 --out .tmp/shot-1.5x.wav
```

本地处理无需调用视频服务。命令补足不满 3 秒的短配音和末尾不足一秒的部分。变速后超过 15 秒的台词需要拆分。

## 生成或重做单个镜头

在本地 `.env` 设置 `KIE_API_KEY`（优先走 Kie.ai `magi-2/reference-to-video` 1080p；主模型明确失败退费时自动切换备用 `bytedance/seedance-2-5-flash` 480p，支持 4–30 秒），或沿用 `VIDEO_GENERATION_API_KEY`（H3 768p，支持 3–15 秒）。每次执行 `generate` 都会建单并按镜头时长计费。

```bash
pnpm mengcast generate --image cat.jpg --audio narration.wav --speed 1.5 \
  --prompt '主播正视镜头，以新闻播音的方式朗读，保持固定机位。' \
  --out .tmp/cat-shot-v2.mp4
```

重新生成时指定新文件名。CLI 为每个输出保存同名 `.mp4.task` 收据。如果任务仍在运行或视频下载失败，用同一个输出路径恢复查询和下载。

```bash
pnpm mengcast resume --out .tmp/cat-shot-v2.mp4
```

网络中断且收据只有“提交中”时，先到服务商后台核对是否建单。找到任务后可以把任务编号填回收据，再运行 `resume`。任务编号和密钥应保存在本地。

## 导出整期节目

按实际播出顺序传入主播、图卡和片尾的视频片段。可选的 SRT 使用整期时间轴；可选的 `--overlay` 传入 JSON 配置，为成片烧录左上角演播室台标（主播段）与字幕上方的广播下栏标题信息条（图卡段留空不重复叠加）。来源说明可以放在片尾片段中。更换单个镜头后重新核对字幕时码，再导出整期。导出保留各段的播报速度。

```bash
pnpm mengcast export --out .tmp/episode.mp4 --subtitles captions.srt \
  cat-shot.mp4 news-card.mp4 dog-shot.mp4 credits.mp4
```

采编与审核见[新闻采编与视频制作知识底座](editorial-production.md)。

## 本地网页工作台

工作台生成主播镜头时，会把当段口播稿和配音一起提交。提示词要求保留参考图的演播台构图，按配音做口型。合片步骤统一添加字幕。

工作台使用一个管理员账号。首次启动前，在本机私有 `.env` 设置 `MENGCAST_WORKBENCH_PASSWORD_HASH`。缺少有效散列时无法登录。以下 Bash 命令从终端读取密码，只把散列写入已有的 `.env`。请先确认该变量尚未设置。用户名默认为 `admin`，可用 `MENGCAST_WORKBENCH_USERNAME` 更改。

```bash
IFS= read -rs -p '工作台密码：' mengcast_password
printf '\n'
printf '%s' "$mengcast_password" | node --input-type=module -e '
  import { randomBytes, scryptSync } from "node:crypto";
  import { readFileSync, appendFileSync } from "node:fs";
  const password = readFileSync(0, "utf8");
  if (password.length < 12 || password.length > 256) throw new Error("请输入 12 至 256 个字符。");
  if (/^\s*(?:export\s+)?MENGCAST_WORKBENCH_PASSWORD_HASH\s*=/m.test(readFileSync(".env", "utf8"))) {
    throw new Error("工作台密码散列已配置。");
  }
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32);
  appendFileSync(".env", "\nMENGCAST_WORKBENCH_PASSWORD_HASH=scrypt:" + salt.toString("hex") + ":" + hash.toString("hex") + "\n");
'
unset mengcast_password
```

先构建工作台，再启动成品服务。日常预览用 PM2 托管。

```bash
pnpm build:studio
pm2 startOrRestart ops/mengcast-studio.config.cjs
```

浏览器打开 `http://127.0.0.1:4178`。开发 VPS 上通过 SSH 转发该端口。没有 PM2 时，构建后可执行 `pnpm studio`。工作台只监听回环地址。

登录后可在工作台播放使用原创占位素材的内置示例。通过 HTTPS 域名访问同一工作台时，先配置 `MENGCAST_WORKBENCH_ORIGIN`，并让反向代理使用该域名作为 `Host`，代理至同一个回环服务。实际部署步骤见[VPS 预览](vps-preview.md)。

1. 在工作台的 `.env` 设置 `FISH_API_KEY`。重启工作台后，新生成或重做的镜头使用 Fish Audio。默认使用 `s2.1-pro-free`。可以用 `MENGCAST_CAT_VOICE_ID` 和 `MENGCAST_DOG_VOICE_ID` 分别覆盖猫/狗主播音色；留空时默认使用内置固定的中文新闻女声与男声，避免随机切声。工作台在合成配音时传入默认播报语速，整期导出会自动按广播基准归一化各段响度并按中文标点切分短句字幕。未配置密钥时使用原有兼容配音服务。在「设置」配置主播视频服务。
2. 点击「开始采集」。默认从 NASA RSS 发现新闻，模型选择和排序最多两条，并对每段决定用主播、照片、视频或示意动画。配置了搜索服务时，模型可请求全网补查媒体。详情记录画面用途、选择理由、来源及许可状态。

若要围绕特定主题制作，在「开始采集」旁填写主题。近期动态默认查最近七天，最多选两条。专题回顾围绕一条主线编排。结果显示实际查询范围，也可调整模式或日期重查。

「最近的科技新闻」等科技宽主题从栏目预设来源采集。可在本地设置调整这些来源。具体事件通过 Scrappa 查找原始报道，再根据已有来源自动补查一轮，最多四个问题。结果页可以针对一条待核或失败的问题继续补查。

从串联单打开「整期来源路径」，查看初次采集、补查、采用与暂缓理由。从某段打开「查看依据」，查看原文与播出位置的理由。部分补查失败时仍可用已核实材料编排。没有足够材料时会保留上一次串联单和本次调研结果。

在首页开始采集会先打开一个独立的节目草稿。使用「复制链接」可在另一个浏览器登录后返回同一期，「节目历史」可查找过往草稿。重新采集同一期或重做素材沿用本期地址。若编排阶段超时或失败且本轮已核验原文，失败卡片下方会直接展示具体原因与「继续采集」按钮，复用已核验原文继续编排而无需重新搜源。草稿状态服务端保存，工作台进程重启会把仍在处理的任务标为中断。

手机端先显示草稿标题和实际采集阶段。可预览时，首页下方显示节目预览和串联单。展开「调整采集条件」可更改主题、范围并重新采集。采集异常或部分完成时，从状态提示展开运行详情。

点选串联单中的一段，下方按顺序显示采用的素材。原图可以单独打开，动画和资料视频在卡片内播放。新采集的简版示意动画在后台准备，失败的卡片可单独重试。旧节目迁移保留现有文件，未制作的动画可从卡片手动准备。

在「画面取材记录」展开每条新闻的画面任务、视觉形态（实拍素材、示意动画、新闻图卡）、原文和补搜步骤。系统按电视屏幕可读性与紧凑节奏，为每条新闻规划 3 至 4 个多模态画面任务（实拍、2D 动态信息图、中文广播图卡交替搭配）；实拍补搜无果时优先自动降级为本地免费图卡或 2D 动画，不轻易退回为主播出镜。每条新闻仅在第 1 段安排 4–5 秒简短主播导语（15–24 字）并由猫/狗双主播交替切题，后续 3 至 4 段由画外音配多模态画面快速切换（每段约 5–7 秒），既显著压低视频 API 成本，又避免单一静止画面停留过久。无图注或分辨率过低的缩略图不直接作为画面证据。视频片段可查看原片时间码。Scrappa 配置可读取 X 原帖、作者自续帖和有限页回复，界面显示取得范围。

采编请求按供应商配置进行重试和切换。次选网页搜索可使用单独配置的 Brave 密钥。视觉供应商需要兼容图片输入。后台工作台日志记录服务、阶段、尝试次数和结果，省略凭据和内容。

搜索、公开原文和媒体读取、文本编排收到 HTTP 500、502、503 或 504 时，最多再试两次。参数或密钥错误直接反馈。

3. 点击「生成视频」。工作台按照保存的声画计划生成旁白和各段画面，最后合成 MP4。主播镜头按 `主播 + 参考图内容 + 题材/栏目 + 精确台词 + 音色配置 + 语速 + 视频服务商` 隔离缓存在 `.local/mengcast-workbench/anchor-cache/`（自动保留最近 50 段，不同题材或更换造型绝不串台；单段重做时跳过缓存重新生成）。顶部「设置」弹窗显示已缓存段数与占用空间，并提供带二次确认的「清空缓存」按钮（任务运行中禁止清空，清理不影响历史草稿已有成片）。实拍、图卡与 2D 动画等画外音镜头会在安全角自动叠加猫/狗主播圆形小头像与实时音频驱动声波角标。可以先看计划。成片直接在首页播放，也可下载。
4. 在「节目详情」重做某段。动画渲染首次失败后自动修订代码一次，再失败则显示段落错误。已有成片和成功镜头仍可使用。恢复失败段后可继续合片。

在本项目 `.env` 设置 `MENGCAST_TEXT_API_BASE`、`MENGCAST_TEXT_API_KEY` 和 `MENGCAST_TEXT_MODEL`，可使用独立的 OpenAI 兼容采编接口。配音继续使用工作台设置。要启用全网素材补查，设置 `SEARCH_PROVIDER=scrappa` 和对应的 `SEARCH_API_KEY`，使用 Scrappa 的 Google 网页搜索。已有 Brave 配置可继续使用，缺省服务商仍为 Brave。主播镜头继续使用视频生成配置。独立文本与搜索凭据只从服务端读取。

如果节目需要自动示意动画，先在同一台机器构建渲染镜像。

```bash
docker build -f ops/editorial-render.Dockerfile -t mengcast-editorial-renderer:1 ops/
```

生成的 2D HTML/SVG 动态信息图代码（兼容旧 Three.js 模块）在禁网容器内由 Chromium 逐帧渲染，容器只接收该段代码和素材，模型代码不会在工作台进程里执行。新闻图卡采用本地无头浏览器离线渲染固定广播级 HTML/CSS 模板（禁用脚本与网络），非 16:9 实拍资料图合成时自动采用虚化暗化衬底替代纯黑边。

「手动制作」仍可更换参考图、上传配音、调整语速和导入本地镜头。独立的 TrendRadar 连接尚未接入。

## 排查工作台运行问题

设置、节目草稿、媒体和任务收据位于 `.local/mengcast-workbench/`。通用后台日志为工作区的 `workbench.log`。单期诊断在 `episodes/<草稿编号>/workbench.log`，以 JSON Lines 记录每次运行、具体阶段、耗时和脱敏原因。每期最多保留一份同目录归档 `workbench.log.1`。草稿页可查看失败或部分完成的摘要和运行编号。

```bash
# 查看草稿最近一次运行，也可追加运行编号查看历史运行。
node scripts/mengcast-diagnostic-report.ts '<草稿编号或链接>'
pm2 logs mengcast-studio --lines 50
```

## 节目预览与界面语言

「节目预览」同时展示节目串联单和声画对照稿。点击串联单的某段可查看画面排版或播放该段素材。「从头预览」按既定顺序播放可用的已制作节目。自动模式尚未出片时，可以按估算时码顺序预览主播静帧和字幕排版；生成后使用实际镜头时长。主播预览叠加萌宠联播台标、新闻标题条和左下角栏目日期。字幕独立置底。栏目日期取新闻发布日期。叠层用于节目预览。

页面右上角可切换简体中文和 English。按钮、栏目、表头和操作提示会切换，新闻资料、台词与媒体保持原文。

公开版的内置样例展示主播镜头和播放流程。
