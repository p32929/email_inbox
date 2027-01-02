// Inbox page script: moves between addresses, messages, Starred and actions without reloading the page.
// It reads the same JSON API as the rest of the site. Text from the server goes through esc() before it is put on the page.
(function () {
  'use strict';
  var app = document.querySelector('.app');
  if (!app) return; // the login page has no app
  var offcanvas = document.getElementById('menu'), confirmBox = document.querySelector('.confirm'), preview = document.querySelector('.preview');
  var listPane = app.querySelector('.list-pane'), readerPane = app.querySelector('.reader-pane');
  var state = { to: '', starred: false, all: false, sent: false, id: '' }; // what is on screen now
  var canSend = 'send' in app.dataset; // false when sending is not set up
  var pages = 1, unready = false; // pages of 200 in the list; unready: some rows still wait for their preview
  var ibs = [], starredList = []; // addresses and starred messages, as last loaded
  var seq = 0; // each navigation takes a number; answers to older ones are dropped
  var STAR = 'M12 2.8l2.8 5.7 6.3.9-4.6 4.4 1.1 6.2L12 17.3l-5.6 2.9 1.1-6.2-4.6-4.4 6.3-.9z';

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  // Dates, in the time zone of this computer. The list shows 19:05 for today, "Dec 7" otherwise. The reader shows "Dec 7, 19:05"; the full date is the tooltip.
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
    get: ico('<path d="M12 3v12M7 10l5 5 5-5M5 21h14"/>'),
    file: ico('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>'),
    more: ico('<circle cx="12" cy="5" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="12" cy="19" r="1.6"/>'),
    x: ico('<path d="M18 6 6 18M6 6l12 12"/>'),
    sent: ico('<path d="M22 2 11 13M22 2l-7 20-4-9-9-4z"/>'),
    reply: ico('<path d="M9 14 4 9l5-5M4 9h10a6 6 0 0 1 6 6v5"/>'),
    replyAll: ico('<path d="M7 14 2 9l5-5M12 14 7 9l5-5M7 9h9a6 6 0 0 1 6 6v5"/>')
  };
  // Franken UI's tooltip. The text is put on the page as HTML, so it is escaped for that too.
  function tip(t, pos) { return ' data-uk-tooltip="' + esc(JSON.stringify({ title: esc(t), pos: pos || 'top' })) + '"'; }
  var starIco = function (on) { return ico('<path d="' + STAR + '"/>', '', on ? 'currentColor' : 'none'); };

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
    UIkit.offcanvas(offcanvas).hide(); // close the phone menu
    if (preview.classList.contains('uk-open')) UIkit.modal(preview).hide(); // the back button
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
    drawNav();
    drawList(items);
    reading = open;
    readerPane.innerHTML = open ? readerHtml(open) : missing ? '<div class="empty-reader text-muted-foreground"><div><p class="m-0">No such message.</p></div></div>' : '<div class="empty-reader text-muted-foreground"><div>' + I.mail + '<p class="m-0">Select a message to read.</p></div></div>';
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
        drawNav();
        drawList(items);
      });
    }).catch(function () {}); // no connection: try again next time
  }
  setInterval(poll, 20000);
  document.addEventListener('visibilitychange', poll);

  // All mail, Starred and one link per address, with counts. The wide column and the phone menu show the same.
  function drawNav() { var html = sideNav(); document.querySelectorAll('.side-nav').forEach(function (n) { n.innerHTML = html; }); }
  function navItem(on, href, icon, text, count) {
    return '<li' + (on ? ' class="uk-active"' : '') + '><a class="flex items-center gap-2" href="' + esc(href) + '"' + (on ? ' aria-current="page"' : '') + '>' + icon + '<span class="txt" title="' + esc(text) + '">' + esc(text) + '</span>' + (count === null ? '' : '<span class="text-xs text-muted-foreground">' + count + '</span>') + '</a></li>';
  }
  function sideNav() {
    var s = state;
    return '<ul class="uk-nav uk-nav-secondary">' + navItem(s.starred, '/?starred=1', starIco(true), 'Starred', starredList.length) +
      navItem(s.all, '/?all=1', I.mail, 'All mail', ibs.reduce(function (n, i) { return n + i.count; }, 0)) +
      (canSend || s.sent ? navItem(s.sent, '/?sent=1', I.sent, 'Sent', null) : '') +
      '<li class="uk-nav-header mt-4">Addresses</li>' +
      (ibs.length ? ibs.map(function (i) { return navItem(!s.starred && !s.all && !s.sent && i.to === s.to, '/?to=' + encodeURIComponent(i.to), '', i.to, i.count); }).join('') : '<li class="no-addr text-sm text-muted-foreground">No addresses yet.</li>') + '</ul>';
  }

  function starBtn(id, on) {
    var label = on ? 'Unstar' : 'Star';
    return '<button class="uk-btn uk-btn-ghost uk-btn-icon uk-btn-sm star' + (on ? ' on' : ' text-muted-foreground') + '" type="button" name="id" value="' + esc(id) + '" aria-label="' + label + ' message"' + tip(label) + '>' + starIco(!!on) + '</button>';
  }

  function listHtml(items, openId) {
    var s = state, starredMode = s.starred, mixed = s.starred || s.all || s.sent; // mixed: mail of several addresses
    var ib = ibs.filter(function (i) { return s.all || i.to === s.to; }), total = starredMode || s.sent ? items.length : ib.reduce(function (n, i) { return n + i.count; }, 0);
    var more = s.sent ? items.length === pages * 200 : items.length < total;
    if (!s.to && !mixed) return '<div class="pane-head border-b border-border"><h2 class="text-lg font-semibold">Inbox</h2></div><div class="empty text-sm text-muted-foreground">No addresses yet. Mail sent to your addresses will show up here.</div>';
    var head = '<div class="pane-head border-b border-border"><h2 class="text-lg font-semibold" title="' + esc(s.to) + '">' + esc(starredMode ? 'Starred' : s.sent ? 'Sent' : s.all ? 'All mail' : s.to) + '</h2><span class="flex-none text-xs text-muted-foreground">' + plural(total, 'message') + (s.sent && more ? ' shown' : '') + '</span></div>';
    if (!items.length) return head + '<div class="empty text-sm text-muted-foreground">' + (starredMode ? 'No starred messages yet. Press the star on a message to add it here.' : s.sent ? 'Nothing sent yet. Mail you send from here is kept here.' : s.all ? 'No mail yet.' : 'No messages for ' + esc(s.to) + ' yet.') + '</div>';
    var rows = items.map(function (m) {
      var cur = m.id === openId;
      return '<li class="mrow border-b border-border' + (cur ? ' current' : '') + '"><div class="mcol"><input class="uk-checkbox" type="checkbox" name="ids" value="' + esc(m.id) + '" aria-label="Select message">' + (m.sent ? '' : starBtn(m.id, m.starred)) + '</div>' +
        '<a class="mlink" href="' + esc(here(m.id)) + '"' + (cur ? ' aria-current="true"' : '') + '><div class="row-top"><span class="sender text-sm font-semibold">' + esc(m.sent ? 'To: ' + m.to : m.name || m.addr) + '</span><span class="row-right">' + clipBadge(m) + '<time class="time text-xs text-muted-foreground">' + esc(when(m.received)) + '</time></span></div>' +
        '<div class="subj text-sm font-medium">' + esc(m.title || '(no subject)') + '</div><div class="prev text-sm text-muted-foreground">' + esc(m.preview) + '</div>' +
        (mixed ? '<div class="addr-line text-xs text-muted-foreground">' + (m.sent ? stateText(m) + esc(m.addr) : esc(m.to)) + '</div>' : '') + '</a></li>';
    }).join('');
    return head + '<form method="post" action="/confirm" class="list-form"><div class="toolbar border-b border-border">' +
      '<label class="flex items-center gap-2 text-sm text-muted-foreground"><input class="uk-checkbox" type="checkbox" name="all" value="1"><span>Select all</span></label>' +
      '<div class="sel-bar"><button class="uk-btn uk-btn-destructive uk-btn-sm" type="button" name="op" value="delete">Delete selected</button></div>' +
      (mixed ? '' : '<button class="uk-btn uk-btn-secondary uk-btn-sm ml-auto" type="button" name="op" value="all">Delete all</button>') +
      '</div><ul class="msgs">' + rows + (more ? '<li class="empty"><button class="uk-btn uk-btn-secondary uk-btn-sm older" type="button">Show older messages</button></li>' : '') + '</ul></form>';
  }

  // Nothing for a mail that was sent; a clear word for one that may not have been.
  function stateText(m) { return m.state === 'unsure' ? '<span class="uk-label uk-label-destructive">May have been sent</span> ' : m.state === 'sending' ? '<span class="uk-label">Being sent</span> ' : ''; }
  function clipBadge(m) { return m.clips ? '<span class="clip text-xs text-muted-foreground"' + tip(plural(m.clips, 'attachment')) + '>' + I.clip + '<span>' + m.clips + '</span></span>' : ''; }
  // Attachments under the mail, one per line: press the name to look at it here, the arrow to download it.
  function attachHtml(list) {
    if (!list || !list.length) return '';
    return '<div class="atts border-t border-border"><div class="flex items-center gap-2 text-sm font-semibold text-muted-foreground">' + I.clip + '<span>' + esc(plural(list.length, 'attachment')) + '</span></div><ul class="att-list">' +
      list.map(function (a, i) {
        return '<li class="att border-b border-border"><button type="button" class="att-open" value="' + i + '" aria-haspopup="dialog">' + I.file + '<span class="att-name text-sm font-semibold">' + esc(a.name) + '</span><span class="att-size text-xs text-muted-foreground">' + esc(a.sizeText) + '</span></button>' +
          '<a class="uk-btn uk-btn-ghost uk-btn-icon uk-btn-sm" href="' + esc(a.url) + '" download aria-label="Download ' + esc(a.name) + '">' + I.get + '</a></li>';
      }).join('') + '</ul></div>';
  }

  // The preview window. Mail files are never put on the page as markup: pictures and PDFs load from their own address,
  // text is set as text, and sound and video play from a copy in this page (some phones cannot play them otherwise).
  var TEXT_SHOWN = 500000, blobUrl = '', shown = 0;
  var pbody = preview.querySelector('.uk-modal-body');
  function openPreview(a) {
    var my = ++shown, get = preview.querySelector('.p-get');
    preview.querySelector('#p-title').textContent = a.name;
    get.href = a.url; get.setAttribute('aria-label', 'Download ' + a.name);
    function el(tag, props) { var x = document.createElement(tag); Object.assign(x, props); pbody.appendChild(x); return x; }
    function cannot(why) {
      pbody.textContent = '';
      el('p', { textContent: why + ' Download it to open it (' + a.sizeText + ').' });
      el('a', { className: 'uk-btn uk-btn-primary', href: a.url, download: '', textContent: 'Download' });
    }
    function failed() { if (my === shown) cannot('This file could not be shown here.'); }
    pbody.textContent = '';
    if (a.kind === 'image') el('img', { alt: a.name, onerror: failed, src: a.url + '?inline=1' });
    else if (a.kind === 'pdf') {
      if (navigator.pdfViewerEnabled === false) cannot('This browser cannot show PDF files inside a page.'); // most Android phones
      else {
        // iPhones and iPads show only the first page in a frame.
        if (matchMedia('(pointer: coarse)').matches) el('a', { className: 'uk-btn uk-btn-secondary uk-btn-sm mb-2', href: a.url + '?inline=1', target: '_blank', rel: 'noopener', textContent: 'Open all pages' });
        el('iframe', { title: '', src: a.url + '?inline=1' }).setAttribute('aria-label', a.name);
      }
    } else if (a.kind) {
      el('p', { textContent: 'Loading…' });
      fetch(a.url, { credentials: 'same-origin' }).then(function (r) {
        if (!r.ok) throw new Error(r.status);
        return a.kind === 'text' ? firstBytes(r) : r.blob();
      }).then(function (got) {
        if (my !== shown) return;
        pbody.textContent = '';
        if (a.kind === 'text') {
          el('pre', { textContent: new TextDecoder().decode(got.bytes), tabIndex: 0 });
          if (got.cut) el('p', { textContent: 'Only the start is shown. Download the file for all of it.' });
        } else {
          blobUrl = URL.createObjectURL(new Blob([got], { type: a.mime }));
          el(a.kind, { controls: true, playsInline: true, onerror: failed, src: blobUrl });
        }
      }).catch(failed);
    } else cannot('There is no preview for this kind of file.');
    openModal(preview, function () { return preview.querySelector('.uk-modal-close'); });
  }
  // The first TEXT_SHOWN bytes of an answer, so a huge log does not freeze the page.
  function firstBytes(r) {
    var reader = r.body.getReader(), parts = [], n = 0;
    return (function next() {
      return reader.read().then(function (x) {
        if (!x.done) { parts.push(x.value); n += x.value.length; if (n <= TEXT_SHOWN) return next(); reader.cancel(); }
        return new Blob(parts).slice(0, TEXT_SHOWN).arrayBuffer().then(function (b) { return { bytes: b, cut: n > TEXT_SHOWN }; });
      });
    })();
  }
  preview.addEventListener('hidden', function (e) {
    if (e.target !== preview) return;
    shown++; pbody.textContent = ''; // stops sound and video
    if (blobUrl) { URL.revokeObjectURL(blobUrl); blobUrl = ''; }
  });

  // The three-dot menu: a Franken dropdown, opened by the button before it.
  function moreBtn(id) {
    var u = '/api/message/' + encodeURIComponent(id);
    return '<button class="uk-btn uk-btn-ghost uk-btn-icon uk-btn-sm more-btn" type="button" aria-label="More options"' + tip('More options', 'left') + '>' + I.more + '</button>' +
      '<div class="uk-drop uk-dropdown" data-uk-dropdown="mode: click; pos: bottom-right"><ul class="uk-nav uk-dropdown-nav"><li><a class="uk-drop-close" href="' + u + '/original" target="_blank" rel="noopener">Show original</a></li><li><a class="uk-drop-close" href="' + u + '/eml" download>Download message (.eml)</a></li></ul></div>';
  }

  function replyBtn(mode, label, icon) { return '<button class="uk-btn uk-btn-ghost uk-btn-sm reply-btn" type="button" value="' + mode + '" aria-label="' + label + '"' + tip(label) + '>' + icon + '<span>' + label + '</span></button>'; }
  function readerHtml(m) {
    var s = state, name = m.name || m.addr, back = here('');
    var frame = m.htmlUrl ? '<iframe class="mail-frame" aria-label="Message" sandbox="allow-popups allow-popups-to-escape-sandbox allow-same-origin" referrerpolicy="no-referrer" src="' + esc(m.htmlUrl + (s.images ? '?images=1' : '')) + '"></iframe>' : '<div class="body">' + esc(m.body || '(empty message)') + '</div>';
    var imgs = m.htmlUrl && m.remote && !s.images ? '<div class="uk-alert img-bar"><span>Images are hidden to protect your privacy.</span><a class="uk-btn uk-btn-secondary uk-btn-sm" href="' + esc(here(m.id, true)) + '">Show images</a></div>' : '';
    return '<article class="reader"><div class="reader-bar bg-background border-b border-border">' +
      '<a class="uk-btn uk-btn-ghost uk-btn-sm reader-back" href="' + esc(back) + '">' + I.back + '<span>Back</span></a><span class="sp"></span>' +
      (m.reply ? replyBtn('reply', 'Reply', I.reply) + (m.reply.more ? replyBtn('all', 'Reply all', I.replyAll) : '') : '') +
      (m.sent ? '' : starBtn(m.id, m.starred)) +
      '<button class="uk-btn uk-btn-ghost uk-btn-icon uk-btn-sm reader-delete" type="button" aria-label="Delete message"' + tip('Delete message') + '>' + I.trash + '</button>' +
      moreBtn(m.id) + '</div>' +
      '<div class="reader-inner"><h1 class="text-2xl font-semibold">' + esc(m.title || '(no subject)') + '</h1>' +
      '<div class="from"><span class="uk-avatar uk-avatar-rounded avatar bg-muted font-semibold">' + esc(name.trim().charAt(0).toUpperCase() || '?') + '</span>' +
      '<div class="from-main"><div class="fline">' + (m.name ? '<span class="fname font-semibold">' + esc(m.name) + '</span> <span class="fmeta text-sm text-muted-foreground">&lt;' + esc(m.addr) + '&gt;</span>' : '<span class="fname font-semibold">' + esc(m.addr) + '</span>') + '</div><div class="fmeta text-sm text-muted-foreground">' + stateText(m) + 'to ' + esc(m.to) + (m.cc ? '<br>cc ' + esc(m.cc) : '') + (m.bcc ? '<br>bcc ' + esc(m.bcc) : '') + '</div></div>' +
      '<time class="fdate text-xs text-muted-foreground"' + tip(full(m)) + '>' + esc(stamp(m)) + '</time></div>' +
      (m.unreadable ? '<div class="uk-alert img-bar"><span>This mail could not be read properly. Its source is below; <a href="/api/message/' + esc(m.id) + '/original" target="_blank" rel="noopener">Show original</a> has all of it.</span></div>' : '') + imgs + frame + attachHtml(m.attachments) + '</div></article>';
  }

  // Small alerts placed under the pane heading (or the reader bar). cls 'good': not an error.
  function inlineAlert(host, cls, html) {
    document.querySelectorAll('.inline-alert').forEach(function (el) { el.remove(); });
    var ref = host.querySelector('.pane-head, .reader-bar');
    html = '<div class="uk-alert ' + (cls ? '' : 'uk-alert-destructive ') + 'flash inline-alert' + '" role="' + (cls === 'good' ? 'status' : 'alert') + '">' + html + '</div>';
    if (ref) ref.insertAdjacentHTML('afterend', html); else host.insertAdjacentHTML('afterbegin', html);
  }
  function showError(msg) {
    app.classList.remove('loading');
    inlineAlert(app.classList.contains('is-open') ? readerPane : listPane, '', '<p class="m-0">' + esc(msg) + '</p>');
  }

  // Windows are Franken modals. The focus goes back to where it was when one closes.
  function openModal(el, focus) {
    var back = document.activeElement;
    if (offcanvas.contains(back)) back = document.querySelector('.topbar button');
    function done(ok) { return function (e) { if (e.target !== el) return; el.removeEventListener(e.type, done[e.type]); if (ok) ok(); }; }
    done.shown = done(function () { var f = focus(); if (f) f.focus(); });
    done.hidden = done(function () { if (back && back.isConnected) back.focus(); });
    el.addEventListener('shown', done.shown); el.addEventListener('hidden', done.hidden);
    UIkit.modal(el).show();
  }
  var answer = null; // what "yes" does; set while the question is open
  function ask(title, text, yes, fn) {
    answer = fn;
    confirmBox.querySelector('#confirm-title').textContent = title;
    confirmBox.querySelector('#confirm-text').textContent = text;
    confirmBox.querySelector('.confirm-yes').textContent = yes;
    openModal(confirmBox, function () { return confirmBox.querySelector('.confirm-no'); });
  }
  confirmBox.addEventListener('hidden', function (e) { if (e.target === confirmBox) { answer = null; pending = false; } });
  confirmBox.querySelector('.confirm-yes').addEventListener('click', function () { var fn = answer; answer = null; UIkit.modal(confirmBox).hide(); if (fn) fn(); });

  // Delete: first the question, then the API call. `pending`: the question is open, so the list is not redrawn under it.
  var pending = false;
  function askDelete(question, body) {
    pending = true;
    ask(question, 'This cannot be undone.', 'Yes, delete', function () { runDelete(body); });
  }
  function runDelete(body) {
    pending = false;
    var isAll = !!body.to, ids = body.ids || [];
    api(isAll ? '/api/delete-all' : '/api/delete', body).then(function () {
      // If the open message was deleted, go to its list. Otherwise redraw the same view.
      var gone = isAll ? !!state.id : ids.indexOf(state.id) >= 0;
      if (gone) show(here(''), 'replace');
      else show(toUrl(state), 'none');
    }).catch(function (e) { showError(e.message); });
  }
  function askDeleteAll() {
    var to = state.to, ib = ibs.find(function (i) { return i.to === to; });
    askDelete('Delete all ' + plural(ib ? ib.count : 0, 'message') + ' for ' + to + '?', { to: to });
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
        drawNav();
      });
    }).catch(function (e) { showError(e.message); });
  }

  // Mail HTML follows the app's theme (the frame runs no scripts, so this page does it). A mail with no colours of
  // its own looks like a plain text mail. A designed one stays as designed in light mode; in dark mode its light
  // backgrounds turn dark and its dark text light. Pictures are left alone.
  function rgb(c) { var m = /^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/.exec(c); return m && { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] }; }
  function lum(c) { return (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) / 255; }
  function sat(c) { return Math.max(c.r, c.g, c.b) - Math.min(c.r, c.g, c.b); }
  function css(a, alpha) { return 'rgba(' + a.map(Math.round).join(',') + ',' + alpha + ')'; }
  // A lighter shade of a text colour that is too dark for a dark page.
  function lighter(c) {
    var t = Math.max(0, ((sat(c) < 40 ? 0.85 : 0.7) - lum(c)) / (1 - lum(c)));
    return css([c.r, c.g, c.b].map(function (v) { return v + (255 - v) * t; }), c.a);
  }
  // The dark version of a light background, or '' to keep it (already dark, or a strong colour such as a button).
  function darker(c) {
    var l = lum(c);
    if (l <= 0.4 || (sat(c) >= 40 && l < 0.8)) return '';
    return css([c.r, c.g, c.b].map(function (v) { return sat(c) < 40 ? Math.max(9, 24 - (255 - v)) : v * 0.18; }), c.a);
  }
  function mark(el, name, value) { el.setAttribute('data-' + name, ''); el.style.setProperty('--' + name, value); }
  // Read once, before any theme colour is applied. White backgrounds and black or grey text are not "own colours".
  function readMail(d) {
    var root = d.documentElement, els = [d.body].concat([].slice.call(d.body.querySelectorAll('*')));
    var styles = els.map(function (el) { return d.defaultView.getComputedStyle(el); });
    var rich = styles.some(function (s) {
      var bg = rgb(s.backgroundColor);
      return s.backgroundImage !== 'none' || (bg ? bg.a > 0.1 && Math.min(bg.r, bg.g, bg.b) < 248 : s.backgroundColor !== 'transparent');
    });
    var onDark = new Map(); // is the background behind an element dark, once in dark mode?
    els.forEach(function (el, i) {
      var s = styles[i], bg = rgb(s.backgroundColor), fg = rgb(s.color), img = s.backgroundImage;
      var dark = el === d.body ? true : onDark.get(el.parentElement);
      if (rich) {
        if (bg && bg.a > 0.1) { var to = darker(bg); if (to) mark(el, 'b', to); dark = !!to || lum(bg) <= 0.4; }
        if (img.indexOf('url(') >= 0) dark = false; // text on a picture stays as designed
        else if (img !== 'none') {
          var changed = false, grad = img.replace(/rgba?\([^)]*\)/g, function (c) { var to = darker(rgb(c)); if (to) changed = true; return to || c; });
          if (changed) mark(el, 'g', grad);
          dark = changed;
        }
        if (parseFloat(s.borderTopWidth) || parseFloat(s.borderBottomWidth)) { var bd = rgb(s.borderTopColor); if (bd && lum(bd) > 0.6 && sat(bd) < 40) mark(el, 'l', '#3f3f46'); }
        if (dark && fg && lum(fg) < 0.55) mark(el, 'f', lighter(fg));
      } else if (!el.closest('a[href]')) {
        if (!fg || sat(fg) < 40) el.setAttribute('data-n', '');
        else mark(el, 'f', lighter(fg)); // a coloured word keeps its colour
      }
      onDark.set(el, dark);
    });
    root.setAttribute('data-kind', rich ? 'rich' : 'plain');
  }
  function paintMail(frame) {
    var d; try { d = frame.contentDocument; } catch (e) { return; }
    var root = d && d.documentElement;
    if (!root || !root.getAttribute('data-kind')) return;
    var text = getComputedStyle(frame.parentElement), a = frame.parentElement.appendChild(document.createElement('a'));
    a.href = '#';
    root.style.setProperty('--link', getComputedStyle(a).color);
    a.remove();
    root.style.setProperty('--fg', text.color);
    root.style.setProperty('--font', text.fontFamily);
    root.style.setProperty('--size', text.fontSize);
    root.toggleAttribute('data-dark', document.documentElement.classList.contains('dark'));
    frame.classList.toggle('rich', root.getAttribute('data-kind') === 'rich');
    frame.classList.add('read');
  }
  // The theme button (or anything else) changed the mode: an open mail changes with it.
  new MutationObserver(function () { document.querySelectorAll('.mail-frame').forEach(function (f) { paintMail(f); fitFrame(f); }); })
    .observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });

  // The mail frame grows to fit its mail, so the reader scrolls and the attachments follow the text.
  // Same origin (allow-same-origin) but no scripts: this only reads the height.
  function fitFrame(frame) {
    var d; try { d = frame.contentDocument; } catch (e) { return; }
    if (!d || !d.documentElement || d.URL === 'about:blank') return; // the empty page before the mail loads
    frame.style.height = '0px'; // shrink first: a frame never reports less than its own height
    frame.style.height = Math.min(d.documentElement.scrollHeight + 2, 20000) + 'px';
  }
  function watchFrame(frame) {
    var d; try { d = frame.contentDocument; } catch (e) { return; }
    if (!d || !d.body || d.URL === 'about:blank') return;
    readMail(d);
    paintMail(frame);
    fitFrame(frame);
    // Pictures load after the page: loads and errors inside the frame do not bubble, so listen in the capture phase.
    d.addEventListener('load', function () { fitFrame(frame); }, true);
    d.addEventListener('error', function () { fitFrame(frame); }, true);
  }
  // A new mail frame (or a reload with pictures) finishes loading: measure it again.
  document.addEventListener('load', function (e) { if (e.target.classList && e.target.classList.contains('mail-frame')) watchFrame(e.target); }, true);
  // The window got wide: the menu is a column again.
  matchMedia('(min-width: 1024px)').addEventListener('change', function (e) { if (e.matches) UIkit.offcanvas(offcanvas).hide(); });
  window.addEventListener('resize', function () { document.querySelectorAll('.mail-frame').forEach(fitFrame); });

  // One place for every click in the app and the phone menu.
  document.addEventListener('click', function (e) {
    var a = e.target.closest('a[href]'), b = e.target.closest('button');
    if (a && a.getAttribute('href').indexOf('/?') === 0 && e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
      e.preventDefault(); show(a.getAttribute('href'), 'push'); return;
    }
    if (!b) return;
    if (b.classList.contains('att-open')) { openPreview(reading.attachments[+b.value]); return; }
    if (b.classList.contains('compose-btn')) { openCompose('new'); return; }
    if (b.classList.contains('reply-btn')) { openCompose(b.value); return; }
    if (b.classList.contains('star')) { e.preventDefault(); toggleStar(b); return; }
    if (b.classList.contains('older')) { e.preventDefault(); pages++; show(toUrl(state), 'none'); return; }
    if (b.classList.contains('reader-delete')) { e.preventDefault(); askDelete('Delete this message?', { ids: [state.id] }); return; }
    if (b.name === 'op' && b.form) {
      e.preventDefault();
      if (b.value === 'all') return askDeleteAll();
      var ids = checkedIds();
      if (!ids.length) return inlineAlert(listPane, '', '<p class="m-0">Nothing selected.</p>');
      askDelete('Delete ' + plural(ids.length, 'selected message') + '?', { ids: ids });
    }
  });
  // Select all ticks every row in the list.
  app.addEventListener('change', function (e) {
    if (e.target.name === 'all') listPane.querySelectorAll('input[name=ids]').forEach(function (i) { i.checked = e.target.checked; });
  });
  // ---- Writing a mail. There is one draft for new mail and one per message answered. A draft lives in this browser from the first
  // key pressed until it is sent or discarded: the text in localStorage, the files in IndexedDB. So leaving the page loses nothing.
  // Each has an id made here: the server sends one id only once.
  var win = document.querySelector('.compose'), form = win && win.querySelector('form'), d = null, sending = false, opening = false, saver = 0;
  var FIELDS = ['from', 'name', 'to', 'cc', 'bcc', 'subject', 'text'], FILES_MAX = 5 * 1024 * 1024;
  function store(k, v) { try { if (v === undefined) return localStorage.getItem(k) || ''; if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); return true; } catch (e) { return ''; } }
  // The files of a draft. files(key) reads them; files(key, list) keeps them; an empty list removes them.
  function files(key, list) {
    return new Promise(function (ok, no) {
      var o = indexedDB.open('inbox-drafts', 1);
      o.onupgradeneeded = function () { o.result.createObjectStore('files'); };
      o.onerror = function () { no(o.error); };
      o.onsuccess = function () {
        var db = o.result, t = db.transaction('files', list ? 'readwrite' : 'readonly'), s = t.objectStore('files');
        var r = !list ? s.get(key) : list.length ? s.put(list, key) : s.delete(key);
        t.oncomplete = function () { db.close(); ok(r.result); };
        t.onabort = t.onerror = function () { db.close(); no(t.error); };
      };
    });
  }
  function dropDraft(key) { store(key, null); files(key, []).catch(function () {}); }
  function part(c) { return win.querySelector('.' + c); }
  function note(msg, bad) { var n = part('c-note'); n.hidden = !msg; n.textContent = msg || ''; n.className = 'uk-alert c-note' + (bad ? ' uk-alert-destructive' : ''); n.setAttribute('role', bad ? 'alert' : 'status'); if (bad) { n.scrollIntoView({ block: 'nearest' }); n.focus(); } }
  var CANNOT = 'This browser cannot keep all of this draft. Keep this page open until you send it.';
  function saveDraft() {
    clearTimeout(saver); saver = 0;
    if (!d) return;
    FIELDS.forEach(function (k) { d[k] = form.elements[k].value; });
    if (!store(d.key, JSON.stringify(Object.assign({}, d, { files: undefined, had: d.files.length })))) note(CANNOT, true);
  }
  function keepFiles() { saveDraft(); files(d.key, d.files).catch(function () { note(CANNOT, true); }); }
  function setAgain(on) { d.again = on; part('c-send').textContent = on ? 'Send again' : 'Send'; }
  function newId() { d.id = crypto.randomUUID(); }

  function openCompose(mode) { // 'new', or 'reply' or 'all' for the open message
    if (!win || win.classList.contains('uk-open') || sending || opening) return;
    var m = reading, r = mode === 'new' ? null : m && m.reply, key = 'inbox-draft:' + (r ? mode + ':' + m.id : 'new'), old = null;
    if (mode !== 'new' && !r) return;
    try { old = JSON.parse(store(key)); } catch (e) {} // no draft
    opening = true;
    (old && old.had ? files(key).catch(function () {}) : Promise.resolve()).then(function (kept) {
      opening = false;
      if (old && old.id) d = old;
      else {
        var mine = r ? r.from : state.to;
        d = { from: mine || store('inbox-from'), name: store('inbox-name'), to: r ? (mode === 'all' ? r.all : r.to) : '', cc: mode === 'all' ? r.cc : '', bcc: '', subject: r ? r.subject : '',
          text: r ? '\n\nOn ' + full(m) + ', ' + (m.name ? m.name + ' <' + m.addr + '>' : m.addr) + ' wrote:\n' + m.body.slice(0, 100000).replace(/^/gm, '> ') : '', reply: r ? m.id : '' };
        newId();
      }
      d.key = key; d.files = kept || [];
      FIELDS.forEach(function (k) { form.elements[k].value = d[k] || ''; });
      showCopies(!!(d.cc || d.bcc));
      win.querySelector('#c-title').textContent = r ? (mode === 'all' ? 'Reply all' : 'Reply') : 'New message';
      form.elements.from.placeholder = 'anything@' + (ibs.length ? ibs[0].to : 'yourdomain.com').split('@').pop();
      setAgain(!!d.again); drawFiles();
      note(!old ? '' : (d.again ? 'This mail may have been sent. Look in Sent, or in the log in Brevo, before you send it again.' : d.trying ? 'The page was left while this mail was being sent. Press Send to check: it will not go out twice.' : 'Your draft is back.') +
        (d.had > d.files.length ? ' Some files could not be kept: attach them again.' : ''));
      var t = form.elements[!d.from ? 'from' : r || d.to ? 'text' : 'to'];
      openModal(win, function () { if (t.name === 'text') { t.setSelectionRange(0, 0); t.scrollTop = 0; } return t; });
    });
  }
  function showCopies(on) { ['cc', 'bcc'].forEach(function (k) { form.elements[k].parentNode.hidden = !on; }); part('c-more').hidden = on; }
  function drawFiles() {
    part('c-files').innerHTML = d.files.map(function (f, i) {
      return '<li class="bg-muted rounded-md text-sm"><span class="att-name">' + esc(f.name) + '</span><span class="text-xs text-muted-foreground">' + (f.size < 1048576 ? Math.ceil(f.size / 1024) + ' KB' : (f.size / 1048576).toFixed(1) + ' MB') + '</span><button type="button" class="uk-btn uk-btn-ghost uk-btn-icon uk-btn-sm" value="' + i + '" aria-label="Remove ' + esc(f.name) + '"' + tip('Remove') + '>' + I.x + '</button></li>';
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
  function closeCompose() { clearTimeout(saver); saver = 0; d = null; UIkit.modal(win).hide(); }

  // The addresses under the From field: a Franken dropdown. Arrows move, Enter picks, Escape closes.
  var drop = null, picked = -1;
  function suggest(all) {
    var input = form.elements.from, v = input.value.trim().toLowerCase(), names = ibs.map(function (i) { return i.to; });
    var show = names.filter(function (n) { return (all && names.indexOf(v) >= 0) || n.indexOf(v) >= 0; });
    picked = -1; input.removeAttribute('aria-activedescendant');
    win.querySelector('#c-known').innerHTML = show.map(function (n, i) { return '<li id="c-opt-' + i + '" class="rounded-md" role="option" aria-selected="false"><a tabindex="-1">' + esc(n) + '</a></li>'; }).join('');
    if (!show.length) return closeDrop();
    drop.show(); input.setAttribute('aria-expanded', 'true');
  }
  function closeDrop() { drop.hide(false); form.elements.from.setAttribute('aria-expanded', 'false'); }
  function dropOpen() { return form.elements.from.getAttribute('aria-expanded') === 'true'; }
  function move(step) {
    var items = win.querySelectorAll('#c-known li');
    if (!items.length) return;
    picked = (picked + step + items.length) % items.length;
    items.forEach(function (li, i) { li.classList.toggle('bg-accent', i === picked); li.setAttribute('aria-selected', i === picked); });
    form.elements.from.setAttribute('aria-activedescendant', items[picked].id);
    items[picked].scrollIntoView({ block: 'nearest' });
  }
  function pick(li) { form.elements.from.value = li.textContent; closeDrop(); saveDraft(); }

  function submit() {
    if (sending || !d) return;
    d.trying = true; saveDraft(); note('');
    var mail = { id: d.id, reply: d.reply, again: !!d.again };
    FIELDS.forEach(function (k) { mail[k] = d[k]; });
    busy(true);
    Promise.all(d.files.map(readFile)).then(function (read) { mail.attachments = read; return api('/api/send', mail); }).then(function (r) {
      dropDraft(d.key); store('inbox-from', d.from.trim()); store('inbox-name', d.name.trim());
      busy(false); closeCompose();
      var said = '<p class="m-0">' + (r.already ? 'This mail was already sent before, so it was not sent a second time.' : 'Sent to ' + esc(mail.to) + '.') + ' <a href="/?sent=1&amp;id=' + esc(r.id) + '">Open it</a></p>';
      if (state.sent && !state.id) show(here(''), 'none');
      inlineAlert(app.classList.contains('is-open') ? readerPane : listPane, 'good', said);
    }).catch(function (e) {
      var j = e.data || {};
      d.trying = false; busy(false);
      if (j.changed) { newId(); setAgain(false); note(e.message + ' Press Send to send it as a new mail.', true); }
      else if (j.error) { setAgain(!!j.unsure); note(e.message, true); }
      else { setAgain(!!d.again); note('No answer from your inbox, so this mail may have been sent. Press ' + part('c-send').textContent + ' to check: it will not go out twice.', true); }
      saveDraft();
    });
  }

  if (win) {
    var from = form.elements.from, known = win.querySelector('#c-known');
    drop = UIkit.dropdown(win.querySelector('.c-drop'), { mode: 'manual', toggle: false, target: '!.cf-box', stretch: 'x', boundaryX: '!.cf-box', pos: 'bottom-left', animation: false, flip: false, shift: false });
    from.addEventListener('click', function () { suggest(true); });
    from.addEventListener('input', function () { suggest(false); });
    from.addEventListener('blur', closeDrop);
    from.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (!dropOpen()) suggest(true); move(e.key === 'ArrowDown' ? 1 : -1); }
      else if (e.key === 'Escape' && dropOpen()) { e.preventDefault(); e.stopPropagation(); closeDrop(); } // the window stays open
      else if (e.key === 'Enter' && dropOpen() && picked >= 0) { e.preventDefault(); e.stopPropagation(); pick(known.children[picked]); }
    });
    known.addEventListener('pointerdown', function (e) { e.preventDefault(); }); // the field keeps the focus
    known.addEventListener('mousedown', function (e) { e.preventDefault(); });
    known.addEventListener('click', function (e) { var li = e.target.closest('li'); if (li) pick(li); });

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
      note(''); d.files = d.files.concat(add); drawFiles(); keepFiles();
    });
    win.addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (!b || sending || !d) return;
      if (b.classList.contains('c-close')) UIkit.modal(win).hide();
      else if (b.classList.contains('c-more')) { showCopies(true); form.elements.cc.focus(); }
      else if (b.classList.contains('c-discard')) ask('Discard this draft?', 'The text and files are removed.', 'Discard', function () { dropDraft(d.key); closeCompose(); });
      else if (b.closest('.c-files')) { d.files.splice(+b.value, 1); drawFiles(); keepFiles(); part('c-attach').querySelector('input').focus(); }
    });
    win.addEventListener('beforehide', function (e) { if (e.target === win && sending) e.preventDefault(); }); // Escape while sending
    win.addEventListener('hidden', function (e) { if (e.target !== win || !d) return; if (saver) saveDraft(); d = null; closeDrop(); });
    window.addEventListener('pagehide', function () { if (saver) saveDraft(); });
    document.addEventListener('visibilitychange', function () { if (document.hidden && saver) saveDraft(); });
  }

  // Back and forward buttons: draw the view for the address bar.
  window.addEventListener('popstate', function () { show(location.href, 'none'); });
  show(location.href, 'none'); // the first view
})();
