// Inbox page script: moves between addresses, messages, Starred and actions without reloading the page.
// It reads the same JSON API as the rest of the site. Text from the server goes through esc() before it is put on the page.
(function () {
  'use strict';
  var app = document.querySelector('.app');
  if (!app) return; // the login page has no app
  var side = app.querySelector('.side'), listPane = app.querySelector('.list-pane'), readerPane = app.querySelector('.reader-pane');
  var state = { to: '', starred: false, all: false, sent: false, id: '' }; // what is on screen now
  var canSend = 'send' in app.dataset; // false when sending is not set up
  var pages = 1, unready = false; // pages of 200 in the list; unready: some rows still wait for their preview
  var ibs = [], starredList = []; // addresses and starred messages, as last loaded
  var seq = 0; // each navigation takes a number; answers to older ones are dropped
  var STAR = 'M12 2.8l2.8 5.7 6.3.9-4.6 4.4 1.1 6.2L12 17.3l-5.6 2.9 1.1-6.2-4.6-4.4 6.3-.9z';

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  // Dates, in the time zone of this computer. The list shows 19:05 for today, "Dec 7" otherwise. The reader shows "Dec 7, 19:05"; the full date is the hover text.
  function fmt(lang, o) { var f = new Intl.DateTimeFormat(lang, o); return function (t) { return f.format(t); }; }
  var hm = fmt('en-GB', { hour: '2-digit', minute: '2-digit' }), md = fmt('en-US', { month: 'short', day: 'numeric' }), mdy = fmt('en-US', { month: 'short', day: 'numeric', year: 'numeric' }), long = fmt('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
  function when(d) { var t = new Date(d), now = new Date(); return t.toDateString() === now.toDateString() ? hm(t) : t.getFullYear() === now.getFullYear() ? md(t) : mdy(t); }
  // The time the mail was sent (its Date header), else when it arrived.
  function sentAt(m) { var t = new Date(m.date || NaN); return isNaN(t) ? new Date(m.received) : t; }
  function full(m) { return long(sentAt(m)); }
  function stamp(m) { var t = sentAt(m); return md(t) + ', ' + hm(t); }
  function plural(n, w) { return n + ' ' + w + (n === 1 ? '' : 's'); }
  function ico(d, cls, fill) { return '<svg class="ico ' + (cls || '') + '" viewBox="0 0 24 24" fill="' + (fill || 'none') + '" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + d + '</svg>'; }
  var I = {
    mail: ico('<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>'),
    back: ico('<path d="M19 12H5M12 19l-7-7 7-7"/>'),
    trash: ico('<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/>'),
    clip: ico('<path d="M21.4 11.1l-9.2 9.2a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.5-8.5"/>'),
    file: ico('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>'),
    more: ico('<circle cx="12" cy="5" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="12" cy="19" r="1.6"/>'),
    x: ico('<path d="M18 6 6 18M6 6l12 12"/>'),
    sent: ico('<path d="M22 2 11 13M22 2l-7 20-4-9-9-4z"/>'),
    reply: ico('<path d="M9 14 4 9l5-5M4 9h10a6 6 0 0 1 6 6v5"/>'),
    replyAll: ico('<path d="M7 14 2 9l5-5M12 14 7 9l5-5M7 9h9a6 6 0 0 1 6 6v5"/>')
  };
  var starIco = function (on) { return ico('<path d="' + STAR + '"/>', '', on ? 'currentColor' : 'none'); };
  var avatarBg = function (s) { return 'hsl(' + (Array.from(s).reduce(function (h, c) { return h + c.charCodeAt(0); }, 0) % 360) + ' 60% 42%)'; };

  // JSON API call. A 401 means the login ended: go to the login page.
  function api(path, body) {
    var opt = { credentials: 'same-origin' };
    if (body !== undefined) { opt.method = 'POST'; opt.headers = { 'Content-Type': 'application/json' }; opt.body = JSON.stringify(body); }
    return fetch(path, opt).then(function (r) {
      if (r.status === 401) { location.href = '/'; return new Promise(function () {}); }
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { var e = new Error(j.error || 'Request failed (' + r.status + ')'); e.status = r.status; e.data = j; throw e; }
        return j;
      });
    });
  }

  // URLs: /?to=ADDRESS, /?all=1, /?starred=1 or /?sent=1, and &id=MESSAGE on top of any.
  function fromUrl(href) {
    var p = new URL(href, location.href).searchParams;
    return { to: (p.get('to') || '').toLowerCase(), starred: p.get('starred') === '1', all: p.get('all') === '1', sent: p.get('sent') === '1', id: p.get('id') || '', images: p.get('images') === '1' };
  }
  function toUrl(s) {
    var q = [];
    if (s.starred) q.push('starred=1'); else if (s.sent) q.push('sent=1'); else if (s.all) q.push('all=1'); else if (s.to) q.push('to=' + encodeURIComponent(s.to));
    if (s.id) q.push('id=' + encodeURIComponent(s.id));
    if (s.id && s.images) q.push('images=1');
    return '/' + (q.length ? '?' + q.join('&') : '');
  }
  function here(id, images) { return toUrl({ to: state.to, starred: state.starred, all: state.all, sent: state.sent, id: id, images: images }); } // a message in the list on screen, or the list itself
  // The list of a view, newest first, as many pages as are open.
  function loadList(s) {
    if (s.starred) return api('/api/starred');
    if (!s.to && !s.all && !s.sent) return Promise.resolve([]);
    var get = [];
    for (var i = 0; i < pages; i++) get.push(api((s.sent ? '/api/sent' : '/api/messages') + '?limit=200&offset=' + i * 200 + (s.all || s.sent ? '' : '&to=' + encodeURIComponent(s.to))));
    return Promise.all(get).then(function (r) { return [].concat.apply([], r); });
  }

  // Load one view and paint it. mode: 'push' (new history entry), 'replace', or 'none' (already there, or the back button).
  function show(href, mode) {
    var s = fromUrl(href), my = ++seq;
    if (s.all !== state.all || s.sent !== state.sent || s.starred !== state.starred || (s.to && s.to !== state.to)) pages = 1; // another list
    if (mode === 'push' && href !== location.pathname + location.search) history.pushState(null, '', href);
    else if (mode === 'replace') history.replaceState(null, '', href);
    var menu = document.getElementById('menu'); if (menu) menu.checked = false; // close the phone menu
    app.classList.add('loading');
    var openP = s.id ? api('/api/message/' + encodeURIComponent(s.id)).catch(function (e) { if (e.status === 404) return { missing: true }; throw e; }) : Promise.resolve(null);
    Promise.all([api('/api/inboxes'), api('/api/starred'), openP]).then(function (r) {
      if (my !== seq) return;
      var open = r[2] && !r[2].missing ? r[2] : null;
      if (open && open.sent) { s.sent = true; s.starred = s.all = false; s.to = ''; }
      else if (open) { s.to = open.to; s.sent = false; } // an open message keeps its address highlighted
      else if (!s.to && !s.starred && !s.all && !s.sent && r[0].length) s.to = r[0][0].to; // open the newest address by default
      s.id = open ? open.id : '';
      ibs = r[0]; starredList = r[1]; state = s;
      return (s.starred ? Promise.resolve(starredList) : loadList(s)).then(function (items) {
        if (my !== seq) return;
        paint(items, open, !!(r[2] && r[2].missing));
      });
    }).catch(function (e) { if (my === seq) showError(e.message); });
  }

  var reading = null; // the open message, for Reply
  function paint(items, open, missing) {
    app.classList.remove('loading');
    app.classList.toggle('is-open', !!open);
    side.querySelector('.side-nav').innerHTML = sideNav();
    drawList(items);
    reading = open;
    readerPane.innerHTML = open ? readerHtml(open) : missing ? '<div class="empty-reader"><div><p class="m-0">No such message.</p></div></div>' : '<div class="empty-reader"><div>' + I.mail + '<p class="m-0">Select a message to read.</p></div></div>';
    readerPane.scrollTop = 0;
  }

  // Draw the list, keeping its scroll place and ticked boxes when it is the same list.
  var drawn = '';
  function drawList(items) {
    var key = here(''), ul = listPane.querySelector('.msgs'), top = ul && drawn === key ? ul.scrollTop : 0, ticked = drawn === key ? checkedIds() : [];
    unready = items.some(function (m) { return !m.ready; });
    listPane.innerHTML = listHtml(items, state.id);
    drawn = key;
    listPane.querySelectorAll('input[name=ids]').forEach(function (i) { i.checked = ticked.indexOf(i.value) >= 0; });
    ul = listPane.querySelector('.msgs'); if (ul) ul.scrollTop = top;
    if (unready) setTimeout(poll, 700);
  }
  // New mail shows up by itself: ask for the address counts, and redraw the side menu and the list only if something changed.
  // The open message is left alone. Skipped while the tab is hidden or a delete waits for an answer.
  function poll() {
    if (document.hidden || pending || app.classList.contains('loading')) return;
    var my = seq;
    api('/api/inboxes').then(function (r) {
      if (my !== seq || (!unready && JSON.stringify(r) === JSON.stringify(ibs))) return;
      if (!state.to && !state.all && !state.starred && !state.sent) return show('/', 'none'); // the first mail ever
      return loadList(state).then(function (items) {
        if (my !== seq || pending) return;
        ibs = r; if (state.starred) starredList = items;
        side.querySelector('.side-nav').innerHTML = sideNav();
        drawList(items);
      });
    }).catch(function () {}); // no connection: try again next time
  }
  setInterval(poll, 20000);
  document.addEventListener('visibilitychange', poll);

  // All mail, Starred and one link per address, with counts.
  function sideNav() {
    var s = state;
    return '<ul class="uk-nav uk-nav-default"><li' + (s.starred ? ' class="uk-active"' : '') + '><a href="/?starred=1"' + (s.starred ? ' aria-current="page"' : '') + '>' + starIco(true) + '<span class="txt">Starred</span><span class="uk-badge uk-badge-secondary">' + starredList.length + '</span></a></li>' +
      '<li' + (s.all ? ' class="uk-active"' : '') + '><a href="/?all=1"' + (s.all ? ' aria-current="page"' : '') + '>' + I.mail + '<span class="txt">All mail</span><span class="uk-badge uk-badge-secondary">' + ibs.reduce(function (n, i) { return n + i.count; }, 0) + '</span></a></li>' +
      (canSend || s.sent ? '<li' + (s.sent ? ' class="uk-active"' : '') + '><a href="/?sent=1"' + (s.sent ? ' aria-current="page"' : '') + '>' + I.sent + '<span class="txt">Sent</span></a></li>' : '') + '</ul>' +
      '<div class="side-label">Addresses</div>' +
      (ibs.length ? '<ul class="uk-nav uk-nav-default">' + ibs.map(function (i) {
        var on = !s.starred && !s.all && !s.sent && i.to === s.to;
        return '<li' + (on ? ' class="uk-active"' : '') + '><a href="' + esc('/?to=' + encodeURIComponent(i.to)) + '"' + (on ? ' aria-current="page"' : '') + '><span class="txt">' + esc(i.to) + '</span><span class="uk-badge uk-badge-secondary">' + i.count + '</span></a></li>';
      }).join('') + '</ul>' : '<p class="uk-text-meta m-0">No addresses yet.</p>');
  }

  function starBtn(id, on) {
    var label = on ? 'Unstar' : 'Star';
    return '<button class="uk-btn uk-btn-ghost uk-btn-icon uk-btn-sm star' + (on ? ' on' : '') + '" type="button" name="id" value="' + esc(id) + '" aria-label="' + label + ' message" title="' + label + '">' + starIco(!!on) + '</button>';
  }

  function listHtml(items, openId) {
    var s = state, starredMode = s.starred, mixed = s.starred || s.all || s.sent; // mixed: mail of several addresses
    var ib = ibs.filter(function (i) { return s.all || i.to === s.to; }), total = starredMode || s.sent ? items.length : ib.reduce(function (n, i) { return n + i.count; }, 0);
    var more = s.sent ? items.length === pages * 200 : items.length < total;
    if (!s.to && !mixed) return '<div class="pane-head"><h2>Inbox</h2></div><div class="empty">No addresses yet. Mail sent to your addresses will show up here.</div>';
    var head = '<div class="pane-head"><h2>' + esc(starredMode ? 'Starred' : s.sent ? 'Sent' : s.all ? 'All mail' : s.to) + '</h2><span class="uk-text-meta">' + plural(total, 'message') + (s.sent && more ? ' shown' : '') + '</span></div>';
    if (!items.length) return head + '<div class="empty">' + (starredMode ? 'No starred messages yet. Press the star on a message to add it here.' : s.sent ? 'Nothing sent yet. Mail you send from here is kept here.' : s.all ? 'No mail yet.' : 'No messages for ' + esc(s.to) + ' yet.') + '</div>';
    var rows = items.map(function (m) {
      var cur = m.id === openId;
      return '<li class="mrow' + (cur ? ' current' : '') + '"><div class="mcol"><input class="uk-checkbox" type="checkbox" name="ids" value="' + esc(m.id) + '" aria-label="Select message">' + (m.sent ? '' : starBtn(m.id, m.starred)) + '</div>' +
        '<a class="mlink" href="' + esc(here(m.id)) + '"' + (cur ? ' aria-current="true"' : '') + '><div class="row-top"><span class="sender">' + esc(m.sent ? 'To: ' + m.to : m.name || m.addr) + '</span><span class="row-right">' + clipBadge(m) + '<time class="time">' + esc(when(m.received)) + '</time></span></div>' +
        '<div class="subj">' + esc(m.title || '(no subject)') + '</div><div class="prev">' + esc(m.preview) + '</div>' +
        (mixed ? '<div class="addr-line">' + (m.sent ? stateText(m) + esc(m.addr) : esc(m.to)) + '</div>' : '') + '</a></li>';
    }).join('');
    return head + '<form method="post" action="/confirm" class="list-form"><div class="toolbar">' +
      '<label class="check-all"><input class="uk-checkbox" type="checkbox" name="all" value="1"><span>Select all</span></label>' +
      '<div class="sel-bar"><button class="uk-btn uk-btn-destructive uk-btn-sm" type="button" name="op" value="delete">Delete selected</button></div>' +
      (mixed ? '' : '<button class="uk-btn uk-btn-secondary uk-btn-sm delete-all" type="button" name="op" value="all">Delete all</button>') +
      '</div><ul class="uk-list msgs">' + rows + (more ? '<li class="empty"><button class="uk-btn uk-btn-secondary uk-btn-sm older" type="button">Show older messages</button></li>' : '') + '</ul></form>';
  }

  // Nothing for a mail that was sent; a clear word for one that may not have been.
  function stateText(m) { return m.state === 'unsure' ? '<span class="state">May have been sent</span> · ' : m.state === 'sending' ? '<span class="state">Being sent</span> · ' : ''; }
  function clipBadge(m) { return m.clips ? '<span class="clip" title="' + esc(plural(m.clips, 'attachment')) + '">' + I.clip + '<span>' + m.clips + '</span></span>' : ''; }
  // Attachments under the mail: a card with a picture for images, a chip for other files.
  function attachHtml(list) {
    if (!list || !list.length) return '';
    return '<div class="atts"><div class="atts-head">' + I.clip + '<span>' + esc(plural(list.length, 'attachment')) + '</span></div><div class="att-list">' +
      list.map(function (a) {
        if (a.image) return '<a class="att att-img" href="' + esc(a.url) + '" download title="' + esc(a.name) + '"><span class="att-thumb"><img src="' + esc(a.thumb) + '" alt="" loading="lazy"></span><span class="att-name">' + esc(a.name) + '</span><span class="att-size">' + esc(a.sizeText) + '</span></a>';
        return '<a class="att" href="' + esc(a.url) + '" download title="' + esc(a.name) + '"><span class="att-ico">' + I.file + (a.ext ? '<span class="att-ext">' + esc(a.ext) + '</span>' : '') + '</span><span class="att-txt"><span class="att-name">' + esc(a.name) + '</span><span class="att-size">' + esc(a.sizeText) + '</span></span></a>';
      }).join('') + '</div></div>';
  }
  // The three-dot menu (Popover API, no script needed to open it).
  function moreBtn(id) {
    var u = '/api/message/' + encodeURIComponent(id);
    return '<button class="uk-btn uk-btn-ghost uk-btn-icon uk-btn-sm more-btn" type="button" popovertarget="more-menu" aria-label="More options" title="More options">' + I.more + '</button>' +
      '<div id="more-menu" popover class="more-menu"><a class="more-item" href="' + u + '/original" target="_blank" rel="noopener">Show original</a><a class="more-item" href="' + u + '/eml" download>Download message (.eml)</a></div>';
  }

  function replyBtn(mode, label, icon) { return '<button class="uk-btn uk-btn-ghost uk-btn-sm reply-btn" type="button" value="' + mode + '" aria-label="' + label + '" title="' + label + '">' + icon + '<span>' + label + '</span></button>'; }
  function readerHtml(m) {
    var s = state, name = m.name || m.addr, back = here('');
    var frame = m.htmlUrl ? '<iframe class="mail-frame" title="Message" sandbox="allow-popups allow-popups-to-escape-sandbox allow-same-origin" referrerpolicy="no-referrer" src="' + esc(m.htmlUrl + (s.images ? '?images=1' : '')) + '"></iframe>' : '<div class="body">' + esc(m.body || '(empty message)') + '</div>';
    var imgs = m.htmlUrl && m.remote && !s.images ? '<div class="img-bar"><span>Images are hidden to protect your privacy.</span><a class="uk-btn uk-btn-secondary uk-btn-sm" href="' + esc(here(m.id, true)) + '">Show images</a></div>' : '';
    return '<article class="reader"><div class="reader-bar">' +
      '<a class="uk-btn uk-btn-ghost uk-btn-sm reader-back" href="' + esc(back) + '">' + I.back + '<span>Back</span></a><span class="sp"></span>' +
      (m.reply ? replyBtn('reply', 'Reply', I.reply) + (m.reply.more ? replyBtn('all', 'Reply all', I.replyAll) : '') : '') +
      (m.sent ? '' : starBtn(m.id, m.starred)) +
      '<button class="uk-btn uk-btn-ghost uk-btn-icon uk-btn-sm reader-delete" type="button" aria-label="Delete message" title="Delete message">' + I.trash + '</button>' +
      moreBtn(m.id) + '</div>' +
      '<div class="reader-inner"><h1>' + esc(m.title || '(no subject)') + '</h1>' +
      '<div class="from"><span class="uk-avatar uk-avatar-rounded avatar" style="background:' + avatarBg(name) + '">' + esc(name.trim().charAt(0).toUpperCase() || '?') + '</span>' +
      '<div class="from-main"><div class="fline">' + (m.name ? '<span class="fname">' + esc(m.name) + '</span> <span class="fmeta">&lt;' + esc(m.addr) + '&gt;</span>' : '<span class="fname">' + esc(m.addr) + '</span>') + '</div><div class="fmeta">' + stateText(m) + 'to ' + esc(m.to) + (m.cc ? '<br>cc ' + esc(m.cc) : '') + (m.bcc ? '<br>bcc ' + esc(m.bcc) : '') + '</div></div>' +
      '<time class="fdate" title="' + esc(full(m)) + '">' + esc(stamp(m)) + '</time></div>' +
      (m.unreadable ? '<div class="img-bar"><span>This mail could not be read properly. Its source is below; <a href="/api/message/' + esc(m.id) + '/original" target="_blank" rel="noopener">Show original</a> has all of it.</span></div>' : '') + imgs + frame + attachHtml(m.attachments) + '</div></article>';
  }

  // Small alerts placed under the pane heading (or the reader bar). cls 'good': not an error.
  function inlineAlert(host, cls, html) {
    document.querySelectorAll('.inline-alert').forEach(function (el) { el.remove(); });
    var ref = host.querySelector('.pane-head, .reader-bar');
    html = '<div class="uk-alert ' + (cls === 'good' ? '' : 'uk-alert-destructive ') + 'flash inline-alert' + (cls ? ' ' + cls : '') + '" role="' + (cls === 'good' ? 'status' : 'alert') + '">' + html + '</div>';
    if (ref) ref.insertAdjacentHTML('afterend', html); else host.insertAdjacentHTML('afterbegin', html);
  }
  function showError(msg) {
    app.classList.remove('loading');
    inlineAlert(app.classList.contains('is-open') ? readerPane : listPane, '', '<p class="m-0">' + esc(msg) + '</p>');
  }

  // Delete: first a confirm bar, then the API call. `pending` holds what to delete.
  var pending = null;
  function askDelete(host, question, body) {
    pending = { body: body, host: host };
    inlineAlert(host, 'confirm-bar', '<p class="m-0">' + esc(question) + '</p><p class="uk-text-meta m-0 mt-2">This cannot be undone.</p>' +
      '<div class="actions mt-4"><button class="uk-btn uk-btn-destructive uk-btn-sm confirm-yes" type="button">Yes, delete</button>' +
      '<button class="uk-btn uk-btn-secondary uk-btn-sm confirm-no" type="button">Cancel</button></div>');
  }
  function clearPending() { pending = null; document.querySelectorAll('.confirm-bar').forEach(function (el) { el.remove(); }); }
  function runPending() {
    var p = pending; clearPending();
    if (!p) return;
    var isAll = !!p.body.to, ids = p.body.ids || [];
    api(isAll ? '/api/delete-all' : '/api/delete', p.body).then(function () {
      // If the open message was deleted, go to its list. Otherwise redraw the same view.
      var gone = isAll ? !!state.id : ids.indexOf(state.id) >= 0;
      if (gone) show(here(''), 'replace');
      else show(toUrl(state), 'none');
    }).catch(function (e) { showError(e.message); });
  }
  function askDeleteAll() {
    var to = state.to, ib = ibs.find(function (i) { return i.to === to; });
    askDelete(listPane, 'Delete all ' + plural(ib ? ib.count : 0, 'message') + ' for ' + to + '?', { to: to });
  }
  function checkedIds() { return Array.prototype.map.call(listPane.querySelectorAll('input[name=ids]:checked'), function (i) { return i.value; }); }

  // Star or unstar: update the button and the Starred count in place.
  function toggleStar(btn) {
    var id = btn.value, on = !btn.classList.contains('on');
    api('/api/star', { id: id, starred: on }).then(function () {
      if (state.starred && !on) return show(toUrl(state), 'none'); // it left the Starred list
      app.querySelectorAll('button.star').forEach(function (b) { if (b.value === id) b.outerHTML = starBtn(id, on); });
      return Promise.all([api('/api/inboxes'), api('/api/starred')]).then(function (r) {
        ibs = r[0]; starredList = r[1];
        side.querySelector('.side-nav').innerHTML = sideNav();
      });
    }).catch(function (e) { showError(e.message); });
  }

  // The mail frame grows to fit its mail, so the reader scrolls and the attachments follow the text.
  // Same origin (allow-same-origin) but no scripts: this only reads the height.
  function fitFrame(frame) {
    var d; try { d = frame.contentDocument; } catch (e) { return; }
    if (!d || !d.documentElement || d.URL === 'about:blank') return; // the empty page before the mail loads
    frame.style.height = '0px'; // shrink first: a frame never reports less than its own height
    frame.style.height = Math.min(d.documentElement.scrollHeight + 4, 20000) + 'px';
  }
  function watchFrame(frame) {
    var d; try { d = frame.contentDocument; } catch (e) { return; }
    if (!d) return;
    fitFrame(frame);
    // Pictures load after the page: loads and errors inside the frame do not bubble, so listen in the capture phase.
    d.addEventListener('load', function () { fitFrame(frame); }, true);
    d.addEventListener('error', function () { fitFrame(frame); }, true);
  }
  // A new mail frame (or a reload with pictures) finishes loading: measure it again.
  document.addEventListener('load', function (e) { if (e.target.classList && e.target.classList.contains('mail-frame')) watchFrame(e.target); }, true);
  window.addEventListener('resize', function () { document.querySelectorAll('.mail-frame').forEach(fitFrame); });

  // One place for every click inside the app.
  app.addEventListener('click', function (e) {
    var a = e.target.closest('a[href]'), b = e.target.closest('button');
    if (a && a.getAttribute('href').indexOf('/?') === 0 && e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
      e.preventDefault(); show(a.getAttribute('href'), 'push'); return;
    }
    if (!b) return;
    if (b.classList.contains('compose-btn')) { openCompose('new'); return; }
    if (b.classList.contains('reply-btn')) { openCompose(b.value); return; }
    if (b.classList.contains('star')) { e.preventDefault(); toggleStar(b); return; }
    if (b.classList.contains('older')) { e.preventDefault(); pages++; show(toUrl(state), 'none'); return; }
    if (b.classList.contains('reader-delete')) { e.preventDefault(); askDelete(readerPane, 'Delete this message?', { ids: [state.id] }); return; }
    if (b.classList.contains('confirm-yes')) { e.preventDefault(); runPending(); return; }
    if (b.classList.contains('confirm-no')) { e.preventDefault(); clearPending(); return; }
    if (b.name === 'op' && b.form) {
      e.preventDefault();
      if (b.value === 'all') return askDeleteAll();
      var ids = checkedIds();
      if (!ids.length) return inlineAlert(listPane, '', '<p class="m-0">Nothing selected.</p>');
      askDelete(listPane, 'Delete ' + plural(ids.length, 'selected message') + '?', { ids: ids });
    }
  });
  // Select all ticks every row in the list.
  app.addEventListener('change', function (e) {
    if (e.target.name === 'all') listPane.querySelectorAll('input[name=ids]').forEach(function (i) { i.checked = e.target.checked; });
  });
  // ---- Writing a mail. There is one draft for new mail and one per message answered. A draft lives in this browser from the first
  // key pressed until it is sent or discarded. Each has an id made here: the server sends one id only once.
  var win = document.querySelector('.compose'), form = win && win.querySelector('form'), d = null, sending = false, saver = 0, unsaved = false;
  var FIELDS = ['from', 'name', 'to', 'cc', 'bcc', 'subject', 'text'], FILES_MAX = 5 * 1024 * 1024;
  function store(k, v) { try { if (v === undefined) return localStorage.getItem(k) || ''; if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); return true; } catch (e) { return ''; } }
  function part(c) { return win.querySelector('.' + c); }
  function note(msg, bad) { var n = part('c-note'); n.hidden = !msg; n.textContent = msg || ''; n.className = 'uk-alert c-note' + (bad ? ' uk-alert-destructive' : ''); n.setAttribute('role', bad ? 'alert' : 'status'); if (bad) { n.scrollIntoView({ block: 'nearest' }); n.focus(); } }
  function saveDraft() {
    clearTimeout(saver); saver = 0;
    if (!d) return;
    FIELDS.forEach(function (k) { d[k] = form.elements[k].value; });
    unsaved = !store(d.key, JSON.stringify(Object.assign({}, d, { files: undefined, had: d.files.length })));
  }
  function setAgain(on) { d.again = on; part('c-send').textContent = on ? 'Send again' : 'Send'; }
  function newId() { d.id = crypto.randomUUID(); }

  function openCompose(mode) { // 'new', or 'reply' or 'all' for the open message
    if (!win || win.open || sending) return;
    var m = reading, r = mode === 'new' ? null : m && m.reply, key = 'inbox-draft:' + (r ? mode + ':' + m.id : 'new'), old = null;
    if (mode !== 'new' && !r) return;
    try { old = JSON.parse(store(key)); } catch (e) {} // no draft
    if (old && old.id) d = old;
    else {
      var mine = r ? r.from : state.to;
      d = { from: mine || store('inbox-from'), name: store('inbox-name'), to: r ? (mode === 'all' ? r.all : r.to) : '', cc: mode === 'all' ? r.cc : '', bcc: '', subject: r ? r.subject : '',
        text: r ? '\n\nOn ' + full(m) + ', ' + (m.name ? m.name + ' <' + m.addr + '>' : m.addr) + ' wrote:\n' + m.body.slice(0, 100000).replace(/^/gm, '> ') : '', reply: r ? m.id : '' };
      newId();
    }
    d.key = key; d.files = [];
    FIELDS.forEach(function (k) { form.elements[k].value = d[k] || ''; });
    showCopies(!!(d.cc || d.bcc));
    part('compose-head').querySelector('h2').textContent = r ? (mode === 'all' ? 'Reply all' : 'Reply') : 'New message';
    document.getElementById('c-known').innerHTML = ibs.map(function (i) { return '<option value="' + esc(i.to) + '">'; }).join('');
    form.elements.from.placeholder = 'anything@' + (ibs.length ? ibs[0].to : 'yourdomain.com').split('@').pop();
    setAgain(!!d.again); drawFiles();
    note(!old ? '' : (d.again ? 'This mail may have been sent. Look in Sent, or in the log in Brevo, before you send it again.' : 'Your draft is back.') + (d.had ? ' Files are not kept in a draft: attach them again.' : ''));
    document.getElementById('menu').checked = false;
    win.showModal();
    var t = form.elements[!d.from ? 'from' : r || d.to ? 'text' : 'to']; t.focus();
    if (t.name === 'text') { t.setSelectionRange(0, 0); t.scrollTop = 0; }
  }
  function showCopies(on) { ['cc', 'bcc'].forEach(function (k) { form.elements[k].parentNode.hidden = !on; }); part('c-more').hidden = on; }
  function drawFiles() {
    part('c-files').innerHTML = d.files.map(function (f, i) {
      return '<li><span class="att-name">' + esc(f.name) + '</span><span class="att-size">' + (f.size < 1048576 ? Math.ceil(f.size / 1024) + ' KB' : (f.size / 1048576).toFixed(1) + ' MB') + '</span><button type="button" class="uk-btn uk-btn-ghost uk-btn-icon uk-btn-sm" value="' + i + '" aria-label="Remove ' + esc(f.name) + '" title="Remove">' + I.x + '</button></li>';
    }).join('');
  }
  function readFile(f) {
    return new Promise(function (ok, no) {
      var r = new FileReader();
      r.onload = function () { ok({ name: f.name, content: r.result.slice(r.result.indexOf(',') + 1) }); };
      r.onerror = function () { no(Object.assign(new Error(f.name + ' could not be read. Remove it and attach it again. Nothing was sent.'), { data: { error: 1 } })); };
      r.readAsDataURL(f);
    });
  }
  function busy(on) { sending = on; form.setAttribute('aria-busy', on); form.querySelectorAll('input,textarea,button').forEach(function (e) { e.disabled = on; }); if (on) part('c-send').textContent = 'Sending…'; }
  function closeCompose() { d = null; unsaved = false; if (win.open) win.close(); }

  function submit() {
    if (sending || !d) return;
    saveDraft(); note('');
    var mail = { id: d.id, reply: d.reply, again: !!d.again };
    FIELDS.forEach(function (k) { mail[k] = d[k]; });
    busy(true);
    Promise.all(d.files.map(readFile)).then(function (files) { mail.attachments = files; return api('/api/send', mail); }).then(function (r) {
      store(d.key, null); store('inbox-from', d.from.trim()); store('inbox-name', d.name.trim());
      busy(false); closeCompose();
      var said = '<p class="m-0">' + (r.already ? 'This mail was already sent before, so it was not sent a second time.' : 'Sent to ' + esc(mail.to) + '.') + ' <a href="/?sent=1&amp;id=' + esc(r.id) + '">Open it</a></p>';
      if (state.sent && !state.id) show(here(''), 'none');
      inlineAlert(app.classList.contains('is-open') ? readerPane : listPane, 'good', said);
    }).catch(function (e) {
      var j = e.data || {};
      busy(false);
      if (j.changed) { newId(); setAgain(false); note(e.message + ' Press Send to send it as a new mail.', true); }
      else if (j.error) { setAgain(!!j.unsure); note(e.message, true); }
      else { setAgain(!!d.again); note('No answer from your inbox, so this mail may have been sent. Press ' + part('c-send').textContent + ' to check: it will not go out twice.', true); }
      saveDraft();
      if (!win.open) win.showModal();
    });
  }

  if (win) {
    form.addEventListener('submit', function (e) { e.preventDefault(); submit(); });
    form.addEventListener('input', function (e) { if (e.target.type !== 'file' && !saver) saver = setTimeout(saveDraft, 300); });
    form.addEventListener('keydown', function (e) { if (e.key !== 'Enter' || (e.target.tagName !== 'INPUT' && !e.metaKey && !e.ctrlKey)) return;
      if (e.target.type !== 'file') e.preventDefault(); // Enter alone in a field must not send
      if (e.metaKey || e.ctrlKey) submit();
    });
    form.addEventListener('change', function (e) {
      if (e.target.type !== 'file') return;
      var add = Array.from(e.target.files), sum = d.files.concat(add).reduce(function (n, f) { return n + f.size; }, 0), empty = add.find(function (f) { return !f.size; });
      e.target.value = ''; // so the same file can be picked again
      if (empty) return note(empty.name + ' is empty, so it was not attached.', true);
      if (sum > FILES_MAX) return note('Too big: the files of one mail can be 5 MB together.', true);
      note(''); d.files = d.files.concat(add); drawFiles(); saveDraft();
    });
    win.addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (!b || sending) return;
      if (b.classList.contains('c-close')) win.close();
      else if (b.classList.contains('c-more')) { showCopies(true); form.elements.cc.focus(); }
      else if (b.classList.contains('c-discard')) { if (confirm('Discard this draft?')) { clearTimeout(saver); saver = 0; store(d.key, null); closeCompose(); } }
      else if (b.closest('.c-files')) { d.files.splice(+b.value, 1); drawFiles(); saveDraft(); part('c-attach').querySelector('input').focus(); }
    });
    win.addEventListener('cancel', function (e) { if (sending) e.preventDefault(); }); // Escape
    win.addEventListener('close', function () { if (sending || !d) return; if (saver || d.files.length) saveDraft(); closeCompose(); });
    window.addEventListener('pagehide', function () { if (saver) saveDraft(); });
    window.addEventListener('beforeunload', function (e) { if (saver) saveDraft(); if (sending || (d && (d.files.length || unsaved))) e.preventDefault(); });
  }

  // Back and forward buttons: draw the view for the address bar.
  window.addEventListener('popstate', function () { show(location.href, 'none'); });
  show(location.href, 'none'); // the first view
})();
