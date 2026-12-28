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
