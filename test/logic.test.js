import test from "node:test"
import assert from "node:assert/strict"
import { access, readFile } from "node:fs/promises"
import { summarize } from "../core/usage.js"
import { preparePerformance } from "../core/performance.js"

test("usage summary sums assistant and compaction and ignores user messages", () => {
  const summary = summarize([
    {
      id: "u1",
      type: "user",
      tokens: { input: 999, output: 999, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    {
      id: "a1",
      type: "assistant",
      tokens: { input: 100, output: 20, reasoning: 10, cache: { read: 80, write: 20 } },
    },
    {
      id: "c1",
      type: "compaction",
      tokens: { input: 50, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
    },
  ])
  assert.equal(summary.steps, 1)
  assert.deepEqual(summary.tokens, {
    input: 150,
    output: 25,
    reasoning: 10,
    cache: { read: 80, write: 20 },
  })
  assert.equal(summary.total, 285)
  assert.equal(summary.cacheRate, 80 / (150 + 80 + 20))
})

test("cache hit rate uses raw token sums before display rounding", () => {
  const summary = summarize([
    {
      id: "a1",
      type: "assistant",
      tokens: { input: 186_125, output: 10_983, reasoning: 24_724, cache: { read: 2_466_816, write: 0 } },
    },
  ])
  assert.equal(summary.cacheRate, 2_466_816 / (186_125 + 2_466_816))
  assert.equal((summary.cacheRate * 100).toFixed(1), "93.0")
  assert.equal(summary.tokens.output + summary.tokens.reasoning, 35_707)
})

test("historical TPS matches the weighted generation-span rule", () => {
  const messages = [
    {
      id: "a1",
      type: "assistant",
      tokens: { input: 10, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 1_000, firstToken: 1_100, streamed: 2_100, completed: 2_200 },
    },
    {
      id: "a2",
      type: "assistant",
      tokens: { input: 10, output: 50, reasoning: 50, cache: { read: 0, write: 0 } },
      time: { created: 3_000, streamed: 4_000, completed: 4_100 },
    },
  ]
  const performance = preparePerformance(messages)
  assert.equal(performance.tps, 200 / 2)
})

test("package exports, GUI manifest and SVG icons stay aligned", async () => {
  const root = new URL("../", import.meta.url)
  const pkg = JSON.parse(await readFile(new URL("package.json", root), "utf8"))
  assert.equal(pkg.exports["./tui"], "./tui.tsx")
  assert.equal(pkg.exports["./gui-experimental"], "./gui/plugin.toml")
  assert.ok(pkg.files.includes("gui"))

  const manifest = await readFile(new URL("gui/plugin.toml", root), "utf8")
  assert.match(manifest, /^id = "oc-token-stat"$/m)
  assert.match(manifest, /^contract = "1\.22"$/m)
  assert.match(manifest, /^entry = "init\.js"$/m)

  for (const name of ["input.svg", "output.svg", "speed.svg"]) {
    const svg = await readFile(new URL(`gui/icons/${name}`, root), "utf8")
    assert.match(svg, /<svg[^>]+xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)
  }
  await access(new URL("gui/capsule.js", root))
})
