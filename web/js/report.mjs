// The connection summary that goes at the start of the log. It tells the kind of network and the times. It carries no
// addresses, names or room link.

const NAT = {
  open: 'open',
  fixed: 'ordinary (connects with almost everyone)',
  varying: 'restricted (CGNAT, 4G, VPN or company)',
  blocked: 'blocks direct connections',
  unsure: 'could not tell',
};

/** In the browser: asks two servers and compares the ports they saw. */
async function browserNat(ice) {
  const pc = new RTCPeerConnection({ iceServers: ice });
  /** The ports each socket was seen with: a computer with several network cards opens one socket in each. */
  const v4 = new Map();
  let ipv6 = false;
  pc.createDataChannel('x');
  const done = new Promise((r) => {
    setTimeout(r, 4000);
    pc.onicecandidate = ({ candidate: c }) => {
      if (!c) return r();
      if (c.type !== 'srflx' || c.protocol !== 'udp') return;
      if (c.address.includes(':')) ipv6 = true;
      else {
        const own = `${c.relatedAddress}:${c.relatedPort}`;
        v4.set(own, (v4.get(own) ?? new Set()).add(`${c.address}:${c.port}`));
      }
    };
  });
  await pc.setLocalDescription(await pc.createOffer());
  await done;
  // With IPv6 there is no translation: the public address shows up right in the offer.
  ipv6 ||= /^a=candidate:.* udp .* [23][0-9a-f]{3}:[0-9a-f:]+ \d+ typ host/im.test(pc.localDescription.sdp);
  pc.close();
  return { ipv4: v4.size === 0 ? 'blocked' : [...v4.values()].some((seen) => seen.size > 1) ? 'varying' : 'fixed', ipv6 };
}

function appNat(bridge, ice) {
  return new Promise((resolve) => {
    const off = bridge.engine.listen((m) => m.ev === 'nat' && finish(m.nat));
    const t = setTimeout(() => finish({ ipv4: 'unsure', ipv6: false }), 12_000);
    const finish = (r) => (clearTimeout(t), off(), resolve(r));
    bridge.engine.start().then(() => bridge.engine.send({ op: 'nat', stun: ice.flatMap((s) => s.urls).filter((u) => u.startsWith('stun:')) }));
  });
}

const kind = (p) => (p ? `${p.lan ? 'same network' : 'over the internet'}${p.ipv6 ? ', IPv6' : ''} (${p.local}/${p.remote})` : '?');

export async function networkReport({ session, publisher, watchers }) {
  const bridge = globalThis.ghostseat;
  // The engine and the window are two programs for a firewall, and each one is measured by itself.
  const [own, engine] = await Promise.all([browserNat(session.ice), bridge && appNat(bridge, session.ice)]);
  const nat = engine ?? own;
  const lines = [
    `Network: ${NAT[nat.ipv4] ?? nat.ipv4}. IPv6: ${nat.ipv6 ? 'yes' : 'no'}.${nat.cgnat ? ' The provider uses CGNAT.' : ''}`,
  ];
  if (engine) lines.push(`The window by itself: ${NAT[own.ipv4] ?? own.ipv4}.`);
  watchers.forEach((w, i) => {
    const n = w.numbers;
    if (w.status === 'live' && n) lines.push(`Watching ${i + 1}: connected in ${(n.took / 1000).toFixed(1)} s, ${kind(n.path)}, ${n.fps} fps, ${n.mbps} Mbps, round trip ${n.rtt} ms, buffer ${n.buffer} ms, ${n.lost} packets lost.`);
    else lines.push(`Watching ${i + 1}: did not connect (${w.reason || w.status}).`);
  });
  if (publisher?.status === 'live') {
    let i = 0;
    for (const v of publisher.viewers.values()) lines.push(`Sending ${++i}: connected in ${((v.after ?? 0) / 1000).toFixed(1)} s, ${kind(v.path)}, ${v.sentKbps ?? 0} kbps, round trip ${v.rttMs ?? '?'} ms, loss ${Math.round((v.loss ?? 0) * 100)}%.`);
    if (!publisher.viewers.size) lines.push('Sending: nobody connected.');
  }
  return lines;
}
