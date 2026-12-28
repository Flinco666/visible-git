import path from 'node:path';
import { RoadmapError } from './errors.js';
import { hasRequirement } from './requirements.js';
import { realpath, stat, lstat } from 'node:fs/promises';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { access, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';

export function normalizeRoot(root) {
  const absolute = path.resolve(String(root || ''));
  return absolute === path.parse(absolute).root ? absolute : absolute.replace(/[\\/]+$/, '');
}

async function exists(target) {
  try { await access(target); return true; } catch { return false; }
}

const initializing = globalThis[Symbol.for('dsh.ai-roadmap.initializing')] ??= new Set();

export async function checkProject(root, id) {
  if (typeof root !== 'string' || !root || !path.isAbsolute(root) || (id && id !== projectId(root) && id !== root))
    throw new RoadmapError('CONFLICT','项目 ID 或绝对路径不匹配');
  const key = normalizeRoot(root);
  const actual = await realpath(key).catch(error => { if (error.code === 'ENOENT') throw new RoadmapError('NOT_FOUND','项目目录不存在'); throw error; });
  if (path.relative(key, actual) || !(await stat(key)).isDirectory())
    throw new RoadmapError('CONFLICT','请选择项目的真实目录');
  const dir = path.join(key,'.ai-roadmap');
  await checkLocalPath(key, dir, {directory:true});
  const metadata = {};
  for (const file of ['workspace.json','goal.json','branches.json']) {
    let data;
    await checkLocalPath(key, path.join(dir,file));
    try { data = JSON.parse(await readFile(path.join(dir,file),'utf8')); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if ((data.projectId && !storedIdMatches(key,data.projectId,data.workspaceRoot || metadata.workspace?.workspaceRoot)) || (data.workspaceRoot && path.relative(key,data.workspaceRoot)))
      throw new RoadmapError('CONFLICT','项目元数据与所选目录不符');
    metadata[file.slice(0,-5)] = data;
  }
  return metadata;
}

// Check all existing path components, including junctions and hardlinked files.
export async function checkLocalPath(root, file, {directory = false} = {}) {
  const relative = path.relative(root, file);
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep))
    throw new RoadmapError('CONFLICT','路径超出项目目录');
  let current = root;
  const parts = relative.split(path.sep).filter(Boolean);
  for (const [i, part] of parts.entries()) {
    current = path.join(current, part);
    let info;
    try { info = await lstat(current); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    const isDir = i < parts.length - 1 || directory;
    if (info.isSymbolicLink() || (isDir ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) || path.relative(current, await realpath(current)))
      throw new RoadmapError('CONFLICT','项目数据路径不安全');
  }
}

const hashRoot = value => 'proj-' + createHash('sha256').update(value).digest('hex').slice(0,10);
function projectId(root) {
  const key = normalizeRoot(root);
  return hashRoot(process.platform === 'win32' ? key.toLowerCase() : key);
}
// Older POSIX installations folded case. Accept that ID only in persisted
// metadata with an exact root. Never accept it as a wire ID for file reads.
export function storedIdMatches(root, id, recordedRoot) {
  return id === projectId(root) || (process.platform !== 'win32' && recordedRoot === normalizeRoot(root)
    && id === hashRoot(recordedRoot.toLowerCase()));
}

/**
 * Host-side routing only. Roadmap data stays in each project's own
 * .ai-roadmap directory; this class never owns branches, goals or Git state.
 */
export class ProjectRegistry {
  constructor({ ctx, config = {}, getService, makeService, logger = console }) {
    this.ctx = ctx;
    this.config = config;
    this.getService = getService;
    this.makeService = makeService;
    this.logger = logger;
    this.services = new Map();
    this.bindings = new Map();
    this.workspaceBindings = new Map();
    this.pendingConflicts = new Map();
    this.selectedRoot = null;
    this.fallbackRoot = null;
    this._nestedCache = { at: 0, roots: [] };
  }

  _projectIndexFile() {
    return this.config.registryFile || process.env.AI_ROADMAP_REGISTRY_FILE
      || path.join(os.homedir(), '.dsh', 'ai-roadmap-project-roots.json');
  }

  async _indexedRoots() {
    try {
      const rows = JSON.parse(await readFile(this._projectIndexFile(), 'utf8'));
      return Array.isArray(rows) ? rows.filter((root) => typeof root === 'string' && path.isAbsolute(root)) : [];
    } catch { return []; }
  }

  // A bound project can be anywhere (including a temporary directory outside
  // every registered workspace). Remember its path across host restarts; the
  // index contains only root paths, never roadmap data or conversation content.
  async _rememberRoot(root) {
    if (!root) return;
    const key = normalizeRoot(root);
    const current = await this._indexedRoots();
    if (current.includes(key)) return;
    const file = this._projectIndexFile();
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify([...current, key], null, 2)}\n`, 'utf8');
  }

  get(root) {
    if (!root) return null;
    const key = normalizeRoot(root);
    let service = this.services.get(key);
    if (!service) {
      service = this.makeService(key);
      this.services.set(key, service);
    }
    return service;
  }

  setDefault(root) {
    if (!root) return;
    const key = normalizeRoot(root);
    if (!this.fallbackRoot) this.fallbackRoot = key;
    if (!this.selectedRoot) this.selectedRoot = key;
  }

  setSelected(root) {
    this.selectedRoot = normalizeRoot(root);
    this.fallbackRoot = this.selectedRoot;
  }

  async _workspaceEntries() {
    let list = [];
    try { list = this.getService('workspaceRegistry')?.list?.() ?? []; } catch { /* optional service */ }
    const entries = [];
    for (const ws of list) {
      try {
        const root = normalizeRoot(ws.path);
        entries.push({ id: String(ws.id), title: ws.title || path.basename(root), root });
      } catch { /* ignore malformed workspace */ }
    }
    return entries;
  }

  async workspaceForSession(sessionId) {
    if (!sessionId) return null;
    const reg = this.getService('workspaceRegistry');
    for (const ws of (reg?.list?.() ?? [])) {
      try {
        if ((ws.sessionIds ?? []).some((id) => String(id) === String(sessionId))) {
          return { id: String(ws.id), title: ws.title || path.basename(ws.path), path: normalizeRoot(ws.path), root: normalizeRoot(ws.path), cwd: normalizeRoot(ws.path) };
        }
        const found = (ws.getSessionHeaders?.() ?? []).find((header) => String(header.id ?? header.sessionId) === String(sessionId));
        if (found) {
          const root = normalizeRoot(ws.path);
          return { id: String(ws.id), title: ws.title || path.basename(root), path: root, root, cwd: found.cwd || root };
        }
      } catch { /* ignore one broken workspace */ }
    }
    return null;
  }

  async findRoadmapRoot(start) {
    let current = normalizeRoot(start);
    for (;;) {
      if (await exists(path.join(current, '.ai-roadmap'))) return current;
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }

  // A roadmap project may live below a workspace (e.g. examples/<demo>).
  // Discover those real .ai-roadmap directories shallowly; discard the rest.
  async _nestedRoadmapRoots() {
    if (Date.now() - this._nestedCache.at < 15000) return this._nestedCache.roots;
    const found = new Set();
    const skip = new Set(['node_modules', '.git', '.ai-roadmap', '.test-tmp', 'dist', 'build', 'coverage', 'docs', 'assets', 'worktrees', '.next', '.venv', '__pycache__', 'target']);
    const walk = async (dir, depth) => {
      let entries = [];
      try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || skip.has(entry.name)) continue;
        const child = path.join(dir, entry.name);
        if (await exists(path.join(child, '.ai-roadmap', 'goal.json'))) found.add(normalizeRoot(child));
        if (depth > 0) await walk(child, depth - 1);
      }
    };
    for (const ws of await this._workspaceEntries()) await walk(ws.root, 2);
    this._nestedCache = { at: Date.now(), roots: [...found] };
    return this._nestedCache.roots;
  }

  async _knownRoots(extra = []) {
    const roots = new Set();
    for (const item of [...(await this._workspaceEntries()).map((w) => w.root), ...(await this._nestedRoadmapRoots()), ...(await this._indexedRoots()), this.config.root, process.env.AI_ROADMAP_ROOT, this.selectedRoot, this.fallbackRoot, ...extra]) {
      if (item) roots.add(normalizeRoot(item));
    }
    return [...roots];
  }

  async requireKnownRoot(root, id) {
    await checkProject(root, id);
    const key = normalizeRoot(root);
    if (!(await this._knownRoots()).some(candidate => !path.relative(candidate, key)))
      throw new RoadmapError('NOT_FOUND','项目尚未注册，请先在路线图中初始化或选择已注册项目');
    return key;
  }

  async _readBinding(sessionId) {
    if (!sessionId) return null;
    if (this.bindings.has(sessionId)) return this.bindings.get(sessionId);
    let best = null;
    for (const root of await this._knownRoots()) {
      const file = path.join(root, '.ai-roadmap', 'workspace.json');
      try {
        await checkLocalPath(root, file);
        const data = JSON.parse(await readFile(file, 'utf8'));
        const hit = data?.sessions?.[sessionId];
        if (hit?.workspaceRoot) {
          const bound = normalizeRoot(hit.workspaceRoot);
          if (path.relative(root,bound) || (hit.projectId && !storedIdMatches(root,hit.projectId,bound))) continue;
          const at = Date.parse(hit.boundAt || '') || 0;
          // Older builds could leave the same sessionId in two workspace
          // files. Never turn the first directory we happen to scan into the
          // winner: the latest explicit association is authoritative. This is
          // read-only; stale files are cleaned only on the next explicit bind.
          if (!best || at > best.at) best = { root: bound, at };
        }
      } catch { /* project has no binding file */ }
    }
    // An explicit mutation may have completed while this disk scan was
    // pending. Its cached result (including an explicit null) takes priority.
    if (this.bindings.has(sessionId)) return this.bindings.get(sessionId);
    if (best) this.bindings.set(sessionId, best.root);
    return best?.root || null;
  }

  async bindSession(sessionId, root, info = {}) {
    if (!sessionId) return;
    await checkProject(root);
    const next = normalizeRoot(root);
    await this._rememberRoot(next);
    const candidates = new Set(await this._knownRoots([next]));
    const cached = this.bindings.get(sessionId);
    const discovered = await this._readBinding(sessionId);
    if (cached) candidates.add(cached);
    if (discovered) candidates.add(discovered);
    // The in-memory cache is empty after a host reload. Inspect all known
    // project files so moving a conversation cannot leave an orphan binding
    // that would later make the ProjectPill show the previous project.
    for (const previous of candidates) {
      if (previous === next) continue;
      try {
        const f = path.join(previous, '.ai-roadmap', 'workspace.json');
        await checkLocalPath(previous, f);
        const d = JSON.parse(await readFile(f, 'utf8'));
        let changed = false;
        if (d?.sessions?.[sessionId]) { delete d.sessions[sessionId]; changed = true; }
        if (d?.controller?.sessionId === sessionId) {
          delete d.controller;
          d.controllerExplicitlyUnset = true;
          changed = true;
        }
        if (changed) await writeFile(f, `${JSON.stringify(d, null, 2)}\n`, 'utf8');
      } catch { /* previous project may have moved */ }
    }
    const dir = path.join(next, '.ai-roadmap');
    const file = path.join(dir, 'workspace.json');
    let data = {};
    try { data = JSON.parse(await readFile(file, 'utf8')); } catch { /* first binding */ }
    data.version = 1;
    data.projectId = projectId(next);
    data.name = data.name || path.basename(next);
    if (String(info.name || '').trim()) data.name = String(info.name).trim().slice(0, 24);
    data.workspaceRoot = next;
    data.sessions = data.sessions || {};
    const previousInfo = data.sessions[sessionId] || {};
    const title = String(info.title || previousInfo.title || '').trim().slice(0, 240);
    data.sessions[sessionId] = {
      projectId: data.projectId, workspaceRoot: next, boundAt: new Date().toISOString(),
      ...(title ? { title } : {}),
    };
    await mkdir(dir, { recursive: true });
    await writeFile(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    this.bindings.set(sessionId, next);
  }

  async unbindSession(sessionId, root = null) {
    if (!sessionId) return false;
    // Old builds could leave the same conversation id in more than one
    // project's workspace.json. Releasing an association must release every
    // stale copy, otherwise the next read would silently restore one of them.
    // Only association metadata is touched; goals, branches and worktrees stay
    // untouched.
    const current = await this._readBinding(sessionId);
    const candidates = new Set(await this._knownRoots([...root ? [normalizeRoot(root)] : [], ...current ? [current] : []]));
    let removed = false;
    for (const candidate of candidates) {
      try {
        const file = path.join(candidate, '.ai-roadmap', 'workspace.json');
        await checkLocalPath(candidate, file);
        const data = JSON.parse(await readFile(file, 'utf8'));
        if (!data?.sessions?.[sessionId]) continue;
        delete data.sessions[sessionId];
        if (data.controller?.sessionId === sessionId) {
          delete data.controller;
          data.controllerExplicitlyUnset = true;
        }
        await writeFile(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
        removed = true;
      } catch { /* project may have moved; keep releasing the others */ }
    }
    this.bindings.set(sessionId, null);
    return removed;
  }

  // A project may be associated with many conversations, but only this
  // explicitly chosen conversation is allowed to receive stage reports and
  // own dispatch hand-offs. Never derive it from cwd, order, or read state.
  async getController(root) {
    try {
      const file = path.join(normalizeRoot(root), '.ai-roadmap', 'workspace.json');
      await checkLocalPath(normalizeRoot(root), file);
      const data = JSON.parse(await readFile(file, 'utf8'));
      const controller = data?.controller;
      if (controller?.sessionId && /^session-/.test(controller.sessionId)) {
        return { sessionId: controller.sessionId, title: controller.title || null, boundAt: controller.boundAt || null };
      }
      // Legacy compatibility: an unambiguous single association becomes the
      // project's default main conversation once. With two or more old
      // associations we refuse to guess; the user must choose explicitly.
      if (data?.controllerExplicitlyUnset) return null;
      const single = Object.keys(data?.sessions || {}).filter((id) => /^session-/.test(id));
      if (single.length !== 1) return null;
      const sessionId = single[0];
      const info = data.sessions[sessionId] || {};
      data.controller = { sessionId, title: info.title || null, boundAt: new Date().toISOString() };
      await writeFile(path.join(normalizeRoot(root), '.ai-roadmap', 'workspace.json'), `${JSON.stringify(data, null, 2)}\n`, 'utf8');
      return { sessionId, title: data.controller.title, boundAt: data.controller.boundAt };
    } catch { return null; }
  }

  async setController(sessionId, root, info = {}) {
    if (!sessionId || !/^session-/.test(sessionId)) return null;
    const key = normalizeRoot(root);
    await this.bindSession(sessionId, key, { title: info.title });
    const file = path.join(key, '.ai-roadmap', 'workspace.json');
    const data = JSON.parse(await readFile(file, 'utf8'));
    const title = String(info.title || data.sessions?.[sessionId]?.title || '').trim().slice(0, 240) || null;
    data.controller = { sessionId, title, boundAt: new Date().toISOString() };
    delete data.controllerExplicitlyUnset;
    await writeFile(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    return data.controller;
  }

  async clearController(root) {
    try {
      const file = path.join(normalizeRoot(root), '.ai-roadmap', 'workspace.json');
      await checkLocalPath(normalizeRoot(root), file);
      const data = JSON.parse(await readFile(file, 'utf8'));
      data.controller = null;
      data.controllerExplicitlyUnset = true;
      await writeFile(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
      return true;
    } catch { return false; }
  }

  // A refused cross-project write is a UI event, not stored roadmap data.
  // Keeping it in memory is enough for the lightweight confirmation bar; a
  // confirmed retry goes through the normal explicit projectRoot path.
  setPendingConflict(sessionId, conflict) {
    if (!sessionId || !conflict) return;
    this.pendingConflicts.set(String(sessionId), {
      bound: conflict.bound, requested: conflict.requested,
      message: conflict.message, createdAt: new Date().toISOString(),
    });
  }

  getPendingConflict(sessionId) {
    return sessionId ? this.pendingConflicts.get(String(sessionId)) || null : null;
  }

  clearPendingConflict(sessionId) {
    if (sessionId) this.pendingConflicts.delete(String(sessionId));
  }

  async boundSessions(root) {
    const key = normalizeRoot(root);
    const found = [];
    const seen = new Set();
    try {
      const file = path.join(key, '.ai-roadmap', 'workspace.json');
      await checkLocalPath(key, file);
      const data = JSON.parse(await readFile(file, 'utf8'));
      for (const [sessionId, info] of Object.entries(data?.sessions || {})) {
        // "unknown" is the placeholder for non-session CLI callers, never a
        // navigable DSH conversation. Real DSH main sessions are session-*.
        if (!/^session-/.test(sessionId) || !info?.workspaceRoot || normalizeRoot(info.workspaceRoot) !== key) continue;
        // Filter legacy duplicates without rewriting files: only the most
        // recent explicit association belongs to this project.
        if (await this._readBinding(sessionId) !== key) continue;
        seen.add(sessionId);
        found.push({ id: sessionId, title: info.title || null, boundAt: info.boundAt || null });
      }
    } catch { /* a brand new project has no workspace.json yet */ }
    for (const [sessionId, boundRoot] of this.bindings) {
      if (boundRoot === key && /^session-/.test(sessionId) && !seen.has(sessionId)) {
        found.push({ id: sessionId, title: null, boundAt: null });
      }
    }
    return found.sort((a, b) => String(b.boundAt || '').localeCompare(String(a.boundAt || '')));
  }

  async resolve({ sessionId = null, projectRoot = null, workspaceRoot = null, forWrite = false, confirmSwitch = false, allowUnboundInitialize = false } = {}) {
    const explicit = projectRoot ? normalizeRoot(projectRoot) : null;
    const bound = await this._readBinding(sessionId);
    if (sessionId && !bound && forWrite && !allowUnboundInitialize) {
      // A project directory supplied by a model or a stale tab is not an
      // association. An unbound conversation may browse metadata, but only a
      // user-facing bind/setup action can give it permission to write.
      throw new RoadmapError('CONFLICT','当前对话暂不关联项目，不能执行项目写入。请先在项目关联选择器显式选择已有项目。');
    }
    if (explicit) {
      if (bound && bound !== explicit) {
        if (forWrite && !confirmSwitch) {
          return { root: bound, service: this.get(bound), source: 'session', conflict: { bound, requested: explicit, message: `当前会话关联项目 ${bound}，但工具请求写入 ${explicit}。请先让用户确认切换项目，再用 projectRoot + confirmSwitch: true 重试。` } };
        }
        // A read against another project is allowed for inspection, but it
        // must not steal the session binding. Even a confirmed cross-project
        // write only writes the viewed project; bindConversation is the sole
        // operation that may change the association.
        return { root: explicit, service: this.get(explicit), source: 'explicit-readonly', bound: false, sessionBound: true, boundRoot: bound };
      }
      if (bound === explicit) {
        return { root: explicit, service: this.get(explicit), source: 'session', bound: true, sessionBound: true, boundRoot: bound };
      }
      // An explicit project read from an unbound conversation is navigation,
      // not a binding. Callers that need the unbound state keep `unbound`.
      return { root: explicit, service: this.get(explicit), source: sessionId ? 'explicit-readonly' : 'explicit', bound: false, sessionBound: false, boundRoot: null, ...(sessionId ? { unbound: true } : {}) };
    }
    if (bound) return { root: bound, service: this.get(bound), source: 'session', bound: true, sessionBound: true, boundRoot: bound };
    if (forWrite) throw new RoadmapError('CONFLICT','当前对话暂不关联项目，不能执行项目写入。请先在项目关联选择器显式选择已有项目。');
    // Never infer an association from the cwd/workspace or the last browsed
    // project. A new/normal conversation stays genuinely unbound until the
    // user explicitly chooses a project.
    return { root: null, service: null, source: 'unbound', bound: false, sessionBound: false, boundRoot: null, unbound: true };
  }

  async initialize(root, input = {}) {
    await checkProject(root, input.projectId);
    const id = projectId(root);
    if (initializing.has(id)) throw new RoadmapError('CONFLICT','该项目正在初始化，请查看已有状态');
    initializing.add(id);
    try {
      const existing = await exists(path.join(root,'.ai-roadmap','goal.json'));
      if (input.bindCurrent && (existing || await exists(path.join(root,'.ai-roadmap','branches.json')) || await exists(path.join(root,'.ai-roadmap','workspace.json')) || !/^session-/.test(input.controllerSession || '')))
        throw new RoadmapError('CONFLICT','自动立项需要独立新目录和明确主对话，已有项目请直接打开');
      const state = await this._initialize(root,input);
      if (existing || !input.bindCurrent) return state;
      await this.setController(input.controllerSession, root, { title:input.controllerTitle });
      const service = this.get(root);
      if (hasRequirement(state.goal)) {
        try { await service.generateAutoPlan({includeRepo:input.includeRepo}); }
        catch (error) { return {...await service.getState(), planningError:error.message}; }
      }
      return service.getState();
    } finally { initializing.delete(id); }
  }

  async _initialize(root, input) {
    const key = normalizeRoot(root);
    await this._rememberRoot(key);
    const service = this.get(key);
    this._nestedCache.at = 0;
    const initialized = await exists(path.join(key, '.ai-roadmap', 'goal.json'))
      && await exists(path.join(key, '.ai-roadmap', 'branches.json'));
    if (initialized) return service.getState();
    // A new folder starts with an empty root commit (if it is not already a
    // repository). Existing repositories / working trees are never swept into
    // a baseline commit. This is the same safe path branch creation uses.
    if (typeof service._ensureRepository === 'function') await service._ensureRepository();
    const displayName = String(input.name || input.title || path.basename(key)).trim().slice(0, 24);
    if (displayName) {
      const dir = path.join(key, '.ai-roadmap');
      const file = path.join(dir, 'workspace.json');
      let workspace = {};
      try { workspace = JSON.parse(await readFile(file, 'utf8')); } catch { /* first setup */ }
      workspace.version = 1;
      workspace.projectId = projectId(key);
      workspace.name = displayName;
      workspace.workspaceRoot = key;
      workspace.sessions = workspace.sessions || {};
      await mkdir(dir, { recursive: true });
      await writeFile(file, `${JSON.stringify(workspace, null, 2)}\n`, 'utf8');
    }
    const title = String(input.title || path.basename(key) || '新路线图').slice(0, 180);
    await service.setGoal({ title, objective: String(input.objective || ''), plan: String(input.plan || '') });
    return service.getState();
  }

  // Display-name rename only. The directory, Git repository and bindings keep
  // their existing identities; no branch/worktree/state data is touched.
  async renameProject(root, name) {
    const key = normalizeRoot(root);
    const displayName = String(name || '').trim();
    if (displayName.length < 2 || displayName.length > 24) throw Object.assign(new Error('项目显示名需为 2–24 个字符'), { status: 400, code: 'BAD_REQUEST' });
    const dir = path.join(key, '.ai-roadmap');
    const file = path.join(dir, 'workspace.json');
    let data = {};
    try { data = JSON.parse(await readFile(file, 'utf8')); } catch { /* may be absent */ }
    data.version = 1;
    data.projectId = data.projectId || projectId(key);
    data.workspaceRoot = key;
    data.name = displayName;
    data.sessions = data.sessions || {};
    await mkdir(dir, { recursive: true });
    await writeFile(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    return { root: key, name: displayName };
  }

  async projectList(currentRoot, sessionId = null, { metadataOnly = false } = {}) {
    const rows = [];
    const seen = new Set();
    const add = async (root, label = null, workspaceId = null) => {
      const key = normalizeRoot(root);
      if (seen.has(key)) return;
      seen.add(key);
      const service = this.get(key);
      let state = null;
      let initialized = false;
      let displayName = label || path.basename(key) || key;
      try {
        let workspace = null;
        await checkLocalPath(key, path.join(key, '.ai-roadmap', 'workspace.json'));
        try { workspace = JSON.parse(await readFile(path.join(key, '.ai-roadmap', 'workspace.json'), 'utf8')); } catch { /* no display-name override yet */ }
        if (String(workspace?.name || '').trim()) displayName = workspace.name.trim();
        initialized = !!(await exists(path.join(key, '.ai-roadmap', 'goal.json')) && await exists(path.join(key, '.ai-roadmap', 'branches.json')));
        if (initialized && !metadataOnly) state = await service.getState();
      } catch (error) { this.logger.warn?.(`[ai-roadmap] project ${key}: ${error.message}`); }
      const row = {
        id: projectId(key), name: displayName, root: key,
        workspaceId,
        initialized, selected: !!currentRoot && key === normalizeRoot(currentRoot),
      };
      // An unbound conversation may see which projects exist so the user can
      // pick one, but it must not receive other projects' goals, plans,
      // branches or development progress merely by opening a new chat.
      if (!metadataOnly) {
        row.goal = state?.goal ?? null;
        row.version = state?.currentVersion?.label ?? null;
        row.branchCount = state?.branches?.filter((b) => !b.archived).length ?? 0;
        row.progress = state?.progress?.percent ?? 0;
        row.binding = (await this._readBinding(sessionId)) === key ? 'session' : null;
      }
      rows.push(row);
    };
    for (const ws of await this._workspaceEntries()) await add(ws.root, ws.title, ws.id);
    for (const nested of await this._nestedRoadmapRoots()) await add(nested);
    // Roots previously chosen by the user (including projects outside every
    // DSH workspace) are remembered in a small index. They must stay
    // selectable after a reload, not just resolvable for an existing binding.
    // Only existing initialized roadmaps belong in the picker; the index can
    // retain paths from deleted temporary projects.
    for (const remembered of await this._indexedRoots()) {
      if (await exists(path.join(remembered, '.ai-roadmap', 'goal.json'))
        && await exists(path.join(remembered, '.ai-roadmap', 'branches.json'))) await add(remembered);
    }
    for (const extra of [this.selectedRoot, this.fallbackRoot, this.config.root, process.env.AI_ROADMAP_ROOT]) if (extra) await add(extra);
    if (sessionId) {
      const ws = await this.workspaceForSession(sessionId);
      const found = ws?.path ? await this.findRoadmapRoot(ws.path) : null;
      if (found) await add(found, ws?.title);
    }
    if (currentRoot && !seen.has(normalizeRoot(currentRoot))) await add(currentRoot);
    return rows;
  }
}

export { projectId };
