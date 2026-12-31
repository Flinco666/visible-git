import { storedIdMatches } from './project-registry.js';
import { safeBranchDiff } from './project-files.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { access, realpath, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { projectId, checkLocalPath } from './project-registry.js';
import { assertTree, managedDir, ownsName, plannedTree, reserveTree } from './worktrees.js';
import { changePlan, changeView, recordBatch } from './change-plan.js';
import { planningState, fingerprint, stagePlan, commitPlan, recoverPlan, hasRequirement } from './initial-plan.js';
import { contractWarnings } from './contracts.js';
import { readSource, archiveArtifacts, readArtifact } from './artifacts.js';
import { RoadmapError } from './errors.js';
import {
  appendExclude, changedFilesSince, changesSince, commitAll, currentBranch, getDefaultBranch, git, gitOk, hasTrackedChanges,
  headSha, isRepo, mergeBase, mergeTreePreview, refExists, repoRoot, shortSha, squashNode, statusEntries, text, wipSnapshot,
} from './git.js';
import { buildAutoRetryNote, buildNodePrompt } from './prompts.js';
import { auditBoundaryReasons, auditBlocksApproval, blockingTest, evaluateAcceptance, explicitApproval, hasScopeAuditWarning, overlapWarnings, testState } from './acceptance.js';
import {
  executeNodeTests, mergeFingerprint, redactTest, rememberTest, sanitizeTests, sensitivePath, testCommand,
  verifyBinding, workingFingerprint, workingState,
} from './evidence.js';
import { buildStageReport, isPlaceholderNext, parseStageResult, shortReport, windowsAclDiagnostic } from './stage-result.js';
import { measureRunUsage, describeUsage } from './token-usage.js';

const GOAL_FILE = 'goal.json';
const BRANCHES_FILE = 'branches.json';
const VERSIONS_FILE = 'versions.json';
const MODULES_FILE = 'modules.json';
const AUTO_PLAN_FILE = 'auto-plan.json';
const SESSIONS_DIR = 'sessions';
const DEFAULT_AUDIT = { mode: 'notify_only', maxRetries: 3 };
// Several RoadmapService instances can exist for one project while DSH reloads
// a plugin. Keep the critical-section queue and live activation handles on
// globalThis, not only on one instance, so an old and a new instance cannot
// materialize the same branch or dispatch the same node twice.
const SHARED_CONTROL = Symbol.for('dsh.ai-roadmap.shared-control.v1');
function sharedControl(root) {
  const registry = globalThis[SHARED_CONTROL] ??= new Map();
  if (!registry.has(root)) registry.set(root, { tail: Promise.resolve(), activations: new Map() });
  return registry.get(root);
}

const nowIso = () => new Date().toISOString();
const shortId = (prefix) => `${prefix}-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
const cleanLine = (value) => String(value ?? '').replace(/\r\n/g, '\n').trim();

function extractJsonObject(raw) {
  let source = String(raw ?? '').trim();
  const fenced = source.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) source = fenced[1].trim();
  const start = source.indexOf('{');
  const end = source.lastIndexOf('}');
  if (start < 0 || end <= start) throw new RoadmapError('LLM_BAD_OUTPUT', 'AI 没有返回可解析的 JSON 结果，请重试');
  try { return JSON.parse(source.slice(start, end + 1)); } catch {
    throw new RoadmapError('LLM_BAD_OUTPUT', 'AI 返回的 JSON 不完整或格式错误，请重试');
  }
}

function normalizeFeatBranch(raw, index = 0) {
  let value = String(raw ?? '').trim().toLowerCase().replace(/\\/g, '/').replace(/\s+/g, '-')
    .replace(/[^a-z0-9/_-]+/g, '-').replace(/-+/g, '-').replace(/\/+/g, '/').replace(/^[-/]+|[-/]+$/g, '');
  if (!value) return `feat/module-${index + 1}`;
  if (!value.startsWith('feat/')) value = `feat/${value.replace(/^feat\/?/, '')}`;
  return value.split('/').filter(Boolean).join('/').slice(0, 70);
}

function normalizeAutoPlan(raw, { min = 1, max = 8 } = {}) {
  const proposed = raw?.modules ?? raw?.branches;
  if (!raw || typeof raw !== 'object' || !Array.isArray(proposed)) {
    throw new RoadmapError('LLM_BAD_OUTPUT', 'AI 返回的方案缺少 modules（建议开发分支）数组，请重试');
  }
  if (proposed.length < min || proposed.length > max) {
    throw new RoadmapError('LLM_BAD_OUTPUT', `AI 返回的建议开发分支数量应在 ${min}–${max} 个之间，请重试`);
  }
  const used = new Set();
  const modules = proposed.map((item, index) => {
    const name = requireText(item?.name, `第 ${index + 1} 个建议分支标题`, 120);
    const first = item?.firstNode ?? item?.first_node ?? item?.node ?? {};
    const branchName = normalizeFeatBranch(item?.branchName ?? item?.branch ?? item?.gitBranch, index);
    if (used.has(branchName)) throw new RoadmapError('LLM_BAD_OUTPUT','建议 Git 分支重名，请修正：' + branchName);
    used.add(branchName);
    if (item.dependsOn !== undefined && (!Array.isArray(item.dependsOn) || item.dependsOn.length > 8))
      throw new RoadmapError('LLM_BAD_OUTPUT','前置依赖必须为数组');
    const roleText = String(item?.role ?? item?.kind ?? '').toLowerCase();
    return {
      name,
      // `modules` is kept as the wire-compatible name of this array (v1 data).
      // Each entry is one proposed independently deliverable Git branch; two
      // entries may belong to the same product module through moduleName.
      moduleName: requireText(item?.moduleName ?? item?.module ?? name, '所属功能模块', 120),
      role: /prereq|前置|基础|依赖/.test(roleText) ? 'prerequisite' : 'feature',
      rationale: optionalText(item?.rationale ?? item?.reason ?? item?.whyIndependent, '独立分支理由', 2000) ?? '',
      summary: optionalText(item?.summary ?? item?.description ?? item?.problem, '模块摘要', 2000) ?? '',
      problem: optionalText(item?.problem ?? item?.painPoint ?? item?.description, '核心问题', 4000) ?? '',
      plan: optionalText(item?.plan ?? item?.solution, '技术方案', 8000) ?? '',
      contract: optionalText(item?.contract ?? item?.technicalContract ?? item?.interfaceContract, '技术契约', 8000) ?? '',
      branchName,
      dependsOn: Array.isArray(item?.dependsOn) ? item.dependsOn.map(String).slice(0, 8) : [],
      firstNode: {
        title: requireText(first.title, `第 ${index + 1} 个模块的首个节点标题`, 180),
        goal: requireText(first.goal, `第 ${index + 1} 个模块的首个节点目标`, 8000),
        scope: normalizeModelScope(first.scope ?? item.scope, `第 ${index + 1} 个建议分支`),
      },
    };
  });
  if (new Set(modules.map((item) => item.name)).size !== modules.length) {
    throw new RoadmapError('LLM_BAD_OUTPUT', 'AI 返回了重名的建议开发分支，请重试');
  }
  // A plan is not executable if a dependency points nowhere, points to itself,
  // is ambiguous between several branches of one module, or forms a cycle.
  // Dependencies always name another *branch proposal*, never a whole module.
  const byAlias = new Map();
  for (const module of modules) {
    for (const alias of [module.name, module.branchName]) {
      if (byAlias.has(alias) && byAlias.get(alias) !== module) {
        throw new RoadmapError('LLM_BAD_OUTPUT', `依赖引用「${alias}」同时对应多条建议分支，请使用唯一的分支标题`);
      }
      byAlias.set(alias, module);
    }
  }
  for (const module of modules) {
    const resolved = [];
    for (const rawDependency of module.dependsOn) {
      const target = byAlias.get(rawDependency);
      if (!target) throw new RoadmapError('LLM_BAD_OUTPUT', `依赖「${rawDependency}」不是本方案中的建议开发分支；依赖只能引用分支标题或 branchName`);
      if (target === module) throw new RoadmapError('LLM_BAD_OUTPUT', `建议分支「${module.name}」不能依赖自己`);
      if (target.name !== rawDependency && target.dependsOn.includes(module.name)) {
        throw new RoadmapError('LLM_BAD_OUTPUT', `建议分支「${module.name}」与「${target.name}」存在循环依赖`);
      }
      if (!resolved.includes(target.name)) resolved.push(target.name);
    }
    module.dependsOn = resolved;
  }
  const visiting = new Set();
  const visited = new Set();
  const inspect = (module) => {
    if (visiting.has(module.name)) throw new RoadmapError('LLM_BAD_OUTPUT', 'AI 返回的建议分支存在循环依赖，请重新拆解');
    if (visited.has(module.name)) return;
    visiting.add(module.name);
    for (const dependencyName of module.dependsOn) {
      const dependency = modules.find((item) => item.name === dependencyName);
      if (dependency) inspect(dependency);
    }
    visiting.delete(module.name);
    visited.add(module.name);
  };
  for (const module of modules) inspect(module);
  return {
    summary: optionalText(raw.summary ?? raw.overview ?? raw.projectSummary, '项目现状摘要', 4000) ?? '',
    modules,
  };
}

function formatDependencyBlockers(data, branch) {
  const wanted = Array.isArray(branch.dependsOnBranchIds) ? branch.dependsOnBranchIds : [];
  return wanted.map((id) => {
    const item = data.branches.find((candidate) => candidate.id === id);
    if (!item) return `未知前置 ${id}`;
    return item.status === 'merged' ? null : `「${item.title}」（${item.gitBranch}）`;
  }).filter(Boolean);
}

function linkPlanDependencies(modules, branches) {
  // `modules` are normalized plan entries; `branches` is branch title→created
  // branch. Keep dep targets as stable IDs even if the user later renames one.
  const byName = new Map(branches.map((branch) => [branch.title, branch]));
  for (const module of modules) {
    for (const name of module.dependsOn || []) {
      const target = byName.get(name);
      const source = byName.get(module.name);
      if (!target || !source) continue;
      if (!Array.isArray(source.dependsOnBranchIds)) source.dependsOnBranchIds = [];
      if (!source.dependsOnBranchIds.includes(target.id)) source.dependsOnBranchIds.push(target.id);
    }
  }
}

function validatePlan(raw, previous) {
  const result = normalizeAutoPlan(raw);
  const modules = requireChineseDisplayNames(result.modules);
  for (const m of modules) {
    if (!m.rationale) throw new RoadmapError('LLM_BAD_OUTPUT', '缺少独立存在理由：' + m.name);
    if (!m.contract) throw new RoadmapError('LLM_BAD_OUTPUT', '缺少技术契约：' + m.name);
    const downstream = modules.filter(x => x.dependsOn.includes(m.name)).map(x => ({pendingNodes:[x.firstNode]}));
    const [warning] = contractWarnings({downstream}, [{source:m.contract}]);
    if (warning) throw new RoadmapError('LLM_BAD_OUTPUT', warning.reason);
    m.draftId = previous?.modules.find(x => x.branchName === m.branchName)?.draftId || shortId('draft');
  }
  return {summary:result.summary, modules};
}

function requireChineseDisplayNames(modules) {
  return modules.map((module) => {
    const name = module.name;
    if (!/^[\u4e00-\u9fff]{4,10}$/.test(name)) {
      throw new RoadmapError('LLM_BAD_OUTPUT', `模块显示名需为 4–10 个中文字符（收到「${module.name}」），请重新拆解`);
    }
    return { ...module, name };
  });
}

function requireText(value, field, max = 4000) {
  if (typeof value !== 'string' || !value.trim()) throw new RoadmapError('BAD_REQUEST', `${field} 不能为空`);
  if (value.length > max) throw new RoadmapError('BAD_REQUEST', `${field} 过长（上限 ${max} 字符）`);
  return value.trim();
}

function optionalText(value, field, max = 20000) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new RoadmapError('BAD_REQUEST', `${field} 必须是文本`);
  if (value.length > max) throw new RoadmapError('BAD_REQUEST', `${field} 过长（上限 ${max} 字符）`);
  return value.trim();
}

// A scope is a structured list of repository-relative glob patterns.  Earlier
// versions accepted one free-form string and silently kept a model's missing
// separators as one path.  Keep an explicit error here instead: a bad allow
// list can make every real change look out of scope.
const SCOPE_HEAD = '(?:readme(?:\\.md)?|docs?|src|app|lib|libs|tests?|specs?|public|packages?|scripts?|components?|server|client|api|assets?|config|styles?|modules?|hooks?|stores?)';
const SCOPE_BOUNDARY = new RegExp(`(?=${SCOPE_HEAD}(?:[\\\\/]|$))`, 'gi');
const SCOPE_SUFFIX = /(?:\.(?:html?|css|scss|[cm]?[jt]sx?|jsonc?|mdx?|py|vue|txt|png|svg|ya?ml)|\*{1,2})$/i;

function scopeEntryProblem(value) {
  if (!value) return '路径为空';
  if (/[:,，;；<>"|]/.test(value) || /\/\//.test(value)) return '含非法字符或多个路径';
  for (const part of value.replace(/\/$/, '').split('/')) {
    if (!part || /[. ]$|^ |^\.git$|^\.ai-roadmap$|^\.dsh-git$|^(?:aux|prn|con|nul|com\d|lpt\d)(?:\.|$)/i.test(part)) return '含非法或保留目录';
    if (part.includes('**') && part !== '**') return '目录通配符必须独立，疑似粘连';
    if (/\.(?:html|css|js(?!x\b|on[cl]?\b)|ts(?!x\b)|json(?![cl]\b)|md(?!x\b)|py|vue|png|svg)[a-z0-9_-]+(?:\.|$)/i.test(part)) return '文件后缀疑似粘连，请明确路径';
  }
  if (/[\0-\x1f\x7f]/.test(value)) return '包含控制字符或换行';
  if (value.startsWith('/') || /^[a-z]:\//i.test(value)) return '必须是仓库内相对路径';
  if (value.split('/').includes('..')) return '不能通过 .. 跳出仓库';
  if (value.length > 240) return '路径范围过长';
  return '';
}

function splitGluedScope(value) {
  // Model output occasionally loses the delimiter between two paths.  Split
  // only before a known project-root word immediately after a filename suffix
  // or glob (`index.htmlsrc/`, `README.mddocs/`, `src/**src/`).  Ordinary
  // nested `src` directories are left alone.
  const pieces = [];
  let start = 0;
  for (const match of value.matchAll(SCOPE_BOUNDARY)) {
    const index = match.index;
    if (index === 0 || index === start) continue;
    if (!SCOPE_SUFFIX.test(value.slice(start, index))) continue;
    pieces.push(value.slice(start, index));
    start = index;
  }
  pieces.push(value.slice(start));
  return pieces;
}

function cleanScopeEntry(value) {
  return value.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

function scopePathMatches(pattern, paths) {
  try {
    return paths.some((file) => matchesScope(file, [pattern]));
  } catch {
    return false;
  }
}

/**
 * Enumerate real, path-backed separations of a glued scope.  The old repair
 * preview only guessed a boundary after a known suffix.  A guess is not an
 * authorization: every resulting entry must be a valid scope and must match
 * at least one file in the repository.  More than one valid partition is
 * ambiguous and is reported instead of picking one arbitrarily.
 */
function splitGluedScopeByPaths(value, paths) {
  const source = String(value ?? '');
  const nodes = new Set([0, source.length]);
  for (const match of source.matchAll(SCOPE_BOUNDARY)) {
    if (match.index > 0) nodes.add(match.index);
  }
  const ordered = [...nodes].sort((a, b) => a - b);
  const edges = new Map(ordered.map((index) => [index, []]));
  for (const from of ordered) {
    for (const to of ordered) {
      if (to <= from) continue;
      const piece = cleanScopeEntry(source.slice(from, to));
      if (!piece || scopeEntryProblem(piece) || splitGluedScope(piece).length > 1) continue;
      if (scopePathMatches(piece, paths)) edges.get(from).push({ to, piece });
    }
  }
  const found = [];
  const stack = [{ at: 0, pieces: [] }];
  while (stack.length && found.length < 2) {
    const current = stack.pop();
    if (current.at === source.length) { found.push(current.pieces); continue; }
    for (const edge of [...(edges.get(current.at) ?? [])].reverse()) {
      stack.push({ at: edge.to, pieces: [...current.pieces, edge.piece] });
    }
  }
  return found;
}

/**
 * Preview (without touching disk) how a legacy, glued scope can be split.
 * The caller must show this result and require an explicit confirmation.
 * `options.paths` (an array of files, possibly empty) enables real-path
 * validation for heuristic splits.  `paths: null` means Git inventory was
 * unavailable and therefore an automatic split is not considered safe.
 * Ordinary arrays (including paths for files not created yet) are unchanged.
 */
export function previewScopeRepair(input, options = {}) {
  const source = Array.isArray(input) ? input : input == null || input === '' ? [] : [input];
  const validateGlue = Object.prototype.hasOwnProperty.call(options, 'paths');
  const paths = Array.isArray(options.paths) ? options.paths : null;
  const before = [];
  const after = [];
  const unresolved = [];
  let pathUnavailable = false;
  let usedPathValidation = false;
  let changed = input !== undefined && input !== null && input !== '' && !Array.isArray(input);
  const addAfter = (piece) => { if (!after.includes(piece)) after.push(piece); };
  const addLegacySplit = (value) => {
    // Kept for callers that ask for a syntax-only preview.  Service paths use
    // the real inventory below and never persist a merely guessed cut.
    const pieces = splitGluedScope(value).map(cleanScopeEntry).filter(Boolean);
    for (const piece of pieces) {
      const problem = scopeEntryProblem(piece);
      if (problem || splitGluedScope(piece).length > 1) unresolved.push({ value: piece, reason: problem || '仍含无法判断边界的粘连路径' });
      else addAfter(piece);
    }
  };
  const inspect = (value) => {
    const problem = scopeEntryProblem(value);
    const heuristic = splitGluedScope(value).length > 1;
    const looksGlued = heuristic || /粘连/.test(problem);
    if (!problem && !heuristic) { addAfter(value); return; }
    if (!looksGlued) { unresolved.push({ value, reason: problem || '路径格式无效' }); return; }
    if (!validateGlue) { addLegacySplit(value); return; }
    if (!paths) {
      pathUnavailable = true;
      unresolved.push({ value, reason: '暂时无法读取仓库路径，不能确认这条粘连路径如何拆分' });
      addLegacySplit(value);
      return;
    }
    usedPathValidation = true;
    const splits = splitGluedScopeByPaths(value, paths);
    if (splits.length === 1) {
      for (const piece of splits[0]) addAfter(piece);
      return;
    }
    unresolved.push({
      value,
      reason: splits.length > 1
        ? '存在多种符合真实仓库路径的拆分方式，请人工确认'
        : '没有一条完整路径能在仓库中验证这条粘连记录，请人工确认',
    });
  };
  for (const raw of source) {
    before.push(String(raw ?? ''));
    if (typeof raw !== 'string') { unresolved.push({ value: '', reason: '无效路径' }); continue; }
    const value = cleanScopeEntry(raw);
    if (raw !== value) changed = true;
    if (!value) { unresolved.push({ value: '', reason: '路径为空' }); continue; }
    // A legacy string field often contains one path per line (and the old
    // form/CLI parsers also accepted commas/semicolons).  Those explicit
    // separators are not guesses, so they can be split without path lookup.
    // A newline inside an array item is legacy data too; commas inside one
    // array item remain an invalid filename rather than an implicit split.
    const fragments = (Array.isArray(input) ? value.split(/\r?\n+/) : value.split(/[\n,，;；]+/)).map(cleanScopeEntry).filter(Boolean);
    if (!fragments.length) { unresolved.push({ value, reason: '路径为空' }); continue; }
    if (fragments.length > 1) changed = true;
    for (const piece of fragments) {
      if (piece !== value) changed = true;
      inspect(piece);
    }
  }
  const pathValidation = usedPathValidation ? 'paths' : pathUnavailable ? 'unavailable' : validateGlue ? 'not-needed' : 'unchecked';
  return {
    changed: changed || before.length !== after.length || before.some((item, index) => item !== after[index]),
    legacy: input !== undefined && input !== null && input !== '' && !Array.isArray(input),
    before,
    after,
    unresolved,
    pathValidation,
    safe: unresolved.length === 0 && after.length > 0 && !pathUnavailable,
  };
}

export function normalizeScope(input) {
  let parts;
  if (Array.isArray(input)) {
    // An array item is one path.  Never silently turn one glued item into two;
    // that is exactly the destructive ambiguity we need the user to preview.
    for (const part of input) {
      if (typeof part !== 'string') throw new RoadmapError('BAD_REQUEST', '允许路径必须是字符串数组');
      if (/[\r\n]/.test(part)) throw new RoadmapError('BAD_REQUEST', '允许路径必须一条一项，不能用数组元素批量塞入多行路径');
    }
    parts = input;
  } else if (typeof input === 'string') {
    // Form/CLI compatibility at the edge: one path per line (or an explicit
    // separator).  Models and stored nodes always use arrays.
    parts = input.split(/[\n,，;；]+/);
  } else if (input === undefined || input === null) {
    parts = [];
  } else {
    throw new RoadmapError('BAD_REQUEST', '允许路径必须是字符串数组');
  }
  const result = [];
  for (const raw of parts) {
    const value = cleanScopeEntry(raw);
    if (!value && !Array.isArray(input)) continue;
    const problem = scopeEntryProblem(value);
    if (problem) throw new RoadmapError('BAD_REQUEST', `允许路径「${raw}」${problem}`);
    if (splitGluedScope(value).length > 1) {
      throw new RoadmapError('BAD_REQUEST', `允许路径「${value}」疑似多条路径粘连，请拆成独立条目并通过修复预览确认`);
    }
    if (!result.includes(value)) result.push(value);
  }
  return result;
}

const isWholeRepoPattern = value => /^\*\*(?:\/\*{1,2})*\/?$/.test(value);

function normalizeModelScope(input, label) {
  if (!Array.isArray(input) || !input.length) {
    throw new RoadmapError('LLM_BAD_OUTPUT', `${label}的 scope 必须是路径字符串数组，不能是单个字符串（请拆清各条允许路径后重试）`);
  }
  try {
    const normalized = normalizeScope(input);
    if (normalized.some(isWholeRepoPattern)) throw new Error('不能将整个仓库作为规划范围');
    return normalized;
  } catch (error) {
    throw new RoadmapError('LLM_BAD_OUTPUT', `${label}的 scope 格式无效：${error?.message ?? String(error)}`);
  }
}

function scopeToRegExp(pattern) {
  let source = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  if (source.endsWith('/')) source += '**';
  let result = '';
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (char === '*') {
      if (source[i + 1] === '*') {
        if (source[i + 2] === '/') { result += '(?:.*/)?'; i += 2; } else { result += '.*'; i += 1; }
      } else result += '[^/]*';
    } else if (char === '?') result += '[^/]';
    else result += /[.+^${}()|[\]\\]/.test(char) ? `\\${char}` : char;
  }
  return new RegExp(`^${result}$`);
}

export function matchesScope(file, scope) {
  if (!scope?.length) return true;
  const normalized = file.replace(/\\/g, '/');
  return scope.some((pattern) => scopeToRegExp(pattern).test(normalized));
}

// A repository name may also be a legitimate child directory. Never strip it
// as part of ordinary normalization or matching.
export function scopePrefixWarnings(root, scope) {
  const name = path.basename(root);
  const equal = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  return (Array.isArray(scope) ? scope : []).flatMap(value => {
    if (typeof value !== 'string') return [];
    const slash = value.indexOf('/');
    if (slash < 1 || !equal(value.slice(0, slash), name)) return [];
    const stripped = value.slice(slash + 1);
    const suggested = stripped && !isWholeRepoPattern(stripped) && !scopeEntryProblem(stripped) ? stripped : '';
    return [{ value, stripped, suggested, reason: `项目根目录已经是 ${name}。若指仓库根内的文件，请${suggested ? `改为 ${suggested}` : '明确填写具体路径'}；若确实指同名子目录，请确认保留 ${value}。` }];
  });
}

function prefixRepair(root, repair, paths, files, sameNameExists) {
  const warnings = scopePrefixWarnings(root, repair.after).filter(warning => warning.stripped && files.some(file =>
    !matchesScope(file, repair.after) && matchesScope(file, [warning.stripped])));
  if (!warnings.length) return repair;
  const suggestions = warnings.map(warning => ({ ...warning, ambiguous: !warning.suggested || sameNameExists || !paths || paths.some(file => matchesScope(file, [warning.value])) }));
  const after = [...new Set(repair.after.map(value => {
    const suggestion = suggestions.find(item => item.value === value);
    return suggestion && !suggestion.ambiguous ? suggestion.suggested : value;
  }))];
  return { ...repair, after, prefixWarnings: suggestions, changed: repair.changed || JSON.stringify(after) !== JSON.stringify(repair.before),
    safe: repair.safe && !suggestions.some(item => item.ambiguous) };
}

function outputBlocksToText(output) {
  if (!Array.isArray(output)) return '';
  return output.map((block) => {
    if (typeof block === 'string') return block;
    if (block && block.type === 'text' && typeof block.text === 'string') return block.text;
    return '';
  }).filter(Boolean).join('\n');
}

/** Keep non-text native DSH outputs as compact, read-only receipts. */
function outputBlocksToArtifacts(output) {
  if (!Array.isArray(output)) return [];
  return output.filter((block) => block && typeof block === 'object' && block.type !== 'text').slice(0, 20).map((block) => {
    const type = String(block.type || 'artifact').slice(0, 40);
    const data = block.data ?? block.source ?? block.content ?? block.url ?? block.path ?? null;
    const inline = typeof data === 'string' && /^(?:data:|https?:)/i.test(data) ? '' : null;
    const pathValue = String(block.path ?? block.filePath ?? block.file?.path ?? '').slice(0, 500);
    const url = String(block.url ?? block.source ?? block.data ?? inline ?? '').slice(0, 500);
    return { type, name: String(block.name ?? block.title ?? block.file?.name ?? pathValue ?? '').slice(0, 220), mime: String(block.mime ?? block.mimeType ?? '').slice(0, 100), path: pathValue, url };
  });
}

function truncate(textValue, max) {
  if (textValue.length <= max) return textValue;
  return `${textValue.slice(0, max)}\n…（已截断，原长 ${textValue.length} 字符）`;
}

function deriveSummary(branch) {
  const node = [...branch.nodes].reverse().find((item) => item.audit) ?? branch.nodes.at(-1) ?? null;
  if (!node) return '这个分支还没有执行节点。';
  const total = node.audit?.total;
  const activity = node.status === 'done' ? '已完成并通过审查' : node.status === 'review' ? '执行完成，等待审查' : node.status === 'running' ? '正在执行' : node.status === 'blocked' ? '执行受阻' : '尚未开始';
  const plain = total
    ? `节点「${node.title}」${activity}：改动 ${total.files} 个文件，+${total.additions} / -${total.deletions} 行。`
    : `节点「${node.title}」${activity}。`;
  return branch.summary ? `${branch.summary} ${plain}` : plain;
}

// A clean merge may produce the existing target tree. Only deliver it as-is
// when it also matches the exact tree the user approved on the source branch.
async function mergeOutcome(root, targetSha, sourceSha, tree) {
  const [targetTree, sourceTree] = (await text(root, ['rev-parse',
    targetSha + '^{tree}', sourceSha + '^{tree}'])).split(/\r?\n/);
  if (tree !== targetTree) return 'squash';
  return tree === sourceTree ? 'unchanged' : 'target_differs';
}

function plainChangeSummary(node) {
  if (!node?.audit) return '暂无已审计的改动。';
  const { total, files } = node.audit;
  if (!total?.files) return '当前没有检测到 Git 改动。';
  const labels = { A: '新增', M: '修改', D: '删除', R: '重命名', C: '复制', T: '类型变更' };
  const top = files.slice(0, 8).map((file) => `${labels[file.status[0]] ?? file.status} ${file.path}`).join('；');
  return `本次节点改动了 ${total.files} 个文件，新增 ${total.additions} 行、删除 ${total.deletions} 行。${top}${files.length > 8 ? ' 等' : ''}。`;
}

function splitIndexPaths(entries) {
  const seen = new Set(), conflicts = new Set();
  for (const entry of entries) {
    if ((entry.x !== ' ' && entry.x !== '?' && entry.y !== ' ') || seen.has(entry.path)) conflicts.add(entry.path);
    seen.add(entry.path);
  }
  return [...conflicts];
}

export class RoadmapService {
  constructor({ root, executorIds = new Set(), subagents, agents, subagentProvider = 'spawn', logger = console, autoCompactTokens = 120000, llm = null, agentDefaultModel = null, config = {}, controllerProvider = null, controllerAgentResolver = null, stageReportPublisher = null }) {
    this.root = path.resolve(root);
    this.aiDir = path.join(this.root, '.ai-roadmap');
    this.sessionsDir = path.join(this.aiDir, SESSIONS_DIR);
    this.worktreesDir = managedDir(this.root);
    this.subagents = subagents;
    this.executorIds = executorIds;
    this.agents = agents;
    this.subagentProvider = subagentProvider;
    this.logger = logger;
    this.llm = llm;
    this.agentDefaultModel = agentDefaultModel;
    // Host-supplied, explicit project controller. `null` keeps pure unit tests
    // usable; production supplies a resolver and never guesses a recipient.
    this.controllerProvider = controllerProvider;
    this.controllerAgentResolver = controllerAgentResolver;
    this.stageReportPublisher = stageReportPublisher;
    this.config = config && typeof config === 'object' ? config : {};
    this.autoCompactTokens = Number.isFinite(Number(autoCompactTokens)) && Number(autoCompactTokens) > 0
      ? Math.floor(Number(autoCompactTokens)) : 120000;
    this._control = sharedControl(process.platform === 'win32' ? this.root.toLowerCase() : this.root);
    this._recovered = false;
    this.activations = new Map();
  }

  _run(operation) {
    const execute = async () => {
      const workspace = await this._readJson(this._file('workspace.json'));
      if ((workspace?.projectId && !storedIdMatches(this.root,workspace.projectId,workspace.workspaceRoot)) ||
          (workspace?.workspaceRoot && path.relative(this.root,workspace.workspaceRoot)))
        throw new RoadmapError('CONFLICT','工作区身份不匹配，已停止操作');
      await recoverPlan(this);
      // Recover once, before the first operation in this host process. Doing
      // this only in getState would mistake a freshly dispatched live run for
      // an interrupted run when the UI polls while it is still executing.
      await this._recoverInterruptedRuns();
      return operation();
    };
    const next = this._control.tail.then(execute, execute);
    this._control.tail = next.then(() => undefined, () => undefined);
    return next;
  }

  _file(name) { return path.join(this.aiDir, name); }
  _branchFile(id) {
    if (typeof id !== 'string' || !/^b-[a-zA-Z0-9_-]+$/.test(id)) throw new RoadmapError('BAD_REQUEST', '分支 ID 无效');
    return path.join(this.sessionsDir, `${id}.json`);
  }

  async _readJson(file, fallback = null) {
    await checkLocalPath(this.root, file);
    try { return JSON.parse(await readFile(file, 'utf8')); } catch (error) {
      if (error?.code === 'ENOENT') return fallback;
      throw new RoadmapError('STATE_CORRUPT', `无法读取路线图数据 ${path.basename(file)}：${error.message}`);
    }
  }

  async _writeJson(file, value) {
    await checkLocalPath(this.root, file);
    await mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    try {
      await rename(temporary, file);
    } catch (error) {
      if (!['EPERM', 'EEXIST', 'EACCES'].includes(error?.code)) throw error;
      await rm(file, { force: true });
      await rename(temporary, file);
    }
  }

  async _loadBranches() {
    const data = await this._readJson(this._file(BRANCHES_FILE), null);
    if (!data) return { exists: false, data: { version: 1, audit: { ...DEFAULT_AUDIT }, branches: [] } };
    if (!Array.isArray(data.branches)) throw new RoadmapError('STATE_CORRUPT', 'branches.json 格式损坏：branches 必须是数组');
    const audit = { ...DEFAULT_AUDIT, ...(data.audit ?? {}) };
    if (!['notify_only', 'auto_retry'].includes(audit.mode)) audit.mode = DEFAULT_AUDIT.mode;
    if (!Number.isInteger(audit.maxRetries) || audit.maxRetries < 0) audit.maxRetries = DEFAULT_AUDIT.maxRetries;
    return { exists: true, data: { version: 1, ...data, audit } };
  }

  async _loadGoal() { return this._readJson(this._file(GOAL_FILE), null); }

  async _loadSession(branchId) {
    const session = await this._readJson(this._branchFile(branchId), null);
    if (session && Array.isArray(session.events)) {
      return { version: 1, branchId, activeSessionId: `legacy-${branchId}-1`, sessionEpoch: 1, tokenTotal: 0, tokenEstimated: (session.tokenTotal ?? 0) > 0, ...session };
    }
    return { version: 1, branchId, activeSessionId: `legacy-${branchId}-1`, sessionEpoch: 1, tokenTotal: 0, tokenEstimated: false, events: [] };
  }

  async _appendEvent(branchId, event) {
    const session = await this._loadSession(branchId);
    session.events.push({ id: shortId('e'), at: nowIso(), sessionId: session.activeSessionId, ...event });
    await this._writeJson(this._branchFile(branchId), session);
  }

  async _loadVersions() {
    const data = await this._readJson(this._file(VERSIONS_FILE), null);
    return data && Array.isArray(data.versions) ? data : { version: 1, currentVersionId: null, versions: [] };
  }

  async _loadModules() {
    const data = await this._readJson(this._file(MODULES_FILE), null);
    return data && Array.isArray(data.modules) ? data : { version: 1, modules: [] };
  }

  // v1 data remains readable without a migration script. The first read adds
  // versions.json/modules.json and stamps legacy branches with the first version.
  async _ensureIterationUnsafe(branchData, { persist = true } = {}) {
    const versions = await this._loadVersions();
    let changed = false;
    const at = nowIso();
    if (!versions.versions.length) {
      const baseline = branchData.branches.find((b) => b.merge?.mergedSha)?.merge?.mergedSha ?? branchData.branches[0]?.baseSha ?? null;
      versions.versions.push({
        id: 'v1', label: 'v1.0', title: '当前基线', description: '由既有路线图迁移的初始版本',
        status: 'active', parentVersionId: null, baselineSha: baseline, createdAt: at, startedAt: at, endedAt: null, archivedAt: null,
      });
      versions.currentVersionId = 'v1';
      changed = true;
    }
    if (!versions.versions.some((v) => v.id === versions.currentVersionId)) {
      versions.currentVersionId = versions.versions.find((v) => v.status === 'active')?.id ?? versions.versions.at(-1).id;
      changed = true;
    }
    for (const branch of branchData.branches) {
      if (!branch.version) { branch.version = versions.versions[0].id; changed = true; }
      if (branch.derivedFromBranchId === undefined) branch.derivedFromBranchId = null;
    }
    if (persist && changed) await this._writeJson(this._file(VERSIONS_FILE), versions);

    const modules = await this._loadModules();
    let modulesChanged = false;
    for (const branch of branchData.branches) {
      if (modules.modules.some((m) => m.branchIds?.includes(branch.id))) {
        if (!branch.moduleId) { branch.moduleId = modules.modules.find((m) => m.branchIds?.includes(branch.id)).id; changed = true; }
        continue;
      }
      const moduleId = branch.moduleId || `m-${branch.id}`;
      modules.modules.push({
        id: moduleId, name: branch.title, description: branch.goal, plan: branch.plan || '',
        version: branch.version, branchIds: [branch.id], auto: true, createdAt: branch.createdAt ?? at, updatedAt: at,
      });
      branch.moduleId = moduleId;
      modulesChanged = true;
      changed = true;
    }
    if (persist && changed) await this._writeJson(this._file(BRANCHES_FILE), branchData);
    if (persist && modulesChanged) await this._writeJson(this._file(MODULES_FILE), modules);
    return { versions, modules };
  }

  _versionOf(versionsData, id) {
    return versionsData.versions.find((v) => v.id === id) ?? null;
  }

  _assertWritable(versionsData, branch) {
    const version = this._versionOf(versionsData, branch.version);
    if (version?.status === 'archived') {
      throw new RoadmapError('READ_ONLY', `「${version.label}」已归档锁定，只能查看；请先切换到当前版本或进入新版本`);
    }
  }

  _publicVersion(v, branches) {
    const nodes = branches.flatMap((b) => b.nodes ?? []);
    const done = nodes.filter((n) => n.status === 'done').length;
    const estimates = branches.map((b) => b.acceptance?.estimatedProgress ?? evaluateAcceptance(b).estimatedProgress);
    return { ...v, archived: v.status === 'archived', progress: { total: nodes.length, done, percent: estimates.length ? Math.round(estimates.reduce((a, b) => a + b, 0) / estimates.length) : 0, estimated: true } };
  }

  async _saveMetaFiles() {
    if (!(await this._readJson(this._file(BRANCHES_FILE), null))) {
      await this._writeJson(this._file(BRANCHES_FILE), { version: 1, audit: { ...DEFAULT_AUDIT }, branches: [] });
    }
  }

  async _recoverInterruptedRuns() {
    if (this._recovered) return;
    this._recovered = true;
    const { exists, data } = await this._loadBranches();
    if (!exists) return;
    const versions = await this._loadVersions();
    let changed = false;
    for (const branch of data.branches) {
      for (const node of branch.nodes ?? []) {
        const run = node.run;
        const unsettled = ['starting','running','auditing'].includes(node.status) || ['starting','running'].includes(run?.status);
        if (unsettled) {
          if (run?.runId && this._control.activations.has(run.runId)) continue;
          let child;
          try { child = run?.childId ? this.agents?.get?.(run.childId) : null; }
          catch {
            // An unavailable registry is not evidence that an executor died.
            this._recovered = false;
            continue;
          }
          if (child && child.status !== 'idle') {
            // The service can be reloaded while a DSH child is still resident.
            // Check again on the next refresh, without launching a second run.
            this._recovered = false;
            continue;
          }
          const completed = branch.stageReports?.find(r => r.branchId === branch.id && r.nodeId === node.id &&
            r.runId === run?.runId && r.execution === 'completed');
          let terminal = false;
          if (child?.id === run?.childId && child?.session?.header?.cwd && branch.worktreePath &&
              path.relative(branch.worktreePath, child.session.header.cwd) === '') {
            // Check the terminal turn only on this worktree's exact resident
            // child. Do not copy text from host history during reconciliation.
            const events = child.session.snapshotEvents?.() || [];
            const last = events.findLast(e => e.type === 'turn/start' || e.type === 'turn/end');
            terminal = last?.type === 'turn/end' && last.data?.reason?.kind === 'completed';
          }
          if (run?.runId && (completed || run.status === 'completed' || terminal)) {
            node.status = 'review';
            run.status = 'completed';
            run.stopReason = 'completed';
            run.finishedAt ??= completed?.finishedAt ?? null;
            if (!completed) run.reportPending = true;
            if (!run.output) run.diagnostic = '执行已结束，未收到完整回执，请核对当前工作区并重新测试。';
            changed = true;
          }
        }
        // Recover the durable receipt if the host stopped between result and publication.
        if (node.run?.reportPending && !branch.stageReports?.some(r => r.runId === node.run.runId)) {
          try {
            const goal = await this._loadGoal();
            node.stageResult = node.stageResult ?? parseStageResult(node.run.output, { branchTitle:branch.title, diagnostic:node.run.diagnostic });
            const audit = await this._auditUnsafe(data,goal,branch,node,{reason:'recovery'});
            await this._stageReportUnsafe({data,goal,branch,node,audit});
          } catch (error) {
            this._recovered = false;
            this.logger?.warn?.('[ai-roadmap] report recovery failed',error.message);
          }
        }
        if (['starting','running','auditing'].includes(node.status) || ['starting','running'].includes(node.run?.status)) {
          const at = nowIso();
          node.status = 'blocked';
          let recovery;
          try {
            await this._assertWorktree(branch);
            recovery = await workingState(branch.worktreePath, projectId(this.root));
          } catch { recovery = null; }
          const diagnostic = recovery
            ? `执行中断，现场已保留（${recovery.headSha.slice(0, 8)}，${recovery.dirty ? '有未提交修改' : '工作区干净'}）。请核对后点击“继续开发”。`
            : '执行中断，无法核对工作目录。请先检查分支归属、目录和权限。';
          node.run = { ...(node.run ?? {}), status: 'interrupted', stopReason: 'interrupted', interruptedAt: at,
            finishedAt: null, recovery, diagnostic };
          node.updatedAt = at;
          branch.updatedAt = at;
          branch.alert = true;
          branch.alertMessage = diagnostic;
          changed = true;
          await this._appendEvent(branch.id, { type: 'run_interrupted', title: '执行会话已中断', text: diagnostic,
            nodeId: node.id, runId: node.run.runId, meta: recovery });
        }
      }
      // Recover a completed run whose usage was persisted before the host
      // stopped, but whose threshold divider was not yet written.
      if (branch.status !== 'merged' && this._versionOf(versions, branch.version)?.status !== 'archived' &&
        !branch.nodes.some(n => ['starting','running','auditing'].includes(n.status) || n.run?.status === 'running')) {
        const session = await this._loadSession(branch.id);
        const last = [...branch.nodes].reverse().find(n => n.run?.runId);
        if (last?.run.status === 'completed' && !last.run.reportPending && last.startSha && session.tokenTotal >= this.autoCompactTokens && session.events.some(e =>
          e.type === 'run_usage' && e.runId === last.run.runId && e.sessionId === session.activeSessionId)) {
          try {
            const goal = await this._loadGoal();
            if (goal) await this._rotateSessionUnsafe(data, goal, branch, last, { reason: 'token_threshold' });
          } catch (error) { this.logger?.warn?.('[ai-roadmap] threshold recovery failed', error.message); }
        }
      }
    }
    if (changed) await this._writeJson(this._file(BRANCHES_FILE), data);
  }

  _requireBranch(data, branchId) {
    const branch = data.branches.find((item) => item.id === branchId);
    if (!branch) throw new RoadmapError('NOT_FOUND', `找不到分支：${branchId}`);
    return branch;
  }

  _requireNode(branch, nodeId) {
    if (!nodeId) return null;
    const node = branch.nodes.find((item) => item.id === nodeId);
    if (!node) throw new RoadmapError('NOT_FOUND', `分支「${branch.title}」中找不到节点：${nodeId}`);
    return node;
  }

  _pickNextNode(branch) {
    return branch.nodes.find((node) => node.status === 'pending')
      ?? branch.nodes.find((node) => ['blocked', 'review'].includes(node.status))
      ?? null;
  }

  /** Local-only facts: never ask a model to guess branch state or progress. */
  async _localFactsUnsafe(branch, mainRef) {
    const facts = { projectId: projectId(this.root), headSha: null, fingerprint: null, dirty: false, changedFiles: [], latestCommit: null, behindMain: null, aheadMain: null };
    if (!branch?.worktreePath || !this._isMaterialized(branch) || branch.status === 'merged') return facts;
    try {
      await this._assertWorktree(branch);
      // Polling calls this for every branch. Run the independent local Git
      // reads concurrently so one status refresh cannot stall the UI for dozens
      // of seconds; no model is involved.
      const [head, entries, log, changed, counts] = await Promise.all([
        headSha(branch.worktreePath).catch(() => null),
        statusEntries(branch.worktreePath),
        git(branch.worktreePath, ['log', '-1', '--format=%h %s']).catch(() => ({ ok: false, stdout: '' })),
        changedFilesSince(branch.worktreePath, branch.baseSha).catch(() => []),
        mainRef
          ? git(branch.worktreePath, ['rev-list', '--left-right', '--count', `refs/heads/${mainRef}...HEAD`])
          : Promise.resolve({ ok: false, stdout: '' }),
      ]);
      facts.headSha = head || null;
      facts.dirty = entries.length > 0;
      // Never hash the tracked repository on a board refresh. Busy workers
      // cannot be approved and may be writing large temporary outputs.
      if (!branch.nodes.some(n => n.status === 'running'))
        facts.fingerprint = await workingFingerprint(branch.worktreePath, head, entries).catch(() => null);
      facts.latestCommit = String(log?.stdout ?? '').trim() || null;
      facts.changedFiles = changed;
      if (counts?.ok) {
        const [behind, ahead] = counts.stdout.trim().split(/\s+/).map(Number);
        if (Number.isFinite(behind) && Number.isFinite(ahead)) { facts.behindMain = behind; facts.aheadMain = ahead; }
      }
    } catch { facts.dirty = true; }
    return facts;
  }

  /** Git-tracked and non-ignored untracked files used only to verify glue splits. */
  async _scopeInventoryUnsafe(branch) {
    const cwd = this._isMaterialized(branch) && branch.worktreePath ? branch.worktreePath : this.root;
    if (cwd !== this.root) { try { await this._assertWorktree(branch); } catch { return null; } }
    const result = await git(cwd, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
    if (!result.ok) return null;
    return String(result.stdout ?? '').split('\0').filter(Boolean);
  }

  async _scopeRepairUnsafe(branch, node, { live = false } = {}) {
    if (live && node.startSha) await this._assertWorktree(branch);
    const paths = await this._scopeInventoryUnsafe(branch);
    const repair = previewScopeRepair(node.scope, { paths });
    if (!scopePrefixWarnings(this.root, repair.after).length) return repair;
    const cwd = this._isMaterialized(branch) && branch.worktreePath ? branch.worktreePath : this.root;
    const files = live && node.startSha
      ? (await changesSince(cwd, node.startSha)).files : node.audit?.files ?? [];
    const sameName = path.basename(this.root);
    const sameNameExists = await Promise.all([...new Set([cwd, this.root])].map(dir =>
      access(path.join(dir, sameName)).then(() => true, error => error.code !== 'ENOENT')));
    const result = prefixRepair(this.root, repair, paths, files.map(file => file.path), sameNameExists.some(Boolean));
    if (!result.prefixWarnings?.length && !node.startSha && node.status === 'pending' && !node.scopeBasis) {
      result.prefixWarnings = scopePrefixWarnings(this.root, repair.after).map(w => ({ ...w, ambiguous: true }));
      result.safe = false;
    }
    if (result.prefixWarnings?.length) {
      result.previewToken = createHash('sha256').update(JSON.stringify([result.before, result.after, result.prefixWarnings, files.map(file => file.path)])).digest('hex');
    }
    return result;
  }

  async getState() {
    return this._run(async () => {
      await this._recoverInterruptedRuns();
      const goal = await this._loadGoal();
      const { exists, data } = await this._loadBranches();
      // A first read must not create branches.json and block explicit initialization.
      const { versions: versionsData, modules: modulesData } = await this._ensureIterationUnsafe(data, { persist: exists || !!goal });
      const selectedId = versionsData.currentVersionId;
      await this._retryReports(data, await this.controllerProvider?.());
      const visible = data.branches.filter((branch) => (branch.version ?? selectedId) === selectedId);
      const sessions = {};
      for (const branch of data.branches) sessions[branch.id] = await this._loadSession(branch.id);
      const allNodes = visible.flatMap((branch) => branch.nodes ?? []);
      const counts = { total: allNodes.length, done: 0, running: 0, review: 0, blocked: 0, pending: 0 };
      for (const node of allNodes) counts[node.status in counts ? node.status : 'pending'] += 1;
      const redItems = [];
      const mainRef = await getDefaultBranch(this.root).catch(() => null);
      const localFacts = new Map();
      await Promise.all(data.branches.map(async (branch) => {
        localFacts.set(branch.id, await this._localFactsUnsafe(branch, mainRef));
      }));
      const scopeRepairs = new Map();
      await Promise.all(data.branches.map(async (branch) => {
        for (const node of branch.nodes ?? []) {
          if (node.status === 'done') continue;
          const replay = previewScopeRepair(node.scope);
          if (replay.changed || replay.unresolved.length || ((node.audit?.status === 'warning' || !node.startSha && !node.scopeBasis) && scopePrefixWarnings(this.root, replay.after).length)) {
            const repair = await this._scopeRepairUnsafe(branch, node);
            if (repair.changed || repair.unresolved.length || repair.prefixWarnings?.length) scopeRepairs.set(`${branch.id}/${node.id}`, repair);
          }
        }
      }));
      const enriched = data.branches.map((branch) => {
        const latestAuditNode = [...branch.nodes].reverse().find((node) => node.audit) ?? null;
        const session = sessions[branch.id];
        const local = localFacts.get(branch.id);
        // Older builds accepted polite placeholder next-stage text as a real
        // proposal. Hide those records on read until their next report refreshes them.
        const nextStage = branch.nextStage && isPlaceholderNext(branch.nextStage.title) && isPlaceholderNext(branch.nextStage.goal)
          ? null : branch.nextStage ? { ...branch.nextStage, scopeWarnings: scopePrefixWarnings(this.root, branch.nextStage.scope) } : null;
        const auditBlocked = latestAuditNode === branch.nodes.at(-1) && latestAuditNode?.status !== 'done' && hasScopeAuditWarning(latestAuditNode?.audit);
        const nextTarget = auditBlocked ? auditBoundaryReasons(latestAuditNode).at(-1) : isPlaceholderNext(branch.nextTarget) ? '' : branch.nextTarget;
        const modelConfig = branch.modelConfig?.mode === 'custom' && branch.modelConfig.provider && branch.modelConfig.model
          ? { mode: 'custom', provider: branch.modelConfig.provider, model: branch.modelConfig.model, ...(branch.modelConfig.reasoningEffort ? { reasoningEffort: branch.modelConfig.reasoningEffort } : {}) }
          : { mode: 'inherit' };
        const runsWithModel = branch.nodes.filter((node) => node.run?.modelSelection || node.run?.model);
        const running = runsWithModel.find((node) => node.run?.status === 'running') || null;
        const lastRun = runsWithModel[runsWithModel.length - 1] || null;
        return {
          ...branch,
          ...(auditBlocked ? { summary: auditBoundaryReasons(latestAuditNode).join('；') } : {}),
          // Read-only repair preview for legacy glued scopes. Nothing is
          // written until the user confirms repair on this exact node.
          nodes: (branch.nodes ?? []).map((node) => ({ ...node, scopeRepairRecord: node.scopeRepair?.confirmed ? node.scopeRepair : null, scopeRepair: scopeRepairs.get(`${branch.id}/${node.id}`) ?? null })),
          materialized: this._isMaterialized(branch),
          readiness: this._readinessUnsafe(data, branch),
          nextStage,
          nextTarget,
          local, acceptance: evaluateAcceptance(branch, local),
          modelConfig,
          activeRunModel: running?.run?.modelSelection || null,
          lastRunModel: lastRun?.run?.modelSelection || null,
          lastRunModelLabel: lastRun?.run?.model || '',
          activeSessionId: session.activeSessionId,
          sessionTokenTotal: session.tokenTotal ?? 0,
          sessionTokenEstimated: session.tokenEstimated,
          lastResetReason: session.lastResetReason ?? null,
          archived: this._versionOf(versionsData, branch.version)?.status === 'archived',
          displaySummary: deriveSummary(auditBlocked ? { ...branch, summary: auditBoundaryReasons(latestAuditNode).join('；') } : branch),
          displayNextTarget: nextTarget || this._pickNextNode(branch)?.title || (branch.status === 'merged' ? '已合并' : '尚未设置下一步目标'),
          plainChangeSummary: plainChangeSummary(latestAuditNode),
          latestAuditNodeId: latestAuditNode?.id ?? null,
        };
      });
      for (const branch of enriched) {
        branch.acceptance = evaluateAcceptance(branch, branch.local);
        if (branch.acceptance.status === 'blocked' && visible.some(b => b.id === branch.id)) {
          redItems.push({ branchId: branch.id, kind: branch.merge?.status === 'conflict' ? 'merge_conflict' : 'audit',
            message: branch.acceptance.reasons.join('；') || branch.alertMessage });
        }
      }
      const overlaps = overlapWarnings(enriched.map((branch) => ({
        id: branch.id, title: branch.title, gitBranch: branch.gitBranch, status: branch.status,
        archived: branch.archived, files: branch.local.changedFiles,
      })));
      for (const branch of enriched) branch.overlapWarnings = overlaps.byBranch.get(branch.id) ?? [];
      for (const branch of enriched) {
        branch.dependencies = (branch.dependsOnBranchIds ?? []).map((id) => {
          const dependency = enriched.find((item) => item.id === id);
          if (!dependency) return null;
          const sync = (branch.dependencySyncs ?? []).find((entry) => entry.branchId === id && entry.mergedSha === dependency.mergedSha);
          return { id, title: dependency.title, gitBranch: dependency.gitBranch, status: dependency.status, ready: dependency.status === 'merged',
            synchronized: !!sync, synchronizedAt: sync?.syncedAt ?? null, syncCommit: sync?.mergeCommit ?? null };
        }).filter(Boolean);
      }
      const modules = modulesData.modules.map((module) => {
        const linked = enriched.filter((branch) => (branch.version ?? versionsData.versions[0].id) === (module.version ?? versionsData.currentVersionId) && (module.branchIds ?? []).includes(branch.id));
        const nodes = linked.flatMap((b) => b.nodes ?? []);
        const done = nodes.filter((n) => n.status === 'done').length;
        const focus = [...linked].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0];
        return {
          ...module,
          branches: linked.map((b) => ({ id: b.id, title: b.title, gitBranch: b.gitBranch, status: b.status, alert: !!b.alert, version: b.version })),
          progress: { total: nodes.length, done, percent: linked.length ? Math.round(linked.reduce((sum, b) => sum + b.acceptance.estimatedProgress, 0) / linked.length) : 0, estimated: true },
          brief: focus ? deriveSummary(focus) : '尚无关联分支',
          nextTarget: focus?.nextTarget || focus?.nodes?.find((n) => n.status !== 'done')?.title || '—',
          archived: linked.length ? linked.every((b) => this._versionOf(versionsData, b.version)?.status === 'archived') : false,
        };
      });
      const versions = versionsData.versions.map((v) => this._publicVersion(v, enriched.filter((b) => (b.version ?? versionsData.versions[0].id) === v.id)));
      const currentVersion = versions.find((v) => v.id === selectedId) ?? null;
      const planning = await planningState(this);
      const autoPlan = planning.status === 'preview' ? { ...planning.record, modules: planning.record.modules.map(m => ({ ...m, scopeWarnings: scopePrefixWarnings(this.root, m.firstNode.scope) })) } : null;

      const defaultRoute = this._readDefaultModelUnsafe();
      const modelCatalog = await this._cachedModelCatalogUnsafe();
      const controller = this.controllerProvider ? await this.controllerProvider() : null;
      // Read-only inbox rendered by the explicitly assigned controller's DSH
      // dock. It is derived from persisted stageReports, so reloads are
      // idempotent: one run/report id is shown as one receipt, never re-injected
      // as user input and never copied to an unrelated conversation.
      const reportInbox = controller?.sessionId ? enriched.flatMap((branch) => (branch.stageReports ?? [])
        // A report saved before a controller was assigned (or while it was
        // offline) becomes claimable once a real controller is explicitly
        // chosen. Reports already addressed to a different controller never
        // migrate to another conversation.
        .filter((item) => item.mainSynced !== true && item.delivery
          && (item.controllerSessionId === controller.sessionId || !item.controllerSessionId))
        .map((item) => ({
          ...item, branchId: branch.id, branchTitle: branch.title,
          unread: !item.readAt,
          pending: !item.handledAt && branch.nextStage?.status === 'proposed' && branch.nextStage.sourceRunId === item.runId,
          stale: !!item.handledAt || branch.nextStage?.sourceRunId !== item.runId || branch.nextStage?.status !== 'proposed',
          currentAcceptance: branch.acceptance || null,
          currentNextStage: branch.nextStage || null,
        })))
        .sort((a, b) => String(a.at).localeCompare(String(b.at))) : [];
      const initialized = !!goal && exists;
      return {
        root: this.root, projectId: projectId(this.root), initialized, changes:await changeView(this),
        planning: {status:planning.status, error:planning.error, id:planning.record?.id, progress:planning.status === 'generating' ? this._control.planningProgress : null, metrics:planning.record?.metrics ?? null, historical:planning.historical ? planning.record : null}, goal: goal ?? null, audit: data.audit, branches: enriched,
        versions, currentVersionId: selectedId, currentVersion, modules,
        sessions, progress: { ...counts, percent: visible.length ? Math.round(visible.reduce((sum, b) => sum + (enriched.find((item) => item.id === b.id)?.acceptance?.estimatedProgress ?? 0), 0) / visible.length) : 0, estimated: true },
        overlapWarnings: overlaps.all, redCount: redItems.length, redItems, now: nowIso(), autoCompactTokens: this.autoCompactTokens, autoPlan,
        controller, reportInbox,
        defaultModel: defaultRoute.selection, defaultModelError: defaultRoute.selection ? null : defaultRoute.error,
        modelCatalog,
      };
    });
  }

  async setGoal(input = {}) {
    return this._run(async () => {
      const previous = await this._loadGoal();
      const title = requireText(input.title, '总目标标题', 180);
      const objective = optionalText(input.objective, '总目标说明') ?? previous?.objective ?? '';
      const plan = optionalText(input.plan, '全局方案') ?? previous?.plan ?? '';
      const at = nowIso();
      if (previous && (previous.title !== title || previous.objective !== objective || previous.plan !== plan)
          && (!input.confirmEdit || input.expectedUpdatedAt !== previous.updatedAt))
        throw new RoadmapError('CONFLICT','请明确确认编辑当前总目标并刷新版本');
      if (previous && previous.title === title && previous.objective === objective && previous.plan === plan) return previous;
      const goal = { ...previous, projectId:projectId(this.root), revision:(previous?.revision || 0)+1, version: 1, title, objective, plan, createdAt: previous?.createdAt ?? at, updatedAt: at };
      await mkdir(this.aiDir, { recursive: true });
      await this._writeJson(this._file(GOAL_FILE), goal);
      await this._saveMetaFiles();
      await mkdir(this.sessionsDir, { recursive: true });
      return goal;
    });
  }

  async selectVersion(input = {}) {
    return this._run(async () => {
      const { versions } = await this._ensureIterationUnsafe((await this._loadBranches()).data);
      const version = this._versionOf(versions, input.versionId);
      if (!version) throw new RoadmapError('NOT_FOUND', '找不到要切换的版本');
      versions.currentVersionId = version.id;
      await this._writeJson(this._file(VERSIONS_FILE), versions);
      return this._publicVersion(version, (await this._loadBranches()).data.branches.filter((b) => b.version === version.id));
    });
  }

  async createVersion(input = {}) {
    return this._run(async () => {
      const goal = await this._loadGoal();
      if (!goal) throw new RoadmapError('NOT_READY', '请先设置总目标');
      const { data } = await this._loadBranches();
      const { versions } = await this._ensureIterationUnsafe(data);
      const label = requireText(input.label, '版本号', 40);
      if (!/^v?\d+(?:\.\d+)*$/i.test(label)) throw new RoadmapError('BAD_REQUEST', '版本号格式示例：v1.0、v2.0、v2.1');
      const normalizedLabel = label.toLowerCase().startsWith('v') ? `v${label.slice(1)}` : `v${label}`;
      if (versions.versions.some((v) => v.label.toLowerCase() === normalizedLabel.toLowerCase())) throw new RoadmapError('BAD_REQUEST', `版本 ${normalizedLabel} 已存在`);
      const at = nowIso();
      const previous = input.parentVersionId
        ? this._versionOf(versions, input.parentVersionId)
        : [...versions.versions].reverse().find((v) => v.status === 'active') ?? versions.versions.at(-1);
      if (!previous) throw new RoadmapError('NOT_FOUND', '找不到父版本');
      if (previous.status === 'active') {
        previous.status = 'archived';
        previous.archivedAt = at;
        previous.endedAt = at;
      }
      let baselineSha = input.baselineSha ? requireText(input.baselineSha, '基线 commit', 100) : null;
      if (!baselineSha) {
        try { baselineSha = await text(this.root, ['rev-parse', 'HEAD']); } catch { baselineSha = null; }
      }
      const version = {
        id: shortId('v'), label: normalizedLabel, title: optionalText(input.title, '版本标题', 180) || normalizedLabel,
        description: optionalText(input.description, '版本说明') ?? '', status: 'active', parentVersionId: previous.id,
        baselineSha, createdAt: at, startedAt: at, endedAt: null, archivedAt: null,
      };
      versions.versions.push(version);
      versions.currentVersionId = version.id;
      await this._writeJson(this._file(VERSIONS_FILE), versions);
      return this._publicVersion(version, []);
    });
  }

  async saveModule(input = {}) {
    return this._run(async () => {
      await this._guardDraft();
      const { data } = await this._loadBranches();
      const { versions, modules } = await this._ensureIterationUnsafe(data);
      let module = input.id ? modules.modules.find((m) => m.id === input.id) : null;
      if (module && this._versionOf(versions, module.version)?.status === 'archived') throw new RoadmapError('READ_ONLY', '归档版本的开发模块只读');
      if (input.id && !module) throw new RoadmapError('NOT_FOUND', '找不到开发模块');
      if (!module) {
        module = { id: shortId('m'), version: input.version || versions.currentVersionId, branchIds: [], auto: false, createdAt: nowIso(), branchIds: Array.isArray(input.branchIds) ? input.branchIds : [] };
        modules.modules.push(module);
      } else {
        // Once the user edits or curates a module it owns its own identity;
        // later branch text edits must not overwrite the product-level name.
        module.auto = false;
      }
      if (input.name !== undefined) module.name = requireText(input.name, '模块名', 120);
      if (input.description !== undefined) module.description = optionalText(input.description, '模块说明') ?? '';
      if (input.plan !== undefined) module.plan = optionalText(input.plan, '模块方案') ?? '';
      if (Array.isArray(input.branchIds)) {
        for (const id of input.branchIds) {
          const branch = this._requireBranch(data, id);
          this._assertWritable(versions, branch);
          branch.moduleId = module.id;
          if (!module.branchIds.includes(id)) module.branchIds.push(id);
        }
      }
      module.updatedAt = nowIso();
      await this._writeJson(this._file(MODULES_FILE), modules);
      await this._writeJson(this._file(BRANCHES_FILE), data);
      return module;
    });
  }

  async _ensureRepository() {
    if (!(await isRepo(this.root))) {
      await gitOk(this.root, ['init', '-b', 'main']);
    }
    // Git discovers parent repositories even in an otherwise empty subdirectory.
    if (path.relative(await realpath(this.root), await realpath(await repoRoot(this.root)))) {
      throw new RoadmapError('CONFLICT', '当前目录属于上级 Git 仓库，请选择独立仓库根目录或先在此目录单独初始化 Git');
    }
    await checkLocalPath(this.root,path.join(this.root,'.git'),{directory:true});
    await checkLocalPath(this.root,path.join(this.root,'.git','info','exclude'));
    await appendExclude(this.root);
    if (!(await refExists(this.root, 'HEAD'))) {
      // Never sweep a user's existing working tree into an automatic baseline.
      // When the folder wasn't a repository yet, create an empty root commit;
      // the user's files remain untracked and each branch starts from a clean
      // tree. An existing repository already has its own HEAD and is untouched.
      await gitOk(this.root, ['commit', '--no-verify', '--allow-empty', '-m', 'chore(roadmap): initial baseline']);
    }
  }

  async _assertWorktree(branch) {
    if (!this._isMaterialized(branch) || !branch.worktreePath) {
      throw new RoadmapError('BRANCH_NOT_MATERIALIZED', `分支「${branch.title}」尚未开工：首次派发或冷重启时才会创建 Git 分支与 worktree`);
    }
    await assertTree(this.root, branch);
  }

  _isMaterialized(branch) {
    // Older roadmap files predate lazy materialization and already own a
    // worktree. Only an explicit false means "planned but not created yet".
    return branch?.materialized !== false;
  }

  _readinessUnsafe(data, branch) {
    if (branch.status === 'merged') return { state: 'merged', label: '已合并', blockers: [] };
    if (this._isMaterialized(branch)) return { state: 'active', label: '已开工', blockers: [] };
    const blockers = (branch.dependsOnBranchIds ?? []).map((id) => {
      const dependency = data.branches.find((item) => item.id === id);
      if (!dependency) return { id, title: `未知前置 ${id}`, gitBranch: '' };
      return dependency.status === 'merged' ? null : { id: dependency.id, title: dependency.title, gitBranch: dependency.gitBranch };
    }).filter(Boolean);
    if (blockers.length) return { state: 'waiting', label: '等待前置', blockers };
    return { state: 'ready', label: '可开工', blockers: [] };
  }

  async _materializeBranchUnsafe(data, branch) {
    if (this._isMaterialized(branch)) return branch;
    this._assertDependenciesMergedUnsafe(data, branch);
    let parent = null;
    if (branch.parentId) {
      parent = this._requireBranch(data, branch.parentId);
      // A child's first launch may be what first needs its parent branch ref.
      // Materializing the ancestor chain is the minimum needed to fork safely.
      await this._materializeBranchUnsafe(data, parent);
    }
    await this._ensureRepository();
    let baseRef;
    if (parent) {
      baseRef = `refs/heads/${parent.gitBranch}`;
    } else {
      const defaultBranch = await getDefaultBranch(this.root);
      baseRef = `refs/heads/${await this._branchRefName(defaultBranch)}`;
    }
    if (!(await refExists(this.root, baseRef))) {
      throw new RoadmapError('NOT_READY', `无法找到开工基线 ${baseRef}，未启动执行 Agent`);
    }
    let baseSha = await text(this.root, ['rev-parse', baseRef]);
    const plannedPath = plannedTree(this.root, branch);
    const dir = path.dirname(plannedPath);
    if (branch.plannedWorktreePath && branch.plannedWorktreePath !== plannedPath)
      throw new RoadmapError('CONFLICT','计划工作树目录与分支不匹配');
    await checkLocalPath(this.root, dir, {directory:true});
    await checkLocalPath(this.root, path.join(this.root,'.git','worktrees'), {directory:true});
    const requestedBranch = branch.gitBranch || `roadmap/${branch.id}`;
    // Only adopt a leftover inside this branch's own planned directory (or a
    // suffixed sibling). An unrelated user worktree with the same suggested
    // branch name must never be mistaken for our interrupted first launch.
    const entries = await readdir(dir,{withFileTypes:true}).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    let worktreePath;
    for (const entry of entries) {
      const candidate = path.join(dir, entry.name);
      if (!ownsName(plannedPath, candidate) || !entry.isDirectory()) continue;
      try { await access(path.join(candidate,'.git')); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      await assertTree(this.root, {...branch,gitBranch:requestedBranch,worktreePath:candidate});
      if (worktreePath) throw new RoadmapError('CONFLICT','发现多个分支现场，已停止自动恢复');
      worktreePath = candidate;
    }
    const adopted = !!worktreePath;
    let gitBranch = requestedBranch;
    if (adopted) {
      // A crash may have happened after worktree creation and before we saved
      // the opening baseline. Recover the actual fork point instead of
      // recording a newer main tip (or the first main tip if also recovered).
      baseSha = await mergeBase(this.root, `refs/heads/${gitBranch}`, baseRef) || baseSha;
    } else {
      let suffix = 2;
      while (await refExists(this.root, `refs/heads/${gitBranch}`)) gitBranch = `${requestedBranch}-${suffix++}`;
      if (gitBranch !== requestedBranch) {
        branch.gitBranch = gitBranch;
        await this._writeJson(this._file(BRANCHES_FILE), data);
      }
      worktreePath = await reserveTree(this.root, plannedPath);
      await gitOk(this.root, ['worktree', 'add', '-b', gitBranch, worktreePath, baseSha]);
      await assertTree(this.root, {...branch,gitBranch,worktreePath});
    }
    const at = nowIso();
    branch.materialized = true;
    branch.gitBranch = gitBranch;
    branch.worktreePath = worktreePath;
    branch.baseSha = baseSha;
    branch.materializedAt = at;
    branch.updatedAt = at;
    await this._writeJson(this._file(BRANCHES_FILE), data);
    await this._appendEvent(branch.id, {
      type: 'branch_materialized',
      title: adopted ? '恢复已创建的分支开工现场' : '已创建 Git 分支与 worktree',
      text: `分支目标：${branch.goal}\nGit 分支：${gitBranch}\nWorktree：${worktreePath}\n开工基线：${baseSha.slice(0, 8)}${parent ? `（父分支「${parent.title}」）` : '（最新正式基线）'}\n这是第一次真正开工，规划确认阶段未创建这些 Git 资源。`,
      meta: { gitBranch, worktreePath, baseSha, parentId: parent?.id ?? null, recovered: adopted },
    });
    return branch;
  }

  async _guardDraft() {
    if (this.stagingInitialPlan) return;
    const p = await planningState(this);
    if (['generating','preview'].includes(p.status)) throw new RoadmapError('CONFLICT','请先确认或取消规划草稿');
  }

  async createBranch(input = {}) {
    return this._run(async () => {
      await this._guardDraft();
      const goal = await this._loadGoal();
      if (!goal) throw new RoadmapError('NOT_READY', '请先在主对话中设置总目标');
      const { data } = await this._loadBranches();
      const { versions, modules } = await this._ensureIterationUnsafe(data);
      const versionId = input.version || versions.currentVersionId;
      const version = this._versionOf(versions, versionId);
      if (!version) throw new RoadmapError('NOT_FOUND', '找不到目标版本，请先选择或创建版本');
      if (version.status === 'archived') throw new RoadmapError('READ_ONLY', `「${version.label}」已归档锁定，不能新建分支`);
      const title = requireText(input.title, '分支标题', 180);
      const branchGoal = requireText(input.goal, '分支目标', 12000);
      const plan = optionalText(input.plan, '分支方案') ?? '';
      const contract = optionalText(input.contract, '技术契约', 8000) ?? '';
      const summary = optionalText(input.summary, '现状摘要') ?? '';
      const nextTarget = optionalText(input.nextTarget, '下一步目标') ?? '';
      let parent = null;
      if (input.parentId) parent = this._requireBranch(data, input.parentId);
      let derivedFrom = null;
      if (input.derivedFromBranchId) derivedFrom = this._requireBranch(data, input.derivedFromBranchId);
      let id = shortId('b');
      while (data.branches.some(item => item.id === id)) id = shortId('b');
      let gitBranch = `roadmap/${id}`;
      if (input.gitBranchName) {
        const requested = normalizeFeatBranch(input.gitBranchName);
        let candidate = requested;
        let suffix = 2;
        const claimed = new Set(data.branches.map((item) => item.gitBranch).filter(Boolean));
        while (claimed.has(candidate)) {
          candidate = `${requested}-${suffix++}`;
        }
        gitBranch = candidate;
      }
      const worktreeSlot = data.branches.reduce((max,b) => Math.max(max, b.worktreeSlot ?? 0), 0) + 1;
      const identity = { id, projectId: projectId(this.root), worktreeSlot };
      const plannedWorktreePath = plannedTree(this.root, identity);
      const at = nowIso();
      const branch = {
        ...identity, title, goal: branchGoal, plan, contract, summary, nextTarget, parentId: parent?.id ?? null,
        version: versionId, derivedFromBranchId: derivedFrom?.id ?? null, moduleId: input.moduleId ?? null,
        role: input.branchRole === 'prerequisite' ? 'prerequisite' : 'feature',
        rationale: optionalText(input.branchRationale, '独立分支理由', 2000) ?? '',
        dependsOnBranchIds: [],
        gitBranch, materialized: false, worktreePath: null, plannedWorktreePath,
        status: 'active', baseSha: null, materializedAt: null, createdAt: at, updatedAt: at,
        nodes: [], alert: false, alertMessage: '', merge: null,
      };
      let module = input.moduleId ? modules.modules.find((m) => m.id === input.moduleId) : null;
      if (module && module.version !== versionId) throw new RoadmapError('BAD_REQUEST', '开发模块与分支必须属于同一版本');
      if (!module) {
        module = {
          id: shortId('m'), name: title, description: branchGoal, plan, version: versionId,
          branchIds: [], auto: true, createdAt: at, updatedAt: at,
        };
        modules.modules.push(module);
      }
      module.branchIds.push(id);
      branch.moduleId = module.id;
      data.branches.push(branch);
      await this._writeJson(this._file(BRANCHES_FILE), data);
      await this._writeJson(this._file(MODULES_FILE), modules);
      await this._appendEvent(id, {
        type: 'branch_created', title: parent ? `从「${parent.title}」分叉` : '创建分支',
        text: `分支目标：${branchGoal}\n当前方案：${plan || '尚未填写'}\n下一步目标：${nextTarget || '尚未设置'}\n当前仅登记逻辑分支；首次派发或冷重启时才创建 Git 分支、worktree 和开工基线。`,
        meta: { parentId: parent?.id ?? null, gitBranch, materialized: false },
      });
      return branch;
    });
  }

  async _branchRefName(defaultBranch) {
    if (await refExists(this.root, `refs/heads/${defaultBranch}`)) return defaultBranch;
    return currentBranch(this.root);
  }

  async addNode(input = {}) {
    return this._run(async () => {
      const { data } = await this._loadBranches();
      const { versions, modules } = await this._ensureIterationUnsafe(data);
      const branch = this._requireBranch(data, input.branchId);
      this._assertWritable(versions, branch);
      if (branch.status === 'merged') throw new RoadmapError('BAD_REQUEST', '已合并的分支不能继续添加节点');
      const title = requireText(input.title, '节点标题', 180);
      const goal = requireText(input.goal, '节点目标', 12000);
      const scope = normalizeScope(input.scope);
      const scopeWarnings = scopePrefixWarnings(this.root, scope);
      if (scopeWarnings.length && !this.stagingInitialPlan && input.confirmScopePrefix !== true)
        throw new RoadmapError('CONFIRM_REQUIRED', `请修改或明确确认同名子目录：${scopeWarnings.map(w => w.reason).join('；')}`);
      const used = new Set(branch.nodes.map((node) => node.id));
      let index = branch.nodes.length + 1;
      while (used.has(`n${index}`)) index += 1;
      const at = nowIso();
      const node = {
        id: `n${index}`, title, goal, scope, scopeBasis: 'repository-root', status: 'pending', createdAt: at, updatedAt: at,
        startSha: null, runSeq: 0, run: null, wip: [], commit: null, audit: null, retries: 0,
      };
      branch.nodes.push(node);
      if (!branch.nextTarget) branch.nextTarget = title;
      branch.updatedAt = at;
      await this._writeJson(this._file(BRANCHES_FILE), data);
      await this._appendEvent(branch.id, {
        type: 'node_added', title: `新增节点 ${node.id} · ${title}`,
        text: `节点目标：${goal}\n允许改动路径：${scope.length ? scope.join('、') : '未额外限制（仍须与目标直接相关）'}`,
        nodeId: node.id,
      });
      return node;
    });
  }

  /** Pure preview endpoint: never mutates branches.json or the worktree. */
  async getScopeRepairPreview(input = {}) {
    return this._run(async () => {
      const { data } = await this._loadBranches();
      const branch = this._requireBranch(data, input.branchId);
      const node = this._requireNode(branch, input.nodeId);
      if (!node) throw new RoadmapError('NOT_FOUND', '请指定需要修复的节点');
      return {
        branchId: branch.id, nodeId: node.id, nodeTitle: node.title,
        ...await this._scopeRepairUnsafe(branch, node, { live: true }),
        requiresConfirmation: true,
      };
    });
  }

  /**
   * Apply a confirmed scope repair. The preview is recomputed under the queue;
   * only cleaned, independently validated entries are persisted. This does not
   * stage, commit, accept or otherwise change the node's code or review state.
   */
  async repairNodeScope(input = {}) {
    return this._run(async () => {
      if (input.confirm !== true) {
        throw new RoadmapError('CONFIRM_REQUIRED', '请先查看路径修复预览，并明确确认后再应用');
      }
      const { data } = await this._loadBranches();
      const branch = this._requireBranch(data, input.branchId);
      const node = this._requireNode(branch, input.nodeId);
      this._assertWritable((await this._ensureIterationUnsafe(data)).versions, branch);
      if (!node || ['done','running','starting','auditing'].includes(node.status) || ['running','starting'].includes(node.run?.status) || branch.status === 'merged') throw new RoadmapError('NOT_READY', '不能修改运行中或已验收节点');
      const preview = await this._scopeRepairUnsafe(branch, node, { live: true });
      if (input.before && JSON.stringify(input.before) !== JSON.stringify(preview.before)) throw new RoadmapError('CONFLICT', '路径已变化，请重新预览');
      if (preview.prefixWarnings?.length && (!input.before || input.previewToken !== preview.previewToken)) throw new RoadmapError('CONFIRM_REQUIRED', '路径或实际改动已变化，请重新获取并确认路径修复预览');
      if (!preview.changed && !preview.unresolved.length && !preview.prefixWarnings?.length) return { branchId: branch.id, nodeId: node.id, scope: node.scope, changed: false };
      if (input.scope === undefined) {
        if (!preview.safe) {
          const reasons = [...preview.unresolved, ...(preview.prefixWarnings ?? []).filter(item => item.ambiguous)].map(item => item.reason);
          throw new RoadmapError('BAD_REQUEST', `还有无法安全判定的路径：${reasons.join('；')}`);
        }
        // Keep the default path conservative: without explicit replacement
        // entries, only a preview that resolved every legacy item is written.
        if (!preview.after.length) throw new RoadmapError('BAD_REQUEST', '修复后的允许路径不能为空');
      }
      const candidate = normalizeScope(input.scope !== undefined ? input.scope : preview.after);
      if (preview.unresolved.length && JSON.stringify(candidate) === JSON.stringify(preview.after))
        throw new RoadmapError('BAD_REQUEST', '仍有未判定路径，请人工补充或更正');
      if (candidate.some(value => isWholeRepoPattern(value) && !preview.before.includes(value))) throw new RoadmapError('BAD_REQUEST', '不能通过修复授权整个仓库');
      if (!candidate.length) throw new RoadmapError('BAD_REQUEST', '修复后的允许路径不能为空');
      const finalPreview = previewScopeRepair(candidate);
      if (finalPreview.changed || finalPreview.unresolved.length) {
        throw new RoadmapError('BAD_REQUEST', '修复结果仍含格式异常或有歧义的路径，请拆成独立条目后再确认');
      }
      const before = preview.before;
      node.scope = candidate;
      node.scopeBasis = 'repository-root';
      node.updatedAt = nowIso();
      node.scopeRepair = { at: node.updatedAt, before, after: candidate, confirmed: true };
      branch.updatedAt = nowIso();
      let audit = null;
      if (node.startSha) {
        // Re-run the real Git/path audit against the repaired list. A preview
        // never clears an alert merely because the syntax looked wrong.
        audit = await this._auditUnsafe(data, await this._loadGoal(), branch, node, { reason: 'scope_repair_confirmed' });
        if (audit.status === 'clean') {
          branch.summary = `节点「${node.title}」允许路径已修正并重新审计通过，当前改动 ${audit.total.files} 个文件。`;
          branch.nextTarget = node.status === 'review' ? '请检查当前改动并明确验收' : '按当前节点目标继续';
          if (branch.nextStage?.sourceNodeId === node.id) {
            branch.nextStage.status = 'needs_reconfirmation';
            branch.nextStage.reconfirmationReason = '路径已修复且重新审计通过。旧阶段建议可能基于修复前的审计结果，请重新明确下一阶段目标。';
            const session = await this._loadSession(branch.id);
            if (session.draft?.runId === branch.nextStage.sourceRunId) {
              session.draft.invalidatedReason = branch.nextStage.reconfirmationReason;
              await this._writeJson(this._branchFile(branch.id), session);
            }
          }
          await this._writeJson(this._file(BRANCHES_FILE), data);
        }
      } else {
        node.audit = null;
        await this._writeJson(this._file(BRANCHES_FILE), data);
      }
      await this._appendEvent(branch.id, {
        type: 'scope_repaired', title: `已确认修复节点 ${node.id} 的允许路径`,
        text: `修复前：${before.join('、')}\n修复后：${candidate.join('、')}`,
        nodeId: node.id,
      });
      return { branchId: branch.id, nodeId: node.id, scope: candidate, changed: JSON.stringify(before) !== JSON.stringify(candidate), before, after: candidate, preview, audit };
    });
  }

  async updateBranch(input = {}) {
    return this._run(async () => {
      const { data } = await this._loadBranches();
      const { versions, modules } = await this._ensureIterationUnsafe(data);
      const branch = this._requireBranch(data, input.branchId);
      this._assertWritable(versions, branch);
      if (input.title !== undefined) branch.title = requireText(input.title, '分支标题', 180);
      if (input.goal !== undefined) branch.goal = requireText(input.goal, '分支目标', 12000);
      if (input.plan !== undefined) branch.plan = optionalText(input.plan, '分支方案') ?? '';
      if (input.contract !== undefined) branch.contract = optionalText(input.contract, '技术契约', 8000) ?? '';
      if (input.summary !== undefined) branch.summary = optionalText(input.summary, '现状摘要') ?? '';
      if (input.nextTarget !== undefined) branch.nextTarget = optionalText(input.nextTarget, '下一步目标') ?? '';
      branch.updatedAt = nowIso();
      const module = modules.modules.find((m) => m.id === branch.moduleId || m.branchIds?.includes(branch.id));
      if (module && module.auto) {
        if (input.title !== undefined) module.name = branch.title;
        if (input.plan !== undefined) module.plan = branch.plan;
        if (input.goal !== undefined) module.description = branch.goal;
        module.updatedAt = branch.updatedAt;
        await this._writeJson(this._file(MODULES_FILE), modules);
      }
      await this._writeJson(this._file(BRANCHES_FILE), data);
      await this._appendEvent(branch.id, {
        type: 'plan_updated', title: '分支目标 / 方案已更新',
        text: `现状摘要：${branch.summary || '（空）'}\n下一步目标：${branch.nextTarget || '（空）'}`,
      });
      return branch;
    });
  }

  async setAuditPolicy(input = {}) {
    return this._run(async () => {
      const { data } = await this._loadBranches();
      if (input.mode !== undefined) {
        if (!['notify_only', 'auto_retry'].includes(input.mode)) throw new RoadmapError('BAD_REQUEST', '审计模式只能是 notify_only 或 auto_retry');
        data.audit.mode = input.mode;
      }
      if (input.maxRetries !== undefined) {
        const value = Number(input.maxRetries);
        if (!Number.isInteger(value) || value < 0 || value > 10) throw new RoadmapError('BAD_REQUEST', '自动重试上限必须是 0–10 的整数');
        data.audit.maxRetries = value;
      }
      await this._writeJson(this._file(BRANCHES_FILE), data);
      return data.audit;
    });
  }

  async dispatchNode(input = {}) {
    return this._run(async () => {
      const goal = await this._loadGoal();
      if (!goal) throw new RoadmapError('NOT_READY', '请先设置总目标');
      const { data } = await this._loadBranches();
      const { versions } = await this._ensureIterationUnsafe(data);
      const branch = this._requireBranch(data, input.branchId);
      this._assertWritable(versions, branch);
      if (branch.status === 'merged') throw new RoadmapError('BAD_REQUEST', '已合并的分支不能再派发节点');
      const node = this._requireNode(branch, input.nodeId) ?? this._pickNextNode(branch);
      if (!node) throw new RoadmapError('NOT_FOUND', '没有可执行的节点，请先添加节点');
      if (node.status === 'done') throw new RoadmapError('BAD_REQUEST', `节点 ${node.id} 已验收完成`);
      if (['starting','running','auditing'].includes(node.status) || ['starting','running'].includes(node.run?.status))
        throw new RoadmapError('RUNNING', `节点 ${node.id} 正在执行中`);
      if (input.resume === true) {
        await this._assertWorktree(branch);
        const local = await workingState(branch.worktreePath, projectId(this.root));
        verifyBinding({ ...input, requireBinding: true }, branch, node, local);
        if (node.status !== 'blocked' && !blockingTest(branch, local))
          throw new RoadmapError('CONFLICT', '执行结果已经更新，请先核对最新状态，避免重复派发');
      }
      this._assertDependenciesMergedUnsafe(data, branch);
      const parent = input.parent;
      const note = optionalText(input.note, '补充说明') ?? '';
      const modelSelection = this._modelSelectionForRunUnsafe(input, branch);
      const model = this._modelLabel(modelSelection);
      return this._launchUnsafe(data, goal, branch, node, { parent, mode: node.runSeq ? 'redispatch' : 'fresh', note, model, modelSelection, delivery: input.delivery });
    });
  }

  _publicRun(run, extra = {}) {
    return {
      branchId: extra.branchId, nodeId: extra.nodeId, runId: run?.runId ?? null, childId: run?.childId ?? null,
      status: run?.status ?? null, startedAt: run?.startedAt ?? null,
    };
  }

  /** Shared read-only gate for callers that change durable state before launching. */
  _assertDependenciesMergedUnsafe(data, branch) {
    const blockers = formatDependencyBlockers(data, branch);
    if (blockers.length) throw new RoadmapError('DEPENDENCY_NOT_READY', `前置分支尚未验收并合入：${blockers.join('、')}，暂不能派发「${branch.title}」`);
  }

  /**
   * A merged prerequisite may have been developed after its dependants were
   * forked. Before a dependant may start an executor, bring the already-merged
   * prerequisite delivery into that branch's own worktree. This is a normal
   * merge commit on the dependant branch only: never a reset, rebase or force
   * update. Existing commits and dirty/untracked files are left untouched; an
   * unsafe or conflicting sync stops the launch with an explicit error.
   */
  async _syncMergedDependenciesUnsafe(data, branch, node) {
    const wanted = Array.isArray(branch.dependsOnBranchIds) ? branch.dependsOnBranchIds : [];
    if (!wanted.length) return [];
    this._assertDependenciesMergedUnsafe(data, branch);
    const synced = [];
    for (const id of wanted) {
      const dependency = data.branches.find((item) => item.id === id);
      if (!dependency?.mergedSha) {
        throw new RoadmapError('DEPENDENCY_SYNC_BLOCKED', `前置分支「${dependency?.title ?? id}」已标记合入，但没有可同步的合并提交；已停止启动执行 Agent`);
      }
      if (!(await refExists(branch.worktreePath, dependency.mergedSha))) {
        throw new RoadmapError('DEPENDENCY_SYNC_BLOCKED', `前置分支「${dependency.title}」的已合并提交 ${dependency.mergedSha.slice(0, 8)} 在本地不存在，无法同步；已停止启动执行 Agent`);
      }
      const head = await headSha(branch.worktreePath);
      if ((await git(branch.worktreePath, ['merge-base', '--is-ancestor', dependency.mergedSha, head])).ok) continue;
      const dirty = await statusEntries(branch.worktreePath);
      if (dirty.length) {
        const files = dirty.map((entry) => entry.path);
        throw new RoadmapError('DEPENDENCY_SYNC_BLOCKED', `前置分支「${dependency.title}」的成果尚未进入当前工作区，且工作区有未提交的改动或未跟踪文件（${files.slice(0, 8).join('、')}${files.length > 8 ? ' 等' : ''}）。为避免覆盖，已在启动执行 Agent 前停止，请先提交或清理后重试。`, { dependencyId: dependency.id, files });
      }
      let preview;
      try { preview = await mergeTreePreview(branch.worktreePath, head, dependency.mergedSha); }
      catch (error) { throw new RoadmapError('DEPENDENCY_SYNC_BLOCKED', `无法预检前置分支「${dependency.title}」的成果同步：${error.message}`); }
      if (!preview.clean) {
        throw new RoadmapError('DEPENDENCY_SYNC_CONFLICT', `前置分支「${dependency.title}」的成果与当前分支冲突，未启动执行 Agent，也未改动任何文件。冲突文件：${preview.files.join('、')}。请先人工处理冲突后重试。`, { dependencyId: dependency.id, files: preview.files });
      }
      const message = `chore(roadmap): sync prerequisite「${dependency.title}」\n\nMerge merged prerequisite ${dependency.id} (${dependency.mergedSha}) before starting ${node.id}: ${node.title}.`;
      const merged = await git(branch.worktreePath, ['merge', '--no-ff', '--no-verify', '--no-edit', '-m', message, dependency.mergedSha]);
      if (!merged.ok) {
        const conflicts = (await statusEntries(branch.worktreePath)).filter((entry) => ['UU', 'AA', 'DU', 'UD', 'AU', 'UA', 'DD'].includes(`${entry.x}${entry.y}`)).map((entry) => entry.path);
        if (conflicts.length) await git(branch.worktreePath, ['merge', '--abort']);
        if (conflicts.length) throw new RoadmapError('DEPENDENCY_SYNC_CONFLICT', `前置分支「${dependency.title}」的成果与当前分支冲突，未启动执行 Agent。冲突文件：${conflicts.join('、')}。请先人工处理冲突后重试。`, { dependencyId: dependency.id, files: conflicts });
        throw new RoadmapError('DEPENDENCY_SYNC_BLOCKED', `同步前置分支「${dependency.title}」的成果失败，未启动执行 Agent：${(merged.stderr || merged.stdout || '').trim().slice(0, 1200)}`, { dependencyId: dependency.id });
      }
      const afterSha = await headSha(branch.worktreePath);
      const verified = (await git(branch.worktreePath, ['merge-base', '--is-ancestor', dependency.mergedSha, afterSha])).ok;
      if (!verified) throw new RoadmapError('DEPENDENCY_SYNC_BLOCKED', `前置分支「${dependency.title}」同步后校验失败；未启动执行 Agent`, { dependencyId: dependency.id });
      const at = nowIso();
      const item = { branchId: dependency.id, title: dependency.title, gitBranch: dependency.gitBranch, mergedSha: dependency.mergedSha, fromSha: head, mergeCommit: afterSha, syncedAt: at };
      synced.push(item);
      branch.dependencySyncs = [...(Array.isArray(branch.dependencySyncs) ? branch.dependencySyncs : []).filter((entry) => entry.branchId !== dependency.id), item];
      branch.updatedAt = at;
      await this._writeJson(this._file(BRANCHES_FILE), data);
      await this._appendEvent(branch.id, {
        type: 'dependency_synced', title: `已同步前置分支成果 · ${dependency.title}`,
        text: `启动「${node.title}」前，已将前置分支「${dependency.title}」的已验收合并提交 ${dependency.mergedSha.slice(0, 8)} 合入当前分支。工作区基线 ${head.slice(0, 8)} → ${afterSha.slice(0, 8)}，后续执行 Agent 可直接读取前置成果。`,
        nodeId: node.id, meta: { dependencyId: dependency.id, mergedSha: dependency.mergedSha, fromSha: head, mergeCommit: afterSha },
      });
    }
    return synced;
  }

  /**
   * Only the contract around the current branch is injected into an executor
   * prompt. This keeps context small and gives both sides of a dependency the
   * same facts: the provider states what it exposes, consumers state what they
   * need. It is intentionally data, never an instruction to widen scope.
   */
  _contractContextUnsafe(data, branch) {
    const dependsOn = new Set(branch.dependsOnBranchIds ?? []);
    const concise = (item) => ({
      id: item.id, title: item.title, gitBranch: item.gitBranch,
      goal: item.goal?.slice(0,350), summary: item.summary?.slice(0,500), contract: item.contract?.slice(0,1200),
      plan: item.plan?.slice(0,400), status: item.status || 'active',
      mergedSha: item.mergedSha || item.merge?.mergedSha || '',
      changedFiles: (item.merge?.changed?.files ?? []).map((file) => file.path).slice(0, 16),
      pendingNodes: (item.nodes ?? []).filter((n) => n.status !== 'done').slice(0, 3).map((n) => ({ title: n.title, goal: n.goal, scope: Array.isArray(n.scope) ? n.scope.slice(0, 12) : [] })),
    });
    return {
      upstream: data.branches.filter((item) => dependsOn.has(item.id) && item.status === 'merged').map(concise),
      downstream: data.branches.filter((item) => (item.dependsOnBranchIds ?? []).includes(branch.id)).map(concise),
    };
  }

  async _launchUnsafe(data, goal, branch, node, { parent, mode = 'fresh', note = '', violations = [], model = '', modelSelection = null, delivery = 'caller' }) {
    if (!parent) throw new RoadmapError('AGENT_UNAVAILABLE', '找不到可用的主对话 Agent，请在 DSH 主对话中派发执行');
    if (!this.subagents?.startActivation) throw new RoadmapError('SUBAGENT_UNAVAILABLE', '当前 DSH 未提供子 Agent 调度服务');
    const repair = previewScopeRepair(node.scope ?? []);
    if (branch.nodes.some(n => n !== node && n.status === 'running')) throw new RoadmapError('RUNNING','同一工作树已有执行器');
    if (repair.changed || repair.unresolved.length) throw new RoadmapError('BAD_REQUEST', '请先确认修复允许路径');
    if (!node.scopeBasis && !node.startSha && scopePrefixWarnings(this.root, repair.after).length)
      throw new RoadmapError('CONFIRM_REQUIRED', '旧节点的允许路径疑似含重复项目目录前缀，请先预览并确认修复');
    // Planned branches have no Git branch, worktree or executor session yet.
    // Only this execution gate materializes them; confirmation and read-only
    // preview APIs never do. Prerequisites must already be Squash-merged.
    await this._materializeBranchUnsafe(data, branch);
    await this._assertWorktree(branch);
    // Single execution gate: every entry point (fresh dispatch, redispatch,
    // drawer/main messages, revision, retry, cold restart, next stage) ends
    // here. Read-only and draft APIs stay outside this function.
    await this._syncMergedDependenciesUnsafe(data, branch, node);
    // The inherited route is resolved from DSH's currently effective default
    // model/provider, not from the first provider returned by listProviders().
    let selectedRoute = modelSelection;
    if (!selectedRoute && model) selectedRoute = this._explicitModelSelectionUnsafe({ model }, 'dispatch');
    if (!selectedRoute) selectedRoute = this._readDefaultModelUnsafe().selection;
    const selection = selectedRoute ? { provider: selectedRoute.provider, model: selectedRoute.model, ...(selectedRoute.reasoningEffort ? { reasoningEffort: selectedRoute.reasoningEffort } : {}) } : null;
    const selectedModel = model || this._modelLabel(selection);
    // Host-native recursion cap for the built-in in-process provider. It only
    // prevents this executor from spawning more agents; it is not a tool-level
    // block for send_message, which the public activation spec does not expose.
    const depthCap = this.subagentProvider === 'spawn'
      ? { maxDepth: (Number.isInteger(parent?.delegationDepth) ? parent.delegationDepth : 0) + 1 }
      : {};
    const at = nowIso();
    if (!node.startSha) {
      const head = await headSha(branch.worktreePath);
      const previous = branch.nodes.slice(0,branch.nodes.indexOf(node)).reverse().find(n => n.status === 'done');
      // Keep commits made after an accepted node visible, including on a clean worktree.
      node.startSha = previous?.commit?.sha || previous?.noChangesAccepted?.sha || head;
    }
    const changes = await changesSince(branch.worktreePath, node.startSha);
    const sessionBefore = await this._loadSession(branch.id);
    const handoff = sessionBefore.pendingHandoff?.text ?? '';
    const queued = Array.isArray(sessionBefore.pendingMessages) ? sessionBefore.pendingMessages : [];
    const queuedText = queued.map((item) => item.text).join('\n\n');
    const combinedNote = [note, queuedText].filter(Boolean).join('\n\n');
    const captureDir = '.ai-roadmap/captures/' + randomUUID();
    const prompt = buildNodePrompt({ goal, branch, node, changes, mode, note: combinedNote, violations, handoff, contractContext: this._contractContextUnsafe(data, branch) })
      + '\n仅本轮截图可另存于工作树 ' + captureDir + '/，只允许图片。请在 artifacts 返回对应相对路径。';
    node.runSeq = (node.runSeq ?? 0) + 1;
    const runId = `${branch.id}:${node.id}:${node.runSeq}`;
    const childId = this.subagentProvider === 'spawn' ? randomUUID() : null;
    node.status = 'running';
    node.run = {
      runId, captureDir, status: 'starting', startedAt: at, finishedAt: null, stopReason: null, diagnostic: null,
      output: '', childId, label: `路线图 · ${branch.title} · ${node.title}`, parentId: parent?.id ?? null,
      model: selectedModel || null, modelSelection: selection,
    };
    node.updatedAt = at;
    branch.updatedAt = at;
    // A proposed/confirmed hand-off belongs to the previous run. Once the next
    // executor is actually launched, clear it so the same stage cannot be
    // confirmed twice or shown as still pending.
    // A revision is still part of the completed stage: keep the user's
    // proposed next stage and its edited draft until the revision reports back.
    if (branch.nextStage && mode !== 'revision') branch.nextStage = null;
    await this._writeJson(this._file(BRANCHES_FILE), data);
    await this._appendEvent(branch.id, {
      type: 'prompt', title: `发给执行 Agent 的 Prompt · ${node.title}`, text: prompt,
      nodeId: node.id, runId, mode, model: selectedModel || null, collapsed: true,
    });
    let started, hostSession;
    if (childId) this.executorIds.add(childId);
    try {
      const request = {
        cwd: branch.worktreePath, parent, prompt: [{ type: 'text', text: prompt }],
        ...(selection ? { agentOptions: this._agentOptionsForSelection(selection) } : {}),
        ...depthCap,
      };
      started = await this.subagents.startActivation({
        provider: this.subagentProvider, label: node.run.label, ...request, request,
        ...(childId ? { childId } : {}),
        delivery: delivery === 'parent' ? 'parent' : 'caller',
        signal: new AbortController().signal,
      });
      // Some DSH versions release the child from the agents registry before
      // resolving result. Hold its read-only session reference while resident.
      try { hostSession = (started.localAgent ?? this.agents?.get?.(started.childId))?.session; }
      catch { /* no local telemetry for this activation */ }
    } catch (error) {
      if (childId) this.executorIds.delete(childId);
      const originalMessage = error?.message ? String(error.message) : String(error);
      const aclHint = windowsAclDiagnostic(originalMessage);
      const message = aclHint ? originalMessage + '\n' + aclHint : originalMessage;
      node.run = { ...node.run, status: 'failed', stopReason: 'error', finishedAt: nowIso(), diagnostic: message, reportPending:true };
      node.stageResult = parseStageResult('',{branchTitle:branch.title,diagnostic:message});
      node.status = 'blocked';
      node.updatedAt = nowIso();
      branch.alert = true;
      branch.alertMessage = `${branch.title}：执行 Agent 启动失败`;
      await this._writeJson(this._file(BRANCHES_FILE), data);
      await this._appendEvent(branch.id, {
        type: 'run_failed', title: '执行 Agent 启动失败', text: message, nodeId: node.id, runId,
      });
      try {
        const audit = await this._auditUnsafe(data,goal,branch,node,{reason:'launch_failed'});
        await this._stageReportUnsafe({data,goal,branch,node,audit});
      } catch (reportError) { this.logger?.warn?.('[ai-roadmap] launch failure report pending',reportError.message); }
      throw new RoadmapError('DISPATCH_FAILED', `执行 Agent 启动失败：${message}`);
    }
    node.run.childId = started.childId ?? null;
    node.run.name = started.name ?? null;
    node.run.status = 'running';
    await this._writeJson(this._file(BRANCHES_FILE), data);
    const activation = { result: started.result, dispose: started.dispose?.bind(started), hostSession };
    this.activations.set(runId, activation);
    this._control.activations.set(runId, activation);
    {
      const session = await this._loadSession(branch.id);
      const consumedHandoff = session.pendingHandoff ?? null;
      delete session.pendingHandoff;
      const consumedMessages = Array.isArray(session.pendingMessages) ? session.pendingMessages : [];
      if (consumedMessages.length) {
        const consumedIds = new Set(consumedMessages.map((item) => item.id));
        session.events = (session.events ?? []).map((event) => consumedIds.has(event.id)
          ? { ...event, meta: { ...(event.meta ?? {}), delivered: true, delivery: 'next_run', runId } } : event);
        delete session.pendingMessages;
      }
      session.activeAgentId = started.childId ?? session.activeAgentId ?? null;
      if (consumedHandoff) {
        session.events.push({ id: shortId('e'), at: nowIso(), sessionId: session.activeSessionId, type: 'handoff_consumed', title: '新会话已读取交接卡', text: handoff, nodeId: node.id, runId, collapsed: true });
      }
      await this._writeJson(this._branchFile(branch.id), session);
    }
    await this._appendEvent(branch.id, {
      type: 'run_started', title: `已派发执行 Agent · ${node.title}`,
      text: `子会话 ${started.name ?? started.childId ?? '子 Agent'} 已在新 worktree 中启动。工作目录：${branch.worktreePath}`,
      nodeId: node.id, runId, model: selectedModel || null, meta: { childId: started.childId ?? null, activeSessionId: sessionBefore.activeSessionId, provider: selection?.provider ?? null },
    });
    void Promise.resolve(started.result)
      .then((result) => this._onRunFinished({ branchId: branch.id, nodeId: node.id, runId, parent, result, hostSession }))
      .catch((error) => this._onRunInfrastructureFailure({ branchId: branch.id, nodeId: node.id, runId, error }));
    return this._publicRun(node.run, { branchId: branch.id, nodeId: node.id });
  }

  async _onRunInfrastructureFailure({ branchId, nodeId, runId, error }) {
    try {
      await this._run(async () => {
        const { data } = await this._loadBranches();
        const branch = data.branches.find((item) => item.id === branchId);
        const node = branch?.nodes?.find((item) => item.id === nodeId);
        // A manual reset aborts the in-flight activation first. Its late
        // completion callback must not overwrite the aborted state or mark
        // the node blocked after the user already opened a fresh session.
        if (!branch || !node || node.run?.runId !== runId || node.run?.status !== 'running') return;
        const activation = this.activations.get(runId) ?? this._control.activations.get(runId);
        node.run.tokenUsage = await this._recordRunUsageUnsafe(branch, node, {}, activation?.hostSession);
        this.activations.delete(runId);
        this._control.activations.delete(runId);
        const at = nowIso();
        const message = error?.message ? String(error.message) : String(error);
        node.run.status = 'failed';
        node.run.stopReason = 'error';
        node.run.finishedAt = at;
        node.run.diagnostic = message;
        node.status = 'blocked';
        node.updatedAt = at;
        branch.updatedAt = at;
        branch.alert = true;
        branch.alertMessage = `${branch.title}：执行 Agent 运行异常`;
        await this._writeJson(this._file(BRANCHES_FILE), data);
        await this._appendEvent(branch.id, { type: 'run_failed', title: '执行 Agent 运行异常', text: message, nodeId, runId });
        const goal = await this._loadGoal();
        if (goal && (await this._loadSession(branch.id)).tokenTotal >= this.autoCompactTokens)
          await this._rotateSessionUnsafe(data, goal, branch, node, { reason: 'token_threshold' });
      });
    } catch (inner) {
      this.logger?.error?.('[ai-roadmap] failed to record run failure', inner);
    }
  }

  async _rotateSessionUnsafe(data, goal, branch, node, { reason = 'manual', note = '', archive = true } = {}) {
    const at = nowIso();
    let session = await this._loadSession(branch.id);
    const previousSessionId = session.activeSessionId;
    const tokenBefore = session.tokenTotal ?? 0;
    const tokenBeforeEstimated = session.tokenEstimated;
    let archiveDeferred = '';
    if (node) {
      await this._assertWorktree(branch);
      if (!node.startSha) {
        const previous = branch.nodes.slice(0,branch.nodes.indexOf(node)).reverse().find(n => n.status === 'done');
        node.startSha = previous?.commit?.sha || previous?.noChangesAccepted?.sha || await headSha(branch.worktreePath);
      }
      if (archive) {
        const archiveRef = `refs/ai-roadmap/wip/${branch.id}/${node.id}/${(node.wip?.length ?? 0) + 1}`;
        const message = `wip(${node.id}): ${node.title} · ${reason} 冷重启存档`;
        const conflicts = splitIndexPaths(await statusEntries(branch.worktreePath));
        if (conflicts.length) {
          archiveDeferred = `暂存区与工作区版本不同，已保留两份改动并暂缓 WIP 存档：${conflicts.join('、')}。请核对后重新审计。`;
          await this._appendEvent(branch.id, { type: 'wip_deferred', title: 'WIP 暂缓存档', text: archiveDeferred, nodeId: node.id });
          session = await this._loadSession(branch.id);
        }
        const sha = conflicts.length ? null : await wipSnapshot(branch.worktreePath, { message, archiveRef });
        if (sha) {
          const record = { sha, shortSha: await shortSha(this.root, sha), at, message, ref: archiveRef };
          node.wip = [...(node.wip ?? []), record];
          node.updatedAt = at;
          branch.updatedAt = at;
          await this._writeJson(this._file(BRANCHES_FILE), data);
          await this._appendEvent(branch.id, {
            type: 'wip', title: `WIP 临时存档 ${record.shortSha} · ${node.title}`,
            text: '冷重启前已自动保存未提交改动。它只是 wip 临时检查点，不计为正式 commit。',
            nodeId: node.id, meta: { sha, shortSha: record.shortSha },
          });
          session = await this._loadSession(branch.id);
        }
      }
    }
    let changes = { files: [], total: { files: 0, additions: 0, deletions: 0 } };
    if (node?.startSha) { try { changes = await changesSince(branch.worktreePath, node.startSha); } catch { /* keep empty */ } }
    const statLines = changes.files.map((f) => `${f.status} ${f.path} +${f.additions ?? 0} -${f.deletions ?? 0}`);
    const handoff = [
      `总目标：${goal.title}${goal.objective ? ` — ${goal.objective}` : ''}`,
      `分支目标：${branch.title} — ${branch.goal}`,
      `git diff --stat：\n${statLines.length ? statLines.join('\n') : '（无已改动文件）'}`,
      `上一轮进展：${branch.summary || (node ? `节点「${node.title}」${node.status}` : '尚无摘要')}`,
      `下一步：${branch.nextTarget || node?.title || '继续当前分支目标'}`,
      archiveDeferred,
      note ? `补充：${note}` : '',
    ].filter(Boolean).join('\n');
    const newSessionId = `s-${branch.id}-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
    session.previousSessionId = previousSessionId;
    session.activeSessionId = newSessionId;
    session.sessionEpoch = (session.sessionEpoch ?? 1) + 1;
    session.tokenTotal = 0;
    session.tokenEstimated = false;
    session.lastResetAt = at;
    session.lastResetReason = reason;
    session.activeAgentId = null;
    session.pendingHandoff = { at, reason, nodeId: node?.id ?? null, text: handoff, changedFiles: changes.files.map((f) => f.path) };
    await this._writeJson(this._branchFile(branch.id), session);
    const label = reason === 'node_approved' ? '节点验收冷重启' : reason === 'token_threshold' ? 'Token 阈值冷重启' : reason === 'next_stage' ? '下一阶段轮换' : '手动冷重启';
    const title = `${reason === 'manual' ? '已开启新会话' : '已自动开启新会话'} · Token 已重置 · 已带入 ${changes.files.length} 个改动文件 · ${label}`;
    const text = `冷重启原因：${label}。${note ? `${note} ` : ''}旧对话记录完整保留在上方；新执行会话不压缩旧聊天，只读取下方极简交接卡。\n\n${handoff}`;
    await this._appendEvent(branch.id, {
      type: 'cold_restart', title, text, nodeId: node?.id ?? null, divider: true, sessionId: newSessionId,
      meta: { reason, previousSessionId, activeSessionId: newSessionId, changedFiles: changes.files.map((f) => f.path), tokenBefore, tokenBeforeEstimated, ...(archiveDeferred ? { archiveDeferred } : {}) },
    });
    return { sessionId: newSessionId, previousSessionId, changedFiles: changes.files.map((f) => f.path), handoff, title, archiveDeferred };
  }

  async _recordRunUsageUnsafe(branch, node, result, hostSession) {
    const runId = node.run.runId;
    const session = await this._loadSession(branch.id);
    const previous = session.events.find(event => event.type === 'run_usage' && event.runId === runId);
    if (previous) return previous.meta;
    let hostEvents = [];
    try {
      const childSession = hostSession ?? this.agents?.get?.(node.run.childId)?.session;
      const snapshot = childSession?.snapshotEvents?.() ?? [];
      if (Array.isArray(snapshot)) {
        const seedEnd = snapshot.findLastIndex(event => event.type === 'session/end-seed' && event.data?.inherited === true);
        hostEvents = snapshot.slice(seedEnd + 1);
      }
    } catch { /* local child telemetry is optional */ }
    const visibleInputs = session.events.filter(event => (event.runId === runId && event.type === 'prompt') ||
      event.type === 'user_message' && event.meta?.runId === runId && event.meta?.delivery === 'live').map(event => event.text);
    const fullOutput = outputBlocksToText(result?.output);
    const toolText = hostEvents.filter(event => event.type === 'tool/result').map(event => JSON.stringify(event.data?.message?.content ?? '')).join('\n');
    const assistantText = hostEvents.filter(event => event.type === 'assistant/message').map(event => JSON.stringify(event.data?.message?.content ?? '')).join('\n');
    const usage = measureRunUsage(result, hostEvents, { inputText: [...visibleInputs, toolText].filter(Boolean).join('\n'),
      outputText: assistantText.length > fullOutput.length ? assistantText : fullOutput });
    const calls = hostEvents.filter(e => ['assistant/message','assistant/attempt'].includes(e.type) || e.type === 'compaction/summary' && e.data?.llmStreamCall);
    if (calls.length) {
      usage.modelCalls = calls.length;
      const details = calls.map(e => describeUsage(e.data?.usage));
      for (const key of ['cacheReadTokens','cacheWriteTokens','aggregateInputTokens','outputTokens']) {
        if (details.every(d => d?.[key] != null)) usage[key] = details.reduce((sum,d) => sum+d[key],0);
      }
    }
    session.tokenTotal = (session.tokenTotal ?? 0) + usage.total;
    session.tokenEstimated = session.tokenEstimated || usage.estimated;
    session.events.push({ id: shortId('e'), at: nowIso(), sessionId: session.activeSessionId, type: 'run_usage', title: '本轮执行用量',
      text: `${usage.estimated ? '估算（宿主用量不完整）' : '宿主报告'} ${usage.total} tokens`, nodeId: node.id, runId, meta: usage, collapsed: true });
    await this._writeJson(this._branchFile(branch.id), session);
    return usage;
  }

  async _abortRunUnsafe(data, branch, node) {
    const runId = node.run.runId;
    const activation = this.activations.get(runId) ?? this._control.activations.get(runId);
    if (!activation && this.agents?.get?.(node.run.childId)) throw new RoadmapError('AGENT_UNAVAILABLE', '当前仍有宿主执行会话，尚不能安全轮换，请等待会话结束');
    if (activation && !activation.dispose) throw new RoadmapError('AGENT_UNAVAILABLE', '宿主未提供中止当前执行的能力，请等待执行结束后再轮换');
    if (activation?.dispose) await activation.dispose();
    const result = await Promise.resolve(activation?.result).catch(() => null);
    const usage = await this._recordRunUsageUnsafe(branch, node, result ?? {}, activation?.hostSession);
    this.activations.delete(runId);
    this._control.activations.delete(runId);
    const at = nowIso();
    const output = truncate(outputBlocksToText(result?.output), 30000);
    node.run = { ...node.run, status: 'aborted', stopReason: 'aborted', finishedAt: at, output, tokenUsage: usage };
    node.status = 'pending';
    node.updatedAt = branch.updatedAt = at;
    await this._writeJson(this._file(BRANCHES_FILE), data);
    await this._appendEvent(branch.id, { type: 'run_aborted', title: '执行已手动中止', text: output || '本轮没有返回文字说明。', nodeId: node.id, runId, collapsed: true });
  }

  async _onRunFinished({ branchId, nodeId, runId, parent, result, hostSession }) {
    try {
      await this._run(async () => {
        const goal = await this._loadGoal();
        const { data } = await this._loadBranches();
        const branch = data.branches.find((item) => item.id === branchId);
        const node = branch?.nodes?.find((item) => item.id === nodeId);
        if (!branch || !node || node.run?.runId !== runId || node.run?.status !== 'running') return;
        const usage = await this._recordRunUsageUnsafe(branch, node, result, hostSession);
        this.activations.delete(runId);
        this._control.activations.delete(runId);
        const at = nowIso();
        const artifacts = outputBlocksToArtifacts(result?.output);
        const fullOutput = outputBlocksToText(result?.output);
        const output = truncate(fullOutput, 30000);
        const stopReason = result?.stopReason ?? 'error';
        node.run = {
          ...node.run, status: stopReason === 'completed' ? 'completed' : 'failed', stopReason,
          finishedAt: at, diagnostic: result?.diagnostic ? String(result.diagnostic) : null, output,
          artifacts, tokenUsage: usage, reportPending: true,
        };
        node.stageResult = sanitizeTests(parseStageResult(fullOutput, { branchTitle:branch.title, nextTarget:branch.nextTarget || '', diagnostic:node.run.diagnostic }));
        node.status = stopReason === 'completed' ? 'review' : 'blocked';
        node.updatedAt = at;
        branch.updatedAt = at;
        await this._writeJson(this._file(BRANCHES_FILE), data);
        await this._appendEvent(branch.id, {
          type: stopReason === 'completed' ? 'run_finished' : 'run_failed',
          title: stopReason === 'completed' ? `执行 Agent 已结束 · ${node.title}` : `执行未正常完成 · ${node.title}`,
          text: output || (result?.diagnostic ? String(result.diagnostic) : '执行 Agent 没有返回文字说明。'),
          nodeId, runId, stopReason, collapsed: true,
        });
        if (!goal) return;
        const stageResult = node.stageResult;
        node.stageResult = stageResult;
        node.updatedAt = at;
        branch.updatedAt = at;
        await this._writeJson(this._file(BRANCHES_FILE), data);
        // Parse the receipt before auditing: a structured "no changes needed"
        // claim is the only way to distinguish a valid no-diff completion from
        // an executor that merely forgot to do the work. It is still not
        // acceptance evidence and must pass a current-HEAD test or manual gate.
        const audit = await this._auditUnsafe(data, goal, branch, node, { reason: 'run_finished' });
        // Agent output is source work, not a Git obligation. If a clean run
        // left real edits uncommitted, the plugin saves only the audited files
        // as a node-local checkpoint. It is still a WIP checkpoint: only the
        // existing current-HEAD test / manual approval gate can accept it.
        try {
          const checkpoint = await this._checkpointAgentWorkUnsafe(data, branch, node, audit);
          if (checkpoint) {
            await this._appendEvent(branch.id, {
              type: 'plugin_checkpoint', title: `插件已保存本轮工作成果 ${checkpoint.shortSha}`,
              text: `Agent 把真实改动留在工作树中；插件审计通过后保存了 ${checkpoint.files.length} 个文件。这是过程检查点，不是验收通过，也不会自动合并。`,
              nodeId, runId, meta: checkpoint,
            });
          }
        } catch (error) {
          this.logger?.warn?.('[ai-roadmap] could not checkpoint agent edits:', error?.message ?? error);
        }
        // Keep the current run's progress in the handoff even when an automatic
        // audit retry is about to launch and no stage report has been emitted yet.
        this._updateStageSummary(branch, node, stageResult, audit);
        const thresholdReached = (await this._loadSession(branch.id)).tokenTotal >= this.autoCompactTokens;
        let rotated = false;
        const rotateIfNeeded = async () => {
          if (thresholdReached && !rotated) {
            await this._rotateSessionUnsafe(data, goal, branch, node, { reason: 'token_threshold' });
            rotated = true;
          }
        };
        const retry = await this._maybeAutoRetryUnsafe(data, goal, branch, node, parent, audit, rotateIfNeeded);
        if (!retry) {
          await this._stageReportUnsafe({ data, goal, branch, node, parent, audit });
          await rotateIfNeeded();
        }
        // Progress evidence is local-only. A user-triggered summary may call
        // the host model later; a normal run finish never spends LLM tokens.
      });
    } catch (error) {
      this.logger?.error?.('[ai-roadmap] failed to finish run', error);
    }
  }

  /**
   * Persist uncommitted agent source work before evidence or approval. The
   * clean audit is a precondition. Never touch internal Git metadata, unrelated
   * paths, staged index changes outside the audit list, or an agent-created commit.
   */
  async _checkpointAgentWorkUnsafe(data, branch, node, audit) {
    if (node.status !== 'review' || node.run?.status !== 'completed' || audit?.status !== 'clean') return null;
    if (!Array.isArray(audit.files) || audit.files.length === 0) return null;
    if (!node.startSha || (await headSha(branch.worktreePath)) !== node.startSha) return null;
    const paths = [...new Set(audit.files.map((file) => file.path))];
    if (paths.some((file) => !file || /^(\.git|\.dsh-git|\.ai-roadmap)(\/|$)/i.test(file) || /\.bundle$/i.test(file) || file.startsWith(':'))) return null;
    const entries = await statusEntries(branch.worktreePath);
    const pending = new Set(entries.map((entry) => entry.path));
    if (!paths.some((file) => pending.has(file))) return null;
    if (entries.some(e => !paths.includes(e.path) || (e.x !== '?' && e.x !== ' ' && e.y !== ' '))) return null;
    const added = await git(branch.worktreePath, ['--literal-pathspecs', 'add', '--', ...paths]);
    if (!added.ok) throw new RoadmapError('GIT_FAILED', `插件保存工作成果失败：${(added.stderr || added.stdout || '').trim().slice(0, 800)}`);
    const staged = await git(branch.worktreePath, ['diff', '--cached', '--quiet']);
    if (staged.ok) return null;
    const at = nowIso();
    const message = `wip(roadmap): ${node.title}`.slice(0, 120);
    const committed = await commitAll(branch.worktreePath, message, [
      `插件保存的节点过程检查点 · ${branch.title} / ${node.title}\n仅代表本轮工作成果，不是验收通过。`,
    ]);
    if (!committed.ok) throw new RoadmapError('GIT_FAILED', `插件保存工作成果失败：${(committed.stderr || committed.stdout || '').trim().slice(0, 800)}`);
    const sha = await headSha(branch.worktreePath);
    node.pluginCheckpoint = { sha, shortSha: await shortSha(branch.worktreePath, sha), at, files: paths, message };
    node.updatedAt = at;
    branch.updatedAt = at;
    await this._writeJson(this._file(BRANCHES_FILE), data);
    return node.pluginCheckpoint;
  }

  /**
   * Local, deterministic stage report. No model call is made here: the
   * executor's structured receipt is untrusted self-report, while Git facts and
   * the current-HEAD evidence badge remain authoritative. One report per run.
   */
  _updateStageSummary(branch, node, result, audit) {
    if (hasScopeAuditWarning(audit)) {
      const reasons = auditBoundaryReasons(node);
      branch.summary = reasons.join('；');
      branch.nextTarget = reasons.at(-1);
    } else {
      if (result.userFacing) branch.summary = result.userFacing;
      if (result.nextGoal) branch.nextTarget = result.nextGoal.slice(0, 320);
      else if (node.run?.status === 'completed') branch.nextTarget = '';
    }
  }

  async _stageReportUnsafe({ data, goal, branch, node, parent, audit }) {
    const runId = node.run?.runId ?? null;
    if (!runId) return null;
    if ((branch.stageReports ?? []).some((item) => item.runId === runId)) return branch.stageReports.find((item) => item.runId === runId);
    const result = sanitizeTests(node.stageResult ?? parseStageResult(node.run?.output ?? '', { branchTitle: branch.title, nextTarget: branch.nextTarget || '', diagnostic:node.run?.diagnostic }));
    if (result.nextPrompt || result.nextGoal) {
      try { result.scope = normalizeModelScope(result.scope,'下一阶段'); }
      catch {
        result.scope = [];
        result.issues.push('下一阶段路径不明确，请提出修改并提供逐条允许路径，暂不能继续。');
      }
    }
    const local = await this._localFactsUnsafe(branch, null);
    const acceptance = evaluateAcceptance(branch, local);
    const at = nowIso();
    const reportId = `sr-${String(runId).replace(/[^a-zA-Z0-9_-]+/g, '-')}`;
    const fullReport = buildStageReport({
      branch, node, result, acceptance, local,
      stateRef: `${goal?.title || '未命名目标'} · ${node.title}${audit?.status === 'warning' ? ' · 本地审计有提醒' : ''}`,
    });
    const report = acceptance.status === 'blocked' ? fullReport : shortReport(fullReport);
    const completedOk = node.run?.status === 'completed';
    let nextStage = null;
    if (completedOk && (result.nextPrompt || result.nextGoal)) {
      const originalPrompt = result.nextPrompt || result.nextGoal;
      nextStage = {
        id: `next-${runId}`.replace(/[^a-zA-Z0-9_-]+/g, '-'), title: result.nextTitle || result.nextGoal.slice(0, 28) || '下一阶段',
        goal: result.nextGoal || result.nextPrompt.slice(0, 400), prompt: originalPrompt, originalPrompt,
        draftPrompt: originalPrompt, promptUpdatedAt: null,
        scope: result.scope ?? [], sourceRunId: runId, sourceNodeId: node.id, createdAt: at,
        requiresConfirmation: true, status: 'proposed',
      };
    }
    const revision = branch.pendingRevision && branch.pendingRevision.revisionRunId === runId ? branch.pendingRevision : null;
    if (revision?.plan) {
      // A revision never silently replaces the user's next-stage plan or their
      // edited prompt. Re-key the preserved proposal to this new report so the
      // old report cannot be confirmed again and the new one can.
      nextStage = {
        ...nextStage,
        ...revision.plan,
        id: `next-${runId}`.replace(/[^a-zA-Z0-9_-]+/g, '-'),
        sourceRunId: runId, sourceNodeId: node.id, createdAt: at,
        requiresConfirmation: true, status: 'proposed',
        needsReconfirmation: true, revisionOfReportId: revision.reportId,
        reconfirmationReason: '补充修改已完成，原下一阶段方案需重新确认；你编辑过的提示词草稿已保留。',
        previousAgentProposal: nextStage ? { title: nextStage.title, goal: nextStage.goal, prompt: nextStage.prompt, scope: nextStage.scope } : null,
      };
    }
    if (revision) {
      branch.revisionHistory = [...(branch.revisionHistory ?? []), {
        reportId: revision.reportId, newReportId: reportId, newRunId: runId,
        requestedAt: revision.requestedAt, completedAt: at, text: revision.text,
        previousPlanId: revision.plan?.id ?? null, previousRunId: revision.runId, needsReconfirmation: true,
      }];
      delete branch.pendingRevision;
    }
    // The receipt is useful context, never an automated acceptance action.
    this._updateStageSummary(branch, node, result, audit);
    branch.nextStage = nextStage;
    branch.updatedAt = at;
    node.updatedAt = at;
    // Never inject a report as a user message: DSH starts a new model turn
    // for user/message. DSH currently has no generic model-free chat post API,
    // so keep one durable report here (id is derived from the run) and let the
    // controller conversation render it from project state. It is delivered
    // only to the explicitly assigned controller; no live fallback recipient
    // is guessed here or in the host adapter.
    const controller = this.controllerProvider ? await this.controllerProvider() : null;
    const live = controller?.sessionId && this.controllerAgentResolver ? await this.controllerAgentResolver(controller.sessionId) : null;
    const delivery = controller ? (live ? 'pending_controller_display' : 'pending_controller_offline') : 'pending_no_controller';
    const allowed = new Set(audit.files.filter(f => f.status !== 'D' && !audit.scopeFormatWarning &&
      node.scope?.length && matchesScope(f.path,node.scope)).map(f => f.path));
    const media = await archiveArtifacts(this.root,branch,node,
      [...(result.artifacts ?? []), ...(node.run.artifacts ?? []).map(a => a.path)], allowed);
    const record = {
      startedAt: node.run.startedAt ?? null, finishedAt: node.run.finishedAt ?? null, tokenUsage: node.run.tokenUsage ?? null,
      snapshot: {
        baseSha: node.startSha ?? null, headSha: local.headSha,
        clean: !!local.headSha && !local.dirty && (local.headSha === audit.head || local.headSha === node.pluginCheckpoint?.sha),
        files: audit.files.filter(f => !sensitivePath(f.path)),
      },
      media, acceptance: acceptance.label, reasons: acceptance.reasons, auditStatus: audit.status,
      execution: node.run.status, nodeStatus: node.status, nextStageId: nextStage?.id ?? null,
      id: reportId, branchId: branch.id, runId, nodeId: node.id, at, text: report, mainSynced: false, delivery,
      controllerSessionId: controller?.sessionId ?? null, stage: result,
      originalReply: String(node.run?.output ?? ''), artifacts: Array.isArray(result.artifacts) ? result.artifacts : [],
    };
    // Keep every report. Older code truncated this list (and reportInbox), so
    // pending reports could disappear just because other branches reported later.
    delete node.run.reportPending;
    branch.stageReports = [...(branch.stageReports ?? []), record];
    await this._writeJson(this._file(BRANCHES_FILE), data);
    const session = await this._loadSession(branch.id);
    if (!session.events.some((event) => event.id === reportId)) {
      session.events.push({
        id: reportId, at, sessionId: session.activeSessionId, type: 'stage_report', role: 'assistant',
        title: `阶段汇报 · ${branch.title} · ${acceptance.label}`, text: report, nodeId: node.id, runId,
        collapsed: true, stageResult: result, acceptance: { status: acceptance.status, label: acceptance.label, estimatedProgress: acceptance.estimatedProgress },
        meta: { mainSynced: false, delivery, reportId, controllerSessionId: record.controllerSessionId },
      });
    }
    if (nextStage?.prompt) {
      session.draft = { id: shortId('draft'), text: nextStage.prompt, summary: result.userFacing || '', status: acceptance.label, at, source: 'stage_result', nodeId: node.id, runId };
    }
    await this._writeJson(this._branchFile(branch.id), session);
    if (delivery === 'pending_controller_display') await this._publishReport(data,branch,record);
    return record;
  }

  async _publishReport(data, branch, record) {
    if (!this.stageReportPublisher || record.delivery === 'controller_timeline') return;
    const result = record.stage ?? {};
    const node = branch.nodes.find(n => n.id === record.nodeId);
    if (!node) return;
    try {
      const seq = await this.stageReportPublisher({
        ...record, delivery: 'pending_controller_display', projectRoot: this.root,
        branchTitle: branch.title, gitBranch: branch.gitBranch, nodeTitle: node.title,
        completed: result.completed ?? [], issues: record.acceptance === '阻塞' ? record.reasons.join('；') : (result.issues ?? []).join('；'),
        nextTarget: record.acceptance === '阻塞' ? '先核对允许路径和全部审计异常，再重新审计。' : result.nextGoal ?? '', nextPrompt: result.nextPrompt ?? '',
        confirmation: record.nextStageId ? '请先确认下一阶段目标与提示词；未经确认不会启动新的执行。' : '',
      });
      if (!Number.isInteger(seq)) return;
      record.delivery = 'controller_timeline';
      record.timelineSeq = seq;
      await this._writeJson(this._file(BRANCHES_FILE), data);
      const stored = await this._loadSession(branch.id);
      const event = stored.events.find(e => e.id === record.id);
      if (event) {
        event.meta = { ...event.meta, delivery: record.delivery };
        await this._writeJson(this._branchFile(branch.id), stored);
      }
    } catch (error) { this.logger?.warn?.('[ai-roadmap] stage timeline publish failed', error.message); }
  }

  async _retryReports(data, controller) {
    const sid = controller?.sessionId;
    if (!sid || !this.stageReportPublisher) return;
    const pending = data.branches.flatMap(b => (b.stageReports ?? []).filter(r =>
      !r.handledAt && !r.mainSynced && ['pending_controller_display','pending_controller_offline','pending_no_controller'].includes(r.delivery)
      && (!r.controllerSessionId || r.controllerSessionId === sid)).map(r => [b,r]));
    if (!pending.length || !await this.controllerAgentResolver?.(sid)) return;
    for (const [branch,record] of pending) {
      if (!record.controllerSessionId) {
        record.controllerSessionId = sid;
        await this._writeJson(this._file(BRANCHES_FILE), data);
      }
      await this._publishReport(data,branch,record);
    }
  }

  async getArtifact(input, sessionId) {
    const controller = await this.controllerProvider?.();
    const { data } = await this._loadBranches();
    const branch = this._requireBranch(data,input.branchId);
    const report = branch.stageReports?.find(r => r.id === input.reportId && r.runId === input.runId &&
      r.branchId === branch.id && r.nodeId === input.nodeId && r.controllerSessionId === sessionId);
    if (!report || !sessionId || sessionId !== controller?.sessionId || input.projectRoot !== this.root)
      throw new RoadmapError('NOT_FOUND','无权查看此归档');
    try { return await readArtifact(this.root,report,input.id); }
    catch { throw new RoadmapError('NOT_FOUND','归档不存在或已失效'); }
  }

  async _auditUnsafe(data, goal, branch, node, { reason = 'manual' } = {}) {
    const at = nowIso();
    let changes = { files: [], total: { files: 0, additions: 0, deletions: 0 } };
    let head = null;
    if (node.startSha) {
      await this._assertWorktree(branch);
      head = await headSha(branch.worktreePath);
      if (!(await git(branch.worktreePath, ['merge-base', '--is-ancestor', node.startSha, head])).ok)
        throw new RoadmapError('CONFLICT', '分支或节点基线不匹配，已停止审计');
      changes = await changesSince(branch.worktreePath, node.startSha);
    }
    const anomalies = [];
    const scopePreview = (node.scope === undefined || node.scope === null || (Array.isArray(node.scope) && node.scope.length === 0))
      ? { changed: false, unresolved: [], after: [] } : previewScopeRepair(node.scope);
    const malformedScope = node.scope !== undefined && node.scope !== null && node.scope !== '' && (
      !Array.isArray(node.scope) || scopePreview.changed || scopePreview.unresolved.length > 0
    );
    if (malformedScope) {
      // Never turn an unreadable/glued allow-list into hundreds of bogus
      // "out of scope" alerts, but do block acceptance until user-confirmed repair.
      const after = scopePreview.after.length ? `建议拆为：${scopePreview.after.join('、')}` : '请人工修正为一条一项的路径数组';
      anomalies.push({ path: 'scope', reason: `节点允许路径格式异常或存在歧义（不会按坏数据放宽审计）。${after}`, code: 'SCOPE_FORMAT' });
    }
    if (node.startSha) {
      const noChangesClaim = node.stageResult?.structured === true && node.stageResult?.noChangesNeeded === true;
      if (node.status === 'review' && changes.files.length === 0 && !noChangesClaim) {
        anomalies.push({ path: '', reason: '节点执行已结束，但 git diff 中没有任何文件改动，无法证明目标已达成' });
      }
      if (!malformedScope && node.scope?.length) {
        for (const file of changes.files) {
          if (!matchesScope(file.path, node.scope)) {
            anomalies.push({ path: file.path, reason: '超出当前节点允许改动的路径范围', code: 'SCOPE_PATH' });
          }
        }
      }
    }
    if (node.startSha) {
      for (const file of splitIndexPaths(await statusEntries(branch.worktreePath)))
        anomalies.push({code:'INDEX',path:file,reason:'暂存区与工作区存在不同版本，请先核对并统一后再验收'});
      for (const file of changes.files) {
        if (file.status === 'D') continue;
        if (sensitivePath(file.path)) {
          anomalies.push({code:'SECURITY',path:'[敏感路径]',reason:'涉及凭据或内部状态文件，移除该改动后重新审计'});
          continue;
        }
        try { await checkLocalPath(branch.worktreePath, path.join(branch.worktreePath, file.path)); }
        catch { anomalies.push({code:'SECURITY',path:file.path,reason:'链接或文件路径不安全，请核对文件归属后重新审计'}); }
      }
    }
    const context = this._contractContextUnsafe(data,branch);
    if (context.downstream.length) {
      const paths = changes.files.filter(f => f.status !== 'D' && /\.(?:[cm]?[jt]sx?|html|json|py|vue)$/i.test(f.path)).slice(0,20);
      const sources = await Promise.all(paths.map(f => readSource(this.root,branch,f.path)));
      anomalies.push(...contractWarnings(context,sources));
    }
    const scopePrefixWarning = !malformedScope && scopePrefixWarnings(this.root, node.scope).some(w => w.stripped &&
      anomalies.some(a => a.code === 'SCOPE_PATH' && matchesScope(a.path, [w.stripped])));
    const audit = {
      status: anomalies.length ? 'warning' : 'clean', at, reason,
      goal: node.goal, scope: node.scope ?? [], total: changes.total,
      noChangesNeeded: changes.files.length === 0 && node.stageResult?.noChangesNeeded === true,
      files: changes.files.map((file) => ({ path: file.path, status: file.status, additions: file.additions ?? 0, deletions: file.deletions ?? 0, binary: !!file.binary })),
      anomalies,
      head, scopeFormatWarning: malformedScope, scopePrefixWarning,
    };
    const wasScopeWarning = hasScopeAuditWarning(node.audit);
    node.audit = audit;
    node.updatedAt = at;
    const otherWarning = branch.nodes.find(n => n !== node && n.status !== 'done' && n.audit?.status === 'warning');
    branch.alert = anomalies.length > 0 || !!otherWarning;
    branch.alertMessage = anomalies.length ? `${branch.title}：${auditBoundaryReasons(node).join('；')}` : otherWarning ? `节点 ${otherWarning.id} 仍有审计异常` : '';
    if (wasScopeWarning && audit.status === 'clean') {
      branch.summary = `节点「${node.title}」已重新审计通过，当前改动 ${audit.total.files} 个文件。`;
      branch.nextTarget = node.status === 'review' ? '请检查当前改动并明确验收' : '按当前节点目标继续';
    }
    branch.updatedAt = at;
    await this._writeJson(this._file(BRANCHES_FILE), data);
    if (anomalies.length) {
      await this._appendEvent(branch.id, {
        type: 'audit_warning', title: `审计异常 · ${node.title}`,
        text: `${auditBoundaryReasons(node).join('\n')}\n共改动 ${changes.total.files} 个文件，+${changes.total.additions} / -${changes.total.deletions} 行。`,
        nodeId: node.id, audit,
      });
    } else {
      await this._appendEvent(branch.id, {
        type: 'audit_clean', title: `审计通过 · ${node.title}`,
        text: changes.files.length === 0 && node.stageResult?.noChangesNeeded === true
          ? '执行 Agent 声明无需改动：现有代码已满足节点目标。未发现越界改动；仍需对当前版本运行测试或由用户手动确认验收。'
          : `改动文件均符合当前节点目标范围，共 ${changes.total.files} 个文件，+${changes.total.additions} / -${changes.total.deletions} 行。`,
        nodeId: node.id, audit,
      });
    }
    return audit;
  }

  async _maybeAutoRetryUnsafe(data, goal, branch, node, parent, audit, beforeLaunch) {
    if (node.run?.status !== 'completed' || node.status !== 'review' || auditBlocksApproval(audit) ||
        audit.status !== 'warning' || audit.anomalies.some(a => a.code === 'CONTRACT_CONFLICT')) return null;
    if (data.audit.mode !== 'auto_retry') return null;
    if (!parent) return null;
    if (node.status === 'running' || node.status === 'done') return null;
    if (node.run?.status === 'running' || node.run?.status === 'starting') return null;
    this._assertDependenciesMergedUnsafe(data, branch);
    if ((node.retries ?? 0) >= data.audit.maxRetries) {
      await this._appendEvent(branch.id, {
        type: 'audit_exhausted', title: '自动重试已达上限',
        text: `已重试 ${node.retries ?? 0} 次，仍偏离节点目标，已停止自动重试，等待用户处理。`,
        nodeId: node.id,
      });
      node.audit = { ...audit, exhausted: true };
      await this._writeJson(this._file(BRANCHES_FILE), data);
      return null;
    }
    node.retries = (node.retries ?? 0) + 1;
    node.updatedAt = nowIso();
    branch.updatedAt = node.updatedAt;
    await this._writeJson(this._file(BRANCHES_FILE), data);
    await this._appendEvent(branch.id, {
      type: 'audit_retry', title: `自动重试 ${node.retries}/${data.audit.maxRetries}`,
      text: `${audit.anomalies.map((item) => `${item.path ? `${item.path}：` : ''}${item.reason}`).join('\n')}\n正在给执行 Agent 发送纠偏指令，仅处理当前节点。`,
      nodeId: node.id,
    });
    try {
      if (beforeLaunch) await beforeLaunch();
      return await this._launchUnsafe(data, goal, branch, node, {
        parent, mode: 'retry', violations: audit.anomalies, note: '', model: node.run?.model ?? '', modelSelection: node.run?.modelSelection ?? null,
      });
    } catch (error) {
      await this._appendEvent(branch.id, { type: 'audit_retry_failed', title: '自动重试启动失败', text: error?.message ?? String(error), nodeId: node.id });
      if (error instanceof RoadmapError && /^DEPENDENCY_/.test(error.code)) throw error;
      return null;
    }
  }

  async auditNode(input = {}) {
    return this._run(async () => {
      const goal = await this._loadGoal();
      if (!goal) throw new RoadmapError('NOT_READY', '请先设置总目标');
      const { data } = await this._loadBranches();
      if (input.mode !== undefined || input.maxRetries !== undefined) {
        if (input.mode !== undefined) {
          if (!['notify_only', 'auto_retry'].includes(input.mode)) throw new RoadmapError('BAD_REQUEST', '审计模式只能是 notify_only 或 auto_retry');
          data.audit.mode = input.mode;
        }
        if (input.maxRetries !== undefined) {
          const value = Number(input.maxRetries);
          if (!Number.isInteger(value) || value < 0 || value > 10) throw new RoadmapError('BAD_REQUEST', '自动重试上限必须是 0–10 的整数');
          data.audit.maxRetries = value;
        }
        await this._writeJson(this._file(BRANCHES_FILE), data);
      }
      const branch = this._requireBranch(data, input.branchId);
      const { versions: auditVersions } = await this._ensureIterationUnsafe(data);
      this._assertWritable(auditVersions, branch);
      let node = this._requireNode(branch, input.nodeId);
      if (!node) node = [...branch.nodes].reverse().find((item) => item.audit) ?? this._pickNextNode(branch);
      if (!node) throw new RoadmapError('NOT_FOUND', '没有可审计的节点');
      if (!node.startSha) throw new RoadmapError('NOT_READY', `节点 ${node.id} 还没有开始执行，暂无改动可审计`);
      const audit = await this._auditUnsafe(data, goal, branch, node, { reason: 'manual' });
      const retry = await this._maybeAutoRetryUnsafe(data, goal, branch, node, input.parent ?? null, audit);
      return { branchId: branch.id, nodeId: node.id, audit, retry: retry ? this._publicRun({ ...retry, status: 'starting' }, retry) : null };
    });
  }

  async approveNode(input = {}) {
    return this._run(async () => {
      const goal = await this._loadGoal();
      if (!goal) throw new RoadmapError('NOT_READY', '请先设置总目标');
      const { data } = await this._loadBranches();
      const { versions, modules } = await this._ensureIterationUnsafe(data);
      const branch = this._requireBranch(data, input.branchId);
      this._assertWritable(versions, branch);
      const node = this._requireNode(branch, input.nodeId);
      if (!node) throw new RoadmapError('BAD_REQUEST', '必须指定要验收的节点');
      if (node.status === 'done') throw new RoadmapError('BAD_REQUEST', `节点 ${node.id} 已经验收完成`);
      if (node.status === 'running' || node.run?.status === 'running') throw new RoadmapError('RUNNING', `节点 ${node.id} 仍在执行，请等待执行结束`);
      if (node.status !== 'review') throw new RoadmapError('NOT_READY', `节点 ${node.id} 尚未完成执行，当前状态：${node.status}`);
      if (!node.startSha) throw new RoadmapError('NOT_READY', `节点 ${node.id} 还没有可验收的改动`);
      if (branch.nodes.some(n => n !== node && n.status === 'running')) throw new RoadmapError('RUNNING','分支还有执行中的任务');
      const force = input.force === true;
      const audit = await this._auditUnsafe(data, goal, branch, node, { reason: force ? 'force_approval' : 'approval_gate' });
      if (auditBlocksApproval(audit) || (audit.status !== 'clean' && !force)) {
        throw new RoadmapError('NOT_READY', `审查未通过：${auditBoundaryReasons(node).join('；')}`, { audit });
      }
      const at = nowIso();
      // Existing code may already satisfy the task. A structured no-change
      // receipt passes the diff-shape audit, but only this explicit approval
      // (or current-HEAD test evidence) can actually accept it. Never create an
      // empty commit just to manufacture a diff.
      const noDiffApproved = audit.files?.length === 0 && node.stageResult?.noChangesNeeded === true;
      const title = `feat(roadmap): ${node.title}`.slice(0, 120);
      const body = `节点 ${node.id} · 分支「${branch.title}」\n${node.goal}\n\n审查：${force && audit.status !== 'clean' ? '用户强制验收（存在审计异常）' : '审计通过'} · ${nowIso()}`;
      const local = await this._localFactsUnsafe(branch, null);
      if (local.headSha !== audit.head || (noDiffApproved && local.dirty)) throw new RoadmapError('CONFLICT', '审计后现场已变化');
      verifyBinding(input, branch, node, local);
      if (testState(branch, local) === 'interrupted')
        throw new RoadmapError('NOT_READY', '本机测试中断，不能直接验收。请检查运行环境后重新测试。');
      if (blockingTest(branch, local))
        throw new RoadmapError('NOT_READY', '当前代码测试失败，强制验收也不能通过。请先查看错误、修复并重新测试。');
      let sha = null;
      if (!noDiffApproved) {
        sha = await squashNode(branch.worktreePath, { startSha: node.startSha, message: title, body,
          expectedHead: audit.head, files: audit.files.map(f => f.path),
          checkpoints: [node.pluginCheckpoint?.sha, ...(node.wip ?? []).map(w => w.sha)] });
        if (!sha) throw new RoadmapError('NOT_READY', '节点没有可提交的改动，无法生成正式 commit');
      }
      node.status = 'done';
      node.updatedAt = at;
      node.commit = noDiffApproved ? null : {
        sha, shortSha: await shortSha(this.root, sha), at,
        ...(sha === audit.head ? { adopted: true, message: local.latestCommit } : { message: title, author: 'AI Roadmap' }),
        forced: force && audit.status !== 'clean',
      };
      if (noDiffApproved) {
        node.noChangesAccepted = { at, by: 'user', sha: await headSha(branch.worktreePath), reason: '现有代码已满足目标；无需生成空 commit' };
      }
      const approvalSha = sha || audit.head;
      if (await headSha(branch.worktreePath) !== approvalSha || (await statusEntries(branch.worktreePath)).length)
        throw new RoadmapError('CONFLICT', '提交后现场已变化，请重新审计');
      const approvalShort = approvalSha.slice(0, 8);
      node.approval = { projectId: projectId(this.root), branchId: branch.id, nodeId: node.id, runId: node.run.runId,
        sha: approvalSha, at, by: 'user', shortSha: approvalShort, testStatus: testState(branch, local), forced: !!node.commit?.forced };
      branch.evidence = { ...(branch.evidence || {}), manual: node.approval };
      const report = (branch.stageReports ?? []).find(item =>
        item.branchId === branch.id && item.nodeId === node.id && item.runId === node.run.runId);
      if (report) {
        const sameReportedCode = report.snapshot?.clean === true && !!local.headSha &&
          report.snapshot.headSha === local.headSha && !local.dirty;
        report.manualAcceptance = {
          status: sameReportedCode ? 'verified' : 'unconfirmed',
          reportId: report.id, projectId: projectId(this.root), branchId: branch.id,
          nodeId: node.id, runId: node.run.runId, reportedSha: report.snapshot?.headSha ?? null,
          reviewedSha: local.headSha, reviewedFingerprint: local.fingerprint, reviewedDirty: local.dirty,
          approvedSha: approvalSha, at, by: 'user',
          testStatus: node.approval.testStatus, forced: node.approval.forced,
        };
      }
      branch.alert = branch.nodes.some(n => n.status !== 'done' && n.audit?.status === 'warning');
      if (!branch.alert) branch.alertMessage = '';
      branch.updatedAt = at;
      const nextPending = branch.nodes.find((item) => item.status === 'pending');
      if (!branch.nextTarget || branch.nextTarget === node.title) {
        branch.nextTarget = nextPending?.title ?? '所有节点已验收，可发起合并预览';
      }
      await this._writeJson(this._file(BRANCHES_FILE), data);
      await this._appendEvent(branch.id, {
        type: 'approved', title: noDiffApproved ? `审查通过 · 无需代码改动 ${approvalShort}` : `审查通过 · 正式 commit ${node.commit.shortSha}`,
        text: noDiffApproved
          ? `节点「${node.title}」已由用户确认验收：现有代码已满足目标，无需制造空 commit。验收绑定当前 HEAD ${approvalShort}。`
          : `节点「${node.title}」已由用户审查通过，验收绑定提交 ${node.commit.shortSha}。\n提交信息：${node.commit.message}\n改动概览：${plainChangeSummary(node)}`,
        nodeId: node.id, meta: noDiffApproved ? { sha: approvalSha, shortSha: approvalShort, noChanges: true } : { sha, shortSha: node.commit.shortSha },
      });
      // A completed node is a natural context boundary. Do this after the
      // formal commit so the new session's handoff sees the final tree.
      let reset = null;
      try {
        reset = await this._rotateSessionUnsafe(data, goal, branch, node, { reason: 'node_approved' });
      } catch (error) {
        this.logger?.warn?.('[ai-roadmap] auto cold restart after approval failed:', error?.message ?? error);
      }
      return { branchId: branch.id, nodeId: node.id, commit: node.commit, noChanges: noDiffApproved, status: node.status, coldRestarted: !!reset, activeSessionId: reset?.sessionId ?? null, handoff: reset?.handoff ?? null };
    });
  }

  // Manual reports and measured local runs deliberately use separate entry
  // points. A caller cannot promote a supplied exit code to a measured test.
  recordTestEvidence(input = {}) {
    return this._testEvidence(input, false);
  }

  runLocalTests(input = {}) {
    return this._testEvidence(input, true);
  }

  async _testEvidence(input, execute) {
    return this._run(async () => {
      const { data } = await this._loadBranches();
      const { versions } = await this._ensureIterationUnsafe(data);
      const branch = this._requireBranch(data, input.branchId);
      this._assertWritable(versions, branch);
      if (branch.status === 'merged') throw new RoadmapError('BAD_REQUEST', '已合并分支不需要再记录测试证据');
      if (branch.nodes.some(n => n.status === 'running' || n.run?.status === 'running'))
        throw new RoadmapError('RUNNING', '执行器仍在改动工作区，请等待其结束再测试');
      if (execute && (input.confirm !== true || input.command != null || input.args != null || input.exitCode != null))
        throw new RoadmapError('BAD_REQUEST', '本机测试只允许用户明确确认的固定 Node 测试命令');
      if (!execute && (!Number.isInteger(input.exitCode) || input.exitCode < 0 || input.exitCode > 255))
        throw new RoadmapError('BAD_REQUEST', 'exitCode 必须是 0–255 的整数');
      await this._assertWorktree(branch);
      const node = [...branch.nodes].reverse().find(n => n.run?.runId && ['review','done'].includes(n.status));
      const before = await workingState(branch.worktreePath, projectId(this.root));
      verifyBinding(input, branch, node, before);
      if (!execute && input.exitCode === 0 && blockingTest(branch, before))
        throw new RoadmapError('NOT_READY', '当前代码测试失败，不能用手动记录覆盖，请修复后重新测试');
      const startedAt = nowIso();
      const test = {
        id: randomUUID(), projectId: before.projectId, branchId: branch.id, nodeId: node.id, runId: node.run.runId,
        sha: before.headSha, fingerprint: before.fingerprint, dirty: before.dirty, startedAt, at: startedAt,
        command: execute ? testCommand : redactTest(input.command), source: execute ? 'node_test' : 'manual',
        result: 'interrupted', summary: '本机测试未正常结束，请重新测试', exitCode: null,
      };
      let local = before;
      if (execute) {
        // Persist a fail-closed placeholder first. If the host exits midway,
        // a previous successful run is not restored as the current result.
        rememberTest(branch, { ...test });
        await this._writeJson(this._file(BRANCHES_FILE), data);
        let measured;
        try { measured = await executeNodeTests(branch.worktreePath); }
        catch { measured = { result: 'interrupted', exitCode: null, failureKind: 'environment', summary: '无法安全读取测试文件或启动进程，请检查工作目录与权限' }; }
        await this._assertWorktree(branch);
        local = await workingState(branch.worktreePath, before.projectId);
        Object.assign(test, measured, { at: nowIso(), endSha: local.headSha, endFingerprint: local.fingerprint });
        if (before.fingerprint !== local.fingerprint) {
          test.result = 'stale';
          test.summary = '测试期间代码已变化，结果无效，请重新测试';
        }
      } else {
        test.result = input.exitCode === 0 ? 'manual_pass' : 'failed';
        test.exitCode = input.exitCode;
        test.summary = '用户手动记录，未由插件执行测试';
      }
      rememberTest(branch, test);
      const report = (branch.stageReports ?? []).find(item => item.branchId === branch.id &&
        item.nodeId === node.id && item.runId === node.run.runId);
      if (report && report.snapshot?.clean === true && report.snapshot.headSha === before.headSha && !before.dirty) {
        report.testEvidence = { ...test, reportId: report.id };
      }
      await this._writeJson(this._file(BRANCHES_FILE), data);
      const acceptance = evaluateAcceptance(branch, local);
      await this._appendEvent(branch.id, {
        type: 'test_evidence', title: `测试证据 · ${acceptance.testLabel}`,
        text: `${test.command || '人工验证'} · ${test.sha.slice(0, 8)}\n${test.summary}`,
        nodeId: node.id, runId: node.run.runId, meta: test,
      });
      return { branchId: branch.id, evidence: branch.evidence, acceptance };
    });
  }

  async coldRestart(input = {}) {
    return this._run(async () => {
      const goal = await this._loadGoal();
      if (!goal) throw new RoadmapError('NOT_READY', '请先设置总目标');
      const { data } = await this._loadBranches();
      const branch = this._requireBranch(data, input.branchId);
      const node = this._requireNode(branch, input.nodeId);
      if (!node) throw new RoadmapError('BAD_REQUEST', '必须指定要冷重启的节点');
      this._assertWritable(await this._loadVersions(), branch);
      if (previewScopeRepair(node.scope).changed || !node.scopeBasis && !node.startSha && scopePrefixWarnings(this.root, node.scope).length) throw new RoadmapError('BAD_REQUEST','请先确认修复允许路径');
      if (branch.status === 'merged') throw new RoadmapError('BAD_REQUEST', '已合并的分支不能冷重启');
      if (node.status === 'done') throw new RoadmapError('BAD_REQUEST', `节点 ${node.id} 已验收完成，无需冷重启`);
      if (!input.parent) throw new RoadmapError('AGENT_UNAVAILABLE', '找不到可用的主对话 Agent，请在 DSH 主对话中触发冷重启');
      this._assertDependenciesMergedUnsafe(data, branch);
      await this._materializeBranchUnsafe(data, branch);
      await this._assertWorktree(branch);
      const note = optionalText(input.note, '冷重启简要说明') ?? '';
      if (node.run?.status === 'running' && node.run?.runId) {
        await this._abortRunUnsafe(data, branch, node);
      }
      await this._rotateSessionUnsafe(data, goal, branch, node, { reason: 'manual', note });
      return this._launchUnsafe(data, goal, branch, node, { parent: input.parent, mode: 'cold_restart', note });
    });
  }

  async resetContext(input = {}) {
    return this._run(async () => {
      const goal = await this._loadGoal();
      if (!goal) throw new RoadmapError('NOT_READY', '请先设置总目标');
      const { data } = await this._loadBranches();
      const { versions } = await this._ensureIterationUnsafe(data);
      const branch = this._requireBranch(data, input.branchId);
      this._assertWritable(versions, branch);
      if (branch.status === 'merged') throw new RoadmapError('BAD_REQUEST', '已合并的分支无需重置上下文');
      const node = input.nodeId
        ? this._requireNode(branch, input.nodeId)
        : [...branch.nodes].reverse().find((item) => item.status !== 'done') ?? null;
      await this._assertWorktree(branch);
      if (node?.run?.status === 'running' && node.run.runId) {
        await this._abortRunUnsafe(data, branch, node);
      }
      const note = optionalText(input.note, '重置说明') ?? '';
      const reset = await this._rotateSessionUnsafe(data, goal, branch, node, { reason: 'manual', note });
      return { branchId: branch.id, nodeId: node?.id ?? null, ...reset };
    });
  }

  async postBranchMessage(input = {}) {
    return this._run(async () => {
      const goal = await this._loadGoal();
      if (!goal) throw new RoadmapError('NOT_READY', '请先设置总目标');
      const { data } = await this._loadBranches();
      const { versions } = await this._ensureIterationUnsafe(data);
      const branch = this._requireBranch(data, input.branchId);
      this._assertWritable(versions, branch);
      if (branch.status === 'merged') throw new RoadmapError('BAD_REQUEST', '已合并的分支不能再发送执行消息');
      const text = requireText(input.text, '消息内容', 20000);
      const modelSelection = this._modelSelectionForRunUnsafe(input, branch);
      const model = this._modelLabel(modelSelection);
      const source = input.source === 'main' ? 'main' : 'drawer';
      const at = nowIso();
      const messageId = shortId('msg');
      let session = await this._loadSession(branch.id);
      const event = {
        id: messageId, at, sessionId: session.activeSessionId, type: 'user_message',
        title: source === 'main' ? '来自主对话的补充消息' : '来自分支抽屉的补充消息',
        text, role: 'user', source, model: model || null, nodeId: input.nodeId ?? null,
        collapsed: false, meta: {
          messageId, delivered: false, model: model || null, provider: modelSelection?.provider ?? null,
          ...(modelSelection?.reasoningEffort ? { reasoningEffort: modelSelection.reasoningEffort } : {}),
        },
      };
      // The reporter's prefilled suggestion has now been acted on; don't
      // resurrect an old draft on the next drawer render.
      delete session.draft;
      session.events.push(event);
      session.pendingMessages = Array.isArray(session.pendingMessages) ? session.pendingMessages : [];
      const running = [...branch.nodes].reverse().find((item) => item.run?.status === 'running' && item.run?.childId);
      const relatedNodeId = input.nodeId ?? running?.id ?? null;
      let delivered = false;
      let delivery = 'queued';
      let run = null;
      if (running) {
        try {
          const child = this.agents?.get?.(running.run.childId);
          if (typeof child?.followup === 'function') {
            const content = source === 'drawer' ? `[分支抽屉补充消息]\n${text}` : `[主对话补充消息]\n${text}`;
            const userMessage = { role: 'user', id: messageId, content: [{ type: 'text', text: content }], source: { kind: 'user' } };
            await child.followup(userMessage);
            delivered = true;
            delivery = 'live';
            event.meta = { ...(event.meta ?? {}), delivered: true, delivery: 'live', runId: running.run.runId };
            session.activeAgentId = running.run.childId;
          }
        } catch (error) {
          event.meta = { ...(event.meta ?? {}), deliveryError: String(error?.message ?? error) };
        }
      }
      if (!delivered) {
        session.pendingMessages.push({ id: messageId, text, model: model || '', modelSelection, at, eventId: event.id });
        const autoExecute = input.autoExecute !== false;
        const node = input.nodeId ? this._requireNode(branch, input.nodeId) : this._pickNextNode(branch);
        const canLaunch = node && node.status !== 'done' && node.run?.status !== 'running' && node.run?.status !== 'starting';
        if (autoExecute && canLaunch) {
          await this._writeJson(this._branchFile(branch.id), session);
          try {
            run = await this._launchUnsafe(data, goal, branch, node, { parent: input.parent, mode: node.runSeq ? 'redispatch' : 'message', note: '', model, modelSelection });
            delivered = true;
            delivery = 'next_run';
            event.meta = { ...(event.meta ?? {}), delivered: true, delivery: 'next_run', runId: run.runId };
            // _launchUnsafe consumed pendingMessages and updated the same
            // session file. Reload before appending the main-chat sync record
            // so the two writers never clobber each other.
            session = await this._loadSession(branch.id);
          } catch (error) {
            // The message remains in pendingMessages and will be delivered on the next explicit dispatch.
            event.meta = { ...(event.meta ?? {}), deliveryError: String(error?.message ?? error) };
          }
        }
      }
      const syncSummary = `[AI 路线图同步] 分支「${branch.title}」收到${source === 'drawer' ? '抽屉' : '主对话'}补充消息：${text.slice(0, 120)}${text.length > 120 ? '…' : ''}${model ? `；下一轮模型 ${model}` : ''}。状态：${delivery === 'live' ? '已送达同一活跃执行会话' : delivery === 'next_run' ? '已带入新一轮执行' : '已排队，将在下次派发时带入'}。`;
      // Keep the receipt inside the branch stream. Injecting it as user input
      // started another model turn after every drawer message; no cross-chat
      // model-free display API is available on this DSH version.
      const mainSynced = false;
      session.events.push({ id: shortId('e'), at: nowIso(), sessionId: session.activeSessionId, type: 'main_sync', title: '补充摘要已保留在分支会话', text: syncSummary, nodeId: relatedNodeId, meta: { mainSynced, source } });
      await this._writeJson(this._branchFile(branch.id), session);
      await this._appendEvent(branch.id, {
        type: 'message_synced', title: '补充摘要已写入分支会话（不触发主对话模型）',
        text: syncSummary, nodeId: relatedNodeId, model: model || null,
      });
      return { branchId: branch.id, messageId, message: event, delivered, delivery, run, syncSummary, mainSynced };
    });
  }

  /**
   * Persisted read state for stage reports. Reading is deliberately separate
   * from confirmation: opening a report never confirms, dispatches or merges.
   */
  async markReportsRead(input = {}) {
    return this._run(async () => {
      const { data } = await this._loadBranches();
      const controller = this.controllerProvider ? await this.controllerProvider() : null;
      if (!controller?.sessionId) throw new RoadmapError('NO_CONTROLLER', '项目还没有主对话');
      const ids = input.all === true ? null : new Set((Array.isArray(input.reportIds) ? input.reportIds : [input.reportId]).filter(Boolean).map(String));
      if (!ids || ids.size === 0) {
        if (input.all !== true) throw new RoadmapError('BAD_REQUEST', '缺少要标记已读的 reportId');
      }
      const at = nowIso();
      let updated = 0;
      for (const branch of data.branches) {
        for (const report of branch.stageReports ?? []) {
          if (ids && !ids.has(String(report.id))) continue;
          if (report.controllerSessionId && report.controllerSessionId !== controller.sessionId) continue;
          if (!report.readAt) { report.readAt = at; updated += 1; }
        }
      }
      if (updated) await this._writeJson(this._file(BRANCHES_FILE), data);
      return { updated, readAt: at };
    });
  }

  /** Edit only the next-stage draft. No launch, audit, Git or model call happens here. */
  async saveStagePromptDraft(input = {}) {
    return this._run(async () => {
      const { data } = await this._loadBranches();
      const branch = this._requireBranch(data, input.branchId);
      this._assertWritable(await this._ensureIterationUnsafe(data).then((value) => value.versions), branch);
      if (branch.status === 'merged') throw new RoadmapError('BAD_REQUEST', '已合并的分支没有可编辑的下一阶段');
      const stage = branch.nextStage;
      if (!stage || stage.status !== 'proposed') throw new RoadmapError('STALE_STAGE', '下一阶段已失效，不能编辑提示词');
      const report = (branch.stageReports ?? []).find((item) => item.id === input.reportId);
      if (!report || report.handledAt || report.runId !== stage.sourceRunId || stage.sourceNodeId !== report.nodeId) {
        throw new RoadmapError('STALE_REPORT', '这条阶段汇报已过期或不属于当前下一阶段');
      }
      if (stage.id !== (input.stageId || stage.id)) throw new RoadmapError('STAGE_CHANGED', '下一阶段方案已变化，请刷新后重试');
      const originalPrompt = stage.originalPrompt ?? stage.prompt;
      const at = nowIso();
      const restore = input.action === 'restore';
      const nextDraft = restore ? originalPrompt : requireText(input.prompt ?? input.text, '下一阶段提示词草稿', 12000).trim();
      stage.originalPrompt = originalPrompt;
      stage.draftPrompt = nextDraft;
      stage.prompt = nextDraft;
      stage.promptUpdatedAt = at;
      stage.promptRevision = (Number(stage.promptRevision) || 0) + 1;
      branch.updatedAt = at;
      await this._writeJson(this._file(BRANCHES_FILE), data);
      await this._appendEvent(branch.id, {
        type: 'stage_prompt_saved', title: restore ? '已恢复下一阶段的原始提示词' : '下一阶段提示词草稿已保存',
        text: restore ? '已恢复 Agent 最初生成的提示词；草稿与原始提示词一致。' : '仅保存为本地草稿，未进行模型调用、未派发任务、未改变待确认状态。',
        nodeId: stage.sourceNodeId, collapsed: true,
      });
      return { branchId: branch.id, stageId: stage.id, prompt: stage.prompt, originalPrompt, draftPrompt: stage.draftPrompt,
        promptUpdatedAt: at, promptRevision: stage.promptRevision, restored: restore, modelCalled: false };
    });
  }

  /** Snooze: keep the report pending, only clear unread. Never accepts or dispatches. */
  async deferStageReport(input = {}) {
    return this._run(async () => {
      const { data } = await this._loadBranches();
      const at = nowIso();
      let count = 0;
      for (const branch of data.branches) {
        if (input.branchId && branch.id !== input.branchId) continue;
        const report = (branch.stageReports ?? []).find((item) => item.id === input.reportId);
        if (!report) continue;
        report.deferredAt = report.deferredAt || at;
        report.readAt = report.readAt || at;
        count += 1;
      }
      if (!count) throw new RoadmapError('NOT_FOUND', '找不到这条阶段汇报');
      await this._writeJson(this._file(BRANCHES_FILE), data);
      return { reportId: input.reportId, deferredAt: at, count };
    });
  }

  /**
   * User asks for a change to the delivered stage, rather than confirming the
   * next stage. This is serialized by _run and consumes the bound report
   * before launching, so duplicate clicks / windows cannot start two runs.
   * It reuses the branch's existing node and executor session.
   */
  async requestStageRevision(input = {}) {
    return this._run(async () => {
      const goal = await this._loadGoal();
      const { data } = await this._loadBranches();
      const { versions } = await this._ensureIterationUnsafe(data);
      const branch = this._requireBranch(data, input.branchId);
      this._assertWritable(versions, branch);
      if (branch.status === 'merged' || branch.archived) throw new RoadmapError('BAD_REQUEST', '已归档或合并的分支不能提出修改');
      if (input.confirm !== true) throw new RoadmapError('CONFIRMATION_REQUIRED', '提出修改前必须由用户确认发送');
      const required = ['projectId', 'branchId', 'nodeId', 'runId', 'reportId'];
      if (required.some((key) => !input[key])) throw new RoadmapError('STALE_REPORT', '提出修改必须绑定当前项目、分支、节点、执行记录和阶段汇报');
      if (input.projectId !== this.root) throw new RoadmapError('PROJECT_MISMATCH', '这条阶段汇报不属于当前项目');
      const report = (branch.stageReports ?? []).find((item) => item.id === input.reportId);
      if (!report || report.branchId !== branch.id || report.nodeId !== input.nodeId || report.runId !== input.runId) {
        throw new RoadmapError('STALE_REPORT', '阶段汇报与当前分支不匹配，请刷新后重试');
      }
      if (report.handledAt) throw new RoadmapError('REPORT_HANDLED', '这条阶段汇报已经处理过，不能重复派发修改');
      const stage = branch.nextStage;
      if (!stage || stage.status !== 'proposed' || stage.sourceRunId !== report.runId || stage.sourceNodeId !== report.nodeId
        || (input.stageId && input.stageId !== stage.id)) {
        throw new RoadmapError('STALE_REPORT', '这条阶段汇报已过期，不再对应等待确认的下一阶段');
      }
      const node = branch.nodes.find((item) => item.id === report.nodeId);
      if (node?.run?.runId !== report.runId || node?.status === 'done') throw new RoadmapError('STALE_REPORT','本次执行已被替代或已验收，请创建新节点');
      if (!node || node.status !== 'review') throw new RoadmapError('BAD_REQUEST', '当前阶段不在等待确认状态');
      if (branch.nodes.some((item) => ['starting', 'running', 'auditing'].includes(item.status) || item.run?.status === 'running')) {
        throw new RoadmapError('NODE_RUNNING', '当前已有执行中的节点，不能同时提出修改');
      }
      this._assertDependenciesMergedUnsafe(data, branch);
      if (previewScopeRepair(node.scope).changed) throw new RoadmapError('BAD_REQUEST','请先确认修复允许路径');
      const text = requireText(input.text, '修改要求', 8000).trim();
      const at = nowIso();
      const revisionRunId = `${branch.id}:${node.id}:${(node.runSeq ?? 0) + 1}`;
      report.handledAt = at; report.readAt = report.readAt || at; report.handledBy = 'revision';
      report.handledStageId = stage.id; report.revisionRequest = text;
      branch.pendingRevision = { reportId: report.id, runId: report.runId, nodeId: node.id, stageId: stage.id,
        text, requestedAt: at, revisionRunId, plan: JSON.parse(JSON.stringify(stage)) };
      branch.updatedAt = at;
      await this._writeJson(this._file(BRANCHES_FILE), data);
      await this._appendEvent(branch.id, {
        type: 'stage_revision_requested', role: 'user', title: `用户提出补充修改 · ${branch.title}`,
        text: `${text}\n\n针对阶段汇报：${report.id}\n原下一阶段「${stage.title}」已保留，等待补充修改完成后重新确认。`,
        nodeId: node.id, runId: report.runId, reportId: report.id, source: 'controller', collapsed: false,
        meta: { kind: 'user_modification_request', reportId: report.id, stageId: stage.id, originalRunId: report.runId, newRunId: revisionRunId },
      });
      const modelSelection = this._modelSelectionForRunUnsafe(input, branch);
      const model = this._modelLabel(modelSelection);
      const run = await this._launchUnsafe(data, goal, branch, node, {
        parent: input.parent, mode: 'revision', note: text, model, modelSelection,
      });
      return { ...run, branchId: branch.id, projectId: this.root, reportId: report.id, originalRunId: report.runId,
        stageId: stage.id, newRunId: run.runId, revisionRequest: text,
        nextStagePreserved: true, promptDraftPreserved: true, nextStageExecuted: false };
    });
  }

  /**
   * User-confirmed continuation. The executor's proposed next stage is treated
   * as a draft until this method is called with an explicit confirmation. It
   * adds a normal pending node, rotates to a fresh session/hand-off and starts a
   * real new child activation; it never advances implicitly on run completion.
   */
  async continueStage(input = {}) {
    return this._run(async () => {
      const goal = await this._loadGoal();
      const { data } = await this._loadBranches();
      const { versions } = await this._ensureIterationUnsafe(data);
      const branch = this._requireBranch(data, input.branchId);
      this._assertWritable(versions, branch);
      if (branch.status === 'merged') throw new RoadmapError('BAD_REQUEST', '已合并的分支不能继续下一阶段');
      if (input.confirm !== true) throw new RoadmapError('CONFIRMATION_REQUIRED', '继续下一阶段前必须由用户明确确认（confirm=true）');
      const boundReport = input.reportId ? (branch.stageReports ?? []).find((item) => item.id === input.reportId) : null;
      if (boundReport?.handledAt) throw new RoadmapError('REPORT_HANDLED', '这条阶段汇报已经处理过，不能再次派发');
      const stage = branch.nextStage;
      if (!stage || !stage.prompt || !stage.goal) throw new RoadmapError('NO_NEXT_STAGE', '当前没有等待确认的下一阶段');
      if (stage.status === 'needs_reconfirmation') throw new RoadmapError('STAGE_CHANGED', stage.reconfirmationReason || '路径已变化，请重新规划下一阶段');
      if (input.stageId && input.stageId !== stage.id) throw new RoadmapError('STAGE_CHANGED', '下一阶段方案已变化，请刷新后重新确认');
      const bound = ['projectId', 'branchId', 'nodeId', 'runId', 'reportId', 'stageId'];
      if (input.reportId != null) {
        for (const key of bound) if (!input[key]) throw new RoadmapError('STALE_REPORT', `阶段汇报缺少 ${key}，不能继续派发`);
        if (input.projectId !== this.root || input.branchId !== branch.id || input.nodeId !== stage.sourceNodeId
          || input.runId !== stage.sourceRunId || input.stageId !== stage.id || !boundReport
          || boundReport.branchId !== branch.id || boundReport.nodeId !== stage.sourceNodeId || boundReport.runId !== stage.sourceRunId
          || boundReport.stagePromptReport === false) {
          throw new RoadmapError('STALE_REPORT', '这条阶段汇报已过期或与当前分支方案不匹配，请刷新后重试');
        }
      }
      const active = branch.nodes.find((node) => ['starting', 'running', 'auditing'].includes(node.status) || node.run?.status === 'running');
      if (active) throw new RoadmapError('NODE_RUNNING', '当前已有执行中的节点，不能同时确认下一阶段');
      const last = branch.nodes.at(-1);
      if (!last || !['review', 'done'].includes(last.status)) throw new RoadmapError('BAD_REQUEST', '只有上一节点已交付或待验收时，才能确认继续下一阶段');
      const currentAcceptance = evaluateAcceptance(branch, await this._localFactsUnsafe(branch, null));
      if (currentAcceptance.status === 'blocked') throw new RoadmapError('REPORT_BLOCKED', `当前分支仍处于阻塞状态，不能继续开发：${currentAcceptance.reasons.join('；') || '请先处理阻塞'}`);
      this._assertDependenciesMergedUnsafe(data, branch);
      const at = nowIso();
      const used = new Set(branch.nodes.map((node) => node.id));
      let index = branch.nodes.length + 1;
      while (used.has(`n${index}`)) index += 1;
      const title = requireText(stage.title || '下一阶段', '节点标题', 180);
      const stageGoal = requireText(stage.goal, '节点目标', 12000);
      const originalPrompt = stage.originalPrompt ?? stage.prompt;
      const draftPrompt = requireText(stage.draftPrompt ?? stage.prompt, '下一阶段 Prompt', 12000);
      // The user edits only the task draft. These guardrails are appended at
      // dispatch time, so editing can never remove project isolation, scope or audit.
      const scope = normalizeModelScope(input.scope ?? stage.scope, '下一阶段');
      const scopeWarnings = scopePrefixWarnings(this.root, scope);
      if (scopeWarnings.length && input.confirmScopePrefix !== true)
        throw new RoadmapError('CONFIRM_REQUIRED', `下一阶段允许路径需核对：${scopeWarnings.map(w => w.reason).join('；')}`);
      const guard = [
        '【插件不可编辑的交付边界】',
        `- 项目隔离：只在项目 ${this.root} 的独立 Git worktree 内工作；不得访问其他项目或修改共享 Git 引用。`,
        `- 允许改动路径（Git 仓库根相对）：${scope.length ? scope.join('、') : '未声明改动范围；动手前先报告并停止，不得擅自扩大范围。'}`,
        '- 审计约束：不得绕过本轮节点审计；不得推送远端、强制改共享分支或自行合并。完成后停下并汇报结果，等待用户决定。',
      ].join('\n');
      const prompt = `${draftPrompt}\n\n${guard}`;
      const node = {
        id: `n${index}`, title, goal: stageGoal, scope, scopeBasis: 'repository-root', status: 'pending', createdAt: at, updatedAt: at,
        startSha: null, runSeq: 0, run: null, wip: [], commit: null, audit: null, retries: 0,
        stageConfirmation: { stageId: stage.id, title, goal: stageGoal, prompt, finalPrompt: prompt,
          originalPrompt, draftPrompt, sourceRunId: stage.sourceRunId ?? null, confirmedAt: at, confirmedBy: input.confirmedBy || 'user' },
      };
      branch.nodes.push(node);
      if (boundReport) { boundReport.handledAt = at; boundReport.readAt = boundReport.readAt || at; boundReport.handledBy = 'continue'; boundReport.handledStageId = stage.id; boundReport.promptTrace = { originalPrompt, draftPrompt, finalPrompt: prompt }; }
      branch.nextStage = null;
      branch.nextTarget = title;
      branch.updatedAt = at;
      await this._writeJson(this._file(BRANCHES_FILE), data);
      await this._appendEvent(branch.id, {
        type: 'stage_confirmed', title: `用户已确认进入下一阶段 · ${title}`,
        text: `承接 run ${stage.sourceRunId ?? '（未知）'} 的阶段汇报。\n阶段目标：${stageGoal}\n执行要求：${prompt}`,
        nodeId: node.id, collapsed: true,
      });
      await this._rotateSessionUnsafe(data, goal, branch, node, {
        reason: 'next_stage',
        note: `用户已确认进入下一阶段「${title}」。请按已确认的阶段 Prompt 执行并交付可核验的结果。`,
      });
      const modelSelection = this._modelSelectionForRunUnsafe(input, branch);
      const model = this._modelLabel(modelSelection);
      const run = await this._launchUnsafe(data, goal, branch, node, {
        parent: input.parent, mode: 'next_stage', note: prompt, model, modelSelection,
      });
      return {
        ...run, title,
        stage: { id: stage.id, title, goal: stageGoal, sourceRunId: stage.sourceRunId ?? null },
        promptTrace: { originalPrompt, draftPrompt, finalPrompt: prompt },
        sessionRotated: true,
      };
    });
  }

  // Both the main conversation and the roadmap submit the same versioned draft.
  async changePlan(input = {}) {
    return this._run(()=>changePlan(this,input,normalizeModelScope, scope => scopePrefixWarnings(this.root, scope)));
  }

  /**
   * Legacy service API only. Public tools and RPCs use changePlan.
   * Route a new natural-language requirement to the existing active branches.
   * The model only proposes a mapping; it cannot invent branch ids or grant
   * itself permission. One unambiguous existing branch may be dispatched when
   * the caller has explicit user authorization (execute=true). Everything else
   * is a preview until the user confirms (confirm=true). No polling path calls
   * this method and it never touches the LLM for ordinary state refreshes.
   */
  async routeRequirements(input = {}) {
    const message = requireText(input.message ?? input.text, '需求内容', 8000);
    const state = await this.getState();
    if (!state.initialized) throw new RoadmapError('NOT_READY', '请先创建项目和总目标，再路由需求');
    const active = state.branches.filter((branch) => !branch.archived && branch.status !== 'merged');
    const allowed = new Map(active.map((branch) => [branch.id, branch]));
    const catalog = active.map((branch) => ({
      id: branch.id, title: branch.title, gitBranch: branch.gitBranch, goal: branch.goal, plan: branch.plan,
      summary: branch.summary, nextTarget: branch.nextTarget, acceptance: branch.acceptance?.status,
      estimatedProgress: branch.acceptance?.estimatedProgress,
      running: (branch.nodes ?? []).some((node) => ['starting', 'running', 'auditing'].includes(node.status) || node.run?.status === 'running'),
    }));
    const system = [
      '你是软件团队的需求路由器，只做分类与路由建议，不执行改动、不虚构分支 id、不分配百分比。',
      '只输出一个合法 JSON 对象，不要 Markdown 代码围栏或解释。格式：',
      '{"summary":"一句话总览","requirements":[{"text":"拆出的原子需求","kind":"existing_branch|new_module|coordinated|question|unclear","branchIds":["必须来自输入的真实活跃分支 id"],"newModuleName":"仅 new_module：4–10个中文字符的中文显示名","newBranchGoal":"仅 new_module：新分支要实现的完整目标","newNodeTitle":"仅 new_module：首个执行节点中文标题","newNodeGoal":"仅 new_module：首个节点可验收的执行目标","scope":["可选：仅 new_module 的允许改动路径 glob"],"needsConfirmation":false,"reason":"简短依据"}]}',
      '规则：与现有活跃分支职责直接、单一匹配且低风险时 kind=existing_branch，branchIds 只能有一个，needsConfirmation=false。',
      '所有 scope 均以项目 Git 仓库根目录为基准填写相对路径 glob（数组），不要重复项目目录名，除非确实指仓库内同名子目录。对 existing_branch 的新增需求，如果现有节点已结束或待验收，不要复用旧节点的改动范围。',
      '涉及多个分支的协调、职责不清、可能大改架构、或需要修改合并状态的分支：needsConfirmation=true。',
      '现有分支都不负责的新功能：kind=new_module，needsConfirmation=true，并给出 4–10 个纯中文字符的模块显示名。新分支不是修复已有分支，不要用 existing_branch 硬塞。',
      '纯粹询问状态/下一步的，不要当成新需求：kind=question。无法理解或信息不足：kind=unclear。',
      '严禁把需求分给已合并/归档分支；严禁安排或声称已经执行、合并、验收。',
    ];
    const response = await this._llmComplete({
      system,
      prompt: JSON.stringify({
        message,
        projectRoot: this.root,
        goal: { title: state.goal?.title, objective: state.goal?.objective, plan: state.goal?.plan },
        activeBranches: catalog,
      }),
      // Requirement routing is a reasoning task on the host's default model
      // (often high effort). A 1800-token budget can finish with empty text or
      // truncated JSON; match the planner budget and keep validation strict.
      maxTokens: 8000,
      selection: input,
      purpose: 'planner',
    });
    let raw;
    try { raw = extractJsonObject(response.text); } catch {
      throw new RoadmapError('LLM_BAD_OUTPUT', 'AI 需求路由没有返回可解析的 JSON，请重试');
    }
    if (!Array.isArray(raw.requirements) || !raw.requirements.length) {
      throw new RoadmapError('LLM_BAD_OUTPUT', 'AI 需求路由没有返回任何需求项，请重试');
    }
    const requirements = raw.requirements.slice(0, 12).map((item, index) => {
      const reqText = cleanLine(item?.text ?? item?.requirement ?? item?.summary);
      if (!reqText) throw new RoadmapError('LLM_BAD_OUTPUT', `AI 需求路由第 ${index + 1} 项缺少需求文字，请重试`);
      let ids = Array.isArray(item?.branchIds) ? item.branchIds : item?.branchId ? [item.branchId] : [];
      ids = [...new Set(ids.map(String).filter((id) => allowed.has(id)))];
      let kind = String(item?.kind ?? item?.type ?? '').trim();
      if (ids.length > 1 || kind === 'coordinated') kind = 'coordinated';
      else if (kind === 'question' || kind === 'unclear') { /* keep read-only intent */ }
      else if (kind === 'new_module' || kind === 'new_branch' || ids.length === 0) kind = 'new_module';
      else kind = 'existing_branch';
      const newModuleName = cleanLine(item?.newModuleName ?? item?.moduleName ?? '').replace(/\s+/g, '').slice(0, 20);
      const scope = item?.scope == null ? [] : normalizeModelScope(item.scope, '需求');
      const scopeWarnings = scopePrefixWarnings(this.root, scope);
      const lowRisk = kind === 'existing_branch' && ids.length === 1 && item?.needsConfirmation !== true && !scopeWarnings.length;
      const newNodeTitle = cleanLine(item?.newNodeTitle ?? item?.title ?? '').slice(0, 80);
      const newNodeGoal = cleanLine(item?.newNodeGoal ?? item?.nodeGoal ?? '');
      return {
        id: `r${index + 1}`, text: reqText, kind, branchIds: ids,
        ...(scope.length ? { scope } : {}),
        ...(scopeWarnings.length ? { scopeWarnings } : {}),
        ...(newNodeTitle ? { newNodeTitle } : {}),
        ...(newNodeGoal ? { newNodeGoal } : {}),
        ...(kind === 'new_module' ? {
          newModuleName: newModuleName || '新功能模块',
          newBranchGoal: cleanLine(item?.newBranchGoal ?? item?.goal ?? reqText),
          newNodeTitle: cleanLine(item?.newNodeTitle ?? item?.title ?? item?.newModuleName ?? newModuleName ?? '完成新需求'),
          newNodeGoal: cleanLine(item?.newNodeGoal ?? item?.nodeGoal ?? item?.newBranchGoal ?? reqText),
          scope,
        } : {}),
        needsConfirmation: !lowRisk,
        reason: cleanLine(item?.reason || (lowRisk ? '与现有分支职责直接匹配' : '需要你确认后再执行')),
      };
    });
    const allLowRisk = requirements.every((item) => !item.needsConfirmation);
    const plan = {
      id: shortId('route'), summary: cleanLine(raw.summary) || '已分析这条需求',
      requirements, needsConfirmation: !allLowRisk, allLowRisk,
      model: { provider: response.provider, model: response.model, source: response.routeSource },
      createdAt: nowIso(),
    };
    if (input.execute !== true) return { ...plan, applied: false, needsYourConfirmation: plan.needsConfirmation };
    if (requirements.some(item => item.scopeWarnings?.length) && input.confirmScopePrefix !== true)
      return { ...plan, applied: false, needsYourConfirmation: true, note: '请核对疑似重复项目目录名的允许路径后重新确认。' };
    if (plan.needsConfirmation && input.confirm !== true) {
      return { ...plan, applied: false, needsYourConfirmation: true, note: '没有写入或派发：该方案不是低风险的单分支路由，请用户明确确认后再执行。' };
    }
    const applied = [];
    const remaining = [];
    for (const requirement of requirements) {
      try {
        if (requirement.kind === 'existing_branch' && requirement.branchIds.length === 1) {
          const branchId = requirement.branchIds[0];
          const fresh = await this.getState();
          const branch = fresh.branches.find((item) => item.id === branchId);
          if (!branch || branch.archived || branch.status === 'merged') {
            remaining.push({ ...requirement, status: 'not_applied', reason: '分支已归档或已合并' });
            continue;
          }
          const running = (branch.nodes ?? []).some((node) => ['starting', 'running', 'auditing'].includes(node.status) || node.run?.status === 'running');
          if (running) {
            const queued = await this._queueRequirementUnsafe({ branchId, text: requirement.text, parent: input.parent });
            applied.push({ requirementId: requirement.id, branchId, ...queued });
          } else {
            // A reviewed/blocked node is evidence for an earlier deliverable,
            // not an open work item. Never redispatch it with a new request:
            // its old goal/scope would reject the new files as off-task.
            // If the branch has no pending node, make this requirement its own
            // node so the user-confirmed follow-up gets a fresh scope and a
            // complete audit trail.
            let followUpNode = null;
            const pending = (branch.nodes ?? []).find((node) => node.status === 'pending');
            if (!pending) {
              const title = (requirement.newNodeTitle || requirement.text).slice(0, 80);
              followUpNode = await this.addNode({
                branchId, title, goal: requirement.newNodeGoal || requirement.text,
                scope: requirement.scope ?? [], confirmScopePrefix: input.confirmScopePrefix,
              });
              await this.updateBranch({ branchId, nextTarget: title });
            }
            const posted = await this.postBranchMessage({
              branchId, text: requirement.text, source: 'main', parent: input.parent,
              model: input.model, provider: input.provider, reasoningEffort: input.reasoningEffort,
            });
            applied.push({
              requirementId: requirement.id, branchId, delivery: posted.delivery,
              messageId: posted.messageId, runId: posted.run?.runId ?? null,
              ...(followUpNode ? { followUpNodeId: followUpNode.id } : {}),
            });
          }
        } else if (requirement.kind === 'new_module' && input.confirm === true) {
          const created = await this.createBranch({
            title: requirement.newModuleName, goal: requirement.newBranchGoal || requirement.text,
            summary: `来自主对话的新需求：${requirement.text}`, nextTarget: requirement.newNodeGoal || requirement.text,
          });
          const node = await this.addNode({
            branchId: created.id, title: requirement.newNodeTitle || requirement.newModuleName,
            goal: requirement.newNodeGoal || requirement.text, scope: requirement.scope, confirmScopePrefix: input.confirmScopePrefix,
          });
          applied.push({ requirementId: requirement.id, branchId: created.id, nodeId: node.id, delivery: 'new_branch_created' });
        } else {
          remaining.push({ ...requirement, status: 'not_applied', reason: requirement.kind === 'question' || requirement.kind === 'unclear' ? '无需派发；请先在主对话解释或澄清' : '跨模块协调需要统一会诊方案，未自动并发派发' });
        }
      } catch (error) {
        remaining.push({ ...requirement, status: 'not_applied', reason: String(error?.message ?? error) });
      }
    }
    return { ...plan, applied: applied.length > 0, actions: applied, remaining };
  }

  async _queueRequirementUnsafe({ branchId, text, parent }) {
    return this._run(async () => {
      const goal = await this._loadGoal();
      if (!goal) throw new RoadmapError('NOT_READY', '请先设置总目标');
      const { data } = await this._loadBranches();
      const { versions } = await this._ensureIterationUnsafe(data);
      const branch = this._requireBranch(data, branchId);
      this._assertWritable(versions, branch);
      if (branch.status === 'merged') throw new RoadmapError('BAD_REQUEST', '已合并的分支不能再接收新需求');
      const session = await this._loadSession(branchId);
      const at = nowIso();
      const messageId = shortId('msg');
      const event = {
        id: messageId, at, sessionId: session.activeSessionId, type: 'user_message',
        title: '来自主对话的新需求 · 等待安全边界', text, role: 'user', source: 'main',
        collapsed: false, meta: { messageId, delivered: false, queuedBy: 'requirement-router', safeBoundary: true },
      };
      session.events = session.events ?? [];
      session.events.push(event);
      session.pendingMessages = Array.isArray(session.pendingMessages) ? session.pendingMessages : [];
      session.pendingMessages.push({ id: messageId, text, at, eventId: event.id, reason: 'active-run-boundary' });
      await this._writeJson(this._branchFile(branchId), session);
      await this._appendEvent(branchId, {
        type: 'requirement_queued', title: `新需求已排队，等待安全边界 · ${branch.title}`, text,
        meta: { messageId, delivery: 'safe_boundary' },
      });
      const syncSummary = `[需求路由] 分支「${branch.title}」收到新要求，已在专属对话流记录；当前有执行中的任务，未并发打断，将在安全阶段边界后带入。`;
      return { delivery: 'queued_safe_boundary', messageId };
    });
  }

  async _repoOutlineUnsafe() {
    const out = [];
    const skip = new Set(['node_modules', '.git', '.ai-roadmap', 'dist', 'build', 'out', 'coverage', '.cache']);
    const walk = async (dir, rel, depth) => {
      let entries = [];
      try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (out.length >= 90) return;
        if (entry.isSymbolicLink() || entry.name.startsWith('.') || skip.has(entry.name)) continue;
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        out.push(entry.isDirectory() ? `${childRel}/` : childRel);
        if (entry.isDirectory() && depth < 2) await walk(path.join(dir, entry.name), childRel, depth + 1);
      }
    };
    await walk(this.root, '', 1);
    let packageHint = '';
    try {
      const file = path.join(this.root, 'package.json');
      await checkLocalPath(this.root, file);
      const pkg = await readFile(file, 'utf8');
      if (pkg.length <= 20000) {
        const {name,type,main,framework,scripts,dependencies,devDependencies} = JSON.parse(pkg);
        packageHint = `\npackage.json 摘要：\n${JSON.stringify({name,type,main,framework,scripts:Object.keys(scripts || {}),dependencies:Object.keys(dependencies || {}),devDependencies:Object.keys(devDependencies || {})}).slice(0, 2400)}`;
      }
    } catch { /* optional */ }
    return `${out.join('\n') || '（仓库为空）'}${packageHint}`;
  }

  async _cachedModelCatalogUnsafe() {
    const cached = this._catalogCache;
    if (cached?.llm === this.llm && Date.now() - cached.at < 30000) return cached.value;
    const value = await this._modelCatalogUnsafe();
    this._catalogCache = {llm:this.llm, at:Date.now(), value};
    return value;
  }

  /** Real host catalog: never invent model ids or unsupported effort levels. */
  async _modelCatalogUnsafe() {
    const providers = [];
    try {
      const rawProviders = await Promise.resolve(this.llm?.listProviders?.() ?? []);
      for (const raw of Array.isArray(rawProviders) ? rawProviders : []) {
        const id = String(raw?.id ?? raw?.provider ?? raw?.name ?? '').trim();
        if (!id) continue;
        let rawModels = [];
        try { rawModels = await Promise.resolve(this.llm?.listModels?.(id) ?? raw?.models ?? []); } catch { /* unavailable provider */ }
        if (rawModels && !Array.isArray(rawModels) && Array.isArray(rawModels.models)) rawModels = rawModels.models;
        const models = [];
        for (const item of (Array.isArray(rawModels) ? rawModels : [])) {
          const model = String(typeof item === 'string' ? item : item?.id ?? item?.model ?? item?.name ?? '').trim();
          if (!model) continue;
          let candidates = item?.reasoningEfforts ?? item?.reasoning_efforts ?? item?.supportedReasoningEfforts ?? item?.thinkingEfforts ?? item?.reasoning?.efforts ?? item?.reasoning?.levels ?? item?.efforts ?? [];
          // DSH listModels returns display metadata only. Exact capability
          // lookup is a separate host API and is the only source of truth for
          // selectable reasoning effort ids.
          if (!Array.isArray(candidates) || !candidates.length) {
            try {
              if (typeof this.llm?.resolveModelInfo === 'function') {
                const info = await this.llm.resolveModelInfo(id, model);
                candidates = info?.reasoning?.efforts ?? [];
              }
            } catch { /* model may still be usable with adapter defaults */ }
          }
          const reasoningEfforts = Array.isArray(candidates) ? [...new Set(candidates.map((value) => String(value?.id ?? value?.value ?? value ?? '').trim()).filter(Boolean))] : [];
          models.push({ id: model, label: String(item?.name ?? item?.label ?? model), reasoningEfforts });
        }
        providers.push({ id, label: String(raw?.name ?? raw?.label ?? id), models });
      }
    } catch (error) {
      return { providers: [], error: `读取 DSH 模型目录失败：${error?.message ?? String(error)}` };
    }
    return { providers, error: providers.length ? null : '当前 DSH 没有返回可用模型目录，任务仍可继承默认模型。' };
  }

  /** Persist per-branch route. Changing it never edits an in-flight/last run. */
  async setBranchModel(input = {}) {
    return this._run(async () => {
      const { data } = await this._loadBranches();
      const { versions } = await this._ensureIterationUnsafe(data);
      const branch = this._requireBranch(data, input.branchId);
      this._assertWritable(versions, branch);
      if (input.mode === 'inherit') {
        branch.modelConfig = { mode: 'inherit' };
      } else {
        const provider = requireText(input.provider, 'Provider', 180);
        const model = requireText(input.model, '模型', 200);
        const reasoningEffort = optionalText(input.reasoningEffort, '思考强度', 100) ?? '';
        const catalog = await this._modelCatalogUnsafe();
        const found = catalog.providers.find((item) => item.id === provider)?.models.find((item) => item.id === model);
        if (!found) throw new RoadmapError('MODEL_UNAVAILABLE', `所选模型不在当前 DSH 可用目录中：${provider}/${model}`);
        if (reasoningEffort && !found.reasoningEfforts.includes(reasoningEffort)) {
          throw new RoadmapError('EFFORT_UNAVAILABLE', `模型 ${model} 不支持思考强度「${reasoningEffort}」。`);
        }
        branch.modelConfig = { mode: 'custom', provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) };
      }
      branch.updatedAt = nowIso();
      await this._writeJson(this._file(BRANCHES_FILE), data);
      return branch.modelConfig;
    });
  }

  _modelLabel(selection) {
    if (!selection?.provider || !selection?.model) return '';
    return `${selection.provider}/${selection.model}`;
  }

  _agentOptionsForSelection(selection) {
    if (!selection?.provider || !selection?.model) return null;
    return {
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
    };
  }

  /** The single source of truth for "default": DSH's active desktop selection. */
  _readDefaultModelUnsafe() {
    const service = this.agentDefaultModel;
    if (!service || typeof service.currentSelection !== 'function') {
      return { selection: null, error: '当前 DSH 没有提供默认模型服务 agentDefaultModel，无法继承当前生效的默认路由。' };
    }
    let raw;
    try { raw = service.currentSelection(); } catch (error) {
      return { selection: null, error: `读取 DSH 当前默认模型失败：${error?.message ?? String(error)}` };
    }
    const provider = typeof raw?.provider === 'string' ? raw.provider.trim() : '';
    const model = typeof raw?.model === 'string' ? raw.model.trim() : '';
    if (!provider || !model) return { selection: null, error: '当前 DSH 还没有配置默认 Provider 和模型，请先在 DSH 模型设置中选择。' };
    const reasoningEffort = typeof raw?.reasoningEffort === 'string' && raw.reasoningEffort.trim() ? raw.reasoningEffort.trim() : '';
    return { selection: { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }, error: null };
  }

  /**
   * Only an explicit caller/config choice overrides the DSH default. This never
   * scans listProviders() to pick an arbitrary provider/key.
   */
  _explicitModelSelectionUnsafe(input = {}, purpose = 'planner') {
    const actual = input && typeof input === 'object' ? input : {};
    const config = this.config && typeof this.config === 'object' ? this.config : {};
    const prefix = purpose === 'reporter' ? 'reporter' : purpose === 'dispatch' ? 'dispatch' : 'planner';
    let model = optionalText(actual.model, 'model', 220) ?? optionalText(config[`${prefix}Model`], `${prefix}Model`, 220) ?? '';
    let provider = optionalText(actual.provider, 'provider', 180) ?? optionalText(config[`${prefix}Provider`], `${prefix}Provider`, 180) ?? '';
    let reasoningEffort = optionalText(actual.reasoningEffort, 'reasoningEffort', 120) ?? optionalText(config[`${prefix}ReasoningEffort`], `${prefix}ReasoningEffort`, 120) ?? '';
    if (!model && !provider) return null;
    if (!model) throw new RoadmapError('BAD_REQUEST', '显式指定 Provider 时也必须同时提供 model');
    if (!provider) {
      const slash = model.indexOf('/');
      if (slash > 0 && slash < model.length - 1) {
        provider = model.slice(0, slash);
        model = model.slice(slash + 1);
      } else {
        const native = this._readDefaultModelUnsafe().selection;
        if (!native?.provider) {
          throw new RoadmapError('LLM_DEFAULT_UNAVAILABLE', '显式指定了模型但缺少 provider，且无法读取 DSH 当前默认 Provider；请使用 provider/model，或同时传 provider。');
        }
        provider = native.provider;
      }
    }
    if (!reasoningEffort) {
      const native = this._readDefaultModelUnsafe().selection;
      if (native && native.provider === provider && native.model === model && native.reasoningEffort) reasoningEffort = native.reasoningEffort;
    }
    return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) };
  }

  _modelSelectionForRunUnsafe(input = {}, branch = null) {
    try {
      const explicit = this._explicitModelSelectionUnsafe(input, 'dispatch');
      if (explicit) return explicit;
      const saved = branch?.modelConfig;
      if (saved?.mode === 'custom' && saved.provider && saved.model) {
        return { provider: saved.provider, model: saved.model, ...(saved.reasoningEffort ? { reasoningEffort: saved.reasoningEffort } : {}) };
      }
      return this._readDefaultModelUnsafe().selection;
    } catch (error) {
      if (error instanceof RoadmapError) throw error;
      throw new RoadmapError('LLM_DEFAULT_UNAVAILABLE', `解析本轮模型失败：${error?.message ?? String(error)}`);
    }
  }

  _llmFailureMessage(route, message) {
    const source = route.source === 'default'
      ? `继承的 DSH 默认路由 ${route.provider}/${route.model}`
      : `显式选择的模型 ${route.provider}/${route.model}`;
    return `AI 调用失败（${source}）：${message}。请检查该 Provider 的登录凭证和模型是否可用，或在 DSH 中切换默认模型后重试。`;
  }

  async _llmRouteUnsafe(input = {}, purpose = 'planner') {
    if (!this.llm?.stream) throw new RoadmapError('LLM_UNAVAILABLE', '当前 DSH 没有可用的 LLM 服务，无法调用规划器。');
    const explicit = this._explicitModelSelectionUnsafe(input, purpose);
    let route;
    if (explicit) {
      route = { ...explicit, source: 'explicit', purpose };
    } else {
      const native = this._readDefaultModelUnsafe();
      if (!native.selection) throw new RoadmapError('LLM_DEFAULT_UNAVAILABLE', `${native.error} 不会改用 listProviders() 中的任意 Provider。`);
      route = { ...native.selection, source: 'default', purpose };
    }
    // Avoid a silent, misleading authentication failure: if the registry is
    // available and the selected provider is absent, report the route clearly.
    try {
      const providers = await Promise.resolve(this.llm.listProviders?.() ?? []);
      if (Array.isArray(providers) && providers.length) {
        const ids = new Set(providers.flatMap((provider) => [provider?.id, provider?.provider, provider?.name]).filter(Boolean).map(String));
        if (!ids.has(route.provider)) {
          throw new RoadmapError('LLM_ROUTE_UNAVAILABLE', `AI 路由不可用：Provider「${route.provider}」不在当前 DSH 的 Provider 列表中。请检查 DSH 默认模型设置，或显式选择可用模型。`);
        }
      }
    } catch (error) {
      if (error instanceof RoadmapError) throw error;
      // The provider presence check is best-effort only; the actual stream
      // call below still surfaces a precise routing error if it cannot start.
    }
    return route;
  }

  async _llmComplete({ system, prompt, maxTokens = 1600, selection = {}, purpose = 'planner', onProgress, signal }) {
    const route = await this._llmRouteUnsafe(selection, purpose);
    let text = '';
    let finish = null;
    let usage = null;
    const started = Date.now();
    onProgress?.({ phase:'model', modelCalls:1 });
    try {
      let stream = this.llm.stream({
        provider: route.provider, model: route.model, ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}), system,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        maxTokens, temperature: 0.2, ...(signal ? {signal} : {}),
      });
      if (typeof stream?.then === 'function') stream = await stream;
      for await (const chunk of stream) {
        if (!chunk) continue;
        if (signal?.aborted) throw signal.reason;
        if (chunk.type === 'usage') usage = chunk.usage;
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
        else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && !text) text = String(chunk.block.text ?? '');
        else if (chunk.type === 'finish') finish = chunk.reason;
        if (text) onProgress?.({ phase:'receiving', outputChars:text.length });
      }
    } catch (error) {
      throw new RoadmapError('LLM_FAILED', this._llmFailureMessage(route, error?.message ?? String(error)));
    }
    const finishKind = typeof finish === 'string' ? finish : finish?.kind;
    if (signal?.aborted || ['aborted','error'].includes(finishKind)) {
      const failure = finish?.failure ?? finish?.error;
      throw new RoadmapError('LLM_FAILED', this._llmFailureMessage(route, (failure?.message || '模型请求已中止或失败') + (failure?.status ? `（HTTP ${failure.status}）` : '')));
    }
    if (!text.trim()) {
      const failure = finish && typeof finish === 'object' ? finish.failure ?? finish.error : null;
      if (failure) throw new RoadmapError('LLM_FAILED', this._llmFailureMessage(route, `${failure.message ?? '模型服务返回错误'}${failure.status ? `（HTTP ${failure.status}）` : ''}`));
      throw new RoadmapError('LLM_BAD_OUTPUT', `AI 没有返回内容（${route.provider}/${route.model}${finish ? ` · ${typeof finish === 'object' ? finish.kind ?? 'finish' : finish}` : ''}），请重试`);
    }
    return { metrics:{ modelCalls:1, elapsedMs:Date.now()-started, inputChars:system.length+prompt.length, outputChars:text.length, usage, tokenBreakdown:describeUsage(usage) }, text: text.trim(), provider: route.provider, model: route.model, ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}), routeSource: route.source };
  }

  async generateAutoPlan(input = {}) {
    const attempt = await this._run(async () => {
      const p = await planningState(this);
      if (p.formal) throw new RoadmapError('CONFLICT','已有正式路线图，不能重新初始化');
      if (p.status === 'generating' || this._control.planning) throw new RoadmapError('CONFLICT','正在规划中或正在取消，请稍后重试');
      if (input.revision !== undefined && input.revision !== p.record?.revision)
        throw new RoadmapError('CONFLICT','草稿版本已过期');
      if (input.planId && input.planId !== p.record?.id) throw new RoadmapError('CONFLICT','草稿已过期');
      const previous = p.goal;
      const title = requireText(input.title ?? previous?.title, '总目标标题', 180);
      const objective = optionalText(input.objective, '总目标说明') ?? previous?.objective ?? '';
      const plan = optionalText(input.plan, '全局方案') ?? previous?.plan ?? '';
      if (!hasRequirement({ objective })) throw new RoadmapError('BAD_REQUEST','请先补充项目需求');
      if (hasRequirement(previous) && (title !== previous.title || objective !== previous.objective || plan !== previous.plan))
        throw new RoadmapError('CONFLICT','规划不能修改项目总目标，请先明确编辑总目标');
      const adjust = optionalText(input.instruction, '调整要求', 8000);
      if (p.status === 'preview' && !adjust) throw new RoadmapError('CONFLICT','已有草稿，请指定草稿调整或先取消');
      if (adjust && (p.status !== 'preview' || input.planId !== p.record.id)) throw new RoadmapError('CONFLICT','调整需要最新草稿 ID');
      const at = nowIso();
      const goal = hasRequirement(previous) ? previous : { ...previous, version:1, title, objective, plan,
        projectId:projectId(this.root), createdAt:previous?.createdAt ?? at, updatedAt:at };
      if (goal !== previous) await this._writeJson(this._file(GOAL_FILE), goal);
      await this._saveMetaFiles();
      const { versions } = await this._ensureIterationUnsafe((await this._loadBranches()).data);
      const base = adjust ? p.record : null;
      const record = { ...fingerprint(this.root, goal, versions), version:1, schemaVersion:3,
        id:shortId('plan'), revision:(p.record?.revision || 0)+1, status:'generating',
        createdAt:at, updatedAt:at, title, objective, plan, ...(base ? { base, instruction:adjust } : {}) };
      await this._writeJson(this._file(AUTO_PLAN_FILE), record);
      this._control.planning = record.id;
      this._control.planningAbort = new AbortController();
      this._control.planningProgress = {phase:'repository', startedAt:at, modelCalls:0, outputChars:0};
      return record;
    });
    const { title, objective, plan, base, instruction, ...meta } = attempt;
    let measured = null;
    try {
      const outline = input.includeRepo === false ? '（用户选择不读取仓库目录）' : await this._repoOutlineUnsafe();
      const system = [
        '你是一个务实、克制的软件架构师，要把用户的自然语言产品目标拆成可独立交付的 Git 开发分支。',
        '只输出一个合法 JSON 对象，不要 Markdown 代码围栏，不要额外解释。',
        '核心原则：先识别产品功能，再决定哪些工作值得独立分支；不要把拓扑画好看当作目的。',
        '一条分支必须能独立开发、独立交给 Agent、独立测试验收、独立合并与回退，并且具备并行价值或存在明显不同的技术方案/风险。不要把每个步骤、每层代码或每个文件都拆成 Git 分支。',
        '一个功能模块可以只有一条分支，也可以有多条独立分支（例如同一功能有多个渠道、适配器或算法，技术风险不同）。moduleName 表示所属功能模块；name 表示这条建议分支的具体交付标题，同一 moduleName 可对应多条分支。',
        '只为当前已经知道的需求提出分支。不要提前创建假设性的修复、优化、重构、额外平台或后续阶段分支；需要的技术前置可以单独成分支，但只有多个后续分支确实共同依赖它、且它可独立验收时才这样做。',
        'dependsOn 只能引用本方案中另一条建议分支的 name（不是整个功能模块名，也不是自己）。它表示“该分支可开始开发前，前置分支必须已验收并合入主干”。只写真实开工依赖；无依赖写 []。不能有循环依赖。',
        '每条分支必须写 rationale：用一句话说明它为什么值得独立存在（独立验收/风险/共享依赖/并行价值）；role 只能为 "prerequisite"（技术前置）或 "feature"（产品功能/渠道/风险分支）。',
        '规划时检查共享文件与接口：共享数据结构可抽成一条必要的前置分支；若两条候选分支会反复修改同一核心文件、冲突严重或无法真正并行，就把它们合成一条分支，而不是为了图好看强行拆开。',
        '每个分支给一个最小可执行的首节点，focus 是首个可验收结果；scope 必须以项目 Git 仓库根目录为基准填写相对路径 glob（如 src/parser/**）。项目位于父工作区的子目录时，不要带入项目目录名；根目录的 index.html 就写 index.html。只有确实在仓库内部的同名子目录才保留该前缀。此规则同样适用于调整、技术契约、验收目标和交付文件路径。',
        'name、moduleName 用 4–10 个中文字符的简短自然名称，彼此可区分；branchName 用整洁 ASCII Git 名，以 feat/ 开头。',
        '分支数量按实际边界决定，通常 1–8 条，不必凑数；简单产品可以只有 1 条或少数几条。',
    'JSON schema: {"summary":"项目现状摘要 1–2 句","modules":[{"name":"建议分支标题","moduleName":"所属功能模块","role":"feature","rationale":"为什么值得独立成分支和为什么这组能并行","summary":"一句话交付物","problem":"要解决的核心问题","plan":"实现方案","contract":"本分支提供给下游的技术契约：共享数据结构/字段、接口签名、目录与挂载方式、使用约定；没有依赖时也要写清实际交付约定。","branchName":"feat/example","dependsOn":["另一条建议分支的 name"],"firstNode":{"title":"首节点标题","goal":"首节点可验收的具体目标","scope":["src/example/**"]}}]}',
      ].join('\n');
      const prompt = [
        `总目标：${title}`, objective ? `需求说明：${objective}` : '', plan ? `全局方案：${plan}` : '',
        base ? '基于以下当前草稿做局部调整，保留未变更要求与分支名。调整优先于旧需求，输出完整 JSON。' + JSON.stringify(base.modules) + '\n调整要求：' + instruction : '',
        '项目 Git 仓库根目录为 .（所有规划路径均以此为基准）', '仓库根相对目录与 package.json 摘要（只读）：', outline.slice(0, 9000),
      ].filter(Boolean).join('\n');
      // High-reasoning DSH defaults spend part of the budget before emitting
      // the JSON answer; keep enough room for both the reasoning and output.
      // High-reasoning defaults may spend most of the budget before emitting
      // JSON. Complex real requirements (for example a full desktop product)
      // need more than 8k tokens of headroom, otherwise the stream ends with
      // max-tokens and no text at all.
      const signal = this._control.planningAbort.signal;
      const response = await this._llmComplete({ system, prompt, maxTokens: 24000, selection: input, purpose: 'planner', signal,
        onProgress: progress => { if (this._control.planning === meta.id) Object.assign(this._control.planningProgress, progress); } });
      measured = {...response.metrics,totalElapsedMs:Date.now()-Date.parse(meta.createdAt)};
      if (signal.aborted) throw new RoadmapError('CONFLICT','规划已取消');
      this._control.planningProgress.phase = 'validation';
      const normalized = validatePlan(extractJsonObject(response.text), base);
      return await this._run(async () => {
        const p = await planningState(this);
        if (p.status !== 'generating' || p.record.id !== meta.id) throw new RoadmapError('CONFLICT','规划已过期，请刷新');
        const record = { ...meta, title, objective, plan, status:'preview', updatedAt:nowIso(),
          summary:normalized.summary, modules:normalized.modules.map(m => ({ ...m, scopeWarnings: scopePrefixWarnings(this.root, m.firstNode.scope) })), model:response.model,
          provider:response.provider, metrics:measured, repoOutline:outline.slice(0,12000) };
        await this._writeJson(this._file(AUTO_PLAN_FILE), record);
        return record;
      });
    } catch (error) {
      await this._run(async () => {
        const p = await planningState(this);
        if (p.record?.id === meta.id && p.record.status === 'generating')
          await this._writeJson(this._file(AUTO_PLAN_FILE), { ...(base || attempt), status:base ? 'preview' : 'failed', error:error.message, ...(measured ? {lastAttemptMetrics:measured,...(!base ? {metrics:measured}: {})} : {}) });
      });
      throw error;
    } finally {
      if (this._control.planning === meta.id) {
        delete this._control.planning;
        delete this._control.planningAbort;
        delete this._control.planningProgress;
      }
    }
  }

  async confirmAutoPlan(input = {}) {
    const queued = await this._run(async () => {
      const p = await planningState(this);
      if (p.formal || p.status !== 'preview' || !input.planId || input.planId !== p.record.id ||
          (input.revision !== undefined && input.revision !== p.record.revision))
        throw new RoadmapError('CONFLICT','方案已过期、已取消或已有正式路线图，不能重复确认');
      const queued = { ...p.record, ...validatePlan({summary:p.record.summary, modules:input.modules ?? p.record.modules},p.record) };
      const scopeWarnings = queued.modules.flatMap(m => scopePrefixWarnings(this.root, m.firstNode.scope));
      if (scopeWarnings.length && input.confirmScopePrefix !== true)
        throw new RoadmapError('CONFIRM_REQUIRED', `请核对仓库根相对路径，修改或明确确认同名目录：${scopeWarnings.map(item => item.reason).join('；')}`);
      const { stage, files } = stagePlan(this);
      stage.stagingInitialPlan = true;
      const created = [];
      // Several proposed branches may belong to one product module. Reuse one
      // module record per moduleName and attach every independent branch to it.
      const savedModules = new Map();
      for (const module of queued.modules) {
        const moduleKey = module.moduleName || module.name;
        let saved = savedModules.get(moduleKey);
        if (!saved) {
          saved = await stage.saveModule({
            name: moduleKey, description: module.summary || module.problem || '', plan: module.plan, branchIds: [],
          });
          savedModules.set(moduleKey, saved);
        }
        const branchGoal = [
          module.summary || module.problem || module.name,
          module.problem && module.problem !== module.summary ? `核心问题：${module.problem}` : '',
          module.plan ? `实现方案：${module.plan}` : '',
        ].filter(Boolean).join('\n');
        const branch = await stage.createBranch({
          title: module.name, goal: branchGoal, plan: module.plan, summary: '', nextTarget: module.firstNode.title,
          branchRole: module.role, branchRationale: module.rationale, contract: module.contract,
          moduleId: saved.id, gitBranchName: module.branchName,
        });
        const node = await stage.addNode({
          branchId: branch.id, title: module.firstNode.title, goal: module.firstNode.goal, scope: module.firstNode.scope,
        });
        created.push({ moduleId: saved.id, branchId: branch.id, nodeId: node.id, branchName: branch.gitBranch, title: branch.title });
      }
      const {data} = await stage._loadBranches();
      linkPlanDependencies(queued.modules, data.branches);
      data.projectId = queued.projectId;
      data.initialPlanId = queued.id;
      await stage._writeJson(this._file(BRANCHES_FILE), data);
      const modules = (await stage._loadModules()).modules;
      await stage._writeJson(this._file(GOAL_FILE), {...p.goal, projectId:queued.projectId,
        initialPlanId:queued.id, modules, updatedAt:nowIso()});
      queued.status = 'confirmed';
      queued.confirmedAt = queued.updatedAt = nowIso();
      queued.result = { branches:created, dispatches:[] };
      await stage._writeJson(this._file(AUTO_PLAN_FILE),queued);
      await recordBatch(this,stage,{id:queued.id,kind:'initial',summary:queued.summary || queued.title,
        rows:queued.modules.map((m,i)=>({type:'create',branchId:created[i].branchId,title:m.name,gitBranch:m.branchName,
          module:m.moduleName,branchGoal:m.summary,contract:m.contract,nodeId:created[i].nodeId,node:m.firstNode,reason:m.rationale,added:m.dependsOn}))});
      await commitPlan(this,files);
      return queued;
    });
    const {branches:created,dispatches} = queued.result;
    if (input.dispatch === true) {
        for (const item of created) {
          const planningModule = queued.modules.find((module) => module.name === item.title);
          if (planningModule?.dependsOn?.length) {
            dispatches.push({ ok: false, deferred: true, ...item, reason: `等待前置分支：${planningModule.dependsOn.join('、')}` });
            continue;
          }
          try {
            const run = await this.dispatchNode({
              branchId: item.branchId, nodeId: item.nodeId, parent: input.parent,
              model: input.model, provider: input.provider, reasoningEffort: input.reasoningEffort,
            });
            dispatches.push({ ok: true, ...item, runId: run.runId });
          } catch (error) {
            dispatches.push({ ok: false, ...item, error: error?.message ?? String(error) });
          }
        }
      await this._run(async () => {
        const record = await this._readJson(this._file(AUTO_PLAN_FILE));
        if (record?.id === queued.id && record.status === 'confirmed')
          await this._writeJson(this._file(AUTO_PLAN_FILE),queued);
      });
    }
    return queued;
  }

  async cancelAutoPlan(input = {}) {
    return this._run(async () => {
      const {record} = await planningState(this);
      if (!record || !['preview','applying','generating','failed'].includes(record.status)) return { ok: true, status: record?.status ?? 'none' };
      if (!input.planId || input.planId !== record.id) throw new RoadmapError('CONFLICT', '方案预览已更新，请刷新后再试');
      if (record.id === this._control.planning) this._control.planningAbort?.abort(new Error('规划已取消'));
      record.status = 'cancelled';
      record.cancelledAt = nowIso();
      record.updatedAt = nowIso();
      await this._writeJson(this._file(AUTO_PLAN_FILE), record);
      return { ok: true, status: 'cancelled' };
    });
  }

  /** Explicit user-triggered, one-shot LLM summary. Never called automatically. */
  async refreshBranchSummary(input = {}) {
    return this._run(async () => {
      const goal = await this._loadGoal();
      if (!goal) throw new RoadmapError('NOT_READY', '请先设置总目标');
      const { data } = await this._loadBranches();
      const branch = this._requireBranch(data, input.branchId);
      const node = input.nodeId ? this._requireNode(branch, input.nodeId)
        : ([...branch.nodes].reverse().find((item) => item.audit) ?? [...branch.nodes].reverse().find((item) => item.run) ?? branch.nodes[0]);
      if (!node) throw new RoadmapError('NOT_READY', '这个分支还没有可总结的节点');
      const reporter = await this._reporterUnsafe({
        goal, branch, node, runId: node.run?.runId ?? null, parent: input.parent ?? null,
        output: node.run?.output ?? '', audit: node.audit ?? { status: 'unknown', anomalies: [] },
      });
      if (!reporter) throw new RoadmapError('LLM_ERROR', 'AI 摘要暂时不可用，请检查宿主模型或稍后重试');
      return { branchId: branch.id, nodeId: node.id, reporter };
    });
  }

  async _reporterUnsafe({ goal, branch, node, runId, parent, output, audit }) {
    if (!this.llm?.stream) return null;
    let changes = { files: [], total: { files: 0, additions: 0, deletions: 0 } };
    if (node.startSha) { try { changes = await changesSince(branch.worktreePath, node.startSha); } catch { /* keep empty */ } }
    const stat = changes.files.length
      ? changes.files.slice(0, 30).map((f) => `${f.status} ${f.path} +${f.additions ?? 0} -${f.deletions ?? 0}`).join('\n')
      : '（无已改动文件）';
    const system = '你是路线图中不保存对话历史的无状态进度报告器。你只根据本次传入的上下文写简洁、真实、可执行的中文汇报。只输出 JSON：{"summary":"一句话总结目前做到哪了，不夸大", "nextPrompt":"为该分支下一轮开发拟定好的精准提示词", "status":"完成度更新以及是否有红点或风险；没有风险也要明确写无风险"}。不要输出 Markdown 围栏或额外解释。';
    const prompt = [
      `总目标：${goal.title}${goal.objective ? ` — ${goal.objective}` : ''}`,
      `分支目标：${branch.title} — ${branch.goal}`,
      `当前节点：${node.title} — ${node.goal}`,
      `节点状态：${node.status}；审计：${audit?.status ?? 'unknown'}${audit?.anomalies?.length ? `；异常：${auditBoundaryReasons({ ...node, audit }).join('；')}` : ''}`,
      `已改动文件（git diff --stat）：\n${stat}`,
      `执行 Agent 本轮输出（截断）：\n${truncate(output || '（无输出）', 3500)}`,
    ].join('\n');
    try {
      const response = await this._llmComplete({ system, prompt, maxTokens: 3000, purpose: 'reporter' });
      const parsed = extractJsonObject(response.text);
      const scopeWarning = hasScopeAuditWarning(audit);
      const scopeReasons = scopeWarning ? auditBoundaryReasons({ ...node, audit }) : [];
      const summary = scopeWarning ? scopeReasons.join('；') : truncate(requireText(parsed.summary, 'AI 摘要', 1600), 1200);
      const nextPrompt = scopeWarning ? scopeReasons.at(-1) : truncate(requireText(parsed.nextPrompt ?? parsed.next_prompt, '下一步提示词', 8000), 6000);
      const fallbackStatus = audit?.status === 'warning'
        ? `审计发现 ${audit.anomalies?.length ?? 0} 处偏离，存在红点风险`
        : `完成度更新：当前节点${node.status === 'done' ? '已完成' : node.status === 'review' ? '已完成并待验收' : '进行中'}；无红点、无已知阻塞`;
      const status = scopeWarning ? fallbackStatus : truncate(optionalText(parsed.status, '状态更新', 1200) || fallbackStatus, 500);
      const at = nowIso();
      branch.summary = summary;
      branch.nextTarget = nextPrompt.replace(/\s+/g, ' ').slice(0, 320);
      branch.reporter = { at, nodeId: node.id, runId, summary, status, nextPrompt, model: response.model, provider: response.provider, routeSource: response.routeSource };
      branch.updatedAt = at;
      // The reporter is a separate one-shot LLM call outside _auditUnsafe;
      // persist its branch summary and draft pointer before syncing the chat.
      const { data: latest } = await this._loadBranches();
      const savedBranch = latest.branches.find((item) => item.id === branch.id);
      if (savedBranch) {
        Object.assign(savedBranch, {
          summary: branch.summary,
          nextTarget: branch.nextTarget,
          reporter: branch.reporter,
          updatedAt: branch.updatedAt,
        });
        await this._writeJson(this._file(BRANCHES_FILE), latest);
      }
      const session = await this._loadSession(branch.id);
      session.draft = { id: shortId('draft'), text: nextPrompt, summary, status, at, source: 'reporter', nodeId: node.id, runId, model: response.model, provider: response.provider };
      session.events.push({
        id: shortId('e'), at, sessionId: session.activeSessionId, type: 'reporter', title: 'AI 自动进度摘要',
        text: `${summary}\n\n建议下一步提示词：\n${nextPrompt}`, nodeId: node.id, runId, collapsed: true,
        reporter: { summary, status, nextPrompt },
        meta: { model: response.model, provider: response.provider, routeSource: response.routeSource }, role: 'assistant', model: response.model,
      });
      await this._writeJson(this._branchFile(branch.id), session);
      const branchNumber = String(latest.branches.findIndex((item) => item.id === branch.id) + 1).padStart(2, '0');
      const branchNodes = branch.nodes || [];
      const branchProgress = evaluateAcceptance(branch, await this._localFactsUnsafe(branch, null)).estimatedProgress;
      const syncSummary = `[AI 路线图同步] ${branchNumber} · ${branch.title} (${branch.gitBranch}) · 预估 ${branchProgress}% | 当前进度：${summary} | 状态/风险：${status} | 建议下一步提示词：${nextPrompt.slice(0, 500)}${nextPrompt.length > 500 ? '…' : ''}`;
      // The reporter is user-triggered and may spend a model call; it must not
      // masquerade as a new user message and cause a second inference turn.
      const mainSynced = false;
      await this._appendEvent(branch.id, {
        id: shortId('e'), type: 'reporter_synced', title: 'AI 进度摘要已写入分支会话（不触发主对话模型）',
        text: syncSummary, nodeId: node.id, runId, collapsed: true, meta: { mainSynced, model: response.model },
      });
      return branch.reporter;
    } catch (error) {
      this.logger?.warn?.('[ai-roadmap] reporter failed:', error?.message ?? error);
      try {
        await this._appendEvent(branch.id, {
          type: 'reporter_error', title: 'AI 自动摘要暂不可用', text: error?.message ?? String(error),
          nodeId: node.id, runId, collapsed: true,
        });
      } catch { /* reporting must never break the run flow */ }
      return null;
    }
  }

  async _resolveTarget(data, branch) {
    if (branch.parentId) {
      const parent = this._requireBranch(data, branch.parentId);
      await this._assertWorktree(parent);
      return { kind: 'branch', branchId: parent.id, label: `分支「${parent.title}」`, branch: parent, gitBranch: parent.gitBranch, worktreePath: parent.worktreePath };
    }
    const defaultBranch = await getDefaultBranch(this.root);
    const ref = await this._branchRefName(defaultBranch);
    return { kind: 'main', branchId: null, label: `主线 ${ref}`, branch: null, gitBranch: ref, worktreePath: this.root };
  }

  _recommendMerge({ status, files, warnings, branch, target, noChanges }) {
    if (status === 'blocked') return `暂不能合并：${warnings.join('；') || '前置条件未满足'}。请先处理后再预览。`;
    if (status === 'conflict') {
      return `存在冲突，先不要直接合并。建议在分支「${branch.title}」的 worktree 中对照目标处理这些文件：${files.join('、') || '（文件列表见合并报告）'}。优先保留满足节点目标的改动，再跑测试并重新点击“合并预览”；确认无冲突后再合并到${target.label}。`;
    }
    if (noChanges) return `确认后将记录交付并沿用${target.label} 的现有提交，不会创建空提交。`;
    return `可以合并。确认后会把分支「${branch.title}」的全部改动以 Squash 方式合入${target.label}，并在目标分支生成一个合并提交；建议合并前跑一次相关测试。`;
  }

  async previewMerge(input = {}) {
    return this._run(async () => {
      const { data } = await this._loadBranches();
      const branch = this._requireBranch(data, input.branchId);
      if (branch.status === 'merged') throw new RoadmapError('BAD_REQUEST', '该分支已经合并');
      await this._assertWorktree(branch);
      const target = await this._resolveTarget(data, branch);
      if (!(await refExists(target.worktreePath, target.gitBranch))) throw new RoadmapError('NOT_READY', `目标分支不存在：${target.gitBranch}`);
      const sourceSha = await text(this.root, ['rev-parse', `refs/heads/${branch.gitBranch}`]);
      const targetSha = await text(this.root, ['rev-parse', `refs/heads/${target.gitBranch}`]);
      const base = await mergeBase(this.root, targetSha, sourceSha);
      let changed = { files: [], total: { files: 0, additions: 0, deletions: 0 } };
      if (base) changed = await (async () => {
        // changesSince reads the target working tree, not the source commit; use
        // explicit two-commit diffs below for a reliable branch delta.
        const num = await git(this.root, ['diff', '--numstat', '--no-renames', '-z', base, sourceSha]);
        const stats = new Map();
        for (const record of num.stdout.split('\0').filter(Boolean)) {
          const first = record.indexOf('\t'); const second = record.indexOf('\t', first + 1);
          if (first < 0 || second < 0) continue;
          const a = record.slice(0, first); const d = record.slice(first + 1, second); const file = record.slice(second + 1);
          stats.set(file, { additions: a === '-' ? 0 : Number(a), deletions: d === '-' ? 0 : Number(d) });
        }
        const statuses = await git(this.root, ['diff', '--name-status', '--no-renames', '-z', base, sourceSha]);
        const tokens = statuses.stdout.split('\0').filter(Boolean); const files = [];
        for (let i = 0; i + 1 < tokens.length; i += 2) {
          const stat = stats.get(tokens[i + 1]) ?? { additions: 0, deletions: 0 };
          files.push({ path: tokens[i + 1], status: tokens[i][0], ...stat });
        }
        files.sort((a, b) => a.path.localeCompare(b.path));
        return { files, total: { files: files.length, additions: files.reduce((s, f) => s + f.additions, 0), deletions: files.reduce((s, f) => s + f.deletions, 0) } };
      })();
      else changed = { files: [], total: { files: 0, additions: 0, deletions: 0 } };
      const warnings = [];
      const local = await this._localFactsUnsafe(branch, null);
      const acceptance = evaluateAcceptance({ ...branch, merge: null }, local);
      if (!explicitApproval(branch, local)) warnings.push('缺少当前提交的用户验收记录，请先人工验收');
      if (acceptance.status !== 'mergeable') warnings.push(`验收证据不足（${acceptance.label}）：${acceptance.reasons.join('；') || '需要完成节点验收'}`);
      const notDone = branch.nodes.filter((node) => node.status !== 'done');
      if (notDone.length) warnings.push(`尚有 ${notDone.length} 个节点未验收完成（${notDone.map((node) => `${node.id} ${node.status}`).join('、')}）`);
      if (branch.alert) warnings.push('分支当前有审计红点，请先处理或强制验收');
      const filesDirty = await hasTrackedChanges(target.worktreePath);
      if (filesDirty) warnings.push(`${target.label} 有未提交的已跟踪改动，合并前请先清理目标工作区`);
      if (await currentBranch(target.worktreePath) !== target.gitBranch) warnings.push('目标工作目录已切换分支，请先恢复目标分支');
      if (!base) warnings.push('两个分支没有有效的合并基线');
      const targetState = filesDirty ? null : await workingState(target.worktreePath, projectId(this.root));
      let preview;
      try { preview = await mergeTreePreview(this.root, targetSha, sourceSha); }
      catch (error) { throw new RoadmapError('GIT_FAILED', `无法检查合并冲突：${error.message}`); }
      const outcome = preview.clean ? await mergeOutcome(this.root, targetSha, sourceSha, preview.tree) : null;
      const noChanges = outcome === 'unchanged';
      if (outcome === 'target_differs')
        warnings.push('合并不会改变目标分支，但目标代码与验收版本不同。请先同步目标分支并重新验收。');
      const conflictFiles = preview.clean ? [] : preview.files;
      const status = !preview.clean ? 'conflict' : warnings.length ? 'blocked' : 'ready';
      const id = shortId('m');
      const at = nowIso();
      const request = {
        id, status, sourceSha, targetSha, targetBranch: target.gitBranch, targetBranchId: target.branchId ?? null,
        targetLabel: target.label, files: conflictFiles, warnings, changed, requestedAt: at, acceptance: acceptance.status,
        tree: preview.tree, noChanges, fingerprint: mergeFingerprint(branch, targetState),
      };
      request.summary = noChanges
        ? `分支「${branch.title}」与${target.label} 的文件内容一致，目标提交为 ${targetSha.slice(0, 8)}。`
        : `将分支「${branch.title}」合入${target.label}：涉及 ${changed.total.files} 个文件，+${changed.total.additions} / -${changed.total.deletions} 行；${conflictFiles.length ? `检测到 ${conflictFiles.length} 个冲突文件` : warnings.length ? '存在前置阻塞' : '未检测到冲突'}。`;
      request.recommendation = this._recommendMerge({ status, files: conflictFiles, warnings, branch, target, noChanges });
      branch.merge = request;
      branch.updatedAt = at;
      await this._writeJson(this._file(BRANCHES_FILE), data);
      await this._appendEvent(branch.id, {
        type: status === 'conflict' ? 'merge_conflict' : 'merge_preview', title: '合并预览 · 等待用户确认',
        text: `${request.summary}\n\n合并建议：${request.recommendation}`, meta: { requestId: id, status, files: conflictFiles },
      });
      return request;
    });
  }

  async confirmMerge(input = {}) {
    return this._run(async () => {
      const { data } = await this._loadBranches();
      const branch = this._requireBranch(data, input.branchId);
      const request = branch.merge;
      if (!request) throw new RoadmapError('NOT_READY', '请先生成合并预览');
      if (!input.requestId || input.requestId !== request.id) throw new RoadmapError('CONFLICT', '合并预览已过期，请重新预览');
      if (request.status === 'merged') throw new RoadmapError('BAD_REQUEST', '该分支已经合并');
      if (request.status === 'conflict') throw new RoadmapError('CONFLICT', '存在合并冲突，按默认策略不会自动合并。请先处理冲突后重新预览。', { files: request.files, recommendation: request.recommendation });
      await this._assertWorktree(branch);
      if (request.status !== 'ready') throw new RoadmapError('NOT_READY', `当前合并预览不可确认：${request.recommendation}`);
      const target = await this._resolveTarget(data, branch);
      if ((await text(this.root, ['rev-parse', `refs/heads/${target.gitBranch}`])) !== request.targetSha) {
        throw new RoadmapError('CONFLICT', '目标分支在上次预览后发生了变化，请重新预览');
      }
      if (await hasTrackedChanges(target.worktreePath)) throw new RoadmapError('CONFLICT', '目标工作区有未提交的已跟踪改动，请先清理后重新预览');
      const sourceSha = await text(this.root, ['rev-parse', `refs/heads/${branch.gitBranch}`]);
      if (sourceSha !== request.sourceSha) throw new RoadmapError('CONFLICT', '源分支在预览后发生了变化，请重新预览');
      const local = await this._localFactsUnsafe(branch, null);
      const targetState = await workingState(target.worktreePath, projectId(this.root));
      if (target.gitBranch !== request.targetBranch || target.branchId !== request.targetBranchId ||
          targetState.headSha !== request.targetSha || local.headSha !== sourceSha ||
          !explicitApproval(branch, local) || evaluateAcceptance(branch, local).status !== 'mergeable' ||
          request.fingerprint !== mergeFingerprint(branch, targetState) ||
          (await statusEntries(branch.worktreePath)).length || await currentBranch(target.worktreePath) !== target.gitBranch)
        throw new RoadmapError('CONFLICT', '预览后验收证据或工作区已变化，请重新检查');
      const preview = await mergeTreePreview(this.root, request.targetSha, sourceSha);
      if (!preview.clean || !preview.tree || request.tree !== preview.tree)
        throw new RoadmapError('CONFLICT', '合并现场已变化或出现冲突，请重新预览');
      const outcome = await mergeOutcome(this.root, request.targetSha, sourceSha, preview.tree);
      const noChanges = outcome === 'unchanged';
      if (outcome === 'target_differs' || noChanges !== (request.noChanges === true))
        throw new RoadmapError('CONFLICT', '合并方式与预览不一致，请重新预览');
      if (!noChanges) {
        const merged = await git(target.worktreePath, ['merge', '--squash', '--no-overwrite-ignore', '--no-edit', sourceSha]);
        if (!merged.ok) {
          if (merged.code === 1 && (await statusEntries(target.worktreePath)).some((entry) => ['UU', 'AA', 'DU', 'UD', 'AU', 'UA', 'DD'].includes(`${entry.x}${entry.y}`))) {
            const files = (await statusEntries(target.worktreePath)).filter((entry) => ['UU', 'AA', 'DU', 'UD', 'AU', 'UA', 'DD'].includes(`${entry.x}${entry.y}`)).map((entry) => entry.path);
            request.status = 'conflict'; request.files = files;
            request.recommendation = this._recommendMerge({ status: 'conflict', files, warnings: [], branch, target });
            await this._writeJson(this._file(BRANCHES_FILE), data);
            await this._appendEvent(branch.id, { type: 'merge_conflict', title: '确认合并时发现新冲突', text: `${request.recommendation}`, meta: { requestId: request.id, files } });
            throw new RoadmapError('CONFLICT', `合并出现冲突，已停止并保留待处理状态：${files.join('、') || merged.stderr}`, { files, recommendation: request.recommendation });
          }
          throw new RoadmapError('GIT_FAILED', `合并命令失败：${(merged.stderr || merged.stdout || '').trim().slice(0, 1200)}`);
        }
        if (await text(target.worktreePath, ['write-tree']) !== request.tree ||
            await headSha(target.worktreePath) !== request.targetSha || await currentBranch(target.worktreePath) !== target.gitBranch)
          throw new RoadmapError('CONFLICT', '提交前目标分支或暂存区已变化，现场已保留，请核对后重新预览');
        const commit = await git(target.worktreePath, ['commit', '--no-verify', '-m', `merge(roadmap): ${branch.title}`, '-m', request.summary]);
        if (!commit.ok) {
          // Preserve the index for manual recovery.
          throw new RoadmapError('GIT_FAILED', `合并提交失败：${(commit.stderr || commit.stdout || '').trim().slice(0, 1200)}`);
        }
      }
      const sha = await headSha(target.worktreePath);
      if (noChanges && (sha !== request.targetSha || await currentBranch(target.worktreePath) !== target.gitBranch ||
          await hasTrackedChanges(target.worktreePath)))
        throw new RoadmapError('CONFLICT', '目标分支在确认时发生了变化，请重新预览');
      const at = nowIso();
      request.status = 'merged'; request.mergedAt = at; request.mergedSha = sha; request.targetBranch = target.gitBranch;
      branch.merge = request;
      branch.status = 'merged'; branch.mergedAt = at; branch.mergedSha = sha;
      const approval = branch.evidence?.manual;
      const deliveredReport = (branch.stageReports ?? []).find(item =>
        item.branchId === branch.id && item.nodeId === approval?.nodeId && item.runId === approval?.runId &&
        ['verified', 'unconfirmed'].includes(item.manualAcceptance?.status) && item.manualAcceptance.approvedSha === sourceSha);
      if (deliveredReport) deliveredReport.deliveryResult = {
        status: 'delivered', projectId: projectId(this.root), branchId: branch.id,
        nodeId: approval.nodeId, runId: approval.runId, reportId: deliveredReport.id,
        sourceSha, mergedSha: sha, noChanges, targetBranch: target.gitBranch, requestId: request.id, at,
      };
      branch.alert = false; branch.alertMessage = '';
      branch.updatedAt = at;
      await this._writeJson(this._file(BRANCHES_FILE), data);
      await this._appendEvent(branch.id, {
        type: 'merged', title: noChanges ? `已确认无改动交付 · ${sha.slice(0, 8)}` : `已 Squash 合并 · ${sha.slice(0, 8)}`,
        text: noChanges ? `用户已确认交付，沿用${target.label} 的现有提交 ${sha.slice(0, 8)}。`
          : `用户已确认合并。分支「${branch.title}」已 Squash 合入${target.label}，目标分支生成合并提交 ${sha.slice(0, 8)}。${request.summary}`,
        meta: { requestId: request.id, sha, noChanges, targetBranch: target.gitBranch },
      });
      const unlockedBranchIds = data.branches.filter((item) => !this._isMaterialized(item)
        && (item.dependsOnBranchIds ?? []).includes(branch.id)
        && formatDependencyBlockers(data, item).length === 0).map((item) => item.id);
      return { branchId: branch.id, mergedSha: sha, targetBranch: target.gitBranch, targetBranchId: target.branchId, request, unlockedBranchIds };
    });
  }

  async getDiff(input = {}) {
    return this._run(async () => {
      const { data } = await this._loadBranches();
      const branch = this._requireBranch(data, input.branchId);
      const node = this._requireNode(branch, input.nodeId) ?? [...branch.nodes].reverse().find((item) => item.startSha);
      if (!node) return { branchId: branch.id, nodeId: null, diff: '', truncated: false };
      await this._assertWorktree(branch);
      const base = node.startSha || branch.baseSha;
      return { branchId:branch.id, nodeId:node.id, ...await safeBranchDiff(this,branch,base) };
    });
  }
}
