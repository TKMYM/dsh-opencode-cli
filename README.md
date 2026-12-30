# OpenCode CLI bridge for DSH（Beta）

[简体中文](#简体中文) · [English](#english)

**把本机 OpenCode CLI 接入 DeepSeek Harness（DSH），作为独立模型与账号上的委派执行后端。**

`v1.1.0-beta.26.12.30-13` · `DSH 0.4.0-rc.2` · `engines.dsh: ^0.3.0-rc.5 || ^0.4.0-rc.2` · MIT · 纯 ESM，零运行时依赖

---

## 简体中文

OpenCode CLI bridge 把本机 OpenCode CLI 作为 DSH 主模型可按条件委派的外部执行后端。主模型保留需求拆解、任务书、核验与最终答复，把足够实质、验收标准可独立验证的自包含任务交给 OpenCode worker；worker 使用 OpenCode 自己的模型、账号与认证，不替换 DSH 主模型或内置模型供应商。

插件同时提供会话级开关、输入栏模型选择、按 lane 持久复用的 OpenCode 会话、上下文预算用尽后的自动摘要交接，以及 DSH 原生「后台任务」状态。插件是纯 JavaScript/ESM，零运行时依赖，不携带账号、API key 或额度。

**近期新特性**：支持按任务选择可见模型；红色“强制委派”会话开关；后台任务卡片展示可实时更新的五类 Token 用量构成环形图、图例与总值，并支持扫入/更新过渡和系统“减少动态效果”；同步增强 Worker FIFO、失败后会话续接、销毁清理与 `/opencode doctor` Token 遥测诊断。

### 功能

- **会话级开关**：输入栏右侧的 `OpenCode 开/关` 只控制当前会话的 `opencode_run` 与 `delegate_to_opencode`。关闭后，这两项从该 Agent 的可见工具集中移除，新调用在启动子进程前被拦截，正在运行的 CLI 与该会话同 lane 排队中的调用会被中止。其他会话不受影响；同一 Host 生命周期内重新开启时，保留的 worker 映射可继续使用。右上 `▾` 次级菜单顶部也提供同一开关。
- **强制委派（会话级）**：主开关开启时，`▾` 子菜单显示红色“强制委派”开关；关闭主开关会隐藏并清除它，重新打开时默认关闭。开启后，只有当前 Agent 获得作用域内的 `opencode_run` 覆盖与强指引：只要用户请求包含 **2 个及以上可同步步骤**（能在同一波并发或独立执行、彼此不等待的可操作步骤），模型必须在本回合立即开始委派（至少一个 `opencode_run`；独立工作流应同消息各发一个并各用不同 lane），不得先自行处理、直接回答或反问是否委派。单步骤、纯问答或严格串行步骤仍按普通条件策略；用户明确要求不委派时可覆盖。该规则由模型识别与遵循，Host 不解析用户语义或在运行时强制拦截。
- **两个委派入口，共用一套状态与终态**：
  - `opencode_run`：面向需要前台结果的任务。参数为 `lane`、`prompt`、`model`、`cwd`、`timeoutMs`、`maxOutputBytes`。当会话菜单显示 2 个及以上模型时 `model` 必填且只允许当前可见模型；仅显示 1 个模型时可省略并回退当前活动模型。工具调用方不能修改开关、显示集合或活动模型。
  - `delegate_to_opencode`：注册给 DSH subagent 管理器的 external one-shot provider，用于后台异步委派与回传。它的 `lane` 来自规范化后的 `description`，仍使用当前活动模型，与前台入口共用开关、worker 池、任务表和终态。
- **按任务选择可见模型**：`opencode_run` 的 `model` 枚举来自当前会话显示集合，每次调用的模型写入 argv、worker 键、job 标签与独立 CLI 进程，不修改活动模型。工具描述与 guidance 会列出可见模型标签和 id，并要求主模型按任务难度、能力与成本/延迟选型：简单、机械或琐碎工作优先较轻/较便宜的可用模型，不因最强模型是当前模型就全部派给它；若所有委派任务都很复杂且可见模型中只有一个能胜任，则全部任务都用该模型，但每个独立任务/工作流仍单独发一个 `opencode_run`、使用不同 lane，从而各自启动独立 CLI 子进程，不把一个 worker 包揽全部任务。只有 1 个可见模型时回退该/活动模型。
- **按条件委派的路由策略**：开关开启只表示允许在满足条件时直接委派，不要求外派。工具描述与 DSH tool guidance 告知主模型：仅当任务足够实质（撰写任务书、等待与复核的开销值得）且交付物与验收标准可独立验证时直接委派；短问题、纯判断类、需要主模型自身判断或用户明确要求主模型处理的任务留在主模型。只有多个互不依赖且各有独立交付物的合格工作才并行，每个使用不同 lane；单个 lane 也是正常选择。worker 返回后由主模型核验关键结论、改动与测试，再整合答复；失败时先读终态诊断，按是否可能通过重试或调整范围解决来决定重试或直接接手。该策略是注入模型上下文的规则，不做 Host 层语义审计，也不是调度强制。
- **模型发现与两级选择**：插件激活时以有界时间运行 `opencode models`，收集模型 id 并标记显式配置项是否可用；不会发送 prompt 或产生模型调用。显式配置的 `models` 构成初始显示集合；`includeDiscovered:true` 时其余本机模型加入完整目录，但需在 `▾ → 显示设置` 中勾选才会出现在单选列表。可逐项勾选、显示全部可用或恢复默认显示；正在调用的模型锁定保留，必须先切到别的模型才能隐藏。本机不可用的模型不能新加入显示或被选择。当前调用模型不可用时，界面给出警告，`/opencode doctor` 报告明细。**发现失败不再静默退化**：菜单会显示失败原因与“重试模型发现”按钮，后台按 2s、5s 间隔做两次有限重试；也可运行 `/opencode refresh` 手动刷新目录与可用性。刷新会追加新模型且不重复，从本机列表消失的模型保留在目录中并标记为不可用。在显示设置中逐项勾选或取消模型时，复选框以固定蓝底和白色 SVG 勾号显示勾选状态，菜单保持打开并保留当前页与滚动位置，可连续多选；主列表仍以单选圆点选择当前调用模型。模型选择只改变 OpenCode CLI，不改变 DSH 主模型。
- **委派质量与失败恢复**：工具 guidance 把“只回复确认语/要求重述任务/只做审查但没有实际修改”判为未完成：不要接受，也不要继续追问同一个持久 lane，而是换一个全新 lane，用更短、更声明式的任务书重派一次（写明第一步动作、允许修改的文件、交付物和精确验证命令）。`timeoutMs` 按任务量分档：短检查 `60000–180000`，聚焦实现 `600000–1200000`，真正长任务省略或设 `0`；不要把某个短超时用于宽泛探索。若调用在 OpenCode 会话建立前失败（spawn 失败，或早期非零退出且无 sessionId、无事件），换新 lane 用同一任务重试一次；若超时，缩小/拆开范围或提高 `timeoutMs` 后再试，不原样重复。复杂实现/研究优先选有能力的可见模型，简单机械工作才用轻量模型。
- **按 lane 持久复用的 worker**：`WorkerPool` 以 Agent + `lane` + `cwd` + `model` 作为 worker 键。同一键的后续调用复用同一个 OpenCode 会话；每次 `opencode run` 进程仍会在单次调用后退出，持久的是 OpenCode 后台服务里的会话上下文。该映射只在同一 Host 生命周期内有效，重启与 Agent 销毁后的行为见「内存状态与重启边界」。新建会话以 `--title` 与 `--archived` 创建，避免进入常规会话列表；续接时传 `--session <id>`。`lane` 会规范化为小写、空白转连字符、最长 64 字符的稳定标识。
- **同 lane 串行、跨 lane 并行**：同一 worker 的调用按 FIFO 串行，后一次调用等前一次结算后才开始；不同 lane 可同时运行。`opencode_run` 声明为并发安全，由 DSH 并行调度，插件在 worker 层保证同 lane 不重叠。`cwd` 为空时使用当前 Agent 会话的工作目录，相对路径按该目录解析。
- **上下文预算与自动交接**：从 OpenCode JSON 事件最后一个 `step_finish.tokens` 近似计算上下文用量：`input + cache.read + cache.write + output + reasoning`。达到 `rotateAtTokens`（或 `rotateAtTokensByModel` 中该模型的覆盖值）后标记待轮换；同一 lane 的下一次任务先让旧 worker 生成简短交接摘要，摘要完成后再关闭旧会话上下文并新建 archived 会话，把摘要注入新会话的首个任务。自动摘要受 `handoffTimeoutMs` 约束；失败、超时或返回空文本时，使用最近最多 4 轮任务与结果生成有界机械摘要兜底。旧会话保留在 OpenCode 中，不自动删除。
- **DSH 原生后台任务**：每次真实委派在启动 CLI 前向 DSH `ctx.jobs` 登记任务；登记失败时不会启动用户看不见的进程。运行中更新进度阶段，结算时写入与前台共享的同一终态：`completed`、`failed` 或 `killed`。DSH「后台任务」界面与内置 `job_list` / `job_output` 可以观察运行状态、最终输出与失败诊断。前台调用已收集的结果不会被内置 job 工具重复通知。
- **展开卡片的 Token 构成图**：`client.js` 通过公开 keyed slot `conversation.session.panel.activity.item.content` 的更低 priority 覆盖 `background-jobs` 展开内容。卡片上方保留终端式委派输出与“复制”，下方 Token 区（真实 DSH Session 面板约 300px 宽，采用上下堆叠避免挤压输出）为 OpenCode 同口径的五类 Token **用量构成环形图**：104px 画布、半径 38px、18px 环宽、无渐变无阴影，按占比分段的颜色为输入 `#3b82f6`、输出 `#22c55e`、推理 `#a855f7`、缓存读 `#14b8a6`、缓存写 `#f59e0b`。展开时五段在各自起点同时把弧长从 0 生长到目标值（不是单段从 12 点连续绕行），并伴随 260ms 透明度淡入；每次展开挂载都会重播入场。同一卡片在运行中或后续收到新用量时保持已展开状态，`stroke-dasharray`/`stroke-dashoffset` 以 680ms `cubic-bezier(0.22,1,0.36,1)` 平滑过渡到新占比（另有 260ms 透明度变化）；数字与弧长目标在过渡开始时立即更新为最新值。系统“减少动态效果”偏好通过 `matchMedia` 读取并订阅 `change`：开启时圆环首帧即完整显示、不调度 `requestAnimationFrame`、transition 为 `none`，菜单箭头旋转也不做过渡；页面打开期间切换系统设置会立即作用于已挂载组件。圆环旁显示完整“总 Token”数，并带分类图例与紧凑数值（空间不足时自动换行）。Host 累加同一任务所有 `step_finish.tokens`（含自动交接摘要调用）五类用量：运行中约每 100ms 读取累积输出，出现新用量后按 200ms 节流更新进度并重发 `/opencode` 描述符的 `ju`，客户端随进度/状态变化重读，因此运行中即可看到累计圆环与后续用量位移，结算时再发布最终值；未收到用量前显示“暂无 Token 明细”并退避重试，超过最近 32 个或未解析到用量的 job 保留占位；其他 kind 的后台任务仍渲染终端输出但不显示图表。
- **超时与取消**：`timeoutMs` 默认 `0`，不创建插件侧计时器，任务可运行到自然退出，仍会被用户取消、关闭当前会话开关、Agent 销毁、插件卸载或 Host 退出中止。显式正数才限时；除 Node 单定时器技术上限（`2147483647` ms）外不设额外硬上限。`handoffTimeoutMs` 单独约束自动交接摘要，不影响普通任务。`maxOutputBytes` 只截断保留、回传的输出，不因输出长而终止进程。
- **明确的终态与诊断**：`timeout`、`cancel`、`nonzero`、`signal`、`spawn`、`empty` 六类终态分别映射为后台 job 状态与前台结构化结果。失败抛 `OpenCodeDelegationError`，DSH 记为工具错误；正常退出 0 但没有文本属于 `empty`，不当作失败或超时，返回明确说明。诊断包含失败类型、lane、jobId、模型、生效超时、是否已启动 CLI、总耗时与 CLI 耗时、退出码/信号、sessionId、部分 assistant 文本、stderr 尾部、轮次与工具调用统计等。reasoning 与工具原始内容不进入主模型结果。

### 斜杠命令

| 命令 | 作用 |
| --- | --- |
| `/opencode on\|off\|status\|toggle` | 查询或切换当前会话开关 |
| `/opencode force [on\|off\|toggle\|status]` | 查询或切换当前会话的强制委派模式；仅在 OpenCode 已开启时可开启，关闭主开关会同时清除 |
| `/opencode model [<id>]` | 查看或切换当前会话的 OpenCode 调用模型（仅接受当前显示且可用的模型） |
| `/opencode show <id>` / `/opencode hide <id>` | 从当前会话的显示集合增删模型；当前调用模型锁定保留 |
| `/opencode visible [all\|default\|reset\|<id> …]` | 批量设置显示集合；批量设置自动保留当前调用模型 |
| `/opencode shown` | 列出当前显示集合 |
| `/opencode refresh` | 重新运行 `opencode models`，更新完整目录、模型可用性与界面状态（`discoverModels:false` 时提示模型发现已关闭） |
| `/opencode doctor` | 诊断 CLI 版本/路径、模型发现、显示与不可用项、超时、输出上限、worker 预算与交接配置，以及内存状态与重启边界 |

模型不能通过工具参数修改开关、显示集合或活动调用模型；`opencode_run` 的 `model` 只选择本次调用的可见模型，不改变用户的活动模型设置。

### 实现方式

| 模块 | 职责 |
| --- | --- |
| `index.js` | Host 插件入口（函数式 Cordis 插件）。持有每个 Agent 的状态、工具、external provider、人工命令、guard、任务表、`WorkerPool` 与最近 32 个任务的 Token 统计；负责按可见模型构建/重建 scoped `opencode_run`、登记 DSH job、汇总终态与清理。 |
| `workers.js` | 纯协议与调度模块：`WorkerPool`、NDJSON 事件解析、上下文用量估算、跨步骤 `usageTotals` 聚合、lane 规范化、交接摘要与机械兜底摘要构建。 |
| `cli.js` | CLI 启动适配器：`normalizeTimeoutMs`、`buildCliArgv`、`startCli`、`runUtility`。不经过 shell，通过 DSH `ctx.subprocess` 解析可执行文件并继承进程树取消。 |
| `client.js` | 浏览器模块工厂，只依赖 module-loader 提供的 React。注册到 `conversation.input.right` 的按钮/次级菜单，并覆盖 `background-jobs` 展开内容卡片渲染 Token 构成图；通过 DSH 命令服务读写状态。 |
| `cordis.patch.yml` | DSH bundle 补丁：`opencode-cli` 行与 `opencode-subagent-tool` 行，后者为 external provider 注册 `delegate_to_opencode`。 |
| `locale/` · `icon.svg` · `docs/` · `CHANGELOG.md` | 中英文插件元数据、图标、详细设计与变更记录。 |
| `test/` | 基于 Node 内置测试运行器的 Host、真实子进程超时与 Client 兼容回归；另有 `test/fixtures/` 的受控 CLI 替身。 |

#### 调用流程

1. **状态初始化与同步**：插件激活时，每个 live Agent 获得初始状态 `{ enabled:true, forceDelegate:false, model:<config.model>, visible:<显式 models> }`。开关、模型、显示集合改变后，Host 生成有效命令描述符：默认状态使用全局 `/opencode`；非默认状态注册同名 scoped shadow，其 `definitionId` 带版本化前缀 `@local/dsh-opencode-cli/state/v2.` 与 base64url 编码的状态。Client 从 `commands.list` 读取并解码出开关、强制委派、当前模型、已显示模型、完整目录与可选 `ju` Token 统计。纯读取不写会话日志；人工点击通过 DSH 命令通道记录 `command/run` 与 `command/done`。同一 Agent 的状态转移和命令更新串行化，转移失败时尽量回滚。
2. **开关与权限边界**：Host 用 `agent.ctx.get('tools').restrict({ deny:[…] })` 在关闭时收起工具，并用 `ctx.tools.guard` 在 `opencode_run`、external provider `start()` 入口再次校验。任务与 `AbortController` 绑定到 Agent 作用域；Agent 销毁或插件卸载会取消对应任务并等待子进程退出。
3. **任务登记**：每个调用由 `startTask` 建立任务记录，关联调用方取消信号，记录开始/结束时间、lane、模型、生效超时与是否已启动。真正启动 CLI 前通过 `ctx.jobs.start({ kind:'opencode', owner:agent.id, … })` 登记并更新进度；登记失败直接报错并禁止启动 CLI。
4. **调度与轮换**：`runWorkerTask` 在 worker 的 FIFO 轮次内执行。若该 worker 标记了待轮换，先调用旧 worker 生成交接摘要（或机械兜底），再递增 generation、清空 sessionId 与 contextTokens，新建 archived 会话；否则按已有 sessionId 续接或创建首个会话。
5. **CLI 执行**：`startCli` 固定使用 `run --format json`，经 DSH subprocess 服务启动 `command`。prompt 作为独立 argv 传递，不经过 shell。取消或有限超时触发进程树终止，结果保留 `started`、`startedAt`、`finishedAt`、`elapsedMs`、`cliElapsedMs`、`exitCode`、`signal`、`timedOut`、`truncated`、`stdout`、`stderr` 等事实。
6. **事件解析与用量更新**：`parseOpenCodeEvents` 按行解析 NDJSON，只拼接 `type:'text'` 的内容作为主模型可见输出，从事件中提取 `sessionID`，统计 `step_start` / `step_finish`、按 callID 去重的工具调用名称与状态、text/reasoning 事件数与最后活动时间。最后一个 `step_finish.tokens` 的输入、缓存、输出与 reasoning 之和更新 worker 的上下文估算；同时跨所有 `step_finish` 累加 `usageTotals` 五类 Token 供任务卡片使用；reasoning 与工具原始内容只参与统计，不回传。
7. **统一结算与 Token 发布**：`cli.js` 在提供 `onStdout` 时约每 100ms 读取累积 stdout；`runWorkerTask` 在运行中解析已出现的 `step_finish.tokens` 并回调累计用量，Host 按 200ms 节流更新进度、记入最近 32 项 Token 映射并串行重发全局与各 scoped `/opencode` 描述符，客户端由进度/状态变化重读 `ju` 后即可更新运行中圆环。`finalizeTask` 只生成一次不可变 `terminal`，后台 job 的 `status` / `detail` / `exitCode`、追加到 job 输出环的文本、`opencode_run` 的返回值或错误、provider 的完成/错误/中止结果全部来自它，并带有跨主调用/交接摘要调用累加的 `tokenUsage`。结算时再次按 jobId 记入映射并重发描述符，再完成 job；描述符发布失败不改变任务终态。`opencode_run` 对任何非成功终态抛出含诊断的结构化错误；正常空输出返回明确说明；后台 job 据此映射为 `completed` / `failed` / `killed`。插件内部等待结算以标记结果已被收集，避免重复通知。

#### 客户端状态桥

`client.js` 通过 module-loader 只静态注入稳定的 `slots` 与 `remote`，运行时按 `remote:commands`（DSH 0.4+ 冒号键）→ `remote.commands`（0.3 点号键）→ `ctx.remote.commands` 的顺序解析命令服务，允许服务稍后就绪。次级菜单使用原生 `<dialog>` 进入 top-layer，避免被输入框容器裁剪；点击外部、Esc、resize/scroll 会关闭。显示设置中的复选框使用 `role="checkbox"` 与 `aria-checked`，红色“强制委派”使用 `role="switch"` 与 `aria-checked`，状态由 `/opencode` 描述符 payload 的可选 `f` 字段（`0/1`）恢复；每次操作后重新向 Host 读取权威状态，错误显示在弹窗的 `role="alert"` 区域。这是当前 DSH 未提供第三方动态 Remote 命名空间下的桥接方式：复用已有公开的 commands descriptor 通道，不自行挂载私有 Remote contribution；升级 DSH 时需要回归 `commands.list` 与 `definitionId` 行为。

#### 强制委派的作用域实现

强制委派保存在每个 live Agent 的会话状态中，默认关闭。`commitState` 规范化时只允许 `enabled:true` 的 Agent 开启它，关闭主开关会同时清除。非默认且开启的 Agent 会在自己的 `agent.ctx.get('tools')` 作用域获得同名 `opencode_run` 覆盖：其 `model` 枚举/必填规则、可见模型列表和 guidance 按当前 `visible` 生成；强制委派时使用独立 guidance section `tool:opencode_run:force`，普通时为全局同 section 的普通指引。DSH 的“近作用域遮蔽远作用域”规则使各 Agent 只解析自己的定义；仅 `visible` 或 `forceDelegate` 变化才重建覆盖，仅活动模型变化时保留同一覆盖对象。关闭强制委派、关闭 OpenCode、Agent 销毁或插件卸载时释放该注册。强制委派属于非默认状态，因此即使模型与显示集合仍是默认值，也会注册 scoped `/opencode` 描述符并在描述中标出“强制委派”。这套机制改变的是交给模型的强规则，不是 Host 对用户请求的语义判断或硬拦截。

#### 多版本兼容设计

- **契约范围**：`engines.dsh` 声明 `^0.3.0-rc.5 || ^0.4.0-rc.2`，覆盖已验证的 0.3 与 0.4 契约线及其后续补丁/预发布；下一个破坏性版本先被 DSH 装载器拒绝，完成适配与验证后再显式放宽。
- **Host 能力探测**：激活前 `missingHostCapabilities(ctx)` 核对实际调用的 `tools`、`commands`、`subprocess`、`subagents`、`jobs`、`workingDirectory` 方法；缺失时直接报告缺哪项能力，不把版本判断散入业务逻辑。
- **Client 双重键名解析**：只静态注入 `slots` 与 `remote`，命令服务在调用时解析冒号键、点号键与回退路径，兼容 0.3/0.4 命名并容忍延迟就绪。
- **升级门禁**：每次升级 DSH 后核对升级指南，运行全部测试、`npm pack --dry-run`、隔离 profile 重载与真实委派冒烟；通过后才放宽版本范围。

#### 与 DSH 内置子代理的分工

| | DSH 内置子代理 / Agent Teams | 本插件 |
| --- | --- | --- |
| 执行体 | DSH 进程内的子 Agent，使用 DSH 模型路由与工具 | 本机独立的 `opencode run` 子进程，使用 OpenCode 自己的模型与认证 |
| 上下文 | 取决于 provider，可继承历史；团队共享任务板与团队状态 | 不继承 DSH 主对话或工具历史；按 Agent + lane + cwd + model 复用持久 OpenCode 会话，按预算自动交接 |
| 协作方式 | `send_message`、任务认领、成员间协作 | 不加入 DSH 任务板；同一 lane 自动续聊，不同 lane 可并行；后台 provider 为 one-shot、`inheritsParentContext:false` |
| 模型选择 | DSH 主模型 / 子代理模型设置 | 输入栏 `▾` 菜单，仅影响 OpenCode CLI |
| 开关作用域 | DSH 预设与协作设置 | 当前 Agent/会话的 `opencode_run` 与 `delegate_to_opencode` |

### 安装

**前置条件**

1. DSH 版本满足 `^0.3.0-rc.5 || ^0.4.0-rc.2`。
2. 安装 OpenCode CLI（已实测 `2.6.7`），确保 **DSH Host 进程的 PATH** 能解析 `opencode --version`；GUI 启动的 PATH 可能不同于交互终端，必要时把 `command` 配置成绝对路径。
3. 在 OpenCode 侧完成 provider 登录与配置，使 `opencode models` 能列出目标模型，`opencode run --model <id>` 可正常调用。插件不携带 OpenCode 账号、API key 或额度。

**方式一：从 GitHub 直接安装**

- DSH Desktop：打开 **插件 → 添加插件**，输入 `github:TKMYM/dsh-opencode-cli`，安装并启用后刷新页面或新建会话。该来源跟随默认分支最新提交；需要可复现版本时使用市场索引中固定到完整提交的条目。
- Web / CLI：运行下方命令后重启对应 profile 的 DSH。

  ```sh
  dsh plugin --profile web add github:TKMYM/dsh-opencode-cli
  ```

**方式二：通过插件索引安装**

仓库在 `docs/market/index.json` 提供 DSH 插件索引 format 1 文件（含图标与固定 Git 提交）。将其部署到 HTTPS 静态主机（例如启用 GitHub Pages 的 `/docs` 目录）后，在 **插件 → 实验性插件** 开启 **自定义插件索引**，再到 **发现 → 添加索引源** 填入索引 URL，即可搜索 `OpenCode CLI bridge` 并安装。索引地址以实际部署地址为准。

**首次配置**

- 随包默认模型来自 `opencode-go` 示例目录，其他账号的可用列表可能完全不同。先运行 `opencode models`；若默认模型不可用，可修改 `cordis.patch.yml` 的 `model` / `models`，或保留 `includeDiscovered:true` 并在 `▾ → 显示设置` 中勾选本机可用模型。
- 对上下文窗口显著小于 1,000,000 的新增模型，建议在 `rotateAtTokensByModel` 中补充约 40% 窗口的预算。
- 安装后运行 `/opencode doctor` 核对 CLI、模型发现、显示项、超时与预算。即使 OpenCode CLI 尚未就绪，插件 UI 仍会加载，首次调用会返回可操作的错误。

### 配置参考（`cordis.patch.yml` 的 `opencode-cli` 行）

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `command` | `opencode` | OpenCode CLI 名称或绝对路径，由 DSH Host 进程的 PATH 解析；Windows 上若出现会话建立前的早期启动失败，建议直接指向 `opencode-cli.exe` 绝对路径以绕过 `.cmd` shim |
| `providerName` | `opencode` | external provider 名，`opencode-subagent-tool` 行据此注册 `delegate_to_opencode` |
| `model` | `opencode-go/deepseek-v4.1-flash` | 新会话的默认 OpenCode CLI 调用模型 |
| `models` | 4 个 `{ id, label }` 项 | 初始显示集合与菜单标签；随包示例为 `deepseek-v4.1-flash`、`deepseek-v4.1-flash-fast`、`kimi-k3.1-pro`、`glm-5.4`（均为 `opencode-go/…`） |
| `cwd` | `''` | 传给 CLI 的工作目录；为空使用当前 Agent 会话目录，相对路径按该目录解析 |
| `discoverModels` | `true` | 激活时运行 `opencode models` 发现目录并校验显式模型可用性；失败时后台有限重试（2s、5s），`/opencode refresh` 可随时手动刷新 |
| `discoveryTimeoutMs` | `8000` | 启动探测上限，范围 500–20000 ms；不约束普通任务 |
| `includeDiscovered` | 代码 `false`；随包 `true` | 将本机发现但未显式配置的模型加入完整目录，初始不显示，需用户勾选 |
| `timeoutMs` | `0` | 普通任务超时；`0` 不创建计时器，正数才限时，技术上限 `2147483647` ms |
| `rotateAtTokens` | `400000` | 未按模型覆盖时，每个 worker 的上下文预算 |
| `rotateAtTokensByModel` | 代码 `{}`；随包 10 项 | 按模型 id 覆盖上下文预算；随包为示例目录中的小窗口模型设置约 40% 窗口的值，非正/非法覆盖忽略并回退全局值 |
| `handoffTimeoutMs` | `60000` | 自动交接摘要单次 CLI 调用超时，独立于任务超时 |
| `maxOutputBytes` | `12000` | 保留并回传的输出上限，范围 1024–64000；超限只截断，不终止进程 |

### 兼容性、验证与已知边界

- **已验证范围**：Windows 上的 DSH Desktop `0.3.0-rc.5` 与 `0.4.0-rc.2`、OpenCode CLI `2.6.7`。Linux、macOS 与其他 DSH/OpenCode 版本尚未实机验证；持久 worker 依赖 OpenCode `2.6.7` 验证过的 `run --format json` 事件、`--session` 续接与 `--archived` 新建会话行为，CLI 事件格式变化时需要重新适配。
- **成本边界**：插件不统计费用、不限制 OpenCode 额度。它主要减少主模型 token 与上下文占用；引入额外执行者、同 lane 长上下文与交接摘要通常会增加总 token 与请求数，不保证总体更便宜。
- **内存状态与重启边界**：开关、模型、显示集合、lane→session 映射、上下文计数与待交接摘要保存在 live Host 内存，不跨进程持久化。DSH 重启、插件重载或 Agent 销毁后回到默认开启、默认模型与配置的初始显示集合；同一 lane 的下一次调用会新建 archived 会话，不再续接原会话。OpenCode 中此前创建的 archived 会话仍然存在，但插件不再引用，也不会自动删除。DSH job 历史同样属于进程内记录。
  - 当前版本不提供孤儿 archived 会话的发现或批量清理入口。可以用 OpenCode 2.6.7 的 `opencode session delete <sessionID>` 删除已确认不再需要的会话（同时删除子会话）；该版本 `opencode session list` 的帮助只说明列出当前项目的顶层会话，未说明包含 archived 会话，不能依赖它枚举全部孤儿会话。`/opencode doctor` 会提示这一边界。
- **路由策略为软约束**：委派条件、并行拆分与复核要求通过工具描述与 guidance 进入主模型上下文，插件不做语义审计，也不在 Host 层强制外派次数或任务资格；可在 persona/preset 中补充更高优先级规则。
- **并发写入**：不同 lane 可并行但没有文件锁、工作树隔离或冲突合并；并行写同一目录可能冲突，应只读分流或使用独立目录/工作树。
- **模型与 provider**：可用模型、认证、配额、价格和网络均由目标机 OpenCode 决定；无效模型会在选择、配置校验或 CLI 调用时被拒绝。
- **其他**：按钮与菜单文案目前为中文；未声明 DSH Config schema，配置值在代码中做防御性归一化；`delegate_to_opencode` 的 lane 由 `description` 规范化而来，近似但不同的描述不会自动合并到同一 worker。

### 开发与测试

**版本号规则**：主前缀固定为 `v1.1.0-beta`，后缀为 `<YY>.<MM>.<DD>-<N>`。`YY.MM.DD` 是本机自然日的两位年份、月份和日期，`N` 是当天第几轮修改（一轮反馈/一次发版计 1，不按改动文件数或提交数计）。例如 2026-12-30 第 5 次修改是 `v1.1.0-beta.26.12.30-5`，同日下一轮为 `26.12.30-6`；到了下一天，即使仍在同一个会话窗口，也重置为 `-1`（如 `v1.1.0-beta.26.12.31-1`）。`package.json` 保存不带 `v` 的 SemVer 字符串。准备下一轮修改时运行 `npm run version:next`，脚本只读取 `package.json` 与本机日期并打印新版本号，不修改文件。

```powershell
npm run version:next
npm test
# 或分别运行
node test/host.test.mjs
node test/process-timeout.test.mjs
node test/client.test.mjs
node test/client-ui.test.mjs
node test/version.test.mjs
npm pack --dry-run
```

测试覆盖状态隔离、可见多模型的按任务路由与 scoped 覆盖重建、任务 Token 聚合与描述符 `ju`、开关拦截与取消、持久 lane 与 FIFO、上下文预算与交接兜底、DSH job 登记/终态、超时与真实子进程终止、空输出/非零退出/信号/启动失败、Client 键名兼容、菜单保持与重挂载恢复、强制委派红色开关、展开卡片替换插槽与 Token 构成图动画，以及日期版本号的同日递增、跨日归零与跨月跨年滚动。CI 在 Ubuntu 与 Windows 上运行语法检查、全部测试与打包检查。

- 详细架构、配置语义与验证记录：[docs/DETAIL.md](docs/DETAIL.md)
- 版本变更：[CHANGELOG.md](CHANGELOG.md)
- 发布前检查：[docs/RELEASE.md](docs/RELEASE.md)
- 分发与收录说明：[docs/DISTRIBUTION.md](docs/DISTRIBUTION.md)

### 许可

[MIT](LICENSE)

---

## English

OpenCode CLI bridge connects the local OpenCode CLI to DeepSeek Harness (DSH) as an external delegation backend running on a separate model or account. The DSH main model keeps requirements, task briefs, verification, and the final answer; it can hand substantive, self-contained tasks with independently verifiable deliverables to an OpenCode worker. The worker uses OpenCode's own models, account, and authentication. The plugin does not replace the DSH main model or built-in model providers.

The plugin adds a per-session switch, an in-composer model picker, persistent OpenCode sessions keyed by lane, automatic summary handoff when a context budget is reached, and native DSH Background Jobs reporting. It is zero-runtime-dependency ESM JavaScript and ships no credentials, API keys, or quota.

**Recent highlights:** per-task routing across visible models; a red forced-delegation session switch; an expandable Background Jobs card with a live five-category Token usage composition ring chart, legend and total, smooth entrance/update motion, and reduced-motion support; plus hardened worker FIFO recovery, post-failure session adoption, disposal cleanup, and `/opencode doctor` Token telemetry.

### Features

- **Per-session switch.** The `OpenCode 开/关` control on the right side of the composer governs only `opencode_run` and `delegate_to_opencode` for that conversation. Turning it off removes both tools from the Agent's visible tool set, blocks new calls before any subprocess starts, and aborts the Agent's running CLI calls plus calls queued on their lanes. Other conversations keep their own state. Re-enabling keeps the worker mapping. The `▾` secondary menu exposes the same switch at its top.
- **Forced delegation (per session).** When the main switch is on, the `▾` submenu shows a red **强制委派** switch; turning the main switch off hides and clears it, and it starts off again when OpenCode is re-enabled. While on, only that Agent receives a scoped `opencode_run` override and stronger guidance: whenever the user request contains **two or more synchronizable steps** (actionable steps that can proceed concurrently or independently in the same wave without waiting for one another), the model must start delegating in that turn (at least one `opencode_run`; separate workstreams should go out in the same assistant message, one per distinct lane), rather than doing those steps itself first, answering directly, or asking whether to delegate. A single step, pure questions, or strictly sequential steps keep the normal conditional policy; an explicit user request not to delegate overrides the mode. The model interprets and follows this rule; the Host does not parse user semantics or enforce it at runtime.
- **Two delegation entry points sharing one state and terminal outcome.**
  - `opencode_run` is the foreground tool for tasks that need a result. Its parameters are `lane`, `prompt`, `model`, `cwd`, `timeoutMs`, and `maxOutputBytes`. When two or more models are visible in the session, `model` is required and limited to currently visible models; with only one visible model it is optional and falls back to the active model. Tool callers cannot change the switch, visible set, or active model.
  - `delegate_to_opencode` is an external one-shot provider registered with the DSH subagent manager for asynchronous background work and delivery. Its lane is derived from the normalized `description`; it still uses the active model and shares the switch, worker pool, task table, and terminal object with the foreground tool.
- **Per-task routing across visible models.** The `model` enum comes from the session's visible set. Each call writes its chosen model into argv, the worker key, job label, and its own CLI process without changing the active model. Tool descriptions and guidance list the visible models (label and id) and require the main model to choose deliberately by task difficulty, capability, and cost/latency: simple, mechanical, or trivial work should go to a lighter/cheaper capable model instead of defaulting to the strongest or most expensive one just because it is active. If every delegated task is complex and only one visible model can handle it, all those tasks use that one capable model—but each independent task/workstream still gets its own `opencode_run` call and distinct lane so multiple CLI subprocesses run, never one worker doing everything serially. With only one visible model, it falls back to that/active model.
- **Conditional delegation policy.** Enabling the switch grants permission to delegate when the task qualifies; it does not require delegation. Tool descriptions and DSH tool guidance tell the main model to delegate directly only for substantive tasks where the briefing, waiting, and review cost is worthwhile and the deliverables and acceptance criteria are independently verifiable. Short questions, judgment calls, tasks that require the main model's own assessment, and tasks where the user asked the main model to handle them stay in the main model. Only genuinely independent qualifying work is parallelized, each on its own lane; a single lane is normal. After a worker returns, the main model verifies key claims, changes, and tests before integrating them, and after a failure reads the terminal diagnostic before deciding whether a retry or scope change is likely to help. This is guidance injected into model context, not Host-enforced routing or semantic auditing.
- **Model discovery and two-level selection.** Activation runs `opencode models` within a bounded timeout to collect model IDs and mark whether explicitly configured models are available; it sends no prompt and makes no model call. Explicit `models` form the initial visible set. With `includeDiscovered:true`, other local models enter the full catalog but remain hidden until checked in `▾ → 显示设置`. Users can toggle individual models, show all available models, or restore defaults. The active model is locked into the visible set until another model is selected. Unavailable models cannot be newly shown or selected. If the active model is unavailable, the UI warns and `/opencode doctor` reports details. **Discovery failure is no longer silent:** the menu shows the error and a retry button, while the Host performs two bounded background retries after 2s and 5s; `/opencode refresh` reruns discovery on demand. Refreshing appends new models without duplicates and keeps models that disappeared from the local CLI, marked unavailable. Toggling choices in visibility settings shows a ✓ checkmark, keeps the menu open, preserves the current page and scroll position, and supports repeated multi-select; the main picker still uses single-select radio dots for the active model. Model selection changes only the OpenCode CLI model, never the DSH main model.
- **Delegation quality and recovery.** Tool guidance treats an acknowledgment-only reply, a request to restate the task, or a review without the required edits as incomplete: do not accept it and do not keep prompting the same persistent lane; retry once in a fresh lane with a shorter declarative brief naming the first action, allowed files, deliverable, and exact verification command. Budget `timeoutMs` by task size—`60000–180000` for short checks, `600000–1200000` for focused implementation, or omit/`0` for genuinely long work; do not apply one short timeout to broad exploration. If a call fails before an OpenCode session exists (spawn failure, or an early nonzero exit with no sessionId and no events), retry once on a fresh lane with the same task. After a timeout, narrow/split the scope or raise `timeoutMs` rather than retrying identically. Route complex implementation or research to a capable visible model; only simple mechanical work should use the lighter model.
- **Persistent workers keyed by lane.** `WorkerPool` keys a worker by Agent + `lane` + `cwd` + `model`. Later calls with the same key resume the same OpenCode session. Each `opencode run` process still exits after its single call; persistence lives in the OpenCode background service. The worker mapping is held in Host memory for the current Host lifetime only; see **In-memory state and restart boundary** for restart and Agent-disposal behavior. New sessions use `--title` and `--archived` so they do not pollute the normal session list; resumed calls use `--session <id>`. Lanes are normalized to lowercase, whitespace-to-hyphen slugs of at most 64 characters.
- **FIFO per lane, parallel across lanes.** Calls on the same worker run serially in FIFO order, and a later call starts only after the previous one settles. Different lanes may run concurrently. `opencode_run` declares concurrency safety and is scheduled in parallel by DSH; the worker layer prevents overlap within a lane. An empty `cwd` uses the current Agent session directory; relative paths resolve against it.
- **Context budget and automatic handoff.** Context usage is approximated from the last `step_finish.tokens` in the OpenCode JSON stream as `input + cache.read + cache.write + output + reasoning`. Reaching `rotateAtTokens` (or a per-model override in `rotateAtTokensByModel`) marks the worker as rotation-pending. On that lane's next task, the old worker is first asked for a compact handoff summary, then the plugin opens a new archived session with the summary injected into its first task. The handoff call is bounded by `handoffTimeoutMs`; on failure, timeout, or empty text, a bounded mechanical summary built from up to the last four task/result turns is used instead. Old sessions remain in OpenCode and are not deleted automatically.
- **Native DSH Background Jobs.** Before starting a CLI process, each real delegation registers a job through DSH `ctx.jobs`; if registration fails, no hidden process is started. Progress phases are updated while running, and settlement writes the same terminal outcome used by the foreground path: `completed`, `failed`, or `killed`. DSH Background Jobs, `job_list`, and `job_output` show live state, final output, and failure diagnostics. Results already collected by a foreground call are not announced again by the built-in job tools.
- **Token-composition chart in the expanded job card.** `client.js` replaces the keyed slot `conversation.session.panel.activity.item.content` / `background-jobs` at lower priority through the public slot API. Terminal-style delegation output and 复制 sit above a full-width Token strip; the strip pairs an OpenCode-equivalent five-category **Token usage composition ring chart**: 104px canvas, 38px radius, 18px stroke, solid flat colors with no gradients/shadows—input `#3b82f6`, output `#22c55e`, reasoning `#a855f7`, cache read `#14b8a6`, cache write `#f59e0b`. On expand, all five arcs grow from zero to their targets at their own starting positions (not one continuous sweep from 12 o'clock), with a 260ms opacity fade-in; each expand/mount replays the entrance. When usage changes on the same card while running or afterward, the ring stays entered and its `stroke-dasharray`/`stroke-dashoffset` transition smoothly to the new proportions over 680ms `cubic-bezier(0.22,1,0.36,1)` (plus a 260ms opacity transition); displayed numbers and target arcs update immediately when the transition starts. The reduced-motion preference is read through `matchMedia` and subscribed via `change`: when enabled, the ring is complete on the first frame, schedules no `requestAnimationFrame`, uses `transition: none`, and the menu caret rotation also skips its transition; toggling the OS setting while mounted updates existing components immediately. The full 总 Token count sits beside the ring with a colored legend and compact values, wrapping beneath it when the panel is narrow. The Host sums all five categories across every `step_finish.tokens` in the task (including automatic handoff-summary calls): while running it reads accumulated stdout about every 100ms, throttles live updates to 200ms, updates progress and republishes the `/opencode` descriptor `ju` map (latest 32 jobs), and the client re-reads on progress/status changes, so cumulative Token growth and transitions are visible while the job runs; settlement republishes the final values. Missing data shows 暂无 Token 明细 with backoff retries; jobs older than the latest 32 or with unparsed usage keep the placeholder; non-opencode jobs keep the terminal-style card without a chart.
- **Timeout and cancellation.** `timeoutMs` defaults to `0`, which creates no plugin timer; a task may run until it exits naturally and is still aborted by caller cancellation, turning the conversation switch off, Agent disposal, plugin unload, or Host exit. Only an explicit positive value starts a deadline, with no extra hard limit beyond Node's single-timer technical ceiling (`2147483647` ms). `handoffTimeoutMs` bounds only the automatic handoff summary. `maxOutputBytes` truncates retained and returned output only; it never kills a process for producing too much output.
- **Explicit terminal outcomes and diagnostics.** `timeout`, `cancel`, `nonzero`, `signal`, `spawn`, and `empty` map to defined job states and structured foreground results. Failures throw `OpenCodeDelegationError` and are marked as tool errors by DSH. A normal exit 0 with no assistant text is classified as `empty`, not as failure or timeout, and returns an explicit message. Diagnostics include failure kind, lane, job ID, model, effective timeout, whether the CLI started, total and CLI elapsed time, exit code or signal, session ID, partial assistant text, stderr tail, and round/tool-call statistics. Raw reasoning and raw tool output never enter the main model's result.

### Slash commands

| Command | Purpose |
| --- | --- |
| `/opencode on\|off\|status\|toggle` | Read or change the current conversation's switch |
| `/opencode force [on\|off\|toggle\|status]` | Read or change the current conversation's forced-delegation mode; it can be enabled only while OpenCode is on, and turning the main switch off clears it |
| `/opencode model [<id>]` | Show or change the current OpenCode model; accepts only currently visible and available models |
| `/opencode show <id>` / `/opencode hide <id>` | Add or remove a model from the current conversation's visible set; the active model stays locked in |
| `/opencode visible [all\|default\|reset\|<id> …]` | Replace or reset the visible set in bulk; batch changes preserve the active model |
| `/opencode shown` | List the current visible set |
| `/opencode refresh` | Rerun `opencode models` to refresh the full catalog, availability, and UI state (`discoverModels:false` reports that discovery is disabled) |
| `/opencode doctor` | Report CLI version/path, model discovery, visible and unavailable models, timeout, output limit, worker budgets, handoff settings, and the in-memory/restart boundary |

The model cannot change the switch, visible set, or active model through tool arguments.

### How it is implemented

| Module | Responsibility |
| --- | --- |
| `index.js` | Host plugin entry (a functional Cordis plugin). Owns per-Agent state, scoped tools, the external provider, human commands, guards, task table, `WorkerPool`, and the latest 32 job token totals; registers DSH jobs, finalizes outcomes, republishes descriptors, and cleans up. |
| `workers.js` | Protocol and scheduling module: `WorkerPool`, NDJSON event parsing, context-usage estimation, cross-step `usageTotals` aggregation, lane normalization, and handoff/mechanical-summary builders. |
| `cli.js` | CLI launcher adapter: `normalizeTimeoutMs`, `buildCliArgv`, `startCli`, and `runUtility`. It never uses a shell and resolves the executable through DSH `ctx.subprocess`, inheriting process-tree cancellation. |
| `client.js` | Browser module factory that depends only on React supplied by module-loader. Registers the `conversation.input.right` button/menu and shadows the expanded `background-jobs` content card to add the Token chart; reads/writes through DSH commands. |
| `cordis.patch.yml` | DSH bundle patch with the `opencode-cli` row and the `opencode-subagent-tool` row that registers `delegate_to_opencode` for the external provider. |
| `locale/`, `icon.svg`, `docs/`, `CHANGELOG.md` | Localized plugin metadata, icon, design documentation, and change log. |
| `test/` | Node built-in test-runner regressions for Host logic, real subprocess timeouts, and Client compatibility, plus a controlled CLI stand-in under `test/fixtures/`. |

#### Call flow

1. **State initialization and synchronization.** On activation each live Agent starts with `{ enabled:true, model:<config.model>, visible:<explicit models> }`. Switch, model, and visible-set changes produce an effective command descriptor: the default state uses global `/opencode`; a non-default state registers a same-name scoped shadow whose `definitionId` carries the versioned prefix `@local/dsh-opencode-cli/state/v2.` and a base64url-encoded state payload. The client reads `commands.list` and decodes `{ enabled, model, visible, catalog }`. Pure reads do not write session logs; user actions go through DSH's human-command channel and record `command/run` and `command/done`. State transitions and command updates for one Agent are serialized and roll back where possible.
2. **Switch and permission boundary.** The Host hides tools while disabled with `agent.ctx.get('tools').restrict({ deny:[…] })` and re-checks both `opencode_run` and external-provider `start()` through `ctx.tools.guard`. Tasks bind an `AbortController` to the Agent scope; Agent disposal or plugin unload cancels tasks and waits for subprocess exit.
3. **Task registration.** `startTask` creates a task record tied to the caller's cancel signal and records start/end times, lane, model, effective timeout, and started flag. Before any CLI launch, `ctx.jobs.start({ kind:'opencode', owner:agent.id, … })` registers the job and progress updates; registration failure rejects the call without spawning anything.
4. **Scheduling and rotation.** `runWorkerTask` runs inside the worker's FIFO turn. If the worker is rotation-pending, it first asks the old worker for a handoff summary (or builds the mechanical fallback), increments the generation, clears `sessionId` and `contextTokens`, and creates an archived session. Otherwise it resumes the stored session ID or creates the first session.
5. **CLI execution.** `startCli` always uses `run --format json` and launches `command` through DSH's subprocess service. The prompt is passed as a separate argv entry, never through a shell. Cancellation or a finite timeout terminates the process tree, while the result retains `started`, `startedAt`, `finishedAt`, `elapsedMs`, `cliElapsedMs`, `exitCode`, `signal`, `timedOut`, `truncated`, `stdout`, and `stderr`.
6. **Event parsing and usage.** `parseOpenCodeEvents` parses NDJSON line by line. Only `type:'text'` content is concatenated into the model-visible answer. It extracts `sessionID`, counts `step_start` and `step_finish`, tool calls deduplicated by callID with names and status, text/reasoning events, and the last activity time. The final `step_finish.tokens` input, cache, output, and reasoning totals update the worker's context estimate, and all measured steps accumulate into `usageTotals`. Raw reasoning and raw tool content contribute to statistics only.
7. **Unified settlement and Token publication.** When `onStdout` is provided, `cli.js` reads accumulated stdout about every 100ms; `runWorkerTask` parses live `step_finish.tokens`, and the Host throttles cumulative updates to 200ms, updates progress, records them in the latest-32 job Token map, and republishes global and scoped `/opencode` descriptors while the job runs so the card can transition live. `finalizeTask` builds one immutable `terminal` shared by the background job's status/detail/exitCode and output ring, the `opencode_run` return value or error, and the provider's completed/error/aborted result; settlement records and republishes the final Token values. Descriptor publication failure never changes the task terminal state. Any non-success terminal throws a structured diagnostic to the foreground tool; a normal empty result returns an explicit message; the job maps to `completed`, `failed`, or `killed`. Internal settlement collection marks the result as consumed to prevent duplicate job notifications.

#### Client state bridge

`client.js` statically injects only stable `slots` and `remote` services. It resolves the commands service at call time in the order `remote:commands` (DSH 0.4+ colon key) → `remote.commands` (0.3 dot key) → `ctx.remote.commands`, tolerating delayed service readiness. The secondary menu uses a native `<dialog>.show()` to enter the top layer so the composer's overflow cannot clip it; outside click, Escape, resize, and scroll close it. Visibility checkboxes use `role="checkbox"` and `aria-checked`, while red **强制委派** uses `role="switch"` and `aria-checked`; its state is restored from the optional `f` field (`0/1`) in the `/opencode` descriptor payload. After each action the client re-reads authoritative Host state and renders failures in the dialog's `role="alert"` region. Because DSH does not expose a third-party dynamic Remote namespace, the plugin reuses the public commands descriptor channel instead of mounting a private Remote contribution. Upgrades should regression-test `commands.list` and `definitionId` behavior.

#### Scoped implementation of forced delegation

Forced delegation is stored in each live Agent's session state and defaults to off. `commitState` normalizes it to `false` unless `enabled` is true, and turning the main switch off clears it. Every enabled non-default Agent gets a scoped `opencode_run` override in its own `agent.ctx.get('tools')` scope: its `model` enum/required rule, visible-model list, and guidance are rebuilt from current `visible`; forced mode uses the dedicated section `tool:opencode_run:force`, while normal mode shares the ordinary section name. Only `visible` or `forceDelegate` changes rebuild the registration; active-model-only changes keep the same override object. The nearer-scope-shadowing rule makes each Agent see only its own definition. Registrations are disposed on forced-mode off, OpenCode disable, Agent disposal, or plugin unload. Because forced mode is a non-default state, it also registers a scoped `/opencode` descriptor—even when model and visible set are still defaults—with **强制委派** in its description. This mechanism changes the strong rule given to the model; it is not Host-side semantic classification or a runtime hard block.

#### Expanded job card and Token chart

DSH 0.4 renders expanded background-job content through keyed slot `conversation.session.panel.activity.item.content` with key `background-jobs` at default priority 0. The plugin dynamically injects the client `jobs` service (with `ctx.get('jobs')` fallback only when `ctx.inject` is absent), registers the same slot/key at priority `-1`, and draws its own terminal-style card for all background jobs so the shadow remains safe for non-opencode tasks. For `kind:'opencode'`, it reads the optional `ju` map from the `/opencode` descriptor (jobId → `[input, output, reasoning, cacheRead, cacheWrite, total, steps]`), re-reads on mount, job status changes, and live progress changes, and briefly retries placeholder reads. The card stacks output above a full-width Token strip whose start is a Token usage composition ring chart: 104px viewBox, radius 38px, 18px stroke width, flat `butt` caps, and five proportional arcs in the category colors, with the total and legend beside it and wrapping when the panel is narrow. On expand, each segment grows from zero at its own start (replayed on each expand), with a 260ms fade-in; live or later usage updates keep the ring entered and smoothly transition `stroke-dasharray`/`stroke-dashoffset` (680ms) plus opacity (260ms) to new proportions. Reduced-motion is subscribed at runtime: it skips rAF and transitions, reveals the full ring on the first frame, and also disables the menu caret transition. No data shows a muted placeholder. Token totals are aggregated on the Host per task across all measured steps and handoff calls, published live during execution (about 100ms stdout reads, 200ms publish throttle) and again at settlement, bounded to the latest 32 jobs. Host token totals do not depend on the DSH `JobView`, which has no token fields.

#### Multi-version compatibility

- **Contract range.** `engines.dsh` is `^0.3.0-rc.5 || ^0.4.0-rc.2`: the verified 0.3 and 0.4 contract lines plus their later patch/prerelease releases. A future breaking line is rejected by the DSH loader until explicitly adapted and verified.
- **Host capability probing.** Before activation, `missingHostCapabilities(ctx)` checks the actual methods used from `tools`, `commands`, `subprocess`, `subagents`, `jobs`, and `workingDirectory`. Missing capabilities are named directly instead of scattering version checks through business logic.
- **Client dual-key resolution.** Only `slots` and `remote` are statically injected; the commands service resolves colon keys, dot keys, and the fallback path at call time.
- **Upgrade gate.** Each DSH upgrade requires checking upgrade notes, running the full test suite and `npm pack --dry-run`, reloading in an isolated profile, and smoke-testing a real delegation before widening the declared range.

#### Relationship to built-in DSH subagents

| | Built-in DSH subagents / Agent Teams | This plugin |
| --- | --- | --- |
| Executor | In-process sub-Agent using DSH model routing and tools | Independent local `opencode run` process using OpenCode's own models and authentication |
| Context | Provider-dependent, may inherit history; teams share a board and team state | Does not inherit DSH conversation or tool history; reuses a persistent OpenCode session per Agent + lane + cwd + model and rotates it at a budget |
| Collaboration | `send_message`, task claiming, member-to-member work | Not on the DSH task board; a lane resumes automatically, different lanes run in parallel; the background provider is one-shot with `inheritsParentContext:false` |
| Model selection | DSH main/subagent model settings | Composer `▾` menu, affecting only the OpenCode CLI |
| Switch scope | DSH presets and collaboration settings | Current Agent's `opencode_run` and `delegate_to_opencode` |

### Installation

**Prerequisites**

1. A DSH version satisfying `^0.3.0-rc.5 || ^0.4.0-rc.2`.
2. OpenCode CLI installed (verified with `2.6.7`) and resolvable by the **DSH Host process's PATH** as `opencode --version`. A GUI-launched PATH can differ from an interactive shell; set `command` to an absolute path if needed.
3. OpenCode authentication and provider configuration completed so `opencode models` lists the desired models and `opencode run --model <id>` works. The plugin ships no OpenCode account, API key, or quota.

**Option 1: install directly from GitHub**

- DSH Desktop: open **Plugins → Add plugin**, enter `github:TKMYM/dsh-opencode-cli`, install, enable it, then refresh or start a new conversation. This follows the latest commit on the default branch; use a market entry pinned to a full commit when reproducibility is required.
- Web/CLI: run the command below, then restart DSH for that profile.

  ```sh
  dsh plugin --profile web add github:TKMYM/dsh-opencode-cli
  ```

**Option 2: install through a plugin index**

The repository ships a DSH plugin-index format 1 document at `docs/market/index.json` (with icon and a pinned Git commit). Host it on an HTTPS static origin, for example the `/docs` directory through GitHub Pages. Then enable **Custom plugin indexes** under **Plugins → Experimental plugins**, open **Discover → Add index source**, enter the deployed index URL, and search for `OpenCode CLI bridge`. Use the actual deployed index URL.

**First-run configuration**

- The bundled default models come from an `opencode-go` example catalog; another account may expose a different list. Run `opencode models` first. If the defaults are unavailable, edit `model` / `models` in `cordis.patch.yml`, or keep `includeDiscovered:true` and check locally available models in `▾ → 显示设置`.
- For newly added models whose context window is notably below 1,000,000 tokens, add a budget of roughly 40% of the window to `rotateAtTokensByModel`.
- Run `/opencode doctor` after installation to verify the CLI, discovered models, visible set, timeout, and budgets. The plugin UI still loads when OpenCode CLI is not ready; the first call returns an actionable error.

### Configuration (`opencode-cli` row in `cordis.patch.yml`)

| Key | Default | Meaning |
| --- | --- | --- |
| `command` | `opencode` | OpenCode CLI name or absolute path, resolved by the DSH Host process PATH; on Windows, if early failures occur before a session exists, point directly at the absolute `opencode-cli.exe` path to bypass the `.cmd` shim |
| `providerName` | `opencode` | External provider name used by the `opencode-subagent-tool` row to register `delegate_to_opencode` |
| `model` | `opencode-go/deepseek-v4.1-flash` | Default OpenCode CLI model for new sessions |
| `models` | Four `{ id, label }` entries | Initial visible set and menu labels; bundled examples are the `opencode-go/` models `deepseek-v4.1-flash`, `deepseek-v4.1-flash-fast`, `kimi-k3.1-pro`, and `glm-5.4` |
| `cwd` | `''` | Working directory passed to the CLI; empty uses the current Agent session directory, and relative paths resolve from it |
| `discoverModels` | `true` | Run `opencode models` on activation to populate the catalog and validate explicit models; bounded background retries after 2s and 5s, with on-demand `/opencode refresh` |
| `discoveryTimeoutMs` | `8000` | Startup probe timeout, 500–20000 ms; does not bound ordinary tasks |
| `includeDiscovered` | Code `false`; bundled `true` | Add locally discovered, non-explicit models to the catalog without showing them until checked |
| `timeoutMs` | `0` | Ordinary task timeout; `0` creates no timer, positive values enable a deadline up to the `2147483647` ms technical ceiling |
| `rotateAtTokens` | `400000` | Per-worker context budget when no model override applies |
| `rotateAtTokensByModel` | Code `{}`; bundled 10 entries | Per-model budget overrides; bundled values target roughly 40% of the example catalog's smaller windows; invalid or non-positive values fall back to the global budget |
| `handoffTimeoutMs` | `60000` | Timeout for the summary-generation CLI call, independent of task timeouts |
| `maxOutputBytes` | `12000` | Retained/returned output limit, 1024–64000; longer output is truncated, never killed |

### Compatibility, validation, and known boundaries

- **Verified scope.** Windows DSH Desktop `0.3.0-rc.5` and `0.4.0-rc.2` with OpenCode CLI `2.6.7`. Linux, macOS, and other versions have not been verified on real machines. Persistent workers depend on the `run --format json` events, `--session` resume behavior, and `--archived` creation behavior verified with OpenCode `2.6.7`; CLI event format changes require re-adaptation.
- **Cost boundary.** The plugin does not measure cost or enforce OpenCode quota. It primarily reduces main-model tokens and context occupancy. Extra executors, long-lived lane context, and handoff summaries usually increase total tokens and requests, so it does not guarantee lower total cost.
- **In-memory state and restart boundary.** Switch, model, visible set, lane-to-session mapping, context counters, and pending handoff summaries live in Host memory and are not persisted across processes. A DSH restart, plugin reload, or Agent disposal resets them to the enabled default, configured default model, and initial visible set. The next call on the same lane creates a new archived session instead of resuming the previous one. Earlier archived sessions remain in OpenCode, but the plugin no longer references them and never deletes them automatically. DSH job history is also in-process.
  - This version provides no discovery or bulk-cleanup entry point for orphaned archived sessions. OpenCode 2.6.7's `opencode session delete <sessionID>` can delete a session that is confirmed no longer needed, including its child sessions. In that version, `opencode session list` is documented as listing top-level sessions in the current project and is not documented to include archived sessions, so it cannot be relied on to enumerate every orphan. `/opencode doctor` reports this boundary.
- **Routing is a soft policy.** Delegation eligibility, parallel splitting, and verification instructions reach the main model through tool descriptions and guidance. The plugin does not audit semantics or enforce delegation eligibility in the Host; persona/preset rules can add higher priority.
- **Concurrent writes.** Lanes run in parallel without file locks, worktree isolation, or conflict merging. Concurrent writes to one repository can conflict; use read-only splits or independent directories/worktrees.
- **Models and providers.** Availability, authentication, quota, pricing, and network access belong to the target machine's OpenCode configuration. Invalid models are rejected during selection, configuration validation, or CLI execution.
- **Other limits.** Button and menu labels are currently Chinese. No DSH Config schema is declared; configuration is defensively normalized in code. The `delegate_to_opencode` lane is normalized from `description`; similar but non-identical descriptions do not merge into one worker.

### Development and tests

**Version naming.** The display prefix stays `v1.1.0-beta`; the suffix is `<YY>.<MM>.<DD>-<N>` using the local calendar date (two-digit year, month, and day) and `N` for the revision number within that day. One feedback round or release counts as one revision, not each edited file or commit. The fifth revision on 2026-12-30 is `v1.1.0-beta.26.12.30-5`; another revision that day becomes `26.12.30-6`, and the next calendar day resets to `-1` (for example `v1.1.0-beta.26.12.31-1`) even in the same conversation window. `package.json` stores the SemVer string without `v`. Run `npm run version:next` to compute the next version from `package.json` and the local clock; it prints the result without editing files.

```powershell
npm run version:next
npm test
# or individually
node test/host.test.mjs
node test/process-timeout.test.mjs
node test/client.test.mjs
node test/client-ui.test.mjs
node test/version.test.mjs
npm pack --dry-run
```

Tests cover state isolation, per-task model routing across visible models, scoped override rebuilding and isolation, task token aggregation and descriptor `ju`, switch blocking and cancellation, persistent lanes and FIFO ordering, context budgets and handoff fallback, DSH job registration and terminal states, timeouts and real subprocess termination, empty output, non-zero exits, signals, spawn failures, Client key compatibility, menu persistence, scroll restoration, forced-delegation red UI, the expanded background-job shadow slot and animated Token chart, and date-based version increments with same-day rollover and next-day/month/year resets. CI runs syntax checks, all tests, and package checks on Ubuntu and Windows.

- Architecture, configuration semantics, and validation records: [docs/DETAIL.md](docs/DETAIL.md)
- Change history: [CHANGELOG.md](CHANGELOG.md)
- Release checks: [docs/RELEASE.md](docs/RELEASE.md)
- Distribution and listing notes: [docs/DISTRIBUTION.md](docs/DISTRIBUTION.md)

### License

[MIT](LICENSE)
