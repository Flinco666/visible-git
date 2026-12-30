# Changelog

## v0.4.0-alpha.2

- Declare DSH 0.4.0-rc.2 for this release after Windows Web Host testing.
- Keep the latest stage report in sync with current acceptance, and show an unknown state when the live query fails.
- Preserve report-specific human approval and successful delivery evidence. Older receipts show historical outcomes when their identities and code evidence match, and mark missing evidence as unconfirmed.
- 将人工验收与汇报、执行轮次及代码版本关联，合并成功后保存交付记录。历史证据不足时显示无法确认。

## v0.4.0-alpha.1

- Add verified project-local short worktree paths, legacy path recovery, health checks and per-process Git long-path support.
- Add read-only project/branch file trees, search, previews, changes, commits, and historical report links under explicit project/session ownership checks.
- Strengthen test evidence and user acceptance gates, including interrupted runs, dirty worktrees and changed merge previews.
- Add local Node test execution for trusted projects, timing and token statistics, and private-by-default Markdown, HTML and JSON reports.
- Add package verification and cross-platform CI. Real host verification focused on Windows DSH 0.4.0-rc.1.


## v0.3.2-alpha.3

- 新增 DSH 0.4.0-rc.1 安装支持，保留 0.3.0-rc.3。无需版本豁免。插件 ID、项目数据格式和运行代码保持不变。
- 在 Windows 独立 Web 配置中验证安装、鉴权、立项、新建分支、路线图显示及缩放。未在新版宿主重测模型调用和完整合并流程。

## v0.3.1-alpha.2

- 增加重启后的持久会话查询，恢复已保存主对话身份、阶段汇报与归档授权。
- 接入 DSH 宿主 `required` HTTP 准入及 owner 主体校验，移除三个阶段汇报原型 RPC，校验项目、会话、归档与 worktree 的归属。
- 防护项目状态文件及路径上的符号链接、Windows junction、硬链接及目录越界，保留项目关联和用户明确确认流程。
- 修复规划对合法共有目录（例如 `src/core`）的契约误判，保留实际加载器和静态注册表冲突检查。
- 精简总控工具上下文和仓库 package 摘要，减少重复目录/模型目录读取；增加规划阶段、取消信号及单次规划 usage 回执。
- 保留已有 Token 轮换、审计路径修复、正式节点验收及逻辑规划事务；补充大分支图安全绕行、同列卡片排序、布局保存/重载恢复及一键恢复自动布局。
- 修复包含长回复时阶段成果结构化回执遗失的风险；归档本轮专用截图、范围内文档和测试文本，记录具体归档失败原因。
- 增加认证、路径隔离、归档、规划进度/取消和路线图回归用例。
- 保留插件 ID `@local/ai-roadmap`，声明 MIT、公开仓库、Alpha.2 版本和已验证 DSH 版本。

实测范围及剩余问题请见验收报告。
