// Sharing the screen: connects the room to the engine, which runs next to the app (app/engine.mjs).
// In the browser there is no engine, and `available` is false.

import { log, markTrouble } from './log.mjs';
import { load, sending } from './settings.mjs';
import { store } from './ui/dom.mjs';
import { Watcher } from './watcher.mjs';

const bridge = globalThis.ghostseat;
/** The name of the preview in the engine (engine/internal/send/hub.go). */
const ME = 'me';

/** An engine that closes again within this time stays closed, with the error on the screen. */
const RESCUE_MS = 60_000;

/** Eventos: `status` (idle, starting, live, error) e `stats`. */
export class ScreenPublisher extends EventTarget {
  /** What the person chose, and when the stream last came back by itself. */
  /** The last quality and bitrate the engine was asked for. */
  #sent = '';
  #chosen = null;
  #rescued = -Infinity;
  #held = false;
  #session;
  #off = null;
  #candidates = new Map();

  static available = !!bridge;

  constructor(session) {
    super();
    this.#session = session;
    this.status = 'idle';
    this.error = '';
    this.info = null;
    this.source = '';
    this.label = '';
    /** What goes into the sound and what stayed out. */
    this.sound = null;
    this.hidden = false;
    /** The app is entirely behind another window: nobody sees the preview. */
    this.covered = false;
    /** The person is picking another screen or window, with the current one on air. */
    this.changing = false;
    this.kbps = 0;
    this.preview = null;
    this.previewSafe = false;
    /** The one the person chose. The one on air may be lower (`info`), if resources run short. */
    this.quality = '';
    this.fps = -1;
    this.want = 0;
    this.usage = null;
    this.settling = false;
    /** Who is watching now: id -> numbers of the sending. */
    this.viewers = new Map();
  }

  /** The system's list of windows is open. */
  get picking() {
    return this.source !== 'test' && !bridge.ownPicker;
  }

  #asking = 0;

  /** A question to the engine outside a stream. It opens if needed and closes after the last one. */
  async #ask(op, ms, extra) {
    this.#asking++;
    try {
      await bridge.engine.start();
      return await new Promise((resolve) => {
        const off = bridge.engine.listen((m) => (m.ev === op || m.ev === 'exit') && (clearTimeout(timer), off(), resolve(m)));
        const timer = setTimeout(() => (off(), resolve({})), ms);
        bridge.engine.send({ op, ...extra });
      });
    } finally {
      this.#asking--;
      this.#rest();
    }
  }

  /**
   * The quick test of this computer: the highest quality it can sustain. It runs once per version, without showing
   * anything, and the result is kept.
   */
  async best() {
    const saved = store.get('benchmark');
    if (saved?.version === bridge.version) return saved.best;
    if (this.status !== 'idle' && this.status !== 'error') return null;
    const result = await this.#ask('bench', 20_000);
    if (result.best) store.set('benchmark', { version: bridge.version, best: result.best });
    return result.best ?? null;
  }

  /** Asks the system to put the window on top of the others, near Discord (engine/internal/floating). */
  /** On KDE, KWin moves the floating window while the person holds its strip. */
  drag(on) {
    bridge.engine.send({ op: 'drag', on });
  }

  /** While the window floats, the engine stays open: starting it at each drag would be late. */
  async hold(on) {
    if (on === this.#held) return;
    this.#held = on;
    this.#asking += on ? 1 : -1;
    if (on) await bridge.engine.start().catch(() => {});
    else this.#rest();
  }

  #bridged = false;

  /**
   * A second way for the connections of this window, through the engine (engine/internal/bridge). Null if it did not
   * open. From then on the engine stays open until the person leaves the room.
   */
  async bridge() {
    this.#bridged = true;
    const stun = this.#session.ice.flatMap((s) => s.urls).filter((u) => u.startsWith('stun:'));
    const { bridge: b } = await this.#ask('bridge', 5000, { stun }).catch(() => ({}));
    if (!b) return log('bridge', 'it did not open'), null;
    return { urls: b.url, username: b.username, credential: b.credential };
  }

  /** The person left the room. */
  release() {
    this.#bridged = false;
    this.#rest();
  }

  #rest() {
    if (!this.#bridged && !this.#asking && (this.status === 'idle' || this.status === 'error')) bridge.engine.stop();
  }

  async float(want) {
    return (await this.#ask('float', 8000, { float: want }).catch(() => ({}))).float ?? { done: false };
  }

  async start({ source, quality, audio, window, monitor, title }) {
    if (this.status === 'live' || this.status === 'starting') return;
    this.#chosen = { source, quality, audio, window, monitor, title };
    this.source = source;
    const limits = load();
    const sent = source === 'test' ? null : sending(quality, limits);
    this.#sent = JSON.stringify(sent);
    this.quality = quality ?? '';
    this.#set('starting');
    this.#off = bridge.engine.listen((m) => this.#onEngine(m));
    try {
      await bridge.engine.start();
      if (this.status === 'starting') {
        bridge.engine.send({
          op: 'start', source, audio, window, monitor, title, ice: this.#session.ice,
          software: !limits.gpu, cores: limits.cores, ...(source !== 'test' && sent),
        });
      }
    } catch {
      this.#finish('engine');
    }
  }

  /** Swaps the screen or window without reconnecting anyone. The current one stays on air until the new one is ready. */
  change({ source, quality, audio, window, monitor, title }) {
    if (this.status !== 'live' || this.changing || this.source === 'test') return;
    this.changing = { source, quality, audio, window, monitor, title };
    bridge.engine.send({ op: 'source', source, audio, window, monitor, title });
    this.dispatchEvent(new CustomEvent('stats'));
  }

  #changed(m) {
    const next = this.changing;
    this.changing = false;
    if (!next) return;
    if (m.error) {
      log('share', `did not change: ${m.error}`);
      this.dispatchEvent(new CustomEvent('stats'));
      // Closing the list of windows is giving up, not an error.
      if (m.error !== 'cancelled') this.dispatchEvent(new CustomEvent('kept', { detail: m.error }));
      return;
    }
    this.source = next.source;
    this.#chosen = { ...this.#chosen, ...next };
    this.info = this.first = m.info;
    this.label = m.label ?? '';
    this.hidden = false;
    this.previewSafe = m.preview === true;
    this.#settle();
    log('share', `changed to ${this.source}, ${m.info.w}x${m.info.h}@${m.info.fps}`);
    this.#tell();
    this.dispatchEvent(new CustomEvent('stats'));
    if (next.quality) {
      this.quality = next.quality;
      this.tune(sending(next.quality, load()));
    }
  }

  /** Changes the quality, the bitrate or the upload limit without reconnecting anyone. */
  tune(next) {
    if (this.status !== 'live' || this.source === 'test' || JSON.stringify(next) === this.#sent) return;
    this.#sent = JSON.stringify(next);
    this.#settle();
    bridge.engine.send({ op: 'tune', ...next });
  }

  /** Right after starting or swapping, the frames per second do not say anything yet. */
  #settle() {
    this.settling = true;
    clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => (this.settling = false), 5000);
  }

  /** Shows the person's own stream, without sound. It is the same video the others get, without leaving the PC. */
  openPreview() {
    if (this.status !== 'live') return null;
    this.closePreview();
    const local = {
      ice: [],
      send: (_to, type, _media, call, data) => {
        if (type === 'watch') bridge.engine.send({ op: 'offer', peer: ME, call, sdp: data.sdp });
        else if (type === 'candidates') for (const candidate of data) bridge.engine.send({ op: 'candidate', peer: ME, call, candidate });
        else if (type === 'unwatch') bridge.engine.send({ op: 'drop', peer: ME, call });
      },
    };
    this.preview = new Watcher(local, ME, { audio: false });
    this.preview.start();
    return this.preview;
  }

  closePreview() {
    this.preview?.stop();
    this.preview = null;
  }

  stop() {
    if (this.status === 'idle' || this.status === 'error') return;
    this.#finish('');
  }

  /** A message from someone who wants to watch. */
  receive(msg) {
    if (msg.media !== 'screen') return;
    if (msg.type === 'watch') {
      if (this.status === 'live') bridge.engine.send({ op: 'offer', peer: msg.from, call: msg.call, sdp: msg.data?.sdp ?? '' });
      else this.#session.send(msg.from, 'refuse', 'screen', msg.call);
    } else if (this.status === 'live' && msg.type === 'candidates' && Array.isArray(msg.data)) {
      for (const candidate of msg.data) bridge.engine.send({ op: 'candidate', peer: msg.from, call: msg.call, candidate });
    } else if (this.status === 'live' && msg.type === 'unwatch') {
      bridge.engine.send({ op: 'drop', peer: msg.from, call: msg.call });
    }
  }

  /** Whoever left the room stops receiving. */
  keepOnly(ids) {
    for (const id of this.viewers.keys()) if (!ids.has(id)) bridge.engine.send({ op: 'drop', peer: id });
  }

  #onEngine(m) {
    if (m.peer === ME) {
      if (m.ev === 'answer') this.preview?.receive({ from: ME, type: 'answer', media: 'screen', call: m.call, data: { sdp: m.sdp } });
      else if (m.ev === 'candidate') this.preview?.receive({ from: ME, type: 'candidates', media: 'screen', call: m.call, data: [m.candidate] });
    } else if (m.ev === 'started') {
      this.info = this.first = m.info;
      this.previewSafe = m.preview === true;
      this.#settle();
      this.label = m.label ?? '';
      this.#set('live');
      this.#tell();
    } else if (m.ev === 'changed') {
      this.info = m.info;
      log('share', `now ${m.info.w}x${m.info.h}@${m.info.fps}, ${m.info.encoder}`);
      this.#tell();
      this.dispatchEvent(new CustomEvent('stats'));
    } else if (m.ev === 'source') {
      this.#changed(m);
    } else if (m.ev === 'sound') {
      // Without sound, the engine does not send the lists.
      this.sound = { ok: m.sound.ok, in: m.sound.in ?? [], out: m.sound.out ?? [] };
      const names = (list, text) => list.map(text).join(', ') || 'nothing';
      log('sound', this.sound.ok ? `in: ${names(this.sound.in, (a) => a.name)}; out: ${names(this.sound.out, (a) => `${a.name} (${a.reason})`)}` : 'no sound');
      this.dispatchEvent(new CustomEvent('stats'));
    } else if (m.ev === 'covered') {
      this.covered = m.covered;
      log('preview', m.covered ? 'paused: the app is covered' : 'back');
      this.dispatchEvent(new CustomEvent('stats'));
    } else if (m.ev === 'hidden') {
      this.hidden = m.hidden;
      this.dispatchEvent(new CustomEvent('stats'));
    } else if (m.ev === 'answer') {
      this.#session.send(m.peer, 'answer', 'screen', m.call, { sdp: m.sdp });
    } else if (m.ev === 'candidate') {
      this.#later(m);
    } else if (m.ev === 'state') {
      log(`send ${m.peer.slice(0, 4)}`, `${m.state}${m.afterMs ? ` in ${m.afterMs} ms` : ''}${m.path ? `, ${m.path.local}/${m.path.remote}${m.path.ipv6 ? ' IPv6' : ''}` : ''}`);
      if (m.state === 'connected') this.viewers.set(m.peer, { after: m.afterMs, path: m.path });
      else if (m.state !== 'lost') this.viewers.delete(m.peer);
      this.dispatchEvent(new CustomEvent('stats'));
    } else if (m.ev === 'stats') {
      this.kbps = m.kbps ?? 0;
      this.fps = m.fps ?? -1;
      /** What there was to send, when it is less than the pace of the stream: a game at 40 FPS. */
      this.want = m.want ?? 0;
      this.usage = m.usage;
      for (const p of m.peers ?? []) if (this.viewers.has(p.peer)) this.viewers.set(p.peer, { ...this.viewers.get(p.peer), ...p });
      this.dispatchEvent(new CustomEvent('stats'));
    } else if (m.ev === 'stopped') {
      this.#finish(m.error ?? '');
    } else if (m.ev === 'error' && m.state === 'start') {
      // Closing the list of windows is giving up, not an error.
      this.#finish(m.error === 'cancelled' ? '' : m.error);
    } else if (m.ev === 'exit') {
      const again = this.status === 'live' && bridge.ownPicker && performance.now() - this.#rescued > RESCUE_MS;
      this.#finish(again ? '' : 'engine');
      if (!again) return;
      // Where the choice is known, the stream comes back by itself. On Linux the system would ask what to share again.
      this.#rescued = performance.now();
      log('share', 'the engine closed: starting again');
      this.start(this.#chosen);
    }
  }

  #tell() {
    const { w, h, fps, audio } = this.info;
    this.#session.setState({ screen: { w, h, fps, audio, kind: this.source } });
  }

  /** Gathers the addresses that come out almost together into a single message. */
  #later(m) {
    const key = `${m.peer} ${m.call}`;
    const list = this.#candidates.get(key);
    if (list) return void list.push(m.candidate);
    this.#candidates.set(key, [m.candidate]);
    setTimeout(() => {
      this.#session.send(m.peer, 'candidates', 'screen', m.call, this.#candidates.get(key));
      this.#candidates.delete(key);
    }, 100);
  }

  #finish(error) {
    // Closing the shared window or giving up is not a problem.
    if (error && !['window_closed', 'cancelled'].includes(error)) markTrouble('stream');
    this.closePreview();
    this.#off?.();
    this.#off = null;
    this.viewers.clear();
    this.info = null;
    this.sound = null;
    this.hidden = false;
    this.covered = false;
    this.changing = false;
    this.kbps = 0;
    this.fps = -1;
    this.usage = null;
    clearTimeout(this.settleTimer);
    if (this.#held || this.#bridged) bridge.engine.send({ op: 'stop' });
    else bridge.engine.stop();
    this.#session.setState({ screen: null });
    this.#set(error ? 'error' : 'idle', error);
  }

  #set(status, error = '') {
    this.status = status;
    this.error = error;
    log('share', `${status}${error ? ` (${error})` : ''}${status === 'live' ? `: ${this.source}, ${this.info.w}x${this.info.h}@${this.info.fps}, ${this.info.encoder}${this.info.hardware ? '' : ' (cpu)'}` : ''}`);
    this.dispatchEvent(new CustomEvent('status'));
  }
}
