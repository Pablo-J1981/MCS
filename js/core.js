/* =========================================================
 * core.js - 공통 유틸, 날짜/회차 계산, 난수, Table API
 * ========================================================= */
(function (global) {
  'use strict';

  /* ---------- DOM / 문자열 ---------- */
  const $ = (sel, root = document) => root.querySelector(sel);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /* ---------- 날짜 ---------- */
  const DOW = ['일', '월', '화', '수', '목', '금', '토'];
  const SLOT_LABEL = { AM: '출근', PM: '퇴근' };
  const SLOT_ICON = { AM: '🌅', PM: '🌙' };

  function pad(n) { return String(n).padStart(2, '0'); }
  function fmt(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function parse(s) { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); }
  function addDays(s, n) { const d = parse(s); d.setDate(d.getDate() + n); return fmt(d); }
  function dow(s) { return parse(s).getDay(); }

  // 테스트 페이지(test/*.html, window.TEST_QS 정의)에서만 ?date= 로 오늘 날짜 덮어쓰기 허용
  // → 실제 앱에서는 미래 회차를 미리 추첨하는 꼼수 불가
  const urlDate = global.TEST_QS !== undefined ? new URLSearchParams(location.search).get('date') : null;
  function today() { return /^\d{4}-\d{2}-\d{2}$/.test(urlDate || '') ? urlDate : fmt(new Date()); }

  function mondayOf(s) { const w = dow(s); return addDays(s, w === 0 ? -6 : 1 - w); }
  function monthOf(s) { return s.slice(0, 7); }
  function md(s) { const d = parse(s); return (d.getMonth() + 1) + '/' + d.getDate(); }
  function mdDow(s) { return md(s) + '(' + DOW[dow(s)] + ')'; }

  /* ---------- 회차(슬롯) ----------
   * 월: 퇴근만 / 화~목: 출근+퇴근 / 금: 출근만  → 주 8회
   * slot_key = 'YYYY-MM-DD_AM' | 'YYYY-MM-DD_PM' (문자열 비교 = 시간 순서)
   */
  function validSlot(date, slot) {
    const w = dow(date);
    if (w === 1) return slot === 'PM';
    if (w >= 2 && w <= 4) return true;
    if (w === 5) return slot === 'AM';
    return false;
  }
  function key(date, slot) { return date + '_' + slot; }
  function splitKey(k) { const [date, slot] = k.split('_'); return { date, slot }; }
  function slotsOfDate(date) { return ['AM', 'PM'].filter((s) => validSlot(date, s)); }
  function weekSlots(monday) {
    const out = [];
    for (let i = 0; i < 5; i++) {
      const d = addDays(monday, i);
      slotsOfDate(d).forEach((s) => out.push(key(d, s)));
    }
    return out;
  }
  function nextKey(k) {
    let { date, slot } = splitKey(k);
    for (let i = 0; i < 20; i++) {
      if (slot === 'AM') { slot = 'PM'; } else { slot = 'AM'; date = addDays(date, 1); }
      if (validSlot(date, slot)) return key(date, slot);
    }
    return null;
  }
  function firstKeyOnOrAfter(date) {
    for (let i = 0; i < 10; i++) {
      const d = addDays(date, i);
      const s = slotsOfDate(d);
      if (s.length) return key(d, s[0]);
    }
    return null;
  }
  function nextWorkday(date) {
    for (let i = 1; i < 10; i++) { const d = addDays(date, i); const w = dow(d); if (w >= 1 && w <= 5) return d; }
    return date;
  }
  function slotTitle(k) { const { date, slot } = splitKey(k); return mdDow(date) + ' ' + SLOT_LABEL[slot]; }

  /* ---------- 시드 난수 (다시보기 재현용) ---------- */
  function rng(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function newSeed() {
    if (global.crypto && crypto.getRandomValues) { const a = new Uint32Array(1); crypto.getRandomValues(a); return a[0] || 1; }
    return Math.floor(Math.random() * 4294967295) + 1;
  }
  function shuffle(arr, r) { const a = arr.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }

  /* ---------- PIN 해시 (장난 방지 수준) ---------- */
  async function hashPin(name, pin) {
    const text = 'driver-lotto::' + name + '::' + pin;
    try {
      if (global.crypto && crypto.subtle) {
        const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
        return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
      }
    } catch (e) { /* fallback */ }
    let h = 5381; for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) >>> 0;
    return 'djb2-' + h.toString(16);
  }

  /* ---------- Table API (Supabase REST) ---------- */
  function getSupabaseConfig() {
    const cfg = global.SUPABASE_CONFIG || {};
    const url = String(cfg.url || '').trim().replace(/\/+$/, '');
    const anonKey = String(cfg.anonKey || '').trim();
    if (!url || !anonKey || url === 'YOUR_SUPABASE_URL' || anonKey === 'YOUR_SUPABASE_ANON_KEY') {
      throw new Error('Supabase 설정이 필요합니다. js/supabase-config.js 파일에 url과 anonKey를 입력해 주세요.');
    }
    return { url, anonKey };
  }

  function normalizeRow(row) {
    if (!row || typeof row !== 'object') return row;
    if (typeof row.created_at === 'string') {
      const ts = Date.parse(row.created_at);
      if (!Number.isNaN(ts)) row.created_at = ts;
    }
    return row;
  }

  async function req(method, path, body, extraHeaders) {
    const { url, anonKey } = getSupabaseConfig();
    const headers = Object.assign({ apikey: anonKey }, extraHeaders || {});
    // 레거시 JWT anon 키(eyJ...)는 Authorization 헤더도 함께 전달, sb_publishable_... 키는 apikey만 전달
    if (anonKey.startsWith('eyJ')) headers.Authorization = 'Bearer ' + anonKey;
    const opt = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      opt.body = JSON.stringify(body);
    }
    const res = await fetch(url + '/rest/v1/' + path, opt);
    if (!res.ok) {
      let detail = '';
      try {
        const errTxt = await res.text();
        if (errTxt) {
          const parsed = JSON.parse(errTxt);
          detail = parsed.message || parsed.hint || errTxt;
        }
      } catch (e) { /* ignore */ }
      throw new Error(method + ' ' + path + ' 실패 (' + res.status + (detail ? ': ' + detail : '') + ')');
    }
    if (res.status === 204) return null;
    const txt = await res.text();
    return txt ? JSON.parse(txt) : null;
  }

  const api = {
    async list(table) {
      const limit = 500;
      let offset = 0, all = [];
      for (let page = 0; page < 20; page++) {
        const data = await req('GET', table + '?select=*&order=created_at.asc&limit=' + limit + '&offset=' + offset);
        const rows = Array.isArray(data) ? data.map(normalizeRow) : [];
        all = all.concat(rows.filter((x) => !x.deleted));
        if (rows.length < limit) break;
        offset += limit;
      }
      return all;
    },
    async create(table, data) {
      const rows = await req('POST', table, data, { Prefer: 'return=representation' });
      return Array.isArray(rows) ? normalizeRow(rows[0] || null) : normalizeRow(rows);
    },
    async patch(table, id, data) {
      const rows = await req('PATCH', table + '?id=eq.' + encodeURIComponent(id), data, { Prefer: 'return=representation' });
      return Array.isArray(rows) ? normalizeRow(rows[0] || null) : normalizeRow(rows);
    },
    async remove(table, id) {
      await req('DELETE', table + '?id=eq.' + encodeURIComponent(id));
      return null;
    },
  };

  /* ---------- 사운드 (WebAudio 짧은 효과음) ---------- */
  let actx = null;
  const sound = {
    on: localStorage.getItem('dl_sound') !== 'off',
    toggle() { this.on = !this.on; localStorage.setItem('dl_sound', this.on ? 'on' : 'off'); return this.on; },
    ctx() { if (!actx) { try { actx = new (global.AudioContext || global.webkitAudioContext)(); } catch (e) { actx = null; } } return actx; },
    beep(freq = 660, dur = 0.06, type = 'square', vol = 0.05) {
      if (!this.on) return; const c = this.ctx(); if (!c) return;
      if (c.state === 'suspended') c.resume();
      const o = c.createOscillator(), g = c.createGain();
      o.type = type; o.frequency.value = freq; g.gain.value = vol;
      o.connect(g); g.connect(c.destination);
      const t = c.currentTime; g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.start(t); o.stop(t + dur + 0.02);
    },
    tick() { this.beep(1200, 0.03, 'square', 0.03); },
    count() { this.beep(520, 0.15, 'sine', 0.12); },
    go() { this.beep(1040, 0.3, 'sine', 0.14); },
    fanfare() { [523, 659, 784, 1046].forEach((f, i) => setTimeout(() => this.beep(f, 0.22, 'triangle', 0.12), i * 120)); },
    sad() { [440, 370, 311].forEach((f, i) => setTimeout(() => this.beep(f, 0.25, 'sawtooth', 0.05), i * 180)); },
  };

  global.Core = {
    $, esc, sleep, DOW, SLOT_LABEL, SLOT_ICON,
    fmt, parse, addDays, dow, today, mondayOf, monthOf, md, mdDow,
    validSlot, key, splitKey, slotsOfDate, weekSlots, nextKey, firstKeyOnOrAfter, nextWorkday, slotTitle,
    rng, newSeed, shuffle, hashPin, api, sound,
  };
})(window);
