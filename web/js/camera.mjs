// The camera. Only video: the microphone is never requested. Each viewer has a direct connection, made by the
// browser or the app itself, apart from the screen stream.

import { Addresses } from './addresses.mjs';
import { log } from './log.mjs';
import { tr } from './i18n.mjs';

export const CAMERA_QUALITIES = {
  '480p': { width: 854, height: 480, frameRate: 30, kbps: 700 },
  '720p': { width: 1280, height: 720, frameRate: 30, kbps: 1500 },
};

/** How long a direct connection may take. The viewer waits a little less to ask again (watcher.mjs). */
const SECOND_WAY_MS = 3000;

/** Lighter when the connection or the CPU runs short. The camera gives way before the screen. */
const REDUCED = { scale: 2, kbps: 250, fps: 15 };

export async function listCameras() {
  const all = await navigator.mediaDevices.enumerateDevices();
  return all.filter((d) => d.kind === 'videoinput').map((d, i) => ({ id: d.deviceId, name: d.label || tr`Câmera ${i + 1}` }));
}

export function openCamera(id, quality) {
  const q = CAMERA_QUALITIES[quality] ?? CAMERA_QUALITIES['480p'];
  return navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { deviceId: id ? { exact: id } : undefined, width: { ideal: q.width }, height: { ideal: q.height }, frameRate: { ideal: q.frameRate, max: q.frameRate } },
  });
}

/** Eventos: `change`. */
export class CameraPublisher extends EventTarget {
  #session;
  #peers = new Map();
  /** Who could not be reached directly: the next time, the engine helps (engine/internal/bridge). */
  #hard = new Set();

  constructor(session) {
    super();
    this.#session = session;
    this.stream = null;
    this.quality = '480p';
    this.reduced = false;
  }

  static get available() {
    return !!navigator.mediaDevices?.getUserMedia;
  }

  get on() {
    return !!this.stream;
  }

  /** Gets the picture the person already saw in the preview: nobody is shown before confirming. */
  start(stream, quality) {
    const old = this.stream;
    this.stream = stream;
    this.quality = quality;
    // The cable was pulled, or another program took the camera.
    stream.getVideoTracks()[0].addEventListener('ended', () => this.stream === stream && this.stop());
    log('camera', `${old ? 'changed' : 'on'} at ${quality}`);
    // Changing cameras goes over the same connection: viewers do not notice anything.
    for (const { sender } of this.#peers.values()) sender?.replaceTrack(stream.getVideoTracks()[0]).then(() => this.#tune(sender), () => {});
    for (const t of old?.getTracks() ?? []) t.stop();
    this.#session.setState({ camera: true });
    this.dispatchEvent(new CustomEvent('change'));
  }

  stop() {
    if (!this.stream) return;
    for (const t of this.stream.getTracks()) t.stop();
    this.stream = null;
    for (const id of [...this.#peers.keys()]) this.#drop(id);
    log('camera', 'off');
    this.#session.setState({ camera: false });
    this.dispatchEvent(new CustomEvent('change'));
  }

  /** A message from someone who wants to see the camera. */
  async receive(msg) {
    if (msg.media !== 'camera') return;
    const peer = this.#peers.get(msg.from);
    try {
      if (msg.type === 'watch') {
        if (this.on) await this.#answer(msg);
        else this.#session.send(msg.from, 'refuse', 'camera', msg.call);
      } else if (peer?.call === msg.call && msg.type === 'candidates' && Array.isArray(msg.data)) {
        for (const c of msg.data) {
          peer.addresses?.add(c);
          // While the engine opens, there is nowhere to put them yet.
          if (peer.waiting) peer.waiting.push(c);
          else await peer.pc.addIceCandidate(c);
        }
      } else if (peer?.call === msg.call && msg.type === 'unwatch') {
        this.#drop(msg.from);
      }
    } catch (e) {
      log('camera', e.message);
    }
  }

  /** Whoever left the room stops receiving. */
  keepOnly(ids) {
    for (const id of [...this.#peers.keys()]) if (!ids.has(id)) this.#drop(id);
  }

  reduce(on) {
    if (this.reduced === on) return;
    this.reduced = on;
    for (const { sender } of this.#peers.values()) if (sender) this.#tune(sender);
  }

  async #answer(msg) {
    const before = this.#peers.get(msg.from);
    // They ask again and the last try never connected.
    if (before?.answeredAt && !before.up && performance.now() - before.answeredAt > SECOND_WAY_MS) this.#failed(msg.from, before);
    this.#drop(msg.from);
    const peer = { pc: null, call: msg.call, sender: null, waiting: [], addresses: null, answeredAt: 0, up: false };
    this.#peers.set(msg.from, peer);
    const bridge = this.#hard.has(msg.from) ? await this.#session.bridge?.() : null;
    if (this.#peers.get(msg.from) !== peer) return;
    const pc = (peer.pc = new RTCPeerConnection({ iceServers: [...this.#session.ice, ...(bridge ? [bridge] : [])], bundlePolicy: 'max-bundle' }));
    peer.addresses = new Addresses(pc);
    peer.addresses.sdp(msg.data.sdp);
    for (const c of peer.waiting) peer.addresses.add(c);
    const late = [];
    let timer = 0;
    let sent = false;
    pc.onicecandidate = ({ candidate }) => {
      if (!candidate || !sent) return;
      late.push(candidate.toJSON());
      timer ||= setTimeout(() => {
        timer = 0;
        if (this.#peers.get(msg.from) === peer) this.#session.send(msg.from, 'candidates', 'camera', msg.call, late.splice(0));
      }, 120);
    };
    pc.onconnectionstatechange = () => {
      if (this.#peers.get(msg.from) !== peer) return;
      if (pc.connectionState === 'connected' && !peer.up) {
        peer.up = true;
        log(`camera to ${msg.from.slice(0, 4)}`, 'connected');
      } else if (pc.connectionState === 'failed') {
        if (!peer.up) this.#failed(msg.from, peer);
        this.#drop(msg.from);
      }
    };
    await pc.setRemoteDescription({ type: 'offer', sdp: msg.data.sdp });
    const waiting = peer.waiting;
    peer.waiting = null;
    for (const c of waiting) await pc.addIceCandidate(c);
    const tr = pc.getTransceivers().find((t) => t.receiver.track.kind === 'video');
    const track = this.stream?.getVideoTracks()[0];
    if (!tr || !track) return this.#drop(msg.from);
    tr.direction = 'sendonly';
    await tr.sender.replaceTrack(track);
    peer.sender = tr.sender;
    await pc.setLocalDescription(await pc.createAnswer());
    await this.#tune(tr.sender);
    await new Promise((r) => {
      pc.addEventListener('icegatheringstatechange', () => pc.iceGatheringState === 'complete' && r());
      setTimeout(r, 200);
    });
    sent = true;
    peer.answeredAt = performance.now();
    if (this.#peers.get(msg.from) === peer) this.#session.send(msg.from, 'answer', 'camera', msg.call, { sdp: pc.localDescription.sdp });
  }

  async #tune(sender) {
    const p = sender.getParameters();
    const e = p.encodings?.[0];
    if (!e) return;
    const q = CAMERA_QUALITIES[this.quality];
    e.maxBitrate = (this.reduced ? REDUCED.kbps : q.kbps) * 1000;
    e.maxFramerate = this.reduced ? REDUCED.fps : q.frameRate;
    e.scaleResolutionDownBy = this.reduced ? REDUCED.scale : 1;
    // A face: better to lose detail than to stutter.
    p.degradationPreference = 'maintain-framerate';
    await sender.setParameters(p).catch(() => {});
  }

  #drop(id) {
    const p = this.#peers.get(id);
    this.#peers.delete(id);
    p?.pc?.close();
  }

  #failed(id, peer) {
    log(`camera to ${id.slice(0, 4)}`, `did not connect (${peer.addresses})`);
    this.#hard.add(id);
  }
}
