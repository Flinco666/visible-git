import { execFile } from 'node:child_process';
import { readFile, lstat } from 'node:fs/promises';
import path from 'node:path';

/**
 * Thin, shell-free Git adapter. Every call receives an explicit working tree.
 * Author identity is supplied through the environment for roadmap commits so
 * the user's global Git configuration is never changed.
 */
const BASE_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_PAGER: 'cat',
  GIT_OPTIONAL_LOCKS: '0',
  LC_ALL: 'C',
  GIT_AUTHOR_NAME: 'AI Roadmap',
  GIT_AUTHOR_EMAIL: 'ai-roadmap@local',
  GIT_COMMITTER_NAME: 'AI Roadmap',
  GIT_COMMITTER_EMAIL: 'ai-roadmap@local',
};

// When launched from e.g. a hook, inherited location overrides must never
// redirect an operation to another worktree or its index.
for (const key of Object.keys(BASE_ENV)) {
  if (/(?:_API_KEY|_TOKEN|_PASSWORD|_SECRET)$/i.test(key)) delete BASE_ENV[key];
  if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|QUARANTINE_PATH)$/i.test(key)) delete BASE_ENV[key];
}

export class GitError extends Error {
  constructor(args, result) {
    const detail = (result.stderr || result.stdout || '').trim().slice(0, 2400);
    super(`git ${args.filter((part) => part !== '-c' && !String(part).startsWith('core.')).slice(0, 4).join(' ')} 失败 (exit ${result.code})${detail ? `：${detail}` : ''}`);
    this.name = 'GitError';
    if (/too long|GIT_DIR.*too big|ENAMETOOLONG/i.test(detail)) this.message += '。路径超出 Git 可用范围，已保留现场。请缩短项目或文件路径并核对工作树后重试。';
    else if (/access is denied|permission denied|cannot lock ref|index\.lock|EBUSY|EPERM/i.test(detail)) this.message += '。请检查目录权限和文件占用，确认没有其他 Git 操作后重试。';
    this.code = 'GIT_FAILED';
    this.gitArgs = args;
    this.exitCode = result.code;
    this.stderr = result.stderr;
    this.stdout = result.stdout;
  }
}

export function git(cwd, args, options = {}) {
  const windows = process.platform === 'win32';
  const longCwd = windows && path.isAbsolute(cwd) && cwd.length >= 248;
  const fullArgs = [...(windows ? ['-c','core.longpaths=true'] : []),
    ...(longCwd ? ['-C', cwd] : []), '-c', 'core.quotepath=false', '-c', 'color.ui=false', ...args];
  return new Promise((resolve) => {
    let inputError;
    const child = execFile('git', fullArgs, {
      cwd: longCwd ? undefined : cwd,
      env: { ...BASE_ENV, ...(options.env ?? {}) },
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: options.maxBuffer ?? 32 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      error ??= inputError;
      let code = 0;
      if (error) code = typeof error.code === 'number' ? error.code : 1;
      resolve({ ok: !error, code, stdout: String(stdout ?? ''), stderr: String(stderr || error?.message || '') });
    });
    if (options.input != null && child.stdin) {
      // Git may close the pipe early, for example when the index is locked.
      child.stdin.on('error', error => { inputError = error; });
      child.stdin.end(options.input);
    }
  });
}

export async function gitOk(cwd, args, options = {}) {
  const result = await git(cwd, args, options);
  if (!result.ok && !(options.allowCodes ?? []).includes(result.code)) throw new GitError(args, result);
  return result;
}

export async function text(cwd, args, options = {}) {
  return (await gitOk(cwd, args, options)).stdout.trim();
}

export async function isRepo(cwd) {
  const result = await git(cwd, ['rev-parse', '--is-inside-work-tree']);
  return result.ok && result.stdout.trim() === 'true';
}

export async function repoRoot(cwd) {
  return text(cwd, ['rev-parse', '--show-toplevel']);
}

export async function refExists(cwd, ref) {
  return (await git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).ok;
}

export async function headSha(cwd) {
  return text(cwd, ['rev-parse', 'HEAD']);
}

export async function currentBranch(cwd) {
  return text(cwd, ['branch', '--show-current']);
}

export async function getDefaultBranch(cwd) {
  const remote = await git(cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  if (remote.ok) {
    const name = remote.stdout.trim().replace(/^origin\//, '');
    if (name) return name;
  }
  for (const name of ['main', 'master']) {
    if (await refExists(cwd, `refs/heads/${name}`)) return name;
  }
  return currentBranch(cwd);
}

export async function appendExclude(root, pattern = '.ai-roadmap/') {
  const { mkdir, readFile, writeFile } = await import('node:fs/promises');
  const infoDir = path.join(root, '.git', 'info');
  await mkdir(infoDir, { recursive: true });
  const file = path.join(infoDir, 'exclude');
  let current = '';
  try { current = await readFile(file, 'utf8'); } catch {}
  if (current.split(/\r?\n/).some((line) => line.trim() === pattern)) return;
  const prefix = current && !current.endsWith('\n') ? '\n' : '';
  await writeFile(file, `${current}${prefix}# AI Roadmap private state and worktrees\n${pattern}\n`, 'utf8');
}

export async function statusEntries(cwd) {
  const result = await gitOk(cwd, ['-c', 'status.renames=false', 'status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const tokens = result.stdout.split('\0');
  const entries = [];
  for (const token of tokens) {
    if (token.length < 4) continue;
    entries.push({ x: token[0], y: token[1], path: token.slice(3) });
  }
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

export async function hasTrackedChanges(cwd) {
  return (await statusEntries(cwd)).some((entry) => !(entry.x === '?' && entry.y === '?'));
}

export async function diffStatus(cwd, startSha) {
  if (!startSha) return [];
  const result = await gitOk(cwd, ['diff', '--no-renames', '--name-status', '-z', startSha, '--']);
  const tokens = result.stdout.split('\0').filter(Boolean);
  const changes = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) changes.push({ status: tokens[i][0], path: tokens[i + 1] });
  return changes;
}

function looksBinary(buffer) {
  const sample = buffer.subarray(0, Math.min(buffer.length, 8000));
  return sample.includes(0);
}

async function countUntrackedFile(absPath) {
  try {
    const info = await lstat(absPath);
    if (!info.isFile() || info.size > 8 * 1024 * 1024) return { additions: 0, deletions: 0, binary: true };
    const buffer = await readFile(absPath);
    if (looksBinary(buffer)) return { additions: 0, deletions: 0, binary: true };
    if (buffer.length === 0) return { additions: 0, deletions: 0, binary: false };
    const data = buffer.toString('utf8').replace(/\r\n/g, '\n');
    return { additions: data.endsWith('\n') ? data.split('\n').length - 1 : data.split('\n').length, deletions: 0, binary: false };
  } catch {
    return { additions: 0, deletions: 0, binary: true };
  }
}

/**
 * Changes made in a node's worktree relative to its start commit, including
 * WIP commits, uncommitted edits and untracked files.
 */
export async function changesSince(cwd, startSha) {
  const byPath = new Map();
  for (const change of await diffStatus(cwd, startSha)) {
    byPath.set(change.path, { path: change.path, status: change.status, additions: null, deletions: null, binary: false });
  }
  let numstat = '';
  if (startSha) {
    numstat = (await gitOk(cwd, ['diff', '--numstat', '--no-renames', '-z', startSha, '--'])).stdout;
  }
  for (const record of numstat.split('\0').filter(Boolean)) {
    const first = record.indexOf('\t');
    const second = record.indexOf('\t', first + 1);
    if (first < 0 || second < 0) continue;
    const added = record.slice(0, first);
    const deleted = record.slice(first + 1, second);
    const file = record.slice(second + 1);
    const change = byPath.get(file);
    if (!change) continue;
    change.additions = added === '-' ? 0 : Number(added);
    change.deletions = deleted === '-' ? 0 : Number(deleted);
    change.binary = added === '-' || deleted === '-';
  }
  for (const entry of await statusEntries(cwd)) {
    if (entry.x === '?' && entry.y === '?') {
      const counts = await countUntrackedFile(path.join(cwd, entry.path));
      byPath.set(entry.path, { path: entry.path, status: 'A', ...counts });
    }
  }
  const files = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  const totals = files.reduce((sum, item) => ({
    files: sum.files + 1,
    additions: sum.additions + (item.additions ?? 0),
    deletions: sum.deletions + (item.deletions ?? 0),
  }), { files: 0, additions: 0, deletions: 0 });
  return { files, total: totals };
}

/**
 * Lightweight variant for the status board: only paths are needed, so avoid
 * numstat and per-untracked-file line counting. Git's reads are independent.
 */
export async function changedFilesSince(cwd, startSha) {
  const [diffs, entries] = await Promise.all([
    startSha ? diffStatus(cwd, startSha) : Promise.resolve([]),
    statusEntries(cwd),
  ]);
  const names = new Set(diffs.map((change) => change.path));
  for (const entry of entries) {
    if (entry.x === '?' && entry.y === '?') names.add(entry.path);
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

export function formatChangeLine(change) {
  return `${change.status}\t${change.path}`;
}

export function splitIndexPaths(entries) {
  const seen = new Set(), conflicts = new Set();
  for (const entry of entries) {
    if ((entry.x !== ' ' && entry.x !== '?' && entry.y !== ' ') || seen.has(entry.path)) conflicts.add(entry.path);
    seen.add(entry.path);
  }
  return [...conflicts];
}

export async function stageAll(cwd, entries) {
  entries ??= await statusEntries(cwd);
  if (splitIndexPaths(entries).length) throw new Error('存在部分暂存或冲突，请先确认暂存内容');
  // Only the worktree column needs staging. After git rm or git mv the
  // old path is already absent from the index and cannot be added again.
  const paths = entries.filter(e => e.y !== ' ').map(e => e.path);
  // Keep one atomic index update without putting the path list on the command line.
  if (paths.length) await gitOk(cwd, ['--literal-pathspecs', 'add', '--pathspec-from-file=-', '--pathspec-file-nul'],
    { input: paths.join('\0') + '\0' });
}

export async function commitAll(cwd, title, paragraphs = []) {
  const args = ['commit', '--no-verify', '-m', title];
  for (const paragraph of paragraphs) if (paragraph) args.push('-m', paragraph);
  return gitOk(cwd, args);
}

export async function wipSnapshot(cwd, { message, archiveRef }) {
  const status = await statusEntries(cwd);
  if (status.length === 0) return null;
  await stageAll(cwd, status);
  const staged = await git(cwd, ['diff', '--cached', '--quiet']);
  if (staged.ok) return null;
  await commitAll(cwd, message);
  const sha = await headSha(cwd);
  if (archiveRef) await gitOk(cwd, ['update-ref', archiveRef, sha]);
  return sha;
}

/** Only plugin-owned checkpoints may be collapsed on explicit approval.
 * Unknown commits remain ancestors. The final merge still squashes the delivery. */
export async function squashNode(cwd, { startSha, message, body, checkpoints = [], files, expectedHead }) {
  const head = await headSha(cwd);
  if (head !== expectedHead || !(await git(cwd, ['merge-base', '--is-ancestor', startSha, head])).ok)
    throw new Error('分支基线或 HEAD 已改变，请重新审计');
  const commits = (await text(cwd, ['rev-list', startSha + '..' + head])).split('\n').filter(Boolean);
  const preserve = commits.some(sha => !checkpoints.includes(sha));
  // A reverted WIP path may still be dirty relative to HEAD. Compare the final tree to startSha below.
  await stageAll(cwd);
  const tree = await text(cwd, ['write-tree']);
  const staged = (await gitOk(cwd, ['diff', '--name-only', '--no-renames', '-z', startSha, tree])).stdout.split('\0').filter(Boolean);
  if (staged.length !== files.length || staged.some(file => !files.includes(file))) throw new Error('暂存区与审计不一致');
  if (!staged.length) return null;
  if (preserve && tree === await text(cwd, ['rev-parse', 'HEAD^{tree}'])) return head;
  const sha = await text(cwd, ['commit-tree', tree, '-p', preserve ? head : startSha, '-m', message, '-m', body]);
  if (head !== startSha) await gitOk(cwd, ['update-ref', 'refs/ai-roadmap/pre-approval/' + head, head]);
  await gitOk(cwd, ['update-ref', '-m', message, 'HEAD', sha, head]);
  return sha;
}

export async function mergeBase(cwd, left, right) {
  const result = await git(cwd, ['merge-base', left, right]);
  return result.ok ? result.stdout.trim() : null;
}

/** Check mergeability without touching either working tree (Git >= 2.38). */
export async function mergeTreePreview(cwd, targetSha, sourceSha) {
  const result = await git(cwd, ['merge-tree', '--write-tree', '--name-only', targetSha, sourceSha]);
  if (result.code === 0) {
    return { clean: true, files: [], tree: result.stdout.split(/\r?\n/)[0]?.trim() || null };
  }
  if (result.code === 1) {
    // Git >= 2.38: tree OID, then conflicted file names (one per line), then
    // a blank line and informational messages. Only the names are actionable.
    const lines = result.stdout.replace(/\r\n/g, '\n').split('\n');
    const files = [];
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) break;
      files.push(line);
    }
    return { clean: false, files: [...new Set(files)], tree: lines[0]?.trim() || null };
  }
  throw new GitError(['merge-tree'], result);
}

export async function shortSha(cwd, sha) {
  if (!sha) return '';
  const result = await git(cwd, ['rev-parse', '--short=8', sha]);
  return result.ok ? result.stdout.trim() : sha.slice(0, 8);
}
