// Session-tree token totals.
//
// Definitions intentionally match @chenlongapps/opencode-token-usage:
//   input      = Σ tokens.input               (non-cached prompt tokens)
//   output     = Σ tokens.output              (reasoning is counted separately)
//   cache.read = Σ tokens.cache.read
//   cache rate = read / (input + read + write)
//   total      = input + read + write + output + reasoning
const safe = (n) => n !== undefined && Number.isFinite(n) ? Math.max(0, n) : 0;

export function normalize(tokens) {
  return {
    input: safe(tokens?.input),
    output: safe(tokens?.output),
    reasoning: safe(tokens?.reasoning),
    cache: { read: safe(tokens?.cache?.read), write: safe(tokens?.cache?.write) },
  };
}

// Every token the provider counts as prompt input, cached or not.
export const incoming = (t) => t.input + t.cache.read + t.cache.write;

export const total = (t) => incoming(t) + t.output + t.reasoning;

// Calls with reported usage: assistant messages and compaction passes, across the
// whole session tree. `steps` counts assistant messages only, matching OpenCode.
export function summarize(messages) {
  const tokens = normalize();
  let steps = 0;

  for (const message of messages) {
    if (message.type === "assistant") steps++;
    if (message.type !== "assistant" && message.type !== "compaction") continue;

    const t = normalize(message.tokens);
    tokens.input += t.input;
    tokens.output += t.output;
    tokens.reasoning += t.reasoning;
    tokens.cache.read += t.cache.read;
    tokens.cache.write += t.cache.write;
  }

  const prompt = incoming(tokens);

  return {
    tokens,
    total: total(tokens),
    steps,
    cacheRate: prompt > 0 ? tokens.cache.read / prompt : 0,
  };
}
