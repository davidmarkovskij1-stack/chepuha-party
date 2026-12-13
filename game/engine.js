'use strict';

const crypto = require('crypto');
const { AVATARS, ROLE_META, TASKS, AUCTION_BY_TYPE } = require('./prompts');

const MIN_PLAYERS = 2;
const MAX_PLAYERS = 16;
const DRAW_OPTIONS = [60, 75, 90];
const PRESENT_MS = 22000;
const START_BALANCE = 1000;
const CHIMERA_BONUSES = [500, 300, 150];
const AUCTION_ROUNDS = 8;
const AUCTION_LOT_MS = 6000;
const AUCTION_BID_MS = 25000;
const AUCTION_REVEAL_MS = 12000;
const ANTI_SNIPE_MS = 5000;

function uid(bytes = 8) {
  return crypto.randomBytes(bytes).toString('hex');
}

function shuffle(list) {
  const copy = list.slice();
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function normalizeDrawSeconds(value) {
  const number = Number(value);
  return DRAW_OPTIONS.includes(number) ? number : 90;
}

function normalizeName(raw) {
  const chars = Array.from(String(raw == null ? '' : raw))
    .filter((char) => char >= ' ' && char !== '\u007f');
  return chars.join('').replace(/\s+/g, ' ').trim().slice(0, 18);
}

function sanitizeAvatar(raw) {
  if (AVATARS.includes(raw)) return raw;
  return AVATARS[Math.floor(Math.random() * AVATARS.length)];
}

function createRoom(rooms, options = {}) {
  let pin = '';
  let guard = 0;
  do {
    pin = String(1000 + Math.floor(Math.random() * 9000));
    guard += 1;
  } while (rooms.has(pin) && guard < 5000);

  return {
    pin,
    hostToken: uid(16),
    hostSocketId: null,
    createdAt: Date.now(),
    lastActivity: Date.now(),
    phase: 'lobby',
    game: 'none',
    round: 0,
    settings: { drawSeconds: normalizeDrawSeconds(options.drawSeconds) },
    players: new Map(),
    characters: [],
    assignments: new Map(),
    votes: new Map(),
    presentation: { index: -1, openedAt: 0, endsAt: 0 },
    results: null,
    rating: null,
    auction: null,
    rewardsApplied: false,
    joinUrl: '',
    qr: null,
    phaseEndsAt: 0,
    finishing: false,
    timers: {},
  };
}

function addPlayer(room, data) {
  if (room.players.size >= MAX_PLAYERS) {
    return { error: 'Комната переполнена: максимум 16 игроков' };
  }
  const name = normalizeName(data && data.name);
  if (!name) return { error: 'Введите имя' };

  let unique = name;
  const taken = new Set([...room.players.values()].map((player) => player.name.toLowerCase()));
  let suffix = 2;
  while (taken.has(unique.toLowerCase())) {
    unique = `${name} ${suffix}`.slice(0, 20);
    suffix += 1;
  }

  const player = {
    id: uid(10),
    name: unique,
    avatar: sanitizeAvatar(data && data.avatar),
    socketId: null,
    connected: false,
    joinedAt: Date.now(),
    balance: START_BALANCE,
    gameStartBalance: START_BALANCE,
    lastReward: 0,
    lastDelta: 0,
  };
  room.players.set(player.id, player);
  room.lastActivity = Date.now();
  return { player };
}

function findPart(room, assignment) {
  const character = room.characters.find((item) => item.id === assignment.characterId);
  if (!character) return null;
  return character.parts.find((part) => part.id === assignment.partId) || null;
}

function playerSummaries(room) {
  return [...room.players.values()].map((player) => {
    const assignment = room.assignments.get(player.id);
    const part = assignment ? findPart(room, assignment) : null;
    return {
      id: player.id,
      name: player.name,
      avatar: player.avatar,
      connected: player.connected,
      inRound: Boolean(assignment),
      submitted: Boolean(part && part.image),
      balance: player.balance,
    };
  });
}

function prepareGame(room, game) {
  room.game = game;
  room.rating = null;
  for (const player of room.players.values()) {
    player.gameStartBalance = player.balance;
    player.lastReward = 0;
    player.lastDelta = 0;
  }
}

function pickTask(role, used) {
  const pool = TASKS[role] || TASKS.top;
  const fresh = pool.filter((task) => !used.has(task));
  const list = fresh.length ? fresh : pool;
  const task = list[Math.floor(Math.random() * list.length)];
  used.add(task);
  return task;
}

function startRound(room) {
  const players = shuffle([...room.players.values()].filter((player) => player.connected));
  if (players.length < MIN_PLAYERS) {
    return { error: 'Нужно хотя бы 2 подключённых игрока' };
  }

  room.round += 1;
  room.game = 'chimera';
  room.phase = 'drawing';
  room.characters = [];
  room.assignments = new Map();
  room.votes = new Map();
  room.results = null;
  room.rating = null;
  room.finishing = false;
  room.rewardsApplied = false;
  room.presentation = { index: -1, openedAt: 0, endsAt: 0 };

  const groups = [];
  let cursor = 0;
  if (players.length % 2 === 1) {
    groups.push(players.slice(0, 3));
    cursor = 3;
  }
  for (; cursor < players.length; cursor += 2) {
    groups.push(players.slice(cursor, cursor + 2));
  }

  const used = { top: new Set(), middle: new Set(), bottom: new Set() };

  groups.forEach((group, groupIndex) => {
    const roles = group.length === 3 ? ['top', 'middle', 'bottom'] : ['top', 'bottom'];
    const members = shuffle(group);
    const character = {
      id: `r${room.round}c${groupIndex + 1}`,
      index: groupIndex,
      parts: [],
    };

    roles.forEach((role, roleIndex) => {
      const member = members[roleIndex];
      const part = {
        id: `${character.id}p${roleIndex + 1}`,
        role,
        task: pickTask(role, used[role]),
        playerId: member.id,
        image: null,
        submittedAt: 0,
      };
      character.parts.push(part);
      room.assignments.set(member.id, {
        characterId: character.id,
        partId: part.id,
        role,
        task: part.task,
        index: groupIndex,
      });
    });

    room.characters.push(character);
    room.votes.set(character.id, new Map());
  });

  room.phaseEndsAt = Date.now() + room.settings.drawSeconds * 1000;
  room.lastActivity = Date.now();
  return { ok: true, characters: room.characters.length };
}

function startChimera(room) {
  if (room.phase !== 'lobby') return { error: 'Сначала вернитесь в меню игр' };
  const connected = [...room.players.values()].filter((player) => player.connected);
  if (connected.length < MIN_PLAYERS) {
    return { error: 'Нужно хотя бы 2 подключённых игрока' };
  }
  prepareGame(room, 'chimera');
  room.auction = null;
  room.results = null;
  room.rating = null;
  room.rewardsApplied = false;
  return startRound(room);
}

function isValidImage(value) {
  return (
    typeof value === 'string' &&
    value.length <= 6_000_000 &&
    /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(value)
  );
}

function submitPart(room, playerId, image) {
  if (room.phase !== 'drawing') {
    return { ok: false, reason: 'Рисование уже закончилось' };
  }
  const assignment = room.assignments.get(playerId);
  if (!assignment) {
    return { ok: false, reason: 'Вы не участвуете в этом раунде' };
  }
  const part = findPart(room, assignment);
  if (!part) return { ok: false, reason: 'Задание не найдено' };
  if (part.image) return { ok: false, reason: 'Рисунок уже отправлен' };
  if (!isValidImage(image)) return { ok: false, reason: 'Файл рисунка повреждён' };

  part.image = image;
  part.submittedAt = Date.now();
  room.lastActivity = Date.now();

  return { ok: true, allSubmitted: allSubmitted(room) };
}

function allSubmitted(room) {
  if (!room.characters.length) return false;
  return room.characters.every((character) =>
    character.parts.every((part) => Boolean(part.image))
  );
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function placeholderImage(role, name) {
  const size = 720;
  const meta = ROLE_META[role] || ROLE_META.top;
  const seams = meta.seams
    .map((seam) => {
      const y = seam.edge === 'bottom' ? size - 6 : 6;
      const labelY = seam.edge === 'bottom' ? y - 26 : y + 34;
      return (
        `<line x1="24" y1="${y}" x2="${size - 24}" y2="${y}" stroke="#e6c3cd" stroke-width="6" stroke-dasharray="18 14" stroke-linecap="round"/>` +
        `<text x="360" y="${labelY}" fill="#c98fa4" font-family="Arial, sans-serif" font-size="18" text-anchor="middle" letter-spacing="6">${seam.label}</text>`
      );
    })
    .join('');

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">` +
    `<rect width="${size}" height="${size}" fill="#ffffff"/>` +
    `<circle cx="360" cy="322" r="104" fill="#f4f5f9"/>` +
    `<text x="360" y="368" font-size="104" text-anchor="middle">😴</text>` +
    `<text x="360" y="482" fill="#3c4258" font-family="Arial, sans-serif" font-size="34" font-weight="700" text-anchor="middle">не успел(а)</text>` +
    `<text x="360" y="528" fill="#969cb2" font-family="Arial, sans-serif" font-size="26" text-anchor="middle">${escapeXml(name)}</text>` +
    `${seams}</svg>`;

  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function finalizeDrawing(room) {
  if (room.phase !== 'drawing') return false;

  for (const character of room.characters) {
    for (const part of character.parts) {
      if (!part.image) {
        const player = room.players.get(part.playerId);
        part.image = placeholderImage(part.role, player ? player.name : '');
      }
    }
  }

  room.phase = 'presenting';
  room.presentation = { index: -1, openedAt: 0, endsAt: 0 };
  room.lastActivity = Date.now();
  return true;
}

function publicCharacter(room, character) {
  return {
    id: character.id,
    parts: character.parts.map((part) => {
      const player = room.players.get(part.playerId);
      const meta = ROLE_META[part.role] || ROLE_META.top;
      return {
        id: part.id,
        role: part.role,
        roleLabel: meta.label,
        roleTitle: meta.title,
        task: part.task,
        image: part.image,
        author: player ? player.name : 'Таинственный художник',
        avatar: player ? player.avatar : '🎨',
      };
    }),
  };
}

function eligibleVoters(room, character) {
  const connected = [...room.players.values()].filter((player) => player.connected);
  if (room.characters.length === 1) return connected;
  const authors = new Set(character.parts.map((part) => part.playerId));
  return connected.filter((player) => !authors.has(player.id));
}

function computeResults(room) {
  const entries = room.characters.map((character) => {
    const votes = [...(room.votes.get(character.id) || new Map()).values()];
    const total = votes.reduce((sum, value) => sum + value, 0);
    const average = votes.length ? total / votes.length : 0;
    return {
      characterId: character.id,
      average: Math.round(average * 10) / 10,
      total,
      votes: votes.length,
      reward: 0,
      character: publicCharacter(room, character),
    };
  });

  entries.sort(
    (a, b) =>
      b.average - a.average ||
      b.total - a.total ||
      a.characterId.localeCompare(b.characterId)
  );
  entries.forEach((entry, index) => {
    entry.place = index + 1;
  });

  return { entries, finishedAt: Date.now() };
}

function applyChimeraRewards(room, results) {
  if (room.rewardsApplied) return;
  room.rewardsApplied = true;

  for (const entry of results.entries.slice(0, 3)) {
    const bonus = CHIMERA_BONUSES[entry.place - 1] || 0;
    entry.reward = bonus;
    const character = room.characters.find((item) => item.id === entry.characterId);
    if (!character) continue;
    for (const part of character.parts) {
      const player = room.players.get(part.playerId);
      if (!player) continue;
      player.balance += bonus;
      player.lastReward = Math.max(player.lastReward, bonus);
      player.lastDelta = player.balance - player.gameStartBalance;
    }
  }
}

function openNextCharacter(room) {
  const nextIndex = room.presentation.index + 1;
  if (nextIndex >= room.characters.length) {
    room.results = computeResults(room);
    applyChimeraRewards(room, room.results);
    room.rating = buildRating(room, 'chimera');
    room.phase = 'rating';
    room.game = 'chimera';
    room.presentation = { index: -1, openedAt: 0, endsAt: 0 };
    room.lastActivity = Date.now();
    return { done: true };
  }

  const openedAt = Date.now();
  room.phase = 'presenting';
  room.game = 'chimera';
  room.presentation = {
    index: nextIndex,
    openedAt,
    endsAt: openedAt + PRESENT_MS,
  };
  room.lastActivity = openedAt;
  return { done: false, index: nextIndex };
}

function castVote(room, playerId, characterId, score) {
  if (room.phase !== 'presenting') {
    return { ok: false, reason: 'Голосование сейчас недоступно' };
  }
  const character = room.characters[room.presentation.index];
  if (!character || character.id !== characterId) {
    return { ok: false, reason: 'Этот персонаж уже ушёл со сцены' };
  }
  const player = room.players.get(playerId);
  if (!player) return { ok: false, reason: 'Игрок не найден' };
  if (!player.connected) return { ok: false, reason: 'Нет соединения' };

  const value = Math.round(Number(score));
  if (!(value >= 1 && value <= 5)) {
    return { ok: false, reason: 'Оценка — от 1 до 5 звёзд' };
  }

  const eligible = eligibleVoters(room, character);
  if (!eligible.some((item) => item.id === playerId)) {
    return { ok: false, reason: 'За своего персонажа голосовать нельзя' };
  }

  let votes = room.votes.get(character.id);
  if (!votes) {
    votes = new Map();
    room.votes.set(character.id, votes);
  }
  votes.set(playerId, value);
  room.lastActivity = Date.now();

  return {
    ok: true,
    score: value,
    votesCast: votes.size,
    eligible: eligible.length,
    allVoted: eligible.every((item) => votes.has(item.id)),
  };
}

function buildStandings(room) {
  return [...room.players.values()]
    .map((player) => ({
      id: player.id,
      name: player.name,
      avatar: player.avatar,
      connected: player.connected,
      balance: player.balance,
      delta: player.balance - player.gameStartBalance,
      joinedAt: player.joinedAt,
    }))
    .sort((a, b) => b.balance - a.balance || a.joinedAt - b.joinedAt)
    .map((player, index) => {
      const { joinedAt, ...rest } = player;
      return { ...rest, place: index + 1 };
    });
}

function buildRating(room, game) {
  const standings = buildStandings(room);

  if (game === 'chimera') {
    const entries = room.results
      ? room.results.entries.map((entry) => ({
          characterId: entry.characterId,
          place: entry.place,
          average: entry.average,
          votes: entry.votes,
          reward: entry.reward || 0,
          character: entry.character,
        }))
      : [];
    return {
      game: 'chimera',
      gameTitle: 'Сборный персонаж',
      standings,
      chimera: { entries },
      auction: null,
      createdAt: Date.now(),
    };
  }

  const auction = room.auction;
  const history = auction ? auction.history.slice() : [];
  const changed = standings.filter((player) => player.delta !== 0);
  const best = changed.slice().sort((a, b) => b.delta - a.delta)[0] || null;
  const worst = changed.slice().sort((a, b) => a.delta - b.delta)[0] || null;

  return {
    game: 'auction',
    gameTitle: 'Рождественский аукцион',
    standings,
    chimera: null,
    auction: {
      rounds: auction ? auction.total : 0,
      history,
      biggestWin: best && best.delta > 0 ? best : null,
      biggestLoss: worst && worst.delta < 0 ? worst : null,
    },
    createdAt: Date.now(),
  };
}

function resetToLobby(room) {
  room.phase = 'lobby';
  room.game = 'none';
  room.characters = [];
  room.assignments = new Map();
  room.votes = new Map();
  room.results = null;
  room.rating = null;
  room.auction = null;
  room.rewardsApplied = false;
  room.presentation = { index: -1, openedAt: 0, endsAt: 0 };
  room.phaseEndsAt = 0;
  room.finishing = false;
  for (const player of room.players.values()) {
    player.gameStartBalance = player.balance;
    player.lastReward = 0;
    player.lastDelta = 0;
  }
  room.lastActivity = Date.now();
}

/* ---------- аукцион ---------- */

function buildAuctionDeck() {
  const valuableCount = Math.round(AUCTION_ROUNDS * 0.6);
  const trapCount = Math.round(AUCTION_ROUNDS * 0.25);
  const chaosCount = Math.max(0, AUCTION_ROUNDS - valuableCount - trapCount);

  const deck = [
    ...shuffle(AUCTION_BY_TYPE.valuable).slice(0, valuableCount),
    ...shuffle(AUCTION_BY_TYPE.trap).slice(0, trapCount),
    ...shuffle(AUCTION_BY_TYPE.chaos).slice(0, chaosCount),
  ];

  const pools = [AUCTION_BY_TYPE.valuable, AUCTION_BY_TYPE.trap, AUCTION_BY_TYPE.chaos];
  let guard = 0;
  while (deck.length < AUCTION_ROUNDS && guard < 200) {
    guard += 1;
    for (const pool of pools) {
      const extra = pool.find((lot) => !deck.some((item) => item.id === lot.id));
      if (extra) {
        deck.push(extra);
        break;
      }
    }
  }

  return shuffle(deck).slice(0, AUCTION_ROUNDS);
}

function startAuction(room) {
  if (room.phase !== 'lobby') return { error: 'Сначала вернитесь в меню игр' };
  const connected = [...room.players.values()].filter((player) => player.connected);
  if (connected.length < MIN_PLAYERS) {
    return { error: 'Нужно хотя бы 2 подключённых игрока' };
  }

  prepareGame(room, 'auction');
  room.characters = [];
  room.assignments = new Map();
  room.votes = new Map();
  room.results = null;
  room.rewardsApplied = false;
  room.presentation = { index: -1, openedAt: 0, endsAt: 0 };
  room.auction = {
    round: 0,
    total: AUCTION_ROUNDS,
    deck: buildAuctionDeck(),
    lot: null,
    stage: 'lot',
    bid: 0,
    leaderId: null,
    endsAt: 0,
    bidsCount: 0,
    lastBids: new Map(),
    winnerId: null,
    reveal: null,
    history: [],
  };

  openAuctionLot(room);
  return { ok: true };
}

function openAuctionLot(room) {
  const auction = room.auction;
  if (!auction) return { done: true };

  if (auction.round >= auction.total) {
    finishAuction(room);
    return { done: true };
  }

  auction.round += 1;
  auction.lot = auction.deck[auction.round - 1];
  auction.stage = 'lot';
  auction.bid = 0;
  auction.leaderId = null;
  auction.endsAt = Date.now() + AUCTION_LOT_MS;
  auction.bidsCount = 0;
  auction.lastBids = new Map();
  auction.winnerId = null;
  auction.reveal = null;
  room.phase = 'auction-lot';
  room.game = 'auction';
  room.lastActivity = Date.now();
  return { done: false };
}

function startAuctionBidding(room) {
  if (!room.auction || room.phase !== 'auction-lot') return false;
  room.auction.stage = 'bidding';
  room.phase = 'auction-bidding';
  room.auction.endsAt = Date.now() + AUCTION_BID_MS;
  room.lastActivity = Date.now();
  return true;
}

function placeAuctionBid(room, playerId, payload) {
  const auction = room.auction;
  if (!auction || room.phase !== 'auction-bidding' || auction.stage !== 'bidding') {
    return { ok: false, reason: 'Торги сейчас закрыты' };
  }
  const player = room.players.get(playerId);
  if (!player) return { ok: false, reason: 'Игрок не найден' };
  if (!player.connected) return { ok: false, reason: 'Нет соединения' };
  if (auction.leaderId === playerId) {
    return { ok: false, reason: 'Вы уже лидируете' };
  }

  let amount;
  if (payload && payload.allIn) {
    amount = player.balance;
  } else {
    const raise = Number(payload && payload.raise);
    if (![50, 100, 250].includes(raise)) {
      return { ok: false, reason: 'Неизвестная ставка' };
    }
    amount = auction.bid + raise;
  }

  if (!Number.isFinite(amount) || amount <= auction.bid) {
    return { ok: false, reason: 'Ставка должна быть выше текущей' };
  }
  if (amount > player.balance) {
    return { ok: false, reason: 'Недостаточно снежинок' };
  }

  auction.bid = amount;
  auction.leaderId = playerId;
  auction.bidsCount += 1;
  auction.lastBids.set(playerId, amount);

  const now = Date.now();
  let extended = false;
  if (auction.endsAt - now <= ANTI_SNIPE_MS) {
    auction.endsAt = now + ANTI_SNIPE_MS;
    extended = true;
  }

  room.lastActivity = now;
  return { ok: true, amount, extended, endsAt: auction.endsAt, bidsCount: auction.bidsCount };
}

function publicAuctionPlayer(room, playerId) {
  const player = room.players.get(playerId);
  if (!player) return null;
  return { id: player.id, name: player.name, avatar: player.avatar };
}

function publicAuctionLot(lot) {
  if (!lot) return null;
  return {
    id: lot.id,
    boxNo: lot.boxNo,
    title: lot.title,
    clue: lot.clue,
    emoji: lot.emoji,
  };
}

function publicReveal(reveal) {
  if (!reveal) return null;
  return {
    lot: publicAuctionLot(reveal.lot),
    winner: reveal.winner,
    paid: reveal.paid,
    balanceBefore: reveal.balanceBefore,
    balanceAfter: reveal.balanceAfter,
    winnerDelta: reveal.winnerDelta,
    effectText: reveal.effectText,
    swapWith: reveal.swapWith,
    prize: {
      emoji: reveal.lot.contentEmoji,
      title: reveal.lot.contentTitle,
      text: reveal.lot.contentText,
      type: reveal.lot.type,
      value: reveal.lot.type === 'chaos' ? null : reveal.lot.value,
    },
  };
}

function finishAuctionBidding(room) {
  const auction = room.auction;
  if (!auction || room.phase !== 'auction-bidding' || auction.stage !== 'bidding') {
    return { ok: false, reason: 'Торги уже закрыты' };
  }

  const lot = auction.lot;
  const winner = auction.leaderId ? room.players.get(auction.leaderId) : null;
  const balanceBefore = winner ? winner.balance : 0;
  let paid = 0;
  let winnerDelta = 0;
  let effectText = '';
  let swapWith = null;

  if (winner) {
    paid = auction.bid;
    winner.balance -= paid;

    if (lot.type === 'valuable' || lot.type === 'trap') {
      winner.balance += lot.value;
      effectText =
        lot.value >= 0 ? `Приз: +${lot.value} ❄️` : `Сюрприз: ${lot.value} ❄️`;
    } else if (lot.effect === 'double') {
      const before = winner.balance;
      winner.balance = before * 2;
      effectText = `Остаток после оплаты удвоен: ${before} → ${winner.balance} ❄️`;
    } else if (lot.effect === 'swap') {
      const others = [...room.players.values()]
        .filter((player) => player.id !== winner.id)
        .sort((a, b) => a.balance - b.balance || a.joinedAt - b.joinedAt);
      const other = others[0];
      if (other) {
        const winnerBalance = winner.balance;
        const otherBalance = other.balance;
        winner.balance = otherBalance;
        other.balance = winnerBalance;
        other.lastDelta = other.balance - other.gameStartBalance;
        swapWith = {
          id: other.id,
          name: other.name,
          avatar: other.avatar,
          balanceBefore: otherBalance,
          balanceAfter: other.balance,
        };
        effectText = `Обмен с ${other.name}: ${winnerBalance} ↔ ${otherBalance} ❄️`;
      } else {
        effectText = 'Обменять было не с кем — баланс остался прежним';
      }
    }

    winnerDelta = winner.balance - balanceBefore;
    winner.lastDelta = winner.balance - winner.gameStartBalance;
    winner.lastReward = Math.max(winner.lastReward, Math.max(0, winnerDelta));
    auction.winnerId = winner.id;
  } else {
    effectText = 'Никто не рискнул. Коробка осталась закрытой.';
  }

  const now = Date.now();
  auction.reveal = {
    lot,
    winner: winner ? { id: winner.id, name: winner.name, avatar: winner.avatar } : null,
    paid,
    balanceBefore,
    balanceAfter: winner ? winner.balance : null,
    winnerDelta,
    effectText,
    swapWith,
    at: now,
  };
  auction.stage = 'reveal';
  auction.endsAt = now + AUCTION_REVEAL_MS;
  room.phase = 'auction-reveal';

  auction.history.push({
    round: auction.round,
    lotId: lot.id,
    boxNo: lot.boxNo,
    lotTitle: lot.title,
    lotEmoji: lot.emoji,
    type: lot.type,
    contentEmoji: lot.contentEmoji,
    contentTitle: lot.contentTitle,
    paid,
    winnerId: winner ? winner.id : null,
    winnerName: winner ? winner.name : '',
    winnerAvatar: winner ? winner.avatar : '',
    winnerDelta,
    effectText,
    balanceAfter: winner ? winner.balance : null,
    at: now,
  });

  room.lastActivity = now;
  return { ok: true, reveal: publicReveal(auction.reveal) };
}

function nextAuctionLot(room) {
  if (!room.auction || room.phase !== 'auction-reveal') return { done: true };
  if (room.auction.round >= room.auction.total) {
    finishAuction(room);
    return { done: true };
  }
  openAuctionLot(room);
  return { done: false };
}

function finishAuction(room) {
  if (!room.auction) return;
  room.auction.stage = 'finished';
  room.phase = 'rating';
  room.game = 'auction';
  room.rating = buildRating(room, 'auction');
  room.lastActivity = Date.now();
}

function auctionHostState(room) {
  const auction = room.auction;
  if (!auction) return null;
  return {
    round: auction.round,
    total: auction.total,
    stage: auction.stage,
    lot: publicAuctionLot(auction.lot),
    bid: auction.bid,
    bidsCount: auction.bidsCount,
    endsAt: auction.endsAt,
    leader: auction.leaderId ? publicAuctionPlayer(room, auction.leaderId) : null,
    reveal: publicReveal(auction.reveal),
    history: auction.history,
  };
}

function auctionPlayerState(room, playerId) {
  const auction = room.auction;
  if (!auction) return null;
  const player = room.players.get(playerId);
  const balance = player ? player.balance : 0;
  const isLeader = auction.leaderId === playerId;
  const canBid =
    auction.stage === 'bidding' &&
    Boolean(player && player.connected) &&
    !isLeader &&
    balance > auction.bid;

  return {
    round: auction.round,
    total: auction.total,
    stage: auction.stage,
    lot: publicAuctionLot(auction.lot),
    bid: auction.bid,
    bidsCount: auction.bidsCount,
    endsAt: auction.endsAt,
    leader: auction.leaderId ? publicAuctionPlayer(room, auction.leaderId) : null,
    myLastBid: auction.lastBids.get(playerId) || 0,
    isLeader,
    canBid,
    balance,
    reveal: publicReveal(auction.reveal),
    myDelta:
      auction.reveal && auction.reveal.winner
        ? auction.reveal.winner.id === playerId
          ? auction.reveal.winnerDelta
          : 0
        : 0,
  };
}

/* ---------- состояния клиентов ---------- */

function hostState(room) {
  const connected = [...room.players.values()].filter((player) => player.connected);
  const current =
    room.phase === 'presenting' && room.presentation.index >= 0
      ? room.characters[room.presentation.index]
      : null;
  const submitted = room.characters.reduce(
    (sum, character) => sum + character.parts.filter((part) => part.image).length,
    0
  );
  const partsTotal = room.characters.reduce(
    (sum, character) => sum + character.parts.length,
    0
  );

  return {
    role: 'host',
    serverNow: Date.now(),
    pin: room.pin,
    phase: room.phase,
    game: room.game,
    round: room.round,
    settings: room.settings,
    joinUrl: room.joinUrl,
    qr: room.qr,
    players: playerSummaries(room),
    canPlay: connected.length >= MIN_PLAYERS && room.phase === 'lobby',
    drawing:
      room.phase === 'drawing'
        ? {
            endsAt: room.phaseEndsAt,
            ready: submitted,
            total: partsTotal,
            characters: room.characters.length,
            closing: room.finishing,
            blueprints: room.characters.map((character) => ({
              id: character.id,
              parts: character.parts.map((part) => {
                const owner = room.players.get(part.playerId);
                const meta = ROLE_META[part.role] || ROLE_META.top;
                return {
                  role: part.role,
                  roleLabel: meta.label,
                  ready: Boolean(part.image),
                  connected: Boolean(owner && owner.connected),
                  author: owner ? owner.name : '',
                  avatar: owner ? owner.avatar : '🎨',
                };
              }),
            })),
          }
        : null,
    presentation: current
      ? {
          index: room.presentation.index,
          total: room.characters.length,
          endsAt: room.presentation.endsAt,
          character: publicCharacter(room, current),
          votesCast: (room.votes.get(current.id) || new Map()).size,
          eligible: eligibleVoters(room, current).length,
        }
      : null,
    auction: auctionHostState(room),
    rating: room.phase === 'rating' ? room.rating : null,
  };
}

function playerRatingState(room, playerId) {
  const rating = room.rating;
  if (!rating) return null;
  const mine = rating.standings.find((item) => item.id === playerId) || null;

  let gameResult = null;
  if (rating.game === 'chimera') {
    const assignment = room.assignments.get(playerId);
    const entry =
      assignment && room.results
        ? room.results.entries.find((item) => item.characterId === assignment.characterId)
        : null;
    gameResult = {
      kind: 'chimera',
      place: entry ? entry.place : null,
      average: entry ? entry.average : null,
      reward: entry ? entry.reward || 0 : 0,
      parts: entry ? entry.character.parts.length : 0,
    };
  } else {
    const history = room.auction ? room.auction.history : [];
    const wins = history.filter((item) => item.winnerId === playerId);
    const best = wins.slice().sort((a, b) => b.winnerDelta - a.winnerDelta)[0] || null;
    gameResult = {
      kind: 'auction',
      delta: mine ? mine.delta : 0,
      lotsWon: wins.length,
      spent: wins.reduce((sum, item) => sum + item.paid, 0),
      earned: wins.reduce((sum, item) => sum + item.winnerDelta, 0),
      bestLot: best
        ? { title: best.contentTitle, emoji: best.contentEmoji, delta: best.winnerDelta }
        : null,
    };
  }

  return {
    game: rating.game,
    gameTitle: rating.gameTitle,
    standings: rating.standings,
    myPlace: mine ? mine.place : null,
    myBalance: mine ? mine.balance : 0,
    myDelta: mine ? mine.delta : 0,
    gameResult,
  };
}

function playerState(room, playerId) {
  const player = room.players.get(playerId);
  if (!player) return null;
  const assignment = room.assignments.get(playerId);
  const part = assignment ? findPart(room, assignment) : null;
  const current =
    room.phase === 'presenting' && room.presentation.index >= 0
      ? room.characters[room.presentation.index]
      : null;
  const submitted = room.characters.reduce(
    (sum, character) => sum + character.parts.filter((item) => item.image).length,
    0
  );
  const partsTotal = room.characters.reduce(
    (sum, character) => sum + character.parts.length,
    0
  );
  const standings = buildStandings(room);
  const mine = standings.find((item) => item.id === playerId) || null;

  let presentation = null;
  if (current) {
    const votes = room.votes.get(current.id) || new Map();
    presentation = {
      index: room.presentation.index,
      total: room.characters.length,
      endsAt: room.presentation.endsAt,
      character: publicCharacter(room, current),
      canVote: eligibleVoters(room, current).some((item) => item.id === playerId),
      myVote: votes.get(playerId) || 0,
      votesCast: votes.size,
      eligible: eligibleVoters(room, current).length,
    };
  }

  return {
    role: 'player',
    serverNow: Date.now(),
    pin: room.pin,
    phase: room.phase,
    game: room.game,
    round: room.round,
    settings: room.settings,
    me: { id: player.id, name: player.name, avatar: player.avatar },
    balance: player.balance,
    place: mine ? mine.place : null,
    players: playerSummaries(room),
    part: part
      ? {
          role: part.role,
          roleLabel: (ROLE_META[part.role] || ROLE_META.top).label,
          roleTitle: (ROLE_META[part.role] || ROLE_META.top).title,
          task: part.task,
          done: Boolean(part.image),
          index: assignment.index,
          total: room.characters.length,
        }
      : null,
    drawing:
      room.phase === 'drawing'
        ? {
            endsAt: room.phaseEndsAt,
            ready: submitted,
            total: partsTotal,
            characters: room.characters.length,
            closing: room.finishing,
          }
        : null,
    presentation,
    auction: auctionPlayerState(room, playerId),
    rating: room.phase === 'rating' ? playerRatingState(room, playerId) : null,
  };
}

module.exports = {
  MIN_PLAYERS,
  MAX_PLAYERS,
  DRAW_OPTIONS,
  PRESENT_MS,
  START_BALANCE,
  CHIMERA_BONUSES,
  AUCTION_ROUNDS,
  AUCTION_LOT_MS,
  AUCTION_BID_MS,
  AUCTION_REVEAL_MS,
  ANTI_SNIPE_MS,
  createRoom,
  addPlayer,
  startChimera,
  startRound,
  submitPart,
  allSubmitted,
  finalizeDrawing,
  openNextCharacter,
  castVote,
  eligibleVoters,
  computeResults,
  buildStandings,
  startAuction,
  openAuctionLot,
  startAuctionBidding,
  placeAuctionBid,
  finishAuctionBidding,
  nextAuctionLot,
  finishAuction,
  hostState,
  playerState,
  resetToLobby,
  playerSummaries,
  playerRatingState,
  normalizeDrawSeconds,
};
