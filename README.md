# Files: Newest First

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin that sorts the Web GUI's workspace file tree **newest first**: inside every directory, files are shown in descending modification-time order, while folders keep their name order at the top of the level.

## Why this plugin looks the way it does

The right-hand **Files** panel can have its tab body replaced by another plugin — [dsh-yinji](https://github.com/Landau1994/dsh-yinji) does exactly that, and its replacement does not render the built-in header action slots. A header button is therefore not a reliable place for a file-tree feature. This plugin instead:

- recognizes both trees by their stable DOM data attributes — the built-in `ui-sidebar-files` tree (`li[data-files-entry][data-files-path]`) and the yinji tree (`li[data-dsh-yinji-entry][data-dsh-yinji-path]`), never by hashed CSS-module class names;
- reads each file's modification time from the shared `workspaceFiles.stat` Remote: the local filesystem backend embeds `mtimeNs` in its freshness token (`dev:ino:size:mtimeNs:ctimeNs`), and `fs-sandbox` passes that token through untouched;
- obtains the session identity from the Session-scoped `conversation.composer.dock` slot's standard `sessionId` prop, so no private service or scraping of the page is involved;
- applies the order with CSS flex `order` on rows React already rendered (no DOM node is moved behind React's reconciliation), and re-applies it through a document observer whenever a tree appears, refreshes, or expands a level;
- watches every visible directory through `workspaceFiles.changes`, so a file **overwritten in place** (a regenerated figure keeps its row; no DOM node is added) still moves to the top when its mtime changes, with that directory's cached mtimes invalidated immediately;
- keeps that work bounded: change events are debounced and coalesced into one pass, passes never overlap, at most 8 stat requests are in flight, and a failed stat keeps the last known mtime. A burst of figure writes therefore does not flood the HTTP carrier with one request per file per event, and a transport failure does not collapse the level to name order. Watches are reopened after they end, and a window focus/visibility change re-checks the visible directories.

Folders keep their name order because `workspaceFiles.stat` refuses a directory (`workspace-file/not-regular-file`); files whose stat fails sort last by path.

## Requirements

- DeepSeek Harness Web GUI (the `web` profile).
- No build step, no runtime dependencies.

## Install

Clone the repository anywhere, then install the package directory as a bundle:

```bash
git clone https://github.com/Euler2023/dsh-files-newest-first.git
```

Then, from a Harness session in that profile, install the directory as a bundle (for example through `plugin_manager` `install_bundle` with the absolute package path), and refresh the Web page once.

The package name is `@local/files-newest-first`; it is installed from a local checkout rather than a registry.

## Behaviour and limits

- Always on: there is no toggle, so the tree never needs a header slot. Remove or disable the bundle to restore name order.
- Sorting applies per expanded directory level, newest first among files; folders stay first in name order.
- Modification times are cached for a few seconds per path; a directory change event invalidates its entries at once. On a carrier without directory watches the fallback is DOM-driven, so an in-place overwrite may need a refresh (or a newly added row) to re-sort.
- Verified with a jsdom simulation of both trees (`node test/simulate.mjs`, requires the Harness checkout's `jsdom` dependency) and by live slot inspection; rendering itself depends on the browser page.

## Files

| Path | Purpose |
| --- | --- |
| `index.js` | Host half; the bundle row resolves here (no host behaviour). |
| `client.js` | Browser half: tree detection, mtime lookup, ordering. |
| `cordis.patch.yml` | Bundle patch inserting the plugin row. |
| `locale/en.json`, `locale/zh.json` | Display metadata for the Plugins page. |
| `icon.svg` | Plugin icon. |
| `test/simulate.mjs` | jsdom simulation of the ordering logic. |

## License

MIT. See [LICENSE](LICENSE).
