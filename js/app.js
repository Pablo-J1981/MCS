/* =========================================================
 * app.js - 오늘의 운전수 메인 로직
 *  - 로그인(이름 + 4자리 PIN), 바통 터치 추첨, 면제권, 불참, 휴무
 *  - 주간 배차표 / 이미지 공유, 명예의 전당
 * ========================================================= */
(function () {
  'use strict';
  const C = window.Core, G = window.Games;
  const { $, esc, api, sound, sleep } = C;

  const PALETTE = ['#ff6b6b', '#ffa94d', '#40c057', '#339af0', '#845ef7', '#f06595', '#20c997', '#fab005', '#5c7cfa', '#e64980', '#15aabf', '#94d82d'];
  const EXEMPT_PER_MONTH = 1;

  const S = {
    allDrivers: [], drivers: [], drawMap: {}, draws: [], absences: [], settings: {}, settingRows: {},
    me: null, tab: 'today', weekMon: null, hofScope: 'month', stageToken: 0, stageOpen: false, sig: '',
    absSlot: 'ALL', imgUrl: null,
  };

  /* ================= 데이터 ================= */
  async function loadAll() {
    const [d, dr, ab, st] = await Promise.all([api.list('drivers'), api.list('draws'), api.list('absences'), api.list('settings')]);
    // 같은 이름이 중복 등록된 경우(동시 접속 초기화 등) 먼저 생성된 것만 사용
    const byName = {};
    d.slice().sort((a, b) => (a.created_at || 0) - (b.created_at || 0)).forEach((x) => { if (!byName[x.name]) byName[x.name] = x; });
    S.allDrivers = Object.values(byName).sort((a, b) => (a.sort || 0) - (b.sort || 0) || (a.created_at || 0) - (b.created_at || 0));
    S.drivers = S.allDrivers.filter((x) => x.active !== false);
    const map = {};
    dr.forEach((x) => {
      try { x._rounds = JSON.parse(x.rounds || '[]'); } catch (e) { x._rounds = []; }
      const k = x.slot_key;
      if (!k) return;
      if (!map[k] || (x.created_at || 0) < (map[k].created_at || 0)) map[k] = x; // 동시 추첨 시 먼저 저장된 것 우선
    });
    S.drawMap = map;
    S.draws = Object.values(map).sort((a, b) => (a.slot_key < b.slot_key ? -1 : 1));
    S.absences = ab.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    S.settings = {}; S.settingRows = {};
    st.forEach((x) => { S.settings[x.key] = x.value; S.settingRows[x.key] = x; });
    const sig = JSON.stringify([
      S.draws.map((x) => x.slot_key + x.status + x.winner + x._rounds.length),
      S.absences.map((x) => x.id), S.settings, S.allDrivers.map((x) => x.name + x.active + (x.pin_hash ? 1 : 0)),
    ]);
    const changed = sig !== S.sig; S.sig = sig; return changed;
  }

  async function setSetting(key, value) {
    const row = S.settingRows[key];
    if (row) await api.patch('settings', row.id, { value });
    else await api.create('settings', { key, value });
  }

  /* ================= 계산 헬퍼 ================= */
  const colorOf = (name) => { const i = S.allDrivers.findIndex((d) => d.name === name); return PALETTE[(i < 0 ? 0 : i) % PALETTE.length]; };
  const isAdmin = () => !!(S.me && S.settings.admin === S.me.name);
  const today = () => C.today();
  const canDrawDate = (date) => C.mondayOf(date) <= C.mondayOf(today());

  function isAbsent(name, date, slot) {
    return S.absences.some((a) => a.name === name && a.date === date && (a.slot === 'ALL' || !slot || a.slot === slot));
  }
  function absentList(date, slot) { return S.drivers.filter((d) => isAbsent(d.name, date, slot)).map((d) => d.name); }
  function participantsFor(k) { const { date, slot } = C.splitKey(k); return S.drivers.filter((d) => !isAbsent(d.name, date, slot)).map((d) => d.name); }

  function startKey() {
    const cands = [];
    if (S.settings.start_key) cands.push(S.settings.start_key);
    if (S.draws.length) cands.push(S.draws[0].slot_key);
    if (!cands.length) cands.push(C.firstKeyOnOrAfter(today()));
    return cands.sort()[0];
  }
  function nextPending() { let k = startKey(); let g = 0; while (k && S.drawMap[k] && g++ < 2000) k = C.nextKey(k); return k; }
  function lastDoneBefore(k) { for (let i = S.draws.length - 1; i >= 0; i--) { const d = S.draws[i]; if (d.status === 'done' && d.slot_key < k) return d; } return null; }
  function latestDone() { for (let i = S.draws.length - 1; i >= 0; i--) if (S.draws[i].status === 'done') return S.draws[i]; return null; }
  function hostFor(k) { const p = lastDoneBefore(k); return p ? p.winner : null; }
  function hasRecordAfter(k, onlyDone) { return S.draws.some((d) => d.slot_key > k && (!onlyDone || d.status === 'done')); }

  function hostInfo(k) {
    const host = hostFor(k);
    const me = S.me && S.me.name;
    const hostGone = host && !S.drivers.some((d) => d.name === host); // 명단에서 제외된 진행자
    const hostAbsent = host && (hostGone || isAbsent(host, today()));
    if (host && host === me) return { ok: true, host, mode: 'self' };
    if (isAdmin()) return { ok: true, host, mode: 'admin', hostAbsent };
    if (!S.settings.admin && (!host || hostAbsent)) return { ok: true, host, mode: 'anyone', hostAbsent };
    return { ok: false, host: host || S.settings.admin, hostAbsent };
  }

  function exemptUsed(name, month) {
    let n = 0;
    S.draws.forEach((d) => { if (C.monthOf(d.date || '') === month) d._rounds.forEach((r) => { if (r.exempted === name) n++; }); });
    return n;
  }
  function exemptLeft(name, month) { return Math.max(0, EXEMPT_PER_MONTH - exemptUsed(name, month || C.monthOf(today()))); }
  function exemptCheck(d, name) {
    if (!d || d.status !== 'done' || !name) return { ok: false };
    if (d.winner !== name) return { ok: false, why: '본인 당첨 회차만 가능합니다' };
    if (hasRecordAfter(d.slot_key, true)) return { ok: false, why: '다음 회차 추첨이 이미 진행되어 사용할 수 없습니다' };
    if (d.date < today()) return { ok: false, why: '지난 회차에는 사용할 수 없습니다' };
    if (exemptLeft(name, C.monthOf(d.date)) <= 0) return { ok: false, why: '이번 달 면제권을 이미 사용했습니다' };
    const ex = d._rounds.filter((r) => r.exempted).map((r) => r.exempted).concat([name]);
    const remain = (d._rounds[0] ? d._rounds[0].participants : []).filter((p) => !ex.includes(p));
    if (!remain.length) return { ok: false, why: '남은 후보가 없어 사용할 수 없습니다' };
    return { ok: true, remain };
  }

  /* 본 결과 기록 (새 결과 알림용) */
  const seenGet = () => { try { return JSON.parse(localStorage.getItem('dl_seen') || '{}'); } catch (e) { return {}; } };
  function markSeen(k, n) { const s = seenGet(); s[k] = n; localStorage.setItem('dl_seen', JSON.stringify(s)); }
  function unseenDraws() {
    const s = seenGet(); const lim = C.addDays(today(), -4);
    return S.draws.filter((d) => d.status === 'done' && d.date >= lim && (s[d.slot_key] || 0) < d._rounds.length);
  }
  const ackGet = () => { try { return JSON.parse(localStorage.getItem('dl_ack') || '{}'); } catch (e) { return {}; } };
  function ack(k, n) { const a = ackGet(); a[k] = n; localStorage.setItem('dl_ack', JSON.stringify(a)); }

  /* ================= UI 공통 ================= */
  function toast(msg, ms = 2400) {
    const t = $('#toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), ms);
  }
  function openModal(html) { const m = $('#modal'); m.innerHTML = '<div class="modal-box">' + html + '</div>'; m.classList.remove('hidden'); return m; }
  function closeModal() { const m = $('#modal'); m.classList.add('hidden'); m.innerHTML = ''; if (S.imgUrl) { URL.revokeObjectURL(S.imgUrl); S.imgUrl = null; } }
  function confirmBox(title, msg, okLabel = '확인', okClass = '') {
    return new Promise((resolve) => {
      openModal('<h3>' + title + '</h3><div class="sub">' + msg + '</div><div class="btn-row"><button class="btn gray" id="cfNo">취소</button><button class="btn ' + okClass + '" id="cfOk">' + okLabel + '</button></div>');
      $('#cfNo').onclick = () => { closeModal(); resolve(false); };
      $('#cfOk').onclick = () => { closeModal(); resolve(true); };
    });
  }
  function pinPrompt(title, sub) {
    return new Promise((resolve) => {
      let v = '';
      openModal('<button class="modal-close" id="pnX">✕</button><h3>' + title + '</h3><div class="sub">' + (sub || '') + '</div>' +
        '<div class="pin-dots" id="pnDots"><i></i><i></i><i></i><i></i></div><div class="pin-err" id="pnErr"></div>' +
        '<div class="pin-pad">' + [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => '<button data-n="' + n + '">' + n + '</button>').join('') +
        '<button data-n="c">⌫</button><button data-n="0">0</button><button data-n="x" style="font-size:15px">지우기</button></div>');
      const dots = () => $('#pnDots').querySelectorAll('i').forEach((el, i) => el.classList.toggle('on', i < v.length));
      $('#pnX').onclick = () => { closeModal(); resolve(null); };
      $('#modal').querySelectorAll('.pin-pad button').forEach((b) => {
        b.onclick = () => {
          const n = b.dataset.n;
          if (n === 'c') v = v.slice(0, -1); else if (n === 'x') v = ''; else if (v.length < 4) v += n;
          dots(); sound.tick();
          if (v.length === 4) setTimeout(() => { closeModal(); resolve(v); }, 150);
        };
      });
    });
  }
  async function pinError(title, sub, msg) {
    const p = pinPrompt(title, sub);
    const e = $('#pnErr'); if (e) e.textContent = msg; const d = $('#pnDots'); if (d) d.classList.add('shake');
    return p;
  }

  function slotLabelHtml(k) { const { slot } = C.splitKey(k); return C.SLOT_ICON[slot] + ' ' + C.slotTitle(k); }
  function gameOf(r) { return G[r.game] || G.race; }

  /* ================= 로그인 ================= */
  function getStoredMe() { try { return JSON.parse(localStorage.getItem('dl_me') || 'null'); } catch (e) { return null; } }
  function verifyMe() {
    const m = getStoredMe(); if (!m) return null;
    const d = S.drivers.find((x) => x.id === m.id || x.name === m.name);
    if (!d || !d.pin_hash || d.pin_hash !== m.h) return null;
    return { id: d.id, name: d.name, h: d.pin_hash };
  }
  function logout() { localStorage.removeItem('dl_me'); S.me = null; render(); }

  function renderLogin() {
    document.body.classList.add('logged-out');
    $('#userChip').textContent = '';
    $('#view').innerHTML =
      '<div class="login-wrap"><div class="big-emoji">🚗</div><h1>오늘의 운전수는 누구?</h1>' +
      '<p class="muted">공용차량 출퇴근 운전수 추첨 게임<br>내 이름을 눌러 입장하세요</p>' +
      '<div class="name-grid">' + S.drivers.map((d) =>
        '<button class="name-btn" data-act="login" data-id="' + d.id + '">' + esc(d.name) + '<small>' + (d.pin_hash ? '🔒 PIN 입력' : '✨ 처음 입장') + '</small></button>').join('') +
      '</div><p class="small muted" style="margin-top:22px">처음 입장하면 4자리 PIN을 만들어요.<br>PIN은 다른 사람이 대신 누르는 장난을 막는 용도예요.</p></div>';
  }

  async function doLogin(id) {
    const d = S.drivers.find((x) => x.id === id); if (!d) return;
    if (!d.pin_hash) {
      const p1 = await pinPrompt('🔐 ' + esc(d.name) + '님, PIN 만들기', '앞으로 사용할 4자리 숫자를 입력하세요');
      if (!p1) return;
      const p2 = await pinPrompt('🔐 한 번 더 입력', '확인을 위해 같은 PIN을 다시 입력하세요');
      if (!p2) return;
      if (p1 !== p2) { toast('PIN이 일치하지 않아요. 다시 시도해 주세요'); return; }
      const h = await C.hashPin(d.name, p1);
      try {
        await loadAll();
        const fresh = S.drivers.find((x) => x.id === id);
        if (fresh && fresh.pin_hash) { toast('이미 PIN이 설정되어 있어요. PIN으로 로그인해 주세요'); renderLogin(); return; }
        await api.patch('drivers', id, { pin_hash: h });
      } catch (e) { toast('저장 실패: ' + e.message); return; }
      localStorage.setItem('dl_me', JSON.stringify({ id, name: d.name, h }));
      toast('환영합니다, ' + d.name + '님! 🎉');
    } else {
      let p = await pinPrompt('🔒 ' + esc(d.name) + '님 PIN 입력', '4자리 PIN을 입력하세요');
      for (let tries = 0; p && tries < 5; tries++) {
        const h = await C.hashPin(d.name, p);
        if (h === d.pin_hash) { localStorage.setItem('dl_me', JSON.stringify({ id, name: d.name, h })); toast('어서오세요, ' + d.name + '님 🚗'); break; }
        p = await pinError('🔒 ' + esc(d.name) + '님 PIN 입력', 'PIN을 잊었다면 관리자에게 초기화를 요청하세요', 'PIN이 틀렸어요');
      }
    }
    await boot(true);
  }

  /* ================= 렌더 ================= */
  function render() {
    if (!S.me) { renderLogin(); return; }
    document.body.classList.remove('logged-out');
    $('#userChip').innerHTML = '👤 ' + esc(S.me.name) + (isAdmin() ? ' ⭐' : '');
    document.querySelectorAll('.tabbar button').forEach((b) => b.classList.toggle('active', b.dataset.tab === S.tab));
    const v = $('#view');
    if (S.tab === 'today') v.innerHTML = viewToday();
    else if (S.tab === 'week') v.innerHTML = viewWeek();
    else if (S.tab === 'hof') v.innerHTML = viewHof();
    else v.innerHTML = viewManage();
  }

  /* ---------- 🎲 오늘 ---------- */
  function slotRowHtml(k, opts = {}) {
    const { slot } = C.splitKey(k);
    const d = S.drawMap[k];
    let who = '미정', tag = '<span class="status-tag">추첨 전</span>';
    if (d && d.status === 'done') { who = esc(d.winner); tag = '<span class="status-tag done">' + gameOf(d._rounds[0] || {}).emoji + ' 확정</span>'; }
    else if (d && d.status === 'holiday') { who = '휴무'; tag = '<span class="status-tag holiday">🎌 휴무</span>'; }
    else if (k === nextPending()) tag = '<span class="status-tag next">⏳ 다음 추첨</span>';
    return '<button class="slot-row" data-act="detail" data-k="' + k + '"><div class="slot-ico ' + slot + '">' + C.SLOT_ICON[slot] + '</div>' +
      '<div class="slot-meta"><div class="lbl">' + (opts.full ? C.slotTitle(k) : C.SLOT_LABEL[slot]) + ' 운전</div><div class="who">' + who + '</div></div>' + tag + '</button>';
  }

  function viewToday() {
    const t = today(), w = C.dow(t);
    const me = S.me.name;
    let html = '';

    // 히어로: 오늘의 운전수
    const tSlots = C.slotsOfDate(t);
    html += '<section class="hero"><div class="date">' + C.mdDow(t) + ' · ' + (w === 0 || w === 6 ? '주말' : '근무일') + '</div><div class="title">오늘의 운전수 🚗</div>';
    if (tSlots.length) html += '<div class="slot-list">' + tSlots.map((s) => slotRowHtml(C.key(t, s))).join('') + '</div>';
    else html += '<div class="hero-empty">주말엔 쉬어요 😴<br><span class="small">다음 근무일: ' + C.mdDow(C.nextWorkday(t)) + '</span></div>';
    html += '</section>';

    // 내가 당첨된 회차 → 면제권 결정
    const ld = latestDone();
    if (ld && ld.winner === me) {
      const chk = exemptCheck(ld, me);
      const a = ackGet();
      if (chk.ok && (a[ld.slot_key] || 0) < ld._rounds.length) {
        html += '<section class="card" style="border:2px solid var(--accent)"><h2>🚨 ' + esc(me) + '님 당첨!</h2>' +
          '<p style="margin:0 0 12px"><b>' + slotLabelHtml(ld.slot_key) + '</b> 운전에 당첨되었습니다.<br><span class="small muted">면제권(이번 달 ' + exemptLeft(me, C.monthOf(ld.date)) + '개 남음)을 쓰면 나를 빼고 즉시 재추첨해요.</span></p>' +
          '<div class="btn-row"><button class="btn gold" data-act="exempt" data-k="' + ld.slot_key + '">🛡️ 면제권 사용</button><button class="btn ghost" data-act="ack" data-k="' + ld.slot_key + '">👍 운전할게요</button></div>' +
          '<button class="btn gray block sm" style="margin-top:8px" data-act="replay" data-k="' + ld.slot_key + '">🎬 경기 다시보기</button></section>';
      }
    }

    // 새 결과
    const un = unseenDraws();
    if (un.length) {
      html += '<section class="card"><h2>🔔 새 추첨 결과 <small>' + un.length + '건</small></h2>' + un.map((d) =>
        '<div class="recent-item"><span style="font-size:26px">' + gameOf(d._rounds[0] || {}).emoji + '</span><div class="info"><b>' + esc(d.winner) + '</b> <span class="status-tag new">NEW</span><div>' + C.slotTitle(d.slot_key) + (d._rounds.length > 1 ? ' · 면제 ' + (d._rounds.length - 1) + '회' : '') + '</div></div>' +
        '<button class="btn sm" data-act="replay" data-k="' + d.slot_key + '">🎬 보기</button></div>').join('') + '</section>';
    }

    // 다음 추첨
    const nk = nextPending();
    if (nk) {
      const { date } = C.splitKey(nk);
      const hi = hostInfo(nk);
      const parts = participantsFor(nk);
      const abs = absentList(date, C.splitKey(nk).slot);
      const ready = canDrawDate(date);
      html += '<section class="card next-card">' +
        '<span class="tagline ' + (date < t ? 'late' : '') + '">' + (date < t ? '⚠️ 밀린 회차' : ready ? (date === t ? '🎯 지금 추첨 가능' : '📅 이번 주 미리 추첨') : '📆 다음 주 추첨 예정') + '</span>' +
        '<div class="next-when">' + slotLabelHtml(nk) + '</div>' +
        '<div class="host-line">🎤 진행자: <b>' + (hi.host ? esc(hi.host) : (S.settings.admin ? esc(S.settings.admin) + ' (관리자)' : '누구나 (첫 추첨)')) + '</b>' +
        (hi.host ? '<span class="small muted">· 직전 당첨자</span>' : '') + '</div>' +
        '<div class="small muted" style="margin-bottom:6px">후보 ' + parts.length + '명' + (abs.length ? ' · 불참 ' + abs.length + '명' : '') + '</div>' +
        '<div class="chips" style="margin-bottom:14px">' + S.drivers.map((d) => '<span class="chip ' + (abs.includes(d.name) ? 'off' : '') + (d.name === me ? ' me' : '') + '">' + esc(d.name) + '</span>').join('') + '</div>';
      if (!ready) {
        html += '<div class="lock-msg">⏰ ' + C.mdDow(C.mondayOf(date)) + '부터 추첨할 수 있어요</div>';
      } else if (hi.ok) {
        let note = '';
        if (hi.mode === 'admin' && hi.host) note = '<p class="small muted center" style="margin:8px 0 0">⭐ 관리자 권한으로 ' + esc(hi.host) + '님 대신 진행합니다' + (hi.hostAbsent ? ' (진행자 불참 중)' : '') + '</p>';
        html += '<button class="btn big block" data-act="openDraw" data-k="' + nk + '" ' + (parts.length ? '' : 'disabled') + '>🎲 추첨 시작!</button>' + note;
      } else {
        html += '<div class="lock-msg">🔒 바통 터치! <b>' + esc(hi.host) + '</b>님이 추첨 버튼을 누를 차례예요' +
          (hi.hostAbsent ? '<br>진행자가 불참 중이라 관리자가 대신 진행할 수 있어요' : '') + '</div>';
      }
      html += '</section>';
    }

    // 내 현황
    const wk = C.weekSlots(C.mondayOf(t));
    const myWeek = wk.filter((k) => S.drawMap[k] && S.drawMap[k].status === 'done' && S.drawMap[k].winner === me).length;
    const left = exemptLeft(me);
    html += '<section class="card"><h2>🙋 내 현황</h2><div class="ticket"><div class="shield">' + (left ? '🛡️' : '🫥') + '</div><div style="flex:1">' +
      '<div class="t-main">면제권 ' + left + ' / ' + EXEMPT_PER_MONTH + '</div><div class="small muted">' + (C.parse(t).getMonth() + 1) + '월 · 매월 1일 자동 충전</div></div>' +
      '<div class="center"><div style="font-size:22px;font-weight:900;color:var(--primary)">' + myWeek + '회</div><div class="small muted">이번 주 운전</div></div></div></section>';

    // 최근 결과
    const recent = S.draws.filter((d) => d.status === 'done').slice(-5).reverse();
    html += '<section class="card"><h2>🕘 최근 결과</h2>';
    if (!recent.length) html += '<div class="empty-state"><div class="e-emoji">🎲</div>아직 추첨 기록이 없어요.<br>첫 추첨을 시작해 보세요!</div>';
    else html += recent.map((d) => '<div class="recent-item"><span style="font-size:24px">' + gameOf(d._rounds[0] || {}).emoji + '</span><div class="info"><b>' + esc(d.winner) + '</b><div>' + C.slotTitle(d.slot_key) + ' · 진행 ' + esc(d.host || '-') + (d._rounds.length > 1 ? ' · 🛡️×' + (d._rounds.length - 1) : '') + '</div></div><button class="btn ghost sm" data-act="replay" data-k="' + d.slot_key + '">🎬</button></div>').join('');
    html += '</section>';
    return html;
  }

  /* ---------- 📅 주간 배차표 ---------- */
  function weekStats(mon) {
    const keys = C.weekSlots(mon);
    const filled = keys.filter((k) => S.drawMap[k]).length;
    return { keys, filled, total: keys.length, complete: filled === keys.length };
  }
  function viewWeek() {
    const mon = S.weekMon || C.mondayOf(today());
    const fri = C.addDays(mon, 4);
    const st = weekStats(mon);
    const nk = nextPending();
    const me = S.me.name;
    let html = '<div class="week-nav"><button class="icon-btn" data-act="weekNav" data-d="-7" aria-label="이전 주">◀</button>' +
      '<div class="wk"><b>' + C.md(mon) + ' ~ ' + C.md(fri) + '</b><small>' + (mon === C.mondayOf(today()) ? '이번 주' : '<a href="#" data-act="weekNav" data-d="0">이번 주로 ↩</a>') + '</small></div>' +
      '<button class="icon-btn" data-act="weekNav" data-d="7" aria-label="다음 주">▶</button></div>';
    html += '<section class="card"><div style="display:flex;justify-content:space-between;font-weight:800"><span>진행률</span><span>' + st.filled + ' / ' + st.total + '</span></div>' +
      '<div class="progress"><i style="width:' + (st.filled / st.total * 100) + '%"></i></div>' +
      '<div class="small muted">' + (st.complete ? '🎉 이번 주 배차가 모두 확정됐어요!' : '칸을 누르면 상세 정보를 볼 수 있어요') + '</div></section>';

    html += '<section class="card"><div class="week-grid"><div></div><div class="wg-head">🌅 출근</div><div class="wg-head">🌙 퇴근</div>';
    for (let i = 0; i < 5; i++) {
      const d = C.addDays(mon, i);
      html += '<div class="wg-day ' + (d === today() ? 'today' : '') + '">' + C.DOW[C.dow(d)] + '<small>' + C.md(d) + '</small></div>';
      ['AM', 'PM'].forEach((s) => {
        if (!C.validSlot(d, s)) { html += '<div class="wg-cell na">—</div>'; return; }
        const k = C.key(d, s), r = S.drawMap[k];
        const absN = absentList(d, s).length;
        if (r && r.status === 'done') {
          html += '<button class="wg-cell done ' + s + '" data-act="detail" data-k="' + k + '">' + (r.winner === me ? '<span class="me-dot">⭐</span>' : '') +
            '<span style="color:' + colorOf(r.winner) + '">●</span>' + esc(r.winner) + '<span class="mini">' + gameOf(r._rounds[0] || {}).emoji + (r._rounds.length > 1 ? ' 🛡️×' + (r._rounds.length - 1) : '') + '</span></button>';
        } else if (r && r.status === 'holiday') {
          html += '<button class="wg-cell holiday" data-act="detail" data-k="' + k + '">🎌 휴무</button>';
        } else {
          html += '<button class="wg-cell ' + (k === nk ? 'next' : 'pending') + '" data-act="detail" data-k="' + k + '">' + (k === nk ? '⏳ 다음' : '미정') + (absN ? '<span class="mini">🏖 불참 ' + absN + '</span>' : '') + '</button>';
        }
      });
    }
    html += '</div></section>';

    // 주간 집계
    const cnt = {}; S.drivers.forEach((d) => (cnt[d.name] = 0));
    st.keys.forEach((k) => { const r = S.drawMap[k]; if (r && r.status === 'done') cnt[r.winner] = (cnt[r.winner] || 0) + 1; });
    html += '<section class="card"><h2>🧮 이번 주 운전 횟수</h2><div class="chips">' + Object.keys(cnt).map((n) => '<span class="chip"><span style="color:' + colorOf(n) + '">●</span> ' + esc(n) + ' <b>' + cnt[n] + '</b></span>').join('') + '</div></section>';

    html += '<section class="card"><h2>📸 카톡 공유</h2>' +
      (st.complete ? '<p class="small muted" style="margin-top:0">배차표 이미지를 만들어 단톡방에 공유하세요.</p>' : '<p class="small muted" style="margin-top:0">' + st.total + '회 모두 확정되면 배차표 이미지를 만들 수 있어요. (남은 회차 ' + (st.total - st.filled) + ')</p>') +
      '<div class="btn-row"><button class="btn" data-act="makeImage" ' + (st.complete ? '' : 'disabled') + '>📸 배차표 이미지</button><button class="btn ghost" data-act="copyText">📋 텍스트 복사</button></div></section>';
    return html;
  }

  /* ---------- 🏆 명예의 전당 ---------- */
  function computeStats(scope) {
    const month = C.monthOf(today());
    const draws = S.draws.filter((d) => scope === 'all' || C.monthOf(d.date) === month);
    const names = S.drivers.map((d) => d.name);
    const st = {}; const blank = () => ({ total: 0, AM: 0, PM: 0, ex: 0, raceLose: 0, host: 0, rounds: 0 });
    names.forEach((n) => (st[n] = blank()));
    let streak = { n: 0, who: [] }, cur = null, curN = 0;
    draws.forEach((d) => {
      if (d.status !== 'done') return;
      const w = d.winner; if (!st[w]) st[w] = blank();
      st[w].total++; st[w][d.slot]++;
      if (d.host && st[d.host]) st[d.host].host++;
      d._rounds.forEach((r) => {
        if (r.exempted && st[r.exempted]) st[r.exempted].ex++;
        if (r.game === 'race' && st[r.loser]) st[r.loser].raceLose++;
        (r.participants || []).forEach((p) => { if (st[p]) st[p].rounds++; });
      });
      if (w === cur) curN++; else { cur = w; curN = 1; }
      if (curN > streak.n) streak = { n: curN, who: [w] }; else if (curN === streak.n && curN > 1 && !streak.who.includes(w)) streak.who.push(w);
    });
    return { st, names, streak, drawCount: draws.filter((d) => d.status === 'done').length };
  }
  function topBy(st, names, fn, dir = 1, filter) {
    let best = null, who = [];
    names.forEach((n) => { if (filter && !filter(n)) return; const v = fn(st[n]); if (best === null || v * dir > best * dir) { best = v; who = [n]; } else if (v === best) who.push(n); });
    return { v: best, who };
  }
  function viewHof() {
    const sc = S.hofScope;
    const { st, names, streak, drawCount } = computeStats(sc);
    let html = '<div class="seg" style="margin-bottom:14px"><button class="' + (sc === 'month' ? 'on' : '') + '" data-act="hofScope" data-s="month">📆 ' + (C.parse(today()).getMonth() + 1) + '월</button><button class="' + (sc === 'all' ? 'on' : '') + '" data-act="hofScope" data-s="all">🗂 전체 누적</button></div>';
    if (!drawCount) return html + '<section class="card"><div class="empty-state"><div class="e-emoji">🏆</div>아직 기록이 없어요.<br>추첨이 쌓이면 명예의 전당이 열립니다!</div></section>';

    const t = (emoji, name, r, val, cls = '') => '<div class="title-card ' + cls + '"><div class="t-emoji">' + emoji + '</div><div class="t-name">' + name + '</div><div class="t-who">' + (r.who.length && r.v > 0 ? r.who.map(esc).join(', ') : '-') + '</div><div class="t-val">' + (r.who.length && r.v > 0 ? val(r.v) : '아직 없음') + '</div></div>';
    const king = topBy(st, names, (s) => s.total);
    const lucky = topBy(st, names, (s) => s.total, -1);
    const iron = topBy(st, names, (s) => s.total, 1, (n) => st[n].ex === 0);
    const turtle = topBy(st, names, (s) => s.raceLose);
    const shield = topBy(st, names, (s) => s.ex);
    const mc = topBy(st, names, (s) => s.host);
    html += '<section class="card"><h2>🏆 명예의 전당 <small>확정 ' + drawCount + '회</small></h2><div class="title-grid">' +
      t('👑', '운전왕 · 최다 운전', king, (v) => v + '회 운전', 'king') +
      '<div class="title-card"><div class="t-emoji">🍀</div><div class="t-name">행운아 · 최소 운전</div><div class="t-who">' + lucky.who.map(esc).join(', ') + '</div><div class="t-val">' + lucky.v + '회 운전</div></div>' +
      t('🦾', '철인 · 면제 없이 최다', iron, (v) => v + '회 · 면제 0') +
      t('🐢', '경마 꼴찌왕', turtle, (v) => '꼴찌 ' + v + '회') +
      t('🛡️', '면제권 장인', shield, (v) => v + '회 사용') +
      t('🎤', '바통 MC · 최다 진행', mc, (v) => v + '회 진행') +
      '<div class="title-card"><div class="t-emoji">🔥</div><div class="t-name">연속 당첨 기록</div><div class="t-who">' + (streak.n > 1 ? streak.who.map(esc).join(', ') : '-') + '</div><div class="t-val">' + (streak.n > 1 ? streak.n + '연속' : '아직 없음') + '</div></div>' +
      '</div></section>';

    const sorted = names.slice().sort((a, b) => st[b].total - st[a].total);
    const max = Math.max(1, ...names.map((n) => st[n].total));
    let rank = 0, prev = null;
    html += '<section class="card"><h2>📊 운전 횟수 랭킹</h2>' + sorted.map((n, i) => {
      if (st[n].total !== prev) { rank = i + 1; prev = st[n].total; }
      return '<div class="bar-row"><div class="rk">' + (rank === 1 ? '🥇' : rank === 2 ? '🥈' : rank === 3 ? '🥉' : rank) + '</div><div class="nm">' + esc(n) + '</div><div class="bar-track"><div class="bar-fill" style="width:' + (st[n].total / max * 100) + '%;background:' + colorOf(n) + '"></div></div><div class="val">' + st[n].total + '회</div></div>';
    }).join('') + '</section>';

    const month = C.monthOf(today());
    html += '<section class="card"><h2>📋 상세 통계</h2><table class="stat-table"><thead><tr><th>이름</th><th>🌅출근</th><th>🌙퇴근</th><th>합계</th><th>당첨률</th><th>🛡️사용</th><th>이번달<br>면제권</th></tr></thead><tbody>' +
      names.map((n) => { const s = st[n]; return '<tr><td>' + esc(n) + '</td><td>' + s.AM + '</td><td>' + s.PM + '</td><td><b>' + s.total + '</b></td><td>' + (s.rounds ? Math.round(s.total / s.rounds * 100) + '%' : '-') + '</td><td>' + s.ex + '</td><td>' + (exemptLeft(n, month) ? '🛡️' : '—') + '</td></tr>'; }).join('') +
      '</tbody></table><p class="small muted" style="margin-bottom:0">당첨률 = 운전 횟수 ÷ 후보로 참가한 라운드 수</p></section>';
    return html;
  }

  /* ---------- ⚙️ 관리 ---------- */
  function viewManage() {
    const me = S.me.name, admin = isAdmin();
    const t = today();
    let html = '<section class="card"><h2>👤 내 정보</h2><div class="list-row"><div class="grow"><b>' + esc(me) + (admin ? ' <span class="admin-badge">관리자</span>' : '') + '</b><span>면제권 ' + exemptLeft(me) + '/' + EXEMPT_PER_MONTH + ' 남음 (이번 달)</span></div></div>' +
      '<div class="btn-row" style="margin-top:8px"><button class="btn ghost sm" data-act="changePin">🔑 PIN 변경</button><button class="btn ghost sm" data-act="sound">' + (sound.on ? '🔊 효과음 켜짐' : '🔇 효과음 꺼짐') + '</button><button class="btn gray sm" data-act="logout">로그아웃</button></div></section>';

    // 불참 등록
    const def = C.validSlot(t, 'AM') || C.validSlot(t, 'PM') ? t : C.nextWorkday(t);
    html += '<section class="card"><h2>🏖 불참 등록 <small>휴가 · 출장</small></h2>' +
      '<div class="field"><label>이름</label>' + (admin
        ? '<select id="absName">' + S.drivers.map((d) => '<option ' + (d.name === me ? 'selected' : '') + '>' + esc(d.name) + '</option>').join('') + '</select>'
        : '<input value="' + esc(me) + '" disabled>') + '</div>' +
      '<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px"><div class="field"><label>시작일</label><input type="date" id="absFrom" value="' + def + '"></div><div class="field"><label>종료일</label><input type="date" id="absTo" value="' + def + '"></div></div>' +
      '<div class="field"><label>구분</label><div class="seg">' + [['ALL', '종일'], ['AM', '🌅 출근만'], ['PM', '🌙 퇴근만']].map(([v, l]) => '<button class="' + (S.absSlot === v ? 'on' : '') + '" data-act="absSlot" data-v="' + v + '">' + l + '</button>').join('') + '</div></div>' +
      '<div class="field"><label>사유 (선택)</label><input id="absReason" placeholder="예: 휴가, 출장, 교육" maxlength="30"></div>' +
      '<button class="btn block" data-act="absAdd">불참 등록하기</button>';
    const upcoming = S.absences.filter((a) => a.date >= C.addDays(t, -7));
    html += '<div class="divider"></div><div class="small muted" style="font-weight:700;margin-bottom:4px">등록된 불참 (최근·예정)</div>';
    if (!upcoming.length) html += '<div class="small muted">등록된 불참이 없어요</div>';
    html += upcoming.map((a) => '<div class="list-row"><div class="grow"><b>' + esc(a.name) + ' · ' + C.mdDow(a.date) + '</b><span>' + ({ ALL: '종일', AM: '출근', PM: '퇴근' }[a.slot] || a.slot) + (a.reason ? ' · ' + esc(a.reason) : '') + '</span></div>' +
      ((admin || a.name === me) ? '<button class="btn danger sm" data-act="absDel" data-id="' + a.id + '">삭제</button>' : '') + '</div>').join('');
    html += '</section>';

    // 관리자
    html += '<section class="card"><h2>⭐ 관리자</h2>';
    if (!S.settings.admin) {
      html += '<p class="small muted" style="margin-top:0">아직 관리자가 없어요. 관리자는 첫 추첨 진행, 진행자 불참 시 대리 진행, 휴무 지정, 명단·PIN 관리를 할 수 있어요.</p><button class="btn gold block" data-act="claimAdmin">내가 관리자 할게요</button>';
    } else if (!admin) {
      html += '<p class="small muted" style="margin:0">현재 관리자: <b>' + esc(S.settings.admin) + '</b></p>';
    } else {
      const sk = startKey();
      html += '<div class="field"><label>추첨 시작일 (현재: ' + C.slotTitle(sk) + ')</label><div style="display:flex;gap:8px"><input type="date" id="startDate" value="' + C.splitKey(sk).date + '"><button class="btn sm" data-act="setStart">저장</button></div>' +
        '<div class="small muted" style="margin-top:4px">기록이 없을 때만 의미가 있어요. 첫 회차 이전 날짜로만 당길 수 있습니다.</div></div>' +
        '<div class="small muted" style="margin:6px 0 12px">🎌 공휴일 휴무 지정 / 결과 취소는 <b>배차표</b> 탭에서 해당 칸을 눌러 진행하세요.</div>' +
        '<div class="divider"></div><div class="small muted" style="font-weight:700">운전자 명단</div>' +
        S.allDrivers.map((d) => '<div class="list-row"><div class="grow"><b style="' + (d.active === false ? 'color:#aaa;text-decoration:line-through' : '') + '"><span style="color:' + colorOf(d.name) + '">●</span> ' + esc(d.name) + '</b><span>' + (d.active === false ? '비활성' : d.pin_hash ? 'PIN 설정됨' : 'PIN 미설정') + '</span></div>' +
          (d.pin_hash ? '<button class="btn gray sm" data-act="drvPin" data-id="' + d.id + '">PIN 초기화</button>' : '') +
          '<button class="btn ' + (d.active === false ? 'ghost' : 'danger') + ' sm" data-act="drvToggle" data-id="' + d.id + '">' + (d.active === false ? '복귀' : '제외') + '</button></div>').join('') +
        '<div style="display:flex;gap:8px;margin-top:10px"><input id="drvNew" placeholder="새 운전자 이름" maxlength="10" style="flex:1;padding:10px 12px;border:1.5px solid var(--line);border-radius:12px"><button class="btn sm" data-act="drvAdd">추가</button></div>' +
        '<div class="divider"></div><div class="field"><label>관리자 넘기기</label><div style="display:flex;gap:8px"><select id="adminTo">' + S.drivers.filter((d) => d.name !== me).map((d) => '<option>' + esc(d.name) + '</option>').join('') + '</select><button class="btn gray sm" data-act="adminTransfer">넘기기</button></div></div>';
    }
    html += '</section>';
    html += '<section class="card"><h2>📖 규칙 안내</h2><div class="small" style="line-height:1.7">' +
      '• 회차: 월 퇴근 / 화·수·목 출근+퇴근 / 금 출근 (주 8회)<br>' +
      '• 📅 추첨 범위: 이번 주(월~금) 내 회차는 날짜 전에도 미리 추첨할 수 있어요<br>' +
      '• 🎤 <b>바통 터치</b>: 직전 회차 당첨자가 다음 회차 추첨 버튼을 눌러요<br>' +
      '• 🎮 게임: 🏇 경마(꼴찌 당첨) · 🎡 룰렛 · 🃏 카드(🚗 카드 당첨)<br>' +
      '• 🛡️ 면제권: 1인 월 1회, 당첨 직후 본인이 사용하면 나를 빼고 즉시 재추첨 (다음 회차 추첨 전까지)<br>' +
      '• 🏖 불참 등록된 사람은 해당 회차 후보에서 자동 제외<br>' +
      '• 같은 날 출근·퇴근을 같은 사람이 맡을 수 있어요 (순수 운!)<br>' +
      '• 🎬 결과는 저장된 난수로 모든 휴대폰에서 똑같이 다시보기 돼요</div></section>';
    return html;
  }

  /* ================= 회차 상세 모달 ================= */
  function openDetail(k) {
    const r = S.drawMap[k];
    const { date, slot } = C.splitKey(k);
    const admin = isAdmin();
    const nk = nextPending();
    let html = '<button class="modal-close" data-act="closeModal">✕</button><h3>' + slotLabelHtml(k) + '</h3>';
    if (r && r.status === 'done') {
      html += '<div class="sub">진행: ' + esc(r.host || '-') + ' · ' + new Date(r.drawn_at || r.created_at).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) + '</div>' +
        '<div class="detail-winner"><div class="small muted">확정 운전수</div><div class="dw-name">🚗 ' + esc(r.winner) + '</div></div><div class="rounds">' +
        r._rounds.map((x, i) => '<div class="round-item ' + (x.exempted ? 'ex' : '') + '"><span class="ri-n">' + (i + 1) + 'R</span><span>' + gameOf(x).emoji + '</span><div style="flex:1"><b>' + esc(x.loser) + '</b> 당첨' + (x.exempted ? ' → 🛡️ 면제권 사용' : '') + '<div class="small muted">후보 ' + (x.participants || []).length + '명 · 진행 ' + esc(x.by || '-') + '</div></div></div>').join('') + '</div>' +
        '<button class="btn block" data-act="replay" data-k="' + k + '">🎬 경기 다시보기</button>';
      const chk = exemptCheck(r, S.me.name);
      if (chk.ok) html += '<button class="btn gold block" style="margin-top:8px" data-act="exempt" data-k="' + k + '">🛡️ 면제권 사용하고 재추첨</button>';
      if (admin && !hasRecordAfter(k, true)) html += '<button class="btn danger block sm" style="margin-top:8px" data-act="undoDraw" data-k="' + k + '">↩️ 이 결과 취소 (관리자)</button>';
    } else if (r && r.status === 'holiday') {
      html += '<div class="sub">공휴일/휴무로 지정된 회차예요. 추첨 없이 건너뜁니다.</div>';
      if (admin && !hasRecordAfter(k, true)) html += '<button class="btn danger block" data-act="undoDraw" data-k="' + k + '">휴무 해제</button>';
    } else {
      const parts = participantsFor(k), abs = absentList(date, slot);
      html += '<div class="sub">' + (k === nk ? '⏳ 다음 추첨 회차 · 진행자 ' + esc(hostFor(k) || S.settings.admin || '누구나') + (!canDrawDate(date) ? ' (' + C.mdDow(C.mondayOf(date)) + '부터 가능)' : '') : '아직 추첨 전이에요') + '</div>' +
        '<div class="small muted" style="margin-bottom:6px">후보 ' + parts.length + '명</div><div class="chips" style="margin-bottom:10px">' + parts.map((p) => '<span class="chip">' + esc(p) + '</span>').join('') + '</div>' +
        (abs.length ? '<div class="small muted" style="margin-bottom:6px">🏖 불참</div><div class="chips" style="margin-bottom:10px">' + abs.map((p) => '<span class="chip off">' + esc(p) + '</span>').join('') + '</div>' : '');
      if (admin && k >= nk) html += '<button class="btn danger block" data-act="holiday" data-k="' + k + '">🎌 휴무로 지정 (관리자)</button>';
      if (k === nk && canDrawDate(date) && hostInfo(k).ok) html += '<button class="btn block" style="margin-top:8px" data-act="openDraw" data-k="' + k + '"' + (parts.length ? '' : ' disabled') + '>🎲 추첨 시작</button>';
    }
    openModal(html);
  }

  /* ================= 게임 스테이지 ================= */
  function stageSet(title, sub) { $('#stageTitle').innerHTML = title; $('#stageSub').innerHTML = sub || ''; }
  function stageOpen() { S.stageOpen = true; S.stageToken++; $('#stage').classList.remove('hidden'); document.body.style.overflow = 'hidden'; return S.stageToken; }
  function closeStage() { S.stageOpen = false; S.stageToken++; $('#stage').classList.add('hidden'); $('#stageBody').innerHTML = ''; $('#stageFoot').innerHTML = ''; document.body.style.overflow = ''; render(); }

  async function openDraw(k) {
    closeModal();
    const { date, slot } = C.splitKey(k);
    if (!canDrawDate(date)) { toast(C.mdDow(C.mondayOf(date)) + '부터 추첨할 수 있어요'); return; }
    // 이전 회차 면제권 경고
    const prev = lastDoneBefore(k);
    if (prev && prev.winner === S.me.name && exemptCheck(prev, S.me.name).ok) {
      const go = await confirmBox('잠깐! 🛡️', C.slotTitle(prev.slot_key) + ' 당첨분에 아직 면제권을 쓸 수 있어요.<br>다음 회차 추첨을 시작하면 <b>이전 회차 면제권은 사용할 수 없게</b> 됩니다.', '그래도 추첨 시작');
      if (!go) return;
    }
    const hi = hostInfo(k);
    if (!hi.ok) { toast('진행자만 추첨할 수 있어요'); return; }
    stageOpen();
    const parts = participantsFor(k);
    const abs = absentList(date, slot);
    stageSet(slotLabelHtml(k), '🎤 진행: ' + esc(S.me.name));
    $('#stageBody').innerHTML = '<div class="round-banner"><div class="rb-main">어떤 게임으로 뽑을까요?</div><div class="rb-sub">후보 ' + parts.length + '명' + (abs.length ? ' · 불참 ' + abs.length + '명 제외' : '') + '</div></div>' +
      '<div class="chips" style="justify-content:center">' + S.drivers.map((d) => '<span class="chip ' + (abs.includes(d.name) ? 'off' : '') + '">' + esc(d.name) + '</span>').join('') + '</div>' +
      '<div class="game-pick">' + Object.values(G).map((g) => '<button class="game-btn" data-act="startGame" data-k="' + k + '" data-g="' + g.id + '"><span class="g-emoji">' + g.emoji + '</span><div><b>' + g.name + '</b><span>' + g.desc + '</span></div></button>').join('') +
      '<button class="game-btn" data-act="startGame" data-k="' + k + '" data-g="random"><span class="g-emoji">🎁</span><div><b>랜덤 게임</b><span>게임도 운에 맡긴다!</span></div></button></div>';
    $('#stageFoot').innerHTML = '';
  }

  async function startGame(k, gameId) {
    if (S.busy) return; S.busy = true;
    try {
      if (gameId === 'random') { const ids = Object.keys(G); gameId = ids[Math.floor(Math.random() * ids.length)]; }
      $('#stageBody').innerHTML = '<div class="loading"><div class="spinner"></div><p style="color:#fff">추첨 준비 중...</p></div>';
      await loadAll();
      const { date, slot } = C.splitKey(k);
      if (S.drawMap[k]) { toast('이미 다른 사람이 추첨을 완료했어요'); closeStage(); return; }
      if (nextPending() !== k || !canDrawDate(date) || !hostInfo(k).ok) { toast('지금은 이 회차를 추첨할 수 없어요'); closeStage(); return; }
      const parts = participantsFor(k);
      if (!parts.length) { toast('후보가 없어요'); closeStage(); return; }
      const seed = C.newSeed();
      const loser = parts.length === 1 ? parts[0] : G[gameId].compute(seed, parts);
      const round = { game: gameId, seed, participants: parts, loser, by: S.me.name, at: Date.now() };
      // 결과를 먼저 저장 → 새로고침으로 결과를 바꿀 수 없음
      await api.create('draws', { slot_key: k, week_key: C.mondayOf(date), date, slot, status: 'done', winner: loser, host: S.me.name, rounds: JSON.stringify([round]), drawn_at: Date.now() });
      await loadAll();
      const saved = S.drawMap[k];
      markSeen(k, saved._rounds.length);
      S.busy = false;
      await runSequence(k, 0);
    } catch (e) {
      toast('오류: ' + e.message); closeStage();
    } finally { S.busy = false; }
  }

  async function playRound(k, round, idx, total) {
    const g = gameOf(round);
    stageSet(slotLabelHtml(k), (total > 1 ? (idx + 1) + '라운드 · ' : '') + g.emoji + ' ' + g.name + ' · 진행 ' + esc(round.by || '-'));
    const body = $('#stageBody');
    body.innerHTML = (idx > 0 ? '<div class="round-banner"><div class="rb-main">🔁 재추첨 ' + idx + '</div><div class="rb-sub">면제: ' + esc(round._exList || '') + '</div></div>' : '') + '<div id="gameArea"></div>';
    $('#stageFoot').innerHTML = '<button class="btn ghost block sm" data-act="skip" data-k="' + k + '">⏭ 결과 바로 보기</button>';
    if ((round.participants || []).length <= 1) {
      $('#gameArea').innerHTML = '<div class="interlude"><div class="big">🙋</div>후보가 ' + esc(round.loser) + '님 한 명뿐이에요</div>';
      await sleep(1800); return round.loser;
    }
    return g.play($('#gameArea'), { seed: round.seed, participants: round.participants, colorOf });
  }

  async function runSequence(k, from) {
    const token = S.stageToken;
    const d = S.drawMap[k]; if (!d) return;
    const rounds = d._rounds;
    const exList = [];
    for (let i = 0; i < rounds.length; i++) {
      rounds[i]._exList = exList.join(', ');
      if (rounds[i].exempted) exList.push(rounds[i].exempted);
      if (i < from) continue;
      await playRound(k, rounds[i], i, rounds.length);
      if (token !== S.stageToken) return;
      if (rounds[i].exempted && i < rounds.length - 1) {
        sound.sad();
        $('#stageBody').innerHTML = '<div class="interlude"><div class="big">🛡️</div>' + esc(rounds[i].loser) + '님 <b>면제권</b> 사용!<br><span style="font-size:15px;opacity:.8">' + esc(rounds[i].loser) + '님을 빼고 재추첨합니다</span></div>';
        await sleep(2400);
        if (token !== S.stageToken) return;
      }
    }
    showResult(k);
  }

  function showResult(k) {
    S.stageToken++;
    const d = S.drawMap[k]; if (!d) { closeStage(); return; }
    markSeen(k, d._rounds.length);
    const me = S.me.name;
    const chk = exemptCheck(d, me);
    const last = d._rounds[d._rounds.length - 1] || {};
    const isMe = d.winner === me;
    stageSet(slotLabelHtml(k), '결과 발표');
    $('#stageBody').innerHTML = '<div class="result"><div class="r-emoji">' + (isMe ? '😱' : '🚗') + '</div><div class="r-label">' + C.slotTitle(k) + ' 운전수는</div>' +
      '<div class="r-name">' + esc(d.winner) + '</div><div class="r-desc">' + gameOf(last).emoji + ' ' + gameOf(last).name + (d._rounds.length > 1 ? ' · 면제 ' + (d._rounds.length - 1) + '회 후 확정' : '') + '</div>' +
      (isMe ? '<div class="r-note">' + (chk.ok ? '🛡️ 면제권 ' + exemptLeft(me, C.monthOf(d.date)) + '개 남음 · 쓰면 나를 빼고 즉시 재추첨!' : '이번엔 꼼짝없이 운전! 🫡' + (chk.why ? '<br><span class="small">' + chk.why + '</span>' : '')) + '</div>'
        : '<div class="r-note">🎤 다음 회차 추첨은 <b>' + esc(d.winner) + '</b>님이 진행합니다<br><span class="small">면제권 사용 여부는 ' + esc(d.winner) + '님이 직접 결정해요</span></div>') + '</div>';
    const nk = nextPending();
    const nextReady = nk && canDrawDate(C.splitKey(nk).date) && hostInfo(nk).ok && participantsFor(nk).length > 0;
    let foot = '';
    if (isMe && chk.ok) {
      foot += '<button class="btn gold block big" data-act="exempt" data-k="' + k + '">🛡️ 면제권 사용 → 재추첨</button>';
      if (nextReady) foot += '<button class="btn block" data-act="openDraw" data-k="' + nk + '">🎲 다음 회차 바로 추첨 (' + C.slotTitle(nk) + ')</button>';
      foot += '<button class="btn ghost block" data-act="ackClose" data-k="' + k + '">👍 운전할게요</button>';
    } else if (nextReady) {
      foot += '<button class="btn block big" data-act="openDraw" data-k="' + nk + '">🎲 다음 회차 바로 추첨 (' + C.slotTitle(nk) + ')</button>' +
        '<button class="btn ghost block" data-act="closeStage">확인</button>';
    } else {
      foot += '<button class="btn block" data-act="closeStage">확인</button>';
    }
    foot += '<button class="btn ghost block sm" data-act="replay" data-k="' + k + '">🎬 처음부터 다시보기</button>';
    $('#stageFoot').innerHTML = foot;
    if (isMe) sound.sad(); else sound.fanfare();
    if (window.confetti) confetti({ particleCount: 140, spread: 90, origin: { y: 0.55 }, zIndex: 200 });
  }

  async function replay(k) {
    closeModal();
    if (!S.drawMap[k]) return;
    if (!S.stageOpen) stageOpen(); else S.stageToken++;
    await runSequence(k, 0);
  }

  async function useExempt(k) {
    const d0 = S.drawMap[k];
    const chk0 = exemptCheck(d0, S.me.name);
    if (!chk0.ok) { toast(chk0.why || '면제권을 사용할 수 없어요'); return; }
    const ok = await confirmBox('🛡️ 면제권 사용', '<b>' + C.slotTitle(k) + '</b> 당첨을 면제하고, 나를 뺀 ' + chk0.remain.length + '명으로 <b>즉시 재추첨</b>합니다.<br>이번 달 면제권은 더 이상 없게 돼요. 사용할까요?', '사용하기', 'gold');
    if (!ok) return;
    if (S.busy) return; S.busy = true;
    try {
      await loadAll();
      const d = S.drawMap[k];
      const chk = exemptCheck(d, S.me.name);
      if (!chk.ok) { toast(chk.why || '면제권을 사용할 수 없어요'); return; }
      const rounds = d._rounds.map((r) => { const c = Object.assign({}, r); delete c._exList; return c; });
      const last = rounds[rounds.length - 1];
      last.exempted = S.me.name; last.exempted_at = Date.now();
      const seed = C.newSeed();
      const parts = chk.remain;
      const game = last.game || 'race';
      const loser = parts.length === 1 ? parts[0] : G[game].compute(seed, parts);
      rounds.push({ game, seed, participants: parts, loser, by: S.me.name, at: Date.now() });
      await api.patch('draws', d.id, { rounds: JSON.stringify(rounds), winner: loser });
      await loadAll();
      const nd = S.drawMap[k];
      ack(k, nd._rounds.length - 1);
      markSeen(k, nd._rounds.length);
      S.busy = false;
      if (!S.stageOpen) stageOpen(); else S.stageToken++;
      const token = S.stageToken;
      sound.sad();
      stageSet(slotLabelHtml(k), '🛡️ 면제권 사용');
      $('#stageFoot').innerHTML = '';
      $('#stageBody').innerHTML = '<div class="interlude"><div class="big">🛡️</div>' + esc(S.me.name) + '님 <b>면제권</b> 사용!<br><span style="font-size:15px;opacity:.8">남은 ' + parts.length + '명으로 즉시 재추첨합니다</span></div>';
      await sleep(2200);
      if (token !== S.stageToken) return;
      await runSequence(k, nd._rounds.length - 1);
    } catch (e) {
      toast('오류: ' + e.message);
    } finally { S.busy = false; }
  }

  /* ================= 관리 액션 ================= */
  async function markHoliday(k) {
    const ok = await confirmBox('🎌 휴무 지정', C.slotTitle(k) + ' 회차를 휴무로 지정할까요?<br>추첨 없이 건너뛰고, 바통은 다음 회차로 넘어갑니다.', '휴무 지정');
    if (!ok) return;
    try {
      await loadAll();
      if (S.drawMap[k]) { toast('이미 기록이 있는 회차예요'); render(); return; }
      const { date, slot } = C.splitKey(k);
      await api.create('draws', { slot_key: k, week_key: C.mondayOf(date), date, slot, status: 'holiday', winner: '', host: S.me.name, rounds: '[]', drawn_at: Date.now() });
      await loadAll(); render(); toast('휴무로 지정했어요 🎌');
    } catch (e) { toast('오류: ' + e.message); }
  }
  async function undoDraw(k) {
    const r = S.drawMap[k]; if (!r) return;
    const ok = await confirmBox('↩️ 취소', C.slotTitle(k) + (r.status === 'holiday' ? ' 휴무를 해제할까요?' : ' 추첨 결과(' + esc(r.winner) + ')를 취소할까요?<br>면제권 사용 기록도 함께 사라지고, 다시 추첨해야 합니다.'), '취소하기', 'danger');
    if (!ok) return;
    try {
      await loadAll();
      const all = await api.list('draws');
      for (const x of all.filter((x) => x.slot_key === k)) await api.remove('draws', x.id);
      await loadAll(); closeModal(); render(); toast('취소했어요');
    } catch (e) { toast('오류: ' + e.message); }
  }

  async function addAbsence() {
    const name = isAdmin() ? $('#absName').value : S.me.name;
    const from = $('#absFrom').value, to = $('#absTo').value || from;
    const reason = $('#absReason').value.trim();
    if (!from) { toast('날짜를 선택하세요'); return; }
    if (to < from) { toast('종료일이 시작일보다 빨라요'); return; }
    const days = []; for (let d = from, g = 0; d <= to && g < 62; d = C.addDays(d, 1), g++) { const w = C.dow(d); if (w >= 1 && w <= 5) days.push(d); }
    if (!days.length) { toast('평일이 포함되어 있지 않아요'); return; }
    const pending = days.filter((d) => !S.absences.some((a) => a.name === name && a.date === d && (a.slot === 'ALL' || a.slot === S.absSlot)));
    try {
      for (const d of pending) await api.create('absences', { name, date: d, slot: S.absSlot, reason });
      await loadAll(); render(); toast(name + ' · ' + pending.length + '일 불참 등록 완료 🏖');
    } catch (e) { toast('오류: ' + e.message); }
  }

  async function changePin() {
    const d = S.drivers.find((x) => x.name === S.me.name); if (!d) return;
    const cur = await pinPrompt('현재 PIN 확인', '지금 사용 중인 PIN을 입력하세요'); if (!cur) return;
    if ((await C.hashPin(d.name, cur)) !== d.pin_hash) { toast('현재 PIN이 틀렸어요'); return; }
    const p1 = await pinPrompt('새 PIN', '새 4자리 PIN을 입력하세요'); if (!p1) return;
    const p2 = await pinPrompt('새 PIN 확인', '한 번 더 입력하세요'); if (!p2) return;
    if (p1 !== p2) { toast('PIN이 일치하지 않아요'); return; }
    const h = await C.hashPin(d.name, p1);
    try { await api.patch('drivers', d.id, { pin_hash: h }); localStorage.setItem('dl_me', JSON.stringify({ id: d.id, name: d.name, h })); await boot(true); toast('PIN을 변경했어요 🔑'); }
    catch (e) { toast('오류: ' + e.message); }
  }

  /* ================= 배차표 이미지 / 텍스트 ================= */
  function weekText(mon) {
    const lines = ['🚗 공용차량 주간 배차표', C.md(mon) + ' ~ ' + C.md(C.addDays(mon, 4)), ''];
    for (let i = 0; i < 5; i++) {
      const d = C.addDays(mon, i);
      const parts = C.slotsOfDate(d).map((s) => { const r = S.drawMap[C.key(d, s)]; return C.SLOT_LABEL[s] + ' ' + (r ? (r.status === 'holiday' ? '휴무' : r.winner) : '미정'); });
      lines.push(C.mdDow(d) + '  ' + parts.join(' / '));
    }
    return lines.join('\n');
  }
  async function copyText() {
    const txt = weekText(S.weekMon || C.mondayOf(today()));
    try { await navigator.clipboard.writeText(txt); toast('배차표 텍스트를 복사했어요 📋'); }
    catch (e) { openModal('<button class="modal-close" data-act="closeModal">✕</button><h3>📋 텍스트</h3><div class="sub">길게 눌러 복사하세요</div><textarea style="width:100%;height:200px;border-radius:12px;border:1.5px solid var(--line);padding:10px;font-family:inherit">' + esc(txt) + '</textarea>'); }
  }

  function rr(ctx, x, y, w, h, r) { ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }

  async function makeImage() {
    const mon = S.weekMon || C.mondayOf(today());
    try { if (document.fonts) { await document.fonts.load('800 40px Pretendard'); await document.fonts.ready; } } catch (e) { /* ignore */ }
    const W = 1080, F = 'Pretendard, "Apple SD Gothic Neo", "Malgun Gothic", sans-serif';
    const cnt = {}; S.drivers.forEach((d) => (cnt[d.name] = 0));
    C.weekSlots(mon).forEach((k) => { const r = S.drawMap[k]; if (r && r.status === 'done') cnt[r.winner] = (cnt[r.winner] || 0) + 1; });
    const names = Object.keys(cnt);
    const chipRows = Math.ceil(names.length / 3);
    const H = 300 + 5 * 150 + 40 + 90 + chipRows * 92 + 120;
    const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d');
    // 배경
    const bg = ctx.createLinearGradient(0, 0, 0, H); bg.addColorStop(0, '#f3f1ff'); bg.addColorStop(1, '#ffffff');
    ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);
    const hd = ctx.createLinearGradient(0, 0, W, 260); hd.addColorStop(0, '#2a1f7a'); hd.addColorStop(0.6, '#5b4cf0'); hd.addColorStop(1, '#a46bff');
    ctx.fillStyle = hd; rr(ctx, 0, -40, W, 300, 48); ctx.fill();
    ctx.globalAlpha = 0.14; ctx.font = '220px ' + F; ctx.fillText('🚗', 790, 250); ctx.globalAlpha = 1;
    ctx.fillStyle = '#fff'; ctx.textBaseline = 'alphabetic';
    ctx.font = '700 34px ' + F; ctx.globalAlpha = 0.85; ctx.fillText('PROJECT CAR · 출퇴근 운전수', 70, 100); ctx.globalAlpha = 1;
    ctx.font = '900 76px ' + F; ctx.fillText('주간 배차표 🚗', 70, 190);
    const y0 = C.parse(mon).getFullYear();
    ctx.font = '700 36px ' + F; ctx.globalAlpha = 0.9; ctx.fillText(y0 + '. ' + C.md(mon) + ' (월) ~ ' + C.md(C.addDays(mon, 4)) + ' (금)', 70, 240); ctx.globalAlpha = 1;

    // 표
    const top = 300, colX = [60, 260, 670], colW = [180, 390, 390], rowH = 130, gap = 20;
    ctx.font = '800 32px ' + F; ctx.fillStyle = '#7a7696'; ctx.textAlign = 'center';
    ctx.fillText('🌅 출근', colX[1] + colW[1] / 2, top + 40); ctx.fillText('🌙 퇴근', colX[2] + colW[2] / 2, top + 40);
    for (let i = 0; i < 5; i++) {
      const d = C.addDays(mon, i), y = top + 70 + i * (rowH + gap);
      ctx.fillStyle = '#5b4cf0'; rr(ctx, colX[0], y, colW[0], rowH, 26); ctx.fill();
      ctx.fillStyle = '#fff'; ctx.font = '900 46px ' + F; ctx.fillText(C.DOW[C.dow(d)], colX[0] + colW[0] / 2, y + 62);
      ctx.font = '700 28px ' + F; ctx.globalAlpha = 0.85; ctx.fillText(C.md(d), colX[0] + colW[0] / 2, y + 102); ctx.globalAlpha = 1;
      ['AM', 'PM'].forEach((s, j) => {
        const x = colX[j + 1], w = colW[j + 1];
        if (!C.validSlot(d, s)) {
          ctx.fillStyle = '#ecebf3'; rr(ctx, x, y, w, rowH, 26); ctx.fill();
          ctx.fillStyle = '#b9b6c9'; ctx.font = '700 34px ' + F; ctx.fillText('—', x + w / 2, y + 78); return;
        }
        const r = S.drawMap[C.key(d, s)];
        if (r && r.status === 'holiday') {
          ctx.fillStyle = '#fff0f2'; rr(ctx, x, y, w, rowH, 26); ctx.fill();
          ctx.fillStyle = '#ff5d73'; ctx.font = '800 44px ' + F; ctx.fillText('🎌 휴무', x + w / 2, y + 82); return;
        }
        ctx.fillStyle = s === 'AM' ? '#fff5e6' : '#eaeeff'; rr(ctx, x, y, w, rowH, 26); ctx.fill();
        ctx.strokeStyle = s === 'AM' ? '#ffd8a0' : '#c8d2ff'; ctx.lineWidth = 3; rr(ctx, x, y, w, rowH, 26); ctx.stroke();
        const name = r ? r.winner : '미정';
        ctx.fillStyle = r ? colorOf(name) : '#ccc'; ctx.beginPath(); ctx.arc(x + 60, y + rowH / 2, 16, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#1f1b3a'; ctx.font = '900 54px ' + F; ctx.fillText(name, x + w / 2 + 16, y + 84);
      });
    }
    // 집계
    let sy = top + 70 + 5 * (rowH + gap) + 30;
    ctx.textAlign = 'left'; ctx.fillStyle = '#1f1b3a'; ctx.font = '900 40px ' + F; ctx.fillText('🧮 이번 주 운전 횟수', 60, sy + 40);
    sy += 70;
    names.forEach((n, i) => {
      const cx = 60 + (i % 3) * 330, cy = sy + Math.floor(i / 3) * 92;
      ctx.fillStyle = '#fff'; rr(ctx, cx, cy, 310, 76, 38); ctx.fill();
      ctx.strokeStyle = '#e7e4f7'; ctx.lineWidth = 2; rr(ctx, cx, cy, 310, 76, 38); ctx.stroke();
      ctx.fillStyle = colorOf(n); ctx.beginPath(); ctx.arc(cx + 40, cy + 38, 13, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#1f1b3a'; ctx.font = '800 34px ' + F; ctx.fillText(n, cx + 68, cy + 50);
      ctx.textAlign = 'right'; ctx.fillStyle = '#5b4cf0'; ctx.font = '900 38px ' + F; ctx.fillText(cnt[n] + '회', cx + 285, cy + 51); ctx.textAlign = 'left';
    });
    // 푸터
    ctx.textAlign = 'center'; ctx.fillStyle = '#9a96b4'; ctx.font = '600 26px ' + F;
    ctx.fillText('🎲 경마 · 룰렛 · 카드 뒤집기로 공정하게 추첨했어요 · 오늘의 운전수', W / 2, H - 50);

    const blob = await new Promise((res) => cv.toBlob(res, 'image/png'));
    if (!blob) { toast('이미지 생성 실패'); return; }
    if (S.imgUrl) URL.revokeObjectURL(S.imgUrl);
    S.imgUrl = URL.createObjectURL(blob);
    S.imgBlob = blob;
    S.imgName = '배차표_' + mon + '.png';
    const canShare = !!(navigator.canShare && navigator.canShare({ files: [new File([blob], S.imgName, { type: 'image/png' })] }));
    openModal('<button class="modal-close" data-act="closeModal">✕</button><h3>📸 주간 배차표</h3><div class="sub">' + (canShare ? '공유 버튼으로 카카오톡에 바로 보내세요' : '이미지를 저장하거나 길게 눌러 복사한 뒤 카톡에 붙여넣으세요') + '</div>' +
      '<img class="share-img" src="' + S.imgUrl + '" alt="주간 배차표 이미지">' +
      '<div class="btn-row">' + (canShare ? '<button class="btn" data-act="shareImg">📤 카톡으로 공유</button>' : '') + '<a class="btn ' + (canShare ? 'ghost' : '') + '" href="' + S.imgUrl + '" download="' + S.imgName + '" style="text-decoration:none">💾 이미지 저장</a></div>');
  }
  async function shareImg() {
    try {
      const file = new File([S.imgBlob], S.imgName, { type: 'image/png' });
      await navigator.share({ files: [file], title: '주간 배차표', text: weekText(S.weekMon || C.mondayOf(today())) });
    } catch (e) { if (e && e.name !== 'AbortError') toast('공유 실패: 이미지 저장 후 보내주세요'); }
  }

  /* ================= 이벤트 ================= */
  document.addEventListener('click', async (ev) => {
    const el = ev.target.closest('[data-act]');
    if (!el) { if (ev.target.id === 'modal') closeModal(); return; }
    const act = el.dataset.act, k = el.dataset.k;
    if (el.tagName === 'A' && act !== undefined && !el.hasAttribute('download')) ev.preventDefault();
    switch (act) {
      case 'tab': if (!S.me) return; S.tab = el.dataset.tab; render(); window.scrollTo(0, 0); break;
      case 'login': doLogin(el.dataset.id); break;
      case 'closeModal': closeModal(); break;
      case 'closeStage': closeStage(); break;
      case 'detail': openDetail(k); break;
      case 'openDraw': openDraw(k); break;
      case 'startGame': startGame(k, el.dataset.g); break;
      case 'skip': showResult(k); break;
      case 'replay': replay(k); break;
      case 'exempt': closeModal(); useExempt(k); break;
      case 'ack': { const d = S.drawMap[k]; if (d) ack(k, d._rounds.length); toast('운전 잘 부탁드려요! 🚗💨'); render(); break; }
      case 'ackClose': { const d = S.drawMap[k]; if (d) ack(k, d._rounds.length); toast('운전 잘 부탁드려요! 🚗💨'); closeStage(); break; }
      case 'holiday': closeModal(); markHoliday(k); break;
      case 'undoDraw': closeModal(); undoDraw(k); break;
      case 'weekNav': { const d = Number(el.dataset.d); S.weekMon = d === 0 ? C.mondayOf(today()) : C.addDays(S.weekMon || C.mondayOf(today()), d); render(); break; }
      case 'makeImage': makeImage(); break;
      case 'shareImg': shareImg(); break;
      case 'copyText': copyText(); break;
      case 'hofScope': S.hofScope = el.dataset.s; render(); break;
      case 'absSlot': S.absSlot = el.dataset.v; el.parentNode.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === el)); break;
      case 'absAdd': addAbsence(); break;
      case 'absDel': if (await confirmBox('불참 삭제', '이 불참 기록을 삭제할까요?', '삭제', 'danger')) { try { await api.remove('absences', el.dataset.id); await loadAll(); render(); toast('삭제했어요'); } catch (e) { toast('오류: ' + e.message); } } break;
      case 'logout': if (await confirmBox('로그아웃', '이 기기에서 로그아웃할까요?', '로그아웃')) logout(); break;
      case 'changePin': changePin(); break;
      case 'sound': sound.toggle(); render(); break;
      case 'claimAdmin':
        if (await confirmBox('⭐ 관리자 되기', S.me.name + '님이 관리자가 됩니다.', '확인', 'gold')) {
          try { await loadAll(); if (S.settings.admin) { toast('이미 관리자가 있어요: ' + S.settings.admin); render(); return; } await setSetting('admin', S.me.name); await loadAll(); render(); toast('관리자가 되었어요 ⭐'); } catch (e) { toast('오류: ' + e.message); }
        } break;
      case 'adminTransfer': {
        const to = $('#adminTo').value; if (!to) return;
        if (await confirmBox('관리자 넘기기', esc(to) + '님에게 관리자를 넘길까요?', '넘기기')) { try { await setSetting('admin', to); await loadAll(); render(); toast('관리자를 넘겼어요'); } catch (e) { toast('오류: ' + e.message); } }
        break;
      }
      case 'setStart': {
        const v = $('#startDate').value; if (!v) return;
        const sk = C.firstKeyOnOrAfter(v);
        if (S.draws.length && sk > S.draws[0].slot_key) { toast('이미 기록이 있어 이후 날짜로는 바꿀 수 없어요'); return; }
        try { await setSetting('start_key', sk); await loadAll(); render(); toast('시작 회차: ' + C.slotTitle(sk)); } catch (e) { toast('오류: ' + e.message); }
        break;
      }
      case 'drvAdd': {
        const n = $('#drvNew').value.trim(); if (!n) return;
        if (S.allDrivers.some((d) => d.name === n)) { toast('같은 이름이 있어요'); return; }
        try { await api.create('drivers', { name: n, pin_hash: '', active: true, sort: S.allDrivers.length + 1 }); await loadAll(); render(); toast(n + '님을 추가했어요'); } catch (e) { toast('오류: ' + e.message); }
        break;
      }
      case 'drvToggle': {
        const d = S.allDrivers.find((x) => x.id === el.dataset.id); if (!d) return;
        const off = d.active !== false;
        if (off && d.name === S.me.name) { toast('본인은 제외할 수 없어요'); return; }
        if (await confirmBox(off ? '명단 제외' : '명단 복귀', esc(d.name) + (off ? '님을 추첨 후보에서 제외할까요? (기록은 유지)' : '님을 다시 후보에 넣을까요?'), '확인')) {
          try { await api.patch('drivers', d.id, { active: !off }); await loadAll(); render(); } catch (e) { toast('오류: ' + e.message); }
        } break;
      }
      case 'drvPin': {
        const d = S.allDrivers.find((x) => x.id === el.dataset.id); if (!d) return;
        if (await confirmBox('PIN 초기화', esc(d.name) + '님의 PIN을 초기화할까요?<br>다음 접속 때 새 PIN을 만들게 됩니다.', '초기화', 'danger')) {
          try { await api.patch('drivers', d.id, { pin_hash: '' }); await loadAll(); if (d.name === S.me.name) logout(); else render(); toast('PIN을 초기화했어요'); } catch (e) { toast('오류: ' + e.message); }
        } break;
      }
    }
  });

  /* ================= 시작 / 동기화 ================= */
  const DEFAULT_DRIVERS = ['강지환', '황재박', '조병길', '유동찬', '김상운', '방성민'];
  async function seedIfEmpty() {
    // 배포 직후 빈 DB일 때만 기본 명단 등록 (기존 데이터가 있으면 아무것도 하지 않음)
    if (S.allDrivers.length) return;
    for (let i = 0; i < DEFAULT_DRIVERS.length; i++) {
      await api.create('drivers', { name: DEFAULT_DRIVERS[i], pin_hash: '', active: true, sort: i + 1 });
    }
    await loadAll();
  }

  async function boot(force) {
    try { await loadAll(); await seedIfEmpty(); }
    catch (e) { $('#view').innerHTML = '<div class="empty-state"><div class="e-emoji">⚠️</div>데이터를 불러오지 못했어요<br><span class="small">' + esc(e.message) + '</span><br><br><button class="btn" onclick="location.reload()">다시 시도</button></div>'; return; }
    S.me = verifyMe();
    if (!S.me && getStoredMe() && !force) toast('다시 로그인해 주세요');
    render();
  }

  async function poll() {
    if (document.hidden || S.stageOpen || !$('#modal').classList.contains('hidden') || S.busy) return;
    const active = document.activeElement;
    if (active && (active.tagName === 'INPUT' || active.tagName === 'SELECT' || active.tagName === 'TEXTAREA')) return;
    try {
      // Track existing draws before refresh so only newly observed results autoplay.
      const knownKeys = new Set(Object.keys(S.drawMap));
      const changed = await loadAll();
      if (S.me) { const m = verifyMe(); if (!m) { S.me = null; render(); return; } }
      const newDraw = S.draws.find((d) => d.status === 'done' && !knownKeys.has(d.slot_key));
      if (newDraw && !S.stageOpen) {
        stageOpen();
        await runSequence(newDraw.slot_key, 0);
      } else if (changed) render();
    } catch (e) { /* transient network errors are ignored */ }
  }`r`n  setInterval(poll, 20000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });

  boot();
})();


