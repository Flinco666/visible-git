const counter = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const inputCount = usage => counter(usage?.inputTokens ?? usage?.input ?? usage?.prompt_tokens);

function readUsage(usage) {
  const total = counter(usage?.totalTokens ?? usage?.total ?? usage?.total_tokens);
  const input = inputCount(usage);
  const output = counter(usage?.outputTokens ?? usage?.output ?? usage?.completion_tokens);
  const cache = (counter(usage?.cacheReadTokens) ?? 0) + (counter(usage?.cacheWriteTokens) ?? 0);
  if (total !== null) {
    // DSH adapters can report either aggregate input or separate cached input.
    // The host's explicit total already accounts for both representations.
    if (input !== null && output !== null && total !== input + output && total !== input + output + cache)
      return { total: Math.max(total, input + output), input, output, complete: false };
    return { total, input, output, complete: true };
  }
  // DSH TokenUsage counters are disjoint when the canonical field names are
  // used. Older aggregate aliases may be ambiguous, so keep those estimated.
  const native = counter(usage?.inputTokens) !== null && counter(usage?.outputTokens) !== null;
  return {total:(input ?? 0)+(output ?? 0)+(native ? cache : 0), input, output, complete:input !== null && output !== null && (native || cache === 0)};
}

// Usage is cumulative model traffic, including repeated input when the host
// makes multiple requests. Cache and reasoning counters are subsets, not extras.
export function measureRunUsage(result, events, { inputText = '', outputText = '' } = {}) {
  const reports = [readUsage(result?.usage), readUsage(result?.tokenUsage)];
  const complete = reports.find(report => report.complete);
  if (complete) return { total: complete.total, estimated: false, source: 'result' };

  const modelCalls = (events ?? []).filter(event => event.type === 'assistant/message' || event.type === 'assistant/attempt' ||
    (event.type === 'compaction/summary' && event.data?.llmStreamCall));
  const calls = modelCalls.map(event => readUsage(event.data?.usage));
  const known = calls.reduce((sum, call) => sum + call.total, 0);
  if (calls.length && calls.every(call => call.complete))
    return { total: known, estimated: false, source: 'session_events' };

  // With incomplete telemetry, don't add a second estimate to already reported
  // tokens. Only the text actually visible to the plugin can be estimated.
  const inputEstimate = Math.ceil(inputText.length / 4);
  const outputEstimate = Math.ceil(outputText.length / 4);
  const estimates = reports.map(report => (report.input ?? inputEstimate) + (report.output ?? outputEstimate));
  return { total: Math.max(...estimates, ...reports.map(report => report.total), known), estimated: true, source: 'incomplete' };
}

// DSH's canonical input counter excludes cache. Some historical records used
// aggregate input instead; an explicit total lets us distinguish the two.
export function describeUsage(usage) {
  if (!usage) return null;
  const reported = readUsage(usage);
  const cacheReadTokens = counter(usage.cacheReadTokens);
  const cacheWriteTokens = counter(usage.cacheWriteTokens);
  const cache = (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
  const aggregateInputTokens = reported.complete && reported.output !== null ? reported.total - reported.output : null;
  return {totalTokens:reported.complete ? reported.total : null, aggregateInputTokens,
    uncachedInputTokens:aggregateInputTokens !== null && aggregateInputTokens >= cache && (cacheReadTokens !== null || cacheWriteTokens !== null) ? aggregateInputTokens-cache : null,
    cacheReadTokens,cacheWriteTokens,outputTokens:reported.output,reasoningTokens:counter(usage.reasoningTokens)};
}

// A child session may expose only the tail of a run. Prefer the result that
// supplied the total and fill gaps only from a compatible set of model calls.
export function runUsageBreakdown(usage, result, calls) {
  const keys = ['cacheReadTokens', 'cacheWriteTokens', 'aggregateInputTokens', 'outputTokens'];
  const describe = raw => ({ ...describeUsage(raw), inputTokens: inputCount(raw) });
  const valid = d => {
    if (d?.totalTokens == null) return false;
    const cache = (d.cacheReadTokens ?? 0) + (d.cacheWriteTokens ?? 0);
    const input = d.inputTokens ?? 0;
    // If cache exceeds the input field, only disjoint input can fit.
    const minimumInput = input < cache ? input + cache : input;
    return minimumInput + (d.outputTokens ?? 0) <= d.totalTokens;
  };
  const reported = {};
  let report;
  if (usage.source === 'result') {
    report = [result?.usage, result?.tokenUsage].map(describe).find(d => d.totalTokens === usage.total);
    if (!valid(report)) return reported;
    for (const key of keys) if (report[key] != null) reported[key] = report[key];
  }

  const details = calls.map(e => describe(e.data?.usage));
  if (!details.length || !details.every(valid) ||
      details.reduce((sum, d) => sum + d.totalTokens, 0) !== usage.total) return reported;
  // A per-call input without output cannot be normalized across both layouts.
  if (report && details.some(d => d.inputTokens != null && d.outputTokens == null)) return reported;

  // Equal totals can hide different input/output splits. Reject the whole
  // supplement on disagreement, even when the conflicting value is zero.
  const combined = { ...reported };
  for (const key of keys) {
    if (details.some(d => d[key] == null)) continue;
    const value = details.reduce((sum, d) => sum + d[key], 0);
    if (reported[key] != null && reported[key] !== value) return reported;
    combined[key] = value;
  }
  // The result may specify input but omit output. Reuse the same two input
  // conventions as readUsage before accepting an output inferred from calls.
  const candidate = { totalTokens: usage.total, inputTokens: report?.inputTokens, ...combined };
  return valid(candidate) && readUsage(candidate).complete ? combined : reported;
}
