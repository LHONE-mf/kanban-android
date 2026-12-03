const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('app/src/main/js-src/board-tasks.js', 'utf8');

module.exports = function useBoardTaskLists(context, buckets) {
  vm.createContext(context);
  const registry = vm.runInContext(source + '\n({ tasksOnBoard, publishBoardTaskLists })', context);
  const publish = next => registry.publishBoardTaskLists(new Map(Object.entries(next)));
  publish(buckets);
  Object.defineProperty(context.state, 'tasks', {
    configurable: true,
    get: () => registry.tasksOnBoard(context.state.activeBoardId)
  });
  return { tasksOnBoard: registry.tasksOnBoard, publish };
};
