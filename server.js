'use strict';

const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');
const QRCode = require('qrcode');
const { Server } = require('socket.io');
const engine = require('./game/engine');

const START_PORT = Number(process.env.PORT) || 3000;
const MAX_PORT_TRIES = 12;
const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '')
  .trim()
  .replace(/\/+$/, '');
const PUBLIC_JOIN_QUERY = (process.env.PUBLIC_JOIN_QUERY || '')
  .trim()
  .replace(/^[?&]+/, '');
const ROOM_LIMIT = 300;
const ROOM_TTL_MS = 45 * 60 * 1000;

const rooms = new Map();
let activePort = START_PORT;

function lanAddresses() {
  const result = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const item of list || []) {
      if (item.family === 'IPv4' && !item.internal) {
        result.push({ name, address: item.address });
      }
    }
  }
  return result;
}

function ipScore(address) {
  if (address.startsWith('192.168.')) return 4;
  if (address.startsWith('10.')) return 3;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) return 2;
  return 1;
}

function primaryAddress() {
  const list = lanAddresses().sort((a, b) => ipScore(b.address) - ipScore(a.address));
  return list[0] ? list[0].address : '127.0.0.1';
}

function baseUrl() {
  return PUBLIC_URL || `http://${primaryAddress()}:${activePort}`;
}

const app = express();
app.disable('x-powered-by');
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'], maxAge: 0 }));

app.get('/api/config', (req, res) => {
  res.json({
    port: activePort,
    baseUrl: baseUrl(),
    addresses: lanAddresses(),
    publicUrl: PUBLIC_URL || null,
  });
});

app.get('/health', (req, res) => {
  res.json({ ok: true, rooms: rooms.size, uptime: Math.round(process.uptime()) });
});

const server = http.createServer(app);
const io = new Server(server, {
  path: '/realtime',
  maxHttpBufferSize: 1e7,
  pingInterval: 12000,
  pingTimeout: 24000,
});

function channel(pin) {
  return `room:${pin}`;
}

async function decorateRoom(room) {
  const joinQuery = PUBLIC_JOIN_QUERY ? `&${PUBLIC_JOIN_QUERY}` : '';
  room.joinUrl = `${baseUrl()}/?room=${room.pin}${joinQuery}`;
  try {
    room.qr = await QRCode.toDataURL(room.joinUrl, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 640,
      color: { dark: '#101828', light: '#ffffff' },
    });
  } catch (error) {
    console.error('QR-код не сгенерирован:', error.message);
    room.qr = null;
  }
}

function sendHost(room) {
  if (!room || !room.hostSocketId) return;
  io.to(room.hostSocketId).emit('host:state', engine.hostState(room));
}

function sendPlayer(room, playerId) {
  const player = room.players.get(playerId);
  if (!player || !player.socketId) return;
  const snapshot = engine.playerState(room, playerId);
  if (snapshot) io.to(player.socketId).emit('player:state', snapshot);
}

function sendPlayers(room) {
  for (const player of room.players.values()) {
    if (player.socketId) sendPlayer(room, player.id);
  }
}

function sendAll(room) {
  sendHost(room);
  sendPlayers(room);
}

function clearTimer(room, key) {
  if (room.timers[key]) {
    clearTimeout(room.timers[key]);
    room.timers[key] = null;
  }
}

function clearTimers(room) {
  Object.keys(room.timers).forEach((key) => clearTimer(room, key));
}

function setTimer(room, key, ms, callback) {
  clearTimer(room, key);
  room.timers[key] = setTimeout(() => {
    room.timers[key] = null;
    callback();
  }, Math.max(0, ms));
}

function handle(socket, event, handler) {
  socket.on(event, (...args) => {
    let ack = null;
    if (typeof args[args.length - 1] === 'function') {
      ack = args.pop();
    }
    const payload = args.length ? args[0] : {};
    let replied = false;
    const reply = (data) => {
      if (replied) return;
      replied = true;
      if (typeof ack !== 'function') return;
      try {
        ack(data);
      } catch (error) {
        console.error('ack error:', error);
      }
    };
    Promise.resolve()
      .then(() => handler(payload, reply))
      .catch((error) => {
        console.error(`[${event}]`, error);
        reply({ ok: false, reason: 'Ошибка на сервере' });
      });
  });
}

function roomOf(socket) {
  return rooms.get(socket.data.roomPin) || null;
}

function hostRoomOf(socket) {
  const room = roomOf(socket);
  if (!room) return null;
  if (socket.data.role !== 'host') return null;
  if (room.hostSocketId !== socket.id) return null;
  return room;
}

function attachHost(socket, room) {
  if (room.hostSocketId && room.hostSocketId !== socket.id) {
    io.to(room.hostSocketId).emit('host:replaced');
  }
  room.hostSocketId = socket.id;
  socket.data.role = 'host';
  socket.data.roomPin = room.pin;
  socket.join(channel(room.pin));
  room.lastActivity = Date.now();
}

function closeRoom(room, reason) {
  if (!room) return;
  clearTimers(room);
  rooms.delete(room.pin);
  io.to(channel(room.pin)).emit('room:closed', {
    pin: room.pin,
    reason: reason || 'Комната закрыта',
  });
  io.socketsLeave(channel(room.pin));
}

function closeDrawing(room, reason) {
  if (!room || room.phase !== 'drawing' || room.finishing) return;
  room.finishing = true;
  clearTimer(room, 'draw');
  if (reason !== 'all') {
    io.to(channel(room.pin)).emit('draw:timeup', { reason });
  }
  sendHost(room);
  setTimer(room, 'advance', 1700, () => {
    if (room.phase !== 'drawing') return;
    engine.finalizeDrawing(room);
    room.finishing = false;
    openPresentation(room);
  });
}

function openPresentation(room) {
  if (!room) return;
  clearTimer(room, 'present');
  clearTimer(room, 'advance');

  const result = engine.openNextCharacter(room);
  sendAll(room);

  if (result.done) return;

  const index = room.presentation.index;
  setTimer(room, 'present', room.presentation.endsAt - Date.now(), () => {
    if (room.phase === 'presenting' && room.presentation.index === index) {
      openPresentation(room);
    }
  });

  const character = room.characters[index];
  if (character && engine.eligibleVoters(room, character).length === 0) {
    setTimer(room, 'advance', 3200, () => {
      if (room.phase === 'presenting' && room.presentation.index === index) {
        openPresentation(room);
      }
    });
  }
}

function scheduleAuctionStage(room) {
  if (!room) return;
  clearTimer(room, 'auction');
  if (!room.auction) return;

  const left = Math.max(0, room.auction.endsAt - Date.now());

  if (room.phase === 'auction-lot') {
    setTimer(room, 'auction', left, () => {
      if (room.phase !== 'auction-lot') return;
      engine.startAuctionBidding(room);
      scheduleAuctionStage(room);
      sendAll(room);
    });
    return;
  }

  if (room.phase === 'auction-bidding') {
    setTimer(room, 'auction', left, () => {
      if (room.phase !== 'auction-bidding') return;
      engine.finishAuctionBidding(room);
      scheduleAuctionStage(room);
      sendAll(room);
    });
    return;
  }

  if (room.phase === 'auction-reveal') {
    setTimer(room, 'auction', left, () => {
      if (room.phase !== 'auction-reveal') return;
      engine.nextAuctionLot(room);
      scheduleAuctionStage(room);
      sendAll(room);
    });
  }
}

async function createRoomForSocket(socket, drawSeconds, reply) {
  if (rooms.size >= ROOM_LIMIT) {
    reply({ ok: false, reason: 'Слишком много комнат. Подождите немного.' });
    return;
  }

  const role = socket.data.role;
  if (role === 'host' && socket.data.roomPin) {
    closeRoom(rooms.get(socket.data.roomPin), 'Ведущий создал новую комнату');
  }

  const room = engine.createRoom(rooms, { drawSeconds });
  rooms.set(room.pin, room);
  await decorateRoom(room);
  attachHost(socket, room);
  reply({
    ok: true,
    pin: room.pin,
    hostToken: room.hostToken,
    state: engine.hostState(room),
  });
}

io.on('connection', (socket) => {
  handle(socket, 'host:create', async (payload, reply) => {
    await createRoomForSocket(socket, payload && payload.drawSeconds, reply);
  });

  handle(socket, 'host:rejoin', async (payload, reply) => {
    const pin = String((payload && payload.pin) || '');
    const token = String((payload && payload.hostToken) || '');
    const room = rooms.get(pin);

    if (!room) {
      reply({ ok: false, reason: 'Комната не найдена — возможно, сервер перезапускался' });
      return;
    }
    if (!token || token !== room.hostToken) {
      reply({ ok: false, reason: 'Нет доступа к этой комнате' });
      return;
    }

    if (!room.qr) await decorateRoom(room);
    attachHost(socket, room);
    reply({ ok: true, state: engine.hostState(room) });
    sendHost(room);
  });

  handle(socket, 'host:start-chimera', (payload, reply) => {
    const room = hostRoomOf(socket);
    if (!room) {
      reply({ ok: false, reason: 'Комната не найдена' });
      return;
    }
    if (payload && payload.drawSeconds !== undefined) {
      room.settings.drawSeconds = engine.normalizeDrawSeconds(payload.drawSeconds);
    }

    const result = engine.startChimera(room);
    if (result.error) {
      reply({ ok: false, reason: result.error });
      return;
    }

    clearTimers(room);
    setTimer(room, 'draw', room.settings.drawSeconds * 1000 + 300, () => {
      closeDrawing(room, 'timeout');
    });

    reply({ ok: true, characters: result.characters });
    sendAll(room);
  });

  handle(socket, 'host:start-auction', (payload, reply) => {
    const room = hostRoomOf(socket);
    if (!room) {
      reply({ ok: false, reason: 'Комната не найдена' });
      return;
    }

    const result = engine.startAuction(room);
    if (result.error) {
      reply({ ok: false, reason: result.error });
      return;
    }

    clearTimers(room);
    scheduleAuctionStage(room);
    reply({ ok: true });
    sendAll(room);
  });

  handle(socket, 'host:auction-skip', (payload, reply) => {
    const room = hostRoomOf(socket);
    if (!room || !room.auction) {
      reply({ ok: false, reason: 'Аукцион не запущен' });
      return;
    }

    if (room.phase === 'auction-lot') {
      engine.startAuctionBidding(room);
    } else if (room.phase === 'auction-bidding') {
      engine.finishAuctionBidding(room);
    } else if (room.phase === 'auction-reveal') {
      engine.nextAuctionLot(room);
    } else {
      reply({ ok: false, reason: 'Сейчас нечего переключать' });
      return;
    }

    scheduleAuctionStage(room);
    reply({ ok: true });
    sendAll(room);
  });

  handle(socket, 'host:enddraw', (payload, reply) => {
    const room = hostRoomOf(socket);
    if (!room) {
      reply({ ok: false, reason: 'Комната не найдена' });
      return;
    }
    if (room.phase !== 'drawing') {
      reply({ ok: false, reason: 'Сейчас никто не рисует' });
      return;
    }
    closeDrawing(room, 'host');
    reply({ ok: true });
  });

  handle(socket, 'host:next', (payload, reply) => {
    const room = hostRoomOf(socket);
    if (!room) {
      reply({ ok: false, reason: 'Комната не найдена' });
      return;
    }
    if (room.phase !== 'presenting') {
      reply({ ok: false, reason: 'Сейчас нечего пропускать' });
      return;
    }
    openPresentation(room);
    reply({ ok: true });
  });

  handle(socket, 'host:menu', (payload, reply) => {
    const room = hostRoomOf(socket);
    if (!room) {
      reply({ ok: false, reason: 'Комната не найдена' });
      return;
    }
    if (room.phase !== 'rating') {
      reply({ ok: false, reason: 'Сначала завершите игру' });
      return;
    }
    clearTimers(room);
    engine.resetToLobby(room);
    reply({ ok: true });
    sendAll(room);
  });

  handle(socket, 'host:new-room', async (payload, reply) => {
    const current = roomOf(socket);
    if (socket.data.role !== 'host' || !current) {
      reply({ ok: false, reason: 'Нет активной комнаты' });
      return;
    }
    const drawSeconds = current.settings.drawSeconds;
    closeRoom(current, 'Ведущий открыл новую комнату');
    await createRoomForSocket(socket, drawSeconds, reply);
  });

  handle(socket, 'player:join', (payload, reply) => {
    const pin = String((payload && payload.pin) || '');
    const room = rooms.get(pin);
    if (!room) {
      reply({ ok: false, reason: 'Комната не найдена. Проверьте PIN.' });
      return;
    }
    if (room.phase !== 'lobby') {
      reply({ ok: false, reason: 'Игра уже началась. Дождитесь возвращения в меню.' });
      return;
    }
    if (socket.data.role === 'player' && socket.data.roomPin === pin && socket.data.playerId) {
      reply({ ok: false, reason: 'Вы уже в этой комнате' });
      return;
    }

    const result = engine.addPlayer(room, payload || {});
    if (result.error) {
      reply({ ok: false, reason: result.error });
      return;
    }

    const player = result.player;
    if (socket.data.role === 'player' && socket.data.roomPin) {
      const previous = rooms.get(socket.data.roomPin);
      if (previous && previous.players.has(socket.data.playerId)) {
        const oldPlayer = previous.players.get(socket.data.playerId);
        if (oldPlayer.socketId === socket.id) {
          oldPlayer.connected = false;
          oldPlayer.socketId = null;
        }
      }
    }

    player.connected = true;
    player.socketId = socket.id;
    socket.data.role = 'player';
    socket.data.roomPin = room.pin;
    socket.data.playerId = player.id;
    socket.join(channel(room.pin));

    reply({
      ok: true,
      playerId: player.id,
      state: engine.playerState(room, player.id),
    });
    sendHost(room);
    sendPlayers(room);
  });

  handle(socket, 'player:rejoin', (payload, reply) => {
    const pin = String((payload && payload.pin) || '');
    const playerId = String((payload && payload.playerId) || '');
    const room = rooms.get(pin);
    if (!room) {
      reply({ ok: false, reason: 'Комната не найдена' });
      return;
    }
    const player = room.players.get(playerId);
    if (!player) {
      reply({ ok: false, reason: 'Игрок не найден в этой комнате' });
      return;
    }
    if (player.socketId && player.socketId !== socket.id) {
      io.to(player.socketId).emit('session:replaced');
    }

    player.connected = true;
    player.socketId = socket.id;
    socket.data.role = 'player';
    socket.data.roomPin = room.pin;
    socket.data.playerId = player.id;
    socket.join(channel(room.pin));

    const snapshot = engine.playerState(room, player.id);
    reply({ ok: true, state: snapshot });
    sendHost(room);
    sendPlayers(room);
  });

  handle(socket, 'player:submit', (payload, reply) => {
    const room = roomOf(socket);
    if (!room || socket.data.role !== 'player') {
      reply({ ok: false, reason: 'Комната не найдена' });
      return;
    }
    const image = payload && payload.image;
    const result = engine.submitPart(room, socket.data.playerId, image);
    if (!result.ok) {
      reply(result);
      return;
    }

    reply({ ok: true });
    sendPlayer(room, socket.data.playerId);
    sendHost(room);

    if (result.allSubmitted) closeDrawing(room, 'all');
  });

  handle(socket, 'player:vote', (payload, reply) => {
    const room = roomOf(socket);
    if (!room || socket.data.role !== 'player') {
      reply({ ok: false, reason: 'Комната не найдена' });
      return;
    }

    const result = engine.castVote(
      room,
      socket.data.playerId,
      payload && payload.characterId,
      payload && payload.score
    );
    if (!result.ok) {
      reply(result);
      return;
    }

    reply({ ok: true, score: result.score });
    if (room.hostSocketId) {
      io.to(room.hostSocketId).emit('host:votes', {
        characterId: payload.characterId,
        votesCast: result.votesCast,
        eligible: result.eligible,
      });
    }

    if (result.allVoted) {
      const index = room.presentation.index;
      setTimer(room, 'advance', 2000, () => {
        if (room.phase === 'presenting' && room.presentation.index === index) {
          openPresentation(room);
        }
      });
    }
  });

  handle(socket, 'auction:bid', (payload, reply) => {
    const room = roomOf(socket);
    if (!room || socket.data.role !== 'player') {
      reply({ ok: false, reason: 'Комната не найдена' });
      return;
    }

    const result = engine.placeAuctionBid(room, socket.data.playerId, payload || {});
    if (!result.ok) {
      reply(result);
      return;
    }

    reply({ ok: true, amount: result.amount });
    if (result.extended) scheduleAuctionStage(room);
    sendAll(room);
  });

  socket.on('disconnect', () => {
    const room = roomOf(socket);
    if (!room) return;

    if (socket.data.role === 'host' && room.hostSocketId === socket.id) {
      room.hostSocketId = null;
    }

    if (socket.data.role === 'player' && socket.data.playerId) {
      const player = room.players.get(socket.data.playerId);
      if (player && player.socketId === socket.id) {
        player.connected = false;
        player.socketId = null;
      }
    }

    room.lastActivity = Date.now();
    sendHost(room);
    sendPlayers(room);
  });
});

setInterval(() => {
  const now = Date.now();
  for (const [pin, room] of rooms) {
    const hasPlayers = [...room.players.values()].some((player) => player.connected);
    if (!room.hostSocketId && !hasPlayers && now - room.lastActivity > ROOM_TTL_MS) {
      clearTimers(room);
      rooms.delete(pin);
      io.socketsLeave(channel(pin));
    }
  }
}, 60_000).unref();

function banner() {
  const url = baseUrl();
  const addresses = lanAddresses();
  const line = '='.repeat(64);
  console.log('');
  console.log(line);
  console.log('  ЧЕПУХА · новогодняя вечеринка');
  console.log(line);
  console.log(`  Большой экран:  ${url}/host`);
  console.log(`  Телефоны:       ${url}`);
  console.log('');
  if (PUBLIC_URL) {
    console.log(`  Адрес из PUBLIC_URL: ${PUBLIC_URL}`);
  } else if (addresses.length > 1) {
    console.log('  Найдены сетевые адреса:');
    for (const item of addresses) {
      console.log(`    - ${item.address} (${item.name})`);
    }
    console.log('  Если телефоны не подключаются, задайте PUBLIC_URL.');
  }
  if (!PUBLIC_URL && primaryAddress() === '127.0.0.1') {
    console.log('  [!] Локальная сеть не найдена. Телефоны смогут зайти только по IP.');
  }
  console.log('');
  console.log('  Откройте адрес большого экрана — QR появится сам.');
  console.log('  Остановка: Ctrl+C');
  console.log(line);
  console.log('');
}

function start(port, triesLeft) {
  activePort = port;
  const onError = (error) => {
    if (error.code === 'EADDRINUSE' && triesLeft > 0) {
      console.log(`[i] Порт ${port} занят, пробую ${port + 1}…`);
      start(port + 1, triesLeft - 1);
      return;
    }
    console.error('Не удалось запустить сервер:', error.message);
    process.exit(1);
  };

  server.once('error', onError);
  server.listen(port, '0.0.0.0', () => {
    server.removeListener('error', onError);
    activePort = port;
    banner();
  });
}

process.on('SIGINT', () => {
  console.log('\nЗакрываю сервер…');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 800);
});

start(START_PORT, MAX_PORT_TRIES);
