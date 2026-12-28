import assert from 'node:assert/strict';
import { readFile, readdir, lstat } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const source = path.resolve(import.meta.dirname,'..');
const target = process.argv[2] ? path.resolve(process.argv[2]) : source;
const load = (name) => readFile(path.join(target,name),'utf8');
const manifest = JSON.parse(await load('package.json'));
assert.equal(manifest.name, '@local/ai-roadmap');
assert.equal(manifest.type, 'module');
assert.equal(manifest.exports['.'], './index.js');
assert.equal(manifest.exports['./client'], './client/client.js');
assert.equal(manifest.exports['./icon'], './icon.svg');
assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
assert.equal(manifest.dsh.client.platform, 'web');
assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-conversation'));
assert.equal(manifest.engines.node, '>=24');
assert.ok(manifest.engines.dsh.includes('0.4.0-rc.1'));
assert.equal(manifest.license, 'MIT');
assert.match(await load('cordis.patch.yml'), /name: ['"]@local\/ai-roadmap['"]/);
assert.match(await load('client/client.js'), /id: ['"]@local\/ai-roadmap['"]/);
assert.match(await load('icon.svg'), /<svg\b/);
assert.equal((await readFile(path.join(target,'icon.png'))).subarray(0,8).toString('hex'), '89504e470d0a1a0a');

const names = async dir => (await readdir(dir, {recursive:true,withFileTypes:true})).filter(e=>!e.isDirectory())
  .map(e=>path.relative(dir,path.join(e.parentPath,e.name)).split(path.sep).join('/'));
const expected = new Set(['index.js','package.json','client/client.js','client/style.css','icon.svg','icon.png',
  'cordis.patch.yml','locale/zh.json','locale/en.json','README.md','README.en.md','README.zh-CN.md',
  'LICENSE','CHANGELOG.md','screenshots.json','scripts/check-package.mjs','scripts/test-core.mjs',
  'scripts/test-windows.mjs','scripts/test-files.mjs','lib/worktrees.js','lib/project-files.js','lib/health.js']);
for (const dir of ['lib','scripts','locale','docs']) {
  for (const file of await names(path.join(source,dir))) {
    const name = dir + '/' + file;
    assert.match(name, /^(lib\/[\w-]+\.js|scripts\/[\w-]+\.mjs|locale\/[\w-]+\.json|docs\/assets\/[\w.-]+\.(png|jpe?g|webp|svg))$/i, 'Unexpected source file ' + name);
    expected.add(name);
  }
}
if (target !== source) assert.deepEqual((await names(target)).sort(),[...expected].sort(),'Unexpected or missing package files');
for (const file of expected) {
  const abs = path.join(target,file);
  assert.ok((await lstat(abs)).isFile(),file);
  const body = await readFile(abs);
  assert.ok(body.length, file + ' is empty');
  if (target !== source) assert.ok(body.equals(await readFile(path.join(source,file))), 'Content differs: ' + file);
  if (file.endsWith('.json')) JSON.parse(body);
  if (/\.m?js$/.test(file)) execFileSync(process.execPath, ['--check',abs], {windowsHide:true});
}
for (const image of JSON.parse(await load('screenshots.json'))) assert.ok(expected.has(image), 'Missing screenshot ' + image);
const plugin = await import(pathToFileURL(path.join(target,'index.js')));
assert.equal(plugin.name,'ai-roadmap');
assert.equal(typeof plugin.apply,'function');
console.log('Visible Git ' + manifest.version + ' · ' + expected.size + ' files verified');
