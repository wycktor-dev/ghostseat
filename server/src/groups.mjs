// Groups: who may use this server. Each group has a keyword, passed on by the owner, and a number of seats. The
// right keyword gives a device a pass that lasts while it keeps coming back.
//
// Pure logic over one small object, `data`, which store.mjs keeps on disk. The clock comes from outside, for
// testing. What is kept about a person is only what is listed in `enter`.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { cleanName, RoomError } from './rooms.mjs';

export const DAY = 24 * 3600_000;
export const DEFAULT_LIMIT = 10;
const MAX_GROUPS = 100;
const MAX_LIMIT = 500;
const MAX_NAMES = 5;
/** Writing to disk each time someone polls would be a waste: a visit counts once in this time. */
const VISIT_MS = 10 * 60_000;

const digest = (v) => createHash('sha256').update(v).digest('base64url');
const newId = () => randomBytes(9).toString('base64url');

/** The keyword as people type it: capitals, accents and spaces do not matter. */
export const plainKeyword = (v) => (typeof v === 'string' ? v.slice(0, 80).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, '') : '');

export const emptyData = () => ({ version: 1, required: false, groups: [], members: [], blocked: [] });

export class Groups {
  #data;
  #save;
  #now;
  #tokens;
  #secret;

  /** `tokens` seals the keywords on disk (token.mjs). `save` is called after each change. */
  constructor({ data = emptyData(), save = () => {}, tokens, secret, now = Date.now, passMs = 7 * DAY, forgetMs = 60 * DAY }) {
    this.#data = data;
    this.#save = save;
    this.#now = now;
    this.#tokens = tokens;
    this.#secret = secret;
    this.passMs = passMs;
    this.forgetMs = forgetMs;
  }

  /** Off until the owner turns it on: then nobody gets in without a pass. */
  get required() {
    return this.#data.required;
  }

  setRequired(on) {
    if (on === true && !this.#data.groups.length) throw new RoomError('no_groups');
    this.#data.required = on === true;
    this.#save();
  }

  #group(id) {
    const g = this.#data.groups.find((x) => x.id === id);
    if (!g) throw new RoomError('group_not_found', 404);
    return g;
  }

  #active(m) {
    return this.#now() - m.seen < this.passMs;
  }

  #taken(groupId) {
    return this.#data.members.filter((m) => m.group === groupId && this.#active(m)).length;
  }

  // --- the owner ---

  #checked({ name, keyword, limit }, self = null) {
    const out = {};
    if (name !== undefined) {
      out.name = cleanName(name);
      if (!out.name) throw new RoomError('name_missing');
    }
    if (keyword !== undefined) {
      const plain = plainKeyword(keyword);
      if (plain.length < 4) throw new RoomError('keyword_short');
      if (this.#data.groups.some((g) => g !== self && this.#keyword(g) === plain)) throw new RoomError('keyword_taken', 409);
      out.keyword = this.#tokens.seal({ keyword: String(keyword).trim().slice(0, 80) });
    }
    if (limit !== undefined) {
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new RoomError('bad_limit');
      out.limit = limit;
    }
    return out;
  }

  #shown(g) {
    return this.#tokens.open(g.keyword)?.keyword ?? '';
  }

  #keyword(g) {
    return plainKeyword(this.#shown(g));
  }

  add({ name, keyword, limit = DEFAULT_LIMIT }) {
    if (this.#data.groups.length >= MAX_GROUPS) throw new RoomError('too_many_groups');
    const group = { id: newId(), ...this.#checked({ name: name ?? '', keyword: keyword ?? '', limit }), created: this.#now() };
    this.#data.groups.push(group);
    this.#save();
    return group.id;
  }

  /** A new limit below the number of people takes nobody out: it only keeps new ones from joining. */
  change(id, { name, keyword, limit }) {
    const g = this.#group(id);
    Object.assign(g, this.#checked({ name, keyword, limit }, g));
    this.#save();
  }

  /** Everyone in it loses access. Returns their ids, to take them out of the rooms. With no group left, nobody gets in. */
  remove(id) {
    const g = this.#group(id);
    const gone = this.#data.members.filter((m) => m.group === g.id).map((m) => m.id);
    this.#data.groups = this.#data.groups.filter((x) => x !== g);
    this.#data.members = this.#data.members.filter((m) => m.group !== g.id);
    this.#save();
    return gone;
  }

  /**
   * Forgets the person, who can come back by typing the keyword, on the same device too: nobody is ever blocked. The old
   * pass is kept in `blocked`, with no name, only so that restoring an older copy does not give the access back by itself.
   */
  removeMember(id) {
    const m = this.#data.members.find((x) => x.id === id);
    if (!m) throw new RoomError('member_not_found', 404);
    this.#data.members = this.#data.members.filter((x) => x !== m);
    this.#data.blocked.push({ pass: m.pass, device: m.device, at: this.#now() });
    this.#save();
    return m.id;
  }

  /** Everything the panel shows. `online` says who is in a room right now. */
  overview(online = new Set()) {
    this.#forget();
    return {
      required: this.#data.required,
      groups: this.#data.groups.map((g) => ({
        id: g.id,
        name: g.name,
        keyword: this.#shown(g),
        limit: g.limit,
        taken: this.#taken(g.id),
        members: this.#data.members.filter((m) => m.group === g.id).map((m) => ({
          id: m.id, name: m.names[0] ?? '', before: m.names.slice(1), client: m.client, seen: m.seen, active: this.#active(m), online: online.has(m.id),
        })),
      })),
    };
  }

  #forget() {
    const before = this.#data.members.length;
    this.#data.members = this.#data.members.filter((m) => this.#now() - m.seen < this.forgetMs);
    if (this.#data.members.length !== before) this.#save();
  }

  // --- the copy of everything (backup.mjs) ---

  /** What the ids of the devices are hashed with. A copy from another server brings its own, or it would know nobody. */
  #deviceKey() {
    return (this.#data.deviceKey && this.#tokens.open(this.#data.deviceKey)?.key) || this.#secret;
  }

  /** Everything another server needs to go on from here. Readable: it has to be encrypted before it goes anywhere. */
  copy() {
    this.#forget();
    const { required, groups, members, blocked } = this.#data;
    return { made: this.#now(), required, groups: groups.map((g) => ({ ...g, keyword: this.#shown(g) })), members, blocked, deviceKey: this.#deviceKey() };
  }

  /**
   * Reads a copy without changing anything. Returns what it has, for the question before replacing, and `apply()`,
   * which replaces everything and returns the ids of who lost access. Whoever had access when it was made has it again,
   * except for the ones taken out since then, who type the keyword again.
   */
  readCopy(copy) {
    const text = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
    const list = (v, max) => Array.isArray(v) && v.length <= max && v.every((x) => x && typeof x === 'object');
    const time = (v) => Number.isFinite(v) && v >= 0;
    const optional = (v) => v === null || v === undefined || text(v, 100);
    const unique = (items) => new Set(items).size === items.length;
    const { made, required, groups, members, blocked, deviceKey } = copy ?? {};
    const good = time(made) && typeof required === 'boolean' && text(deviceKey, 500)
      && list(groups, MAX_GROUPS) && list(members, MAX_GROUPS * MAX_LIMIT) && list(blocked, 1e6)
      && groups.every((g) => text(g.id, 40) && cleanName(g.name) && text(g.keyword, 80) && plainKeyword(g.keyword).length >= 4 && Number.isInteger(g.limit) && g.limit >= 1 && g.limit <= MAX_LIMIT && time(g.created))
      && unique(groups.map((g) => g.id)) && unique(groups.map((g) => plainKeyword(g.keyword)))
      && members.every((m) => text(m.id, 40) && text(m.pass, 100) && optional(m.device) && groups.some((g) => g.id === m.group) && Array.isArray(m.names) && m.names.length <= MAX_NAMES && m.names.every((n) => typeof n === 'string') && time(m.seen))
      && unique(members.map((m) => m.id)) && unique(members.map((m) => m.pass))
      && blocked.every((b) => optional(b.pass) && optional(b.device) && time(b.at));
    if (!good) throw new RoomError('backup_invalid');
    return {
      made, groups: groups.length, people: members.length,
      apply: () => {
        const data = this.#data;
        const now = this.#now();
        const away = Math.max(0, now - made);
        const sameKey = deviceKey === this.#deviceKey();
        // The hashes of the devices only mean something with the key they were made with.
        const out = data.blocked.map((b) => (sameKey ? b : { ...b, device: null })).filter((b) => b.pass || b.device);
        const refused = (m) => out.some((b) => (b.pass && b.pass === m.pass) || (b.device && b.device === m.device));
        const known = new Map(data.members.map((m) => [m.id, m]));
        const next = {
          required: required && groups.length > 0,
          groups: groups.map((g) => ({ id: g.id, name: cleanName(g.name), keyword: this.#tokens.seal({ keyword: g.keyword }), limit: g.limit, created: g.created })),
          // The time since the copy does not count as being away. A newer pass of the same person is the one that is good.
          members: members.filter((m) => !refused(m)).map((m) => ({
            id: m.id, names: m.names.map(cleanName).filter(Boolean), device: m.device ?? null, group: m.group, pass: known.get(m.id)?.pass ?? m.pass, client: m.client === 'app' ? 'app' : 'web', seen: Math.min(now, m.seen + away),
          })),
          blocked: [...out, ...blocked.map((b) => ({ pass: b.pass ?? null, device: b.device ?? null, at: b.at })).filter((b) => !out.some((o) => o.pass === b.pass && o.device === b.device))],
          deviceKey: deviceKey === this.#secret ? undefined : this.#tokens.seal({ key: deviceKey }),
        };
        const before = { deviceKey: undefined, ...data };
        Object.assign(data, next);
        try {
          this.#save();
        } catch (e) {
          Object.assign(data, before);
          throw e;
        }
        const kept = new Set(next.members.map((m) => m.id));
        return [...known.keys()].filter((id) => !kept.has(id));
      },
    };
  }

  // --- everyone else ---

  /** The hash of a device id, different on every server: it says nothing anywhere else. */
  #device(v) {
    return typeof v === 'string' && /^[0-9a-f]{64}$/.test(v) ? createHmac('sha256', this.#deviceKey()).update(v).digest('base64url') : null;
  }

  /** Someone taken out came back with the keyword: from here on, they are like anyone else. */
  #welcome(pass, device) {
    this.#data.blocked = this.#data.blocked.filter((b) => !((pass && b.pass === pass) || (device && b.device === device)));
  }

  /**
   * The keyword was typed. Returns `{ id, pass }`: the pass is only ever known by the device, and here stays its
   * digest. A device that is recognised, by an old pass or by the id of the app, gets its own record back.
   */
  enter({ keyword, name, client, pass, device }) {
    const plain = plainKeyword(keyword);
    const group = plain && this.#data.groups.find((g) => this.#keyword(g) === plain);
    if (!group) throw new RoomError('wrong_keyword', 403);
    const [old, dev] = [typeof pass === 'string' ? digest(pass) : null, this.#device(device)];
    let m = this.#data.members.find((x) => (old && x.pass === old) || (dev && x.device === dev));
    const seated = m && m.group === group.id && this.#active(m);
    if (!seated && this.#taken(group.id) >= group.limit) throw new RoomError('group_full', 409);
    const fresh = randomBytes(24).toString('base64url');
    if (!m) this.#data.members.push((m = { id: newId(), names: [], device: dev }));
    this.#welcome(old, dev);
    Object.assign(m, { group: group.id, pass: digest(fresh), device: dev ?? m.device ?? null, client: client === 'app' ? 'app' : 'web', seen: this.#now() });
    this.#called(m, name);
    this.#save();
    return { id: m.id, pass: fresh };
  }

  #called(m, name) {
    const clean = cleanName(name);
    if (!clean || m.names[0] === clean) return false;
    m.names = [clean, ...m.names.filter((n) => n !== clean)].slice(0, MAX_NAMES);
    return true;
  }

  /** Who holds this pass, or null. Coming back renews it. */
  visit(pass, name) {
    if (typeof pass !== 'string' || !pass) return null;
    const m = this.#data.members.find((x) => x.pass === digest(pass));
    if (!m || !this.#active(m)) return null;
    const renamed = this.#called(m, name);
    if (renamed || this.#now() - m.seen > VISIT_MS) {
      m.seen = this.#now();
      this.#save();
    }
    return m.id;
  }

  /** Still in a room: the pass does not run out in the middle of it. */
  staying(id) {
    const m = this.#data.members.find((x) => x.id === id);
    if (!m) return false;
    if (this.#now() - m.seen > VISIT_MS) {
      m.seen = this.#now();
      this.#save();
    }
    return true;
  }
}
