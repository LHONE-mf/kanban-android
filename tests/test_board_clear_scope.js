const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');
const useBoardTaskLists = require('./board-task-lists');

const source = fs.readFileSync('app/src/main/js-src/data-transfer.js', 'utf8');
const core = fs.readFileSync('app/src/main/js-src/core.js', 'utf8');
const clearStart = source.indexOf('// CLEAR —');
const clearEnd = source.lastIndexOf('}') + 1;
const ownerStart = core.indexOf('async function removeBoardTasks(');
const ownerEnd = core.indexOf('function applyActiveBoard(', ownerStart);
const card = { id: 'a-task', files: [{ id: 'shared' }, { id: 'unique' }] };
const otherCard = { id: 'b-task', files: [{ id: 'shared' }] };

function fixture() {
  const boards = { a: [card], b: [otherCard] };
  const writes = [], cleanup = [];
  let confirm, finish, renders = 0;
  const state = { activeBoardId: 'a', boardName: 'Alpha', tasks: boards.a };
  const sandbox = vm.createContext({
    state, importInProgress: false, deletingBoard: false, savingTask: false,
    thumbCache: new Map(), showToast() {}, notifyOtherTabs() {},
    renderBoard() { renders++; },
    confirmDialog: () => new Promise(resolve => { confirm = resolve; }),
    dbDeleteTasks: ids => {
      writes.push(Array.from(ids));
      return new Promise((resolve, reject) => { finish = { resolve, reject }; });
    },
    scheduleMediaDelete: id => cleanup.push(id),
  });
  const owner = ownerStart < 0 ? '' : core.slice(ownerStart, ownerEnd);
  const { tasksOnBoard } = useBoardTaskLists(sandbox, boards);
  vm.runInContext(owner + source.slice(clearStart, clearEnd), sandbox);
  return {
    get boards() { return { a: tasksOnBoard('a'), b: tasksOnBoard('b') }; }, cleanup, writes, sandbox, state,
    switchBoard() {
      state.activeBoardId = 'b';
      state.boardName = 'Beta';
    },
    confirm: value => confirm(value),
    commit: () => finish.resolve(),
    abort: () => finish.reject(new Error('disk full')),
    get renders() { return renders; }
  };
}

test('clear remains bound to the board named in the confirmation', async () => {
  const f = fixture();
  const clearing = f.sandbox.clearActiveBoard();
  f.switchBoard();
  f.confirm(true);
  await new Promise(setImmediate);
  assert.deepEqual(f.writes, [['a-task']]);
  f.commit();
  await clearing;

  assert.equal(f.boards.a.length, 0);
  assert.deepEqual(f.boards.b, [otherCard]);
  assert.deepEqual(f.cleanup, ['shared', 'unique']);
  assert.equal(f.renders, 0);
});

test('abort and cancelled confirmation leave both boards and attachments intact', async () => {
  const f = fixture();
  const cancelled = f.sandbox.clearActiveBoard();
  f.confirm(false);
  await cancelled;
  assert.deepEqual(f.writes, []);

  const broken = f.sandbox.clearActiveBoard();
  f.confirm(true);
  await new Promise(setImmediate);
  f.switchBoard();
  f.abort();
  await broken;
  assert.deepEqual(f.boards.a, [card]);
  assert.deepEqual(f.boards.b, [otherCard]);
  assert.deepEqual(f.cleanup, []);
});

test('switching during the transaction updates only the source board', async () => {
  const f = fixture();
  const clearing = f.sandbox.clearActiveBoard();
  f.confirm(true);
  await new Promise(setImmediate);
  f.switchBoard();
  f.commit();
  await clearing;
  assert.equal(f.boards.a.length, 0);
  assert.deepEqual(f.boards.b, [otherCard]);
  assert.equal(f.renders, 0);
});
