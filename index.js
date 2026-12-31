import { projectFiles, isVisiblePath } from './lib/project-files.js';
import { health } from './lib/health.js';
import { exportReport, metrics } from './lib/insights.js';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFile, stat, realpath } from 'node:fs/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { RoadmapService } from './lib/roadmap-service.js';
import { ProjectRegistry, normalizeRoot, checkProject, projectId } from './lib/project-registry.js';
import { RoadmapError, toErrorPayload } from './lib/errors.js';

// Reads used while browsing another project, plus RPCs whose whole purpose is
// the user's explicit association choice, must not get the generic "this only
// writes the project you are viewing and will not change bindings" prompt.
// Everything else that writes a roadmap is guarded against the conversation's
// bound project, independently of which project the roadmap is viewing.
const BROWSE_READ_ACTIONS = new Set(['projectFiles','projectHealth','projectMetrics','exportReport','getArtifact', 'getScopeRepairPreview', 'listBranchChanges', 'openProjectFolder', 'selectProject']);
const EXPLICIT_ASSOCIATION_ACTIONS = new Set([
  'bindConversation', 'unbindConversation', 'setController', 'clearController', 'dismissProjectConflict',
]);

export function needsCrossProjectConfirmation(action, input) {
  if (BROWSE_READ_ACTIONS.has(action) || EXPLICIT_ASSOCIATION_ACTIONS.has(action)) return false;
  // "Create this workspace as a project and bind this chat" is an explicit
  // choice offered by the composer. Creating from the roadmap is browse-only.
  if (action === 'initializeProject' && input?.bindCurrent === true) return false;
  return true;
}

function planSummary(state) {
  const p = state.autoPlan;
  const prefix = (state.projects?.find(x => x.root === state.root)?.name || state.goal?.title) + ' · ' + state.root;
  if (!p) return prefix + ' · ' + (state.planningError || state.planning?.error
    ? '原需求已保存，规划失败：' + (state.planningError || state.planning.error) + '。用户要求重试时使用 roadmap_auto_plan generate。'
    : state.planning?.status === 'empty' ? '请补充开发需求。' : state.planning?.status);
  return [prefix, '规划预览 ' + p.id + ' / v' + p.revision, p.summary,
    new Set(p.modules.map(m=>m.moduleName)).size + ' 个模块 · ' + p.modules.length + ' 条建议分支',
    '首批可并行开发：' + p.modules.filter(m=>!m.dependsOn.length).map(m=>m.branchName + ' ' + m.firstNode.title).join('、'),
    ...p.modules.map(m=>m.name + ' (' + m.branchName + ') ← ' + (m.dependsOn.join('、') || '无前置') + '\n允许路径（Git 仓库根相对）：' + m.firstNode.scope.join('、') + (m.scopeWarnings?.length ? '\n请核对：' + m.scopeWarnings.map(w=>w.reason).join('；') : '')),
    '查看路线图 · 调整方案 · 确认方案 · 确认并开始开发。等待用户明确选择，仅确认不派发。'].join('\n');
}

export const name = 'ai-roadmap';
export const inject = ['tools'];

const API_PREFIX = '/ai-roadmap-api';
const RPC_ACTIONS = new Set([
  'projectFiles','projectHealth','projectMetrics','exportReport','runLocalTests','addNode', 'approveNode', 'auditNode', 'bindConversation', 'cancelAutoPlan', 'changePlan', 'chooseProjectDirectory', 'clearController', 'coldRestart', 'confirmAutoPlan', 'confirmMerge', 'continueStage', 'createBranch', 'createVersion', 'deferStageReport', 'dismissProjectConflict', 'dispatchNode', 'generateAutoPlan', 'getArtifact', 'getDiff', 'getScopeRepairPreview', 'initializeProject', 'listBranchChanges', 'markReportsRead', 'openProjectFolder', 'postBranchMessage', 'previewMerge', 'recordTestEvidence', 'refreshBranchSummary', 'renameProject', 'repairNodeScope', 'requestStageRevision', 'resetContext', 'routeRequirements', 'saveModule', 'saveStagePromptDraft', 'selectProject', 'selectVersion', 'setAuditPolicy', 'setBranchModel', 'setController', 'setGoal', 'unbindConversation', 'updateBranch',
]);
const STATUS = { pending: '待开始', running: '执行中', review: '待审查', done: '已验收', blocked: '受阻' };

function getService(ctx, service) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(service) : ctx[service];
  } catch {
    return undefined;
  }
}

function output(text) { return { text }; }

function chooseNativeFolder() {
  return new Promise((resolve, reject) => {
    if (process.platform === 'win32') {
      const script = "Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description='Select a project folder'; if($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK){[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; [Console]::Out.Write($d.SelectedPath)}";
      execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', script], { encoding: 'utf8', windowsHide: true }, (error, stdout) => {
        if (error) reject(Object.assign(new Error('无法打开系统文件夹选择器'), { status: 500, code: 'FOLDER_PICKER_FAILED' }));
        else resolve(String(stdout || '').trim());
      });
      return;
    }
    if (process.platform === 'darwin') {
      execFile('osascript', ['-e', 'POSIX path of (choose folder with prompt "Select a project folder")'], { encoding: 'utf8' }, (error, stdout) => error ? reject(error) : resolve(String(stdout || '').trim()));
      return;
    }
    execFile('zenity', ['--file-selection', '--directory', '--title=Select a project folder'], { encoding: 'utf8' }, (error, stdout) => error ? reject(error) : resolve(String(stdout || '').trim()));
  });
}


function outputSchema() {
  return {
    schema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    render(_args, value) {
      return [{ type: 'text', text: value?.text ?? '' }];
    },
  };
}

function stateText(state) {
  const goal = state.goal;
  if (!goal) return '路线图还没有设置总目标。请先询问用户的总目标和全局方案，再调用 roadmap_goal。';
  const p = state.progress;
  const lines = [
    `总目标：${goal.title}`,
    goal.objective ? `说明：${goal.objective}` : '',
    `总进度：${p.done}/${p.total} 个节点已验收（${p.percent}%）· 执行中 ${p.running} · 待审查 ${p.review} · 受阻 ${p.blocked} · 待开始 ${p.pending}`,
    `审计策略：${state.audit.mode}（最大自动重试 ${state.audit.maxRetries} 次）`,
    `版本：${(state.versions ?? []).map((version) => `${version.label}${version.id === state.currentVersionId ? '（当前）' : ''}${version.status === 'archived' ? '（已归档只读）' : ''}`).join(' → ')}`,
    `红点：${state.redCount} 个${state.redItems.length ? `\n${state.redItems.map((item) => `- ${item.message}`).join('\n')}` : ''}`,
  ];
  if (state.modules?.length) {
    lines.push(`开发模块（${state.modules.length}）：`);
    for (const module of state.modules) {
      lines.push(`- [${module.id}] ${module.name} · ${module.archived ? '已归档只读' : '进行中'} · ${module.progress?.percent ?? 0}%（${module.progress?.done ?? 0}/${module.progress?.total ?? 0} 节点）`);
      lines.push(`  方案：${module.plan || '（未填写）'}；关联分支：${module.branchIds?.length ? module.branchIds.join('、') : '（无）'}`);
      lines.push(`  开发简要：${module.brief || '—'}；下一步：${module.nextTarget || '—'}`);
    }
  }
  lines.push(`分支（${state.branches.length}）：`);
  for (const branch of state.branches) {
    lines.push(`- [${branch.id}] ${branch.title} · ${branch.acceptance?.label || branch.status} · ${branch.nodes.filter((node) => node.status === 'done').length}/${branch.nodes.length} 节点`);
    lines.push(`  分支目标：${branch.goal}`);
    lines.push(`  方案：${branch.plan || '（未填写）'}`);
    lines.push(`  现状摘要：${branch.displaySummary}`);
    lines.push(`  下一步目标：${branch.displayNextTarget}`);
    lines.push(`  本会话已结束执行累计用量：${branch.sessionTokenEstimated ? '约 ' : ''}${branch.sessionTokenTotal ?? 0} tokens（${branch.sessionTokenEstimated ? '宿主用量不完整或历史估算' : '宿主已报告用量'}）；执行结束后检查轮换阈值 ${state.autoCompactTokens}`);
    if (branch.acceptance?.reasons?.length) lines.push('  ' + branch.acceptance.reasons.join('；'));
    if (branch.alert) lines.push(`  ⚠ ${branch.alertMessage || '有审计异常'}`);
    for (const node of branch.nodes) {
      const commit = node.commit ? ` · 正式 ${node.commit.shortSha}` : '';
      const wip = node.wip?.length ? ` · ${node.wip.length} 个 WIP` : '';
      const audit = node.audit?.status === 'warning' ? ` · 审计警告：${node.audit.anomalies.map((item) => item.path || item.reason).join('；')}` : '';
      lines.push(`  · 节点 [${node.id}] ${node.title} · ${STATUS[node.status] ?? node.status}${commit}${wip}${audit}`);
      lines.push(`    目标：${node.goal}；允许路径（Git 仓库根相对）：${Array.isArray(node.scope) && node.scope.length ? node.scope.join('、') : node.scopeRepair ? '旧路径需确认修复' : '未额外限制'}`);
      if (node.scopeRepair) lines.push('    请使用 roadmap_scope_repair 预览并等待用户明确确认后修复路径。');
    }
    if (branch.merge) lines.push(`  合并预览：${branch.merge.status} · ${branch.merge.summary}`);
  }
  lines.push('', '用户确认验收/最终合并由界面按钮完成；AI 可以准备合并预览，但不能代替用户确认。');
  return lines.filter((line) => line !== '').join('\n');
}

function neutralRoadmapState() {
  return {
    initialized: false,
    root: null,
    projectId: null,
    goal: null,
    branches: [],
    modules: [],
    versions: [],
    currentVersionId: null,
    currentVersion: null,
    progress: { total: 0, done: 0, running: 0, review: 0, blocked: 0, pending: 0, percent: 0 },
    redCount: 0,
    redItems: [],
    reportInbox: [],
    autoPlan: null,
    planning: null,
    changes: null,
    controller: null,
    unbound: true,
  };
}

import { executorGuard } from './lib/executor-policy.js';

export function apply(ctx, config = {}) {
  // Native follow-ups can resume the same child after its first result.
  const executorIds = globalThis[Symbol.for('dsh.ai-roadmap.executors')] ??= new Set();
  ctx.tools?.guard?.(executorGuard(executorIds));
  let registry;
  const operationScope = new AsyncLocalStorage();
  let lastParent = null;

  function refreshServices() {
    if (!registry) return;
    const subagents = getService(ctx, 'subagents');
    const agents = getService(ctx, 'agents');
    const llm = getService(ctx, 'llm');
    const agentDefaultModel = getService(ctx, 'agentDefaultModel');
    for (const item of registry.services.values()) {
      if (subagents) item.subagents = subagents;
      if (agents) item.agents = agents;
      if (llm) item.llm = llm;
      if (agentDefaultModel) item.agentDefaultModel = agentDefaultModel;
    }
  }

  // The deployment default is the profile directory, not the open project.
  // Prefer the session the user is actually talking to (DSH exports its id to
  // host plugins), then the last initiator, then any non-roadmap agent.
  function pickWorkspaceAgent() {
    const agentRegistry = getService(ctx, 'agents');
    let live = [];
    try { live = agentRegistry?.list?.() ?? []; } catch { /* registry is not ready yet */ }
    const ownId = process.env.DSH_SESSION_ID;
    const own = ownId ? live.find((agent) => agent.id === ownId) : null;
    if (own) return own;
    if (lastParent && live.some((agent) => agent.id === lastParent.id)) return lastParent;
    const childIds = new Set();
    for (const handle of registry?.services.values?.() ?? []) {
      for (const item of (handle.activations?.values?.() ?? [])) {
        if (item?.childId) childIds.add(item.childId);
      }
    }
    return live.find((agent) => !childIds.has(agent.id)) ?? live[0] ?? null;
  }

  function workspaceRootFor(agent) {
    if (!agent) return null;
    try {
      const wd = getService(ctx, 'workingDirectory');
      const directory = wd?.get?.(agent.session);
      if (directory) return directory;
    } catch { /* fall back to an explicit root or the deployment default */ }
    return agent.session?.header?.cwd ?? null;
  }

  function liveAgentForSession(sessionId) {
    if (!sessionId) return null;
    let live = [];
    try { live = getService(ctx, 'agents')?.list?.() ?? []; } catch { /* optional */ }
    return live.find((item) => item.id === sessionId || item.session?.id === sessionId) ?? null;
  }

  // Formal, idempotent projection of a durable project report into the one
  // explicitly assigned DSH controller. A plugin record is native timeline
  // material, not a user/assistant message; appending it never wakes a model.
  async function publishStageReportTimeline(record) {
    const sessionId = record.controllerSessionId;
    if (!sessionId || !record.id || record.delivery !== 'pending_controller_display') return null;
    const store = getService(ctx, 'sessions') || ctx.sessions;
    const session = typeof store?.get === 'function' ? store.get(sessionId) : null;
    if (!session) return null;
    const runtime = path.join(path.dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'node_modules',
      '@deepseek-ai', 'dsh-session-store', 'lib', 'index.js');
    const { appendPluginRecord } = await import('@deepseek-ai/dsh-session-store').catch(() => import(pathToFileURL(runtime).href));
    // Check immediately before the synchronous append, even across hot reloads.
    if (typeof session.ownEvents !== 'function' || await registry?._readBinding(sessionId) !== record.projectRoot ||
        (await registry?.getController(record.projectRoot))?.sessionId !== sessionId) return null;
    const events = typeof session.ownEvents === 'function' ? session.ownEvents() : [];
    const own = events.find((event) => event.type === 'plugin:ai-roadmap/stage-report' && event.ignorable === true && event.data?.reportId === record.id);
    if (own) return own.seq;
    return appendPluginRecord(session, 'plugin:ai-roadmap/stage-report', {
      schemaVersion: 1, messageType: 'stage_report', reportId: record.id, projectId: record.projectRoot,
      branchId: record.branchId, branchTitle: record.branchTitle, gitBranch: record.gitBranch,
      stageId: `stage-${record.nodeId}-${record.runId}`.replace(/[^a-zA-Z0-9_-]+/g, '-'),
      nodeId: record.nodeId, nodeTitle: record.nodeTitle, runId: record.runId,
      nextStageId: record.nextStageId, requiresConfirmation: true, at: record.at,
      media: record.media, reasons: record.reasons, auditStatus: record.auditStatus,
      execution: record.execution, nodeStatus: record.nodeStatus,
      report: record.text, stage: record.stage, originalReply: record.originalReply,
      completed: record.completed ?? [], acceptance: record.acceptance || '待验收',
      issues: record.issues || '',
      nextTarget: record.nextTarget || '', nextPrompt: record.nextPrompt || '',
      confirmation: record.confirmation || '',
      controllerSessionId: sessionId,
    });
  }

  function workspaceForSessionId(sessionId) {
    return workspaceRootFor(liveAgentForSession(sessionId));
  }

  async function validateSession(sessionId) {
    if (sessionId == null) return;
    if (typeof sessionId !== 'string' || !/^session-[a-zA-Z0-9_-]{1,200}$/.test(sessionId))
      throw new RoadmapError('BAD_REQUEST', '无效的主对话 ID');
    const store = getService(ctx, 'sessions');
    if (executorIds.has(sessionId)) throw new RoadmapError('NOT_FOUND', '执行 Agent 不能作为主对话');
    if (liveAgentForSession(sessionId) || store?.get?.(sessionId) || await initRegistry().workspaceForSession(sessionId)) return;
    // A restarted host may not have loaded the conversation into its live
    // registry yet. Resolve the exact durable Session through DSH's own query
    // service. Do not enumerate the corpus or infer identity from local files.
    const query = getService(ctx, 'sessionQuery');
    let observation;
    try {
      observation = await query?.observeSession?.(sessionId);
      if (observation?.header?.id === sessionId) return;
    } catch { /* missing or inaccessible persisted session */ }
    finally { observation?.[Symbol.dispose]?.(); }
    throw new RoadmapError('NOT_FOUND', '指定的 DSH 对话不存在');
  }

  function initRegistry() {
    if (registry) return registry;
    registry = new ProjectRegistry({
      ctx, config, getService: (name) => getService(ctx, name), logger: ctx.logger ?? console,
      makeService: (root) => new RoadmapService({
        root, executorIds, subagents: getService(ctx, 'subagents'), agents: getService(ctx, 'agents'),
        subagentProvider: config.subagentProvider || 'spawn', autoCompactTokens: config.autoCompactTokens ?? 120000,
        llm: getService(ctx, 'llm') ?? null, agentDefaultModel: getService(ctx, 'agentDefaultModel') ?? null, config,
        controllerProvider: () => registry?.getController?.(root) ?? null,
        controllerAgentResolver: async (sessionId) => {
          const agent = liveAgentForSession(sessionId);
          return agent && agent.id === sessionId ? agent : null;
        },
        stageReportPublisher: publishStageReportTimeline,
        logger: ctx.logger ?? console,
      }),
    });
    const wd = getService(ctx, 'workingDirectory');
    const agent = pickWorkspaceAgent();
    const initial = config.root || process.env.AI_ROADMAP_ROOT || workspaceRootFor(agent) || wd?.defaultDirectory || process.cwd();
    registry.setDefault(initial);
    registry.setSelected(initial);
    return registry;
  }

  function getRoadmap() {
    const scoped = operationScope.getStore()?.roadmap;
    if (scoped) return scoped;
    const manager = initRegistry();
    return manager.get(manager.selectedRoot || manager.fallbackRoot);
  }

  // The host invokes this hook before model requests, including continued
  // conversations. Resolve only the actual session's explicit association.
  // Raw roadmap metadata is sufficient here; Git auditing and report delivery
  // belong to roadmap_state and must not delay ordinary conversation turns.
  ctx.on?.('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next();
    const sid = agent?.session?.id || agent?.id;
    if (!sid || executorIds.has(agent?.id) || executorIds.has(sid) || decision.kind === 'reject' || signal?.aborted) return decision;
    const manager = initRegistry();
    let message = '当前会话暂不关联项目。此前项目上下文已失效，普通对话不读取或写入项目。';
    try {
      const root = await manager._readBinding(sid);
      if (root) {
        const metadata = await checkProject(root);
        const goal = metadata.goal;
        const data = metadata.branches ?? {branches:[]};
        if (root === await manager._readBinding(sid)) {
          const active = data.branches.filter(b => b.status !== 'archived');
          message = JSON.stringify({ projectId: projectId(root), projectRoot: root, goal: goal?.title || '', branches: active.slice(0, 30).map(b => ({ id:b.id, title:b.title, gitBranch:b.gitBranch, status:b.status })) });
          message = '当前会话明确关联的 AI 路线图项目（以此快照为准）：' + message + '\n规划或派发前调用 roadmap_state 获取完整最新状态。浏览其他项目不会改变此关联。';
        }
      }
    } catch { message = '当前会话项目上下文暂不可用，请调用 roadmap_state 核实，不要推断其他项目。'; }
    if (signal?.aborted) return decision;
    const source = { kind: 'ai-roadmap-context', form: 'snapshot', sections: [{ name: 'ai-roadmap-context', text: message }] };
    const previous = decision.messages?.findLast(item => item.source?.kind === source.kind);
    const otherMessages = (decision.messages || []).filter(item => item.source?.kind !== source.kind);
    if (previous?.source?.sections?.[0]?.text === message && otherMessages.length === decision.messages.length - 1) return decision;
    return { ...decision, messages: [...otherMessages, { id: randomUUID(), role: 'user', source, content: [{ type: 'text', text: '<system-reminder>\n' + message + '\n</system-reminder>' }] }] };
  }, { prepend: true });

  function withRoadmap(roadmap, fn) {
    return operationScope.run({ ...(operationScope.getStore() ?? {}), roadmap }, fn);
  }

  function rememberParent(exec) {
    if (exec?.agent) lastParent = exec.agent;
    refreshServices();
    return exec?.agent ?? lastParent;
  }

  async function runTool(fn, exec, args = {}, definition = {}) {
    rememberParent(exec);
    const manager = initRegistry();
    refreshServices();
    const execSessionId = exec?.agent?.id ?? exec?.sessionId ?? null;
    const execWorkspace = exec?.agent ? workspaceRootFor(exec.agent) : null;
    const creating = definition.name === 'roadmap_initialize_project';
    const isState = definition.name === 'roadmap_state';
    if (creating && (args.confirmed !== true || !args.name?.trim() || !args.projectRoot || !/^session-/.test(execSessionId)))
      throw new RoadmapError('BAD_REQUEST','立项需要明确授权、项目名称、独立绝对目录和主对话');
    const binding = execSessionId ? await manager._readBinding(execSessionId) : null;
    // Ordinary conversations start unbound. A model must not be able to write
    // into whichever project it happens to know about, even when it supplies an
    // explicit projectRoot. Only the user-facing association or project setup
    // paths may create/choose a binding; roadmap_initialize_project below is
    // the explicit "create a new project for this chat" exception.
    if (!creating && !isState && !binding)
      throw new RoadmapError('CONFLICT','当前对话暂不关联项目，不能执行项目写入或规划。请先在项目关联选择器显式选择已有项目。');
    if (isState && (!binding || (args.projectRoot && normalizeRoot(args.projectRoot) !== binding))) {
      return output('当前对话暂不关联所请求项目。工具仅可读取本对话已关联项目，请通过项目关联选择器明确选择。');
    }
    if (!creating && executorIds.has(execSessionId)) throw new RoadmapError('CONFLICT','执行 Agent 不能操作主对话路线图');
    if (args.projectRoot && (creating || normalizeRoot(args.projectRoot) === binding)) await checkProject(args.projectRoot,args.projectId);
    const resolved = await manager.resolve({
      sessionId: execSessionId, projectRoot: args.projectRoot || null, workspaceRoot: execWorkspace,
      forWrite: definition.name !== 'roadmap_state', confirmSwitch: false, allowUnboundInitialize: creating,
    });
    if (resolved.conflict && args.confirmSwitch === true && creating) {
      resolved.root = args.projectRoot;
      resolved.conflict = null;
    }
    if (resolved.conflict) {
      manager.setPendingConflict(execSessionId, resolved.conflict);
      return output(resolved.conflict.message);
    }
    manager.clearPendingConflict(execSessionId);
    if (creating) {
      const state = await manager.initialize(resolved.root, {name:args.name,title:args.name,objective:args.objective,
        bindCurrent:true,controllerSession:execSessionId});
      return output(planSummary(state));
    }
    if (isState && !resolved.root)
      return output('当前对话暂不关联项目。没有读取或注入任何项目的总目标、路线图、分支和开发上下文。请先在输入框上方的「项目关联」中显式选择已有项目，或选择「暂不关联项目」继续普通对话。');
    if (definition.name !== 'roadmap_state') {
      await checkProject(resolved.root,args.projectId);
      const owner = await manager.getController(resolved.root);
      if (!execSessionId || owner?.sessionId !== execSessionId || await manager._readBinding(execSessionId) !== resolved.root)
        throw new RoadmapError('CONFLICT','请在目标项目已绑定的主对话中操作，或先显式管理关联');
    }
    // Background work, reports and follow-ups belong to the project's
    // explicitly assigned controller, not to whichever conversation happened
    // to call the last tool or was most recently active in this workspace.
    const controller = await manager.getController(resolved.root);
    const controllerAgent = controller?.sessionId ? liveAgentForSession(controller.sessionId) : null;
    return withRoadmap(resolved.service, () => fn(controllerAgent));
  }

  function registerTool(definition) {
    ctx.tools.register({
      name: definition.name,
      description: definition.description,
      parameters: {
        type: 'object',
        properties: {
          ...definition.properties,
          projectId: { type:'string', description:'目标项目 ID，须与目录匹配' },
          projectRoot: { type: 'string', description: definition.name === 'roadmap_initialize_project' ? '用户明确选择的独立绝对目录' : '可省略，默认使用当前对话已绑定项目；不得指定其他项目' },
          ...(definition.name === 'roadmap_initialize_project' ? {confirmSwitch: { type: 'boolean', description: '仅用户明确确认解除原关联并独立立项后传 true' }} : {}),
        },
        ...(definition.required?.length ? { required: definition.required } : {}),
      },
      output: outputSchema(),
      async execute(args, exec) {
        return runTool(async (parent) => {
          try {
            return output(await definition.run(args ?? {}, parent));
          } catch (error) {
            throw new Error(error?.message ?? String(error));
          }
        }, exec, args ?? {}, definition);
      },
    });
  }

  registerTool({
    name: 'roadmap_state',
    description: '查看 AI 路线图总控状态：总目标、进度、红点、各并行分支的现状摘要、下一步目标和节点状态。开始规划、派发或汇报进度前先查看。',
    properties: {},
    async run() {
      const state = await getRoadmap().getState();
      const draft=state.changes?.draft;
      const message=draft ? '待确认差异 '+draft.summary+' · planId '+draft.id+' · revision '+draft.revision : '';
      return state.autoPlan ? planSummary(state) : [message,stateText(state),state.projectId].filter(Boolean).join('\n');
    },
  });

  registerTool({
    name:'roadmap_initialize_project',
    description:'仅用户已明确立项时一次调用。提供已有独立绝对目录 projectRoot、名称和完整需求，自动绑定为主对话并生成一次初始草稿。不要重复询问或另调规划。空项目省略需求。讨论、咨询不得调用。切换原会话关联需用户明确授权。',
    properties:{name:{type:'string'},objective:{type:'string'},confirmed:{type:'boolean'}},
    required:['name','projectRoot','confirmed'],
  });

  registerTool({
    name: 'roadmap_goal',
    description: '只用于首次设置总目标。独立立项使用 roadmap_initialize_project。已有项目不得用新需求覆盖总目标。',
    properties: {
      title: { type: 'string', description: '总目标标题' },
      objective: { type: 'string', description: '总目标的完整说明' },
      plan: { type: 'string', description: '全局方案或路线说明（可选）' },
    },
    required: ['title'],
    async run(args) {
      const goal = await getRoadmap().setGoal({ title: args.title, objective: args.objective, plan: args.plan });
      return `总目标已保存：${goal.title}`;
    },
  });

  registerTool({
    name: 'roadmap_create_branch',
    description: '在主对话中开一条并行路线分支，或在已有分支下分叉。只保存逻辑分支，首次派发创建 Git 分支和 worktree；parentId 不传表示从主线派生。',
    properties: {
      title: { type: 'string', description: '分支标题' },
      goal: { type: 'string', description: '这个分支要达成的目标' },
      plan: { type: 'string', description: '实现方案（可选）' },
      summary: { type: 'string', description: '现状摘要（可选）' },
      nextTarget: { type: 'string', description: '下一步目标（可选）' },
      parentId: { type: 'string', description: '父分支 id；省略则从主线分叉' },
    },
    required: ['title', 'goal'],
    async run(args) {
      const branch = await getRoadmap().createBranch({ ...args });
      return `已创建逻辑分支 [${branch.id}] ${branch.title}，计划 Git 分支 ${branch.gitBranch}。首次派发时创建 worktree。`;
    },
  });

  registerTool({
    name: 'roadmap_add_node',
    description: '给分支添加一个可执行节点。scope 是以项目 Git 仓库根目录为基准的允许路径模式列表（一项一条，支持 ** 通配）；只有真实的同名子目录才带项目名。没有限制可以省略。',
    properties: {
      branchId: { type: 'string', description: '分支 id' },
      title: { type: 'string', description: '节点标题' },
      goal: { type: 'string', description: '节点要交付的具体目标' },
      scope: { type: 'array', items: { type: 'string' }, description: '每项一个项目 Git 仓库根相对路径模式' },
      confirmScopePrefix: { type: 'boolean', description: '仅用户明确确认保留仓库内部同名子目录时传 true' },
    },
    required: ['branchId', 'title', 'goal'],
    async run(args) {
      const node = await getRoadmap().addNode({ ...args });
      return `已给分支 ${args.branchId} 添加节点 [${node.id}] ${node.title}，当前状态 ${node.status}。`;
    },
  });

  registerTool({
    name: 'roadmap_update_branch',
    description: '更新分支的现状摘要、下一步目标、方案、目标或标题。每次执行或审查后，用这个工具把现状摘要和下一步目标写清楚。',
    properties: {
      branchId: { type: 'string', description: '分支 id' },
      title: { type: 'string' },
      goal: { type: 'string' },
      plan: { type: 'string' },
      summary: { type: 'string', description: '给用户看的现状摘要（大白话）' },
      nextTarget: { type: 'string', description: '下一步目标（清晰、可执行）' },
    },
    required: ['branchId'],
    async run(args) {
      const branch = await getRoadmap().updateBranch({ ...args });
      return `分支 [${branch.id}] ${branch.title} 已更新。现状摘要：${branch.summary || '（空）'}；下一步目标：${branch.nextTarget || '（空）'}。`;
    },
  });

  registerTool({
    name: 'roadmap_dispatch',
    description: '派发一个分支节点给独立执行 Agent（新子会话，工作目录是该分支 worktree）。省略 nodeId 时自动选择下一个待执行节点。若节点已在执行中会报错。',
    properties: {
      branchId: { type: 'string', description: '分支 id' },
      nodeId: { type: 'string', description: '节点 id（可选）' },
      note: { type: 'string', description: '给执行 Agent 的补充说明（可选）' },
      model: { type: 'string', description: '本轮临时模型（可选，省略则继承 DSH 当前默认模型）；可用 provider/model，或另传 provider' },
      provider: { type: 'string', description: '本轮临时 Provider（可选，仅显式覆盖时使用）' },
      reasoningEffort: { type: 'string', description: '本轮推理强度（可选，仅显式覆盖时使用）' },
    },
    required: ['branchId'],
    async run(args, parent) {
      const run = await getRoadmap().dispatchNode({ ...args, parent });
      return `已派发执行 Agent：分支 ${run.branchId} / 节点 ${run.nodeId} / run ${run.runId}。执行会在该分支的独立 worktree 中进行，完成后自动审计，状态回到待审查。`;
    },
  });

  registerTool({
    name: 'roadmap_send_message',
    description: '在主对话中向指定分支补发一条消息。与右侧抽屉输入框共用同一个活跃执行会话和同一份 session 记录：执行中立即 followup；否则自动带入下一个可执行节点；同步摘要会自动写回主对话。',
    properties: {
      branchId: { type: 'string', description: '分支 id' },
      message: { type: 'string', description: '发给分支执行 Agent 的补充消息' },
      model: { type: 'string', description: '本轮临时模型（可选，省略则继承 DSH 当前默认模型）；可用 provider/model，或另传 provider' },
      provider: { type: 'string', description: '本轮临时 Provider（可选，仅显式覆盖时使用）' },
      reasoningEffort: { type: 'string', description: '本轮推理强度（可选，仅显式覆盖时使用）' },
      nodeId: { type: 'string', description: '节点 id（可选，默认当前执行节点或下一个待执行节点）' },
    },
    required: ['branchId', 'message'],
    async run(args, parent) {
      const result = await getRoadmap().postBranchMessage({
        branchId: args.branchId, nodeId: args.nodeId, text: args.message, model: args.model,
        provider: args.provider, reasoningEffort: args.reasoningEffort, source: 'main', parent,
      });
      const delivery = result.delivery === 'live' ? '已送达同一活跃执行会话' : result.delivery === 'next_run' ? '已带入新一轮执行' : '已排队，将在下次派发时带入';
      return `消息 ${result.messageId} 已写入分支 ${result.branchId} 的专属对话流（${delivery}）${result.run ? `，run ${result.run.runId}` : ''}。${result.mainSynced ? '主对话已收到同步摘要。' : ''}`;
    },
  });

  registerTool({
    name: 'roadmap_create_version',
    description: '开启新的路线图版本（如 v2.0）：当前活跃版本自动归档锁定只读，旧分支保留并标记跨版本继承关系，新版本记录基线 commit 与 parentVersionId。',
    properties: {
      label: { type: 'string', description: '版本号，例如 v2.0' },
      title: { type: 'string', description: '版本标题（可选）' },
      description: { type: 'string', description: '版本说明（可选）' },
    },
    required: ['label'],
    async run(args) {
      const version = await getRoadmap().createVersion(args);
      return `已进入版本 ${version.label}（${version.title}），父版本 ${version.parentVersionId ?? '无'}，基线 commit ${version.baselineSha || '未知'}。旧版本已归档只读；新建分支会自动归入当前版本。`;
    },
  });

  registerTool({
    name: 'roadmap_select_version',
    description: '切换当前查看的版本。历史版本只能只读查看；要恢复写入请切回活跃版本或先用 roadmap_create_version 进入新版本。',
    properties: { versionId: { type: 'string', description: 'versions.json 中的 version id' } },
    required: ['versionId'],
    async run(args) {
      const version = await getRoadmap().selectVersion({ versionId: args.versionId });
      return `当前版本已切换为 ${version.label}（${version.status === 'archived' ? '已归档只读' : '活跃'}）。`;
    },
  });

  registerTool({
    name: 'roadmap_continue_stage',
    description: '在用户明确确认后，把当前分支最近一次阶段汇报里提出的下一阶段落为新的待执行节点，自动轮转到全新执行会话并继续交给原分支的新执行 Agent。只能用于用户已确认的阶段，不可由模型自行确认；不会修改已验收节点或合入主干。',
    properties: {
      branchId: { type: 'string', description: '分支 id' },
      stageId: { type: 'string', description: '可选：用户在界面/对话确认的 nextStage id；防止确认过期方案' },
      scope: { type: 'array', items: { type: 'string' }, description: '用户明确确认的下一阶段 Git 仓库根相对路径（可选，修正规划时使用）' },
      confirmScopePrefix: { type: 'boolean', description: '仅用户明确确认确实要保留仓库内部同名子目录时传 true' },
      note: { type: 'string', description: '可选：用户确认时的补充说明' },
      model: { type: 'string', description: '本轮临时模型（可选，省略则继承 DSH 当前默认模型）' },
      provider: { type: 'string', description: '本轮临时 Provider（可选，仅显式覆盖时使用）' },
      reasoningEffort: { type: 'string', description: '本轮临时推理强度（可选，仅显式覆盖时使用）' },
      confirmedByUser: { type: 'boolean', description: '仅当用户在对话中明确确认了该阶段后才为 true；Agent 不得自行代答确认' },
    },
    required: ['branchId'],
    async run(args, parent) {
      if (args.confirmedByUser !== true) throw new Error('继续下一阶段前，请先向用户展示下一阶段目标与 Prompt，并取得明确确认');
      const result = await getRoadmap().continueStage({
        branchId: args.branchId, stageId: args.stageId, note: args.note, scope: args.scope, confirmScopePrefix: args.confirmScopePrefix, parent, confirm: true,
        model: args.model, provider: args.provider, reasoningEffort: args.reasoningEffort,
      });
      return `用户已确认，阶段「${result.stage.title}」已落为分支 ${result.branchId} 的节点 ${result.nodeId}，新执行会话已启动（run ${result.runId}）。`;
    },
  });

  registerTool({
    name: 'roadmap_route_requirements',
    description: '正式项目自然语言增量规划。普通讨论不调用，含糊时先澄清。明确开发需求先 context 获取项目、源码目录、分支和 base，必要时只读核实源码。所有 scope 以 projectRoot（项目 Git 仓库根目录）为基准，仅真实同名子目录才保留项目名前缀。由你直接提出结构化 changes，不额外调规划模型。propose 创建差异草稿，adjust 基于原草稿和新要求传完整 changes。返回摘要、理由、验收和影响并等待明确确认。禁止改用手动工具跳过确认。撤销先 undoPreview 传 batchId，展示影响后再 undo。写入均需 projectId 和 projectRoot，调整、取消、确认、撤销均须准确传 planId 和 revision。确认不派发。',
    properties: {
      action:{type:'string',enum:['context','propose','adjust','confirm','cancel','undoPreview','undo']},
      message:{type:'string',description:'本次需求摘要，调整时保留已确认的前文要求'},
      planId:{type:'string'},revision:{type:'integer'},batchId:{type:'string'},
      base:{type:'string',description:'propose/adjust 使用最新 context 的 base'},
      confirmed:{type:'boolean',description:'仅用户明确确认本版差异或撤销后传 true'},
      acceptImpact:{type:'boolean',description:'仅用户明确接受 impacts 后传 true'},
      confirmScopePrefix:{type:'boolean',description:'仅用户明确确认仓库内部同名子目录后传 true'},
      changes:{type:'array',items:{type:'object',required:['type','reason','node'],properties:{
        type:{type:'string',enum:['edit','add','create'],description:'修改未执行原节点、追加节点、创建新分支含首节点'},
        branchId:{type:'string'},nodeId:{type:'string'},reason:{type:'string'},
        key:{type:'string',description:'create 必填，草稿内唯一小写英文标识'},module:{type:'string'},moduleId:{type:'string'},
        title:{type:'string'},goal:{type:'string'},gitBranch:{type:'string'},contract:{type:'string'},
        role:{type:'string',enum:['feature','prerequisite']},from:{type:'string',description:'可选的已合入来源分支 ID'},
        dependsOn:{type:'array',items:{type:'string'},description:'追加分支级前置，填正式 ID 或新分支 key'},
        node:{type:'object',required:['title','goal','scope'],properties:{
          title:{type:'string'},goal:{type:'string',description:'可验证的验收标准'},scope:{type:'array',items:{type:'string'}}}}
      }}}
    },
    required:['action'],
    async run(args) {
      const result=await getRoadmap().changePlan(args);
      if (!result.description) return JSON.stringify(result);
      return [result.summary,result.description,...result.impacts,
        '项目 '+result.projectId+' · '+result.projectRoot+' · planId '+result.id+' · revision '+result.revision,
        result.kind==='undo'?'查看路线图 · 确认撤销 · 取消':'查看路线图 · 调整方案 · 确认变更 · 取消'].join('\n');
    },
  });

  registerTool({
    name: 'roadmap_save_module',
    description: '新增或编辑产品视角的开发模块/子目标，可填写模块名、开发方案和说明，并关联一个或多个 Git 分支；模块进度由关联分支节点自动汇总。',
    properties: {
      id: { type: 'string', description: '模块 id（编辑已有模块时传）' },
      name: { type: 'string', description: '模块名，例如 真实读取 / AI 处理 / UI 界面' },
      description: { type: 'string', description: '模块说明（可选）' },
      plan: { type: 'string', description: '开发方案简述（可选）' },
      branchIds: { type: 'array', items: { type: 'string' }, description: '要关联的现有分支 id 列表' },
    },
    async run(args) {
      const module = await getRoadmap().saveModule(args);
      return `开发模块 [${module.id}] ${module.name} 已保存，关联分支：${module.branchIds?.length ? module.branchIds.join('、') : '（无）'}。`;
    },
  });

  registerTool({
    name: 'roadmap_audit',
    description: '手动审计一个节点，对比 git diff 与节点允许范围。默认 notify_only 只标红提醒；可在参数里把策略切到 auto_retry 并设最大重试次数（0–10）。',
    properties: {
      branchId: { type: 'string', description: '分支 id' },
      nodeId: { type: 'string', description: '节点 id（可选，默认最近有审计的节点或下一个待执行节点）' },
      mode: { type: 'string', enum: ['notify_only', 'auto_retry'], description: '可选：同时切换审计模式' },
      maxRetries: { type: 'integer', description: '可选：同时设置最大自动重试次数（0–10）' },
    },
    required: ['branchId'],
    async run(args, parent) {
      const result = await getRoadmap().auditNode({ ...args, parent });
      const a = result.audit;
      const message = a.status === 'clean' ? '审计通过，没有发现越界或空改动。' : `审计警告：${a.anomalies.map((item) => [item.path, item.reason].filter(Boolean).join(' ')).join('；')}\n当前允许路径（Git 仓库根相对）：${Array.isArray(a.scope) ? a.scope.join('、') || '未额外限定' : String(a.scope ?? '未额外限定')}\n${a.scopePrefixWarning || a.scopeFormatWarning ? '请使用 roadmap_scope_repair 预览路径修复，待用户确认后重新审计。' : '请核对改动范围、提出修改并重新审计。'}`;
      const retry = result.retry ? ` 已触发自动重试（run ${result.retry.runId}）。` : '';
      return `${message}${retry}`;
    },
  });

  registerTool({
    name: 'roadmap_scope_repair',
    description: '预览已有节点允许路径修复（包括疑似重复项目目录前缀）。先 preview，把原路径、建议和歧义展示给用户。仅用户明确确认清单后 apply，传原始 before 与最终 scope。保留工作树和 Git 历史，重新审计，不自动验收。',
    properties: { action: { type: 'string', enum: ['preview', 'apply'] }, branchId: { type: 'string' }, nodeId: { type: 'string' }, previewToken: { type: 'string', description: 'preview 返回的标识，需原样传入（目录前缀修复）' },
      before: { type: 'array', items: { type: 'string' } }, scope: { type: 'array', items: { type: 'string' } }, confirm: { type: 'boolean' } },
    required: ['action', 'branchId', 'nodeId'],
    async run(args) {
      const service = getRoadmap();
      if (args.action === 'preview') return JSON.stringify(await service.getScopeRepairPreview(args));
      if (args.action !== 'apply' || args.confirm !== true || !Array.isArray(args.before) || !Array.isArray(args.scope))
        throw new Error('请先预览并在用户明确确认后提供 before、scope 和 confirm=true');
      return JSON.stringify(await service.repairNodeScope(args));
    },
  });

  registerTool({
    name: 'roadmap_auto_plan',
    description: '已有项目首次规划或重试用 generate，修改未确认草稿用 adjust + planId + instruction。用户明确确认才 confirm，仅认可方案时 dispatch=false。仅用户明确要求开发且已告知首批分支名称时才 dispatch=true 并传 startBranches。不得另建同一批手动分支。',
    properties: {
      revision:{type:'integer'},instruction:{type:'string'},startBranches:{type:'array',items:{type:'string'}},
      action: { type:'string',enum:['generate','adjust','confirm','cancel'], description: 'generate=生成预览；confirm=用户确认后落地；cancel=取消预览' },
      title: { type: 'string', description: '总目标标题（generate 时可省略，沿用现有总目标）' },
      objective: { type: 'string', description: '总目标说明/一句话需求（generate 可选）' },
      includeRepo: { type: 'boolean', description: '是否只读扫描仓库目录辅助规划（generate 可选，默认 true）' },
      planId: { type: 'string', description: '要确认或取消的预览方案 id' },
      dispatch: { type: 'boolean', description: 'confirm 时是否立即并行派发各分支首节点（可选，默认 false）' },
      confirmScopePrefix: { type: 'boolean', description: '预览有项目名重复警告时，仅用户明确确认保留仓库内同名子目录后传 true；否则先 adjust 修正路径' },
      model: { type: 'string', description: '显式覆盖规划器（generate）或派发（confirm）模型；省略则继承 DSH 当前默认模型' },
      provider: { type: 'string', description: '显式覆盖 Provider（可选，仅显式覆盖时使用）' },
      reasoningEffort: { type: 'string', description: '显式覆盖推理强度（可选，仅显式覆盖时使用）' },
    },
    required: ['action'],
    async run(args, parent) {
      if (['generate','adjust'].includes(args.action)) {
        if (args.action === 'adjust' && (!args.planId || !args.instruction?.trim())) throw new Error('调整需要 planId 和具体要求');
        const service = getRoadmap();
        const autoPlan = await service.generateAutoPlan(args);
        return planSummary({autoPlan,root:service.root,goal:{title:autoPlan.title}});
      }
      if (args.action === 'confirm') {
        if (!args.planId) throw new Error('确认 AI 方案前必须提供要确认的 planId，并确保用户已明确确认');
        if (args.dispatch === true) {
          const plan = (await getRoadmap().getState()).autoPlan;
          const ready = plan?.modules.filter(m=>!m.dependsOn.length).map(m=>m.branchName);
          if (!ready || JSON.stringify(ready) !== JSON.stringify(args.startBranches)) throw new Error('请先告知用户首批分支并按顺序传 startBranches');
        }
        const result = await getRoadmap().confirmAutoPlan({
          planId: args.planId, revision:args.revision, dispatch: args.dispatch === true, confirmScopePrefix: args.confirmScopePrefix, parent,
          model: args.model, provider: args.provider, reasoningEffort: args.reasoningEffort,
        });
        const branches = result.result?.branches ?? [];
        return `已按 AI 方案创建 ${branches.length} 个模块分支：${branches.map((b) => `${b.title}→${b.branchName}`).join('；')}。${args.dispatch ? ` 已启动 ${result.result.dispatches.filter(x=>x.ok).length} 条分支。${result.result.dispatches.filter(x=>x.error).map(x=>x.branchName+' '+x.error).join('、')}` : ' 尚未派发执行 Agent。'}`;
      }
      if (args.action === 'cancel') return `AI 方案预览已取消：${JSON.stringify(await getRoadmap().cancelAutoPlan(args))}`;
      throw new Error('action 只能是 generate、confirm 或 cancel');
    },
  });

  registerTool({
    name: 'roadmap_policy',
    description: '设置防跑偏审计策略：notify_only（默认，只提醒）或 auto_retry（发现异常自动重试，最多 maxRetries 次）。',
    properties: {
      mode: { type: 'string', enum: ['notify_only', 'auto_retry'], description: '审计模式' },
      maxRetries: { type: 'integer', description: '最大自动重试次数（0–10）' },
    },
    required: ['mode'],
    async run(args) {
      const audit = await getRoadmap().setAuditPolicy({ mode: args.mode, maxRetries: args.maxRetries });
      return `审计策略已设为 ${audit.mode}，最大自动重试 ${audit.maxRetries} 次。`;
    },
  });

  registerTool({
    name: 'roadmap_cold_restart',
    description: '冷重启当前分支节点：先把未提交改动自动打成 WIP 临时存档（refs/ai-roadmap/wip/...），在连续对话流插入醒目分割线，再开一个全新执行会话。旧聊天记录不压缩、不注入，新会话只注入总目标、分支目标、git diff 已改动文件清单和简要说明。',
    properties: {
      branchId: { type: 'string', description: '分支 id' },
      nodeId: { type: 'string', description: '节点 id' },
      note: { type: 'string', description: '给新执行会话的简要说明（可选）' },
    },
    required: ['branchId', 'nodeId'],
    async run(args, parent) {
      const run = await getRoadmap().coldRestart({ ...args, parent });
      return `冷重启已触发：分支 ${run.branchId} / 节点 ${run.nodeId}，新会话 ${run.childId || run.runId} 已启动。旧对话事件仍完整保留，分割线已插入。`;
    },
  });

  registerTool({
    name: 'roadmap_preview_merge',
    description: '生成分支合并预览：计算改动、检查冲突并给出 AI 风格摘要与合并建议。不会执行合并，冲突时也不会自动解决；用户必须到界面里确认后才会 Squash 合并。',
    properties: { branchId: { type: 'string', description: '分支 id' } },
    required: ['branchId'],
    async run(args) {
      const merge = await getRoadmap().previewMerge({ branchId: args.branchId });
      const action = merge.noChanges ? '确认交付（无改动）' : '确认 Squash 合并';
      return `合并预览 ${merge.id}：状态 ${merge.status}。${merge.summary}\n合并建议：${merge.recommendation}\n${merge.status === 'ready' ? `请用户到界面点击“${action}”完成交付。` : '当前不会自动合并，请先按建议处理。'}`;
    },
  });

  // DSH injects webServer independently of the tool registry. The route is
  // deliberately bound to this host plugin so the browser talks to the same
  // RoadmapService instance and the same serialized git queue.
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'prefix', path: API_PREFIX, auth: 'required',
      handler: async (req, res, peer) => { await handleHttp(req, res, peer); },
    }));
  });

  async function handleHttp(req, res, peer) {
    const send = (status, payload) => {
      if (res.headersSent || res.writableEnded) return;
      const body = JSON.stringify(payload);
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(body);
    };
    try {
      // DSH admits the Peer after source and credential verification.
      if (!peer || peer.signal?.aborted) return send(401, { ok: false, error: { code: 'UNAUTHENTICATED', message: '请登录 DSH 后重试' } });
      if (peer.principal?.kind !== 'owner') return send(403, { ok: false, error: { code: 'FORBIDDEN', message: '路线图仅供宿主所有者使用' } });
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const tail = url.pathname.slice(API_PREFIX.length) || '/';
      if (req.method === 'GET' && tail === '/state') {
        const manager = initRegistry();
        refreshServices();
        const query = {
          sessionId: url.searchParams.get('sessionId') || null,
          projectRoot: url.searchParams.get('projectRoot') || null,
          workspaceRoot: url.searchParams.get('workspaceRoot') || null,
        };
        await validateSession(query.sessionId);
        if (query.projectRoot) await manager.requireKnownRoot(query.projectRoot, url.searchParams.get('projectId'));
        query.workspaceRoot = workspaceForSessionId(query.sessionId);
        const boundRoot = query.sessionId ? await manager._readBinding(query.sessionId) : null;
        const resolved = await manager.resolve(query);
        if (resolved.root) await checkProject(resolved.root);
        // An explicit projectRoot is a read-only browse selection, independent
        // of the conversation binding. Without one an unbound conversation
        // stays neutral; browsing must not expose other projects' full data.
        const unbound = !resolved.root;
        const data = !unbound && resolved.service
          ? await withRoadmap(resolved.service, () => resolved.service.getState())
          : neutralRoadmapState();
        // Only the requested project needs Git facts. The selector needs
        // identity metadata and must never queue audits across every project.
        const allProjects = await manager.projectList(unbound ? null : resolved.root, query.sessionId, { metadataOnly: true });
        const projects = allProjects.filter((item) => item.initialized);
        const workspaceCandidates = allProjects.filter((item) => !item.initialized);
        const boundSessions = !unbound && resolved.root ? await manager.boundSessions(resolved.root) : [];
        const pendingBinding = manager.getPendingConflict(query.sessionId);
        if (query.sessionId && boundRoot !== await manager._readBinding(query.sessionId))
          throw new RoadmapError('CONFLICT', '项目关联已更新，请刷新状态');
        send(200, { ok: true, data: { ...data, projects, workspaceCandidates, boundSessions, boundRoot, sessionBound: !!boundRoot, pendingBinding, activeProjectId: unbound ? null : (projects.find((item) => item.root === resolved.root)?.id ?? null), bindingSource: unbound ? 'unbound' : resolved.source } });
        return;
      }
      if (req.method === 'GET' && tail === '/assets/style.css') {
        const css = await readFile(new URL('./client/style.css', import.meta.url));
        res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-store' });
        res.end(css);
        return;
      }
      if (req.method !== 'POST' || tail !== '/rpc') {
        send(404, { ok: false, error: { code: 'NOT_FOUND', message: '未知的路线图接口' } });
        return;
      }
      const contentType = String(req.headers['content-type'] || '');
      if (contentType.split(';')[0].trim().toLowerCase() !== 'application/json') {
        send(415, { ok: false, error: { code: 'BAD_REQUEST', message: 'Content-Type 必须是 application/json' } });
        return;
      }
      const raw = await readBody(req);
      let payload;
      try { payload = JSON.parse(raw); } catch {
        send(400, { ok: false, error: { code: 'BAD_REQUEST', message: '请求体不是合法 JSON' } });
        return;
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) || typeof payload.action !== 'string' ||
          (payload.input != null && (typeof payload.input !== 'object' || Array.isArray(payload.input))))
        throw new RoadmapError('BAD_REQUEST', '请求格式无效');
      const action = payload.action;
      if (!RPC_ACTIONS.has(action)) throw new RoadmapError('NOT_FOUND', '未知的路线图操作');
      const input = payload.input || {};
      const manager = initRegistry();
      refreshServices();
      const context = { sessionId: payload?.sessionId || null, workspaceRoot: payload?.workspaceRoot || null, projectRoot: payload?.projectRoot || null };
      if (input.projectRoot && context.projectRoot && normalizeRoot(input.projectRoot) !== normalizeRoot(context.projectRoot))
        throw new RoadmapError('CONFLICT','请求项目目录不一致');
      context.projectRoot ||= input.projectRoot || null;
      await validateSession(context.sessionId);
      if (context.projectRoot) {
        if (action === 'initializeProject') await checkProject(context.projectRoot,input.projectId);
        else await manager.requireKnownRoot(context.projectRoot,input.projectId);
        if (payload.projectId && payload.projectId !== input.projectId) await checkProject(context.projectRoot,payload.projectId);
      }
      if (action === 'initializeProject' && input.bindCurrent) {
        const bound = await manager._readBinding(context.sessionId);
        if (bound && bound !== context.projectRoot && payload.confirmCrossProject !== true)
          throw new RoadmapError('CROSS_PROJECT_CONFIRMATION','当前会话已有关联。请先明确解除关联或使用独立主对话。');
      }
      context.workspaceRoot = workspaceForSessionId(context.sessionId);
      if (action === 'chooseProjectDirectory') {
        let selected = '';
        try { selected = await chooseNativeFolder(); } catch (error) { throw Object.assign(new Error(error.message || '无法打开系统文件夹选择器'), { status: 500, code: 'FOLDER_PICKER_FAILED' }); }
        send(200, { ok: true, data: { path: selected } });
        return;
      }
      if (action === 'bindConversation') {
        const targetSession = String(input.targetSessionId || context.sessionId || '').trim();
        const targetRoot = input.projectRoot || context.projectRoot;
        if (!targetSession || !targetRoot) throw Object.assign(new Error('绑定主对话需要会话与项目根目录'), { status: 400, code: 'BAD_REQUEST' });
        await validateSession(targetSession);
        await manager.requireKnownRoot(targetRoot, input.projectId);
        await manager.bindSession(targetSession, targetRoot, { title: input.title });
        manager.setSelected(targetRoot);
        manager.clearPendingConflict(targetSession);
        send(200, { ok: true, data: { bound: true, projectRoot: manager.selectedRoot, sessionId: targetSession } });
        return;
      }
      if (action === 'unbindConversation') {
        const targetSession = String(input.targetSessionId || context.sessionId || '').trim();
        if (!targetSession) throw Object.assign(new Error('解除绑定需要会话 id'), { status: 400, code: 'BAD_REQUEST' });
        await validateSession(targetSession);
        const removed = await manager.unbindSession(targetSession, input.projectRoot || context.projectRoot || null);
        manager.clearPendingConflict(targetSession);
        send(200, { ok: true, data: { unbound: true, removed, sessionId: targetSession } });
        return;
      }
      const conversationBound = context.sessionId ? await manager._readBinding(context.sessionId) : null;
      const explicitSelfControl = action === 'setController'
        && String(input.sessionId || context.sessionId || '').trim() === context.sessionId;
      if (context.sessionId && !conversationBound && action !== 'initializeProject' && !explicitSelfControl && !BROWSE_READ_ACTIONS.has(action)) {
        // An unbound conversation must not gain project data or write into an
        // arbitrary project supplied by request parameters. bindConversation
        // and creating/initializing a project are the explicit paths.
        throw new RoadmapError('CONFLICT','当前对话暂不关联项目，不能执行项目操作。请先在项目关联选择器显式选择已有项目。');
      }
      if (!context.projectRoot && (action === 'initializeProject' || ['setController','clearController'].includes(action)))
        throw new RoadmapError('CONFLICT','必须指定项目目录');
      if (needsCrossProjectConfirmation(action, input)) {
        // A write RPC is often issued from a project other than the chat's
        // bound project. Check against the conversation binding without
        // performing the switch. A confirmed request still goes through the
        // ordinary explicit read resolution below, so it never borrows the
        // binding; only the explicit association RPCs above may change that.
        const writeScope = await manager.resolve({ ...context, forWrite: true, confirmSwitch: false });
        if (!context.projectRoot) {
          if (!writeScope.bound) throw new RoadmapError('CONFLICT','写操作需要明确项目或对话绑定');
          context.projectRoot = writeScope.root;
          await checkProject(writeScope.root,input.projectId);
        }
        if (writeScope.conflict && payload?.confirmCrossProject !== true) {
          throw new RoadmapError('CROSS_PROJECT_CONFIRMATION',
            `当前对话关联项目 ${writeScope.conflict.bound}，正在浏览并操作 ${writeScope.conflict.requested}。继续只会写入当前浏览项目，不会修改对话绑定或任何项目的主对话。`,
            { bound: writeScope.conflict.bound, requested: writeScope.conflict.requested });
        }
      }
      const resolved = await manager.resolve(context);
      if (!resolved.root) throw new RoadmapError('CONFLICT', '请明确选择项目');
      await checkProject(resolved.root, input.projectId || payload.projectId);
      // Sending/reporting work never borrows an ambient "current" agent. Only
      // the project's persisted controller identity can receive its reports or
      // act as its parent. An offline/missing controller stays offline/missing;
      // callers can re-designate one explicitly (setController).
      const activeController = await manager.getController(resolved.root);
      const scoped = ['getDiff','listBranchChanges','projectFiles','projectHealth','projectMetrics','exportReport','runLocalTests','approveNode','recordTestEvidence','confirmMerge','openProjectFolder'];
      if (scoped.includes(action)) {
        if (!context.sessionId || input.sessionId && input.sessionId !== context.sessionId ||
            !context.projectRoot || input.projectId !== projectId(resolved.root) || resolved.root !== normalizeRoot(context.projectRoot))
          throw new RoadmapError('CONFLICT','请从当前项目的有效对话重新打开。');
        if (['approveNode','runLocalTests','recordTestEvidence','confirmMerge','exportReport'].includes(action) &&
            (conversationBound !== resolved.root || activeController?.sessionId !== context.sessionId))
          throw new RoadmapError('CONFLICT','请回到此项目的主对话操作。');
      }
      const parent = activeController?.sessionId ? liveAgentForSession(activeController.sessionId) : null;
      if (action === 'setController') {
        const targetSession = String(input.sessionId || context.sessionId || '').trim();
        if (!targetSession) throw Object.assign(new Error('设为总控需要明确选择一个对话'), { status: 400, code: 'BAD_REQUEST' });
        await validateSession(targetSession);
        const controller = await manager.setController(targetSession, resolved.root, { title: input.title });
        manager.setSelected(resolved.root);
        send(200, { ok: true, data: { controller } });
        return;
      }
      if (action === 'clearController') {
        await manager.clearController(resolved.root);
        send(200, { ok: true, data: { controller: null } });
        return;
      }
      if (action === 'selectProject') {
        // Backwards-compatible browse-only response for older loaded clients.
        // It must not persist a selection or change a conversation binding.
      }
      if (action === 'dismissProjectConflict') {
        manager.clearPendingConflict(context.sessionId);
        send(200, { ok: true, data: { dismissed: true } });
        return;
      }
      const roadmap = resolved.service;
      if (action === 'renameProject') {
        const saved = await manager.renameProject(resolved.root, input.name);
        send(200, { ok: true, data: saved });
        return;
      }
      if (action === 'openProjectFolder') {
        const root = normalizeRoot(resolved.root);
        const target = normalizeRoot(input.target || root);
        const actual = await realpath(target);
        const relative = path.relative(await realpath(root), actual);
        if (relative || path.relative(target, root) || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep) || !(await stat(actual)).isDirectory())
          throw new RoadmapError('BAD_REQUEST', '只能打开当前项目内的真实目录');
        await projectFiles(roadmap,{...input,sessionId:context.sessionId,branchId:null,op:'open',path:'',editor:'explorer'});
        send(200, { ok: true, data: { opened: target } });
        return;
      }
      if (action === 'listBranchChanges') {
        const state = await roadmap.getState();
        const branch = state.branches.find((item) => item.id === input.branchId);
        if (!branch || branch.archived) throw Object.assign(new Error('找不到这个分支'), { status: 404, code: 'NOT_FOUND' });
        if (!roadmap._isMaterialized(branch)) {
          send(200, { ok: true, data: { branchId: branch.id, title: branch.title, worktreePath: null, paths: [] } });
          return;
        }
        await roadmap._assertWorktree(branch);
        const { statusEntries, diffStatus } = await import('./lib/git.js');
        const paths = new Set();
        try { for (const entry of await statusEntries(branch.worktreePath)) paths.add(entry.path); } catch { /* node may not be materialized yet */ }
        const start = branch.nodes?.[0]?.startSha || branch.baseSha;
        if (start) {
          try { for (const entry of await diffStatus(branch.worktreePath, start)) paths.add(entry.path); } catch { /* optional */ }
        }
        send(200, { ok: true, data: { branchId: branch.id, title: branch.title, worktreePath: branch.worktreePath, paths: [...paths].filter(isVisiblePath).sort() } });
        return;
      }
      const data = await withRoadmap(roadmap, async () => {
        switch (action) {
          case 'setGoal': return roadmap.setGoal(input);
          case 'createBranch': return roadmap.createBranch(input);
          case 'addNode': return roadmap.addNode(input);
          case 'getArtifact': return roadmap.getArtifact(input, context.sessionId);
          case 'getScopeRepairPreview': return roadmap.getScopeRepairPreview(input);
          case 'repairNodeScope': return roadmap.repairNodeScope(input);
          case 'updateBranch': return roadmap.updateBranch(input);
          case 'setBranchModel': return roadmap.setBranchModel(input);
          case 'setAuditPolicy': return roadmap.setAuditPolicy(input);
          case 'auditNode': return roadmap.auditNode({ ...input, parent });
          case 'projectFiles': return projectFiles(roadmap,{...input,sessionId:context.sessionId});
          case 'projectMetrics': return metrics(await roadmap.getState());
          case 'exportReport': return exportReport(roadmap,input,context.sessionId);
          case 'projectHealth': {
            const result=await health(roadmap);
            const linked=conversationBound===resolved.root;
            result.checks.push({id:'host',title:'DSH 接口',status:getService(ctx,'subagents')?'ok':'warning',detail:getService(ctx,'subagents')?'已通过宿主身份验证，分支执行接口可用':'分支执行服务尚未就绪'},
              {id:'binding',title:'对话关联',status:linked?'ok':'warning',detail:linked?'已关联当前项目':'仅浏览，不改变主对话'});
            return result;
          }
          case 'runLocalTests': return roadmap.runLocalTests({...input,requireBinding:true});
          case 'approveNode': return roadmap.approveNode({...input,requireBinding:true});
          case 'recordTestEvidence': return roadmap.recordTestEvidence({...input,requireBinding:true});
          case 'refreshBranchSummary': return roadmap.refreshBranchSummary({ ...input, parent });
          case 'coldRestart': return roadmap.coldRestart({ ...input, parent });
          case 'resetContext': return roadmap.resetContext({ ...input, parent });
          case 'postBranchMessage': return roadmap.postBranchMessage({ ...input, parent });
          case 'markReportsRead': return roadmap.markReportsRead(input);
          case 'saveStagePromptDraft': return roadmap.saveStagePromptDraft(input);
          case 'deferStageReport': return roadmap.deferStageReport(input);
          case 'requestStageRevision': return roadmap.requestStageRevision({ ...input, parent });
          case 'continueStage': return roadmap.continueStage({ ...input, parent });
          case 'routeRequirements':
          case 'changePlan': return roadmap.changePlan(input);
          case 'previewMerge': return roadmap.previewMerge(input);
          case 'confirmMerge': return roadmap.confirmMerge(input);
          case 'getDiff': return roadmap.getDiff(input);
          case 'dispatchNode': return roadmap.dispatchNode({ ...input, parent });
          case 'createVersion': return roadmap.createVersion(input);
          case 'selectVersion': return roadmap.selectVersion(input);
          case 'saveModule': return roadmap.saveModule(input);
          case 'generateAutoPlan': return roadmap.generateAutoPlan(input);
          case 'confirmAutoPlan': return roadmap.confirmAutoPlan({ ...input, parent });
          case 'cancelAutoPlan': return roadmap.cancelAutoPlan(input);
          case 'initializeProject': {
            let info;
            try { info = await stat(resolved.root); } catch { throw Object.assign(new Error('项目目录不存在，请选择一个已存在的文件夹'), { status: 400, code: 'BAD_REQUEST' }); }
            if (!info.isDirectory()) throw Object.assign(new Error('项目路径不是文件夹'), { status: 400, code: 'BAD_REQUEST' });
            return manager.initialize(resolved.root, {...input, controllerSession:context.sessionId});
          }
          case 'selectProject': return { root: resolved.root };
          default: throw Object.assign(new Error(`未知操作：${String(action)}`), { status: 404, code: 'NOT_FOUND' });
        }
      });
      send(200, { ok: true, data });
    } catch (error) {
      const failure = toErrorPayload(error);
      send(failure.status, { ok: false, error: failure.error });
    }
  }
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new RoadmapError('BAD_REQUEST','请求体过大'), {status:413}));
        chunks.length = 0;
        return;
      }
      if (size <= limit) chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
