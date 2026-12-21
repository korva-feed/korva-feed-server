/**
 * The admin screen: one page, no build step, served by the feed server itself.
 *
 * Ahmed is not going to run a moderation console. He reacts to a complaint, so
 * the page opens on the newest comments and every row carries its own one-tap
 * actions: delete the comment, or ban the number that wrote it. The reported
 * queue is the second tab, not the front door.
 *
 * Comment text is written into the page with textContent, never as markup: the
 * one thing this page must never do is run what a commenter typed.
 */
export const ADMIN_HTML = `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>KORVA · الإدارة</title>
<style>
  :root { --bg:#0B0E13; --card:#121722; --line:#1E2633; --text:#E8EDF5; --dim:#8B97A8; --lime:#B7FF3C; --red:#FF5C5C; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font-family: -apple-system, "Segoe UI", Tahoma, sans-serif; }
  header { position:sticky; top:0; background:rgba(11,14,19,.96); border-bottom:1px solid var(--line); padding:12px 16px; display:flex; gap:10px; align-items:center; flex-wrap:wrap; z-index:5; }
  h1 { font-size:15px; margin:0; letter-spacing:.5px; }
  h1 span { color:var(--lime); }
  .grow { flex:1; }
  input { background:#0F141D; border:1px solid var(--line); color:var(--text); border-radius:8px; padding:8px 10px; font-size:13px; font-family:inherit; }
  button { background:#1A2130; border:1px solid var(--line); color:var(--text); border-radius:8px; padding:7px 11px; font-size:12.5px; font-family:inherit; cursor:pointer; }
  button:hover { border-color:#33415A; }
  button.lime { background:var(--lime); color:#0B0E13; border-color:var(--lime); font-weight:700; }
  button.danger { background:transparent; border-color:#5A2630; color:var(--red); }
  button.warn { background:transparent; border-color:#4A4126; color:#FFC44D; }
  main { padding:14px 16px 60px; max-width:900px; margin:0 auto; }
  .tabs { display:flex; gap:8px; margin-bottom:14px; }
  .tabs button.on { background:#1E2633; border-color:#3A4A66; color:#fff; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:12px; margin-bottom:10px; }
  .top { display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin-bottom:6px; }
  .name { font-weight:700; font-size:13px; }
  .meta { color:var(--dim); font-size:11px; }
  .body { font-size:14px; line-height:1.6; white-space:pre-wrap; word-break:break-word; }
  .acts { display:flex; gap:8px; margin-top:10px; flex-wrap:wrap; }
  .pill { font-size:10.5px; padding:2px 7px; border-radius:99px; border:1px solid var(--line); color:var(--dim); }
  .pill.hidden { color:#FFC44D; border-color:#4A4126; }
  .pill.reports { color:var(--red); border-color:#5A2630; }
  .pill.mine { color:var(--lime); border-color:#3C4A26; }
  .empty { color:var(--dim); text-align:center; padding:40px 0; font-size:13px; }
  .note { color:var(--dim); font-size:11.5px; line-height:1.7; }
  #gate { max-width:380px; margin:80px auto; padding:0 16px; }
  #gate h2 { font-size:15px; margin:0 0 10px; }
  .toast { position:fixed; inset-inline:0; bottom:16px; margin:auto; width:max-content; max-width:90%; background:var(--lime); color:#0B0E13; padding:9px 16px; border-radius:99px; font-size:12.5px; font-weight:700; opacity:0; transition:opacity .2s; pointer-events:none; }
  .toast.on { opacity:1; }
  .tools { display:flex; gap:8px; flex-wrap:wrap; margin-bottom:16px; }
</style>
</head>
<body>
<div id="gate">
  <h2>دخول الإدارة</h2>
  <input id="token" type="password" placeholder="ADMIN_TOKEN" style="width:100%; margin-bottom:8px" />
  <button class="lime" id="enter" style="width:100%">دخول</button>
  <p class="note" style="margin-top:12px">التوكن هو قيمة ADMIN_TOKEN اللي متظبطة على السيرفر. بيتخزن في المتصفح ده بس.</p>
</div>

<div id="app" style="display:none">
  <header>
    <h1>KORVA <span>· الإدارة</span></h1>
    <div class="grow"></div>
    <button id="refresh">تحديث</button>
    <button id="out">خروج</button>
  </header>
  <main>
    <div class="tools">
      <input id="banphone" placeholder="رقم للحظر مثال 01012345678" style="flex:1; min-width:200px" />
      <button class="danger" id="banbtn">حظر الرقم</button>
      <input id="resetphone" placeholder="رقم لإعادة تعيين الباسورد" style="flex:1; min-width:200px" />
      <button id="resetbtn">باسورد مؤقت</button>
    </div>
    <div class="tabs">
      <button id="tabRecent" class="on">أحدث التعليقات</button>
      <button id="tabQueue">المبلغ عنها</button>
    </div>
    <div id="list"></div>
  </main>
  <div class="toast" id="toast"></div>
</div>

<script>
(function () {
  var token = localStorage.getItem('korvaAdminToken') || '';
  var tab = 'recent';
  var el = function (id) { return document.getElementById(id); };

  function toast(msg) {
    var t = el('toast');
    t.textContent = msg;
    t.classList.add('on');
    setTimeout(function () { t.classList.remove('on'); }, 2200);
  }

  function api(path, opts) {
    opts = opts || {};
    opts.headers = Object.assign({ 'x-admin-token': token }, opts.headers || {});
    return fetch(path, opts).then(function (r) {
      return r.json().then(function (body) {
        if (!r.ok) throw new Error(body && body.error ? body.error : ('HTTP ' + r.status));
        return body;
      });
    });
  }

  function when(ms) {
    var d = new Date(ms);
    var diff = Math.round((Date.now() - ms) / 60000);
    var hh = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
    return hh + ' · ' + (diff < 1 ? 'الآن' : diff < 60 ? ('من ' + diff + ' دقيقة') : ('من ' + Math.round(diff / 60) + ' ساعة'));
  }

  function row(c) {
    var card = document.createElement('div');
    card.className = 'card';

    var top = document.createElement('div');
    top.className = 'top';
    var name = document.createElement('div');
    name.className = 'name';
    name.textContent = c.name;
    top.appendChild(name);

    var meta = document.createElement('div');
    meta.className = 'meta';
    // Time, then the number, then the match. The event id is a debugging detail
    // and it wrapped the line on a phone, so it stays out of the card.
    meta.textContent = when(c.createdAt) + ' · ' + (c.phone || c.phoneMasked) + ' · ' + c.matchId;
    // A phone number is Latin digits inside an Arabic line: isolate it so the
    // page does not reorder it into something unreadable.
    meta.style.unicodeBidi = 'isolate';
    meta.dir = 'auto';
    top.appendChild(meta);

    if (c.status === 'hidden') {
      var p = document.createElement('span');
      p.className = 'pill hidden';
      p.textContent = 'مخفي';
      top.appendChild(p);
    }
    if (c.reports > 0) {
      var r = document.createElement('span');
      r.className = 'pill reports';
      r.textContent = c.reports + ' تبليغ';
      top.appendChild(r);
    }
    if (c.authorStatus && c.authorStatus !== 'active') {
      var s = document.createElement('span');
      s.className = 'pill';
      s.textContent = c.authorStatus === 'banned' ? 'الرقم محظور' : 'الرقم موقوف';
      top.appendChild(s);
    }
    card.appendChild(top);

    var body = document.createElement('div');
    body.className = 'body';
    body.textContent = c.body;
    card.appendChild(body);

    if (c.event) {
      var ev = document.createElement('div');
      ev.className = 'meta';
      ev.textContent = 'دقيقة ' + (c.event.minute == null ? '—' : c.event.minute) + ' · ' + (c.event.type || '') + (c.event.player ? (' · ' + c.event.player) : '');
      ev.style.unicodeBidi = 'isolate';
      card.appendChild(ev);
    }

    var acts = document.createElement('div');
    acts.className = 'acts';

    var del = document.createElement('button');
    del.className = 'danger';
    del.textContent = 'حذف';
    del.onclick = function () { act('/api/admin/comment/' + c.id + '/delete', 'اتحذف'); };
    acts.appendChild(del);

    var ban = document.createElement('button');
    ban.className = 'danger';
    ban.textContent = 'حظر الرقم';
    ban.onclick = function () {
      if (!confirm('حظر الرقم ' + c.phoneMasked + ' وإخفاء التعليق؟')) return;
      act('/api/admin/comment/' + c.id + '/ban', 'الرقم اتحظر');
    };
    acts.appendChild(ban);

    if (c.status === 'hidden') {
      var show = document.createElement('button');
      show.className = 'warn';
      show.textContent = 'إرجاع';
      show.onclick = function () { act('/api/admin/comment/' + c.id + '/show', 'رجع'); };
      acts.appendChild(show);
    } else {
      var hide = document.createElement('button');
      hide.className = 'warn';
      hide.textContent = 'إخفاء';
      hide.onclick = function () { act('/api/admin/comment/' + c.id + '/hide', 'اتخفي'); };
      acts.appendChild(hide);
    }
    card.appendChild(acts);
    return card;
  }

  function act(path, msg) {
    api(path, { method: 'POST' }).then(function () { toast(msg); load(); }).catch(function (e) { toast(e.message); });
  }

  function load() {
    var list = el('list');
    list.textContent = '';
    var path = tab === 'recent' ? '/api/admin/recent?limit=50' : '/api/admin/queue?limit=100';
    api(path).then(function (body) {
      if (!body.comments.length) {
        var e = document.createElement('div');
        e.className = 'empty';
        e.textContent = tab === 'recent' ? 'مفيش تعليقات لسه' : 'مفيش تعليقات مبلغ عنها';
        list.appendChild(e);
        return;
      }
      body.comments.forEach(function (c) { list.appendChild(row(c)); });
    }).catch(function (e) {
      var d = document.createElement('div');
      d.className = 'empty';
      d.textContent = e.message;
      list.appendChild(d);
    });
  }

  el('enter').onclick = function () {
    token = el('token').value.trim();
    localStorage.setItem('korvaAdminToken', token);
    api('/api/admin/recent?limit=1').then(function () {
      el('gate').style.display = 'none';
      el('app').style.display = 'block';
      load();
    }).catch(function (e) { toast(e.message); });
  };
  el('out').onclick = function () {
    localStorage.removeItem('korvaAdminToken');
    location.reload();
  };
  el('refresh').onclick = load;
  el('tabRecent').onclick = function () { tab = 'recent'; el('tabRecent').classList.add('on'); el('tabQueue').classList.remove('on'); load(); };
  el('tabQueue').onclick = function () { tab = 'queue'; el('tabQueue').classList.add('on'); el('tabRecent').classList.remove('on'); load(); };

  el('banbtn').onclick = function () {
    var phone = el('banphone').value.trim();
    if (!phone) return;
    api('/api/admin/account', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: phone, action: 'ban' }) })
      .then(function () { toast('الرقم اتحظر'); el('banphone').value = ''; load(); })
      .catch(function (e) { toast(e.message); });
  };
  el('resetbtn').onclick = function () {
    var phone = el('resetphone').value.trim();
    if (!phone) return;
    api('/api/admin/account', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: phone, action: 'reset-password' }) })
      .then(function (b) { toast('الباسورد المؤقت: ' + b.temporaryPassword); el('resetphone').value = ''; })
      .catch(function (e) { toast(e.message); });
  };

  if (token) {
    api('/api/admin/recent?limit=1').then(function () {
      el('gate').style.display = 'none';
      el('app').style.display = 'block';
      load();
      setInterval(load, 20000);
    }).catch(function () { el('gate').style.display = 'block'; });
  }
})();
</script>
</body>
</html>`;
