import './tmp.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { promisify } from 'node:util';
import { APP_ORIGIN, createApp } from '../server/src/app.mjs';
import { readFrame } from '../server/src/wake.mjs';

const SECRET = 'secret-only-for-the-tests-0123456789';
const open = [];

async function start(extra = {}, port = 0) {
  const app = createApp({ secret: SECRET, createCode: '', maxRooms: 40, maxMembers: 10, iceServers: [], ...extra });
  await new Promise((r) => app.server.listen(port, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = async (path, body, headers = {}) => {
    const r = await fetch(base + path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', connection: 'close', ...headers } });
    return { status: r.status, headers: r.headers, ...(await r.json()) };
  };
  const stop = () => new Promise((r) => (app.server.close(r), app.server.closeAllConnections()));
  open.push(stop);
  return { ...app, base, post, stop, port: app.server.address().port };
}
after(() => Promise.all(open.map((s) => s())));

const asApp = { origin: APP_ORIGIN };

test('create, join with a password and exchange messages', async () => {
  const { post } = await start();
  const a = await post('/api/rooms', { name: 'Ana', password: 'gato', client: 'app' }, asApp);
  assert.equal(a.status, 200);
  assert.deepEqual(await post('/api/look', { room: a.room }).then(({ exists, password }) => ({ exists, password })), { exists: true, password: true });
  assert.equal((await post('/api/join', { room: a.room, name: 'Bia' })).code, 'password_needed');
  assert.equal((await post('/api/join', { room: a.room, name: 'Bia', password: 'cão' })).code, 'wrong_password');
  const b = await post('/api/join', { room: a.room, name: 'Bia', password: 'gato' });
  assert.equal(b.members.length, 2);
  await post('/api/sync', { token: b.token, send: [{ n: 1, to: a.me, type: 'watch', media: 'screen', call: 'k', data: { sdp: 'oferta' } }] });
  const s = await post('/api/sync', { token: a.token, boot: a.boot, rev: a.rev, ack: 0 });
  assert.equal(s.messages[0].data.sdp, 'oferta');
  assert.equal(s.messages[0].from, b.me);
  assert.equal(s.members.length, 2);
  const s2 = await post('/api/sync', { token: a.token, boot: s.boot, rev: s.rev, ack: s.messages[0].seq });
  assert.deepEqual(s2.messages, []);
  assert.equal(s2.members, undefined);
});

test('a page cannot pass for the app', async () => {
  const { post } = await start();
  const screen = { w: 1280, h: 720, fps: 60, audio: false, kind: 'screen' };
  const page = await post('/api/rooms', { name: 'X', client: 'app' }, { origin: 'https://exemplo.com' });
  assert.equal(page.members[0].client, 'web');
  assert.equal((await post('/api/sync', { token: page.token, state: { screen } })).code, 'stream_only_in_app');
  const app = await post('/api/rooms', { name: 'X', client: 'app' }, asApp);
  assert.equal(app.headers.get('access-control-allow-origin'), APP_ORIGIN);
  assert.equal((await post('/api/sync', { token: app.token, state: { screen } })).members[0].screen.w, 1280);
});

test('the server restarts and the room rebuilds itself, with the same password and seats', async () => {
  const one = await start();
  const a = await one.post('/api/rooms', { name: 'Jonas', password: 'gato', client: 'app' }, asApp);
  const b = await one.post('/api/join', { room: a.room, name: 'Jonas', password: 'gato' });
  await one.stop();
  const two = await start({}, one.port);
  // Whoever did not create the room comes back first.
  const sb = await two.post('/api/sync', { token: b.token, boot: b.boot, rev: b.rev, ack: 5 });
  assert.notEqual(sb.boot, b.boot);
  assert.equal(sb.members[0].name, 'Jonas (2)');
  assert.ok(sb.token);
  const state = { screen: { w: 1280, h: 720, fps: 60, audio: true, kind: 'window' } };
  const sa = await two.post('/api/sync', { token: a.token, boot: a.boot, rev: a.rev, ack: 3, state });
  assert.deepEqual(sa.members.map((m) => [m.id, m.name, m.owner]), [[b.me, 'Jonas (2)', false], [a.me, 'Jonas', true]]);
  assert.equal(sa.members[1].screen.h, 720);
  assert.equal((await two.post('/api/join', { room: a.room, name: 'C', password: 'errada' })).code, 'wrong_password');
  assert.equal((await two.post('/api/join', { room: a.room, name: 'C', password: 'gato' })).status, 200);
});

test('a token from another server is not valid', async () => {
  const one = await start();
  const two = await start({ secret: 'outro-segredo-0123456789-0123456789' });
  const a = await one.post('/api/rooms', { name: 'A' });
  assert.equal((await two.post('/api/sync', { token: a.token })).code, 'bad_token');
  assert.equal((await one.post('/api/sync', { token: a.token.slice(0, 50) + (a.token[50] === 'x' ? 'y' : 'x') + a.token.slice(51) })).code, 'bad_token');
});

test('a wrong password many times blocks the tries', async () => {
  const { post } = await start();
  const a = await post('/api/rooms', { name: 'A', password: 'certa' });
  let last;
  for (let i = 0; i < 9; i++) last = await post('/api/join', { room: a.room, name: 'B', password: `errada${i}` });
  assert.equal(last.code, 'slow_down');
  assert.equal((await post('/api/join', { room: a.room, name: 'B', password: 'certa' })).code, 'slow_down');
});

test('the bell rings when there is news, and only for who has a token', async () => {
  const { base, post } = await start();
  const a = await post('/api/rooms', { name: 'A', client: 'app' }, asApp);
  const b = await post('/api/join', { room: a.room, name: 'B' });
  const ring = async (hello) => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/api/wake`);
    const heard = { n: 0, closed: false };
    ws.onmessage = () => heard.n++;
    ws.onclose = () => (heard.closed = true);
    await new Promise((r) => (ws.onopen = r));
    ws.send(hello);
    await new Promise((r) => setTimeout(r, 80));
    return { ws, heard };
  };
  const good = await ring(a.token);
  assert.equal(good.heard.n, 1);
  await post('/api/sync', { token: b.token, send: [{ n: 1, to: a.me, type: 'watch', media: 'screen', data: 1 }] });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(good.heard.n, 2);
  assert.equal((await ring('mentira')).heard.closed, true);
  assert.equal((await ring('x'.repeat(5000))).heard.closed, true);
  good.ws.close();
});

test('the bell reads split frames and refuses strange ones', () => {
  const text = Buffer.from([0x81, 0x82, 1, 2, 3, 4, 'o'.charCodeAt() ^ 1, 'i'.charCodeAt() ^ 2]);
  for (let i = 0; i < text.length; i++) assert.equal(readFrame(text.subarray(0, i)), null);
  const f = readFrame(Buffer.concat([text, text]));
  assert.equal(f.data.toString(), 'oi');
  assert.equal(f.size, text.length);
  assert.throws(() => readFrame(Buffer.from([0x81, 0x02, 0, 0])), 'no mask');
  assert.throws(() => readFrame(Buffer.from([0x01, 0x82, 0, 0])), 'split into many frames');
  assert.throws(() => readFrame(Buffer.from([0x81, 0xff, 0, 0])), 'grande demais');
});

test('whoever is removed gets to know and does not come back', async () => {
  const { post } = await start();
  const a = await post('/api/rooms', { name: 'A', client: 'app' }, asApp);
  const b = await post('/api/join', { room: a.room, name: 'B' });
  assert.equal((await post('/api/remove', { token: b.token, id: a.me })).code, 'only_the_owner');
  assert.equal((await post('/api/remove', { token: a.token, id: b.me })).ok, true);
  assert.equal((await post('/api/sync', { token: b.token, boot: b.boot })).code, 'removed');
});

test('the room goes away when everyone leaves', async () => {
  const { post, rooms } = await start();
  const a = await post('/api/rooms', { name: 'A' });
  await post('/api/leave', { token: a.token });
  assert.equal(rooms.size, 0);
  assert.equal((await post('/api/join', { room: a.room, name: 'B' })).code, 'room_not_found');
});

test('code to create rooms, when on', async () => {
  const { post } = await start({ createCode: 'amigos' });
  assert.equal((await post('/api/rooms', { name: 'A' })).code, 'create_code_needed');
  assert.equal((await post('/api/rooms', { name: 'A', createCode: 'amigos' })).status, 200);
});

test('the page opens at the home and at the room link, with protection', async () => {
  const { base } = await start();
  for (const p of ['/', '/s/abcd-efgh-jkmn']) {
    const r = await fetch(base + p);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-security-policy'), /default-src 'none'/);
    assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
  }
  for (const [file, type] of [['/images/favicon.svg', 'image/svg+xml'], ['/manifest.webmanifest', 'application/manifest+json'], ['/fonts/inter.woff2', 'font/woff2']]) {
    const r = await fetch(base + file);
    assert.equal(r.status, 200, file);
    assert.equal(r.headers.get('content-type'), type);
  }
  assert.equal((await fetch(`${base}/../server/index.mjs`)).status, 404);
  assert.equal((await fetch(`${base}/api/xyz`)).status, 404);
  assert.equal((await fetch(`${base}/api/rooms`, { method: 'POST', body: 'x'.repeat(300_000) })).status, 413);
});

const SETUP = 'setup-key-of-the-tests';
const setupDigest = createHash('sha256').update(SETUP).digest('hex');
/** A browser: keeps the cookies and says where it comes from. */
function browser(post) {
  const jar = new Map();
  return async (path, body = {}, headers = {}) => {
    const r = await post(path, body, { 'sec-fetch-site': 'same-origin', cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), ...headers });
    for (const c of r.headers.getSetCookie()) {
      const [, k, v] = /^([^=]+)=([^;]*)/.exec(c);
      assert.match(c, /HttpOnly; SameSite=(?:Strict|Lax)/);
      if (v) jar.set(k, v);
      else jar.delete(k);
    }
    return r;
  };
}

test('the panel only opens with the password, which only the setup key can choose', async () => {
  const { post, base } = await start({ setupDigest });
  const [owner, other] = [browser(post), browser(post)];
  const seen = await owner('/api/admin/state', { key: SETUP });
  assert.deepEqual([seen.signedIn, seen.ready, seen.setup, seen.rooms, seen.groups], [false, false, true, undefined, undefined]);
  assert.equal((await other('/api/admin/state', { key: 'guess' })).setup, false);
  assert.equal((await other('/api/admin/setup', { key: setupDigest, password: 'long enough' })).code, 'wrong_key');
  assert.equal((await owner('/api/admin/setup', { key: SETUP, password: 'short' })).code, 'password_short');
  assert.equal((await owner('/api/admin/setup', { key: SETUP, password: 'a good password' })).status, 200);
  assert.equal((await owner('/api/admin/state')).signedIn, true);
  // The old link is now good for nothing.
  assert.deepEqual([(await other('/api/admin/state', { key: SETUP })).setup, (await other('/api/admin/setup', { key: SETUP, password: 'another password' })).code], [false, 'wrong_key']);
  for (const [path, body] of [['group', { op: 'add', name: 'X', keyword: 'forest' }], ['required', { on: true }], ['remove-member', { id: 'x' }], ['password', { old: 'a', password: 'b' }]]) assert.equal((await other(`/api/admin/${path}`, body)).status, 401, path);
  assert.equal((await owner('/api/admin/group', { op: 'add', name: 'X', keyword: 'forest' }, { 'sec-fetch-site': 'cross-site' })).status, 404, 'another site cannot use the session');
  await owner('/api/admin/logout');
  assert.equal((await owner('/api/admin/state')).signedIn, false);
  assert.equal((await owner('/api/admin/login', { password: 'a good password' })).status, 200);
  const away = browser(post);
  await away('/api/admin/login', { password: 'a good password' }, { 'x-forwarded-for': '203.0.113.7' });
  await owner('/api/admin/password', { old: 'a good password', password: 'a better password' });
  assert.deepEqual([(await owner('/api/admin/state')).signedIn, (await away('/api/admin/state')).signedIn], [true, false], 'the other sessions end');
  for (const path of ['/admin', '/painel']) assert.equal((await fetch(base + path)).status, 200); // english-ok
  assert.match((await fetch(`${base}/admin`)).headers.get('x-robots-tag'), /noindex/);
  assert.equal((await post('/api/usage', { key: SETUP })).status, 404, 'the old page is gone');
});

test('guessing the password of the panel is limited', async () => {
  const { post } = await start({ setupDigest });
  const owner = browser(post);
  await owner('/api/admin/setup', { key: SETUP, password: 'a good password' });
  const other = browser(post);
  const codes = [];
  for (let i = 0; i < 6; i++) codes.push((await other('/api/admin/login', { password: `guess number ${i}` })).code);
  assert.equal(codes[0], 'wrong_password');
  assert.equal(codes.at(-1), 'slow_down');
});

test('with groups on, nobody gets in without a keyword, and it is asked once', async () => {
  const { post } = await start({ setupDigest });
  const owner = browser(post);
  await owner('/api/admin/setup', { key: SETUP, password: 'a good password' });
  assert.equal((await owner('/api/admin/required', { on: true })).code, 'no_groups');
  const { id } = await owner('/api/admin/group', { op: 'add', name: 'Friends', keyword: 'forest', limit: 2 });
  const before = await post('/api/rooms', { name: 'Old', client: 'app' }, asApp);
  assert.equal(before.status, 200, 'off by default');
  await owner('/api/admin/required', { on: true });

  const refused = await post('/api/rooms', { name: 'Old', client: 'app' }, asApp);
  assert.deepEqual([refused.status, refused.code, refused.error], [401, 'keyword_needed', 'precisa_codigo']); // english-ok
  assert.equal((await post('/api/sync', { token: before.token, boot: before.boot, rev: before.rev })).status, 200, 'who was already in a room stays');

  // The app keeps the pass and sends it. A browser keeps it in a cookie.
  assert.equal((await post('/api/access/enter', { keyword: 'desert', name: 'Ana', client: 'app' }, asApp)).code, 'wrong_keyword');
  const { pass } = await post('/api/access/enter', { keyword: ' Forest ', name: 'Ana', client: 'app', device: 'a'.repeat(64) }, asApp);
  const a = await post('/api/rooms', { name: 'Ana', client: 'app', pass }, asApp);
  assert.equal(a.status, 200);
  const bia = browser(post);
  assert.equal((await bia('/api/look', { room: a.room })).keyword, true);
  const entered = await bia('/api/access/enter', { keyword: 'forest', name: 'Bia' });
  assert.deepEqual([entered.status, entered.pass], [200, undefined], 'scripts of the page never see the pass');
  assert.deepEqual([(await bia('/api/access')).needed, (await bia('/api/look', { room: a.room })).keyword], [false, false]);
  const b = await bia('/api/join', { room: a.room, name: 'Bia' });
  assert.equal(b.status, 200);
  assert.equal((await post('/api/access/enter', { keyword: 'forest', name: 'Caio', client: 'app' }, asApp)).code, 'group_full');

  const state = await owner('/api/admin/state');
  assert.deepEqual([state.rooms, state.groups[0].taken, state.groups[0].members.map((m) => [m.name, m.client, m.online]).sort()], [2, 2, [['Ana', 'app', true], ['Bia', 'web', true]]]);

  // Taken out: leaves the room at once, and comes back on the same device by typing the keyword.
  await owner('/api/admin/remove-member', { id: state.groups[0].members.find((m) => m.name === 'Bia').id });
  assert.equal((await post('/api/sync', { token: b.token })).code, 'no_access');
  assert.equal((await bia('/api/join', { room: a.room, name: 'Bia' })).code, 'keyword_needed');
  assert.equal((await bia('/api/access/enter', { keyword: 'forest', name: 'Bia' })).status, 200);
  assert.equal((await bia('/api/look', { room: a.room })).keyword, false);
  await owner('/api/admin/group', { op: 'remove', id });
  assert.equal((await post('/api/sync', { token: a.token })).code, 'no_access');
  assert.equal((await post('/api/rooms', { name: 'Anyone', client: 'app' }, asApp)).code, 'keyword_needed', 'with no group left, it does not open to everyone');
});

test('groups and the password survive a restart', async () => {
  const data = mkdtempSync(join(tmpdir(), 'ghostseat-data-'));
  const one = await start({ setupDigest, data });
  const owner = browser(one.post);
  await owner('/api/admin/setup', { key: SETUP, password: 'a good password' });
  await owner('/api/admin/group', { op: 'add', name: 'Friends', keyword: 'forest' });
  await owner('/api/admin/required', { on: true });
  const { pass } = await one.post('/api/access/enter', { keyword: 'forest', name: 'Ana', client: 'app' }, asApp);
  const a = await one.post('/api/rooms', { name: 'Ana', client: 'app', pass }, asApp);
  await one.stop();
  if (process.platform !== 'win32') for (const f of ['groups.json', 'admin.json']) assert.equal(statSync(join(data, f)).mode & 0o777, 0o600);
  assert.ok(!readFileSync(join(data, 'admin.json'), 'utf8').includes('good password'));
  const two = await start({ setupDigest, data });
  assert.equal((await two.post('/api/sync', { token: a.token })).status, 200);
  await two.post('/api/leave', { token: a.token });
  assert.equal((await two.post('/api/rooms', { name: 'Ana', client: 'app', pass }, asApp)).status, 200);
  assert.equal((await two.post('/api/rooms', { name: 'X', client: 'app' }, asApp)).code, 'keyword_needed');
  assert.equal((await browser(two.post)('/api/admin/login', { password: 'a good password' })).status, 200);
  rmSync(data, { recursive: true });
});

test('whoever drops shows as away within seconds, and comes back to the same place', async () => {
  let clock = 1_000_000;
  const app = createApp({ secret: SECRET, createCode: '', maxRooms: 40, maxMembers: 10, iceServers: [] }, { now: () => clock });
  const { rooms } = app;
  const room = rooms.create();
  const a = rooms.enter(room, { name: 'Ana', client: 'app' });
  const b = rooms.enter(room, { name: 'Bia', client: 'web' });
  rooms.hungUp(b.id);
  clock += 2000;
  rooms.touch(room, a);
  rooms.touch(room, b);
  rooms.hungUp(b.id);
  clock += 7000;
  rooms.touch(room, a);
  rooms.sweep();
  assert.deepEqual(rooms.list(room).map((m) => m.away), [false, true]);
  assert.deepEqual(rooms.count(), { rooms: 1, people: 1 });
  rooms.touch(room, b);
  rooms.sweep();
  assert.equal(rooms.list(room)[1].away, false);
  rooms.hungUp(b.id);
  clock += 61_000;
  rooms.touch(room, a);
  rooms.sweep();
  assert.equal(room.members.size, 1);
});

test('join by the short code, typed in any way, with a password and after a restart', async () => {
  const one = await start();
  const a = await one.post('/api/rooms', { name: 'Ana', password: 'gato', client: 'app' }, asApp);
  assert.match(a.short, /^[bcdfghjkmnpqrstvwxyz2-9]{6}$/);
  const typed = ` ${a.short.slice(0, 3).toUpperCase()}-${a.short.slice(3)} `;
  assert.equal((await one.post('/api/look', { room: typed })).password, true);
  assert.equal((await one.post('/api/join', { room: typed, name: 'Bia' })).code, 'password_needed');
  const b = await one.post('/api/join', { room: typed, name: 'Bia', password: 'gato' });
  assert.equal(b.room, a.room);
  await one.stop();
  const two = await start({}, one.port);
  const back = await two.post('/api/sync', { token: a.token, boot: a.boot });
  assert.equal(back.short, a.short);
  assert.equal((await two.post('/api/join', { room: a.short, name: 'Caio', password: 'gato' })).room, a.room);
  await two.post('/api/leave', { token: a.token });
  for (const m of two.rooms.list(two.rooms.get(a.room))) two.rooms.leave(two.rooms.get(a.room), m.id);
  assert.equal((await two.post('/api/look', { room: a.short })).code, 'code_not_found', 'the code ends with the room');
});

test('whoever tries to guess the short code is blocked, and the link still works', async () => {
  const { post } = await start();
  const a = await post('/api/rooms', { name: 'Ana' });
  const from = (ip) => ({ 'x-forwarded-for': ip });
  const guess = (i, ip) => post('/api/look', { room: `bcd${String(222 + i).replace(/[01]/g, '2')}` }, from(ip));
  for (let i = 0; i < 8; i++) assert.equal((await guess(i, '192.0.2.1')).code, 'code_not_found');
  assert.equal((await guess(9, '192.0.2.1')).code, 'slow_down');
  assert.equal((await post('/api/join', { room: a.short, name: 'X' }, from('192.0.2.1'))).code, 'slow_down', 'not even a right one, after missing so much');
  assert.equal((await post('/api/join', { room: a.short, name: 'Bia' }, from('192.0.2.2'))).status, 200, 'the others go on as usual');
  assert.equal((await post('/api/join', { room: a.room, name: 'Caio' }, from('192.0.2.1'))).status, 200, 'pelo link, entra');
  // Coming from many places, the limit is the server's.
  for (let i = 0; i < 60; i++) await guess(i, `192.0.2.${10 + i}`);
  assert.equal((await post('/api/look', { room: a.short }, from('192.0.2.200'))).code, 'slow_down');
  assert.equal((await post('/api/look', { room: a.room }, from('192.0.2.200'))).exists, true);
});

test('the room timer is the same for who arrives later, and goes on after a restart', async () => {
  let clock = 1_800_000_000_000;
  const boot = async (port = 0) => {
    const app = createApp({ secret: SECRET, createCode: '', maxRooms: 40, maxMembers: 10, iceServers: [] }, { now: () => clock });
    await new Promise((r) => app.server.listen(port, '127.0.0.1', r));
    const at = app.server.address().port;
    const post = async (path, body) => (await fetch(`http://127.0.0.1:${at}${path}`, { method: 'POST', body: JSON.stringify(body), headers: { connection: 'close' } })).json();
    const stop = () => new Promise((r) => (app.server.close(r), app.server.closeAllConnections()));
    open.push(stop);
    return { post, stop, at };
  };
  const one = await boot();
  const a = await one.post('/api/rooms', { name: 'Ana' });
  assert.equal(a.age, 0);
  clock += 90_000;
  assert.equal((await one.post('/api/join', { room: a.room, name: 'Bia' })).age, 90_000);
  await one.stop();
  clock += 5000;
  const two = await boot(one.at);
  assert.equal((await two.post('/api/sync', { token: a.token, boot: a.boot })).age, 95_000);
});

test('without a setup key of its own, the server makes one for the first password', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ghostseat-setup-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const config = { secret: 'x'.repeat(32), data: dir, maxRooms: 5, maxMembers: 5, iceServers: [] };
  const { setupKey } = createApp(config);
  assert.ok(setupKey.length >= 32);
  assert.notEqual(createApp(config).setupKey, setupKey);
  writeFileSync(join(dir, 'admin.json'), JSON.stringify({ password: 'scrypt.65536.x.x' }));
  assert.equal(createApp(config).setupKey, '');
});

test('a pass is one person in one room, and entering another leaves the one before', async () => {
  const { rooms, post } = await start({ setupDigest });
  const owner = browser(post);
  await owner('/api/admin/setup', { key: SETUP, password: 'a good password' });
  await owner('/api/admin/group', { op: 'add', name: 'Friends', keyword: 'forest', limit: 2 });
  const { pass } = await post('/api/access/enter', { keyword: 'forest', name: 'Ana', client: 'app' }, asApp);
  const other = await post('/api/access/enter', { keyword: 'forest', name: 'Bia', client: 'app' }, asApp);
  // While the server does not ask for a keyword, there is no limit to protect.
  const free = await post('/api/rooms', { name: 'Ana', client: 'app', pass }, asApp);
  assert.equal((await post('/api/join', { room: free.room, name: 'Copy', client: 'app', pass }, asApp)).status, 200);
  for (const id of [...rooms.get(free.room).members.keys()]) rooms.leave(rooms.get(free.room), id);

  await owner('/api/admin/required', { on: true });
  const a = await post('/api/rooms', { name: 'Ana', client: 'app', pass }, asApp);
  assert.equal(a.status, 200);
  // Five copies at once: only the last one stays, and the others are told why.
  const copies = [];
  for (let i = 0; i < 5; i++) copies.push(await post('/api/join', { room: a.room, name: `Copy ${i}`, client: 'app', pass }, asApp));
  const room = rooms.get(a.room);
  assert.equal(room.members.size, 1);
  for (const gone of [a, ...copies.slice(0, 4)]) assert.equal((await post('/api/sync', { token: gone.token })).code, 'pass_in_use');
  assert.equal((await post('/api/sync', { token: copies[4].token })).status, 200);
  assert.equal((await post('/api/join', { room: a.room, name: 'Bia', client: 'app', pass: other.pass }, asApp)).status, 200);

  // One room at a time: each new one closes the one before, so nobody fills the server.
  let last;
  for (let i = 0; i < 6; i++) last = await post('/api/rooms', { name: 'Ana', client: 'app', pass }, asApp);
  assert.equal(last.status, 200);
  assert.equal(rooms.count().rooms, 2, 'the one where Bia is, and the last one');
  assert.equal(room.members.size, 1);
});

test('who was in before the keyword finishes the call, without renewing it', async () => {
  const { rooms, post } = await start({ setupDigest });
  const owner = browser(post);
  await owner('/api/admin/setup', { key: SETUP, password: 'a good password' });
  await owner('/api/admin/group', { op: 'add', name: 'Friends', keyword: 'forest' });
  const a = await post('/api/rooms', { name: 'Ana', client: 'app' }, asApp);
  assert.ok((await post('/api/sync', { token: a.token, boot: 'another' })).token, 'with no keyword, it renews');
  await owner('/api/admin/required', { on: true });
  const s = await post('/api/sync', { token: a.token, boot: 'another' });
  assert.deepEqual([s.status, s.token], [200, undefined]);
  await post('/api/leave', { token: a.token });
  assert.equal((await post('/api/join', { room: a.room, name: 'Ana', client: 'app' }, asApp)).code, 'keyword_needed');
  assert.equal(rooms.count().people, 0);
});

test('the owner changes the limits of the rooms, without a restart and without taking anyone out', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'ghostseat-limits-'));
  const options = { data: folder, setupDigest: createHash('sha256').update('key').digest('hex'), maxRooms: 2, maxMembers: 3 };
  const one = await start(options);
  try {
    assert.equal((await one.post('/api/admin/limits', { rooms: 5, members: 5 })).code, 'sign_in');
    const cookie = (await one.post('/api/admin/setup', { key: 'key', password: 'a good password' })).headers.get('set-cookie').split(';')[0];
    const owner = (path, body = {}) => one.post(`/api/admin/${path}`, body, { cookie });
    assert.deepEqual((await owner('state')).limits, { rooms: 2, members: 3 }, 'without a choice, the variables count');
    for (const [body, code] of [[{ rooms: 0, members: 5 }, 'bad_room_limit'], [{ rooms: 1001, members: 5 }, 'bad_room_limit'], [{ rooms: 5, members: 1 }, 'bad_member_limit'], [{ rooms: 5, members: 31 }, 'bad_member_limit'], [{ rooms: '5', members: 5 }, 'bad_room_limit'], [{}, 'bad_room_limit']]) assert.equal((await owner('limits', body)).code, code);
    const room = await one.post('/api/rooms', { name: 'Ana', client: 'app' });
    const seats = [room];
    for (const name of ['Bia', 'Caio']) seats.push(await one.post('/api/join', { room: room.room, name, client: 'web' }));
    assert.equal((await one.post('/api/join', { room: room.room, name: 'Davi', client: 'web' })).code, 'room_full');
    const other = await one.post('/api/rooms', { name: 'Eva', client: 'app' });
    assert.equal((await one.post('/api/rooms', { name: 'Fabi', client: 'app' })).code, 'too_many_rooms');

    await owner('limits', { rooms: 3, members: 4 });
    seats.push(await one.post('/api/join', { room: room.room, name: 'Davi', client: 'web' }));
    assert.ok(seats[3].token);
    assert.ok((await one.post('/api/rooms', { name: 'Fabi', client: 'app' })).token);

    // Lower than what there is: everybody stays, and nobody new comes.
    await owner('limits', { rooms: 1, members: 2 });
    for (const s of seats) assert.ok((await one.post('/api/sync', { token: s.token })).boot);
    assert.equal((await one.post('/api/join', { room: room.room, name: 'Gil', client: 'web' })).code, 'room_full');
    assert.equal((await one.post('/api/rooms', { name: 'Gil', client: 'app' })).code, 'too_many_rooms');

    // The choice is still there after a restart, and so are the rooms and the people in them.
    await one.stop();
    const two = await start(options);
    for (const s of [...seats, other]) assert.ok((await two.post('/api/sync', { token: s.token })).boot);
    assert.equal((await two.post('/api/join', { room: room.room, name: 'Gil', client: 'web' })).code, 'room_full');
    assert.equal((await two.post('/api/rooms', { name: 'Gil', client: 'app' })).code, 'too_many_rooms');
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('a copy of the groups goes back to the same server or to a new one, and only for the owner', async () => {
  const folders = [0, 1].map(() => mkdtempSync(join(tmpdir(), 'ghostseat-copy-')));
  try {
    const PASSWORD = 'a good password';
    const make = async (extra) => {
      const s = await start({ setupDigest: createHash('sha256').update('key').digest('hex'), ...extra });
      let cookie = '';
      const owner = async (path, body = {}) => {
        const r = await s.post(`/api/admin/${path}`, body, { cookie });
        cookie = r.headers.get('set-cookie')?.split(';')[0] ?? cookie;
        return r;
      };
      await owner('setup', { key: 'key', password: PASSWORD });
      return { ...s, owner };
    };
    const device = (n) => createHash('sha256').update(n).digest('hex');
    const enter = (s, name, keyword) => s.post('/api/access/enter', { keyword, name, client: 'app', device: device(name) }, asApp);
    const knows = async (s, pass) => (await s.post('/api/access', { client: 'app', pass }, asApp)).known;

    const a = await make({ data: folders[0] });
    const { id } = await a.owner('group', { op: 'add', name: 'Friends', keyword: 'Green Apple', limit: 7 });
    await a.owner('required', { on: true });
    const [ana, bia] = [await enter(a, 'Ana', 'green apple'), await enter(a, 'Bia', 'green apple'), await enter(a, 'Eva', 'green apple')];
    const member = async (name) => (await a.owner('state')).groups[0]?.members.find((m) => m.name === name)?.id;
    await a.owner('remove-member', { id: await member('Eva') });

    // Neither a stranger nor a session without the password gets it.
    assert.equal((await a.post('/api/admin/backup', { password: PASSWORD })).code, 'sign_in');
    assert.equal((await a.owner('backup', { password: 'another password' })).code, 'wrong_password');
    const { file } = await a.owner('backup', { password: PASSWORD });
    for (const secret of ['Friends', 'Apple', 'Ana', SECRET, PASSWORD]) assert.ok(!file.includes(secret) && !Buffer.from(JSON.parse(file).data, 'base64').includes(secret), secret);

    // After the copy: a new person, one taken out, and a group that should not be there.
    const caio = await enter(a, 'Caio', 'green apple');
    const room = await a.post('/api/rooms', { name: 'Ana', client: 'app', pass: ana.pass }, asApp);
    await a.post('/api/join', { name: 'Caio', client: 'app', pass: caio.pass, room: room.short }, asApp);
    await a.owner('remove-member', { id: await member('Bia') });
    await a.owner('group', { op: 'add', name: 'Mistake', keyword: 'oops oops' });

    // Nothing changes with a wrong file, a wrong password or only looking.
    const before = readFileSync(join(folders[0], 'groups.json'), 'utf8');
    const cut = JSON.stringify({ ...JSON.parse(file), data: JSON.parse(file).data.slice(0, -20) });
    for (const [body, code] of [[{ file: 'not a copy' }, 'backup_invalid'], [{}, 'backup_invalid'], [{ file: cut }, 'backup_password'], [{ file, filePassword: 'an older password' }, 'backup_password']]) assert.equal((await a.owner('restore', { password: PASSWORD, ...body })).code, code);
    assert.equal((await a.owner('restore', { password: 'another password', file })).code, 'wrong_password');
    const look = await a.owner('restore', { password: PASSWORD, file, check: true });
    assert.deepEqual([look.groups, look.people], [1, 2]);
    assert.equal(readFileSync(join(folders[0], 'groups.json'), 'utf8'), before);

    assert.equal((await a.owner('restore', { password: PASSWORD, file })).status, 200);
    const state = await a.owner('state');
    assert.deepEqual(state.groups.map((g) => [g.id, g.name, g.keyword, g.limit, g.members.map((m) => m.name)]), [[id, 'Friends', 'Green Apple', 7, ['Ana']]]);
    assert.equal(state.required, true);
    assert.equal(state.people, 1, 'Ana stays in the room, and Caio, who is not in the copy, leaves it');
    assert.deepEqual([await knows(a, ana.pass), await knows(a, bia.pass), await knows(a, caio.pass)], [true, false, false]);
    assert.equal((await enter(a, 'Bia', 'green apple')).status, 200, 'taken out after the copy: back with the keyword');
    assert.equal(readFileSync(join(folders[0], 'groups-before-restore.json'), 'utf8'), before);

    // A server made from nothing, with another key and another password.
    const b = await make({ data: folders[1], secret: 'another-secret-only-for-the-tests-987654' });
    await b.owner('password', { old: PASSWORD, password: 'a newer password' });
    assert.equal((await b.owner('restore', { password: 'a newer password', file })).code, 'backup_password');
    assert.equal((await b.owner('restore', { password: 'a newer password', filePassword: PASSWORD, file })).status, 200);
    assert.deepEqual([await knows(b, ana.pass), await knows(b, bia.pass)], [true, true]);
    assert.equal((await enter(b, 'Eva', 'GREEN apple')).status, 200, 'taken out before the copy: back with the keyword');
    assert.equal((await enter(b, 'Davi', 'green apple')).status, 200);
    assert.ok(!readFileSync(join(folders[1], 'groups.json'), 'utf8').includes(SECRET));
  } finally {
    for (const f of folders) rmSync(f, { recursive: true, force: true });
  }
});

test('the key of the copy only downloads it, survives a restart and ends with the password', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'ghostseat-copy-key-'));
  try {
    const PASSWORD = 'a good password';
    const options = { data: folder, setupDigest: createHash('sha256').update('key').digest('hex') };
    let cookie = '';
    const ownerOf = (s) => async (path, body = {}) => {
      const r = await s.post(`/api/admin/${path}`, body, { cookie });
      cookie = r.headers.get('set-cookie')?.split(';')[0] ?? cookie;
      return r;
    };
    const one = await start(options);
    let owner = ownerOf(one);
    await owner('setup', { key: 'key', password: PASSWORD });
    await owner('group', { op: 'add', name: 'Friends', keyword: 'Green Apple' });
    assert.equal((await one.post('/api/copy', {})).code, 'wrong_key', 'no key yet');
    assert.equal((await one.post('/api/admin/copy-key', { op: 'make', password: PASSWORD })).code, 'sign_in');
    assert.equal((await owner('copy-key', { op: 'make', password: 'another password' })).code, 'wrong_password');
    const { key } = await owner('copy-key', { op: 'make', password: PASSWORD });
    assert.ok(!readFileSync(join(folder, 'copy-key.json'), 'utf8').includes(key));
    assert.equal((await owner('state')).copyKey.used, null);
    assert.equal((await one.post('/api/admin/state', {}, { cookie: `ghostseat_admin=${key}` })).signedIn, false, 'it does not open the panel');
    await one.stop();

    const two = await start(options);
    owner = ownerOf(two);
    const [keyFile, out] = [join(folder, 'key.json'), join(folder, 'copy.json')];
    const fetchCopy = (address, k) => {
      writeFileSync(keyFile, JSON.stringify({ address, key: k }));
      return promisify(execFile)(process.execPath, ['scripts/fetch-copy.mjs', out, keyFile]).then((r) => ({ ok: true, ...r }), (e) => ({ ok: false, stdout: e.stdout, stderr: e.stderr }));
    };
    const good = await fetchCopy(two.base, key);
    assert.ok(good.ok, good.stderr);
    const file = readFileSync(out, 'utf8');
    assert.equal(JSON.parse(good.stdout).sha256, createHash('sha256').update(file).digest('hex'));
    assert.ok((await owner('state')).copyKey.used > 0);
    for (const secret of ['Friends', 'Apple', key]) assert.ok(!file.includes(secret) && !Buffer.from(JSON.parse(file).data, 'base64').includes(secret));
    assert.equal((await owner('restore', { password: PASSWORD, filePassword: key, file, check: true })).code, 'backup_password', 'the key does not open the file');
    assert.equal((await owner('restore', { password: PASSWORD, file, check: true })).groups, 1);

    // Never over another copy, never in the open, and nothing left behind when it fails.
    assert.ok(!(await fetchCopy(two.base, key)).ok);
    assert.equal(readFileSync(out, 'utf8'), file);
    rmSync(out);
    for (const [address, k] of [['http://example.com', key], [two.base, 'wrong']]) {
      const bad = await fetchCopy(address, k);
      assert.ok(!bad.ok && !existsSync(out) && !(bad.stdout + bad.stderr).includes(key));
    }

    await owner('password', { old: PASSWORD, password: 'a newer password' });
    assert.equal((await two.post('/api/copy', { key })).code, 'wrong_key', 'a new password ends it');
    assert.equal((await owner('state')).copyKey, null);
    const next = await owner('copy-key', { op: 'make', password: 'a newer password' });
    assert.equal((await two.post('/api/copy', { key: next.key })).status, 200);
    await owner('copy-key', { op: 'remove' });
    for (let i = 0; i < 3; i++) assert.equal((await two.post('/api/copy', { key: next.key })).code, 'wrong_key');
    assert.equal((await two.post('/api/copy', { key: next.key })).code, 'slow_down');
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
