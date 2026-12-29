/**
 * Local simulation of the client half: builds both supported file trees in a
 * jsdom document, runs the plugin's apply(), and asserts the rendered order.
 * Not shipped to the Harness; run with the checkout's jsdom:
 *   node test/simulate.mjs
 */
import { JSDOM } from '/home/wlt2025/software/deepseek-harness/node_modules/jsdom/lib/api.js'

const dom = new JSDOM('<!doctype html><html><body></body></html>')
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.MutationObserver = dom.window.MutationObserver
globalThis.AbortController = dom.window.AbortController

const React = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useEffect: (fn) => { fn() },
  useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
}

const tokens = {
  'f_b.txt': '1:2:3:900:900',
  'f_a.txt': '1:2:3:500:500',
  'f_c.txt': '1:2:3:100:100',
}

const statCalls = []
/** directory -> controllable change stream, so tests can deliver a watch event. */
const changeStreams = new Map()
function changeStream(directory) {
  let queue = []
  let resolveNext = null
  let closed = false
  const stream = {
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false })
          if (closed) return Promise.resolve({ value: undefined, done: true })
          return new Promise((resolve) => { resolveNext = resolve })
        },
        return() { closed = true; return Promise.resolve({ value: undefined, done: true }) },
      }
    },
    push(value) {
      if (resolveNext !== null) { const resolve = resolveNext; resolveNext = null; resolve({ value, done: false }) }
      else queue.push(value)
    },
    close() {
      closed = true
      if (resolveNext !== null) { const resolve = resolveNext; resolveNext = null; resolve({ value: undefined, done: true }) }
    },
    isClosed: () => closed,
  }
  changeStreams.set(directory, stream)
  return stream
}
const emitFrame = (directory, value) => {
  const stream = changeStreams.get(directory)
  return stream === undefined ? false : (stream.push({ value, accept: () => {} }), true)
}
const emitChange = (directory) => emitFrame(directory, { kind: 'change', change: {} })
const emitReady = (directory) => emitFrame(directory, { kind: 'ready' })
const remote = {
  workspaceFiles: {
    stat: (sessionId, location, signal) => {
      const path = location.path
      statCalls.push({ sessionId, path, location, signal: signal !== undefined })
      const name = path.slice(path.lastIndexOf('/') + 1)
      const version = tokens[name]
      if (version === undefined) return Promise.resolve({ ok: false, error: { code: 'workspace-file/not-regular-file' } })
      return Promise.resolve({ ok: true, value: { absolutePath: path, version } })
    },
    changes: (sessionId, location) => changeStream(location.path),
  },
  $stream(options) {
    const iterable = options.open(new AbortController().signal)
    return {
      [Symbol.asyncIterator]: () => iterable[Symbol.asyncIterator](),
      dispose: () => { iterable.close(); return Promise.resolve() },
    }
  },
}

let registered = null
window.__ModuleLoader__ = {
  load({ id, factory }) {
    const exported = factory(spec => {
      if (spec === 'react') return React
      throw new Error(`unexpected require ${spec}`)
    })
    registered = { id, exported }
  },
}

// ---- built-in tree -------------------------------------------------------
const root = document.createElement('div')
root.setAttribute('data-files-root', '/ws')
const body = document.createElement('div')
body.setAttribute('data-files-body', '')
const level = document.createElement('ul')
level.className = '_hash_level_xyz'  // CSS-module hash: the plugin must not depend on it
const mk = (name, type, path) => {
  const li = document.createElement('li')
  li.setAttribute('data-files-entry', type)
  li.setAttribute('data-files-path', path)
  li.textContent = name
  level.appendChild(li)
  return li
}
const builtin = {
  dir1: mk('aaa_dir', 'directory', '/ws/aaa_dir'),
  dir2: mk('zzz_dir', 'directory', '/ws/zzz_dir'),
  a: mk('f_a.txt', 'file', '/ws/f_a.txt'),
  b: mk('f_b.txt', 'file', '/ws/f_b.txt'),
  c: mk('f_c.txt', 'file', '/ws/f_c.txt'),
  note: (() => { const li = document.createElement('li'); li.className = 'note'; li.textContent = 'note'; level.appendChild(li); return li })(),
}
body.appendChild(level)
root.appendChild(body)
document.body.appendChild(root)

// ---- yinji tree ----------------------------------------------------------
const yroot = document.createElement('div')
yroot.setAttribute('data-dsh-yinji', 'root')
const ybody = document.createElement('div')
ybody.setAttribute('data-dsh-yinji-body', '')
const ylevel = document.createElement('ul')
ylevel.className = 'y-level y-levelroot'
const ymk = (name, type, path) => {
  const li = document.createElement('li')
  li.className = 'y-item'
  li.setAttribute('data-dsh-yinji-entry', type)
  li.setAttribute('data-dsh-yinji-path', path)
  li.textContent = name
  ylevel.appendChild(li)
  return li
}
const yinji = {
  dir: ymk('aaa_dir', 'directory', '/ws/aaa_dir'),
  a: ymk('f_a.txt', 'file', '/ws/f_a.txt'),
  b: ymk('f_b.txt', 'file', '/ws/f_b.txt'),
  c: ymk('f_c.txt', 'file', '/ws/f_c.txt'),
}
ybody.appendChild(ylevel)
yroot.appendChild(ybody)
document.body.appendChild(yroot)

// ---- run the plugin ------------------------------------------------------
await import('../client.js')

const slotComponents = []
const ctx = {
  remote,
  slots: {
    inject(key, callback) { callback() },
    register(options, component) { slotComponents.push({ options, component }) },
  },
}

const dispose = registered.exported.apply(ctx)
for (const { component } of slotComponents) component({ sessionId: 'sess-1' })
await new Promise(resolve => dom.window.setTimeout(resolve, 420))

const orderOf = (ul) => Object.fromEntries(Array.from(ul.children).map(li => [li.textContent, Number(li.style.order)]))
const stable = (value) => (value !== null && typeof value === 'object'
  ? JSON.stringify(Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))))
  : JSON.stringify(value))
const expect = (actual, wanted, label) => {
  const got = stable(actual)
  const want = stable(wanted)
  console.log(`${got === want ? 'PASS' : 'FAIL'} ${label}\n  got:      ${got}\n  expected: ${want}`)
  if (got !== want) process.exitCode = 1
}

// The rows keep their DOM position (React owns it); `order` is what the
// browser lays out, so the assertions are on order, not DOM text order.
const builtinOrder = orderOf(level)
const yinjiOrder = orderOf(ylevel)
const expectedBuiltin = {
  aaa_dir: 0, zzz_dir: 1, 'f_b.txt': 2, 'f_a.txt': 3, 'f_c.txt': 4, note: 5,
}
const expectedYinji = { aaa_dir: 0, 'f_b.txt': 1, 'f_a.txt': 2, 'f_c.txt': 3 }
expect(builtinOrder, expectedBuiltin, 'built-in tree order (folders first, files newest first)')
expect(yinjiOrder, expectedYinji, 'yinji tree order (folders first, files newest first)')
expect([level.style.display, level.style.flexDirection], ['flex', 'column'], 'built-in level is flex column')
expect([ylevel.style.display, ylevel.style.flexDirection], ['flex', 'column'], 'yinji level is flex column')
expect(statCalls.length, 3, 'one stat per unique file path, no stat for folders')
expect(statCalls.every(call => call.sessionId === 'sess-1' && call.signal === true), true, 'stat carries sessionId and a signal')
expect(statCalls.every(call => call.location && call.location.path === call.path), true, 'stat carries a WorkspaceLocation')
expect(Array.from(changeStreams.keys()).sort(), ['/ws'], 'one directory watch per visible level')

// In-place overwrite: the rows do not change at all, only f_c's mtime becomes
// newest. The directory watch must notice and move its row to the top without
// any DOM addition.
tokens['f_c.txt'] = '1:2:3:999:999'
expect(emitChange('/ws'), true, 'a change event reaches the directory watch')
await new Promise(resolve => dom.window.setTimeout(resolve, 420))
expect(orderOf(level), {
  aaa_dir: 0, zzz_dir: 1, 'f_c.txt': 2, 'f_b.txt': 3, 'f_a.txt': 4, note: 5,
}, 'built-in tree re-sorts an overwritten file')
expect(orderOf(ylevel), { aaa_dir: 0, 'f_c.txt': 1, 'f_b.txt': 2, 'f_a.txt': 3 },
  'yinji tree re-sorts an overwritten file')

// A re-established watch generation emits `ready`; changes missed while the
// stream was down must still be seen, so `ready` re-checks mtimes as well.
tokens['f_a.txt'] = '1:2:3:1000:1000'
expect(emitReady('/ws'), true, 'a ready event reaches the directory watch')
await new Promise(resolve => dom.window.setTimeout(resolve, 420))
expect(orderOf(level), {
  aaa_dir: 0, zzz_dir: 1, 'f_a.txt': 2, 'f_c.txt': 3, 'f_b.txt': 4, note: 5,
}, 'built-in tree re-sorts after a watch reconnects')
expect(orderOf(ylevel), { aaa_dir: 0, 'f_a.txt': 1, 'f_c.txt': 2, 'f_b.txt': 3 },
  'yinji tree re-sorts after a watch reconnects')

// A burst of writes must coalesce into one pass with one stat per file, not
// one full pass per event (otherwise a figure script floods the HTTP carrier).
const statsBeforeBurst = statCalls.length
tokens['f_b.txt'] = '1:2:3:1100:1100'
for (let index = 0; index < 20; index += 1) emitChange('/ws')
await new Promise(resolve => dom.window.setTimeout(resolve, 500))
expect(orderOf(ylevel), { aaa_dir: 0, 'f_b.txt': 1, 'f_a.txt': 2, 'f_c.txt': 3 },
  'a burst still ends with the newest file on top')
expect(statCalls.length - statsBeforeBurst, 3, 'a burst of change events stats each file once')

dispose()
await new Promise(resolve => dom.window.setTimeout(resolve, 10))
expect(Array.from(changeStreams.values()).every(stream => stream.isClosed()), true, 'watches are released on dispose')
console.log(process.exitCode === undefined ? 'ALL PASS' : 'FAILURES')
