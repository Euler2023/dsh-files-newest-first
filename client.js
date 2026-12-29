/**
 * Client half of @local/files-newest-first.
 *
 * Sorts the workspace file tree's files newest -> oldest. Two trees are
 * supported because the `files` tab body can be replaced by another plugin
 * (dsh-yinji does so), and the replacement never renders the built-in header
 * action slots:
 *   - built-in `ui-sidebar-files`: `[data-files-body] ul.level` with
 *     `li[data-files-entry][data-files-path]`;
 *   - `dsh-yinji`: `[data-dsh-yinji-body] ul.y-level` with
 *     `li.y-item[data-dsh-yinji-entry][data-dsh-yinji-path]`.
 *
 * The mtime facts come from the shared `workspaceFiles.stat` Remote, whose
 * freshness token carries `mtimeNs` on the local backend
 * (`dev:ino:size:mtimeNs:ctimeNs`). A folder's own stat is refused by the
 * Remote (`not-regular-file`), which is exactly the behaviour we want: folders
 * keep their name order at the top of a level, files below them run newest
 * first.
 *
 * Reordering uses CSS flex `order` on rows React already rendered, so no DOM
 * node is moved behind React's reconciliation. A document observer re-applies
 * the order whenever a tree appears or expands a level, and a directory watch
 * per visible level re-applies it when a file is overwritten in place: a
 * regenerated figure keeps its row, so only the changed mtime (not a new DOM
 * node) says the order is stale.
 *
 * Every stat is one HTTP POST, so the work is kept bounded: change events are
 * debounced and coalesced, passes never overlap, at most a few stats are in
 * flight, and a failed stat keeps the last known time instead of collapsing the
 * level to name order. A listing refresh that fails at the transport layer must
 * not turn into a request storm.
 */
window.__ModuleLoader__.load({
  id: '@local/files-newest-first',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Nodes whose addition means "a file tree exists or changed". */
    const TREE_MARK = [
      '[data-files-body]', '[data-dsh-yinji-body]',
      '[data-files-root]', '[data-dsh-yinji="root"]',
      'li[data-files-entry]', 'li[data-dsh-yinji-entry]',
    ].join(',')
    /**
     * Level rows of either tree. Rows are addressed by their stable data
     * attributes only: the built-in tree's list class is a CSS-module hash, so
     * no class name is safe. A row's parent element IS its level.
     */
    const ROWS = '[data-files-body] li[data-files-entry], [data-dsh-yinji-body] li[data-dsh-yinji-entry]'

    /** A burst of writes (one figure script saves jpg + pdf many times) makes one pass. */
    const PASS_DEBOUNCE_MS = 200
    /** How long one path's stat result, good or failed, is reused. */
    const MTIME_TTL_MS = 4000
    /** Stat requests in flight at once; a 1500-file level would otherwise be 1500 POSTs. */
    const STAT_CONCURRENCY = 8
    /** Delay before retrying a pass that could not stat every file. */
    const RETRY_MS = 3000
    /** Delay before reopening a directory watch whose stream ended. */
    const WATCH_RETRY_MS = 2000

    /** Live wiring, replaced from the slot-mounted component. */
    let remoteFace = null
    let sessionId = null
    /** path -> { at, promise } mtime cache. */
    const mtimes = new Map()
    /** path -> last known mtime (ns), kept when a later stat fails. */
    const known = new Map()
    /** element -> applied signature, so unchanged levels cost nothing. */
    const applied = new WeakMap()
    /** visible directory -> { stop }, one change watch per expanded level. */
    const watchers = new Map()
    /** Directories a watch event invalidated; applied at the next pass. */
    const pendingDirs = new Set()

    /** mtime (ns) hidden in one freshness token, or -1 when the shape is unknown. */
    function mtimeOfToken(version) {
      const parts = String(version ?? '').split(':')
      if (parts.length < 5) return -1
      const value = Number(parts[parts.length - 2])
      return Number.isFinite(value) && value > 0 ? value : -1
    }

    /** The directory a workspace path lives in, `''` when it has no separator. */
    function directoryOf(path) {
      const index = path.lastIndexOf('/')
      if (index < 0) return ''
      const parent = path.slice(0, index)
      if (parent === '') return path.slice(0, 1)
      if (/^[A-Za-z]:$/.test(parent)) return `${parent}/`
      return parent
    }

    // --- bounded stat fan-out ------------------------------------------------
    let statActive = 0
    const statQueue = []

    function pumpStats() {
      while (statActive < STAT_CONCURRENCY && statQueue.length > 0) {
        const run = statQueue.shift()
        statActive += 1
        run().then(
          () => { statActive -= 1; pumpStats() },
          () => { statActive -= 1; pumpStats() },
        )
      }
    }

    /** Run one stat task, letting at most {@link STAT_CONCURRENCY} run at once. */
    function limitedStat(task) {
      return new Promise((resolve, reject) => {
        statQueue.push(() => Promise.resolve().then(task).then(resolve, reject))
        pumpStats()
      })
    }

    /** One absolute path's mtime, cached for a few seconds. */
    function mtimeOf(path) {
      if (remoteFace === null || sessionId === null) return Promise.resolve(-1)
      const hit = mtimes.get(path)
      if (hit !== undefined && Date.now() - hit.at < MTIME_TTL_MS) return hit.promise
      const remote = remoteFace
      const id = sessionId
      const controller = new AbortController()
      const promise = limitedStat(() => remote.workspaceFiles.stat(id, { path }, controller.signal)).then(
        (result) => {
          const value = result !== undefined && result.ok === true ? mtimeOfToken(result.value.version) : -1
          if (value > 0) {
            known.set(path, value)
            return value
          }
          return known.get(path) ?? -1
        },
        () => known.get(path) ?? -1,
      )
      mtimes.set(path, { at: Date.now(), promise })
      return promise
    }

    /** Drop the cached mtimes of one directory's children (known values stay as fallback). */
    function invalidateDirectory(directory) {
      for (const path of Array.from(mtimes.keys())) {
        if (directoryOf(path) === directory) mtimes.delete(path)
      }
    }

    /** Row facts for one `<li>`, in either tree, or null for a note row. */
    function rowOf(li) {
      if (li.hasAttribute('data-files-entry')) {
        return { path: li.getAttribute('data-files-path') ?? '', kind: li.getAttribute('data-files-entry') }
      }
      if (li.hasAttribute('data-dsh-yinji-entry')) {
        return { path: li.getAttribute('data-dsh-yinji-path') ?? '', kind: li.getAttribute('data-dsh-yinji-entry') }
      }
      return null
    }

    /**
     * Reorder one level list: folders first, then files newest -> oldest.
     * @param level - the `<ul>` owning one directory's rows.
     * @returns true when some file's time is still unknown.
     */
    async function orderLevel(level) {
      const items = Array.from(level.children)
      const rows = items.map(li => ({ li, row: rowOf(li) }))
      const folders = rows.filter(r => r.row !== null && r.row.kind === 'directory')
      const files = rows.filter(r => r.row !== null && r.row.kind === 'file')
      const others = rows.filter(r => r.row !== null && r.row.kind !== 'directory' && r.row.kind !== 'file')
      if (folders.length === 0 && files.length === 0) return false

      // The times are part of the signature: a file overwritten in place keeps
      // its row, so a changed mtime is the only thing that says "re-sort".
      const times = await Promise.all(files.map(f => mtimeOf(f.row.path)))
      const signature = () => [
        files.map((f, index) => `${f.row.path}\u0002${times[index]}`).join('\u0001'),
        folders.map(f => f.row.path).join('\u0001'),
        others.map(f => f.row.path).join('\u0001'),
        items.map(li => li.style.order).join(','),
      ].join('\u0003')
      if (applied.get(level) === signature()) return times.some(time => time <= 0)

      const ranked = files.map((file, index) => ({ file, time: times[index] }))
      ranked.sort((left, right) =>
        (right.time - left.time) || left.file.row.path.localeCompare(right.file.row.path))

      let order = 0
      for (const row of folders) row.li.style.order = String(order++)
      for (const row of ranked) row.file.li.style.order = String(order++)
      for (const row of others) row.li.style.order = String(order++)
      for (const row of rows) if (row.row === null) row.li.style.order = String(order++)

      // Flex column keeps the stacked layout while `order` does the sorting.
      level.style.display = 'flex'
      level.style.flexDirection = 'column'
      // Record the exact signature we just applied: the next pass computes the
      // same one and skips, while fresh rows, new files, or new mtimes re-apply.
      applied.set(level, signature())
      return times.some(time => time <= 0)
    }

    /** Stop one directory watch. */
    function stopWatch(directory) {
      const watcher = watchers.get(directory)
      if (watcher === undefined) return
      watchers.delete(directory)
      try { watcher.stop() } catch (error) { /* already disposed */ }
    }

    /** Stop every directory watch (session change, plugin disposal). */
    function stopWatches() {
      for (const directory of Array.from(watchers.keys())) stopWatch(directory)
    }

    /**
     * Watch one visible directory for entry changes. The file trees already
     * watch their own levels to refresh their listings; this watch is what lets
     * the sort hear about an in-place overwrite, whose listing is unchanged.
     * The stream is reopened when it ends so a lost generation cannot silently
     * freeze the order.
     */
    function startWatch(directory) {
      if (watchers.has(directory) || remoteFace === null || sessionId === null) return
      if (typeof remoteFace.$stream !== 'function' || remoteFace.workspaceFiles === undefined) return
      const remote = remoteFace
      const id = sessionId
      const watcher = {
        stopped: false,
        current: null,
        stop() {
          watcher.stopped = true
          const stream = watcher.current
          watcher.current = null
          try { if (stream !== null) void stream.dispose() } catch (error) { /* already disposed */ }
        },
      }
      watchers.set(directory, watcher)
      ;(async () => {
        while (!watcher.stopped && watchers.get(directory) === watcher) {
          let stream
          try {
            stream = remote.$stream({
              name: `files-newest-first directory ${directory}`,
              open: lifetime => remote.workspaceFiles.changes(id, { path: directory }, lifetime),
              ended: () => new Error(`files-newest-first directory watch ended: ${directory}`),
            })
          } catch (error) {
            break
          }
          watcher.current = stream
          try {
            for await (const item of stream) {
              try { item.accept() } catch (error) { /* generation already superseded */ }
              // `ready` opens each (re)established generation; changes may have
              // been missed while the stream was down, so re-stat on it too.
              const kind = item !== undefined && item.value !== undefined ? item.value.kind : undefined
              if (kind === 'change' || kind === 'ready') {
                pendingDirs.add(directory)
                schedulePass()
              }
            }
          } catch (error) {
            // A closed generation or an unsupported watch: re-check and reopen below.
          }
          if (watcher.stopped || watchers.get(directory) !== watcher) break
          watcher.current = null
          pendingDirs.add(directory)
          schedulePass()
          await new Promise((resolve) => { setTimeout(resolve, WATCH_RETRY_MS) })
        }
        if (watchers.get(directory) === watcher) watchers.delete(directory)
      })()
    }

    /** Keep exactly one watch per visible directory. */
    function syncWatches(directories) {
      for (const directory of Array.from(watchers.keys())) {
        if (!directories.has(directory)) stopWatch(directory)
      }
      for (const directory of directories) {
        if (directory !== '') startWatch(directory)
      }
    }

    // --- one debounced, serialized pass over the live levels ------------------
    let passTimer = null
    let retryTimer = null
    let passRunning = false
    let passAgain = false

    /** Ask for a pass; bursts of change events collapse into one. */
    function schedulePass(delay = PASS_DEBOUNCE_MS) {
      if (passTimer !== null) clearTimeout(passTimer)
      passTimer = setTimeout(() => { passTimer = null; void runPass() }, delay)
    }

    /** Retry once after a pass that could not stat every file. */
    function scheduleRetry() {
      if (retryTimer !== null) return
      retryTimer = setTimeout(() => { retryTimer = null; schedulePass(0) }, RETRY_MS)
    }

    /** One pass over every live tree level. */
    async function runPass() {
      if (remoteFace === null || sessionId === null) return
      if (passRunning) { passAgain = true; return }
      passRunning = true
      let unknown = false
      try {
        if (!document.querySelector('[data-files-body], [data-dsh-yinji-body]')) return
        const levels = new Set()
        const directories = new Set()
        for (const row of document.querySelectorAll(ROWS)) {
          if (row.parentElement !== null) levels.add(row.parentElement)
          const facts = rowOf(row)
          if (facts !== null && facts.path !== '') directories.add(directoryOf(facts.path))
        }
        syncWatches(directories)
        for (const directory of pendingDirs) invalidateDirectory(directory)
        pendingDirs.clear()
        const results = await Promise.all(Array.from(levels, level => orderLevel(level)))
        unknown = results.some(Boolean)
      } finally {
        passRunning = false
        if (unknown) scheduleRetry()
        if (passAgain) { passAgain = false; schedulePass(100) }
      }
    }

    /** Re-check every visible directory (window focus, visibility). */
    function recheckVisible() {
      const directories = new Set()
      for (const row of document.querySelectorAll(ROWS)) {
        const facts = rowOf(row)
        if (facts !== null && facts.path !== '') directories.add(directoryOf(facts.path))
      }
      if (directories.size === 0) return
      for (const directory of directories) pendingDirs.add(directory)
      schedulePass()
    }

    /** Start the document observer once; idempotent. */
    let observer = null
    function ensureObserving() {
      if (observer !== null) return
      observer = new MutationObserver(records => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (node.nodeType !== 1) continue
            if (node.matches(TREE_MARK) || node.querySelector(TREE_MARK) !== null) {
              schedulePass()
              return
            }
          }
        }
      })
      observer.observe(document.body, { childList: true, subtree: true })
      schedulePass()
    }

    /**
     * Invisible mount that binds the current Session. `sessionId` is a
     * Session-scoped standard prop, so the sorter learns which Session's
     * workspace to stat without reading anything outside the official
     * slot contract.
     */
    function SessionBinding(props) {
      const id = props.sessionId
      React.useEffect(() => {
        sessionId = id
        mtimes.clear()
        known.clear()
        pendingDirs.clear()
        stopWatches()
        ensureObserving()
        schedulePass()
        return () => {
          if (sessionId !== id) return
          sessionId = null
          mtimes.clear()
          known.clear()
          pendingDirs.clear()
          stopWatches()
        }
      }, [id])
      return null
    }

    return {
      inject: ['slots', 'remote', 'remote.workspaceFiles'],
      apply(ctx) {
        remoteFace = ctx.remote
        // The composer dock is resident for every open Session; the extra
        // compact seat is a second chance if a composition drops the dock.
        for (const slot of ['conversation.composer.dock', 'conversation.input.left']) {
          try {
            ctx.slots.inject(slot, () => ctx.slots.register({
              name: slot, id: `files-newest-first:${slot}`, order: 5,
            }, SessionBinding))
          } catch (error) {
            console.error(`[files-newest-first] could not register on ${slot}`, error)
          }
        }
        const wake = () => { if (document.visibilityState !== 'hidden') recheckVisible() }
        window.addEventListener('focus', wake)
        document.addEventListener('visibilitychange', wake)
        ensureObserving()
        return () => {
          window.removeEventListener('focus', wake)
          document.removeEventListener('visibilitychange', wake)
          if (passTimer !== null) { clearTimeout(passTimer); passTimer = null }
          if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null }
          pendingDirs.clear()
          stopWatches()
          if (observer !== null) { observer.disconnect(); observer = null }
        }
      },
    }
  },
})
