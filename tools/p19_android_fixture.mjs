import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

class ContextLost extends Error {}

async function waitFor(check, message) {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(message);
}

async function evaluate(fn, ...args) {
  const response = await fetch('http://127.0.0.1:9221/json', { signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error(`DevTools target discovery returned HTTP ${response.status}`);
  const targets = await response.json();
  const page = targets.find(target => target.url === 'https://appassets.androidplatform.net/assets/kanban.html');
  if (!page) throw new ContextLost('Comrade Kanban WebView target unavailable');
  const expression = `(async () => {
    const waitFor = ${waitFor};
    await waitFor(() => document.readyState === 'complete' && document.querySelector('#board .column') &&
      document.querySelector('#importFile')?.onchange && window.KanbanJapaneseProgress?.postMessage,
      'Comrade did not render its initial board or register the native progress bridge');
    return (${fn})(...${JSON.stringify(args)});
  })()`;
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  try {
    return await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('WebView command timed out')), 90000);
      const fail = error => { clearTimeout(timeout); reject(error); };
      socket.addEventListener('close', () => fail(new ContextLost('WebView debugging connection closed')));
      socket.addEventListener('error', () => fail(new ContextLost('WebView debugging connection failed')));
      socket.addEventListener('open', () => socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: {
        expression, awaitPromise: true, returnByValue: true
      } })), { once: true });
      socket.addEventListener('message', event => {
        const message = JSON.parse(event.data);
        if (message.id !== 1) return;
        clearTimeout(timeout);
        if (message.error) {
          const detail = message.error.message;
          const lost = /Execution context was destroyed|Cannot find (default execution )?context|Inspected target navigated or closed/.test(detail);
          reject(lost ? new ContextLost(detail) : new Error(JSON.stringify(message.error)));
        } else if (message.result.exceptionDetails) {
          reject(new Error(message.result.exceptionDetails.exception?.description || message.result.exceptionDetails.text));
        } else {
          resolve(message.result.result.value);
        }
      });
    });
  } finally {
    socket.close();
  }
}

async function readStage(stage, fn) {
  const deadline = Date.now() + 45000;
  for (;;) {
    try { return await evaluate(fn); }
    catch (error) {
      if (!(error instanceof ContextLost) || Date.now() >= deadline) throw new Error(stage, { cause: error });
      console.warn(`${stage}: ${error.message}; reconnecting for a read`);
      await delay(250);
    }
  }
}

async function importStep(stage, fn, ...args) {
  console.log(stage);
  try { await evaluate(fn, ...args); }
  catch (error) {
    if (!(error instanceof ContextLost)) throw new Error(stage, { cause: error });
    console.warn(`${stage}: ${error.message}; checking the result without repeating the action`);
  }
}

const mode = process.argv[2];
const nativeJapanese = {
  question_count: 7, correct_count: 5, current_question: 3, next_question: 8,
  katakana_unlocked: false, review_queue: '2,5'
};

async function seed() {
  await importStep('seed: offer the v5 JSON fixture',
    nativeJapanese => {
      // The baseline sweeps orphaned blobs using its in-memory task list.
      // Import updates that list as well as committing tasks and media together.
      if (document.querySelector('[data-task-id="p19-root"]')) throw new Error('Fixture already imported');
      const boards = [{ id: 'p19-test-board', name: 'P19 test board', columns: [
        { id: 'todo', title: 'Todo', color: '#7a7a7a', isDone: false },
        { id: 'done', title: 'Done', color: '#339933', isDone: true }
      ] }];
      const common = {
        boardId: boards[0].id, columnId: 'todo', title: '', desc: 'Synthetic P19 integration fixture',
        tags: ['synthetic'], priority: 'normal', deadline: '', order: 0, completedAt: null,
        createdAt: 1733000100000, updatedAt: 1733000200000, checklist: [], results: [], files: []
      };
      const samples = 32000;
      const wav = new ArrayBuffer(44 + 2 * samples);
      const view = new DataView(wav);
      const ascii = (offset, chars) => [...chars].forEach((letter, index) => view.setUint8(offset + index, letter.charCodeAt(0)));
      ascii(0, 'RIFF'); view.setUint32(4, wav.byteLength - 8, true); ascii(8,'WAVE'); ascii(12,'fmt ');
      view.setUint32(16,16,true); view.setUint16(20,1,true); view.setUint16(22,1,true);
      view.setUint32(24,8000,true); view.setUint32(28,16000,true); view.setUint16(32,2,true);
      view.setUint16(34,16,true); ascii(36,'data'); view.setUint32(40,2*samples,true);
      for (let i = 0; i < samples; i++) view.setInt16(44+2*i, Math.floor(900 * Math.sin(2*Math.PI*400*i/8000)), true);
      const audio = 'data:audio/wav;base64,' + btoa(Array.from(new Uint8Array(wav), byte => String.fromCharCode(byte)).join(''));
      const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3f8AAAAASUVORK5CYII=';
      const parent = { ...common, id: 'p19-root', title: 'Upgrade fixture: parent', parentId: '',
        results: [{ id: 'r-old', text: 'P19 existing result', createdAt: 1733000500000, updatedAt: 1733000500000 }],
        files: [
          { id: 'p19-photo', name: 'old.png', type: 'image/png' },
          { id: 'p19-wav', name: 'old.wav', type: 'audio/wav', resultId: 'r-old', dur: 4, peaks: [10,50,10] }
        ], checklist: [{ id: 'c-old', text: 'P19 checklist', checked: true }]
      };
      const child = { ...common, id: 'p19-child', title: 'Upgrade fixture: child', parentId: 'p19-root', order: 1 };
      const archive = {
        version: 5, boards, activeBoardId: boards[0].id, tasks: [parent, child],
        media: {
          'p19-photo': { data: png, type: 'image/png', thumb: png },
          'p19-wav': { data: audio, type: 'audio/wav' }
        },
        dayPlan: { date: '2026-11-25', ids: ['p19-root'], updatedAt: 1733000050000 },
        japanese: { 'kanban-japanese-hiragana-v1': JSON.stringify(['あ']) },
        nativeJapanese
      };
      const importFile = document.querySelector('#importFile');
      const files = new DataTransfer();
      files.items.add(new File([JSON.stringify(archive)], 'p19-fixture.json', { type: 'application/json' }));
      importFile.files = files.files;
      importFile.dispatchEvent(new Event('change', { bubbles: true }));
    }, nativeJapanese);
  await readStage('seed: wait for import confirmation', () => waitFor(() =>
    document.querySelector('#confirmModal.open #confirmOk')?.onclick &&
    document.querySelector('#confirmTitle').textContent === 'Импорт данных',
  'Baseline did not offer to import the v5 fixture'));
  await importStep('seed: confirm the v5 JSON import', () => {
    const confirm = document.querySelector('#confirmModal.open #confirmOk');
    if (!confirm?.onclick || document.querySelector('#confirmTitle').textContent !== 'Импорт данных') {
      throw new Error('The import confirmation is no longer open');
    }
    confirm.click();
  });
  await readStage('seed: wait for the committed card', () => waitFor(() =>
    document.querySelector('[data-task-id="p19-root"]'), 'Import did not render p19-root'));
  // Verify the actual commit and both progress stores even if the click reply was lost.
  await snapshot('seed: verify the committed import');
  await evaluate(() => {
    // Exercise the real legacy Pomodoro record, loaded at the next startup.
    const now = new Date(), pad = number => String(number).padStart(2, '0');
    const day = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
    localStorage.setItem('kanban_pomo', JSON.stringify({ mode: 'focus', left: 300, sessions: 2, running: false, day }));
  });
}

async function snapshot(stage) {
  const result = await readStage(stage,
    async () => {
      const db = await new Promise((ok, fail) => {
        const req = indexedDB.open('kanban_db_v2', 1);
        req.onupgradeneeded = () => req.transaction.abort();
        req.onsuccess = () => ok(req.result);
        req.onerror = () => fail(req.error);
      });
      const tx = db.transaction(['tasks','media','settings'], 'readonly');
      const wait = request => new Promise((ok, fail) => { request.onsuccess = () => ok(request.result); request.onerror = fail; });
      const media = tx.objectStore('media');
      const [tasks, photo, audio, mediaIds, settings] = await Promise.all([
        wait(tx.objectStore('tasks').getAll()), wait(media.get('p19-photo')), wait(media.get('p19-wav')),
        wait(media.getAllKeys()), wait(tx.objectStore('settings').getAll())
      ]).finally(() => db.close());
      const taskIds = tasks.map(task => task.id);
      const settingKeys = ['boards', 'activeBoardId', 'comrade_day_plan_v1'];
      const missing = [
        ...['p19-root', 'p19-child'].filter(id => !taskIds.includes(id)),
        ...settingKeys.filter(key => !settings.some(row => row.key === key)),
        ...[['p19-photo', photo], ['p19-wav', audio]].filter(([, row]) => !(row?.full instanceof Blob)).map(([id]) => id)
      ];
      const board = document.querySelector('#boardSelect').value;
      const rootRendered = Boolean(document.querySelector('[data-task-id="p19-root"]'));
      if (missing.length || board !== 'p19-test-board' || !rootRendered) {
        throw new Error('Fixture state mismatch ' + JSON.stringify({ missing, taskIds, mediaIds, board, rootRendered }));
      }
      const checksum = async blob => [...new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))]
        .map(byte => byte.toString(16).padStart(2, '0')).join('');
      const japanese = localStorage.getItem('kanban-japanese-hiragana-v1');
      const nativeJapanese = await new Promise((resolve, reject) => {
        const id = 'p19-progress-snapshot';
        const original = window.comradeJapaneseNativeResult;
        const timeout = setTimeout(() => {
          window.comradeJapaneseNativeResult = original;
          reject(new Error('Android did not return Japanese mini-quiz progress'));
        }, 8000);
        window.comradeJapaneseNativeResult = raw => {
          const event = JSON.parse(raw);
          if (event.id !== id) { original(raw); return; }
          clearTimeout(timeout);
          window.comradeJapaneseNativeResult = original;
          if (event.type === 'read') resolve(event.data);
          else reject(new Error('Japanese mini-quiz read failed: ' + raw));
        };
        window.KanbanJapaneseProgress.postMessage(JSON.stringify({ id, type: 'read' }));
      });
      return {
        tasks, settings: settings.filter(row => settingKeys.includes(row.key)),
        photo: await checksum(photo.full), audio: await checksum(audio.full), japanese, nativeJapanese,
        legacyPomo: localStorage.getItem('kanban_pomo')
      };
    });
  assert.deepEqual(result.tasks.map(task => task.id), ['p19-child', 'p19-root']);
  const [child, parent] = result.tasks;
  assert.equal(child.parentId, parent.id);
  assert.deepEqual(parent.files.map(file => [file.id, file.resultId]), [['p19-photo', undefined], ['p19-wav', 'r-old']]);
  assert.equal(parent.results[0]?.text, 'P19 existing result');
  assert.deepEqual(parent.checklist, [{ id: 'c-old', text: 'P19 checklist', checked: true }]);
  assert.deepEqual(result.settings.find(row => row.key === 'comrade_day_plan_v1').value,
    { date: '2026-11-25', ids: ['p19-root'], updatedAt: 1733000050000 });
  assert.deepEqual(JSON.parse(result.japanese), ['あ'], 'WebView Japanese progress');
  assert.deepEqual(result.nativeJapanese, nativeJapanese, 'Native Japanese progress');
  assert.equal(result.photo, '1a7e2ba21fa532bd175d3ae13bac894b651f4bd9f836c6efc660944dcc44e735');
  assert.equal(result.audio, 'be415da009d563c7e3dcff285f0aeba4f9c18e156becf9681b72d3aaa8068ee9');
  return result;
}

if (mode === 'seed') {
  await readStage('seed: wait for the initial board', () => true);
  await seed();
} else if (mode === 'snapshot') {
  const result = await snapshot('snapshot: verify persisted fixture');
  const legacyPomo = JSON.parse(result.legacyPomo);
  assert.equal(legacyPomo?.left, 300, 'Legacy Pomodoro time');
  assert.equal(legacyPomo?.sessions, 2, 'Legacy Pomodoro sessions');
  if (process.argv[3]) await fs.writeFile(process.argv[3], JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ tasks: result.tasks.map(task => task.id), photo: result.photo, audio: result.audio,
    japanese: result.japanese, nativeJapanese: result.nativeJapanese }));
} else if (mode === 'smoke') {
  const result = await evaluate(async () => {
    const native = ['KanbanVoice', 'KanbanMedia', 'KanbanGallery', 'KanbanPomo', 'KanbanTaskReminders'];
    const available = Object.fromEntries(native.map(name => [name, !!globalThis[name]?.postMessage]));
    const root = document.querySelector('[data-task-id="p19-root"]');
    if (!root) throw new Error('Updated app cannot render the old card');
    const player = root.querySelector('.ap-play');
    if (!player) throw new Error('Updated app cannot find the old audio');
    const mediaEvents = [];
    const original = window.kanbanMediaNativeResult;
    window.kanbanMediaNativeResult = raw => { mediaEvents.push(JSON.parse(raw).type); original(raw); };
    player.click();
    for (let i = 0; i < 50 && !mediaEvents.includes('state'); i++) await new Promise(resolve => setTimeout(resolve, 200));
    player.click();
    return { available, pomo: document.querySelector('#pomoTime').textContent,
      sessions: document.querySelector('#pomoMode').textContent, audioEvents: mediaEvents };
  });
  console.log(JSON.stringify(result));
  assert.ok(Object.values(result.available).every(Boolean));
  assert.equal(result.pomo, '05:00');
  assert.match(result.sessions, /2/);
  assert.ok(result.audioEvents.includes('loaded'), 'Legacy WAV not handled by native player');
  assert.ok(result.audioEvents.includes('state'), 'Native player did not report playback');
} else { throw new Error('Unknown fixture operation'); }
