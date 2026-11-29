// Recly — servidor de contas e turmas (Cloudflare Worker + banco D1).
// Rotas usadas pelo app: /auth/start, /auth/verify, /me, /progress, /groups...
// Configuração (painel da Cloudflare):
//   D1 database  -> binding  DB
//   Secrets      -> HOOK (senha da URL do webhook da Kiwify), RESEND_KEY (envio de e-mails, resend.com)
//   Variáveis    -> ALLOW_ORIGIN = https://recly.com.br
//                   MAIL_FROM    = Recly <nao-responda@recly.com.br>
//                   GROUP_PRODUCT_IDS = id(s) do produto "Grupo privado" na Kiwify, separados por vírgula
//                   APP_URL      = https://recly.com.br/app/
//   Cron trigger -> "0 * * * *" (toda hora): lembretes no celular + (às 9h de Brasília) avisos e remoções por inatividade
//   Sincronização: tabelas sync/sync_meta/sync_dev são criadas sozinhas na primeira vez.
//   Lembretes: as chaves de notificação (VAPID) são geradas sozinhas na primeira vez; tabelas push/kv também.

const WARN_DAYS = 5, REMOVE_DAYS = 7, MAX_PRIVATE_MEMBERS = 100, TZ_OFFSET_H = -3;
const enc = new TextEncoder();
const norm = s => String(s || '').trim().toLowerCase();
const now = () => Date.now();
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const sha = async s => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const rand = (n, abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789') => { const u = crypto.getRandomValues(new Uint8Array(n)); return [...u].map(x => abc[x % abc.length]).join(''); };
const brDate = (ms = now()) => new Date(ms + TZ_OFFSET_H * 3600e3).toISOString().slice(0, 10); // dia em Brasília
function weekStart(ms = now()) { const d = new Date(ms + TZ_OFFSET_H * 3600e3); const dow = (d.getUTCDay() + 6) % 7; d.setUTCDate(d.getUTCDate() - dow); return d.toISOString().slice(0, 10); }
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s);

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const fail = (status, msg) => { throw new HttpError(status, msg); };

function cors(env, extra = {}) {
  return { 'Access-Control-Allow-Origin': env.ALLOW_ORIGIN || '*', 'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Max-Age': '86400', ...extra };
}
const json = (env, obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: cors(env, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }) });
const one = (env, sql, ...a) => env.DB.prepare(sql).bind(...a).first();
const all = async (env, sql, ...a) => (await env.DB.prepare(sql).bind(...a).all()).results || [];
const run = (env, sql, ...a) => env.DB.prepare(sql).bind(...a).run();

// ---------- e-mail ----------
async function sendMail(env, to, subject, text) {
  if (!env.RESEND_KEY) { if (env.DEV) (env.__mails = env.__mails || []).push({ to, subject, text }); return false; }
  const html = '<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;font-size:16px;line-height:1.5;color:#111">' +
    text.split('\n').map(l => l.trim() ? `<p style="margin:0 0 12px">${l.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])).replace(/(https:\/\/\S+)/g, '<a href="$1">$1</a>')}</p>` : '').join('') + '</div>';
  const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + env.RESEND_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ from: env.MAIL_FROM || 'Recly <nao-responda@recly.com.br>', to: [to], subject, text, html }) });
  return r.ok;
}

// ---------- limites de tentativas ----------
async function limit(env, key, max, windowSec) {
  const t = now(), row = await one(env, 'SELECT n, reset FROM rl WHERE k = ?', key);
  if (!row || row.reset < t) { await run(env, 'INSERT OR REPLACE INTO rl (k, n, reset) VALUES (?, 1, ?)', key, t + windowSec * 1000); return; }
  if (row.n >= max) fail(429, 'Muitas tentativas. Aguarde alguns minutos e tente de novo.');
  await run(env, 'UPDATE rl SET n = n + 1 WHERE k = ?', key);
}

// ---------- autenticação ----------
async function authStart(env, req, b) {
  const email = norm(b.email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 120) fail(400, 'Digite um e-mail válido.');
  const ip = req.headers.get('CF-Connecting-IP') || 'x';
  await limit(env, 'start:' + email, 5, 3600); await limit(env, 'startip:' + ip, 20, 3600);
  const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
  await run(env, 'INSERT OR REPLACE INTO codes (email, hash, exp, tries) VALUES (?, ?, ?, 0)', email, await sha(email + ':' + code), now() + 15 * 60e3);
  await sendMail(env, email, `${code} é o seu código do Recly`, `Seu código para entrar no Recly é: ${code}\nEle vale por 15 minutos. Se não foi você, ignore este e-mail.`);
  return env.DEV ? { ok: true, dev_code: code } : { ok: true };
}
async function authVerify(env, b) {
  const email = norm(b.email), code = String(b.code || '').replace(/\D/g, '');
  const row = await one(env, 'SELECT hash, exp, tries FROM codes WHERE email = ?', email);
  if (!row || row.exp < now()) fail(400, 'Código expirado. Peça um novo.');
  if (row.tries >= 5) fail(429, 'Muitas tentativas. Peça um novo código.');
  if (row.hash !== await sha(email + ':' + code)) { await run(env, 'UPDATE codes SET tries = tries + 1 WHERE email = ?', email); fail(400, 'Código incorreto.'); }
  await run(env, 'DELETE FROM codes WHERE email = ?', email);
  let u = await one(env, 'SELECT * FROM users WHERE email = ?', email);
  if (!u) {
    const id = rand(12, 'abcdefghijkmnpqrstuvwxyz23456789');
    await run(env, 'INSERT INTO users (id, email, nick, created, credits, last_active) VALUES (?, ?, NULL, ?, COALESCE((SELECT n FROM pending_credits WHERE email = ?), 0), NULL)', id, email, now(), email);
    await run(env, 'DELETE FROM pending_credits WHERE email = ?', email);
    u = await one(env, 'SELECT * FROM users WHERE id = ?', id);
  }
  const token = rand(40, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789');
  await run(env, 'INSERT INTO sessions (hash, uid, created) VALUES (?, ?, ?)', await sha(token), u.id, now());
  return { ok: true, token, user: publicMe(u) };
}
async function auth(env, req) {
  const t = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!t) fail(401, 'Entre na sua conta.');
  const s = await one(env, 'SELECT uid FROM sessions WHERE hash = ?', await sha(t));
  const u = s && await one(env, 'SELECT * FROM users WHERE id = ?', s.uid);
  if (!u) fail(401, 'Sessão expirada. Entre de novo.');
  u.__token = t; return u;
}
const publicMe = u => ({ id: u.id, email: u.email, nick: u.nick, credits: u.credits || 0 });

// ---------- apelido ----------
const BAD = /(porra|caralh|buceta|puta|fdp|merda|viad|cuzao|arrombad|piroca|pinto|xoxota|nazi|hitler)/i;
function checkNick(n) {
  n = String(n || '').trim().replace(/\s+/g, ' ');
  if (n.length < 3 || n.length > 20) fail(400, 'O apelido deve ter de 3 a 20 caracteres.');
  if (!/^[\p{L}\p{N} _.\-]+$/u.test(n)) fail(400, 'Use só letras, números, espaço, ponto, hífen ou _.');
  if (BAD.test(n.normalize('NFD').replace(/[̀-ͯ]/g, ''))) fail(400, 'Escolha outro apelido.');
  return n;
}
async function setNick(env, u, b) {
  const nick = checkNick(b.nick);
  const taken = await one(env, 'SELECT id FROM users WHERE lower(nick) = lower(?) AND id <> ?', nick, u.id);
  if (taken) fail(409, 'Esse apelido já está em uso. Tente outro.');
  await run(env, 'UPDATE users SET nick = ? WHERE id = ?', nick, u.id);
  return { ok: true, user: publicMe({ ...u, nick }) };
}

// ---------- progresso ----------
async function postProgress(env, u, b) {
  const days = Array.isArray(b.days) ? b.days.slice(-14) : [];
  const today = brDate(), stmts = [];
  let last = null;
  for (const d of days) {
    if (!isDate(d.date) || daysBetween(d.date, today) < -1 || daysBetween(d.date, today) > 30) continue;
    const n = Math.max(0, Math.min(5000, Math.floor(+d.n || 0))), ms = Math.max(0, Math.min(24 * 3600e3, Math.floor(+d.ms || 0)));
    stmts.push(env.DB.prepare('INSERT INTO progress (uid, date, n, ms) VALUES (?, ?, ?, ?) ON CONFLICT(uid, date) DO UPDATE SET n = MAX(n, excluded.n), ms = MAX(ms, excluded.ms)').bind(u.id, d.date, n, ms));
    if (n > 0 && (!last || d.date > last)) last = d.date;
  }
  const streak = Math.max(0, Math.min(5000, Math.floor(+b.streak || 0)));
  stmts.push(env.DB.prepare('UPDATE users SET streak = ? WHERE id = ?').bind(streak, u.id));
  if (last) {
    stmts.push(env.DB.prepare('UPDATE users SET last_active = MAX(COALESCE(last_active, ?), ?) WHERE id = ?').bind(last, last, u.id));
    stmts.push(env.DB.prepare('UPDATE members SET warned = 0 WHERE uid = ?').bind(u.id));
  }
  await env.DB.batch(stmts);
  return { ok: true };
}

// ---------- turmas ----------
const groupOut = (g, extra = {}) => ({ id: g.id, name: g.name, desc: g.desc || '', emoji: g.emoji || '📚', private: !!g.private, goal: g.goal, owner: g.owner === extra.uid, members: g.members ?? undefined, ...extra, uid: undefined });
function inactivity(m, u, today = brDate()) {
  const ref = u.last_active && u.last_active >= brDate(m.joined) ? u.last_active : brDate(m.joined);
  return daysBetween(ref, today);
}
async function listGroups(env, u) {
  const mine = await all(env, 'SELECT g.*, m.joined, (SELECT COUNT(*) FROM members x WHERE x.gid = g.id) AS members FROM groups g JOIN members m ON m.gid = g.id AND m.uid = ? ORDER BY g.private, g.name', u.id);
  const pub = await all(env, 'SELECT g.*, (SELECT COUNT(*) FROM members x WHERE x.gid = g.id) AS members FROM groups g WHERE g.private = 0 AND g.id NOT IN (SELECT gid FROM members WHERE uid = ?) ORDER BY g.name', u.id);
  const removed = await all(env, 'SELECT g.id, g.name, r.at FROM removals r JOIN groups g ON g.id = r.gid WHERE r.uid = ? AND r.seen = 0', u.id);
  if (removed.length) await run(env, 'UPDATE removals SET seen = 1 WHERE uid = ?', u.id);
  const ws = weekStart(), sum = {};
  for (const g of mine) {
    const r = await all(env, 'SELECT m.uid, us.nick, COALESCE(SUM(p.n), 0) AS week FROM members m JOIN users us ON us.id = m.uid LEFT JOIN progress p ON p.uid = m.uid AND p.date >= ? WHERE m.gid = ? GROUP BY m.uid ORDER BY week DESC, m.joined ASC', ws, g.id);
    const i = r.findIndex(x => x.uid === u.id), total = r.reduce((a, x) => a + x.week, 0);
    sum[g.id] = { myPos: i + 1, myWeek: i >= 0 ? r[i].week : 0, total, pct: g.goal ? Math.min(100, Math.round(total * 100 / g.goal)) : null, leader: r[0] && r[0].week > 0 ? r[0].nick : null, leaderWeek: r[0] ? r[0].week : 0 };
  }
  return {
    mine: mine.map(g => { const days = inactivity(g, u); return groupOut(g, { uid: u.id, inactiveDays: days, warn: g.owner !== u.id && days >= WARN_DAYS, ...sum[g.id] }); }),
    open: pub.map(g => groupOut(g, { uid: u.id })), removed: removed.map(r => ({ id: r.id, name: r.name })), me: publicMe(u),
  };
}
async function groupDetail(env, u, gid) {
  const g = await one(env, 'SELECT * FROM groups WHERE id = ?', gid); if (!g) fail(404, 'Turma não encontrada.');
  const mem = await one(env, 'SELECT * FROM members WHERE gid = ? AND uid = ?', gid, u.id);
  if (!mem && g.private) fail(403, 'Esta turma é privada.');
  const ws = weekStart(), rows = await all(env, `SELECT u.id, u.nick, u.streak, u.last_active, m.joined, COALESCE((SELECT SUM(p.n) FROM progress p WHERE p.uid = u.id AND p.date >= ?), 0) AS week,
      COALESCE((SELECT SUM(p.ms) FROM progress p WHERE p.uid = u.id AND p.date >= ?), 0) AS wms, COALESCE((SELECT n FROM progress p WHERE p.uid = u.id AND p.date = ?), 0) AS today
      FROM members m JOIN users u ON u.id = m.uid WHERE m.gid = ? ORDER BY week DESC, u.streak DESC, m.joined ASC LIMIT 500`, ws, ws, brDate(), gid);
  const total = rows.reduce((a, r) => a + r.week, 0);
  const daysG = await all(env, 'SELECT p.date, SUM(p.n) AS n, SUM(p.ms) AS ms FROM progress p JOIN members m ON m.uid = p.uid AND m.gid = ? WHERE p.date >= ? GROUP BY p.date', gid, ws);
  const daysMe = await all(env, 'SELECT date, n, ms FROM progress WHERE uid = ? AND date >= ?', u.id, ws);
  const pws = brDate(Date.parse(ws + 'T12:00:00Z') - 7 * 864e5 + 3 * 3600e3);
  const prev = await all(env, 'SELECT us.nick, SUM(p.n) AS week FROM members m JOIN users us ON us.id = m.uid JOIN progress p ON p.uid = m.uid AND p.date >= ? AND p.date < ? WHERE m.gid = ? GROUP BY m.uid HAVING week > 0 ORDER BY week DESC LIMIT 3', pws, ws, gid);
  const dates = [...Array(7).keys()].map(i => new Date(Date.parse(ws + 'T12:00:00Z') + i * 864e5).toISOString().slice(0, 10));
  const pick = (arr, d) => arr.find(x => x.date === d) || { n: 0, ms: 0 };
  return {
    days: dates.map(d => ({ date: d, group: pick(daysG, d).n || 0, me: pick(daysMe, d).n || 0, future: d > brDate() })),
    prev: prev.map(r => ({ nick: r.nick || 'Sem apelido', week: r.week })),
    totalMinutes: Math.round(rows.reduce((a, r) => a + r.wms, 0) / 60000),
    group: { ...groupOut({ ...g, members: rows.length }, { uid: u.id }), code: g.owner === u.id ? g.code : undefined, member: !!mem },
    week: { start: ws, total, goal: g.goal, pct: g.goal ? Math.min(100, Math.round(total * 100 / g.goal)) : null },
    ranking: rows.map((r, i) => ({ pos: i + 1, nick: r.nick || 'Sem apelido', week: r.week, minutes: Math.round(r.wms / 60000), today: r.today, streak: r.streak || 0, me: r.id === u.id, owner: r.id === g.owner, id: g.owner === u.id ? r.id : undefined })),
    me: mem ? { inactiveDays: inactivity(mem, u), warn: g.owner !== u.id && inactivity(mem, u) >= WARN_DAYS, removeIn: Math.max(0, REMOVE_DAYS - inactivity(mem, u)) } : null,
  };
}
async function joinGroup(env, u, gid, b) {
  if (!u.nick) fail(400, 'Escolha um apelido antes de entrar numa turma.');
  let g = gid ? await one(env, 'SELECT * FROM groups WHERE id = ?', gid) : await one(env, 'SELECT * FROM groups WHERE code = ?', String(b.code || '').trim().toUpperCase());
  if (!g) fail(404, gid ? 'Turma não encontrada.' : 'Código de convite inválido.');
  if (g.private && String(b.code || '').trim().toUpperCase() !== g.code) fail(403, 'Esta turma é privada: use o link de convite.');
  if (g.private) { const c = await one(env, 'SELECT COUNT(*) AS n FROM members WHERE gid = ?', g.id); if (c.n >= MAX_PRIVATE_MEMBERS) fail(403, 'Esta turma está cheia.'); }
  await run(env, 'INSERT OR IGNORE INTO members (gid, uid, joined, warned) VALUES (?, ?, ?, 0)', g.id, u.id, now());
  return { ok: true, id: g.id, name: g.name };
}
async function leaveGroup(env, u, gid) {
  const g = await one(env, 'SELECT * FROM groups WHERE id = ?', gid); if (!g) fail(404, 'Turma não encontrada.');
  if (g.owner === u.id) fail(400, 'Você é o dono desta turma. Para sair, exclua a turma.');
  await run(env, 'DELETE FROM members WHERE gid = ? AND uid = ?', gid, u.id); return { ok: true };
}
async function createGroup(env, u, b) {
  if (!u.nick) fail(400, 'Escolha um apelido antes de criar uma turma.');
  if ((u.credits || 0) < 1) fail(402, 'Para criar uma turma privada, compre o crédito na Loja.');
  const name = String(b.name || '').trim().replace(/\s+/g, ' ');
  if (name.length < 3 || name.length > 40) fail(400, 'O nome deve ter de 3 a 40 caracteres.');
  if (BAD.test(name.normalize('NFD').replace(/[̀-ͯ]/g, ''))) fail(400, 'Escolha outro nome.');
  const goal = Math.max(0, Math.min(1e6, Math.floor(+b.goal || 0))) || null, id = 'p' + rand(9, 'abcdefghijkmnpqrstuvwxyz23456789'), code = rand(8);
  const r = await run(env, 'UPDATE users SET credits = credits - 1 WHERE id = ? AND credits >= 1', u.id);
  if (r.meta && r.meta.changes === 0) fail(402, 'Crédito indisponível.');
  await env.DB.batch([
    env.DB.prepare('INSERT INTO groups (id, name, "desc", emoji, private, goal, owner, code, created) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)').bind(id, name, String(b.desc || '').slice(0, 140), String(b.emoji || '🔒').slice(0, 4), goal, u.id, code, now()),
    env.DB.prepare('INSERT INTO members (gid, uid, joined, warned) VALUES (?, ?, ?, 0)').bind(id, u.id, now()),
  ]);
  return { ok: true, id, code };
}
async function ownerOnly(env, u, gid) { const g = await one(env, 'SELECT * FROM groups WHERE id = ?', gid); if (!g || g.owner !== u.id) fail(403, 'Só o dono da turma pode fazer isso.'); return g; }
async function kick(env, u, gid, b) {
  const g = await ownerOnly(env, u, gid); if (b.uid === u.id) fail(400, 'Você não pode remover a si mesmo.');
  await run(env, 'DELETE FROM members WHERE gid = ? AND uid = ?', g.id, String(b.uid || '')); return { ok: true };
}
async function updateGroup(env, u, gid, b) {
  const g = await ownerOnly(env, u, gid);
  const name = b.name != null ? String(b.name).trim().replace(/\s+/g, ' ') : g.name;
  if (name.length < 3 || name.length > 40) fail(400, 'O nome deve ter de 3 a 40 caracteres.');
  const goal = b.goal != null ? (Math.max(0, Math.min(1e6, Math.floor(+b.goal || 0))) || null) : g.goal;
  const code = b.newCode ? rand(8) : g.code;
  await run(env, 'UPDATE groups SET name = ?, goal = ?, code = ? WHERE id = ?', name, goal, code, g.id); return { ok: true, code };
}
async function deleteGroup(env, u, gid) {
  const g = await ownerOnly(env, u, gid);
  await env.DB.batch([env.DB.prepare('DELETE FROM members WHERE gid = ?').bind(g.id), env.DB.prepare('DELETE FROM removals WHERE gid = ?').bind(g.id), env.DB.prepare('DELETE FROM groups WHERE id = ?').bind(g.id)]);
  return { ok: true };
}
async function deleteMe(env, u) {
  const owned = await all(env, 'SELECT id FROM groups WHERE owner = ?', u.id);
  const st = [];
  for (const g of owned) st.push(env.DB.prepare('DELETE FROM members WHERE gid = ?').bind(g.id), env.DB.prepare('DELETE FROM removals WHERE gid = ?').bind(g.id), env.DB.prepare('DELETE FROM groups WHERE id = ?').bind(g.id));
  for (const t of ['members', 'progress', 'removals', 'sessions']) st.push(env.DB.prepare(`DELETE FROM ${t} WHERE uid = ?`).bind(u.id));
  await ensureSync(env);
  for (const t of ['sync', 'sync_meta', 'sync_dev']) st.push(env.DB.prepare(`DELETE FROM ${t} WHERE uid = ?`).bind(u.id));
  st.push(env.DB.prepare('DELETE FROM users WHERE id = ?').bind(u.id));
  await env.DB.batch(st); return { ok: true };
}

// ---------- inatividade (roda pelo Cron) ----------
async function sweep(env) {
  const today = brDate(), app = env.APP_URL || 'https://recly.com.br/app/';
  const rows = await all(env, 'SELECT m.gid, m.uid, m.joined, m.warned, u.email, u.last_active, u.nick, g.name, g.owner FROM members m JOIN users u ON u.id = m.uid JOIN groups g ON g.id = m.gid');
  const out = { warned: 0, removed: 0 };
  const byUser = new Map();
  for (const r of rows) {
    if (r.owner === r.uid) continue;
    const days = inactivity(r, r, today);
    if (days >= REMOVE_DAYS) {
      await run(env, 'DELETE FROM members WHERE gid = ? AND uid = ?', r.gid, r.uid);
      await run(env, 'INSERT INTO removals (gid, uid, at, seen) VALUES (?, ?, ?, 0)', r.gid, r.uid, now());
      out.removed++; (byUser.get(r.uid) || byUser.set(r.uid, { email: r.email, warn: [], removed: [] }).get(r.uid)).removed.push(r.name);
    } else if (days >= WARN_DAYS && !r.warned) {
      await run(env, 'UPDATE members SET warned = 1 WHERE gid = ? AND uid = ?', r.gid, r.uid);
      out.warned++; (byUser.get(r.uid) || byUser.set(r.uid, { email: r.email, warn: [], removed: [] }).get(r.uid)).warn.push(r.name);
    }
  }
  for (const [, x] of byUser) {
    if (x.removed.length) await sendMail(env, x.email, 'Você saiu da sua turma no Recly', `Como você ficou ${REMOVE_DAYS} dias sem estudar, saiu de: ${x.removed.join(', ')}.\nSem problema: é só abrir o Recly, estudar e entrar de novo na turma com um toque.\n${app}`);
    else if (x.warn.length) await sendMail(env, x.email, 'Sua turma sente sua falta 📚', `Faz ${WARN_DAYS} dias que você não estuda no Recly. Se completar ${REMOVE_DAYS} dias, você sai de: ${x.warn.join(', ')}.\nEstude alguns cartões hoje para continuar no ranking.\n${app}`);
  }
  await run(env, 'DELETE FROM sessions WHERE created < ?', now() - 180 * 864e5);
  await run(env, 'DELETE FROM rl WHERE reset < ?', now());
  await run(env, 'DELETE FROM progress WHERE date < ?', brDate(now() - 120 * 864e5));
  return out;
}



// ---------- Sincronização entre aparelhos ----------
// Guarda só progresso (nunca o conteúdo dos baralhos). Tipos de registro:
//   log  -> k = "<aparelho>:<dia>"   revisões feitas naquele aparelho naquele dia (+ estado do cartão depois)
//   nb   -> k = "<guid>:<ord>"       anotação do caderno (texto; o cartão é mostrado a partir do baralho local)
//   ach  -> k = "u"                  conquistas desbloqueadas
//   pref -> k = "goal"               meta diária
// Cada gravação recebe um número de sequência por usuário; o aparelho pede "tudo depois do nº X".
const SYNC_KINDS = new Set(['log', 'nb', 'ach', 'pref']), SYNC_MAX_ROW = 1800000, SYNC_MAX_REQ = 4000000;
let syncReady = null;
function ensureSync(env) {
  if (!syncReady) syncReady = env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS sync (uid TEXT NOT NULL, kind TEXT NOT NULL, k TEXT NOT NULL, mod INTEGER NOT NULL, data TEXT, seq INTEGER NOT NULL, PRIMARY KEY (uid, kind, k))'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS sync_seq ON sync (uid, seq)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS sync_meta (uid TEXT PRIMARY KEY, seq INTEGER DEFAULT 0)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS sync_dev (uid TEXT NOT NULL, dev TEXT NOT NULL, name TEXT, last INTEGER, PRIMARY KEY (uid, dev))'),
  ]).catch(e => { syncReady = null; throw e; });
  return syncReady;
}
const devId = d => { d = String(d || ''); if (!/^[A-Za-z0-9]{8,32}$/.test(d)) fail(400, 'Aparelho inválido.'); return d; };
async function touchDev(env, u, dev, name) {
  await run(env, 'INSERT INTO sync_dev (uid, dev, name, last) VALUES (?, ?, ?, ?) ON CONFLICT(uid, dev) DO UPDATE SET name = COALESCE(excluded.name, sync_dev.name), last = excluded.last',
    u.id, dev, name ? String(name).slice(0, 40) : null, now());
}
async function syncPush(env, u, b) {
  await ensureSync(env);
  const dev = devId(b.dev), rows = Array.isArray(b.rows) ? b.rows : [];
  if (rows.length > 400) fail(413, 'Envie em partes menores.');
  let bytes = 0; const clean = [];
  for (const r of rows) {
    const kind = String(r.kind || ''), k = String(r.k || ''), mod = Math.floor(+r.mod || 0), data = typeof r.data === 'string' ? r.data : JSON.stringify(r.data ?? null);
    if (!SYNC_KINDS.has(kind) || !k || k.length > 120 || !(mod > 0) || data.length > SYNC_MAX_ROW) fail(400, 'Registro de sincronização inválido.');
    if (kind === 'log' && !k.startsWith(dev + ':')) fail(403, 'Cada aparelho só grava o próprio diário.');
    bytes += data.length + k.length; clean.push({ kind, k, mod, data });
  }
  if (bytes > SYNC_MAX_REQ) fail(413, 'Envie em partes menores.');
  await limit(env, 'sync:' + u.id, 600, 3600);
  const n = clean.length;
  if (n) await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO sync_meta (uid, seq) VALUES (?, 0)').bind(u.id),
    env.DB.prepare('UPDATE sync_meta SET seq = seq + ? WHERE uid = ?').bind(n, u.id),
    env.DB.prepare(`INSERT INTO sync (uid, kind, k, mod, data, seq)
      SELECT ?, json_extract(j.value, '$.kind'), json_extract(j.value, '$.k'), json_extract(j.value, '$.mod'), json_extract(j.value, '$.data'),
             (SELECT seq FROM sync_meta WHERE uid = ?) - ? + j.key + 1 FROM json_each(?) j WHERE true
      ON CONFLICT(uid, kind, k) DO UPDATE SET mod = excluded.mod, data = excluded.data, seq = excluded.seq WHERE excluded.mod >= sync.mod`).bind(u.id, u.id, n, JSON.stringify(clean)),
  ]);
  await touchDev(env, u, dev, b.name);
  const m = await one(env, 'SELECT seq FROM sync_meta WHERE uid = ?', u.id);
  return { ok: true, seq: m ? m.seq : 0, saved: n };
}
async function syncPull(env, u, url) {
  await ensureSync(env);
  const dev = devId(url.searchParams.get('dev')), since = Math.max(0, parseInt(url.searchParams.get('since') || '0', 10) || 0);
  const LIM = 80;
  const m = await one(env, 'SELECT seq FROM sync_meta WHERE uid = ?', u.id), top = m ? m.seq : 0; // lido antes: nada se perde se outro aparelho gravar agora
  const rows = await all(env, `SELECT kind, k, mod, data, seq FROM sync WHERE uid = ? AND seq > ? AND seq <= ? AND NOT (kind = 'log' AND substr(k, 1, ?) = ?) ORDER BY seq LIMIT ${LIM}`, u.id, since, top, dev.length + 1, dev + ':');
  const more = rows.length === LIM;
  const out = { rows, more, seq: more ? rows[rows.length - 1].seq : Math.max(top, since) };
  if (!since || url.searchParams.get('devices')) out.devices = (await all(env, 'SELECT dev, name, last FROM sync_dev WHERE uid = ? ORDER BY last DESC LIMIT 10', u.id)).map(d => ({ ...d, me: d.dev === dev }));
  await touchDev(env, u, dev, url.searchParams.get('name'));
  return out;
}
async function syncWipe(env, u) {
  await ensureSync(env);
  await env.DB.batch(['sync', 'sync_meta', 'sync_dev'].map(t => env.DB.prepare(`DELETE FROM ${t} WHERE uid = ?`).bind(u.id)));
  return { ok: true };
}

// ---------- Lembretes (Web Push) ----------
// Padrão Web Push (RFC 8030/8291/8292). As chaves VAPID são criadas pelo próprio servidor na
// primeira vez e guardadas no D1 — nada para configurar. O app manda só: assinatura do aparelho,
// fuso, horário escolhido e um resumo (cartões pendentes, sequência, último dia de estudo).
const PUSH_HOSTS = /^(fcm\.googleapis\.com|android\.googleapis\.com|updates\.push\.services\.mozilla\.com|push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com|[a-z0-9-]+\.push\.apple\.com)$/i;
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => { s = String(s).replace(/-/g, '+').replace(/_/g, '/'); const bin = atob(s + '='.repeat((4 - s.length % 4) % 4)); return Uint8Array.from(bin, c => c.charCodeAt(0)); };
const cat = (...arrs) => { const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0)); let o = 0; for (const a of arrs) { out.set(a, o); o += a.length; } return out; };
let pushReady = null;
function ensurePush(env) {
  if (!pushReady) pushReady = env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS push (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, tz TEXT, hour INTEGER DEFAULT 19, streak INTEGER DEFAULT 1, state TEXT, sent_day TEXT, sent_streak TEXT, fails INTEGER DEFAULT 0, created INTEGER, updated INTEGER)'),
  ]).catch(e => { pushReady = null; throw e; });
  return pushReady;
}
async function vapid(env) {
  await ensurePush(env);
  let row = await one(env, "SELECT v FROM kv WHERE k = 'vapid'");
  if (!row) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey), pub = b64u(await crypto.subtle.exportKey('raw', kp.publicKey));
    await run(env, "INSERT OR IGNORE INTO kv (k, v) VALUES ('vapid', ?)", JSON.stringify({ jwk, pub }));
    row = await one(env, "SELECT v FROM kv WHERE k = 'vapid'");
  }
  const v = JSON.parse(row.v);
  if (!v.key) v.key = await crypto.subtle.importKey('jwk', v.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  return v;
}
async function vapidAuth(env, endpoint) {
  const v = await vapid(env), aud = new URL(endpoint).origin;
  const head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64u(enc.encode(JSON.stringify({ aud, exp: Math.floor(now() / 1000) + 12 * 3600, sub: env.PUSH_SUBJECT || 'https://recly.com.br' })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, v.key, enc.encode(head + '.' + body));
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${v.pub}`;
}
async function hkdf(salt, ikm, info, bytes) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, bytes * 8));
}
/** Criptografa a mensagem para o aparelho (RFC 8291, aes128gcm). `fixed` só é usado em testes. */
async function encryptPush(sub, text, fixed = {}) {
  const uaPub = unb64u(sub.p256dh), authSecret = unb64u(sub.auth);
  const as = fixed.as || await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, cat(enc.encode('WebPush: info\0'), uaPub, asPub), 32);
  const salt = fixed.salt || crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, cat(enc.encode(text), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]); // 4096
  return cat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}
/** Envia uma notificação. Retorna 'ok' | 'gone' | 'fail'. */
async function sendPush(env, sub, msg, { ttl = 6 * 3600, topic } = {}) {
  const body = await encryptPush(sub, JSON.stringify(msg));
  const headers = { Authorization: await vapidAuth(env, sub.endpoint), TTL: String(ttl), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', Urgency: 'normal' };
  if (topic) headers.Topic = topic;
  let r; try { r = await (env.__pushFetch || fetch)(sub.endpoint, { method: 'POST', headers, body }); } catch (e) { return 'fail'; }
  if (r.status === 404 || r.status === 410) { await run(env, 'DELETE FROM push WHERE endpoint = ?', sub.endpoint); return 'gone'; }
  if (r.status >= 200 && r.status < 300) { await run(env, 'UPDATE push SET fails = 0 WHERE endpoint = ?', sub.endpoint); return 'ok'; }
  await run(env, 'UPDATE push SET fails = fails + 1 WHERE endpoint = ?', sub.endpoint);
  await run(env, 'DELETE FROM push WHERE endpoint = ? AND fails >= 6', sub.endpoint);
  return 'fail';
}
function localNow(tz, ms = now()) {
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
    return { date: `${p.year}-${p.month}-${p.day}`, hour: +p.hour % 24 };
  } catch (e) { return { date: brDate(ms), hour: new Date(ms + TZ_OFFSET_H * 3600e3).getUTCHours() }; }
}
const addDays = (date, n) => new Date(Date.parse(date) + n * 864e5).toISOString().slice(0, 10);
function cleanState(s) {
  s = s && typeof s === 'object' ? s : {};
  const pend = Array.isArray(s.pend) ? s.pend.slice(0, 7).map(x => Math.max(0, Math.min(99999, x | 0))) : [];
  return { date: isDate(s.date) ? s.date : null, pend, last: isDate(s.last) ? s.last : null, streak: Math.max(0, Math.min(5000, s.streak | 0)), goal: Math.max(0, Math.min(9999, s.goal | 0)) };
}
function readSub(b) {
  const sub = b.sub || b.subscription || {}, endpoint = String(sub.endpoint || b.endpoint || '');
  let host = ''; try { const u = new URL(endpoint); if (u.protocol !== 'https:') fail(400, 'Assinatura inválida.'); host = u.hostname; } catch (e) { if (e instanceof HttpError) throw e; fail(400, 'Assinatura inválida.'); }
  if (!PUSH_HOSTS.test(host) || endpoint.length > 1000) fail(400, 'Serviço de notificação não suportado.');
  return { endpoint, p256dh: String((sub.keys || {}).p256dh || ''), auth: String((sub.keys || {}).auth || '') };
}
const validTz = tz => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return String(tz).slice(0, 60); } catch (e) { return 'America/Sao_Paulo'; } };
async function pushSubscribe(env, req, b) {
  await ensurePush(env);
  const s = readSub(b);
  if (unb64u(s.p256dh).length !== 65 || unb64u(s.auth).length < 16) fail(400, 'Assinatura inválida.');
  await limit(env, 'pushsub:' + (req.headers.get('CF-Connecting-IP') || 'x'), 30, 3600);
  const hour = Math.max(0, Math.min(23, b.hour | 0)), streak = b.streak === false ? 0 : 1, tz = validTz(b.tz), st = JSON.stringify(cleanState(b.state));
  await run(env, `INSERT INTO push (endpoint, p256dh, auth, tz, hour, streak, state, fails, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, tz = excluded.tz, hour = excluded.hour, streak = excluded.streak, state = excluded.state, fails = 0, updated = excluded.updated`,
    s.endpoint, s.p256dh, s.auth, tz, hour, streak, st, now(), now());
  return { ok: true };
}
async function pushState(env, b) {
  await ensurePush(env);
  const s = readSub(b);
  const r = await run(env, 'UPDATE push SET state = ?, tz = ?, updated = ? WHERE endpoint = ?', JSON.stringify(cleanState(b.state)), validTz(b.tz), now(), s.endpoint);
  return { ok: true, known: !!(r.meta && r.meta.changes) };
}
async function pushUnsubscribe(env, b) { await ensurePush(env); const s = readSub(b); await run(env, 'DELETE FROM push WHERE endpoint = ?', s.endpoint); return { ok: true }; }
async function pushTest(env, b) {
  await ensurePush(env);
  const s = readSub(b);
  await limit(env, 'pushtest:' + s.endpoint.slice(-40), 5, 3600);
  const sub = await one(env, 'SELECT * FROM push WHERE endpoint = ?', s.endpoint);
  if (!sub) fail(404, 'Ative os lembretes primeiro.');
  const h = String(sub.hour).padStart(2, '0');
  const r = await sendPush(env, sub, { title: 'Lembretes ativados ✅', body: `Pronto! O Recly vai te lembrar de revisar todo dia às ${h}h.`, tag: 'recly-test', url: './' }, { ttl: 600 });
  if (r !== 'ok') fail(502, 'Não foi possível entregar a notificação de teste. Tente de novo em instantes.');
  return { ok: true };
}
const DAILY_COPY = {
  streak: [['🔥 Sequência de {s} dias', '{n} para hoje. Não deixe o fogo apagar!'], ['🔥 {s} dias seguidos', 'Hoje tem {n} te esperando. Bora manter o ritmo?'], ['🔥 Você está há {s} dias firme', 'Faltam só os cartões de hoje: {n}.']],
  due: [['📚 Hora de revisar', 'Você tem {n} para hoje. Leva só alguns minutos.'], ['🧠 Sua memória agradece', '{n} esperando revisão. Que tal agora?'], ['🎯 Um passo por dia', '{n} para hoje. Constância vence o edital.']],
  streak0: [['🔥 {s} dias seguidos', 'Faça uma revisão rápida hoje para manter a sequência.']],
  generic: [['📚 Que tal revisar hoje?', 'Alguns minutos por dia fazem a matéria grudar de vez.'], ['🎯 Seu concurso não espera', 'Abra o Recly e faça uma revisão rápida.']],
};
const cardsTxt = n => n == null ? 'cartões' : n === 1 ? '1 cartão' : `${n.toLocaleString('pt-BR')} cartões`;
/** Decide se e o que enviar para uma assinatura nesta hora. Exportada para testes. */
function planReminder(sub, ms = now()) {
  const st = cleanState(JSON.parse(sub.state || '{}')), { date, hour } = localNow(sub.tz, ms);
  const studied = st.last === date;
  if (studied) return null;
  const alive = st.last && st.last === addDays(date, -1) && st.streak >= 2;   // sequência ainda em pé, termina hoje
  const idle = st.last ? daysBetween(st.last, date) : null;
  let n = null; if (st.date) { const i = daysBetween(st.date, date); if (i >= 0 && i < st.pend.length) n = st.pend[i]; }
  const seed = Math.floor(Date.parse(date) / 864e5);
  const fill = (t, x) => t.replace('{s}', st.streak).replace('{n}', cardsTxt(x));
  if (hour === sub.hour && sub.sent_day !== date) {
    if (idle !== null && idle > 60) return null;                 // parou de usar: não insiste
    if (idle !== null && idle > 14 && idle % 7) return null;      // sumido: só 1 lembrete por semana
    if (n === 0 && !alive) return null;                           // nada pendente: não incomoda
    const kind = alive ? (n ? 'streak' : 'streak0') : n ? 'due' : 'generic', c = DAILY_COPY[kind][seed % DAILY_COPY[kind].length];
    return { kind: 'daily', date, msg: { title: fill(c[0], n), body: fill(c[1], n), tag: 'recly-daily', url: './' } };
  }
  if (sub.streak && alive && hour === 21 && sub.hour !== 21 && sub.sent_streak !== date) {
    return { kind: 'streak', date, msg: { title: `⏰ Sua sequência de ${st.streak} dias acaba hoje`, body: n ? `Faça uma revisão rápida (${cardsTxt(n)}) para não perder.` : 'Uma revisão rápida já mantém a sequência.', tag: 'recly-streak', url: './' } };
  }
  return null;
}
async function remind(env, ms = now()) {
  await ensurePush(env);
  const subs = await all(env, 'SELECT * FROM push');
  const out = { checked: subs.length, sent: 0, gone: 0 };
  for (const sub of subs) {
    const p = planReminder(sub, ms); if (!p) continue;
    await run(env, p.kind === 'daily' ? 'UPDATE push SET sent_day = ? WHERE endpoint = ?' : 'UPDATE push SET sent_streak = ? WHERE endpoint = ?', p.date, sub.endpoint);
    const r = await sendPush(env, sub, p.msg, { ttl: 3 * 3600, topic: p.msg.tag });
    if (r === 'ok') out.sent++; else if (r === 'gone') out.gone++;
  }
  return out;
}

// ---------- Kiwify: compra do "Grupo privado" ----------
function parseKiwify(p) {
  const ev = norm(p.webhook_event_type || p.event || p.trigger), st = norm(p.order_status);
  const revoked = /reembols|refund|chargeback/.test(ev) || /refund|chargeback|reembols/.test(st);
  const approved = !revoked && (/aprovad|approved|paid/.test(ev) || st === 'paid' || st === 'approved');
  const prod = p.Product || p.product || {};
  return { approved, revoked, pid: String(prod.product_id || prod.id || p.product_id || '').trim(), email: norm((p.Customer || p.customer || {}).email || p.email), order: String(p.order_id || p.id || p.order_ref || '').trim() };
}
async function webhook(env, req, url) {
  if (!env.HOOK || url.searchParams.get('k') !== env.HOOK) fail(403, 'forbidden');
  let p; try { p = await req.json(); } catch (e) { fail(400, 'json'); }
  const o = parseKiwify(p), allowed = String(env.GROUP_PRODUCT_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
  await run(env, 'INSERT INTO hooklog (at, ev, pid, email, approved, revoked) VALUES (?, ?, ?, ?, ?, ?)', now(), String(p.webhook_event_type || p.order_status || ''), o.pid, o.email.replace(/^(.).*(@.*)$/, '$1***$2'), o.approved ? 1 : 0, o.revoked ? 1 : 0);
  if (!o.email || !o.order || (allowed.length && !allowed.includes(o.pid))) return { ok: true, ignored: true };
  const seen = await one(env, 'SELECT status FROM orders WHERE id = ?', o.order);
  const delta = o.approved && (!seen || seen.status !== 'ok') ? 1 : o.revoked && seen && seen.status === 'ok' ? -1 : 0;
  if (!delta) return { ok: true, ignored: true };
  await run(env, 'INSERT OR REPLACE INTO orders (id, email, status, at) VALUES (?, ?, ?, ?)', o.order, o.email, delta > 0 ? 'ok' : 'revoked', now());
  const u = await one(env, 'SELECT id FROM users WHERE email = ?', o.email);
  if (u) await run(env, 'UPDATE users SET credits = MAX(0, credits + ?) WHERE id = ?', delta, u.id);
  else await run(env, 'INSERT INTO pending_credits (email, n) VALUES (?, MAX(0, ?)) ON CONFLICT(email) DO UPDATE SET n = MAX(0, n + ?)', o.email, delta, delta);
  if (delta > 0) await sendMail(env, o.email, 'Seu crédito para criar uma turma no Recly', `Obrigado pela compra! Abra o Recly, vá em Turmas, entre com este e-mail (${o.email}) e toque em "Criar turma privada".\n${env.APP_URL || 'https://recly.com.br/app/'}`);
  return { ok: true, credit: delta };
}

// ---------- roteador ----------
export default {
  async fetch(req, env) {
    const url = new URL(req.url), p = url.pathname.replace(/\/+$/, '') || '/', M = req.method;
    if (M === 'OPTIONS') return new Response(null, { status: 204, headers: cors(env) });
    try {
      const body = async () => { try { return await req.json(); } catch (e) { return {}; } };
      if (p === '/' && M === 'GET') return json(env, { ok: true, service: 'recly-turmas' });
      if (p === '/auth/start' && M === 'POST') return json(env, await authStart(env, req, await body()));
      if (p === '/auth/verify' && M === 'POST') return json(env, await authVerify(env, await body()));
      if (p === '/webhook' && M === 'POST') return json(env, await webhook(env, req, url));
      if (p === '/log' && M === 'GET') { if (!env.HOOK || url.searchParams.get('k') !== env.HOOK) fail(403, 'forbidden'); return json(env, { events: await all(env, 'SELECT * FROM hooklog ORDER BY at DESC LIMIT 30') }); }
      if (p === '/push/key' && M === 'GET') return json(env, { key: (await vapid(env)).pub });
      if (p === '/push/subscribe' && M === 'POST') return json(env, await pushSubscribe(env, req, await body()));
      if (p === '/push/state' && M === 'POST') return json(env, await pushState(env, await body()));
      if (p === '/push/unsubscribe' && M === 'POST') return json(env, await pushUnsubscribe(env, await body()));
      if (p === '/push/test' && M === 'POST') return json(env, await pushTest(env, await body()));
      const u = await auth(env, req);
      if (p === '/me' && M === 'GET') return json(env, await listGroups(env, u));
      if (p === '/me' && M === 'POST') return json(env, await setNick(env, u, await body()));
      if (p === '/me' && M === 'DELETE') return json(env, await deleteMe(env, u));
      if (p === '/logout' && M === 'POST') { await run(env, 'DELETE FROM sessions WHERE hash = ?', await sha(u.__token)); return json(env, { ok: true }); }
      if (p === '/progress' && M === 'POST') return json(env, await postProgress(env, u, await body()));
      if (p === '/sync/push' && M === 'POST') return json(env, await syncPush(env, u, await body()));
      if (p === '/sync/pull' && M === 'GET') return json(env, await syncPull(env, u, url));
      if (p === '/sync' && M === 'DELETE') return json(env, await syncWipe(env, u));
      if (p === '/groups' && M === 'POST') return json(env, await createGroup(env, u, await body()));
      if (p === '/join' && M === 'POST') return json(env, await joinGroup(env, u, null, await body()));
      const m = /^\/groups\/([\w-]{1,20})(?:\/(join|leave|kick|update))?$/.exec(p);
      if (m) {
        const [, gid, act] = m;
        if (!act && M === 'GET') return json(env, await groupDetail(env, u, gid));
        if (!act && M === 'DELETE') return json(env, await deleteGroup(env, u, gid));
        if (act === 'join' && M === 'POST') return json(env, await joinGroup(env, u, gid, await body()));
        if (act === 'leave' && M === 'POST') return json(env, await leaveGroup(env, u, gid));
        if (act === 'kick' && M === 'POST') return json(env, await kick(env, u, gid, await body()));
        if (act === 'update' && M === 'POST') return json(env, await updateGroup(env, u, gid, await body()));
      }
      fail(404, 'not found');
    } catch (e) {
      if (e instanceof HttpError) return json(env, { error: e.message }, e.status);
      console.log(e && e.stack); return json(env, { error: 'Erro no servidor. Tente de novo.' }, 500);
    }
  },
  // Cron "0 * * * *" (toda hora): lembretes; às 12h UTC (9h de Brasília) também a limpeza das turmas.
  // (Se ainda existir o cron antigo "0 12 * * *", ele continua fazendo só a limpeza.)
  async scheduled(event, env, ctx) {
    const hr = new Date(event.scheduledTime || now()).getUTCHours();
    if (event.cron === '0 12 * * *') { ctx.waitUntil(sweep(env)); return; }
    ctx.waitUntil((async () => { if (hr === 12) await sweep(env); await remind(env, event.scheduledTime || now()); })());
  },
  _sweep: sweep, _remind: remind, _plan: planReminder, _encrypt: encryptPush, _vapid: vapid, // testes
};
