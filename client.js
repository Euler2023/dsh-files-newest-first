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
 * the order whenever a tree appears, refreshes, or expands a level.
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

    /** Live wiring, replaced from the slot-mounted component. */
    let remoteFace = null
    let sessionId = null
    /** path -> { at, promise } mtime cache. */
    const mtimes = new Map()
    /** element -> applied signature, so unchanged levels cost nothing. */
    const applied = new WeakMap()

    /** mtime (ns) hidden in one freshness token, or -1 when the shape is unknown. */
    function mtimeOfToken(version) {
      const parts = String(version ?? '').split(':')
      if (parts.length < 5) return -1
      const value = Number(parts[parts.length - 2])
      return Number.isFinite(value) && value > 0 ? value : -1
    }

    /** One absolute path's mtime, cached for a few seconds. */
    function mtimeOf(path) {
      if (remoteFace === null || sessionId === null) return Promise.resolve(-1)
      const hit = mtimes.get(path)
      if (hit !== undefined && Date.now() - hit.at < 4000) return hit.promise
      const controller = new AbortController()
      const promise = Promise.resolve()
        .then(() => remoteFace.workspaceFiles.stat(sessionId, path, controller.signal))
        .then(
          (result) => (result !== undefined && result.ok === true ? mtimeOfToken(result.value.version) : -1),
          () => -1,
        )
      mtimes.set(path, { at: Date.now(), promise })
      return promise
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
     */
    async function orderLevel(level) {
      const items = Array.from(level.children)
      const rows = items.map(li => ({ li, row: rowOf(li) }))
      const folders = rows.filter(r => r.row !== null && r.row.kind === 'directory')
      const files = rows.filter(r => r.row !== null && r.row.kind === 'file')
      const others = rows.filter(r => r.row !== null && r.row.kind !== 'directory' && r.row.kind !== 'file')
      if (folders.length === 0 && files.length === 0) return

      // Skip when the level's rows and their current order already match.
      const key = files.map(f => f.row.path).join('\u0001')
      const stamp = `${key}#${items.map(li => li.style.order).join(',')}`
      if (applied.get(level) === stamp) return

      const times = await Promise.all(files.map(f => mtimeOf(f.row.path)))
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
      // Record the exact orders we just wrote: the next pass computes the same
      // stamp and skips, while fresh React rows (empty orders) re-apply.
      applied.set(level, `${key}#${items.map(li => li.style.order).join(',')}`)
    }

    /** One pass over every live tree level. */
    let passScheduled = false
    function schedulePass() {
      if (passScheduled) return
      passScheduled = true
      Promise.resolve().then(async () => {
        passScheduled = false
        if (remoteFace === null || sessionId === null) return
        if (!document.querySelector('[data-files-body], [data-dsh-yinji-body]')) return
        const levels = new Set()
        for (const row of document.querySelectorAll(ROWS)) {
          if (row.parentElement !== null) levels.add(row.parentElement)
        }
        await Promise.all(Array.from(levels, level => orderLevel(level)))
      })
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
        ensureObserving()
        schedulePass()
        return () => { if (sessionId === id) sessionId = null }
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
        ensureObserving()
        return () => {
          if (observer !== null) { observer.disconnect(); observer = null }
        }
      },
    }
  },
})
