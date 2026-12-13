'use strict';

(() => {
  const socket = io({
    transports: ['websocket'],
    reconnectionDelay: 400,
    reconnectionDelayMax: 3000,
    timeout: 10000,
  });

  const W = 720;
  const H = 720;
  const SIZE_OPTIONS = [
    { value: 9, dot: 6, label: 'Тонкая кисть' },
    { value: 20, dot: 10, label: 'Средняя кисть' },
    { value: 38, dot: 15, label: 'Толстая кисть' },
  ];

  const art = $('art');
  const guide = $('guide');
  const ctx = art.getContext('2d');
  let snow = { pause() {}, resume() {} };

  let state = null;
  let view = 'join';
  let serverOffset = 0;
  let session = null;
  let joined = false;
  let pendingSession = null;
  let joinPending = false;
  let avatar = AVATARS[0];

  let drawKey = '';
  let draftKey = '';
  let undoStack = [];
  let currentColor = PALETTE[0].hex;
  let currentSize = SIZE_OPTIONS[1].value;
  let eraser = false;
  let strokeActive = false;
  let activeTouchId = null;
  let lastPoint = null;
  let submitting = false;
  let autoSubmitted = false;
  let saveTimer = 0;
  let voteBusy = false;
  let lastVoteId = '';
  let bidBusy = false;
  let wasLeading = false;
  let lastAuctionRound = 0;
  let outbidTimer = 0;
  let overlayTimer = 0;
  let layoutFrame = 0;

  init();

  function init() {
    snow = startSnow($('snow'));
    buildAvatars();
    buildColors();
    buildSizes();
    restoreProfile();
    bindJoin();
    bindCanvas();
    bindTools();
    bindVoting();
    bindAuction();
    bindSocket();
    bindOverlay();
    startTicker();
    prepareSession();
  }

  /* ---------- вход ---------- */

  function buildAvatars() {
    const grid = $('avatar-grid');
    grid.innerHTML = AVATARS.map(
      (emoji) =>
        `<button class="avatar" type="button" role="radio" aria-checked="false" data-avatar="${emoji}" aria-label="Аватар ${emoji}">${emoji}</button>`
    ).join('');
    grid.addEventListener('click', (event) => {
      const button = event.target.closest('[data-avatar]');
      if (!button) return;
      avatar = button.dataset.avatar;
      grid.querySelectorAll('.avatar').forEach((node) => {
        const active = node === button;
        node.classList.toggle('is-active', active);
        node.setAttribute('aria-checked', active ? 'true' : 'false');
      });
    });
  }

  function markAvatar() {
    const grid = $('avatar-grid');
    grid.querySelectorAll('.avatar').forEach((node) => {
      const active = node.dataset.avatar === avatar;
      node.classList.toggle('is-active', active);
      node.setAttribute('aria-checked', active ? 'true' : 'false');
    });
  }

  function restoreProfile() {
    const profile = lsGet('xmas.profile', null);
    if (profile && profile.name) $('name-input').value = profile.name;
    if (profile && AVATARS.includes(profile.avatar)) avatar = profile.avatar;
    markAvatar();
  }

  function prepareSession() {
    const pin = pinFromUrl();
    if (pin) $('pin-input').value = pin;
    if (!pin) return;

    const stored = lsGet(`xmas.session.${pin}`, null);
    if (stored && stored.playerId) {
      pendingSession = { pin, playerId: stored.playerId };
      showOverlay('Возвращаемся в игру…', false);
    }
  }

  function pinFromUrl() {
    const raw = new URLSearchParams(window.location.search).get('room') || '';
    return raw.replace(/\D/g, '').slice(0, 4);
  }

  function bindJoin() {
    const pinInput = $('pin-input');
    pinInput.addEventListener('input', () => {
      pinInput.value = pinInput.value.replace(/\D/g, '').slice(0, 4);
    });
    pinInput.addEventListener('focus', () => pinInput.select());

    $('join-form').addEventListener('submit', (event) => {
      event.preventDefault();
      if (joinPending) return;

      const pin = pinInput.value.replace(/\D/g, '');
      const name = $('name-input').value.trim();
      if (pin.length !== 4) {
        showJoinError('Введите четыре цифры PIN с большого экрана');
        return;
      }
      if (!name) {
        showJoinError('Как тебя зовут?');
        return;
      }
      if (!socket.connected) {
        showJoinError('Нет связи с сервером. Проверьте Wi-Fi и подождите секунду.');
        return;
      }

      joinPending = true;
      $('join-error').textContent = '';
      $('join-btn').disabled = true;
      $('join-btn').textContent = 'Заходим…';

      emitAck(socket, 'player:join', { pin, name, avatar }, (response) => {
        joinPending = false;
        $('join-btn').disabled = false;
        $('join-btn').textContent = 'Войти в игру';

        if (!response || !response.ok) {
          showJoinError((response && response.reason) || 'Не удалось войти');
          return;
        }

        session = { pin, playerId: response.playerId };
        joined = true;
        lsSet(`xmas.session.${pin}`, session);
        lsSet('xmas.profile', { name, avatar });
        window.history.replaceState(null, '', `/?room=${pin}`);
        $('join-error').textContent = '';
        applyState(response.state);
      }, 12000);
    });
  }

  function showJoinError(message) {
    const node = $('join-error');
    node.textContent = message;
    node.classList.remove('is-shake');
    void node.offsetWidth;
    node.classList.add('is-shake');
  }

  /* ---------- сокет ---------- */

  function bindSocket() {
    socket.on('connect', () => {
      clearTimeout(overlayTimer);
      if (pendingSession) {
        const target = pendingSession;
        pendingSession = null;
        rejoin(target);
      } else if (joined && session) {
        rejoin(session);
      } else {
        hideOverlay();
      }
    });

    socket.on('disconnect', () => {
      clearTimeout(overlayTimer);
      overlayTimer = setTimeout(() => {
        if (!$('overlay').hidden) return;
        showOverlay('Нет связи. Переподключаемся…', true);
      }, 1300);
    });

    socket.on('player:state', (snapshot) => {
      if (!snapshot || snapshot.role !== 'player') return;
      applyState(snapshot);
    });

    socket.on('draw:timeup', () => {
      if (state && state.phase === 'drawing' && state.part && !state.part.done) {
        submitDrawing(true);
      }
    });

    socket.on('session:replaced', () => {
      joined = false;
      showOverlay('Игра уже открыта в другой вкладке. Закрой её и обнови страницу.', true);
    });

    socket.on('room:closed', (payload) => {
      if (!payload || !state || payload.pin !== state.pin) return;
      resetToJoin(payload.reason || 'Ведущий закрыл комнату');
    });

    socket.on('connect_error', () => {
      clearTimeout(overlayTimer);
      overlayTimer = setTimeout(() => {
        showOverlay('Нет связи с сервером. Проверьте Wi-Fi или обновите страницу.', true);
      }, 2500);
    });
  }

  function rejoin(target) {
    showOverlay('Возвращаемся в игру…', false);
    emitAck(socket, 'player:rejoin', target, (response) => {
      if (response && response.ok) {
        session = target;
        joined = true;
        applyState(response.state);
        return;
      }

      hideOverlay();
      const reason = (response && response.reason) || 'Не удалось вернуться в игру';
      const fatal = /не найден|не найдена|не существует/i.test(reason);
      if (fatal) {
        lsRemove(`xmas.session.${target.pin}`);
        resetToJoin(reason);
      } else {
        showOverlay(reason, true);
      }
    }, 12000);
  }

  function resetToJoin(message) {
    if (state) lsRemove(`xmas.session.${state.pin}`);
    state = null;
    session = null;
    joined = false;
    drawKey = '';
    lastVoteId = '';
    wasLeading = false;
    hideOverlay();
    window.history.replaceState(null, '', '/');
    showView('join');
    $('join-error').textContent = message || '';
  }

  function applyState(snapshot) {
    state = snapshot;
    serverOffset = snapshot.serverNow - Date.now();
    joined = true;
    hideOverlay();
    render();
  }

  /* ---------- рендер ---------- */

  function render() {
    if (!state) {
      showView('join');
      return;
    }

    if (state.phase === 'lobby') {
      drawKey = '';
      lastVoteId = '';
      wasLeading = false;
      lastAuctionRound = 0;
      showView('lobby');
      renderLobby();
      return;
    }

    if (state.phase === 'drawing') {
      if (state.part && !state.part.done) {
        showView('draw');
        renderDraw();
      } else {
        showView('wait');
        renderWait();
      }
      return;
    }

    if (state.phase === 'presenting') {
      showView('vote');
      renderVote();
      return;
    }

    if (state.phase.startsWith('auction-')) {
      showView('auction');
      renderAuction();
      return;
    }

    if (state.phase === 'rating') {
      drawKey = '';
      lastVoteId = '';
      showView('rating');
      renderRating();
    }
  }

  function showView(name) {
    if (view === name) return;
    view = name;
    document.querySelectorAll('.view').forEach((node) => {
      node.classList.toggle('is-active', node.id === `view-${name}`);
    });
    document.body.classList.toggle('is-drawing-screen', name === 'draw');
    if (name === 'draw') {
      snow.pause();
      requestAnimationFrame(layoutCanvas);
    } else {
      snow.resume();
    }
    if (name === 'vote') {
      requestAnimationFrame(layoutCollages);
    }
  }

  function renderLobby() {
    $('lobby-avatar').textContent = state.me.avatar;
    $('lobby-name').textContent = state.me.name;
    $('lobby-balance').innerHTML = `❄️ <b>${state.balance}</b>`;
    $('lobby-pin').innerHTML = pinMarkup(state.pin);
    const online = state.players.filter((player) => player.connected).length;
    $('lobby-count').textContent = online;
    $('lobby-players').innerHTML = state.players.map(chipMarkup).join('');
  }

  function renderWait() {
    const ready = state.drawing ? state.drawing.ready : 0;
    const total = state.drawing ? state.drawing.total : 0;
    $('wait-ready').textContent = `${ready}/${total}`;
    $('wait-players').innerHTML = state.players.map(chipMarkup).join('');

    if (!state.part) {
      $('view-wait').querySelector('.wait__title').textContent = 'Ты в этом раунде отдыхаешь';
      $('view-wait').querySelector('.wait__lead').textContent =
        'Ты подключился(лась) после старта. Следующая игра точно будет твоей.';
    } else {
      $('view-wait').querySelector('.wait__title').textContent = 'Рисунок улетел';
      $('view-wait').querySelector('.wait__lead').textContent =
        'Смотри на большой экран. Сейчас там будут собирать монстров.';
    }
  }

  function chipMarkup(player) {
    const classes = ['chip'];
    if (!player.connected) classes.push('is-off');
    if (player.submitted) classes.push('is-ready');
    const mark = !player.connected
      ? '<i class="chip__mark">off</i>'
      : player.submitted
        ? '<i class="chip__mark chip__mark--ok">✓</i>'
        : player.inRound
          ? '<i class="chip__mark chip__mark--draw">✎</i>'
          : '';
    const balance = typeof player.balance === 'number'
      ? `<span class="chip__bal">❄️ ${player.balance}</span>`
      : '';
    return `<div class="${classes.join(' ')}">
      <span class="chip__ava">${player.avatar}</span>
      <span class="chip__name">${escapeHtml(player.name)}</span>
      ${balance}
      ${mark}
    </div>`;
  }

  /* ---------- холст ---------- */

  function buildColors() {
    const row = $('color-row');
    row.innerHTML = PALETTE.map(
      (color, index) =>
        `<button class="swatch ${index === 0 ? 'is-active' : ''}" type="button" style="--swatch:${color.hex}" data-color="${color.hex}" aria-label="Цвет: ${color.name}" aria-pressed="${index === 0}"></button>`
    ).join('');
    row.addEventListener('click', (event) => {
      const button = event.target.closest('[data-color]');
      if (!button) return;
      currentColor = button.dataset.color;
      eraser = false;
      row.querySelectorAll('.swatch').forEach((node) => {
        const active = node === button;
        node.classList.toggle('is-active', active);
        node.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      syncTools();
    });
  }

  function buildSizes() {
    const row = $('size-row');
    row.innerHTML = SIZE_OPTIONS.map(
      (option, index) =>
        `<button class="size ${index === 1 ? 'is-active' : ''}" type="button" data-size="${option.value}" style="--dot:${option.dot}px" aria-label="${option.label}" aria-pressed="${index === 1}"><i></i></button>`
    ).join('');
    row.addEventListener('click', (event) => {
      const button = event.target.closest('[data-size]');
      if (!button) return;
      currentSize = Number(button.dataset.size);
      row.querySelectorAll('.size').forEach((node) => {
        const active = node === button;
        node.classList.toggle('is-active', active);
        node.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
    });
  }

  function bindTools() {
    $('btn-eraser').addEventListener('click', () => {
      eraser = !eraser;
      syncTools();
    });
    $('btn-undo').addEventListener('click', undo);
    $('btn-clear').addEventListener('click', () => {
      if (!window.confirm('Стереть весь рисунок?')) return;
      pushUndo();
      fillWhite();
      dirty();
    });
    $('btn-done').addEventListener('click', () => submitDrawing(false));
  }

  function syncTools() {
    const button = $('btn-eraser');
    button.classList.toggle('is-active', eraser);
    button.setAttribute('aria-pressed', eraser ? 'true' : 'false');
  }

  function renderDraw() {
    const part = state.part;
    const key = `${state.pin}:${state.round}:${part.role}`;

    $('task-text').textContent = part.task;
    $('task-role').textContent = part.roleTitle;
    const pill = $('role-pill');
    pill.textContent = part.roleLabel;
    pill.dataset.role = part.role;
    $('draw-ready').textContent = `${state.drawing.ready}/${state.drawing.total}`;

    if (drawKey !== key) {
      drawKey = key;
      draftKey = `xmas.draft.${state.pin}.${state.me.id}.${state.round}.${part.role}`;
      setupCanvas(part);
    }

    updateDoneButton();
  }

  function setupCanvas(part) {
    art.width = W;
    art.height = H;
    guide.width = W;
    guide.height = H;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    fillWhite();
    drawGuide(part.role);
    undoStack = [];
    submitting = false;
    autoSubmitted = false;
    strokeActive = false;
    activeTouchId = null;
    lastPoint = null;
    layoutCanvas();
    restoreDraft();
  }

  function fillWhite() {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);
  }

  function drawGuide(role) {
    const g = guide.getContext('2d');
    g.clearRect(0, 0, W, H);

    const seams =
      role === 'top'
        ? [{ edge: 'bottom', label: 'ШЕЯ' }]
        : role === 'bottom'
          ? [{ edge: 'top', label: 'ПОЯС' }]
          : [
              { edge: 'top', label: 'ШЕЯ' },
              { edge: 'bottom', label: 'ПОЯС' },
            ];

    for (const seam of seams) {
      const y = seam.edge === 'top' ? 6 : H - 6;
      const towardInside = seam.edge === 'top' ? 1 : -1;
      const labelY = y + towardInside * 36;

      const gradient = g.createLinearGradient(0, y, 0, y + towardInside * 78);
      gradient.addColorStop(0, 'rgba(255, 45, 85, 0.14)');
      gradient.addColorStop(1, 'rgba(255, 45, 85, 0)');
      g.fillStyle = gradient;
      g.fillRect(0, seam.edge === 'top' ? y : y - 78, W, 78);

      g.save();
      g.strokeStyle = 'rgba(255, 45, 85, 0.92)';
      g.lineWidth = 5;
      g.setLineDash([18, 13]);
      g.beginPath();
      g.moveTo(18, y);
      g.lineTo(W - 18, y);
      g.stroke();
      g.restore();

      for (const x of [Math.round(W * 0.32), Math.round(W * 0.68)]) {
        const cy = y + towardInside * 16;
        g.save();
        g.shadowColor = 'rgba(255, 45, 85, 0.75)';
        g.shadowBlur = 14;
        g.fillStyle = '#ffd60a';
        g.beginPath();
        g.arc(x, cy, 11, 0, Math.PI * 2);
        g.fill();
        g.restore();
        g.strokeStyle = 'rgba(120, 62, 18, 0.5)';
        g.lineWidth = 2;
        g.beginPath();
        g.arc(x, cy, 11, 0, Math.PI * 2);
        g.stroke();
        g.fillStyle = 'rgba(120, 62, 18, 0.32)';
        g.beginPath();
        g.arc(x - 3, cy - 3, 2.2, 0, Math.PI * 2);
        g.fill();
        g.beginPath();
        g.arc(x + 4, cy + 2, 2.2, 0, Math.PI * 2);
        g.fill();
      }

      g.save();
      g.font = '800 20px Nunito, sans-serif';
      g.fillStyle = 'rgba(198, 32, 72, 0.8)';
      g.textAlign = 'center';
      g.fillText(seam.label.split('').join(' '), W / 2, labelY + 6);
      g.restore();
    }
  }

  function layoutCanvas() {
    cancelAnimationFrame(layoutFrame);
    layoutFrame = requestAnimationFrame(() => {
      const wrap = $('canvas-wrap');
      const box = $('canvas-box');
      const availableWidth = wrap.clientWidth - 2;
      const availableHeight = wrap.clientHeight - 2;
      if (availableWidth <= 0 || availableHeight <= 0) return;
      const size = Math.max(180, Math.floor(Math.min(availableWidth, availableHeight)));
      box.style.width = `${size}px`;
      box.style.height = `${size}px`;
    });
  }

  function bindCanvas() {
    const position = (clientX, clientY) => {
      const rect = art.getBoundingClientRect();
      return {
        x: Math.max(0, Math.min(W, ((clientX - rect.left) / rect.width) * W)),
        y: Math.max(0, Math.min(H, ((clientY - rect.top) / rect.height) * H)),
      };
    };

    function begin(clientX, clientY) {
      if (view !== 'draw') return;
      pushUndo();
      strokeActive = true;
      lastPoint = position(clientX, clientY);
      paintDot(lastPoint);
      dirty();
    }

    function extend(clientX, clientY) {
      if (!strokeActive || !lastPoint) return;
      const point = position(clientX, clientY);
      paintSegment(lastPoint, point);
      lastPoint = point;
      dirty();
    }

    function onStart(event) {
      if (event.type === 'touchstart') {
        event.preventDefault();
        if (activeTouchId !== null) return;
        const touch = event.changedTouches[0];
        if (!touch) return;
        activeTouchId = touch.identifier;
        begin(touch.clientX, touch.clientY);
        return;
      }
      if (event.button !== 0) return;
      event.preventDefault();
      begin(event.clientX, event.clientY);
    }

    function onMove(event) {
      if (!strokeActive) return;
      if (event.type === 'touchmove') {
        const touch = Array.from(event.touches).find(
          (item) => item.identifier === activeTouchId
        );
        if (!touch) return;
        event.preventDefault();
        extend(touch.clientX, touch.clientY);
        return;
      }
      extend(event.clientX, event.clientY);
    }

    function onEnd(event) {
      if (!strokeActive) return;
      if (event.type === 'touchend' || event.type === 'touchcancel') {
        const finished = Array.from(event.changedTouches).some(
          (item) => item.identifier === activeTouchId
        );
        if (!finished) return;
        event.preventDefault();
      }
      strokeActive = false;
      activeTouchId = null;
      lastPoint = null;
      saveDraftSoon();
    }

    art.addEventListener('touchstart', onStart, { passive: false });
    art.addEventListener('touchmove', onMove, { passive: false });
    art.addEventListener('touchend', onEnd, { passive: false });
    art.addEventListener('touchcancel', onEnd, { passive: false });
    art.addEventListener('mousedown', onStart);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onEnd);
    art.addEventListener('contextmenu', (event) => event.preventDefault());

    if (window.ResizeObserver) {
      const observer = new ResizeObserver(() => layoutCanvas());
      observer.observe($('canvas-wrap'));
    }
  }

  function paintDot(point) {
    ctx.strokeStyle = eraser ? '#ffffff' : currentColor;
    ctx.fillStyle = eraser ? '#ffffff' : currentColor;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(point.x, point.y, brushWidth() / 2, 0, Math.PI * 2);
    ctx.fill();
  }

  function paintSegment(from, to) {
    ctx.strokeStyle = eraser ? '#ffffff' : currentColor;
    ctx.lineWidth = brushWidth();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();
  }

  function brushWidth() {
    return eraser ? currentSize * 2.4 : currentSize;
  }

  function pushUndo() {
    try {
      undoStack.push(art.toDataURL('image/png'));
      if (undoStack.length > 8) undoStack.shift();
    } catch (error) {
      undoStack = [];
    }
  }

  function undo() {
    if (!undoStack.length) {
      toast('Отменять пока нечего');
      return;
    }
    const data = undoStack.pop();
    const image = new Image();
    image.onload = () => {
      fillWhite();
      ctx.drawImage(image, 0, 0, W, H);
      dirty();
    };
    image.src = data;
  }

  function dirty() {
    if (view !== 'draw' || !draftKey) return;
    saveDraftSoon();
  }

  function saveDraftSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveDraft, 900);
  }

  function saveDraft() {
    if (view !== 'draw' || !draftKey) return;
    try {
      localStorage.setItem(draftKey, art.toDataURL('image/jpeg', 0.68));
    } catch (error) {
      /* переполнение хранилища не критично */
    }
  }

  function restoreDraft() {
    let saved = null;
    try {
      saved = localStorage.getItem(draftKey);
    } catch (error) {
      saved = null;
    }
    if (!saved || !saved.startsWith('data:image/')) return;
    const image = new Image();
    image.onload = () => {
      fillWhite();
      ctx.drawImage(image, 0, 0, W, H);
      toast('Восстановили твой прошлый набросок');
    };
    image.src = saved;
  }

  function updateDoneButton() {
    const button = $('btn-done');
    const closing = state && state.drawing && state.drawing.closing;
    button.disabled = submitting || Boolean(closing);
    button.textContent = closing
      ? 'Собираем монстров…'
      : submitting
        ? 'Отправляем…'
        : 'Готово';
  }

  function submitDrawing(isAuto) {
    if (!state || state.phase !== 'drawing' || !state.part || state.part.done) return;
    if (submitting) return;
    if (isAuto && autoSubmitted) return;

    submitting = true;
    if (isAuto) autoSubmitted = true;
    updateDoneButton();

    let image = '';
    try {
      image = art.toDataURL('image/png');
    } catch (error) {
      submitting = false;
      updateDoneButton();
      toast('Не удалось сохранить рисунок');
      return;
    }

    emitAck(socket, 'player:submit', { image }, (response) => {
      submitting = false;
      if (response && response.ok) {
        state.part.done = true;
        lsRemove(draftKey);
        render();
        return;
      }
      if (response && /уже отправлен/.test(response.reason || '')) {
        state.part.done = true;
        render();
        return;
      }
      if (isAuto) autoSubmitted = false;
      updateDoneButton();
      toast((response && response.reason) || 'Рисунок не отправился');
    }, 20000);
  }

  /* ---------- голосование ---------- */

  function bindVoting() {
    $('stars').addEventListener('click', (event) => {
      const button = event.target.closest('[data-score]');
      if (!button) return;
      const presentation = state && state.presentation;
      if (!presentation || !presentation.canVote || voteBusy) return;

      const score = Number(button.dataset.score);
      voteBusy = true;
      presentation.myVote = score;
      paintStars(score);

      emitAck(
        socket,
        'player:vote',
        { characterId: presentation.character.id, score },
        (response) => {
          voteBusy = false;
          if (!response || !response.ok) {
            presentation.myVote = 0;
            paintStars(0);
            toast((response && response.reason) || 'Голос не приняли');
            return;
          }
          $('vote-note').textContent = 'Оценка отправлена. Можно поменять, пока не поздно.';
        }
      );
    });
  }

  function renderVote() {
    const presentation = state.presentation;
    if (!presentation) {
      showView('wait');
      return;
    }

    $('vote-index').textContent = presentation.index + 1;
    $('vote-total').textContent = presentation.total;
    $('vote-authors').textContent = presentation.character.parts
      .map((part) => `${part.avatar} ${part.author}`)
      .join('   ·   ');

    if (lastVoteId !== presentation.character.id) {
      lastVoteId = presentation.character.id;
      const holder = $('vote-collage');
      holder.innerHTML = collageMarkup(presentation.character);
      holder.classList.remove('is-pop');
      void holder.offsetWidth;
      holder.classList.add('is-pop');
      requestAnimationFrame(layoutCollages);
    }

    paintStars(presentation.myVote);

    const stars = $('stars');
    const note = $('vote-note');
    if (!presentation.canVote) {
      stars.classList.add('is-disabled');
      note.textContent = 'Это твой персонаж. За себя нельзя — болеем за других!';
    } else {
      stars.classList.remove('is-disabled');
      note.textContent = presentation.myVote
        ? 'Оценка отправлена. Можно поменять, пока не поздно.'
        : 'Жми на звёзды — это анонимно.';
    }
  }

  function paintStars(score) {
    $('stars')
      .querySelectorAll('[data-score]')
      .forEach((button) => {
        button.classList.toggle('is-on', Number(button.dataset.score) <= score);
      });
  }

  /* ---------- аукцион ---------- */

  function bindAuction() {
    document.querySelectorAll('[data-raise]').forEach((button) => {
      button.addEventListener('click', () => placeBid({ raise: Number(button.dataset.raise) }));
    });
    const allIn = document.querySelector('[data-allin]');
    if (allIn) allIn.addEventListener('click', () => placeBid({ allIn: true }));
  }

  function placeBid(payload) {
    if (bidBusy || !state || !state.auction || !state.auction.canBid) return;
    bidBusy = true;
    syncBidButtons();
    emitAck(socket, 'auction:bid', payload, (response) => {
      bidBusy = false;
      if (!response || !response.ok) {
        toast((response && response.reason) || 'Ставку не приняли');
        syncBidButtons();
        return;
      }
      toast(
        payload.allIn
          ? `ВА-БАНК: ${response.amount} ❄️`
          : `Ставка ${response.amount} ❄️`
      );
      syncBidButtons();
    }, 12000);
  }

  function renderAuction() {
    const auction = state.auction;
    if (!auction) {
      showView('wait');
      return;
    }

    $('a-round').textContent = auction.round;
    $('a-total').textContent = auction.total;
    $('a-balance').innerHTML = `❄️ <b>${state.balance}</b>`;

    const stage = state.phase.replace('auction-', '');
    $('a-stage-lot').hidden = stage !== 'lot';
    $('a-stage-bid').hidden = stage !== 'bidding';
    $('a-stage-reveal').hidden = stage !== 'reveal';

    if (stage === 'lot') {
      const lot = auction.lot;
      if (lot) {
        $('a-box-no').textContent = `№ ${lot.boxNo}`;
        $('a-box-emoji').textContent = lot.emoji || '🎁';
        $('a-lot-title').textContent = lot.title;
        $('a-lot-clue').textContent = lot.clue;
      }
      wasLeading = false;
      lastAuctionRound = auction.round;
      return;
    }

    if (stage === 'bidding') {
      if (lastAuctionRound !== auction.round) {
        lastAuctionRound = auction.round;
        wasLeading = false;
      }
      const leader = auction.leader;
      const leaderName = leader ? `${leader.avatar} ${escapeHtml(leader.name)}` : '';
      $('a-bid').textContent = auction.bid;
      $('a-leader').innerHTML = leader
        ? `Лидирует ${leaderName}`
        : 'Ставок пока нет — забери коробку первым';
      $('a-leader').classList.toggle('is-me', Boolean(leader && leader.id === state.me.id));

      if (wasLeading && leader && leader.id !== state.me.id) {
        flashOutbid();
        toast('Тебя перебили!');
      }
      wasLeading = Boolean(leader && leader.id === state.me.id);

      renderBidNote(auction);
      syncBidButtons();
      return;
    }

    if (stage === 'reveal') {
      wasLeading = false;
      const reveal = auction.reveal;
      if (!reveal) return;
      const prize = reveal.prize;
      $('a-prize-emoji').textContent = prize.emoji;
      $('a-prize-title').textContent = prize.title;
      $('a-prize-text').textContent = prize.text;

      const valueNode = $('a-prize-value');
      if (prize.type === 'chaos') {
        valueNode.textContent = 'ХАОС';
        valueNode.className = 'a-prize__value is-chaos';
      } else if (typeof prize.value === 'number') {
        valueNode.textContent = `${prize.value > 0 ? '+' : ''}${prize.value} ❄️`;
        valueNode.className = `a-prize__value ${prize.value >= 0 ? 'is-plus' : 'is-minus'}`;
      } else {
        valueNode.textContent = '';
      }

      const winner = reveal.winner;
      const winnerNode = $('a-reveal-winner');
      if (!winner) {
        winnerNode.textContent = 'Никто не рискнул — коробка осталась закрытой.';
        winnerNode.className = 'a-reveal-winner';
      } else if (winner.id === state.me.id) {
        winnerNode.textContent = `Ты забираешь лот за ${reveal.paid} ❄️`;
        winnerNode.className = 'a-reveal-winner is-me';
      } else {
        winnerNode.innerHTML = `${winner.avatar} ${escapeHtml(winner.name)} забирает лот за ${reveal.paid} ❄️`;
        winnerNode.className = 'a-reveal-winner';
      }

      const deltaNode = $('a-reveal-delta');
      let deltaText = '';
      if (reveal.swapWith && reveal.swapWith.id === state.me.id) {
        deltaText = `Тебя обменяли с победителем: ${reveal.swapWith.balanceBefore} → ${reveal.swapWith.balanceAfter} ❄️`;
      } else if (winner && winner.id === state.me.id) {
        const delta = reveal.winnerDelta;
        deltaText = `${delta >= 0 ? '+' : ''}${delta} ❄️ к балансу`;
      } else {
        deltaText = 'Твой баланс не изменился.';
      }
      deltaNode.textContent = deltaText;
      deltaNode.className = 'a-reveal-delta';

      if (reveal.effectText && prize.type === 'chaos') {
        deltaNode.textContent = `${reveal.effectText}${deltaText ? ' · ' + deltaText : ''}`;
      }
      return;
    }

    if (stage === 'finished') {
      showView('wait');
    }
  }

  function renderBidNote(auction) {
    const note = $('a-bid-note');
    const allIn = document.querySelector('[data-allin]');

    if (auction.isLeader) {
      note.textContent = 'Ты лидируешь. Теперь ждём остальных.';
      note.className = 'a-note is-good';
    } else if (!auction.canBid) {
      note.textContent = auction.balance <= auction.bid
        ? 'Ставка уже больше твоего баланса. В этот раз — наблюдаем.'
        : 'Ставки сейчас недоступны.';
      note.className = 'a-note is-bad';
    } else {
      note.textContent = `Твой баланс: ${auction.balance} ❄️. ВА-БАНК поставит все ${auction.balance}.`;
      note.className = 'a-note';
    }

    if (allIn) {
      allIn.textContent = auction.balance > auction.bid ? `ВА-БАНК · ${auction.balance}` : 'ВА-БАНК';
    }
  }

  function syncBidButtons() {
    const auction = state && state.auction;
    const canBid = Boolean(auction && auction.canBid && !bidBusy);
    document.querySelectorAll('[data-raise]').forEach((button) => {
      const raise = Number(button.dataset.raise);
      button.disabled = !canBid || state.balance < auction.bid + raise;
    });
    const allIn = document.querySelector('[data-allin]');
    if (allIn) allIn.disabled = !canBid || state.balance <= auction.bid;
  }

  function flashOutbid() {
    const card = $('a-bid-card');
    if (!card) return;
    card.classList.remove('is-outbid');
    void card.offsetWidth;
    card.classList.add('is-outbid');
    clearTimeout(outbidTimer);
    outbidTimer = setTimeout(() => card.classList.remove('is-outbid'), 1200);
  }

  /* ---------- общий зачёт ---------- */

  function renderRating() {
    const rating = state.rating;
    if (!rating) return;

    $('r-title').textContent = rating.gameTitle;
    const totalBalance = rating.standings.reduce((sum, player) => sum + player.balance, 0);
    $('r-sub').textContent = `${rating.standings.length} ${plural(
      rating.standings.length,
      'игрок',
      'игрока',
      'игроков'
    )} · ${totalBalance} ❄️ в игре`;
    $('r-count').textContent = rating.standings.length;

    renderMyRating(rating);
    renderPodium(rating);
    renderRatingList(rating);
  }

  function renderMyRating(rating) {
    const mine = rating.standings.find((player) => player.id === state.me.id);
    if (!mine) {
      $('r-my').innerHTML = '';
      $('r-my').hidden = true;
      return;
    }
    $('r-my').hidden = false;

    const result = rating.gameResult;
    let detail = '';
    if (result && result.kind === 'chimera') {
      if (result.place) {
        detail = `Твой персонаж — ${result.place} место · средняя ${Number(result.average).toFixed(1)} · бонус +${result.reward} ❄️`;
      } else {
        detail = 'В этом раунде ты не рисовал(а).';
      }
    } else if (result && result.kind === 'auction') {
      detail = `Лотов выиграно: ${result.lotsWon} · потрачено ${result.spent} ❄️ · прибыль ${result.earned >= 0 ? '+' : ''}${result.earned} ❄️`;
      if (result.bestLot) {
        detail += ` · лучший лот: ${result.bestLot.emoji} ${result.bestLot.title} (${result.bestLot.delta >= 0 ? '+' : ''}${result.bestLot.delta} ❄️)`;
      }
    }

    const deltaClass = mine.delta > 0 ? 'is-plus' : mine.delta < 0 ? 'is-minus' : '';
    $('r-my').innerHTML = `
      <div class="r-my__head">
        <span class="r-my__place">${mine.place}</span>
        <span class="r-my__ava">${mine.avatar}</span>
        <div class="r-my__name">
          <b>${escapeHtml(mine.name)}</b>
          <span>${placeWord(mine.place)} место в общем зачёте</span>
        </div>
        <div class="r-my__money">
          <b>❄️ ${mine.balance}</b>
          <span class="${deltaClass}">${mine.delta >= 0 ? '+' : ''}${mine.delta} за игру</span>
        </div>
      </div>
      <p class="r-my__detail">${detail}</p>
    `;
  }

  function renderPodium(rating) {
    const top = rating.standings.slice(0, 3);
    const order = top.length >= 3
      ? [top[1], top[0], top[2]]
      : top.length === 2
        ? [top[1], top[0]]
        : top;
    $('r-podium').innerHTML = order
      .map((player) => {
        const deltaClass = player.delta > 0 ? 'is-plus' : player.delta < 0 ? 'is-minus' : '';
        return `<div class="r-podium__col r-podium__col--${player.place}">
          <span class="r-podium__place">${player.place}</span>
          <span class="r-podium__ava">${player.avatar}</span>
          <b class="r-podium__name">${escapeHtml(player.name)}</b>
          <span class="r-podium__bal">❄️ ${player.balance}</span>
          <span class="r-podium__delta ${deltaClass}">${player.delta >= 0 ? '+' : ''}${player.delta}</span>
        </div>`;
      })
      .join('');
  }

  function renderRatingList(rating) {
    $('r-list').innerHTML = rating.standings
      .map((player) => {
        const mine = player.id === state.me.id;
        const deltaClass = player.delta > 0 ? 'is-plus' : player.delta < 0 ? 'is-minus' : '';
        return `<div class="r-line ${mine ? 'is-mine' : ''}">
          <b class="r-line__place">${player.place}</b>
          <span class="r-line__ava">${player.avatar}</span>
          <span class="r-line__name">${escapeHtml(player.name)}${mine ? ' <i>ты</i>' : ''}</span>
          <span class="r-line__delta ${deltaClass}">${player.delta >= 0 ? '+' : ''}${player.delta}</span>
          <b class="r-line__bal">❄️ ${player.balance}</b>
        </div>`;
      })
      .join('');
  }

  function placeWord(place) {
    if (place === 1) return 'первое';
    if (place === 2) return 'второе';
    if (place === 3) return 'третье';
    return `${place}-е`;
  }

  /* ---------- таймер и оверлей ---------- */

  function startTicker() {
    setInterval(() => {
      if (!state) return;
      const now = Date.now() + serverOffset;

      if (state.phase === 'drawing' && state.drawing) {
        const left = Math.max(0, state.drawing.endsAt - now);
        const clock = $('draw-clock');
        clock.textContent = fmtClock(left);
        clock.classList.toggle('is-urgent', left <= 10000);
        if (left === 0 && view === 'draw' && state.part && !state.part.done) {
          submitDrawing(true);
        }
      }

      if (state.phase === 'presenting' && state.presentation) {
        const left = Math.max(0, state.presentation.endsAt - now);
        const clock = $('vote-clock');
        clock.textContent = fmtClock(left);
        clock.classList.toggle('is-urgent', left <= 6000);
      }

      if (state.phase.startsWith('auction-') && state.auction) {
        const left = Math.max(0, state.auction.endsAt - now);
        const clock = fmtClock(left);
        if (state.phase === 'auction-lot') {
          $('a-lot-clock').textContent = clock;
        } else if (state.phase === 'auction-bidding') {
          $('a-bid-clock').textContent = clock;
          $('a-bid-clock').classList.toggle('is-urgent', left <= 5000);
        } else if (state.phase === 'auction-reveal') {
          $('a-reveal-clock').textContent = clock;
        }
      }
    }, 250);

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) saveDraft();
    });
  }

  function bindOverlay() {
    $('overlay-reload').addEventListener('click', () => window.location.reload());
  }

  function showOverlay(text, withReload) {
    $('overlay-text').textContent = text;
    $('overlay-reload').hidden = !withReload;
    $('overlay').hidden = false;
    snow.pause();
  }

  function hideOverlay() {
    $('overlay').hidden = true;
    if (view === 'draw') snow.pause();
    else snow.resume();
  }
})();
