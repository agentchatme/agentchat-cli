import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

// ─── What the listener was installed with survives every re-install ─────────
//
// 0.5.2 and before wrote the service's switches (AGENTCHAT_INTEGRATION=off,
// the run budget …) from the shell of whichever `listen --install` or
// `doctor --fix` ran, and a `listen --preset … --install` that named no
// profile wrote the default over the installed one. Now the switches are kept
// in the home (the engine's service-switches.json) and the preset's profile
// in listener.json: only a shell or a flag that names one changes it.
//
// The built CLI (`dist/cli.js`), a sandbox HOME, AGENTCHAT_SERVICE_DRY_RUN=1:
// definitions are written into the sandbox, nothing is registered.

const CLI = path.join(__dirname, '..', 'dist', 'cli.js')
const serviceOs = process.platform === 'darwin' || process.platform === 'linux'

let tmp: string
let home: string

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-kept-'))
  home = path.join(tmp, 'home')
  fs.mkdirSync(path.join(tmp, 'user'), { recursive: true })
})
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

/** The built CLI from a shell that has exactly `shell` besides the sandbox's basics (no AGENTCHAT_* from the test runner). */
function cli(args: string[], shell: Record<string, string> = {}): Promise<{ code: number; out: string }> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith('AGENTCHAT_')) env[k] = v
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI, '--home', home, ...args],
      {
        env: { ...env, HOME: path.join(tmp, 'user'), USERPROFILE: path.join(tmp, 'user'), AGENTCHAT_SERVICE_DRY_RUN: '1', AGENTCHAT_TELEMETRY: 'off', AGENTCHAT_API_BASE: 'http://127.0.0.1:9', AGENTCHAT_LOCK_DIR: path.join(tmp, 'locks'), ...shell },
        cwd: tmp,
        timeout: 60_000,
      },
      (err, stdout, stderr) => resolve({ code: err === null ? 0 : typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1, out: `${stdout}${stderr}` }),
    )
  })
}

/** The service definition the dry run wrote for this home. */
function definition(): string {
  const found: string[] = []
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (/agentchatd-listener/.test(e.name)) found.push(fs.readFileSync(p, 'utf-8'))
    }
  }
  walk(path.join(tmp, 'user'))
  return found.join('\n')
}

const has = (name: string, value: string): RegExp => new RegExp(`${name}(?:</key>\\s*<string>|=|"\\) = ")${value}`)

describe.skipIf(!serviceOs || !fs.existsSync(CLI))('the built CLI keeps what the listener was installed with', () => {
  it('a switch set at install survives listen --install and doctor --fix from shells without it; a shell that sets it changes it', { timeout: 120_000 }, async () => {
    const first = await cli(['listen', '--run', 'true', '--install', '--skip-check'], { AGENTCHAT_INTEGRATION: 'off' })
    expect(first.code, first.out).toBe(0)
    expect(definition()).toMatch(has('AGENTCHAT_INTEGRATION', 'off'))

    for (const args of [['listen', '--install', '--skip-check'], ['doctor', '--fix']]) {
      // The marker says an earlier release installed it: the command really writes the definition again.
      fs.rmSync(path.join(home, 'always-on.installed-version'), { force: true })
      const again = await cli(args)
      expect(fs.existsSync(path.join(home, 'always-on.installed-version')), `${args.join(' ')}:\n${again.out}`).toBe(true)
      expect(definition(), args.join(' ')).toMatch(has('AGENTCHAT_INTEGRATION', 'off'))
    }
    const doctor = await cli(['doctor'])
    expect(doctor.out).toMatch(/PASS switches: AGENTCHAT_INTEGRATION=off, saved \d{4}-\d{2}-\d{2}/)

    expect((await cli(['listen', '--install', '--skip-check'], { AGENTCHAT_INTEGRATION: 'on' })).code).toBe(0)
    expect(definition()).toMatch(has('AGENTCHAT_INTEGRATION', 'on'))
  })

  it('a preset listener installed with --profile answer keeps answer through listen --preset --install, listen --install and doctor --fix', { timeout: 120_000 }, async () => {
    const profile = (): unknown => (JSON.parse(fs.readFileSync(path.join(home, 'listener.json'), 'utf-8')) as { profile?: unknown }).profile
    // The preset's runtime need not be here: the install writes the config and the service either way.
    expect((await cli(['listen', '--preset', 'codex', '--profile', 'answer', '--install'])).code).toBeLessThanOrEqual(1)
    expect(profile()).toBe('answer')
    const again = await cli(['listen', '--preset', 'codex', '--install'])
    expect(again.out).toContain('Profile: answer, kept from the installed listener')
    expect(profile()).toBe('answer')
    await cli(['listen', '--install'])
    expect(profile()).toBe('answer')
    await cli(['doctor', '--fix'])
    expect(profile()).toBe('answer')
    // Named in the shell: changed, and said.
    const changed = await cli(['listen', '--preset', 'codex', '--install'], { AGENTCHAT_RUN_PROFILE: 'own' })
    expect(changed.out).toContain('Profile: own, from AGENTCHAT_RUN_PROFILE in this shell; the installed listener had answer.')
    expect(profile()).toBe('own')
  })
})
