import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, readdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gitOk, text } from '../lib/git.js';
import { health } from '../lib/health.js';
import { RoadmapService } from '../lib/roadmap-service.js';
import { projectId } from '../lib/project-registry.js';
import { managedDir, plannedTree } from '../lib/worktrees.js';

async function fixture(t) {
  const parent = await realpath(tmpdir());
  const base = await mkdtemp(path.join(parent, 'vw-'));
  t.after(async () => {
    assert.equal(path.dirname(base),parent);
    assert.equal(await realpath(base),base);
    assert.match(path.basename(base),/^vw-[\w-]+$/);
    await rm(base, {recursive:true,maxRetries:5,retryDelay:120});
  });
  const root = path.join(base, '商城 TaskFlow');
  await mkdir(root);
  await gitOk(root,['init','-b','main']);
  await writeFile(path.join(root,'app.txt'),'main');
  await gitOk(root,['add','--','app.txt']);
  await gitOk(root,['commit','--no-verify','-m','fixture']);
  const service = new RoadmapService({root});
  await service.setGoal({title:'目录测试',objective:'验证目录归属'});
  return service;
}
const branch = service => service.createBranch({title:'登录',goal:'登录',gitBranchName:'feat/login'});
async function start(service, id) {
  const {data} = await service._loadBranches();
  return service._materializeBranchUnsafe(data, data.branches.find(b=>b.id===id));
}

test('Windows paths: stable slots, duplicate labels, occupied folder, restart and read-only health', async t=>{
  const service = await fixture(t);
  const {root} = service;
  const first = await branch(service);
  const other = await branch(service);
  assert.equal(first.projectId,projectId(root));
  assert.notEqual(first.id,other.id);
  assert.notEqual(first.gitBranch,other.gitBranch);
  assert.equal(first.plannedWorktreePath,path.join(managedDir(root),'b01'));
  assert.equal(other.plannedWorktreePath,path.join(managedDir(root),'b02'));
  assert.ok(first.plannedWorktreePath.length < path.join(root,'.ai-roadmap','worktrees',first.id).length);
  await mkdir(first.plannedWorktreePath,{recursive:true});
  const occupied = path.join(first.plannedWorktreePath,'keep.txt');
  await writeFile(occupied,'existing');
  const a = await start(service,first.id);
  assert.equal(a.worktreePath,first.plannedWorktreePath+'-2');
  assert.equal(await readFile(occupied,'utf8'),'existing');
  const reloaded = new RoadmapService({root});
  const [persisted] = (await reloaded._loadBranches()).data.branches;
  await reloaded._assertWorktree(persisted);
  await assert.rejects(reloaded._assertWorktree({...persisted,worktreeSlot:2}),/不匹配/);
  await assert.rejects(reloaded._assertWorktree({...persisted,projectId:'other'}),/不匹配/);
  const before = () => Promise.all([text(root,['rev-parse','HEAD']),text(root,['status','--porcelain']),
    readdir(path.join(root,'.ai-roadmap')),readFile(path.join(root,'.git','config'),'utf8')]);
  const previous = await before();
  const checked = await health(reloaded);
  assert.equal(checked.blocked,false,JSON.stringify(checked));
  assert.ok(checked.checks.some(c=>c.id==='trees' && c.status==='ok'));
  assert.ok(checked.checks.some(c=>c.id==='filesystem'));
  assert.deepEqual(await before(),previous);
  // Worktree pointers are hidden files on Windows. Open the existing file
  // in-place, because CREATE_ALWAYS is rejected for hidden files.
  await writeFile(path.join(a.worktreePath,'.git'),'gitdir: ../other\n',{flag:'r+'});
  await assert.rejects(reloaded._assertWorktree(persisted),/不匹配/);
  assert.ok((await health(reloaded)).blocked);
});

test('Windows paths: legacy worktree, missing folder, moved pointer and junction stay isolated', async t=>{
  const service = await fixture(t);
  const {root} = service;
  const b = {id:'b-legacy',title:'旧分支',gitBranch:'feat/legacy'};
  b.worktreePath = plannedTree(root,b);
  await gitOk(root,['worktree','add','-b',b.gitBranch,b.worktreePath,'HEAD']);
  await service._assertWorktree(b);
  const copy = {...b,worktreePath:b.worktreePath+'-2'};
  await mkdir(copy.worktreePath);
  await writeFile(path.join(copy.worktreePath,'.git'),await readFile(path.join(b.worktreePath,'.git')));
  await assert.rejects(service._assertWorktree(copy),/不匹配/);
  await assert.rejects(service._assertWorktree({...b,worktreePath:b.worktreePath+'-3'}),/不存在/);
  const newBranch = await branch(service);
  await symlink(path.dirname(b.worktreePath),managedDir(root),process.platform==='win32'?'junction':'dir');
  await assert.rejects(start(service,newBranch.id),/不安全/);
  assert.equal(await readFile(path.join(b.worktreePath,'app.txt'),'utf8'),'main');
});

test('Windows paths: Git checks out files beyond 260 characters without changing repo configuration',async t=>{
  const service = await fixture(t);
  const {root} = service;
  const filename = 'deep-component/'.repeat(18)+'文字 and spaces.txt';
  await mkdir(path.dirname(path.join(root,filename)),{recursive:true});
  await writeFile(path.join(root,filename),'marker');
  const config = path.join(root,'.git','config');
  const initial = await readFile(config,'utf8');
  await gitOk(root,['add','--',filename]);
  await gitOk(root,['commit','--no-verify','-m','deep']);
  const b = await start(service,(await branch(service)).id);
  const target = path.join(b.worktreePath,filename);
  assert.ok(target.length > 260);
  assert.equal(await readFile(target,'utf8'),'marker');
  assert.equal(await text(b.worktreePath,['rev-list','--count','HEAD']),'2');
  assert.equal(await readFile(config,'utf8'),initial);
});
