# Linon

Linon 帮助 Agent 在长会话中保留近期原文，逐层概括更早的交流。Agent 可以提前写好摘要，等到需要重建上下文时，插件再用摘要替换部分历史。这样可以继续复用已发送的请求前缀。Agent 随时可以取回原文，核对用户要求和当时的决策理由。

设计依据见 [Step 与展示策略](.agents/notes/implemented/architecture/2026-12-25-step-based-context-compression.md)、[二叉摘要树](.agents/notes/implemented/architecture/2026-12-22-binary-summary-tree.md)、[额外原文预算](.agents/notes/implemented/architecture/2026-12-26-original-text-token-budget.md)、[原文选择算法](.agents/notes/implemented/architecture/2026-12-26-time-weighted-original-selection.md)和 [omp 上下文适配](.agents/notes/implemented/architecture/2026-12-24-omp-context-adapter.md)。

## 快速开始

当前支持 [omp](https://github.com/can1357/oh-my-pi)。需要 Bun 1.4.4 或更新版本，以及 omp 19.8.12。先克隆仓库并安装依赖。

```sh
git clone https://github.com/deshark42/Linon.git
cd Linon
bun install --frozen-lockfile
```

`bun install` 不是可选的准备步骤。插件在运行时使用 `@oh-my-pi/pi-coding-agent` 的子路径导入（设置注册表、会话历史辅助函数等）；omp 会优先把这类导入解析到宿主自带的 SDK，编译版 omp 找不到宿主文件时会回退到 checkout 的 `node_modules`，所以依赖目录必须存在。入口由 `package.json` 的 `omp.extensions` 指向 `./src/omp/index.ts`，无需构建。

选择一种方式加载入口：

```sh
omp -e ./src/omp/index.ts  # 仅本次命令
omp plugin install .       # 链接当前仓库，之后启动的会话可用
```

`omp plugin install .` 会把当前目录链接到 omp，改动 `src/` 后新会话直接生效。Linon 在 omp 中的注册名是 `linon`，卸载时运行 `omp plugin uninstall linon`。

支持的安装形态是上述 checkout 链接安装。本包为 `private`，不发布到 npm，也不支持 npm/git 打包安装：打包产物不会包含 devDependencies，编译版 omp 的 SDK 子路径回退将无法工作。

## 每个 Agent 管理自己的上下文

主 Agent 和通过 `task` 或 `eval` 启动的子代理都会在各自的会话里自动管理上下文，嵌套子代理也一样。正常加载插件后无需为子代理另行配置。每个会话使用相同的预算设置，按自己的模型窗口、用量和已完成步数决定何时提醒和重建。

例如，主 Agent 完成了 8 步，子代理完成了 40 步。若双方都没写过摘要，默认只有子代理收到首次日常摘要提醒。子代理调用 `ctx_rebuild()` 也只重建自己的上下文。两边都可以创建 `n0`，但 `ctx_zoom`、`ctx_search` 和 `ctx_revise` 只能访问调用者当前分支上的历史。需要转交给另一个 Agent 的信息，应在消息里写出结论和依据。

标题生成等辅助请求不增加步数或重置提醒。休眠子代理被唤醒时继续使用自己的会话记录。如果唤醒请求缺少上下文管理指令，插件会在请求中补上，原始记录保持不变。详见[各 Agent 的会话边界](.agents/notes/implemented/architecture/2026-12-26-agent-session-isolation.md)。

## 关闭原生压缩

只有能使用 `ctx_note` 的会话才由插件接管。插件在当前会话中临时关闭以下设置，不写入全局或项目配置。

- `compaction.enabled`
- `compaction.idleEnabled`
- `compaction.asyncEnabled`
- `compaction.midTurnEnabled`
- `compaction.supersedeReads`
- `compaction.dropUseless`
- `compaction.remoteStreamingV2Enabled`
- `compaction.experimentalContextManagement`
- `branchSummary.enabled`

接管期间，omp 不会因达到原生阈值、空闲或上下文溢出而自动压缩，也不会剪枝旧工具结果。插件会取消经过 `session_before_compact` 的原生压缩请求。在终端主会话中，插件还会拦截带参数的 `/compact`、`/shake` 和用于压缩的 `/handoff`。`/handoff --local` 仍会导出文件。

如果宿主禁用 `ctx_note`，插件在下次启动 Agent 或处理压缩请求时重新检查权限，撤回自己对该会话的设置覆盖。之后由 omp 按会话设置处理压缩和命令。重新启用工具后，插件可以再次接管。

## 查看当前会话的统计

在主会话或聚焦的子代理聊天框中完整输入 **`/ctx-stats`**，按 Enter。这个命令由插件直接处理，不出现在 omp 的命令补全列表中。插件只在终端显示当前分支的两项统计，不发起模型请求，也不把命令或结果写入对话。主会话不累计子代理的用量。

要查看子代理，输入 `/subagents`，按 `1` 切到代理列表，选中目标后按 Enter 聚焦到它的会话，再输入 `/ctx-stats`。**不要在活动页的记录查看器里输入命令**，那里的消息框会把文本直接发给子代理。

```text
Compression cost (summaries)  ~4,820 tokens
Cache hit rate  87.50%
```

两项统计都从本分支上一次 `/clear` 之后开始累计。重建上下文不会清零。压缩成本只估算 `ctx_note` 和 `ctx_revise` 提交的摘要正文，包括分支中保留的失败尝试。推理、工具封装和后续输入不计入这项估算。缓存命中率用缓存读取量除以未缓存输入、缓存写入与缓存读取之和。有输入但没有命中时显示 `0.00%`，没有可用输入数据时显示 `unknown`。详见[会话统计](.agents/notes/implemented/feature/2026-12-27-context-usage-statistics.md)。

## 手动重建上下文

在终端主会话空闲时输入 **`/compact`**，不带参数。插件立即按当前预算重新选择一次摘要和原文，无需等待提醒。命令只使用主会话已有的摘要，不请求模型，也不改写会话原文。下一次发消息时，模型就会看到重建后的上下文。运行中的子代理继续独立工作。

插件用当前模型的 omp `Tokenizer` 估算重建后的全部上下文，包括系统提示词、工具定义和保留的消息。命令反馈会标明这是估算值，状态栏和 `/context` 顶部的总用量随之更新。`/context` 中的分类明细仍由 omp 按会话原文分摊，可能列出已被摘要覆盖的工具结果。

主会话收到下一条回复后，显示恢复使用模型返回的实际用量。若请求中断或模型没有返回用量，改由 omp 自行估算。

手动和自动重建使用相同的选择规则。若尚无摘要，或所有候选原文都能保留，重建后用量可能没有下降。

## Agent 怎样保存和找回历史

一次助手回复及其全部工具调用和结果合为一个 Step。没有调用工具的回复也算一步。模型会在每步结束后看到独立标记，例如 `<step-end id="s0" />`。用户消息不占步数，跨轮对话连续编号。

例如，用户提出问题，Agent 完成 `s0`、`s1`，用户补充要求，Agent 再完成 `s2`。这条补充要求位于 `g2`，即已有两步完成时的消息间隔。`g0` 表示第一步之前的消息。

| 工具调用示例 | 结果 |
|---|---|
| `ctx_status()` | 查看最近一次对话请求的用量、可见摘要数、待总结的起点、暂存范围和合并预告 |
| `ctx_note({source: "s0-1", summary: "已确定按月汇总，币种待确认。"})` | 保存第一片叶子 `n0`，保留用户补充要求的原文 |
| `ctx_note({source: "s2", summary: "已改用人民币。"})` | 保存第二片叶子 `n1` |
| `ctx_note({source: ["n0", "n1"], summary: "用户补充要求以人民币结算，已按月汇总。"})` | 把两个子节点和中间的用户原话一起概括为 `n0-1` |
| `ctx_zoom({target: "n0-1"})` | 依次返回 `n0` 的摘要、两片叶子之间的原话和 `n1` 的摘要 |
| `ctx_zoom({target: "s0-2"})` | 取回三步原文及其间的消息。只查补充要求可用 `ctx_zoom({target: "g2"})` |
| `ctx_search({keyword: "人民币", page: 1})` | 只查当前可见摘要覆盖的原文和下级摘要。按字面匹配，区分大小写，每页最多 10 条，较新的在前 |
| `ctx_revise({target: "n1", summary: "已确认以人民币结算，换算日期仍待确认。"})` | 用完整的新正文替换 `n1`，返回新正文的 token 用量。如果已有祖先摘要，还会列出其正文，供 Agent 判断是否也需修正 |
| `ctx_rebuild()` | 请求在本次回复的所有工具完成后、下一次模型请求前，用已保存的摘要和原文重建当前分支的上下文 |

每片叶子覆盖连续的 Step，不能跨越真实用户消息。Agent 可以先总结较晚的步骤。插件从 `s0` 开始，按历史顺序给正式提交的叶子编号，并按[下一次重建的需要](.agents/notes/implemented/architecture/2026-12-27-demand-driven-summary-tree.md)提示 Agent 准备父摘要。

- **叶子（L1）**记录 Agent 说了什么、做了什么，以及范围内的独立 Harness 消息。
- **两片叶子的父摘要（L2）**按先问后答的顺序纳入每片叶子前面的消息。即使摘要提到首条用户消息，插件也始终保留它的原文。Agent 可以在同一回复里提交两片叶子和对应的 L2。
- **从 L3 起**，只合并当前能同时看到、且预演下次重建时需要的一对子摘要。

`ctx_note` 保存成功时返回节点 ID 和这份摘要的正文用量。如果还需要合并，最后一条结果会列出待合并的节点，每行一对。下面的例子中，保存 `n3` 后有两组节点可以合并。

```text
Saved n3 (128/256 tokens).

Pending merges:
n0, n1
n2, n3
```

把一行中的两个 ID 按顺序传给 `source`，例如 `["n0", "n1"]`。`ctx_status` 会把当前待合并的配对和保存下一片叶子后才可合并的配对分开列出。例如，`After saving n3:` 下的配对需要先保存 `n3`。没有配对的区块会省略。

主动查询只返回状态正文。自动提醒会用 `<context-reminder>` 标签包裹正文和相应的操作建议。预演、写入和修正都不会改写已经发给模型的历史。

`ctx_search` 只从可见摘要向下查找已收起的内容。例如，展示 `n0-1` 时，`n0` 和 `n1` 的摘要及原始 Step 都可以搜索。两者之间的用户消息 `g2` 仍在最近 10 条内时，搜索跳过它。它移出保护范围且被摘要替换后，才会出现在结果里。`ctx_zoom` 可随时按编号读取原文或展开摘要。

[搜索结果](.agents/notes/implemented/feature/2026-12-27-search-result-sources.md)会标明来源。例如 `s43 [read src/session.ts:120-350]: …class SessionRevision…` 表示当时读取了这个范围。核对当前内容时应直接查看文件。每条摘录最多 200 个 Unicode 码点，包含省略号，编号和来源另计。

检索 Step 原文时，`ctx_search` 跳过上表中所有上下文工具的调用和结果。例如，同一步里同时调用了 `read` 和 `ctx_zoom`，搜索仍能找到 `read` 读到的内容和助手的分析。要查看这一步的全部调用和结果，可以用 `ctx_zoom` 直接读取该 Step。

[系统提示词和工具说明](src/prompts.ts)引导 Agent 用一句话或一段话保留继续交互所需的信息。**每份摘要正文最多 256 tokens**。`ctx_note` 创建叶子或合并子节点、`ctx_revise` 修订摘要时，都按当前模型的 omp 分词器逐份检查。自动添加的节点 ID 和 Step 范围不计入上限。

超限时，工具会显示正文用量和上限，例如 `270/256 tokens`。Agent 可以精简摘要，或把较长的 Step 范围拆成多份摘要。范围跨越用户消息时，`ctx_note` 会指出拆分位置和建议的范围。每个调用单独报告结果，失败不会截断正文、占用节点编号或覆盖旧摘要，同批其他有效调用仍可成功。恢复会话和切换模型时，已保存的摘要保持原样。

当 omp 无法精确分词时，例如使用 Gemini 4 的估算器时，插件按 UTF-8 字节数作为 token 数的保守上界。成功回执用 `≤` 标注上界。此时可能提前拒绝摘要，错误信息也会标明使用了上界。

插件默认每完成 **40 步**提醒 Agent 整理一次摘要。发出日常提醒或正式提交叶子后，从下一步重新计数。只暂存、修订或删除摘要不重置计数。

### 先总结后面的 Step

假设 `n0` 已覆盖 `s0-5`。Agent 提交的 `s6-12` 超长，后面的 `s13-20` 和 `s21-25` 都合格。后两次调用会返回 **`Pending`**，插件在当前分支暂存这两份正文，不占用节点编号。Agent 下一次只需补交 `s6-12`，插件就会按顺序保存三份摘要。

```text
Saved n1 (185/256 tokens).

Automatically saved:
n2: s13-20
n3: s21-25

Pending merges:
n0, n1
n2, n3
```

`ctx_status` 和自动提醒会列出暂存范围。重建时这些 Step 仍保留原文。`ctx_zoom` 按范围读取原文，`ctx_search` 不检索暂存正文。只有叶子可以暂存。

**`ctx_revise` 的 `node` 参数已改名为 `target`。** 对正式节点传入节点 ID，对暂存摘要传入完整的 Step 范围。`summary` 必填。

- `ctx_revise({target: "s13-20", summary: "用户已确认结算日期。"})` 替换这份暂存摘要。若同批补齐前面的步骤，插件自动提交更新后的正文。
- `ctx_revise({target: "s13-20", summary: null})` 仅删除这份暂存摘要。正式节点不能删除。

若改为补交 `s6-15`，写入成功后会整份丢弃与之重叠的 `s13-20` 并报告该范围。Agent 接下来要从 `s16` 继续。若新请求也只能暂存，则保留已有摘要，拒绝与它重叠的新请求。同批互相重叠的新暂存请求、对同一份暂存摘要的多次修订或删除都会失败，其他调用照常处理。详见[暂存叶子摘要](.agents/notes/implemented/feature/2026-12-29-pending-step-summaries.md)。

## 什么时候重建上下文

**Agent 可以随时调用 `ctx_rebuild()`。** 例如，一项调查刚结束时，Agent 可以在同一回复里保存结论并请求重建。插件等所有工具执行完毕后再选取历史，同批成功写入的摘要都能参与选择。无需先收到提醒、写新摘要或完成合并，也没有冷却时间。只写入摘要不会触发重建。

插件按模型窗口扣除 omp 输出预留量后的可用输入预算，计算两个阈值，并在系统提示词中告知 Agent。

- **首次提醒**默认取可用输入预算的 75% 和 128,000 tokens 中较小的值。插件保留当前展示，提醒 Agent 选择重建时机。
- **强制重建**取可用输入预算的 90% 和 192,000 tokens 中较小的值。预计下一次请求达到这个用量时，插件直接用已有摘要重建，无须额外请求模型。若首次提醒点设得过高，强制重建仍优先执行。

例如，可用输入预算为 256,000 tokens 时，插件依次在 128,000、160,000、176,000、184,000 tokens 提醒，在 192,000 tokens 强制重建。一次跨过多级只发最高一级提醒。如果恰逢日常提醒到期，也只发一条。重建后重新判断用量。详见[分级提醒与强制重建](.agents/notes/implemented/feature/2026-12-27-agent-initiated-context-rebuild.md)。

切换模型或两次对话请求间隔超过 72 小时，插件也会在下一次请求前重建。恢复同一模型的会话时，如果间隔不超过 72 小时，也没有其他触发条件，就沿用上次的展示状态。

重建后的请求带有一条 `<context-rebuilt>` 通知，说明部分历史可能已改用摘要展示。手动执行 `/compact` 后，通知随下一次对话请求发给模型。后续请求沿用这条通知，直到再次重建时用新通知替换它。通知不重置日常摘要提醒的计数。

### 重建后能看到哪些文件记录

通知里的[文件工作集](.agents/notes/implemented/feature/2026-12-27-file-working-set.md)默认列出当前 Agent 在本分支最近 **32 次**成功的文件 `read`、`edit` 和 `write`。插件直接使用会话记录，无需重新打开文件。即使某一步只剩摘要，Agent 仍能看到 Step ID、工具名、路径和当时提供的操作意图。读取时指定的行号范围也会保留。文件后来可能已更改，行号以读取时为准。

较新的 Step 排在前面，同一步内按调用顺序展示。重复读取同一文件分别计数，一次多段读取或多文件编辑各算一次。单独读取目录、搜索、给其他 Agent 发消息的 `write` 和失败的调用都不占名额。没有符合条件的操作时，通知会省略这一部分。

一次 `read` 同时包含文件和目录时，omp 的历史记录可能缺少各项的类型标记，目录路径也可能随文件一起列出。

## 重建时保留哪些原文

**首条用户消息和最近 10 条用户消息始终保留原文。** 同一间隔中的多条用户消息分别计数，首条也在最近 10 条里时只显示一次。即使最近的请求已经写进父摘要，Agent 仍能核对用户原话。这些消息和所有未摘要的 Step 都不扣额外原文预算。

每份摘要要在原位置独立进入过一次模型请求，才能由父摘要替换。写好摘要、只展示 Step 原文或连续执行本地 `/compact` 都不能跳过这一层。插件优先用其他可合并的配对释放名额。配对不够时，可见摘要数量可以暂时超过软预算。

**默认可额外使用 8,000 tokens 保留整片原文。** 预算只扣除原文比对应叶子摘要多占的部分。例如，原文占 1,200 tokens、摘要占 200 tokens，保留原文就扣 1,000 tokens。系统提示词、工具定义、基础摘要和未摘要历史都在这份预算之外。预算设为 0 时，比摘要短或等长的原文仍可保留。

插件按原文长度和新近程度比较不同组合。一次很大的工具输出可能只留下摘要，前后较短的回复仍能保留原文。每片叶子要么展示完整原文，要么展示摘要。父摘要覆盖的历史不会同时展开。

默认以最新完成的 Step 为基准，距离达到 100 步时，该步不再贡献保留价值。整片叶子的最后一步也过期后，下一次重建才会因年龄收起整片原文。暂停会话不增加步数。

写好摘要后，原文仍可参与选择。只有在重建时实际用摘要替换了原文，后续重建才会在当前分支一直收起这段原文，即使提高预算也一样。Agent 可以用 `ctx_zoom` 取回细节。

## 调整预算

在启动 omp 的环境中设置以下变量。例如，想把额外原文预算减半，同时让较早的原文更久地参与选择，可以运行以下命令。

```sh
OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS=4000 OMP_CONTEXT_RETENTION_HORIZON=150 omp -e ./src/omp/index.ts
```

| 环境变量 | 默认值 | 含义 |
|---|---:|---|
| `OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS` | `8000` | 相对叶子摘要允许额外保留的原文 tokens，取非负整数 |
| `OMP_CONTEXT_RETENTION_HORIZON` | `100` | 原文价值衰减至零的距离，单位为 Step，取正整数 |
| `OMP_CONTEXT_VISIBLE_SUMMARIES` | `96` | 重建时选择摘要节点的软预算 |
| `OMP_CONTEXT_FILE_OPERATIONS` | `32` | 重建通知中最多展示的文件读写调用次数，取正整数。通知计入上下文用量，不扣额外原文预算 |
| `OMP_CONTEXT_REMINDER_STEPS` | `40` | 两次日常摘要提醒之间的步数，与原文预算独立 |
| `OMP_CONTEXT_THRESHOLD_RATIO` | `0.75` | 首次重建提醒占可用输入预算的比例，大于 0 且不超过 1 |
| `OMP_CONTEXT_THRESHOLD_TOKENS` | `128000` | 首次重建提醒的绝对上限，单位为 tokens |

## CLI 限制

- 自动管理需要 omp 加载扩展并允许 Agent 使用 `ctx_note`。在 Plan Mode 下，omp 通常会禁止新子代理使用扩展工具。这些子代理无法生成摘要，也可能继承父会话关闭原生压缩的设置。
- `/btw` 和临时顾问没有独立的扩展实例。插件不改变 omp 授予它们的工具权限。
- 原生压缩命令的拦截仅适用于终端主会话的交互式输入。ACP、RPC、SDK 等入口可直接调用宿主功能。
- Plan Mode 的 `Approve and compact context`、其他扩展直接调用的 `ctx.compact()` 和 `session.shake()` 可以绕过插件拦截。
- 插件根据上次请求的用量和新增文本估算下一次请求的大小。图片、附件和分词差异都可能造成偏差。未总结的 Step 始终保留原文，即使强制重建也无法保证下一次请求一定能放进模型窗口。
- 日期和工作目录提醒、原生历史重放依赖 omp 19.8.12 的记录结构。标记在 omp 消息层使用 `developer` 角色，具体模型接口可能转换角色或合并消息。

## 数据与清理

插件将压缩状态保存在各自会话的 artifacts 目录。例如，主会话 `abc.jsonl` 使用 `abc/context.sqlite`，子会话 `abc/Scout.jsonl` 使用 `abc/Scout/context.sqlite`。恢复子会话会接续它自己的摘要和提醒进度。没有会话文件时，状态只保留在内存中。

插件保存原生记录的映射、摘要树、暂存摘要、修正和展示状态，原文由 omp 保存。暂存摘要随分支恢复，没有过期时间。分支只能访问切分点之前继承的内容及本分支后续的记录。`/clear` 之后重新从 `s0` 和 `n0` 编号。通过 omp 删除会话会一并删除整个目录。

直接从文件系统删除会话时，插件在下次 `session_start` 扫描并清理仅带本插件标记、且同名 `.jsonl` 与 `.jsonl.gz` 都不存在的数据库及其辅助文件；归档为 `.jsonl.gz`、正在迁移的目录和其他文件不会被删除。

从分级提醒功能上线前的版本升级时，当前数据库中已有的摘要和修正记录仍可使用。旧的展示快照会被跳过，插件重新选择要展示的历史，重新计算提醒进度。首次请求的缓存命中率可能因此下降。

插件只打开属于当前会话、格式受支持的数据库。版本不符或表结构损坏时，插件拒绝写入，保留原文件。数据库丢失后，插件不会从会话记录推断原有摘要和展示状态。

## 许可证

本项目采用 [MIT + No Capture License（MITNC-1.1）](LICENSE)。`NC` 代表 No Capture。许可允许符合条件的个人和组织商用、修改和分发，排除条款见第 2 节。

## Agent Notes

Agent Note 是 agent 编写的 RFC 式文档，记录一项长期决策背后的理由和被否决的备选方案。契约见 [`.agents/notes/README.md`](.agents/notes/README.md)；归档和推送前检查分别遵循 [`.agents/skills/archive-agent-notes/SKILL.md`](.agents/skills/archive-agent-notes/SKILL.md) 与 [`.agents/skills/pre-push-checks/SKILL.md`](.agents/skills/pre-push-checks/SKILL.md)。

## 仓库结构

```text
AGENTS.md        agent 指令：契约指针、命令与检查选择
.agents/         Agent Notes 契约、笔记树与技能
scripts/         笔记门禁：路径/类别、头部/章节、封存归档
src/             插件源码：压缩核心、存储与 omp 适配
tests/           bun:test 单元与集成测试
package.json     插件入口、依赖、bun test/typecheck 与 npm run verify 聚合
tsconfig.json    src 与 tests 的严格类型检查配置
```

## 命令

```sh
bun install --frozen-lockfile # 安装依赖：运行时 SDK 子路径、TypeScript、Bun 类型
bun run typecheck             # src 与 tests 的严格类型检查
bun test                      # 单元测试与集成测试
npm run verify                # 全部门禁：路径/类别、头部/章节、封存归档
```

- `npm run verify-agent-note-classification` —— 笔记路径与类别。
- `npm run verify-agent-note-format` —— 笔记头部与必需章节。
- `npm run verify-archived-agent-notes` —— 封闭归档树、元数据与仅追加的 manifest。
- `npm run verify-archived-agent-notes -- --write` —— 归档后把新的封存记录追加到 `.agents/notes/archived/manifest.json`；不要手改该文件。
