// ACP agents with several people on the machine: every start goes through the run-as wrapper (also when the mode says
// computer, fail closed), each person's learned models and options stay in their own file, and a status check starts
// an agent as a person only once they use it (acpprobe.ts).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-acpprobe-'));
const data = path.join(dir, 'data');
const homes = path.join(dir, 'home');
fs.mkdirSync(data, { recursive: true });
for (const u of ['td-sam', 'td-kim']) fs.mkdirSync(path.join(homes, u), { recursive: true });
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_PEOPLE_HOME = homes;
delete process.env.TASKDESK_MODE;
// sudo runs the command; the fake wrapper prints what it was asked to run.
fs.writeFileSync(path.join(dir, 'sudo'), '#!/bin/bash\n[ "$1" = -n ] || exit 1\nshift\nexec "$@"\n', { mode: 0o755 });
fs.writeFileSync(path.join(dir, 'taskdesk-as'), '#!/bin/bash\necho "wrapper $*"\n', { mode: 0o755 });
process.env.TASKDESK_RUNAS_SUDO = path.join(dir, 'sudo');
process.env.TASKDESK_RUNAS_WRAPPER = path.join(dir, 'taskdesk-as');
const person = (id: string) => ({ id, name: id, logins: [`${id}@example.com`], linuxUser: `td-${id}`, admin: false, git: { name: id, email: `${id}@example.com` }, gateway: { port: 1 }, accountOrder: [], allowAgentWake: 'notify' });
fs.writeFileSync(path.join(data, 'people.json'), JSON.stringify({ people: [person('sam'), person('kim')] }));

const { acpRun, learnedAll, mayProbe, openAgent, remember, resolveBinCandidate, splitPathEnv, quoteCmdArg, resolveSpawnCommand } = await import('./acpprobe.ts');
const { agentSpec } = await import('./acpagents.ts');
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const spec = agentSpec('opencode')!;
const session = { configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'big', options: [{ value: 'big', name: 'Sam plan model' }] }] };

test('several people: the agent starts only through the wrapper, in its own mode, as the person', async () => {
  const r = await acpRun(spec, 'sam', ['--version']);
  assert.match(r.out, /^wrapper /);
  assert.match(r.out, /\bacp-opencode\b/);
  assert.match(r.out, /\btd-sam\b/);
  // Nobody to run as: refused, never started as the service's user.
  const none = await acpRun(spec, null, ['--version']);
  assert.equal(none.ok, false);
});

test('learned models and options are per person: Kim never sees what Sam\'s sign-in offers', () => {
  remember(spec, session, '', 'sam');
  assert.deepEqual(learnedAll('sam').opencode.models, [{ id: 'big', label: 'Sam plan model' }]);
  assert.equal(learnedAll('kim').opencode, undefined);
  assert.ok(fs.existsSync(path.join(data, 'acp-options', 'sam.json')));
  assert.ok(!fs.existsSync(path.join(data, 'acp-options', 'kim.json')));
  assert.equal(fs.statSync(path.join(data, 'acp-options', 'sam.json')).mode & 0o077, 0);
  // A name that is no plain id never becomes a path.
  remember(spec, session, '', '../x');
  assert.ok(!fs.existsSync(path.join(data, 'x.json')));
});

test('a status check starts the agent only for people who use it', () => {
  // Sam ran it before (learned); Kim never: no process as Kim until Kim signs in or adds it.
  assert.equal(mayProbe(spec, 'sam'), true);
  assert.equal(mayProbe(spec, 'kim'), false);
  openAgent('opencode', 'kim');
  assert.equal(mayProbe(spec, 'kim'), true);
  assert.equal(mayProbe(agentSpec('gemini')!, 'kim'), false);
});

// Windows ACP start (#3273): extension probing, PATH delimiter, .cmd/.bat shim routing. Pure helpers, platform injected.
const mockExists = (files: string[]) => {
  const set = new Set(files);
  return (p: string) => set.has(p);
};

test('resolveBinCandidate prefers .exe over .cmd, .bat, .com on win32', () => {
  const base = 'C:\\Users\\me\\.local\\bin\\opencode';
  const exists = mockExists([base, `${base}.com`, `${base}.bat`, `${base}.cmd`, `${base}.exe`]);
  assert.equal(resolveBinCandidate(base, 'win32', exists), `${base}.exe`);
  const noExe = mockExists([base, `${base}.bat`, `${base}.cmd`]);
  assert.equal(resolveBinCandidate(base, 'win32', noExe), `${base}.cmd`);
  const onlyBat = mockExists([`${base}.bat`, `${base}.com`]);
  assert.equal(resolveBinCandidate(base, 'win32', onlyBat), `${base}.bat`);
  const onlyCom = mockExists([`${base}.com`]);
  assert.equal(resolveBinCandidate(base, 'win32', onlyCom), `${base}.com`);
});

test('resolveBinCandidate skips extensionless files on win32 but keeps them on posix', () => {
  const winBase = 'C:\\Users\\me\\.local\\bin\\opencode';
  assert.equal(resolveBinCandidate(winBase, 'win32', mockExists([winBase])), null);
  const posixBase = '/home/me/.local/bin/opencode';
  assert.equal(resolveBinCandidate(posixBase, 'linux', mockExists([posixBase])), posixBase);
  assert.equal(resolveBinCandidate(posixBase, 'darwin', mockExists([`${posixBase}.exe`])), null);
});

test('resolveBinCandidate handles already-extensioned and dotted names on win32', () => {
  const explicit = 'C:\\tools\\opencode.CMD';
  assert.equal(resolveBinCandidate(explicit, 'win32', mockExists([explicit])), explicit);
  assert.equal(resolveBinCandidate(explicit, 'win32', mockExists([`${explicit}.exe`])), null);
  const dotted = 'C:\\tools\\python3.11';
  assert.equal(resolveBinCandidate(dotted, 'win32', mockExists([`${dotted}.exe`])), `${dotted}.exe`);
});

test('splitPathEnv uses platform delimiter and strips Windows quotes', () => {
  const winPath = 'C:\\Windows\\System32;"C:\\Program Files\\nodejs";C:\\Users\\me\\AppData\\Roaming\\npm;;';
  assert.deepEqual(splitPathEnv(winPath, 'win32'), [
    'C:\\Windows\\System32',
    'C:\\Program Files\\nodejs',
    'C:\\Users\\me\\AppData\\Roaming\\npm',
  ]);
  assert.deepEqual(splitPathEnv('/usr/bin:/usr/local/bin::/opt/bin', 'linux'), [
    '/usr/bin',
    '/usr/local/bin',
    '/opt/bin',
  ]);
});

test('resolveSpawnCommand leaves non-Windows and non-shim Windows binaries untouched', () => {
  assert.deepEqual(
    resolveSpawnCommand('/usr/bin/opencode.cmd', ['acp'], {}, 'linux'),
    { command: '/usr/bin/opencode.cmd', args: ['acp'] },
  );
  assert.deepEqual(
    resolveSpawnCommand('C:\\tools\\opencode.exe', ['acp', '--dir', 'C:\\my dir'], {}, 'win32'),
    { command: 'C:\\tools\\opencode.exe', args: ['acp', '--dir', 'C:\\my dir'] },
  );
});

test('resolveSpawnCommand routes .cmd/.bat shims through cmd.exe with safe quoting', () => {
  const res = resolveSpawnCommand(
    'C:\\Program Files\\npm\\opencode.cmd',
    ['acp', '--cwd', 'C:\\my projects\\foo\\', 'a"&b', '%PATH%', ''],
    { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    'win32',
  );
  assert.equal(res.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(res.windowsVerbatimArguments, true);
  assert.deepEqual(res.args, [
    '/d',
    '/s',
    '/c',
    '""C:\\Program Files\\npm\\opencode.cmd" acp --cwd "C:\\my projects\\foo\\\\" "a""&b" ""^%"PATH"^%"" """',
  ]);
  const batFallback = resolveSpawnCommand('C:\\tools\\agent.BAT', ['run'], {}, 'win32');
  assert.equal(batFallback.command, 'cmd.exe');
  assert.deepEqual(batFallback.args, ['/d', '/s', '/c', '"C:\\tools\\agent.BAT run"']);
});

test('quoteCmdArg rejects NUL and newline characters', () => {
  assert.throws(() => quoteCmdArg('ok\necho pwned'), /newline/);
  assert.throws(() => quoteCmdArg('ok\recho pwned'), /newline/);
  assert.throws(() => quoteCmdArg('ok\0bad'), /NUL/);
});

