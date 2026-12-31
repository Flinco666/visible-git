import { isVisiblePath, redactSecrets } from './project-files.js';
import { RoadmapError } from './errors.js';

const date = x => Date.parse(x);
const finite = Number.isFinite;
const elapsed = (a,b) => finite(a) && finite(b) && b>=a ? b-a : null;
const sum = xs => xs.length && xs.every(finite) ? xs.reduce((a,b)=>a+b,0) : null;

export function metrics(state) {
  const now=date(state.now);
  const edges=[];
  const branches=state.branches.map(b=>{
    const events=state.sessions[b.id]?.events || [];
    const runs=new Map();
    for(const e of events) {
      if(!e.runId) continue;
      const r=runs.get(e.runId) || {id:e.runId,node:e.nodeId};
      if(e.type==='run_started') r.start=date(e.at);
      if(['run_finished','run_failed','run_aborted','run_interrupted'].includes(e.type)) {
        r.end=date(e.at); r.type=e.type;
      }
      if(e.type==='run_usage') r.usage=e.meta;
      runs.set(e.runId,r);
    }
    const ordered=[...runs.values()].filter(r=>finite(r.start)).sort((a,b)=>a.start-b.start);
    const stages=ordered.map((r,i)=>{
      const node=b.nodes.find(n=>n.id===r.node);
      const live=node?.run?.runId===r.id && node.run.status==='running';
      const end=live ? now : r.end;
      const ms=r.type==='run_interrupted'?null:elapsed(r.start,end);
      if(ms>0) edges.push([r.start,1],[end,-1]);
      const approval=events.find(e=>e.type==='approved'&&e.nodeId===r.node&&date(e.at)>=end);
      const stop=Math.min(ordered[i+1]?.start??now,approval?date(approval.at):now);
      const wait=elapsed(end,stop);
      const usage=r.usage?.estimated===false?r.usage:null;
      return {nodeId:r.node,node:node?.title || r.node,runId:r.id,ms,reviewMs:r.type==='run_finished'?wait:null,
        pausedMs:['run_failed','run_aborted','run_interrupted'].includes(r.type)?wait:null,
        status:r.type || (live?'running':'unknown'),tokens:usage?.total??null,input:usage?.aggregateInputTokens??null,
        output:usage?.outputTokens??null,cacheRead:usage?.cacheReadTokens??null,cacheWrite:usage?.cacheWriteTokens??null};
    });
    return {id:b.id,title:b.title,ms:sum(stages.map(x=>x.ms)),stages,
      done:b.nodes.filter(n=>n.status==='done').length,total:b.nodes.length,
      retries:stages.length-new Set(stages.map(x=>x.nodeId)).size};
  });
  let maxParallel=0,active=0;
  for(const [,delta] of edges.sort((a,b)=>a[0]-b[0]||a[1]-b[1])) maxParallel=Math.max(maxParallel,active+=delta);
  const stages=branches.flatMap(b=>b.stages);
  const stats={projectId:state.projectId,start:state.goal?.createdAt,elapsedMs:elapsed(date(state.goal?.createdAt),now),
    maxParallel:maxParallel||null,branches};
  for(const k of ['ms','tokens','input','output','cacheRead','cacheWrite','reviewMs','pausedMs'])
    stats[k]=sum(stages.map(s=>s[k]).filter(v=>!['reviewMs','pausedMs'].includes(k)||v!=null));
  return stats;
}

function clean(value,paths) {
  let s=redactSecrets(value).replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi,'[邮箱]');
  // Consume only the web scheme so the "s:/" in https:// isn't a drive.
  // Continue checking the rest of this line for actual local paths.
  if (!paths) s = s.replace(/(https?:\/\/)|(?:file:\/\/|[a-z]:[\\/]|\\\\|(?:^|\s)\/(?:home|Users|tmp|var|mnt)\/)[^\r\n]*/gim,
    (_, scheme) => scheme || '[本地路径]');
  return s;
}
const escape=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
function recentEvents(events, types, limit, chars) {
  const matches = events.filter(e => types.includes(e.type));
  return {
    truncated: matches.length > limit || matches.some(e => e.text?.length > chars),
    items: matches.slice(-limit).map(e => ({ at: e.at, title: e.title, detail: e.text?.slice(0, chars) })),
  };
}

export async function exportReport(service,input,sessionId) {
  const {format,include={}}=input;
  if(!['json','html','md'].includes(format)||!include||typeof include!=='object') throw new RoadmapError('BAD_REQUEST','请选择有效的报告格式');
  const s=await service.getState();
  if(s.projectId!==input.projectId || s.controller?.sessionId!==sessionId || input.projectRoot!==s.root) throw new RoadmapError('CONFLICT','请在项目主对话重新导出');
  const report={title:s.goal?.title,projectId:s.projectId,objective:s.goal?.objective,at:s.now,
    root:include.paths===true?s.root:undefined,metrics:metrics(s),branches:[],notes:[]};
  let budget=4000000;
  for(const b of s.branches) {
    const out={title:b.title,branch:b.gitBranch,dependsOn:b.dependsOnBranchIds,goal:b.goal,
      delivery:b.displaySummary,acceptance:b.acceptance.label,issues:b.acceptance.reasons,
      tests:b.acceptance.testLabel||'未验证',approval:b.evidence?.manual?.at,merged:b.mergedSha,
      testEvidence: b.evidence?.test && {source:b.evidence.test.source,result:b.evidence.test.result,sha:b.evidence.test.sha,
        exitCode:b.evidence.test.exitCode,summary:b.evidence.test.summary,at:b.evidence.test.at},
      approvedTestStatus:b.evidence?.manual?.testStatus,
      tasks:b.nodes.map(n=>({title:n.title,status:n.status,audit:n.audit?.status||'未验证',
        files:n.audit?.files?.filter(f=>isVisiblePath(f.path)).map(f=>({path:f.path,status:f.status}))})),screenshots:[]};
    report.branches.push(out);
    const events = s.sessions[b.id]?.events;
    if (include.logs === true && events) {
      const logs = recentEvents(events, ['test_evidence','run_failed','audit_clean','audit_warning','approved','merged'], 40, 800);
      out.logs = logs.items;
      if (logs.truncated) {
        out.logsTruncated = true;
        report.notes.push('详细日志已截断（' + b.title + '）');
      }
    }
    if (include.chat === true && events) {
      const chat = recentEvents(events, ['user_message','run_finished'], 20, 2000);
      out.conversation = chat.items.map(e => e.detail);
      if (chat.truncated) {
        out.conversationTruncated = true;
        report.notes.push('分支对话已截断（' + b.title + '）');
      }
    }
    if (include.diff === true && b.materialized && b.status !== 'merged') {
      try {
        const { diff, truncated } = await service.getDiff({ branchId: b.id });
        out.diff = diff;
        if (truncated) {
          out.diffTruncated = true;
          report.notes.push('当前节点差异已截断（' + b.title + '）');
        }
      } catch { report.notes.push(b.title + ' 当前节点差异不可用'); }
    }
    if(include.images===true) for(const r of b.stageReports||[]) for(const f of r.media||[]) {
      if(!/^image\/(png|jpeg|webp)$/.test(f.mime)) continue;
      if(!f.size || f.size>budget){report.notes.push('部分图片超出导出限制');continue}
      try {
        const a=await service.getArtifact({projectRoot:s.root,branchId:b.id,nodeId:r.nodeId,runId:r.runId,reportId:r.id,id:f.id},sessionId);
        budget-=f.size; out.screenshots.push('data:'+a.mime+';base64,'+a.content);
      } catch {report.notes.push('部分截图不可用')}
    }
  }
  const safe=JSON.parse(JSON.stringify(report,(_,v)=>typeof v==='string'&&!/^data:image\/(?:png|webp|jpeg);base64,[a-zA-Z0-9+/=]+$/.test(v)?clean(v,include.paths===true):v));
  let content=JSON.stringify(safe,null,2);
  if(format!=='json') {
    const images=safe.branches.flatMap(b=>b.screenshots.splice(0));
    const sections=[['项目验收报告 · '+safe.title,safe.objective],['开发统计（毫秒，空值为未统计）',JSON.stringify(safe.metrics,null,2)],
      ...safe.branches.map(b=>[b.title+' · '+b.acceptance+' · '+b.tests,JSON.stringify(b,null,2)]),['说明',[safe.at,safe.root,...safe.notes].filter(Boolean).join('\n')]];
    content=format==='html'?'<!doctype html><meta charset=utf-8><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'"><style>body{max-width:880px;margin:4em auto;font:16px system-ui;color:#214840}pre{background:#f6f5ef;padding:20px;white-space:pre-wrap;overflow-wrap:anywhere}img{max-width:100%}</style>'+
      sections.map(([t,v])=>'<h2>'+escape(String(t))+'</h2><pre>'+escape(String(v))+'</pre>').join('')+images.map(src=>'<img alt="项目截图" src="'+escape(src)+'">').join(''):
      sections.map(([t,v])=>'## '+escape(t.replace(/[\r\n[\]()]/g,' '))+'\n\n    '+String(v).replace(/\r?\n/g,'\n    ')).join('\n\n')+images.map(src=>'\n\n![项目截图]('+src+')').join('');
  }
  return {projectId:s.projectId,format,content};
}
