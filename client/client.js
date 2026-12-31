window.__ModuleLoader__.load({
  id: '@local/ai-roadmap',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef, useCallback } = React;

    const API = '/ai-roadmap-api';
    const PANEL_ID = 'ai-roadmap';
    // The conversation dock reports the currently mounted session id. Both the
    // main panel and the dock share this tiny module-scoped mailbox.
    const LIVE = { sessionId: null, listeners: new Set() };
    // Filled from DSH's own client services in apply(ctx): the session catalog
    // gives bound conversations their real titles, and uiWorkspace performs the
    // actual window switch without routing through a new browser page.
    const BRIDGE = { sessions: null, uiWorkspace: null };
    function setLiveSession(sessionId) {
      const next = sessionId || null;
      if (LIVE.sessionId === next) return;
      LIVE.sessionId = next;
      for (const listener of LIVE.listeners) { try { listener(next); } catch { /* ignore */ } }
    }
    function useLiveSession() {
      const [sessionId, setSessionId] = useState(LIVE.sessionId);
      useEffect(() => {
        LIVE.listeners.add(setSessionId);
        setSessionId(LIVE.sessionId);
        return () => LIVE.listeners.delete(setSessionId);
      }, []);
      return sessionId;
    }
    function sessionSnapshot() {
      try { return BRIDGE.sessions?.list?.getSnapshot?.() || null; } catch { return null; }
    }
    function sessionLabel(id, fallback) {
      const row = sessionSnapshot()?.byId?.[id];
      return row?.displayTitle || row?.title || fallback || `主对话 ${short(id, 14)}`;
    }
    const STATUS_LABEL = { pending: '待开始', running: '执行中', review: '待审查', blocked: '受阻', done: '已验收' };
    const MERGE_LABEL = { ready: '可以合并', blocked: '前置阻塞', conflict: '有冲突', merged: '已合并' };
    const PROMPT_MODE = { fresh: '首轮开工', retry: '纠偏重试', cold_restart: '冷重启 · 全新会话', message: '分支补充消息', revision: '提出修改', next_stage: '用户确认的下一阶段', nextStage: '下一阶段', redispatch: '重新派发' };
    const ACCENTS = ['#0f766e', '#b45309', '#6d28d9', '#1d4ed8', '#be123c', '#4d7c0f'];
    const EXAMPLE_GOAL = '请先调用 roadmap_state。然后用 roadmap_goal 把我的总目标设为「把当前项目做成可交付的 MVP」，再用 roadmap_create_branch 创建两条并行分支。每条分支写清：目标、方案、现状摘要、下一步目标，并各自添加一个可验收的执行节点。';
    const EXAMPLE_BRANCH = '请调用 roadmap_create_branch，基于当前总目标开两条并行分支，分别补充方案、现状摘要和下一步目标，并给每条分支添加一个边界清晰的节点。';
    const MODEL_OPTIONS = [
      ['deepseek-account/deepseek-flash', '临时 · DeepSeek V4.1 Flash'],
      ['__custom__', '临时 · 自定义模型…'],
    ];
    const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ESC_MAP[char]);
    const basename = (value) => String(value || '').split(/[\\/]/).filter(Boolean).pop() || value || '';
    const scopePrefixMessages = (root, scope) => {
      const name = basename(root);
      return (scope || []).map(value=>String(value).trim().replace(/\\/g, '/').replace(/^\.\//, '')).filter(value => value.split('/')[0].toLowerCase() === name.toLowerCase() && value.includes('/'))
        .map(value => `「${value}」疑似重复项目目录名。仅在仓库内确实有意使用同名子目录时保留。`);
    };
    const confirmScopePrefixes = (root, scope) => {
      const warnings = scopePrefixMessages(root, scope);
      return !warnings.length || window.confirm(warnings.join('\n') + '\n确认保留这些 Git 仓库根相对路径？如需修正，请取消并先调整方案。');
    };
    const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
    const labelOfNode = (branch, nodeId) => branch?.nodes?.find((node) => node.id === nodeId)?.title || nodeId || '';
    const clipText = (value, limit = 22) => {
      const text = String(value || '').replace(/\s+/g, ' ').trim();
      return text.length > limit ? `${text.slice(0, Math.max(1, limit - 1))}…` : text;
    };
    function looksLikeNewProjectIdea(value) {
      const text = String(value || '').replace(/\s+/g, ' ').trim();
      if (text.length < 8 || text.startsWith('/') || text.startsWith('@')) return false;
      if (/(为什么|怎么回事|如何排查|帮我看看|帮我检查|修复|审查一下|解释一下)/.test(text) && !/(新项目|从零|从头|开发一个|开发一款|做一个|做一款|搭建一个)/.test(text)) return false;
      if (/(新项目|从零开始|从头开始|立项|做一个|做一款|做一套|开发一个|开发一款|开发一套|搭建一个|搭建一款|设计一个|实现一个|打造一个|写一个)[^。\n]{0,50}(软件|工具|应用|插件|网站|系统|平台|游戏|App|服务|产品|MVP|新功能)/i.test(text)) return true;
      return /(?:我想|我想要|打算|准备|计划)(?:做|开发|创建|打造|搭建|写)[^。\n]{1,62}(?:软件|工具|应用|插件|网站|系统|平台|游戏|产品|功能|程序)/i.test(text);
    }
    function ideaTitleFrom(value) {
      const first = String(value || '').split(/[。！？!\n]/)[0].trim();
      const cleaned = first
        .replace(/^(?:请)?(?:帮我|我(?:想|要|打算|准备)?)?\s*(?:做|开发|创建|打造|搭建|实现|设计|制作|写)(?:一个|一款|一套|个)?\s*/i, '')
        .replace(/^(?:新项目|新功能)[：:，,\s]*/i, '')
        .trim();
      return clipText(cleaned || first || '新项目', 52);
    }

    // The roadmap is a native DSH sidebar view. Clicking its real sidebar
    // button is the supported way to switch back to it from a conversation.
    async function openRoadmapView() {
      const findRoadmap = () => Array.from(document.querySelectorAll('button,[role="button"],a'))
        .find((node) => (node.textContent || '').trim() === 'AI 路线图');
      let button = findRoadmap();
      if (!button) {
        // The native sidebar can be collapsed. Open it first, then click the
        // real roadmap entry it renders (never fake a route in plugin state).
        const opener = Array.from(document.querySelectorAll('button'))
          .find((node) => /打开侧边栏|展开侧边栏/.test(node.getAttribute('aria-label') || ''));
        if (!opener) return false;
        opener.click();
        button = await new Promise((resolve) => {
          let tries = 0;
          const look = () => {
            const found = findRoadmap();
            if (found) resolve(found);
            else if (++tries < 12) setTimeout(look, 80);
            else resolve(null);
          };
          setTimeout(look, 80);
        });
      }
      if (!button) return false;
      button.click();
      return true;
    }

    function fmtTime(iso, withYear = false) {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return '';
      const pad = (n) => String(n).padStart(2, '0');
      return `${withYear ? `${d.getFullYear()}/` : ''}${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
    function fmtClock(iso) {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return '';
      return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
    }
    function fullTime(iso) {
      const d = new Date(iso);
      return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('zh-CN', { hour12: false });
    }
    function short(value, length = 8) { return String(value || '').slice(0, length); }

    function statusPill(status) {
      const label = STATUS_LABEL[status] || status;
      return `<span class="ar-status-pill st-${esc(status)}"><i></i>${esc(label)}</span>`;
    }

    const BRANCH_TONES = {
      idle: { label: '未开始', color: '#74877d' },
      running: { label: '正在运行', color: '#b56b14' },
      review: { label: '测试中', color: '#2d70a1' },
      merged: { label: '已合并', color: '#2c7a57' },
      fix: { label: '修复中', color: '#b86212' },
      blocked: { label: '受阻', color: '#a84333' },
      developing: { label: '开发中', color: '#2d70a1' },
      stale: { label: '测试已过期', color: '#b56b14' },
      mergeable: { label: '可合入', color: '#2c7a57' },
    };
    const ACCEPTANCE_TONE = {
      not_started: 'idle', developing: 'developing', awaiting_acceptance: 'review',
      test_stale: 'stale', mergeable: 'mergeable', delivered: 'merged', blocked: 'blocked',
    };
    function branchState(branch) {
      // A confirmed plan is logical state, not a promise that Git resources
      // already exist. Show the truthful readiness instead of "not started"
      // or "running" until the first real dispatch materializes this branch.
      if (branch?.acceptance?.status !== 'blocked' && branch?.status !== 'merged' && branch?.materialized === false && branch?.readiness?.state) {
        const waiting = branch.readiness.state === 'waiting';
        return {
          tone: 'idle',
          label: `${waiting ? '等待前置' : '可开工'} · 未创建 Git`,
          color: waiting ? '#6d4aa3' : '#2c7a57',
        };
      }
      // Acceptance is evidence-first and derived by the host from local Git.
      // The old heuristic remains only as a fallback for old state snapshots.
      const acceptance = branch?.acceptance;
      if (acceptance?.status) {
        const tone = ACCEPTANCE_TONE[acceptance.status] || 'idle';
        return { tone, ...BRANCH_TONES[tone], label: acceptance.label || BRANCH_TONES[tone].label };
      }
      const nodes = Array.isArray(branch?.nodes) ? branch.nodes : [];
      const states = nodes.map((node) => node.status);
      if (branch?.status === 'merged' || branch?.merge?.status === 'merged') return { tone: 'merged', ...BRANCH_TONES.merged };
      if (branch?.alert || branch?.merge?.status === 'conflict' || states.includes('blocked')) return { tone: 'blocked', ...BRANCH_TONES.blocked };
      const isFork = Boolean(branch?.parentId) || /^(fix|hotfix)\//i.test(String(branch?.gitBranch || ''));
      if (isFork) return { tone: 'fix', ...BRANCH_TONES.fix };
      if (states.includes('running')) return { tone: 'running', ...BRANCH_TONES.running };
      if (states.includes('review')) return { tone: 'review', ...BRANCH_TONES.review };
      if (states.length && states.every((state) => state === 'done')) return { tone: 'review', label: '待合并', color: BRANCH_TONES.review.color };
      if (states.includes('done')) return { tone: 'running', label: '进行中', color: BRANCH_TONES.running.color };
      return { tone: 'idle', ...BRANCH_TONES.idle };
    }
    function branchDeliverable(branch) {
      const line = String(branch?.goal || '').split(/\r?\n/).map((part) => part.trim()).find(Boolean) || '';
      return line.replace(/^(交付物|交付|目标)\s*[：:]\s*/, '') || branch?.title || '';
    }
    function branchStatePill(branch) {
      const state = branchState(branch);
      return `<span class="ar-branch-state tone-${state.tone}"><i></i>${esc(state.label)}</span>`;
    }

    async function api(path, init) {
      let response;
      try {
        response = await fetch(`${API}${path}`, { cache: 'no-store', credentials: 'same-origin', ...(init || {}), headers: { ...(init?.headers || {}) } });
      } catch (error) {
        throw new Error(`无法连接路线图服务：${error?.message || error}`);
      }
      if (response.status === 401 || response.status === 403) throw new Error('DSH 身份验证失败，请重新登录宿主或使用所有者会话。');
      let payload;
      try { payload = await response.json(); } catch { throw new Error(`路线图服务返回了非 JSON 响应（HTTP ${response.status}）`); }
      if (!response.ok || !payload?.ok) {
        const failure = new Error(payload?.error?.message || `请求失败（HTTP ${response.status}）`);
        failure.code = payload?.error?.code;
        failure.details = payload?.error?.details;
        throw failure;
      }
      return payload.data;
    }
    async function rootRpc(action, input, options = {}) {
      const payload = input || {};
      return api('/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, input: payload, sessionId: options.sessionId ?? LIVE.sessionId ?? undefined, projectRoot: payload.projectRoot || payload.root || undefined, confirmCrossProject: options.confirmCrossProject === true }) });
    }
    const rpc = rootRpc;
    const BROWSE_STORAGE_KEY = 'ai-roadmap.browse-project-root.v1';
    function readStoredBrowseRoot() {
      try { return String(window.localStorage?.getItem(BROWSE_STORAGE_KEY) || '').trim() || null; } catch { return null; }
    }
    // The top switcher owns only the project being viewed. This is separate
    // from LIVE.sessionId's persisted conversation binding in project-registry.
    const BROWSE = { root: readStoredBrowseRoot() };
    const UNBOUND_PROJECT = '__unbound_project__';
    const BINDING_CHANGED_EVENT = 'ai-roadmap:binding-changed';
    function announceBindingChanged(sessionId) {
      try {
        window.dispatchEvent(new CustomEvent(BINDING_CHANGED_EVENT, { detail: { sessionId: sessionId || null } }));
      } catch { /* older DOM hosts can still pick up the next state poll */ }
    }
    const EXPLICIT_ASSOCIATION_ACTIONS = new Set([
      'bindConversation', 'unbindConversation', 'setController', 'clearController', 'dismissProjectConflict',
    ]);
    const BROWSE_UI_RESET = {
      drawerId: null, drawerTab: 'overview', dialog: null, view: { zoom: 1, x: 0, y: 0 },
      composerModel: '', page:'map',initial:null,health:null,outlineOpen: false, autoPlanHidden: [],
    };
    function rememberBrowseRoot(root) {
      const next = String(root || '').trim();
      if (!next) return;
      BROWSE.root = next;
      try { window.localStorage?.setItem(BROWSE_STORAGE_KEY, next); } catch { /* keep the in-memory choice */ }
    }
    function roadmapStatePath(projectRoot, sessionId = LIVE.sessionId, workspaceRoot = null) {
      const query = new URLSearchParams();
      if (sessionId) query.set('sessionId', sessionId);
      if (projectRoot) query.set('projectRoot', projectRoot);
      if (workspaceRoot) query.set('workspaceRoot', workspaceRoot);
      const text = query.toString();
      return `/state${text ? `?${text}` : ''}`;
    }
    async function getState(projectRoot = null, options = {}) {
      return api(roadmapStatePath(projectRoot, options.sessionId ?? LIVE.sessionId, options.workspaceRoot || null), options.signal ? { signal: options.signal } : undefined);
    }
    const GRAPH_VIEW_KEY = 'ai-roadmap.graph-views.v1';
    function savedGraphView(key, value) {
      if (!key) return null;
      try {
        const views = JSON.parse(window.localStorage?.getItem(GRAPH_VIEW_KEY) || '{}');
        if (value) {
          delete views[key]; views[key] = value;
          const entries = Object.entries(views).slice(-24);
          window.localStorage?.setItem(GRAPH_VIEW_KEY, JSON.stringify(Object.fromEntries(entries)));
        }
        const view = views[key];
        return view && Number.isFinite(view.x) && Number.isFinite(view.y) && Number.isFinite(view.zoom) && view.zoom >= 0.25 && view.zoom <= 2.4 ? view : null;
      } catch { return null; }
    }

    function createRoadmapStateGate() {
      let generation = 0;
      let active = null;
      let activeRoot = null;
      let activeRead = null;
      const abortActive = () => {
        const controller = active;
        active = null;
        activeRoot = null;
        activeRead = null;
        if (controller) { try { controller.abort(); } catch { /* already closed */ } }
      };
      const isCurrent = (ticket) => !!ticket && ticket.generation === generation && !ticket.signal.aborted;
      return {
        isCurrent,
        invalidate() { generation += 1; abortActive(); },
        read(projectRoot, fetcher = getState) {
          const root = projectRoot || null;
          // A slow project-list/state read can outlive the 2.6s refresh timer.
          // Refresh calls for the same project join it instead of aborting it
          // and replacing it with an identical slow request forever. A
          // different project, invalidation, or a later read still supersedes.
          if (activeRead && activeRoot === root && !active?.signal.aborted) return activeRead;
          abortActive();
          const ticket = { generation: ++generation, signal: { aborted: false } };
          if (typeof AbortController === 'function') {
            active = new AbortController();
            ticket.signal = active.signal;
          }
          let pending;
          try { pending = Promise.resolve(fetcher(projectRoot || null, { signal: ticket.signal })); }
          catch (error) { pending = Promise.reject(error); }
          const read = pending.then(
            (next) => (isCurrent(ticket) ? next : null),
            (error) => {
              if (!isCurrent(ticket) || ticket.signal.aborted) return null;
              throw error;
            },
          );
          activeRoot = root;
          activeRead = read;
          const clear = () => {
            if (ticket.generation === generation) { active = null; activeRoot = null; activeRead = null; }
          };
          read.then(clear, clear);
          return read;
        },
      };
    }
    function bindRoadmapDomChange(root, handler) {
      if (!root || typeof root.addEventListener !== 'function') return () => {};
      root.addEventListener('change', handler);
      return () => root.removeEventListener('change', handler);
    }

    async function copyText(text) {
      try {
        if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
      } catch { /* fall through to the legacy copy path */ }
      try {
        const area = document.createElement('textarea');
        area.value = text; area.setAttribute('readonly', ''); area.style.position = 'fixed'; area.style.opacity = '0';
        document.body.appendChild(area); area.select();
        const ok = document.execCommand('copy'); area.remove(); return ok;
      } catch { return false; }
    }

    const BRAND_SVG = `<svg viewBox="0 0 40 40" width="40" height="40" aria-hidden="true"><defs><linearGradient id="ar-brand-grad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0f766e"/><stop offset="1" stop-color="#0d4f4a"/></linearGradient></defs><rect x="1.5" y="1.5" width="37" height="37" rx="12" fill="url(#ar-brand-grad)"/><path d="M10 26.5c0-8.5 8.5-5 10.8-10.4C23.2 10.3 27 10 30 11" fill="none" stroke="#f7f4eb" stroke-width="2.1" stroke-linecap="round"/><circle cx="10" cy="26.5" r="3" fill="#f2b45f"/><circle cx="20.8" cy="16.1" r="2.5" fill="#f7f4eb"/><circle cx="30" cy="11" r="2.2" fill="#f7f4eb"/><circle cx="26" cy="28.5" r="2.4" fill="none" stroke="#f7f4eb" stroke-width="1.8"/><path d="M12.5 26.5h11" stroke="#f7f4eb" stroke-width="1.5" stroke-dasharray="2 4" stroke-linecap="round"/></svg>`;

    // ---------------------------------------------------------------------
    // Data → HTML. Every dynamic value is escaped here. The component keeps
    // the dashboard as an HTML string so it can stay dependency-free; clicks,
    // form submits and keyboard events are delegated from the React root.
    // ---------------------------------------------------------------------
    function renderTop(s) {
      const goal = s.goal;
      const audit = s.audit;
      const p = s.progress;
      const red = s.redCount || 0;
      const versions = s.versions || [];
      const archived = s.currentVersion?.status === 'archived';
      const projects = s.projects || [];
      const auditControls = goal ? `<div class="ar-audit-box" title="节点执行结束后自动对比 git diff 与当前节点目标。">
        <span class="ar-audit-label">审计</span>
        <div class="ar-audit-seg" role="group" aria-label="偏差审计模式">
          <button type="button" class="ar-audit-option ${audit.mode === 'notify_only' ? 'is-active' : ''}" data-action="set-audit-mode" data-mode="notify_only" aria-pressed="${audit.mode === 'notify_only'}" ${archived ? 'disabled' : ''}>仅提醒</button>
          <button type="button" class="ar-audit-option ${audit.mode === 'auto_retry' ? 'is-active' : ''}" data-action="set-audit-mode" data-mode="auto_retry" aria-pressed="${audit.mode === 'auto_retry'}" ${archived ? 'disabled' : ''}>自动重试</button>
        </div>
        ${audit.mode === 'auto_retry' ? `<span class="ar-retry-step"><button type="button" data-action="audit-step" data-step="-1" aria-label="减少最大重试次数" ${archived || audit.maxRetries <= 0 ? 'disabled' : ''}>−</button><span>上限 <b>${Number(audit.maxRetries)}</b> 次</span><button type="button" data-action="audit-step" data-step="1" aria-label="增加最大重试次数" ${archived || audit.maxRetries >= 10 ? 'disabled' : ''}>＋</button></span>` : ''}
      </div>` : '';
      const projectOptions = projects.filter((item) => item.initialized !== false);
      if (s.initialized && !projectOptions.some((item) => item.root === s.root)) projectOptions.push({ root: s.root, name: basename(s.root), initialized: true });
      const browsingOther = !!(s.sessionBound && s.boundRoot && s.root && s.boundRoot !== s.root);
      const browsingUnbound = s.sessionBound === false && !!s.root;
      const browseNote = browsingOther
        ? `<span class="ar-browse-note" data-browse-note title="顶部切换只改变当前浏览项目，不修改当前对话绑定或任何项目的主对话">仅浏览 · 对话仍关联「${esc(basename(s.boundRoot))}」</span>`
        : browsingUnbound ? '<span class="ar-browse-note" data-browse-note title="当前对话未关联项目；这里只查看路线图，不会建立绑定或获得写入权限">仅浏览 · 当前对话未关联项目</span>' : '';
      const bound = (s.boundSessions || []).filter((item) => item?.id);
      const currentBound = bound.some((item) => item.id === LIVE.sessionId);
      const bindMenu = `<optgroup label="主对话与关联对话"><option value="__new_chat__">＋ 为此项目新建主对话</option><option value="__pick_session__">选择已有对话关联</option>${currentBound && s.controller?.sessionId !== LIVE.sessionId ? '<option value="__set_main__">将当前对话设为主对话</option>' : ''}${currentBound ? '<option value="__unbind__">解除当前对话绑定</option>' : ''}</optgroup>`;
      // Only the explicitly assigned controller owns reports and stage
      // continuations. Associations are discovery links, never a fallback
      // recipient when the controller is missing or offline.
      const primaryBound = s.controller?.sessionId
        ? { id: s.controller.sessionId, title: s.controller.title || bound.find((item) => item.id === s.controller.sessionId)?.title || '' }
        : null;
      const boundMenu = bound.map((item) => {
        const label = clipText(sessionLabel(item.id, item.title), 28);
        return `<option value="${esc(item.id)}">切换 · ${esc(label)}</option>`;
      }).join('');
      const jump = primaryBound
        ? `<span class="ar-anchor-jump-wrap"><button type="button" class="ar-anchor-jump" data-action="return-main-session" data-session="${esc(primaryBound.id)}" title="打开项目主对话：${esc(sessionLabel(primaryBound.id, primaryBound.title))}"><b>回到主对话 ↗</b><small>${esc(clipText(sessionLabel(primaryBound.id, primaryBound.title), 16))}</small></button><select class="ar-anchor-jump-select" data-bound-session-select aria-label="项目主对话与关联对话管理" title="主对话负责接收阶段汇报；普通关联对话只用于查看与讨论"><option value="" selected>管理关联 ▾</option>${boundMenu}${bindMenu}</select></span>`
        : `<span class="ar-anchor-jump-wrap"><select class="ar-anchor-jump-select ar-anchor-jump-empty" data-bound-session-select aria-label="项目主对话与关联对话管理" title="尚未指定接收汇报的主对话；阶段汇报只会保存在项目状态"><option value="" selected>未指定主对话 · ${bound.length} 条关联</option>${boundMenu}${bindMenu}</select></span>`;
      const status = s.planning?.status;
      const ready = startable(s);
      const actionButton = (label, action, branch = '') => '<button type="button" class="ar-btn ar-btn-ai ar-btn-primary-ar" data-action="' + action + '" data-branch="' + esc(branch) + '"' + (action ? '' : ' disabled') + '>' + label + '</button>';
      const review = s.branches.find(b => !b.archived && b.nodes.some(n=>n.status === 'review'));
      const running = s.branches.find(b => !b.archived && b.nodes.some(n=>n.status === 'running'));
      const primary = s.changes?.draft ? actionButton(s.changes.draft.kind==='undo'?'查看撤销预览':'查看规划差异','change-open') : archived ? '' : s.autoPlan ? actionButton('确认开发方案','auto-plan-open')
        : status === 'generating' ? actionButton('查看规划进度','auto-plan-progress')
        : status === 'empty' ? actionButton('补充项目需求','edit-goal')
        : status !== 'confirmed' && !s.branches.length ? actionButton(status === 'failed' ? '重新尝试' : '生成规划','auto-plan-start')
        : red ? actionButton('查看问题','show-issues')
        : review ? actionButton('查看待验收','open-branch',review.id)
        : running ? actionButton('查看运行任务','open-branch',running.id)
        : ready.length ? actionButton(ready.length === s.branches.length || !s.branches.some(b=>b.materialized) ? '开始开发' : '启动可开发分支','start-ready')
        : s.branches.length && s.branches.every(b=>b.status === 'merged') ? actionButton('最终验收','show-plan')
        : actionButton('查看方案','show-plan');
      const versionHistory = goal ? `<div class="ar-more-block"><span class="ar-more-label">版本与路线</span><div class="ar-more-version-list">${versions.map((v) => `<button type="button" class="ar-more-version ${v.id === s.currentVersionId ? 'is-current' : ''} ${v.status === 'archived' ? 'is-archived' : ''}" data-action="select-version" data-version="${esc(v.id)}" title="${esc(v.title || v.label)} · ${v.status === 'archived' ? '已归档只读' : '进行中'}">${esc(v.label)} <small>${v.status === 'archived' ? '归档 ✓' : '当前 ●'}</small></button>`).join('')}<button type="button" class="ar-more-version ar-more-new-version" data-action="new-version" ${archived ? 'disabled' : ''}>＋ 新版本</button></div></div>` : '';
      return `<header class="ar-anchor">
        <div class="ar-anchor-row ar-anchor-row-simple">
          <div class="ar-anchor-left">
            <span class="ar-top-group ar-top-project"><span class="ar-top-caption">项目</span><label class="ar-project-switch"><select data-project-select aria-label="切换浏览项目" title="项目切换器 · 只切换当前浏览项目，不修改对话绑定">${!s.initialized && !projectOptions.length ? '<option value="" selected disabled>选择项目</option>' : ''}${projectOptions.map((item) => `<option value="${esc(item.root)}" ${item.root === s.root ? 'selected' : ''}>${esc(item.name || basename(item.root))}</option>`).join('')}<option value="__init_project__">＋ 新建 / 初始化项目…</option></select></label>${browseNote}<button type="button" class="ar-project-mini" data-action="new-project" title="新建项目或初始化其他目录">＋ 新建项目</button><button type="button" class="ar-project-mini is-icon" data-action="rename-project" title="重命名当前项目" aria-label="重命名当前项目">改名</button></span>
            ${jump}
            ${goal ? `<span class="ar-anchor-goal-label">总目标</span><b class="ar-anchor-goal-text" title="${esc(goal.title)}：${esc(goal.objective || '')}">${esc(goal.title)}</b>` : '<span class="ar-anchor-goal-label">总目标</span><b class="ar-anchor-goal-text">未设定</b>'}
            ${goal && s.currentVersion?.label ? `<span class="ar-current-version" title="${esc(s.currentVersion.title || '当前版本')}">${esc(s.currentVersion.label)} ${archived ? '· 只读' : ''}</span>` : ''}
          </div>
          <div class="ar-anchor-right ar-anchor-actions">
            ${goal ? `<div class="ar-anchor-progress" title="当前版本独立进度"><div class="ar-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${p.percent}" aria-label="当前版本进度"><div class="ar-progress-fill" style="width:${clamp(p.percent, 0, 100)}%"></div></div><strong>${p.percent}%</strong><span>${p.done}/${p.total}</span></div>${red ? `<button type="button" class="ar-red-chip has-red" data-action="show-issues" aria-label="查看 ${red} 个红点"><span class="ar-red-dot"></span><b>${red}</b></button>` : `<span class="ar-red-chip is-zero" title="没有红点"><span class="ar-red-dot"></span>0</span>`}` : ''}
            ${primary}
            <details class="ar-more-menu">
              <summary class="ar-more-trigger" aria-label="更多操作">更多操作 <span class="ar-more-caret" aria-hidden="true">▾</span></summary>
              <div class="ar-more-pop" role="menu">
                ${goal ? `<div class="ar-more-block ar-more-links"><button type="button" class="ar-more-item" data-action="show-plan"><span>全局方案</span><small>看路线与取舍</small></button><button type="button" class="ar-more-item" data-action="edit-goal" ${archived ? 'disabled' : ''}><span>编辑总目标</span><small>改终点与方向</small></button>${archived ? '' : `<button type="button" class="ar-more-item" data-action="new-branch"><span>＋ 新建分支</span><small>从主线开一条并行路线</small></button><button type="button" class="ar-more-item" data-action="new-module"><span>＋ 新建模块</span><small>手工补充结果模块</small></button>`}</div>` : ''}
                ${versionHistory}
                ${goal ? `<div class="ar-more-block"><span class="ar-more-label">审计策略</span>${auditControls}</div>` : ''}
                <div class="ar-more-block ar-more-last"><button type="button" class="ar-more-item ar-more-refresh" data-action="refresh"><span>刷新路线图</span><small>重新读取本地状态</small></button><span class="ar-more-source"><code>.ai-roadmap/</code> · Git</span></div>
              </div>
            </details>
          </div>
        </div>
      </header>`;
    }

    function renderOnboarding(s) {
      return `<main class="ar-main ar-onboarding ar-onboarding-ai">
        <section class="ar-ai-start">
          <div class="ar-eyebrow"><span>AI 路线规划</span><span class="ar-eyebrow-rule"></span><span class="ar-overall-code">GOAL → ROADMAP</span></div>
          <h1>先说目标，<em>AI 替你拆路。</em></h1>
          <p>写下一个可交付的终点。AI 会读取仓库目录，把它拆成按实际功能与依赖划分的开发分支和首个可执行节点；确认前不会改动任何文件。</p>
          <form data-form="auto-plan-start" class="ar-ai-start-form">
            <label class="ar-field"><span class="ar-field-label">总目标</span><input class="ar-input ar-input-hero" name="title" data-autofocus required maxlength="180" autocomplete="off" placeholder="例如：做一款自动读取本地信息并由 AI 整理生成日程的软件" value="${esc(s?.goal?.title || '')}"></label>
            <label class="ar-field"><span class="ar-field-label">补充说明 <span class="ar-optional">可选</span></span><textarea class="ar-textarea" name="objective" rows="3" placeholder="给谁用、有哪些关键场景、怎样算达成。">${esc(s?.goal?.objective || '')}</textarea></label>
            <div class="ar-ai-start-actions"><button type="submit" class="ar-btn ar-btn-ai ar-btn-large">生成规划草稿</button><span class="ar-ai-start-note">由 DSH 当前默认模型生成 · 确认仅保存逻辑路线，开工时创建 Git 资源</span></div>
          </form>
          <details class="ar-manual-fold"><summary>手动入口 · 自己填写目标与分支</summary><div class="ar-manual-fold-body"><button type="button" class="ar-mini-btn" data-action="edit-goal">填写详细目标 →</button><span>只想手动管理？仍可从顶部锚点设置目标后逐步创建分支与模块。</span></div></details>
        </section>
      </main>`;
    }

    const CARD_W = 282;
    const CARD_H = 158;
    const COL_GAP = 80;
    const ROW_GAP = 64;
    const GRAPH_PAD = 24;
    const HUB_W = 172;
    const HUB_H = 130;
    const HUB_GAP = 40;
    const MILESTONE_W = 252;
    const MILESTONE_GAP = 48;
    const GRAPH_MIN_AUTO_ZOOM = 0.62;
    const DETOUR_LANE_STEP = 18;

    function branchPrecedenceEdges(branches, byId) {
      const edges = [];
      const seen = new Set();
      const add = (kind, from, to, dependency = null) => {
        if (!from || !to || from === to || !byId.has(from) || !byId.has(to)) return;
        const key = `${kind}:${from}:${to}`;
        if (seen.has(key)) return;
        seen.add(key);
        edges.push({ kind, from, to, dependency, route: 'adjacent', lane: null });
      };
      for (const branch of branches) {
        const dependencies = Array.isArray(branch.dependencies) ? branch.dependencies : [];
        const knownDeps = new Set();
        for (const raw of dependencies) {
          const dependency = typeof raw === 'string' ? { id: raw, title: raw } : raw;
          if (!dependency?.id) continue;
          knownDeps.add(dependency.id);
          add('dependency', dependency.id, branch.id, { id: dependency.id, title: dependency.title || dependency.id, proposed:dependency.proposed, ready: dependency.ready === true || dependency.status === 'merged' });
        }
        // Older/synthetic states may only carry the composed ID list. Keep
        // those projects layered too, without inventing readiness data.
        for (const id of Array.isArray(branch.dependsOnBranchIds) ? branch.dependsOnBranchIds : []) {
          if (!knownDeps.has(id)) add('dependency', id, branch.id, { id, title: id, ready: false });
        }
        if (branch.parentId) add('fork', branch.parentId, branch.id);
        if (branch.derivedFromBranchId) add('inherit', branch.derivedFromBranchId, branch.id);
      }
      return edges;
    }

    // Pack desired centers in their existing order while keeping a fixed gap.
    // This is the pool-adjacent-violators solution: shared predecessors settle
    // at the middle of their children instead of snapping to the top one.
    function packLayerCenters(targets, step) {
      const blocks = [];
      targets.forEach((target, index) => {
        const block = { sum: target - index * step, count: 1 };
        blocks.push(block);
        while (blocks.length > 1) {
          const last = blocks[blocks.length - 1];
          const prev = blocks[blocks.length - 2];
          if (prev.sum / prev.count <= last.sum / last.count) break;
          prev.sum += last.sum;
          prev.count += last.count;
          blocks.pop();
        }
      });
      const result = [];
      let index = 0;
      for (const block of blocks) {
        const mean = block.sum / block.count;
        for (let count = 0; count < block.count; count += 1) result[index + count] = mean + (index + count) * step;
        index += block.count;
      }
      return result;
    }

    function countEdgeCrossings(layers, forwardEdges) {
      const order = new Map();
      const column = new Map();
      layers.forEach((layer, layerIndex) => layer.forEach((id, index) => { order.set(id, index); column.set(id, layerIndex); }));
      let crossings = 0;
      for (let i = 0; i < forwardEdges.length; i += 1) {
        for (let j = i + 1; j < forwardEdges.length; j += 1) {
          const first = forwardEdges[i];
          const second = forwardEdges[j];
          if (first.from === second.from || first.to === second.to ||
              column.get(first.from) !== column.get(second.from) || column.get(first.to) !== column.get(second.to)) continue;
          const a = (order.get(first.from) || 0) - (order.get(second.from) || 0);
          const b = (order.get(first.to) || 0) - (order.get(second.to) || 0);
          if (a * b < 0) crossings += 1;
        }
      }
      return crossings;
    }

    // The layout is a compact layered DAG (Sugiyama-style): functional
    // prerequisites and Git lineage both determine columns, SCCs make a bad
    // hand-edited cycle harmless, barycentre passes reduce crossings, and y
    // positions are packed deterministically. Status/progress never take part,
    // so a polling refresh with the same structure redraws identical geometry.
    function layoutGraph(branches, moduleCount = 0, options = {}) {
      const list = Array.isArray(branches) ? branches : [];
      const byId = new Map(list.map((branch) => [branch.id, branch]));
      const rank = new Map(list.map((branch, index) => [branch.id, index]));
      const edges = branchPrecedenceEdges(list, byId);
      const outgoing = new Map(list.map((branch) => [branch.id, []]));
      const incoming = new Map(list.map((branch) => [branch.id, []]));
      for (const edge of edges) {
        if (!outgoing.get(edge.from).includes(edge.to)) outgoing.get(edge.from).push(edge.to);
        if (!incoming.get(edge.to).includes(edge.from)) incoming.get(edge.to).push(edge.from);
      }
      const children = new Map();
      for (const branch of list) {
        if (branch.parentId && byId.has(branch.parentId)) {
          if (!children.has(branch.parentId)) children.set(branch.parentId, []);
          if (!children.get(branch.parentId).includes(branch.id)) children.get(branch.parentId).push(branch.id);
        }
      }

      // Tarjan SCC: every visible node lands in exactly one component. A
      // prerequisite cycle is condensed, so it cannot recurse forever or drop
      // a branch; its internal edges are routed as exception loops later.
      let nextIndex = 0;
      const indexOf = new Map();
      const low = new Map();
      const stack = [];
      const onStack = new Set();
      let components = [];
      const visit = (id) => {
        indexOf.set(id, nextIndex);
        low.set(id, nextIndex);
        nextIndex += 1;
        stack.push(id);
        onStack.add(id);
        for (const next of outgoing.get(id) || []) {
          if (!indexOf.has(next)) {
            visit(next);
            low.set(id, Math.min(low.get(id), low.get(next)));
          } else if (onStack.has(next)) {
            low.set(id, Math.min(low.get(id), indexOf.get(next)));
          }
        }
        if (low.get(id) === indexOf.get(id)) {
          const component = [];
          while (stack.length) {
            const member = stack.pop();
            onStack.delete(member);
            component.push(member);
            if (member === id) break;
          }
          components.push(component);
        }
      };
      for (const branch of list) if (!indexOf.has(branch.id)) visit(branch.id);
      components.sort((a, b) => Math.min(...a.map((id) => rank.get(id))) - Math.min(...b.map((id) => rank.get(id))));
      const componentOf = new Map();
      components.forEach((component, index) => component.forEach((id) => componentOf.set(id, index)));
      const componentOutgoing = components.map(() => new Set());
      const componentIncoming = components.map(() => new Set());
      for (const edge of edges) {
        const fromComponent = componentOf.get(edge.from);
        const toComponent = componentOf.get(edge.to);
        if (fromComponent === toComponent) continue;
        componentOutgoing[fromComponent].add(toComponent);
        componentIncoming[toComponent].add(fromComponent);
      }
      const componentLevel = components.map(() => 0);
      const indegree = components.map((_, index) => componentIncoming[index].size);
      const queue = components.map((_, index) => index).filter((index) => indegree[index] === 0);
      while (queue.length) {
        queue.sort((a, b) => Math.min(...components[a].map((id) => rank.get(id))) - Math.min(...components[b].map((id) => rank.get(id))));
        const fromComponent = queue.shift();
        for (const toComponent of componentOutgoing[fromComponent]) {
          componentLevel[toComponent] = Math.max(componentLevel[toComponent], componentLevel[fromComponent] + 1);
          indegree[toComponent] -= 1;
          if (indegree[toComponent] === 0) queue.push(toComponent);
        }
      }
      const layerOf = new Map();
      components.forEach((component, index) => component.forEach((id) => layerOf.set(id, componentLevel[index])));
      const maxLayer = Math.max(0, ...layerOf.values());
      let layers = Array.from({ length: maxLayer + 1 }, () => []);
      for (const branch of list) layers[layerOf.get(branch.id)].push(branch.id);
      layers.forEach((layer) => layer.sort((a, b) => rank.get(a) - rank.get(b)));

      const positionsInLayer = (candidate) => {
        const position = new Map();
        candidate.forEach((layer) => layer.forEach((id, index) => position.set(id, (index + 0.5) / layer.length)));
        return position;
      };
      const sweep = (candidate, fromLayer, toLayer, step, useIncoming) => {
        for (let layerIndex = fromLayer; layerIndex !== toLayer + step; layerIndex += step) {
          const layer = candidate[layerIndex];
          const oldPosition = positionsInLayer(candidate);
          const keys = new Map();
          layer.forEach((id) => {
            const neighbours = (useIncoming ? incoming.get(id) : outgoing.get(id)) || [];
            const relevant = neighbours.filter((other) => useIncoming ? layerOf.get(other) < layerIndex : layerOf.get(other) > layerIndex);
            const barycentre = relevant.length ? relevant.reduce((sum, other) => sum + (oldPosition.get(other) || 0), 0) / relevant.length : (oldPosition.get(id) || 0);
            keys.set(id, { barycentre, old: oldPosition.get(id) || 0 });
          });
          layer.sort((a, b) => keys.get(a).barycentre - keys.get(b).barycentre || keys.get(a).old - keys.get(b).old || rank.get(a) - rank.get(b));
        }
      };
      const forwardEdges = edges.filter((edge) => layerOf.get(edge.to) > layerOf.get(edge.from));
      let best = layers.map((layer) => layer.slice());
      let bestCrossings = countEdgeCrossings(best, forwardEdges);
      for (let pass = 0; pass < 3; pass += 1) {
        if (maxLayer > 0) sweep(layers, 1, maxLayer, 1, true);
        let crossing = countEdgeCrossings(layers, forwardEdges);
        if (crossing < bestCrossings) { best = layers.map((layer) => layer.slice()); bestCrossings = crossing; }
        if (maxLayer > 0) sweep(layers, maxLayer - 1, 0, -1, false);
        crossing = countEdgeCrossings(layers, forwardEdges);
        if (crossing < bestCrossings) { best = layers.map((layer) => layer.slice()); bestCrossings = crossing; }
      }
      layers = best;
      // A manual layout changes vertical order only. Dependency columns are
      // still computed from the real graph, and packing preserves card gaps.
      const manual = Array.isArray(options.manualOrder) ? new Map(options.manualOrder.map((id,index)=>[id,index])) : null;
      if (manual) layers = layers.map(layer => layer.slice().sort((a,b)=>(manual.get(a) ?? Infinity)-(manual.get(b) ?? Infinity) || layer.indexOf(a)-layer.indexOf(b)));

      const rowStep = CARD_H + ROW_GAP;
      const maxRows = Math.max(1, ...layers.map((layer) => layer.length));
      const centreY = GRAPH_PAD + CARD_H / 2 + ((maxRows - 1) / 2) * rowStep;
      const centres = new Map();
      for (const layer of layers) layer.forEach((id, index) => centres.set(id, centreY + (index - (layer.length - 1) / 2) * rowStep));
      const smoothLayer = (layerIndex, useIncoming) => {
        const layer = layers[layerIndex];
        const targets = layer.map((id) => {
          const neighbours = (useIncoming ? incoming.get(id) : outgoing.get(id)) || [];
          const relevant = neighbours.filter((other) => useIncoming ? layerOf.get(other) < layerIndex : layerOf.get(other) > layerIndex);
          return relevant.length ? relevant.reduce((sum, other) => sum + centres.get(other), 0) / relevant.length : centres.get(id);
        });
        packLayerCenters(targets, rowStep).forEach((value, index) => centres.set(layer[index], value));
      };
      for (let pass = 0; pass < 4; pass += 1) {
        for (let layerIndex = 1; layerIndex <= maxLayer; layerIndex += 1) smoothLayer(layerIndex, true);
        for (let layerIndex = maxLayer - 1; layerIndex >= 0; layerIndex -= 1) smoothLayer(layerIndex, false);
      }
      if (centres.size) {
        const topShift = GRAPH_PAD - (Math.min(...centres.values()) - CARD_H / 2);
        for (const id of centres.keys()) centres.set(id, centres.get(id) + topShift);
      }

      const positions = new Map();
      const firstX = GRAPH_PAD + HUB_W + HUB_GAP;
      for (const branch of list) {
        const layer = layerOf.get(branch.id);
        positions.set(branch.id, { x: firstX + layer * (CARD_W + COL_GAP), y: centres.get(branch.id) - CARD_H / 2, cy: centres.get(branch.id), layer });
      }

      // Hide only dependency edges implied by another forward dependency
      // path. Keep the original graph intact for scheduling and inspection.
      const dependencies = edges.filter(edge => edge.kind === 'dependency');
      const forward = dependencies.filter(edge => layerOf.get(edge.to) > layerOf.get(edge.from));
      for (const edge of forward) {
        if (options.showAllDependencies) continue;
        const seen = new Set([edge.from]);
        const queue = [edge.from];
        while (queue.length && !edge.suppressed) {
          const current = queue.pop();
          for (const next of forward) {
            if (next === edge || next.from !== current) continue;
            if (next.to === edge.to) { edge.suppressed = true; break; }
            if (!seen.has(next.to)) { seen.add(next.to); queue.push(next.to); }
          }
        }
      }
      // Spread the visible endpoints along card sides to separate fan-outs
      // and joins. Ordering follows the opposite card's vertical position.
      const visible = dependencies.filter(edge => !edge.suppressed);
      for (const branch of list) {
        const outgoing = visible.filter(edge => edge.from === branch.id)
          .sort((a,b) => positions.get(a.to).cy - positions.get(b.to).cy);
        const incoming = visible.filter(edge => edge.to === branch.id)
          .sort((a,b) => positions.get(a.from).cy - positions.get(b.from).cy);
        const offset = (index, count) => count < 2 ? 0 : (index / (count - 1) - 0.5) * Math.min(96, (count - 1) * 14);
        outgoing.forEach((edge, index) => { edge.fromOffset = offset(index, outgoing.length); });
        incoming.forEach((edge, index) => { edge.toOffset = offset(index, incoming.length); });
      }
      const entries = [];
      const terminals = [];
      components.forEach((component, componentIndex) => {
        const sorted = component.slice().sort((a, b) => rank.get(a) - rank.get(b));
        if (componentIncoming[componentIndex].size === 0) entries.push(sorted[0]);
        if (componentOutgoing[componentIndex].size === 0) terminals.push(sorted[sorted.length - 1]);
      });
      // Delivery ports follow visual order. Keeping the original creation
      // order here would make terminal connectors cross whenever the
      // barycentre pass deliberately reordered a layer.
      entries.sort((a, b) => positions.get(a).cy - positions.get(b).cy || rank.get(a) - rank.get(b));
      terminals.sort((a, b) => positions.get(a).cy - positions.get(b).cy || rank.get(a) - rank.get(b));

      let lane = 0;
      for (const edge of edges) {
        if (edge.suppressed) continue;
        const depthGap = layerOf.get(edge.to) - layerOf.get(edge.from);
        edge.route = depthGap === 1 ? 'adjacent' : depthGap > 1 ? 'detour' : 'loop';
        // Every out-of-gutter route gets its own bus line. This includes a
        // fork/inherit edge whose parent is more than one layer upstream:
        // sharing lane 0 with a prerequisite would make both unreadable.
        if (edge.route !== 'adjacent') edge.lane = lane++;
      }
      const contentBottom = Math.max(GRAPH_PAD + HUB_H, ...Array.from(positions.values(), (item) => item.y + CARD_H));
      const milestoneHeight = Math.max(244, 138 + Math.max(1, moduleCount) * 24);
      const earlyTerminals = terminals.filter((id) => layerOf.get(id) < maxLayer).length;
      const detourCount = lane + earlyTerminals;
      const routeBottom = contentBottom + 20;
      let height = Math.max(GRAPH_PAD * 2 + HUB_H, contentBottom + GRAPH_PAD, GRAPH_PAD * 2 + milestoneHeight);
      if (detourCount > 0) height = Math.max(height, routeBottom + (detourCount - 1) * DETOUR_LANE_STEP + 22);
      const entryCentres = entries.map((id) => positions.get(id).cy);
      const hubCy = entryCentres.length ? entryCentres.reduce((sum, value) => sum + value, 0) / entryCentres.length : height / 2;
      const hubY = clamp(hubCy - HUB_H / 2, GRAPH_PAD, Math.max(GRAPH_PAD, height - GRAPH_PAD - HUB_H));
      const milestone = {
        x: firstX + maxLayer * (CARD_W + COL_GAP) + CARD_W + MILESTONE_GAP,
        y: clamp((GRAPH_PAD + contentBottom) / 2 - milestoneHeight / 2, GRAPH_PAD, Math.max(GRAPH_PAD, height - GRAPH_PAD - milestoneHeight)),
        w: MILESTONE_W, h: milestoneHeight,
      };
      const deliveries = terminals.map((id, index) => {
        const depthGap = maxLayer + 1 - layerOf.get(id);
        const route = depthGap === 1 ? 'adjacent' : 'detour';
        const portTop = milestone.y + 32;
        const portBottom = milestone.y + milestone.h - 28;
        const portY = terminals.length === 1 ? milestone.y + milestone.h / 2 : portTop + (portBottom - portTop) * index / Math.max(1, terminals.length - 1);
        return { branchId: id, portY, route, lane: route === 'adjacent' ? null : lane++ };
      });
      const width = milestone.x + MILESTONE_W + GRAPH_PAD;
      return {
        positions, hub: { x: GRAPH_PAD, y: hubY, cy: hubY + HUB_H / 2, w: HUB_W, h: HUB_H }, roots: entries, children,
        entries, terminals, edges, deliveries, layerOf, layers, width, height, routeBottom, milestone,
      };
    }

    function roundedPolylinePath(points, radius = 10) {
      const f = (value) => Math.round(value * 10) / 10;
      let d = `M ${f(points[0].x)} ${f(points[0].y)}`;
      for (let index = 1; index < points.length - 1; index += 1) {
        const previous = points[index - 1];
        const current = points[index];
        const next = points[index + 1];
        const first = { x: current.x - previous.x, y: current.y - previous.y };
        const second = { x: next.x - current.x, y: next.y - current.y };
        const firstLength = Math.hypot(first.x, first.y);
        const secondLength = Math.hypot(second.x, second.y);
        if (!firstLength || !secondLength) continue;
        const cut = Math.min(radius, firstLength / 2, secondLength / 2);
        const before = { x: current.x - first.x / firstLength * cut, y: current.y - first.y / firstLength * cut };
        const after = { x: current.x + second.x / secondLength * cut, y: current.y + second.y / secondLength * cut };
        d += ` L ${f(before.x)} ${f(before.y)} Q ${f(current.x)} ${f(current.y)} ${f(after.x)} ${f(after.y)}`;
      }
      const last = points[points.length - 1];
      return `${d} L ${f(last.x)} ${f(last.y)}`;
    }

    // Forward neighbouring layers use the free gutter between columns. A
    // dependency that skips columns (or a cycle inside an SCC) has to leave the
    // card band: it drops into one dedicated lane below every node and returns
    // through the gap before its consumer. The returned polyline therefore
    // never intersects a node rectangle.
    function topologyEdgeRoute(from, to, layout, lane = 0, ports = {}) {
      const x1 = from.x + CARD_W; const y1 = from.cy + (ports.fromOffset || 0);
      const x2 = to.x; const y2 = to.cy + (ports.toOffset || 0);
      const depthGap = (to.layer ?? 0) - (from.layer ?? 0);
      if (depthGap === 1) {
        const bend = Math.max(22, (x2 - x1) * 0.5);
        return { route: 'adjacent', d: `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}` };
      }
      let laneY = (layout.routeBottom ?? 0) + Math.max(0, lane) * DETOUR_LANE_STEP;
      const gutterOffset = (Math.max(0, lane) % 5) * 5;
      const afterProvider = x1 + Math.max(12, COL_GAP * 0.22) + gutterOffset;
      const beforeConsumer = x2 - Math.max(12, COL_GAP * 0.22) - gutterOffset;
      // Prefer an open horizontal corridor through intermediate columns. The
      // gutters remain outside cards. Fall back to the dedicated bus for loops
      // and for dense columns with no safe corridor.
      if (depthGap > 1) {
        const clearance = 14;
        const obstacles = [...layout.positions.values()].filter(p => p.x < beforeConsumer && p.x + CARD_W > afterProvider);
        const candidates = [y1,y2,(y1+y2)/2,...obstacles.flatMap(p => [p.y-clearance,p.y+CARD_H+clearance])];
        const travel = y => Math.abs(y-y1)+Math.abs(y-y2);
        for (const y of candidates) {
          if (y < GRAPH_PAD || travel(y) >= travel(laneY) || obstacles.some(p => y > p.y-clearance && y < p.y+CARD_H+clearance)) continue;
          laneY = y;
        }
      }
      const points = [
        { x: x1, y: y1 }, { x: afterProvider, y: y1 }, { x: afterProvider, y: laneY },
        { x: beforeConsumer, y: laneY }, { x: beforeConsumer, y: y2 }, { x: x2, y: y2 },
      ];
      return { route: depthGap > 1 ? 'detour' : 'loop', d: roundedPolylinePath(points) };
    }

    function fitGraphView(layout, width, height) {
      const minimum = width >= 760 && layout.width > 2000 ? 0.25 : GRAPH_MIN_AUTO_ZOOM;
      const raw = Math.min((width - 32) / layout.width, (height - 28) / layout.height);
      const zoom = clamp(raw, minimum, 1.15);
      return {
        zoom, clamped: raw < minimum,
        x: raw >= minimum ? Math.max(8, (width - layout.width * zoom) / 2) : 16,
        y: Math.max(10, (height - layout.height * zoom) / 2),
      };
    }

    // The graph is rendered with dangerouslySetInnerHTML and replaced by
    // polling. Keep the ResizeObserver on the stable panel host, not on a
    // viewport element that a later poll may detach.
    function bindGraphResize(host, fit, Observer = typeof ResizeObserver === 'function' ? ResizeObserver : null) {
      fit();
      if (!host || !Observer) return () => {};
      const observer = new Observer(fit);
      observer.observe(host);
      return () => observer.disconnect();
    }

    // Functional prerequisites are independent of the Git/fork lineage. Draw
    // them as their own directed edges so "can start" is not confused with
    // "was forked from" or with the final delivery connectors.
    function dependencyEdgeMarkup(branches, layout) {
      const edges = [];
      const byId = new Map(branches.map((branch) => [branch.id, branch]));
      for (const edge of (layout.edges || []).filter((item) => item.kind === 'dependency' && !item.suppressed)) {
        const branch = byId.get(edge.to);
        const dependency = edge.dependency || { id: edge.from, title: edge.from };
        const consumer = layout.positions.get(edge.to);
        const provider = layout.positions.get(edge.from);
        if (!branch || !consumer || !provider) continue;
        const geometry = topologyEdgeRoute(provider, consumer, layout, edge.lane ?? 0, edge);
        const ready = dependency.ready === true || dependency.status === 'merged';
        edges.push(`<path class="ar-edge-dependency ${ready ? 'is-ready' : 'is-waiting'}${dependency.proposed?' ar-proposed-edge':''}" data-dependency-edge="${esc(dependency.id || edge.from)}→${esc(edge.to)}" data-edge-route="${edge.route}" d="${geometry.d}" marker-end="url(#ar-dep-arrow-${ready ? 'ready' : 'waiting'})"><title>功能前置：${esc(dependency.title || dependency.id || edge.from)} → ${esc(branch.title)}；${ready ? '前置已合入' : '等待前置验收并合入'}</title></path>`);
      }
      return edges;
    }

    function startable(s) {
      return s.branches.filter(b => (!b.version || b.version === s.currentVersionId) && !b.archived &&
        !b.materialized && b.status === 'active' && !b.alert && b.nodes[0]?.status === 'pending' &&
        (b.dependencies || []).every(d=>d.ready || d.status === 'merged'));
    }

    function previewGraph(s) {
      const entries = s.autoPlan.modules;
      const ids = new Map(entries.map(m=>[m.name,m.draftId]));
      const groups = new Map();
      const branches = entries.map(m=>{
        if (!groups.has(m.moduleName)) groups.set(m.moduleName,{name:m.moduleName,branches:[]});
        groups.get(m.moduleName).branches.push(m.draftId);
        return {id:m.draftId, title:m.name, gitBranch:m.branchName, role:m.role, moduleName:m.moduleName,
          goal:m.summary, nodes:[m.firstNode], dependsOnBranchIds:m.dependsOn.map(name=>ids.get(name)),
          dependencies:m.dependsOn.map(title=>({title,id:ids.get(title),ready:false}))};
      });
      return {...s, branches, modules:[...groups.values()]};
    }

    const changeLabel = {create:'新增分支',edit:'修改节点',add:'追加节点'};
    function changeInput(s,action) {
      const draft=s.changes.draft;
      return {action,projectId:s.projectId,projectRoot:s.root,planId:draft?.id,revision:draft?.revision,
        confirmed:['confirm','undo'].includes(action)};
    }

    function withChanges(s,draft) {
      const branches=[...s.branches], modules=[...s.modules];
      for (const delta of draft.graph) {
        const index=branches.findIndex(b=>b.id===delta.id);
        const prior=branches[index];
        const changed={...prior,...delta,nodes:prior?.nodes || [],dependencies:delta.dependsOnBranchIds.map(id=>
          prior?.dependencies?.find(x=>x.id===id) || {id,title:[...s.branches,...draft.graph].find(b=>b.id===id)?.title,ready:false,proposed:true})};
        if (prior) branches[index]=changed;
        else branches.push(changed);
        if (!modules.some(m=>m.id===delta.moduleId)) modules.push({id:delta.moduleId,name:draft.rows.find(r=>r.branchId===delta.id).module,branches:[delta.id]});
      }
      return {...s,branches,modules};
    }

    function changeDialog(s) {
      const d=s.changes?.draft;
      if (!d) return '';
      const undo=d.kind==='undo';
      const rows=d.rows.map(r=>`<article class="ar-plan-module">
        <b>${undo?'撤销 · ':''}${changeLabel[r.type]} · ${esc(r.module)} / ${esc(r.title)}</b>
        <p><code>${esc(r.gitBranch)}</code> · ${esc(r.nodeId)} · ${esc(r.reason)}</p>
        ${r.before?`<p>原节点 · ${esc(r.before.title)} · ${esc(r.before.goal)} · ${esc(r.before.scope.join('、'))}</p>`:''}
        <p>${undo?'将移除或还原':'拟应用'} · ${esc(r.node.title)} · 验收目标 · ${esc(r.node.goal)}</p>
        <p>允许路径（Git 仓库根相对） · ${esc(r.node.scope.join('、'))}</p>
        ${(r.scopeWarnings || []).map(w=>`<p class="ar-stage-warning">${esc(w.reason)}</p>`).join('')}
        ${r.added.length?'<p>'+(undo?'移除':'新增')+'前置 · '+esc(r.added.join('、'))+'</p>':''}
        ${r.type==='create'?'<p>分支目标 · '+esc(r.branchGoal || r.node.goal)+'</p><p>技术契约 · '+esc(r.contract || '')+'</p>':''}
      </article>`).join('');
      return modalFrame(undo?'撤销预览':'确认规划差异','第 '+d.revision+' 版',`<div class="ar-form"><b>${esc(d.summary)}</b>
        ${rows}${d.impacts.map(x=>'<p>请注意 · '+esc(x)+'</p>').join('')}
        <div class="ar-plan-actions"><button class="ar-btn" data-action="change-cancel">取消草稿</button>
        <button class="ar-btn ar-btn-ai" data-action="change-confirm">${undo?'确认撤销':d.impacts.length?'接受影响并确认变更':'确认变更 · 不派发'}</button></div></div>`,true);
    }

    function renderGraph(s, view = {}) {
      const change=s.changes?.draft;
      if (change) s=withChanges(s,change);
      const preview = s.autoPlan?.status === 'preview';
      if (preview) s = previewGraph(s);
      const currentVersionId = s.currentVersionId ?? s.versions?.[0]?.id;
      const branches = (s.branches || []).filter((branch) => (branch.version ?? currentVersionId) === currentVersionId);
      const modules = (s.modules || []).filter((module) => !module.version || module.version === currentVersionId);
      const locked = preview || s.currentVersion?.status === 'archived';
      if (!branches.length) {
        return `<section class="ar-graph-panel ar-graph-empty">
          <div class="ar-empty-art" aria-hidden="true"><span class="ar-empty-origin">总目标</span><i></i><span class="ar-empty-ghost">模块 A</span><span class="ar-empty-ghost">模块 B</span><span class="ar-empty-ghost dim">…</span><span class="ar-empty-ghost is-result">交付</span></div>
          <h3>${locked ? '这个版本还没有分支' : s.planning?.status === 'confirmed' ? '当前版本尚无开发分支' : s.planning?.status === 'generating' ? '正在生成规划草稿…' : '等待初始规划'}</h3>
          <p>${locked ? '历史版本已锁定，只读查看。切换到活跃版本继续规划。' : esc(s.planning?.status === 'generating' ? planningProgressLabel(s.planning) : s.planning?.error || (s.planning?.status === 'confirmed' ? '可手动添加模块和分支。' : '补充需求并生成规划，确认后才会保存正式分支。'))}</p>
          ${locked ? '' : `<details class="ar-manual-fold ar-graph-manual"><summary>手动入口 · 新建分支 / 模块</summary><div class="ar-manual-fold-body"><button type="button" class="ar-btn ar-btn-quiet ar-btn-small" data-action="new-branch">＋ 新建分支</button><button type="button" class="ar-btn ar-btn-quiet ar-btn-small" data-action="new-module">＋ 新建模块</button></div></details>`}
        </section>`;
      }
      const layout = layoutGraph(branches, modules.length, { showAllDependencies: view.showAllDependencies === true, manualOrder:view.manualOrder });
      const hiddenDependencies = layout.edges.filter(edge => edge.suppressed).length;
      const states = new Map(branches.map((branch) => [branch.id, branchState(branch)]));
      const edges = [];
      for (const id of layout.roots) {
        const target = layout.positions.get(id);
        const state = states.get(id) || BRANCH_TONES.idle;
        const x1 = layout.hub.x + layout.hub.w;
        const y1 = layout.hub.cy;
        const x2 = target.x;
        const y2 = target.cy;
        const bend = (x2 - x1) * 0.52;
        edges.push(`<path class="ar-edge-root" data-root-edge="${esc(id)}" d="M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}" stroke="${state.color}" stroke-opacity=".6" stroke-width="1.8" fill="none"/><circle cx="${x2}" cy="${y2}" r="3.5" fill="${state.color}"/>`);
      }
      for (const edge of layout.edges.filter((item) => item.kind === 'fork')) {
        const from = layout.positions.get(edge.from);
        const to = layout.positions.get(edge.to);
        if (!from || !to) continue;
        const geometry = topologyEdgeRoute(from, to, layout, edge.lane ?? 0);
        const childState = states.get(edge.to) || BRANCH_TONES.fix;
        const color = childState.tone === 'blocked' ? BRANCH_TONES.blocked.color : BRANCH_TONES.fix.color;
        edges.push(`<path class="ar-edge-fork" data-fork-edge="${esc(edge.from)}→${esc(edge.to)}" data-edge-route="${geometry.route}" d="${geometry.d}" stroke="${color}" stroke-opacity=".9" stroke-width="2.2" stroke-dasharray="7 5" stroke-linecap="round" fill="none"/><circle cx="${to.x}" cy="${to.cy}" r="3.7" fill="${color}"/>`);
      }
      // Cross-version inheritance is drawn differently from a runtime fork:
      // teal dashed, and from the hub when the old parent is not in this view.
      for (const branch of branches) {
        if (!branch.derivedFromBranchId) continue;
        const to = layout.positions.get(branch.id);
        if (!to) continue;
        const from = layout.positions.get(branch.derivedFromBranchId);
        if (from) {
          const lineage = (layout.edges || []).find((item) => item.kind === 'inherit' && item.from === branch.derivedFromBranchId && item.to === branch.id);
          const geometry = topologyEdgeRoute({ ...from, cy: from.cy + 18 }, { ...to, cy: to.cy - 16 }, layout, lineage?.lane ?? 0);
          edges.push(`<path class="ar-edge-inherit" data-inherit-edge="${esc(branch.derivedFromBranchId)}→${esc(branch.id)}" data-edge-route="${geometry.route}" d="${geometry.d}" stroke="#0f766e" stroke-opacity=".62" stroke-width="1.6" stroke-dasharray="6 5" fill="none"/><circle cx="${to.x}" cy="${to.cy - 16}" r="3.1" fill="#0f766e"/>`);
        } else {
          const x1 = layout.hub.x + layout.hub.w;
          const y1 = layout.hub.cy;
          const x2 = to.x;
          const y2 = to.cy - 16;
          const bend = Math.max(24, (x2 - x1) * 0.48);
          edges.push(`<path class="ar-edge-inherit" data-inherit-edge="${esc(branch.derivedFromBranchId)}→${esc(branch.id)}" data-edge-route="adjacent" d="M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}" stroke="#0f766e" stroke-opacity=".62" stroke-width="1.6" stroke-dasharray="6 5" fill="none"/><circle cx="${x2}" cy="${y2}" r="3.1" fill="#0f766e"/>`);
        }
      }
      const milestone = layout.milestone;
      const milestoneLayer = layout.layers.length;
      for (const delivery of layout.deliveries) {
        const pos = layout.positions.get(delivery.branchId);
        if (!pos) continue;
        const state = states.get(delivery.branchId) || BRANCH_TONES.idle;
        const target = { x: milestone.x - 2, y: delivery.portY, cy: delivery.portY, layer: milestoneLayer };
        const geometry = topologyEdgeRoute(pos, target, layout, delivery.lane ?? 0);
        const detour = geometry.route !== 'adjacent';
        edges.push(`<path class="ar-edge-deliver${detour ? ' ar-edge-detour' : ''}" data-delivery-edge="${esc(delivery.branchId)}" data-edge-route="${geometry.route}" d="${geometry.d}" stroke="${state.color}" stroke-opacity="${detour ? '.5' : '.48'}" stroke-width="${detour ? '1.6' : '1.7'}"${detour ? ' stroke-dasharray="2 5"' : ''} fill="none"/><circle cx="${target.x}" cy="${target.cy}" r="3" fill="${state.color}"/>`);
      }
      edges.push(...dependencyEdgeMarkup(branches, layout));
      const cards = branches.map((branch, index) => {
        const pos = layout.positions.get(branch.id);
        const state = states.get(branch.id) || BRANCH_TONES.idle;
        const nodes = Array.isArray(branch.nodes) ? branch.nodes : [];
        const done = nodes.filter((node) => node.status === 'done').length;
        const total = nodes.length;
        const percent = Number.isFinite(branch.acceptance?.estimatedProgress) ? branch.acceptance.estimatedProgress : total ? Math.round(done / total * 100) : 0;
        const merged = state.tone === 'merged';
        const special = branch.alert ? 'has-alert' : branch.merge?.status === 'conflict' ? 'has-conflict' : '';
        const deliverable = state.tone === 'blocked' && branch.acceptance?.reasons?.length ? branch.acceptance.reasons.join('；') : branchDeliverable(branch);
        const waitingDependencies = (Array.isArray(branch.dependencies) ? branch.dependencies : []).filter((dependency) => dependency && dependency.ready !== true && dependency.status !== 'merged');
        const nextModel = branch.modelConfig?.mode === 'custom' ? branch.modelConfig : s.defaultModel;
        const modelText = branch.activeRunModel
          ? `运行中 · ${modelShort(branch.activeRunModel)}${nextModel && (nextModel.provider !== branch.activeRunModel.provider || nextModel.model !== branch.activeRunModel.model || (nextModel.reasoningEffort || '') !== (branch.activeRunModel.reasoningEffort || '')) ? ` · 下次 ${modelShort(nextModel)}` : ''}`
          : nextModel?.model ? `${branch.modelConfig?.mode === 'custom' ? '已配置' : '继承'} · ${modelShort(nextModel)}` : '继承 DSH 默认模型';
        const layer = layout.layers[pos.layer];
        const order = layer.indexOf(branch.id);
        const moveControls = view.editLayout && layer.length > 1 ? `<div class="ar-layout-card-controls"><button type="button" data-action="layout-move-up" data-branch="${esc(branch.id)}" aria-label="上移 ${esc(branch.title)}" ${order===0?'disabled':''}>↑</button><button type="button" data-action="layout-move-down" data-branch="${esc(branch.id)}" aria-label="下移 ${esc(branch.title)}" ${order===layer.length-1?'disabled':''}>↓</button></div>` : '';
        const diffs=change?.rows.filter(r=>r.branchId===branch.id);
        if (diffs?.length) {
          const undo=change.kind==='undo';
          const label=[...new Set(diffs.map(r=>changeLabel[r.type]))].join('、');
          const edges=diffs.flatMap(r=>r.added);
          return `<div class="ar-branch-card ar-change-card ${undo?'is-undo':''}" style="left:${pos.x}px;top:${pos.y}px;width:${CARD_W}px;height:${CARD_H}px" data-branch-card="${esc(branch.id)}" data-layout-layer="${pos.layer}">
            <button class="ar-branch-main" data-action="change-open">
              <span class="ar-card-top">${undo?'拟撤销 · ':'拟'}${label} ↗</span>
              <span class="ar-card-title">${esc(branch.title)}</span><code class="ar-card-git">${esc(branch.gitBranch)}</code>
              <span class="ar-card-model">${edges.length?(undo?'移除前置 · ':'新增前置 · ')+esc(edges.join('、')):esc(diffs[0].module)}</span>
              <span class="ar-card-deliverable">${esc(diffs.map(r=>r.nodeId+' '+r.node.title).join('、'))}</span>
            </button>${moveControls}</div>`;
        }
        if (preview) return `<div class="ar-branch-card tone-idle" style="left:${pos.x}px;top:${pos.y}px;width:${CARD_W}px;height:${CARD_H}px;--ar-accent:#7352ac" data-branch-card="${esc(branch.id)}" data-layout-layer="${pos.layer}">
          <button class="ar-branch-main" data-action="preview-detail" data-branch="${esc(branch.id)}">
            <span class="ar-card-top">${branch.role === 'prerequisite' ? '技术前置' : '功能分支'} · ${waitingDependencies.length ? '依赖 ' + waitingDependencies.length + ' 项' : '首批可启动'} ↗</span>
            <span class="ar-card-title">${esc(branch.title)}</span><code class="ar-card-git">${esc(branch.gitBranch)}</code>
            <span class="ar-card-model">${esc(branch.moduleName)}</span><span class="ar-card-deliverable">首节点 · ${esc(nodes[0].title)}</span>
          </button>${moveControls}</div>`;
        return `<div class="ar-branch-card tone-${state.tone} ${merged ? 'is-merged' : ''} ${special}" style="left:${pos.x}px;top:${pos.y}px;width:${CARD_W}px;height:${CARD_H}px;--ar-accent:${state.color};--ar-state:${state.color}" data-branch-card="${esc(branch.id)}" data-branch-state="${state.tone}" data-layout-layer="${pos.layer}">
          <button type="button" class="ar-branch-main" data-action="open-branch" data-branch="${esc(branch.id)}" aria-label="打开分支：${esc(branch.title)}，验收状态 ${esc(state.label)}，预估进度 ${percent}%">
            <span class="ar-card-top"><span class="ar-branch-code">B${String(index + 1).padStart(2, '0')}</span><span class="ar-branch-state tone-${state.tone}"><i></i>${esc(state.label)}</span>${waitingDependencies.length ? `<span class="ar-dependency-chip" title="等待前置验收并合入：${esc(waitingDependencies.map((item) => item.title || item.id).join('、'))}">待前置 ${waitingDependencies.length}</span>` : ''}${branch.overlapWarnings?.length ? `<span class="ar-overlap-chip" title="与其他分支重叠修改：${esc(branch.overlapWarnings.map((item) => item.path).join('、'))}">⚠ 重叠修改</span>` : ''}${branch.alert ? '<span class="ar-card-alert" title="审计红点"></span>' : ''}<span class="ar-card-open" aria-hidden="true">↗</span></span>
            <span class="ar-card-title" title="${esc(branch.title)}">${esc(branch.title)}</span>
            <code class="ar-card-git" title="${esc(branch.gitBranch)}">${esc(branch.gitBranch)}</code>
            <span class="ar-card-model ${branch.activeRunModel ? 'is-current' : ''}" title="${esc(branch.activeRunModel ? `正在运行的实际配置：${modelShort(branch.activeRunModel)}；下一次配置：${nextModel?.model ? modelShort(nextModel) : '继承 DSH 默认模型'}` : `下一次执行：${modelText}`)}">${esc(modelText)}</span>
            <span class="ar-card-deliverable" title="${esc(deliverable)}">${esc(deliverable)}</span>
            <span class="ar-card-progress" role="progressbar" aria-label="预估进度（按阶段估算）" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}"><span class="ar-card-progress-track"><i style="width:${percent}%"></i></span><b>${percent}%</b><small>预估</small></span>
          </button>
          ${moveControls}
          ${branch.materialized&&!merged&&!view.editLayout?`<button class="ar-fork-btn vg-card-files" data-action="vg-files" data-branch="${esc(branch.id)}">文件</button>`:""}
          ${!merged && !locked ? `<button type="button" class="ar-fork-btn" data-action="fork-branch" data-branch="${esc(branch.id)}" title="从这条分支分叉" aria-label="从「${esc(branch.title)}」分叉">⑂<span>分叉</span></button>` : ''}
        </div>`;
      }).join('');
      const mergedCount = branches.filter((branch) => states.get(branch.id)?.tone === 'merged').length;
      const allMerged = mergedCount === branches.length;
      const target = branches.map((branch) => branch.merge?.targetBranch).find(Boolean) || 'main';
      const versionLabel = s.currentVersion?.label || 'v1.0';
      const checklist = modules.map((module) => {
        const linked = (module.branches || []).map((ref) => branches.find((branch) => branch.id === (typeof ref === 'string' ? ref : ref?.id))).filter(Boolean);
        const complete = linked.length > 0 && linked.every((branch) => states.get(branch.id)?.tone === 'merged');
        return `<li class="ar-destination-item ${complete ? 'is-done' : ''}" title="${esc(module.name || '未命名模块')} · ${complete ? '已完成并合并' : '尚未完成'}"><span class="ar-destination-check" aria-hidden="true">${complete ? '✓' : ''}</span><span>${esc(clipText(module.name || '未命名模块', 16))}</span></li>`;
      }).join('');
      const doneModules = modules.filter((module) => (module.branches || []).length && (module.branches || []).every((ref) => states.get(typeof ref === 'string' ? ref : ref?.id)?.tone === 'merged')).length;
      const zoom = Number(view.zoom ?? 1);
      const px = Number(view.x ?? 0);
      const py = Number(view.y ?? 0);
      return `<section class="ar-graph-panel ar-graph-topology">
        <div class="ar-graph-viewport" data-graph-viewport data-layout-width="${layout.width}" data-layout-height="${layout.height}"><div class="ar-graph-canvas ar-graph-world" style="width:${layout.width}px;height:${layout.height}px;transform:translate(${px}px,${py}px) scale(${zoom})">
          <svg class="ar-edges" width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}" aria-hidden="true"><defs><marker id="ar-dep-arrow-waiting" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 0 1 L 9 5 L 0 9 z" fill="#6d4aa3"></path></marker><marker id="ar-dep-arrow-ready" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 0 1 L 9 5 L 0 9 z" fill="#7c8b83"></path></marker></defs>${edges.join('')}</svg>
          <button type="button" class="ar-hub" style="left:${layout.hub.x}px;top:${layout.hub.y}px;width:${layout.hub.w}px;height:${layout.hub.h}px" data-action="show-plan" title="查看全局方案：${esc(s.goal.title)}">
            <span class="ar-hub-kicker">${preview ? '规划预览' : 'START · 00'}</span><span class="ar-hub-title">${esc(s.goal.title)}</span><span class="ar-hub-meta">${change?.kind==='incremental'?'预计 ':''}${branches.length} 条分支 · ${s.progress.percent}%</span><span class="ar-hub-plan">全局方案 <span aria-hidden="true">→</span></span>
          </button>
          ${cards}
          <aside class="ar-destination ${allMerged ? 'is-complete' : ''}" style="left:${milestone.x}px;top:${milestone.y}px;width:${milestone.w}px;height:${milestone.h}px" data-delivery-milestone aria-label="${esc(versionLabel)} 交付里程碑">
            <div class="ar-destination-kicker"><span>DELIVERY</span><i></i><span>交付里程碑</span></div>
            <div class="ar-destination-head"><span class="ar-destination-mark" aria-hidden="true">${allMerged ? '✓' : '◇'}</span><b>${esc(versionLabel)} 交付里程碑</b></div>
            <div class="ar-destination-state"><i></i>${preview ? '预计交付 · ' + modules.length + ' 个模块' : '已合并 ' + mergedCount + '/' + branches.length + ' · 待最终验收'}</div>
            <div class="ar-destination-target"><span>目标合入</span><code>→ ${esc(target)}</code></div>
            <div class="ar-destination-rule"></div>
            <div class="ar-destination-list-head"><span>模块完成清单</span><b>${doneModules}/${modules.length}</b></div>
            <ul class="ar-destination-list">${checklist || '<li class="ar-destination-item is-empty">尚无模块清单</li>'}</ul>
          </aside>
        </div><div class="ar-graph-controls"><button type="button" data-action="layout-edit" aria-pressed="${view.editLayout===true}" title="调整同列分支的上下顺序">${view.editLayout?'完成布局':'调整布局'}</button>${view.editLayout?'<button type="button" data-action="layout-reset">恢复自动布局</button>':''}<button type="button" data-action="toggle-dependencies" aria-pressed="${view.showAllDependencies === true}" title="切换是否显示可由其他前置关系推导的连线">${view.showAllDependencies ? '简洁连线' : '全部连线'}${hiddenDependencies ? ' · 隐藏 ' + hiddenDependencies : ''}</button><button type="button" data-action="zoom-out" aria-label="缩小">−</button><span>${Math.round(zoom * 100)}%</span><button type="button" data-action="zoom-in" aria-label="放大">＋</button><button type="button" data-action="fit-graph" title="适应画布">适应画布</button></div></div>
        <div class="ar-graph-foot"><span class="ar-legend"><i class="ar-legend-dot tones-idle"></i>未开始</span><span class="ar-legend"><i class="ar-legend-dot tones-developing"></i>开发中</span><span class="ar-legend"><i class="ar-legend-dot tones-review"></i>待验收</span><span class="ar-legend"><i class="ar-legend-dot tones-stale"></i>测试已过期</span><span class="ar-legend"><i class="ar-legend-dot tones-mergeable"></i>可合入</span><span class="ar-legend"><i class="ar-legend-dot tones-merged"></i>已交付</span><span class="ar-legend"><i class="ar-legend-dot tones-blocked"></i>阻塞</span><span class="ar-legend"><i class="ar-leg-fork"></i>派生 / 修复</span><span class="ar-legend"><i class="ar-leg-dependency"></i>功能前置</span><span class="ar-legend"><i class="ar-leg-flow"></i>汇入交付</span><span class="ar-graph-tip">拖动画布平移 · 滚轮缩放 · 点卡片看详情</span></div>
      </section>`;
    }

    function renderModules(s, ui = {}) {
      const vid = s.currentVersionId ?? s.versions?.[0]?.id;
      const modules = (s.modules || []).filter((module) => !module.version || module.version === vid);
      const open = ui.outlineOpen === true;
      const activeId = ui.drawerId || '';
      const rows = modules.map((module, index) => {
        const branches = module.branches || [];
        const primary = branches.find((b) => b.id === activeId) || branches[0];
        const branchId = primary?.id || '';
        const percent = clamp(Number(module.progress?.percent || 0), 0, 100);
        const branchTags = branches.length ? branches.map((b) => `<span class="ar-outline-branch ${b.alert ? 'has-alert' : ''}"><i class="dot-${esc(b.status)}"></i><code>${esc(b.gitBranch)}</code></span>`).join(' ') : '<span class="ar-outline-branch is-muted">未关联 Git 分支</span>';
        const active = branches.some((b) => b.id === activeId) ? 'is-current' : '';
        const problem = module.problem || module.description || '尚未填写核心问题';
        return `<button type="button" class="ar-outline-row ${active}" data-action="outline-jump" data-branch="${esc(branchId)}" data-module="${esc(module.id)}" title="${branchId ? '定位画布分支并打开右侧抽屉' : '尚未关联分支：打开模块设置'}" aria-label="定位模块：${esc(module.name || '未命名模块')}">
          <span class="ar-outline-row-main"><span class="ar-outline-code">M${String(index + 1).padStart(2, '0')}</span><b class="ar-outline-name">${esc(module.name || '未命名模块')}</b><span class="ar-outline-meter" aria-hidden="true"><i style="width:${percent}%"></i></span><b class="ar-outline-percent">${percent}%</b><span class="ar-outline-branches">${branchTags}</span></span>
          <span class="ar-outline-detail"><span class="ar-outline-problem" title="${esc(problem)}"><em>核心问题</em>${esc(problem)}</span><span class="ar-outline-state"><em>做到哪了</em>${esc(module.brief || '尚未开始')}<i>→</i><em>下一步</em>${esc(module.nextTarget || '待定')}</span></span>
        </button>`;
      }).join('');
      return `<section class="ar-outline ${open ? 'is-open' : ''}">
        <div class="ar-outline-head"><button type="button" class="ar-outline-toggle" data-action="toggle-outline" aria-expanded="${open}" title="展开 / 折叠目标拆解总览"><span class="ar-outline-caret" aria-hidden="true">${open ? '▾' : '▸'}</span><span class="ar-outline-title">目标拆解总览</span><span class="ar-outline-kicker">总目标 → 开发模块</span><span class="ar-outline-count">${modules.length} 个模块</span></button><span class="ar-outline-goal" title="${esc(s.goal.title)}">总目标 · ${esc(s.goal.title)}</span><span class="ar-outline-hint">点击清单定位画布并展开分支抽屉</span></div>
        ${open ? (modules.length ? `<div class="ar-outline-list">${rows}</div>` : '<div class="ar-modules-empty">还没有拆解模块。确认规划后会在这里出现「总目标 → 模块 → 分支」清单。</div>') : ''}
      </section>`;
    }

    function renderMain(s, ui) {
      if (!s.goal) return renderOnboarding(s);
      const locked = s.currentVersion?.status === 'archived';
      const vid = s.currentVersionId ?? s.versions?.[0]?.id;
      const archivedVersions = (s.versions || []).filter((v) => v.id !== vid && v.status === 'archived');
      const milestones = archivedVersions.map((v) => `<details class="ar-milestone" ${v.id === s.currentVersion?.parentVersionId ? 'open' : ''}><summary><span class="ar-milestone-lock">▣</span><b>${esc(v.label)} 已归档</b><span>${esc(v.title || '')}</span></summary><p>${esc(v.description || '历史版本已锁定，只读查看。')}</p><button type="button" class="ar-mini-btn" data-action="select-version" data-version="${esc(v.id)}">只读查看 ${esc(v.label)}</button></details>`).join('');
      const currentInherited = (s.branches || []).filter((b) => (b.version ?? vid) === vid && b.derivedFromBranchId);
      const vis = (s.branches || []).filter((b) => (b.version ?? vid) === vid);
      return `<main class="ar-main">
        <section class="ar-section-head">
          <div><div class="ar-eyebrow"><span>工作台</span><span class="ar-eyebrow-rule"></span><span class="ar-overall-code">BRANCH MAP</span></div><h2>${s.autoPlan ? '规划预览' : s.changes?.draft ? '正式分支' : '并行分支'} <span class="ar-count-badge">${s.autoPlan?.modules.length ?? vis.length}</span></h2></div>
          <div class="ar-section-tools">${!locked && !s.changes?.draft && s.changes?.batches?.length?'<button class="ar-mini-btn" data-action="change-history">规划批次 · 撤销</button>':''}${locked ? `<span class="ar-locked-tag">🔒 ${esc(s.currentVersion?.label || '')} 归档 · 只读</span>` : ''}</div>
        </section>
        ${s.changes?.draft ? `<div class="ar-preview-strip"><b>${s.changes.draft.kind==='undo'?'撤销预览':'增量预览'} · ${s.changes.draft.rows.length} 项</b><span>${esc(s.changes.draft.summary)}</span><button class="ar-mini-btn" data-action="change-open">查看差异</button><button class="ar-mini-btn" data-action="change-cancel">取消草稿</button></div>` : ''}
        ${s.autoPlan ? `<div class="ar-preview-strip"><b>首批可并行 · ${s.autoPlan.modules.filter(m=>!m.dependsOn.length).map(m=>esc(m.name)).join('、')}</b><span title="${esc(s.autoPlan.summary)}">${esc(s.autoPlan.summary)}</span><button class="ar-mini-btn" data-action="auto-plan-replan">调整方案</button><button class="ar-mini-btn" data-action="discard-plan">取消草稿</button></div>` : renderModules(s, ui)}
        ${s.planning?.historical ? '<button class="ar-mini-btn" data-action="historical-plan">历史草稿已失效 · 查看或取消</button>' : ''}
        <div class="ar-workspace-row">${(milestones || currentInherited.length) ? `<aside class="ar-version-rail">${milestones}${currentInherited.length ? `<div class="ar-inherit-note"><b>跨版本继承</b>${currentInherited.map((b) => `<button type="button" class="ar-inherit-link" data-action="open-branch" data-branch="${esc(b.id)}">⤳ ${esc(b.title)} <small>继承自 ${esc((s.branches.find((x) => x.id === b.derivedFromBranchId) || {}).title || '上一版本')}</small></button>`).join('')}</div>` : ''}</aside>` : ''}${renderGraph(s, ui?.view)}</div>
        <div class="ar-loop-note"><span class="ar-loop-step"><b>01</b> 节点执行</span><span class="ar-loop-arrow">→</span><span class="ar-loop-step"><b>02</b> 对比 Git diff 审计</span><span class="ar-loop-arrow">→</span><span class="ar-loop-step"><b>03</b> 你验收</span><span class="ar-loop-arrow">→</span><span class="ar-loop-step"><b>04</b> Squash 正式 commit</span><span class="ar-loop-source">事实源 <code>.ai-roadmap/</code> · 运行账本 Git</span></div>
      </main>`;
    }

    function auditSummary(node, branchId) {
      const audit = node.audit;
      if (!audit) return '';
      const warn = audit.status === 'warning';
      const files = audit.files || [];
      const anomalies = audit.anomalies || [];
      return `<div class="ar-audit-card ${warn ? 'is-warn' : 'is-clean'}">
        <div class="ar-audit-head"><span class="ar-audit-title"><i></i>${warn ? '审计发现偏离' : '审计通过'}</span><span class="ar-audit-stats">${audit.total.files} 个文件 <b>+${audit.total.additions}</b> <b class="del">−${audit.total.deletions}</b></span></div>
        ${warn ? `<ul class="ar-anomaly-list">${anomalies.map((item) => `<li>${item.path ? `<code>${esc(item.path)}</code>` : '<code>节点改动</code>'} · ${esc(item.reason)}</li>`).join('')}</ul>` : `<p class="ar-audit-note">改动路径落在当前节点边界内，未发现偏离。</p>`}
        ${warn ? `<p class="ar-audit-note">当前允许路径（Git 仓库根相对） · ${esc(Array.isArray(audit.scope) ? audit.scope.join('、') || '未额外限制' : audit.scope || '未额外限制')}。${node.scopeRepair || audit.scopePrefixWarning || audit.scopeFormatWarning ? '先查看路径修复预览并确认，再重新审计。' : '请核对范围、提出修改或重新审计。'}</p>` : ''}
        ${node.scopeRepair ? `<div class="ar-scope-repair-prompt"><b>允许路径疑似存在格式或根目录前缀问题。</b><span>查看原清单、建议路径和歧义，确认后重新审计。</span><button type="button" class="ar-btn ar-btn-small" data-action="preview-scope-repair" data-branch="${esc(branchId || '')}" data-node="${esc(node.id)}">查看路径修复预览</button></div>` : ''}
        ${files.length ? `<details class="ar-fold ar-files-fold"><summary><span class="ar-fold-label">改动文件</span><span class="ar-fold-title">${files.length} 个文件</span><span class="ar-fold-arrow">⌄</span></summary><ul class="ar-file-list">${files.map((file) => `<li><span class="ar-file-status">${esc(String(file.status || 'M').charAt(0))}</span><code>${esc(file.path)}</code><span class="ar-file-stat"><b>+${file.additions ?? 0}</b> <em>−${file.deletions ?? 0}</em></span></li>`).join('')}</ul></details>` : ''}
        ${audit.exhausted ? '<p class="ar-exhausted">自动重试已达上限，等待你决定：继续重新派发、冷重启，或强制验收。</p>' : ''}
      </div>`;
    }

    function renderNodeActions(branch, node) {
      if (branch.status === 'merged') return `<div class="ar-node-actions">${node.startSha || node.commit ? `<button type="button" class="ar-btn ar-btn-small" data-action="view-diff" data-branch="${esc(branch.id)}" data-node="${esc(node.id)}">展开 Diff</button>` : ''}</div>`;
      const merged = false;
      const idAttrs = `data-branch="${esc(branch.id)}" data-node="${esc(node.id)}"`;
      let actions = '';
      if (node.status === 'running') {
        actions += `<button type="button" class="ar-btn ar-btn-small" data-action="cold-restart" ${idAttrs}>⟲ 冷重启</button>`;
      } else if (node.status === 'review') {
        if (!node.scopeRepair && node.audit?.status === 'clean' && branch.acceptance?.status !== 'blocked') actions += `<button type="button" class="ar-btn ar-btn-primary ar-btn-small" data-action="review-approve" ${idAttrs}>验收并 Squash</button>`;
        actions += `<button type="button" class="ar-btn ar-btn-small" data-action="audit-node" ${idAttrs}>重新审计</button>`;
        if (!node.scopeRepair && node.audit?.status === 'warning' && !node.audit.blocking && !node.audit.scopePrefixWarning &&
            !node.audit.scopeFormatWarning && !['failed', 'interrupted'].includes(branch.acceptance?.testStatus) &&
            !node.audit.anomalies?.some(a => a.blocking || a.nonBypassable || ['INDEX', 'SECURITY'].includes(a.code)))
          actions += `<button type="button" class="ar-btn ar-btn-danger-quiet ar-btn-small" data-action="force-approve" ${idAttrs}>强制验收</button>`;
        actions += `<button type="button" class="ar-btn ar-btn-small" data-action="cold-restart" ${idAttrs}>⟲ 冷重启</button>`;
      } else if (node.status === 'blocked') {
        actions += `<button type="button" class="ar-btn ar-btn-primary ar-btn-small" data-action="continue-work" ${idAttrs}>继续开发</button>`;
        if (node.startSha) actions += `<button type="button" class="ar-btn ar-btn-small" data-action="view-diff" ${idAttrs}>查看现场</button>`;
        actions += `<button type="button" class="ar-btn ar-btn-small" data-action="edit-branch" ${idAttrs}>重新规划</button>`;
        actions += `<button type="button" class="ar-btn ar-btn-small" data-action="cold-restart" ${idAttrs}>⟲ 冷重启（先存 WIP）</button>`;
        if (node.startSha) actions += `<button type="button" class="ar-btn ar-btn-small" data-action="audit-node" ${idAttrs}>审计改动</button>`;
      } else if (node.status === 'pending') {
        actions += `<button type="button" class="ar-btn ar-btn-primary ar-btn-small" data-action="dispatch-node" ${idAttrs}>派发 Agent</button>`;
      } else if (node.status === 'done') {
        actions += `<span class="ar-done-stamp">✓ 已生成正式 commit ${esc(node.commit?.shortSha || '')}</span>`;
      }
      if (node.status !== 'blocked' && (node.startSha || node.audit || node.commit)) actions += `<button type="button" class="ar-btn ar-btn-small" data-action="view-diff" ${idAttrs}>展开 Diff</button>`;
      return `<div class="ar-node-actions">${actions}</div>`;
    }

    function renderNode(branch, node, index, audit) {
      const wips = node.wip || [];
      const run = node.run;
      const running = node.status === 'running';
      const chips = [];
      wips.forEach((wip, wipIndex) => {
        chips.push(`<span class="ar-commit-chip ar-chip-wip" title="${esc(wip.message || '')} · ${esc(fullTime(wip.at))} · ${esc(wip.sha || '')}">WIP ${wipIndex + 1} · ${esc(short(wip.shortSha || wip.sha))}</span>`);
      });
      if (node.commit) chips.push(`<span class="ar-commit-chip ar-chip-commit" title="${esc(node.commit.message || '')} · ${esc(fullTime(node.commit.at))} · ${esc(node.commit.sha || '')}">✦ 正式 commit ${esc(node.commit.shortSha)}</span>`);
      if (node.status === 'review' && branch.local?.headSha && branch.local.headSha !== node.startSha) {
        const head = branch.local.headSha;
        const kind = node.pluginCheckpoint?.sha === head || wips.some(w => w.sha === head) ? 'WIP 检查点' : '已有提交';
        chips.push(`<span class="ar-commit-chip ar-chip-wip">${kind} · ${esc(short(head))} · 未验收</span>`);
      }
      const runState = run ? (run.status === 'running' || run.status === 'starting' ? '执行中' : run.status === 'completed' ? '已结束' : run.status === 'interrupted' ? '已中断' : run.status === 'aborted' ? '已中止' : '异常结束') : '';
      const runFold = run ? `<details class="ar-fold ar-log-fold"><summary><span class="ar-fold-label">执行日志</span><span class="ar-fold-title">${esc(runState)}${run.stopReason ? ` · ${esc(run.stopReason)}` : ''}</span><span class="ar-fold-arrow">⌄</span></summary><div class="ar-run-log"><div class="ar-run-log-meta"><span>run ${esc(run.runId || '')}</span>${run.diagnostic ? `<span class="ar-run-diag">${esc(run.diagnostic)}</span>` : ''}</div><pre>${esc(run.output || (run.status === 'running' || run.status === 'starting' ? '执行 Agent 正在工作，完成后这里会出现最终输出。' : '没有返回文字输出。'))}</pre></div></details>` : '';
      return `<article class="ar-node st-${esc(node.status)}" data-node-card="${esc(node.id)}">
        <div class="ar-node-head"><span class="ar-node-index">${String(index + 1).padStart(2, '0')}</span><div class="ar-node-title-wrap"><h4>${esc(node.title)}</h4><span class="ar-node-id">${esc(node.id)}${node.retries ? ` · 已自动纠偏 ${node.retries} 次` : ''}</span></div>${statusPill(node.status)}</div>
        <p class="ar-node-goal">${esc(node.goal)}</p>
        ${Array.isArray(node.scope) && node.scope.length ? `<div class="ar-scope"><span>允许路径</span>${node.scope.map((part) => `<code>${esc(part)}</code>`).join('')}</div>` : (node.scope && !Array.isArray(node.scope) ? `<div class="ar-scope ar-scope-invalid"><span>允许路径（旧格式，待确认修复）</span><code>${esc(String(node.scope))}</code></div>` : '')}
        ${chips.length ? `<div class="ar-node-chips">${chips.join('')}</div>` : ''}
        ${node.audit ? auditSummary(node, branch.id) : node.scopeRepair ? `<button class="ar-btn" data-action="preview-scope-repair" data-branch="${esc(branch.id)}" data-node="${esc(node.id)}">查看路径修复预览</button>` : ''}
        ${runFold}
        ${renderNodeActions(branch, node)}
      </article>`;
    }

    function renderStageReceipt(branch, nodes, canEdit) {
      const withReceipt = [...nodes].reverse().find((node) => node.stageResult);
      const receipt = withReceipt?.stageResult;
      const nextStage = branch.nextStage;
      if (!receipt && !nextStage) return '';
      const tests = receipt?.tests || [];
      return `${receipt ? `<section class="ar-stage-outcome">
        <div class="ar-stage-kicker"><span>阶段成果</span><small>执行 Agent 自报，不等于验收证据</small></div>
        ${receipt.userFacing ? `<p class="ar-stage-plain">${esc(receipt.userFacing)}</p>` : ''}
        ${receipt.completed?.length ? `<h4>已完成</h4><ul class="ar-stage-checks">${receipt.completed.map((item) => `<li>${esc(item)}</li>`).join('')}</ul>` : ''}
        ${tests.length ? `<div class="ar-stage-tests"><b>Agent 自报测试</b>${tests.map((test) => `<span class="ar-stage-test ${test.exitCode === 0 ? 'is-pass' : test.exitCode == null ? '' : 'is-fail'}">${esc(test.command)} · ${test.exitCode == null ? (test.passed ? '自报通过' : '未通过') : `exit ${test.exitCode}`}</span>`).join('')}</div>` : ''}
        ${receipt.issues?.length ? `<div class="ar-stage-issues"><b>遗留问题 / 风险</b><ul>${receipt.issues.map((item) => `<li>${esc(item)}</li>`).join('')}</ul></div>` : ''}
        ${receipt.warnings?.length ? `<p class="ar-stage-warning">${esc(receipt.warnings.join('；'))}</p>` : ''}
        <p class="ar-stage-evidence-note">测试只作为证据。验收由你确认，合并需另行确认。</p>
      </section>` : ''}
      ${nextStage?.prompt ? `<section class="ar-next-stage">
        <div class="ar-stage-kicker"><span>下一阶段 · 等待你确认</span><small>未确认前不会自动执行</small></div>
        <h4>${esc(nextStage.title || '下一步')}</h4>
        <p>${esc(nextStage.goal || '')}</p><p>允许路径（Git 仓库根相对） · ${esc((nextStage.scope || []).join('、'))}</p>
        ${(nextStage.scopeWarnings || []).map(w=>`<p class="ar-stage-warning">${esc(w.reason)}</p>`).join('')}
        ${nextStage.status === 'needs_reconfirmation' ? `<p class="ar-stage-warning">${esc(nextStage.reconfirmationReason)}</p>` : ''}
        ${canEdit ? `<div class="ar-next-stage-actions"><button type="button" class="ar-btn ar-btn-primary ar-btn-small" data-action="open-next-stage" ${branch.acceptance?.status === 'blocked' || nextStage.status === 'needs_reconfirmation' || !nextStage.scope?.length ? 'disabled' : ''} data-branch="${esc(branch.id)}" data-stage="${esc(nextStage.id)}">查看下一阶段并确认 →</button></div>` : ''}
      </section>` : ''}`;
    }

    function renderOverviewTab(branch, s) {
      const audit = s.audit;
      const nodes = branch.nodes || [];
      const done = nodes.filter((node) => node.status === 'done').length;
      const recentAuditNode = [...nodes].reverse().find((node) => node.audit) || [...nodes].reverse().find((node) => node.commit) || nodes[nodes.length - 1];
      const hasDiff = recentAuditNode && (recentAuditNode.startSha || recentAuditNode.audit || recentAuditNode.commit);
      const canEdit = branch.status !== 'merged';
      const acceptance = branch.acceptance || null;
      const local = branch.local || {};
      const evidence = branch.evidence || {};
      const state = branchState(branch);
      const shortSha = local.headSha ? String(local.headSha).slice(0, 8) : '—';
      const test = evidence.test;
      const manual = evidence.manual;
      const testTone = acceptance?.testStatus === 'passed' ? 'pass' : acceptance?.testStatus === 'failed' ? 'fail' : 'none';
      const testText = esc(acceptance?.testLabel || '未执行');
      const testNode = [...nodes].reverse().find(n => n.run?.runId && ['review','done'].includes(n.status));
      const canTest = testNode && local.fingerprint && !branch.archived && !nodes.some(n => n.status === 'running');
      const testAttrs = `data-branch="${esc(branch.id)}" data-node="${esc(testNode?.id || '')}"`;
      const manualText = manual ? `人工确认 · ${esc(String(manual.sha || '').slice(0, 8))}` : '';
      return `<div class="ar-overview">
        ${branch.alert ? `<div class="ar-alert-banner"><span class="ar-alert-pin"></span><div><b>审计红点</b><p>${esc(branch.alertMessage || '这个分支有偏离当前节点目标的改动，打开节点查看审计。')}</p></div></div>` : ''}
        ${acceptance ? `<section class="ar-evidence-card" data-acceptance="${esc(acceptance.status)}">
          <div class="ar-evidence-head">
            <div><div class="ar-eyebrow"><span>证据验收</span><span class="ar-eyebrow-rule"></span><span class="ar-overall-code">EVIDENCE FIRST</span></div><h3>预估进度 <b>${acceptance.estimatedProgress}%</b><small>按客观阶段估算，不等于验收通过</small></h3></div>
            ${branchStatePill(branch)}
          </div>
          <p class="ar-evidence-reason">${esc((acceptance.reasons || []).join('；') || (acceptance.status === 'delivered' ? '已合入目标分支，完成交付。' : '等待开发产出可验收的证据。'))}</p>
          <div class="ar-evidence-facts">
            <span>HEAD <code title="${esc(local.headSha || '')}">${esc(shortSha)}</code></span>
            <span>工作区 ${local.dirty ? '有未提交改动' : '干净'}</span>
            <span>改动 <b>${(local.changedFiles || []).length}</b> 个文件</span>
            ${Number.isFinite(local.behindMain) ? `<span>落后主干 <b>${local.behindMain}</b></span>` : ''}
          </div>
          ${local.latestCommit ? `<p class="ar-evidence-commit">最新本地提交 <code>${esc(local.latestCommit)}</code></p>` : ''}
          <div class="ar-evidence-proofs" aria-label="验收证据明细">
            <span class="ar-proof-chip tone-${testTone}">${testText}</span>
            ${manualText ? `<span class="ar-proof-chip tone-pass">${manualText}${canEdit && (local.dirty || manual.sha !== local.headSha) ? ' · 验收已过期' : ''}</span>` : ''}
            ${!test ? '<span class="ar-proof-empty">本机测试不能代替人工验收。</span>' : ''}
          </div>
          ${test ? `<details class="ar-fold"><summary class="ar-fold-title">${testTone === 'fail' || test.result === 'interrupted' ? '查看错误' : '查看测试记录'}</summary>
            <p class="ar-evidence-reason">${esc(test.command || '人工记录')} · ${esc(String(test.sha || '').slice(0, 8))} · ${esc(test.exitCode == null ? '未取得退出码' : '退出码 ' + test.exitCode)}</p>
            <p class="ar-evidence-reason">${esc(test.summary || '历史记录无摘要')} · ${esc(test.at ? new Date(test.at).toLocaleString() : '时间未知')}</p></details>` : ''}
          <div class="ar-overlap-panel ${branch.overlapWarnings?.length ? 'has-warning' : ''}">
            <b>${branch.overlapWarnings?.length ? '⚠ 重叠修改' : '同文件影响检查'}</b>
            ${branch.overlapWarnings?.length
              ? `<p>其他活跃分支也改到了这些文件。建议先合并其中一个分支，再让 AI 同步处理。</p><ul>${branch.overlapWarnings.map((item) => `<li><code>${esc(item.path)}</code><span>${(item.branches || []).map((other) => esc(other.title || other.gitBranch || other.id)).join(' · ')}</span></li>`).join('')}</ul>`
              : '<p>未发现与其他活跃分支修改同一个文件。</p>'}
          </div>
          ${canEdit ? `<div class="ar-evidence-actions">
            ${canTest ? `<button type="button" class="ar-btn ar-btn-primary ar-btn-small" data-action="run-local-tests" ${testAttrs}>${test ? '重新测试' : '运行本机测试'}</button>
              ${testTone === 'fail' ? `<button type="button" class="ar-btn ar-btn-small" data-action="${testNode.status === 'done' ? 'add-node' : 'fix-tests'}" ${testAttrs}>${testNode.status === 'done' ? '新增修复节点' : '让 AI 修复'}</button>`
                : `<button type="button" class="ar-btn ar-btn-small" data-action="record-test-pass" ${testAttrs}>人工记录通过</button>`}
              <button type="button" class="ar-btn ar-btn-small ar-btn-danger-quiet" data-action="record-test-fail" ${testAttrs}>人工记录失败</button>` : ''}
            <button type="button" class="ar-btn ar-btn-quiet ar-btn-small" data-action="refresh-branch-summary" data-branch="${esc(branch.id)}">✦ 刷新 AI 人话摘要</button></div>` : ''}
        </section>` : ''}
        ${renderStageReceipt(branch, nodes, canEdit)}
        <section class="ar-goal-brief">
          <div class="ar-brief-head"><div class="ar-eyebrow"><span>分支目标与方案</span><span class="ar-eyebrow-rule"></span><span class="ar-overall-code">${esc(branch.gitBranch)}</span></div>${canEdit ? `<button type="button" class="ar-mini-btn" data-action="edit-branch" data-branch="${esc(branch.id)}">编辑目标 / 方案</button>` : ''}</div>
          <div class="ar-brief-grid"><div><span class="ar-field-label">目标</span><p class="ar-brief-text">${esc(branch.goal)}</p></div><div><span class="ar-field-label">当前方案</span><p class="ar-brief-text ${branch.plan ? '' : 'is-empty'}">${branch.plan ? esc(branch.plan) : '尚未填写方案。'}</p></div></div>
          <div class="ar-brief-status"><div><span class="ar-field-label">现状摘要</span><p>${esc(branch.displaySummary)}</p></div><div><span class="ar-field-label">下一步目标</span><p class="ar-next-highlight">${esc(branch.displayNextTarget)}</p></div></div>
        </section>
        <section class="ar-change-brief"><div class="ar-change-head"><div><div class="ar-eyebrow"><span>大白话改动摘要</span><span class="ar-eyebrow-rule"></span><span class="ar-overall-code">PLAIN CHANGE</span></div><p>${esc(branch.plainChangeSummary || '还没有可展示的改动。')}</p></div>${hasDiff ? `<button type="button" class="ar-btn ar-btn-quiet ar-btn-small" data-action="view-diff" data-branch="${esc(branch.id)}" data-node="${esc(recentAuditNode.id)}">展开 Diff <span aria-hidden="true">⌄</span></button>` : ''}</div></section>
        <div class="ar-nodes-head"><div><h3>节点</h3><span class="ar-nodes-count">${done}/${nodes.length} 已验收</span></div>${canEdit ? `<button type="button" class="ar-btn ar-btn-quiet ar-btn-small" data-action="add-node" data-branch="${esc(branch.id)}">＋ 添加节点</button>` : ''}</div>
        <div class="ar-node-list">${nodes.length ? nodes.map((node, index) => renderNode(branch, node, index, audit)).join('') : `<div class="ar-inline-empty"><span class="ar-empty-index">01</span><div><b>还没有执行节点</b><p>把这条分支拆成一个边界清楚、可独立验收的第一步。</p></div><button type="button" class="ar-btn ar-btn-primary ar-btn-small" data-action="add-node" data-branch="${esc(branch.id)}">＋ 添加第一个节点</button></div>`}</div>
        <div class="ar-branch-meta">${branch.materialized === false
          ? `<span>Git 分支 <code>${esc(branch.gitBranch)}</code> · 仅规划，尚未创建</span><span>Worktree <code>首次派发时按需创建</code></span>`
          : `<span>Git 分支 <code>${esc(branch.gitBranch)}</code></span><span>Worktree <code title="${esc(branch.worktreePath)}">${esc(branch.worktreePath)}</code></span>`}</div>
      </div>`;
    }

    function eventTone(type) {
      if (['audit_warning', 'run_failed', 'audit_retry_failed', 'run_interrupted', 'merge_conflict'].includes(type)) return 'danger';
      if (['approved', 'merged', 'audit_clean'].includes(type)) return 'good';
      if (['wip', 'audit_retry', 'audit_exhausted', 'merge_preview'].includes(type)) return 'warn';
      return 'neutral';
    }
    function eventGlyph(type) {
      if (type === 'prompt') return '⌘';
      if (type === 'audit_warning') return '!';
      if (type === 'audit_clean' || type === 'approved' || type === 'merged') return '✓';
      if (type === 'wip') return '◫';
      if (type === 'cold_restart') return '⟲';
      if (type === 'run_started' || type === 'run_finished' || type === 'run_failed' || type === 'run_interrupted') return '▷';
      if (type === 'node_added' || type === 'branch_created') return '+';
      if (type === 'merge_preview' || type === 'merge_conflict') return '⇄';
      return '·';
    }
    function renderEvent(event) {
      const type = event.type || 'event';
      const time = `<time title="${esc(fullTime(event.at))}">${esc(fmtTime(event.at))}</time>`;
      if (type === 'cold_restart') {
        const wipSha = event.meta?.wipSha;
        return `<div class="ar-restart" role="separator" aria-label="会话轮换分割线"><div class="ar-restart-rule"><span></span><span class="ar-restart-label">⟲ ${esc(({token_threshold:"Token 阈值轮换",node_approved:"节点验收轮换",next_stage:"下一阶段轮换",manual:"手动冷重启"})[event.meta?.reason] || "会话轮换")}</span><span></span></div><div class="ar-restart-card"><div class="ar-restart-top"><b>${esc(event.title || '冷重启')}</b>${time}</div><p>${esc(event.text || '')}</p>${wipSha ? `<span class="ar-restart-wip">冷重启前已自动 WIP 存档 <code>${esc(short(wipSha))}</code></span>` : ''}<span class="ar-restart-note">路线图已有对话事件保留在分割线上方；新执行会话从下方开始。</span></div></div>`;
      }
      if (type === 'reporter') {
        const report = event.reporter || event.meta?.reporter || {};
        const modelLabel = event.model ? String(event.model).split('/').pop() : '';
        return `<article class="ar-event tone-good ar-reporter-event" data-event-type="reporter"><div class="ar-event-rail"><span class="ar-event-glyph">✎</span><i></i></div><div class="ar-event-body"><div class="ar-event-top"><b>${esc(event.title || 'AI 自动进度摘要')}</b>${modelLabel ? `<span class="ar-event-model" title="${esc(event.model)}">${esc(modelLabel)}</span>` : ''}${time}</div><div class="ar-reporter-grid"><div><span class="ar-reporter-label">进展摘要</span><p>${esc(report.summary || event.text || '')}</p></div><div><span class="ar-reporter-label">状态 / 风险</span><p>${esc(report.status || '完成度已更新，暂无风险信息。')}</p></div><div><span class="ar-reporter-label">下一步提示词</span><p>${esc(report.nextPrompt || '已预填到下方输入框。')}</p></div></div>${event.nodeId ? `<span class="ar-event-ref">节点 ${esc(event.nodeId)}</span>` : ''}</div></article>`;
      }
      if (type === 'user_message' || type === 'stage_revision_requested') {
        const label = type === 'stage_revision_requested' ? '用户修改要求'
          : event.source === 'main' || event.source === 'controller' ? '主对话派发' : '用户消息 · 分支对话';
        return `<article class="ar-chat-message ar-chat-user" data-event-type="${esc(type)}"><div class="ar-chat-head"><b>${label}</b>${time}</div><div class="ar-chat-bubble">${esc(event.text || '')}</div>${event.nodeId ? `<span class="ar-event-ref">节点 ${esc(event.nodeId)}${event.delivered ? ` · 已带入 ${esc(event.delivery === 'next_run' ? '下一次执行' : '执行会话')}` : ''}</span>` : ''}</article>`;
      }
      if (type === 'run_finished' || type === 'run_interrupted') {
        const reply = String(event.text || '').replace(/<!--\s*AI_ROADMAP_STAGE_RESULT\s*-->[\s\S]*?(?:<!--\s*\/AI_ROADMAP_STAGE_RESULT\s*-->|$)/g, '').trim();
        return `<article class="ar-chat-message ar-chat-agent" data-event-type="${esc(type)}"><div class="ar-chat-head"><span class="ar-chat-avatar">AI</span><b>执行 Agent</b>${event.model ? `<span class="ar-event-model" title="${esc(event.model)}">${esc(String(event.model).split('/').pop())}</span>` : ''}${time}</div><details class="ar-chat-reply" open><summary>自然语言回复 · 默认展开</summary><div class="ar-chat-bubble">${esc(reply || '执行 Agent 没有返回自然语言说明。')}</div></details>${event.nodeId ? `<span class="ar-event-ref">节点 ${esc(event.nodeId)}${event.runId ? ` · run ${esc(event.runId)}` : ''}</span>` : ''}</article>`;
      }
      if (type === 'prompt') {
        const badge = PROMPT_MODE[event.mode] || event.mode || '执行 Prompt';
        const promptLabel = event.mode === 'revision' ? '发给执行 Agent 的补充修改 Prompt' : event.mode === 'next_stage' ? '发给执行 Agent 的下一阶段 Prompt' : '完整执行 Prompt · 默认折叠';
        return `<details class="ar-event-fold event-prompt ar-chat-prompt"><summary><span class="ar-event-glyph">⌘</span><span class="ar-fold-main"><span class="ar-fold-label">${esc(promptLabel)}</span><span class="ar-fold-title">${esc(event.title || '')}</span></span><span class="ar-fold-badge">${esc(badge)}</span><span class="ar-fold-time">${esc(fmtClock(event.at))}</span><span class="ar-fold-arrow">⌄</span></summary><div class="ar-event-fold-body"><div class="ar-prompt-tools"><span>实际发给执行 Agent 的完整内容，默认收起</span><button type="button" class="ar-btn ar-btn-small" data-action="copy-prompt">复制 Prompt</button></div><pre class="ar-chat-prompt-text">${esc(event.text || '')}</pre>${event.nodeId ? `<span class="ar-event-ref">节点 ${esc(event.nodeId)}${event.runId ? ` · run ${esc(event.runId)}` : ''}</span>` : ''}</div></details>`;
      }
      if (type === 'run_started') {
        return `<div class="ar-chat-runline" data-event-type="run_started"><span class="ar-event-glyph">▷</span><b>主对话派发</b><span>${esc(event.title || '')}</span>${time}</div>`;
      }
      if (event.collapsed) {
        return `<details class="ar-event-fold event-${esc(type)}"><summary><span class="ar-event-glyph">${eventGlyph(type)}</span><span class="ar-fold-main"><span class="ar-fold-label">${type === 'stage_report' ? '阶段汇报 · 默认收起' : '技术详情'}</span><span class="ar-fold-title">${esc(event.title || '')}</span></span><span class="ar-fold-badge">默认收起</span><span class="ar-fold-time">${esc(fmtClock(event.at))}</span><span class="ar-fold-arrow">⌄</span></summary><div class="ar-event-fold-body"><pre>${esc(event.text || '')}</pre>${event.nodeId ? `<span class="ar-event-ref">节点 ${esc(event.nodeId)}${event.runId ? ` · run ${esc(event.runId)}` : ''}</span>` : ''}</div></details>`;
      }
      return `<article class="ar-event tone-${eventTone(type)}" data-event-type="${esc(type)}"><div class="ar-event-rail"><span class="ar-event-glyph">${eventGlyph(type)}</span><i></i></div><div class="ar-event-body"><div class="ar-event-top"><b>${esc(event.title || type)}</b>${event.model ? `<span class="ar-event-model" title="${esc(event.model)}">${esc(String(event.model).split('/').pop())}</span>` : ''}${time}</div>${event.text ? `<p>${esc(event.text)}</p>` : ''}${event.nodeId ? `<span class="ar-event-ref">节点 ${esc(event.nodeId)}</span>` : ''}</div></article>`;
    }
    function modelShort(selection) {
      if (!selection?.model) return '';
      return `${String(selection.model).split('/').pop()}${selection.reasoningEffort ? ` · ${selection.reasoningEffort}` : ''}`;
    }
    function renderFlowTab(branch, events, ui) {
      const nativeDefault = ui.defaultModel;
      const config = branch.modelConfig?.mode === 'custom' ? branch.modelConfig : { mode: 'inherit' };
      const providers = ui.modelCatalog?.providers || [];
      const inheritedLabel = nativeDefault?.model
        ? `继承 DSH 默认 · ${nativeDefault.provider ? `${nativeDefault.provider}/` : ''}${nativeDefault.model}${nativeDefault.reasoningEffort ? ` · ${nativeDefault.reasoningEffort}` : ''}`
        : '继承 DSH 默认模型';
      const modelOptions = [`<option value="inherit" ${config.mode === 'inherit' ? 'selected' : ''} title="${esc(ui.defaultModelError || inheritedLabel)}">${esc(inheritedLabel)}</option>`]
        .concat(providers.flatMap((provider) => (provider.models || []).map((model) => {
          const key = JSON.stringify({ provider: provider.id, model: model.id });
          return `<option value="${esc(key)}" ${config.mode === 'custom' && config.provider === provider.id && config.model === model.id ? 'selected' : ''}>${esc(provider.label || provider.id)} / ${esc(model.label || model.id)}</option>`;
        }))).join('');
      const chosen = providers.flatMap((provider) => provider.models || []).find((model) => config.mode === 'custom' && model.id === config.model && provider.id === config.provider);
      const efforts = config.mode === 'custom' ? [...new Set([...(chosen?.reasoningEfforts || []), ...(config.reasoningEffort ? [config.reasoningEffort] : [])])] : [];
      const effortOptions = ['<option value="">模型默认</option>', ...efforts.map((effort) => `<option value="${esc(effort)}" ${config.reasoningEffort === effort ? 'selected' : ''}>${esc(effort)}</option>`)].join('');
      const locked = branch.archived || branch.status === 'merged';
      const draft = ui.draft && !locked ? ui.draft : null;
      return `<div class="ar-flow">
        <p class="ar-evidence-reason">${esc(branch.acceptance?.label)} · ${esc(branch.acceptance?.reasons?.join('；'))}</p>
        <div class="ar-flow-head"><div><div class="ar-eyebrow"><span>专属对话流</span><span class="ar-eyebrow-rule"></span><span class="ar-overall-code">APPEND-ONLY</span></div><p>节点事件、发出去的 Prompt 与 Agent 返回日志都在这里。Prompt 和日志默认折叠；冷重启只插一条分割线，旧记录原样留在上方。</p></div><span class="ar-flow-count">${events.length} 条记录</span></div>
        <div class="ar-event-list">${events.length ? events.map(renderEvent).join('') : `<div class="ar-flow-empty"><span class="ar-event-glyph">·</span><div><b>还没有对话记录</b><p>创建分支、添加节点或派发 Agent 后，事件会按时间追加在这里。</p></div></div>`}</div>
        <div class="ar-composer"><div class="ar-branch-model-config"><div class="ar-eyebrow"><span>本分支执行配置</span><span class="ar-eyebrow-rule"></span><span class="ar-overall-code">PERSISTED</span></div><p>修改只影响下一次派发 / 发送；正在运行或历史记录保留当时实际使用的模型。${branch.activeRunModel ? `当前运行：${esc(modelShort(branch.activeRunModel))}。` : ''}</p><div class="ar-branch-model-fields"><label><span>模型</span><select class="ar-model-select" data-branch-model data-branch="${esc(branch.id)}" aria-label="此分支的模型配置" ${locked ? 'disabled' : ''}>${modelOptions}</select></label><label><span>思考强度</span><select class="ar-model-select" data-branch-effort data-branch="${esc(branch.id)}" aria-label="此分支的思考强度" ${locked || config.mode !== 'custom' ? 'disabled' : ''}>${effortOptions}</select></label></div>${config.mode === 'custom' && !efforts.length ? '<p class="ar-composer-hint">宿主目录没有为该模型声明可选思考强度；保持模型默认，不强行提供不支持的档位。</p>' : ''}${ui.modelCatalog?.error ? `<p class="ar-composer-hint">${esc(ui.modelCatalog.error)}</p>` : ''}</div>${draft ? `<div class="ar-draft-banner"><span class="ar-draft-pin">✎</span><div><b>AI 汇报员已预填草稿</b><span>${esc(draft.model || '按此分支配置')} · 可直接发送，也可先改一句；发送后旧记录仍保留。</span></div></div>` : ''}<div class="ar-composer-meta"><span>活跃会话 <code>${esc(branch.activeSessionId || '未启动')}</code> · 已结束执行累计 <b>${branch.sessionTokenEstimated ? '约 ' : ''}${Number(branch.sessionTokenTotal || 0)}</b> tokens · ${branch.sessionTokenEstimated ? '估算（宿主用量不完整或历史记录）' : '按宿主已报告用量'} · 轮换阈值 ${Number(ui.autoCompactTokens || 0) || '—'}（执行结束后检查）</span><button type="button" class="ar-mini-btn" data-action="reset-context" data-branch="${esc(branch.id)}" ${locked ? 'disabled' : ''} title="立即 WIP 存档并切换新的 activeSessionId">⟲ 重置上下文</button></div><textarea class="ar-composer-input" data-composer data-branch="${esc(branch.id)}" rows="${draft ? 4 : 2}" placeholder="${locked ? '归档 / 已合并，不能再发送' : '直接告诉这条分支下一步怎么做；会写入同一份对话流并交给同一个活跃 Session。'}" ${locked ? 'disabled' : ''}>${draft ? esc(draft.text) : ''}</textarea><div class="ar-composer-actions"><span class="ar-composer-next-model">发送将使用：${esc(config.mode === 'custom' ? modelShort(config) : (nativeDefault ? modelShort(nativeDefault) : '继承 DSH 默认模型'))}</span><button type="button" class="ar-btn ar-btn-primary ar-btn-small" data-action="send-message" data-branch="${esc(branch.id)}" ${locked ? 'disabled' : ''}>发送并执行 <span aria-hidden="true">→</span></button></div><p class="ar-composer-hint">发给主对话的同步摘要会自动追加在下方；不压缩旧记录，工具 Prompt / 日志仍默认折叠。</p></div>
      </div>`;
    }

    const mergeAction = request => request.noChanges ? '确认交付（无改动）' : '确认 Squash 合并';

    function renderMergeTab(branch, s) {
      const request = branch.merge;
      const nodes = branch.nodes || [];
      const done = nodes.filter((node) => node.status === 'done').length;
      if (!request) {
        const conditions = [
          { ok: branch.acceptance?.status === 'mergeable', text: [branch.acceptance?.label,...(branch.acceptance?.reasons || [])].join(' · ') },
          { ok: nodes.length > 0 && done === nodes.length, text: `全部节点已验收（${done}/${nodes.length}）` },
          { ok: !branch.alert, text: branch.alert ? '分支存在审计红点，需要先处理' : '分支当前没有审计红点' },
        ];
        return `<div class="ar-merge-tab">
          <div class="ar-merge-hero"><div class="ar-merge-mark">⇄</div><div><div class="ar-eyebrow"><span>合并门禁</span><span class="ar-eyebrow-rule"></span><span class="ar-overall-code">SQUASH GATE</span></div><h3>把分支压成一个正式提交</h3><p>合并前先做一次只读预检：对比源分支和目标分支，列出改动和冲突文件，并给出摘要与合并建议。${branch.parentId ? '这个分支会先合回它的父分支；' : ''}任何冲突都不会被自动合并，最终由你确认。</p></div></div>
          <div class="ar-merge-checks"><div class="ar-field-label">当前已知条件</div>${conditions.map((item) => `<div class="ar-check-row ${item.ok ? 'is-ok' : 'is-warn'}"><span>${item.ok ? '✓' : '!'}</span>${esc(item.text)}</div>`).join('')}<div class="ar-check-row is-info"><span>i</span>目标工作区是否干净、是否与目标分支冲突，会在预览时实时检查。</div></div>
          <button type="button" class="ar-btn ar-btn-primary" data-action="preview-merge" data-branch="${esc(branch.id)}">生成合并预览 <span aria-hidden="true">→</span></button>
        </div>`;
      }
      const status = request.status === 'ready' && (branch.acceptance?.status !== 'mergeable' || request.sourceSha !== branch.local?.headSha) ? 'blocked' : request.status || 'blocked';
      const merged = status === 'merged';
      const cleanReady = status === 'ready';
      const mergedTitle = request.noChanges ? '已交付，代码无改动' : '已 Squash 合并';
      const label = request.noChanges && merged ? '已交付' : request.noChanges && cleanReady ? '可交付' : MERGE_LABEL[status] || status;
      const conflict = status === 'conflict';
      const files = request.changed?.files || [];
      return `<div class="ar-merge-tab">
        <p class="ar-evidence-reason">${esc(branch.acceptance?.label)} · ${esc(branch.acceptance?.reasons?.join('；'))}</p>
        <div class="ar-merge-state state-${esc(status)}"><span class="ar-merge-state-icon">${merged ? '✓' : conflict ? '!' : cleanReady ? '⇄' : '…'}</span><div><div class="ar-eyebrow"><span>合并预览</span><span class="ar-eyebrow-rule"></span><span class="ar-overall-code">${esc(fmtTime(request.requestedAt || request.mergedAt))}</span></div><h3>${esc(merged ? mergedTitle : conflict ? '检测到合并冲突，不会自动合并' : cleanReady ? '预览通过，等待你确认' : '暂不能合并')}</h3><span class="ar-merge-status-text">${esc(label)}${request.targetLabel ? ` → ${esc(request.targetLabel)}` : ''}</span></div></div>
        <div class="ar-merge-summary"><div class="ar-field-label">AI 摘要</div><p>${esc(request.summary || '')}</p></div>
        <div class="ar-merge-advice"><div class="ar-field-label">AI 合并建议</div><p>${esc(request.recommendation || '')}</p></div>
        ${request.warnings?.length ? `<div class="ar-merge-warnings"><div class="ar-field-label">合并前提醒</div><ul>${request.warnings.map((item) => `<li>${esc(item)}</li>`).join('')}</ul></div>` : ''}
        ${request.files?.length ? `<div class="ar-merge-conflicts"><div class="ar-field-label">冲突文件</div><ul>${request.files.map((file) => `<li><code>${esc(file)}</code></li>`).join('')}</ul></div>` : ''}
        ${files.length && !request.noChanges ? `<details class="ar-fold ar-merge-files"><summary><span class="ar-fold-label">本次合并改动</span><span class="ar-fold-title">${files.length} 个文件 · +${request.changed.total.additions} / −${request.changed.total.deletions}</span><span class="ar-fold-arrow">⌄</span></summary><ul class="ar-file-list">${files.map((file) => `<li><span class="ar-file-status">${esc(String(file.status || 'M').charAt(0))}</span><code>${esc(file.path)}</code><span class="ar-file-stat"><b>+${file.additions ?? 0}</b> <em>−${file.deletions ?? 0}</em></span></li>`).join('')}</ul></details>` : ''}
        ${merged ? `<div class="ar-merged-receipt"><span>✓</span><div><b>${request.noChanges ? '沿用目标提交' : '已生成合并提交'} <code>${esc(short(request.mergedSha))}</code></b><p>目标分支：<code>${esc(request.targetBranch || request.targetLabel || '')}</code> · ${esc(fullTime(request.mergedAt))}</p></div></div>` : ''}
        <div class="ar-merge-actions">${merged ? '' : cleanReady ? `<button type="button" class="ar-btn ar-btn-primary" data-action="confirm-merge" data-branch="${esc(branch.id)}">${mergeAction(request)} <span aria-hidden="true">→</span></button><button type="button" class="ar-btn ar-btn-quiet" data-action="preview-merge" data-branch="${esc(branch.id)}">重新预览</button>` : `<button type="button" class="ar-btn ar-btn-quiet" data-action="preview-merge" data-branch="${esc(branch.id)}">重新生成预览</button>${conflict ? '<span class="ar-merge-guard">先处理冲突，再重新预览与确认。默认不会替你自动合并。</span>' : ''}`}</div>
      </div>`;
    }

    function renderDrawer(s, ui) {
      if (!ui.drawerId) return '';
      const branch = s.branches.find((item) => item.id === ui.drawerId);
      if (!branch) return '';
      const events = s.sessions?.[branch.id]?.events || [];
      const tab = ui.drawerTab || 'overview';
      let body = '';
      if (tab === 'flow') body = renderFlowTab(branch, events, {
        ...ui, autoCompactTokens: s.autoCompactTokens, draft: s.sessions?.[branch.id]?.draft?.invalidatedReason ? null : s.sessions?.[branch.id]?.draft || null,
        defaultModel: s.defaultModel || null, defaultModelError: s.defaultModelError || '', modelCatalog: s.modelCatalog || { providers: [] },
      });
      else if (tab === 'merge') body = renderMergeTab(branch, s);
      else body = renderOverviewTab(branch, s);
      const promptCount = events.filter((event) => event.type === 'prompt' || event.collapsed).length;
      return `<div class="ar-layer">
        <div class="ar-scrim" data-action="close-drawer" aria-hidden="true"></div>
        <aside class="ar-drawer" role="dialog" aria-modal="true" aria-label="分支详情：${esc(branch.title)}">
          <header class="ar-drawer-head"><div class="ar-drawer-title"><div class="ar-eyebrow"><span>分支抽屉</span><span class="ar-eyebrow-rule"></span><span class="ar-overall-code">${esc(branch.gitBranch)}</span></div><h2>${esc(branch.title)}</h2><div class="ar-drawer-sub">${branchStatePill(branch)}<span>${esc(branch.displayNextTarget)}</span></div></div><div class="ar-drawer-head-actions"><button type="button" class="ar-drawer-utility" data-action="open-project-folder" data-path="${esc(s.root)}" title="在资源管理器中打开本地项目目录">📁 项目目录</button><button type="button" class="ar-drawer-utility" data-action="vg-files" data-branch="${esc(branch.id)}" title="查看这条分支的已改动文件">分支文件</button><button type="button" class="ar-icon-btn" data-action="refresh" title="刷新此分支" aria-label="刷新此分支">↻</button><button type="button" class="ar-icon-btn" data-action="close-drawer" aria-label="关闭分支抽屉">×</button></div></header>
          <div class="ar-tabs" role="tablist" aria-label="分支详情视图"><button type="button" role="tab" aria-selected="${tab === 'overview'}" class="ar-tab ${tab === 'overview' ? 'is-active' : ''}" data-action="drawer-tab" data-tab="overview">概览</button><button type="button" role="tab" aria-selected="${tab === 'flow'}" class="ar-tab ${tab === 'flow' ? 'is-active' : ''}" data-action="drawer-tab" data-tab="flow">对话流 <span>${events.length}</span></button><button type="button" role="tab" aria-selected="${tab === 'merge'}" class="ar-tab ${tab === 'merge' ? 'is-active' : ''}" data-action="drawer-tab" data-tab="merge">合并 <span>${branch.merge ? (branch.merge.status === 'merged' ? '✓' : '•') : ''}</span></button></div>
          <div class="ar-drawer-body" role="tabpanel">${body}</div>
        </aside>
      </div>`;
    }

    function field(label, control, hint) {
      return `<label class="ar-field"><span class="ar-field-label">${label}</span>${control}${hint ? `<span class="ar-field-hint">${hint}</span>` : ''}</label>`;
    }
    function modalFrame(title, kicker, content, wide = false) {
      return `<div class="ar-modal-wrap"><div class="ar-modal-scrim" data-action="close-dialog" aria-hidden="true"></div><section class="ar-modal ${wide ? 'ar-modal-wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}"><header class="ar-modal-head"><div><div class="ar-eyebrow"><span>${esc(kicker)}</span><span class="ar-eyebrow-rule"></span></div><h2>${esc(title)}</h2></div><button type="button" class="ar-icon-btn" data-action="close-dialog" aria-label="关闭弹窗">×</button></header><div class="ar-modal-body">${content}</div></section></div>`;
    }

    function planningProgressLabel(planning) {
      const p = planning?.progress;
      if (!p) return '准备规划请求…';
      const phase = {repository:'读取仓库目录摘要',model:'模型正在分析需求与依赖',receiving:'正在接收规划内容',validation:'正在校验分支、文件范围与依赖'}[p.phase] || '正在规划';
      return phase + ' · 已用 ' + Math.max(0, Math.floor((Date.now()-Date.parse(p.startedAt))/1000)) + ' 秒' + (p.outputChars ? ' · ' + p.outputChars + ' 字符' : '');
    }

    function renderAutoPlanDialog(s, dialog, ui) {
      if (dialog.loading) {
        return modalFrame('AI 正在拆解总目标', 'AI PLANNING', `<div class="ar-autoplan-loading"><span class="ar-spinner"></span><b role="status">${esc(planningProgressLabel(s.planning))}</b><p>预览期间不会创建任何 Git 分支或修改项目文件。</p>${s.planning?.status === 'generating' && s.planning.id ? '<button type="button" class="ar-btn" data-action="cancel-running-plan">取消规划</button>' : ''}</div>`);
      }
      const plan = s.autoPlan;
      if (!plan || !plan.modules?.length) return '';
      const hidden = ui.autoPlanHidden || [];
      const cards = plan.modules.map((m, i) => hidden.includes(i) ? '' : `<article class="ar-plan-module" data-plan-module data-index="${i}">
        <div class="ar-plan-module-head"><span class="ar-plan-num">${String(i + 1).padStart(2, '0')}</span><div class="ar-plan-main-fields"><label class="ar-plan-name"><span class="ar-field-label">建议分支标题</span><input class="ar-input" data-field="name" required maxlength="120" value="${esc(m.name)}"></label><label class="ar-plan-summary"><span class="ar-field-label">一句话交付物</span><input class="ar-input" data-field="summary" maxlength="300" value="${esc(m.summary || m.problem || '')}"></label></div><button type="button" class="ar-mini-btn ar-plan-remove" data-action="auto-plan-remove" title="删减这条建议分支">× 删减</button></div>
        <div class="ar-plan-meta"><span>所属模块 · ${esc(m.moduleName || m.name)}</span><span>${m.role === 'prerequisite' ? '技术前置' : '独立开发分支'}</span>${m.dependsOn?.length ? `<span>前置 · ${m.dependsOn.map(esc).join('、')}</span>` : '<span>无前置，可先开发</span>'}</div>
        ${m.rationale ? `<p class="ar-plan-rationale"><span>为何独立成分支</span>${esc(m.rationale)}</p>` : ''}
        <input type="hidden" data-field="moduleName" value="${esc(m.moduleName || m.name)}"><input type="hidden" data-field="role" value="${esc(m.role || 'feature')}"><input type="hidden" data-field="rationale" value="${esc(m.rationale || '')}">
        <label><span class="ar-field-label">允许改动路径（Git 仓库根相对，一行一条）</span><textarea class="ar-textarea ar-textarea-code" data-field="nodeScope" rows="3" placeholder="src/example/**">${esc(Array.isArray(m.firstNode?.scope) ? m.firstNode.scope.join('\n') : m.firstNode?.scope || '')}</textarea></label>
        ${(m.scopeWarnings || []).map(w=>`<p class="ar-stage-warning">${esc(w.reason)}</p>`).join('')}
        <details class="ar-plan-advanced">
          <summary><span>高级 / Git 规则</span><small>${esc(m.branchName || '分支名')} · 技术方案 · 节点验收命令 · 改动路径</small><i aria-hidden="true">▾</i></summary>
          <div class="ar-plan-advanced-body">
            <div class="ar-plan-grid"><label class="ar-plan-branch"><span class="ar-field-label">Git 分支</span><input class="ar-input ar-input-code" data-field="branchName" required maxlength="80" value="${esc(m.branchName)}"></label><label class="ar-plan-summary"><span class="ar-field-label">技术方案</span><textarea class="ar-textarea" data-field="plan" rows="5">${esc(m.plan || '')}</textarea></label></div>
            ${m.problem ? `<p class="ar-plan-problem"><span>要解决的核心问题</span>${esc(m.problem)}</p>` : ''}
            <div class="ar-plan-node"><span class="ar-plan-node-tag">首个节点</span><div class="ar-plan-node-fields"><label><span class="ar-field-label">节点标题</span><input class="ar-input" data-field="nodeTitle" maxlength="180" value="${esc(m.firstNode?.title || '')}"></label><label><span class="ar-field-label">可验收目标 / 验收命令</span><textarea class="ar-textarea" data-field="nodeGoal" rows="4">${esc(m.firstNode?.goal || '')}</textarea></label><label><span class="ar-field-label">技术契约 · 模块标识、加载路径、接口、数据结构</span><textarea class="ar-textarea" data-field="contract" rows="3">${esc(m.contract || '')}</textarea></label><input type="hidden" data-field="dependsOn" value="${esc((m.dependsOn || []).join(','))}"></div></div>
            ${m.dependsOn?.length ? `<p class="ar-plan-deps">依赖：${m.dependsOn.map((item) => `<span>${esc(item)}</span>`).join('')}</p>` : '<p class="ar-plan-deps is-parallel">并行起点 · 无前置依赖</p>'}
          </div>
        </details>
      </article>`).join('');
      return modalFrame('确认拆解方案', `AI PLAN · ${plan.modules.length} BRANCHES`, `<form data-form="auto-plan-confirm" data-plan-id="${esc(plan.id || '')}" class="ar-form ar-autoplan-form">
        <div class="ar-plan-lead"><div><b>${esc(plan.title || s.goal?.title || '总目标')}</b><p>这里列的是建议独立开发的 Git 分支；同一所属模块可以有多条。核对交付物、依赖和允许路径。所有路径以项目仓库根目录为基准（${esc(s.root)}）；项目名只用于真实同名子目录。</p></div><span class="ar-plan-model">${esc(plan.model || 'AI')}</span></div>
        <div class="ar-plan-modules">${cards}</div>
        <div class="ar-plan-footer"><label class="ar-plan-dispatch"><input type="checkbox" name="dispatch" value="1"><span><b>确认后立即派发可开工的首轮任务（可选）</b><small>确认只保存规划与依赖，不创建 Git 分支、worktree 或执行会话。勾选后只为可开工且有首节点的分支按需创建并派发；等待前置的继续保留为规划。</small></span></label><div class="ar-plan-actions"><button type="button" class="ar-btn ar-btn-quiet" data-action="auto-plan-replan">调整方案</button><button type="button" class="ar-btn ar-btn-quiet" data-action="cancel-auto-plan">取消</button><button type="submit" class="ar-btn ar-btn-ai">✓ 确认规划</button></div></div>
      </form>`, true);
    }

    function renderDialog(s, ui) {
      const dialog = ui.dialog;
      if (!dialog) return '';
      const branch = dialog.branchId ? s.branches.find((item) => item.id === dialog.branchId) : null;
      const node = branch && dialog.nodeId ? branch.nodes.find((item) => item.id === dialog.nodeId) : null;
      if (dialog.type==='change-open') return changeDialog(s);
      if (dialog.type==='change-history') return modalFrame('规划批次','仅可撤销未开工且没有后续修改的批次',`<div class="ar-form">${s.changes.batches.map(b=>`<article class="ar-plan-module"><b>${b.kind==='initial'?'初始规划':'增量规划'} · ${esc(b.summary)}</b><p>${esc(new Date(b.at).toLocaleString())}</p><button class="ar-btn" data-action="undo-preview" data-batch="${esc(b.id)}">预览撤销</button></article>`).join('')}</div>`);
      if (dialog.type === 'adjust-plan') return modalFrame('调整已保存的草稿','规划预览',`<form data-form="adjust-plan" data-id="${esc(s.autoPlan.id)}" class="ar-form"><label>请描述需要修改的内容<textarea class="ar-textarea" name="instruction" maxlength="8000" rows="4" required></textarea></label><button class="ar-btn ar-btn-ai" type="submit">生成调整后的草稿</button></form>`);
      if (dialog.type === 'historical-plan') return modalFrame('已失效 · 仅供核对','HISTORY',`<pre style="white-space:pre-wrap">${esc(JSON.stringify(s.planning.historical.modules,null,2))}</pre><button class="ar-btn" data-action="discard-plan">取消历史草稿</button>`);
      if (dialog.type === 'preview-detail') {
        const m = s.autoPlan?.modules.find(x=>x.draftId===dialog.branchId);
        if (!m) return '';
        return modalFrame(m.name,'规划预览',`<div class="ar-form">${[['所属模块',m.moduleName],['开发分支',m.branchName],['目标',m.summary || m.problem],['前置依赖',m.dependsOn.join('、') || '无，可首批开发'],['独立理由',m.rationale],['技术契约',m.contract],['首节点',m.firstNode.title],['验收要求',m.firstNode.goal],['允许路径',m.firstNode.scope.join('、')]].map(([label,value])=>'<div><b>'+label+'</b><p>'+esc(value)+'</p></div>').join('')}</div>`);
      }
      if (dialog.type === 'auto-plan') return renderAutoPlanDialog(s, dialog, ui);
      if (dialog.type === 'goal') {
        const goal = s.goal || {};
        const editing = !!s.goal;
        return modalFrame(editing ? '编辑总目标' : '设定总目标', editing ? 'EDIT OVERALL' : 'START HERE', `<form data-form="goal" class="ar-form">
          ${field('标题', `<input class="ar-input" name="title" data-autofocus required maxlength="180" autocomplete="off" placeholder="例如：把当前项目做成可交付的 MVP" value="${esc(goal.title || '')}">`)}
          ${field('总目标说明', `<textarea class="ar-textarea" name="objective" rows="3" placeholder="终点是什么、为谁做、怎样算达成。">${esc(goal.objective || '')}</textarea>`, '这是所有分支的北向标；写清结果，而不是罗列待办。')}
          ${field('全局方案', `<textarea class="ar-textarea" name="plan" rows="6" placeholder="跨分支的总体路线、阶段划分和取舍。">${esc(goal.plan || '')}</textarea>`, '全局方案入口和分支图上的总目标卡片都会展示它。')}
          <div class="ar-form-actions"><button type="button" class="ar-btn ar-btn-quiet" data-action="close-dialog">取消</button><button type="submit" class="ar-btn ar-btn-primary">保存总目标</button></div></form>`);
      }
      if (dialog.type === 'plan') {
        const goal = s.goal;
        return modalFrame('全局方案', 'OVERALL PLAN', `<div class="ar-plan-view"><div class="ar-plan-goal"><span class="ar-field-label">总目标</span><h3>${esc(goal.title)}</h3>${goal.objective ? `<p>${esc(goal.objective)}</p>` : ''}</div><div class="ar-plan-body"><span class="ar-field-label">路线与取舍</span>${goal.plan ? `<div class="ar-prose">${esc(goal.plan)}</div>` : `<p class="ar-empty-text">还没有全局方案。编辑总目标，把跨分支的总体路线写下来。</p>`}</div></div><div class="ar-form-actions"><button type="button" class="ar-btn ar-btn-quiet" data-action="edit-goal">编辑总目标 / 方案</button><button type="button" class="ar-btn ar-btn-primary" data-action="close-dialog">关闭</button></div>`);
      }
      if (dialog.type === 'issues') {
        const items = s.redItems || [];
        return modalFrame(`${items.length} 个红点待处理`, 'NEEDS ATTENTION', `<div class="ar-issue-list">${items.length ? items.map((item) => `<div class="ar-issue-row"><span class="ar-red-dot"></span><div><b>${item.kind === 'merge_conflict' ? '合并冲突' : '审计异常'}</b><p>${esc(item.message)}</p></div><button type="button" class="ar-btn ar-btn-small" data-action="issue-open-branch" data-branch="${esc(item.branchId)}">打开分支 <span aria-hidden="true">→</span></button></div>`).join('') : '<p class="ar-empty-text">没有红点。保持住。</p>'}</div>`);
      }
      if (dialog.type === 'project-init') {
        const candidates = s.workspaceCandidates || (s.projects || []).filter((item) => item.initialized === false);
        const wsOptions = candidates.map((item) => `<option value="${esc(item.root)}">${esc(item.name || basename(item.root))}</option>`).join('');
        return modalFrame('新建项目', 'NEW PROJECT', `<form data-form="project-init" class="ar-form">
          <p class="ar-form-lead-text">先给项目起个名字，再选一个本地目录。初始化只创建 <code>.ai-roadmap/</code>，不会改动现有业务文件，也不会修改当前对话绑定或任何项目的主对话。</p>
          ${field('项目显示名', `<input class="ar-input" name="name" data-autofocus required maxlength="24" autocomplete="off" placeholder="例如：我的日程助手">`, '会显示在顶部项目选择器里，可随时重命名。')}
          <div class="ar-field"><span class="ar-field-label">项目目录（本地绝对路径）</span><div class="ar-path-picker"><input class="ar-input" name="customRoot" autocomplete="off" spellcheck="false" placeholder="例如：D:\\Projects\\my-app"><button type="button" class="ar-btn ar-btn-quiet" data-action="choose-project-folder">选择文件夹…</button></div><span class="ar-field-hint">目录不存在时会为你创建；也可以直接点「选择文件夹…」。</span></div>
          ${candidates.length ? `<details class="ar-workspace-more"><summary>或从尚未初始化的 DSH 工作区中选择</summary><div class="ar-field"><select class="ar-input" name="workspaceRoot"><option value="">不选，使用上面的目录</option>${wsOptions}</select></div></details>` : ''}
          <div class="ar-form-actions"><button type="button" class="ar-btn ar-btn-quiet" data-action="close-dialog">取消</button><button type="submit" class="ar-btn ar-btn-primary">创建并打开项目</button></div></form>`);
      }
      if (dialog.type === 'rename-project') {
        return modalFrame('重命名项目', 'RENAME PROJECT', `<form data-form="rename-project" class="ar-form">
          ${field('项目显示名', `<input class="ar-input" name="name" data-autofocus required maxlength="24" autocomplete="off" value="${esc(dialog.name || '')}">`, '只改路线图里的显示名称，不改磁盘目录或分支名。')}
          <div class="ar-form-actions"><button type="button" class="ar-btn ar-btn-quiet" data-action="close-dialog">取消</button><button type="submit" class="ar-btn ar-btn-primary">保存名称</button></div></form>`);
      }
      if (dialog.type === 'bind-existing') {
        const snap = sessionSnapshot();
        const boundIds = new Set((s.boundSessions || []).map((item) => item.id));
        const rows = (snap?.ids || []).map((id) => snap.byId?.[id]).filter((row) => row && row.origin !== 'subagent' && !row.blank && !boundIds.has(row.id))
          .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
        const choices = rows.map((row) => `<option value="${esc(row.id)}">${esc(clipText(sessionLabel(row.id, row.displayTitle || row.title), 64))}</option>`).join('');
        return modalFrame('从现有对话中选择绑定', 'BIND EXISTING', `<form data-form="bind-existing" class="ar-form">
          ${rows.length ? field('已有 DSH 对话', `<select class="ar-input" name="targetSession" data-autofocus required>${choices}</select>`, '一个项目可以关联多个主对话；绑定只影响归属关系，不会修改任何历史消息。') : '<p class="ar-empty-text">当前 DSH 目录里没有其他可绑定的对话。可以先用「＋ 为此项目新建主对话」。</p>'}
          <div class="ar-form-actions"><button type="button" class="ar-btn ar-btn-quiet" data-action="close-dialog">取消</button><button type="submit" class="ar-btn ar-btn-primary" ${rows.length ? '' : 'disabled'}>绑定所选主对话</button></div></form>`);
      }
      if (dialog.type === 'branch') {
        const parent = dialog.parentId ? s.branches.find((item) => item.id === dialog.parentId) : null;
        const editing = dialog.mode === 'edit';
        const title = editing ? '编辑分支' : parent ? '从当前分支分叉' : '新建分支';
        const kicker = editing ? 'BRANCH BRIEF' : parent ? 'FORK BRANCH' : 'NEW BRANCH';
        const source = editing ? branch : parent;
        let content = `<form data-form="branch" data-mode="${esc(dialog.mode)}" data-branch="${esc(dialog.branchId || '')}" class="ar-form">
          ${parent ? `<div class="ar-parent-note"><span class="ar-parent-tag">⑂ 基线</span><div><b>${esc(parent.title)}</b><span>新分支会从这条分支的当前正式提交分叉，拥有独立 worktree。</span></div></div>` : ''}
          ${field('分支标题', `<input class="ar-input" name="title" data-autofocus required maxlength="180" autocomplete="off" placeholder="例如：路线图核心 · 状态与 Git 封装" value="${esc(source?.title || '')}">`)}
          ${field('分支目标', `<textarea class="ar-textarea" name="goal" rows="3" required placeholder="这条分支独立负责哪个大模块？做到什么程度算完成？">${esc(source?.goal || '')}</textarea>`)}
          ${field('技术契约', `<textarea class="ar-textarea" name="contract" rows="3" maxlength="8000" placeholder="模块标识、目录和加载入口、接口参数及数据结构">${esc(source?.contract || '')}</textarea>`, '会传递给直接相邻的执行分支，不改变允许路径。')}
          ${field('当前方案', `<textarea class="ar-textarea" name="plan" rows="4" placeholder="打算怎么实现、验证和交付？">${esc(source?.plan || '')}</textarea>`, '方案属于分支，不需要把全局路线复制进来。')}
          ${field('现状摘要', `<textarea class="ar-textarea" name="summary" rows="2" placeholder="现在做到哪了、有没有阻塞？">${editing ? esc(branch?.summary || '') : ''}</textarea>`)}
          ${field('下一步目标', `<input class="ar-input" name="nextTarget" maxlength="400" autocomplete="off" placeholder="马上要推进的那一步" value="${esc(editing ? (branch?.nextTarget || '') : '')}">`)}
          <div class="ar-form-actions"><button type="button" class="ar-btn ar-btn-quiet" data-action="close-dialog">取消</button><button type="submit" class="ar-btn ar-btn-primary">${editing ? '保存分支' : parent ? '确认分叉' : '创建分支'}</button></div></form>`;
        return modalFrame(title, kicker, content);
      }
      if (dialog.type === 'version') {
        const parent = s.versions?.find((v) => v.id === s.currentVersionId);
        return modalFrame('开启新版本', 'VERSION GATE', `<form data-form="version" class="ar-form">
          ${parent ? `<div class="ar-parent-note"><span class="ar-parent-tag">门禁</span><div><b>${esc(parent.label)} ${esc(parent.title || '')}</b><span>开启后 ${esc(parent.label)} 自动归档锁定为只读；新版本从当前基线开始独立计数。</span></div></div>` : ''}
          ${field('版本号', `<input class="ar-input" name="label" data-autofocus required maxlength="20" autocomplete="off" placeholder="例如：v2.0" value="${esc(dialog.label || '')}">`)}
          ${field('版本标题', `<input class="ar-input" name="title" maxlength="180" autocomplete="off" placeholder="这一版要交付什么？" value="${esc(dialog.title || '')}">`)}
          ${field('版本说明', `<textarea class="ar-textarea" name="description" rows="3" placeholder="范围、验收边界、与上一版本的关系。"></textarea>`)}
          <div class="ar-form-actions"><button type="button" class="ar-btn ar-btn-quiet" data-action="close-dialog">取消</button><button type="submit" class="ar-btn ar-btn-primary">开启新版本并归档旧版本</button></div></form>`);
      }
      if (dialog.type === 'module') {
        const editing = dialog.moduleId ? s.modules?.find((m) => m.id === dialog.moduleId) : null;
        const selected = new Set(editing?.branchIds || []);
        const vid = s.currentVersionId ?? s.versions?.[0]?.id;
        const candidates = (s.branches || []).filter((b) => (b.version ?? vid) === vid);
        return modalFrame(editing ? '编辑开发模块' : '新建开发模块', 'PRODUCT MODULE', `<form data-form="module" data-id="${esc(editing?.id || '')}" class="ar-form">
          ${field('模块名称', `<input class="ar-input" name="name" data-autofocus required maxlength="120" autocomplete="off" placeholder="例如：真实读取 / AI 处理 / UI 界面" value="${esc(editing?.name || '')}">`)}
          ${field('开发方案简述', `<textarea class="ar-textarea" name="plan" rows="3" placeholder="这个子目标怎么实现、怎样算完成。">${esc(editing?.plan || editing?.description || '')}</textarea>`)}
          <div class="ar-field"><span class="ar-field-label">关联 Git 分支</span><div class="ar-check-list">${candidates.length ? candidates.map((b) => `<label class="ar-check"><input type="checkbox" name="branchIds" value="${esc(b.id)}" ${selected.has(b.id) ? 'checked' : ''}> <code>${esc(b.gitBranch)}</code> · ${esc(b.title)}</label>`).join('') : '<span class="ar-field-hint">这个版本还没有分支，可稍后关联。</span>'}</div></div>
          <div class="ar-form-actions"><button type="button" class="ar-btn ar-btn-quiet" data-action="close-dialog">取消</button><button type="submit" class="ar-btn ar-btn-primary">${editing ? '保存模块' : '创建模块'}</button></div></form>`);
      }
      if (dialog.type === 'node') {
        return modalFrame('添加执行节点', 'NEW NODE', `<form data-form="node" data-branch="${esc(branch?.id || '')}" class="ar-form">
          ${field('节点标题', `<input class="ar-input" name="title" data-autofocus required maxlength="180" autocomplete="off" placeholder="例如：实现 Git WIP 存档与 Squash 验收">`)}
          ${field('节点目标', `<textarea class="ar-textarea" name="goal" rows="4" required placeholder="一个可以独立验收的小步：要做什么、怎样算完成。"></textarea>`, '审计会拿 git diff 与这个目标声明的边界做对照。')}
          ${field('允许改动的路径', `<textarea class="ar-textarea ar-textarea-code" name="scope" rows="3" placeholder="例如：lib/git.js, scripts/test-core.mjs&#10;留空表示不额外限定，但仍须与节点目标直接相关。"></textarea>`, '每行或每个逗号一个 Git 仓库根相对路径 / glob。项目目录名仅用于仓库内部同名子目录。')}
          <div class="ar-form-actions"><button type="button" class="ar-btn ar-btn-quiet" data-action="close-dialog">取消</button><button type="submit" class="ar-btn ar-btn-primary">添加节点</button></div></form>`);
      }
      if (dialog.type === 'next-stage') {
        const stage = branch?.nextStage;
        if (!stage) return modalFrame('下一阶段', 'STAGE GATE', '<p class="ar-empty-text">这个提议已失效，请刷新后重试。</p><div class="ar-form-actions"><button type="button" class="ar-btn ar-btn-primary" data-action="close-dialog">关闭</button></div>');
        return modalFrame('确认进入下一阶段？', 'HUMAN CONFIRMATION', `<form data-form="next-stage" data-branch="${esc(branch.id)}" data-stage="${esc(stage.id || '')}" class="ar-form">
          <div class="ar-approve-hero"><span class="ar-approve-icon">↪</span><div><b>${esc(stage.title || '下一阶段')}</b><p>${esc(branch.title)} · 由阶段成果建议，尚未执行</p></div></div>
          <p class="ar-confirm-text">${esc(stage.goal || '')}</p>
          ${field('允许改动路径（Git 仓库根相对，一行一条）', `<textarea class="ar-textarea ar-textarea-code" name="scope" rows="3" required>${esc((stage.scope || []).join('\n'))}</textarea>`)}
          ${(stage.scopeWarnings || []).map(w=>`<p class="ar-stage-warning">${esc(w.reason)}</p>`).join('')}
          <details class="ar-stage-proposal"><summary>查看将交给新执行会话的完整任务</summary><pre>${esc(stage.prompt || '')}</pre></details>
          <div class="ar-warning-box soft"><b>确认后才会推进。</b><p>系统会先新建执行会话，再把下一阶段任务注入给新 Agent；旧聊天和阶段汇报完整保留。这个操作不会自动合并或推送。</p></div>
          ${field('给新会话的补充说明（可选）', '<textarea class="ar-textarea" name="note" rows="2" placeholder="补充你希望下一阶段特别注意的事项。"></textarea>')}
          <div class="ar-form-actions"><button type="button" class="ar-btn ar-btn-quiet" data-action="close-dialog">再想想</button><button type="submit" class="ar-btn ar-btn-primary">确认并继续到下一阶段 →</button></div>
        </form>`);
      }
      if (dialog.type === 'cold') {
        return modalFrame('冷重启节点', 'COLD RESTART', `<form data-form="cold" data-branch="${esc(branch?.id || '')}" data-node="${esc(node?.id || '')}" class="ar-form">
          <div class="ar-cold-intro"><span class="ar-cold-glyph">⟲</span><div><b>${esc(node?.title || '当前节点')}</b><p>当前节点尚未验收。冷重启会按顺序：① 中止正在执行的子会话（如有）；② 自动把未提交改动打成 <strong>wip 临时存档</strong>，不计入正式 commit；③ 在对话流插入醒目分割线并启动全新执行会话。</p></div></div>
          <div class="ar-cold-guarantees"><span>不压缩旧聊天记录</span><span>新会话直接注入四件事</span></div>
          <div class="ar-inject-list"><div><b>1</b> 总目标</div><div><b>2</b> 当前分支目标</div><div><b>3</b> 已改动文件清单（git diff 提取）</div><div><b>4</b> 简要说明与阻断点</div></div>
          ${field('给新会话的简要说明', `<textarea class="ar-textarea" name="note" rows="3" placeholder="为什么需要重启、已经试过什么、接下来希望它注意什么。">${esc(dialog.note || '')}</textarea>`, '可以留空；旧聊天记录仍完整保留在上方，不会被删除或压缩。')}
          <div class="ar-form-actions"><button type="button" class="ar-btn ar-btn-quiet" data-action="close-dialog">再想想</button><button type="submit" class="ar-btn ar-btn-primary">存档 WIP 并冷重启</button></div></form>`);
      }
      if (dialog.type === 'approve') {
        const force = dialog.force === true;
        if (!branch || !node || node.run?.runId !== dialog.binding?.runId || branch.local?.fingerprint !== dialog.binding?.fingerprint ||
            branch.acceptance?.testStatus === 'failed' || force && branch.acceptance?.testStatus === 'interrupted')
          return modalFrame('暂不能验收', 'REVIEW', '<div class="ar-form"><p>执行结果、代码或测试状态发生变化。请核对最新成果并重新测试。</p><button class="ar-btn" data-action="close-dialog">返回</button></div>');
        return modalFrame(force ? '确认强制验收？' : '确认验收当前成果', force ? 'FORCE APPROVAL' : 'SQUASH & APPROVE', `<form data-form="approve" class="ar-form">
          <div class="ar-approve-hero"><span class="ar-approve-icon">${force ? '!' : '✓'}</span><div><b>${esc(node?.title || '节点')}</b><p>${esc(branch?.title || '')} · ${esc(node?.id || '')}</p></div></div>
          ${branch.acceptance?.testStatus !== 'passed' ? `<div class="ar-warning-box"><b>测试状态 · ${esc(branch.acceptance?.testLabel || '未执行')}</b><p>本轮没有有效的本机测试通过记录。请先检查代码和测试范围，确认后将记录为人工验收。</p></div>` : ''}
          ${force ? `<div class="ar-warning-box"><b>当前审计存在异常，默认流程不会生成正式 commit。</b><p>确认将接受这些异常并保留强制验收记录。已有外部提交会保留，合入仍需另行确认。${(node?.audit?.anomalies || []).map((item) => `<br>· ${esc(item.path || '改动')}：${esc(item.reason)}`).join('')}</p></div>` : `<p class="ar-confirm-text">确认后只压缩插件检查点。已有其他提交会保留，未提交的成果会追加提交。无改动时仅记录验收。合入主线仍需单独确认。</p>`}
          <div class="ar-form-actions"><button type="button" class="ar-btn ar-btn-quiet" data-action="close-dialog">返回</button><button type="submit" class="ar-btn ${force ? 'ar-btn-danger' : 'ar-btn-primary'}">${force ? '确认强制验收' : '确认验收'}</button></div></form>`);
      }
      if (dialog.type === 'merge') {
        const request = branch?.merge;
        if (!request || request.id !== dialog.requestId || request.status !== 'ready' || branch.acceptance?.status !== 'mergeable')
          return modalFrame('合并预览已失效', 'MERGE', '<div class="ar-form"><p>请重新预览后确认。</p><button class="ar-btn" data-action="close-dialog">返回</button></div>');
        return modalFrame(mergeAction(request), 'FINAL CONFIRMATION', `<form data-form="merge" data-branch="${esc(branch.id)}" data-request="${esc(request.id || '')}" class="ar-form">
          <div class="ar-approve-hero"><span class="ar-approve-icon merge">⇄</span><div><b>${esc(branch.title)} <span class="ar-merge-to">→</span> ${esc(request.targetLabel || '目标分支')}</b><p>${esc(request.targetBranch || '')}</p></div></div>
          <p class="ar-confirm-text">${request.noChanges ? '两条分支的文件内容一致。确认后将沿用目标分支的现有提交，记录交付并解锁满足条件的后续分支。不会创建空提交。' : '预览通过，未发现冲突。确认后会立即把源分支的全部改动以 <strong>Squash</strong> 方式合入目标分支，并在目标分支生成一个合并提交。完成后本分支会标记为已合并。'}</p>
          <div class="ar-merge-summary compact"><div class="ar-field-label">AI 摘要</div><p>${esc(request.summary || '')}</p></div>
          <div class="ar-warning-box soft"><b>这是唯一的手动合并确认。</b><p>若确认前目标分支或源分支又发生变化，合并会被拒绝并提示你重新预览。</p></div>
          <div class="ar-form-actions"><button type="button" class="ar-btn ar-btn-quiet" data-action="close-dialog">返回再检查</button><button type="submit" class="ar-btn ar-btn-primary">${mergeAction(request)}</button></div></form>`);
      }
      if (dialog.type === 'changes') {
        const files = dialog.paths || [];
        return modalFrame('已改动文件', 'BRANCH CHANGES', `<div class="ar-change-files"><p class="ar-field-hint">来自该分支 worktree 的未提交改动，以及与节点基线 diff 的文件清单。</p>${files.length ? `<ul class="ar-change-file-list">${files.map((file) => `<li><code>${esc(file)}</code></li>`).join('')}</ul>` : '<p class="ar-empty-text">当前还没有改动文件。派发并完成任务后再回来看看。</p>'}<div class="ar-form-actions"><button type="button" class="ar-btn ar-btn-quiet" data-action="open-project-folder" data-path="${esc(dialog.worktreePath)}" ${dialog.worktreePath?"":"disabled"}>📁 打开此分支 worktree</button><button type="button" class="ar-btn ar-btn-primary" data-action="close-dialog">关闭</button></div></div>`);
      }
      if (dialog.type === 'folder-error') {
        return modalFrame('需要手动打开本地目录', 'LOCAL FOLDER', `<div class="ar-folder-fallback"><p class="ar-confirm-text">系统未能自动打开资源管理器：${esc(dialog.message || '未返回原因')}</p><p class="ar-field-hint">复制下面的本地路径，在资源管理器地址栏粘贴即可。Git 与路线图数据没有受影响。</p><input class="ar-input" readonly aria-label="可复制的本地路径" value="${esc(dialog.path || s.root)}" onclick="this.select()" /><div class="ar-form-actions"><button type="button" class="ar-btn ar-btn-primary" data-action="close-dialog">知道了</button></div></div>`);
      }
      if (dialog.type === 'scope-repair') {
        const preview = dialog.preview || {};
        const before = preview.before || [];
        const unresolved = preview.unresolved || [];
        return modalFrame('路径修复预览', `${node?.id || ''} · 待你确认`, `<form data-form="scope-repair" data-branch="${esc(dialog.branchId)}" data-node="${esc(dialog.nodeId)}" class="ar-form">
          <p class="ar-confirm-text">节点「${esc(node?.title || dialog.nodeTitle || '')}」的允许路径可能有格式或仓库根目录前缀问题。确认只修复路径清单，不会改代码、不会清除已有 Diff，也不会自动验收。</p>
          <div class="ar-plan-view"><span class="ar-field-label">修复前（按原样保留）</span><div class="ar-repair-list">${before.length ? before.map((value) => `<code>${esc(value)}</code>`).join('') : '<span class="ar-empty-text">没有旧的路径记录。</span>'}</div></div>
          ${field('确认后的允许路径（Git 仓库根相对，一行一条）', `<textarea class="ar-textarea ar-textarea-code" data-autofocus name="scope" rows="5" spellcheck="false">${esc((preview.after || []).join('\n'))}</textarea>`, '只把能确定的路径写成独立条目；保存后会按当前节点真实 git diff 重新审计。')}
          ${(preview.prefixWarnings || []).map(w=>`<p class="ar-stage-warning">${esc(w.reason)} ${w.ambiguous ? "存在歧义，已保留原值，请人工确定。" : "已根据实际改动提出修正，待你确认。"}</p>`).join('')}
          ${unresolved.length ? `<div class="ar-warning-box"><b>有 ${unresolved.length} 项无法安全判定</b><p>${unresolved.map((item) => `${esc(item.value)}：${esc(item.reason)}`).join('<br>')}</p><p>它们不会自动加入上面的清单。请确认每条实际允许的路径后再提交。</p></div>` : ''}
          <div class="ar-warning-box soft"><b>需要你明确确认</b><p>系统不会猜测文件边界。点击下面按钮后，以本次清单为准保存；若仍有歧义，服务端会拒绝。</p></div>
          <div class="ar-form-actions"><button type="button" class="ar-btn ar-btn-quiet" data-action="close-dialog">取消</button><button type="submit" class="ar-btn ar-btn-primary">确认修复路径并重新审计</button></div>
        </form>`);
      }
      if (dialog.type === 'diff') {
        return modalFrame(dialog.title || '节点 Diff', `${branch?.title || '分支'} · ${node?.id || dialog.nodeId || ''}`, `<div class="ar-diff-toolbar"><span class="ar-diff-source">git diff · 节点起点 ${esc(short(node?.startSha || ''))} → 当前 worktree</span>${dialog.truncated ? '<span class="ar-diff-trunc">过长，已截断显示</span>' : ''}</div><pre class="ar-diff">${renderDiff(dialog.diff || '')}</pre><div class="ar-form-actions"><span class="ar-diff-footnote">这只是当前节点已累积的改动预览；是否正式入账以验收后的 commit 为准。</span><button type="button" class="ar-btn ar-btn-primary" data-action="close-dialog">关闭 Diff</button></div>`, true);
      }
      return '';
    }

    function renderDiff(diff) {
      if (!diff) return '<span class="ar-diff-meta">暂无 diff。</span>';
      const lines = String(diff).split(/\r?\n/);
      return lines.map((line) => {
        let cls = 'd-ctx';
        if (line.startsWith('diff --git') || line.startsWith('index ') || line.startsWith('--- ') || line.startsWith('+++ ')) cls = 'd-meta';
        else if (line.startsWith('@@')) cls = 'd-hunk';
        else if (line.startsWith('+')) cls = 'd-add';
        else if (line.startsWith('-')) cls = 'd-del';
        return `<span class="ar-diff-line ${cls}">${esc(line)}</span>`;
      }).join('');
    }

    function renderApp(s, ui) {
      if (s.unbound) return renderUnboundRoadmap(s);
      const topology = Boolean(s.goal && s.branches?.length);
      const html = `<div class="ar-shell ${topology ? 'ar-shell-topology' : ''}">${renderTop(s)}${pageNav(s,ui)}${renderMain(s, ui)}${renderDrawer(s, ui)}${renderDialog(s, ui)}</div>`;
      return html;
    }

    function renderUnboundRoadmap(s) {
      const projects = (s?.projects || []).filter((item) => item.initialized !== false);
      const browse = projects.length
        ? `<label class="ar-unbound-browse"><span>浏览已有项目路线图</span><select data-project-select aria-label="浏览已有项目路线图（只读，不会关联当前对话）" title="只查看这个项目，不建立关联也不获得写入权限"><option value="" selected disabled>选择一个项目，仅浏览…</option>${projects.map((item) => `<option value="${esc(item.root)}">${esc(item.name || basename(item.root))}</option>`).join('')}</select></label><p class="ar-unbound-browse-hint">只读浏览 · 不会关联当前对话，也不会获得项目写入权限</p>`
        : '<p class="ar-unbound-browse-hint">还没有可浏览的项目。可在对话输入区明确立项，或关联一个已有项目。</p>';
      return `<div class="ar-shell ar-shell-unbound" data-roadmap-unbound="true"><header class="ar-top"><div class="ar-top-inner"><div class="ar-brand-row"><div class="ar-brand"><span class="ar-brand-mark">${BRAND_SVG}</span><span class="ar-brand-copy"><span class="ar-brand-name">AI 编程总控</span><span class="ar-brand-tag">ROADMAP · CONTROL PLANE</span></span></div></div></div></header><main class="ar-unbound" role="status"><div class="ar-unbound-mark" aria-hidden="true">◇</div><p class="ar-unbound-kicker">NO PROJECT ATTACHED</p><h1>当前对话暂不关联项目</h1><p>这是一条普通对话。这里不会加载任何项目的总目标、路线图、分支、文件授权或开发上下文，也不会触发项目增量规划或项目写入。</p><div class="ar-unbound-browse-box">${browse}</div><p class="ar-unbound-note">需要建立关联时，请在对话输入区的「项目关联」选择器里明确选择一个已有项目。上方选择只用于浏览，不会改变此对话的关联。</p></main></div>`;
    }

    function renderOffline(message) {
      return `<div class="ar-shell"><header class="ar-top"><div class="ar-top-inner"><div class="ar-brand-row"><div class="ar-brand"><span class="ar-brand-mark">${BRAND_SVG}</span><span class="ar-brand-copy"><span class="ar-brand-name">AI 编程总控</span><span class="ar-brand-tag">ROADMAP · CONTROL PLANE</span></span></div></div></div></header><main class="ar-offline"><div class="ar-offline-mark">!</div><h1>${message ? '读不到路线图' : '正在读取路线图…'}</h1><p>${message ? esc(message) : '正在连接本地 .ai-roadmap 数据与 Git 封装。'}</p>${message ? '<button type="button" class="ar-btn ar-btn-primary" data-action="refresh">重新连接</button><p class="ar-offline-hint">若一直失败，请在 DSH 的插件管理中确认 ai-roadmap 已启用，或查看宿主日志。接口：<code>/ai-roadmap-api/state</code></p>' : '<div class="ar-loading-bar"><span></span></div>'}</main></div>`;
    }

    function ensureStyles() {
      document.getElementById('ai-roadmap-style')?.remove();
      const link = document.createElement('link');
      link.id = 'ai-roadmap-style'; link.rel = 'stylesheet';
      link.href = `${API}/assets/style.css?v=${Date.now()}`;
      document.head.appendChild(link);
    }

    function SidebarIcon() {
      return h('span', { className: 'ar-sidebar-icon', 'aria-hidden': 'true' }, h('svg', { width: 18, height: 18, viewBox: '0 0 20 20' },
        h('circle', { cx: 4, cy: 15, r: 2.1, fill: 'currentColor' }),
        h('circle', { cx: 10.5, cy: 9, r: 1.9, fill: 'none', stroke: 'currentColor', strokeWidth: 1.6 }),
        h('circle', { cx: 16, cy: 4, r: 2, fill: 'currentColor' }),
        h('path', { d: 'M5 13.5c2-3 3-2 4-3.5 1-1.7 2.2-4.5 5-5.8', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' })
      ));
    }

    // Experimental, read-only stage-report node rendered in DSH's real chat
    // timeline. It consumes an ignorable plugin record, never a model message.
    const STAGE_REPORT_EVENT = 'plugin:ai-roadmap/stage-report';
    const STAGE_REPORT_KIND = 'ai-roadmap-stage-report';
    const STAGE_REPORT_DEFINITION = {
      kind: STAGE_REPORT_KIND,
      target: 'chat',
      match: (event) => event.type === STAGE_REPORT_EVENT && event.ignorable === true
        && event.data?.schemaVersion === 1 && event.data?.reportId
        ? { id: String(event.data.reportId), role: 'start' } : null,
      start: (_context, match) => ({ seq: match.event.seq, time: match.event.time, report: match.event.data }),
      update: (context) => context.state,
      buildViewNode: (context) => context.state === undefined ? null : {
        key: context.key, kind: STAGE_REPORT_KIND, id: context.id, target: 'chat',
        anchorSeq: context.state.seq - 0.1,
        location: context.start?.location ?? { kind: 'unresolved' },
        // A report appended inside a running turn must not be swallowed by the
        // turn's collapsible process disclosure. The native 'turn' position
        // keeps this read-only row in the timeline, just like a final reply.
        groupTree: 'turn',
        visibility: 'visible', data: context.state.report,
      },
    };

    // Normalize both durable shapes: the first isolated prototype (flat data)
    // and real stage receipts (nested stage + human-readable report text).
    function reportPresentation(input) {
      const r = input && typeof input === 'object' ? input : {};
      const stage = r.stage && typeof r.stage === 'object' ? r.stage : {};
      const text = typeof r.report === 'string' ? r.report : (typeof stage.report === 'string' ? stage.report : '');
      const list = (value) => (Array.isArray(value) ? value : (value == null || value === '' ? [] : [value]))
        .map((item) => typeof item === 'string' ? item.trim() : '').filter(Boolean);
      const reportLine = (label) => {
        const line = text.split(/\r?\n/).find((item) => item.trim().startsWith(label));
        return line ? line.trim().slice(label.length).replace(/^[：:]\s*/, '').trim() : '';
      };
      const completed = list(r.completed).length ? list(r.completed) : list(stage.completed);
      const issues = list(r.issues).length ? list(r.issues) : list(stage.issues);
      const rawBlocks = list(Array.isArray(stage.issues) ? stage.issues : (Array.isArray(r.issues) ? r.issues : []));
      const artifacts = list(r.artifacts).length ? list(r.artifacts) : list(stage.artifacts);
      const nextTarget = r.nextTarget || stage.nextGoal || reportLine('下一步开发目标') || reportLine('下一步目标') || '';
      const nextTitle = r.nextTitle || stage.nextTitle || r.stageLabel || '';
      const nextPrompt = r.nextPrompt || stage.nextPrompt || '';
      const originalReply = r.originalReply || stage.originalReply || '';
      const requiresConfirmation = r.requiresConfirmation ?? stage.requiresConfirmation;
      const confirmation = r.confirmation || reportLine('需要你确认的事项')
        || (requiresConfirmation ? '等待你确认后再进入下一阶段；确认前不会启动新的执行。' : '');
      const acceptance = r.acceptance || stage.acceptance || reportLine('当前验收状态') || '待验收';
      const acceptanceTone = /通过|已合入|可合入/.test(acceptance) ? 'is-pass'
        : /阻塞|失败/.test(acceptance) ? 'is-blocked'
          : /待验收|等待|测试已过期/.test(acceptance) ? 'is-pending' : '';
      const branchTitle = r.branchTitle || stage.module || '开发分支';
      const stageLabel = r.stageLabel || stage.stageLabel || r.nodeTitle || stage.nodeTitle || '第一阶段';
      const monthDayTime = r.at || r.time
        ? new Date(r.at || r.time).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
        : '';
      return { r, stage, text, completed, completedText: r.completedText || reportLine('本轮完成的功能') || '',
        issues, rawBlocks, artifacts, nextTarget, nextTitle, nextPrompt, originalReply, requiresConfirmation,
        confirmation, acceptance, acceptanceTone, branchTitle, stageLabel, summary: stage.userFacing || r.summary || '',
        time: monthDayTime, hasNext: Boolean(nextTarget || nextTitle || nextPrompt) };
    }

    function ReportMedia({ report, media }) {
      const [loaded, setLoaded] = useState({});
      const [active, setActive] = useState(null);
      const dialog = useRef(null);
      const sid = useLiveSession();
      useEffect(() => {
        let alive = true;
        setLoaded({});
        if (!sid) return;
        for (const item of media) {
          if (!item.id) continue;
          rpc('getArtifact', { projectRoot: report.projectId, branchId: report.branchId,
            nodeId: report.nodeId, runId: report.runId, reportId: report.reportId, id: item.id })
            .then(({mime,content}) => {
              if (!alive) return;
              const value = mime === 'text/plain'
                ? { text: new TextDecoder().decode(Uint8Array.from(atob(content), ch => ch.charCodeAt(0))) }
                : mime.startsWith('image/') ? { url: 'data:' + mime + ';base64,' + content }
                  : { download: 'data:application/octet-stream;base64,' + content };
              setLoaded(prev => ({...prev,[item.id]:value}));
            }).catch(() => { if (alive) setLoaded(prev => ({...prev,[item.id]:{error:'归档加载失败'}})); });
        }
        return () => { alive = false; };
      }, [report.reportId, report.projectId, sid]);
      const photos = media.filter(m => loaded[m.id]?.url);
      const selected = loaded[active?.id];
      function switchPhoto(delta) {
        const i = photos.findIndex(m => m.id === active.id);
        setActive(photos[(i + delta + photos.length) % photos.length]);
      }
      const button = (title,onClick) => h('button',{type:'button',onClick},title);
      return h('div',{className:'ar-media-grid'},
        media.map((item,index) => {
          const data = loaded[item.id];
          const error = item.error || data?.error;
          return h('button',{type:'button',key:index,className:'ar-media-item',disabled:!data || !!error,
            onClick:() => {
              if (data?.download) { const link = document.createElement('a'); link.href = data.download; link.download = item.name; link.click(); return; }
              setActive(item); dialog.current.showModal();
            }},
            data?.url ? h('img',{src:data.url,alt:item.name,loading:'lazy',
              onError:() => setLoaded(prev => ({...prev,[item.id]:{error:'图片无法解码'}}))}) : null,
            h('strong',null,item.name),h('small',null,error || (!sid ? '请在项目主对话查看' : !data ? '正在读取归档…'
              : (item.name.split('.').pop().toUpperCase() + (data.url ? ' · 放大查看' : data.download ? ' · 下载归档' : ' · 查看文本')))));
        }),
        h('dialog',{ref:dialog,className:'ar-media-dialog',onClose:()=>setActive(null),
          onKeyDown:e => { if (selected?.url && ['ArrowLeft','ArrowRight'].includes(e.key)) switchPhoto(e.key === 'ArrowLeft' ? -1 : 1); }},
          h('header',null,h('strong',null,active?.name),
            selected?.url && photos.length > 1 ? h('span',null,button('上一张',()=>switchPhoto(-1)),button('下一张',()=>switchPhoto(1))) : null,
            button('关闭',()=>dialog.current.close())),
          selected?.url ? h('img',{src:selected.url,alt:active.name}) : h('pre',null,selected?.error || selected?.text)));
    }

    function StageReportTimelineNode({ node }) {
      const p = reportPresentation(node?.data);
      const { r, stage, completed, completedText, issues, rawBlocks, artifacts, nextTarget, nextTitle, nextPrompt,
        originalReply, confirmation, acceptance, acceptanceTone, branchTitle, stageLabel, summary, time, hasNext } = p;
      const [latest, setLive] = useState(null);
      const viewSession = useLiveSession();
      const requestNumber = useRef(0);
      const live = latest?.root===r.projectId && latest?.viewSession===viewSession ? latest : null;
      const [busy, setBusy] = useState('');
      const [notice, setNotice] = useState('');
      const [intent, setIntent] = useState('');
      const [editing, setEditing] = useState(false);
      const [draft, setDraft] = useState(nextPrompt);
      const [revisionText, setRevisionText] = useState('');
      const stageScopeRef = useRef(null);
      const reportId = r.reportId || '';
      const refresh = useCallback(async () => {
        if (!reportId || r.prototype || !viewSession) return null;
        const request = ++requestNumber.current;
        try {
          const next = await getState(r.projectId, { sessionId: viewSession, signal: AbortSignal.timeout(20000) });
          if (request === requestNumber.current && viewSession === LIVE.sessionId) setLive({ ...next, viewSession, unavailable: false });
          return next;
        } catch {
          if (request === requestNumber.current && viewSession === LIVE.sessionId) setLive(previous => previous ? { ...previous, unavailable: true } : null);
          return null;
        }
      }, [reportId, r.prototype, r.projectId, viewSession]);
      useEffect(() => {
        if (!reportId || r.prototype || !viewSession) return undefined;
        let stopped = false;
        let timer;
        const poll = async () => {
          await refresh();
          if (!stopped) timer = setTimeout(poll, 6500);
        };
        void poll();
        return () => { stopped = true; requestNumber.current++; clearTimeout(timer); };
      }, [reportId, r.prototype, viewSession, refresh]);
      const inbox = live?.reportInbox?.find((item) => item.id === reportId) || null;
      const branchNow = live?.branches?.find((item) => item.id === r.branchId) || null;
      const reports = branchNow?.stageReports;
      const reportIndex = Array.isArray(reports) ? reports.findIndex(item => item.id === reportId) : -1;
      const newestReport = Array.isArray(reports) ? [...reports].sort((a, b) =>
        String(a.startedAt || a.at || '').localeCompare(String(b.startedAt || b.at || '')) ||
        String(a.at || '').localeCompare(String(b.at || '')) || String(a.id).localeCompare(String(b.id))).at(-1) : null;
      const historical = reportIndex >= 0 && newestReport?.id !== reportId;
      const currentStage = !historical && !live?.unavailable ? inbox?.currentNextStage || branchNow?.nextStage || null : null;
      const media = inbox?.media || r.media || [];
      const currentNode = historical || live?.unavailable ? null : branchNow?.nodes?.find(n => n.id === r.nodeId);
      const legacyApproval = reportIndex >= 0 ? branchNow?.nodes?.find(n => n.id === r.nodeId)?.approval : null;
      const legacyMatches = legacyApproval?.by === 'user' && legacyApproval.projectId === live?.projectId &&
        legacyApproval.branchId === r.branchId && legacyApproval.nodeId === r.nodeId && legacyApproval.runId === r.runId &&
        reports[reportIndex]?.snapshot?.clean === true && legacyApproval.sha &&
        legacyApproval.sha === reports[reportIndex].snapshot.headSha;
      const reportApproval = reportIndex >= 0 ? reports[reportIndex].manualAcceptance || (legacyMatches ? {
        ...legacyApproval, reportId, status: 'verified', reportedSha: legacyApproval.sha,
        reviewedSha: legacyApproval.sha, approvedSha: legacyApproval.sha,
      } : null) : null;
      const recordedTest = reportIndex >= 0 ? (reports[reportIndex].testEvidence || branchNow?.evidence?.test) : null;
      const matchingTest = recordedTest && recordedTest.projectId === live?.projectId &&
        recordedTest.branchId === r.branchId && recordedTest.nodeId === r.nodeId && recordedTest.runId === r.runId &&
        (!recordedTest.reportId || recordedTest.reportId === reportId) && !recordedTest.dirty &&
        reports[reportIndex].snapshot?.clean === true && recordedTest.sha === reports[reportIndex].snapshot.headSha &&
        (!recordedTest.endFingerprint || recordedTest.endFingerprint === recordedTest.fingerprint);
      const recordedTestLabel = matchingTest ? ({ passed: '本机测试通过', manual_pass: '人工记录通过',
        failed: '测试失败', interrupted: '执行中断', stale: '已过期', not_run: '未执行' }[recordedTest.result] || '待核实') : '';
      const matchingApproval = reportApproval?.reportId === reportId && reportApproval.projectId === live?.projectId &&
        reportApproval.branchId === r.branchId && reportApproval.nodeId === r.nodeId &&
        reportApproval.runId === r.runId && reportApproval.approvedSha && reportApproval.by === 'user';
      const verifiedApproval = matchingApproval && reportApproval.status === 'verified' &&
        reports[reportIndex].snapshot?.clean === true && reportApproval.reportedSha &&
        reportApproval.reportedSha === reports[reportIndex].snapshot?.headSha &&
        reportApproval.reviewedSha === reportApproval.reportedSha;
      const delivery = reportIndex >= 0 ? reports[reportIndex].deliveryResult : null;
      const delivered = delivery?.status === 'delivered' && delivery.projectId === live?.projectId &&
        delivery.branchId === r.branchId && delivery.nodeId === r.nodeId && delivery.runId === r.runId &&
        delivery.reportId === reportId && delivery.sourceSha && delivery.mergedSha &&
        matchingApproval && ['verified', 'unconfirmed'].includes(reportApproval.status) && reportApproval.approvedSha === delivery.sourceSha;
      const reasons = historical || live?.unavailable ? [] : (branchNow?.acceptance?.reasons || []);
      const auditState = historical ? (reports[reportIndex].auditStatus || r.auditStatus) : currentNode?.audit?.status || r.auditStatus;
      const displayAcceptance = delivered ? '已交付' : historical ? (verifiedApproval ? '用户已验收'
        : matchingApproval && reportApproval.status === 'unconfirmed' ? '用户已验收后续代码，汇报代码验收无法确认' : '历史人工验收结果无法确认')
        : r.prototype ? acceptance : !live?.unavailable && (inbox?.currentAcceptance?.label || branchNow?.acceptance?.label) || '当前状态无法确认';
      const displayAcceptanceTone = /通过|已合入|可合入|已交付/.test(displayAcceptance) ? 'is-pass'
        : /阻塞|失败/.test(displayAcceptance) ? 'is-blocked'
          : /待验收|等待|过期/.test(displayAcceptance) ? 'is-pending' : '';
      const actionable = !delivered && !historical && !live?.unavailable && !r.prototype && !!LIVE.sessionId && !!inbox && !!currentStage && !inbox.stale;
      const showActions = !r.prototype && !!r.projectId && !!r.runId && !!r.nodeId && !!reportId;
      const act = async (name, input) => {
        if (busy) return;
        setBusy(name); setNotice('');
        try {
          const result = await rpc(name, { ...input, projectRoot: r.projectId });
          if (name === 'continueStage') setIntent('');
          setNotice(name === 'continueStage' ? `已确认继续「${branchTitle}」。新阶段已开始，这不代表验收通过或合并。`
            : name === 'deferStageReport' ? '已稍后处理；报告和待确认状态仍保留。'
              : name === 'saveStagePromptDraft' ? `草稿已保存（未调用模型、未派发）。`
                : name === 'requestStageRevision' ? '补充修改已派发到当前分支；原下一阶段计划与提示词草稿已保留，完成后会生成新的待确认汇报。'
                : name === 'markReportsRead' ? '已标记为已读；不会改变待确认状态。' : '已更新。');
          if (name === 'saveStagePromptDraft') setEditing(false);
          await refresh();
          return result;
        } catch (error) { setNotice(error?.message || '操作失败，请刷新后重试'); await refresh(); return null; }
        finally { setBusy(''); }
      };
      const binding = { projectId: r.projectId, branchId: r.branchId, nodeId: r.nodeId, runId: r.runId, reportId };
      const actionArea = showActions ? h('div', { className: 'ar-tl-actions' },
        h('style', null, '.ar-tl-actions{margin:14px 0 4px;display:flex;gap:8px;flex-wrap:wrap;align-items:center}.ar-tl-actions button{border:1px solid #d9d5c9;background:#fffdf8;border-radius:9px;padding:6px 12px;font:inherit;font-size:12px;color:#31443d;cursor:pointer}.ar-tl-actions button.primary{background:#1f5148;color:white;border-color:#1f5148}.ar-tl-actions button:disabled{opacity:.45;cursor:not-allowed}.ar-tl-note{font-size:12px;color:#66766f;margin:6px 0}.ar-tl-edit{display:block;width:100%;box-sizing:border-box;margin-top:8px;border:1px solid #d9d5c9;border-radius:10px;padding:10px;font:inherit;background:#fffdf8}.ar-tl-panel{margin-top:10px;padding:12px;border:1px solid #d9d5c9;border-radius:12px;background:#fffdf8;font-size:13px}.ar-tl-panel pre{white-space:pre-wrap;max-height:190px;overflow:auto;font:12px/1.7 ui-monospace,monospace}.ar-tl-stale{color:#9a6508;font-size:12px}.ar-tl-ok{color:#1f5148;font-size:12px}'),
        h('button', { type: 'button', className: 'primary', disabled: !!busy || !actionable || displayAcceptance === '阻塞' || currentStage?.scope?.length === 0, title: !live ? '正在同步当前状态…' : inbox?.stale ? '报告已处理或已被后续阶段替代，不能再次派发' : !inbox ? '当前主对话没有找到这条待处理报告' : '', onClick: () => { setIntent(intent === 'continue' ? '' : 'continue'); setNotice(''); } }, busy === 'continueStage' ? '正在确认…' : '继续开发'),
        h('button', { type: 'button', disabled: !!busy || !actionable, onClick: () => { setEditing(!editing); setIntent('edit'); setDraft(currentStage?.draftPrompt || currentStage?.prompt || nextPrompt); } }, '编辑提示词'),
        h('button', { type: 'button', disabled: !!busy || !actionable || currentNode?.status === 'done' || !!currentNode?.scopeRepair, 'aria-expanded': intent === 'revision', onClick: () => { setIntent(intent === 'revision' ? '' : 'revision'); setEditing(false); setNotice(''); } }, '提出修改'),
        h('button', { type: 'button', disabled: !!busy || historical || delivered || live?.unavailable || !inbox || inbox.stale, onClick: () => act('deferStageReport', { reportId, branchId: r.branchId, projectId: r.projectId }) }, busy === 'deferStageReport' ? '处理中…' : '稍后处理'),
        h('button', { type: 'button', disabled: !!busy || historical || delivered || live?.unavailable || !inbox || !inbox.unread, onClick: () => act('markReportsRead', { reportId }) }, '标记已读'),
        !actionable && live && !live.unavailable && !delivered ? h('span', { className: 'ar-tl-stale' }, inbox?.stale ? '本报告已处理或已失效，仅保留历史记录，不能再次派发。' : '报告已过期或没有可继续的下一阶段。') : null,
        notice ? h('p', { className: /失败|错误|不能|过期|阻塞/.test(notice) ? 'ar-tl-note ar-tl-stale' : 'ar-tl-note ar-tl-ok', role: 'status' }, notice) : null,
        intent === 'continue' && actionable && currentStage ? h('div', { className: 'ar-tl-panel' },
          h('strong', null, '确认继续开发'),
          h('p', null, `分支：${branchTitle} › ${currentStage.title || currentStage.goal}`),
          h('p', { className: 'ar-tl-note' }, '仅确认进入这一阶段，不等于验收通过、正式提交或合并。确认后将使用当前保存的草稿，并附加不可编辑的项目隔离、改动范围与审计约束。'),
          h('pre', null, currentStage.draftPrompt || currentStage.prompt),
          h('label',null,'允许路径（Git 仓库根相对，一行一条）', h('textarea',{key:currentStage.id,ref:stageScopeRef,className:'ar-tl-edit',rows:3,defaultValue:(currentStage.scope || []).join('\n')})),
          ...(currentStage.scopeWarnings || []).map(w=>h('p',{key:w.value,className:'ar-stage-warning'},w.reason)),
          h('button', { type: 'button', className: 'primary', disabled: !!busy, onClick: () => { const scope = String(stageScopeRef.current?.value ?? '').split(/\r?\n/).map(v=>v.trim()).filter(Boolean); if (!scope.length) { setNotice('请填写允许改动路径'); return; } if (confirmScopePrefixes(r.projectId,scope)) act('continueStage', { ...binding, stageId: currentStage.id, confirm: true, scope, confirmScopePrefix: true }); } }, busy === 'continueStage' ? '确认中…' : '确认继续这一阶段'),
          ' ', h('button', { type: 'button', disabled: !!busy, onClick: () => setIntent('') }, '取消')) : null,
        editing && actionable && currentStage ? h('div', { className: 'ar-tl-panel' },
          h('strong', null, `编辑「${branchTitle}」下一阶段提示词草稿`),
          h('p', { className: 'ar-tl-note' }, '仅保存本地草稿，不调用模型、不派发；原始提示词会保留。项目隔离、改动范围与审计约束由插件在确认派发时另行附加。'),
          h('textarea', { className: 'ar-tl-edit', rows: 8, value: draft, onChange: (e) => setDraft(e.target.value), 'aria-label': '下一阶段提示词草稿' }),
          h('button', { type: 'button', disabled: !!busy || !draft.trim(), onClick: () => act('saveStagePromptDraft', { ...binding, stageId: currentStage.id, prompt: draft }) }, '保存草稿'), ' ',
          h('button', { type: 'button', disabled: !!busy, onClick: () => { setEditing(false); setDraft(currentStage.draftPrompt || currentStage.prompt); } }, '取消'), ' ',
          h('button', { type: 'button', disabled: !!busy, onClick: async () => { const result = await act('saveStagePromptDraft', { ...binding, stageId: currentStage.id, action: 'restore' }); if (result) setDraft(result.prompt); } }, '恢复原始提示词')) : null,
        intent === 'revision' && actionable && currentStage ? h('div', { className: 'ar-tl-panel ar-revision-panel' },
          h('strong', null, '提出补充修改'),
          h('p', { className: 'ar-tl-note' }, '只修改当前已交付的阶段成果，不会执行原下一阶段；修改要求会通过补充任务派发给这一条分支。'),
          h('p', { className: 'ar-tl-note' }, `项目：${r.projectId} · 分支：${branchTitle}（${r.branchId}）· 阶段：${stageLabel}`),
          h('p', { className: 'ar-tl-note' }, `针对汇报：${reportId} · 原执行：${r.runId || ''}`),
          h('textarea', { className: 'ar-tl-edit', rows: 4, value: revisionText, onChange: (e) => setRevisionText(e.target.value), placeholder: '例如：日期文字再大一点，并补充手机端截图。', 'aria-label': '补充修改要求' }),
          h('p', { className: 'ar-tl-note' }, '发送后这条旧汇报会被标记为已处理；原下一阶段 Prompt 草稿仍保留，新汇报到达后需要重新确认。'),
          h('button', { type: 'button', className: 'primary', disabled: !!busy || !revisionText.trim(), onClick: async () => { const result = await act('requestStageRevision', { ...binding, stageId: currentStage.id, text: revisionText.trim(), confirm: true }); if (result) { setIntent(''); setRevisionText(''); } } }, busy === 'requestStageRevision' ? '正在发送…' : '确认发送修改要求'),
          ' ', h('button', { type: 'button', disabled: !!busy, onClick: () => { setIntent(''); setRevisionText(''); } }, '取消')) : null) : null;
      const fileName = (value) => String(value).split(/[\\/]/).filter(Boolean).pop() || String(value);
      const source = h('div', { className: 'ar-timeline-report-source' },
        h('span', null, 'AI 路线图'),
        h('span', { 'aria-hidden': 'true' }, '·'),
        h('span', null, branchTitle),
        stageLabel ? h('span', { 'aria-hidden': 'true' }, '·') : null,
        stageLabel ? h('span', null, stageLabel) : null,
        historical ? h('em', null, '历史汇报') : null,
        r.prototype ? h('em', { className: 'ar-timeline-report-test' }, '时间线原型 · 测试数据') : null,
        time ? h('time', { dateTime: new Date(r.at || r.time).toISOString() }, time) : null);
      const content = [
        source,
        h('h3', { key: 'title', className: 'ar-timeline-report-title' }, `${branchTitle} · ${r.execution === 'failed' ? '执行受阻' : '阶段汇报'}`),
        auditState === 'warning' ? h('p', { key: 'summary', className: 'ar-timeline-report-summary' }, '本地审计发现异常，请核对下方完整清单。') : currentNode?.scopeRepairRecord && auditState === 'clean' ? h('p', { key: 'summary', className: 'ar-timeline-report-summary' }, '允许路径已确认修复并重新审计通过。') : summary ? h('p', { key: 'summary', className: 'ar-timeline-report-summary' }, summary) : null,
        h('section', { key: 'completed', className: 'ar-timeline-report-section' },
          h('h4', null, '本轮完成'),
          completed.length
            ? h('ul', { className: 'ar-timeline-report-list' }, completed.map((item, index) => h('li', { key: index }, item)))
            : h('p', null, completedText || '尚未提交完成摘要。')),
        media.length || artifacts.length ? h('section', { key: 'artifacts', className: 'ar-timeline-report-section' },
          h('h4', null, '开发成果'),
          media.length ? h(ReportMedia,{report:r,media}) : h('ul', { className: 'ar-timeline-report-artifacts' },
            artifacts.map((item, index) => h('li', { key: index }, h('code', { title: '历史文件未归档' }, fileName(item) + ' · 历史记录未包含归档凭据'))))) : null,
        h('section', {key:'tests',className:'ar-timeline-report-section'},
          h('h4',null,'测试与审计'),
          h('p',null,stage.tests?.length ? '执行器自报 · ' + stage.tests.map(t => t.command + ' (' + (t.exitCode ?? '无退出码') + ')').join('、') : '未提供执行器测试结果'),
          r.execution ? h('p',null,'本轮执行 · ' + (r.execution === 'completed' ? '已结束' : '异常结束') + '　节点 · ' + (STATUS_LABEL[currentNode?.status || r.nodeStatus] || '待核实')) : null,
          h('p',null,'本地审计 · ' + (auditState === 'warning' ? '有异常' : auditState === 'clean' ? '通过' : '待核实'),
            recordedTestLabel ? ' · ' + recordedTestLabel : '')),
        h('section', { key: 'acceptance', className: 'ar-timeline-report-section' },
          h('h4', null, historical ? '历史验收结果' : '当前验收状态'),
          h('p', null, h('span', { className: `ar-timeline-report-accept ${displayAcceptanceTone}` }, displayAcceptance)),
          historical && matchingApproval ? h('p', null, `验收提交 ${reportApproval.approvedSha.slice(0, 8)} · ${reportApproval.at}`) : null,
          delivered ? h('p', null, `${delivery.noChanges ? '沿用目标提交' : '交付提交'} ${delivery.mergedSha.slice(0, 8)} · ${delivery.at}`) : null,
          delivered && !verifiedApproval ? h('p', null, '用户验收并交付了后续代码，无法确认与汇报时代码一致。') : null,
          reasons.length ? h('p',null,reasons.join('；')) : null,
          (auditState === 'warning' || currentNode?.scopeRepairRecord) && rawBlocks.length ? h('div', { className: 'ar-timeline-report-issues' },
            h('p', { className: 'ar-timeline-report-issues-title' }, 'Agent 原始自报 · 当前路径审计以上方本地结果为准'),
            h('ul', null, rawBlocks.map((item, index) => h('li', { key: index }, item)))) : issues.length && auditState !== 'warning' && !currentNode?.scopeRepairRecord ? h('div', { className: 'ar-timeline-report-issues' },
            h('p', { className: 'ar-timeline-report-issues-title' }, '需要关注的问题'),
            h('ul', null, issues.map((item, index) => h('li', { key: index }, item)))) : null),
        hasNext ? h('section', { key: 'next', className: 'ar-timeline-report-section' },
          h('h4', null, '下一阶段计划'),
          auditState === 'warning' ? h('p', null, '先处理上面的完整审计异常，重新审计后再决定下一阶段。') : currentStage?.status === 'needs_reconfirmation' ? h('p', null, currentStage.reconfirmationReason) : h('div', null,
            nextTitle ? h('p', { className: 'ar-timeline-report-next-title' }, nextTitle) : null,
            nextTarget ? h('p', null, nextTarget) : null,
            confirmation ? h('p', { className: 'ar-timeline-report-confirm' }, confirmation) : null)) : null,
        h('div', { key: 'folds', className: 'ar-timeline-report-folds' },
          originalReply ? h('details', { className: 'ar-timeline-report-fold', 'data-report-fold': 'reply' },
            h('summary', null, '查看完整 Agent 原始回复'),
            h('div', { className: 'ar-timeline-report-fold-body ar-timeline-report-reply' }, originalReply)) : null,
          hasNext && nextPrompt ? h('details', { className: 'ar-timeline-report-fold', 'data-report-fold': 'next' },
            h('summary', null, '查看下一阶段开发提示词'),
            h('div', { className: 'ar-timeline-report-fold-body' },
              h('p', { className: 'ar-timeline-report-hint' }, '待确认草案，不会自动执行；可先让主对话修改，再确认下一阶段。'),
              h('div', { className: 'ar-timeline-report-prompt' }, nextPrompt))) : null,
          h('details', { className: 'ar-timeline-report-fold', 'data-report-fold': 'progress' },
            h('summary', null, '查看分支完整开发记录'),
            h('div', { className: 'ar-timeline-report-fold-body' },
              h('p', null, '在 AI 路线图中打开当前项目，选择对应分支，即可查看完整对话流、执行日志与合并记录。'),
              r.gitBranch ? h('p', { className: 'ar-timeline-report-meta' }, `Git 分支：${r.gitBranch}`) : null)),
          Object.keys(stage).length ? h('details', { className: 'ar-timeline-report-fold', 'data-report-fold': 'receipt' },
            h('summary', null, '查看结构化技术详情'),
            h('pre', { className: 'ar-timeline-report-raw' }, JSON.stringify(stage, null, 2))) : null),
      ];
      return h('article', { className: 'ar-timeline-report', 'data-roadmap-stage-report': r.reportId || '', 'data-roadmap-branch': r.branchId || '', 'aria-label': 'AI 路线图阶段汇报' }, ...content, h(ReportFiles,{record:inbox||branchNow?.stageReports?.find(x=>x.id===reportId),live}), actionArea);
    }

    // Mounted above the composer for every DSH conversation. It is the bridge
    // that gives the main plugin panel the real session id: the host binding
    // (session > nearest .ai-roadmap > selected project) lives on that id.
    function ProjectPill({ sessionId, input }) {
      const [state, setState] = useState(null);
      const [busy, setBusy] = useState(false);
      const [notice, setNotice] = useState('');
      const pillGate = useRef(null);
      if (!pillGate.current) pillGate.current = createRoadmapStateGate();
      const sessionRef = useRef(sessionId);
      sessionRef.current = sessionId;
      const busyRef = useRef(false);
      const refresh = useCallback(async (invalidate = false) => {
        if (sessionRef.current !== sessionId) return null;
        if (invalidate) pillGate.current.invalidate();
        const next = await pillGate.current.read(sessionId, (_sid, options) =>
          getState(null, { ...options, sessionId }));
        if (next && sessionRef.current === sessionId) setState({ ...next, pillSessionId: sessionId });
        return next;
      }, [sessionId]);
      const [adjusting,setAdjusting] = useState(false);
      const [dismissedIdea, setDismissedIdea] = useState('');
      const [notifyOpen, setNotifyOpen] = useState(false);
      useEffect(() => {
        if (!sessionId) return undefined;
        setLiveSession(sessionId);
        setState(null);
        setDismissedIdea('');
        setAdjusting(false);
        const pull = async () => {
          if (busyRef.current) return;
          try { await refresh(); } catch { /* policy catches up on the next tick */ }
        };
        const changed = (event) => {
          if (event.detail?.sessionId && event.detail.sessionId !== sessionId) return;
          if (!busyRef.current) void refresh(true).catch(() => {});
        };
        void pull();
        const timer = setInterval(pull, 6500);
        window.addEventListener(BINDING_CHANGED_EVENT, changed);
        // Keep the last known session while the chat composer is unmounted on
        // the roadmap page: the main panel still reads through this binding.
        return () => {
          pillGate.current.invalidate();
          clearInterval(timer);
          window.removeEventListener(BINDING_CHANGED_EVENT, changed);
        };
      }, [sessionId, refresh]);
      useEffect(() => {
        if (!notifyOpen) return undefined;
        const onKey = (event) => { if (event.key === 'Escape') setNotifyOpen(false); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, [notifyOpen]);
      if (!sessionId || !state || state.pillSessionId !== sessionId) return null;
      const projects = (state.projects?.length ? state.projects : (state.sessionBound && state.root ? [{ root: state.root, name: basename(state.root), initialized: state.initialized }] : []))
        .filter((item) => item.initialized !== false || (item.root === state.root && state.sessionBound));
      // A workspace-scoped fallback is useful for choosing a default in a
      // brand-new chat, but it is not an explicit conversation binding. Never
      // expose the project's titles, progress or pending reports until bound.
      const unbound = !state.sessionBound;
      const linked = !unbound;
      const draft = typeof input?.draft === 'string' ? input.draft.trim() : '';
      const showIdea = unbound && draft.length >= 8 && draft !== dismissedIdea && looksLikeNewProjectIdea(draft);
      const openProjectRoadmap = () => {
        if (!linked) return;
        // Opening from the conversation is the explicit "show this
        // conversation's project" entry, so it focuses the bound project even
        // if the roadmap was previously browsing another one.
        rememberBrowseRoot(state.root);
        setLiveSession(sessionId);
        void openRoadmapView().then((opened) => { if (!opened) setNotice('请点击左侧「AI 路线图」打开当前项目。'); });
      };
      const bind = async (event) => {
        const root = event.target.value;
        if (!root || busyRef.current) return;
        busyRef.current = true;
        pillGate.current.invalidate();
        setBusy(true);
        try {
          setLiveSession(sessionId);
          if (root === UNBOUND_PROJECT) {
            if (!state.sessionBound) return;
            await rpc('unbindConversation', { targetSessionId: sessionId });
            setNotice('已解除当前对话的项目关联。项目、分支、路线图和历史记录均保留。');
          } else {
            await rpc('bindConversation', { targetSessionId: sessionId, projectRoot: root, title: sessionLabel(sessionId, '') });
            setNotice(`已将当前对话关联到「${basename(root)}」。`);
          }
          await refresh(true);
          announceBindingChanged(sessionId);
        } catch (error) {
          setNotice(`更新项目关联失败：${error?.message || String(error)}`);
        } finally { busyRef.current = false; setBusy(false); }
      };
      const createFromIdea = async () => {
        if (!draft || busyRef.current) return;
        const row = sessionSnapshot()?.byId?.[sessionId];
        const targetRoot = String(row?.cwd || '').trim();
        if (!targetRoot) { setNotice('没有找到当前对话的工作区目录，无法创建项目。'); return; }
        busyRef.current = true;
        pillGate.current.invalidate();
        setBusy(true);
        try {
          setLiveSession(sessionId);
          const title = ideaTitleFrom(draft);
          await rpc('initializeProject', { projectRoot: targetRoot, title, objective: draft, bindCurrent: true }, { sessionId });
          const next = await refresh(true);
          if (!next || sessionRef.current !== sessionId) return;
          rememberBrowseRoot(next.root);
          announceBindingChanged(sessionId);
          setNotice(`已把当前工作区初始化为项目「${title}」，并绑定这条主对话。`);
          if (!(await openRoadmapView())) setNotice(`已创建项目「${title}」，请点击左侧「AI 路线图」打开。`);
        } catch (error) {
          setNotice(`创建项目失败：${error?.message || String(error)}`);
        } finally { busyRef.current = false; setBusy(false); }
      };
      const pending = state.pendingBinding || null;
      const switchBinding = async () => {
        if (!pending?.requested || busyRef.current) return;
        busyRef.current = true;
        pillGate.current.invalidate();
        setBusy(true);
        try {
          setLiveSession(sessionId);
          await rpc('bindConversation', { targetSessionId: sessionId, projectRoot: pending.requested, title: sessionLabel(sessionId, '') });
          await refresh(true);
          announceBindingChanged(sessionId);
          setNotice(`已把本对话切换到「${basename(pending.requested)}」。重新发送刚才的操作即可继续。`);
        } catch (error) {
          setNotice(`切换失败：${error?.message || String(error)}`);
        } finally { busyRef.current = false; setBusy(false); }
      };
      const dismissBinding = async () => {
        setBusy(true);
        try {
          setLiveSession(sessionId);
          await rpc('dismissProjectConflict', {}, { sessionId });
          await refresh(true);
          setNotice(`已保持绑定「${basename(state.root)}」，没有写入其他项目。`);
        } catch (error) {
          setNotice(`操作失败：${error?.message || String(error)}`);
        } finally { setBusy(false); }
      };
      const controllerId = state.controller?.sessionId || null;
      const isController = linked && controllerId === sessionId;
      const reports = Array.isArray(state.reportInbox) ? state.reportInbox : [];
      const unreadCount = reports.filter((item) => item.unread).length;
      const pendingCount = reports.filter((item) => item.pending).length;
      const activeCount = (state.branches || []).filter((branch) => !branch.archived
        && (branch.status === 'active' || branch.status === 'running')
        && (branch.nodes || []).some((node) => ['starting', 'running', 'auditing'].includes(node.status) || node.run?.status === 'running')).length;
      const markReportRead = async (reportId) => {
        if (busy) return;
        setBusy(true);
        try {
          await rpc('markReportsRead', reportId ? { reportId, projectRoot: state.root } : { all: true, projectRoot: state.root }, { sessionId });
          await refresh(true);
        } catch (error) { setNotice(`标记已读失败：${error?.message || String(error)}`); }
        finally { setBusy(false); }
      };
      const viewReport = (report) => {
        setNotifyOpen(false);
        window.__arPendingBranch = report.branchId;
        void markReportRead(report.id).then(() => openProjectRoadmap());
      };
      const setAsController = async () => {
        if (!linked || busy) return;
        setBusy(true);
        try {
          setLiveSession(sessionId);
          await rpc('setController', { sessionId, projectRoot: state.root, title: sessionLabel(sessionId, '项目总控对话') }, { sessionId });
          await refresh(true);
          setNotice('已把当前对话设为项目主对话。之后阶段汇报只会展示在这里，不会发到其他对话。');
        } catch (error) {
          setNotice(`设置主对话失败：${error?.message || String(error)}`);
        } finally { setBusy(false); }
      };
      const summary = !linked ? '暂不关联项目 · 普通对话' : state.initialized && state.goal
        ? `${state.goal.title} · ${state.currentVersion?.label || 'v1.0'} · ${(state.branches || []).filter((branch) => !branch.archived).length} 条分支${isController ? ' · 本项目主对话' : ''}`
        : '未初始化路线图';
      const dock = h('div', {
        className: `ar-project-dock${linked ? ' is-linked' : ''}`,
        'data-project-bound': state.bindingSource || '',
        role: 'group',
        'aria-label': '项目关联',
        title: linked ? '点击打开当前项目的 AI 路线图' : '当前对话尚未关联项目',
        tabIndex: linked ? 0 : undefined,
        onClick: (event) => { if (!event.target?.closest?.('select,button,a')) openProjectRoadmap(); },
        onKeyDown: (event) => { if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); openProjectRoadmap(); } },
      },
        h('span', { className: 'ar-project-dock-label' }, '项目关联'),
        h('select', {
          id: 'ar-project-dock-select', value: state.sessionBound ? state.root : UNBOUND_PROJECT, onChange: bind, disabled: busy,
          onClick: (event) => event.stopPropagation(), 'aria-label': '项目关联；可暂不关联项目',
        },
          h('option', { value: UNBOUND_PROJECT }, '暂不关联项目'),
          projects.map((item) => h('option', { key: item.root, value: item.root }, `${item.name || basename(item.root)}${item.initialized === false ? ' · 未初始化' : ''}`))),
        h('span', { className: 'ar-project-dock-summary', title: summary }, summary),
        linked && (activeCount || unreadCount || pendingCount) ? h('span', { className: 'ar-project-dock-activity' },
          activeCount ? h('span', { className: 'ar-project-dock-active' }, `${activeCount} 个开发中`) : null,
          unreadCount || pendingCount ? h('button', {
            type: 'button', className: 'ar-project-dock-notify', 'aria-haspopup': 'dialog',
            'aria-expanded': notifyOpen ? 'true' : 'false',
            title: '打开项目通知中心',
            onClick: (event) => { event.stopPropagation(); setNotifyOpen((open) => !open); },
          }, [unreadCount ? `${unreadCount} 条未读` : '', pendingCount ? `${pendingCount} 项待确认` : ''].filter(Boolean).join(' · '),
          h('span', { className: 'ar-project-dock-caret', 'aria-hidden': 'true' }, notifyOpen ? '▴' : '▾')) : null) : null,
        linked ? h('button', { type: 'button', className: 'ar-project-dock-open', onClick: (event) => { event.stopPropagation(); openProjectRoadmap(); } }, '↗ 打开路线图') : null);
      const confirmBar = pending ? h('div', { className: 'ar-bind-confirm', role: 'alert', 'data-project-conflict': pending.requested || '' },
        h('span', { className: 'ar-bind-confirm-mark', 'aria-hidden': 'true' }, '⇄'),
        h('div', { className: 'ar-bind-confirm-copy' },
          h('b', null, '检测到跨项目写入'),
          h('span', null, `当前对话绑定「${basename(pending.bound)}」，但工具请求写入「${basename(pending.requested)}」。是否切换绑定？`)),
        h('button', { type: 'button', className: 'ar-bind-confirm-btn is-primary', disabled: busy, onClick: switchBinding }, busy ? '处理中…' : '切换绑定'),
        h('button', { type: 'button', className: 'ar-bind-confirm-btn', disabled: busy, onClick: dismissBinding }, '保持当前')) : null;
      const noticeLine = notice ? h('div', { className: 'ar-bind-notice', role: 'status', onClick: () => setNotice('') }, notice) : null;
      const controllerHint = linked && !isController ? h('div', { className: 'ar-project-controller-hint', role: 'status' },
        h('span', null, controllerId ? '当前对话是普通关联对话，可以查看和讨论；自动阶段汇报只发给项目主对话。' : '这个项目还没有主对话；阶段汇报只会保存在项目状态，等你指定接收者。'),
        h('button', { type: 'button', className: 'ar-bind-confirm-btn', disabled: busy, onClick: setAsController }, busy ? '处理中…' : '设为主对话')) : null;
      // Reports live in the on-demand notification center, never in a bottom
      // report bar. Opening a report marks it read but never confirms or wakes a model.
      const reportItems = reports.slice().reverse().map((report) => h('article', {
        className: `ar-report-item${report.unread ? ' is-unread' : ''}`, key: report.id, 'data-report-id': report.id,
      },
        h('div', { className: 'ar-report-item-meta' },
          h('span', { className: 'ar-report-item-dot', 'aria-hidden': 'true' }),
          h('b', null, report.branchTitle || '分支'),
          h('span', null, report.unread ? '未读' : '已读'),
          report.pending ? h('span', { className: 'ar-report-item-pending' }, '待确认') : null,
          h('time', null, fmtTime(report.at))),
        h('p', { className: 'ar-report-item-summary' }, report.currentAcceptance?.status === 'blocked' ? '阻塞 · 查看完整审计异常、允许路径及下一步' : [report.currentAcceptance?.label, report.stage?.userFacing || report.stage?.completed?.[0] || report.branchTitle].filter(Boolean).join(' · ').slice(0, 180)),
        h('div', { className: 'ar-report-item-actions' },
          h('button', { type: 'button', className: 'ar-report-center-link', onClick: () => viewReport(report) }, '查看成果与分支记录 ↗'),
          report.unread ? h('button', { type: 'button', className: 'ar-report-center-link', disabled: busy, onClick: () => markReportRead(report.id) }, '标为已读') : null)));
      const reportCenter = isController && notifyOpen ? h('div', {
        className: 'ar-report-center-layer', onClick: () => setNotifyOpen(false),
      }, h('section', {
        className: 'ar-report-center', role: 'dialog', 'aria-modal': 'false', 'aria-label': '项目通知中心',
        onClick: (event) => event.stopPropagation(),
      },
        h('div', { className: 'ar-report-center-head' },
          h('b', null, '阶段汇报'), h('span', null, `${unreadCount} 条未读 · ${pendingCount} 项待确认`),
          unreadCount ? h('button', { type: 'button', className: 'ar-report-center-link', disabled: busy, onClick: () => markReportRead(null) }, '全部标为已读') : null,
          h('button', { type: 'button', className: 'ar-report-center-close', onClick: () => setNotifyOpen(false), 'aria-label': '关闭通知中心' }, '×')),
        h('div', { className: 'ar-report-center-list' }, reportItems.length ? reportItems : h('p', { className: 'ar-report-center-empty' }, '目前没有阶段汇报')))) : null;
      const ideaBar = showIdea && unbound ? h('div', { className: 'ar-project-idea', role: 'status', 'data-project-idea': '' },
        h('span', { className: 'ar-project-idea-mark', 'aria-hidden': 'true' }, '✦'),
        h('div', { className: 'ar-project-idea-copy' },
          h('b', null, '听起来像一个新项目'),
          h('span', { title: draft }, `是否立项并调用模型生成规划草稿？将使用当前工作区 ${basename(sessionSnapshot()?.byId?.[sessionId]?.cwd || '') || '目录'}，并自动绑定这条主对话。`)),
        h('button', { type: 'button', className: 'ar-bind-confirm-btn is-primary', disabled: busy, onClick: createFromIdea }, busy ? '正在创建…' : '立项并规划'),
        h('button', { type: 'button', className: 'ar-bind-confirm-btn', disabled: busy, onClick: () => setDismissedIdea(draft) }, '暂不')) : null;
      const plan = isController && state.autoPlan;
      const first = plan ? plan.modules.filter(m=>!m.dependsOn.length).map(m=>m.branchName + ' · ' + m.firstNode.title).join('、') : '';
      const changePlan = async (mode,instruction = '') => {
        if (busyRef.current || LIVE.sessionId !== sessionId) return;
        if (mode === 'adjust' && !instruction) return;
        if (['confirm','start'].includes(mode) && !confirmScopePrefixes(state.root, plan.modules.flatMap(m=>m.firstNode.scope))) return;
        if (mode === 'start' && !window.confirm('确认方案并启动以下分支？' + first)) return;
        busyRef.current = true;
        pillGate.current.invalidate();
        setBusy(true);
        try {
          await rpc(instruction || mode === 'retry' ? 'generateAutoPlan' : 'confirmAutoPlan',
            {projectRoot:state.root,projectId:state.projectId,planId:plan?.id,revision:plan?.revision,instruction,confirmScopePrefix:true,dispatch:mode==='start'}, {sessionId});
          setAdjusting(false);
          setNotice(mode==='confirm' ? '已确认方案，尚未启动开发' : '已更新路线图');
        } catch (error) { setNotice(error.message); }
        finally {
          await refresh(true).catch(()=>null);
          busyRef.current = false;
          setBusy(false);
        }
      };
      const button = (text,fn) => h('button',{type:'button',className:'ar-bind-confirm-btn',disabled:busy,onClick:fn},text);
      const planCard = plan ? h('section',{className:'ar-plan-dock'},
        h('b',null,state.projects?.find(x=>x.root===state.root)?.name || plan.title,' · 规划预览 v',plan.revision,' · ',new Set(plan.modules.map(m=>m.moduleName)).size,' 个模块 / ',plan.modules.length,' 条分支'),
        h('div',null,plan.summary),h('div',null,'首批可并行 · ',first),
        ...plan.modules.map(m=>h('div',{key:m.branchName},m.name,' · 允许路径（Git 仓库根相对） · ',m.firstNode.scope.join('、'), ...(m.scopeWarnings || []).map(w=>h('p',{key:w.value,className:'ar-stage-warning'},w.reason)))),
        h('div',null,plan.modules.filter(m=>m.dependsOn.length).map(m=>m.name+' ← '+m.dependsOn.join('、')).join(' · ')),
        adjusting ? h('form',{key:plan.id,onSubmit:event=>{
          event.preventDefault();
          void changePlan('adjust',String(new FormData(event.currentTarget).get('instruction')).trim());
        }},h('input',{className:'ar-input',name:'instruction',required:true,placeholder:'描述如何调整当前方案',maxLength:8000}),h('button',{type:'submit',disabled:busy,className:'ar-bind-confirm-btn'},'提交调整')) : null,
        button('查看路线图',openProjectRoadmap),button('调整方案',()=>setAdjusting(!adjusting)),button('确认方案',()=>changePlan('confirm')),button('确认并开始开发',()=>changePlan('start')))
        : isController && state.planning?.status==='generating' ? h('div',{className:'ar-plan-dock',role:'status'},planningProgressLabel(state.planning))
        : isController && state.planning?.status==='failed' ? h('div',{className:'ar-plan-dock'},state.planning.error,button('重新尝试',()=>changePlan('retry'))) : null;
      const delta=isController && state.changes?.draft;
      const applyChange=async(action,edits)=>{
        if (busyRef.current || LIVE.sessionId!==sessionId) return;
        if (action==='confirm' && !confirmScopePrefixes(state.root, delta.rows.flatMap(r=>r.node.scope))) return;
        if (action!=='cancel' && action!=='adjust' && !window.confirm([delta.summary,...delta.impacts,action==='undo'?'确认撤销这些变更？':'确认应用这些变更？不会派发开发任务。'].join('\n'))) return;
        setBusy(true);
        busyRef.current = true;
        pillGate.current.invalidate();
        try {
          await rpc('changePlan',{...changeInput(state,action),acceptImpact:true,confirmScopePrefix:true,...edits},{sessionId});
          setAdjusting(false);
          setNotice(action==='undo'?'已撤销':action==='adjust'?'草稿已更新':action==='cancel'?'草稿已取消':'变更已保存，未派发');
        } catch(error) {setNotice(error.message);}
        finally {
          await refresh(true).catch(()=>null);
          busyRef.current = false;
          setBusy(false);
        }
      };
      const changeCard=delta?h('section',{className:'ar-plan-dock'},
        h('b',null,delta.kind==='undo'?'撤销预览':'增量规划',' · v',delta.revision,' · ',delta.summary),
        ...delta.rows.map((r,i)=>h('div',{key:i},changeLabel[r.type],' · ',r.module,' / ',r.title,' · ',r.node.title,' · ',r.reason,' · 验收 ',r.node.goal,
          r.added.length?' · 前置 '+r.added.join('、'):'',' · 允许路径（Git 仓库根相对） ',r.node.scope.join('、'), ...(r.scopeWarnings || []).map(w=>h('p',{key:w.value,className:'ar-stage-warning'},w.reason)))),
        ...delta.impacts.map(x=>h('strong',{key:x},x)),
        adjusting && delta.kind!=='undo'?h('form',{key:delta.id+delta.revision,onSubmit:event=>{
          event.preventDefault();
          const values=new FormData(event.currentTarget);
          void applyChange('adjust',{base:delta.base,message:delta.summary,changes:delta.changes.map((c,i)=>({...c,node:{...c.node,goal:values.get('goal'+i),scope:String(values.get('scope'+i)).split(/\r?\n/).map(v=>v.trim()).filter(Boolean)}}))});
        }},h('div',null,'可在主对话直接描述结构调整，或在此修改验收目标和仓库根相对路径'),
        ...delta.rows.map((r,i)=>h('label',{key:i},r.node.title,h('input',{className:'ar-input',name:'goal'+i,defaultValue:r.node.goal,required:true}),h('textarea',{className:'ar-textarea',name:'scope'+i,defaultValue:r.node.scope.join('\n'),required:true,rows:2}))),
        h('button',{type:'submit',className:'ar-bind-confirm-btn',disabled:busy},'更新草稿')):null,
        button('查看路线图',openProjectRoadmap),delta.kind!=='undo'?button('调整方案',()=>setAdjusting(!adjusting)):null,
        delta.kind==='undo'?button('确认撤销',()=>applyChange('undo')):button('确认变更',()=>applyChange('confirm')),
        button('取消',()=>applyChange('cancel'))):null;
      return h('div', { className: 'ar-project-dock-shell' }, changeCard, planCard, noticeLine, confirmBar, ideaBar, controllerHint, dock,
        linked && isController && notifyOpen ? reportCenter : null);
    }

    function duration(ms) {
      if (!Number.isFinite(ms)) return '未统计';
      const n=Math.floor(ms/1000);
      return n<60?n+' 秒':n<3600?Math.floor(n/60)+' 分 '+n%60+' 秒':Math.floor(n/3600)+' 时 '+Math.floor(n/60)%60+' 分';
    }
    const countText=n=>Number.isFinite(n)?n.toLocaleString():'未统计';
    function pageNav(s,ui) {
      if(!s.initialized) return '';
      const tabs=[['map','开发路线图'],['files','项目文件'],['commits','提交记录'],['metrics','开发统计'],['health',ui.health?.blocked?'环境异常 · 查看':'环境检查']];
      return '<nav class="vg-nav" aria-label="项目视图">'+tabs.map(([key,text])=>'<button type="button" data-action="vg-page" data-page="'+key+'" aria-pressed="'+((ui.page||'map')===key)+'">'+text+'</button>').join('')+
        '<small>已历时 '+duration(Date.parse(s.now)-Date.parse(s.goal?.createdAt))+'</small></nav>';
    }
    // Every mounted reader belongs to one project, session, branch and optional report.
    // Changing that identity unmounts the tree and preview before displaying new data.
    function FileBrowser({ data, sessionId, initial = {}, commits }) {
      const key = JSON.stringify([data.projectId, data.root, sessionId, initial.branchId, initial.reportId, initial.path, initial.diff, commits]);
      if (!sessionId || !data.projectId || !data.root || initial.root && initial.root !== data.root ||
          initial.projectId && initial.projectId !== data.projectId || initial.sessionId && initial.sessionId !== sessionId)
        return h('p', { role:'alert' }, '项目或对话已切换，请重新选择文件。');
      return h(FileSelector, { key, data, sessionId, initial, commits });
    }
    function fileButton(label, onClick, props = {}) {
      return h('button', { type:'button', className:'ar-btn ar-btn-small', onClick, ...props }, label);
    }
    function FileSelector({ data, sessionId, initial, commits }) {
      const [target, change] = useState(initial);
      const [revision, refresh] = useState(0);
      const branchId = target.branchId || null;
      const reportId = target.reportId || null;
      const scope = { projectId:data.projectId, projectRoot:data.root, branchId, reportId };
      async function load(op, extra = {}) {
        if (sessionId !== LIVE.sessionId) throw new Error('对话已切换，请重新打开。');
        const result = await rootRpc('projectFiles', { ...scope, op, ...extra }, { sessionId });
        if (result.projectId !== scope.projectId || result.sessionId !== sessionId || LIVE.sessionId !== sessionId ||
            result.branchId !== branchId || result.reportId !== reportId ||
            (['read','diff'].includes(op) && result.path !== extra.path)) throw new Error('文件归属已变化，请刷新。');
        return result;
      }
      const branches = data.branches || [];
      const unknown = branchId && branchId !== '@main' && !branches.some(b=>b.id===branchId);
      const key = JSON.stringify([branchId, reportId, revision]);
      return h('main', { className:'vg-files' },
        h('header', { className:'vg-fbar' },
          h('h2', null, commits ? '提交记录' : '项目文件'),
          h('select', { value:branchId || '', 'aria-label':'选择文件所在分支', onChange:e=>change({branchId:e.target.value || null}) },
            h('option',{value:''},'项目工作目录'), h('option',{value:'@main'},'主分支'),
            unknown && h('option',{value:branchId},'分支已不可用'),
            ...branches.map(b=>h('option',{key:b.id,value:b.id,disabled:b.materialized===false},
              b.title+' · '+b.gitBranch+(b.materialized===false?' · 尚未开工':'')))),
          reportId ? fileButton('返回分支现场',()=>change({branchId})) : null,
          fileButton('刷新',()=>refresh(n=>n+1)),
          !commits && !reportId ? h(FileLaunch, { key, load }) : null),
        unknown ? h('p',{role:'alert'},'无法确定原分支，已停止读取。') :
          commits ? h(FileRows, {key,load,op:'commits'}) : h(FileWorkspace,{key,load,target,reportId}));
    }
    function FileLaunch({ load }) {
      const [state,set] = useState('');
      const alive = useRef(false);
      useEffect(()=>{ alive.current=true; return ()=>{alive.current=false}; },[]);
      async function launch(editor) {
        set('正在打开…');
        try { await load('open',{editor}); if (alive.current) set(''); }
        catch (error) { if (alive.current) set(error.message); }
      }
      return h(React.Fragment,null,
        fileButton('打开目录',()=>launch('explorer'),{disabled:state==='正在打开…'}),
        fileButton('VS Code',()=>launch('vscode'),{disabled:state==='正在打开…'}),
        state && h('small',{role:'status'},state));
    }
    function FileWorkspace({ load, target, reportId }) {
      const [selected, select] = useState(target.path ? {path:target.path, diff:!!target.diff} : null);
      const [changes, setChanges] = useState(!!reportId);
      const [query, search] = useState('');
      const op = changes ? 'changes' : query.trim() ? 'search' : 'list';
      return h('div',{className:'vg-fgrid'},
        h('aside',{className:'vg-filetree', 'aria-label':'浏览文件'},
          reportId ? h('div',{className:'vg-tree-head'},'本轮变更 · 历史快照') :
            h('div',{className:'vg-tree-head'},
              h('div',{className:'vg-fswitch'},
                fileButton('文件树',()=>setChanges(false),{'aria-pressed':!changes}),
                fileButton('变更文件',()=>setChanges(true),{'aria-pressed':changes})),
              !changes && h('input',{className:'ar-input',type:'search',value:query,maxLength:160,
                placeholder:'查找文件名或路径', 'aria-label':'搜索文件',onChange:e=>search(e.target.value)})),
          h('div',{className:'vg-flist'},h(FileRows,{key:op+':'+query.trim(),load,op,query:query.trim(),selected,select}))),
        h('section',{className:'vg-filepane','aria-label':'只读预览'},
          !selected ? h('div',{className:'vg-fempty'},h('strong',null,'选择文件查看内容'),h('p',null,'只读预览 · 支持文本、图片与代码差异')) :
            h(React.Fragment,null,
              h('header',{className:'vg-file-head'},
                h('strong',{title:selected.path},selected.path),
                h('div',{className:'vg-fswitch'},
                  fileButton('预览',()=>select({...selected,diff:false}),{'aria-pressed':!selected.diff,disabled:selected.status==='D'}),
                  fileButton('差异',()=>select({...selected,diff:true}),{'aria-pressed':selected.diff}))),
              h(FilePreview,{key:JSON.stringify([selected.path,selected.diff]),load,selected}))));
    }
    function useFileRead(load, op, options) {
      const [state,set] = useState({});
      const [attempt, retry] = useState(0);
      const request = JSON.stringify([op,options,attempt]);
      useEffect(()=>{
        let current = true;
        const timer = setTimeout(()=>{
          load(op,options).then(value=>{ if(current) set({request,value}); })
            .catch(error=>{ if(current) set({request,error:error.message}); });
        }, op==='search'?240:0);
        return ()=>{ current=false; clearTimeout(timer); };
      },[request]);
      if (state.request !== request) return {note:h('p',{className:'vg-fnote',role:'status'},'正在读取…')};
      if (state.error) return {note:h('div',{className:'vg-fnote',role:'alert'},state.error,' ',fileButton('重试',()=>retry(n=>n+1)))};
      return state;
    }
    function FileRows({ load, op, query='', directory='', selected, select }) {
      const [offset, setOffset] = useState(0);
      const limit = op==='commits'?30:80;
      const { value, note } = useFileRead(load,op,{path:directory,query,offset,limit});
      if(note) return note;
      const items = value.commits || value.entries;
      const empty = { commits:'暂无提交。', list:'没有可浏览的文件。', search:'没有匹配的文件。', changes:'没有可显示的变更。' };
      return h('div',{className:op==='commits'?'vg-commits':'vg-frows'},
        !directory && h('div',{className:'vg-fref',title:value.ref},value.ref,' · ',value.head?.slice(0,8) || '归档',value.historical?' · 历史':''),
        !items.length && h('p',{className:'vg-fnote'},empty[op]),
        ...items.map(item=>op==='commits' ?
          h('article',{key:item.sha},h('code',{title:item.sha},item.sha.slice(0,8)),h('strong',null,item.subject || '无提交说明'),
            h('time',{dateTime:item.at},fmtTime(item.at,true))) :
          h(FileEntry,{key:item.path,item,op,load,selected,select})),
        value.truncated && h('p',{className:'vg-fnote'},'已达到扫描上限，请在文件树展开对应目录。'),
        (offset>0 || value.nextOffset!=null) && h('div',{className:'vg-fpages'},
          fileButton('上一页',()=>setOffset(offset-limit),{disabled:offset===0}),
          h('span',null,Math.floor(offset/limit)+1),
          fileButton('下一页',()=>setOffset(value.nextOffset),{disabled:value.nextOffset==null})));
    }
    function FileEntry({ item, op, load, selected, select }) {
      const folder = item.type==='directory';
      const [expanded,toggle] = useState(folder && !!selected?.path.startsWith(item.path+'/'));
      const icon = folder ? 'M2 6V4h7l2 2h11v13H2z' : 'M5 2h9l5 5v15H5z M14 2v6h5 M9 12h6 M9 16h6';
      const status = {A:'新增',M:'修改',D:'删除'}[item.status];
      return h(React.Fragment,null,
        h('button',{type:'button',className:'vg-fentry',title:item.path,
          'aria-expanded':folder?expanded:undefined,'aria-current':selected?.path===item.path?'true':undefined,
          onClick:()=>folder?toggle(!expanded):select({path:item.path,status:item.status,diff:item.status==='D'})},
          h('span',{'aria-hidden':true},folder?(expanded?'⌄':'›'):''),
          h('svg',{viewBox:'0 0 24 24',width:15,height:15,fill:'none',stroke:'currentColor',strokeWidth:1.6,
            strokeLinejoin:'round','aria-hidden':true},h('path',{d:icon})),
          h('span',null,op==='list'?item.name:item.path),
          status && h('b',{'data-status':item.status},status)),
        expanded && h(FileRows,{load,op:'list',directory:item.path,selected,select}));
    }
    function fileTokens(line) {
      if (line.length>1400) return line;
      const parts = line.split(/(\/\/.*|#.*|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\b(?:function|async|const|let|var|await|def|class|import|from|export|new|return|for|in|if|else|try|catch|throw|extends|public|private|type|interface|true|false|null|undefined|\d+)\b)/g);
      return parts.map((part,i)=>i%2===0 ? part : h('span',{key:i,className:
        /^[#/]/.test(part)?'vg-comment':/^["']/.test(part)?'vg-str':/^\d/.test(part)?'vg-num':'vg-key'},part));
    }
    function FilePreview({ load, selected }) {
      const [page,setPage] = useState(0);
      const { value, note } = useFileRead(load, selected.diff?'diff':'read', {path:selected.path});
      if (note) return note;
      if (value.kind==='image') return h('div',{className:'vg-image'},h('img',{alt:selected.path,src:value.dataUrl}));
      if (value.message) return h('p',{className:'vg-fnote'},value.message);
      const content = selected.diff ? value.diff : value.content;
      if (!content) return h('p',{className:'vg-fnote'},'空文件');
      const lines=content.split(/\r?\n/), start=page*250;
      return h(React.Fragment,null,
        h('pre',{key:page,className:'vg-code',tabIndex:0},...lines.slice(start,start+250).map((line,i)=>{
          const tone = !selected.diff ? '' : line.startsWith('+')?'add':line.startsWith('-')?'del':line.startsWith('@@')?'hunk':'';
          return h('span',{key:i,className:'vg-line '+tone},h('i',{'aria-hidden':true},start+i+1),selected.diff?line:fileTokens(line));
        })),
        h('footer',{className:'vg-fpages'},h('span',null,value.truncated?'差异已截断':(start+1)+'–'+Math.min(start+250,lines.length)+' / '+lines.length+' 行'),
          lines.length>250 && fileButton('上一页',()=>setPage(page-1),{disabled:!page}),
          lines.length>250 && fileButton('下一页',()=>setPage(page+1),{disabled:start+250>=lines.length}),
          h('span',null,'只读')));
    }

    function Insights({data,sessionId,healthOnly}) {
      const [result,set]=useState(null),[err,error]=useState(''),[busy,loading]=useState(false);
      const current=useRef(0);
      const call=(action,extra={})=>rootRpc(action,{projectId:data.projectId,projectRoot:data.root,...extra},{sessionId});
      async function run(format) {
        const seq=++current.current;
        error(''); loading(true);
        try {
          const include=Object.fromEntries([...document.querySelectorAll('.vg-options input:checked')].map(el=>[el.name,true]));
          const res=await call(format?'exportReport':healthOnly?'projectHealth':'projectMetrics',{format,include});
          if(current.current!==seq||sessionId!==LIVE.sessionId||(!healthOnly&&res.projectId!==data.projectId))return;
          if(!format) set(res);
          else {
            const a=document.createElement('a');
            a.href=URL.createObjectURL(new Blob([res.content],{type:'application/octet-stream'}));
            a.download='Visible-Git-'+data.projectId+'.'+format; a.click(); setTimeout(()=>URL.revokeObjectURL(a.href),3000);
          }
        } catch(e){if(seq===current.current)error(e.message)}
        finally{if(seq===current.current)loading(false)}
      }
      useEffect(()=>{void run();return ()=>{current.current++}},[]);
      const button=(label,format)=>h('button',{key:label,className:'ar-btn ar-btn-small',disabled:busy,onClick:()=>run(format)},label);
      const m=result;
      return h('main',{className:'vg-insights'},
        h('header',null,h('h2',null,healthOnly?'开发环境':'开发统计'),button(healthOnly?'重新检测':'刷新')),
        busy?h('p',{role:'status'},'正在处理…'):null,err?h('p',{role:'alert'},err):null,
        !m?null:healthOnly?m.checks.map(c=>h('div',{key:c.id,className:'vg-check '+c.status},h('strong',null,c.title),h('b',null,({ok:'正常',warning:'提示',error:'受阻'})[c.status]),h('span',null,c.detail))):
        h(React.Fragment,null,h('p',null,'项目开始于 '+(m.start?new Date(m.start).toLocaleString():'未知')+' · 统计全部版本的分支执行，重叠时间只计一次项目历时。'),
        h('div',{className:'vg-numbers'},...[['项目历时',duration(m.elapsedMs)],['Agent 累计',duration(m.ms)],['峰值并行',countText(m.maxParallel)],['等待验收',duration(m.reviewMs)],['暂停与中断',duration(m.pausedMs)],['分支 Token',countText(m.tokens)]].map(([k,v])=>h('div',{key:k},k,h('strong',null,v)))),
        h('p',null,'输入 '+countText(m.input)+'　输出 '+countText(m.output)+'　缓存读取 '+countText(m.cacheRead)+'　缓存写入 '+countText(m.cacheWrite)),
        h('h3',null,'分支与阶段'),!m.branches.length?'暂无分支':m.branches.map(b=>h('details',{key:b.id},h('summary',null,b.title+'　'+b.done+'/'+b.total+' 项完成 · 重试 '+b.retries+' 次 · '+duration(b.ms)),b.stages.length?b.stages.map(r=>h('p',{key:r.runId},r.node+' · '+duration(r.ms)+' · Token '+countText(r.tokens)+' · 等待验收 '+duration(r.reviewMs)+' · 暂停 '+duration(r.pausedMs))):'尚未执行')),
        h('h3',null,'导出验收报告'),h('p',null,'仅保存到本机。可选材料可能含私人信息，分享前请检查截图和文本。'),
        h('div',{className:'vg-options'},...[['images','项目截图'],['diff','当前节点差异'],['logs','详细日志'],['paths','本地路径'],['chat','分支对话']].map(([name,label])=>h('label',{key:name},h('input',{name,type:'checkbox'}),label))),
        button('Markdown','md'),button('HTML','html'),button('JSON','json')));
    }

    function ReportFiles({record,live}) {
      const files=record?.snapshot?.files||[];
      const open=(file,diff)=>{
        if(!live?.root || !LIVE.sessionId)return;
        const intent={root:live.root,projectId:live.projectId,sessionId:LIVE.sessionId,branchId:record.branchId,reportId:record.id,path:file.path,diff};
        LIVE.pendingFile=intent;
        window.dispatchEvent(new CustomEvent('ar-open-file'));
        void openRoadmapView();
      };
      const summary=['A','M','D'].map((k,i)=>['新增','修改','删除'][i]+' '+files.filter(f=>f.status===k).length).join(' · ');
      if(!record)return null;
      return h('details',{className:'vg-report-files'},h('summary',null,(record.snapshot?summary:'历史文件未归档')+' · '+duration(Date.parse(record.finishedAt)-Date.parse(record.startedAt))+' · Token '+countText(record.tokenUsage?.estimated?null:record.tokenUsage?.total)),
        ...files.map(f=>h('div',{key:f.path},h('button',{onClick:()=>open(f,f.status==='D')},f.status+' '+f.path),h('button',{onClick:()=>open(f,true)},'对比差异'))));
    }

    function RoadmapPanel() {
      const liveSessionId = useLiveSession();
      const [data, setData] = useState(null);
      const [offline, setOffline] = useState('');
      const [toast, setToast] = useState(null);
      const [ui, setUi] = useState(() => ({ ...BROWSE_UI_RESET, view: { ...BROWSE_UI_RESET.view }, autoPlanHidden: [] }));
      const uiRef = useRef(ui); uiRef.current = ui;
      const toastTimer = useRef(null);
      const busyRef = useRef(false);
      const mountedRef = useRef(true);
      const rootRef = useRef(null);
      const dragRef = useRef(null);
      const fittedRef = useRef('');
      const stateGateRef = useRef(null);
      if (!stateGateRef.current) stateGateRef.current = createRoadmapStateGate();
      const viewRootRef = useRef(null);
      useEffect(()=>{
        let active=true;
        if(data?.initialized&&liveSessionId) void rootRpc('projectHealth',{projectRoot:data.root,projectId:data.projectId},{sessionId:liveSessionId})
          .then(health=>{if(active)setUi(p=>({...p,health}))}).catch(()=>{});
        return ()=>{active=false};
      },[data?.root,liveSessionId]);
      const graphFitKey = (!ui.page||ui.page==='map')&&data?.goal
        ? `${data.root || ''}::${data.autoPlan?.id || ''}::${data.changes?.draft?.id || ''}:${data.changes?.draft?.revision || 0}::${data.currentVersionId || ''}::${(data.branches || []).map((branch) => `${branch.id}:${branch.parentId || ''}:${branch.derivedFromBranchId || ''}:${(branch.dependencies || []).map((dependency) => dependency.id).join('+')}:${(branch.dependsOnBranchIds || []).join('+')}`).join(',')}::${(data.modules || []).length}`
        : '';

      const notify = useCallback((type, text) => {
        if (toastTimer.current) clearTimeout(toastTimer.current);
        setToast({ type, text });
        toastTimer.current = setTimeout(() => { if (mountedRef.current) setToast(null); }, type === 'error' ? 7200 : 3800);
      }, []);

      const load = useCallback(async (initial = false) => {
        const requested = viewRootRef.current;
        try {
          const next = await stateGateRef.current.read(requested);
          if (!mountedRef.current || !next) return null;
          if (dragRef.current) return null;
          if (viewRootRef.current !== requested || (requested && next.root && next.root !== requested)) return null;
          if (next.root) {
            rememberBrowseRoot(next.root);
            if (viewRootRef.current === requested) viewRootRef.current = next.root;
          }
          setData(next); setOffline('');
          return next;
        } catch (error) {
          if (!mountedRef.current || viewRootRef.current !== requested) return null;
          if (initial) throw error;
          /* keep the last good dashboard on a transient poll failure */
          return null;
        }
      }, []);

      useEffect(() => {
        mountedRef.current = true;
        setUi(prev=>({...prev,...BROWSE_UI_RESET}));
        fittedRef.current = '';
        viewRootRef.current = null;
        stateGateRef.current.invalidate();
        setData(null); setOffline(''); setToast(null);
        void load(true).catch((error) => { if (mountedRef.current) setOffline(error?.message || String(error)); });
        const timer = setInterval(() => {
          // A modal form owns the user's unsaved text: do not replace its DOM
          // until the dialog closes. A drawer without a dialog can live-update.
          if (dragRef.current || document.hidden || ((busyRef.current || uiRef.current.dialog) && !uiRef.current.dialog?.loading)) return;
          const activeEl = document.activeElement;
          if (activeEl?.closest?.('.ar-root') && ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeEl.tagName)) return;
          void load();
        }, 2600);
        return () => {
          mountedRef.current = false;
          stateGateRef.current.invalidate();
          clearInterval(timer);
          if (toastTimer.current) clearTimeout(toastTimer.current);
        };
      }, [liveSessionId, load]);

      useEffect(() => {
        const onBindingChanged = (event) => {
          const changed = event?.detail?.sessionId || null;
          if (changed && liveSessionId && changed !== liveSessionId) return;
          if (!mountedRef.current) return;
          busyRef.current = false;
          stateGateRef.current.invalidate();
          viewRootRef.current = null;
          fittedRef.current = '';
          setData(null); setOffline(''); setToast(null);
          setUi((prev) => ({ ...prev, ...BROWSE_UI_RESET, view: { ...BROWSE_UI_RESET.view }, autoPlanHidden: [] }));
          void load(true).catch((error) => { if (mountedRef.current) setOffline(error?.message || String(error)); });
        };
        window.addEventListener(BINDING_CHANGED_EVENT, onBindingChanged);
        return () => window.removeEventListener(BINDING_CHANGED_EVENT, onBindingChanged);
      }, [liveSessionId, load]);

      useEffect(() => {
        if (!graphFitKey) return undefined;
        const host = rootRef.current;
        if (!host) return undefined;
        const fit = () => {
          const vp = host.querySelector?.('[data-graph-viewport]');
          if (!vp) return;
          const rect = vp.getBoundingClientRect();
          const w = Number(vp.dataset.layoutWidth || 0);
          const h = Number(vp.dataset.layoutHeight || 0);
          if (!rect.width || !rect.height || !w || !h) return;
          // Data polling must not overwrite a manual pan/zoom. Only a new
          // topology or an actual viewport resize gets a fresh auto-fit.
          const fitKey = `${graphFitKey}::${Math.round(rect.width)}x${Math.round(rect.height)}`;
          if (fittedRef.current === fitKey) return;
          const fitted = savedGraphView(graphFitKey) || fitGraphView({ width: w, height: h }, rect.width, rect.height);
          fittedRef.current = fitKey;
          setUi((prev) => ({ ...prev, view: { zoom: fitted.zoom, x: fitted.x, y: fitted.y, showAllDependencies:fitted.showAllDependencies, manualOrder:fitted.manualOrder } }));
        };
        return bindGraphResize(host, fit);
      }, [graphFitKey]);

      useEffect(() => {
        if (!busyRef.current && uiRef.current.dialog?.loading && data?.planning?.status !== 'generating')
          setUi(prev => ({...prev,dialog:data?.autoPlan ? {type:'auto-plan',loading:false} : null}));
      }, [data?.planning?.status]);

      useEffect(() => {
        const onKey = (event) => {
          if (event.key !== 'Escape') return;
          const current = uiRef.current;
          if (current.dialog) setUi((prev) => ({ ...prev, dialog: null }));
          else if (current.drawerId) setUi((prev) => ({ ...prev, drawerId: null }));
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, []);

      useEffect(() => {
        const pending = window.__arPendingBranch;
        if (!pending || !data) return;
        if (!(data.branches || []).some((branch) => branch.id === pending)) return;
        delete window.__arPendingBranch;
        setUi((prev) => ({ ...prev, drawerId: pending, drawerTab: 'flow', dialog: null }));
      }, [data]);

      useEffect(()=>{
        function receive(){
          const p=LIVE.pendingFile;
          if(!p||!data||p.sessionId!==liveSessionId)return;
          if(data.root!==p.root){
            if(viewRootRef.current===p.root)return;
            stateGateRef.current.invalidate(); viewRootRef.current=p.root;
            setData(null);setUi({...BROWSE_UI_RESET});
            void load(true).catch(e=>{LIVE.pendingFile=null;setOffline(e.message)});
            return;
          }
          LIVE.pendingFile=null;
          if(data.projectId===p.projectId)setUi(prev=>({...prev,page:'files',drawerId:null,dialog:null,initial:p}));
        }
        receive();window.addEventListener('ar-open-file',receive);
        return ()=>window.removeEventListener('ar-open-file',receive);
      },[data,liveSessionId,load]);
      const openBranch = useCallback((branchId, tab = 'overview') => {
        setUi((prev) => ({ ...prev, drawerId: branchId, drawerTab: tab, dialog: null }));
      }, []);
      const closeDialog = useCallback(() => setUi((prev) => ({ ...prev, dialog: null })), []);

      // Every roadmap action explicitly names the project currently being
      // viewed. A different conversation binding triggers a fresh user
      // confirmation; a confirmed write still does not rebind the dialogue.
      const rpc = useCallback(async (action, input = {}, options = {}) => {
        const root = options.root || viewRootRef.current || data?.root || null;
        if (!options.root && data?.root && data.root !== root) throw new Error('项目切换中，请稍后重试');
        const payload = root ? { ...(data?.root === root ? {projectId:data.projectId} : {}), ...input, projectRoot: root } : { ...input };
        try {
          const result = await rootRpc(action, payload);
          if (!options.root && root !== viewRootRef.current) throw new Error('已切换项目，请查看原项目操作结果');
          return result;
        } catch (error) {
          if (error?.code !== 'CROSS_PROJECT_CONFIRMATION' || !root) throw error;
          if (EXPLICIT_ASSOCIATION_ACTIONS.has(action) || options.skipCrossConfirmation === true) throw error;
          const bound = error.details?.bound || '另一项目';
          const approved = window.confirm(
            `当前对话仍关联「${basename(bound)}」，你正在浏览并操作「${basename(root)}」。\n\n`
            + `继续只会写入当前浏览项目「${basename(root)}」，不会修改对话绑定或任何项目的主对话。\n\n是否继续？`,
          );
          if (!approved) {
            const cancelled = new Error(`已取消对「${basename(root)}」的操作，没有写入任何项目。`);
            cancelled.code = 'CROSS_PROJECT_CANCELLED';
            throw cancelled;
          }
          const result = await rootRpc(action, payload, { confirmCrossProject: true });
          if (!options.root && root !== viewRootRef.current) throw new Error('已切换项目');
          return result;
        }
      }, [data?.root,data?.projectId]);

      const act = useCallback(async (work) => {
        if (busyRef.current) return;
        busyRef.current = true;
        try { await work(); }
        catch (error) {
          if (error?.code === 'CROSS_PROJECT_CANCELLED') notify('warn', error.message);
          else notify('error', error?.message || String(error));
        }
        finally { busyRef.current = false; }
      }, [notify]);

      const handleClick = useCallback((event) => {
        const target = event.target?.closest?.('[data-action]');
        if (!target) return;
        const action = target.dataset.action;
        const branchId = target.dataset.branch;
        const nodeId = target.dataset.node;
        // Native <details> keeps its open state across React's light DOM updates.
        // Close the action menus as soon as one of their controls is chosen.
        rootRef.current?.querySelectorAll('.ar-more-menu[open], .ar-manual-menu[open]').forEach((el) => { el.open = false; });
        const current = uiRef.current;
        const currentBranch = data?.branches?.find((branch) => branch.id === (branchId || current.drawerId));
        const currentNode = currentBranch?.nodes?.find((node) => node.id === nodeId);
        const evidenceBinding = { branchId, nodeId, runId: currentNode?.run?.runId,
          sha: currentBranch?.local?.headSha, fingerprint: currentBranch?.local?.fingerprint, projectId: data?.projectId };

        switch (action) {
          case 'change-open':
          case 'change-history': setUi(prev=>({...prev,dialog:{type:action}})); break;
          case 'change-cancel':
          case 'change-confirm':
          case 'undo-preview': {
            const kind=action==='undo-preview'?'undoPreview':action==='change-cancel'?'cancel':data.changes.draft.kind==='undo'?'undo':'confirm';
            if (kind==='confirm' && !confirmScopePrefixes(data.root, data.changes.draft.rows.flatMap(r=>r.node.scope))) break;
            const input={...changeInput(data,kind),batchId:target.dataset.batch,acceptImpact:kind==='confirm',confirmScopePrefix:kind==='confirm'};
            void act(async()=>{
              try {
                await rpc('changePlan',input);
                const updated=await load();
                if (updated?.root===data.root && kind==='undoPreview') setUi(prev=>({...prev,dialog:{type:'change-open'}}));
                else closeDialog();
                notify('success',({undo:'已撤销该批次',cancel:'已取消草稿',confirm:'已保存变更，未启动开发',undoPreview:'请核对撤销范围'})[kind]);
              } catch(error) { closeDialog(); await load(); throw error; }
            });
            break;
          }
          case 'copy-prompt':
            void act(async () => {
              const text = target.closest('.ar-chat-prompt')?.querySelector('.ar-chat-prompt-text')?.textContent ?? '';
              if (!text) return;
              await navigator.clipboard.writeText(text);
              notify('success', '已复制完整 Prompt');
            });
            break;
          case 'refresh':
            void act(async () => { await load(); notify('success', '路线图已刷新'); });
            break;
          case 'show-plan': setUi((prev) => ({ ...prev, dialog: { type: 'plan' } })); break;
          case 'edit-goal': setUi((prev) => ({ ...prev, dialog: { type: 'goal' } })); break;
          case 'preview-detail':
          case 'historical-plan':
            setUi(prev=>({...prev,dialog:{type:action,branchId}}));
            break;
          case 'discard-plan': {
            const plan = data.autoPlan || data.planning.historical;
            if (window.confirm('取消这份草稿？已有正式路线图不会改变。')) void act(async()=>{
              await rpc('cancelAutoPlan',{planId:plan.id});
              closeDialog();
              await load();
            });
            break;
          }
          case 'start-ready': {
            const ready = startable(data);
            if (ready.length && window.confirm('立即启动开发？首批分支：' + ready.map(b=>b.gitBranch).join('、'))) void act(async()=>{
              const root = data.root;
              for (const b of ready) {
                if (viewRootRef.current !== root) break;
                await rpc('dispatchNode',{branchId:b.id,nodeId:b.nodes[0].id},{root});
              }
              await load();
            });
            break;
          }
          case 'auto-plan-replan':
            if (!uiRef.current.dialog || window.confirm('将基于已保存的草稿调整，放弃未提交的表单修改？'))
              setUi(prev=>({...prev,dialog:{type:'adjust-plan'}}));
            break;
          case 'auto-plan-start': {
            void act(async () => {
              closeDialog();
              await rpc('generateAutoPlan', {});
              await load();
            });
            break;
          }
          case 'auto-plan-progress': setUi(prev => ({...prev,dialog:{type:'auto-plan',loading:true}})); break;
          case 'cancel-running-plan': {
            if (!data?.planning?.id) break;
            void rpc('cancelAutoPlan', {planId:data.planning.id}).then(() => load()).catch(error => notify('error',error.message));
            break;
          }
          case 'auto-plan-open': setUi((prev) => ({ ...prev, autoPlanHidden: [], dialog: { type: 'auto-plan', loading: false } })); break;
          case 'auto-plan-remove': {
            const card = target.closest('[data-plan-module]');
            const form = target.closest('form');
            if (!card || !form) break;
            if (form.querySelectorAll('[data-plan-module]').length <= 1) { notify('warn', '至少保留一个模块，才能形成可执行路线图。'); break; }
            const index = Number(card.dataset.index);
            setUi((prev) => ({ ...prev, autoPlanHidden: [...(prev.autoPlanHidden || []), index] }));
            break;
          }
          case 'cancel-auto-plan': setUi((prev) => ({ ...prev, autoPlanHidden: [], dialog: null })); break;
          case 'new-branch': setUi((prev) => ({ ...prev, dialog: { type: 'branch', mode: 'create' } })); break;
          case 'fork-branch': setUi((prev) => ({ ...prev, dialog: { type: 'branch', mode: 'fork', parentId: branchId } })); break;
          case 'edit-branch': setUi((prev) => ({ ...prev, dialog: { type: 'branch', mode: 'edit', branchId } })); break;
          case 'add-node': setUi((prev) => ({ ...prev, dialog: { type: 'node', branchId } })); break;
          case 'preview-scope-repair':
            void act(async () => {
              const preview = await rpc('getScopeRepairPreview', { branchId, nodeId });
              setUi((prev) => ({ ...prev, dialog: { type: 'scope-repair', branchId, nodeId, preview } }));
            });
            break;
          case 'vg-files': case 'vg-page': setUi(prev=>({...prev,drawerId:null,dialog:null,page:target.dataset.page||'files',initial:{branchId:branchId||null}}));break;
          case 'open-branch': openBranch(branchId, 'overview'); break;
          case 'issue-open-branch': openBranch(branchId, 'overview'); break;
          case 'close-drawer': setUi((prev) => ({ ...prev, drawerId: null })); break;
          case 'drawer-tab': setUi((prev) => ({ ...prev, drawerTab: target.dataset.tab || 'overview' })); break;
          case 'close-dialog': closeDialog(); break;
          case 'show-issues': setUi((prev) => ({ ...prev, dialog: { type: 'issues' } })); break;
          case 'new-project': setUi((prev) => ({ ...prev, dialog: { type: 'project-init' } })); break;
          case 'rename-project': {
            const row = (data?.projects || []).find((item) => item.root === data?.root);
            setUi((prev) => ({ ...prev, dialog: { type: 'rename-project', name: row?.name || data?.name || basename(data?.root || '') } }));
            break;
          }
          case 'choose-project-folder':
            void act(async () => {
              const picked = await rpc('chooseProjectDirectory', {});
              if (!picked?.path) return;
              const form = target.closest('form');
              const input = form?.querySelector('[name="customRoot"]');
              if (input) input.value = picked.path;
              const name = form?.querySelector('[name="name"]');
              if (name && !String(name.value || '').trim()) name.value = basename(picked.path);
              const workspace = form?.querySelector('[name="workspaceRoot"]');
              if (workspace) workspace.value = '';
            });
            break;
          case 'open-project-folder':
            void act(async () => {
              const folder = target.dataset.path || data?.root || '';
              try {
                await rpc('openProjectFolder', { target: folder });
                notify('success', `已打开本地目录：${folder}`);
              } catch (error) {
                const message = error?.message || String(error);
                notify('error', `打不开资源管理器：${message}。可在弹窗中复制路径手工打开。`);
                setUi((prev) => ({ ...prev, dialog: { type: 'folder-error', path: folder, message } }));
              }
            });
            break;
          case 'list-branch-changes':
            void act(async () => {
              const changes = await rpc('listBranchChanges', { branchId });
              setUi((prev) => ({ ...prev, dialog: { type: 'changes', branchId, ...changes } }));
            });
            break;
          case 'init-project':
            void act(async () => {
              await rpc('initializeProject', { projectRoot: data?.root });
              await load();
              setUi((prev) => ({ ...prev, dialog: { type: 'goal' } }));
              notify('success', '路线图已初始化：请填写总目标，然后开始第一条分支。');
            });
            break;
          case 'new-version': setUi((prev) => ({ ...prev, dialog: { type: 'version' } })); break;
          case 'new-module': setUi((prev) => ({ ...prev, dialog: { type: 'module' } })); break;
          case 'edit-module': setUi((prev) => ({ ...prev, dialog: { type: 'module', moduleId: target.dataset.module } })); break;
          case 'select-version':
            void act(async () => {
              await rpc('selectVersion', { versionId: target.dataset.version });
              await load();
              setUi((prev) => ({ ...prev, drawerId: null, dialog: null, view: { zoom: 1, x: 0, y: 0 } }));
            });
            break;
          case 'toggle-outline':
            setUi((prev) => ({ ...prev, outlineOpen: !prev.outlineOpen }));
            break;
          case 'outline-jump': {
            const moduleId = target.dataset.module;
            const linked = data?.branches?.find((branch) => branch.id === branchId);
            if (!linked) { setUi((prev) => ({ ...prev, dialog: { type: 'module', moduleId } })); break; }
            const vp = rootRef.current?.querySelector('[data-graph-viewport]');
            const cardEl = rootRef.current ? Array.from(rootRef.current.querySelectorAll('[data-branch-card]')).find((el) => el.dataset.branchCard === branchId) : null;
            let nextView = current.view;
            if (vp && cardEl) {
              const zoom = 1;
              const visibleWidth = Math.max(300, vp.clientWidth - 735);
              const targetX = clamp(visibleWidth / 2, 150, vp.clientWidth / 2);
              const targetY = clamp(vp.clientHeight * 0.45, 140, vp.clientHeight / 2);
              nextView = { zoom, x: targetX - (cardEl.offsetLeft + cardEl.offsetWidth / 2) * zoom, y: targetY - (cardEl.offsetTop + cardEl.offsetHeight / 2) * zoom };
            }
            setUi((prev) => ({ ...prev, drawerId: branchId, drawerTab: 'overview', dialog: null, outlineOpen: true, view: nextView }));
            break;
          }
          case 'return-main-session': {
            const sid = target.dataset.session;
            try {
              if (sid && BRIDGE.uiWorkspace?.openSession) BRIDGE.uiWorkspace.openSession(sid);
              else notify('error', '当前 DSH 页面不支持直接跳转，请从左侧会话列表打开关联主对话。');
            } catch (error) { notify('error', error?.message || String(error)); }
            break;
          }
          case 'layout-edit': setUi(prev=>({...prev,view:{...prev.view,editLayout:!prev.view.editLayout}})); break;
          case 'layout-reset': {
            const view = {...uiRef.current.view,manualOrder:undefined};
            savedGraphView(graphFitKey,view); setUi(prev=>({...prev,view})); break;
          }
          case 'layout-move-up': case 'layout-move-down': {
            const cards = [...rootRef.current.querySelectorAll('[data-branch-card]')].sort((a,b)=>Number(a.dataset.layoutLayer)-Number(b.dataset.layoutLayer) || a.offsetTop-b.offsetTop);
            const i = cards.findIndex(card=>card.dataset.branchCard===branchId);
            const j = i+(action==='layout-move-up'?-1:1);
            if (i<0 || !cards[j] || cards[i].dataset.layoutLayer!==cards[j].dataset.layoutLayer) break;
            [cards[i],cards[j]]=[cards[j],cards[i]];
            const view = {...uiRef.current.view,manualOrder:cards.map(card=>card.dataset.branchCard)};
            savedGraphView(graphFitKey,view);setUi(prev=>({...prev,view}));break;
          }
          case 'toggle-dependencies': {
            const view = {...uiRef.current.view,showAllDependencies:!uiRef.current.view.showAllDependencies};
            savedGraphView(graphFitKey,view); setUi(prev => ({...prev,view})); break;
          }
          case 'zoom-in': case 'zoom-out': {
            const view = {...uiRef.current.view,zoom:clamp(uiRef.current.view.zoom * (action === 'zoom-in' ? 1.18 : 1/1.18),0.25,2.4)};
            savedGraphView(graphFitKey,view); setUi(prev => ({...prev,view})); break;
          }
          case 'fit-graph': {
            const vp = document.querySelector('[data-graph-viewport]');
            const w = Number(vp?.dataset.layoutWidth || 1120), h = Number(vp?.dataset.layoutHeight || 420);
            const rect = vp?.getBoundingClientRect();
            const fitted = rect ? fitGraphView({ width: w, height: h }, rect.width, rect.height) : { zoom: 1, x: 0, y: 0 };
            const view = {...uiRef.current.view,zoom:fitted.zoom,x:fitted.x,y:fitted.y};
            savedGraphView(graphFitKey,view); setUi(prev => ({...prev,view}));
            break;
          }
          case 'reset-context':
            if (!window.confirm('重置上下文会先自动打 WIP 存档，再切换新的 activeSessionId。旧对话记录不会删除。继续吗？')) break;
            void act(async () => {
              const reset = await rpc('resetContext', { branchId });
              await load();
              setUi((prev) => ({ ...prev, drawerId: branchId, drawerTab: 'flow' }));
              notify(reset.archiveDeferred ? 'warn' : 'success', `上下文已重置，带入 ${reset.changedFiles?.length || 0} 个改动文件，新会话已就绪。${reset.archiveDeferred || ''}`);
            });
            break;
          case 'send-message': {
            const box = document.querySelector('[data-composer]');
            const text = String(box?.value || '').trim();
            if (!text) { notify('warn', '先写下要发给这条分支的消息。'); break; }
            void act(async () => {
              const sent = await rpc('postBranchMessage', { branchId, text, source: 'drawer' });
              if (box) box.value = '';
              await load();
              notify('success', sent.delivered ? (sent.delivery === 'live' ? '已送达同一个活跃 Session，并同步给主对话。' : '已带入下一轮执行，并同步给主对话。') : '消息已排队，将在下次派发时带入。');
            });
            break;
          }
          case 'copy-text':
            void copyText(target.dataset.copy || '').then((ok) => notify(ok ? 'success' : 'error', ok ? '已复制到剪贴板，回到主对话粘贴发送即可。' : '复制失败，请手动选择示例文字。'));
            break;
          case 'continue-work':
          case 'fix-tests':
            void act(async () => {
              const repair = action === 'fix-tests';
              if (!window.confirm(repair ? '将当前失败摘要交给分支 Agent 修复。会使用模型额度，修复后请重新运行测试。' :
                '保留现有工作区和未提交改动，继续执行本节点。会使用模型额度。')) return;
              const note = repair ? '请检查当前分支测试失败原因，修复后重新验证并汇报。失败摘要：' +
                String(currentBranch?.evidence?.test?.summary || '见本地测试').slice(0, 300)
                : '先核对当前代码和上轮执行现场，保留未提交改动，仅继续未完成部分。';
              await rpc('dispatchNode', { ...evidenceBinding, note, resume: true });
              await load();
              notify('success', repair ? '已派发修复，完成后请重新测试。' : '已继续开发，现有工作区和历史记录保留。');
            });
            break;
          case 'dispatch-node':
            void act(async () => {
              await rpc('dispatchNode', { branchId, nodeId });
              await load();
              notify('success', `已派发「${currentNode?.title || nodeId}」的执行 Agent。它会在该分支独立 worktree 中工作。`);
            });
            break;
          case 'audit-node':
            void act(async () => {
              const result = await rpc('auditNode', { branchId, nodeId });
              await load();
              if (result.audit?.status === 'warning') notify('warn', `审计发现 ${result.audit.anomalies.length} 处偏离；未生成正式 commit。${result.retry ? '已按策略发起自动重试。' : ''}`);
              else notify('success', '审计通过：改动路径落在当前节点边界内。');
            });
            break;
          case 'run-local-tests':
            void act(async () => {
              if (!window.confirm('仅对可信项目运行。将执行该分支的 Node 内置测试文件，限时 30 秒。限制文件读取并禁用写入和子进程，但无法隔离恶意代码或网络访问。继续吗？')) return;
              notify('warn', '正在运行本机测试，请稍候…');
              const result = await rpc('runLocalTests', { ...evidenceBinding, confirm: true });
              await load();
              notify(result.acceptance?.testStatus === 'passed' ? 'success' : 'warn',
                [result.acceptance?.testLabel, result.evidence?.test?.summary].filter(Boolean).join(' · '));
            });
            break;
          case 'record-test-pass':
          case 'record-test-fail':
            void act(async () => {
              const exitCode = action === 'record-test-pass' ? 0 : 1;
              const result = await rpc('recordTestEvidence', { ...evidenceBinding, exitCode, command: '人工记录本地验证' });
              await load();
              const next = result?.acceptance;
              notify(exitCode === 0 ? 'success' : 'warn', `${next?.testLabel || '已人工记录'} · ${next?.label || '请核对'}。`);
            });
            break;
          case 'refresh-branch-summary':
            void act(async () => {
              const result = await rpc('refreshBranchSummary', { branchId });
              await load();
              notify('success', `已按需刷新 AI 人话摘要（${result.reporter?.model || '宿主默认模型'}），进度与验收状态仍以本地事实为准。`);
            });
            break;
          case 'review-approve':
            void act(async () => {
              const result = await rpc('auditNode', { branchId, nodeId });
              await load();
              if (result.audit?.status === 'clean') {
                setUi((prev) => ({ ...prev, dialog: { type: 'approve', branchId, nodeId, binding: evidenceBinding, force: false } }));
              } else {
                notify('warn', result.retry
                  ? '审查发现偏离，已按 auto_retry 策略自动重试；请等待新结果。'
                  : `审查未通过，未生成正式 commit：${result.audit?.anomalies?.map((item) => item.reason).join('；') || '存在异常'}`);
              }
            });
            break;
          case 'force-approve': setUi((prev) => ({ ...prev, dialog: { type: 'approve', branchId, nodeId, binding: evidenceBinding, force: true } })); break;
          case 'cold-restart': setUi((prev) => ({ ...prev, dialog: { type: 'cold', branchId, nodeId } })); break;
          case 'open-next-stage': {
            const stage = currentBranch?.nextStage;
            if (!stage) { notify('warn', '当前没有待确认的下一阶段提议。'); break; }
            setUi((prev) => ({ ...prev, dialog: { type: 'next-stage', branchId, stageId: stage.id } }));
            break;
          }
          case 'preview-merge':
            void act(async () => {
              const result = await rpc('previewMerge', { branchId });
              await load();
              setUi((prev) => ({ ...prev, drawerTab: 'merge' }));
              if (result.status === 'ready') notify('success', '合并预览已生成并可确认。');
              else if (result.status === 'conflict') notify('warn', `检测到 ${result.files?.length || 0} 个冲突文件，已生成摘要与建议，不会自动合并。`);
              else notify('warn', '当前存在合并前置条件，请查看推荐处理方式。');
            });
            break;
          case 'confirm-merge':
            setUi((prev) => ({ ...prev, dialog: { type: 'merge', branchId, requestId: currentBranch?.merge?.id || '' } }));
            break;
          case 'set-audit-mode':
            void act(async () => {
              const mode = target.dataset.mode;
              if (current.data?.audit?.mode === mode) return;
              const next = await rpc('setAuditPolicy', { mode });
              await load();
              notify('success', mode === 'auto_retry' ? `已切换到自动重试，上限 ${next.maxRetries} 次。` : '已切换到仅提醒：异常只标红点，不自动重试。');
            });
            break;
          case 'audit-step':
            void act(async () => {
              const step = Number(target.dataset.step);
              const maxRetries = clamp(Number(data?.audit?.maxRetries ?? 3) + step, 0, 10);
              await rpc('setAuditPolicy', { maxRetries });
              await load();
            });
            break;
          case 'view-diff':
            void act(async () => {
              const result = await rpc('getDiff', { branchId, nodeId });
              const foundBranch = data?.branches?.find((branch) => branch.id === branchId);
              const foundNode = foundBranch?.nodes?.find((node) => node.id === (result.nodeId || nodeId));
              setUi((prev) => ({ ...prev, dialog: { type: 'diff', branchId, nodeId: result.nodeId || nodeId, title: `Diff · ${foundNode?.title || '节点改动'}`, diff: result.diff, truncated: result.truncated } }));
            });
            break;
          case 'dismiss-toast': setToast(null); break;
          default: break;
        }
      }, [act, closeDialog, data, load, notify, openBranch, graphFitKey]);

      const handleSubmit = useCallback((event) => {
        const form = event.target;
        if (!form?.dataset?.form) return;
        event.preventDefault();
        const kind = form.dataset.form;
        const values = Object.fromEntries(new FormData(form).entries());
        const dialog = uiRef.current.dialog || {};
        switch (kind) {
          case 'project-init': {
            const root = String(values.customRoot || values.workspaceRoot || '').trim();
            if (!root) { notify('warn', '请选择一个未初始化工作区，或填写另一个目录的绝对路径。'); break; }
            void act(async () => {
              const title = String(values.name || '').trim() || basename(root);
              // The typed/picked directory can differ from the currently
              // visible project, so initialize targets that explicit root.
              await rpc('initializeProject', { title, name: title }, { root });
              stateGateRef.current.invalidate();
              viewRootRef.current = root;
              rememberBrowseRoot(root);
              fittedRef.current = '';
              delete window.__arPendingBranch;
              setData(null); setOffline(''); setToast(null);
              setUi((prev) => ({ ...prev, ...BROWSE_UI_RESET, view: { ...BROWSE_UI_RESET.view }, autoPlanHidden: [] }));
              try {
                const next = await load(true);
                if (!next) throw new Error('新项目已初始化，但读取路线图失败，请重新选择该项目。');
              } catch (error) {
                if (mountedRef.current && viewRootRef.current === root) setOffline(error?.message || String(error));
                throw error;
              }
              notify('success', `已创建并打开项目：${title}；未修改当前对话绑定或项目主对话`);
            });
            break;
          }
          case 'rename-project':
            void act(async () => {
              const saved = await rpc('renameProject', { name: String(values.name || '').trim() });
              await load();
              closeDialog();
              notify('success', `项目已重命名：${saved.name || values.name}`);
            });
            break;
          case 'bind-existing': {
            const targetSessionId = String(values.targetSession || '').trim();
            if (!targetSessionId) break;
            void act(async () => {
              await rpc('bindConversation', { targetSessionId, projectRoot: data?.root, title: sessionLabel(targetSessionId, '') || basename(data?.root) });
              announceBindingChanged(targetSessionId);
              await load();
              closeDialog();
              notify('success', `已把「${clipText(sessionLabel(targetSessionId, ''), 24)}」关联到这个项目。`);
            });
            break;
          }
          case 'auto-plan-start':
            setUi((prev) => ({ ...prev, autoPlanHidden: [], dialog: { type: 'auto-plan', loading: true } }));
            void act(async () => {
              try {
                await rpc('generateAutoPlan', { title: String(values.title || ''), objective: String(values.objective || '') });
                await load();
                setUi((prev) => ({ ...prev, autoPlanHidden: [], dialog: { type: 'auto-plan', loading: false } }));
              } catch (error) {
                setUi((prev) => ({ ...prev, dialog: null }));
                throw error;
              }
            });
            break;
          case 'adjust-plan':
            if (!String(values.instruction || '').trim()) break;
            void act(async()=>{
              await rpc('generateAutoPlan',{planId:form.dataset.id,instruction:values.instruction});
              closeDialog();
              await load();
            });
            break;
          case 'auto-plan-confirm':
            void act(async () => {
              const modules = Array.from(form.querySelectorAll('[data-plan-module]')).map((card) => {
                const field = (name) => card.querySelector(`[data-field="${name}"]`)?.value || '';
                return {
                  problem:data.autoPlan.modules[Number(card.dataset.index)].problem, name: field('name'), contract: field('contract'), summary: field('summary'), plan: field('plan'),
                  branchName: field('branchName'),
                  moduleName: field('moduleName'), role: field('role'), rationale: field('rationale'),
                  dependsOn: field('dependsOn').split(',').map((v) => v.trim()).filter(Boolean),
                  firstNode: { title: field('nodeTitle'), goal: field('nodeGoal'), scope: field('nodeScope').split(/\r?\n|[,，;；]+/).map((value) => value.trim()).filter(Boolean) },
                };
              });
              if (!confirmScopePrefixes(data.root, modules.flatMap(m=>m.firstNode.scope))) return;
              if (values.dispatch === '1' && !window.confirm('将启动以下开发分支：' + modules.filter(m=>!m.dependsOn.length).map(m=>m.branchName).join('、'))) return;
              const result = await rpc('confirmAutoPlan', { planId: form.dataset.planId || undefined, modules, revision: data.autoPlan.revision, confirmScopePrefix: true, dispatch: values.dispatch === '1' });
              await load();
              closeDialog();
              const branches = result?.result?.branches || [];
              const dispatches = result?.result?.dispatches || [];
              const deferred = dispatches.filter((item) => item.deferred).length;
              const failed = dispatches.filter((item) => !item.ok && !item.deferred).length;
              const started = dispatches.filter((item) => item.ok).length;
              const saved = `已保存 ${branches.length} 条规划分支`;
              if (values.dispatch !== '1') {
                notify('success', `${saved}；尚未创建 Git 分支、worktree 或执行会话。每条分支首次派发时才创建这些资源。`);
              } else {
                notify(failed ? 'warn' : 'success', `${saved}，已派发 ${started} 个可开工的首轮任务${deferred ? `，${deferred} 条等待前置完成` : ''}${failed ? `，${failed} 个派发失败：${dispatches.find((item) => !item.ok && !item.deferred).error}` : ''}。未派发的分支仍只是规划，首次开工时才创建 Git 资源。`);
              }
            });
            break;
          case 'goal':
            void act(async () => {
              const saved = await rpc('setGoal', { confirmEdit:true, expectedUpdatedAt:data.goal?.updatedAt, title: String(values.title || ''), objective: String(values.objective || ''), plan: String(values.plan || '') });
              await load();
              closeDialog();
              notify('success', `总目标已保存：${saved.title}`);
            });
            break;
          case 'version':
            void act(async () => {
              const created = await rpc('createVersion', { label: String(values.label || ''), title: String(values.title || ''), description: String(values.description || '') });
              await load(); closeDialog();
              notify('success', `已开启 ${created.label}，旧版本已归档锁定。`);
            });
            break;
          case 'module':
            void act(async () => {
              const branchIds = Array.from(form.querySelectorAll('input[name="branchIds"]:checked')).map((el) => el.value);
              await rpc('saveModule', { id: form.dataset.id || undefined, name: String(values.name || ''), plan: String(values.plan || ''), branchIds });
              await load(); closeDialog(); notify('success', '开发模块已保存。');
            });
            break;
          case 'branch':
            void act(async () => {
              const mode = form.dataset.mode;
              const payload = { title: String(values.title || ''), goal: String(values.goal || ''), plan: String(values.plan || ''), contract: String(values.contract || ''), summary: String(values.summary || ''), nextTarget: String(values.nextTarget || '') };
              if (mode === 'edit') {
                await rpc('updateBranch', { branchId: form.dataset.branch, ...payload });
                await load(); closeDialog(); notify('success', '分支目标与方案已更新。');
              } else {
                const created = await rpc('createBranch', { ...payload, parentId: dialog.parentId || undefined });
                await load();
                setUi((prev) => ({ ...prev, dialog: null, drawerId: created.id, drawerTab: 'overview' }));
                notify('success', dialog.parentId ? `已从父分支分叉并切换到新 worktree：${created.title}` : `分支已创建：${created.title}`);
              }
            });
            break;
          case 'node':
            void act(async () => {
              const scope = String(values.scope || '').split(/[\r\n,，;；]+/).map(v => v.trim()).filter(Boolean);
              if (!confirmScopePrefixes(data.root, scope)) return;
              await rpc('addNode', { branchId: form.dataset.branch, title: String(values.title || ''), goal: String(values.goal || ''), scope, confirmScopePrefix: true });
              await load(); closeDialog(); notify('success', '节点已添加。可以派发 Agent 了。');
            });
            break;
          case 'scope-repair':
            void act(async () => {
              const repaired = await rpc('repairNodeScope', {
                branchId: form.dataset.branch, nodeId: form.dataset.node, confirm: true, before: dialog.preview?.before, previewToken: dialog.preview?.previewToken,
                scope: String(values.scope || '').split(/\r?\n/).map((value) => value.trim()).filter(Boolean),
              });
              await load(); closeDialog();
              notify(repaired.audit?.status === 'warning' ? 'warn' : 'success', `已确认允许路径（${repaired.scope?.length || 0} 条）。${repaired.audit?.status === 'warning' ? '重新审计仍有异常，请检查完整清单。' : repaired.audit ? '重新审计通过，仍待用户验收。' : '清单已保存。'}`);
            });
            break;
          case 'cold':
            void act(async () => {
              await rpc('coldRestart', { branchId: form.dataset.branch, nodeId: form.dataset.node, note: String(values.note || '') });
              await load(); closeDialog();
              setUi((prev) => ({ ...prev, drawerId: form.dataset.branch, drawerTab: 'flow' }));
              notify('success', '冷重启完成：旧记录和工作树改动保留，新执行会话已启动。WIP 存档情况见对话流。');
            });
            break;
          case 'next-stage':
            void act(async () => {
              const scope = String(values.scope || '').split(/\r?\n/).map(value=>value.trim()).filter(Boolean);
              if (!confirmScopePrefixes(data.root, scope)) return;
              const result = await rpc('continueStage', { branchId: dialog.branchId, stageId: dialog.stageId, confirm: true, scope, confirmScopePrefix: true, note: String(values.note || '') });
              await load(); closeDialog();
              setUi((prev) => ({ ...prev, drawerId: dialog.branchId, drawerTab: 'flow' }));
              if (result?.sessionRotated === false) notify('warn', '下一阶段已启动；当前分支没有可轮换的旧会话，因此沿用活跃会话。');
              else notify('success', '已确认进入下一阶段：新执行会话已启动，旧聊天和阶段汇报完整保留。');
            });
            break;
          case 'approve':
            void act(async () => {
              const result = await rpc('approveNode', { ...dialog.binding, force: dialog.force === true });
              await load(); closeDialog();
              notify('success', `已确认验收 ${result.commit?.shortSha || '（无改动）'}，尚未合并。`);
            });
            break;
          case 'merge':
            void act(async () => {
              const result = await rpc('confirmMerge', { branchId: form.dataset.branch, requestId: form.dataset.request });
              await load();
              setUi((prev) => ({ ...prev, dialog: null, drawerId: form.dataset.branch, drawerTab: 'merge' }));
              const unlocked = result.unlockedBranchIds?.length || 0;
              notify('success', `${result.request?.noChanges ? '已交付，沿用目标提交 ' : '已 Squash 合并：'}${short(result.mergedSha)} → ${result.targetBranch}${unlocked ? `；已解锁 ${unlocked} 条等待分支，可手动开工（不会自动派发）` : ''}`);
            });
            break;
          default: break;
        }
      }, [act, closeDialog, data, load, notify, rpc]);

      const handleChange = useCallback((event) => {
        if (event.target?.matches?.('[data-bound-session-select]')) {
          const sid = event.target.value;
          event.target.value = '';
          if (!sid) return;
          if (sid === '__pick_session__') { setUi((prev) => ({ ...prev, dialog: { type: 'bind-existing' } })); return; }
          if (sid === '__unbind__') {
            void act(async () => {
              await rpc('unbindConversation', {});
              announceBindingChanged(LIVE.sessionId);
              await load();
              notify('success', '已解除当前对话与这个项目的绑定；历史路线图和聊天记录都不会被删除。');
            });
            return;
          }
          if (sid === '__set_main__') {
            void act(async () => {
              await rpc('setController', { sessionId: LIVE.sessionId, projectRoot: data.root, title: sessionLabel(LIVE.sessionId, '项目主对话') });
              announceBindingChanged(LIVE.sessionId);
              await load();
              notify('success', '已将当前对话设为项目主对话。阶段汇报只会发送到这里。');
            });
            return;
          }
          if (sid === '__new_chat__') {
            const row = (data?.projects || []).find((item) => item.root === data?.root);
            if (!row?.workspaceId) { notify('error', '该项目还不是 DSH 工作区；请先在 DSH 中添加对应目录为工作区，再新建主对话。'); return; }
            if (!BRIDGE.uiWorkspace?.connectWorkspace) { notify('error', '当前 DSH 页面不支持直接新建主对话。'); return; }
            void act(async () => {
              const created = await BRIDGE.uiWorkspace.connectWorkspace(row.workspaceId);
              await rpc('bindConversation', { targetSessionId: created, projectRoot: data.root, title: sessionLabel(created, '') || `${basename(data.root)} · 新对话` });
              await load();
              BRIDGE.uiWorkspace.openSession?.(created);
              notify('success', '已为此项目新建并绑定一条主对话。');
            });
            return;
          }
          try {
            if (BRIDGE.uiWorkspace?.openSession) BRIDGE.uiWorkspace.openSession(sid);
            else notify('error', '当前 DSH 页面不支持直接跳转，请从左侧会话列表打开。');
          } catch (error) { notify('error', error?.message || String(error)); }
          return;
        }
        if (event.target?.matches?.('[data-branch-model]')) {
          const branchId = event.target.dataset.branch;
          const branch = (data?.branches || []).find((item) => item.id === branchId);
          if (!branch) return;
          const raw = event.target.value;
          void act(async () => {
            if (raw === 'inherit') await rpc('setBranchModel', { branchId, mode: 'inherit' });
            else {
              const picked = JSON.parse(raw);
              await rpc('setBranchModel', { branchId, mode: 'custom', provider: picked.provider, model: picked.model });
            }
            await load();
            notify('success', '已保存此分支的模型配置；仅影响下一次派发 / 发送，不改写正在运行或历史记录。');
          });
          return;
        }
        if (event.target?.matches?.('[data-branch-effort]')) {
          const branchId = event.target.dataset.branch;
          const branch = (data?.branches || []).find((item) => item.id === branchId);
          const config = branch?.modelConfig;
          if (config?.mode !== 'custom') return;
          const effort = event.target.value;
          void act(async () => {
            await rpc('setBranchModel', { branchId, mode: 'custom', provider: config.provider, model: config.model, reasoningEffort: effort || undefined });
            await load();
            notify('success', '已保存此分支的思考强度；只影响下一次执行。');
          });
          return;
        }
        if (!event.target?.matches?.('[data-project-select]')) return;
        const root = event.target.value;
        if (root === '__init_project__') {
          event.target.value = data?.root || '';
          setUi((prev) => ({ ...prev, dialog: { type: 'project-init' } }));
          return;
        }
        if (!root) return;
        if (root === viewRootRef.current) { event.target.value = root; return; }
        if (busyRef.current) {
          event.target.value = viewRootRef.current || '';
          notify('warn', '当前项目的操作正在完成，请稍候再切换项目。');
          return;
        }
        // Switching the project being viewed is a pure navigation action:
        // never go through selectProject (which persists the session binding),
        // never wait for the busy lock, and invalidate earlier in-flight reads.
        stateGateRef.current.invalidate();
        viewRootRef.current = root;
        rememberBrowseRoot(root);
        fittedRef.current = '';
        delete window.__arPendingBranch;
        setToast(null);
        setData(null); setOffline('');
        setUi((prev) => ({ ...prev, ...BROWSE_UI_RESET, view: { ...BROWSE_UI_RESET.view }, autoPlanHidden: [] }));
        void load(true)
          .then((next) => {
            if (next && mountedRef.current && viewRootRef.current === root) notify('success', `仅切换浏览项目：${basename(root)}（对话绑定未修改）`);
          })
          .catch((error) => {
            if (!mountedRef.current || viewRootRef.current !== root) return;
            setOffline(error?.message || String(error));
            notify('error', `无法打开项目：${error?.message || error}`);
          });
      }, [act, data, load, notify]);

      const onPointerDown = useCallback((event) => {
        if (event.button !== 0) return;
        const vp = event.target?.closest?.('[data-graph-viewport]');
        if (!vp || event.target.closest('button,a,select,input,textarea')) return;
        dragRef.current = { sx: event.clientX, sy: event.clientY, ox: uiRef.current.view.x, oy: uiRef.current.view.y, x: uiRef.current.view.x, y: uiRef.current.view.y, pointerId: event.pointerId };
        try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* best effort */ }
      }, []);
      const onPointerMove = useCallback((event) => {
        const drag = dragRef.current; if (!drag || drag.pointerId !== event.pointerId) return;
        const dx = event.clientX - drag.sx, dy = event.clientY - drag.sy;
        drag.x = drag.ox + dx;
        drag.y = drag.oy + dy;
        const world = rootRef.current?.querySelector('.ar-graph-world');
        if (world) world.style.transform = `translate(${drag.x}px,${drag.y}px) scale(${uiRef.current.view.zoom})`;
      }, []);
      const onPointerUp = useCallback((event) => {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        dragRef.current = null;
        const view = {...uiRef.current.view,x:drag.x,y:drag.y};
        savedGraphView(graphFitKey,view); setUi(prev => ({...prev,view}));
      }, [graphFitKey]);

      useEffect(() => {
        const root = rootRef.current; if (!root) return undefined;
        const onWheel = (event) => {
          const vp = event.target?.closest?.('[data-graph-viewport]'); if (!vp) return;
          event.preventDefault();
          if (dragRef.current) return;
          const rect = vp.getBoundingClientRect();
          const cx = event.clientX - rect.left, cy = event.clientY - rect.top;
          setUi((prev) => {
            const old = prev.view.zoom || 1;
            const zoom = clamp(old * (event.deltaY < 0 ? 1.1 : 0.91), 0.25, 2.4);
            const ratio = zoom / old;
            const view = {...prev.view,zoom,x:cx-(cx-prev.view.x)*ratio,y:cy-(cy-prev.view.y)*ratio};
            savedGraphView(graphFitKey,view);
            return {...prev,view};
          });
        };
        root.addEventListener('wheel', onWheel, { passive: false });
        return () => root.removeEventListener('wheel', onWheel);
      }, [data ? 1 : 0, graphFitKey]);

      useEffect(() => {
        // The selector lives in dangerouslySetInnerHTML. React's synthetic
        // change plugin does not deliver its native change event to our
        // onChange prop, so listen on the React-owned root directly.
        const root = rootRef.current;
        if (!root) return undefined;
        return bindRoadmapDomChange(root, handleChange);
      }, [handleChange]);

      if (!data) return h('div', { ref: rootRef, className: 'ar-root', onClick: handleClick, onKeyDown: undefined, dangerouslySetInnerHTML: { __html: renderOffline(offline) } });

      if(data.initialized && ui.page && ui.page!=='map') {
        const key=JSON.stringify([data.root,data.projectId,liveSessionId,ui.page,ui.initial]);
        const props={key,data,sessionId:liveSessionId,initial:ui.initial||{},commits:ui.page==='commits',healthOnly:ui.page==='health'};
        return h('div',{ref:rootRef,className:'ar-root vg-pages'},
          h('div',{onClick:handleClick,dangerouslySetInnerHTML:{__html:renderTop(data)+pageNav(data,ui)}}),
          !liveSessionId?h('p',null,'请先打开一个 DSH 对话。'):h(['files','commits'].includes(ui.page)?FileBrowser:Insights,props));
      }
      const html = renderApp(data, ui);
      return h(React.Fragment, null,
        h('div', { ref: rootRef, className: 'ar-root', onClick: handleClick, onSubmit: handleSubmit, onPointerDown, onPointerMove, onPointerUp, onPointerCancel: onPointerUp, dangerouslySetInnerHTML: { __html: html } }),
        toast ? h('div', { className: `ar-toast tone-${toast.type}`, role: 'status', 'aria-live': 'polite', onClick: () => setToast(null), title: '点击关闭' },
          h('span', { className: 'ar-toast-mark', 'aria-hidden': 'true' }, toast.type === 'error' ? '!' : toast.type === 'warn' ? '△' : '✓'),
          h('span', { className: 'ar-toast-text' }, toast.text)
        ) : null
      );
    }

    return {
      name: 'ai-roadmap-client',
      inject: ['slots', 'uiConversation'],
      // Pure view helpers are exposed here only for the offline regression
      // suite; the DSH loader ignores extra fields on a client module.
      __test: {
        FileBrowser, STAGE_REPORT_DEFINITION, reportPresentation, StageReportTimelineNode, ReportMedia, renderGraph, RoadmapPanel, ProjectPill,
        renderUnboundRoadmap, renderMergeTab, renderDialog,
        layoutGraph, dependencyEdgeMarkup, topologyEdgeRoute, fitGraphView, bindGraphResize, savedGraphView,
        TOPOLOGY_METRICS: { CARD_W, CARD_H, COL_GAP, ROW_GAP, GRAPH_PAD, HUB_W, HUB_H, HUB_GAP, MILESTONE_W, MILESTONE_GAP, DETOUR_LANE_STEP },
        BROWSE_UI_RESET, createRoadmapStateGate, bindRoadmapDomChange, roadmapStatePath, readStoredBrowseRoot, rememberBrowseRoot,
      },
      apply(ctx) {
        ensureStyles();
        try { BRIDGE.sessions = ctx.get('sessions'); } catch { /* optional DSH service */ }
        try { BRIDGE.uiWorkspace = ctx.get('uiWorkspace'); } catch { /* optional DSH service */ }
        // Project durable ignorable plugin records into the native
        // conversation timeline. No assistant/user message is created here.
        try {
          const ui = ctx.uiConversation || (typeof ctx.get === 'function' ? ctx.get('uiConversation') : null);
          ui?.events?.register?.(STAGE_REPORT_DEFINITION);
        } catch { /* older host: keep the durable report available in the roadmap */ }
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: PANEL_ID, order: 26, label: () => 'AI 路线图',
        }, SidebarIcon));
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock', id: 'ai-roadmap-project', order: 12,
        }, ProjectPill));
        try {
          ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
            name: 'conversation.chat.node', key: STAGE_REPORT_KIND,
          }, StageReportTimelineNode));
        } catch { /* the event definition still stays inert on hosts without this slot */ }
        ctx.slots.register({ name: 'main', key: PANEL_ID, inject: () => ({}) }, RoadmapPanel);
      },
    };
  },
});
