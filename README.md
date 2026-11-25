# oc-token-stat

OpenCode TUI plugin that shows the current session's token usage in the prompt footer:

```text
↑ 16k  ↓ 3.6k  cache 138k 90%  59 t/s
```

| Field | Meaning |
| --- | --- |
| `↑` | Non-cached input tokens (`tokens.input`) |
| `↓` | Output tokens (`tokens.output`) |
| `cache` | Cache read tokens (`tokens.cache.read`) |
| `%` | Cache hit rate: `cache.read / (input + cache.read)` |
| `t/s` | Latest step speed: `(output + reasoning)` over first token → stream end |

Rate colors: ≥70% green, 40–69% yellow, <40% red. The line hides itself when the session has no token data.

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

## Notes

- Reads `SessionInfo.tokens`, updated once per step via `session.usage.updated`; no polling, no estimating mid-stream.
- `t/s` uses the latest finished assistant step; excludes TTFT and tool time, and is hidden when timing data is unavailable.
- Counts the current session only, not subagent sessions.
- `cache.write` is neither shown nor counted.
- Mount point: `prompt.footer.status`.

[中文说明](README.zh.md)
