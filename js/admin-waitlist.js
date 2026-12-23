// Az admin oldal várólista-számlálója (AD12): hány vendég vár egy-egy
// mai vagy jövőbeli órára. Egyetlen lekérdezés a waitlist gyűjteményre
// (classDate >= ma, egy mezős szűrő, ehhez nem kell összetett index), a
// számolás órázonként (classId) a böngészőben történik. A szabály szerint az
// admin olvashatja az összes bejegyzést.
//
// Külön, csak adminos fájl: a waitlist.js élesben már létezik, egy régi,
// gyorsítótárból jövő példánya mellett egy új nevesített export hiánya
// SyntaxErrorral az egész admin modult megállítaná. Csak a régóta meglévő
// db exportot importálja.
import {
  collection, query, where, getDocs
} from 'https://www.gstatic.com/firebasejs/12.11.0/firebase-firestore.js';
import { db } from './firebase-config.js';

const pad2 = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

// classId → a várólistán lévők száma (0 nincs benne). A helyi gyorsítótárból
// jövő (offline) választ hibának vesszük: a hiányos szám félrevezető lenne.
export async function getUpcomingWaitlistCounts(now = new Date()) {
  const snap = await getDocs(query(collection(db, 'waitlist'), where('classDate', '>=', ymd(now))));
  if (snap.metadata.fromCache) {
    const err = new Error('A várólistát nem sikerült letölteni (nincs kapcsolat a kiszolgálóval).');
    err.code = 'unavailable';
    throw err;
  }
  const counts = new Map();
  for (const d of snap.docs) {
    const id = d.data().classId;
    if (typeof id === 'string' && id) counts.set(id, (counts.get(id) || 0) + 1);
  }
  return counts;
}
