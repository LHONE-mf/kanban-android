/* IndexedDB connection, schema and transaction boundaries. */
const {
  openStorage, dbGetAllTasks, dbPutTask, dbPutTasks, dbDeleteTasks,
  dbDeleteBoard, dbGetSettings, dbReadZipSnapshot, dbPutSettingsBulk, dbSaveBoardAndTasks,
  dbReplaceAll, mediaPut, mediaGet, mediaDelete, mediaDeleteBatch, mediaGetAllKeys, mediaDeleteUnreferenced
} = (() => {
  const DB_NAME = 'kanban_db_v2';
  const DB_VERSION = 1;
  const STORE_TASKS = 'tasks';
  const STORE_SETTINGS = 'settings';
  const STORE_MEDIA = 'media';

  let db = null;

  async function openStorage(onVersionChange) {
    db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains(STORE_TASKS)) {
          const st = d.createObjectStore(STORE_TASKS, { keyPath: 'id' });
          st.createIndex('columnId', 'columnId');
        }
        if (!d.objectStoreNames.contains(STORE_SETTINGS)) d.createObjectStore(STORE_SETTINGS, { keyPath: 'key' });
        if (!d.objectStoreNames.contains(STORE_MEDIA)) d.createObjectStore(STORE_MEDIA);
      };
      req.onsuccess = () => {
        const d = req.result;
        d.onversionchange = () => { d.close(); onVersionChange(); };
        resolve(d);
      };
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('База заблокирована. Закройте другие вкладки.'));
    });
  }
  function wrapTxError(e) {
    if (!e) return new Error('Неизвестная ошибка БД');
    if (e.name === 'QuotaExceededError' || (e.inner && e.inner.name === 'QuotaExceededError'))
      return new Error('Хранилище переполнено. Удалите старые вложения или очистите доску.');
    if (e.name === 'AbortError') return new Error('Транзакция отменена');
    return e;
  }
  async function dbGetAllTasks() {
    return new Promise((res, rej) => {
      const tx = db.transaction(STORE_TASKS, 'readonly');
      const req = tx.objectStore(STORE_TASKS).getAll();
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(wrapTxError(req.error));
    });
  }
  async function dbPutTask(task) {
    return new Promise((res, rej) => {
      const tx = db.transaction(STORE_TASKS, 'readwrite');
      tx.objectStore(STORE_TASKS).put(task);
      tx.oncomplete = () => res();
      tx.onerror = () => rej(wrapTxError(tx.error));
      tx.onabort = () => rej(wrapTxError(tx.error));
    });
  }
  async function dbPutTasks(tasks) {
    if (!tasks.length) return;
    return new Promise((res, rej) => {
      const tx = db.transaction(STORE_TASKS, 'readwrite');
      const st = tx.objectStore(STORE_TASKS);
      tasks.forEach(t => st.put(t));
      tx.oncomplete = () => res();
      tx.onerror = () => rej(wrapTxError(tx.error));
      tx.onabort = () => rej(wrapTxError(tx.error));
    });
  }
  async function dbDeleteTasks(ids) {
    return new Promise((res, rej) => {
      const tx = db.transaction(STORE_TASKS, 'readwrite');
      ids.forEach(id => tx.objectStore(STORE_TASKS).delete(id));
      tx.oncomplete = () => res();
      tx.onerror = tx.onabort = () => rej(wrapTxError(tx.error));
    });
  }
  async function dbDeleteBoard(boardId, nextBoards, nextActiveBoardId, protectedMediaIds) {
    return new Promise((res, rej) => {
      const tx = db.transaction([STORE_TASKS, STORE_SETTINGS, STORE_MEDIA], 'readwrite');
      const taskStore = tx.objectStore(STORE_TASKS);
      const settingsStore = tx.objectStore(STORE_SETTINGS);
      const mediaStore = tx.objectStore(STORE_MEDIA);
      let failure = null;
      // Only resolve or reject once IndexedDB confirms commit or rollback.
      tx.oncomplete = () => res();
      tx.onerror = event => { if (!failure) failure = event.target?.error || tx.error; };
      tx.onabort = () => rej(wrapTxError(failure || tx.error || new Error('Транзакция отменена')));
      try {
        const req = taskStore.getAll();
        req.onerror = () => { if (!failure) failure = req.error || tx.error; };
        req.onsuccess = () => {
          try {
            const removedMedia = new Set();
            const remainingMedia = new Set(protectedMediaIds());
            const mediaIds = task => {
              const ids = Array.isArray(task.files) ? task.files.map(f => f && f.id) : [];
              if (typeof task.mediaId === 'string') ids.push(task.mediaId);
              return ids.filter(id => typeof id === 'string' && id);
            };
            for (const task of req.result) {
              const isDeleted = task.boardId === boardId;
              for (const mediaId of mediaIds(task)) {
                (isDeleted ? removedMedia : remainingMedia).add(mediaId);
              }
              if (isDeleted) taskStore.delete(task.id);
            }
            for (const mediaId of removedMedia) {
              if (!remainingMedia.has(mediaId)) mediaStore.delete(mediaId);
            }
            settingsStore.put({ key: 'boards', value: nextBoards });
            settingsStore.put({ key: 'activeBoardId', value: nextActiveBoardId });
          } catch (e) {
            failure = e;
            try { tx.abort(); } catch (_) { rej(wrapTxError(e)); }
          }
        };
      } catch (e) {
        failure = e;
        try { tx.abort(); } catch (_) { rej(wrapTxError(e)); }
      }
    });
  }

  async function dbGetSettings() {
    return new Promise((res, rej) => {
      const tx = db.transaction(STORE_SETTINGS, 'readonly');
      const req = tx.objectStore(STORE_SETTINGS).getAll();
      req.onsuccess = () => { const map = {}; req.result.forEach(r => map[r.key] = r.value); res(map); };
      req.onerror = () => rej(wrapTxError(req.error));
    });
  }
  function dbReadZipSnapshot() {
    return new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_TASKS, STORE_SETTINGS, STORE_MEDIA], 'readonly');
      const tasks = tx.objectStore(STORE_TASKS).getAll();
      const settings = tx.objectStore(STORE_SETTINGS).getAll();
      const media = tx.objectStore(STORE_MEDIA);
      const records = new Map();
      tasks.onsuccess = () => {
        const ids = new Set();
        for (const task of tasks.result) {
          for (const file of Array.isArray(task.files) ? task.files : []) {
            if (typeof file?.id === 'string') ids.add(file.id);
          }
          if (!Array.isArray(task.files) && typeof task.mediaId === 'string') ids.add(task.mediaId);
        }
        for (const id of ids) {
          const request = media.get(id);
          // IndexedDB returns Blob handles. ZIP reads one handle in bounded chunks.
          request.onsuccess = () => records.set(id, request.result);
        }
      };
      tx.oncomplete = () => resolve({ tasks: tasks.result, records,
        settings: Object.fromEntries(settings.result.map(row => [row.key, row.value])) });
      tx.onabort = () => reject(wrapTxError(tx.error));
    });
  }
  async function dbPutSettingsBulk(entries) {
    return new Promise((res, rej) => {
      const tx = db.transaction(STORE_SETTINGS, 'readwrite');
      const st = tx.objectStore(STORE_SETTINGS);
      entries.forEach(([k, v]) => st.put({ key: k, value: v }));
      tx.oncomplete = () => res();
      tx.onerror = () => rej(wrapTxError(tx.error));
      tx.onabort = () => rej(wrapTxError(tx.error));
    });
  }
  async function dbReplaceAll(plan) {
    return new Promise((res, rej) => {
      const tx = db.transaction([STORE_TASKS, STORE_SETTINGS, STORE_MEDIA], 'readwrite');
      let failure = null;
      // A request error fires before the transaction has finished rolling back.
      // Preserve its cause, but only reject after onabort confirms rollback.
      tx.oncomplete = () => res();
      tx.onerror = event => {
        if (!failure) failure = event.target?.error || tx.error;
      };
      tx.onabort = () => rej(wrapTxError(failure || tx.error));
      try {
        const ts = tx.objectStore(STORE_TASKS);
        const ss = tx.objectStore(STORE_SETTINGS);
        const ms = tx.objectStore(STORE_MEDIA);
        if (plan.stagedMedia) {
          const { session, ids } = plan.stagedMedia;
          // Queue reads before clear; their callbacks queue final writes after clear.
          for (const id of ids) {
            const request = ms.get([session, id]);
            request.onsuccess = () => {
              try {
                if (!request.result?.full) throw new Error('Временное вложение отсутствует');
                ms.put(request.result, id);
              } catch (error) { failure = error; tx.abort(); }
            };
          }
        }
        ts.clear(); ss.clear(); ms.clear();
        plan.tasks.forEach(t => ts.put(t));
        ss.put({ key: 'boards', value: plan.boards });
        ss.put({ key: 'activeBoardId', value: plan.activeBoardId });
        if (plan.dayPlan) ss.put({ key: 'comrade_day_plan_v1', value: plan.dayPlan });
        if (plan.settings) {
          for (const [key, value] of Object.entries(plan.settings)) {
            if (key !== 'boards' && key !== 'activeBoardId') ss.put({ key, value });
          }
        }
        if (!plan.stagedMedia) {
          for (const [id, m] of Object.entries(plan.media)) {
            ms.put({ full: m.full, thumb: m.thumb, type: m.type }, id);
          }
        }
      } catch (e) {
        failure = e;
        try { tx.abort(); } catch (_) { rej(wrapTxError(e)); }
      }
    });
  }
  async function mediaPut(id, blob, thumb, type) {
    return new Promise((res, rej) => {
      const tx = db.transaction(STORE_MEDIA, 'readwrite');
      tx.objectStore(STORE_MEDIA).put({ full: blob, thumb, type }, id);
      tx.oncomplete = () => res();
      tx.onerror = () => rej(wrapTxError(tx.error));
      tx.onabort = () => rej(wrapTxError(tx.error));
    });
  }
  async function mediaGet(id) {
    return new Promise((res, rej) => {
      const tx = db.transaction(STORE_MEDIA, 'readonly');
      const req = tx.objectStore(STORE_MEDIA).get(id);
      req.onsuccess = () => res(req.result || null);
      req.onerror = () => rej(wrapTxError(req.error));
    });
  }
  async function mediaDelete(id) {
    return mediaDeleteBatch([id]);
  }
  async function mediaDeleteBatch(ids) {
    if (!ids.length) return;
    return new Promise((res, rej) => {
      const tx = db.transaction(STORE_MEDIA, 'readwrite');
      const media = tx.objectStore(STORE_MEDIA);
      for (const id of ids) media.delete(id);
      tx.oncomplete = () => res();
      tx.onabort = () => rej(wrapTxError(tx.error));
    });
  }
  async function mediaDeleteUnreferenced(ids, protectedMediaIds) {
    if (!ids.length) return;
    return new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_TASKS, STORE_MEDIA], 'readwrite');
      const request = tx.objectStore(STORE_TASKS).getAll();
      const media = tx.objectStore(STORE_MEDIA);
      const candidates = new Set(ids);
      request.onsuccess = () => {
        for (const id of protectedMediaIds()) candidates.delete(id);
        for (const task of request.result) {
          if (typeof task.mediaId === 'string') candidates.delete(task.mediaId);
          for (const file of Array.isArray(task.files) ? task.files : []) candidates.delete(file?.id);
        }
        for (const id of candidates) media.delete(id);
      };
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(wrapTxError(tx.error));
    });
  }
  async function mediaGetAllKeys() {
    return new Promise((res, rej) => {
      const tx = db.transaction(STORE_MEDIA, 'readonly');
      const req = tx.objectStore(STORE_MEDIA).getAllKeys();
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(wrapTxError(req.error));
    });
  }

  async function dbSaveBoardAndTasks(boards, activeBoardId, changedTasks) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_TASKS, STORE_SETTINGS], 'readwrite');
      const ts = tx.objectStore(STORE_TASKS), ss = tx.objectStore(STORE_SETTINGS);
      changedTasks.forEach(t => ts.put(t));
      ss.put({ key: 'boards', value: boards });
      ss.put({ key: 'activeBoardId', value: activeBoardId });
      tx.oncomplete = resolve;
      tx.onerror = tx.onabort = () => reject(wrapTxError(tx.error));
    });
  }

  return {
    openStorage, dbGetAllTasks, dbPutTask, dbPutTasks, dbDeleteTasks,
    dbDeleteBoard, dbGetSettings, dbReadZipSnapshot, dbPutSettingsBulk, dbSaveBoardAndTasks,
    dbReplaceAll, mediaPut, mediaGet, mediaDelete, mediaDeleteBatch, mediaGetAllKeys, mediaDeleteUnreferenced
  };
})();
