/**
 * Prompts are intentionally built only from the single source of truth in
 * .ai-roadmap plus a live Git diff. A cold restart never receives compressed
 * old chat: it receives these injected facts in a brand new Agent session.
 */
export function buildNodePrompt({ goal, branch, node, changes, mode = 'fresh', note = '', violations = [], handoff = '', contractContext = null }) {
  const lines = [];
  lines.push(`# 分支执行任务 · ${branch.title} / ${node.title}`);
  lines.push('');
  lines.push('你是这条路线图分支的执行 Agent。请在指定 worktree 中直接完成当前节点，而不是讨论计划。');
  lines.push('');
  lines.push('## 总目标');
  lines.push(`标题：${goal.title}`);
  if (goal.objective) lines.push(goal.objective);
  lines.push('');
  lines.push('## 当前分支目标');
  lines.push(`- 分支：${branch.title}`);
  lines.push(`- 分支目标：${branch.goal}`);
  if (branch.plan) lines.push(`- 当前方案：${branch.plan}`);
  if (branch.contract) lines.push(`- 本分支技术契约：${branch.contract}`);
  if (branch.summary) lines.push(`- 现状摘要：${branch.summary}`);
  if (branch.nextTarget) lines.push(`- 下一步目标：${branch.nextTarget}`);
  lines.push('');
  if (contractContext && (contractContext.upstream?.length || contractContext.downstream?.length)) {
    lines.push('## 相关分支技术契约（只注入直接相邻分支）');
    lines.push('下面是协作边界，不是扩大本节点权限的授权。若下游期望与已合入前置的实际契约/文件名/字段不一致，不要静默改字段、改下游规划或扩大 scope；保持本节点范围，并在阶段回执的 issues 中写明冲突双方、具体不兼容点与建议，请用户确认协调。');
    for (const item of contractContext.upstream ?? []) {
      lines.push(`### 已合入前置 · ${item.title}（${item.status}）`);
      lines.push(`- 职责：${item.goal}`);
      lines.push(`- 技术契约：${item.contract || '（未单独填写；以已合入代码与摘要为准）'}`);
      if (item.summary) lines.push(`- 已交付摘要：${item.summary}`);
      if (item.mergedSha) lines.push(`- 已合入提交：${item.mergedSha.slice(0, 12)}`);
      if (item.changedFiles?.length) lines.push(`- 实际涉及文件（来自 Git diff）：${item.changedFiles.join('、')}`);
      lines.push('- 启动后先阅读 worktree 中已同步的实际文件和接口，再按上面的契约使用。');
    }
    for (const item of contractContext.downstream ?? []) {
      lines.push(`### 下游消费者 · ${item.title}（${item.status}）`);
      lines.push(`- 下游职责：${item.goal}`);
      lines.push(`- 下游技术契约/需求：${item.contract || '（下游未填写；从其方案与首节点推断，不要未经确认地当作已定接口）'}`);
      if (item.plan) lines.push(`- 下游方案：${item.plan}`);
      for (const pending of item.pendingNodes ?? []) {
        lines.push(`- 下游节点：${pending.title}；要求：${pending.goal?.slice(0, 280) || ''}；允许路径：${pending.scope?.length ? pending.scope.join('、') : '未额外限制'}`);
      }
      lines.push('- 逐项核对模块标识、加载路径、接口签名、数据结构和上面规划目录是否一致，尤其不要自行改用同义英文目录。只提供下游真正需要的最小接口；不要替下游实现其文件，也不要超出当前节点允许路径。');
    }
    lines.push('');
  }
  lines.push('## 当前节点');
  lines.push(`- 节点：${node.id} · ${node.title}`);
  lines.push(`- 节点目标：${node.goal}`);
  lines.push(`- 允许改动的路径（项目 Git 仓库根相对，即当前 worktree 根）：${node.scope.length ? node.scope.join('、') : '未额外限制（仍应只做与本节点目标直接相关的修改）'}`);
  lines.push('- 不要在根相对路径前重复添加项目目录名；仅真实的仓库内部同名子目录才使用该名称。');
  lines.push(`- 节点开始提交：${node.startSha || '当前 HEAD'}`);
  lines.push('');
  lines.push('## 已改动文件清单（git diff）');
  if (!changes?.files?.length) {
    lines.push('（当前节点尚无已改动文件）');
  } else {
    for (const change of changes.files) lines.push(`- ${change.status} ${change.path}`);
    lines.push(`统计：${changes.total.files} 个文件，+${changes.total.additions} / -${changes.total.deletions} 行`);
  }
  lines.push('');
  lines.push('## 简要说明');
  if (handoff) {
    lines.push('### 冷启动交接卡（只含最近必要事实，不含旧聊天记录）');
    lines.push(handoff);
    lines.push('');
  }
  if (mode === 'cold_restart') {
    lines.push('这是一次冷重启后的新执行会话。旧对话记录仍保留在路线图的连续对话流中，但不会注入本会话；请直接依据上面的总目标、分支目标、当前节点和文件清单继续。');
    if (note) lines.push(`用户补充：${note}`);
    lines.push('先用 git diff / git status 检查工作区现状，再继续尚未完成的部分，不要重复返工已完成内容。');
  } else if (mode === 'retry') {
    lines.push('上一轮执行完成后，路线图审计发现当前改动偏离了节点授权范围。请先修正以下偏差，再继续完成节点目标：');
    for (const violation of violations) lines.push(`- ${violation.path ? `${violation.path}：` : ''}${violation.reason}`);
    lines.push('超出范围的改动请恢复到本次节点开始时的状态；不要通过切换、rebase、merge 或重置整条分支来隐藏问题。');
  } else if (mode === 'redispatch') {
    lines.push('用户要求继续推进或重新执行本节点。请在现有改动基础上继续完成节点目标，并确保所有改动都落在允许范围内。');
    if (note) lines.push(`补充说明：${note}`);
  } else if (mode === 'message') {
    lines.push('用户从总控入口或分支抽屉追加了下面这条补充消息。请把它作为本轮的直接指令，在现有上下文中继续完成当前节点。');
    if (note) lines.push(`补充消息：${note}`);
  } else if (mode === 'revision') {
    lines.push('用户针对已经交付、等待确认的阶段成果提出了补充修改。请只完成下面的修改要求，不要开始原定的下一阶段；保留既有成果，重新运行相关验证，并在本轮回执中如实报告修改后的结果与下一步建议。若修改影响了下一阶段计划，请明确提出重新确认。');
    if (note) lines.push(`补充修改要求：${note}`);
  } else {
    lines.push('这是本节点的首次执行。先阅读相关代码和约束，再开始修改。');
    if (note) lines.push(`补充说明：${note}`);
  }
  lines.push('');
  lines.push('## 工作区与交付约束');
  lines.push(`- 工作目录（独立 worktree）：${branch.worktreePath}`);
  lines.push(`- Git 分支：${branch.gitBranch}。只在这个 worktree 中编辑文件，不要切换分支。`);
  lines.push('- 只实现当前节点目标。不要修改 .ai-roadmap/ 或主线工作区，不要执行 merge、rebase 或改变其他分支。');
  lines.push('- 不要擅自宣布验收通过或执行合并；验收和合并由用户在主对话界面确认。');
  lines.push('- Git 提交由 AI 路线图插件负责。你只需在 worktree 中写代码、运行必要测试并保留真实改动；不要执行 git add、git commit、git stash、建分支或新建 .git / .dsh-git / bundle 等 Git 元数据。插件会在审计后保存工作成果。');
  lines.push('- 仅使用本地文件与命令行开发工具。禁止操作用户桌面、Computer Use、启动交互浏览器、使用学习通、邮件、无关账户或其他插件/MCP。可用隔离的无头测试。遇到 ACL、沙箱、安全策略或权限失败立即停止相关操作，在 issues 报告原始错误，不得绕过限制。');
  lines.push('- 不要调用 send_message 联系父会话或其他 Agent；不要创建其他 Agent、自动 Goal 或重复阶段汇报。遇到阻塞（包括权限、工具或 Git 问题）直接写入下方阶段回执的 issues 字段，由插件返回给用户。');
  lines.push('- 如果范围内确实无法完成，请保留可恢复的改动并明确说明阻碍，不要伪造结果。');
  lines.push('- 完成后在最终回复里用大白话给出：改了什么、为什么、验证了什么、还剩什么风险。');
  lines.push('');
  lines.push('## 阶段成果回执（必须）');
  lines.push('完成本轮后，在最终回复末尾原样追加以下标记和 JSON；它只是你的自报，不是验收通过或交付成功：');
  lines.push('<!-- AI_ROADMAP_STAGE_RESULT -->');
  lines.push('{"module":"模块名","completed":["实际完成的事项"],"changes":["改动的文件或交付物"],"noChangesNeeded":false,"tests":[{"command":"实际运行过的命令","exitCode":0}],"issues":[],"nextTitle":"下一阶段4到10字中文标题","nextGoal":"下一阶段具体目标","nextPrompt":"接手者可直接执行的下一阶段任务说明，带上已确认约束、验证命令与剩余风险","scope":["下一阶段允许改动的路径模式"],"requiresConfirmation":true,"userFacing":"一句话大白话成果","artifacts":["如有真实截图或产物，只写本次修改且在允许范围内的 worktree 相对路径，或本轮专用截图目录内文件"]}');
  lines.push('<!-- /AI_ROADMAP_STAGE_RESULT -->');
  lines.push('规则：只填写真实完成的；没有运行测试时 tests 留空；没有下一阶段时 nextPrompt 留空。下一阶段 scope 同样以项目 Git 仓库根为基准（当前 worktree 根），不要重复项目目录前缀。不要为了凑字段重复或夸大工作。');
  lines.push('只有现有代码已经满足节点目标、确实不需要改代码时，才把 noChangesNeeded 设为 true，并在 completed 中说明依据、实际运行当前版本的测试；不要为了产生 git diff 做无意义修改。仍需当前 HEAD 的测试通过或用户确认，自报不会直接通过验收。');
  return lines.join('\n');
}

export function buildAutoRetryNote(violations) {
  return `自动重试：修正 ${violations.length} 项审计偏差（${violations.map((v) => v.path || v.reason).join('；')}）`;
}
