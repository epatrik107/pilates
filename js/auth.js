import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  updateProfile,
  deleteUser,
  reauthenticateWithCredential,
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

// ── Ensure user profile exists in Firestore ─────────────────
// Called on every page load via initNavbar; creates the profile
// document if it doesn't exist yet (fallback for failed writes).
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

    const profile = {
      name: sanitizeName(user.displayName || 'Felhasználó'),
      email: user.email || '',
      role: 'user',
      createdAt: new Date().toISOString()
    };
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
    email,
    role: 'user',
    createdAt:       new Date().toISOString(),
    birthdayDate:    birthdayDate,
    birthdayMonthDay: birthdayDate ? `${bdMonth}-${bdDay}` : null
  };

  // Fire and forget: ensureUserProfile will retry on next page load
  setDoc(doc(db, 'users', cred.user.uid), profileData)
    .catch(e => console.warn('Firestore profile write:', e));

  sendEmailVerification(cred.user, actionCodeSettings).catch(e => console.warn('Verification email:', e));

  return cred.user;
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
async function ensureGoogleProfile(user) {
  const ref = doc(db, 'users', user.uid);
  const snap = await getDoc(ref).catch(() => null);
  if (!snap || !snap.exists()) {
    await setDoc(ref, {
      name: sanitizeName(user.displayName || 'Felhasználó'),
      email: user.email || '',
      role: 'user',
      createdAt: new Date().toISOString()
    });
  }
  return user;
}

export async function signInWithGoogle() {
  const provider = new GoogleAuthProvider();
  // Firebase redirect auth needs first-party auth helpers when third-party
  // storage is blocked. This site is served by GitHub Pages, so use the
  // Firebase-recommended popup flow on every device instead.
  const result = await signInWithPopup(auth, provider);
  return ensureGoogleProfile(result.user);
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
export async function getUserProfile(uid) {
  try {
    const snap = await withTimeout(getDoc(doc(db, 'users', uid)));
    return snap.exists() ? snap.data() : null;
  } catch (err) {
    console.warn('getUserProfile timeout/error:', err.message);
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

// ── Get all users (admin only) ──────────────────────────────
export async function getAllUsers() {
  const snap = await getDocs(query(collection(db, 'users'), orderBy('name')));
  return snap.docs.map(d => ({ uid: d.id, ...d.data() }));
}

// ── Delete account ──────────────────────────────────────────
// 1) Cancel all bookings (decrement class counters atomically)
// 2) Delete profile document
// 3) Delete Firebase Auth account
export async function deleteAccount(user) {
  const deleteOwnAccountData = httpsCallable(functions, 'deleteOwnAccountData');
  await deleteOwnAccountData();
  await deleteUser(user);
}
