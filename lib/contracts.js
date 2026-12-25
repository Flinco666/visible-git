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
      for (const tail of source.split(prefix).slice(1)) {
        const id = /^([\w-]+)\//.exec(tail)?.[1];
        if (id) actual.add(id);
      }
      for (const match of source.matchAll(/(?:view|module|page|route|plugin)[\w]*(?:order|ids|list|names)?\s*[:=]\s*\[([^\]]{1,500})\]/gi)) {
        for (const id of match[1].matchAll(/['"]([\w-]+)['"]/g)) actual.add(id[1]);
      }
    }
    const missing = [...expected].filter(id => !actual.has(id));
    const extra = [...actual].filter(id => !expected.has(id));
    if (missing.length && extra.length) warnings.push({code:'CONTRACT_CONFLICT',path:prefix,
      reason:'加载路径可能冲突，规划需要 ' + missing.join('、') + '，源码出现 ' + extra.slice(0,8).join('、') + '。请核对模块标识与入口，协调后重新审计。'});
  }
  return warnings;
}
