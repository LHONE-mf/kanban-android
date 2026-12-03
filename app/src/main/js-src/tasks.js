// ============================================================
// TASK OPS
// ============================================================
async function deleteTask(taskId) {
  const root = state.tasks.find(t => t.id === taskId);
  if (!root) return;
  const rootBeforeRemoval = root.parentId ? taskRootForCollection(root) : null;
  const gone = [root, ...subtree(taskId)], ids = new Set(gone.map(t => t.id));
  try { await dbDeleteTasks([...ids]); }
  catch (e) { showToast('Не удалось удалить: ' + e.message); return; }
  const kept = state.tasks.filter(t => !ids.has(t.id));
  state.tasks.length = 0; state.tasks.push(...kept);
  const files = gone.flatMap(t => t.files);
  const undoId = pushUndo({
    mediaIds: files.map(f => f.id),
    onExpire: () => files.forEach(f => scheduleMediaDelete(f.id, 0)),
    restore: async () => {
      if (root.boardId && root.boardId !== state.activeBoardId) await switchBoard(root.boardId);
      files.forEach(f => cancelMediaDelete(f.id));
      try { await dbPutTasks(gone); }
      catch (e) { showToast('Не удалось восстановить: ' + e.message); return false; }
      (state._tasksByBoard[root.boardId] || state.tasks).push(...gone);
      notifyOtherTabs(); renderTaskCollectionChange(root, false);
      return true;
    }
  });
  notifyOtherTabs(); renderTaskCollectionChange(root, true, rootBeforeRemoval);
  showToast(`Удалено: «${truncate(root.title, 40)}»${gone.length > 1 ? ` и ещё ${gone.length - 1}` : ''}`, 'Вернуть', () => restoreUndo(undoId), 5000);
}

// ============================================================
// TASK MODAL
// ============================================================
function captureModalSnapshot() {
  return JSON.stringify({
    title: $('#taskTitle').value, desc: $('#taskDesc').value, tags: $('#taskTags').value,
    deadline: $('#taskDeadline').value, priority: editingPriority, checklist: tempChecklist,
    results: tempResults,
    parent: $('#taskParent').value, files: tempFiles.map(f => [f.id, f.name, f.resultId || '']), nf: newFiles.map(f => [f._name || f.name, f.size, f._resultId || '']),
    reminder: globalThis.KanbanTaskReminders && $('#taskReminderEnabled').checked ? $('#taskReminderTime').value : ''
  });
}
function openTaskModal(taskId = null, columnId = null, opts = {}) {
  if (importInProgress) { showToast('Дождитесь завершения импорта'); return; }
  lastFocusBeforeModal = document.activeElement;
  editingTaskId = taskId;
  editingPriority = 'none';
  tempChecklist = [];
  tempResults = [];
  tempFiles = []; newFiles = [];

  const modal = $('#taskModal');
  const titleEl = $('#taskTitle');
  const descEl = $('#taskDesc');
  const deadlineEl = $('#taskDeadline');
  const tagsEl = $('#taskTags');
  const colIdEl = $('#taskColumnId');
  const fileInput = $('#taskFile');
  const deleteBtn = $('#deleteTaskBtn');
  let reminder = '';

  titleEl.value = ''; descEl.value = ''; deadlineEl.value = ''; tagsEl.value = '';
  fileInput.value = '';
  $('#taskTitleError').hidden = true; $('#taskDeadlineError').hidden = true;
  setPriorityChips('none'); renderChecklistUI();

  if (taskId) {
    const task = state.tasks.find(t => t.id === taskId);
    if (!task) return;
    $('#taskModalTitle').textContent = 'Редактирование задачи';
    titleEl.value = task.title; descEl.value = task.desc || '';
    deadlineEl.value = task.deadline || ''; tagsEl.value = task.tags.join(', ');
    colIdEl.value = task.columnId; setPriorityChips(task.priority);
    tempChecklist = task.checklist.map(c => ({ ...c })); renderChecklistUI();
    tempFiles = task.files.map(f => ({ ...f }));
    tempResults = (task.results || []).map(r => ({ ...r }));
    reminder = task.reminderTime || '';
    fillParentSelect(task, task.columnId);
    renderNestedNodes(task.id);
    deleteBtn.style.display = 'inline-flex';
    $('#dupTaskBtn').style.display = 'inline-flex';
  } else {
    $('#taskModalTitle').textContent = 'Новая задача';
    colIdEl.value = columnId || state.columns[0].id;
    deadlineEl.value = opts.deadline || '';
    fillParentSelect(null, colIdEl.value);
    if (opts.parent) $('#taskParent').value = 'task:' + opts.parent;
    renderNestedNodes(null);
    deleteBtn.style.display = 'none';
    $('#dupTaskBtn').style.display = 'none';
  }

  if (globalThis.KanbanTaskReminders) {
    const enabled = $('#taskReminderEnabled'), time = $('#taskReminderTime');
    $('#taskReminderField').hidden = false;
    enabled.checked = !!reminder;
    time.value = reminder || '09:00';
    enabled.onchange = () => { time.hidden = !enabled.checked; };
    enabled.onchange();
  }

  renderTaskResults();
  renderFiles();
  $('#addTaskResultBtn').onclick = addTaskResult;
  modalInitialSnapshot = captureModalSnapshot();
  modal.classList.add('open');
  if (typeof refreshVoiceDrafts === 'function') refreshVoiceDrafts();
  setTimeout(() => {
    if (opts.results) {
      $('#taskResultsField').scrollIntoView({ block: 'start' });
      $('#addTaskResultBtn').focus({ preventScroll: true });
    } else titleEl.focus();
  }, 50);
  trapFocus(modal);
}
function renderTaskResults() {
  const container = $('#taskResultsList');
  container.replaceChildren();
  if (!tempResults.length) {
    const hint = document.createElement('div');
    hint.className = 'result-hint';
    hint.textContent = 'Пока нет результатов. Добавляйте их на любом этапе задачи.';
    container.appendChild(hint);
    return;
  }
  for (const [index, entry] of tempResults.entries()) {
    const row = document.createElement('div');
    row.className = 'task-result-row';
    row.dataset.resultId = entry.id;
    const header = document.createElement('div');
    header.className = 'task-result-header';
    const date = document.createElement('span');
    date.textContent = new Date(entry.createdAt).toLocaleString('ru-RU');
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'btn btn-secondary btn-small';
    remove.textContent = 'Удалить';
    remove.setAttribute('aria-label', 'Удалить результат ' + (index + 1));
    remove.onclick = () => {
      if (savingTask || rec.id) return;
      tempResults.splice(index, 1);
      tempFiles = tempFiles.filter(f => f.resultId !== entry.id);
      newFiles = newFiles.filter(f => f._resultId !== entry.id);
      renderTaskResults();
      renderFiles();
      $('#addTaskResultBtn').focus();
    };
    header.append(date, remove);
    const text = document.createElement('textarea');
    text.setAttribute('aria-label', 'Результат ' + (index + 1));
    text.placeholder = 'Что сделано? Какие получены результаты?';
    text.maxLength = Math.max(10000, entry.text.length);
    text.value = entry.text;
    text.oninput = () => {
      entry.text = text.value;
      entry.updatedAt = Date.now();
    };
    const media = document.createElement('div');
    media.className = 'result-file-list';
    const audio = document.createElement('div');
    audio.className = 'audio-list result-audio-list';
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.multiple = true;
    picker.hidden = true;
    picker.onchange = () => {
      const selected = Array.from(picker.files || []);
      picker.value = '';
      if (!tempResults.includes(entry) || savingTask) return;
      for (const file of selected) file._resultId = entry.id;
      stageSelectedFiles(selected);
    };
    const attach = document.createElement('button');
    attach.type = 'button'; attach.className = 'btn btn-secondary btn-small';
    attach.textContent = '+ Файл / фото';
    attach.onclick = () => { if (!savingTask) picker.click(); };
    const voice = document.createElement('button');
    voice.type = 'button'; voice.className = 'btn btn-secondary btn-small';
    voice.textContent = 'Записать голосом';
    voice.onclick = () => { if (!savingTask) void recStart(entry.id); };
    const controls = document.createElement('div');
    controls.className = 'result-controls';
    controls.append(attach, voice);
    row.append(header, text, media, audio, picker, controls);
    container.appendChild(row);
  }
}
function addTaskResult() {
  if (savingTask || rec.id) return;
  const now = Date.now();
  tempResults.push({ id: 'result_' + generateId(), text: '', createdAt: now, updatedAt: now });
  renderTaskResults();
  renderFiles();
  $('#taskResultsList').lastElementChild.querySelector('textarea').focus();
}
function setPriorityChips(priority) {
  editingPriority = priority;
  $$('#priorityChips .chip').forEach(chip => chip.classList.toggle('active', chip.dataset.priority === priority));
}
function renderChecklistUI() {
  const container = $('#checklistItems');
  container.innerHTML = '';
  if (tempChecklist.length === 0) {
    const hint = document.createElement('div');
    hint.style.cssText = 'font-size:12px;color:var(--text-subtle);padding:4px 2px;font-style:italic;';
    hint.textContent = 'Пунктов нет';
    container.appendChild(hint);
    return;
  }
  tempChecklist.forEach((item, i) => {
    const row = document.createElement('div');
    row.className = 'checklist-row' + (item.checked ? ' done' : '');
    row.innerHTML = `<input type="checkbox" ${item.checked ? 'checked' : ''}><input type="text" value="${escapeHtml(item.text)}" placeholder="Пункт" maxlength="200"><button type="button" class="checklist-remove" title="Удалить">×</button>`;
    const cb = row.querySelector('input[type=checkbox]');
    const txt = row.querySelector('input[type=text]');
    cb.onchange = () => { tempChecklist[i].checked = cb.checked; row.classList.toggle('done', cb.checked); };
    txt.oninput = () => { tempChecklist[i].text = txt.value; };
    txt.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); addChecklistItem(); } };
    row.querySelector('.checklist-remove').onclick = () => { tempChecklist.splice(i, 1); renderChecklistUI(); };
    container.appendChild(row);
  });
}
function addChecklistItem() {
  tempChecklist.push({ id: 'cl_' + generateId(), text: '', checked: false });
  renderChecklistUI();
  const inputs = $$('#checklistItems input[type=text]');
  if (inputs.length) inputs[inputs.length - 1].focus();
}

/* --- Список вложенных узлов в окне задачи --- */
function renderNestedNodes(taskId) {
  const field = $('#nestedNodesField');
  const list = $('#nestedNodesList');
  list.innerHTML = '';
  if (!taskId) { field.hidden = true; return; }
  const all = subtree(taskId);
  if (!all.length) { field.hidden = true; return; }
  field.hidden = false;
  const walk = (pid, depth) => {
    kids(pid).forEach(t => {
      const el = document.createElement('div');
      el.className = 'nested-node';
      el.style.paddingLeft = (8 + depth * 16) + 'px';
      el.innerHTML = `<span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">`
        + `${depth > 0 ? '↳ ' : '• '}${escapeHtml(t.title)}</span>`;
      el.onclick = async () => {
        if (isModalDirty()) {
          const ok = await confirmDialog('Открыть другую задачу?', 'Несохранённые изменения будут потеряны.');
          if (!ok) return;
        }
        closeModal('taskModal');
        openTaskModal(t.id);
      };
      list.appendChild(el);
      walk(t.id, depth + 1);
    });
  };
  walk(taskId, 0);
}

function fillParentSelect(task, colId) {
  const ban = new Set(task ? [task.id, ...subtree(task.id).map(t => t.id)] : []);
  let h = '';
  state.columns.forEach(c => {
    h += `<option value="col:${escapeHtml(c.id)}">${escapeHtml(c.title)}</option>`;
    const walk = (pid, d) => kids(pid, c.id).forEach(t => {
      if (ban.has(t.id)) return;
      h += `<option value="task:${escapeHtml(t.id)}">${'\u00a0\u00a0'.repeat(d)}↳ ${escapeHtml(truncate(t.title, 40))}</option>`;
      walk(t.id, d + 1);
    });
    walk('', 1);
  });
  const sel = $('#taskParent');
  sel.innerHTML = h;
  sel.value = task && task.parentId ? 'task:' + task.parentId : 'col:' + colId;
}
function renderFiles() {
  const box = $('#mediaPreview');
  box.innerHTML = '';
  const resultBoxes = new Map();
  for (const row of $('#taskResultsList').children) {
    const target = row.querySelector('.result-file-list');
    if (target) { target.replaceChildren(); resultBoxes.set(row.dataset.resultId, target); }
  }
  const all = [...tempFiles.map(f => ({ f, old: true })), ...newFiles.map(f => ({ f, old: false }))].filter(it => !isAudio(it.f));
  all.forEach((it, i) => {
    const row = document.createElement('div');
    row.className = 'media-file-row';
    const filename = escapeHtml(it.f.name);
    row.innerHTML = `<span class="media-file-name">📎 ${filename}${it.f.size ? ' · ' + fmtSize(it.f.size) : ''}${it.old ? '' : ' (новый)'}</span><div class="media-file-actions">${it.old ? '<button type="button" class="media-remove" data-open="1">Открыть</button><button type="button" class="media-remove" data-edit="1">Изменить</button>' : ''}<button type="button" class="media-remove" data-rm="1" aria-label="Убрать файл ${filename}">×</button></div>`;
    row.querySelector('[data-rm]').onclick = () => { if (it.old) tempFiles = tempFiles.filter(x => x !== it.f); else newFiles = newFiles.filter(x => x !== it.f); renderFiles(); };
    const op = row.querySelector('[data-open]');
    if (op) op.onclick = () => openFile(it.f, $('#taskTitle').value);
    const edit = row.querySelector('[data-edit]');
    if (edit) edit.onclick = () => editAttachmentExternally(it.f);
    (resultBoxes.get(it.old ? it.f.resultId : it.f._resultId) || box).appendChild(row);
  });
  renderAudioList();
}
async function storeFile(file) {
  let blob = file, thumb = null, type = file.type || 'application/octet-stream';
  const processablePhoto = /^image\/(jpeg|png|webp|heic|heif)$/.test(type);
  const nativePhoto = processablePhoto && globalThis.KanbanMedia?.postMessage && globalThis.crypto?.randomUUID;
  if (nativePhoto) {
    try { ({ blob, thumb } = await processNativePhoto(file)); type = blob.type; } catch (_) {}
  } else {
    if (processablePhoto) {
      try { blob = await compressImage(file, IMG_MAX_DIM, IMG_QUALITY); type = blob.type; } catch (_) {}
    }
    if (type.startsWith('image/')) { try { thumb = await generateThumb(blob, IMG_THUMB_DIM, 0.78); } catch (_) {} }
  }
  // Decode audio before storing: a decoder error must not create orphaned media.
  const meta = type.startsWith('audio/') ? await prepAudio(file) : null;
  const id = file._voiceDraft ? 'm_voice_' + file._voiceDraft : 'm_' + generateId();
  await mediaPut(id, blob, thumb, type);
  const originalName = file._name || file.name || 'Файл';
  const extension = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif' }[type];
  const name = type !== file.type && extension && !(type === 'image/jpeg' && /\.jpe?g$/i.test(originalName)) &&
    !originalName.toLowerCase().endsWith('.' + extension)
    ? originalName.replace(/\.[^./]+$/, '') + '.' + extension : originalName;
  return { id, name, type, size: blob.size, ...(file._resultId ? { resultId: file._resultId } : {}), ...(meta && meta.dur ? { dur: meta.dur } : {}), ...(meta && meta.peaks ? { peaks: meta.peaks } : {}) };
}
async function editAttachmentExternally(f) {
  if (!window.KanbanFileEdit?.postMessage) {
    showToast('Редактирование доступно только в Android-приложении'); return;
  }
  const record = await mediaGet(f.id).catch(() => null);
  if (!record?.full) { showToast('Файл не найден'); return; }
  if (record.full.size > 5 * 1024 * 1024) {
    showToast('Для внешнего редактирования поддерживаются файлы до 5 МБ'); return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    const base64 = String(reader.result).split(',')[1];
    window.KanbanFileEdit.postMessage(JSON.stringify({
      id: f.id, name: f.name, type: f.type || 'application/octet-stream', base64
    }));
  };
  reader.onerror = () => showToast('Не удалось прочитать файл');
  reader.readAsDataURL(record.full);
}
window.kanbanExternalEditResult = async function(payload) {
  try {
    const data = JSON.parse(payload);
    const binary = atob(data.base64);
    const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
    const previous = await mediaGet(data.id);
    if (!previous) throw new Error('Исходный файл не найден');
    const file = tempFiles.find(f => f.id === data.id) ||
      state.tasks.flatMap(t => t.files || []).find(f => f.id === data.id);
    if (!file) throw new Error('Вложение больше не существует');
    const blob = new Blob([bytes], { type: file.type || previous.type });
    await mediaPut(data.id, blob, previous.thumb || null, file.type || previous.type);
    const touched = state.tasks.filter(t => (t.files || []).some(f => f.id === data.id));
    for (const task of touched) {
      const updated = { ...task, files: task.files.map(f =>
        f.id === data.id ? { ...f, size: blob.size } : f) };
      await dbPutTask(updated);
      const idx = state.tasks.findIndex(t => t.id === task.id);
      if (idx !== -1) state.tasks[idx] = updated;
    }
    tempFiles.filter(f => f.id === data.id).forEach(f => { f.size = blob.size; });
    renderFiles();
    notifyOtherTabs();
    showToast('Изменения файла сохранены в Comrade');
  } catch (error) {
    showToast('Не удалось обновить вложение: ' + error.message);
  }
};
// Only 32 KiB of a saved attachment crosses the Android WebView bridge at a
// time. Android grants read-only access to the chosen external viewer.
let activeFileOpen = null;
function fileOpenPost(event) {
  window.KanbanFileOpen.postMessage(JSON.stringify(event));
}
function fileOpenFail(transfer, reason, abort = false) {
  if (activeFileOpen !== transfer) return;
  activeFileOpen = null;
  clearTimeout(transfer.timer);
  if (abort) { try { fileOpenPost({type:'abort',id:transfer.id}); } catch (_) {} }
  transfer.reject(reason instanceof Error ? reason : new Error(String(reason)));
}
function fileOpenTimeout(transfer) {
  clearTimeout(transfer.timer);
  transfer.timer = setTimeout(() =>
    fileOpenFail(transfer, new Error('Android не ответил при открытии файла'), true), 15000);
}
async function fileOpenNextChunk(transfer) {
  if (activeFileOpen !== transfer) return;
  try {
    if (transfer.offset >= transfer.blob.size) {
      fileOpenPost({type:'finish',id:transfer.id});
      fileOpenTimeout(transfer);
      return;
    }
    const bytes = new Uint8Array(await transfer.blob.slice(
      transfer.offset, transfer.offset + 32 * 1024).arrayBuffer());
    if (activeFileOpen !== transfer) return;
    transfer.pending = bytes.length;
    fileOpenPost({type:'chunk',id:transfer.id,index:transfer.index,
      data:btoa(String.fromCharCode(...bytes))});
    fileOpenTimeout(transfer);
  } catch (error) { fileOpenFail(transfer, error, true); }
}
window.kanbanFileOpenNativeResult = raw => {
  let event;
  try { event = JSON.parse(raw); } catch (_) { return; }
  const transfer = activeFileOpen;
  if (!transfer || event.id !== transfer.id) return;
  if (event.type === 'ready') void fileOpenNextChunk(transfer);
  else if (event.type === 'ack') {
    if (event.index !== transfer.index + 1 || transfer.pending <= 0) {
      fileOpenFail(transfer, new Error('Сбой передачи вложения'), true);
      return;
    }
    transfer.offset += transfer.pending;
    transfer.pending = 0; transfer.index++;
    void fileOpenNextChunk(transfer);
  } else if (event.type === 'opened') {
    clearTimeout(transfer.timer);
    activeFileOpen = null;
    transfer.resolve();
  } else if (event.type === 'error' || event.type === 'cancelled') {
    fileOpenFail(transfer, new Error(event.message || 'Не удалось открыть файл'));
  }
};
function openFileViaAndroid(blob, file) {
  if (activeFileOpen) return Promise.reject(new Error('Другой файл ещё открывается'));
  if (blob.size > MAX_VIDEO_SIZE) return Promise.reject(new Error('Файл превышает 50 МБ'));
  return new Promise((resolve, reject) => {
    const id = 'v' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
    const transfer = {id,blob,offset:0,index:0,pending:0,timer:null,resolve,reject};
    activeFileOpen = transfer;
    fileOpenTimeout(transfer);
    try {
      fileOpenPost({type:'start',id,name:file.name || 'file',
        mime:file.type || 'application/octet-stream',size:blob.size});
    } catch (error) { fileOpenFail(transfer,error); }
  });
}
async function openFile(f, title) {
  if (/^(image|video)\//.test(f.type)) {
    const galleryFiles = tempFiles.some(file => file.id === f.id)
      ? tempFiles.filter(file => (file.resultId || '') === (f.resultId || '')) : [f];
    return openLightbox({ title, files: galleryFiles }, f);
  }
  const m = await mediaGet(f.id).catch(() => null);
  if (!m?.full) { showToast('Файл не найден'); return; }
  if (window.KanbanFileOpen?.postMessage) {
    try { await openFileViaAndroid(m.full, f); }
    catch (error) { showToast('Не удалось открыть файл: ' + error.message); }
    return;
  }
  if (location.origin === 'https://appassets.androidplatform.net') {
    showToast('Открытие вложений недоступно в этой версии Android WebView');
    return;
  }
  const url = createTrackedURL(m.full), link = document.createElement('a');
  link.href = url; link.download = f.name; document.body.appendChild(link);
  link.click(); link.remove();
  setTimeout(() => revokeTrackedURL(url), 4000);
}

// ============================================================
// ATOMIC SAVE
// ============================================================
let savingTask = false;
async function saveTaskFromModal() {
  if (savingTask) return;
  if (importInProgress) { showToast('Дождитесь завершения импорта'); return; }
  if (switchingBoard) { showToast('Дождитесь переключения доски'); return; }
  savingTask = true;
  try { await _saveTask(); } finally { savingTask = false; }
}
async function _saveTask() {
  const title = $('#taskTitle').value.trim(), deadline = $('#taskDeadline').value || '';
  $('#taskTitleError').hidden = !!title;
  if (!title) { $('#taskTitle').focus(); return; }
  $('#taskDeadlineError').hidden = isValidISODate(deadline);
  if (!isValidISODate(deadline)) return;

  const pv = $('#taskParent').value, parentId = pv.startsWith('task:') ? pv.slice(5) : '';
  const par = parentId ? state.tasks.find(t => t.id === parentId) : null;
  if (parentId && !par) { showToast('Родитель не найден'); return; }
  const columnId = par ? par.columnId : pv.slice(4);
  const existing = editingTaskId ? state.tasks.find(t => t.id === editingTaskId) : null;
  let reminderTime = existing?.reminderTime || '';
  if (globalThis.KanbanTaskReminders) {
    reminderTime = $('#taskReminderEnabled').checked ? $('#taskReminderTime').value : '';
    if ($('#taskReminderEnabled').checked && (!deadline || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(reminderTime))) {
      showToast('Укажите срок и время напоминания');
      return;
    }
  }

  if (rec.starting) { showToast('Дождитесь доступа к микрофону'); return; }
  if (rec.id && !(await recStop())) return;
  const stored = [];
  try { for (const f of newFiles) stored.push(await storeFile(f)); }
  catch (e) {
    if (stored.length) await mediaDeleteUnreferenced(stored.map(x => x.id), undoMediaIds).catch(() => {});
    showToast('Не удалось сохранить файл: ' + (e.message || e)); return;
  }
  const files = [...tempFiles, ...stored];
  const attachedResults = new Set(files.map(f => f.resultId).filter(Boolean));

  const moved = !existing || existing.parentId !== parentId || existing.columnId !== columnId;
  const sib = state.tasks.filter(t => t !== existing && t.parentId === parentId && (parentId || t.columnId === columnId));
  const candidate = {
    id: existing ? existing.id : generateId(), boardId: existing ? existing.boardId : state.activeBoardId,
    columnId, parentId, title, desc: $('#taskDesc').value.trim(),
    tags: $('#taskTags').value.split(',').map(t => t.trim()).filter(Boolean),
    priority: editingPriority, deadline, files,
    ...(reminderTime ? { reminderTime } : {}),
    results: tempResults.filter(r => r.text.trim() || attachedResults.has(r.id)).map(r => ({ ...r, text: r.text.trim() })),
    checklist: tempChecklist.map(c => ({ id: c.id, text: c.text.trim(), checked: !!c.checked })).filter(c => c.text),
    order: !moved ? existing.order : (sib.length ? Math.min(...sib.map(t => t.order ?? 0)) - 1 : 0),
    createdAt: existing ? existing.createdAt : Date.now(), updatedAt: Date.now(),
    completedAt: computeCompletedAt(existing ? existing.columnId : null, columnId, existing ? existing.completedAt : null)
  };
  // Save the task and descendants atomically; never swallow child update failures.
  const descendants = existing
    ? subtree(existing.id).filter(t => t.columnId !== columnId).map(t => applyColumnChange(t, columnId))
    : [];
  try { await dbPutTasks([candidate, ...descendants]); }
  catch (e) {
    if (stored.length) await mediaDeleteUnreferenced(stored.map(x => x.id), undoMediaIds).catch(() => {});
    showToast('Не удалось сохранить: ' + e.message, null, null, 5000); return;
  }
  for (const file of newFiles) if (file._voiceDraft) forgetVoiceDraft(file._voiceDraft);

  const idx = existing ? state.tasks.findIndex(t => t.id === candidate.id) : -1;
  if (idx > -1) state.tasks[idx] = candidate; else state.tasks.push(candidate);
  for (const child of descendants) {
    const childIdx = state.tasks.findIndex(t => t.id === child.id);
    if (childIdx !== -1) state.tasks[childIdx] = child;
  }
  if (existing) existing.files.filter(f => !files.some(x => x.id === f.id)).forEach(f => scheduleMediaDelete(f.id));
  closeModal('taskModal'); notifyOtherTabs();
  if (globalThis.KanbanTaskReminders && reminderTime && reminderTime !== existing?.reminderTime) queueTaskReminders(true);
  if (existing && !existing.parentId && !candidate.parentId &&
      existing.columnId !== candidate.columnId)
    renderMovedTaskColumns([existing.columnId, candidate.columnId], [candidate.id]);
  else if (existing) renderSavedTaskCard(existing, candidate);
  else renderTaskCollectionChange(candidate, false);
  if (existing && typeof offerTaskResult === 'function') offerTaskResult(candidate.id, existing.columnId);
}

function isModalDirty() { return modalInitialSnapshot !== null && (!!rec.id || modalInitialSnapshot !== captureModalSnapshot()); }
async function tryCloseTaskModal() {
  if (savingTask) { showToast('Дождитесь сохранения задачи'); return; }
  if (isModalDirty()) {
    const ok = await confirmDialog('Закрыть без сохранения?', 'Введённые изменения будут потеряны.');
    if (!ok) return;
  }
  closeModal('taskModal');
}
function closeModal(id) {
  $('#' + id).classList.remove('open');
  releaseFocusTrap($('#' + id));
  if (lastFocusBeforeModal && typeof lastFocusBeforeModal.focus === 'function') {
    try { lastFocusBeforeModal.focus(); } catch (_) {}
    lastFocusBeforeModal = null;
  }
  if (id === 'taskModal') {
    recAbort(false); apStop('modal');
    $('#mediaPreview').querySelectorAll('[data-preview-url]').forEach(el => revokeTrackedURL(el.dataset.previewUrl));
    modalInitialSnapshot = null;
  }
}
async function duplicateTask(taskId) {
  const src = state.tasks.find(t => t.id === taskId);
  if (!src) return;
  const sameCol = state.tasks.filter(t => t.columnId === src.columnId);
  const maxOrder = sameCol.reduce((m, t) => Math.max(m, t.order ?? 0), 0);
  const files = [];
  // Only newly generated copies are eligible for rollback, never source media.
  const discardCopies = () => Promise.all(files.map(f => mediaDelete(f.id).catch(() => {})));
  try { for (const f of src.files.filter(f => !f.resultId)) { const m = await mediaGet(f.id); if (!m) continue; const id = 'm_' + generateId(); await mediaPut(id, m.full, m.thumb, m.type); files.push({ ...f, id }); } }
  catch (e) { await discardCopies(); showToast('Не удалось скопировать файлы: ' + e.message); return; }
  const copy = {
    ...src, id: generateId(), title: src.title + ' (копия)',
    tags: [...src.tags], checklist: src.checklist.map(c => ({ id: 'cl_' + generateId(), text: c.text, checked: c.checked })),
    files, results: [], completedAt: null,
    order: maxOrder + 1, createdAt: Date.now(), updatedAt: Date.now(),
    boardId: src.boardId || state.activeBoardId
  };
  delete copy.reminderTime;
  try { await dbPutTask(copy); }
  catch (e) { await discardCopies(); showToast('Не удалось дублировать: ' + e.message); return; }
  state.tasks.push(copy);
  closeModal('taskModal'); notifyOtherTabs(); renderTaskCollectionChange(copy, false);
  showToast('Задача продублирована');
}

// ============================================================
// FOCUS TRAP
// ============================================================
const focusTraps = new WeakMap();
function trapFocus(modalEl) {
  releaseFocusTrap(modalEl);
  const handler = (e) => {
    if (e.key !== 'Tab') return;
    const focusable = modalEl.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])');
    if (!focusable.length) return;
    const first = focusable[0], last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };
  modalEl.addEventListener('keydown', handler);
  focusTraps.set(modalEl, handler);
}
function releaseFocusTrap(modalEl) {
  const h = focusTraps.get(modalEl);
  if (h) { modalEl.removeEventListener('keydown', h); focusTraps.delete(modalEl); }
}

