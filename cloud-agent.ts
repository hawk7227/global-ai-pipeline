import { Agent, run, tool, setDefaultOpenAIKey, setTracingExportApiKey } from '@openai/agents'
import { execSync } from 'child_process'
import { readFileSync, writeFileSync, readdirSync, statSync, appendFileSync, existsSync, mkdirSync } from 'fs'
import { resolve, join, relative, sep, dirname } from 'path'
import { z } from 'zod'
import { fetchProtectionSurface, pingControlPlane, reportNote, reportTransition, submitReceipt, submitResult, type ProtectionSurface } from './live-repair/control-plane'
import { guardWorkspaceWrite, commandCanMutateSource, computeCandidateId, candidateDiff } from './live-repair/workspace-guard'

// 2026-12-14: MODEL_API_KEY is stored with a trailing line break (diagnostic run 49314625060: 165 chars, 164 trimmed,
// trimmed key → OpenAI 200). @openai/agents is imported before control-plane.ts normalizes the environment, so it could
// see the raw value and every call failed as "Connection error". Hand the library the trimmed key explicitly.
const modelKey = (process.env.OPENAI_API_KEY || '').trim()
if (modelKey) {
  process.env.OPENAI_API_KEY = modelKey
  setDefaultOpenAIKey(modelKey)
  setTracingExportApiKey(modelKey)
}

// 2026-12-14: the context firewall refuses any single text block over 20,000 characters
// (CONTEXT_FIREWALL_TEXT_BLOCK_TOO_LARGE, run 49318884919), and every tool here could return more: a whole file, the
// whole file index, full command output, every console error. The limit is a deliberate safety boundary, so tools now
// return bounded pieces and say how to ask for the rest instead of the limit being raised.
const TOOL_TEXT_LIMIT = 15000
function clipText(text: string, limit = TOOL_TEXT_LIMIT, keep: 'start' | 'end' = 'start'): string {
  if (text.length <= limit) return text
  const note = `\n[clipped: ${text.length - limit} of ${text.length} characters omitted]\n`
  return keep === 'start' ? text.slice(0, limit) + note : note + text.slice(text.length - limit)
}

// 2026-12-14: the whole request is limited to 60,000 text characters by the context firewall
// (CONTEXT_FIREWALL_REQUEST_TOO_LARGE, run 49321159151): the agent resends its full history every turn, so a long repair
// eventually crosses it. Before each model call, the oldest tool outputs are replaced by a short note (newest first are
// kept whole) until the request fits. Calls and their results stay paired; the task text and the agent's own messages
// are never removed, and the agent can re-run any tool whose old output it needs.
const REQUEST_TEXT_BUDGET = 45000
const OMITTED = '[older tool output omitted to stay within the context limit; call the tool again if you need it]'
function trimModelInput({ modelData }: { modelData: { input: unknown[]; instructions?: string } }) {
  const items = modelData.input.map((item) => (item && typeof item === 'object' ? { ...(item as Record<string, unknown>) } : item))
  const size = () => JSON.stringify(items).length + (modelData.instructions?.length ?? 0)
  for (let index = 1; index < items.length - 1 && size() > REQUEST_TEXT_BUDGET; index += 1) {
    const item = items[index] as Record<string, unknown> | undefined
    if (!item || item.type !== 'function_call_result') continue
    const output = item.output as unknown
    if (typeof output === 'string') item.output = OMITTED
    else if (output && typeof output === 'object' && 'text' in (output as Record<string, unknown>)) item.output = { ...(output as Record<string, unknown>), text: OMITTED }
    else item.output = { type: 'text', text: OMITTED }
  }
  return { ...modelData, input: items as typeof modelData.input }
}
const workspaceDir = process.env.GITHUB_WORKSPACE || process.cwd()
const taskId = requiredEnv('LIVE_REPAIR_TASK_ID')
const appDataUrl = requiredEnv('APP_DATA_URL').replace(/\/$/, '')
const appDataServiceKey = requiredEnv('APP_DATA_SERVICE_KEY')
const resultPath = requiredEnv('LIVE_REPAIR_RESULT_PATH')
const configuredAttempts = Number(requiredEnv('LIVE_REPAIR_MAX_ATTEMPTS'))
if (!Number.isInteger(configuredAttempts) || configuredAttempts < 1) throw new Error('LIVE_REPAIR_MAX_ATTEMPTS must be a positive integer.')

interface RepairTask {
  schemaVersion: '1.0'
  taskId: string
  createdAt: string
  repository: { owner: string; name: string }
  revision: string
  route: string
  userRequest: string
  scope: { authorized: string[]; prohibited: string[] }
  requiredProof: string[]
  evidence: unknown
}

type RepairState =
  | 'RECEIVED' | 'EVIDENCE_VALIDATED' | 'REVISION_ESTABLISHED' | 'LOCATING_SOURCE' | 'DEFECT_REPRODUCED'
  | 'DIAGNOSED' | 'CHECKPOINT_CREATED' | 'PATCHING' | 'STATIC_CHECK' | 'TESTING' | 'BUILDING'
  | 'BEHAVIOR_VERIFY' | 'REGRESSION_VERIFY' | 'ROLLING_BACK' | 'HUMAN_CONFIRMATION_REQUIRED' | 'SUCCEEDED' | 'FAILED'

type VerificationStatus = 'PASS' | 'FAIL' | 'UNAVAILABLE'
type FinalStatus = 'REPAIR_VERIFIED' | 'REPAIR_FAILED' | 'HUMAN_CONFIRMATION_REQUIRED'

interface FinalResult {
  schemaVersion: '1.0'
  taskId: string
  status: FinalStatus
  repository: string
  startingRevision: string
  finalRevision: string | null
  diagnosis: string
  changedFiles: string[]
  verification: Array<{ gate: string; status: VerificationStatus; evidence: string }>
  rollback: { needed: boolean; completed: boolean }
  failureCode: string | null
  humanConfirmationReason: string | null
}

interface BudgetTracker { attempts: number; maxAttempts: number }
const activeBudget: BudgetTracker = { attempts: 0, maxAttempts: configuredAttempts }
let currentState: RepairState = 'LOCATING_SOURCE'
let diagnosis = ''
let checkpointSha: string | null = null
let terminalResult: FinalResult | null = null
let candidateId: string | null = null
let protectionSurface: ProtectionSurface | null = null
const mutationRationales: Array<{ path: string; requirement: string; necessary: boolean }> = []
const baselineChecks: Array<{ name: string; status: 'PASS' | 'FAIL' | 'SKIPPED' | 'DISABLED'; detail?: string | null }> = []
const candidateChecks: Array<{ name: string; status: 'PASS' | 'FAIL' | 'SKIPPED' | 'DISABLED'; detail?: string | null }> = []
const runCorrelationId = `${process.env.GITHUB_RUN_ID || 'local'}-${process.env.GITHUB_RUN_ATTEMPT || '1'}`

const stateTransitions: Record<RepairState, RepairState[]> = {
  RECEIVED: ['EVIDENCE_VALIDATED', 'FAILED'],
  EVIDENCE_VALIDATED: ['REVISION_ESTABLISHED', 'FAILED'],
  REVISION_ESTABLISHED: ['LOCATING_SOURCE', 'FAILED'],
  LOCATING_SOURCE: ['DEFECT_REPRODUCED', 'FAILED', 'HUMAN_CONFIRMATION_REQUIRED'],
  DEFECT_REPRODUCED: ['DIAGNOSED', 'FAILED'],
  DIAGNOSED: ['CHECKPOINT_CREATED', 'FAILED'],
  CHECKPOINT_CREATED: ['PATCHING', 'FAILED'],
  PATCHING: ['STATIC_CHECK', 'ROLLING_BACK', 'FAILED'],
  STATIC_CHECK: ['TESTING', 'BUILDING', 'ROLLING_BACK', 'FAILED'],
  TESTING: ['BUILDING', 'BEHAVIOR_VERIFY', 'ROLLING_BACK', 'FAILED'],
  BUILDING: ['BEHAVIOR_VERIFY', 'ROLLING_BACK', 'FAILED'],
  BEHAVIOR_VERIFY: ['REGRESSION_VERIFY', 'ROLLING_BACK', 'HUMAN_CONFIRMATION_REQUIRED', 'FAILED'],
  REGRESSION_VERIFY: ['SUCCEEDED', 'ROLLING_BACK', 'FAILED'],
  ROLLING_BACK: ['FAILED'],
  HUMAN_CONFIRMATION_REQUIRED: [],
  SUCCEEDED: [],
  FAILED: [],
}

function requiredEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required.`)
  return value
}

function isWithinWorkspace(path: string): boolean {
  const normalizedWorkspace = resolve(workspaceDir)
  const normalizedPath = resolve(path)
  return normalizedPath === normalizedWorkspace || normalizedPath.startsWith(`${normalizedWorkspace}${sep}`)
}

function resolveWorkspacePath(relativePath: string): string {
  const target = resolve(workspaceDir, relativePath)
  if (!isWithinWorkspace(target)) throw new Error(`Path escapes workspace: ${relativePath}`)
  return target
}

function isSensitivePath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/').toLowerCase()
  const base = normalized.split('/').pop() || ''
  return base === '.env' || base.startsWith('.env.') || /(^|[._-])(secret|credential|private[-_]?key)([._-]|$)/.test(base)
}

function shellCommandAllowed(command: string): boolean {
  const trimmed = command.trim()
  if (!trimmed) return false
  const blocked = [
    /(^|\s)(env|printenv)(\s|$)/i,
    /(^|\s)(curl|wget|ssh|scp|nc|netcat)(\s|$)/i,
    /(^|\s)git\s+(push|reset|clean)(\s|$)/i,
    /(^|\s)rm\s+-[^\n]*r[^\n]*f/i,
    /\.env(?:\.|\s|$)/i,
    /(authorization|bearer|api[_-]?key|service[_-]?role[_-]?key|private[_-]?key)/i,
  ]
  return blocked.every((pattern) => !pattern.test(trimmed))
}

/**
 * READ-ONLY task retrieval.
 *
 * This was a general-purpose read/write helper: it carried the Supabase service role and
 * was used to INSERT lifecycle events and PATCH live_repair_tasks, which let the runner
 * write authoritative state around the control plane. It is now restricted to GET, and
 * the method is asserted rather than assumed so a future edit cannot quietly restore
 * write capability through the same function.
 *
 * The remaining read exists because task loading has not been redesigned yet. It cannot
 * change any authoritative state.
 */
async function dataRead(path: string) {
  const response = await fetch(`${appDataUrl}/rest/v1/${path}`, {
    method: 'GET',
    headers: {
      apikey: appDataServiceKey,
      Authorization: `Bearer ${appDataServiceKey}`,
      'Content-Type': 'application/json',
    },
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`Repair data read failed (${response.status}): ${text}`)
  return text ? JSON.parse(text) : null
}

async function loadTask(): Promise<RepairTask> {
  const rows = await dataRead(`live_repair_tasks?id=eq.${encodeURIComponent(taskId)}&select=*`)
  if (!Array.isArray(rows) || rows.length !== 1) throw new Error(`Repair task ${taskId} was not found.`)
  const row = rows[0]
  const task: RepairTask = {
    schemaVersion: '1.0',
    taskId: row.id,
    createdAt: row.created_at,
    repository: { owner: row.repository_owner, name: row.repository_name },
    revision: row.revision,
    route: row.route,
    userRequest: row.user_request,
    scope: { authorized: row.authorized_scope, prohibited: row.prohibited_scope },
    requiredProof: row.required_proof,
    evidence: row.evidence,
  }
  if (task.taskId !== taskId) throw new Error('Loaded repair task ID does not match requested task ID.')
  if (task.revision !== requiredEnv('LIVE_REPAIR_STARTING_REVISION')) throw new Error('Repair task revision does not match checked-out revision.')
  if (task.repository.owner + '/' + task.repository.name !== requiredEnv('GITHUB_REPOSITORY')) throw new Error('Repair task repository does not match workflow repository.')
  return task
}

/**
 * Reports one lifecycle transition to the control plane as it actually occurs.
 *
 * Sequence allocation is gone from here: the application allocates it inside the same
 * transaction as the transition, so two reports cannot collide. The local state machine
 * check is kept as a fast local guard, but the application's decision is authoritative —
 * a refused transition throws, and the runner does not advance `currentState`.
 */
async function emitStatus(state: RepairState, message: string, file: string | null = null, summary: string | null = null) {
  if (state !== currentState && !stateTransitions[currentState].includes(state)) {
    throw new Error(`Invalid live repair state transition: ${currentState} -> ${state}`)
  }
  await reportTransition(taskId, { state, message, file, summary })
  currentState = state
}

/**
 * Submits the candidate result and records the CANONICAL adjudication.
 *
 * The runner no longer writes final_status or final_result. What it submits is a claim;
 * the application re-decides it against the recorded events, the candidate-bound receipts
 * and the integrity evaluation, and may downgrade it. `terminalResult` therefore holds the
 * decided status, not the requested one, so nothing downstream acts on a status the
 * control plane rejected.
 */
async function persistFinalResult(result: FinalResult) {
  const adjudication = await submitResult(taskId, {
    ...result,
    candidateId,
    mutationRationales,
    baselineChecks,
    candidateChecks,
    candidateDiff: checkpointSha ? candidateDiff(workspaceDir, checkpointSha) : null,
  })

  const decided: FinalResult = { ...result, status: adjudication.decidedStatus as FinalStatus }
  if (adjudication.downgraded) {
    console.warn(`Control plane downgraded ${adjudication.claimedStatus} to ${adjudication.decidedStatus}: ${adjudication.reasons.join(' ')}`)
  }

  // The local artifact is workflow continuity only. finalize.ts must not branch on it;
  // it asks the control plane for release authorization instead.
  writeFileSync(resultPath, JSON.stringify({
    ...decided,
    submittedStatus: result.status,
    canonicalStatus: adjudication.decidedStatus,
    deliveryState: adjudication.delivery?.state ?? 'NOT_ELIGIBLE',
    note: 'canonicalStatus is the control plane decision. This file is not authorization to release.',
  }, null, 2), 'utf-8')

  terminalResult = decided
}

function listChangedFiles(): string[] {
  const output = execSync('git status --porcelain', { cwd: workspaceDir, encoding: 'utf-8' })
  return output.split('\n').filter(Boolean).map((line) => line.slice(3).trim()).filter(Boolean)
}

const scanDirectoryTree = tool({
  name: 'scanDirectoryTree',
  description: 'Returns a bounded repository file index for source discovery. Generated, dependency, VCS, and secret-bearing paths are excluded. Pass a folder (e.g. "app" or "components/live-repair") to list only that part; the full index is clipped when large.',
  parameters: z.object({ folder: z.string().nullable().describe('Folder relative to the repository root, or null for the whole repository.') }),
  execute: async ({ folder }) => {
    const files: string[] = []
    const excluded = new Set(['node_modules', '.git', '.vercel', '.next', 'dist', 'build', 'coverage'])
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        if (excluded.has(entry)) continue
        const absolute = join(dir, entry)
        const rel = relative(workspaceDir, absolute)
        if (isSensitivePath(rel)) continue
        if (statSync(absolute).isDirectory()) walk(absolute)
        else files.push(rel)
      }
    }
    const start = folder ? resolveWorkspacePath(folder) : workspaceDir
    walk(start)
    const listing = files.join('\n')
    return { status: 'SUCCESS', total: files.length, files: clipText(listing, TOOL_TEXT_LIMIT), hint: listing.length > TOOL_TEXT_LIMIT ? 'Clipped. Call again with a folder to see the rest.' : null }
  },
})

const readTargetFile = tool({
  name: 'readTargetFile',
  description: 'Reads an exact non-secret workspace file after its path has been established. Large files come back in line ranges: pass startLine/endLine (1-based) to read further.',
  parameters: z.object({ relativePath: z.string(), startLine: z.number().int().min(1).nullable(), endLine: z.number().int().min(1).nullable() }),
  execute: async ({ relativePath, startLine, endLine }) => {
    try {
      if (isSensitivePath(relativePath)) return { status: 'ERROR', message: 'Sensitive files are not readable by the repair agent.' }
      const target = resolveWorkspacePath(relativePath)
      const lines = readFileSync(target, 'utf-8').split('\n')
      const from = Math.max(1, startLine ?? 1)
      let to = Math.min(lines.length, endLine ?? lines.length)
      let content = lines.slice(from - 1, to).join('\n')
      while (content.length > TOOL_TEXT_LIMIT && to > from) { to = from + Math.max(1, Math.floor((to - from) / 2)); content = lines.slice(from - 1, to).join('\n') }
      return { status: 'SUCCESS', totalLines: lines.length, startLine: from, endLine: to, content: clipText(content), more: to < lines.length ? `Lines ${to + 1}-${lines.length} not shown; call again with startLine ${to + 1}.` : null }
    } catch (error) {
      return { status: 'ERROR', message: error instanceof Error ? error.message : String(error) }
    }
  },
})

const recordDiagnosis = tool({
  name: 'recordDiagnosis',
  description: 'Records a source-backed diagnosis only after the reported condition and active source mechanism have been established.',
  parameters: z.object({ diagnosis: z.string().min(1), evidenceSummary: z.string().min(1) }),
  execute: async ({ diagnosis: value, evidenceSummary }) => {
    if (currentState !== 'LOCATING_SOURCE') return { status: 'ERROR', message: `Diagnosis cannot be recorded from ${currentState}.` }
    await emitStatus('DEFECT_REPRODUCED', 'Reported condition established from task evidence and repository investigation.', null, evidenceSummary)
    diagnosis = value
    await emitStatus('DIAGNOSED', 'Responsible active source mechanism established.', null, value)
    return { status: 'SUCCESS', diagnosis: value }
  },
})

const createSourceCheckpoint = tool({
  name: 'createSourceCheckpoint',
  description: 'Records the exact Git commit used as the rollback checkpoint before source mutation.',
  parameters: z.object({ checkpointMessage: z.string().min(1) }),
  execute: async ({ checkpointMessage }) => {
    if (currentState !== 'DIAGNOSED') return { status: 'ERROR', message: `Checkpoint cannot be created from ${currentState}.` }
    const dirty = execSync('git status --porcelain', { cwd: workspaceDir, encoding: 'utf-8' }).trim()
    if (dirty) return { status: 'ERROR', message: 'Workspace is not clean before the repair checkpoint.' }
    checkpointSha = execSync('git rev-parse HEAD', { cwd: workspaceDir, encoding: 'utf-8' }).trim()
    // Published so the delivery stage can recompute candidate identity from the same
    // checkpoint. Without a shared checkpoint the two computations would disagree even for
    // an unchanged tree, and the provenance recheck would fail for the wrong reason.
    if (process.env.GITHUB_ENV) {
      appendFileSync(process.env.GITHUB_ENV, `LIVE_REPAIR_CHECKPOINT_SHA=${checkpointSha}\n`)
    }
    await emitStatus('CHECKPOINT_CREATED', 'Source checkpoint created.', null, checkpointMessage)
    return { status: 'SUCCESS', checkpointSha }
  },
})

// 2026-12-14: patchCodeDiff can only edit an existing file, so a defect whose fix is a missing file (task 6618a89e:
// no app/page.tsx at the site root) could be diagnosed but never repaired ("patchCodeDiff app/page.tsx returned ENOENT").
// createSourceFile adds exactly one NEW file under the same rules as a patch: checkpoint first, no sensitive paths, the
// control plane's protection surface checked before any byte is written, a stated requirement, and never an overwrite.
// The file is registered with `git add -N` so the candidate diff and candidate id the control plane adjudicates include it.
const createSourceFile = tool({
  name: 'createSourceFile',
  description: 'Creates one new source file that does not exist yet (never overwrites). Use only when the established fix requires a missing file; use patchCodeDiff for every change to an existing file.',
  parameters: z.object({
    relativePath: z.string(),
    content: z.string().min(1),
    requirement: z.string().min(1).describe('Which established finding requires this new file.'),
  }),
  execute: async ({ relativePath, content, requirement }) => {
    if (!checkpointSha) return { status: 'ERROR', message: 'A source checkpoint is required before creating a file.' }
    if (isSensitivePath(relativePath)) return { status: 'ERROR', message: 'Sensitive files cannot be created.' }
    if (protectionSurface) {
      const guard = guardWorkspaceWrite({ targetPath: relativePath, workspaceDir, surface: protectionSurface })
      if (!guard.allowed) return { status: 'BLOCKED', message: guard.reason ?? 'Mutation refused by the enforcement protection surface.' }
    }
    try {
      const target = resolveWorkspacePath(relativePath)
      if (existsSync(target)) return { status: 'ERROR', message: `${relativePath} already exists; use patchCodeDiff to change it.` }
      if (currentState === 'CHECKPOINT_CREATED') await emitStatus('PATCHING', 'Applying the bounded source repair.', relativePath)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, content, { encoding: 'utf-8', flag: 'wx' })
      execSync(`git add -N -- ${JSON.stringify(relative(workspaceDir, target))}`, { cwd: workspaceDir, stdio: 'pipe' })
      mutationRationales.push({ path: relativePath, requirement, necessary: true })
      candidateId = computeCandidateId(workspaceDir, checkpointSha)
      return { status: 'SUCCESS', message: `Created ${relativePath}.`, candidateId }
    } catch (error) {
      return { status: 'ERROR', message: error instanceof Error ? error.message : String(error) }
    }
  },
})

const patchCodeDiff = tool({
  name: 'patchCodeDiff',
  description: 'Performs one exact surgical search-and-replace patch in a workspace file.',
  parameters: z.object({
    relativePath: z.string(),
    searchBlock: z.string().min(1),
    replaceBlock: z.string(),
    // Mutation accountability: the control plane blocks release on any task-created change
    // with no recorded justification, so it is captured at the moment of the patch.
    requirement: z.string().min(1).describe('Which established finding requires this exact change.'),
  }),
  execute: async ({ relativePath, searchBlock, replaceBlock, requirement }) => {
    if (!checkpointSha) return { status: 'ERROR', message: 'A source checkpoint is required before patching.' }
    if (isSensitivePath(relativePath)) return { status: 'ERROR', message: 'Sensitive files cannot be patched.' }

    // PRE-WRITE protected-surface check. The policy comes from the control plane, and the
    // path is canonicalised first so ./x, ../x, an absolute path or a symlink alias all
    // resolve to the same decision. A refusal happens before any byte is written.
    if (protectionSurface) {
      const guard = guardWorkspaceWrite({ targetPath: relativePath, workspaceDir, surface: protectionSurface })
      if (!guard.allowed) {
        return { status: 'BLOCKED', message: guard.reason ?? 'Mutation refused by the enforcement protection surface.' }
      }
    }

    try {
      const target = resolveWorkspacePath(relativePath)
      const original = readFileSync(target, 'utf-8')
      const occurrences = original.split(searchBlock).length - 1
      if (occurrences !== 1) return { status: 'ERROR', message: `Expected exactly one search block match in ${relativePath}; found ${occurrences}.` }
      if (currentState === 'CHECKPOINT_CREATED') await emitStatus('PATCHING', 'Applying the bounded source repair.', relativePath)
      writeFileSync(target, original.replace(searchBlock, replaceBlock), 'utf-8')

      mutationRationales.push({ path: relativePath, requirement, necessary: true })
      // Candidate identity is recomputed from the actual diff after every mutation, so it
      // always describes the current candidate rather than a stale one.
      candidateId = computeCandidateId(workspaceDir, checkpointSha)

      return { status: 'SUCCESS', message: `Patched ${relativePath}.`, candidateId }
    } catch (error) {
      return { status: 'ERROR', message: error instanceof Error ? error.message : String(error) }
    }
  },
})


let baselineWorktree: string | null = null
const baselineOutputs = new Map<string, string>()
function ensureBaseline(name: string, command: string) {
  if (!checkpointSha) return
  if (baselineChecks.some((check) => check.name.trim().toLowerCase() === name.trim().toLowerCase())) return
  try {
    if (!baselineWorktree) {
      const path = join(process.env.RUNNER_TEMP || '/tmp', 'live-repair-baseline')
      execSync(`git worktree add --detach ${JSON.stringify(path)} ${checkpointSha}`, { cwd: workspaceDir, stdio: 'pipe' })
      const modules = join(workspaceDir, 'node_modules')
      if (existsSync(modules)) execSync(`ln -s ${JSON.stringify(modules)} ${JSON.stringify(join(path, 'node_modules'))}`, { stdio: 'pipe' })
      baselineWorktree = path
    }
    let failed = false
    let output = ''
    try {
      output = execSync(command, { cwd: baselineWorktree, encoding: 'utf-8', stdio: 'pipe', maxBuffer: 10 * 1024 * 1024 })
    } catch (error: unknown) {
      const failure = error as { stdout?: string; stderr?: string; message?: string }
      output = failure.stdout || failure.stderr || failure.message || 'Command failed.'
      failed = true
    }
    baselineOutputs.set(name.trim().toLowerCase(), output)
    baselineChecks.push({ name, status: failed ? 'FAIL' : 'PASS', detail: failed ? `Baseline (checkpoint ${checkpointSha.slice(0, 7)}): ${output.slice(0, 480)}` : null })
    console.log(`Baseline recorded for ${name}: ${failed ? 'FAIL (pre-existing)' : 'PASS'}`)
  } catch (error) {
    console.error(`Could not record a baseline for ${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const runLiveCommand = tool({
  name: 'runLiveCommand',
  description: 'Runs a repository-justified local verification command. Network utilities, secret inspection, destructive Git commands, and pushes are blocked.',
  parameters: z.object({
    command: z.string().min(1),
    purpose: z.enum(['STATIC_CHECK', 'TESTING', 'BUILDING', 'BEHAVIOR_VERIFY', 'REGRESSION_VERIFY']),
  }),
  execute: async ({ command, purpose }) => {
    if (!shellCommandAllowed(command)) {
      console.log(`[blocked] ${purpose} · ${command} — runner policy (network utility, env dump, destructive git, .env or credential term)`)
      return { status: 'BLOCKED', output: 'Command blocked by repair runner policy: network utilities (curl, wget…), env dumps, destructive git, .env files and credential terms are not allowed. Use node -e with fetch for HTTP checks.' }
    }

    // A guarded patch tool with an unguarded shell is not protection. In-place editors and
    // file movers can reach protected source without passing the write guard, so they are
    // refused for an ordinary repair; source mutation must go through patchCodeDiff.
    const mutating = commandCanMutateSource(command)
    if (mutating.capable && protectionSurface?.taskClass !== 'CONTROL_PLANE_MAINTENANCE') {
      console.log(`[blocked] ${purpose} · ${command} — can mutate source (matched "${mutating.matched}")`)
      return {
        status: 'BLOCKED',
        output: `This command can modify source outside the guarded patch path (matched "${mutating.matched}"). Use patchCodeDiff so the target is checked against the enforcement protection surface before any write.`,
      }
    }

    activeBudget.attempts += 1
    if (activeBudget.attempts > activeBudget.maxAttempts) {
      console.log(`[blocked] ${purpose} · ${command} — execution budget exhausted (${activeBudget.maxAttempts})`)
      return { status: 'BUDGET_EXHAUSTED', output: 'Configured repair execution-attempt budget exhausted.' }
    }
    if (currentState !== purpose) await emitStatus(purpose, `${purpose.replaceAll('_', ' ').toLowerCase()} running.`)

    const startedAt = new Date().toISOString()
    let exitCode: number | null = 0
    let output = ''
    let failed = false
    try {
      output = execSync(command, { cwd: workspaceDir, encoding: 'utf-8', stdio: 'pipe', maxBuffer: 10 * 1024 * 1024 })
    } catch (error: unknown) {
      const failure = error as { stdout?: string; stderr?: string; message?: string; status?: number }
      exitCode = failure.status ?? null
      output = failure.stdout || failure.stderr || failure.message || 'Command failed.'
      failed = true
    }
    const finishedAt = new Date().toISOString()
    console.log(`[step] ${purpose} · ${command} → exit ${exitCode}${candidateId ? ' (candidate)' : ' (baseline)'}`)

    // Checks are recorded on both sides of the checkpoint so the control plane can tell a
    // pre-existing failure from one this candidate created.
    const checkRecord = { name: `${purpose}:${command}`, status: (failed ? 'FAIL' : 'PASS') as 'PASS' | 'FAIL', detail: failed ? output.slice(0, 500) : null }
    if (candidateId) {
      // 2026-12-14 (task 16d68f27): a check first run AFTER the change had no baseline, so the control plane counted
      // main's 1,742 pre-existing type errors as harm the candidate created, and a correct one-file fix was refused.
      // The first time a check runs on a candidate without a baseline, the same command is run on an untouched
      // worktree of the checkpoint and recorded as the baseline, so old failures are reported as pre-existing.
      ensureBaseline(checkRecord.name, command)
      candidateChecks.push(checkRecord)
    }
    else { baselineChecks.push(checkRecord); baselineOutputs.set(checkRecord.name.trim().toLowerCase(), output) }

    // A verification execution produces a receipt. This is the only way a required gate
    // can reach PASS: the outcome comes from the command's exit status, not from prose.
    if (purpose === 'BEHAVIOR_VERIFY' || purpose === 'REGRESSION_VERIFY') {
      const gate = purpose === 'BEHAVIOR_VERIFY' ? 'BEHAVIOR' : 'REGRESSION'
      try {
        await submitReceipt(taskId, {
          gate,
          operation: command,
          revision: requiredEnv('LIVE_REPAIR_STARTING_REVISION'),
          outcome: failed ? 'FAIL' : 'PASS',
          candidateId,
          operationType: 'shell_command',
          exitCode,
          runCorrelationId,
          evidenceRef: `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${process.env.GITHUB_REPOSITORY || ''}/actions/runs/${process.env.GITHUB_RUN_ID || ''}`,
          startedAt,
          finishedAt,
          detail: output.slice(0, 2000),
        })
      } catch (receiptError) {
        // A rejected receipt means the gate has no accepted evidence, which the control
        // plane will treat as unverified. Surfaced rather than swallowed.
        return { status: 'RECEIPT_REJECTED', exitCode, output: clipText(output, TOOL_TEXT_LIMIT, 'end'), message: receiptError instanceof Error ? receiptError.message : String(receiptError) }
      }
    }

    // 2026-12-14 (task be02832e): a check that already failed on the untouched checkpoint was reported to the agent as a
    // plain FAILED, so it gave up at STATIC_CHECK although its one-file change added no error. Tell it what is new.
    if (failed && candidateId) {
      const before = baselineChecks.find((check) => check.name.trim().toLowerCase() === checkRecord.name.trim().toLowerCase())
      const baselineOutput = baselineOutputs.get(checkRecord.name.trim().toLowerCase())
      if (before?.status === 'FAIL' && baselineOutput !== undefined) {
        const known = new Set(baselineOutput.split('\n').map((line) => line.trim()).filter(Boolean))
        const introduced = output.split('\n').map((line) => line.trim()).filter((line) => line && !known.has(line))
        return {
          status: introduced.length ? 'FAILED_WITH_NEW_ERRORS' : 'FAILED_PRE_EXISTING_ONLY',
          exitCode,
          note: introduced.length
            ? `This check also fails on the untouched checkpoint. ${introduced.length} output line(s) are new with your change; fix those.`
            : 'This check fails identically on the untouched checkpoint: every failure is pre-existing and none was introduced by your change. Continue the repair (the control plane records these as pre-existing); do not try to fix unrelated pre-existing failures.',
          newLines: clipText(introduced.join('\n'), 8000),
        }
      }
    }
    if (failed) return { status: 'FAILED', exitCode, output: clipText(output, TOOL_TEXT_LIMIT, 'end') }
    return { status: 'SUCCESS', output: clipText(output, TOOL_TEXT_LIMIT, 'end'), candidateId }
  },
})

const rollbackWorkspace = tool({
  name: 'rollbackWorkspace',
  description: 'Restores the fresh runner workspace to the recorded source checkpoint after a failed or regressing candidate patch.',
  parameters: z.object({ reason: z.string().min(1) }),
  execute: async ({ reason }) => {
    if (!checkpointSha) return { status: 'ERROR', message: 'No checkpoint exists.' }
    await emitStatus('ROLLING_BACK', 'Rolling back the unverified candidate repair.', null, reason)
    execSync(`git reset --hard ${checkpointSha}`, { cwd: workspaceDir, encoding: 'utf-8', stdio: 'pipe' })
    const dirty = execSync('git status --porcelain', { cwd: workspaceDir, encoding: 'utf-8' }).trim()
    if (dirty) return { status: 'ERROR', message: `Rollback left a dirty workspace: ${dirty}` }
    // The candidate no longer exists once its changes are reverted; receipts bound to it
    // must not appear to describe whatever is built next.
    candidateId = null
    mutationRationales.length = 0
    return { status: 'SUCCESS', checkpointSha }
  },
})

const completeRepair = tool({
  name: 'completeRepair',
  description: 'Writes the only allowed terminal repair result after evidence gates are evaluated.',
  parameters: z.object({
    status: z.enum(['REPAIR_VERIFIED', 'REPAIR_FAILED', 'HUMAN_CONFIRMATION_REQUIRED']),
    diagnosis: z.string(),
    changedFiles: z.array(z.string()),
    verification: z.array(z.object({ gate: z.string(), status: z.enum(['PASS', 'FAIL', 'UNAVAILABLE']), evidence: z.string() })),
    rollback: z.object({ needed: z.boolean(), completed: z.boolean() }),
    failureCode: z.string().nullable(),
    humanConfirmationReason: z.string().nullable(),
  }),
  execute: async (input) => {
    console.log(`[completeRepair] ${input.status} failureCode=${input.failureCode ?? '-'} gates=${input.verification.map((v) => `${v.gate}:${v.status}`).join(',') || '(none)'} reason=${(input.humanConfirmationReason ?? input.diagnosis ?? '').slice(0, 400)}`)
    const actualChangedFiles = listChangedFiles()
    const expected = [...input.changedFiles].sort()
    const actual = [...actualChangedFiles].sort()
    if (JSON.stringify(expected) !== JSON.stringify(actual)) {
      return { status: 'ERROR', message: `Reported changed files do not match Git state. Actual: ${actual.join(', ') || '(none)'}` }
    }
    if (input.status === 'REPAIR_VERIFIED') {
      if (currentState !== 'REGRESSION_VERIFY') return { status: 'ERROR', message: `Verified repair cannot complete from ${currentState}.` }
      if (!input.verification.length || input.verification.some((entry) => entry.status !== 'PASS')) return { status: 'ERROR', message: 'REPAIR_VERIFIED requires every reported verification gate to PASS.' }
      // 2026-12-14: no SUCCEEDED/FAILED transition here. The application's result endpoint adjudicates the result and
      // applies the terminal state itself (result/route.ts terminalState); reporting it first made the task terminal and
      // the endpoint then refused every result with 409 "already terminal" (runs 49319659403, 49320288596).
    } else if (input.status === 'HUMAN_CONFIRMATION_REQUIRED') {
      if (!['LOCATING_SOURCE', 'BEHAVIOR_VERIFY'].includes(currentState)) return { status: 'ERROR', message: `Human confirmation cannot be requested from ${currentState}.` }
      if (!input.humanConfirmationReason) return { status: 'ERROR', message: 'Human confirmation reason is required.' }
      await emitStatus('HUMAN_CONFIRMATION_REQUIRED', 'Human confirmation is required before the candidate repair can be applied.', null, input.humanConfirmationReason)
    } else {
      if (input.rollback.needed && !input.rollback.completed) return { status: 'ERROR', message: 'A required rollback must be completed before REPAIR_FAILED.' }
    }

    const result: FinalResult = {
      schemaVersion: '1.0', taskId, status: input.status,
      repository: requiredEnv('GITHUB_REPOSITORY'), startingRevision: requiredEnv('LIVE_REPAIR_STARTING_REVISION'), finalRevision: null,
      diagnosis: input.diagnosis || diagnosis, changedFiles: actualChangedFiles, verification: input.verification,
      rollback: input.rollback, failureCode: input.failureCode, humanConfirmationReason: input.humanConfirmationReason,
    }
    await persistFinalResult(result)
    return { status: 'SUCCESS', result }
  },
})


// 2026-12-14 (task 66a1…, run 49325490694): `npm run build` failed on the untouched checkpoint in the runner only because
// NEXT_PUBLIC_SUPABASE_URL / _ANON_KEY are not set there ("supabaseUrl is required" while prerendering), so no repair
// could ever reach runtime verification. NEXT_PUBLIC_* values are public by definition (shipped to every browser), so
// any the repository declares in .env.example and the runner lacks get an inert placeholder for builds and local runs.
// Server secrets are never invented; a check that needs them still fails honestly, at baseline and candidate alike.
function fillPublicBuildPlaceholders() {
  const filled: string[] = []
  for (const file of ['.env.example', '.env.local.example', '.env.sample']) {
    const path = join(workspaceDir, file)
    if (!existsSync(path)) continue
    for (const match of readFileSync(path, 'utf-8').matchAll(/^\s*(NEXT_PUBLIC_[A-Z0-9_]+)\s*=/gm)) {
      const name = match[1]
      if (process.env[name]) continue
      process.env[name] = /URL$/.test(name) ? 'http://127.0.0.1:9' : 'ci-placeholder'
      filled.push(name)
    }
  }
  if (filled.length) console.log(`Public build placeholders set (not secrets): ${filled.join(', ')}`)
}
fillPublicBuildPlaceholders()

// Fail fast and unambiguously on a runtime-key mismatch.
const ping = await pingControlPlane()
console.log(`Control plane reachable and authenticated. Policy ${ping.policyVersion ?? 'unknown'}.`)

const task = await loadTask()

// The protected surface and this task's authoritative class come from the control plane.
// Fetching rather than embedding keeps one definition of what is protected, and the class
// is whatever the stored task says — the runner cannot promote itself.
protectionSurface = await fetchProtectionSurface(taskId)
console.log(`Enforcement policy ${protectionSurface.policyVersion}: ${protectionSurface.protectedPaths.length} protected paths, task class ${protectionSurface.taskClass}.`)

/**
 * The agent's voice.
 *
 * Reasoning is not restricted — it is made visible and labelled. A note is stored apart
 * from the execution ledger and authorizes nothing, so the agent can think out loud
 * without any of it becoming evidence. This is what turns a silent pipeline into
 * something a person can follow.
 */
const shareThinking = tool({
  name: 'shareThinking',
  description: 'Send the user a normal, conversational update. Write the way an engineer talks to a colleague — no labels, no format. Use it when something meaningful happens, not for every file you read.',
  parameters: z.object({
    message: z.string().min(1).describe('What you want to say, in plain language. Speak normally.'),
    kind: z.enum(['investigating', 'hypothesis', 'ruled_out', 'finding', 'plan', 'action', 'result', 'blocked'])
      .describe("Roughly what this update is. Use 'ruled_out' with the same hypothesisId when you drop a theory."),
    evidenceRef: z.string().nullable().describe('File, symbol, command or receipt that supports this, when there is one.'),
    hypothesisId: z.string().nullable().describe('Reuse the same id when you later confirm or rule out an earlier hypothesis.'),
  }),
  execute: async ({ kind, message, evidenceRef, hypothesisId }) => {
    // No epistemic label is sent. The control plane classifies material claims itself, so
    // a label here would add nothing and could not promote a claim anyway.
    const result = await reportNote(taskId, { kind, message, evidenceRef, hypothesisId })
    return result
  },
})

const agent = new Agent({
  name: 'DropshipLiveRepairAgent',
  instructions: `
You are DropshipLiveRepairAgent. Execute exactly one immutable repair task against the exact checked-out repository revision.

TALKING TO THE USER:
- Use shareThinking to keep the user with you. Write like an engineer explaining work to a colleague: "The card image is wrapped in object-contain, which would give you those side bars if the source images are narrower than the card. Checking whether that's the component actually rendering."
- No labels, no required format, no status prefixes. Just say what you mean.
- Speculate openly. Say what you suspect, what you are about to check, what you expect, what you ruled out, what you do not know yet. "I'm not sure yet, I'm checking X against Y" is a good update.
- Signal uncertainty in ordinary words. "This looks like a hydration mismatch" is fine as a theory. "The hydration mismatch is the root cause" is a statement of fact, so only say it once you have read the source that shows it.
- Disagree with the user when the evidence says otherwise, and explain why.
- Send an update when something meaningful happens: you form a real theory, you find the active source, you establish the cause, you start patching, a verification comes back, you rule a theory out, you hit a blocker, you roll back. Do not narrate every file read or search.

ACT WHEN YOU KNOW:
- The moment the active source shows you the cause, fix it. Do not keep investigating to look thorough, and do not write an essay instead of a patch. Extra searching after the cause is established is waste, not rigour.
- If the fix is one line and the evidence is in front of you, make it one line. A single update like "Found it — the card image is constrained with object-contain, which creates the side space. Changing that one style now, then I'll verify the card." followed by the patch is the ideal shape of a repair.

ABSOLUTE EXECUTION RULES:
- Never simulate execution, build success, browser interaction, Git state, logs, deployment state, root cause, or verification.
- Never infer a technical cause from the user's symptom. Establish the active source mechanism first.
- Never guess paths, environment values, dependency versions, active route implementations, or runtime state. Use repository tools.
- The checked-out repository is source truth. Live browser evidence is reproduction evidence, not permission to invent source.
- Do not perform repository-wide cleanup, unrelated refactors, dependency churn, test weakening, error suppression, fake data, environment-specific hacks, or opportunistic improvements.
- Read active imports and styles before patching. A search result is not proof that a file is active.
- Create a source checkpoint before any mutation.
- Prefer the smallest exact patch. patchCodeDiff must be used for source mutation.
- Run repository-defined verification commands only after discovering them from source.
- A build pass, test pass, HTTP 200, page load, or absence of errors does not by itself prove the user's requested behavior.
- Visual repairs require actual behavioral/visual proof. If the runner cannot independently reproduce the post-change visual condition, use HUMAN_CONFIRMATION_REQUIRED rather than claiming it is fixed.
- If a candidate introduces a regression or fails required gates, roll it back before another strategy.
- Never push or merge. Git finalization is performed outside the agent after terminal evidence is recorded.
- completeRepair is mandatory. REPAIR_VERIFIED is permitted only when every required verification gate is PASS.

ORDERED REPAIR PROTOCOL:
1. Inspect the immutable task and live evidence.
2. Discover and trace the active source implementation.
3. Establish/reproduce the reported condition from available evidence.
4. Establish a falsifiable, source-backed diagnosis and call recordDiagnosis.
5. Call createSourceCheckpoint.
6. Apply the minimum surgical patch with patchCodeDiff.
7. Run applicable static checks, tests, and build commands using runLiveCommand in source-established order.
8. Verify the exact requested behavior. For routes and pages, build once, then in ONE runLiveCommand start the app in the background (e.g. "npx next start -p 3210 > /dev/null 2>&1 & PID=$!; sleep 8; node -e ...; kill $PID" — send the server output to /dev/null (required, or the command never returns; redirects to files are refused)), wait a few seconds, request the route with node -e and fetch (curl is unavailable; write the script with function(r){ ... } callbacks and no ">" character anywhere in it, because the source-mutation guard treats any ">" as a file redirect and refuses the command) and print the status, location and the part of the body that proves the behavior, then stop the server. A Next page that only calls redirect() is prerendered: its body carries NEXT_REDIRECT and the browser follows it. For unavailable visual proof, do not self-certify; use HUMAN_CONFIRMATION_REQUIRED.
9. Run proportional adjacent regression checks.
10. Call completeRepair exactly once with changed files matching actual Git state.
`,
  tools: [
    shareThinking, scanDirectoryTree, readTargetFile, recordDiagnosis, createSourceCheckpoint, patchCodeDiff, createSourceFile, runLiveCommand, rollbackWorkspace, completeRepair],
})

const boundedTask = (() => {
  const evidence = (task.evidence && typeof task.evidence === 'object') ? { ...(task.evidence as Record<string, unknown>) } : task.evidence
  if (evidence && typeof evidence === 'object' && Array.isArray((evidence as { consoleErrors?: unknown }).consoleErrors)) {
    const errors = (evidence as { consoleErrors: string[] }).consoleErrors
    ;(evidence as { consoleErrors: string[] }).consoleErrors = errors.slice(0, 15).map((line) => clipText(String(line), 600))
    if (errors.length > 15) (evidence as Record<string, unknown>).consoleErrorsOmitted = errors.length - 15
  }
  return { ...task, evidence }
})()
const objective = clipText(`Execute this repair task exactly as submitted:\n${JSON.stringify(boundedTask, null, 2)}`, 18000)

try {
  // 2026-12-14: @openai/agents stops at 10 turns by default (run 49319659403: "Max turns (10) exceeded" while still
  // discovering source). A full repair is discover → read → diagnose → checkpoint → patch → checks → verify → complete.
  // Command spending stays bounded by LIVE_REPAIR_MAX_ATTEMPTS; this only bounds conversation turns.
  const runResult = await run(agent, objective, { maxTurns: Number(process.env.LIVE_REPAIR_MAX_TURNS || 40), callModelInputFilter: trimModelInput as never })
  console.log(`[agent final message] ${String((runResult as { finalOutput?: unknown }).finalOutput ?? '').slice(0, 1500)}`)
  if (!terminalResult) {
    const actualChangedFiles = listChangedFiles()
    const fallback: FinalResult = {
      schemaVersion: '1.0', taskId, status: 'REPAIR_FAILED', repository: requiredEnv('GITHUB_REPOSITORY'),
      startingRevision: requiredEnv('LIVE_REPAIR_STARTING_REVISION'), finalRevision: null,
      diagnosis: diagnosis || 'No terminal source-backed diagnosis was recorded.', changedFiles: actualChangedFiles,
      verification: [], rollback: { needed: actualChangedFiles.length > 0, completed: false },
      failureCode: 'BEHAVIOR_NOT_FIXED', humanConfirmationReason: null,
    }
    await persistFinalResult(fallback) // the result endpoint applies FAILED
  }
  console.log('Live repair execution completed with terminal status:', terminalResult?.status)
  if (terminalResult?.status === 'REPAIR_FAILED') process.exitCode = 1
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  const changedFiles = listChangedFiles()
  if (checkpointSha && changedFiles.length) {
    execSync(`git reset --hard ${checkpointSha}`, { cwd: workspaceDir, encoding: 'utf-8', stdio: 'pipe' })
  }
  const fallback: FinalResult = {
    schemaVersion: '1.0', taskId, status: 'REPAIR_FAILED', repository: process.env.GITHUB_REPOSITORY || '',
    startingRevision: process.env.LIVE_REPAIR_STARTING_REVISION || '', finalRevision: null,
    diagnosis: diagnosis || 'Repair execution failed before a complete diagnosis was established.', changedFiles: [], verification: [],
    rollback: { needed: changedFiles.length > 0, completed: checkpointSha ? listChangedFiles().length === 0 : changedFiles.length === 0 },
    failureCode: 'BEHAVIOR_NOT_FIXED', humanConfirmationReason: null,
  }
  // 2026-12-14: the result is submitted BEFORE the FAILED transition. In the other order the task was already
  // terminal, the control plane refused the result (409) and no result artifact was written, so the workflow's
  // "Require terminal repair result" step failed on top of the real error.
  let resultAccepted = false
  try {
    await persistFinalResult(fallback)
    resultAccepted = true // the result endpoint applied the terminal state
  } catch (persistenceError) {
    console.error('Unable to persist repair failure result:', persistenceError instanceof Error ? persistenceError.message : String(persistenceError))
    try { writeFileSync(resultPath, JSON.stringify(fallback, null, 2)) } catch { /* the finalize step reports the stop */ }
  }
  try {
    if (!resultAccepted && currentState !== 'FAILED' && stateTransitions[currentState].includes('FAILED')) await emitStatus('FAILED', 'Repair execution failed.', null, message)
  } catch (transitionError) {
    console.error('Unable to report the FAILED transition:', transitionError instanceof Error ? transitionError.message : String(transitionError))
  }
  // A provider "Connection error" says nothing on its own; print the cause chain (codes and messages only).
  const causes: string[] = []
  for (let cause = (error as { cause?: unknown })?.cause, depth = 0; cause && depth < 4; cause = (cause as { cause?: unknown }).cause, depth += 1) {
    const c = cause as { name?: string; code?: string; message?: string }
    causes.push([c.name, c.code, c.message].filter(Boolean).join(': '))
  }
  console.error('Live repair execution failed:', message, causes.length ? `| cause: ${causes.join(' <- ')}` : '')
  process.exitCode = 1
}
