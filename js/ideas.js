// Névtelen ötletdoboz a GYIK oldal alján (faq.html#otletdoboz).
// A mentett dokumentumba CSAK a szöveg és a kiszolgáló ideje kerül: se név, se
// e-mail, se uid, akkor sem, ha a vendég be van lépve (a firestore.rules más
// mezőt nem is enged). Az ötleteket az admin olvassa (js/admin-ideas.js).
import { collection, addDoc, serverTimestamp } from 'https://www.gstatic.com/firebasejs/12.11.0/firebase-firestore.js';
import { db } from './firebase-config.js';

const MIN_LENGTH = 3;                // a szabály is ennyit kér (szóközök nélkül)
const MAX_LENGTH = 1000;
const PAUSE_MS = 3 * 60 * 1000;      // két küldés között, csak ezen a készüléken
const SLOW_MS = 10000;               // ennyi után jelezzük, hogy a küldés még tart
const SENT_KEY = 'bs-idea-sent-at';

const TEXT = {
  send: 'Elküldöm',
  sending: 'Küldés...',
  ok: 'Köszönjük, megkaptuk!',
  tooShort: 'Írj legalább pár szót.',
  slow: 'Lassú a kapcsolat, a küldés még tart. Ne zárd be az oldalt.',
  error: 'Most nem sikerült elküldeni. A szöveged itt maradt, próbáld újra egy kicsit később.',
  pause: 'Köszönjük! Újabb ötletet pár perc múlva tudsz küldeni.'
};

// Az utolsó küldés ideje. Ha a böngésző tiltja a localStorage-t, a szünet csak
// a lap élettartamára szól (memória), a küldés így is működik.
let sentAtMemory = 0;
function lastSentAt() {
  let stored = 0;
  try { stored = Number(localStorage.getItem(SENT_KEY)) || 0; } catch { /* tiltott tároló */ }
  return Math.max(sentAtMemory, stored);
}
function markSent() {
  sentAtMemory = Date.now();
  try { localStorage.setItem(SENT_KEY, String(sentAtMemory)); } catch { /* tiltott tároló */ }
}
// Jövőbeli (elállított órából maradt) időpont nem tart vissza.
function inPause() {
  const since = Date.now() - lastSentAt();
  return since >= 0 && since < PAUSE_MS;
}

function initIdeaBox() {
  const form = document.getElementById('idea-form');
  const field = document.getElementById('idea-text');
  const trap = document.getElementById('idea-topic');
  const count = document.getElementById('idea-count');
  const status = document.getElementById('idea-status');
  const button = document.getElementById('idea-send');
  if (!form || !field || !status || !button) return;

  let sending = false;

  const updateCount = () => { if (count) count.textContent = `${field.value.length}/${MAX_LENGTH}`; };
  // Az állapot állandó role="status" elem: csak a szövege cserélődik.
  const setStatus = (text, isError = false) => {
    status.textContent = text;
    status.classList.toggle('is-error', isError);
  };
  const showSent = () => {
    field.value = '';
    updateCount();
    setStatus(TEXT.ok);
  };

  field.addEventListener('input', updateCount);
  updateCount(); // visszalépésnél a böngésző visszaadhatja a beírt szöveget

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    // Egy koppintásból egy küldés: offline a Firestore sorba teszi az írást,
    // ezért a gomb a Promise végéig tiltva marad.
    if (sending) return;

    // Mézesmadzag: ember nem látja és nem éri el. Ha ki van töltve, sikert
    // mutatunk, de nem küldünk semmit.
    if (trap && trap.value) { showSent(); return; }

    const text = field.value.trim();
    if (text.length < MIN_LENGTH) { setStatus(TEXT.tooShort, true); field.focus(); return; }
    if (inPause()) { setStatus(TEXT.pause); return; }

    sending = true;
    button.disabled = true;
    button.textContent = TEXT.sending;
    field.readOnly = true;
    setStatus('');
    const slow = setTimeout(() => setStatus(TEXT.slow), SLOW_MS);
    try {
      await addDoc(collection(db, 'ideas'), { text, createdAt: serverTimestamp() });
      markSent();
      showSent();
    } catch {
      // A szöveg a mezőben marad.
      setStatus(TEXT.error, true);
    } finally {
      clearTimeout(slow);
      sending = false;
      field.readOnly = false;
      button.textContent = TEXT.send;
      button.disabled = false;
      // A tiltott gombról a fókusz elveszhet: visszaadjuk.
      if (document.activeElement === document.body) button.focus({ preventScroll: true });
    }
  });
  // Innentől ez a modul küld: a faq.html űrlap utáni szkriptje eddig fogta meg a gombot.
  form.dataset.ready = '1';
}

initIdeaBox();
