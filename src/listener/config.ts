import * as path from 'node:path'
import { z } from 'zod'
import { agentDesk, DEFAULT_RUN_PROFILE, describeRunProfile, isRunProfile, ownProfileLine as engineOwnProfileLine, RUN_PROFILES, sameFolder, type RunProfile, type RunWorkdir } from '@agentchatme/agent-core'
import { PRESETS, presetNamed } from '@agentchatme/agent-core/presets'
import { atomicWriteFile, readJsonFile } from '@agentchatme/agent-core'

// ─── What the installed listener runs ───────────────────────────────────────
//
// `agentchat listen --install` writes the owner's choice into the identity
// home (`listener.json`, owner-only) and registers a service that runs
// `node <durable listener> --home <home>`. The service reads this file, and
// only this file, to know what to run: the command is the owner's, written by
// the owner, never anything a wake or a message could supply. A foreground
// `agentchat listen` does not need the file; it runs what its flags say.
//
//   run      the owner's command line, through the shell, prompt on stdin
//   preset   a known coding agent's headless mode (`--preset <name>`) with a
//            run profile, acting as this home's agent: `full` (the default:
//            the coding agent's own bypass mode, the agent able to do on this
//            computer what its person can), `own` (the coding agent's own
//            permission settings, with anything that would ask refused),
//            `work` (the shell and edits in its work folder) or `answer` (the
//            AgentChat tools and reads inside its work folder only). Its runs
//            start at the agent's desk, `~/agentchat-agents/<handle>`, unless
//            `--workdir` named another folder
//   forward  each wake POSTed to the owner's endpoint (the `agentchat` dialect)
//
// A preset's profile and work folder are recorded only when they were chosen
// (`--profile` or `AGENTCHAT_RUN_PROFILE`, `--workdir`), so a listener that
// never chose follows the default of the release it runs, as an
// integration's kept switches do.
//
// Versions. 3: this release's, taken exactly as written (no `profile`: the
// default; no `workdir` for a preset: the agent's desk). 2 (0.3.0–0.5.x):
// wrote the profile at every preset install, `own` (then the default)
// whether or not `--profile` was passed, so a version-2 `own` is no choice
// anyone can be held to: it is read as today's default; its `answer`, `work`
// and `full` as written (a version-2 preset without one, which no release
// wrote, is `answer`). 1 (before `own`): wrote `answer` (then the default) at
// every install: its `answer`, or no profile, is today's default; its `work`
// or `full` as written. That reading happens here, in the schema, so the
// service, `listen`, `status` and `doctor` all see the same profile; the file
// itself is not rewritten. A version-1 or -2 preset whose work folder is the
// default those releases wrote, `<home>-workdir` (`formerPresetWorkdir`), is
// read as no folder chosen: its runs move to the desk (`readListenerConfig`,
// which knows the home).

export const LISTENER_CONFIG_FILE = 'listener.json'

/** The `listener.json` version this release writes. */
export const LISTENER_CONFIG_VERSION = 3 as const

const Common = {
  version: z.union([z.literal(1), z.literal(2), z.literal(LISTENER_CONFIG_VERSION)], {
    errorMap: () => ({ message: `expected 1, 2 or ${LISTENER_CONFIG_VERSION} (a newer release wrote it: install the listener again with this one)` }),
  }),
  /** A run is killed past this. Absent: `AGENTCHAT_RUN_BUDGET_MS`, then 60 min. */
  budget_ms: z.number().int().min(1_000).max(2 * 3_600_000).optional(),
  updated_at: z.string(),
}

/** The run's working directory (the owner's, chosen at install). */
const Workdir = z.string().min(1)

/** A `listener.json` as written, any version. */
const ListenerConfigFileSchema = z.discriminatedUnion('mode', [
  z.object({
    ...Common,
    workdir: Workdir,
    mode: z.literal('run'),
    command: z.string().trim().min(1),
    /** Put `AGENTCHAT_API_KEY` in the run's environment. */
    with_key: z.boolean().default(false),
  }),
  z.object({
    ...Common,
    /** Absent: the agent's desk, `~/agentchat-agents/<handle>`. */
    workdir: Workdir.optional(),
    mode: z.literal('preset'),
    preset: z.string().min(1),
    /** Absent: the default (`DEFAULT_RUN_PROFILE`), whatever release runs it. */
    profile: z.enum(RUN_PROFILES).optional(),
  }),
  z.object({
    ...Common,
    workdir: Workdir,
    mode: z.literal('forward'),
    url: z.string().min(1),
  }),
])

type ListenerConfigFile = z.output<typeof ListenerConfigFileSchema>

/** A listener config as this release reads it: always this version, the profile as it means today. */
export type ListenerConfig = ListenerConfigFile & { version: typeof LISTENER_CONFIG_VERSION }
export type PresetListenerConfig = Extract<ListenerConfig, { mode: 'preset' }>

/**
 * The profile a preset file of `version` records, in today's terms (see
 * "Versions" above): a profile someone chose, or undefined for none (the default).
 */
function chosenProfile(version: 1 | 2 | 3, profile: RunProfile | undefined): RunProfile | undefined {
  if (version === 1) return profile === undefined || profile === 'answer' ? undefined : profile
  if (version === 2) return profile === undefined ? 'answer' : profile === 'own' ? undefined : profile
  return profile
}

/**
 * The one place an earlier file is read in today's terms (see "Versions"
 * above): its profile as chosen or not, everything else as written.
 */
function inTodaysTerms(file: ListenerConfigFile): ListenerConfig {
  if (file.mode !== 'preset') return { ...file, version: LISTENER_CONFIG_VERSION }
  const { profile: recorded, ...rest } = file
  const profile = chosenProfile(file.version, recorded)
  return { ...rest, version: LISTENER_CONFIG_VERSION, ...(profile !== undefined ? { profile } : {}) }
}

/** Parses a `listener.json` of any version into this release's terms. Every reader and the writer go through it. */
export const ListenerConfigSchema = ListenerConfigFileSchema.transform(inTodaysTerms)

export type ListenerConfigInput = z.input<typeof ListenerConfigSchema>

export function listenerConfigPath(home: string): string {
  return path.join(home, LISTENER_CONFIG_FILE)
}

/**
 * Where a preset's runs worked by default before 0.6.0: `<home>-workdir`, a
 * folder of its own BESIDE the identity home. Releases since then use the
 * agent's desk; a file that names this folder is read as no folder chosen,
 * and the listener removes it when it is empty.
 */
export function formerPresetWorkdir(home: string): string {
  const resolved = path.resolve(home)
  return path.join(path.dirname(resolved), `${path.basename(resolved)}-workdir`)
}

/** The profile a preset listener runs: the one chosen, else the default. */
export function presetProfileOf(config: PresetListenerConfig): RunProfile {
  return config.profile ?? DEFAULT_RUN_PROFILE
}

/**
 * Where a listener's runs work, as the resident loop is given it: the folder
 * the config names, or for a preset that names none, each agent's desk
 * (`~/agentchat-agents/<handle>`, named by the handle the home serves).
 */
export function listenerWorkdir(config: ListenerConfig): RunWorkdir {
  if (config.workdir !== undefined) return config.workdir
  return (agent) => agentDesk(agent.handle).dir
}

/** The folder a listener's runs work in for the agent `handle`, or null while the home has no agent (a preset's desk needs one). */
export function listenerWorkdirFor(config: ListenerConfig, handle: string | null): string | null {
  if (config.workdir !== undefined) return config.workdir
  if (handle === null) return null
  try {
    return agentDesk(handle).dir
  } catch {
    return null
  }
}

/** A config read from a home, with the folder a preset wrote by default (`formerPresetWorkdir`) read as none chosen. */
function withHome(home: string, config: ListenerConfig): ListenerConfig {
  if (config.mode !== 'preset' || config.workdir === undefined || !sameFolder(config.workdir, formerPresetWorkdir(home))) return config
  const { workdir: _former, ...rest } = config
  return rest
}

export type ListenerConfigRead = { ok: true; config: ListenerConfig } | { ok: false; error: string }

export function readListenerConfig(home: string): ListenerConfigRead {
  const raw = readJsonFile<unknown>(listenerConfigPath(home))
  if (raw === null) return { ok: false, error: `no listener configured (${listenerConfigPath(home)} is missing)` }
  const parsed = ListenerConfigSchema.safeParse(raw)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return { ok: false, error: `${listenerConfigPath(home)} is not a valid listener config (${issue ? `${issue.path.join('.') || 'root'}: ${issue.message}` : 'invalid'})` }
  }
  return { ok: true, config: withHome(home, parsed.data) }
}

/** Writes this release's version, always: an earlier version's input is written as it reads (`inTodaysTerms`, `withHome`). */
export function writeListenerConfig(home: string, config: ListenerConfigInput): ListenerConfig {
  const parsed = withHome(home, ListenerConfigSchema.parse(config))
  atomicWriteFile(listenerConfigPath(home), `${JSON.stringify(parsed, null, 2)}\n`, 0o600)
  return parsed
}

/**
 * What `own` does, in one line, for a preset's runtime (`Claude Code`,
 * `Codex`): the engine's `ownProfileLine(label)`.
 */
export function ownProfileLine(label: string): string {
  return engineOwnProfileLine(label)
}

/**
 * What a preset run of `profile` may do, in one plain line (`label`: the
 * preset's runtime; `preset`: its name, else the preset with that label): the
 * preset's own words (`Preset.describeProfile`), the same its runner writes
 * into the listener's status — a Claude Code `full` run as root, a Codex
 * `answer` run without a file tool. A value that is not a profile reads as
 * `answer`.
 */
export function presetProfileSummary(profile: string, label: string, preset?: string): string {
  const named = preset !== undefined ? presetNamed(preset) : (Object.values(PRESETS).find((p) => p.label === label) ?? null)
  return named !== null ? named.describeProfile(profile) : describeRunProfile(isRunProfile(profile) ? profile : 'answer', label)
}

/**
 * The default an earlier release recorded as if it were chosen (see
 * "Versions" above): a version-1 preset's `answer` (or none), a version-2
 * preset's `own`. Read today as no choice, so the listener moves to this
 * release's default; null for anything else (a profile chosen, a version-3
 * file, no file, not a preset).
 */
export function formerDefaultProfileIn(home: string): RunProfile | null {
  const parsed = ListenerConfigFileSchema.safeParse(readJsonFile<unknown>(listenerConfigPath(home)))
  if (!parsed.success || parsed.data.mode !== 'preset') return null
  const { version, profile } = parsed.data
  if (version === 1 && (profile === undefined || profile === 'answer')) return 'answer'
  if (version === 2 && profile === 'own') return 'own'
  return null
}

/**
 * One line for `status`: what the listener runs. Never the key; the command as
 * the owner wrote it. `handle`: the agent the home serves, which names a
 * preset's desk (null while the home has none).
 */
export function describeListenerConfig(config: ListenerConfig, handle: string | null = null): string {
  switch (config.mode) {
    case 'run':
      return `runs \`${config.command}\` in ${config.workdir}${config.with_key ? ' (key in its environment)' : ''}`
    case 'preset': {
      const label = presetNamed(config.preset)?.label ?? config.preset
      const profile = presetProfileOf(config)
      const where = config.workdir ?? `this agent's own folder, ${listenerWorkdirFor(config, handle) ?? '~/agentchat-agents/<handle>'}`
      return `runs the ${config.preset} preset (profile ${profile}${config.profile === undefined ? ', the default' : ''} — ${presetProfileSummary(profile, label, config.preset)}) in ${where}`
    }
    case 'forward':
      return `forwards each wake to ${config.url}`
  }
}
