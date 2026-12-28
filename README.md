# oc-token-stat

OpenCode plugin that shows the current session tree's token usage in the TUI footer and as a compact capsule in OpenCode Desktop.

```text
TUI:     ↑16k ↓3.6k ↺138k 90.0% ↯59
Desktop: ↑15k ↓3.6k ◯ 135k 90.0% ↯52.0
```

## Metrics

| Field | Meaning |
| --- | --- |
| `↑` | Non-cached input tokens: `Σ tokens.input` |
| `↓` | Output tokens: `Σ(tokens.output + tokens.reasoning)` |
| `↺` / `◯` | Cache read tokens: `Σ tokens.cache.read` |
| `%` | Cache hit rate: `read / (input + read + write)`, one decimal |
| `↯` | Session-wide throughput (tokens/s): `Σ(output + reasoning) / Σ generation time` |

Scope covers the viewed session plus every descendant session (subagents), counting `assistant` and `compaction` messages. Definitions follow [`@chenlongapps/opencode-token-usage`](https://github.com/chenlongapps/opencode-token-usage). Speeds show one decimal below 100 and integers from 100 up.

## TUI

One-line footer status in `prompt.footer.status`. Icons use the primary text color, numbers stay muted gray. Hides itself when the session tree has no token data.

## Desktop GUI

A left-aligned capsule in `composer.before`, below the quota pill row. It shows three groups: input and output with arrow icons, a hit-rate ring with cached tokens and percentage, and throughput with a gold lightning bolt. Numbers and the ring update immediately, shape-changing widths push neighbors horizontally for 200ms before settling, throughput uses a live estimate from streaming deltas while generating, and the capsule fades in with a 2s slide-right entrance on first data. Hidden when there is no session or no token data.

## Install

Add the repo's absolute path to `plugins` in `~/.config/opencode/cli.json` for the TUI:

```json
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": ["/path/to/oc-token-stat"]
}
```

Use forward slashes on Windows too, e.g. `"D:/plugins/oc-token-stat"`. The TUI reloads plugins automatically; run `/reload` if needed. No `npm install` required.

For Desktop, add the same path to `plugins` in `opencode.json(c)`. The GUI part is picked up automatically via the `./gui-experimental` export; after changing files under `gui/`, use **Settings → Extensions → Plugins → oc-token-stat → Reload**.

## Notes

- Data is re-read from the server on usage, compaction, step and session-tree events (80ms coalescing, one request at a time, 3s retry), so child sessions and compactions are included.
- Not shown: context window, steps, total, reasoning, cache write, cost, TTFT, run time.
- `core/performance.js` and `services/performance-monitor.js` are derived from the MIT-licensed upstream plugin; see [LICENSE-UPSTREAM](LICENSE-UPSTREAM).

[中文说明](README.zh.md)
