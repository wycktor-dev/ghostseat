// The room. All tiles the same size, or a large one in the centre and the others as thumbnails.
import { BRAND } from '../brand.mjs';
import { CameraPublisher } from '../camera.mjs';
import { ScreenPublisher } from '../engine.mjs';
import { hide } from '../log.mjs';
import { networkReport } from '../report.mjs';
import { Resources } from '../resources.mjs';
import { copyLogButton, copyText, setSummary } from './copylog.mjs';
import { confirm, dialog, fill, h, store, toast } from './dom.mjs';
import { installButton, installer } from './home.mjs';
import { icon, setIcon } from './icons.mjs';
import { Floating } from './floating.mjs';
import { enter, fit, grid, leave as fadeOut, moveTo, strip } from './motion.mjs';
import { BITRATE, current, label as qualityName, load, save } from '../settings.mjs';
import { lighter } from '../strain.mjs';
import { openSettings } from './settings.mjs';
import { askShare } from './share.mjs';
import { changes, play } from './sounds.mjs';
import { audience, duration, errorText, spell } from './text.mjs';
import { MineTile, PersonTile, quality, StreamTile } from './tiles.mjs';
import { askCamera } from './webcam.mjs';
import { tr } from '../i18n.mjs';

const IDLE_MS = 2600;
/** Tiles shorter than this, in real pixels of the screen, get the light version of the video. So do the thumbnails. */
const SMALL = 300;
/** What the tiles leave free: the strip of the timer, the bottom bar, the sides and the notice above the bar. */
const ROOM = { top: 46, bar: 96, side: 16, note: 28 };
/** How much the left side of the bar takes when it goes above the buttons. */
const LIFT = 44;
const SMALL_ROOM = { top: 30, bar: 48, side: 6, note: 18 };

export function roomView(api, session, leave) {
  const publisher = ScreenPublisher.available ? new ScreenPublisher(session) : null;
  session.bridge = async () => publisher?.bridge() ?? null;
  const camera = new CameraPublisher(session);
  const tiles = new Map();
  const resources = publisher && new Resources({ publisher });
  let focus = null;
  /** The person already chose how to see it: it does not change by itself. */
  let chosen = false;
  let people = store.get('participants') ?? true;
  let paused = false;
  let pausedNote = null;

  const stage = h('main.stage');
  // Alone in the room, a card in the top corner shows the code large, to dictate. It leaves when someone joins.
  const inviteCode = h('strong');
  const invite = h('aside.invite', { hidden: true, 'aria-label': tr`Convite` },
    h('span', {}, tr`Convide seus amigos`),
    h('button.big-code', { type: 'button', title: tr`Copiar código`, 'aria-label': tr`Copiar código do convite`, onclick: copyCode }, inviteCode),
    h('span.sub', {}, tr`Envie o código ou `, h('button.link', { type: 'button', onclick: copyLink }, tr`copie o link`)));
  // The room timer, the same for everyone: it counts from when the room was created.
  const clock = h('div.clock', { role: 'timer', 'aria-label': tr`Tempo da sala`, hidden: session.openedAt == null });
  const tick = () => {
    clock.hidden = session.openedAt == null;
    if (!clock.hidden) clock.textContent = duration(performance.now() - session.openedAt);
  };
  tick();
  const ticking = setInterval(tick, 1000);
  const empty = h('p.empty', {}, api.isApp ? tr`Nenhuma transmissão no momento. Clique em Transmitir para iniciar.` : tr`Nenhuma transmissão no momento.`);
  const offline = h('div.banner', { hidden: true, role: 'status' }, tr`Sem conexão. Reconectando…`);
  const control = (name, label, onclick, kind = '') => h(`button.control${kind}`, { type: 'button', 'aria-label': label, onclick }, icon(name, 22));

  // The order is the one of whoever comes from Discord: camera, share and settings in the middle, and leaving apart.
  // The drawing says how the camera is, as on Discord: crossed out is off. The text says what the click does.
  const cam = control('video-off', tr`Ligar câmera`, () => (camera.on ? camera.stop() : onCamera()));
  const camPick = control('chevron-up', tr`Opções de câmera`, onCamera, '.arrow');
  const cams = h('div.group', { hidden: !CameraPublisher.available }, cam, camPick);
  const share = control('monitor-up', tr`Transmitir`, onShare, api.isApp ? '.primary' : '.muted');
  const swap = control('replace', tr`Trocar janela ou tela`, onChangeSource);
  swap.hidden = true;
  const gear = control('settings', tr`Configurações`, onSettings);
  const exit = control('log-out', tr`Sair da sala`, onLeave, '.danger');
  const copy = control('link', tr`Copiar link`, copyLink, '.small');
  copy.dataset.link = session.link;
  const codeText = h('span');
  const code = h('button.control.small.code', { type: 'button', 'aria-label': tr`Copiar código`, onclick: copyCode }, codeText);
  // While the code is covered, this shows it to whoever asks.
  const reveal = control('eye', tr`Mostrar código`, () => {
    revealed = !revealed;
    showCode();
  }, '.small');
  const peopleButton = control('users', tr`Ocultar participantes`, () => {
    people = !people;
    store.set('participants', people);
    arrange();
  }, '.small');
  const back = control('layout-grid', tr`Ver em grade`, () => pick(null), '.small');
  const full = control('maximize', tr`Tela cheia`, toggleFull, '.small');
  const mini = publisher && Floating.available ? new Floating((want) => publisher.float(want), onMini, { drag: (on) => publisher.drag(on), hold: (on) => publisher.hold(on) }) : null;
  const small = control('picture-in-picture-2', tr`Janela flutuante`, () => mini.toggle(true), '.small');
  small.hidden = !mini;
  // In the floating window, the top strip is the handle to drag it.
  const grow = h('button', { type: 'button', title: tr`Restaurar janela`, 'aria-label': tr`Restaurar janela`, onclick: () => mini.toggle(false) }, icon('maximize', 14));
  const handle = h('header.handle', {}, h('i'), grow);
  const grip = h('div.grip', { 'aria-hidden': 'true' });
  mini?.grip(grip);
  mini?.strip(handle);
  const status = h('div.status', { hidden: true, role: 'status' });
  const left = h('div.side.left', {}, code, reveal, copy, status);
  const bar = h('footer.bar', {}, left, cams, h('div.group', {}, share, swap, gear), exit, h('div.side.end', {}, peopleButton, back, small, full));
  // The floating window is only for watching.
  for (const b of [code, reveal, copy, share, swap, gear, peopleButton, full]) b.dataset.floating = '';
  const el = h('div.room', {}, stage, clock, invite, empty, bar, offline, handle, grip);

  function copyLink() {
    copyText(session.link, tr`Link copiado`);
  }
  function copyCode() {
    copyText(session.short.toUpperCase(), tr`Código copiado`);
  }

  // --- tiles ---

  /** Sharing a whole screen where this window shows, viewers would read the code: it is covered until the stream stops. */
  let revealed = false;
  function showCode() {
    const seen = publisher?.status === 'live' && publisher.source === 'screen' && !publisher.previewSafe;
    if (!seen) revealed = false;
    const text = seen && !revealed ? '••• •••' : spell(session.short);
    code.hidden = !session.short;
    reveal.hidden = !seen || !session.short;
    setIcon(reveal, revealed ? 'eye-off' : 'eye', revealed ? tr`Ocultar código` : tr`Mostrar código`);
    if (codeText.textContent !== text) codeText.textContent = inviteCode.textContent = text;
  }

  function sync() {
    hide(...session.members.map((m) => m.name), session.short, spell(session.short));
    showCode();
    if (paused) return;
    // Each person in a single place, in the order they joined: their stream, with the name, or the initial. The camera,
    // if it is on, sits next to the stream.
    const wanted = [];
    for (const m of session.members) {
      const mine = m.id === session.me;
      const streams = mine ? publisher?.status === 'live' || publisher?.status === 'starting' : !!m.screen;
      if (streams) wanted.push(mine ? ['mine', m] : [`${m.id}:screen`, m]);
      if (!streams || (mine ? camera.on : m.camera)) wanted.push([m.id, m]);
    }
    const keys = new Set(wanted.map(([k]) => k));

    for (const [key, tile] of tiles) {
      if (keys.has(key)) continue;
      tiles.delete(key);
      tile.close(false);
      fadeOut(tile.el);
      if (focus !== key) continue;
      // The enlarged person started streaming: the stream takes the place.
      const stream = key === session.me ? 'mine' : `${key}:screen`;
      focus = keys.has(stream) ? stream : null;
      chosen &&= !!focus;
    }
    for (const [key, m] of wanted) {
      let tile = tiles.get(key);
      if (!tile) {
        tile = key === 'mine' ? new MineTile(key, { onPick }) : key.endsWith(':screen') ? new StreamTile(key, session, m, { onPick, onRemove }) : new PersonTile(key, session, { onPick, onRemove });
        tile.fresh = true;
        if (key === 'mine') tile.nameOf = (id) => session.member(id)?.name ?? tr`Espectador`;
        // Stopping and resuming changes what each person sends: work out the size of each tile again.
        tile.el.addEventListener('watching', () => {
          arrange({ animate: false });
          tellWatching();
        });
        tile.el.addEventListener('seeing', tellWatching);
        tiles.set(key, tile);
        stage.append(tile.el);
      }
      if (key === 'mine') tile.update(publisher, m.name);
      else {
        tile.update(m, { me: session.me, owner: session.self?.owner });
        if (tile instanceof PersonTile) tile.camera(m.id === session.me ? camera : null);
      }
    }
    showViewers();
    // The order of `wanted`. Whoever was already there does not move relative to the others.
    const order = wanted.map(([k]) => [k, tiles.get(k)]);
    tiles.clear();
    for (const [k, t] of order) tiles.set(k, t);

    // A single stream: it opens large right away, since it is what the person came to see.
    const streams = [...tiles.keys()].filter((k) => k.endsWith(':screen'));
    if (!chosen && !focus && streams.length === 1) focus = streams[0];
    if (!chosen && focus && streams.length > 1) focus = null;
    const here = new Set(session.members.map((m) => m.id));
    publisher?.keepOnly(here);
    camera.keepOnly(here);
    arrange();
  }

  /** Tells the room which streams really show here. */
  let told = '';
  function tellWatching() {
    const watching = [...tiles.values()].filter((t) => t instanceof StreamTile && t.watcher?.status === 'live').map((t) => t.member.id).sort();
    if (watching.join() === told) return;
    told = watching.join();
    session.setState({ watching });
  }

  function showViewers() {
    for (const t of tiles.values()) {
      const id = t instanceof StreamTile ? t.member.id : t instanceof MineTile ? session.me : null;
      if (!id) continue;
      // Versions up to 0.5 do not tell what they watch, but whoever streams knows who is connected.
      const direct = id === session.me ? publisher.viewers : null;
      t.audience.set(session.members.filter((m) => m.id !== id && (m.watching?.includes(id) || direct?.has(m.id))).map((m) => (m.id === session.me ? tr`${m.name} (você)` : m.name)));
    }
  }

  function onPick(tile) {
    chosen = true;
    pick(focus === tile.key ? null : tile.key);
  }

  function pick(key) {
    chosen = true;
    focus = key;
    arrange();
  }

  /**
   * The left side answers to its own content, not to fixed widths: it shrinks first, and goes above the buttons when
   * even that does not fit. Says if it went up.
   */
  function fitBar() {
    if (mini?.on) return void delete el.dataset.bar;
    const fits = () => left.scrollWidth <= left.clientWidth + 1;
    for (const how of ['', 'tight', 'above']) {
      if (how) el.dataset.bar = how;
      else delete el.dataset.bar;
      if (how !== 'above' && fits()) return false;
    }
    return true;
  }

  function arrange({ animate = true } = {}) {
    if (paused) return;
    const { clientWidth: W, clientHeight: H } = el;
    if (!W || !H) return;
    const all = [...tiles.values()];
    const { top: TOP, bar: LOW, side: SIDE, note: NOTE } = mini?.on ? SMALL_ROOM : ROOM;
    const big = tiles.get(focus);
    const video = !!big && !(big instanceof PersonTile);
    // The invite floats on top. The notice sits between the tiles and the bar: the tiles stop before it.
    // When the left side does not fit next to the buttons, it goes above them, and the tiles end before it.
    const lifted = fitBar() ? LIFT : 0;
    const BAR = LOW + lifted;
    invite.hidden = session.members.length > 1 || !session.short;
    el.classList.toggle('alone', !invite.hidden);
    empty.hidden = all.some((t) => !(t instanceof PersonTile));
    const below = BAR + (empty.hidden ? 0 : NOTE);
    const rest = all.filter((t) => t !== big);
    const showStrip = !!big && people && rest.length > 0;
    let places;
    if (big) {
      const thumb = Math.min(100, H * 0.18);
      // In the large room, the thumbnails sit between the timer and the invite. In the small one, below the handle.
      const from = mini?.on ? TOP - 4 : 10;
      const side = !mini?.on && W > 620 ? 96 : SIDE;
      const thumbs = strip({ x: side, y: from, w: W - 2 * side }, rest.length, thumb);
      const top = showStrip ? from + thumbs[0].h + (mini?.on ? 4 : 10) : 0;
      const area = { x: 0, y: top, w: W, h: H - top - (lifted && !document.fullscreenElement ? BAR : 0) };
      // A video uses the whole area, in its own proportion. A person sits in a 16:9 tile.
      const place = video ? area : fit({ x: SIDE, y: top + (showStrip ? SIDE : TOP), w: W - 2 * SIDE, h: area.h - (showStrip ? SIDE : TOP) - below });
      places = new Map([[big, place], ...rest.map((t, i) => [t, thumbs[i]])]);
    } else {
      const boxes = grid({ x: SIDE, y: TOP, w: W - 2 * SIDE, h: H - TOP - below }, all.length);
      places = new Map(all.map((t, i) => [t, boxes[i]]));
    }
    for (const [tile, box] of places) {
      const thumb = !!big && tile !== big;
      tile.el.classList.toggle('focus', tile === big);
      tile.el.classList.toggle('thumb', thumb || box.w < 170);
      const hide = thumb && !showStrip;
      tile.el.style.visibility = hide ? 'hidden' : '';
      if (tile instanceof StreamTile) tile.askQuality();
      if (tile instanceof StreamTile) tile.watcher?.setView(hide || document.hidden ? 'none' : thumb || box.h * devicePixelRatio < SMALL ? 'small' : 'large');
      tile.el.style.zIndex = tile === big ? 1 : 2;
      moveTo(tile.el, box, { animate });
      if (tile.fresh) enter(tile.el);
      tile.fresh = false;
    }
    back.hidden = !big;
    peopleButton.hidden = !big || rest.length === 0;
    peopleButton.setAttribute('aria-label', people ? tr`Ocultar participantes` : tr`Mostrar participantes`);
    peopleButton.style.opacity = people ? '' : '0.6';
    awake();
  }

  function onMini(on) {
    el.classList.toggle('floating', on);
    // In a small size, what matters is someone's stream: it opens on it.
    const other = [...tiles.values()].find((t) => t instanceof StreamTile);
    if (on && other && !(tiles.get(focus) instanceof StreamTile)) focus = other.key;
    awake();
    arrange({ animate: false });
  }
  const onEscape = (e) => e.key === 'Escape' && mini?.on && !document.querySelector('dialog[open]') && mini.toggle(false);
  addEventListener('keydown', onEscape);

  // --- controls that hide ---

  let idle = 0;
  function awake() {
    el.classList.remove('quiet');
    clearTimeout(idle);
    const watching = tiles.get(focus) instanceof StreamTile && tiles.get(focus).watcher?.status === 'live';
    // A mouse that stopped over a button hides it too: whoever just clicked on full screen left it there. Only the
    // keyboard holds the controls, or the person would not see where they are.
    if (watching || document.fullscreenElement) idle = setTimeout(() => (document.querySelector('dialog[open]') || el.querySelector(':focus-visible') ? awake() : el.classList.add('quiet')), IDLE_MS);
  }
  for (const e of ['pointermove', 'pointerdown', 'keydown']) el.addEventListener(e, awake);

  function toggleFull() {
    if (document.fullscreenElement) document.exitFullscreen();
    else if (el.requestFullscreen) el.requestFullscreen().catch(() => {});
    else [...tiles.values()].find((t) => t.key === focus)?.video?.webkitEnterFullscreen?.(); // iPhone: only the video itself.
  }
  const onFullChange = () => {
    const on = !!document.fullscreenElement;
    awake();
    setIcon(full, on ? 'minimize' : 'maximize', on ? tr`Sair da tela cheia` : tr`Tela cheia`);
  };
  document.addEventListener('fullscreenchange', onFullChange);
  const onVisible = () => arrange({ animate: false });
  document.addEventListener('visibilitychange', onVisible);
  const resize = new ResizeObserver(() => arrange({ animate: false }));
  resize.observe(el);

  // --- actions ---

  const watchers = () => [...tiles.values()].map((t) => t.watcher).filter(Boolean);
  setSummary(() => networkReport({ session, publisher, watchers: watchers() }));
  hide(...session.members.map((m) => m.name), store.get('name'));

  async function onRemove(member) {
    const ok = await confirm({ title: tr`Remover ${member.name} da sala?`, text: tr`Essa pessoa ainda poderá entrar com o código ou o link.`, yes: tr`Remover` });
    if (ok) session.remove(member.id).catch((e) => toast(errorText(e)));
  }

  function onSettings() {
    if (document.querySelector('dialog[open]')) return;
    openSettings({
      inRoom: true,
      onChange: (limits) => {
        resources?.setLimits(limits);
        arrange({ animate: false });
      },
      onUsage: (fn) => {
        const tell = () => fn(resources.usage);
        resources.addEventListener('usage', tell);
        return () => resources.removeEventListener('usage', tell);
      },
      now: () => ({ uploadKbps: [...(publisher?.viewers.values() ?? [])].reduce((n, v) => n + (v.sentKbps ?? 0), 0) }),
    });
  }

  /** Pick and see yourself first. With the camera on, it is for changing cameras. */
  async function onCamera() {
    if (document.querySelector('dialog[open]')) return;
    const choice = await askCamera({ on: camera.on });
    if (choice) camera.start(choice.stream, choice.quality);
  }

  const live = () => publisher && publisher.status !== 'idle' && publisher.status !== 'error';

  async function onLeave() {
    const ok = await confirm({ title: tr`Sair da sala?`, text: live() ? tr`Sua transmissão será encerrada.` : '', yes: tr`Sair` });
    if (ok) leave();
  }

  async function onShare() {
    if (!publisher) return needApp();
    if (publisher.status === 'starting') return publisher.stop();
    if (publisher.status === 'live') {
      const n = publisher.viewers.size;
      const ok = await confirm({ title: tr`Parar transmissão?`, text: n ? tr`${audience(n)} no momento.` : '', yes: tr`Parar` });
      if (ok) publisher.stop();
      return;
    }
    const choice = await askSource();
    if (choice) publisher.start(choice);
  }

  async function askSource(now) {
    if (document.querySelector('dialog[open]')) return null;
    const bridge = globalThis.ghostseat;
    return askShare({ ownPicker: bridge.ownPicker, sources: bridge.sources, limits: resources.limits, best: publisher.best(), people: session.members.length - 1, now, onLevel });
  }

  /** The level is one thing only, in the settings and in the share dialog. */
  function onLevel(level) {
    const { mode, limits } = current();
    save(mode, { ...limits, level });
    resources.setLimits(load());
  }

  async function onChangeSource() {
    const choice = await askSource({ source: publisher.source, quality: publisher.quality, audio: publisher.info.audio });
    if (choice) publisher.change(choice);
  }

  /** The browser does not stream: open in the app or download it. */
  function needApp() {
    const [room, name] = [session.link, store.get('name') ?? ''];
    const q = new URLSearchParams({ room, name, sala: room, nome: name }); // The last two are for apps up to 0.5. english-ok
    const box = dialog(
      h('h2', {}, tr`Transmita pelo aplicativo`),
      installer()
        ? [
            h('a.btn.primary.large', { href: `${BRAND.scheme}://join?${q}`, onclick: () => (box.close(), pause()) }, tr`Abrir no aplicativo`),
            installButton('btn.large', icon('download', 18), tr`Baixar aplicativo`),
            h('p.sub', {}, tr`Após instalar, volte a esta página e clique em Abrir no aplicativo.`),
          ]
        : h('p', {}, tr`A transmissão está disponível apenas no computador. Abra este link em um computador para instalar o ${BRAND.name}.`),
      h('button.btn.plain', { type: 'button', onclick: () => box.close() }, tr`Fechar`),
    );
  }

  /** Opened in the app: this page stops the videos and the sound, so they do not go into the stream. */
  function pause() {
    paused = true;
    for (const t of tiles.values()) t.close();
    tiles.clear();
    focus = null;
    chosen = false;
    empty.hidden = invite.hidden = true;
    pausedNote = h('div.home', {}, h('div.card', {}, h('h2', {}, tr`Sala aberta no aplicativo`), h('p.sub', {}, tr`A reprodução nesta página foi pausada.`), h('button.btn.primary.large', { type: 'button', onclick: () => {
      paused = false;
      pausedNote.remove();
      sync();
    } }, tr`Continuar no navegador`)));
    stage.replaceChildren(pausedNote);
  }

  // --- my stream ---

  /** When each warning was last shown: one that comes and goes does not nag. */
  const warned = new Map();
  const WARN_AGAIN_MS = 5 * 60_000;
  function warn(text, action = null) {
    const now = performance.now();
    if (now - (warned.get(text) ?? -Infinity) < WARN_AGAIN_MS) return;
    warned.set(text, now);
    toast(text, action, action ? 15_000 : 8000);
  }

  const SHORT = {
    frames: tr`A GPU está no limite, e o FPS da transmissão pode cair. Limitar o FPS do jogo costuma resolver.`,
    slow: tr`A CPU não acompanha a transmissão, e o FPS pode cair. Uma qualidade menor costuma resolver.`,
    computer: tr`A CPU do computador está no limite, e a transmissão pode travar.`,
    full: tr`Resta pouca RAM no computador. O sistema pode fechar o Ghostseat ou o jogo.`,
    cpu: tr`O Ghostseat passou do uso de CPU definido nas configurações.`,
    memory: tr`O Ghostseat passou do uso de RAM definido nas configurações.`,
  };
  /** The computer runs short. Nothing changes by itself: the person may prefer a sharp picture with fewer frames. */
  function runsShort(cause) {
    const less = publisher.status === 'live' ? lighter(resources.quality) : null;
    const button = less && h('button.btn', { type: 'button', onclick: () => {
      button.closest('.banner')?.remove();
      resources.choose(less);
    } }, tr`Mudar para ${qualityName(less)}`);
    // Without a graphics card, it is the CPU that encodes.
    warn(SHORT[cause === 'frames' && publisher.info && !publisher.info.hardware ? 'slow' : cause], button);
  }

  let fitted = '';
  function onPublisher() {
    const { status: s, viewers, info, sound, kbps } = publisher;
    // Red, like leaving the room: it ends something.
    share.classList.toggle('danger', s === 'live');
    share.classList.toggle('primary', s !== 'live');
    setIcon(share, s === 'starting' ? 'x' : s === 'live' ? 'screen-share-off' : 'monitor-up', s === 'live' ? tr`Parar transmissão` : s === 'starting' ? tr`Cancelar` : tr`Transmitir`);
    showCode();
    status.hidden = s !== 'live';
    swap.hidden = s !== 'live';
    swap.disabled = !!publisher.changing;
    fill(status, viewers.size, () => [h('span.badge', {}, tr`Transmitindo`), h('span.long', {}, audience(viewers.size)), h('span.short', { 'aria-hidden': 'true' }, icon('users', 14), String(viewers.size))]);

    if (s === 'live') {
      if (publisher.changing && publisher.picking) warn(tr`Escolha a nova fonte na janela do sistema.`);
      if (!info.hardware) warn(tr`GPU indisponível. O vídeo está sendo codificado pela CPU e pode reduzir o FPS dos jogos.`);
      // Well below the lowest level. A stream that just started is still climbing.
      const tight = kbps > 0 && !publisher.settling && kbps < BITRATE[resources.quality]?.[0] * 700;
      // If the connection gets tight, the camera gives way before the screen.
      camera.reduce(tight);
      if (tight) warn(tr`A conexão está apertada. A taxa de bits baixou, e a resolução continua a mesma.`);
      if (info.audio && publisher.source !== 'test' && sound && !sound.ok) warn(tr`Som desativado: não foi possível separar o som do Discord.`);
    } else warned.clear();
    if (s === 'error') toast(errorText(publisher.error), publisher.error === 'window_closed' ? null : copyLogButton());
    api.setLive?.(s === 'live');
    if (s === 'live' && onPublisher.last !== 'live') play('shared');
    if (s !== 'live' && onPublisher.last === 'live') play('stopped');
    if (s !== onPublisher.last) sync();
    else if (fitted !== status.textContent) arrange();
    fitted = status.textContent;
    if (s === onPublisher.last) tiles.get('mine')?.update(publisher);
    showViewers();
    onPublisher.last = s;
  }

  // --- the room ---

  camera.addEventListener('change', () => {
    setIcon(cam, camera.on ? 'video' : 'video-off', camera.on ? tr`Desligar câmera` : tr`Ligar câmera`);
    cam.classList.toggle('on', camera.on);
    play(camera.on ? 'camera' : 'cameraOff');
    sync();
  });

  let here = session.members;
  session.addEventListener('members', () => {
    for (const s of changes(here, session.members, session.me)) play(s);
    here = session.members;
    sync();
  });
  session.addEventListener('message', ({ detail: m }) => {
    const tile = tiles.get(m.media === 'camera' ? m.from : `${m.from}:screen`);
    if (tile?.watcher?.owns(m)) tile.watcher.receive(m).then(awake);
    else if (m.media === 'camera') camera.receive(m);
    else if (publisher) publisher.receive(m);
    else if (m.type === 'watch') session.send(m.from, 'refuse', m.media, m.call);
  });
  session.addEventListener('online', ({ detail }) => (offline.hidden = detail));
  publisher?.addEventListener('status', onPublisher);
  publisher?.addEventListener('stats', onPublisher);
  publisher?.addEventListener('kept', () => toast(tr`Não foi possível trocar a fonte. A transmissão anterior continua.`, copyLogButton()));
  resources?.addEventListener('short', ({ detail }) => runsShort(detail));
  sync();
  play('joined');

  return {
    el,
    destroy() {
      play('left');
      clearTimeout(idle);
      clearInterval(ticking);
      mini?.toggle(false);
      removeEventListener('keydown', onEscape);
      setSummary(null);
      resize.disconnect();
      resources?.close();
      document.removeEventListener('fullscreenchange', onFullChange);
      if (document.fullscreenElement) document.exitFullscreen();
      document.removeEventListener('visibilitychange', onVisible);
      publisher?.stop();
      camera.stop();
      for (const t of tiles.values()) t.close();
      tiles.clear();
      publisher?.release();
      api.setLive?.(false);
    },
  };
}
