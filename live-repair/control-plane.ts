// live-repair/control-plane.ts
//
// The runner's only route to authoritative state.
//
// Before this file, cloud-agent.ts inserted into live_repair_events and PATCHed
// live_repair_tasks directly over PostgREST with the Supabase service role, and
// finalize.ts PATCHed the task again after deciding on its own whether to release. That
// made the runner the author of its own authoritative state and the approver of its own
// release.
//
// Every function here calls the application control plane with AGENT_RUNTIME_KEY. The
// runner reports what it did; the application decides what that means. Nothing in this
// module can set current_state, final_status, or a delivery outcome directly.

// 2026-12-14 (owner directive: restore the Repair Cockpit): every Live Repair run since at
// least 2026-12-01 crashed on its first request with `Headers.append: "***\n***" is an
// invalid header value` — a repository secret had been saved with a line break, and a
// header value may not contain one. The run then wrote no result, finalize crashed too, and
// the task stayed at LOCATING_SOURCE forever. Secrets are now normalized once, here, before
// any module reads them (this module is imported by cloud-agent.ts and finalize.ts, so it is
// evaluated first): surrounding whitespace and line breaks are removed. A secret that still
// holds a line break INSIDE its value is not guessed at — it is named (never printed) so the
// failure says which secret to re-enter.
export const SECRET_ENV_NAMES = [
  'AGENT_RUNTIME_KEY', 'OPENAI_API_KEY', 'MODEL_API_KEY', 'APP_DATA_URL', 'APP_DATA_SERVICE_KEY', 'LIVE_REPAIR_APP_URL', 'GITHUB_TOKEN',
] as const
export const malformedSecrets: string[] = []
export function normalizeSecretEnv(env: Record<string, string | undefined> = process.env): string[] {
  const bad: string[] = []
  for (const name of SECRET_ENV_NAMES) {
    const raw = env[name]
    if (raw === undefined) continue
    const trimmed = raw.trim()
    if (trimmed !== raw) env[name] = trimmed
    if (/[\r\n]/.test(trimmed)) bad.push(name)
  }
  return bad
}
malformedSecrets.push(...normalizeSecretEnv())
if (malformedSecrets.length) {
  console.error(`::warning::These repository secrets contain a line break inside the value: ${malformedSecrets.join(', ')}. Re-enter each as a single line (Settings → Secrets → Actions).`)
}

export type RepairState =
  | 'RECEIVED' | 'EVIDENCE_VALIDATED' | 'REVISION_ESTABLISHED' | 'LOCATING_SOURCE' | 'DEFECT_REPRODUCED'
  | 'DIAGNOSED' | 'CHECKPOINT_CREATED' | 'PATCHING' | 'STATIC_CHECK' | 'TESTING' | 'BUILDING'
  | 'BEHAVIOR_VERIFY' | 'REGRESSION_VERIFY' | 'ROLLING_BACK' | 'HUMAN_CONFIRMATION_REQUIRED' | 'SUCCEEDED' | 'FAILED'

export type ProtectionSurface = {
  taskId: string
  taskClass: 'ORDINARY_REPAIR' | 'CONTROL_PLANE_MAINTENANCE'
  policyVersion: string
  protectedPaths: Array<{ path: string; area: string }>
}

export type ReleaseAuthorization = {
  taskId: string
  authorized: boolean
  repairState: string
  finalStatus: string | null
  deliveryState: string
  deliveryDetail: string | null
  reason: string
  /** Candidate the control plane adjudicated. The tree must still contain exactly this. */
  candidateId: string | null
  startingRevision: string
  canonicalChangedFiles: string[]
}

function requiredEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required.`)
  if (/[\r\n]/.test(value)) throw new Error(`${name} contains a line break inside its value; re-enter the repository secret as a single line.`)
  return value
}

const appBaseUrl = () => requiredEnv('LIVE_REPAIR_APP_URL').replace(/\/$/, '')
// 2026-12-14: the live AGENT_RUNTIME_KEY secret was saved with a line break inside it (two lines). Rather than stop
// every repair until someone re-enters it, each distinct line is offered to the application's own runner-ping and the
// one the application accepts is used. Nothing is weakened: the application still decides, a wrong line just gets the
// 401 it always would, and no value is ever printed. If no line authenticates, the error names the secret.
let resolvedRuntimeKey: string | null = null
async function runtimeKeyResolved(): Promise<string> {
  if (resolvedRuntimeKey) return resolvedRuntimeKey
  const raw = process.env.AGENT_RUNTIME_KEY
  if (!raw) throw new Error('AGENT_RUNTIME_KEY is required.')
  if (!/[\r\n]/.test(raw)) return (resolvedRuntimeKey = raw)
  const lines = [...new Set(raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))]
  const outcomes: string[] = []
  for (const [index, candidate] of lines.entries()) {
    const response = await fetch(`${appBaseUrl()}/api/live-repair/runner-ping`, { headers: { Authorization: `Bearer ${candidate}` } })
      .catch((error: unknown) => { outcomes.push(`line ${index + 1}: no response (${error instanceof Error ? error.message : String(error)})`); return null })
    if (response && !response.ok) outcomes.push(`line ${index + 1}: HTTP ${response.status}`)
    if (response?.ok) {
      console.log(`AGENT_RUNTIME_KEY holds ${lines.length} lines; line ${index + 1} is the one the application accepts. Re-enter the secret as that single line when convenient.`)
      return (resolvedRuntimeKey = candidate)
    }
  }
  throw new Error(`AGENT_RUNTIME_KEY contains a line break and none of its ${lines.length} line(s) is accepted by the application (${outcomes.join('; ')}); set AGENT_RUNTIME_KEY to the same single-line value on the repository secret and on the application's deployment.`)
}

async function controlPlane<T>(path: string, init: RequestInit = {}): Promise<T> {
  const key = await runtimeKeyResolved()
  const response = await fetch(`${appBaseUrl()}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  })
  const text = await response.text()
  let parsed: unknown = null
  try { parsed = text ? JSON.parse(text) : null } catch { parsed = { raw: text } }

  if (!response.ok) {
    const detail = (parsed as { error?: string })?.error ?? text
    throw new ControlPlaneError(`${init.method ?? 'GET'} ${path} failed (${response.status}): ${detail}`, response.status, parsed)
  }
  return parsed as T
}

export class ControlPlaneError extends Error {
  readonly status: number
  readonly body: unknown
  constructor(message: string, status: number, body: unknown) {
    super(message)
    this.name = 'ControlPlaneError'
    this.status = status
    this.body = body
  }
}

/**
 * Authenticated connectivity check. Run before anything else so a runtime-key mismatch is
 * reported as exactly that, rather than surfacing later as an unexplained repair failure.
 */
export async function pingControlPlane(): Promise<{ ok: boolean; policyVersion: string | null }> {
  return controlPlane('/api/live-repair/runner-ping')
}

/**
 * Sends a conversational update to the user.
 *
 * No label is sent and none is required: the agent writes normal prose. The control plane
 * classifies material claims on its own, so nothing here can promote a claim by wording.
 * A statement that contradicts recorded evidence is refused and comes back with a reason;
 * an over-confident one is published in the language it earned. Ordinary conversation
 * passes through untouched.
 */
export async function reportNote(taskId: string, input: {
  kind: 'investigating' | 'hypothesis' | 'ruled_out' | 'finding' | 'plan' | 'action' | 'result' | 'blocked'
  message: string
  evidenceRef?: string | null
  hypothesisId?: string | null
}): Promise<{ accepted: boolean; verdict?: string; softened?: boolean; reason?: string }> {
  return controlPlane(`/api/live-repair/tasks/${encodeURIComponent(taskId)}/notes`, {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

/** Fetches the protected surface and the task's authoritative class. */
export async function fetchProtectionSurface(taskId: string): Promise<ProtectionSurface> {
  return controlPlane<ProtectionSurface>(`/api/live-repair/protection-surface?taskId=${encodeURIComponent(taskId)}`)
}

/**
 * Reports one lifecycle transition.
 *
 * The application validates it against the authoritative state machine and writes the
 * transition and its proving event atomically. A refused transition throws, so the runner
 * must not proceed as though the lifecycle advanced — which is the point: the runner no
 * longer decides what its own state is.
 */
export async function reportTransition(taskId: string, input: {
  state: RepairState
  message: string
  file?: string | null
  summary?: string | null
}): Promise<{ sequence: number; state: string; stateAdvanced: boolean }> {
  return controlPlane(`/api/live-repair/tasks/${encodeURIComponent(taskId)}/events`, {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

/**
 * Submits a verification execution receipt.
 *
 * Required gates (BEHAVIOR, REGRESSION) are rejected by the control plane unless the
 * machine-evidence fields are present, so a PASS here has to come from a command that
 * actually ran.
 */
export async function submitReceipt(taskId: string, input: {
  gate: string
  operation: string
  revision: string
  outcome: 'PASS' | 'FAIL' | 'UNAVAILABLE'
  candidateId: string | null
  operationType: string
  exitCode: number | null
  runCorrelationId: string
  evidenceRef: string | null
  startedAt: string
  finishedAt: string
  detail?: string | null
}): Promise<{ receiptId: string | null }> {
  return controlPlane(`/api/live-repair/tasks/${encodeURIComponent(taskId)}/receipts`, {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

/**
 * Submits the candidate result.
 *
 * The response carries the CANONICAL adjudication, which may differ from what was
 * submitted. Callers must treat `decidedStatus`, not their own status, as the outcome.
 */
export async function submitResult(taskId: string, result: unknown): Promise<{
  accepted: boolean
  claimedStatus: string
  decidedStatus: string
  downgraded: boolean
  reasons: string[]
  delivery: { state: string; detail: string }
}> {
  return controlPlane(`/api/live-repair/tasks/${encodeURIComponent(taskId)}/result`, {
    method: 'POST',
    body: JSON.stringify(result),
  })
}

/** Asks the control plane whether Git delivery is authorized. Never self-answered. */
export async function fetchReleaseAuthorization(taskId: string): Promise<ReleaseAuthorization> {
  return controlPlane<ReleaseAuthorization>(`/api/live-repair/tasks/${encodeURIComponent(taskId)}/release`)
}

/** Reports what delivery actually did, after the Git operations ran. */
export async function reportDelivery(taskId: string, input: {
  deliveryState: 'DELIVERING' | 'DELIVERED' | 'DELIVERY_FAILED'
  branch?: string | null
  prNumber?: number | null
  prUrl?: string | null
  finalRevision?: string | null
  runCorrelationId?: string | null
  detail?: string | null
}): Promise<{ accepted: boolean; taskComplete: boolean; independentlyVerified?: boolean | null }> {
  return controlPlane(`/api/live-repair/tasks/${encodeURIComponent(taskId)}/release`, {
    method: 'POST',
    body: JSON.stringify(input),
  })
}
