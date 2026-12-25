/**
 * Stage-result protocol: one small machine-readable receipt at the end of an
 * executor's final reply. It is *self-reported* input, never acceptance
 * evidence. Git diff, exit codes recorded by the host, and user approval stay
 * authoritative. Pure helpers keep this cheap to test and reuse.
 */
import { hasScopeAuditWarning } from './acceptance.js';

export const STAGE_RESULT_OPEN = '<!-- AI_ROADMAP_STAGE_RESULT -->';
export const STAGE_RESULT_CLOSE = '<!-- /AI_ROADMAP_STAGE_RESULT -->';

function list(value, max = 12, width = 240) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => typeof item === 'string' ? item.trim() : item == null ? '' : String(item).trim())
    .filter(Boolean).slice(0, max).map((item) => item.length > width ? `${item.slice(0, width)}…` : item);
}

function text(value, max = 500) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/**
 * Executors often fill the optional next-stage fields with a polite placeholder
 * when the workflow requires the user to choose. That is not a proposed stage.
 * Filter only complete placeholder phrases; substantive goals that merely say
 * "wait for confirmation" at the end must pass through unchanged.
 */
export function isPlaceholderNext(value) {
  const normalized = String(value || '').toLowerCase()
    .replace(/[\s`"'“”‘’]+/g, '')
    .replace(/[。.!！?？,，、;；:：()（）[\]【】]+$/g, '');
  if (!normalized) return true;
  return [
    /^(?:暂无|尚无|没有|无|(?:尚|暂)?未(?:定义|确定|规划|安排|提供)?|待(?:定|补充|确认|明确)|等待(?:用户|你|您)?(?:确认|决定|确定)?|待(?:用户|你|您)?确认)(?:下一阶段|下一步|后续)?(?:目标|计划|方案|任务)?$/,
    /^(?:下一阶段|下一步|后续)(?:目标|计划|方案|任务)?(?:(?:尚|暂)?未定义|待定|待确认|待补充|待明确|待规划|暂无)$/,
    /^(?:none|tbd|na|null|undefined|notspecified|notyetdefined|pending(?:user)?confirmation|awaiting(?:user)?confirmation)(?:next(?:stage|step))?$/i,
  ].some((pattern) => pattern.test(normalized));
}

export function normalizeStageResult(raw = {}, fallback = {}) {
  const tests = Array.isArray(raw.tests) ? raw.tests.slice(0, 8).map((item) => {
    const command = text(typeof item === 'string' ? item : item?.command, 240);
    const exitCode = Number.isInteger(item?.exitCode) ? item.exitCode : null;
    return { command, exitCode, passed: typeof item?.passed === 'boolean' ? item.passed : exitCode === 0, summary: text(item?.summary, 200) };
  }).filter((item) => item.command) : [];
  let nextGoal = text(raw.nextGoal || raw.next_goal || raw.nextTarget, 600);
  let nextPrompt = text(raw.nextPrompt || raw.next_prompt, 2400);
  const candidateTitle = text(raw.nextTitle || raw.next_title, 40).replace(/^[\s#*\-·]+/, '');
  let nextTitle = /[\u3400-\u9fff]/.test(candidateTitle) && candidateTitle.length >= 2 ? candidateTitle : '';
  if (isPlaceholderNext(nextGoal)) nextGoal = '';
  if (isPlaceholderNext(nextPrompt)) nextPrompt = '';
  if (nextTitle && isPlaceholderNext(nextTitle)) nextTitle = '';
  // Do not leave a title without any actual proposal behind it.
  if (!nextGoal && !nextPrompt) nextTitle = '';
  return {
    structured: raw?.__structured === true,
    selfReported: true,
    module: text(raw.module || fallback.branchTitle, 120),
    completed: list(raw.completed, 10, 220),
    changes: list(raw.changes, 20, 220),
    tests,
    issues: list(raw.issues, 8, 260),
    nextGoal,
    nextPrompt,
    nextTitle,
    scope: Array.isArray(raw.scope) ? raw.scope : [],
    requiresConfirmation: raw.requiresConfirmation !== false,
    // The executor may explicitly report that the existing code already
    // satisfies the task. This is self-report, not acceptance evidence: the
    // normal current-HEAD test or manual approval gates still apply.
    noChangesNeeded: raw.noChangesNeeded === true || raw.no_changes_needed === true,
    userFacing: text(raw.userFacing || raw.user_facing || raw.summary, 700),
    warnings: raw.__structured === true ? [] : ['本轮没有结构化回执，以 Agent 原始回复和本地 Git 事实为准'],
    artifacts: list(raw.artifacts, 8, 300),
  };
}

/** Extract the LAST tagged JSON receipt. Never evaluate arbitrary text. */
export function windowsAclDiagnostic(value) {
  const message = String(value || '');
  if (!/sandbox-local:\s*windows-acl workspace grant failed/i.test(message)
      || !/SetNamedSecurityInfoW failed\s*\(Win32\s*5\)/i.test(message)) return null;
  return 'DSH Windows ACL 工作区授权失败（Win32 5）。该命令未启动，不能视作测试通过。请保持现有沙箱和文件安全校验，在独立目录检查宿主工作区授权，必要时联系 DSH 维护者；修复后重新运行实际测试。';
}

export function parseStageResult(output = '', fallback = {}) {
  const result = parseReceipt(output, fallback);
  const diagnostic = windowsAclDiagnostic(output) || windowsAclDiagnostic(fallback.diagnostic);
  if (diagnostic) result.issues = [diagnostic, ...result.issues].slice(0, 8);
  return result;
}

function parseReceipt(output = '', fallback = {}) {
  const src = String(output || '');
  const marker = /<!--\s*AI_ROADMAP_STAGE_RESULT\s*-->([\s\S]*?)<!--\s*\/\s*AI_ROADMAP_STAGE_RESULT\s*-->/gi;
  let match; let block = '';
  while ((match = marker.exec(src))) block = match[1] || '';
  if (block) {
    const cleaned = block.replace(/^[\s`]*json\s*/i, '').replace(/```[\s]*$/i, '').trim();
    try {
      const raw = JSON.parse(cleaned);
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) return { ...normalizeStageResult({ ...raw, __structured: true }, fallback), rawBlock: block.trim().slice(0, 12000) };
    } catch { /* fall through to an honest unstructured result */ }
  }
  // If an executor forgot the tags but returned a single plain JSON receipt,
  // accept only objects carrying our distinctive keys (not arbitrary prose).
  try {
    const trimmed = src.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    const raw = JSON.parse(trimmed);
    if (raw && typeof raw === 'object' && ('nextPrompt' in raw || 'completed' in raw || 'nextGoal' in raw) && ('completed' in raw || 'issues' in raw)) {
      return { ...normalizeStageResult({ ...raw, __structured: true }, fallback), rawBlock: trimmed.slice(0, 12000) };
    }
  } catch { /* plain prose is expected most of the time */ }
  const firstLine = src.split(/\r?\n/).map((line) => line.replace(/^[#>*\-\s]+/, '').trim()).find(Boolean) || '';
  return normalizeStageResult({ completed: firstLine ? [firstLine.slice(0, 220)] : [], __structured: false }, fallback);
}

/**
 * Public, plain-language report for the project controller conversation.
 * Keep this deliberately small: technical evidence (branches, SHAs, paths,
 * commands, audit details and the next full prompt) belongs in branch state
 * and the drawer. `result` is self-reported data, not acceptance evidence.
 */
export function buildStageReport({ branch, node, result, acceptance }) {
  const label = acceptance?.label || '未开始';
  const completed = result.completed?.length
    ? result.completed.join('；')
    : result.userFacing || '执行 Agent 还没有提供可核验的完成项。';
  const issues = result.issues?.length ? result.issues.join('；') : '暂未发现新的重要问题。';
  const scopeWarning = hasScopeAuditWarning(node?.audit);
  const nextGoal = scopeWarning ? '先核对审计异常与允许路径，重新审计后再决定下一阶段' : result.nextGoal || result.nextTitle || '等待你决定下一阶段目标';
  const nextTitle = result.nextTitle || '下一阶段';
  const confirmations = [];
  if (result.nextPrompt && acceptance?.status !== 'blocked') confirmations.push(`是否进入下一阶段「${nextTitle}」？确认前不会启动新会话或执行。`);
  if (acceptance?.status === 'blocked') confirmations.push('请先处理阻塞并重新审计。');
  else if (['awaiting_acceptance', 'test_stale'].includes(acceptance?.status)) confirmations.push('请验收当前阶段成果；确认前不会合并或交付。');
  if (!confirmations.length) confirmations.push('当前没有待你确认的执行动作。');
  return [
    `[阶段汇报] ${branch.title}`,
    `模块名称：${result.module || branch.title}`,
    `本轮完成的功能：${completed}`,
    `当前验收状态：${label}`,
    `重要问题：${acceptance?.status === 'blocked' ? acceptance.reasons.join('；') : issues}`,
    `下一步开发目标：${nextGoal}`,
    `需要你确认的事项：${confirmations.join(' ')}`,
  ].join('\n');
}

/** Keep the report small when injected into main context; never log prompts or stack traces. */
export function shortReport(textValue, max = 2200) {
  const src = String(textValue || '');
  if (src.length <= max) return src;
  return `${src.slice(0, Math.max(0, max - 40))}\n…（完整阶段汇报已存在分支对话流）`;
}
