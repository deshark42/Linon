# Agent Note: 用独立 Git 分支分发 omp 插件

Status: implemented
Archived: 2026-12-30

## 问题

Linon 在同一仓库里维护[通用核心](../architecture/2026-12-22-binary-summary-tree.md)和 [omp 适配层](../architecture/2026-12-24-omp-context-adapter.md)。`omp plugin install github:deshark42/Linon#omp` 用 `#omp` 选择 Git 引用，再从该引用的根目录读取插件清单。它无法借此选择 `master` 里的 `packages/omp`。即使安装根包成功，缺少 `omp.extensions` 时也不会加载工具。

## 决策

`master` 保存工作区源码，`omp` 分支的根目录就是可安装的 `omp-linon` 包。发布内容只有清单、完整的 `LICENSE` 和未压缩的 `dist/index.js`。清单的 `main` 与 `omp.extensions` 指向同一文件。包名和版本来自 `packages/omp/package.json`。版本保持 `0.1.0`，每次发布用 Git 提交标识对应的源码。

构建时将 `@linon/core` 合入入口，去掉对工作区链接的依赖。`@oh-my-pi/*` 模块由运行插件的 omp 提供。这样终端命令读取的 Agent 注册表与宿主维护的是同一份，插件也无需另外安装一套 SDK。

发布前把打包结果复制到工作区之外，用独立的 omp 配置安装，核实六个上下文工具均可用。这样可以发现本地 `node_modules` 掩盖的依赖缺失，以及只安装了包却没有加载扩展的情况。验证失败时保留上次发布结果。内容没有变化时跳过提交。

## 曾考虑的替代方案

**在工作区根目录注册所有插件。** 各 Harness 对清单、入口和依赖的要求可能不同。把它们集中在一个根包里，会让安装一个插件的用户同时承担其他适配层的依赖。

**分别发布 npm 包。** 可以独立安装，但要维护包名、发布凭据和版本发布流程。omp 已支持按 Git 引用安装，当前只需维护一个仓库。

**直接复制 `packages/omp`。** 目录里的 `workspace:*` 依赖只有在工作区中才有对应的核心包。把构建推迟到用户安装时，还要求安装环境具备构建工具并允许运行安装脚本。

## 后果

- 用户用一条命令即可安装插件。开发和测试仍然直接使用工作区源码。
- 分发分支由工作流生成。直接在该分支修改代码会在下次发布时丢失。
- 宿主需要提供插件导入的 SDK 子路径。更换 SDK 时应通过实际工具加载验证这些路径，单独通过 TypeScript 检查不足以说明宿主能加载入口。
