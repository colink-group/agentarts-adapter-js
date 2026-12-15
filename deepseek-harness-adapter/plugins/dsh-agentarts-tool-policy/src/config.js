/**
 * Resolve the deployment allow list and translate AgentArts capability names
 * into DSH tool names.
 *
 * `allowed_tools` accepts only explicitly mapped capability names. Once it is
 * configured (and does not contain the `*` wildcard), every global tool the list
 * does not name — after translation — is denied.
 *
 * Names without an explicit mapping (such as `read` and `read_image`) are
 * reported as unknown. A list of only unknown names denies every global tool.
 * An absent or empty list or the wildcard permits everything.
 *
 * @module dsh-agentarts-tool-policy/config
 */

/** Canonical environment key the Adapter writes into the DSH child environment. */
export const ALLOW_ENV = 'AGENTARTS_ALLOWED_TOOLS'

/** AgentArts `allowed_tools` wildcard: every tool is permitted, no restriction. */
const WILDCARD = '*'

/**
 * AgentArts platform capability name → DSH tool name(s).
 *
 * `bash`/`pwsh` are platform-conditional in DSH (only one is registered per OS),
 * so both are emitted as candidates. `list_files` has no DSH equivalent: DSH
 * lists files via `glob`.
 */
const AGENTARTS_TO_DSH = {
  bash: ['bash', 'pwsh'],
  read_file: ['read'],
  write_file: ['write'],
  edit_file: ['edit'],
  glob: ['glob'],
  list_files: ['glob'],
  grep: ['grep'],
  skill: ['skill'],
  office_render: ['office_render'],
  office_convert: ['office_convert'],
  office_recalculate: ['office_recalculate'],
  load_workspace_dependencies: ['load_workspace_dependencies'],
  present: ['present'],
  ask_user_question: ['ask_user_question'],
  schedule_create: ['schedule_create'],
  schedule_edit: ['schedule_edit'],
  schedule_list: ['schedule_list'],
  schedule_view: ['schedule_view'],
}

const PLAYGROUND_TO_DSH = {
  ...AGENTARTS_TO_DSH,
  browser: ['agentarts_browser'],
  code_interpreter: ['agentarts_code_interpreter'],
}

/**
 * @param {unknown[]} [list]
 * @returns {string[]}
 */
function normalize(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const result = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const entry = item.trim()
    if (entry === '' || seen.has(entry)) continue
    seen.add(entry)
    result.push(entry)
  }
  return result
}

/**
 * @param {string | undefined} value
 * @returns {string[] | null} the parsed names, or null when the variable is
 *   absent, empty, or not a JSON array (i.e. no whitelist was configured).
 *   An explicit `[]` is treated as "no whitelist" (permit everything).
 */
function parseAllowEnv(value) {
  if (value === undefined || value === '') return null
  let parsed
  try {
    parsed = JSON.parse(value)
  } catch {
    return null
  }
  if (!Array.isArray(parsed)) return null
  const names = normalize(parsed)
  return names.length > 0 ? names : null
}

/**
 * @param {object} [rawConfig]
 * @returns {{ specified: boolean, wildcard: boolean, tools: string[], unknown: string[] }}
 *   `specified: false` means no whitelist was configured (permit everything),
 *   including an absent field, `["*"]` and `[]`.
 *   `wildcard: true` means `*` was named (permit everything).
 *   `unknown` lists configured names that are not AgentArts capabilities; they
 *   grant nothing. `tools` is the translated allow list, so an empty `tools`
 *   denies every global tool.
 *
 * A config-row `allow` only counts as configured when it is non-empty; the
 * bundle patch always ships `allow: []` as a fallback, so an empty row value
 * must mean "no whitelist". The environment follows the same rule: only a
 * non-empty list (or one containing unknown names) restricts.
 */
export function resolveAllowList(rawConfig) {
  const envNames = parseAllowEnv(process.env[ALLOW_ENV])
  const configAllow = Array.isArray(rawConfig?.allow) && rawConfig.allow.length > 0
    ? normalize(rawConfig.allow)
    : null
  const rawPlayground = process.env.AGENTARTS_PLAYGROUND_ALLOWED_TOOLS
  if (rawPlayground === undefined) return translate(envNames ?? configAllow)
  const deployment = translate(envNames ?? configAllow, PLAYGROUND_TO_DSH)
  const playground = translate(normalize(JSON.parse(rawPlayground)), PLAYGROUND_TO_DSH)
  if (playground.wildcard) return deployment
  if (!deployment.specified || deployment.wildcard) return playground
  return {
    ...playground,
    tools: playground.tools.filter(tool => deployment.tools.includes(tool)),
    unknown: [...deployment.unknown, ...playground.unknown],
  }
}

function translate(names, map = AGENTARTS_TO_DSH) {
  if (names === null) return { specified: false, wildcard: false, tools: [], unknown: [] }
  if (names.includes(WILDCARD)) return { specified: true, wildcard: true, tools: [], unknown: [] }

  const tools = new Set()
  const unknown = []
  for (const name of names) {
    const dsh = Object.hasOwn(map, name) ? map[name] : undefined
    if (dsh === undefined) {
      unknown.push(name)
      continue
    }
    for (const tool of dsh) tools.add(tool)
  }
  return { specified: true, wildcard: false, tools: [...tools], unknown }
}
