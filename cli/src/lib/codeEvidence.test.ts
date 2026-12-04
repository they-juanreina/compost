import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import Database from 'better-sqlite3'

import { CompostError } from '../errors.js'
import { readCodings } from './agreement.js'
import {
  createCode,
  createCodebook,
  createHighlight,
  createTheme,
  endorseArtifact,
  rejectArtifact,
} from './artifacts.js'
import { blame } from './blame.js'
import {
  assignCodeEvidence,
  codeEvidenceDrift,
  editCodeEvidence,
  parseAssignments,
  restampCodeEvidence,
} from './codeEvidence.js'
import { type Author, eventsDbPath } from './events.js'
import { getArtifact } from './reads.js'
import { gatherSessionsWithThemes } from './saturate.js'
import { initSeed } from './seed.js'
import { gatherStatus } from './status.js'

const RESEARCHER: Author = { actorType: 'researcher', actorId: 'juan@example.com' }
const AI: Author = {
  actorType: 'ai',
  actorId: 'claude-code:0.2.2:abc12345',
  model: 'anthropic:claude',
  promptHash: 'f'.repeat(64),
}

function catchErr(fn: () => unknown): CompostError {
  try {
    fn()
  } catch (err) {
    assert.ok(err instanceof CompostError, `expected a CompostError, got ${String(err)}`)
    return err
  }
  assert.fail('expected a CompostError')
}

interface EventRow {
  action: string
  actor_type: string
  model: string | null
  payload: string
}

function eventsOf(seed: string, artifactId: string): EventRow[] {
  const db = new Database(eventsDbPath(seed), { readonly: true })
  try {
    return db
      .prepare(
        'SELECT action, actor_type, model, payload FROM events WHERE artifact_id = ? ORDER BY ts, id',
      )
      .all(artifactId) as EventRow[]
  } finally {
    db.close()
  }
}

function eventCount(seed: string): number {
  const db = new Database(eventsDbPath(seed), { readonly: true })
  try {
    return (db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n
  } finally {
    db.close()
  }
}

const fileEvidence = (path: string): string[] =>
  (/^evidence: \[(.*)\]$/m.exec(readFileSync(path, 'utf8'))?.[1] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

describe('editCodeEvidence — add | remove evidence on an existing code', () => {
  let work: string
  let seed: string
  let h: string[]
  let hSha: string[]
  let code: { id: string; path: string; artifact_id: string }

  const ledger = (ref: string = code.id): string[] =>
    (getArtifact(seed, 'code', ref)?.current_state.evidence as string[]) ?? []

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'compost-code-evidence-'))
    seed = initSeed('demo', { cwd: work }).path
    for (const s of ['S001', 'S002']) mkdirSync(join(seed, 'sessions', s), { recursive: true })
    const made = [
      ['S001', 'I just do not trust it'],
      ['S001', 'so I check everything twice'],
      ['S002', 'the numbers looked wrong'],
      ['S002', 'I asked a colleague instead'],
    ].map(([sessionId, text]) =>
      createHighlight(seed, {
        sessionId: sessionId as string,
        utteranceId: 'U-0001',
        span: [0, (text as string).length],
        text: text as string,
        author: RESEARCHER,
      }),
    )
    h = made.map((m) => m.id)
    hSha = made.map((m) => m.artifact_id)
    code = createCode(seed, {
      name: 'distrust',
      definition: 'Does not trust the output.',
      evidence: [h[0] as string],
      author: RESEARCHER,
    })
  })
  afterEach(() => {
    rmSync(work, { recursive: true, force: true })
  })

  describe('add', () => {
    it('records one update event; ledger and markdown both carry the new highlights', () => {
      const before = eventCount(seed)
      const r = editCodeEvidence(seed, code.id, { add: [h[2], h[3]] as string[] }, RESEARCHER)

      assert.equal(r.changed, true)
      assert.deepEqual(r.added, [h[2], h[3]])
      assert.deepEqual(r.evidence, [h[0], h[2], h[3]])
      assert.equal(r.file_rewritten, true)
      assert.equal(eventCount(seed), before + 1)
      assert.deepEqual(ledger(), [h[0], h[2], h[3]])
      assert.deepEqual(fileEvidence(code.path), [h[0], h[2], h[3]])
      // Everything else in the file is untouched.
      assert.match(readFileSync(code.path, 'utf8'), /\nDoes not trust the output\.\n$/)
      assert.deepEqual(
        readdirSync(dirname(code.path)).filter((f) => f.endsWith('.tmp')),
        [],
      )
    })

    it('keeps the artifact_id and the trust state; the event names the actor', () => {
      const r = editCodeEvidence(seed, code.id, { add: [h[1] as string] }, RESEARCHER)
      assert.equal(r.artifact_id, code.artifact_id)
      assert.equal(r.state, 'endorsed')
      const snap = getArtifact(seed, 'code', code.id)
      assert.equal(snap?.artifact_id, code.artifact_id)
      assert.equal(snap?.human_approved, true)

      const evs = eventsOf(seed, code.artifact_id)
      assert.deepEqual(
        evs.map((e) => e.action),
        ['create', 'update'],
      )
      assert.equal(evs[1]?.actor_type, 'researcher')
    })

    it('records each highlight with its artifact_id in the event (ADR 0008 §5)', () => {
      editCodeEvidence(seed, code.id, { add: [h[1] as string] }, RESEARCHER)
      const payload = JSON.parse(eventsOf(seed, code.artifact_id)[1]?.payload ?? '{}')
      assert.equal(payload.field, 'evidence')
      assert.deepEqual(payload.before, [h[0]])
      assert.deepEqual(payload.after, [h[0], h[1]])
      assert.deepEqual(payload.added, [{ id: h[1], artifact_id: hSha[1] }])
      assert.deepEqual(payload.removed, [])
    })

    it('is idempotent: adding what is present emits no event and writes nothing', () => {
      const before = eventCount(seed)
      const text = readFileSync(code.path, 'utf8')
      const r = editCodeEvidence(seed, code.id, { add: [h[0] as string] }, RESEARCHER)
      assert.equal(r.changed, false)
      assert.deepEqual(r.already_present, [h[0]])
      assert.equal(r.update_event_id, undefined)
      assert.equal(eventCount(seed), before)
      assert.equal(readFileSync(code.path, 'utf8'), text)
    })

    it('accepts the bare code id, the name and a SHA prefix', () => {
      editCodeEvidence(seed, 'C-distrust', { add: [h[1] as string] }, RESEARCHER)
      editCodeEvidence(seed, 'distrust', { add: [h[2] as string] }, RESEARCHER)
      editCodeEvidence(seed, code.artifact_id.slice(0, 12), { add: [h[3] as string] }, RESEARCHER)
      assert.deepEqual(ledger(), h)
    })

    it('shows up in blame and in saturate', () => {
      createTheme(seed, {
        name: 'control',
        summary: 's',
        evidence: [{ kind: 'code', ref: code.id }],
        author: RESEARCHER,
      })
      const sessions = () =>
        Object.fromEntries(
          gatherSessionsWithThemes({ cwd: work, seed: 'demo' }).map((s) => [s.id, s.themes]),
        )
      assert.deepEqual(sessions(), { S001: ['T-control'], S002: [] })
      editCodeEvidence(seed, code.id, { add: [h[2] as string] }, RESEARCHER)
      assert.deepEqual(sessions(), { S001: ['T-control'], S002: ['T-control'] })

      const b = blame(code.id, { cwd: work, seed: 'demo' })
      assert.deepEqual(
        b.events.map((e) => e.action),
        ['create', 'update'],
      )
    })
  })

  describe('validation', () => {
    it('refuses an unknown highlight and writes nothing', () => {
      const before = eventCount(seed)
      const err = catchErr(() =>
        editCodeEvidence(seed, code.id, { add: [h[1] as string, 'H-999'] }, RESEARCHER),
      )
      assert.equal(err.code, 'INVALID_INPUT')
      assert.match(err.message, /Unknown highlight.*H-999/)
      assert.match(err.message, /compost list highlight/)
      assert.equal(eventCount(seed), before)
      assert.deepEqual(ledger(), [h[0]])
    })

    it('refuses an unknown code, saying how to find or create one', () => {
      const err = catchErr(() =>
        editCodeEvidence(seed, 'C-nope', { add: [h[1] as string] }, RESEARCHER),
      )
      assert.equal(err.code, 'FILE_NOT_FOUND')
      assert.match(err.message, /compost list code/)
    })

    it('refuses an archived highlight on add, and any edit to an archived code', () => {
      rejectArtifact(seed, h[1] as string, 'juan@example.com')
      const e1 = catchErr(() =>
        editCodeEvidence(seed, code.id, { add: [h[1] as string] }, RESEARCHER),
      )
      assert.match(e1.message, /archived \(rejected\) highlight/)

      rejectArtifact(seed, code.id, 'juan@example.com')
      const e2 = catchErr(() =>
        editCodeEvidence(seed, code.id, { add: [h[2] as string] }, RESEARCHER),
      )
      assert.match(e2.message, /is archived/)
    })

    it('refuses a highlight in both sets, and an empty edit', () => {
      assert.match(
        catchErr(() =>
          editCodeEvidence(
            seed,
            code.id,
            { add: [h[1] as string], remove: [h[1] as string] },
            RESEARCHER,
          ),
        ).message,
        /both the add set and the remove set/,
      )
      assert.match(
        catchErr(() => editCodeEvidence(seed, code.id, {}, RESEARCHER)).message,
        /Nothing to add or remove/,
      )
    })
  })

  describe('remove', () => {
    it('removes a highlight; removing an absent one is a no-op; a typo is refused', () => {
      editCodeEvidence(seed, code.id, { add: [h[1] as string] }, RESEARCHER)
      const r = editCodeEvidence(seed, code.id, { remove: [h[0] as string] }, RESEARCHER)
      assert.deepEqual(r.removed, [h[0]])
      assert.deepEqual(ledger(), [h[1]])
      assert.deepEqual(fileEvidence(code.path), [h[1]])
      const payload = JSON.parse(eventsOf(seed, code.artifact_id).at(-1)?.payload ?? '{}')
      assert.deepEqual(payload.removed, [{ id: h[0], artifact_id: hSha[0] }])

      const before = eventCount(seed)
      const again = editCodeEvidence(seed, code.id, { remove: [h[0] as string] }, RESEARCHER)
      assert.equal(again.changed, false)
      assert.deepEqual(again.not_present, [h[0]])
      assert.equal(eventCount(seed), before)

      assert.match(
        catchErr(() => editCodeEvidence(seed, code.id, { remove: ['H-999'] }, RESEARCHER)).message,
        /Unknown highlight/,
      )
    })

    it('keeps an in_vivo code anchored to a highlight that quotes its name (#268)', () => {
      createCodebook(seed, { name: 'voices', stance: 'in_vivo', author: RESEARCHER })
      const iv = createCode(seed, {
        name: 'check everything twice',
        definition: 'd',
        codebookId: 'voices',
        evidence: [h[1] as string],
        author: RESEARCHER,
      })
      editCodeEvidence(seed, iv.id, { add: [h[2] as string] }, RESEARCHER)
      const err = catchErr(() =>
        editCodeEvidence(seed, iv.id, { remove: [h[1] as string] }, RESEARCHER),
      )
      assert.match(err.message, /in_vivo code/)
      // The non-anchoring highlight can go.
      editCodeEvidence(seed, iv.id, { remove: [h[2] as string] }, RESEARCHER)
      assert.deepEqual(ledger(iv.id), [h[1]])
    })
  })

  describe('endorsement gate', () => {
    let draft: { id: string; artifact_id: string }
    beforeEach(() => {
      draft = createCode(seed, {
        name: 'workaround',
        definition: 'w',
        evidence: [h[1] as string],
        author: AI,
      })
    })

    it('lets an AI edit its own draft; the code stays a draft', () => {
      const r = editCodeEvidence(seed, draft.id, { add: [h[3] as string] }, AI)
      assert.equal(r.state, 'draft')
      const ev = eventsOf(seed, draft.artifact_id).at(-1)
      assert.equal(ev?.actor_type, 'ai')
      assert.equal(ev?.model, 'anthropic:claude')
      assert.equal(getArtifact(seed, 'code', draft.id)?.human_approved, false)
    })

    it('a researcher edit to an AI draft does not endorse it', () => {
      const r = editCodeEvidence(seed, draft.id, { add: [h[3] as string] }, RESEARCHER)
      assert.equal(r.state, 'draft')
      assert.equal(getArtifact(seed, 'code', draft.id)?.human_approved, false)
    })

    it('refuses an AI edit to an endorsed code, even a no-op one', () => {
      endorseArtifact(seed, draft.id, 'juan@example.com')
      const before = eventCount(seed)
      for (const edit of [{ add: [h[3] as string] }, { add: [h[1] as string] }]) {
        const err = catchErr(() => editCodeEvidence(seed, draft.id, edit, AI))
        assert.equal(err.code, 'INVALID_INPUT')
        assert.match(err.message, /is endorsed/)
        assert.match(err.message, /Do not retry/)
      }
      assert.equal(eventCount(seed), before)
      // researcher-authored codes are endorsed from birth
      assert.match(
        catchErr(() => editCodeEvidence(seed, code.id, { add: [h[3] as string] }, AI)).message,
        /is endorsed/,
      )
    })

    it('an endorse that lands mid-edit is a CONFLICT, not an AI change behind it', () => {
      const text = readFileSync(join(seed, 'codebook', 'primary', 'workaround.md'), 'utf8')
      const err = catchErr(() =>
        editCodeEvidence(seed, draft.id, { add: [h[3] as string] }, AI, {
          beforeWrite: () => endorseArtifact(seed, draft.id, 'juan@example.com'),
        }),
      )
      assert.equal(err.code, 'CONFLICT')
      assert.deepEqual(ledger(draft.id), [h[1]])
      assert.equal(readFileSync(join(seed, 'codebook', 'primary', 'workaround.md'), 'utf8'), text)
    })

    it('counts AI-added highlights as machine codings in agreement, until removed', () => {
      const machine = () =>
        readCodings(eventsDbPath(seed))
          .codings.filter((c) => c.coder === 'machine')
          .map((c) => `${c.code}:${c.unit}`)
          .sort()
      assert.deepEqual(machine(), [`workaround:${h[1]}`])
      editCodeEvidence(seed, draft.id, { add: [h[3] as string] }, AI)
      editCodeEvidence(seed, draft.id, { add: [h[2] as string] }, RESEARCHER)
      // the researcher's own addition is not a machine coding
      assert.deepEqual(machine(), [`workaround:${h[1]}`, `workaround:${h[3]}`].sort())
      editCodeEvidence(seed, draft.id, { remove: [h[1] as string] }, RESEARCHER)
      assert.deepEqual(machine(), [`workaround:${h[3]}`])
    })
  })

  it('notes a highlight already coded under another codebook (not a refusal)', () => {
    createCodebook(seed, { name: 'lifecycle', stance: 'deductive', author: RESEARCHER })
    const other = createCode(seed, {
      name: 'verification',
      definition: 'v',
      codebookId: 'lifecycle',
      evidence: [h[1] as string],
      author: RESEARCHER,
    })
    const r = editCodeEvidence(seed, code.id, { add: [h[1], h[2]] as string[] }, RESEARCHER)
    assert.deepEqual(r.cross_lens, [{ highlight: h[1], codes: [other.id] }])
    assert.deepEqual(ledger(), [h[0], h[1], h[2]])
  })

  describe('assign — many codes, dry-run first', () => {
    let second: { id: string; path: string; artifact_id: string }
    beforeEach(() => {
      second = createCode(seed, { name: 'workaround', definition: 'w', author: RESEARCHER })
    })

    it('previews by default: reports the change and writes nothing', () => {
      const before = eventCount(seed)
      const r = assignCodeEvidence(
        seed,
        [
          { code: code.id, add: [h[2] as string] },
          { code: second.id, add: [h[3] as string] },
        ],
        RESEARCHER,
      )
      assert.equal(r.applied, false)
      assert.equal(r.codes_changed, 2)
      assert.equal(r.highlights_added, 2)
      assert.deepEqual(r.codes[0]?.added, [h[2]])
      assert.equal(r.codes[0]?.update_event_id, undefined)
      assert.equal(eventCount(seed), before)
      assert.deepEqual(ledger(), [h[0]])
      assert.deepEqual(fileEvidence(code.path), [h[0]])
    })

    it('applies one event per changed code; a re-run changes nothing', () => {
      const file = [
        { code: code.id, add: [h[2], h[0]] as string[] },
        { code: 'C-distrust', add: [h[1] as string] }, // same code, another ref form
        { code: second.id, add: [h[3] as string] },
      ]
      const before = eventCount(seed)
      const r = assignCodeEvidence(seed, file, RESEARCHER, { apply: true })
      assert.equal(r.applied, true)
      assert.equal(r.codes.length, 2)
      assert.equal(eventCount(seed), before + 2)
      assert.deepEqual(ledger(), [h[0], h[2], h[1]])
      assert.deepEqual(fileEvidence(code.path), [h[0], h[2], h[1]])
      assert.deepEqual(fileEvidence(second.path), [h[3]])

      const again = assignCodeEvidence(seed, file, RESEARCHER, { apply: true })
      assert.equal(again.codes_changed, 0)
      assert.equal(eventCount(seed), before + 2)
    })

    it('is all-or-nothing: one bad entry refuses the whole file', () => {
      const before = eventCount(seed)
      const err = catchErr(() =>
        assignCodeEvidence(
          seed,
          [
            { code: code.id, add: [h[2] as string] },
            { code: second.id, add: ['H-999'] },
          ],
          RESEARCHER,
          { apply: true },
        ),
      )
      assert.match(err.message, /Unknown highlight/)
      assert.equal(eventCount(seed), before)
      assert.deepEqual(ledger(), [h[0]])
      assert.deepEqual(fileEvidence(code.path), [h[0]])
    })

    it('a code that moves mid-apply rolls every event back', () => {
      const before = eventCount(seed)
      const err = catchErr(() =>
        assignCodeEvidence(
          seed,
          [
            { code: code.id, add: [h[2] as string] },
            { code: second.id, add: [h[3] as string] },
          ],
          RESEARCHER,
          { apply: true },
          { beforeWrite: () => rejectArtifact(seed, second.id, 'juan@example.com') },
        ),
      )
      assert.equal(err.code, 'CONFLICT')
      assert.equal(eventCount(seed), before + 1) // only the interleaved reject
      assert.deepEqual(ledger(), [h[0]])
      assert.deepEqual(fileEvidence(code.path), [h[0]])
    })

    it('parseAssignments accepts an array or { assignments }, and rejects bad shapes', () => {
      assert.deepEqual(parseAssignments([{ code: 'C-a', add: ['H-001'] }]), [
        { code: 'C-a', add: ['H-001'], remove: [] },
      ])
      assert.equal(parseAssignments({ assignments: [{ code: 'C-a' }] }).length, 1)
      for (const bad of [[], {}, [{ add: ['H-001'] }], [{ code: 'C-a', add: 'H-001' }]]) {
        assert.equal(catchErr(() => parseAssignments(bad)).code, 'SCHEMA_VIOLATION')
      }
    })
  })

  describe('hand-edited markdown', () => {
    const handEdit = (ids: string[]): void => {
      const text = readFileSync(code.path, 'utf8')
      writeFileSync(code.path, text.replace(/^evidence: .*$/m, `evidence: [${ids.join(', ')}]`))
    }

    it('codeEvidenceDrift reports it; status warns; the ledger is untouched', () => {
      assert.deepEqual(codeEvidenceDrift(seed), [])
      handEdit([h[2] as string])
      assert.deepEqual(codeEvidenceDrift(seed), [
        { id: code.id, path: code.path, ledger_only: [h[0]], file_only: [h[2]] },
      ])
      assert.deepEqual(ledger(), [h[0]])
      const status = gatherStatus({ cwd: work })
      assert.ok(status.seeds[0]?.warnings.some((w) => /differs from the ledger/.test(w)))
    })

    it('an edit restamps the file from the ledger and says what the file lost', () => {
      handEdit([h[0], h[2]] as string[])
      const r = editCodeEvidence(seed, code.id, { add: [h[1] as string] }, RESEARCHER)
      assert.deepEqual(fileEvidence(code.path), [h[0], h[1]])
      assert.match(r.warning ?? '', new RegExp(`${h[2]}.*hand edit`))
      assert.match(r.warning ?? '', /compost code add/)
      assert.deepEqual(codeEvidenceDrift(seed), [])
    })

    it('recording the file-only id clears the drift', () => {
      handEdit([h[0], h[2]] as string[])
      editCodeEvidence(seed, code.id, { add: [h[2] as string] }, RESEARCHER)
      assert.deepEqual(codeEvidenceDrift(seed), [])
    })
  })

  it('restampCodeEvidence touches only the evidence line; null on a foreign file', () => {
    const text = '---\nid: C-a\nname: a\ncodebook_id: CB-primary\nartifact_id: x\n---\n\nbody\n'
    assert.equal(
      restampCodeEvidence(text, 'C-a', ['H-001']),
      '---\nid: C-a\nname: a\ncodebook_id: CB-primary\nevidence: [H-001]\nartifact_id: x\n---\n\nbody\n',
    )
    assert.equal(restampCodeEvidence(text, 'C-b', ['H-001']), null)
    assert.equal(restampCodeEvidence('no frontmatter', 'C-a', []), null)
  })
})
