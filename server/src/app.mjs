// The signaling server: creates rooms, checks passwords and relays the connection data.
// The video never goes through here.
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { Admin, goodPassword } from './admin.mjs';
import { openBackup, sealBackup } from './backup.mjs';
import { ROOT } from './config.mjs';
import { CopyKey } from './copy-key.mjs';
import { emptyData, Groups } from './groups.mjs';
import { RateLimiter } from './limits.mjs';
import { RoomLimits } from './room-limits.mjs';
import { checkPassword, cleanName, hashPassword, isRoomCode, readShortCode, RoomError, Rooms } from './rooms.mjs';
import { loadStatic, sendStatic } from './static.mjs';
import { Store } from './store.mjs';
import { Tokens } from './token.mjs';
import { attachWake } from './wake.mjs';

/** Origin of the interface inside the app (app/main.mjs). */
export const APP_ORIGIN = 'app://ghostseat';

const MAX_BODY = 256 * 1024;
/** Only for the owner, who is signed in, restoring a copy of the groups. */
const MAX_BACKUP = 16 * 1024 * 1024;
const TOKEN_AGE = 24 * 3600_000;
const MAX_PASSWORD = 64;

/** Up to 0.5 the app only understands these, in `error`. They can go once nobody uses it anymore. */
const LEGACY = {
  name_missing: 'falta_nome', room_not_found: 'sala_nao_existe', code_not_found: 'codigo_nao_existe', password_needed: 'precisa_senha', // english-ok
  wrong_password: 'senha_errada', room_full: 'sala_cheia', too_many_rooms: 'muitas_salas', slow_down: 'devagar', // english-ok
  create_code_needed: 'precisa_codigo', keyword_needed: 'precisa_codigo', removed: 'removido', no_access: 'removido', room_ended: 'sala_acabou', bad_token: 'comprovante_invalido', // english-ok
};

export function createApp(config, { now = Date.now, web = join(ROOT, 'web') } = {}) {
  const boot = randomBytes(6).toString('base64url');
  const startedAt = now();
  const tokens = new Tokens(config.secret);
  const limiter = new RateLimiter({ now });
  const files = loadStatic(web);
  // Without a data folder (tests), everything stays in memory.
  const keep = (name) => (config.data ? new Store(join(config.data, name)) : { read: (d) => d, write() {} });
  const [groupStore, adminStore, beforeStore, copyKeyStore, limitStore] = ['groups.json', 'admin.json', 'groups-before-restore.json', 'copy-key.json', 'limits.json'].map(keep);
  const limits = new RoomLimits({ saved: limitStore.read(null), save: (v) => limitStore.write(v), standard: { rooms: config.maxRooms, members: config.maxMembers } });
  const rooms = new Rooms({ now, maxRooms: limits.now.rooms, maxMembers: limits.now.members });
  const data = groupStore.read(emptyData());
  const groups = new Groups({ data, save: () => groupStore.write(data), tokens: new Tokens(`${config.secret}:groups`), secret: config.secret, now });
  const saved = adminStore.read(null);
  // Without a key of the owner's choice, a new one at each start, until there is a password.
  const setupKey = saved || config.setupDigest ? '' : randomBytes(24).toString('base64url');
  const setupDigest = setupKey ? createHash('sha256').update(setupKey).digest('hex') : config.setupDigest;
  const admin = new Admin({ saved, save: (v) => adminStore.write(v), tokens: new Tokens(`${config.secret}:admin`), setupDigest, now });
  const copyKey = new CopyKey({ saved: copyKeyStore.read(null), save: (v) => copyKeyStore.write(v), tokens: new Tokens(`${config.secret}:copy-key`), version: () => (admin.ready ? admin.version : null), now });

  const token = (room, m) =>
    tokens.seal({ r: room.code, s: room.short, a: room.createdAt, p: room.password, o: room.ownerId, m: m.id, b: m.base, n: m.n, c: m.color, k: m.client, u: m.holder ?? undefined, t: now() });

  /** Who it is, by the seat token. Rebuilds the room when the process restarted in the middle. */
  function seat(raw) {
    const t = tokens.open(raw);
    if (!t) throw new RoomError('bad_token', 401);
    if (now() - t.t > TOKEN_AGE) throw new RoomError('room_ended', 410);
    // Taken out of the group while away, or while the server was restarting.
    if (t.u && !groups.staying(t.u)) throw new RoomError('no_access', 403);
    if (t.u && groups.required) rooms.claim(t.u, { id: t.m });
    const room = rooms.get(t.r) ?? rooms.create({ code: t.r, short: t.s, createdAt: t.a, password: t.p, ownerId: t.o, back: true });
    const member = rooms.enter(room, { id: t.m, returning: true, name: t.b, client: t.k, order: { n: t.n, color: t.c }, holder: t.u ?? null });
    return { room, member };
  }

  const welcome = (room, m) => ({
    boot,
    room: room.code,
    short: room.short,
    age: rooms.age(room),
    me: m.id,
    token: token(room, m),
    ice: config.iceServers,
    rev: room.rev,
    members: rooms.list(room),
  });

  function limit(scope, who, max, windowMs) {
    if (!limiter.take(scope, who, max, windowMs)) throw new RoomError('slow_down', 429);
  }

  // --- passes of the groups ---

  /** Who is asking, by the pass, or null. The browser sends it in a cookie, and the app in the body. */
  const passOf = (req, body) => (clientOf(req, body) === 'app' ? body.pass : cookie(req, PASS));

  /** Who holds the pass of this request, or null. The cookie of a browser is renewed at each visit, like the pass. */
  function holderOf(req, body, name) {
    const pass = passOf(req, body);
    const id = groups.visit(pass, name);
    if (id && clientOf(req, body) !== 'app') givePass(req, pass);
    return id;
  }

  /** Lets the request through and says who holds the pass. Without groups turned on, everyone goes through. */
  function allowed(req, body, name) {
    const id = holderOf(req, body, name);
    if (groups.required && !id) throw new RoomError('keyword_needed', 401);
    return id;
  }

  /** The browser keeps its pass in a cookie that scripts cannot read. */
  function givePass(req, pass) {
    req.cookies.push(`${PASS}=${pass}; Path=/api; Max-Age=${groups.passMs / 1000}; HttpOnly; SameSite=Lax${secure(req)}`);
  }

  /**
   * The room by the code in the link or by the short one. The short one is easy to dictate and, for that, easier to
   * guess: mistakes are limited per person and for the whole server. Whoever comes by the link is never blocked by it.
   */
  function findRoom(req, raw) {
    if (isRoomCode(raw)) return rooms.get(raw);
    const short = readShortCode(raw);
    if (!short) {
      // Six characters with a letter we do not use: it is a code, just a wrong one.
      if (/^[a-z0-9]{6}$/i.test(String(raw ?? '').replace(/[\s.-]/g, ''))) throw new RoomError('code_not_found', 404);
      return undefined;
    }
    const limits = [['short', req.who, 8, 60_000], ['short-hour', req.who, 40, 3600_000], ['short-all', '*', 60, 60_000]];
    if (!limits.every(([scope, who, max]) => limiter.allows(scope, who, max))) throw new RoomError('slow_down', 429);
    const room = rooms.byShort(short);
    if (room) return room;
    for (const l of limits) limiter.take(...l);
    throw new RoomError('code_not_found', 404);
  }

  // --- the owner ---

  function giveSession(req, value) {
    req.cookies.push(`${SESSION}=${value}; Path=/api/admin; Max-Age=${7 * 24 * 3600}; HttpOnly; SameSite=Strict${secure(req)}`);
  }

  /** A few wrong tries per person, and not many more for everyone together: there is a single owner. */
  async function guarded(req, limits, wrong, run) {
    if (!limits.every(([scope, who, max]) => limiter.allows(scope, who, max))) throw new RoomError('slow_down', 429);
    try {
      return await run();
    } catch (e) {
      if (wrong.includes(e.code)) for (const l of limits) limiter.take(...l);
      throw e;
    }
  }

  const PANEL_LIMITS = (req) => [['panel', req.who, 5, 60_000], ['panel-hour', req.who, 30, 3600_000], ['panel-all', '*', 60, 3600_000]];
  const password = (req, run) => guarded(req, PANEL_LIMITS(req), ['wrong_password', 'wrong_key'], async () => {
    giveSession(req, await run());
    return {};
  });

  /** The session is not enough: the password again. In the window of the server app there is none to ask for. */
  async function asOwner(req, body) {
    const { local } = signedIn(req);
    if (!local) await guarded(req, PANEL_LIMITS(req), ['wrong_password'], () => admin.confirm(body.password));
    return local;
  }

  function signedIn(req) {
    limit('panel-change', req.who, 120);
    const session = admin.session(cookie(req, SESSION));
    if (!session) throw new RoomError('sign_in', 401);
    return session;
  }

  const api = {
    async 'POST /api/rooms'(req, body) {
      limit('create', req.who, 8);
      if (config.createCode) {
        limit('create-code', req.who, 6);
        if (body.createCode !== config.createCode) throw new RoomError('create_code_needed', 403);
      }
      const name = cleanName(body.name);
      if (!name) throw new RoomError('name_missing');
      const holder = allowed(req, body, name);
      const password = typeof body.password === 'string' && body.password ? await hashPassword(body.password.slice(0, MAX_PASSWORD)) : null;
      if (holder && groups.required) rooms.claim(holder);
      const room = rooms.create({ password });
      const m = rooms.enter(room, { name, client: clientOf(req, body), holder });
      room.ownerId = m.id;
      return welcome(room, m);
    },

    async 'POST /api/look'(req, body) {
      limit('look', req.who, 40);
      const room = findRoom(req, body.room);
      const keyword = !holderOf(req, body) && groups.required;
      return room ? { exists: true, password: !!room.password, full: room.members.size >= rooms.maxMembers, keyword } : { exists: false, keyword };
    },

    async 'POST /api/join'(req, body) {
      limit('join', req.who, 30);
      const name = cleanName(body.name);
      if (!name) throw new RoomError('name_missing');
      const holder = allowed(req, body, name);
      const room = findRoom(req, body.room);
      if (!room) throw new RoomError('room_not_found', 404);
      if (room.password) {
        // Per person and for the whole room: changing networks does not give endless tries.
        if (!limiter.allows('password', `${room.code}|${req.who}`, 8) || !limiter.allows('password-room', room.code, 60)) throw new RoomError('slow_down', 429);
        if (!(await checkPassword(String(body.password ?? '').slice(0, MAX_PASSWORD), room.password))) {
          limiter.take('password', `${room.code}|${req.who}`, 8);
          limiter.take('password-room', room.code, 60);
          throw new RoomError(body.password ? 'wrong_password' : 'password_needed', 403);
        }
        // Checking the password takes a moment: the room may have ended meanwhile.
        if (rooms.get(room.code) !== room) throw new RoomError('room_not_found', 404);
      }
      if (holder && groups.required) rooms.claim(holder, { into: room });
      return welcome(room, rooms.enter(room, { name, client: clientOf(req, body), holder }));
    },

    async 'POST /api/sync'(req, body) {
      limit('network', req.who, 3000);
      const { room, member } = seat(body.token);
      limit('member', member.id, 900);
      rooms.touch(room, member);
      if (body.state) rooms.setState(room, member, body.state);
      if (Array.isArray(body.send)) for (const msg of body.send.slice(0, 60)) rooms.send(room, member, msg);

      const known = body.boot === boot;
      const messages = rooms.collect(member, known ? body.ack : null);
      const out = { boot, messages, rev: room.rev };
      if (!known || body.rev !== room.rev) out.members = rooms.list(room);
      // The new token carries what changed (name, colour) and renews the deadline.
      if (!known) {
        // Who was here before the keyword stays until the end of this call. Without a new token, it lasts a day at most.
        if (member.holder || !groups.required) out.token = token(room, member);
        out.short = room.short;
        out.age = rooms.age(room);
      }
      return out;
    },

    async 'POST /api/leave'(req, body) {
      const t = tokens.open(body.token);
      const room = t && rooms.get(t.r);
      if (room) rooms.leave(room, t.m);
      return { ok: true };
    },

    async 'POST /api/remove'(req, body) {
      limit('remove', req.who, 60);
      const { room, member } = seat(body.token);
      rooms.remove(room, member, body.id);
      return { ok: true };
    },

    /** Does this device need a keyword? Asked when the app or the page opens. */
    async 'POST /api/access'(req, body) {
      limit('access', req.who, 60);
      const known = !!holderOf(req, body);
      return { needed: groups.required && !known, known };
    },

    /** The keyword of a group. Wrong ones are limited per person and for the whole server. */
    async 'POST /api/access/enter'(req, body) {
      const limits = [['keyword', req.who, 8, 60_000], ['keyword-hour', req.who, 40, 3600_000], ['keyword-all', '*', 120, 60_000]];
      return guarded(req, limits, ['wrong_keyword'], () => {
        const client = clientOf(req, body);
        const { pass } = groups.enter({ keyword: body.keyword, name: body.name, client, pass: passOf(req, body), device: client === 'app' ? body.device : null });
        if (client === 'app') return { pass };
        givePass(req, pass);
        return {};
      });
    },

    // --- the owner's panel ---

    /** What the panel shows. Without a session, only whether there is a password, and if this key can choose it. */
    async 'POST /api/admin/state'(req, body) {
      limit('panel-state', req.who, 120);
      const session = admin.session(cookie(req, SESSION));
      if (!session) return { signedIn: false, ready: admin.ready, setup: admin.opens(body.key) };
      if (session.renewed) giveSession(req, session.renewed);
      return { signedIn: true, ready: admin.ready, folder: config.data ?? '', copyKey: copyKey.about(), limits: limits.now, ...rooms.count(), ...groups.overview(rooms.holders()) };
    },

    async 'POST /api/admin/setup'(req, body) {
      return password(req, () => admin.setup(body.key, body.password));
    },

    async 'POST /api/admin/login'(req, body) {
      return password(req, () => admin.login(body.password));
    },

    async 'POST /api/admin/password'(req, body) {
      const { local } = signedIn(req);
      if (local) return (await admin.choose(body.password)) ?? {};
      return password(req, () => admin.change(body.old, body.password));
    },

    async 'POST /api/admin/logout'(req) {
      req.cookies.push(`${SESSION}=; Path=/api/admin; Max-Age=0; HttpOnly; SameSite=Strict${secure(req)}`);
      return {};
    },

    async 'POST /api/admin/required'(req, body) {
      signedIn(req);
      groups.setRequired(body.on);
      return {};
    },

    /** Counts from now on: rooms that are open and people who are in one stay, even above it. */
    async 'POST /api/admin/limits'(req, body) {
      signedIn(req);
      limits.choose(body);
      ({ rooms: rooms.maxRooms, members: rooms.maxMembers } = limits.now);
      return {};
    },

    async 'POST /api/admin/group'(req, body) {
      signedIn(req);
      if (body.op === 'add') return { id: groups.add(body) };
      if (body.op === 'change') return groups.change(body.id, body) ?? {};
      if (body.op !== 'remove') throw new RoomError('bad_request');
      rooms.expel(groups.remove(body.id));
      return {};
    },

    async 'POST /api/admin/remove-member'(req, body) {
      signedIn(req);
      rooms.expel([groups.removeMember(body.id)]);
      return {};
    },

    /** Everything about the groups in a file, encrypted with the password that was typed. */
    async 'POST /api/admin/backup'(req, body) {
      const local = await asOwner(req, body);
      if (local && !goodPassword(body.password)) throw new RoomError('password_short');
      return { file: await sealBackup(groups.copy(), body.password) };
    },

    /** Makes the key that only downloads the copy, or ends it. The file it gives opens with this same password. */
    async 'POST /api/admin/copy-key'(req, body) {
      if (body.op === 'remove') {
        signedIn(req);
        copyKey.remove();
        return {};
      }
      if (body.op !== 'make') throw new RoomError('bad_request');
      // In the window of the server app nobody typed the password yet, and the file has to open with it.
      if (await asOwner(req, body)) await admin.confirm(body.password);
      return { key: await copyKey.make(body.password) };
    },

    /** For the program that saves the copy (scripts/fetch-copy.mjs), without a session. */
    async 'POST /api/copy'(req, body) {
      limit('copy', req.who, 20);
      const limits = [['copy-key', req.who, 5, 60_000], ['copy-key-hour', req.who, 30, 3600_000]];
      return guarded(req, limits, ['wrong_key'], () => ({ file: copyKey.copy(body.key, () => groups.copy()) }));
    },

    /** `check` only says what the file has. The password of the file may be an older one of the panel. */
    async 'POST /api/admin/restore'(req, body) {
      await asOwner(req, body);
      if (typeof body.file !== 'string') throw new RoomError('backup_invalid');
      const copy = groups.readCopy(await openBackup(body.file, body.filePassword || body.password));
      if (!body.check) {
        beforeStore.write(data); // One step back, in the data folder.
        rooms.expel(copy.apply());
      }
      return { made: copy.made, groups: copy.groups, people: copy.people };
    },

    async 'GET /api/health'() {
      return { ok: true, boot, up: Math.round((now() - startedAt) / 1000) };
    },
  };

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;
    if (path.startsWith('/api/')) return handleApi(req, res, path);
    if (req.method !== 'GET' && req.method !== 'HEAD') return void res.writeHead(405).end();
    // The room and the home are the same page: its JavaScript reads the address.
    const page = path === '/' || /^\/s\/[^/]*$/.test(path);
    const file = files.get(page ? '/index.html' : path === '/admin' || path === '/painel' ? '/admin.html' : path); // english-ok
    if (!file) return void res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found');
    sendStatic(req, res, file);
  }

  async function handleApi(req, res, path) {
    const origin = req.headers.origin;
    const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex', 'x-content-type-options': 'nosniff', vary: 'origin' };
    if (origin === APP_ORIGIN) headers['access-control-allow-origin'] = APP_ORIGIN;
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...headers, 'access-control-allow-methods': 'POST, GET', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '86400' }).end();
      return;
    }
    let status = 200;
    let out;
    try {
      const fn = api[`${req.method} ${path}`];
      if (!fn) throw new RoomError('not_found', 404);
      // The cookie of the owner only works from our own page.
      if (path.startsWith('/api/admin/') && !ownPage(req)) throw new RoomError('not_found', 404);
      req.who = remoteOf(req);
      req.cookies = [];
      const max = path === '/api/admin/restore' && admin.session(cookie(req, SESSION)) ? MAX_BACKUP : MAX_BODY;
      out = await fn(req, req.method === 'POST' ? await readJson(req, max) : {});
    } catch (e) {
      if (!(e instanceof RoomError)) console.error('internal error:', e);
      status = e instanceof RoomError ? e.status : 500;
      const code = e instanceof RoomError ? e.code : 'internal';
      out = { code, error: LEGACY[code] ?? code };
    }
    if (res.destroyed) return;
    if (req.cookies?.length && status === 200) headers['set-cookie'] = req.cookies;
    res.writeHead(status, headers).end(JSON.stringify(out));
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      console.error('internal error:', e);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  rooms.onWake = attachWake(server, (raw) => {
    const t = tokens.open(raw);
    return t && rooms.get(t.r)?.members.has(t.m) ? t.m : null;
  }, { onGone: (id) => rooms.hungUp(id) });
  // A little above what proxies usually use, so a connection in use is not cut.
  server.keepAliveTimeout = 65_000;
  const timer = setInterval(() => {
    rooms.sweep();
    limiter.sweep();
  }, 3000);
  timer.unref();
  server.on('close', () => clearInterval(timer));
  return { server, rooms, groups, admin, boot, setupKey };
}

const PASS = 'ghostseat_pass';
const SESSION = 'ghostseat_admin';

function cookie(req, name) {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return '';
}

/** Only over HTTPS, except when testing on this computer. */
const secure = (req) => (req.headers['x-forwarded-proto'] !== 'https' && /^(?:localhost|127\.0\.0\.1|\[::1\])(?::|$)/.test(req.headers.host ?? '') ? '' : '; Secure');

/** Browsers say where a request comes from, and a page cannot change it. A program outside a browser has no cookie to steal. */
function ownPage(req) {
  const from = req.headers['sec-fetch-site'];
  return from === undefined ? req.headers.origin !== APP_ORIGIN : from === 'same-origin';
}

/** An ordinary page always sends its origin, and cannot pretend to be the app. */
function clientOf(req, body) {
  const origin = req.headers.origin ?? '';
  return body.client === 'app' && (origin === '' || origin === APP_ORIGIN) ? 'app' : 'web';
}

/** Where the request comes from, only to count tries. Behind a proxy, the proxy says it. */
function remoteOf(req) {
  const direct = req.socket.remoteAddress ?? '';
  const viaProxy = direct === '' || /^(::1$|::ffff:127\.|127\.|10\.|::ffff:10\.|192\.168\.|::ffff:192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(direct);
  const forwarded = viaProxy ? (req.headers['x-forwarded-for'] ?? '').split(',').at(-1).trim() : '';
  return forwarded || direct || '?';
}

async function readJson(req, max) {
  let size = 0;
  const parts = [];
  for await (const p of req) {
    size += p.length;
    if (size > max) throw new RoomError('too_large', 413);
    parts.push(p);
  }
  try {
    const v = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch {
    // Falls into the error below.
  }
  throw new RoomError('bad_request');
}
