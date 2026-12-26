<p align="center">
  <img src="icon.svg" width="80" height="80" alt="Visible Git logo">
</p>

<h1 align="center">Visible Git</h1>

<p align="center">DeepSeek Harness 插件 · AI 编程路线图</p>

<p align="center">让 AI 去做 Git 的事，让你看见每条开发路线的进度与成果。</p>

<p align="center">
  <b>中文</b> · <a href="README.en.md">English</a>
</p>

<p align="center">
  <a href="https://github.com/Flinco666/visible-git/releases/tag/v0.3.0-alpha.1"><img src="https://img.shields.io/badge/release-v0.3.0--alpha.1-27786c" alt="Alpha release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/host-DeepSeek%20Harness-4668a5" alt="DeepSeek Harness">
</p>

<p align="center"><a href="https://github.com/Flinco666/visible-git/releases/latest">下载版本</a> · <a href="#安装">安装</a> · <a href="#使用与边界">使用说明</a> · <a href="#已知问题">已知问题</a></p>

### Do the Git thing. See the Git thing.

![xQc Git meme](docs/assets/xqc-git-meme-v2.png)

Visible Git 把需求拆成开发路线，用 Git worktree 为分支提供独立工作目录，让你查看任务、依赖、审计结果与阶段汇报。

**需求 → 规划 → 分支执行 → 用户验收 → 确认合并**

![合成示例：开发分支及功能依赖](docs/assets/roadmap-v11-dependency-topology.png)

*上图使用合成测试数据展示界面。*

## 主要功能

- 从需求生成规划预览，确认后保存开发路线。
- 以分支和节点组织任务，在独立 worktree 中按需启动分支 Agent。
- 在路线图中查看依赖、执行状态、审计和阶段汇报。
- 在用户审查确认后验收节点并决定是否合并。

## 安装

本项目为 DSH bundle，运行环境历史验证使用 DSH 0.3.0-rc.3、Node.js 24 和 Git 2.55。当前为 Alpha 版本，不同宿主环境可能表现不同。

1. 从 Release 下载 ZIP，解压到需要长期保留的位置。
2. 在 DSH 侧栏打开「插件」→「添加插件」→「安装第三方插件」。
3. 输入解压后直接包含 `package.json` 和 `cordis.patch.yml` 的文件夹路径，按提示安装并启用。
4. 从 DSH 侧栏打开「AI 路线图」。未关联项目时，页面会显示相应的空状态。

## 使用与边界

在项目工作区说明目标，查看并确认规划，检查每个节点的允许路径后再启动开发。执行结束后核对变更、测试和审计结果，再决定验收与合并。

项目状态保存在本地各项目的 `.ai-roadmap/`。调用宿主模型规划或刷新摘要时，选中的目标及仓库上下文会发送给模型，并可能产生费用。Git worktree 共享 Git 对象与引用，应关注并行修改和依赖冲突。

## 已知问题

- 某些 Windows 目录中，DSH 沙箱授权可能报 `SetNamedSecurityInfoW failed (Win32 5)`，使命令无法启动。请保留错误原文，检查 DSH 工作区权限。
- 阶段汇报已在本机宿主冒烟测试，其他宿主环境的展示仍需验证。
- 画布拖动优化尚需真实界面验证。

## 开发验证

```sh
npm test
```

自动化测试使用临时 Git 仓库及模拟服务。当前候选尚需基于最终发布包完成安装验证。
