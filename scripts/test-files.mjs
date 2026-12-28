import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile, symlink, link, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gitOk, text } from '../lib/git.js';
import { projectId } from '../lib/project-registry.js';
import { RoadmapService } from '../lib/roadmap-service.js';
import { isVisiblePath, projectFiles, redactSecrets, safeBranchDiff } from '../lib/project-files.js';

const app = 'src/app.js';
const identity = ['TaskFlow', '商城项目', 'TaskFlow'];
const marker = ['A1c65a', 'B2d76b', 'C3e87c'];
const head = cwd => text(cwd, ['rev-parse', 'HEAD']);
const commit = async (cwd, message) => {
  await gitOk(cwd, ['add', '--', 'src']);
  await gitOk(cwd, ['commit', '--no-verify', '-m', message]);
  return head(cwd);
};
async function scratch(t) {
  const parent = await realpath(tmpdir());
  const base = await mkdtemp(path.join(parent, 'vf-'));
  t.after(async () => {
    assert.equal(path.dirname(base), parent);
    assert.equal(await realpath(base), base);
    assert.match(path.basename(base), /^vf-[\w-]+$/);
    await rm(base, { recursive: true, force: true, maxRetries: 4 });
  });
  return base;
}

// A real Git repository, real Visible Git logical branch and worktree. Only the
// report producer is a fixture. No model, personal session or desktop is used.
async function fixture(parent, i = 0) {
  const root = path.join(parent, 'set ' + i, identity[i]);
  const id = marker[i], sessionId = 'session-' + id;
  const service = new RoadmapService({ root, controllerProvider: async () => ({ sessionId }) });
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, app), 'main-' + id + '\n');
  await writeFile(path.join(root, 'src/removed.md'), 'obsolete-' + id + '\n');
  await gitOk(root, ['init', '-b', 'main']);
  const baseSha = await commit(root, 'main-' + id);
  await service.setGoal({ title: identity[i], objective: '登录功能 ' + id });
  const planned = await service.createBranch({ title: '登录功能', gitBranchName: 'feat/login', goal: '登录' });
  const node = await service.addNode({ branchId: planned.id, title: '登录', goal: '实现登录', scope: ['src/**'] });
  const { data } = await service._loadBranches();
  const branch = data.branches[0];
  await service._materializeBranchUnsafe(data, branch);
  const cwd = branch.worktreePath;
  await writeFile(path.join(cwd, app), 'first-' + id + '\n');
  await rm(path.join(cwd, 'src/removed.md'));
  const image = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
  Buffer.from(id, 'hex').copy(image, 13);
  await writeFile(path.join(cwd, 'src/icon.gif'), image);
  const headSha = await commit(cwd, 'first-' + id);
  const report = {
    id: 'sr-' + id, runId: 'r-' + id, controllerSessionId: sessionId, branchId: branch.id, nodeId: node.id,
    text: 'first-' + id, snapshot: { headSha, baseSha, clean: true, files: [
      { path: app, status: 'M' }, { path: 'src/icon.gif', status: 'A' }, { path: 'src/removed.md', status: 'D' },
    ] },
  };
  branch.stageReports = [report];
  await service._writeJson(service._file('branches.json'), data);
  await writeFile(path.join(cwd, app), 'current-' + id + '\n');
  await commit(cwd, 'current-' + id);
  const context = { projectId: projectId(root), projectRoot: root, sessionId, branchId: branch.id };
  const request = (op, input = {}) => projectFiles(service, { ...context, op, ...input });
  return { root, cwd, id, branch, service, context, request, report, image, data };
}

test('Files: concealed names, path aliases and embedded credentials', () => {
  for (const value of ['src/app.js', '目录 1/单元 测试.ts', '.gitignore', 'src/token-usage.js'])
    assert.equal(isVisiblePath(value), true, value);
  for (const value of [
    '..', '/etc/passwd', 'src/../app.js', './a', 'a//b', 'a\\b', 'app.js:secret', 'NUL.txt', 'COM1',
    'C:/a', '//server/test', '%2e%2e/file', 'A~1/key', 'dir /file', '.GIT/HEAD', '.Ai-RoadMap/workspace.json',
    '.env', 'dir/.env.test', 'private.key', '.ssh/id_ed25519', '.npmrc', 'credentials.json', 'private_key.json',
    'tokens.yaml', 'client-secret-dev.json', 'foo.p12', 'wallet.kdbx', '.dsh/credentials.yml',
  ]) assert.equal(isVisiblePath(value), false, value);
  assert.doesNotMatch(redactSecrets([
    'Authorization: Bearer masked-value', 'https://user:masked-value@localhost', '{"api_key": "masked-value"}',
    '-----BEGIN RSA PRIVATE KEY-----\nmasked-value\n-----END RSA PRIVATE KEY-----', 'password = "masked-value with spaces"',
  ].join('\n')), /masked-value/);
});

test('Files: three repositories, duplicate titles, branch names and paths keep independent bytes and commits', async t => {
  const base = await scratch(t);
  const projects = await Promise.all(identity.map((_, i) => fixture(base, i)));
  assert.equal(new Set(projects.map(p => p.context.projectId)).size, 3);
  assert.equal(new Set(projects.map(p => p.branch.gitBranch)).size, 1);
  assert.equal(new Set(projects.map(p => p.report.snapshot.headSha)).size, 3);
  const opened = [];
  t.mock.method(childProcess, 'spawn', (command, args, options) => {
    assert.equal(options.shell, false);
    opened.push({ command, target: args.at(-1) });
    const child = new EventEmitter();
    child.unref = () => {};
    queueMicrotask(() => child.emit('spawn'));
    return child;
  });
  const pending = projects.map(async (project, i) => {
    const { request, id, report, context, image, root, cwd } = project;
    const other = projects[(i+1)%3];
    const source = await request('read', { path: app });
    assert.equal(source.content, 'current-' + id + '\n');
    assert.equal(source.branchId, context.branchId);
    assert.equal(source.projectId, context.projectId);
    assert.equal(source.sessionId, context.sessionId);
    assert.equal((await request('read', { path: app, branchId: null })).content, 'main-' + id + '\n');
    assert.equal((await request('read', { path: app, branchId: '@main' })).content, 'main-' + id + '\n');
    const historic = { path: app, reportId: report.id };
    const archived = await request('read', historic);
    assert.equal(archived.content, 'first-' + id + '\n');
    assert.equal(archived.historical, true);
    const oldDiff = await request('diff', historic);
    assert.match(oldDiff.diff, new RegExp('first-' + id));
    assert.doesNotMatch(oldDiff.diff, /current-/);
    const diff = await request('diff', { path: app });
    assert.ok(diff.diff.includes('-main-' + id) && diff.diff.includes('+current-' + id));
    const removed = await request('diff', { path: 'src/removed.md' });
    assert.ok(removed.diff.includes('-obsolete-' + id));
    const changes = await request('changes');
    assert.deepEqual(changes.entries.map(item => item.status), ['M', 'A', 'D']);
    assert.deepEqual((await request('search', { query: 'app.js' })).entries.map(entry => entry.path), [app]);
    assert.equal((await request('read', { path: 'src/icon.gif' })).dataUrl, 'data:image/gif;base64,' + image.toString('base64'));
    assert.equal((await request('read', { path: 'src/icon.gif', reportId: report.id })).dataUrl, 'data:image/gif;base64,' + image.toString('base64'));
    const records = await request('commits', { limit: 2 });
    assert.deepEqual(records.commits.map(item => item.subject), ['current-' + id, 'first-' + id]);
    assert.equal(records.nextOffset, 2);
    assert.equal((await request('commits', { offset: 2 })).commits[0].subject, 'main-' + id);
    await request('open', { path: 'src', editor: 'explorer' });
    assert.ok(opened.some(item => item.target === path.join(cwd, 'src')));
    assert.ok(!opened.some(item => item.target === root));
    for (const invalid of [
      { projectId: other.context.projectId }, { projectRoot: other.root }, { branchId: other.branch.id },
      { reportId: other.report.id }, { sessionId: '' }, { branchId: undefined }, { path: '../' + app },
    ]) await assert.rejects(request('read', { path: app, ...invalid }));
    await assert.rejects(request('open', { projectId: other.context.projectId }));
    await assert.rejects(request('open', { editor: 'anything' }));
    await assert.rejects(request('open', { reportId: report.id }));
    await assert.rejects(request('open', { path: '..' }));
    t.diagnostic(JSON.stringify({ project: identity[i], marker: id, branch: project.branch.gitBranch, report: report.id, head: source.head }));
  });
  await Promise.all(pending);
  assert.equal(opened.length, 3);
});

test('Files: restart and cleaned worktree preserve only the exact report snapshot', async t => {
  const { root, cwd, context, report, data, branch, service, id, request } = await fixture(await scratch(t));
  const dirty = { ...report, id:'sr-dirty', runId:'dirty', snapshot:{ ...report.snapshot, clean:false } };
  const legacy = { ...report, id:'sr-old', runId:'old', snapshot:null };
  branch.stageReports.push(dirty, legacy);
  await service._writeJson(service._file('branches.json'), data);
  await gitOk(root, ['worktree', 'remove', cwd]);
  const restarted = new RoadmapService({ root });
  const read = extra => projectFiles(restarted, { ...context, op:'read', path:app, ...extra });
  assert.equal((await read({ reportId:report.id })).content, 'first-' + id + '\n');
  assert.match((await request('diff', { path:app, reportId:report.id })).diff, new RegExp('first-' + id));
  await assert.rejects(read({}), /worktree|工作树/);
  await assert.rejects(read({reportId:dirty.id}), /归档|提交/);
  await assert.rejects(read({reportId:legacy.id}), /归档|提交/);
  await assert.rejects(read({reportId:report.id,path:'src/unreported.js'}));
  await assert.rejects(request('open', {editor:'explorer'}), /worktree|工作树/);
  assert.equal((await read({branchId:null})).content, 'main-' + id + '\n');
});

test('Files: nested repositories, traversal, junctions, hard links and wrong Git ownership fail closed', async t => {
  const parent = await scratch(t);
  const [a,b] = await Promise.all([fixture(parent,0), fixture(parent,1)]);
  const { cwd, request, service, data, branch } = a;
  await symlink(b.cwd, path.join(cwd, 'sibling'), process.platform==='win32' ? 'junction' : 'dir');
  await link(path.join(b.cwd, app), path.join(cwd, 'linked.txt'));
  await mkdir(path.join(cwd, 'inner'));
  await gitOk(path.join(cwd,'inner'), ['init', '-b', 'main']);
  await writeFile(path.join(cwd,'inner','foreign.txt'), b.id);
  const sensitive = ['.env', 'id_rsa', '.npmrc', 'credentials.json', 'private.pem'];
  for (const file of sensitive) await writeFile(path.join(cwd,file), 'must-stay-private');
  const listed = await request('list');
  assert.deepEqual(listed.entries.map(item=>item.path), ['src']);
  for (const file of [...sensitive,'.git','sibling/src/app.js','linked.txt','inner/foreign.txt','../a','src/.git/HEAD','src/../../app.js']) {
    await assert.rejects(request('read', { path:file }));
    await assert.rejects(request('diff', { path:file }));
  }
  assert.deepEqual((await request('search',{query:'foreign'})).entries,[]);
  for (const path of ['sibling','inner','.git','.ai-roadmap']) await assert.rejects(request('open',{path}));
  const original = branch.worktreePath;
  branch.worktreePath = b.cwd;
  await service._writeJson(service._file('branches.json'), data);
  await assert.rejects(request('read',{path:app}));
  await assert.rejects(request('open'));
  branch.worktreePath = original;
  await service._writeJson(service._file('branches.json'), data);
  const pointer = path.join(cwd, '.git');
  const own = await readFile(pointer);
  // Git for Windows marks its pointer hidden. Opening with 'w' would try to
  // create a normal file over it and fail before the ownership test begins.
  const replacePointer = async bytes => {
    const handle = await open(pointer, 'r+');
    try { await handle.truncate(0); await handle.writeFile(bytes); }
    finally { await handle.close(); }
  };
  await replacePointer(await readFile(path.join(b.cwd,'.git')));
  await assert.rejects(request('read',{path:app}));
  await assert.rejects(request('open'));
  await replacePointer(own);
  assert.equal((await request('read',{path:app})).content, 'current-' + a.id + '\n');
});

test('Files: non-default checkout, pagination, bounded previews, sanitized diffs and unchanged working tree', async t => {
  const { root, cwd, request, branch, service, id } = await fixture(await scratch(t));
  await gitOk(root, ['switch','-c','another']);
  await writeFile(path.join(root,app), 'another checkout\n');
  assert.equal((await request('read',{branchId:null,path:app})).content, 'another checkout\n');
  assert.equal((await request('read',{branchId:'@main',path:app})).content, 'main-' + id + '\n');
  assert.deepEqual((await request('list',{branchId:'@main'})).entries.map(item=>item.path),['src']);
  await assert.rejects(request('open',{branchId:'@main'}));
  await writeFile(path.join(cwd,'src/notice.js'), 'const token = "must-stay-private";\n');
  await writeFile(path.join(cwd,'.env'), 'must-stay-private');
  await writeFile(path.join(cwd,'src/data.bin'), Buffer.from([0,255,13,0]));
  await writeFile(path.join(cwd,'src/large.txt'), Buffer.alloc(256*1024+1,65));
  const before = await text(cwd, ['status', '--porcelain', '-uall']);
  assert.equal((await request('read',{path:'src/data.bin'})).kind, 'binary');
  assert.equal((await request('read',{path:'src/large.txt'})).kind, 'large');
  assert.doesNotMatch((await request('read',{path:'src/notice.js'})).content, /must-stay-private/);
  const live = await request('diff',{path:'src/notice.js'});
  assert.match(live.diff,/new file mode/);
  assert.doesNotMatch(live.diff,/must-stay-private/);
  const legacy = await safeBranchDiff(service,branch,branch.baseSha);
  assert.match(legacy.diff,/new file mode/);
  assert.doesNotMatch(legacy.diff,/must-stay-private|\.env/);
  const first = await request('list',{path:'src',limit:2});
  const next = await request('list',{path:'src',limit:2,offset:first.nextOffset});
  assert.equal(new Set([...first.entries,...next.entries].map(item=>item.path)).size,4);
  assert.equal(await text(cwd, ['status', '--porcelain', '-uall']), before);
});

test('Files: lazy browse benchmark with 5,000 entries and a dependency directory', async t => {
  const { cwd, request } = await fixture(await scratch(t));
  await mkdir(path.join(cwd, 'node_modules'));
  await writeFile(path.join(cwd, 'node_modules','needle-4999.txt'), 'ignored');
  const dir = path.join(cwd,'bulk');
  await mkdir(dir);
  for (let i=0;i<5000;i+=50) {
    await Promise.all(Array.from({length:50}, (_,j)=>writeFile(path.join(dir,'needle-'+(i+j)+'.txt'),'ok')));
  }
  const started = performance.now();
  const root = await request('list');
  const top = performance.now();
  const first = await request('list',{path:'bulk'});
  const shown = performance.now();
  const matches = await request('search',{query:'needle-4999'});
  const found = performance.now();
  assert.equal(root.entries.length,3);
  assert.equal(first.entries.length,80);
  assert.equal(first.nextOffset,80);
  assert.deepEqual(matches.entries.map(item=>item.path),['bulk/needle-4999.txt']);
  t.diagnostic(JSON.stringify({files:5000,firstPage:80,rootMs:Math.round(top-started),pageMs:Math.round(shown-top),searchMs:Math.round(found-shown)}));
});
