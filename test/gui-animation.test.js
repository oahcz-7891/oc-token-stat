import test from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import vm from "node:vm"

const capsuleSource = await readFile(new URL("../gui/capsule.js", import.meta.url), "utf8")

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

function loadCapsule() {
  const ui = createUi()
  const module = { exports: {} }
  vm.runInNewContext(
    capsuleSource,
    {
      module,
      exports: module.exports,
      require(name) {
        if (name === "@opencode/ui") return ui
        throw new Error(`Unexpected require: ${name}`)
      },
    },
    { filename: "gui/capsule.js" },
  )
  return module.exports
}

const capsule = loadCapsule()

function walk(node, out = []) {
  if (!node || typeof node !== "object") return out
  out.push(node)
  if (Array.isArray(node.children)) for (const child of node.children) walk(child, out)
  return out
}

function metricGroupOf(tree, key) {
  return walk(tree).find((node) => node.type === "row" && node.props && node.props.key === key)
}

function glyphWidth(ch) {
  if (!ch) return 0
  if (ch === "." || ch === ",") return 3.6
  if (ch === "%") return 10.6
  if (ch === "-") return 4.4
  if (ch === "m") return 10.0
  if (ch === "k") return 6.8
  if (ch >= "0" && ch <= "9") return 7.2
  return 7.0
}

const round = (value) => Math.round(value * 1e6) / 1e6
const near = (a, b, tolerance = 1e-6) => Math.abs(a - b) <= tolerance
// 200ms horizontal push inside the 700ms layout roll.
const LAYOUT_PHASE = 2 / 7

// Small deterministic layout model of the pure capsule tree. Text advances can
// be inflated beyond glyphWidth to simulate fonts whose real text is wider
// than the approximate cell table.
function layoutMetric(group, naturalFactor = 1) {
  const leaves = []
  const naturalWidth = (text) => {
    let width = 0
    for (const char of text || "") width += glyphWidth(char) * naturalFactor
    return width
  }
  const measure = (node) => {
    if (node.type === "text") return naturalWidth(node.text)
    if (typeof (node.props && node.props.w) === "number") return node.props.w
    const children = node.children || []
    const gap = (node.props && node.props.gap) || 0
    const widths = children.map(measure)
    return widths.reduce((a, b) => a + b, 0) + gap * Math.max(0, children.length - 1)
  }
  const placeFlow = (node, x, y, clip, containerWidth, path) => {
    const props = node.props || {}
    const children = node.children || []
    if (!children.length) return
    if (children.every((child) => child.props && child.props.pin)) {
      children.forEach((child, index) => place(child, x, y, clip, path + "." + index))
      return
    }
    const gap = props.gap || 0
    const widths = children.map(measure)
    const total = widths.reduce((a, b) => a + b, 0) + gap * Math.max(0, children.length - 1)
    let cursor = x
    if (props.justify === "end") cursor = x + containerWidth - total
    else if (props.justify === "center") cursor = x + (containerWidth - total) / 2
    children.forEach((child, index) => {
      place(child, cursor, y, clip, path + "." + index)
      cursor += widths[index] + gap
    })
  }
  const place = (node, x, y, clip, path, forcedWidth) => {
    const props = node.props || {}
    if (node.type === "text") {
      const width = naturalWidth(node.text)
      const cell = forcedWidth === undefined ? width : forcedWidth
      leaves.push({
        text: node.text,
        path,
        x: x + (cell - width) / 2,
        y,
        w: width,
        h: 16,
        cellX: x,
        cellW: cell,
        clip,
      })
      return
    }
    let nextClip = clip
    if (props.clip === true) {
      nextClip = { x, y, w: props.w, h: props.h, parent: clip }
    }
    if (props.pin) {
      const childX = x + (props.pin.left || 0) + ((props.offset && props.offset.x) || 0)
      const childY = y + (props.pin.top || 0) + ((props.offset && props.offset.y) || 0)
      const childWidth = typeof props.w === "number" ? props.w : measure(node)
      const children = node.children || []
      if (children.length === 1 && children[0].type === "text") {
        place(children[0], childX, childY, nextClip, path + ".0", childWidth)
        return
      }
      placeFlow(node, childX, childY, nextClip, childWidth, path)
      return
    }
    const containerWidth = typeof props.w === "number" ? props.w : measure(node)
    placeFlow(node, x, y, nextClip, containerWidth, path)
  }
  place(group, 0, 0, null, "0")
  const clipped = leaves.map((leaf) => {
    let x0 = leaf.x
    let x1 = leaf.x + leaf.w
    let y0 = leaf.y
    let y1 = leaf.y + leaf.h
    let clip = leaf.clip
    while (clip) {
      x0 = Math.max(x0, clip.x)
      x1 = Math.min(x1, clip.x + clip.w)
      y0 = Math.max(y0, clip.y)
      y1 = Math.min(y1, clip.y + clip.h)
      clip = clip.parent
    }
    return { ...leaf, x0, x1, y0, y1, visibleW: x1 - x0, visibleH: y1 - y0 }
  })
  return { width: group.props.w, leaves: clipped }
}

function speedTree(from, to, progress, direction) {
  const target = parseFloat(to)
  const roll =
    to === undefined
      ? undefined
      : {
          from: { "token-speed": from },
          to: { "token-speed": to },
          dir: { "token-speed": direction },
          progress,
        }
  const shown = roll ? to : from
  return capsule.tokenCapsule(
    {
      summary: {
        total: 100_000,
        tokens: { input: 1_000, output: 1_000, reasoning: 0, cache: { read: 1_000, write: 0 } },
        cacheRate: 0.5,
      },
      performance: { tps: parseFloat(shown) ?? target },
    },
    roll,
  )
}

function visibleLeaves(tree, key, naturalFactor = 1, minVisible = 0.05) {
  const result = layoutMetric(metricGroupOf(tree, key), naturalFactor)
  return {
    width: result.width,
    leaves: result.leaves.filter((leaf) => leaf.visibleW > minVisible && leaf.visibleH > minVisible),
  }
}

function assertSameVisibleGlyphGeometry(actual, expected, label, tolerance = 1e-4) {
  assert.equal(actual.leaves.length, expected.leaves.length, `${label}: visible glyph count`)
  const actualChars = actual.leaves.map((leaf) => leaf.text).join("")
  const expectedChars = expected.leaves.map((leaf) => leaf.text).join("")
  assert.equal(actualChars, expectedChars, `${label}: visible glyph sequence`)
  for (let index = 0; index < actual.leaves.length; index++) {
    const a = actual.leaves[index]
    const e = expected.leaves[index]
    assert.ok(near(a.x + a.w / 2, e.x + e.w / 2, tolerance), `${label}: glyph ${index} center x ${a.x + a.w / 2} vs ${e.x + e.w / 2}`)
    assert.ok(near(a.y + a.h / 2, e.y + e.h / 2, tolerance), `${label}: glyph ${index} center y ${a.y + a.h / 2} vs ${e.y + e.h / 2}`)
  }
}

test("TPS roll geometry is continuous at start and settlement and moves only horizontally", () => {
  const cases = [
    ["95.4", "105", "up"],
    ["105", "88.7", "down"],
    ["99.9", "100", "up"],
    ["100", "99.9", "down"],
    ["9.9", "10.0", "up"],
    ["10.0", "9.9", "down"],
    ["167", "185", "up"],
    ["167", "120", "down"],
    ["164", "52.0", "down"],
    ["52.0", "164", "up"],
  ]

  const shapeOf = (text) => {
    const match = text.match(/^(\d+)(?:\.(\d+))?(.*)$/)
    return `${match[1].length}|${match[2] ? match[2].length : 0}|${match[2] !== undefined}|${match[3]}`
  }
  for (const [from, to, direction] of cases) {
    const sameShape = shapeOf(from) === shapeOf(to)
    const staticFrom = visibleLeaves(speedTree(from), "token-speed", 1.15)
    const staticTo = visibleLeaves(speedTree(to), "token-speed", 1.15)
    const rollStart = visibleLeaves(speedTree(from, to, 0, direction), "token-speed", 1.15)
    const rollEnd = visibleLeaves(
      speedTree(from, to, sameShape ? 1 : 0.999999, direction),
      "token-speed",
      1.15,
    )
    const expectedStart = sameShape ? staticTo : staticFrom

    assert.ok(near(rollStart.width, expectedStart.width), `${from}->${to}: roll start width matches expected start width`)
    assert.ok(near(rollEnd.width, staticTo.width), `${from}->${to}: roll end width matches static new width`)
    assertSameVisibleGlyphGeometry(
      rollStart,
      expectedStart,
      sameShape ? `${from}->${to} start shows new text immediately` : `${from}->${to} start`,
      1e-6,
    )
    assertSameVisibleGlyphGeometry(rollEnd, staticTo, `${from}->${to} settles`, 0.01)

    // At LAYOUT_PHASE (200ms of the 700ms roll) the horizontal layout is
    // complete and shape changes settle directly to the new value; earlier
    // glyphs never move vertically.
    const layoutBefore = visibleLeaves(speedTree(from, to, LAYOUT_PHASE - 0.001, direction), "token-speed", 1.15, 0)
    const layoutAfter = visibleLeaves(speedTree(from, to, LAYOUT_PHASE + 0.001, direction), "token-speed", 1.15, 0)
    assert.ok(Math.abs(layoutBefore.width - layoutAfter.width) < 0.2, `${from}->${to}: layout width continuous at layout phase`)
    assertSameVisibleGlyphGeometry(
      layoutAfter,
      staticTo,
      sameShape ? `${from}->${to} shows new text at layout phase` : `${from}->${to} settles at layout phase`,
      1e-6,
    )
    for (const leaf of [...layoutBefore.leaves, ...layoutAfter.leaves]) {
      assert.ok(near(leaf.y + leaf.h / 2, 8, 1e-6), `${from}->${to}: no vertical glyph motion`)
    }

    // Frame-by-frame continuity across the 35-frame layout roll (20ms each).
    const frames = []
    for (let step = 0; step < 35; step++) {
      const progress = step / 35
      const metric = layoutMetric(metricGroupOf(speedTree(from, to, progress, direction), "token-speed"), 1.15)
      frames.push({ progress, metric })
    }
    for (const frame of frames) {
      for (const leaf of frame.metric.leaves) {
        if (leaf.visibleW <= 0.05 || leaf.visibleH <= 0.05) continue
        assert.ok(near(leaf.y + leaf.h / 2, 8, 1e-6), `${from}->${to}: glyph stays vertically still at p=${frame.progress}`)
      }
    }
    for (let index = 1; index < frames.length; index++) {
      const prev = frames[index - 1]
      const next = frames[index]
      assert.ok(Math.abs(prev.metric.width - next.metric.width) <= 4, `${from}->${to}: width step ${index} is smooth`)
      if (prev.progress >= LAYOUT_PHASE || next.progress >= LAYOUT_PHASE) continue
      const prevByPath = new Map(prev.metric.leaves.map((leaf) => [leaf.path, leaf]))
      for (const leaf of next.metric.leaves) {
        if (leaf.visibleW <= 0.05 || leaf.visibleH <= 0.05) continue
        const before = prevByPath.get(leaf.path)
        if (!before || before.visibleW <= 0.05 || before.visibleH <= 0.05) continue
        assert.ok(Math.abs((leaf.x + leaf.w / 2) - (before.x + before.w / 2)) <= 4, `${from}->${to}: glyph x jump at frame ${index}`)
      }
    }
  }
})

test("shape-change roll keeps old glyphs still while layout pushes and avoids static width jumps", () => {
  const cases = [
    ["164", "52.0", "down"],
    ["52.0", "164", "up"],
    ["105", "88.7", "down"],
    ["9.9", "10.0", "up"],
  ]
  for (const [from, to, direction] of cases) {
    const beforeLayout = layoutMetric(metricGroupOf(speedTree(from, to, 0.2, direction), "token-speed"), 1.15)
    const changed = beforeLayout.leaves.filter((leaf) => leaf.visibleH > 0.05)
    assert.ok(changed.every((leaf) => near(leaf.y + leaf.h / 2, 8, 1e-9)), `${from}->${to}: no vertical glyph motion during layout phase`)
    const staticFrom = layoutMetric(metricGroupOf(speedTree(from), "token-speed"), 1.15).width
    const staticTo = layoutMetric(metricGroupOf(speedTree(to), "token-speed"), 1.15).width
    assert.ok(!near(staticFrom, staticTo) || from === "9.9", `${from}->${to}: exercises a width-changing shape`)

    const start = layoutMetric(metricGroupOf(speedTree(from, to, 0, direction), "token-speed"), 1.15)
    assert.ok(near(start.width, staticFrom), `${from}->${to}: no width jump at roll start`)
    const end = layoutMetric(metricGroupOf(speedTree(from, to, 1, direction), "token-speed"), 1.15)
    assert.ok(near(end.width, staticTo), `${from}->${to}: no width jump at settlement`)
  }
})

test("cache-read and cache-rate never overlap even with wider real font metrics", () => {
  const dataFor = (read, rate) => ({
    summary: {
      total: read + 1_000,
      tokens: { input: 1_000, output: 1_000, reasoning: 0, cache: { read, write: 0 } },
      cacheRate: rate / 100,
    },
    performance: { tps: 100 },
  })
  const pairs = [
    { fromRead: "13.8m", toRead: "14.7m", fromRate: "95.4%", toRate: "96.5%", read: 14_700_000, rate: 96.5 },
    { fromRead: "987k", toRead: "14.7m", fromRate: "9.9%", toRate: "96.5%", read: 14_700_000, rate: 96.5 },
    { fromRead: "999k", toRead: "1.5m", fromRate: "99.9%", toRate: "100.0%", read: 1_500_000, rate: 100 },
    { fromRead: "52.0k", toRead: "164k", fromRate: "95.5%", toRate: "96.5%", read: 164_000, rate: 96.5 },
    { fromRead: "14.7m", toRead: "9.9m", fromRate: "96.5%", toRate: "9.9%", read: 9_900_000, rate: 9.9 },
  ]
  const progresses = [0, 0.1, 0.25, 0.4, 0.5, 0.6, 0.75, 0.9, 0.999, 1]
  const naturalFactors = [1, 1.5]
  for (const pair of pairs) {
    const roll = (progress) => ({
      from: { "token-cache-read": pair.fromRead, "token-cache-rate": pair.fromRate },
      to: { "token-cache-read": pair.toRead, "token-cache-rate": pair.toRate },
      dir: { "token-cache-read": "up", "token-cache-rate": "up" },
      progress,
    })
    for (const progress of progresses) {
      const data = progress >= 1 ? dataFor(pair.read, pair.rate) : dataFor(pair.read, pair.rate)
      const tree = capsule.tokenCapsule(data, progress >= 1 ? roll(1) : roll(progress))
      for (const factor of naturalFactors) {
        const prev = layoutMetric(metricGroupOf(tree, "token-cache-read"), factor)
        const next = layoutMetric(metricGroupOf(tree, "token-cache-rate"), factor)
        const prevLeaves = prev.leaves.filter((leaf) => leaf.visibleW > 0.01 && leaf.visibleH > 0.01)
        const nextLeaves = next.leaves.filter((leaf) => leaf.visibleW > 0.01 && leaf.visibleH > 0.01)
        assert.ok(prevLeaves.length > 0 && nextLeaves.length > 0)
        const prevMax = Math.max(...prevLeaves.map((leaf) => leaf.x1))
        // Group gap between the two metrics is 6px; next metric starts after it.
        const nextStart = prev.width + 6
        const nextMin = Math.min(...nextLeaves.map((leaf) => nextStart + leaf.x0))
        assert.ok(prevMax < nextMin, `${pair.fromRead}->${pair.toRead} p=${progress} f=${factor}: cache-read ink ${prevMax} overlaps cache-rate ink ${nextMin}`)

        if (progress === 0 || progress === 1) {
          // Static/near-static text must sit fully inside its own metric envelope,
          // proving the metric itself is not clipped or truncated.
          for (const [metricName, metric, layout] of [["read", metricGroupOf(tree, "token-cache-read"), prev], ["rate", metricGroupOf(tree, "token-cache-rate"), next]]) {
            assert.notEqual(metric.props.clip, true, `${metricName}: metric wrapper is not a hard clip`)
            for (const leaf of layout.leaves.filter((item) => item.visibleH > 0.05)) {
              assert.ok(leaf.x >= -1e-6 && leaf.x + leaf.w <= layout.width + 1e-6, `${metricName} p=${progress} f=${factor}: glyph "${leaf.text}" is truncated or outside its envelope`)
            }
          }
        }
      }
    }
  }
})

test("horizontal-only roll pushes layout over the layout phase and shows same-shape values immediately", () => {
  const pinnedOffsets = (tree, key) =>
    walk(metricGroupOf(tree, key))
      .filter((node) => node.props && node.props.pin && node.props.offset && typeof node.props.offset.y === "number")
      .map((node) => node.props.offset.y)
  const widthOf = (tree) => metricGroupOf(tree, "token-speed").props.w
  const oldWidth = widthOf(speedTree("52.0"))
  const newWidth = widthOf(speedTree("164"))
  const widthAt = (raw) => widthOf(speedTree("52.0", "164", raw, "up"))
  const midpoint = LAYOUT_PHASE / 2

  // The first phase is the horizontal push; its midpoint is LAYOUT_PHASE / 2.
  assert.ok(near(widthAt(midpoint), (oldWidth + newWidth) / 2, 1e-9), "layout midpoint is half the push progress")
  for (const raw of [midpoint, LAYOUT_PHASE - 0.001]) {
    const leaves = visibleLeaves(speedTree("52.0", "164", raw, "up"), "token-speed", 1.15).leaves
    assert.ok(leaves.length > 0, `raw ${raw} keeps old glyphs visible`)
    assert.ok(leaves.every((leaf) => near(leaf.y + leaf.h / 2, 8, 1e-9)), `raw ${raw} has no vertical glyph motion`)
  }

  // At LAYOUT_PHASE the layout completes and the new static value takes over.
  assert.ok(near(widthAt(LAYOUT_PHASE), newWidth, 1e-9), "layout phase completes horizontal layout")
  assert.ok(Math.abs(widthAt(LAYOUT_PHASE - 0.001) - newWidth) < 0.02, "horizontal speed approaches zero at boundary")
  assert.ok(near(widthAt(LAYOUT_PHASE + 0.01), newWidth, 1e-9), "horizontal layout stays fixed after layout phase")
  assertSameVisibleGlyphGeometry(
    visibleLeaves(speedTree("52.0", "164", LAYOUT_PHASE, "up"), "token-speed", 1.15),
    visibleLeaves(speedTree("164"), "token-speed", 1.15),
    "layout phase settles to the new static value",
  )
  assert.deepEqual(pinnedOffsets(speedTree("52.0", "164", 0.75, "up"), "token-speed"), [], "no pinned vertical layers after layout phase")
  assert.ok(near(widthAt(0.75), newWidth, 1e-9), "width stays fixed during the settle window")

  // Horizontal ease stays symmetric around its midpoint.
  assert.ok(
    near(widthAt(LAYOUT_PHASE * 0.25) + widthAt(LAYOUT_PHASE * 0.75), oldWidth + newWidth, 1e-9),
    "layout ease is symmetric around its midpoint",
  )

  // Same-shape values show the new static text immediately at every roll progress.
  const textOf = (tree) =>
    walk(metricGroupOf(tree, "token-speed"))
      .filter((node) => node.type === "text")
      .map((node) => node.text)
      .join("")
  for (const raw of [0, 0.25, 0.5, 0.75, 0.999, 1]) {
    const tree = speedTree("167", "185", raw, "up")
    assert.equal(textOf(tree), "185", `same-shape raw ${raw} shows the new static text immediately`)
    assert.deepEqual(pinnedOffsets(tree, "token-speed"), [], `same-shape raw ${raw} has no vertical layers`)
  }
})

test("cache-hit ring interpolates with easeInOutCubic during rolls and falls back otherwise", () => {
  const data = {
    summary: {
      total: 100_000,
      tokens: { input: 3_500, output: 1_000, reasoning: 0, cache: { read: 96_500, write: 0 } },
      cacheRate: 0.965,
    },
    performance: { tps: 50 },
  }
  const ringOf = (tree) => walk(tree).find((node) => node.type === "progressCircle")
  const rollAt = (progress, from = "90.0%", to = "96.5%") => ({
    from: { "token-cache-rate": from },
    to: { "token-cache-rate": to },
    dir: { "token-cache-rate": "up" },
    progress,
  })

  assert.ok(near(ringOf(capsule.tokenCapsule(data)).props.percentage, 96.5), "static ring uses the current rate")
  assert.ok(near(ringOf(capsule.tokenCapsule(data, rollAt(0))).props.percentage, 90), "progress 0 uses the from rate")
  assert.ok(near(ringOf(capsule.tokenCapsule(data, rollAt(0.5))).props.percentage, 93.25), "progress 0.5 is the eased midpoint")
  assert.ok(near(ringOf(capsule.tokenCapsule(data, rollAt(0.25))).props.percentage, 90 + 6.5 * 0.0625), "easing is easeInOutCubic")
  assert.ok(near(ringOf(capsule.tokenCapsule(data, rollAt(1))).props.percentage, 96.5), "progress 1 falls back to the current rate")
  assert.ok(near(ringOf(capsule.tokenCapsule(data, rollAt(0.5), 0.5)).props.percentage, 93.25), "reveal does not change the ring interpolation")
  assert.ok(
    near(
      ringOf(capsule.tokenCapsule(data, { from: {}, to: {}, dir: {}, progress: 0.5 })).props.percentage,
      96.5,
    ),
    "roll without both rate texts keeps the current rate",
  )
  assert.ok(
    near(
      ringOf(capsule.tokenCapsule(data, rollAt(0.5, "120%", "-5%"))).props.percentage,
      50,
    ),
    "ring inputs clamp to 0..100 before interpolation",
  )
  assert.equal(capsule.ringPercentage(42, undefined), 42, "missing roll returns the rate unchanged")
  assert.ok(
    near(ringOf(capsule.tokenCapsule(data, { ...rollAt(0.5), layoutOnly: true })).props.percentage, 96.5),
    "layoutOnly roll keeps the ring static at the current rate",
  )
  assert.ok(
    near(ringOf(capsule.tokenCapsule(data, { ...rollAt(0), layoutOnly: true })).props.percentage, 96.5),
    "layoutOnly roll at progress 0 does not interpolate from the old rate",
  )
  assert.equal(capsule.ringPercentage(90, { ...rollAt(0.5), layoutOnly: true }), 90, "layoutOnly helper returns the current rate")
})
