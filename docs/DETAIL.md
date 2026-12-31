# OpenCode CLI bridge

把 **本机 OpenCode CLI** 作为 DSH 主模型可按条件委派的外部执行子进程池。设计目标是在开关开启时，让主模型只把足够实质、值得撰写任务书/等待/复核且交付物与验收标准可独立验证的独立工作，直接交给 OpenCode 的另一模型/账号；其余工作（尤其是短问题与需要主模型判断的事项）由主模型直接完成。它是外部模型桥接与持久 worker 调度插件，不改写 DSH 内置子代理/Agent Teams 及其它工具的注册。

## 两层模型选择：显示设置即允许集合（2026-12-31，版本 26.12.31-4）

旧实现把界面模型单选写入 `state.model`，但 `opencode_run` 的 `model` 枚举与后端校验使用 `state.visible`；`visible` 默认包含配置的四个模型，因此只选 1214 时主模型仍可传 Kimi/GLM。`26.12.31-3` 曾引入 `multiModel` 与“允许主模型在指定模型中选择”按钮，把两层关系变成三层；`26.12.31-4` 已移除该按钮与 `multiModel`/`/opencode route`/`r` 字段，恢复两层语义：

- 第一层“显示设置”勾选的模型就是主模型可委派的允许集合；新会话默认只勾选默认模型（本机即 1214），因此调用菜单只展示 1214、允许集合仅 1214。
- 第二层调用菜单只展示已勾选模型，单选当前调用模型；勾选更多模型即扩大允许集合，取消勾选即收窄，当前调用模型保留在菜单中。

`effectiveAllowedModels(state)` 直接返回目录内有效的 `state.visible`；`opencode_run` 的 schema enum 等于允许集合，集合有 2 项及以上时 `model` 必填，仅 1 项时可选并回退该模型；其他模型在创建 job、查找 worker、启动 CLI 前拒绝。`delegate_to_opencode` 无 `model` 参数，通过 `resolveProviderModel` 使用当前模型并校验其在允许集合内且可用。`commitState` 在允许集合或强制委派变化时重建 scoped `opencode_run`；`execute` 读取实时状态，旧 schema 不能放行；`assertQueuedModelAllowed` 在 worker FIFO 真正启动前复核允许集合，不匹配的排队任务失败且不启动 CLI，已启动任务不自动终止。

## 设计目标与成本边界

- **省的是主模型消耗，不是总消耗。** 外派会增加执行者数量；并行越多，总请求与总 token 通常越高。同 lane 续接会话时，后续调用会携带此前上下文，OpenCode 输入 token 往往随轮次上升；上下文轮换时的模型摘要还要一次额外 OpenCode 调用。本插件不统计费用、不控制 OpenCode 额度，也不保证 OpenCode 模型比主模型便宜。
- **主模型仍有外派与回传成本。** 主模型要写当前任务的说明、承担每次请求的工具说明/外派规则开销，并阅读最终文本。它无需重复搬运同 lane 前情，但依赖当前 DSH 对话隐含信息且不能简洁写成交接的任务仍应留在主模型。
- **适合外派的是可压缩结果的工作。** 例如足够实质的小范围排查、重复验证、日志/资料筛查、大范围探索、互相独立的修改；并且交付物与验收标准能独立验证、写任务书/等待/复核的开销值得。短问题与快速查询、需求与架构决策、安全关键判断、需要主模型自身判断的事项以及最终整合和用户答复应留在主模型。
- **按条件委派，开关开启只是许可；主模型保留判断与核验。** 插件通过工具描述与 DSH tool guidance 告知主模型：仅当任务足够实质（撰写任务书、等待与复核的开销值得）且交付物和验收标准可独立验证时，才可直接委派而无需询问；否则由主模型直接处理，尤其是短问题、快速查询/小修改和需要主模型判断/设计/安全评估的事项。用户明确要求主模型自身判断或不委派时覆盖委派许可。只有真正独立且合格的 workstream 才并行：有多个可同消息各发一个不同 lane 的 `opencode_run`，只有一个合格任务就只派一个，不人为拆分或追求最大扇出。worker 返回后主模型核验关键结论、改动和测试，再整合答复。失败恢复按比例：读终态诊断后，仅在重试/续接/改范围可能有用时重试，否则主模型直接接手，无强制重试或必须证明 worker 无能力的规则。规则仍靠主模型遵循，插件不做语义审计。

## 与 DSH 默认协作模式的差异

| | DSH 内置子代理 / Agent Teams | 本插件 |
|---|---|---|
| 执行体 | DSH 进程内的子 Agent，使用 DSH 的模型路由与工具 | 本机独立的 `opencode run` 进程，使用 OpenCode 自己的模型与认证 |
| 上下文 | 取决于 provider，可继承历史；Agent Teams 共享任务板与团队状态 | 不继承 DSH 主对话/工具历史；但按 Agent + lane + cwd + model 持久复用同一 OpenCode session，上下文达到预算后自动交接并新开 session |
| 续聊/协作 | 支持 `send_message`、任务认领、成员间协作 | 不加入 DSH 任务板；同一 lane 的后续调用自动续聊，旧上下文由自动摘要接力；不同 lane 可并行 |
| 模型选择 | DSH 主模型/子代理模型设置 | 输入栏 OpenCode 次级菜单；只影响 OpenCode CLI，不切换 DSH 主模型 |
| 开关 | DSH 自己的预设/协作设置 | OpenCode 按钮只控制当前会话的 `opencode_run` 与 `delegate_to_opencode` |

`delegate_to_opencode` 仍是注册给 DSH subagent 管理器的 **external one-shot provider**（`inheritsParentContext:false`，DSH 侧无 send_message 续聊/团队能力）；名称与界面均明确标注 OpenCode/外部。它的一次激活只启动一次任务，但其后端映射到插件持久 worker：规范化后的 request.label（来自主模型填写的 description）作为 lane，同描述可跨激活复用 OpenCode 会话。需要 DSH 内部分工时继续使用默认协作工具；满足委派条件且需要前台结果时用 `opencode_run`，需要后台通知且主模型继续工作时用 `delegate_to_opencode`。

## 输入栏控件与斜杠命令

- `OpenCode 开` / `OpenCode 关`：主按钮，只控制当前会话的 `opencode_run` 与 `delegate_to_opencode`。关闭后两项立即从该 Agent 的可见工具集消失；guard、`opencode_run.execute` 与 external provider `start()` 会再次校验开关并拦截新调用，同时中止该 Agent 已启动的 CLI 进程与仍在同 lane FIFO 排队的调用。worker→session 映射仍保留，同一 Host 生命周期内重新开启后同 lane 可继续使用（若旧调用被中止时已拿到 session id；跨重启/Agent 销毁不保留，见下文内存状态）。其他 Agent 不受影响。
- 右侧 `▾`：打开次级菜单。顶部是同一开关；主开关开启时下方显示红色“强制委派”开关，关闭主开关会隐藏并清除它。主视图只列出当前会话已勾选显示的 CLI 模型，单选并显示名称与 id。选择只改变 OpenCode CLI 的模型，不改变当前 DSH 主模型。
- **两级模型选择**：主视图右上“显示设置 N/M”进入显示集合管理页；该页列出完整模型目录，可逐项勾选/取消、显示全部可用、恢复默认显示，再点“← 返回模型选择”回到单选项。正在调用的模型被锁定并标为“当前调用”，要隐藏它必须先切到别的已显示模型。`/opencode model` 同样只接受当前显示且可用的模型。显示集合与当前模型不改变可用性探测结果；不可用模型不能新加入显示或调用。
- 菜单/按钮状态从 Host 按会话恢复：切换会话或刷新页面不会串状态。点击主按钮、菜单内开关、选模型或改变显示集合会通过 DSH 已有的人工命令通道记录 `command/run`、`command/done`；纯读取状态用 `commands.list`，不写会话日志。
- 启动时用最多 `discoveryTimeoutMs`（默认 15000ms）执行 `opencode models`，读取模型 id 并校验显式配置项。显式 `models`（以及其中缺失的默认 `model`）组成初始显示集合；`includeDiscovered:true` 时其余本机模型追加到目录但不自动显示，由用户按会话在显示设置勾选。本机目录为 43 项、默认显示 4 项。菜单中本机不存在的模型置灰并标记“本机不可用”，若当前选中模型不可用会显示红色警告；Host 拒绝选择不可用或未显示的模型。探测失败不会阻止插件启用，状态变为 `failed` 并保留错误文本；菜单显示失败原因与“重试模型发现”按钮，Host 在后台按 2s、5s 间隔做两次有限重试（定时器 `unref`，卸载/重载时清理并中止进行中的探测）。`/opencode refresh` 可随时手动重跑 `opencode models`；成功后更新目录与可用性，并重新发布全局默认及每个 live 非默认 Agent 的 `/opencode` descriptor（状态 payload 以 `ds`/`de`/`dn`/`di` 携带发现状态、错误、发现数量与 `includeDiscovered`）。刷新会去重追加新模型；从本机列表消失的模型保留在目录中并标记为不可用。
- 斜杠命令：`/opencode [on|off|status|toggle]`、`/opencode force [on|off|toggle|status]`（仅 OpenCode 开启时可开启强制委派；关闭主开关会同时清除）、`/opencode model <id>`、`/opencode model`（列出当前显示模型）、`/opencode show <id>`、`/opencode hide <id>`、`/opencode visible [all|default|reset|<id> …]`、`/opencode shown`、`/opencode refresh`（重新运行模型发现并刷新目录/可用性/界面状态；`discoverModels:false` 时返回错误提示）、`/opencode doctor`（探测 CLI 版本与路径、当前会话模型与强制委派、模型发现数量、目录/显示项数、不可用模型、超时、输出上限、worker 全局/按模型预算与 handoff 超时）。模型不能自行改开关、强制委派、显示集合或活动模型；`opencode_run` 的 `model` 参数只允许当前会话可见且可用的模型，并且不修改活动模型。

## 超时策略（重点）

旧版在插件内部把超时硬限制为 1000–600000 ms，到 600 秒必然 abort 并终止 CLI。现在是：

- 配置 `timeoutMs: 0`（默认）或工具参数 `timeoutMs: 0`/省略：**不创建任何超时 timer**。任务 CLI 可以运行超过 10 分钟，直到自然退出，或被显式取消、关闭当前会话的 OpenCode 开关、会话销毁、插件卸载、Host 退出而中止。插件把每次工具/provider 调用记录为一个任务（包括在 worker FIFO 中等待的时间），取消会同时中止排队等待与当前 CLI 子进程。自动交接摘要有独立的 `handoffTimeoutMs` 上限（默认 60000，正数；0/非法值回退默认）。
- 正数 `timeoutMs`：明确的用户/配置选择才启用定时器，不再有 600 秒上限。650000、700000 等原样使用；超过 Node 单定时器技术上限 `2147483647` ms（约 24.8 天）才按技术上限处理。
- `opencode_run` 的 schema 也不再声明 600000 maximum；`delegate_to_opencode` 使用同一个配置超时。
- DSH 的 `dsh-tool-call-timeout-policy` 只对定义了 `definition.timeoutMs` 的工具加外层 deadline；本工具未设置该字段。DSH 不会在 600 秒自动杀掉这个 CLI。前端等待超时转后台与插件自身的 AbortSignal 是两回事。
- `maxOutputBytes` 仍限制保留的输出长度（默认 12000，可配到 64000），只截断显示/回传，不因输出长而终止进程。
- **终态传播（硬约束）**：`cli.js` 的进程结果保留 `started`、`startedAt`、`childStartedAt`、`finishedAt`、`elapsedMs`、`cliElapsedMs`、`exitCode`、`signal`、`timedOut`、`truncated` 与已收集的 stdout/stderr；resolve/spawn/wait 抛错时也附加这些事实。`runWorkerTask` 在 raw 结果上附 `partialText`、解析后的 `activity` 和 `parsedErrors`。`finalizeTask(task)` 只生成一次不可变 `terminal`，后台 job、`opencode_run` 和 external provider 共用它。
  - `timeout`：`timedOut:true`（无论是否已有 text）或超时发生在 spawn 前；job `failed`，前台抛 `OpenCodeDelegationError(OPENCODE_TIMEOUT)`，`isError:true`，即使没有 text 也有带 `timeoutMs` 的诊断。
  - `cancel`：任务取消原因或调用方 abort；job `killed`，前台结构化错误 `OPENCODE_CANCELLED`，若已 spawn 则 `started:true`，排队中被取消则 `started:false`。
  - `nonzero` / `signal`：数值非零退出或 signal 终止；job `failed`，前台抛错，诊断带退出码和/或信号。
  - `spawn`：可执行文件解析失败、同步 spawn 抛错或启动阶段异常且 `started:false`；job `failed`，前台抛错并保留启动原因。
  - `empty`：进程正常 exit 0 且没有任何 assistant text；不是错误，job `completed`，前台 `isError:false`，但正文明确写“worker 正常结束，但最终输出为空（empty）”，绝不显示裸 `(no output)` 或伪装成超时。
- 失败诊断由 `terminal.diagnostic` 生成：失败类型、摘要、lane、jobId、模型、实际生效 `timeoutMs`、是否启动 CLI、总运行时长、退出码、signal、sessionId、截断标记、活动摘要（`step_start`/`step_finish` 数、按 callID 去重的工具调用计数/名称/状态、text/reasoning 事件数、最后活动时间与事件类型）、已有 partial assistant text、stderr 尾部及 worker error 事件。reasoning 和工具原始输出不进入主模型结果。`terminal.outputText` 是后台 job 输出环与前台展示共用的文本；`terminal.detail` 是内置 job 列表的短状态。

## 架构

- `cli.js`：纯 ESM 的 CLI 启动器。无可选依赖；`normalizeTimeoutMs`、`buildCliArgv`、`startCli`。不经过 shell，prompt 是独立 argv 数据；用 DSH `ctx.subprocess` 解析可执行文件、继承进程树取消，缺失 CLI 时返回带解决方法的错误。worker 调用固定 `run --format json`；续接已有 session 时传 `--session <id>`，新 session 传 `--title` 与 `--archived`。结果保留原始 `stdout`/`stderr` 供解析，`output` 仍为合并文本；有限超时 abort 后返回结构化 `timedOut:true`（包含启动与时长/信号事实），而不是直接吞成成功空文本。
- `workers.js`：纯 ESM 的 worker 调度/协议模块。`WorkerPool` 按 Agent 与 `[lane,cwd,model]` 维护 worker；每个 worker 保存 OpenCode sessionId、generation、最近 usage 估算的 contextTokens、rotationPending、handoff 摘要与最近 4 轮机械兜底摘要，并用 FIFO promise 链串行化同 lane 调用、允许不同 lane 并发。`parseOpenCodeEvents` 解析 NDJSON：只把 `type:'text'` 的拼接内容交给主模型，从事件提取 sessionID，取最后一个 `step_finish.tokens` 计算上下文估算（input+cache.read+cache.write+output+reasoning）；同时统计 `step_start`/`step_finish`、text/reasoning 事件、按 callID 去重的工具调用名称/状态与最后活动时间。reasoning/tool 原始内容只参与统计，不回传主模型。`buildHandoffPrompt` 要求旧 worker 只返回交接备忘录；`buildWorkerPrompt` 只在新 session 的首个任务前注入备忘录；`normalizeLane` 生成稳定小写 slug。
- `index.js`：唯一的 Host 插件（函数式 Cordis 插件，无类继承/装饰器/生成 codec）。初始化 `{ enabled:true, forceDelegate:false, model:<config.model>, visible:<显式 models> }`，非默认状态按 live Agent 存于内存。同时拥有工具、external provider、人工命令、guard、任务表、`WorkerPool`、最近 32 个 job 的 Token 统计与 DSH job 登记，保证它们读取同一份状态。每个 enabled 的非默认 Agent 在 `agent.ctx` 作用域注册同名 `opencode_run` 覆盖，其 `model` 枚举/必填规则与可见模型 guidance 按状态生成；关闭、Agent 销毁或插件卸载时释放。每个调用由 `startTask` 建立内部 AbortController 并关联调用方 signal，记录开始/结束时间、lane、模型、有效 timeoutMs、已启动标志、累计 Token 和最后一次 raw/parsed 结果；`runWorkerTask` 在 worker FIFO 的轮次内按需轮换、续接/新建 session、解析 JSON、更新 usage，并将结果裁剪为有界文本。工具入口和 provider `start()` 在启动 CLI 前检查开关；关闭开关、Agent 销毁或插件卸载取消对应任务并等待退出。`finalizeTask` 统一判定成功/空输出/超时/取消/非零/信号/启动失败并生成前后台共用终态：`opencode_run` 对任何非成功终态抛 `OpenCodeDelegationError`（DSH 记 `isError:true`），正常空输出返回明确说明；external provider 的成功/空输出/失败也映射为 `completed`/`error`/`aborted` 并携带同一诊断。
- **DSH 原生任务投影**：`launchDelegatedJob` 在真正启动 CLI 前用 `ctx.jobs.start({kind:'opencode', owner:agent.id, ...})` 注册任务（`inject` 含 `jobs`）。注册被拒绝时直接报“OpenCode 委派状态登记失败”，不会启动不可见进程。运行中通过 `JobHandle.updateProgress` 显示“正在委派…/正在调用 OpenCode CLI…/正在生成上下文交接摘要…/正在新 worker 会话中继续委派…”。结算时 job 的 `status/detail/exitCode` 与追加到输出环的文本全部直接来自 `finalizeTask(task)` 的同一 `terminal`：`completed`（含正常空输出的明确提示）、`failed`（超时/非零/信号/启动/worker-error）、`killed`（取消）。因此同一事件不会出现后台 failed、前台成功空输出。内置 `ui-jobs` 订阅同一 `ctx.jobs`，可在 DSH 后台任务列表和 `job_output` 看到真实状态与完整诊断。插件在内部登记 `jobs.wait` 标记本次结算已被收集，避免内置 `tool-jobs` 对前台已返回结果再次发完成通知；模型仍可显式查看已结束任务。
- 委派路由策略：`opencode_run` 的工具描述明确它在插件开关开启时授予有限委派许可：仅当任务足够实质、值得撰写任务书/等待/复核，且交付物与验收标准可独立验证时可直接委派而无需询问；否则（尤其是短问题、快速查询/小修改、需要主模型判断/设计/安全评估的事项）由主模型直接处理，用户明确要求主模型自行判断或不委派时覆盖许可；只并行真正独立的合格工作，单个 lane 亦可、不强制最大扇出；主模型核验关键结论、改动与测试；失败按比例重试或直接接手。它向 `ctx.tools.register` 提供 `guidance: { order:'TOOL_SUBAGENT', ... }`：第1步如实判断是否合格（不因开关开启就勉强外派，短问题/对话式回答/判断类或结果无法从交付物核验的任务不派）；第2步只有多个互不依赖且各自有独立交付物的合格工作流才在同一 assistant 消息中并行发出多个 `opencode_run`，每个不同 lane 和自包含 brief，单个合格任务只派一个，不人为拆分或凑并行数，有依赖阶段保持顺序，超出并发槽位先派能容纳的、释放后补派；第3步主模型保留需求/验收/任务书/整合与回复，每个任务书含路径/约束/验收/确切交付物，同工作流复用同 lane，真正独立的并行工作用新 lane，并行写需隔离目录/工作树，后台异步通知用 `delegate_to_opencode` 且独立任务用不同 description，worker 只记自己 lane、不看主对话，主模型在报告前自行核验关键结论/改动/测试；第4步收到 timeout/failure/cancel/empty/incomplete 后先读终态诊断，仅当重试/续接/改范围很可能解决诊断出的原因时才重试，否则直接由主模型接手或采用其它合适方式，不要求重试次数或先证明 worker 无能力。`lane` 是必填参数；`prompt` 说明 worker 不看主对话但保留自己 lane 的历史；lane 参数说明只对真正独立的 workstream 用不同 lane、单个 lane 亦可。guidance 是 DSH `tools.register` 同效果 section：当前 Agent 看不到该工具（含关闭开关）时为空，重新可见时恢复。`opencode_run.isConcurrencySafe` 恒返回 `true`，并发由插件按 lane 串行/并行约束。
- `client.js`：浏览器模块工厂，只依赖 module-loader 提供的 React。注册到 `conversation.input.right`，读取已挂载的 `remote.commands`。次级菜单用原生 `<dialog>.show()` 进入 top-layer，避免被 composer overflow 裁剪；点击外部、Esc 或窗口 resize 会关闭，对话区滚动不会误关闭菜单。内部 `settingsOpen` 在“调用模型单选”与“显示设置复选列表”两视图间切换；复选框使用 `role="checkbox"` 与 `aria-checked`，主开关开启时显示的红色“强制委派”开关使用 `role="switch"` 与蓝底白勾，操作后重新从 Host 读取权威状态，失败直接显示在弹窗的 `role="alert"` 区域。Client 还通过带较低 `priority` 的同名 keyed slot 覆盖 DSH `background-jobs` 展开卡片，渲染终端式输出与下方 Token 构成图（窄面板上下堆叠）。
- 状态回传：默认 Agent 返回全局 `/opencode` descriptor；非默认 Agent（关、强制委派、非默认模型或非默认显示集合）注册同名 scoped shadow，描述为人类可读状态，`definitionId` 带版本前缀 `@local/dsh-opencode-cli/state/v2.` + base64url(UTF-8 JSON `{v:2,e,f,m,mv,c,ju?}`)：`f` 为强制委派 0/1，`mv` 为当前显示 id 的有序数组，`c` 为完整目录 `[id,label,available?]`，`ju` 为最近最多 32 个 job 的 Token 数组 `[input,output,reasoning,cacheRead,cacheWrite,total,steps]`。`commands.list` 返回有效 descriptor，Client 解码得到 `{enabled, forceDelegate, model, models, visible, jobTokens}`。这是一条仅依赖 DSH 0.3.0-rc.5 / 0.4.0-rc.2 已有公开 Remote 的桥；不自行挂载私有 Remote contribution。
- 限制用 `agent.ctx.get('tools').restrict({deny:[...]})`（disposer 打开时释放）；guard 用 `ctx.tools.guard`；scoped shadow 用 `agent.ctx.get('commands').register`。Agent 销毁由作用域自动回收并中止其在跑调用；插件卸载清理所有全局/会话资源并等待在跑进程退出。状态转移失败会尽量回滚旧状态；同一 Agent 的状态转移和基于最新状态的命令更新通过队列串行化。Host 激活前由 `missingHostCapabilities(ctx)` 检查实际依赖的方法；Client 静态 `inject` 只保留 `slots`、`remote`，命令服务在调用时依次解析 `remote:commands`、`remote.commands` 与 `ctx.remote.commands`。

## 配置（`cordis.patch.yml` 的 `opencode-cli` row）

- `command`：CLI 名称或绝对路径，默认 `opencode`，由 DSH Host 进程的 PATH 解析。
- `model`：默认 CLI 调用模型（本机 `opencode-go/deepseek-v4.1-flash`）。
- `models`：初始显示在调用菜单中的模型，`{id,label}`；也定义默认显示集合。可按目标机器 `opencode models` 的输出增删；id 必须能被该机 CLI 与其账号使用。未列出时默认仅有 `model`。
- `discoverModels`：默认 `true`。启动时调用本机 `opencode models` 标出配置项可用性并收集全部模型 id；不会发送模型 prompt。启动探测失败后按 2s、5s 做两次后台重试；`/opencode refresh` 清除待执行重试并立即重新探测。
- `discoveryTimeoutMs`：启动探测上限，默认 15000，范围 500–20000；只约束这个短探测，不是模型调用超时。
- `includeDiscovered`：代码默认 `false`（目录只保留显式 `models`）；随包配置为 `true`，把本机发现但未列出的模型追加到目录，供“显示设置”勾选。它们不改变初始显示集合，只有用户勾选后才进入调用主列表；显式配置项即使本机不可用仍留在默认显示集合并置灰警告，用户可在显示设置中取消。
- `timeoutMs`：默认 0 不限时；显式正数才限时。
- `rotateAtTokens`：每个 worker 的上下文预算，默认 `400000` tokens。CLI JSON 的最后一个 step-finish 用量达到或超过预算时标记 `rotationPending`；同 lane 下一次调用先让旧 worker 生成模型交接摘要，失败/超时/空文本则使用最近最多 4 轮的有界机械摘要，然后 `generation+1`、清空 sessionId/contextTokens、新任务以 `--archived` 开全新 session 并首条注入摘要。旧 session 保留在 OpenCode 中，不自动删除。本机 OpenCode 模型目录确认四个配置模型上下文窗口为 1,000,000–1,048,576 tokens；`400000` 约占最小窗口 40%，给当前任务、工具往返和输出留下 60 万 tokens。调高会减少交接次数但增加 OpenCode 侧长上下文 token 消耗；小上下文模型应下调。
- `rotateAtTokensByModel`：可选 `{模型id: 正数tokens}`，新建 worker 时按 `model` 取覆盖值，否则用全局 `rotateAtTokens`。本机 43 个目录模型的 `/api/model` 元数据里，33 个窗口 ≥1,000,000（沿用400000）；随包配置为其余 10 个模型设置约40%预算：200,000→80,000（DeepSeek Flash Free、MiMo Flash Free、Big Pickle）；262,144→104,857（Flint、Iceman Free、Nemotron Lightning Free）；400,000→160,000（GPT-6 Luna、GPT-5.6 Luna）；432,000→172,800（Claude Haiku 5.5）；500,000→200,000（Grok 4.7）。模型目录变化时应核对新增小窗口模型；无效/非正覆盖值忽略并回退全局值。`/opencode doctor` 报告覆盖项数。
- `handoffTimeoutMs`：自动生成模型交接摘要的单次 CLI 超时，默认 `60000`；不影响普通任务调用。
- `maxOutputBytes`：输出保留上限 1024–64000，默认 12000。
- `providerName`：external provider 名，默认 `opencode`；`opencode-subagent-tool` row 使用它注册 `delegate_to_opencode`。

## 安装到另一台电脑（可移植性）

插件本身可复制：纯 JavaScript/ESM，**没有 npm 依赖、没有原生二进制、没有硬编码的开发机路径或用户名**；bundle 自带默认配置、图标、语言元数据和文档。

1. 目标机需要兼容的 DSH：`engines.dsh` 为 `^0.3.0-rc.5 || ^0.4.0-rc.2`，覆盖已验证的 0.3/0.4 API 契约线及其未来补丁/预发布；0.5.0 起由装载器拒绝，需完成升级核对后再显式放宽。Client 只静态注入稳定的 `slots`、`remote`，在调用时解析 `remote:commands` / `remote.commands`。不保证跨不兼容版本 API 不变，升级 DSH 后应重跑验收。
2. 目标机安装 OpenCode CLI，并确保 **DSH Host 进程** 能运行 `opencode --version`（GUI 启动的 PATH 可能不同于交互终端）。也可把 `command` 改为 CLI 绝对路径。
3. 在目标机完成 OpenCode 自己的登录/provider 配置（`opencode models` 能看到所选模型、`opencode run --model ...` 能调用）。持久 worker 依赖 OpenCode `2.6.7` 验证过的参数与行为：`run --format json` 输出 `sessionID`、`text`、`step_finish.tokens`；`--session <ses...>` 续接后台服务中的会话；不带 `--session` 时用 `--title` + `--archived` 创建归档新会话。旧版或改动了 JSON 事件格式的 CLI 需要重新适配。本包不携带账号/API key；`opencode-go` 的可用性来自目标机的 OpenCode 配置，不是插件自带。
4. 把插件目录复制或下载到目标机：`git clone <仓库地址>`、下载仓库源码 ZIP，或使用 GitHub Release 中的 `npm pack` 产物（形如 `local-dsh-opencode-cli-1.1.0-beta.26.12.31-2.tgz`）。仓库根目录或解压后的目录本身就是插件包，目录名不要求是 `bundle-opencode`。在 DSH 的插件页 **Add plugin / 添加插件** 选该本地目录（或由 DSH 的管理器把本地包链接进目标 profile）。不要复制本机的 DSH profile 或 `node_modules` junction；它们是机器相关安装状态，由 DSH 安装插件时生成。
5. 启用 `@local/dsh-opencode-cli`，新建/刷新会话。即使 CLI 尚未配置好，UI 仍应出现（Host 不强制 CLI 在线）；首次调用若找不到命令/模型会返回可操作错误。
6. Windows 上已实测 DSH `0.3.0-rc.5` 与 `0.4.0-rc.2`；Host 只使用 Node 标准能力与 DSH 服务，理论上 Linux/macOS 同版 DSH 也可用，但 Linux/macOS 尚未实机验证。不同电脑的可用模型列表可能不同：先运行 `opencode models`，若默认的 `opencode-go` 模型在目标机不可用，按输出修改 `cordis.patch.yml` 的 `model` / `models`；随包 `includeDiscovered:true` 会把该机全部模型加入目录，在 `▾` →“显示设置”勾选后返回调用，并给窗口小于约100万的模型补充 `rotateAtTokensByModel`；`/opencode doctor` 可核对发现结果与覆盖项数。

## 多版本兼容设计

DSH 的 `engines.dsh` 是加载前契约闸门，正确做法是保留它并维护经测试的 SemVer 范围，而不是删除检查或按版本号写死分支。本插件使用四层策略：

- **兼容清单**：`engines.dsh` 用已实际验证的 0.3 与 0.4 契约线并集；同一线内的未来 0.4.x 自动落入范围，下一破坏性版本先被装载器拒绝，升级后再按验证结果放宽。
- **Host 能力探测**：`missingHostCapabilities(ctx)` 在激活前核对 `tools`、`commands`、`subprocess`、`subagents`、`jobs`、`workingDirectory` 的实际方法；缺少时明确报出不兼容的能力名。未来接口若分叉，只在边界适配器处理，不把版本判断散入业务逻辑。
- **Client 运行时解析**：静态注入只列稳定的基座服务；关联命令服务按 `remote:commands` → `remote.commands` → `ctx.remote.commands` 顺序解析，兼容冒号/点号两代命名并允许服务稍后就绪。
- **升级门禁**：每次 DSH 升级按升级指南核对、跑单元/真实子进程/Client 兼容测试，再做隔离 profile 真机冒烟。兼容才放宽 `engines.dsh`；不兼容则加适配器或发布单独兼容版本，不隐藏不兼容告警。

## 版本号规则（2026-12-30 起）

- 主前缀保留 `v1.1.0-beta`，后缀改为 `<YY>.<MM>.<DD>-<N>`，当前为 `v1.1.0-beta.26.12.31-4`。`package.json` 使用不带 `v` 的合法 SemVer 字符串 `1.1.0-beta.26.12.31-4`；`YY.MM.DD` 取运行脚本机器的本地自然日，月份、日期、序号按两位/两位/十进制表示，日期的月和日补足两位。
- `N` 是当天第几轮修改：一轮用户反馈对应的完整修改或一次发版计 1，不按改动文件数、工具调用数或 Git 提交数计。同日下一轮为 `N+1`；日期变为下一天时重置为 `1`，与 DSH 会话是否相同无关。示例：2026-12-12 第 6 次修改为 `1.1.0-beta.26.12.12-6`，2026-12-13 第一次修改为 `1.1.0-beta.26.12.13-1`；跨月、跨年同理。
- 下一版本号由 `scripts/version.mjs` 的 `nextDatedBetaVersion(currentVersion, now)` 计算，对应命令 `npm run version:next`。它从当前 `package.json` 版本解析主前缀与上次日期：日期等于今天则序号 +1，否则用今天日期并从 1 开始。脚本只打印结果，不写文件；旧式 `1.1.0-beta.4` 会报格式不匹配，需人工首次迁移。
- 版本更新时同步 `package.json`、README 顶部徽标与版本规则、`CHANGELOG.md` 新条目、本文档和 `docs/DISTRIBUTION.md` 的当前版本引用；历史 CHANGELOG 不改。提交并推送发布提交后再运行 `npm run market:pin` 更新 `docs/market/index.json` 的固定提交、版本与时间。`test/version.test.mjs` 锁定同日递增、跨日归零、跨月跨年、闰年、非法输入拒绝和包/README/CLI 同步。
- **SemVer 排序边界**：DSH 更新提示调用 `semver.gt`。`30-N` 在 `N≥10` 时会作为字母数字标识符按字典序比较，实测 `1.1.0-beta.26.12.30-10` 被判定小于 `...30-9`；单日 1–9 次修改内同日与跨日顺序均正确。若预计单日超过 9 次修改，需要先把序号改为固定宽度补零（展示会变成 `-05`）或另定排序规则，当前按约定输出 `-N`。

## 强制委派模式（2026-12-30）

- **触发语义**：主开关开启后，用户在 `▾` 子菜单开启“强制委派”。此后只要用户请求本身包含 **2 个及以上可同步步骤**——即两个及以上可在同一波并发或独立执行、彼此不等待的可操作步骤——模型必须在本回合立即开始委派，不得先自行处理、直接回答或反问是否委派；独立工作流在同一 assistant 消息中每个一个 `opencode_run`、使用不同 lowercase lane；若一个自包含 worker 可覆盖全部步骤，至少发一个 `opencode_run` 且立即开始。单步骤、纯问答或严格串行步骤不触发强制规则，仍按普通的实质性与可验证性条件策略；用户明确要求不委派可覆盖。
- **会话状态**：`state.forceDelegate` 默认 `false`，`commitState` 规范化时只允许 `enabled:true` 时可开；关闭主开关会清除它，`/opencode force on` 在关闭状态返回错误。强制委派计入非默认状态，因此即使模型与显示集合为默认值也保留 scoped `/opencode`，payload 的 `f` 供 Client 恢复开关状态；`/opencode status`、命令描述与 `/opencode doctor` 均显示该状态。状态与其它会话设置一样只保存在 live Host 内存，重启/重载后回到 `false`。
- **作用域工具覆盖**：非默认且开启的 Agent 会在 `agent.ctx.get('tools')` 注册与全局同名的 `opencode_run` 覆盖；`model` 枚举/必填规则、可见模型列表与 guidance 按当前 `visible` 生成。强制委派时 `description` 换成强制版本，`guidance.section` 使用独立 `tool:opencode_run:force`（否则为普通 section），`order` 仍为 `TOOL_SUBAGENT`。DSH 按“近作用域遮蔽远作用域”解析：各 Agent 只渲染自己的定义；仅 `visible`/`forceDelegate` 变化重建覆盖，仅活动模型变化保留同一对象。关闭强制委派、关闭主开关、Agent 销毁或插件卸载均释放该注册。
- **边界**：这是对模型下发的强指引，不是 Host 层语义审计或硬拦截。插件无法可靠判断自然语言里的“步骤”是否可同步，也不会阻止模型在未调用工具时直接回答；遵循程度依赖模型。开启强制委派只增加该 Agent 的工具描述与一小段指引，不等于所有任务都委派，也不改变额度/成本边界。

## 多模型路由与 Token 构成图（2026-12-30）

- **`model` 参数与约束**：`opencode_run` 新增 `model`（string，enum 为当前会话 `visible` 模型）。`visible.length >= 2` 时 schema `required=['lane','prompt','model']`，执行前再次要求；仅 1 个可见模型时可省略并回退当前活动模型。显式 `model` 必须是可见模型且 `option.available !== false`，否则在登记 job/启动 CLI 前报错。选中的模型用于该次 `runWorkerTask`、worker key、argv、job 标签与独立 CLI 进程，不修改 `state.model`；`delegate_to_opencode` 仍使用活动模型。
- **模型选型指引**：全局默认工具使用 `defaultVisible`；各启用的非默认 Agent 的 scoped 覆盖使用 `state.visible`。`description` 与 guidance 均包含 `MODEL ROUTING`，列出可见模型的标签与 id，要求：按任务难度、所需能力与成本/延迟选择；简单/机械/琐碎工作优先较轻/较便宜的可用模型，不因最强模型当前激活就全部派给它；若所有委派任务都很复杂且只有一个可见模型能胜任，则全部任务都用该模型，但每个独立任务/工作流仍单独调用并各用不同 lane，从而启动独立 CLI 子进程，而不是一个 worker 顺序包揽。仅一个可见模型时只能使用该模型/活动模型。路由规则仍是模型遵循的 guidance，Host 只在参数层强制模型属于可见且可用集合。
- **Token 聚合**：`contextUsageFromTokens` 继续服务上下文估算；`parseOpenCodeEvents` 新增跨全部 `step_finish.tokens` 累加的 `usageTotals = {input, output, reasoning, cacheRead, cacheWrite, total, steps}`，五类字段求和为 `total`，`input` 不含缓存。任务在 `startTask` 初始化 `tokenUsage`，自动交接摘要 CLI 与主 worker CLI 的解析结果都通过 `recordTaskUsage` 累加，失败/timeout/cancel 时尝试从已保留 `stdout` 提取；`finalizeTask` 输出不可变 `terminal.tokenUsage`。
- **Job Token 发布**：`recentJobTokenUsage` 以 jobId 为键保留最近 32 项（重复记录先删后插，超出淘汰最旧）。`cli.js` 在 `startCli` 收到 `onStdout` 时约每 100ms 读取一次 `collected.stdout.readFrom(0)`，仅在文本变化时回调；`runWorkerTask` 解析已出现的 `step_finish.tokens`，把自动交接阶段已累计的任务用量与主调用实时累计值合并后交给 `launchDelegatedJob`。运行中发布按 200ms 节流（尾部定时器保证最后一次更新不会丢失），更新 `recentJobTokenUsage`、写入包含累计 Token 与步数的进度行，并串行 `republishCommandSurfaces()` 重发全局及各 scoped `/opencode` descriptor；结算时清除尾部定时器，记录 `terminal.tokenUsage` 并再次发布最终值，然后才以终态结算 job；发布失败被吞掉，不改变 job 状态。`commands.list` 为纯读取，因此展开卡片无需写会话日志即可取到 Token。
- **展开卡片覆盖**：DSH 0.4 的 `dsh-client-ui-jobs` 把展开内容注册到 keyed slot `conversation.session.panel.activity.item.content`（key `background-jobs`，默认 priority 0）。本插件在支持 `ctx.inject` 的运行时以 `ctx.inject(['jobs'], ...)` 动态注入客户端 `jobs` 服务并以其生命周期管理注册，仅在无 `ctx.inject` 的回退环境调用 `ctx.get('jobs')`；以 `priority: -1` 注册同一 slot/key 覆盖。`readJobTokens(sessionId)` 读取 `/opencode` descriptor 的可选 `ju`；`JobContentCard` 订阅 jobs 快照、在可观察时调用 `jobs.observe` 并在卸载时释放；Token 读取 effect 依赖任务状态与 `progress`，因此运行中的实时进度更新会触发重读，且挂载/状态变化后仍按 200/600/1200/2000ms 作占位退避重试。对非 `opencode` job 仍绘制终端卡片（保证覆盖所有后台任务时不破坏 bash/pwsh）；仅 `kind === 'opencode'` 渲染全宽 Token 区，未收到任何用量时显示“暂无 Token 明细”。
- **圆环图细节（2026-12-30 改版，`-11` 修正动效契约，`-12` 适配真实窄面板）**：五类颜色 `input #3b82f6`、`output #22c55e`、`reasoning #a855f7`、`cacheRead #14b8a6`、`cacheWrite #f59e0b`，与 OpenCode 自身 token 数据模型一致（参考本机 OpenCode v2.6.7 客户端内置的 `inputTokens/outputTokens/reasoningTokens/cacheReadTokens/cacheWriteTokens` 与 `Total Tokens` 口径；OpenCode 客户端为编译产物，因此颜色为本插件选定的可区分配色）。真实 DSH Session 面板约 300px 宽，卡片改为上下堆叠：输出区占满宽度，下方 Token 区以 104×104 SVG 绘制 Token 用量构成环形图（`viewBox 0 0 104 104`，圆心 52、半径 38、环宽 18、`strokeLinecap="butt"`、无渐变无阴影的扁平描边；底层是主题边框色轨道，五段 `circle` 顺时针旋转 -90° 从顶部开始按占比排布 input、output、reasoning、cacheRead、cacheWrite，多段时每段预留 1.8 弧长间隙，单段为完整圆环）；总值与图例位于圆环旁侧并允许空间不足时换行。每段 `stroke-dasharray = [arcLength, C-arcLength]`、`stroke-dashoffset = -累计占比弧长`。展开时由 `requestAnimationFrame` 将 `grown` 置 true，五段在各自起点同时把弧长从 0 过渡到目标并伴随 260ms 透明度淡入（不是单段从 12 点连续绕行）；同一卡片用量更新时 `grown` 保持 true，`stroke-dasharray` 与 `stroke-dashoffset` 以 `680ms cubic-bezier(0.22,1,0.36,1)` 平滑过渡到新占比，数字与目标弧长在过渡开始时立即切到新值。总值显示完整“总 Token N”（`toLocaleString()`），图例带色块、标签与紧凑数值。`useReducedMotion()` 通过 `matchMedia('(prefers-reduced-motion: reduce)')` 读取初始值并订阅 `change`（含旧 `addListener` 回退），在同一组件内驱动圆环与菜单箭头：开启时 `ringRevealed` 首帧直接为完整弧长、不调度 rAF、transition 为 `none`，箭头旋转也无过渡；切换偏好立即作用于已挂载组件且不会在关闭减少动态效果后重播入场。`data-token-chart`/`data-token-grown`/`data-token-ring`/`data-token-segment`/`data-token-total` 及 `data-opencode-menu-caret` 供回归与可访问性检查。
- **边界**：Token 合计是所有已解析 `step_finish.tokens` 的累计值（主调用 + 自动交接摘要），不是厂商账单；最多保留最近 32 个 job，超过的旧 job 展开时只能看到占位。运行中主调用按约 100ms 轮询累积输出、200ms 发布节流，因此实时圆环粒度受轮询/节流与 CLI 事件输出时机影响，结算时一定会补齐最终值；自动交接摘要阶段不单独直播，但其用量仍计入随后主调用的实时合计与终态。DSH 原生卡片展开/收起本身决定组件挂载与卸载，因此圆环入场动画在每次展开时重播（插件不持久化“已播放”状态）；折叠动画由 DSH 所有。数字/图例在入场或更新开始时即显示最终值，而圆环几何在 680ms 内追赶，过渡前段很快（缓动前快后慢），这是有意的可读性取舍。若 OpenCode CLI 事件格式改变导致未解析到 `step_finish.tokens`，图表显示占位但终端输出不受影响。覆盖依赖 DSH 的 slot priority 遮蔽规则与 `background-jobs` key（已核对 0.3.0-rc.5 与 0.4.0-rc.2 均支持），后续版本升级仍需回归。

## 质量评估与已知边界

做得好的地方：单一状态所有者；无第三方运行时依赖；防御性配置归一化；状态编码版本化；同 lane 持久上下文与自动轮换/兜底、不同 lane 并行与同 lane FIFO；有宿主逻辑回归测试（`node test/host.test.mjs`，含会话复用、轮换、并行/串行、取消与清理）和历史真实 DSH/Edge/OpenCode 隔离验收；超时语义明确且可测试；显式区分外部 CLI 与内置协作。

仍可改进：
- Client 与 Host 之间是通过人工命令 descriptor 回传状态，`definitionId` 被当作插件私有的隐藏数据字段。这是当前 DSH 版本不提供第三方动态 Remote 命名空间下的务实桥；它依赖 `commands.list` 返回 definitionId 与 module-loader 形态，升级 DSH 时要重点回归。若未来 DSH 提供受支持的动态 Remote，应迁移到类型化 RPC。
- 开关、强制委派、模型、显示集合与 worker 状态仅保存在 live Host 内存：DSH 重启/插件重载/Agent 销毁后回到默认开启、强制委派关闭、默认模型与配置默认显示集合，并丢失 lane→session 映射、contextTokens、待交接摘要与队列。同一 lane 在重启后的下一次调用会新建 archived 会话，不会续接旧会话；OpenCode 后台服务中此前创建的 archived sessions 仍然存在，但不再被插件引用，也不会自动删除，当前没有孤儿会话发现或批量清理入口。OpenCode 2.6.7 可用 `opencode session delete <sessionID>` 手工删除确认不再需要的会话（包含子会话）；该版本 `opencode session list` 的帮助未说明能列出 archived 会话，不能据此枚举全部孤儿。这是有意的会话级、进程内语义，跨重启持久化列为待评估的 enhancement，尚未实现。DSH job 记录也是进程内状态，终态任务保留给用户查看，Host 重启后清空。
- UI 文案目前中文写死（按钮/菜单），未接 `ctx.locale` 做完整多语言；英文 metadata 已更新。
- 没有 DSH `Config` schema 校验；配置值在代码中做类型/范围归一化，模型可用性通过启动探测校验，非法模型 id 在执行 `/opencode model` 或 CLI 时被拒绝。启动探测会使插件激活最多等待一个 `discoveryTimeoutMs`；如目标机 CLI 启动很慢，可调小该值或设 `discoverModels:false`。启动发现失败时目录先退回显式配置模型，菜单显示原因并允许用手动按钮或 `/opencode refresh` 重试，不再静默停留在 4 个模型。
- 真实 CLI 的模型可用性、认证、费用、网络由目标机 OpenCode 决定；插件解析 JSON 文本/会话/用量并透传结果。若 CLI 输出格式变化导致解析不到 sessionID/usage，会退回原始文本且该次无法推进上下文计数；输出被截断且没有最终 usage 时会保守标记轮换。
- 委派路由策略是主模型遵循的默认行为规则，不是 Host 强制调度：开关开启只是允许按条件直接委派，不要求外派；插件不做语义审计，也不能在 Host 层限制外派次数或判断任务是否“足够实质且可验证”。模型若不遵循，可在对话中重申；长期可在 persona/preset 中加入更高优先级规则，或用评测数据衡量外派率与总成本。开启期间指引会占用少量主模型输入 token；每次外派与并行都会增加总 OpenCode token/请求量，是否净省取决于任务规模、回传长度与两边模型价差。
- **强制委派模式仍是模型遵循的强指引，不是运行时硬约束**：Host 不解析用户输入来判定是否存在“2 个及以上可同步步骤”，也不阻止模型不调用 `opencode_run` 而直接回答。该模式改变的是该会话 `opencode_run` 的工具描述与 guidance 文本，并通过作用域覆盖保证只影响已开启的 Agent；是否遵守取决于模型。需要可度量遵循率时，应增加评测或外部检查，而非把该开关当作行为保证。
- 上下文用量按 `step_finish.tokens` 的 `input + cache.read + cache.write + output + reasoning` 近似估算，不是厂商精确计费；全局 `400000` 面向 ≥100 万窗口的目录模型，随包 `rotateAtTokensByModel` 以示例环境 `/api/model` 元数据为 10 个小窗口模型设置约40%预算。模型新增/换账号/窗口变化后需核对覆盖表，未知小窗口模型会回退到全局值。轮换是延迟到该 lane 下一次任务才生成交接；若该 lane 不再使用则不会多花摘要调用。
- 自动模型交接本身失败、超时、被取消或返回空文本时：取消不产生新 worker；非取消失败用最近最多 4 轮、每轮提示/结果各有界截断的机械摘要兜底，可能丢失更早细节。旧 OpenCode session 不自动删除，长期使用需在 OpenCode 侧管理存储；插件重启后不会恢复旧 lane 映射，具体边界与手工清理方式见上文「内存状态与重启边界」。
- `delegate_to_opencode` 的 lane 来自主模型填写的 `description` 经小写/空白转连字符/截断 64 字符后的值；不同描述即不同 worker，近似但不同的描述不会自动合并。需要稳定复用时描述应保持一致。
- `opencode_run` 的并发安全声明允许 DSH 并行调度；插件保证同 lane 的任务串行、不同 lane 的任务可并行，但不提供文件锁、工作树隔离或冲突合并。并行任务必须互不依赖；并发修改同一仓库/文件可能互相覆盖，应只读分流或使用独立目录/工作树。
- 这是本地 `private` bundle（`1.1.0-beta.26.12.31-4`，MIT 许可）供 zip/目录分发；若要发布到 npm，还需使用发布者自己拥有的包作用域与 registry 配置，本包保留 `@local` 名称以免破坏本机安装。

## 验证记录（2026-12-26 至 2026-12-27）

- `test/host.test.mjs`：状态隔离、模型路由到 `opencode_run` 和 provider 的 argv、`timeoutMs:0` 不设 timer、650000/700000/900000 不被截成 600000、缺 CLI 的友好错误、回滚/清理全部通过。
- 隔离启动真实 DSH Host + Edge：按钮可见；`▾` 打开含 4 个模型的次级菜单；选择 Kimi K3.1 Pro 后 Host descriptor、工具提示、重开菜单选中项一致；关闭/开启不丢已选模型；菜单内开关也生效。
- 真实 OpenCode CLI 调用（最终版本、真实 DSH 工具管道，无测试替身）：默认模型返回 `DSF1214_LIVE_OK`，stderr 标识 `build · deepseek-v4.1-flash`；在次级菜单选择 Kimi 后，主模型工具不传模型参数也得到 `KIMI_MENU_LIVE_OK` 且 stderr `build · kimi-k3.1-pro`。当前桌面 live Host 同样返回 `MAIN_MODEL_CLI_OK`。
- 关掉后 `ctx.tools.getAll` 中两项为空，guard 对 `opencode_run`/`delegate_to_opencode` 均给出拒绝原因；真实 `ctx.tools.execute` 新调用得到 `isError:true` 且未启动 CLI。重新打开恢复。
- 两会话 A/B：A 关闭且选 Kimi；B 新会话仍开启且默认 DeepSeek；B 在菜单选 GLM-5.4，不改 A 的 `off/Kimi`；切回 A UI 从 Host 恢复为关、Kimi。
- Beta 发布候选补充实测：真实宿主启动探测返回本机 OpenCode 提供 43 个模型，配置的 4 个均标记 available；`/opencode doctor` 返回 `opencode v2.6.7`、模型发现 43/菜单 4、超时 0 不限时。另起隔离宿主配置一个不存在的 model，UI 确认该项 `disabled`、显示“本机不可用”、当前模型警告可见；切到可用模型并刷新后警告消失，doctor 正确列出不可用项。更新后的当前桌面 live Host 实际 `opencode_run` 返回 `BETA_CLI_OK`（未传 timeoutMs，走默认无限策略）。最终 beta 副本放到新目录+全新 DSH home 同样成功加载、探测 43 个模型、doctor 全部通过。
- **920 秒（15 分 20 秒）长调用实测通过**（2026-12-26，受控长时调用）：隔离真实 DSH Host + Edge，经真实 `commands/execute` → `ctx.tools.execute` → 插件 `opencode_run` → `startCli` → DSH subprocess；工具不传 `timeoutMs`，隔离 profile 使用 `timeoutMs:0`、`discoverModels:false`，`command` 仅在该 profile 指向受控长时 CLI 替身（每30秒心跳、300/600/900秒写 stderr、计划920秒后自然输出）。结果 `isError:false`，返回 `LONG_CALL_15MIN_OK elapsedMs=920014`；RPC 往返 **920323ms**，32条心跳（start + 30 heartbeats + finish）连续。旧600秒与900秒刻度均未被断开，最终结果完整回传，Host 仍存活，CLI 自然退出。此为确定性超时/进程/传输测试，不是真实模型推理15分钟；该次测试时交付代码未改变。
- **发布前修订回归（2026-12-26，仅自动化测试）**：`node test/host.test.mjs` 增补并通过：关闭状态下直接调用 `opencode_run.execute` 与 provider `start()` 都在启动子进程前被拦截；在跑的工具调用和 provider 调用随会话关闭中止（provider 返回 `stopReason:'aborted'` 与诊断），另一个 Agent 的在跑调用不受影响且可正常完成；同一 Agent 的多个独立 `opencode_run` 调用可同时在跑并各自完成/取消；Agent 销毁与插件卸载会中止在跑进程并等待退出，卸载后工具与 provider 新调用都被拦截。测试还断言工具描述与 guidance 包含外派策略、`guidance.order` 为 DSH 0.3.0-rc.5 接受的 `TOOL_SUBAGENT`、`isConcurrencySafe({})` 返回 exact `true`。此次修订未重跑真实 DSH/Edge/OpenCode 实机验收，也没有测量真实模型的外派率或 token 节省；上面的实机记录对应修订前版本。
- **持久 worker 修订回归（2026-12-27，自动化）**：`node test/host.test.mjs` 新增并通过：`parseOpenCodeEvents` 从真实探针格式的 NDJSON 提取 sessionID、仅文本与 step-finish usage，忽略 reasoning 与截断尾行；同一 Agent 同 lane 第二次调用复用 `--session`、不同 lane/不同 provider description 新建 worker；上下文超过小预算（测试用 100 tokens）后下一任务先生成交接调用，再以 `--archived` 新 session 并带着上下文注入的摘要执行，之后复用新 session；模型摘要返回空时使用含最近任务/结果的机械摘要；同 lane 第二次调用在第一次结算前不启动子进程，结算后按 FIFO 启动并续接同一 session；关闭开关时运行中任务和 FIFO 等待者都被取消且等待者不启动 CLI；原有隔离、超时、回滚、清理测试继续通过。持久 worker 的模型摘要/接力本身用受控 CLI 替身验证，未调用真实模型做自动交接。
- **真实 OpenCode CLI 契约探针（2026-12-27，非 DSH 全链路）**：使用 `opencode v2.6.7` 与 `opencode-go/deepseek-v4.1-flash-fast`，按插件最终参数形态（`run --format json --model ... --title ... --archived`，首次不带 `--session`）创建临时归档会话成功，NDJSON 返回 `step_finish.tokens`；用返回的同一 `sessionID` 加 `--session` 发起第二次调用，模型正确回答上一轮要求回复的 token，usage 的 cache.read 显著增长，确认后台 session 持久续接。探针会话随后用 `opencode session delete` 删除。此次未在真实 DSH Host/Edge 中重跑持久 worker 轮换，也未测量真实主模型外派率、总 token 或费用变化。
- **最终同步、阈值调整与真实外派复核（2026-12-27）**：OpenCode `/api/model` 返回的四个已配置模型上下文窗口为 1,000,000（DeepSeek V4.1 Flash）、1,000,000（Fast）、1,048,576（Kimi K3.1 Pro）、1,000,000（GLM-5.4）；旧 `100000` 仅约 10%，故代码默认、bundle 配置、README、DETAIL、CHANGELOG 与 doctor 断言统一改为 `400000`。通过真实 DSH 会话的 `opencode_run` 外派两轮只读审计：整理前 `tree-parity-audit` 的归档会话记录 2 次真实 `shell` 工具调用，返回两副本 15/15 文件一致；重装为工作区单一物理副本后 `post-reload-audit` 的归档会话记录 4 条 assistant 消息、11 次真实 `glob`/`grep`/`read` 工具调用，回报当前阈值与文案一致。两条临时归档会话随后删除；两次真实调用的上下文均未达到新旧阈值，真实模型摘要交接仍未实机触发。
- **多模型显示设置、按模型预算与 DSH job 实测（2026-12-27）**：`opencode models` 与 `/api/model` 返回 43 个模型；33 个上下文窗口 ≥1,000,000，10 个更小（200,000×3、262,144×3、400,000×2、432,000、500,000），随包 `rotateAtTokensByModel` 逐项按约40%设置预算，WorkerPool 单测验证小窗口模型到80,000即挂起轮换而默认模型仍为400,000。扩大回归后 `node test/host.test.mjs` 全通过，覆盖显示/隐藏/批量/reset与当前模型锁定不变量、非法选择、provider/tool 后台状态、启动失败/非零退出失败详情、关闭取消、job登记失败不启动CLI。真实桌面 Host 重载后，`delegate_to_opencode` 派发的只读文件审计在 OpenCode 执行期间被内置 `job_list` 观察为 `running`（后台委派 job 带 lane 与模型标签）；Subagent 回传15个文件结果后任务变 `completed`，内置 `job_output` 返回真实结果并附完成诊断。重载后的只读配置审计 job 也由 `job_list` 显示 completed。临时 OpenCode 归档会话已删除；视觉样式与真实鼠标点击未做屏幕级验收（桌面控制授权超时），本轮验证到 Client slot/JS 语法/Host 状态与真实 job 记录。
- **终态传播修复回归（2026-12-27）**：先以挂起 fake worker 复现并修复 `isError:false` 吞失败；覆盖无 text 超时、partial text/工具活动/stderr 保留、正常空输出、非零退出、signal、取消/排队取消、CLI 缺失、同步 spawn 失败、provider 超时、同 lane 恢复与 `timeoutMs` 省略/0 不设插件 timer；job 输出与前台错误逐字一致。新增 `node test/process-timeout.test.mjs` 用真实 Node 子进程 fixture 验证：超时终止并 PID 回收、partial stdout/stderr 保留、空输出 exit0、exit7、signal 自终止、成功、省略/0 仅 caller abort、缺失可执行文件；全部通过且无残留子进程。真实 Host 重载后以有限超时调用也返回工具错误：失败类型 timeout、已启动是、轮次/工具/partial/stderr 均为空；内置 `job_list` 同一 job 为 failed，`job_output` 返回同一诊断。临时 OpenCode 归档会话已删除，该失败 job 记录留在当前 Host 内存。

## DSH 0.4.0-rc.1 兼容回归与发布前审计

- 依据安装版升级索引中从 `0.3.0-rc.5` 到 `0.4.0-rc.1` 的适用条目（`0.4.0-alpha.1`–`alpha.3`）核对：不涉及 Agent 工厂、LLM map 声明、Forge、Workspace 迁移、session search 等变更；`commands`、`tools`、`jobs`、`subagents`、`subprocess`、`workingDirectory` 的实际方法与本插件调用一致。`jobs.detach()` 仅要求 JobRegistry 实现方；本插件仍是注册使用方。
- 清单范围改为 `^0.3.0-rc.5 || ^0.4.0-rc.1`；Host 增加能力探测；Client 从静态 `remote.commands` 改为调用时解析 `remote:commands` / `remote.commands`；真实 `delegate_to_opencode` 在 DSH `0.4.0-rc.1` 上返回预期文本，`opencode_run` / `delegate_to_opencode` 工具与 `conversation.input.right` slot occupant 均 active。自动测试覆盖 0.3 点号键、0.4 冒号键、`ctx.remote.commands` 回退与延迟就绪。
- 发布前审计补充：并发状态命令串行化并基于最新状态更新；相对 `cwd` 按 Session 目录解析；`startCli` 在缺省 cwd 时使用 Host 进程目录；provider 拒绝后保留已收集 stdout/stderr/exit；后置 provider 失败不再误标非零退出；空输出诊断保留 stderr；交接摘要忽略带 error 事件的响应；空 provider prompt 在登记 job/启动 CLI 前拒绝；Client 滚动长列表不再关闭菜单，Esc/焦点恢复与错误重试路径修正。测试增补 `client.test.mjs` 及上述回归。
- **并行编排指引强化（2026-12-27，历史记录，规则已被下一条取代）**：实际源码 `index.js` 的 `OFFLOAD_GUIDANCE` 与 `opencode_run` 工具描述已更新为默认执行子进程/最大独立拆解/同消息 N 路扇出/失败恢复继续走 OpenCode；`test/host.test.mjs` 对这些条款及旧弱措辞移除的断言通过，其余 host 与 real-process suite 仍全通过。此验收只覆盖文案、注册契约与原有执行代码；真实主模型的自主并行外派率需另开新会话用真实任务测量。
- **委派路由策略改为按条件许可（2026-12-27）**：`opencode_run` 工具描述、`OFFLOAD_GUIDANCE`、`package.json`/`locale` 描述、README 与本文档更新为“开关开启仅授予有限直接委派许可（足够实质且交付物/验收标准可独立验证），否则主模型直接处理（尤其短问题/判断类，用户明确要求自行判断或不委派时覆盖）；只并行真正独立合格工作、单个 lane 可以；主模型核验关键结论/改动/测试；失败按比例重试或直接接手”。`test/host.test.mjs` 断言新策略关键条款、移除旧的默认/首要外派、N≥2 强制扇出、路由错误、必须证明 worker 无能力等措辞，并校验 package/locale 元数据同步；开关默认状态、模型菜单、持久 worker/轮换/超时/job 等执行机制未改动。`node test/host.test.mjs` 与 `node test/process-timeout.test.mjs` 通过；本次未做真实模型实机外派率测量。

## 模型发现重试与手动刷新（2026-12-30）

- **现场**：DSH Desktop `0.4.0-rc.2` 运行中菜单显示“显示设置 4/4”，即目录只剩显式配置的 4 个模型；同一时刻终端 `opencode models` 返回 43 个模型（耗时约 0.15s），通过插件发起的最小真实 `opencode_run` 探针也成功返回 `OK`。说明 CLI 解析、启动与调用链路正常，问题是一次性启动发现失败后没有重试或界面提示，目录一直停在显式 4 项。
- **Host**：`discoverModels` 重构成可复用的 `discoverModels({ retry, republish })`；失败时记录 `failed` 与错误文本，按 2s、5s 安排两次后台重试（`unref`、单飞 `discoveryFlight`），成功或手动刷新时清理定时器；卸载/重载会中止进行中的探测。新增 `/opencode refresh`，成功后更新可用性并去重追加新模型，重发全局与各 live 非默认 Agent 的命令描述符；从 CLI 消失的模型保留并标记不可用。
- **Client**：descriptor payload 新增可选发现状态字段，菜单显示“模型发现失败，当前仅加载配置的 N 个模型 + 错误文本 + 重试按钮”；`discoverModels:false` 与 `includeDiscovered:false` 分别显示说明；显示设置页新增“刷新模型”按钮与滚动提示。
- **验证**：`test/host.test.mjs` 新增发现失败 → 后台重试调度 → 手动刷新成功 → 默认/非默认 Agent descriptor 同步 → 重复刷新不重复 → 消失模型标记不可用的完整回归；`test/client.test.mjs` 断言新状态/重试/刷新入口存在；`npm test` 三个套件通过。面板交互未做真实鼠标点击验收。

## 显示设置勾选保持与重挂载恢复（2026-12-30）

- **问题**：显示设置中的模型行本来就是 `role="checkbox"` 并在勾选时显示 ✓，但勾选/取消会改变 Host 的 `/opencode` descriptor；DSH Client 随之重挂载输入栏组件，`menuOpen`、`settingsOpen`、`menuStyle` 等组件本地状态被重置，表现为点一下复选框整个菜单就退出，无法连续多选。
- **修复**：`client.js` 把按 `sessionId` 索引的界面状态挂到 `window.__dsh_opencode_cli_ui_state__`（`uiStateStore` / `readSessionUi` / `writeSessionUi`），保存 `menuOpen`、`settingsOpen`、`menuStyle` 与弹窗 `scrollTop`。这样组件重挂载甚至客户端模块重新求值后仍能恢复；同一会话的 `load()` 不再把菜单置为关闭。真正切换会话时关闭并写回旧会话状态，新会话从关闭状态开始，不会串状态。弹窗滚动时记录 `scrollTop`，设置页进入/返回时重置为 0。
- **复选框可见性**：深色主题下 `--dsw-alias-brand-primary` 接近白色，原先「填充 brand 色 + 白色 ✓ 字符」会变成白块上看不见勾。现改为固定 `#2563eb` 蓝色背景、同色边框与内联白色 SVG 勾号（`data-opencode-checkmark`），不再依赖主题变量或字体勾号；未勾选保持透明底与主题边框。点击整行即可勾选/取消；主调用模型列表仍是单选圆点。
- **验证**：新增 `test/client-ui.test.mjs`，用最小 Hooks 运行时真实调用组件函数、执行 effect 与重渲染：打开菜单 → 进入显示设置 → 断言已勾选行渲染蓝色背景与白色 SVG `path`、未勾选行无勾号 → 记录滚动位置 132 → 勾选第二个模型 → 卸载并重新加载客户端模块（同一 `window`）→ 重新挂载同一会话 → 断言菜单仍打开、仍在显示设置页、滚动位置恢复、第二个模型 `aria-checked=true` 且出现 SVG 勾号；保持挂载继续勾选第三个模型仍不退出；挂载另一会话时菜单保持关闭。`npm test` 四个套件（host、真实子进程、client、client-ui）全部通过。

## 强制委派模式与版本日期后缀（2026-12-30）

- **真实瞬时委派**：通过当前 `opencode_run` 在同一 assistant 消息并行派出三个不同 lane 的短任务（`instant-red`、`instant-blue`、`instant-green`，各自要求只回复固定标记且不用工具，`timeoutMs=60000`、`maxOutputBytes=2000`）。三个调用均成功返回预期标记 `INSTANT_RED_OK`、`INSTANT_BLUE_OK`、`INSTANT_GREEN_OK`，用于观察真实委派记录与任务完成形态；未借此测量模型遵循强制委派指引的概率。
- **Host 回归**：`test/host.test.mjs` 断言默认 payload 含 `f:0`；`/opencode force on` 后当前 Agent 的 `f:1`、出现 scoped 命令与唯一 scoped `opencode_run` 覆盖，其他 Agent 仍解析全局普通工具且 `f:0`；强制工具的描述与 guidance 含 “2+ synchronizable steps → MUST start delegating”、同消息并行 lane、单 worker 覆盖集合、单步/纯问答/严格串行边界与用户明确不委派例外；切换模型保持同一覆盖且不重复注册；`force` 无参切换、非法参数提示、关闭主开关时拒绝开启、关闭主开关清除强制状态并释放覆盖、重新开启默认关闭；插件卸载清理强制覆盖。`client.test.mjs`、`client-ui.test.mjs` 分别覆盖状态载荷与界面开关：仅在主开关开启时显示、点击发送 `/opencode force on`、菜单保持打开、蓝色勾号/标题徽标/“已开启”状态、关闭主开关后隐藏、重新开启默认关闭。
- **真实 DSH 作用域渲染验证**：使用安装版 DSH `0.4.0-rc.2` 的 `cordis`、`SystemPrompt`、`ToolsService`、`NativeToolRegistry` 与 `createScope` 组成隔离验证环境，注册全局普通工具与 Agent A 的同名强制覆盖。实测 A 的 `getRegistration('opencode_run', A)` / `getAll(A)` 解析到强制定义，`systemPrompt.assemble({scope:A})` 只渲染 `tool:opencode_run:force` 的强制 guidance（普通 `tool:opencode_run` section 为空）；全局与 Agent B 仍解析并渲染普通定义/普通 guidance；释放 A 的作用域注册后，A 立即恢复解析和渲染普通 guidance。该验证直接覆盖真实 DSH 0.4.0-rc.2 的工具遮蔽与 system prompt section 渲染，不等同于真实主模型对强制指引的遵循率测试。
- **版本后缀回归（当时版本，随后递增至 `-7`）**：`npm run version:next` 输出 `1.1.0-beta.26.12.30-7`（当时包版本为 `-6`，同一自然日递增）；`test/version.test.mjs` 覆盖同日递增、12 日 `-6` → 13 日 `-1`、跨月跨年、闰年、非法旧式版本拒绝、包版本与 README 同步及 CLI 输出；`npm test` 五个套件全部通过，`npm pack --dry-run` 识别当时版本 `1.1.0-beta.26.12.30-6`。
- **未做的验收**：本轮未在真实 DSH 窗口中用鼠标点击“强制委派”开关，也未让真实主模型在新一轮对话中检验“2 个及以上可同步步骤必须立即委派”的遵循率；上述验证覆盖状态机、作用域工具定义、Client 组件渲染/命令调用与真实 OpenCode 短任务可用性，不宣称已经证明模型行为一定遵守。

## 多模型路由、Token 图与委派实现记录（2026-12-30）

- **真实资料核查**：本机 OpenCode CLI `2.6.7` 安装在 `ai.opencode.desktop`；启动临时 `opencode serve` 读取其自带 Web 客户端编译产物（WASM 内嵌字符串），确认 Token 数据模型与 UI 口径为 `input`（非缓存输入）、`output`、`reasoning`、`cache.read`、`cache.write`，统计标签包含 `Input Tokens`、`Output Tokens`、`Reasoning Tokens`、`Cache Tokens (read/write)`、`Total Tokens`，并确认其 usage 解析字段。临时服务仅用于只读检查，随后关闭；桌面客户端为编译产物，无可直接复用的 CSS 颜色变量，因此图表采用自定义高对比五色。
- **DSH 卡片入口核查**：读取安装版 `0.4.0-rc.2` 的 `dsh-client-ui-jobs`、`dsh-client-ui-session-panel`、`dsh-client-ui-slots` 与 `dsh-api-job-controller` 源码：展开内容由 `conversation.session.panel.activity.item.content`（key `background-jobs`）渲染，slot 支持 `priority` 升序（最低者渲染，同 key 不同 priority 合法遮蔽）；`JobView` 不含 token 字段，因此采用 `/opencode` descriptor 的 `ju` 侧信道。`dsh-jobs` 的 `JobSpec` 也无任意 metadata 字段，故未改动 DSH 本体。
- **实现委派与主线复核**：两个并行的 OpenCode 实现任务分别负责 Host（`index.js`、`workers.js`、`test/host.test.mjs`）与 Client（`client.js`、`test/client-ui.test.mjs`），文件范围互不重叠；首轮未能接住需求，重发精简任务书后完成代码。主线逐项复核 diff，修正了路由描述中 “optional” 与必填规则不一致的文案、标题徽标红色边框/底色的统一，并为 jobs 服务动态注入增加幂等注册保护，随后运行全部测试。
- **自动化验证**：`npm test` 五个套件全部通过（client-ui 约 1.5s，host、process-timeout、client、version 均通过）；`test/host.test.mjs` 覆盖模型枚举/必填、omit/隐藏/不可用拒绝、活动模型不变、轻模型路由、同强模型多 lane 启动多个 CLI、普通/强制 guidance、scoped 覆盖重建/清理、跨步骤与跨交接 Token 累计、`terminal.tokenUsage`、`ju` 精确值与 32 项上限；`test/client-ui.test.mjs` 覆盖红色文案、slot 名称/key/priority、终端输出/复制、五类颜色、总 Token、初始高度 0→84px、rAF 动画、非 opencode 回退、占位退避重试、快照订阅与 observe 释放。`node --check index.js/client.js/workers.js` 与 `git diff --check` 通过；`npm run version:next` 输出 `1.1.0-beta.26.12.30-8`，`npm pack --dry-run` 识别 `1.1.0-beta.26.12.30-7`。
- **未做的验收**：未在真实 DSH 窗口中用鼠标展开新版卡片目视确认动画和布局，也未让真实主模型在新一轮对话中验证多模型选型与“全复杂只用一个强模型”的遵循率；自动化覆盖的是 Host 参数/状态/载荷、真实 DSH 作用域渲染机制、Client 组件逻辑与模拟 rAF，不冒充屏幕级验收。

## 自查与 bug 修复记录（2026-12-30，版本 `-8`）

- **空模型目录非法 schema（已修）**：`visible=[]` 时原先生成 `model:{type:'string',enum:[]}`，违反 DSH JSON Schema 的非空 enum 约束。现改为零可见模型时省略 `model` 属性，guidance 说明使用 CLI 默认模型；新增假宿主回归，并用真实 DSH 0.4.0-rc.2 `ToolsService.register` 验证含多值 enum/required 的 schema 可注册并渲染 guidance。
- **单可见不可用模型回退绕过（已修）**：仅一个可见模型时省略 `model` 回退活动模型，原代码未复检可见/可用；现回退前同样校验，不可用活动模型在登记 job/启动 CLI 前被拒绝。新增 `soleUnavailableHost` 回归。
- **发布包缺 `scripts/version.mjs`（已修）**：`files` 白名单加入该脚本；实际 `npm pack` 产物 24 项，解压后 `npm run version:next` 输出 `1.1.0-beta.26.12.30-9`、`npm test` 五套件通过；`test/version.test.mjs` 增加 `files` 断言。
- **jobs slot 动态注入生命周期（已修）**：移除跨 services 重载残留的全局 registration 布尔值，支持 Cordis `ctx.inject` 时只走动态回调，因此 `jobs` 服务重新就绪时能随作用域重新注册；`ctx.inject` 不可用的测试环境才回退 `ctx.get('jobs')`。
- **真实 DSH 兼容核验**：安装版 DSH 0.4.0-rc.2 的 Client `Slots.listSubTree` 显示 `conversation.session.panel.activity.item.content` / `background-jobs` 的本插件占用者 `priority:-1 active:true`、内置 `priority:0 active:false`；真实 `SystemPrompt.assemble` 实测普通与强制 scoped `opencode_run` 都只对目标 Agent 分别渲染对应 guidance（普通作用域释放后回落全局）。另从 npm 下载 DSH 0.3.0-rc.5 的 `dsh-client-ui-jobs`/`dsh-client-ui-slots`/`dsh-client-ui-session-panel`/`dsh-api-job-controller` 源码，确认同样支持 `priority` 遮蔽、`background-jobs` 展开内容 slot、`ctx.jobs.observe` 与 `ctx.inject`。
- **评审保留项（非本次代码回归，属于已声明边界）**：（1）同日序号 ≥10 与 SemVer 预发布排序冲突，是用户指定 `YY.MM.DD-N` 格式的固有限制；`version:next` 现会在达到 ≥10 时输出 stderr 警告，彻底消除需允许补零或改用数字型预发布段；（2）近期 job Token 映射固定 32 项，超过后旧任务卡片显示占位，以限制 descriptor 大小；（3）运行中任务当时不展示实时 Token；此边界已在版本 `-11` 改为运行中节流发布实时累计用量（结算后仍发布最终值）。

## Token 圆环改版（2026-12-30，版本 `-9`）

- **用户调整**：将右侧 Token 堆叠柱改为“很粗的偏平圆环”，并要求用量变化时也有位移动画。
- **结构与配色**：`client.js` 的 `JobContentCard` 在右侧 142px 列中绘制 104×104 SVG；圆心 `(52,52)`、半径 38、`strokeWidth=18`、`strokeLinecap="butt"`、无渐变无阴影的扁平粗环，底层为 `--dsw-alias-border-l1` 轨道。五段 `<circle>` 在 `rotate(-90 52 52)` 组内从 12 点方向顺时针排列：input `#3b82f6` → output `#22c55e` → reasoning `#a855f7` → cacheRead `#14b8a6` → cacheWrite `#f59e0b`。每段原始弧长 `value/total * 2πr`，多段时每段扣 1.8 弧长形成间隙，单段不扣；`strokeDasharray = [arcLength, C-arcLength]`，`strokeDashoffset = -累计已走弧长`。圆环下方居中显示完整“总 Token N”，再下方为带色块、标签、紧凑数值的图例。
- **入场与更新动画**：组件挂载时 `grown=false`，所有段弧长 0、透明度 0；`requestAnimationFrame` 将 `grown` 置 true，各段弧长与透明度按 transition 过渡（弧长/偏移 680ms `cubic-bezier(0.22,1,0.36,1)`，透明度 260ms ease），形成从 12 点方向沿圆周扫入的效果。OpenCode 任务的 `jobStatus` 变化触发 `readJobTokens` 重新读取已结算的新 `ju`；`usage` 变化但 `tokenKey` 不变时 `grown` 保持 true，五段的 `stroke-dasharray`/`stroke-dashoffset` 和新占比平滑过渡，不清空重播入场。`prefers-reduced-motion: reduce` 时 transition 设为 `none` 并立即置 grown。
- **测试**：`test/client-ui.test.mjs` 断言 SVG `viewBox 0 0 104 104`、段为 `<circle>`、r=38、strokeWidth=18、strokeLinecap=butt、五色、入场前 dasharray 以 `0 ` 开头且 opacity 0、过渡含 `stroke-dasharray 680ms`/`stroke-dashoffset 680ms`/`cubic-bezier(0.22, 1, 0.36, 1)`；rAF 后逐段核对弧长、互补间隙与累计 `strokeDashoffset`，并确认五段弧长 + 5×1.8 间隙 ≈ 圆周。随后模拟同一任务用量从 `[1200,800,300,250,50]` 更新为 `[1800,900,400,300,100]`（总量 3500），断言 `grown` 仍为 true、总数更新为 3500、input 段弧长变为 `1800/3500×2π×38−1.8` 且相较旧弧长变化 >1，transition 保留。
- **状态**：版本递增为 `1.1.0-beta.26.12.30-9`；`npm test` 五套件全部通过，`npm pack` 产物 24 项且包含 `scripts/version.mjs`。真实窗口视觉点击验收仍未进行，本记录只覆盖自动化组件与真实 DSH slot/作用域契约核验。

## 委派防复发 guidance（2026-12-30，版本 `-10`）

- **背景**：前面几轮真实委派暴露过三类问题：worker 只回复确认语或只做复核不落代码；宽泛调研任务用 300 秒短超时被终止；一次请求在 OpenCode 会话建立前 248ms 非零退出（Windows 启动器错误）。主模型在任务书与恢复策略上需要更明确的默认规则，避免换轮后忘掉。
- **固化规则**：`index.js` 新增 `DELEGATION_RECOVERY_GUIDANCE`，同时附加到普通与强制 `opencode_run` 的 guidance（以及参数说明）：
  1. `QUALITY & RECOVERY`：只回复确认语、要求复述任务、或审查后没有实际修改，属于 INCOMPLETE；不接受、不继续追问同一个持久 lane，而是在全新 lowercase lane 用更短声明式任务书重派一次，写清第一步动作、允许修改的文件、交付物与精确验证命令；报告前核验改动与测试结果。
  2. `Timeout and startup recovery`：`timeoutMs` 按任务量分档——短检查 `60000–180000`、聚焦实现 `600000–1200000`、真正长任务省略或设 `0`；不把短超时用于宽泛探索。若调用失败发生在 OpenCode 会话建立前（spawn 失败，或早期非零退出且无 `sessionId`、无事件），换新 lane 同任务重试一次；若超时，则缩小/拆分范围或提高超时后重试，不原样重复。
  3. 选型指引补充：复杂实现或研究优先交给有能力的可见模型，而不是自动挑最便宜的；简单机械任务继续优先较轻模型。
- **Windows 启动说明**：`command` 文档补充建议：若 `.cmd` shim 引起会话建立前的早期启动失败，将 `command` 直接配置为 `opencode-cli.exe` 绝对路径以绕过 shim。
- **测试**：`test/host.test.mjs` 增加上述全部关键短语在普通与强制 guidance 中的断言，并断言 `timeoutMs` 参数描述包含三档预算与“不把短超时用于宽泛探索”；`npm test` 五套件通过。规则仍属于模型遵循的 guidance，并非 Host 会自动重派或自动改写任务；主模型需要按规则执行。

## 动效评审修复（2026-12-30，版本 `-11`）

- **评审来源**：`docs/ANIMATION-REVIEW.md` 对 `-10` 未提交改动给出有条件通过，指出四项问题：用量变化过渡在真实生命周期中基本不可达、减少动态效果只做单次读取且无自动化覆盖、入场“从 12 点连续扫入”描述与实际五段各自生长不符、数字先于圆环到达。
- **实时用量链路**：`cli.js` 的 `startCli` 新增可选 `onStdout`，运行中约每 100ms 读取累积 stdout 并仅在变化时回调；`index.js` 的 `runWorkerTask` 合并交接阶段用量与当前 `step_finish.tokens` 累计值，`launchDelegatedJob` 以 200ms 节流更新 `recentJobTokenUsage`、进度文字并重发 `/opencode` descriptor，结算时清除尾部定时器并发布最终值。`client.js` 的 Token 读取 effect 新增 `progress` 依赖，进度/状态变化即重读 `ju`；因此任务首次计量时从占位进入圆环入场，后续运行中或结算后用量变化保持展开并过渡弧长，不需要改任务状态或重新挂载。
- **减少动态效果闭环**：新增 `useReducedMotion()` hook，读取并订阅 `matchMedia('(prefers-reduced-motion: reduce)')` 的 `change`（含旧 `addListener` 回退），同时驱动圆环与菜单箭头。开启时 `ringRevealed` 首帧即完整弧长、不调度 rAF、transition 为 `none`，偏好变化立即作用于已挂载组件，关闭后不重播入场。
- **语义与文档校正**：文档和测试统一说明入场是五段在各自起点同时生长，而非单段从 12 点连续绕行；每次展开挂载重播入场；数字/图例在过渡开始时即为目标值，圆环随后追赶，作为可读性取舍记录。
- **验证**：`test/host.test.mjs` 新增运行中任务（`manualRuns`）发出首个/后续 `step_finish` 后不结算即可在描述符 `ju` 与进度中观察累计值，并验证结算保留最终值；`test/client-ui.test.mjs` 新增运行中仅进度变化触发 Token 重读与过渡、减少动态效果首帧完整且 0 次 rAF/`transition:none`、运行时切换偏好、监听释放及菜单箭头过渡测试。真实窗口目视/主题对比度验收仍未在桌面环境中完成。

## 真实窗口验收、窄栏适配与遥测诊断（2026-12-30，版本 `-12`）

- **真实窗口发现**：在运行中的 DSH Desktop 里并行委派 `motion`、`telemetry`、`ux-review` 三条 lane，并追加 `ring-smoke` 冒烟任务；Session 面板「后台任务」列出了 5 条 `kind:'opencode'` 任务且可展开自定义卡片，但 DSH Session 面板实际约 300px 宽，原先“终端输出 + 固定 142px 右列”会把任务标题与输出挤成每行数个字符。现改为全宽上下堆叠：输出在上，Token 区在下；有数据时圆环与总值/图例并排并在更窄时自动换行，空数据时显示全宽占位。`test/client-ui.test.mjs` 增加卡片 `flexDirection:column`、Token 区 100% 宽与详情区换行断言。
- **当前进程边界与重载后复验**：桌面 Renderer 会加载更新后的 `client.js`，但正在运行的 Host 插件实例仍可能是旧代码；历史 job 不会凭空出现 `ju`，卡片按设计显示“暂无 Token 明细”。`/opencode doctor` 新增 Token 遥测行（缓存条数、最近 jobId、总 Token 与步数），便于确认当前 Host 是否带新映射。随后通过官方插件管理器短暂停用并重新启用 `include:opencode-cli` 完成重载，新的多模型工具定义即时生效；以 `deepseek-v4.1-flash-fast` 运行 `ring-live`，在真实窗口展开任务卡片，实测圆环从扫入中间态过渡到完整 7,132 Token 五色圆环（输入 5.1K、输出 111、推理 118、缓存读 1.8K、缓存写 0），截图保存为 `docs/assets/token-ring-entering.png` 与 `docs/assets/token-ring-settled.png`。
- **验证**：`npm test` 五套件通过；`node --check` 与 `git diff --check` 通过；真实桌面窗口已确认 6 条委派记录、窄栏卡片输出、无数据占位与真实 Token 圆环动画及完整图例；深/浅主题、200% 缩放与系统级减少动态效果仍留作后续人工回归。

## 模型发现冷启动超时修复（2026-12-31，版本 `26.12.31-1`）

- **现场**：点击“强制委派”后菜单显示“模型发现失败，当前仅加载配置的 4 个模型。opencode models 超时（8000ms）”。强制委派命令实际成功；客户端切换后重新读取 `/opencode` 描述符并用 `applyPayload` 刷新整个菜单，因此显示了 Host 已记录的模型发现失败。
- **根因**：首次冷启动执行 `opencode models` 实测约 8103ms，刚好超过旧默认 8000ms；随后热调用约 125ms。发现超时只影响本机模型目录探测，不是强制委派或任务超时。
- **修复**：默认 `discoveryTimeoutMs` 提升到 15000ms（范围仍为 500–20000ms，`cordis.patch.yml` 随包配置同步），并在失败提示中明确“继续使用已配置模型；强制委派仍可正常使用”。如果仍超时，可点击“重试模型发现”或运行 `/opencode refresh`。
- **验证**：Host 测试断言默认发现超时为 15000ms；Client UI 断言发现失败提示不阻断强制委派且能正常切换；`npm test` 五套件通过。通过插件管理器重载 `include:opencode-cli` 后，在真实菜单中完成强制委派开启再关闭的验证，无发现失败告警，最终恢复为关闭状态。

## 空闲时切换强制委派关闭菜单修复（2026-12-31，版本 `26.12.31-2`）

- **现象**：助手正在生成回复时切换“强制委派”菜单保持打开；助手空闲时切换，菜单会直接消失。
- **根因**：切换动作执行 `/opencode force` 并回读 `/opencode` 描述符，空闲状态下 DSH 对话区/页面会发生一次自动滚动。菜单此前注册了 `window.addEventListener('scroll', …, true)`，滚动目标不在 dialog 内就调用 `setMenuOpen(false)`，因此把程序触发的对话区滚动误判为外部操作。组件重挂载的 `window.__dsh_opencode_cli_ui_state__` 恢复逻辑本身正常。
- **修复**：移除全局滚动关闭菜单的监听，保留菜单内部 `onScroll` 记录滚动位置；外部 `pointerdown`、Esc、窗口 resize 与切换会话仍会关闭菜单。菜单固定在触发按钮上方，不再受对话区滚动影响。
- **验证**：测试替身现在记录 window/document 事件监听，并让 dialog 的 `contains` 只在目标确为自身时返回 true；新增切换强制委派后派发 window scroll、菜单仍打开的断言。`npm test` 五套件通过；真实窗口打开菜单后在对话区执行滚动，菜单保持打开。
