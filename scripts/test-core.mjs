import { realpathSync } from 'node:fs';
import assert from 'node:assert/strict';
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { git, gitOk, refExists, text } from '../lib/git.js';
import { RoadmapService } from '../lib/roadmap-service.js';
import { buildNodePrompt } from '../lib/prompts.js';
import { ProjectRegistry, projectId } from '../lib/project-registry.js';
import { evaluateAcceptance, overlapWarnings } from '../lib/acceptance.js';
import { apply as applyRoadmap, needsCrossProjectConfirmation } from '../index.js';
import { measureRunUsage } from '../lib/token-usage.js';

const PARENT = { id: 'parent-session' };
// Keep short source checkouts self-contained. For long paths, use the
// process's approved temporary directory and a unique mkdtemp child.
const localTmp = path.join(import.meta.dirname, '..', '.test-tmp');
const fixtureBase = process.env.VG_TEST_ROOT ? path.resolve(process.env.VG_TEST_ROOT)
  : localTmp.length > 90 && tmpdir().length < localTmp.length ? realpathSync.native(tmpdir()) : localTmp;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}

async function waitFor(check, label = 'condition', timeout = 8000) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeout) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) { lastError = error; }
    await sleep(30);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

async function exists(file) { try { await access(file); return true; } catch { return false; } }

async function makeProject(extra = {}) {
  await mkdir(fixtureBase, { recursive: true });
  const root = await mkdtemp(path.join(fixtureBase, 'v-'));
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'package.json'), '{"name":"fixture","private":true}\n');
  await writeFile(path.join(root, 'src', 'app.js'), 'export const app = true;\n');
  for (const [name, content] of Object.entries(extra)) {
    const file = path.join(root, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  // Existing projects normally have a HEAD commit. The service deliberately
  // creates an empty baseline when the folder has no repository (so it never
  // sweeps unrelated files), therefore the fixture must establish a real
  // baseline before opening a branch worktree.
  await gitOk(root, ['init', '-b', 'main']);
  await gitOk(root, ['add', '--', '.']);
  await gitOk(root, ['commit', '--no-verify', '-m', 'chore: fixture baseline']);
  return root;
}

function createFakeSubagents(script) {
  const calls = [];
  const gates = [];
  return {
    calls,
    gates,
    async startActivation(spec) {
      assert.ok(spec.parent && spec.signal);
      const request = spec;
      const index = calls.length;
      calls.push(request);
      const gate = deferred();
      gates.push(gate);
      await script(index, request);
      return {
        childId: `child-${index}`,
        name: `executor-${index}`,
        result: gate.promise,
        dispose: async () => {
          if (gates[index] && !gates[index].settled) {
            gates[index].settled = true;
            gates[index].resolve({ stopReason: 'aborted', output: [], diagnostic: 'disposed' });
          }
        },
      };
    },
    finish(index, extra = {}) {
      const gate = gates[index];
      gate.settled = true;
      gate.resolve({ stopReason: 'completed', output: [{ type: 'text', text: `executor ${index} finished` }], ...extra });
    },
  };
}

function makeService(root, fake) {
  return new RoadmapService({ root, subagents: fake, agents: {}, logger: { warn() {}, error(message, error) { console.error(message, error); } } });
}

async function nodeOf(service, branchId, nodeId) {
  const state = await service.getState();
  const branch = state.branches.find((item) => item.id === branchId);
  return { state, branch, node: branch.nodes.find((item) => item.id === nodeId) };
}

async function cleanup(root) {
  // On Windows a git child may release a file handle a tick after the test
  // body finishes. Retry the whole removal instead of silently leaking a
  // half-deleted fixture.
  let lastError;
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
      return;
    } catch (error) {
      lastError = error;
      await sleep(120);
    }
  }
  console.warn(`[test] could not remove fixture ${root}: ${lastError?.message || lastError}`);
}

async function nestedCounter() {
  const parent = await makeProject();
  const root = path.join(parent, 'web-counter');
  await mkdir(root);
  await gitOk(root, ['init', '-b', 'main']);
  await gitOk(root, ['commit', '--allow-empty', '-m', 'counter baseline']);
  return { parent, root };
}

test('Counter regression: initial and incremental planning show root-relative paths and require explicit prefix confirmation', async () => {
  const { parent, root } = await nestedCounter();
  const { services, plan, calls } = initialFixture();
  plan.modules = [plan.modules[0]];
  plan.modules[0].firstNode.scope = ['web-counter/index.html', 'web-counter/README.md'];
  const fake = createFakeSubagents(async (_, { cwd }) => {
    await writeFile(path.join(cwd, 'index.html'), '<button>+</button>');
    await writeFile(path.join(cwd, 'README.md'), 'counter usage');
  });
  const service = new RoadmapService({ root, ...services, subagents: fake });
  try {
    const draft = await service.generateAutoPlan({ title: '网页计数器', objective: '在父工作区 web-counter 创建计数器' });
    assert.match(calls[0].system, /项目 Git 仓库根目录/);
    assert.deepEqual(draft.modules[0].firstNode.scope, ['web-counter/index.html', 'web-counter/README.md']);
    assert.deepEqual(draft.modules[0].scopeWarnings.map(w=>w.suggested), ['index.html', 'README.md']);
    await assert.rejects(service.confirmAutoPlan({ planId:draft.id, dispatch:true, parent:PARENT }), /同名目录/);
    assert.equal(fake.calls.length,0);
    const fixed = structuredClone(draft.modules);
    fixed[0].firstNode.scope = ['index.html', 'README.md'];
    const confirmed = await service.confirmAutoPlan({ planId:draft.id, modules:fixed, dispatch:true, parent:PARENT });
    const {branchId,nodeId} = confirmed.result.branches[0];
    fake.finish(0);
    const reviewed = await waitFor(async () => {
      const view = await nodeOf(service,branchId,nodeId);
      return view.branch.stageReports?.length ? view : null;
    });
    assert.equal(reviewed.node.audit.status, 'clean');
    assert.match(fake.calls[0].prompt[0].text, /Git 仓库根相对/);
    assert.equal(await exists(path.join(root,'index.html')), false);
    assert.equal(await exists(path.join(parent,'index.html')), false);
    const context = await service.changePlan({ action:'context' });
    const changes = [{ type:'add', branchId, reason:'补充样式', node:{ title:'样式完善', goal:'增加样式', scope:['web-counter/style.css'] } }];
    const delta = await service.changePlan({ action:'propose', projectId:context.projectId, projectRoot:root, base:context.base, message:'补充样式', changes });
    assert.deepEqual(delta.rows[0].scopeWarnings.map(w=>w.suggested), ['style.css']);
    assert.match(delta.description, /Git 仓库根相对.*web-counter\/style.css/);
    const confirm = {action:'confirm', projectId:context.projectId,projectRoot:root,planId:delta.id,revision:delta.revision,confirmed:true,acceptImpact:true};
    await assert.rejects(service.changePlan(confirm), /同名子目录/);
    changes[0].node.scope=['style.css'];
    const adjusted = await service.changePlan({...confirm,action:'adjust',base:context.base,message:'修正范围',changes});
    const saved = await service.changePlan({...confirm,revision:adjusted.revision});
    assert.deepEqual(saved.rows[0].node.scope,['style.css']);
  } finally { await cleanup(parent); }
});

test('Counter regression: executed historical node repair preserves bytes and Git history; genuine violations remain blocked', async () => {
  const { parent, root } = await nestedCounter();
  const fake = createFakeSubagents(async (_, {cwd}) => {
    await writeFile(path.join(cwd,'index.html'),'<button>+</button>\n');
    await writeFile(path.join(cwd,'README.md'),'counter usage\n');
  });
  const service = makeService(root, fake);
  try {
    await service.setGoal({ title:'历史计数器', objective:'修复旧节点范围' });
    const branch = await service.createBranch({ title:'计数器页面', goal:'生成两个文件' });
    const node = await service.addNode({ branchId:branch.id,title:'页面与文档',goal:'生成页面和文档',scope:['web-counter/index.html','web-counter/README.md'],confirmScopePrefix:true });
    const ids = {branchId:branch.id,nodeId:node.id};
    await service.setAuditPolicy({mode:'auto_retry',maxRetries:3});
    await service.dispatchNode({...ids,parent:PARENT});
    fake.finish(0, {output:[{type:'text',text:'<!-- AI_ROADMAP_STAGE_RESULT -->\n'+JSON.stringify({completed:['页面开发'],issues:['只有 README.md 越界'],userFacing:'README.md 越界',nextTitle:'修正文件',nextGoal:'删除 README.md',nextPrompt:'删除 README.md',scope:['README.md']})+'\n<!-- /AI_ROADMAP_STAGE_RESULT -->'}]});
    const blocked = await waitFor(async () => {
      const view = await nodeOf(service,branch.id,node.id);
      return view.branch.stageReports?.length ? view : null;
    });
    assert.equal(fake.calls.length,1,'prefix mismatch does not trigger destructive auto retry');
    assert.deepEqual(blocked.node.audit.anomalies.map(a=>a.path).sort(),['README.md','index.html']);
    for (const value of ['README.md','index.html','web-counter/index.html','web-counter/README.md','重新审计']) {
      assert.ok(blocked.branch.stageReports[0].text.includes(value),value);
      assert.ok(blocked.branch.acceptance.reasons.join(' ').includes(value),value);
    }
    const worktree=blocked.branch.worktreePath;
    const hashes=async()=>Promise.all(['index.html','README.md'].map(async file=>createHash('sha256').update(await readFile(path.join(worktree,file))).digest('hex')));
    const beforeHashes=await hashes();
    const head=await text(worktree,['rev-parse','HEAD']);
    const status=await text(worktree,['status','--porcelain']);
    const stateFile=path.join(root,'.ai-roadmap','branches.json');
    // Model an on-disk node created before explicit path-basis metadata existed.
    const legacy=JSON.parse(await readFile(stateFile,'utf8'));
    delete legacy.branches[0].nodes[0].scopeBasis;
    await writeFile(stateFile,JSON.stringify(legacy));
    const before=await readFile(stateFile,'utf8');
    const preview=await service.getScopeRepairPreview(ids);
    assert.equal(await readFile(stateFile,'utf8'),before);
    assert.deepEqual(preview.after,['index.html','README.md']);
    await assert.rejects(service.repairNodeScope({...ids,before:preview.before,previewToken:preview.previewToken}),/明确确认/);
    await assert.rejects(service.repairNodeScope({...ids,confirm:true,before:preview.before,previewToken:'stale'}),/重新获取/);
    await assert.rejects(service.repairNodeScope({...ids,confirm:true,before:preview.before,previewToken:preview.previewToken,scope:['**']}),/整个仓库/);
    const repaired=await service.repairNodeScope({...ids,confirm:true,before:preview.before,previewToken:preview.previewToken,scope:preview.after});
    assert.equal(repaired.audit.status,'clean');
    assert.deepEqual(await hashes(),beforeHashes);
    assert.equal(await text(worktree,['rev-parse','HEAD']),head);
    assert.equal(await text(worktree,['status','--porcelain']),status);
    const clean=await nodeOf(service,branch.id,node.id);
    assert.equal(clean.node.status,'review');
    assert.equal(clean.node.commit,null);
    assert.equal(clean.branch.acceptance.status,'awaiting_acceptance');
    for (const filename of ['a.txt','b.txt','c.txt','d.txt']) await writeFile(path.join(worktree,filename),'outside');
    const real=await service.auditNode({...ids});
    assert.equal(real.audit.status,'warning');
    assert.equal(real.audit.anomalies.length,4);
    const view=await nodeOf(service,branch.id,node.id);
    for (const file of ['a.txt','b.txt','c.txt','d.txt']) assert.match(view.branch.acceptance.reasons.join(' '),new RegExp(file));
    await assert.rejects(service.approveNode(ids),/审查未通过/);
  } finally { await cleanup(parent); }
});

test('Counter regression: existing same-name child is retained in planning and ambiguous historical preview', async () => {
  const {parent,root}=await nestedCounter();
  await mkdir(path.join(root,'web-counter'));
  await writeFile(path.join(root,'web-counter','index.html'),'nested baseline');
  await gitOk(root,['add','--','.']);
  await gitOk(root,['commit','-m','real nested directory']);
  const {services,plan}=initialFixture();
  plan.modules=[plan.modules[0]];
  plan.modules[0].firstNode.scope=['web-counter/index.html'];
  const fake=createFakeSubagents(async (index,{cwd})=>{
    if (index===0) await writeFile(path.join(cwd,'web-counter','index.html'),'nested edit');
    else await writeFile(path.join(cwd,'index.html'),'root edit');
  });
  const service=new RoadmapService({root,...services,subagents:fake});
  try {
    const draft=await service.generateAutoPlan({title:'同名子目录',objective:'确实修改同名子目录'});
    await assert.rejects(service.confirmAutoPlan({planId:draft.id}),/同名目录/);
    const confirmed=await service.confirmAutoPlan({planId:draft.id,confirmScopePrefix:true,dispatch:true,parent:PARENT});
    const {branchId,nodeId}=confirmed.result.branches[0];
    fake.finish(0);
    const first=await waitFor(async()=>{const view=await nodeOf(service,branchId,nodeId);return view.branch.stageReports?.length ? view:null;});
    assert.deepEqual(first.node.scope,['web-counter/index.html']);
    assert.equal(first.node.audit.status,'clean');
    assert.equal(first.node.scopeRepair,null);
    await service.approveNode({branchId,nodeId});
    const second=await service.addNode({branchId,title:'核对路径',goal:'继续编辑',scope:['web-counter/index.html'],confirmScopePrefix:true});
    await service.dispatchNode({branchId,nodeId:second.id,parent:PARENT});
    fake.finish(1);
    const next=await waitFor(async()=>{const view=await nodeOf(service,branchId,second.id);return view.branch.stageReports?.length===2 ? view:null;});
    assert.equal(next.node.audit.status,'warning');
    const ids={branchId,nodeId:second.id};
    const preview=await service.getScopeRepairPreview(ids);
    assert.equal(preview.safe,false);
    assert.equal(preview.prefixWarnings[0].ambiguous,true);
    assert.deepEqual(preview.after,['web-counter/index.html']);
    await assert.rejects(service.repairNodeScope({...ids,confirm:true,before:preview.before,previewToken:preview.previewToken}),/无法安全判定/);
    const retained=await service.repairNodeScope({...ids,confirm:true,before:preview.before,previewToken:preview.previewToken,scope:preview.after});
    assert.equal(retained.changed,false);
    assert.equal(retained.audit.status,'warning');
    assert.equal(await readFile(path.join(next.branch.worktreePath,'web-counter','index.html'),'utf8'),'nested edit');
  } finally { await cleanup(parent); }
});

test('Token regression: precise aggregate, partial usage and native per-call records have no duplicate input, cache or reasoning', () => {
  const visible={inputText:'x'.repeat(400),outputText:'y'.repeat(40)};
  assert.deepEqual(measureRunUsage({usage:{totalTokens:120000,inputTokens:110000,outputTokens:10000,cacheReadTokens:50000,reasoningTokens:4000}},[],visible),{total:120000,estimated:false,source:'result'});
  assert.deepEqual(measureRunUsage({},[{type:'assistant/message',data:{usage:{inputTokens:259,outputTokens:367,cacheReadTokens:23424,cacheWriteTokens:0,totalTokens:24050}}}],visible),{total:24050,estimated:false,source:'session_events'});
  assert.deepEqual(measureRunUsage({usage:{inputTokens:1000}},[],visible),{total:1010,estimated:true,source:'incomplete'});
  assert.deepEqual(measureRunUsage({},[],visible),{total:110,estimated:true,source:'incomplete'});
  const events=[{type:'assistant/message',data:{usage:{inputTokens:20,outputTokens:10}}},{type:'tool/result',data:{message:{content:'large file'}}},{type:'assistant/message',data:{usage:{inputTokens:500,outputTokens:2}}}];
  assert.deepEqual(measureRunUsage({},events,visible),{total:532,estimated:false,source:'session_events'});
  assert.deepEqual(measureRunUsage({},[{type:'assistant/attempt',data:{usage:{inputTokens:10,cacheReadTokens:100,outputTokens:2}}},{type:'assistant/message',data:{usage:{inputTokens:20,cacheReadTokens:200,outputTokens:3}}}],visible),{total:335,estimated:false,source:'session_events'});
  assert.equal(measureRunUsage({},[...events,{type:'assistant/message',data:{}}],visible).estimated,true);
});

test('Token regression: 120000 rotates after completion, acceptance rotates independently, and old events and worktree survive', async () => {
  const root=await makeProject();
  const fake=createFakeSubagents(async (i,{cwd})=>writeFile(path.join(cwd,'src','app.js'),`export const app = ${i+1};\n`));
  const service=makeService(root,fake);
  try {
    await service.setGoal({title:'用量轮换测试',objective:'核对会话与交接'});
    const branch=await service.createBranch({title:'用量验证',goal:'持续更新文件'});
    const node=await service.addNode({branchId:branch.id,title:'首节点',goal:'修改 app.js',scope:['src/app.js']});
    const ids={branchId:branch.id,nodeId:node.id};
    const first=(await service.getState()).sessions[branch.id].activeSessionId;
    await service.dispatchNode({...ids,parent:PARENT});
    const active=await nodeOf(service,branch.id,node.id);
    assert.equal(active.state.autoCompactTokens,120000);
    assert.equal(active.branch.activeSessionId,first);
    assert.equal(active.branch.sessionTokenTotal,0);
    fake.finish(0,{usage:{inputTokens:119990,outputTokens:9}});
    const under=await waitFor(async()=>{const v=await nodeOf(service,branch.id,node.id);return v.branch.stageReports?.length?v:null;});
    assert.equal(under.branch.sessionTokenTotal,119999);
    assert.equal(under.branch.sessionTokenEstimated,false);
    assert.equal(under.branch.activeSessionId,first);
    await service.dispatchNode({...ids,parent:PARENT});
    assert.equal((await nodeOf(service,branch.id,node.id)).branch.activeSessionId,first);
    fake.finish(1,{tokenUsage:{totalTokens:1},output:[{type:'text',text:'第二轮修改完成'}]});
    const rotated=await waitFor(async()=>{const v=await nodeOf(service,branch.id,node.id);return v.branch.stageReports?.length===2?v:null;});
    const session=rotated.state.sessions[branch.id];
    assert.notEqual(session.activeSessionId,first);
    assert.equal(session.tokenTotal,0);
    assert.equal(session.lastResetReason,'token_threshold');
    const divider=session.events.find(e=>e.type==='cold_restart'&&e.meta.reason==='token_threshold');
    assert.equal(divider.meta.tokenBefore,120000);
    assert.equal(divider.meta.tokenBeforeEstimated,false);
    const oldReport = session.events.find(e=>e.type==='stage_report'&&e.runId===rotated.node.run.runId);
    assert.equal(oldReport.sessionId, first);
    assert.ok(session.events.indexOf(oldReport) < session.events.indexOf(divider));
    assert.ok(session.events.filter(e=>e.type==='prompt'&&e.sessionId===first).length===2);
    assert.match(session.pendingHandoff.text,/src\/app.js/);
    assert.equal(await readFile(path.join(rotated.branch.worktreePath,'src','app.js'),'utf8'),'export const app = 2;\n');
    const approved=await service.approveNode(ids);
    assert.equal(approved.coldRestarted,true);
    const after=await service.getState();
    assert.equal(after.sessions[branch.id].lastResetReason,'node_approved');
    assert.ok(after.sessions[branch.id].events.some(e=>e.type==='cold_restart'&&e.meta.reason==='node_approved'));
    assert.ok(after.sessions[branch.id].events.some(e=>e.id===divider.id));
    const reloaded=await makeService(root,fake).getState();
    assert.equal(reloaded.sessions[branch.id].activeSessionId,after.sessions[branch.id].activeSessionId);
    assert.deepEqual(reloaded.sessions[branch.id].events,after.sessions[branch.id].events);
  } finally { await cleanup(root); }
});

test('Token regression: missing usage is estimated once and pending messages do not count before delivery', async () => {
  const root=await makeProject();
  const fake=createFakeSubagents(async (_, {cwd})=>writeFile(path.join(cwd,'src','app.js'),'export const app = 2;\n'));
  const service=makeService(root,fake);
  try {
    await service.setGoal({title:'缺少用量数据',objective:'估算可见文本'});
    const branch=await service.createBranch({title:'估算验证',goal:'更新文件'});
    const node=await service.addNode({branchId:branch.id,title:'执行任务',goal:'修改 app.js',scope:['src/app.js']});
    await service.postBranchMessage({branchId:branch.id,text:'请继续修改',autoExecute:false,parent:PARENT});
    assert.equal((await nodeOf(service,branch.id,node.id)).branch.sessionTokenTotal,0);
    await service.dispatchNode({branchId:branch.id,nodeId:node.id,parent:PARENT});
    const prompt=fake.calls[0].prompt[0].text;
    assert.match(prompt,/请继续修改/);
    const output='完成工作。';
    fake.finish(0,{output:[{type:'text',text:output}]});
    const view=await waitFor(async()=>{const v=await nodeOf(service,branch.id,node.id);return v.branch.stageReports?.length?v:null;});
    assert.equal(view.branch.sessionTokenEstimated,true);
    assert.equal(view.branch.sessionTokenTotal,Math.ceil(prompt.length/4)+Math.ceil(output.length/4));
    assert.equal(view.node.run.tokenUsage.source,'incomplete');
  } finally { await cleanup(root); }
});

test('Token regression: retain native child session telemetry even when the host releases its Agent before result', async () => {
  const root=await makeProject();
  const events=[{type:'assistant/message',data:{usage:{totalTokens:100000}}},{type:'session/end-seed',data:{inherited:true}},
    {type:'assistant/message',data:{usage:{inputTokens:200,outputTokens:20}}},
    {type:'tool/result',data:{message:{content:[{type:'text',text:'read file contents'}]}}},
    {type:'assistant/message',data:{usage:{inputTokens:500,outputTokens:10}}}];
  let resident=true;
  const child={session:{snapshotEvents:()=>events}};
  const fake=createFakeSubagents(async (_, spec)=>{
    assert.equal(spec.request.cwd,spec.cwd);
    assert.equal(spec.request.parent,spec.parent);
    await writeFile(path.join(spec.cwd,'src','app.js'),'export const app = 3;\n');
  });
  const service=new RoadmapService({root,subagents:fake,agents:{get:()=>resident?child:null}});
  try {
    await service.setGoal({title:'宿主事件用量',objective:'核对读取文件的模型调用'});
    const branch=await service.createBranch({title:'事件验证',goal:'更新文件'});
    const node=await service.addNode({branchId:branch.id,title:'变更文件',goal:'修改 app.js',scope:['src/app.js']});
    await service.dispatchNode({branchId:branch.id,nodeId:node.id,parent:PARENT});
    resident=false;
    fake.finish(0);
    const view=await waitFor(async()=>{const v=await nodeOf(service,branch.id,node.id);return v.branch.stageReports?.length?v:null;});
    assert.equal(view.branch.sessionTokenTotal,730);
    assert.equal(view.branch.sessionTokenEstimated,false);
    assert.equal(view.node.run.tokenUsage.source,'session_events');
  } finally {await cleanup(root);}
});

test('Token regression: a split Git index remains intact when threshold rotation defers WIP', async () => {
  const root=await makeProject();
  const fake=createFakeSubagents(async (_, {cwd})=>{
    await writeFile(path.join(cwd,'src','app.js'),'staged version\n');
    await gitOk(cwd,['add','--','src/app.js']);
    await writeFile(path.join(cwd,'src','app.js'),'working version\n');
  });
  const service=makeService(root,fake);
  try {
    await service.setGoal({title:'暂存区轮换测试',objective:'保留暂存和工作区'});
    const branch=await service.createBranch({title:'暂存验证',goal:'检查两个版本'});
    const node=await service.addNode({branchId:branch.id,title:'变更文件',goal:'修改 app.js',scope:['src/app.js']});
    const ids={branchId:branch.id,nodeId:node.id};
    await service.dispatchNode({...ids,parent:PARENT});
    fake.finish(0,{usage:{totalTokens:120000}});
    const view=await waitFor(async()=>{const v=await nodeOf(service,branch.id,node.id);return v.branch.stageReports?.length?v:null;});
    assert.equal(view.state.sessions[branch.id].lastResetReason,'token_threshold');
    assert.ok(view.state.sessions[branch.id].events.some(e=>e.type==='wip_deferred'));
    assert.equal(view.node.wip.length,0);
    assert.equal(await text(view.branch.worktreePath,['show',':src/app.js']),'staged version');
    assert.equal(await readFile(path.join(view.branch.worktreePath,'src','app.js'),'utf8'),'working version\n');
    assert.equal(await text(view.branch.worktreePath,['rev-parse','HEAD']),view.node.startSha);
    assert.equal(view.branch.acceptance.status,'blocked');
    await assert.rejects(service.approveNode(ids),/审查未通过/);
  } finally {await cleanup(root);}
});

test('Token regression: reload completes a persisted threshold rotation only once', async () => {
  const root=await makeProject();
  const fake=createFakeSubagents(async (_, {cwd})=>writeFile(path.join(cwd,'src','app.js'),'export const app = 4;\n'));
  const service=new RoadmapService({root,subagents:fake,autoCompactTokens:120001});
  try {
    await service.setGoal({title:'用量恢复测试',objective:'恢复阈值后的会话'});
    const branch=await service.createBranch({title:'恢复验证',goal:'修改文件'});
    const node=await service.addNode({branchId:branch.id,title:'变更文件',goal:'修改 app.js',scope:['src/app.js']});
    await service.dispatchNode({branchId:branch.id,nodeId:node.id,parent:PARENT});
    fake.finish(0,{usage:{totalTokens:120000}});
    const before=await waitFor(async()=>{const v=await nodeOf(service,branch.id,node.id);return v.branch.stageReports?.length?v:null;});
    assert.equal(before.branch.sessionTokenTotal,120000);
    const recovered=await makeService(root,fake).getState();
    const session=recovered.sessions[branch.id];
    assert.equal(session.lastResetReason,'token_threshold');
    assert.notEqual(session.activeSessionId,before.branch.activeSessionId);
    assert.equal(session.tokenTotal,0);
    assert.ok(session.pendingHandoff.text.includes('src/app.js'));
    const again=await makeService(root,fake).getState();
    assert.equal(again.sessions[branch.id].activeSessionId,session.activeSessionId);
    assert.equal(again.sessions[branch.id].events.filter(e=>e.type==='cold_restart').length,1);
  } finally {await cleanup(root);}
});

test('Stage revision: real modification request reuses the executor, consumes its report and preserves the user-edited next stage', async () => {
  const root = await makeProject();
  const receipt = (title, goal, prompt) => `已完成这一版。\n<!-- AI_ROADMAP_STAGE_RESULT -->\n${JSON.stringify({
    completed: ['更新 src/feature.js'], changes: ['src/feature.js'], tests: [{ command: 'node --test', exitCode: 0 }], issues: [],
    nextTitle: title, nextGoal: goal, nextPrompt: prompt, scope: ['src/**'], requiresConfirmation: true,
  })}\n<!-- /AI_ROADMAP_STAGE_RESULT -->`;
  const fake = createFakeSubagents(async (index, request) => {
    await writeFile(path.join(request.cwd, 'src', 'feature.js'), `export const feature = ${index + 1};\n`);
  });
  const service = makeService(root, fake);
  try {
    await service.setGoal({ title: '阶段修改回归', objective: '交付页面后按用户反馈修改，不自动进入下一阶段' });
    const branch = await service.createBranch({ title: '学习页', goal: '交付首版页面' });
    const node = await service.addNode({ branchId: branch.id, title: '首版页面', goal: '新增 src/feature.js', scope: ['src/**'] });
    await service.dispatchNode({ branchId: branch.id, nodeId: node.id, parent: PARENT });
    fake.finish(0, { output: [{ type: 'text', text: receipt('完善打印样式', '增加打印样式', '原始下一阶段提示词：增加打印样式。') }] });
    const first = await waitFor(async () => {
      const { branch: current } = await nodeOf(service, branch.id, node.id);
      return current?.stageReports?.length === 1 ? current : null;
    }, 'first report for revision');
    const oldReport = first.stageReports[0];
    await service.saveStagePromptDraft({ branchId: branch.id, reportId: oldReport.id, stageId: first.nextStage.id, prompt: '用户修改后的下一阶段：只补打印样式。' });
    const binding = { projectId: root, branchId: branch.id, nodeId: node.id, runId: oldReport.runId, reportId: oldReport.id, stageId: first.nextStage.id };
    await assert.rejects(() => service.requestStageRevision({ ...binding, text: '字号加一档' }), /确认|confirm/i);
    await assert.rejects(() => service.requestStageRevision({ ...binding, text: '字号加一档', confirm: true, projectId: 'other' }), /不属于当前项目/);
    assert.equal(fake.calls.length, 1, 'a request without explicit confirmation never launches');
    const revision = await service.requestStageRevision({ ...binding, text: '给日期字号加一档，并补一张窄屏截图。', confirm: true, parent: PARENT });
    assert.equal(revision.reportId, oldReport.id);
    assert.equal(revision.nextStagePreserved, true);
    assert.equal(revision.nextStageExecuted, false);
    assert.equal(fake.calls.length, 2);
    assert.match(JSON.stringify(fake.calls[1]), /给日期字号加一档/);
    const during = await nodeOf(service, branch.id, node.id);
    assert.equal(during.branch.nodes.length, 1, 'revision reuses the delivered node');
    assert.equal(during.node.status, 'running');
    assert.equal(during.branch.stageReports[0].handledBy, 'revision');
    const session = JSON.parse(await readFile(path.join(root, '.ai-roadmap', 'sessions', `${branch.id}.json`), 'utf8'));
    assert.ok(session.events.some((event) => event.type === 'stage_revision_requested' && event.role === 'user' && /字号加一档/.test(event.text)));
    await assert.rejects(() => service.requestStageRevision({ ...binding, text: '重复提交', confirm: true, parent: PARENT }), /已经处理/);
    await assert.rejects(() => service.continueStage({ ...binding, confirm: true, parent: PARENT }), /已经处理/);
    assert.equal(fake.calls.length, 2, 'the old report cannot start another run while revising');
    fake.finish(1, { output: [{ type: 'text', text: receipt('全新但未确认的下一阶段', '删除全部旧页面', '未确认的新提示词。') }] });
    const revised = await waitFor(async () => {
      const { branch: current } = await nodeOf(service, branch.id, node.id);
      return current?.stageReports?.length === 2 && current.pendingRevision == null ? current : null;
    }, 'revised stage report');
    assert.equal(revised.nodes.length, 1);
    assert.equal(revised.nodes[0].status, 'review');
    assert.equal(revised.stageReports[0].handledBy, 'revision');
    assert.equal(revised.stageReports[1].handledAt, undefined);
    assert.equal(revised.nextStage.title, '完善打印样式');
    assert.equal(revised.nextStage.prompt, '用户修改后的下一阶段：只补打印样式。');
    assert.equal(revised.nextStage.needsReconfirmation, true);
    assert.equal(revised.nextStage.revisionOfReportId, oldReport.id);
    assert.equal(revised.nextStage.sourceRunId, revised.stageReports[1].runId);
    assert.equal(revised.nextStage.previousAgentProposal.title, '全新但未确认的下一阶段');
    assert.equal(revised.revisionHistory.length, 1);
    assert.equal(fake.calls.length, 2, 'finishing the revision never auto-executes the old next stage');
  } finally { await cleanup(root); }
});

test('Stage 1: goal -> branch worktree -> prompt -> diff -> audit -> squash approval -> merge', async () => {
  const root = await makeProject();
  const fake = createFakeSubagents(async (index, request) => {
    if (index === 0) await writeFile(path.join(request.cwd, 'src', 'feature.js'), 'export const feature = 1;\n');
  });
  const service = makeService(root, fake);
  try {
    const goal = await service.setGoal({ title: '交付一个可验收的小功能', objective: '验证路线图 Stage 1 的 Git 闭环', plan: '先核心，再界面' });
    assert.ok(goal.createdAt);
    const branch = await service.createBranch({ title: '核心能力', goal: '新增 feature 模块', plan: '在 src 添加 feature', nextTarget: '实现 feature', summary: '尚未开始' });
    assert.equal(branch.gitBranch, `roadmap/${branch.id}`);
    assert.equal(branch.materialized, false);
    assert.equal(branch.worktreePath, null);
    assert.ok(branch.plannedWorktreePath);
    assert.equal(await exists(branch.plannedWorktreePath), false, 'branch creation is logical only');
    assert.equal(await refExists(root, `refs/heads/${branch.gitBranch}`), false, 'no real Git branch before first dispatch');
    assert.equal(await text(root, ['branch', '--show-current']), 'main');
    const goalDisk = JSON.parse(await readFile(path.join(root, '.ai-roadmap', 'goal.json'), 'utf8'));
    assert.equal(goalDisk.title, '交付一个可验收的小功能');
    const branchesDisk = JSON.parse(await readFile(path.join(root, '.ai-roadmap', 'branches.json'), 'utf8'));
    assert.equal(branchesDisk.branches.length, 1);
    assert.equal(branchesDisk.audit.mode, 'notify_only');
    assert.equal(branchesDisk.audit.maxRetries, 3);

    const node = await service.addNode({ branchId: branch.id, title: '实现 feature', goal: '导出常量 feature=1', scope: ['src/**'] });
    assert.equal(node.id, 'n1');
    const dispatched = await service.dispatchNode({ branchId: branch.id, nodeId: node.id, parent: PARENT });
    assert.equal(dispatched.status, 'running');
    assert.equal(fake.calls.length, 1);
    const materialized = (await service.getState()).branches.find((item) => item.id === branch.id);
    assert.equal(materialized.materialized, true);
    assert.equal(materialized.readiness.state, 'active');
    assert.equal(materialized.worktreePath, branch.plannedWorktreePath);
    assert.ok(await exists(path.join(materialized.worktreePath, '.git')));
    assert.equal(await refExists(root, `refs/heads/${branch.gitBranch}`), true);
    assert.match(await readFile(path.join(root, '.git', 'info', 'exclude'), 'utf8'), /\.ai-roadmap\//);
    branch.worktreePath = materialized.worktreePath;
    assert.equal(fake.calls[0].cwd, branch.worktreePath);
    assert.equal(fake.calls[0].provider, 'spawn');
    assert.equal(fake.calls[0].delivery, 'caller');
    assert.equal(fake.calls[0].maxDepth, 1, 'built-in children cannot recursively spawn agents');
    const prompt = fake.calls[0].prompt[0].text;
    assert.match(prompt, /交付一个可验收的小功能/);
    assert.match(prompt, /新增 feature 模块/);
    assert.match(prompt, /导出常量 feature=1/);
    assert.match(prompt, /git diff/);
    assert.match(prompt, /实现 feature/);
    assert.match(prompt, /Git 提交由 AI 路线图插件负责/);
    assert.match(prompt, /不要调用 send_message/);
    assert.match(prompt, /学习通.*ACL/);
    assert.ok(fake.calls[0].childId);
    assert.ok(service.executorIds.has(fake.calls[0].childId));

    let during = await nodeOf(service, branch.id, node.id);
    assert.equal(during.node.status, 'running');
    assert.ok(during.state.progress.running >= 1);
    const diff = await service.getDiff({ branchId: branch.id, nodeId: node.id });
    assert.match(diff.diff, /feature = 1/);
    assert.match(diff.diff, /new file mode/);
    const sessionDir = path.join(root, '.ai-roadmap', 'sessions');
    const session = JSON.parse(await readFile(path.join(sessionDir, `${branch.id}.json`), 'utf8'));
    assert.equal(session.branchId, branch.id);
    assert.ok(session.events.some((event) => event.type === 'prompt' && event.collapsed === true));
    assert.ok(session.events.some((event) => event.type === 'run_started'));

    fake.finish(0);
    const finished = await waitFor(async () => {
      const view = await nodeOf(service, branch.id, node.id);
      return view.node.status === 'review' ? view : null;
    }, 'review after execution');
    assert.equal(finished.node.run.status, 'completed');
    assert.equal(finished.node.audit.status, 'clean');
    assert.deepEqual(finished.node.audit.total, { files: 1, additions: 1, deletions: 0 });
    assert.equal(finished.branch.alert, false);
    assert.match(finished.state.branches[0].displayNextTarget, /实现 feature/);
    assert.equal(finished.state.progress.percent, 80);
    assert.equal(finished.state.branches[0].acceptance.status, 'awaiting_acceptance');
    // The fake executor only wrote source. It did not stage or commit it; the
    // plugin saves the audited file as a process checkpoint without accepting it.
    assert.ok(finished.node.pluginCheckpoint?.sha, 'plugin checkpoint exists');
    assert.equal(await text(root, ['rev-list', '--count', `${finished.node.startSha}..${branch.gitBranch}`]), '1');
    assert.equal(await text(branch.worktreePath, ['log', '-1', '--pretty=%s']), 'wip(roadmap): 实现 feature');
    assert.equal(await text(branch.worktreePath, ['status', '--porcelain']), '');
    assert.equal(finished.node.commit, null, 'checkpoint is not yet the formal accepted commit');

    const approval = await service.approveNode({ branchId: branch.id, nodeId: node.id });
    assert.equal(approval.status, 'done');
    assert.equal(approval.commit.author, 'AI Roadmap');
    assert.equal(await text(root, ['rev-list', '--count', `${finished.node.startSha}..${branch.gitBranch}`]), '1');
    const headMessage = await text(root, ['log', '-1', '--pretty=%s', branch.gitBranch]);
    assert.equal(headMessage, 'feat(roadmap): 实现 feature');
    assert.equal(await exists(path.join(root, 'src', 'feature.js')), false);
    assert.match(await gitOk(root, ['show', `${branch.gitBranch}:src/feature.js`]).then((result) => result.stdout), /feature = 1/);
    const accepted = await service.getState();
    assert.equal(accepted.progress.percent, 80, 'verified but not yet merged stays at estimated 80%');
    assert.equal(accepted.branches[0].acceptance.status, 'mergeable');

    const preview = await service.previewMerge({ branchId: branch.id });
    assert.equal(preview.status, 'ready');
    assert.equal(preview.targetBranch, 'main');
    assert.equal(preview.changed.total.files, 1);
    assert.match(preview.summary, /1 个文件/);
    const merged = await service.confirmMerge({ branchId: branch.id, requestId: preview.id });
    assert.ok(merged.mergedSha);
    assert.match(await readFile(path.join(root, 'src', 'feature.js'), 'utf8'), /feature = 1/);
    assert.equal(await text(root, ['branch', '--show-current']), 'main');
    const afterMerge = await nodeOf(service, branch.id, node.id);
    assert.equal(afterMerge.branch.status, 'merged');
    assert.equal(afterMerge.branch.merge.status, 'merged');
    assert.equal(afterMerge.branch.alert, false);
    assert.equal(afterMerge.state.progress.done, 1);
    assert.equal(afterMerge.state.progress.percent, 100);
    assert.equal(afterMerge.branch.acceptance.status, 'delivered');
  } finally { await cleanup(root); }
});

test('Stage 1: out-of-scope audit stays notify_only, cold restart saves WIP and injects previous diff without losing old events', async () => {
  const root = await makeProject();
  let outsideAtRestart = null;
  let restartPrompt = '';
  const fake = createFakeSubagents(async (index, request) => {
    if (index === 0) {
      await writeFile(path.join(request.cwd, 'outside.txt'), 'untracked out-of-scope work\n');
    } else {
      outsideAtRestart = await exists(path.join(request.cwd, 'outside.txt'));
      restartPrompt = request.prompt[0].text;
      await rm(path.join(request.cwd, 'outside.txt'));
      await mkdir(path.join(request.cwd, 'src', 'allowed'), { recursive: true });
      await writeFile(path.join(request.cwd, 'src', 'allowed', 'good.js'), 'export const good = true;\n');
    }
  });
  const service = makeService(root, fake);
  try {
    await service.setGoal({ title: '冷重启验证', objective: '验证审计与 WIP', plan: '通知优先' });
    const branch = await service.createBranch({ title: '冷重启分支', goal: '只在 allowed 目录做小改动', plan: '先做后审计', nextTarget: '写 allowed/good.js' });
    const node = await service.addNode({ branchId: branch.id, title: '受限节点', goal: '只新增 src/allowed/good.js', scope: ['src/allowed/**'] });
    await service.dispatchNode({ branchId: branch.id, nodeId: node.id, parent: PARENT });
    fake.finish(0);
    const finished = await waitFor(async () => {
      const view = await nodeOf(service, branch.id, node.id);
      return view.node.status === 'review' && view.node.audit?.status === 'warning' ? view : null;
    }, 'warning audit after first run');
    assert.equal(finished.branch.alert, true);
    assert.equal(finished.state.redCount, 1);
    assert.match(finished.state.redItems[0].message, /outside\.txt/);
    assert.equal(finished.node.audit.anomalies[0].path, 'outside.txt');
    assert.equal(finished.node.status, 'review');
    assert.equal(fake.calls.length, 1);
    await assert.rejects(() => service.approveNode({ branchId: branch.id, nodeId: node.id }), (error) => error.code === 'NOT_READY');
    const logsBefore = JSON.parse(await readFile(path.join(root, '.ai-roadmap', 'sessions', `${branch.id}.json`), 'utf8')).events;

    const restarted = await service.coldRestart({ branchId: branch.id, nodeId: node.id, parent: PARENT, note: '换一个全新会话继续，不要读旧聊天。' });
    assert.equal(restarted.status, 'running');
    assert.equal(fake.calls.length, 2);
    assert.equal(outsideAtRestart, true, 'WIP checkpoint should preserve the old worktree changes');
    assert.match(restartPrompt, /冷重启验证/);
    assert.match(restartPrompt, /冷重启分支/);
    assert.match(restartPrompt, /只在 allowed 目录做小改动/);
    assert.match(restartPrompt, /outside\.txt/);
    assert.match(restartPrompt, /git diff/);
    assert.match(restartPrompt, /换一个全新会话继续/);
    let running = await nodeOf(service, branch.id, node.id);
    assert.equal(running.node.wip.length, 1);
    assert.match(running.node.wip[0].ref, /refs\/ai-roadmap\/wip\//);
    assert.ok(await refExists(root, running.node.wip[0].ref));
    const wipChanged = await git(root, ['show', '--name-only', '--format=', running.node.wip[0].sha]);
    assert.match(wipChanged.stdout, /outside\.txt/);
    const sessionAfter = JSON.parse(await readFile(path.join(root, '.ai-roadmap', 'sessions', `${branch.id}.json`), 'utf8')).events;
    for (const old of logsBefore) assert.ok(sessionAfter.some((event) => event.id === old.id), `old event ${old.id} must remain`);
    const divider = sessionAfter.find((event) => event.type === 'cold_restart');
    assert.equal(divider.divider, true);
    assert.match(divider.title, /冷重启/);
    const coldPrompt = fake.calls[1].prompt[0].text;
    assert.match(coldPrompt, /已经改动|已改动/);

    fake.finish(1);
    const clean = await waitFor(async () => {
      const view = await nodeOf(service, branch.id, node.id);
      return view.node.status === 'review' && view.node.audit?.status === 'clean' ? view : null;
    }, 'clean audit after cold restart');
    assert.equal(clean.branch.alert, false);
    assert.equal(clean.state.redCount, 0);
    assert.equal(clean.node.retries, 0);
    const official = await service.approveNode({ branchId: branch.id, nodeId: node.id });
    const officialFiles = await gitOk(root, ['show', '--name-only', '--format=', official.commit.sha]).then((result) => result.stdout.trim().split(/\r?\n/).filter(Boolean));
    assert.deepEqual(officialFiles, ['src/allowed/good.js']);
    assert.ok(await refExists(root, running.node.wip[0].ref), 'WIP ref remains an archive after squash');
  } finally { await cleanup(root); }
});

test('Stage 1: notify_only switch to auto_retry retries deviations with a hard limit', async () => {
  const root = await makeProject();
  const fake = createFakeSubagents(async (index, request) => {
    if (index === 0) {
      await writeFile(path.join(request.cwd, 'bad.txt'), 'first attempt wandered\n');
    } else if (index === 1) {
      await rm(path.join(request.cwd, 'bad.txt'));
      await mkdir(path.join(request.cwd, 'src', 'a'), { recursive: true });
      await writeFile(path.join(request.cwd, 'src', 'a', 'ok.js'), 'export const ok = true;\n');
    } else if (index === 2) {
      await writeFile(path.join(request.cwd, 'still-bad.txt'), 'second node wandered\n');
    }
  });
  const service = makeService(root, fake);
  try {
    await service.setGoal({ title: '自动纠偏验证', objective: '验证重试上限', plan: 'notify_only 起步' });
    await service.setAuditPolicy({ mode: 'auto_retry', maxRetries: 2 });
    const branch = await service.createBranch({ title: '自动重试分支', goal: '只改 src/a/ok.js', plan: '审计发现偏差后自动纠偏' });
    const node = await service.addNode({ branchId: branch.id, title: '写 ok.js', goal: '只新增 src/a/ok.js', scope: ['src/a/**'] });
    await service.dispatchNode({ branchId: branch.id, nodeId: node.id, parent: PARENT });
    fake.finish(0);
    await waitFor(() => fake.calls.length === 2, 'automatic retry dispatch');
    const retryPrompt = fake.calls[1].prompt[0].text;
    assert.match(retryPrompt, /bad\.txt/);
    assert.match(retryPrompt, /偏离|偏差|审计|自动重试|越界/);
    const mid = await nodeOf(service, branch.id, node.id);
    assert.equal(mid.node.retries, 1);
    assert.equal(mid.node.status, 'running');
    assert.equal(mid.node.run.status, 'running');
    fake.finish(1);
    const fixed = await waitFor(async () => {
      const view = await nodeOf(service, branch.id, node.id);
      return view.node.status === 'review' && view.node.audit?.status === 'clean' ? view : null;
    }, 'clean after retry');
    assert.equal(fixed.node.retries, 1);
    assert.equal(fixed.branch.alert, false);
    assert.equal(fake.calls.length, 2);
    const session = JSON.parse(await readFile(path.join(root, '.ai-roadmap', 'sessions', `${branch.id}.json`), 'utf8')).events;
    assert.ok(session.some((event) => event.type === 'audit_warning'));
    assert.ok(session.some((event) => event.type === 'audit_retry' && event.title.includes('1/2')));
    await service.approveNode({ branchId: branch.id, nodeId: node.id });

    await service.setAuditPolicy({ maxRetries: 1 });
    const node2 = await service.addNode({ branchId: branch.id, title: '会一直跑偏的节点', goal: '只改 src/a/again.js', scope: ['src/a/**'] });
    await service.dispatchNode({ branchId: branch.id, nodeId: node2.id, parent: PARENT });
    fake.finish(2);
    await waitFor(() => fake.calls.length === 4, 'one allowed retry for node 2');
    // Index 3 is an auto-retry for node 2; it produces no file changes, then hits the cap.
    fake.finish(3);
    const capped = await waitFor(async () => {
      const view = await nodeOf(service, branch.id, node2.id);
      return view.node.status === 'review' && view.node.audit?.exhausted ? view : null;
    }, 'exhausted audit after reaching retry cap');
    assert.equal(capped.node.retries, 1);
    assert.equal(capped.node.audit.status, 'warning');
    assert.equal(capped.branch.alert, true);
    assert.equal(fake.calls.length, 4);
    const logs = JSON.parse(await readFile(path.join(root, '.ai-roadmap', 'sessions', `${branch.id}.json`), 'utf8')).events;
    assert.ok(logs.some((event) => event.type === 'audit_exhausted'));
  } finally { await cleanup(root); }
});

test('Stage 1: conflicts are summarized, block confirmation, and never merge without a clean preview', async () => {
  const root = await makeProject();
  const fake = createFakeSubagents(async (index, request) => {
    const content = index === 0 ? 'export const shared = "from-x";\n' : 'export const shared = "from-y";\n';
    await writeFile(path.join(request.cwd, 'src', 'app.js'), content);
  });
  const service = makeService(root, fake);
  try {
    await service.setGoal({ title: '冲突验证', objective: '验证冲突不自动入库', plan: '每个分支独立 worktree' });
    const x = await service.createBranch({ title: '分支 X', goal: '把 app 改为 from-x', plan: '直接修改共享文件' });
    const y = await service.createBranch({ title: '分支 Y', goal: '把 app 改为 from-y', plan: '直接修改共享文件' });
    const nx = await service.addNode({ branchId: x.id, title: 'X 节点', goal: '只改 src/app.js', scope: ['src/'] });
    const ny = await service.addNode({ branchId: y.id, title: 'Y 节点', goal: '只改 src/app.js', scope: ['src/'] });
    await service.dispatchNode({ branchId: x.id, nodeId: nx.id, parent: PARENT });
    await service.dispatchNode({ branchId: y.id, nodeId: ny.id, parent: PARENT });
    fake.finish(0); fake.finish(1);
    await waitFor(async () => (await nodeOf(service, x.id, nx.id)).node.status === 'review' && (await nodeOf(service, y.id, ny.id)).node.status === 'review', 'both nodes reviewed');
    await service.approveNode({ branchId: x.id, nodeId: nx.id });
    await service.approveNode({ branchId: y.id, nodeId: ny.id });

    const previewX = await service.previewMerge({ branchId: x.id });
    assert.equal(previewX.status, 'ready');
    const mergeX = await service.confirmMerge({ branchId: x.id, requestId: previewX.id });
    assert.ok(mergeX.mergedSha);
    const mainBefore = await readFile(path.join(root, 'src', 'app.js'), 'utf8');
    assert.match(mainBefore, /from-x/);

    const previewY = await service.previewMerge({ branchId: y.id });
    assert.equal(previewY.status, 'conflict');
    assert.deepEqual(previewY.files, ['src/app.js']);
    assert.match(previewY.recommendation, /冲突/);
    assert.match(previewY.recommendation, /src\/app\.js/);
    assert.match(previewY.summary, /冲突/);
    await assert.rejects(
      () => service.confirmMerge({ branchId: y.id, requestId: previewY.id }),
      (error) => error.code === 'CONFLICT' && /冲突/.test(error.message),
    );
    assert.equal(await readFile(path.join(root, 'src', 'app.js'), 'utf8'), mainBefore);
    assert.equal(await text(root, ['status', '--porcelain', '--untracked-files=no']), '');
    const state = await service.getState();
    assert.ok(state.redItems.some((item) => item.kind === 'merge_conflict' && item.branchId === y.id));
    assert.equal(state.branches.find((branch) => branch.id === y.id).status, 'active');
  } finally { await cleanup(root); }
});

test('Stage 1: child branch forks from parent branch HEAD and keeps an independent worktree', async () => {
  const root = await makeProject();
  const fake = createFakeSubagents(async (index, request) => {
    await writeFile(path.join(request.cwd, 'src', 'parent.js'), 'export const parentReady = true;\n');
  });
  const service = makeService(root, fake);
  try {
    await service.setGoal({ title: '分叉验证', objective: '验证父子关联', plan: '父分支先验收一个节点' });
    const parent = await service.createBranch({ title: '父分支', goal: '父目标', plan: '父方案' });
    const node = await service.addNode({ branchId: parent.id, title: '父节点', goal: '新增 src/parent.js', scope: ['src/'] });
    await service.dispatchNode({ branchId: parent.id, nodeId: node.id, parent: PARENT });
    fake.finish(0);
    await waitFor(async () => (await nodeOf(service, parent.id, node.id)).node.status === 'review', 'parent review');
    await service.approveNode({ branchId: parent.id, nodeId: node.id });
    const parentHead = await text(root, ['rev-parse', parent.gitBranch]);
    const child = await service.createBranch({ title: '子分支', goal: '在父基础上继续', plan: '从父分支分叉', parentId: parent.id });
    assert.equal(child.parentId, parent.id);
    assert.equal(child.materialized, false);
    assert.equal(child.worktreePath, null);
    assert.equal(await refExists(root, `refs/heads/${child.gitBranch}`), false);
    const childNode = await service.addNode({ branchId: child.id, title: '基于父分支继续', goal: '读取 src/parent.js', scope: ['src/'] });
    await service.dispatchNode({ branchId: child.id, nodeId: childNode.id, parent: PARENT });
    const childState = await service.getState();
    const childReady = childState.branches.find((branch) => branch.id === child.id);
    const parentReady = childState.branches.find((branch) => branch.id === parent.id);
    assert.equal(childReady.baseSha, parentHead, 'fork baseline is captured at first materialization from the parent branch ref');
    assert.notEqual(childReady.worktreePath, parentReady.worktreePath);
    assert.ok(await exists(path.join(childReady.worktreePath, 'src', 'parent.js')));
    assert.equal(await exists(path.join(root, 'src', 'parent.js')), false);
    assert.equal(childState.branches.length, 2);
    assert.equal(childReady.parentId, parent.id);
    assert.equal(fake.calls[1].cwd, childReady.worktreePath);
    const session = JSON.parse(await readFile(path.join(root, '.ai-roadmap', 'sessions', `${child.id}.json`), 'utf8'));
    assert.match(session.events[0].title, /父分支/);
    assert.equal(session.events[0].meta.parentId, parent.id);
  } finally { await cleanup(root); }
});

test('Stage 1 helpers: prompt includes injected context and scope glob matching stays predictable', async () => {
  const { matchesScope, normalizeScope } = await import('../lib/roadmap-service.js');
  assert.deepEqual(normalizeScope('src/a/\n docs/x.md, src/a/'), ['src/a/', 'docs/x.md']);
  assert.equal(matchesScope('src/a/b.js', ['src/a/**']), true);
  assert.equal(matchesScope('src/a.js', ['src/a/**']), false);
  assert.equal(matchesScope('docs/a.md', ['docs/']), true);
  assert.equal(matchesScope('docsx/a.md', ['docs/']), false);
  assert.equal(matchesScope('src/deep/x.js', ['**/*.js']), true);
  assert.equal(matchesScope('README.md', []), true);
  const prompt = buildNodePrompt({
    goal: { title: '总目标', objective: '目标说明' },
    branch: { id: 'b1', title: '分支标题', goal: '分支目标', plan: '分支方案', summary: '现状', nextTarget: '下一步' },
    node: { id: 'n1', title: '节点', goal: '节点目标', scope: ['src/'], startSha: 'a'.repeat(40) },
    changes: { files: [{ path: 'src/changed.js', status: 'M', additions: 2, deletions: 1 }], total: { files: 1, additions: 2, deletions: 1 } },
    mode: 'cold_restart', note: '简要说明', violations: [],
  });
  for (const value of ['总目标', '目标说明', '分支目标', '分支方案', '节点目标', 'src/changed.js', 'M src/changed.js', 'git diff', '简要说明', '冷重启', 'aaaaaaa']) assert.ok(prompt.includes(value), `prompt should include ${value}`);
});

test('Iteration: versions archive the old version, modules link to branches, and derived branches keep their lineage', async () => {
  const root = await makeProject();
  const fake = createFakeSubagents(async (index, request) => {
    await writeFile(path.join(request.cwd, 'src', 'module.js'), 'export const core = "v1";\n');
  });
  const service = makeService(root, fake);
  try {
    await service.setGoal({ title: '多版本 MVP', objective: 'v1 交付，v2 再演进' });
    const core = await service.createBranch({ title: '核心模块分支', goal: '交付真实读取核心', plan: '先实现读取' });
    const node = await service.addNode({ branchId: core.id, title: '交付核心文件', goal: '新增 src/module.js', scope: ['src/'] });
    let state = await service.getState();
    const auto = state.modules.find((module) => module.branchIds.includes(core.id));
    assert.equal(auto.name, core.title);
    await service.saveModule({ id: auto.id, name: '真实读取', plan: '文件读取与解析', branchIds: [core.id] });
    await service.updateBranch({ branchId: core.id, summary: '核心已跑通' });
    state = await service.getState();
    assert.equal(state.modules.find((module) => module.id === auto.id).name, '真实读取');
    assert.equal(state.modules.find((module) => module.id === auto.id).auto, false);

    await service.dispatchNode({ branchId: core.id, nodeId: node.id, parent: PARENT });
    fake.finish(0);
    await waitFor(async () => (await nodeOf(service, core.id, node.id)).node.status === 'review', 'module node review');
    await service.approveNode({ branchId: core.id, nodeId: node.id });

    const v2 = await service.createVersion({ label: 'v2.0', title: 'AI 处理', description: '在 v1 上继续' });
    assert.match(v2.baselineSha, /^[0-9a-f]{40}$/);
    assert.ok(v2.parentVersionId);
    await assert.rejects(
      () => service.addNode({ branchId: core.id, title: '旧版本禁止写入', goal: '不应成功' }),
      (error) => error.code === 'READ_ONLY',
    );
    const next = await service.createBranch({ title: 'AI 处理分支', goal: '在 v2 里复用 v1 并扩展', plan: '沿用核心模块', derivedFromBranchId: core.id });
    assert.equal(next.version, v2.id);
    assert.equal(next.derivedFromBranchId, core.id);
    state = await service.getState();
    assert.equal(state.currentVersionId, v2.id);
    assert.equal(state.currentVersion.parentVersionId, v1id(state));
    assert.equal(state.versions.find((v) => v.id === state.currentVersion.parentVersionId).status, 'archived');
    assert.equal(state.progress.percent, 0);
    assert.ok(state.modules.some((module) => module.name === 'AI 处理分支' && module.branchIds.includes(next.id)));

    await service.selectVersion({ versionId: v1id(state) });
    state = await service.getState();
    assert.equal(state.currentVersion.status, 'archived');
    assert.equal(state.branches.find((branch) => branch.id === core.id).archived, true);
    const versions = JSON.parse(await readFile(path.join(root, '.ai-roadmap', 'versions.json'), 'utf8'));
    assert.equal(versions.versions.length, 2);
    assert.equal(versions.versions[1].parentVersionId, versions.versions[0].id);
    assert.ok(versions.versions[1].baselineSha);
    const branches = JSON.parse(await readFile(path.join(root, '.ai-roadmap', 'branches.json'), 'utf8'));
    assert.equal(branches.branches.find((branch) => branch.id === next.id).derivedFromBranchId, core.id);
  } finally { await cleanup(root); }
});

function v1id(state) { return state.versions.find((version) => version.label === 'v1.0').id; }

test('Iteration: project binding prefers explicit sessions, never auto-binds reads or previews, supports many conversations per project', async () => {
  const base = fixtureBase;
  await mkdir(base, { recursive: true });
  const home = await mkdtemp(path.join(base, 'vr-'));
  const alpha = path.join(home, 'alpha');
  const beta = path.join(home, 'beta');
  const nested = path.join(alpha, 'packages', 'web');
  await mkdir(nested, { recursive: true });
  await mkdir(path.join(alpha, '.ai-roadmap'), { recursive: true });
  await mkdir(path.join(beta, '.ai-roadmap'), { recursive: true });
  const ws = [
    { id: 'ws-a', title: 'Alpha', path: alpha, sessionIds: ['session-a'] },
    { id: 'ws-b', title: 'Beta', path: beta, sessionIds: ['session-b'] },
  ];
  const registry = new ProjectRegistry({
    ctx: {}, config: { registryFile: path.join(home, 'project-roots.json') },
    getService: (name) => name === 'workspaceRegistry' ? { list: () => ws } : undefined,
    makeService: (root) => ({ root, getState: async () => ({ root, initialized: true }) }),
    logger: { warn() {} },
  });
  try {
    // A fresh conversation has no project association. Neither a matching
    // workspace nor a model-supplied directory is an explicit user choice.
    for (const [sessionId, workspaceRoot] of [['session-a', alpha], ['session-nested', nested], ['session-b', beta]]) {
      const unbound = await registry.resolve({ sessionId, workspaceRoot });
      assert.equal(unbound.root, null);
      assert.equal(unbound.source, 'unbound');
      assert.equal(unbound.bound, false);
      assert.equal(unbound.sessionBound, false);
      assert.equal(unbound.unbound, true);
      assert.equal(await registry._readBinding(sessionId), null);
    }
    const metadata = await registry.projectList(null, 'session-a', { metadataOnly: true });
    const alphaMetadata = metadata.find((row) => row.root === alpha);
    assert.ok(alphaMetadata);
    assert.equal(alphaMetadata.goal, undefined);
    assert.equal(alphaMetadata.branchCount, undefined);
    assert.equal(alphaMetadata.progress, undefined);
    assert.equal(alphaMetadata.binding, undefined);
    await assert.rejects(registry.resolve({ sessionId: 'session-a', workspaceRoot: alpha, forWrite: true }), /暂不关联项目/);
    await assert.rejects(registry.resolve({ sessionId: 'session-a', projectRoot: beta, forWrite: true }), /暂不关联项目/);

    // Inspection is still possible without consenting to a write or binding.
    const inspected = await registry.resolve({ sessionId: 'session-a', projectRoot: beta, forWrite: false });
    assert.equal(inspected.root, beta);
    assert.equal(inspected.source, 'explicit-readonly');
    assert.equal(inspected.bound, false);
    assert.equal(inspected.unbound, true);
    // Viewing another project is read-only: no implicit binding.
    assert.equal(await registry._readBinding('session-a'), null);
    await assert.rejects(registry.resolve({ sessionId: 'session-a', projectRoot: beta, forWrite: true, confirmSwitch: true }), /暂不关联项目/);

    // Only an explicit association enables a bound write path.
    await registry.bindSession('session-a', beta, { title: '排错对话' });
    const bound = await registry.resolve({ sessionId: 'session-a', workspaceRoot: alpha });
    assert.equal(bound.root, beta);
    assert.equal(bound.source, 'session');
    const saved = JSON.parse(await readFile(path.join(beta, '.ai-roadmap', 'workspace.json'), 'utf8'));
    assert.equal(saved.sessions['session-a'].workspaceRoot, beta);
    assert.equal(saved.sessions['session-a'].projectId, projectId(beta));
    const fallback = await registry.resolve({ sessionId: 'unknown' });
    assert.equal(fallback.root, null);
    assert.equal(fallback.source, 'unbound');
    assert.equal(fallback.unbound, true);

    // Many conversations can bind to one project, each with its own true title.
    await registry.bindSession('session-arch', beta, { title: '架构讨论' });
    await registry.bindSession('session-debug', beta, { title: '排错对话' });
    let linked = await registry.boundSessions(beta);
    assert.ok(linked.some((row) => row.id === 'session-arch' && row.title === '架构讨论'));
    assert.ok(linked.some((row) => row.id === 'session-debug' && row.title === '排错对话'));
    assert.ok(linked.some((row) => row.id === 'session-a'));
    // Releasing one conversation removes only its association metadata: the
    // other bindings, project roadmap files and Git history remain untouched.
    const goalFile = path.join(beta, '.ai-roadmap', 'goal.json');
    const branchFile = path.join(beta, '.ai-roadmap', 'branches.json');
    const goalBeforeUnbind = '{"title":"Beta goal","preserved":true}\n';
    const branchesBeforeUnbind = '{"branches":[{"id":"old-branch","preserved":true}]}\n';
    await writeFile(goalFile, goalBeforeUnbind);
    await writeFile(branchFile, branchesBeforeUnbind);
    assert.equal(await registry.unbindSession('session-a'), true);
    linked = await registry.boundSessions(beta);
    assert.equal(linked.some((row) => row.id === 'session-a'), false);
    assert.equal(linked.filter((row) => ['session-arch', 'session-debug'].includes(row.id)).length, 2);
    assert.equal(await readFile(goalFile, 'utf8'), goalBeforeUnbind);
    assert.equal(await readFile(branchFile, 'utf8'), branchesBeforeUnbind);
    const afterUnbind = await registry.resolve({ sessionId: 'session-a', workspaceRoot: alpha });
    assert.equal(afterUnbind.root, null);
    assert.equal(afterUnbind.source, 'unbound');
    assert.equal(afterUnbind.unbound, true);

    // Initialized projects nested below a workspace stay discoverable and
    // their own conversation bindings survive a registry restart.
    const nestedProject = path.join(alpha, 'examples', 'nested-demo');
    await mkdir(path.join(nestedProject, '.ai-roadmap'), { recursive: true });
    await writeFile(path.join(nestedProject, '.ai-roadmap', 'goal.json'), '{}\n');
    await writeFile(path.join(nestedProject, '.ai-roadmap', 'branches.json'), '{}\n');
    registry._nestedCache.at = 0;
    const listed = await registry.projectList(beta, 'session-a');
    assert.ok(listed.some((row) => row.root === nestedProject && row.initialized === true));
    // A project remembered from an earlier explicit browse/binding can live
    // outside all DSH workspaces. It must be in the picker after a restart.
    // Stale indexed paths that no longer contain a roadmap must not be listed.
    const remembered = path.join(home, 'remembered-outside');
    const deleted = path.join(home, 'remembered-but-deleted');
    await mkdir(path.join(remembered, '.ai-roadmap'), { recursive: true });
    await writeFile(path.join(remembered, '.ai-roadmap', 'goal.json'), '{}\n');
    await writeFile(path.join(remembered, '.ai-roadmap', 'branches.json'), '{}\n');
    await writeFile(path.join(home, 'project-roots.json'), JSON.stringify([remembered, deleted]));
    const withRemembered = await registry.projectList(beta, 'session-a');
    assert.ok(withRemembered.some((row) => row.root === remembered && row.initialized === true));
    assert.equal(withRemembered.some((row) => row.root === deleted), false);
    await registry.bindSession('session-nested', nestedProject, { title: '嵌套项目主对话' });
    const restarted = new ProjectRegistry({
      ctx: {}, config: { registryFile: path.join(home, 'project-roots.json') },
      getService: (name) => name === 'workspaceRegistry' ? { list: () => ws } : undefined,
      makeService: (root) => ({ root, getState: async () => ({ root, initialized: true }) }),
      logger: { warn() {} },
    });
    assert.equal(await restarted._readBinding('session-nested'), nestedProject);
    const nestedLinked = await restarted.boundSessions(nestedProject);
    assert.ok(nestedLinked.some((row) => row.id === 'session-nested' && row.title === '嵌套项目主对话'));
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('Iteration: duplicate bindings use the newest explicit association and a rebind cleans orphan copies even with an empty cache', async () => {
  const base = fixtureBase;
  await mkdir(base, { recursive: true });
  const home = await mkdtemp(path.join(base, 'vb-'));
  const alpha = path.join(home, 'alpha');
  const beta = path.join(home, 'beta');
  await mkdir(path.join(alpha, '.ai-roadmap'), { recursive: true });
  await mkdir(path.join(beta, '.ai-roadmap'), { recursive: true });
  const ws = [
    { id: 'ws-a', title: 'Alpha', path: alpha, sessionIds: [] },
    { id: 'ws-b', title: 'Beta', path: beta, sessionIds: [] },
  ];
  const makeRegistry = () => new ProjectRegistry({
    ctx: {}, config: { registryFile: path.join(home, 'registry.json') },
    getService: (name) => name === 'workspaceRegistry' ? { list: () => ws } : undefined,
    makeService: (root) => ({ root, getState: async () => ({ root, initialized: true }) }),
    logger: { warn() {} },
  });
  const writeWs = (root, data) => writeFile(path.join(root, '.ai-roadmap', 'workspace.json'), JSON.stringify(data, null, 2));
  const sessionId = 'session-duplicate';
  try {
    // Reproduce an old orphan left in Alpha while the user's latest explicit
    // choice moved the conversation to Beta. A fresh process has no cache.
    await writeWs(alpha, {
      name: '旧项目', workspaceRoot: alpha,
      sessions: { [sessionId]: { workspaceRoot: alpha, boundAt: '2026-12-22T16:16:23.182Z', title: '旧绑定' } },
    });
    await writeWs(beta, {
      name: '新项目', workspaceRoot: beta,
      sessions: { [sessionId]: { workspaceRoot: beta, boundAt: '2026-12-22T17:03:07.181Z', title: '最新对话' } },
      controller: { sessionId, title: '最新对话', boundAt: '2026-12-22T17:03:07.183Z' },
    });
    const afterReload = makeRegistry();
    assert.equal(await afterReload._readBinding(sessionId), beta);
    assert.equal((await afterReload.resolve({ sessionId })).root, beta);
    assert.deepEqual((await afterReload.boundSessions(alpha)).map((row) => row.id), []);
    assert.deepEqual((await afterReload.boundSessions(beta)).map((row) => row.id), [sessionId]);

    // An explicit bind must remove every stale copy, not just the in-memory
    // one. The old project must not keep pointing at a controller that has
    // moved elsewhere.
    await afterReload.bindSession(sessionId, alpha, { title: '重新选择旧项目' });
    const oldBeta = JSON.parse(await readFile(path.join(beta, '.ai-roadmap', 'workspace.json'), 'utf8'));
    assert.equal(oldBeta.sessions[sessionId], undefined);
    assert.equal(oldBeta.controller, undefined);
    assert.equal(oldBeta.controllerExplicitlyUnset, true);
    const nextProcess = makeRegistry();
    assert.equal(await nextProcess._readBinding(sessionId), alpha);
    assert.equal((await nextProcess.resolve({ sessionId })).root, alpha);
    assert.deepEqual((await nextProcess.boundSessions(beta)).map((row) => row.id), []);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('Iteration: drawer message shares the active session, model is passed through, and reset keeps old events with a WIP handoff', async () => {
  const root = await makeProject();
  const fake = createFakeSubagents(async (index, request) => {
    if (index === 0) await writeFile(path.join(request.cwd, 'src', 'work.js'), 'export const work = 1;\n');
  });
  const synced = [];
  const followups = [];
  const parent = { ...PARENT, inject: (message) => synced.push(message) };
  const agents = { get: () => ({ followup: async (message) => followups.push(message) }) };
  const service = new RoadmapService({ root, subagents: fake, agents, logger: { warn() {}, error(message, error) { console.error(message, error); } } });
  try {
    await service.setGoal({ title: '双入口与冷重启', objective: '同一个分支会话；验收后重置' });
    const branch = await service.createBranch({ title: '执行分支', goal: '完成 src/work.js', plan: '写实现并测试' });
    const node = await service.addNode({ branchId: branch.id, title: '实现工作文件', goal: '新增 src/work.js', scope: ['src/'] });
    const firstSession = JSON.parse(await readFile(path.join(root, '.ai-roadmap', 'sessions', `${branch.id}.json`), 'utf8'));

    const queued = await service.postBranchMessage({ branchId: branch.id, text: '先实现最简单的版本', model: 'deepseek-account/deepseek-flash', source: 'drawer', parent });
    assert.equal(queued.delivered, true);
    assert.equal(queued.delivery, 'next_run');
    assert.equal(queued.mainSynced, false);
    assert.equal(fake.calls.length, 1);
    assert.deepEqual(fake.calls[0].agentOptions, { provider: 'deepseek-account', model: 'deepseek-flash' });
    assert.equal(synced.length, 0, 'drawer messages must not be injected into the main conversation as user turns');
    let session = JSON.parse(await readFile(path.join(root, '.ai-roadmap', 'sessions', `${branch.id}.json`), 'utf8'));
    assert.equal(session.activeSessionId, firstSession.activeSessionId);
    assert.equal(session.pendingMessages, undefined);
    assert.ok(session.events.some((event) => event.type === 'user_message' && event.model === 'deepseek-account/deepseek-flash'));
    assert.ok(session.events.some((event) => event.type === 'main_sync'));

    const live = await service.postBranchMessage({ branchId: branch.id, text: '再把边界测试补上', model: 'deepseek-account/deepseek-flash', source: 'drawer', parent });
    assert.equal(live.delivery, 'live');
    assert.equal(followups.length, 1);
    assert.equal(synced.length, 0);
    session = JSON.parse(await readFile(path.join(root, '.ai-roadmap', 'sessions', `${branch.id}.json`), 'utf8'));
    assert.equal(session.activeSessionId, firstSession.activeSessionId);
    assert.ok(session.events.some((event) => event.type === 'user_message' && /边界测试/.test(event.text)));

    const reset = await service.resetContext({ branchId: branch.id, nodeId: node.id, note: '交接：先确认实现，再补测试' });
    assert.notEqual(reset.sessionId, firstSession.activeSessionId);
    assert.ok(reset.changedFiles.includes('src/work.js'));
    session = JSON.parse(await readFile(path.join(root, '.ai-roadmap', 'sessions', `${branch.id}.json`), 'utf8'));
    assert.equal(session.activeSessionId, reset.sessionId);
    assert.equal(session.tokenTotal, 0);
    const divider = session.events.find((event) => event.type === 'cold_restart' && event.divider);
    assert.match(divider.title, /已开启新会话 · Token 已重置/);
    assert.equal(divider.meta.reason, 'manual');
    assert.match(divider.title, /已带入 1 个改动文件/);
    assert.match(session.pendingHandoff.text, /git diff --stat/);
    assert.ok(session.events.some((event) => event.type === 'user_message' && /先实现最简单的版本/.test(event.text)), 'old messages stay in the continuous stream');
    assert.ok(session.events.some((event) => event.type === 'wip'), 'writing the new session must retain its WIP archive event');
    const afterReset = await nodeOf(service, branch.id, node.id);
    assert.equal(afterReset.node.wip.length, 1);
    assert.equal(afterReset.node.run.status, 'aborted');

    await service.dispatchNode({ branchId: branch.id, nodeId: node.id, parent, model: 'deepseek-account/deepseek-flash' });
    assert.equal(fake.calls.length, 2);
    assert.match(fake.calls[1].prompt[0].text, /冷启动交接卡/);
    assert.match(fake.calls[1].prompt[0].text, /src\/work\.js/);
    assert.deepEqual(fake.calls[1].agentOptions, { provider: 'deepseek-account', model: 'deepseek-flash' });
  } finally { await cleanup(root); }
});

test('AI planning: preview stays read-only until confirmation, then creates feat branches, modules, and first nodes', async () => {
  const root = await makeProject();
  const calls = [];
  const plan = {
    summary: '仓库里只有一个前端占位，需要把读取、处理和界面拆开做。',
    modules: [
      { name: '真实输入读取', moduleName: '输入读取', role: 'prerequisite', contract:'以首节点定义的模块入口交付', rationale: '读取结果是处理与界面的共享前置，单独验收并先合入主干。', summary: '读取用户的真实输入', problem: '目前只有占位数据', plan: '实现文件与内容读取', branchName: 'feat/reader', firstNode: { title: '实现读取器', goal: '新增 src/reader.js 并导出 readInput', scope: ['src/reader.js'] } },
      { name: '智能整理输入', moduleName: '结果展示', role: 'feature', contract:'以首节点定义的模块入口交付', rationale: '纯函数处理风险独立，可和界面并行并用单测验收。', summary: '把输入整理成结构化结果', problem: '还没有处理管线', plan: '实现纯函数处理管线', branchName: 'feat/ai-processor', firstNode: { title: '实现处理管线', goal: '新增 src/processor.js 并导出 processInput', scope: ['src/processor.js'] } },
      { name: '结果界面展示', moduleName: '结果展示', role: 'feature', contract:'以首节点定义的模块入口交付', rationale: '界面可以独立验收和回退，与处理管线只共享数据契约。', summary: '让用户看到结果', problem: '缺少可操作的界面', plan: '实现最小结果面板', branchName: 'feat/ui-panel', firstNode: { title: '实现结果面板', goal: '新增 src/panel.js', scope: ['src/panel.js'] } },
    ],
  };
  const llm = {
    listProviders: () => [{ id: 'dead-official-provider' }, { id: 'fake-provider' }],
    listModels: async () => [{ id: 'fake-flash' }, { id: 'fake-pro' }],
    stream(options) {
      calls.push(options);
      const body = JSON.stringify(plan);
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: body.slice(0, 30) };
        yield { type: 'text-delta', index: 0, text: body.slice(30) };
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
  const agentDefaultModel = { currentSelection: () => ({ provider: 'fake-provider', model: 'fake-flash', reasoningEffort: 'high' }) };
  const service = new RoadmapService({ root, subagents: createFakeSubagents(async () => {}), agents: {}, llm, agentDefaultModel, logger: { warn() {}, error(message, error) { console.error(message, error); } } });
  try {
    await service.setGoal({ title: '真实输入处理 MVP', objective: '一句话说清楚用户输入并展示结果' });
    const originalPlan = structuredClone(plan);
    plan.modules[0].name = 'English module';
    await assert.rejects(() => service.generateAutoPlan({ title: '真实输入处理 MVP', includeRepo: false }), /4–10 个中文字符/);
    assert.equal(calls.length, 1, 'invalid display names are rejected before a preview is stored');
    Object.assign(plan,originalPlan);
    const preview = await service.generateAutoPlan({ title: '真实输入处理 MVP', objective: '一句话说清楚用户输入并展示结果' });
    assert.equal(preview.status, 'preview');
    assert.equal(preview.modules.length, 3);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].provider, 'fake-provider');
    assert.equal(calls[0].model, 'fake-flash');
    assert.equal(calls[0].reasoningEffort, 'high');
    let state = await service.getState();
    assert.deepEqual(state.defaultModel, { provider: 'fake-provider', model: 'fake-flash', reasoningEffort: 'high' });
    assert.equal(state.autoPlan.id, preview.id);
    assert.equal(state.branches.length, 0);
    assert.equal(state.modules.length, 0);
    await assert.rejects(() => service.confirmAutoPlan({ planId: 'stale-plan' }), /过期/);
    for (const bad of ['src/**', ['README.mddocs/**'], [], ['../file'], ['**']]) {
      const modules = structuredClone(preview.modules);
      modules[0].firstNode.scope = bad;
      await assert.rejects(service.confirmAutoPlan({planId:preview.id,modules}), e => e.code === 'LLM_BAD_OUTPUT');
    }
    const modules = structuredClone(preview.modules);
    modules[0].contract = 'load(id, {name})';
    modules[0].firstNode.scope = ['package.json','src/reader/**','README.md'];
    const confirmed = await service.confirmAutoPlan({ planId: preview.id, modules });
    assert.equal(confirmed.status, 'confirmed');
    assert.equal(confirmed.result.branches.length, 3);
    assert.equal(confirmed.result.branches[0].branchName, 'feat/reader');
    state = await service.getState();
    assert.equal(state.autoPlan, null);
    assert.equal(state.branches.length, 3);
    assert.equal(state.branches[0].contract,'load(id, {name})');
    assert.deepEqual(state.branches[0].nodes[0].scope,modules[0].firstNode.scope);
    assert.ok(state.branches.every((branch) => branch.gitBranch.startsWith('feat/')));
    assert.ok(state.branches.every((branch) => branch.nodes.length === 1));
    assert.equal(state.modules.length, 2, 'two independent branches may share one product module');
    assert.deepEqual(state.modules.find((module) => module.name === '结果展示').branchIds.length, 2);
    assert.equal(state.modules.find((module) => module.name === '输入读取').branchIds.length, 1);
    assert.equal(state.goal.modules.length, 2);
    assert.equal(calls.length, 2, 'confirmation uses the preview without asking the LLM again');
  } finally { await cleanup(root); }
});

test('AI planning: one product module can own several independent branches; prerequisites gate dispatch until merged', async () => {
  const root = await makeProject();
  const calls = [];
  const fake = createFakeSubagents(async () => {});
  const plan = {
    summary: '消息收集模块涉及两种渠道和一份共享契约，应按独立风险拆分支。',
    modules: [
      { name: '消息数据结构', moduleName: '消息收集', role: 'prerequisite', contract:'以首节点定义的模块入口交付', rationale: '两种渠道都依赖这份契约，先独立验收可避免重复定义。', summary: '定义消息与附件公共契约', plan: '定义纯数据结构和接口', branchName: 'feat/message-schema', dependsOn: [], firstNode: { title: '定义公共消息契约', goal: '新增 src/message-schema.js 并导出结构校验', scope: ['src/message-schema.js'] } },
      { name: '微信消息接入', moduleName: '消息收集', role: 'feature', contract:'以首节点定义的模块入口交付', rationale: '微信接口、凭证与验收方式独立，可单独测试和回退。', summary: '接入微信消息源', plan: '实现微信适配器', branchName: 'feat/wechat-ingest', dependsOn: ['消息数据结构'], firstNode: { title: '实现微信消息适配器', goal: '新增 src/wechat.js', scope: ['tests/ingest-wechat/**'] } },
      { name: '钉钉消息接入', moduleName: '消息收集', role: 'feature', contract:'以首节点定义的模块入口交付', rationale: '钉钉鉴权和事件格式不同，与微信分支互不依赖、可并行。', summary: '接入钉钉消息源', plan: '实现钉钉适配器', branchName: 'feat/dingtalk-ingest', dependsOn: ['消息数据结构'], firstNode: { title: '实现钉钉消息适配器', goal: '新增 src/dingtalk.js', scope: ['tests/ingest-dingtalk/**'] } },
    ],
  };
  const llm = {
    listProviders: () => [{ id: 'fake-provider' }],
    listModels: async () => [{ id: 'fake-flash' }],
    stream(options) {
      calls.push(options);
      const body = JSON.stringify(plan);
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: body };
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
  const service = new RoadmapService({ root, subagents: fake, agents: {}, llm, agentDefaultModel: { currentSelection: () => ({ provider: 'fake-provider', model: 'fake-flash', reasoningEffort: 'high' }) }, logger: { warn() {}, error() {} } });
  try {
    await service.setGoal({ title: '多渠道消息收集', objective: '收集微信和钉钉消息并整理为待确认的消息草稿' });
    const originalPlan = structuredClone(plan);
    plan.modules[1].dependsOn = ['不存在的分支'];
    await assert.rejects(() => service.generateAutoPlan({ title: '多渠道消息收集', includeRepo: false }), /不是本方案中的建议开发分支/);
    plan.modules[1].dependsOn = ['钉钉消息接入'];
    plan.modules[2].dependsOn = ['微信消息接入'];
    await assert.rejects(() => service.generateAutoPlan({ title: '多渠道消息收集', includeRepo: false }), /循环依赖/);
    plan.modules[1].dependsOn = ['消息数据结构'];
    plan.modules[2].dependsOn = ['消息数据结构'];
    plan.modules[1].rationale = '';
    await assert.rejects(() => service.generateAutoPlan({ title: '多渠道消息收集', includeRepo: false }), /缺少独立存在理由/);
    Object.assign(plan,originalPlan);
    const preview = await service.generateAutoPlan({ title: '多渠道消息收集', includeRepo: false });
    assert.equal(preview.schemaVersion, 3);
    assert.equal(preview.modules.length, 3);
    assert.equal(preview.modules[0].moduleName, '消息收集');
    assert.equal(preview.modules[0].role, 'prerequisite');
    assert.deepEqual(preview.modules[1].dependsOn, ['消息数据结构']);
    assert.match(preview.modules[1].rationale, /独立/);
    assert.match(calls[0].system, /一个功能模块可以只有一条分支，也可以有多条独立分支/);
    assert.match(calls[0].system, /不要提前创建假设性/);
    assert.match(calls[0].system, /共享文件/);

    const confirmed = await service.confirmAutoPlan({ planId: preview.id, dispatch: true, parent: PARENT });
    assert.equal(confirmed.status, 'confirmed');
    assert.equal(confirmed.result.branches.length, 3);
    assert.equal(confirmed.result.dispatches.length, 3);
    assert.equal(confirmed.result.dispatches.filter((item) => item.ok).length, 1);
    assert.equal(confirmed.result.dispatches.filter((item) => item.deferred).length, 2);
    assert.equal(fake.calls.length, 1, 'only the prerequisite branch starts immediately; dependents wait');

    let state = await service.getState();
    assert.equal(state.modules.length, 1, 'three branches sharing moduleName belong to one product module');
    assert.equal(state.modules[0].name, '消息收集');
    assert.equal(state.modules[0].branchIds.length, 3);
    assert.equal(state.goal.modules.length, 1);
    assert.equal(state.branches.length, 3);
    assert.ok(state.branches.every((branch) => branch.gitBranch.startsWith('feat/')));
    const schema = state.branches.find((branch) => branch.title === '消息数据结构');
    const wechat = state.branches.find((branch) => branch.title === '微信消息接入');
    const ding = state.branches.find((branch) => branch.title === '钉钉消息接入');
    assert.equal(schema.role, 'prerequisite');
    assert.equal(wechat.role, 'feature');
    assert.ok(wechat.rationale.includes('可单独测试'));
    assert.deepEqual(wechat.dependsOnBranchIds, [schema.id]);
    assert.deepEqual(ding.dependsOnBranchIds, [schema.id]);
    assert.equal(wechat.dependencies[0].title, '消息数据结构');
    assert.equal(wechat.dependencies[0].ready, false);
    assert.equal(schema.nodes[0].status, 'running');
    assert.equal(wechat.nodes[0].status, 'pending');
    await assert.rejects(() => service.dispatchNode({ branchId: wechat.id, parent: PARENT }), /前置分支尚未验收并合入.*消息数据结构/);
    assert.equal(fake.calls.length, 1, 'dependent branch cannot bypass prerequisite gate');
    await service.updateBranch({ branchId: schema.id, title: '消息公共契约' });
    state = await service.getState();
    assert.equal(state.branches.find((branch) => branch.id === wechat.id).dependencies[0].title, '消息公共契约', 'dependency stays linked by stable id after rename');

    fake.finish(0, { output: [{ type: 'text', text: '已定义数据结构。' }] });
    await waitFor(async () => (await service.getState()).branches.find((branch) => branch.id === schema.id).nodes[0].status !== 'running', 'prerequisite run settled');
  } finally { await cleanup(root); }
});

test('Deferred materialization: confirmation creates only logical branches; merge unlocks them without creating Git resources', async () => {
  const root = await makeProject();
  const fake = createFakeSubagents(async (index, request) => {
    if (index === 0) {
      await mkdir(path.join(request.cwd, 'src'), { recursive: true });
      await writeFile(path.join(request.cwd, 'src', 'schema.js'), 'export const schema = true;\n');
    }
  });
  const plan = {
    summary: '先定义共享契约，再让两个渠道分支并行接入，避免各自重复定义数据结构。',
    modules: [
      { name: '公共数据契约', moduleName: '消息收集', role: 'prerequisite', contract:'以首节点定义的模块入口交付', rationale: '两个渠道共享同一份消息结构，先独立验收可避免重复实现。', summary: '定义共享消息结构', plan: '新增纯数据契约', branchName: 'feat/schema', firstNode: { title: '定义共享契约', goal: '新增 src/schema.js', scope: ['src/schema.js'] } },
      { name: '微信渠道接入', moduleName: '消息收集', role: 'feature', contract:'以首节点定义的模块入口交付', rationale: '微信的鉴权和事件格式独立，可以单独验收与回退。', summary: '接入微信消息', plan: '实现微信适配器', branchName: 'feat/wechat', dependsOn: ['公共数据契约'], firstNode: { title: '接入微信', goal: '使用共享消息结构', scope: ['src/wechat.js'] } },
      { name: '钉钉渠道接入', moduleName: '消息收集', role: 'feature', contract:'以首节点定义的模块入口交付', rationale: '钉钉与微信的接口差异独立，可在契约稳定后与微信并行。', summary: '接入钉钉消息', plan: '实现钉钉适配器', branchName: 'feat/dingtalk', dependsOn: ['公共数据契约'], firstNode: { title: '接入钉钉', goal: '使用共享消息结构', scope: ['src/dingtalk.js'] } },
    ],
  };
  const llm = {
    listProviders: () => [{ id: 'fake-provider' }],
    listModels: async () => [{ id: 'fake-flash' }],
    stream() {
      const body = JSON.stringify(plan);
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: body };
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
  const service = new RoadmapService({
    root, subagents: fake, agents: {}, llm,
    agentDefaultModel: { currentSelection: () => ({ provider: 'fake-provider', model: 'fake-flash' }) },
    logger: { warn() {}, error() {} },
  });
  try {
    await service.setGoal({ title: '多渠道消息收集', objective: '前置契约完成后并行接入两个渠道' });
    const preview = await service.generateAutoPlan({ title: '多渠道消息收集', includeRepo: false });
    const confirmed = await service.confirmAutoPlan({ planId: preview.id });
    assert.equal(confirmed.status, 'confirmed');
    assert.deepEqual(confirmed.result.dispatches, []);
    assert.equal(fake.calls.length, 0, 'confirmation never starts an executor');

    const worktreesDir = path.join(root, '.ai-roadmap', 'worktrees');
    let state = await service.getState();
    const schema = state.branches.find((branch) => branch.title === '公共数据契约');
    const wechat = state.branches.find((branch) => branch.title === '微信渠道接入');
    const ding = state.branches.find((branch) => branch.title === '钉钉渠道接入');
    assert.equal(schema.readiness.state, 'ready');
    assert.equal(wechat.readiness.state, 'waiting');
    assert.deepEqual(wechat.readiness.blockers.map((item) => item.id), [schema.id]);
    for (const branch of [schema, wechat, ding]) {
      assert.equal(branch.materialized, false);
      assert.equal(branch.worktreePath, null);
      assert.equal(await exists(branch.plannedWorktreePath), false);
      assert.equal(await refExists(root, `refs/heads/${branch.gitBranch}`), false);
    }
    assert.equal(await exists(worktreesDir), false, 'confirmation does not even create the worktree container');
    await assert.rejects(
      () => service.dispatchNode({ branchId: ding.id, parent: PARENT }),
      (error) => error.code === 'DEPENDENCY_NOT_READY',
    );
    assert.equal(fake.calls.length, 0);
    await assert.rejects(
      () => service.previewMerge({ branchId: schema.id }),
      (error) => error.code === 'BRANCH_NOT_MATERIALIZED',
    );
    await assert.rejects(
      () => service.resetContext({ branchId: schema.id }),
      (error) => error.code === 'BRANCH_NOT_MATERIALIZED',
    );
    assert.equal(await refExists(root, `refs/heads/${schema.gitBranch}`), false, 'rejected reads/drafts never materialize a branch');

    const first = await service.dispatchNode({ branchId: schema.id, parent: PARENT });
    assert.equal(first.status, 'running');
    assert.equal(fake.calls.length, 1);
    state = await service.getState();
    const schemaRunning = state.branches.find((branch) => branch.id === schema.id);
    assert.equal(schemaRunning.materialized, true);
    assert.equal(schemaRunning.readiness.state, 'active');
    assert.equal(schemaRunning.worktreePath, schema.plannedWorktreePath);
    assert.equal(fake.calls[0].cwd, schemaRunning.worktreePath);
    assert.match(fake.calls[0].prompt[0].text,/下游消费者 · 微信渠道接入/);
    assert.match(fake.calls[0].prompt[0].text,/src\/dingtalk\.js/);
    assert.ok(await exists(path.join(schemaRunning.worktreePath, '.git')));
    assert.equal(await refExists(root, `refs/heads/${schemaRunning.gitBranch}`), true);
    for (const branch of [wechat, ding]) {
      assert.equal(await exists(branch.plannedWorktreePath), false, 'siblings still own no worktree');
      assert.equal(await refExists(root, `refs/heads/${branch.gitBranch}`), false, 'siblings still own no Git branch');
    }
    assert.equal((await service.getState()).branches.find((branch) => branch.id === ding.id).readiness.state, 'waiting');

    fake.finish(0, { output: [{ type: 'text', text: '共享契约已完成。' }] });
    await waitFor(async () => (await nodeOf(service, schema.id, schema.nodes[0].id)).node.status === 'review', 'prerequisite review');
    await service.approveNode({ branchId: schema.id, nodeId: schema.nodes[0].id });
    const mergePreview = await service.previewMerge({ branchId: schema.id });
    assert.equal(mergePreview.status, 'ready');
    const merged = await service.confirmMerge({ branchId: schema.id, requestId: mergePreview.id });
    assert.ok(merged.mergedSha);
    assert.deepEqual(new Set(merged.unlockedBranchIds), new Set([wechat.id, ding.id]), 'merge reports exactly the newly unblocked planned branches');

    state = await service.getState();
    for (const id of [wechat.id, ding.id]) {
      const branch = state.branches.find((item) => item.id === id);
      assert.equal(branch.materialized, false);
      assert.equal(branch.worktreePath, null);
      assert.equal(branch.readiness.state, 'ready');
      assert.equal(branch.dependencies[0].ready, true);
      assert.equal(await exists(branch.plannedWorktreePath), false, 'unlocking is logical; it creates nothing');
      assert.equal(await refExists(root, `refs/heads/${branch.gitBranch}`), false);
    }
    assert.equal(fake.calls.length, 1, 'merge never starts a dependent executor');

    const second = await service.dispatchNode({ branchId: wechat.id, parent: PARENT });
    assert.equal(second.status, 'running');
    assert.equal(fake.calls.length, 2);
    state = await service.getState();
    const wechatRunning = state.branches.find((branch) => branch.id === wechat.id);
    assert.equal(wechatRunning.materialized, true);
    assert.equal(wechatRunning.baseSha, merged.mergedSha, 'the first launch forks from the latest main after prerequisite delivery');
    assert.equal(fake.calls[1].cwd, wechatRunning.worktreePath);
    assert.match(fake.calls[1].prompt[0].text,/已合入前置 · 公共数据契约/);
    assert.match(fake.calls[1].prompt[0].text,/实际涉及文件.*src\/schema\.js/);
    assert.ok(fake.calls[1].prompt[0].text.includes(merged.mergedSha.slice(0,12)));
    assert.equal(await text(wechatRunning.worktreePath, ['rev-parse', 'HEAD']), merged.mergedSha);
    assert.equal(await text(wechatRunning.worktreePath, ['rev-list', '--count', `${merged.mergedSha}..HEAD`]), '0', 'no extra prerequisite-sync commit is needed');
    assert.equal(state.branches.find((branch) => branch.id === ding.id).materialized, false, 'starting one ready sibling does not materialize the other');
    assert.equal(await refExists(root, `refs/heads/${ding.gitBranch}`), false);

    fake.finish(1, { output: [{ type: 'text', text: '微信接入第一轮完成。' }] });
    await waitFor(async () => (await nodeOf(service, wechat.id, wechat.nodes[0].id)).node.status !== 'running', 'wechat run settled');
    await service.dispatchNode({ branchId: wechat.id, parent: PARENT });
    state = await service.getState();
    const wechatRepeated = state.branches.find((branch) => branch.id === wechat.id);
    assert.equal(fake.calls.length, 3);
    assert.equal(fake.calls[2].cwd, wechatRunning.worktreePath);
    assert.equal(wechatRepeated.gitBranch, wechatRunning.gitBranch, 'repeated dispatch reuses the same branch');
    assert.equal(wechatRepeated.worktreePath, wechatRunning.worktreePath, 'repeated dispatch reuses the same worktree');
    assert.equal(await refExists(root, `refs/heads/${wechatRepeated.gitBranch}`), true);
    assert.equal(state.branches.length, 3);
    fake.finish(2, { output: [{ type: 'text', text: '微信接入第二轮完成。' }] });
    await waitFor(async () => (await nodeOf(service, wechat.id, wechat.nodes[0].id)).node.status !== 'running', 'wechat repeat settled');
  } finally { await cleanup(root); }
});

test('Deferred materialization: first message/cold restart create on demand; interrupted leftovers are adopted once', async () => {
  const root = await makeProject();
  const fake = createFakeSubagents(async () => {});
  const service = makeService(root, fake);
  try {
    await service.setGoal({ title: '按需开工', objective: '规划后只有在真正执行时才创建 Git 资源' });
    const viaMessage = await service.createBranch({ title: '消息启动', goal: '验证抽屉消息首次启动', gitBranchName: 'feat/via-message' });
    const messageNode = await service.addNode({ branchId: viaMessage.id, title: '实现消息入口', goal: '完成消息入口的最小实现', scope: ['src/**'] });
    assert.equal(await refExists(root, `refs/heads/${viaMessage.gitBranch}`), false);
    const sent = await service.postBranchMessage({ branchId: viaMessage.id, nodeId: messageNode.id, text: '请从这条抽屉消息开始实现', parent: PARENT });
    assert.equal(sent.delivered, true);
    assert.equal(sent.delivery, 'next_run');
    assert.equal(sent.run.status, 'running');
    assert.equal(fake.calls.length, 1);
    let state = await service.getState();
    let branch = state.branches.find((item) => item.id === viaMessage.id);
    assert.equal(branch.materialized, true);
    assert.equal(branch.worktreePath, viaMessage.plannedWorktreePath);
    assert.equal(fake.calls[0].cwd, branch.worktreePath);
    assert.equal(await refExists(root, `refs/heads/${branch.gitBranch}`), true);
    assert.ok(state.sessions[branch.id].events.some((event) => event.type === 'branch_materialized'));
    fake.finish(0);
    await waitFor(async () => (await nodeOf(service, viaMessage.id, messageNode.id)).node.status !== 'running', 'message run settled');

    const viaCold = await service.createBranch({ title: '冷重启启动', goal: '验证未开工分支也能冷重启', gitBranchName: 'feat/via-cold' });
    const coldNode = await service.addNode({ branchId: viaCold.id, title: '冷重启节点', goal: '验证按需创建', scope: ['src/**'] });
    const restarted = await service.coldRestart({ branchId: viaCold.id, nodeId: coldNode.id, parent: PARENT, note: '首次执行前先验证冷重启入口' });
    assert.equal(restarted.status, 'running');
    assert.equal(fake.calls.length, 2);
    state = await service.getState();
    branch = state.branches.find((item) => item.id === viaCold.id);
    assert.equal(branch.materialized, true);
    assert.equal(fake.calls[1].cwd, branch.worktreePath);
    assert.equal(await refExists(root, `refs/heads/${branch.gitBranch}`), true);
    assert.ok(state.sessions[branch.id].events.some((event) => event.type === 'cold_restart' && event.divider === true));
    assert.equal(branch.nodes[0].wip.length, 0, 'a clean first cold restart creates no empty WIP archive');
    fake.finish(1);
    await waitFor(async () => (await nodeOf(service, viaCold.id, coldNode.id)).node.status !== 'running', 'cold restart run settled');

    // Simulate a crash after `git worktree add` succeeded but before the branch
    // state was persisted. The retry must adopt that exact worktree, not add a
    // duplicate branch, a suffixed path, or a second worktree.
    const interrupted = await service.createBranch({ title: '中断恢复', goal: '验证遗留 worktree 恢复', gitBranchName: 'feat/interrupted-first-launch' });
    const interruptedNode = await service.addNode({ branchId: interrupted.id, title: '恢复开工', goal: '使用遗留 worktree 开工', scope: ['src/**'] });
    const baseline = await text(root, ['rev-parse', 'main']);
    await gitOk(root, ['worktree', 'add', '-b', interrupted.gitBranch, interrupted.plannedWorktreePath, baseline]);
    assert.equal(JSON.parse(await readFile(path.join(root, '.ai-roadmap', 'branches.json'), 'utf8')).branches.find((item) => item.id === interrupted.id).materialized, false);
    const resumed = await service.dispatchNode({ branchId: interrupted.id, nodeId: interruptedNode.id, parent: PARENT });
    assert.equal(resumed.status, 'running');
    assert.equal(fake.calls.length, 3);
    state = await service.getState();
    branch = state.branches.find((item) => item.id === interrupted.id);
    assert.equal(branch.materialized, true);
    assert.equal(branch.gitBranch, interrupted.gitBranch, 'adoption keeps the originally allocated branch name');
    assert.equal(branch.worktreePath, interrupted.plannedWorktreePath, 'adoption keeps the already-created worktree');
    assert.equal(fake.calls[2].cwd, interrupted.plannedWorktreePath);
    const adoptedEvents = state.sessions[branch.id].events.filter((event) => event.type === 'branch_materialized');
    assert.equal(adoptedEvents.length, 1);
    assert.equal(adoptedEvents[0].meta.recovered, true);
    assert.match(adoptedEvents[0].title, /恢复已创建/);
    fake.finish(2);
    await waitFor(async () => (await nodeOf(service, interrupted.id, interruptedNode.id)).node.status !== 'running', 'adopted run settled');

    // Merely queueing a drawer message without auto-start must not allocate Git
    // resources. The explicit dispatch later materializes once and consumes it.
    const queued = await service.createBranch({ title: '排队后开工', goal: '验证排队不创建资源', gitBranchName: 'feat/queued-first' });
    const queuedNode = await service.addNode({ branchId: queued.id, title: '消费排队消息', goal: '先排队再首次派发', scope: ['src/**'] });
    const queuedResult = await service.postBranchMessage({ branchId: queued.id, nodeId: queuedNode.id, text: '这条消息先排队，不要立即启动', parent: PARENT, autoExecute: false });
    assert.equal(queuedResult.delivered, false);
    state = await service.getState();
    branch = state.branches.find((item) => item.id === queued.id);
    assert.equal(branch.materialized, false);
    assert.equal(branch.worktreePath, null);
    assert.equal(await exists(queued.plannedWorktreePath), false);
    assert.equal(await refExists(root, `refs/heads/${queued.gitBranch}`), false);
    assert.equal(fake.calls.length, 3);
    await service.dispatchNode({ branchId: queued.id, nodeId: queuedNode.id, parent: PARENT });
    state = await service.getState();
    branch = state.branches.find((item) => item.id === queued.id);
    assert.equal(branch.materialized, true);
    assert.equal(fake.calls.length, 4);
    assert.equal(fake.calls[3].cwd, branch.worktreePath);
    const promptEvent = state.sessions[branch.id].events.find((event) => event.type === 'prompt' && event.nodeId === queuedNode.id);
    assert.ok(promptEvent, 'the first real launch recorded its prompt');
    assert.match(promptEvent.text, /这条消息先排队，不要立即启动/);
    fake.finish(3);
    await waitFor(async () => (await nodeOf(service, queued.id, queuedNode.id)).node.status !== 'running', 'queued dispatch settled');
  } finally { await cleanup(root); }
});

test('Deferred materialization: multiple prerequisites, independent cohorts, reload and concurrent dispatch are safe', async () => {
  const root = await makeProject();
  let dashboardSaw = null;
  const fake = createFakeSubagents(async (index, request) => {
    const label = request.label || '';
    const write = async (name, value) => writeFile(path.join(request.cwd, 'src', name), value);
    if (label.includes('公共数据契约')) await write('contract.js', 'export const contract = "ready";\n');
    else if (label.includes('身份认证服务')) await write('auth.js', 'export const authenticated = true;\n');
    else if (label.includes('消息提醒功能')) await write('notify.js', 'export const notify = true;\n');
    else if (label.includes('数据导出功能')) await write('export.js', 'export const exportRows = true;\n');
    else if (label.includes('并发派发功能')) await write('single-flight.js', 'export const singleFlight = true;\n');
    else if (label.includes('账户总览页面')) {
      dashboardSaw = {
        contract: await readFile(path.join(request.cwd, 'src', 'contract.js'), 'utf8'),
        auth: await readFile(path.join(request.cwd, 'src', 'auth.js'), 'utf8'),
      };
      await write('dashboard.js', 'export const dashboard = true;\n');
    }
  });
  const plan = {
    summary: '两个互不依赖的基础分支共同支撑总览页面，另有两个可独立交付的功能分支。',
    modules: [
      { name: '公共数据契约', moduleName: '共享基础', role: 'prerequisite', contract:'以首节点定义的模块入口交付', rationale: '总览与数据层依赖这份纯数据契约，可先独立验收。', summary: '定义公共数据契约', plan: '新增共享契约模块', branchName: 'feat/contracts', firstNode: { title: '定义公共契约', goal: '新增 src/contract.js', scope: ['src/contract.js'] } },
      { name: '身份认证服务', moduleName: '账户基础', role: 'prerequisite', contract:'以首节点定义的模块入口交付', rationale: '认证边界独立且总览依赖当前用户，需要单独完成并验证。', summary: '实现身份认证服务', plan: '新增认证适配边界', branchName: 'feat/auth-service', firstNode: { title: '实现身份认证', goal: '新增 src/auth.js', scope: ['src/auth.js'] } },
      { name: '账户总览页面', moduleName: '账户总览', role: 'feature', contract:'以首节点定义的模块入口交付', rationale: '总览页面可以独立展示和验收，但必须等共享数据与认证都稳定。', summary: '交付账户总览页面', plan: '组合已合入的两个基础能力', branchName: 'feat/dashboard', dependsOn: ['公共数据契约', '身份认证服务'], firstNode: { title: '实现账户总览', goal: '使用公共契约和认证新增 src/dashboard.js', scope: ['src/dashboard.js'] } },
      { name: '消息提醒功能', moduleName: '提醒能力', role: 'feature', contract:'以首节点定义的模块入口交付', rationale: '通知渠道是独立功能，不需要等待数据契约或认证即可并行实现。', summary: '提供消息提醒', plan: '新增独立通知模块', branchName: 'feat/notifications', firstNode: { title: '实现消息提醒', goal: '新增 src/notify.js', scope: ['src/notify.js'] } },
      { name: '数据导出功能', moduleName: '导出能力', role: 'feature', contract:'以首节点定义的模块入口交付', rationale: '导出是独立的用户价值，可单独验收与回退，不依赖其他规划分支。', summary: '支持导出数据', plan: '新增独立导出模块', branchName: 'feat/export', firstNode: { title: '实现数据导出', goal: '新增 src/export.js', scope: ['src/export.js'] } },
    ],
  };
  const llm = {
    listProviders: () => [{ id: 'fixture-provider' }],
    listModels: async () => [{ id: 'fixture-model' }],
    stream() {
      const body = JSON.stringify(plan);
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: body };
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
  const service = new RoadmapService({
    root, subagents: fake, agents: {}, llm,
    agentDefaultModel: { currentSelection: () => ({ provider: 'fixture-provider', model: 'fixture-model' }) },
    logger: { warn() {}, error() {} },
  });
  try {
    await service.setGoal({ title: '多前置并行验收夹具', objective: '验证双前置全满足、独立分支并行以及重载后的派发幂等' });
    const preview = await service.generateAutoPlan({ title: '多前置并行验收夹具', includeRepo: false });
    assert.equal(preview.modules.length, 5);
    const confirmed = await service.confirmAutoPlan({ planId: preview.id, dispatch: true, parent: PARENT });
    assert.equal(confirmed.status, 'confirmed');
    assert.equal(confirmed.result.branches.length, 5);
    assert.equal(confirmed.result.dispatches.filter((item) => item.ok).length, 4);
    assert.equal(confirmed.result.dispatches.filter((item) => item.deferred).length, 1);
    assert.equal(fake.calls.length, 4, 'two prerequisites and two independent features start in the same ready cohort');
    assert.ok(fake.calls.slice(0, 4).every((call) => !/账户总览页面/.test(call.label)));

    const byTitle = (state, title) => state.branches.find((branch) => branch.title === title);
    let state = await service.getState();
    const schema = byTitle(state, '公共数据契约');
    const auth = byTitle(state, '身份认证服务');
    const dashboard = byTitle(state, '账户总览页面');
    const notify = byTitle(state, '消息提醒功能');
    const exportRows = byTitle(state, '数据导出功能');
    for (const branch of [schema, auth, notify, exportRows]) {
      assert.equal(branch.materialized, true);
      assert.equal(branch.nodes[0].status, 'running');
      assert.equal(await refExists(root, `refs/heads/${branch.gitBranch}`), true);
    }
    assert.equal(dashboard.materialized, false);
    assert.equal(dashboard.worktreePath, null);
    assert.equal(dashboard.readiness.state, 'waiting');
    assert.deepEqual(new Set(dashboard.readiness.blockers.map((item) => item.id)), new Set([schema.id, auth.id]));
    assert.equal(await exists(dashboard.plannedWorktreePath), false);
    assert.equal(await refExists(root, `refs/heads/${dashboard.gitBranch}`), false);
    await assert.rejects(
      () => service.dispatchNode({ branchId: dashboard.id, parent: PARENT }),
      (error) => error.code === 'DEPENDENCY_NOT_READY' && /公共数据契约/.test(error.message) && /身份认证服务/.test(error.message),
    );
    assert.equal(fake.calls.length, 4, 'a branch with two unmet prerequisites names both blockers and never launches');

    const reloaded = makeService(root, fake);
    state = await reloaded.getState();
    assert.equal(fake.calls.length, 4);
    for (const title of ['公共数据契约', '身份认证服务', '消息提醒功能', '数据导出功能']) {
      assert.equal(byTitle(state, title).nodes[0].status, 'running', 'a hot-reloaded instance must not mark live shared runs interrupted');
    }
    await assert.rejects(() => reloaded.dispatchNode({ branchId: notify.id, nodeId: notify.nodes[0].id, parent: PARENT }), /正在执行中/);
    assert.equal(fake.calls.length, 4, 'the reloaded instance reuses the live run instead of starting a duplicate');

    const fresh = await reloaded.createBranch({ title: '并发派发功能', goal: '验证两个服务实例并发派发只启动一次', gitBranchName: 'feat/single-flight' });
    const freshNode = await reloaded.addNode({ branchId: fresh.id, title: '并发开工节点', goal: '新增 src/single-flight.js', scope: ['src/single-flight.js'] });
    const firstLaunch = await Promise.allSettled([
      service.dispatchNode({ branchId: fresh.id, nodeId: freshNode.id, parent: PARENT }),
      reloaded.dispatchNode({ branchId: fresh.id, nodeId: freshNode.id, parent: PARENT }),
    ]);
    assert.equal(firstLaunch.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal(firstLaunch.filter((result) => result.status === 'rejected').length, 1);
    assert.equal(firstLaunch.find((result) => result.status === 'rejected').reason.code, 'RUNNING');
    assert.equal(fake.calls.length, 5, 'cross-instance serialization makes first launch single-flight');
    state = await reloaded.getState();
    const freshNow = byTitle(state, '并发派发功能');
    assert.equal(freshNow.materialized, true);
    assert.equal(freshNow.nodes[0].runSeq, 1);

    const beforeRestart = fake.calls.length;
    const restarted = await reloaded.coldRestart({ branchId: fresh.id, nodeId: freshNow.nodes[0].id, parent: PARENT, note: '热重载后继续节点' });
    assert.equal(restarted.status, 'running');
    assert.equal(fake.calls.length, beforeRestart + 1, 'the reloaded instance can dispose the old live handle and launch exactly one replacement');
    state = await reloaded.getState();
    const freshRestarted = byTitle(state, '并发派发功能');
    assert.equal(freshRestarted.nodes[0].runSeq, 2);
    assert.equal(freshRestarted.nodes[0].status, 'running');
    fake.finish(beforeRestart);
    await waitFor(async () => (await nodeOf(reloaded, fresh.id, freshNow.nodes[0].id)).node.status === 'review', 'restarted fresh branch review');

    fake.finish(0, { output: [{ type: 'text', text: '共享契约已完成。' }] });
    await waitFor(async () => (await nodeOf(reloaded, schema.id, schema.nodes[0].id)).node.status === 'review', 'contract review');
    await reloaded.approveNode({ branchId: schema.id, nodeId: schema.nodes[0].id });
    const previewA = await reloaded.previewMerge({ branchId: schema.id });
    assert.equal(previewA.status, 'ready');
    const mergedA = await reloaded.confirmMerge({ branchId: schema.id, requestId: previewA.id });
    assert.deepEqual(mergedA.unlockedBranchIds, [], 'one of two prerequisites is not enough to unlock the dashboard');
    state = await reloaded.getState();
    assert.equal(byTitle(state, '账户总览页面').readiness.state, 'waiting');
    assert.equal(await exists(byTitle(state, '账户总览页面').plannedWorktreePath), false);

    fake.finish(1, { output: [{ type: 'text', text: '认证服务已完成。' }] });
    await waitFor(async () => (await nodeOf(reloaded, auth.id, auth.nodes[0].id)).node.status === 'review', 'auth review');
    await reloaded.approveNode({ branchId: auth.id, nodeId: auth.nodes[0].id });
    const previewB = await reloaded.previewMerge({ branchId: auth.id });
    assert.equal(previewB.status, 'ready');
    const mergedB = await reloaded.confirmMerge({ branchId: auth.id, requestId: previewB.id });
    assert.deepEqual(mergedB.unlockedBranchIds, [dashboard.id], 'the dashboard unlocks only after both prerequisites are merged');
    state = await reloaded.getState();
    assert.equal(byTitle(state, '账户总览页面').readiness.state, 'ready');
    assert.equal(byTitle(state, '账户总览页面').materialized, false);
    assert.equal(await refExists(root, `refs/heads/${dashboard.gitBranch}`), false, 'unlocking both prerequisites still creates nothing');

    const cIndex = fake.calls.length;
    const startedC = await reloaded.dispatchNode({ branchId: dashboard.id, parent: PARENT });
    assert.equal(startedC.status, 'running');
    assert.equal(fake.calls.length, cIndex + 1);
    assert.deepEqual(
      { contract: dashboardSaw.contract.replace(/\r\n/g, '\n'), auth: dashboardSaw.auth.replace(/\r\n/g, '\n') },
      { contract: 'export const contract = "ready";\n', auth: 'export const authenticated = true;\n' },
    );
    state = await reloaded.getState();
    const dashboardNow = byTitle(state, '账户总览页面');
    assert.equal(dashboardNow.baseSha, mergedB.mergedSha, 'first launch after both prerequisites starts at the newest merged main');
    assert.equal(await text(dashboardNow.worktreePath, ['rev-parse', 'HEAD']), mergedB.mergedSha);
    assert.equal(await text(dashboardNow.worktreePath, ['rev-list', '--count', `${mergedB.mergedSha}..HEAD`]), '0', 'both prerequisite changes arrive through the opening base, not a sync commit');
    assert.equal(await text(dashboardNow.worktreePath, ['rev-list', '--count', `${mergedB.mergedSha}..refs/heads/main`]), '0');
    fake.finish(cIndex, { output: [{ type: 'text', text: '总览页面已完成。' }] });
    fake.finish(2, { output: [{ type: 'text', text: '通知功能已完成。' }] });
    fake.finish(3, { output: [{ type: 'text', text: '导出功能已完成。' }] });
    await waitFor(async () => {
      const current = await reloaded.getState();
      return [dashboard.id, notify.id, exportRows.id].every((id) => current.branches.find((branch) => branch.id === id).nodes[0].status === 'review');
    }, 'all remaining feature reviews');
    assert.equal(fake.calls.length, 7, 'five planned starts plus one cold-restart replacement plus one dashboard first launch');
    assert.equal(state.branches.length, 6);
  } finally { await cleanup(root); }
});

test('Deferred materialization: a suffixed first-launch leftover is adopted with its real merge-base, not a moved main tip', async () => {
  const root = await makeProject();
  const fake = createFakeSubagents(async () => {});
  const service = makeService(root, fake);
  try {
    await service.setGoal({ title: '中断现场恢复', objective: '验证首次创建后崩溃留下的后缀 worktree 可被安全接管' });
    const branch = await service.createBranch({ title: '恢复后缀现场', goal: '接管自己的遗留现场', gitBranchName: 'feat/recover-suffix' });
    const node = await service.addNode({ branchId: branch.id, title: '延续首个节点', goal: '复用已创建的现场继续执行', scope: ['src/**'] });
    const oldBase = await text(root, ['rev-parse', 'main']);
    const suffixed = `${branch.plannedWorktreePath}-2`;
    await gitOk(root, ['worktree', 'add', '-b', branch.gitBranch, suffixed, oldBase]);
    await writeFile(path.join(root, 'src', 'app.js'), 'export const app = "main advanced";\n');
    await gitOk(root, ['add', '--', '.']);
    await gitOk(root, ['commit', '--no-verify', '-m', 'chore: advance main after interrupted first launch']);
    const newBase = await text(root, ['rev-parse', 'main']);
    assert.notEqual(newBase, oldBase);
    const dispatched = await service.dispatchNode({ branchId: branch.id, nodeId: node.id, parent: PARENT });
    assert.equal(dispatched.status, 'running');
    assert.equal(fake.calls.length, 1);
    const state = await service.getState();
    const recovered = state.branches.find((item) => item.id === branch.id);
    assert.equal(recovered.materialized, true);
    assert.equal(recovered.gitBranch, branch.gitBranch, 'no suffixed branch is allocated for its own leftover');
    assert.equal(recovered.worktreePath, suffixed);
    assert.equal(recovered.baseSha, oldBase, 'the opening baseline is the actual merge-base, not the newer main tip');
    assert.equal(fake.calls[0].cwd, suffixed);
    const events = state.sessions[recovered.id].events.filter((event) => event.type === 'branch_materialized');
    assert.equal(events.length, 1);
    assert.equal(events[0].meta.recovered, true);
    assert.equal(await text(root, ['worktree', 'list', '--porcelain']).then((listing) => listing.split('\n').filter((line) => line.startsWith('worktree ') && path.resolve(line.slice(9).trim()) === path.resolve(suffixed)).length), 1);
    fake.finish(0);
    await waitFor(async () => (await nodeOf(service, branch.id, node.id)).node.status === 'review', 'recovered run settled');
  } finally { await cleanup(root); }
});

test('Reporter: after a run, a stateless LLM summary pre-fills the drawer and syncs back to the main chat', async () => {
  const root = await makeProject();
  const fake = createFakeSubagents(async (index, request) => {
    if (index === 0) await writeFile(path.join(request.cwd, 'src', 'work.js'), 'export const work = 1;\n');
  });
  const parent = { ...PARENT, inject: () => {} };
  const synced = [];
  parent.inject = (message) => synced.push(message);
  const llmCalls = [];
  const llm = {
    listProviders: () => [{ id: 'dead-official-provider' }, { id: 'fake-provider' }],
    listModels: async () => [{ id: 'fake-flash' }],
    stream(options) {
      llmCalls.push(options);
      const body = JSON.stringify({
        summary: '已新增 src/work.js，改动在允许范围内，当前等待你验收。',
        nextPrompt: '运行 node --test 复核边界测试，把结果发回分支流后申请验收。',
        status: '完成度更新：节点实现已完成，待验收；无红点、无风险。',
      });
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: body.slice(0, 20) };
        yield { type: 'text-delta', index: 0, text: body.slice(20) };
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
  const agentDefaultModel = { currentSelection: () => ({ provider: 'fake-provider', model: 'fake-flash', reasoningEffort: 'high' }) };
  const service = new RoadmapService({ root, subagents: fake, agents: {}, llm, agentDefaultModel, logger: { warn() {}, error(message, error) { console.error(message, error); } } });
  try {
    await service.setGoal({ title: '自动摘要', objective: '执行结束后自动告诉主控 AI 现状和下一步' });
    const branch = await service.createBranch({ title: '实现分支', goal: '完成 src/work.js' });
    const node = await service.addNode({ branchId: branch.id, title: '写实现', goal: '新增 src/work.js', scope: ['src/**'] });
    await service.dispatchNode({ branchId: branch.id, nodeId: node.id, parent });
    assert.equal(llmCalls.length, 0);
    fake.finish(0);
    const finishedState = await waitFor(async () => {
      const state = await service.getState();
      return state.branches.find((b) => b.id === branch.id)?.nodes[0].status === 'review' ? state : null;
    }, 'review without automatic reporter');
    assert.equal(finishedState.branches.find((b) => b.id === branch.id).acceptance.status, 'awaiting_acceptance');
    assert.equal(llmCalls.length, 0, 'a run finish uses local facts and never calls the model');
    assert.equal(synced.length, 0, 'finish never injects a user message into the main conversation');
    const firstReport = finishedState.branches.find((b) => b.id === branch.id).stageReports?.[0];
    assert.match(firstReport.text, /^\[阶段汇报\]/);
    assert.equal(firstReport.id, `sr-${String(firstReport.runId).replace(/[^a-zA-Z0-9_-]+/g, '-')}`);
    const { reporter } = await service.refreshBranchSummary({ branchId: branch.id, parent });
    assert.match(reporter.summary, /src\/work\.js/);
    assert.match(reporter.nextPrompt, /边界测试/);
    assert.match(reporter.status, /无红点/);
    assert.equal(llmCalls.length, 1);
    assert.equal(llmCalls[0].provider, 'fake-provider');
    assert.equal(llmCalls[0].model, 'fake-flash');
    assert.equal(llmCalls[0].reasoningEffort, 'high');
    assert.match(llmCalls[0].system, /无状态进度报告器/);
    assert.equal(synced.length, 0, 'explicit reporter summary stays in branch state too');
    assert.match(reporter.summary, /src\/work\.js/);
    assert.match(reporter.nextPrompt, /边界测试/);
    assert.match(reporter.status, /完成度更新/);
    const session = JSON.parse(await readFile(path.join(root, '.ai-roadmap', 'sessions', `${branch.id}.json`), 'utf8'));
    assert.equal(session.draft.text, reporter.nextPrompt);
    assert.equal(session.draft.source, 'reporter');
    assert.match(session.draft.status, /无红点/);
    assert.ok(session.events.some((event) => event.type === 'reporter' && event.collapsed === true));
    const reporterEvent = session.events.find((event) => event.type === 'reporter');
    assert.match(reporterEvent.reporter.status, /无红点/);
    const state = await service.getState();
    const current = state.branches.find((b) => b.id === branch.id);
    assert.match(current.nextTarget, /边界测试/);
  } finally { await cleanup(root); }
});

test('Routing: explicit model overrides the DSH default, and a missing default fails clearly without scanning providers', async () => {
  const root = await makeProject();
  const calls = [];
  const llm = {
    listProviders: () => [{ id: 'dead-official-provider' }, { id: 'account-provider' }, { id: 'override-provider' }],
    listModels: async () => [{ id: 'flash-account' }, { id: 'override-pro' }],
    stream(options) {
      calls.push(options);
      const body = JSON.stringify({ summary: '只读路由测试方案', modules: [
        { name: '请求入口读取', moduleName: '路由测试', role: 'feature', contract:'以首节点定义的模块入口交付', rationale: '读取入口可独立开发和验收。', summary: '读入', problem: '缺读取', plan: '实现读取', branchName: 'feat/route-one', firstNode: { title: '读取', goal: '新增 src/route-one.js', scope: ['src/route-one.js'] } },
        { name: '数据处理管线', moduleName: '路由测试', role: 'feature', contract:'以首节点定义的模块入口交付', rationale: '纯函数管线风险独立，可单独测试。', summary: '处理', problem: '缺处理', plan: '实现处理', branchName: 'feat/route-two', firstNode: { title: '处理', goal: '新增 src/route-two.js', scope: ['src/route-two.js'] } },
        { name: '结果界面展示', moduleName: '路由测试', role: 'feature', contract:'以首节点定义的模块入口交付', rationale: '展示层可独立验收并单独回退。', summary: '展示', problem: '缺界面', plan: '实现面板', branchName: 'feat/route-three', firstNode: { title: '展示', goal: '新增 src/route-three.js', scope: ['src/route-three.js'] } },
      ] });
      return (async function* () { yield { type: 'text-delta', index: 0, text: body }; yield { type: 'finish', reason: 'stop' }; })();
    },
  };
  const agentDefaultModel = { currentSelection: () => ({ provider: 'account-provider', model: 'flash-account', reasoningEffort: 'high' }) };
  const service = new RoadmapService({ root, subagents: createFakeSubagents(async () => {}), agents: {}, llm, agentDefaultModel, logger: { warn() {}, error() {} } });
  try {
    await service.setGoal({ title: '路由测试', objective: '默认使用 DSH 当前登录的账户模型，只允许显式覆盖' });
    const inherited = await service.generateAutoPlan({ title: '路由测试', includeRepo: false });
    assert.equal(inherited.provider, 'account-provider');
    assert.equal(inherited.model, 'flash-account');
    assert.equal(calls[0].provider, 'account-provider');
    assert.equal(calls[0].model, 'flash-account');
    assert.equal(calls[0].reasoningEffort, 'high');

    await service.cancelAutoPlan({planId:inherited.id});
    const explicit = await service.generateAutoPlan({ title: '路由测试', includeRepo: false, model: 'override-provider/override-pro', reasoningEffort: 'low' });
    assert.equal(explicit.provider, 'override-provider');
    assert.equal(explicit.model, 'override-pro');
    assert.equal(calls[1].provider, 'override-provider');
    assert.equal(calls[1].model, 'override-pro');
    assert.equal(calls[1].reasoningEffort, 'low');

    await service.cancelAutoPlan({planId:explicit.id});
    const unavailable = new RoadmapService({ root, subagents: createFakeSubagents(async () => {}), agents: {}, llm, logger: { warn() {}, error() {} } });
    await assert.rejects(() => unavailable.generateAutoPlan({ title: '路由测试', includeRepo: false }), /没有提供默认模型服务|默认模型/);
    assert.equal(calls.length, 2, 'missing default must not fall back to listProviders()[0]');
  } finally { await cleanup(root); }
});

test('Stage report: automatic receipt is untrusted, confirmation-gated, and continues in a fresh session', async () => {
  const root = await makeProject();
  const receipt = {
    module: '核心能力', completed: ['新增 src/feature.js'], changes: ['src/feature.js'],
    tests: [{ command: 'node --test', exitCode: 0 }], issues: [],
    nextTitle: '完善边界测试', nextGoal: '给 feature 增加边界测试', nextPrompt: 'PRIVATE_NEXT_PROMPT：读取 src/feature.js，为边界场景补测试并运行 node --test。',
    scope: ['src/**'], requiresConfirmation: true, userFacing: '已完成第一阶段。',
  };
  const receiptText = `完成第一阶段。\n<!-- AI_ROADMAP_STAGE_RESULT -->\n${JSON.stringify(receipt)}\n<!-- /AI_ROADMAP_STAGE_RESULT -->`;
  const fake = createFakeSubagents(async (index, request) => {
    if (index === 0) await writeFile(path.join(request.cwd, 'src', 'feature.js'), 'export const feature = 1;\n');
  });
  const service = makeService(root, fake);
  const synced = [];
  const parent = { ...PARENT, inject(message) { synced.push(message); } };
  try {
    await service.setGoal({ title: '阶段自动汇报', objective: '完成后汇报阶段成果并等待确认' });
    const branch = await service.createBranch({ title: '核心引擎', goal: '交付核心能力' });
    const node = await service.addNode({ branchId: branch.id, title: '写核心实现', goal: '新增 src/feature.js', scope: ['src/**'] });
    await service.dispatchNode({ branchId: branch.id, nodeId: node.id, parent });
    fake.finish(0, { output: [{ type: 'text', text: receiptText }] });
    const finished = await waitFor(async () => {
      const { branch: current } = await nodeOf(service, branch.id, node.id);
      return current?.stageReports?.length ? current : null;
    }, 'automatic stage report');
    assert.equal(finished.nodes[0].stageResult.selfReported, true);
    assert.equal(finished.nodes[0].stageResult.structured, true);
    assert.equal(finished.nextStage.title, '完善边界测试');
    assert.equal(finished.nextStage.requiresConfirmation, true);
    assert.equal(finished.acceptance.status, 'awaiting_acceptance', 'self report alone never becomes mergeable');
    assert.equal(synced.length, 0, 'stage finish never injects a user message');
    const report = finished.stageReports.at(-1).text;
    assert.match(report, /^\[阶段汇报\]/);
    assert.match(report, /当前验收状态：待验收/);
    assert.match(report, /下一步开发目标：给 feature 增加边界测试/);
    assert.doesNotMatch(report, /PRIVATE_NEXT_PROMPT/, 'full next prompt stays out of the main conversation');
    const firstSession = JSON.parse(await readFile(path.join(root, '.ai-roadmap', 'sessions', `${branch.id}.json`), 'utf8'));
    assert.ok(firstSession.events.some((event) => event.type === 'stage_report' && event.collapsed === true));
    const boundReportId = finished.stageReports.at(-1).id;
    const savedDraft = await service.saveStagePromptDraft({ branchId: branch.id, reportId: boundReportId, stageId: finished.nextStage.id, prompt: '改进后的下一阶段任务：只处理边界测试。' });
    assert.notEqual(savedDraft.draftPrompt, savedDraft.originalPrompt, 'original and saved drafts stay distinct');
    assert.equal(savedDraft.modelCalled, false);
    assert.equal(fake.calls.length, 1, 'saving a draft never calls a model or launches an agent');
    const stillPending = (await nodeOf(service, branch.id, node.id)).branch.nextStage;
    assert.equal(stillPending.status, 'proposed');
    assert.equal(stillPending.promptRevision, 1);
    const restoredDraft = await service.saveStagePromptDraft({ branchId: branch.id, reportId: boundReportId, stageId: finished.nextStage.id, action: 'restore' });
    assert.equal(restoredDraft.draftPrompt, restoredDraft.originalPrompt);
    await service.saveStagePromptDraft({ branchId: branch.id, reportId: boundReportId, stageId: finished.nextStage.id, prompt: '改进后的下一阶段任务：只处理边界测试。' });
    await assert.rejects(() => service.continueStage({ branchId: branch.id, parent }), /confirm|确认/i);
    assert.equal(fake.calls.length, 1);
    await assert.rejects(() => service.continueStage({ branchId: branch.id, stageId: finished.nextStage.id, reportId: boundReportId, confirm: true, parent }), /缺少.*projectId|过期/);
    const continued = await service.continueStage({ branchId: branch.id, projectId: root, reportId: boundReportId,
      nodeId: node.id, runId: finished.nodes[0].run.runId, stageId: finished.nextStage.id, confirm: true, parent });
    assert.equal(continued.sessionRotated, true);
    assert.equal(fake.calls.length, 2);
    const after = await nodeOf(service, branch.id, continued.nodeId);
    assert.equal(after.branch.nodes.length, 2);
    assert.equal(after.node.status, 'running');
    assert.equal(after.branch.nextStage, null);
    assert.ok(after.branch.stageReports.at(-1).handledAt, 'confirmed report is burned so old clicks cannot dispatch twice');
    assert.match(after.node.stageConfirmation.finalPrompt, /^改进后的下一阶段任务/);
    assert.match(after.node.stageConfirmation.finalPrompt, /插件不可编辑的交付边界/);
    assert.match(after.node.stageConfirmation.finalPrompt, /允许改动路径（Git 仓库根相对）：src\/\*\*/);
    assert.match(after.node.stageConfirmation.finalPrompt, /审计约束/);
    await assert.rejects(() => service.continueStage({ branchId: branch.id, projectId: root, reportId: boundReportId,
      nodeId: node.id, runId: finished.nodes[0].run.runId, stageId: finished.nextStage.id, confirm: true, parent }), /已经处理|过期/);
    const rotated = JSON.parse(await readFile(path.join(root, '.ai-roadmap', 'sessions', `${branch.id}.json`), 'utf8'));
    assert.notEqual(rotated.activeSessionId, firstSession.activeSessionId);
    assert.ok(rotated.events.some((event) => event.type === 'stage_report'), 'old history remains after rotation');
    assert.ok(rotated.events.some((event) => event.type === 'cold_restart' && event.meta?.reason === 'next_stage' && event.divider === true));
    const placeholderReceipt = `第二阶段完成。\n<!-- AI_ROADMAP_STAGE_RESULT -->\n${JSON.stringify({
      completed: ['补充 farewell 中文测试'], changes: [],
      nextTitle: '等待用户确认下一阶段', nextGoal: '尚未定义下一阶段目标', nextPrompt: '',
    })}\n<!-- /AI_ROADMAP_STAGE_RESULT -->`;
    fake.finish(1, { output: [{ type: 'text', text: placeholderReceipt }] });
    await waitFor(async () => {
      const { branch: latest } = await nodeOf(service, branch.id, continued.nodeId);
      return latest.nodes.at(-1).status === 'review' && latest.stageReports.length >= 2 ? latest : null;
    }, 'second stage review');
    const afterSecondStage = await nodeOf(service, branch.id, continued.nodeId);
    assert.equal(afterSecondStage.branch.nodes.at(-1).stageResult.structured, true);
    assert.equal(afterSecondStage.branch.nodes.at(-1).stageResult.nextGoal, '', 'placeholder next goal is not a proposal');
    assert.equal(afterSecondStage.branch.nodes.at(-1).stageResult.nextTitle, '', 'placeholder confirmation title is filtered');
    assert.equal(afterSecondStage.branch.nextStage, null, 'placeholder text must never create a confirmable next stage');
    assert.equal(afterSecondStage.branch.nextTarget, '', 'completed stage without a concrete proposal clears the stale target');
    const reportAfterSecondStage = afterSecondStage.branch.stageReports.at(-1).text;
    assert.match(reportAfterSecondStage, /下一步开发目标：等待你决定下一阶段目标/);
    assert.doesNotMatch(reportAfterSecondStage, /尚未定义下一阶段目标/, 'placeholder must not leak into the main conversation report');
    // Records written by an earlier build may already contain a placeholder.
    // Reading them must hide it immediately, even before the next report refreshes the file.
    const branchesFile = path.join(root, '.ai-roadmap', 'branches.json');
    const legacy = JSON.parse(await readFile(branchesFile, 'utf8'));
    const legacyBranch = legacy.branches.find((item) => item.id === branch.id);
    legacyBranch.nextStage = { id: 'legacy-placeholder', title: '等待用户确认下一阶段', goal: '尚未定义下一阶段目标', prompt: '', status: 'proposed' };
    legacyBranch.nextTarget = '尚未定义下一阶段目标';
    await writeFile(branchesFile, JSON.stringify(legacy, null, 2));
    const legacyView = (await service.getState()).branches.find((item) => item.id === branch.id);
    assert.equal(legacyView.nextStage, null, 'legacy placeholder stage is hidden on read');
    assert.equal(legacyView.nextTarget, '', 'legacy placeholder target is hidden on read');
  } finally { await cleanup(root); }
});

test('Requirement routing: preview is read-only, low-risk dispatch requires authorization, and active runs queue at a safe boundary', async () => {
  const root = await makeProject();
  const fake = createFakeSubagents(async () => {});
  const replies = [];
  const llm = {
    listProviders: () => [{ id: 'account-provider' }],
    stream(options) {
      const reply = replies.shift();
      if (!reply) throw new Error('unexpected LLM call');
      assert.equal(options.provider, 'account-provider');
      assert.equal(options.model, 'flash-account');
      const body = JSON.stringify(reply);
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: body.slice(0, 17) };
        yield { type: 'text-delta', index: 0, text: body.slice(17) };
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
  const llmCalls = [];
  const countingLlm = { ...llm, stream(options) { llmCalls.push(options); return llm.stream(options); } };
  const agentDefaultModel = { currentSelection: () => ({ provider: 'account-provider', model: 'flash-account', reasoningEffort: 'high' }) };
  const service = new RoadmapService({ root, subagents: fake, agents: {}, llm: countingLlm, agentDefaultModel, logger: { warn() {}, error() {} } });
  const parent = { ...PARENT, inject() {} };
  try {
    await service.setGoal({ title: '需求路由测试', objective: '理解新的自然语言需求并路由到合适的并行分支' });
    const api = await service.createBranch({ title: '接口服务', goal: '实现 API' });
    const ui = await service.createBranch({ title: '界面展示', goal: '实现页面' });
    await service.addNode({ branchId: api.id, title: '实现接口', goal: '实现 src/api.js', scope: ['src/**'] });
    replies.push({ summary: '同一需求涉及接口与界面', requirements: [
      { text: '为接口增加错误提示并同步展示到界面', kind: 'coordinated', branchIds: [api.id, ui.id], needsConfirmation: true, reason: '需要统一会诊' },
    ] });
    const preview = await service.routeRequirements({ message: '给错误场景做统一提示' });
    assert.equal(preview.applied, false);
    assert.equal(preview.requiresConfirmation, undefined);
    assert.equal(preview.needsConfirmation, true);
    assert.equal(preview.requirements[0].kind, 'coordinated');
    assert.equal(llmCalls[0].maxTokens, 8000, 'routing leaves room for high-effort reasoning and complete JSON');
    assert.equal(fake.calls.length, 0, 'preview never dispatches');
    replies.push({ summary: '同一需求涉及接口与界面', requirements: [{ text: '跨模块统一方案', kind: 'existing_branch', branchIds: [api.id, ui.id], needsConfirmation: false, reason: '模型错误地想跳过确认' }] });
    const stillPreview = await service.routeRequirements({ message: '给错误场景做统一提示', execute: true, confirm: true, parent });
    assert.equal(stillPreview.applied, false);
    assert.equal(stillPreview.needsConfirmation, true, 'multiple branch ids always need human confirmation');
    assert.equal(fake.calls.length, 0);

    replies.push({ summary: '接口小改', requirements: [{ text: '给接口错误 JSON 补一个状态码', kind: 'existing_branch', branchIds: [api.id], needsConfirmation: false, reason: '明确且单一匹配' }] });
    const authorized = await service.routeRequirements({ message: '给接口加一个错误状态码', execute: true, parent });
    assert.equal(authorized.applied, true);
    assert.equal(authorized.actions[0].branchId, api.id);
    assert.equal(fake.calls.length, 1, 'authorized low-risk request starts the existing branch');

    replies.push({ summary: '接口补充', requirements: [{ text: '同时更新接口错误日志格式', kind: 'existing_branch', branchIds: [api.id], needsConfirmation: false, reason: '仍是接口职责' }] });
    const queued = await service.routeRequirements({ message: '补一个接口错误日志字段', execute: true, parent });
    assert.equal(queued.applied, true);
    assert.equal(queued.actions[0].delivery, 'queued_safe_boundary');
    assert.equal(fake.calls.length, 1, 'must not start a concurrent run or live followup into an active branch');
    const session = JSON.parse(await readFile(path.join(root, '.ai-roadmap', 'sessions', `${api.id}.json`), 'utf8'));
    assert.ok(session.pendingMessages?.some((item) => item.text.includes('接口错误日志')));
    assert.equal(session.tokenTotal, 0, 'queued requirements have not yet been submitted to a model');

    // Once every old node is waiting for acceptance, a new request must not
    // re-run one of those reviewed nodes under its obsolete scope/goal.
    fake.finish(0);
    await waitFor(async () => {
      const view = await nodeOf(service, api.id, 'n1');
      return view.node.status === 'review';
    }, 'first routed node review');
    replies.push({ summary: '接口补充测试', requirements: [{
      text: '为接口错误提示补充英文测试', kind: 'existing_branch', branchIds: [api.id],
      newNodeTitle: '补充接口错误测试', newNodeGoal: '为接口错误提示补充英文断言', scope: ['src/api-errors.js'],
      needsConfirmation: false, reason: '仍是同一接口分支的独立补充',
    }] });
    const followUp = await service.routeRequirements({ message: '给接口错误提示补英文测试', execute: true, parent });
    assert.equal(followUp.applied, true);
    assert.equal(followUp.actions[0].followUpNodeId, 'n2', 'reviewed nodes stay immutable; follow-up gets a new node');
    assert.equal(fake.calls.length, 2);
    let followUpView = await nodeOf(service, api.id, 'n2');
    assert.equal(followUpView.branch.nodes.find((item) => item.id === 'n1').scope[0], 'src/**');
    assert.deepEqual(followUpView.node.scope, ['src/api-errors.js']);
    assert.equal(followUpView.node.goal, '为接口错误提示补充英文断言');
    assert.equal(followUpView.node.status, 'running');
    assert.equal(followUpView.branch.nextTarget, '补充接口错误测试');
    assert.match(fake.calls[1].prompt[0].text, /为接口错误提示补充英文断言/);

    replies.push({ summary: '新建议', requirements: [{ text: '增加用药提醒订阅', kind: 'new_module', newModuleName: '提醒订阅', newBranchGoal: '实现提醒订阅', newNodeTitle: '实现订阅入口', newNodeGoal: '实现 src/reminders.js', scope: ['src/**'], needsConfirmation: true, reason: '没有现成分支' }] });
    const proposed = await service.routeRequirements({ message: '增加用药提醒订阅', execute: true, parent });
    assert.equal(proposed.applied, false);
    assert.equal(proposed.needsConfirmation, true);
    assert.equal((await service.getState()).branches.length, 2, 'new module waits for confirmation');
    replies.push({ summary: '新建议', requirements: [{ text: '增加用药提醒订阅', kind: 'new_module', newModuleName: '提醒订阅', newBranchGoal: '实现提醒订阅', newNodeTitle: '实现订阅入口', newNodeGoal: '实现 src/reminders.js', scope: ['src/**'], needsConfirmation: true, reason: '没有现成分支' }] });
    const created = await service.routeRequirements({ message: '增加用药提醒订阅', execute: true, confirm: true, parent });
    assert.equal(created.applied, true);
    assert.equal(created.actions[0].delivery, 'new_branch_created');
    const finalState = await service.getState();
    assert.equal(finalState.branches.length, 3);
    assert.equal(finalState.branches.find((branch) => branch.id === created.actions[0].branchId).nodes[0].status, 'pending');
    assert.equal(llmCalls.length, 7);
  } finally { await cleanup(root); }
});

test('Evidence: estimated progress stays separate from current-commit acceptance evidence', () => {
  const pending = { id: 'b1', status: 'active', baseSha: 'base', worktreePath: '/unused', nodes: [{ id: 'n1', status: 'pending' }] };
  assert.equal(evaluateAcceptance({ ...pending, nodes: [] }, { headSha: 'base' }).estimatedProgress, 0);
  assert.equal(evaluateAcceptance(pending, { headSha: 'base' }).estimatedProgress, 15);
  assert.equal(evaluateAcceptance(pending, { headSha: 'base', dirty: true }).estimatedProgress, 50);
  assert.equal(evaluateAcceptance({ ...pending, nodes: [{ id: 'n1', status: 'review' }] }, { headSha: 'c1' }).status, 'awaiting_acceptance');
  assert.equal(evaluateAcceptance({ ...pending, nodes: [{ id: 'n1', status: 'done' }] }, { headSha: 'c1' }).status, 'awaiting_acceptance');

  const done = { ...pending, nodes: [{ id: 'n1', status: 'done', commit: { sha: 'c1' } }] };
  const staleTest = evaluateAcceptance({ ...done, evidence: { test: { sha: 'c0', exitCode: 0 } } }, { headSha: 'c1' });
  assert.equal(staleTest.status, 'test_stale');
  assert.equal(staleTest.estimatedProgress, 80);
  const testPassed = evaluateAcceptance({ ...done, evidence: { test: { sha: 'c1', exitCode: 0 } } }, { headSha: 'c1', dirty: false });
  assert.equal(testPassed.status, 'mergeable');
  assert.equal(testPassed.estimatedProgress, 80, 'only merged/delivered reaches 100%');
  assert.equal(evaluateAcceptance({ ...done, evidence: { test: { sha: 'c1', exitCode: 0 } } }, { headSha: 'c2' }).status, 'test_stale');
  assert.equal(evaluateAcceptance({ ...done, evidence: { test: { sha: 'c1', exitCode: 0 } } }, { headSha: 'c1', dirty: true }).status, 'test_stale');
  assert.equal(evaluateAcceptance({ ...done, evidence: { test: { sha: 'c1', exitCode: 1 } } }, { headSha: 'c1' }).status, 'blocked');
  assert.equal(evaluateAcceptance({ ...done, evidence: { manual: { sha: 'c1' } } }, { headSha: 'c1' }).status, 'mergeable');
  assert.equal(evaluateAcceptance({ ...done, status: 'merged', evidence: { manual: { sha: 'old' } } }, { headSha: 'c1' }).estimatedProgress, 100);
  assert.equal(evaluateAcceptance({ ...pending, alert: true }, { headSha: 'c1' }).status, 'blocked');
});

test('Overlap: active parallel branches sharing a changed file get a non-blocking warning', () => {
  const warnings = overlapWarnings([
    { id: 'a', title: '接口', gitBranch: 'feat/api', status: 'active', archived: false, files: ['src/api.js', 'src/only-a.js'] },
    { id: 'b', title: '界面', gitBranch: 'feat/ui', status: 'active', archived: false, files: ['src/api.js', 'src/ui.js'] },
    { id: 'c', title: '已交付', gitBranch: 'feat/done', status: 'merged', archived: false, files: ['src/api.js'] },
    { id: 'd', title: '旧版本', gitBranch: 'feat/old', status: 'active', archived: true, files: ['src/api.js'] },
  ]);
  assert.deepEqual(warnings.all.map((item) => item.path), ['src/api.js']);
  assert.deepEqual(warnings.byBranch.get('a')[0].branches.map((branch) => branch.id), ['b']);
  assert.deepEqual(warnings.byBranch.get('b')[0].branches.map((branch) => branch.id), ['a']);
  assert.equal(warnings.byBranch.has('c'), false);
  assert.equal(warnings.byBranch.has('d'), false);
});

test('Controller: report stays in project state without an explicit assigned main conversation, and one run has one id', async () => {
  const root = await makeProject();
  let controller = null;
  let mainOnline = true;
  const fake = createFakeSubagents(async (index, request) => {
    if (index === 0) await writeFile(path.join(request.cwd, 'src', 'controller.js'), 'export const controller = 1;\n');
  });
  const service = new RoadmapService({
    root, subagents: fake, agents: {}, llm: null,
    controllerProvider: () => controller,
    controllerAgentResolver: async (id) => (controller?.sessionId === id && mainOnline ? { id } : null),
    logger: { warn() {}, error(message, error) { console.error(message, error); } },
  });
  const injected = [];
  const parent = { ...PARENT, inject: (message) => injected.push(message) };
  try {
    await service.setGoal({ title: '主对话路由', objective: '汇报只归属明确指定的人' });
    const branch = await service.createBranch({ title: '汇报路由', goal: '实现一个文件' });
    const node = await service.addNode({ branchId: branch.id, title: '写实现', goal: '新增 src/controller.js', scope: ['src/**'] });
    await service.dispatchNode({ branchId: branch.id, nodeId: node.id, parent });
    fake.finish(0);
    let view;
    await waitFor(async () => {
      view = await nodeOf(service, branch.id, node.id);
      return view.branch.stageReports?.length ? view : null;
    }, 'stage report with no main conversation');
    assert.equal(view.branch.stageReports.length, 1);
    assert.equal(view.branch.stageReports[0].delivery, 'pending_no_controller');
    assert.equal(view.branch.stageReports[0].mainSynced, false);
    assert.equal(view.branch.stageReports[0].id, `sr-${String(view.branch.nodes[0].run.runId).replace(/[^a-zA-Z0-9_-]+/g, '-')}`);
    assert.equal(injected.length, 0, 'the parent agent is never sent a user-role phase report');
    const pendingState = await service.getState();
    assert.equal(pendingState.reportInbox.length, 0);
    assert.equal(pendingState.branches.find((b) => b.id === branch.id).stageReports.length, 1, 'reload does not create a duplicate report');
    // A report waiting for a controller is visible to the explicitly chosen
    // main conversation, never broadcast to other sessions.
    controller = { sessionId: 'session-main-a', title: '项目主对话' };
    const targeted = await service.getState();
    assert.equal(targeted.controller.sessionId, 'session-main-a');
    assert.equal(targeted.reportInbox.length, 1);
    assert.deepEqual(Object.keys(targeted.reportInbox[0]).length > 0, true);
    assert.match(targeted.reportInbox[0].text, /^\[阶段汇报\]/);
    // New turns advance under the new main conversation while the old one is
    // still the same project's explicit target until the user changes it.
    controller = { sessionId: 'session-main-b', title: '新主对话' };
    const reassigned = await service.getState();
    assert.equal(reassigned.controller.sessionId, 'session-main-b');
    assert.equal(reassigned.reportInbox.length, 1, 'an undelivered report is visible to the reassigned main conversation');
  } finally { await cleanup(root); }
});

test('No-diff acceptance: existing code may satisfy a node; approval needs explicit human confirmation', async () => {
  const root = await makeProject({ 'src/greet.js': "export function greet(name) { return '你好，' + name; }\n" });
  const fake = createFakeSubagents(async () => {});
  const service = makeService(root, fake);
  try {
    await service.setGoal({ title: '无改动验收', objective: '已有功能也应可被核验' });
    const branch = await service.createBranch({ title: '已有问候功能', goal: '确认已有 greet 满足需求' });
    const node = await service.addNode({ branchId: branch.id, title: '核验 greet', goal: '确认 src/greet.js 的 greet 返回中文地址问候', scope: ['src/**'] });
    await service.dispatchNode({ branchId: branch.id, nodeId: node.id, parent: PARENT });
    const receipt = {
      module: '已有问候功能', completed: ['确认现有 greet 已满足需求'], changes: [], noChangesNeeded: true,
      nextTitle: '', nextGoal: '', nextPrompt: '', scope: ['src/**'], issues: [],
      userFacing: '现有 greet 已返回中文问候，不需要修改代码。',
    };
    const receiptText = `无需改代码。\n<!-- AI_ROADMAP_STAGE_RESULT -->\n${JSON.stringify(receipt)}\n<!-- /AI_ROADMAP_STAGE_RESULT -->`;
    fake.finish(0, { output: [{ type: 'text', text: receiptText }] });
    const review = await waitFor(async () => {
      const current = await nodeOf(service, branch.id, node.id);
      return current.branch.stageReports?.length ? current : null;
    }, 'no-diff review');
    assert.equal(review.branch.nodes[0].stageResult.noChangesNeeded, true);
    assert.equal(review.branch.nodes[0].audit.status, 'clean', 'no diff with an explicit no-code reason is not a deviation');
    assert.equal(review.branch.acceptance.status, 'awaiting_acceptance', 'self-report still does not pass acceptance');
    assert.equal((await gitOk(root, ['status', '--porcelain'])).stdout.trim(), '');
    const evidence = await service.recordTestEvidence({ branchId: branch.id, exitCode: 0, command: 'node --test' });
    assert.equal(evidence.acceptance.status, 'awaiting_acceptance', 'no-op still needs explicit approval');
    const approved = await service.approveNode({ branchId: branch.id, nodeId: node.id });
    assert.equal(approved.noChanges, true);
    assert.equal(approved.commit, null, 'no empty commit is manufactured to satisfy a diff');
    assert.equal(approved.status, 'done');
    const state = await service.getState();
    const accepted = state.branches.find((b) => b.id === branch.id);
    assert.equal(accepted.nodes[0].noChangesAccepted.by, 'user');
    assert.equal(accepted.acceptance.status, 'mergeable');
    const before = await text(root, ['rev-parse', 'HEAD']);
    const preview = await service.previewMerge({ branchId: branch.id });
    assert.equal(preview.status, 'ready');
    assert.equal(preview.noChanges, true);
    assert.match(preview.recommendation, /不会创建空提交/);
    const result = await service.confirmMerge({ branchId: branch.id, requestId: preview.id });
    assert.equal(result.mergedSha, before);
    assert.equal(await text(root, ['rev-parse', 'HEAD']), before);
    const saved = await makeService(root, fake).getState();
    const delivered = saved.branches.find(b => b.id === branch.id);
    assert.equal(delivered.acceptance.status, 'delivered');
    assert.equal(delivered.stageReports[0].deliveryResult.noChanges, true);
    assert.equal(delivered.stageReports[0].deliveryResult.mergedSha, before);
    assert.equal(await text(root, ['status', '--porcelain']), '');
    await assert.rejects(service.confirmMerge({ branchId: branch.id, requestId: preview.id }), /已经合并/);
  } finally { await cleanup(root); }
});

test('No-diff delivery: unlocking dependants requires confirmation against the current target', async () => {
  const root = await makeProject();
  const fake = createFakeSubagents(async () => {});
  const { services, plan: fixture } = initialFixture();
  fixture.modules = fixture.modules.slice(0, 2);
  const service = new RoadmapService({ root, ...services, subagents: fake });
  try {
    const plan = await service.generateAutoPlan({ title: '验证前置条件', objective: '核实已有功能后继续开发' });
    await service.confirmAutoPlan({ planId: plan.id, dispatch: true, parent: PARENT });
    const { branches } = await service.getState();
    const first = branches.find(b => b.role === 'prerequisite');
    const next = branches.find(b => b.dependsOnBranchIds.includes(first.id));
    const ids = { branchId: first.id, nodeId: first.nodes[0].id };
    const receipt = { completed: ['已验证'], changes: [], noChangesNeeded: true };
    fake.finish(0, { output: [{ type: 'text', text: '<!-- AI_ROADMAP_STAGE_RESULT -->\n' +
      JSON.stringify(receipt) + '\n<!-- /AI_ROADMAP_STAGE_RESULT -->' }] });
    await waitFor(async () => (await nodeOf(service, first.id, ids.nodeId)).branch.stageReports?.length);
    assert.equal((await service.previewMerge(ids)).status, 'blocked');
    await service.approveNode(ids);
    const preview = await service.previewMerge(ids);
    assert.equal(preview.status, 'ready');
    assert.equal((await service.getState()).branches.find(b => b.id === next.id).readiness.state, 'waiting');

    await gitOk(root, ['commit', '--allow-empty', '-m', 'advance target without changing its tree']);
    await assert.rejects(service.confirmMerge({ ...ids, requestId: preview.id }), /目标分支.*变化/);
    const refreshed = await service.previewMerge(ids);
    assert.equal(refreshed.noChanges, true);
    assert.notEqual(refreshed.targetSha, refreshed.sourceSha);
    const result = await service.confirmMerge({ ...ids, requestId: refreshed.id });
    assert.deepEqual(result.unlockedBranchIds, [next.id]);
    assert.equal(result.mergedSha, refreshed.targetSha);
    const unlocked = (await service.getState()).branches.find(b => b.id === next.id);
    assert.equal(unlocked.readiness.state, 'ready');
    assert.equal(unlocked.materialized, false);
    assert.equal(fake.calls.length, 1);
  } finally { await cleanup(root); }
});

test('No-diff delivery: an already integrated source cannot attest a different target tree', async () => {
  await runFixture(earlyCommit, async ({ service, ids, branch, root }) => {
    await service.approveNode(ids);
    await gitOk(root, ['merge', '--ff-only', branch.gitBranch]);
    await writeFile(path.join(root, 'src/result.js'), 'changed on main\n');
    await gitOk(root, ['commit', '-am', 'change the previously approved file']);
    const preview = await service.previewMerge(ids);
    assert.equal(preview.status, 'blocked');
    assert.match(preview.recommendation, /目标代码与验收版本不同/);
    await assert.rejects(service.confirmMerge({ ...ids, requestId: preview.id }), /不可确认/);
    assert.equal((await service.getState()).branches[0].stageReports[0].deliveryResult, undefined);
  });
});

test('No-diff delivery: the confirmation and receipt distinguish reused commits from squash commits', async () => {
  const source = await readFile(new URL('../client/client.js', import.meta.url), 'utf8');
  let spec;
  new Function('window', source)({ __ModuleLoader__: { load(value) { spec = value; } } });
  const { renderMergeTab, renderDialog } = spec.factory(() => ({})).__test;
  const merge = { id: 'm', status: 'ready', sourceSha: 'abc', noChanges: true };
  const branch = { id: 'b', merge, local: { headSha: 'abc' }, acceptance: { status: 'mergeable' } };
  const dialog = () => renderDialog({ branches: [branch] }, { dialog: { type: 'merge', branchId: 'b', requestId: 'm' } });
  assert.match(renderMergeTab(branch), /确认交付（无改动）/);
  assert.match(dialog(), /不会创建空提交/);
  assert.doesNotMatch(dialog(), /Squash/);
  merge.status = 'merged';
  merge.mergedSha = 'abc';
  assert.match(renderMergeTab(branch), /沿用目标提交/);
  assert.doesNotMatch(renderMergeTab(branch), /已生成合并提交|已 Squash 合并/);
  delete merge.noChanges;
  assert.match(renderMergeTab(branch), /已生成合并提交/);
  merge.status = 'ready';
  assert.match(dialog(), /确认 Squash 合并/);
});

test('Controller migration: one legacy association is safe to adopt, two associations require an explicit choice', async () => {
  const root = await makeProject();
  const other = await makeProject();
  await mkdir(fixtureBase, { recursive:true });
  const stateDir = await mkdtemp(path.join(fixtureBase, 'vr-'));
  const registry = new ProjectRegistry({ config: { registryFile: path.join(stateDir, 'registry.json') } });
  try {
    await mkdir(path.join(root, '.ai-roadmap'), { recursive: true });
    await registry.bindSession('session-legacy-one', root, { title: '唯一旧对话' });
    assert.equal((await registry.getController(root)).sessionId, 'session-legacy-one');
    const disk = JSON.parse(await readFile(path.join(root, '.ai-roadmap', 'workspace.json'), 'utf8'));
    assert.equal(disk.controller.sessionId, 'session-legacy-one', 'single legacy association is persisted as main');
    await registry.bindSession('session-legacy-two', root, { title: '普通关联' });
    assert.equal((await registry.getController(root)).sessionId, 'session-legacy-one', 'associating another conversation never replaces the main');
    await registry.setController('session-legacy-two', root, { title: '用户选择的新主对话' });
    assert.equal((await registry.getController(root)).sessionId, 'session-legacy-two');
    const reassigned = JSON.parse(await readFile(path.join(root, '.ai-roadmap', 'workspace.json'), 'utf8'));
    assert.equal(reassigned.controller.sessionId, 'session-legacy-two');
    assert.deepEqual(Object.keys(reassigned.sessions).sort(), ['session-legacy-one', 'session-legacy-two']);
    await registry.unbindSession('session-legacy-two', root);
    assert.equal(await registry.getController(root), null, 'main disappears with its session; no fallback to remaining associations');
    await mkdir(path.join(other, '.ai-roadmap'), { recursive: true });
    await writeFile(path.join(other, '.ai-roadmap', 'workspace.json'), JSON.stringify({ version: 1, sessions: {
      'session-old-a': { title: '旧对话 A' }, 'session-old-b': { title: '旧对话 B' },
    } }));
    assert.equal(await registry.getController(other), null, 'multiple legacy associations without a main require an explicit choice');
    await registry.setController('session-old-b', other, { title: '旧对话 B' });
    assert.equal((await registry.getController(other)).sessionId, 'session-old-b');
  } finally { await cleanup(root); await cleanup(other); await rm(stateDir, { recursive: true, force: true }).catch(() => {}); }
});

test('Branch model config: persisted route drives the next run and never rewrites recorded run routes', async () => {
  const root = await makeProject();
  const fake = createFakeSubagents(async () => {});
  const llm = {
    listProviders: () => [{ id: 'p1', name: 'Provider One' }, { id: 'p2', name: 'Provider Two' }],
    listModels: async (provider) => provider === 'p1'
      ? [{ id: 'fast', name: 'Fast' }, { id: 'plain' }]
      : [{ id: 'slow', name: 'Slow' }],
    resolveModelInfo: async (provider, model) => ({
      provider, id: model, name: model,
      reasoning: model === 'fast' ? { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] }
        : model === 'slow' ? { efforts: [{ id: 'low', name: 'Low' }] } : undefined,
    }),
  };
  const agentDefaultModel = { currentSelection: () => ({ provider: 'p1', model: 'fast', reasoningEffort: 'low' }) };
  const service = new RoadmapService({ root, subagents: fake, agents: {}, llm, agentDefaultModel, logger: { warn() {}, error() {} } });
  try {
    await service.setGoal({ title: '分支模型测试', objective: '验证配置只影响下一次任务' });
    const branch = await service.createBranch({ title: '分支模型', goal: '验证分支模型配置' });
    const node = await service.addNode({ branchId: branch.id, title: '模型任务', goal: '只验证路由，不调用模型', scope: ['src/**'] });
    let state = await service.getState();
    assert.deepEqual(state.branches[0].modelConfig, { mode: 'inherit' });
    assert.deepEqual(state.modelCatalog.providers[0].models[0].reasoningEfforts, ['low', 'high']);
    await assert.rejects(() => service.setBranchModel({ branchId: branch.id, provider: 'p1', model: 'plain', reasoningEffort: 'high' }), /不支持思考强度/);
    await assert.rejects(() => service.setBranchModel({ branchId: branch.id, provider: 'missing', model: 'fast' }), /不在当前 DSH 可用目录/);
    await service.setBranchModel({ branchId: branch.id, provider: 'p1', model: 'fast', reasoningEffort: 'high' });
    await service.dispatchNode({ branchId: branch.id, nodeId: node.id, parent: PARENT });
    assert.equal(fake.calls.length, 1);
    assert.deepEqual(fake.calls[0].agentOptions, { provider: 'p1', model: 'fast', reasoningEffort: 'high' });
    state = await service.getState();
    let current = state.branches[0];
    assert.deepEqual(current.modelConfig, { mode: 'custom', provider: 'p1', model: 'fast', reasoningEffort: 'high' });
    assert.deepEqual(current.nodes[0].run.modelSelection, { provider: 'p1', model: 'fast', reasoningEffort: 'high' });
    assert.equal(current.activeRunModel.reasoningEffort, 'high');
    await service.setBranchModel({ branchId: branch.id, provider: 'p2', model: 'slow', reasoningEffort: 'low' });
    state = await service.getState();
    current = state.branches[0];
    assert.equal(current.modelConfig.provider, 'p2');
    assert.equal(current.activeRunModel.provider, 'p1');
    assert.equal(current.activeRunModel.reasoningEffort, 'high');
    assert.equal(current.nodes[0].run.modelSelection.provider, 'p1');
    fake.finish(0);
    await waitFor(async () => (await nodeOf(service, branch.id, node.id)).node.status === 'review');
  } finally { await cleanup(root); }
});

test('Timeline report: real receipts stay outside process disclosure and normalize legacy prototype data', async () => {
  const source = await readFile(new URL('../client/client.js', import.meta.url), 'utf8');
  let moduleSpec;
  new Function('window', source)({ __ModuleLoader__: { load(spec) { moduleSpec = spec; } } });
  const rendering = {
    createElement(type, props, ...children) { return { type, props: props || {}, children: children.flat(Infinity) }; },
    useState(value) { return [value, () => {}]; }, useEffect() {}, useRef(value) { return { current: value }; },
    useCallback(fn) { return fn; },
  };
  const client = moduleSpec.factory(() => rendering);
  const { STAGE_REPORT_DEFINITION: definition, reportPresentation, StageReportTimelineNode } = client.__test;
  assert.equal(definition.kind, 'ai-roadmap-stage-report');
  const formal = {
    type: 'plugin:ai-roadmap/stage-report', seq: 38, ignorable: true,
    data: {
      schemaVersion: 1, reportId: 'sr-b-mxyycxwi-08b3-n1-1', branchId: 'b-mxyycxwi-08b3',
      branchTitle: '学习日程页面', nodeTitle: '学习日程首版页面', nodeId: 'n1', at: '2026-12-22T17:23:06.440Z',
      stageId: 'stage-n1', gitBranch: 'feat/learn-schedule', requiresConfirmation: true,
      report: '[阶段汇报] 学习日程页面\n当前验收状态：阻塞\n重要问题：尚未做真实浏览器验证。\n需要你确认的事项：是否进入下一阶段？',
      stage: {
        structured: true, module: '学习日程页面',
        userFacing: '已完成学习日程首版。',
        completed: ['完成页面', '完成离线校验'],
        issues: ['尚未做真实浏览器验证。'],
        nextTitle: '多端适配与打印样式', nextGoal: '补齐真实浏览器截图验证。', nextPrompt: '真实下一阶段提示词',
        artifacts: ['/work/index.html', '/work/.dsh-git/review.bundle'],
        tests: [{ command: 'node verify.js', exitCode: 0, passed: true }],
      },
      originalReply: '## 原始回复\n完成页面',
    },
  };
  assert.deepEqual(definition.match(formal), { id: 'sr-b-mxyycxwi-08b3-n1-1', role: 'start' });
  assert.equal(definition.match({ ...formal, ignorable: false }), null);
  const state = definition.start(null, { event: formal });
  const node = definition.buildViewNode({ key: 'report-key', id: 'sr-b-mxyycxwi-08b3-n1-1', state, start: { location: { kind: 'unresolved' } } });
  assert.equal(node.groupTree, 'turn', 'formal reports inside a running turn must stay outside process disclosure');
  assert.equal(node.visibility, 'visible');
  const report = reportPresentation(formal.data);
  assert.equal(report.branchTitle, '学习日程页面');
  assert.equal(report.acceptance, '阻塞');
  assert.equal(report.acceptanceTone, 'is-blocked');
  assert.deepEqual(report.completed, ['完成页面', '完成离线校验']);
  assert.deepEqual(report.issues, ['尚未做真实浏览器验证。']);
  assert.equal(report.summary, '已完成学习日程首版。');
  assert.equal(report.nextTitle, '多端适配与打印样式');
  assert.match(report.confirmation, /是否进入下一阶段/);
  assert.equal(report.artifacts.length, 2);
  const view = StageReportTimelineNode({ node });
  const text = (value) => typeof value === 'string' ? value : (value && typeof value === 'object'
    ? [value.props?.className, ...(value.props?.className ? [] : []), ...(value.children || []).map(text)].join(' ') : '');
  const rendered = text(view);
  assert.match(rendered, /学习日程首版页面/);
  assert.match(rendered, /当前状态无法确认/);
  assert.match(rendered, /review\.bundle/);
  assert.doesNotMatch(rendered, /时间线原型 · 测试数据/, 'real reports never show the prototype test label');
  const folds = [];
  const visit = (value) => { if (!value || typeof value !== 'object') return; if (value.type === 'details') folds.push(value); (value.children || []).forEach(visit); };
  visit(view);
  assert.deepEqual(folds.map((item) => item.props['data-report-fold']), ['reply', 'next', 'progress', 'receipt']);
  assert.equal(folds.every((item) => item.props.open === undefined), true, 'all long-form content is collapsed by default');
  const proto = reportPresentation({ reportId: 'proto', prototype: true, branchTitle: '主页面优化', completed: ['已完成主页面', '已完成日期切换'], acceptance: '等待用户确认', issues: '暂无阻断问题', nextTarget: '开发消息收集页面', nextPrompt: '下一阶段提示词', originalReply: '原始回复' });
  assert.equal(proto.completed.length, 2);
  assert.equal(proto.acceptance, '等待用户确认');
  assert.equal(proto.acceptanceTone, 'is-pending');
  assert.deepEqual(proto.issues, ['暂无阻断问题']);
  assert.equal(proto.hasNext, true);
  const missingNext = reportPresentation({ reportId: 'no-next', acceptance: '待验收', completed: [] });
  assert.equal(missingNext.hasNext, false, 'no fabricated next stage when source has none');
});

test('Topology: functional prerequisites render as directed edges and waiting chips independently of fork and delivery lines', async () => {
  const source = await readFile(new URL('../client/client.js', import.meta.url), 'utf8');
  let moduleSpec;
  new Function('window', source)({ __ModuleLoader__: { load(spec) { moduleSpec = spec; } } });
  const rendering = {
    createElement() {}, useState(value) { return [value, () => {}]; }, useEffect() {}, useRef(value) { return { current: value }; },
    useCallback(fn) { return fn; },
  };
  const { renderGraph } = moduleSpec.factory(() => rendering).__test;
  const branch = (id, title, dependencies) => ({
    id, title, gitBranch: `feat/${id}`, goal: `${title}的可验收交付物`, version: 'v-topology', status: 'developing', nodes: [],
    acceptance: { status: 'developing', label: '开发中', estimatedProgress: 20 }, modelConfig: { mode: 'inherit' }, dependencies,
  });
  const state = {
    goal: { title: '拓扑测试' }, progress: { percent: 20 }, currentVersionId: 'v-topology', currentVersion: { id: 'v-topology', status: 'active', label: 'v1.0' },
    modules: [],
    branches: [
      branch('b-contract', '公共契约', []),
      branch('b-consumer', '业务接入', [{ id: 'b-contract', title: '公共契约', status: 'developing', ready: false, synchronized: false }]),
      branch('b-independent', '独立入口', []),
    ],
  };
  const html = renderGraph(state);
  assert.equal((html.match(/data-dependency-edge=/g) || []).length, 1, 'only real functional prerequisites become dependency edges');
  assert.match(html, /class="ar-edge-dependency is-waiting" data-dependency-edge="b-contract→b-consumer"/);
  assert.match(html, /class="ar-dependency-chip" title="等待前置验收并合入：公共契约">待前置 1<\/span>/);
  assert.equal((html.match(/>待前置 1<\/span>/g) || []).length, 1, 'only the dependent branch shows the waiting chip');
  assert.match(html, /<marker id="ar-dep-arrow-waiting"[^>]*><path[^>]*fill="#6d4aa3"/, 'waiting dependency edges carry a directional arrow');
  assert.match(html, /<i class="ar-leg-dependency"><\/i>功能前置/);
  assert.equal((html.match(/class="ar-edge-fork"/g) || []).length, 0, 'a dependency is not drawn as a Git fork');
  assert.equal((html.match(/class="ar-edge-deliver/g) || []).length, 2, 'only branches with nothing downstream deliver to the milestone');
  assert.equal((html.match(/class="ar-edge-root/g) || []).length, 2, 'only graph entries connect to the hub');
  assert.match(html, /data-root-edge="b-contract"/);
  assert.match(html, /data-root-edge="b-independent"/);
  assert.match(html, /data-delivery-edge="b-consumer"/);
  assert.match(html, /data-delivery-edge="b-independent"/);
  assert.doesNotMatch(html, /data-delivery-edge="b-contract"/, 'an intermediate branch is not shown as a terminal');
  state.branches[1].dependencies[0] = { ...state.branches[1].dependencies[0], status: 'merged', ready: true, synchronized: true };
  const readyHtml = renderGraph(state);
  assert.match(readyHtml, /class="ar-edge-dependency is-ready" data-dependency-edge="b-contract→b-consumer"/);
  assert.doesNotMatch(readyHtml, /class="ar-dependency-chip"/, 'waiting clears once the prerequisite is merged');
});

test('Topology layout: longest prerequisite path assigns layers, independent entries stay parallel and old parent links remain fork edges', async () => {
  const source = await readFile(new URL('../client/client.js', import.meta.url), 'utf8');
  let moduleSpec;
  new Function('window', source)({ __ModuleLoader__: { load(spec) { moduleSpec = spec; } } });
  const rendering = { createElement() {}, useState(value) { return [value, () => {}]; }, useEffect() {}, useRef(value) { return { current: value }; }, useCallback(fn) { return fn; } };
  const { layoutGraph, TOPOLOGY_METRICS: M } = moduleSpec.factory(() => rendering).__test;
  const branch = (id, dependencies = [], extra = {}) => ({ id, title: id, dependencies, version: 'v', ...extra });
  const list = [
    branch('contract'),
    branch('consumer-a', [{ id: 'contract', ready: false }]),
    branch('consumer-b', [{ id: 'contract', ready: false }]),
    branch('join', [{ id: 'contract', ready: false }, { id: 'consumer-a', ready: false }, { id: 'consumer-b', ready: false }]),
    branch('independent'),
    branch('legacy-fork', [], { parentId: 'contract' }),
  ];
  const layout = layoutGraph(list, 2);
  assert.deepEqual(layout.layers.map((layer) => layer.length), [2, 3, 1], 'three parallel columns, not one vertical list');
  for (const id of ['contract', 'independent']) assert.equal(layout.layerOf.get(id), 0);
  for (const id of ['consumer-a', 'consumer-b', 'legacy-fork']) assert.equal(layout.layerOf.get(id), 1);
  assert.equal(layout.layerOf.get('join'), 2, 'a branch waits in the column after its furthest prerequisite');
  assert.deepEqual(new Set(layout.entries), new Set(['contract', 'independent']));
  assert.deepEqual(new Set(layout.terminals), new Set(['join', 'independent', 'legacy-fork']));
  assert.equal(layout.positions.get('consumer-a').x, layout.positions.get('consumer-b').x, 'branches at the same depth share one column');
  assert.equal(layout.positions.get('contract').x, layout.positions.get('independent').x);
  assert.ok(layout.positions.get('join').x - layout.positions.get('consumer-a').x === M.CARD_W + M.COL_GAP);
  for (const [id, position] of layout.positions) {
    for (const [otherId, other] of layout.positions) {
      if (id === otherId) continue;
      const overlapsX = Math.abs(position.x - other.x) < M.CARD_W;
      const overlapsY = Math.abs(position.cy - other.cy) < M.CARD_H;
      assert.equal(overlapsX && overlapsY, false, `cards ${id} and ${otherId} must not overlap`);
    }
  }
  const routes = new Map(layout.edges.map((edge) => [`${edge.kind}:${edge.from}→${edge.to}`, edge]));
  assert.equal(routes.get('dependency:contract→consumer-a').route, 'adjacent');
  assert.equal(routes.get('dependency:contract→join').suppressed, true, 'the direct edge is implied by other prerequisites');
  assert.equal(layoutGraph(list, 2, { showAllDependencies: true }).edges.find(edge => edge.kind === 'dependency' && edge.from === 'contract' && edge.to === 'join').route,
    'detour', 'a visible prerequisite that skips a column uses a below-card bus');
  assert.equal(routes.get('fork:contract→legacy-fork').kind, 'fork', 'parentId stays a lineage edge, never a functional prerequisite');
  assert.equal(routes.has('dependency:contract→legacy-fork'), false);
  assert.ok(layout.routeBottom > Math.max(...Array.from(layout.positions.values(), (item) => item.y + M.CARD_H)));
  assert.ok(layout.height >= layout.routeBottom, 'detour lanes are inside the graph height');
  const lanes = [...layout.edges.filter((edge) => edge.lane !== null).map((edge) => edge.lane), ...layout.deliveries.filter((item) => item.lane !== null).map((item) => item.lane)];
  assert.equal(new Set(lanes).size, lanes.length, 'detours and early deliveries never share a lane');
  const deliveryLanes = new Set(layout.deliveries.map((item) => item.lane).filter((value) => value !== null));
  assert.equal(layout.edges.some((edge) => edge.lane !== null && deliveryLanes.has(edge.lane)), false, 'dependency detours and quick delivery routes never share a lane');
  const moved = layoutGraph(list.map((item) => ({ ...item, title: `${item.title}（状态刷新）`, status: 'completed', progress: 100 })), 2);
  for (const [id, position] of layout.positions) assert.deepEqual(moved.positions.get(id), position, 'status/title polling does not move the graph');
});

test('Topology routing: simplify implied dependency lines without changing the graph', async () => {
  const source = await readFile(new URL('../client/client.js', import.meta.url), 'utf8');
  let spec;
  new Function('window', source)({ __ModuleLoader__: { load(value) { spec = value; } } });
  const rendering = { createElement() {}, useState(value) { return [value, () => {}]; }, useEffect() {}, useRef(value) { return { current: value }; }, useCallback(fn) { return fn; } };
  const { layoutGraph, dependencyEdgeMarkup } = spec.factory(() => rendering).__test;
  const branch = (id, ids = []) => ({ id, title: id, dependencies: ids.map(id => ({ id })) });
  const branches = [branch('a'), branch('b', ['a']), branch('c', ['a', 'b']), branch('d', ['a', 'b'])];
  const simple = layoutGraph(branches);
  const full = layoutGraph(branches, 0, { showAllDependencies: true });
  assert.equal(simple.edges.length, full.edges.length, 'scheduling edges are preserved');
  assert.equal(simple.edges.filter(e => e.suppressed).length, 2);
  assert.equal(dependencyEdgeMarkup(branches, simple).length, 3);
  assert.equal(dependencyEdgeMarkup(branches, full).length, 5);
  assert.notEqual(simple.edges.find(e => e.from === 'b' && e.to === 'c').fromOffset,
    simple.edges.find(e => e.from === 'b' && e.to === 'd').fromOffset);
  const cyclic = layoutGraph([branch('a', ['b']), branch('b', ['a'])]);
  assert.equal(cyclic.edges.filter(e => e.suppressed).length, 0, 'cycles remain visible');
});

test('Topology routing: hand-edited cycles stay visible and exception lanes avoid every node', async () => {
  const source = await readFile(new URL('../client/client.js', import.meta.url), 'utf8');
  let moduleSpec;
  new Function('window', source)({ __ModuleLoader__: { load(spec) { moduleSpec = spec; } } });
  const rendering = { createElement() {}, useState(value) { return [value, () => {}]; }, useEffect() {}, useRef(value) { return { current: value }; }, useCallback(fn) { return fn; } };
  const { layoutGraph, topologyEdgeRoute, TOPOLOGY_METRICS: M } = moduleSpec.factory(() => rendering).__test;
  const branch = (id, dependencies = []) => ({ id, title: id, dependencies, version: 'v' });
  const list = [branch('a', [{ id: 'b' }]), branch('b', [{ id: 'a' }]), branch('c', [{ id: 'a' }])];
  const layout = layoutGraph(list, 0);
  assert.equal(layout.positions.size, 3, 'Tarjan SCC folding never drops or recurses on a cycle');
  assert.equal(layout.layerOf.get('a'), layout.layerOf.get('b'));
  assert.ok(layout.layerOf.get('c') > layout.layerOf.get('a'));
  const loops = layout.edges.filter((edge) => edge.route === 'loop');
  assert.equal(loops.length, 2, 'the two reciprocal prerequisites remain visible as exception loops');
  assert.equal(new Set(loops.map((edge) => edge.lane)).size, 2);
  const contentBottom = Math.max(...Array.from(layout.positions.values(), (item) => item.y + M.CARD_H));
  for (const edge of layout.edges) {
    const geometry = topologyEdgeRoute(layout.positions.get(edge.from), layout.positions.get(edge.to), layout, edge.lane ?? 0);
    assert.equal(geometry.route, edge.route);
    assert.match(geometry.d, /^M /);
    if (edge.route === 'loop') {
      const laneY = layout.routeBottom + edge.lane * M.DETOUR_LANE_STEP;
      assert.ok(laneY > contentBottom, 'exception loop stays below the whole card band');
      assert.match(geometry.d, new RegExp(` ${laneY}`), 'the routed path reaches its own lane');
    }
  }
  const adjacent = layout.edges.find((edge) => edge.route === 'adjacent');
  const adjacentGeometry = topologyEdgeRoute(layout.positions.get(adjacent.from), layout.positions.get(adjacent.to), layout, 0);
  assert.match(adjacentGeometry.d, / C /, 'neighbouring layers use a smooth horizontal connector');
  assert.doesNotMatch(adjacentGeometry.d, / L /, 'neighbouring layers never take a detour');
});

test('Topology fit: auto-fit bounds zoom and keeps the whole graph centered when there is room', async () => {
  const source = await readFile(new URL('../client/client.js', import.meta.url), 'utf8');
  let moduleSpec;
  new Function('window', source)({ __ModuleLoader__: { load(spec) { moduleSpec = spec; } } });
  const rendering = { createElement() {}, useState(value) { return [value, () => {}]; }, useEffect() {}, useRef(value) { return { current: value }; }, useCallback(fn) { return fn; } };
  const { fitGraphView } = moduleSpec.factory(() => rendering).__test;
  const compact = fitGraphView({ width: 1200, height: 300 }, 400, 240);
  assert.equal(compact.zoom, 0.62, 'very wide graphs stop shrinking and remain pan-accessible');
  assert.equal(compact.clamped, true);
  assert.equal(compact.x, 16);
  assert.ok(compact.y >= 10);
  const large = fitGraphView({ width: 800, height: 400 }, 2000, 1200);
  assert.equal(large.zoom, 1.15, 'empty room does not blow the graph up indefinitely');
  assert.equal(large.clamped, false);
  assert.ok(large.x >= 8 && large.y >= 10);
  const regular = fitGraphView({ width: 800, height: 400 }, 900, 520);
  assert.equal(regular.clamped, false);
  assert.ok(regular.zoom > 0.62 && regular.zoom < 1.15);
  assert.ok(Math.abs((900 - 800 * regular.zoom) / 2 - regular.x) < 1e-9, 'horizontal centre when the graph fits');
});

test('Topology fit: the resize observer follows the stable panel host across innerHTML viewport replacement', async () => {
  const source = await readFile(new URL('../client/client.js', import.meta.url), 'utf8');
  let moduleSpec;
  new Function('window', source)({ __ModuleLoader__: { load(spec) { moduleSpec = spec; } } });
  const rendering = { createElement() {}, useState(value) { return [value, () => {}]; }, useEffect() {}, useRef(value) { return { current: value }; }, useCallback(fn) { return fn; } };
  const { bindGraphResize } = moduleSpec.factory(() => rendering).__test;
  let currentViewport = { generation: 1 };
  const host = { querySelector(selector) { assert.equal(selector, '[data-graph-viewport]'); return currentViewport; } };
  const seen = [];
  const observed = [];
  let disconnected = 0;
  let notify = null;
  class FakeResizeObserver {
    constructor(callback) { notify = callback; }
    observe(element) { observed.push(element); }
    disconnect() { disconnected += 1; }
  }
  const stop = bindGraphResize(host, () => seen.push(currentViewport.generation), FakeResizeObserver);
  assert.equal(observed[0], host, 'the observer stays on the persistent panel host');
  assert.deepEqual(seen, [1], 'binding fits once immediately');
  currentViewport = { generation: 2 };
  notify();
  assert.deepEqual(seen, [1, 2], 'a viewport replaced by polling is queried again when the panel resizes');
  stop();
  assert.equal(disconnected, 1);
  assert.equal(bindGraphResize(host, () => {}, null)(), undefined, 'no ResizeObserver environment degrades to a safe no-op cleanup');
});

test('Dependency delivery: legacy materialized dependants still synchronize merged prerequisite code before the first real launch', async () => {
  const root = await makeProject();
  let sharedSeenInB = null;
  const fake = createFakeSubagents(async (index, request) => {
    if (index === 0) {
      await mkdir(path.join(request.cwd, 'shared'), { recursive: true });
      await writeFile(path.join(request.cwd, 'shared', 'model.js'), 'export const sharedContract = "from-prerequisite";\n');
    } else if (index === 1) {
      sharedSeenInB = await readFile(path.join(request.cwd, 'shared', 'model.js'), 'utf8');
    }
  });
  const service = makeService(root, fake);
  try {
    await service.setGoal({ title: '依赖同步', objective: '依赖分支必须实际拿到已合并的前置交付物', plan: '前置分支先合并；其成果进入被依赖分支工作区后才启动 Agent' });
    const a = await service.createBranch({ title: '公共数据契约', goal: '新增 shared/model.js', branchName: 'feat/shared-contract' });
    const b = await service.createBranch({ title: '平台接入甲', goal: '使用公共数据契约', branchName: 'feat/platform-a' });
    const c = await service.createBranch({ title: '平台接入乙', goal: '同样使用公共数据契约', branchName: 'feat/platform-b' });
    const na = await service.addNode({ branchId: a.id, title: '定义公共数据', goal: '新增 shared/model.js', scope: ['shared/**'] });
    const nb = await service.addNode({ branchId: b.id, title: '接入平台甲', goal: '读取 shared/model.js', scope: ['src/a/**'] });
    const nc = await service.addNode({ branchId: c.id, title: '接入平台乙', goal: '读取 shared/model.js', scope: ['src/b/**'] });
    // Simulate worktrees created by a pre-lazy version. Existing projects with
    // materialized branches must keep the old explicit merge-sync safety path.
    const branchesFile = path.join(root, '.ai-roadmap', 'branches.json');
    await service._ensureRepository();
    await mkdir(path.join(root, '.ai-roadmap', 'worktrees'), { recursive: true });
    const baseline = await text(root, ['rev-parse', 'main']);
    const disk = JSON.parse(await readFile(branchesFile, 'utf8'));
    for (const branch of disk.branches) {
      await gitOk(root, ['worktree', 'add', '-b', branch.gitBranch, branch.plannedWorktreePath, baseline]);
      // The third fixture uses the real legacy shape: no `materialized` field.
      if (branch.title === '平台接入乙') delete branch.materialized;
      else branch.materialized = true;
      branch.worktreePath = branch.plannedWorktreePath;
      branch.baseSha = baseline;
      branch.materializedAt = new Date().toISOString();
    }
    b.worktreePath = b.plannedWorktreePath;
    c.worktreePath = c.plannedWorktreePath;
    for (const id of [b.id, c.id]) disk.branches.find((item) => item.id === id).dependsOnBranchIds = [a.id];
    const bBefore = await text(b.worktreePath, ['rev-parse', 'HEAD']);
    const cBefore = await text(c.worktreePath, ['rev-parse', 'HEAD']);
    await writeFile(branchesFile, JSON.stringify(disk, null, 2));

    await assert.rejects(() => service.dispatchNode({ branchId: b.id, nodeId: nb.id, parent: PARENT }), /前置分支尚未验收并合入/);
    assert.equal(fake.calls.length, 0, 'unmet dependency blocks before any executor is started');
    const queuedWhileBlocked = await service.postBranchMessage({ branchId: b.id, nodeId: nb.id, text: '前置完成后请使用它', parent: PARENT });
    assert.equal(queuedWhileBlocked.delivered, false);
    assert.equal(queuedWhileBlocked.delivery, 'queued');
    assert.match(queuedWhileBlocked.message.meta.deliveryError, /前置分支尚未验收并合入/);
    assert.equal(fake.calls.length, 0, 'drawer/main message cannot bypass the dependency gate');
    await assert.rejects(() => service.coldRestart({ branchId: b.id, nodeId: nb.id, parent: PARENT, note: '前置未完成时尝试冷重启' }), /前置分支尚未验收并合入/);
    assert.equal(fake.calls.length, 0, 'cold restart cannot bypass the dependency gate');
    await service.dispatchNode({ branchId: a.id, nodeId: na.id, parent: PARENT });
    fake.finish(0);
    await waitFor(async () => (await nodeOf(service, a.id, na.id)).node.status === 'review', 'prerequisite review');
    await service.approveNode({ branchId: a.id, nodeId: na.id });
    const preview = await service.previewMerge({ branchId: a.id });
    assert.equal(preview.status, 'ready');
    const merged = await service.confirmMerge({ branchId: a.id, requestId: preview.id });
    assert.ok(merged.mergedSha);
    assert.equal(await refExists(b.worktreePath, merged.mergedSha), true);
    assert.equal(await text(b.worktreePath, ['rev-parse', 'HEAD']), bBefore, 'merge of prerequisite never mutates dependant before it starts');
    assert.equal(await exists(path.join(b.worktreePath, 'shared', 'model.js')), false, 'old baseline lacks prerequisite file before synchronization');

    // Read-only checks must stay available while still waiting for a launch.
    const whileWaiting = await service.getState();
    assert.equal(whileWaiting.branches.find((item) => item.id === b.id).nodes[0].status, 'pending');
    assert.equal(whileWaiting.branches.find((item) => item.id === b.id).dependencies[0].ready, true);
    assert.equal(fake.calls.length, 1);

    const started = await service.dispatchNode({ branchId: b.id, nodeId: nb.id, parent: PARENT });
    assert.equal(started.status, 'running');
    assert.equal(fake.calls.length, 2);
    assert.equal(fake.calls[1].cwd, b.worktreePath);
    assert.match(sharedSeenInB, /from-prerequisite/);
    assert.match(await text(b.worktreePath, ['show', 'HEAD:shared/model.js']), /from-prerequisite/);
    const bHead = await text(b.worktreePath, ['rev-parse', 'HEAD']);
    assert.notEqual(bHead, bBefore);
    const parents = (await text(b.worktreePath, ['rev-list', '--parents', '-n', '1', 'HEAD'])).split(/\s+/);
    assert.equal(parents.length, 3, 'synchronization is a normal two-parent integration commit');
    assert.equal((await git(b.worktreePath, ['merge-base', '--is-ancestor', bBefore, bHead])).ok, true, 'old branch commits retained');
    assert.equal((await git(b.worktreePath, ['merge-base', '--is-ancestor', merged.mergedSha, bHead])).ok, true);
    assert.equal(await text(b.worktreePath, ['status', '--porcelain']), '');
    const afterB = await service.getState();
    const stateB = afterB.branches.find((item) => item.id === b.id);
    assert.equal(stateB.dependencies[0].synchronized, true);
    assert.equal(stateB.dependencies[0].syncCommit, bHead);
    const logB = JSON.parse(await readFile(path.join(root, '.ai-roadmap', 'sessions', `${b.id}.json`), 'utf8')).events;
    assert.ok(logB.some((event) => event.type === 'dependency_synced' && event.meta.dependencyId === a.id && event.meta.mergeCommit === bHead));
    assert.equal(await text(c.worktreePath, ['rev-parse', 'HEAD']), cBefore, 'syncing B does not alter C');

    // Untracked or modified files in the dependant cannot be swept away to make
    // room for the prerequisite: the launch is stopped before subagent startup.
    const scratch = path.join(c.worktreePath, 'scratch.txt');
    await writeFile(scratch, 'uncommitted work must survive\n');
    await assert.rejects(() => service.dispatchNode({ branchId: c.id, nodeId: nc.id, parent: PARENT }), (error) => error.code === 'DEPENDENCY_SYNC_BLOCKED' && /未提交|未跟踪/.test(error.message));
    assert.equal(fake.calls.length, 2);
    assert.equal(await readFile(scratch, 'utf8'), 'uncommitted work must survive\n');
    assert.equal(await exists(path.join(c.worktreePath, 'shared', 'model.js')), false);
    assert.equal(await text(c.worktreePath, ['rev-parse', 'HEAD']), cBefore);
    await rm(scratch);

    // The same prerequisite cannot be merged cleanly over a conflicting local
    // implementation. Stop without starting an Agent and preserve C's commit.
    await mkdir(path.join(c.worktreePath, 'shared'), { recursive: true });
    await writeFile(path.join(c.worktreePath, 'shared', 'model.js'), 'export const sharedContract = "our differing implementation";\n');
    await gitOk(c.worktreePath, ['add', 'shared/model.js']);
    await gitOk(c.worktreePath, ['commit', '--no-verify', '-m', 'test: conflicting local implementation']);
    const cConflictHead = await text(c.worktreePath, ['rev-parse', 'HEAD']);
    await assert.rejects(() => service.dispatchNode({ branchId: c.id, nodeId: nc.id, parent: PARENT }), (error) => error.code === 'DEPENDENCY_SYNC_CONFLICT' && error.details?.files?.includes('shared/model.js'));
    assert.equal(fake.calls.length, 2, 'conflicting sync must not start an executor');
    assert.equal(await text(c.worktreePath, ['rev-parse', 'HEAD']), cConflictHead);
    assert.match(await readFile(path.join(c.worktreePath, 'shared', 'model.js'), 'utf8'), /our differing implementation/);
    assert.equal(await exists(path.join(c.worktreePath, '.git', 'MERGE_HEAD')), false, 'no half-finished merge is left behind');
    assert.equal((await nodeOf(service, c.id, nc.id)).node.status, 'pending');
    assert.equal((await service.getState()).branches.find((item) => item.id === c.id).dependencies[0].synchronized, false);
  } finally { await cleanup(root); }
});

test('Dependency gate: auto_retry propagates a prerequisite block instead of swallowing launch failure', async () => {
  const root = await makeProject();
  const fake = createFakeSubagents(async (index, request) => {
    if (index === 0) await writeFile(path.join(request.cwd, 'outside.txt'), 'out of scope on purpose\n');
  });
  const service = makeService(root, fake);
  try {
    await service.setGoal({ title: '自动重试依赖守卫', objective: '重试也不得绕过前置依赖', plan: 'auto_retry' });
    const prerequisite = await service.createBranch({ title: '前置契约', goal: '未来提供 shared/model.js', branchName: 'feat/dependency-gate-shared' });
    const consumer = await service.createBranch({ title: '依赖方', goal: '依赖前置契约', branchName: 'feat/dependency-gate-consumer' });
    const pn = await service.addNode({ branchId: prerequisite.id, title: '尚未开始的前置', goal: '提供共享契约', scope: ['shared/**'] });
    const cn = await service.addNode({ branchId: consumer.id, title: '消费前置', goal: '只修改 src/**', scope: ['src/**'] });
    await service.dispatchNode({ branchId: consumer.id, nodeId: cn.id, parent: PARENT });
    fake.finish(0);
    await waitFor(async () => (await nodeOf(service, consumer.id, cn.id)).node.status === 'review', 'deviating run enters review');
    const branchesFile = path.join(root, '.ai-roadmap', 'branches.json');
    const disk = JSON.parse(await readFile(branchesFile, 'utf8'));
    disk.branches.find((branch) => branch.id === consumer.id).dependsOnBranchIds = [prerequisite.id];
    await writeFile(branchesFile, JSON.stringify(disk, null, 2));
    await assert.rejects(() => service.auditNode({ branchId: consumer.id, nodeId: cn.id, parent: PARENT, mode: 'auto_retry', maxRetries: 2 }), (error) => error.code === 'DEPENDENCY_NOT_READY' && /前置分支尚未验收并合入/.test(error.message));
    assert.equal(fake.calls.length, 1, 'auto retry must not start another executor while a prerequisite is incomplete');
    assert.equal((await nodeOf(service, consumer.id, cn.id)).node.status, 'review');
    assert.equal((await nodeOf(service, prerequisite.id, pn.id)).node.status, 'pending');
  } finally { await cleanup(root); }
});

test('Dependency gate: cold restart, requested revision and next stage reject before consuming their durable handoff', async () => {
  const root = await makeProject();
  const fake = createFakeSubagents(async (index, request) => {
    if (index === 0) await writeFile(path.join(request.cwd, 'src', 'work.js'), 'export const work = 1;\n');
  });
  const service = makeService(root, fake);
  try {
    await service.setGoal({ title: '阶段入口依赖守卫', objective: '破坏性交接之前先检查前置依赖', plan: '检查后不消费汇报、不轮转会话' });
    const prerequisite = await service.createBranch({ title: '尚未交付的前置', goal: '未来提供共享契约', branchName: 'feat/gate-before-handoff-shared' });
    const consumer = await service.createBranch({ title: '阶段入口消费者', goal: '只修改 src/**', branchName: 'feat/gate-before-handoff-consumer' });
    const pn = await service.addNode({ branchId: prerequisite.id, title: '尚未开始的前置', goal: '提供共享契约', scope: ['shared/**'] });
    const cn = await service.addNode({ branchId: consumer.id, title: '已交付待确认', goal: '在 src/work.js 实现功能', scope: ['src/**'] });
    await service.dispatchNode({ branchId: consumer.id, nodeId: cn.id, parent: PARENT });
    fake.finish(0);
    await waitFor(async () => (await nodeOf(service, consumer.id, cn.id)).node.status === 'review', 'consumer review');

    const branchesFile = path.join(root, '.ai-roadmap', 'branches.json');
    const disk = JSON.parse(await readFile(branchesFile, 'utf8'));
    const branch = disk.branches.find((item) => item.id === consumer.id);
    const node = branch.nodes.find((item) => item.id === cn.id);
    const runId = node.run.runId;
    branch.dependsOnBranchIds = [prerequisite.id];
    branch.nextStage = {
      id: 'stage-guard', title: '继续界面完善', goal: '保留此已提出的下一阶段', prompt: '继续完善 src/**',
      originalPrompt: '继续完善 src/**', status: 'proposed', sourceRunId: runId, sourceNodeId: cn.id,
      scope: ['src/**'], requiresConfirmation: true,
    };
    branch.stageReports = [{
      id: 'report-guard', branchId: consumer.id, nodeId: cn.id, runId, stagePromptReport: true,
      handledAt: null, readAt: null,
    }];
    await writeFile(branchesFile, JSON.stringify(disk, null, 2));
    const sessionFile = path.join(root, '.ai-roadmap', 'sessions', `${consumer.id}.json`);
    const sessionBefore = await readFile(sessionFile, 'utf8');
    const nodesBefore = branch.nodes.length;
    const runSeqBefore = node.runSeq;

    await assert.rejects(
      () => service.coldRestart({ branchId: consumer.id, nodeId: cn.id, parent: PARENT, note: '不应轮转会话' }),
      (error) => error.code === 'DEPENDENCY_NOT_READY' && /前置分支尚未验收并合入/.test(error.message),
    );
    assert.equal(await readFile(sessionFile, 'utf8'), sessionBefore, 'blocked cold restart does not rotate or archive the live session');

    await assert.rejects(
      () => service.requestStageRevision({
        projectId: root, branchId: consumer.id, nodeId: cn.id, runId, reportId: 'report-guard',
        stageId: 'stage-guard', text: '请修正交付问题', confirm: true, parent: PARENT,
      }),
      (error) => error.code === 'DEPENDENCY_NOT_READY',
    );
    let after = await service.getState();
    let stateBranch = after.branches.find((item) => item.id === consumer.id);
    assert.equal(stateBranch.stageReports.find((item) => item.id === 'report-guard').handledAt, null, 'blocked revision keeps the report actionable');
    assert.equal(stateBranch.pendingRevision, undefined, 'blocked revision does not leave a fake pending run');
    assert.equal(stateBranch.nextStage.id, 'stage-guard');

    await assert.rejects(
      () => service.continueStage({ branchId: consumer.id, stageId: 'stage-guard', confirm: true, parent: PARENT }),
      (error) => error.code === 'DEPENDENCY_NOT_READY',
    );
    after = await service.getState();
    stateBranch = after.branches.find((item) => item.id === consumer.id);
    assert.equal(stateBranch.nodes.length, nodesBefore, 'blocked next stage does not add a node');
    assert.equal(stateBranch.nodes.find((item) => item.id === cn.id).runSeq, runSeqBefore);
    assert.equal(stateBranch.nextStage.id, 'stage-guard', 'blocked next stage remains pending user confirmation');
    assert.equal(stateBranch.stageReports.find((item) => item.id === 'report-guard').handledAt, null);
    assert.equal(fake.calls.length, 1, 'none of the blocked entry points starts an executor');
    assert.equal((await nodeOf(service, prerequisite.id, pn.id)).node.status, 'pending');
  } finally { await cleanup(root); }
});

function mountRoadmapHttpPlugin(root, registryFile, services = {}, registered = {}) {
  let route = null;
  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    tools: { register(definition) { registered[definition.name] = definition; return definition; } },
    on(name, handler) { if (name === 'agent/pre-step') registered.preStep = handler; },
    get(key) { return services[key] ?? (key === 'sessions' ? { get: id => /^session-/.test(id) && id !== 'session-missing' ? {id} : undefined } : undefined); },
    inject(deps, callback) {
      if (!deps.includes('webServer')) return;
      callback({
        effect(run) { return run(); },
        webServer: {
          register(spec) { route = spec; return () => {}; },
        },
      });
    },
  };
  applyRoadmap(ctx, { root, registryFile });
  assert.ok(route, 'index.js should register its HTTP prefix with the web server');
  assert.equal(route.auth, 'required');
  assert.equal(route.path, '/ai-roadmap-api');
  return route;
}

async function requestRoadmapRoute(route, method, suffix, body = undefined, peer = {principal:{kind:'owner'}}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = `${route.path}${suffix}`;
  req.headers = body === undefined ? {} : { 'content-type': 'application/json' };
  const response = new Promise((resolve, reject) => {
    const res = {
      headersSent: false, writableEnded: false, status: 0, headers: {},
      writeHead(status, headers) { this.status = status; this.headers = headers || {}; this.headersSent = true; },
      end(raw) {
        this.writableEnded = true;
        try { resolve({ status: this.status, body: JSON.parse(raw) }); } catch (error) { reject(error); }
      },
    };
    Promise.resolve(route.handler(req, res, peer)).catch(reject);
    queueMicrotask(() => {
      if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)));
      req.emit('end');
    });
  });
  return response;
}

test('Project browsing helpers: explicit roots stay in state reads and only association RPCs can bypass the write guard', () => {
  assert.equal(needsCrossProjectConfirmation('setGoal', {}), true);
  assert.equal(needsCrossProjectConfirmation('generateAutoPlan', {}), true);
  assert.equal(needsCrossProjectConfirmation('createBranch', {}), true);
  assert.equal(needsCrossProjectConfirmation('selectProject', {}), false, 'legacy selector endpoint is browse-only');
  assert.equal(needsCrossProjectConfirmation('bindConversation', {}), false, 'an explicit association is allowed to change the binding');
  assert.equal(needsCrossProjectConfirmation('setController', {}), false);
  assert.equal(needsCrossProjectConfirmation('initializeProject', { bindCurrent: true }), false, 'composer creation explicitly asks to bind');
  assert.equal(needsCrossProjectConfirmation('initializeProject', {}), true, 'roadmap initialization is not an implicit binding operation');
});

test('Project browsing: explicit state reads and browse-only switching never rebind a dialogue, alter a project controller, or write the bound project', async () => {
  const rootA = await makeProject();
  const rootB = await makeProject();
  const rootC = await makeProject();
  const registryFile = path.join(rootA, '.ai-roadmap-test-registry.json');
  try {
    const route = mountRoadmapHttpPlugin(rootA, registryFile);
    const call = (method, suffix, body) => requestRoadmapRoute(route, method, suffix, body);
    const rpc = (sessionId, projectRoot, action, input = {}, extra = {}) => call('POST', '/rpc', {
      action, input, ...(sessionId ? { sessionId } : {}), ...(projectRoot ? { projectRoot } : {}), ...extra,
    });
    const initialize = async (root, title) => {
      const result = await rpc(null, root, 'initializeProject', { title, objective: `${title} objective`, plan: `${title} plan` });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      return result.body.data;
    };
    assert.equal((await initialize(rootA, 'Alpha')).goal.title, 'Alpha');
    assert.equal((await initialize(rootB, 'Beta')).goal.title, 'Beta');
    assert.equal((await initialize(rootC, 'Gamma')).goal.title, 'Gamma');

    let result = await rpc('session-a', rootA, 'bindConversation', { targetSessionId: 'session-a', title: 'Alpha 对话' });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    result = await rpc('session-a', rootA, 'setController', { sessionId: 'session-a', title: 'Alpha 主对话' });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    result = await rpc('session-b', rootB, 'bindConversation', { targetSessionId: 'session-b', title: 'Beta 主对话' });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    result = await rpc('session-b', rootB, 'setController', { sessionId: 'session-b', title: 'Beta 主对话' });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    result = await rpc('session-c', rootC, 'bindConversation', { targetSessionId: 'session-c', title: 'Gamma 主对话' });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    result = await rpc('session-c', rootC, 'setController', { sessionId: 'session-c', title: 'Gamma 主对话' });
    assert.equal(result.status, 200, JSON.stringify(result.body));

    const workspaceAFile = path.join(rootA, '.ai-roadmap', 'workspace.json');
    const workspaceBFile = path.join(rootB, '.ai-roadmap', 'workspace.json');
    const workspaceCFile = path.join(rootC, '.ai-roadmap', 'workspace.json');
    const workspaceABefore = await readFile(workspaceAFile, 'utf8');
    const workspaceBBefore = await readFile(workspaceBFile, 'utf8');
    const workspaceCBefore = await readFile(workspaceCFile, 'utf8');

    const stateA = await call('GET', '/state?sessionId=session-a');
    assert.equal(stateA.status, 200, JSON.stringify(stateA.body));
    assert.equal(stateA.body.data.root, rootA);
    assert.equal(stateA.body.data.goal.title, 'Alpha');
    assert.equal(stateA.body.data.controller.sessionId, 'session-a');

    const stateB = await call('GET', `/state?sessionId=session-a&projectRoot=${encodeURIComponent(rootB)}`);
    assert.equal(stateB.status, 200, JSON.stringify(stateB.body));
    assert.equal(stateB.body.data.root, rootB, 'state GET honours the explicit browsing project');
    assert.equal(stateB.body.data.goal.title, 'Beta');
    assert.equal(stateB.body.data.bindingSource, 'explicit-readonly');
    assert.equal(stateB.body.data.boundRoot, rootA, 'the response reports the unchanged conversation binding');
    assert.equal(stateB.body.data.sessionBound, true);
    assert.equal(stateB.body.data.controller.sessionId, 'session-b');
    const projectRoots = stateB.body.data.projects.map((project) => project.root);
    for (const root of [rootA, rootB, rootC]) assert.ok(projectRoots.includes(root), `project picker contains ${root}`);

    const stateC = await call('GET', `/state?sessionId=session-a&projectRoot=${encodeURIComponent(rootC)}`);
    assert.equal(stateC.status, 200, JSON.stringify(stateC.body));
    assert.equal(stateC.body.data.root, rootC);
    assert.equal(stateC.body.data.goal.title, 'Gamma');
    assert.equal(stateC.body.data.boundRoot, rootA);
    assert.equal(stateC.body.data.bindingSource, 'explicit-readonly');
    assert.equal(stateC.body.data.controller.sessionId, 'session-c');

    result = await rpc('session-a', rootC, 'selectProject', { root: rootC, title: '不能偷偷改绑定' });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.data.root, rootC);
    assert.equal(await readFile(workspaceAFile, 'utf8'), workspaceABefore, 'browse switching left the dialogue binding and project controller byte-for-byte unchanged');
    assert.equal(await readFile(workspaceBFile, 'utf8'), workspaceBBefore, 'browse switching did not change another project controller or its conversations');
    assert.equal(await readFile(workspaceCFile, 'utf8'), workspaceCBefore, 'browse switching did not change the final project controller or its conversations');

    result = await rpc('session-a', rootB, 'setGoal', { title: '篡改 Beta', objective: '不应直接写入', plan: '' });
    assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.equal(result.body.error.code, 'CROSS_PROJECT_CONFIRMATION');
    const stillB = await call('GET', `/state?sessionId=session-a&projectRoot=${encodeURIComponent(rootB)}`);
    assert.equal(stillB.body.data.goal.title, 'Beta', 'an unconfirmed cross-project write did not change the browsed project');

    result = await rpc('session-a', rootB, 'setGoal', { confirmEdit:true,expectedUpdatedAt:stillB.body.data.goal.updatedAt,title: 'Beta 已确认更新', objective: '用户确认仅写浏览项目', plan: '' }, { confirmCrossProject: true });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const updatedB = await call('GET', `/state?sessionId=session-a&projectRoot=${encodeURIComponent(rootB)}`);
    assert.equal(updatedB.body.data.goal.title, 'Beta 已确认更新');
    assert.equal(updatedB.body.data.controller.sessionId, 'session-b');
    const afterWriteA = await call('GET', '/state?sessionId=session-a');
    assert.equal(afterWriteA.body.data.root, rootA, 'a confirmed browse-project write still did not rebind the conversation or switch the selected project');
    assert.equal(afterWriteA.body.data.goal.title, 'Alpha');
    assert.equal(await readFile(workspaceAFile, 'utf8'), workspaceABefore, 'the confirmed write did not touch the dialogue-bound project or its controller');
    assert.equal(await readFile(workspaceBFile, 'utf8'), workspaceBBefore, 'the confirmed write did not touch the browsed project controller');

    result = await rpc('session-a', rootB, 'bindConversation', { targetSessionId: 'session-a', title: '明确改绑' });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const explicitlyRebound = await call('GET', '/state?sessionId=session-a');
    assert.equal(explicitlyRebound.body.data.root, rootB, 'only the explicit bindConversation operation changes the dialogue binding');
    assert.equal(explicitlyRebound.body.data.bindingSource, 'session');
  } finally {
    await cleanup(rootA);
    await cleanup(rootB);
    await cleanup(rootC);
  }
});

test('Conversation association: unbound browsing is read-only, explicit bind/unbind survives reload, and roadmap data is preserved', async () => {
  const rootA = await makeProject();
  const rootB = await makeProject();
  const rootC = await makeProject();
  const rootNew = await makeProject();
  const registryFile = path.join(rootA, '.ai-roadmap-test-connection-registry.json');
  try {
    const hooks = {};
    let route = mountRoadmapHttpPlugin(rootA, registryFile, {}, hooks);
    let messages = [];
    const context = async () => {
      const decision = await hooks.preStep({ agent: { id: 'session-new' } }, async () => ({ kind: 'accept', messages }));
      messages = decision.messages;
      return messages.at(-1).content[0].text;
    };
    let call = (method, suffix, body) => requestRoadmapRoute(route, method, suffix, body);
    let rpc = (sessionId, projectRoot, action, input = {}) => call('POST', '/rpc', {
      action, input, ...(sessionId ? { sessionId } : {}), ...(projectRoot ? { projectRoot } : {}),
    });
    for (const [root, title] of [[rootA, 'Alpha'], [rootB, 'Beta'], [rootC, 'Gamma']]) {
      const initialized = await rpc(null, root, 'initializeProject', { title, objective: '', plan: '' });
      assert.equal(initialized.status, 200, JSON.stringify(initialized.body));
    }
    const files = {
      goalA: path.join(rootA, '.ai-roadmap', 'goal.json'),
      branchesA: path.join(rootA, '.ai-roadmap', 'branches.json'),
      workspaceA: path.join(rootA, '.ai-roadmap', 'workspace.json'),
      goalB: path.join(rootB, '.ai-roadmap', 'goal.json'),
      branchesB: path.join(rootB, '.ai-roadmap', 'branches.json'),
      workspaceB: path.join(rootB, '.ai-roadmap', 'workspace.json'),
    };
    const before = Object.fromEntries(await Promise.all(Object.entries(files).map(async ([name, file]) => [name, await readFile(file, 'utf8')])));
    const unchangedProjectData = async () => {
      for (const name of ['goalA', 'branchesA', 'goalB', 'branchesB']) {
        assert.equal(await readFile(files[name], 'utf8'), before[name], `${name} must stay byte-for-byte unchanged`);
      }
    };

    let state = await call('GET', '/state?sessionId=session-new');
    assert.equal(state.status, 200, JSON.stringify(state.body));
    assert.equal(state.body.data.unbound, true);
    assert.equal(state.body.data.root, null);
    assert.equal(state.body.data.initialized, false);
    assert.equal(state.body.data.goal, null);
    assert.deepEqual(state.body.data.branches, []);
    assert.equal(state.body.data.sessionBound, false);
    assert.equal(state.body.data.bindingSource, 'unbound');
    assert.match(await context(), /暂不关联项目/);
    assert.ok(state.body.data.projects.length >= 3, 'the association picker can list projects without attaching one');
    assert.ok(state.body.data.projects.every((project) => !('goal' in project) && !('branchCount' in project) && !('progress' in project) && !('binding' in project)),
      'unbound project metadata contains no goal, branch, progress, or binding data');

    state = await call('GET', `/state?sessionId=session-new&workspaceRoot=${encodeURIComponent(rootA)}`);
    assert.equal(state.status, 200, JSON.stringify(state.body));
    assert.equal(state.body.data.unbound, true, 'the working directory alone never binds the session');
    assert.equal(state.body.data.root, null);
    assert.equal(state.body.data.goal, null);

    state = await call('GET', `/state?sessionId=session-new&projectRoot=${encodeURIComponent(rootB)}`);
    assert.equal(state.status, 200, JSON.stringify(state.body));
    assert.equal(state.body.data.root, rootB);
    assert.equal(state.body.data.goal.title, 'Beta', 'an explicit browse can show that one project readonly');
    assert.equal(state.body.data.sessionBound, false);
    assert.equal(state.body.data.boundRoot, null);
    assert.equal(state.body.data.bindingSource, 'explicit-readonly');
    assert.ok(state.body.data.projects.every((project) => !('goal' in project) && !('branchCount' in project) && !('progress' in project) && !('binding' in project)),
      'browsing one project does not inject any project summaries into the picker');

    let result = await rpc('session-new', rootB, 'selectProject', { root: rootB, title: '只读切换' });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.data.root, rootB);
    result = await rpc('session-new', rootB, 'setGoal', { title: '不应写入', objective: '未绑定无写权限', plan: '' });
    assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.match(result.body.error.message, /暂不关联项目/);
    result = await rpc('session-new', rootB, 'generateAutoPlan', { includeRepo: true });
    assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.match(result.body.error.message, /暂不关联项目/);
    for (const name of ['goalA', 'branchesA', 'goalB', 'branchesB', 'workspaceA', 'workspaceB']) {
      assert.equal(await readFile(files[name], 'utf8'), before[name], `${name} is untouched by unbound browsing and blocked writes`);
    }
    state = await call('GET', '/state?sessionId=session-new');
    assert.equal(state.body.data.unbound, true, 'browse-only RPCs never bind the conversation');
    assert.equal(state.body.data.root, null);

    result = await rpc('session-new', rootB, 'bindConversation', { targetSessionId: 'session-new', title: 'Beta 对话' });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    state = await call('GET', '/state?sessionId=session-new');
    assert.equal(state.body.data.root, rootB);
    assert.equal(state.body.data.goal.title, 'Beta');
    assert.equal(state.body.data.boundRoot, rootB);
    assert.equal(state.body.data.sessionBound, true);
    assert.equal(state.body.data.bindingSource, 'session');
    assert.equal(state.body.data.unbound, undefined);
    assert.match(await context(), /Beta/);
    assert.doesNotMatch(await context(), /Alpha/);

    state = await call('GET', `/state?sessionId=session-new&projectRoot=${encodeURIComponent(rootA)}`);
    assert.equal(state.status, 200, JSON.stringify(state.body));
    assert.equal(state.body.data.root, rootA);
    assert.equal(state.body.data.goal.title, 'Alpha');
    assert.equal(state.body.data.sessionBound, true);
    assert.equal(state.body.data.boundRoot, rootB, 'browsing another project does not change the bound session');
    assert.equal(state.body.data.bindingSource, 'explicit-readonly');
    assert.match(await context(), /Beta/);
    state = await call('GET', '/state?sessionId=session-new');
    assert.equal(state.body.data.root, rootB, 'the next unqualified read is still the explicitly bound project');

    result = await rpc('session-new', rootA, 'bindConversation', { targetSessionId: 'session-new', title: 'Alpha 对话' });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    state = await call('GET', '/state?sessionId=session-new');
    assert.equal(state.body.data.root, rootA, 'only an explicit association call switches the bound project');
    assert.equal(state.body.data.goal.title, 'Alpha');
    assert.match(await context(), /Alpha/);

    result = await rpc('session-new', rootA, 'unbindConversation', { targetSessionId: 'session-new' });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.match(await context(), /暂不关联项目/);
    assert.doesNotMatch(await context(), /Alpha|Beta/);
    state = await call('GET', '/state?sessionId=session-new');
    assert.equal(state.body.data.unbound, true);
    assert.equal(state.body.data.root, null);
    assert.equal(state.body.data.goal, null);
    assert.deepEqual(state.body.data.branches, []);
    assert.equal(state.body.data.sessionBound, false);
    await unchangedProjectData();
    state = await call('GET', `/state?sessionId=session-new&projectRoot=${encodeURIComponent(rootB)}`);
    assert.equal(state.body.data.root, rootB, 'after unbinding the roadmap is still readable as an explicit browse');
    assert.equal(state.body.data.sessionBound, false);
    assert.equal(state.body.data.bindingSource, 'explicit-readonly');
    await unchangedProjectData();

    // A fresh apply() is the same in-process restart boundary as a DSH reload:
    // it creates a new registry/service closure reading the persisted files.
    result = await rpc('session-new', rootA, 'bindConversation', { targetSessionId: 'session-new', title: 'Alpha 对话' });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    route = mountRoadmapHttpPlugin(rootA, registryFile);
    call = (method, suffix, body) => requestRoadmapRoute(route, method, suffix, body);
    rpc = (sessionId, projectRoot, action, input = {}) => call('POST', '/rpc', {
      action, input, ...(sessionId ? { sessionId } : {}), ...(projectRoot ? { projectRoot } : {}),
    });
    state = await call('GET', '/state?sessionId=session-new');
    assert.equal(state.body.data.root, rootA, 'the explicit association survives plugin reload');
    assert.equal(state.body.data.sessionBound, true);
    assert.equal(state.body.data.goal.title, 'Alpha');
    state = await call('GET', `/state?sessionId=session-new&projectRoot=${encodeURIComponent(rootB)}`);
    assert.equal(state.body.data.root, rootB);
    assert.equal(state.body.data.boundRoot, rootA);
    assert.equal(state.body.data.bindingSource, 'explicit-readonly');

    result = await rpc('session-new', rootA, 'unbindConversation', { targetSessionId: 'session-new' });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    route = mountRoadmapHttpPlugin(rootA, registryFile);
    call = (method, suffix, body) => requestRoadmapRoute(route, method, suffix, body);
    rpc = (sessionId, projectRoot, action, input = {}) => call('POST', '/rpc', {
      action, input, ...(sessionId ? { sessionId } : {}), ...(projectRoot ? { projectRoot } : {}),
    });
    state = await call('GET', '/state?sessionId=session-new');
    assert.equal(state.body.data.unbound, true, 'an unbound conversation stays unbound after reload');
    assert.equal(state.body.data.root, null);
    await unchangedProjectData();

    result = await rpc('session-new', rootNew, 'initializeProject', { title: 'Delta', objective: '', plan: '', bindCurrent: true });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.data.goal.title, 'Delta');
    state = await call('GET', '/state?sessionId=session-new');
    assert.equal(state.body.data.root, rootNew, 'an explicitly requested and bound new project is allowed from unbound');
    assert.equal(state.body.data.sessionBound, true);
    assert.equal(state.body.data.goal.title, 'Delta');
  } finally {
    await cleanup(rootA);
    await cleanup(rootB);
    await cleanup(rootC);
    await cleanup(rootNew);
  }
});

test('Project browsing: the state gate and persisted browse root expose no stale switch result and no write to the conversation binding', async () => {
  const source = await readFile(new URL('../client/client.js', import.meta.url), 'utf8');
  const storage = new Map();
  let moduleSpec;
  const windowStub = {
    localStorage: {
      getItem(key) { return storage.get(key) ?? null; },
      setItem(key, value) { storage.set(key, String(value)); },
    },
    __ModuleLoader__: { load(spec) { moduleSpec = spec; } },
  };
  new Function('window', source)(windowStub);
  const rendering = {
    createElement() {}, useState(value) { return [value, () => {}]; }, useEffect() {}, useRef(value) { return { current: value }; },
    useCallback(fn) { return fn; },
  };
  const { BROWSE_UI_RESET, createRoadmapStateGate, bindRoadmapDomChange, roadmapStatePath, readStoredBrowseRoot, rememberBrowseRoot } = moduleSpec.factory(() => rendering).__test;
  let domChangeHandler = null;
  let domChangeRemoved = null;
  const domRoot = {
    addEventListener(type, handler) { assert.equal(type, 'change'); domChangeHandler = handler; },
    removeEventListener(type, handler) { assert.equal(type, 'change'); domChangeRemoved = handler; },
  };
  const offDomChange = bindRoadmapDomChange(domRoot, () => {});
  assert.equal(typeof domChangeHandler, 'function', 'the raw project selector is listened to with a native change listener');
  offDomChange();
  assert.equal(domChangeRemoved, domChangeHandler, 'the native listener is removed on cleanup');
  assert.match(source, /bindRoadmapDomChange\(root, handleChange\)/, 'RoadmapPanel delegates the project selector through the native listener');
  assert.doesNotMatch(source, /onChange: handleChange/, 'the innerHTML selector must not rely on React synthetic onChange');
  assert.equal(readStoredBrowseRoot(), null);
  rememberBrowseRoot('C:\\roadmaps\\B');
  assert.equal(readStoredBrowseRoot(), 'C:\\roadmaps\\B');
  rememberBrowseRoot('C:\\roadmaps\\C');
  assert.equal(readStoredBrowseRoot(), 'C:\\roadmaps\\C', 'the last explicitly browsed project survives a client reload');
  const stateUrl = new URL(roadmapStatePath('C:\\roadmaps\\C', 'session-a'), 'http://127.0.0.1');
  assert.equal(stateUrl.pathname, '/state');
  assert.equal(stateUrl.searchParams.get('projectRoot'), 'C:\\roadmaps\\C');
  assert.equal(stateUrl.searchParams.get('sessionId'), 'session-a');
  assert.equal('confirmCrossProject' in BROWSE_UI_RESET, false);
  assert.equal(BROWSE_UI_RESET.dialog, null);
  assert.equal(BROWSE_UI_RESET.drawerId, null);
  assert.deepEqual(BROWSE_UI_RESET.autoPlanHidden, []);

  const gate = createRoadmapStateGate();
  const first = deferred();
  const second = deferred();
  const third = deferred();
  const firstRead = gate.read('A', () => first.promise);
  const secondRead = gate.read('B', () => second.promise);
  const thirdRead = gate.read('C', () => third.promise);
  third.resolve({ root: 'C' });
  assert.deepEqual(await thirdRead, { root: 'C' });
  second.resolve({ root: 'B' });
  first.resolve({ root: 'A' });
  assert.equal(await secondRead, null, 'B resolving late must not overwrite the now-current C');
  assert.equal(await firstRead, null, 'A resolving late must not overwrite the now-current C');

  const stale = deferred();
  const staleRead = gate.read('B', () => stale.promise);
  const current = deferred();
  const currentRead = gate.read('C', () => current.promise);
  stale.reject(new Error('旧项目读取失败'));
  assert.equal(await staleRead, null, 'a late stale failure is ignored');
  current.resolve({ root: 'C' });
  assert.deepEqual(await currentRead, { root: 'C' });

  // A project list can become slow after remembering more roadmaps. The
  // periodic refresh must join an in-flight same-project read rather than
  // aborting it every tick and leaving the loading screen up forever.
  const slow = deferred();
  let sameProjectFetches = 0;
  const firstSlow = gate.read('C', () => { sameProjectFetches += 1; return slow.promise; });
  const pollWhileSlow = gate.read('C', () => { sameProjectFetches += 1; return slow.promise; });
  assert.equal(sameProjectFetches, 1, 'a same-project refresh joins the active read');
  slow.resolve({ root: 'C', fresh: true });
  assert.deepEqual(await firstSlow, { root: 'C', fresh: true });
  assert.deepEqual(await pollWhileSlow, { root: 'C', fresh: true });
  const afterSlow = await gate.read('C', () => Promise.resolve({ root: 'C', next: true }));
  assert.deepEqual(afterSlow, { root: 'C', next: true }, 'a settled read does not stick to the gate');
});

test('Unbound roadmap UI: it offers an explicit no-association choice and a browse-only selector that never grants project context or writes', async () => {
  const source = await readFile(new URL('../client/client.js', import.meta.url), 'utf8');
  let moduleSpec;
  const windowStub = { __ModuleLoader__: { load(spec) { moduleSpec = spec; } } };
  new Function('window', source)(windowStub);
  const rendering = {
    createElement() {}, useState(value) { return [value, () => {}]; }, useEffect() {}, useRef(value) { return { current: value }; },
    useCallback(fn) { return fn; },
  };
  const { renderUnboundRoadmap } = moduleSpec.factory(() => rendering).__test;
  assert.equal(typeof renderUnboundRoadmap, 'function');
  const html = renderUnboundRoadmap({
    unbound: true,
    projects: [
      { root: 'C:\\roadmaps\\alpha', name: 'Alpha', initialized: true },
      { root: 'C:\\roadmaps\\ghost', name: 'Ghost', initialized: false },
    ],
  });
  assert.match(html, /data-roadmap-unbound="true"/);
  assert.match(html, /当前对话暂不关联项目/);
  assert.match(html, /data-project-select/);
  assert.match(html, /只读浏览 · 不会关联当前对话，也不会获得项目写入权限/);
  assert.match(html, />Alpha<\/option>/);
  assert.doesNotMatch(html, />Ghost<\/option>/, 'an uninitialized project cannot be browsed as a roadmap');
  assert.match(source, /h\('option', \{ value: UNBOUND_PROJECT \}, '暂不关联项目'\)/,
    'the association selector must include an explicit unbound option');
  assert.match(source, /await rpc\('unbindConversation', \{ targetSessionId: sessionId \}\)/, 'choosing unbound must only call the unbind RPC');
  assert.match(source, /value: state\.sessionBound \? state\.root : UNBOUND_PROJECT/,
    'an unbound conversation must select 暂不关联项目 even when it is browsing another project');
  assert.match(source, /const browsingUnbound = s\.sessionBound === false && !!s\.root;/);
  assert.match(source, /仅浏览 · 当前对话未关联项目/);
});

import { normalizeScope, previewScopeRepair, matchesScope } from '../lib/roadmap-service.js';
import { executorGuard } from '../lib/executor-policy.js';
import { contractWarnings } from '../lib/contracts.js';
import { archiveArtifacts, readArtifact } from '../lib/artifacts.js';
import { link } from 'node:fs/promises';
import { parseStageResult, windowsAclDiagnostic } from '../lib/stage-result.js';

test('Windows ACL: host preparation errors produce actionable report issues without fabricating test results', () => {
  const error = 'sandbox-local: windows-acl workspace grant failed: Win32Error: SetNamedSecurityInfoW failed (Win32 5): grantWrite(C:/qa)';
  assert.match(windowsAclDiagnostic(error), /命令未启动/);
  assert.equal(windowsAclDiagnostic('application exit code 5'), null);
  const result = parseStageResult(error);
  assert.equal(result.tests.length, 0);
  assert.match(result.issues[0], /重新运行实际测试/);
  assert.match(parseStageResult('', { diagnostic:error }).issues[0], /Windows ACL/);
});

test('Scope: glued entries need confirmation and untrusted paths fail closed', () => {
  const broken = ['index.htmlsrc/core/**src/app.jssrc/styles/**','README.mddocs/**'];
  const fixed = ['index.html','src/core/**','src/app.js','src/styles/**','README.md','docs/**'];
  assert.deepEqual(previewScopeRepair(broken).after, fixed);
  assert.deepEqual(normalizeScope(fixed),fixed);
  assert.ok(matchesScope('src/core/model.js',fixed));
  assert.ok(!matchesScope('src/core2/model.js',fixed));
  for (const bad of [...broken,'../secrets','C:foo','C:\\data','\\\\server\\share','x/**foo','a.js,b.js','file.jsunknown/a','a/.git/index','dir/.. /x','a:stream','',42]) {
    assert.throws(() => normalizeScope([bad]));
  }
  assert.equal(previewScopeRepair(['a/**unknown/module.js']).safe,false);
});

test('Scope: path-backed repair only accepts one complete split found in the repository', () => {
  const broken = ['src/**docs/**'];
  const supported = previewScopeRepair(broken, { paths: ['src/a.js', 'docs/readme.md'] });
  assert.equal(supported.safe, true);
  assert.equal(supported.pathValidation, 'paths');
  assert.deepEqual(supported.after, ['src/**', 'docs/**']);

  const missing = previewScopeRepair(broken, { paths: ['src/a.js'] });
  assert.equal(missing.safe, false);
  assert.deepEqual(missing.after, []);
  assert.match(missing.unresolved[0].reason, /没有一条完整路径/);
  assert.deepEqual(broken, ['src/**docs/**'], 'preview must not mutate the legacy record');

  const unavailable = previewScopeRepair(broken, { paths: null });
  assert.equal(unavailable.safe, false);
  assert.equal(unavailable.pathValidation, 'unavailable');
  assert.deepEqual(unavailable.after, ['src/**', 'docs/**'], 'an unavailable inventory is never confirmed');
});

test('Contracts: only direct consumers, actual loader mismatch and merged evidence', () => {
  const service = makeService(process.cwd(),null);
  const a = {id:'a',title:'前置',status:'merged',contract:'register(id, {count})',merge:{mergedSha:'abc',changed:{files:[{path:'src/app.js'}]}}};
  const b = {id:'b',title:'消费端',dependsOnBranchIds:['a'],nodes:[{scope:['src/modules/todos/**','src/modules/timer/**','src/modules/stats/**']}]};
  const data = {branches:[a,b,{id:'c',title:'无关',dependsOnBranchIds:['b']}]};
  const context = service._contractContextUnsafe(data,a);
  assert.deepEqual(context.downstream.map(i=>i.id),['b']);
  const source = "const VIEW_ORDER = ['tasks','focus','stats']; loader('src/modules/' + view)";
  assert.match(contractWarnings(context,[{source}])[0].reason,/todos.*timer.*tasks.*focus/);
  assert.deepEqual(contractWarnings(context,[{source:source.replace('tasks','todos').replace('focus','timer')}]),[]);
  assert.deepEqual(contractWarnings(context,[{source:'基础目录 src/modules/core 提供公共契约；消费者自行建立各自目录'}]),[]);
  assert.deepEqual(contractWarnings(context,[{source:"import {common} from 'src/modules/core/index.js';"}]),[]);
  const incoming = service._contractContextUnsafe(data,b).upstream[0];
  assert.deepEqual(incoming.changedFiles,['src/app.js']);
  assert.match(incoming.contract,/register/);
});

test('Executor: child-only guard applies to later tools without restricting the controller', () => {
  const ids = new Set();
  const guard = executorGuard(ids);
  ids.add('child');
  for (const name of ['send_message','mcp__new__browser','chaoxing','computer_use','roadmap_approve']) {
    assert.ok(guard({agent:{id:'child'},name}));
    assert.equal(guard({agent:PARENT,name}),undefined);
  }
  assert.equal(guard({agent:{id:'child'},name:'pwsh'}),undefined);
});

test('Evidence: dirty results never become valid and review never equals approval', () => {
  const facts = {headSha:'c'};
  const branch = {nodes:[{status:'review'}],evidence:{test:{sha:'c',exitCode:0}}};
  assert.equal(evaluateAcceptance(branch,facts).status,'awaiting_acceptance');
  branch.nodes[0].audit = {status:'warning',anomalies:[{path:'oops',reason:'越界'}]};
  assert.equal(evaluateAcceptance(branch,facts).status,'blocked');
  branch.nodes[0].status = 'done';
  branch.evidence.test.dirty = true;
  assert.equal(evaluateAcceptance(branch,facts).status,'test_stale');
});

async function runFixture(script, check, extra={}) {
  const root = await makeProject();
  const fake = createFakeSubagents((_,req)=>script(req.cwd,req));
  const service = new RoadmapService({root,subagents:fake,...extra});
  try {
    await service.setGoal({title:'隔离验收',objective:'本地验证'});
    const branch = await service.createBranch({title:'测试模块',goal:'审核文件'});
    const node = await service.addNode({branchId:branch.id,title:'更新文件',goal:'实现模块',scope:['src/**']});
    const ids = {branchId:branch.id,nodeId:node.id};
    await service.dispatchNode({...ids,parent:PARENT});
    fake.finish(0);
    const view = await waitFor(async()=>{
      const v = await nodeOf(service,branch.id,node.id);
      return v.branch.stageReports?.length ? v : null;
    });
    await check({root,service,ids,fake,...view});
  } finally { await cleanup(root); }
}
async function earlyCommit(cwd) {
  await writeFile(path.join(cwd,'src/result.js'),'export const value = 1;\n');
  await gitOk(cwd,['add','--','src/result.js']);
  await gitOk(cwd,['commit','-m','external']);
}

test('Historical acceptance: approval is bound to the report run and the reviewed code', async () => {
  await runFixture(earlyCommit, async ({ root, service, branch, node, ids }) => {
    const report = branch.stageReports[0];
    const result = await service.approveNode(ids);
    const reloaded = new RoadmapService({ root });
    const saved = (await reloaded.getState()).branches.find(item => item.id === branch.id).stageReports[0];
    assert.equal(saved.manualAcceptance.status, 'verified');
    assert.equal(saved.manualAcceptance.reportId, report.id);
    assert.equal(saved.manualAcceptance.runId, node.run.runId);
    assert.equal(saved.manualAcceptance.nodeId, node.id);
    assert.equal(saved.manualAcceptance.reportedSha, report.snapshot.headSha);
    assert.equal(saved.manualAcceptance.reviewedSha, report.snapshot.headSha);
    assert.equal(saved.manualAcceptance.approvedSha, result.commit.sha);
    assert.equal(saved.manualAcceptance.by, 'user');
  });
});

test('Historical acceptance: changes after a report cannot be attributed to its snapshot', async () => {
  await runFixture(earlyCommit, async ({ service, branch, ids }) => {
    await writeFile(path.join(branch.worktreePath, 'src/result.js'), 'export const value = 2;\n');
    await service.approveNode(ids);
    const saved = (await service.getState()).branches.find(item => item.id === branch.id).stageReports[0];
    assert.equal(saved.manualAcceptance.status, 'unconfirmed');
    assert.equal(saved.manualAcceptance.reportedSha, saved.snapshot.headSha);
    assert.ok(saved.manualAcceptance.approvedSha);
    const preview = await service.previewMerge(ids);
    assert.equal(preview.status, 'ready');
    const merged = await service.confirmMerge({ ...ids, requestId: preview.id });
    const delivered = (await service.getState()).branches.find(item => item.id === branch.id).stageReports[0];
    assert.equal(delivered.deliveryResult.sourceSha, saved.manualAcceptance.approvedSha);
    assert.equal(delivered.deliveryResult.mergedSha, merged.mergedSha);
  });
});

test('Historical delivery: only a successful merge persists the matching report delivery', async () => {
  await runFixture(earlyCommit, async ({ root, service, branch, ids }) => {
    const report = branch.stageReports[0];
    const approval = await service.approveNode(ids);
    const preview = await service.previewMerge(ids);
    assert.equal(preview.status, 'ready');
    assert.equal((await service.getState()).branches.find(item => item.id === branch.id).stageReports[0].deliveryResult, undefined);
    const merged = await service.confirmMerge({ ...ids, requestId: preview.id });
    const reloaded = new RoadmapService({ root });
    const saved = (await reloaded.getState()).branches.find(item => item.id === branch.id).stageReports[0];
    assert.equal(saved.deliveryResult.status, 'delivered');
    assert.equal(saved.deliveryResult.reportId, report.id);
    assert.equal(saved.deliveryResult.runId, report.runId);
    assert.equal(saved.deliveryResult.sourceSha, approval.commit.sha);
    assert.equal(saved.deliveryResult.mergedSha, merged.mergedSha);
  });
});

test('Review: preserve clean external commit, detect changed source after merge preview', async()=>{
  await runFixture(earlyCommit,async({service,branch,node,ids})=>{
    assert.equal(branch.local.dirty,false);
    assert.equal(node.commit,null);
    assert.equal(node.audit.files[0].path,'src/result.js');
    assert.equal(branch.acceptance.status,'awaiting_acceptance');
    await assert.rejects(service.recordTestEvidence({...ids,sha:node.startSha,exitCode:0}),/HEAD/);
    const accepted = await service.approveNode(ids);
    assert.equal(accepted.commit.sha,branch.local.headSha);
    const preview = await service.previewMerge(ids);
    assert.equal(preview.status,'ready');
    await writeFile(path.join(branch.worktreePath,'extra'),'dirty');
    await assert.rejects(service.confirmMerge({...ids,requestId:preview.id}),/变化/);
  });
});

test('Review: confirmed repair rechecks external commit, unstaged changes and real violation', async()=>{
  await runFixture(async cwd=>{
    await earlyCommit(cwd);
    await writeFile(path.join(cwd,'src/a.js'),'ok');
    await writeFile(path.join(cwd,'outside.txt'),'no');
  },async({root,service,branch,ids})=>{
    const file = path.join(root,'.ai-roadmap','branches.json');
    const data = JSON.parse(await readFile(file,'utf8'));
    data.branches[0].nodes[0].scope = ['src/**src/a.js'];
    await writeFile(file,JSON.stringify(data));
    const before = await readFile(file,'utf8');
    assert.deepEqual((await service.getScopeRepairPreview(ids)).after,['src/**','src/a.js']);
    await assert.rejects(service.repairNodeScope(ids),/明确确认/);
    assert.equal(await readFile(file,'utf8'),before);
    await service.repairNodeScope({...ids,confirm:true});
    const view = await nodeOf(service,ids.branchId,ids.nodeId);
    assert.equal(view.node.audit.files.length,3);
    assert.equal(view.node.audit.anomalies[0].path,'outside.txt');
    assert.equal(view.branch.acceptance.status,'blocked');
    await rm(path.join(branch.worktreePath,'outside.txt'));
    const approved = await service.approveNode(ids);
    assert.equal(await text(branch.worktreePath,['rev-parse',approved.commit.sha+'^']),branch.local.headSha);
  });
});

test('Timeline: failed delivery survives reload, concurrent reads and duplicate completion', async()=>{
  const sent = [];
  const host = {controllerProvider:async()=>({sessionId:'controller'}),controllerAgentResolver:async()=>PARENT,
    stageReportPublisher:async()=>null};
  await runFixture(earlyCommit,async({root,branch,ids,node})=>{
    const make = () => new RoadmapService({root,...host,stageReportPublisher:async r=>{sent.push(r.id);return 9;}});
    const first = make();
    await Promise.all([first.getState(),make().getState()]);
    await first._onRunFinished({...ids,runId:node.run.runId,result:{stopReason:'completed'}});
    const state = await make().getState();
    assert.deepEqual(sent,[branch.stageReports[0].id]);
    assert.equal(state.reportInbox[0].timelineSeq,9);
    assert.equal(state.reportInbox.length,1);
  },host);
});

const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ioAAAAASUVORK5CYII=','base64');
test('Artifacts: archive survives original removal, rejects hard links, spoofing and traversal',async()=>{
  const root = await makeProject();
  try {
    const wt = path.join(root,'.ai-roadmap/worktrees/b-test');
    const branch = {id:'b-test',worktreePath:wt};
    const node = {id:'n1',run:{runId:'b-test:n1:1',captureDir:'.ai-roadmap/captures/run'}};
    const dir = path.join(wt,node.run.captureDir);
    await mkdir(dir,{recursive:true});
    const png = path.join(dir,'ok.png');
    await writeFile(png,pixel);
    await writeFile(path.join(dir,'fake.jpg'),pixel);
    await writeFile(path.join(wt,'note.md'),'ok');
    await link(path.join(root,'package.json'),path.join(wt,'link.txt'));
    const media = await archiveArtifacts(root,branch,node,[png,'note.md','link.txt',path.join(dir,'fake.jpg'),'../other.png',path.join(root,'package.json')],new Set(['note.md','link.txt']));
    assert.deepEqual(media.map(m=>!!m.id),[true,true,false,false,false,false]);
    await rm(png);
    const record = {media,branchId:branch.id,nodeId:node.id,runId:node.run.runId};
    assert.equal((await readArtifact(root,record,media[0].id)).content,pixel.toString('base64'));
    await assert.rejects(readArtifact(root,record,'../package.json'));
    await assert.rejects(readArtifact(root,{...record,runId:'other'},media[0].id));
  } finally {await cleanup(root);}
});


test('Timeline: native image and text survive reload and enforce controller/run binding', async () => {
  const root = await makeProject();
  const fake = createFakeSubagents(async (_,request) => {
    const dir = request.prompt[0].text.match(/\.ai-roadmap\/captures\/[\w-]+/)[0];
    await mkdir(path.join(request.cwd,dir),{recursive:true});
    await writeFile(path.join(request.cwd,dir,'proof.png'),pixel);
    await writeFile(path.join(request.cwd,'src','note.md'),'local evidence');
  });
  const serviceFor = () => new RoadmapService({root,subagents:fake,controllerProvider:()=>({sessionId:'main'})});
  const service = serviceFor();
  try {
    await service.setGoal({title:'归档测试',objective:'验证本轮截图'});
    const b = await service.createBranch({title:'截图',goal:'归档截图'});
    const n = await service.addNode({branchId:b.id,title:'交付',goal:'说明',scope:['src/**']});
    const ids = {branchId:b.id,nodeId:n.id};
    await service.dispatchNode({...ids,parent:PARENT});
    const dir = fake.calls[0].prompt[0].text.match(/\.ai-roadmap\/captures\/[\w-]+/)[0];
    fake.finish(0,{output:[{type:'image',path:dir+'/proof.png'},{type:'file',path:'src/note.md'}]});
    const view = await waitFor(async () => {
      const v = await nodeOf(service,b.id,n.id);
      return v.branch.stageReports?.length ? v : null;
    });
    const report = view.branch.stageReports[0];
    assert.equal(view.node.audit.status,'clean');
    assert.deepEqual(report.media.map(m=>m.mime),['image/png','text/plain']);
    const args = {...ids,projectRoot:root,runId:report.runId,reportId:report.id,id:report.media[0].id};
    const restarted = serviceFor();
    await assert.rejects(restarted.getArtifact(args,'other'),/无权/);
    await assert.rejects(restarted.getArtifact({...args,runId:'other'},'main'),/无权/);
    await assert.rejects(restarted.getArtifact({...args,projectRoot:path.dirname(root)},'main'),/无权/);
    assert.equal((await restarted.getArtifact(args,'main')).content,pixel.toString('base64'));
  } finally { await cleanup(root); }
});

test('Audit: staged changes hidden by working copy block approval without changing index',async()=>{
  await runFixture(async cwd=>{
    await earlyCommit(cwd);
    await writeFile(path.join(cwd,'src/app.js'),'staged');
    await gitOk(cwd,['add','--','src/app.js']);
    await writeFile(path.join(cwd,'src/app.js'),'export const app = true;\n');
  },async({service,node,branch,ids})=>{
    assert.ok(node.audit.anomalies.some(a=>a.code==='INDEX'));
    await assert.rejects(service.approveNode({...ids,force:true}),/审查未通过/);
    assert.equal(await text(branch.worktreePath,['show',':src/app.js']),'staged');
  });
});

function initialFixture() {
  const calls = [];
  const plan = {summary:'基础与显示', modules:['共享数据契约','结果界面展示','独立帮助文档'].map((name,i)=>({
    name,moduleName:name,role:i ? 'feature':'prerequisite',rationale:'可以独立验收',summary:name,plan:'实现'+name,
    contract:'load(id) 返回数据',branchName:'feat/demo-'+i,dependsOn:i===1 ? ['共享数据契约']:[],
    firstNode:{title:'实现'+name,goal:'测试'+name,scope:['src/demo'+i+'/**']}
  }))};
  const services = {
    llm:{stream(options){
      calls.push(options);
      return (async function*(){ yield {type:'text-delta',index:0,text:JSON.stringify(plan)}; yield {type:'finish',reason:'stop'}; })();
    }},
    agentDefaultModel:{currentSelection:()=>({provider:'fake-provider',model:'fake-flash'})},
  };
  return {services,plan,calls};
}

test('Initial project tool: reject inherited Git root before writing metadata, allow a nested independent repo',async()=>{
  const parent = await makeProject();
  const root = path.join(parent,'nested');
  try {
    await mkdir(root);
    const tools = {};
    mountRoadmapHttpPlugin(parent,path.join(parent,'test-index.json'),initialFixture().services,tools);
    const exec = {sessionId:'session-nested-init'};
    const args = {projectRoot:root,confirmed:true,name:'独立仓库'};
    const refs = await text(parent,['show-ref']);
    const exclude = await readFile(path.join(parent,'.git','info','exclude'),'utf8');
    await assert.rejects(tools.roadmap_initialize_project.execute(args,exec),/上级 Git 仓库/);
    assert.equal(await exists(path.join(root,'.git')),false);
    assert.equal(await exists(path.join(root,'.ai-roadmap')),false);
    await gitOk(root,['init','-b','main']);
    await tools.roadmap_initialize_project.execute(args,exec);
    assert.equal(await exists(path.join(root,'.ai-roadmap','goal.json')),true);
    assert.notEqual(await text(root,['rev-parse','HEAD']),await text(parent,['rev-parse','HEAD']));
    assert.equal(await text(parent,['show-ref']),refs);
    assert.equal(await readFile(path.join(parent,'.git','info','exclude'),'utf8'),exclude);
  } finally { await cleanup(parent); }
});

for (const mode of ['automatic','empty','retry']) test('Initial project tool: '+mode,async()=>{
  const source = await makeProject(), root = await makeProject();
  try {
    const {services,calls,plan} = initialFixture();
    const tools = {};
    const route = mountRoadmapHttpPlugin(source,path.join(source,'test-index.json'),services,tools);
    const exec = {sessionId:'session-new'};
    const args = {projectRoot:root,confirmed:true,name:'单独验收',objective:mode==='empty'?'':'展示消息'};
    if (mode === 'automatic') {
      await tools.roadmap_state.execute({projectRoot:root},exec);
      assert.equal(await exists(path.join(root,'.ai-roadmap')),false);
    }
    if (mode==='retry') plan.modules[0].contract = '';
    const result = await tools.roadmap_initialize_project.execute(args,exec);
    assert.equal(calls.length,mode==='empty'?0:1);
    assert.equal(await exists(path.join(source,'.ai-roadmap','goal.json')),false);
    const service = new RoadmapService({root,...services});
    const state = await service.getState();
    assert.equal(state.goal.title,args.name);
    assert.equal(state.goal.objective,args.objective);
    assert.equal(state.planning.status, {empty:'empty',automatic:'preview',retry:'failed'}[mode]);
    await assert.rejects(tools.roadmap_initialize_project.execute(args,exec),/已有项目/);
    assert.equal(calls.length,mode==='empty'?0:1);
    if (mode==='retry') {
      assert.match(result.text,/规划失败/);
      plan.modules[0].contract = 'load()';
      await tools.roadmap_auto_plan.execute({action:'generate'},exec);
      assert.equal(calls.length,2);
    }
    if (mode==='automatic') {
      assert.match(result.text,/首批可并行/);
      await assert.rejects(tools.roadmap_goal.execute({title:'覆盖'},exec),/编辑/);
      const bad = await requestRoadmapRoute(route,'POST','/rpc',{action:'confirmAutoPlan',projectRoot:root,
        input:{projectId:projectId(source),planId:state.autoPlan.id}});
      assert.notEqual(bad.status,200);
      const changed = await tools.roadmap_auto_plan.execute({action:'adjust',instruction:'给文档增加示例',planId:state.autoPlan.id},exec);
      assert.match(changed.text,/v2/);
      const next = (await service.getState()).autoPlan;
      await tools.roadmap_auto_plan.execute({action:'confirm',planId:next.id},exec);
      assert.equal((await service.getState()).branches.length,3);
      assert.equal(calls.length,2);
    }
  } finally { await cleanup(source); await cleanup(root); }
});

for (const mode of ['preview','parallel','adjust','history','rollback','cancel','stale']) test('Initial lifecycle: '+mode,async()=>{
  const root = await makeProject();
  const {services,calls,plan} = initialFixture();
  const service = new RoadmapService({root,...services});
  const reload = new RoadmapService({root,...services});
  const file = name=>path.join(root,'.ai-roadmap',name+'.json');
  try {
    const draft = await service.generateAutoPlan({title:'独立项目',objective:'展示结果'});
    const args = {planId:draft.id};
    const before = await reload.getState();
    assert.equal(before.autoPlan.id,draft.id);
    assert.equal(before.modules.length+before.branches.length+before.progress.total,0);
    assert.equal(await exists(path.join(root,'.ai-roadmap','worktrees')),false);
    if (mode==='preview') {
      let spec;
      new Function('window',await readFile(new URL('../client/client.js',import.meta.url),'utf8'))({__ModuleLoader__:{load(s){spec=s;}}});
      const {renderGraph} = spec.factory(()=>({})).__test;
      const html = renderGraph(before);
      assert.match(html,/规划预览/);
      assert.equal(html.match(/data-branch-card=/g).length,3);
      assert.match(html,/data-delivery-milestone/);
      assert.match(html,/ar-dep-arrow-waiting/);
      assert.ok(html.includes(draft.modules[0].draftId+'→'+draft.modules[1].draftId));
      assert.doesNotMatch(html,/data-action="(fork-branch|open-branch|dispatch|merge)"/);
      await assert.rejects(service.createBranch({title:'手动',goal:'绕过'}),/取消/);
    }
    if (mode==='parallel') {
      const results = await Promise.allSettled([service.confirmAutoPlan(args),reload.confirmAutoPlan(args)]);
      assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
      await assert.rejects(reload.confirmAutoPlan(args),/过期/);
      await assert.rejects(service.generateAutoPlan({}),/正式/);
      assert.equal(calls.length,1);
      const state = await reload.getState();
      assert.equal(state.branches.length,3);
      assert.ok(state.branches.every(b=>!b.materialized && !b.nodes[0].run));
      assert.equal(await refExists(root,'refs/heads/feat/demo-0'),false);
      await service.createBranch({title:'新增分支',goal:'手动'});
    }
    if (mode==='adjust') {
      plan.modules[0].contract='';
      await assert.rejects(reload.generateAutoPlan({...args,instruction:'调整'}),/技术契约/);
      assert.equal((await service.getState()).autoPlan.id,draft.id);
      plan.modules[0].contract='新入口';
      const edited = await service.generateAutoPlan({...args,instruction:'调整入口'});
      assert.equal(edited.modules[0].draftId,draft.modules[0].draftId);
      assert.match(JSON.stringify(calls.at(-1)),/调整入口/);
      await assert.rejects(service.confirmAutoPlan(args),/过期/);
      await assert.rejects(service.confirmAutoPlan({planId:edited.id,revision:1}),/过期/);
    }
    if (mode==='history') {
      await service.cancelAutoPlan(args);
      await service.createBranch({title:'历史分支',goal:'保留'});
      const original = await readFile(file('branches'),'utf8');
      await writeFile(file('auto-plan'),JSON.stringify({...draft,schemaVersion:2}));
      assert.equal((await reload.getState()).planning.historical.id,draft.id);
      await assert.rejects(reload.confirmAutoPlan(args),/过期/);
      await assert.rejects(service.generateAutoPlan({}),/正式/);
      await reload.cancelAutoPlan(args);
      assert.equal(await readFile(file('branches'),'utf8'),original);
    }
    if (mode==='rollback') {
      const write = service._writeJson.bind(service);
      let fault = true;
      service._writeJson = async (f,v)=>{
        if (fault && f===file('auto-plan')) {fault=false; throw Error('模拟写入失败');}
        return write(f,v);
      };
      await assert.rejects(service.confirmAutoPlan(args),/模拟写入失败/);
      const restored = await reload.getState();
      assert.equal(restored.branches.length+restored.modules.length,0);
      assert.equal(restored.autoPlan.id,draft.id);
      await reload.confirmAutoPlan(args);
    }
    if (mode==='cancel') {
      await service.cancelAutoPlan(args);
      await assert.rejects(reload.confirmAutoPlan(args),/过期/);
    }
    if (mode==='stale') {
      await service.setGoal({title:'调整目标',confirmEdit:true,expectedUpdatedAt:before.goal.updatedAt});
      assert.equal((await reload.getState()).planning.status,'expired');
      await assert.rejects(reload.confirmAutoPlan(args),/过期/);
    }
  } finally {await cleanup(root);}
});

test('Initial planning: generation in flight is exclusive and obsolete completion cannot replace a changed goal',async()=>{
  const root = await makeProject();
  const {services,calls} = initialFixture();
  const service = new RoadmapService({root,...services});
  const other = new RoadmapService({root,...services});
  const gate = deferred();
  const stream = services.llm.stream;
  services.llm.stream = options => gate.promise.then(()=>stream(options));
  try {
    const pending = service.generateAutoPlan({title:'并发生成',objective:'生成计划'});
    await waitFor(()=>service._control.planning,'planner entered');
    const state = await other.getState();
    assert.equal(state.planning.status,'generating');
    await assert.rejects(other.generateAutoPlan({}),/正在规划/);
    await other.setGoal({title:'新目标',expectedUpdatedAt:state.goal.updatedAt,confirmEdit:true});
    gate.resolve();
    await assert.rejects(pending,/过期/);
    const end = await service.getState();
    assert.equal(end.autoPlan,null);
    assert.equal(end.goal.title,'新目标');
    assert.equal(calls.length,1);
  } finally { gate.resolve(); await cleanup(root); }
});

test('Initial planning UI: first render without data then submit current draft and display controller actions',async()=>{
  const root = await makeProject();
  try {
    const {services} = initialFixture();
    const service = new RoadmapService({root,...services});
    const draft = await service.generateAutoPlan({title:'便签验收',objective:'渲染便签'});
    const data = {...await service.getState(),sessionBound:true,controller:{sessionId:'session-demo'}};
    const requests = [];
    let spec, cursor=0;
    const slots=[];
    const mock={
      createElement:(tag,props,...children)=>({tag,props,children}),
      useEffect(){},
      useState(value){
        const index=cursor++;
        if (!(index in slots)) slots[index]=typeof value==='function'?value():value;
        return [slots[index],v=>{slots[index]=typeof v==='function'?v(slots[index]):v;}];
      },
      useRef(value){return slots[cursor++]??={current:value};},
      useCallback(fn,deps){
        const i=cursor++;
        if(!slots[i] || !deps || deps.some((x,j)=>x!==slots[i].deps[j])) slots[i]={fn,deps};
        return slots[i].fn;
      }
    };
    const source=await readFile(new URL('../client/client.js',import.meta.url),'utf8');
    const fetch = async (url,init)=>{
      if(init.body) requests.push(JSON.parse(init.body));
      return {ok:true,json:async()=>({ok:true,data:init.body?{result:{branches:[],dispatches:[]}}:data})};
    };
    new Function('window','fetch','FormData','setTimeout',source)({
      __ModuleLoader__:{load(s){spec=s;}},localStorage:{getItem:()=>root,setItem(){}}
    },fetch,class{entries(){return [];}},()=>0);
    const {RoadmapPanel, ProjectPill} = spec.factory(()=>mock).__test;
    RoadmapPanel();
    cursor=0;
    slots[1]=data;
    const panel=RoadmapPanel();
    const m=draft.modules[0];
    const card={dataset:{index:0},querySelector(selector){
      const field=selector.split('"')[1];
      return {value:({nodeTitle:m.firstNode.title,nodeGoal:m.firstNode.goal,nodeScope:m.firstNode.scope.join('\\n'),dependsOn:''})[field]??m[field]};
    }};
    panel.children[0].props.onSubmit({target:{dataset:{form:'auto-plan-confirm',planId:draft.id},querySelectorAll:()=>[card]},preventDefault(){}});
    await sleep(20);
    assert.equal(requests[0]?.action,'confirmAutoPlan');
    assert.equal(requests[0].input.planId,draft.id);
    assert.equal(requests[0].input.dispatch,false);
    assert.equal(requests[0].projectRoot,root);
    cursor=0;
    slots.length=0;
    slots[0]={...data,pillSessionId:'session-demo'};
    const dock=JSON.stringify(ProjectPill({sessionId:'session-demo'}));
    for (const label of ['查看路线图','调整方案','确认方案','确认并开始开发','共享数据契约']) assert.ok(dock.includes(label),label);
  } finally {await cleanup(root);}
});

const revisionOf = draft => ({projectRoot:draft.projectRoot,projectId:draft.projectId,planId:draft.id,revision:draft.revision});
for (const scenario of ['discussion','preview','adjust','parallel','cycle','rollback','undo','git','execution','external','modified','running','initial']) {
  test('Incremental: '+scenario, async()=>{
    const root=await makeProject();
    const {services,calls}=initialFixture();
    const executor=createFakeSubagents(async()=>{});
    const s=new RoadmapService({root,...services,subagents:executor});
    const other=new RoadmapService({root,...services,subagents:executor});
    const identity={projectRoot:root,projectId:projectId(root)};
    const invoke=(action,input={})=>s.changePlan({...identity,action,...input});
    try {
      if (scenario==='discussion') {
        await invoke('discussion');
        await invoke('clarify');
        assert.equal(await exists(path.join(root,'.ai-roadmap','changes.json')),false);
        assert.equal(calls.length,0);
        return;
      }
      if (scenario==='initial') {
        const p=await s.generateAutoPlan({title:'正式项目',objective:'初次拆解'});
        await s.confirmAutoPlan({planId:p.id});
        const d=await invoke('undoPreview',{batchId:p.id});
        await invoke('undo',{...revisionOf(d),confirmed:true});
        const restored=await other.getState();
        assert.equal(restored.branches.length+restored.modules.length,0);
        assert.equal(restored.planning.status,'cancelled');
        await assert.rejects(s.confirmAutoPlan({planId:p.id}),/过期/);
        return;
      }
      await s.setGoal({title:'便签看板',objective:'本地便签'});
      const branch=await s.createBranch({title:'便签管理',goal:'管理便签'});
      const n=await s.addNode({branchId:branch.id,title:'编辑便签',goal:'离线保存',scope:['src/edit.js']});
      const old=await s.getState();
      const context=await invoke('context');
      const change=(type,title)=>({type,reason:'独立验收'+title,node:{title,goal:'可验收'+title,scope:['src/edit.js']}});
      const create=(key,dependsOn)=>({...change('create','新增'+key),key,module:'便签管理',title:'独立'+key,goal:'实现'+key,contract:'load(id)',gitBranch:'feat/'+key,dependsOn});
      const changes=[
        {...change('edit','编辑并保存'),branchId:branch.id,nodeId:n.id},
        {...change('add','恢复草稿'),branchId:branch.id},
        create('export',[branch.id,'storage']),create('storage',[])
      ];
      const proposal={base:context.base,message:'支持导出和恢复草稿',changes};
      if (scenario==='cycle') {
        changes[0].dependsOn=['export'];
        await assert.rejects(invoke('propose',proposal),/循环/);
        changes[0].dependsOn=[];
        changes[1].node.scope=['../secret'];
        await assert.rejects(invoke('propose',proposal),/路径/);
        assert.equal((await s.getState()).changes.draft,null);
        return;
      }
      const draft=await invoke('propose',proposal);
      const confirm={...revisionOf(draft),confirmed:true,action:'confirm'};
      const preview=await other.getState();
      assert.equal(preview.changes.draft.id,draft.id);
      assert.deepEqual(preview.branches[0].nodes,old.branches[0].nodes);
      assert.equal(preview.progress.total,1);
      assert.equal(calls.length+executor.calls.length,0);
      if (scenario==='preview') {
        let spec;
        new Function('window',await readFile(new URL('../client/client.js',import.meta.url),'utf8'))({__ModuleLoader__:{load(s){spec=s;}}});
        const html=spec.factory(()=>({})).__test.renderGraph(preview);
        assert.match(html,/拟修改节点、追加节点/);
        assert.match(html,/拟新增分支/);
        assert.equal(html.match(/data-dependency-edge=/g).length,2);
        await assert.rejects(s.changePlan({...confirm,projectId:'other'}),/项目/);
        await assert.rejects(s.changePlan({...confirm,confirmed:false}),/确认/);
        await invoke('cancel',revisionOf(draft));
        await assert.rejects(other.changePlan(confirm),/过期/);
        return;
      }
      if (scenario==='adjust') {
        changes[0].node.goal='按最新验收标准';
        const updated=await invoke('adjust',{...proposal,...revisionOf(draft)});
        assert.equal(updated.revision,2);
        await assert.rejects(other.changePlan(confirm),/过期/);
        await invoke('confirm',{...revisionOf(updated),confirmed:true});
        assert.equal((await s.getState()).branches[0].nodes[0].goal,changes[0].node.goal);
        return;
      }
      if (scenario==='running') {
        await s.dispatchNode({branchId:branch.id,nodeId:n.id,parent:PARENT});
        await assert.rejects(other.changePlan(confirm),/过期/);
        assert.equal(executor.calls.length,1);
        executor.finish(0,{output:[{type:'text',text:'完成'}]});
        await waitFor(async()=>!(await s.getState()).progress.running);
        return;
      }
      if (scenario==='rollback') {
        const write=s._writeJson.bind(s);
        let fault=true;
        s._writeJson=async(f,v)=>{
          if (fault && f.endsWith('changes.json')) {fault=false;throw Error('增量写入失败');}
          await write(f,v);
        };
        await assert.rejects(s.changePlan(confirm),/增量写入失败/);
        const restored=await other.getState();
        assert.deepEqual(restored.sessions,old.sessions);
        assert.equal(restored.branches.length,1);
        assert.equal(restored.changes.draft.id,draft.id);
        return;
      }
      const results=await Promise.allSettled([s.changePlan(confirm),other.changePlan(confirm)]);
      assert.equal(results.filter(r=>r.status==='fulfilled').length,1,results[0].reason?.message);
      const applied=await s.getState();
      assert.equal(applied.branches.length,3);
      assert.equal(applied.modules.length,1);
      assert.equal(applied.branches[0].nodes[0].id,n.id);
      assert.equal(applied.branches[0].nodes.length,2);
      assert.equal(applied.branches.find(b=>b.gitBranch==='feat/export').dependsOnBranchIds.length,2);
      assert.deepEqual(applied.goal,old.goal);
      assert.equal(await refExists(root,'refs/heads/feat/export'),false);
      assert.equal(executor.calls.length,0);
      if (scenario==='parallel') return;
      const undo=await invoke('undoPreview',{batchId:draft.id});
      const request={...revisionOf(undo),confirmed:true,action:'undo'};
      if (scenario==='git') {
        await gitOk(root,['branch','feat/export']);
        await assert.rejects(other.changePlan(request),/Git 资源/);
        return;
      }
      if (scenario==='execution') {
        await s.dispatchNode({branchId:branch.id,nodeId:n.id,parent:PARENT});
        await assert.rejects(other.changePlan(request),/过期|执行|资源/);
        executor.finish(0,{output:[{type:'text',text:'完成'}]});
        await waitFor(async()=>!(await s.getState()).progress.running);
        return;
      }
      if (scenario==='external' || scenario==='modified') {
        if (scenario==='external') await s.createBranch({title:'下游',goal:'依赖',parentId:branch.id});
        else await s.addNode({branchId:branch.id,title:'后续修改',goal:'保留',scope:['docs/**']});
        await assert.rejects(other.changePlan(request),/过期/);
        await invoke('cancel',revisionOf(undo));
        await assert.rejects(invoke('undoPreview',{batchId:draft.id}),/下游|后续修改/);
        return;
      }
      await other.changePlan(request);
      const restored=await s.getState();
      assert.deepEqual(restored.sessions,old.sessions);
      assert.deepEqual(restored.branches[0].nodes,old.branches[0].nodes);
      assert.equal(restored.branches.length,1);
      assert.equal(restored.changes.batches.length,0);
      await assert.rejects(s.changePlan(request),/过期/);
    } finally { await cleanup(root); }
  });
}

test('Incremental: bound main tool and conversation card share approved data without calling a planner',async()=>{
  const root=await makeProject();
  try {
    const tools={};
    const {services,calls}=initialFixture();
    const s=new RoadmapService({root,...services});
    await s.setGoal({title:'本地日历',objective:'管理日程'});
    const b=await s.createBranch({title:'导出服务',goal:'导出日历'});
    const route=mountRoadmapHttpPlugin(root,path.join(root,'test-index.json'),services,tools);
    const sessionId='session-incremental-main';
    const rpc=(action,input)=>requestRoadmapRoute(route,'POST','/rpc',{projectRoot:root,sessionId,action,input});
    assert.equal((await rpc('setController',{sessionId})).status,200);
    const tool=(args,id=sessionId)=>tools.roadmap_route_requirements.execute(args,{sessionId:id});
    const ctx=JSON.parse((await tool({action:'context'})).text);
    const args={projectId:ctx.projectId,projectRoot:ctx.projectRoot,action:'propose',base:ctx.base,message:'给导出服务加日期筛选',
      changes:[{type:'add',branchId:b.id,reason:'复用导出模块',node:{title:'筛选日期',goal:'只导出选定日期',scope:['src/filter.js']}}]};
    await assert.rejects(tool(args,'session-other'),/暂不关联项目/);
    assert.match((await tool(args)).text,/筛选日期/);
    const state=(await requestRoadmapRoute(route,'GET','/state?sessionId='+sessionId)).body.data;
    assert.equal(state.changes.draft.rows[0].branchId,b.id);
    let spec;
    new Function('window',await readFile(new URL('../client/client.js',import.meta.url),'utf8'))({__ModuleLoader__:{load(s){spec=s;}}});
    let first=true;
    const {ProjectPill}=spec.factory(()=>({createElement:(tag,props,...children)=>({tag,props,children}),useEffect(){},
      useCallback:fn=>fn,useRef:current=>({current}),useState:v=>{const x=first?{...state,pillSessionId:sessionId}:v;first=false;return [x,()=>{}];}})).__test;
    const card=JSON.stringify(ProjectPill({sessionId}));
    for(const label of ['查看路线图','调整方案','确认变更','取消','只导出选定日期']) assert.ok(card.includes(label),label);
    await tool({...revisionOf(state.changes.draft),action:'confirm',confirmed:true});
    assert.equal((await s.getState()).branches[0].nodes.length,1);
    assert.equal(calls.length,0);
    const pending=await s.changePlan({...args,action:'undoPreview',batchId:state.changes.draft.id});
    const {artifactSegment}=await import('../lib/artifacts.js');
    await mkdir(path.join(root,'.ai-roadmap','artifacts',artifactSegment(b.id),'run'),{recursive:true});
    await assert.rejects(tool({...revisionOf(pending),action:'undo',confirmed:true}),/归档成果/);
  } finally {await cleanup(root);}
});

test('Alpha.2 HTTP: owner authentication, removed prototype operations and unknown session/project are rejected', async () => {
  const root = await makeProject();
  const other = await makeProject();
  try {
    const route = mountRoadmapHttpPlugin(root,path.join(root,'test-index.json'));
    for (const [peer, status] of [[null,401],[{principal:{kind:'guest'}},403],[{principal:{kind:'owner'},signal:{aborted:true}},401]]) {
      assert.equal((await requestRoadmapRoute(route,'GET','/state',undefined,peer)).status,status);
      assert.equal((await requestRoadmapRoute(route,'POST','/rpc',{action:'initializeProject',projectRoot:root,input:{title:'禁止写入'}},peer)).status,status);
    }
    assert.equal(await exists(path.join(root,'.ai-roadmap','goal.json')),false);
    for (const action of ['appendStageReportPrototype','prototypeSessions','prototypeInspectSession'])
      assert.equal((await requestRoadmapRoute(route,'POST','/rpc',{action,input:{}})).status,404);
    const unknown = await requestRoadmapRoute(route,'GET','/state?projectRoot='+encodeURIComponent(other));
    assert.equal(unknown.status,404);
    assert.equal((await requestRoadmapRoute(route,'GET','/state?sessionId=session-missing')).status,404);
    assert.equal((await requestRoadmapRoute(route,'POST','/rpc',{action:'initializeProject',projectRoot:root,input:{title:'安全验收'}})).status,200);
    assert.equal((await requestRoadmapRoute(route,'GET','/state?projectRoot='+encodeURIComponent(root)+'&projectId='+projectId(other))).status,409);
    assert.equal((await requestRoadmapRoute(route,'POST','/rpc',{action:'bindConversation',projectRoot:root,input:{targetSessionId:'session-missing'}})).status,404);
    assert.equal((await requestRoadmapRoute(route,'GET','/state?projectRoot='+encodeURIComponent(root))).status,200);
  } finally { await cleanup(root); await cleanup(other); }
});

test('Alpha.2 metadata: prevent project JSON hardlink and nested junction escapes', async () => {
  const root = await makeProject();
  const other = await makeProject();
  try {
    const service = new RoadmapService({root});
    const otherService = new RoadmapService({root:other});
    await service.setGoal({title:'本项目'});
    await otherService.setGoal({title:'隔离项目'});
    const otherGoal = path.join(other,'.ai-roadmap','goal.json');
    const before = await readFile(otherGoal);
    const localGoal = path.join(root,'.ai-roadmap','goal.json');
    await rm(localGoal); await link(otherGoal,localGoal);
    await assert.rejects(service.getState(),/路径不安全/);
    await assert.rejects(service.setGoal({title:'拒绝覆盖'}),/路径不安全/);
    assert.deepEqual(await readFile(otherGoal),before);
    await rm(localGoal);
    const {symlink} = await import('node:fs/promises');
    const redirected = path.join(root,'.ai-roadmap','sessions');
    await rm(redirected,{recursive:true,force:true});
    await symlink(path.join(other,'.ai-roadmap'),redirected,process.platform==='win32'?'junction':'dir');
    await assert.rejects(service._readJson(path.join(redirected,'goal.json')),/路径不安全/);
  } finally { await cleanup(root); await cleanup(other); }
});

test('Alpha.2 archives: dedicated screenshot discovery, clear failures and PDF persistence', async () => {
  const root = await makeProject();
  try {
    const wt = path.join(root,'.ai-roadmap','worktrees','b-archive');
    const branch = {id:'b-archive',worktreePath:wt};
    const node = {id:'n1',run:{runId:'run-archive',captureDir:'.ai-roadmap/captures/run-archive'}};
    await mkdir(path.join(wt,node.run.captureDir),{recursive:true});
    await writeFile(path.join(wt,node.run.captureDir,'proof.png'),pixel);
    const pdf = Buffer.from('%PDF-1.4\n%%EOF\n');
    await writeFile(path.join(wt,'report.pdf'),pdf);
    const media = await archiveArtifacts(root,branch,node,['missing.txt','report.pdf'],new Set(['missing.txt','report.pdf']));
    assert.equal(media[0].error,'未归档：源文件已缺失');
    assert.equal(media[1].mime,'application/pdf');
    assert.equal(media[2].mime,'image/png');
    await rm(wt,{recursive:true});
    const report = {branchId:branch.id,nodeId:node.id,runId:node.run.runId,media};
    assert.equal((await readArtifact(root,report,media[1].id)).content,pdf.toString('base64'));
    assert.equal((await readArtifact(root,report,media[2].id)).content,pixel.toString('base64'));
  } finally { await cleanup(root); }
});

test('Alpha.2 planning: actual host stream usage, phase progress and cancellation signal', async () => {
  const root = await makeProject();
  const {services,plan} = initialFixture();
  let signal;
  const gate = deferred();
  const service = new RoadmapService({root,...services});
  try {
    services.llm.stream = options => (async function* () {
      signal = options.signal;
      await gate.promise;
      yield {type:'text-delta',text:JSON.stringify(plan)};
      yield {type:'usage',usage:{inputTokens:10,cacheReadTokens:20,outputTokens:30,totalTokens:60}};
      yield {type:'finish',reason:'stop'};
    })();
    const pending = service.generateAutoPlan({title:'进度验收',objective:'展示和核对进度'});
    await waitFor(()=>signal,'host signal');
    const state = await service.getState();
    assert.equal(state.planning.progress.phase,'model');
    assert.equal(state.planning.progress.modelCalls,1);
    gate.resolve();
    const draft = await pending;
    assert.equal(draft.metrics.modelCalls,1);
    assert.equal(draft.metrics.usage.cacheReadTokens,20);
    assert.equal(draft.metrics.usage.totalTokens,60);
    const cancelGate = deferred(); signal = null;
    services.llm.stream = options => (async function*(){signal=options.signal; await cancelGate.promise; yield {type:'finish',reason:'aborted'};})();
    const cancelling = service.generateAutoPlan({planId:draft.id,instruction:'调整标题'});
    const rejected = assert.rejects(cancelling);
    await waitFor(()=>signal,'cancel signal');
    await service.cancelAutoPlan({planId:(await service.getState()).planning.id});
    assert.equal(signal.aborted,true);
    cancelGate.resolve(); await rejected;
    assert.equal((await service.getState()).planning.status,'cancelled');
  } finally { gate.resolve(); await cleanup(root); }
});

test('Alpha.2 topology: large fit and manual view persist by topology key', async () => {
  let spec;
  const stored = new Map();
  new Function('window',await readFile(new URL('../client/client.js',import.meta.url),'utf8'))({__ModuleLoader__:{load(s){spec=s;}},localStorage:{getItem:k=>stored.get(k),setItem:(k,v)=>stored.set(k,v)}});
  const {layoutGraph,fitGraphView,savedGraphView} = spec.factory(()=>({})).__test;
  for (const count of [7,15,25]) {
    const branches = Array.from({length:count},(_,i)=>({id:'b'+i,dependencies:i<3?[]:[{id:'b'+(i-3)},...(i>5?[{id:'b'+(i-5)}]:[])]}));
    const layout=layoutGraph(branches);
    assert.equal(layout.positions.size,count);
    assert.ok(layout.layers.length>1 && layout.layers.some(layer=>layer.length>1));
    const view=fitGraphView(layout,1400,750);
    assert.ok(view.zoom>=0.25 && view.zoom<=1.15);
  }
  const manual={zoom:0.7,x:-100,y:30,showAllDependencies:true};
  savedGraphView('alpha',manual); assert.deepEqual(savedGraphView('alpha'),manual);
  assert.equal(savedGraphView('beta'),null);
});


test('Alpha.2 real planning regression: common sibling path does not invalidate independent consumer scopes',async()=>{
  const root=await makeProject();const {services,plan,calls}=initialFixture();
  try {
    plan.modules[0].contract='共享接口位于 src/core/contracts.js，由下游各自调用';
    plan.modules[1].firstNode.scope=['src/tasks/**'];
    const service=new RoadmapService({root,...services});
    const draft=await service.generateAutoPlan({title:'复现 TaskFlow',objective:'共享内核与独立模块'});
    assert.equal(draft.modules.length,3);assert.equal(calls.length,1);
    assert.equal(draft.modules[1].dependsOn[0],plan.modules[0].name);
  }finally{await cleanup(root);}
});


test('Alpha.2 session admission: persisted main conversation can be read before its Agent resumes', async () => {
  const root=await makeProject();let disposed=0;
  try{
    const route=mountRoadmapHttpPlugin(root,path.join(root,'test-index.json'),{
      sessions:{get:()=>undefined},
      sessionQuery:{async observeSession(id){if(id!=='session-persisted')throw new Error('missing');return {header:{id},[Symbol.dispose](){disposed++;}};}}
    });
    assert.equal((await requestRoadmapRoute(route,'GET','/state?sessionId=session-persisted')).status,200);
    assert.equal(disposed,1);
    assert.equal((await requestRoadmapRoute(route,'GET','/state?sessionId=session-missing')).status,404);
  }finally{await cleanup(root);}
});


test('Alpha.2 manual card layout: reorder within a column, keep dependencies, restore the saved order',async()=>{
  let spec;const storage=new Map();
  new Function('window',await readFile(new URL('../client/client.js',import.meta.url),'utf8'))({__ModuleLoader__:{load(s){spec=s;}},localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)}});
  const {layoutGraph,renderGraph,savedGraphView,TOPOLOGY_METRICS:M}=spec.factory(()=>({})).__test;
  const branches=[{id:'root',title:'前置',dependencies:[]},{id:'a',title:'并行甲',dependencies:[{id:'root'}]},{id:'b',title:'并行乙',dependencies:[{id:'root'}]},{id:'join',title:'汇合',dependencies:[{id:'a'},{id:'b'}]}].map(b=>({...b,gitBranch:'feat/'+b.id,goal:b.title,version:'v',nodes:[],acceptance:{status:'not_started',estimatedProgress:0}}));
  const before=layoutGraph(branches);const order=before.layers.flat();[order[1],order[2]]=[order[2],order[1]];
  savedGraphView('qa-topology',{zoom:0.8,x:12,y:24,manualOrder:order});const restored=savedGraphView('qa-topology');
  const moved=layoutGraph(branches,0,restored);assert.deepEqual(moved.layers[1],before.layers[1].slice().reverse());assert.equal(moved.layerOf.get('join'),2);
  assert.equal(moved.positions.get('a').x,moved.positions.get('b').x);assert.ok(Math.abs(moved.positions.get('a').y-moved.positions.get('b').y)>=M.CARD_H+M.ROW_GAP-0.01);
  const html=renderGraph({goal:{title:'手动布局测试'},progress:{percent:0},currentVersionId:'v',currentVersion:{id:'v',status:'active',label:'v1'},modules:[],branches},{...restored,editLayout:true});
  assert.match(html,/data-action="layout-move-up"/);assert.match(html,/data-action="layout-reset"/);
});
