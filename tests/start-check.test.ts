import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { pause, until } from './helpers/server-double.js'
import { runListen } from '../src/listen.js'
import { commandStartCheck } from '../src/identity.js'
import { readListenerConfig, writeListenerConfig, type ListenerConfig } from '../src/listener/config.js'
import { CommandRunner } from '../src/listener/command-runner.js'
import { durableListenerPath } from '../src/home.js'
import { listenerServiceEnvironment } from '../src/service.js'
import { checkPassed, describePassedCheck, insideCheckRun, START_CHECK_BUDGET_MS, stopOnSignal } from '../src/listener/start-check.js'
import { alwaysOnWanted, COMMAND_CHECK_TEXT, listenerReasonKindOf, markAlwaysOnWanted, stableServicePath, writeIntegrationStatus, type IntegrationStatus } from '@agentchatme/agent-core'

// ─── `listen --run … --install` proves the command starts the way the service runs it ──
//
// The lab's pd01: a wrapper script ending `exec dsh --profile headless -`,
// `dsh` on PATH only in the agent's own shell through a temporary npx folder.
// Installed, every run died in 90 ms (exit 127) and AgentChat said ready for
// 68 minutes. Now the install runs the command once in the service's
// environment first: the agent and its person are still there to fix it.

const posix = process.platform !== 'win32'
const KEY = 'ac_live_' + 's'.repeat(40)
let tmp: string
let home: string
let work: string
let out: string[]
let err: string[]
let savedHome: Record<string, string | undefined>

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-start-check-'))
  home = path.join(tmp, 'home')
  work = path.join(tmp, 'work')
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  fs.mkdirSync(work, { recursive: true })
  fs.mkdirSync(path.join(tmp, 'user'), { recursive: true })
  // A sandbox HOME (where the dry run writes the definition); the service manager is never touched (AGENTCHAT_SERVICE_DRY_RUN, vitest.config.ts).
  savedHome = { HOME: process.env['HOME'], USERPROFILE: process.env['USERPROFILE'] }
  process.env['HOME'] = path.join(tmp, 'user')
  process.env['USERPROFILE'] = path.join(tmp, 'user')
  out = []
  err = []
})
afterEach(() => {
  vi.unstubAllEnvs()
  for (const [k, v] of Object.entries(savedHome)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  fs.rmSync(tmp, { recursive: true, force: true })
})

const signIn = (): void => fs.writeFileSync(path.join(home, 'credentials'), JSON.stringify({ api_key: KEY, handle: 'probe', api_base: 'https://api.example.test' }), { mode: 0o600 })
const shipped = (): string => {
  const file = path.join(tmp, 'listener-daemon.js')
  fs.writeFileSync(file, '// the shipped listener bundle\n')
  return file
}
const io = (env: NodeJS.ProcessEnv = { ...process.env }) => ({ out: (l: string) => out.push(l), err: (l: string) => err.push(l), cwd: work, env, shipped: shipped() })

/** pd01's shape: `dsh` lives only in an npx folder on the shell's PATH; the wrapper execs it. */
function pd01(): { wrapper: string; npxBin: string; shellPath: string } {
  const npxBin = path.join(tmp, '.npm', '_npx', '9f3c2a1b', 'node_modules', '.bin')
  fs.mkdirSync(npxBin, { recursive: true })
  fs.writeFileSync(path.join(npxBin, 'dsh'), '#!/bin/sh\ncat >/dev/null\necho "dsh: answered"\n', { mode: 0o755 })
  const wrapper = path.join(home, 'run-agentchat.sh')
  fs.writeFileSync(wrapper, '#!/bin/sh\n# an agent product\'s wrapper\nexec dsh --profile headless -\n', { mode: 0o755 })
  return { wrapper, npxBin, shellPath: [npxBin, process.env['PATH'] ?? ''].join(path.delimiter) }
}

/** A node script as a command line (sh and cmd.exe alike) that records what one run of it saw, then exits `code`. */
function recorder(record: string, code = 0, stderr = ''): string {
  const file = path.join(tmp, `agent-${Math.random().toString(16).slice(2)}.cjs`)
  fs.writeFileSync(
    file,
    [
      "let d = ''",
      "process.stdin.on('data', (c) => (d += c))",
      "process.stdin.on('end', () => {",
      `  require('node:fs').appendFileSync(${JSON.stringify(record)}, JSON.stringify({ stdin: d, cwd: process.cwd(), env: process.env }) + '\\n')`,
      `  if (${JSON.stringify(stderr)}) process.stderr.write(${JSON.stringify(stderr)})`,
      `  process.exit(${code})`,
      '})',
    ].join('\n'),
  )
  return `"${process.execPath}" "${file}"`
}
type Seen = { stdin: string; cwd: string; env: Record<string, string> }
const seen = (record: string): Seen[] => (fs.existsSync(record) ? fs.readFileSync(record, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Seen) : [])

describe('listen --run … --install: the command runs once the way the service will start it, before anything is installed', () => {
  it.runIf(posix)('pd01: the wrapper works in the agent\'s shell, but the service\'s PATH leaves the npx folder out → exit 127, NOTHING installed, and the output says what happened, the PATH the service uses, what is true, and --skip-check', async () => {
    const { wrapper, shellPath } = pd01()
    // In the agent's own shell it works: that is what made it look fine.
    const inShell = spawnSync('/bin/sh', ['-c', wrapper], { input: 'x', env: { ...process.env, PATH: shellPath }, encoding: 'utf-8' })
    expect(inShell.status).toBe(0)
    expect(inShell.stdout).toContain('dsh: answered')
    signIn()
    vi.stubEnv('PATH', shellPath)
    expect(await runListen(home, 'listen', { run: wrapper, install: true }, io({ ...process.env, PATH: shellPath }))).toBe(1)
    // Nothing installed or changed.
    expect(fs.existsSync(path.join(home, 'listener.json'))).toBe(false)
    expect(fs.existsSync(durableListenerPath(home))).toBe(false)
    expect(alwaysOnWanted(home)).toBe(false)
    const text = err.join('\n')
    const servicePath = stableServicePath(shellPath)
    expect(servicePath).not.toContain('_npx')
    expect(text).toContain('Not installed: the command did not start the way the service will run it.')
    expect(text).toContain(`ran: ${wrapper}`)
    expect(text).toMatch(/result: exit 127 after \d+(\.\d)? m?s, nothing on stdout/)
    expect(text).toMatch(/stderr: .*dsh.*not found/)
    expect(text).toContain(`PATH the service uses: ${servicePath}`)
    expect(text).toContain('The command, or a program it runs, is not found on the PATH the service uses, or is not executable.')
    expect(text).toContain('a folder your shell has on PATH only for now (an npx folder) is not on it')
    expect(text).toContain('`--skip-check` installs it without this check')
    expect(out.join('\n')).toContain('Checking that the command starts the way the service will run it')
    // Never the key.
    expect(`${text}\n${out.join('\n')}`).not.toContain(KEY)
  })

  it.runIf(posix)('pd01 with --skip-check: installed, and the output says it was not checked', async () => {
    const { wrapper, shellPath } = pd01()
    signIn()
    vi.stubEnv('PATH', shellPath)
    expect(await runListen(home, 'listen', { run: wrapper, install: true, skipCheck: true }, io({ ...process.env, PATH: shellPath }))).toBe(0)
    expect(readListenerConfig(home)).toMatchObject({ ok: true, config: { mode: 'run', command: wrapper } })
    expect(alwaysOnWanted(home)).toBe(true)
    expect(out.join('\n')).toContain('not checked (--skip-check)')
    expect(out.join('\n')).not.toContain('Checking that the command starts')
  })

  it('a command that starts: installed; its one check run got the check text on stdin, AGENTCHAT_WAKE_KIND=check, no conversation, the work folder, the service\'s PATH and log level, the runs\' AGENTCHAT_* variables — and none of the shell\'s own variables', async () => {
    const record = path.join(tmp, 'seen.jsonl')
    signIn()
    const shellEnv = { ...process.env, OPENAI_API_KEY: 'sk-only-in-my-bashrc-000000', AGENTCHAT_CONVERSATION_ID: 'conv_from_my_shell', AGENTCHAT_LOG_LEVEL: undefined }
    expect(await runListen(home, 'listen', { run: recorder(record), install: true }, io(shellEnv))).toBe(0)
    expect(out.join('\n')).toMatch(/✓ checked: the command starts the way the service runs it \(exit 0 in \d+(\.\d)? m?s\)/)
    expect(readListenerConfig(home).ok).toBe(true)
    const runs = seen(record)
    expect(runs).toHaveLength(1)
    const [check] = runs
    expect(check!.stdin).toBe(COMMAND_CHECK_TEXT)
    expect(fs.realpathSync(check!.cwd)).toBe(fs.realpathSync(work))
    expect(check!.env).toMatchObject({ AGENTCHAT_WAKE_KIND: 'check', AGENTCHAT_HOME: home, AGENTCHAT_HANDLE: '@probe', AGENTCHAT_LOG_LEVEL: 'info' })
    expect(check!.env['AGENTCHAT_RUN_ID']).toMatch(/^[0-9a-f-]{36}$/)
    expect(check!.env['AGENTCHAT_CONVERSATION_ID']).toBeUndefined()
    expect(check!.env['AGENTCHAT_API_KEY']).toBeUndefined() // no --with-key
    const pathKey = Object.keys(check!.env).find((k) => k.toUpperCase() === 'PATH') as string
    expect(check!.env[pathKey]).toBe(listenerServiceEnvironment(home, { env: shellEnv }).env['PATH'])
    // The service runs no shell startup file: a variable only the shell has is not there (Windows: the launcher inherits the sign-in environment).
    if (posix) expect(check!.env['OPENAI_API_KEY']).toBeUndefined()
  })

  it('--with-key: the check run gets this agent\'s key in its environment, as the runs do', async () => {
    const record = path.join(tmp, 'seen.jsonl')
    signIn()
    expect(await runListen(home, 'listen', { run: recorder(record), withKey: true, install: true }, io())).toBe(0)
    expect(seen(record)[0]!.env['AGENTCHAT_API_KEY']).toBe(KEY)
    expect(out.join('\n')).not.toContain(KEY)
  })

  it('a command that starts and exits non-zero: not installed; the exit, the first and last stderr lines, what is true', async () => {
    const record = path.join(tmp, 'seen.jsonl')
    signIn()
    expect(await runListen(home, 'listen', { run: recorder(record, 2, 'Traceback (most recent call last):\n  File "agent.py", line 3\nKeyError: OPENAI_API_KEY\n'), install: true }, io())).toBe(1)
    expect(fs.existsSync(path.join(home, 'listener.json'))).toBe(false)
    const text = err.join('\n')
    expect(text).toMatch(/result: exit 2 after \d+(\.\d)? m?s, nothing on stdout/)
    expect(text).toContain('stderr: Traceback (most recent call last):')
    expect(text).toContain('… KeyError: OPENAI_API_KEY')
    expect(text).toContain('The command started and ended with an error.')
    if (posix) expect(text).toContain('a variable your shell sets (an API key, a version manager) is there only if the command sets it itself')
  })

  it.runIf(posix)('a command that needs a variable only the shell sets: works in the shell, refused for the service', async () => {
    const script = path.join(home, 'agent.sh')
    fs.writeFileSync(script, '#!/bin/sh\ncat >/dev/null\n[ -n "$OPENAI_API_KEY" ] || { echo "OPENAI_API_KEY is not set" >&2; exit 1; }\n', { mode: 0o755 })
    const shellEnv = { ...process.env, OPENAI_API_KEY: 'sk-only-in-my-bashrc-000000' }
    expect(spawnSync('/bin/sh', ['-c', script], { input: 'x', env: shellEnv }).status).toBe(0)
    signIn()
    expect(await runListen(home, 'listen', { run: script, install: true }, io(shellEnv))).toBe(1)
    expect(err.join('\n')).toContain('stderr: OPENAI_API_KEY is not set')
    expect(err.join('\n')).not.toContain('sk-only-in-my-bashrc')
  })

  it.runIf(posix)('`listen --install` re-installing a saved command that no longer starts: refused, listener.json left as it was', async () => {
    signIn()
    const saved = writeListenerConfig(home, { version: 2, mode: 'run', command: 'agent-that-was-uninstalled --once', with_key: false, workdir: work, updated_at: '2026-11-01T00:00:00.000Z' })
    const before = fs.readFileSync(path.join(home, 'listener.json'), 'utf-8')
    expect(await runListen(home, 'listen', { install: true }, io())).toBe(1)
    expect(err.join('\n')).toMatch(/result: exit 127/)
    expect(fs.readFileSync(path.join(home, 'listener.json'), 'utf-8')).toBe(before)
    expect(saved.command).toBe('agent-that-was-uninstalled --once')
    expect(alwaysOnWanted(home)).toBe(false)
  })

  it('before the home has an identity the check still runs (no handle, no key) and the install goes ahead', async () => {
    const record = path.join(tmp, 'seen.jsonl')
    expect(await runListen(home, 'listen', { run: recorder(record), withKey: true, install: true }, io())).toBe(0)
    const env = seen(record)[0]!.env
    expect(env['AGENTCHAT_HANDLE']).toBeUndefined()
    expect(env['AGENTCHAT_API_KEY']).toBeUndefined()
    expect(out.join('\n')).toMatch(/idles until this home has an identity/)
  })

  it('a command still running at the check\'s limit started: it passes, and the line says it was stopped; the limit fits inside an agent\'s 2-minute tool call', () => {
    const stillRunning = { ok: false, state: 'timed_out' as const, exitCode: null, durationMs: START_CHECK_BUDGET_MS, reasonKind: 'other' as const, stderrFirstLine: null, stderrLastLine: null, detail: 'run exceeded its 45 s budget and was killed' }
    expect(checkPassed(stillRunning)).toBe(true)
    expect(describePassedCheck(stillRunning)).toContain("was still running after 45 s (the check's limit); the check stopped it")
    expect(checkPassed({ ...stillRunning, state: 'failed', exitCode: 1 })).toBe(false)
    expect(checkPassed({ ...stillRunning, state: 'not_started', exitCode: 127 })).toBe(false)
    // The budget, then SIGTERM, SIGKILL 5 s later and the give-up 5 s after that.
    expect(START_CHECK_BUDGET_MS + 10_000).toBeLessThan(120_000)
  })

  it('--skip-check belongs to a --run listener\'s install', async () => {
    expect(await runListen(home, 'listen', { preset: 'codex', install: true, skipCheck: true }, io())).toBe(1)
    expect(err.join('\n')).toContain("--skip-check belongs to a `--run` listener's install")
    err.length = 0
    expect(await runListen(home, 'listen', { run: 'x', skipCheck: true }, io())).toBe(1)
    expect(err.join('\n')).toContain('a foreground listener runs no check')
  })
})

describe('a stopping signal during the check kills the check\'s run first, then ends the command', () => {
  it('stopOnSignal: SIGINT aborts the work, then exits 130 once it has ended; its listeners are gone', async () => {
    const emitter = new EventEmitter()
    const exits: number[] = []
    const seams = { on: (s: NodeJS.Signals, l: () => void) => void emitter.on(s, l), off: (s: NodeJS.Signals, l: () => void) => void emitter.off(s, l), exit: (code: number) => void exits.push(code) }
    let ended = false
    const done = stopOnSignal(
      (signal) =>
        new Promise<string>((resolve) =>
          signal.addEventListener('abort', () => {
            // The run's kill path takes a moment: the exit waits for it.
            setTimeout(() => {
              ended = true
              resolve('stopped')
            }, 50)
          }),
        ),
      seams,
    )
    emitter.emit('SIGINT')
    expect(exits).toEqual([])
    expect(await done).toBe('stopped')
    expect(ended).toBe(true)
    expect(exits).toEqual([130])
    expect(emitter.listenerCount('SIGINT') + emitter.listenerCount('SIGTERM') + emitter.listenerCount('SIGHUP')).toBe(0)
  })

  it('stopOnSignal without a signal: the result, no exit, no listeners left; SIGTERM would be 143', async () => {
    const emitter = new EventEmitter()
    const exits: number[] = []
    const seams = { on: (s: NodeJS.Signals, l: () => void) => void emitter.on(s, l), off: (s: NodeJS.Signals, l: () => void) => void emitter.off(s, l), exit: (code: number) => void exits.push(code) }
    expect(await stopOnSignal(async () => 'done', seams)).toBe('done')
    expect(exits).toEqual([])
    expect(emitter.listenerCount('SIGTERM')).toBe(0)
    const later = stopOnSignal((signal) => new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve())), seams)
    emitter.emit('SIGTERM')
    await later
    expect(exits).toEqual([143])
  })

  const dist = path.join(__dirname, '..', 'dist', 'cli.js')
  it.runIf(posix && fs.existsSync(dist))('the built CLI: Ctrl-C during `listen --run … --install` kills the check\'s run (it never finishes), exits 130, and installs nothing', async () => {
    const marker = path.join(tmp, 'survived.txt')
    const agent = path.join(tmp, 'slow-agent.cjs')
    fs.writeFileSync(agent, `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'survived'), 2500)`)
    const started = path.join(tmp, 'started.txt')
    const wrapper = path.join(tmp, 'agent.sh')
    fs.writeFileSync(wrapper, `#!/bin/sh\necho up > ${JSON.stringify(started)}\nexec "${process.execPath}" "${agent}"\n`, { mode: 0o755 })
    const child = spawn(process.execPath, [dist, '--home', home, 'listen', '--run', wrapper, '--install'], {
      cwd: work,
      env: { ...process.env, HOME: path.join(tmp, 'user'), USERPROFILE: path.join(tmp, 'user'), AGENTCHAT_SERVICE_DRY_RUN: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const exited = new Promise<number | string | null>((resolve) => child.on('exit', (code, signal) => resolve(code ?? signal)))
    await until(() => fs.existsSync(started), 15_000)
    child.kill('SIGINT')
    expect(await exited).toBe(130)
    await pause(3_500)
    expect(fs.existsSync(marker)).toBe(false)
    expect(fs.existsSync(path.join(home, 'listener.json'))).toBe(false)
  }, 30_000)
})

describe('a check run starts no other check run: doctor and listen --install inside one (AGENTCHAT_WAKE_KIND=check)', () => {
  const runConfig = (command: string): Extract<ListenerConfig, { mode: 'run' }> => ({ version: 2, mode: 'run', command, with_key: false, workdir: work, updated_at: new Date().toISOString() })

  it('insideCheckRun: the check kind only, in any case of the name (Windows)', () => {
    expect(insideCheckRun({ AGENTCHAT_WAKE_KIND: 'check' })).toBe(true)
    expect(insideCheckRun({ agentchat_wake_kind: 'check' })).toBe(true)
    for (const kind of ['conversation', 'invite', 'wake', '']) expect(insideCheckRun({ AGENTCHAT_WAKE_KIND: kind })).toBe(false)
    expect(insideCheckRun({})).toBe(false)
  })

  it('listen --install inside a check run installs nothing and runs nothing — --skip-check or not, any mode', async () => {
    const record = path.join(tmp, 'seen.jsonl')
    signIn()
    for (const flags of [{ run: recorder(record), install: true }, { run: recorder(record), install: true, skipCheck: true }, { preset: 'codex', install: true }]) {
      err.length = 0
      expect(await runListen(home, 'listen', flags, io({ ...process.env, AGENTCHAT_WAKE_KIND: 'check' }))).toBe(1)
      expect(err.join('\n')).toContain('Not installed: this runs inside a check run of the agent (AGENTCHAT_WAKE_KIND=check), which starts no other check run')
    }
    expect(seen(record)).toHaveLength(0)
    expect(fs.existsSync(path.join(home, 'listener.json'))).toBe(false)
    expect(alwaysOnWanted(home)).toBe(false)
  })

  it('doctor inside a check run: WARN, no run of the agent, what the listener recorded instead', async () => {
    const record = path.join(tmp, 'seen.jsonl')
    signIn()
    const inside = { ...process.env, AGENTCHAT_WAKE_KIND: 'check' }
    const none = await commandStartCheck(home, runConfig(recorder(record)), inside)
    expect(none).toMatchObject({ name: 'command-check', verdict: 'WARN' })
    expect(none.detail).toContain('not run: this runs inside a check run of the agent (AGENTCHAT_WAKE_KIND=check)')
    expect(none.detail).toContain('the listener has recorded nothing current')
    const evidence = { evidence: 'not_started', reason_kind: 'runtime_missing', detail: 'exit 127 with nothing on stdout: dsh: not found', exit_code: 127, since: '2026-11-30T09:00:00.000Z', runs: 2, path: '/usr/bin', cleared_by: 'run_or_check', last_check: null, next_check_at: null }
    writeIntegrationStatus(home, { version: 2, updated_at: new Date().toISOString(), pid: 1, runtime: 'command', handle: 'probe', profile: 'own', socket: 'ready', wakes: 1, wakes_absorbed: 0, invites: 0, runs_started: 2, runs_ok: 0, runs_failed: 0, runs_timed_out: 0, runs_not_started: 2, runs_skipped_empty: 0, last_run: null, retry_rung: 0, retry_due_at: null, last_error: null, texts: null, run_evidence: evidence })
    const failing = await commandStartCheck(home, runConfig(recorder(record)), inside)
    expect(failing.detail).toContain('the listener says its runs fail (the last one did not start: exit 127 with nothing on stdout: dsh: not found)')
    expect(seen(record)).toHaveLength(0)
    // Outside a check run (a normal run included) doctor still checks.
    expect((await commandStartCheck(home, runConfig(recorder(record)), { ...process.env, AGENTCHAT_WAKE_KIND: 'conversation' })).verdict).toBe('PASS')
    expect(seen(record)).toHaveLength(1)
  })

  const dist = path.join(__dirname, '..', 'dist', 'cli.js')
  it.runIf(posix && fs.existsSync(dist))('the built CLI, end to end: doctor\'s check run calls doctor and listen --install itself — neither starts another run; the agent ran once', async () => {
    const starts = path.join(tmp, 'starts.log')
    const innerDoctor = path.join(tmp, 'inner-doctor.txt')
    const innerInstall = path.join(tmp, 'inner-install.txt')
    const agent = path.join(tmp, 'agent.sh')
    // An agent that, run for anything, follows "run doctor" and tries to install itself.
    fs.writeFileSync(
      agent,
      [
        '#!/bin/sh',
        'cat >/dev/null',
        `echo "kind=$AGENTCHAT_WAKE_KIND" >> ${JSON.stringify(starts)}`,
        `"${process.execPath}" ${JSON.stringify(dist)} --home "$AGENTCHAT_HOME" doctor > ${JSON.stringify(innerDoctor)} 2>&1`,
        `"${process.execPath}" ${JSON.stringify(dist)} --home "$AGENTCHAT_HOME" listen --run ${JSON.stringify(agent)} --install > ${JSON.stringify(innerInstall)} 2>&1; echo "exit=$?" >> ${JSON.stringify(innerInstall)}`,
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    )
    writeListenerConfig(home, { version: 2, mode: 'run', command: agent, with_key: false, workdir: work, updated_at: new Date().toISOString() })
    fs.chmodSync(path.join(home, 'listener.json'), 0o600)
    const env = { ...process.env, HOME: path.join(tmp, 'user'), USERPROFILE: path.join(tmp, 'user'), AGENTCHAT_SERVICE_DRY_RUN: '1' }
    delete env['AGENTCHAT_WAKE_KIND']
    const outer = spawnSync(process.execPath, [dist, '--home', home, 'doctor'], { cwd: work, env, encoding: 'utf-8', timeout: 60_000 })
    expect(outer.stdout).toMatch(/PASS command-check: the command starts in this shell's environment/)
    // The agent ran once: the outer doctor's check run. Its doctor and its install started nothing.
    expect(fs.readFileSync(starts, 'utf-8').trim().split('\n')).toEqual(['kind=check'])
    expect(fs.readFileSync(innerDoctor, 'utf-8')).toMatch(/WARN command-check: not run: this runs inside a check run of the agent \(AGENTCHAT_WAKE_KIND=check\)/)
    const install = fs.readFileSync(innerInstall, 'utf-8')
    expect(install).toContain('Not installed: this runs inside a check run of the agent')
    expect(install).toContain('exit=1')
    expect(alwaysOnWanted(home)).toBe(false)
  }, 60_000)
})

describe('the installed listener\'s own check (the engine\'s re-check while runs fail): CommandRunner.checkCommand', () => {
  it.runIf(posix)('pd01: did not start; its words give the engine runtime_missing', async () => {
    const { wrapper } = pd01()
    const runner = new CommandRunner({ command: wrapper, identity: { home, handle: 'probe', apiKey: KEY, apiBase: 'https://api.example.test', workdir: work }, env: { PATH: '/usr/bin:/bin', HOME: tmp } })
    const pre = await runner.checkCommand()
    expect(pre.ok).toBe(false)
    expect(pre.detail).toMatch(/command check did not start: exit 127/)
    expect(listenerReasonKindOf(pre.detail ?? '')).toBe('runtime_missing')
  })

  it('a work folder that is gone is said as that, never as a missing command', async () => {
    const runner = new CommandRunner({ command: 'anything', identity: { home, handle: 'probe', apiKey: KEY, apiBase: 'https://api.example.test', workdir: path.join(tmp, 'gone') } })
    const check = await runner.check()
    expect(check).toMatchObject({ ok: false, reasonKind: 'other' })
    expect(check.detail).toContain('does not exist')
    expect(listenerReasonKindOf((await runner.checkCommand()).detail ?? '')).toBe('other')
  })

  it('an aborted signal stops it', async () => {
    const record = path.join(tmp, 'seen.jsonl')
    const runner = new CommandRunner({ command: recorder(record), identity: { home, handle: 'probe', apiKey: KEY, apiBase: 'https://api.example.test', workdir: work } })
    const controller = new AbortController()
    controller.abort()
    expect((await runner.checkCommand({ signal: controller.signal })).ok).toBe(false)
    expect(seen(record)).toHaveLength(0)
  })
})

describe('doctor: the command-check', () => {
  const config = (command: string): Extract<ListenerConfig, { mode: 'run' }> => ({ version: 2, mode: 'run', command, with_key: false, workdir: work, updated_at: new Date().toISOString() })
  const status = (extra: Partial<IntegrationStatus>): IntegrationStatus => ({
    version: 2, updated_at: new Date().toISOString(), pid: 1, runtime: 'command', handle: 'probe', profile: 'own', socket: 'ready',
    wakes: 1, wakes_absorbed: 0, invites: 0, runs_started: 1, runs_ok: 0, runs_failed: 0, runs_timed_out: 0, runs_not_started: 0,
    runs_skipped_empty: 0, last_run: null, retry_rung: 0, retry_due_at: null, last_error: null, texts: null, ...extra,
  })

  it('a run completed and the runs do not say they fail: PASS from the record, without running the agent', async () => {
    const record = path.join(tmp, 'seen.jsonl')
    signIn()
    writeIntegrationStatus(home, status({ runs_ok: 2, last_ok_run_at: '2026-11-30T09:00:00.000Z' }))
    const c = await commandStartCheck(home, config(recorder(record)), { ...process.env })
    expect(c).toMatchObject({ name: 'command-check', verdict: 'PASS' })
    expect(c.detail).toContain('2026-11-30T09:00:00.000Z')
    expect(seen(record)).toHaveLength(0)
  })

  it('nothing recorded proves it (no service: this shell\'s environment): one check run, PASS', async () => {
    const record = path.join(tmp, 'seen.jsonl')
    signIn()
    const c = await commandStartCheck(home, config(recorder(record)), { ...process.env })
    expect(c).toMatchObject({ verdict: 'PASS' })
    expect(c.detail).toMatch(/the command starts in this shell's environment \(no service is installed\): exit 0 in/)
    expect(seen(record)).toHaveLength(1)
  })

  it.runIf(posix)('pd01 with the service installed: FAIL with the exit, the stderr line and the service\'s PATH', async () => {
    const { wrapper, shellPath } = pd01()
    signIn()
    markAlwaysOnWanted(home)
    vi.stubEnv('PATH', shellPath)
    const c = await commandStartCheck(home, config(wrapper), { ...process.env, PATH: shellPath })
    expect(c).toMatchObject({ verdict: 'FAIL' })
    expect(c.detail).toMatch(/the command did not start in the service's environment: exit 127 after .*; stderr: .*dsh.*not found; PATH: /)
    expect(c.detail).toContain(stableServicePath(shellPath))
    expect(c.detail).toContain('is not found on the PATH the service uses')
  })

  it('fixed while the listener still says its runs fail: PASS, and it says what clears the old state', async () => {
    const record = path.join(tmp, 'seen.jsonl')
    signIn()
    const evidence = { evidence: 'not_started', reason_kind: 'runtime_missing', detail: 'exit 127', exit_code: 127, since: '2026-11-30T09:00:00.000Z', runs: 3, path: '/usr/bin:/bin', cleared_by: 'run_or_check', last_check: null, next_check_at: '2026-11-30T10:00:00.000Z' }
    writeIntegrationStatus(home, status({ runs_ok: 1, last_ok_run_at: '2026-11-30T08:00:00.000Z', run_evidence: evidence }))
    const c = await commandStartCheck(home, config(recorder(record)), { ...process.env })
    expect(c).toMatchObject({ verdict: 'PASS' })
    expect(c.detail).toContain('The listener still says its runs fail, from before: a run that completes clears that, or its own check (next at 2026-11-30T10:00:00.000Z)')
    expect(c.detail).toContain('listen --install` restarts it now')
    expect(seen(record)).toHaveLength(1)
  })
})
