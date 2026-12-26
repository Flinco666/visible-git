const counter = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

function readUsage(usage) {
  const total = counter(usage?.totalTokens ?? usage?.total ?? usage?.total_tokens);
  const input = counter(usage?.inputTokens ?? usage?.input ?? usage?.prompt_tokens);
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
