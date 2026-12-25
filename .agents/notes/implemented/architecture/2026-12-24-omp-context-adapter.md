# Agent Note: 将 omp 的会话消息映射到压缩事件

Status: implemented

## 问题

omp 保存的会话记录、界面显示的内容和模型收到的消息并不一一对应。例如，日期和工作目录提醒可以附在用户消息开头，也可以单独发送。一条同时引用文本和图片的消息又可能被拆成两条。哪些消息应当编号，怎样避免遗漏或重复编号？

## 决策

[二叉摘要树](2026-12-22-binary-summary-tree.md)定义事件边界和压缩行为。omp 适配层在 `src/omp/history.ts`、`src/omp/serialize.ts`、`src/omp/index.ts` 和 `src/omp/settings.ts` 中识别消息来源、关联原始记录和转换请求。以下映射以 omp 19.8.12 为依据，支持目标是终端 TUI 主会话。

### 关闭 omp 原生上下文压缩

**面向终端 TUI 主会话，关闭原生压缩采用纯 Extension 方案。** 使用 omp 现有配置和公开钩子，不为此修改 omp 源码。上下文压缩由 Agent 主动调用 `compress` 完成。

`src/omp/settings.ts` 在当前会话的 settings scope 上把以下配置覆盖为 `false`，不写入用户配置：

- `compaction.enabled`
- `compaction.idleEnabled`
- `compaction.asyncEnabled`
- `compaction.midTurnEnabled`
- `compaction.supersedeReads`
- `compaction.dropUseless`
- `compaction.remoteStreamingV2Enabled`
- `compaction.experimentalContextManagement`
- `branchSummary.enabled`

即使上下文溢出或响应因长度限制中断，也不自动调用 Shake、Snapcompact、Spotlight 或由 omp 发起的服务端压缩。关闭 `supersedeReads` 和 `dropUseless` 后，旧工具结果不会被剪枝。

`input` 钩子只处理 `source === "interactive"` 的主会话输入，拦截 `/compact` 及其所有模式、`/shake` 和用于压缩的 `/handoff`，直接返回 `{ handled: true }`。带 `--local` 的 `/handoff` 仍交给 omp 导出文件。`session_before_compact` 钩子对仍经过该钩子的原生压缩请求返回 `{ cancel: true }`。

### 编号范围与消息来源

**只给 omp 在 session 中持久化、并作为会话历史长期保留在后续请求中的消息分配事件编号。** 判断依据是 omp 是否保存并重放这条消息，无需等它实际出现多次。

日期和工作目录提醒符合这两个条件。omp 将提醒正文和注入位置写入 `date-cwd-reminder` 记录，恢复会话后仍按原位置重放。`prefix` 随用户消息一起编号，`control` 作为独立的 `developer` 消息单独编号。

Persistent Thinking 的动态指令只在内存中重放。Plan Mode 和 Vibe Mode 的临时指令在退出模式时移除。适配层按 `customType` 排除 `prewalk-plan`、`vibe-mode-context` 和 `plan-mode-context`。即使 omp 保存了模式设置，也无法据此取回当时的指令原文。这些临时指令不占号、不参与压缩，由 omp 管理。

| omp `AgentMessage` 角色 | 交给压缩核心的内容 |
|---|---|
| `user` | 一条用户消息及其内嵌内容，保留合成消息的来源标记 |
| `assistant`、`toolResult` | 一次响应中的所有 `toolCall` 及各自的结果，用 `toolCallId` 与调用的 `id` 配对，保留并行调用关系 |
| `developer` | 独立的指令或通知，包括工具结果之后单独发送的 `additionalContext` |
| `custom`、`hookMessage` | 扩展消息、后台任务结果、Agent 通信、规则提醒等，保留 `customType` 和来源 |
| `bashExecution`、`pythonExecution` | 用户直接执行的命令或代码及其结果，每次执行为一条独立消息 |
| `fileMention` | 一次文件引用记录及其中的文本和媒体，保留拆分前的边界 |
| `branchSummary`、`compactionSummary` | 会话中已有的原生分支摘要和压缩摘要各自作为独立消息，沿用 omp 的 `user` 角色。插件生成的可见 `N` 节点按通用规则各占一条 `assistant` 消息 |

`display: false` 只控制界面显示，符合上述条件的隐藏消息仍需编号。`excludeFromContext: true` 的记录不进入模型上下文。重试恢复产生的隐藏助手消息、空正文的失败响应和 `errorRequiresCompaction` 响应不占号。系统提示词、工具定义和仅用于会话管理的元数据不属于会话消息。

### 事件编号与原生记录 ID

适配层在当前分支上用 `SessionEntry.id` 定位原始记录。一个 `E` 编号可以对应多条记录。例如，一次助手响应发起两个并行工具调用时，适配层用 `toolCallId` 将结果与调用配对，再把助手响应和两条结果记录的 `SessionEntry.id` 关联到同一个事件。

适配层按 `getBranch()` 返回的分支路径读取记录，只使用 `reset_boundary` 之后的记录；恢复会话或切换分支后重新计算事件编号。事件标记 `[E0]`、`[E1]`……只注入请求副本，不写入 session。

**事件原文只保存在 omp session 中。** 解压和搜索从当前分支的原生记录读取原文。插件不另存副本，以免分支切换或回退时还要同步两份历史。SQLite 只保存事件编号到原生记录 ID 的映射、摘要和节点关系。

Agent 直接调用 `decompress` 时，omp 按 `tools.artifactSpillThreshold` 处理超出阈值的文本。转存成功后，工具结果中保留预览和 `local://<id>.log` 引用，Agent 可用 `read` 分段查阅。

### 请求转换与注入

适配层从当前分支关联原始记录，跟踪消息在请求构造过程中的拆分和注入。重放同一条消息时复用原有编号。以主对话最近一次已完成请求的 `usage.totalTokens`（缺失时用 `contextTokens`）提供上下文用量，排除标题生成等辅助请求。

**消息与记录关联。** `context` 钩子不提供每条消息的会话记录 ID，因此适配层用 `SessionEntry.id` 建立事件，再按角色、时间戳、`attribution`、`customType` 和 `toolCallId` 为钩子消息寻找所属事件。`fileMention` 可能在请求中拆成 `developer` 和 `user` 两条，两条都映射到同一事件；原生摘要按 `user` 角色的时间戳匹配。日期和工作目录提醒的 `prefix` 直接写在宿主用户消息开头，`control` 则按提醒正文与独立 `developer` 消息匹配，并作为该锚点之后的新事件编号。

**尚未写入 session 的当前用户消息。** 交互式会话的 `context` 钩子可能在当前用户消息持久化之前运行，此时它还没有 `SessionEntry.id`。适配层只为本次请求暂存这类消息的正文和事件编号；若 Provider 在 `before_provider_request` 重建了同一条未标记正文，适配层按出现顺序补标。该映射只在内存中保留到本次请求，不写入 SQLite，也不另存一份原文。Provider 若改写或省略正文，这条消息可能无法补标。

**日期与工作目录提醒。** `date-cwd-reminder` 记录携带 `conversation`、`turn`、`reminder`、`placement`，必要时还有 `firstTurn` 和 `movedFrom`。`prefix` 只随所属用户事件保留；`control` 在锚点事件后插入一个独立事件。没有匹配锚点的记录不参与编号。`before_provider_request` 在原生 payload 中为同一段提醒补上编号，正文本身不改写。

**只有工具调用的助手响应。** 这类响应没有正文时，适配层在 `content` 开头插入一个只含 `[E…]` 的文本块，同时更新对应的原生文本条目，`toolCall` 的 `id`、顺序及调用与结果的配对关系保持不变。

`<system-reminder>` 的归属以实际注入记录为准，工具结果内部的规则提醒随工具结果保留。本插件自动发出的 `<context-reminder>` 作为独立 `developer` 消息注入，不分配事件编号；`context_status()` 返回的同名文本仍属于工具结果。

### 分支与回退

**按当前分支历史中的压缩操作恢复摘要树。** 创建分支或回退时，只保留截至切分点已成功的叶子创建和节点合并操作。切分点之后生成的摘要在新分支中不可见，也不能通过 `search_context` 或 `decompress` 访问。原分支的摘要树保持不变。

`session_branch` 和 fork 的 `session_switch` 会带上 `previousSessionFile`。适配层在新数据库第一次加载前，把父 session 的数据库复制到新 session 的 artifacts 目录：先写带随机后缀的临时文件，再用硬链接发布，避免 omp 异步复制 artifacts 时留下半成品。随后按当前分支过滤操作锚点。

**分支继承公共历史的编号，之后独立递增。** 新分支从切分点保留的最后一个事件编号和最后一个叶子编号分别接续。事件和叶子各自在分支内连续编号，不同分支可以复用相同的编号。适配层在 SQLite 中区分分支，Agent 使用 `E` 和 `N` 编号时无需指定分支。

### `/clear` 清空上下文

`/clear` 在当前 session 中追加 `reset_boundary`，保留会话 ID 和历史记录。清空成功后，插件重置当前摘要树和压缩提醒，事件和叶子分别从 `E0`、`N0` 重新编号。`session_clear` 和 `session_tree` 使运行时快照失效，下一次请求重新读取。

`search_context` 和 `decompress` 只能访问当前分支最近一次清空之后的内容。恢复会话时也遵守这一边界，避免重复使用的编号指向旧内容。

### SQLite 存储与清理

每个本地 session 使用独立的 SQLite 文件，保存事件编号与原生记录 ID 的映射、摘要和节点关系。数据库放在该 session 文件对应的 artifacts 目录中。例如，`abc.jsonl` 对应 `abc/context.sqlite`。数据库使用 `journal_mode = DELETE`，设置固定的 `application_id`，并用 `user_version` 标记 schema 版本。文件包含 `event_ids`、`operations` 和 `operation_events` 三张表。

通过 omp 删除 session 时，omp 会一并删除整个目录。直接从文件系统删除 session 会绕过 omp 的清理。插件在 `session_start` 时扫描 session 目录，只删除同时满足以下条件的数据库及其 `-wal`、`-shm`、`-journal` 辅助文件：

- 数据库带有本插件的 `application_id`；
- 同名的 `.jsonl` 及其 `.gz` 归档都不存在；
- 不是正在迁移的临时 staging 目录，也不是符号链接。

只有确认所属 session 已删除才清理，不把归档为 `.jsonl.gz`、正在迁移或暂时无法访问的 session 视为已删除。目录中的其他文件保持不变。数据库丢失或损坏后不从 session 重建压缩状态；存储层拒绝写入不属于本插件的数据库，也会在数据库被替换后报错。

### OpenAI Responses 和 Codex 的原生历史重放

**只在请求副本中同步改写 `content` 和 `providerPayload.items`。** 使用相同的 API、Provider 和模型时，omp 可能优先重放原生响应。只改 `content` 会使助手正文中的事件标记丢失，或让 `compress` 调用再次带上完整摘要。

`before_provider_request` 与 `context` 共用同一套事件和操作。适配层在助手正文中添加事件标记时，同步更新 `openaiResponsesHistory` 中对应的原生文本。`compress` 成功后，按本次响应中的调用 ID 找到对应的原生工具调用，在两种表示中都只将该调用的 `summary` 参数替换为 `Summary N0.`。原始 session 保留完整正文和参数，供搜索和解压使用。payload 遍历覆盖 `input`、`messages` 以及嵌套的 `body`、`request`、`params`，只改写文本条目，不触碰结构字段。

对于仍在上下文中的助手响应，适配层原样保留原生 `reasoning` 条目及其 `encrypted_content`，不改变条目顺序、调用 ID 或调用与结果的配对关系。恢复会话后仍遵守这一规则。

## 曾考虑的替代方案

**为禁用原生压缩给 omp 打补丁。** 补丁可以统一拦截直接调用和外部客户端请求，但每次升级都要维护。日常只使用终端 TUI，接受公开钩子的覆盖范围。

**保留手动 `/compact` 或溢出时的原生压缩。** 两者都可能在摘要树之外替换历史消息，使模型看到的内容与插件记录的事件范围和可见节点不再一致。

**只遍历 `context` 钩子收到的消息。** 这样会漏掉后续注入的独立提醒，也无法确认哪些消息在转换时被过滤。

**按最终请求中的角色和位置编号。** `fileMention` 可能拆成 `developer` 和 `user` 两条消息，原生摘要也会转换为 `user`。直接按位置编号会拆散同一条记录，按角色推断来源还会把摘要误认成用户输入。

**删除 `providerPayload`，让 omp 从 `content` 重建响应。** omp 写入 session 时可能省略已由原生记录保存的重复推理签名。删除原生记录会使恢复后的请求丢失加密推理内容，破坏后续推理的连贯性。

**直接用 `SessionEntry.id` 作为事件编号。** omp 的记录 ID 通常是随机生成的 8 位十六进制字符串，无法从中判断先后或相邻关系。即使选助手记录的 ID 代表整次响应，仍需关联各条工具结果。

**向 session 追加 `custom` 记录。** 每次写入映射都会移动分支末端。从原始消息处创建分支时，紧随其后的映射记录可能被切掉。独立文件让插件能保存映射而不改变分支路径。

**SQLite 文件丢失或损坏后从 session 自动重建压缩状态。** 原生记录可能缺少动态注入的消息，重放压缩调用也无法保证还原原有事件编号。插件接受这种情况下的压缩状态丢失，不维护额外的重建逻辑。

**只要摘要覆盖的事件都在新分支上，就继承摘要。** Agent 撰写摘要时可能已经看到切分点之后的消息。即使摘要只覆盖公共历史，继承它也可能把后续信息带入新分支。

## 验收场景

- 插件启用时，在终端 TUI 主会话输入 `/compact`、`/compact snapcompact`、`/shake` 或 `/handoff` 均不会中断当前响应、改写历史上下文或触发插件的 `compress`。`/handoff --local` 仍可导出文件。
- 按上述配置关闭原生压缩后，达到 omp 原生压缩阈值、进入空闲状态或收到上下文溢出错误时，omp 均不自动压缩。重复读取同一文件不会触发旧结果剪枝。插件仍按通用规则提醒 Agent。
- 用户消息带有日期前缀，正文又引用了 `<system-reminder>`，整条消息只标一次编号。压缩后按编号解压，前缀和引用都保留在原位置。
- `E5` 之后依次出现独立的日期和工作目录提醒、Persistent Thinking 动态指令、Plan Mode 临时指令和持久化的隐藏后台通知。提醒和通知分别编号为 `E6`、`E7`。退出模式或恢复会话后编号不变，`decompress("E6-7")` 只返回提醒和通知。
- 排除在上下文之外的命令记录即使已写入 session 也不占号。
- 同一分支上两次发送正文相同的用户消息，分别编号为 `E3` 和 `E7`。重试请求、恢复会话或切到其他分支再切回后，两个编号仍各自对应原来的 `SessionEntry.id`。
- 一条 `fileMention` 拆成文本和图片两条请求消息后仍只对应一个事件，解压能取回两部分。
- 若 `decompress("E0-100")` 的文本超过 omp 的工具输出阈值且转存成功，按返回的 `local://` 引用分段读取可取回预览中省略的事件。插件不要求重新指定更小的事件范围，原摘要树保持不变。
- 若 `E1` 包含一条助手响应和两条并行工具结果，三条记录的原生 ID 各不相同，模型仍只看到一次 `E1` 标记。压缩后调用 `decompress("E1")` 能取回响应、两条结果及其内嵌提醒。随后独立发送的 `additionalContext` 编为 `E2`。
- 分别用 OpenAI Responses 和 Codex 验证同模型原生重放。若 `E100` 含加密推理、助手正文和一次将 `E0-50` 压缩为 `N0` 的成功调用，下一次请求和恢复会话后的请求中，`E100` 标记都只出现一次，完整摘要只出现在 `N0`。调用的 `source` 仍为 `E0-50`，`summary` 只引用 `N0`。`E100` 的加密推理内容与改写前逐字节一致，条目顺序不变。`decompress("E100")` 仍能取回完整调用参数。
- 若 `E10` 首次将 `E0-5` 压缩为 `N0`，从 `E8` 末尾分支时，模型看到 `E0-8` 的原文，搜索和解压均无法取回原分支的 `N0`。从 `E10` 成功完成后分支时，模型看到 `N0` 和 `E6-10`。
- 若 `N0` 和 `N1` 在切分点前已创建，切分点后才合并为 `N0-1`，回退到切分点时恢复两份子摘要，原分支仍显示 `N0-1`。
- 原分支已有 `E0-100` 和叶子 `N0` 至 `N9`，在 `E50` 末尾分支时已创建 `N0` 至 `N4`。新分支的下一个事件和叶子分别为 `E51`、`N5`，原分支继续使用 `E101`、`N10`。两边各自创建的 `N5` 内容不同时，搜索和 `decompress("N5")` 只返回当前分支的内容。
- 已有 `N0` 和压缩提醒时执行 `/clear`，恢复会话后可见摘要为零，旧提醒消失。下一条事件编号为 `E0`，第一片新叶子编号为 `N0`。`decompress("N0")` 只返回新叶子覆盖的事件，`search_context` 找不到仅在清空前出现的关键词。
- 通过 omp 删除 `abc.jsonl` 后，`abc/context.sqlite` 及其 `-wal`、`-shm`、`-journal` 文件均不再存在，其他 session 的数据库保持不变。
- 插件停用期间手动删除 `abc.jsonl`，下次启动后清除对应的数据库及其辅助文件，保留目录中的其他文件。若 `abc.jsonl` 已归档为 `abc.jsonl.gz`，则保留数据库。

## 后果

- 不需要修改 omp 源码，也不需要写入用户配置；禁用开关只作用于当前 session。
- 事件编号、摘要和合并操作随当前分支的 `SessionEntry` 记录恢复；恢复会话和切换分支后按记录重新计算。交互请求中尚未持久化的当前用户消息没有记录 ID，只能靠本次请求内的暂存和正文顺序匹配，Provider 改写正文时可能漏标；原始消息只有 omp 一份副本。
- Plan Mode 的 `Approve and compact context` 和其他扩展的 `ctx.compact()` 可绕过 `input`。前台压缩在 `session_before_compact` 触发前就可能中断当前响应，直接调用 `session.shake()` 还会绕过该钩子。纯 Extension 方案不保证拦截这些调用；支持目标是终端 TUI 主会话，显式加载到其他入口时钩子仍可能运行，但原生斜杠命令的拦截只对交互式输入生效。
- 如果 Agent 持续忽略提醒，下一次请求可能超出模型的上下文窗口而失败。
- `context` 钩子没有为每条消息提供稳定的会话记录 ID。适配层用角色、时间戳、`customType` 和 `toolCallId` 匹配来源；无法匹配的消息会原样透传、不标编号，时间戳相同且其他键也相同的消息存在歧义。`compress` 找不到当前响应对应的记录时返回 `Cannot locate the current response; anchor id: …`。
- 注入发生在 `context` 钩子之后，原生 payload 的提醒只能按正文文本匹配，且只覆盖 `openaiResponsesHistory` 的文本条目；深度超过四层的嵌套结构不会被改写。
- 对 omp 19.8.12 的记录字段、`date-cwd-reminder` 结构和 payload 形状有依赖。omp 改变这些形状后，提醒可能不再编号，原生重放也可能只保留正文标记而丢失原生条目。
- 数据库丢失或损坏时压缩状态一并丢失，插件不会从 session 重建。插件启动时只清理确认对应 session 已删除的数据库；插件停用期间删除的 session 要等下一次启动才会清理。
- `decompress` 和 `search_context` 只能读取当前分支的原生记录，切分点之后的摘要或清空前的原文无法通过旧编号找回。
