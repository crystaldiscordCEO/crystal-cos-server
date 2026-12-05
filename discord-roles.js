'use strict';
// Бот ролей CrystalDiscord: выдаёт роли на Discord-сервере по статусу в моде.
//   Owner  — владелец мода, Admin — администраторы, VIP — у кого VIP (тот же список VIP_IDS, что и в моде),
//   Member — все остальные. Роль выдаётся сразу при входе на сервер и сверяется со списком раз в 5 минут.
// Без зависимостей: нужен Node.js 22+ (встроенный WebSocket).
// Переменные окружения (Render → Environment):
//   DISCORD_BOT_TOKEN — токен бота (Developer Portal → Bot → Reset Token). Без него бот не запускается.
//   DISCORD_GUILD_ID  — ID сервера (по умолчанию сервер CrystalDiscord).
//   OWNER_IDS, ADMIN_IDS — ID через запятую (по умолчанию те же, что зашиты в мод).
const API = 'https://discord.com/api/v10';

const ROLES = [
  // ключ, название, цвет, показывать отдельно в списке участников
  ['owner', 'Owner', 0xffc83d, true],
  ['admin', 'Admin', 0x2ee06a, true],
  ['vip', 'VIP', 0x9b7bf0, true],
  ['member', 'Member', 0x9aa0ad, false],
];
const ids = (v, def) => new Set(String(v || def).split(/[\s,;]+/).filter((x) => /^\d{17,20}$/.test(x)));

function start({ getVip, log = console.log }) {
  // лишние пробелы, кавычки и приставку «Bot » при вставке убираем сами
  const TOKEN = String(process.env.DISCORD_BOT_TOKEN || '').trim().replace(/^["']|["']$/g, '').replace(/^Bot\s+/i, '').trim();
  if (!TOKEN) { log('бот ролей: DISCORD_BOT_TOKEN не задан — бот выключен'); return { status: () => ({ on: false }) }; }
  const GUILD = process.env.DISCORD_GUILD_ID || '1578550147347128544';
  const OWNERS = ids(process.env.OWNER_IDS, '1155488376045195285');
  const ADMINS = ids(process.env.ADMIN_IDS, '847876903917453343');
  const st = { on: true, connected: false, roles: {}, lastSync: 0, given: 0, error: '', startedAt: new Date().toISOString() };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function rest(method, path, body) {
    for (let i = 0; i < 5; i++) {
      const res = await fetch(API + path, {
        method,
        headers: { authorization: 'Bot ' + TOKEN, 'content-type': 'application/json', 'user-agent': 'CrystalDiscordRoles (https://crystaldiscord.netlify.app, 1.0)', 'x-audit-log-reason': encodeURIComponent('CrystalDiscord: роль по статусу в моде') },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (res.status === 429) { const j = await res.json().catch(() => ({})); await sleep(Math.ceil((j.retry_after || 1) * 1000) + 100); continue; }
      if (res.status === 204) return null;
      const text = await res.text();
      if (!res.ok) throw new Error(method + ' ' + path + ' → ' + res.status + ' ' + text.slice(0, 200));
      return text ? JSON.parse(text) : null;
    }
    throw new Error('слишком много повторов: ' + path);
  }

  // Роли создаются один раз; если их переименовать или удалить на сервере — бот создаст заново
  let ensuring = null; // одна проверка ролей за раз, иначе при одновременном входе людей роли создадутся дважды
  const ensureRoles = () => ensuring || (ensuring = ensureRolesNow().finally(() => { ensuring = null; }));
  async function ensureRolesNow() {
    const have = await rest('GET', '/guilds/' + GUILD + '/roles');
    for (const [key, name, color, hoist] of ROLES) {
      let r = have.find((x) => x.name === name);
      if (!r) { r = await rest('POST', '/guilds/' + GUILD + '/roles', { name, color, hoist, mentionable: false, permissions: '0' }); log('бот ролей: создана роль ' + name); }
      // старый рубиновый цвет VIP меняем на фиолетовый; цвет, выставленный вручную, не трогаем
      else if (key === 'vip' && r.color === 0xe0115f) { await rest('PATCH', '/guilds/' + GUILD + '/roles/' + r.id, { color }); log('бот ролей: цвет роли ' + name + ' обновлён'); }
      st.roles[key] = r.id;
    }
  }
  function wanted(userId) {
    const w = new Set(['member']);
    if (OWNERS.has(userId)) w.add('owner');
    if (ADMINS.has(userId)) w.add('admin');
    if (getVip().has(userId)) w.add('vip');
    return w;
  }
  async function apply(member) {
    if (!member || !member.user || member.user.bot) return;
    const uid = member.user.id, cur = new Set(member.roles || []), want = wanted(uid);
    for (const [key] of ROLES) {
      const rid = st.roles[key]; if (!rid) continue;
      if (want.has(key) && !cur.has(rid)) { await rest('PUT', '/guilds/' + GUILD + '/members/' + uid + '/roles/' + rid); st.given++; }
      else if (!want.has(key) && cur.has(rid) && key !== 'member') await rest('DELETE', '/guilds/' + GUILD + '/members/' + uid + '/roles/' + rid);
    }
  }
  let syncing = false;
  async function syncAll() {
    if (syncing) return; syncing = true;
    try {
      await ensureRoles();
      let after = '0';
      for (;;) {
        const page = await rest('GET', '/guilds/' + GUILD + '/members?limit=1000&after=' + after);
        for (const m of page) { try { await apply(m); } catch (e) { log('бот ролей: ' + e.message); } }
        if (page.length < 1000) break;
        after = page[page.length - 1].user.id;
      }
      st.lastSync = Date.now(); st.error = '';
    } catch (e) { st.error = e.message; log('бот ролей: сверка не удалась: ' + e.message); }
    syncing = false;
  }

  // Шлюз Discord: нужен, чтобы узнать о входе нового участника сразу
  let ws = null, hb = 0, seq = null;
  async function connect() {
    try {
      const g = await rest('GET', '/gateway/bot');
      ws = new WebSocket(g.url + '/?v=10&encoding=json');
    } catch (e) { st.error = e.message; log('бот ролей: шлюз недоступен: ' + e.message); setTimeout(connect, 30000); return; }
    ws.onmessage = async (ev) => {
      const p = JSON.parse(ev.data);
      if (p.s != null) seq = p.s;
      if (p.op === 10) {
        clearInterval(hb);
        hb = setInterval(() => { try { ws.send(JSON.stringify({ op: 1, d: seq })); } catch {} }, p.d.heartbeat_interval);
        // GUILDS (1) + GUILD_MEMBERS (2, привилегированный: включить «Server Members Intent» в Developer Portal)
        ws.send(JSON.stringify({ op: 2, d: { token: TOKEN, intents: 1 | 2, properties: { os: 'linux', browser: 'crystaldiscord', device: 'crystaldiscord' } } }));
      } else if (p.op === 1) ws.send(JSON.stringify({ op: 1, d: seq }));
      else if (p.op === 7 || p.op === 9) { try { ws.close(4000); } catch {} }
      else if (p.op === 0) {
        if (p.t === 'READY') { st.connected = true; log('бот ролей: подключён как ' + p.d.user.username); syncAll(); }
        if (p.t === 'GUILD_MEMBER_ADD' && p.d.guild_id === GUILD) { try { await ensureRoles(); await apply(p.d); log('бот ролей: роли выданы ' + p.d.user.username); } catch (e) { log('бот ролей: ' + e.message); } }
      }
    };
    ws.onclose = (ev) => {
      st.connected = false; clearInterval(hb);
      if (ev.code === 4004) { st.error = 'неверный токен бота'; log('бот ролей: неверный токен — проверь DISCORD_BOT_TOKEN'); return; }
      if (ev.code === 4014) { st.error = 'не включён Server Members Intent'; log('бот ролей: включи «Server Members Intent» в Developer Portal → Bot'); }
      setTimeout(connect, 5000);
    };
    ws.onerror = () => {};
  }
  if (typeof WebSocket !== 'function') { log('бот ролей: нужен Node.js 22+ (нет встроенного WebSocket)'); st.error = 'нужен Node.js 22+'; return { status: () => st }; }
  connect();
  setInterval(syncAll, 5 * 60 * 1000);
  return { status: () => ({ on: st.on, connected: st.connected, startedAt: st.startedAt, lastSync: st.lastSync, given: st.given, error: st.error }), syncAll };
}

module.exports = { start };
