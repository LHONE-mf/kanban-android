const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const useBoardTaskLists = require('./board-task-lists');
const { test } = require('node:test');

const core = fs.readFileSync('app/src/main/js-src/core.js', 'utf8');
const views = fs.readFileSync('app/src/main/js-src/views.js', 'utf8');
const model = core.slice(core.indexOf('function subtree('), core.indexOf('function applyActiveBoard('));
const actions = views.slice(views.indexOf('async function moveCardToAdjacentColumn('), views.indexOf('function offerTaskResult('));

function scenario() {
  const tasks = [
    { id: 'parent', columnId: 'todo', order: 0 },
    { id: 'child', parentId: 'parent', columnId: 'todo', order: 2 },
    { id: 'grandchild', parentId: 'child', columnId: 'todo', order: 4 },
    { id: 'already-done', columnId: 'done', order: 3 }
  ];
  const state = { activeBoardId: 'first', tasks, columns: [{ id: 'todo' }, { id: 'done', isDone: true }] };
  const calls = [];
  const writes = [];
  let finish;
  const persist = changes => {
    writes.push(structuredClone(changes));
    return new Promise((resolve, reject) => {
      finish = error => error ? reject(error) : resolve();
    });
  };
  const context = vm.createContext({
    state,
    applyColumnChange: (task, columnId) => ({ ...task, columnId }),
    dbPutTasks: persist,
    notifyOtherTabs: () => calls.push('changed'),
    renderMovedTaskColumns: (columns, ids) => calls.push(['render', Array.from(columns), Array.from(ids)]),
    offerTaskResult: (id, oldColumn) => calls.push(['result', id, oldColumn]),
    showToast: text => calls.push(text)
  });
  const { tasksOnBoard, publish } = useBoardTaskLists(context, { first: tasks });
  vm.runInContext(model + actions, context);
  return { context, state, get tasks() { return tasksOnBoard('first'); }, publish, calls, writes, finish: error => finish(error) };
}

test('keyboard move publishes the entire subtree only after one commit', async () => {
  const f = scenario();
  const before = f.tasks;
  assert.ok(Object.isFrozen(before), 'membership is read-only for callers');
  assert.equal(f.tasks, before, 'reads reuse the current snapshot');
  const result = f.context.moveCardToAdjacentColumn('parent', 1);
  assert.deepEqual(f.writes.map(batch => Array.from(batch, task => task.id)), [['parent', 'child', 'grandchild']]);
  assert.deepEqual(f.tasks.map(task => task.columnId), ['todo', 'todo', 'todo', 'done']);
  assert.deepEqual(f.calls, []);
  f.finish();
  await result;
  assert.deepEqual(f.tasks.map(task => task.columnId), ['done', 'done', 'done', 'done']);
  assert.deepEqual(f.tasks.map(task => task.order), [2, 2, 4, 3]);
  assert.deepEqual(f.calls, ['changed', ['render', ['todo', 'done'], ['parent']], ['result', 'parent', 'todo']]);
});

test('failed Done shortcut keeps the subtree and skips notifications and rendering', async () => {
  const f = scenario();
  const result = f.context.markTaskDone('parent');
  assert.equal(f.writes[0].length, 3);
  f.finish(Error('aborted'));
  await result;
  assert.deepEqual(f.tasks.map(task => task.columnId), ['todo', 'todo', 'todo', 'done']);
  assert.deepEqual(f.calls, ['Не удалось переместить: aborted']);
});

test('pending move is applied to its source board after switching boards', async () => {
  const f = scenario();
  const result = f.context.markTaskDone('parent');
  const otherTask = { id: 'other', columnId: 'todo', order: 0 };
  f.state.activeBoardId = 'second';
  f.publish({ first: f.tasks, second: [otherTask] });
  f.finish();
  await result;
  assert.deepEqual(f.state.tasks, [otherTask]);
  assert.deepEqual(f.tasks.map(task => task.columnId), ['done', 'done', 'done', 'done']);
  assert.deepEqual(f.calls, ['changed']);
});

test('repeat Done action shares the in-flight task guard and can retry after abort', async () => {
  const f = scenario();
  const first = f.context.markTaskDone('parent');
  await f.context.markTaskDone('parent');
  assert.equal(f.writes.length, 1);
  f.finish(Error('aborted'));
  await first;
  const retry = f.context.markTaskDone('parent');
  assert.equal(f.writes.length, 2);
  f.finish();
  await retry;
  assert.equal(f.tasks[0].columnId, 'done');
});
