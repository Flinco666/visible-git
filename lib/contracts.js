// Compare declared sibling directories to literal loader paths or a static
// registry. Dynamic names and interface semantics still require human review.
export function contractWarnings(context, sources) {
  const groups = new Map();
  for (const child of context.downstream) {
    for (const n of child.pendingNodes) for (const entry of n.scope) {
      const match = /^(.+\/)([\w-]+)\/\*\*$/.exec(entry);
      if (!match) continue;
      if (!groups.has(match[1])) groups.set(match[1], new Set());
      groups.get(match[1]).add(match[2]);
    }
  }
  const warnings = [];
  for (const [prefix, expected] of groups) {
    const actual = new Set();
    for (const {source} of sources) {
      if (!source.includes(prefix)) continue;
      // A provider can legitimately own sibling folders (for example src/core)
      // while consumers own src/auth and src/tasks. A prose reference or an
      // ordinary helper import is not evidence of a closed module registry.
      const quotedPrefix = source.includes("'" + prefix) || source.includes('"' + prefix) || source.includes('`' + prefix);
      if (!quotedPrefix) continue;
      for (const match of source.matchAll(/(?:view|module|page|route|plugin)(?:s|[\w]*(?:order|ids|list|names))\s*[:=]\s*\[([^\]]{1,500})\]/gi)) {
        for (const id of match[1].matchAll(/['"]([\w-]+)['"]/g)) actual.add(id[1]);
      }
      // Only an explicit loader/registry invocation supplies a literal entry.
      for (const match of source.matchAll(/(?:load|register|mount|addRoute)[\w]*\s*\(\s*['"`]([^'"`]+)['"`]/gi)) {
        if (!match[1].startsWith(prefix)) continue;
        const id = /^([\w-]+)\//.exec(match[1].slice(prefix.length))?.[1];
        if (id) actual.add(id);
      }
    }
    const missing = [...expected].filter(id => !actual.has(id));
    const extra = [...actual].filter(id => !expected.has(id));
    if (missing.length && extra.length) warnings.push({code:'CONTRACT_CONFLICT',path:prefix,
      reason:'加载路径可能冲突，规划需要 ' + missing.join('、') + '，源码出现 ' + extra.slice(0,8).join('、') + '。请核对模块标识与入口，协调后重新审计。'});
  }
  return warnings;
}
