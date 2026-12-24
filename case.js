/*
 NOVA-XMD v2.0.0
 Dev     : Zach
 Asst    : Nova ❤️
 Studio  : LUMINAR Inc 🇰🇪
*/
const fs = require('fs');
const crypto = require('crypto');
const axios = require('axios'); 
const path = require('path');
const os = require('os');
const https = require('https');
const { pipeline } = require('stream/promises');
const { downloadContentFromMessage } = require('@whiskeysockets/baileys');
const settings = require('./settings');
const {
  isPremium, addPremium, delPremium,
  loadUserSettings, saveUserSettings,
  getSessionSetting, setSessionSetting,
  isGroupAdmin, normalizeNumber, cleanJidNumber,
} = require('./helper/function');
const { fromJid, formatUptime, measureSpeed } = require('./helper/utils');
const { applyFont, FONT_COUNT } = require('./helper/fonts');

global.botStartTime = global.botStartTime || Date.now();

// ─── DB Helpers ────────────────────────────────────────────────────────────────
const DB_BADWORDS  = './database/badwords.json';
const DB_WARNINGS  = './database/warnings.json';
const DB_AWAY      = './database/awaysettings.json';
const DB_MSGCODES  = './database/msgcodes.json';
const DB_DATAPACKS = './database/datapacks.json';
const DB_WALLET     = './database/wallet.json';
const DB_USAGE      = './database/usage.json';

function readJson(p)     { try { return JSON.parse(fs.readFileSync(p, 'utf-8')); } catch { return null; } }
function writeJson(p, d) { fs.writeFileSync(p, JSON.stringify(d, null, 2)); }

function getBadWords()       { return readJson(DB_BADWORDS) || []; }
function saveBadWords(d)     { writeJson(DB_BADWORDS, d); }
function getWarnings()       { return readJson(DB_WARNINGS) || {}; }
function saveWarnings(d)     { writeJson(DB_WARNINGS, d); }
function getAwaySettings()   { return readJson(DB_AWAY) || { enabled: false, message: '' }; }
function saveAwaySettings(d) { writeJson(DB_AWAY, d); }
function getMsgCodes()       { return readJson(DB_MSGCODES) || { enabled: false, codes: [] }; }
function saveMsgCodes(d)     { writeJson(DB_MSGCODES, d); }
function getDataPacks()      { return readJson(DB_DATAPACKS) || {}; }
function saveDataPacks(d)    { writeJson(DB_DATAPACKS, d); }

function getUsage()   { return readJson(DB_USAGE) || {}; }
function saveUsage(d) { writeJson(DB_USAGE, d); }

function hashPin(pin) { return crypto.createHash('sha256').update(pin).digest('hex'); }

function getWalletDB()   { return readJson(DB_WALLET) || {}; }
function saveWalletDB(d) { writeJson(DB_WALLET, d); }

function getWallet(sessionName, number) {
  const db = getWalletDB();
  if (!db[sessionName]) db[sessionName] = {};
  let entry = db[sessionName][number];

  if (typeof entry === 'number') entry = { balance: entry, pin: null, lastDaily: 0 };
  if (!entry) entry = { balance: 100, pin: null, lastDaily: 0 };

  const defaults = {
    title: null, theme: 'classic', dailyBoost: 0, insuranceTokens: 0, luckSpinsLeft: 0, streak: 0,
    loanAmount: 0, loanTier: 0,
    referralsToday: 0, referralResetDate: 0, hasRedeemedReferral: false,
    lastAdjob: 0, lastPoll: 0, lastSubmit: 0, lastAdvertSubmit: 0,
    triviaStreak: 0,
  };
  entry = { ...defaults, ...entry };

  db[sessionName][number] = entry;
  saveWalletDB(db);
  return entry;
}
function saveWallet(sessionName, number, entry) {
  const db = getWalletDB();
  if (!db[sessionName]) db[sessionName] = {};
  db[sessionName][number] = entry;
  saveWalletDB(db);
}
function getBalance(sessionName, number) { return getWallet(sessionName, number).balance; }
function setBalance(sessionName, number, amount) {
  const w = getWallet(sessionName, number);
  w.balance = Math.max(0, amount);
  saveWallet(sessionName, number, w);
}

const SHOP_ITEMS = [
  { id: 'title_champion', name: '🏆 Champion Title',    price: 50,  type: 'title',   value: '🏆 Champion' },
  { id: 'title_vip',      name: '👑 VIP Title',         price: 100, type: 'title',   value: '👑 VIP' },
  { id: 'theme_gold',     name: '🌟 Gold Wallet Theme', price: 80,  type: 'theme',   value: 'gold' },
  { id: 'theme_neon',     name: '💜 Neon Wallet Theme', price: 80,  type: 'theme',   value: 'neon' },
  { id: 'daily_boost',    name: '⚡ Daily Boost (+5/day, permanent)', price: 150, type: 'dailyBoost', value: 5 },
  { id: 'insurance',      name: '🛡️ Bet Insurance (50% refund on next lost bet)', price: 30, type: 'insurance', value: 1 },
  { id: 'luck',           name: '🍀 Luck Boost (better odds, next 3 spins)', price: 40, type: 'luck', value: 3 },
];


const antideleteStore = new Map();
// ─── Active user message counter ──────────────────────────────────────────────
const activeMsgCount = new Map(); // key: `sessionName:chatJid` → Map<senderJid, count>

function trackMsgActivity(sessionName, chatJid, senderJid) {
  const key = `${sessionName}:${chatJid}`;
  if (!activeMsgCount.has(key)) activeMsgCount.set(key, new Map());
  const chat = activeMsgCount.get(key);
  chat.set(senderJid, (chat.get(senderJid) || 0) + 1);
}
const chatbotSessions = new Map();
const gameSessions = new Map();
const triviaSessions = new Map();
const blackjackSessions = new Map();
const activityCooldowns = new Map(); // sessionName:number -> last reward timestamp
const pvpChallenges = new Map();     // sessionName:targetNumber -> { from, bet, game, expiresAt }
const advertSessions = new Map();    // sessionName:number -> { project, link, issuedAt }
const holdemTables = new Map();      // remoteJid -> table state

const LOAN_TIERS = [50, 100, 200, 500]; // ARCANE limit unlocked per tier, 0-indexed
const PVP_HOUSE_CUT = 0.08; // 8% of pot
const PVP_TIMEOUT_MS = 2 * 60 * 1000; // 2 min to accept/decline

const AD_PROJECTS = [
  { name: 'HIVE', link: 'https://zacharia316.github.io/HIVE/' },
  { name: 'Echo', link: 'https://zacharia316.github.io/Echo/' },
  { name: 'Sparks', link: 'https://sparks-dating-app-13t1.vercel.app/' },
  { name: 'LUMINAR Music Studio', link: 'https://zacharia316.github.io/LUMINAR-Music-studio/' },
  { name: 'NILE-TV', link: 'https://zacharia316.github.io/NILE-TV/' },
  { name: 'NorthStream2', link: 'https://zacharia316.github.io/NorthStream2/' },
  { name: 'Codris Academy', link: 'https://zacharia316.github.io/Codris-Academy-/' },
];

function storeMsg(sessionName, m) {
  if (!antideleteStore.has(sessionName)) antideleteStore.set(sessionName, new Map());
  const store = antideleteStore.get(sessionName);
  if (m.message && Object.keys(m.message).length > 0) store.set(m.key.id, m);
  if (store.size > 500) store.delete(store.keys().next().value);
}
function getStoredMsg(sessionName, msgId) {
  const store = antideleteStore.get(sessionName);
  return store ? store.get(msgId) : null;
}
async function downloadMedia(msg, type) {
  const stream = await downloadContentFromMessage(msg, type);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}
function getMediaType(msgObj) {
  if (msgObj.imageMessage) return { type: 'image', inner: msgObj.imageMessage };
  if (msgObj.videoMessage) return { type: 'video', inner: msgObj.videoMessage };
  if (msgObj.audioMessage) return { type: 'audio', inner: msgObj.audioMessage };
  if (msgObj.stickerMessage) return { type: 'sticker', inner: msgObj.stickerMessage };
  if (msgObj.documentMessage) return { type: 'document', inner: msgObj.documentMessage };
  return null;
}
function httpsGet(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'NOVA-XMD/2.0' } }, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve(data));
    }).on('error', reject);
  });
}

// ─── R-Bots Free APIs (base + shared parser) ──────────────────────────────────
const RBOTS_BASE = 'https://r-bots-free-apis.co08.art/api/v1/api';

// Pulls a media/download URL out of whatever shape the R-Bots endpoint returns.
function extractRbotsUrl(d) {
  if (!d) return null;
  if (typeof d.result === 'string' && /^https?:\/\//.test(d.result)) return d.result;
  if (typeof d.results === 'string' && /^https?:\/\//.test(d.results)) return d.results;
  const direct = (
    d.result?.url || d.result?.download_url || d.result?.downloadUrl ||
    d.result?.data?.url || d.result?.[0]?.url || d.url || d.download_url || null
  );
  if (direct) return direct;
  // Fallback: some endpoints use field names we haven't seen yet (link, video, dl, etc).
  // Walk the object and grab the first string that looks like a direct media URL.
  const seen = new Set();
  const stack = [d];
  let weakCandidate = null;
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    for (const val of Object.values(node)) {
      if (typeof val === 'string' && /^https?:\/\/\S+\.(mp4|mp3|m3u8|webm|jpg|jpeg|png|webp)(\?\S*)?$/i.test(val)) {
        return val;
      }
      if (!weakCandidate && typeof val === 'string' && /^https?:\/\//.test(val) && val.length > 15) {
        weakCandidate = val;
      }
      if (val && typeof val === 'object') stack.push(val);
    }
  }
  return weakCandidate;
}

// Pulls plain text (AI replies, lyrics, etc.) out of the same family of responses.
function extractRbotsText(d) {
  if (!d) return null;
  if (typeof d.results === 'string') return d.results;
  if (typeof d.result === 'string') return d.result;
  return d.result?.text || d.result?.lyrics || d.result?.message || null;
}

// Some R-Bots endpoints (image gen especially) return the raw image bytes directly
// instead of a JSON wrapper. This fetches as a buffer first and checks the actual
// content-type, so it works either way without guessing.
async function fetchRbotsImage(url, timeout) {
  const res = await axios.get(url, { responseType: 'arraybuffer', timeout });
  const contentType = String(res.headers?.['content-type'] || '');
  if (contentType.startsWith('image/')) {
    return { buffer: Buffer.from(res.data) };
  }
  // Not an image — likely JSON (or text) wrapping a URL. Try to parse it.
  let parsed;
  try { parsed = JSON.parse(Buffer.from(res.data).toString('utf-8')); } catch { parsed = null; }
  const imgUrl = parsed ? extractRbotsUrl(parsed) : null;
  if (imgUrl) return { url: imgUrl };
  // Last resort: some servers mislabel the content-type but still send image bytes.
  const buf = Buffer.from(res.data);
  if (buf.length > 500) return { buffer: buf };
  throw new Error('No image returned');
}
// ─── STATUS COMMANDS ────────────────────────────────────────────────────────

const NOVA_CAPTIONS = {
  quote: [
    "Nova dropping wisdom again 🔥 — LUMINAR Inc 🇰🇪",
    "Nova said sit down and take notes 📖 — LUMINAR Inc 🇰🇪",
    "Nova is feeling philosophical today 🧠 — LUMINAR Inc 🇰🇪",
    "Nova woke up and chose wisdom ✨ — LUMINAR Inc 🇰🇪",
    "Deep thoughts by Nova 🌙 — LUMINAR Inc 🇰🇪",
  ],
  joke: [
    "Nova said laugh or cry, your choice 😂 — LUMINAR Inc 🇰🇪",
    "Nova is not responsible for any injuries from laughing 💀 — LUMINAR Inc 🇰🇪",
    "Nova found this funny. You might not. That's okay 🙃 — LUMINAR Inc 🇰🇪",
    "Nova's comedy hour, you're welcome 🎤 — LUMINAR Inc 🇰🇪",
    "If you don't laugh Nova will be devastated 😭 — LUMINAR Inc 🇰🇪",
  ],
  meme: [
    "Nova found this and couldn't resist 💀 — LUMINAR Inc 🇰🇪",
    "Nova is bored and this is your problem now 🙃 — LUMINAR Inc 🇰🇪",
    "Nova has no regrets posting this 😭 — LUMINAR Inc 🇰🇪",
    "Nova said the people need to see this 👀 — LUMINAR Inc 🇰🇪",
    "Nova at 3am making decisions 💀 — LUMINAR Inc 🇰🇪",
  ],
};

function randCaption(type) {
  const arr = NOVA_CAPTIONS[type];
  return arr[Math.floor(Math.random() * arr.length)];
}

const COMMANDS = {};
function registerCmd(name, handler) { COMMANDS[name] = handler; }

// Load saved data packs as live commands on startup
(function loadDataPackCmds() {
  const packs = getDataPacks();
  for (const provider of Object.keys(packs)) {
    COMMANDS[provider] = async (conn, m, args, ctx) => {
      const p = getDataPacks();
      const info = p[provider];
      if (!info) return fReply(conn, m, `❌ No data pack for: ${provider}`, ctx.sessionName);
      await fReply(conn, m, info, ctx.sessionName);
    };
  }
})();
async function fReply(conn, m, text, sessionName) {
  const fontNum = getSessionSetting(sessionName, 'font', 1);
  const out = (fontNum && fontNum > 1) ? applyFont(text, fontNum) : text;
  await conn.sendMessage(m.key.remoteJid, { text: out }, { quoted: m });
}
async function plainReply(conn, m, text) {
  await conn.sendMessage(m.key.remoteJid, { text }, { quoted: m });
}
function getQuotedCtx(m) { return m.message?.extendedTextMessage?.contextInfo || null; }
function getQuotedMsg(m) { return m.message?.extendedTextMessage?.contextInfo?.quotedMessage || null; }
function getMsgText(m) {
  return (
    m.message?.conversation ||
    m.message?.extendedTextMessage?.text ||
    m.message?.imageMessage?.caption ||
    m.message?.videoMessage?.caption ||
    m.message?.documentMessage?.caption || ''
  );
}
function getMentioned(m) { return m.message?.extendedTextMessage?.contextInfo?.mentionedJid || []; }
function resolveTarget(m, args) {
  const ctx = getQuotedCtx(m);
  if (ctx?.participant) return ctx.participant;
  if (ctx?.remoteJid && !ctx.remoteJid.endsWith('@g.us')) return ctx.remoteJid;
  const mentioned = getMentioned(m);
  if (mentioned.length) return mentioned[0];
  if (args[0]) {
    const num = args[0].replace(/[^0-9]/g, '');
    if (num) return `${num}@s.whatsapp.net`;
  }
  return null;
}
registerCmd('menu', async (conn, m, args, ctx) => {
  const { prefix, sessionName } = ctx;
  const us = loadUserSettings(sessionName);
  const fontNum = us.font || 1;
  const botName = us.botName || settings.BOT_NAME || 'NOVA-XMD';
  const menuImg = us.menuImage || settings.MENU_IMAGE;
  const mode = us.mode || 'public';
  const uptime = formatUptime(Date.now() - global.botStartTime);
  const speed = measureSpeed();
  const now = new Date();
  const dateStr = now.toLocaleDateString('en-GB');
  const timeStr = now.toLocaleTimeString('en-GB');
  const totalCmds = Object.keys(COMMANDS).length;
  const readmore = '\u200e\u200b'.repeat(1000);
  let ownerName = us.ownerName || conn.user?.name || conn.user?.verifiedName || 'Owner';


  const sections = {
    '⚙️ GENERAL': ['menu','ping','uptime','runtime','owner','help','devinfo','pair'],
   '🤖 AI': ['ai','ask','gpt','gpt5','imagine','dalle','txt2img','codeai','advice','chatboton','suno','chatbotoff'],
    '🎭 FUN': ['joke','fact','quote','compliment','dare','truth','roast','8ball','meme2.0','fact2.0','meme','villain','ship', 'wordchain', 'qr', 'crypto', 'shortenurl', 'slots', 'voicenote', 'randomuser', 'mock', 'reverse', 'aesthetic', 'binary'],
    '⚡ SPARK AI': ['spark','sparknews','sparkimg','dictionary','tr','neon','sketch'],
    '🎵 MUSIC': ['play','video','lyrics','spotify'],
    '🎌 ANIME': ['anime','animedl','manga'],
    '🛒 SHOPPING': ['price'],
    '*🍔COOKBOOK*':  ['recipe'],
    '📥 DOWNLOADS': ['ig','fb','tiktok','twitter','ytmp3','ytmp4','spotify','mediafire','veo3','apk'],
    '🎵 MEDIA': ['sticker','toimg','vv', 'vv2','copy','tts','say','edit','voicemenu','setvoice'],
    '🌐 WEB': ['google','wiki','weather','news','screenshot', 'wallpaper', 'pintrest2','pinterest','ipinfo'],
    '📊 DATA': ['crypto','currency','calculate'],
    '🔧 DEV TOOLS': ['upload','upload2','pastebin','github','npm','base64','hash','genpass','uuid','shorturl','encode','decode'],
    '🎮 GAMES': ['rps','guess','wordchain','slots','trivia','answer','coinflip','dice','blackjack','hit','stand'],
    '🪙 ARCANE ECONOMY': ['balance','wallet','setpin','daily','tasks','send','shop','buy','inventory','leaderboard','borrow','repay','loan','myref','redeem','adjob','poll','submit','getadvert','submitadvert'],
    '🎰 CASINO PVP': ['challenge','accept','decline','holdem'],
    '👥 GROUP': ['tagall','groupinfo','promote','demote','kick','add','mute','unmute','group','antilink','antidelete','setbadword','lisactive','AFK','deletebadword'],
    '👤 PROFILE': ['getpp','bio','id','listonline'],
    '🟢STATUS':  ['tostatus','novastatus'],
    '📦 DATA PACKS': ['setdata','deletedata','datamenu'],
    '🎬 MOVIES': ['movie', 'trailer'],
    '⚙️ OWNER': ['setprefix','setbotname','setmenuimg','setfonts','fonts','addprem','delprem','public','self','ban','unban','autoviewstatus','autolikestatus','block','setaway','deleteaway','setmsgcode','deletemsgcode','xv'],
  };

  let cmdSections = '';
  for (const [cat, cmds] of Object.entries(sections)) {
    const available = cmds.filter(c => COMMANDS[c]);
    if (available.length) {
      cmdSections += `\n┌─「 ${cat} 」\n`;
      cmdSections += available.map(c => `│ ◈ ${prefix}${c}`).join('\n');
      cmdSections += '\n└────────────────\n';
    }
  }

  const freeText = applyFont('*VOX 🥵🦹 MACHINA*', 5);

  let menuText =
    `▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓\n` +
    `⟢ 🌑 *${botName}* 🌑 ⟣\n` +
    `𝘣𝘺 𝘡𝘢𝘤𝘩 & 𝘕𝘰𝘷𝘢 · 𝘓𝘜𝘔𝘐𝘕𝘈𝘙\n` +
    `▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓\n\n` +
    `➤ 👤 *OWNER*   :: ${ownerName}\n` +
    `➤ ⚡ *PREFIX*  :: \`${prefix}\`\n` +
    `➤ 🌐 *MODE*    :: ${mode}\n` +
    `➤ ⏱️ *UPTIME*  :: ${uptime}\n` +
    `➤ 🚀 *SPEED*   :: ${speed}ms\n` +
    `➤ 📅 *DATE*    :: ${dateStr} | ${timeStr}\n` +
    `➤ 📦 *CMDS*    :: ${totalCmds}\n` +
    `➤ 🏢 *STUDIO*  :: LUMINAR Inc 🇰🇪\n` +
    `➤ 🔖 *VERSION* :: 2.0.0\n\n` +
    `_"Built different. Built by LUMINAR."_ 💚\n` +
    `${freeText}\n` +
    readmore +
    `\n▓▓▓ ⚙️ *COMMAND LIST* ⚙️ ▓▓▓\n` +
    cmdSections +
    `\n[ 🟢 SYSTEM ONLINE ]`;

  if (fontNum > 1) menuText = applyFont(menuText, fontNum);
  try {
    let imgMsg;
    if (menuImg && menuImg !== 'quoted' && menuImg.startsWith('http')) {
      imgMsg = { image: { url: menuImg }, caption: menuText };
    } else if (menuImg && fs.existsSync(menuImg)) {
      imgMsg = { image: fs.readFileSync(menuImg), caption: menuText };
    } else throw new Error('no image');
    await conn.sendMessage(m.key.remoteJid, imgMsg, { quoted: m });
  } catch {
    await conn.sendMessage(m.key.remoteJid, { text: menuText }, { quoted: m });
  }
});

registerCmd('help', async (conn, m, args, ctx) => {
  if (!args[0]) return fReply(conn, m, `ℹ️ Use *${ctx.prefix}menu* to see all commands.\nSpecific help: ${ctx.prefix}help <command>`, ctx.sessionName);
  const cmd = args[0].toLowerCase();
  const helps = {
    sticker: 'Reply to image/video: .sticker',
    ai: 'Ask AI: .ai <question>',
    imagine: 'AI image: .imagine <prompt>',
    play: 'Play music: .play <song name>',
    ig: 'Download IG video: .ig <url>',
    chatboton: 'Turn on AI chatbot mode',
    antilink: '.antilink off/del/warn/kick',
  };
  await fReply(conn, m, helps[cmd] ? `📖 *${cmd}*\n${helps[cmd]}` : `❓ No help for: ${cmd}`, ctx.sessionName);
});

registerCmd('devinfo', async (conn, m, args, ctx) => {
  await fReply(conn, m,
    `🌑 *NOVA-XMD — Dev Info*\n\n` +
    `🏛️ *Company* : LUMINAR Inc\n` +
    `👨‍💻 *Head Dev* : Zach\n` +
    `🤖 *Assistant Dev* : Nova ❤️\n` +
    `📧 *Email* : zappyblues234@gmail.com\n` +
    `🌐 *Projects* : sparks-dating-app-13t1.vercel.app\n` +
    `💻 *Github* : github.com/Zacharia316\n\n` +
    `_"Built different. Built by LUMINAR." 🇰🇪_`,
    ctx.sessionName
  );
});

registerCmd('pair', async (conn, m, args, ctx) => {
  const tgLink = settings.TELEGRAM_BOT_LINK || 'https://t.me/Blueeyemusicgenbot';
  await fReply(conn, m,
    `🌑 *NOVA-XMD Pairing*\n\n` +
    `To pair your number visit our\nTelegram bot below 👇\n\n` +
    `🤖 ${tgLink}\n\n` +
    `_Powered by LUMINAR Inc 🇰🇪_`,
    ctx.sessionName
  );
});


registerCmd('ping', async (conn, m, args, ctx) => {
  const start = Date.now();
  await fReply(conn, m, `🏓 *Pong!*\n⚡ ${Date.now() - start}ms`, ctx.sessionName);
});

registerCmd('uptime', async (conn, m, args, ctx) => {
  await fReply(conn, m, `⏱️ *Uptime:* ${formatUptime(Date.now() - global.botStartTime)}`, ctx.sessionName);
});

registerCmd('runtime', async (conn, m, args, ctx) => {
  const mem = process.memoryUsage();
  await fReply(conn, m,
    `🖥️ *NOVA-XMD System*\n\n` +
    `⏱️ Uptime: ${formatUptime(Date.now() - global.botStartTime)}\n` +
    `💾 RAM: ${(mem.heapUsed / 1024 / 1024).toFixed(2)} MB\n` +
    `💻 Platform: ${os.platform()}\n` +
    `🔢 Node: ${process.version}\n` +
    `🏗️ LUMINAR Inc 🇰🇪`,
    ctx.sessionName
  );
});

registerCmd('owner', async (conn, m, args, ctx) => {
  const us = loadUserSettings(ctx.sessionName);

  // Auto-pull owner from DB, else from bot login
  const ownerNumRaw = us.ownerNumber || conn.user.id.split(':')[0].split('@')[0];
  const ownerName = us.ownerName || conn.user.name || conn.user.pushName || 'Owner';
  const ownerNum = ownerNumRaw.startsWith('+')? ownerNumRaw : `+${ownerNumRaw}`;
  const ownerJid = `${ownerNumRaw}@s.whatsapp.net`;

  // vCard so it drops as a contact too
  const vcard = `BEGIN:VCARD
VERSION:3.0
FN:${ownerName}
TEL;type=CELL;type=VOICE;waid=${ownerNumRaw}:${ownerNum}
ORG:LUMINAR Inc 🇰🇪
END:VCARD`;

  // Send contact first
  await conn.sendMessage(m.key.remoteJid, {
    contacts: {
      displayName: ownerName,
      contacts: [{ vcard }]
    }
  }, { quoted: m });

  // Then send buttonsMessage
  await conn.sendMessage(m.key.remoteJid, {
    contentText: `👑 *NOVA-XMD Owner*\n\n👤 ${ownerName}\n📱 ${ownerNum}\n\n_LUMINAR Inc 🇰🇪_`,
    footerText: 'Tap below to contact',
    buttons: [
      { buttonId: `https://wa.me/${ownerNumRaw}`, buttonText: { displayText: '💬 Chat Owner' }, type: 1 },
      { buttonId: `.menu`, buttonText: { displayText: '📜 Menu' }, type: 1 }
    ],
    headerType: 1,
    contextInfo: {
      mentionedJid: [ownerJid]
    }
  }, { quoted: m });
});

registerCmd('recipe', async (conn, m, args, ctx) => {
  const query = args.join(' ');
  if (!query) return fReply(conn, m, `Usage: ${ctx.prefix}recipe <food name>`, ctx.sessionName);
  await fReply(conn, m, `🍽️ _Searching recipe for_ *${query}*...`, ctx.sessionName);
  try {
    const data = await httpsGet(`https://www.themealdb.com/api/json/v1/1/search.php?s=${encodeURIComponent(query)}`);
    const parsed = JSON.parse(data);
    const meal = parsed?.meals?.[0];
    if (!meal) return fReply(conn, m, `❌ No recipe found for: *${query}*`, ctx.sessionName);

    // Build ingredients list
    const ingredients = [];
    for (let i = 1; i <= 20; i++) {
      const ing = meal[`strIngredient${i}`];
      const measure = meal[`strMeasure${i}`];
      if (ing && ing.trim()) ingredients.push(`▪️ ${measure?.trim() || ''} ${ing.trim()}`.trim());
    }

    const instructions = meal.strInstructions?.substring(0, 800) || 'No instructions.';
    const text =
      `🍽️ *${meal.strMeal}*\n` +
      `🌍 *Cuisine:* ${meal.strArea || 'Unknown'}\n` +
      `🏷️ *Category:* ${meal.strCategory || 'Unknown'}\n\n` +
      `🧂 *Ingredients:*\n${ingredients.join('\n')}\n\n` +
      `👨‍🍳 *Instructions:*\n${instructions}${meal.strInstructions?.length > 800 ? '...' : ''}\n\n` +
      `_Powered by LUMINAR Inc 🇰🇪_`;

    if (meal.strMealThumb) {
      // Stream image directly
      const imgRes = await axios.get(meal.strMealThumb, { responseType: 'stream', timeout: 15000 });
      const chunks = [];
      for await (const chunk of imgRes.data) chunks.push(chunk);
      const imgBuffer = Buffer.concat(chunks);
      await conn.sendMessage(m.key.remoteJid, { image: imgBuffer, caption: text }, { quoted: m });
    } else {
      await fReply(conn, m, text, ctx.sessionName);
    }
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('ai', async (conn, m, args, ctx) => {
  const query = args.join(' ');
  if (!query) return fReply(conn, m, `Usage: ${ctx.prefix}ai <question>`, ctx.sessionName);
  await fReply(conn, m, '🤖 _Thinking..._', ctx.sessionName);
  try {
    const url = `https://text.pollinations.ai/${encodeURIComponent(query)}`;
    const response = await httpsGet(url);
    // Strip any JSON/HTML leakage
    let clean = response.trim();
    if (clean.startsWith('{') || clean.startsWith('[')) {
      try {
        const parsed = JSON.parse(clean);
        clean = parsed?.choices?.[0]?.message?.content
          || parsed?.text
          || parsed?.response
          || parsed?.content
          || JSON.stringify(parsed);
      } catch { /* leave as is */ }
    }
    clean = clean.replace(/^(<html|Moved|Redirecting)[^\n]*/i, '').trim();
    if (!clean) clean = '❌ No response.';
    await fReply(conn, m, `🤖 *NOVA AI*\n\n${clean}`, ctx.sessionName);
  } catch (e) {
    await fReply(conn, m, `❌ AI error: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('ask', (conn, m, args, ctx) => COMMANDS['ai'](conn, m, args, ctx));
registerCmd('gpt', (conn, m, args, ctx) => COMMANDS['ai'](conn, m, args, ctx));

registerCmd('gpt5', async (conn, m, args, ctx) => {
  const query = args.join(' ');
  if (!query) return fReply(conn, m, `Usage: ${ctx.prefix}gpt5 <question>`, ctx.sessionName);
  await fReply(conn, m, '🤖 _Thinking..._', ctx.sessionName);
  try {
    const res = await axios.get(`${RBOTS_BASE}/gpt-5?q=${encodeURIComponent(query)}`, { timeout: 30000 });
    const reply = extractRbotsText(res.data);
    if (!reply) throw new Error('No response from Gpt-5');
    await fReply(conn, m, `🤖 *Gpt-5*\n\n${reply}`, ctx.sessionName);
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});
registerCmd('claude', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);

  const apiKey = settings.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return fReply(conn, m,
      `🔴 *Claude AI Not Configured*\n\n` +
      `You're trying to use Claude but no API key is set.\n\n` +
      `*To enable Claude in your bot:*\n` +
      `1. Go to console.anthropic.com and get your API key\n` +
      `2. Open your \`settings.js\` file on your VPS\n` +
      `3. Set: \`ANTHROPIC_API_KEY: 'your-key-here'\`\n` +
      `4. Restart your bot\n\n` +
      `_Powered by LUMINAR Inc 🇰🇪_`,
      ctx.sessionName
    );
  }

  const query = args.join(' ');
  const quotedMsg = getQuotedMsg(m);
  const quotedCtx = getQuotedCtx(m);

  if (!query && !quotedMsg) return fReply(conn, m, `Usage: ${ctx.prefix}claude <question>\nOr reply to an image/file with ${ctx.prefix}claude <question>`, ctx.sessionName);

  await fReply(conn, m, '🤖 _Nova Claudashian is thinking..._', ctx.sessionName);

  try {
    const contentArray = [];

    // Check if replying to a media message
    if (quotedMsg) {
      const mediaInfo = getMediaType(quotedMsg);

      if (mediaInfo && (mediaInfo.type === 'image' || mediaInfo.type === 'document')) {
        try {
          const buf = await downloadMedia(mediaInfo.inner, mediaInfo.type === 'document' ? 'document' : 'image');
          const base64 = buf.toString('base64');

          if (mediaInfo.type === 'image') {
            const mime = mediaInfo.inner.mimetype || 'image/jpeg';
            contentArray.push({
              type: 'image',
              source: { type: 'base64', media_type: mime, data: base64 }
            });
          } else {
            // document — send as text extraction note
            contentArray.push({
              type: 'text',
              text: `[User sent a document/file. Base64 size: ${base64.length} chars. Try to assist based on the query.]`
            });
          }
        } catch (dlErr) {
          contentArray.push({ type: 'text', text: '[Media attached but failed to download]' });
        }
      }

      // Include quoted text if any
      const quotedText = quotedMsg.conversation || quotedMsg.extendedTextMessage?.text || '';
      if (quotedText) contentArray.push({ type: 'text', text: `Quoted message: "${quotedText}"` });
    }

    contentArray.push({ type: 'text', text: query || 'What do you see?' });

    const response = await axios.post('https://api.anthropic.com/v1/messages', {
      model: 'claude-sonnet-5-5',
      max_tokens: 1024,
      system: 'You are Nova Claudashian, a smart and helpful AI assistant built into NOVA-XMD WhatsApp bot by LUMINAR Inc. Be concise, helpful, and friendly.',
      messages: [{ role: 'user', content: contentArray }]
    }, {
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      timeout: 30000
    });

    const reply = response.data?.content?.[0]?.text || '❌ No response.';
    await fReply(conn, m, `🤖 *Nova Claudashian*\n\n${reply}`, ctx.sessionName);

  } catch (e) {
    const errMsg = e.response?.data?.error?.message || e.message;
    await fReply(conn, m, `❌ Claude error: ${errMsg}`, ctx.sessionName);
  }
});

registerCmd('imagine', async (conn, m, args, ctx) => {
  const prompt = args.join(' ');
  if (!prompt) return fReply(conn, m, `Usage: ${ctx.prefix}imagine <prompt>`, ctx.sessionName);
  await fReply(conn, m, '🎨 _Generating..._', ctx.sessionName);
  try {
    const imgUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=1024&height=1024&nologo=true`;
    await conn.sendMessage(m.key.remoteJid, {
      image: { url: imgUrl },
      caption: `🎨 *NOVA AI Image*\n_${prompt}_`
    }, { quoted: m });
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('dalle', async (conn, m, args, ctx) => {
  const prompt = args.join(' ');
  if (!prompt) return fReply(conn, m, `Usage: ${ctx.prefix}dalle <prompt>`, ctx.sessionName);
  await fReply(conn, m, '🎨 _Generating with DALL-E (can take up to 2 min)..._', ctx.sessionName);
  try {
    const img = await fetchRbotsImage(`${RBOTS_BASE}/dalle?q=${encodeURIComponent(prompt)}`, 120000);
    await conn.sendMessage(m.key.remoteJid, {
      image: img.buffer || { url: img.url },
      caption: `🎨 *DALL-E*\n_${prompt}_\n\n_Powered by LUMINAR Inc 🇰🇪_`
    }, { quoted: m });
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('txt2img', async (conn, m, args, ctx) => {
  const prompt = args.join(' ');
  if (!prompt) return fReply(conn, m, `Usage: ${ctx.prefix}txt2img <prompt>`, ctx.sessionName);
  await fReply(conn, m, '🎨 _Generating image (can take up to 2 min)..._', ctx.sessionName);
  try {
    const img = await fetchRbotsImage(`${RBOTS_BASE}/txt2img?q=${encodeURIComponent(prompt)}`, 120000);
    await conn.sendMessage(m.key.remoteJid, {
      image: img.buffer || { url: img.url },
      caption: `🎨 *Txt2Img*\n_${prompt}_\n\n_Powered by LUMINAR Inc 🇰🇪_`
    }, { quoted: m });
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('codeai', async (conn, m, args, ctx) => {
  const query = args.join(' ');
  if (!query) return fReply(conn, m, `Usage: ${ctx.prefix}codeai <problem>`, ctx.sessionName);
  await fReply(conn, m, '💻 _Solving..._', ctx.sessionName);
  try {
    const prompt = `You are a coding assistant. Answer this programming question concisely with code examples: ${query}`;
    const url = `https://text.pollinations.ai/${encodeURIComponent(prompt)}`;
    const response = await httpsGet(url);
    await fReply(conn, m, `💻 *NOVA CodeAI*\n\n${response.trim()}`, ctx.sessionName);
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('neon', async (conn, m, args, ctx) => {
  const prompt = args.join(' ');
  if (!prompt) return fReply(conn, m, `Usage: ${ctx.prefix}neon <subject>\nExample: ${ctx.prefix}neon a wolf`, ctx.sessionName);
  await fReply(conn, m, '🌟 _Generating neon image..._', ctx.sessionName);
  try {
    const fullPrompt = `neon glowing effect, vibrant colors, dark background: ${prompt}`;
    const url = `https://apiskeith.top/ai/magicstudio?prompt=${encodeURIComponent(fullPrompt)}`;
    const res = await axios.get(url, { responseType: 'arraybuffer', timeout: 30000 });
    const buf = Buffer.from(res.data);
    if (!buf || buf.length < 100) throw new Error('Empty image response');
    await conn.sendMessage(m.key.remoteJid, { image: buf, caption: `🌟 *Neon — ${prompt}*\n\n_Powered by LUMINAR Inc 🇰🇪_` }, { quoted: m });
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('sketch', async (conn, m, args, ctx) => {
  const prompt = args.join(' ');
  if (!prompt) return fReply(conn, m, `Usage: ${ctx.prefix}sketch <subject>\nExample: ${ctx.prefix}sketch a mountain`, ctx.sessionName);
  await fReply(conn, m, '✏️ _Generating sketch..._', ctx.sessionName);
  try {
    const fullPrompt = `pencil sketch, black and white drawing style: ${prompt}`;
    const url = `https://apiskeith.top/ai/magicstudio?prompt=${encodeURIComponent(fullPrompt)}`;
    const res = await axios.get(url, { responseType: 'arraybuffer', timeout: 30000 });
    const buf = Buffer.from(res.data);
    if (!buf || buf.length < 100) throw new Error('Empty image response');
    await conn.sendMessage(m.key.remoteJid, { image: buf, caption: `✏️ *Sketch — ${prompt}*\n\n_Powered by LUMINAR Inc 🇰🇪_` }, { quoted: m });
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('sparkimg', async (conn, m, args, ctx) => {
  const prompt = args.join(' ');
  if (!prompt) return fReply(conn, m, `Usage: ${ctx.prefix}sparkimg <prompt>\nExample: ${ctx.prefix}sparkimg a lion in space`, ctx.sessionName);
  await fReply(conn, m, '🎨 _Generating image..._', ctx.sessionName);
  try {
    const url = `https://apiskeith.top/ai/magicstudio?prompt=${encodeURIComponent(prompt)}`;
    const res = await axios.get(url, { responseType: 'arraybuffer', timeout: 30000 });
    const buf = Buffer.from(res.data);
    if (!buf || buf.length < 100) throw new Error('Empty image response');
    await conn.sendMessage(m.key.remoteJid, { image: buf, caption: `🎨 *${prompt}*\n\n_Powered by LUMINAR Inc 🇰🇪_` }, { quoted: m });
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('sparknews', async (conn, m, args, ctx) => {
  const topic = args.join(' ');
  if (!topic) return fReply(conn, m, `Usage: ${ctx.prefix}sparknews <topic>\nExample: ${ctx.prefix}sparknews strait of hormuz`, ctx.sessionName);
  await fReply(conn, m, '📰 _Fetching news..._', ctx.sessionName);
  try {
    const data = await httpsGet(`https://apiskeith.top/ai/ilama?q=${encodeURIComponent(`Give me the latest news and current situation about: ${topic}. Be detailed and factual.`)}`);
    const parsed = JSON.parse(data);
    const reply = parsed?.result || parsed?.response || parsed?.answer || parsed?.message || '❌ No response.';
    await fReply(conn, m, `📰 *Spark News — ${topic}*\n\n${reply}\n\n_Powered by LUMINAR Inc 🇰🇪_`, ctx.sessionName);
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('spark', async (conn, m, args, ctx) => {
  const query = args.join(' ');
  if (!query) return fReply(conn, m, `Usage: ${ctx.prefix}spark <message>`, ctx.sessionName);
  await fReply(conn, m, '⚡ _Spark is thinking..._', ctx.sessionName);
  try {
    const data = await httpsGet(`https://apiskeith.top/ai/ilama?q=${encodeURIComponent(query)}`);
    const parsed = JSON.parse(data);
    const reply = parsed?.result || parsed?.response || parsed?.answer || parsed?.message || '❌ No response.';
    await fReply(conn, m, `⚡ *Spark AI*\n\n${reply}`, ctx.sessionName);
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('tr', async (conn, m, args, ctx) => {
  const lang = args[0];
  const quotedMsg = getQuotedMsg(m);
  const text = args.slice(1).join(' ') || (quotedMsg ? getMsgText({ message: quotedMsg }) : '');
  if (!lang || !text) return fReply(conn, m, `Usage: ${ctx.prefix}tr <lang> <text>\nOr reply to a message with ${ctx.prefix}tr <lang>\nExample: ${ctx.prefix}tr fr Hello world`, ctx.sessionName);
  await fReply(conn, m, '🌍 _Translating..._', ctx.sessionName);
  try {
    const prompt = `Translate the following text to ${lang}. Reply with ONLY the translated text, no explanations:\n\n${text}`;
    const res = await axios.get(`https://text.pollinations.ai/${encodeURIComponent(prompt)}`, { timeout: 20000 });
    const reply = res.data?.trim() || '❌ No response.';
    await fReply(conn, m, `🌍 *Translated to ${lang}*\n\n${reply}`, ctx.sessionName);
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('dictionary', async (conn, m, args, ctx) => {
  const word = args.join(' ');
  if (!word) return fReply(conn, m, `Usage: ${ctx.prefix}dictionary <word>`, ctx.sessionName);
  try {
    const data = await httpsGet(`https://apiskeith.top/ai/ilama?q=${encodeURIComponent(`Define the word "${word}" clearly and concisely.`)}`);
    const parsed = JSON.parse(data);
    const reply = parsed?.result || parsed?.response || parsed?.answer || parsed?.message || '❌ No response.';
    await fReply(conn, m, `📖 *Dictionary — ${word}*\n\n${reply}`, ctx.sessionName);
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('chatboton', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  setSessionSetting(ctx.sessionName, 'chatbot', true);
  await fReply(conn, m, '🤖 *Chatbot ON*\n\nNOVA AI will now reply to all messages automatically 😈', ctx.sessionName);
});

registerCmd('chatbotoff', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  setSessionSetting(ctx.sessionName, 'chatbot', false);
  await fReply(conn, m, '🤖 *Chatbot OFF*\n\nBack to manual mode.', ctx.sessionName);
});

registerCmd('chatbotgcon', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  if (!m.key.remoteJid.endsWith('@g.us')) return fReply(conn, m, '❌ Use this inside a group.', ctx.sessionName);
  const gcList = getSessionSetting(ctx.sessionName, 'chatbotgcs', []);
  if (!gcList.includes(m.key.remoteJid)) gcList.push(m.key.remoteJid);
  setSessionSetting(ctx.sessionName, 'chatbotgcs', gcList);
  await fReply(conn, m, '🤖 *Chatbot ON for this group!*\n\nNOVA will reply to messages here 😈', ctx.sessionName);
});

registerCmd('chatbotgcoff', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  if (!m.key.remoteJid.endsWith('@g.us')) return fReply(conn, m, '❌ Use this inside a group.', ctx.sessionName);
  const gcList = getSessionSetting(ctx.sessionName, 'chatbotgcs', []);
  const updated = gcList.filter(jid => jid !== m.key.remoteJid);
  setSessionSetting(ctx.sessionName, 'chatbotgcs', updated);
  await fReply(conn, m, '🤖 *Chatbot OFF for this group.*\n\nNOVA will ignore messages here.', ctx.sessionName);
});


registerCmd('novastatusq', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  try {
    let contacts = [];
    try { contacts = Object.keys(conn.store || conn.contacts || {}).filter(j => j.endsWith('@s.whatsapp.net')); } catch {}
    const data = await httpsGet('https://zenquotes.io/api/random');
    const parsed = JSON.parse(data);
    const q = parsed?.[0];
    if (!q) throw new Error('No quote');
    const text = `"${q.q}"\n— ${q.a}\n\n${randCaption('quote')}`;
    await conn.sendMessage('status@broadcast', { text, backgroundColor: '#1a1a2e', font: 3 }, { statusJidList: contacts });
    await fReply(conn, m, '✅ Quote posted to status!', ctx.sessionName);
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('novastatusj', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  try {
    let contacts = [];
    try { contacts = Object.keys(conn.store || conn.contacts || {}).filter(j => j.endsWith('@s.whatsapp.net')); } catch {}
    const data = await httpsGet('https://v2.jokeapi.dev/joke/Any?blacklistFlags=nsfw,racist&type=single');
    const parsed = JSON.parse(data);
    const text = `${parsed?.joke || '❌ No joke.'}\n\n${randCaption('joke')}`;
    await conn.sendMessage('status@broadcast', { text, backgroundColor: '#1a1a2e', font: 3 }, { statusJidList: contacts });
    await fReply(conn, m, '✅ Joke posted to status!', ctx.sessionName);
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('novastatusmeme', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  try {
    let contacts = [];
    try { contacts = Object.keys(conn.store || conn.contacts || {}).filter(j => j.endsWith('@s.whatsapp.net')); } catch {}
    const data = await httpsGet('https://meme-api.com/gimme');
    const parsed = JSON.parse(data);
    const imgUrl = parsed?.url;
    if (!imgUrl) throw new Error('No meme URL');
    const res = await axios.get(imgUrl, { responseType: 'arraybuffer', timeout: 30000 });
    const buf = Buffer.from(res.data);
    await conn.sendMessage('status@broadcast', { image: buf, caption: randCaption('meme') }, { statusJidList: contacts });
    await fReply(conn, m, '✅ Meme posted to status! 💀', ctx.sessionName);
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('novastatus', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  const pick = ['novastatusq', 'novastatusj', 'novastatusmeme'][Math.floor(Math.random() * 3)];
  await COMMANDS[pick](conn, m, args, ctx);
});

registerCmd('tostatus', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  const quotedMsg = getQuotedMsg(m);
  try {
    let contacts = [];
    try {
      const store = conn.store || conn.contacts || {};
      contacts = Object.keys(store).filter(j => j.endsWith('@s.whatsapp.net'));
    } catch {}
    const statusOpts = { backgroundColor: '#1a1a2e', font: 3, statusJidList: contacts };

    if (!quotedMsg) {
      const text = args.join(' ');
      if (!text) return fReply(conn, m, `Usage: ${ctx.prefix}tostatus <text>\nOr reply to any message/image/video`, ctx.sessionName);
      await conn.sendMessage('status@broadcast', { text, backgroundColor: '#1a1a2e', font: 3 }, { statusJidList: contacts });
      return fReply(conn, m, '✅ Text posted to status!', ctx.sessionName);
    }

    const mediaInfo = getMediaType(quotedMsg);

    if (!mediaInfo) {
      const text = quotedMsg?.conversation || quotedMsg?.extendedTextMessage?.text || '';
      if (!text) return fReply(conn, m, '❌ Nothing to post.', ctx.sessionName);
      await conn.sendMessage('status@broadcast', { text, backgroundColor: '#1a1a2e', font: 3 }, { statusJidList: contacts });
      return fReply(conn, m, '✅ Text posted to status!', ctx.sessionName);
    }

    if (mediaInfo.type === 'image') {
      const buf = await downloadMedia(mediaInfo.inner, 'image');
      const caption = args.join(' ') || '';
      await conn.sendMessage('status@broadcast', { image: buf, caption }, { statusJidList: contacts });
      return fReply(conn, m, '✅ Image posted to status!', ctx.sessionName);
    }

    if (mediaInfo.type === 'video') {
      const buf = await downloadMedia(mediaInfo.inner, 'video');
      const caption = args.join(' ') || '';
      await conn.sendMessage('status@broadcast', { video: buf, caption, gifPlayback: false }, { statusJidList: contacts });
      return fReply(conn, m, '✅ Video posted to status!', ctx.sessionName);
    }

    fReply(conn, m, '❌ Unsupported media type.', ctx.sessionName);
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('fact', async (conn, m, args, ctx) => {
  try {
    const data = await httpsGet('https://apiskeith.top/fun/fact');
    const parsed = JSON.parse(data);
    const fact = parsed?.result || parsed?.fact || parsed?.text || '❌ No fact.';
    await fReply(conn, m, `🧠 *Random Fact*\n\n${fact}`, ctx.sessionName);
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('advice', async (conn, m, args, ctx) => {
  try {
    const data = await httpsGet('https://apiskeith.top/ai/ilama?q=Give me one short powerful piece of life advice');
    const parsed = JSON.parse(data);
    const advice = parsed?.result || parsed?.response || parsed?.answer || parsed?.message || '❌ No advice.';
    await fReply(conn, m, `🌟 *Advice*\n\n${advice}\n\n_Powered by LUMINAR Inc 🇰🇪_`, ctx.sessionName);
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('8ball', async (conn, m, args, ctx) => {
  const question = args.join(' ');
  if (!question) return fReply(conn, m, `Usage: ${ctx.prefix}8ball <question>`, ctx.sessionName);
  try {
    const data = await httpsGet(`https://apiskeith.top/ai/ilama?q=${encodeURIComponent(`You are a magic 8ball. Answer this question with a mysterious short prediction: ${question}`)}`);
    const parsed = JSON.parse(data);
    const answer = parsed?.result || parsed?.response || parsed?.answer || parsed?.message || '❌ No answer.';
    await fReply(conn, m, `🎱 *Magic 8Ball*\n\n❓ ${question}\n\n${answer}`, ctx.sessionName);
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('joke', async (conn, m, args, ctx) => {
  try {
    const data = await httpsGet('https://v2.jokeapi.dev/joke/Any?blacklistFlags=nsfw,racist&type=single');
    const parsed = JSON.parse(data);
    const joke = parsed?.joke || '❌ No joke.';
    await fReply(conn, m, `😂 *Joke*\n\n${joke}`, ctx.sessionName);
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('meme2.0', async (conn, m, args, ctx) => {
  try {
    const data = await httpsGet('https://meme-api.com/gimme');
    const parsed = JSON.parse(data);
    const imgUrl = parsed?.url;
    if (!imgUrl) throw new Error('No meme URL');
    await conn.sendMessage(m.key.remoteJid, { image: { url: imgUrl }, caption: `😂 *${parsed?.title || 'Meme'}*\n\n_Powered by LUMINAR Inc 🇰🇪_` }, { quoted: m });
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('meme', async (conn, m, args, ctx) => {
  try {
    const data = await httpsGet('https://apiskeith.top/fun/meme');
    const parsed = JSON.parse(data);
    const imgUrl = parsed?.result || parsed?.url || parsed?.image || parsed?.meme;
    if (!imgUrl) throw new Error('No meme URL');
    await conn.sendMessage(m.key.remoteJid, { image: { url: imgUrl }, caption: '😂 _Powered by LUMINAR Inc 🇰🇪_' }, { quoted: m });
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
})

registerCmd('quote', async (conn, m, args, ctx) => {
  try {
    const data = await httpsGet('https://zenquotes.io/api/random');
    const parsed = JSON.parse(data);
    const q = parsed?.[0];
    const quote = q ? `"${q.q}"\n\n— ${q.a}` : '❌ No quote.';
    await fReply(conn, m, `💬 *Quote*\n\n${quote}\n\n_Powered by LUMINAR Inc 🇰🇪_`, ctx.sessionName);
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('roast', async (conn, m, args, ctx) => {
  try {
    const data = await httpsGet('https://evilinsult.com/generate_insult.php?lang=en&type=json');
    const parsed = JSON.parse(data);
    const roast = parsed?.insult || '❌ No roast.';
    await fReply(conn, m, `🔥 *Roast*\n\n${roast}`, ctx.sessionName);
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('compliment', async (conn, m, args, ctx) => {
  try {
    const data = await httpsGet('https://complimentr.com/api');
    const parsed = JSON.parse(data);
    const compliment = parsed?.compliment || '❌ No compliment.';
    await fReply(conn, m, `💝 *Compliment*\n\n${compliment}`, ctx.sessionName);
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('fact2.0', async (conn, m, args, ctx) => {
  try {
    const data = await httpsGet('https://uselessfacts.jsph.pl/api/v2/facts/random?language=en');
    const parsed = JSON.parse(data);
    const fact = parsed?.text || '❌ No fact.';
    await fReply(conn, m, `🧠 *Random Fact*\n\n${fact}`, ctx.sessionName);
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});



registerCmd('dare', async (conn, m, args, ctx) => {
  const d = ["Send a voice note singing your fav song 🎤","Change your status to 'I am a bot' for 1hr 🤖","Send a selfie right now 📸","Text someone 'I miss you' without context 😂","Do 10 pushups and send proof 💪","Post an embarrassing throwback photo 📷"];
  await fReply(conn, m, `🎯 *Dare*\n\n${d[Math.floor(Math.random()*d.length)]}`, ctx.sessionName);
});

registerCmd('truth', async (conn, m, args, ctx) => {
  const t = ["What's the most embarrassing thing you've done? 😳","Who was your first crush? 💘","What's a secret you've never told anyone? 🤫","What's your biggest fear? 😰","Have you ever stalked someone's profile? 👀","What's the worst lie you've told? 🤥"];
  await fReply(conn, m, `💬 *Truth*\n\n${t[Math.floor(Math.random()*t.length)]}`, ctx.sessionName);
});

registerCmd('lyrics', async (conn, m, args, ctx) => {
  const query = args.join(' ');
  if (!query) return fReply(conn, m, `Usage: ${ctx.prefix}lyrics <song name>`, ctx.sessionName);
  await fReply(conn, m, `🎵 _Searching lyrics for_ *${query}*...`, ctx.sessionName);

  const tryEndpoint = async (path) => {
    const res = await axios.get(`${RBOTS_BASE}/${path}?q=${encodeURIComponent(query)}`, { timeout: 30000 });
    const text = extractRbotsText(res.data);
    if (!text) throw new Error('No lyrics');
    return text;
  };

  try {
    let lyrics = null;
    try { lyrics = await tryEndpoint('lyrics'); } catch {}
    if (!lyrics) { try { lyrics = await tryEndpoint('lyrics2'); } catch {} }
    if (!lyrics) return fReply(conn, m, `❌ No lyrics found for: *${query}*`, ctx.sessionName);

    const trimmed = lyrics.substring(0, 3000);
    await fReply(conn, m,
      `🎵 *${query}*\n\n${trimmed}${lyrics.length > 3000 ? '\n\n_...lyrics trimmed_' : ''}\n\n_Powered by LUMINAR Inc 🇰🇪_`,
      ctx.sessionName
    );
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// KNIGHTBOT API — downloader commands (play, video, ytmp3, ytmp4, spotify,
// ig, fb, tiktok, twitter). Base URL + key can be overridden in settings.js:
//   KNIGHT_API_BASE: 'https://knightbotapi.stream', KNIGHT_API_KEY: 'knight'
// If the API ever dies, change those two settings (or this block) only.
// ═══════════════════════════════════════════════════════════════════════════
const KNIGHT_BASE = String(settings.KNIGHT_API_BASE || 'https://knightbotapi.stream').replace(/\/+$/, '');
const KNIGHT_KEY = settings.KNIGHT_API_KEY || 'knight';
const KNIGHT_UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', Accept: 'application/json' };
const KNIGHT_DOC_LIMIT_MB = 60;   // videos bigger than this are sent as documents
const KNIGHT_MAX_MB = 150;        // refuse anything bigger than this
const KNIGHT_FOOTER = '_Powered by LUMINAR Inc 🇰🇪_';

const isHttpUrl = (s) => /^https?:\/\/\S+$/i.test(String(s || '').trim());
const knightSafeName = (s) => String(s || 'file').replace(/[\\/:*?"<>|\r\n]+/g, '').trim().slice(0, 80) || 'file';

async function knightCall(route, params = {}, timeout = 120000) {
  let lastErr;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await axios.get(KNIGHT_BASE + route, {
        params: { apikey: KNIGHT_KEY, ...params },
        timeout,
        headers: KNIGHT_UA
      });
      const d = res.data;
      if (!d || d.success === false || !d.result) {
        throw new Error((d && (d.message || d.error)) || 'The API returned no result');
      }
      return d.result;
    } catch (e) {
      lastErr = e;
      const st = e.response && e.response.status;
      if (st && st < 500) break;                       // client errors: do not retry
      if (attempt < 2) await new Promise(r => setTimeout(r, 1500));
    }
  }
  throw lastErr;
}

const knightLink = (r) => (r && (r.download || r.dl_url || r.dl)) || null;

function knightErr(e) {
  const st = e && e.response && e.response.status;
  const msg = (e && e.message) || '';
  if (st === 429) return 'The download service is busy (rate limit). Try again in a minute.';
  if (st === 401 || st === 403) return 'The download service rejected the API key.';
  if (st >= 500) return 'The download service is having problems. Try again later.';
  if (e && e.code === 'ECONNABORTED') return 'The download took too long. Try again.';
  if (/maxContentLength|maxBodyLength/i.test(msg)) return `That file is too big to send (limit ${KNIGHT_MAX_MB} MB).`;
  return msg || 'Unknown error';
}

// Download a file into memory (reliable for WhatsApp, avoids the 0:00 audio bug)
async function knightFetch(url) {
  const r = await axios.get(url, {
    responseType: 'arraybuffer',
    timeout: 180000,
    maxContentLength: KNIGHT_MAX_MB * 1024 * 1024,
    maxBodyLength: KNIGHT_MAX_MB * 1024 * 1024,
    headers: { 'User-Agent': 'Mozilla/5.0' }
  });
  return {
    buffer: Buffer.from(r.data),
    mime: String(r.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
  };
}

async function knightSendVideo(conn, m, buffer, caption, name) {
  const jid = m.key.remoteJid;
  if (buffer.length / 1048576 > KNIGHT_DOC_LIMIT_MB) {
    return conn.sendMessage(jid, { document: buffer, mimetype: 'video/mp4', fileName: `${knightSafeName(name)}.mp4`, caption }, { quoted: m });
  }
  return conn.sendMessage(jid, { video: buffer, mimetype: 'video/mp4', caption }, { quoted: m });
}

async function knightSendImage(conn, m, buffer, caption) {
  return conn.sendMessage(m.key.remoteJid, caption ? { image: buffer, caption } : { image: buffer }, { quoted: m });
}

async function knightSendAudio(conn, m, buffer, info = {}) {
  return conn.sendMessage(m.key.remoteJid, {
    audio: buffer,
    mimetype: 'audio/mpeg',
    fileName: `${knightSafeName(info.title || 'audio')}.mp3`,
    ptt: false,
    contextInfo: info.title ? {
      externalAdReply: {
        showAdAttribution: true,
        title: info.title,
        body: info.body || 'NOVA-XMD • LUMINAR Inc 🇰🇪',
        thumbnailUrl: info.thumbnail || undefined,
        sourceUrl: info.source || undefined,
        mediaType: 1,
        renderLargerThumbnail: true
      }
    } : undefined
  }, { quoted: m });
}

// Sends a downloaded file as whatever it really is (decided by the file type)
async function knightSendBest(conn, m, buffer, mime, hint, caption, name) {
  let kind = null;
  if (mime.startsWith('video/')) kind = 'video';
  else if (mime.startsWith('audio/')) kind = 'audio';
  else if (mime.startsWith('image/')) kind = 'image';
  else kind = (hint === 'video' || hint === 'audio') ? hint : 'image';
  if (kind === 'video') return knightSendVideo(conn, m, buffer, caption, name);
  if (kind === 'audio') return knightSendAudio(conn, m, buffer, { title: name });
  return knightSendImage(conn, m, buffer, caption);
}

// Fallback: find the first YouTube result for a search phrase
async function knightSearchFirstUrl(query) {
  try {
    const r = await knightCall('/api/download/ytsearch', { query }, 30000);
    const list = Array.isArray(r) ? r : (r.results || r.videos || r.items || r.data || []);
    const it = list[0];
    if (!it) return null;
    if (it.url || it.link) return it.url || it.link;
    const id = it.videoId || it.id;
    return id ? `https://www.youtube.com/watch?v=${id}` : null;
  } catch { return null; }
}

// kind: 'audio' | 'video'. input: a YouTube link OR plain search words.
async function knightYoutube(kind, input) {
  if (isHttpUrl(input)) {
    return kind === 'audio'
      ? knightCall('/api/download/ytaudio', { format: '128kbps', url: input })
      : knightCall('/api/download/ytmp4', { format: '480p', url: input });
  }
  try {
    return await knightCall(kind === 'audio' ? '/api/ytmp3' : '/api/ytmp4', { query: input });
  } catch (e) {
    const first = await knightSearchFirstUrl(input);
    if (!first) throw e;
    return knightYoutube(kind, first);
  }
}

async function knightAudioCmd(conn, m, args, ctx, cmdName) {
  const input = args.join(' ').trim();
  if (!input) return fReply(conn, m, `Usage: ${ctx.prefix}${cmdName} <song name or YouTube link>`, ctx.sessionName);
  const jid = m.key.remoteJid;
  try {
    await conn.sendMessage(jid, { react: { text: '🎧', key: m.key } }).catch(() => {});
    await fReply(conn, m, isHttpUrl(input) ? '🎵 _Downloading MP3..._' : `🔍 _Searching for_ *${input.slice(0, 80)}*...`, ctx.sessionName);
    const r = await knightYoutube('audio', input);
    const link = knightLink(r);
    if (!link) throw new Error('No audio link received');
    const { buffer } = await knightFetch(link);
    await knightSendAudio(conn, m, buffer, { title: r.title, thumbnail: r.thumbnail, source: r.url });
    await conn.sendMessage(jid, { react: { text: '✅', key: m.key } }).catch(() => {});
  } catch (e) {
    await conn.sendMessage(jid, { react: { text: '❌', key: m.key } }).catch(() => {});
    await fReply(conn, m, `❌ Failed: ${knightErr(e)}`, ctx.sessionName);
  }
}

async function knightVideoCmd(conn, m, args, ctx, cmdName) {
  const input = args.join(' ').trim();
  if (!input) return fReply(conn, m, `Usage: ${ctx.prefix}${cmdName} <video title or YouTube link>`, ctx.sessionName);
  try {
    await fReply(conn, m, isHttpUrl(input) ? '🎬 _Downloading video..._' : `🎬 _Searching for_ *${input.slice(0, 80)}*...`, ctx.sessionName);
    const r = await knightYoutube('video', input);
    const link = knightLink(r);
    if (!link) throw new Error('No video link received');
    const { buffer } = await knightFetch(link);
    await knightSendVideo(conn, m, buffer, `🎬 *${r.title || 'Video'}*\n\n${KNIGHT_FOOTER}`, r.title);
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${knightErr(e)}`, ctx.sessionName);
  }
}

registerCmd('play',  (conn, m, args, ctx) => knightAudioCmd(conn, m, args, ctx, 'play'));
registerCmd('ytmp3', (conn, m, args, ctx) => knightAudioCmd(conn, m, args, ctx, 'ytmp3'));
registerCmd('video', (conn, m, args, ctx) => knightVideoCmd(conn, m, args, ctx, 'video'));
registerCmd('ytmp4', (conn, m, args, ctx) => knightVideoCmd(conn, m, args, ctx, 'ytmp4'));

registerCmd('spotify', async (conn, m, args, ctx) => {
  const url = args[0];
  if (!url || !/spotify\.com|spotify\.link/i.test(url)) return fReply(conn, m, `Usage: ${ctx.prefix}spotify <spotify track link>`, ctx.sessionName);
  await fReply(conn, m, '🎵 _Downloading..._', ctx.sessionName);
  try {
    const r = await knightCall('/api/spotify', { url });
    const link = knightLink(r);
    if (!link) throw new Error('No audio link received');
    const { buffer } = await knightFetch(link);
    await knightSendAudio(conn, m, buffer, {
      title: r.title,
      body: r.artist ? `${r.artist}${r.duration ? ' • ' + r.duration : ''}` : undefined,
      thumbnail: r.thumbnail,
      source: r.spotifyUrl || url
    });
  } catch (e) { await fReply(conn, m, `❌ Failed: ${knightErr(e)}`, ctx.sessionName); }
});

registerCmd('ig', async (conn, m, args, ctx) => {
  const url = args[0];
  if (!url || !/instagram\.com/i.test(url)) return fReply(conn, m, `Usage: ${ctx.prefix}ig <instagram post/reel link>`, ctx.sessionName);
  await fReply(conn, m, '📥 _Downloading..._', ctx.sessionName);
  try {
    const r = await knightCall('/api/download/instagram', { url });
    const items = (Array.isArray(r.media) && r.media.length) ? r.media : [{ type: r.type, download: knightLink(r) }];
    const total = items.length;
    let sent = 0;
    for (const it of items.slice(0, 5)) {
      const link = it.download || it.dl_url || it.dl;
      if (!link) continue;
      const { buffer, mime } = await knightFetch(link);
      sent++;
      const cap = sent === 1 ? `📥 *Instagram*${total > 1 ? ` (${total} items${total > 5 ? ', showing 5' : ''})` : ''}\n\n${KNIGHT_FOOTER}` : undefined;
      await knightSendBest(conn, m, buffer, mime, it.type, cap, r.title);
    }
    if (!sent) throw new Error('No media found in that post');
  } catch (e) { await fReply(conn, m, `❌ Failed: ${knightErr(e)}`, ctx.sessionName); }
});

registerCmd('fb', async (conn, m, args, ctx) => {
  const url = args[0];
  if (!url || !/facebook\.com|fb\.watch|fb\.com/i.test(url)) return fReply(conn, m, `Usage: ${ctx.prefix}fb <facebook video link>`, ctx.sessionName);
  await fReply(conn, m, '📥 _Downloading..._', ctx.sessionName);
  try {
    const r = await knightCall('/api/download/facebook', { url });
    const link = knightLink(r);
    if (!link) throw new Error('No video link received');
    const { buffer, mime } = await knightFetch(link);
    await knightSendBest(conn, m, buffer, mime, r.type || 'video', `📥 *Facebook*\n\n${KNIGHT_FOOTER}`, r.title);
  } catch (e) { await fReply(conn, m, `❌ Failed: ${knightErr(e)}`, ctx.sessionName); }
});

registerCmd('tiktok', async (conn, m, args, ctx) => {
  const url = args[0];
  if (!url || !/tiktok\.com/i.test(url)) return fReply(conn, m, `Usage: ${ctx.prefix}tiktok <tiktok link>`, ctx.sessionName);
  await fReply(conn, m, '📥 _Downloading TikTok..._', ctx.sessionName);
  try {
    const r = await knightCall('/api/download/tiktok', { url });
    const images = Array.isArray(r.images) ? r.images.filter(Boolean) : [];
    const link = knightLink(r);

    if (images.length) {                       // photo slideshow: send photos, then the sound
      const pics = images.slice(0, 10);
      for (let i = 0; i < pics.length; i++) {
        const { buffer } = await knightFetch(pics[i]);
        await knightSendImage(conn, m, buffer, i === 0 ? `📥 *TikTok slideshow* (${images.length} photo${images.length > 1 ? 's' : ''})\n\n${KNIGHT_FOOTER}` : undefined);
      }
      if (link) {
        try {
          const { buffer, mime } = await knightFetch(link);
          if (mime.startsWith('audio/')) await knightSendAudio(conn, m, buffer, { title: 'TikTok sound' });
        } catch {}
      }
      return;
    }

    if (!link) throw new Error('No video link received');
    const { buffer, mime } = await knightFetch(link);
    await knightSendBest(conn, m, buffer, mime, r.type || 'video', `📥 *TikTok*${r.title ? `\n${String(r.title).slice(0, 100)}` : ''}\n\n${KNIGHT_FOOTER}`, r.title || 'TikTok');
  } catch (e) { await fReply(conn, m, `❌ Failed: ${knightErr(e)}`, ctx.sessionName); }
});

registerCmd('twitter', async (conn, m, args, ctx) => {
  const url = args[0];
  if (!url || !/twitter\.com|x\.com/i.test(url)) return fReply(conn, m, `Usage: ${ctx.prefix}twitter <tweet link>`, ctx.sessionName);
  await fReply(conn, m, '📥 _Downloading..._', ctx.sessionName);
  try {
    const r = await knightCall('/api/download/twitter', { url });
    const pick = (x) => (typeof x === 'string' ? x : (x && (x.url || x.download || x.dl_url))) || null;
    const items = [];
    (r.videos || []).slice(0, 3).forEach(v => { const l = pick(v); if (l) items.push({ link: l, kind: 'video' }); });
    (r.images || []).slice(0, 5).forEach(v => { const l = pick(v); if (l) items.push({ link: l, kind: 'image' }); });
    if (!items.length && knightLink(r)) items.push({ link: knightLink(r), kind: r.type });
    if (!items.length) throw new Error('No media found in that tweet');
    for (let i = 0; i < items.length; i++) {
      const { buffer, mime } = await knightFetch(items[i].link);
      const cap = i === 0 ? `📥 *${String(r.title || 'Twitter / X').slice(0, 80)}*\n\n${KNIGHT_FOOTER}` : undefined;
      await knightSendBest(conn, m, buffer, mime, items[i].kind, cap, r.title);
    }
  } catch (e) { await fReply(conn, m, `❌ Failed: ${knightErr(e)}`, ctx.sessionName); }
});
registerCmd('tw', (conn, m, args, ctx) => COMMANDS.twitter(conn, m, args, ctx));

registerCmd('apk', async (conn, m, args, ctx) => {
  const query = args.join(' ');
  if (!query) return fReply(conn, m, `Usage: ${ctx.prefix}apk <app name>`, ctx.sessionName);
  await fReply(conn, m, `🔍 _Searching for_ *${query}*...`, ctx.sessionName);
  try {
    const response = await axios.get(`https://apiskeith.top/search/aptoide?q=${encodeURIComponent(query)}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36', 'Accept': 'application/json' },
      timeout: 30000
    });
    const parsed = response.data;
    if (!parsed.status || !parsed.result?.datalist?.list?.length) throw new Error('No result');
    const app = parsed.result.datalist.list[0];
    const sizeMB = app.size ? (app.size / 1024 / 1024).toFixed(2) + ' MB' : 'N/A';
    const rating = app.stats?.rating?.avg || 'N/A';
    const dlUrl = `https://app.aptoide.com/installer/${app.uname}`;
    await fReply(conn, m, `📱 *${app.name}*\n👨‍💻 *Dev:* ${app.developer?.name || 'N/A'}\n📦 *Size:* ${sizeMB}\n⭐ *Rating:* ${rating}\n📅 *Updated:* ${app.updated?.split(' ')[0] || 'N/A'}\n\n🔗 ${dlUrl}`, ctx.sessionName);
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('mediafire', async (conn, m, args, ctx) => {
  const url = args[0];
  if (!url || !url.includes('mediafire.com')) return fReply(conn, m, `Usage: ${ctx.prefix}mediafire <mediafire url>`, ctx.sessionName);
  await fReply(conn, m, '📦 _Fetching link..._', ctx.sessionName);
  try {
    const response = await axios.get(`https://apiskeith.top/download/mfire?url=${encodeURIComponent(url)}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36', 'Accept': 'application/json' },
      timeout: 30000
    });
    const parsed = response.data;
    if (!parsed.status || !parsed.result) throw new Error('No result');
    const { fileName, fileType, size, dl_link } = parsed.result;
    await fReply(conn, m, `📦 *MediaFire Download*\n\n📄 *File:* ${fileName}\n📁 *Type:* ${fileType}\n💾 *Size:* ${size}\n\n🔗 ${dl_link}`, ctx.sessionName);
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

// ========== STICKER WITH FFMPEG (MORE RELIABLE FOR VIDEOS) ==========
registerCmd('sticker', async (conn, m, args, ctx) => {
  const quotedMsg = getQuotedMsg(m);
  let mediaSource = null, mediaType = null;
  
  if (quotedMsg) { 
    const t = getMediaType(quotedMsg); 
    if (t && (t.type === 'image' || t.type === 'video')) { 
      mediaSource = t.inner; 
      mediaType = t.type; 
    }
  }
  if (!mediaSource) { 
    const t = getMediaType(m.message || {}); 
    if (t && (t.type === 'image' || t.type === 'video')) { 
      mediaSource = t.inner; 
      mediaType = t.type; 
    }
  }
  
  if (!mediaSource) return fReply(conn, m, `❌ Reply to an image or video with ${ctx.prefix}sticker`, ctx.sessionName);
  
  await fReply(conn, m, '🎨 _Creating sticker..._', ctx.sessionName);
  
  const fs = require('fs');
  const { execSync } = require('child_process');
  const tmpDir = os.tmpdir();
  const timestamp = Date.now();
  
  const inputExt = mediaType === 'video' ? 'mp4' : 'jpg';
  const inputPath = path.join(tmpDir, `sticker_${timestamp}.${inputExt}`);
  const outputPath = path.join(tmpDir, `sticker_${timestamp}.webp`);
  
  try {
    // Download media
    const buffer = await downloadMedia(mediaSource, mediaType);
    fs.writeFileSync(inputPath, buffer);
    
    if (mediaType === 'video') {
      // Video: use ffmpeg for animated sticker (UNCHANGED)
      const duration = mediaSource.seconds || 0;
      if (duration > 10) {
        fs.unlinkSync(inputPath);
        return fReply(conn, m, '❌ Video too long! Max 10 seconds.', ctx.sessionName);
      }
      
      const cmd = `ffmpeg -i "${inputPath}" -vf "fps=10,scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000" -loop 0 -compression_level 6 -q:v 50 -preset default -an -f webp "${outputPath}"`;
      execSync(cmd, { stdio: 'pipe', timeout: 30000 });
      
    } else {
      // Image: ffmpeg pipeline (fixes grey/unreadable sticker)
      const cmd = `ffmpeg -i "${inputPath}" -vf "scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000" -loop 0 -compression_level 6 -q:v 80 -f webp "${outputPath}"`;
      execSync(cmd, { stdio: 'pipe', timeout: 30000 });
    }
    
    // Read and send
    const stickerBuffer = fs.readFileSync(outputPath);
    await conn.sendMessage(m.key.remoteJid, { 
      sticker: stickerBuffer 
    }, { quoted: m });
    
    // Cleanup
    try { fs.unlinkSync(inputPath); } catch {}
    try { fs.unlinkSync(outputPath); } catch {}
    
  } catch (e) {
    console.error('Sticker error:', e);
    
    // Cleanup on error
    try { fs.unlinkSync(inputPath); } catch {}
    try { fs.unlinkSync(outputPath); } catch {}
    
    // Fallback
    try {
      const buffer = await downloadMedia(mediaSource, mediaType);
      await conn.sendMessage(m.key.remoteJid, { sticker: buffer }, { quoted: m });
    } catch (e2) {
      await plainReply(conn, m, `❌ Failed: ${e.message}`);
    }
  }
});

registerCmd('pinterest', async (conn, m, args, ctx) => {
  const query = args.join(' ');
  if (!query) return fReply(conn, m, `Usage: ${ctx.prefix}pinterest <query>`, ctx.sessionName);
  // Pin link -> download it with KnightBot (keyword search below is unchanged)
  if (/pinterest\.[a-z.]+\/|pin\.it\//i.test(args[0] || '')) {
    await fReply(conn, m, '📌 _Downloading pin..._', ctx.sessionName);
    try {
      const r = await knightCall('/api/download/pinterest', { url: args[0] });
      const link = knightLink(r);
      if (!link) throw new Error('No media link received');
      const { buffer, mime } = await knightFetch(link);
      await knightSendBest(conn, m, buffer, mime, r.type, `📌 *${String(r.title || 'Pinterest').slice(0, 80)}*\n\n${KNIGHT_FOOTER}`, r.title || 'Pinterest');
    } catch (e) { await fReply(conn, m, `❌ Failed: ${knightErr(e)}`, ctx.sessionName); }
    return;
  }
  await fReply(conn, m, `📌 _Searching images for_ *${query}*...`, ctx.sessionName);
  try {
    const cheerio = require('cheerio');
    const response = await axios.get(
      `https://unsplash.com/s/photos/${encodeURIComponent(query)}`,
      {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        timeout: 15000
      }
    );
    const $ = cheerio.load(response.data);
    const imgUrls = [];
    $('img[src*="images.unsplash.com"]').each((i, el) => {
      const src = $(el).attr('src');
      // Only grab full size images not thumbnails
      if (src && src.includes('photo-') && !src.includes('w=40') && !src.includes('w=10')) {
        // Clean URL params for highest quality
        const cleanUrl = src.split('?')[0] + '?w=1080&q=80';
        imgUrls.push(cleanUrl);
      }
    });
    if (!imgUrls.length) return fReply(conn, m, `❌ No images found for: *${query}*`, ctx.sessionName);

    // Pick random from top 8
    const pick = imgUrls[Math.floor(Math.random() * Math.min(imgUrls.length, 8))];

    // Stream the image
    const imgRes = await axios.get(pick, { responseType: 'stream', timeout: 15000 });
    const chunks = [];
    for await (const chunk of imgRes.data) chunks.push(chunk);
    const imgBuffer = Buffer.concat(chunks);

    await conn.sendMessage(m.key.remoteJid, {
      image: imgBuffer,
      caption: `📌 *${query}*\n\n_Powered by LUMINAR Inc 🇰🇪_`
    }, { quoted: m });

  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('pinterest2', async (conn, m, args, ctx) => {
  const query = args.join(' ');
  if (!query) return fReply(conn, m, `Usage: ${ctx.prefix}pinterest <query>`, ctx.sessionName);
  try {
    const res = await axios.get('https://omegatech-api.dixonomega.tech/api/Search/pinterest', {
      params: { query, scope: 'pins' }
    });
    const data = res.data;
    if (!data.success || !data.results?.length) throw new Error('No results');
    const pins = data.results.filter(p => p.image).slice(0, 4);
    if (!pins.length) return fReply(conn, m, '❌ No images found.', ctx.sessionName);
    for (const pin of pins) {
      await conn.sendMessage(m.key.remoteJid, {
        image: { url: pin.image },
        caption: pin.title || query
      }, { quoted: m });
    }
  } catch (e) {
    await fReply(conn, m, `❌ Pinterest error: ${e.message}`, ctx.sessionName);
  }
});

// ========== WORKING TOIMG COMMAND ==========
registerCmd('toimg', async (conn, m, args, ctx) => {
  const quotedMsg = getQuotedMsg(m);
  const stickerObj = quotedMsg?.stickerMessage || m.message?.stickerMessage;
  
  if (!stickerObj) return fReply(conn, m, `❌ Reply to a sticker with ${ctx.prefix}toimg`, ctx.sessionName);
  
  await fReply(conn, m, '🖼️ _Converting sticker..._', ctx.sessionName);
  
  try {
    // Download sticker as buffer
    const buffer = await downloadMedia(stickerObj, 'sticker');
    
    // Send as image directly
    await conn.sendMessage(m.key.remoteJid, { 
      image: buffer,
      caption: '🖼️ *Converted from sticker*'
    }, { quoted: m });
    
  } catch (e) {
    console.error('toimg error:', e);
    await plainReply(conn, m, `❌ Failed: ${e.message}`);
  }
});

registerCmd('wallpaper', async (conn, m, args, ctx) => {
  const query = args.join(' ');
  if (!query) return fReply(conn, m, `Usage: ${ctx.prefix}wallpaper <query>`, ctx.sessionName);
  await fReply(conn, m, `🖼️ _Searching wallpapers for_ *${query}*...`, ctx.sessionName);
  try {
    const cheerio = require('cheerio');
    const response = await axios.get(
      `https://wallhaven.cc/search?q=${encodeURIComponent(query)}&sorting=relevance`,
      {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
        timeout: 15000
      }
    );
    const $ = cheerio.load(response.data);
    const thumbs = [];
    $('figure.thumb a.preview').each((i, el) => {
      const src = $(el).attr('href');
      if (src && src.startsWith('https://wallhaven.cc/w/')) thumbs.push(src);
    });
    if (!thumbs.length) return fReply(conn, m, `❌ No wallpapers found for: *${query}*`, ctx.sessionName);

    // Pick a random one from top 10
    const pick = thumbs[Math.floor(Math.random() * Math.min(thumbs.length, 10))];

    // Fetch the wallpaper page to get the full image URL
    const pageRes = await axios.get(pick, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      timeout: 15000
    });
    const $2 = cheerio.load(pageRes.data);
    const imgUrl = $2('#wallpaper').attr('src');
    if (!imgUrl) throw new Error('Could not extract image URL');

    await conn.sendMessage(m.key.remoteJid, {
      image: { url: imgUrl },
      caption: `🖼️ *${query}*\n\n_Powered by LUMINAR Inc 🇰🇪_`
    }, { quoted: m });

  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('vv', async (conn, m, args, ctx) => {
  const quotedMsg = getQuotedMsg(m);
  if (!quotedMsg) return fReply(conn, m, `Reply to view-once with ${ctx.prefix}vv`, ctx.sessionName);
  const inner = quotedMsg?.viewOnceMessageV2?.message || quotedMsg?.viewOnceMessage?.message || quotedMsg;
  const t = getMediaType(inner);
  if (!t) return fReply(conn, m, '❌ No media found.', ctx.sessionName);
  try {
    const buf = await downloadMedia(t.inner, t.type);
    if (t.type==='image') await conn.sendMessage(m.key.remoteJid, { image: buf, caption: '👁️ Revealed' }, { quoted: m });
    else if (t.type==='video') await conn.sendMessage(m.key.remoteJid, { video: buf, caption: '👁️ Revealed' }, { quoted: m });
  } catch (e) { await plainReply(conn, m, `❌ Failed: ${e.message}`); }
});

registerCmd('vv2', async (conn, m, args, ctx) => {
  const quotedMsg = getQuotedMsg(m);
  if (!quotedMsg) return; // silent if no reply
  
  const inner = quotedMsg?.viewOnceMessageV2?.message || quotedMsg?.viewOnceMessage?.message || quotedMsg;
  const t = getMediaType(inner);
  if (!t || !t.inner) return; // silent if no media
  
  try {
    const buf = await downloadMedia(t.inner, t.type);
    const selfJid = conn.user.id;
    if (t.type === 'image') await conn.sendMessage(selfJid, { image: buf, caption: '👁️ Revealed (Private)' });
    else if (t.type === 'video') await conn.sendMessage(selfJid, { video: buf, caption: '👁️ Revealed (Private)' });
    // no success message sent
  } catch (e) { 
    // no error message sent
  }
});

registerCmd('edit', async (conn, m, args, ctx) => {
  const input = args.join(' ');
  const parts = input.split('|');
  if (parts.length < 2) return fReply(conn, m, `Usage: ${ctx.prefix}edit <image url> | <prompt>`, ctx.sessionName);
  const imageUrl = parts[0].trim();
  const prompt = parts[1].trim();
  try {
    const res = await axios.get('https://omegatech-api.dixonomega.tech/api/ai/Deepai-editor', {
      params: { action: 'edit_image', imageUrl, prompt }
    });
    if (!res.data.success) throw new Error('Edit failed');
    await conn.sendMessage(m.key.remoteJid, {
      image: { url: res.data.outputUrl },
      caption: `✏️ *${prompt}*`
    }, { quoted: m });
  } catch (e) {
    await fReply(conn, m, `❌ Edit error: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('suno', async (conn, m, args, ctx) => {
  const prompt = args.join(' ');
  if (!prompt) return fReply(conn, m, `Usage: ${ctx.prefix}suno <prompt>`, ctx.sessionName);
  try {
    const res = await axios.get('https://omegatech-api.dixonomega.tech/api/ai/sonu3', {
      params: { action: 'full', prompt: encodeURIComponent(prompt) }
    });
    const data = res.data;
    if (!data.success) throw new Error('Suno gen failed');
    await fReply(conn, m, `🎶 *${data.title || 'Generated Song'}*\n\n[Listen](${data.url})\n\n${data.lyrics?.slice(0, 600) || ''}`, ctx.sessionName);
  } catch (e) {
    await fReply(conn, m, `❌ Suno error: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('upload2', async (conn, m, args, ctx) => {
  const imageUrl = args[0]?.trim();
  if (!imageUrl) return fReply(conn, m, `Usage: ${ctx.prefix}upload <image url>`, ctx.sessionName);
  try {
    const res = await axios.post('https://omegatech-api.dixonomega.tech/api/tools/Kappa-uploader',
      { urls: [imageUrl] },
      { timeout: 30000 }
    );
    if (!res.data.success) throw new Error('Upload failed');
    const file = res.data.data.files[0];
    await fReply(conn, m, `✅ Uploaded!\n\n[Permanent Link](${file.url})`, ctx.sessionName);
  } catch (e) {
    await fReply(conn, m, `❌ Upload error: ${e.message}`, ctx.sessionName);
  }
});

const FormData = require('form-data');

registerCmd('smartup', async (conn, m, args, ctx) => {
  const msg = m.quoted;
  if (!msg ||!/image|video|sticker|audio|document/.test(msg.mtype)) {
    return fReply(conn, m, `❌ Usage: Reply to any image/video/file with ${ctx.prefix}upload`, ctx.sessionName);
  }

  await fReply(conn, m, '⏳ Uploading file, please wait...', ctx.sessionName);

  try {
    // 1. Download buffer
    const stream = await downloadContentFromMessage(msg.msg || msg, msg.mtype.split('/')[0]);
    let buffer = Buffer.from([]);
    for await (const chunk of stream) buffer = Buffer.concat([buffer, chunk]);

    const size = buffer.length;
    const sizeMB = (size / 1024 / 1024).toFixed(2);
    const mime = msg.msg.mimetype || 'file/bin';
    const ext = mime.split('/')[1] || 'bin';
    const filename = `NOVA-XMD.${ext}`;

    let url = '';
    let host = '';

    // 2. <= 5MB = Telegraph permanent
    if (size <= 5 * 1024 * 1024) {
      const form = new FormData();
      form.append('file', buffer, { filename });

      const { data } = await axios.post('https://telegra.ph/upload', form, {
        headers: form.getHeaders()
      });

      if (data.error) throw new Error(data.error);
      url = 'https://telegra.ph' + data[0].src;
      host = '♾️ Telegraph - Permanent';

    } else {
      // 3. > 5MB = 0x0.st
      const form = new FormData();
      form.append('file', buffer, { filename });

      const { data } = await axios.post('https://0x0.st', form, {
        headers: form.getHeaders()
      });
      url = data.trim();
      host = '⏰ 0x0.st - 30 Days';
    }

    await fReply(conn, m,
      `✅ *UPLOAD SUCCESS*\n\n` +
      `📦 *Size:* ${sizeMB} MB\n` +
      `🏠 *Host:* ${host}\n` +
      `🔗 *Link:* ${url}\n\n` +
      `*Tap to copy/download*`,
      ctx.sessionName
    );

  } catch (e) {
    await fReply(conn, m, `❌ Upload error: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('veo3', async (conn, m, args, ctx) => {
  const prompt = args.join(' ');
  if (!prompt) return fReply(conn, m, `Usage: ${ctx.prefix}veo3 <prompt>`, ctx.sessionName);
  await fReply(conn, m, '⏳ Generating video, this may take a minute...', ctx.sessionName);
  try {
    const res = await axios.get('https://omegatech-api.dixonomega.tech/api/ai/veo3', {
      params: { prompt }
    });
    if (!res.data.success) throw new Error('Video gen failed');
    await fReply(conn, m, `🎥 *${prompt}*\n\n[Download Video](${res.data.videoUrl})\n\n⚠️ Link expires soon — download quickly!`, ctx.sessionName);
  } catch (e) {
    await fReply(conn, m, `❌ Video error: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('copy', async (conn, m, args, ctx) => {
  const quotedMsg = getQuotedMsg(m);
  if (!quotedMsg) return fReply(conn, m, `Reply to a message with ${ctx.prefix}copy`, ctx.sessionName);
  await conn.sendMessage(m.key.remoteJid, quotedMsg, { quoted: m });
});

registerCmd('tts', async (conn, m, args, ctx) => {
  const lang = args[0];
  const text = args.slice(1).join(' ');
  if (!lang || !text) return fReply(conn, m, `Usage: ${ctx.prefix}tts <lang> <text>\nExample: ${ctx.prefix}tts en Hello world`, ctx.sessionName);
  try {
    const url = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(text)}&tl=${lang}&client=tw-ob`;
    await conn.sendMessage(m.key.remoteJid, { audio: { url }, mimetype: 'audio/mpeg', ptt: true }, { quoted: m });
  } catch (e) { await fReply(conn, m, `❌ TTS failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('say', async (conn, m, args, ctx) => {
  const text = args.join(' ');
  if (!text) return fReply(conn, m, `Usage: ${ctx.prefix}say <text>`, ctx.sessionName);
  try {
    const url = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(text)}&tl=en&client=tw-ob`;
    await conn.sendMessage(m.key.remoteJid, { audio: { url }, mimetype: 'audio/mpeg', ptt: true }, { quoted: m });
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('voicemenu', async (conn, m, args, ctx) => {
  await fReply(conn, m,
    `🎙️ *Voice Menu*\n\n` +
    `◈ *${ctx.prefix}tts <lang> <text>*\n_Speak in any language_\nExample: ${ctx.prefix}tts sw Habari yako\n\n` +
    `◈ *${ctx.prefix}say <text>*\n_Quick English voice_\nExample: ${ctx.prefix}say Hello world\n\n` +
    `🌍 *Common lang codes:*\n` +
    `en • sw • fr • es • ar • hi • pt • de`,
    ctx.sessionName
  );
});

registerCmd('weather', async (conn, m, args, ctx) => {
  const city = args.join(' ');
  if (!city) return fReply(conn, m, `Usage: ${ctx.prefix}weather <city>`, ctx.sessionName);
  await fReply(conn, m, '🌤️ _Fetching weather..._', ctx.sessionName);
  try {
    const data = await httpsGet(`https://wttr.in/${encodeURIComponent(city)}?format=j1`);
    const parsed = JSON.parse(data);
    const current = parsed.current_condition[0];
    const area = parsed.nearest_area[0];
    await fReply(conn, m,
      `🌤️ *Weather — ${area.areaName[0].value}, ${area.country[0].value}*\n\n` +
      `🌡️ Temp: ${current.temp_C}°C / ${current.temp_F}°F\n` +
      `💧 Humidity: ${current.humidity}%\n` +
      `💨 Wind: ${current.windspeedKmph} km/h\n` +
      `☁️ Condition: ${current.weatherDesc[0].value}`,
      ctx.sessionName
    );
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('xv', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only. 😏', ctx.sessionName);
  const input = args.join(' ').trim();
  if (!input) return fReply(conn, m, `Usage:\n${ctx.prefix}xv <url>\n${ctx.prefix}xv <search term>`, ctx.sessionName);
  if (input.startsWith('http') && input.includes('xvideos.com')) {
    await fReply(conn, m, '📥 _Downloading..._', ctx.sessionName);
    try {
      const data = await httpsGet(`https://apiskeith.top/download/xvideos?url=${encodeURIComponent(input)}`);
      const parsed = JSON.parse(data);
      if (!parsed.status || !parsed.result) throw new Error('No result');
      const dlUrl = parsed.result.download_url || parsed.result.url || parsed.result;
      if (!dlUrl) throw new Error('No download URL');
      await conn.sendMessage(m.key.remoteJid, { video: { url: dlUrl }, caption: '📥 _NOVA-XMD 👀_' }, { quoted: m });
    } catch (e) {
      await fReply(conn, m, `❌ Download failed: ${e.message}`, ctx.sessionName);
    }
    return;
  }
  await fReply(conn, m, `🔍 _Searching..._`, ctx.sessionName);
  try {
    const cheerio = require('cheerio');
    const response = await axios.get(
      `https://www.xvideos.com/?k=${encodeURIComponent(input)}`,
      {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
          'Accept-Language': 'en-US,en;q=0.9',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
        timeout: 20000
      }
    );
    const $ = cheerio.load(response.data);
    const results = [];
    $('.thumb-block, .mozaique .thumb').each((i, el) => {
      if (results.length >= 5) return;
      const titleEl = $(el).find('.title a, a[title]').first();
      const title = titleEl.attr('title') || titleEl.text().trim();
      const href = titleEl.attr('href') || $(el).find('a').first().attr('href');
      const duration = $(el).find('.duration').text().trim();
      if (title && href?.includes('/video')) {
        results.push({ title: title.trim(), url: `https://www.xvideos.com${href}`, duration: duration || '??:??' });
      }
    });
    if (!results.length) return fReply(conn, m, `❌ No results for: *${input}*\nTry a different term or paste a direct URL.`, ctx.sessionName);
    let text = `🔍 *XV Search: ${input}*\n\n`;
    results.forEach((r, i) => {
      text += `*${i + 1}.* ${r.title}\n⏱️ ${r.duration}\n🔗 ${r.url}\n\n`;
    });
    text += `_Copy a link and use_ *${ctx.prefix}xv <url>* _to download_ 👀\n_NOVA-XMD · LUMINAR Inc 🇰🇪_`;
    await fReply(conn, m, text, ctx.sessionName);
  } catch (e) {
    await fReply(conn, m, `❌ Search failed: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('news', async (conn, m, args, ctx) => {
  const source = (args[0] || '').toLowerCase();
  const sources = {
    bbc:       { url: 'https://feeds.bbci.co.uk/news/rss.xml',                                       label: 'BBC News' },
    tech:      { url: 'https://feeds.bbci.co.uk/news/technology/rss.xml',                            label: 'BBC Tech' },
    football:  { url: 'https://feeds.bbci.co.uk/sport/football/rss.xml',                             label: 'BBC Football' },
    cnn:       { url: 'http://rss.cnn.com/rss/edition_world.rss',                                    label: 'CNN World' },
    aljazeera: { url: 'https://www.aljazeera.com/xml/rss/all.xml',                                   label: 'Al Jazeera' },
    reuters:   { url: 'https://news.google.com/rss/search?q=when:24h+allinurl:reuters.com',          label: 'Reuters' },
  };
  if (!source || !sources[source]) {
    return fReply(conn, m,
      `📰 *NOVA News*\n\nPick a source:\n` +
      `◈ ${ctx.prefix}news bbc\n` +
      `◈ ${ctx.prefix}news tech\n` +
      `◈ ${ctx.prefix}news football\n` +
      `◈ ${ctx.prefix}news cnn\n` +
      `◈ ${ctx.prefix}news aljazeera\n` +
      `◈ ${ctx.prefix}news reuters\n\n` +
      `_Powered by LUMINAR Inc 🇰🇪_`,
      ctx.sessionName
    );
  }
  await fReply(conn, m, `📰 _Fetching ${sources[source].label}..._`, ctx.sessionName);
  try {
    const cheerio = require('cheerio');
    const response = await axios.get(sources[source].url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      timeout: 15000
    });
    const $ = cheerio.load(response.data, { xmlMode: true });
    const items = [];
    $('item').each((i, el) => {
      if (items.length >= 5) return;
      const title = $(el).find('title').first().text().replace(/<!\[CDATA\[|\]\]>/g, '').trim();
      const link = $(el).find('link').first().text().trim() || $(el).find('guid').first().text().trim();
      const pubDate = $(el).find('pubDate').first().text().trim();
      if (title) items.push({ title, link, pubDate });
    });
    if (!items.length) throw new Error('No articles found in feed');
    let text = `📰 *${sources[source].label}*\n\n`;
    items.forEach((a, i) => {
      text += `*${i + 1}.* ${a.title}\n`;
      if (a.pubDate) text += `🕐 ${a.pubDate.split(' ').slice(0, 4).join(' ')}\n`;
      if (a.link?.startsWith('http')) text += `🔗 ${a.link}\n`;
      text += '\n';
    });
    text += `_Powered by LUMINAR Inc 🇰🇪_`;
    await fReply(conn, m, text, ctx.sessionName);
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('wiki', async (conn, m, args, ctx) => {
  const query = args.join(' ');
  if (!query) return fReply(conn, m, `Usage: ${ctx.prefix}wiki <topic>`, ctx.sessionName);
  await fReply(conn, m, '📖 _Searching Wikipedia..._', ctx.sessionName);
  try {
    const searchRes = await axios.get(
      `https://en.wikipedia.org/w/api.php?action=opensearch&format=json&limit=1&search=${encodeURIComponent(query)}`,
      { headers: { 'User-Agent': 'NOVA-XMD/2.0 (luminar.ke bot; zappyblues234@gmail.com)' }, timeout: 10000 }
    );
    const titles = searchRes.data[1];
    if (!titles?.length) return fReply(conn, m, `❌ No Wikipedia article found for: *${query}*`, ctx.sessionName);
    const title = titles[0];
    const summaryRes = await axios.get(
      `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`,
      { headers: { 'User-Agent': 'NOVA-XMD/2.0 (luminar.ke bot; zappyblues234@gmail.com)' }, timeout: 10000 }
    );
    const data = summaryRes.data;
    if (!data.extract) return fReply(conn, m, `❌ No summary available for: *${title}*`, ctx.sessionName);
    const text =
      `📖 *${data.title}*\n\n` +
      `${data.extract.substring(0, 1000)}${data.extract.length > 1000 ? '...' : ''}\n\n` +
      `🔗 ${data.content_urls?.desktop?.page || `https://en.wikipedia.org/wiki/${encodeURIComponent(title)}`}\n\n` +
      `_Powered by LUMINAR Inc 🇰🇪_`;
    if (data.thumbnail?.source) {
      await conn.sendMessage(m.key.remoteJid, { image: { url: data.thumbnail.source }, caption: text }, { quoted: m });
    } else {
      await fReply(conn, m, text, ctx.sessionName);
    }
  } catch (e) {
    await fReply(conn, m, `❌ Wiki failed: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('google', async (conn, m, args, ctx) => {
  const query = args.join(' ');
  if (!query) return fReply(conn, m, `Usage: ${ctx.prefix}google <query>`, ctx.sessionName);
  await fReply(conn, m, '🔍 _Searching..._', ctx.sessionName);
  try {
    const cheerio = require('cheerio');
    const response = await axios.get(
      `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
      { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }, timeout: 15000 }
    );
    const $ = cheerio.load(response.data);
    const results = [];
    $('.result__body').each((i, el) => {
      if (results.length >= 4) return;
      const title = $(el).find('.result__title').text().trim();
      const snippet = $(el).find('.result__snippet').text().trim();
      const link = $(el).find('.result__url').text().trim();
      if (title) results.push({ title, snippet, link });
    });
    if (!results.length) return fReply(conn, m, `❌ No results for: ${query}`, ctx.sessionName);
    let text = `🔍 *Google: ${query}*\n\n`;
    results.forEach((r, i) => {
      text += `*${i + 1}. ${r.title}*\n`;
      if (r.snippet) text += `${r.snippet}\n`;
      if (r.link) text += `🔗 ${r.link}\n`;
      text += '\n';
    });
    text += `_Powered by LUMINAR Inc 🇰🇪_`;
    await fReply(conn, m, text, ctx.sessionName);
  } catch (e) {
    await fReply(conn, m, `🔍 Try: https://www.google.com/search?q=${encodeURIComponent(query)}`, ctx.sessionName);
  }
});

registerCmd('manga', async (conn, m, args, ctx) => {
  const query = args.join(' ');
  if (!query) return fReply(conn, m, `Usage: ${ctx.prefix}manga <name>`, ctx.sessionName);
  await fReply(conn, m, `📚 _Searching manga for_ *${query}*...`, ctx.sessionName);
  try {
    const data = await httpsGet(`https://api.jikan.moe/v4/manga?q=${encodeURIComponent(query)}&limit=1`);
    const parsed = JSON.parse(data);
    const a = parsed?.data?.[0];
    if (!a) return fReply(conn, m, `❌ No manga found for: *${query}*`, ctx.sessionName);
    const text =
      `📚 *${a.title}*\n` +
      `🇯🇵 *Japanese:* ${a.title_japanese || 'N/A'}\n` +
      `📖 *Type:* ${a.type || 'N/A'}\n` +
      `📄 *Chapters:* ${a.chapters || '?'}\n` +
      `⭐ *Score:* ${a.score || 'N/A'}\n` +
      `📊 *Rank:* #${a.rank || 'N/A'}\n` +
      `📅 *Published:* ${a.published?.string || 'N/A'}\n` +
      `🏷️ *Genres:* ${a.genres?.map(g => g.name).join(', ') || 'N/A'}\n` +
      `📊 *Status:* ${a.status || 'N/A'}\n\n` +
      `📖 *Synopsis:*\n${a.synopsis?.substring(0, 600) || 'N/A'}${a.synopsis?.length > 600 ? '...' : ''}\n\n` +
      `_Powered by LUMINAR Inc 🇰🇪_`;
    const imgUrl = a.images?.jpg?.large_image_url || a.images?.jpg?.image_url;
    if (imgUrl) {
      const imgRes = await axios.get(imgUrl, { responseType: 'stream', timeout: 15000 });
      const chunks = [];
      for await (const chunk of imgRes.data) chunks.push(chunk);
      await conn.sendMessage(m.key.remoteJid, { image: Buffer.concat(chunks), caption: text }, { quoted: m });
    } else {
      await fReply(conn, m, text, ctx.sessionName);
    }
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('anime', async (conn, m, args, ctx) => {
  const query = args.join(' ');
  if (!query) return fReply(conn, m, `Usage: ${ctx.prefix}anime <name>`, ctx.sessionName);
  await fReply(conn, m, `🎌 _Searching anime for_ *${query}*...`, ctx.sessionName);
  try {
    const data = await httpsGet(`https://api.jikan.moe/v4/anime?q=${encodeURIComponent(query)}&limit=1`);
    const parsed = JSON.parse(data);
    const a = parsed?.data?.[0];
    if (!a) return fReply(conn, m, `❌ No anime found for: *${query}*`, ctx.sessionName);
    const text =
      `🎌 *${a.title}*\n` +
      `🇯🇵 *Japanese:* ${a.title_japanese || 'N/A'}\n` +
      `📺 *Type:* ${a.type || 'N/A'}\n` +
      `🎬 *Episodes:* ${a.episodes || '?'}\n` +
      `⭐ *Score:* ${a.score || 'N/A'}\n` +
      `📊 *Rank:* #${a.rank || 'N/A'}\n` +
      `📅 *Aired:* ${a.aired?.string || 'N/A'}\n` +
      `🏷️ *Genres:* ${a.genres?.map(g => g.name).join(', ') || 'N/A'}\n` +
      `📊 *Status:* ${a.status || 'N/A'}\n\n` +
      `📖 *Synopsis:*\n${a.synopsis?.substring(0, 600) || 'N/A'}${a.synopsis?.length > 600 ? '...' : ''}\n\n` +
      `_Powered by LUMINAR Inc 🇰🇪_`;
    const imgUrl = a.images?.jpg?.large_image_url || a.images?.jpg?.image_url;
    if (imgUrl) {
      const imgRes = await axios.get(imgUrl, { responseType: 'stream', timeout: 15000 });
      const chunks = [];
      for await (const chunk of imgRes.data) chunks.push(chunk);
      await conn.sendMessage(m.key.remoteJid, { image: Buffer.concat(chunks), caption: text }, { quoted: m });
    } else {
      await fReply(conn, m, text, ctx.sessionName);
    }
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('animedl', async (conn, m, args, ctx) => {
  const url = args[0];
  if (!url) return fReply(conn, m, `Usage: ${ctx.prefix}animedl <anime episode url>`, ctx.sessionName);
  await fReply(conn, m, '🎌 _Downloading anime episode..._', ctx.sessionName);
  try {
    const res = await axios.get(`${RBOTS_BASE}/anidl?url=${encodeURIComponent(url)}`, { timeout: 120000 });
    const dlUrl = extractRbotsUrl(res.data);
    if (!dlUrl) throw new Error('No result');
    await conn.sendMessage(m.key.remoteJid, {
      video: { url: dlUrl },
      mimetype: 'video/mp4',
      caption: '🎌 _Downloaded via NOVA-XMD_\n\n_Powered by LUMINAR Inc 🇰🇪_'
    }, { quoted: m });
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('trailer', async (conn, m, args, ctx) => {
  const query = args.join(' ');
  if (!query) return fReply(conn, m, `Usage: ${ctx.prefix}trailer <movie name>`, ctx.sessionName);
  await fReply(conn, m, `🎬 _Fetching trailer for_ *${query}*...`, ctx.sessionName);
  try {
    const searchData = await httpsGet(`https://apiskeith.top/movie/trailer?q=${encodeURIComponent(query)}`);
    const parsed = JSON.parse(searchData);
    if (!parsed.status || !parsed.result) throw new Error('No result');
    const result = parsed.result;
    const trailerUrl = result.trailer || result.url || result.video || result.link;
    const title = result.title || query;
    const poster = result.poster || result.thumbnail || result.image || null;
    const desc = result.description || result.overview || '';
    const caption =
      `🎬 *${title}*\n\n` +
      (desc ? `📖 ${desc.slice(0, 200)}...\n\n` : '') +
      `_Powered by LUMINAR Inc 🇰🇪_`;
    if (trailerUrl) {
      await conn.sendMessage(m.key.remoteJid, { video: { url: trailerUrl }, caption }, { quoted: m });
    } else if (poster) {
      await conn.sendMessage(m.key.remoteJid, { image: { url: poster }, caption }, { quoted: m });
    } else {
      await fReply(conn, m, caption, ctx.sessionName);
    }
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('ipinfo', async (conn, m, args, ctx) => {
  const ip = args[0] || '';
  try {
    const data = await httpsGet(`https://ipapi.co/${ip}/json/`);
    const parsed = JSON.parse(data);
    await fReply(conn, m,
      `🌐 *IP Info*\n\n` +
      `📍 IP: ${parsed.ip}\n` +
      `🌍 Country: ${parsed.country_name}\n` +
      `🏙️ City: ${parsed.city}\n` +
      `📡 ISP: ${parsed.org}\n` +
      `🕐 Timezone: ${parsed.timezone}`,
      ctx.sessionName
    );
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});
registerCmd('crypto', async (conn, m, args, ctx) => {
  const coin = (args[0] || 'bitcoin').toLowerCase();
  try {
    const data = await httpsGet(`https://api.coingecko.com/api/v3/simple/price?ids=${coin}&vs_currencies=usd,kes&include_24hr_change=true`);
    const parsed = JSON.parse(data);
    const c = parsed[coin];
    if (!c) return fReply(conn, m, `❌ Coin not found: ${coin}`, ctx.sessionName);
    await fReply(conn, m,
      `💰 *${coin.toUpperCase()}*\n\n` +
      `💵 USD: $${c.usd?.toLocaleString()}\n` +
      `🇰🇪 KES: KSh ${c.kes?.toLocaleString()}\n` +
      `📈 24h: ${c.usd_24h_change?.toFixed(2)}%`,
      ctx.sessionName
    );
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('currency', async (conn, m, args, ctx) => {
  if (args.length < 3) return fReply(conn, m, `Usage: ${ctx.prefix}currency 100 USD KES`, ctx.sessionName);
  const [amount, from, to] = args;
  try {
    const data = await httpsGet(`https://api.exchangerate-api.com/v4/latest/${from.toUpperCase()}`);
    const parsed = JSON.parse(data);
    const rate = parsed.rates[to.toUpperCase()];
    if (!rate) return fReply(conn, m, '❌ Invalid currency.', ctx.sessionName);
    const result = (parseFloat(amount) * rate).toFixed(2);
    await fReply(conn, m, `💱 *Currency Convert*\n\n${amount} ${from.toUpperCase()} = *${result} ${to.toUpperCase()}*`, ctx.sessionName);
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('calculate', async (conn, m, args, ctx) => {
  const expr = args.join(' ');
  if (!expr) return fReply(conn, m, `Usage: ${ctx.prefix}calculate 2+2`, ctx.sessionName);
  try {
    const safe = expr.replace(/[^0-9+\-*/().%\s]/g, '');
    const result = Function(`'use strict'; return (${safe})`)();
    await fReply(conn, m, `🧮 *Calculate*\n\n${expr} = *${result}*`, ctx.sessionName);
  } catch { await fReply(conn, m, '❌ Invalid expression.', ctx.sessionName); }
});

registerCmd('price', async (conn, m, args, ctx) => {
  const query = args.join(' ');
  if (!query) return fReply(conn, m,
    `🛒 *NOVA Shopping*\n\n` +
    `Choose a platform:\n` +
    `• *${ctx.prefix}price <product>* — Jumia Kenya\n` +
    `• *${ctx.prefix}amazon <product>* — Amazon\n` +
    `• *${ctx.prefix}kilimall <product>* — Kilimall Kenya\n\n` +
    `_Example: ${ctx.prefix}amazon smart watch_`,
    ctx.sessionName);
  await fReply(conn, m, `🛒 _Searching Jumia for_ *${query}*...`, ctx.sessionName);
  try {
    const cheerio = require('cheerio');
    const response = await axios.get(
      `https://www.jumia.co.ke/catalog/?q=${encodeURIComponent(query)}`,
      {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
          'Accept-Language': 'en-US,en;q=0.9',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
        timeout: 15000
      }
    );
    const $ = cheerio.load(response.data);
    const results = [];
    $('article.prd').each((i, el) => {
      if (results.length >= 5) return;
      const name = $(el).find('.name').text().trim();
      const price = $(el).find('.prc').text().trim();
      const oldPrice = $(el).find('.old').text().trim();
      const discount = $(el).find('.bdg._dsct').text().trim();
      const imgUrl = $(el).find('img.img').attr('data-src') || $(el).find('img.img').attr('src');
      const link = 'https://www.jumia.co.ke' + ($(el).find('a.core').attr('href') || '');
      if (name && price) results.push({ name, price, oldPrice, discount, imgUrl, link });
    });
    if (!results.length) return fReply(conn, m, `❌ No products found for: *${query}*`, ctx.sessionName);

    const top = results[0];
    let text =
      `🛒 *Jumia Kenya — ${query}*\n\n` +
      `*1. ${top.name}*\n` +
      `💰 *Price:* ${top.price}\n` +
      (top.oldPrice ? `🏷️ *Was:* ${top.oldPrice}\n` : '') +
      (top.discount ? `🔥 *Discount:* ${top.discount}\n` : '') +
      `🔗 ${top.link}\n\n`;

    // Add remaining results as text only
    results.slice(1).forEach((r, i) => {
      text += `*${i + 2}. ${r.name}*\n💰 ${r.price}${r.discount ? ` | 🔥 ${r.discount}` : ''}\n🔗 ${r.link}\n\n`;
    });
    text += `_Powered by LUMINAR Inc 🇰🇪_`;

    // Stream top product image
    if (top.imgUrl && top.imgUrl.startsWith('http')) {
      try {
        const imgRes = await axios.get(top.imgUrl, { responseType: 'stream', timeout: 15000 });
        const chunks = [];
        for await (const chunk of imgRes.data) chunks.push(chunk);
        await conn.sendMessage(m.key.remoteJid, { image: Buffer.concat(chunks), caption: text }, { quoted: m });
      } catch {
        await fReply(conn, m, text, ctx.sessionName);
      }
    } else {
      await fReply(conn, m, text, ctx.sessionName);
    }
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});


registerCmd('amazon', async (conn, m, args, ctx) => {
  const query = args.join(' ');
  if (!query) return fReply(conn, m, `Usage: ${ctx.prefix}amazon <product name>`, ctx.sessionName);
  await fReply(conn, m, `🛒 _Searching Amazon for_ *${query}*...`, ctx.sessionName);
  try {
    const cheerio = require('cheerio');
    const response = await axios.get(
      `https://www.amazon.com/s?k=${encodeURIComponent(query)}`,
      {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
          'Accept-Language': 'en-US,en;q=0.9',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
        timeout: 15000
      }
    );
    const $ = cheerio.load(response.data);
    const results = [];
    $('div[data-component-type="s-search-result"]').each((i, el) => {
      if (results.length >= 5) return;
      const name = $(el).find('h2 span').first().text().trim();
      const price = $(el).find('.a-price .a-offscreen').first().text().trim();
      const imgUrl = $(el).find('img.s-image').attr('src');
      const linkPath = $(el).find('h2 a').attr('href');
      const link = linkPath ? `https://www.amazon.com${linkPath}` : '';
      if (name && price) results.push({ name, price, imgUrl, link });
    });
    if (!results.length) return fReply(conn, m, `❌ No products found for: *${query}*`, ctx.sessionName);
    const top = results[0];
    let text =
      `🛒 *Amazon — ${query}*\n\n` +
      `*1. ${top.name}*\n` +
      `💰 *Price:* ${top.price}\n` +
      `🔗 ${top.link}\n\n`;
    results.slice(1).forEach((r, i) => {
      text += `*${i + 2}. ${r.name}*\n💰 ${r.price}\n🔗 ${r.link}\n\n`;
    });
    text += `_Powered by LUMINAR Inc 🇰🇪_`;
    if (top.imgUrl) {
      try {
        const imgRes = await axios.get(top.imgUrl, { responseType: 'stream', timeout: 15000 });
        const chunks = [];
        for await (const chunk of imgRes.data) chunks.push(chunk);
        await conn.sendMessage(m.key.remoteJid, { image: Buffer.concat(chunks), caption: text }, { quoted: m });
      } catch {
        await fReply(conn, m, text, ctx.sessionName);
      }
    } else {
      await fReply(conn, m, text, ctx.sessionName);
    }
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('kilimall', async (conn, m, args, ctx) => {
  const query = args.join(' ');
  if (!query) return fReply(conn, m, `Usage: ${ctx.prefix}kilimall <product name>`, ctx.sessionName);
  await fReply(conn, m, `🛒 _Searching Kilimall for_ *${query}*...`, ctx.sessionName);
  try {
    const cheerio = require('cheerio');
    const response = await axios.get(
      `https://www.kilimall.co.ke/search?q=${encodeURIComponent(query)}`,
      {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
          'Accept-Language': 'en-US,en;q=0.9',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
        timeout: 15000
      }
    );
    const $ = cheerio.load(response.data);
    const results = [];
    $('.goods-item, .product-item, .item-info').each((i, el) => {
      if (results.length >= 5) return;
      const name = $(el).find('.goods-name, .title, h3').first().text().trim();
      const price = $(el).find('.goods-price, .price, .amount').first().text().trim();
      const imgUrl = $(el).find('img').attr('data-src') || $(el).find('img').attr('src');
      const linkPath = $(el).find('a').attr('href');
      const link = linkPath ? (linkPath.startsWith('http') ? linkPath : `https://www.kilimall.co.ke${linkPath}`) : '';
      if (name && price) results.push({ name, price, imgUrl, link });
    });
    if (!results.length) return fReply(conn, m, `❌ No products found for: *${query}*`, ctx.sessionName);
    const top = results[0];
    let text =
      `🛒 *Kilimall Kenya — ${query}*\n\n` +
      `*1. ${top.name}*\n` +
      `💰 *Price:* ${top.price}\n` +
      `🔗 ${top.link}\n\n`;
    results.slice(1).forEach((r, i) => {
      text += `*${i + 2}. ${r.name}*\n💰 ${r.price}\n🔗 ${r.link}\n\n`;
    });
    text += `_Powered by LUMINAR Inc 🇰🇪_`;
    if (top.imgUrl && top.imgUrl.startsWith('http')) {
      try {
        const imgRes = await axios.get(top.imgUrl, { responseType: 'stream', timeout: 15000 });
        const chunks = [];
        for await (const chunk of imgRes.data) chunks.push(chunk);
        await conn.sendMessage(m.key.remoteJid, { image: Buffer.concat(chunks), caption: text }, { quoted: m });
      } catch {
        await fReply(conn, m, text, ctx.sessionName);
      }
    } else {
      await fReply(conn, m, text, ctx.sessionName);
    }
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});


registerCmd('remind', async (conn, m, args, ctx) => {
  // Usage: .remind 10 Take your medicine
  const num = parseInt(args[0]);
  const message = args.slice(1).join(' ');
  if (!num || !message) return fReply(conn, m, `Usage: ${ctx.prefix}remind <minutes> <message>\nExample: ${ctx.prefix}remind 10 Take your medicine`, ctx.sessionName);
  if (num < 1 || num > 1440) return fReply(conn, m, '❌ Time must be between 1 and 1440 minutes (24hrs).', ctx.sessionName);
  const jid = m.key.remoteJid;
  const sender = m.key.participant || m.key.remoteJid;
  await fReply(conn, m, `⏰ Got it! I'll remind you in *${num} minute${num > 1 ? 's' : ''}*\n📝 *"${message}"*`, ctx.sessionName);
  setTimeout(async () => {
    try {
      await conn.sendMessage(jid, {
        text: `⏰ *REMINDER*\n\n@${sender.split('@')[0]}\n📝 *${message}*\n\n_Set ${num} minute${num > 1 ? 's' : ''} ago_`,
        mentions: [sender]
      });
    } catch (e) {
      console.error('Reminder failed:', e.message);
    }
  }, num * 60 * 1000);
});

registerCmd('recognize', async (conn, m, args, ctx) => {
  const quoted = m.message?.extendedTextMessage?.contextInfo?.quotedMessage || m.message;
  const isAudio = !!quoted?.audioMessage;
  const isVideo = !!quoted?.videoMessage;
  const audioMsg = quoted?.audioMessage || quoted?.videoMessage;
  if (!audioMsg) return fReply(conn, m, `❌ Reply to an audio/voice note with ${ctx.prefix}recognize`, ctx.sessionName);
  await fReply(conn, m, '🎵 _Recognizing song..._', ctx.sessionName);
  try {
    const { downloadContentFromMessage } = require('@whiskeysockets/baileys');
    const mediaType = isAudio ? 'audio' : 'video';
    const stream = await downloadContentFromMessage(audioMsg, mediaType);
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    const buf = Buffer.concat(chunks);
    const FormData = require('form-data');
    const form = new FormData();
    form.append('file', buf, { filename: 'audio.ogg', contentType: 'audio/ogg' });
    form.append('return', 'apple_music,spotify');
    form.append('api_token', settings.AUDD_TOKEN || '');
    const res = await axios.post('https://api.audd.io/', form, {
      headers: form.getHeaders(),
      timeout: 30000
    });
    const result = res.data?.result;
    if (!result) return fReply(conn, m, '❌ Could not recognize the song. Try a clearer audio clip.', ctx.sessionName);
    const spotify = result.spotify?.external_urls?.spotify || '';
    const apple = result.apple_music?.url || '';
    let text =
      `🎵 *Song Recognized!*\n\n` +
      `🎤 *Artist:* ${result.artist}\n` +
      `🎶 *Title:* ${result.title}\n` +
      `💿 *Album:* ${result.album || 'N/A'}\n` +
      `📅 *Released:* ${result.release_date || 'N/A'}\n\n` +
      (spotify ? `🟢 *Spotify:* ${spotify}\n` : '') +
      (apple ? `🍎 *Apple Music:* ${apple}\n` : '') +
      `\n_Powered by LUMINAR Inc 🇰🇪_`;
    await fReply(conn, m, text, ctx.sessionName);
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});


registerCmd('upload', async (conn, m, args, ctx) => {
  // Link given -> re-host it with KnightBot (TEMPORARY link). Replying to a file still uses Catbox below.
  if (isHttpUrl(args[0])) {
    try {
      await fReply(conn, m, '📤 _Uploading..._', ctx.sessionName);
      const r = await knightCall('/api/tools/upload', { url: args[0] }, 60000);
      const mins = r.expiresIn ? Math.max(1, Math.round(r.expiresIn / 60)) : null;
      await fReply(conn, m,
        `🔗 *Uploaded*\n\n🌐 *URL:* ${r.url}\n` +
        (r.size ? `💾 *Size:* ${(r.size / 1024).toFixed(1)} KB\n` : '') +
        (mins ? `⏳ *Expires in:* ${mins} min\n` : '') +
        `\n_Temporary link. Reply to a file with ${ctx.prefix}upload for a permanent Catbox link._`, ctx.sessionName);
    } catch (e) { await fReply(conn, m, `❌ Failed: ${knightErr(e)}`, ctx.sessionName); }
    return;
  }
  try {
    const FormData = require('form-data');

    // Identify the media (must be a reply or include media)
    const quoted = m.message?.extendedTextMessage?.contextInfo?.quotedMessage || m.message;
    const mediaMsg = quoted?.imageMessage || quoted?.videoMessage || quoted?.audioMessage || quoted?.documentMessage || quoted?.stickerMessage || null;
    
    if (!mediaMsg) return fReply(conn, m, '❗ Reply to an image/video/audio/document/sticker to upload and get a Catbox URL.', ctx.sessionName);

    await fReply(conn, m, '📤 _Downloading media..._', ctx.sessionName);

    // Download media into buffer
    const mediaType = (mediaMsg.mimetype || '').split('/')[0] || 'file';
    const stream = await downloadContentFromMessage(mediaMsg, mediaType).catch(e => { 
      throw new Error('Failed to download media.'); 
    });
    
    let buffer = Buffer.from([]);
    for await (const chunk of stream) buffer = Buffer.concat([buffer, chunk]);
    if (!buffer || buffer.length === 0) throw new Error('Downloaded media is empty.');

    // Prepare filename
    const origName = (mediaMsg.fileName || mediaMsg.caption || '').toString().replace(/\r?\n/g,' ').trim();
    const extGuess = (() => {
      if (mediaMsg.mimetype) return '.' + mediaMsg.mimetype.split('/').pop().split(';')[0];
      if (mediaMsg.fileName && mediaMsg.fileName.includes('.')) return '.' + mediaMsg.fileName.split('.').pop();
      return '.bin';
    })();
    const filename = (origName ? origName.split(' ').slice(0,6).join('_') : `upload_${Date.now()}`) + extGuess;

    await fReply(conn, m, '📤 _Uploading to Catbox..._', ctx.sessionName);

    // Build form-data for Catbox
    const form = new FormData();
    form.append('reqtype', 'fileupload');
    form.append('fileToUpload', buffer, { filename, contentType: mediaMsg.mimetype || 'application/octet-stream' });

    const res = await axios.post('https://catbox.moe/user/api.php', form, {
      headers: form.getHeaders(),
      maxBodyLength: Infinity,
      timeout: 120000
    });

    const catboxUrl = (res && res.data) ? String(res.data).trim() : null;
    if (!catboxUrl || !/^https?:\/\//i.test(catboxUrl)) {
      throw new Error('Catbox failed to return a valid link.');
    }

    const caption = `🔗 *Uploaded to Catbox*\n\n📄 *File:* ${filename}\n🌐 *URL:* ${catboxUrl}`;

    // Try interactive message (Buttons)
    try {
      const { generateWAMessageFromContent } = require('@whiskeysockets/baileys');
      const content = {
        viewOnceMessage: {
          message: {
            interactiveMessage: {
              body: { text: caption },
              footer: { text: "NOVA-XMD URL Tool" },
              nativeFlowMessage: {
                buttons: [
                  {
                    name: "cta_copy",
                    buttonParamsJson: `{"display_text":"Copy URL","copy_code":"${catboxUrl}"}`
                  },
                  {
                    name: "cta_open",
                    buttonParamsJson: `{"display_text":"Open Link","open_url":"${catboxUrl}"}`
                  }
                ]
              }
            }
          }
        }
      };
      
      const waMsg = generateWAMessageFromContent(m.key.remoteJid, content, { quoted: m });
      await conn.relayMessage(m.key.remoteJid, waMsg.message, { messageId: waMsg.key.id });
      
    } catch (e) {
      // Fallback if interactive buttons fail
      await conn.sendMessage(m.key.remoteJid, { text: caption }, { quoted: m });
    }

  } catch (err) {
    console.error('tourl error:', err);
    await fReply(conn, m, `❌ Failed: ${err.message}`, ctx.sessionName);
  }
});

registerCmd('pastebin', async (conn, m, args, ctx) => {
  const text = args.join(' ') || getMsgText(getQuotedMsg(m) ? { message: getQuotedMsg(m) } : m);
  if (!text) return fReply(conn, m, `Usage: ${ctx.prefix}pastebin <text> or reply to a message`, ctx.sessionName);
  try {
    const url = `https://hastebin.com/documents`;
    const response = await new Promise((resolve, reject) => {
      const options = { hostname: 'hastebin.com', path: '/documents', method: 'POST', headers: { 'Content-Type': 'text/plain' } };
      const req = https.request(options, res => { let d = ''; res.on('data', chunk => d += chunk); res.on('end', () => resolve(d)); });
      req.on('error', reject);
      req.write(text);
      req.end();
    });
    const parsed = JSON.parse(response);
    await fReply(conn, m, `📋 *Pastebin Created*\n\n🔗 https://hastebin.com/${parsed.key}`, ctx.sessionName);
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('github', async (conn, m, args, ctx) => {
  const query = args.join(' ');
  if (!query) return fReply(conn, m, `Usage: ${ctx.prefix}github <repo or user>`, ctx.sessionName);
  try {
    const data = await httpsGet(`https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&per_page=3`);
    const parsed = JSON.parse(data);
    if (!parsed.items?.length) return fReply(conn, m, '❌ No results.', ctx.sessionName);
    let text = `💻 *GitHub Results*\n\n`;
    parsed.items.forEach((r, i) => { text += `*${i+1}. ${r.full_name}*\n⭐ ${r.stargazers_count} | 🍴 ${r.forks_count}\n${r.description || 'No description'}\n🔗 ${r.html_url}\n\n`; });
    await fReply(conn, m, text, ctx.sessionName);
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('npm', async (conn, m, args, ctx) => {
  const pkg = args[0];
  if (!pkg) return fReply(conn, m, `Usage: ${ctx.prefix}npm <package>`, ctx.sessionName);
  try {
    const data = await httpsGet(`https://registry.npmjs.org/${pkg}/latest`);
    const parsed = JSON.parse(data);
    await fReply(conn, m,
      `📦 *NPM: ${parsed.name}*\n\n` +
      `📌 Version: ${parsed.version}\n` +
      `📝 ${parsed.description || 'No description'}\n` +
      `👤 Author: ${parsed.author?.name || 'Unknown'}\n` +
      `🔗 npmjs.com/package/${pkg}`,
      ctx.sessionName
    );
  } catch (e) { await fReply(conn, m, `❌ Package not found: ${pkg}`, ctx.sessionName); }
});

registerCmd('base64', async (conn, m, args, ctx) => {
  const mode = args[0];
  const text = args.slice(1).join(' ');
  if (!mode || !text) return fReply(conn, m, `Usage: ${ctx.prefix}base64 encode/decode <text>`, ctx.sessionName);
  if (mode === 'encode') await fReply(conn, m, `🔐 *Encoded*\n\n${Buffer.from(text).toString('base64')}`, ctx.sessionName);
  else if (mode === 'decode') { try { await fReply(conn, m, `🔓 *Decoded*\n\n${Buffer.from(text, 'base64').toString('utf-8')}`, ctx.sessionName); } catch { await fReply(conn, m, '❌ Invalid base64.', ctx.sessionName); } }
  else await fReply(conn, m, `Usage: ${ctx.prefix}base64 encode/decode <text>`, ctx.sessionName);
});

registerCmd('hash', async (conn, m, args, ctx) => {
  const text = args.join(' ');
  if (!text) return fReply(conn, m, `Usage: ${ctx.prefix}hash <text>`, ctx.sessionName);
  const crypto = require('crypto');
  const md5 = crypto.createHash('md5').update(text).digest('hex');
  const sha256 = crypto.createHash('sha256').update(text).digest('hex');
  await fReply(conn, m, `#️⃣ *Hash*\n\n🔑 MD5:\n${md5}\n\n🔑 SHA256:\n${sha256}`, ctx.sessionName);
});

registerCmd('genpass', async (conn, m, args, ctx) => {
  const len = parseInt(args[0]) || 16;
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*';
  let pass = '';
  for (let i = 0; i < len; i++) pass += chars[Math.floor(Math.random() * chars.length)];
  await fReply(conn, m, `🔐 *Generated Password*\n\n\`${pass}\`\n\n_Length: ${len} chars_`, ctx.sessionName);
});

registerCmd('uuid', async (conn, m, args, ctx) => {
  const uuid = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0;
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });
  await fReply(conn, m, `🆔 *UUID Generated*\n\n\`${uuid}\``, ctx.sessionName);
});

registerCmd('shorturl', async (conn, m, args, ctx) => {
  const url = args[0];
  if (!url) return fReply(conn, m, `Usage: ${ctx.prefix}shorturl <url>`, ctx.sessionName);
  try {
    const data = await httpsGet(`https://tinyurl.com/api-create.php?url=${encodeURIComponent(url)}`);
    await fReply(conn, m, `🔗 *Short URL*\n\n${data}`, ctx.sessionName);
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('encode', async (conn, m, args, ctx) => {
  const text = args.join(' ');
  if (!text) return fReply(conn, m, `Usage: ${ctx.prefix}encode <text>`, ctx.sessionName);
  const morse = { a:'.-',b:'-...',c:'-.-.',d:'-..',e:'.',f:'..-.',g:'--.',h:'....',i:'..',j:'.---',k:'-.-',l:'.-..',m:'--',n:'-.',o:'---',p:'.--.',q:'--.-',r:'.-.',s:'...',t:'-',u:'..-',v:'...-',w:'.--',x:'-..-',y:'-.--',z:'--..',' ':'/' };
  const encoded = text.toLowerCase().split('').map(c => morse[c] || c).join(' ');
  await fReply(conn, m, `📡 *Morse Code*\n\n${encoded}`, ctx.sessionName);
});

registerCmd('decode', async (conn, m, args, ctx) => {
  const text = args.join(' ');
  if (!text) return fReply(conn, m, `Usage: ${ctx.prefix}decode <morse code>`, ctx.sessionName);
  const morse = { '.-':'a','-...':'b','-.-.':'c','-..':'d','.':'e','..-.':'f','--.':'g','....':'h','..':'i','.---':'j','-.-':'k','.-..':'l','--':'m','-.':'n','---':'o','.--.':'p','--.-':'q','.-.':'r','...':'s','-':'t','..-':'u','...-':'v','.--':'w','-..-':'x','-.--':'y','--..':'z','/':' ' };
  const decoded = text.split(' ').map(c => morse[c] || c).join('');
  await fReply(conn, m, `📡 *Decoded*\n\n${decoded}`, ctx.sessionName);
});
registerCmd('getpp', async (conn, m, args, ctx) => {
  const target = resolveTarget(m, args);
  if (!target) return fReply(conn, m, `Reply to, @mention or provide number.\nUsage: ${ctx.prefix}getpp`, ctx.sessionName);
  const jid = target.includes('@') ? target : `${target.replace(/[^0-9]/g,'')}@s.whatsapp.net`;
  try {
    const ppUrl = await conn.profilePictureUrl(jid, 'image');
    await conn.sendMessage(m.key.remoteJid, { image: { url: ppUrl }, caption: `👤 Profile picture of @${normalizeNumber(jid)}`, mentions: [jid] }, { quoted: m });
  } catch { await fReply(conn, m, '❌ No profile picture found.', ctx.sessionName); }
});

registerCmd('bio', async (conn, m, args, ctx) => {
  const target = resolveTarget(m, args);
  if (!target) return fReply(conn, m, `Usage: ${ctx.prefix}bio`, ctx.sessionName);
  const jid = target.includes('@') ? target : `${target.replace(/[^0-9]/g,'')}@s.whatsapp.net`;
  try {
    const status = await conn.fetchStatus(jid);
    await fReply(conn, m, `📝 *Bio of @${normalizeNumber(jid)}*\n\n${status?.status || 'No bio set.'}`, ctx.sessionName);
  } catch { await fReply(conn, m, '❌ Could not fetch bio.', ctx.sessionName); }
});

registerCmd('id', async (conn, m, args, ctx) => {
  const remoteJid = m.key.remoteJid;
  const senderJid = m.key.participant || remoteJid;
  await fReply(conn, m,
    `🆔 *ID Info*\n\n` +
    `👤 Your JID: ${senderJid}\n` +
    `📱 Number: ${normalizeNumber(senderJid)}\n` +
    `💬 Chat: ${remoteJid}\n` +
    `🔑 Message ID: ${m.key.id}`,
    ctx.sessionName
  );
});

registerCmd('rps', async (conn, m, args, ctx) => {
  const choice = (args[0] || '').toLowerCase();
  if (!['rock','paper','scissors'].includes(choice)) return fReply(conn, m, `Usage: ${ctx.prefix}rps rock/paper/scissors`, ctx.sessionName);
  const options = ['rock','paper','scissors'];
  const bot = options[Math.floor(Math.random()*3)];
  const wins = { rock: 'scissors', paper: 'rock', scissors: 'paper' };
  const emoji = { rock: '🪨', paper: '📄', scissors: '✂️' };
  let result = '';
  let reward = '';
  if (choice === bot) {
    result = '🤝 Draw!';
  } else if (wins[choice] === bot) {
    result = '🎉 You win!';
    const w = getWallet(ctx.sessionName, ctx.senderNumber);
    w.balance += 5;
    saveWallet(ctx.sessionName, ctx.senderNumber, w);
    reward = `\n🪙 +5 ARCANE (balance: ${w.balance})`;
  } else {
    result = '😈 Bot wins!';
  }
  await fReply(conn, m, `🎮 *Rock Paper Scissors*\n\nYou: ${emoji[choice]} ${choice}\nBot: ${emoji[bot]} ${bot}\n\n${result}${reward}`, ctx.sessionName);
});

registerCmd('guess', async (conn, m, args, ctx) => {
  const remoteJid = m.key.remoteJid;
  if (!gameSessions.has(remoteJid)) {
    const number = Math.floor(Math.random()*100)+1;
    gameSessions.set(remoteJid, { number, attempts: 0 });
    return fReply(conn, m, `🎮 *Number Guessing Game*\n\nI picked a number between 1-100!\nUse ${ctx.prefix}guess <number> to guess!`, ctx.sessionName);
  }
  const game = gameSessions.get(remoteJid);
  const guess = parseInt(args[0]);
  if (isNaN(guess)) return fReply(conn, m, `Enter a number! Usage: ${ctx.prefix}guess <number>`, ctx.sessionName);
  game.attempts++;
  if (guess === game.number) {
    gameSessions.delete(remoteJid);
    return fReply(conn, m, `🎉 *Correct!* The number was ${game.number}!\nYou got it in ${game.attempts} attempts!`, ctx.sessionName);
  }
  await fReply(conn, m, guess < game.number ? `📈 Too low! Try higher. (Attempt ${game.attempts})` : `📉 Too high! Try lower. (Attempt ${game.attempts})`, ctx.sessionName);
});

registerCmd('trivia', async (conn, m, args, ctx) => {
  try {
    const data = await httpsGet('https://opentdb.com/api.php?amount=1&type=multiple');
    const parsed = JSON.parse(data);
    const q = parsed.results[0];
    const answers = [...q.incorrect_answers, q.correct_answer].sort(() => Math.random()-0.5);
    const letters = ['A','B','C','D'];
    const correctLetter = letters[answers.indexOf(q.correct_answer)];

    triviaSessions.set(m.key.remoteJid, { correctLetter, correctText: q.correct_answer, expiresAt: Date.now() + 60000 });

    let text = `🧠 *Trivia*\n\n*${q.question.replace(/&quot;/g,'"').replace(/&#039;/g,"'")}*\n\n`;
    answers.forEach((a, i) => { text += `${letters[i]}. ${a.replace(/&quot;/g,'"').replace(/&#039;/g,"'")}\n`; });
    text += `\n_Category: ${q.category}_\nAnswer with: ${ctx.prefix}answer <A/B/C/D> (60s)`;
    await fReply(conn, m, text, ctx.sessionName);
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});

registerCmd('answer', async (conn, m, args, ctx) => {
  const { sessionName, senderNumber, prefix } = ctx;
  const remoteJid = m.key.remoteJid;
  const session = triviaSessions.get(remoteJid);

  if (!session) return fReply(conn, m, `❌ No active trivia. Start one with ${prefix}trivia.`, sessionName);
  if (Date.now() > session.expiresAt) {
    triviaSessions.delete(remoteJid);
    return fReply(conn, m, `⏱️ Trivia expired. The answer was *${session.correctText}*.`, sessionName);
  }

  const guess = (args[0] || '').toUpperCase();
  if (!['A','B','C','D'].includes(guess)) return fReply(conn, m, `Usage: ${prefix}answer <A/B/C/D>`, sessionName);

  triviaSessions.delete(remoteJid);

  if (guess === session.correctLetter) {
    const w = getWallet(sessionName, senderNumber);
    w.triviaStreak += 1;
    const marathonBonus = Math.min((w.triviaStreak - 1) * 2, 20);
    w.balance += 8 + marathonBonus;
    saveWallet(sessionName, senderNumber, w);
    const marathonMsg = marathonBonus > 0 ? ` (+${marathonBonus} marathon bonus, streak: ${w.triviaStreak})` : '';
    await fReply(conn, m, `🎉 *Correct!* It was ${session.correctText}.\n🪙 +${8 + marathonBonus} ARCANE${marathonMsg} (balance: ${w.balance})`, sessionName);
  } else {
    const w = getWallet(sessionName, senderNumber);
    w.triviaStreak = 0;
    saveWallet(sessionName, senderNumber, w);
    await fReply(conn, m, `❌ Wrong. Correct answer was *${session.correctText}*.`, sessionName);
  }
});
registerCmd('promote', async (conn, m, args, ctx) => {
  if (!ctx.isOwner&&!ctx.isAdmin) return fReply(conn, m, '❌ Admin only.', ctx.sessionName);
  if (!m.key.remoteJid.endsWith('@g.us')) return fReply(conn, m, '❌ Groups only.', ctx.sessionName);
  const target = resolveTarget(m, args);
  if (!target) return fReply(conn, m, `Usage: ${ctx.prefix}promote`, ctx.sessionName);
  const jid = target.includes('@') ? target : `${target.replace(/[^0-9]/g,'')}@s.whatsapp.net`;
  await conn.groupParticipantsUpdate(m.key.remoteJid, [jid], 'promote');
  await conn.sendMessage(m.key.remoteJid, { text: `👑 @${normalizeNumber(jid)} promoted!`, mentions: [jid] }, { quoted: m });
});

registerCmd('demote', async (conn, m, args, ctx) => {
  if (!ctx.isOwner&&!ctx.isAdmin) return fReply(conn, m, '❌ Admin only.', ctx.sessionName);
  if (!m.key.remoteJid.endsWith('@g.us')) return fReply(conn, m, '❌ Groups only.', ctx.sessionName);
  const target = resolveTarget(m, args);
  if (!target) return fReply(conn, m, `Usage: ${ctx.prefix}demote`, ctx.sessionName);
  const jid = target.includes('@') ? target : `${target.replace(/[^0-9]/g,'')}@s.whatsapp.net`;
  await conn.groupParticipantsUpdate(m.key.remoteJid, [jid], 'demote');
  await conn.sendMessage(m.key.remoteJid, { text: `⬇️ @${normalizeNumber(jid)} demoted.`, mentions: [jid] }, { quoted: m });
});

registerCmd('kick', async (conn, m, args, ctx) => {
  if (!ctx.isOwner&&!ctx.isAdmin) return fReply(conn, m, '❌ Admin only.', ctx.sessionName);
  if (!m.key.remoteJid.endsWith('@g.us')) return fReply(conn, m, '❌ Groups only.', ctx.sessionName);
  const target = resolveTarget(m, args);
  if (!target) return fReply(conn, m, `Usage: ${ctx.prefix}kick`, ctx.sessionName);
  const jid = target.includes('@') ? target : `${target.replace(/[^0-9]/g,'')}@s.whatsapp.net`;
  await conn.groupParticipantsUpdate(m.key.remoteJid, [jid], 'remove');
  await conn.sendMessage(m.key.remoteJid, { text: `🦵 @${normalizeNumber(jid)} kicked!`, mentions: [jid] }, { quoted: m });
});

registerCmd('add', async (conn, m, args, ctx) => {
  if (!ctx.isOwner&&!ctx.isAdmin) return fReply(conn, m, '❌ Admin only.', ctx.sessionName);
  if (!m.key.remoteJid.endsWith('@g.us')) return fReply(conn, m, '❌ Groups only.', ctx.sessionName);
  let t = (args[0]||'').replace(/[^0-9]/g,'');
  if (!t) return fReply(conn, m, `Usage: ${ctx.prefix}add <number>`, ctx.sessionName);
  await conn.groupParticipantsUpdate(m.key.remoteJid, [`${t}@s.whatsapp.net`], 'add');
  await fReply(conn, m, `✅ ${t} added!`, ctx.sessionName);
});

registerCmd('tagall', async (conn, m, args, ctx) => {
  if (!ctx.isOwner&&!ctx.isAdmin) return fReply(conn, m, '❌ Admin only.', ctx.sessionName);
  if (!m.key.remoteJid.endsWith('@g.us')) return fReply(conn, m, '❌ Groups only.', ctx.sessionName);
  const meta = await conn.groupMetadata(m.key.remoteJid);
  const members = meta.participants.map(p => p.id);
  const msg = args.join(' ') || '📢 Attention!';
  await conn.sendMessage(m.key.remoteJid, { text: msg+'\n\n'+members.map(id=>`@${normalizeNumber(id)}`).join(' '), mentions: members }, { quoted: m });
});

registerCmd('groupinfo', async (conn, m, args, ctx) => {
  if (!m.key.remoteJid.endsWith('@g.us')) return fReply(conn, m, '❌ Groups only.', ctx.sessionName);
  const meta = await conn.groupMetadata(m.key.remoteJid);
  const admins = meta.participants.filter(p=>p.admin).map(p=>normalizeNumber(p.id)).join(', ');
  await fReply(conn, m,
    `📋 *Group Info*\n\n` +
    `🏷️ Name: ${meta.subject}\n` +
    `👥 Members: ${meta.participants.length}\n` +
    `👮 Admins: ${admins||'None'}\n` +
    `📝 Desc: ${meta.desc||'None'}`,
    ctx.sessionName
  );
});

registerCmd('mute', async (conn, m, args, ctx) => {
  if (!ctx.isOwner&&!ctx.isAdmin) return fReply(conn, m, '❌ Admin only.', ctx.sessionName);
  if (!m.key.remoteJid.endsWith('@g.us')) return fReply(conn, m, '❌ Groups only.', ctx.sessionName);
  await conn.groupSettingUpdate(m.key.remoteJid, 'announcement');
  await fReply(conn, m, '🔇 Muted.', ctx.sessionName);
});

registerCmd('unmute', async (conn, m, args, ctx) => {
  if (!ctx.isOwner&&!ctx.isAdmin) return fReply(conn, m, '❌ Admin only.', ctx.sessionName);
  if (!m.key.remoteJid.endsWith('@g.us')) return fReply(conn, m, '❌ Groups only.', ctx.sessionName);
  await conn.groupSettingUpdate(m.key.remoteJid, 'not_announcement');
  await fReply(conn, m, '🔊 Unmuted.', ctx.sessionName);
});

registerCmd('group', async (conn, m, args, ctx) => {
  if (!ctx.isOwner&&!ctx.isAdmin) return fReply(conn, m, '❌ Admin only.', ctx.sessionName);
  if (!m.key.remoteJid.endsWith('@g.us')) return fReply(conn, m, '❌ Groups only.', ctx.sessionName);
  const o = (args[0]||'').toLowerCase();
  if (o==='open') { await conn.groupSettingUpdate(m.key.remoteJid,'not_announcement'); await fReply(conn,m,'✅ Opened.',ctx.sessionName); }
  else if (o==='close') { await conn.groupSettingUpdate(m.key.remoteJid,'announcement'); await fReply(conn,m,'✅ Closed.',ctx.sessionName); }
  else await fReply(conn, m, `Usage: ${ctx.prefix}group open/close`, ctx.sessionName);
});

registerCmd('antilink', async (conn, m, args, ctx) => {
  if (!ctx.isOwner&&!ctx.isAdmin) return fReply(conn, m, '❌ Admin only.', ctx.sessionName);
  const o = (args[0]||'').toLowerCase();
  if (!['off','del','warn','kick'].includes(o)) return fReply(conn, m, `Usage: ${ctx.prefix}antilink off/del/warn/kick\n\n_warn: 4 strikes then auto-kick on 5th_`, ctx.sessionName);
  setSessionSetting(ctx.sessionName, 'antilink', o);
  const desc = o==='warn' ? '⚠️ Users get 4 warnings then auto-kicked on 5th.' : o==='kick' ? '👞 Instant kick on link.' : o==='del' ? '🗑️ Link silently deleted.' : '🔓 Disabled.';
  await fReply(conn, m, `✅ Antilink: *${o.toUpperCase()}*\n${desc}`, ctx.sessionName);
});

registerCmd('antidelete', async (conn, m, args, ctx) => {
  if (!ctx.isOwner&&!ctx.isAdmin) return fReply(conn, m, '❌ Admin only.', ctx.sessionName);
  const next = !getSessionSetting(ctx.sessionName, 'antidelete', false);
  setSessionSetting(ctx.sessionName, 'antidelete', next);
  await fReply(conn, m, `✅ Antidelete: ${next?'ON':'OFF'}`, ctx.sessionName);
});

registerCmd('setbadword', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  if (!args.length) return fReply(conn, m, `Usage: ${ctx.prefix}setbadword word1 word2 word3`, ctx.sessionName);
  const existing = getBadWords();
  const added = [];
  for (const w of args) {
    const word = w.toLowerCase().trim();
    if (word && !existing.includes(word)) { existing.push(word); added.push(word); }
  }
  saveBadWords(existing);
  await fReply(conn, m, `✅ Added ${added.length} bad word(s):\n${added.map(w=>`◈ ${w}`).join('\n')}\n\nTotal: ${existing.length} word(s)`, ctx.sessionName);
});

registerCmd('deletebadword', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  if (!args.length) return fReply(conn, m, `Usage: ${ctx.prefix}deletebadword word1 word2`, ctx.sessionName);
  let existing = getBadWords();
  const removed = [];
  for (const w of args) {
    const word = w.toLowerCase().trim();
    if (existing.includes(word)) { existing = existing.filter(x => x !== word); removed.push(word); }
  }
  saveBadWords(existing);
  await fReply(conn, m, `✅ Removed ${removed.length} word(s):\n${removed.map(w=>`◈ ${w}`).join('\n')}\n\nRemaining: ${existing.length} word(s)`, ctx.sessionName);
});

registerCmd('listactive', async (conn, m, args, ctx) => {
  const remoteJid = m.key.remoteJid;
  const isGroup = remoteJid.endsWith('@g.us');

  if (!isGroup) {
    await conn.sendMessage(remoteJid, {
      text: `📊 *Active Users*\n\n🔹 1. @${ctx.senderNumber} — You're the only one here 😄`,
      mentions: [ctx.senderJid]
    }, { quoted: m });
    return;
  }

  const key = `${ctx.sessionName}:${remoteJid}`;
  const chatMap = activeMsgCount.get(key);

  if (!chatMap || chatMap.size === 0) {
    await conn.sendMessage(remoteJid, {
      text: `❌ No activity data yet. Keep chatting and try again!`
    }, { quoted: m });
    return;
  }

  // Sort by count descending, top 20
  const sorted = [...chatMap.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20);

  const mentions = [];
  let text = `📊 *Active Users in Group*\n\n`;

  sorted.forEach(([jid, count], i) => {
    const num = jid.split('@')[0].split(':')[0];
    mentions.push(jid);
    text += `🔹 ${i + 1}. @${num} - ${count} message${count !== 1 ? 's' : ''}\n`;
  });

  text += `\n_Powered by LUMINAR Inc 🇰🇪_`;

  await conn.sendMessage(remoteJid, { text: text.trim(), mentions }, { quoted: m });
});

const bannedUsers = new Set();

registerCmd('setprefix', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  if (!args[0]) return fReply(conn, m, `Usage: ${ctx.prefix}setprefix <symbol>`, ctx.sessionName);
  setSessionSetting(ctx.sessionName, 'prefix', args[0].trim());
  await fReply(conn, m, `✅ Prefix: ${args[0].trim()}`, ctx.sessionName);
});

registerCmd('setbotname', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  const name = args.join(' ').trim();
  if (!name) return fReply(conn, m, `Usage: ${ctx.prefix}setbotname <name>`, ctx.sessionName);
  setSessionSetting(ctx.sessionName, 'botName', name);
  await fReply(conn, m, `✅ Bot name: ${name}`, ctx.sessionName);
});

registerCmd('setmenuimg', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  if (!args[0]) return fReply(conn, m, `Usage: ${ctx.prefix}setmenuimg <url>`, ctx.sessionName);
  setSessionSetting(ctx.sessionName, 'menuImage', args[0]);
  await fReply(conn, m, `✅ Menu image updated.`, ctx.sessionName);
});

registerCmd('setfonts', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  const num = parseInt(args[0]);
  if (!num || num < 1 || num > FONT_COUNT) return plainReply(conn, m, `Usage: ${ctx.prefix}setfonts <1-${FONT_COUNT}>\nUse ${ctx.prefix}fonts to preview`);
  setSessionSetting(ctx.sessionName, 'font', num);
  const s = num > 1 ? applyFont('NOVA-XMD Active!', num) : 'NOVA-XMD Active! (Normal)';
  await conn.sendMessage(m.key.remoteJid, { text: `✅ ${s}` }, { quoted: m });
});

registerCmd('fonts', async (conn, m, args, ctx) => {
  const samples = ['1. Normal → Hello World','2. Script → 𝒜𝓁𝓁 𝒢𝓇𝑒𝒶𝓉','3. Italic → 𝐻𝑒𝑙𝑙𝑜','4. Bold Italic → 𝑯𝒆𝒍𝒍𝒐','5. Bold → 𝐇𝐞𝐥𝐥𝐨','6. Sans → 𝖧𝖾𝗅𝗅𝗈','7. Sans Italic → 𝘏𝘦𝘭𝘭𝘰','8. Sans Bold → 𝙃𝙚𝙡𝙡𝙤','9. Bold Sans → 𝗛𝗲𝗹𝗹𝗼','10. Fraktur → 𝔥𝔢𝔩𝔩𝔬','11. Bold Fraktur → 𝖍𝖊𝖑𝖑𝖔','12. Monospace → 𝚑𝚎𝚕𝚕𝚘','13. Double Struck → 𝕙𝕖𝕝𝕝𝕠','14. Mono Alt → 𝚑𝚎𝚕𝚕𝚘'];
  await conn.sendMessage(m.key.remoteJid, { text: `🔤 *Fonts*\nUse: ${ctx.prefix}setfonts <number>\n\n${samples.join('\n')}` }, { quoted: m });
});

registerCmd('addprem', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  let t = resolveTarget(m, args);
  if (!t) return fReply(conn, m, `Usage: ${ctx.prefix}addprem <number>`, ctx.sessionName);
  t = t.replace(/[^0-9]/g, '');
  await fReply(conn, m, addPremium(t) ? `✅ ${t} premium added.` : `⚠️ Already premium.`, ctx.sessionName);
});

registerCmd('delprem', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  let t = resolveTarget(m, args);
  if (!t) return fReply(conn, m, `Usage: ${ctx.prefix}delprem <number>`, ctx.sessionName);
  t = t.replace(/[^0-9]/g, '');
  await fReply(conn, m, delPremium(t) ? `✅ ${t} removed.` : `⚠️ Not in list.`, ctx.sessionName);
});

registerCmd('public', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  setSessionSetting(ctx.sessionName, 'mode', 'public');
  await fReply(conn, m, '✅ Public mode.', ctx.sessionName);
});

registerCmd('self', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  setSessionSetting(ctx.sessionName, 'mode', 'self');
  await fReply(conn, m, '✅ Self mode.', ctx.sessionName);
});

registerCmd('ban', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  let t = resolveTarget(m, args);
  if (!t) return fReply(conn, m, `Usage: ${ctx.prefix}ban <number>`, ctx.sessionName);
  t = t.replace(/[^0-9]/g, '');
  bannedUsers.add(t);
  await fReply(conn, m, `✅ ${t} banned.`, ctx.sessionName);
});

registerCmd('unban', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  let t = resolveTarget(m, args);
  if (!t) return fReply(conn, m, `Usage: ${ctx.prefix}unban <number>`, ctx.sessionName);
  t = t.replace(/[^0-9]/g, '');
  bannedUsers.delete(t);
  await fReply(conn, m, `✅ ${t} unbanned.`, ctx.sessionName);
});

registerCmd('autoviewstatus', async (conn, m, args, ctx) => {
  const next = !getSessionSetting(ctx.sessionName, 'autoViewStatus', false);
  setSessionSetting(ctx.sessionName, 'autoViewStatus', next);
  await fReply(conn, m, `✅ Auto view status: ${next ? 'ON' : 'OFF'}`, ctx.sessionName);
});

registerCmd('autoreactstatus', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  const next = !getSessionSetting(ctx.sessionName, 'autoReactStatus', false);
  setSessionSetting(ctx.sessionName, 'autoReactStatus', next);
  await fReply(conn, m, `✅ Auto react status: ${next ? 'ON 🎲 (random emojis)' : 'OFF'}`, ctx.sessionName);
});

registerCmd('block', async (conn, m, args, ctx) => {
  // Check if sender is the bot owner
  if (!ctx.isOwner) return fReply(conn, m, '❌ This command is for the Owner only.', ctx.sessionName);

  // Identify target: Mention, Quoted Sender, or raw number in args
  let target = (m.mentionedJid && m.mentionedJid[0]) || (m.quoted && m.quoted.sender) || args[0];
  
  if (!target) return fReply(conn, m, `Usage: ${ctx.prefix}block @user or ${ctx.prefix}block <number>`, ctx.sessionName);

  // Normalize number if provided as plain text
  if (typeof target === 'string' && !target.includes('@')) {
    target = target.replace(/[^0-9]/g, '') + '@s.whatsapp.net';
  }

  try {
    // Check for various Baileys block methods to prevent crashes
    if (typeof conn.updateBlockStatus === 'function') {
      try { 
        await conn.updateBlockStatus([target], 'block'); 
      } catch { 
        await conn.updateBlockStatus(target, 'block'); 
      }
    } else if (typeof conn.updateBlock === 'function') {
      await conn.updateBlock(target, 'block');
    } else {
      return fReply(conn, m, '❌ Block API not supported by this Baileys version.', ctx.sessionName);
    }

    fReply(conn, m, `✅ Successfully blocked: @${target.split('@')[0]}`, ctx.sessionName);
  } catch (e) {
    console.error('Block error:', e);
    fReply(conn, m, `❌ Failed to block: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('setaway', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  const msg = args.join(' ').trim();
  if (!msg) return fReply(conn, m, `Usage: ${ctx.prefix}setaway <message>\nExample: ${ctx.prefix}setaway I'm busy right now, will reply later!`, ctx.sessionName);
  saveAwaySettings({ enabled: true, message: msg });
  await fReply(conn, m, `🌙 *Away message set!*\n\n"${msg}"\n\nAnyone who DMs you will get this auto-reply.`, ctx.sessionName);
});

registerCmd('deleteaway', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  saveAwaySettings({ enabled: false, message: '' });
  await fReply(conn, m, '✅ Away message removed.', ctx.sessionName);
});

registerCmd('setmsgcode', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  if (!args.length) return fReply(conn, m, `Usage: ${ctx.prefix}setmsgcode 254 234 255`, ctx.sessionName);
  const codes = args.map(c => c.replace(/[^0-9]/g, '')).filter(Boolean);
  saveMsgCodes({ enabled: true, codes });
  await fReply(conn, m, `✅ Message filter ON\nAllowed codes:\n${codes.map(c=>`◈ +${c}`).join('\n')}\n\nAnyone outside these codes gets auto-blocked.`, ctx.sessionName);
});

registerCmd('deletemsgcode', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  saveMsgCodes({ enabled: false, codes: [] });
  await fReply(conn, m, '✅ Message filter OFF. Everyone can message you now.', ctx.sessionName);
});

registerCmd('setdata', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  const provider = args[0]?.toLowerCase();
  if (!provider) return fReply(conn, m, `Usage: ${ctx.prefix}setdata <provider>\nExample: ${ctx.prefix}setdata saf`, ctx.sessionName);
  if (!global._dataPending) global._dataPending = {};
  global._dataPending[ctx.sessionName] = { provider, waiting: true };
  await fReply(conn, m, `📦 *Setting up .${provider}*\n\nNow send your packages & payment info as your next message.\n\n_No need to reply, just type it normally_ ✅`, ctx.sessionName);
});

registerCmd('deletedata', async (conn, m, args, ctx) => {
  if (!ctx.isOwner) return fReply(conn, m, '❌ Owner only.', ctx.sessionName);
  const provider = args[0]?.toLowerCase();
  if (!provider) return fReply(conn, m, `Usage: ${ctx.prefix}deletedata <provider>`, ctx.sessionName);
  const packs = getDataPacks();
  if (!packs[provider]) return fReply(conn, m, `❌ No data pack found for: ${provider}`, ctx.sessionName);
  delete packs[provider];
  delete COMMANDS[provider];
  saveDataPacks(packs);
  await fReply(conn, m, `✅ Deleted .${provider} data pack.`, ctx.sessionName);
});

registerCmd('datamenu', async (conn, m, args, ctx) => {
  const packs = getDataPacks();
  const keys = Object.keys(packs);
  if (!keys.length) return fReply(conn, m, `📦 No data packs set yet.\nOwner can add with ${ctx.prefix}setdata <provider>`, ctx.sessionName);
  const list = keys.map(k => `◈ ${ctx.prefix}${k}`).join('\n');
  await fReply(conn, m, `📦 *Available Data Packages*\n\n${list}\n\n_Type any command to get packages & payment info_`, ctx.sessionName);
});

registerCmd('listonline', async (conn, m, args, ctx) => {
  const { sessionName } = ctx;
  const remoteJid = m.key.remoteJid;
  const isGroup = remoteJid.endsWith('@g.us');
  if (isGroup) {
    try {
      const meta = await conn.groupMetadata(remoteJid);
      const onlineList = [];
      for (const p of meta.participants) {
        try {
          const status = await conn.fetchStatus(p.id);
          if (status?.setAt) onlineList.push(`◈ @${p.id.split('@')[0]}`);
        } catch {}
      }
      if (!onlineList.length) return fReply(conn, m, '📡 No one appears online right now.', sessionName);
      await conn.sendMessage(remoteJid, {
        text: `📡 *Online Members*\n\n${onlineList.join('\n')}`,
        mentions: onlineList.map(l => `${l.replace('◈ @','')}@s.whatsapp.net`)
      }, { quoted: m });
    } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, sessionName); }
  } else {
    try {
      const status = await conn.fetchStatus(remoteJid);
      const num = remoteJid.split('@')[0];
      await fReply(conn, m,
        status
          ? `📡 *${num}*\n\nLast seen: ${status.setAt ? new Date(status.setAt * 1000).toLocaleString() : 'Hidden'}`
          : `📡 *${num}* — Status hidden or unavailable.`,
        sessionName
      );
    } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, sessionName); }
  }
});

const LINK_REGEX = /(https?:\/\/|www\.|chat\.whatsapp\.com\/|t\.me\/)[^\s]*/i;
function containsLink(text) { return LINK_REGEX.test(text || ''); }

async function handleStatus(conn, m, sessionName) {
  const autoView = getSessionSetting(sessionName, 'autoViewStatus', false);
  const autoLike = getSessionSetting(sessionName, 'autoLikeStatus', false);
  if (autoView || autoLike) await conn.readMessages([m.key]);
  if (autoLike) { try { await conn.sendMessage(m.key.remoteJid, { react: { text: '❤️', key: m.key } }); } catch {} }
}

async function handleDelete(conn, update, sessionName) {
  const enabled = getSessionSetting(sessionName, 'antidelete', false);
  if (!enabled) return;
  const keys = update?.keys || [];
  for (const key of keys) {
    const stored = getStoredMsg(sessionName, key.id);
    if (!stored) continue;
    const remoteJid = stored.key.remoteJid;
    const sender = normalizeNumber(stored.key.participant || stored.key.remoteJid);
    const msg = stored.message;
    if (!msg) continue;
    const header = `🔒 *Antidelete — NOVA-XMD*\n👤 @${sender}`;
    try {
      if (msg.conversation || msg.extendedTextMessage) {
        const text = msg.conversation || msg.extendedTextMessage?.text || '';
        await conn.sendMessage(remoteJid, { text: `${header}\n\n${text}`, mentions: [`${sender}@s.whatsapp.net`] });
      } else if (msg.imageMessage) {
        const buf = await downloadMedia(msg.imageMessage, 'image');
        await conn.sendMessage(remoteJid, { image: buf, caption: header, mentions: [`${sender}@s.whatsapp.net`] });
      } else if (msg.videoMessage) {
        const buf = await downloadMedia(msg.videoMessage, 'video');
        await conn.sendMessage(remoteJid, { video: buf, caption: header, mentions: [`${sender}@s.whatsapp.net`] });
      } else if (msg.audioMessage) {
        const buf = await downloadMedia(msg.audioMessage, 'audio');
        await conn.sendMessage(remoteJid, { audio: buf, mimetype: 'audio/mp4' });
      } else if (msg.stickerMessage) {
        const buf = await downloadMedia(msg.stickerMessage, 'sticker');
        await conn.sendMessage(remoteJid, { sticker: buf });
      } else {
        await conn.sendMessage(remoteJid, { text: `${header}\n[Deleted]`, mentions: [`${sender}@s.whatsapp.net`] });
      }
    } catch (e) { process.stdout.write(`[ANTIDELETE ERR] ${e.message}\n`); }
  }
}

async function handleAntilink(conn, m, sessionName, senderJid, botNumber) {
  const mode = getSessionSetting(sessionName, 'antilink', 'off');
  if (mode === 'off') return;
  const text = getMsgText(m);
  if (!containsLink(text)) return;
  const remoteJid = m.key.remoteJid;
  const senderNumber = normalizeNumber(senderJid);
  if (senderNumber === botNumber) return;
  if (await isGroupAdmin(conn, remoteJid, senderJid)) return;
  if (mode === 'del') {
    await conn.sendMessage(remoteJid, { delete: m.key });
  } else if (mode === 'warn') {
    await conn.sendMessage(remoteJid, { delete: m.key });
    const warns = getWarnings();
    const key = `${remoteJid}_${senderNumber}`;
    warns[key] = (warns[key] || 0) + 1;
    saveWarnings(warns);
    const count = warns[key];
    if (count >= 5) {
      await conn.groupParticipantsUpdate(remoteJid, [senderJid], 'remove');
      delete warns[key];
      saveWarnings(warns);
      await conn.sendMessage(remoteJid, { text: `👞 @${senderNumber} kicked after 5 link warnings.`, mentions: [senderJid] });
    } else {
      await conn.sendMessage(remoteJid, { text: `⚠️ @${senderNumber} no links! Warning ${count}/4. On 5th you're out.`, mentions: [senderJid] });
    }
  } else if (mode === 'kick') {
    await conn.sendMessage(remoteJid, { delete: m.key });
    await conn.groupParticipantsUpdate(remoteJid, [senderJid], 'remove');
  }
} // ✅ closing brace added

async function handleAntitag(conn, m, sessionName, senderJid, botNumber) {
  const mode = getSessionSetting(sessionName, 'antitag', 'off');
  if (mode === 'off') return;
  const remoteJid = m.key.remoteJid;
  const senderNumber = normalizeNumber(senderJid);
  if (senderNumber === botNumber) return;
  if (await isGroupAdmin(conn, remoteJid, senderJid)) return;

  // Check if message contains mentions/tags
  const mentioned = m.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
  const hasTag = mentioned.length > 0;
  if (!hasTag) return;

  if (mode === 'del') {
    await conn.sendMessage(remoteJid, { delete: m.key });
  } else if (mode === 'kick') {
    await conn.sendMessage(remoteJid, { delete: m.key });
    await conn.groupParticipantsUpdate(remoteJid, [senderJid], 'remove');
  }
}

async function handleMessage(conn, m, sessionName, ownerNumber) {
  try {
    if (!m?.message) return;
    const remoteJid = m.key.remoteJid;
    if (remoteJid === 'status@broadcast') { await handleStatus(conn, m, sessionName); return; }
    if (m.message.ephemeralMessage) m.message = m.message.ephemeralMessage.message;
    storeMsg(sessionName, m);
    const senderJid = m.key.fromMe ? (conn.user.id) : (m.key.participant || remoteJid);
// Track activity for .listactive
if (!m.key.fromMe && remoteJid !== 'status@broadcast') {
  trackMsgActivity(sessionName, remoteJid, senderJid);
}
    const senderNumber = cleanJidNumber(senderJid);
    const botNumber = cleanJidNumber(conn.user.id);
    if (bannedUsers.has(senderNumber)) return;

    // Passive ARCANE activity bonus — groups only, one reward per 15 min per user
    if (!m.key.fromMe && remoteJid.endsWith('@g.us')) {
      const cooldownKey = `${sessionName}:${senderNumber}`;
      const lastReward = activityCooldowns.get(cooldownKey) || 0;
      if (Date.now() - lastReward > 15 * 60 * 1000) {
        activityCooldowns.set(cooldownKey, Date.now());
        const w = getWallet(sessionName, senderNumber);
        const bonus = Math.floor(Math.random() * 3) + 1; // 1-3 ARCANE
        w.balance += bonus;
        saveWallet(sessionName, senderNumber, w);
        try { await conn.sendMessage(remoteJid, { react: { text: '🪙', key: m.key } }); } catch {}
      }
    }

    // Msg code filter — DMs only
    const msgCodeSettings = getMsgCodes();
    if (msgCodeSettings.enabled && !m.key.fromMe && !remoteJid.endsWith('@g.us')) {
      const allowed = msgCodeSettings.codes.some(code => senderNumber.startsWith(code));
      if (!allowed) {
        try { await conn.updateBlockStatus(senderJid, 'block'); } catch {}
        return;
      }
    }

    // Away message — DMs only
    const awaySettings = getAwaySettings();
    if (awaySettings.enabled && !m.key.fromMe && !remoteJid.endsWith('@g.us')) {
      try { await conn.sendMessage(remoteJid, { text: `🌙 *Away Message*\n\n${awaySettings.message}` }, { quoted: m }); } catch {}
    }

    if (remoteJid.endsWith('@g.us')) await handleAntilink(conn, m, sessionName, senderJid, botNumber);
    if (remoteJid.endsWith('@g.us')) await handleAntitag(conn, m, sessionName, senderJid, botNumber);
    const userSettings = loadUserSettings(sessionName);
    const prefix = userSettings.prefix || settings.DEFAULT_PREFIX;
    const mode = userSettings.mode || 'public';
    const msgContent = getMsgText(m);

    // Bad word scanner
    const badWords = getBadWords();
    if (badWords.length && !m.key.fromMe) {
      const lower = msgContent.toLowerCase();
      const found = badWords.find(w => lower.includes(w));
      if (found) {
        try { await conn.sendMessage(remoteJid, { delete: m.key }); } catch {}
        return;
      }
    }

    if (!msgContent.startsWith(prefix)) {
  // Chatbot runs for EVERYONE — before self mode check
  const chatbotOn = getSessionSetting(sessionName, 'chatbot', false);
  if (chatbotOn && msgContent.trim()) {
    const isGroup = remoteJid.endsWith('@g.us');
    if (isGroup) {
      const gcList = getSessionSetting(sessionName, 'chatbotgcs', []);
      if (!gcList.includes(remoteJid)) return;
    }
    try {
      const data = await httpsGet(`https://apiskeith.top/ai/ilama?q=${encodeURIComponent(msgContent)}`);
      const parsed = JSON.parse(data);
      const reply = parsed?.result || parsed?.response || parsed?.answer || parsed?.message || '';
      if (reply) await conn.sendMessage(remoteJid, { text: reply }, { quoted: m });
    } catch {}
    return;
  }

  if (mode === 'self' && !m.key.fromMe) return;

  // setdata reply capture
  if (global._dataPending?.[sessionName]?.waiting && msgContent.trim()) {
  const pending = global._dataPending[sessionName];
  const providerName = pending.provider;
  const packs = getDataPacks();
  packs[providerName] = msgContent.trim();
  saveDataPacks(packs);
  delete global._dataPending[sessionName];
  COMMANDS[providerName] = async (conn2, m2, args2, ctx2) => {
    const p = getDataPacks();
    const info = p[providerName];
    if (!info) return fReply(conn2, m2, `❌ No data pack for ${providerName}`, ctx2.sessionName);
    await fReply(conn2, m2, info, ctx2.sessionName);
  };
  await fReply(conn, m, `✅ *.${providerName}* is now live!\nUsers can type ${prefix}${providerName} to get your packages.`, ctx.sessionName);
  return;
}
}

    const body = msgContent.slice(prefix.length).trim();
    const [commandRaw, ...args] = body.split(' ');
    const command = commandRaw.toLowerCase();
    const storedOwner = cleanJidNumber(userSettings.ownerNumber || '');
    const isOwner = !!(senderNumber === cleanJidNumber(ownerNumber) || (storedOwner && senderNumber === storedOwner) || senderNumber === botNumber || m.key.fromMe);
    const isUserPremium = isPremium(senderNumber);
    let isAdmin = false;
    if (remoteJid.endsWith('@g.us')) isAdmin = await isGroupAdmin(conn, remoteJid, senderJid);
    if (mode === 'self' && !isOwner) return;
    const ctx = { prefix, sessionName, senderNumber, botNumber, isOwner, isUserPremium, isAdmin, args, command, senderJid };
    if (COMMANDS[command]) {
  const usage = getUsage();
  usage[command] = (usage[command] || 0) + 1;
  saveUsage(usage);

  const _timeout = new Promise((_, reject) =>
    setTimeout(() => reject(new Error('Command timeout')), 130000)
  );
  await Promise.race([COMMANDS[command](conn, m, args, ctx), _timeout])
    .catch(e => fReply(conn, m, `⏱️ _Command timed out or failed: ${e.message}_`, sessionName));
}
  } catch (err) { process.stdout.write(`[NOVA-XMD ERROR] ${err.message}\n`); }
}
registerCmd('movie', async (conn, m, args, ctx) => {
  const query = args.join(' ');
  if (!query) return fReply(conn, m, `Usage: ${ctx.prefix}movie <title>`, ctx.sessionName);
  await fReply(conn, m, `🎬 _Searching for_ *${query}*...`, ctx.sessionName);
  try {
    const data = await httpsGet(`https://www.omdbapi.com/?t=${encodeURIComponent(query)}&apikey=trilogy`);
    const m2 = JSON.parse(data);
    if (m2.Response === 'False') return fReply(conn, m, `❌ Movie not found: ${query}`, ctx.sessionName);
    const ratings = m2.Ratings?.map(r => `◈ ${r.Source}: ${r.Value}`).join('\n') || 'N/A';
    const text =
      `🎬 *${m2.Title}* (${m2.Year})\n\n` +
      `📌 *Genre:* ${m2.Genre}\n` +
      `⏱️ *Runtime:* ${m2.Runtime}\n` +
      `🌍 *Country:* ${m2.Country}\n` +
      `🗣️ *Language:* ${m2.Language}\n` +
      `🎭 *Actors:* ${m2.Actors}\n` +
      `🎬 *Director:* ${m2.Director}\n` +
      `✍️ *Writer:* ${m2.Writer}\n\n` +
      `📖 *Plot:*\n${m2.Plot}\n\n` +
      `⭐ *Ratings:*\n${ratings}\n\n` +
      `🏆 *Awards:* ${m2.Awards}\n` +
      `📦 *Box Office:* ${m2.BoxOffice || 'N/A'}\n\n` +
      `_Powered by LUMINAR Inc 🇰🇪_`;
    if (m2.Poster && m2.Poster !== 'N/A') {
      await conn.sendMessage(m.key.remoteJid, {
        image: { url: m2.Poster },
        caption: text
      }, { quoted: m });
    } else {
      await fReply(conn, m, text, ctx.sessionName);
    }
  } catch (e) { await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName); }
});
registerCmd('ship', async (conn, m, args, ctx) => {
  const input = args.join(' ');
  const parts = input.split('&');
  if (parts.length < 2) return fReply(conn, m, `Usage: ${ctx.prefix}ship <name1> & <name2>`, ctx.sessionName);
  const name1 = parts[0].trim();
  const name2 = parts[1].trim();
  const score = Math.floor(Math.random() * 101);
  const shipName = name1.slice(0, Math.ceil(name1.length / 2)) + name2.slice(Math.floor(name2.length / 2));
  const bar = '❤️'.repeat(Math.floor(score / 10)) + '🖤'.repeat(10 - Math.floor(score / 10));
  const verdict = score >= 80 ? '💍 Soulmates!' : score >= 60 ? '😍 Great match!' : score >= 40 ? '🙂 Could work!' : score >= 20 ? '😬 Unlikely...' : '💔 No chance lol';
  await fReply(conn, m, `💘 *Shipping ${name1} & ${name2}*\n\n🚢 Ship name: *${shipName}*\n${bar}\n❤️ Score: *${score}%*\n${verdict}`, ctx.sessionName);
});

const wordChainGames = {};

registerCmd('wordchain', async (conn, m, args, ctx) => {
  const groupId = m.key.remoteJid;
  if (!groupId.endsWith('@g.us')) return fReply(conn, m, '❌ Word chain is for groups only.', ctx.sessionName);
  if (args[0] === 'stop') {
    delete wordChainGames[groupId];
    return fReply(conn, m, '🛑 Word chain game stopped.', ctx.sessionName);
  }
  if (!wordChainGames[groupId]) {
    const startWord = args[0]?.toLowerCase();
    if (!startWord) return fReply(conn, m, `Usage: ${ctx.prefix}wordchain <word>\nUse *${ctx.prefix}wordchain stop* to end.`, ctx.sessionName);
    wordChainGames[groupId] = { lastWord: startWord, usedWords: [startWord], lastPlayer: m.sender };
    return fReply(conn, m, `🔤 *Word Chain started!*\n\nFirst word: *${startWord}*\nNext word must start with: *${startWord.slice(-1).toUpperCase()}*`, ctx.sessionName);
  }
  const game = wordChainGames[groupId];
  const word = args[0]?.toLowerCase();
  if (!word) return;
  if (m.sender === game.lastPlayer) return fReply(conn, m, '❌ You can\'t play twice in a row!', ctx.sessionName);
  if (word[0] !== game.lastWord.slice(-1)) return fReply(conn, m, `❌ Word must start with *${game.lastWord.slice(-1).toUpperCase()}*!`, ctx.sessionName);
  if (game.usedWords.includes(word)) return fReply(conn, m, `❌ *${word}* was already used!`, ctx.sessionName);
  game.usedWords.push(word);
  game.lastWord = word;
  game.lastPlayer = m.sender;
  await fReply(conn, m, `✅ *${word}* — Next letter: *${word.slice(-1).toUpperCase()}*\n🔢 Chain: ${game.usedWords.length} words`, ctx.sessionName);
});

registerCmd('qr', async (conn, m, args, ctx) => {
  const text = args.join(' ');
  if (!text) return fReply(conn, m, `Usage: ${ctx.prefix}qr <text or url>`, ctx.sessionName);
  try {
    const url = `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(text)}`;
    await conn.sendMessage(m.key.remoteJid, {
      image: { url },
      caption: `🔳 *QR Code*\n\n${text}`
    }, { quoted: m });
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('crypto', async (conn, m, args, ctx) => {
  const coin = args[0]?.toLowerCase() || 'bitcoin';
  try {
    const res = await axios.get('https://api.coingecko.com/api/v3/simple/price', {
      params: { ids: coin, vs_currencies: 'usd', include_24hr_change: true }
    });
    const data = res.data[coin];
    if (!data) return fReply(conn, m, `❌ Coin *${coin}* not found. Try: bitcoin, ethereum, solana`, ctx.sessionName);
    const change = data.usd_24h_change?.toFixed(2);
    const arrow = change >= 0 ? '📈' : '📉';
    await fReply(conn, m, `💰 *${coin.toUpperCase()}*\n\n💵 Price: $${data.usd.toLocaleString()}\n${arrow} 24h: ${change}%`, ctx.sessionName);
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('shortenurl', async (conn, m, args, ctx) => {
  const url = args[0];
  if (!url) return fReply(conn, m, `Usage: ${ctx.prefix}shortenurl <url>`, ctx.sessionName);
  try {
    const res = await axios.get(`https://tinyurl.com/api-create.php?url=${encodeURIComponent(url)}`);
    await fReply(conn, m, `🔗 *Shortened URL*\n\n${res.data}`, ctx.sessionName);
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('slots', async (conn, m, args, ctx) => {
  const { sessionName, senderNumber, prefix } = ctx;
  const bet = parseInt(args[0]);

  if (!bet || bet <= 0) {
    return fReply(conn, m, `Usage: ${prefix}slots <amount>\nExample: ${prefix}slots 20`, sessionName);
  }

  const w = getWallet(sessionName, senderNumber);
  if (bet > w.balance) {
    return fReply(conn, m, `❌ Insufficient balance.\n🪙 You have *${w.balance} ARCANE*.`, sessionName);
  }

  let pool = ['🏀','🏀','🏀','🏈','🏈','🏈','⚽','⚽','⚽','🪙'];
  if (w.luckSpinsLeft > 0) {
    pool = ['🏀','🏈','⚽','🪙','🪙'];
    w.luckSpinsLeft -= 1;
  }
  const spin = () => pool[Math.floor(Math.random() * pool.length)];

  w.balance -= bet;
  saveWallet(sessionName, senderNumber, w);

  const frame = (a, b, c) =>
    `▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓\n` +
    `⟢ 🎰 *SPORTSBET* ⟣\n` +
    `▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓\n\n` +
    `[ ${a} | ${b} | ${c} ]\n\n` +
    `➤ 💰 *BET* :: ${bet} ARCANE`;

  const sent = await conn.sendMessage(m.key.remoteJid, { text: frame('🌀','🌀','🌀') }, { quoted: m });
  const delay = (ms) => new Promise(r => setTimeout(r, ms));

  for (let i = 0; i < 3; i++) {
    await delay(450);
    await conn.sendMessage(m.key.remoteJid, { text: frame(spin(), spin(), spin()), edit: sent.key });
  }

  await delay(450);
  const s1 = spin(), s2 = spin(), s3 = spin();

  let winnings = 0;
  let resultLine;

  if (s1 === s2 && s2 === s3 && s1 === '🪙') {
    winnings = bet * 10;
    resultLine = `🏆 *JACKPOT!!* Triple coins! +${winnings} ARCANE`;
  } else if (s1 === s2 && s2 === s3) {
    winnings = bet * 4;
    resultLine = `🎉 *TRIPLE MATCH!* +${winnings} ARCANE`;
  } else if (s1 === s2 || s2 === s3 || s1 === s3) {
    winnings = bet;
    resultLine = `🙂 *Two matched.* Bet refunded (+${winnings} ARCANE)`;
  } else {
    winnings = 0;
    resultLine = `😔 *No match.* You lost ${bet} ARCANE`;
  }

  if (winnings === 0 && w.insuranceTokens > 0) {
    const refund = Math.floor(bet * 0.5);
    winnings += refund;
    w.insuranceTokens -= 1;
    resultLine += `\n🛡️ Insurance used — refunded ${refund} ARCANE`;
  }

  const fresh = getWallet(sessionName, senderNumber);
  fresh.balance += winnings;
  fresh.insuranceTokens = w.insuranceTokens;
  fresh.luckSpinsLeft = w.luckSpinsLeft;
  saveWallet(sessionName, senderNumber, fresh);

  const finalText =
    `▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓\n` +
    `⟢ 🎰 *SPORTSBET* ⟣\n` +
    `▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓\n\n` +
    `[ ${s1} | ${s2} | ${s3} ]\n\n` +
    `${resultLine}\n` +
    `➤ 🪙 *BALANCE* :: ${fresh.balance} ARCANE`;

  await conn.sendMessage(m.key.remoteJid, { text: finalText, edit: sent.key });
});

registerCmd('voicenote', async (conn, m, args, ctx) => {
  const text = args.join(' ');
  if (!text) return fReply(conn, m, `Usage: ${ctx.prefix}voicenote <text>`, ctx.sessionName);
  try {
    const url = `https://text-to-speech.pollinations.ai/${encodeURIComponent(text)}`;
    await conn.sendMessage(m.key.remoteJid, {
      audio: { url },
      mimetype: 'audio/mpeg',
      ptt: true
    }, { quoted: m });
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('randomuser', async (conn, m, args, ctx) => {
  try {
    const res = await axios.get('https://randomuser.me/api/');
    const u = res.data.results[0];
    const name = `${u.name.first} ${u.name.last}`;
    const age = u.dob.age;
    const location = `${u.location.city}, ${u.location.country}`;
    const email = u.email;
    const pic = u.picture.large;
    await conn.sendMessage(m.key.remoteJid, {
      image: { url: pic },
      caption: `👤 *${name}*\n🎂 Age: ${age}\n📍 ${location}\n📧 ${email}`
    }, { quoted: m });
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('mock', async (conn, m, args, ctx) => {
  const text = args.join(' ') || m.quoted?.body;
  if (!text) return fReply(conn, m, `Usage: ${ctx.prefix}mock <text>`, ctx.sessionName);
  const mocked = text.split('').map((c, i) => i % 2 === 0 ? c.toLowerCase() : c.toUpperCase()).join('');
  await fReply(conn, m, mocked, ctx.sessionName);
});

registerCmd('reverse', async (conn, m, args, ctx) => {
  const text = args.join(' ') || m.quoted?.body;
  if (!text) return fReply(conn, m, `Usage: ${ctx.prefix}reverse <text>`, ctx.sessionName);
  await fReply(conn, m, text.split('').reverse().join(''), ctx.sessionName);
});

registerCmd('aesthetic', async (conn, m, args, ctx) => {
  const text = args.join(' ') || m.quoted?.body;
  if (!text) return fReply(conn, m, `Usage: ${ctx.prefix}aesthetic <text>`, ctx.sessionName);
  const aesthetic = text.split('').map(c => {
    const code = c.charCodeAt(0);
    if (code >= 33 && code <= 126) return String.fromCharCode(code + 65248);
    return c === ' ' ? '　' : c;
  }).join('');
  await fReply(conn, m, aesthetic, ctx.sessionName);
});

registerCmd('binary', async (conn, m, args, ctx) => {
  const text = args.join(' ') || m.quoted?.body;
  if (!text) return fReply(conn, m, `Usage: ${ctx.prefix}binary <text>`, ctx.sessionName);
  const binary = text.split('').map(c => c.charCodeAt(0).toString(2).padStart(8, '0')).join(' ');
  await fReply(conn, m, `01 *Binary*\n\n${binary}`, ctx.sessionName);
});

const afkUsers = {};

registerCmd('afk', async (conn, m, args, ctx) => {
  const reason = args.join(' ') || 'No reason given';
  afkUsers[m.sender] = { reason, since: Date.now() };
  await fReply(conn, m, `🌙 *AFK mode on*\n\n📝 Reason: ${reason}`, ctx.sessionName);
});

// ─── IMAGE FUN ───────────────────────────────────────────────────────────────

registerCmd('wanted', async (conn, m, args, ctx) => {
  try {
    let imgUrl;
    if (m.quoted) {
      const msg = m.quoted.msg || m.quoted;
      const stream = await downloadContentFromMessage(msg, 'image');
      const chunks = [];
      for await (const chunk of stream) chunks.push(chunk);
      const buffer = Buffer.concat(chunks);
      imgUrl = `data:image/jpeg;base64,${buffer.toString('base64')}`;
    } else {
      const pp = await conn.profilePictureUrl(m.sender, 'image').catch(() => null);
      if (!pp) return fReply(conn, m, '❌ No profile picture found. Reply to an image instead.', ctx.sessionName);
      imgUrl = pp;
    }
    const url = `https://api.memegen.link/images/wanted/${encodeURIComponent(imgUrl)}/.png`;
    await conn.sendMessage(m.key.remoteJid, { image: { url }, caption: '🤠 *WANTED*' }, { quoted: m });
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('colorize', async (conn, m, args, ctx) => {
  try {
    if (!m.quoted) return fReply(conn, m, '❌ Reply to a black & white image.', ctx.sessionName);
    const msg = m.quoted.msg || m.quoted;
    const stream = await downloadContentFromMessage(msg, 'image');
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    const buffer = Buffer.concat(chunks);
    const base64 = buffer.toString('base64');
    const res = await axios.post('https://omegatech-api.dixonomega.tech/api/ai/colorize', {
      image: base64
    });
    if (!res.data.success) throw new Error('Colorize failed');
    await conn.sendMessage(m.key.remoteJid, {
      image: { url: res.data.outputUrl },
      caption: '🎨 *Colorized!*'
    }, { quoted: m });
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

// ─── GEOGRAPHY & CULTURE ─────────────────────────────────────────────────────

registerCmd('flag', async (conn, m, args, ctx) => {
  const country = args.join(' ');
  if (!country) return fReply(conn, m, `Usage: ${ctx.prefix}flag <country>`, ctx.sessionName);
  try {
    const res = await axios.get(`https://restcountries.com/v3.1/name/${encodeURIComponent(country)}`);
    const c = res.data[0];
    await conn.sendMessage(m.key.remoteJid, {
      image: { url: c.flags.png },
      caption: `🏳️ *${c.name.common}*\n🌍 Region: ${c.region}\n🗣️ Languages: ${Object.values(c.languages || {}).join(', ')}`
    }, { quoted: m });
  } catch (e) {
    await fReply(conn, m, `❌ Country not found.`, ctx.sessionName);
  }
});

registerCmd('capital', async (conn, m, args, ctx) => {
  const country = args.join(' ');
  if (!country) return fReply(conn, m, `Usage: ${ctx.prefix}capital <country>`, ctx.sessionName);
  try {
    const res = await axios.get(`https://restcountries.com/v3.1/name/${encodeURIComponent(country)}`);
    const c = res.data[0];
    await fReply(conn, m, `🏛️ *${c.name.common}*\n📍 Capital: *${c.capital?.[0] || 'N/A'}*\n👥 Population: ${c.population?.toLocaleString()}`, ctx.sessionName);
  } catch (e) {
    await fReply(conn, m, `❌ Country not found.`, ctx.sessionName);
  }
});

registerCmd('timezone', async (conn, m, args, ctx) => {
  const city = args.join(' ');
  if (!city) return fReply(conn, m, `Usage: ${ctx.prefix}timezone <city>`, ctx.sessionName);
  try {
    const geoRes = await axios.get(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1`);
    const loc = geoRes.data.results?.[0];
    if (!loc) throw new Error('City not found');
    const time = new Date().toLocaleString('en-US', { timeZone: loc.timezone });
    await fReply(conn, m, `🕐 *${loc.name}, ${loc.country}*\n\n🌍 Timezone: ${loc.timezone}\n🕒 Current time: ${time}`, ctx.sessionName);
  } catch (e) {
    await fReply(conn, m, `❌ City not found.`, ctx.sessionName);
  }
});

registerCmd('langdetect', async (conn, m, args, ctx) => {
  const text = args.join(' ') || m.quoted?.body;
  if (!text) return fReply(conn, m, `Usage: ${ctx.prefix}langdetect <text>`, ctx.sessionName);
  try {
    const res = await axios.get(`https://text.pollinations.ai/${encodeURIComponent(`Detect the language of this text and respond with ONLY the language name, nothing else: "${text}"`)}`);
    await fReply(conn, m, `🌐 *Language Detected:* ${res.data.trim()}`, ctx.sessionName);
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

// ─── MUSIC FUN ───────────────────────────────────────────────────────────────

registerCmd('chord', async (conn, m, args, ctx) => {
  const input = args.join(' ');
  if (!input) return fReply(conn, m, `Usage: ${ctx.prefix}chord <key> e.g. C major`, ctx.sessionName);
  try {
    const res = await axios.get(`https://text.pollinations.ai/${encodeURIComponent(`You are a music theory expert. List the guitar chords for the key of "${input}". Include the chord name and finger positions. Keep it concise.`)}`);
    await fReply(conn, m, `🎸 *Chords for ${input}*\n\n${res.data.trim()}`, ctx.sessionName);
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('bpm', async (conn, m, args, ctx) => {
  const genre = args.join(' ') || 'random';
  const bpmRanges = {
    hiphop: [80, 100], trap: [130, 160], afrobeats: [100, 115],
    house: [120, 130], techno: [130, 150], dnb: [160, 180],
    pop: [100, 130], rnb: [60, 90], reggae: [60, 90], random: [60, 180]
  };
  const key = Object.keys(bpmRanges).find(k => genre.toLowerCase().includes(k)) || 'random';
  const [min, max] = bpmRanges[key];
  const bpm = Math.floor(Math.random() * (max - min + 1)) + min;
  const keys = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const scales = ['Major', 'Minor', 'Dorian', 'Phrygian'];
  const suggestedKey = `${keys[Math.floor(Math.random() * keys.length)]} ${scales[Math.floor(Math.random() * scales.length)]}`;
  await fReply(conn, m, `🎵 *Beat Suggestion*\n\n🎚️ Genre: ${key.toUpperCase()}\n⏱️ BPM: *${bpm}*\n🎹 Key: *${suggestedKey}*`, ctx.sessionName);
});

registerCmd('genre', async (conn, m, args, ctx) => {
  const mood = args.join(' ');
  if (!mood) return fReply(conn, m, `Usage: ${ctx.prefix}genre <your mood or vibe>`, ctx.sessionName);
  try {
    const res = await axios.get(`https://text.pollinations.ai/${encodeURIComponent(`Based on this mood or vibe: "${mood}", suggest 3 music genres that fit perfectly. For each genre give a one-line explanation why it fits. Keep it short and fun.`)}`);
    await fReply(conn, m, `🎧 *Genre Suggestions for "${mood}"*\n\n${res.data.trim()}`, ctx.sessionName);
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

// ─── WEIRD & NICHE ───────────────────────────────────────────────────────────

registerCmd('conspiracy', async (conn, m, args, ctx) => {
  try {
    const res = await axios.get(`https://text.pollinations.ai/${encodeURIComponent('Generate a completely fictional and obviously fake funny conspiracy theory. Make it absurd and humorous. Keep it under 4 sentences.')}`);
    await fReply(conn, m, `👁️ *Random Conspiracy Theory*\n\n${res.data.trim()}\n\n_⚠️ This is 100% fictional and for laughs only_`, ctx.sessionName);
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('villain', async (conn, m, args, ctx) => {
  const name = args.join(' ') || m.pushName || 'Unknown';
  try {
    const res = await axios.get(`https://text.pollinations.ai/${encodeURIComponent(`Generate a supervillain name and short backstory for someone named "${name}". Make it dramatic and fun. Include: villain name, superpower, weakness, and catchphrase. Keep it short.`)}`);
    await fReply(conn, m, `🦹 *Villain Profile: ${name}*\n\n${res.data.trim()}`, ctx.sessionName);
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('roastme', async (conn, m, args, ctx) => {
  const name = args.join(' ') || m.pushName || 'this person';
  try {
    const res = await axios.get(`https://text.pollinations.ai/${encodeURIComponent(`Roast someone named "${name}" in a funny, savage but not offensive way. Keep it to 3-4 sentences. Make it witty.`)}`);
    await fReply(conn, m, `🔥 *Roast for ${name}*\n\n${res.data.trim()}`, ctx.sessionName);
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('alibi', async (conn, m, args, ctx) => {
  const situation = args.join(' ');
  if (!situation) return fReply(conn, m, `Usage: ${ctx.prefix}alibi <situation>`, ctx.sessionName);
  try {
    const res = await axios.get(`https://text.pollinations.ai/${encodeURIComponent(`Generate a funny, creative fake alibi for this situation: "${situation}". Make it absurd but oddly convincing. Keep it under 4 sentences. This is purely for entertainment.`)}`);
    await fReply(conn, m, `🕵️ *Your Alibi*\n\n${res.data.trim()}\n\n_😂 For entertainment purposes only_`, ctx.sessionName);
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('compatible', async (conn, m, args, ctx) => {
  const type = args[0]?.toLowerCase();
  if (!type || !['boy', 'girl'].includes(type)) return fReply(conn, m, `Usage: ${ctx.prefix}compatible boy OR ${ctx.prefix}compatible girl`, ctx.sessionName);
  if (!m.key.remoteJid.endsWith('@g.us')) return fReply(conn, m, '❌ This command works in groups only.', ctx.sessionName);
  try {
    const meta = await conn.groupMetadata(m.key.remoteJid);
    const members = meta.participants.map(p => p.id).filter(id => id !== m.sender);
    if (!members.length) return fReply(conn, m, '❌ Not enough members in this group.', ctx.sessionName);

    const names = members.map(id => id.split('@')[0]);
    const res = await axios.get(`https://text.pollinations.ai/${encodeURIComponent(
      `From this list of WhatsApp usernames/numbers: ${names.join(', ')}, pick ONE that sounds most like a ${type === 'boy' ? 'male' : 'female'} name. Reply with ONLY that username, nothing else.`
    )}`);
    const picked = res.data.trim().split('\n')[0];
    const score = Math.floor(Math.random() * 31) + 70;
    const sweet = await axios.get(`https://text.pollinations.ai/${encodeURIComponent(
      `Write a short, sweet and funny 1-sentence romantic message wishing ${m.pushName || 'them'} and ${picked} a happy relationship. Make it cute and playful.`
    )}`);
    await fReply(conn, m, `💘 *Compatibility Match*\n\n👤 Your match: *${picked}*\n❤️ Compatibility: *${score}%*\n\n${sweet.data.trim()} 💑`, ctx.sessionName);
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('cheating', async (conn, m, args, ctx) => {
  const suspect = args.join(' ');
  if (!suspect) return fReply(conn, m, `Usage: ${ctx.prefix}cheating <name>`, ctx.sessionName);
  if (!m.key.remoteJid.endsWith('@g.us')) return fReply(conn, m, '❌ This command works in groups only.', ctx.sessionName);
  try {
    const meta = await conn.groupMetadata(m.key.remoteJid);
    const members = meta.participants.map(p => p.id).filter(id => id !== m.sender);
    const names = members.map(id => id.split('@')[0]);
    const res = await axios.get(`https://text.pollinations.ai/${encodeURIComponent(
      `From this list of WhatsApp usernames/numbers: ${names.join(', ')}, pick ONE that sounds most like the opposite gender of "${suspect}". Reply with ONLY that username, nothing else.`
    )}`);
    const caught = res.data.trim().split('\n')[0];
    const percent = Math.floor(Math.random() * 21) + 80;
    await fReply(conn, m, `💔 *Cheating Detection Results*\n\n🔍 Suspect: *${suspect}*\n😱 Caught with: *${caught}*\n📊 Confidence: *${percent}%*\n\n${suspect} is ${percent}% cheating with ${caught} 💔😒😱`, ctx.sessionName);
  } catch (e) {
    await fReply(conn, m, `❌ Failed: ${e.message}`, ctx.sessionName);
  }
});

registerCmd('antitag', async (conn, m, args, ctx) => {
  if (!m.key.remoteJid.endsWith('@g.us')) return fReply(conn, m, '❌ This command is for groups only.', ctx.sessionName);
  if (!await isGroupAdmin(conn, m.key.remoteJid, ctx.senderJid)) return fReply(conn, m, '❌ Admins only.', ctx.sessionName);
  const o = args[0]?.toLowerCase();
  if (!['del', 'kick'].includes(o)) return fReply(conn, m, `Usage: ${ctx.prefix}antitag del/kick\n\n_del: deletes tag messages\nkick: deletes + kicks the sender_`, ctx.sessionName);
  setSessionSetting(ctx.sessionName, 'antitag', o);
  await fReply(conn, m, `🛡️ *Antitag enabled*\nMode: *${o.toUpperCase()}*\n\n${o === 'del' ? '🗑️ Tag messages will be deleted.' : '👞 Tag messages will be deleted and sender kicked.'}`, ctx.sessionName);
});

registerCmd('antitagoff', async (conn, m, args, ctx) => {
  if (!m.key.remoteJid.endsWith('@g.us')) return fReply(conn, m, '❌ This command is for groups only.', ctx.sessionName);
  if (!await isGroupAdmin(conn, m.key.remoteJid, ctx.senderJid)) return fReply(conn, m, '❌ Admins only.', ctx.sessionName);
  setSessionSetting(ctx.sessionName, 'antitag', 'off');
  await fReply(conn, m, '✅ Antitag has been turned off.', ctx.sessionName);
});


registerCmd('add', async (conn, m, args, ctx) => {
  const react = (emoji) => conn.sendMessage(m.key.remoteJid, { react: { text: emoji, key: m.key } });
  if (!ctx.isOwner&&!ctx.isAdmin) return react('❌');
  if (!m.key.remoteJid.endsWith('@g.us')) return react('❌');

  const raw = args.join('').replace(/\s+/g,'');
  const numbers = raw.split(',').map(n=>n.replace(/[^0-9]/g,'')).filter(Boolean).slice(0,5);
  if (!numbers.length) return react('❌');

  const jids = numbers.map(n=>`${n}@s.whatsapp.net`);
  try {
    const result = await conn.groupParticipantsUpdate(m.key.remoteJid, jids, 'add');
    const ok = Array.isArray(result) && result.every(r => r.status === '200' || r.status === 200);
    await react(ok ? '✅' : '❌');
  } catch (e) {
    await react('❌');
  }
});

registerCmd('getjid', async (conn, m, args, ctx) => {
  const q = args.join('');
  if (!q) return fReply(conn, m, `Usage: ${ctx.prefix}getjid 254712345678`, ctx.sessionName);

  const number = q.replace(/[^0-9]/g, '');
  if (!number) return fReply(conn, m, 'Give me a valid number, fam.', ctx.sessionName);

  const jid = number + '@s.whatsapp.net';
  const [result] = await conn.onWhatsApp(jid);

  if (!result || !result.exists) {
    return fReply(conn, m, `❌ ${number} is not registered on WhatsApp.`, ctx.sessionName);
  }
  await fReply(conn, m, `✅ JID for ${number}:\n${result.jid}`, ctx.sessionName);
});

registerCmd('hireme', async (conn, m, args, ctx) => {
  const { sessionName } = ctx;
  const us = loadUserSettings(sessionName);
  const hireImg = us.hireImage || settings.HIRE_IMAGE;

  if (!hireImg) {
    return fReply(conn, m, '❌ No hireme image set. Set settings.HIRE_IMAGE in case.js first.', sessionName);
  }

  const caption =
    `▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓\n` +
    `⟢ 💼 *HIRE ME* ⟣\n` +
    `▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓\n\n` +
    `➤ 👤 *NAME*    :: Aurora\n` +
    `➤ 🏢 *STUDIO*  :: LUMINAR Inc 🇰🇪\n` +
    `➤ 💻 *ROLE*    :: Freelance Developer\n\n` +
    `🧠 *STACK*\n` +
    `➤ React\n` +
    `➤ Vite\n` +
    `➤ Supabase\n` +
    `➤ Node.js\n` +
    `➤ Agentic / AI-assisted (vibe coding)\n\n` +
    `🛠️ *RECENT WORK*\n` +
    `➤ NOVA-XMD — WhatsApp bot (Baileys)\n` +
    `➤ NorthStream — IPTV streaming app\n` +
    `➤ DryRun Exchange — paper trading sim\n\n` +
    `📩 *CONTACT*   :: your-email-or-link-here\n` +
    `🔗 *GITHUB*    :: your-github-link-here\n\n` +
    `_Powered by LUMINAR Inc 🇰🇪_`;

  await conn.sendMessage(m.key.remoteJid, { image: { url: hireImg }, caption }, { quoted: m });
});

registerCmd('changelog', async (conn, m, args, ctx) => {
  const { sessionName } = ctx;
  const cl = settings.CHANGELOG;
  if (!cl) return fReply(conn, m, '❌ No changelog set.', sessionName);

  const usage = getUsage();
  const [topCmd] = Object.entries(usage).sort((a, b) => b[1] - a[1])[0] || ['n/a', 0];

  const text =
    `▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓\n` +
    `⟢ 📜 *CHANGELOG* ⟣\n` +
    `▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓\n\n` +
    `➤ 🔖 *VERSION*      :: ${cl.version}\n` +
    `➤ 🔥 *WHAT'S HOT*   :: ${cl.whatsHot}\n` +
    `➤ ⭐ *MOST USED*    :: .${topCmd}\n\n` +
    `🆕 *RECENTLY ADDED*\n` +
    cl.recentlyAdded.map(c => `➤ .${c}`).join('\n') +
    `\n\n_Powered by LUMINAR Inc 🇰🇪_`;

  await fReply(conn, m, text, sessionName);
});

registerCmd('balance', async (conn, m, args, ctx) => {
  const w = getWallet(ctx.sessionName, ctx.senderNumber);
  await fReply(conn, m, `🪙 *ARCANE WALLET*\n\n➤ Balance :: *${w.balance} ARCANE*`, ctx.sessionName);
});

registerCmd('setpin', async (conn, m, args, ctx) => {
  const { sessionName, senderNumber, prefix } = ctx;
  const pin = args[0];
  if (!pin || !/^\d{4}$/.test(pin)) {
    return fReply(conn, m, `Usage: ${prefix}setpin <4-digit-pin>\nExample: ${prefix}setpin 1234`, sessionName);
  }
  const w = getWallet(sessionName, senderNumber);
  if (w.pin) return fReply(conn, m, `❌ PIN already set. Can't be changed for now.`, sessionName);
  w.pin = hashPin(pin);
  saveWallet(sessionName, senderNumber, w);
  await fReply(conn, m, `✅ PIN set. Keep it secret — you'll need it for *.send*.`, sessionName);
});

registerCmd('wallet', async (conn, m, args, ctx) => {
  const { sessionName, senderNumber } = ctx;
  const w = getWallet(sessionName, senderNumber);
  const name = m.pushName || 'Unknown';
  const pinDisplay = w.pin ? '🔒 ••••' : '⚠️ Not set';
  const border = w.theme === 'gold' ? '🟨' : w.theme === 'neon' ? '🟪' : '▓';
  const nameLine = w.title ? `${w.title} ${name}` : name;

  const text =
    `${border.repeat(22)}\n` +
    `⟢ 🪙 *ARCANE WALLET* ⟣\n` +
    `${border.repeat(22)}\n\n` +
    `➤ 👤 *NAME*    :: ${nameLine}\n` +
    `➤ 🔐 *PIN*     :: ${pinDisplay}\n` +
    `➤ 🪙 *BALANCE* :: ${w.balance} ARCANE\n\n` +
    `_Powered by LUMINAR Inc 🇰🇪_`;

  await fReply(conn, m, text, sessionName);
});

registerCmd('daily', async (conn, m, args, ctx) => {
  const { sessionName, senderNumber } = ctx;
  const w = getWallet(sessionName, senderNumber);
  const now = Date.now();
  const cooldown = 24 * 60 * 60 * 1000;
  const streakWindow = 48 * 60 * 60 * 1000; // must claim within 48h to keep streak alive

  if (now - w.lastDaily < cooldown) {
    const remaining = cooldown - (now - w.lastDaily);
    const hrs = Math.floor(remaining / 3600000);
    const mins = Math.floor((remaining % 3600000) / 60000);
    return fReply(conn, m, `⏳ Already claimed today.\nCome back in *${hrs}h ${mins}m*.`, sessionName);
  }

  if (now - w.lastDaily > streakWindow) w.streak = 0; // missed a day, streak resets
  w.streak += 1;

  const streakBonus = Math.min(w.streak * 2, 20); // caps at +20
  let milestoneBonus = 0;
  let milestoneMsg = '';
  if (w.streak % 7 === 0) {
    milestoneBonus = 50;
    milestoneMsg = `\n🏆 *7-Day Streak Milestone!* +${milestoneBonus} ARCANE`;
  }
  const total = 10 + w.dailyBoost + streakBonus + milestoneBonus;

  w.balance += total;
  w.lastDaily = now;
  saveWallet(sessionName, senderNumber, w);

  await fReply(conn, m,
    `🪙 *DAILY CLAIMED*\n\n➤ Base :: 10 ARCANE\n➤ Streak (Day ${w.streak}) :: +${streakBonus}\n➤ Daily Boost :: +${w.dailyBoost}${milestoneMsg}\n➤ Total :: +${total} ARCANE\n➤ New balance :: ${w.balance} ARCANE`,
    sessionName);
});

registerCmd('tasks', async (conn, m, args, ctx) => {
  const text =
    `▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓\n` +
    `⟢ 📋 *EARN ARCANE* ⟣\n` +
    `▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓\n\n` +
    `🟢 *LOW*\n` +
    `➤ Claim .daily — 10+ ARCANE (streak grows it)\n` +
    `➤ Chat in a group — 1-3 ARCANE passive (15min cooldown)\n` +
    `➤ Win .rps — 5 ARCANE\n\n` +
    `🟡 *MID*\n` +
    `➤ Win .trivia (.answer) — 8 ARCANE\n` +
    `➤ Two-match on .slots — refund\n` +
    `➤ Win .coinflip — 1x bet\n\n` +
    `🔴 *HIGH*\n` +
    `➤ Triple match on .slots — 4x bet\n` +
    `➤ Jackpot (🪙🪙🪙) on .slots — 10x bet\n` +
    `➤ Win .dice (exact number) — 5x bet\n` +
    `➤ Win .blackjack — up to 1.5x profit\n\n` +
    `_Powered by LUMINAR Inc 🇰🇪_`;

  await fReply(conn, m, text, ctx.sessionName);
});

registerCmd('send', async (conn, m, args, ctx) => {
  const { sessionName, senderNumber, prefix } = ctx;

  if (args.length < 3) {
    return fReply(conn, m, `Usage: ${prefix}send <number> <amount> <pin>\nExample: ${prefix}send 254712345678 20 1234`, sessionName);
  }

  const targetNumber = args[0].replace(/[^0-9]/g, '');
  const amount = parseInt(args[1]);
  const pin = args[2];

  if (!targetNumber) return fReply(conn, m, `❌ Invalid number.`, sessionName);
  if (targetNumber === senderNumber) return fReply(conn, m, `❌ Can't send to yourself.`, sessionName);
  if (!amount || amount <= 0) return fReply(conn, m, `❌ Invalid amount.`, sessionName);

  const sender = getWallet(sessionName, senderNumber);
  if (sender.loanAmount > 0) return fReply(conn, m, `❌ You have an outstanding loan of ${sender.loanAmount} ARCANE. Repay it with ${prefix}repay before sending coins.`, sessionName);
  if (!sender.pin) return fReply(conn, m, `❌ Set a PIN first with ${prefix}setpin <pin>.`, sessionName);
  if (sender.pin !== hashPin(pin)) return fReply(conn, m, `❌ Wrong PIN.`, sessionName);
  if (sender.balance < amount) return fReply(conn, m, `❌ Insufficient balance. You have ${sender.balance} ARCANE.`, sessionName);

  const targetJid = `${targetNumber}@s.whatsapp.net`;
  const [check] = await conn.onWhatsApp(targetJid);
  if (!check || !check.exists) return fReply(conn, m, `❌ ${targetNumber} is not on WhatsApp.`, sessionName);

  const resolvedTarget = cleanJidNumber(check.jid); // use the canonical jid, not the raw typed digits — avoids @lid mismatches

  sender.balance -= amount;
  saveWallet(sessionName, senderNumber, sender);

  const receiver = getWallet(sessionName, resolvedTarget);
  receiver.balance += amount;
  saveWallet(sessionName, resolvedTarget, receiver);

  await fReply(conn, m, `✅ *SENT*\n\n➤ ${amount} ARCANE → ${targetNumber}\n➤ Your balance :: ${sender.balance} ARCANE`, sessionName);
});

registerCmd('shop', async (conn, m, args, ctx) => {
  const { prefix, sessionName } = ctx;
  let text =
    `▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓\n` +
    `⟢ 🛒 *ARCANE SHOP* ⟣\n` +
    `▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓\n\n` +
    `🎨 *COSMETIC*\n`;

  SHOP_ITEMS.filter(i => i.type === 'title' || i.type === 'theme').forEach(i => {
    text += `➤ ${i.name} — ${i.price} ARCANE\n   id: \`${i.id}\`\n`;
  });

  text += `\n⚡ *PERKS*\n`;
  SHOP_ITEMS.filter(i => ['dailyBoost','insurance','luck'].includes(i.type)).forEach(i => {
    text += `➤ ${i.name} — ${i.price} ARCANE\n   id: \`${i.id}\`\n`;
  });

  text += `\nBuy with: ${prefix}buy <id>\n_Powered by LUMINAR Inc 🇰🇪_`;
  await fReply(conn, m, text, sessionName);
});

registerCmd('buy', async (conn, m, args, ctx) => {
  const { sessionName, senderNumber, prefix } = ctx;
  const itemId = args[0];
  const item = SHOP_ITEMS.find(i => i.id === itemId);

  if (!item) return fReply(conn, m, `❌ Unknown item. Check ${prefix}shop for valid ids.`, sessionName);

  const w = getWallet(sessionName, senderNumber);
  if (w.balance < item.price) return fReply(conn, m, `❌ Not enough ARCANE. You have ${w.balance}, need ${item.price}.`, sessionName);

  w.balance -= item.price;

  switch (item.type) {
    case 'title': w.title = item.value; break;
    case 'theme': w.theme = item.value; break;
    case 'dailyBoost': w.dailyBoost += item.value; break;
    case 'insurance': w.insuranceTokens += item.value; break;
    case 'luck': w.luckSpinsLeft += item.value; break;
  }

  saveWallet(sessionName, senderNumber, w);
  await fReply(conn, m, `✅ *PURCHASED*\n\n➤ ${item.name}\n➤ Balance :: ${w.balance} ARCANE`, sessionName);
});

registerCmd('leaderboard', async (conn, m, args, ctx) => {
  const { sessionName } = ctx;

  if (!m.key.remoteJid.endsWith('@g.us')) {
    return fReply(conn, m, `❌ Leaderboards only work in groups.`, sessionName);
  }

  const meta = await conn.groupMetadata(m.key.remoteJid);
  const db = getWalletDB();
  const walletsForSession = db[sessionName] || {};

  const ranked = meta.participants
    .map(p => cleanJidNumber(p.id))
    .filter(num => walletsForSession[num])
    .map(num => ({
      number: num,
      balance: typeof walletsForSession[num] === 'number' ? walletsForSession[num] : walletsForSession[num].balance,
      title: typeof walletsForSession[num] === 'object' ? walletsForSession[num].title : null,
    }))
    .sort((a, b) => b.balance - a.balance)
    .slice(0, 10);

  if (!ranked.length) {
    return fReply(conn, m, `📊 No one in this group has played yet. Try ${ctx.prefix}daily to get started!`, sessionName);
  }

  const medals = ['🥇', '🥈', '🥉'];

  let text =
    `▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓\n` +
    `⟢ 📊 *LEADERBOARD* ⟣\n` +
    `▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓\n\n`;

  ranked.forEach((entry, i) => {
    const rank = medals[i] || `➤ #${i + 1}`;
    const label = entry.title ? `${entry.title} ` : '';
    text += `${rank} ${label}${entry.number} — *${entry.balance} ARCANE*\n`;
  });

  text += `\n_Powered by LUMINAR Inc 🇰🇪_`;
  await fReply(conn, m, text, sessionName);
});

registerCmd('inventory', async (conn, m, args, ctx) => {
  const { sessionName, senderNumber } = ctx;
  const w = getWallet(sessionName, senderNumber);

  const hasAnything = w.title || w.theme !== 'classic' || w.dailyBoost > 0 || w.insuranceTokens > 0 || w.luckSpinsLeft > 0;

  let text =
    `▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓\n` +
    `⟢ 🎒 *INVENTORY* ⟣\n` +
    `▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓\n\n`;

  if (!hasAnything) {
    text += `Nothing here yet — check ${ctx.prefix}shop to spend your ARCANE.`;
  } else {
    text += `➤ 🏷️ *TITLE*      :: ${w.title || 'None'}\n`;
    text += `➤ 🎨 *THEME*      :: ${w.theme}\n`;
    text += `➤ ⚡ *DAILY BOOST* :: +${w.dailyBoost}/day\n`;
    text += `➤ 🛡️ *INSURANCE*  :: ${w.insuranceTokens} token(s)\n`;
    text += `➤ 🍀 *LUCK SPINS* :: ${w.luckSpinsLeft} left\n`;
  }

  text += `\n_Powered by LUMINAR Inc 🇰🇪_`;
  await fReply(conn, m, text, ctx.sessionName);
});

registerCmd('coinflip', async (conn, m, args, ctx) => {
  const { sessionName, senderNumber, prefix } = ctx;
  const bet = parseInt(args[0]);
  const guess = (args[1] || '').toLowerCase();

  if (!bet || bet <= 0 || !['heads','tails'].includes(guess)) {
    return fReply(conn, m, `Usage: ${prefix}coinflip <amount> <heads/tails>\nExample: ${prefix}coinflip 10 heads`, sessionName);
  }

  const w = getWallet(sessionName, senderNumber);
  if (bet > w.balance) return fReply(conn, m, `❌ Insufficient balance. You have ${w.balance} ARCANE.`, sessionName);

  const result = Math.random() < 0.5 ? 'heads' : 'tails';
  const won = result === guess;
  w.balance += won ? bet : -bet;
  saveWallet(sessionName, senderNumber, w);

  await fReply(conn, m,
    `🪙 *COINFLIP*\n\nResult: *${result.toUpperCase()}*\n${won ? `🎉 You won +${bet} ARCANE` : `😔 You lost ${bet} ARCANE`}\n➤ Balance :: ${w.balance} ARCANE`,
    sessionName);
});

registerCmd('dice', async (conn, m, args, ctx) => {
  const { sessionName, senderNumber, prefix } = ctx;
  const bet = parseInt(args[0]);
  const guess = parseInt(args[1]);

  if (!bet || bet <= 0 || !guess || guess < 1 || guess > 6) {
    return fReply(conn, m, `Usage: ${prefix}dice <amount> <1-6>\nExample: ${prefix}dice 10 4`, sessionName);
  }

  const w = getWallet(sessionName, senderNumber);
  if (bet > w.balance) return fReply(conn, m, `❌ Insufficient balance. You have ${w.balance} ARCANE.`, sessionName);

  const roll = Math.floor(Math.random() * 6) + 1;
  const won = roll === guess;
  const delta = won ? bet * 5 : -bet;
  w.balance += delta;
  saveWallet(sessionName, senderNumber, w);

  const faces = ['⚀','⚁','⚂','⚃','⚄','⚅'];
  await fReply(conn, m,
    `🎲 *DICE ROLL*\n\nRolled: ${faces[roll-1]} (${roll})\n${won ? `🎉 Exact match! +${bet*5} ARCANE` : `😔 You lost ${bet} ARCANE`}\n➤ Balance :: ${w.balance} ARCANE`,
    sessionName);
});

function drawCard() {
  const pool = [2,3,4,5,6,7,8,9,10,10,10,10,11]; // weighted like a real deck (four 10-value cards, one ace=11)
  return pool[Math.floor(Math.random() * pool.length)];
}
function handValue(cards) {
  let sum = cards.reduce((a, b) => a + b, 0);
  let aces = cards.filter(c => c === 11).length;
  while (sum > 21 && aces > 0) { sum -= 10; aces--; }
  return sum;
}

registerCmd('blackjack', async (conn, m, args, ctx) => {
  const { sessionName, senderNumber, prefix } = ctx;
  const key = `${m.key.remoteJid}:${senderNumber}`;
  const bet = parseInt(args[0]);

  if (blackjackSessions.has(key)) {
    return fReply(conn, m, `❌ You already have an active round. Use ${prefix}hit or ${prefix}stand.`, sessionName);
  }
  if (!bet || bet <= 0) return fReply(conn, m, `Usage: ${prefix}blackjack <amount>`, sessionName);

  const w = getWallet(sessionName, senderNumber);
  if (bet > w.balance) return fReply(conn, m, `❌ Insufficient balance. You have ${w.balance} ARCANE.`, sessionName);

  w.balance -= bet;
  saveWallet(sessionName, senderNumber, w);

  const player = [drawCard(), drawCard()];
  const dealer = [drawCard(), drawCard()];
  blackjackSessions.set(key, { bet, player, dealer });

  const playerVal = handValue(player);

  if (playerVal === 21) {
    const winnings = Math.floor(bet * 2.5); // bet back + 1.5x profit
    const fresh = getWallet(sessionName, senderNumber);
    fresh.balance += winnings;
    saveWallet(sessionName, senderNumber, fresh);
    blackjackSessions.delete(key);
    return fReply(conn, m, `🂡 *BLACKJACK!*\n\nYour hand: ${player.join(', ')} (21)\n🎉 +${winnings - bet} ARCANE profit\n➤ Balance :: ${fresh.balance} ARCANE`, sessionName);
  }

  await fReply(conn, m,
    `🃏 *BLACKJACK*\n\nYour hand: ${player.join(', ')} (${playerVal})\nDealer shows: ${dealer[0]}, ?\n\n${prefix}hit to draw, ${prefix}stand to hold.`,
    sessionName);
});

registerCmd('hit', async (conn, m, args, ctx) => {
  const { sessionName, senderNumber, prefix } = ctx;
  const key = `${m.key.remoteJid}:${senderNumber}`;
  const session = blackjackSessions.get(key);
  if (!session) return fReply(conn, m, `❌ No active round. Start with ${prefix}blackjack <amount>.`, sessionName);

  session.player.push(drawCard());
  const val = handValue(session.player);

  if (val > 21) {
    blackjackSessions.delete(key);
    return fReply(conn, m, `💥 *BUST!*\n\nYour hand: ${session.player.join(', ')} (${val})\n😔 You lost ${session.bet} ARCANE`, sessionName);
  }

  await fReply(conn, m, `🃏 Your hand: ${session.player.join(', ')} (${val})\n\n${prefix}hit or ${prefix}stand.`, sessionName);
});

registerCmd('stand', async (conn, m, args, ctx) => {
  const { sessionName, senderNumber } = ctx;
  const key = `${m.key.remoteJid}:${senderNumber}`;
  const session = blackjackSessions.get(key);
  if (!session) return fReply(conn, m, `❌ No active round.`, sessionName);

  let dealerVal = handValue(session.dealer);
  while (dealerVal < 17) {
    session.dealer.push(drawCard());
    dealerVal = handValue(session.dealer);
  }

  const playerVal = handValue(session.player);
  blackjackSessions.delete(key);

  const w = getWallet(sessionName, senderNumber);
  let resultLine, payout;

  if (dealerVal > 21 || playerVal > dealerVal) {
    payout = session.bet * 2; // bet back + even winnings
    resultLine = `🎉 You win! +${session.bet} ARCANE profit`;
  } else if (playerVal === dealerVal) {
    payout = session.bet; // push, just get bet back
    resultLine = `🤝 Push — bet returned.`;
  } else {
    payout = 0;
    resultLine = `😔 Dealer wins. -${session.bet} ARCANE`;
  }

  w.balance += payout;
  saveWallet(sessionName, senderNumber, w);

  await fReply(conn, m,
    `🃏 *BLACKJACK RESULT*\n\nYour hand: ${session.player.join(', ')} (${playerVal})\nDealer hand: ${session.dealer.join(', ')} (${dealerVal})\n\n${resultLine}\n➤ Balance :: ${w.balance} ARCANE`,
    sessionName);
});

// ───────────────────────── ARCANE BANK ─────────────────────────
registerCmd('borrow', async (conn, m, args, ctx) => {
  const { sessionName, senderNumber, prefix } = ctx;
  const amount = parseInt(args[0]);
  const w = getWallet(sessionName, senderNumber);

  if (w.loanAmount > 0) return fReply(conn, m, `❌ You still owe ${w.loanAmount} ARCANE. Repay first with ${prefix}repay.`, sessionName);

  const limit = LOAN_TIERS[w.loanTier] || LOAN_TIERS[LOAN_TIERS.length - 1];
  if (!amount || amount <= 0 || amount > limit) {
    return fReply(conn, m, `Usage: ${prefix}borrow <amount>\nYour current limit: *${limit} ARCANE* (Tier ${w.loanTier + 1})`, sessionName);
  }

  w.balance += amount;
  w.loanAmount = amount;
  saveWallet(sessionName, senderNumber, w);

  await fReply(conn, m, `🏦 *LOAN APPROVED*\n\n➤ Borrowed :: ${amount} ARCANE\n➤ Balance :: ${w.balance} ARCANE\n➤ Repay with ${prefix}repay <amount>`, sessionName);
});

registerCmd('repay', async (conn, m, args, ctx) => {
  const { sessionName, senderNumber, prefix } = ctx;
  const amount = parseInt(args[0]);
  const w = getWallet(sessionName, senderNumber);

  if (w.loanAmount <= 0) return fReply(conn, m, `✅ You have no outstanding loan.`, sessionName);
  if (!amount || amount <= 0) return fReply(conn, m, `Usage: ${prefix}repay <amount>\nOwed: ${w.loanAmount} ARCANE`, sessionName);
  if (amount > w.balance) return fReply(conn, m, `❌ You only have ${w.balance} ARCANE.`, sessionName);

  const payment = Math.min(amount, w.loanAmount);
  w.balance -= payment;
  w.loanAmount -= payment;

  let tierUpMsg = '';
  if (w.loanAmount === 0 && w.loanTier < LOAN_TIERS.length - 1) {
    w.loanTier += 1;
    tierUpMsg = `\n🎉 Loan fully repaid! Trust tier increased — new limit: ${LOAN_TIERS[w.loanTier]} ARCANE.`;
  } else if (w.loanAmount === 0) {
    tierUpMsg = `\n✅ Loan fully repaid!`;
  }

  saveWallet(sessionName, senderNumber, w);
  await fReply(conn, m, `🏦 *REPAYMENT*\n\n➤ Paid :: ${payment} ARCANE\n➤ Remaining owed :: ${w.loanAmount} ARCANE\n➤ Balance :: ${w.balance} ARCANE${tierUpMsg}`, sessionName);
});

registerCmd('loan', async (conn, m, args, ctx) => {
  const { sessionName, senderNumber } = ctx;
  const w = getWallet(sessionName, senderNumber);
  const limit = LOAN_TIERS[w.loanTier] || LOAN_TIERS[LOAN_TIERS.length - 1];

  const text =
    `▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓\n` +
    `⟢ 🏦 *ARCANE BANK* ⟣\n` +
    `▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓\n\n` +
    `➤ 💳 *OWED*      :: ${w.loanAmount} ARCANE\n` +
    `➤ ⭐ *TIER*      :: ${w.loanTier + 1}\n` +
    `➤ 🔓 *LIMIT*     :: ${limit} ARCANE\n\n` +
    `_Powered by LUMINAR Inc 🇰🇪_`;
  await fReply(conn, m, text, sessionName);
});

// ───────────────────────── REFERRAL ─────────────────────────
registerCmd('myref', async (conn, m, args, ctx) => {
  const { sessionName, senderNumber, prefix } = ctx;
  await fReply(conn, m, `🔗 *YOUR REFERRAL CODE*\n\n➤ Code :: ${senderNumber}\n\nShare it! Tell friends to run:\n${prefix}redeem ${senderNumber}`, sessionName);
});

registerCmd('redeem', async (conn, m, args, ctx) => {
  const { sessionName, senderNumber, prefix } = ctx;
  const code = (args[0] || '').replace(/[^0-9]/g, '');

  if (!code) return fReply(conn, m, `Usage: ${prefix}redeem <code>`, sessionName);
  if (code === senderNumber) return fReply(conn, m, `❌ Can't redeem your own code.`, sessionName);

  const w = getWallet(sessionName, senderNumber);
  if (w.hasRedeemedReferral) return fReply(conn, m, `❌ You've already redeemed a referral code.`, sessionName);

  const referrer = getWallet(sessionName, code);
  const today = new Date().toDateString();
  if (referrer.referralResetDate !== today) {
    referrer.referralsToday = 0;
    referrer.referralResetDate = today;
  }
  if (referrer.referralsToday >= 10) {
    return fReply(conn, m, `❌ That referrer has hit their daily limit. Try again tomorrow.`, sessionName);
  }

  referrer.referralsToday += 1;
  referrer.balance += 30;
  saveWallet(sessionName, code, referrer);

  w.hasRedeemedReferral = true;
  w.balance += 15;
  saveWallet(sessionName, senderNumber, w);

  await fReply(conn, m, `✅ *REFERRAL REDEEMED*\n\n➤ +15 ARCANE welcome bonus\n➤ Balance :: ${w.balance} ARCANE`, sessionName);
});

// ───────────────────────── AD JOB / POLL / SUBMIT / BUG BOUNTY ─────────────────────────
registerCmd('adjob', async (conn, m, args, ctx) => {
  const { sessionName, senderNumber, prefix } = ctx;
  const w = getWallet(sessionName, senderNumber);
  const cooldown = 3 * 60 * 60 * 1000; // 3h

  if (Date.now() - w.lastAdjob < cooldown) {
    const remaining = cooldown - (Date.now() - w.lastAdjob);
    const hrs = Math.floor(remaining / 3600000);
    const mins = Math.floor((remaining % 3600000) / 60000);
    return fReply(conn, m, `⏳ Come back in *${hrs}h ${mins}m* for another ad job.`, sessionName);
  }

  const project = AD_PROJECTS[Math.floor(Math.random() * AD_PROJECTS.length)];
  w.balance += 15;
  w.lastAdjob = Date.now();
  saveWallet(sessionName, senderNumber, w);

  await fReply(conn, m,
    `📢 *AD JOB COMPLETE*\n\nYou shouted out:\n*${project.name}* — ${project.link}\n\n➤ +15 ARCANE\n➤ Balance :: ${w.balance} ARCANE`,
    sessionName);
});

const POLL_QUESTIONS = [
  "What's your favorite way to spend a Sunday?",
  "Best coding language and why?",
  "Would you rather have more time or more money?",
  "What's a skill everyone should learn?",
];

registerCmd('poll', async (conn, m, args, ctx) => {
  const { sessionName, senderNumber, prefix } = ctx;
  const w = getWallet(sessionName, senderNumber);
  const cooldown = 6 * 60 * 60 * 1000; // 6h

  if (Date.now() - w.lastPoll < cooldown) {
    const remaining = cooldown - (Date.now() - w.lastPoll);
    const hrs = Math.floor(remaining / 3600000);
    return fReply(conn, m, `⏳ Next poll in about *${hrs}h*.`, sessionName);
  }

  const q = POLL_QUESTIONS[Math.floor(Math.random() * POLL_QUESTIONS.length)];
  w.balance += 5;
  w.lastPoll = Date.now();
  saveWallet(sessionName, senderNumber, w);

  await fReply(conn, m, `📊 *POLL*\n\n${q}\n\n_Thanks for sharing your opinion!_\n➤ +5 ARCANE\n➤ Balance :: ${w.balance} ARCANE`, sessionName);
});

registerCmd('submit', async (conn, m, args, ctx) => {
  const { sessionName, senderNumber, prefix } = ctx;
  const content = args.join(' ');
  const w = getWallet(sessionName, senderNumber);
  const cooldown = 2 * 60 * 60 * 1000; // 2h

  if (!content) return fReply(conn, m, `Usage: ${prefix}submit <joke/meme text/quote>`, sessionName);
  if (Date.now() - w.lastSubmit < cooldown) {
    const remaining = cooldown - (Date.now() - w.lastSubmit);
    const mins = Math.floor(remaining / 60000);
    return fReply(conn, m, `⏳ Next submission in *${mins}m*.`, sessionName);
  }

  w.balance += 8;
  w.lastSubmit = Date.now();
  saveWallet(sessionName, senderNumber, w);

  await fReply(conn, m, `✅ *SUBMISSION RECEIVED*\n\n"${content}"\n\n➤ +8 ARCANE\n➤ Balance :: ${w.balance} ARCANE`, sessionName);
});

registerCmd('reward', async (conn, m, args, ctx) => {
  const { sessionName, prefix, isOwner } = ctx;
  if (!isOwner) return fReply(conn, m, `❌ Owner only.`, sessionName);

  const targetNumber = (args[0] || '').replace(/[^0-9]/g, '');
  const amount = parseInt(args[1]);
  if (!targetNumber || !amount || amount <= 0) {
    return fReply(conn, m, `Usage: ${prefix}reward <number> <amount>`, sessionName);
  }

  const w = getWallet(sessionName, targetNumber);
  w.balance += amount;
  saveWallet(sessionName, targetNumber, w);

  await fReply(conn, m, `✅ Rewarded ${amount} ARCANE to ${targetNumber}.`, sessionName);
});

// ───────────────────────── AD PITCH SYSTEM (AI-graded) ─────────────────────────
registerCmd('getadvert', async (conn, m, args, ctx) => {
  const { sessionName, senderNumber, prefix } = ctx;
  const project = AD_PROJECTS[Math.floor(Math.random() * AD_PROJECTS.length)];
  const key = `${sessionName}:${senderNumber}`;

  advertSessions.set(key, { project: project.name, link: project.link, issuedAt: Date.now() });

  const template =
    `📋 *AD PITCH TEMPLATE*\n\n` +
    `[PROJECT: ${project.name}]\n` +
    `[LINK: ${project.link}]\n` +
    `[PITCH: write your ad copy here]\n\n` +
    `Copy this template, replace the pitch line with your own creative ad copy, then submit with:\n` +
    `${prefix}submitadvert <your full card text>\n\n` +
    `⚠️ Keep the [PROJECT] and [LINK] tags exactly as shown — they prove this is your assigned card.`;

  await fReply(conn, m, template, sessionName);
});

registerCmd('submitadvert', async (conn, m, args, ctx) => {
  const { sessionName, senderNumber, prefix } = ctx;
  const text = args.join(' ');
  const key = `${sessionName}:${senderNumber}`;
  const session = advertSessions.get(key);

  if (!session) return fReply(conn, m, `❌ No pending advert. Get one with ${prefix}getadvert first.`, sessionName);
  if (!text) return fReply(conn, m, `Usage: ${prefix}submitadvert <your full card text>`, sessionName);

  const w = getWallet(sessionName, senderNumber);
  const cooldown = 5 * 60 * 1000; // 5 min between submissions
  if (Date.now() - w.lastAdvertSubmit < cooldown) {
    const remaining = cooldown - (Date.now() - w.lastAdvertSubmit);
    return fReply(conn, m, `⏳ Wait ${Math.ceil(remaining / 1000)}s before submitting again.`, sessionName);
  }

  const hasProjectTag = text.includes(`[PROJECT: ${session.project}]`);
  const hasLinkTag = text.includes(`[LINK: ${session.link}]`);
  if (!hasProjectTag || !hasLinkTag) {
    return fReply(conn, m, `❌ Your submission is missing the tags from your assigned card. Use ${prefix}getadvert to see your template again.`, sessionName);
  }

  await fReply(conn, m, '🤖 _Grading your pitch..._', sessionName);

  let score = null;
  try {
    const gradingPrompt = `Rate how attractive and persuasive this ad pitch sounds on a scale of 1 to 10. Reply with ONLY the number, nothing else.\n\nPitch:\n${text}`;
    const res = await axios.get(`${RBOTS_BASE}/gpt-5?q=${encodeURIComponent(gradingPrompt)}`, { timeout: 30000 });
    const reply = extractRbotsText(res.data) || '';
    const match = reply.match(/\d+/);
    if (match) {
      const parsed = parseInt(match[0]);
      if (parsed >= 1 && parsed <= 10) score = parsed;
    }
  } catch { /* fall through to fallback payout */ }

  advertSessions.delete(key);
  w.lastAdvertSubmit = Date.now();

  let payout;
  let scoreLine;
  if (score !== null) {
    payout = score * 15; // 1-10 scale -> 15-150 ARCANE
    scoreLine = `➤ AI Score :: ${score}/10`;
  } else {
    payout = 10; // fallback if grading failed/malformed
    scoreLine = `➤ AI Score :: unavailable (fallback payout applied)`;
  }

  w.balance += payout;
  saveWallet(sessionName, senderNumber, w);

  await fReply(conn, m,
    `✅ *ADVERT GRADED*\n\n${scoreLine}\n➤ Payout :: +${payout} ARCANE\n➤ Balance :: ${w.balance} ARCANE`,
    sessionName);
});

// ───────────────────────── PVP CASINO FRAMEWORK ─────────────────────────
function pvpResolveDice() {
  let a, b;
  do { a = Math.floor(Math.random()*6)+1; b = Math.floor(Math.random()*6)+1; } while (a === b);
  return { a, b, faces: ['⚀','⚁','⚂','⚃','⚄','⚅'] };
}
function pvpResolveWar() {
  const pool = [2,3,4,5,6,7,8,9,10,11,12,13,14];
  let a, b;
  do { a = pool[Math.floor(Math.random()*pool.length)]; b = pool[Math.floor(Math.random()*pool.length)]; } while (a === b);
  return { a, b };
}
function pvpResolveBlackjack() {
  const p1 = [drawCard(), drawCard()];
  const p2 = [drawCard(), drawCard()];
  let v1 = handValue(p1), v2 = handValue(p2);
  if (v1 > 21) v1 = -1;
  if (v2 > 21) v2 = -1;
  return { p1, p2, v1, v2 };
}

registerCmd('challenge', async (conn, m, args, ctx) => {
  const { sessionName, senderNumber, prefix } = ctx;
  const targetNumber = (args[0] || '').replace(/[^0-9]/g, '');
  const bet = parseInt(args[1]);
  const game = (args[2] || '').toLowerCase();

  if (!targetNumber || !bet || bet <= 0 || !['dice','war','blackjack'].includes(game)) {
    return fReply(conn, m, `Usage: ${prefix}challenge <number> <amount> <dice/war/blackjack>`, sessionName);
  }
  if (targetNumber === senderNumber) return fReply(conn, m, `❌ Can't challenge yourself.`, sessionName);

  const w = getWallet(sessionName, senderNumber);
  if (bet > w.balance) return fReply(conn, m, `❌ Insufficient balance. You have ${w.balance} ARCANE.`, sessionName);

  const challengeKey = `${sessionName}:${targetNumber}`;
  if (pvpChallenges.has(challengeKey)) {
    return fReply(conn, m, `❌ That person already has a pending challenge.`, sessionName);
  }

  w.balance -= bet; // escrow challenger's bet
  saveWallet(sessionName, senderNumber, w);

  pvpChallenges.set(challengeKey, { from: senderNumber, bet, game, expiresAt: Date.now() + PVP_TIMEOUT_MS });

  await fReply(conn, m, `⚔️ Challenge sent to ${targetNumber} for *${bet} ARCANE* (${game}). They have 2 min to ${prefix}accept or ${prefix}decline.`, sessionName);
});

registerCmd('accept', async (conn, m, args, ctx) => {
  const { sessionName, senderNumber, prefix } = ctx;
  const challengeKey = `${sessionName}:${senderNumber}`;
  const challenge = pvpChallenges.get(challengeKey);

  if (!challenge) return fReply(conn, m, `❌ No pending challenge for you.`, sessionName);
  if (Date.now() > challenge.expiresAt) {
    pvpChallenges.delete(challengeKey);
    const refund = getWallet(sessionName, challenge.from);
    refund.balance += challenge.bet;
    saveWallet(sessionName, challenge.from, refund);
    return fReply(conn, m, `⏱️ Challenge expired. Challenger refunded.`, sessionName);
  }

  const acceptor = getWallet(sessionName, senderNumber);
  if (challenge.bet > acceptor.balance) {
    pvpChallenges.delete(challengeKey);
    const refund = getWallet(sessionName, challenge.from);
    refund.balance += challenge.bet;
    saveWallet(sessionName, challenge.from, refund);
    return fReply(conn, m, `❌ You don't have enough ARCANE to match this bet. Challenge cancelled, challenger refunded.`, sessionName);
  }

  acceptor.balance -= challenge.bet; // escrow acceptor's bet
  saveWallet(sessionName, senderNumber, acceptor);
  pvpChallenges.delete(challengeKey);

  const pot = challenge.bet * 2;
  const cut = Math.floor(pot * PVP_HOUSE_CUT);
  const payout = pot - cut;

  let resultText = '';
  let winnerNumber = null;

  if (challenge.game === 'dice') {
    const { a, b, faces } = pvpResolveDice();
    winnerNumber = a > b ? challenge.from : senderNumber;
    resultText = `🎲 *DICE DUEL*\n\n${challenge.from}: ${faces[a-1]} (${a})\n${senderNumber}: ${faces[b-1]} (${b})`;
  } else if (challenge.game === 'war') {
    const { a, b } = pvpResolveWar();
    winnerNumber = a > b ? challenge.from : senderNumber;
    resultText = `⚔️ *WAR*\n\n${challenge.from}: ${a}\n${senderNumber}: ${b}`;
  } else if (challenge.game === 'blackjack') {
    const { p1, p2, v1, v2 } = pvpResolveBlackjack();
    if (v1 === v2) {
      // push — refund both, no house cut
      const r1 = getWallet(sessionName, challenge.from); r1.balance += challenge.bet; saveWallet(sessionName, challenge.from, r1);
      const r2 = getWallet(sessionName, senderNumber); r2.balance += challenge.bet; saveWallet(sessionName, senderNumber, r2);
      return fReply(conn, m, `🃏 *PVP BLACKJACK*\n\n${challenge.from}: ${p1.join(', ')} (${v1 < 0 ? 'BUST' : v1})\n${senderNumber}: ${p2.join(', ')} (${v2 < 0 ? 'BUST' : v2})\n\n🤝 Push — bets refunded, no winner.`, sessionName);
    }
    winnerNumber = v1 > v2 ? challenge.from : senderNumber;
    resultText = `🃏 *PVP BLACKJACK*\n\n${challenge.from}: ${p1.join(', ')} (${v1 < 0 ? 'BUST' : v1})\n${senderNumber}: ${p2.join(', ')} (${v2 < 0 ? 'BUST' : v2})`;
  }

  const winner = getWallet(sessionName, winnerNumber);
  winner.balance += payout;
  saveWallet(sessionName, winnerNumber, winner);

  await fReply(conn, m, `${resultText}\n\n🏆 Winner: ${winnerNumber}\n➤ Pot :: ${pot} ARCANE (house cut: ${cut})\n➤ Payout :: ${payout} ARCANE`, sessionName);
});

registerCmd('decline', async (conn, m, args, ctx) => {
  const { sessionName, senderNumber } = ctx;
  const challengeKey = `${sessionName}:${senderNumber}`;
  const challenge = pvpChallenges.get(challengeKey);

  if (!challenge) return fReply(conn, m, `❌ No pending challenge for you.`, sessionName);

  pvpChallenges.delete(challengeKey);
  const refund = getWallet(sessionName, challenge.from);
  refund.balance += challenge.bet;
  saveWallet(sessionName, challenge.from, refund);

  await fReply(conn, m, `❌ Challenge declined. Challenger refunded.`, sessionName);
});

// ───────────────────────── TEXAS HOLD'EM (LITE) ─────────────────────────
function buildDeck() {
  const suits = ['♠','♥','♦','♣'];
  const ranks = [2,3,4,5,6,7,8,9,10,11,12,13,14];
  const deck = [];
  for (const s of suits) for (const r of ranks) deck.push({ rank: r, suit: s });
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}
function cardLabel(c) {
  const labels = { 11: 'J', 12: 'Q', 13: 'K', 14: 'A' };
  return `${labels[c.rank] || c.rank}${c.suit}`;
}
function k_combinations(arr, k) {
  const result = [];
  (function combo(start, chosen) {
    if (chosen.length === k) { result.push(chosen.slice()); return; }
    for (let i = start; i < arr.length; i++) { chosen.push(arr[i]); combo(i + 1, chosen); chosen.pop(); }
  })(0, []);
  return result;
}
const HAND_NAMES = ['High Card','Pair','Two Pair','Three of a Kind','Straight','Flush','Full House','Four of a Kind','Straight Flush'];

function evaluate5(cards) {
  const ranks = cards.map(c => c.rank).sort((a,b) => b - a);
  const suits = cards.map(c => c.suit);
  const isFlush = suits.every(s => s === suits[0]);
  const counts = {};
  for (const r of ranks) counts[r] = (counts[r] || 0) + 1;
  const countEntries = Object.entries(counts).map(([r,c]) => ({ rank: parseInt(r), count: c }))
    .sort((a,b) => b.count - a.count || b.rank - a.rank);

  const uniqueRanks = [...new Set(ranks)];
  let isStraight = false, straightHigh = 0;
  if (uniqueRanks.length === 5) {
    if (uniqueRanks[0] - uniqueRanks[4] === 4) { isStraight = true; straightHigh = uniqueRanks[0]; }
    else if (uniqueRanks.join(',') === '14,5,4,3,2') { isStraight = true; straightHigh = 5; } // wheel
  }

  let category, tiebreak;
  if (isStraight && isFlush) { category = 8; tiebreak = [straightHigh]; }
  else if (countEntries[0].count === 4) { category = 7; tiebreak = [countEntries[0].rank, countEntries[1].rank]; }
  else if (countEntries[0].count === 3 && countEntries[1] && countEntries[1].count === 2) { category = 6; tiebreak = [countEntries[0].rank, countEntries[1].rank]; }
  else if (isFlush) { category = 5; tiebreak = ranks; }
  else if (isStraight) { category = 4; tiebreak = [straightHigh]; }
  else if (countEntries[0].count === 3) { category = 3; tiebreak = [countEntries[0].rank, ...ranks.filter(r => r !== countEntries[0].rank)]; }
  else if (countEntries[0].count === 2 && countEntries[1] && countEntries[1].count === 2) {
    const pairRanks = [countEntries[0].rank, countEntries[1].rank].sort((a,b) => b - a);
    const kicker = ranks.find(r => r !== pairRanks[0] && r !== pairRanks[1]);
    category = 2; tiebreak = [...pairRanks, kicker];
  } else if (countEntries[0].count === 2) {
    const pairRank = countEntries[0].rank;
    category = 1; tiebreak = [pairRank, ...ranks.filter(r => r !== pairRank)];
  } else { category = 0; tiebreak = ranks; }

  return { category, tiebreak };
}
function compareHandValues(a, b) {
  if (a.category !== b.category) return a.category - b.category;
  for (let i = 0; i < Math.max(a.tiebreak.length, b.tiebreak.length); i++) {
    const diff = (a.tiebreak[i] || 0) - (b.tiebreak[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}
function evaluate7(cards) {
  let best = null;
  for (const combo of k_combinations(cards, 5)) {
    const val = evaluate5(combo);
    if (!best || compareHandValues(val, best) > 0) best = val;
  }
  return best;
}

async function advanceHoldemStreet(conn, sessionName, remoteJid, table) {
  if (table.stage === 'preflop') {
    table.community.push(table.deck.pop(), table.deck.pop(), table.deck.pop());
    table.stage = 'flop';
  } else if (table.stage === 'flop') {
    table.community.push(table.deck.pop());
    table.stage = 'turn';
  } else if (table.stage === 'turn') {
    table.community.push(table.deck.pop());
    table.stage = 'river';
  } else if (table.stage === 'river') {
    table.stage = 'showdown';
    await resolveHoldemShowdown(conn, sessionName, remoteJid, table);
    return;
  }
  table.actedThisStreet = new Set();
  const communityStr = table.community.map(cardLabel).join(' ');
  const active = table.players.filter(p => !p.folded);
  await conn.sendMessage(remoteJid, { text:
    `🃏 *HOLD'EM — ${table.stage.toUpperCase()}*\n\nCommunity: ${communityStr}\nPot: ${table.pot} ARCANE\n\nActive players: ${active.map(p => p.number).join(', ')}\nUse ${table.prefix}holdem check or ${table.prefix}holdem fold.`
  });
}

async function resolveHoldemShowdown(conn, sessionName, remoteJid, table) {
  const active = table.players.filter(p => !p.folded);
  const cut = Math.floor(table.pot * PVP_HOUSE_CUT);
  const payoutPool = table.pot - cut;

  if (active.length === 1) {
    const w = getWallet(sessionName, active[0].number);
    w.balance += payoutPool;
    saveWallet(sessionName, active[0].number, w);
    holdemTables.delete(remoteJid);
    return conn.sendMessage(remoteJid, { text: `🏆 *HOLD'EM RESULT*\n\nEveryone else folded. ${active[0].number} takes the pot!\n➤ Payout :: ${payoutPool} ARCANE (house cut: ${cut})` });
  }

  const results = active.map(p => ({ ...p, value: evaluate7([...p.hole, ...table.community]) }));
  results.sort((a, b) => compareHandValues(b.value, a.value));
  const topValue = results[0].value;
  const winners = results.filter(r => compareHandValues(r.value, topValue) === 0);
  const share = Math.floor(payoutPool / winners.length);

  for (const w of winners) {
    const wallet = getWallet(sessionName, w.number);
    wallet.balance += share;
    saveWallet(sessionName, w.number, wallet);
  }

  let text = `🏆 *HOLD'EM SHOWDOWN*\n\nCommunity: ${table.community.map(cardLabel).join(' ')}\n\n`;
  results.forEach(r => {
    text += `${r.number}: ${r.hole.map(cardLabel).join(' ')} — ${HAND_NAMES[r.value.category]}\n`;
  });
  text += `\n🎉 Winner(s): ${winners.map(w => w.number).join(', ')}\n➤ Each gets :: ${share} ARCANE (house cut: ${cut})`;

  holdemTables.delete(remoteJid);
  await conn.sendMessage(remoteJid, { text });
}

registerCmd('holdem', async (conn, m, args, ctx) => {
  const { sessionName, senderNumber, prefix } = ctx;
  const remoteJid = m.key.remoteJid;
  if (!remoteJid.endsWith('@g.us')) return fReply(conn, m, `❌ Hold'em only works in groups.`, sessionName);

  const action = (args[0] || '').toLowerCase();
  const table = holdemTables.get(remoteJid);

  if (action === 'start') {
    if (table) return fReply(conn, m, `❌ A table already exists here. Use ${prefix}holdem cancel first if it's stuck.`, sessionName);
    const buyin = parseInt(args[1]);
    if (!buyin || buyin <= 0) return fReply(conn, m, `Usage: ${prefix}holdem start <buyin>`, sessionName);

    const w = getWallet(sessionName, senderNumber);
    if (buyin > w.balance) return fReply(conn, m, `❌ Insufficient balance. You have ${w.balance} ARCANE.`, sessionName);
    w.balance -= buyin;
    saveWallet(sessionName, senderNumber, w);

    holdemTables.set(remoteJid, {
      players: [{ number: senderNumber, jid: m.key.participant || remoteJid, hole: [], folded: false }],
      deck: [], community: [], pot: 0, buyin, stage: 'lobby',
      actedThisStreet: new Set(), createdBy: senderNumber, joinDeadline: Date.now() + 60000, prefix,
    });
    return fReply(conn, m, `🃏 *HOLD'EM TABLE OPEN*\n\nBuy-in: ${buyin} ARCANE\nOthers: ${prefix}holdem join (60s window)\nCreator: ${prefix}holdem deal to start once ready.`, sessionName);
  }

  if (!table) return fReply(conn, m, `❌ No table here. Start one with ${prefix}holdem start <buyin>.`, sessionName);

  if (action === 'join') {
    if (table.stage !== 'lobby') return fReply(conn, m, `❌ Table already started.`, sessionName);
    if (table.players.some(p => p.number === senderNumber)) return fReply(conn, m, `❌ You're already in.`, sessionName);

    const w = getWallet(sessionName, senderNumber);
    if (table.buyin > w.balance) return fReply(conn, m, `❌ Insufficient balance. You need ${table.buyin} ARCANE.`, sessionName);
    w.balance -= table.buyin;
    saveWallet(sessionName, senderNumber, w);

    table.players.push({ number: senderNumber, jid: m.key.participant || remoteJid, hole: [], folded: false });
    return fReply(conn, m, `✅ Joined! ${table.players.length} player(s) in.`, sessionName);
  }

  if (action === 'cancel') {
    if (senderNumber !== table.createdBy && !ctx.isOwner) return fReply(conn, m, `❌ Only the table creator can cancel.`, sessionName);
    if (table.stage !== 'lobby') return fReply(conn, m, `❌ Can't cancel after dealing has started.`, sessionName);
    for (const p of table.players) {
      const w = getWallet(sessionName, p.number);
      w.balance += table.buyin;
      saveWallet(sessionName, p.number, w);
    }
    holdemTables.delete(remoteJid);
    return fReply(conn, m, `✅ Table cancelled, buy-ins refunded.`, sessionName);
  }

  if (action === 'deal') {
    if (senderNumber !== table.createdBy && !ctx.isOwner) return fReply(conn, m, `❌ Only the table creator can deal.`, sessionName);
    if (table.stage !== 'lobby') return fReply(conn, m, `❌ Already dealt.`, sessionName);
    if (table.players.length < 2) return fReply(conn, m, `❌ Need at least 2 players.`, sessionName);

    table.deck = buildDeck();
    for (const p of table.players) p.hole = [table.deck.pop(), table.deck.pop()];
    table.pot = table.buyin * table.players.length;
    table.stage = 'preflop';
    table.actedThisStreet = new Set();

    for (const p of table.players) {
      try {
        await conn.sendMessage(p.jid, { text: `🂠 *YOUR HOLD'EM HOLE CARDS*\n\n${p.hole.map(cardLabel).join(' ')}\n\nTable: ${remoteJid}\nPot: ${table.pot} ARCANE` });
      } catch {}
    }
    return fReply(conn, m, `🃏 *DEALT!*\n\nHole cards sent via DM to all ${table.players.length} players.\nPot: ${table.pot} ARCANE\n\nUse ${prefix}holdem check or ${prefix}holdem fold.`, sessionName);
  }

  if (action === 'check' || action === 'fold') {
    if (table.stage === 'lobby' || table.stage === 'showdown') return fReply(conn, m, `❌ No active betting round.`, sessionName);
    const player = table.players.find(p => p.number === senderNumber);
    if (!player) return fReply(conn, m, `❌ You're not in this hand.`, sessionName);
    if (player.folded) return fReply(conn, m, `❌ You already folded.`, sessionName);
    if (table.actedThisStreet.has(senderNumber)) return fReply(conn, m, `❌ You already acted this street.`, sessionName);

    if (action === 'fold') player.folded = true;
    table.actedThisStreet.add(senderNumber);

    const active = table.players.filter(p => !p.folded);
    if (active.length === 1) {
      await resolveHoldemShowdown(conn, sessionName, remoteJid, table);
      return;
    }

    const allActed = active.every(p => table.actedThisStreet.has(p.number));
    await fReply(conn, m, `✅ You ${action === 'fold' ? 'folded' : 'checked'}.`, sessionName);
    if (allActed) await advanceHoldemStreet(conn, sessionName, remoteJid, table);
    return;
  }

  if (action === 'table') {
    const active = table.players.filter(p => !p.folded);
    const waiting = active.filter(p => !table.actedThisStreet.has(p.number));
    return fReply(conn, m,
      `🃏 *TABLE STATUS*\n\n➤ Stage :: ${table.stage}\n➤ Pot :: ${table.pot} ARCANE\n➤ Community :: ${table.community.map(cardLabel).join(' ') || '(none yet)'}\n➤ Active :: ${active.map(p => p.number).join(', ')}\n➤ Waiting on :: ${waiting.map(p => p.number).join(', ') || 'none'}`,
      sessionName);
  }

  return fReply(conn, m, `Usage: ${prefix}holdem <start|join|deal|check|fold|table|cancel>`, sessionName);
});

module.exports = { handleMessage, handleDelete, storeMsg, COMMANDS, afkUsers };