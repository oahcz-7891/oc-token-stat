import test from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import vm from "node:vm"
import { summarize as summarizeCore } from "../core/usage.js"
import { preparePerformance } from "../core/performance.js"

const initSource = await readFile(new URL("../gui/init.js", import.meta.url), "utf8")
const capsuleSource = await readFile(new URL("../gui/capsule.js", import.meta.url), "utf8")
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(check, timeout = 3_000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (check()) return true
    await sleep(10)
  }
  return check()
}

function createUi() {
  const node = (type) => (props, children) => ({ type, props, children })
  return {
    frame: node("frame"),
    row: node("row"),
    col: node("col"),
    box: node("box"),
    text: (text, props) => ({ type: "text", text, props }),
    metric: (props) => ({ type: "metric", props }),
    icon: (name, props) => ({ type: "icon", name, props }),
    progressCircle: (props) => ({ type: "progressCircle", props }),
  }
}

function walk(node, out = []) {
  if (!node || typeof node !== "object") return out
  out.push(node)
  if (Array.isArray(node.children)) {
    for (const child of node.children) walk(child, out)
  }
  return out
}

const METRIC_KEYS = [
  "token-input",
  "token-output",
  "token-cache-read",
  "token-cache-rate",
  "token-speed",
]

function metricGroupOf(tree, key) {
  return walk(tree).find((n) => n.type === "row" && n.props && n.props.key === key)
}

function textContentOf(node) {
  const parts = []
  const visit = (n) => {
    if (!n || typeof n !== "object") return
    if (n.type === "text") parts.push(n.text)
    else if (Array.isArray(n.children)) n.children.forEach(visit)
  }
  visit(node)
  return parts.join("")
}

function metricTextOf(tree, key) {
  const group = metricGroupOf(tree, key)
  return group ? textContentOf(group) : undefined
}

function rollingBoxesOf(node) {
  return walk(node).filter((n) => n.type === "box" && n.props && n.props.clip === true)
}

function pinnedGlyphsOf(node) {
  return walk(node).filter((n) => n.props && n.props.pin && n.props.offset)
}

const near = (actual, expected) => Math.abs(actual - expected) < 1e-9
// 200ms horizontal push inside the 700ms layout roll.
const LAYOUT_PHASE = 2 / 7

// Load gui/capsule.js directly with a stubbed @opencode/ui so the retained
// pure rolling view can be exercised with synthetic roll data.
function loadCapsuleView() {
  const ui = createUi()
  const capsuleModule = { exports: {} }
  const capsuleRequire = (name) => {
    if (name === "@opencode/ui") return ui
    throw new Error(`Unexpected require: ${name}`)
  }
  vm.runInNewContext(
    capsuleSource,
    { module: capsuleModule, exports: capsuleModule.exports, require: capsuleRequire },
    { filename: "gui/capsule.js" },
  )
  return capsuleModule.exports
}

const compactRef = (value) => {
  if (!Number.isFinite(value) || value <= 0) return "0"
  const withSuffix = (v, suffix) => {
    const rounded = v.toFixed(1)
    return `${rounded.endsWith(".0") ? rounded.slice(0, -2) : rounded}${suffix}`
  }
  if (value >= 999_500) return withSuffix(value / 1_000_000, "m")
  if (value >= 10_000) return `${Math.round(value / 1_000)}k`
  if (value >= 1_000) return withSuffix(value / 1_000, "k")
  return `${Math.round(value)}`
}

const speedRef = (value) => {
  if (value >= 100) return `${Math.round(value)}`
  return value.toFixed(1)
}

function fire(harness, type, payload = {}) {
  const handlers = harness.handlers
  const key = handlers[type] ? type : Object.keys(handlers).find((name) => name.endsWith(".") && type.startsWith(name))
  assert.ok(key, `subscribed handler for ${type}`)
  handlers[key]({ type, ...payload })
}

function createHarness(getMessages, source = initSource) {
  const ui = createUi()
  const requests = []
  const delays = []
  const waits = []
  const activeTimers = new Set()
  const handlers = {}
  const state = { fail: false, dark: false }
  let themeChanged
  let slot
  let signalVersion = 0
  let connected
  let disposing
  const sandbox = {
    module: { exports: {} },
    exports: {},
    // Match the host sandbox: task APIs exist, DOM/Node timer globals do not.
    task: {
      spawn: (fn) => Promise.resolve().then(fn),
      wait(seconds) {
        waits.push(seconds)
        const delay = seconds === undefined ? 0.016 : Math.max(0, seconds)
        return new Promise((resolve) => setTimeout(() => resolve(delay), delay * 1_000))
      },
      delay(seconds, fn) {
        delays.push(seconds)
        const handle = {}
        handle.timer = setTimeout(() => {
          activeTimers.delete(handle)
          fn()
        }, seconds * 1_000)
        activeTimers.add(handle)
        return handle
      },
      cancel(handle) {
        if (!handle) return
        activeTimers.delete(handle)
        clearTimeout(handle.timer)
      },
    },
  }
  const customRequire = (name) => {
    if (name === "@opencode/plugin") return { defineWindow: (fn) => ({ fn }) }
    if (name === "@opencode/ui") return ui
    if (name === "./capsule.js") {
      if (!sandbox.__capsule) {
        const capsuleModule = { exports: {} }
        vm.runInNewContext(
          capsuleSource,
          { module: capsuleModule, exports: capsuleModule.exports, require: customRequire },
          { filename: "gui/capsule.js" },
        )
        sandbox.__capsule = capsuleModule.exports
      }
      return sandbox.__capsule
    }
    throw new Error(`Unexpected require: ${name}`)
  }
  sandbox.require = customRequire
  vm.runInNewContext(source, sandbox, { filename: "gui/init.js" })
  const windowHalf = sandbox.module.exports
  assert.equal(typeof windowHalf.fn, "function")

  const Server = {
    async RequestAsync(method, path) {
      if (method !== "GET") throw new Error("GET only")
      requests.push(path)
      if (state.fail) return { ok: false, error: "offline" }
      if (path === "/api/session/s1") {
        return { ok: true, json: { id: "s1", parentID: null } }
      }
      if (path.startsWith("/api/session/s1/message")) {
        if (path.endsWith("cursor=c1")) return { ok: true, json: { data: [], cursor: { next: null } } }
        return { ok: true, json: { data: getMessages(), cursor: { next: "c1" } } }
      }
      if (path.startsWith("/api/session?")) {
        if (path.endsWith("cursor=ch1")) return { ok: true, json: { data: [], cursor: { next: null } } }
        return { ok: true, json: { data: [], cursor: { next: "ch1" } } }
      }
      throw new Error(`Unexpected path: ${path}`)
    },
    OnEvent(type) {
      return {
        Connect(fn) {
          const previous = handlers[type]
          handlers[type] = previous
            ? (event) => {
                previous(event)
                fn(event)
              }
            : fn
        },
      }
    },
    Connected: {
      Connect(fn) {
        connected = fn
      },
    },
  }
  const Theme = {
    IsDark: () => state.dark,
    Changed: {
      Connect(fn) {
        themeChanged = fn
      },
    },
  }
  const ctx = {
    GetService(name) {
      if (name === "Server") return Server
      if (name === "Theme") return Theme
      assert.fail(`Unexpected service: ${name}`)
    },
    CreateSignal() {
      return {
        Version: () => signalVersion,
        Fire: () => {
          signalVersion++
        },
      }
    },
    AddSlot(config) {
      assert.equal(config.at, "composer.before")
      slot = config
    },
    Disposing: {
      Connect(fn) {
        disposing = fn
      },
    },
  }
  windowHalf.fn(ctx)
  assert.ok(slot, "slot registered")
  assert.equal(typeof connected, "function")
  assert.equal(typeof disposing, "function")
  assert.equal(typeof themeChanged, "function", "theme changes subscribe through the Theme service")
  const versions = []
  const view = {
    reducedMotion: false,
    Memo(_key, version, fn) {
      versions.push(version)
      return fn()
    },
  }
  return {
    slot,
    view,
    requests,
    delays,
    waits,
    handlers,
    state,
    versions,
    activeTimers: () => activeTimers.size,
    reconnect: (value) => connected(value),
    setDark: (value) => {
      state.dark = Boolean(value)
      themeChanged()
    },
    dispose: () => disposing(),
  }
}

test("GUI rapid same-shape publishes snap numbers immediately with no roll timers", async (t) => {
  const base = {
    id: "m1",
    type: "assistant",
    tokens: { input: 15_000, output: 3_600, reasoning: 0, cache: { read: 135_000, write: 0 } },
    time: { created: 1_000, streamed: 61_000 },
  }
  let serverMessages = [base]
  const fastCadence = initSource.replace("const PRESENTATION_CADENCE_MS = 200", "const PRESENTATION_CADENCE_MS = 50")
  assert.notEqual(fastCadence, initSource, "test shortens only the presentation cadence")
  const harness = createHarness(() => serverMessages, fastCadence)
  t.after(() => harness.dispose())
  const { slot, view, handlers, delays } = harness
  view.reducedMotion = true
  slot.render(view, { sessionId: "s1" })
  assert.ok(
    await waitFor(() => {
      const tree = slot.render(view, { sessionId: "s1" })
      return tree && metricTextOf(tree, "token-speed") === "60.0" && rollingBoxesOf(tree).length === 0
    }, 2_000),
    "initial state renders",
  )

  // Successive same-shape publishes snap immediately to each new state and
  // schedule no layout-roll frames. Output stays in the "N.Nk" shape.
  serverMessages = [{ ...base, tokens: { ...base.tokens, output: 4_100 } }]
  handlers["session.usage.updated"]({ data: { sessionID: "s1" } })
  assert.ok(
    await waitFor(() => {
      const tree = slot.render(view, { sessionId: "s1" })
      return tree && metricTextOf(tree, "token-speed") === "68.3"
    }, 2_000),
    "first same-shape update snaps immediately",
  )
  assert.equal(rollingBoxesOf(slot.render(view, { sessionId: "s1" })).length, 0, "no number animation renders")
  serverMessages = [{ ...base, tokens: { ...base.tokens, output: 5_100 } }]
  handlers["session.usage.updated"]({ data: { sessionID: "s1" } })
  assert.ok(
    await waitFor(() => {
      const tree = slot.render(view, { sessionId: "s1" })
      return tree && metricTextOf(tree, "token-speed") === "85.0"
    }, 2_000),
    "second same-shape update snaps to the newest target",
  )
  assert.equal(rollingBoxesOf(slot.render(view, { sessionId: "s1" })).length, 0, "no number animation renders")
  assert.equal(delays.filter((seconds) => seconds === 0.02).length, 0, "no roll frames are scheduled")
})

test("GUI same-shape updates snap while shape changes run the 35-frame horizontal layout roll", async (t) => {
  const base = {
    id: "m1",
    type: "assistant",
    tokens: { input: 15_000, output: 3_600, reasoning: 0, cache: { read: 135_000, write: 0 } },
    time: { created: 1_000, streamed: 61_000 },
  }
  let serverMessages = [base]
  const harness = createHarness(() => serverMessages)
  t.after(() => harness.dispose())
  const { slot, view, delays, handlers } = harness
  view.reducedMotion = true
  slot.render(view, { sessionId: "s1" })
  assert.ok(
    await waitFor(() => {
      const tree = slot.render(view, { sessionId: "s1" })
      return (
        tree &&
        tree.children[0] &&
        tree.children[0].type === "frame" &&
        metricTextOf(tree, "token-speed") === "60.0"
      )
    }, 2_000),
    "initial ready state renders",
  )
  const rollTicks = () => delays.filter((seconds) => seconds === 0.02).length
  assert.equal(rollTicks(), 0, "initial state snaps without rolling")

  // Same-shape update: values snap with no roll frames or glyph columns.
  serverMessages = [
    { ...base, tokens: { ...base.tokens, input: 16_000, cache: { read: 136_000, write: 0 } } },
  ]
  handlers["session.usage.updated"]({ data: { sessionID: "s1" } })
  let sameTree
  assert.ok(
    await waitFor(() => {
      const tree = slot.render(view, { sessionId: "s1" })
      if (!tree || metricTextOf(tree, "token-input") !== "16k") return false
      sameTree = tree
      return true
    }, 2_000),
    "same-shape update snaps to the new values",
  )
  assert.equal(metricTextOf(sameTree, "token-cache-read"), "136k")
  assert.equal(metricTextOf(sameTree, "token-cache-rate"), "89.5%")
  assert.equal(rollingBoxesOf(sameTree).length, 0, "same-shape updates render static cells")
  assert.equal(rollTicks(), 0, "same-shape update schedules no roll frames")

  // Shape-changing output (3.6k -> 10k) and speed (60.0 -> 167) start a
  // horizontal-only layout roll: 200ms push + 500ms settle = 700ms, 35 frames.
  serverMessages = [
    {
      ...base,
      tokens: { ...base.tokens, input: 16_000, output: 10_000, cache: { read: 136_000, write: 0 } },
    },
  ]
  handlers["session.usage.updated"]({ data: { sessionID: "s1" } })
  const rollTicksAtStart = rollTicks()
  let layoutTree
  assert.ok(
    await waitFor(() => {
      const tree = slot.render(view, { sessionId: "s1" })
      if (!tree || rollTicks() <= rollTicksAtStart) return false
      const outputBoxes = rollingBoxesOf(metricGroupOf(tree, "token-output"))
      const speedBoxes = rollingBoxesOf(metricGroupOf(tree, "token-speed"))
      if (!outputBoxes.length || !speedBoxes.length) return false
      layoutTree = tree
      return true
    }, 2_000),
    "shape-changing update starts the horizontal layout roll",
  )
  const layoutOffsets = [
    ...pinnedGlyphsOf(metricGroupOf(layoutTree, "token-output")),
    ...pinnedGlyphsOf(metricGroupOf(layoutTree, "token-speed")),
  ].map((glyph) => glyph.props.offset.y)
  assert.ok(layoutOffsets.some((y) => y === 0), "old glyphs are visible during the layout phase")
  assert.ok(
    layoutOffsets.every((y) => y === 0 || Math.abs(y) === 16),
    "layout roll has no intermediate vertical glyph offsets",
  )
  assert.equal(metricTextOf(layoutTree, "token-input"), "16k", "same-shape input still snaps immediately")
  assert.ok(
    await waitFor(() => {
      const tree = slot.render(view, { sessionId: "s1" })
      return (
        tree && rollingBoxesOf(tree).length === 0 &&
        JSON.stringify(METRIC_KEYS.map((key) => metricTextOf(tree, key))) ===
          JSON.stringify(["16k", "10k", "136k", "89.5%", "167"])
      )
    }, 3_000),
    "layout roll settles to exact new texts",
  )
  assert.ok(
    await waitFor(() => rollTicks() === rollTicksAtStart + 35 && harness.activeTimers() === 0, 3_000),
    "layout roll runs through all 35 frames",
  )
  assert.equal(rollTicks(), rollTicksAtStart + 35, "20ms frames cover the 35-frame 700ms layout roll")
})

test("GUI mid-roll update queues behind the active layout roll and chains to the latest target", async (t) => {
  const base = {
    id: "m1",
    type: "assistant",
    tokens: { input: 15_000, output: 3_600, reasoning: 0, cache: { read: 135_000, write: 0 } },
    time: { created: 1_000, streamed: 61_000 },
  }
  let serverMessages = [base]
  const harness = createHarness(() => serverMessages)
  t.after(() => harness.dispose())
  const { slot, view, handlers } = harness
  view.reducedMotion = true
  const rollTicks = () => harness.delays.filter((seconds) => seconds === 0.02).length
  slot.render(view, { sessionId: "s1" })
  assert.ok(
    await waitFor(() => {
      const tree = slot.render(view, { sessionId: "s1" })
      return tree && metricTextOf(tree, "token-speed") === "60.0" && rollTicks() === 0
    }, 2_000),
    "initial state renders without rolling",
  )

  // First shape-changing update starts the 35-frame layout roll.
  serverMessages = [{ ...base, tokens: { ...base.tokens, output: 10_000 } }]
  handlers["session.usage.updated"]({ data: { sessionID: "s1" } })
  assert.ok(
    await waitFor(() => {
      const tree = slot.render(view, { sessionId: "s1" })
      return tree && rollingBoxesOf(metricGroupOf(tree, "token-speed")).length > 0
    }, 2_000),
    "first layout roll starts",
  )

  // A newer state arrives mid-roll. It must not restart the active rollout.
  serverMessages = [{ ...base, tokens: { ...base.tokens, output: 100_000 } }]
  handlers["session.usage.updated"]({ data: { sessionID: "s1" } })

  let sawFirstTarget = false
  let sawLatestTarget = false
  const deadline = Date.now() + 4_000
  while (Date.now() < deadline) {
    const tree = slot.render(view, { sessionId: "s1" })
    if (tree) {
      const speed = metricTextOf(tree, "token-speed")
      if (speed === "167") sawFirstTarget = true
      if (speed === "1667") {
        sawLatestTarget = true
        break
      }
    }
    await sleep(10)
  }
  assert.ok(sawFirstTarget, "the active layout roll completes through the first target 167")
  assert.ok(sawLatestTarget, "the queued state chains from the completed target to the latest 1667")

  const settled = slot.render(view, { sessionId: "s1" })
  assert.deepEqual(
    METRIC_KEYS.map((key) => metricTextOf(settled, key)),
    ["15k", "100k", "135k", "90.0%", "1667"],
  )
  assert.equal(rollingBoxesOf(settled).length, 0, "chained layout roll settles to static text")
  assert.ok(
    await waitFor(() => rollTicks() === 70 && harness.activeTimers() === 0, 3_000),
    "both layout rolls run through all 35 frames",
  )
  assert.equal(rollTicks(), 70, "active and chained rolls each schedule 35 frames")
})

test("GUI capsule keeps the approved layout, raised elevation, hover highlight and gold bolt", async (t) => {
  const message = {
    id: "m1",
    type: "assistant",
    tokens: { input: 15_000, output: 3_600, reasoning: 0, cache: { read: 135_000, write: 0 } },
    time: { created: 1_000, streamed: 61_000 },
  }
  const harness = createHarness(() => [message])
  t.after(() => harness.dispose())
  const { slot, view, delays, requests, handlers, state, versions } = harness
  view.reducedMotion = true

  assert.equal(slot.render(view, { sessionId: "" }), null, "hidden without session")
  slot.render(view, { sessionId: "s1" })
  assert.deepEqual(delays, [0.04], "refresh coalescing uses the host task clock")
  await sleep(180)

  assert.ok(requests.includes("/api/session/s1/message?order=asc&limit=50"))
  assert.ok(requests.includes("/api/session/s1/message?cursor=c1"), "message cursor request is cursor-only")
  assert.ok(requests.includes("/api/session?parentID=s1&order=asc&limit=100"))
  assert.ok(requests.includes("/api/session?cursor=ch1"), "children cursor request is cursor-only")

  assert.ok(
    await waitFor(() => {
      const candidate = slot.render(view, { sessionId: "s1" })
      return candidate && candidate.children[0] && candidate.children[0].type === "frame"
    }, 2_000),
    "capsule reveal settles into the resting layout",
  )
  const tree = slot.render(view, { sessionId: "s1" })
  assert.ok(tree, "capsule rendered after refresh")
  assert.equal(tree.type, "row", "full-width normal-flow wrapper row")
  assert.equal(tree.props.direction, "row")
  assert.equal(tree.props.w, "full")
  assert.equal(tree.props.justify, "start")
  assert.equal(tree.props.align, "center")
  assert.equal(tree.props.mb, 2, "root row adds 2pt below the host dock's 8pt for a 10pt bottom gap")
  assert.equal(tree.props.pin, undefined, "natural flow below the quota pill row")
  assert.equal(tree.children.length, 1, "wrapper contains only the capsule")

  const nodes = walk(tree)
  const frame = nodes.find((n) => n.type === "frame")
  assert.ok(frame)
  assert.equal(frame, tree.children[0], "capsule frame is wrapped in the row")
  assert.equal(frame.props.pin, undefined, "capsule itself has no pin")
  assert.equal(frame.props.w, undefined, "capsule remains fit-content")
  assert.equal(frame.props.h, 32)
  assert.equal(frame.props.px, 10)
  assert.equal(frame.props.gap, 8)
  assert.equal(frame.props.radius, 8)
  assert.equal(frame.props.fill, "bg-base", "light mode matches native bg-base fill")
  assert.equal(frame.props.border, undefined, "native composer pill has no explicit border")
  assert.equal(frame.props.borderWidth, undefined, "native composer pill has no explicit border width")
  assert.equal(frame.props.shadow, "raised")
  assert.equal(frame.props.hover, "surface-hover", "native composer-pill hover fill")
  assert.equal(frame.props.hoverTransition, "default")
  assert.equal(frame.props.hoverGroup, true)
  assert.equal(frame.children.length, 3, "exactly three groups")
  assert.ok(versions.at(-1).includes(":light:"), "light theme is part of the memo version")

  // Theme changes re-render the capsule with the dark surface-1 fill.
  harness.setDark(true)
  const darkTree = slot.render(view, { sessionId: "s1" })
  assert.ok(versions.at(-1).includes(":dark:"), "dark theme is part of the memo version")
  const darkFrame = walk(darkTree).find((n) => n.type === "frame")
  assert.ok(darkFrame)
  assert.equal(darkFrame.props.fill, "surface-1", "dark mode uses layer-1 surface-1 fill")
  assert.equal(darkFrame.props.border, undefined)
  assert.equal(darkFrame.props.borderWidth, undefined)
  assert.equal(darkFrame.props.h, 32)
  assert.equal(darkFrame.props.px, 10)
  assert.equal(darkFrame.props.gap, 8)
  assert.equal(darkFrame.props.radius, 8)
  assert.equal(darkFrame.props.shadow, "raised")
  assert.equal(darkFrame.props.hover, "surface-hover")
  assert.equal(darkFrame.props.hoverTransition, "default")
  assert.equal(darkFrame.props.hoverGroup, true)
  harness.setDark(false)

  const metricNodes = METRIC_KEYS.map((key) => metricGroupOf(tree, key))
  assert.ok(metricNodes.every(Boolean), "all five metric value groups render")
  const coreSummary = summarizeCore([message])
  const corePerf = preparePerformance([message])
  assert.deepEqual(METRIC_KEYS.map((key) => metricTextOf(tree, key)), [
    compactRef(coreSummary.tokens.input),
    compactRef(coreSummary.tokens.output),
    compactRef(coreSummary.tokens.cache.read),
    `${(coreSummary.cacheRate * 100).toFixed(1)}%`,
    speedRef(corePerf.tps),
  ])
  assert.deepEqual(METRIC_KEYS.map((key) => metricTextOf(tree, key)), ["15k", "3.6k", "135k", "90.0%", "60.0"])
  assert.equal(nodes.filter((n) => n.type === "metric").length, 0, "rolling view replaces ui.metric")
  for (const key of METRIC_KEYS) {
    const textNode = walk(metricGroupOf(tree, key)).find((n) => n.type === "text")
    assert.ok(textNode, `${key} renders text`)
    assert.equal(textNode.props.size, 12)
    assert.equal(textNode.props.color, "text-strong")
    assert.equal(textNode.props.tabular, true)
    assert.equal(textNode.props.mono, undefined, "metric has no mono prop")
  }
  const metricTexts = METRIC_KEYS.map((key) => metricTextOf(tree, key))
  assert.ok(!metricTexts.some((text) => text.includes("/")), "input and output are separate")

  const icons = nodes.filter((n) => n.type === "icon").map((n) => n.name)
  assert.deepEqual(icons, ["oc-token-stat:input", "oc-token-stat:output", "oc-token-stat:speed"])
  for (const icon of nodes.filter((n) => n.type === "icon")) {
    assert.equal(icon.props.size, 12)
    if (icon.name === "oc-token-stat:speed") {
      assert.equal(icon.props.color, "status-warning", "speed icon is always gold")
    } else {
      assert.equal(icon.props.color, "icon-base")
      assert.equal(icon.props.hoverGroupColor, "icon-strong", "leading icons brighten on capsule hover")
    }
  }

  // Unchanged formatted text keeps the exact same rendered text and schedules
  // no roll ticks even when raw state changes slightly.
  const mutated = preparePerformance([
    {
      ...message,
      tokens: { ...message.tokens, output: 3_601 },
    },
  ])
  assert.notEqual(mutated.tps, corePerf.tps, "raw throughput actually changes")
  assert.equal(speedRef(mutated.tps), "60.0", "formatted throughput text is unchanged")
  message.tokens = { ...message.tokens, output: 3_601 }
  const rollTimersBefore = () => delays.filter((seconds) => seconds === 0.02).length
  const rollTimersAtStart = rollTimersBefore()
  handlers["session.usage.updated"]({ data: { sessionID: "s1" } })
  await sleep(220)
  assert.ok(delays.includes(0.04), "post-initial metric refresh still coalesces on the host task clock")
  assert.ok(
    !delays.includes(0.2),
    "an idle post-initial update publishes on the leading edge without waiting a full 200ms cadence",
  )
  await sleep(300)
  const unchangedTree = slot.render(view, { sessionId: "s1" })
  assert.deepEqual(
    METRIC_KEYS.map((key) => metricTextOf(unchangedTree, key)),
    ["15k", "3.6k", "135k", "90.0%", "60.0"],
  )
  assert.equal(rollTimersBefore(), rollTimersAtStart, "unchanged formatted text schedules no roll ticks")

  const ring = nodes.find((n) => n.type === "progressCircle")
  assert.ok(ring)
  assert.equal(ring.props.size, 14)
  assert.equal(ring.props.percentage, 90)
  assert.equal(ring.props.track, "border-weak")
  assert.equal(ring.props.progress, "icon-base")
  assert.equal(nodes.filter((n) => n.type === "box").length, 0, "no live dot box in historical state")

  // Burst of related events within the 40ms window produces only one timer.
  const beforeBurst = delays.length
  handlers["session.usage.updated"]({ data: { sessionID: "s1" } })
  handlers["session.usage.updated"]({ data: { sessionID: "s1" } })
  handlers["session.usage.recorded"]({ data: { sessionID: "s1" } })
  assert.equal(delays.length, beforeBurst + 1)
  assert.equal(delays.at(-1), 0.04)
  await sleep(160)

  // A failed refresh keeps last good data and retries after 3s on the host task clock.
  state.fail = true
  handlers["session.usage.updated"]({ data: { sessionID: "s1" } })
  await sleep(180)
  assert.equal(delays.at(-1), 3, "retry uses a 3s host task delay")
  assert.ok(slot.render(view, { sessionId: "s1" }), "last good numbers stay visible after failure")
  state.fail = false

  // A reconnect forces a full read; an empty tree hides the whole capsule.
  message.tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
  harness.reconnect(true)
  assert.ok(
    await waitFor(() => slot.render(view, { sessionId: "s1" }) === null, 5_000),
    "post-initial summary update publishes on the throttled 200ms cadence",
  )
  assert.equal(slot.render(view, { sessionId: "s1" }), null)

  // Disposal cancels pending work and stops future event-driven refreshes.
  handlers["session.usage.updated"]({ data: { sessionID: "s1" } })
  const requestsBeforeDispose = requests.length
  harness.dispose()
  await sleep(180)
  assert.equal(requests.length, requestsBeforeDispose, "pending timer was cancelled")
  const scheduled = delays.length
  harness.reconnect(true)
  handlers["session.usage.updated"]({ data: { sessionID: "s1" } })
  assert.equal(delays.length, scheduled)
  assert.equal(harness.activeTimers(), 0, "dispose cancels every host task timer")
})

test("GUI output includes reasoning and cache rate uses raw token totals", async (t) => {
  const message = {
    id: "m1",
    type: "assistant",
    tokens: { input: 186_125, output: 10_983, reasoning: 24_724, cache: { read: 2_466_816, write: 0 } },
    time: { created: 1_000, streamed: 61_000 },
  }
  const harness = createHarness(() => [message])
  t.after(() => harness.dispose())
  const { slot, view } = harness
  slot.render(view, { sessionId: "s1" })
  assert.ok(
    await waitFor(() => {
      const tree = slot.render(view, { sessionId: "s1" })
      return tree && metricTextOf(tree, "token-output") === "36k"
    }, 2_000),
    "capsule renders from the summary",
  )
  const tree = slot.render(view, { sessionId: "s1" })
  assert.equal(metricTextOf(tree, "token-output"), "36k", "output sums output and reasoning before formatting")
  assert.equal(metricTextOf(tree, "token-cache-rate"), "93.0%", "hit rate rounds the raw cache share, not formatted tokens")
})

test("GUI capsule fades in and slides right on first appearance and cancels reveal on switch or reduced motion", async (t) => {
  const message = {
    id: "m1",
    type: "assistant",
    tokens: { input: 15_000, output: 3_600, reasoning: 0, cache: { read: 135_000, write: 0 } },
    time: { created: 1_000, streamed: 61_000 },
  }
  const harness = createHarness(() => [message])
  t.after(() => harness.dispose())
  const { slot, view } = harness
  slot.render(view, { sessionId: "s1" })
  let entering
  assert.ok(
    await waitFor(() => {
      const tree = slot.render(view, { sessionId: "s1" })
      if (!tree || !tree.children || !tree.children[0] || tree.children[0].type !== "box") return false
      entering = tree
      return true
    }, 2_000),
    "first appearance renders through the reveal wrapper",
  )
  assert.equal(entering.type, "row")
  assert.equal(entering.props.align, "center")
  assert.equal(entering.props.mb, 2, "reveal root row keeps the 2pt bottom gap")
  assert.notEqual(entering.props.clip, true, "reveal does not clip the capsule height")
  assert.equal(entering.props.h, undefined, "reveal does not animate height")
  const revealBox = entering.children[0]
  assert.equal(revealBox.type, "box")
  assert.equal(revealBox.children[0].type, "frame", "capsule frame stays at its full fixed height inside")
  assert.equal(revealBox.children[0].props.h, 32)
  assert.ok(revealBox.props.opacity >= 0 && revealBox.props.opacity <= 1)
  const revealOffset = revealBox.props.offset
  assert.ok(revealOffset, "reveal carries a horizontal slide offset")
  assert.equal(revealOffset.y, 0, "reveal has no vertical offset")
  assert.ok(revealOffset.x < 0 && revealOffset.x >= -18, "reveal starts left of its final position")
  const firstOpacity = revealBox.props.opacity
  const firstSlide = revealOffset.x
  let faded = false
  let slidRight = false
  let settled
  assert.ok(
    await waitFor(() => {
      const tree = slot.render(view, { sessionId: "s1" })
      if (!tree) return false
      if (tree.children[0].type === "frame") {
        settled = tree
        return true
      }
      const box = tree.children[0].props
      if (box.opacity > firstOpacity) faded = true
      if (box.offset && box.offset.x > firstSlide) slidRight = true
      return false
    }, 3_500),
    "reveal reaches the resting capsule tree",
  )
  assert.ok(faded, "capsule opacity increases before settling")
  assert.ok(slidRight, "capsule slides right toward its final position")
  assert.equal(settled.props.align, "center")
  assert.equal(settled.props.mb, 2, "resting root row keeps the 2pt bottom gap")
  assert.equal(settled.children.length, 1)
  assert.equal(settled.children[0].type, "frame")
  assert.equal(rollingBoxesOf(settled).length, 0, "entrance does not roll the numbers")
  assert.ok(harness.waits.length >= 6, "reveal frames are driven by the host frame clock")

  // Reduced motion skips the reveal entirely.
  const still = createHarness(() => [message])
  t.after(() => still.dispose())
  still.view.reducedMotion = true
  still.slot.render(still.view, { sessionId: "s1" })
  let reduced
  assert.ok(
    await waitFor(() => {
      const tree = still.slot.render(still.view, { sessionId: "s1" })
      if (!tree || metricTextOf(tree, "token-speed") !== "60.0") return false
      reduced = tree
      return true
    }, 2_000),
    "reduced-motion capsule renders",
  )
  assert.equal(reduced.children[0].type, "frame", "reduced motion mounts the resting capsule directly")
  assert.equal(reduced.props.mb, 2, "reduced-motion root row keeps the 2pt bottom gap")
  assert.equal(still.waits.length, 0, "reduced motion schedules no reveal frames")

  // Switching sessions mid-reveal cancels the frame loop.
  const moving = createHarness(() => [message])
  t.after(() => moving.dispose())
  moving.slot.render(moving.view, { sessionId: "s1" })
  assert.ok(
    await waitFor(() => {
      const tree = moving.slot.render(moving.view, { sessionId: "s1" })
      return tree && tree.children[0] && tree.children[0].type === "box"
    }, 2_000),
    "capsule is mid-reveal before the switch",
  )
  assert.equal(moving.slot.render(moving.view, { sessionId: "s2" }), null, "switching session hides the old capsule")
  const waitsBeforeSwitch = moving.waits.length
  await sleep(10)
  assert.equal(moving.waits.length, waitsBeforeSwitch, "the reveal frame loop stopped after the switch")
  assert.equal(moving.activeTimers(), 1, "only the new session refresh timer remains")
  moving.dispose()
  assert.equal(moving.activeTimers(), 0, "dispose cleans the remaining timer")
})

test("GUI live TPS and completion snap numbers on the 200ms throttle with no shape-changing layout", async (t) => {
  const base = {
    id: "m1",
    type: "assistant",
    tokens: { input: 15_000, output: 3_600, reasoning: 0, cache: { read: 135_000, write: 0 } },
    time: { created: 1_000, streamed: 61_000 },
  }
  let serverMessages = [base]
  const harness = createHarness(() => serverMessages)
  t.after(() => harness.dispose())
  const { slot, view, handlers } = harness
  view.reducedMotion = true

  assert.deepEqual(
    Object.keys(handlers).sort(),
    [
      "session.created",
      "session.deleted",
      "session.moved",
      "session.forked",
      "session.updated",
      "session.usage.recorded",
      "session.usage.updated",
      "session.compaction.",
      "session.revert.",
      "session.execution.",
      "session.step.",
      "session.idle",
      "session.status",
      "session.reasoning.",
      "session.retry.scheduled",
      "session.text.delta",
      "session.tool.",
      "server.connected",
    ].sort(),
    "consolidated event subscriptions",
  )
  assert.equal(
    handlers["session.tool.input.delta"],
    undefined,
    "tool input deltas are covered only by the session.tool. prefix subscription",
  )

  const speedOf = (tree) => metricTextOf(tree, "token-speed")
  const speedValueOf = (tree) => parseFloat(speedOf(tree))
  const boxesOf = (tree) => walk(tree).filter((n) => n.type === "box")
  const speedIconOf = (tree) =>
    walk(tree).find((n) => n.type === "icon" && n.name === "oc-token-stat:speed")

  slot.render(view, { sessionId: "s1" })
  assert.ok(
    await waitFor(() => {
      const candidate = slot.render(view, { sessionId: "s1" })
      return candidate && candidate.children[0] && candidate.children[0].type === "frame"
    }),
    "initial ready state settles into the resting capsule",
  )
  let tree = slot.render(view, { sessionId: "s1" })
  assert.equal(speedOf(tree), "60.0", "historical TPS before streaming keeps one decimal")
  assert.equal(speedValueOf(tree), 60, "historical speed metric value")
  assert.equal(speedIconOf(tree).props.color, "status-warning", "speed icon is gold before streaming")
  assert.equal(boxesOf(tree).length, 0, "no box/dot before streaming")

  // Wait past the presentation cadence so the first stream delta is an idle
  // leading-edge update rather than a throttled update.
  await sleep(250)

  // Real stream event sequence: started -> first-token -> five 40-byte delta
  // batches spaced 200ms apart (800ms span, 200 bytes total).
  fire(harness, "session.step.started", {
    data: { sessionID: "s1", assistantMessageID: "m2", started: 100_000 },
    created: 100_000,
  })
  fire(harness, "session.step.first-token", {
    data: { sessionID: "s1", assistantMessageID: "m2" },
    created: 100_100,
  })
  fire(harness, "session.step.streamed", {
    data: { sessionID: "s1", assistantMessageID: "m2", eventCreated: 100_150 },
  })
  const delta = "x".repeat(40)
  const deltaTimes = [100_200, 100_400, 100_600, 100_800, 101_000]
  for (let index = 0; index < deltaTimes.length; index++) {
    const created = deltaTimes[index]
    fire(harness, "session.text.delta", {
      id: `delta-${created}`,
      data: { sessionID: "s1", assistantMessageID: "m2", delta },
      created,
    })
    if (index === 0) {
      // After an idle period the first delta publishes on the leading edge,
      // but a single 40-byte sample is below the live TPS minimum, so the
      // rendered value is still the historical 60.0.
      assert.ok(
        !harness.delays.includes(0.2),
        "an idle stream event publishes on the leading edge instead of scheduling a full cadence timer",
      )
      assert.equal(
        speedOf(slot.render(view, { sessionId: "s1" })),
        "60.0",
        "live TPS keeps the historical value until enough streaming bytes arrive",
      )
    }
    if (index < deltaTimes.length - 1) await sleep(200)
  }
  // A replayed delta ID must not inflate the estimate.
  fire(harness, "session.text.delta", {
    id: "delta-101000",
    data: { sessionID: "s1", assistantMessageID: "m2", delta },
    created: 101_000,
  })
  await sleep(200)

  let liveTree
  assert.ok(
    await waitFor(() => {
      const candidate = slot.render(view, { sessionId: "s1" })
      if (!candidate || speedOf(candidate) !== "50.0") return false
      liveTree = candidate
      return true
    }, 8_000),
    "live TPS updates dynamically while streaming",
  )
  assert.equal(speedOf(liveTree), "50.0", "live TPS uses streaming deltas, not historical 60.0")
  assert.equal(speedValueOf(liveTree), 50, "live speed metric value preserves the decrease")
  assert.equal(speedValueOf(liveTree) < 60, true, "live TPS snaps down to the real streaming value")
  assert.equal(rollingBoxesOf(liveTree).length, 0, "live TPS renders static cells")
  assert.equal(speedIconOf(liveTree).props.color, "status-warning")
  assert.equal(boxesOf(liveTree).length, 0, "no live dot/box while live TPS is active")

  // Completed provider usage arrives as the step ends.
  serverMessages = [
    base,
    {
      id: "m2",
      type: "assistant",
      tokens: { input: 0, output: 1_000, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 100_000, firstToken: 100_100, streamed: 101_200, completed: 101_600 },
    },
  ]
  fire(harness, "session.step.ended", {
    data: { sessionID: "s1", assistantMessageID: "m2" },
    created: 101_500,
  })

  // Step completion emits a performance update through the throttle and an
  // HTTP refresh 40ms later. Depending on the cadence phase, the leading edge
  // may publish the cleared-live/historical value immediately, but the fresh
  // HTTP summary (75.3) can never appear synchronously inside the event.
  const immediateAfterCompletion = speedOf(slot.render(view, { sessionId: "s1" }))
  assert.ok(
    immediateAfterCompletion === "50.0" || immediateAfterCompletion === "60.0",
    "completion does not publish the refreshed historical value synchronously",
  )
  assert.notEqual(immediateAfterCompletion, "75.3")

  let settled
  assert.ok(
    await waitFor(() => {
      const candidate = slot.render(view, { sessionId: "s1" })
      if (!candidate) return false
      if (speedOf(candidate) !== "75.3" || boxesOf(candidate).length !== 0) return false
      settled = candidate
      return true
    }, 8_000),
    "throughput settles to historical TPS",
  )
  assert.equal(speedOf(settled), "75.3")
  assert.equal(speedValueOf(settled), 75.3, "settled metric value matches formatted historical TPS")
  assert.equal(speedValueOf(settled) > 50, true, "settled TPS snaps up to the historical value")
  assert.equal(rollingBoxesOf(settled).length, 0, "settled state renders static text")
  assert.equal(
    harness.delays.filter((seconds) => seconds === 0.02).length,
    0,
    "no number roll frames are scheduled",
  )
  assert.equal(metricTextOf(settled, "token-output"), "4.6k")
  assert.equal(parseFloat(metricTextOf(settled, "token-output")), 4.6)
  assert.equal(speedIconOf(settled).props.color, "status-warning")
  assert.equal(boxesOf(settled).length, 0)
})
test("GUI all five numbers push horizontally only on shape changes on the 200ms throttle", async (t) => {
  const base = {
    id: "m1",
    type: "assistant",
    tokens: { input: 15_000, output: 3_600, reasoning: 0, cache: { read: 135_000, write: 0 } },
    time: { created: 1_000, streamed: 61_000 },
  }
  let serverMessages = [base]
  const harness = createHarness(() => serverMessages)
  t.after(() => harness.dispose())
  const { slot, view, handlers } = harness
  view.reducedMotion = true

  slot.render(view, { sessionId: "s1" })
  assert.ok(
    await waitFor(() => {
      const tree = slot.render(view, { sessionId: "s1" })
      return (
        tree &&
        tree.children[0] &&
        tree.children[0].type === "frame" &&
        metricTextOf(tree, "token-speed") === "60.0"
      )
    }, 6_000),
    "first ready state renders",
  )
  const initial = slot.render(view, { sessionId: "s1" })
  const initialTexts = ["15k", "3.6k", "135k", "90.0%", "60.0"]
  const targetTexts = ["30k", "10k", "200k", "87.0%", "167"]
  assert.deepEqual(METRIC_KEYS.map((key) => metricTextOf(initial, key)), initialTexts)
  assert.equal(rollingBoxesOf(initial).length, 0, "initial ready state snaps without rolling")

  // Only output (3.6k -> 10k) and speed (60.0 -> 167) change shape: they run
  // the 35-frame horizontal layout roll. Input, cache-read and rate keep their
  // shape and snap immediately, while the layoutOnly ring stays at the new rate.
  const tokenMessage = (input, output, read) => [
    { ...base, tokens: { input, output, reasoning: 0, cache: { read, write: 0 } } },
  ]
  const rawTargetRate = (200_000 / 230_000) * 100
  serverMessages = tokenMessage(30_000, 10_000, 200_000)
  handlers["session.usage.updated"]({ data: { sessionID: "s1" } })
  let mid
  assert.ok(
    await waitFor(() => {
      const tree = slot.render(view, { sessionId: "s1" })
      if (!tree) return false
      const outputBoxes = rollingBoxesOf(metricGroupOf(tree, "token-output"))
      const speedBoxes = rollingBoxesOf(metricGroupOf(tree, "token-speed"))
      if (!outputBoxes.length || !speedBoxes.length) return false
      mid = tree
      return true
    }, 4_000),
    "shape-changing metrics animate the horizontal layout push",
  )
  for (const key of ["token-output", "token-speed"]) {
    const boxes = rollingBoxesOf(metricGroupOf(mid, key))
    assert.ok(boxes.length > 0, `${key} uses clipped horizontal layout columns`)
    for (const box of boxes) {
      assert.equal(box.props.clip, true, `${key} column is clipped`)
      assert.equal(box.props.h, 16, `${key} column has fixed height`)
    }
  }
  const layoutOffsets = [
    ...pinnedGlyphsOf(metricGroupOf(mid, "token-output")),
    ...pinnedGlyphsOf(metricGroupOf(mid, "token-speed")),
  ].map((glyph) => glyph.props.offset.y)
  assert.ok(layoutOffsets.some((y) => y === 0), "old glyphs stay visible during the layout phase")
  assert.ok(
    layoutOffsets.every((y) => y === 0 || Math.abs(y) === 16),
    "horizontal-only layout roll has no intermediate vertical glyph offsets",
  )
  for (const key of ["token-input", "token-cache-read", "token-cache-rate"]) {
    assert.equal(rollingBoxesOf(metricGroupOf(mid, key)).length, 0, `${key} renders static cells during layout roll`)
  }
  assert.equal(metricTextOf(mid, "token-input"), "30k", "same-shape input snaps immediately")
  assert.equal(metricTextOf(mid, "token-cache-read"), "200k", "same-shape cache-read snaps immediately")
  assert.equal(metricTextOf(mid, "token-cache-rate"), "87.0%", "same-shape cache-rate snaps immediately")
  const midRing = walk(mid).find((node) => node.type === "progressCircle")
  assert.ok(midRing, "ring renders during the layout roll")
  assert.ok(
    Math.abs(midRing.props.percentage - rawTargetRate) < 1e-9,
    "layoutOnly roll keeps the ring at the new static rate instead of interpolating",
  )

  // After the layout phase (~200ms) the new texts are settled and the roll
  // continues its fixed 35-frame (~700ms) settle window.
  assert.ok(
    await waitFor(() => {
      const tree = slot.render(view, { sessionId: "s1" })
      return (
        tree && rollingBoxesOf(tree).length === 0 &&
        JSON.stringify(METRIC_KEYS.map((key) => metricTextOf(tree, key))) === JSON.stringify(targetTexts)
      )
    }, 2_000),
    "layout phase settles to the exact target texts",
  )
  assert.ok(
    await waitFor(
      () => harness.delays.filter((seconds) => seconds === 0.02).length === 35 &&
        harness.activeTimers() === 0,
      3_000,
    ),
    "shape-changing layout roll runs through all 35 frames",
  )
  assert.equal(
    harness.delays.filter((seconds) => seconds === 0.02).length,
    35,
    "20ms frames cover the 35-frame 700ms layout roll",
  )

  // Successive same-shape publishes snap immediately with no additional roll
  // frames. Inside the 200ms cadence they share one leading-edge throttle timer.
  const secondTexts = ["40k", "20k", "250k", "86.2%", "333"]
  const thirdTexts = ["50k", "30k", "300k", "85.7%", "500"]
  const delaysBeforeSecond = harness.delays.length
  serverMessages = tokenMessage(40_000, 20_000, 250_000)
  handlers["session.usage.updated"]({ data: { sessionID: "s1" } })
  assert.ok(
    await waitFor(() => {
      const tree = slot.render(view, { sessionId: "s1" })
      return tree && JSON.stringify(METRIC_KEYS.map((key) => metricTextOf(tree, key))) === JSON.stringify(secondTexts)
    }, 2_000),
    "second update snaps immediately",
  )
  assert.ok(
    !harness.delays.slice(delaysBeforeSecond).includes(0.2),
    "an idle update publishes on the leading edge without waiting the full 200ms cadence",
  )
  const delaysBeforeThird = harness.delays.length
  serverMessages = tokenMessage(50_000, 30_000, 300_000)
  handlers["session.usage.updated"]({ data: { sessionID: "s1" } })
  assert.ok(
    await waitFor(
      () =>
        harness.delays
          .slice(delaysBeforeThird)
          .some((seconds) => seconds > 0 && seconds <= 0.2 && seconds !== 0.04),
      2_000,
    ),
    "a consecutive update inside the 200ms cadence schedules one timer for the remaining time",
  )
  assert.ok(
    await waitFor(() => {
      const tree = slot.render(view, { sessionId: "s1" })
      return tree && JSON.stringify(METRIC_KEYS.map((key) => metricTextOf(tree, key))) === JSON.stringify(thirdTexts)
    }, 2_000),
    "third update snaps after the throttle timer",
  )
  const settled3 = slot.render(view, { sessionId: "s1" })
  assert.deepEqual(METRIC_KEYS.map((key) => metricTextOf(settled3, key)), thirdTexts)
  assert.equal(rollingBoxesOf(settled3).length, 0, "settled state has no rolling columns")
  assert.equal(
    harness.delays.filter((seconds) => seconds === 0.02).length,
    35,
    "same-shape updates schedule no additional roll frames",
  )

  // The retained pure view in gui/capsule.js: horizontal push only, no vertical roll.
  const capsule = loadCapsuleView()
  assert.equal(capsule.formatSpeed(52), "52.0", "two-digit integer TPS keeps one decimal")
  assert.equal(capsule.formatSpeed(60), "60.0")
  assert.equal(capsule.formatSpeed(5), "5.0", "single-digit integer TPS keeps one decimal")
  assert.equal(capsule.formatSpeed(52.06), "52.1")
  assert.equal(capsule.formatSpeed(100), "100", "TPS >= 100 stays integer")
  assert.equal(capsule.formatSpeed(167.4), "167", "TPS >= 100 rounds to integer")
  const viewData = {
    summary: {
      total: 280_000,
      tokens: { input: 30_000, output: 10_000, reasoning: 0, cache: { read: 200_000, write: 20_000 } },
      cacheRate: 200_000 / 250_000,
    },
    performance: { tps: 167 },
  }
  const staticTree = capsule.tokenCapsule(viewData)
  assert.deepEqual(
    METRIC_KEYS.map((key) => metricTextOf(staticTree, key)),
    ["30k", "10k", "200k", "80.0%", "167"],
    "pure view renders exact texts without roll data",
  )
  assert.equal(rollingBoxesOf(staticTree).length, 0, "pure view stays static without roll data")
  assert.equal(staticTree.props.mb, 2, "pure view non-reveal root row adds the 2pt bottom gap")
  const revealTree = capsule.tokenCapsule(viewData, undefined, 0.5)
  assert.equal(revealTree.props.mb, 2, "pure view reveal root row adds the 2pt bottom gap")

  const reasoningData = {
    summary: {
      total: 2_688_648,
      tokens: { input: 186_125, output: 10_983, reasoning: 24_724, cache: { read: 2_466_816, write: 0 } },
      cacheRate: 2_466_816 / (186_125 + 2_466_816),
    },
    performance: { tps: 102 },
  }
  const reasoningTree = capsule.tokenCapsule(reasoningData)
  assert.deepEqual(
    METRIC_KEYS.map((key) => metricTextOf(reasoningTree, key)),
    ["186k", "36k", "2.5m", "93.0%", "102"],
    "output includes reasoning and hit rate rounds the raw cache share",
  )

  const SAFETY = 3
  const speedTree = (from, to, tps, direction, progress = 0.25) =>
    capsule.tokenCapsule(
      { summary: viewData.summary, performance: { tps } },
      {
        from: { "token-speed": from },
        to: { "token-speed": to },
        dir: { "token-speed": direction },
        progress,
      },
    )
  const midpoint = LAYOUT_PHASE / 2
  const oldWidth = metricGroupOf(speedTree("52.0", "164", 164, "up", 0), "token-speed").props.w
  const newWidth = metricGroupOf(speedTree("52.0", "164", 164, "up", LAYOUT_PHASE), "token-speed").props.w
  assert.equal(oldWidth, 25.2 + SAFETY * 2, "roll starts at the exact old metric width plus gutters")
  assert.equal(newWidth, 21.6 + SAFETY * 2, "roll settles at the exact new metric width plus gutters")

  // First phase: horizontal column-width push with vertically still glyphs.
  // For the pure view roll this occupies progress < LAYOUT_PHASE (200ms of 700ms).
  const growMid = speedTree("52.0", "164", 164, "up", midpoint)
  const growMidGroup = metricGroupOf(growMid, "token-speed")
  assert.ok(
    near(growMidGroup.props.w, (oldWidth + newWidth) / 2),
    "push midpoint is halfway through the horizontal width change",
  )
  const growBoxes = rollingBoxesOf(growMidGroup)
  assert.equal(growBoxes.length, 5, "52.0 -> 164 uses three integer columns, the decimal column and the old fractional column")
  for (const box of growBoxes) {
    assert.equal(box.props.clip, true, "horizontal column is clipped")
    assert.equal(box.props.h, 16, "horizontal column has fixed height")
  }
  const growOffsets = pinnedGlyphsOf(growMidGroup).map((glyph) => glyph.props.offset.y)
  assert.ok(growOffsets.some((y) => y === 0), "old glyphs stay visible at zero vertical offset")
  assert.ok(growOffsets.every((y) => y === 0 || Math.abs(y) === 16), "no intermediate vertical glyph offsets")
  assert.equal(
    rollingBoxesOf(metricGroupOf(speedTree("52.0", "164", 164, "up", LAYOUT_PHASE), "token-speed")).length,
    0,
    "shape change settles directly at the layout phase",
  )
  assert.equal(
    metricTextOf(speedTree("52.0", "164", 164, "up", LAYOUT_PHASE), "token-speed"),
    "164",
    "settled 3-digit TPS text is exact",
  )
  assert.equal(metricTextOf(speedTree("52.0", "164", 164, "up", 1), "token-speed"), "164", "settled shape stays exact at 1")

  const shrinkMid = speedTree("164", "52.0", 52, "down", midpoint)
  assert.ok(
    near(metricGroupOf(shrinkMid, "token-speed").props.w, (oldWidth + newWidth) / 2),
    "164 -> 52.0 pulls following content horizontally during the layout phase",
  )
  assert.equal(
    metricTextOf(speedTree("164", "52.0", 52, "down", LAYOUT_PHASE), "token-speed"),
    "52.0",
    "settled 2-digit TPS keeps one decimal",
  )
  assert.equal(rollingBoxesOf(metricGroupOf(shrinkMid, "token-speed")).length, 5, "164 -> 52.0 has three integer columns, decimal column and new fractional column")

  const decimalUp = speedTree("9.9", "10.0", 10, "up", midpoint)
  const decimalGroup = metricGroupOf(decimalUp, "token-speed")
  assert.equal(rollingBoxesOf(decimalGroup).length, 3, "9.9 -> 10.0 uses three horizontal columns")
  assert.equal(textContentOf(decimalGroup.children[2]), ".", "existing decimal point stays in its own column")

  // Same-shape values immediately show the new static text at any roll progress.
  const sameStart = speedTree("167", "185", 185, "up", 0)
  assert.equal(rollingBoxesOf(sameStart).length, 0, "same-shape value has no rolling columns")
  assert.equal(metricTextOf(sameStart, "token-speed"), "185", "same-shape value shows the new text at roll progress 0")
  const sameMid = speedTree("167", "185", 185, "up", 0.75)
  assert.equal(rollingBoxesOf(sameMid).length, 0, "same-shape mid-roll value has no rolling columns")
  assert.equal(metricTextOf(sameMid, "token-speed"), "185", "same-shape value keeps showing the new text during the roll")
  assert.equal(metricTextOf(speedTree("167", "185", 185, "up", 1), "token-speed"), "185", "same-shape value stays exact at settlement")

  const suffixedTree = capsule.tokenCapsule(viewData, {
    from: { "token-input": "9.9k" },
    to: { "token-input": "10k" },
    dir: { "token-input": "up" },
    progress: midpoint,
  })
  const suffixedGroup = metricGroupOf(suffixedTree, "token-input")
  assert.equal(textContentOf(suffixedGroup.children.at(-1)), "k", "suffix stays separate from digit alignment")
  assert.equal(textContentOf(suffixedGroup.children[2]), ".", "removed decimal point has its own width column")

  const finishedTree = capsule.tokenCapsule(viewData, {
    from: {
      "token-input": "10k",
      "token-output": "3.6k",
      "token-cache-read": "50k",
      "token-cache-rate": "90.0%",
      "token-speed": "60.0",
    },
    to: {
      "token-input": "30k",
      "token-output": "10k",
      "token-cache-read": "200k",
      "token-cache-rate": "80.0%",
      "token-speed": "167",
    },
    dir: {
      "token-input": "up",
      "token-output": "up",
      "token-cache-read": "up",
      "token-cache-rate": "down",
      "token-speed": "up",
    },
    progress: 1,
  })
  assert.equal(rollingBoxesOf(finishedTree).length, 0, "progress 1 falls back to static text")
  assert.ok(
    Math.abs(metricGroupOf(finishedTree, "token-cache-read").props.w - (28.4 + SAFETY * 2)) < 1e-9,
    "roll settles at the exact new metric width",
  )
  assert.deepEqual(
    METRIC_KEYS.map((key) => metricTextOf(finishedTree, key)),
    ["30k", "10k", "200k", "80.0%", "167"],
  )
})
