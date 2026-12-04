const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');

const bundle = fs.readFileSync('app/src/main/assets/kanban.js', 'utf8');
const startup = '\ninit();\n})();';
assert.ok(bundle.includes(startup));

test('storage owns the connection and commits board and task changes together', async () => {
  const writes = [];
  let transaction;
  let closed = false;
  let versionChanges = 0;
  const connection = {
    close() { closed = true; },
    transaction(stores, mode) {
      assert.deepEqual(Array.from(stores), ['tasks', 'settings']);
      assert.equal(mode, 'readwrite');
      transaction = {
        objectStore(name) {
          return { put(record) { writes.push([name, structuredClone(record)]); } };
        }
      };
      return transaction;
    }
  };
  const indexedDB = {
    open(name, version) {
      assert.equal(name, 'kanban_db_v2');
      assert.equal(version, 1);
      const request = { result: connection };
      queueMicrotask(() => request.onsuccess());
      return request;
    }
  };
  const { connect, save, rawStorageIsPrivate } = vm.runInNewContext(bundle.replace(startup, `
    return {
      connect: () => openStorage(onVersionChange),
      rawStorageIsPrivate: typeof db === 'undefined' && typeof STORE_TASKS === 'undefined',
      save: dbSaveBoardAndTasks
    };
  })();`), {
    indexedDB,
    window: { addEventListener() {} },
    Audio: class { addEventListener() {} },
    onVersionChange() {
      assert.ok(closed);
      versionChanges++;
    }
  });

  assert.ok(rawStorageIsPrivate);
  await connect();
  const boards = [{ id: 'board' }];
  const tasks = [{ id: 'task', columnId: 'fallback' }];
  let committed = false;
  const saving = save(boards, 'board', tasks).then(() => { committed = true; });
  await Promise.resolve();
  assert.equal(committed, false);
  assert.deepEqual(writes, [
    ['tasks', tasks[0]],
    ['settings', { key: 'boards', value: boards }],
    ['settings', { key: 'activeBoardId', value: 'board' }]
  ]);
  transaction.oncomplete();
  await saving;

  const failed = save(boards, 'board', tasks);
  transaction.error = { name: 'AbortError' };
  transaction.onabort();
  await assert.rejects(failed, /Транзакция отменена/);
  // Version changes still close the connection and notify the app.
  connection.onversionchange();
  assert.equal(closed, true);
  assert.equal(versionChanges, 1);
});
