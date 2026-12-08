/* =========================================================
 * games.js - 경마 / 룰렛 / 카드 뒤집기
 * 모든 게임은 seed + 참가자 목록만으로 결과가 결정됩니다.
 * → 저장된 seed로 다른 휴대폰에서도 똑같이 "다시보기" 재생 가능
 * ========================================================= */
(function (global) {
  'use strict';
  const { esc, sleep, rng, shuffle, sound } = global.Core;

  /* ---------------- 🏇 경마 ---------------- */
  const STEP = 1 / 30; // 시뮬레이션 1스텝 = 1/30초
  function simulateRace(seed, participants) {
    const r = rng(seed);
    const n = participants.length;
    const base = participants.map(() => 0.092 + r() * 0.018);
    const v = base.slice();
    const target = base.slice();
    const pos = new Array(n).fill(0);
    const finishStep = new Array(n).fill(-1);
    const frames = [];
    let step = 0;
    while (finishStep.some((f) => f < 0) && step < 4000) {
      if (step % 15 === 0) {
        const minPos = Math.min(...pos.filter((p, i) => finishStep[i] < 0).concat([1]));
        for (let i = 0; i < n; i++) {
          let t = base[i] * (0.55 + r() * 0.9);
          const ev = r();
          if (ev < 0.07) t *= 1.75;        // 부스터!
          else if (ev < 0.11) t *= 0.3;    // 휘청
          if (pos[i] - minPos > 0.22) t *= 0.88; // 너무 앞서면 살짝 지침 (접전 연출)
          target[i] = t;
        }
      }
      for (let i = 0; i < n; i++) {
        if (finishStep[i] >= 0) continue;
        v[i] += (target[i] - v[i]) * 0.09;
        pos[i] += v[i] * STEP;
        if (pos[i] >= 1) { pos[i] = 1; finishStep[i] = step; }
      }
      frames.push(pos.slice());
      step++;
    }
    // 도착 순서 (같은 스텝이면 index 순)
    const order = participants.map((p, i) => i).sort((a, b) => finishStep[a] - finishStep[b] || a - b);
    return { frames, order, finishStep, loser: participants[order[order.length - 1]] };
  }

  async function playRace(el, { seed, participants, colorOf }) {
    const sim = simulateRace(seed, participants);
    el.innerHTML =
      '<div class="race">' +
      '<div class="race-board"><div>🥇 선두<b id="rcLead">-</b></div><div class="lastbox">🐢 꼴찌 (운전)<b id="rcLast">-</b></div></div>' +
      '<div class="track">' +
      participants.map((p, i) =>
        '<div class="lane" data-i="' + i + '"><div class="lane-name">' + esc(p) + '</div>' +
        '<div class="lane-run"><div class="horse"><span class="hz">🏇</span><i class="tag" style="background:' + colorOf(p) + '"></i></div></div></div>'
      ).join('') +
      '</div><p class="center small" style="opacity:.7;margin-top:10px">꼴찌로 들어온 사람이 운전합니다 🚗</p></div>';
    const lanes = Array.from(el.querySelectorAll('.lane'));
    const horses = lanes.map((l) => l.querySelector('.horse'));
    const runs = lanes.map((l) => l.querySelector('.lane-run'));
    const leadEl = el.querySelector('#rcLead'), lastEl = el.querySelector('#rcLast');
    const finishedShown = new Set();
    let rankCount = 0;

    await countdown(el);
    const total = sim.frames.length;
    const t0 = performance.now();
    let lastLead = -1;

    return new Promise((resolve) => {
      function frame(now) {
        const idx = Math.min(total - 1, Math.floor((now - t0) / (STEP * 1000)));
        const pos = sim.frames[idx];
        for (let i = 0; i < participants.length; i++) {
          const w = runs[i].clientWidth - 40;
          horses[i].style.transform = 'translateX(' + (pos[i] * w) + 'px)';
          if (sim.finishStep[i] <= idx && !finishedShown.has(i)) {
            finishedShown.add(i); rankCount++;
            horses[i].classList.add('stop');
            const b = document.createElement('span'); b.className = 'rank-badge'; b.textContent = rankCount + '등';
            lanes[i].appendChild(b);
            sound.tick();
          }
        }
        // 실시간 선두/꼴찌
        const running = participants.map((p, i) => i);
        const sorted = running.slice().sort((a, b) => {
          const fa = sim.finishStep[a] <= idx ? sim.finishStep[a] : 1e9;
          const fb = sim.finishStep[b] <= idx ? sim.finishStep[b] : 1e9;
          if (fa !== fb) return fa - fb;
          return pos[b] - pos[a];
        });
        if (sorted[0] !== lastLead) { lastLead = sorted[0]; if (idx > 5) sound.tick(); }
        leadEl.textContent = participants[sorted[0]];
        lastEl.textContent = participants[sorted[sorted.length - 1]];
        if (idx >= total - 1) {
          const li = sim.order[sim.order.length - 1];
          lanes[li].classList.add('loser');
          lastEl.textContent = sim.loser;
          setTimeout(() => resolve(sim.loser), 900);
          return;
        }
        requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
    });
  }

  /* ---------------- 🎡 룰렛 ---------------- */
  function computeRoulette(seed, participants) {
    const r = rng(seed);
    const n = participants.length;
    const k = Math.floor(r() * n);
    const seg = (Math.PI * 2) / n;
    const local = k * seg + seg * (0.12 + r() * 0.76); // 칸 안의 임의 위치
    const spins = 6 + Math.floor(r() * 3);
    return { k, seg, finalRot: Math.PI * 2 * spins - local, loser: participants[k] };
  }

  function drawWheel(cv, participants, colorOf, rot) {
    const ctx = cv.getContext('2d');
    const S = cv.width, R = S / 2;
    const n = participants.length, seg = (Math.PI * 2) / n;
    ctx.clearRect(0, 0, S, S);
    ctx.save(); ctx.translate(R, R);
    // 테두리
    ctx.beginPath(); ctx.arc(0, 0, R - 2, 0, Math.PI * 2); ctx.fillStyle = '#ffd25a'; ctx.fill();
    for (let i = 0; i < n; i++) {
      const a0 = rot + i * seg - Math.PI / 2, a1 = a0 + seg;
      ctx.beginPath(); ctx.moveTo(0, 0); ctx.arc(0, 0, R - 12, a0, a1); ctx.closePath();
      ctx.fillStyle = colorOf(participants[i]); ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,.8)'; ctx.lineWidth = S / 160; ctx.stroke();
      ctx.save(); ctx.rotate(a0 + seg / 2);
      ctx.fillStyle = '#fff'; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
      ctx.font = '800 ' + Math.round(S / (n > 6 ? 17 : 14)) + 'px Pretendard, sans-serif';
      ctx.shadowColor = 'rgba(0,0,0,.35)'; ctx.shadowBlur = 4;
      ctx.fillText(participants[i], R - 30, 0);
      ctx.restore();
    }
    // 전구
    for (let i = 0; i < 24; i++) {
      const a = (i / 24) * Math.PI * 2;
      ctx.beginPath(); ctx.arc(Math.cos(a) * (R - 6), Math.sin(a) * (R - 6), S / 110, 0, Math.PI * 2);
      ctx.fillStyle = i % 2 ? '#fff' : '#ff5d73'; ctx.fill();
    }
    ctx.restore();
  }

  async function playRoulette(el, { seed, participants, colorOf }) {
    const res = computeRoulette(seed, participants);
    el.innerHTML =
      '<div class="wheel-wrap"><div class="wheel-pointer">▼</div><canvas></canvas><div class="wheel-hub">🚗</div></div>' +
      '<div class="wheel-now" id="whNow">&nbsp;</div>' +
      '<p class="center small" style="opacity:.7">화살표가 멈춘 칸의 사람이 운전합니다 🚗</p>';
    const cv = el.querySelector('canvas');
    const px = Math.round(Math.min(340, el.clientWidth * 0.86) * (global.devicePixelRatio || 1));
    cv.width = cv.height = Math.max(300, px);
    const nowEl = el.querySelector('#whNow');
    drawWheel(cv, participants, colorOf, 0);
    await countdown(el);
    const dur = 6500, t0 = performance.now();
    let lastIdx = -1;
    const n = participants.length;
    return new Promise((resolve) => {
      function frame(now) {
        const t = Math.min(1, (now - t0) / dur);
        const e = 1 - Math.pow(1 - t, 4);
        const rot = res.finalRot * e;
        drawWheel(cv, participants, colorOf, rot);
        let local = (-rot) % (Math.PI * 2); if (local < 0) local += Math.PI * 2;
        const idx = Math.min(n - 1, Math.floor(local / res.seg));
        if (idx !== lastIdx) { lastIdx = idx; nowEl.textContent = participants[idx]; sound.tick(); }
        if (t < 1) requestAnimationFrame(frame);
        else { nowEl.textContent = '🎯 ' + res.loser; setTimeout(() => resolve(res.loser), 800); }
      }
      requestAnimationFrame(frame);
    });
  }

  /* ---------------- 🃏 카드 뒤집기 ---------------- */
  function computeCards(seed, participants) {
    const r = rng(seed);
    const n = participants.length;
    const order = shuffle(participants, r);
    const carIdx = Math.floor(r() * n);
    const remaining = participants.map((p, i) => i);
    const picks = [];
    let loser = null;
    for (let t = 0; t < n; t++) {
      const j = Math.floor(r() * remaining.length);
      const card = remaining.splice(j, 1)[0];
      picks.push({ who: order[t], card });
      if (card === carIdx) { loser = order[t]; break; }
    }
    return { order, carIdx, picks, loser };
  }

  async function playCards(el, { seed, participants }) {
    const res = computeCards(seed, participants);
    const n = participants.length;
    el.innerHTML =
      '<div class="card-turn" id="cdTurn"><b>카드를 섞는 중...</b><span>🚗 자동차 카드를 뽑은 사람이 운전!</span></div>' +
      '<div class="card-grid">' +
      Array.from({ length: n }, (_, i) =>
        '<div class="flip" data-i="' + i + '"><div class="flip-inner">' +
        '<div class="flip-face flip-back">❓</div>' +
        '<div class="flip-face flip-front"><div class="ff-emoji"></div><div class="ff-name"></div><div class="ff-res"></div></div>' +
        '</div></div>'
      ).join('') + '</div>' +
      '<div class="chips" id="cdOrder" style="justify-content:center;margin-top:16px"></div>';
    const cards = Array.from(el.querySelectorAll('.flip'));
    const turnEl = el.querySelector('#cdTurn');
    const orderEl = el.querySelector('#cdOrder');
    orderEl.innerHTML = res.order.map((p, i) => '<span class="chip" data-p="' + i + '">' + (i + 1) + '. ' + esc(p) + '</span>').join('');

    // 섞기 연출
    for (let s = 0; s < 6; s++) {
      cards.forEach((c) => { c.style.transform = 'translate(' + ((Math.random() - 0.5) * 50) + 'px,' + ((Math.random() - 0.5) * 40) + 'px) rotate(' + ((Math.random() - 0.5) * 20) + 'deg)'; });
      sound.tick();
      await sleep(220);
    }
    cards.forEach((c) => { c.style.transform = ''; });
    await sleep(500);

    const opened = new Set();
    for (let t = 0; t < res.picks.length; t++) {
      const { who, card } = res.picks[t];
      turnEl.innerHTML = '<b>🙋 ' + esc(who) + ' 차례</b><span>' + (t + 1) + '번째 · 두근두근...</span>';
      orderEl.querySelectorAll('.chip').forEach((c, i) => c.classList.toggle('me', i === t));
      // 고민하는 연출 (하이라이트가 이리저리)
      const remain = cards.map((c, i) => i).filter((i) => !opened.has(i));
      const hops = 5 + (t % 3);
      for (let h = 0; h < hops; h++) {
        const pick = h === hops - 1 ? card : remain[Math.floor(Math.random() * remain.length)];
        cards.forEach((c, i) => c.classList.toggle('glow', i === pick));
        sound.tick();
        await sleep(160 + h * 45);
      }
      const c = cards[card];
      c.classList.add('picking');
      await sleep(600);
      c.classList.remove('picking', 'glow');
      const isCar = card === res.carIdx;
      c.querySelector('.ff-emoji').textContent = isCar ? '🚗' : '😮‍💨';
      c.querySelector('.ff-name').textContent = who;
      c.querySelector('.ff-res').textContent = isCar ? '당첨! 운전' : '통과';
      if (isCar) c.classList.add('car');
      c.classList.add('open');
      opened.add(card);
      if (isCar) { sound.go(); turnEl.innerHTML = '<b>🚗 ' + esc(who) + ' 당첨!</b><span>자동차 카드를 뽑았습니다</span>'; }
      else sound.count();
      await sleep(isCar ? 1300 : 900);
    }
    // 나머지 카드 공개
    cards.forEach((c, i) => {
      if (!opened.has(i)) { c.classList.add('empty', 'open'); c.querySelector('.ff-emoji').textContent = '🍀'; c.querySelector('.ff-res').textContent = '안 뽑힘'; }
    });
    await sleep(700);
    return res.loser;
  }

  /* ---------------- 공통: 카운트다운 ---------------- */
  async function countdown(el) {
    const cd = document.createElement('div');
    cd.className = 'countdown';
    el.style.position = 'relative';
    el.appendChild(cd);
    for (const s of ['3', '2', '1']) { cd.innerHTML = '<span>' + s + '</span>'; sound.count(); await sleep(700); }
    cd.innerHTML = '<span>GO!</span>'; sound.go(); await sleep(450);
    cd.remove();
  }

  global.Games = {
    race: { id: 'race', name: '경마 레이스', emoji: '🏇', desc: '꼴찌로 들어온 사람이 운전!', compute: (s, p) => simulateRace(s, p).loser, play: playRace },
    roulette: { id: 'roulette', name: '룰렛 돌림판', emoji: '🎡', desc: '화살표가 멈춘 사람이 운전!', compute: (s, p) => computeRoulette(s, p).loser, play: playRoulette },
    cards: { id: 'cards', name: '카드 뒤집기', emoji: '🃏', desc: '🚗 자동차 카드를 뽑으면 운전!', compute: (s, p) => computeCards(s, p).loser, play: playCards },
  };
})(window);
