import { app, BrowserWindow, clipboard, desktopCapturer, dialog, ipcMain, Menu, powerMonitor, protocol, screen, session, shell } from 'electron';
import { release, totalmem } from 'node:os';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deviceFor } from './device.mjs';
import { Engine } from './engine.mjs';
import { firewallRules } from './firewall.mjs';
import { quoted, shuttingDown, updateSource } from './install.mjs';
import { adoptAppImage, host, sandbox } from './sandbox.mjs';
import { Logbook } from './logbook.mjs';
import { Updates } from './updates.mjs';
import { readUsage } from './usage.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const packed = app.isPackaged;
const web = packed ? join(process.resourcesPath, 'web') : join(here, '..', 'web');
const { BRAND } = await import(new URL(`file://${join(web, 'js', 'brand.mjs')}`));

const ORIGIN = 'app://ghostseat';
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.mjs': 'text/javascript', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json' };

/** Address of the signaling server: from the environment, or from the file placed by the installer build. */
function serverAddress() {
  const file = packed ? join(process.resourcesPath, 'server.json') : join(here, 'server.json');
  const from = process.env.GHOSTSEAT_SERVER || (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).url : '');
  const url = new URL(from || 'http://localhost:7800');
  if (url.protocol !== 'https:' && url.hostname !== 'localhost') throw new Error('the signaling server needs https');
  return url.origin;
}
const config = { server: serverAddress(), platform: process.platform, version: app.getVersion(), memMB: Math.round(totalmem() / 1048576) };

app.setName(BRAND.name);
// The window and the menu entry only match when both use the Flatpak id.
if (sandbox) {
  app.setDesktopName(`${sandbox.id}.desktop`);
  if (!process.env.GHOSTSEAT_PROFILE) adoptAppImage({ name: BRAND.name, slug: BRAND.slug, scheme: BRAND.scheme, to: app.getPath('userData') });
}
if (process.env.GHOSTSEAT_PROFILE) app.setPath('userData', resolve(process.env.GHOSTSEAT_PROFILE));
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }]);
// In the same home, the two computers find each other by the local address, without depending on mDNS.
// On Linux with AMD there are reports of black video when Chromium encodes on the card: the camera, which is
// light, uses the CPU.
app.commandLine.appendSwitch('disable-features', ['WebRtcHideLocalIpsWithMdns', ...(process.platform === 'linux' ? ['VaapiVideoEncoder', 'AcceleratedVideoEncoder'] : [])].join(','));

let win = null;
let link = null;
let linkReady = false;
let live = false;
let asked = false;
const engine = new Engine((m) => win?.webContents.send('engine', m), (line) => win?.webContents.send('log', line), packed ? [join(process.resourcesPath, 'engine')] : [join(here, '..', 'engine', 'bin')], app.getPath('userData'));

/** ghostseat://join?room=<link>&name=<name>, or ghostseat://server?url=<address> */
function openLink(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== `${BRAND.scheme}:`) return;
    const get = (...names) => names.map((n) => u.searchParams.get(n)).find((v) => v != null) ?? ''; // The old names come from pages up to 0.5.
    if (u.host === 'server') link = { server: get('url') };
    else link = { room: get('room', 'sala'), name: get('name', 'nome').slice(0, 24) };
  } catch {
    return;
  }
  if (win?.isMinimized()) win.restore();
  win?.focus();
  deliverLink();
}

function deliverLink() {
  if (!link || !linkReady || !win) return;
  win.webContents.send('link', link);
  link = null;
}

const linkIn = (argv) => argv.find((a) => a.startsWith(`${BRAND.scheme}://`));

// A single window: opening again, or through a link, uses the one that is already open.
if (!process.env.GHOSTSEAT_PROFILE && !app.requestSingleInstanceLock()) app.exit(0);
app.on('second-instance', (_e, argv) => {
  const l = linkIn(argv);
  if (l) openLink(l);
  else win?.focus();
});
app.on('open-url', (_e, url) => openLink(url));

/**
 * The AppImage is a loose file: without this it does not show in the menu or answer to the browser link.
 * It only touches the person's own menu folder, and updates itself if the file moves.
 */
function registerAppImage() {
  const file = process.env.APPIMAGE;
  if (process.platform !== 'linux' || !file || !packed) return;
  const share = process.env.XDG_DATA_HOME || join(app.getPath('home'), '.local', 'share');
  const icon = join(share, 'icons', 'hicolor', '512x512', 'apps', `${BRAND.slug}.png`);
  const entry = join(share, 'applications', `${BRAND.slug}.desktop`);
  const text = `[Desktop Entry]
Type=Application
Name=${BRAND.name}
Comment=Screen sharing between friends
Comment[pt_BR]=Transmissão de tela entre amigos
Exec=${quoted(file)} %u
Icon=${BRAND.slug}
Terminal=false
Categories=AudioVideo;Network;
MimeType=x-scheme-handler/${BRAND.scheme};
StartupWMClass=${BRAND.slug}
`;
  try {
    if (existsSync(entry) && readFileSync(entry, 'utf8') === text) return;
    mkdirSync(dirname(icon), { recursive: true });
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(icon, readFileSync(join(web, 'images', 'icon-512.png')));
    writeFileSync(entry, text);
    execFile('xdg-mime', ['default', `${BRAND.slug}.desktop`, `x-scheme-handler/${BRAND.scheme}`], () => {});
    execFile('update-desktop-database', [dirname(entry)], () => {});
  } catch (e) {
    console.error('shortcut:', e.message);
  }
}

// --- language ---

/** The few texts outside the page. The page says which language it is in (web/js/i18n.mjs). */
let english = false;
const say = (pt, en) => (english ? en : pt);
const systemLanguage = () => process.env.GHOSTSEAT_TEST_LANG ?? app.getPreferredSystemLanguages()[0] ?? app.getLocale();
ipcMain.on('language', (_e, id) => (english = id === 'en'));

// --- updates (updates.mjs) ---

const source = updateSource({ app, sandbox, host, brand: BRAND, key: readFileSync(join(here, 'update-key.pub'), 'utf8') });
const updates = new Updates({ source, onChange: (s) => win?.webContents.send('updates', s), log: (line) => win?.webContents.send('log', line) });

async function serve(request) {
  const url = new URL(request.url);
  const path = normalize(join(web, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname)));
  if (url.host !== 'ghostseat' || !path.startsWith(web + sep) || !TYPES[extname(path)]) return new Response('', { status: 404 });
  try {
    return new Response(await readFile(path), {
      headers: {
        'content-type': `${TYPES[extname(path)]}; charset=utf-8`,
        'cache-control': 'no-store',
        'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; media-src 'self' blob: mediastream:; connect-src https: wss: http://localhost:* ws://localhost:*; base-uri 'none'; form-action 'none'",
      },
    });
  } catch {
    return new Response('', { status: 404 });
  }
}

app.on('child-process-gone', (_e, d) => win?.webContents.send('log', `process ${d.type} crashed: ${d.reason} (${d.exitCode})`));
/** The log of this computer (logbook.mjs). It opens with the app: a second copy that only hands over a link has none. */
let book = null;

function createWindow() {
  win = new BrowserWindow({
    title: BRAND.name,
    width: 1180,
    height: 760,
    minWidth: 480,
    minHeight: 420,
    backgroundColor: '#101116',
    autoHideMenuBar: true,
    icon: join(web, 'images', 'icon-512.png'),
    webPreferences: { preload: join(here, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false },
  });
  win.removeMenu();
  win.on('close', (e) => {
    // While streaming, ask first. If the interface does not answer, the second try closes.
    if (!live || asked) return;
    e.preventDefault();
    asked = true;
    win.webContents.send('closing');
    setTimeout(() => (asked = false), 4000);
  });
  // Windows is shutting down or switching users: asking would only delay it.
  for (const e of ['query-session-end', 'session-end']) win.on(e, () => (asked = shuttingDown()));
  win.on('session-end', () => book?.close());
  win.webContents.on('render-process-gone', (_e, d) => book?.add(`the interface crashed: ${d.reason} (${d.exitCode})`));
  win.on('closed', () => {
    updates.setBusy(false);
    win = null;
    normal = null;
    live = false;
    watchUsage(false);
    linkReady = false;
  });
  // The interface never leaves the app. An outside link opens in the browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  // Changing the server opens the same page again (web/js/ui/server.mjs).
  win.webContents.on('will-navigate', (e) => e.url !== `${ORIGIN}/` && e.preventDefault());
  win.webContents.on('did-start-navigation', (d) => d.isMainFrame && !d.isSameDocument && ((linkReady = false), (live = false), engine.stop()));
  // Right click in the fields: Electron does not bring this menu.
  win.webContents.on('context-menu', (_e, p) => {
    if (!p.isEditable && !p.selectionText) return;
    const items = [{ role: 'copy', label: say('Copiar', 'Copy'), enabled: p.editFlags.canCopy }];
    if (p.isEditable) {
      items.unshift({ role: 'cut', label: say('Recortar', 'Cut'), enabled: p.editFlags.canCut });
      items.push({ role: 'paste', label: say('Colar', 'Paste'), enabled: p.editFlags.canPaste }, { role: 'selectAll', label: say('Selecionar tudo', 'Select all') });
    }
    Menu.buildFromTemplate(items).popup({ window: win });
  });
  if (process.env.GHOSTSEAT_DEBUG) win.webContents.on('console-message', (d) => console.log(`[page] ${d.message}`));
  win.loadURL(`${ORIGIN}/`);
}

/** The windows and screens to pick from, on Windows. On Linux the system shows the list. */
async function listSources() {
  const mine = win?.getMediaSourceId();
  const [found, small] = await Promise.all([
    desktopCapturer.getSources({ types: ['window', 'screen'], thumbnailSize: { width: 320, height: 180 }, fetchWindowIcons: true }),
    engine.minimized(),
  ]);
  const displays = screen.getAllDisplays();
  const open = found
    .filter((s) => s.id !== mine && s.name)
    .map((s) => {
      const [kind, handle] = s.id.split(':');
      const display = kind === 'screen' && displays.find((d) => String(d.id) === s.display_id);
      const r = display && (screen.dipToScreenRect?.(null, display.bounds) ?? display.bounds);
      return {
        id: s.id,
        kind,
        name: kind === 'screen' && displays.length > 1 ? `${say('Tela', 'Screen')} ${displays.indexOf(display) + 1}` : kind === 'screen' ? say('Tela', 'Screen') : s.name,
        window: kind === 'window' ? Number(handle) : 0,
        monitor: r ? { X: r.x, Y: r.y, W: r.width, H: r.height } : null,
        image: s.thumbnail.isEmpty() ? '' : s.thumbnail.toDataURL(),
        icon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.resize({ width: 24 }).toDataURL() : '',
      };
    });
  // An old game in full screen minimises itself when the person comes here to pick it. With the same id it keeps being the
  // chosen one when it comes back.
  const more = small
    .map((w) => ({ id: `window:${w.window}:0`, kind: 'window', name: say(`${w.title} (minimizada)`, `${w.title} (minimized)`), window: w.window, monitor: null, image: '', icon: '' }))
    .filter((w) => w.id !== mine && !open.some((s) => s.id === w.id));
  return [...open, ...more];
}

/** Measures what the app spends every 2 seconds, only while someone is in a room or looking. */
let meter = 0;
function watchUsage(on) {
  clearInterval(meter);
  meter = 0;
  if (on) meter = setInterval(() => win?.webContents.send('usage', readUsage(app.getAppMetrics())), 2000);
}

const ours = (e) => e.senderFrame?.url.startsWith(`${ORIGIN}/`);
// A copy only for trying (scripts/try.sh) is another device: with the same id, its access would replace the installed app's.
ipcMain.on('device', (e, base) => (e.returnValue = ours(e) && !process.env.GHOSTSEAT_TRY ? deviceFor(base) : null));
ipcMain.on('config', (e) => (e.returnValue = { ...config, system: systemLanguage() }));
let rules = '';
/** Tells the log when the rules of the Windows firewall for this app are not the ones of the last time. */
async function lookAtFirewall() {
  if (process.platform !== 'win32') return;
  const now = await firewallRules([app.getPath('exe'), engine.path ?? '']);
  if (now !== rules) win?.webContents.send('log', `firewall: ${rules = now}`);
}
ipcMain.handle('engine:start', (e) => {
  if (!ours(e)) return Promise.reject(new Error('origem'));
  lookAtFirewall();
  return engine.start();
});
ipcMain.on('engine:send', (e, m) => ours(e) && engine.send(m));
ipcMain.on('engine:stop', (e) => ours(e) && engine.stop());
ipcMain.handle('sources', (e) => (ours(e) && process.platform === 'win32' ? listSources() : []));
const lines = (t) => t.replaceAll('\r\n', '\n');
ipcMain.handle('copy', async (e, text, only) => {
  if (!ours(e) || (only !== undefined && lines(await clipboard.readText()) !== lines(only))) return;
  await clipboard.writeText(text);
});
ipcMain.on('log:add', (e, line) => ours(e) && book?.add(line));
ipcMain.on('log:broken', (e) => (e.returnValue = ours(e) ? book?.broken ?? '' : ''));
/** Saves everything the log has where the person says. Answers if it was saved. */
ipcMain.handle('log:export', async (e) => {
  if (!ours(e) || !book || !win) return false;
  const name = `${BRAND.slug}-log-${new Date().toISOString().slice(0, 10)}.txt`;
  const to = process.env.GHOSTSEAT_TEST_SAVE ?? (await dialog.showSaveDialog(win, { defaultPath: join(app.getPath('downloads'), name), filters: [{ name: say('Texto', 'Text'), extensions: ['txt'] }] })).filePath;
  if (!to) return false;
  await writeFile(to, book.text());
  return true;
});
ipcMain.on('usage', (e, on) => ours(e) && watchUsage(on === true));
ipcMain.handle('repo', (e) => ours(e) && shell.openExternal(BRAND.repo));
// --- the floating window ---

const MINI_MIN = [300, 200];
/** How the window was before it started floating. */
let normal = null;
const whole = (v, min, max) => Math.round(Math.min(max, Math.max(min, Number.isFinite(v) ? v : min)));

/**
 * On Linux, KWin puts the window in place, at the request of the engine (engine/internal/floating): only the size
 * changes here. On Windows, `anchor` is the Discord window in real pixels, and this program does the moving.
 */
ipcMain.handle('mini', (e, want) => {
  if (!ours(e) || !win) return null;
  if (!want?.on) return miniOff();
  const w = whole(want.w, MINI_MIN[0], 1280);
  const h = whole(want.h, MINI_MIN[1], 900);
  if (!normal) {
    normal = { bounds: win.getNormalBounds(), max: win.isMaximized(), min: win.getMinimumSize() };
    if (win.isFullScreen()) win.setFullScreen(false);
    if (win.isMaximized()) win.unmaximize();
    win.setMinimumSize(...MINI_MIN);
    win.setAlwaysOnTop(true, 'floating');
    win.setMaximizable(false); // A double click on the video does not become full screen by accident.
  }
  win.setContentSize(w, h);
  if (!want.place) return null;
  const at = miniAnchor(want.anchor);
  const free = screen.getDisplayMatching(at).workArea;
  const [W, H] = win.getSize();
  const inside = (v, from, size, own) => Math.min(Math.max(v, from), from + size - own);
  win.setPosition(inside(at.x + at.width - W - whole(want.dx, -9999, 9999), free.x, free.width, W), inside(at.y + whole(want.dy, -9999, 9999), free.y, free.height, H));
  return null;
});

/** Discord, or the free area of the screen if it is not open. */
function miniAnchor(a) {
  normal.anchor = a ?? normal.anchor ?? null;
  if (!normal.anchor) return screen.getDisplayMatching(normal.bounds).workArea;
  const r = { x: whole(normal.anchor.x, -99999, 99999), y: whole(normal.anchor.y, -99999, 99999), width: whole(normal.anchor.w, 1, 99999), height: whole(normal.anchor.h, 1, 99999) };
  return process.platform === 'win32' ? screen.screenToDipRect(null, r) : r;
}

/** The size to go back to, kept for a while: on a busy computer the window may ignore it the first time. */
let wanted = null;

function miniOff() {
  if (!normal) {
    const [w, h] = win.getSize();
    if (wanted && (w !== wanted.width || h !== wanted.height)) win.setBounds(wanted);
    return null;
  }
  const at = miniAnchor(null);
  const b = win.getBounds();
  const [w, h] = win.getContentSize();
  const was = normal;
  normal = null;
  win.setAlwaysOnTop(false);
  win.setMaximizable(true);
  win.setMinimumSize(...was.min);
  win.setBounds(was.bounds);
  wanted = was.max ? null : was.bounds;
  if (was.max) win.maximize();
  return { w, h, dx: at.x + at.width - (b.x + b.width), dy: b.y - at.y };
}

ipcMain.on('mini-size', (e, w, h) => ours(e) && normal && win?.setContentSize(whole(w, MINI_MIN[0], 1280), whole(h, MINI_MIN[1], 900)));

ipcMain.on('updates', (e) => (e.returnValue = updates.state));
ipcMain.on('updates:check', (e) => ours(e) && updates.check());
ipcMain.on('updates:restart', (e) => ours(e) && restart());
ipcMain.on('room', (e, on) => ours(e) && updates.setBusy(on === true));

async function restart() {
  if (updates.state.status !== 'ready') return;
  asked = true;
  engine.stop();
  book?.close();
  await updates.restart();
  if (sandbox) app.quit();
}

ipcMain.on('live', (e, on) => ours(e) && (live = on === true));
ipcMain.on('close', (e) => ours(e) && win?.destroy());
ipcMain.on('link:ready', (e) => {
  if (!ours(e)) return;
  linkReady = true;
  deliverLink();
});

app.whenReady().then(() => {
  protocol.handle('app', serve);
  // No microphone, notifications or location. From the camera, only the video.
  const allowed = new Set(['fullscreen', 'clipboard-sanitized-write']);
  session.defaultSession.setPermissionRequestHandler((_wc, permission, done, details) => done(allowed.has(permission) || (permission === 'media' && details.mediaTypes?.length > 0 && details.mediaTypes.every((t) => t === 'video'))));
  session.defaultSession.setPermissionCheckHandler((_wc, permission, _origin, details) => allowed.has(permission) || (permission === 'media' && details.mediaType !== 'audio'));
  if (packed && process.platform !== 'linux') app.setAsDefaultProtocolClient(BRAND.scheme);
  registerAppImage();
  book = new Logbook(join(app.getPath('userData'), `${BRAND.slug}.log`), `app ${app.getVersion()}, ${process.platform} ${release()}`);
  const first = linkIn(process.argv);
  if (first) openLink(first);
  createWindow();
  updates.start();
});

// The system is shutting down, or someone closed it from outside: go straight away. The question is only for the X.
app.on('before-quit', () => (asked = true));
app.whenReady().then(() => powerMonitor.on('shutdown', () => ((shutdown = true), app.quit())));

app.on('window-all-closed', () => app.quit());
app.on('quit', () => (engine.stop(), book?.close(), updates.quit()));
