# Changelog

## 1.1.0-beta.26.12.31-5 — 2026-12-31

### 初级菜单改为多选允许集合，总菜单只决定显示

- **问题**：`26.12.31-4` 把“显示设置勾选”直接当成允许集合，初级菜单仍是单选且点击后立即关闭；用户实际需要的是两层：总菜单（显示设置）决定哪些模型出现在初级菜单，初级菜单再以多选复选框决定允许主模型委派的模型。
- **修复**：新增独立 `allowed` 状态（描述符 `av`），默认 `[默认模型]`；总菜单 `show` 只把模型加入 `visible` 显示集合，不自动允许委派；初级菜单以复选框多选 `allow` / `disallow` 模型，点击后菜单保持打开，可连续多选。只勾一个时只能委派该模型；勾多个时主模型按任务与模型能力在已勾选模型中分配。总菜单 `hide` 会同时从允许集合移除；`visible` 批量设置后允许集合收窄为仍显示的模型。`opencode_run` 的 `model` enum 等于 `allowed`，`delegate_to_opencode` 与排队任务复核同样基于 `allowed`。`/opencode allow <id>` / `disallow <id>` 走既有命令通道。
- **界面**：初级菜单标题改为“允许主模型委派的模型（可多选）”，每个模型为复选框并显示勾选状态；选择器旁显示“仅允许 X”或“允许 N 个模型”；显示设置帮助明确“总菜单勾选只决定初级菜单显示，需在初级菜单二次勾选才允许委派”；显示设置行标出“已允许委派”。
- **验证**：`npm test` 五套件通过；Host/Client 回归覆盖 show 不自动 allow、allow/disallow 二次勾选、初级菜单多选保持打开、隐藏同时移除允许、默认只勾 1214、旧 schema 后端拒绝、排队任务收窄后不启动；隔离 Host 替身确认默认只勾 1214 时请求 Fast/Kimi/GLM 为 spawn=0/job=0，show+allow Kimi 后 enum 变两项且可启动 Kimi，disallow/hide 后旧 schema 被拒且 spawn=0。版本递增为 `1.1.0-beta.26.12.31-5`。
- **市场同步**：`docs/market/index.json` 固定到 `1.1.0-beta.26.12.31-5` / `1a04ca0ca7c73a5af59ece55c2e47e7ee6b71a97`；Issue #1353 原回复更新为总菜单显示与初级菜单多选允许集合的说明。

## 1.1.0-beta.26.12.31-4 — 2026-12-31

### 移除多余的多模型路由开关，恢复“显示设置 = 允许集合”的两层模型选择

- **问题**：`26.12.31-3` 新增的“允许主模型在指定模型中选择”按钮与 `multiModel` 状态把原本两层关系变成三层：显示设置已经是允许集合，再要求用户额外开启一次授权；按钮语义重复，且让“只选 1214”与“显示设置勾选 4 项”之间的界面表达更混乱。
- **修复**：删除 `multiModel` 状态、`/opencode route` 命令、菜单按钮/确认框、描述符 `r` 字段及 `MODEL LOCK` 双套指引。恢复两层语义：第一层“显示设置”勾选集合就是主模型可委派的允许集合；第二层调用菜单只展示已勾选模型并单选当前模型。`opencode_run` 的 `model` enum 等于允许集合，集合有 2 项及以上时 `model` 必填，仅 1 项时可选并回退该模型；`delegate_to_opencode` 使用当前模型并校验其在允许集合内；排队任务启动前仍复核实时允许集合。
- **默认值**：新会话显示设置只勾选默认模型（本机即 `opencode-go/deepseek-v4.1-flash` 1214），调用菜单显示“仅允许 1214”；用户勾选更多模型后才扩大允许集合。`/opencode visible default` 也恢复为只含默认模型（并保留当前调用模型）。
- **界面**：移除新按钮与确认框；选择器旁显示“仅允许 X”或“允许 N 个模型”；显示设置帮助明确“勾选的模型就是主模型可委派的允许集合”。
- **验证**：`npm test` 五套件通过；Host/Client 回归覆盖默认仅勾选 1214、勾选/取消扩大或收窄允许集合、旧 schema 后端拒绝、排队任务收窄后不启动、不可用模型与 provider 拒绝；隔离 Host 替身（4 模型、默认只勾 1214）确认请求 Fast/Kimi/GLM 时 spawn=0、job=0，省略模型与 `delegate_to_opencode` 均启动 `--model opencode-go/deepseek-v4.1-flash`；显示设置勾选 Kimi 后允许集合变为两项且可启动 Kimi；取消勾选后旧 schema 再次被拒绝且 spawn=0。版本递增为 `1.1.0-beta.26.12.31-4`。
- **市场同步**：`docs/market/index.json` 固定到 `1.1.0-beta.26.12.31-4` / `ad9d2976c761ca637dc624be47faa7ed80726a26`；Issue #1353 原回复更新为两层模型选择与默认仅勾选 1214 的说明。

## 1.1.0-beta.26.12.31-3 — 2026-12-31

### 默认锁定当前模型，多模型路由改为显式开启

- **根因修复**：旧实现中界面模型单选只写 `state.model`，而 `state.visible` 默认包含配置的四个模型；`opencode_run` 在 `visible` 有 2 项及以上时把 `model` 设为必填并把 `visible` 作为 enum，后端只校验请求模型在 `visible` 内，导致用户只选 1214 时主模型仍可委派 Kimi/GLM。
- **锁定模式**：默认 `multiModel=false`，有效允许集合只有 `[state.model]`；切换当前模型即切换唯一允许模型，schema 的 `model` 可选且 enum 仅当前项，省略或显式传当前项都使用它；其他模型在创建 job、查找 worker、启动 CLI 前拒绝。锁定模式下“显示设置”只影响菜单显示，不扩大允许集合。
- **多模型路由显式开启**：新增 `/opencode route [on|off|toggle|status]` 与子菜单“允许主模型在指定模型中选择”开关（默认关闭）；开启前列出实际允许集合并等待用户确认，开启后仅允许确认集合内模型，有效集合达两项时 `model` 必填；关闭后立即回到仅使用当前模型。关闭主开关会清除多模型路由；旧状态缺少 `r` 字段时按锁定处理。
- **统一 Host 校验与队列复核**：抽出 `effectiveAllowedModels`、`resolveModelForRun`、`resolveProviderModel`、`assertQueuedModelAllowed`，供全局/会话作用域 `opencode_run`、`execute` 与 `delegate_to_opencode` provider 共用；`delegate_to_opencode` 保持无 `model` 参数并使用当前模型。锁定模式下切换模型或切换多模型路由会重建 scoped 工具 schema；排队任务在真正启动前复核实时允许集合，不匹配则失败且不启动 CLI，已启动任务不自动终止。
- **界面**：选择器旁显示“仅使用 1214”或“多模型路由 · N 个模型”；多模型模式中隐藏当前模型或显式允许集合排除当前模型会提示先改选；锁定模式显示设置说明明确只影响菜单；多模型开关打开前显示允许集合确认框。
- **验证**：`npm test` 五套件通过；新增 Host/Client 回归覆盖默认锁定、显式路由确认、旧 schema 后端拒绝、排队期间切换模型/关闭路由、不可用模型与 provider 拒绝、旧描述符兼容；隔离 Host 替身（4 模型、菜单 4 项、活动 1214）确认请求 Fast/Kimi/GLM 时 spawn=0、job=0，省略模型与 `delegate_to_opencode` 均启动 `--model opencode-go/deepseek-v4.1-flash`；开启路由后 GLM 可启动，关闭后旧多模型 schema 再次被拒绝且 spawn=0。版本递增为 `1.1.0-beta.26.12.31-3`。
- **市场同步**：`docs/market/index.json` 固定到 `1.1.0-beta.26.12.31-3` / `fffeffac2fea5a02208d3e1635a8070332bda774`；Issue #1353 原回复已更新为新版本、新提交与本次模型锁定修复说明。

## 1.1.0-beta.26.12.31-2 — 2026-12-31

### 修复空闲时切换强制委派导致菜单关闭

- **现象**：助手正在生成回复时切换“强制委派”菜单保持打开；助手空闲时切换，菜单会直接消失。
- **根因**：切换动作执行 `/opencode force` 命令并回读 `/opencode` 描述符，空闲状态下 DSH 对话区/页面会发生一次自动滚动。菜单此前注册了全局 `window` 捕获滚动监听，只要滚动目标在菜单外就关闭菜单，于是把这次程序触发的滚动误判为外部操作。
- **修复**：移除全局滚动关闭菜单的监听；菜单自身滚动仍记录位置，外部 `pointerdown`、Esc、窗口 resize 与切换会话仍会关闭菜单。菜单固定在触发按钮上方，不再受对话区滚动影响。
- **验证**：`test/client-ui.test.mjs` 将 DOM 事件监听与 `contains` 语义改为可追踪的测试替身，并新增“切换强制委派后触发 window scroll，菜单仍打开”回归断言；`npm test` 五套件通过；真实窗口打开菜单并滚动对话区后，菜单保持打开。版本递增为 `1.1.0-beta.26.12.31-2`。

## 1.1.0-beta.26.12.31-1 — 2026-12-31

### 修复模型发现冷启动超时导致的菜单误报

- **现象**：点击“强制委派”后菜单顶部出现“模型发现失败……opencode models 超时（8000ms）”。强制委派切换本身成功；客户端在切换后重读 `/opencode` 描述符并刷新整个菜单，从而显示了 Host 先前记录的发现失败。
- **根因**：本机 OpenCode CLI 冷启动 `opencode models` 实测约 8103ms，超过旧默认 8000ms；随后热调用约 125ms。
- **修复**：默认模型发现超时提高到 15000ms，`cordis.patch.yml` 的 `discoveryTimeoutMs` 同步为 15000；发现失败提示改为“模型列表刷新失败，继续使用已配置的 N 个模型；强制委派仍可正常使用。”，保留原始错误与重试入口。
- **验证**：Host 断言默认发现超时为 15000ms；Client 断言发现失败提示不阻断强制委派；`npm test` 五套件通过；通过插件管理器重载 `include:opencode-cli` 后，在真实菜单中验证强制委派可正常开启与关闭且无超时告警，并恢复为关闭状态。版本按自然日重置为 `1.1.0-beta.26.12.31-1`。

## 1.1.0-beta.26.12.30-13 — 2026-12-30

### 更新 DSH 0.4.0-rc.2 兼容声明与市场收录信息

- **DSH 版本**：`engines.dsh` 调整为 `^0.3.0-rc.5 || ^0.4.0-rc.2`；README 顶部、安装要求、Contract range、Verified scope、`docs/DETAIL.md` 当前契约说明与 `docs/RELEASE.md` 同步到当前实测的 DSH Desktop `0.4.0-rc.2`，历史 `0.4.0-rc.1` 验证记录保留在变更日志与测试记录中。
- **主页介绍**：README 中英文顶部新增“近期新特性 / Recent highlights”，简要概括多模型按任务路由、红色强制委派、实时 Token 用量构成环形图与减少动态效果、Host 可靠性修复。
- **市场收录**：dshopen.org 当前收录的仍是 `1.1.0-beta.1`（`dd8b312`）；已在原收录 Issue #1353 回复 `1.1.0-beta.26.12.30-13`、固定提交 `5bbdab862987ad185299599574be83dabd3383ff`、DSH 0.4.0-rc.2 实测情况与一张完整状态“Token 用量构成环形图”成品卡片，等待维护者更新索引中的固定提交；仓库自建 `docs/market/index.json` 重新固定到本次发布提交。
- **验证**：`npm test` 五套件通过；本机 DSH Desktop `0.4.0-rc.2` 上已完成真实多 lane 委派、后台任务列表、卡片展开以及 7,132 Token 圆环动画目视验证。

## 1.1.0-beta.26.12.30-12 — 2026-12-30

### 真实窗口验收：窄栏卡片适配与 Token 遥测诊断

- **窄栏布局修复**：真实 DSH Session 面板约 300px 宽，原“终端输出 + 固定 142px 右列”会挤压标题与输出。卡片改为全宽上下堆叠：输出区在上，Token 区在下；有数据时圆环与总值/图例并排并允许换行，空数据时显示全宽占位。`test/client-ui.test.mjs` 新增卡片方向、Token 区宽度和换行布局断言。
- **Token 遥测诊断**：`/opencode doctor` 新增 Token 遥测行，报告最近 32 项缓存的条数、最近 jobId、总 Token 与步数，便于确认运行中的 Host 是否已发布 `ju`。
- **多工作流派发与实测**：并行发出 `motion`、`telemetry`、`ux-review` 三条独立工作流并补派 `ring-smoke` 冒烟任务；真实窗口确认 Session 面板「后台任务」列出 5 条 `opencode_run` 委派并展开自定义卡片。Host 生命周期可靠性（WorkerPool FIFO 错误恢复、失败后会话续接、Agent 销毁资源释放、幂等卸载、模型发现并发合并）、运行中实时 Token 发布、`prefers-reduced-motion` 运行时订阅与可选 `onStdout` 已落地并由测试覆盖。
- **验证**：`npm test` 五套件通过，`node --check` 与 `git diff --check` 通过；通过官方插件管理器短暂停用并重新启用 `include:opencode-cli` 完成 Host 重载，再用较轻的 `deepseek-v4.1-flash-fast` 运行 `ring-live` 委派，在真实 DSH 窗口展开后台任务卡片，确认真实 Token 圆环由扫入中间态过渡到完整 7,132 Token 五色圆环（输入 5.1K、输出 111、推理 118、缓存读 1.8K、缓存写 0），并保存 `docs/assets/token-ring-entering.png` 与 `docs/assets/token-ring-settled.png`。版本递增至 `1.1.0-beta.26.12.30-12`。

## 1.1.0-beta.26.12.30-11 — 2026-12-30

### 修复动效评审项：运行中实时 Token、减少动态效果订阅与入场语义

- **运行中实时 Token**：`cli.js` 支持可选 `onStdout`，约每 100ms 读取运行中 CLI 的累积 stdout；`runWorkerTask` 解析已出现的 `step_finish.tokens` 并合并交接阶段用量，`launchDelegatedJob` 以 200ms 节流（尾部定时器防止丢最后一次）更新进度、写入最近 32 项 Token 映射并重发 `/opencode` 描述符，结算时再发布最终值。Client 读取 effect 新增任务进度依赖，运行中首次收到用量从占位播放入场，后续更新保持展开并平滑过渡弧长，解决“用量变化过渡在真实生命周期不可达”。
- **减少动态效果闭环**：新增 `useReducedMotion()`，读取并订阅 `matchMedia('(prefers-reduced-motion: reduce)')` 的 `change`（含旧 `addListener` 回退），同时驱动圆环与菜单箭头。开启时圆环首帧即完整显示、不调度 `requestAnimationFrame`、transition 为 `none`，已挂载组件随偏好立即更新且关闭后不重播入场；菜单箭头也不做旋转过渡。
- **文档与语义校正**：统一说明入场是五段在各自起点同时生长（并非单段从 12 点连续扫入）、每次展开挂载都会重播，数字在过渡开始时即显示目标值而圆环随后追赶；补充实时发布粒度、节流及自动交接阶段边界。README 中英文、DETAIL 与 `docs/ANIMATION-REVIEW.md` 同步更新。
- **验证**：`test/host.test.mjs` 增加运行中任务（不改变 `running` 状态、仅发 `step_finish` 并等待轮询/节流）在描述符 `ju` 与进度中实时看到累计值并保留最终值；`test/client-ui.test.mjs` 增加运行中只靠进度变化触发重读/过渡、减少动态效果首帧完整且零 rAF/`transition:none`、运行时偏好切换、监听释放及菜单箭头测试。`npm test` 五套件通过；桌面窗口目视与主题对比度验收仍列为发布前人工项。
- **版本**：按日期规则递增为 `1.1.0-beta.26.12.30-11`。

## 1.1.0-beta.26.12.30-10 — 2026-12-30

### 固化委派防复发规则到工具 guidance 与参数说明

- **质量门槛**：普通与强制 `opencode_run` guidance 均附加 `QUALITY & RECOVERY`：只回复确认语、要求复述任务、或只审查但没有实际修改属于未完成；不接受结果、不继续追问同一个持久 lane，改为在全新 lowercase lane 用更短声明式任务书重试一次（第一步动作、允许文件、交付物、精确验证命令），并在报告前核验改动与测试。
- **超时与启动恢复**：`timeoutMs` 参数说明和 guidance 给出按任务量分档：短检查 `60000–180000`、聚焦实现 `600000–1200000`、真正长任务省略或 `0`；不把短超时用于宽泛探索。OpenCode 会话建立前失败（spawn，或早期非零退出且无 sessionId/无事件）换新 lane 同任务重试一次；超时则缩小/拆分范围或提高超时后重试，不原样重复。
- **选型补充**：复杂实现或研究优先选择有能力的可见模型，避免自动选最便宜模型；简单机械任务仍优先轻量模型。
- **Windows 启动建议**：README 配置表说明若 `.cmd` shim 导致早期启动失败，可将 `command` 直接设为 `opencode-cli.exe` 绝对路径绕过 shim。
- **验证**：`test/host.test.mjs` 增加普通/强制 guidance 的防复发短语与 `timeoutMs` 参数说明断言；`npm test` 五套件通过。版本按日期规则递增到 `1.1.0-beta.26.12.30-10`；该版本已进入文档说明的“同日序号 ≥10 的 SemVer 排序边界”，市场索引自动版本比较仍需注意。

## 1.1.0-beta.26.12.30-9 — 2026-12-30

### 委派卡片 Token 图改为扁平粗圆环，并支持用量变化过渡

- **圆环改版**：将展开卡片右侧的 Token 堆叠柱替换为 104×104 SVG 扁平粗圆环（半径 38px、环宽 18px、`strokeLinecap="butt"`、无渐变无阴影），底层绘制主题色轨道，五类 Token 按占比顺时针从顶部开始排布（输入 `#3b82f6`、输出 `#22c55e`、推理 `#a855f7`、缓存读 `#14b8a6`、缓存写 `#f59e0b`）。多段之间预留 1.8 弧长间隙，单类占满时显示完整圆环。
- **动画**：首次展开时各段 `stroke-dasharray` 从 0 过渡到目标弧长，并伴随 260ms 透明度淡入；用量更新时保持已展开状态，`stroke-dasharray`/`stroke-dashoffset` 以 680ms `cubic-bezier(0.22, 1, 0.36, 1)` 平滑移动到新占比，不重置入场状态。`prefers-reduced-motion: reduce` 时跳过所有动画。完整“总 Token”数居中显示在圆环下方，其下是彩点图例与紧凑数值。
- **测试与文档**：`test/client-ui.test.mjs` 改为验证 SVG 圆环尺寸、18px 环宽、扁平端点、五色、初始零弧长与 `grown=false`、rAF 后按占比计算的弧长与累计偏移（各段弧长 + 间隙等于圆周长）、总 Token、用量从 `[1200,800,300,250,50]` 更新到 `[1800,900,400,300,100]` 时 `grown` 保持 true 且输入段弧长按新占比变化并保留 680ms 过渡；非 opencode 回退、占位重试与观察生命周期继续覆盖。README 中英文、DETAIL、CHANGELOG 同步改为圆环说明；版本递增为 `1.1.0-beta.26.12.30-9`。

## 1.1.0-beta.26.12.30-8 — 2026-12-30

### 自查修复：空模型目录、回退校验与发布包完整性

- **修复空模型目录生成非法 JSON Schema**：没有显式 `model/models` 且发现关闭/失败时，`visible=[]`，原先生成 `model: { enum: [] }`，违反 DSH 要求的非空 enum 校验并会使工具定义失效。现在 `visible` 为空时完全不生成 `model` 属性、`required` 仅保留 `['lane','prompt']`，guidance 说明使用 OpenCode CLI 默认模型；出现可见模型后自动使用带 enum 的定义。
- **修复省略 `model` 绕过不可用校验**：仅一个可见模型时 `model` 可省略并回退活动模型，原实现跳过可见性与 `available` 校验；现在回退前同样检查活动模型在可见集合内且本机可用，不可用模型不会登记 job 或启动 CLI。
- **修复发布包缺少版本脚本**：`package.json#files` 加入 `scripts/version.mjs`。实际 `npm pack` 解压后 `npm run version:next` 与 `npm test` 五套件均通过，避免发布包内脚本/测试因缺文件失败。
- **Client 注册生命周期收紧**：`background-jobs` 内容 slot 在支持 `ctx.inject(['jobs'], ...)` 时只走动态注入回调，不使用会跨 jobs 服务重载残留的全局已注册布尔值；无 `ctx.inject` 的测试/旧运行时才回退 `ctx.get('jobs')`。
- **版本提示**：`npm run version:next` 在同日序号达到 10 及以上时向 stderr 提示 DSH SemVer 字典序边界（`-10` 会排在 `-9` 前）；仍是格式本身限制，详见 DETAIL。
- **文档说明**：明确运行中的任务是结算后获得 Token 图（运行中显示占位），Token 统计保留最近 32 个 job，超出的旧任务展开时显示占位；DETAIL 增加本次自查记录与真实 DSH 0.3/0.4 slot 兼容核验。
- **验证**：`npm test` 五套件通过（新增空目录、单可见不可用回退、打包文件包含版本脚本断言）；从 `npm pack` 产物解压后复跑 `npm test` 与 `version:next` 通过；真实 DSH 0.4.0-rc.2 `ToolsService.register` 接受生成的带 enum 工具定义并渲染 guidance；真实 Client slot 检查确认本插件 `background-jobs` 占用者以 `priority:-1` 生效；DSH 0.3.0-rc.5 包源码确认已支持 slot priority、`background-jobs` 内容 slot 与 `ctx.jobs`。版本递增为 `1.1.0-beta.26.12.30-8`。

## 1.1.0-beta.26.12.30-7 — 2026-12-30

### 委派多模型路由、卡片 Token 构成图与红色强制委派

- **多模型路由**：`opencode_run` 新增 `model` 参数。当前会话显示 2 个及以上模型时必填，枚举限制为当前 `visible` 模型，运行期再校验该模型可见且本机可用；仅 1 个可见模型时可省略并回退活动模型。所选模型只用于该次 CLI 调用/worker/job 标签/独立子进程，不修改活动模型；`delegate_to_opencode` 继续使用活动模型。
- **选型指引**：全局与各 Agent scoped `opencode_run` 的描述/guidance 列出可见模型标签与 id，并要求按任务难度、能力、成本/延迟选择：简单机械工作优先轻量/便宜模型，不因最强模型是当前模型就全部交给它；若所有任务都很复杂且可见模型中只有一个能胜任，则全部交给该模型，但每个独立任务/工作流仍单独调用、使用不同 lane 启动独立 CLI 子进程，而不是一个 worker 包揽全部。scoped 覆盖按 `visible`/`forceDelegate` 重建；仅活动模型变化保留同一覆盖。
- **Token 构成图**：Client 通过公开 keyed slot `conversation.session.panel.activity.item.content` / `background-jobs` 的 `priority:-1` 覆盖 DSH 0.4 展开卡片：左侧保留终端式输出与复制，右侧显示 OpenCode 同口径五类 Token 堆叠柱（输入 `#3b82f6`、输出 `#22c55e`、推理 `#a855f7`、缓存读 `#14b8a6`、缓存写 `#f59e0b`）、图例、紧凑数值与下方完整“总 Token”。柱体在展开挂载时用 620ms `cubic-bezier(0.22,1,0.36,1)` 从 0 向上生长到 84px（减少动态效果时跳过），缺失数据时显示占位并退避重试；非 `opencode` 后台任务仍渲染终端卡片但不显示图表。未引入 DSH 内部依赖或私有 Remote。
- **Host Token 聚合**：`parseOpenCodeEvents` 在保留最后一步 `usage` 的同时跨全部 `step_finish.tokens` 累加 `usageTotals`（input/output/reasoning/cacheRead/cacheWrite/total/steps）；任务跨主调用与自动交接摘要调用累计，`terminal.tokenUsage` 输出。结算时按 jobId 记录最近 32 项统计并把 `ju: {jobId:[input,output,reasoning,cacheRead,cacheWrite,total,steps]}` 写入 `/opencode` 描述符，发布完成后再结算 job；发布失败不影响任务终态。
- **样式**：子菜单“强制委派”四个字以及标题徽标改为红色（`var(--dsw-alias-state-error-primary, #dc2626)`），保留蓝底白勾的选中指示。
- **验证**：`test/host.test.mjs` 增补多模型枚举/必填/隐藏与不可用拒绝、按任务选轻量模型且活动模型不变、同强模型多 lane 并发多进程、正常/强制路由指引、scoped 覆盖重建与隔离、多步/跨交接 Token 累计、`ju` 载荷与 32 项上限；`test/client-ui.test.mjs` 增补红色文案、覆盖槽位名称/key/priority、终端输出与复制、五类颜色与总数、0→84px 动画、非 opencode 回退、占位退避重试和卸载释放观察。`npm test` 五套件通过；两个独立 OpenCode 实现任务分别完成 Host 与 Client 改动，主线复核并补充注册幂等保护。
- 版本按日期规则递增为 `1.1.0-beta.26.12.30-7`；README、DETAIL、DISTRIBUTION、RELEASE 与 locale 元数据同步。

## 1.1.0-beta.26.12.30-6 — 2026-12-30

### 强制委派模式（会话级）与作用域指引覆盖

- **子菜单交互**：OpenCode 主开关开启时，`▾` 子菜单顶部新增“强制委派”开关（`role="switch"`、蓝底白勾、状态“已开启/未开启”），并在菜单标题显示强制委派标记；切换后菜单保持打开。主开关关闭时该功能隐藏并清除，重新打开后默认关闭。
- **Host 状态与命令**：每个 Agent 新增 `forceDelegate`（默认 `false`，仅 `enabled` 时可开）；`/opencode` 描述符 payload 增加可选 `f:0|1`，`/opencode status`、命令描述与 `/opencode doctor` 显示对应状态；新增 `/opencode force [on|off|toggle|status]`。关闭主开关会同时清除强制委派；状态仍只保存在 live Host 内存中。
- **强制委派指引**：强制委派开启时，仅对该 Agent 在 `agent.ctx` 作用域注册同名 `opencode_run` 覆盖（独立 guidance section `tool:opencode_run:force`），普通会话继续使用全局定义与按条件策略。覆盖后的工具描述与 guidance 明确要求：只要用户请求包含 **2 个及以上可同步步骤**（可在同一波并发/独立执行、无需互相等待的可操作步骤），模型必须在本回合立即开始委派（至少一个 `opencode_run`；独立工作流在同一 assistant 消息各发一个并各用不同 lowercase lane），不得先自行处理、直接回答或反问是否委派；单步骤、纯问答、严格串行步骤仍走普通条件策略，用户明确要求不委派可覆盖此模式。
- **清理与隔离**：关闭强制委派、关闭主开关、Agent 销毁与插件卸载都会释放作用域工具覆盖；其他 Agent 不受影响。DSH 通过作用域工具遮蔽让模型只看到当前会话对应的指引；Host 不解析用户语义，也不在运行时拦截未委派的回答。
- **验证**：`test/host.test.mjs` 增补强制委派状态、指引关键条款、模型切换保持、会话隔离、关闭主开关清除、非法状态与卸载清理断言；`test/client-ui.test.mjs` 覆盖仅在主开关开启时显示、切换后保持菜单打开、勾号/徽标/状态文本、关闭隐藏与重新开启默认关闭。`npm test` 五个套件通过；三个真实 `opencode_run` 瞬时任务（`instant-red`、`instant-blue`、`instant-green`）并行委派并分别返回 `INSTANT_RED_OK`、`INSTANT_BLUE_OK`、`INSTANT_GREEN_OK`。
- 版本按日期规则递增为 `1.1.0-beta.26.12.30-6`；README、DETAIL、DISTRIBUTION 与 RELEASE 同步说明强制委派与当前版本。

## 1.1.0-beta.26.12.30-5 — 2026-12-30

### 版本号改为自然日日期后缀

- 主版本前缀保留 `v1.1.0-beta`，后缀由 `beta.4` 改为 `<YY>.<MM>.<DD>-<N>`：`YY.MM.DD` 取本机自然日，`N` 为当天第几轮修改。2026-12-30 第 5 次修改即 `v1.1.0-beta.26.12.30-5`；同日下一轮为 `26.12.30-6`，跨到下一自然日后即使仍在同一个会话窗口，也重置为 `-1`。
- 新增 `scripts/version.mjs` 与 `npm run version:next`：读取 `package.json` 当前日期版本和本机当天日期，同日序号 +1，跨日从 1 开始，只打印结果，不自动修改文件。主前缀从当前版本解析并保留；旧式 `1.1.0-beta.4` 须先人工迁移为日期格式。
- 新增 `test/version.test.mjs`，覆盖同日递增、跨日重置、用户示例的 12 日 `-6` → 13 日 `-1`、跨月跨年、闰年、非法日期拒绝、包版本与 README 展示同步及 CLI 输出；`npm test` 现运行五个套件。
- `package.json`、README 中英文版本规则与开发命令、`docs/DETAIL.md`、`docs/DISTRIBUTION.md`、`docs/RELEASE.md`、CI 语法检查同步更新。`docs/market/index.json` 保留上一次已推送版本的固定提交，待本次发布提交完成后再运行 `npm run market:pin`。

## 1.1.0-beta.4 — 2026-12-30

### 复选框可见勾号与界面状态跨模块求值保持

- **修复白块无勾**：显示设置复选框原先用主题 `brand` 色填充、白字 `✓`；深色主题下 `brand` 为白色，导致白底白勾不可见。现改为固定 `#2563eb` 蓝底、同色边框和白色内联 SVG 勾号（路径 `M2.2 6.2 L4.8 8.8 L9.8 3.2`），不再依赖主题色或字体勾号；未勾选保持透明底与主题边框。
- **加强菜单保持**：界面状态从模块内 `Map` 提升到 `window.__dsh_opencode_cli_ui_state__`，即使 Host 描述符更新导致组件重挂载或客户端模块重新求值，仍按 `sessionId` 恢复 `menuOpen`、`settingsOpen`、`menuStyle` 与 `scrollTop`；切换会话仍正确隔离。
- **验证**：`test/client-ui.test.mjs` 增补蓝色背景、白色 SVG `path` 的存在/缺失断言，并把重挂载场景升级为“卸载 → 重新加载客户端模块 → 重新挂载同一会话”；`npm test` 四个套件全部通过。

## 1.1.0-beta.3 — 2026-12-30

### 显示设置：勾选保持、重挂载恢复与滚动位置

- **修复**：显示设置模型中勾选/取消模型后，Host 的 `/opencode` 描述符更新会使 DSH Client 重挂载输入栏组件；此前 `menuOpen`、`settingsOpen`、`menuStyle` 随组件本地状态一起丢失，表现为点一下复选框菜单就退出。现在 `client.js` 使用按 `sessionId` 索引的模块级 `sessionUi` 状态保存菜单是否打开、是否处于显示设置页、弹窗定位样式与 `scrollTop`；同一会话重挂载时恢复，菜单不再关闭，可以连续勾选多个模型。
- **交互**：显示设置行保持 `role="checkbox"`，勾选状态以 ✓ 显示；点击整行即可打勾/取消。设置页进入、返回模型选择或重新打开菜单时将滚动位置重置到顶部，勾选导致的组件重挂载保留当前滚动位置。主模型调用列表仍使用单选圆点，与显示设置的多选复选框职责分开。
- **边界**：状态保存在当前页面模块内存中，按会话隔离；切换会话时旧会话状态关闭并写回，新会话从关闭状态开始；刷新页面或模块重载后恢复默认关闭。
- **测试**：新增 `test/client-ui.test.mjs`，使用最小 React Hooks 运行时挂载组件，覆盖打开菜单 → 显示设置 → 记录滚动位置 → 勾选模型 → 卸载并重挂载 → 菜单保持打开、显示设置页保留、滚动位置恢复、勾选状态更新 → 连续勾选 → 另一会话不继承菜单状态。`npm test` 现运行 host、真实子进程、client、client-ui 四个套件并全部通过。

## 1.1.0-beta.2 — 2026-12-30

### 模型发现失败可重试、可手动刷新并可诊断

- **背景**：DSH Desktop `0.4.0-rc.2` 运行中菜单显示“显示设置 4/4”，目录只有显式配置的 4 个模型；终端 `opencode models` 返回 43 个，最小真实 `opencode_run` 探针返回 `OK`。确认是一次性启动发现失败后无重试、无界面提示。
- Host：模型发现改为 `discoverModels({ retry, republish })`；失败记录 `failed` 与错误，按 2s、5s 做两次后台重试（定时器 `unref`，卸载/重载清理并中止在途探测），并发刷新复用同一 `discoveryFlight`。新增 `/opencode refresh`，成功后更新目录与可用性、去重追加新模型、保留并标记消失模型为不可用，并重发全局与各 live 非默认 Agent 的 `/opencode` descriptor（包括更新后的 `models` 与发现状态）。
- Client：状态 payload 新增可选 `ds`（发现状态）、`de`（错误）、`dn`（发现数量）、`di`（`includeDiscovered`）字段；菜单显示发现失败原因与“重试模型发现”按钮，`discoverModels:false` / `includeDiscovered:false` 显示说明；显示设置页新增“刷新模型”按钮，并提示列表可滚动。
- `/opencode doctor` 的发现失败提示增加 `/opencode refresh` 建议；`/opencode status` 同步附带发现失败说明。
- 验证：`test/host.test.mjs` 增补发现失败、后台重试安排、手动刷新、默认/非默认 Agent descriptor 重发、重复刷新去重与模型消失标记不可用的回归；`test/client.test.mjs` 增补新入口断言；`npm test` 三个套件通过。真实 UI 点击交互未做鼠标级验收。

### 明确内存状态、重启边界与手工清理说明（Issue #1）

- `/opencode doctor` 的 Worker 行限定为「同一 Host 生命周期内」复用会话，并新增两项提示：状态持久性（重启/重载/Agent 销毁后丢失 lane→session、上下文计数与待交接摘要，同一 lane 下次调用新建 archived 会话，旧会话留在 OpenCode 且不被插件引用或自动删除）与手工清理（`opencode session delete <sessionID>` 删除确认不再需要的会话及子会话；OpenCode 2.6.7 的 `opencode session list` 未说明可列出 archived 会话，插件不提供孤儿发现/批量清理入口）。
- 中英文 README 把「重新开启后保留 worker 映射」限定为同一 Host 生命周期内，并把「内存状态」扩为「内存状态与重启边界」，明确孤儿 archived 会话、DSH job 历史、手工清理方式及限制；`docs/DETAIL.md` 同步记录该语义，并注明跨重启持久化只是待评估 enhancement、尚未实现。
- 本次仅修订文档与诊断输出，不改变运行时状态模型、worker 复用、上下文轮换/交接与终态行为；`test/host.test.mjs` 补充 doctor 新提示断言。

### DSH 0.4.0-rc.1 多版本兼容、运行时能力探测与发布前修复

- `engines.dsh` 由仅 0.3 扩为 `^0.3.0-rc.5 || ^0.4.0-rc.1`：0.3/0.4 两条已验证契约线都加载，未来 0.4.x 自动落入，0.5.0 起仍由 DSH 装载器拒绝，升级验证后再放宽；不删除或绕过不兼容告警。
- Host 激活前新增 `missingHostCapabilities(ctx)` 能力探测，缺方法时明确报告 `service.method`；Client 静态 `inject` 只保留稳定的 `slots`、`remote`，`remote:commands`（0.4+）/ `remote.commands`（0.3）/ `ctx.remote.commands` 按调用时解析，避免把某一版关联服务键名写死，并支持服务稍后就绪后重试。
- 修复：并发开关/模型命令按 Agent 串行并基于最新状态更新；相对 `cwd` 按 Session 目录解析，`startCli` 缺省 cwd 使用 Host 进程目录；provider 拒绝后保留已收集输出；后置 provider 失败不再误标非零退出并新增 `error` 分类；空输出诊断保留 stderr；交接摘要拒绝 worker error 事件；空 provider prompt 在登记 job 前拒绝；provider child id 改用 UUID。
- Client：滚动菜单列表不再误关闭；补齐 Esc、焦点进入/恢复与可见焦点环；操作/刷新失败后主按钮和再次操作进入权威状态重读，刷新失败不关闭错误提示。
- 测试与发布：`npm test` 统一运行 host、真实子进程超时和新增 `test/client.test.mjs`；`package.json` 暴露 `./package.json`；文档清除实测 job 标识/精确时间等本机运行痕迹，并记录多版本兼容策略与 DSH 0.4 回归结果。

### 委派路由策略调整：按条件许可，取代“默认/首要并行外派”规则

- 开关开启仅授予**有限直接委派许可**：只有任务足够实质（撰写任务书、等待 worker、复核结果的开销值得）且交付物与验收标准可独立验证时，主模型才可直接委派而无需询问。任一条件不满足时由主模型直接处理，尤其是短问题、快速查询/小改动和需要主模型判断/设计/安全评估的事项；用户明确要求主模型自身判断或不委派时覆盖该许可。
- 只并行**真正独立且合格**的工作流：多个互不依赖的合格 workstream 可在同一条 assistant 消息中按不同 lane 并行发出；单个合格任务只派一个，**单个 lane 完全可以**，不再要求“拆出最大数量/同消息 N 路扇出”，也不把串行或单 worker 称为路由错误。
- 主模型保留需求、验收标准、任务书、最终整合与答复，并在报告前自行核验关键结论、改动与测试；worker 只回有界文本或结构化终态诊断。
- 失败恢复改为**按比例取舍**：收到终态诊断后，仅在重试/续接/调整范围可能有用时重试，否则直接由主模型接手或采用其它合适方式；不再要求先证明 worker 无能力、不再强制重试或拆片重派，也移除对其它执行方式的禁用措辞。
- 同步更新运行时 `opencode_run` 工具描述、`OFFLOAD_GUIDANCE`（及 retirement 文案）、`lane`/`prompt` 参数说明、`package.json` 与 `locale/en.json`、`locale/zh.json` 的包/provider 描述、README、DETAIL 与 `test/host.test.mjs` 断言（并新增 package/locale 元数据一致性断言）。开关默认开启、每会话 `on/off/model/visible` 状态、模型目录/发现、持久 worker/session 复用、上下文轮换/交接、超时、取消与 DSH job 登记机制均未改动。
- 验证：`node test/host.test.mjs` 与 `node test/process-timeout.test.mjs` 全部通过。本次为路由策略文案、测试与文档修订，未测量真实主模型在新策略下的外派率或成本。

### 修复

- 开关改为硬约束：`opencode_run.execute` 与 external provider `start()` 自身也校验当前 Agent 的 `enabled` 状态。关闭后，即使调用绕过可见工具列表或与开关发生竞态，也不会再启动新的 CLI。
- 关闭开关会中止当前 Agent 已经启动的 CLI 调用（含 `opencode_run` 与 `delegate_to_opencode`）以及在同 lane FIFO 排队的调用；其他 Agent 不受影响。被中止的 `opencode_run` 返回明确工具错误，provider 返回 `stopReason:'aborted'` 与诊断信息。
- Agent 销毁时中止其对应在跑调用；插件卸载时中止全部在跑调用并等待子进程退出。新注册的调用在卸载开始后会被拦截。
- 修正安装文档中不存在的 `bundle-opencode` 目录名；补充从 GitHub clone、源码 ZIP、`npm pack` tgz 安装的说明，并新增默认 `opencode-go` 模型在其他账号不可用时的配置步骤。
- **修复 `opencode_run` 吞掉有限超时与非成功终态**：显式 `timeoutMs` 到期后，即使 worker 在最终 `text` 落盘前被终止，也不再返回 `isError:false` + `(no output)`。`cli.js` 保留 started/耗时/退出码/signal/timedOut/截断及 stdout/stderr；`workers.js` 增加轮次、工具调用、text/reasoning 事件与最后活动统计；`finalizeTask` 让 DSH job 与前台工具/provider 共用同一不可变终态，`opencode_run` 对 timeout/cancel/nonzero/signal/spawn/worker-error 抛出 `OpenCodeDelegationError`，由 DSH 标记 `isError:true`。
- **结构化失败诊断与 partial 保留**：错误正文包含失败类型、`timeoutMs`、lane、jobId、是否已启动 CLI、总运行时长、退出码/signal、sessionId、stderr 尾部、已收到的 partial assistant text（明确标注非完整最终回答）及轮次/工具调用摘要；reasoning/tool 原始内容仍不回传。正常 exit 0 但无 text 返回明确的“worker 正常结束但最终输出为空（empty）”，与超时和失败区分。provider 超时改为 `error` 并带同一诊断；`timeoutMs` 省略或 0 继续不安装 timer。

### 改进：并行 worker 编排、持久外派与自动接力

> 注：本节中“默认且首要并行外派 / 主模型仅最后兜底 / 失败恢复留在 OpenCode 直至证明无能力”等路由规则已被上方本次“委派路由策略调整”取代；持久 worker、模型目录与显示设置、按模型预算、DSH job 状态等其余机制仍然有效。

- 新增 [workers.js](workers.js) 持久 worker 池。每个 worker 以 Agent + lane + cwd + model 为键，对应一个保存在 OpenCode 后台服务中的持久 session；新 worker 用 `--format json --title ... --archived` 创建，同一 lane 后续 `opencode_run` 自动携带 `--session <id>` 续接上下文。每个 CLI 客户端进程仍为单次启动，上下文持久化在 OpenCode session。
- `opencode_run` 新增必填 `lane` 参数（工作线程标识）。同 lane 调用用 FIFO promise 链串行化并共享上下文；不同 lane、不同 Agent、不同模型/目录是独立 worker，DSH 可并行调度。`delegate_to_opencode` 以规范化后的 request.label（主模型填写的 description）作为 lane，同描述复用，不同描述独立。
- 自动上下文轮换：解析 `--format json` NDJSON，只向主模型回传 `text` 事件内容，从 `step_finish.tokens` 估算上下文用量；达到 `rotateAtTokens`（默认 400000）后，同 lane 下一次任务先让旧 worker 生成模型交接摘要，再创建新归档 session 并把摘要注入首条任务提示词；主模型只看到当前结果。模型摘要失败/超时/空文本时使用最近最多 4 轮的有界机械摘要兜底；旧 session 不自动删除。新增 `handoffTimeoutMs`（默认 60000）。
- 轮换预算从 `100000` 提高到 `400000`：OpenCode 模型目录确认本机四个可选模型的上下文窗口均为 100 万级，原值只占约 10%，会过早交接并增加额外摘要调用；新值约占最小窗口 40%，其余留给当前任务、工具往返和输出。默认值仍可按模型窗口与 OpenCode 侧成本预算通过 `rotateAtTokens` 调整。
- 修正输入栏次级菜单的两处过时说明：明确同 lane 复用持久 OpenCode 会话、达到预算后自动交接，不再宣称每次调用都是全新一次性会话。
- **全部模型发现与两级选择**：随包启用 `includeDiscovered:true`，把本机 `opencode models` 的全部 43 个模型带入目录；显式配置的四项仍是默认显示集合。`▾` 次级菜单新增“显示设置 N/M”管理页，可逐项勾选要出现在调用菜单的模型、显示全部可用或恢复默认，再返回主列表选择实际调用模型。当前调用模型锁定保留，隐藏项由 Host 拒绝调用，显示集合与当前模型按 Agent 保存在 live Host 内存；状态 descriptor 升级为 v2（`mv` 显示列表，目录含全部模型标签/可用性）。
- **新增 `/opencode show <id>`、`hide <id>`、`visible [all|default|reset|ids…]`、`shown`**：与界面显示设置共用同一 Host 状态与校验，不增加模型覆盖调用的权限。
- **按模型上下文预算**：读取本机 OpenCode `/api/model` 元数据后确认 43 个目录模型中 33 个窗口 ≥1,000,000，另外 10 个为 20 万–50 万。新增 `rotateAtTokensByModel` 覆盖表（随包为这 10 个模型按约 40% 窗口设置 80000/104857/160000/172800/200000），`WorkerPool` 为新 worker 选对应预算；其余仍用全局 `400000`，避免选到小窗口模型后过晚交接。
- **DSH 原生委派状态与错误反馈**：`opencode_run` 与 `delegate_to_opencode` 在启动前登记为 `ctx.jobs` 的 `kind:opencode` 任务，owner 为当前会话；内置“后台任务”列表、`job_list` 和 `job_output` 可见真实 `running`/`completed`/`failed`/`killed` 状态。运行中更新“正在委派/调用 CLI/生成交接摘要”等进度；完成写入最终输出与“委派完成”；非零退出、超时、启动异常落为 `failed` 并带退出码/错误摘要；关闭、取消、卸载落为 `killed`。登记失败时不会启动 CLI；内部登记收集等待，避免内置 job 工具重复发送前台结果通知。
- **并行 worker 编排策略取代“只挑小杂活”的弱判定**：`opencode_run` 的工具描述与 DSH tool guidance（`TOOL_SUBAGENT` 顺序）把 OpenCode worker 定位为实质性工作的默认且首要执行者、`opencode_run` 为默认执行子进程；主模型是编排者与最后兜底。先拆解最大数量的有用独立工作流；N≥2 个必须在同一条 assistant 消息中发出 N 个 `opencode_run`、每个不同 lane；单 worker 包办可并行目标或逐个串行是 routing error。主模型保留需求、验收、任务书、验证、整合与最终答复，只做可委派实质工作之外的编排。
- **主模型执行仅限真正无能力或不适合委派**：主模型直接执行实质任务只有两类例外——没有 OpenCode worker 能完成（不可转移的能力、权限或实时上下文），或用户要求的方法/可接受结果本质上不适合委派。难度、篇幅、推理/改代码需要、一次委派失败都不是绕过 OpenCode 的理由；任务只有一部分可委派时也先派该部分，只保留非委派剩余。
- **失败恢复继续走 OpenCode，直至证实 worker 无能力**：超时、失败、取消、空输出或不完整结果本身不证明 OpenCode 解不了任务。读终态诊断后可续用原 lane、重试、缩小自包含范围、改验收标准或换 lane；可并行时拆成多个独立分片并行重派。具体阻塞经重试/拆片仍无法解决且剩余确实不适合委派时才 fallback，并说明证据。内置 `subagent`/`subagent_fork`、Agent Teams、本地后台 shell worker 明确不是替代执行池。guidance 随工具可见性自动生效/消失；仍属主模型遵循的强默认行为规则，插件不做语义审计。
- `opencode_run` 保持 `isConcurrencySafe: () => true`，并发由插件按 lane 串行/并行约束；任务表以内部 AbortController 统一跟踪排队等待与当前 CLI 子进程，关闭/Agent 销毁/插件卸载会取消排队者与运行者。
- README、DETAIL、locale 与 package 描述明确写出设计目标与代价：**省的是主模型 token/上下文，不是总 token；同 lane 上下文累积、并行与自动交接会加大总 token 与 OpenCode 消耗；主模型仍需写自包含任务书并核验结果；并行编排是强默认规则，但由主模型遵循，插件不做语义审计，也不保证总费用下降。**

### 验证

- `node test/host.test.mjs` 新增并通过：NDJSON 解析（仅文本/sessionID/usage，忽略 reasoning 与截断尾行）；同 lane 第二次调用不带 `--archived` 而带 `--session ses_stub_1`，不同 lane / 不同 provider label 新开会话；内容达到预算后先发交接 prompt，再用新 session 带摘要执行下一任务，后续复用新 session；模型摘要为空时机械兜底包含最近任务/结果；同 lane FIFO 第二个调用在第一个结算前不 spawn，结算后用相同 session 启动；关闭开关取消运行中与排队调用且排队者不启动；不同 lane/Agent 可同时在跑；原有取消、回滚、清理测试继续通过。
- 真实 `opencode v2.6.7` 非 DSH 全链路探针：按最终参数形态创建临时归档会话成功，NDJSON 返回 `step_finish.tokens`；用返回 sessionID 续接后正确回答上一轮 token，usage cache.read 显著增长；临时会话已删除。未在真实 DSH Host/Edge 重跑持久 worker 自动轮换，未用真实模型验证自动摘要，也未测量真实主模型外派率、总 token 或费用变化；历史实机记录对应修订前版本。
- 最终同步实测（2026-12-27）：真实 DSH `opencode_run` 外派两轮只读文件审计。OpenCode 归档记录显示首轮实际执行 2 次 `shell` 调用并回报目录差异；重新加载单副本后的第二轮实际执行 11 次 `glob`/`grep`/`read` 调用（4 条 assistant 消息）并确认阈值、文案和文档一致。两次调用上下文均未到轮换阈值，未用真实模型触发摘要交接；临时归档会话已清理。

- 多模型与状态反馈实测（2026-12-27）：扩大 `test/host.test.mjs` 后全通过，覆盖目录发现/显示设置/隐藏模型拒选、按模型上下文预算、job 完成/非零退出/启动失败/取消与登记失败不启动 CLI。真实桌面 Host 重载后先通过 `delegate_to_opencode` 派发只读文件审计：内置 `job_list` 在其运行期间显示 running（后台委派 job 带 lane 与模型标签），完成后显示 completed；`job_output` 读回真实15个文件结果并显示“委派完成”诊断。最终重载后的只读配置审计 job 也由内置 job 工具观察到 completed 及真实配置复核输出。未做真实失败任务注入；失败/取消呈现由 Host 回归测试和 DSH 内置状态映射覆盖；视觉点击未屏幕级验证。
- **终态传播修复回归（2026-12-27）**：`node test/host.test.mjs` 与新增 `node test/process-timeout.test.mjs` 全通过。可控 fake worker 覆盖无 text 超时（原先红：`isError:false`；修复后 `isError:true`、诊断含 timeout/40ms/lane/jobId/已启动/耗时/零轮次与工具）、partial text+工具活动+stderr 后超时、正常空输出、非零退出、signal、CLI 缺失与同步 spawn 抛错、显式取消/排队取消、provider 超时、超时后同 lane 续接恢复、`timeoutMs` 省略/0 不设 timer、job 与 tool/provider 输出同一 terminal。真实子进程 fixture 验证有限超时终止、PID 回收无残留句柄、partial stdout/stderr 保留、exit7/空输出/成功与 caller abort。
- **当前桌面 live Host 实测**：重载后调用 `opencode_run`，`timeoutMs=1500`、`maxOutputBytes=4096`。工具直接返回错误 `失败类型：timeout（超时）`，含 jobId、lane、timeoutMs=1500、已启动=是、已运行约 1.5s、轮次0/工具0/partial无/stderr无；内置 `job_list` 同步显示该任务 `failed`，`job_output` 的完整诊断与工具错误一致并附超时状态行。对应 OpenCode 临时归档会话已删除；该失败 job 记录保留在本次 Host 内存供查看。
- **并行编排强化（2026-12-27）**：`opencode_run` 工具描述与 `OFFLOAD_GUIDANCE` 改为“OpenCode 是首要执行者 / 最大独立拆解 / 同消息 N 路扇出 / 主模型只做编排与最后兜底，执行仅限 worker 真正无能力或任务方法结果不适合委派 / 失败自身不是绕过理由，先重试改范围拆片 / 禁用内置 subagent、Teams、本地后台 shell 作为替代池”。`test/host.test.mjs` 断言新策略关键条款并断言旧的 `binary decision gate`、`grunt work worth offloading`、`IF eligible` 等弱措辞已移除；README、DETAIL、locale、package 描述同步。此项验证的是下发文本与注册契约；真实模型是否按新策略稳定多路外派仍需在新会话/新任务中实测扇出率，不能在自动化里宣称已证明。

## 1.1.0-beta.1 — 2026-12-26

首个可分发测试版，面向 DSH Desktop `0.3.0-rc.5` / Windows（已实测）。

### 新增与改进

- 统一 Host 插件（`index.js` + `cli.js`），零外部 npm 依赖、无原生二进制、无绝对路径；删除旧拆分 `service.js`。
- 输入栏右侧主开关保留，新增 `▾` 次级菜单：菜单内开关与 CLI 调用模型单选（默认配置 4 项）。
- 模型选择按会话保存于 live Host 内存；同时作用于 `opencode_run` 与 `delegate_to_opencode`；移除工具参数的模型覆盖。
- 默认取消 600 秒硬上限：`timeoutMs:0` 不创建 timer；显式正数不受 600000 限制（仅受 Node timer 技术上限 2147483647ms 约束）。
- 启动时 `opencode models` 可用性探测（默认 8000ms 上限，不阻塞模型调用；失败不阻止插件启用）：菜单标记本机不可用模型，Host 拒绝对不可用模型的选择；`includeDiscovered:true` 可追加全部本机模型。
- `/opencode doctor` 诊断：CLI 路径/版本、当前会话状态与模型、模型发现结果、不可用模型、超时与输出上限。
- 缺失 CLI 时返回可操作错误（安装/PATH/command/登录）。
- 元数据：README、MIT LICENSE、本 CHANGELOG、更新 locale 描述；包版本 `1.1.0-beta.1`。

### 验证

- `test/host.test.mjs`：状态机、guard、可见性、双 Agent 隔离、模型路由到 argv、超时策略、缺 CLI 错误、清理回滚。
- 隔离真实 DSH Host + Edge：按钮和次级菜单可见、选择 Kimi 后 Host descriptor/UI 同步、菜单内开关、关闭拦截、A/B 会话隔离。
- 真实 OpenCode CLI：默认模型与菜单所选 Kimi 均返回预期文本且 stderr 模型标识匹配；当前桌面 live Host 也实际调用成功。
- 将 bundle 复制到新目录并使用全新 DSH home 启动：UI 正常注册，真实 CLI 返回 `PORTABLE_COPY_CLI_OK`。
- Beta 发布候选再次实测：真实 DSH 启动探测得到 `opencode v2.6.7` 的 43 个可用模型；配置的 4 个全部标记可用；`/opencode doctor` 输出版本、43/4 发现结果和“不限时”。用隔离配置放入不存在的模型时，菜单正确置灰并显示“本机不可用”和当前模型警告，Host 拒选，切换到可用模型后恢复；更新后的桌面 live `opencode_run` 返回 `BETA_CLI_OK`。
- 最终 beta 副本放新目录 + 全新 DSH home：实际启动、发现 43 个模型、doctor 全部通过；`npm pack --dry-run` 内容完整。
- **长调用实测**：隔离真实 DSH Host/Edge 经完整工具管道与浏览器 RPC 运行受控长时 CLI 替身；不传 timeoutMs，持续 **920.323 秒（15分20.323秒）** 后正常返回 `LONG_CALL_15MIN_OK`、`isError:false`，30 次约每30秒心跳连续，越过旧600秒/900秒无断开。该测试验证超时/传输/结果回传，不声称真实模型推理15分钟。

### 已知限制

- 仅在 Windows + DSH `0.3.0-rc.5` 实机验证；Linux/macOS、其他 DSH 版本未验证。
- 状态不跨 Host 重启持久化；UI 仅中文；commands/`definitionId` 是版本敏感的桥接方式。
- 默认不限时是产品选择：长任务会持续占用 CLI 进程，用户可通过取消/关闭开关控制。
