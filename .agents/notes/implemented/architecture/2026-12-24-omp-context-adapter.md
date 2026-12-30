# Agent Note: 将 omp 的会话记录映射到可恢复的上下文

Status: implemented

## 问题

omp 保存的会话记录、界面显示的内容和模型收到的消息并不一一对应。日期和工作目录提醒可以附在用户消息开头，也可以单独发送。一条引用文本和图片的消息可能被拆成两条。工具结果还可能晚于助手回复写入。怎样在切换分支、恢复会话和重放历史时保持相同的消息归属？

## 决策

[二叉摘要树](2026-12-22-binary-summary-tree.md)定义通用的节点和工具语义。[按 Step 压缩长会话](2026-12-25-step-based-context-compression.md)取代了按事件注入前缀和改写原生回复的规则。此处保留 omp 19.8.12 的来源判断、分支隔离、存储和原生压缩边界。自动管理覆盖[各 Agent 的独立会话](2026-12-26-agent-session-isolation.md)，手动命令和用量显示仅适用于终端 TUI 主会话。

`packages/omp` 以 `omp-linon` 注册扩展。它负责把 omp 原生消息转换成核心可处理的记录，并在 `packages/omp/src/prompts.ts` 中维护终端命令反馈。[按版本发布的 npm 分发](../process/2026-12-30-omp-npm-distribution.md)将共享核心与适配层打包成单个包，运行时由 omp 提供宿主模块。

### 关闭 omp 原生压缩

适配层使用公开 Extension 钩子，避免让另一套摘要流程在插件之外改变历史。`packages/omp/src/settings.ts` 在当前会话的 settings scope 覆盖以下开关，值均为 `false`，不改动磁盘配置。

- `compaction.enabled`
- `compaction.idleEnabled`
- `compaction.asyncEnabled`
- `compaction.midTurnEnabled`
- `compaction.supersedeReads`
- `compaction.dropUseless`
- `compaction.remoteStreamingV2Enabled`
- `compaction.experimentalContextManagement`
- `branchSummary.enabled`

独立关闭 `supersedeReads` 和 `dropUseless` 可以阻止旧工具结果在压缩开关检查之前被剪枝。终端主会话通过 `input` 钩子复用无参数的 `/compact`，作为手动重建的唯一入口。命令在会话空闲时执行，避免在工具结果尚未到齐时改变展示。带参数的 `/compact`、`/shake` 和用于压缩的 `/handoff` 仍被拦截。`/handoff --local` 仍交给 omp 导出文件。`session_before_compact` 对经过该钩子的原生压缩请求返回 `{ cancel: true }`。

### 手动重建后的用量

`/compact` 只改变下一次请求采用的历史展示。上一次请求返回的用量仍包含刚刚被摘要替换的原文。为让用户立即看到重建效果，适配层使用当前模型的 omp `Tokenizer` 估算系统提示词、工具定义和重建后保留的全部消息。原文中包含工具调用和结果时，只有仍出现在模型上下文里的部分计入估算。

omp 19.8.12 的扩展接口能读取用量，不能直接设置状态栏和 `/context` 的总量。适配层在一次同步的用量查询中取得当前 `AgentSession`，随即恢复原型方法并核对会话归属。随后只在该会话上临时提供估算值。其他读取同一会话用量的组件也会看到估算值，包括 omp 在下一次请求前为新增消息计算输入用量的环节。插件不改写历史回复里的 `usage`。

主会话收到下一条回复后就恢复 omp 的计算，无需等工具执行完毕。即使请求中断或没有返回用量，也要撤下本次估算，避免后续新增消息一直沿用旧数值。

### 用持久化记录判定来源

`packages/omp/src/history.ts` 按 `getBranch()` 读取当前路径，只使用最近一次 `reset_boundary` 之后仍能作为会话历史重放的记录。已有原生压缩记录的会话按当前模型可读取的压缩边界处理。`SessionEntry.id` 标识原始记录，`toolCallId` 把工具结果关联到对应的调用。一次同时使用两个工具的助手回复和两条结果共有三个原生记录 ID，只占一个 Step。

| omp 消息 | 在上下文中的归属 |
|---|---|
| `assistant`、`toolResult` | 回复及其全部工具结果组成一步。没有工具调用的回复单独成步 |
| `user` | 真实用户消息进入 Gap，切断叶子范围。合成消息按来源判断 |
| `developer` | 独立指令或通知进入 Gap，包括工具返回后单独发送的 `additionalContext` |
| `custom`、`hookMessage` | 持久化的扩展消息、后台任务结果和规则提醒按原始消息保留 |
| `bashExecution`、`pythonExecution` | 命令和结果随所属记录一起读回 |
| `fileMention` | 拆分为文字和媒体后仍关联原记录 |
| `branchSummary`、`compactionSummary` | 原生摘要在请求中可能表示为 `user`，保持 Harness 来源 |

`display: false` 只控制界面显示。`excludeFromContext: true` 的记录、重试恢复中被隐藏的助手回复、空正文的失败响应及 `errorRequiresCompaction` 响应不参与编号。系统提示词、工具定义和管理元数据不属于会话消息。Persistent Thinking 的临时指令不随历史持久化。Plan Mode 和 Vibe Mode 退出时会移除临时提示，适配层排除 `prewalk-plan`、`vibe-mode-context` 和 `plan-mode-context`。

日期与工作目录提醒通过 `date-cwd-reminder` 记录定位。`prefix` 随宿主消息读回，`control` 作为独立提醒处理。正文恰好引用 `<system-reminder>` 不改变消息边界。插件自动发出的 `<context-reminder>` 和 `<context-rebuilt>` 只随展示状态保存，不进入原始会话，也不参与检索或解压。`ctx_status` 返回的文本仍是工具结果。

### 生成请求并读取原文

`context` 钩子没有为每条消息提供稳定的记录 ID。适配层依据顺序、角色、时间戳、消息来源和工具调用 ID，关联请求消息与原生记录。当前用户消息即使还没有写入 session，也无需临时分配编号。每步完成后追加独立的 `developer` 标记。对于只有工具调用的回复，也要等全批结果都出现后再追加一次。新生成的摘要在重建时才可能以单独的 `assistant` 消息进入历史。

[分级重建提醒](../feature/2026-12-27-agent-initiated-context-rebuild.md)在触发它的输入之后追加。即使当前用户消息尚未写入会话，后续请求也要让提醒留在该消息与下一次助手回复之间，避免把提醒挪到模型已经给出的回复之后。

同模型重放时，OpenAI Responses 和 Codex 可能优先读取 `providerPayload.items`。在助手正文中插入标记需要同时改写原生项，还可能改变此前的请求前缀。独立标记让保留的回复、工具参数、调用顺序和推理项可以原样重放。原始 `encrypted_content` 保持不变也不保证 Provider 会在重建后继续使用全部推理。

`packages/omp/src/serialize.ts` 从原生记录读取文本，`packages/omp/src/media.ts` 只从本次解压返回的记录中取回已保存的图片。原始消息只在 omp session 中保存一份。超长文本按 `tools.artifactSpillThreshold` 由 omp 处理，转存成功后可通过 `local://<id>.log` 分段读取。

### 估算请求大小

omp 的公开接口没有提供下一次请求的精确输出上限。适配层采用 omp 的 `outputFitHeadway` 预留输出空间。已知当前 Agent 上次对话请求的用量时，新增的工具结果和用户输入按文本的 UTF-8 字节数除以 4 估算。图片等非文本内容未计入这个增量，重建后仍需根据该 Agent 的实际用量判断是否提醒。

重建时按[额外原文预算](2026-12-26-original-text-token-budget.md)逐片比较原文与摘要的占用。对同一模型的回复，优先使用该步的 `usage.output`。缺少有效的输出用量或切换模型时，用当前模型的 `Tokenizer` 估算重放成本。工具结果和独立消息也按当前模型计数。逐步用量只用于本次选择，不写入 SQLite。

为使手动和自动重建选中相同的原文，两者都按当前模型的默认重放规则估算候选成本。`/compact` 更新总用量时使用当前会话的分词器，计入整次请求。会话能否重放原生推理记录也会影响这次估算。因此，状态栏显示的用量变化可能与各片叶子估算的成本之和不同。

辅助请求只沿用当前展示，不更新所属会话的请求时间和提醒状态。适配层结合当前会话的 `agent_start`、`agent_end` 和 omp 的 `isSideRequestStart` 标记识别对话请求。若其他扩展在同一轮中发出未标明来源的请求，公开钩子可能无法区分。

### 分支、回退和清空

**按操作发生的时间恢复。** `s10` 首次总结 `s0-5` 时，从 `s8` 分支不能访问该摘要。它可能包含 `s9` 才出现的内容。切分点后发生的合并和修正也不能改变较早分支的检索结果。保留的公共历史继承原编号，新分支在此基础上继续编号。即使两条分支都有 `n5`，各自的正文也只在相应分支可读。

[暂存叶子摘要](../feature/2026-12-29-pending-step-summaries.md)和正式提交可能发生在不同的 Step。分支切在两次操作之间时，只继承暂存范围和当时的正文。后续补齐缺口时，各分支独立分配节点 ID。即使另一条分支已有同号 Step，也要按各自的原生记录和操作来源判断能否继承。

`session_branch` 和 fork 产生的 `session_switch` 提供 `previousSessionFile`。适配层可以从父会话继承数据库，随后按当前路径筛选记录。复制时通过临时文件发布完整数据库，避免读到 omp 异步复制 artifacts 时留下的半成品。

`/clear` 保留会话 ID 和历史文件，追加 `reset_boundary`。新历史从 `s0`、`g0`、`n0` 开始，摘要树、展示和提醒状态与之前隔离。`session_clear` 和 `session_tree` 会使运行时快照失效。恢复会话仍受当前分支和清空边界限制。

### SQLite 与清理

每个本地 session 的数据库放在对应的 artifacts 目录中，例如 `abc.jsonl` 对应 `abc/context.sqlite`。`packages/omp/src/store.ts` 使用固定的 `application_id` 确认归属，以 `user_version` 区分存储格式。存储内容包括原生记录映射、摘要操作和展示状态。模型已见的摘要与最新正文可以不同，恢复时需要同时区分这两者。

打开已有数据库时，先校验归属、版本和表结构。校验失败就停止写入，避免把损坏的摘要树当作空树继续编号。节点的[消息覆盖范围](2026-12-27-demand-driven-summary-tree.md#用户消息随其后的回应进入-l2)由层级和 Step 范围确定。

恢复展示时，当前分支上的真实请求才可为下次合并提供展示记录。仅在本地执行 `/compact` 不增加已展示节点。

摘要树和展示状态分别读取。引入分级提醒后，展示快照记录当前轮次已发出的最高提醒级别。旧快照无法提供这个信息，插件跳过旧快照，继续读取同一数据库中有效的摘要和修正记录。没有可用快照时重新选择展示，之前的提醒进度和首次展示记录不再沿用。

通过 omp 删除 session 时，omp 一并删除整个目录。手工删除会话后，插件在后续 `session_start` 扫描会话目录。只清理能够确认属于插件且同名 `.jsonl` 和 `.jsonl.gz` 都不存在的数据库及其 `-wal`、`-shm`、`-journal` 文件。符号链接、迁移中的临时目录、归档会话和其他文件不清理。无法确认会话已删除时保留数据库。

## 曾考虑的替代方案

**为禁用原生压缩给 omp 打补丁。** 可以覆盖更多入口，但每次升级都要维护。主要使用终端 TUI，接受公开钩子的覆盖范围。

**让 `/compact` 或溢出处理继续调用原生压缩。** 两者都可能在摘要树之外替换消息，导致模型所见历史偏离插件记录的范围。复用命令入口仍能保留统一的原文和摘要选择规则。

**只在命令反馈里打印估算值。** 状态栏和 `/context` 会继续显示旧用量，用户无法从日常查看的位置判断本次重建释放了多少空间。

**只依赖 `context` 收到的消息，或按最终角色与位置编号。** 前者看不到后续注入的提醒。后者会把拆分的 `fileMention` 当成多条原始消息，还可能把原生摘要或标记误认为真实用户输入。

**删除 `providerPayload` 并从 `content` 重建回复。** omp 持久化时可能省略已有原生副本的重复推理签名。删除原生项可能导致恢复会话后丢失加密推理。

**直接向 Agent 暴露 `SessionEntry.id`。** 随机 ID 不能表示相邻关系，也无法单独标识含多个工具结果的一步。把来源 ID 留给适配层可以让 Agent 使用连续范围。

**把映射写入 session 的 `custom` 记录。** 每次写入都会移动分支末端。从原始消息处分支可能切掉紧随其后的映射。独立数据库可以避免修改原生路径。

**丢失数据库时自动重建摘要树。** 原生会话未必保留所有历史内容和展示决策。缺少插件数据时接受压缩状态丢失，避免重新分配后把旧编号指向其他摘要。

**只要摘要覆盖的原文仍在分支上就继承。** 摘要作者可能已经看到切分点之后的消息，因此还需检查写入操作自身的位置。

## 后果

- 无需修改 omp 安装文件或用户配置。Plan Mode 的 `Approve and compact context`、直接调用 `ctx.compact()` 或 `session.shake()` 仍可能绕过输入拦截。部分入口会在 `session_before_compact` 之前打断前台响应。
- 用量显示依赖 omp 将扩展的同步查询转交给当前会话。升级 omp 时需要核对这条调用路径。`/context` 按原始会话分摊各分类的占比，明细仍可能列出已被摘要覆盖的消息。
- 原生记录和模型输入之间的对应关系依赖 omp 的重放规则。来源字段相同的重复消息可能有歧义。Provider 还可能改变角色或合并多条消息。公开钩子不能强制所有接口保留相同的传输结构。
- 插件不额外备份原文。原始消息已被上游截断时，解压只能返回现有记录。SQLite 损坏、缺失或迁移时未复制 artifacts 会影响压缩状态恢复。
- 重建只能调整已有摘要与原文的展示。持续忽略提醒、工具返回超大结果或没有足够摘要时，下一次模型请求仍可能超出窗口。
