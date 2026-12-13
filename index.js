'use strict';

// Polyfill SlowBuffer cho Node.js mới
const nodeBuffer = require('buffer');
if (!nodeBuffer.SlowBuffer) nodeBuffer.SlowBuffer = class SlowBuffer extends Buffer {};

if (parseInt(process.versions.node, 10) < 18) {
  console.error(`Cần Node.js >= 18 (đang chạy ${process.versions.node}).`);
  process.exit(1);
}

const readline = require('readline');
const { once } = require('events');
const mineflayer = require('mineflayer');

const MB = 1048576;
const envNum = (name, def) => {
  const v = parseFloat(process.env[name]);
  return Number.isFinite(v) ? v : def;
};

// =============== CẤU HÌNH ===============
const CONFIG = {
  host: 'play.3fmc.com',
  port: 25565,
  version: '1.8.8',
  viewDistance: 'short',
  password: process.env.BOT_PASSWORD || 'dmconcac',

  // Hàng đợi kết nối
  connectGapMs: envNum('CONNECT_GAP_MS', 12000),
  connectJitterMs: 3000,
  groupGapMin: envNum('GROUP_GAP_MIN', 60),
  joinTimeoutMs: 3 * 60 * 1000,

  // Tọa độ tâm hố & di chuyển
  target: { x: 0.227, y: 82, z: -0.013 },
  moveIntervalMs: 50,
  microRadius: 0.15,
  spawnPlatformY: 95,
  rimJumpMargin: 2.5,
  rimJumpCooldownMs: 650,
  stuckCheckMs: 1200,
  stuckMinMove: 0.25,
  stuckEscapeMs: 1400,
  maxYBand: 15,
  lobbyY: 64,
  lobbyTolerance: 2,

  // Kết nối & reconnect
  silenceMs: 60000,
  preSpawnMaxMs: 90000,
  forceCleanMs: 5000,
  recycleGapMs: 1200,
  reconnect: { baseMs: 30000, maxMs: 300000, stableMs: 120000, throttleMinMs: 90000 },

  // Vào Pit
  menuSlot: 16,
  menuRetries: 3,
  menuOpenTimeoutMs: 12000,
  pitVerifyMs: 8000,
  pitCooldownMs: 15000,
  pitRetry: { baseMs: 5000, maxMs: 60000 },
  keeperIntervalMs: 1000,
  hubConfirmTicks: 3,
  maxRelogin: 5,

  // Hồi sinh
  deathSettleMs: 1000,

  // Chống tràn RAM (thoát mã 2 -> dùng pm2/systemd/vòng lặp để tự khởi động lại)
  memory: { checkMs: 30000, recycleHeapMb: 650, exitRssMb: 1400, cooldownMs: 600000 },

  // Anti-AFK
  afkMinMs: 20000,
  afkJitterMs: 20000
};

const LOGIN_OK_RE = /đăng nhập thành công|successfully logged in/i;
const LOGIN_PROMPT_RE = /\/login|(?:vui lòng|hãy|xin)\s+đăng nhập|please\s+log\s?in/i;
const BAN_RE = /banned|bị\s*(ban|cấm)/i;
const THROTTLE_RE = /throttl|too fast|quá nhanh|wait|chờ/i;
const IGNORED_ERROR_RE = /PartialReadError|recipes/;
const USERNAME_RE = /^[A-Za-z0-9_]{3,16}$/;
const NOOP = () => {};

const GROUPS = [
  ['KiroDz9', 'KiroDz11', 'Ylzzz', 'LW_Nightt', 'BSNAM'],
  ['TheOuterGuy', 'BeChaos_1', 'BeChaos_2', 'BeChaos_3', 'BeChaos_4'],
  ['BeChaos_5', 'BeChaos_6', 'BeChaos_7', 'BeChaos_8', 'BeChaos_9'],
];
const ALL_USERNAMES = GROUPS.flat().filter(u => typeof u === 'string');
const norm = s => String(s).toLowerCase();
const NAME_MAP = new Map(ALL_USERNAMES.map(u => [norm(u), u]));
const findName = arg => NAME_MAP.get(norm(arg || ''));

function validateGroups() {
  const problems = [];
  const seen = new Set();
  GROUPS.forEach((g, i) => {
    if (!Array.isArray(g)) {
      problems.push(`Nhóm ${i + 1} không phải mảng (kiểm tra dấu phẩy giữa các nhóm)`);
      return;
    }
    for (const u of g) {
      if (typeof u !== 'string' || !USERNAME_RE.test(u)) problems.push(`Nhóm ${i + 1}: tên không hợp lệ "${u}"`);
      else if (seen.has(norm(u))) problems.push(`Nhóm ${i + 1}: tên bị trùng "${u}"`);
      else seen.add(norm(u));
    }
  });
  return problems;
}

// =============== TRẠNG THÁI TOÀN CỤC ===============
let target = { ...CONFIG.target };
const bots = new Map();
const failCount = new Map();
const pendingReconnect = new Map();
const blocked = new Set();
const queue = new Map();

let moving = false;
let moveTimer = null;
let keeperTimer = null;
let memTimer = null;
let queueRunning = false;
let lastConnectAt = 0;
let shuttingDown = false;
let activeJoinJob = null;
let joinAbort = false;
let lastMemRecycleAt = 0;

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const log = msg => console.log(`[${new Date().toLocaleTimeString('vi-VN', { hour12: false })}] ${msg}`);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const errMsg = err => (err && err.message) || String(err);
const fire = p => p.catch(err => log(`Lỗi nền: ${errMsg(err)}`));
const ask = q => new Promise(res => rl.question(q, res));

let muted = false;
if (typeof rl._writeToOutput === 'function') {
  const origWrite = rl._writeToOutput.bind(rl);
  rl._writeToOutput = s => { if (!muted) origWrite(s); };
}
async function askSecret(q) {
  process.stdout.write(q);
  muted = true;
  try {
    return await ask('');
  } finally {
    muted = false;
    process.stdout.write('\n');
  }
}

function kickText(reason) {
  let node = reason;
  if (typeof reason === 'string') {
    try { node = JSON.parse(reason); } catch (_) {}
  }
  const flat = n => {
    if (!n) return '';
    if (typeof n === 'string') return n;
    if (Array.isArray(n)) return n.map(flat).join('');
    return (typeof n.text === 'string' ? n.text : '') + flat(n.extra);
  };
  const text = flat(node) || (typeof reason === 'string' ? reason : JSON.stringify(reason));
  return String(text).replace(/§./g, '').replace(/\s+/g, ' ').trim();
}

process.on('uncaughtException', err => {
  if (err && err.message && IGNORED_ERROR_RE.test(err.message)) return;
  log(`[System Error]: ${(err && err.stack) || errMsg(err)}`);
});
process.on('unhandledRejection', err => log(`[Unhandled]: ${(err && err.stack) || errMsg(err)}`));

// =============== TIỆN ÍCH BOT ===============
function later(bot, fn, ms) {
  const ctx = bot.ctx;
  if (ctx.ended) return;
  const t = setTimeout(() => {
    ctx.timers.delete(t);
    if (ctx.ended) return;
    try {
      const r = fn();
      if (r && typeof r.catch === 'function') r.catch(err => log(`${bot.username}: ${errMsg(err)}`));
    } catch (err) {
      log(`${bot.username}: ${errMsg(err)}`);
    }
  }, ms);
  ctx.timers.add(t);
}

const isAlive = bot => Boolean(bot.ctx && !bot.ctx.ended && bot.entity);

function isHubPos(pos) {
  const y = pos.y;
  if (Math.abs(y - CONFIG.lobbyY) < CONFIG.lobbyTolerance) return true;
  if (y >= CONFIG.spawnPlatformY) return false;
  return Math.abs(y - target.y) > CONFIG.maxYBand;
}

function isAbovePitRim(pos) {
  return pos.y >= CONFIG.spawnPlatformY || pos.y > target.y + CONFIG.rimJumpMargin;
}

function lookSafe(bot, yaw, pitch, force) {
  try { Promise.resolve(bot.look(yaw, pitch, force)).catch(NOOP); } catch (_) {}
}

function settle(bot, ms) {
  bot.ctx.settleUntil = Math.max(bot.ctx.settleUntil, Date.now() + ms);
  try { bot.clearControlStates(); } catch (_) {}
}

// =============== HÀNG ĐỢI KẾT NỐI ===============
function cancelPending(key) {
  const t = pendingReconnect.get(key);
  if (!t) return false;
  clearTimeout(t);
  pendingReconnect.delete(key);
  return true;
}

function enqueueConnect(name, recycle = false) {
  const key = norm(name);
  if (shuttingDown || blocked.has(key) || queue.has(key)) return false;
  if (bots.has(key) && !recycle) return false;

  cancelPending(key);
  queue.set(key, { name, recycle });
  fire(runQueue());
  return true;
}

function scheduleReconnect(username, why) {
  const key = norm(username);
  if (shuttingDown || blocked.has(key) || pendingReconnect.has(key)) return;

  const fails = failCount.get(key) || 0;
  failCount.set(key, fails + 1);
  const base = Math.min(CONFIG.reconnect.baseMs * (2 ** fails), CONFIG.reconnect.maxMs);
  let delay = Math.round(base * (0.8 + Math.random() * 0.4));
  if (THROTTLE_RE.test(why)) delay = Math.max(delay, CONFIG.reconnect.throttleMinMs);
  log(`${username}: ${why} -> thử lại sau ${Math.round(delay / 1000)}s`);

  const timer = setTimeout(() => {
    pendingReconnect.delete(key);
    enqueueConnect(username);
  }, delay);
  pendingReconnect.set(key, timer);
}

async function runQueue() {
  if (queueRunning) return;
  queueRunning = true;
  try {
    while (queue.size && !shuttingDown) {
      const gap = CONFIG.connectGapMs + Math.random() * CONFIG.connectJitterMs;
      const wait = lastConnectAt + gap - Date.now();
      if (wait > 0) await sleep(wait);
      if (shuttingDown) break;

      const entry = queue.entries().next().value;
      if (!entry) break;
      const [key, { name, recycle }] = entry;
      queue.delete(key);
      if (blocked.has(key)) continue;

      const old = bots.get(key);
      if (old) {
        if (!recycle) continue;
        failCount.delete(key);
        disconnectBot(old, key);
        await sleep(CONFIG.recycleGapMs);
        if (shuttingDown) break;
      }

      lastConnectAt = Date.now();
      try {
        createBot(name);
      } catch (err) {
        scheduleReconnect(name, `lỗi khởi tạo (${errMsg(err)})`);
      }
    }
  } finally {
    queueRunning = false;
    if (queue.size && !shuttingDown) fire(runQueue());
  }
}

async function joinGroup(label, list) {
  list.forEach(name => enqueueConnect(name));
  const keys = list.map(norm);
  const ready = () => keys.filter(k => blocked.has(k) || bots.get(k)?.entity).length;
  const deadline = Date.now() + CONFIG.joinTimeoutMs;

  while (!shuttingDown && !joinAbort && Date.now() < deadline) {
    if (ready() === keys.length) break;
    await sleep(1000);
  }
  if (shuttingDown) return;
  if (joinAbort) return log(`=== ${label}: đã hủy ===`);
  const n = ready();
  log(`=== ${label}: ${n === keys.length ? 'hoàn tất' : `hết thời gian chờ (${n}/${keys.length} bot sẵn sàng, số còn lại tiếp tục thử nền)`} ===`);
}

async function joinAllGroups() {
  if (activeJoinJob) return log(`Đang chạy tiến trình "${activeJoinJob}". Gõ "stopjoin" để hủy trước.`);
  activeJoinJob = 'joinall';
  joinAbort = false;
  try {
    for (let i = 0; i < GROUPS.length && !shuttingDown && !joinAbort; i++) {
      await joinGroup(`Nhóm ${i + 1}`, GROUPS[i]);
      if (i === GROUPS.length - 1 || joinAbort) break;

      let minutes = Math.round(CONFIG.groupGapMin);
      if (minutes > 0) log(`[Nghỉ] Chờ ${minutes} phút trước khi vào Nhóm ${i + 2}... (gõ stopjoin để hủy)`);
      for (; minutes > 0 && !shuttingDown && !joinAbort; minutes--) {
        if (minutes % 10 === 0) log(`⏳ Còn ${minutes} phút nữa vào Nhóm ${i + 2}...`);
        await sleep(60000);
      }
    }
  } finally {
    activeJoinJob = null;
  }
}

function runGroup(n) {
  if (activeJoinJob) return log(`Đang chạy tiến trình "${activeJoinJob}". Gõ "stopjoin" để hủy trước.`);
  if (n >= 1 && n <= GROUPS.length) {
    activeJoinJob = `Nhóm ${n}`;
    joinAbort = false;
    fire(joinGroup(`Nhóm ${n}`, GROUPS[n - 1]).finally(() => { activeJoinJob = null; }));
  } else {
    log(`Chỉ có nhóm 1-${GROUPS.length}.`);
  }
}

// =============== DỌN DẸP & NGẮT BOT ===============
function stopCtx(bot) {
  const ctx = bot.ctx;
  ctx.ended = true;
  for (const t of ctx.timers) clearTimeout(t);
  ctx.timers.clear();
  try { bot.clearControlStates(); } catch (_) {}
}

function cleanupBot(bot, key) {
  const ctx = bot.ctx;
  if (bots.get(key) === bot) bots.delete(key);
  if (ctx.cleaned) return;
  ctx.cleaned = true;
  clearTimeout(ctx.forceCleanTimer);
  stopCtx(bot);

  try { bot.physicsEnabled = false; bot.entities = {}; bot.players = {}; bot.uuidToUsername = {}; } catch (_) {}
  const client = bot._client;
  try {
    bot.removeAllListeners();
    if (client) {
      client.removeAllListeners();
      client.on('error', NOOP);
      if (client.socket) client.socket.destroy();
    }
  } catch (_) {}
  bot.on('error', NOOP);
}

function disconnectBot(bot, key) {
  const ctx = bot.ctx;
  ctx.intentional = true;
  stopCtx(bot);
  if (bots.get(key) === bot) bots.delete(key);
  try { bot.quit(); } catch (_) {}
  ctx.forceCleanTimer = setTimeout(() => cleanupBot(bot, key), CONFIG.forceCleanMs);
  ctx.forceCleanTimer.unref();
}

function leaveBot(name) {
  const key = norm(name);
  const hadPending = cancelPending(key);
  const hadQueued = queue.delete(key);
  failCount.delete(key);
  const bot = bots.get(key);
  if (bot) disconnectBot(bot, key);
  return Boolean(bot) || hadPending || hadQueued;
}

// =============== TẠO BOT & ĐĂNG NHẬP ===============
function sendLogin(bot) {
  const ctx = bot.ctx;
  ctx.lastLoginAt = Date.now();
  if (!ctx.loginAt) ctx.loginAt = ctx.lastLoginAt;
  bot.chat(`/login ${CONFIG.password}`);
}

const newCtx = () => {
  const now = Date.now();
  return {
    startAt: now,
    lastPacketAt: now,
    settleUntil: 0,
    justDied: false,
    loginSent: false, loginAt: 0, lastLoginAt: 0, loginTries: 0,
    menuBusy: false, inPit: false, hubTicks: 0, pitFails: 0, nextPitAt: 0, teleports: 0,
    lastJumpAt: 0,
    moveSamplePos: null,
    moveSampleAt: 0,
    escapeUntil: 0,
    escapeYawOffset: 0,
    ended: false, cleaned: false, intentional: false, forceCleanTimer: null,
    lastError: '', kickReason: '',
    timers: new Set()
  };
};

function createBot(username) {
  const key = norm(username);
  if (bots.has(key)) return;

  const bot = mineflayer.createBot({
    host: CONFIG.host,
    port: CONFIG.port,
    username,
    version: CONFIG.version,
    viewDistance: CONFIG.viewDistance,
    hideErrors: true
  });
  const ctx = bot.ctx = newCtx();
  bots.set(key, bot);

  let hooked = false;
  const hookPackets = () => {
    if (hooked || !bot._client) return;
    hooked = true;
    bot._client.on('packet', () => {
      ctx.lastPacketAt = Date.now();
    });
  };
  hookPackets();
  bot.once('inject_allowed', hookPackets);

  bot.once('login', () => later(bot, () => failCount.delete(key), CONFIG.reconnect.stableMs));

  bot.on('spawn', () => {
    try { bot.clearControlStates(); } catch (_) {}
    ctx.moveSamplePos = null;
    ctx.moveSampleAt = 0;
    ctx.escapeUntil = 0;

    if (ctx.justDied) {
      ctx.justDied = false;
      settle(bot, CONFIG.deathSettleMs);
      return;
    }

    settle(bot, 500);
    later(bot, () => onSpawnSettled(bot), 500);
  });

  bot.on('forcedMove', () => {
    ctx.teleports++;
    ctx.moveSamplePos = null;
    ctx.escapeUntil = 0;
    if (ctx.justDied) return;
    settle(bot, 200);
  });

  bot.on('respawn', () => {
    ctx.teleports++;
    ctx.moveSamplePos = null;
    ctx.escapeUntil = 0;
    settle(bot, 700);
  });

  bot.on('message', jsonMsg => {
    const text = jsonMsg.toString();

    if (LOGIN_OK_RE.test(text)) {
      ctx.loginTries = 0;
      ctx.loginSent = true;
      if (!ctx.loginAt) ctx.loginAt = Date.now();
      if (!ctx.inPit && !ctx.menuBusy) later(bot, () => enterPit(bot), 1500);
      return;
    }
    if (ctx.loginAt && LOGIN_PROMPT_RE.test(text) &&
        ctx.loginTries < CONFIG.maxRelogin && Date.now() - ctx.lastLoginAt >= 10000) {
      ctx.loginTries++;
      sendLogin(bot);
    }
  });

  bot.on('death', () => {
    ctx.justDied = true;
    settle(bot, CONFIG.deathSettleMs);
    later(bot, () => {
      try { if (bot.entity) bot.respawn(); } catch (_) {}
    }, 150);
  });

  bot.on('kicked', reason => {
    const text = kickText(reason);
    ctx.kickReason = text.length > 100 ? text.slice(0, 100) + '…' : text;
    if (BAN_RE.test(text)) {
      blocked.add(key);
      log(`${username}: có vẻ bị BAN -> dừng tự động kết nối (gõ "join ${username}" để thử lại).`);
    }
  });

  bot.on('error', err => { ctx.lastError = errMsg(err); });

  bot.on('end', reason => {
    const why = [ctx.kickReason && `kick: ${ctx.kickReason}`, ctx.lastError && `lỗi: ${ctx.lastError}`, reason]
      .filter(Boolean).join(' | ') || 'mất kết nối';
    const intentional = ctx.intentional;
    cleanupBot(bot, key);
    if (!intentional && !shuttingDown && !blocked.has(key)) scheduleReconnect(username, why);
  });

  startAntiAfk(bot);
}

function onSpawnSettled(bot) {
  const ctx = bot.ctx;
  if (!bot.entity) return;
  if (isHubPos(bot.entity.position)) ctx.inPit = false;

  try {
    const randomYaw = bot.entity.yaw + (Math.random() - 0.5) * 0.2;
    lookSafe(bot, randomYaw, 0, false);
  } catch (_) {}

  if (!ctx.loginSent) {
    ctx.loginSent = true;
    later(bot, async () => {
      if (ctx.loginAt) return;
      sendLogin(bot);
      await sleep(3500);
      if (isAlive(bot) && !ctx.inPit && !ctx.menuBusy) await enterPit(bot);
    }, 2000);
  } else if (ctx.loginAt && !ctx.inPit && !ctx.menuBusy) {
    later(bot, () => enterPit(bot), 1500);
  }
}

function startAntiAfk(bot) {
  const schedule = () => later(bot, () => {
    const c = bot.ctx;
    if (moving && c.inPit && bot.entity && Date.now() >= c.settleUntil) {
      try {
        bot.setQuickBarSlot(Math.floor(Math.random() * 9));
      } catch (_) {}
    }
    schedule();
  }, CONFIG.afkMinMs + Math.random() * CONFIG.afkJitterMs);
  schedule();
}

// =============== VÀO PIT ===============
function closeWindow(bot) {
  try { if (bot.currentWindow) bot.closeWindow(bot.currentWindow); } catch (_) {}
}

async function waitForSlot(bot, slot, maxWaitMs = 2000) {
  const end = Date.now() + maxWaitMs;
  while (Date.now() < end && isAlive(bot)) {
    const win = bot.currentWindow;
    if (!win) return false;
    if (win.slots && win.slots[slot]) return true;
    await sleep(100);
  }
  return Boolean(bot.currentWindow);
}

async function enterPit(bot, force = false) {
  const ctx = bot.ctx;
  if (!isAlive(bot) || ctx.menuBusy || Date.now() < ctx.settleUntil) return false;
  if (ctx.inPit && !force) return true;

  const wasInPit = ctx.inPit;
  ctx.inPit = false;
  ctx.menuBusy = true;
  try {
    for (let attempt = 1; attempt <= CONFIG.menuRetries && isAlive(bot); attempt++) {
      try {
        closeWindow(bot);
        const before = ctx.teleports;

        const opened = once(bot, 'windowOpen', { signal: AbortSignal.timeout(CONFIG.menuOpenTimeoutMs) });
        opened.catch(NOOP);
        bot.chat('/menu');
        await opened;

        const ready = await waitForSlot(bot, CONFIG.menuSlot, 2000);
        if (!ready || !bot.currentWindow) throw new Error('Menu đã đóng hoặc chưa tải slot');
        await sleep(250);
        Promise.resolve(bot.clickWindow(CONFIG.menuSlot, 0, 0)).catch(NOOP);

        const deadline = Date.now() + CONFIG.pitVerifyMs;
        let leftHub = false;
        while (!leftHub && Date.now() < deadline) {
          if (ctx.ended) throw new Error('Mất kết nối');
          leftHub = ctx.teleports !== before || Boolean(bot.entity && !isHubPos(bot.entity.position));
          if (!leftHub) await sleep(250);
        }
        if (!leftHub) throw new Error('Vẫn đứng ở Hub sau khi click menu');

        ctx.inPit = true;
        ctx.pitFails = 0;
        ctx.hubTicks = 0;
        ctx.nextPitAt = Date.now() + CONFIG.pitCooldownMs;
        log(`${bot.username}: đã vào ThePit!`);
        return true;
      } catch (err) {
        closeWindow(bot);
        if (attempt === CONFIG.menuRetries) {
          log(`${bot.username}: lỗi vào Pit (${err.name === 'AbortError' ? 'quá thời gian mở menu' : errMsg(err)})`);
        } else {
          await sleep(2000 * attempt);
        }
      }
    }

    if (isAlive(bot)) {
      ctx.inPit = wasInPit;
      ctx.pitFails++;
      const wait = Math.min(CONFIG.pitRetry.baseMs * (2 ** (ctx.pitFails - 1)), CONFIG.pitRetry.maxMs);
      ctx.nextPitAt = Date.now() + wait;
    }
    return false;
  } finally {
    ctx.menuBusy = false;
  }
}

// =============== KEEPER & RAM ===============
function keeperTick() {
  const now = Date.now();
  for (const bot of bots.values()) {
    const ctx = bot.ctx;
    if (ctx.ended) continue;

    if (now - ctx.lastPacketAt > CONFIG.silenceMs) {
      if (enqueueConnect(bot.username, true)) {
        log(`${bot.username}: mất gói tin >${CONFIG.silenceMs / 1000}s -> reconnect`);
      }
      continue;
    }
    if (!ctx.loginSent && now - ctx.startAt > CONFIG.preSpawnMaxMs) {
      if (enqueueConnect(bot.username, true)) log(`${bot.username}: quá thời gian chờ spawn -> reconnect`);
      continue;
    }

    if (!isAlive(bot)) continue;
    if (ctx.menuBusy || now < ctx.settleUntil) continue;
    if (!ctx.loginAt || now - ctx.loginAt < 9000) continue;

    if (!isHubPos(bot.entity.position)) {
      ctx.hubTicks = 0;
      continue;
    }
    if (++ctx.hubTicks < CONFIG.hubConfirmTicks) continue;

    if (ctx.inPit) {
      ctx.inPit = false;
      log(`${bot.username}: bị văng về Hub -> vào lại Pit...`);
    }
    if (now >= ctx.nextPitAt) fire(enterPit(bot, true));
  }
}

function memoryGuard() {
  if (shuttingDown) return;
  const mem = CONFIG.memory;
  const { heapUsed, rss } = process.memoryUsage();

  if (rss / MB > mem.exitRssMb) {
    log(`💥 RSS ${(rss / MB).toFixed(0)}MB vượt ngưỡng -> thoát (mã 2)`);
    process.exitCode = 2;
    return shutdown();
  }
  const now = Date.now();
  if (heapUsed / MB > mem.recycleHeapMb && now - lastMemRecycleAt > mem.cooldownMs) {
    lastMemRecycleAt = now;
    log(`🧹 Heap ${(heapUsed / MB).toFixed(0)}MB -> reconnect luân phiên giải phóng RAM`);
    for (const bot of bots.values()) enqueueConnect(bot.username, true);
  }
}

function startKeeper() {
  if (keeperTimer) return;
  keeperTimer = setInterval(keeperTick, CONFIG.keeperIntervalMs);
  memTimer = setInterval(memoryGuard, CONFIG.memory.checkMs);
  memTimer.unref();
}

// =============== DI CHUYỂN (THOÁT KẸT TẠI CHỖ & NHẢY Ở MIỆNG HỐ) ===============
function updateStuckState(ctx, pos, now) {
  if (!ctx.moveSamplePos || !ctx.moveSampleAt) {
    ctx.moveSamplePos = { x: pos.x, y: pos.y, z: pos.z };
    ctx.moveSampleAt = now;
    return;
  }

  const elapsed = now - ctx.moveSampleAt;
  if (elapsed < CONFIG.stuckCheckMs) return;

  const movedDist = Math.hypot(pos.x - ctx.moveSamplePos.x, pos.z - ctx.moveSamplePos.z);
  ctx.moveSamplePos = { x: pos.x, y: pos.y, z: pos.z };
  ctx.moveSampleAt = now;

  if (movedDist < CONFIG.stuckMinMove && now >= ctx.escapeUntil) {
    const sign = ((ctx.teleports + Math.floor(now / 1000)) % 2 === 0) ? 1 : -1;
    ctx.escapeYawOffset = sign * (0.65 + Math.random() * 0.45);
    ctx.escapeUntil = now + CONFIG.stuckEscapeMs;
    ctx.lastJumpAt = 0; // cho phép nhảy ngay khi đổi hướng thoát kẹt
  }
}

function shouldJumpOnRim(bot, ctx, pos, now) {
  if (!isAbovePitRim(pos)) return false;
  if (now - ctx.lastJumpAt < CONFIG.rimJumpCooldownMs) return false;
  // Nhảy khi đang chạm đất hoặc khi đang bị vướng lúc thoát kẹt trên miệng hố
  if (bot.entity.onGround || now < ctx.escapeUntil) {
    ctx.lastJumpAt = now;
    return true;
  }
  return false;
}

function movementTick(bot, now) {
  const ctx = bot.ctx;
  if (!moving || !bot.entity || ctx.ended) return;
  if (now < ctx.settleUntil || isHubPos(bot.entity.position)) {
    try { bot.clearControlStates(); } catch (_) {}
    return;
  }

  const pos = bot.entity.position;
  updateStuckState(ctx, pos, now);

  const aboveRim = isAbovePitRim(pos);
  const idOffset = (bot.entity.id || 0) * 1.1;

  let goalX = target.x;
  let goalZ = target.z;
  let wantForward = true;

  if (!aboveRim) {
    const distToCenter = Math.hypot(target.x - pos.x, target.z - pos.z);
    if (distToCenter > CONFIG.microRadius * 1.5) {
      const angle = (now / 400) + idOffset;
      goalX = target.x + Math.cos(angle) * CONFIG.microRadius;
      goalZ = target.z + Math.sin(angle) * CONFIG.microRadius;
    } else {
      // Đã vào gần tâm dưới hố: giảm dao động tại chỗ để tránh quay vòng liên tục
      goalX = target.x + Math.cos(idOffset) * 0.05;
      goalZ = target.z + Math.sin(idOffset) * 0.05;
      wantForward = Math.hypot(goalX - pos.x, goalZ - pos.z) > 0.08;
    }
  }

  const dx = goalX - pos.x;
  const dz = goalZ - pos.z;
  let yaw = Math.atan2(-dx, -dz);

  if (now < ctx.escapeUntil) {
    yaw += ctx.escapeYawOffset;
    wantForward = true;
  }

  const wantJump = shouldJumpOnRim(bot, ctx, pos, now);

  lookSafe(bot, yaw, 0, true);
  bot.setControlState('sprint', false);
  bot.setControlState('sneak', false);
  bot.setControlState('back', false);
  bot.setControlState('left', false);
  bot.setControlState('right', false);
  bot.setControlState('jump', wantJump);
  bot.setControlState('forward', wantForward);
}

function startMovement() {
  if (moving) return log('Di chuyển đang BẬT sẵn.');
  clearInterval(moveTimer);
  moving = true;
  const now = Date.now();
  for (const bot of bots.values()) {
    if (bot.entity) {
      bot.ctx.moveSamplePos = { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z };
      bot.ctx.moveSampleAt = now;
    }
  }
  moveTimer = setInterval(() => {
    const tickNow = Date.now();
    for (const bot of bots.values()) {
      try {
        movementTick(bot, tickNow);
      } catch (err) {
        log(`${bot.username}: lỗi di chuyển (${errMsg(err)})`);
      }
    }
  }, CONFIG.moveIntervalMs);
  log('Đã BẬT di chuyển về Mid.');
}

function stopMovement() {
  if (!moving) return log('Di chuyển đang TẮT sẵn.');
  moving = false;
  clearInterval(moveTimer);
  moveTimer = null;
  for (const bot of bots.values()) {
    try { bot.clearControlStates(); } catch (_) {}
  }
  log('Đã DỪNG di chuyển.');
}

// =============== CHAT BOT ===============
function sendBotChat(rawArgs) {
  if (!rawArgs.length) return log('Dùng: chat <nội dung> | chat <TEN> <nội dung>');

  const firstAsName = findName(rawArgs[0]);
  let targetBot = null;
  let message = '';

  if (firstAsName && rawArgs.length >= 2) {
    targetBot = bots.get(norm(firstAsName));
    message = rawArgs.slice(1).join(' ').trim();
    if (!message) return log('Nội dung chat không được để trống.');
    if (!targetBot || !isAlive(targetBot)) return log(`${firstAsName}: chưa online để chat.`);
    targetBot.chat(message);
    return log(`[Chat -> ${firstAsName}]: ${message}`);
  }

  message = rawArgs.join(' ').trim();
  if (!message) return log('Nội dung chat không được để trống.');

  let sent = 0;
  for (const b of bots.values()) {
    if (!isAlive(b)) continue;
    try {
      b.chat(message);
      sent++;
    } catch (err) {
      log(`${b.username}: lỗi chat (${errMsg(err)})`);
    }
  }
  log(`[Chat -> ${sent} bot online]: ${message}`);
}

// =============== CLI & KHỞI ĐỘNG ===============
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  joinAbort = true;
  if (moveTimer) clearInterval(moveTimer);
  if (keeperTimer) clearInterval(keeperTimer);
  if (memTimer) clearInterval(memTimer);
  for (const t of pendingReconnect.values()) clearTimeout(t);
  pendingReconnect.clear();
  queue.clear();

  for (const [key, bot] of bots) {
    try { bot.quit(); } catch (_) {}
    cleanupBot(bot, key);
  }
  rl.close();
  setTimeout(() => process.exit(process.exitCode || 0), 400);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
rl.on('close', () => { if (process.stdin.isTTY) shutdown(); });

function showHelp() {
  console.log(`
Lệnh:
  joinall | join1..join${GROUPS.length} | join N | join TEN   Kết nối (N = số nhóm)
  stopjoin                                       Hủy tiến trình join đang chờ
  leave TEN | leave all                          Ngắt kết nối
  reconnect all | reconnect TEN                  Kết nối lại
  relogin [TEN]                                  Gửi lại /login thủ công
  chat [TEN] <nội dung>                          Cho 1 bot hoặc toàn bộ bot online chat
  on | off                                       Bật/tắt di chuyển
  target X Y Z                                   Đổi tọa độ đích
  status | groups | help | quit                  Xem trạng thái / danh sách nhóm`);
}

function showGroups() {
  GROUPS.forEach((g, idx) => {
    const items = g.map(u => {
      const k = norm(u);
      if (blocked.has(k)) return `${u}[BAN]`;
      const b = bots.get(k);
      if (b?.ctx.inPit) return `${u}[Pit]`;
      if (b?.entity) return `${u}[Hub]`;
      if (b) return `${u}[Conn]`;
      if (queue.has(k) || pendingReconnect.has(k)) return `${u}[Wait]`;
      return `${u}[Off]`;
    });
    log(`Nhóm ${idx + 1}: ${items.join(', ')}`);
  });
}

function showStatus() {
  let inPit = 0;
  const now = Date.now();
  for (const b of bots.values()) {
    if (b.ctx.inPit) inPit++;
    const e = b.entity;
    if (!e) {
      log(`${b.username}: connecting | chưa spawn (${Math.round((now - b.ctx.startAt) / 1000)}s)`);
      continue;
    }
    const p = e.position;
    log(`${b.username}: online | ${isHubPos(p) ? 'Hub' : 'Pit'} (${p.x.toFixed(1)}, ${p.y.toFixed(1)}, ${p.z.toFixed(1)}) | gói cuối ${Math.round((now - b.ctx.lastPacketAt) / 1000)}s trước`);
  }
  for (const k of pendingReconnect.keys()) log(`${NAME_MAP.get(k) || k}: đang chờ reconnect (lỗi liên tiếp: ${failCount.get(k) || 0})`);
  for (const k of blocked) log(`${NAME_MAP.get(k) || k}: BỊ CHẶN tự kết nối (gõ join TEN để mở lại)`);

  const m = process.memoryUsage();
  log(`Tổng: ${bots.size}/${ALL_USERNAMES.length} | Pit: ${inPit} | Di chuyển: ${moving ? 'BẬT' : 'TẮT'} | Queue: ${queue.size} | Chờ reconnect: ${pendingReconnect.size} | RAM: ${(m.heapUsed / MB).toFixed(0)}MB / ${(m.rss / MB).toFixed(0)}MB`);
}

function reconnectAll() {
  let n = 0;
  for (const u of ALL_USERNAMES) {
    const k = norm(u);
    if (blocked.has(k) || !(bots.has(k) || pendingReconnect.has(k))) continue;
    failCount.delete(k);
    if (enqueueConnect(u, true)) n++;
  }
  log(`Đã xếp hàng reconnect ${n} bot.`);
}

function leaveAll() {
  joinAbort = true;
  let n = 0;
  for (const u of ALL_USERNAMES) if (leaveBot(u)) n++;
  log(`Đã ngắt ${n} bot.`);
}

function handleCommand(cmd, args) {
  const name = findName(args[0]);
  switch (cmd) {
    case '': break;
    case 'joinall': fire(joinAllGroups()); break;
    case 'stopjoin':
      joinAbort = true;
      log('Đã yêu cầu hủy tiến trình join đang chờ (bot đã kết nối vẫn giữ nguyên).');
      break;
    case 'join':
      if (/^\d+$/.test(args[0] || '')) return runGroup(Number(args[0]));
      if (!name) return log('Tên không hợp lệ.');
      blocked.delete(norm(name));
      if (!enqueueConnect(name)) log(`${name}: đã kết nối/đang chờ.`);
      break;
    case 'leave':
      if (norm(args[0]) === 'all') return leaveAll();
      log(name && leaveBot(name) ? `${name}: đã ngắt.` : 'Không tìm thấy bot.');
      break;
    case 'reconnect':
      if (norm(args[0]) === 'all') return reconnectAll();
      if (!name) return log('Dùng: reconnect all | reconnect TEN');
      blocked.delete(norm(name));
      failCount.delete(norm(name));
      log(`${name}: reconnect thủ công`);
      enqueueConnect(name, true);
      break;
    case 'relogin':
      if (name) {
        const b = bots.get(norm(name));
        if (!b || !isAlive(b)) return log(`${name}: chưa online.`);
        sendLogin(b);
        return log(`${name}: đã gửi lại /login`);
      }
      for (const b of bots.values()) if (isAlive(b)) sendLogin(b);
      log('Đã gửi lại /login cho toàn bộ bot online.');
      break;
    case 'chat':
    case 'say':
      sendBotChat(args);
      break;
    case 'on': startMovement(); break;
    case 'off': stopMovement(); break;
    case 'target':
      if (args.length === 3 && args.every(v => v !== '' && Number.isFinite(Number(v)))) {
        target = { x: Number(args[0]), y: Number(args[1]), z: Number(args[2]) };
        log(`Đích mới: ${JSON.stringify(target)}`);
      } else {
        log('Dùng: target X Y Z');
      }
      break;
    case 'status': showStatus(); break;
    case 'groups': showGroups(); break;
    case 'help': showHelp(); break;
    case 'quit': case 'exit': shutdown(); break;
    default: {
      const m = /^join(\d+)$/.exec(cmd);
      if (m) runGroup(Number(m[1]));
      else log('Lệnh sai. Gõ help để xem.');
    }
  }
}

async function main() {
  const problems = validateGroups();
  if (problems.length) {
    problems.forEach(p => console.error(`[Cấu hình] ${p}`));
    rl.close();
    return process.exit(1);
  }

  if (!CONFIG.password) CONFIG.password = ((await askSecret('Mật khẩu bot: ')) || '').trim();
  if (!CONFIG.password) {
    rl.close();
    return process.exit(1);
  }

  log(`Server: ${CONFIG.host}:${CONFIG.port} (${CONFIG.version}) | ${ALL_USERNAMES.length} bot / ${GROUPS.length} nhóm | Nghỉ giữa nhóm: ${CONFIG.groupGapMin}p | Tâm: (${target.x}, ${target.y}, ${target.z}) | Di chuyển: TẮT (gõ "on" để chạy)`);
  startKeeper();
  showHelp();

  const auto = (process.env.AUTO_JOIN || '').toLowerCase();
  if (auto === 'all') fire(joinAllGroups());
  else if (/^\d+$/.test(auto)) runGroup(Number(auto));

  for await (const line of rl) {
    if (shuttingDown) break;
    const [cmd = '', ...args] = line.trim().split(/\s+/);
    try {
      handleCommand(cmd.toLowerCase(), args);
    } catch (err) {
      log(`Lỗi lệnh "${cmd}": ${errMsg(err)}`);
    }
  }
}

main().catch(err => {
  console.error('[Fatal]:', errMsg(err));
  shutdown();
});