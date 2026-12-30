# GitHub 发布前检查

这份清单面向首次公开仓库与后续版本发布。插件运行本身不依赖 npm 包或本机 profile。

## 版本号规则（2026-12-30 起）

- 主前缀固定为 `v1.1.0-beta`，后缀为 `<YY>.<MM>.<DD>-<N>`；`package.json` 写不带 `v` 的当前版本 `1.1.0-beta.26.12.30-12`。`YY.MM.DD` 是本地自然日，`MM`/`DD` 补足两位；`N` 是当天第几轮修改（一轮反馈/一次发版计 1，不按文件数或提交数）。
- 同一天后续修改序号 +1（如 `26.12.30-5 → 26.12.30-6`）；到了下一个自然日重置为 `-1`（如 `26.12.31-1`），即使仍在同一个会话窗口。旧式 `1.1.0-beta.4` 不参与自动计算。
- 每次准备版本时运行 `npm run version:next`（`node scripts/version.mjs`）：读取 `package.json` 当前版本和本机当天日期，打印下一个版本号，不修改文件。把输出同步到 `package.json`、README 当前版本、CHANGELOG 新条目、`docs/DETAIL.md` 与 `docs/DISTRIBUTION.md`，历史 CHANGELOG 条目保持不变。
- 全部测试通过后提交并推送发布提交，再运行 `npm run market:pin` 固定 `docs/market/index.json` 到新提交与版本，然后提交并推送索引更新；顺序反了会把索引指向不含新版本的旧提交。
- DSH 用 `semver.gt` 判断更新。`30-N` 在单日修改达到 10 次时按字典序会排在 `30-9` 前面；若预计会超过 9 次，需要先改为固定宽度或其它排序方案。

## 1. 隐私与机器痕迹

- 建议在清理完成后初始化全新的 `.git`，不要在旧工作副本历史上直接强推；历史里删掉的文件仍可被恢复。
- 首次提交前设置不暴露私人邮箱的 Git 身份，例如 GitHub 的 noreply 地址：
  `git config user.name "你的 GitHub 名称"`、`git config user.email "<id>+<name>@users.noreply.github.com"`。
- 不提交：`.env*`、API key、token、cookie、私钥/证书、DSH profile、`node_modules`、OpenCode 会话/日志、截图、`*.tgz`、临时目录。`.gitignore` 已覆盖常见项，但仍要用 `git status --ignored` 复核。
- 扫描整个工作树（而不是只看 `git diff`）：绝对路径、用户名/主机名、邮箱、IP/端口、`C:\Users\`、`D:\`、`/home/`、`/Users/`、`opencode-go` 等账号环境信息、`sk-`/`ghp_`/`github_pat_`、密码与 token、OpenCode `ses_`/job 标识、实测精确时间与日志。
- 文档里的验证记录只保留可复现的结论；jobId、sessionId、机器路径、账号目录和临时会话应改为占位符或删除。本仓库当前源码与文档不含凭据或绝对路径；`docs/DETAIL.md`、`CHANGELOG.md` 的实测 job 标识已脱敏。
- 检查打包产物而不只是源码：`npm pack --dry-run --json`，确认文件清单只有插件源码、locale、图标、文档、测试、LICENSE 与清单。若生成 `.tgz`，发布前扫描 tarball 内容。
- 保留 `private: true` 可防止误发 npm；如需发布到 npm，改成自己拥有的 scope 并配置 registry，不要发布到 `@local`。

## 2. 多版本兼容

- `engines.dsh` 是加载前契约闸门，不要删除或改成 `*` 来压掉“不兼容”提示。当前声明 `^0.3.0-rc.5 || ^0.4.0-rc.1`，覆盖已验证的 0.3/0.4 契约线及未来 0.4.x；0.5.0 起会被 DSH 主动拒绝。
- Host 通过 `missingHostCapabilities(ctx)` 核对实际使用的方法；Client 只静态注入稳定的 `slots`、`remote`，命令服务按调用时解析 `remote:commands` / `remote.commands` / `ctx.remote.commands`。新增 DSH 破坏性版本时优先在边界适配器处理，不在业务逻辑散落版本分支。
- 每次升级 DSH：读安装版 `docs/upgrade-guide` 对应条目 → `npm test` → `npm pack --dry-run` → 隔离 profile 重载 → 检查 `plugin_manager` 的 bundle/row 与 Client slot → 真实 `delegate_to_opencode`/CLI 冒烟。只对通过验证的新版本线放宽 `engines.dsh`；不兼容时发布适配器版本或独立兼容版本线。
- CI（`.github/workflows/test.yml`）在 Ubuntu/Windows + Node 22 跑语法检查、全部测试与 `npm pack --dry-run`。CI 只能证明离线契约；DSH 0.4 真机仍需按上述步骤验证。

## 3. 质量与发布操作

```powershell
node --check index.js
node --check cli.js
node --check workers.js
node --check client.js
npm test
npm pack --dry-run --json
```

- `npm test` 应通过 host、真实子进程超时、Client 兼容、Client 界面、日期版本号五套测试；新增缺陷先加回归断言。
- 检查 `package.json` 的 `files`、`exports`、`dsh.bundle.patch`、`dsh.client` 与 `cordis.patch.yml` 行 id 一致。
- 发布前确认：MIT LICENSE 版权行归属正确、没有暗示官方/DeepSeek 背书的名称或商标、README 的安装路径占位符已说明、Release 附件来自干净的 `npm pack`。
- 首次 push 后启用仓库的 Secret scanning / Dependabot（如可用），并检查 GitHub Actions 日志与 artifacts 不含本机路径或凭据。
