// Watching a stream: a direct connection with whoever streams, open only while the person is seeing it. The viewer
// starts the conversation and already sends their addresses.

import { Addresses } from './addresses.mjs';
import { log } from './log.mjs';

const TIMEOUT_MS = 10_000;
/** The other side answered and there is no connection after this long: try again, also through the engine. */
const SECOND_WAY_MS = 4000;
const FIRST_WAIT_MS = 250;
const BATCH_MS = 150;
/** With the picture still for this long, open a new connection. */
const LOST_MS = 6000;

/** Only H.264: it is what the engine sends, and almost every card decodes it. */
function onlyH264(transceiver) {
  const all = RTCRtpReceiver.getCapabilities('video')?.codecs ?? [];
  const keep = all.filter((c) => /h264|rtx|red|ulpfec/i.test(c.mimeType));
  if (keep.some((c) => /h264/i.test(c.mimeType))) transceiver.setCodecPreferences?.(keep);
}

/** Without this the browser gets the sound in a single channel. */
const stereo = (sdp) => sdp.replace(/(a=fmtp:(\d+) [^\r\n]*useinbandfec=1)/g, (line, all, pt) => (sdp.includes(`a=rtpmap:${pt} opus`) ? `${all};stereo=1;sprop-stereo=1` : line));

/** The path the connection chose, without addresses. */
function pathOf(local, remote) {
  const ipv6 = (remote?.address ?? '').includes(':');
  return { local: local?.candidateType, remote: remote?.candidateType, ipv6, lan: !ipv6 && local?.candidateType === 'host' && remote?.candidateType === 'host' };
}

/** What goes over the channel. Engines up to 0.5 only know these words. */
const WIRE = { large: 'grande', small: 'mini', none: 'nada' };

/**
 * Events: `status`. States: connecting, live, slow (10 s without connecting), lost and closed.
 * Reason of `slow`: `network` (there was an answer, but the PCs cannot reach each other) or `no_answer`.
 */
export class Watcher extends EventTarget {
  #session;
  #media;
  #pc = null;
  #call = '';
  #answered = false;
  /** The direct way did not work: from here on, the engine helps (engine/internal/bridge). */
  #helped = false;
  #addresses = null;
  #pending = [];
  #timers = new Set();
  #connectTimer = 0;
  #lostTimer = 0;
  #askedAt = 0;

  constructor(session, peer, { media = 'screen', audio = media === 'screen' } = {}) {
    super();
    this.audio = audio;
    this.#session = session;
    this.#media = media;
    this.peer = peer;
    this.stream = new MediaStream();
    this.status = 'connecting';
    this.reason = '';
    /** Time until connected, in ms. */
    this.took = 0;
  }

  get key() {
    return `${this.peer}:${this.#media}`;
  }

  async start() {
    this.#reset();
    const call = (this.#call = crypto.randomUUID().slice(0, 13));
    this.#askedAt = performance.now();
    this.#set('connecting');
    const bridge = this.#helped ? await this.#session.bridge() : null;
    if (this.#call !== call) return;
    const pc = (this.#pc = new RTCPeerConnection({ iceServers: [...this.#session.ice, ...(bridge ? [bridge] : [])], bundlePolicy: 'max-bundle' }));
    this.#addresses = new Addresses(pc);
    const video = pc.addTransceiver('video', { direction: 'recvonly' });
    if (this.#media === 'screen') onlyH264(video);
    if (this.audio) pc.addTransceiver('audio', { direction: 'recvonly' });
    // What the person is seeing goes through here (setView). The open channel also keeps the browser from putting the
    // page to sleep.
    this.channel = pc.createDataChannel('ghostseat', { ordered: true });
    this.channel.onopen = () => {
      this.#tellPick();
      this.#tellView();
    };
    this.channel.onmessage = ({ data }) => {
      if (String(data).startsWith('no:')) this.dispatchEvent(new CustomEvent('denied', { detail: String(data).slice(3) }));
      else if (data === 'net:weak') this.dispatchEvent(new CustomEvent('weak'));
    };

    const late = [];
    let sent = false;
    let batch = 0;
    pc.onicecandidate = ({ candidate }) => {
      if (!candidate || !sent) return;
      late.push(candidate.toJSON());
      batch ||= this.#after(BATCH_MS, () => {
        batch = 0;
        this.#session.send(this.peer, 'candidates', this.#media, call, late.splice(0));
      });
    };
    pc.ontrack = ({ track, receiver }) => {
      // The lowest delay possible: a game and a conversation at the same time.
      if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = 0;
      this.stream.addTrack(track);
    };
    pc.onconnectionstatechange = () => this.#onState(pc);

    const offer = await pc.createOffer();
    if (this.#pc !== pc) return;
    await pc.setLocalDescription({ type: 'offer', sdp: stereo(offer.sdp) });
    await Promise.race([
      new Promise((r) => pc.addEventListener('icegatheringstatechange', () => pc.iceGatheringState === 'complete' && r())),
      new Promise((r) => this.#after(FIRST_WAIT_MS, r)),
    ]);
    if (this.#pc !== pc) return;
    sent = true;
    this.#session.send(this.peer, 'watch', this.#media, call, { sdp: pc.localDescription.sdp });
    this.#connectTimer = this.#after(TIMEOUT_MS, () => this.#set('slow', this.#answered ? 'network' : 'no_answer'));
  }

  /** Is the message for this connection? The ones from an earlier try are ignored. */
  owns(msg) {
    return msg.media === this.#media && msg.call === this.#call && msg.from === this.peer;
  }

  /** A message from whoever is streaming. */
  async receive(msg) {
    if (!this.owns(msg) || !this.#pc) return;
    const pc = this.#pc;
    try {
      if (msg.type === 'answer') {
        this.#answered = true;
        if (!this.#helped && this.#session.bridge) this.#after(SECOND_WAY_MS, () => this.status === 'connecting' && this.#pc === pc && this.#secondWay());
        this.#addresses.sdp(msg.data.sdp);
        await pc.setRemoteDescription({ type: 'answer', sdp: msg.data.sdp });
        for (const c of this.#pending.splice(0)) await pc.addIceCandidate(c);
      } else if (msg.type === 'candidates') {
        for (const c of msg.data) this.#addresses.add(c);
        if (pc.remoteDescription) for (const c of msg.data) await pc.addIceCandidate(c);
        else this.#pending.push(...msg.data);
      } else if (msg.type === 'refuse') {
        this.#set('slow', 'recusado');
      }
    } catch (e) {
      if (this.#pc === pc) log('connection', e.message);
    }
  }

  /**
   * Tells the streamer what is being seen: `large`, `small` or `none`. A thumbnail gets a light video, and
   * what does not show gets no video, only the sound.
   */
  setView(view) {
    if (this.view === view) return;
    this.view = view;
    this.#tellView();
  }

  /** The highest quality this person wants, or 'normal' for the one of the stream. */
  setPick(pick) {
    if (this.pick === pick) return;
    this.pick = pick;
    this.#tellPick();
  }

  #tellPick() {
    if (this.pick && this.channel?.readyState === 'open') this.channel.send(`q:${this.pick === 'normal' ? '' : this.pick}`);
  }

  #tellView() {
    if (this.view && this.channel?.readyState === 'open') this.channel.send(WIRE[this.view]);
  }

  stop({ tell = true } = {}) {
    if (this.status === 'closed') return;
    if (tell && this.#call) this.#session.send(this.peer, 'unwatch', this.#media, this.#call);
    this.#reset();
    this.#set('closed');
  }

  #onState(pc) {
    if (this.#pc !== pc) return;
    if (pc.connectionState === 'connected') {
      clearTimeout(this.#connectTimer);
      clearTimeout(this.#lostTimer);
      this.took ||= Math.round(performance.now() - this.#askedAt);
      this.#set('live');
    } else if (pc.connectionState === 'disconnected') {
      this.#set('lost');
      this.#lostTimer = this.#after(LOST_MS, () => this.start());
    } else if (pc.connectionState === 'failed') {
      // It was already on air: try again. It never connected: the network did not allow it.
      if (this.status === 'lost' || this.status === 'live') this.start();
      else if (!this.#helped && this.#session.bridge) this.#secondWay();
      else this.#set('slow', 'network');
    }
  }

  #secondWay() {
    log(this.#area, `no connection yet (${this.#addresses}): trying through the engine too`);
    this.#helped = true;
    this.start().catch((e) => log(this.#area, e.message));
  }

  get #area() {
    return `${this.#media === 'camera' ? 'camera' : 'watching'} ${this.peer.slice(0, 4)}`;
  }

  /** Numbers for the details screen and for the tests. */
  async stats() {
    if (!this.#pc) return null;
    const all = new Map();
    (await this.#pc.getStats()).forEach((s) => all.set(s.id, s));
    const list = [...all.values()];
    const video = list.find((s) => s.type === 'inbound-rtp' && s.kind === 'video');
    const audio = list.find((s) => s.type === 'inbound-rtp' && s.kind === 'audio');
    const transport = list.find((s) => s.type === 'transport');
    const pair = all.get(transport?.selectedCandidatePairId);
    const local = all.get(pair?.localCandidateId);
    const remote = all.get(pair?.remoteCandidateId);
    return {
      at: performance.now(),
      video,
      audio,
      codec: all.get(video?.codecId)?.mimeType?.replace('video/', ''),
      rttMs: pair?.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : null,
      path: pair ? pathOf(local, remote) : null,
    };
  }

  #set(status, reason = '') {
    if (this.status === status && this.reason === reason) return;
    this.status = status;
    this.reason = reason;
    log(this.#area, `${status}${reason ? ` (${reason})` : ''}${status === 'slow' && this.#addresses ? `: ${this.#addresses}` : ''}${status === 'live' ? ` in ${this.took} ms` : ''}`);
    if (status === 'live') this.stats().then((s) => s?.path && log(this.#area, `path ${s.path.local}/${s.path.remote}${s.path.ipv6 ? ' IPv6' : ''}`), () => {});
    this.dispatchEvent(new CustomEvent('status'));
  }

  #after(ms, fn) {
    const t = setTimeout(() => (this.#timers.delete(t), fn()), ms);
    this.#timers.add(t);
    return t;
  }

  #reset() {
    this.#call = '';
    for (const t of this.#timers) clearTimeout(t);
    this.#timers.clear();
    const pc = this.#pc;
    this.#pc = null;
    pc?.close();
    this.#answered = false;
    this.#pending = [];
    for (const t of this.stream.getTracks()) this.stream.removeTrack(t);
  }
}
