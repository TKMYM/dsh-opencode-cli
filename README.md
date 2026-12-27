# OpenCode CLI bridge for DSH（Beta）

把本机 **OpenCode CLI** 接成 DSH 主模型可调用的外部执行后端。它的目标不是“多接一个工具”或“强制外派”，而是**在主模型判断值得时，把适合委派的独立实质工作直接交给 OpenCode worker，让主模型把精力留给需求判断、任务书、核验与整合**。一句话：**用可控的外派开销，换主模型的上下文、token 与注意力。**

它是把任务外派给独立 OpenCode worker 的桥，不是 DSH 内置 Agent Teams/子代理的替代品。

> 当前版本：`1.1.0-beta.1`。已验证环境：Windows 上的 DSH Desktop `0.3.0-rc.5` 与 `0.4.0-rc.1`、OpenCode CLI `2.6.7`（示例配置使用 `opencode-go` 模型）。`0.4.0-rc.1` 已完成 Host/Client 加载与真实外部 provider 调用回归；其他 DSH 版本与 Linux/macOS 尚未实机验证。

## 先看代价：省的是主模型，不是总 token

很多人的 DSH 主模型由中转站路由到能力强、单价也高的模型；OpenCode 侧则可以用独立账号和另一档模型承担杂活。本插件就是为这个分工设计的，但**它不是自动省钱器，也不保证降低总消耗**：

- **总 token 通常会增加。** 同一项工作多了 OpenCode 这个独立执行者，外派越多、并行越多，总生成量与总请求量通常越大。同一 lane 复用会话时，后续调用会携带此前上下文，OpenCode 侧的输入 token 往往随会话增长；达到预算后的模型交接还会额外消耗一次 OpenCode 调用。OpenCode 的模型、账号、额度、价格与网络都由目标机 OpenCode 配置决定；插件不统计、不限制费用，也不保证 OpenCode 一定比主模型便宜。
- **主模型仍有固定支出。** 主模型需要生成外派说明、承担开关开启时的一小段外派指引，并阅读 OpenCode 返回的结果。每次并行外派都会多一份这样的提示与回传成本。
- **主对话不会自动交给 OpenCode，但同 lane 会持续积累上下文。** 主模型仍需把目标、路径、约束、验收标准和期望输出写成自包含提示；OpenCode 不继承 DSH 当前对话、工具或子代理历史。不过同一工作线程（lane）的后续任务会复用同一个 OpenCode session，继承该 lane 之前的工作上下文与接续摘要。主模型不用重复搬运同 lane 前情，但 OpenCode 侧的上下文会越来越长，并由插件自动轮换。
- **主要节省的是主模型 token 与上下文占用，而不是总账。** 只有外派任务足够自包含、结果足够精简，并且 OpenCode 侧单价/额度更合适时，才同时省钱省量。

**开关开启时的委派许可：** 只有同时满足以下两点，主模型才可直接把任务交给 OpenCode worker 而无需先询问用户：(1) 任务足够实质，撰写任务书、等待 worker 和复核结果的开销是值得的；(2) 交付物与验收标准可以独立验证，能写清楚并据此检查结果。两项任一不满足时，由主模型直接处理，尤其是短问题、快速查询/小改动，以及需要主模型自身判断、设计或安全评估的事项；用户明确要求主模型自行判断或不委派时，该要求优先于委派许可。开关开启只是许可，不是必须外派的义务。

**开关开启时由主模型自行处理：** 不合格的任务（尤以短问题、对话式回答、判断/设计/安全取舍为典型）、需要无法通过自包含任务书与返回结果完成的实时上下文或交互的工作，以及用户明确要求主模型自身判断或不要委派的任务。合格任务的剩余部分由主模型保留：需求与验收标准、worker 任务书、结果核验、最终整合与面向用户的答复。

## 委派与并行路由策略

- **开关开启 = 有限许可。** `opencode_run` 的工具说明与 DSH tool guidance 注入的是按条件委派的路由策略：只有在任务足够实质、值得写任务书/等待/复核，且交付物与验收标准可独立验证时，才可直接委派而无需询问；否则主模型直接完成。短问题、对话式回答、判断/设计/安全取舍，以及用户明确要求使用主模型自身判断或不委派的任务，都不因开关开启而外派。
- **主模型负责判断、任务书与核验。** 主模型保留需求与验收标准、worker 任务书、最终整合和面向用户的答复；worker 返回后，主模型自行核验关键结论、改动与测试，再报告结果。每个 OpenCode 提示应短而完整，只回结论、差异摘要或文件路径。
- **只并行真正独立的合格工作；单个 lane 也完全可以。** 有多个互不依赖、各自有独立交付物且都符合条件的 workstream 时，可在同一条 assistant 消息中发出多个 `opencode_run`，每个用不同的 `lane`。只有一个合格任务就只派一个 worker，不为了凑并行数而人为拆分或强行追求最大扇出；有依赖关系的阶段保持顺序。独立工作流超过并发槽位时，先派当前能容纳的，之后随槽位释放再补派。
- **同类任务复用同一 worker。** `opencode_run` 的必填 `lane` 是小写工作线程标识。同一 Agent、同一 `lane`、同一工作目录与所选模型下，后续调用自动续接同一个 OpenCode session；同 lane 的并发调用按先进先出串行执行。不同 `lane` 的调用由 DSH 并发调度；并行写操作必须指向互不重叠的文件/目录或独立工作树。
- **后台 provider 用于异步通知。** `delegate_to_opencode` 以规范化后的任务 `description` 作为 lane 名，同一描述复用 worker，不同独立后台任务用不同描述；需要主模型继续其它工作或后台回传时使用。
- **上下文到预算自动接力。** 每个 worker 的上下文用量从 OpenCode `--format json` 的 `step_finish.tokens` 统计。默认达到 `400000` tokens 后，下一次同一 lane 的任务会先自动让旧 worker 生成一份紧凑交接摘要；随后插件新建 OpenCode session，把摘要作为新 worker 的前置上下文执行当前任务。主模型只收到当前任务的结果，不承担摘要与接力成本。旧 session 保留在 OpenCode 的归档历史中。若模型交接摘要失败，插件会用最近若干轮任务/结果生成有界机械摘要兜底。
- **失败恢复按比例取舍，不强制重试。** worker 超时、失败、被取消、返回空输出或结果不完整时，先读终态诊断（类型、lane、jobId、活动、partial text）；仅在重试、续用/调整同 lane 或改范围很可能解决诊断出的原因时才重试或继续。否则直接由主模型接手或采用其它合适方式处理，不需要先证明 worker 无能力，也没有强制重试次数或必须拆片重派的规则。
- **这是行为规则，不是 Host 强制调度。** 以上策略通过工具说明与 guidance 进入主模型上下文，插件不做语义审计，也不能在 Host 层强制模型是否发起或发起多少个 `opencode_run`。模型若不遵循，可在对话中重申，或在 persona/preset 中加入更高优先级规则；开关状态、每会话行为与既有执行机制不变。

## 功能

- 开启时通过工具描述和 tool guidance 注入按条件委派的路由策略：仅对足够实质且交付物/验收标准可独立验证的任务允许直接委派而无需询问；其余任务（尤其短问题、判断类及用户明确要求主模型自行处理的事项）由主模型直接完成；只并行真正独立的合格工作（单个 lane 亦可，不强制最大扇出）；主模型核验关键结论、改动与测试；失败按需重试或直接接手；指引随开关和可见工具集自动生效/消失。
- 输入栏右侧 `OpenCode 开/关`：只控制当前会话的 `opencode_run` 与 `delegate_to_opencode`。关闭后两项从可见列表消失，后续调用被拦截，当前会话已经启动的 CLI 调用会被中止；其他会话不受影响。
- `▾` 次级菜单：同一开关 + CLI 调用模型单选。主列表只列出“显示设置”里勾选的模型，单选即切换实际调用模型，只改变 OpenCode CLI，不改变 DSH 主模型。
- **全部模型发现与两级选择**：`discoverModels:true` 时把本机 `opencode models` 的完整目录带入插件；随包配置 `includeDiscovered:true`，本机目录为 43 个模型，初始只显示显式配置的 4 个。点开 `▾` 中的“显示设置 4/43”可逐项勾选哪些模型出现在调用列表，支持“显示全部可用”和“恢复默认显示”；返回上一层后点击单选项才决定实际调用哪个模型。隐藏模型不能被 `/opencode model` 或 Host 选为调用模型；当前调用模型始终锁定保留，需先切换才能隐藏。显示设置按会话保存在 live Host 内存，重启后回到配置的默认显示集合。
- 所选模型同时用于主模型的 `opencode_run` 工具与 external provider 的 `delegate_to_opencode`；工具参数只能选 lane，不能覆盖用户选择。模型或工作目录改变会成为新的 worker 键，不会把旧模型/目录的会话混进来。
- **持久 worker 会话**：每个 `opencode run` 客户端进程仍会在单次调用后退出，但对话上下文保存在 OpenCode 后台服务的 session 中，由同一 lane 的下一次调用续接。新会话以 `--archived` 创建，避免污染 OpenCode 常规会话列表；DSH 主对话历史不会自动注入 worker，worker 只累积自己 lane 的任务、结果与接续摘要。
- **自动上下文轮换**：`rotateAtTokens` 默认 `400000`，`handoffTimeoutMs` 默认 `60000`。预算用尽后下一次调用自动执行模型交接、开新 session 并携带摘要；交接失败退回最近轮次的机械摘要。旧 session 不自动删除，由 OpenCode 侧保留。示例 `opencode-go` 目录的 43 个模型里，33 个窗口 ≥1,000,000，沿用 `400000`（约 38%–40%）；其余 10 个 20 万–50 万窗口模型由随包 `rotateAtTokensByModel` 按约 40% 分别设为 `80000`、`104857`、`160000`、`172800`、`200000`。调高会减少交接次数但增加 OpenCode 侧长上下文 token 消耗；新增其它小窗口模型时要补充覆盖预算。
- `opencode_run` 声明并发安全：不同 lane 可由 DSH 并行调度，同一 lane 由插件串行排队；`delegate_to_opencode` 通过 DSH external provider 异步管理，多个不同 lane 可在后台并行并异步回传结果。关闭开关、会话销毁或插件卸载会同时取消正在运行的进程和排队中的同 lane 调用。
- **DSH 原生后台任务状态与错误反馈**：每次 `opencode_run` 或 `delegate_to_opencode` 真正开始前，都会在 DSH `ctx.jobs` 注册一个 `kind:opencode`、`owner:当前会话` 的任务，标签为 `OpenCode 委派 · lane · 模型`（后台 provider 标为“OpenCode 后台委派”）。DSH 原生“后台任务”界面和 `job_list` 可看到 `running`；运行中进度会更新为“正在委派到 OpenCode CLI”或“正在生成上下文交接摘要”。完成时输出写入任务记录并显示“委派完成”；CLI 超时、非零退出、启动失败会立即落为 `failed`，`detail` 直接带退出码和错误/输出摘要，输出面板保留有界输出；关闭开关、取消或卸载会落为 `killed`。插件内部登记了收集等待，内置 job 工具不会再把已返回的前台结果重复通知给主模型。任务登记失败时不会偷偷启动一个用户看不见的 CLI。
- **前后台共享终态，失败不再伪装成空成功**：`timeout`、`cancel`、`nonzero`、`signal`、`spawn` 会经 `OpenCodeDelegationError` 抛给 `opencode_run`，由 DSH 标记为 `isError:true`；后台 job 与前台错误来自同一个 `terminal` 对象。完整诊断包含失败类型、`timeoutMs`、lane、jobId、模型、是否已启动 CLI、总运行时长、退出码／终止信号、sessionId、stderr 尾部、已收到的 partial assistant text，以及 `step_start`/`step_finish` 轮次、按 callID 去重的工具调用次数/名称、reasoning/text 事件数与最后活动时间。reasoning 和工具原始内容仍不回传。正常退出 0 且没有 text 时返回明确的“worker 正常结束但最终输出为空（empty）”，不当作失败也不与超时混淆；已有 partial text 的超时仍保留文本并明确标注任务未完成。省略 `timeoutMs` 或设为 `0` 仍不安装计时器。
- 默认任务调用 **不限时**（`timeoutMs: 0` 不创建计时器）；显式正数才限时，没有 600 秒硬上限。自动交接摘要另有 `handoffTimeoutMs` 上限。调用方取消、关闭会话开关、会话销毁、插件卸载或 Host 退出仍会终止进程。
- 启动时执行有界的 `opencode models` 探测：把发现的模型加入可选目录，显示设置里可勾选；菜单标记本机不可用的模型，`/opencode doctor` 给出 CLI、目录/显示数量、按模型覆盖预算、超时与诊断。

## 安装（另一台电脑）

1. 目标机具备兼容的 DSH（`engines.dsh`: `^0.3.0-rc.5 || ^0.4.0-rc.1`）。
2. 安装 OpenCode CLI，确保 **DSH Host 进程** 的 PATH 能解析 `opencode --version`；否则把配置 `command` 改成绝对路径。
3. 在目标机完成 OpenCode 自己的登录/provider 配置，使 `opencode models` 能看到你要用的模型，`opencode run --model <id>` 能正常调用。本插件依赖 OpenCode `2.6.7` 验证过的 `--format json`、`--session`、`--archived` 与后台服务持久会话；本插件不携带账号/API key。
4. 取得插件目录：`git clone <你的 GitHub 仓库地址> dsh-opencode-cli`，或下载仓库源码 ZIP 并解压。如果用 `npm pack` 生成的发布包（例如作为 GitHub Release 附件上传，文件名形如 `local-dsh-opencode-cli-1.1.0-beta.1.tgz`），解压该 tarball。仓库根目录（或解压后的目录）本身就是插件包。在 DSH 的插件界面选择添加本地插件目录，启用 `@local/dsh-opencode-cli`，新建或刷新会话。
5. 确认模型可用性：先运行 `opencode models`。默认配置的 4 个初始显示模型来自开发示例的 `opencode-go` 模型目录，其它账号的可用列表可能完全不同。随包 `includeDiscovered:true` 会把本机发现的全部模型加入目录：打开 `▾` → “显示设置”，可勾选自己账号实际可用/想展示的模型，再返回单选项调用。若默认模型在该账号不可用，可按目标机输出修改 [cordis.patch.yml](cordis.patch.yml) 的 `model` / `models`，并给小于约 100 万窗口的模型在 `rotateAtTokensByModel` 里补充约 40% 窗口的预算；`/opencode doctor` 可检查实际状态。

插件为零运行时依赖的纯 ESM，不含原生二进制或绝对路径。不要复制开发机的 DSH profile 或 `node_modules` junction；它们由目标机 DSH 安装时生成。

## 多版本兼容策略

不绕过 DSH 的兼容性检查，也不把 `engines.dsh` 写成 `*`：装载器在加载前拒绝未知的破坏性版本是必要的 fail-fast。本插件采用与常见插件生态（VS Code 扩展的 `engines` + 能力检测、ESLint/Babel 插件的 peer range + 适配层）相同的分层做法：

1. **清单声明 API 契约范围，不逐版本枚举。** `engines.dsh: "^0.3.0-rc.5 || ^0.4.0-rc.1"` 表示已验证的 0.3 与 0.4 契约线；未来的 0.4.x 补丁/预发布也落在范围内，不需要每出一个版本就改清单。0.5.0 起会被 DSH 主动拒绝，直到在升级指南、单元测试和真机冒烟中核对并显式放宽范围。
2. **Host 按能力探测。** 激活前通过 `missingHostCapabilities(ctx)` 检查实际使用的服务方法；未来移除或改名时直接报出缺失的 `service.method`，不会静默启动后在调用中崩溃。业务逻辑不散落 `if (version === ...)`；真出现契约分叉时只在边界适配器里处理。
3. **Client 按调用时解析变化的服务名。** 静态 `inject` 只保留稳定的 `slots`、`remote`；命令服务在调用时依次解析 `remote:commands`（0.4+ 规范键）、`remote.commands`（0.3 旧键）和 `ctx.remote.commands`（基座回退）。这样同一份 `client.js` 不依赖某一版的点号/冒号键名，也不会在服务暂未就绪时永久卡死。
4. **升级流程固定。** 新 DSH 版本先跑 `npm test` 与 `npm pack --dry-run`，再在隔离 profile 中重载插件、检查 Host 行/Client slot、跑一次真实 provider 调用；兼容则放宽 `engines.dsh` 并补记录，不兼容则加适配器或发新的插件主版本/维护分支。若某个版本线 API 不兼容，宁可让装载器拒绝旧包，也不隐藏告警。

## 命令

- `/opencode on|off|status|toggle`
- `/opencode model <id>` 或 `/opencode model`
- `/opencode show <id>` / `/opencode hide <id>`（从当前会话菜单增删显示项；当前调用模型锁定保留）
- `/opencode visible [all|default|reset|<id> …]` / `/opencode shown`（查看或批量设置显示集合；批量设置自动保留当前调用模型）
- `/opencode doctor`（诊断 CLI、会话状态、模型可用性、超时、worker 上下文预算与交接策略）

## 配置摘要（`cordis.patch.yml` 的 `opencode-cli` row）

`command`、`model`、`models: [{id,label}]`（初始显示集合与默认标签）、`providerName`、`cwd`、`timeoutMs`（默认 0 不限时）、`rotateAtTokens`（未覆盖模型的 worker 上下文预算，默认 400000）、`rotateAtTokensByModel`（按模型 id 覆盖预算；随包为 10 个小窗口模型提供安全值）、`handoffTimeoutMs`（自动交接摘要超时，默认 60000ms）、`maxOutputBytes`、`discoverModels`（默认 true）、`discoveryTimeoutMs`（默认 8000）、`includeDiscovered`（默认 false；true 时把本机发现的其他模型加入可选目录，是否符合条件由每个会话的显示设置决定）。

## 测试

```powershell
npm test
# 或分别运行：
node test/host.test.mjs
node test/process-timeout.test.mjs
node test/client.test.mjs
```

自动化测试还覆盖：按条件委派的工具描述与 guidance 契约（开关开启仅授予有限委派许可、足够实质且交付物/验收标准可独立验证两项条件、否则主模型直接处理短问题/判断类、用户明确要求主模型自行判断或不委派时覆盖、只并行真正独立合格工作且单个 lane 亦可、不强制最大拆解/扇出、主模型核验关键结论/改动/测试、失败按比例重试或直接接手且无强制重试/无“先证明无能力”要求、旧默认/首要外派与强制扇出措辞移除、package/locale 描述同步）；同一 lane 的第二次调用续接同一 `--session` 而不新建；不同 lane / 不同 Agent / provider 不同 description 的 worker 隔离；同 lane FIFO 串行且取消排队者不会启动 CLI；全局与按模型上下文预算、达到预算后先生成交接摘要再用新 session 携带摘要接力、模型摘要为空时退回有界机械摘要；不同 lane 或不同 Agent 可同时在跑；关闭、会话销毁、插件卸载会取消运行中与排队中的调用；模型目录/显示集合/当前模型不变量；并发开关/切模型命令串行化；相对 `cwd` 按会话目录解析；真实委派任务登记为 DSH job，运行进度、完成输出、非零退出失败、启动失败、取消与登记失败不启动 CLI；工具描述、guidance、retire 文本与并发安全声明符合预期；Client 命令服务跨 0.3/0.4 键名解析；Host 能力探测。终态专项测试覆盖无 text 超时、部分 text 后超时、正常空输出、非零退出、signal 终止、CLI 不存在与 spawn 抛错、provider 超时、超时后同 lane 恢复、显式超时实际生效、`timeoutMs` 省略/0 不限时，以及真实子进程的超时终止、PID 回收和 partial stdout/stderr 保留。

发布前还实际验证了隔离真实 DSH Host + Edge 的菜单点击/切换/会话隔离，以及默认 DeepSeek 与菜单所选 Kimi 的真实 CLI 调用。**这些历史实机记录对应持久 worker 修订之前的版本。本次修订用真实 OpenCode CLI 2.6.7 探针确认了新会话创建、同 session 续接、JSON 文本/会话/token 字段与临时会话清理；完整的持久 worker 轮换在真实 DSH Host 中尚未重跑实机验收，也未测量真实主模型外派率、总 token 或费用变化。**最终同步到单一工作区副本后又通过插件的 `opencode_run` 真实外派了两轮只读文件审计，OpenCode 实际调用 shell、glob、grep、read 并返回结果；两轮上下文均未达到新旧轮换阈值，模型摘要交接仍由受控回归测试覆盖。新增模型显示设置与原生 job 状态后，真实 `delegate_to_opencode` 后台调用被内置 `job_list` 观察为 `running`，完成后被 `job_output` 读回实际审计结果及“委派完成”状态；最终重载后用 `opencode_run` 复核配置的任务也被内置 `job_list`/`job_output` 正确记录。完整架构、发布边界与验证记录见 [docs/DETAIL.md](docs/DETAIL.md) 和 [CHANGELOG.md](CHANGELOG.md)。

另完成一次 **920 秒（15 分 20 秒）长调用实测**：默认不限时路径穿过真实 DSH 工具管道/浏览器 RPC，持续心跳连续、越旧600/900秒无断开并成功返回。该次用受控长时 CLI 替身验证超时与传输，不是模型推理15分钟；真实模型调用另行实测。

## 已知边界

- 开关、模型、显示集合与 worker 映射保存在 live Host 内存中；DSH 重启/Agent 销毁后回到默认开启、默认模型和配置的默认显示集合，lane→session 映射、当前上下文计数与待交接摘要也不跨重启恢复。OpenCode 侧已归档的旧 session 仍留在 OpenCode 存储中；DSH 后台任务记录也是进程内记录，终端状态的测试或历史任务会留在任务列表中，直到 Host 重启或界面清理。
- 与 DSH 的交互依赖 `0.3.0-rc.5` / `0.4.0-rc.1` 的 module-loader、Client slots 与 `commands.list` descriptor 形态；`0.4` 会把客户端 legacy 点号关联服务键归一化为冒号键（`remote.commands` → `remote:commands`）。后续大版本仍应重新回归测试。
- UI 文案目前为中文；无 DSH Config schema 校验（代码做防御归一化）。
- OpenCode 的认证、模型权限、费用与网络可用性由目标机 OpenCode 本身决定。
- 委派路由策略是主模型遵循的默认行为规则，不是 Host 强制调度：开关开启只是允许按条件直接委派，不要求外派；插件不做语义审计，也不能在 Host 层限制外派次数或判断任务是否“足够实质且可验证”。模型若不遵循，可在对话中重申；长期可在 persona/preset 中加入更高优先级规则，或用评测数据衡量外派率与总成本。指引本身占用少量主模型输入 token；每次外派与并行都会增加总 OpenCode token/请求量，是否净省取决于任务规模、回传长度与两边模型价差。
- 上下文预算按 OpenCode `step_finish` 的 `input + cache.read + cache.write + output + reasoning` 近似估算，不等同于厂商精确计费。全局 `400000` 面向 ≥100 万窗口的目录模型；随包 `rotateAtTokensByModel` 按示例环境 OpenCode `/api/model` 元数据为 10 个较小窗口模型设置约 40% 的预算。模型目录或可用窗口变化后应重新核对覆盖表；调高会增加 OpenCode 侧长上下文 token 消耗。输出被截断且没拿到最终 usage 时会保守触发轮换。
- 自动交接依赖旧 worker 还能完成一次摘要生成；模型调用失败、超时或返回空文本时使用最近 4 轮的有界机械摘要，可能丢失更早的细节。旧 session 不会自动删除，需在 OpenCode 侧自行管理存储。
- `delegate_to_opencode` 用规范化后的 `description` 作为 lane；同一工作线程的描述应保持稳定，不同独立任务应使用不同描述，否则会共享上下文或串行排队。
- 不同 lane 可并行调度不等于任务隔离：多个 OpenCode 进程共享目标工作目录，只应并行互不依赖的只读任务或明确隔离的目录/工作树；并发写同一文件可能冲突。
