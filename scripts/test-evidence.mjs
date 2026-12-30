import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { gitOk, headSha, statusEntries } from '../lib/git.js';
import { RoadmapService } from '../lib/roadmap-service.js';
import { projectId } from '../lib/project-registry.js';
import { executeNodeTests, redactTest, workingState } from '../lib/evidence.js';
import { evaluateAcceptance } from '../lib/acceptance.js';

const sample = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import value from './value.mjs';",
  "test('value', () => assert.equal(value, 1));",
].join('\n');

async function fixture(t) {
  const requested = path.resolve(process.env.VG_TEST_ROOT || tmpdir());
  await mkdir(requested, { recursive: true });
  const base = await realpath(requested);
  const root = await realpath(await mkdtemp(path.join(base, 'vge-')));
  assert.equal(path.dirname(root), base);
  t.after(async () => {
    assert.equal(path.dirname(root), base);
    assert.match(path.basename(root), /^vge-[a-z0-9]+$/i);
    await rm(root, { recursive: true, maxRetries: 5, retryDelay: 150 });
  });
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'src', 'value.test.mjs'), sample);
  await writeFile(path.join(root, '.gitattributes'), '*.mjs text eol=lf\n');
  await gitOk(root, ['init', '-b', 'main']);
  await gitOk(root, ['add', 'src', '.gitattributes']);
  await gitOk(root, ['commit', '-m', 'fixture']);
  const parent = { id: 'owner' };
  const receipt = { tests: [{ command: 'node --test', exitCode: 0 }], completed: ['任务完成'] };
  const output = '<!-- AI_ROADMAP_STAGE_RESULT -->\n' + JSON.stringify(receipt) + '\n<!-- /AI_ROADMAP_STAGE_RESULT -->';
  const subagents = {
    calls: 0,
    async startActivation({ cwd }) {
      this.calls++;
      await writeFile(path.join(cwd, 'src', 'value.mjs'), 'export default 1;\n');
      return { childId: 'child', result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: output }] }) };
    },
  };
  const service = new RoadmapService({ root, subagents });
  await service.setGoal({ title: '本机测试', objective: '检查验证状态' });
  const { id: branchId } = await service.createBranch({ title: '开发', goal: '定义值' });
  const { id: nodeId } = await service.addNode({ branchId, title: '返回值', goal: '新增代码', scope: ['src/**'] });
  const ids = { branchId, nodeId };
  await service.dispatchNode({ ...ids, parent });
  const read = async (svc = service) => (await svc.getState()).branches.find(b => b.id === branchId);
  let branch = await read();
  for (let i = 0; !branch.stageReports?.length && i < 20; i++) { await wait(50); branch = await read(); }
  assert.equal(branch.nodes[0].status, 'review');
  const file = path.join(root, '.ai-roadmap', 'branches.json');
  const saved = async () => JSON.parse(await readFile(file, 'utf8'));
  const save = data => writeFile(file, JSON.stringify(data));
  const cwd = branch.worktreePath;
  const binding = async () => {
    const state = await workingState(cwd, projectId(root));
    return { ...ids, sha: state.headSha, fingerprint: state.fingerprint, requireBinding: true, confirm: true,
      runId: branch.nodes[0].run.runId };
  };
  return { root, cwd, service, parent, subagents, branch, read, saved, save, ids, binding };
}

test('Evidence: trusted process, old receipts, no self-approval, current manual signature and merge preview', async t => {
  const { root, cwd, service, branch, ids, binding, read, saved, save } = await fixture(t);
  const args = await binding();
  const report = branch.stageReports[0];
  assert.equal(report.snapshot.headSha, await headSha(cwd));
  assert.equal(report.snapshot.clean, true);
  assert.equal(report.snapshot.files[0].path, 'src/value.mjs');
  assert.ok(report.startedAt && report.finishedAt);
  assert.equal(branch.acceptance.testStatus, 'self_reported');
  await assert.rejects(service.approveNode({ ...args, runId: 'previous' }), /执行轮次/);
  await assert.rejects(service.approveNode({ ...args, reportId: 'previous' }), /阶段汇报/);
  await assert.rejects(service.runLocalTests({ ...args, confirm: false }), /明确确认/);
  await assert.rejects(service.runLocalTests({ ...args, command: 'node --help' }), /固定/);
  const measured = await service.runLocalTests(args);
  assert.equal(measured.acceptance.testStatus, 'passed', JSON.stringify(measured.evidence.test));
  assert.equal(measured.evidence.test.projectId, projectId(root));
  assert.equal(measured.evidence.test.nodeId, args.nodeId);
  assert.equal(measured.evidence.test.runId, args.runId);
  assert.equal(measured.evidence.test.source, 'node_test');
  assert.equal(measured.acceptance.status, 'awaiting_acceptance');
  const archivedTest = (await saved()).branches[0].stageReports[0].testEvidence;
  assert.equal(archivedTest.reportId, report.id);
  assert.equal(archivedTest.runId, report.runId);
  assert.equal(archivedTest.sha, report.snapshot.headSha);
  assert.equal(archivedTest.result, 'passed');
  assert.equal((await service.previewMerge(ids)).status, 'blocked');
  const approved = await service.approveNode(args);
  assert.equal(approved.status, 'done');
  const data = await saved();
  const manual = data.branches[0].evidence.manual;
  assert.equal(manual.runId, args.runId);
  delete data.branches[0].evidence.manual;
  await save(data);
  await service.runLocalTests(await binding());
  assert.notEqual((await read()).acceptance.status, 'mergeable');
  assert.equal((await service.previewMerge(ids)).status, 'blocked');
  const current = await saved();
  current.branches[0].evidence.manual = manual;
  await save(current);
  const preview = await service.previewMerge(ids);
  assert.equal(preview.status, 'ready', JSON.stringify(preview.warnings));
  await assert.rejects(service.confirmMerge(ids), /预览/);
  await service.recordTestEvidence({ ...await binding(), exitCode: 1 });
  await assert.rejects(service.confirmMerge({ ...ids, requestId: preview.id }), /变化/);
  const restart = new RoadmapService({ root });
  assert.equal((await read(restart)).acceptance.testStatus, 'failed');
  await restart.runLocalTests(await binding());
  await assert.rejects(restart.confirmMerge({ ...ids, requestId: preview.id }), /变化/);
  const ready = await restart.previewMerge(ids);
  assert.equal(ready.status, 'ready');
  await restart.confirmMerge({ ...ids, requestId: ready.id });
  assert.equal(await readFile(path.join(root, 'src', 'value.mjs'), 'utf8'), 'export default 1;\n');
});

test('Evidence: dirty edit, creation, deletion, rerun race, interrupted tests and force guard', async t => {
  const { service, cwd, binding, read, saved } = await fixture(t);
  const file = path.join(cwd, 'src', 'value.mjs');
  const suite = path.join(cwd, 'src', 'value.test.mjs');
  const clean = await binding();
  assert.equal((await service.runLocalTests(clean)).acceptance.testStatus, 'passed');
  const extra = path.join(cwd, 'src', 'new.js');
  await writeFile(extra, 'extra');
  assert.equal((await read()).acceptance.testStatus, 'stale');
  await rm(extra);
  await rm(file);
  assert.equal((await read()).acceptance.testStatus, 'stale');
  await writeFile(file, 'export default 0;\n');
  const dirty = await binding();
  assert.equal(clean.sha, dirty.sha);
  assert.notEqual(clean.fingerprint, dirty.fingerprint);
  const failed = await service.runLocalTests(dirty);
  assert.equal(failed.acceptance.testStatus, 'failed');
  assert.equal((await saved()).branches[0].stageReports[0].testEvidence.result, 'passed');
  assert.equal(failed.evidence.test.failureKind, 'assertion');
  await assert.rejects(service.approveNode({ ...dirty, force: true }), /测试失败/);
  await assert.rejects(service.recordTestEvidence({ ...dirty, exitCode: 0 }), /手动记录/);
  await writeFile(file, 'export default 2;\n');
  await assert.rejects(service.approveNode(dirty), /工作区内容/);
  assert.equal((await read()).acceptance.testStatus, 'stale');
  await writeFile(file, 'export default 0;\n');
  assert.equal((await read()).acceptance.testStatus, 'failed');
  await writeFile(file, 'export default 1;\n');
  await writeFile(suite, sample + '\nawait new Promise(r => setTimeout(r, 800));\n');
  const slow = await binding();
  const running = service.runLocalTests(slow);
  let marker;
  for (let i = 0; i < 500; i++) {
    marker = (await saved()).branches[0].evidence.test;
    if (marker.fingerprint === slow.fingerprint && marker.result === 'interrupted') break;
    await wait(10);
  }
  assert.equal(marker.result, 'interrupted');
  await writeFile(file, 'export default 3;\n');
  const raced = await running;
  assert.equal(raced.evidence.test.result, 'stale');
  assert.notEqual(raced.evidence.test.fingerprint, raced.evidence.test.endFingerprint);
  await writeFile(suite, 'process.exit(0);\n');
  assert.equal((await service.runLocalTests(await binding())).acceptance.testStatus, 'interrupted');
  await assert.rejects(service.approveNode({ ...await binding(), force: true }), /测试中断/);
  await assert.rejects(service.approveNode(await binding()), /测试中断/);
  await writeFile(suite, 'import fs from "node:fs"; fs.writeFileSync("unsafe", "x");\n');
  const limited = await executeNodeTests(cwd);
  assert.equal(limited.result, 'interrupted');
  assert.ok(!(await statusEntries(cwd)).some(e => e.path === 'unsafe'));
  await writeFile(suite, sample);
  await writeFile(file, 'export default 1;\n');
  assert.equal((await service.runLocalTests(await binding())).acceptance.testStatus, 'passed');
  await writeFile(path.join(cwd, 'src', '.env'), 'SAMPLE=1\n');
  await assert.rejects(service.approveNode({ ...await binding(), force: true }), /审查未通过/);
});

test('Evidence: separate branch, project, execution identities and redact manual summaries', () => {
  const local = { projectId: 'p1', headSha: 'commit', fingerprint: 'digest' };
  const sample = { source: 'node_test', projectId: 'p1', branchId: 'b1', nodeId: 'n', runId: 'run1',
    sha: 'commit', fingerprint: 'digest', exitCode: 0, result: 'passed' };
  const branch = { id: 'b1', nodes: [{ id: 'n', status: 'review', run: { runId: 'run1' } }] };
  for (const key of ['projectId', 'branchId', 'nodeId', 'runId', 'sha', 'fingerprint']) {
    const acceptance = evaluateAcceptance({ ...branch, evidence: { test: { ...sample, [key]: 'foreign' } } }, local);
    assert.equal(acceptance.testStatus, 'stale', key);
    assert.notEqual(acceptance.status, 'mergeable');
  }
  assert.doesNotMatch(redactTest('API_KEY=examplePrivate'), /examplePrivate/);
  assert.doesNotMatch(redactTest('node /home/examplePrivate/project'), /examplePrivate/);
  assert.doesNotMatch(redactTest('node C:\\Users\\examplePrivate\\project'), /examplePrivate/);
});

// Simulate a persisted dispatch whose JavaScript activation was lost on host
// exit. A real Git worktree and the normal service queue stay in use.
async function orphan(t) {
  const f = await fixture(t);
  const pending = await f.saved();
  const node = pending.branches[0].nodes[0];
  const runId = f.ids.branchId + ':' + node.id + ':2';
  node.run = { runId, status: 'running', childId: 'resident', startedAt: new Date().toISOString(), output: '' };
  node.runSeq = 2;
  node.status = 'running';
  node.stageResult = null;
  node.audit = null;
  await f.save(pending);
  return { ...f, runId };
}

test('Recovery: a resident execution, lost host, dirty files and guarded explicit resume', async t => {
  const { root, cwd, parent, subagents, ids, read, binding, runId } = await orphan(t);
  const file = path.join(cwd, 'draft.txt');
  await writeFile(file, 'unfinished 9482');
  const initial = await headSha(cwd);
  let child = { id: 'resident', status: 'running' }, offline = true;
  const agents = { get(id) { if (offline) throw new Error('offline'); return id === 'resident' ? child : null; } };
  const service = new RoadmapService({ root, subagents, agents });
  assert.equal((await read(service)).nodes[0].status, 'running');
  offline = false;
  assert.equal((await read(service)).nodes[0].status, 'running');
  await assert.rejects(service.dispatchNode({ ...ids, parent }), /正在执行/);
  assert.equal(subagents.calls, 1);
  child = null;
  const paused = await read(service);
  assert.equal(paused.nodes[0].run.status, 'interrupted');
  assert.equal(paused.nodes[0].run.recovery.dirty, true);
  assert.equal(paused.nodes[0].run.recovery.headSha, initial);
  assert.equal(await headSha(cwd), initial);
  assert.equal(await readFile(file, 'utf8'), 'unfinished 9482');
  await service.setAuditPolicy({ mode: 'auto_retry' });
  const checked = await service.auditNode({ ...ids, parent });
  assert.equal(checked.audit.status, 'warning');
  assert.equal(subagents.calls, 1);
  await service.setAuditPolicy({ mode: 'notify_only' });
  const args = { ...await binding(), runId, resume: true, parent };
  await assert.rejects(service.dispatchNode({ ...args, runId: 'other' }), /执行轮次/);
  await writeFile(file, 'later edit 9561');
  await assert.rejects(service.dispatchNode(args), /工作区内容/);
  const resume = { ...args, ...await binding(), runId };
  await service.dispatchNode(resume);
  await assert.rejects(service.dispatchNode(resume), /执行轮次|正在执行|工作区内容|状态/);
  const state = await service.getState();
  assert.equal(subagents.calls, 2);
  assert.equal(await readFile(file, 'utf8'), 'later edit 9561');
  assert.equal(state.sessions[ids.branchId].events.filter(e => e.type === 'run_interrupted' && e.runId === runId).length, 1);
});

test('Recovery: delayed completion is audited and reported once without repeating the task', async t => {
  const { root, cwd, read, subagents, runId } = await orphan(t);
  const child = { id: 'resident', status: 'idle', session: { header: { cwd }, snapshotEvents: () => [
    { type: 'turn/start' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ] } };
  for (let i = 0; i < 2; i++) {
    const service = new RoadmapService({ root, subagents, agents: { get: () => child } });
    const branch = await read(service);
    assert.equal(branch.nodes[0].status, 'review');
    assert.equal(branch.nodes[0].run.status, 'completed');
    assert.equal(branch.nodes[0].audit.reason, 'recovery');
    assert.equal(branch.stageReports.filter(item => item.runId === runId).length, 1);
    assert.equal(branch.acceptance.status, 'awaiting_acceptance');
    assert.equal(subagents.calls, 1);
  }
});
