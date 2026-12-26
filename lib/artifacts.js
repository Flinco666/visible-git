import path from 'node:path';
import { createHash } from 'node:crypto';
import { lstat, mkdir, open, realpath, writeFile, readdir } from 'node:fs/promises';

const digest = data => createHash('sha256').update(data).digest('hex');
const limit = 4 * 1024 * 1024;
const textTypes = new Set(['txt','md','js','jsx','ts','tsx','json','css','html','py','csv','vue','mjs','cjs','rs','go','java','yml','yaml','log','xml','svg']);
const imageTypes = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };

function mimeFor(name, bytes) {
  const ext = path.extname(name).slice(1).toLowerCase();
  if (textTypes.has(ext) && bytes.length <= 256 * 1024 && !bytes.includes(0)) {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return 'text/plain';
  }
  const magic = bytes.subarray(0, 12).toString('hex');
  if (ext === 'png' && magic === '89504e470d0a1a0a0000000d' && bytes.toString('ascii',12,16) === 'IHDR'
      && bytes.length >= 45 && bytes.readUInt32BE(16) * bytes.readUInt32BE(20) <= 32000000
      && bytes.subarray(-8).toString('hex') === '49454e44ae426082') return imageTypes.png;
  if (['jpg','jpeg'].includes(ext) && magic.startsWith('ffd8ff') && bytes.subarray(-2).toString('hex') === 'ffd9') return imageTypes.jpg;
  if (ext === 'webp' && magic.startsWith('52494646') && magic.endsWith('57454250')
      && bytes.readUInt32LE(4) === bytes.length - 8 && /^VP8[ LX]$/.test(bytes.toString('ascii',12,16))) return imageTypes.webp;
  if (ext === 'pdf' && bytes.subarray(0,5).toString('ascii') === '%PDF-') return 'application/pdf';
  if (['docx','xlsx','pptx'].includes(ext) && magic.startsWith('504b0304')) return 'application/octet-stream';
  throw new Error('格式不支持或文件损坏');
}

async function directory(root, parts, create = false) {
  let base = await realpath(root);
  for (const part of parts) {
    if (!part || /[\\/:<>|"?*\x00-\x1f]|[. ]$/.test(part)) throw new Error('非法路径');
    base = path.join(base, part);
    if (create) await mkdir(base).catch(e => { if (e.code !== 'EEXIST') throw e; });
    const info = await lstat(base);
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(base) !== base) throw new Error('目录不安全');
  }
  return base;
}

async function boundedRead(file) {
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1 || path.relative(file, await realpath(file))) throw new Error('文件不安全（链接或非普通文件）');
  if (info.size > limit) throw new Error('文件超过 4 MiB');
  const handle = await open(file, 'r');
  try {
    const current = await handle.stat();
    if (current.dev !== info.dev || current.ino !== info.ino || current.size !== info.size || current.nlink !== 1) throw new Error('文件已改变');
    const bytes = Buffer.alloc(info.size);
    if ((await handle.read(bytes)).bytesRead !== bytes.length) throw new Error('读取不完整');
    return bytes;
  } finally { await handle.close(); }
}

export function artifactSegment(id) { return 'id-' + digest(id).slice(0,24); }

function archiveDir(root, branch, node, run, create) {
  return directory(root, ['.ai-roadmap','artifacts', ...[branch,node,run].map(artifactSegment)], create);
}

export async function readSource(root, branch, relative) {
  try {
    const parts = relative.split('/');
    const leaf = parts.pop();
    const wt = path.basename(branch.worktreePath);
    if (path.join(root,'.ai-roadmap','worktrees',wt) !== branch.worktreePath || !leaf || /[:\\]/.test(leaf)) return {source:''};
    const dir = await directory(root,['.ai-roadmap','worktrees',wt,...parts]);
    return {source:(await boundedRead(path.join(dir,leaf))).subarray(0,128000).toString()};
  } catch { return {source:''}; }
}

export async function archiveArtifacts(root, branch, node, sources, allowed) {
  const items = [];
  let total = 0;
  // A worker may create evidence in the dedicated run directory but forget
  // to list it in the final receipt. Discover only direct files in that directory.
  const candidates = [...sources];
  if (node.run.captureDir && /^\.ai-roadmap\/captures\/[\w-]+$/.test(node.run.captureDir)) {
    try {
      const dir = await directory(root,['.ai-roadmap','worktrees',path.basename(branch.worktreePath),...node.run.captureDir.split('/')]);
      for (const entry of await readdir(dir,{withFileTypes:true})) if (entry.isFile())
        candidates.push(node.run.captureDir + '/' + entry.name);
    } catch { /* capture directory is optional */ }
  }
  const seen = new Set();
  for (const raw of [...new Set(candidates)].filter(value => typeof value === 'string' && value).slice(0,24)) {
    if (items.length >= 8) break;
    const name = path.basename(raw).slice(-150);
    try {
      const wt = path.resolve(branch.worktreePath);
      if (path.dirname(wt) !== path.join(root,'.ai-roadmap','worktrees') || !/^b-[\w-]+$/.test(branch.id)
          || !(path.basename(wt) === branch.id || path.basename(wt).startsWith(branch.id + '-'))) throw new Error('工作树不属于此分支');
      if (raw.split(/[\\/]/).includes('..') || /^[\\/]{2}/.test(raw)) throw new Error('路径越界');
      const relative = path.relative(wt, path.resolve(wt,raw)).split(path.sep).join('/');
      const parts = relative.split('/');
      const leaf = parts.pop();
      if (!leaf || /[:\\]|[. ]$/.test(leaf) || parts.includes('..') || parts.some(s => /^\.git$/i.test(s))) throw new Error('非法文件路径');
      if (seen.has(relative)) continue;
      seen.add(relative);
      const temporary = node.run.captureDir && parts.join('/') === node.run.captureDir;
      if (!temporary && !allowed.has(relative)) throw new Error('文件未列入本轮已审计的改动范围');
      const dir = await directory(root,['.ai-roadmap','worktrees',path.basename(wt),...parts]);
      const bytes = await boundedRead(path.join(dir,leaf));
      const mime = mimeFor(name, bytes);
      if (temporary && !mime.startsWith('image/')) throw new Error('本轮截图目录只允许图片');
      if (total + bytes.length > 12 * 1024 * 1024) throw new Error('本轮归档超过 12 MiB');
      const id = digest(bytes);
      const folder = await archiveDir(root,branch.id,node.id,node.run.runId,true);
      const destination = path.join(folder,id);
      await writeFile(destination,bytes,{flag:'wx'}).catch(async e => {
        if (e.code !== 'EEXIST') throw e;
        if (digest(await boundedRead(destination)) !== id) throw new Error('已有归档内容不匹配');
      });
      total += bytes.length;
      items.push({name,mime,id,size:bytes.length});
    } catch (error) {
      const reason = error.code === 'ENOENT' ? '源文件已缺失' : error.code ? '文件读取或归档写入失败（' + error.code + '）' : error.message || '范围、格式或路径校验失败';
      items.push({name,error:'未归档：' + reason});
    }
  }
  return items;
}

export async function readArtifact(root, report, id) {
  const item = report.media?.find(m => m.id === id);
  if (!item || !/^[0-9a-f]{64}$/.test(id)) throw new Error('无对应归档');
  const folder = await archiveDir(root,report.branchId,report.nodeId,report.runId,false);
  const bytes = await boundedRead(path.join(folder,id));
  if (digest(bytes) !== id || mimeFor(item.name,bytes) !== item.mime) throw new Error('归档已改变');
  return { mime:item.mime, content:bytes.toString('base64') };
}
