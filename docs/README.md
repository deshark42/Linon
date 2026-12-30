# Linon 开发与维护指南

[omp 使用指南](omp.md)介绍插件安装、终端命令和预算设置。[上下文工具参考](context.md)说明 Agent 怎样保存、合并、检索和修订摘要。

## 本地开发

工作区使用 Bun 1.4.4 和 omp SDK 19.8.12。Agent Notes 检查脚本需要 Node.js 22.18 或更高版本和 npm。

在仓库根目录安装依赖，直接从源码加载扩展。

```sh
bun install --frozen-lockfile
omp --no-extensions -e ./packages/omp/src/index.ts
```

`--no-extensions` 关闭本次启动的扩展自动发现，显式指定的 `-e` 入口仍然生效。这样可以避免本地源码和已安装的插件重复注册工具和会话钩子。

## 仓库结构

Linon 使用 Bun workspaces。每个 Harness 的插件都有独立的入口、注册名和依赖，通过 `@linon/core` 共享摘要与展示策略。新增适配层时，宿主 SDK、消息转换和会话存储留在对应的插件包里。

```text
packages/
  core/          @linon/core，摘要树、检索、原文选择、展示策略和模型提示词
  omp/           omp-linon，omp 扩展、SQLite 存储和终端命令
.agents/         Agent Notes 契约、笔记树与技能
.github/         GitHub Actions 工作流
docs/            开发与维护指南、上下文工具参考
scripts/         插件构建、发布和 Agent Notes 检查脚本
tests/           bun:test 单元与集成测试
package.json     工作区声明和仓库级命令
tsconfig.json    工作区、测试和构建脚本的严格类型检查配置
```

[系统提示词和工具说明](../packages/core/src/prompts.ts)由核心提供。[终端命令反馈](../packages/omp/src/prompts.ts)由 omp 适配层提供。

## omp 集成边界

只有允许使用 `ctx_note` 的会话才由插件接管。插件临时关闭以下会话设置，不写入全局或项目配置。

- `compaction.enabled`
- `compaction.idleEnabled`
- `compaction.asyncEnabled`
- `compaction.midTurnEnabled`
- `compaction.supersedeReads`
- `compaction.dropUseless`
- `compaction.remoteStreamingV2Enabled`
- `compaction.experimentalContextManagement`
- `branchSummary.enabled`

插件取消经过 `session_before_compact` 的原生压缩请求。命令拦截限于终端主会话的交互式输入。ACP、RPC 和 SDK 可以直接调用宿主功能。Plan Mode 的 `Approve and compact context`、其他扩展调用的 `ctx.compact()` 和 `session.shake()` 都可能绕过拦截。

如果宿主禁用 `ctx_note`，插件在下次启动 Agent 或处理压缩请求时重新检查权限，撤回自己对该会话的设置覆盖。重新启用工具后，插件可以再次接管。Plan Mode 下的子代理可能继承父会话关闭原生压缩的设置，同时又没有使用扩展工具的权限。

标题生成等辅助请求不增加步数或重置提醒。休眠子代理被唤醒时继续使用自己的会话记录。如果唤醒请求缺少上下文管理指令，插件会在请求中补上，原始记录保持不变。

日期和工作目录提醒、原生历史重放依赖 omp 19.8.12 的记录结构。Step 标记在 omp 消息层使用 `developer` 角色，具体模型接口可能转换角色或合并消息。适配规则见 [omp 上下文适配](../.agents/notes/implemented/architecture/2026-12-24-omp-context-adapter.md)、[各 Agent 的会话边界](../.agents/notes/implemented/architecture/2026-12-26-agent-session-isolation.md)和[会话统计](../.agents/notes/implemented/feature/2026-12-27-context-usage-statistics.md)。

## 检查

在仓库根目录按改动范围选择检查。开发时可以给 `bun test` 指定测试文件。

```sh
bun run typecheck
bun test tests/omp-extension.test.ts
bun test
npm run verify
```

`bun run typecheck` 做静态类型检查。`bun test` 不带文件名时运行全部单元和集成测试。`npm run verify` 依次运行三项 Agent Notes 检查。

| 命令 | 检查内容 |
|---|---|
| `npm run verify-agent-note-classification` | 笔记路径与类别 |
| `npm run verify-agent-note-format` | 笔记头部与必需章节 |
| `npm run verify-archived-agent-notes` | 封存目录、元数据与仅追加的 manifest |

## 构建和发布

在仓库根目录运行以下命令，生成 `dist/omp/` 并用独立的 omp 配置验证六个上下文工具能否加载。

```sh
bun run build:omp
bash scripts/check-omp.sh
```

[`master` 上的发布工作流](../.github/workflows/publish-omp.yml)在检查通过后才更新 `omp` 分支。该分支只存放 `package.json`、`LICENSE` 和 `dist/index.js`。修改源码请在 `master` 上进行。分支用途和依赖边界见[分发决策](../.agents/notes/implemented/process/2026-12-29-omp-distribution.md)。

## Agent Notes

Agent Notes 记录长期决策的理由和被否决的备选方案。写作和分类遵循 [Agent Notes 契约](../.agents/notes/README.md)。按[归档流程](../.agents/skills/archive-agent-notes/SKILL.md)封存笔记后，运行 `npm run verify-archived-agent-notes -- --write` 追加封存记录，避免手改 manifest。推送前按[检查指南](../.agents/skills/pre-push-checks/SKILL.md)选取验证范围。

理解核心策略可以从 [Step 与展示策略](../.agents/notes/implemented/architecture/2026-12-25-step-based-context-compression.md)、[二叉摘要树](../.agents/notes/implemented/architecture/2026-12-22-binary-summary-tree.md)、[额外原文预算](../.agents/notes/implemented/architecture/2026-12-26-original-text-token-budget.md)和[原文选择算法](../.agents/notes/implemented/architecture/2026-12-26-time-weighted-original-selection.md)读起。
