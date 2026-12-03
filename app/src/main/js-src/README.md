# Kanban JavaScript structure

The Android WebView loads `app/src/main/assets/kanban.js` as **one** script.
That generated file is assembled from these ordered source files:

1. `core.js` — board and task operations, filters, and shared utilities.
2. `board-tasks.js` — private board collections and read-only task lists.
3. `storage.js` — private IndexedDB connection, schema and transactions.
4. `views.js` — board rendering, mind map, calendar, dashboard and card actions.
5. `tasks.js` — task editor, attachment operations and atomic save.
6. `media-dialogs.js` — images, gallery, settings, confirmations, toasts and theme.
7. `data-transfer.js` — import, export and board clearing.
8. `interactions.js` — navigation, cross-tab notifications, drag-and-drop and event bindings.
9. `daily-plan.js` — cross-board daily planning.
10. `android-extras.js` — timer, service worker, audio and initialization.

The storage section receives records and IDs and reports a commit or error. Startup
supplies the version-change callback. Card shortcut handlers call
`moveTaskToColumn` and reconcile the affected columns after commit.

Task membership changes go through the core operations after IndexedDB commits.
Task lists are reused between writes and are frozen for readers. Startup and the
browser interaction handlers own notifications, rendering, and native reminders.
The source boundary check requires the core section to depend only on the two
data sections.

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
