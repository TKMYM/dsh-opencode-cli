# 分发与曝光清单

核对日期：2026-12-30。依据本机 DSH Desktop `0.4.0-rc.2` 自带的插件市场文档与索引校验器，以及社区索引的实时查询结果。

## 先说结论

- **DSH 不内置任何插件索引源。** 用户要在插件页的「发现」里看到第三方插件，必须先打开实验性组合包「自定义插件索引」，再添加索引源 URL。所以只把仓库推到 GitHub，其他 DSH 用户不会自动看到它。
- **最有效的动作是进入 DSH 用户已经添加的社区插件市场/索引。** 开放插件市场 [dshopen.org](https://dshopen.org/zh/) 接受「固定到某个 GitHub 提交」的插件，是目前门槛最低、最对口的第一站。
- 当前仓库 `@local/dsh-opencode-cli` 还没有出现在 dshopen.org 的索引里（2026-12-27 查询时索引共 1838 个插件），也不在 awesome-dsh-plugin / dshmarket 的索引里（9191 条，主要为 npm 包）。

| 渠道 | 其他 DSH 用户如何看到 | 你的进入方式 | 现在能否做 |
| --- | --- | --- | --- |
| 开放插件市场 dshopen.org | 添加 `https://dshopen.org/index.json`，或安装 `dsh-open-market` 插件 | 提一个 `plugin-add` GitHub Issue，接受固定 40 位 Git 提交 | **可以，首选** |
| awesome-dsh-plugin / dsh-market | 内置或安装 `dshmarket` 等市场；或添加其索引 | 向 awesome-dsh-plugin 提 PR 增加一个 YAML 条目；dsh-market 的索引主要生成自 npm 包 | 可以先投精选列表；要进自动索引需发 npm |
| 本仓库自建索引 | 用户手动添加你的索引源，在「发现」里搜索安装 | GitHub Pages 托管 `docs/market/index.json` | 可以，适合作为补充与官网入口 |
| GitHub 搜索与自动收录器 | 搜 `topic:dsh-plugin` 或使用插件发现类工具的用户/脚本 | 在仓库 About 填 Topics 与简介 | 立即，成本最低 |
| npm | `dsh plugin add <包名>`，或索引生成器自动收录 | 需要一个自己拥有的 npm scope；`dsh-opencode-cli` 这个无 scope 名字已被别的项目占用 | 第二阶段再发版 |

## 1. 提交到开放插件市场 dshopen.org（P0）

- 提交入口：[新建插件收录申请](https://github.com/polang233/dsh-plugin-index/issues/new?template=plugin-add.yml)
- 收录规则：[CONTRIBUTING.md](https://github.com/polang233/dsh-plugin-index/blob/main/.github/CONTRIBUTING.md)
- 它要求：公开源码仓库与明确许可证；`package.json` 声明 `dsh.bundle.patch` 且发布包内含补丁文件；公开发布的 npm 版本 **或** 一个固定到完整 40 位提交 SHA 的 GitHub 来源。你的插件适合走后者。`@local/...` 这个包名在该索引里已有先例（例如 `@local/skill-compiler`），不需要先发 npm。

**当前状态**：当前版本为 `1.1.0-beta.26.12.31-2`。dshopen.org 已于 2026-12-28 按 `1.1.0-beta.1`（`dd8b3124263a5fbef30f2e5d6a3b751a248c45be`）收录，维护者尚未同步新版本；仓库自建索引 `docs/market/index.json` 在每次发布后由 `npm run market:pin` 固定到最新发布提交并推送。版本号从 2026-12-30 起使用 `1.1.0-beta.<YY>.<MM>.<DD>-<N>`：`N` 为当天第几轮修改，同日递增、跨自然日从 1 重新计数（同一个会话窗口跨日也一样）。已于 2026-12-31 更新原收录 Issue #1353 的[回复](https://github.com/polang233/dsh-plugin-index/issues/1353#issuecomment-8224381315)，附上 `1.1.0-beta.26.12.31-2`、交付提交 `61620be6b989f2e4e6ddd00df9dfccd63813e09e`、DSH `0.4.0-rc.2` 实测说明、模型发现冷启动超时与空闲切换强制委派菜单关闭修复，以及一张完整状态“Token 用量构成环形图”成品卡片，等待维护者更新固定提交；dshopen.org 索引中的固定提交由维护者复核后独立更新。

**Issue 填写内容（直接粘贴）**

- 标题：`[plugin-add] @local/dsh-opencode-cli — OpenCode CLI bridge for DSH`
- 插件地址：

```text
https://github.com/TKMYM/dsh-opencode-cli
```

- 简短说明：

```text
把 OpenCode CLI 作为 DSH 的独立委派后端：会话级开关开启后，主模型可按条件把任务交给独立模型/账号上的持久 worker；同一 lane 复用会话，达到上下文预算自动摘要交接；输入栏可勾选并切换调用模型；每次委派与失败都会出现在 DSH 原生后台任务里。纯 ESM、零运行时依赖，不携带 OpenCode 账号或 API key。
```

- 补充信息：

```text
- 版本：1.1.0-beta.26.12.31-2；请求按 Git 来源收录，固定提交：61620be6b989f2e4e6ddd00df9dfccd63813e09e
- 兼容性：engines.dsh 为 "^0.3.0-rc.5 || ^0.4.0-rc.2"。已实机验证：Windows 上的 DSH Desktop 0.3.0-rc.5 与 0.4.0-rc.2，OpenCode CLI 2.6.7。Linux/macOS 与其他 DSH 版本尚未实机验证。
- 仓库根目录即插件包：package.json 已声明 dsh.bundle.patch = ./cordis.patch.yml，补丁、入口与产物都在仓库内，无需构建步骤。许可证 MIT，完整 LICENSE 在仓库内。
- 与已有 OpenCode 相关插件的区别：本插件不替代 DSH 的模型供应商，不把 OpenCode 模型直接透传给主模型；它把 DSH 主模型的任务按条件外派给本机 OpenCode CLI worker，并提供会话级开关、模型菜单、持久 lane 与上下文自动交接。它不是自动省钱器：总 token 通常会增加，主要节省主模型 token 与上下文占用；费用与额度由用户自己的 OpenCode 配置决定。
- 需要用户自备：OpenCode CLI、可用的 OpenCode provider/账号，以及 DSH Host 可解析的 `opencode` 命令。
```

截图是可选项，但会显著影响卡片点击率：建议自己截 1–3 张真实界面（输入栏 `OpenCode 开/关`、`▾` 模型菜单、DSH「后台任务」里的委派记录），提交前遮住 API key、用户名与本机路径。不要放 Logo 或装饰图。

通过后，其他用户只要在「发现」里添加 `https://dshopen.org/index.json`，或在插件里安装 `dshmarket` 之外的 `dsh-open-market`（包名 `dsh-open-market`），就能搜到并一键安装。新版本需要回原 Issue 附新版本号或新 commit SHA 复核。

## 2. 进 awesome-dsh-plugin / dsh-market（P1）

[awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 的 README 是生成的，不要手改 README；按 [contributing.md](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/main/contributing.md) 提 PR，新增且只新增下面这一个文件：

文件路径：`data/plugins/TKMYM__dsh-opencode-cli.yml`

```yaml
url: https://github.com/TKMYM/dsh-opencode-cli
name: TKMYM/dsh-opencode-cli
category: workflow
description:
  en: Delegates substantive tasks from DSH to persistent OpenCode CLI workers on a separate model or account, with a per-session switch, model selection, and automatic context handoff.
  zh: 把 DSH 中足够实质的任务按条件委派给独立模型或账号上的 OpenCode CLI worker，支持会话级开关、模型选择与上下文自动交接。
```

注意：

- `description.en` 必须是一行并以句号结尾；文件里不要写注释。
- 这个列表的插件市场索引（`https://awesome-dsh-plugin.com/index.json`、`https://dshmarket.com/index.json`，以及 npm 上的 `dsh-plugin-catalog`）目前主要收录**已发布到 npm 且版本可查**的插件。没发 npm 时，PR 可以先进精选列表/让 README 出现安装命令，但未必进入索引卡片。想要这一步和后续自动更新，需要完成第 5 节的 npm 发布。

## 3. 本仓库自建索引（补充渠道）

仓库已包含一份 DSH「插件索引」format 1 文件：

- 索引：`docs/market/index.json`（插件名、双语标题/描述、分类、关键词、git 来源、版本与 `engines.dsh`）
- 图标：`docs/market/icon.svg`
- 重新固定脚本：`scripts/sync-market.mjs`（`npm run market:pin`）

**发布步骤**

1. 已完成并推送：索引文件与固定脚本已在仓库中；每次发版后运行 `npm run market:pin` 更新 `commit`、`publishTimestamp`、`version`、`engines.dsh`，再提交并推送索引更新。当前固定提交以 `docs/market/index.json` 为准。
2. 打开 GitHub 仓库的 **Settings → Pages**，Source 选 **Deploy from a branch**，Branch 选 `main`、目录选 `/docs`，保存。
3. 等 Pages 部署完成，确认下面两个地址返回 `200` 且**没有重定向**：

   - `https://tkymym.github.io/dsh-opencode-cli/market/index.json`
   - `https://tkymym.github.io/dsh-opencode-cli/market/icon.svg`

   可用命令：`curl.exe -sS -o NUL -w "%{http_code} %{redirect_url}" https://tkymym.github.io/dsh-opencode-cli/market/index.json`

4. 在自己或朋友的 DSH 里验证：**插件 → 实验性插件 → 开启「自定义插件索引」→ 发现 → 添加索引源**，粘贴索引地址；应出现「OpenCode CLI bridge」卡片，来源确认框显示 Git 仓库与固定提交，安装后启用并刷新会话。

说明：本机实测当前网络访问 `raw.githubusercontent.com` 会被重置连接；GitHub Pages 上其他项目的索引可正常访问，因此这里选 GitHub Pages 而不是 raw 链接。若目标用户所在网络访问 `*.github.io` 也不稳定，可把 `docs/market/` 两个文件原样放到他们能访问的 HTTPS 静态主机/对象存储（不能重定向，图标得是绝对 HTTPS 或 base64 内嵌；索引里目前是相对路径 `icon.svg`，需与索引同目录托管）。DSH 只校验格式，不验证索引声明；用户需要在确认框里核对来源。

## 4. GitHub 门面（立即做）

在 GitHub 仓库首页右侧 **About → 设置**：

- Description 已有：`OpenCode CLI worker bridge plugin for DeepSeek Harness (DSH)`（可保留）。
- Topics 建议全部填上：

```text
dsh-plugin deepseek-harness dsh dsh-plugins opencode opencode-cli cordis ai-agents task-delegation multi-model
```

- README、`repository` / `homepage` / `bugs` / `keywords` 包元数据与投稿清单已补齐并推送（`dd8b312`、`cd208dd`）。
- 提高转化率的补充项（可选）：真实界面截图或 10 秒 GIF、一个简短的使用示例（装好后在 DSH 会话里怎么开启开关/选模型/触发委派）、GitHub Release（`v1.1.0-beta.26.12.31-2`，附件可用 `npm pack` 生成的 tarball）。插件索引不认 Release 附件作为安装来源，Release 只方便手动下载。
- 如果仓库还没有设置，建议顺手开启 Secret scanning、Dependabot 与 Issues。

## 5. npm 发布（第二阶段）

当前 npm 上 `dsh-opencode-cli`（无 scope）已被另一项目占用（`0.1.5`，`chen44041-star/dsh-opencode-cli`，同样做 OpenCode 接入但走 llm adapter）。因此要用一个自己拥有的 scope 或新的唯一名字，例如 `@<你的npm用户名>/dsh-opencode-cli`。

发布前需要同步改动（本次未做，属于改变安装身份的发版动作）：

1. `package.json` 的 `name` 改成自有 scope 名字，删掉 `"private": true`（`@local` 不能发布），保留 `repository` / `license` / `engines.dsh`。
2. `cordis.patch.yml` 里 `name: '@local/dsh-opencode-cli'` 同步改成新包名；检查测试里写死的包名并更新。
3. `npm test`、`npm pack --dry-run`，再 `npm publish --access public`；需要本机已登录有发布权限的 npm 账号。
4. 发版后在 awesome-dsh-plugin / dsh-market 的收录流程中更新，并运行 `npm run market:pin` 生成新的索引版本（或新增一条 npm 来源版本）。

发布到 npm 后，用户可用 `dsh plugin --profile <profile> add @scope/dsh-opencode-cli` 安装，也更容易被自动收录器和索引生成器发现；这是让曝光可持续的关键一步。

## 6. 社区发帖模板

发到 DSH 用户聚集的地方（GitHub 相关话题、V2EX、linux.do、知乎、小红书、即刻等）时，用真实体验和明确边界，比只甩仓库链接更有效：

```text
标题：给 DSH 写了个 OpenCode CLI 委派插件：把重活交给独立账号/模型上的 worker

正文：
DSH 主模型负责拆解任务、写清约束和验收标准、复核结果；OpenCode CLI worker 在另一个模型或账号上执行。开关按会话控制，模型能在输入栏的 ▾ 菜单里从本机 `opencode models` 勾选，后台任务里能看每次委派的状态和失败诊断。

做了什么：
- 会话级开关 + 模型单选
- 同 lane 持久会话；到上下文预算先自动摘要交接，再开新会话
- 委派记录进 DSH 原生「后台任务」
- 纯 ESM、零运行时依赖，MIT

限制先说清：
- 不是自动省钱器，总 token 通常会增加；主要省的是主模型 token 和上下文
- 不带账号/额度，需要自己装好并登录 OpenCode CLI
- 目前只在 Windows 的 DSH Desktop 0.3.0-rc.5 / 0.4.0-rc.2 实机验证；Linux/macOS 欢迎反馈
- 社区 Beta 插件，不是 DeepSeek 官方插件

仓库：https://github.com/TKMYM/dsh-opencode-cli
安装：DSH 插件页添加 `github:TKMYM/dsh-opencode-cli`，或在「发现」里添加索引源 https://tkymym.github.io/dsh-opencode-cli/market/index.json （需先启用自定义插件索引；索引部署后生效）
```

英文一句话版本：*I built an OpenCode CLI delegation bridge for DSH: per-session switch, model picker, persistent worker lanes with automatic context handoff, and native background-job reporting. It's a community Beta (Windows verified on DSH 0.3.0-rc.5 / 0.4.0-rc.2) and not a guaranteed cost saver. Repo: https://github.com/TKMYM/dsh-opencode-cli*

## 7. 行动清单

- [x] README、`package.json` 元数据、`docs/market/`、`scripts/sync-market.mjs` 与本文件已提交并推送（`dd8b312`、`cd208dd`）。
- [x] 已运行 `npm test`、`npm pack --dry-run`，DSH 索引校验器返回 format 1 有效。
- [x] 已运行 `npm run market:pin`，索引已固定到 `dd8b312` 并推送。
- [ ] 设置仓库 Topics；启用 GitHub Pages（`main` / `/docs`）；用 curl 与 DSH「发现」双重验证。
- [ ] 用第 1 节文案提交 dshopen.org 收录申请（附固定提交 SHA；如有真实截图更好）。
- [ ] 向 awesome-dsh-plugin 提 PR（第 2 节 YAML）。
- [ ] 发一篇社区帖（第 6 节），附至少一张真实截图，欢迎反馈。
- [ ] 有 npm 账号后完成第 5 节，进入自动索引与可更新分发。
