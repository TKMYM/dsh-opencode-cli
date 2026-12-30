# Changelog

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
