import path from 'node:path';
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { checkLocalPath, projectId } from './project-registry.js';
import { RoadmapError } from './errors.js';
import { text } from './git.js';

const invalid = () => { throw new RoadmapError('CONFLICT', '工作树路径、分支或 Git 仓库不匹配，请检查项目目录和分支现场'); };

// This prefix is for humans only. The full project identity and the Git
// backlink below are authoritative, including when two slugs collide.
export function managedDir(root) {
  const slug = Array.from(path.basename(root).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')).slice(0, 4).join('') || 'git';
  return path.join(root, '.ai-roadmap', 'p' + projectId(root).slice(5, 8) + '-' + slug);
}

export function plannedTree(root, branch) {
  if (!/^b-[\w-]+$/.test(branch?.id) || (branch.projectId && branch.projectId !== projectId(root))) invalid();
  if (branch.worktreeSlot == null) return path.join(root, '.ai-roadmap', 'worktrees', branch.id);
  if (branch.projectId !== projectId(root) || !Number.isSafeInteger(branch.worktreeSlot) || branch.worktreeSlot < 1) invalid();
  return path.join(managedDir(root), 'b' + String(branch.worktreeSlot).padStart(2, '0'));
}

export function ownsName(planned, candidate) {
  return candidate === planned || (candidate.startsWith(planned + '-') && /^-[1-9]\d*$/.test(candidate.slice(planned.length)));
}

export function treeParts(root, branch) {
  const wt = branch.worktreePath;
  if (typeof wt !== 'string' || !ownsName(plannedTree(root, branch), wt)) invalid();
  return path.relative(root, wt).split(path.sep);
}

async function readPointer(root, file, prefix = '') {
  await checkLocalPath(root, file);
  const info = await lstat(file);
  if (!info.isFile() || info.size > 131072) invalid();
  const raw = (await readFile(file, 'utf8')).trimEnd();
  if (!raw.startsWith(prefix) || /[\r\n\0]/.test(raw)) invalid();
  return path.resolve(path.dirname(file), raw.slice(prefix.length));
}

// Check both gitfiles before invoking Git. A copied .git file may otherwise
// report a valid common dir and branch even though it belongs to a sibling.
export async function assertTree(root, branch) {
  const wt = branch.worktreePath;
  treeParts(root, branch);
  try {
    if (path.relative(root, await realpath(root))) invalid();
    await checkLocalPath(root, wt, {directory:true});
    const common = path.join(root, '.git');
    const pointer = path.join(wt, '.git');
    const admin = await readPointer(root, pointer, 'gitdir: ');
    if (path.relative(path.join(common, 'worktrees'), path.dirname(admin))) invalid();
    const [back, commonPointer] = await Promise.all([
      readPointer(root, path.join(admin,'gitdir')), readPointer(root, path.join(admin,'commondir')),
      checkLocalPath(root, path.join(admin,'HEAD')),
    ]);
    if (path.relative(pointer, back) || path.relative(common, commonPointer)) invalid();
    // Resolve the commit and its symbolic ref in the same worktree check.
    const [top, actual, head, ref] = (await text(wt, [
      'rev-parse','--path-format=absolute','--show-toplevel','--git-common-dir','HEAD','--symbolic-full-name','HEAD',
    ])).split(/\r?\n/);
    if (!top || !actual || !head || path.relative(wt, top) || path.relative(common, actual) || ref !== 'refs/heads/' + branch.gitBranch) invalid();
    return head;
  } catch (error) {
    if (error.code === 'ENOENT') throw new RoadmapError('WORKTREE_MISSING', '分支「' + branch.title + '」的 worktree 不存在或登记缺失，请检查原目录');
    if (['EBUSY','EACCES','EPERM'].includes(error.code)) throw new RoadmapError('CONFLICT', '工作目录被占用或没有读取权限，请释放占用后重试');
    throw error;
  }
}

export async function reserveTree(root, planned) {
  const dir = path.dirname(planned);
  await checkLocalPath(root, dir, {directory:true});
  await mkdir(dir, {recursive:true});
  await checkLocalPath(root, dir, {directory:true});
  for (let n=1; n<=1000; n++) {
    const candidate = n === 1 ? planned : planned + '-' + n;
    try {
      // Atomic reservation also rejects dangling links and empty user folders.
      await mkdir(candidate);
      await checkLocalPath(root, candidate, {directory:true});
      return candidate;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw new RoadmapError('CONFLICT', '短目录被占用，请在环境检查中核对已有工作目录');
}
