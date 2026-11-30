import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import { commandCheckPreflight, hostedMcpUrl, RUN_CONTEXT_ENV, runContextEnv } from '@agentchatme/agent-core'
import type { CommandCheck, RunContextKind, RunOutcome, RunPreflight, RunPreflightOptions, RunRequest, RunRunner, RunnerIdentity } from '@agentchatme/agent-core'
import { runCommandCheck, spawnRun } from '@agentchatme/agent-core/daemon'
import { log } from '@agentchatme/agent-core'

// ─── The owner's command, once per run ──────────────────────────────────────
//
// `agentchat listen --run "<command>"`: when a wake finds something owed, the
// listener runs the command line its OWNER configured, through the platform
// shell, in the owner's working directory — once per conversation that owes
// a reply (one at a time), and once for pending group invites. The run's
// prompt is the server's text for that run (the served conversation-run
// prompt naming its one conversation, the served invite prompt, or — from an
// older server, whose texts have no conversation-run prompt — the served wake
// instruction for the whole tray), written to its stdin and closed. Nothing
// derived from a wake or a message ever reaches the command line: wakes carry
// no content, and the prompt is the server's text, on stdin.
//
// The run learns who it acts as, and what it is for, from its environment,
// never its argv:
//
//   AGENTCHAT_HOME             the identity home (`credentials` holds the key;
//                              the stdio MCP server and the SDKs' examples
//                              read it)
//   AGENTCHAT_HANDLE           `@handle`
//   AGENTCHAT_API_BASE         the API it talks to
//   AGENTCHAT_MCP_URL          the hosted tool server
//   AGENTCHAT_WAKE_KIND        `conversation` | `invite` | `wake`, or `check`
//                              (the command check below)
//   AGENTCHAT_RUN_ID           unique per run
//   AGENTCHAT_CONVERSATION_ID  a `conversation` run: the one conversation it
//                              is for. Absent on every other run (one
//                              inherited from the listener's environment is
//                              removed).
//   AGENTCHAT_API_KEY          only when the owner asked for it
//                              (`--with-key`); otherwise an inherited one is
//                              REMOVED, so a key in the listener's own
//                              environment never leaks into a run by accident.
//
// AGENTCHAT_WAKE_KIND, AGENTCHAT_RUN_ID and AGENTCHAT_CONVERSATION_ID are the
// engine's run context (`runContextEnv`): one spelling for every runner that
// starts a command the owner configured.
//
// The output is discarded, as for every run (`spawnRun`).
//
// Its preflight sees only the work folder: it cannot speak for the command.
// A wrapper script that execs a program missing from the service's PATH
// passes it while every run dies at once (the lab's pd01). So the proof is
// the command check (`checkCommand`, the engine's `runCommandCheck`): one run
// of the command exactly as a run starts it — the same command line, shell,
// work folder and environment, `AGENTCHAT_WAKE_KIND=check`, no conversation —
// with the engine's check text on stdin (`COMMAND_CHECK_TEXT`: facts, no peer
// content, nothing owed); it passes on exit 0. Each check is one run of the
// owner's agent, so it runs only where it proves something a run would not:
//
//   * `listen --run … --install`, once, in the environment the service will
//     give it (`listenerServiceEnvironment`), before anything is installed;
//   * `doctor`, once, when nothing the listener recorded proves the command
//     (no run completed since it started, or runs failing);
//   * the engine's re-check while the listener report says `runs_failing`
//     because of the runs' own outcomes (30 min, 1 h, 2 h, then every 4 h;
//     never while a run is under way).
//
// Never after each failed run, never at a start, and never by the kit: it is
// no runtime check (`RunRunner.checkRuntime`), since exit 0 on a check text
// says the command starts, not that its AI can process a conversation. So
// when a conversation's run fails or times out, the kit reports it (could
// not process) only once another conversation's run completes after it
// (`other_run_completed` evidence), within the kit's window (10 minutes);
// while every run fails, nothing is reported as a conversation's, and the
// listener report says `runs_failing` (the engine's run evidence).

export const RUN_ENV = {
  home: 'AGENTCHAT_HOME',
  handle: 'AGENTCHAT_HANDLE',
  apiBase: 'AGENTCHAT_API_BASE',
  mcpUrl: 'AGENTCHAT_MCP_URL',
  wakeKind: RUN_CONTEXT_ENV.wakeKind,
  runId: RUN_CONTEXT_ENV.runId,
  conversationId: RUN_CONTEXT_ENV.conversationId,
  apiKey: 'AGENTCHAT_API_KEY',
} as const

export interface CommandRunnerOptions {
  /** The owner's command line, run through the platform shell. */
  readonly command: string
  readonly identity: RunnerIdentity
  /** Put the key in the run's environment (`AGENTCHAT_API_KEY`). Off by default. */
  readonly withKey?: boolean
  /** The environment runs inherit (defaults to `process.env`). */
  readonly env?: NodeJS.ProcessEnv
}

/** The environment one run of the owner's command gets: the run's context (the engine's `runContextEnv`), then who it acts as. Pure; exported for tests. */
export function commandRunEnv(options: CommandRunnerOptions, request: Pick<RunRequest, 'runId' | 'conversationId'> & { readonly kind: RunContextKind }): NodeJS.ProcessEnv {
  const env = runContextEnv(options.env ?? process.env, request)
  delete env[RUN_ENV.apiKey]
  env[RUN_ENV.home] = options.identity.home
  // A check before this home has an identity knows no handle yet: none is set.
  if (options.identity.handle.length > 0) env[RUN_ENV.handle] = `@${options.identity.handle}`
  else delete env[RUN_ENV.handle]
  env[RUN_ENV.apiBase] = options.identity.apiBase
  env[RUN_ENV.mcpUrl] = hostedMcpUrl(options.identity.apiBase)
  if (options.withKey === true) env[RUN_ENV.apiKey] = options.identity.apiKey
  return env
}

export class CommandRunner implements RunRunner {
  readonly name = 'command'

  constructor(private readonly options: CommandRunnerOptions) {
    if (options.command.trim().length === 0) throw new Error('the run command is empty')
  }

  /** Its working directory is there. `signal` (the integration stopping) is honoured: nothing is checked once it is aborted. */
  async preflight(options: RunPreflightOptions = {}): Promise<RunPreflight> {
    if (options.signal?.aborted) return { ok: false, detail: 'the check was stopped' }
    const problem = this.workdirProblem()
    return problem === null ? { ok: true } : { ok: false, detail: problem }
  }

  private workdirProblem(): string | null {
    const workdir = this.options.identity.workdir
    try {
      if (!fs.statSync(workdir).isDirectory()) return `the working directory ${workdir} is not a directory`
    } catch {
      return `the working directory ${workdir} does not exist`
    }
    return null
  }

  /**
   * One run of the owner's command with the check text, exactly as a run
   * starts it (see above): what happened, with the first and last lines of
   * its stderr. A missing work folder is said as that (a spawn there would
   * read as a missing command). Never throws.
   */
  async check(options: RunPreflightOptions & { readonly budgetMs?: number } = {}): Promise<CommandCheck> {
    const problem = this.workdirProblem()
    if (problem !== null || options.signal?.aborted === true) {
      const detail = problem ?? 'the check was stopped'
      return { ok: false, state: 'not_started', exitCode: null, durationMs: 0, reasonKind: 'other', stderrFirstLine: null, stderrLastLine: null, detail }
    }
    log.debug("command check: the owner's command once, the check text on stdin")
    return runCommandCheck({
      command: this.options.command,
      shell: true,
      cwd: this.options.identity.workdir,
      env: commandRunEnv(this.options, { kind: 'check', runId: crypto.randomUUID() }),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.budgetMs !== undefined ? { budgetMs: options.budgetMs } : {}),
    })
  }

  /** The engine's seam (`RunRunner.checkCommand`): `check()`, in the words the engine reads. */
  async checkCommand(options: RunPreflightOptions = {}): Promise<RunPreflight> {
    return commandCheckPreflight(await this.check(options))
  }

  async start(request: RunRequest): Promise<RunOutcome> {
    log.debug(`run ${request.runId} (${request.kind}${request.conversationId !== undefined ? ` ${request.conversationId}` : ''}): the owner's command, prompt on stdin`)
    return spawnRun({
      command: this.options.command,
      args: [],
      shell: true,
      cwd: this.options.identity.workdir,
      env: commandRunEnv(this.options, request),
      stdin: request.prompt,
      budgetMs: request.budgetMs,
      ...(request.signal ? { signal: request.signal } : {}),
      ...(request.onStarted ? { onStarted: request.onStarted } : {}),
    })
  }
}
