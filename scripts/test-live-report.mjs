import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('historical acceptance is not presented as current before a live lookup', async () => {
  let module;
  const source = await readFile(new URL('../client/client.js', import.meta.url), 'utf8');
  new Function('window', source)({ __ModuleLoader__: { load(value) { module = value; } } });
  const React = {
    createElement: (tag, props, ...children) => ({ tag, props, children }),
    useState: value => [value, () => {}],
    useEffect: () => {},
    useRef: value => ({ current: value }),
    useCallback: callback => callback,
  };
  const { StageReportTimelineNode } = module.factory(() => React).__test;
  const card = StageReportTimelineNode({ node: { data: {
    reportId: 'report', projectId: 'project', branchId: 'branch', acceptance: '验收通过',
  } } });
  const rendered = JSON.stringify(card);
  assert.match(rendered, /当前状态无法确认/);
  assert.doesNotMatch(rendered, /验收通过/);
});

test('older receipts retain their report-time status while the newest shows branch status', async () => {
  let module;
  const source = await readFile(new URL('../client/client.js', import.meta.url), 'utf8');
  new Function('window', source)({ __ModuleLoader__: { load(value) { module = value; } } });
  const live = { root: 'project', projectId: 'project-id', viewSession: null, branches: [{ id: 'branch',
    acceptance: { label: '测试已过期', reasons: ['旧状态原因'] }, stageReports: [
      { id: 'old', startedAt: '2026-01-01T00:00:00Z', snapshot: { clean: true, headSha: 'abc' }, manualAcceptance: {
        status: 'verified', reportId: 'old', projectId: 'project-id', branchId: 'branch', nodeId: 'node', runId: 'run',
        reportedSha: 'abc', reviewedSha: 'abc', approvedSha: 'def', by: 'user', at: '2026-01-01',
      } }, { id: 'new', startedAt: '2026-01-02T00:00:00Z', acceptance: '待验收' },
    ], nodes: [],
  }] };
  let first;
  const React = {
    createElement: (tag, props, ...children) => ({ tag, props, children }),
    useState: value => { const state = first ? live : value; first = false; return [state, () => {}]; },
    useEffect: () => {}, useRef: value => ({ current: value }), useCallback: callback => callback,
  };
  const { StageReportTimelineNode } = module.factory(() => React).__test;
  const text = value => typeof value === 'string' ? value
    : Array.isArray(value) ? value.map(text).join(' ')
      : value && typeof value === 'object' ? text(value.children) : '';
  const render = reportId => {
    first = true;
    return text(StageReportTimelineNode({ node: { data: {
      reportId, projectId: 'project', branchId: 'branch', nodeId: 'node', runId: 'run', acceptance: '待验收',
    } } }));
  };
  assert.match(render('old'), /历史汇报/);
  assert.match(render('old'), /历史验收结果/);
  assert.match(render('old'), /用户已验收/);
  assert.doesNotMatch(render('old'), /测试已过期/);
  assert.match(render('new'), /测试已过期/);
  assert.doesNotMatch(render('new'), /历史汇报/);
  live.branches[0].stageReports.reverse();
  assert.match(render('old'), /历史汇报/);
  assert.doesNotMatch(render('new'), /历史汇报/);
  live.branches[0].stageReports.reverse();
  const old = live.branches[0].stageReports[0];
  old.testEvidence = { reportId: 'old', projectId: 'project-id', branchId: 'branch', nodeId: 'node',
    runId: 'run', sha: 'abc', dirty: false, source: 'node_test', result: 'passed', fingerprint: 'fingerprint' };
  old.deliveryResult = { status: 'delivered', projectId: 'project-id', branchId: 'branch', nodeId: 'node',
    runId: 'run', reportId: 'old', sourceSha: 'def', mergedSha: '12345678', at: '2026-01-02' };
  live.unavailable = true;
  assert.match(render('old'), /已交付/);
  assert.match(render('old'), /本机测试通过/);
  assert.match(render('new'), /当前状态无法确认/);
  assert.doesNotMatch(render('new'), /旧状态原因/);
  live.unavailable = false;
  old.manualAcceptance.status = 'unconfirmed';
  assert.match(render('old'), /已交付/);
  assert.match(render('old'), /无法确认与汇报时代码一致/);
  old.manualAcceptance.status = 'verified';
  delete old.deliveryResult;
  live.branches[0].stageReports[0].manualAcceptance.runId = 'other';
  assert.match(render('old'), /历史人工验收结果无法确认/);
  delete live.branches[0].stageReports[0].manualAcceptance;
  assert.match(render('old'), /历史人工验收结果无法确认/);
  live.branches[0].nodes = [{ id: 'node', approval: { projectId: 'project-id', branchId: 'branch',
    nodeId: 'node', runId: 'run', sha: 'abc', by: 'user', at: '2026-01-01' } }];
  assert.match(render('old'), /用户已验收/);
  live.branches[0].nodes[0].approval.sha = 'different';
  assert.match(render('old'), /历史人工验收结果无法确认/);
});
