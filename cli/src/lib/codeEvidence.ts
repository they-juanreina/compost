import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'

import { CompostError, isCompostError } from '../errors.js'
import {
  codebookStance,
  DEFAULT_CODEBOOK_ID,
  formatYamlValue,
  type GuardedPatch,
  readHighlightBody,
  slug,
  updateArtifactsGuarded,
} from './artifacts.js'
import { codeMarkdownPaths, lookupCodeRef } from './codeRefs.js'
import { type Author, openSeedEvents } from './events.js'
import { type ArtifactState, artifactState } from './list.js'
import { getArtifact, listArtifacts, type SnapshotView } from './reads.js'
import { parseFrontmatter } from './saturate.js'

/**
 * `compost code add|remove|assign`: change the evidence (highlight) set of an
 * EXISTING code. Until now a code's evidence was fixed at `create code`, so
 * highlights from sessions coded after a code existed could never reach it —
 * except by hand-editing the markdown, which leaves no trace in the ledger.
 *
 * compost records the coder's decision — it never proposes which highlight
 * belongs to which code. Every rule is enforced here, once, so the CLI verbs and
 * the MCP tools honor them identically (same shape as `theme add|remove`, #335):
 *
 * - **Provenance.** A change is ONE append-only `update` event per code
 *   (`field: evidence`, `before`/`after`), tagged with its actor. The event also
 *   lists each added/removed highlight with its `artifact_id` (below).
 * - **Identity.** A code's `artifact_id` is the hash of its state at creation;
 *   an evidence edit chains a new event to it and never changes it.
 * - **Endorsement gate.** An evidence edit never changes a code's trust state.
 *   An `ai` actor may therefore edit only while the code is still a `[draft]`:
 *   on an endorsed code the edit is refused, because the endorsement would
 *   silently cover highlights the researcher never saw (#337).
 * - **References (ADR 0008 §5).** Evidence is still stored as `H-NNN` ids, like
 *   `create code` — but every highlight an edit adds or removes is recorded in
 *   the event with its `artifact_id`, so no reference this verb creates is keyed
 *   on a per-machine number alone and #317 can re-key it mechanically.
 * - **Validation.** An unknown code, an unknown highlight, an archived
 *   (rejected) highlight on `add`, and a highlight in both sets are refused.
 * - **in_vivo.** A code in an in_vivo codebook must keep at least one evidence
 *   highlight that quotes its name (#268); a removal that breaks that is refused.
 * - **Idempotent.** Adding what is present / removing what is absent changes
 *   nothing: no event, no file write.
 * - **All or nothing.** `assign` validates every entry before anything is
 *   written, and its events land in one transaction.
 * - **Markdown follows the ledger.** `saturate` and the embedding backfill read
 *   code frontmatter, so the `evidence:` line is restamped with the event (temp
 *   file → event → rename under the ledger's write lock).
 */

export interface CodeEvidenceEdit {
  /** Highlight ids (H-NNN) to add. */
  add?: string[]
  /** Highlight ids to remove. */
  remove?: string[]
}

/** A highlight as an evidence event records it: display id + content address. */
export interface HighlightRef {
  id: string
  artifact_id?: string
}

/** A highlight added to a code that another codebook's code already cites. */
export interface CrossLensNote {
  highlight: string
  /** Codes in OTHER codebooks whose evidence already holds this highlight. */
  codes: string[]
}

export interface CodeEvidenceEditResult {
  id: string
  artifact_id: string
  codebook_id: string
  /** False for a clean no-op — no event was emitted and nothing was written. */
  changed: boolean
  /** The code's trust state, which an evidence edit never changes. */
  state: ArtifactState
  added: string[]
  removed: string[]
  /** Asked to add, but already on the code (no-op for that highlight). */
  already_present: string[]
  /** Asked to remove, but not on the code (no-op for that highlight). */
  not_present: string[]
  /** The code's evidence after the call. */
  evidence: string[]
  /** Informational: added highlights already coded under another codebook.
   * Coding one quote under two lenses is legitimate; this only makes it visible. */
  cross_lens: CrossLensNote[]
  /** Present only when `changed`. */
  update_event_id?: string
  parent_event_id?: string
  /** Whether the code's markdown frontmatter was restamped. */
  file_rewritten: boolean
  /** Set when the markdown could not be restamped, or when a hand-edited
   * `evidence:` line was replaced by the ledger's set. */
  warning?: string
}

/** One entry of a `compost code assign` file. */
export interface CodeAssignment extends CodeEvidenceEdit {
  code: string
}

export interface CodeAssignResult {
  /** False for the default dry run: nothing was written. */
  applied: boolean
  /** Codes whose evidence changes (dry run: would change). */
  codes_changed: number
  highlights_added: number
  highlights_removed: number
  /** One entry per distinct code in the file, in first-mention order. */
  codes: CodeEvidenceEditResult[]
}

/** Test seam (see `ThemeEvidenceEditHooks`). Not a feature: no surface passes it. */
export interface CodeEvidenceEditHooks {
  /** After every check has passed, before the events are appended. */
  beforeWrite?: () => void
  /** After the events have committed, before the markdown is renamed into place. */
  afterEvent?: () => void
}

/** A code markdown whose `evidence:` line disagrees with the ledger. */
export interface CodeEvidenceDrift {
  id: string
  path: string
  /** In the ledger but missing from the file. */
  ledger_only: string[]
  /** In the file but never recorded in the ledger (a hand edit). */
  file_only: string[]
}

// ------------------------------------------------------------------ reading

const stringArray = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []

const stateId = (snap: SnapshotView): string | undefined =>
  typeof snap.current_state.id === 'string' ? snap.current_state.id : undefined

const codebookOf = (snap: SnapshotView): string =>
  typeof snap.current_state.codebook_id === 'string'
    ? snap.current_state.codebook_id
    : DEFAULT_CODEBOOK_ID

/** Code id → its markdown file and the evidence that file lists (both layouts). */
function codeFiles(seedPath: string): Map<string, { path: string; evidence: string[] }> {
  const out = new Map<string, { path: string; evidence: string[] }>()
  for (const path of codeMarkdownPaths(seedPath)) {
    const fm = parseFrontmatter(readFileSync(path, 'utf8'))
    const id = fm?.scalars.get('id')
    if (fm === null || id === undefined) continue
    out.set(id, { path, evidence: fm.arrays.get('evidence') ?? [] })
  }
  return out
}

/** Everything a batch of edits is planned against — read once. */
interface Corpus {
  seedPath: string
  highlights: Map<string, SnapshotView>
  codes: SnapshotView[]
  files: Map<string, { path: string; evidence: string[] }>
}

function loadCorpus(seedPath: string): Corpus {
  const highlights = new Map<string, SnapshotView>()
  for (const snap of listArtifacts(seedPath, 'highlight', { includeArchived: true })) {
    const id = stateId(snap)
    if (id !== undefined) highlights.set(id, snap)
  }
  return {
    seedPath,
    highlights,
    codes: listArtifacts(seedPath, 'code'),
    files: codeFiles(seedPath),
  }
}

function resolveCode(seedPath: string, ref: string): SnapshotView {
  const found = lookupCodeRef(seedPath, ref)
  if (found.status === 'ambiguous') throw found.error
  // `unknown` still gets one more look: a SHA prefix, or an archived code (the
  // resolver lists live codes only) so the refusal can say it is archived.
  const snap = getArtifact(seedPath, 'code', found.status === 'resolved' ? found.code.id : ref)
  if (snap === null) {
    throw new CompostError(
      'FILE_NOT_FOUND',
      `No code "${ref}" in this seed's ledger. Pass a code id (C-<codebook>/<slug>, a bare C-<slug>, or its name) or a SHA prefix — \`compost list code --state all\` shows what exists. To start a new code: \`compost create code --name <name> --definition <text> --evidence <H-ids>\`.`,
    )
  }
  return snap
}

/** Does the highlight's text quote the (slugged) code name? The ledger keeps a
 * code's name as a slug, so both sides are compared in slug form. */
function quotesName(seedPath: string, highlightId: string, nameSlug: string): boolean {
  let body: string
  try {
    body = slug(readHighlightBody(seedPath, highlightId))
  } catch (err) {
    if (!isCompostError(err)) throw err
    return false // no slug-able text
  }
  return `-${body}-`.includes(`-${nameSlug}-`)
}

// ----------------------------------------------------------------- planning

interface Plan {
  snap: SnapshotView
  id: string
  codebookId: string
  trust: ArtifactState
  before: unknown
  current: string[]
  after: string[]
  added: string[]
  removed: string[]
  alreadyPresent: string[]
  notPresent: string[]
  crossLens: CrossLensNote[]
  /** Audit detail for the event: each added/removed highlight with its
   * artifact_id (ADR 0008 §5). An id the code held without a ledger record —
   * only reachable on `remove` — has none. */
  detail: { added: HighlightRef[]; removed: HighlightRef[] }
  /** Hand-edited ids the file lists but the ledger never recorded. */
  fileOnly: string[]
  filePath: string | undefined
}

const uniq = (xs: string[]): string[] => [...new Set(xs.map((x) => x.trim()).filter(Boolean))]

function planEdit(corpus: Corpus, codeRef: string, edit: CodeEvidenceEdit, author: Author): Plan {
  const { seedPath } = corpus
  const snap = resolveCode(seedPath, codeRef)
  const id = stateId(snap) ?? codeRef
  const trust = artifactState(snap)
  const verb = `compost code add|remove ${id} --evidence <H-ids>`

  if (trust === 'archived') {
    throw new CompostError(
      'INVALID_INPUT',
      `Code "${id}" is archived (rejected) — its evidence is kept as it was for audit and can no longer be edited. Create a new code instead: \`compost create code --name <name> --definition <text> --evidence <H-ids>\`.`,
    )
  }
  // The endorsement gate. `update` leaves human_approved as it is, so an AI edit
  // to an endorsed code would ride on an endorsement given to a different set.
  // Refused before the arguments are looked at, so the answer never depends on
  // them; the write is conditional on this same snapshot, so it cannot go stale.
  if (author.actorType === 'ai' && trust === 'endorsed') {
    throw new CompostError(
      'INVALID_INPUT',
      `Code "${id}" is endorsed, and an AI actor may change a code's evidence only while the code is still a [draft]. Do not retry: give the researcher the highlight ids you would add or remove and why, and ask them to run \`${verb}\` themselves (or \`compost code assign --file <json> --apply\` for many codes).`,
    )
  }

  const adds = uniq(edit.add ?? [])
  const removes = uniq(edit.remove ?? [])
  if (adds.length === 0 && removes.length === 0) {
    throw new CompostError(
      'INVALID_INPUT',
      `Nothing to add or remove for code "${id}" — pass at least one highlight id: --evidence H-001,H-002.`,
    )
  }
  const both = adds.filter((h) => removes.includes(h))
  if (both.length > 0) {
    throw new CompostError(
      'INVALID_INPUT',
      `${both.join(', ')} ${both.length === 1 ? 'is' : 'are'} in both the add set and the remove set for code "${id}" — drop ${both.length === 1 ? 'it' : 'them'} from one.`,
    )
  }

  const current = stringArray(snap.current_state.evidence)
  const has = new Set(current)

  // Strict on the way in: a typo never lands as evidence.
  const unknown = adds.filter((h) => !corpus.highlights.has(h))
  // A removal may name anything the code holds (even a highlight that has no
  // ledger record), but a ref that is neither on the code nor a highlight is a typo.
  unknown.push(...removes.filter((h) => !has.has(h) && !corpus.highlights.has(h)))
  if (unknown.length > 0) {
    throw new CompostError(
      'INVALID_INPUT',
      `Unknown highlight${unknown.length === 1 ? '' : 's'} for code "${id}": ${unknown.join(', ')}. Evidence refs are highlight ids recorded in the ledger (H-001) — \`compost list highlight\` shows them; create one with \`compost create highlight\`. Nothing was changed.`,
    )
  }
  const archived = adds.filter((h) => corpus.highlights.get(h)?.archived === true && !has.has(h))
  if (archived.length > 0) {
    throw new CompostError(
      'INVALID_INPUT',
      `${archived.join(', ')} ${archived.length === 1 ? 'is an archived (rejected) highlight' : 'are archived (rejected) highlights'} and cannot be added as evidence for code "${id}". Leave ${archived.length === 1 ? 'it' : 'them'} out. Nothing was changed.`,
    )
  }

  const added = adds.filter((h) => !has.has(h))
  const alreadyPresent = adds.filter((h) => has.has(h))
  const removeSet = new Set(removes.filter((h) => has.has(h)))
  const notPresent = removes.filter((h) => !has.has(h))
  const removed = current.filter((h) => removeSet.has(h))
  const after = [...current.filter((h) => !removeSet.has(h)), ...added]
  const codebookId = codebookOf(snap)

  // in_vivo (#268): the name must stay quoted by at least one evidence highlight.
  if (removed.length > 0 && codebookStance(seedPath, codebookId) === 'in_vivo') {
    const name = typeof snap.current_state.name === 'string' ? snap.current_state.name : ''
    const anchored = (ids: string[]): boolean => ids.some((h) => quotesName(seedPath, h, name))
    if (after.length === 0 || (anchored(current) && !anchored(after))) {
      throw new CompostError(
        'INVALID_INPUT',
        `Removing ${removed.join(', ')} would leave in_vivo code "${id}" with no evidence highlight that quotes its name — an in_vivo code is the participant's own words and must stay anchored to them. Keep one such highlight, add another first (\`compost code add ${id} --evidence <H-id>\`), or retire the code with \`compost reject ${id}\`.`,
      )
    }
  }

  const crossLens: CrossLensNote[] = []
  for (const h of added) {
    const codes = corpus.codes
      .filter(
        (c) =>
          c.artifact_id !== snap.artifact_id &&
          codebookOf(c) !== codebookId &&
          stringArray(c.current_state.evidence).includes(h),
      )
      .map((c) => stateId(c))
      .filter((x): x is string => x !== undefined)
      .sort()
    if (codes.length > 0) crossLens.push({ highlight: h, codes })
  }

  const ref = (h: string): HighlightRef => {
    const sha = corpus.highlights.get(h)?.artifact_id
    return { id: h, ...(sha !== undefined ? { artifact_id: sha } : {}) }
  }
  const file = corpus.files.get(id)
  return {
    detail: { added: added.map(ref), removed: removed.map(ref) },
    snap,
    id,
    codebookId,
    trust,
    before: Array.isArray(snap.current_state.evidence) ? snap.current_state.evidence : current,
    current,
    after,
    added,
    removed,
    alreadyPresent,
    notPresent,
    crossLens,
    fileOnly: file === undefined ? [] : file.evidence.filter((h) => !has.has(h)),
    filePath: file?.path,
  }
}

const isChange = (p: Plan): boolean => p.added.length > 0 || p.removed.length > 0

function toResult(p: Plan, written: Partial<CodeEvidenceEditResult> = {}): CodeEvidenceEditResult {
  const changed = isChange(p)
  return {
    id: p.id,
    artifact_id: p.snap.artifact_id,
    codebook_id: p.codebookId,
    changed,
    state: p.trust,
    added: p.added,
    removed: p.removed,
    already_present: p.alreadyPresent,
    not_present: p.notPresent,
    evidence: changed ? p.after : p.current,
    cross_lens: p.crossLens,
    file_rewritten: false,
    ...written,
  }
}

// ------------------------------------------------------------------ writing

type Staged =
  | { status: 'staged'; path: string; rename(eventId: string): void; discard(): void }
  | { status: 'no_file' }
  | { status: 'skipped'; path: string }

const evidenceLine = (evidence: string[]): string => `evidence: ${formatYamlValue(evidence)}`

const skippedWarning = (id: string, path: string, evidence: string[]): string =>
  `The ledger was updated, but the markdown at ${path} was NOT restamped: it has no \`---\` frontmatter block (LF line endings) whose \`id:\` is ${id}. File readers such as \`saturate\` still see its old evidence. The ledger is canonical — set the file's frontmatter line to \`${evidenceLine(evidence)}\`.`

/**
 * Rewrite a code markdown's frontmatter `evidence:` line, leaving every other
 * byte as it was. Null when the text has no frontmatter block or its `id:` is
 * not `codeId`.
 */
export function restampCodeEvidence(
  text: string,
  codeId: string,
  evidence: string[],
): string | null {
  if (!text.startsWith('---\n')) return null
  const close = text.indexOf('\n---', 4)
  if (close === -1) return null
  const lines = text.slice(4, close).split('\n')
  const fileId = lines
    .find((l) => /^id:/.test(l))
    ?.slice(3)
    .trim()
    .replace(/^["']|["']$/g, '')
  if (fileId !== codeId) return null
  const at = lines.findIndex((l) => /^evidence:/.test(l))
  if (at !== -1) lines[at] = evidenceLine(evidence)
  else {
    // create's field order: evidence follows codebook_id (else name, else last).
    const anchor = ['codebook_id', 'name']
      .map((k) => lines.findIndex((l) => l.startsWith(`${k}:`)))
      .find((i) => i !== -1)
    lines.splice(anchor === undefined ? lines.length : anchor + 1, 0, evidenceLine(evidence))
  }
  return `---\n${lines.join('\n')}${text.slice(close)}`
}

function stageRestamp(path: string | undefined, id: string, evidence: string[]): Staged {
  if (path === undefined || !existsSync(path)) return { status: 'no_file' }
  const next = restampCodeEvidence(readFileSync(path, 'utf8'), id, evidence)
  if (next === null) return { status: 'skipped', path }
  // Dot-prefixed and not `.md`, so no reader of codebook/ picks it up.
  const tmp = `${dirname(path)}/.${basename(path)}.${process.pid}-${Date.now()}.tmp`
  const discard = (): void => {
    try {
      rmSync(tmp, { force: true })
    } catch {
      // best-effort cleanup; the caller surfaces the more useful error
    }
  }
  try {
    writeFileSync(tmp, next, 'utf8')
  } catch (cause) {
    discard()
    throw new CompostError(
      'IO_ERROR',
      `Could not stage the updated markdown for ${id} beside ${path}. Nothing was changed — check that its folder is writable and retry.`,
      { cause },
    )
  }
  return {
    status: 'staged',
    path,
    discard,
    rename: (eventId) => {
      try {
        renameSync(tmp, path)
      } catch (cause) {
        discard()
        throw new CompostError(
          'IO_ERROR',
          `The evidence change to ${id} IS recorded in the ledger (event ${eventId}), but its markdown at ${path} could not be replaced, so file readers such as \`saturate\` still see the old set. The ledger is canonical: fix the file's permissions, then set its frontmatter line to \`${evidenceLine(evidence)}\`.`,
          { cause },
        )
      }
    },
  }
}

/** Plan → events (one transaction) → markdown (under the ledger's write lock). */
function commit(
  seedPath: string,
  plans: Plan[],
  author: Author,
  hooks: CodeEvidenceEditHooks,
): CodeEvidenceEditResult[] {
  const changing = plans.filter(isChange)
  const staged = new Map<Plan, Staged>()
  const discardAll = (): void => {
    for (const s of staged.values()) if (s.status === 'staged') s.discard()
  }
  let eventIds: string[]
  try {
    for (const p of changing) staged.set(p, stageRestamp(p.filePath, p.id, p.after))
    hooks.beforeWrite?.()
    const patches: GuardedPatch[] = changing.map((p) => ({
      artifactKind: 'code',
      artifactId: p.snap.artifact_id,
      expectedParent: p.snap.last_event,
      field: 'evidence',
      before: p.before,
      after: p.after,
      detail: p.detail,
    }))
    eventIds = updateArtifactsGuarded(seedPath, patches, author)
  } catch (err) {
    discardAll() // no event landed — leave every markdown untouched
    if (isCompostError(err) && err.code === 'CONFLICT') {
      throw new CompostError(
        'CONFLICT',
        `A code changed while this edit was being prepared — another edit, an endorse or a reject landed first. Nothing was written. Re-run the same command to apply it to the codes as they are now.`,
        { cause: err },
      )
    }
    throw err
  }
  hooks.afterEvent?.()

  // Land the markdown in event order: holding the write lock, a staged file is
  // renamed only if its event is still the code's latest; otherwise a later
  // edit already committed and the file is rewritten from the ledger as it is
  // now (markdown derives from the ledger, never the reverse).
  const warnings = new Map<Plan, string>()
  const rewritten = new Set<Plan>()
  const events = openSeedEvents(seedPath)
  try {
    events.transactImmediate(() => {
      changing.forEach((p, i) => {
        const s = staged.get(p) as Staged
        const eventId = eventIds[i] as string
        if (s.status === 'no_file') return
        if (s.status === 'skipped') {
          warnings.set(p, skippedWarning(p.id, s.path, p.after))
          return
        }
        const now = getArtifact(seedPath, 'code', p.snap.artifact_id)
        if (now === null || now.last_event === eventId) {
          s.rename(eventId)
          rewritten.add(p)
          return
        }
        s.discard()
        const evidence = stringArray(now.current_state.evidence)
        const fresh = stageRestamp(p.filePath, p.id, evidence)
        if (fresh.status === 'staged') {
          fresh.rename(now.last_event)
          rewritten.add(p)
        } else if (fresh.status === 'skipped') {
          warnings.set(p, skippedWarning(p.id, fresh.path, evidence))
        }
      })
    })
  } catch (cause) {
    discardAll()
    if (isCompostError(cause)) throw cause
    throw new CompostError(
      'IO_ERROR',
      `The evidence change IS recorded in the ledger, but the code markdown could not be updated because the ledger was busy. File readers such as \`saturate\` still see the old set; the ledger is canonical — \`compost reindex\` lists the files that differ.`,
      { cause },
    )
  } finally {
    events.close()
  }

  return plans.map((p) => {
    const i = changing.indexOf(p)
    if (i === -1) return toResult(p)
    let warning = warnings.get(p)
    if (warning === undefined && rewritten.has(p) && p.fileOnly.length > 0) {
      warning = `${p.filePath} listed ${p.fileOnly.join(', ')} as evidence, but the ledger never recorded ${p.fileOnly.length === 1 ? 'it' : 'them'} (a hand edit). The file now matches the ledger, so ${p.fileOnly.length === 1 ? 'that id is' : 'those ids are'} gone from it. To keep ${p.fileOnly.length === 1 ? 'it' : 'them'}, record ${p.fileOnly.length === 1 ? 'it' : 'them'}: \`compost code add ${p.id} --evidence ${p.fileOnly.join(',')}\`.`
    }
    return toResult(p, {
      update_event_id: eventIds[i] as string,
      parent_event_id: p.snap.last_event,
      file_rewritten: rewritten.has(p),
      ...(warning !== undefined ? { warning } : {}),
    })
  })
}

// --------------------------------------------------------------- public API

export function editCodeEvidence(
  seedPath: string,
  codeRef: string,
  edit: CodeEvidenceEdit,
  author: Author,
  hooks: CodeEvidenceEditHooks = {},
): CodeEvidenceEditResult {
  const plan = planEdit(loadCorpus(seedPath), codeRef, edit, author)
  if (!isChange(plan)) return toResult(plan)
  return commit(seedPath, [plan], author, hooks)[0] as CodeEvidenceEditResult
}

/**
 * Validate the shape of a `compost code assign` file: a JSON array (or
 * `{ "assignments": [...] }`) of `{ "code": "<ref>", "add": ["H-…"], "remove": ["H-…"] }`.
 */
export function parseAssignments(raw: unknown): CodeAssignment[] {
  const shape =
    'Expected a JSON array (or { "assignments": [...] }) of { "code": "C-<codebook>/<slug>", "add": ["H-001"], "remove": ["H-002"] } — `add` and `remove` are each optional.'
  const list =
    Array.isArray(raw) || raw === null || typeof raw !== 'object'
      ? raw
      : (raw as { assignments?: unknown }).assignments
  if (!Array.isArray(list) || list.length === 0) {
    throw new CompostError('SCHEMA_VIOLATION', `The assignments file has no entries. ${shape}`)
  }
  const ids = (v: unknown, where: string): string[] => {
    if (v === undefined) return []
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
      throw new CompostError(
        'SCHEMA_VIOLATION',
        `${where} must be an array of highlight ids. ${shape}`,
      )
    }
    return v as string[]
  }
  return list.map((entry, i) => {
    const e = entry as { code?: unknown; add?: unknown; remove?: unknown } | null
    if (e === null || typeof e !== 'object' || typeof e.code !== 'string' || e.code === '') {
      throw new CompostError(
        'SCHEMA_VIOLATION',
        `Entry ${i + 1} of the assignments file has no "code". ${shape}`,
      )
    }
    return {
      code: e.code,
      add: ids(e.add, `Entry ${i + 1} ("${e.code}") "add"`),
      remove: ids(e.remove, `Entry ${i + 1} ("${e.code}") "remove"`),
    }
  })
}

/**
 * `compost code assign`: apply many codes' evidence edits in one call.
 * Dry-run by default — the result reports exactly what `apply` would record.
 * Every entry is validated before anything is written; with `apply`, the
 * events (one per code that changes) land in a single transaction.
 */
export function assignCodeEvidence(
  seedPath: string,
  assignments: CodeAssignment[],
  author: Author,
  opts: { apply?: boolean } = {},
  hooks: CodeEvidenceEditHooks = {},
): CodeAssignResult {
  const corpus = loadCorpus(seedPath)
  // Merge entries that name the same code (by any ref form), keeping order.
  const merged = new Map<string, { ref: string; add: string[]; remove: string[] }>()
  for (const a of assignments) {
    const key = resolveCode(seedPath, a.code).artifact_id
    const slot = merged.get(key) ?? { ref: a.code, add: [], remove: [] }
    slot.add.push(...(a.add ?? []))
    slot.remove.push(...(a.remove ?? []))
    merged.set(key, slot)
  }
  const plans = [...merged.values()].map((m) =>
    planEdit(corpus, m.ref, { add: m.add, remove: m.remove }, author),
  )
  const applied = opts.apply === true
  const codes =
    applied && plans.some(isChange)
      ? commit(seedPath, plans, author, hooks)
      : plans.map((p) => toResult(p))
  return {
    applied,
    codes_changed: plans.filter(isChange).length,
    highlights_added: plans.reduce((n, p) => n + p.added.length, 0),
    highlights_removed: plans.reduce((n, p) => n + p.removed.length, 0),
    codes,
  }
}

/**
 * Codes whose markdown `evidence:` line disagrees with the ledger — the trace a
 * hand edit leaves. Read-only. The ledger is canonical, so nothing here is ever
 * "accepted" from the file: record a file-only id with `compost code add`, or
 * set the line back to the ledger's set.
 */
export function codeEvidenceDrift(seedPath: string): CodeEvidenceDrift[] {
  const files = codeFiles(seedPath)
  const out: CodeEvidenceDrift[] = []
  for (const snap of listArtifacts(seedPath, 'code')) {
    const id = stateId(snap)
    const file = id === undefined ? undefined : files.get(id)
    if (id === undefined || file === undefined) continue
    const ledger = stringArray(snap.current_state.evidence)
    const ledger_only = ledger.filter((h) => !file.evidence.includes(h))
    const file_only = file.evidence.filter((h) => !ledger.includes(h))
    if (ledger_only.length > 0 || file_only.length > 0) {
      out.push({ id, path: file.path, ledger_only, file_only })
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id))
}
