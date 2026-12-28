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

const testLabels = {
  passed: '本机测试通过', failed: '测试失败', not_run: '未执行',
  interrupted: '执行中断', stale: '已过期', self_reported: '仅 Agent 自报', manual_pass: '人工记录通过',
};

function sameCode(test, branch, local) {
  if (!test || !local.headSha || test.sha !== local.headSha) return false;
  if (test.projectId && test.projectId !== local.projectId || test.branchId && test.branchId !== branch.id) return false;
  return test.fingerprint ? test.fingerprint === local.fingerprint : !test.dirty && !local.dirty;
}

// A new run, a manual success or a runner interruption must not erase a
// failure on the same files. Only a completed rerun can retire that failure.
export function blockingTest(branch, local) {
  const evidence = branch.evidence || {};
  return [evidence.test, ...(evidence.failures || [])].find(t =>
    sameCode(t, branch, local) && (t.result === 'failed' || (!t.result && Number.isInteger(t.exitCode) && t.exitCode !== 0)));
}

export function testState(branch, local) {
  if (blockingTest(branch, local)) return 'failed';
  const test = branch.evidence?.test;
  const latest = [...(branch.nodes || [])].reverse().find(n => n.run?.runId);
  if (!test) return latest?.stageResult?.tests?.length ? 'self_reported' : 'not_run';
  if (!sameCode(test, branch, local) || test.runId && (latest?.id !== test.nodeId || latest.run.runId !== test.runId)) return 'stale';
  if (test.result === 'interrupted' || test.result === 'stale' || test.result === 'not_run') return test.result;
  if (test.exitCode !== 0) return 'interrupted';
  return test.source === 'node_test' ? 'passed' : 'manual_pass';
}

export function auditBlocksApproval(audit) {
  return !!(audit?.scopeFormatWarning || audit?.scopePrefixWarning || audit?.blocking ||
    audit?.anomalies?.some(a => a.blocking || a.nonBypassable || ['INDEX','SECURITY','SCOPE_FORMAT','SCOPE_PREFIX'].includes(a.code)));
}

export function explicitApproval(branch, local) {
  const signed = branch.evidence?.manual;
  const node = branch.nodes?.find(n => n.id === signed?.nodeId);
  return !!node && signed?.by === 'user' && signed.sha === local.headSha && !local.dirty &&
    (!signed.runId || signed.runId === node.run?.runId) &&
    (!signed.projectId || signed.projectId === local.projectId) && (!signed.branchId || signed.branchId === branch.id) &&
    branch.nodes.every(n => n.status === 'done' && !auditBlocksApproval(n.audit) &&
      (n.commit?.sha || n.noChangesAccepted?.sha) && (!n.approval || n.approval.runId === n.run?.runId));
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
  const testStatus = testState(branch, local);
  const testPassed = testStatus === 'passed';
  const testFailed = blockingTest(branch, local);
  const testInterrupted = testStatus === 'interrupted';
  // Prior releases stored the formal user acceptance as node.commit. Keep
  // their display compatible. Actual previews and merges always require the
  // persisted user signature, including for projects upgraded from v0.3.
  const legacy = !test?.source && !manual?.by && !nodes.some(n => n.run) && !dirty && head &&
    (manual?.sha === head || (testStatus === 'manual_pass' && nodes.at(-1)?.commit?.sha === head));
  const hasAcceptedEvidence = (test && Number(test.exitCode) === 0) || !!manual;
  const verifiedCurrent = !testFailed && (explicitApproval(branch, local) || legacy);
  const allAccepted = nodes.length > 0 && nodes.every((node) => node.status === 'done');
  const warnings = nodes.filter(n => auditBlocksApproval(n.audit) || n.status !== 'done' && (n.audit?.status === 'warning' || n.scopeRepair?.changed || n.scopeRepair?.unresolved?.length || n.scopeRepair?.prefixWarnings?.length));
  const activeEvidence = warnings.length || branch.alert || branch.merge?.status === 'conflict' || nodes.some((node) => node.status === 'blocked') || testFailed || testInterrupted;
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
    testStatus, testLabel: testLabels[testStatus], reasons: [],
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
    if (testInterrupted) result.reasons.push('当前本机测试执行中断，请重新测试后验收。');
    if (testFailed) result.reasons.push(`当前代码测试失败（退出码 ${testFailed.exitCode}），请先查看错误、修复并重新测试。强制验收不能绕过失败。`);
    return result;
  }
  if (nodes.some(n => n.status === 'running')) return make('developing', 'developing');
  if (nodes.some(n => n.status === 'review')) {
    const result = make('awaiting_acceptance', 'awaiting');
    result.reasons.push(testPassed ? '本机测试通过，仍需你检查差异并明确验收。' :
      `${testLabels[testStatus]}，没有当前代码的有效本机通过结果。请重新测试，或核对差异后主动人工验收。`);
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
    result.reasons.push(testPassed ? '用户已验收，当前提交的本机测试通过' : `用户已对当前提交人工验收。测试状态为「${testLabels[testStatus]}」。`);
    return result;
  }
  if (hasAcceptedEvidence && !verifiedCurrent && (dirty || testStatus === 'stale' || manual && head !== manual.sha)) {
    const result = make('test_stale', 'stale');
    result.reasons.push(dirty ? '验收后工作区又产生了未提交改动' : '验收后又产生了新 commit，原测试/验收不再对应当前 HEAD');
    return result;
  }
  if (allAccepted) {
    const result = make('awaiting_acceptance', 'awaiting');
    result.reasons.push('请对当前提交进行人工验收，测试通过无法代替用户批准。');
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
