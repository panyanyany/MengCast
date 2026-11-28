# MengCast

[简体中文](README.zh-CN.md)

MengCast is a local newsroom and video production workbench for a cat-and-dog news show. Use the workbench to review stories and shot plans, then produce and export an episode with the CLI or the web interface. The bundled preview uses original placeholder media.

## Quick start

1. Use Node.js 24 and pnpm 10.33.0. Run `pnpm install --frozen-lockfile`.
2. Create a local `.env` and configure a password hash using the [workbench setup](devdocs/mengcast-cli.md#本地网页工作台).
3. Run `pnpm build:studio` and `pnpm studio`. Open `http://127.0.0.1:4178` and sign in to view the preview.

The preview runs without provider credentials. Research, speech and video generation require their respective provider settings. See the [CLI and workbench guide](devdocs/mengcast-cli.md).

[MIT License](LICENSE)
