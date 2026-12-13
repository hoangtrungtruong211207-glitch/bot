const os = require('os');
const mineflayer = require('mineflayer');
const Vec3 = require('vec3');
const readline = require('readline');

// ⚡ AUTO-SET PROCESS PRIORITY TO HIGH
try {
  os.setPriority(os.constants.priority.PRIORITY_HIGH);
  console.log(`🚀 Node.js Process [PID: ${process.pid}] Priority successfully set to HIGH.`);
} catch (err) {
  console.log(`⚠️ Could not set High Priority (run as Administrator if needed): ${err.message}`);
}

// 🤫 SILENCE SPAM & CHOKE HEAVY NET PACKETS
const originalStderrWrite = process.stderr.write;
process.stderr.write = function (chunk, encoding, callback) {
  const msg = typeof chunk === 'string' ? chunk : chunk.toString();
  if (msg.includes('chunk failed to load') || msg.includes('PartialReadError') || msg.includes('packet_declare_recipes')) {
    if (callback) callback();
    return true;
  }
  return originalStderrWrite.apply(process.stderr, arguments);
};

process.on('uncaughtException', (err) => {
  if (err.message && (err.message.includes('PartialReadError') || err.message.includes('recipes'))) return;
  console.error(err);
});

// 🌐 Dedicated gaming address to bypass the web proxy block
const SERVER_HOST = 'play.3fmc.com'; 

// ⏳ CONFIG: Increased delay to 8 seconds per account to prevent ECONNRESET socket drops
const LOGIN_DELAY = 8000; 

// 👥 CONFIG: Map your usernames and passwords here directly
const GROUP_1 = { 
  usernames: ['KiroDz8', 'KiroDz9', 'AsunaX', 'KiroDz1', 'KiroDz11', 'Ylzzz'], 
  password: 'dmconcac' 
};

// FIX: Declare ALL_BOTS_CONFIG array before populating it
const ALL_BOTS_CONFIG = [];
GROUP_1.usernames.forEach(username => {
  ALL_BOTS_CONFIG.push({ username, password: GROUP_1.password });
});

let bots = [];
let isMovingActive = false;
let trackingInterval = null;
let autoResetInterval = null; // 🔄 10-Second Auto-Reset Timer
let allowPacketFilter = true; 

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

function createBot(config) {
  const bot = mineflayer.createBot({
    host: SERVER_HOST,
    username: config.username,
    version: '1.8.9',            
    skipValidation: true,        
    checkTimeoutInterval: 60 * 60 * 1000, 
    viewDistance: 'tiny'                  
  });

  bot.isSpawning = false;

  bot.on('inject_allowed', () => {
    bot._client.on('packet', (data, meta) => {
      if (allowPacketFilter) {
        if (['packet_declare_recipes', 'tags', 'named_sound_effect', 'sound_effect'].includes(meta.name)) {
          meta.name = 'void_packet';
          return;
        }
      }
    });
  });

  // 🛡️ TELEPORT PROTECTION (FORCED MOVE)
  bot.on('forcedMove', () => {
    bot.clearControlStates();
    bot.isSpawning = true;
    
    // Temporarily pause packet voiding on server transfer handoffs
    allowPacketFilter = false;

    setTimeout(() => {
      bot.isSpawning = false;
    }, 1200);

    setTimeout(() => {
      allowPacketFilter = true;
    }, 3000);
  });

  let hasLoggedIn = false;

  bot.on('spawn', () => {
    bot.physics.gravity = 0.08;
    bot.physics.terminalVelocity = 3.92;
    bot.physics.airdrag = 0.98;
    bot.physics.stepHeight = 1.0;

    // Reset movement keys so bot doesn't crawl
    bot.clearControlStates();

    // Pause movement processing briefly for server position sync
    bot.isSpawning = true;
    setTimeout(() => {
      bot.isSpawning = false;
    }, 500);

    // 🔑 3-SECOND DELAY BEFORE LOGIN COMMAND
    if (!hasLoggedIn) {
      setTimeout(() => {
        bot.chat(`/login ${config.password}`);
        console.log(`🔑 [${bot.username}] 3-second spawn delay finished. Login sent.`);
        hasLoggedIn = true;
      }, 3000); 
    }
  });

  bot.on('chat', (username, message) => {
    if (message === 'go') {
      openMenuAndClick(bot);
    }
  });

  bot.on('error', (err) => {
    console.log(`⚠️ [${bot.username || config.username}] Network Error: ${err.message}`);
  });

  bot.on('end', (reason) => {
    console.log(`❌ [${bot.username || config.username}] Disconnected. Reason: ${reason}`);
    bots = bots.filter(b => b !== bot);

    // 🔄 AUTO-RECONNECT: Wait 10 seconds and rejoin if dropped by ECONNRESET/socket disconnects
    setTimeout(() => {
      console.log(`🔄 Attempting to reconnect [${config.username}]...`);
      bots.push(createBot(config));
    }, 10000);
  });

  // Clean wipe on death to prevent stuck inputs upon respawn
  bot.on('death', () => {
    bot.clearControlStates();
    bot.isSpawning = true;
    setTimeout(() => {
      bot.respawn();
    }, 300);
  });

  return bot;
}

// 🔁 RELIABLE PIT MOVEMENT ENGINE
function startLiveMovementLoop() {
  if (trackingInterval) clearInterval(trackingInterval);
  isMovingActive = true;

  trackingInterval = setInterval(() => {
    if (!isMovingActive) return;

    bots.forEach((bot) => {
      if (!bot || !bot.entity || bot.isSpawning) return;

      const pos = bot.entity.position;

      // 🏃 STAGE 1: SPAWN PLATFORM (Y >= 110)
      if (pos.y >= 110) {
        bot.setControlState('forward', true);
        bot.setControlState('jump', true);
        bot.setControlState('back', false);
      } 
      // 🎯 STAGE 2: PIT FLOOR / FALLING (Y < 110)
      else {
        bot.setControlState('jump', false);

        // Distance from center target (0, Y, 0)
        const distToCenter = Math.sqrt(pos.x * pos.x + pos.z * pos.z);

        // If knocked away by players, walk back to 0 82 0
        if (distToCenter > 0.8) {
          bot.lookAt(new Vec3(0, pos.y, 0), true);
          bot.setControlState('forward', true);
          bot.setControlState('back', false);
        } else {
          // Reached destination, stop pushing forward
          bot.setControlState('forward', false);
          bot.setControlState('back', false);
        }
      }
    });
  }, 100);
}

// ⏱️ Start Auto 10-Second Refresh Loop
function startAutoReset() {
  stopAutoReset();
  
  autoResetInterval = setInterval(() => {
    if (!isMovingActive) return;
    
    stopMovementLoop();
    setTimeout(() => {
      startLiveMovementLoop();
    }, 200);
  }, 10000);
}

function stopAutoReset() {
  if (autoResetInterval) {
    clearInterval(autoResetInterval);
    autoResetInterval = null;
  }
}

// 🛡️ CLEAN MENU ACCESS & PACKET FILTER PAUSE
async function openMenuAndClick(bot) {
  try {
    // 1. Force-stop movement controls before interacting with GUI
    bot.clearControlStates();
    bot.isSpawning = true;

    // 2. Temporarily pause packet voiding for handshaking during server switch
    allowPacketFilter = false; 

    // 3. Use /menu command instead of arm swing / item click
    bot.chat('/menu');

    // 4. Listen once for window open
    bot.once('windowOpen', async (window) => {
      // Dynamic human reaction time delay (500ms - 900ms)
      const randomDelay = Math.floor(Math.random() * 400) + 500;
      await new Promise(resolve => setTimeout(resolve, randomDelay));
      
      // Slot 15 = Iron/Stone Sword for The Pit
      await bot.clickWindow(15, 0, 0);

      // Re-enable movement and packet filter after spawn/transfer settles
      setTimeout(() => {
        bot.isSpawning = false;
      }, 2000);

      setTimeout(() => { 
        allowPacketFilter = true; 
      }, 5000);
    });
  } catch (err) {
    bot.isSpawning = false;
    allowPacketFilter = true; 
  }
}

function stopMovementLoop() {
  isMovingActive = false;
  if (trackingInterval) clearInterval(trackingInterval);
  
  bots.forEach(bot => { 
    if (bot) {
      bot.clearControlStates();
    }
  });
}

function sendFilteredChat(targetGroupNames, text) {
  // 🛡️ Automatically pause packet voiding on /lobby or /hub transfers
  if (text.startsWith('/lobby') || text.startsWith('/hub')) {
    stopAutoReset();
    stopMovementLoop(); // Automatically freeze movement when going to hub
    allowPacketFilter = false;
    setTimeout(() => { allowPacketFilter = true; }, 5000);
  }

  bots.forEach(bot => {
    if (targetGroupNames.includes(bot.username)) bot.chat(text);
  });
}

function askForCommand() {
  rl.question('\nCommand (on/off/menu/chat/quit): ', (input) => {
    const command = input.trim().toLowerCase();
    
    if (command === 'on') {
      console.log('🚀 Pit movement engaged (with 10s auto-refresh enabled).');
      startLiveMovementLoop();
      startAutoReset();
      askForCommand();
    } else if (command === 'off') {
      console.log('🛑 Movements paused.');
      stopAutoReset();
      stopMovementLoop();
      askForCommand();
    } else if (command === 'menu') {
      console.log('⚔️ Executing menu rejoin (staggered delay applied)...');
      stopAutoReset();
      stopMovementLoop();

      bots.forEach((bot, index) => {
        if (bot && bot.entity) {
          // Stagger bots by 1.2 seconds each to prevent FastMenu detection
          setTimeout(() => openMenuAndClick(bot), index * 1200); 
        }
      });
      setTimeout(askForCommand, (bots.length * 1200) + 2000); 
    } 
    else if (command === 'chat') {
      rl.question('\n[ALL BOTS] Message: ', (text) => {
        sendFilteredChat(ALL_BOTS_CONFIG.map(b => b.username), text);
        askForCommand();
      });
    } else if (command === 'quit') {
      stopAutoReset();
      stopMovementLoop();
      bots.forEach(bot => { try { bot.quit(); } catch (e) {} });
      rl.close();
      process.exit(0);
    } else {
      askForCommand();
    }
  });
}

// Fire up connections sequentially for Group 1 only
ALL_BOTS_CONFIG.forEach((config, index) => {
  setTimeout(() => { 
    console.log(`📡 Opening session for [${config.username}] (${index + 1}/${ALL_BOTS_CONFIG.length})...`);
    bots.push(createBot(config)); 
  }, index * LOGIN_DELAY); 
});

// Command prompt trigger
setTimeout(() => {
  askForCommand();
}, ALL_BOTS_CONFIG.length * LOGIN_DELAY + 1000);