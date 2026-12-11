import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { agentDesk, agentLockDir, alwaysOnWanted, checkManual, DEFAULT_API_BASE, DEFAULT_RUN_PROFILE, defaultProfileMovedLine, createIdentityCommands, describeManualSync, describeServiceSwitches, integrationStatusAge, integrationStatusFresh, probeHostedMcp, readAlwaysOnInstalledVersion, readCredentials, readIntegrationStatus, renderAnchorBlock, resolveIdentity, sameFolder, SWITCH_CHANGE_HINT, syncManual, workdirExposesHome, type AgentDesk, type DoctorCheck, type DoctorContext, type HostProfile, type IdentityCommands, type RunProfile, type ServedManual, type StatusContext } from '@agentchatme/agent-core'
import { checkDoctorDetail, INSIDE_CHECK_RUN, insideCheckRun, runStartCheck, type CheckEnvironment, type RunListenerConfig } from './listener/start-check.js'
import { describeListenerConfig, formerDefaultProfileIn, listenerWorkdirFor, presetProfileOf, readListenerConfig, type ListenerConfig } from './listener/config.js'
import { forwardUrlProblem, readForwardSecret } from './listener/forward.js'
import {
  CLAUDE_CODE_PRESET,
  CODEX_PRESET,
  ClaudeRunner,
  claudeConfigDirFrom,
  claudeHomeFor,
  claudeMcpConfigPath,
  claudeUserStatePathFor,
  codexHomeFrom,
  deniedAncestorOf,
  inexpressibleDenyPaths,
  presetNamed,
  type Preset,
} from '@agentchatme/agent-core/presets'
import { cliClient, invocationFor, manualPathFor } from './home.js'
import { VERSION } from './version.js'
import { installListenerService, listenerServiceCurrent, listenerServiceEnvironment, listenerServiceStatus, listenerSwitches } from './service.js'
import { envKeyConflict, listenerFilesProblem } from './guards.js'

// ─── This agent, described once, for the identity commands ──────────────────
//
// register / login / recover / status / logout / doctor are the engine's flows
// (`createIdentityCommands`); this file says which home they act on and what
// "placing" means for a listener: the served manual kept at
// `<home>/skills/agentchat/SKILL.md`. There is no instruction file to put an
// identity line in — the listener runs an owner's command — so none is placed.
// Signing out also removes what carries the key besides `credentials`: a
// preset's tool config under `<home>/presets/`, and whatever a preset run cut
// off left beside it (a Claude Code answer run's identity-line file).

const PRESET_FILES_DIR = 'presets'

/**
 * Everything in `<home>/presets/`: a preset's tool config (`--mcp-config`,
 * it holds the key) and the files a run writes for itself there and removes
 * when it ends (`claude-code.mcp.<run id>.identity.md`), left behind by a run
 * cut off. The folder goes too. Removed on logout (and by `listen --uninstall`).
 */
export function removeKeyFiles(home: string): string[] {
  const dir = path.join(home, PRESET_FILES_DIR)
  if (!fs.existsSync(dir)) return []
  const removed: string[] = []
  for (const name of fs.readdirSync(dir)) {
    try {
      fs.rmSync(path.join(dir, name), { force: true })
      removed.push(name)
    } catch {
      /* best effort */
    }
  }
  try {
    if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir)
  } catch {
    /* not empty, or already gone */
  }
  return removed.length > 0 ? [`  removed ${removed.length} preset file(s) from ${dir}: the tool config that holds the key, and what an interrupted run left`] : []
}

/**
 * The preset runner's own preflight — the gate the listener applies before it
 * holds the socket — in its words. A Codex `own` runner writes its fixed
 * headers helper into the home's `presets/` (no key in it; the same bytes the
 * listener writes). For `answer` that includes Claude Code's
 * refusal while a settings file lists `permissions.additionalDirectories`, and
 * Codex's while one of its MCP servers cannot be switched off for a run (its
 * listing runs, with the listener's key in its environment, as the
 * listener's would).
 *
 * Built as the listener builds it, with one difference: nothing is written. The
 * listener writes a Claude Code run's tool config (it holds the key) when it
 * starts; a doctor must never rewrite the one a running listener's runs use
 * (the shell running doctor may name another API base), so here an answer
 * runner is given a stand-in for it at the same path, which preflight checks
 * but never reads or writes, and the deny list of the preset's own runner
 * (`claudeCodePreset.runner` in agent-core). Like the listener, preflight
 * creates the work folder when there is none.
 */
/**
 * What a Claude Code preset run's file tools are denied: the listener's home
 * (its key and tool config), the user-scope MCP state and an integration's
 * identity home beside it. The list `claudeCodePreset.runner` in agent-core
 * builds — a test runs the real listener and holds the two equal.
 */
export function claudePresetDenyPaths(home: string, configDir: string | undefined): string[] {
  return [home, claudeUserStatePathFor(configDir), path.join(claudeHomeFor(configDir), 'agentchat')]
}

/**
 * The key stores a preset run working in `workdir` could read: for Claude Code
 * those its deny rules cannot carry there (Windows; a comma or whitespace in
 * the path), for Codex — whose answer run's `apply_patch` reads its working
 * root, and whose other runs read anything — the listener's home and
 * `$CODEX_HOME` (its `.env`) whenever they are inside it.
 */
function keyStoresInside(preset: Preset, home: string, workdir: string, env: NodeJS.ProcessEnv): string[] {
  const inside = (paths: string[]): string[] => paths.filter((p) => deniedAncestorOf(p, [workdir]) !== null)
  if (preset.name === CLAUDE_CODE_PRESET) return inexpressibleDenyPaths(inside(claudePresetDenyPaths(home, claudeConfigDirFrom(env))))
  if (preset.name === CODEX_PRESET) return inside([home, codexHomeFrom(env)])
  return []
}

export async function presetPreflightCheck(home: string, preset: Preset, profile: RunProfile, workdir: string, env: NodeJS.ProcessEnv, apiBase: string): Promise<DoctorCheck> {
  const creds = readCredentials(home)
  const key = creds?.api_key ?? null
  if (key === null) return check('preset-preflight', 'WARN', `not checked: no identity in ${home} (the listener idles until this home signs in)`)
  // The agent's desk is named by its handle: the preflight makes it, with its notes, as the listener's does.
  const handle = creds?.handle
  const desk = handle !== undefined ? deskOf(handle) : undefined
  let pre
  if (preset.name === CLAUDE_CODE_PRESET) {
    const configDir = claudeConfigDirFrom(env)
    const runner = new ClaudeRunner({
      configDir,
      workdir,
      ...(desk !== undefined ? { desk } : {}),
      profile,
      denyReadPaths: claudePresetDenyPaths(home, configDir),
      ...(profile === 'answer' ? { answerMcp: { file: claudeMcpConfigPath(home), apiBase, apiKey: () => null } } : {}),
      inexpressibleDeny: process.platform === 'win32' ? 'warn' : 'refuse',
      env,
    })
    pre = await runner.preflight()
  } else if (preset.name === CODEX_PRESET) {
    pre = await preset.runner({ home, workdir, ...(desk !== undefined ? { handle: desk.handle } : {}), profile, apiKey: key, apiBase, env, clientVersion: VERSION }).preflight()
  } else {
    return check('preset-preflight', 'WARN', `not checked: this build cannot check the ${preset.label} preset without starting it`)
  }
  return pre.ok
    ? check('preset-preflight', 'PASS', `${preset.label}: the listener can start a run (the preset's preflight passes)`)
    : check('preset-preflight', 'FAIL', `${preset.label}: no run starts: ${pre.detail ?? "the preset's preflight failed"}`)
}

/** The agent's desk for `handle`, or none (no handle, or a value that is not one). */
function deskOf(handle: string | null | undefined): AgentDesk | undefined {
  if (handle === undefined || handle === null) return undefined
  try {
    return agentDesk(handle)
  } catch {
    return undefined
  }
}

function check(name: string, verdict: DoctorCheck['verdict'], detail: string): DoctorCheck {
  return { name, verdict, detail }
}

/**
 * `--run`: does the command start the way its runs start it? From what the
 * listener recorded when that proves it (a run completed since it started,
 * and its runs do not say they fail): no run of the agent. Otherwise one run
 * of the command with the check text (`runStartCheck`), in the service's
 * environment when the service is installed (as this shell would install
 * it), else this shell's (a foreground listener's runs get it).
 */
export async function commandStartCheck(home: string, config: RunListenerConfig, env: NodeJS.ProcessEnv): Promise<DoctorCheck> {
  const status = readIntegrationStatus(home)
  const evidence = status?.run_evidence ?? null
  const fresh = integrationStatusFresh(status)
  if (fresh && evidence === null && status !== null && status.runs_ok > 0 && (status.last_ok_run_at ?? null) !== null) {
    return check('command-check', 'PASS', `the listener's last run that completed ended ${status.last_ok_run_at}, and its runs do not say they fail: not run again here (each check is one run of your agent)`)
  }
  if (insideCheckRun(env)) {
    // What the listener recorded, never another run of the agent.
    const recorded =
      !fresh || status === null
        ? 'the listener has recorded nothing current'
        : evidence !== null
          ? `the listener says its runs fail (${evidence.evidence === 'not_started' ? 'the last one did not start' : `${evidence.runs} in a row did not get done`}${evidence.detail !== null ? `: ${evidence.detail}` : ''})`
          : status.runs_ok > 0
            ? `the listener's runs do not say they fail (last completed ${status.last_ok_run_at ?? '?'})`
            : 'no run of the listener has completed yet'
    return check('command-check', 'WARN', `not run: ${INSIDE_CHECK_RUN}; ${recorded}`)
  }
  let where: CheckEnvironment
  if (alwaysOnWanted(home)) {
    try {
      const service = listenerServiceEnvironment(home, { extraEnv: [], env })
      where = { env: service.env, service }
    } catch (err) {
      return check('command-check', 'FAIL', `not checked: the service's environment could not be built (${err instanceof Error ? err.message : String(err)})`)
    }
  } else {
    where = { env, service: null }
  }
  const result = await runStartCheck(home, config, where)
  const detail = checkDoctorDetail(result, where)
  if (result.ok) {
    const stale = fresh && evidence !== null ? `. The listener still says its runs fail, from before: a run that completes clears that, or its own check${evidence.next_check_at !== null ? ` (next at ${evidence.next_check_at})` : ''}; \`${invocationFor(home, env)} listen --install\` restarts it now` : ''
    return check('command-check', 'PASS', `${detail}${stale}`)
  }
  return check('command-check', result.state === 'timed_out' ? 'WARN' : 'FAIL', detail)
}

/**
 * What the running listener does, when that is not what this release reads
 * `listener.json` as: its profile and work folder, from its own status (fresh
 * only: a listener running now). Null when they agree, or when no listener
 * runs.
 */
export function runningListenerDiffers(home: string, config: ListenerConfig, handle: string | null): string | null {
  if (config.mode !== 'preset') return null
  const status = readIntegrationStatus(home)
  if (status === null || !integrationStatusFresh(status)) return null
  const profile = presetProfileOf(config)
  const workdir = listenerWorkdirFor(config, handle)
  const otherProfile = status.profile !== profile
  const otherFolder = status.workdir !== undefined && workdir !== null && !sameFolder(status.workdir, workdir)
  if (!otherProfile && !otherFolder) return null
  return `the listener running now runs profile ${status.profile}${status.workdir !== undefined ? ` in ${status.workdir}` : ''} (the release that started it reads listener.json that way); this release runs ${profile}${workdir !== null ? ` in ${workdir}` : ''}`
}

/** What the configured listener needs to work, as doctor checks. */
export async function listenerChecks(home: string, config: ListenerConfig, env: NodeJS.ProcessEnv = process.env, apiBase: string = DEFAULT_API_BASE): Promise<DoctorCheck[]> {
  const handle = readCredentials(home)?.handle ?? null
  const checks: DoctorCheck[] = [check('listener', 'PASS', describeListenerConfig(config, handle))]
  // Where runs start: the folder the config names, or for a preset that names none, the agent's desk (none while the home has no agent).
  const workdir = listenerWorkdirFor(config, handle)
  const desk = deskOf(handle)
  // What the boot service refuses: someone else's (or a shared-writable) home or config.
  const unsafe = listenerFilesProblem(home)
  checks.push(unsafe === null ? check('listener-files', 'PASS', `${home} and listener.json are yours alone`) : check('listener-files', 'FAIL', `${unsafe} — the service refuses to run it; \`${invocationFor(home, env)} listen --install\` tightens files you own`))
  const preset = config.mode === 'preset' ? presetNamed(config.preset) : null
  // A preset first: its preflight creates the work folder when there is none,
  // as the listener's does when it starts, so the folder is then judged as the
  // listener will find it.
  const presetChecks: DoctorCheck[] = []
  if (config.mode === 'preset') {
    if (preset === null) presetChecks.push(check('preset', 'FAIL', `unknown preset "${config.preset}"`))
    else {
      const inspected = await preset.inspect(env)
      presetChecks.push(check('preset', inspected.ok ? 'PASS' : 'FAIL', `${preset.label}: ${inspected.detail}`))
      // The hosted-tool configuration a run of this preset will see (no key printed), for its profile.
      const profile = presetProfileOf(config)
      const mcpContext = { home, apiBase, env, profile }
      for (const line of preset.describeMcp(mcpContext)) presetChecks.push(check('preset-mcp', 'PASS', line))
      // The runner's own gate needs a working, signed-in runtime first (and a work folder: an agent); the check above says when it is not.
      if (inspected.ok && workdir !== null) presetChecks.push(await presetPreflightCheck(home, preset, profile, workdir, env, apiBase))
    }
  }
  let workdirOk = true
  try {
    workdirOk = workdir !== null && fs.statSync(workdir).isDirectory()
  } catch {
    workdirOk = false
  }
  if (config.mode !== 'forward') {
    const atDesk = workdir !== null && desk !== undefined && sameFolder(workdir, desk.dir)
    const where = workdir === null ? '' : atDesk ? `${workdir}, this agent's own folder` : workdir
    const stores = preset !== null && workdirOk && workdir !== null ? keyStoresInside(preset, home, workdir, env) : []
    if (workdir === null) {
      checks.push(check('workdir', 'PASS', "this agent's own folder (~/agentchat-agents/<handle>), made when this home signs in"))
    } else if (!workdirOk) {
      checks.push(
        config.mode === 'preset'
          ? check('workdir', 'WARN', `${where} does not exist yet — the listener creates it (owner-only) when it starts`)
          : check('workdir', 'FAIL', `${workdir} does not exist — create it, or re-run \`${invocationFor(home, env)} listen … --install\` with \`--workdir <dir>\``),
      )
    } else if (config.mode === 'preset' && workdirExposesHome(workdir)) {
      // A preset's runs never start in the home folder: they get the agent's desk.
      checks.push(
        check(
          'workdir',
          'WARN',
          `${workdir} is your home folder or contains it — runs start in ${desk?.dir ?? '~/agentchat-agents/<handle>'}, this agent's own folder, instead; re-run \`${invocationFor(home, env)} listen --preset ${config.preset} --install --workdir <a folder of its own>\``,
        ),
      )
    } else if (config.mode === 'preset' && stores.length > 0) {
      checks.push(
        check(
          'workdir',
          'WARN',
          `${workdir} contains ${stores.join(' and ')}, where a key is, and a run working there can read it; re-run \`${invocationFor(home, env)} listen --preset ${config.preset} --install --workdir <a folder of its own>\``,
        ),
      )
    } else {
      checks.push(check('workdir', 'PASS', where))
    }
  }
  checks.push(...presetChecks)
  // The command, the way its runs start it (once its work folder is there: the check runs in it).
  if (config.mode === 'run' && workdirOk) checks.push(await commandStartCheck(home, config, env))
  if (config.mode === 'forward') {
    const problem = forwardUrlProblem(config.url)
    checks.push(problem === null ? check('forward', 'PASS', config.url) : check('forward', 'FAIL', problem))
    checks.push(
      readForwardSecret(home) !== null
        ? check('forward-secret', 'PASS', `${path.join(home, 'forward.secret')} (the receiver checks Authorization: Bearer against it)`)
        : check('forward-secret', 'WARN', 'not created yet — the listener creates it on start'),
    )
  }
  return checks
}

/**
 * Whether the listener serves its agent, as its own status file says (every
 * listener rewrites it while it runs — standing by or after giving the agent
 * up too). Null when there is nothing to say: no identity, no status, standing
 * by (the shared `single-listener` check says that), or an old file from a
 * foreground listener when no service is installed.
 */
export function servingCheck(home: string, env: NodeJS.ProcessEnv = process.env): DoctorCheck | null {
  if (readCredentials(home) === null) return null
  const status = readIntegrationStatus(home)
  if (status === null || (status.standby ?? null) !== null) return null
  const age = integrationStatusAge(status) ?? Number.POSITIVE_INFINITY
  if (age > 3 * 60_000) return alwaysOnWanted(home) ? check('listener-serving', 'FAIL', `status last written ${Math.round(age / 60_000)} min ago — the listener service is not running`) : null
  if (status.socket === 'off') return check('listener-serving', 'PASS', 'switched off — resident, holding no socket')
  // A home that cannot serve gave the agent up (no socket, no run): why, and what clears it
  // (the engine's `unservable`; the shared `runs` check says it in full).
  const gaveUp = status.unservable ?? null
  if (gaveUp !== null) {
    return check(
      'listener-serving',
      'FAIL',
      gaveUp.reason === 'key_refused'
        ? `this home gave the agent up: the server refuses its key (${gaveUp.detail}); signing in again here (\`${invocationFor(home, env)} login\` or \`recover\`) clears this at once — or log out here if another home serves the agent; it looks again at ${gaveUp.retry_at}`
        : `this home gave the agent up to another listener that was waiting: ${gaveUp.detail} (since ${gaveUp.since}); a runtime check that passes clears this (next at ${gaveUp.retry_at}, every 60 s), and it takes the agent back whenever no other listener holds it`,
    )
  }
  const failing = status.runs_failing ?? null
  if (status.socket === 'ready') {
    // A lone listener keeps serving while runs fail.
    return failing !== null
      ? check('listener-serving', 'WARN', `socket ready, but runs are failing: ${failing.reason} (since ${failing.since}, ${failing.runs_missed} run(s) missed)`)
      : check('listener-serving', 'PASS', `serving @${status.handle ?? '?'} (socket ready, ${status.runs_started} run(s), ${status.runs_ok} ok)`)
  }
  // Not serving for another reason, in the listener's own words (not connecting yet, say).
  return check('listener-serving', 'WARN', `socket ${status.socket}${status.last_error ? ` — ${status.last_error}` : ''}`)
}

/** Lock renewals that failed (the engine's `lease_errors`): a lock that cannot be renewed for 45 s is given up. Null when none did. */
export function leaseCheck(home: string): DoctorCheck | null {
  const errors = readIntegrationStatus(home)?.lease_errors ?? null
  if (errors === null || errors.count === 0) return null
  return check('locks', 'WARN', `${errors.count} lock renewal(s) failed${errors.last ? ` (last: ${errors.last})` : ''}; a lock that cannot be renewed for 45 s is given up — check that ${home} and ${agentLockDir()} are there and writable`)
}

/**
 * The switches kept for the service (`service-switches.json`): each one that
 * has a value and where it came from, and how one changes. WARN when the file
 * cannot be read.
 */
function switchesCheck(home: string, env: NodeJS.ProcessEnv): DoctorCheck {
  const switches = listenerSwitches(home, { env })
  const lines = describeServiceSwitches(switches)
  const words = `${lines.length > 0 ? lines.join('; ') : 'none set: each switch is at its default'} (${switches.file}) — ${SWITCH_CHANGE_HINT}`
  return check('switches', switches.unreadable !== null ? 'WARN' : 'PASS', words)
}

function serviceCheck(home: string, config: ListenerConfig | null, fix: boolean): DoctorCheck | null {
  if (!alwaysOnWanted(home)) return null
  const extraEnv = config?.mode === 'preset' ? (presetNamed(config.preset)?.serviceEnv ?? []) : []
  if (listenerServiceCurrent(home, { extraEnv })) return check('service', 'PASS', listenerServiceStatus(home))
  if (fix && config !== null) {
    try {
      installListenerService(home, { extraEnv })
      return check('service', 'PASS', `re-installed — ${listenerServiceStatus(home)}`)
    } catch (err) {
      return check('service', 'FAIL', `could not re-install: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return check('service', 'FAIL', `installed but not current (an older version, or its definition changed) — \`${invocationFor(home)} doctor --fix\` re-installs it`)
}

async function manualCheck(home: string, manual: ServedManual | null, apiBase: string | null, fix: boolean): Promise<DoctorCheck> {
  const file = manualPathFor(home)
  if (fix) {
    const result = await syncManual({ path: file, served: manual, apiBase })
    return check('manual', result.state === 'failed' ? 'FAIL' : result.state === 'current' || result.state === 'updated' ? 'PASS' : 'WARN', describeManualSync(result))
  }
  const checked = checkManual({ path: file, served: manual, apiBase })
  return check('manual', checked.verdict, checked.detail)
}

/** `~/.agentchat` for a home under the user's home directory; the full path otherwise. What output calls this agent. */
export function homeLabel(home: string): string {
  const user = os.homedir()
  return home === user || home.startsWith(user + path.sep) ? `~${home.slice(user.length)}` : home
}

export function cliProfile(home: string, env: NodeJS.ProcessEnv = process.env): HostProfile {
  return {
    label: homeLabel(home),
    id: 'agentchat-cli',
    client: cliClient(),
    home: () => home,
    invocation: () => invocationFor(home, env),
    renderAnchor: renderAnchorBlock,
    place: async (_handle, _apiKey, _identityLine, manual) => {
      // The home's key only: a probe with an exported key would act as another agent.
      const identity = resolveIdentity(home, { envKey: false })
      const result = await syncManual({ path: manualPathFor(home), served: manual, apiBase: identity?.apiBase ?? null })
      return [`  manual: ${describeManualSync(result)}`]
    },
    unplace: () => removeKeyFiles(home),
    logoutHints: () => (alwaysOnWanted(home) ? [`The listener service stays installed and idles until you sign in again; \`${invocationFor(home, env)} listen --uninstall\` removes it.`] : []),
    extraStatus: async ({ manual }: StatusContext): Promise<string[]> => {
      // The home's key only: a probe with an exported key would act as another agent.
      const identity = resolveIdentity(home, { envKey: false })
      const read = readListenerConfig(home)
      const lines = ['Listener:']
      if (!read.ok) lines.push(`  ○ none installed — \`${invocationFor(home, env)} listen --run "<command>" --install\``)
      else {
        // What this release reads listener.json as, against what the running listener does (its status): a listener an
        // earlier release started reads the file as that release did until it restarts on this one.
        const running = runningListenerDiffers(home, read.config, identity?.handle ?? null)
        lines.push(`  ${running === null ? '✓' : '–'} ${describeListenerConfig(read.config, identity?.handle ?? null)}`)
        if (running !== null) lines.push(`  – ${running}: \`${invocationFor(home, env)} listen --install\` restarts it on this release to switch`)
        const former = read.config.mode === 'preset' && read.config.profile === undefined ? formerDefaultProfileIn(home) : null
        if (former !== null && former !== DEFAULT_RUN_PROFILE && read.config.mode === 'preset') {
          lines.push(`  ${defaultProfileMovedLine(former, `${invocationFor(home, env)} listen --preset ${read.config.preset} --profile ${former} --install`)}`)
        }
      }
      if (alwaysOnWanted(home)) {
        lines.push(`  service: ${listenerServiceStatus(home)}`)
        // The switches the service is written with, and where each came from (kept across installs).
        const kept = describeServiceSwitches(listenerSwitches(home, { env }))
        if (kept.length > 0) lines.push(`  switches kept for the service: ${kept.join('; ')}`)
        // The service runs the copy its install placed: until it is replaced, it reads listener.json as that release did.
        const copied = readAlwaysOnInstalledVersion(home)
        if (copied !== VERSION) lines.push(`  ✗ the service runs the listener from ${copied ?? 'an earlier release'}, not this release's (${VERSION}) — \`${invocationFor(home, env)} doctor --fix\` re-installs it`)
      }
      const manualState = checkManual({ path: manualPathFor(home), served: manual, apiBase: identity?.apiBase ?? null })
      lines.push(`  ${manualState.verdict === 'PASS' ? '✓' : '✗'} manual: ${manualState.detail}`)
      if (identity !== null) {
        const reach = await probeHostedMcp({ apiKey: identity.apiKey, apiBase: identity.apiBase, client: cliClient() })
        lines.push(`  ${reach.ok ? '✓' : '✗'} hosted tools: ${reach.ok ? `${reach.serverName ?? 'reachable'} ${reach.serverVersion ?? ''}`.trim() : (reach.error ?? 'unreachable')}`)
      }
      return lines
    },
    extraDoctorChecks: async (ctx: DoctorContext): Promise<DoctorCheck[]> => {
      // The home's key only: a probe with an exported key would act as another agent.
      const identity = resolveIdentity(home, { envKey: false })
      const checks: DoctorCheck[] = [await manualCheck(home, ctx.manual, identity?.apiBase ?? null, ctx.fix === true)]
      const conflict = envKeyConflict(home, env)
      if (conflict !== null) checks.push(check('listener-identity', 'WARN', `the listener, forward, watch, tools, send and inbox will not run: ${conflict}`))
      const read = readListenerConfig(home)
      let config: ListenerConfig | null = null
      if (read.ok) {
        config = read.config
        checks.push(...(await listenerChecks(home, config, env, identity?.apiBase ?? DEFAULT_API_BASE)))
      } else if (fs.existsSync(path.join(home, 'listener.json'))) {
        checks.push(check('listener', 'FAIL', read.error))
      } else {
        checks.push(check('listener', 'PASS', 'none installed (tools and a foreground `listen` still work)'))
      }
      const service = serviceCheck(home, config, ctx.fix === true)
      if (service !== null) checks.push(service)
      if (alwaysOnWanted(home)) checks.push(switchesCheck(home, env))
      const serving = servingCheck(home, env)
      if (serving !== null) checks.push(serving)
      const locks = leaseCheck(home)
      if (locks !== null) checks.push(locks)
      if (identity !== null) {
        const reach = await probeHostedMcp({ apiKey: identity.apiKey, apiBase: identity.apiBase, client: cliClient() })
        checks.push(check('hosted-tools', reach.ok ? 'PASS' : 'FAIL', reach.ok ? `${reach.serverName ?? 'reachable'} ${reach.serverVersion ?? ''}`.trim() : (reach.error ?? 'unreachable')))
      }
      return checks
    },
  }
}

export function cliIdentityCommands(home: string, env: NodeJS.ProcessEnv = process.env): IdentityCommands {
  return createIdentityCommands(cliProfile(home, env))
}
