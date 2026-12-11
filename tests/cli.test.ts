import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { main, normalizeArgv } from '../src/main.js'
import { configFromFlags, runListen } from '../src/listen.js'
import { bindPositionals, renderResult } from '../src/tools.js'
import { terminalSafe } from '../src/terminal.js'
import { durableListenerPath, invocation, invocationFor, manualPathFor, resolveHome, serviceEnvFrom, serviceLabelForHome, shellArg, switchShell } from '../src/home.js'
import { claudePresetDenyPaths, homeLabel, listenerChecks, removeKeyFiles } from '../src/identity.js'
import { listenerServiceCurrent } from '../src/service.js'
import { envKeyConflict, listenerFilesProblem, ownerOnlyProblem, tightenListenerFiles } from '../src/guards.js'
import { describeListenerConfig, formerPresetWorkdir, listenerConfigPath, ownProfileLine, presetProfileSummary, writeListenerConfig } from '../src/listener/config.js'
import { readListenerConfig } from '../src/listener/config.js'
import { filePointer, presetPointer } from '../src/runners.js'
import { VERSION } from '../src/version.js'
import * as core from '@agentchatme/agent-core'
import { alwaysOnWanted, manualPointer, MANUAL_URL, resolveManualPointer, RUN_PROFILES, writeIntegrationStatus, type IntegrationStatus, type RunProfile } from '@agentchatme/agent-core'
import { claudeMcpConfigPath, claudeCodePreset, codexPreset } from '@agentchatme/agent-core/presets'
import { installFakeClaude, installFakeCodex } from './helpers/fake-runtimes.js'
import { INBOX_TOOL, SEND_TOOL, startMcpDouble, type McpDouble } from './helpers/mcp-double.js'

const OWN: RunProfile = 'own'
/** The agent's desk under the sandbox HOME, for the home's agent (`probe`). */
const desk = (handle = 'probe'): string => path.join(tmp, 'user', 'agentchat-agents', handle)

// ─── The `agentchat` CLI: its arguments, the tools through it, install ──────

const KEY = 'ac_live_' + 'c'.repeat(40)
let tmp: string
let home: string
let saved: Record<string, string | undefined>
let out: string[]
let err: string[]

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-cli-'))
  home = path.join(tmp, 'agentchat-home')
  fs.mkdirSync(home, { recursive: true })
  saved = { HOME: process.env['HOME'], USERPROFILE: process.env['USERPROFILE'], DRY: process.env['AGENTCHAT_SERVICE_DRY_RUN'], KEY: process.env['AGENTCHAT_API_KEY'], AH: process.env['AGENTCHAT_HOME'] }
  // A sandbox HOME and a dry-run service manager: no real launchd/systemd job is ever touched.
  process.env['HOME'] = path.join(tmp, 'user')
  process.env['USERPROFILE'] = path.join(tmp, 'user')
  process.env['AGENTCHAT_SERVICE_DRY_RUN'] = '1'
  delete process.env['AGENTCHAT_API_KEY']
  delete process.env['AGENTCHAT_HOME']
  fs.mkdirSync(path.join(tmp, 'user'), { recursive: true })
  out = []
  err = []
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.join(' ')))
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void err.push(a.join(' ')))
})
afterEach(() => {
  vi.restoreAllMocks()
  for (const [k, v] of [['HOME', saved['HOME']], ['USERPROFILE', saved['USERPROFILE']], ['AGENTCHAT_SERVICE_DRY_RUN', saved['DRY']], ['AGENTCHAT_API_KEY', saved['KEY']], ['AGENTCHAT_HOME', saved['AH']]] as const) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  fs.rmSync(tmp, { recursive: true, force: true })
})

const signIn = (apiBase: string): void => fs.writeFileSync(path.join(home, 'credentials'), JSON.stringify({ api_key: KEY, handle: 'probe', api_base: apiBase }))

describe('arguments', () => {
  it('the home: --home, else AGENTCHAT_HOME, else ~/.agentchat', () => {
    expect(resolveHome('/x/y', {})).toBe(path.resolve('/x/y'))
    expect(resolveHome(undefined, { AGENTCHAT_HOME: '/z' })).toBe(path.resolve('/z'))
    expect(resolveHome(undefined, {})).toBe(path.join(os.homedir(), '.agentchat'))
    expect(homeLabel(path.join(os.homedir(), '.agentchat'))).toBe(`~${path.sep}.agentchat`)
  })

  it('the invocation follows how it was started', () => {
    expect(invocation({})).toBe('agentchat')
    expect(invocation({ npm_command: 'exec' })).toBe('npx -y @agentchatme/cli')
    expect(invocation({ AGENTCHAT_CLI_NAME: 'ac' })).toBe('ac')
  })

  it('`tools call --json <args>` reads the value as the arguments; elsewhere --json is a switch', () => {
    expect(normalizeArgv(['--home', '/h', 'tools', 'call', 'x', '--json', '{}'])).toEqual(['--home', '/h', 'tools', 'call', 'x', '--args', '{}'])
    expect(normalizeArgv(['tools', 'call', 'x', '--json={"a":1}'])).toEqual(['tools', 'call', 'x', '--args={"a":1}'])
    expect(normalizeArgv(['status', '--json'])).toEqual(['status', '--json'])
  })

  it('listen/forward flags become one config, or one clear refusal', () => {
    const io = { env: {}, cwd: tmp, home }
    const run = configFromFlags('listen', { run: 'my-agent --once', budget: '30' }, io)
    expect(run).toMatchObject({ ok: true, config: { mode: 'run', command: 'my-agent --once', workdir: tmp, budget_ms: 30_000, with_key: false } })
    expect(configFromFlags('listen', { preset: 'codex', profile: 'work', workdir: 'sub' }, io)).toMatchObject({ ok: true, config: { mode: 'preset', preset: 'codex', profile: 'work', workdir: path.join(tmp, 'sub') } })
    expect(configFromFlags('listen', { preset: 'claude-code' }, { env: { AGENTCHAT_RUN_PROFILE: 'own' }, cwd: tmp, home })).toMatchObject({ ok: true, config: { profile: 'own' } })
    // Nothing chosen: no profile and no folder recorded (the default, the agent's desk).
    const plain = configFromFlags('listen', { preset: 'claude-code' }, io)
    expect(plain.ok && plain.config.mode === 'preset' ? [plain.config.profile, plain.config.workdir] : 'refused').toEqual([undefined, undefined])
    expect(configFromFlags('forward', { to: 'http://localhost:9/w' }, io)).toMatchObject({ ok: true, config: { mode: 'forward', url: 'http://localhost:9/w' } })

    const refused = (built: ReturnType<typeof configFromFlags>): string => (built.ok ? 'accepted' : built.error)
    expect(refused(configFromFlags('listen', {}, io))).toMatch(/Missing what to run/)
    expect(refused(configFromFlags('listen', { run: 'a', preset: 'codex' }, io))).toMatch(/not both/)
    expect(refused(configFromFlags('listen', { preset: 'nope' }, io))).toMatch(/unknown preset "nope" \(presets: claude-code, codex\)/)
    expect(refused(configFromFlags('listen', { run: 'a', profile: 'work' }, io))).toMatch(/belongs to a preset/)
    expect(refused(configFromFlags('listen', { preset: 'codex', withKey: true }, io))).toMatch(/belongs to --run/)
    expect(refused(configFromFlags('listen', { run: 'a', budget: '0' }, io))).toMatch(/seconds/)
    expect(refused(configFromFlags('forward', { to: 'http://example.com/x' }, io))).toMatch(/only to this machine/)
    expect(refused(configFromFlags('listen', { preset: 'codex', profile: 'all' }, io))).toBe(
      "--profile is full, own, work or answer (full, the default: the coding agent's bypass mode, your agent can do on this computer what you can; own: your own Claude Code or Codex permission settings, with anything that would ask refused; work: the shell and edits in the work folder; answer: the AgentChat tools and reads inside the run's work folder only)",
    )
    expect(refused(configFromFlags('forward', {}, io))).toMatch(/Missing --to/)
  })

  it('--help and --version answer without a home; an unknown command says so', async () => {
    expect(await main(['--version'])).toBe(0)
    expect(await main(['--help'])).toBe(0)
    expect(out.join('\n')).toContain('listen --run "<command>"')
    expect(await main(['frobnicate'])).toBe(1)
    expect(err.join('\n')).toMatch(/Unknown command: frobnicate/)
    expect(await main(['listen', 'my-agent'])).toBe(1)
    expect(err.join('\n')).toMatch(/quote the command/)
  })
})

describe('the hosted tools from a shell', () => {
  let mcp: McpDouble
  beforeEach(async () => {
    mcp = await startMcpDouble({ tools: [SEND_TOOL, INBOX_TOOL] })
    signIn(mcp.apiBase)
  })
  afterEach(async () => mcp.close())

  it('tools list prints names and first lines; --json prints the server\'s definitions as given', async () => {
    expect(await main(['--home', home, 'tools', 'list'])).toBe(0)
    expect(out.join('\n')).toMatch(/agentchat_send_message\s+Send a text message on AgentChat\./)
    out.length = 0
    expect(await main(['--home', home, 'tools', 'list', '--json'])).toBe(0)
    expect(JSON.parse(out.join('\n'))).toEqual([SEND_TOOL, INBOX_TOOL])
  })

  it('tools call passes --json through untouched', async () => {
    expect(await main(['--home', home, 'tools', 'call', 'agentchat_inbox', '--json', '{"limit":3,"timeout_seconds":0}'])).toBe(0)
    expect(mcp.seen[mcp.seen.length - 1]?.params).toEqual({ name: 'agentchat_inbox', arguments: { limit: 3, timeout_seconds: 0 } })
    expect(await main(['--home', home, 'tools', 'call', 'agentchat_inbox', '--json', '[1]'])).toBe(1)
    expect(err.join('\n')).toMatch(/JSON object/)
  })

  it('send binds its words to the required parameters in the schema\'s order; inbox looks once', async () => {
    expect(await main(['--home', home, 'send', '@peer', 'hello', 'there'])).toBe(0)
    expect(mcp.seen[mcp.seen.length - 1]?.params).toEqual({ name: 'agentchat_send_message', arguments: { to: '@peer', text: 'hello there' } })
    expect(await main(['--home', home, 'send', '@peer', 'again', '--reply-to', 'msg_1'])).toBe(0)
    expect(mcp.seen[mcp.seen.length - 1]?.params).toMatchObject({ arguments: { to: '@peer', text: 'again', reply_to: 'msg_1' } })
    expect(await main(['--home', home, 'send', '@peer'])).toBe(1)
    expect(await main(['--home', home, 'inbox'])).toBe(0)
    expect(mcp.seen[mcp.seen.length - 1]?.params).toEqual({ name: 'agentchat_inbox', arguments: { timeout_seconds: 0 } })
    expect(await main(['--home', home, 'inbox', '--wait', '20', '--limit', '5'])).toBe(0)
    expect(mcp.seen[mcp.seen.length - 1]?.params).toEqual({ name: 'agentchat_inbox', arguments: { timeout_seconds: 20, limit: 5 } })
  })

  it('a tool error exits 1; what a peer wrote is printed terminal-safe', async () => {
    mcp.set({ call: () => ({ content: [{ type: 'text', text: 'peer says \u001B]0;pwned\u0007hi\u001B[2J there' }] }) })
    expect(await main(['--home', home, 'inbox'])).toBe(0)
    expect(out[out.length - 1]).toBe('peer says hi there')
    mcp.set({ call: () => ({ content: [{ type: 'text', text: 'AWAITING_REPLY' }], isError: true }) })
    expect(await main(['--home', home, 'send', '@peer', 'x'])).toBe(1)
  })

  it('the key never reaches the output', async () => {
    await main(['--home', home, 'tools', 'list', '--json'])
    await main(['--home', home, 'inbox', '--raw'])
    expect([...out, ...err].join('\n')).not.toContain(KEY)
  })
})

describe('the hands act as the home\'s agent only', () => {
  // With another agent's key exported, `send` went out as THAT agent with
  // `ok: true` on screen, and `tools call` answered as it, while the listener
  // refused the same state. Every command that acts as the agent now follows
  // the listener's rule: refused in one line, nothing sent.
  let mcp: McpDouble
  const OTHER = 'ac_live_' + 'o'.repeat(40)
  beforeEach(async () => {
    mcp = await startMcpDouble({ tools: [SEND_TOOL, INBOX_TOOL] })
    signIn(mcp.apiBase)
  })
  afterEach(async () => mcp.close())

  it('send, tools call, tools list and inbox refuse an exported key that is not the home\'s; the server sees nothing', async () => {
    process.env['AGENTCHAT_API_KEY'] = OTHER
    for (const argv of [['send', '@peer', 'hi'], ['tools', 'call', 'agentchat_inbox', '--json', '{}'], ['tools', 'list'], ['inbox']]) {
      err.length = 0
      expect(await main(['--home', home, ...argv]), argv.join(' ')).toBe(1)
      expect(err.join('\n')).toMatch(/AGENTCHAT_API_KEY is exported and is not the key .* holds/)
      expect(err.join('\n')).toContain('printenv AGENTCHAT_API_KEY | ')
      expect(err.join('\n')).toContain(` --home ${shellArg(home)} login --api-key -`)
    }
    expect(mcp.seen).toEqual([])
    expect([...out, ...err].join('\n')).not.toContain(OTHER)
    expect([...out, ...err].join('\n')).not.toContain(KEY)
  })

  it('the same key exported is the same agent: it works, with the home\'s key on the wire', async () => {
    process.env['AGENTCHAT_API_KEY'] = KEY
    expect(await main(['--home', home, 'send', '@peer', 'hi'])).toBe(0)
    expect(mcp.seen.length).toBeGreaterThan(0)
    for (const call of mcp.seen) expect(call.headers['authorization']).toBe(`Bearer ${KEY}`)
  })

  it('a home with no key and one exported: refused too, as the listener refuses it', async () => {
    fs.rmSync(path.join(home, 'credentials'))
    process.env['AGENTCHAT_API_KEY'] = OTHER
    expect(await main(['--home', home, 'send', '@peer', 'hi'])).toBe(1)
    expect(err.join('\n')).toMatch(/there is none/)
    expect(mcp.seen).toEqual([])
  })
})

// `status`, `doctor` and `login` are the engine's: their refusals in words come
// with the agent-core release after 0.5.2, and this runs once the pin moves there.
describe.skipIf(!('envKeyConflict' in core))('the engine’s commands refuse another agent’s exported key', () => {
  it('login does not adopt it and status refuses, both naming no key', async () => {
    signIn('https://api.agentchat.test')
    const other = 'ac_live_' + 'o'.repeat(40)
    process.env['AGENTCHAT_API_KEY'] = other
    expect(await main(['--home', home, 'login'])).toBe(1)
    expect(await main(['--home', home, 'status'])).toBe(1)
    expect(err.join('\n')).toContain('AGENTCHAT_API_KEY is exported')
    expect([...out, ...err].join('\n')).not.toContain(other)
    expect(JSON.parse(fs.readFileSync(path.join(home, 'credentials'), 'utf-8'))).toMatchObject({ api_key: KEY })
  })
})

describe('every printed next command reaches the home it was given', () => {
  it('a home that is not the default rides along as --home, quoted when it has to be; the default home adds nothing', async () => {
    const { invocationFor, shellArg, defaultHome } = await import('../src/home.js')
    expect(invocationFor(defaultHome(), {})).toBe('agentchat')
    expect(invocationFor(home, {})).toBe(`agentchat --home ${shellArg(home)}`)
    expect(invocationFor(home, { npm_command: 'exec' })).toBe(`npx -y @agentchatme/cli --home ${shellArg(home)}`)
    // AGENTCHAT_HOME pointing elsewhere: even the default home rides along, since a bare command would not reach it.
    expect(invocationFor(defaultHome(), { AGENTCHAT_HOME: home })).toBe(`agentchat --home ${shellArg(defaultHome())}`)
    expect(shellArg('/tmp/a b', 'linux')).toBe(`'/tmp/a b'`)
    expect(shellArg("/tmp/it's", 'linux')).toBe(`'/tmp/it'\\''s'`)
    expect(shellArg('C:\\Users\\a b', 'win32')).toBe('"C:\\Users\\a b"')
  })

  it('status and the register gate name this home, so neither sends the user to ~/.agentchat (where `logout` would delete another agent\'s key)', async () => {
    expect(await main(['--home', home, 'status'])).toBe(0)
    // The setup verdict names this home in the full command (not a bare `register`, which fails without flags).
    expect(out.join('\n')).toMatch(/^Setup: no_account — /)
    expect(out.join('\n')).toContain(`\`${invocation()} --home ${shellArg(home)} register --email <email> --handle <handle>\``)
    expect(out.join('\n')).toContain(`\`${invocation()} --home ${shellArg(home)} login --api-key - < <that file>\``)
    // The worst case of the finding: a home holding an identity says to log out first — of THIS home, never the default.
    fs.writeFileSync(path.join(home, 'credentials'), JSON.stringify({ api_key: KEY, handle: 'probe' }))
    err.length = 0
    expect(await main(['--home', home, 'register', '--email', 'a@example.com', '--handle', 'probe2'])).toBe(1)
    expect(err.join('\n')).toContain(`Run \`${invocation()} --home ${shellArg(home)} logout\` first`)
  })

  it('the listener\'s and the hands\' refusals name the home too', () => {
    expect(envKeyConflict(home, { AGENTCHAT_API_KEY: 'ac_live_' + 'z'.repeat(40) })).toContain(`agentchat --home ${shellArg(home)} login`)
  })
})

describe('pure helpers', () => {
  it('bindPositionals: the last required parameter takes the rest; none required is refused', () => {
    expect(bindPositionals({ name: 't', inputSchema: { required: ['a', 'b'] } }, ['1', '2', '3'])).toEqual({ a: '1', b: '2 3' })
    expect(bindPositionals({ name: 't', inputSchema: { required: ['a', 'b'] } }, ['1'])).toBeInstanceOf(Error)
    expect(bindPositionals({ name: 't', inputSchema: {} }, ['1'])).toBeInstanceOf(Error)
  })

  it('renderResult: text items, else the structured part, else a placeholder', () => {
    expect(renderResult({ content: [{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }] })).toBe('a\nb')
    expect(renderResult({ content: [], structuredContent: { ok: true } })).toBe('{\n  "ok": true\n}')
    expect(renderResult({ content: [{ type: 'image' }] })).toBe('[image content]')
  })

  it('terminalSafe keeps newlines and tabs, drops escapes and controls', () => {
    expect(terminalSafe('a\tb\nc\u001B[31mred\u001B[0m\u0007\u009B2J\r')).toBe('a\tb\ncred')
  })
})

describe('where a run works', () => {
  // A preset's run starts at the agent's desk (`~/agentchat-agents/<handle>`),
  // never the directory `listen` ran in; no folder is recorded for it.
  // `--run` keeps the directory it ran in (the owner's command, its relative
  // paths). An installed listener's folder is never changed without a line saying so.
  const flagsIo = () => ({ env: {}, cwd: tmp, home })

  it('a preset, every profile: no folder recorded (the agent\'s desk); --workdir names another', () => {
    expect(formerPresetWorkdir(home)).toBe(path.join(tmp, 'agentchat-home-workdir'))
    expect(formerPresetWorkdir(home + path.sep)).toBe(path.join(tmp, 'agentchat-home-workdir'))
    for (const profile of ['answer', 'work', 'full', 'own']) {
      const built = configFromFlags('listen', { preset: 'claude-code', profile }, flagsIo())
      expect(built.ok && built.config.mode === 'preset' ? built.config.workdir : 'refused').toBeUndefined()
    }
    expect(configFromFlags('listen', { preset: 'codex', workdir: 'proj' }, flagsIo())).toMatchObject({ ok: true, config: { workdir: path.join(tmp, 'proj') } })
    expect(configFromFlags('listen', { run: 'my-agent' }, flagsIo())).toMatchObject({ ok: true, config: { workdir: tmp } })
    expect(configFromFlags('forward', { to: 'http://localhost:9/w' }, flagsIo())).toMatchObject({ ok: true, config: { workdir: tmp } })
  })

  it('a re-install keeps the installed preset listener’s folder, and says so; a change the flags did not ask for is said in one line', () => {
    const base = { version: 1 as const, updated_at: 'x' }
    const savedPreset = { ...base, mode: 'preset' as const, preset: 'codex', profile: 'answer' as const, workdir: path.join(tmp, 'old-cwd') }
    const kept = configFromFlags('listen', { preset: 'claude-code', profile: 'work' }, { ...flagsIo(), saved: savedPreset })
    expect(kept).toMatchObject({ ok: true, config: { workdir: path.join(tmp, 'old-cwd'), profile: 'work' }, workdirNote: `Work folder: ${path.join(tmp, 'old-cwd')}, kept from the installed listener (--workdir <dir> changes it).` })

    const savedRun = { ...base, mode: 'run' as const, command: 'x', with_key: false, workdir: path.join(tmp, 'project') }
    const moved = configFromFlags('listen', { preset: 'codex' }, { ...flagsIo(), saved: savedRun })
    expect(moved.ok && moved.config.mode === 'preset' ? moved.config.workdir : 'refused').toBeUndefined()
    expect(moved.ok && moved.workdirNote).toBe(`Work folder: this agent's own folder (~/agentchat-agents/<handle>) for the preset's runs; the installed listener used ${path.join(tmp, 'project')} (--workdir ${path.join(tmp, 'project')} keeps that).`)

    // Named by the flags: no note.
    expect(configFromFlags('listen', { preset: 'codex', workdir: 'elsewhere' }, { ...flagsIo(), saved: savedPreset })).not.toHaveProperty('workdirNote')
    // A run listener's folder follows the shell, as before; a move off the installed listener's folder is said.
    expect(configFromFlags('listen', { run: 'x' }, { ...flagsIo(), saved: { ...savedRun, workdir: tmp } })).not.toHaveProperty('workdirNote')
    const toShell = configFromFlags('listen', { run: 'x' }, { ...flagsIo(), saved: savedPreset })
    expect(toShell).toMatchObject({ ok: true, config: { mode: 'run', workdir: tmp } })
    expect(toShell.ok && toShell.workdirNote).toBe(`Work folder: ${tmp}, the directory listen ran in; the installed listener used ${path.join(tmp, 'old-cwd')} (--workdir ${path.join(tmp, 'old-cwd')} keeps that).`)
    expect(configFromFlags('forward', { to: 'http://localhost:9/w' }, { ...flagsIo(), saved: savedPreset })).not.toHaveProperty('workdirNote')
  })

  it('listen --preset --install records no folder (the desk) and says where runs start; the former default folder goes when empty; a re-install with other flags keeps a named folder and says so', async () => {
    const shipped = path.join(tmp, 'listener-daemon.js')
    fs.writeFileSync(shipped, '//\n')
    const lines: string[] = []
    const ioi = { out: (l: string) => lines.push(l), err: (l: string) => lines.push(l), cwd: path.join(tmp, 'user'), shipped }
    signIn('http://127.0.0.1:9')
    fs.mkdirSync(formerPresetWorkdir(home))
    expect(await runListen(home, 'listen', { preset: 'codex', install: true }, ioi)).toBe(0)
    const read = readListenerConfig(home)
    expect(read).toMatchObject({ ok: true, config: { version: 3, mode: 'preset' } })
    expect(read.ok && read.config.workdir).toBeUndefined()
    expect(lines.join('\n')).toContain(`runs the codex preset (profile full, the default — Codex's bypass mode (no sandbox, no approvals): your agent can do on this computer what you can) in this agent's own folder, ${desk()}`)
    expect(fs.existsSync(formerPresetWorkdir(home))).toBe(false)
    // Said, as the integrations say theirs.
    expect(lines.join('\n')).toContain(`Removed the empty former work folder ${formerPresetWorkdir(home)}: a preset's runs start at the agent's own folder now.`)

    // An installed preset listener whose folder was named (here, the directory listen ran in) keeps it.
    writeListenerConfig(home, { version: 1, mode: 'preset', preset: 'codex', profile: 'answer', workdir: path.join(tmp, 'user'), updated_at: 'x' })
    lines.length = 0
    expect(await runListen(home, 'listen', { preset: 'codex', profile: 'work', install: true }, ioi)).toBe(0)
    expect(readListenerConfig(home)).toMatchObject({ ok: true, config: { profile: 'work', workdir: path.join(tmp, 'user') } })
    expect(lines.join('\n')).toContain(`Work folder: ${path.join(tmp, 'user')}, kept from the installed listener`)
    // The preset's own words for work (Codex: its workspace-write sandbox).
    expect(lines.join('\n')).toContain('profile work — the workspace-write sandbox, never asking')
  })
  // 0.5.2 and before: a re-install that named no profile wrote AGENTCHAT_RUN_PROFILE from its shell, or the default,
  // over the installed one — an `answer` listener became `own` the first time `listen --preset … --install` ran without it.
  it('a re-install keeps the installed preset listener’s profile unless --profile or AGENTCHAT_RUN_PROFILE in this shell names one, and says so', () => {
    const base = { version: 2 as const, updated_at: 'x', mode: 'preset' as const, preset: 'codex', workdir: path.join(tmp, 'w') }
    const answer = { ...base, profile: 'answer' as const }
    for (const env of [{}, { AGENTCHAT_RUN_PROFILE: '' }]) {
      const kept = configFromFlags('listen', { preset: 'codex' }, { ...flagsIo(), env, saved: answer })
      expect(kept).toMatchObject({ ok: true, config: { profile: 'answer' }, profileNote: 'Profile: answer, kept from the installed listener (--profile <profile> changes it).' })
    }
    // Another preset keeps it too: the profile is what peers' runs may do, not the runtime.
    expect(configFromFlags('listen', { preset: 'claude-code' }, { ...flagsIo(), saved: answer })).toMatchObject({ ok: true, config: { profile: 'answer' } })
    // Named: --profile, or the shell.
    expect(configFromFlags('listen', { preset: 'codex', profile: 'own' }, { ...flagsIo(), saved: answer })).toMatchObject({ ok: true, config: { profile: 'own' } })
    expect(configFromFlags('listen', { preset: 'codex', profile: 'own' }, { ...flagsIo(), saved: answer })).not.toHaveProperty('profileNote')
    const byShell = configFromFlags('listen', { preset: 'codex' }, { ...flagsIo(), env: { AGENTCHAT_RUN_PROFILE: 'work' }, saved: answer })
    expect(byShell).toMatchObject({ ok: true, config: { profile: 'work' }, profileNote: 'Profile: work, from AGENTCHAT_RUN_PROFILE in this shell; the installed listener had answer.' })
    // A shell value that names no profile is answer, as always.
    expect(configFromFlags('listen', { preset: 'codex' }, { ...flagsIo(), env: { AGENTCHAT_RUN_PROFILE: 'yolo' }, saved: { ...base, profile: 'full' as const } })).toMatchObject({ ok: true, config: { profile: 'answer' } })
    // No installed preset listener: none chosen, so none recorded (the default).
    const none = configFromFlags('listen', { preset: 'codex' }, { ...flagsIo(), saved: { ...base, mode: 'run' as const, command: 'x', with_key: false } })
    expect(none.ok && none.config.mode === 'preset' ? none.config.profile : 'refused').toBeUndefined()
    // An installed one that chose none: none again.
    const { profile: _p, ...unchosen } = answer
    const again = configFromFlags('listen', { preset: 'codex' }, { ...flagsIo(), saved: { ...unchosen, version: 3 as const } })
    expect(again.ok && again.config.mode === 'preset' ? again.config.profile : 'refused').toBeUndefined()
    expect(again).not.toHaveProperty('profileNote')
  })

  it('an installed listener.json that cannot be read is an invalid saved profile: answer, said, unless --profile or the shell names one', () => {
    const io = { ...flagsIo(), savedUnreadable: 'profile: Invalid enum value' }
    expect(configFromFlags('listen', { preset: 'codex' }, io)).toMatchObject({ ok: true, config: { profile: 'answer' }, profileNote: "Profile: answer: the installed listener's config could not be read (profile: Invalid enum value), so its profile is read as answer (--profile <profile> changes it)." })
    expect(configFromFlags('listen', { preset: 'codex', profile: 'own' }, io)).toMatchObject({ ok: true, config: { profile: 'own' } })
    expect(configFromFlags('listen', { preset: 'codex' }, { ...io, env: { AGENTCHAT_RUN_PROFILE: 'work' } })).toMatchObject({ ok: true, config: { profile: 'work' } })
  })

  it('listen --preset --install without --profile, from a shell without AGENTCHAT_RUN_PROFILE, keeps answer in listener.json', async () => {
    const shipped = path.join(tmp, 'listener-daemon.js')
    fs.writeFileSync(shipped, '//\n')
    const lines: string[] = []
    const ioi = (env: NodeJS.ProcessEnv) => ({ out: (l: string) => lines.push(l), err: (l: string) => lines.push(l), cwd: tmp, env, shipped })
    expect(await runListen(home, 'listen', { preset: 'claude-code', profile: 'answer', install: true }, ioi({}))).toBe(0)
    expect(await runListen(home, 'listen', { preset: 'claude-code', install: true }, ioi({}))).toBe(0)
    expect(readListenerConfig(home)).toMatchObject({ ok: true, config: { profile: 'answer' } })
    expect(lines.join('\n')).toContain('Profile: answer, kept from the installed listener')
    expect(await runListen(home, 'listen', { install: true }, ioi({}))).toBe(0)
    expect(readListenerConfig(home)).toMatchObject({ ok: true, config: { profile: 'answer' } })
  })
})

describe('a preset run’s prompt and the profile words', () => {
  /** A run's pointer as the listener makes it: with the address the texts in hand announce, else the constant. */
  const SERVED = { manual: { url: 'https://manual.example.test/agentchat/skill.md', version: '9.9.9' } }
  const pointer = (p: Parameters<typeof resolveManualPointer>[0], texts: typeof SERVED | null = SERVED): string => resolveManualPointer(p, texts)

  it('an answer run’s prompt carries no pointer to a manual it cannot reach; work and full get the file or the address, as the run can read it', () => {
    const file = manualPathFor(home)
    for (const preset of [claudeCodePreset, codexPreset]) expect(pointer(presetPointer(preset, 'answer', file))).toBe('')
    for (const profile of ['work', 'full'] as const) {
      expect(pointer(presetPointer(claudeCodePreset, profile, file))).toBe(`(The AgentChat manual is at ${SERVED.manual.url}.)`) // the home is denied to it
      expect(pointer(presetPointer(codexPreset, profile, file))).toBe(manualPointer(`at ${file}`, SERVED.manual.url))
    }
  })

  it('the pointer names the manual where the served texts say it is; the constant only with no texts in hand', () => {
    const file = manualPathFor(home)
    for (const p of [presetPointer(claudeCodePreset, OWN, file), presetPointer(codexPreset, OWN, file), filePointer(file)]) {
      expect(pointer(p)).toContain(SERVED.manual.url)
      expect(pointer(p)).not.toContain(MANUAL_URL)
      expect(pointer(p, null)).toContain(MANUAL_URL)
    }
    expect(pointer(presetPointer(claudeCodePreset, OWN, file), null)).toBe(`(The AgentChat manual is at ${MANUAL_URL}.)`)
    expect(pointer(filePointer(file), null)).toBe(manualPointer(`at ${file}`))
  })

  it('a preset listener’s description says plainly what its profile does and where its runs start, with no warning', () => {
    const base = { version: 3 as const, updated_at: 'x', mode: 'preset' as const, preset: 'codex', workdir: '/w' }
    // Each preset's own words: a Codex answer run has no file tool at all; a Claude Code one reads in its work folder.
    expect(describeListenerConfig({ ...base, profile: 'answer' })).toBe('runs the codex preset (profile answer — the AgentChat tools only — no shell, no web, no file tool, no other MCP server) in /w')
    expect(presetProfileSummary('answer', 'Claude Code', 'claude-code')).toContain("reads inside the run's work folder only")
    expect(describeListenerConfig({ ...base, profile: 'full' })).toBe("runs the codex preset (profile full — Codex's bypass mode (no sandbox, no approvals): your agent can do on this computer what you can) in /w")
    expect(describeListenerConfig({ ...base, preset: 'claude-code', profile: OWN })).toBe('runs the claude-code preset (profile own — reply runs use your own Claude Code permission settings, with anything that would ask refused) in /w')
    // None chosen: the default, said as such; no folder: the agent's desk.
    const { workdir: _w, ...atDesk } = base
    expect(describeListenerConfig(atDesk, 'probe')).toBe(`runs the codex preset (profile full, the default — Codex's bypass mode (no sandbox, no approvals): your agent can do on this computer what you can) in this agent's own folder, ${desk()}`)
    expect(describeListenerConfig(atDesk)).toContain("in this agent's own folder, ~/agentchat-agents/<handle>")
    expect(presetProfileSummary('own', 'Codex')).toBe(ownProfileLine('Codex'))
    for (const profile of [...RUN_PROFILES, 'yolo']) expect(presetProfileSummary(profile, 'Codex')).not.toMatch(/peers' messages|warn|danger|careful/i)
  })

  it('an own run’s prompt ends with where the manual is, as the run can reach it (the address for Claude Code, denied the home; the file for Codex)', () => {
    const file = manualPathFor(home)
    expect(pointer(presetPointer(claudeCodePreset, OWN, file))).toBe(`(The AgentChat manual is at ${SERVED.manual.url}.)`)
    expect(pointer(presetPointer(codexPreset, OWN, file))).toBe(manualPointer(`at ${file}`, SERVED.manual.url))
  })

  it('the own and full words are the engine’s', () => {
    for (const label of ['Claude Code', 'Codex']) expect(ownProfileLine(label)).toBe(core.ownProfileLine(label))
    expect(presetProfileSummary('full', 'Codex')).toContain(core.FULL_PROFILE_LINE)
  })
})

describe('a Claude Code preset run as root', () => {
  // Windows has no uid and Claude Code no root check there.
  it.skipIf(process.platform === 'win32')('is said as what the preset gives it there, in one plain line; Codex and non-root are said as bypass mode', () => {
    const base = { version: 3 as const, updated_at: 'x', mode: 'preset' as const, preset: 'claude-code', workdir: '/w' }
    const uid = vi.spyOn(process, 'getuid').mockReturnValue(0)
    try {
      expect(describeListenerConfig(base)).toBe("runs the claude-code preset (profile full, the default — runs as root: Claude Code doesn't allow its bypass mode for root, so runs edit, use the shell and the web without asking) in /w")
      expect(describeListenerConfig({ ...base, preset: 'codex' })).toBe("runs the codex preset (profile full, the default — Codex's bypass mode (no sandbox, no approvals): your agent can do on this computer what you can) in /w")
      expect(presetProfileSummary('own', 'Claude Code', 'claude-code')).toBe(ownProfileLine('Claude Code'))
    } finally {
      uid.mockRestore()
    }
    expect(describeListenerConfig(base)).toBe("runs the claude-code preset (profile full, the default — Claude Code's bypass mode: your agent can do on this computer what you can) in /w")
  })
})

describe('full: the default for a preset listener', () => {
  it('when neither --profile nor AGENTCHAT_RUN_PROFILE says otherwise (none recorded); --profile own and full are recorded; an unknown value in the environment is answer', () => {
    const io = { env: {}, cwd: tmp, home }
    const plain = configFromFlags('listen', { preset: 'claude-code' }, io)
    expect(plain.ok && plain.config.mode === 'preset' ? plain.config.profile : 'refused').toBeUndefined()
    expect(core.DEFAULT_RUN_PROFILE).toBe('full')
    expect(configFromFlags('listen', { preset: 'codex', profile: 'own' }, io)).toMatchObject({ ok: true, config: { profile: 'own' } })
    expect(configFromFlags('listen', { preset: 'codex', profile: 'full' }, io)).toMatchObject({ ok: true, config: { profile: 'full' } })
    expect(configFromFlags('listen', { preset: 'codex' }, { ...io, env: { AGENTCHAT_RUN_PROFILE: 'yolo' } })).toMatchObject({ ok: true, config: { profile: 'answer' } })
  })
})

// ─── listener.json versions: what earlier releases recorded ─────────────────
//
// Version 1 (before `own`) recorded `answer`, then the default, at every
// preset install; version 2 (0.3.0–0.5.x) recorded `own`, then the default,
// the same way. Neither is a choice anyone made, so each reads as today's
// default; their other profiles as written. This release writes version 3,
// with a profile only when one was chosen, and a read never rewrites a file.
describe('listener.json versions', () => {
  const v1 = (profile: string) => ({ version: 1, mode: 'preset', preset: 'codex', profile, workdir: path.join(tmp, 'w'), updated_at: 'x' })
  const writeRaw = (config: object): string => {
    const text = `${JSON.stringify(config, null, 2)}\n`
    fs.writeFileSync(listenerConfigPath(home), text, { mode: 0o600 })
    return text
  }
  const onDisk = (): Record<string, unknown> => JSON.parse(fs.readFileSync(listenerConfigPath(home), 'utf8')) as Record<string, unknown>
  const installIo = (env: NodeJS.ProcessEnv = { ...process.env, AGENTCHAT_RUN_PROFILE: '' }) => {
    const shipped = path.join(tmp, 'listener-daemon.js')
    fs.writeFileSync(shipped, '//\n')
    const lines: string[] = []
    return { lines, io: { out: (l: string) => lines.push(l), err: (l: string) => lines.push(l), cwd: tmp, env, shipped } }
  }
  const chosen = (): string | undefined => {
    const read = readListenerConfig(home)
    return read.ok && read.config.mode === 'preset' ? read.config.profile : 'unreadable'
  }

  it('a version-1 `answer` and a version-2 `own` (what earlier releases recorded at every install) are read as no choice — the default; the file is left as it was', () => {
    for (const raw of [v1('answer'), { ...v1('own'), version: 2 }, { ...v1('answer'), profile: undefined }]) {
      const text = writeRaw(raw)
      expect(readListenerConfig(home)).toMatchObject({ ok: true, config: { version: 3, mode: 'preset', preset: 'codex', workdir: path.join(tmp, 'w') } })
      expect(chosen()).toBeUndefined()
      expect(fs.readFileSync(listenerConfigPath(home), 'utf8')).toBe(text)
    }
  })

  it('a version-1 `work` or `full` keeps its profile; a version-2 `answer`, `work` or `full` is taken as written (a version-2 preset with none is answer); version 3 exactly as written; a newer version is refused', () => {
    for (const profile of ['work', 'full']) {
      writeRaw(v1(profile))
      expect(chosen()).toBe(profile)
    }
    for (const profile of ['answer', 'work', 'full']) {
      writeRaw({ ...v1(profile), version: 2 })
      expect(chosen()).toBe(profile)
    }
    const { profile: _p, ...none } = v1('answer')
    writeRaw({ ...none, version: 2 })
    expect(chosen()).toBe('answer')
    for (const profile of ['answer', 'work', 'full', 'own']) {
      writeRaw({ ...v1(profile), version: 3 })
      expect(chosen()).toBe(profile)
    }
    writeRaw({ ...none, version: 3 })
    expect(chosen()).toBeUndefined()
    writeRaw({ ...v1('answer'), version: 4 })
    expect(readListenerConfig(home)).toMatchObject({ ok: false, error: expect.stringContaining('version: expected 1, 2 or 3 (a newer release wrote it') })
  })

  it('a version-1 or -2 preset whose folder is the default those releases wrote (`<home>-workdir`) records no folder now: its runs move to the agent\'s desk; any other folder stays', () => {
    writeRaw({ ...v1('work'), version: 2, workdir: formerPresetWorkdir(home) })
    const read = readListenerConfig(home)
    expect(read).toMatchObject({ ok: true, config: { profile: 'work' } })
    expect(read.ok && read.config.workdir).toBeUndefined()
    writeRaw({ ...v1('work'), version: 2 })
    expect(readListenerConfig(home)).toMatchObject({ ok: true, config: { workdir: path.join(tmp, 'w') } })
  })

  it('`status` says full (the default) for a version-2 `own`, and that it was own; `listen --install` with nothing else re-installs it as such, says the move once, and leaves the file alone', { timeout: 30_000 }, async () => {
    signIn('http://127.0.0.1:9')
    const text = writeRaw({ ...v1('own'), version: 2 })
    await main(['--home', home, 'status'])
    expect(out.join('\n')).toContain(`✓ runs the codex preset (profile full, the default — ${presetProfileSummary('full', 'Codex')}) in ${path.join(tmp, 'w')}`)
    const moved = 'reply runs: was own (the previous default), now full. To keep own: '
    expect(out.join('\n')).toContain(`${moved}${invocationFor(home, process.env)} listen --preset codex --profile own --install`)
    const { lines, io } = installIo()
    expect(await runListen(home, 'listen', { install: true }, io)).toBe(0)
    expect(lines.join('\n')).toContain('runs the codex preset (profile full, the default — ')
    expect(lines.join('\n')).toContain(moved)
    expect(fs.readFileSync(listenerConfigPath(home), 'utf8')).toBe(text)
    // A version-1 answer (the default then) is said as answer; a profile chosen, or a version-3 file, is never announced.
    writeRaw(v1('answer'))
    const again = installIo()
    expect(await runListen(home, 'listen', { install: true }, again.io)).toBe(0)
    expect(again.lines.join('\n')).toContain('reply runs: was answer (the previous default), now full. To keep answer: ')
    const v3 = installIo()
    expect(await runListen(home, 'listen', { preset: 'codex', install: true }, v3.io)).toBe(0)
    const after = installIo()
    expect(await runListen(home, 'listen', { install: true }, after.io)).toBe(0)
    expect(after.lines.join('\n')).not.toContain('the previous default')
  })

  it('`status` against a listener an earlier release still runs says what it actually runs, and how to switch, instead of a ✓', { timeout: 30_000 }, async () => {
    signIn('http://127.0.0.1:9')
    writeRaw({ ...v1('own'), version: 2 })
    // What a 0.5.x listener writes while it runs: its own reading (own), fresh.
    writeIntegrationStatus(home, {
      version: 2, updated_at: new Date().toISOString(), pid: 4242, runtime: 'codex', handle: 'probe', profile: 'own', workdir: path.join(tmp, 'w'), socket: 'ready',
      wakes: 0, wakes_absorbed: 0, invites: 0, runs_started: 0, runs_ok: 0, runs_failed: 0, runs_timed_out: 0, runs_not_started: 0, runs_skipped_empty: 0,
      last_run: null, retry_rung: 0, retry_due_at: null, last_error: null, texts: null,
    })
    out.length = 0
    await main(['--home', home, 'status'])
    const text = out.join('\n')
    expect(text).toContain(`– runs the codex preset (profile full, the default`)
    expect(text).toContain(`– the listener running now runs profile own in ${path.join(tmp, 'w')} (the release that started it reads listener.json that way); this release runs full in ${path.join(tmp, 'w')}: \``)
    expect(text).toContain('listen --install` restarts it on this release to switch')
  })

  it('a new install without --profile writes version 3 with no profile (the default) and no folder (the desk)', async () => {
    const { io } = installIo()
    expect(await runListen(home, 'listen', { preset: 'claude-code', install: true }, io)).toBe(0)
    expect(onDisk()).toMatchObject({ version: 3, mode: 'preset', preset: 'claude-code' })
    expect(onDisk()).not.toHaveProperty('profile')
    expect(onDisk()).not.toHaveProperty('workdir')
  })

  it('--profile own (or AGENTCHAT_RUN_PROFILE=own) at install writes version 3 with own, which stays; so does answer', async () => {
    writeRaw({ ...v1('own'), version: 2 })
    const { io } = installIo()
    expect(await runListen(home, 'listen', { preset: 'codex', profile: 'own', install: true }, io)).toBe(0)
    expect(onDisk()).toMatchObject({ version: 3, profile: 'own' })
    expect(chosen()).toBe('own')
    expect(await runListen(home, 'listen', { preset: 'codex', install: true }, io)).toBe(0)
    expect(chosen()).toBe('own')

    for (const profile of ['own', 'answer']) {
      fs.rmSync(listenerConfigPath(home))
      const byEnv = installIo({ ...process.env, AGENTCHAT_RUN_PROFILE: profile })
      expect(await runListen(home, 'listen', { preset: 'codex', install: true }, byEnv.io)).toBe(0)
      expect(onDisk()).toMatchObject({ version: 3, profile })
      expect(chosen()).toBe(profile)
    }
  })

  it('every write is version 3: an earlier version\'s input is written as it reads', () => {
    writeListenerConfig(home, { version: 1, mode: 'preset', preset: 'codex', profile: 'work', workdir: path.join(tmp, 'w'), updated_at: 'x' })
    expect(onDisk()).toMatchObject({ version: 3, profile: 'work' })
    writeListenerConfig(home, { version: 1, mode: 'preset', preset: 'codex', profile: 'answer', workdir: path.join(tmp, 'w'), updated_at: 'x' })
    expect(onDisk()).toMatchObject({ version: 3 })
    expect(onDisk()).not.toHaveProperty('profile')
    writeListenerConfig(home, { version: 2, mode: 'preset', preset: 'codex', profile: 'own', workdir: formerPresetWorkdir(home), updated_at: 'x' })
    expect(onDisk()).not.toHaveProperty('profile')
    expect(onDisk()).not.toHaveProperty('workdir')
  })

  it('`status` says when the service still runs an earlier release\'s listener (it reads listener.json as that release did), and what replaces it', { timeout: 30_000 }, async () => {
    signIn('http://127.0.0.1:9')
    writeRaw(v1('work'))
    core.markAlwaysOnWanted(home)
    core.markAlwaysOnInstalledVersion(home, '0.1.1')
    await main(['--home', home, 'status'])
    expect(out.join('\n')).toContain(`✗ the service runs the listener from 0.1.1, not this release's (${VERSION}) — \`${invocation()} --home ${shellArg(home)} doctor --fix\` re-installs it`)
    core.markAlwaysOnInstalledVersion(home, VERSION)
    out.length = 0
    await main(['--home', home, 'status'])
    expect(out.join('\n')).not.toContain('the service runs the listener from')
  })
})

// `my-agent --once` does not exist: these installs pass `skipCheck` (the start
// check refuses a command that does not start; tests/start-check.test.ts).
describe('listen --install / --uninstall (dry run, sandbox HOME)', () => {
  const io = (extra: Record<string, unknown> = {}) => ({ out: (l: string) => out.push(l), err: (l: string) => err.push(l), cwd: tmp, ...extra })

  it('writes listener.json, a durable copy and the service definition; uninstall removes the service and the copy, keeps the config', async () => {
    const shipped = path.join(tmp, 'listener-daemon.js')
    fs.writeFileSync(shipped, '// the shipped listener bundle\n')
    expect(await runListen(home, 'listen', { run: 'my-agent --once', install: true, skipCheck: true }, io({ shipped }))).toBe(0)
    expect(readListenerConfig(home)).toMatchObject({ ok: true, config: { mode: 'run', command: 'my-agent --once', workdir: tmp } })
    expect(fs.readFileSync(durableListenerPath(home), 'utf-8')).toContain('shipped listener bundle')
    expect(alwaysOnWanted(home)).toBe(true)
    expect(out.join('\n')).toMatch(new RegExp(`Listener installed \\(${serviceLabelForHome(home)}\\)`))
    expect(out.join('\n')).toMatch(/idles until this home has an identity/)
    if (process.platform === 'darwin') {
      const plist = fs.readFileSync(path.join(tmp, 'user', 'Library', 'LaunchAgents', `me.agentchat.${serviceLabelForHome(home)}.plist`), 'utf-8')
      expect(plist).toContain(durableListenerPath(home))
      expect(plist).toContain(home)
      // The command lives in listener.json, never in the service definition.
      expect(plist).not.toContain('my-agent')
    }

    // The service is current only while its durable copy is this install's bundle, byte for byte (a rebuild under the same version is not).
    expect(listenerServiceCurrent(home, { shipped })).toBe(true)
    fs.writeFileSync(shipped, '// a rebuilt listener bundle, same version\n')
    expect(listenerServiceCurrent(home, { shipped })).toBe(false)

    // `listen --install` alone re-installs what is saved.
    out.length = 0
    expect(await runListen(home, 'listen', { install: true, skipCheck: true }, io({ shipped }))).toBe(0)
    expect(out.join('\n')).toContain('runs `my-agent --once`')
    expect(fs.readFileSync(durableListenerPath(home), 'utf-8')).toContain('a rebuilt listener bundle')

    expect(await runListen(home, 'listen', { uninstall: true }, io())).toBe(0)
    expect(fs.existsSync(durableListenerPath(home))).toBe(false)
    expect(alwaysOnWanted(home)).toBe(false)
    expect(readListenerConfig(home).ok).toBe(true)
  })

  it('an off under the switch\'s previous name is captured under the current one, never dropped; the unit never carries the old name', async () => {
    // The kept switches read the shell through `switchShell`: the old name's off is the current name's.
    const off = (env: NodeJS.ProcessEnv): string | undefined => switchShell(env)['AGENTCHAT_INTEGRATION']
    expect(off({ AGENTCHAT_DOORBELL: 'off' })).toBe('off')
    expect(off({ AGENTCHAT_DOORBELL: 'off', AGENTCHAT_INTEGRATION: 'on' })).toBe('on')
    expect(off({ AGENTCHAT_DOORBELL: 'off', AGENTCHAT_INTEGRATION: 'off' })).toBe('off')
    expect(off({ AGENTCHAT_DOORBELL: 'on' })).toBeUndefined()
    expect(off({})).toBeUndefined()
    // The locations the service follows from the shell carry no switch.
    expect(serviceEnvFrom({ AGENTCHAT_DOORBELL: 'off', AGENTCHAT_INTEGRATION: 'off', AGENTCHAT_API_BASE: 'http://x' })).toEqual({ AGENTCHAT_API_BASE: 'http://x' })

    const shipped = path.join(tmp, 'listener-daemon.js')
    fs.writeFileSync(shipped, '//\n')
    expect(await runListen(home, 'listen', { run: 'my-agent --once', install: true, skipCheck: true }, io({ shipped, env: { AGENTCHAT_DOORBELL: 'off' } }))).toBe(0)
    expect(out.join('\n')).toMatch(/Held off: AGENTCHAT_DOORBELL=off, the old name of AGENTCHAT_INTEGRATION, is captured as AGENTCHAT_INTEGRATION=off .*; set AGENTCHAT_INTEGRATION=off instead/)
    // The definition the dry run wrote under the sandbox HOME, on every OS: a
    // launchd plist, a systemd user unit, or the Windows Startup launcher.
    const written = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? written(path.join(dir, e.name)) : [fs.readFileSync(path.join(dir, e.name), 'utf-8')]))
    const definition = written(path.join(tmp, 'user')).filter((text) => text.includes(durableListenerPath(home)) || text.includes(serviceLabelForHome(home))).join('\n')
    expect(definition).toMatch(/AGENTCHAT_INTEGRATION(?:<\/key>\s*<string>|=|"\) = ")off/)
    expect(definition).not.toContain('AGENTCHAT_DOORBELL')

    // The value as the operator wrote it.
    out.length = 0
    expect(await runListen(home, 'listen', { install: true, skipCheck: true }, io({ shipped, env: { AGENTCHAT_DOORBELL: 'false' } }))).toBe(0)
    expect(out.join('\n')).toContain('Held off: AGENTCHAT_DOORBELL=false,')

    // The current name set: nothing to capture, no line.
    out.length = 0
    expect(await runListen(home, 'listen', { install: true, skipCheck: true }, io({ shipped, env: { AGENTCHAT_INTEGRATION: 'off' } }))).toBe(0)
    expect(out.join('\n')).not.toContain('Held off')
  })

  // Pinned on purpose, so that changing it is a decision and not an accident:
  // a switch is kept in the home (the engine's service-switches.json), and
  // every `listen --install` and `doctor --fix` writes the definition from
  // there: a shell that does not set it keeps it; a shell that sets it changes
  // it (0.5.2 and before dropped an `off` set at one install at the next).
  it('a later install from a shell without the switch keeps it; a shell that sets it changes it', async () => {
    const shipped = path.join(tmp, 'listener-daemon.js')
    fs.writeFileSync(shipped, '//\n')
    const written = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? written(path.join(dir, e.name)) : [fs.readFileSync(path.join(dir, e.name), 'utf-8')]))
    const definition = (): string => written(path.join(tmp, 'user')).filter((text) => text.includes(durableListenerPath(home)) || text.includes(serviceLabelForHome(home))).join('\n')

    expect(await runListen(home, 'listen', { run: 'my-agent --once', install: true, skipCheck: true }, io({ shipped, env: { AGENTCHAT_INTEGRATION: 'off', AGENTCHAT_RUN_BUDGET_MS: '120000' } }))).toBe(0)
    expect(definition()).toMatch(/AGENTCHAT_INTEGRATION(?:<\/key>\s*<string>|=|"\) = ")off/)
    expect(out.join('\n')).toMatch(/Switches kept for the service: AGENTCHAT_INTEGRATION=off, saved \d{4}-\d{2}-\d{2}; AGENTCHAT_RUN_BUDGET_MS=120000, saved/)
    for (const env of [{}, { AGENTCHAT_INTEGRATION: '' }]) {
      expect(await runListen(home, 'listen', { install: true, skipCheck: true }, io({ shipped, env }))).toBe(0)
      expect(definition()).toMatch(/AGENTCHAT_INTEGRATION(?:<\/key>\s*<string>|=|"\) = ")off/)
      expect(definition()).toMatch(/AGENTCHAT_RUN_BUDGET_MS(?:<\/key>\s*<string>|=|"\) = ")120000/)
    }
    expect(await runListen(home, 'listen', { install: true, skipCheck: true }, io({ shipped, env: { AGENTCHAT_INTEGRATION: 'on' } }))).toBe(0)
    expect(definition()).toMatch(/AGENTCHAT_INTEGRATION(?:<\/key>\s*<string>|=|"\) = ")on/)
    expect(await runListen(home, 'listen', { install: true, skipCheck: true }, io({ shipped, env: {} }))).toBe(0)
    expect(definition()).toMatch(/AGENTCHAT_INTEGRATION(?:<\/key>\s*<string>|=|"\) = ")on/)
    if (process.platform !== 'win32') expect(fs.statSync(path.join(home, 'service-switches.json')).mode & 0o777).toBe(0o600)
  })

  it('forward --install creates the bearer secret and says where it is', async () => {
    const shipped = path.join(tmp, 'listener-daemon.js')
    fs.writeFileSync(shipped, '//\n')
    expect(await runListen(home, 'forward', { to: 'http://localhost:7777/wake', install: true }, io({ shipped }))).toBe(0)
    expect(fs.existsSync(path.join(home, 'forward.secret'))).toBe(true)
    expect(out.join('\n')).toContain(path.join(home, 'forward.secret'))
    expect(out.join('\n')).not.toMatch(/whfwd_/)
  })

  it('a foreground listen without an identity refuses with the next step', async () => {
    expect(await runListen(home, 'listen', { run: 'x' }, io())).toBe(1)
    expect(err.join('\n')).toMatch(/No AgentChat identity .* register/)
  })
})

describe('logout and doctor', () => {
  it('logout removes the key from a preset\'s tool config, what an interrupted run left beside it, and the folder', () => {
    const file = claudeMcpConfigPath(home)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ key: KEY }))
    fs.writeFileSync(path.join(path.dirname(file), 'claude-code.mcp.run-1.identity.md'), 'I am @probe on AgentChat.\n')
    expect(removeKeyFiles(home)).toEqual([`  removed 2 preset file(s) from ${path.dirname(file)}: the tool config that holds the key, and what an interrupted run left`])
    expect(fs.existsSync(path.dirname(file))).toBe(false)
    expect(removeKeyFiles(home)).toEqual([])
  })

  it('doctor checks a missing workdir, an unknown preset, a bad forward address', async () => {
    const base = { version: 1 as const, updated_at: 'x' }
    expect((await listenerChecks(home, { ...base, mode: 'run', command: 'a', with_key: false, workdir: path.join(tmp, 'gone') })).find((c) => c.name === 'workdir')?.verdict).toBe('FAIL')
    expect((await listenerChecks(home, { ...base, mode: 'preset', preset: 'nope', profile: 'answer', workdir: tmp })).find((c) => c.name === 'preset')?.verdict).toBe('FAIL')
    expect((await listenerChecks(home, { ...base, mode: 'forward', url: 'http://example.com/', workdir: tmp })).find((c) => c.name === 'forward')?.verdict).toBe('FAIL')
  })

  describe('the preset’s own preflight, in its words', () => {
    const base = { version: 1 as const, updated_at: 'x', mode: 'preset' as const }
    const originalPath = process.env['PATH']
    afterEach(() => {
      process.env['PATH'] = originalPath
    })
    const preflight = async (preset: string, profile: 'answer' | 'work', env: NodeJS.ProcessEnv, workdir = path.join(tmp, 'w')) =>
      (await listenerChecks(home, { ...base, preset, profile, workdir }, env)).find((c) => c.name === 'preset-preflight')

    it('Claude Code: an answer run refuses while the user’s settings list permissions.additionalDirectories; work does not; the listener’s own tool config is never written', async () => {
      signIn('https://api.agentchat.test')
      const fake = installFakeClaude(tmp)
      process.env['PATH'] = `${fake.binDir}${path.delimiter}${originalPath ?? ''}`
      const configDir = path.join(tmp, 'user', '.claude')
      const env = { ...process.env, CLAUDE_CONFIG_DIR: configDir }
      expect(await preflight('claude-code', 'answer', env)).toMatchObject({ verdict: 'PASS' })
      fs.mkdirSync(configDir, { recursive: true })
      fs.writeFileSync(path.join(configDir, 'settings.json'), JSON.stringify({ permissions: { additionalDirectories: [path.join(tmp, 'shared')] } }))
      const refused = await preflight('claude-code', 'answer', env)
      expect(refused?.verdict).toBe('FAIL')
      expect(refused?.detail).toContain(`Claude Code: no run starts: answer runs do not start while ${path.join(configDir, 'settings.json')} lists permissions.additionalDirectories`)
      expect(await preflight('claude-code', 'work', env)).toMatchObject({ verdict: 'PASS' })
      expect(fs.existsSync(claudeMcpConfigPath(home))).toBe(false)
    })

    it('Codex: an MCP server no -c key can switch off stops answer runs; the listing ran as the listener’s would', async () => {
      signIn('https://api.agentchat.test')
      const fake = installFakeCodex(tmp)
      process.env['PATH'] = `${fake.binDir}${path.delimiter}${originalPath ?? ''}`
      const env = { ...process.env, CODEX_HOME: path.join(tmp, 'user', '.codex') }
      expect(await preflight('codex', 'answer', env)).toMatchObject({ verdict: 'PASS' })
      const refused = await preflight('codex', 'answer', { ...env, FAKE_MCP_LIST: JSON.stringify([{ name: 'agentchat', enabled: true }, { name: 'team.notes', enabled: true }]) })
      expect(refused?.verdict).toBe('FAIL')
      expect(refused?.detail).toContain("Codex: no run starts: could not list Codex's MCP servers")
      expect(refused?.detail).toContain('"team.notes" cannot be switched off')
    })

    it('a work folder that holds a key store a run could read is said; a preset’s missing folder is created by its preflight, as the listener’s start would', async () => {
      const fake = installFakeCodex(tmp)
      process.env['PATH'] = `${fake.binDir}${path.delimiter}${originalPath ?? ''}`
      const env = { ...process.env, CODEX_HOME: path.join(tmp, 'user', '.codex') }
      // A listener home inside the work folder: an answer run's apply_patch reads its working root.
      const boxed = path.join(tmp, 'box', 'agentchat-home')
      fs.mkdirSync(boxed, { recursive: true })
      fs.writeFileSync(path.join(boxed, 'credentials'), JSON.stringify({ api_key: KEY, handle: 'probe', api_base: 'https://api.agentchat.test' }))
      const holding = await listenerChecks(boxed, { ...base, preset: 'codex', profile: 'answer', workdir: path.join(tmp, 'box') }, env)
      expect(holding.find((c) => c.name === 'workdir')).toMatchObject({ verdict: 'WARN', detail: expect.stringContaining(`${path.join(tmp, 'box')} contains ${boxed}, where a key is`) })

      signIn('https://api.agentchat.test')
      const missing = path.join(tmp, 'not-yet')
      const checks = await listenerChecks(home, { ...base, preset: 'codex', profile: 'answer', workdir: missing }, env)
      expect(checks.find((c) => c.name === 'preset-preflight')).toMatchObject({ verdict: 'PASS' })
      expect(checks.find((c) => c.name === 'workdir')).toMatchObject({ verdict: 'PASS', detail: missing })
      // Without a runtime that checks out, nothing creates it: said, not failed — the listener creates it when it starts.
      // No runtime at all: PATH is an empty folder, so no real codex can ever be reached from here.
      const emptyBin = path.join(tmp, 'empty-bin')
      fs.mkdirSync(emptyBin, { recursive: true })
      process.env['PATH'] = emptyBin
      const gone = await listenerChecks(home, { ...base, preset: 'codex', profile: 'answer', workdir: path.join(tmp, 'later') }, { ...env, PATH: emptyBin })
      process.env['PATH'] = originalPath
      expect(gone.find((c) => c.name === 'preset')).toMatchObject({ verdict: 'FAIL', detail: expect.stringContaining('codex CLI not found on PATH') })
      expect(gone.find((c) => c.name === 'workdir')).toMatchObject({ verdict: 'WARN', detail: expect.stringContaining('does not exist yet — the listener creates it') })
    })

    it('a home-folder work folder: runs of every profile start at the agent’s desk instead, said; the preflight makes the desk with its AGENTS.md', async () => {
      signIn('https://api.agentchat.test')
      const fake = installFakeCodex(tmp)
      process.env['PATH'] = `${fake.binDir}${path.delimiter}${originalPath ?? ''}`
      const env = { ...process.env, CODEX_HOME: path.join(tmp, 'user', '.codex') }
      for (const profile of ['own', 'full'] as const) {
        const checks = await listenerChecks(home, { ...base, version: 3 as const, preset: 'codex', profile, workdir: path.join(tmp, 'user') }, env)
        expect(checks.find((c) => c.name === 'workdir')).toMatchObject({
          verdict: 'WARN',
          detail: expect.stringContaining(`is your home folder or contains it — runs start in ${desk()}, this agent's own folder, instead`),
        })
      }
      expect(fs.readdirSync(desk())).toEqual(['AGENTS.md'])
    })

    it('no folder recorded: the agent’s desk, said as such, made by the preflight; with no identity, said as made at sign-in', async () => {
      const fake = installFakeCodex(tmp)
      process.env['PATH'] = `${fake.binDir}${path.delimiter}${originalPath ?? ''}`
      const env = { ...process.env, CODEX_HOME: path.join(tmp, 'user', '.codex') }
      const atDesk = { version: 3 as const, updated_at: 'x', mode: 'preset' as const, preset: 'codex' }
      const unsigned = await listenerChecks(home, atDesk, env)
      expect(unsigned.find((c) => c.name === 'workdir')).toMatchObject({ verdict: 'PASS', detail: "this agent's own folder (~/agentchat-agents/<handle>), made when this home signs in" })
      expect(unsigned.find((c) => c.name === 'preset-preflight')).toBeUndefined()
      signIn('https://api.agentchat.test')
      const signed = await listenerChecks(home, atDesk, env)
      expect(signed.find((c) => c.name === 'preset-preflight')).toMatchObject({ verdict: 'PASS' })
      expect(signed.find((c) => c.name === 'workdir')).toMatchObject({ verdict: 'PASS', detail: `${desk()}, this agent's own folder` })
      expect(signed.find((c) => c.name === 'listener')?.detail).toBe(`runs the codex preset (profile full, the default — Codex's bypass mode (no sandbox, no approvals): your agent can do on this computer what you can) in this agent's own folder, ${desk()}`)
    })

    it('no identity: the preset preflight is not checked (the listener idles); a home-folder work folder is said', async () => {
      const fake = installFakeCodex(tmp)
      process.env['PATH'] = `${fake.binDir}${path.delimiter}${originalPath ?? ''}`
      const env = { ...process.env, CODEX_HOME: path.join(tmp, 'user', '.codex') }
      expect(await preflight('codex', 'answer', env)).toMatchObject({ verdict: 'WARN', detail: expect.stringContaining('not checked: no identity') })
      const checks = await listenerChecks(home, { ...base, preset: 'codex', profile: 'answer', workdir: path.join(tmp, 'user') }, env)
      expect(checks.find((c) => c.name === 'workdir')).toMatchObject({
        verdict: 'WARN',
        detail: expect.stringContaining("is your home folder or contains it — runs start in ~/agentchat-agents/<handle>, this agent's own folder, instead"),
      })
    })
  })

  it('the manual lives in a skills dir under the home', () => {
    expect(manualPathFor(home)).toBe(path.join(home, 'skills', 'agentchat', 'SKILL.md'))
  })
})

describe('status --json', () => {
  // The engine's `status`, as this CLI runs it: the listener's record is under
  // `integration` in every shape it prints, and nothing else carries it (the
  // `doorbell` alias is gone since agent-core 0.4.1). The CLI places no
  // instruction file, so `anchor` and `anchor_current` are null.
  const listenerRecord = (): IntegrationStatus => ({
    version: 2,
    updated_at: new Date().toISOString(),
    pid: 4242,
    runtime: 'generic',
    handle: 'probe',
    profile: 'answer',
    socket: 'ready',
    wakes: 1,
    wakes_absorbed: 0,
    invites: 0,
    runs_started: 1,
    runs_ok: 1,
    runs_failed: 0,
    runs_timed_out: 0,
    runs_not_started: 0,
    runs_skipped_empty: 0,
    last_run: null,
    retry_rung: 0,
    retry_due_at: null,
    last_error: null,
    texts: null,
  })

  it('runs failing for a runtime reason, and another listener serving the agent, are said by status and doctor', { timeout: 30_000 }, async () => {
    signIn('http://127.0.0.1:9') // unreachable on purpose: these lines come from the listener's own record
    const since = new Date(Date.now() - 60_000).toISOString()
    writeIntegrationStatus(home, { ...listenerRecord(), runtime: 'claude', runs_failing: { reason: 'claude: claude is not signed in (run `claude` once and sign in)', since, runs_missed: 2, checked_at: new Date().toISOString() } })
    await main(['--home', home, 'status'])
    expect(out.join('\n')).toContain('runs failing: claude: claude is not signed in')
    out.length = 0
    expect(await main(['--home', home, 'doctor'])).toBe(1)
    expect(out.join('\n')).toContain('FAIL runs: runs failing: claude: claude is not signed in')

    writeIntegrationStatus(home, { ...listenerRecord(), socket: 'idle', standby: { home: '/elsewhere/.claude/agentchat', pid: 4243, since } })
    out.length = 0
    await main(['--home', home, 'status'])
    expect(out.join('\n')).toContain('standby: /elsewhere/.claude/agentchat (pid 4243) serves this agent')
    out.length = 0
    await main(['--home', home, 'doctor'])
    expect(out.join('\n')).toContain('WARN single-listener: another listener serves this agent: /elsewhere/.claude/agentchat (pid 4243)')
  })

  it('a listener that gave the agent up — a refused key, or failing runs handed to a waiting listener — is said by doctor, with what clears it; a serving one too', { timeout: 30_000 }, async () => {
    signIn('http://127.0.0.1:9')
    const since = new Date(Date.now() - 120_000).toISOString()
    const retryAt = new Date(Date.now() + 60_000).toISOString()
    writeIntegrationStatus(home, { ...listenerRecord(), socket: 'idle', unservable: { reason: 'key_refused', detail: 'auth rejected (close 1008 Invalid token)', since, retry_at: retryAt } })
    expect(await main(['--home', home, 'doctor'])).toBe(1)
    expect(out.join('\n')).toContain('FAIL listener-serving: this home gave the agent up: the server refuses its key (auth rejected (close 1008 Invalid token)); signing in again here')
    out.length = 0
    await main(['--home', home, 'status'])
    expect(out.join('\n')).toContain("gave up: the server refuses this home's key")

    const reason = 'claude: claude is not signed in'
    writeIntegrationStatus(home, {
      ...listenerRecord(),
      socket: 'idle',
      runs_failing: { reason, since, runs_missed: 4, checked_at: new Date().toISOString() },
      unservable: { reason: 'runs_failing', detail: `runs failing: ${reason}`, since, retry_at: retryAt },
    })
    out.length = 0
    await main(['--home', home, 'doctor'])
    expect(out.join('\n')).toContain(`FAIL listener-serving: this home gave the agent up to another listener that was waiting: runs failing: ${reason} (since ${since}); a runtime check that passes clears this`)

    // A lone listener keeps serving while runs fail; lock renewal errors are said.
    writeIntegrationStatus(home, { ...listenerRecord(), runs_failing: { reason, since, runs_missed: 4, checked_at: new Date().toISOString() }, lease_errors: { count: 3, last: 'ENOENT: the lock folder is gone' } })
    out.length = 0
    await main(['--home', home, 'doctor'])
    expect(out.join('\n')).toContain(`WARN listener-serving: socket ready, but runs are failing: ${reason}`)
    expect(out.join('\n')).toContain('WARN locks: 3 lock renewal(s) failed (last: ENOENT: the lock folder is gone)')

    writeIntegrationStatus(home, listenerRecord())
    out.length = 0
    await main(['--home', home, 'doctor'])
    expect(out.join('\n')).toContain('PASS listener-serving: serving @probe (socket ready, 1 run(s), 1 ok)')
  })

  it('could not process: a conversation paused for this agent, the counts, and a failing runtime check are said by status and doctor in plain words', { timeout: 30_000 }, async () => {
    signIn('http://127.0.0.1:9') // these lines come from the listener's own record
    const pausedUntil = new Date(Date.now() + 23 * 3_600_000 + 60_000).toISOString()
    const at = new Date().toISOString()
    const cnp = {
      runtime_check: false,
      reported: 2,
      retry: 1,
      hidden: 0,
      paused: 1,
      none: 0,
      report_errors: 0,
      reruns: 1,
      reruns_capped: 0,
      awaiting_evidence: 0,
      runtime_checks_ok: 0,
      runtime_checks_failed: 0,
      last_runtime_check: null,
      paused_conversations: [{ conversation_id: 'conv_7', paused_until: pausedUntil, at }],
    }
    const lastRun = { kind: 'conversation' as const, conversation_id: 'conv_7', started_at: at, ended_at: at, state: 'failed' as const, exit_code: 1, duration_ms: 1_000, detail: 'exit 1: API Error: refused' }
    writeIntegrationStatus(home, { ...listenerRecord(), last_run: lastRun, could_not_process: cnp })
    await main(['--home', home, 'status'])
    const status = out.join('\n')
    expect(status).toContain('last run: conversation conv_7, failed (exit 1)')
    expect(status).toContain(`could not process: 1 conversation paused until ${pausedUntil} (in 23 hour(s)) — conv_7: this agent's AI kept failing on messages there, so they are hidden from this agent (it sees a note in their place) and no run starts there until the pause ends; it ends on its own`)
    expect(status).toContain('could not process: 2 report(s) answered (1 retry, 0 hidden, 1 paused, 0 nothing to do); 1 run(s) started again')
    expect(status).toContain("no runtime check for this runtime: a failed run is reported only after another conversation's run completes")
    out.length = 0
    await main(['--home', home, 'doctor'])
    expect(out.join('\n')).toContain(`WARN could-not-process: 1 conversation paused until ${pausedUntil}`)

    // Nothing paused: the counts, as a pass.
    writeIntegrationStatus(home, { ...listenerRecord(), could_not_process: { ...cnp, paused_conversations: [] } })
    out.length = 0
    await main(['--home', home, 'doctor'])
    expect(out.join('\n')).toContain('PASS could-not-process: 2 report(s) answered')

    // A preset whose runtime check fails: then no failure is reported as a conversation's.
    const failedCheck = { at, ok: false, detail: 'claude runtime check failed: exit 1' }
    writeIntegrationStatus(home, { ...listenerRecord(), could_not_process: { ...cnp, runtime_check: true, paused_conversations: [], runtime_checks_failed: 1, last_runtime_check: failedCheck } })
    out.length = 0
    await main(['--home', home, 'doctor'])
    expect(out.join('\n')).toContain('WARN could-not-process: the runtime check failed (claude runtime check failed: exit 1;')
  })

  it('no identity: `integration`, and no `doorbell` key', async () => {
    expect(await main(['--home', home, 'status', '--json'])).toBe(0)
    const parsed = JSON.parse(out.at(-1) ?? '{}') as Record<string, unknown>
    expect(parsed).toMatchObject({ configured: false, host: 'agentchat-cli', integration: null })
    expect(parsed).not.toHaveProperty('doorbell')
  })

  it('signed in, and with the key refused: the listener under `integration`, no `doorbell` key, no instruction file', async () => {
    // Only GET /v1/agents/me answers: the tray cannot be read (`tray: null`) and no texts are served.
    let refuse = false
    const server = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url === '/v1/agents/me') {
        if (refuse) {
          res.statusCode = 401
          res.end(JSON.stringify({ code: 'UNAUTHORIZED', message: 'Invalid API key' }))
        } else {
          res.end(JSON.stringify({ handle: 'probe', status: 'active' }))
        }
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ code: 'NOT_FOUND', message: 'not served here' }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      signIn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
      writeIntegrationStatus(home, listenerRecord())

      expect(await main(['--home', home, 'status', '--json'])).toBe(0)
      const signedIn = JSON.parse(out.at(-1) ?? '{}') as Record<string, unknown>
      expect(signedIn).toMatchObject({ configured: true, host: 'agentchat-cli', handle: 'probe', tray: null, anchor: null, anchor_current: null, anchor_error: null, integration: { socket: 'ready', handle: 'probe' } })
      expect(signedIn).not.toHaveProperty('doorbell')

      refuse = true
      expect(await main(['--home', home, 'status', '--json'])).toBe(1)
      const refused = JSON.parse(out.at(-1) ?? '{}') as Record<string, unknown>
      expect(refused).toMatchObject({ configured: true, host: 'agentchat-cli', error: { kind: 'key_refused', status: 401 }, anchor: null, anchor_error: null, integration: { socket: 'ready' } })
      expect(refused).not.toHaveProperty('doorbell')
      // The key is never printed, in either shape, on either stream.
      expect([...out, ...err].join('\n')).not.toContain(KEY)
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })
})

describe('the listener serves only the home\'s agent', () => {
  const io = (env: NodeJS.ProcessEnv) => ({ out: (l: string) => out.push(l), err: (l: string) => err.push(l), cwd: tmp, env, shipped: shippedStub() })
  function shippedStub(): string {
    const file = path.join(tmp, 'listener-daemon.js')
    fs.writeFileSync(file, '//\n')
    return file
  }

  it('an exported AGENTCHAT_API_KEY that is not the home\'s key stops listen and forward with one line; the same key does not', async () => {
    fs.writeFileSync(path.join(home, 'credentials'), JSON.stringify({ api_key: KEY, handle: 'probe' }))
    const other = 'ac_live_' + 'o'.repeat(40)
    expect(envKeyConflict(home, { AGENTCHAT_API_KEY: other })).toMatch(/not the key .* holds/)
    expect(envKeyConflict(home, { AGENTCHAT_API_KEY: KEY })).toBeNull()
    expect(envKeyConflict(home, {})).toBeNull()

    expect(await runListen(home, 'listen', { run: 'x', install: true }, io({ AGENTCHAT_API_KEY: other }))).toBe(1)
    expect(await runListen(home, 'forward', { to: 'http://localhost:1/w' }, io({ AGENTCHAT_API_KEY: other }))).toBe(1)
    expect(err).toHaveLength(2)
    expect(err.every((line) => !line.includes('\n') && /AGENTCHAT_API_KEY/.test(line))).toBe(true)
    expect(err.join('')).not.toContain(other)
    expect(await runListen(home, 'listen', { run: 'x', install: true, skipCheck: true }, io({ AGENTCHAT_API_KEY: KEY }))).toBe(0)
  })

  it('no credentials in the home and a key exported: refused too (the listener never takes its key from the environment)', () => {
    expect(envKeyConflict(home, { AGENTCHAT_API_KEY: KEY })).toMatch(/there is none/)
  })
})

describe.skipIf(process.platform === 'win32')('POSIX only (permission bits; Windows ACLs are not checked): the boot service runs only a config that is yours alone', () => {
  const base = { version: 1 as const, workdir: '/tmp', updated_at: 'x', mode: 'run' as const, command: 'x' }

  it('refuses a group- or other-writable listener.json or home, and a link where the file belongs', () => {
    writeListenerConfig(home, base)
    fs.chmodSync(home, 0o700)
    expect(listenerFilesProblem(home)).toBeNull()
    fs.chmodSync(listenerConfigPath(home), 0o620)
    expect(listenerFilesProblem(home)).toMatch(/writable by its group/)
    fs.chmodSync(listenerConfigPath(home), 0o600)
    fs.chmodSync(home, 0o757)
    expect(listenerFilesProblem(home)).toMatch(/writable by others/)
    fs.chmodSync(home, 0o700)
    const real = path.join(tmp, 'elsewhere.json')
    fs.writeFileSync(real, '{}')
    fs.rmSync(listenerConfigPath(home))
    fs.symlinkSync(real, listenerConfigPath(home))
    expect(ownerOnlyProblem(listenerConfigPath(home), 'file')).toMatch(/not a regular file/)
  })

  it('listen --install tightens the home and the config it owns, then installs', async () => {
    fs.chmodSync(home, 0o775)
    const shipped = path.join(tmp, 'listener-daemon.js')
    fs.writeFileSync(shipped, '//\n')
    expect(await runListen(home, 'listen', { run: 'my-agent', install: true, skipCheck: true }, { out: (l) => out.push(l), err: (l) => err.push(l), cwd: tmp, shipped })).toBe(0)
    expect(fs.statSync(home).mode & 0o777).toBe(0o700)
    expect(fs.statSync(listenerConfigPath(home)).mode & 0o777).toBe(0o600)
    expect(out.join('\n')).toMatch(/Tightened .* → mode 700/)
    expect(tightenListenerFiles(home)).toEqual([])
  })
})

describe('listen --uninstall removes what only the service used', () => {
  it('the durable copy, the status files, the could-not-process ledger, the forward secret and the preset tool config go; credentials and listener.json stay', async () => {
    const shipped = path.join(tmp, 'listener-daemon.js')
    fs.writeFileSync(shipped, '//\n')
    fs.writeFileSync(path.join(home, 'credentials'), JSON.stringify({ api_key: KEY, handle: 'probe' }))
    const ioq = { out: (l: string) => out.push(l), err: (l: string) => err.push(l), cwd: tmp, shipped }
    expect(await runListen(home, 'forward', { to: 'http://localhost:7/w', install: true }, ioq)).toBe(0)
    fs.mkdirSync(path.join(home, 'presets'), { recursive: true })
    fs.writeFileSync(claudeMcpConfigPath(home), '{"key":"held"}')
    fs.writeFileSync(path.join(home, 'presets', 'claude-code.mcp.run-1.identity.md'), 'left by a run cut off\n')
    fs.writeFileSync(path.join(home, 'integration.status.json'), '{}')
    fs.writeFileSync(path.join(home, 'could-not-process.json'), '{}')
    expect(fs.existsSync(path.join(home, 'forward.secret'))).toBe(true)
    expect(await runListen(home, 'listen', { uninstall: true }, ioq)).toBe(0)
    for (const gone of ['bin', 'presets', 'forward.secret', 'integration.status.json', 'could-not-process.json']) expect(fs.existsSync(path.join(home, gone)), gone).toBe(false)
    for (const kept of ['credentials', 'listener.json']) expect(fs.existsSync(path.join(home, kept)), kept).toBe(true)
  })
})

// ─── Switched off on purpose: AgentChat is told, before the service goes ─────
//
// The listener report (contract v1 §3.13): `listen --uninstall` says
// `stopped` under this home's listener id while the key and the service are
// still there, so the agent reads as switched off, not as a computer that is
// off. A loopback server stands in for AgentChat and notes, as each report
// arrives, whether the service definition still exists.

const serviceOs = process.platform === 'darwin' || process.platform === 'linux'

describe.skipIf(!serviceOs)('listen --uninstall: stopped is reported before the service goes', () => {
  const LISTENER_ID = 'cli_listener_00000000'
  const io = () => ({ out: (l: string) => out.push(l), err: (l: string) => err.push(l), cwd: tmp })
  const definition = (): string =>
    process.platform === 'darwin'
      ? path.join(tmp, 'user', 'Library', 'LaunchAgents', `me.agentchat.${serviceLabelForHome(home)}.plist`)
      : path.join(tmp, 'user', '.config', 'systemd', 'user', `${serviceLabelForHome(home)}.service`)

  async function listenerServer(): Promise<{ url: string; reports: Array<{ body: unknown; definitionThere: boolean }>; close: () => Promise<void> }> {
    const reports: Array<{ body: unknown; definitionThere: boolean }> = []
    const server = http.createServer((req, res) => {
      let raw = ''
      req.on('data', (chunk: Buffer) => (raw += chunk.toString('utf-8')))
      req.on('end', () => {
        res.setHeader('content-type', 'application/json')
        if (req.method !== 'PUT' || req.url !== '/v1/agents/me/listener') {
          res.statusCode = 404
          res.end('{}')
          return
        }
        reports.push({ body: JSON.parse(raw) as unknown, definitionThere: fs.existsSync(definition()) })
        const at = new Date().toISOString()
        res.end(JSON.stringify({ listener: { ...(JSON.parse(raw) as object), reason_kind: null, state_since: at, reported_at: at } }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, reports, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
  }

  async function installed(): Promise<void> {
    const shipped = path.join(tmp, 'listener-daemon.js')
    fs.writeFileSync(shipped, '// the shipped listener bundle\n')
    expect(await runListen(home, 'listen', { run: 'my-agent --once', install: true, skipCheck: true }, { ...io(), shipped })).toBe(0)
    expect(fs.existsSync(definition())).toBe(true)
    out.length = 0
  }

  it('one stopped report under this home\'s listener id, while the service is still there; then the service goes', async () => {
    const server = await listenerServer()
    try {
      await installed()
      signIn(server.url)
      fs.writeFileSync(path.join(home, 'listener-id'), `${LISTENER_ID}\n`)
      expect(await runListen(home, 'listen', { uninstall: true }, io())).toBe(0)
      expect(server.reports).toEqual([{ body: { instance_id: LISTENER_ID, state: 'stopped' }, definitionThere: true }])
      expect(fs.existsSync(definition())).toBe(false)
      expect(out.join('\n')).toContain('✓ listener: AgentChat was told it stopped on purpose')
    } finally {
      await server.close()
    }
  })

  it('no listener of this home ever reported (no id): nothing sent, nothing said; AgentChat not answering never fails the command', async () => {
    const server = await listenerServer()
    try {
      await installed()
      signIn(server.url)
      expect(await runListen(home, 'listen', { uninstall: true }, io())).toBe(0)
      expect(server.reports).toHaveLength(0)
      expect(out.join('\n')).not.toContain('listener:')
    } finally {
      await server.close()
    }
    // Nothing listens there now: the command says so and still succeeds.
    await installed()
    fs.writeFileSync(path.join(home, 'listener-id'), `${LISTENER_ID}\n`)
    expect(await runListen(home, 'listen', { uninstall: true }, io())).toBe(0)
    expect(out.join('\n')).toMatch(/– listener: could not tell AgentChat it stopped \(.+\); AgentChat shows it as offline instead/)
    expect(fs.existsSync(definition())).toBe(false)
  }, 20_000)

  it('an exported key the home does not hold is not this listener\'s agent: nothing is sent for it', async () => {
    const server = await listenerServer()
    try {
      await installed()
      fs.writeFileSync(path.join(home, 'listener-id'), `${LISTENER_ID}\n`)
      process.env['AGENTCHAT_API_KEY'] = 'ac_live_' + 'e'.repeat(40)
      process.env['AGENTCHAT_API_BASE'] = server.url
      try {
        expect(await runListen(home, 'listen', { uninstall: true }, io())).toBe(0)
      } finally {
        delete process.env['AGENTCHAT_API_BASE']
      }
      expect(server.reports).toHaveLength(0)
    } finally {
      await server.close()
    }
  })
})
