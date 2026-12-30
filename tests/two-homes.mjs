// Two homes, each behind its own router, inside this computer: the only way to see here what a router does to a
// connection. Linux, without root (user namespaces), with `ip` and `iptables`. Usage: node tests/two-homes.mjs
//
// A common router drops a packet nobody asked for. Another kind answers it and keeps a record, and from then on sends
// what comes out of the home to that same place through another port. Whoever streams sends first, so a viewer behind
// that router never got the picture, while everyone got theirs.
import { execFileSync, spawn } from 'node:child_process';
import dgram from 'node:dgram';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [role, folder, kind] = process.argv.slice(2);
const me = fileURLToPath(import.meta.url);
const WAN = '203.0.113.9';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Which router keeps a record of stray packets. */
const CASES = { 'common routers': '', 'a difficult router where the viewer is': 'b', 'a difficult router where the streamer is': 'a' };

function network(difficult) {
  const sh = (line) => execFileSync('sh', ['-ec', line], { stdio: ['ignore', 'ignore', 'inherit'] });
  sh('mount -t tmpfs none /run; mkdir -p /run/netns; for n in a ra wan rb b; do ip netns add $n; ip -n $n link set lo up; done');
  sh(`ip -n wan link add br0 type bridge; ip -n wan addr add ${WAN}/24 dev br0; ip -n wan link set br0 up`);
  ['a', 'b'].forEach((h, i) => {
    const [n, r] = [i + 1, `r${h}`];
    sh(`ip link add l${h} type veth peer name ${r}; ip link set l${h} netns ${h}; ip link set ${r} netns ${r}
      ip -n ${h} link set l${h} name eth0; ip -n ${h} addr add 10.0.${n}.2/24 dev eth0; ip -n ${h} link set eth0 up
      ip -n ${r} link set ${r} name lan; ip -n ${r} addr add 10.0.${n}.1/24 dev lan; ip -n ${r} link set lan up
      ip -n ${h} route add default via 10.0.${n}.1
      ip link add w${h} type veth peer name p${h}; ip link set w${h} netns ${r}; ip link set p${h} netns wan
      ip -n ${r} link set w${h} name wan; ip -n ${r} addr add 203.0.113.${n}/24 dev wan; ip -n ${r} link set wan up
      ip -n wan link set p${h} master br0; ip -n wan link set p${h} up`);
    const rule = (text) => sh(`ip netns exec ${r} ${text}`);
    rule('sysctl -qw net.ipv4.ip_forward=1');
    rule('iptables -t nat -A POSTROUTING -o wan -j MASQUERADE');
    for (const chain of ['FORWARD', 'INPUT']) rule(`iptables -A ${chain} -i wan -m state --state ESTABLISHED,RELATED -j ACCEPT`);
    rule('iptables -A FORWARD -i wan -j DROP');
    if (difficult !== h) rule('iptables -A INPUT -i wan -p udp -j DROP');
  });
}

/** Tells each one which address it sees. */
function stun() {
  for (const port of [3478, 3479]) {
    const s = dgram.createSocket('udp4');
    s.on('message', (m, from) => {
      if (m.length < 20 || m.readUInt16BE(0) !== 1) return;
      const out = Buffer.alloc(32);
      out.writeUInt16BE(0x0101, 0);
      out.writeUInt16BE(12, 2);
      m.copy(out, 4, 4, 20);
      out.writeUInt16BE(0x0020, 20);
      out.writeUInt16BE(8, 22);
      out[25] = 1;
      out.writeUInt16BE(from.port ^ 0x2112, 26);
      from.address.split('.').forEach((b, i) => (out[28 + i] = Number(b) ^ out[4 + i]));
      s.send(out, from.port, from.address);
    });
    s.bind(port, '0.0.0.0');
  }
}

/** The app only takes a server without https when it is on this computer. */
const doorway = () => net.createServer((c) => {
  const s = net.connect(7800, WAN);
  c.pipe(s).pipe(c);
  c.on('error', () => s.destroy());
  s.on('error', () => c.destroy());
}).listen(7800, 'localhost');

const read = async (name, seconds = 60) => {
  for (let i = 0; i < seconds * 5; i++, await sleep(200)) if (existsSync(join(folder, name))) return readFileSync(join(folder, name), 'utf8');
  throw new Error(`nobody wrote ${name}`);
};
const write = (name, text = '1') => writeFileSync(join(folder, name), text);

async function home() {
  doorway();
  const { button, createRoom, openApp, playing, run, share } = await import('./support.mjs');
  await run(async () => {
    const page = await openApp(role, { server: 'http://localhost:7800' });
    if (role === 'a') {
      write('link', await createRoom(page, 'Ana'));
      await read('joined');
      await page.locator('.bar').getByRole('button', { name: 'Ligar câmera' }).click();
      const box = page.getByRole('dialog');
      await box.locator('video').evaluate((v) => new Promise((r) => (v.videoWidth ? r() : v.addEventListener('playing', r))));
      await box.getByRole('button', { name: 'Ligar câmera' }).click();
      await share(page, { quality: '480p30' });
      await read('done', 90);
      return;
    }
    const link = await read('link');
    await page.getByLabel('Seu nome').fill('Bia');
    await page.getByText('Entrar em uma sala').first().click();
    await page.getByLabel('Código ou link da sala').fill(link);
    await page.getByLabel('Código ou link da sala').press('Enter');
    await button(page, 'Copiar link').waitFor();
    write('joined');
    try {
      await playing(page);
      await page.waitForFunction(() => [...document.querySelectorAll('.tile.person.live video')].some((v) => v.currentTime > 0.3), null, { timeout: 20_000 });
    } finally {
      const log = await page.evaluate(async () => (await import('./js/log.mjs')).logText());
      console.log(log.split('\n').filter((l) => /(camera|watching) /.test(l)).join('\n'));
      write('done');
    }
  });
  process.exit();
}

if (role === 'net') {
  network(kind ?? '');
  const inside = (where, args, env = {}, stdio = 'ignore') => spawn('ip', ['netns', 'exec', where, process.execPath, ...args], { env: { ...process.env, ...env }, stdio });
  inside('wan', [me, 'stun']);
  inside('wan', [fileURLToPath(new URL('../server/index.mjs', import.meta.url))], { HOST: '0.0.0.0', PORT: '7800', GHOSTSEAT_DATA_DIR: join(folder, 'data'), GHOSTSEAT_STUN: `stun:${WAN}:3478,stun:${WAN}:3479` });
  await sleep(1000);
  const homes = ['a', 'b'].map((h) => inside(h, [me, h, folder], {}, ['ignore', h === 'b' ? 'inherit' : 'ignore', 'inherit']));
  const codes = await Promise.all(homes.map((c) => new Promise((r) => c.once('exit', r))));
  process.exit(codes.some(Boolean) ? 1 : 0);
} else if (role === 'stun') stun();
else if (role) await home();
else {
  await import('./tmp.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  for (const [name, difficult] of Object.entries(CASES)) {
    const dir = mkdtempSync(join(tmpdir(), 'ghostseat-homes-'));
    const code = await new Promise((r) => spawn('unshare', ['-Urnm', '--map-root-user', '--pid', '--fork', '--kill-child', '--mount-proc', process.execPath, me, 'net', dir, difficult], { stdio: 'inherit' }).once('exit', r));
    rmSync(dir, { recursive: true, force: true });
    console.log(`${code ? '✗' : '✓'} ${name}`);
    if (code) process.exitCode = 1;
  }
}
