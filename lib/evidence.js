import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { RoadmapError } from './errors.js';
import { gitOk, headSha, statusEntries } from './git.js';
import { checkLocalPath } from './project-registry.js';

const digest = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
const conflict = message => new RoadmapError('CONFLICT', message);

export function sensitivePath(file) {
  return /(?:^|[\\/])(?:\.git|\.ai-roadmap|\.dsh(?:-git)?|\.ssh|\.aws|\.env(?:\..*)?|\.npmrc|\.netrc|id_(?:rsa|ed25519|ecdsa)|credentials(?:\..*)?|[^\\/]*\.(?:key|pem|p12|pfx))(?:[\\/]|$)/i.test(file)
    && !/^(?:[^/]+\/)*\.env\.(example|sample|template)$/i.test(file);
}

export function redactTest(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/(?:[A-Za-z]:[\\/]|\\\\|\/(?:Users|home|root|private|tmp|var)\/)[^"'\r\n]*/gi, '[本地路径]')
    .replace(/https?:\/\/[^/\s]*@/gi, '[凭据]@')
    .replace(/(?:authorization|cookie|pass(?:word|wd)?|secret|api[-_]?key|token|bearer|私钥|令牌|密码)[\w-]*["']?\s*(?:[=:]\s*)?.*/gi, '[已隐藏]')
    .replace(/(?:sk-|gh[pousr]_|github_pat_|AKIA|eyJ)\S+|[A-Za-z0-9_=-]{32,}/g, '[已隐藏]').slice(0, 300);
}

export function sanitizeTests(result) {
  for (const item of result?.tests ?? []) {
    item.command = redactTest(item.command);
    item.summary = redactTest(item.summary);
  }
  return result;
}

// Git already knows which files differ from HEAD. Hash only dirty entries,
// including the staged variant when the worktree holds a different version.
export async function workingFingerprint(cwd, sha, entries) {
  if (!sha) throw conflict('无法确定当前 HEAD，请先检查工作目录');
  if (!entries.length) return digest([sha]);
  const hash = createHash('sha256').update(sha);
  if (entries.some(e => e.x !== '?' && e.x !== ' ')) {
    const staged = await gitOk(cwd, ['diff', '--cached', '--raw', '--no-abbrev', '--no-renames', '-z', sha, '--']);
    hash.update(staged.stdout);
  }
  for (const entry of entries) {
    hash.update(JSON.stringify(entry));
    if (entry.y === 'D' || entry.x === 'D' && entry.y === ' ') continue;
    const file = path.join(cwd, entry.path);
    await checkLocalPath(cwd, file);
    const info = await lstat(file, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || info.isSymbolicLink()) throw conflict('工作目录包含无法安全核对的文件');
    const handle = await open(file, 'r');
    try {
      const stat = await handle.stat({ bigint: true });
      if (stat.dev !== info.dev || stat.ino !== info.ino || stat.nlink !== 1n) throw conflict('检查时文件已替换');
      hash.update(String(info.size) + '/' + String(info.mode) + ':');
      for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
      const end = await handle.stat({ bigint: true });
      if (end.ctimeNs !== info.ctimeNs || end.size !== info.size || end.nlink !== 1n)
        throw conflict('检查时文件已改变，请刷新后重试');
    } finally { await handle.close(); }
  }
  return hash.digest('hex');
}

export async function workingState(cwd, projectId) {
  const [head, entries] = await Promise.all([headSha(cwd), statusEntries(cwd)]);
  return { projectId, headSha: head, dirty: entries.length > 0, fingerprint: await workingFingerprint(cwd, head, entries) };
}

export function verifyBinding(input, branch, node, local) {
  const strict = input.requireBinding === true;
  if (!local.headSha || !local.fingerprint || (strict || input.sha) && input.sha !== local.headSha ||
      (strict || input.fingerprint) && input.fingerprint !== local.fingerprint) {
    throw conflict('HEAD 或工作区内容已改变，请刷新后重新测试或验收');
  }
  if (!node || !node.run?.runId || (strict || input.nodeId) && input.nodeId !== node.id ||
      (strict || input.runId) && input.runId !== node.run.runId ||
      input.reportId != null && !branch.stageReports?.some(r => r.id === input.reportId &&
        r.branchId === branch.id && r.nodeId === node.id && r.runId === node.run.runId && !r.handledAt)) {
    throw new RoadmapError('STALE_REPORT', '阶段汇报或执行轮次已失效，请核对最新执行结果');
  }
}

export function mergeFingerprint(branch, target) {
  return digest([target, branch.id, branch.gitBranch, branch.parentId, branch.evidence,
    branch.nodes.map(n => [n.id, n.status, n.run?.runId, n.commit?.sha, n.noChangesAccepted?.sha, n.audit, n.approval])]);
}

export function rememberTest(branch, test) {
  const evidence = branch.evidence ??= {};
  const existing = evidence.test;
  const failures = evidence.failures ??= [];
  if (existing && (existing.result === 'failed' || !existing.result && Number.isInteger(existing.exitCode) && existing.exitCode !== 0)
      && !failures.some(f => f.sha === existing.sha && f.fingerprint === existing.fingerprint)) {
    failures.push(existing);
  }
  if (test.result === 'passed' && test.source === 'node_test') {
    evidence.failures = failures.filter(f => f.sha !== test.sha ||
      (f.fingerprint ? f.fingerprint !== test.fingerprint : f.dirty || test.dirty));
  }
  evidence.test = test;
  branch.updatedAt = test.at;
}

const interrupted = summary => ({ result: 'interrupted', exitCode: null, summary, failureKind: 'environment' });

// Only the owner's explicit request can reach this runner. No shell, free-form
// arguments, inherited tokens, project executables, npm lifecycle or write
// permissions. Node permissions are an additional guard for trusted projects,
// not a secure sandbox for hostile JavaScript.
export const testCommand = 'node --permission evidence-runner.js (node:test)';

export async function executeNodeTests(cwd) {
  const listed = await gitOk(cwd, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  const files = [...new Set(listed.stdout.split('\0').filter(p => p && !sensitivePath(p)
    && !/(^|\/)node_modules\//i.test(p) && /(?:\.[cm]?js(?:on)?|\.[cm]?ts)$/i.test(p)))];
  const tests = files.filter(p => /(?:^|\/)(?:test\/.*|test|test-.+|.+[.-]test|.+\.spec)\.[cm]?[jt]s$/i.test(p));
  if (!tests.length) return { result: 'not_run', exitCode: null, summary: '没有发现 Node 测试文件，未执行测试' };
  if (files.some(p => /[\\*?,:\0-\x1f]/.test(p)) || /[*,]/.test(cwd))
    return interrupted('路径无法安全传递给本机测试，请在可信环境中单独核对');
  const args = ['--permission', ...files.map(p => '--allow-fs-read=./' + p),
    path.join(import.meta.dirname, 'evidence-runner.js'), ...tests.map(p => './' + p)];
  if (args.join(' ').length + args.length * 2 > 28000) return interrupted('测试文件列表过长，请在项目测试环境单独运行');
  for (const p of files) await checkLocalPath(cwd, path.join(cwd, p));
  const env = { NODE_DISABLE_COLORS: '1', ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot;
  return new Promise(resolve => {
    execFile(process.execPath, args, { cwd, env, timeout: 30000, maxBuffer: 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error && (error.killed || !Number.isInteger(error.code))) return resolve(interrupted('测试进程超时、被终止或无法启动'));
        const exitCode = error?.code ?? 0;
        const counts = {};
        for (const [, name, count] of stdout.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)\r?$/gm)) counts[name] = Number(count);
        const { tests, pass, fail, cancelled, skipped, todo } = counts;
        if (![tests, pass, fail, cancelled, skipped, todo].every(Number.isInteger) || cancelled ||
            tests !== pass + fail + cancelled + skipped + todo || /ERR_ACCESS_DENIED|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|EACCES|EPERM/.test(stderr + stdout))
          return resolve({ ...interrupted('测试未完整执行，请检查模块、运行权限和环境'), exitCode, counts });
        if (!pass && !fail) return resolve({ result: 'not_run', exitCode, counts, summary: '没有实际运行的断言，未计为通过' });
        if (!!exitCode !== !!fail) return resolve({ ...interrupted('进程退出码与测试报告不一致，未计为通过'), exitCode, counts });
        // Keep only structured counters, error class and a line reference.
        // Raw output, assertion values and stack traces may contain secrets.
        const assertion = /ERR_ASSERTION|AssertionError/.test(stdout);
        const line = stdout.match(/^\s+location: .*?:(\d+):(\d+)/m);
        const detail = fail ? (assertion ? '断言失败' : '测试用例失败') + (line ? '，第 ' + line[1] + ' 行' : '') : '';
        resolve({ result: fail ? 'failed' : 'passed', failureKind: fail ? assertion ? 'assertion' : 'test' : null,
          exitCode, counts, summary: '通过 ' + pass + '，失败 ' + fail + '，跳过 ' + skipped + '，待办 ' + todo + '。' + detail });
      });
  });
}
