import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { DAY, emptyData, Groups, plainKeyword } from '../server/src/groups.mjs';
import { Tokens } from '../server/src/token.mjs';

const SECRET = 'secret-only-for-the-tests-0123456789';
function make({ data = emptyData() } = {}) {
  const clock = { t: 1_000_000_000 };
  let saves = 0;
  const groups = new Groups({ data, tokens: new Tokens(SECRET), secret: SECRET, now: () => clock.t, save: () => saves++ });
  return { groups, clock, data, saves: () => saves };
}
const device = (n) => createHash('sha256').update(`pc ${n}`).digest('hex');
const seen = (g, id) => g.overview().groups.find((x) => x.id === id);

test('the keyword works however it is typed, and only the right one', () => {
  const { groups } = make();
  const id = groups.add({ name: 'Forest', keyword: 'Maçã Verde' });
  const { pass } = groups.enter({ keyword: ' maca  VERDE', name: 'Ana', client: 'app' });
  assert.ok(groups.visit(pass));
  assert.equal(seen(groups, id).members[0].name, 'Ana');
  for (const keyword of ['', 'maca', null, 'verde maca']) assert.throws(() => groups.enter({ keyword, name: 'X' }), { code: 'wrong_keyword' });
  assert.equal(groups.visit('something else'), null);
  assert.equal(plainKeyword('  Árvore 1 '), 'arvore1');
});

test('two groups cannot share a keyword, and bad values are refused', () => {
  const { groups } = make();
  groups.add({ name: 'A', keyword: 'forest' });
  const b = groups.add({ name: 'B', keyword: 'desert' });
  assert.throws(() => groups.add({ name: 'C', keyword: 'FOREST' }), { code: 'keyword_taken' });
  assert.throws(() => groups.change(b, { keyword: 'Forest' }), { code: 'keyword_taken' });
  groups.change(b, { keyword: 'Desert' }); // Its own does not count.
  assert.throws(() => groups.add({ name: 'C', keyword: 'abc' }), { code: 'keyword_short' });
  assert.throws(() => groups.add({ name: ' ', keyword: 'mountain' }), { code: 'name_missing' });
  for (const limit of [0, -1, 1.5, '10', 9999]) assert.throws(() => groups.change(b, { limit }), { code: 'bad_limit' });
});

test('a full group lets nobody else in, and a lower limit takes nobody out', () => {
  const { groups } = make();
  const id = groups.add({ name: 'A', keyword: 'forest', limit: 2 });
  const [a, b] = ['Ana', 'Bia'].map((name) => groups.enter({ keyword: 'forest', name, client: 'web' }));
  assert.throws(() => groups.enter({ keyword: 'forest', name: 'Caio', client: 'web' }), { code: 'group_full' });
  groups.change(id, { limit: 1 });
  assert.deepEqual([seen(groups, id).taken, seen(groups, id).limit], [2, 1]);
  assert.ok(groups.visit(a.pass) && groups.visit(b.pass));
  assert.ok(groups.enter({ keyword: 'forest', name: 'Ana', client: 'web', pass: a.pass }), 'whoever is in can type it again');
  groups.change(id, { limit: 3 });
  assert.ok(groups.enter({ keyword: 'forest', name: 'Caio', client: 'web' }));
});

test('a seat belongs to the device: another name or a reinstall is the same person', () => {
  const { groups } = make();
  const id = groups.add({ name: 'A', keyword: 'forest' });
  const first = groups.enter({ keyword: 'forest', name: 'Ana', client: 'app', device: device(1) });
  groups.visit(first.pass, 'Aninha');
  const again = groups.enter({ keyword: 'forest', name: 'Anna', client: 'app', device: device(1) });
  assert.equal(again.id, first.id);
  assert.equal(groups.visit(first.pass), null, 'the old pass gives way to the new one');
  const [m, ...rest] = seen(groups, id).members;
  assert.deepEqual([rest.length, m.name, m.before], [0, 'Anna', ['Aninha', 'Ana']]);
  assert.notEqual(groups.enter({ keyword: 'forest', name: 'Bia', client: 'app', device: device(2) }).id, first.id);
});

test('seven days away free the seat, and every visit renews them', () => {
  const { groups, clock } = make();
  const id = groups.add({ name: 'A', keyword: 'forest', limit: 1 });
  const ana = groups.enter({ keyword: 'forest', name: 'Ana', client: 'web' });
  for (let i = 0; i < 4; i++) {
    clock.t += 6 * DAY;
    assert.equal(groups.visit(ana.pass), ana.id);
  }
  clock.t += 7 * DAY;
  assert.equal(groups.visit(ana.pass), null);
  assert.deepEqual([seen(groups, id).taken, seen(groups, id).members[0].active], [0, false]);
  const bia = groups.enter({ keyword: 'forest', name: 'Bia', client: 'web' });
  assert.throws(() => groups.enter({ keyword: 'forest', name: 'Ana', client: 'web', pass: ana.pass }), { code: 'group_full' });
  groups.change(id, { limit: 2 });
  assert.equal(groups.enter({ keyword: 'forest', name: 'Ana', client: 'web', pass: ana.pass }).id, ana.id, 'the same record comes back');
  clock.t += 60 * DAY;
  assert.equal(seen(groups, id).members.length, 0, 'forgotten after a while');
  assert.equal(groups.visit(bia.pass), null);
});

test('nobody runs out of time in the middle of a room', () => {
  const { groups, clock } = make();
  groups.add({ name: 'A', keyword: 'forest' });
  const ana = groups.enter({ keyword: 'forest', name: 'Ana', client: 'web' });
  for (let i = 0; i < 20; i++) {
    clock.t += DAY;
    assert.equal(groups.staying(ana.id), true);
  }
  assert.equal(groups.visit(ana.pass), ana.id);
  assert.equal(groups.staying('nobody'), false);
});

test('someone removed loses access and comes back with the keyword, on the same device too', () => {
  const { groups, data } = make();
  groups.add({ name: 'A', keyword: 'forest' });
  const ana = groups.enter({ keyword: 'forest', name: 'Ana Unique', client: 'app', device: device(1) });
  const bia = groups.enter({ keyword: 'forest', name: 'Bia', client: 'web' });
  groups.removeMember(ana.id);
  groups.removeMember(bia.id);
  assert.equal(groups.visit(ana.pass), null);
  assert.equal(data.blocked.length, 2);
  assert.ok(!JSON.stringify(data).includes('Unique'), 'the name is gone');
  for (const who of [{ client: 'app', device: device(1) }, { client: 'web', pass: bia.pass }]) {
    assert.throws(() => groups.enter({ keyword: 'wrong', name: 'Back', ...who }), { code: 'wrong_keyword' });
    const back = groups.enter({ keyword: 'forest', name: 'Back', ...who });
    assert.equal(groups.visit(back.pass), back.id);
  }
  assert.equal(data.blocked.length, 0, 'nothing is left of having been removed');
  assert.ok(groups.enter({ keyword: 'forest', name: 'Caio', client: 'app', device: device(2) }));
});

test('changing the keyword keeps who is in, and removing the group takes everyone out', () => {
  const { groups } = make();
  const id = groups.add({ name: 'A', keyword: 'forest' });
  const ana = groups.enter({ keyword: 'forest', name: 'Ana', client: 'web' });
  groups.setRequired(true);
  groups.change(id, { keyword: 'mountain' });
  assert.equal(groups.visit(ana.pass), ana.id);
  assert.throws(() => groups.enter({ keyword: 'forest', name: 'Bia' }), { code: 'wrong_keyword' });
  assert.deepEqual(groups.remove(id), [ana.id]);
  assert.equal(groups.visit(ana.pass), null);
  assert.equal(groups.required, true, 'it does not open to everyone by itself');
  groups.setRequired(false);
  assert.throws(() => groups.setRequired(true), { code: 'no_groups' });
});

test('nothing on disk shows a keyword, a pass or a device', () => {
  const { groups, data, saves } = make();
  groups.add({ name: 'A', keyword: 'very-secret-forest' });
  const { pass } = groups.enter({ keyword: 'very-secret-forest', name: 'Ana', client: 'app', device: device(1) });
  const disk = JSON.stringify(data);
  for (const secret of ['very-secret-forest', pass, device(1)]) assert.ok(!disk.includes(secret));
  const before = saves();
  for (let i = 0; i < 50; i++) groups.visit(pass, 'Ana');
  assert.equal(saves(), before, 'polling does not write to disk');
  const other = new Groups({ data: JSON.parse(disk), tokens: new Tokens(SECRET), secret: SECRET, now: () => 1_000_000_000 });
  assert.ok(other.visit(pass), 'it survives a restart');
});
