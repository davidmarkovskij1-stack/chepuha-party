'use strict';

const AVATARS = [
  '🎅', '🤶', '🧑‍🎄', '🦌', '⛄', '🎁', '🍊', '🎄', '🧦', '🔔',
  '⭐', '🐧', '🧸', '🦊', '🐻', '❄️', '🕯️', '🥳', '🍪', '🛷',
];

const PALETTE = [
  { hex: '#ff2d55', name: 'Клюква' },
  { hex: '#ff7a1a', name: 'Мандарин' },
  { hex: '#ffd60a', name: 'Золото' },
  { hex: '#2ee68a', name: 'Ёлка' },
  { hex: '#00c2ff', name: 'Лёд' },
  { hex: '#4c6fff', name: 'Иней' },
  { hex: '#9b5cff', name: 'Слива' },
  { hex: '#ff4fd8', name: 'Розовый' },
];

function $(id) {
  return document.getElementById(id);
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtClock(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function plural(number, one, few, many) {
  const mod10 = number % 10;
  const mod100 = number % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few;
  return many;
}

function pinMarkup(pin) {
  return Array.from(String(pin || '----'))
    .map((digit) => `<span>${escapeHtml(digit)}</span>`)
    .join('');
}

function lsGet(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw);
  } catch (error) {
    return fallback;
  }
}

function lsSet(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (error) {
    return false;
  }
}

function lsRemove(key) {
  try {
    localStorage.removeItem(key);
  } catch (error) {
    /* ignore */
  }
}

let toastTimer = 0;
function toast(message) {
  const node = $('toast');
  if (!node) return;
  node.textContent = message;
  node.classList.add('is-visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('is-visible'), 3400);
}

function emitAck(socket, event, payload, callback, timeoutMs) {
  let finished = false;
  let timer = 0;
  const finish = (response) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    if (typeof callback === 'function') callback(response);
  };

  if (!socket || !socket.connected) {
    finish({ ok: false, reason: 'Нет связи с сервером' });
    return;
  }
  timer = setTimeout(() => {
    finish({ ok: false, reason: 'Сервер не отвечает. Проверьте Wi-Fi.' });
  }, timeoutMs || 9000);

  try {
    socket.emit(event, payload || {}, finish);
  } catch (error) {
    finish({ ok: false, reason: 'Не удалось отправить запрос' });
  }
}

function reducedMotion() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function startSnow(canvas) {
  if (!canvas || reducedMotion()) {
    return { pause() {}, resume() {} };
  }

  const ctx = canvas.getContext('2d');
  let width = 0;
  let height = 0;
  let raf = 0;
  let running = true;
  let last = 0;
  const flakes = [];

  function resize() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    width = window.innerWidth;
    height = window.innerHeight;
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function seed() {
    flakes.length = 0;
    const count = Math.max(24, Math.round((width * height) / 24000));
    for (let i = 0; i < count; i += 1) {
      flakes.push({
        x: Math.random() * width,
        y: Math.random() * height,
        r: 0.7 + Math.random() * 2.1,
        speed: 8 + Math.random() * 20,
        drift: Math.random() * Math.PI * 2,
        alpha: 0.16 + Math.random() * 0.4,
      });
    }
  }

  function frame(time) {
    if (!running) return;
    const dt = Math.min(48, time - last || 16);
    last = time;
    ctx.clearRect(0, 0, width, height);
    for (const flake of flakes) {
      flake.y += (flake.speed * dt) / 1000;
      flake.x += Math.sin(time / 1500 + flake.drift) * 0.28;
      flake.drift += 0.002;
      if (flake.y > height + 4) {
        flake.y = -4;
        flake.x = Math.random() * width;
      }
      if (flake.x < -4) flake.x = width + 4;
      if (flake.x > width + 4) flake.x = -4;
      ctx.globalAlpha = flake.alpha;
      ctx.fillStyle = '#dbe9ff';
      ctx.beginPath();
      ctx.arc(flake.x, flake.y, flake.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    raf = requestAnimationFrame(frame);
  }

  resize();
  seed();
  raf = requestAnimationFrame(frame);

  window.addEventListener('resize', () => {
    resize();
    seed();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      running = false;
      cancelAnimationFrame(raf);
    } else if (!running) {
      running = true;
      last = 0;
      raf = requestAnimationFrame(frame);
    }
  });

  return {
    pause() {
      running = false;
      cancelAnimationFrame(raf);
    },
    resume() {
      if (running) return;
      running = true;
      last = 0;
      raf = requestAnimationFrame(frame);
    },
  };
}

function collageMarkup(character) {
  const parts = character && character.parts ? character.parts : [];
  const images = parts
    .map(
      (part) =>
        `<img src="${part.image}" alt="${escapeHtml(part.author)}: ${escapeHtml(
          part.task
        )}" draggable="false" decoding="async">`
    )
    .join('');
  return `<div class="collage collage-fit-target" data-parts="${parts.length}">${images}</div>`;
}

function layoutCollages() {
  document.querySelectorAll('.collage').forEach((node) => {
    const parts = Math.max(1, Number(node.dataset.parts) || node.children.length || 1);
    const host = node.closest('.collage-fit');
    if (!host) return;
    const maxWidth = host.clientWidth;
    const maxHeight = host.clientHeight;
    if (!maxWidth || !maxHeight) return;
    const width = Math.max(1, Math.floor(Math.min(maxWidth, maxHeight / parts)));
    node.style.width = `${width}px`;
    node.style.height = `${width * parts}px`;
  });
}

let layoutTimer = 0;
window.addEventListener('resize', () => {
  clearTimeout(layoutTimer);
  layoutTimer = setTimeout(layoutCollages, 120);
});

if (document.fonts && document.fonts.ready) {
  document.fonts.ready.then(() => layoutCollages());
}
