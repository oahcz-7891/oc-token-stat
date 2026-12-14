# oc-token-stat

OpenCode TUI plugin that shows the current session tree's token usage in the prompt footer:

```text
↑16k ↓3.6k ↺138k 90.0% ↯59
```

| Field | Meaning |
| --- | --- |
| `↑` | Non-cached input tokens: `Σ tokens.input` |
| `↓` | Output tokens: `Σ tokens.output` (reasoning not included) |
| `↺` | Cache read tokens: `Σ tokens.cache.read` |
| `%` | Cache rate: `read / (input + read + write)`, one decimal |
| `↯` | Session-wide throughput: `Σ(output + reasoning) / Σ generation time` |

Icons use the theme's primary text color; numbers stay muted gray. The line hides itself when the session tree has no token data.

## Install

Clone the repo anywhere, then add its **absolute path** to `plugins` in `~/.config/opencode/cli.json`:

```json
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": ["/path/to/oc-token-stat"]
}
```

Use forward slashes on Windows too, e.g. `"D:/plugins/oc-token-stat"`.

The TUI reloads plugins automatically; run `/reload` if it doesn't. No `npm install` needed — `@opencode/plugin/tui` is resolved by the OpenCode runtime.

## Statistics

The definitions match [`@chenlongapps/opencode-token-usage`](https://github.com/chenlongapps/opencode-token-usage):

- **Scope**: the viewed session's whole tree — the session itself plus every descendant session (subagents). Messages are de-duplicated by ID; fork copies whose IDs end in `_<number>` are excluded.
- **Population**: `assistant` and `compaction` messages. Token fields are summed; `cache.write` counts toward the cache-rate denominator but is not displayed.
- **TPS**: only calls with generated tokens (`output + reasoning`) and a request span of at least 100ms participate. When reasoning is fully visible the delivery window (`firstToken → streamed`) is used, otherwise the whole request (`created → streamed`). Token totals are divided by the summed spans, so it is a session-wide weighted average, not the latest step.
- **Live TPS**: while streaming, the footer shows the live estimate from the same sampler the upstream plugin uses (100ms buckets, 2s window, ≥3 batches, ≥500ms, ≥20 tokens, EWMA 0.35, slow-stream detection; estimates expire after 2s of silence). Completed provider usage replaces the estimate through reconciliation.

## Updates

Data is read from the server rather than from the aggregated `SessionInfo.tokens`, so compaction passes and child sessions are included. Refresh policy mirrors the upstream plugin:

- Sessions are re-read on `session.usage.recorded/updated`, `session.step.ended/failed`, `session.compaction.ended/failed`, `session.message.content.updated`, `session.revert.*`, `session.execution.*`, session tree changes, and global config/reconnect events.
- Reads are coalesced into a fixed 80ms window, one request in flight at a time; failures retry after 3s and keep the last good numbers on screen.
- Only changed sessions are re-read; unchanged histories are reused. Reads are paginated (`order: "asc"`, `limit: 100`) and bounded by a 30s timeout.

## Notes

- The footer keeps its compact single-line format: icons use the primary text color, numbers stay muted gray, the cache rate always shows one decimal, and speeds use one decimal below 100 (integers above). Live estimates are not marked with `~`.
- Not shown: context window, steps, total, reasoning, cache write, estimated cost, TTFT, run time.
- `core/performance.js` and `services/performance-monitor.js` are derived from the MIT-licensed upstream plugin; see [LICENSE-UPSTREAM](LICENSE-UPSTREAM).
- Mount point: `prompt.footer.status`.

[中文说明](README.zh.md)
