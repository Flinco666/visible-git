// Evidence-first delivery state. This module is intentionally pure: callers
// pass observations made by local Git commands, never a model guess.
export const ACCEPTANCE_LABELS = Object.freeze({
  not_started: '未开始',
  developing: '开发中',
  awaiting_acceptance: '待验收',
  test_stale: '测试已过期',
  mergeable: '可合入',
  delivered: '已交付',
  blocked: '阻塞',
});

export const ESTIMATED_PROGRESS = Object.freeze({
  not_started: 0,
  queued: 15,
  developing: 50,
  awaiting: 80,
  delivered: 100,
});

export const hasScopeAuditWarning = audit => audit?.status === 'warning' && (audit.scopeFormatWarning || audit.scopePrefixWarning ||
  audit.anomalies?.some(a => a.code === 'SCOPE_PATH' || a.reason === '超出当前节点允许改动的路径范围'));

export function auditBoundaryReasons(node) {
  const audit = node.audit;
  const anomalies = audit?.anomalies ?? [];
  const scope = audit?.scope ?? node.scope;
  const boundary = Array.isArray(scope) ? scope.join('、') || '未额外限制' : String(scope ?? '未额外限制');
  const reasons = anomalies.map(a => [a.path, a.reason].filter(Boolean).join(' '));
  if (audit?.status === 'warning' || node.scopeRepair) {
    reasons.push(`当前允许路径（Git 仓库根相对）：${boundary}`);
    const repair = audit?.scopeFormatWarning || audit?.scopePrefixWarning || node.scopeRepair?.changed || node.scopeRepair?.unresolved?.length || node.scopeRepair?.prefixWarnings?.length;
    reasons.push(repair ? '请预览并明确确认允许路径修复后重新审计；先保留现有改动，若确认同名子目录确为允许范围，可提出修改实际改动' : '请核对节点范围、提出修改或重新审计');
  }
  return reasons;
}

/**
 * @param {object} branch raw branch from branches.json
 * @param {{headSha?: string|null, dirty?: boolean}} local facts read from its worktree
 * @returns {{status:string,label:string,tone:string,estimatedProgress:number,stage:string,evidenceStatus:string,reasons:string[]}}
 */
export function evaluateAcceptance(branch = {}, local = {}) {
  const nodes = Array.isArray(branch.nodes) ? branch.nodes : [];
  const merged = branch.status === 'merged' || branch.merge?.status === 'merged';
  const head = local.headSha || null;
  const dirty = !!local.dirty;
  const evidence = branch.evidence || {};
  const test = evidence.test || null;
  const manual = evidence.manual || null;
  const testCurrent = !!test && !test.dirty && !!head && test.sha === head;
  const manualCurrent = !!manual && !!head && manual.sha === head;
  const clean = !dirty;
  const testPassed = testCurrent && clean && Number(test.exitCode) === 0;
  const manualPassed = manualCurrent && clean;
  const testFailed = testCurrent && clean && Number(test.exitCode) !== 0;
  const hasAcceptedEvidence = (test && Number(test.exitCode) === 0) || !!manual;
  const verifiedCurrent = testPassed || manualPassed;
  const allAccepted = nodes.length > 0 && nodes.every((node) => node.status === 'done');
  const warnings = nodes.filter(n => n.status !== 'done' && (n.audit?.status === 'warning' || n.scopeRepair?.changed || n.scopeRepair?.unresolved?.length || n.scopeRepair?.prefixWarnings?.length));
  const activeEvidence = warnings.length || branch.alert || branch.merge?.status === 'conflict' || nodes.some((node) => node.status === 'blocked') || testFailed;
  const hasWork = nodes.some((node) => node.status !== 'pending' || node.startSha || node.commit || node.audit || node.run)
    || dirty || (!!local.headSha && !!branch.baseSha && local.headSha !== branch.baseSha)
    || (!!local.headSha && !branch.baseSha);
  const stagePercent = allAccepted || verifiedCurrent || (hasAcceptedEvidence && !verifiedCurrent) ? 80 : hasWork ? 50 : nodes.length ? 15 : 0;
  const make = (status, stage) => ({
    status, label: ACCEPTANCE_LABELS[status], tone: status,
    estimatedProgress: status === 'delivered' ? 100 : status === 'blocked' ? stagePercent
      : status === 'mergeable' || status === 'awaiting_acceptance' || status === 'test_stale' ? 80
      : status === 'developing' ? 50 : stage === 'queued' ? 15 : 0,
    stage, evidenceStatus: verifiedCurrent ? 'valid' : hasAcceptedEvidence ? 'stale' : 'none',
    reasons: [],
  });
  if (merged) return make('delivered', 'delivered');
  if (activeEvidence) {
    const result = make('blocked', 'blocked');
    for (const node of warnings) {
      result.reasons.push(...auditBoundaryReasons(node));
    }
    if (branch.alert && !warnings.length) result.reasons.push(branch.alertMessage || '审计发现偏离');
    if (branch.merge?.status === 'conflict') result.reasons.push('合并预览发现冲突');
    if (nodes.some((node) => node.status === 'blocked')) result.reasons.push('节点执行受阻');
    if (testFailed) result.reasons.push(`当前 commit 的本地测试退出码为 ${test.exitCode}，请修复并重新测试`);
    return result;
  }
  if (nodes.some(n => n.status === 'running')) return make('developing', 'developing');
  if (nodes.some(n => n.status === 'review')) {
    const result = make('awaiting_acceptance', 'awaiting');
    result.reasons.push('执行已结束，请检查差异并明确验收。提交或测试通过均不会自动验收。');
    return result;
  }
  const approved = nodes.at(-1)?.commit?.sha || nodes.at(-1)?.noChangesAccepted?.sha;
  if (allAccepted && approved && head !== approved) {
    const result = make('test_stale', 'stale');
    result.reasons.push('HEAD 已偏离验收提交，请新增节点审计并验收后再合并');
    return result;
  }
  if (allAccepted && verifiedCurrent) {
    const result = make('mergeable', 'accepted');
    result.reasons.push(testPassed ? '当前最新 commit 的本地测试通过' : '用户已对当前最新 commit 手动确认验收');
    return result;
  }
  if (hasAcceptedEvidence && !verifiedCurrent) {
    const result = make('test_stale', 'stale');
    result.reasons.push(dirty ? '验收后工作区又产生了未提交改动' : '验收后又产生了新 commit，原测试/验收不再对应当前 HEAD');
    return result;
  }
  if (allAccepted) {
    const result = make('awaiting_acceptance', 'awaiting');
    result.reasons.push('Agent 已完成节点，仍需当前最新 commit 的测试通过或人工确认');
    return result;
  }
  if (hasWork || nodes.some((node) => node.status === 'running' || node.status === 'done')) return make('developing', 'developing');
  return make('not_started', nodes.length ? 'queued' : 'empty');
}

export function overlapWarnings(branchFacts) {
  // branchFacts: [{id,title,gitBranch,status,archived,files:string[]}]
  const byPath = new Map();
  for (const branch of branchFacts) {
    if (branch.archived || branch.status === 'merged') continue;
    for (const file of new Set(branch.files || [])) {
      if (!byPath.has(file)) byPath.set(file, []);
      byPath.get(file).push({ id: branch.id, title: branch.title, gitBranch: branch.gitBranch });
    }
  }
  const shared = [...byPath.entries()].filter(([, refs]) => refs.length > 1)
    .map(([path, branches]) => ({ path, branches })).sort((a, b) => a.path.localeCompare(b.path));
  const byBranch = new Map();
  for (const item of shared) {
    for (const ref of item.branches) {
      if (!byBranch.has(ref.id)) byBranch.set(ref.id, []);
      byBranch.get(ref.id).push({ path: item.path, branches: item.branches.filter((other) => other.id !== ref.id) });
    }
  }
  return { all: shared, byBranch };
}
