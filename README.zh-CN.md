# 萌宠联播

[English](README.md)

萌宠联播是本地新闻采编与视频制作工作台，由猫和狗共同主持。可在工作台审阅新闻和声画计划，再通过网页或 CLI 制作并导出节目。内置示例使用原创占位素材。

## 快速开始

1. 使用 Node.js 24 和 pnpm 10.33.0，运行 `pnpm install --frozen-lockfile`。
2. 创建本地 `.env`，按 [本地网页工作台](devdocs/mengcast-cli.md#本地网页工作台) 配置密码散列。
3. 运行 `pnpm build:studio` 和 `pnpm studio`。打开 `http://127.0.0.1:4178` 并登录查看示例。

播放内置示例无需供应商密钥。采编、配音和视频生成需要配置对应服务。见 [CLI 与工作台指南](devdocs/mengcast-cli.md)。

[MIT 许可证](LICENSE)
