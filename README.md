# Linon

*Never lose the thread.*

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/deshark42/Linon/blob/master/LICENSE)

Linon 为 AI Agent 提供**可逆的上下文压缩**，让 Agent 能够在同一段对话中持续工作。

![Linon 演示如何生成和合并摘要、找回原文，以及在会话增长到 2,000 条记录时保留 96 份摘要和 8 条近期原文](https://raw.githubusercontent.com/deshark42/Linon/master/docs/assets/linon.gif)

随着对话的推进，Agent 会主动将相关的内容整理成摘要。相邻的摘要可以进一步合并，逐渐形成一棵二叉树。

Agent 可以自行决定何时重建上下文。在此之前，已经生成的摘要不会替换原文，从而尽可能复用 Prompt Cache。

重建后，较早的历史以更概括的形式呈现，近期的交流则保留更多细节。需要时，Agent 可以搜索历史记录，或沿着摘要树逐层展开，找回最初的原文。

## 安装到 omp

Linon 通过 npm 包 `omp-linon` 分发。

```sh
omp plugin install omp-linon
```

重启 omp 后即可使用。Linon 会在接管的会话中临时关闭 omp 的原生自动压缩，不修改全局或项目配置。

此前从已退役的 `#omp` 分支安装的用户，请先卸载旧插件再执行上面的安装命令。

[omp 使用指南](https://github.com/deshark42/Linon/blob/master/docs/omp.md) · [常用命令](https://github.com/deshark42/Linon/blob/master/docs/omp.md#日常使用) · [调整预算](https://github.com/deshark42/Linon/blob/master/docs/omp.md#调整预算) · [上下文工具参考](https://github.com/deshark42/Linon/blob/master/docs/context.md)

如需卸载，运行以下命令。

```sh
omp plugin uninstall omp-linon
```

## 许可证

[MIT + No Capture License（MITNC-1.1）](https://github.com/deshark42/Linon/blob/master/LICENSE)
