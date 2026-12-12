import * as path from 'node:path'
import { parseArgs } from 'node:util'
import { log, removeEmptyFolders } from '@agentchatme/agent-core'
import { formerPresetWorkdir, listenerWorkdir, readListenerConfig } from './listener/config.js'
import { runIntegration } from '@agentchatme/agent-core/daemon'
import { listenerRunOptions, planListener } from './runners.js'
import { envKeyConflict, listenerFilesProblem } from './guards.js'
import { CLI_BIN, LISTENER_LOG_LEVEL, LISTENER_LOG_LEVEL_ENV, shellArg } from './home.js'

// ─── The installed listener: what the service runs ──────────────────────────
//
// `node <home>/bin/agentchat-listener.mjs --home <home>` — copied there by
// `agentchat listen --install`, self-contained, run by launchd / systemd /
// the Windows launcher. It reads what to run from `<home>/listener.json` (the
// owner's choice, written by the owner — refused when the file or the home is
// not the owner's alone) and hands it to the engine's resident supervisor,
// serving only the agent the home's credentials hold: idle without an identity, connect when one appears, follow the
// credential, one run at a time (one per conversation that owes a reply; for
// `forward`, one per wake: `listenerRunOptions`). Without a valid config it
// stays resident and looks again every few seconds — exiting would only make
// the service manager restart it in a loop.

const CONFIG_POLL_MS = 10_000

export async function listenerDaemon(argv: string[] = process.argv.slice(2)): Promise<number> {
  let home: string
  try {
    const { values } = parseArgs({ args: argv, allowPositionals: false, options: { home: { type: 'string' } } })
    if (values.home === undefined) throw new Error('--home is required')
    home = path.resolve(values.home)
  } catch (err) {
    console.error(String(err instanceof Error ? err.message : err))
    console.error('Usage: agentchat-listener --home <identity home>')
    return 1
  }
  // Runs inherit it: `listenerServiceEnvironment` (the install's command check) sets the same.
  if (process.env[LISTENER_LOG_LEVEL_ENV] === undefined) process.env[LISTENER_LOG_LEVEL_ENV] = LISTENER_LOG_LEVEL

  let lastError: string | null = null
  let stopping = false
  const onSignal = (): void => {
    stopping = true
  }
  process.on('SIGTERM', onSignal)
  process.on('SIGINT', onSignal)
  log.info(`listener resident for ${home}`)
  for (;;) {
    // Refused, not run: a home or a listener.json someone else owns or can
    // write (it is the command line this service runs), and an exported key
    // that is not the home's agent.
    const refusal = envKeyConflict(home) ?? listenerFilesProblem(home)
    const read = refusal === null ? readListenerConfig(home) : ({ ok: false, error: refusal } as const)
    if (read.ok) {
      process.off('SIGTERM', onSignal)
      process.off('SIGINT', onSignal)
      if (stopping) return 0
      try {
        const config = read.config
        const plan = planListener(home, config)
        // The work folder a preset used by default before 0.6.0: gone when empty (its runs start at the agent's desk now).
        const former = removeEmptyFolders([formerPresetWorkdir(home)], config.workdir ?? null)
        if (former.length > 0) log.info(`removed the empty former work folder ${former.join(', ')}`)
        return await runIntegration({
          home,
          workdir: listenerWorkdir(config),
          runner: plan.runner,
          client: plan.client,
          manualPointer: plan.manualPointer,
          manualPath: plan.manualPath,
          ...listenerRunOptions(config),
        })
      } catch (err) {
        // An unknown preset (a config from a newer build): say it, keep looking.
        const message = err instanceof Error ? err.message : String(err)
        if (message !== lastError) log.error(`listener config not usable: ${message} — waiting for a new one`)
        lastError = message
        process.on('SIGTERM', onSignal)
        process.on('SIGINT', onSignal)
      }
    } else if (read.error !== lastError) {
      // The service's environment is not the user's shell: the hint names the home it serves, plainly.
      log.warn(`${read.error} — waiting for one (\`${CLI_BIN} --home ${shellArg(home)} listen … --install\` writes it)`)
      lastError = read.error
    }
    const deadline = Date.now() + CONFIG_POLL_MS
    while (!stopping && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250))
    if (stopping) return 0
  }
}

listenerDaemon().then(
  (code) => {
    process.exitCode = code
  },
  (err: unknown) => {
    console.error(String(err instanceof Error ? (err.stack ?? err.message) : err))
    process.exitCode = 1
  },
)
