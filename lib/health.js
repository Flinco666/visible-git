import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, constants, statfs, lstat } from 'node:fs/promises';
import { git } from './git.js';
import { checkProject, checkLocalPath } from './project-registry.js';
import { managedDir } from './worktrees.js';

const exec = promisify(execFile);
const fileSystems = new Map([
  [0xef53,'ext'], [0x58465342,'XFS'], [0x9123683e,'Btrfs'],
  [0x794c7630,'OverlayFS'], [0x01021994,'tmpfs'], [0x4d44,'FAT'],
]);
const can = (file, flags) => access(file,flags).then(()=>true,()=>false);

// Read-only capability hint. Never create test files, invoke an elevation
// prompt or infer that an individual user is allowed to create links.
async function fileSystem(root) {
  const info = await statfs(root);
  if (!info.bavail && info.blocks) return {status:'error', detail:'磁盘可用空间不足'};
  let name = fileSystems.get(info.type);
  if (process.platform === 'win32' && /^[A-Za-z]:\\/.test(root) && process.env.SystemRoot) {
    // Only a validated drive letter can vary. No project path or RPC text
    // reaches PowerShell. Avoid profiles and fail softly in restricted hosts.
    const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const query = '(Get-CimInstance Win32_LogicalDisk -Filter "DeviceID=\'' + root[0] + ':\'").FileSystem';
    const {stdout} = await exec(ps, ['-NoLogo','-NoProfile','-NonInteractive','-Command',query],
      {windowsHide:true,timeout:3500,maxBuffer:4096});
    if (/^[a-z0-9]{2,12}$/i.test(stdout.trim())) name = stdout.trim();
  }
  const supports = /^(NTFS|ext|XFS|Btrfs|OverlayFS|tmpfs)$/i.test(name);
  const links = supports ? '通常支持硬链接，未写入探测，实际权限以系统为准'
    : /^(exFAT|FAT32|FAT)$/i.test(name) ? '不支持硬链接，相关专项测试可能中断' : '硬链接能力未确认，未写入探测';
  return {status:supports?'ok':'warning',detail:(name || '未知文件系统') + ' · ' + links};
}

export async function health(service) {
  const checks = [];
  const add = (id,title,status,detail) => checks.push({id,title,status,detail});
  const finish = () => ({ checkedAt:new Date().toISOString(), checks, blocked:checks.some(c=>c.status==='error') });
  const root = service.root;
  let branches;
  try {
    const meta = await checkProject(root);
    branches = meta.branches?.branches ?? [];
    if (!Array.isArray(branches)) throw new Error();
    await checkLocalPath(root, managedDir(root), {directory:true});
    await checkLocalPath(root, path.join(root,'.git'), {directory:true});
  } catch {
    add('identity','项目目录','error','项目已移动、目录无效或归属不匹配。请核对原目录和项目登记。');
    return finish();
  }
  const disk = fileSystem(root).catch(()=>({status:'warning',detail:'文件系统或硬链接能力未知，未写入探测'}));
  const [read,write,version] = await Promise.all([
    can(root,constants.R_OK), can(root,constants.W_OK), git(root,['--version']),
  ]);
  const privateDir = path.join(root,'.ai-roadmap');
  const privateWritable = await lstat(privateDir).then(()=>can(privateDir,constants.R_OK|constants.W_OK),e=>e.code==='ENOENT');
  add('access','读写权限',read && write && privateWritable?'ok':'error',
    read && write && privateWritable?'项目和路线图目录权限预检通过，未写入文件':'请检查目录占用和项目读写权限');
  const match = /git version (\d+)\.(\d+)/i.exec(version.stdout);
  const modern = match && (+match[1]>2 || +match[1]===2 && +match[2]>=38);
  add('git','Git',!version.ok?'error':modern?'ok':'warning',!version.ok?'找不到可用的 Git，请检查 PATH':
    version.stdout.trim().slice(0,80) + (modern?'':'，建议使用 2.38 或更新版本以支持合并预览'));
  const max = branches.reduce((length,b) => Math.max(length, b.worktreePath?.length || b.plannedWorktreePath?.length || 0), managedDir(root).length+4);
  const risky = process.platform==='win32' && (max >= 200 || Buffer.byteLength(root) + 40 >= 240);
  add('paths','路径长度',risky?'warning':'ok','预计最长工作目录 ' + max + ' 个字符' +
    (risky?'，深层文件或 Git 管理目录仍可能超限，建议新项目选用更短的根目录':'，新分支使用项目内短目录'));
  if (version.ok) {
    const repo = await git(root,['rev-parse','--show-toplevel']);
    const hasRepo = await lstat(path.join(root,'.git')).then(()=>true,e=>e.code!=='ENOENT');
    const valid = repo.ok && hasRepo && !path.relative(root,repo.stdout.trim());
    const notStarted = !hasRepo && !repo.ok && !branches.some(b=>service._isMaterialized(b));
    add('repository','Git 仓库',valid?'ok':notStarted?'warning':'error',valid?'仓库根目录与项目一致':
      notStarted?'尚未初始化，首次开工时建立仓库':'仓库异常或正在使用上级仓库，已停止自动选择');
    if (valid) {
      const list = await git(root,['worktree','list','--porcelain','-z']);
      add('worktree','Git 工作树',list.ok?'ok':'error',list.ok?'可查询 Git 工作树登记':'无法查询工作树，请检查 Git 版本和仓库权限');
      const live = branches.filter(b=>service._isMaterialized(b) && b.status!=='merged');
      let missing=0;
      for (const b of live) {
        try { await service._assertWorktree(b); await access(b.worktreePath,constants.R_OK|constants.W_OK); }
        catch { missing++; }
      }
      const stale = list.stdout.includes('\0prunable ');
      add('trees','现有分支目录',missing?'error':stale?'warning':'ok',missing?
        missing + ' 个分支的目录、引用或访问权限异常，请核对现场。未清理文件':
        live.length + ' 个活动工作树通过核对' + (stale?'，Git 有残留登记，未自动清理':''));
    }
  }
  const fs = await disk;
  add('filesystem','文件系统与硬链接',fs.status,fs.detail);
  return finish();
}
