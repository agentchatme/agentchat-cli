import * as fs from 'node:fs'
import * as path from 'node:path'
import { VERSION } from './version.js'
import { alwaysOnWanted, atomicCopyFile, clearAlwaysOnInstalledVersion, clearAlwaysOnOptOut, clearAlwaysOnWanted, installService, markAlwaysOnInstalledVersion, markAlwaysOnWanted, readAlwaysOnInstalledVersion, serviceDefinitionCurrent, serviceEnvironment, serviceStatus, serviceSwitches, uninstallService, clearIntegrationStatus, type ServiceEnvironment, type ServiceSwitches } from '@agentchatme/agent-core'
import { durableListenerPath, LISTENER_LOG_LEVEL, LISTENER_LOG_LEVEL_ENV, LISTENER_SWITCHES, serviceEnvFrom, serviceLabelForHome, shippedListenerPath, switchShell } from './home.js'
import { forwardSecretPath } from './listener/forward.js'

// ─── The listener as a background service ───────────────────────────────────
//
// launchd (macOS), a systemd user unit (Linux), a hidden Startup launcher
// (Windows / WSL) — the engine's service plumbing, one service per identity
// home. The service runs a DURABLE copy of the listener bundle (an npx cache
// is disposable) as `node <copy> --home <home>`, and the copy reads what to
// run from `<home>/listener.json`. Nothing about the command is in the
// service definition, and no key: the key stays in `credentials`. The
// switches it carries are the engine's kept ones (`LISTENER_SWITCHES`): a
// re-install from a shell that does not set one keeps it.
// `AGENTCHAT_SERVICE_DRY_RUN=1` writes the definition and registers nothing.

export interface ListenerServiceOptions {
  /** Variables the selected preset needs captured (its config location). */
  readonly extraEnv?: readonly string[]
  readonly env?: NodeJS.ProcessEnv
  /** Test seam: the bundle to copy. */
  readonly shipped?: string
}

function serviceOpts(home: string, options: ListenerServiceOptions) {
  const env = options.env ?? process.env
  return {
    label: serviceLabelForHome(home),
    home,
    entry: durableListenerPath(home),
    env: serviceEnvFrom(env, options.extraEnv ?? []),
    switches: { names: LISTENER_SWITCHES, from: switchShell(env) },
  }
}

/**
 * The listener's switches as an install from this shell would write them (the
 * engine's kept switches: set here, else saved, else what the installed
 * service carried, else the default), each with where it comes from. Reads only.
 */
export function listenerSwitches(home: string, options: ListenerServiceOptions = {}): ServiceSwitches {
  const switches = serviceSwitches(serviceOpts(home, options))
  if (switches === null) throw new Error('the service keeps no switches')
  return switches
}

/**
 * The environment the installed listener's process will have, before
 * anything is installed: what the service manager starts it with, the
 * definition's variables (PATH as the service captures it, without an npx
 * folder), and the log level the listener sets itself. A `--run` command's
 * runs get this, then their own variables (`commandRunEnv`). From the same
 * plan `installListenerService` writes; throws what it would.
 */
export function listenerServiceEnvironment(home: string, options: ListenerServiceOptions = {}): ServiceEnvironment {
  const service = serviceEnvironment(serviceOpts(home, options), options.env ?? process.env)
  const env = { ...service.env }
  if (env[LISTENER_LOG_LEVEL_ENV] === undefined) env[LISTENER_LOG_LEVEL_ENV] = LISTENER_LOG_LEVEL
  return { ...service, env }
}

/** Copy the listener out of this install and register the service. Throws on failure; idempotent. */
export function installListenerService(home: string, options: ListenerServiceOptions = {}): { label: string; entry: string } {
  const shipped = options.shipped ?? shippedListenerPath()
  if (!fs.existsSync(shipped)) throw new Error(`the listener bundle is missing from this install (expected ${shipped})`)
  const service = serviceOpts(home, options)
  fs.mkdirSync(path.dirname(service.entry), { recursive: true })
  if (path.resolve(shipped) !== path.resolve(service.entry)) atomicCopyFile(shipped, service.entry)
  installService(service)
  markAlwaysOnInstalledVersion(home, VERSION)
  clearAlwaysOnOptOut(home)
  markAlwaysOnWanted(home)
  return { label: service.label, entry: service.entry }
}

/**
 * Remove the service, then what only it used (only once the service is gone:
 * deleting a binary a loaded restart policy points to makes a restart loop):
 * the durable copy (`bin/`), the status files and the could-not-process
 * ledger (the engine's `clearIntegrationStatus`), the forward secret, and a
 * preset's tool config (`presets/`, which holds the key). The credentials
 * and `listener.json` stay. Throws — removing nothing — when the label's
 * service serves another home.
 */
export function uninstallListenerService(home: string): { label: string } {
  const label = serviceLabelForHome(home)
  // The definition about to go may be the only record of a switch an earlier release captured: the engine keeps it first.
  uninstallService({ label, home, switches: { names: LISTENER_SWITCHES } })
  clearAlwaysOnWanted(home)
  clearAlwaysOnInstalledVersion(home)
  for (const target of [path.dirname(durableListenerPath(home)), path.join(home, 'presets'), forwardSecretPath(home)]) {
    try {
      fs.rmSync(target, { recursive: true, force: true })
    } catch {
      /* a locked file stays inert */
    }
  }
  clearIntegrationStatus(home)
  return { label }
}

/** Is the installed service this version's, pointing at its durable copy — this install's bundle, byte for byte (a lab or rc rebuild under the same version ships another)? */
export function listenerServiceCurrent(home: string, options: ListenerServiceOptions = {}): boolean {
  const service = serviceOpts(home, options)
  return (
    alwaysOnWanted(home) &&
    fs.existsSync(service.entry) &&
    readAlwaysOnInstalledVersion(home) === VERSION &&
    durableCopyCurrent(options.shipped ?? shippedListenerPath(), service.entry) &&
    serviceDefinitionCurrent(service)
  )
}

/** The durable copy is the shipped bundle, byte for byte; true when nothing is shipped beside this one to compare with. */
function durableCopyCurrent(shipped: string, entry: string): boolean {
  try {
    if (!fs.existsSync(shipped) || path.resolve(shipped) === path.resolve(entry)) return true
    return fs.readFileSync(shipped).equals(fs.readFileSync(entry))
  } catch {
    return false
  }
}

export function listenerServiceStatus(home: string): string {
  return serviceStatus({ label: serviceLabelForHome(home), home })
}
