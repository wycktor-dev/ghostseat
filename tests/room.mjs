// The room as it should look: whoever streams has a single tile, the order does not jump, the person's own tiles are
// dimmed, the source changes without stopping, and the sounds. Usage: node tests/room.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { answer, button, createRoom, joinRoom, openApp, openBrowser, playing, run, Server, share, shots, step } from './support.mjs';

const server = await new Server(7822).start();
const pad = process.platform === 'win32' ? spawn('notepad.exe', { stdio: 'ignore' }) : null;
const tiles = (page) => page.evaluate(() => [...document.querySelectorAll('.tile')].filter((q) => !q.inert).sort((a, b) => a.offsetTop - b.offsetTop || a.offsetLeft - b.offsetLeft).map((q) => q.getAttribute('aria-label')));
const names = (page, want) => page.waitForFunction((w) => JSON.stringify([...document.querySelectorAll('.tile')].filter((q) => !q.inert).sort((a, b) => a.offsetTop - b.offsetTop || a.offsetLeft - b.offsetLeft).map((q) => q.getAttribute('aria-label'))) === w, JSON.stringify(want), { timeout: 8000 }).catch(async () => assert.deepEqual(await tiles(page), want));
/** Counts the notes played, without needing a sound output. */
const listen = (page) => page.evaluate(() => {
  window.notas = [];
  const start = OscillatorNode.prototype.start;
  OscillatorNode.prototype.start = function (at) {
    if (this.type === 'sine') window.notas.push(Math.round(this.frequency.value));
    return start.call(this, at);
  };
});
/** After the time sounds wait for one another. */
const heard = async (page) => (await page.waitForTimeout(250), page.evaluate(() => window.notas.splice(0).join(' ')));

const alive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

await run(async () => {
  const ana = await openApp('ana', { server: server.url, size: [1280, 800], args: ['--use-fake-device-for-media-stream'] });
  const link = await createRoom(ana, 'Ana');
  await ana.getByText('Convide seus amigos').waitFor();
  await ana.screenshot({ path: join(shots, 'room-invite.png') });
  // The bottom texts never go behind a tile, and the name sits in its corner, at any size.
  const tidy = async (page, when) => {
    for (const [w, h] of [[1180, 760], [1280, 800], [900, 900], [1600, 640], [560, 700]]) {
      await page.resize(w, h);
      await page.waitForTimeout(450);
      const bad = await page.evaluate(() => {
        const box = (e) => e.getBoundingClientRect();
        const out = [];
        for (const t of document.querySelectorAll('.empty:not([hidden])')) for (const q of document.querySelectorAll('.tile')) if (box(q).bottom > box(t).top && box(q).right > box(t).left && box(q).left < box(t).right) out.push(`${t.className} behind a tile`);
        const c = box(document.querySelector('.clock'));
        if (c.left > 20 || c.top > 20) out.push('timer away from the corner');
        for (const q of document.querySelectorAll('.tile.person, .tile.thumb')) if (box(q).left < c.right && box(q).top < c.bottom) out.push('timer on top of a tile');
        const card = document.querySelector('.invite:not([hidden])');
        if (card) {
          if (Math.abs(innerWidth - box(card).right - 16) > 2 || Math.abs(box(card).top - 16) > 2) out.push('invite away from the top corner');
          for (const b of document.querySelectorAll('.tile button')) if (box(b).width && box(b).top < box(card).bottom && box(b).right > box(card).left) out.push('button behind the invite');
        }
        for (const q of document.querySelectorAll('.tile.person')) if (box(q).bottom - box(q.querySelector('.name')).bottom > 12) out.push('name away from the corner');
        return out;
      });
      assert.deepEqual(bad, [], `${when}, ${w}x${h}`);
    }
    await page.resize(1280, 800);
  };
  await tidy(ana, 'sozinha');
  await ana.locator('.tile.person').click();
  await tidy(ana, 'alone, with the tile enlarged');
  await share(ana);
  await ana.locator('.tile.mine.live').waitFor();
  await tidy(ana, 'sozinha, transmitindo');
  await ana.screenshot({ path: join(shots, 'room-alone-sharing.png') });
  await button(ana, 'Parar transmissão').click();
  await answer(ana, 'Parar');
  await names(ana, ['Ana (você)']);
  await ana.screenshot({ path: join(shots, 'room-alone.png') });
  if (await button(ana, 'Ver em grade').isVisible()) await button(ana, 'Ver em grade').click();
  await listen(ana);
  await heard(ana); // The end of the one that was stopping.
  const bia = await openBrowser('bia');
  await joinRoom(bia, 'Bia', link);
  await names(ana, ['Ana (você)', 'Bia']);
  assert.equal(await ana.getByText('Convide seus amigos').isVisible(), false, 'the invite has to go when someone joins');
  const code = await ana.locator('.code').textContent();
  assert.match(code, /^[B-Z2-9]{3} [B-Z2-9]{3}$/);
  assert.equal(await heard(ana), '392 587', 'someone joined: two rising notes');
  await tidy(ana, 'duas pessoas');
  await ana.locator('.tile.person').first().click();
  await tidy(ana, 'two people, one enlarged');
  await ana.waitForTimeout(400);
  await ana.screenshot({ path: join(shots, 'room-two.png') });
  await button(ana, 'Ver em grade').click();
  const caio = await openApp('caio', { server: server.url, size: [1280, 800] });
  await caio.getByLabel('Seu nome').fill('Caio');
  await button(caio, 'Entrar em uma sala').click();
  // Heard it wrong first, then right.
  await caio.keyboard.type('aaa 111');
  await caio.keyboard.press('Enter');
  await caio.getByText('Sala não encontrada').waitFor();
  await caio.keyboard.press('ControlOrMeta+A');
  await caio.keyboard.type(code.toLowerCase());
  await caio.keyboard.press('Enter');
  await names(ana, ['Ana (você)', 'Bia', 'Caio']);
  // The timer is the same for everyone, also for who arrived later.
  await caio.locator('.clock').waitFor(); // The others hear about them before their own page shows the room.
  // Each page turns its second at its own moment, and a slow machine reads them apart: one of a few looks has to agree.
  const readClocks = () => Promise.all([ana, bia, caio].map((p) => p.evaluate(() => document.querySelector('.clock').textContent.split(':').reduce((t, n) => t * 60 + Number(n), 0))));
  let clocks = await readClocks();
  for (let i = 0; i < 5 && Math.max(...clocks) - Math.min(...clocks) > 1; i++) {
    await ana.waitForTimeout(300);
    clocks = await readClocks();
  }
  assert.ok(clocks[0] > 5 && Math.max(...clocks) - Math.min(...clocks) <= 1, `different timers: ${clocks}`);

  // Whoever streams swaps the initial for the stream, in the same place.
  await heard(ana);
  await share(caio);
  await names(bia, ['Ana', 'Bia (você)', 'Transmissão de Caio']); // A single one: it opens large, with the thumbnails on top.
  assert.equal(await heard(ana), '440 554 831');
  await share(ana);
  await playing(bia, 2);
  await names(bia, ['Transmissão de Ana', 'Bia (você)', 'Transmissão de Caio']);
  await names(ana, ['Sua transmissão', 'Bia', 'Transmissão de Caio']);
  assert.equal(await ana.locator('.tile.mine .name').textContent(), 'Ana (você)');
  await button(ana, 'Ligar câmera').click();
  const box = ana.getByRole('dialog');
  await box.locator('video').evaluate((v) => new Promise((r) => (v.videoWidth ? r() : v.addEventListener('playing', r))));
  await box.getByRole('button', { name: 'Ligar câmera' }).click();
  await names(bia, ['Transmissão de Ana', 'Ana', 'Bia (você)', 'Transmissão de Caio']);
  await ana.waitForTimeout(1500);
  await ana.mouse.move(300, 750);
  await ana.waitForTimeout(500);
  await ana.screenshot({ path: join(shots, 'room-app.png') });
  await bia.mouse.move(300, 700);
  await bia.waitForTimeout(300);
  await bia.screenshot({ path: join(shots, 'room-browser.png') });
  assert.equal(await ana.getByText('Convide seus amigos').isVisible(), false);
  step('join by the dictated code, and each person in a single place, with the camera next to their stream');

  const seen = (page, sel) => page.locator(sel).first().evaluate((e) => Number(getComputedStyle(e).opacity));
  assert.ok((await seen(ana, '.tile.mine')) < 0.9 && (await seen(ana, '.tile.me')) < 0.9);
  assert.equal(await seen(bia, '.tile.stream[aria-label="Transmissão de Ana"]'), 1);
  const big = bia.locator('.tile.stream[aria-label="Transmissão de Caio"]');
  await big.click();
  await bia.waitForTimeout(400);
  assert.match(await big.getAttribute('class'), /focus/);
  assert.equal(await big.evaluate((e) => getComputedStyle(e).cursor), 'pointer');
  await bia.screenshot({ path: join(shots, 'room-enlarged.png') });
  await big.click({ position: { x: 300, y: 200 } });
  await bia.waitForTimeout(400);
  assert.doesNotMatch(await big.getAttribute('class'), /focus/);
  step("the hand shows on the enlarged tile, the click shrinks it, and the person's own tiles are dimmed");

  // Stop watching one without touching the other: it really stops arriving, and comes back whole.
  const [hers, his] = ['Ana', 'Caio'].map((n) => bia.locator(`.tile.stream[aria-label="Transmissão de ${n}"]`));
  const viewers = () => ana.evaluate(() => /(\d+) espectador/.exec(document.querySelector('.bar').textContent)[1]);
  assert.equal(await viewers(), '2');
  await hers.hover();
  await hers.getByRole('button', { name: 'Parar de assistir' }).click();
  const resume = hers.getByRole('button', { name: 'Assistir transmissão' });
  await resume.waitFor();
  await ana.waitForFunction(() => /1 espectador/.test(document.querySelector('.bar').textContent), null, { timeout: 5000 });
  const mid = await hers.evaluate((q) => { const b = q.querySelector('.middle button').getBoundingClientRect(); const r = q.getBoundingClientRect(); return { dx: Math.abs(b.x + b.width / 2 - r.x - r.width / 2), dy: Math.abs(b.y + b.height / 2 - r.y - r.height / 2), h: b.height, still: Number(getComputedStyle(q.querySelector('.still')).opacity), stream: q.querySelector('video').srcObject }; });
  assert.ok(mid.dx < 3 && mid.dy < 12 && mid.h >= 44 && mid.still > 0 && mid.still < 0.4 && !mid.stream, JSON.stringify(mid));
  assert.equal(await hers.locator('.volume').isVisible(), false);
  const other = await his.locator('video').evaluate((v) => v.currentTime);
  await bia.waitForTimeout(700);
  await bia.screenshot({ path: join(shots, 'room-not-watching.png') });
  assert.ok((await his.locator('video').evaluate((v) => v.currentTime)) > other + 0.4, 'the other stream stopped');
  await resume.click();
  await playing(bia, 2);
  assert.equal(await viewers(), '2');
  assert.equal(await resume.count(), 0);
  step('stop watching a stream and come back, without touching the other');

  // Changing the source: a button only for that, next to the one that stops. Nothing opens on hover.
  const video = '.tile.stream[aria-label="Transmissão de Ana"] video';
  const state = () => bia.evaluate((s) => { const v = document.querySelector(s); return { t: v.currentTime, w: v.videoWidth, h: v.videoHeight }; }, video);
  assert.equal((await state()).w / (await state()).h > 1.7, true);
  const before0 = await ana.evaluate(() => document.querySelectorAll('.bar *').length);
  await button(ana, 'Parar transmissão').hover();
  await ana.waitForTimeout(700);
  assert.equal(await ana.evaluate(() => document.querySelectorAll('.bar *').length), before0, 'something opened without a click');
  assert.equal(await ana.locator('dialog[open], [role=menu]:popover-open').count(), 0);
  assert.match(await button(ana, 'Parar transmissão').getAttribute("class"), /\bdanger\b/);
  const trade = button(ana, 'Trocar janela ou tela');
  await trade.click();
  await ana.getByRole('dialog').getByText('Janela', { exact: true }).click();
  // On Windows the list belongs to the app: pick the first one.
  if (process.platform === 'win32') await ana.locator('.source').first().click({ timeout: 10_000 });
  // The notice about the sound sits in an icon, next to the name, and opens with the mouse or the keyboard.
  const about = ana.getByRole('dialog').getByRole('tooltip', { includeHidden: true });
  assert.equal(await about.evaluate((e) => getComputedStyle(e).visibility), 'hidden');
  await ana.getByRole('dialog').getByRole('button', { name: 'Sobre o som' }).focus();
  await ana.waitForTimeout(250);
  assert.equal(await about.evaluate((e) => getComputedStyle(e).visibility), 'visible');
  await ana.screenshot({ path: join(shots, 'room-share.png') });
  assert.equal(await ana.getByRole('dialog').getByLabel('Transmitir o som').isChecked(), true);
  const before = await state();
  const t0 = Date.now();
  await ana.getByRole('dialog').getByRole('button', { name: 'Trocar' }).click();
  await bia.waitForFunction((s) => { const v = document.querySelector(s); return v.videoWidth / v.videoHeight < 1.5; }, video, { timeout: 10_000 });
  await bia.waitForTimeout(1500);
  const after = await state();
  const lost = Date.now() - t0 - (after.t - before.t) * 1000;
  assert.ok(lost < 900, `the video stopped for ${Math.round(lost)} ms in the change`);
  assert.equal(await ana.locator('dialog[open]').count(), 0);
  assert.equal(await trade.isEnabled(), true);
  step(`change the source with its own button, without dropping viewers (stopped for ${Math.max(0, Math.round(lost))} ms)`);

  // Changing cameras does not drop anyone's picture.
  await ana.mouse.move(400, 300 + Math.random() * 40); // The controls may be hidden.
  await button(ana, 'Opções de câmera').click();
  await ana.getByRole('dialog').getByRole('button', { name: 'Aplicar' }).click();
  await bia.waitForTimeout(800);
  assert.equal(await bia.locator('.tile.person.live').count(), 1);

  // Everyone sees who watches each stream.
  const audienceOf = (page, who) => page.locator(`.tile[aria-label="${who}"] .viewers`).getAttribute('aria-label');
  await ana.waitForFunction(() => /Bia/.test(document.querySelector('.tile.mine .viewers')?.getAttribute('aria-label')));
  await bia.waitForFunction(() => [...document.querySelectorAll('.tile.stream .viewers')].every((v) => /Bia \(você\)/.test(v.getAttribute('aria-label'))));
  assert.match(await audienceOf(ana, 'Sua transmissão'), /^2 espectadores: Bia, Caio$/);
  step('each stream says how many watch it, and who');

  // Statistics: off until asked, for the viewer and for who streams.
  assert.equal(await bia.locator('.stats:visible').count(), 0);
  for (const page of [ana, bia]) {
    await page.mouse.move(400, 300 + Math.random() * 40);
    await button(page, 'Configurações').click();
    await page.getByRole('dialog').getByLabel('Estatísticas da transmissão').check();
    await page.getByRole('dialog').getByRole('button', { name: 'Fechar' }).click();
  }
  const arrives = await bia.waitForFunction(() => [...document.querySelectorAll('.stats:not([hidden])')].map((d) => d.innerText).find((t) => /Recebendo\s+[1-9\d,]+ Mbps/.test(t)), null, { timeout: 8000 }).then((v) => v.jsonValue());
  for (const what of [/\d+ × \d+, \d+ FPS/, /H264/, /Latência da rede\s+\d+ ms/, /Pacotes perdidos\s+0,0%/, /Rede local|Internet/]) assert.match(arrives, what);
  const leaves = await ana.waitForFunction(() => { const t = document.querySelector('.tile.mine .stats:not([hidden])')?.innerText; return /Velocidade estimada\s+[\d,]+ Mbps/.test(t) && t; }, null, { timeout: 8000 }).then((v) => v.jsonValue());
  for (const what of [/Codificador\s+\w+/, /Enviando no total/, /Bia/, /Caio/]) assert.match(leaves, what);
  await bia.screenshot({ path: join(shots, 'room-stats.png') });
  await ana.screenshot({ path: join(shots, 'room-stats-mine.png') });
  await bia.waitForTimeout(300);
  step('statistics of what arrives and of what goes out to each person, only for who turns them on');

  // At any width, streaming and with the code covered: nothing on the left leaves its place or sits on something else.
  const clear = async (page, when) => {
    for (const w of [1280, 1000, 860, 760, 700, 620, 560, 480]) {
      await page.resize(w, 700);
      await page.waitForTimeout(450);
      await page.mouse.move(w / 2, 300 + Math.random() * 40);
      const bad = await page.evaluate(() => {
        const box = (e) => e.getBoundingClientRect();
        const cross = (a, b) => a.width && b.width && a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
        const out = [];
        const left = [...document.querySelectorAll('.side.left > *')].filter((e) => box(e).width);
        const others = [...document.querySelectorAll('.group, .bar > .danger, .side.end > *')].filter((e) => box(e).width);
        for (const e of left) {
          if (box(e).left < 0 || box(e).right > innerWidth) out.push(`${e.className} off the window`);
          for (const c of e.children) if (box(c).width && (box(c).left < box(e).left - 1 || box(c).right > box(e).right + 1)) out.push(`${e.className} spills`);
          for (const o of others) if (cross(box(e), box(o))) out.push(`${e.className} on ${o.className}`);
          if (document.querySelector('.room').dataset.bar === 'above') for (const t of document.querySelectorAll('.tile')) if (getComputedStyle(t).visibility !== 'hidden' && cross(box(e), box(t))) out.push(`${e.className} on a tile`);
        }
        for (const [i, a] of left.entries()) for (const b of left.slice(i + 1)) if (cross(box(a), box(b))) out.push(`${a.className} on ${b.className}`);
        return out;
      });
      assert.deepEqual(bad, [], `${when}, ${w} wide`);
    }
    await page.resize(1280, 800);
    await page.waitForTimeout(400);
  };
  await clear(ana, 'streaming a window');
  await clear(caio, 'with the code covered');
  step('the left side of the bar fits at any width, without covering anything');

  // Streaming the whole screen, viewers would read the code: it is covered, copies without showing, and an eye shows it.
  // The person's own preview stays.
  const written = () => caio.locator('.code').innerText();
  assert.doesNotMatch(await written(), /[A-Z0-9]/);
  await caio.mouse.move(400, 310);
  await caio.locator('.code').click();
  await caio.getByText('Código copiado').waitFor();
  assert.doesNotMatch(await written(), /[A-Z0-9]/);
  await button(caio, 'Mostrar código').click();
  assert.equal(await written(), code);
  await button(caio, 'Ocultar código').click();
  assert.doesNotMatch(await written(), /[A-Z0-9]/);
  assert.ok(await caio.evaluate(() => document.querySelector('.tile.mine.live video').videoWidth), 'the preview is gone');
  step('streaming the whole screen, the code is covered and the preview shows');

  // Two clicks never open full screen. In full screen, the controls hide even with the mouse still over a button.
  const tileBox = await bia.locator('.tile.stream').first().boundingBox();
  await bia.mouse.dblclick(tileBox.x + tileBox.width / 2, tileBox.y + tileBox.height / 2);
  await bia.waitForTimeout(400);
  assert.equal(await bia.evaluate(() => !!document.fullscreenElement), false, 'a double click opened full screen');
  await button(bia, 'Tela cheia').click();
  await bia.waitForFunction(() => document.fullscreenElement);
  await bia.waitForFunction(() => document.querySelector('.room.quiet'), null, { timeout: 15_000 });
  await bia.waitForTimeout(400);
  assert.equal(await bia.evaluate(() => getComputedStyle(document.querySelector('.bar')).opacity), '0');
  await bia.mouse.move(300, 300);
  assert.equal(await bia.locator('.room.quiet').count(), 0, 'moving the mouse brings them back');
  await button(bia, 'Sair da tela cheia').click();
  if (await button(bia, 'Ver em grade').isVisible()) await button(bia, 'Ver em grade').click();
  step('full screen only opens with its button, and the controls hide in it');

  // Leaving while streaming is one sound for the others, and one for whoever leaves.
  await heard(ana);
  await caio.mouse.move(400, 300 + Math.random() * 40); // The controls may be hidden.
  await button(caio, 'Parar transmissão').click();
  await answer(caio, 'Parar');
  await names(ana, ['Sua transmissão', 'Ana (você)', 'Bia', 'Caio']);
  assert.equal(await button(caio, 'Trocar janela ou tela').isVisible(), false, 'it only shows while streaming');
  await ana.waitForTimeout(600);
  await caio.mouse.move(400, 300 + Math.random() * 40); // The controls may be hidden.
  await button(caio, 'Sair da sala').click();
  await answer(caio, 'Sair');
  await names(ana, ['Sua transmissão', 'Ana (você)', 'Bia']);
  await ana.waitForTimeout(300);
  assert.equal(await heard(ana), '740 494 523 349');
  await ana.mouse.move(400, 300 + Math.random() * 40); // The controls may be hidden.
  await button(ana, 'Configurações').click();
  await ana.getByRole('dialog').getByLabel('Efeitos sonoros').uncheck();
  await ana.getByRole('dialog').getByRole('button', { name: 'Fechar' }).click();
  await button(ana, 'Desligar câmera').click();
  await names(ana, ['Sua transmissão', 'Bia']);
  assert.equal(await heard(ana), '', 'it played with the sounds off');
  step('the sounds follow the room and can be turned off');

  // The system asked to close: streaming or not, it closes without asking, and leaves the room soon.
  const t1 = Date.now();
  process.kill(ana.pid, 'SIGTERM');
  // On Windows this kills at once, like a crash: the person shows as away within seconds.
  await bia.waitForFunction(() => document.querySelectorAll('.tile').length === 1 || document.querySelector('.tile.away'), null, { timeout: 15_000 });
  for (let i = 0; i < 40 && alive(ana.pid); i++) await bia.waitForTimeout(250);
  assert.equal(alive(ana.pid), false, 'the app stayed open');
  step(`closing from outside does not ask, and the room notices (${((Date.now() - t1) / 1000).toFixed(1)} s)`);
}, server);
pad?.kill();
process.exit();
