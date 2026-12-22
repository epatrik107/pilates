import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  updateProfile,
  deleteUser,
  reauthenticateWithCredential,
  reauthenticateWithPopup,
  EmailAuthProvider,
  sendEmailVerification,
  sendPasswordResetEmail,
  verifyBeforeUpdateEmail,
  GoogleAuthProvider,
  signInWithPopup,
  linkWithCredential
} from 'https://www.gstatic.com/firebasejs/12.11.0/firebase-auth.js';
import {
  doc, setDoc, getDoc, updateDoc,
  collection, query, orderBy, getDocs
} from 'https://www.gstatic.com/firebasejs/12.11.0/firebase-firestore.js';
import { auth, db, functions, httpsCallable } from './firebase-config.js';

// Wraps any promise with a timeout to prevent Firestore hangs
function withTimeout(promise, ms = 6000) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))
  ]);
}

// ── Input sanitization ──────────────────────────────────────
function sanitizeName(name) {
  return String(name || '')
    .replace(/[<>]/g, '')
    .trim()
    .slice(0, 100);
}

// ── Házirend elfogadása Google-fiókos belépésnél ─────────────
// A jelszavas regisztráció űrlapján az elfogadás kötelező. A csak Google-fiókkal
// belépő vendégnél a profil megléte jelzi az elfogadást: amíg nem fogadta el a
// Házirendet és az Adatvédelmi tájékoztatót, profil sehol nem jön létre
// (sem itt, sem az ensureUserProfile-ban), és nincs is hová foglalnia.
export function isGoogleOnlyUser(user) {
  const providers = (user?.providerData || []).map(p => p.providerId);
  return providers.includes('google.com') && !providers.includes('password');
}

function newProfileData(user) {
  return {
    name: sanitizeName(user.displayName || 'Felhasználó'),
    email: user.email || '',
    role: 'user',
    createdAt: new Date().toISOString()
  };
}

// 'accepted': van profil, vagy jelszavas fiók (ott a regisztráció kérte el).
// 'pending':  csak Google-fiókos vendég profil nélkül, el kell fogadnia.
// 'unknown':  a profil most nem olvasható (időtúllépés, offline).
export async function termsAcceptanceState(user) {
  if (!isGoogleOnlyUser(user)) return 'accepted';
  try {
    const snap = await withTimeout(getDoc(doc(db, 'users', user.uid)));
    return snap.exists() ? 'accepted' : 'pending';
  } catch (err) {
    console.warn('termsAcceptanceState timeout/error:', err.message);
    return 'unknown';
  }
}

// Az elfogadás rögzítése: létrehozza a profilt, ha még nincs. Megvárja a mentést.
export async function acceptTerms(user) {
  const ref = doc(db, 'users', user.uid);
  try {
    const snap = await withTimeout(getDoc(ref));
    if (snap.exists()) return;
    await withTimeout(setDoc(ref, newProfileData(user)), REGISTRATION_SAVE_TIMEOUT_MS);
  } catch (err) {
    console.warn('acceptTerms:', err);
    throw new Error('Nem sikerült létrehozni a fiókot. Ellenőrizd az internetkapcsolatod, és próbáld újra.');
  }
}

// Az elfogadás elutasítása: a most létrejött, profil nélküli belépési fiók
// törlődik, a vendég kijelentkezik. Profillal rendelkező fiókot soha nem töröl.
// Igazat ad, ha a fiók törlődött; hamisat, ha csak kijelentkeztetés történt.
export async function declineTerms(user, { interactive = true } = {}) {
  let removed = false;
  try {
    if (await termsAcceptanceState(user) === 'pending') {
      try {
        await deleteUser(user);
      } catch (err) {
        // Régebbi belépésnél a törléshez újra kell a Google megerősítése.
        // Ablakot csak gombnyomásra nyitunk: enélkül (interactive: false)
        // a fiók megmarad, és csak kijelentkeztetünk.
        if (err.code !== 'auth/requires-recent-login' || !interactive) throw err;
        await reauthenticateWithPopup(user, new GoogleAuthProvider());
        await deleteUser(user);
      }
      removed = true;
    }
  } catch (err) {
    console.warn('declineTerms:', err.code || err.message);
  }
  await signOut(auth).catch(() => {});
  return removed;
}

// ── Ensure user profile exists in Firestore ─────────────────
// Called on every page load via initNavbar; creates the profile
// document if it doesn't exist yet (fallback for failed writes).
// Csak Google-fiókos vendégnél nem hoz létre profilt: ott előbb a Házirend
// elfogadása kell (_termsPending, az initNavbar a belépés oldalra visz).
export async function ensureUserProfile(user) {
  if (!user) return null;
  try {
    const ref = doc(db, 'users', user.uid);
    const snap = await withTimeout(getDoc(ref));
    if (snap.exists()) {
      const profile = snap.data();
      if (user.emailVerified && user.email && profile.email !== user.email) {
        withTimeout(updateDoc(ref, { email: user.email }))
          .catch(e => console.warn('ensureUserProfile email sync:', e));
        return { ...profile, email: user.email };
      }
      return profile;
    }

    const profile = newProfileData(user);
    if (isGoogleOnlyUser(user)) return { ...profile, _termsPending: true };
    withTimeout(setDoc(ref, profile)).catch(e => console.warn('ensureUserProfile setDoc:', e));
    return profile;
  } catch (err) {
    console.warn('ensureUserProfile timeout/error:', err.message);
    // _fallback: nem a Firestore-ból jött (a menü ilyenkor a tárolt állapotot
    // tartja meg). Ezt az objektumot semmi nem menti el.
    return { name: sanitizeName(user.displayName || 'Felhasználó'), email: user.email || '', role: 'user', _fallback: true };
  }
}

// ── Action code settings (links point to our domain, not firebaseapp.com) ───
const actionCodeSettings = {
  url: 'https://balance-studio.hu/login.html',
  handleCodeInApp: false
};

// ── Registration ────────────────────────────────────────────
// A regisztráció végén a profil mentésére és a megerősítő levélre ennyit várunk.
const REGISTRATION_SAVE_TIMEOUT_MS = 10000;
// registerUser ezzel a kóddal jelzi, ha a fiók létrejött, de a profil mentése nem sikerült.
export const PROFILE_SAVE_FAILED = 'profile/save-failed';

// A visszaadott verificationEmailSent jelzi, hogy a megerősítő levél kérése
// sikerült-e. Profilmentési hibánál ugyanez a mező a dobott hibán van.
export async function registerUser(name, email, password, birthdayDate) {
  const cleanName = sanitizeName(name);
  if (cleanName.length < 1) {
    throw new Error('A név nem lehet üres!');
  }

  const cred = await createUserWithEmailAndPassword(auth, email, password);

  try {
    await updateProfile(cred.user, { displayName: cleanName });
  } catch (e) {
    console.warn('Profile update failed:', e);
  }

  const [, bdMonth, bdDay] = (birthdayDate || '').split('-');
  const profileData = {
    name: cleanName,
    // A fiók címe (a Firebase kisbetűsíti): a szabályok csak ezzel egyező címet engednek menteni.
    email: cred.user.email || email,
    role: 'user',
    createdAt:       new Date().toISOString(),
    birthdayDate:    birthdayDate,
    birthdayMonthDay: birthdayDate ? `${bdMonth}-${bdDay}` : null
  };

  // A profil mentését és a megerősítő levél kérését megvárjuk. A hívó ezután
  // kijelentkeztet és átirányít, ami a még úton lévő mentést eldobná, a profil
  // pedig a következő belépéskor születési dátum nélkül jönne létre.
  const [profileSave, verification] = await Promise.allSettled([
    withTimeout(setDoc(doc(db, 'users', cred.user.uid), profileData), REGISTRATION_SAVE_TIMEOUT_MS),
    withTimeout(sendEmailVerification(cred.user, actionCodeSettings), REGISTRATION_SAVE_TIMEOUT_MS)
  ]);
  const verificationEmailSent = verification.status === 'fulfilled';
  if (!verificationEmailSent) console.warn('Verification email:', verification.reason);

  if (profileSave.status === 'rejected') {
    console.warn('Firestore profile write:', profileSave.reason);
    // A fiók ekkor már létezik: a hívó ezt külön üzenettel kezeli.
    const error = new Error('A fiókod létrejött, de a születési dátumodat nem sikerült elmenteni.');
    error.code = PROFILE_SAVE_FAILED;
    error.verificationEmailSent = verificationEmailSent;
    throw error;
  }

  return { user: cred.user, verificationEmailSent };
}

// ── Email verification ──────────────────────────────────────
export async function resendVerificationEmail() {
  const user = auth.currentUser;
  if (!user) throw new Error('Nincs bejelentkezve.');
  if (user.emailVerified) throw new Error('Az email cím már megerősítve.');
  await sendEmailVerification(user, actionCodeSettings);
}

// ── Password reset ──────────────────────────────────────────
export async function resetPassword(email) {
  await sendPasswordResetEmail(auth, email, actionCodeSettings);
}

// ── Email change (sends verification to the new address) ────
export async function changeEmail(newEmail) {
  const user = auth.currentUser;
  if (!user) throw new Error('Nincs bejelentkezve.');
  await verifyBeforeUpdateEmail(user, newEmail);
}

// ── Birthday save ────────────────────────────────────────────
// birthdayDate: YYYY-MM-DD string
// birthdayMonthDay: MM-DD string (used by Cloud Functions for daily query)
export async function saveBirthday(uid, birthdayDate) {
  const [, month, day] = birthdayDate.split('-');
  await updateDoc(doc(db, 'users', uid), {
    birthdayDate,
    birthdayMonthDay: `${month}-${day}`
  });
}

// ── Születésnapi email ki/bekapcsolása ───────────────────────
// A születési dátum ettől nem változik és nem törlődik, így leiratkozással
// sem lehet újra megadni (a kedvezmény nem vehető igénybe többször).
export async function setBirthdayEmailOptOut(uid, optOut) {
  await updateDoc(doc(db, 'users', uid), { birthdayEmailOptOut: optOut === true });
}

// ── Emlékeztető email ki/bekapcsolása ────────────────────────
// Alapból be van kapcsolva: a mező csak akkor true, ha a vendég kikapcsolta.
// A napi emlékeztető (sendDailyReminders) ezt a mezőt figyeli.
export async function setReminderEmailOptOut(uid, optOut) {
  await updateDoc(doc(db, 'users', uid), { reminderEmailOptOut: optOut === true });
}

// Elfogadható születési dátum: 1900-01-01 és a mai nap között.
export function isValidBirthdayDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return false;
  const date = new Date(value + 'T00:00:00');
  if (Number.isNaN(date.getTime())) return false;
  const today = new Date();
  const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  return value >= '1900-01-01' && value <= todayStr;
}

// ── Google Sign-In ──────────────────────────────────────────
// termsAccepted: a hívó oldalon a vendég már bepipálta a Házirend és az
// Adatvédelmi tájékoztató elfogadását (regisztráció). Csak ekkor jön létre
// profil új fióknál. A belépés oldal enélkül hívja, és profil nélküli új
// vendégnél külön elfogadási lépést mutat (termsAcceptanceState, acceptTerms).
export async function signInWithGoogle({ termsAccepted = false } = {}) {
  const provider = new GoogleAuthProvider();
  // Firebase redirect auth needs first-party auth helpers when third-party
  // storage is blocked. This site is served by GitHub Pages, so use the
  // Firebase-recommended popup flow on every device instead.
  const result = await signInWithPopup(auth, provider);
  if (termsAccepted) await acceptTerms(result.user);
  return result.user;
}

// ── Link password provider to Google-only account ───────────
export async function linkPasswordToAccount(password) {
  const user = auth.currentUser;
  if (!user) throw new Error('Nincs bejelentkezve.');
  const credential = EmailAuthProvider.credential(user.email, password);
  await linkWithCredential(user, credential);
}

// ── Login ───────────────────────────────────────────────────
export async function loginUser(email, password) {
  const cred = await signInWithEmailAndPassword(auth, email, password);
  return cred.user;
}

// ── Logout ──────────────────────────────────────────────────
export async function logoutUser() {
  await signOut(auth);
}

// ── Get user profile from Firestore ─────────────────────────
// Alapból hibánál és időtúllépésnél (6 mp) is null-t ad, ugyanúgy, mint ha
// nem lenne profil. strict: true (requireAdmin): a „nincs profil" (null) és a
// „nem sikerült betölteni" (hiba) külön eset, és a válaszra tovább vár, mert
// lassú hálózaton a profil 6 mp után is megjöhet. A hívó közben „Betöltés..."
// üzenetet mutat, hiba után pedig újrapróbálja. A Firestore hibáját változatlanul
// (a code mezővel, például 'permission-denied') adja tovább, így a hívó el tudja
// dönteni, érdemes-e magától újrapróbálni.
const STRICT_PROFILE_TIMEOUT_MS = 30000;
export async function getUserProfile(uid, { strict = false } = {}) {
  try {
    const snap = await withTimeout(getDoc(doc(db, 'users', uid)), strict ? STRICT_PROFILE_TIMEOUT_MS : 6000);
    // Kiszolgáló nélkül (helyi gyorsítótárból) a válasz nem bizonyosság.
    if (strict && snap.metadata.fromCache) throw new Error('offline');
    if (snap.exists()) return snap.data();
    return null;
  } catch (err) {
    console.warn('getUserProfile timeout/error:', err.message);
    if (strict) throw err;
    return null;
  }
}

// ── Update user photo (Base64 data URL) ─────────────────────
export async function updateUserPhoto(uid, photoURL) {
  await updateDoc(doc(db, 'users', uid), { photoURL });
}

// ── Role check ──────────────────────────────────────────────
export async function isAdmin(uid) {
  const profile = await getUserProfile(uid);
  return profile?.role === 'admin';
}

// ── Re-authenticate before sensitive operations ─────────────
export async function reauthenticate(user, password) {
  const credential = EmailAuthProvider.credential(user.email, password);
  await reauthenticateWithCredential(user, credential);
}

// Jelszó nélküli (csak Google-fiókos) vendég a Google ablakában erősít meg.
export function hasPasswordLogin(user) {
  return (user?.providerData || []).some(p => p.providerId === 'password');
}

export async function reauthenticateWithGoogle(user) {
  await reauthenticateWithPopup(user, new GoogleAuthProvider());
}

// ── Get all users (admin only) ──────────────────────────────
export async function getAllUsers() {
  const snap = await getDocs(query(collection(db, 'users'), orderBy('name')));
  return snap.docs.map(d => ({ uid: d.id, ...d.data() }));
}

// ── Delete account ──────────────────────────────────────────
// A hívó előtte újra megerősítteti a vendéget (jelszó vagy Google): a szerver
// csak friss megerősítéssel (auth_time) töröl. A deleteOwnAccountData
// 1) törli a foglalásokat (az órák létszámát csökkenti), a várólistát, a
//    bérleteket és a profilt,
// 2) végül a belépési (Auth) fiókot is, ezt az authDeleted válasz jelzi.
// Itt ezután csak kijelentkezés marad. Ha a szerver a fiókot nem törölte
// (régebbi függvény fut, vagy az Auth törlés hibázott), a kliens törli.
export async function deleteAccount(user) {
  // A megerősítés a fiók tokenjét is lecseréli, így a hívás már a friss
  // auth_time-ot hordozó tokennel megy, külön frissítés nem kell.
  const deleteOwnAccountData = httpsCallable(functions, 'deleteOwnAccountData');
  const result = await deleteOwnAccountData({ deleteAuth: true });
  if (result?.data?.authDeleted === true) {
    await signOut(auth).catch(() => {});
    return;
  }
  await deleteUser(user);
}
