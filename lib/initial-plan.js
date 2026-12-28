import path from 'node:path';
import { rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { projectId, storedIdMatches } from './project-registry.js';
import { RoadmapError } from './errors.js';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const journal = 'initial-plan.undo.json';
import { hasRequirement } from './requirements.js';
export { hasRequirement };

export function fingerprint(root, goal, versions) {
  return { projectId: projectId(root), projectRoot: root, kind: 'initial',
    goalHash: hash([goal?.title, goal?.objective, goal?.plan, goal?.revision]),
    roadmapHash: hash([versions.currentVersionId, versions.versions]) };
}

export async function planningState(service) {
  const goal = await service._loadGoal();
  const { data } = await service._loadBranches();
  const modules = await service._loadModules();
  const record = await service._readJson(service._file('auto-plan.json'));
  const identity = fingerprint(service.root, goal, await service._loadVersions());
  const formal = !!(data.initialPlanId || data.branches.length || modules.modules.length || goal?.modules?.length ||
    goal?.initialPlanId || record?.status === 'confirmed' || record?.result?.branches?.length);
  const legacy = [goal,data].some(x=>x?.projectId && x.projectId !== projectId(service.root));
  const storedRoot = legacy && (await service._readJson(service._file('workspace.json')))?.workspaceRoot;
  if (legacy && [goal,data].some(x=>x?.projectId && !storedIdMatches(service.root,x.projectId,storedRoot)))
    throw new RoadmapError('CONFLICT','目标或正式路线图不属于当前项目');
  const valid = record?.schemaVersion === 3 && Object.entries(identity).every(([k,v]) => record[k] === v);
  const interrupted = record?.status === 'generating' && service._control.planning !== record.id;
  if (!formal && valid && interrupted && record.base?.status === 'preview' &&
      Object.entries(identity).every(([k,v])=>record.base[k]===v)) {
    return {identity,goal,formal,status:'preview',record:record.base,error:'调整中断，已恢复上一版草稿'};
  }
  const status = formal ? 'confirmed' : !record ? (hasRequirement(goal) ? 'waiting' : 'empty')
    : record.status === 'cancelled' ? 'cancelled' : !valid ? 'expired'
    : interrupted ? 'failed' : record.status;
  const historical = record && ['preview','applying','generating'].includes(record.status) && (formal || !valid);
  return { identity, goal, record, formal, status, historical,
    error: interrupted ? '上次规划中断，请重试' : record?.error };
}

// Build the entire graph through the usual service methods in an isolated
// write set. Only the caller owns the root queue. No nested queue acquisition.
export function stagePlan(service) {
  const files = new Map();
  const stage = Object.create(service);
  stage._run = operation => operation();
  stage._readJson = async (file, fallback) => files.has(file) ? structuredClone(files.get(file)) : service._readJson(file, fallback);
  stage._writeJson = async (file, value) => files.set(file, structuredClone(value));
  return { stage, files };
}

function target(service, key) {
  if (!/^(?:(?:goal|auto-plan|changes|versions|modules|branches)\.json|sessions\/b-[a-z0-9]+-[a-f0-9]+\.json)$/.test(key))
    throw new RoadmapError('STATE_CORRUPT','规划事务文件名异常');
  return service._file(key);
}

export async function recoverPlan(service) {
  const file = service._file(journal);
  const undo = await service._readJson(file);
  if (!undo) return;
  if (undo.root !== service.root) throw new RoadmapError('CONFLICT','规划事务目录不匹配');
  for (const {key, before, afterHash} of undo.entries) {
    const dest = target(service, key);
    const current = await service._readJson(dest);
    if (hash(current) === hash(before)) continue;
    if (current !== null && hash(current) !== afterHash)
      throw new RoadmapError('CONFLICT','事务期间规划文件被外部修改，请人工核对');
    if (before === null) await rm(dest, {force:true});
    else await service._writeJson(dest, before);
  }
  await rm(file);
}

export async function commitPlan(service, files, {existingSessions=new Set()}={}) {
  const entries = [];
  for (const [file,value] of files) {
    const key = path.relative(service.aiDir, file).split(path.sep).join('/');
    const before = await service._readJson(target(service, key));
    if (key.startsWith('sessions/') && before && !existingSessions.has(file)) throw new RoadmapError('CONFLICT','分支会话已存在');
    entries.push({key, before, afterHash:hash(value)});
  }
  const file = service._file(journal);
  await service._writeJson(file, { root: service.root, entries });
  try {
    for (const [dest,value] of files) {
      if (value===null && existingSessions.has(dest)) await rm(dest,{force:true});
      else await service._writeJson(dest,value);
    }
    await rm(file);
  } catch (error) {
    await recoverPlan(service);
    throw error;
  }
}
