// Which kinds of address each side of a connection found, for the log. Only the kinds and how many, never the addresses:
// "host" is the one inside the home, "srflx" the one the internet sees and "relay" the way through the engine.

export class Addresses {
  #own = {};
  #theirs = {};
  #errors = new Set();

  constructor(pc) {
    pc.addEventListener('icecandidate', ({ candidate: c }) => c?.protocol === 'udp' && this.#count(this.#own, c.type));
    pc.addEventListener('icecandidateerror', (e) => this.#errors.add(e.errorCode));
  }

  /** The addresses that came inside the offer or the answer. */
  sdp(text) {
    for (const [line] of String(text).matchAll(/^a=candidate:.*$/gm)) this.add({ candidate: line });
  }

  add(c) {
    const [, protocol, type] = /^(?:a=)?candidate:\S+ \d+ (\w+) .* typ (\w+)/i.exec(c?.candidate ?? '') ?? [];
    if (protocol?.toLowerCase() === 'udp') this.#count(this.#theirs, type);
  }

  #count(where, type) {
    where[type] = (where[type] ?? 0) + 1;
  }

  toString() {
    const say = (all) => Object.entries(all).map(([type, n]) => `${n} ${type}`).join(', ') || 'none';
    return `here ${say(this.#own)}; there ${say(this.#theirs)}${this.#errors.size ? `; errors ${[...this.#errors].join(', ')}` : ''}`;
  }
}
