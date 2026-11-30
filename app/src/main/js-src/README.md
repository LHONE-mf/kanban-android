# Kanban JavaScript structure

The Android WebView loads `app/src/main/assets/kanban.js` as **one** script.
That generated file is assembled from these ordered source files:

1. `core.js` — board/task state, board operations, filtering and common utilities.
2. `storage.js` — private IndexedDB connection, schema and transactions.
3. `views.js` — board rendering, mind map, calendar, dashboard and card actions.
4. `tasks.js` — task editor, attachment operations and atomic save.
5. `media-dialogs.js` — images, gallery, settings, confirmations, toasts and theme.
6. `data-transfer.js` — import, export and board clearing.
7. `interactions.js` — drag-and-drop, event bindings and quick add.
8. `daily-plan.js` — cross-board daily planning.
9. `android-extras.js` — timer, service worker, audio and initialization.

The storage section receives records and IDs and reports a commit or error. Startup
supplies the version-change callback. Card shortcut handlers call
`moveTaskToColumn` and reconcile the affected columns after commit.

**Edit the source files, not the generated `kanban.js`.**

After editing, from the repository root:

```sh
python3 tools/build_kanban_js.py
python3 tools/build_kanban_js.py --check
```

Commit both the edited source and rebuilt `kanban.js`. The build uses only
Python's standard library and does not require internet access. The bundler
concatenates the sources byte-for-byte in order, preserving the existing IIFE,
shared lexical scope, startup order, offline behavior and local storage.

Do not replace this with separate ordinary HTML script tags: the sections
share `let` and `const` bindings and are not independent browser modules.
