<p align="center">
  <img src="icon.svg" width="80" height="80" alt="Visible Git logo">
</p>

<h1 align="center">Visible Git</h1>

<p align="center">DeepSeek Harness 插件 · AI 编程路线图</p>
<p align="center">让 AI 去做 Git 的事，让你看见每条开发路线的进度与成果。</p>
<p align="center"><b>中文</b> · <a href="README.en.md">English</a></p>
<p align="center">
  <a href="https://github.com/Flinco666/visible-git/archive/refs/heads/main.zip"><img src="https://img.shields.io/badge/version-v0.3.2--alpha.3-27786c" alt="Source version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/host-DeepSeek%20Harness-4668a5" alt="DeepSeek Harness">
</p>
<p align="center"><a href="https://github.com/Flinco666/visible-git/archive/refs/heads/main.zip">下载 main 源码包</a> · <a href="#使用方法">使用方法</a> · <a href="CHANGELOG.md">更新日志</a></p>

### Do the Git thing. See the Git thing.

![xQc Git meme](docs/assets/xqc-git-meme-v2.png)

DeepSeek Harness（DSH）的 AI 开发路线图与 Git 分支协作插件。将自然语言需求拆解为可验收的分支，通过独立 worktree 开发，在主对话接收阶段成果，经用户确认后逐步合并。

**需求 → AI 规划 → 并行分支开发 → 阶段汇报 → 用户验收 → 确认合并**

## 使用方法

1. 使用 DSH 0.4.0-rc.1 或 0.3.0-rc.3、Node.js 24 和 Git。Alpha.3 在 Windows 的 0.4.0-rc.1 Web 宿主上验证了安装、鉴权、立项、新建分支、路线图显示和缩放。新版宿主下尚未重测真实模型执行与合并。
2. 解压安装包，在 DSH 插件管理中选择「安装第三方插件」，输入包含 `package.json` 和 `cordis.patch.yml` 的目录。插件 ID 为 `@local/ai-roadmap`。
3. 打开侧栏「AI 路线图」，在独立 Git 仓库立项或显式关联已有项目。
4. 给出完整需求，检查规划的分支、文件范围与依赖；确认方案后决定是否开工。开工时创建 Git 分支与 worktree。
5. 查看分支阶段汇报、图片/文本归档、测试与路径审计，确认节点验收和合并后，按依赖关系继续开发。

## Alpha.2

- HTTP/RPC 使用 DSH 宿主身份验证，只有宿主所有者可访问。会话与项目必须有效，跨项目写入保留明确确认。
- 规划使用一次宿主模型流式调用，展示处理阶段和收到的内容长度。规划回执记录实际调用耗时、调用次数和宿主提供的 usage（若有）。累计 Token、缓存用量及计费金额应分别理解。
- 阶段汇报持久化到项目目录；本轮允许范围内的成果及专用截图目录中的图片可归档，归档失败有具体原因。图片可放大，文本可查看，支持的文档可下载。
- 路线图按依赖分列，支持自动适配、平移、缩放、同列卡片上下排序及按拓扑保存和恢复布局。
- 用户确认、验收和合并流程保持。未关联的普通对话不读取其他项目上下文。

![独立测试项目的实际路线图组件](docs/assets/alpha2-roadmap.png)

![实机主对话阶段汇报（隔离模拟执行器夹具）](docs/assets/alpha2-stage-report.png)

![25 分支布局测试示例](docs/assets/alpha2-roadmap-25.png)

*上图为独立测试数据的实际客户端渲染效果。*

## 使用边界

项目状态保存在 `.ai-roadmap/`。规划和手动刷新分支摘要调用宿主当前模型，可能消耗额度。Git worktree 共享对象与引用，文件范围审计、测试证据和宿主审批仍然重要。

Windows 若出现 `SetNamedSecurityInfoW failed (Win32 5)`，说明宿主工作区授权失败。保留原错误，检查独立测试目录授权；未启动的测试无法标记为通过。当前为 Alpha 候选版本，其他宿主版本、系统及市场安装需单独验证。

## 开发

运行 `npm test`。测试使用隔离的临时 Git 仓库，其中执行器和模型用例含模拟服务；实机测试状态单独记录。

许可证为 MIT。


原 Alpha.1 用户请在升级前备份项目的 .ai-roadmap/ 数据并保留旧插件包。旧版完整升级流程仍需补测。
