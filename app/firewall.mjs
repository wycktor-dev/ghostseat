// What the Windows firewall keeps about this app, for the log. When it asks again for a permission the person already
// gave, the rules tell why: none was kept, it is for another kind of network, or for another folder. It only reads.
import { execFile } from 'node:child_process';
import { win32 } from 'node:path';

const KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\SharedAccess\\Parameters\\FirewallPolicy\\FirewallRules';
const PROTOCOLS = { 6: 'TCP', 17: 'UDP' };

/** `text` is what `reg query` says, and `files` the programs of the app that is open. */
export function readRules(text, files) {
  const here = new Set(files.map((f) => win32.normalize(f).toLowerCase()));
  const found = new Map();
  for (const line of text.split(/\r?\n/)) {
    const at = line.indexOf('|');
    if (at < 0) continue;
    const parts = line.slice(at + 1).split('|').map((p) => p.split('='));
    const get = (name) => parts.filter(([k]) => k === name).map(([, v]) => v);
    const [file = ''] = get('App');
    if (!/\\ghostseat(-engine)?\.exe$/i.test(file) || get('Dir')[0] !== 'In') continue;
    const what = [
      win32.basename(file).toLowerCase(), get('Action')[0]?.toLowerCase(), PROTOCOLS[get('Protocol')[0]] ?? 'any protocol',
      get('Profile').join('+').toLowerCase() || 'every network',
      get('Active')[0] === 'TRUE' ? '' : '(off)', here.has(win32.normalize(file).toLowerCase()) ? '' : '(another folder)',
    ].filter(Boolean).join(' ');
    found.set(what, (found.get(what) ?? 0) + 1);
  }
  return [...found].map(([what, n]) => (n > 1 ? `${what} x${n}` : what)).join('; ') || 'no rule for this app';
}

/** Only on Windows. */
export function firewallRules(files) {
  return new Promise((resolve) => {
    execFile('reg', ['query', KEY], { timeout: 5000, windowsHide: true, maxBuffer: 1 << 24 }, (error, text) => resolve(error ? 'it could not be read' : readRules(text, files)));
  });
}
