// No dialog changes size or place by itself: whatever takes time to load already has its space reserved.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { button, createRoom, openApp, openBrowser, run, Server, shots, step } from './support.mjs';

const SLOW = 1500;
const server = await new Server(7827).start();

/** Keeps every size and position of the dialog, frame by frame, after the opening animation ends. */
const watch = (page) => page.evaluate(() => {
  const d = document.querySelector('dialog[open]') ?? document.querySelector('.card');
  window.sizes = [];
  const from = performance.now();
  const look = () => {
    const r = d.getBoundingClientRect();
    const now = [r.x, r.y, r.width, r.height].map((v) => Math.round(v * 10) / 10).join(' ');
    if (performance.now() - from > 400 && window.sizes.at(-1) !== now) window.sizes.push(now);
    if (d.isConnected) requestAnimationFrame(look);
  };
  look();
});
const still = async (page, name) => {
  const sizes = await page.evaluate(() => window.sizes);
  assert.equal(sizes.length, 1, `${name} changed size by itself: ${JSON.stringify(sizes)}`);
};

await run(async () => {
  const ana = await openApp('ana', { server: server.url, size: [1100, 860] });
  // Settings: the usage only arrives after the first measurement.
  await button(ana, 'Configurações').click();
  await ana.getByRole('dialog').getByText('Avançado', { exact: true }).click();
  await ana.waitForTimeout(400);
  await watch(ana);
  await ana.getByRole('dialog').getByText(/^Em uso: [\d.,]+ MB$/).waitFor({ timeout: 8000 });
  await ana.waitForTimeout(600);
  await still(ana, 'Settings');
  // Opening and closing Advanced changes the height, because the person asked: smoothly, not at once.
  // It is measured on Advanced itself: the dialog may be at its maximum height before and after.
  const steps = await ana.evaluate(async () => {
    const d = document.querySelector('.advanced');
    const seen = new Set();
    d.querySelector('summary').click();
    for (const end = performance.now() + 500; performance.now() < end; await new Promise(requestAnimationFrame)) seen.add(Math.round(d.offsetHeight));
    return seen.size;
  });
  assert.ok(steps >= 4, `closed all at once: ${steps}`);
  await ana.keyboard.press('Escape');
  await ana.waitForTimeout(350);
  step('the settings keep their size while measuring, and Advanced opens and closes smoothly');

  // Picking what to share, with a slow list of windows and a slow test of the computer.
  for (const [name, found, best] of [['full', 12, '480p30'], ['empty', 0, null]]) {
    await ana.evaluate(async ([ms, found, best]) => {
      const { askShare } = await import('/js/ui/share.mjs');
      const { MODES } = await import('/js/settings.mjs');
      const late = (v) => new Promise((r) => setTimeout(r, ms, v));
      const all = Array.from({ length: found }, (_, i) => ({ id: `w${i}`, kind: 'window', name: `Janela ${i}`, window: i, image: '', icon: '' }));
      askShare({ ownPicker: true, sources: () => late(all), limits: MODES.auto.limits, best: late(best) });
    }, [SLOW, found, best]);
    const box = ana.getByRole('dialog');
    await box.getByText('Carregando…').waitFor();
    await watch(ana);
    await ana.waitForTimeout(500);
    await ana.screenshot({ path: join(shots, `dialogs-loading.png`) });
    await (found ? box.locator('.source').first() : box.getByText('Nenhuma janela aberta')).waitFor();
    await ana.waitForTimeout(500);
    await still(ana, `Share, with the list ${name}`);
    if (best) {
      assert.equal(await box.locator('input[name=height]:checked').getAttribute('value'), '480', 'it starts at what the computer can take');
      await box.getByText('1080p', { exact: true }).click();
      await box.getByText('Pode travar neste computador').waitFor();
      await still(ana, 'Share, with a heavy quality');
    }
    await box.getByText('Tela inteira', { exact: true }).click();
    await box.getByText('Nenhuma tela encontrada').waitFor();
    await still(ana, 'Share, when changing the kind');
    await ana.screenshot({ path: join(shots, `dialogs-list-${name}.png`) });
    await ana.keyboard.press('Escape');
    await ana.waitForTimeout(300);
  }
  step('the share dialog keeps its size while the list and the test load');

  // In a short window the options scroll, and the buttons stay in view.
  await ana.resize(900, 560);
  await ana.evaluate(async () => {
    const { askShare } = await import('/js/ui/share.mjs');
    const { MODES } = await import('/js/settings.mjs');
    const all = Array.from({ length: 12 }, (_, i) => ({ id: `w${i}`, kind: 'window', name: `Janela ${i}`, window: i, image: '', icon: '' }));
    askShare({ ownPicker: true, sources: async () => all, limits: MODES.auto.limits, best: Promise.resolve(null) });
  });
  const short = ana.getByRole('dialog');
  await short.locator('.source').first().click();
  await ana.waitForTimeout(400);
  for (const [where, top] of [['start', 0], ['middle', 120], ['end', 9999]]) {
    const seen = await short.evaluate((d, top) => {
      d.scrollTop = top;
      const box = d.getBoundingClientRect();
      return { scrolls: d.scrollHeight > d.clientHeight + 20, all: [...d.querySelectorAll('.actions button')].every((b) => {
        const r = b.getBoundingClientRect();
        return r.bottom <= box.bottom && b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }) };
    }, top);
    assert.deepEqual(seen, { scrolls: true, all: true }, `the buttons are out of view at the ${where}`);
    await ana.waitForTimeout(200);
    await ana.screenshot({ path: join(shots, `dialogs-short-${where}.png`) });
  }
  await ana.keyboard.press('Escape');
  await ana.resize(1100, 860);
  await ana.waitForTimeout(300);
  step('in a short window, the buttons of the share dialog stay in view');

  // The camera, with slow permission and list, working and failing.
  const link = await createRoom(ana, 'Ana', 'segredo');
  await ana.evaluate((ms) => {
    const [get, list] = ['getUserMedia', 'enumerateDevices'].map((k) => navigator.mediaDevices[k].bind(navigator.mediaDevices));
    navigator.mediaDevices.getUserMedia = async (c) => (await new Promise((r) => setTimeout(r, ms)), window.falha ? Promise.reject(new DOMException('', window.falha)) : get(c));
    navigator.mediaDevices.enumerateDevices = async () => (await new Promise((r) => setTimeout(r, 400)), list());
  }, SLOW);
  for (const reason of ['', 'NotFoundError', 'NotAllowedError', 'NotReadableError']) {
    await ana.evaluate((r) => (window.falha = r), reason);
    await button(ana, 'Ligar câmera').click();
    await watch(ana);
    await ana.waitForTimeout(SLOW + 1200);
    await still(ana, `Camera ${reason}`);
    await ana.keyboard.press('Escape');
    await ana.waitForTimeout(300);
  }
  step('the camera dialog keeps its size, working or failing');

  // Whoever opens the link: the password does not show up later.
  const bia = await openBrowser('bia');
  await bia.route('**/api/look', async (r) => (await new Promise((ok) => setTimeout(ok, SLOW)), r.continue()));
  await bia.goto(link);
  await bia.locator('.spinner').waitFor();
  assert.equal(await bia.locator('.card').count(), 0);
  await bia.locator('.card').waitFor();
  await watch(bia);
  assert.equal(await bia.getByLabel('Senha da sala').isVisible(), true);
  await bia.getByLabel('Seu nome').fill('Bia');
  await bia.getByLabel('Senha da sala').fill('errada');
  await button(bia, 'Entrar').click();
  await bia.getByText('Senha incorreta. Tente novamente.').waitFor();
  await bia.waitForTimeout(500);
  await still(bia, 'Joining by link');
  await bia.screenshot({ path: join(shots, 'dialogs-join.png') });
  step('joining by link already shows the password, and the error has its place');
}, server);
