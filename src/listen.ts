import * as fs from 'node:fs'
import * as path from 'node:path'
import { ensureForwardSecret, forwardSecretPath, forwardUrlProblem } from './listener/forward.js'
import { defaultPresetWorkdir, describeListenerConfig, LISTENER_CONFIG_VERSION, ListenerConfigSchema, listenerConfigPath, readListenerConfig, writeListenerConfig, type ListenerConfig, type ListenerConfigInput } from './listener/config.js'
import { describeListenerStopped, describeServiceSwitches, FALLBACK_RUN_PROFILE, INTEGRATION_ENV, INTEGRATION_ENV_LEGACY, isRunProfile, keptSetting, PEER_RUN_WARNING, reportListenerStopped, resolveIdentity, resolveRunProfile, RUN_PROFILE_ENV, type RunProfile } from '@agentchatme/agent-core'
import { runIntegration } from '@agentchatme/agent-core/daemon'
import { presetNamed, presetNames } from '@agentchatme/agent-core/presets'
import { cliClient, invocationFor, offByLegacySwitch } from './home.js'
import { envKeyConflict, listenerFilesProblem, tightenListenerFiles } from './guards.js'
import { listenerRunOptions, planListener, type PlanOptions } from './runners.js'
import { installListenerService, listenerServiceEnvironment, listenerServiceStatus, listenerSwitches, uninstallListenerService } from './service.js'
import { checkingLine, checkPassed, describeFailedCheck, describePassedCheck, INSIDE_CHECK_RUN, insideCheckRun, runStartCheck } from './listener/start-check.js'

// ─── `agentchat listen` / `agentchat forward` ───────────────────────────────
//
// One resident loop, three things it can do on a wake (listener.json modes):
// run the owner's command, run a known coding agent's headless mode (a
// preset), or forward the wake to the owner's endpoint. In the foreground it
// runs what the flags say until Ctrl-C; with `--install` the choice is written
// to `<home>/listener.json` and a background service runs it from then on.
// One listener per identity home (the engine's leader lock): a foreground
// listener on a home whose service is running is refused.
//
// Where a run works. `--run` and `forward`: the directory `listen` ran in
// (`--workdir` to change it) — the owner's command decides what it reads, and
// its relative paths mean what they meant in that shell. A preset: a folder of
// its own beside the home (`defaultPresetWorkdir`), in every profile. A
// preset's run is started by any peer's message, a stranger's cold DM
// included: an `own` or `answer` run reads every file in its work folder, and
// a `work` run edits there without asking, so the default is an empty folder rather
// than whatever directory the install happened to run in; `--workdir <dir>`
// is the opt-in to give runs a project. A re-install keeps the folder the
// installed preset listener already has, and any change to an installed
// listener's folder that the flags did not ask for is said in one line.
//
// A preset's run profile is kept the same way (the engine's `keptSetting`):
// `--profile`, else `AGENTCHAT_RUN_PROFILE` set in this shell, else the
// installed preset listener's, else the default. A re-install from a shell
// that names none keeps `answer` an earlier install chose; 0.5.2 and before
// wrote the default (`own`) over it.
//
// Before a `--run` listener is installed, its command runs once the way the
// service will start it (`listener/start-check.ts`): one that does not start
// or exits non-zero is not installed — nothing is written — and the output
// says why, unless `--skip-check`. A foreground `listen --run` runs no check:
// its runs get this very shell's environment.

export interface ListenFlags {
  readonly run?: string | undefined
  readonly preset?: string | undefined
  readonly profile?: string | undefined
  readonly to?: string | undefined
  readonly workdir?: string | undefined
  /** Seconds. */
  readonly budget?: string | undefined
  readonly withKey?: boolean | undefined
  readonly install?: boolean | undefined
  readonly uninstall?: boolean | undefined
  /** `--skip-check`: install a `--run` listener without running its command first. */
  readonly skipCheck?: boolean | undefined
}

export interface ListenIo {
  readonly out: (line: string) => void
  readonly err: (line: string) => void
  readonly env?: NodeJS.ProcessEnv
  readonly cwd?: string
  /** Tests: end a foreground listener. */
  readonly signal?: AbortSignal
  /** Tests: what a signal-initiated shutdown calls last. */
  readonly exit?: (code: number) => void
  /** Tests: the bundle the service copies. */
  readonly shipped?: string
  readonly plan?: PlanOptions
}

/** A listener config the flags describe, and lines to print when its work folder or profile is not one the flags named. */
type Built = { ok: true; config: ListenerConfigInput; workdirNote?: string; profileNote?: string } | { ok: false; error: string }

export interface FlagsIo {
  readonly env: NodeJS.ProcessEnv
  readonly cwd: string
  /** The identity home: a preset's default work folder sits beside it. */
  readonly home: string
  /** The installed listener's config (`--install` only): its work folder is kept when the flags name none. */
  readonly saved?: ListenerConfig | null
  /** `listener.json` is there but cannot be read (`--install` only): a preset's profile is then the fail-safe one. */
  readonly savedUnreadable?: string | null
}

function budgetMs(raw: string | undefined): number | undefined | Error {
  if (raw === undefined) return undefined
  const seconds = Number(raw)
  if (!Number.isFinite(seconds) || seconds < 1 || seconds > 7_200) return new Error('--budget is seconds, 1–7200')
  return Math.round(seconds * 1000)
}

/**
 * A preset's work folder when the flags name none: the installed preset
 * listener's (kept), else a folder of its own beside the home. With the line
 * that says so when that is not the installed listener's folder.
 */
function presetWorkdir(io: FlagsIo): { workdir: string; note?: string } {
  const saved = io.saved ?? null
  if (saved !== null && saved.mode === 'preset') return { workdir: saved.workdir, note: `Work folder: ${saved.workdir}, kept from the installed listener (--workdir <dir> changes it).` }
  const workdir = defaultPresetWorkdir(io.home)
  if (saved !== null && saved.mode !== 'forward' && path.resolve(saved.workdir) !== workdir) {
    return { workdir, note: `Work folder: ${workdir}, a folder of its own for the preset's runs; the installed listener used ${saved.workdir} (--workdir ${saved.workdir} keeps that).` }
  }
  return { workdir }
}

/**
 * A preset's run profile: `--profile`, else `AGENTCHAT_RUN_PROFILE` set in
 * this shell (a value that names no profile is `answer`), else the installed
 * preset listener's, kept (the engine's `keptSetting`), else the default.
 * With the line that says it was kept, or what it replaces.
 */
function presetProfile(flags: ListenFlags, io: FlagsIo): { profile: RunProfile; profileNote?: string } {
  if (flags.profile !== undefined && isRunProfile(flags.profile)) return { profile: flags.profile }
  // A listener.json that cannot be read is an invalid saved profile: answer, as an invalid value is, never the default.
  const unreadable = io.savedUnreadable ?? null
  if (unreadable !== null && (io.env[RUN_PROFILE_ENV]?.trim() ?? '') === '') {
    return { profile: FALLBACK_RUN_PROFILE, profileNote: `Profile: ${FALLBACK_RUN_PROFILE}: the installed listener's config could not be read (${unreadable}), so its profile is read as ${FALLBACK_RUN_PROFILE} (--profile <profile> changes it).` }
  }
  const saved = io.saved !== undefined && io.saved !== null && io.saved.mode === 'preset' ? io.saved.profile : null
  const kept = keptSetting(io.env[RUN_PROFILE_ENV], saved)
  const profile = resolveRunProfile(kept.value !== null ? { [RUN_PROFILE_ENV]: kept.value } : {})
  if (saved === null) return { profile }
  if (kept.source === 'saved') return { profile, profileNote: `Profile: ${profile}, kept from the installed listener (--profile <profile> changes it).` }
  return profile === saved ? { profile } : { profile, profileNote: `Profile: ${profile}, from ${RUN_PROFILE_ENV} in this shell; the installed listener had ${saved}.` }
}

/**
 * `--run`'s work folder when the flags name none: the directory `listen` ran
 * in, with the line that says so when it is not the installed listener's.
 * (`forward` runs nothing in its folder: no line.)
 */
function shellWorkdir(mode: 'listen' | 'forward', io: FlagsIo): { workdir: string; note?: string } {
  const workdir = path.resolve(io.cwd)
  const saved = io.saved ?? null
  if (mode === 'listen' && saved !== null && saved.mode !== 'forward' && path.resolve(saved.workdir) !== workdir) {
    return { workdir, note: `Work folder: ${workdir}, the directory listen ran in; the installed listener used ${saved.workdir} (--workdir ${saved.workdir} keeps that).` }
  }
  return { workdir }
}

/** The listener config the flags describe. Pure apart from reading `env` and `io.saved`. */
export function configFromFlags(mode: 'listen' | 'forward', flags: ListenFlags, io: FlagsIo): Built {
  const budget = budgetMs(flags.budget)
  if (budget instanceof Error) return { ok: false, error: budget.message }
  const preset = mode === 'listen' && flags.preset !== undefined && flags.run === undefined
  const chosen = flags.workdir !== undefined ? { workdir: path.resolve(io.cwd, flags.workdir) } : preset ? presetWorkdir(io) : shellWorkdir(mode, io)
  const workdir = chosen.workdir
  const note = chosen.note !== undefined ? { workdirNote: chosen.note } : {}
  const common = { version: LISTENER_CONFIG_VERSION, workdir, ...(budget !== undefined ? { budget_ms: budget } : {}), updated_at: new Date().toISOString() }

  if (mode === 'forward') {
    if (flags.run !== undefined || flags.preset !== undefined) return { ok: false, error: '`forward` takes --to only; `listen` runs a command' }
    if (flags.to === undefined) return { ok: false, error: `Missing --to. Usage: ${invocationFor(io.home, io.env)} forward --to http://localhost:<port>/<path>` }
    const problem = forwardUrlProblem(flags.to)
    if (problem !== null) return { ok: false, error: problem }
    return { ok: true, config: { ...common, mode: 'forward', url: flags.to } }
  }

  if (flags.to !== undefined) return { ok: false, error: '--to belongs to `forward`' }
  if (flags.run !== undefined && flags.preset !== undefined) return { ok: false, error: 'pass --run or --preset, not both' }
  if (flags.run !== undefined) {
    if (flags.run.trim().length === 0) return { ok: false, error: '--run needs a command' }
    if (flags.profile !== undefined) return { ok: false, error: '--profile belongs to a preset; your command decides what its runs may do' }
    return { ok: true, config: { ...common, mode: 'run', command: flags.run, with_key: flags.withKey === true }, ...note }
  }
  if (flags.preset !== undefined) {
    if (flags.withKey === true) return { ok: false, error: '--with-key belongs to --run; a preset hands its runs the key itself' }
    if (presetNamed(flags.preset) === null) return { ok: false, error: `unknown preset "${flags.preset}" (presets: ${presetNames().join(', ')})` }
    if (flags.profile !== undefined && !isRunProfile(flags.profile)) {
      return {
        ok: false,
        error: `--profile is own, answer, work or full (own, the default: reply runs use your own Claude Code or Codex permission settings, with anything that would ask refused; answer: the AgentChat tools and reads inside the run's work folder only; work and full: ${PEER_RUN_WARNING})`,
      }
    }
    const { profile, profileNote } = presetProfile(flags, io)
    return { ok: true, config: { ...common, mode: 'preset', preset: flags.preset, profile }, ...note, ...(profileNote !== undefined ? { profileNote } : {}) }
  }
  return { ok: false, error: `Missing what to run. Usage: ${invocationFor(io.home, io.env)} listen --run "<command>"  or  ${invocationFor(io.home, io.env)} listen --preset <${presetNames().join('|')}>` }
}

/**
 * How the installed listener turns a wake into runs, in words: one run per
 * conversation that owes a reply (the server's prompt for that one
 * conversation on stdin), or for `forward` one POST per wake.
 */
function runsLine(config: Pick<ListenerConfig, 'mode'>): string {
  return config.mode === 'forward'
    ? 'one POST per wake, one at a time'
    : 'one run per conversation that owes a reply, one at a time, the served prompt for it on stdin'
}

/**
 * Before the service goes, while the key is still here: AgentChat is told
 * this listener stops on purpose (contract v1 §3.13), so the agent reads as
 * switched off, not as a computer that is off. Only for the agent this home's
 * key names (an exported key is not what the listener serves, and nothing is
 * sent without this home's listener id). One bounded attempt (the engine's,
 * 5 s); it never fails the command. The line to print, or null when there
 * was nothing to tell. Never on SIGTERM or a plain stop: those are not this
 * command.
 */
async function tellListenerStopped(home: string): Promise<string | null> {
  const result = await reportListenerStopped({ home, client: cliClient(), identity: resolveIdentity(home, { envKey: false }) })
  const line = describeListenerStopped(result)
  return line === null ? null : `  ${result.outcome === 'reported' ? '✓' : '–'} ${line}`
}

export async function runListen(home: string, mode: 'listen' | 'forward', flags: ListenFlags, io: ListenIo): Promise<number> {
  const env = io.env ?? process.env
  const cwd = io.cwd ?? process.cwd()
  const cli = invocationFor(home, env)

  if (flags.uninstall === true) {
    // Before the service goes, while the key is still here: AgentChat is told
    // this listener stops on purpose (contract v1 §3.13).
    const stopped = await tellListenerStopped(home)
    try {
      const { label } = uninstallListenerService(home)
      io.out(
        [`Listener service ${label} removed. ${home}/listener.json is kept; \`${cli} listen --install\` brings it back.`, ...(stopped !== null ? [stopped] : [])].join('\n'),
      )
      return 0
    } catch (err) {
      io.err(`Could not remove the listener service: ${err instanceof Error ? err.message : String(err)}`)
      // What AgentChat was told before the removal failed (as the hosts' daemon disable says it).
      if (stopped !== null) io.out(stopped)
      return 1
    }
  }

  // A check run belongs to an install, a doctor or the listener's own re-check already under way:
  // an install from inside it would start another check run, and race that one.
  if (flags.install === true && insideCheckRun(env)) {
    io.err(`Not installed: ${INSIDE_CHECK_RUN}, and installs nothing (the install, doctor or listener that started it is still under way).`)
    return 1
  }

  // The listener serves the home's agent only; an exported key that is another agent's is a split.
  const conflict = envKeyConflict(home, env)
  if (conflict !== null) {
    io.err(conflict)
    return 1
  }

  // `listen --install` with nothing else re-installs what is saved.
  const nothingGiven = flags.run === undefined && flags.preset === undefined && flags.to === undefined
  let config: ListenerConfig
  let workdirNote: string | null = null
  let profileNote: string | null = null
  // Written only once the install goes ahead (after the check): a refused install changes nothing.
  let toWrite: ListenerConfigInput | null = null
  if (flags.install === true && nothingGiven && mode === 'listen') {
    const saved = readListenerConfig(home)
    if (!saved.ok) {
      io.err(`${saved.error}. Say what to run: ${cli} listen --run "<command>" --install`)
      return 1
    }
    config = saved.config
  } else {
    const saved = flags.install === true ? readListenerConfig(home) : null
    // There but unreadable (a hand edit, a newer release's file): not the same as none.
    const savedUnreadable = saved !== null && !saved.ok && fs.existsSync(listenerConfigPath(home)) ? saved.error : null
    const built = configFromFlags(mode, flags, { env, cwd, home, saved: saved?.ok === true ? saved.config : null, savedUnreadable })
    if (!built.ok) {
      io.err(built.error)
      return 1
    }
    workdirNote = built.workdirNote ?? null
    profileNote = built.profileNote ?? null
    const parsed = ListenerConfigSchema.safeParse(built.config)
    if (!parsed.success) {
      io.err(parsed.error.issues[0]?.message ?? 'invalid listener config')
      return 1
    }
    config = parsed.data
    if (flags.install === true) toWrite = built.config
  }
  if (flags.skipCheck === true && (flags.install !== true || config.mode !== 'run')) {
    io.err(
      config.mode !== 'run'
        ? '--skip-check belongs to a `--run` listener\'s install: only its command is checked before it is installed'
        : '--skip-check belongs to `--install`: a foreground listener runs no check (its runs get this shell\'s environment)',
    )
    return 1
  }

  let plan
  try {
    plan = planListener(home, config, { env, ...io.plan })
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err))
    return 1
  }
  const identity = resolveIdentity(home, { envKey: false })
  const forwardNote = config.mode === 'forward' ? [`Bearer secret: ${forwardSecretPath(home)} — your endpoint checks \`Authorization: Bearer <that file's contents>\`.`] : []
  // A preset's own folder is created here, owner-only, so it is there (and the
  // owner's alone) before the first run and for `doctor`. A folder the owner named is theirs.
  if (config.mode === 'preset' && config.workdir === defaultPresetWorkdir(home)) {
    try {
      fs.mkdirSync(config.workdir, { recursive: true, mode: 0o700 })
    } catch (err) {
      io.err(`Could not create the work folder ${config.workdir}: ${err instanceof Error ? err.message : String(err)}`)
      return 1
    }
  }
  const workdirLines = [workdirNote, profileNote].filter((line): line is string => line !== null)

  if (flags.install === true) {
    // A `--run` command is checked the way the service will start it, before anything is written.
    const checkLines: string[] = []
    if (config.mode === 'run' && flags.skipCheck !== true) {
      let where
      try {
        // The same plan the install writes (a `--run` listener captures no preset variables).
        const service = listenerServiceEnvironment(home, { extraEnv: [], env })
        where = { env: service.env, service }
      } catch (err) {
        io.err(`Could not install the listener service: ${err instanceof Error ? err.message : String(err)}`)
        return 1
      }
      io.out(checkingLine())
      const check = await runStartCheck(home, config, where)
      if (!checkPassed(check)) {
        io.err(describeFailedCheck(check, config, where).join('\n'))
        return 1
      }
      checkLines.push(describePassedCheck(check))
    } else if (config.mode === 'run') {
      checkLines.push("  – not checked (--skip-check): if its runs do not start, AgentChat shows the listener's runs as failing until one completes")
    }
    if (toWrite !== null) config = writeListenerConfig(home, toWrite)
    if (config.mode === 'forward') ensureForwardSecret(home)
    // The boot service runs what listener.json says: it and the home must be
    // the owner's own, or the service will refuse them at every start.
    const tightened = tightenListenerFiles(home)
    const unsafe = listenerFilesProblem(home)
    if (unsafe !== null) {
      io.err(`Not installing: ${unsafe}. The service runs the command in ${home}/listener.json at every login, so only you may own and write it.`)
      return 1
    }
    for (const line of tightened) io.out(`Tightened ${line} (the home holds the key; the config is the service's command line).`)
    try {
      const { label } = installListenerService(home, { extraEnv: plan.preset?.serviceEnv ?? [], env, ...(io.shipped !== undefined ? { shipped: io.shipped } : {}) })
      // The switches the service was just written with (kept: a later install from a shell without one keeps it).
      const kept = describeServiceSwitches(listenerSwitches(home, { env }))
      io.out(
        [
          `Listener installed (${label}): ${describeListenerConfig(config)}.`,
          ...checkLines,
          ...workdirLines.map((l) => `  ${l}`),
          `  ${listenerServiceStatus(home)}`,
          ...(kept.length > 0 ? [`  Switches kept for the service: ${kept.join('; ')}.`] : []),
          ...(offByLegacySwitch(env) ? [`  Held off: ${INTEGRATION_ENV_LEGACY}=${env[INTEGRATION_ENV_LEGACY]?.trim() ?? 'off'}, the old name of ${INTEGRATION_ENV}, is captured as ${INTEGRATION_ENV}=off — the service holds no socket and starts no run; set ${INTEGRATION_ENV}=off instead.`] : []),
          ...forwardNote.map((l) => `  ${l}`),
          identity === null
            ? `  It idles until this home has an identity: \`${cli} register\` or \`${cli} login\`.`
            : `  Acting as @${identity.handle ?? '?'}; ${runsLine(config)}.`,
          `  \`${cli} status\` shows what it does; \`${cli} listen --uninstall\` removes it.`,
        ].join('\n'),
      )
      return 0
    } catch (err) {
      io.err(`Could not install the listener service: ${err instanceof Error ? err.message : String(err)}`)
      return 1
    }
  }

  if (identity === null) {
    io.err(`No AgentChat identity in ${home}. Set one up first: ${cli} register --email <email> --handle <handle>   (or ${cli} login)`)
    return 1
  }
  if (config.mode === 'forward') ensureForwardSecret(home)
  io.out(
    [
      `Listening as @${identity.handle ?? '?'} — on each wake: ${describeListenerConfig(config).replace(/^runs/, 'run').replace(/^forwards/, 'forward')}.`,
      ...workdirLines,
      ...forwardNote,
      config.mode === 'forward'
        ? 'One POST per wake, one at a time; no message content is ever in it. Ctrl-C stops.'
        : 'One run per conversation that owes a reply, one at a time; the served prompt for it goes to stdin; no message content is ever on a command line. Ctrl-C stops.',
    ].join('\n'),
  )
  const code = await runIntegration({
    home,
    workdir: config.workdir,
    runner: plan.runner,
    client: plan.client,
    manualPointer: plan.manualPointer,
    manualPath: plan.manualPath,
    // The home's agent only; forward keeps one POST per wake and dismisses no invite.
    ...listenerRunOptions(config),
    env,
    ...(io.signal !== undefined ? { signal: io.signal } : {}),
    ...(io.exit !== undefined ? { exit: io.exit } : {}),
  })
  if (code !== 0) io.err(`Another listener already serves ${home} (the installed service, or another terminal). \`${cli} status\` shows it.`)
  return code
}
