import { storedIdMatches } from './project-registry.js';
import { createHash, randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { RoadmapError } from './errors.js';
import path from 'node:path';
import { checkLocalPath, projectId } from './project-registry.js';
import { plannedTree, ownsName } from './worktrees.js';
import { planningState, stagePlan, commitPlan } from './initial-plan.js';
import { artifactSegment } from './artifacts.js';
import { text } from './git.js';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = message => { throw new RoadmapError('CONFLICT', message); };
const file = 'changes.json';
const running = (s,b) => b.nodes.some(n => s._control.activations.has(n.run?.runId) || ['starting','running','auditing'].includes(n.status) || n.run?.status === 'running');
const untouched = n => n.status === 'pending' && !n.runSeq && !n.run && !n.commit && !n.startSha &&
  !n.audit && !n.wip?.length && !n.evidence && !n.stageConfirmation;
const deps = b => [...new Set([...(b.dependsOnBranchIds || []),b.parentId,b.derivedFromBranchId].filter(Boolean))];

function validateGraph(branches) {
  const graph = new Map(branches.map(b=>[b.id,b]));
  if (graph.size !== branches.length) fail('分支标识重复，请核对路线图');
  const done = new Set(), visiting = new Set();
  function visit(id) {
    if (done.has(id)) return;
    if (!graph.has(id)) fail('前置分支不存在，请刷新并检查依赖 ' + id);
    if (visiting.has(id)) fail('存在循环依赖，请调整 ' + graph.get(id).title + ' 的前置关系');
    visiting.add(id);
    for (const ref of deps(graph.get(id))) visit(ref);
    visiting.delete(id);
    done.add(id);
  }
  for (const id of graph.keys()) visit(id);
}

async function ledger(s) {
  const data = await s._readJson(s._file(file), {projectId:projectId(s.root),root:s.root,batches:[],draft:null});
  if (!storedIdMatches(s.root,data.projectId,data.root) || data.root !== s.root) fail('批次记录与当前项目不符，请人工核对');
  return data;
}

export async function changeView(s) {
  const {draft,batches} = await ledger(s);
  return { draft, batches:batches.filter(b=>!b.undoneAt).map(({id,summary,at,kind})=>({id,summary,at,kind})).reverse() };
}

async function snapshot(s) {
  const p = await planningState(s);
  const {data} = await s._loadBranches();
  const versions = await s._loadVersions();
  const modules = await s._loadModules();
  if (!p.formal || !p.goal || !versions.currentVersionId) fail('请先确认初始规划');
  const version = versions.currentVersionId;
  if (versions.versions.find(v=>v.id===version)?.status !== 'active') fail('请先切换到活跃版本');
  return {data,modules,version,goal:p.goal,base:digest([p.identity,data,modules])};
}

function required(value,label,max=4000) {
  if (typeof value !== 'string' || !value.trim() || value.length>max) fail('请补充或精简' + label);
  return value.trim();
}

// References in one draft may point forward to a new branch by its local key.
async function build(s, state, changes, normalizeScope, inspectScope) {
  if (!Array.isArray(changes) || !changes.length) fail('请先明确变更及验收目标');
  const {stage,files} = stagePlan(s);
  const original = new Map(state.data.branches.map(b=>[b.id,b]));
  const aliases = new Map(), impacts = new Set(), rows = [], touched = new Set();
  const groups = new Map();
  const edits = new Set();
  for (const c of changes) {
    if (!['create','add','edit'].includes(c?.type)) fail('仅支持新增分支、追加节点和修改未执行节点');
    if (c.type !== 'create') {
      if (!original.has(c.branchId)) fail('原分支不存在，请刷新上下文');
      continue;
    }
    const key = required(c.key,'草稿分支标识',60);
    if (key!==c.key || !/^[a-z][a-z0-9_-]*$/.test(key) || original.has(key) || aliases.has(key)) fail('草稿分支标识无效或重复');
    const name = required(c.module,'所属模块',120);
    const matches = state.modules.modules.filter(m=>m.version===state.version && m.name===name);
    if (matches.length>1 && !c.moduleId) fail('模块同名，请指定 moduleId');
    let module = c.moduleId ? matches.find(m=>m.id===c.moduleId) : matches[0] || groups.get(name);
    if (c.moduleId && !module) fail('模块身份已变化，请重新选择');
    if (!module) {
      module = await stage.saveModule({name,description:c.goal});
      groups.set(name,module);
    }
    const from = c.from && original.get(c.from);
    if (c.from && from?.status !== 'merged') fail('后续迭代的来源必须是已交付分支');
    if (from) impacts.add('从已交付的「'+from.title+'」独立迭代，保留原交付记录');
    const branch = await stage.createBranch({moduleId:module.id,title:c.title,goal:c.goal,
      contract:required(c.contract,'新分支技术契约',8000),branchRationale:c.reason,branchRole:c.role,
      gitBranchName:required(c.gitBranch,'Git 分支名',70),derivedFromBranchId:c.from});
    if (branch.gitBranch!==c.gitBranch) fail('Git 分支名不规范或已占用，请选择唯一的 feat/ 名称');
    aliases.set(key,branch.id);
  }
  for (const c of changes) {
    const id = c.type==='create' ? aliases.get(c.key) : c.branchId;
    const {data} = await stage._loadBranches();
    const b = data.branches.find(item=>item.id===id);
    if (!b || b.version!==state.version || b.status!=='active') fail('目标分支已交付、归档或不存在，请建议新分支承接迭代');
    if (running(s,b)) fail('「'+b.title+'」正在执行，请等待完成后重新规划或选择独立分支');
    const reason = required(c.reason,'变更理由',2000);
    const node = {title:required(c.node?.title,'节点标题',180),goal:required(c.node?.goal,'验收目标',8000),
      scope:normalizeScope(c.node?.scope,b.title)};
    const refs = c.dependsOn ?? [];
    if (!Array.isArray(refs)) fail('依赖须是分支 ID 或草稿标识数组');
    const added = [];
    for (const ref of refs) {
      const dep = data.branches.find(item=>item.id===(aliases.get(ref) || ref));
      if (!dep || dep.version!==state.version) fail('前置分支不存在或跨版本，请检查 '+ref);
      if (running(s,dep)) impacts.add('等待运行中的「'+dep.title+'」完成验收并合入');
      if ((b.dependsOnBranchIds ??= []).includes(dep.id)) continue;
      if (s._isMaterialized(b) || !b.nodes.every(untouched)) fail('已开工分支不能追溯修改前置关系，请新建分支');
      b.dependsOnBranchIds.push(dep.id);
      added.push(dep.title);
    }
    const previous = c.type==='edit' ? b.nodes.find(n=>n.id===c.nodeId) : null;
    if (c.type==='edit') {
      if (!previous || !untouched(previous) || edits.has(id+'/'+c.nodeId) || !original.get(id)?.nodes.some(n=>n.id===c.nodeId))
        fail('只能修改未执行且未重复指定的原有节点，请改为追加节点');
      edits.add(id+'/'+c.nodeId);
    }
    if (s._isMaterialized(b) || b.nodes.some(n=>!untouched(n))) impacts.add('「'+b.title+'」已有开发记录，本次只更新待办，应用后不可整批撤销');
    const before = previous && {title:previous.title,goal:previous.goal,scope:previous.scope};
    if (previous) {
      if (b.nextTarget===previous.title) b.nextTarget=node.title;
      Object.assign(previous,node,{scopeBasis:'repository-root',updatedAt:new Date().toISOString()});
    }
    b.updatedAt = new Date().toISOString();
    await stage._writeJson(stage._file('branches.json'),data);
    const saved = previous || await stage.addNode({branchId:id,...node,confirmScopePrefix:true});
    const module = (await stage._loadModules()).modules.find(m=>m.id===b.moduleId);
    const scopeWarnings = inspectScope(node.scope);
    rows.push({type:c.type,branchId:id,title:b.title,gitBranch:b.gitBranch,module:module.name,
      branchGoal:b.goal,contract:b.contract,nodeId:saved.id,node,before,reason,added,
      ...(scopeWarnings.length ? {scopeWarnings} : {})});
    touched.add(id);
  }
  const {data} = await stage._loadBranches();
  validateGraph(data.branches);
  const graph = data.branches.filter(b=>touched.has(b.id)).map(b=>({
    id:b.id,title:b.title,gitBranch:b.gitBranch,version:b.version,role:b.role,derivedFromBranchId:b.derivedFromBranchId,
    dependsOnBranchIds:b.dependsOnBranchIds || [],moduleId:b.moduleId
  }));
  return {stage,files,rows,graph,impacts:[...impacts],touched};
}

function diff(before,after) {
  const old = new Map(before.map(x=>[x.id,x]));
  return after.filter(x=>!old.has(x.id)||digest(old.get(x.id))!==digest(x)).map(x=>({
    id:x.id,before:old.get(x.id) || null,after:digest(x)
  }));
}

export async function recordBatch(s,stage,{id,summary,rows,kind='incremental'}) {
  const log = await ledger(s);
  const {data} = await stage._loadBranches();
  const branches = diff((await s._loadBranches()).data.branches,data.branches);
  const modules = diff((await s._loadModules()).modules,(await stage._loadModules()).modules);
  const sessions = [];
  for (const b of branches) {
    const before = await s._readJson(s._branchFile(b.id));
    if (!b.before && before) fail('发现已有同名分支会话，请人工核对');
    const after = await stage._readJson(s._branchFile(b.id));
    // Never duplicate a running or delivered conversation in the batch log.
    const started=b.before && (s._isMaterialized(b.before) || b.before.nodes.some(n=>!untouched(n)));
    sessions.push({id:b.id,before:started ? null : before,after:digest(after),started:!!started});
  }
  const goal = await s._loadGoal();
  const updated = await stage._loadGoal();
  if (kind==='incremental' && goal.modules) {
    const version=(await stage._loadVersions()).currentVersionId;
    const current=(await stage._loadModules()).modules;
    updated.modules=goal.modules.map(m=>modules.some(d=>d.id===m.id) ? current.find(x=>x.id===m.id) : m);
    for (const m of current) if (m.version===version && modules.some(d=>!d.before && d.id===m.id)) updated.modules.push(m);
    await stage._writeJson(s._file('goal.json'),updated);
  }
  log.batches.push({id,kind,summary,rows,at:new Date().toISOString(),branches,modules,sessions,
    goalBefore:goal.modules ?? null,goalAfter:digest(updated.modules ?? null),version:(await stage._loadVersions()).currentVersionId});
  log.draft=null;
  await stage._writeJson(s._file(file),log);
}

async function validateUndo(s,state,batch) {
  if (!batch || batch.undoneAt || !batch.branches.length) fail('没有可用的批次快照，请人工核对历史记录');
  if (batch.sessions.some(x=>x.started)) fail('批次涉及已开工分支，请保留开发记录并人工核对');
  if (batch.sessions.length!==batch.branches.length || batch.sessions.some(item=>!/^b-[a-z0-9]+-[a-f0-9]+$/.test(item.id) ||
      !batch.branches.some(b=>b.id===item.id))) fail('批次快照不完整，请人工核对');
  if (batch.version!==state.version) fail('批次所属版本已变化，请切换到对应活跃版本');
  const ids=new Set(batch.branches.map(d=>d.id));
  for (const b of state.data.branches) {
    if (!ids.has(b.id) && deps(b).some(id=>ids.has(id)))
      fail('批次外下游「'+b.title+'」仍依赖本批次，请先核对依赖');
  }
  const refs = new Set((await text(s.root,['for-each-ref','--format=%(refname:strip=2)','refs/heads'])).toLowerCase().split(/\r?\n/));
  const worktrees = await text(s.root,['worktree','list','--porcelain']);
  const checked = new Map();
  for (const delta of batch.branches) {
    const b=state.data.branches.find(x=>x.id===delta.id);
    if (!b) fail('分支已被移除，请人工核对');
    const planned = plannedTree(s.root, b);
    const dir = path.dirname(planned);
    if (!checked.has(dir)) {
      await checkLocalPath(s.root, dir, {directory:true});
      checked.set(dir, await readdir(dir).catch(e=>{if(e.code==='ENOENT')return [];throw e;}));
    }
    if (s._isMaterialized(b) || b.worktreePath || b.baseSha || b.materializedAt || refs.has(b.gitBranch.toLowerCase()) ||
        checked.get(dir).some(d=>ownsName(planned, path.join(dir,d))) || worktrees.includes(planned.split(path.sep).join('/')))
      fail('「'+b.title+'」已有 Git 资源或工作树，禁止撤销');
    if (running(s,b) || b.status!=='active' || b.merge || b.stageReports?.length ||
        b.nodes.some(n=>!untouched(n))) fail('「'+b.title+'」已有执行历史或开发成果，禁止撤销');
    if ((await readdir(s._file('artifacts/'+artifactSegment(b.id))).catch(e=>{if(e.code==='ENOENT')return [];throw e;})).length)
      fail('「'+b.title+'」已有归档成果，禁止撤销');
    if (digest(b)!==delta.after) fail('「'+b.title+'」已被后续修改，请人工核对');
    const session=await s._readJson(s._branchFile(b.id));
    if (digest(session)!==batch.sessions.find(x=>x.id===b.id)?.after ||
        session?.events?.some(e=>!['branch_created','node_added','plan_updated'].includes(e.type)))
      fail('分支会话存在后续修改或执行记录，禁止撤销');
  }
  for (const d of batch.modules) {
    const current=state.modules.modules.find(m=>m.id===d.id);
    if (!current || digest(current)!==d.after) fail('受影响模块已有后续修改，禁止撤销');
  }
  if (batch.goalAfter!==digest(state.goal.modules ?? null)) fail('目标模块清单已有后续变化，请先核对');
  if (batch.kind==='initial' && (state.data.branches.length!==ids.size ||
      state.modules.modules.length!==batch.modules.length || state.goal.initialPlanId!==batch.id ||
      (await s._readJson(s._file('auto-plan.json')))?.id!==batch.id)) fail('首次规划已有后续记录，不能整体撤销');
}

async function undo(s,state,log,batch) {
  await validateUndo(s,state,batch);
  const restore=(current,deltas)=>current.flatMap(item=>{
    const d=deltas.find(x=>x.id===item.id);
    return !d ? [item] : d.before ? [d.before] : [];
  });
  const {stage,files}=stagePlan(s);
  state.data.branches=restore(state.data.branches,batch.branches);
  state.modules.modules=restore(state.modules.modules,batch.modules);
  validateGraph(state.data.branches);
  for (const session of batch.sessions) files.set(s._branchFile(session.id),session.before);
  if (batch.goalBefore===null) delete state.goal.modules;
  else state.goal.modules=batch.goalBefore;
  if (batch.kind==='initial') {
    delete state.data.initialPlanId;
    delete state.goal.initialPlanId;
    const plan=await s._readJson(s._file('auto-plan.json'));
    delete plan.result;
    plan.status='cancelled';
    await stage._writeJson(s._file('auto-plan.json'),plan);
  }
  batch.undoneAt=new Date().toISOString();
  log.draft=null;
  files.set(s._file('goal.json'),state.goal);
  files.set(s._file('branches.json'),state.data);
  files.set(s._file('modules.json'),state.modules);
  files.set(s._file(file),log);
  await commitPlan(s,files,{existingSessions:new Set(batch.sessions.map(x=>s._branchFile(x.id)))});
  return {status:'undone',batchId:batch.id};
}

function draftChecksum({checksum,...approved}) {
  return digest(approved);
}

function describe(rows) {
  return rows.map(r=>[({create:'新增分支',add:'追加节点',edit:'修改节点'})[r.type],
    r.module+' / '+r.title+' · '+r.node.title,r.added.length?'新增前置 '+r.added.join('、'):'',
    r.reason,'验收 '+r.node.goal,'允许路径（Git 仓库根相对） '+r.node.scope.join('、'),
    ...(r.scopeWarnings ?? []).map(w=>w.reason)].filter(Boolean).join(' · ')).join('\n');
}

export async function changePlan(s,input,normalizeScope,inspectScope) {
  const {action,projectId:pid,planId,revision}=input;
  if (['discussion','clarify'].includes(action)) return {status:action};
  const log=await ledger(s);
  const d=log.draft;
  if (action!=='context' && (pid!==log.projectId || input.projectRoot!==s.root)) fail('请指定当前项目 ID 和根目录，重新获取规划上下文');
  if (['adjust','cancel','confirm','undo'].includes(action)) {
    if (!d || d.id!==planId || d.revision!==revision || d.projectId!==pid || d.projectRoot!==s.root)
      fail('草稿已过期、已取消或已处理，请刷新');
    if (action!=='cancel' && d.checksum!==draftChecksum(d)) fail('草稿内容发生变化，请取消后重新提交');
    if (action==='cancel') {
      log.draft=null;
      await s._writeJson(s._file(file),log);
      return {status:'cancelled'};
    }
    if ((action==='undo')!==(d.kind==='undo')) fail('草稿类型不匹配，请检查操作');
  } else if (action!=='context' && d) fail('项目已有待确认差异，请调整或取消当前草稿');
  const state=await snapshot(s);
  if (action==='context') {
    return {projectId:log.projectId,projectRoot:s.root,scopeBase:'所有允许路径以 projectRoot（项目 Git 仓库根目录）为基准；仅真实同名子目录才保留项目名前缀。',base:state.base,goal:state.goal.title,
      ...(await changeView(s)),outline:(await s._repoOutlineUnsafe()).slice(0,5000),
      branches:state.data.branches.map(b=>({id:b.id,title:b.title,gitBranch:b.gitBranch,moduleId:b.moduleId,
        module:state.modules.modules.find(m=>m.id===b.moduleId)?.name,version:b.version,status:b.status,
        goal:b.goal?.slice(0,400),contract:b.contract?.slice(0,600),dependsOn:deps(b),running:running(s,b),
        nodes:b.nodes.map(n=>({id:n.id,title:n.title,status:n.status,editable:untouched(n),scope:n.scope,goal:n.goal?.slice(0,300)}))}))};
  }
  const batch=log.batches.find(b=>b.id===(d?.batchId || input.batchId));
  if (action==='undoPreview') {
    await validateUndo(s,state,batch);
    log.draft={id:randomUUID(),revision:1,kind:'undo',batchId:batch.id,projectRoot:s.root,projectId:pid,
      base:state.base,summary:'撤销以下变更 · '+batch.summary,rows:batch.rows,graph:[],impacts:[]};
  } else if (action==='undo') {
    if (input.confirmed!==true) fail('请先确认撤销预览');
    if (d.base!==state.base) fail('撤销预览已过期，请取消后重新预览');
    return undo(s,state,log,batch);
  } else if (action==='confirm') {
    if (input.confirmed!==true || (d.impacts.length && input.acceptImpact!==true)) fail('请先向用户说明影响并取得明确确认');
    if (d.base!==state.base) fail('路线图或任务状态已变化，草稿过期，请重新获取上下文并调整');
    const result=await build(s,state,d.changes,normalizeScope,inspectScope);
    if (result.rows.some(row=>row.scopeWarnings?.length) && input.confirmScopePrefix!==true)
      fail('请调整疑似重复的项目目录前缀，或明确确认保留同名子目录后再确认变更');
    const comparable=rows=>rows.map(({branchId,...row})=>row);
    if (digest(comparable(result.rows))!==digest(comparable(d.rows)) || digest(result.impacts)!==digest(d.impacts))
      fail('差异已变化，请重新预览');
    await recordBatch(s,result.stage,{id:d.id,summary:d.summary,rows:result.rows});
    const existingSessions=new Set(state.data.branches.filter(b=>result.touched.has(b.id)).map(b=>s._branchFile(b.id)));
    await commitPlan(s,result.files,{existingSessions});
    return {status:'applied',batchId:d.id,summary:d.summary,rows:result.rows};
  } else if (['propose','adjust'].includes(action)) {
    if (input.base!==state.base) fail('路线图上下文过期，请重新读取 context');
    const summary=required(input.message,'具体开发需求');
    const result=await build(s,state,input.changes,normalizeScope,inspectScope);
    log.draft={id:d?.id || randomUUID(),revision:(d?.revision || 0)+1,kind:'incremental',
      projectRoot:s.root,projectId:pid,base:state.base,summary,changes:input.changes,
      rows:result.rows,graph:result.graph,impacts:result.impacts};
  } else fail('请选择有效的规划操作');
  log.draft.checksum=draftChecksum(log.draft);
  await s._writeJson(s._file(file),log);
  return {...log.draft,description:describe(log.draft.rows)};
}
