// What the screen tests share: server, apps without a window or sound, and a browser.
import './tmp.mjs';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron, chromium } from 'playwright-core';

export const root = fileURLToPath(new URL('..', import.meta.url));
// TEST_APP=path tests the app already packaged.
const packed = process.env.TEST_APP;
const localElectron = existsSync(join(root, 'app/node_modules')) ? createRequire(join(root, 'app/package.json'))('electron') : packed;
export const shots = join(root, 'tests/output');
mkdirSync(shots, { recursive: true });
const tmp = mkdtempSync(join(tmpdir(), 'ghostseat-teste-'));
/** Never the camera of the person whose computer this is: a test opens a fake one, always. */
const quiet = ['--use-fake-device-for-media-stream', '--mute-audio', ...(process.platform === 'linux' ? [`--ozone-platform=${process.env.OZONE ?? 'headless'}`, '--no-sandbox'] : [])];
const closers = [];

/** A signaling server only for the test. */
export class Server {
  constructor(port, env = {}) {
    this.port = port;
    this.env = env;
    this.url = `http://localhost:${port}`;
  }

  async start() {
    this.child = spawn(process.execPath, [join(root, 'server/index.mjs')], { env: { ...process.env, PORT: String(this.port), GHOSTSEAT_DATA_DIR: join(tmp, 'data'), ...this.env }, stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((r) => this.child.stdout.once('data', r));
    return this;
  }

  async kill() {
    this.child.kill('SIGKILL');
    await new Promise((r) => this.child.once('exit', r));
  }
}

export const step = (s) => console.log(`✓ ${s}`);

function listen(page, name) {
  page.on('pageerror', (e) => console.log(`[${name}] erro: ${e.message}`));
  page.on('console', (m) => ['error', 'warning'].includes(m.type()) && !/Failed to load resource/.test(m.text()) && console.log(`[${name}] ${m.text()}`));
  return page;
}

/** `plain`: always the app from this folder. `installed`: the path of another one. `loud`: plays sound for real. Give it an output nobody hears (PULSE_SINK). */
export async function openApp(name, { server, args = [], size, env = {}, loud = false, plain = false, installed = !plain && packed }) {
  const a = await _electron.launch({ executablePath: installed || localElectron, args: [...(installed ? [] : [join(root, 'app')]), ...quiet.filter((q) => !loud || q !== '--mute-audio'), ...args], env: { ...process.env, GHOSTSEAT_SERVER: server, GHOSTSEAT_PROFILE: join(tmp, name), GHOSTSEAT_TEST_IMAGE: 'smpte', ...env } });
  // Close directly: while streaming, the app would ask first.
  closers.push(() => a.evaluate(({ app }) => app.exit(0)).catch(() => {}));
  const page = listen(await a.firstWindow(), name);
  if (size) await a.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setContentSize(w, h), size);
  // On Windows, a.process() is a middleman: the right number is the one the app itself tells.
  page.pid = await a.evaluate(() => process.pid);
  page.resize = (w, h) => a.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setContentSize(w, h), [w, h]);
  /** Where the window is, according to the app itself. On Wayland it does not know. */
  page.bounds = () => a.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0];
    const b = w.getBounds();
    return { x: b.x, y: b.y, w: b.width, h: b.height, above: w.isAlwaysOnTop() };
  });
  /** Closes as the person would, by the window. */
  page.quit = async () => {
    const gone = new Promise((r) => a.process().once('exit', r));
    await page.evaluate(() => window.ghostseat.close()).catch(() => {});
    await gone;
  };
  /** What each process of the app takes, in MB: what only it has, and what is in the memory of the computer now. */
  page.processes = () => a.evaluate(({ app }) => app.getAppMetrics().map((m) => ({ type: m.name ?? m.type, own: Math.round((m.memory.privateBytes ?? 0) / 1024), now: Math.round(m.memory.workingSetSize / 1024) })));
  page.clipboard = () => a.evaluate(({ clipboard }) => clipboard.readText());
  return page;
}

/** The server app, from this folder or from TEST_HOST. `hide()` closes its window and says if it still shows. */
export async function openHost({ dir, env = {} }) {
  const file = process.env.TEST_HOST;
  const a = await _electron.launch({ executablePath: file ?? localElectron, args: [...(file ? [] : [join(root, 'host')]), ...quiet], env: { ...process.env, GHOSTSEAT_PROFILE: dir, ...env } });
  closers.push(() => a.evaluate(({ app }) => app.exit(0)).catch(() => {}));
  const page = listen(await a.firstWindow(), 'host');
  await a.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(980, 780)); // Without a screen, it starts at the minimum.
  page.hide = () => a.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0];
    w.close();
    return w.isVisible();
  });
  /** Where the next download goes, without the dialog of the system. */
  page.saveDownloads = (path) => a.evaluate(({ session }, to) => void session.defaultSession.once('will-download', (_e, item) => item.setSavePath(to)), path);
  return page;
}

/**
 * Opens an installed app like the menu does, without the Node debugger: that one holds a closing app open.
 * Resolves with its page, reached through the port.
 */
export async function openInstalled(file, port, { env = {}, args = [] } = {}) {
  spawn(file, [`--remote-debugging-port=${port}`, '--mute-audio', ...args], { env: { ...process.env, GHOSTSEAT_TEST_IMAGE: 'smpte', ...env }, stdio: 'ignore', detached: true }).unref();
  for (const end = Date.now() + 40_000; Date.now() < end; await new Promise((r) => setTimeout(r, 250))) {
    const remote = await chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => null);
    const page = remote?.contexts()[0]?.pages()[0];
    if (page) return page;
    await remote?.close();
  }
  throw new Error(`${file} did not open`);
}

let browser;
export async function openBrowser(name, { locale = process.env.GHOSTSEAT_TEST_LANG } = {}) {
  if (!browser) {
    browser = await chromium.launch({ executablePath: process.env.TEST_BROWSER ?? '/usr/bin/brave-browser', headless: true, args: ['--mute-audio', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
    closers.push(() => browser.close());
  }
  return listen(await (await browser.newContext({ locale })).newPage(), name);
}

export const button = (page, name) => page.getByRole('button', { name, exact: true });
/** Confirms the question that appears before something that cannot be undone. */
export const answer = (page, yes) => page.getByRole('dialog').getByRole('button', { name: yes, exact: true }).click();
export const playing = (page, n = 1) => page.waitForFunction((want) => [...document.querySelectorAll('.tile.stream video')].filter((v) => v.videoWidth > 0 && v.currentTime > 0.5 && getComputedStyle(v).opacity > 0.9).length >= want, n, { timeout: 20_000 });

export async function createRoom(page, name, password) {
  await page.getByLabel('Seu nome').fill(name);
  if (password) {
    await button(page, 'Adicionar senha').click();
    await page.getByLabel(/Senha da sala/).fill(password);
  }
  await button(page, 'Criar sala').click();
  return button(page, 'Copiar link').getAttribute('data-link');
}

export async function joinRoom(page, name, link) {
  await page.goto(link);
  await page.getByLabel('Seu nome').fill(name);
  await button(page, 'Entrar').click();
  await button(page, 'Copiar link').waitFor();
}

/**
 * Each visible button does one thing, anywhere on it: moves the mouse over the whole area, waiting for whatever shows
 * on hover, and checks that the click would always land on it. Returns where it would not.
 */
export async function wholeButtons(page, where = '.bar button, .tile button, .invite button, .handle button') {
  const bad = [];
  // A notice covers what is under it for some seconds. A slow test machine gets them all the time.
  const calm = await page.addStyleTag({ content: '.banner.loose { display: none !important; }' });
  await page.mouse.move(5, 5);
  for (const b of await page.locator(where).all()) {
    if (!(await b.isVisible())) continue;
    const label = await b.getAttribute('aria-label') ?? await b.textContent();
    const box = await b.boundingBox();
    if (!box) continue;
    for (const fx of [0.05, 0.3, 0.5, 0.7, 0.95]) for (const fy of [0.05, 0.3, 0.5, 0.7, 0.95]) {
      // The corners are rounded: there is no button there.
      if (Math.abs(fx - 0.5) > 0.4 && Math.abs(fy - 0.5) > 0.4) continue;
      const look = async (r) => {
        const [x, y] = [r.x + r.width * fx, r.y + r.height * fy];
        await page.mouse.move(x, y);
        if (fx === 0.05 && fy === 0.3) await page.waitForTimeout(250);
        return b.evaluate((el, [x, y]) => {
          const top = document.elementFromPoint(x, y);
          return el === top || el.contains(top) ? '' : top?.className || top?.localName || 'nothing';
        }, [x, y]);
      };
      let hit = await look(box);
      if (hit) {
        // A button may move while it is measured, when the text beside it changes. What is really covered stays covered.
        await page.waitForTimeout(400);
        const now = await b.boundingBox();
        hit = now ? await look(now) : '';
      }
      if (hit) bad.push(`${label} at ${fx},${fy}: ${hit}`);
    }
  }
  await calm.evaluate((el) => el.remove());
  return bad;
}

/** Streams the way a person does. */
export async function share(page, { source = 'Tela inteira', quality = '720p' } = {}) {
  await page.mouse.move(400, 300 + Math.random() * 40); // The controls hide when the mouse rests.
  await button(page, 'Transmitir').click();
  const box = page.getByRole('dialog');
  await box.getByText(source, { exact: true }).click();
  const [height, fps = quality === '1080p' || quality === '720p' ? '60' : '30'] = quality.split('p').filter(Boolean);
  await box.locator(`input[name=height][value="${height}"]`).check({ force: true });
  await box.locator(`input[name=fps][value="${fps}"]`).check({ force: true });
  await box.getByRole('button', { name: 'Transmitir' }).click();
  await button(page, 'Parar transmissão').waitFor({ timeout: 20_000 });
}

/** Runs the test and cleans everything at the end, pass or fail. */
export async function run(test, ...servers) {
  try {
    await test();
    console.log('\nAll good.');
  } catch (e) {
    console.log('\nFailed:', e.message);
    process.exitCode = 1;
  }
  // An app that already closed does not answer: do not wait forever.
  for (const c of closers.reverse()) await Promise.race([c().catch(() => {}), new Promise((r) => setTimeout(r, 5000))]);
  for (const s of servers) s.child?.kill();
  try {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  } catch {
    // On Windows, a process that is still closing holds the folder. It is temporary.
  }
}
