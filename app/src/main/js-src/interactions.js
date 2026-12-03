function updateBoardSelect() {
  const sel = $('#boardSelect');
  if (!sel) return;
  sel.innerHTML = state.boards.map(b =>
    `<option value="${escapeHtml(b.id)}"${b.id === state.activeBoardId ? ' selected' : ''}>${escapeHtml(b.name)}</option>`
  ).join('');
}

let switchingBoard = false;
async function switchBoard(id) {
  const select = $('#boardSelect');
  if (switchingBoard || !getBoard(id) || id === state.activeBoardId) {
    if (select) select.value = state.activeBoardId;
    return false;
  }
  switchingBoard = true;
  try {
    if (importInProgress) {
      showToast('Дождитесь завершения импорта');
      return false;
    }
    if (savingTask) {
      showToast('Дождитесь сохранения задачи');
      return false;
    }
    const modal = $('#taskModal');
    if (modal.classList.contains('open') && isModalDirty()) {
      const discard = await confirmDialog('Сменить доску без сохранения?', 'Несохранённые изменения задачи будут потеряны.');
      if (!discard) return false;
    }
    // A save may have started while the confirmation dialog was open.
    if (importInProgress) {
      showToast('Дождитесь завершения импорта');
      return false;
    }
    if (savingTask) {
      showToast('Дождитесь сохранения задачи');
      return false;
    }
    try { await activateBoard(id); }
    catch (e) { showToast('Не сохранилось: ' + e.message); return false; }
    if (modal.classList.contains('open')) closeModal('taskModal');
    updateBoardSelect();
    renderBoard();
    saveUIState();
    notifyOtherTabs();
    return true;
  } finally {
    switchingBoard = false;
    if (select) select.value = state.activeBoardId;
  }
}

async function addBoard(name) {
  let board;
  try { board = await createBoard(name); }
  catch (e) { showToast('Не удалось создать доску: ' + e.message); return; }
  await switchBoard(board.id);
  showToast(`Доска «${board.name}» создана`);
}

let deletingBoard = false;
async function deleteBoard(id) {
  if (deletingBoard) return false;
  if (state.boards.length <= 1) { showToast('Нельзя удалить единственную доску'); return false; }
  const board = getBoard(id);
  if (!board) return false;
  if (clearingBoard || savingTask || switchingBoard || importInProgress || $('#taskModal').classList.contains('open')) {
    showToast('Сначала завершите редактирование или импорт'); return false;
  }
  deletingBoard = true;
  try {
    const tasks = tasksOnBoard(id);
    const msg = tasks.length
      ? 'Удалить доску «' + board.name + '» вместе с ' + tasks.length + ' задачами и их вложениями? Это нельзя отменить.'
      : 'Удалить пустую доску «' + board.name + '»? Это нельзя отменить.';
    if (!await confirmDialog('Удалить доску', msg)) return false;
    // A board change or task editor may have started while the dialog was open.
    if (state.boards.length <= 1 || !getBoard(id) || state.activeBoardId !== id ||
        clearingBoard || savingTask || switchingBoard || importInProgress || $('#taskModal').classList.contains('open')) {
      showToast('Состояние доски изменилось. Повторите удаление.'); return false;
    }
    await removeBoard(id);
    if ($('#settingsModal').classList.contains('open')) closeModal('settingsModal');
    updateBoardSelect();
    renderBoard();
    saveUIState();
    notifyOtherTabs();
    showToast('Доска удалена');
    return true;
  } catch (e) {
    showToast('Ошибка удаления: ' + e.message);
    return false;
  } finally {
    deletingBoard = false;
  }
}

// ============================================================
// CROSS-TAB SYNC
// ============================================================
function notifyOtherTabs() {
  if (broadcast) broadcast.postMessage({ type: 'changed', at: Date.now() });
  if (globalThis.KanbanTaskReminders) queueTaskReminders();
}
let syncReloadTimer = null;
let broadcast = null;
try { broadcast = new BroadcastChannel('kanban_sync'); } catch (_) {}

function setupBroadcast() {
  if (!broadcast) return;
  broadcast.onmessage = () => {
    clearTimeout(syncReloadTimer);
    if (document.querySelector('.modal.open') || drag) {
      syncReloadTimer = setTimeout(() => broadcast.onmessage && broadcast.onmessage({}), 1500);
      return;
    }
    syncReloadTimer = setTimeout(async () => {
      try {
        await reloadFromDb();
        updateBoardSelect();
        thumbCache.clear();
        renderBoard();
        if (globalThis.KanbanTaskReminders) queueTaskReminders();
      }
      catch (e) { console.warn('[sync] reload failed', e); }
    }, 200);
  };
}

// ============================================================
// DRAG & DROP
// ============================================================
function setupDragAndDrop() {
  const board = $('#board');
  board.addEventListener('pointerdown', onPointerDown);
}
function onPointerDown(e) {
  if (drag || e.button !== 0) return;
  const card = e.target.closest('.task-card');
  if (!card) return;
  const grip = e.target.closest('[data-drag-handle]');
  if (!grip && e.target.closest('[data-delete], [data-media], [data-move-next], [data-move-done], button, input, .ap')) return;
  if (!isDragAllowed()) return;
  drag = {
    card, taskId: card.dataset.taskId, sourceColumnId: card.parentElement?.dataset.columnId,
    pointerId: e.pointerId,
    startX: e.clientX, startY: e.clientY, startTime: Date.now(),
    isTouch: e.pointerType !== 'mouse', fromGrip: !!grip, active: false, timer: null,
    frame: null, scrollPending: false
  };
  lastPointer = { x: e.clientX, y: e.clientY };
  // Capture on a stationary parent: a card may move between columns during drag.
  if (grip) {
    if (e.cancelable) e.preventDefault();
    const board = $('#board');
    if (board.setPointerCapture) {
      try { board.setPointerCapture(e.pointerId); } catch (_) {}
    }
  }
  window.addEventListener('pointermove', onPointerMove, { passive: false });
  window.addEventListener('pointerup', onPointerUp);
  window.addEventListener('pointercancel', onPointerCancel);
  if (drag.isTouch && !drag.fromGrip) drag.timer = setTimeout(() => { if (drag && !drag.active) startDrag(); }, 300);
}
function startDrag() {
  if (!drag || drag.active) return;
  drag.active = true;
  clearTimeout(drag.timer);
  drag.card.classList.add('dragging');
  $('#board').classList.add('is-dragging');
  document.body.style.userSelect = 'none';
  document.addEventListener('touchmove', preventTouch, { passive: false });
  try { globalThis.KanbanHaptics?.postMessage('drag'); } catch (_) {}
  updateDropTarget(lastPointer.x, lastPointer.y);
}
function preventTouch(e) { if (drag && drag.active) e.preventDefault(); }
function onPointerMove(e) {
  if (!drag || e.pointerId !== drag.pointerId) return;
  lastPointer = { x: e.clientX, y: e.clientY };
  const wasActive = drag.active;
  if (!wasActive) {
    const dist = Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY);
    if (drag.fromGrip) { if (dist < 5) return; startDrag(); }
    else if (drag.isTouch) { if (dist > 10) { cleanupDragWithoutRerender(); return; } }
    else { if (dist < 5) return; startDrag(); }
  }
  if (e.cancelable) e.preventDefault();
  // Activation remains immediate; subsequent moves share the next frame.
  if (wasActive) queueDragFrame();
  else updateAutoScroll(e.clientX, e.clientY);
}
function queueDragFrame(scroll = false) {
  if (!drag || !drag.active) return;
  if (scroll) drag.scrollPending = true;
  if (drag.frame !== null) return;
  const activeDrag = drag;
  activeDrag.frame = requestAnimationFrame(() => {
    activeDrag.frame = null;
    if (drag !== activeDrag || !activeDrag.active) return;
    const { x, y } = lastPointer;
    const scrollNow = activeDrag.scrollPending;
    activeDrag.scrollPending = false;
    if (scrollNow) {
      // A newer pointer event can change the scroll direction before this frame.
      updateAutoScroll(x, y);
      if (autoScrollInterval) {
        const board = $('#board');
        if (autoScrollDir.x !== 0) board.scrollLeft += autoScrollDir.x * 6;
        if (autoScrollDir.y !== 0) {
          const list = document.elementFromPoint(x, y)?.closest('.task-list');
          if (list) list.scrollTop += autoScrollDir.y * 6;
        }
      }
    }
    updateDropTarget(x, y);
    if (!scrollNow) updateAutoScroll(x, y);
  });
}
function cleanupDragWithoutRerender() {
  if (!drag) return;
  clearTimeout(drag.timer);
  cleanupDragListeners();
  stopAutoScroll();
  if (drag.card) drag.card.classList.remove('dragging');
  document.body.style.userSelect = '';
  $('#board').classList.remove('is-dragging');
  drag = null;
}
async function onPointerUp(e) {
  if (!drag || e.pointerId !== drag.pointerId) return;
  const wasActive = drag.active;
  const card = drag.card;
  const taskId = drag.taskId;
  const sourceColumnId = drag.sourceColumnId;
  cleanupDragListeners();
  clearTimeout(drag.timer);
  stopAutoScroll();
  if (wasActive) {
    const dropList = updateDropTarget(e.clientX, e.clientY);
    lastDragEndTime = Date.now();
    card.classList.remove('dragging');
    document.body.style.userSelect = '';
    $('#board').classList.remove('is-dragging');
    const list = dropList && card.parentElement === dropList ? dropList : null;
    const touched = [sourceColumnId, card.parentElement?.dataset.columnId];
    drag = null;
    let committed = false;
    const boardId = state.activeBoardId;
    if (list) {
      const newColId = list.dataset.columnId;
      const orderedIds = $$('.task-card', list).map(c => c.dataset.taskId);
      // Keep the first match, as Array.find did, without rescanning per card.
      const tasksById = new Map();
      for (const task of state.tasks) {
        if (!tasksById.has(task.id)) tasksById.set(task.id, task);
      }
      const toUpdate = [];
      for (let i = 0; i < orderedIds.length; i++) {
        const t = tasksById.get(orderedIds[i]);
        if (!t) continue;
        if (t.columnId === newColId && t.order === i) continue;
        const updated = applyColumnChange(t, newColId);
        updated.order = i;
        toUpdate.push(updated);
      }
      try {
        // Save a moved parent and all descendants in one IndexedDB transaction.
        const changes = new Map(toUpdate.map(t => [t.id, t]));
        for (const parent of toUpdate) {
          const previous = tasksById.get(parent.id);
          if (!previous || previous.columnId === parent.columnId) continue;
          for (const child of subtree(parent.id)) {
            const current = changes.get(child.id) || child;
            if (current.columnId !== parent.columnId) {
              changes.set(child.id, applyColumnChange(current, parent.columnId));
            }
          }
        }
        const updates = [...changes.values()];
        await updateBoardTasks(boardId, updates);
        notifyOtherTabs();
        committed = updates.length > 0;
      } catch (err) { showToast('Не удалось сохранить порядок: ' + err.message); }
    }
    if (state.activeBoardId !== boardId) return;
    renderMovedTaskColumns(touched, list ? [taskId] : []);
    if (committed) {
      const feedbackSent = typeof offerTaskResult === 'function' && offerTaskResult(taskId, sourceColumnId);
      if (!feedbackSent) try { globalThis.KanbanHaptics?.postMessage('move'); } catch (_) {}
    }
  } else {
    drag = null;
  }
}
function onPointerCancel(e) {
  if (!drag || e.pointerId !== drag.pointerId) return;
  const wasActive = drag.active;
  const touched = [drag.sourceColumnId, drag.card.parentElement?.dataset.columnId];
  cleanupDragWithoutRerender();
  if (wasActive) {
    lastDragEndTime = Date.now();
    renderMovedTaskColumns(touched); // restore only affected columns after cancellation
  }
}
function cleanupDragListeners() {
  if (drag && drag.frame !== null) {
    cancelAnimationFrame(drag.frame);
    drag.frame = null;
    drag.scrollPending = false;
  }
  window.removeEventListener('pointermove', onPointerMove);
  window.removeEventListener('pointerup', onPointerUp);
  window.removeEventListener('pointercancel', onPointerCancel);
  document.removeEventListener('touchmove', preventTouch);
}
function getAfterElement(container, y) {
  const cards = container.querySelectorAll('.task-card:not(.dragging)');
  // Kanban lists are vertical, non-wrapping flex columns. Card padding,
  // borders and gap keep their midpoints ordered even with the small
  // cardIn/hover translations. Search the first midpoint strictly below y
  // on the screen (greater clientY), reading fresh rectangles on each call.
  let low = 0, high = cards.length;
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    const box = cards[mid].getBoundingClientRect();
    if (y - box.top - box.height / 2 < 0) high = mid;
    else low = mid + 1;
  }
  return cards[low] || null;
}
function getDropListAt(x, y) {
  const rect = $('#board').getBoundingClientRect();
  if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) return null;
  const el = document.elementFromPoint(x, y);
  if (!el) return null;
  return el.closest('.task-list') || el.closest('.column')?.querySelector('.task-list') || null;
}
function updateDropTarget(x, y) {
  if (!drag || !drag.active) return null;
  const list = getDropListAt(x, y);
  // Keep an unchanged highlight; avoid repeated style mutations on each move.
  $$('.task-list.drag-over').forEach(el => {
    if (el !== list) el.classList.remove('drag-over');
  });
  if (!list) return null;
  if (!list.classList.contains('drag-over')) list.classList.add('drag-over');
  const after = getAfterElement(list, y);
  const card = drag.card;
  if (after !== card) {
    if (after == null) { if (list.lastElementChild !== card) list.appendChild(card); }
    else { if (after.previousSibling !== card) list.insertBefore(card, after); }
  }
  return list;
}
function updateAutoScroll(x, y) {
  if (!drag || !drag.active) return;
  const board = $('#board');
  const rect = board.getBoundingClientRect();
  const edge = 60;
  let dirX = 0, dirY = 0;
  if (x < rect.left + edge && board.scrollLeft > 0) dirX = -1;
  else if (x > rect.right - edge && board.scrollLeft < board.scrollWidth - board.clientWidth) dirX = 1;
  const listEl = document.elementFromPoint(x, y)?.closest('.task-list');
  if (listEl) {
    const lr = listEl.getBoundingClientRect();
    if (y < lr.top + edge && listEl.scrollTop > 0) dirY = -1;
    else if (y > lr.bottom - edge && listEl.scrollTop < listEl.scrollHeight - listEl.clientHeight) dirY = 1;
  }
  if (dirX === 0 && dirY === 0) { stopAutoScroll(); return; }
  autoScrollDir = { x: dirX, y: dirY };
  if (!autoScrollInterval) {
    autoScrollInterval = setInterval(() => {
      if (!drag || !drag.active) { stopAutoScroll(); return; }
      queueDragFrame(true);
    }, 16);
  }
}
function stopAutoScroll() { if (autoScrollInterval) { clearInterval(autoScrollInterval); autoScrollInterval = null; } }

// ============================================================
// EVENT BINDINGS
// ============================================================
function closeHeaderMenu(restoreFocus = false) {
  const actions = $('#headerActions');
  if (!actions.classList.contains('is-open')) return false;
  actions.classList.remove('is-open');
  const trigger = $('#headerMenuBtn');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-label', 'Открыть меню');
  if (restoreFocus) trigger.focus();
  return true;
}
function toggleHeaderMenu() {
  const actions = $('#headerActions');
  if (actions.classList.contains('is-open')) { closeHeaderMenu(true); return; }
  actions.classList.add('is-open');
  const trigger = $('#headerMenuBtn');
  trigger.setAttribute('aria-expanded', 'true');
  trigger.setAttribute('aria-label', 'Закрыть меню');
  actions.querySelector('button')?.focus();
}

// Keyboard-accessible tablist: Arrow keys move/activate tabs; Home/End jump.
function bindViewTabs() {
  const tabs = $$('.view-tab');
  tabs.forEach((tab, index) => {
    tab.onclick = () => switchView(tab.dataset.view);
    tab.onkeydown = e => {
      let next = index;
      if (e.key === 'ArrowRight') next = (index + 1) % tabs.length;
      else if (e.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = tabs.length - 1;
      else return;
      e.preventDefault();
      switchView(tabs[next].dataset.view);
      tabs[next].focus();
    };
  });
}

function bindEvents() {
  $('#headerMenuBtn').onclick = toggleHeaderMenu;
  document.addEventListener('click', (e) => {
    const actions = $('#headerActions');
    if (!actions.classList.contains('is-open')) return;
    if (e.target.closest('#headerMenuBtn')) return;
    if (!actions.contains(e.target) || e.target.closest('button')) closeHeaderMenu();
  });
  document.addEventListener('focusin', (e) => {
    const actions = $('#headerActions');
    if (actions.classList.contains('is-open') &&
        !actions.contains(e.target) && e.target !== $('#headerMenuBtn')) closeHeaderMenu();
  });
  window.addEventListener('resize', () => { if (window.innerWidth > 960) closeHeaderMenu(); });
  $('#themeBtn').onclick = toggleTheme;
  $('#exportBtn').onclick = exportData;
  const verifySQLite = $('#verifySQLiteBtn');
  if (verifySQLite && canUseZip()) {
    verifySQLite.hidden = false;
    verifySQLite.onclick = verifySQLiteSnapshot;
  }
  $('#exportCsvBtn').onclick = exportCsv;
  $('#importBtn').onclick = () => $('#importFile').click();
  $('#importFile').onchange = (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (f) handleImport(f);
  };
  $('#settingsBtn').onclick = openSettingsModal;
  $('#clearBtn').onclick = clearActiveBoard;

  $('#boardSelect').onchange = (e) => switchBoard(e.target.value);
  $('#addBoardBtn').onclick = async () => {
    const name = await askForText('Название новой доски', 'Новая доска', 100);
    if (name === null) return;
    await addBoard(name);
  };
  $('#deleteBoardBtn').onclick = async () => {
    await deleteBoard(state.activeBoardId);
  };

  bindViewTabs();

  let searchTimer = null;
  $('#searchInput').oninput = (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { searchQuery = e.target.value.trim(); renderFilteredBoard(); }, 150);
  };
  $('#tagFilter').onchange = (e) => { filterTag = e.target.value; saveUIState(); renderFilteredBoard(); };
  $('#priorityFilter').onchange = (e) => { filterPriority = e.target.value; saveUIState(); renderFilteredBoard(); };
  $('#deadlineFilter').onchange = (e) => { filterDeadline = e.target.value; saveUIState(); renderFilteredBoard(); };
  $('#sortSelect').onchange = (e) => { sortMode = e.target.value; saveUIState(); renderFilteredBoard(); };

  $$('#priorityChips .chip').forEach(chip => chip.onclick = () => setPriorityChips(chip.dataset.priority));
  $('#addChecklistBtn').onclick = addChecklistItem;
  $('#saveTaskBtn').onclick = saveTaskFromModal;

  $('#dupTaskBtn').onclick = async () => { if (editingTaskId) await duplicateTask(editingTaskId); };
  $('#deleteTaskBtn').onclick = async () => {
    if (!editingTaskId) return;
    const id = editingTaskId;
    modalInitialSnapshot = null;
    closeModal('taskModal');
    await deleteTask(id);
  };

  $('#taskFile').onchange = (e) => {
    const selection = Array.from(e.target.files || []);
    e.target.value = ''; // Permit selecting the same file again after a cancelled edit.
    stageSelectedFiles(selection);
  };

  $('#addColumnBtn').onclick = addColumnConfig;
  bindAudio();
  $('#saveSettingsBtn').onclick = saveSettingsFromModal;

  $('#calPrev').onclick = () => { calendarCursor.setDate(1); calendarCursor.setMonth(calendarCursor.getMonth() - 1); renderCalendar(); };
  $('#calNext').onclick = () => { calendarCursor.setDate(1); calendarCursor.setMonth(calendarCursor.getMonth() + 1); renderCalendar(); };
  $('#calToday').onclick = () => { calendarCursor = new Date(); renderCalendar(); };

  document.addEventListener('click', (e) => {
    const closeBtn = e.target.closest('[data-close]');
    if (!closeBtn) return;
    const target = closeBtn.dataset.close;
    if (target === 'taskModal') tryCloseTaskModal();
    else closeModal(target);
  });
  ['taskModal', 'settingsModal', 'shortcutsModal'].forEach(id => {
    const m = $('#' + id);
    m.addEventListener('click', (e) => {
      if (e.target !== m) return;
      if (id === 'taskModal') tryCloseTaskModal();
      else closeModal(id);
    });
  });
  const viewer = $('#lightbox');
  viewer.addEventListener('click', e => { if (e.target === viewer) closeLightbox(); });
  $('#lightboxClose').onclick = closeLightbox;
  $('#lightboxPrev').onclick = () => changeLightboxItem(-1);
  $('#lightboxNext').onclick = () => changeLightboxItem(1);
  $('#lightboxZoomIn').onclick = () => updateLightboxZoom(lightboxGallery.zoom * 1.5);
  $('#lightboxZoomOut').onclick = () => updateLightboxZoom(lightboxGallery.zoom / 1.5);
  viewer.addEventListener('pointerdown', lightboxPointerDown);
  viewer.addEventListener('pointermove', lightboxPointerMove);
  viewer.addEventListener('pointerup', lightboxPointerUp);
  viewer.addEventListener('pointercancel', lightboxPointerUp);

  document.addEventListener('keydown', async (e) => {
    if (e.key === 'Escape') {
      if ($('#lightbox').classList.contains('open')) { closeLightbox(); return; }
      if ($('#confirmModal').classList.contains('open')) { $('#confirmCancel').click(); return; }
      if ($('#textPromptModal').classList.contains('open')) { $('#textPromptCancel').click(); return; }
      if ($('#taskModal').classList.contains('open')) { await tryCloseTaskModal(); return; }
      if ($('#settingsModal').classList.contains('open')) { closeModal('settingsModal'); return; }
      if ($('#shortcutsModal').classList.contains('open')) { closeModal('shortcutsModal'); return; }
      if (closeHeaderMenu(true)) { e.preventDefault(); return; }
      if (document.activeElement === $('#searchInput')) {
        $('#searchInput').value = ''; searchQuery = '';
        document.activeElement.blur();
        renderBoard();
      }
      return;
    }
    const isInput = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '') || document.activeElement?.isContentEditable;
    if ($('#taskModal').classList.contains('open')) {
      if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'Enter')) { e.preventDefault(); saveTaskFromModal(); }
      return;
    }
    if ($('#shortcutsModal').classList.contains('open')) { if (e.key === '?') closeModal('shortcutsModal'); return; }
    if ($('#settingsModal').classList.contains('open') || $('#confirmModal').classList.contains('open') || $('#lightbox').classList.contains('open')) return;
    // An open menu owns keyboard focus; do not trigger global task/view shortcuts.
    if ($('#headerActions').classList.contains('is-open')) return;
    if (isInput || e.ctrlKey || e.metaKey || e.altKey) return;

    if (e.key === 'n' || e.key === 'N' || e.key === 'т' || e.key === 'Т') { e.preventDefault(); openTaskModal(null, state.columns[0]?.id); }
    else if (e.key === 'q' || e.key === 'Q' || e.key === 'й' || e.key === 'Й') { e.preventDefault(); switchView('kanban'); setTimeout(() => $('#quickAdd').focus(), 30); }
    else if (e.key === '/') { e.preventDefault(); switchView('kanban'); setTimeout(() => $('#searchInput').focus(), 30); }
    else if (e.key === '1') { e.preventDefault(); switchView('kanban'); }
    else if (e.key === '2') { e.preventDefault(); switchView('dashboard'); }
    else if (e.key === '3') { e.preventDefault(); switchView('mindmap'); }
    else if (e.key === '4') { e.preventDefault(); switchView('calendar'); }
    else if (e.key === '?') { e.preventDefault(); lastFocusBeforeModal = document.activeElement; $('#shortcutsModal').classList.add('open'); trapFocus($('#shortcutsModal')); }
  });

  window.addEventListener('online', () => showToast('Соединение восстановлено'));
  window.addEventListener('offline', () => showToast('Нет сети'));
}


function comradeHandleAndroidBack() {
  if ($('#lightbox').classList.contains('open')) { closeLightbox(); return true; }
  if ($('#confirmModal').classList.contains('open')) { $('#confirmCancel').click(); return true; }
  if ($('#textPromptModal').classList.contains('open')) { $('#textPromptCancel').click(); return true; }
  if ($('#taskModal').classList.contains('open')) { void saveTaskFromModal(); return true; }
  if ($('#settingsModal').classList.contains('open')) { closeModal('settingsModal'); return true; }
  if ($('#shortcutsModal').classList.contains('open')) { closeModal('shortcutsModal'); return true; }
  if (closeHeaderMenu(true)) return true;
  if (!$('#dayPlanPanel').hidden) { $('#dayPlanPanel').hidden = true; return true; }
  if (!$('#pomo').hidden) { $('#pomo').hidden = true; return true; }
  return false;
}
window.comradeHandleAndroidBack = comradeHandleAndroidBack;

// Keep selections from several Android picker visits until the task is saved.
// The actual media blobs are committed only by saveTaskFromModal().
function stageSelectedFiles(files) {
  if (savingTask) { showToast('Дождитесь сохранения задачи'); return 0; }
  let accepted = 0, rejected = 0;
  for (const file of files || []) {
    if (!file || !Number.isFinite(file.size) || file.size < 0 || file.size > MAX_VIDEO_SIZE) {
      rejected++;
      continue;
    }
    newFiles.push(file);
    accepted++;
    if (isAudio(file)) {
      void prepAudio(file).then(() => {
        if ($('#taskModal').classList.contains('open')) renderFiles();
      }).catch(() => {}); // Decoder may reject; the save path reports persistent errors.
    }
  }
  renderFiles();
  if (rejected) showToast(`${rejected} файл(ов) пропущено: лимит 50 МБ на файл`);
  return accepted;
}

// ============================================================
// QUICK ADD
// ============================================================
function parseQuick(input) {
  let s = ' ' + input + ' ', priority = 'none', deadline = '', tags = [];
  s = s.replace(/\s#([^\s#]+)(?=\s)/g, (m, t) => { tags.push(t); return ' '; });
  const pm = { h: 'high', high: 'high', в: 'high', m: 'medium', med: 'medium', medium: 'medium', с: 'medium', l: 'low', low: 'low', н: 'low' };
  s = s.replace(/\s!(\S+)(?=\s)/g, (m, p) => { const v = pm[p.toLowerCase()]; if (v) { priority = v; return ' '; } return m; });
  const addDays = n => { const d = new Date(); d.setDate(d.getDate() + n); return toISO(d); };
  s = s.replace(/\s(today|tomorrow|сегодня|завтра|\+(\d{1,3})d|\d{4}-\d{2}-\d{2})(?=\s)/i, (m, w, n) => {
    const l = w.toLowerCase();
    if (l === 'today' || l === 'сегодня') deadline = todayISO();
    else if (l === 'tomorrow' || l === 'завтра') deadline = addDays(1);
    else if (n) deadline = addDays(+n);
    else if (isValidISODate(w)) deadline = w; else return m;
    return ' ';
  });
  return { title: s.replace(/\s+/g, ' ').trim(), priority, deadline, tags };
}
async function quickAddTask(text) {
  const p = parseQuick(text);
  if (!p.title) return false;
  const col = state.columns[0];
  const task = sanitizeTask({
    id: generateId(), boardId: state.activeBoardId, columnId: col.id,
    title: p.title.slice(0, 200), tags: p.tags, priority: p.priority, deadline: p.deadline,
    order: topOrder(col.id)
  });
  try { await addBoardTask(task); }
  catch (e) { showToast('Не удалось добавить: ' + e.message); return false; }
  notifyOtherTabs();
  if (state.activeBoardId === task.boardId) {
    renderTaskCollectionChange(task, false);
    showToast(`Добавлено в «${state.boardName}»`);
  }
  return true;
}

