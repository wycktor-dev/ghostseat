// What the log says about the rules of the Windows firewall.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { firewallRules, readRules } from '../app/firewall.mjs';

const HERE = 'C:\\Users\\ana\\AppData\\Local\\Programs\\ghostseat\\resources\\engine\\ghostseat-engine.exe';
const rule = (action, protocol, profile, file, active = 'TRUE') => `    UDP Query User{1}${file}    REG_SZ    v2.33|Action=${action}|Active=${active}|Dir=In|Protocol=${protocol}|${profile}App=${file}|Name=ghostseat-engine.exe|Desc=ghostseat-engine.exe|Defer=User|`;

test('the rules of the app, without the folder of the person', () => {
  const text = [
    '', 'HKEY_LOCAL_MACHINE\\SYSTEM\\...',
    rule('Allow', 17, 'Profile=Private|', HERE.toLowerCase()),
    rule('Allow', 17, 'Profile=Private|', HERE),
    rule('Block', 6, 'Profile=Public|', HERE),
    rule('Allow', 17, '', 'D:\\old\\Ghostseat.exe', 'FALSE'),
    rule('Allow', 17, 'Profile=Private|', 'C:\\games\\other.exe'),
  ].join('\r\n');
  const out = readRules(text, [HERE]);
  assert.equal(out, 'ghostseat-engine.exe allow UDP private x2; ghostseat-engine.exe block TCP public; ghostseat.exe allow UDP every network (off) (another folder)');
  assert.ok(!/ana/i.test(out));
});

test('without a rule, it says so', () => assert.equal(readRules('', [HERE]), 'no rule for this app'));

test('on Windows it can be read without being an administrator', { skip: process.platform !== 'win32' }, async () => {
  assert.notEqual(await firewallRules([HERE]), 'it could not be read');
});
