// ACP agents on this machine (acpagents.ts): where an agent's CLI is, how it starts (as the person on a shared server,
// through the run-as wrapper's mode acp-<id>; else as this user), and the status probe: one short session that tells
// whether the agent is signed in and which models and options it offers. What a probe or a turn learns about an
// agent's options per model is kept per person in <data>/acp-options/<person>.json (`learned`), so the model picker shows them before a
// task of that model ran (T3 Code's learnedModelOptions, MIT).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DATA_DIR } from './store.ts';
import { cleanEnv } from './env.ts';
import { STATUS_OUT_CAP, capOutput } from './capout.ts';
import { isServer } from './mode.ts';
import { getPerson, isMultiplayer } from './people.ts';
import { engineRelay, runAs, type RunAsChild } from './runas.ts';
import { Acp, rejectPermission, type AcpChild } from './antigravity.ts';
import { ACP_SIGNED_OUT, agentEnv, learn, readPlan, wrapperMode, type AcpAgentSpec, type AcpPlan, type AcpSession, type Learned } from './acpagents.ts';
import type { OptionDescriptor } from '../web/modeloptions.ts';
import { acpAuthMethods, type AcpAuthMethod } from './loginmethods.ts';

// Fails closed: wherever several people share the machine, only the wrapper starts an agent (like agy and acpFlavor).
const perPerson = () => isMultiplayer();

const WIN_BIN_EXTS = ['.exe', '.cmd', '.bat', '.com'] as const;

// Resolve a single binary candidate. On Windows, CreateProcess cannot launch
// extensionless files (e.g. POSIX hardlinks or npm's extensionless shims), so
// probe runnable extensions in preference order and skip extensionless matches.
export function resolveBinCandidate(
  candidate: string,
  platform: NodeJS.Platform = process.platform,
  exists: (p: string) => boolean = fs.existsSync,
): string | null {
  if (platform !== 'win32') return exists(candidate) ? candidate : null;
  const ext = path.win32.extname(candidate).toLowerCase();
  if ((WIN_BIN_EXTS as readonly string[]).includes(ext)) return exists(candidate) ? candidate : null;
  for (const e of WIN_BIN_EXTS) {
    const withExt = candidate + e;
    if (exists(withExt)) return withExt;
  }
  return null;
}

// Split PATH using the target platform's delimiter so Windows drive colons
// (C:\...) are preserved; strip optional quotes around Windows PATH entries.
export function splitPathEnv(
  pathEnv: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (!pathEnv) return [];
  if (platform !== 'win32') return pathEnv.split(':').filter(Boolean);
  return pathEnv.split(';').map((d) => d.trim().replace(/^"|"$/g, '')).filter(Boolean);
}

// Quote a single token for `cmd.exe /d /s /c` with windowsVerbatimArguments.
// Uses `""` instead of `\"` so cmd.exe's quote state stays balanced around
// metacharacters (&|<>()^) while MSVCRT CommandLineToArgvW still decodes a
// literal quote, and breaks out of quotes for `%` to block Phase-1 env expansion.
export function quoteCmdArg(arg: string): string {
  if (/[\r\n\0]/.test(arg)) throw new Error('cmd.exe argument cannot contain NUL or newline characters');
  if (arg.length === 0) return '""';
  if (/^[A-Za-z0-9_./:\\-]+$/.test(arg)) return arg;
  const escaped = arg.replace(/(\\*)"/g, '$1$1""').replace(/(\\+)$/, '$1$1');
  return `"${escaped}"`.replace(/%/g, '"^%"');
}

// Route Windows .cmd/.bat shims through cmd.exe /d /s /c with verbatim args;
// leave .exe/.com and all non-Windows spawns untouched.
export function resolveSpawnCommand(
  bin: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(bin)) return { command: bin, args };
  const comspec = env.ComSpec || env.COMSPEC || 'cmd.exe';
  const cmdLine = [bin, ...args].map(quoteCmdArg).join(' ');
  // `/d` disables registry AutoRun (prevents stdout pollution on ACP stdio);
  // `/s` strips exactly the outermost quote pair around cmdLine.
  return { command: comspec, args: ['/d', '/s', '/c', `"${cmdLine}"`], windowsVerbatimArguments: true };
}

/** The agent's CLI here: on a shared server the pinned one (the wrapper runs only that); else a person's own install
 *  first (~/.local/bin, the agent's own folders in the home (`homeBins`), Homebrew, the PATH), then the pinned one. TASKDESK_ACP_<ID>_BIN points a test at a stand-in. */
export function acpBin(
  spec: AcpAgentSpec,
  platform: NodeJS.Platform = process.platform,
  exists: (p: string) => boolean = fs.existsSync,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const override = env[`TASKDESK_ACP_${spec.id.toUpperCase().replace(/-/g, '_')}_BIN`];
  if (override) return resolveBinCandidate(override, platform, exists);
  if (perPerson()) return resolveBinCandidate(spec.system, platform, exists);
  const p = platform === 'win32' ? path.win32 : path;
  const home = os.homedir();
  const dirs = [
    p.join(home, '.local', 'bin'),
    ...(spec.homeBins ?? []).map((d) => p.join(home, d)),
    ...(platform === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/local/bin']),
    ...splitPathEnv(env.PATH ?? env.Path, platform),
  ];
  for (const d of dirs) {
    const found = resolveBinCandidate(p.join(d, spec.bin), platform, exists);
    if (found) return found;
  }
  return resolveBinCandidate(spec.system, platform, exists);
}

/** The person's home, where a shared server's agent starts when no folder is given. */
const homeOf = (linuxUser: string) => path.join(process.env.TASKDESK_PEOPLE_HOME ?? '/home', linuxUser);

export type AcpProcess = AcpChild & { exitCode: number | null; signalCode: NodeJS.Signals | null; kill: (s?: NodeJS.Signals) => boolean };

/**
 * Starts the agent's ACP server: as `person` through the wrapper (shared server; the wrapper sets its env and starts
 * its pinned file), else as this user with the service's keys left out. `args` default to the spec's.
 */
export function acpSpawn(spec: AcpAgentSpec, person: string | null | undefined, o: { cwd?: string; unit?: string; args?: string[]; env?: Record<string, string>; zone?: Record<string, string>; relay?: boolean } = {}): AcpProcess {
  const args = o.args ?? spec.args;
  if (perPerson()) {
    const who = person ? getPerson(person) : undefined;
    if (!who) throw new Error('No person to run as.');
    // A turn under the relay (runner.ts acpFlavor): the agent outlives a restart of the service.
    if (o.relay && o.unit) return engineRelay(who, wrapperMode(spec.id), args, { cwd: o.cwd ?? homeOf(who.linuxUser), unit: o.unit, env: o.zone, ...(o.env ? { secrets: o.env } : {}) }) as unknown as AcpProcess;
    // `o.env`: the person's own key for this agent (providers.ts agentKeyEnv), a secret on stdin, never argv.
    return runAs(who, wrapperMode(spec.id), args, { cwd: o.cwd ?? homeOf(who.linuxUser), env: o.zone, ...(o.unit ? { unit: o.unit } : {}), ...(o.env ? { secrets: o.env } : {}) }) as RunAsChild;
  }
  const bin = acpBin(spec);
  if (!bin) throw new Error(notInstalled(spec));
  const base = Object.fromEntries(Object.entries(cleanEnv()).filter(([k]) => !/^ANTHROPIC_|^OPENROUTER_|^CLAUDE_CODE_OAUTH|^OPENAI_/.test(k))) as Record<string, string>;
  // `o.env`: the provider's own API key (KIRO_API_KEY, …; providers.ts agentKeyEnv).
  // `o.zone`: the person's TZ for an agent turn (runner.ts sessionZoneEnv, #2864).
  const env = { ...base, ...agentEnv(spec, base.PATH ?? ''), ...(o.zone ?? {}), ...(o.env ?? {}) };
  const { command, args: spawnArgs, windowsVerbatimArguments } = resolveSpawnCommand(bin, args, env);
  return spawn(command, spawnArgs, {
    cwd: o.cwd ?? os.homedir(),
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
    ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
}

export const notInstalled = (spec: AcpAgentSpec) =>
  perPerson() ? `${spec.label} is not installed on this server (sudo /opt/taskdesk-deploy/scripts/install-acp-agent.sh ${spec.id})` : `${spec.label} is not installed on this computer (install its CLI, \`${spec.bin}\`)`;

/** The sign-in command for the person's terminal. */
export function acpLoginCommand(spec: AcpAgentSpec): string | undefined {
  const bin = perPerson() ? spec.system : acpBin(spec);
  if (!bin) return undefined;
  const q = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  const env = Object.entries(spec.env ?? {}).map(([k, v]) => `${k}=${q(v)} `).join('');
  return `${env}${q(bin)}${spec.login.map((a) => ` ${q(a)}`).join('')}`;
}

// ---- Learned options ----

// Per person (<data>/acp-options/<person>.json; one computer: _local.json): an agent's models and labels are what that
// person's sign-in offers (their plan, their own provider setup in goose or OpenCode), so nobody's picker shows another
// person's. The caller's file is what their picker shows.
const LEARNED_DIR = path.join(DATA_DIR, 'acp-options');
const fileKey = (person: string | null | undefined) => (isMultiplayer() && person && /^[A-Za-z0-9._-]{1,64}$/.test(person) && !person.startsWith('.') ? person : '_local');
const learned = new Map<string, Learned>();
function load(person: string | null | undefined): Learned {
  const k = fileKey(person);
  const hit = learned.get(k);
  if (hit) return hit;
  let l: Learned = {};
  try {
    const j = JSON.parse(fs.readFileSync(path.join(LEARNED_DIR, `${k}.json`), 'utf8'));
    if (j && typeof j === 'object' && !Array.isArray(j)) l = j as Learned;
  } catch {
    // none yet
  }
  learned.set(k, l);
  return l;
}
/** What `person` knows of every agent (their picker's models and options). */
export const learnedAll = (person: string | null | undefined): Learned => load(person);
/** Keeps what one session of `agent` reported for `model` ('' = its default), in the person's own file. */
export function remember(spec: AcpAgentSpec, s: AcpSession, model: string, person: string | null | undefined, fresh = false) {
  const k = fileKey(person);
  const next = learn(load(person), spec.id, s, model, spec, fresh);
  learned.set(k, next);
  try {
    fs.mkdirSync(LEARNED_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(LEARNED_DIR, `${k}.json`), JSON.stringify(next), { mode: 0o600 });
  } catch {
    // only a cache
  }
}
export const learnedModels = (agent: string, person: string | null | undefined): { id: string; label: string }[] => load(person)[agent]?.models ?? [];

/** A short command of the agent's CLI as the person (its sign-in check): exit 0 and the output, and how it ended
 *  (the code, the signal, the output cap, the timeout), so a caller can tell a check that answered from one that never ran. */
export function acpRun(spec: AcpAgentSpec, person: string | null | undefined, args: string[], timeout = 15_000, env?: Record<string, string>): Promise<{ ok: boolean; out: string; code?: number | null; signal?: NodeJS.Signals | null; over?: boolean; timedOut?: boolean }> {
  return new Promise((resolve) => {
    let child: AcpProcess;
    try {
      child = acpSpawn(spec, person, { args, ...(env ? { env } : {}) });
    } catch (e) {
      return resolve({ ok: false, out: (e as Error).message });
    }
    child.stdin?.end();
    const out = capOutput(child, [child.stdout, child.stderr], STATUS_OUT_CAP);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeout);
    child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      resolve({ ok: code === 0 && !out.over, out: out.text.trim().slice(0, 2000), code, signal, over: out.over, timedOut });
    });
    child.on('error', (e: Error) => {
      clearTimeout(timer);
      resolve({ ok: false, out: e.message });
    });
  });
}

// ---- Status probe ----

export type ProbeResult = { ok: boolean; signedOut?: boolean; error?: string; models: { id: string; label: string }[]; /** The sign-in's plan and usage (spec `plan`) */ plan?: AcpPlan };
const probes = new Map<string, { at: number; r: ProbeResult }>();
/** Probes on their way, by the same key: a check that comes in meanwhile waits for it instead of starting the agent again. */
const probing = new Map<string, Promise<ProbeResult>>();
/** Incremented by forgetProbe() so in-flight probes started earlier cannot populate the cache after finishing. */
const probeEpochs = new Map<string, number>();
/** The sign-in methods each agent named in its last `initialize` (loginmethods.ts), for the wizard's Sign in step. */
const auths = new Map<string, AcpAuthMethod[]>();
/** Per agent and person: one person's probe never decides the commands another person's wizard offers. */
export const authMethodsOf = (agent: string, person: string | null | undefined): AcpAuthMethod[] => auths.get(`${agent}\0${person ?? ''}`) ?? [];
/** The probe cache's key: agent, person, and the names of the env it ran with (a key changes the answer). */
export const probeKey = (agent: string, person: string | null | undefined, env?: Record<string, string>) => `${agent}\0${person ?? ''}\0${env ? Object.keys(env).sort().join(',') : ''}`;
/** Whether a cache key belongs to this agent (and person, when given). Pure, tested. */
export const probeKeyOf = (k: string, agent: string, person?: string | null) => k.startsWith(person === undefined ? `${agent}\0` : `${agent}\0${person ?? ''}\0`);

/**
 * One short session as the person: initialize, session/new in their home, close. Signed in and models when it works;
 * what the agent said when not. Kept 10 minutes per agent and person (a status check runs often).
 */
export async function probe(spec: AcpAgentSpec, person: string | null | undefined, timeout = 45_000, env?: Record<string, string>): Promise<ProbeResult> {
  // With the provider's key (`env`) the answer differs: its own cache entry.
  const key = probeKey(spec.id, person, env);
  const hit = probes.get(key);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.r;
  // The web asks for the providers and the setup at once (and another device may too): one agent for all of them.
  const running = probing.get(key);
  if (running) return running;
  const epoch = probeEpochs.get(key) ?? 0;
  const run = probeNow(spec, person, key, timeout, env, epoch).finally(() => {
    if (probing.get(key) === run) probing.delete(key);
  });
  probing.set(key, run);
  return run;
}

async function probeNow(spec: AcpAgentSpec, person: string | null | undefined, key: string, timeout: number, env: Record<string, string> | undefined, epoch: number): Promise<ProbeResult> {
  const isFresh = () => (probeEpochs.get(key) ?? 0) === epoch;
  // An agent with a sign-in check of its own: no session without a sign-in (Kiro would open a browser login).
  if (spec.status && !env) {
    const st = await acpRun(spec, person, spec.status);
    if (!st.ok) {
      // Only a check that ends by itself with an error code means signed out. One that cannot start, is killed,
      // times out or prints past the cap is an error with its own words, not "Not signed in".
      const signedOut = typeof st.code === 'number' && st.code !== 0 && !st.signal && !st.over && !st.timedOut;
      const said = st.out.split('\n')[0]?.slice(0, 200);
      const error = said || (st.timedOut ? 'the sign-in check timed out' : st.signal ? `the sign-in check was killed (${st.signal})` : 'the sign-in check did not answer');
      const r = { ok: false, signedOut, error, models: learnedModels(spec.id, person) };
      if (isFresh()) probes.set(key, { at: Date.now(), r });
      return r;
    }
  }
  let child: AcpProcess;
  try {
    child = acpSpawn(spec, person, env ? { env } : {});
  } catch (e) {
    return { ok: false, error: (e as Error).message, models: [] };
  }
  const acp = new Acp(child, () => {}, (method, params) => (method === 'session/request_permission' ? rejectPermission(params) : null), spec.label);
  const timer = setTimeout(() => child.kill('SIGTERM'), timeout);
  let r: ProbeResult;
  try {
    const init = await acp.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    if (isFresh()) auths.set(`${spec.id}\0${person ?? ''}`, acpAuthMethods(init));
    const cwd = perPerson() && person ? homeOf(getPerson(person)?.linuxUser ?? '') : os.homedir();
    const s = await acp.request<AcpSession>('session/new', { cwd, mcpServers: [] });
    if (isFresh()) remember(spec, s, '', person, true);
    if (s.sessionId) await Promise.race([acp.request('session/close', { sessionId: s.sessionId }).catch(() => null), new Promise((res) => setTimeout(res, 2000))]);
    // The plan and its usage (Grok: `_x.ai/billing`); an API key has none, and a missing answer only leaves it out.
    const plan = spec.plan && !env ? readPlan(spec.plan.format, await Promise.race([acp.request(spec.plan.method, {}).catch(() => null), new Promise((res) => setTimeout(() => res(null), 8000))])) : null;
    r = { ok: true, models: learnedModels(spec.id, person), ...(plan ? { plan } : {}) };
  } catch (e) {
    const text = `${(e as Error).message} ${acp.stderr.slice(-300)}`;
    r = { ok: false, signedOut: ACP_SIGNED_OUT.test(text), error: (e as Error).message.slice(0, 200), models: learnedModels(spec.id, person) };
  } finally {
    clearTimeout(timer);
    child.stdin?.end();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  }
  if (isFresh()) probes.set(key, { at: Date.now(), r });
  return r;
}
/** Agents a person opened (signed in, added, asked to check) since the start: kept apart from `learned`, which also
 *  counts (a probe or a turn of theirs worked before). */
const opened = new Set<string>();
/** The person signed in to the agent, added it or asked to check it: their status checks probe it from now on. */
export function openAgent(agent: string, person: string | null | undefined) {
  opened.add(`${agent}\0${person ?? ''}`);
  forgetProbe(agent, person);
}
/**
 * Whether a status check may start the agent as this person: on a shared server only for people who use it (opened it,
 * or a probe or a turn of theirs worked before, or one ran since the start), not for everyone who lists the providers.
 * One computer: always (the one person added it).
 */
export function mayProbe(spec: AcpAgentSpec, person: string | null | undefined): boolean {
  if (!perPerson()) return true;
  return opened.has(`${spec.id}\0${person ?? ''}`) || [...probes.keys()].some((k) => probeKeyOf(k, spec.id, person)) || !!load(person)[spec.id];
}
/** A sign-in or a finished turn: the next status check probes again (only for `person` when given). */
export const forgetProbe = (agent: string, person?: string | null) => {
  for (const k of [...probes.keys()]) if (probeKeyOf(k, agent, person)) probes.delete(k);
  // A probe still on its way started before the sign-in: the next check starts a fresh one.
  for (const k of [...probing.keys()]) {
    if (probeKeyOf(k, agent, person)) {
      probeEpochs.set(k, (probeEpochs.get(k) ?? 0) + 1);
      probing.delete(k);
    }
  }
};
