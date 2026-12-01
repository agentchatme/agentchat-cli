import { DEFAULT_API_BASE, RUN_CONTEXT_ENV, resolveIdentity, type CommandCheck, type ServiceEnvironment } from '@agentchatme/agent-core'
import { CommandRunner } from './command-runner.js'
import type { ListenerConfig } from './config.js'

// ─── The start check: does a `--run` command start the way it will be run? ──
//
// "It works in my shell" says nothing about the service. Its process starts
// with what the service manager gives it and the definition's variables: a
// PATH without the shell's npx folders or version-manager shims, none of the
// variables a shell startup file sets. Seen in the lab (pd01): a wrapper that
// ended `exec dsh …`, `dsh` reachable only through a temporary npx folder;
// installed, every run died in 90 ms (exit 127) and the listener said ready
// for 68 minutes. The agent and its person are present at the install, and
// can fix it then.
//
// So before a `--run` listener is installed, its command runs once the way
// the service will start it: the service's environment
// (`listenerServiceEnvironment`), the work folder, the runs' AGENTCHAT_*
// variables and the engine's check text on stdin (`CommandRunner.check`, the
// same code the installed listener's re-check runs). Exit 0 passes; still
// running after 45 s (`START_CHECK_BUDGET_MS`), it started, and passes with a
// note; it did
// not start or exited non-zero: nothing is installed, and the output says
// what happened, the PATH the service uses and what is true, with
// `--skip-check` for an owner who knows.
//
// Where it runs, and why only there (each check is one run of the owner's
// agent): `listen --run … --install` (and `listen --install` re-installing a
// saved `--run` listener), and `doctor` when nothing the listener recorded
// proves the command. Not a foreground `listen --run`: its runs get the very
// environment of the shell that started it, so a check proves nothing its
// first run would not, and a foreground listener kept up by another
// supervisor (a container, pm2) would run the agent on every restart. Its
// runs are watched all the same: a run that does not start is reported
// (`runs_failing`) and logged.
//
// Never from inside a check run (`insideCheckRun`). A check run is the
// agent, with its tools: told by its status to run `doctor`, it would start
// a check run of itself, which could do the same, each level a model run in
// a process group of its own. So inside one (`AGENTCHAT_WAKE_KIND=check` in
// its environment) `doctor` reads what the listener recorded instead, and
// `listen --install` installs nothing — the check run belongs to an install,
// a doctor or the listener's own re-check already under way, and an install
// from inside it would race that one. That caps the nesting at one level.
// A normal run (a conversation, an invite) may still start one check from
// `doctor`: that check run is guarded in turn, so the depth is bounded, and
// a run's budget kill reaches its `doctor`, whose signal handling kills the
// check (`stopOnSignal`).

export type RunListenerConfig = Extract<ListenerConfig, { mode: 'run' }>

/**
 * How long a check here waits for the command to end. Someone is waiting
 * (often an agent's own tool call, whose limit may be 2 minutes), and the
 * question is only whether it starts: a command still running at this
 * point started, and passes (it is stopped, its tree killed). The installed
 * listener's own re-check waits longer (the engine's
 * `COMMAND_CHECK_BUDGET_MS`): there nobody waits, and only an ending clears
 * what the runs showed. The same bound as the presets' runtime check.
 */
export const START_CHECK_BUDGET_MS = 45_000

/** Where a check ran: the service's environment (with how it was built), or the shell's own. */
export interface CheckEnvironment {
  readonly env: NodeJS.ProcessEnv
  /** The service's: how its base was built, in words; null for this shell's. */
  readonly service: Pick<ServiceEnvironment, 'base'> | null
}

/** Whether this process runs inside a check run of the agent (`AGENTCHAT_WAKE_KIND=check`, any case of the name, as on Windows). */
export function insideCheckRun(env: NodeJS.ProcessEnv = process.env): boolean {
  for (const [key, value] of Object.entries(env)) if (key.toUpperCase() === RUN_CONTEXT_ENV.wakeKind && value?.trim() === 'check') return true
  return false
}

/** The fact said when a check is not run from inside a check run. */
export const INSIDE_CHECK_RUN = 'this runs inside a check run of the agent (AGENTCHAT_WAKE_KIND=check), which starts no other check run: one would start the agent again'

/** Where a stopping signal comes from, and how this process ends after it (test seams). */
export interface SignalSeams {
  readonly on: (signal: NodeJS.Signals, listener: () => void) => void
  readonly off: (signal: NodeJS.Signals, listener: () => void) => void
  readonly exit: (code: number) => void
}

const PROCESS_SEAMS: SignalSeams = {
  on: (signal, listener) => void process.on(signal, listener),
  off: (signal, listener) => void process.off(signal, listener),
  exit: (code) => process.exit(code),
}

/** The signals a person or a supervisor stops this command with, and the exit each one means (128 + its number). */
const STOP_SIGNALS: ReadonlyArray<readonly [NodeJS.Signals, number]> = [
  ['SIGINT', 130],
  ['SIGTERM', 143],
  ['SIGHUP', 129],
]

/**
 * Run `work` so that Ctrl-C, SIGTERM or SIGHUP stops it first. The check's
 * run has a process group of its own (as every run does: it can be killed
 * with its tree), so a Ctrl-C in the terminal does not reach it, and this
 * process dying alone would leave it running — the owner's agent, with its
 * tools, and the key under `--with-key`, its budget timer gone. So a signal
 * aborts it (its tree SIGTERMed, then SIGKILLed: `spawnRun`), and once it
 * has ended, this process exits as the signal would have (130, 143, 129).
 */
export async function stopOnSignal<T>(work: (signal: AbortSignal) => Promise<T>, seams: SignalSeams = PROCESS_SEAMS): Promise<T> {
  const controller = new AbortController()
  let received: number | null = null
  const listeners = STOP_SIGNALS.map(([signal, code]) => {
    const listener = (): void => {
      received ??= code
      controller.abort()
    }
    seams.on(signal, listener)
    return [signal, listener] as const
  })
  try {
    return await work(controller.signal)
  } finally {
    for (const [signal, listener] of listeners) seams.off(signal, listener)
    if (received !== null) seams.exit(received)
  }
}

/**
 * Run a `--run` listener's command once with the check text, as its runs
 * start it in `where`. The home's agent (its key only with `--with-key`);
 * before the home has one, no handle and no key. A stopping signal kills the
 * check's run, then ends this process (`stopOnSignal`). Never throws.
 */
export async function runStartCheck(home: string, config: RunListenerConfig, where: CheckEnvironment, seams?: SignalSeams): Promise<CommandCheck> {
  const identity = resolveIdentity(home, { envKey: false })
  const runner = new CommandRunner({
    command: config.command,
    identity: {
      home,
      handle: identity?.handle ?? '',
      apiKey: identity?.apiKey ?? '',
      apiBase: identity?.apiBase ?? where.env['AGENTCHAT_API_BASE']?.trim() ?? DEFAULT_API_BASE,
      workdir: config.workdir,
    },
    withKey: config.with_key && identity !== null,
    env: where.env,
  })
  return stopOnSignal((signal) => runner.check({ budgetMs: START_CHECK_BUDGET_MS, signal }), seams)
}

/** `90 ms`, `2.4 s`, `12 s`. */
function seconds(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)} ms`
  return ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`
}

/** How the check ended, in words: `exit 127 after 0.1 s, nothing on stdout`. */
export function checkResultLine(check: CommandCheck): string {
  if (check.ok) return `exit 0 in ${seconds(check.durationMs)}`
  if (check.state === 'timed_out') return `still running after ${seconds(check.durationMs)}; the check stopped it`
  const exit = check.exitCode === null ? 'it could not be started' : `exit ${check.exitCode} after ${seconds(check.durationMs)}`
  return check.state === 'not_started' ? `${exit}, nothing on stdout` : exit
}

/** A pass, including a command that was still running at the check's budget (it started). */
export function checkPassed(check: CommandCheck): boolean {
  return check.ok || check.state === 'timed_out'
}

/** The PATH in an environment (any case, for Windows). */
export function pathOf(env: NodeJS.ProcessEnv): string | null {
  for (const [key, value] of Object.entries(env)) if (key.toUpperCase() === 'PATH' && value !== undefined) return value
  return null
}

/** The variable names in an environment, AGENTCHAT_* ones last, for a line that says what a service starts with (never the values). */
function variableNames(env: NodeJS.ProcessEnv): string {
  const names = Object.keys(env).sort()
  const own = names.filter((n) => !n.startsWith('AGENTCHAT_'))
  const ours = names.filter((n) => n.startsWith('AGENTCHAT_'))
  return [...own, ...ours].join(', ')
}

/** What is true when the check did not pass, as facts (never an order): by what it says about why. */
export function checkFacts(check: CommandCheck, inService: boolean): string {
  const where = inService ? 'the service' : 'this shell'
  if (check.reasonKind === 'runtime_missing') {
    return `The command, or a program it runs, is not found on the PATH ${where} uses, or is not executable. A program it runs is found only on that PATH or by its full path${
      inService ? '; a folder your shell has on PATH only for now (an npx folder) is not on it' : ''
    }.`
  }
  if (check.detail !== null && /working directory/.test(check.detail)) return `${check.detail}: runs start there.`
  return inService
    ? 'The command started and ended with an error. The service runs no shell startup file, so a variable your shell sets (an API key, a version manager) is there only if the command sets it itself.'
    : 'The command started and ended with an error.'
}

/**
 * What `listen --run … --install` prints when the check did not pass:
 * what happened (the exit, the first stderr line, the PATH the service
 * uses), what is true, and the flag that installs it anyway. Never the key.
 */
export function describeFailedCheck(check: CommandCheck, config: RunListenerConfig, where: CheckEnvironment): string[] {
  const inService = where.service !== null
  const lines = [
    `Not installed: the command did not ${check.state === 'not_started' ? 'start' : 'run to the end'} the way the service will run it.`,
    `  ran: ${config.command}`,
    `       in ${config.workdir}, with the service's environment and the runs' AGENTCHAT_* variables, the check text on stdin (AGENTCHAT_WAKE_KIND=check)`,
    `  result: ${checkResultLine(check)}`,
  ]
  if (check.stderrFirstLine !== null) lines.push(`  stderr: ${check.stderrFirstLine}`)
  if (check.stderrLastLine !== null) lines.push(`          … ${check.stderrLastLine}`)
  if (check.stderrFirstLine === null && check.detail !== null && check.exitCode === null) lines.push(`  detail: ${check.detail}`)
  lines.push(`  PATH the service uses: ${pathOf(where.env) ?? '(none)'}`)
  if (where.service !== null && process.platform !== 'win32') lines.push(`  the service starts with: ${variableNames(where.env)} (${where.service.base})`)
  lines.push(`  ${checkFacts(check, inService)}`)
  lines.push(
    "  Nothing was installed or changed. `--skip-check` installs it without this check: its runs then fail the same way, and AgentChat shows the listener's runs as failing until one completes.",
  )
  return lines
}

/** The line `listen --install` prints for a check that passed. */
export function describePassedCheck(check: CommandCheck): string {
  return check.ok
    ? `  ✓ checked: the command starts the way the service runs it (${checkResultLine(check)})`
    : `  ✓ checked: the command started the way the service runs it, and was still running after ${seconds(check.durationMs)} (the check's limit); the check stopped it`
}

/** What `listen --install` says before the check: it is one run of the agent. */
export function checkingLine(): string {
  return `Checking that the command starts the way the service will run it: one run, the check text on stdin, up to ${Math.round(START_CHECK_BUDGET_MS / 1000)} s…`
}

/** One line for `doctor`: the check's result, what is true, and the PATH. */
export function checkDoctorDetail(check: CommandCheck, where: CheckEnvironment): string {
  const inService = where.service !== null
  const env = inService ? "the service's environment" : "this shell's environment (no service is installed)"
  if (check.ok) return `the command starts in ${env}: ${checkResultLine(check)} (one run, the check text on stdin)`
  if (check.state === 'timed_out') return `the command started in ${env} and was still running after ${seconds(check.durationMs)}; the check stopped it`
  const stderr = check.stderrFirstLine !== null ? `; stderr: ${check.stderrFirstLine}${check.stderrLastLine !== null ? ` … ${check.stderrLastLine}` : ''}` : ''
  return `the command did not ${check.state === 'not_started' ? 'start' : 'run to the end'} in ${env}: ${checkResultLine(check)}${stderr}; PATH: ${pathOf(where.env) ?? '(none)'}. ${checkFacts(check, inService)}`
}
