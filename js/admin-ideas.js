// Névtelen ötletdoboz az adminban (Beállítások fül, #ideas-admin).
// Az ötleteket a vendégek a GYIK oldal aljáról küldik (js/ideas.js): a
// dokumentumban csak a szöveg és a kiszolgáló ideje van. Itt:
//  - az oldal megnyitásakor egyetlen számlálás (getCountFromServer) adja a
//    Beállítások fül jelvényét: a legutóbbi megnézés óta érkezett ötletek száma;
//  - a lista csak a Beállítások megnyitásakor töltődik le (legfeljebb 50 ötlet),
//    és a megnyitása nullázza a számlálót;
//  - a „legutóbb megnézve" időpont a localStorage-ban van (készülékenként),
//    mert a nyilvános settings gyűjteménybe ezért nem érdemes írni.
// A felület segédfüggvényeit (értesítés, megerősítés, várakozásjelző) az
// admin.html adja át, így ez a fájl a ui.js-ből semmit nem importál név szerint.
import {
  collection, doc, query, where, orderBy, limit, deleteDoc,
  getDocsFromServer, getCountFromServer, Timestamp
} from 'https://www.gstatic.com/firebasejs/12.11.0/firebase-firestore.js';
import { db } from './firebase-config.js';

export const IDEAS_LIMIT = 50;
const LAST_SEEN_KEY = 'bs-ideas-last-seen';
const ideasRef = collection(db, 'ideas');

const TEXT = {
  loading: 'Betöltés...',
  empty: 'Még nem jött ötlet.',
  loadFailed: 'Az ötleteket nem sikerült betölteni. Ellenőrizd az internetkapcsolatot, és próbáld újra.',
  // Nem a hálózat a hiba: a kiszolgáló elutasította a kérést (például még nincs kint a szabály).
  denied: 'Az ötletek most nem olvashatók. Próbáld újra később.',
  retry: 'Újra',
  remove: 'Törlés',
  confirm: 'Törlöd ezt az ötletet? Nem lehet visszahozni.',
  removed: 'Ötlet törölve.',
  removeFailed: 'Az ötletet nem sikerült törölni. Próbáld újra!',
  removeStalled: 'A törlés a kapcsolat visszatérésére vár, ne zárd be az oldalt.'
};
const newIdeasText = (n) => `${n} új ötlet`;

// ── „Legutóbb megnézve" (másodperc + nanomásodperc, a Timestamp pontosságával) ──
// Ha a böngésző tiltja a localStorage-t, csak a lap élettartamára jegyezzük meg.
let lastSeenMemory = null;
function readLastSeen() {
  try {
    const v = JSON.parse(localStorage.getItem(LAST_SEEN_KEY));
    if (v && Number.isFinite(v.s) && Number.isFinite(v.n) && v.s >= 0 && v.n >= 0 && v.n < 1e9) return { s: v.s, n: v.n };
  } catch { /* hibás vagy tiltott tároló */ }
  return lastSeenMemory;
}
function writeLastSeen(seen) {
  lastSeenMemory = seen;
  try { localStorage.setItem(LAST_SEEN_KEY, JSON.stringify(seen)); } catch { /* tiltott tároló */ }
}
const isAfter = (a, b) => !b || a.s > b.s || (a.s === b.s && a.n > b.n);

// ── Adat ────────────────────────────────────────────────────
// A legutóbbi megnézés óta érkezett ötletek száma: egyetlen összesítő lekérdezés.
export async function countNewIdeas() {
  const seen = readLastSeen();
  const since = seen ? new Timestamp(seen.s, seen.n) : new Timestamp(0, 0);
  const snap = await getCountFromServer(query(ideasRef, where('createdAt', '>', since)));
  return snap.data().count;
}

// A legfrissebb ötletek, csak a kiszolgálóról: offline hibát ad, nem üres listát.
export async function listIdeas() {
  const snap = await getDocsFromServer(query(ideasRef, orderBy('createdAt', 'desc'), limit(IDEAS_LIMIT)));
  return snap.docs.map((d) => {
    const data = d.data();
    const at = data.createdAt;
    return {
      id: d.id,
      text: typeof data.text === 'string' ? data.text : '',
      at: at && Number.isFinite(at.seconds) ? { s: at.seconds, n: at.nanoseconds || 0 } : null
    };
  });
}

export function deleteIdea(id) {
  return deleteDoc(doc(db, 'ideas', id));
}

// Csak a nap látszik (budapesti idő szerint), óra és perc nem: a pontos
// időpontból könnyebb volna kitalálni, ki írta.
export function ideaDay(at) {
  if (!at) return '';
  try {
    return new Date(at.s * 1000).toLocaleDateString('hu-HU', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'Europe/Budapest' });
  } catch { return ''; }
}

// ── Felület ─────────────────────────────────────────────────
// section: a #ideas-admin kártya (benne #ideas-new-count és #ideas-list-box);
// badge: a Beállítások fül jelvénye. Eredménye:
//   refreshCount():  a jelvény számlálása (oldalanként egyszer sikerül; hibánál
//                    a jelvény rejtve marad, a következő hívás újra próbálja)
//   openList():      a lista letöltése (egyszer; sikertelen betöltés után újra)
//   retryIfFailed(): a visszatérő hálózat után
export function initAdminIdeas({ section, badge, showToast, showConfirm, startStallNotice, stopStallNotice }) {
  const box = section?.querySelector('#ideas-list-box');
  const newCount = section?.querySelector('#ideas-new-count');
  const noop = { refreshCount() {}, openList() {}, retryIfFailed() {} };
  if (!section || !box) return noop;

  let countState = 'idle';  // 'idle' | 'loading' | 'done' | 'failed'
  let listState = 'idle';   // 'idle' | 'loading' | 'loaded' | 'failed'
  let listOpened = false;   // a lista megnyílt: a számláló nullán marad
  let busy = false;         // törlés folyamatban
  let ideas = [];
  let newIds = new Set();   // a megnyitáskor újnak számító ötletek

  function setBadge(n) {
    if (!badge) return;
    badge.textContent = '';
    if (n > 0) {
      const num = document.createElement('span');
      num.setAttribute('aria-hidden', 'true');
      num.textContent = n > 99 ? '99+' : String(n);
      const sr = document.createElement('span');
      sr.className = 'visually-hidden';
      sr.textContent = `, ${newIdeasText(n)}`;
      badge.append(num, sr);
    }
    badge.hidden = !(n > 0);
  }

  async function refreshCount() {
    if (listOpened || countState === 'loading' || countState === 'done') return;
    countState = 'loading';
    try {
      const n = await countNewIdeas();
      countState = 'done';
      if (!listOpened) setBadge(n);
    } catch (err) {
      // Például a szabály még nincs kint: nincs jelvény, az admin többi része zavartalan.
      countState = 'failed';
      console.warn('Ötletek számlálása:', err?.message || err);
    }
  }

  function message(text) {
    const p = document.createElement('p');
    p.className = 'small text-muted mb-0';
    p.textContent = text;
    box.replaceChildren(p);
  }

  function renderFailed(text = TEXT.loadFailed) {
    const wrap = document.createElement('div');
    wrap.setAttribute('role', 'alert');
    const p = document.createElement('p');
    p.className = 'small text-danger mb-2';
    p.textContent = text;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-sm btn-sage-outline btn-tap px-4';
    btn.textContent = TEXT.retry;
    btn.addEventListener('click', async () => {
      await loadList();
      focusRow(-1); // sikernél a címre, újabb hibánál az új „Újra" gombra
    });
    wrap.append(p, btn);
    box.replaceChildren(wrap);
  }

  // A megnyomott gomb eltűnt az újrarajzoláskor: ha a fókusz emiatt elveszett, a
  // megadott (vagy az utolsó) sor gombjára kerül. Üres listánál és -1-nél a címre,
  // sikertelen betöltésnél az „Újra" gombra.
  function focusRow(index) {
    if (document.activeElement !== document.body) return;
    const buttons = [...box.querySelectorAll('button')];
    const row = listState === 'failed' ? buttons[0] : index >= 0 && buttons[Math.min(index, buttons.length - 1)];
    (row || section.querySelector('#ideas-title'))?.focus();
  }

  function renderNewCount() {
    if (!newCount) return;
    const n = ideas.filter(i => newIds.has(i.id)).length;
    newCount.textContent = n ? newIdeasText(n) : '';
    newCount.hidden = !n;
  }

  function renderList() {
    renderNewCount();
    if (!ideas.length) { message(TEXT.empty); return; }
    const ul = document.createElement('ul');
    ul.className = 'idea-list';
    for (const idea of ideas) {
      const li = document.createElement('li');
      li.className = 'idea-row' + (newIds.has(idea.id) ? ' is-new' : '');
      const body = document.createElement('div');
      body.className = 'idea-body';
      const day = document.createElement('p');
      day.className = 'idea-day small text-muted mb-1';
      day.textContent = ideaDay(idea.at);
      // A vendég szövege csak szövegként (textContent), a saját sortöréseivel.
      const text = document.createElement('p');
      text.className = 'idea-body-text';
      text.textContent = idea.text;
      body.append(day, text);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-sm btn-sage-outline btn-tap flex-shrink-0';
      btn.dataset.ideaDelete = idea.id;
      btn.textContent = TEXT.remove;
      btn.disabled = busy;
      li.append(body, btn);
      ul.append(li);
    }
    box.replaceChildren(ul);
  }

  async function loadList() {
    if (listState === 'loading') return;
    listState = 'loading';
    message(TEXT.loading);
    if (newCount) newCount.hidden = true;
    let rows;
    try {
      rows = await listIdeas();
    } catch (err) {
      console.warn('Ötletek betöltése:', err?.message || err);
      listState = 'failed';
      renderFailed(err?.code === 'permission-denied' ? TEXT.denied : TEXT.loadFailed);
      return;
    }
    listState = 'loaded';
    // Az első sikeres megnyitás: ami a legutóbbi megnézés óta jött, az új. A
    // megnyitás nullázza a számlálót, a „megnézve" időpont a legfrissebb ötleté.
    if (!listOpened) {
      listOpened = true;
      const seen = readLastSeen();
      newIds = new Set(rows.filter(r => r.at && isAfter(r.at, seen)).map(r => r.id));
      const newest = rows.find(r => r.at);
      if (newest && isAfter(newest.at, seen)) writeLastSeen(newest.at);
      setBadge(0);
    }
    ideas = rows;
    renderList();
  }

  function openList() {
    if (listState === 'idle' || listState === 'failed') loadList();
  }

  function setBusy(on) {
    busy = on;
    box.querySelectorAll('[data-idea-delete]').forEach(b => { b.disabled = on; });
  }

  box.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-idea-delete]');
    if (!btn || busy || btn.disabled) return;
    const id = btn.dataset.ideaDelete;
    // A { confirmLabel } új paraméter: egy régi ui.js figyelmen kívül hagyja („Igen" marad).
    const ok = await showConfirm(TEXT.confirm, { confirmLabel: TEXT.remove });
    if (!ok || busy) return;
    setBusy(true);
    // Offline a Firestore sorba teszi a törlést: 10 mp után jelezzük, hogy még tart.
    const stall = startStallNotice?.(TEXT.removeStalled);
    let removed = false;
    try {
      await deleteIdea(id);
      removed = true;
    } catch (err) {
      console.warn('Ötlet törlése:', err?.message || err);
      showToast(TEXT.removeFailed, 'error', 7000);
    } finally {
      if (stall) stopStallNotice?.(stall);
      setBusy(false);
    }
    if (!removed) {
      // A sor megmaradt: a tiltás miatt elveszett fókusz vissza a gombjára.
      if (document.activeElement === document.body) btn.focus({ preventScroll: true });
      return;
    }
    const index = ideas.findIndex(i => i.id === id);
    const wasFull = ideas.length >= IDEAS_LIMIT;
    ideas = ideas.filter(i => i.id !== id);
    renderList();
    showToast(TEXT.removed, 'success');
    // Ha a lista tele volt, lehet még régebbi ötlet: újratöltjük.
    if (wasFull) await loadList();
    focusRow(index); // a következő sor
  });

  function retryIfFailed() {
    if (listState === 'failed') loadList();
    if (countState === 'failed') refreshCount();
  }

  return { refreshCount, openList, retryIfFailed };
}
