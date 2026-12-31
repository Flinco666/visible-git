import assert from 'node:assert/strict';
import test from 'node:test';
import { metrics, exportReport } from '../lib/insights.js';
const start='2026-01-01T00:00Z', now='2026-01-01T00:10Z';
const events=[{at:start,type:'run_started',runId:'r1',nodeId:'n1'},
  {at:now,type:'run_finished',runId:'r1',nodeId:'n1'},
  {at:now,type:'run_usage',runId:'r1',meta:{total:21,estimated:false}}];
const state={now,root:'D:\\Local\\Test',goal:{title:'<script>alert("x")</script>',objective:'api_key=abcdef',createdAt:start},
  projectId:'a',controller:{sessionId:'session-a'},sessions:{a:{events},b:{events}},
  branches:['a','b'].map(id=>({id,title:id,nodes:[{id:'n1',title:'Task',status:'done'}],acceptance:{label:'待验收',testLabel:'未执行'}}))};
test('Concurrent runs keep elapsed time, agent time and unavailable counters distinct',()=>{
  const x=metrics(state);
  assert.equal(x.elapsedMs,600000); assert.equal(x.ms,1200000);
  assert.equal(x.maxParallel,2); assert.equal(x.tokens,42); assert.equal(x.cacheRead,null);
});
test('Exports stay scoped and escape HTML, hide credentials and omit paths by default',async()=>{
  const svc={getState:async()=>state};
  for(const format of ['html','md','json']){
    const input={format,projectRoot:state.root,projectId:'a'};
    const r=await exportReport(svc,input,'session-a');
    assert.doesNotMatch(r.content,/abcdef|Local/);
    assert.match(r.content,/未执行/);
    if(format==='html') assert.doesNotMatch(r.content,/<script>/);
    if(format==='json') assert.equal(JSON.parse(r.content).projectId,'a');
    await assert.rejects(exportReport(svc,input,'session-b'));
    await assert.rejects(exportReport(svc,{...input,projectId:'b'},'session-a'));
  }
});

test('Exports warn about partial diffs in all formats and keep the original preview limit', async () => {
  const branch = { ...state.branches[0], materialized: true };
  const service = {
    getState: async () => ({ ...state, branches: [branch] }),
    getDiff: async () => ({ diff: 'first part', truncated: true }),
  };
  for (const format of ['json','md','html']) {
    const input = { format, projectRoot: state.root, projectId: state.projectId, include: { diff: true } };
    const { content } = await exportReport(service, input, 'session-a');
    assert.match(content, /当前节点差异已截断/);
    if (format === 'json') {
      const report = JSON.parse(content);
      assert.equal(report.branches[0].diff, 'first part');
      assert.equal(report.branches[0].diffTruncated, true);
      assert.equal(report.notes.length, 1);
    }
  }
});

test('Export history indicates omitted entries and clipped text only for selected sections', async () => {
  const logs = Array.from({ length: 40 }, () => ({ type: 'approved', text: 'x'.repeat(800) }));
  const chat = Array.from({ length: 20 }, () => ({ type: 'user_message', text: 'y'.repeat(2000) }));
  const session = { events: [...logs, ...chat, { type: 'prompt', text: 'not exported' }] };
  const service = {
    getState: async () => ({ ...state, sessions: { a: session }, branches: [{ ...state.branches[0], materialized: true }] }),
    getDiff: async () => ({ diff: 'complete', truncated: false }),
  };
  const read = async include => JSON.parse((await exportReport(service, {
    format: 'json', projectRoot: state.root, projectId: state.projectId, include,
  }, 'session-a')).content);
  const all = { logs: true, chat: true, diff: true };
  assert.deepEqual((await read(all)).notes, []);

  session.events.unshift({ type: 'approved', text: 'older log' });
  chat[0].text += 'hidden suffix';
  const report = await read(all);
  const [branch] = report.branches;
  assert.equal(branch.logs.length, 40);
  assert.equal(branch.logsTruncated, true);
  assert.equal(branch.conversation[0].length, 2000);
  assert.equal(branch.conversationTruncated, true);
  assert.equal(report.notes.length, 2);
  assert.doesNotMatch(JSON.stringify(report), /older log|hidden suffix|not exported/);
  const omitted = await read({});
  assert.deepEqual(omitted.notes, []);
  assert.equal(omitted.branches[0].logsTruncated, undefined);
  assert.equal(omitted.branches[0].conversationTruncated, undefined);
});

test('Exports keep review text after web links while hiding local paths and credentials', async () => {
  const objective = [
    '文档 https://docs.example.org/guide?lang=zh 请复查键盘操作。',
    'http://example.org/status 测试结束。 D:\\private-folder\\notes.txt',
    'https://reviewer:sample-pass@example.org/demo?token=sample-token',
    'https://example.org/guide /home/private-folder/notes.txt',
    'C:/private-folder/notes.txt',
    '\\\\server\\private-folder\\notes.txt',
    'file:///Users/private-folder/notes.txt',
  ].join('\n');
  const service = { getState: async () => ({ ...state, goal: { ...state.goal, objective } }) };
  for (const format of ['json', 'md', 'html']) {
    const { content } = await exportReport(service, { format, projectId: 'a', projectRoot: state.root }, 'session-a');
    assert.ok(content.includes('https://docs.example.org/guide?lang=zh 请复查键盘操作。'));
    assert.ok(content.includes('http://example.org/status 测试结束。'));
    assert.doesNotMatch(content, /private-folder|sample-pass|sample-token/);
  }
});
