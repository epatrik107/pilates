// Theme initializer: loaded synchronously in <head> to prevent FOUC.
// A belépett állapot jelzése (data-auth="in") is innen jön, hogy a
// „Bejelentkezés" menüpont ne villanjon fel. Tiltott tárolónál sem dob hibát.
(function() {
  var root = document.documentElement, t = null, signedIn = null, navRaw = null;
  try {
    t = localStorage.getItem('theme');
    signedIn = localStorage.getItem('bs-signed-in');
    navRaw = localStorage.getItem('bs-nav-user');
  } catch (e) { /* tiltott tároló */ }
  if (t === 'dark' || t === 'light') root.setAttribute('data-theme', t);
  else if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) root.setAttribute('data-theme', 'dark');
  if (signedIn === '1') root.setAttribute('data-auth', 'in');

  // ── Belépett vendég menüpontjai ─────────────────────────────
  // Az utolsó ismert menüállapot (bs-nav-user: { uid, name, admin }) alapján a
  // Foglalásaim/Admin, Profilom, „Szia, név!" és Kijelentkezés pont már a menü
  // feldolgozásakor, az első festés előtt bekerül, így oldalváltáskor nem tűnik
  // el. A site.js és a ui.js ugyanezt a window.bsNavUser-t használja; az auth
  // válasza után a ui.js frissíti vagy törli.
  function parse(raw) {
    var s = null;
    try { s = JSON.parse(raw); } catch (e) { return null; }
    if (!s || typeof s.uid !== 'string' || typeof s.name !== 'string' || !s.uid) return null;
    return { uid: s.uid, name: s.name, admin: s.admin === true };
  }
  function here() {
    var last = location.pathname.split('/').pop() || 'index.html';
    return last.indexOf('.') >= 0 ? last : last + '.html';
  }
  function item(child) {
    var li = document.createElement('li');
    li.className = 'nav-item';
    li.setAttribute('data-nav-user', '');
    li.appendChild(child);
    return li;
  }
  function link(href, text) {
    var a = document.createElement('a');
    a.href = href;
    a.className = 'nav-link';
    a.textContent = text;
    if (here() === href) { a.className += ' active'; a.setAttribute('aria-current', 'page'); }
    return item(a);
  }
  function remove() {
    var old = document.querySelectorAll('[data-nav-user]');
    for (var i = 0; i < old.length; i++) old[i].parentNode.removeChild(old[i]);
    var right = document.getElementById('nav-right');
    if (right) { right.removeAttribute('data-nav-user-state'); right.removeAttribute('data-nav-user-uid'); }
  }
  // Igazat ad, ha a pontok a helyükön vannak. Ha a látható tartalom (admin-e,
  // név) azonos a már kitett pontokéval, nem nyúl a DOM-hoz.
  function render(state) {
    var links = document.getElementById('nav-links');
    var right = document.getElementById('nav-right');
    var themeItem = right && right.querySelector('[data-nav-theme]');
    if (!links || !themeItem || !state) return false;
    if (document.body && document.body.classList.contains('auth-page')) return false;
    var sig = state.uid + ':' + (state.admin ? 'admin' : 'user') + ':' + state.name;
    if (right.getAttribute('data-nav-user-state') === sig && document.querySelector('[data-nav-user]')) return true;
    remove();

    links.appendChild(state.admin ? link('admin.html', 'Admin') : link('bookings.html', 'Foglalásaim'));
    links.appendChild(link('profile.html', 'Profilom'));

    var hello = document.createElement('span');
    hello.className = 'navbar-text small fw-medium text-sage nav-hello';
    hello.textContent = 'Szia, ' + state.name + '!';
    var helloItem = item(hello);
    helloItem.className += ' d-none d-lg-flex align-items-center';

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'logout-btn';
    btn.className = 'nav-link nav-logout fw-medium border-0 bg-transparent';
    btn.textContent = 'Kijelentkezés';

    right.insertBefore(helloItem, themeItem);
    right.insertBefore(item(btn), themeItem);
    right.setAttribute('data-nav-user-state', sig);
    right.setAttribute('data-nav-user-uid', state.uid); // a ui.js ezzel veti össze a belépett fiókot
    return true;
  }
  window.bsNavUser = { key: 'bs-nav-user', parse: parse, render: render, remove: remove };

  var early = signedIn === '1' ? parse(navRaw) : null;
  if (!early || !window.MutationObserver) return;
  // A parser a menüt darabokban szúrja be; a megfigyelő mikrotaszkban, festés
  // előtt fut, és amint megvan a témaváltó pont, beteszi a belépett pontokat.
  var mo = new MutationObserver(function() {
    var right = document.getElementById('nav-right');
    if (!right || !right.querySelector('[data-nav-theme]')) return; // a menü még nincs kész
    mo.disconnect();
    if (root.getAttribute('data-auth') === 'in') render(early);
  });
  mo.observe(root, { childList: true, subtree: true });
  document.addEventListener('DOMContentLoaded', function() { mo.disconnect(); });
})();
