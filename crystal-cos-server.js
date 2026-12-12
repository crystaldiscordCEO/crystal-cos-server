'use strict';
// Сервер синхронизации косметики CrystalDiscord (плагин RealCosmetics).
// Без зависимостей: нужен только Node.js 18+.
// Запуск:  node crystal-cos-server.js   (GROUP_KEY не нужен: мод сам синхронизирует всех пользователей)
// Переменные: PORT (по умолчанию 8787), GROUP_KEY (пароль группы, очень желательно), DATA_FILE (где хранить профили).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 8787; // хостинги обычно сами задают PORT
const KEY = process.env.GROUP_KEY || '';
const MAX_USERS = Number(process.env.MAX_USERS) || 50000;
// VIP-пользователи: ID Discord через запятую в переменной окружения VIP_IDS (в Render: Environment).
// Переменные окружения не стираются, когда бесплатный сервер засыпает, в отличие от файлов.
const VIP = new Set(String(process.env.VIP_IDS || '').split(/[\s,;]+/).filter((x) => /^\d{17,20}$/.test(x)));
console.log('VIP-пользователей: ' + VIP.size);
const FILE = process.env.DATA_FILE || path.join(__dirname, 'profiles.json');
const BADGE_BAN = new Set(String(process.env.BADGE_BAN_IDS || '').split(/[\s,;]+/).filter((x) => /^\d{17,20}$/.test(x)));
const BADGE_URL_RE = /^https:\/\/(files\.catbox\.moe|i\.imgur\.com)\/[\w\-.%]{1,120}\.(png|gif|webp|jpe?g)$/i;
function cleanBadge(b) {
  if (!b || typeof b !== 'object') return null;
  const label = String(b.label == null ? '' : b.label).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 32);
  const url = String(b.url == null ? '' : b.url).slice(0, 200);
  if (!label || !BADGE_URL_RE.test(url)) return null;
  return { label, url };
}


let db = { profiles: {}, secrets: {} };
try { db = Object.assign(db, JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch {}
let saveTimer = 0;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, FILE);
  }, 500);
}

// Та же проверка, что и в плагине: на сервер попадают только известные поля
const RE = { sku: /^\d{0,22}$/, asset: /^[\w\-/.]{1,160}$/, icon: /^[a-f0-9]{32}$/i, id: /^\d{1,22}$/ };
const str = (v, n) => String(v == null ? '' : v).slice(0, n);
const MEDIA_RE = /^https:\/\/(files\.catbox\.moe|i\.imgur\.com|cdn\.discordapp\.com|media\.discordapp\.net)\/[\w\-./%?=&~]{1,250}$/;
function clean(d) {
  if (!d || typeof d !== 'object') return {};
  const o = {};
  if (d.deco && RE.asset.test(str(d.deco.asset, 200)) && RE.sku.test(str(d.deco.skuId, 30)))
    o.deco = { asset: str(d.deco.asset, 160), skuId: str(d.deco.skuId, 22) };
  if (d.plate && RE.asset.test(str(d.plate.asset, 200)) && RE.sku.test(str(d.plate.skuId, 30)))
    o.plate = { asset: str(d.plate.asset, 160), skuId: str(d.plate.skuId, 22), label: str(d.plate.label, 80), palette: str(d.plate.palette, 40).replace(/[^\w-]/g, '') };
  if (d.fx && RE.id.test(str(d.fx.id, 30)))
    o.fx = { id: str(d.fx.id, 22), skuId: RE.sku.test(str(d.fx.skuId, 30)) ? str(d.fx.skuId, 22) : '' };
  if (Array.isArray(d.badges)) {
    const b = d.badges.slice(0, 40).filter((x) => x && RE.icon.test(str(x.icon, 40)))
      .map((x) => {
        const o2 = { id: str(x.id, 40).replace(/[^\w-]/g, '') || 'crystal_' + str(x.icon, 8), description: str(x.description, 80), icon: str(x.icon, 32) };
        const su = str(x.simple_icon_url, 200);
        if (/^https:\/\/cdn\.discordapp\.com\/assets\/content\/[0-9a-f]{64}\.(svg|png)$/.test(su)) o2.simple_icon_url = su;
        return o2;
      });
    if (b.length) o.badges = b;
  }
  const nick = str(d.nick, 64).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 32);
  if (nick) o.nick = nick;
  if (typeof d.bio === 'string') { const bio = d.bio.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').slice(0, 190); if (bio.trim()) o.bio = bio; }
  if (d.nameStyle && typeof d.nameStyle === 'object') {
    const n = d.nameStyle, int = (v) => (Number.isInteger(+v) && +v >= 0 && +v < 2 ** 32 ? +v : null);
    const ns = { fontId: int(n.fontId), effectId: int(n.effectId), colors: (Array.isArray(n.colors) ? n.colors : []).slice(0, 2).map(int).filter((x) => x != null) };
    if (ns.fontId != null || ns.effectId != null || ns.colors.length) o.nameStyle = ns;
  }
  // Свой аватар и баннер (мод 1.14+): только ссылки на картинки с известных хостингов
  if (MEDIA_RE.test(str(d.avatar, 300))) o.avatar = str(d.avatar, 300);
  if (MEDIA_RE.test(str(d.banner, 300))) o.banner = str(d.banner, 300);
  // VIP сам выключил свой значок (мод 1.23+)
  if (d.vipHidden === true) o.vipHidden = true;
  return o;
}

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const keyOk = (req) => {
  if (!KEY) return true;
  const a = Buffer.from(sha(String(req.headers['x-group-key'] || ''))), b = Buffer.from(sha(KEY));
  return crypto.timingSafeEqual(a, b);
};
const hits = new Map();
const limited = (ip) => {
  const now = Date.now(), h = (hits.get(ip) || []).filter((t) => now - t < 60000);
  h.push(now); hits.set(ip, h);
  return h.length > 30;
};
const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && url.pathname === '/') return send(res, 200, { ok: true, name: 'crystal-cos-server', rolesBot: bot.status() });
  if (!keyOk(req)) return send(res, 401, { error: 'wrong group key' });

  if (req.method === 'GET' && url.pathname === '/profiles') return send(res, 200, { profiles: db.profiles, vip: [...VIP], badgeBan: [...BADGE_BAN], at: Date.now() });

  if (req.method === 'POST' && url.pathname === '/profile') {
    if (limited(req.socket.remoteAddress)) return send(res, 429, { error: 'too many requests' });
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 20000) req.destroy(); });
    req.on('end', () => {
      let j; try { j = JSON.parse(body); } catch { return send(res, 400, { error: 'bad json' }); }
      const id = String(j.userId || ''), secret = String(j.secret || '');
      if (!/^\d{17,20}$/.test(id) || !/^[a-f0-9]{64}$/.test(secret)) return send(res, 400, { error: 'bad id or secret' });
      // Первый, кто записал профиль для этого ID, получает его. Дальше менять может только он (по секрету).
      const h = sha(secret);
      if (db.secrets[id] && db.secrets[id] !== h) return send(res, 403, { error: 'this id belongs to another secret' });
      if (!db.secrets[id] && Object.keys(db.secrets).length >= MAX_USERS) return send(res, 507, { error: 'server is full' });
      db.secrets[id] = h;
      const data = clean(j.data);
      const cb = j.data && VIP.has(id) && !BADGE_BAN.has(id) ? cleanBadge(j.data.customBadge) : null;
      if (cb) data.customBadge = cb;
      if (j.data == null || !Object.keys(data).length) delete db.profiles[id]; else db.profiles[id] = data;
      save();
      send(res, 200, { ok: true });
    });
    return;
  }
  send(res, 404, { error: 'not found' });
}).listen(PORT, () => console.log('crystal-cos-server: порт ' + PORT));

// Бот ролей на Discord-сервере CrystalDiscord (Owner / Admin / VIP / Member). Включается переменной DISCORD_BOT_TOKEN.
const bot = require('./discord-roles').start({ getVip: () => VIP });
// Бесплатный Render засыпает без входящих запросов, а боту нужно быть на связи: раз в 10 минут стучимся сами к себе
if (process.env.DISCORD_BOT_TOKEN && process.env.RENDER_EXTERNAL_URL) setInterval(() => { fetch(process.env.RENDER_EXTERNAL_URL).catch(() => {}); }, 10 * 60 * 1000);
