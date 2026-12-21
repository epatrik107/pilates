// Theme initializer: loaded synchronously in <head> to prevent FOUC.
// A belépett állapot jelzése (data-auth="in") is innen jön, hogy a
// „Bejelentkezés" menüpont ne villanjon fel. Tiltott tárolónál sem dob hibát.
(function() {
  var root = document.documentElement, t = null, signedIn = null;
  try {
    t = localStorage.getItem('theme');
    signedIn = localStorage.getItem('bs-signed-in');
  } catch (e) { /* tiltott tároló */ }
  if (t === 'dark' || t === 'light') root.setAttribute('data-theme', t);
  else if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) root.setAttribute('data-theme', 'dark');
  if (signedIn === '1') root.setAttribute('data-auth', 'in');
})();
