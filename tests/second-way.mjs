// The window of the app cannot reach the others, but the engine can: a firewall that lets one program through and not
// the other. The camera and the screen still arrive, through the engine. Usage: node tests/second-way.mjs
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { networkInterfaces } from 'node:os';
import { answer, button, createRoom, openApp, playing, run, Server, share, step } from './support.mjs';

const ip = Object.values(networkInterfaces()).flat().find((a) => a.family === 'IPv4' && !a.internal)?.address ?? '127.0.0.1';

/** Answers which address it sees, like the servers on the internet. */
const stun = dgram.createSocket('udp4');
stun.on('message', (m, from) => {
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
  stun.send(out, from.port, from.address);
});
await new Promise((r) => stun.bind(0, ip, r));

const server = await new Server(7893, { GHOSTSEAT_STUN: `stun:${ip}:${stun.address().port}` }).start();
/** From here on, this window only reaches the others with help. */
const closed = (page) => page.evaluate(() => {
  const Real = RTCPeerConnection;
  globalThis.RTCPeerConnection = class extends Real {
    constructor(c) {
      super(c.iceServers.length ? { ...c, iceTransportPolicy: 'relay' } : c);
    }
  };
});
const camera = async (page) => {
  await page.locator('.bar').getByRole('button', { name: 'Ligar câmera' }).click();
  const box = page.getByRole('dialog');
  await box.locator('video').evaluate((v) => new Promise((r) => (v.videoWidth ? r() : v.addEventListener('playing', r))));
  await box.getByRole('button', { name: 'Ligar câmera' }).click();
};
const seen = (page, name) => page.waitForFunction((n) => [...document.querySelectorAll('.tile.person.live')].some((q) => q.getAttribute('aria-label').startsWith(n) && q.querySelector('video').currentTime > 0.3), name, { timeout: 25_000 });

await run(async () => {
  const ana = await openApp('ana', { server: server.url });
  const bia = await openApp('bia', { server: server.url });
  await closed(bia);
  const link = await createRoom(ana, 'Ana');
  await bia.getByLabel('Seu nome').fill('Bia');
  await bia.getByText('Entrar em uma sala').first().click();
  await bia.getByLabel('Código ou link da sala').fill(link);
  await bia.getByLabel('Código ou link da sala').press('Enter');
  await button(bia, 'Copiar link').waitFor();

  await camera(ana);
  await seen(bia, 'Ana');
  step('the camera arrives through the engine of who watches');
  await share(ana, { quality: '480p30' });
  await playing(bia);
  step('and so does the screen');

  await camera(bia);
  await seen(ana, 'Bia');
  step('a camera also goes out through the engine');

  await share(bia, { quality: '480p30' });
  await playing(ana);
  await button(bia, 'Parar transmissão').click();
  await answer(bia, 'Parar');
  await button(bia, 'Transmitir').waitFor();
  await bia.waitForTimeout(3000);
  assert.equal(await bia.evaluate(() => [...document.querySelectorAll('.tile video')].filter((v) => v.srcObject && !v.paused).length > 0), true);
  const before = await bia.evaluate(() => [...document.querySelectorAll('.tile.stream video')].map((v) => v.currentTime));
  await bia.waitForTimeout(1500);
  const after = await bia.evaluate(() => [...document.querySelectorAll('.tile.stream video')].map((v) => v.currentTime));
  assert.ok(after.some((t, i) => t > before[i] + 0.5), 'the picture stopped when their own stream ended');
  step('ending their own stream does not cut what they are watching');
}, server);
process.exit();
