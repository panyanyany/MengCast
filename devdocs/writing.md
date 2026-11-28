# 编写与维护文档

按读者要完成的任务组织文档。先写操作和结果，再提供必要的背景。

本项目采用 GOV.UK 的内容设计方法，并借鉴 ASD-STE100 的清晰表达原则。中文文档不声明符合受控英语标准。

## 先确定读者任务

写作前明确三件事：

- 谁会读这篇文档。
- 读者要完成什么任务。
- 读者需要什么条件，怎样确认完成。

只保留支持该任务的信息。实现细节放进专题文档，入口页提供链接。相同事实只维护一份完整说明。

## 选择保存位置

默认编写通用、可公开的内容。按用途和适用范围选择位置：

| 内容 | 保存位置 |
| --- | --- |
| 本项目怎样开发、配置、测试和运行 | `devdocs/` |
| 外部文档、协议、文章或论文 | `references/`，登记来源、版本或获取日期 |
| 本机或私有环境的实际配置与操作记录 | `.local/devdocs/`，不入库 |
| 私有外部资料 | `.local/references/`，不入库 |

公开操作示例使用 `<domain>`、`<project-dir>` 等占位符，说明替换方法。公开文档不能依赖本机文件。外部原文与本项目采用的方法分别维护，用链接关联，避免混淆来源与实现状态。

完整职责见 [文档职责](development.md#文档职责)，外部资料登记方法见 参考资料索引。

## 把操作入口放在前面

页面开头写用途、前提和最常用的操作。较长的入口页提供任务导航。

使用能说明内容的标题，例如“启动本地服务”“处理端口冲突”。把关键词放在标题前部。按 H1、H2、H3 顺序使用标题，不用加粗文字代替标题。

相关原文：[GOV.UK 读者需求](https://guidance.publishing.service.gov.uk/writing-to-gov-uk-standards/writing-guidelines/meet-user-needs/)与[GOV.UK 内容结构](https://guidance.publishing.service.gov.uk/writing-to-gov-uk-standards/writing-guidelines/clear-structure/)。

## 用短句说明动作

- 一句话表达一个主要意思。
- 一个操作步骤表达一个动作。
- 用主动句，写清谁执行什么操作。
- 先写适用条件，再写操作。
- 同一个概念使用同一个术语。
- 首次出现缩写时解释含义，后文使用相同写法。
- 保留文件名、脚本名和错误码的准确拼写。

英文步骤优先使用命令式。英文操作句以不超过 20 词为目标，说明句以不超过 25 词为目标。中文按语义拆句，不机械套用英文词数。

示例：

> 如果 3000 端口已占用，先检查监听进程。若进程属于其他项目，选择空闲端口。然后运行 `E2E_PORT=3200 pnpm test:e2e`。

相关原文：[GOV.UK 清晰语言](https://guidance.publishing.service.gov.uk/writing-to-gov-uk-standards/writing-guidelines/clear-language/)与[ASD-STE100 官方说明](https://www.asd-ste100.org/STE_faq.html)。

## 选择便于扫读的格式

| 内容 | 使用格式 |
| --- | --- |
| 必须按顺序执行的操作 | 编号步骤 |
| 并列条件、要求或结果 | 项目列表 |
| 命令用途、配置映射、方案比较 | 简单表格 |
| 可复制的命令 | 标明语言的代码块 |
| 原因与机制 | 短段落，必要时加子标题 |

每段只解释一个主题。超过 5 句时拆段。列表避免多层嵌套。

链接文字说明目标，例如“支付商接入步骤”。不要使用“点击这里”。链接放在读者需要它的位置，避免把无关链接堆在同一段。

相关原文：[GOV.UK 链接写法](https://guidance.publishing.service.gov.uk/writing-to-gov-uk-standards/writing-guidelines/add-links/)。

## 发布前检查

1. 确认标题和开头说明读者任务。
2. 确认步骤包含前提、操作与可观察的结果。
3. 核对路径、脚本和参数，检查本地链接及章节锚点。
4. 删除重复说明、过期事实与无证据的承诺。
5. 同步两份 README 的任务入口、命令和行为说明。
6. 文档增删或改名时，更新 AGENTS.md 索引和项目结构文档。

开发指南只记录现状与已验证的方法。进度放入 ROADMAP，版本历史放入 CHANGELOG，任务日志放入 `.tmp/`。

## 维护用户文案

用户可见的页面、邮件和错误提示都维护 `en`、`zh` 两份。页面文案在 `src/content/en.ts`、`zh.ts`，`zh` 由 `Content` 类型约束缺键；邮件在 `src/server/email-templates.ts`。组件不写死用户文案，UI 与纯文案的具体边界见 [开发指南](development.md)。后台 `/admin` 只使用中文。

关键词、品牌和天数等从 `site` 读取。不编造评价、使用人数或划线原价；`anchorPriceCents` 只填写真实卖过的价格。首页可选区块 `problem`、`withWithout` 设为 `null` 时不渲染。

用户可见行为变化同步两份 README 和 ROADMAP；内部开发机制更新对应 `devdocs/`。当前事实、变更历史与未来规划分别维护。AGENTS 索引只登记长期维护说明，不登记 Rope 任务、规划或过程文档。
