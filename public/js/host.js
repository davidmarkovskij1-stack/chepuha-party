'use strict';

(() => {
  const socket = io({
    transports: ['websocket'],
    reconnectionDelay: 500,
    reconnectionDelayMax: 3000,
    timeout: 10000,
  });

  let state = null;
  let roomPin = '';
  let hostToken = '';
  let serverOffset = 0;
  let bootStarted = false;
  let booting = false;
  let booted = false;
  let lastPhase = '';
  let lastPresentId = '';
  let knownPlayers = new Set();
  let snow = { pause() {}, resume() {} };
  let confettiRaf = 0;
  let confettiStarted = false;
  let nextLockedUntil = 0;
  let auctionLockedUntil = 0;
  let overlayTimer = 0;

  init();

  function init() {
    snow = startSnow($('snow'));
    restoreDuration();
    bindButtons();
    bindSocket();
    bindOverlay();
    startTicker();

    if (socket.connected) boot();
  }

  /* ---------- запуск комнаты ---------- */

  function boot(forceCreate) {
    if (booting) return;
    booting = true;
    clearBootError();

    const urlPin = (new URLSearchParams(window.location.search).get('room') || '')
      .replace(/\D/g, '')
      .slice(0, 4);
    const tokens = lsGet('xmas.host.tokens', {}) || {};
    const token = urlPin ? tokens[urlPin] : '';

    if (!forceCreate && urlPin && token) {
      $('boot-text').textContent = 'Возвращаемся в комнату…';
      emitAck(socket, 'host:rejoin', { pin: urlPin, hostToken: token }, (response) => {
        booting = false;
        if (response && response.ok) {
          onHostReady(response.state, { pin: urlPin, hostToken: token });
          return;
        }
        if (response && /не найдена|нет доступа/i.test(response.reason || '')) {
          delete tokens[urlPin];
          lsSet('xmas.host.tokens', tokens);
        }
        showBootError(
          (response && response.reason) || 'Не удалось вернуться в комнату',
          true
        );
      }, 12000);
      return;
    }

    $('boot-text').textContent = 'Создаём комнату…';
    emitAck(socket, 'host:create', { drawSeconds: selectedDuration() }, (response) => {
      booting = false;
      if (!response || !response.ok) {
        showBootError((response && response.reason) || 'Не удалось создать комнату', false);
        return;
      }
      onHostReady(response.state, {
        pin: response.pin,
        hostToken: response.hostToken,
      });
    }, 12000);
  }

  function onHostReady(snapshot, credentials) {
    roomPin = credentials.pin;
    hostToken = credentials.hostToken;
    const tokens = lsGet('xmas.host.tokens', {}) || {};
    tokens[roomPin] = hostToken;
    lsSet('xmas.host.tokens', tokens);

    window.history.replaceState(null, '', `/host?room=${roomPin}`);
    $('boot').hidden = true;
    $('host-app').hidden = false;
    booted = true;
    bootStarted = true;
    applyState(snapshot);
  }

  function showBootError(message, canRetry) {
    $('boot-text').textContent = message;
    $('boot').hidden = false;
    $('host-app').hidden = true;
    $('boot-retry').hidden = false;
    $('boot-retry').textContent = canRetry ? 'Создать новую комнату' : 'Попробовать снова';
  }

  function clearBootError() {
    $('boot-retry').hidden = true;
  }

  function bindButtons() {
    $('boot-retry').addEventListener('click', () => boot(true));

    $('btn-start-chimera').addEventListener('click', () => {
      if (!state || !state.canPlay) return;
      const button = $('btn-start-chimera');
      button.disabled = true;
      button.textContent = 'Собираем пары…';
      emitAck(socket, 'host:start-chimera', { drawSeconds: selectedDuration() }, (response) => {
        if (!response || !response.ok) {
          button.disabled = false;
          button.textContent = 'Запустить';
          toast((response && response.reason) || 'Не получилось начать');
        }
      }, 12000);
    });

    $('btn-start-auction').addEventListener('click', () => {
      if (!state || !state.canPlay) return;
      const button = $('btn-start-auction');
      button.disabled = true;
      button.textContent = 'Готовим коробки…';
      emitAck(socket, 'host:start-auction', {}, (response) => {
        if (!response || !response.ok) {
          button.disabled = false;
          button.textContent = 'Запустить';
          toast((response && response.reason) || 'Не получилось начать');
        }
      }, 12000);
    });

    $('btn-enddraw').addEventListener('click', () => {
      emitAck(socket, 'host:enddraw', {}, (response) => {
        if (!response || !response.ok) {
          toast((response && response.reason) || 'Не получилось завершить');
        }
      });
    });

    $('btn-next').addEventListener('click', () => {
      if (Date.now() < nextLockedUntil) return;
      nextLockedUntil = Date.now() + 700;
      emitAck(socket, 'host:next', {}, (response) => {
        if (!response || !response.ok) {
          toast((response && response.reason) || 'Не получилось переключить');
        }
      });
    });

    $('btn-auction-skip').addEventListener('click', auctionSkip);
    $('btn-auction-close').addEventListener('click', auctionSkip);
    $('btn-auction-next').addEventListener('click', auctionSkip);

    $('btn-menu').addEventListener('click', () => {
      if (Date.now() < nextLockedUntil) return;
      nextLockedUntil = Date.now() + 900;
      emitAck(socket, 'host:menu', {}, (response) => {
        if (!response || !response.ok) {
          toast((response && response.reason) || 'Не получилось вернуться в меню');
        }
      });
    });

    $('btn-new-room').addEventListener('click', () => {
      if (!window.confirm('Закрыть эту комнату и создать новую? Игроки выйдут из игры.')) {
        return;
      }
      const oldPin = roomPin;
      emitAck(socket, 'host:new-room', {}, (response) => {
        if (!response || !response.ok) {
          toast((response && response.reason) || 'Не получилось создать комнату');
          return;
        }
        const tokens = lsGet('xmas.host.tokens', {}) || {};
        delete tokens[oldPin];
        lsSet('xmas.host.tokens', tokens);
        onHostReady(response.state, {
          pin: response.pin,
          hostToken: response.hostToken,
        });
        toast('Новая комната готова');
      }, 12000);
    });

    $('host-duration').addEventListener('change', () => {
      lsSet('xmas.drawSeconds', selectedDuration());
    });
  }

  function auctionSkip() {
    if (Date.now() < auctionLockedUntil) return;
    auctionLockedUntil = Date.now() + 650;
    emitAck(socket, 'host:auction-skip', {}, (response) => {
      if (!response || !response.ok) {
        toast((response && response.reason) || 'Не получилось переключить');
      }
    });
  }

  function selectedDuration() {
    const value = Number($('host-duration').value);
    return [60, 75, 90].includes(value) ? value : 90;
  }

  function restoreDuration() {
    const saved = Number(lsGet('xmas.drawSeconds', 90));
    if ([60, 75, 90].includes(saved)) $('host-duration').value = String(saved);
  }

  /* ---------- сокет ---------- */

  function bindSocket() {
    socket.on('connect', () => {
      hideOverlay();
      if (booted) rejoinExisting();
      else if (!bootStarted) boot();
      else if (booting) {
        /* ждём ответа */
      }
    });

    socket.on('host:state', (snapshot) => {
      if (!snapshot || snapshot.role !== 'host') return;
      if (snapshot.pin !== roomPin) return;
      applyState(snapshot);
    });

    socket.on('host:votes', (payload) => {
      if (!payload || !state || !state.presentation) return;
      if (payload.characterId !== state.presentation.character.id) return;
      state.presentation.votesCast = payload.votesCast;
      state.presentation.eligible = payload.eligible;
      renderVoteMeter();
    });

    socket.on('host:replaced', () => {
      showOverlay('Экран ведущего открыт в другой вкладке. Обновите страницу, чтобы вернуть управление.', true);
    });

    socket.on('disconnect', () => {
      clearTimeout(overlayTimer);
      overlayTimer = setTimeout(() => {
        if (!$('overlay').hidden) return;
        showOverlay('Нет связи. Переподключаемся…', true);
      }, 1400);
    });

    socket.on('connect_error', () => {
      if (booted) return;
      $('boot-text').textContent = 'Нет связи с сервером. Проверьте, что он запущен.';
    });
  }

  function rejoinExisting() {
    if (!roomPin || !hostToken) return;
    emitAck(socket, 'host:rejoin', { pin: roomPin, hostToken }, (response) => {
      if (response && response.ok) {
        applyState(response.state);
        return;
      }
      showOverlay('Комната не найдена. Сервер, похоже, перезапускался. Обновите страницу.', true);
    }, 12000);
  }

  function applyState(snapshot) {
    state = snapshot;
    serverOffset = snapshot.serverNow - Date.now();
    booted = true;
    hideOverlay();
    render();
  }

  /* ---------- рендер ---------- */

  function render() {
    if (!state) return;

    $('h-pin').textContent = state.pin;
    $('join-url').textContent = (state.joinUrl || '').replace(/^https?:\/\//, '');
    $('join-url').href = state.joinUrl || '#';

    const views = {
      lobby: 'h-lobby',
      drawing: 'h-draw',
      presenting: 'h-present',
      'auction-lot': 'h-auction',
      'auction-bidding': 'h-auction',
      'auction-reveal': 'h-auction',
      rating: 'h-rating',
    };
    const activeId = views[state.phase] || 'h-lobby';
    document.querySelectorAll('.h-view').forEach((node) => {
      node.hidden = node.id !== activeId;
    });

    if (state.phase === 'lobby') {
      lastPresentId = '';
      confettiStarted = false;
      stopConfetti();
      renderLobby();
    } else if (state.phase === 'drawing') {
      lastPresentId = '';
      renderDraw();
    } else if (state.phase === 'presenting') {
      renderPresent();
    } else if (state.phase.startsWith('auction-')) {
      lastPresentId = '';
      renderAuction();
    } else if (state.phase === 'rating') {
      renderRating();
      if (lastPhase !== 'rating' && !confettiStarted) {
        confettiStarted = true;
        startConfetti();
      }
    }

    lastPhase = state.phase;
  }

  function renderLobby() {
    $('pin-huge').innerHTML = pinMarkup(state.pin);
    const count = state.players.filter((player) => player.connected).length;
    $('player-count').textContent = count;
    $('start-hint').textContent =
      count < 2
        ? 'Нужно минимум 2 игрока — позовите кого-нибудь'
        : 'Можно начинать. Игроки останутся в комнате и после игры.';

    if (state.qr) {
      $('qr-img').src = state.qr;
      $('qr-img').hidden = false;
    } else {
      $('qr-img').hidden = true;
    }

    const nextKnown = new Set();
    const html = state.players
      .map((player) => {
        nextKnown.add(player.id);
        const isNew = !knownPlayers.has(player.id);
        return `<div class="bauble ${isNew ? 'is-new' : ''} ${player.connected ? '' : 'is-off'}">
          <span class="bauble__ava">${player.avatar}</span>
          <span class="bauble__name">${escapeHtml(player.name)}</span>
          <span class="bauble__bal">❄️ ${player.balance}</span>
        </div>`;
      })
      .join('');
    knownPlayers = nextKnown;

    $('host-players').innerHTML =
      html || '<p class="garland__empty">Пока никого. Покажите гостям QR-код.</p>';

    $('btn-start-chimera').disabled = !state.canPlay;
    $('btn-start-auction').disabled = !state.canPlay;
    $('btn-start-chimera').textContent = 'Запустить';
    $('btn-start-auction').textContent = 'Запустить';

    const select = $('host-duration');
    if (document.activeElement !== select) {
      select.value = String(state.settings.drawSeconds);
    }
  }

  function renderDraw() {
    const drawing = state.drawing;
    const artists = state.players.filter((player) => player.inRound).length;

    $('draw-title').textContent = drawing && drawing.closing
      ? 'Время вышло — собираем монстров'
      : 'Половина монстра — уже искусство';

    $('draw-sub').textContent = drawing
      ? `${drawing.ready} из ${drawing.total} деталей готово · ${artists} ${plural(artists, 'художник', 'художника', 'художников')}`
      : '';

    $('btn-enddraw').disabled = Boolean(drawing && drawing.closing);

    $('blueprints').innerHTML = (drawing && drawing.blueprints ? drawing.blueprints : [])
      .map(
        (blueprint, index) => `<div class="blueprint">
          <div class="blueprint__parts">
            ${blueprint.parts
              .map(
                (part) => `<div class="bp-part ${part.ready ? 'is-ready' : ''}">
                  <span class="bp-part__role">${part.roleLabel}</span>
                  <span class="bp-part__author">${part.avatar} ${escapeHtml(part.author)}</span>
                  ${
                    part.ready
                      ? '<span class="bp-part__check" aria-label="готово">✓</span>'
                      : part.connected
                        ? '<span class="bp-part__dots">рисует…</span>'
                        : '<span class="bp-part__dots">офлайн</span>'
                  }
                </div>`
              )
              .join('')}
          </div>
          <span class="blueprint__label">Персонаж ${index + 1}</span>
        </div>`
      )
      .join('');
  }

  function renderPresent() {
    const presentation = state.presentation;
    if (!presentation) return;

    $('pres-index').textContent = presentation.index + 1;
    $('pres-total').textContent = presentation.total;
    $('plaque-no').textContent = String(presentation.index + 1).padStart(2, '0');

    $('pres-dots').innerHTML = Array.from({ length: presentation.total })
      .map(
        (_, index) =>
          `<i class="${index === presentation.index ? 'is-current' : ''} ${
            index < presentation.index ? 'is-done' : ''
          }"></i>`
      )
      .join('');

    if (lastPresentId !== presentation.character.id) {
      lastPresentId = presentation.character.id;
      const stage = $('collage');
      stage.innerHTML = collageMarkup(presentation.character);
      stage.classList.remove('is-pop');
      void stage.offsetWidth;
      stage.classList.add('is-pop');

      $('present-meta').innerHTML = presentation.character.parts
        .map(
          (part) => `<div class="meta-part meta-part--${part.role}">
            <span class="meta-part__role">${part.roleLabel}</span>
            <p class="meta-part__task">«${escapeHtml(part.task)}»</p>
            <span class="meta-part__author">${part.avatar} ${escapeHtml(part.author)}</span>
          </div>`
        )
        .join('');

      requestAnimationFrame(layoutCollages);
    }

    $('btn-next').textContent =
      presentation.index + 1 >= presentation.total ? 'К итогам' : 'Дальше';

    $('present-note').textContent =
      presentation.total === 1
        ? 'Голосуйте на телефонах: 1–5 звёзд. В этом раунде можно голосовать за себя.'
        : 'Голосуйте на телефонах: 1–5 звёзд. За своего персонажа нельзя.';

    renderVoteMeter();
  }

  function renderVoteMeter() {
    const presentation = state && state.presentation;
    if (!presentation) return;
    $('votes-count').textContent = presentation.votesCast;
    $('votes-total').textContent = presentation.eligible;
    const percent = presentation.eligible
      ? Math.min(100, Math.round((presentation.votesCast / presentation.eligible) * 100))
      : 0;
    $('votes-bar').style.width = `${percent}%`;
  }

  /* ---------- хост: аукцион ---------- */

  function renderAuction() {
    const auction = state.auction;
    if (!auction) return;

    const stage = state.phase.replace('auction-', '');
    $('a-h-kicker').textContent = `Лот ${auction.round} из ${auction.total}`;
    $('a-h-title').textContent =
      stage === 'lot' ? 'Закрытая коробка' : stage === 'bidding' ? 'Торги идут' : 'Коробка открыта';
    $('a-h-sub').textContent =
      stage === 'lot'
        ? 'Что внутри — не знает никто. Даже ведущий.'
        : stage === 'bidding'
          ? 'Игроки поднимают ставки на телефонах.'
          : 'Смотрим, что было внутри.';

    $('a-h-waiting').hidden = stage !== 'lot';
    $('a-h-bidding').hidden = stage !== 'bidding';
    $('a-h-reveal').hidden = stage !== 'reveal';

    const lot = auction.lot;
    if (lot) {
      $('a-h-box-no').textContent = `№ ${lot.boxNo}`;
      $('a-h-box-emoji').textContent = lot.emoji || '🎁';
      $('a-h-lot-title').textContent = lot.title;
      $('a-h-lot-clue').textContent = lot.clue;
    }

    const box = $('a-h-box');
    box.classList.toggle('is-open', stage === 'reveal');
    $('a-h-prize').hidden = stage !== 'reveal';

    if (stage === 'bidding') {
      $('a-h-bid').textContent = auction.bid;
      const leader = auction.leader;
      $('a-h-leader').innerHTML = leader
        ? `Лидирует ${leader.avatar} ${escapeHtml(leader.name)}`
        : 'Ставок пока нет';
      $('a-h-bids').textContent = `${auction.bidsCount} ${plural(
        auction.bidsCount,
        'ставка',
        'ставки',
        'ставок'
      )}`;
    }

    if (stage === 'reveal' && auction.reveal) {
      const reveal = auction.reveal;
      const prize = reveal.prize;
      $('a-h-prize-emoji').textContent = prize.emoji;
      $('a-h-prize-title').textContent = prize.title;
      $('a-h-prize-text').textContent = prize.text;
      const value = $('a-h-prize-value');
      if (prize.type === 'chaos') {
        value.textContent = 'ХАОС';
        value.className = 'a-h-prize__value is-chaos';
      } else {
        value.textContent = `${prize.value > 0 ? '+' : ''}${prize.value} ❄️`;
        value.className = `a-h-prize__value ${prize.value >= 0 ? 'is-plus' : 'is-minus'}`;
      }

      const winner = reveal.winner;
      $('a-h-winner').innerHTML = winner
        ? `${winner.avatar} ${escapeHtml(winner.name)} забирает лот за ${reveal.paid} ❄️`
        : 'Никто не рискнул — коробка осталась закрытой.';
      $('a-h-effect').textContent = reveal.effectText || '';
      $('a-h-effect').hidden = !reveal.effectText;

      const delta = reveal.winnerDelta;
      $('a-h-delta').textContent = winner
        ? `Итог победителя: ${delta >= 0 ? '+' : ''}${delta} ❄️ · баланс ${reveal.balanceAfter} ❄️`
        : '';
      $('a-h-delta').className = `a-h-delta ${delta > 0 ? 'is-plus' : delta < 0 ? 'is-minus' : ''}`;
      $('a-h-delta').hidden = !winner;

      $('btn-auction-next').textContent =
        auction.round >= auction.total ? 'К общему зачёту' : 'Следующий лот';
    }

    $('a-h-history').innerHTML = auction.history && auction.history.length
      ? auction.history
          .map((item) => {
            const deltaClass = item.winnerDelta > 0 ? 'is-plus' : item.winnerDelta < 0 ? 'is-minus' : '';
            return `<div class="a-h-history__row">
              <span class="a-h-history__no">№ ${item.boxNo}</span>
              <span class="a-h-history__emoji">${item.contentEmoji}</span>
              <span class="a-h-history__title">${escapeHtml(item.contentTitle)}</span>
              <span class="a-h-history__winner">${item.winnerName ? `${item.winnerAvatar} ${escapeHtml(item.winnerName)}` : 'без победителя'}</span>
              <span class="a-h-history__paid">${item.paid} ❄️</span>
              <b class="a-h-history__delta ${deltaClass}">${item.winnerDelta >= 0 ? '+' : ''}${item.winnerDelta}</b>
            </div>`;
          })
          .join('')
      : '<p class="a-h-history__empty">История лотов появится здесь.</p>';
  }

  /* ---------- хост: общий зачёт ---------- */

  function renderRating() {
    const rating = state.rating;
    if (!rating) return;

    const total = rating.standings.reduce((sum, player) => sum + player.balance, 0);
    $('r-h-title').textContent = rating.gameTitle;
    $('r-h-sub').textContent = `${rating.standings.length} ${plural(
      rating.standings.length,
      'игрок',
      'игрока',
      'игроков'
    )} · ${total} ❄️ · баланс сохранён`;
    $('r-h-count').textContent = rating.standings.length;

    const top = rating.standings.slice(0, 3);
    const order = top.length >= 3
      ? [top[1], top[0], top[2]]
      : top.length === 2
        ? [top[1], top[0]]
        : top;
    $('r-h-podium').innerHTML = order
      .map((player) => {
        const deltaClass = player.delta > 0 ? 'is-plus' : player.delta < 0 ? 'is-minus' : '';
        return `<div class="r-h-podium__col r-h-podium__col--${player.place}">
          <span class="r-h-podium__place">${player.place}</span>
          <span class="r-h-podium__ava">${player.avatar}</span>
          <b class="r-h-podium__name">${escapeHtml(player.name)}</b>
          <span class="r-h-podium__bal">❄️ ${player.balance}</span>
          <span class="r-h-podium__delta ${deltaClass}">${player.delta >= 0 ? '+' : ''}${player.delta} за игру</span>
          <div class="r-h-podium__base" aria-hidden="true"></div>
        </div>`;
      })
      .join('');

    if (rating.game === 'chimera') {
      const entries = (rating.chimera && rating.chimera.entries ? rating.chimera.entries : [])
        .filter((entry) => entry.place <= 3);
      $('r-h-game').innerHTML = `<div class="r-h-game__head">
        <span class="eyebrow">Персонажи-победители</span>
        <p>Бонус получает каждый автор персонажа.</p>
      </div>
      <div class="r-h-chars">
        ${entries
          .map((entry) => {
            const authors = entry.character.parts
              .map((part) => `${part.avatar} ${escapeHtml(part.author)}`)
              .join(' · ');
            return `<article class="r-h-char r-h-char--${entry.place}">
              <div class="r-h-char__stage collage-fit">${collageMarkup(entry.character)}</div>
              <div class="r-h-char__info">
                <b>${entry.place} место · ${entry.average.toFixed(1)}</b>
                <span>${entry.votes} ${plural(entry.votes, 'голос', 'голоса', 'голосов')} · +${entry.reward} ❄️</span>
                <p>${authors}</p>
              </div>
            </article>`;
          })
          .join('')}
      </div>`;
    } else {
      const history = rating.auction && rating.auction.history ? rating.auction.history : [];
      const best = rating.auction ? rating.auction.biggestWin : null;
      const worst = rating.auction ? rating.auction.biggestLoss : null;
      $('r-h-game').innerHTML = `<div class="r-h-game__head">
        <span class="eyebrow">История аукциона</span>
        <p>${history.length} ${plural(history.length, 'лот', 'лота', 'лотов')} · ставки и сюрпризы</p>
      </div>
      <div class="r-h-history">
        ${history
          .map((item) => {
            const deltaClass = item.winnerDelta > 0 ? 'is-plus' : item.winnerDelta < 0 ? 'is-minus' : '';
            return `<div class="r-h-history__row">
              <span class="r-h-history__no">№ ${item.boxNo}</span>
              <span class="r-h-history__emoji">${item.contentEmoji}</span>
              <span class="r-h-history__title">${escapeHtml(item.contentTitle)}</span>
              <span class="r-h-history__winner">${item.winnerName ? `${item.winnerAvatar} ${escapeHtml(item.winnerName)}` : 'без победителя'}</span>
              <b class="r-h-history__delta ${deltaClass}">${item.winnerDelta >= 0 ? '+' : ''}${item.winnerDelta}</b>
            </div>`;
          })
          .join('')}
      </div>
      <div class="r-h-game__stats">
        ${best ? `<span class="is-plus">🏆 ${best.avatar} ${escapeHtml(best.name)}: +${best.delta} ❄️</span>` : ''}
        ${worst ? `<span class="is-minus">💸 ${worst.avatar} ${escapeHtml(worst.name)}: ${worst.delta} ❄️</span>` : ''}
      </div>`;
    }

    $('r-h-list').innerHTML = rating.standings
      .map((player) => {
        const deltaClass = player.delta > 0 ? 'is-plus' : player.delta < 0 ? 'is-minus' : '';
        return `<div class="r-h-line">
          <b class="r-h-line__place">${player.place}</b>
          <span class="r-h-line__ava">${player.avatar}</span>
          <span class="r-h-line__name">${escapeHtml(player.name)}</span>
          <span class="r-h-line__delta ${deltaClass}">${player.delta >= 0 ? '+' : ''}${player.delta}</span>
          <b class="r-h-line__bal">❄️ ${player.balance}</b>
        </div>`;
      })
      .join('');

    requestAnimationFrame(() => {
      layoutCollages();
      requestAnimationFrame(layoutCollages);
    });
  }

  /* ---------- таймер ---------- */

  function startTicker() {
    setInterval(() => {
      if (!state) return;
      const now = Date.now() + serverOffset;

      if (state.phase === 'drawing' && state.drawing) {
        const left = Math.max(0, state.drawing.endsAt - now);
        const clock = $('draw-clock-h');
        clock.textContent = fmtClock(left);
        clock.classList.toggle('is-urgent', left <= 10000);
      }

      if (state.phase.startsWith('auction-') && state.auction) {
        const left = Math.max(0, state.auction.endsAt - now);
        $('a-h-clock').textContent = fmtClock(left);
        $('a-h-clock').classList.toggle('is-urgent', left <= 5000);
        $('a-h-clock-label').textContent =
          state.phase === 'auction-lot'
            ? 'до торгов'
            : state.phase === 'auction-bidding'
              ? 'до конца торгов'
              : 'до следующего лота';
      }
    }, 250);
  }

  /* ---------- конфетти ---------- */

  function startConfetti() {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const canvas = $('confetti');
    const ctx = canvas.getContext('2d');
    const colors = ['#ff4d6d', '#ffd166', '#5ff0c0', '#8fd8ff', '#c3a6ff', '#ff9f5a'];
    let width = 0;
    let height = 0;
    let dpr = 1;
    const pieces = [];

    function resize() {
      dpr = Math.min(2, window.devicePixelRatio || 1);
      width = window.innerWidth;
      height = window.innerHeight;
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    resize();

    for (let i = 0; i < 180; i += 1) {
      pieces.push({
        x: Math.random() * width,
        y: -20 - Math.random() * height * 0.6,
        w: 6 + Math.random() * 8,
        h: 9 + Math.random() * 10,
        vx: -35 + Math.random() * 70,
        vy: 70 + Math.random() * 130,
        rot: Math.random() * Math.PI,
        vr: -3 + Math.random() * 6,
        color: colors[i % colors.length],
      });
    }

    const started = performance.now();
    let last = started;
    cancelAnimationFrame(confettiRaf);

    function frame(time) {
      const dt = Math.min(40, time - last) / 1000;
      last = time;
      ctx.clearRect(0, 0, width, height);

      for (const piece of pieces) {
        piece.x += piece.vx * dt;
        piece.y += piece.vy * dt;
        piece.rot += piece.vr * dt;
        piece.vy += 40 * dt;
        if (piece.y > height + 30) {
          piece.y = -20;
          piece.x = Math.random() * width;
          piece.vy = 70 + Math.random() * 110;
        }
        ctx.save();
        ctx.translate(piece.x, piece.y);
        ctx.rotate(piece.rot);
        ctx.fillStyle = piece.color;
        ctx.fillRect(-piece.w / 2, -piece.h / 2, piece.w, piece.h);
        ctx.restore();
      }

      if (time - started < 9000 && state && state.phase === 'rating') {
        confettiRaf = requestAnimationFrame(frame);
      } else {
        ctx.clearRect(0, 0, width, height);
      }
    }

    confettiRaf = requestAnimationFrame(frame);
  }

  function stopConfetti() {
    cancelAnimationFrame(confettiRaf);
    const canvas = $('confetti');
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }

  /* ---------- оверлей ---------- */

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
    snow.resume();
  }
})();
