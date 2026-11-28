# 维护模板与同步边界

维护 ShrimpReel 模板源仓库、创建站点或同步模板时，读取本说明的对应章节；维护项目技能登记时，只读下方登记规则。文件随项目保留，不表示当前仓库就是模板。普通开发直接在当前仓库修复，无需先判断模板或站点身份。

执行跨仓库任务前，核对用户指定的目标、实际远端、分支和共同历史。下列固定地址描述模板源仓库，不用于自动推断当前仓库身份。向模板回流修复是独立任务，不自动执行，也不阻塞当前仓库的修复。

项目技能有 `.agents/skills/` 与 `.claude/skills/` 两套入口，分别供对应 Agent 使用。修改共用任务约定时同步相关规则，保留各入口的路径及其他差异，不直接整份覆盖。

## 创建与同步的分层约定

- 创建站点见 [开发流程](development.md#定制热词站) 和项目的 `.claude/skills/new-hot-site/SKILL.md`；合并模板见 [合并模板更新](development.md#合并模板更新) 和 `.claude/skills/sync-upstream/SKILL.md`。
- 同步时，站点层包括 `src/config/site.ts`、`src/content/*`、`public/*`、`seed/`、`wrangler.jsonc`、`wrangler.backend.jsonc` 和 `package.json` 的 `name`。`public/_headers` 是共用响应头，不属于站点层。分层用于保留站点值和处理冲突，不禁止在当前仓库修复共用代码。
- 维护模板的分层清单时，同步更新 `scripts/sync-plan.ts` 的 `layerOf`、`tests/unit/sync-plan.test.ts` 和 new-hot-site 技能引用的本说明。站点同步只用 `git merge`，基线取 `git merge-base`，合并提交带 `Template-sync: <sha>` trailer。
- 创建站点时，缺失信息标记为 `TODO(site): …`，只放在 `src/config/site.ts`、`src/content/*.ts`、`wrangler.jsonc`、`wrangler.backend.jsonc`。`scripts/doctor.ts` 只扫描这些位置，正式环境发现占位项会报错。
- 维护项目技能时，`.claude/` 默认不入库；在 `.gitignore` 为新增技能增加 `!.claude/skills/<name>/` 放行目录。

## 模板源仓库的远端

本模板仓库使用以下远端：

| 远端 | 地址 | 用途 |
| --- | --- | --- |
| `origin` | `git@gitlab.com:panyanyany/shrimpreel-starter.git` | 本项目的提交与推送仓库；当前开发分支为 `dev`，跟踪 `origin/dev`。 |
| `upstream` | `https://github.com/qianshuixia/shrimpreel` | 本模板的外部上游，用于查看和按需合并更新。 |

远端配置保存在本地 Git 配置中，不随提交传播。新检出本模板仓库时，可用以下命令补充上游：

```bash
git remote add upstream https://github.com/qianshuixia/shrimpreel
```

添加远端不代表已拉取或合并。同步前核对实际远端、目标分支与共同历史，不默认上游使用 `main` 或 `dev`。

注意区分本模板的外部上游与派生站点的模板来源。创建器将模板的 `origin` 设置为新站的 `upstream`，因此从当前仓库创建的新站指向上述 GitLab 模板，而非 GitHub 外部上游。已有站点的 `origin` 保持不变；若其 `upstream` 与模板的 `origin` 不同，覆盖操作仍会拒绝，应先核对来源再手动调整。本模板同步外部上游与派生站点同步模板分别按下方流程执行。

## 模板源仓库同步外部上游

使用 `upstream/main` 跟踪原始上游，使用 `dev` 维护本项目，每次从 `dev` 创建 `sync/upstream-<日期>` 分支做适配。不另建手动维护的上游镜像分支。

先确认工作区干净，执行 `git fetch upstream`。用 `git merge-base dev upstream/main` 找共同基线，再审查上游新增提交和本项目的对应改动。2026-11-04 首次核对的共同基线为 `882825a`；后续以 Git 实际结果为准。

```bash
git switch dev
git switch -c sync/upstream-<日期>
git merge --no-ff --no-commit upstream/main
```

替换分支名中的 `<日期>` 后执行。原始上游不具备本项目的静态默认、Workers/VPS双运行时、pnpm与TypeScript脚本约定，不能直接按“共用代码取上游”解决冲突。`sync-upstream` 技能用于派生站点同步本模板，不适用于此流程。

逐项核对新增功能的调用链，保留本项目运行时与资金保护。上游迁移编号可能与本项目重复，不能直接应用：不修改已发布迁移，新迁移使用后续编号，并核对PostgreSQL对应实现。主题、文案、支付策略等可见变化应先明确范围。

适配完成后执行基础回归、默认静态构建及受影响的完整目标构建。验证通过并获准提交后，在同步分支完成合并提交，再通过普通merge或合并请求合回 `dev`；保留合并历史，不使用squash或rebase丢失上游合并关系。未完成的适配留在同步分支，不混入 `dev`。提交、推送和部署仍分别遵守授权边界。

