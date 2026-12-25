# omp-context-tree

omp-context-tree 是一个使用二叉摘要树的 omp 上下文压缩插件。Agent 根据对话内容主动压缩不再需要完整细节的早期交流，之后可以按需逐层取回原文。仓库同时用 Agent Notes 记录实现背后的长期决策。

设计与实现记录：

- [二叉摘要树](.agents/notes/implemented/architecture/2026-12-22-binary-summary-tree.md)
- [omp 上下文适配](.agents/notes/implemented/architecture/2026-12-24-omp-context-adapter.md)

## 快速开始

需要 Bun 1.4.4 或更新版本，以及 omp 19.8.12。在本仓库的 checkout 中先安装依赖：

```sh
bun install --frozen-lockfile
```

`bun install` 不是可选的准备步骤。插件在运行时使用 `@oh-my-pi/pi-coding-agent` 的子路径导入（设置注册表、会话历史辅助函数等）；omp 会优先把这类导入解析到宿主自带的 SDK，编译版 omp 找不到宿主文件时会回退到 checkout 的 `node_modules`，所以依赖目录必须存在。入口由 `package.json` 的 `omp.extensions` 指向 `./src/omp/index.ts`，无需构建。

选择一种方式加载入口：

```sh
omp -e ./src/omp/index.ts          # 仅本次命令
omp plugin install <本仓库路径>     # 链接 checkout，之后启动的会话可用
```

`omp plugin install` 对本地路径按链接方式注册，不复制源码；改动 `src/` 后新会话直接生效。移除用 `omp plugin uninstall omp-context-tree`。

支持的安装形态是上述 checkout 链接安装。本包为 `private`，不发布到 npm，也不支持 npm/git 打包安装：打包产物不会包含 devDependencies，编译版 omp 的 SDK 子路径回退将无法工作。

支持目标是终端 TUI 主会话。启用时它在当前会话内关闭 omp 原生压缩，并拦截交互式输入中会改写历史的命令。

## 关闭原生压缩

关闭只发生在当前会话，使用运行时 settings 覆盖，不写入全局或项目配置：

- `compaction.enabled`
- `compaction.idleEnabled`
- `compaction.asyncEnabled`
- `compaction.midTurnEnabled`
- `compaction.supersedeReads`
- `compaction.dropUseless`
- `compaction.remoteStreamingV2Enabled`
- `compaction.experimentalContextManagement`
- `branchSummary.enabled`

达到原生压缩阈值、空闲或上下文溢出时，omp 都不会自动压缩，也不会剪枝旧工具结果。插件还会拦截交互式输入中的 `/compact`（含各模式）、`/shake` 和用于压缩的 `/handoff`；`/handoff --local` 仍会导出文件。仍经过 `session_before_compact` 钩子的原生压缩请求会被取消。

## 工具与编号

启用后，主会话提供四个工具：

- `compress({ source, summary })` —— `source` 是连续事件范围字符串（如 `"E0-5"`）或两个相邻同级节点的编号数组（如 `["N0", "N1"]`），`summary` 由 Agent 撰写；成功结果包含生成的节点编号。
- `decompress({ target })` —— `target` 是节点编号（`"N0-1"`）、事件编号（`"E5"`）或事件范围（`"E5-8"`），返回摘要或原文。
- `search_context({ keyword, page? })` —— 在原文和各级摘要中按字面匹配关键词，`page` 可选页码。
- `context_status()` —— 查询上下文用量、可见摘要数量和下一次压缩的起始事件。

事件按当前分支的会话顺序编号 `E0`、`E1`……，叶子节点按创建顺序编号 `N0`、`N1`……，父节点用覆盖的首尾叶子命名（例如 `N0-1`）。叶子只能从上一片叶子之后连续创建。摘要树没有深度上限，原始会话消息只有 omp 保存的一份，插件只记录事件到原生记录的映射。

**可见摘要至少有 16 份时，才能合并时间顺序上第一对相邻且同级的摘要。** 例如，`N0` 到 `N15` 都可见时，只能合并 `N0` 和 `N1`。合并后剩 15 份，等新增 `N16` 后才能合并 `N2` 和 `N3`。

新增叶子后若满足合并条件，插件会发出 `<context-reminder>`。上下文长度也会触发提醒，从 96,000 tokens 开始，每 16,000 tokens 一档。每次成功压缩后，按首次反映结果的用量重新选择下一档。没有可合并的摘要时，提醒只建议概括早期交流。Agent 自行决定何时压缩。

## CLI 限制

- 支持目标是终端 TUI 主会话，ACP、RPC、SDK 等入口未作为支持目标。显式加载到 print、SDK 等入口时扩展钩子仍可能运行，但原生斜杠命令的拦截只对交互式输入生效。
- Plan Mode 的 `Approve and compact context`、其他扩展直接调用的 `ctx.compact()` 和 `session.shake()` 可以绕过插件拦截。
- Agent 持续忽略提醒时，下一次请求仍可能超出模型上下文窗口。
- 日期和工作目录提醒、原生历史重放依赖 omp 19.8.12 的记录与 payload 结构；无法匹配来源的消息会原样透传、不标编号。

## 数据与清理

每个会话的压缩状态保存在该会话对应的 artifacts 目录中的 `context.sqlite`（例如 `abc.jsonl` 对应 `abc/context.sqlite`），其中只有事件映射、摘要和节点关系。通过 omp 删除会话会一并删除该目录。

直接从文件系统删除会话时，插件在下次 `session_start` 扫描并清理仅带本插件标记、且同名 `.jsonl` 与 `.jsonl.gz` 都不存在的数据库及其辅助文件；归档为 `.jsonl.gz`、正在迁移的目录和其他文件不会被删除。

数据库丢失或损坏后不会从 session 重建压缩状态，插件也不会写入不属于它的数据库。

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
