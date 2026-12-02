import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { INTEGRATION_ENV, INTEGRATION_ENV_LEGACY, integrationDisabledBy, MANUAL_FILENAME, MANUAL_SKILL_NAME, serviceLabelFor, type IntegrationClient } from '@agentchatme/agent-core'
import { VERSION } from './version.js'

// ─── The only file of the `agentchat` CLI that knows where things are ───────
//
// The CLI is a front door like an integration: it knows its own identity home
// and nothing else's. It imports the engine (@agentchatme/agent-core) only
// through that package's public entry points (`tests/engine-boundary.test.ts`).
//
// The identity home: `--home <dir>`, else `AGENTCHAT_HOME`, else
// `~/.agentchat` — the same home and the same `credentials` format the stdio
// MCP server (`@agentchatme/mcp`) reads, so one sign-in serves both.

/** This package (what `npx -y <package>` names). */
export const CLI_PACKAGE = '@agentchatme/cli'
export const CLI_BIN = 'agentchat'
/** How the CLI names itself to the server (client identity on requests and the socket). */
export const CLI_CLIENT_NAME = 'agentchat-cli'
export const HOME_ENV = 'AGENTCHAT_HOME'

/** The served texts' runtime for a command we know nothing about: bare tool names, as plain MCP clients see them. */
const GENERIC = 'generic'

export function cliClient(runtime: IntegrationClient['runtime'] = GENERIC): IntegrationClient {
  return { runtime, version: VERSION, name: CLI_CLIENT_NAME }
}

export function defaultHome(): string {
  return path.join(os.homedir(), '.agentchat')
}

/** `--home`, else `AGENTCHAT_HOME`, else `~/.agentchat`. Resolved to an absolute path. */
export function resolveHome(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const fromFlag = flag?.trim()
  if (fromFlag !== undefined && fromFlag.length > 0) return path.resolve(fromFlag)
  const fromEnv = env[HOME_ENV]?.trim()
  if (fromEnv !== undefined && fromEnv.length > 0) return path.resolve(fromEnv)
  return defaultHome()
}

/** Exactly what a user types to reach this CLI: `agentchat` when installed, the npx form when run through npx. */
export function invocation(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['AGENTCHAT_CLI_NAME']?.trim()
  if (override !== undefined && override.length > 0) return override
  return env['npm_command'] === 'exec' ? `npx -y ${CLI_PACKAGE}` : CLI_BIN
}

/** One argument as the platform's shell takes it: bare when plain, else quoted. Never a key: only paths pass through here. */
export function shellArg(value: string, platform: NodeJS.Platform = process.platform): string {
  if (/^[A-Za-z0-9@%+=:,./_~-]+$/.test(value)) return value
  if (platform === 'win32') return `"${value.replace(/"/g, '""')}"`
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * What a user types to reach THIS home: `invocation()`, plus `--home <dir>`
 * unless the home is `~/.agentchat` and a bare command reaches it too (no
 * `AGENTCHAT_HOME` pointing elsewhere). Every command the CLI prints next is
 * built on it: a printed `register --code`, `status` or `logout` without the
 * home acts on whatever a bare command resolves to — another agent, whose
 * only key a printed `logout` would delete (found in testing).
 */
export function invocationFor(home: string, env: NodeJS.ProcessEnv = process.env): string {
  const base = invocation(env)
  const target = path.resolve(home)
  const bare = resolveHome(undefined, env)
  return target === path.resolve(defaultHome()) && bare === target ? base : `${base} --home ${shellArg(target)}`
}

/** The served manual, kept current here (`<home>/skills/agentchat/SKILL.md`): a skills dir an owner can point a runtime at. */
export function manualPathFor(home: string): string {
  return path.join(home, 'skills', MANUAL_SKILL_NAME, MANUAL_FILENAME)
}

export const SERVICE_BASE_LABEL = 'agentchatd-listener'

/** One service per identity home: the plain label for `~/.agentchat`, a hashed one for any other. */
export function serviceLabelForHome(home: string): string {
  return serviceLabelFor(SERVICE_BASE_LABEL, home, defaultHome())
}

/** The durable copy of the listener the service runs — outside any npx cache. */
export function durableListenerPath(home: string): string {
  return path.join(home, 'bin', 'agentchat-listener.mjs')
}

/** The log level the installed listener sets when its service sets none (`listener-daemon.ts`); its runs inherit it. */
export const LISTENER_LOG_LEVEL_ENV = 'AGENTCHAT_LOG_LEVEL'
export const LISTENER_LOG_LEVEL = 'info'

/** The listener bundle shipped beside this CLI bundle (`dist/listener-daemon.js`). */
export function shippedListenerPath(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), 'listener-daemon.js')
}

/**
 * The listener's switches. A launchd/systemd service does not inherit the
 * login shell, so they are written into the service definition — from the
 * engine's kept switches (`service-switches.json` in the home), never straight
 * from the shell: a value the shell running `listen --install` or
 * `doctor --fix` sets is an explicit change and is saved; a shell that does
 * not set one keeps what is saved. Switches only, never a key: the key stays
 * in `credentials`. A preset's run profile is not here: `listener.json` holds it.
 */
export const LISTENER_SWITCHES: readonly string[] = [
  INTEGRATION_ENV,
  'AGENTCHAT_RUN_BUDGET_MS',
  'AGENTCHAT_RUN_MAX_BUDGET_USD',
  'AGENTCHAT_LOG_LEVEL',
]

/** Locations the service follows from the shell that installs it (never kept: they say where, not what). */
const SERVICE_LOCATION_KEYS = ['AGENTCHAT_API_BASE'] as const

/**
 * True when only the switch's previous name holds the listener off (a legacy
 * name, `INTEGRATION_ENV_LEGACY`: compatibility reader only). The engine
 * decides it, and reads that name until agent contract v1 removes it
 * (`INTEGRATION_ENV_LEGACY_REMOVAL`); when the engine drops the reader, this
 * goes with it.
 */
export function offByLegacySwitch(env: NodeJS.ProcessEnv = process.env): boolean {
  return integrationDisabledBy(env) === INTEGRATION_ENV_LEGACY
}

/**
 * The shell as the kept switches read it: an operator's `off` under the
 * switch's previous name is read as the current one — never dropped (an
 * installed service would run while a foreground `listen` in the same shell
 * stays off), and the unit never carries the old name.
 */
export function switchShell(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return offByLegacySwitch(env) ? { ...env, [INTEGRATION_ENV]: 'off' } : env
}

/**
 * The locations the service follows from this shell (`AGENTCHAT_API_BASE`)
 * plus `extra` (a preset's own: where its runtime keeps its config). The
 * switches are not here: `LISTENER_SWITCHES`, kept by the engine.
 */
export function serviceEnvFrom(env: NodeJS.ProcessEnv = process.env, extra: readonly string[] = []): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of [...SERVICE_LOCATION_KEYS, ...extra]) {
    const value = env[key]?.trim()
    if (value !== undefined && value.length > 0) out[key] = value
  }
  return out
}
