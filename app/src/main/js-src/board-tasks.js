/* Owns task membership for every board and exposes stable, read-only lists. */
const {
  tasksOnBoard, publishBoardTaskLists, registerEmptyTaskBoard, forgetTaskBoard,
  appendCommittedBoardTasks, updateCommittedBoardTasks, removeCommittedBoardTasks
} = (() => {
  const empty = Object.freeze([]);
  let lists = new Map();

  function tasksOnBoard(boardId) {
    return lists.get(boardId) || empty;
  }

  function publishBoardTaskLists(buckets) {
    lists = new Map([...buckets].map(([id, tasks]) => [id, Object.freeze(tasks.slice())]));
  }

  function registerEmptyTaskBoard(boardId) {
    lists.set(boardId, empty);
  }

  function forgetTaskBoard(boardId) {
    lists.delete(boardId);
  }

  function appendCommittedBoardTasks(boardId, tasks) {
    if (lists.has(boardId)) lists.set(boardId, Object.freeze(lists.get(boardId).concat(tasks)));
  }

  function updateCommittedBoardTasks(boardId, updates, added = null) {
    const current = lists.get(boardId);
    if (!current || !updates.length) return;
    const byId = new Map(updates.map(update => [update.id, update]));
    const next = current.map(task => {
      const replacement = byId.get(task.id);
      if (!replacement) return task;
      byId.delete(task.id);
      return replacement;
    });
    if (added && byId.has(added.id)) next.push(added);
    lists.set(boardId, Object.freeze(next));
  }

  function removeCommittedBoardTasks(boardId, ids) {
    const current = lists.get(boardId);
    if (current) lists.set(boardId, Object.freeze(current.filter(task => !ids.has(task.id))));
  }

  return {
    tasksOnBoard, publishBoardTaskLists, registerEmptyTaskBoard, forgetTaskBoard,
    appendCommittedBoardTasks, updateCommittedBoardTasks, removeCommittedBoardTasks
  };
})();
