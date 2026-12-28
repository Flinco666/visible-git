import childProcess from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, open, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { RoadmapError } from './errors.js';
import { checkLocalPath, checkProject, projectId } from './project-registry.js';

const execFile = promisify(childProcess.execFile);
const MAX_TEXT = 256 * 1024;
const MAX_IMAGE = 4 * 1024 * 1024;
const MAX_DIFF = 60000;
const HEX = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const operations = new Set(['list', 'search', 'read', 'diff', 'changes', 'commits', 'open']);
const skipSearch = /^(node_modules|vendor|dist|build|coverage|target|__pycache__|\.next|\.cache|\.venv|venv)$/i;
const privatePart = /^(?:\.git|\.ai-roadmap|\.dsh(?:-git)?|\.vg|\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker|\.config|\.npmrc|\.yarnrc(?:\.yml)?|\.pypirc|\.netrc|_netrc|\.gitconfig|\.git-credentials|\.htpasswd|\.env(?:\..*)?|\.credentials?.*|id_(?:rsa|dsa|ed25519|ecdsa)(?:\..*)?|\.?secrets?|\.?credentials?|\.?tokens?|\.?passwords?|\.?authinfo|\.?keystore|\.?keychain|\.?keyring|\.?vault)(?:$|\.bak$)/i;
const privateFile = /(?:\.(?:pem|ppk|p8|p12|pfx|key|jks|keystore|kdbx|gpg|asc|ovpn|mobileprovision|sqlite3?|db|bundle)|(?:^|[._-])(?:client[_-]?secret|service[_-]?account|private[_-]?key|api[_-]?key|access[_-]?token|credentials?|passwords?|secrets?|tokens?|auth|cookies?)(?:[._-][^/]*)?\.(?:json|txt|jsonl|toml|xml|ini|config|ya?ml|properties|env|csv|bak))$/i;

// Relative POSIX paths are the only wire format. Validate before joining, never
// normalize user input first (Windows drive, ADS, DOS device and 8.3 aliases).
export function isVisiblePath(relative) {
  return typeof relative === 'string' && relative.length > 0 && relative.length <= 4096 &&
    relative.split('/').every(part => part && part.length <= 255 &&
      !/[\\:<>|"?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\ufffd]|[. ]$|%[a-f0-9]{2}|~\d+(?:\.|$)/i.test(part) &&
      !/^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part) &&
      !privatePart.test(part) && !privateFile.test(part));
}

export function redactSecrets(value) {
  return String(value ?? '')
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/gi, '[已隐藏私钥]')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1[已隐藏]@')
    .replace(/\b(?:Bearer|Basic)\s+[^\s"'<>]+/gi, '[已隐藏认证]')
    .replace(/\b(?:gh[pousr]_|github_pat_|sk[-_]|xox[baprs]-|AIza|AKIA|ASIA|glpat-|npm_)[A-Za-z0-9_+/=-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[已隐藏令牌]')
    .replace(/((?:password|passwd|pwd|passphrase|token|secret|api[_-]?key|access[_-]?key|private[_-]?key|authorization|cookie|密钥|密码|令牌)["']?\s*[:=]\s*)(?:"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[^\s,;}\]]+)/gi, '$1[已隐藏]');
}

function deny(message, code = 'CONFLICT') { throw new RoadmapError(code, message); }
const same = (a, b) => path.relative(a, b) === '';
const historyMissing = () => deny('本轮没有可核对的提交或归档，无法展示历史文件。', 'NOT_FOUND');

function validateInput(service, input) {
  if (input?.projectId !== projectId(service.root) ||
      (input.projectRoot !== undefined && input.projectRoot !== service.root) ||
      typeof input.sessionId !== 'string' || !/^session-[\w-]{1,200}$/.test(input.sessionId))
    deny('当前项目或会话不匹配，请重新打开文件。');
  const { op, branchId, reportId, path: relative = '', offset = 0, limit = 80 } = input;
  if (!operations.has(op) || (branchId !== null && branchId !== '@main' &&
      (typeof branchId !== 'string' || !/^b-[\w-]{1,160}$/.test(branchId))))
    deny('请选择项目或有效分支。', 'BAD_REQUEST');
  if (reportId != null && (!branchId || branchId === '@main' || typeof reportId !== 'string' ||
      !/^sr-[\w-]{1,220}$/.test(reportId) || !['read', 'diff', 'changes'].includes(op)))
    deny('阶段汇报仅允许查看对应的历史文件与差异。', 'BAD_REQUEST');
  if ((relative !== '' || op === 'read' || op === 'diff') && !isVisiblePath(relative))
    deny('此路径无效或包含受保护的文件。', 'BAD_REQUEST');
  if (!Number.isInteger(offset) || offset < 0 || offset > 100000 ||
      !Number.isInteger(limit) || limit < 1 || limit > 200)
    deny('分页参数无效。', 'BAD_REQUEST');
  if (op === 'search' && (typeof input.query !== 'string' || !input.query.trim() || input.query.length > 160))
    deny('请输入要查找的文件名。', 'BAD_REQUEST');
  return { relative, offset, limit };
}

// No shell, no caller-supplied revision, config, pathspec magic, diff helper or
// ambient Git routing. Keep blob reads binary and bound every Git response.
async function gitRead(cwd, args, { binary = false, maxBuffer = 4 * 1024 * 1024 } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  Object.assign(env, { GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' });
  try {
    const { stdout } = await execFile('git', [
      '--no-replace-objects', '--literal-pathspecs', '-c', 'core.longpaths=true', '-c', 'core.quotepath=false',
      '-c', 'core.fsmonitor=false', '-c', 'color.ui=false', ...args,
    ], { cwd, env, encoding: binary ? 'buffer' : 'utf8', maxBuffer, timeout: 15000, windowsHide: true });
    return stdout;
  } catch (error) {
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') deny('结果过大，请缩小查看范围。');
    if (error.code === 'ENOENT') deny('Git 或工作目录不可用，请查看环境检查。');
    deny('无法从本项目读取 Git 数据，请检查仓库、分支和工作目录。');
  }
}

async function identify(root, cwd, branch) {
  const common = path.join(root, '.git');
  await checkLocalPath(root, common, { directory: true });
  if (!(await lstat(common)).isDirectory() || !same(cwd, await realpath(cwd))) deny('项目仓库目录不匹配。');
  if (branch) await checkLocalPath(cwd, path.join(cwd, '.git'));
  const [top, gitCommon, gitDir, head, ref] = (await gitRead(cwd, [
    'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir',
    'HEAD', '--abbrev-ref', 'HEAD',
  ])).trimEnd().split(/\r?\n/);
  if (!HEX.test(head) || !ref || !same(cwd, top) || !same(common, gitCommon) ||
      (branch ? ref !== branch.gitBranch || !same(path.dirname(gitDir), path.join(common, 'worktrees')) : !same(common, gitDir)))
    deny('Git 目录、仓库或分支归属不匹配。');
  await checkLocalPath(root, gitDir, { directory: true });
  return { head, ref, gitDir };
}

// Do not enter the service write queue: even recovery and delivery retries are
// side effects. Resolve only against the requested project's persisted records.
async function resolveView(service, input) {
  const { root } = service;
  const metadata = await checkProject(root, input.projectId);
  if (!metadata.workspace && !metadata.branches && !metadata.goal) deny('项目记录已不存在，请重新选择项目。');
  let cwd = root, branch = null, report = null;
  if (input.branchId && input.branchId !== '@main') {
    const matches = metadata.branches?.branches?.filter(item => item.id === input.branchId);
    if (matches?.length !== 1) deny('当前项目中找不到唯一对应的分支。', 'NOT_FOUND');
    [branch] = matches;
    if (input.reportId != null) {
      const records = branch.stageReports?.filter(item => item.id === input.reportId && item.branchId === branch.id);
      if (records?.length !== 1 || !records[0].runId || !branch.nodes.some(node => node.id === records[0].nodeId))
        historyMissing();
      [report] = records;
    } else {
      await service._assertWorktree(branch);
      cwd = branch.worktreePath;
    }
  }
  const live = await identify(root, cwd, report ? null : branch);
  let { head, ref } = live;
  let historical = false, base = branch?.baseSha ?? head;
  if (report) {
    historical = true;
    ref = branch.gitBranch;
    const snapshot = report.snapshot;
    base = snapshot?.baseSha;
    head = snapshot?.clean === true ? snapshot.headSha : null;
    if (input.op !== 'changes' && !snapshot?.files?.some(file => file.path === input.path) &&
        !report.media?.some(item => item.id && item.relative === input.path))
      historyMissing();
    if (head && (!HEX.test(head) || !HEX.test(base))) historyMissing();
    if (head) {
      try { await gitRead(root, ['merge-base', '--is-ancestor', base, head]); }
      catch { head = null; }
    }
  } else if (input.branchId === '@main') {
    const names = (await gitRead(root, ['for-each-ref', '--format=%(refname:short)%00%(objectname)%00%(symref)',
      'refs/remotes/origin/HEAD', 'refs/heads/main', 'refs/heads/master'])).trimEnd().split(/\r?\n/).map(line => line.split('\0'));
    const origin = names.find(row => row[2]?.startsWith('refs/remotes/origin/'))?.[2].slice('refs/remotes/origin/'.length);
    const target = origin || ['main', 'master'].find(name => names.some(row => row[0] === name));
    if (!target) deny('未识别到本地主分支，请选择当前项目目录。');
    if (ref !== target) {
      ref = target;
      head = (await gitRead(root, ['rev-parse', '--verify', 'refs/heads/' + ref + '^{commit}'])).trim();
      historical = true;
      base = head;
    }
  }
  if (!report && (!HEX.test(base) || !HEX.test(head))) deny('分支基线无效，无法安全查看。');
  return { root, cwd, branch, report, live, head, ref, base, historical };
}

async function assertStillCurrent(view) {
  const actual = await identify(view.root, view.cwd, view.report ? null : view.branch);
  if (actual.head !== view.live.head || actual.ref !== view.live.ref || actual.gitDir !== view.live.gitDir)
    deny('工作目录或提交在读取期间发生变化，请刷新重试。');
}

async function exists(file) {
  try { await lstat(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function localTarget(cwd, relative, directory = false) {
  if (relative === '' && directory) return cwd;
  if (!isVisiblePath(relative)) deny('该路径受保护。');
  const file = path.join(cwd, relative);
  await checkLocalPath(cwd, file, { directory });
  let parent = cwd;
  for (const part of relative.split('/').slice(0, directory ? undefined : -1)) {
    parent = path.join(parent, part);
    if (await exists(path.join(parent, '.git')) || await exists(path.join(parent, '.ai-roadmap')))
      deny('此目录属于另一仓库或项目，请单独打开。');
  }
  return file;
}

function describe(file) {
  return { path: file, name: path.posix.basename(file), type: 'file' };
}

function page(entries, { offset, limit }, truncated = false) {
  const end = offset + limit;
  return { entries: entries.slice(offset, end), nextOffset: entries.length > end ? end : null, truncated };
}

// List a single directory on demand. Search is bounded and never descends into
// nested projects, dependency trees, links or private state.
async function browse(view, input, opts) {
  const { cwd, historical, head } = view;
  const search = input.op === 'search', query = input.query?.trim?.().toLowerCase();
  const queue = [opts.relative], entries = [];
  let scanned = 0, truncated = false;
  outer: for (let index = 0; index < queue.length; index++) {
    const directory = queue[index];
    if (index >= 500) { truncated = true; break; }
    const source = historical ? await treeEntries(cwd, head, directory) :
      await opendir(await localTarget(cwd, directory, true));
    for await (const item of source) {
      if (++scanned > 25000) { truncated = true; break outer; }
      const file = directory ? directory + '/' + item.name : item.name;
      const folder = item.isDirectory();
      if ((!folder && !item.isFile()) || !isVisiblePath(file)) continue;
      if (search && folder && skipSearch.test(item.name)) continue;
      if (search && !folder && !file.toLowerCase().includes(query)) continue;
      if (!historical) {
        const target = path.join(cwd, file);
        try {
          if (folder) {
            if (await exists(path.join(target, '.git')) || await exists(path.join(target, '.ai-roadmap'))) continue;
          } else if ((await lstat(target)).nlink !== 1) continue;
        } catch { continue; }
      }
      if (search && folder) { queue.push(file); continue; }
      entries.push({ ...describe(file), type: folder ? 'directory' : 'file' });
      if (entries.length > opts.offset + opts.limit) break outer;
    }
  }
  const result = page(entries, opts, truncated);
  result.entries.sort((a, b) => Number(a.type === 'file') - Number(b.type === 'file') || a.name.localeCompare(b.name));
  return result;
}

async function treeEntries(cwd, head, directory) {
  const result = await gitRead(cwd, ['ls-tree', '-z', directory ? head + ':' + directory : head]);
  return result.split('\0').filter(Boolean).map(line => ({
    name: line.slice(line.indexOf('\t') + 1),
    isDirectory: () => line.startsWith('040000 tree '),
    isFile: () => /^100(?:644|755) blob /.test(line),
  }));
}

const imageName = file => /\.(?:png|jpe?g|gif|webp)$/i.test(file);
const byteLimit = file => imageName(file) ? MAX_IMAGE : MAX_TEXT;
async function historicalFile(cwd, sha, relative) {
  if (!HEX.test(sha)) historyMissing();
  const line = await gitRead(cwd, ['ls-tree', '-lz', sha, '--', relative]);
  if (!line) return null;
  const match = /^100(?:644|755) blob ([a-f0-9]+)\s+(\d+)\t([^\0]+)\0$/.exec(line);
  if (!match || !HEX.test(match[1]) || match[3] !== relative) deny('无法预览链接、目录或子模块。');
  const size = Number(match[2]);
  if (size > byteLimit(relative)) return { size };
  const bytes = await gitRead(cwd, ['cat-file', 'blob', match[1]], { binary: true, maxBuffer: MAX_IMAGE + 1 });
  if (bytes.length !== size) deny('读取的文件不完整。');
  return { size, bytes };
}

async function currentFile(cwd, relative) {
  const file = await localTarget(cwd, relative);
  const info = await lstat(file, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || !same(file, await realpath(file))) deny('只能预览普通文件。');
  const size = Number(info.size);
  if (size > byteLimit(relative)) return { size };
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  const verify = async () => {
    const checked = await handle.stat({ bigint: true });
    if (info.dev !== checked.dev || info.ino !== checked.ino || info.size !== checked.size ||
        info.ctimeNs !== checked.ctimeNs || checked.nlink !== 1n || !checked.isFile())
      deny('读取期间文件发生变化，请重试。');
  };
  try {
    await verify();
    const bytes = Buffer.alloc(size);
    if ((await handle.read(bytes)).bytesRead !== size) deny('读取的文件不完整。');
    await verify();
    await localTarget(cwd, relative);
    return { size, bytes };
  } finally { await handle.close(); }
}

function preview(relative, { size, bytes }) {
  const common = { path: relative, size };
  if (!bytes) return { ...common, kind: 'large', message: '文件较大，仅预览不超过 256 KiB 的文本或 4 MiB 的图片。' };
  const magic = bytes.subarray(0, 12).toString('hex');
  let mime;
  if (/\.png$/i.test(relative) && magic.startsWith('89504e470d0a1a0a') && size >= 45 &&
      bytes.readUInt32BE(16) * bytes.readUInt32BE(20) <= 32000000 && bytes.subarray(-8).toString('hex') === '49454e44ae426082') mime = 'image/png';
  if (/\.jpe?g$/i.test(relative) && magic.startsWith('ffd8ff') && bytes.subarray(-2).toString('hex') === 'ffd9') mime = 'image/jpeg';
  if (/\.gif$/i.test(relative) && /^47494638(37|39)61/.test(magic) && size >= 14 &&
      bytes.readUInt16LE(6) * bytes.readUInt16LE(8) <= 32000000) mime = 'image/gif';
  if (/\.webp$/i.test(relative) && magic.startsWith('52494646') && magic.endsWith('57454250') &&
      bytes.readUInt32LE(4) === size - 8) mime = 'image/webp';
  if (mime) return { ...common, kind: 'image', dataUrl: 'data:' + mime + ';base64,' + bytes.toString('base64') };
  if (!imageName(relative) && !bytes.includes(0)) {
    try {
      const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return { ...common, kind: 'text', content: redactSecrets(content) };
    } catch { /* Only UTF-8 text is safe to render as code. */ }
  }
  return { ...common, kind: 'binary', message: '二进制文件、非 UTF-8 文本或不支持的图片格式。' };
}

async function readPreview(service, view, input) {
  const { report, cwd, historical, head } = view;
  const relative = input.path;
  if (!historical) return preview(relative, await currentFile(cwd, relative));
  if (head) {
    const file = await historicalFile(cwd, head, relative);
    if (file) return preview(relative, file);
  }
  const item = report?.media?.find(item => item.relative === relative && item.id);
  if (!item) historyMissing();
  const archive = await service.getArtifact({
    projectRoot: view.root, branchId: report.branchId, nodeId: report.nodeId,
    runId: report.runId, reportId: report.id, id: item.id,
  }, input.sessionId);
  const bytes = Buffer.from(archive.content, 'base64');
  return preview(relative, { size: bytes.length, bytes });
}

const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--no-renames'];
async function changed(view) {
  const { cwd, report, historical, base, head } = view;
  const rows = new Map();
  const add = (file, status) => {
    if (isVisiblePath(file)) rows.set(file, { ...describe(file), status: ['A','D'].includes(status) ? status : 'M' });
  };
  if (report) {
    if (!Array.isArray(report.snapshot?.files)) historyMissing();
    for (const entry of report.snapshot.files) add(entry.path, entry.status);
  } else if (!historical) {
    const [diff, extra] = await Promise.all([
      gitRead(cwd, [...diffArgs, '--name-status', '-z', base, '--']),
      gitRead(cwd, ['ls-files', '--others', '--exclude-standard', '-z']),
    ]);
    const parts = diff.split('\0');
    for (let i = 0; i + 1 < parts.length; i += 2) add(parts[i + 1], parts[i]);
    for (const file of extra.split('\0')) add(file, 'A');
  } else if (!head) historyMissing();
  return [...rows.values()].sort((a,b) => a.path.localeCompare(b.path));
}

function trimDiff(diff) {
  const safe = redactSecrets(diff);
  return { diff: safe.slice(0, MAX_DIFF), truncated: safe.length > MAX_DIFF };
}

async function fileDiff(view, relative) {
  if (!view.head || !HEX.test(view.base)) historyMissing();
  const { cwd, base, historical, head } = view;
  const before = await historicalFile(cwd, base, relative);
  let after;
  if (historical) after = await historicalFile(cwd, head, relative);
  else {
    try { after = await currentFile(cwd, relative); }
    catch (error) { if (error.code !== 'ENOENT') throw error; after = null; }
  }
  if (!before && !after) deny('该文件在变更前后均不存在。', 'NOT_FOUND');
  if ([before, after].some(file => file && preview(relative, file).kind !== 'text'))
    return { diff: '二进制文件或大文件不显示代码差异。', truncated: false };
  if (!before || !after) {
    const added = !before;
    const lines = (after ?? before).bytes.toString('utf8').replace(/\r\n/g, '\n').split('\n');
    if (lines.at(-1) === '') lines.pop();
    return trimDiff([
      'diff --git a/' + relative + ' b/' + relative,
      (added ? 'new' : 'deleted') + ' file mode 100644',
      '--- ' + (added ? '/dev/null' : 'a/' + relative), '+++ ' + (added ? 'b/' + relative : '/dev/null'),
      '@@ -' + (added ? '0,0 +1,' + lines.length : '1,' + lines.length + ' +0,0') + ' @@',
      ...lines.map(line => (added ? '+' : '-') + line), '',
    ].join('\n'));
  }
  const diff = await gitRead(cwd, [...diffArgs, '--no-color', '--unified=3', base, ...(historical ? [head] : []), '--', relative]);
  if (!historical) await localTarget(cwd, relative);
  return trimDiff(diff || '此文件暂无修改。');
}

async function commits(view, opts) {
  const { offset, limit, relative } = opts;
  if (relative && !view.historical) await localTarget(view.cwd, relative);
  const output = await gitRead(view.cwd, ['log', '-z', '--no-show-signature', '--format=%H%x00%cI%x00%s',
    '--skip=' + offset, '--max-count=' + (limit + 1), view.head, '--', ...(relative ? [relative] : [])]);
  const fields = output.split('\0'), rows = [];
  for (let i = 0; i + 2 < fields.length; i += 3) {
    if (!HEX.test(fields[i])) deny('提交记录格式不正确。');
    rows.push({ sha: fields[i], at: fields[i+1], subject: redactSecrets(fields[i+2]).slice(0, 400) });
  }
  return { commits: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
}

async function launcher(editor, root) {
  if (!['vscode', 'explorer'].includes(editor)) deny('不支持的打开方式。', 'BAD_REQUEST');
  const code = editor === 'vscode';
  if (process.platform === 'darwin') return ['/usr/bin/open', ...(code ? ['-a', 'Visual Studio Code'] : [])];
  if (process.platform === 'win32' && !code) return [path.join(process.env.SystemRoot, 'explorer.exe')];
  // A .cmd shim would require cmd.exe. Resolve the installed desktop executable
  // instead. Never run a tool from the selected project or a relative PATH item.
  const candidates = process.platform === 'win32' ? [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code', 'Code.exe'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Microsoft VS Code', 'Code.exe'),
    ...(process.env.PATH ?? '').split(path.delimiter)
      .filter(p => path.isAbsolute(p) && /[\\/]Microsoft VS Code[\\/]bin[\\/]?$/i.test(p))
      .map(p => path.join(p, '..', 'Code.exe')),
  ] : code ? ['/usr/bin/code','/usr/local/bin/code','/snap/bin/code'] : ['/usr/bin/xdg-open','/bin/xdg-open'];
  for (const candidate of candidates) {
    if (!candidate || !path.isAbsolute(candidate)) continue;
    try {
      const relative = path.relative(root, await realpath(candidate));
      if (!path.isAbsolute(relative) && !relative.startsWith('..' + path.sep)) continue;
      await access(candidate, constants.X_OK);
      return [candidate];
    } catch { /* Try the next known installation. */ }
  }
  deny(code ? '未找到可用的 VS Code 桌面程序。' : '此环境不支持打开系统文件夹。');
}

async function launch(view, input, opts) {
  if (view.historical) deny('历史提交没有可直接打开的工作目录。');
  const [command, ...args] = await launcher(input.editor ?? 'explorer', view.root);
  await assertStillCurrent(view);
  const target = await localTarget(view.cwd, opts.relative, true);
  if (!same(target, await realpath(target)) || !(await lstat(target)).isDirectory()) deny('不能打开该目录。');
  await new Promise((resolve, reject) => {
    const child = childProcess.spawn(command, [...args, target], {
      shell: false, detached: true, windowsHide: true, stdio: 'ignore',
    });
    child.once('error', () => reject(new RoadmapError('CONFLICT', '未能启动外部程序，请检查桌面环境。')));
    child.once('spawn', () => { child.unref(); resolve(); });
  });
  return { opened: true };
}

/** Caller has already authenticated a DSH owner and admitted the session. */
export async function projectFiles(service, input) {
  try {
    const opts = validateInput(service, input);
    const view = await resolveView(service, input);
    let result;
    switch (input.op) {
      case 'list': case 'search': result = await browse(view, input, opts); break;
      case 'read': result = await readPreview(service, view, input); break;
      case 'changes': result = page(await changed(view), opts); break;
      case 'diff': result = { path: opts.relative, ...await fileDiff(view, opts.relative) }; break;
      case 'commits': result = await commits(view, opts); break;
      case 'open': result = await launch(view, input, opts); break;
    }
    if (input.op !== 'open') await assertStillCurrent(view);
    return {
      projectId: input.projectId, sessionId: input.sessionId, branchId: input.branchId, reportId: input.reportId ?? null,
      head: view.head, ref: view.ref, historical: view.historical, ...result,
    };
  } catch (error) {
    if (error instanceof RoadmapError) throw error;
    if (error.code === 'ENOENT') deny('文件或工作目录已不存在，请刷新后重新选择。', 'NOT_FOUND');
    if (['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) deny('文件被占用或没有读取权限，请稍后重试。');
    deny('无法安全读取所选文件，请检查项目和分支状态。');
  }
}

/** Same path, link and credential policy for the pre-existing node diff. */
export async function safeBranchDiff(service, branch, base) {
  await service._assertWorktree(branch);
  const cwd = branch.worktreePath;
  const live = await identify(service.root, cwd, branch);
  if (!HEX.test(base)) deny('该节点没有可核对的基线。');
  const view = { root: service.root, cwd, branch, base, live, head: live.head, historical: false };
  const rows = await changed(view);
  let diff = '', truncated = false;
  for (const entry of rows.slice(0, 24)) {
    if (diff.length >= MAX_DIFF) { truncated = true; break; }
    const item = await fileDiff(view, entry.path);
    diff += item.diff + '\n';
    truncated ||= item.truncated;
  }
  await assertStillCurrent(view);
  return { diff: diff.slice(0, MAX_DIFF) || '当前节点暂无可预览的改动。', truncated: truncated || rows.length > 24 || diff.length > MAX_DIFF };
}
