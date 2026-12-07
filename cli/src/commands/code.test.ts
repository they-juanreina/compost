import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { createCode, createHighlight } from '../lib/artifacts.js'
import { getArtifact } from '../lib/reads.js'
import { initSeed } from '../lib/seed.js'
import { renderCodeAssign, renderCodeEvidenceEdit } from '../render/human.js'
import { buildProgram } from '../router.js'

const RESEARCHER = { actorType: 'researcher' as const, actorId: 'juan@example.com' }
const AI = {
  actorType: 'ai' as const,
  actorId: 'claude-code:0.2.2:abc12345',
  model: 'anthropic:claude',
  promptHash: 'f'.repeat(64),
}
const AI_FLAGS = [
  '--ai',
  '--actor-id',
  AI.actorId,
  '--model',
  AI.model,
  '--prompt-hash',
  AI.promptHash,
]

async function runCli(...argv: string[]): Promise<Record<string, unknown>> {
  const chunks: string[] = []
  const realWrite = process.stdout.write.bind(process.stdout)
  process.stdout.write = ((s: string) => {
    chunks.push(String(s))
    return true
  }) as typeof process.stdout.write
  try {
    await buildProgram().parseAsync(['node', 'compost', '--json', ...argv])
  } finally {
    process.stdout.write = realWrite
  }
  return JSON.parse(chunks.join('')) as Record<string, unknown>
}

class ExitSignal extends Error {
  constructor(readonly exitCode: number) {
    super(`process.exit(${exitCode})`)
  }
}

/** Run a command that must fail: returns the structured error the CLI printed
 * on stderr and the exit code it asked for. */
async function runCliError(
  ...argv: string[]
): Promise<{ code: string; message: string; exitCode: number }> {
  const chunks: string[] = []
  const realErr = process.stderr.write.bind(process.stderr)
  const realExit = process.exit
  process.stderr.write = ((s: string) => {
    chunks.push(String(s))
    return true
  }) as typeof process.stderr.write
  process.exit = ((code?: number) => {
    throw new ExitSignal(code ?? 0)
  }) as typeof process.exit
  let exitCode = -1
  try {
    await buildProgram().parseAsync(['node', 'compost', '--json', ...argv])
  } catch (err) {
    if (!(err instanceof ExitSignal)) throw err
    exitCode = err.exitCode
  } finally {
    process.stderr.write = realErr
    process.exit = realExit
  }
  assert.notEqual(exitCode, -1, 'expected the command to exit with an error')
  const parsed = JSON.parse(chunks.join('')) as { error: { code: string; message: string } }
  return { ...parsed.error, exitCode }
}

describe('compost code add|remove|assign', () => {
  let work: string
  let seed: string
  let prevCwd: string
  let prevUser: string | undefined
  let h: string[]
  let code: { id: string; path: string; artifact_id: string }
  let draft: { id: string }

  const ledger = (ref: string): unknown => getArtifact(seed, 'code', ref)?.current_state.evidence

  beforeEach(() => {
    prevCwd = process.cwd()
    prevUser = process.env.COMPOST_USER
    // CI has no git identity; researcher writes refuse without one (ADR 0008).
    process.env.COMPOST_USER = 'juan@example.com'
    // realpath: on macOS tmpdir() is /var/… but process.cwd() after chdir reports /private/var/…
    work = realpathSync(mkdtempSync(join(tmpdir(), 'compost-code-cmd-')))
    seed = initSeed('demo', { cwd: work }).path
    h = ['one', 'two', 'three'].map(
      (text) =>
        createHighlight(seed, {
          sessionId: 'S001',
          utteranceId: 'U-0001',
          span: [0, text.length],
          text,
          author: RESEARCHER,
        }).id,
    )
    code = createCode(seed, {
      name: 'distrust',
      definition: 'd',
      evidence: [h[0] as string],
      author: RESEARCHER,
    })
    draft = createCode(seed, { name: 'workaround', definition: 'w', author: AI })
    process.chdir(work)
  })
  afterEach(() => {
    process.chdir(prevCwd)
    if (prevUser === undefined) delete process.env.COMPOST_USER
    else process.env.COMPOST_USER = prevUser
    rmSync(work, { recursive: true, force: true })
  })

  it('code add: records one researcher update and restamps the markdown', async () => {
    const out = await runCli(
      'code',
      'add',
      'C-distrust',
      '--evidence',
      `${h[1]}, ${h[2]}`,
      '--actor-id',
      'juan@example.com',
    )
    assert.equal(out.status, 'ok')
    assert.equal(out.command, 'code add')
    assert.equal(out.id, code.id)
    assert.equal(out.artifact_id, code.artifact_id)
    assert.equal(out.state, 'endorsed')
    assert.deepEqual(out.added, [h[1], h[2]])
    assert.equal(typeof out.update_event_id, 'string')
    assert.match(readFileSync(code.path, 'utf8'), /^evidence: \[H-001, H-002, H-003\]$/m)
  })

  it('code add twice is `unchanged`; code remove takes it back out', async () => {
    await runCli('code', 'add', code.id, '--evidence', h[1] as string)
    const again = await runCli('code', 'add', code.id, '--evidence', h[1] as string)
    assert.equal(again.status, 'unchanged')
    assert.deepEqual(again.already_present, [h[1]])
    const removed = await runCli('code', 'remove', code.id, '--evidence', h[1] as string)
    assert.equal(removed.command, 'code remove')
    assert.deepEqual(removed.removed, [h[1]])
    assert.deepEqual(ledger(code.id), [h[0]])
  })

  it('--ai edits a draft, and is refused on an endorsed code with a structured error', async () => {
    const ok = await runCli('code', 'add', draft.id, '--evidence', h[1] as string, ...AI_FLAGS)
    assert.equal(ok.state, 'draft')
    const err = await runCliError('code', 'add', code.id, '--evidence', h[1] as string, ...AI_FLAGS)
    assert.equal(err.code, 'INVALID_INPUT')
    assert.match(err.message, /is endorsed/)
    assert.notEqual(err.exitCode, 0)
    assert.deepEqual(ledger(code.id), [h[0]])
  })

  it('--seed after the subcommand is honored (the parent `code` also declares it)', async () => {
    const err = await runCliError('code', 'add', code.id, '--evidence', 'H-002', '--seed', 'nope')
    assert.match(err.message, /nope/)
    const ok = await runCli('code', 'add', code.id, '--evidence', 'H-002', '--seed', 'demo')
    assert.equal(ok.status, 'ok')
  })

  it('an unknown highlight is a structured error', async () => {
    const err = await runCliError('code', 'add', code.id, '--evidence', 'H-404')
    assert.equal(err.code, 'INVALID_INPUT')
    assert.match(err.message, /Unknown highlight/)
  })

  it('code assign previews by default and records with --apply', async () => {
    const file = join(work, 'assignments.json')
    writeFileSync(
      file,
      JSON.stringify([
        { code: code.id, add: [h[1]] },
        { code: draft.id, add: [h[2]] },
      ]),
    )
    const preview = await runCli('code', 'assign', '--file', file)
    assert.equal(preview.status, 'preview')
    assert.equal(preview.applied, false)
    assert.equal(preview.codes_changed, 2)
    assert.deepEqual(ledger(code.id), [h[0]])

    const applied = await runCli('code', 'assign', '--file', file, '--apply')
    assert.equal(applied.status, 'ok')
    assert.deepEqual(ledger(code.id), [h[0], h[1]])
    assert.deepEqual(ledger(draft.id), [h[2]])

    const again = await runCli('code', 'assign', '--file', file, '--apply')
    assert.equal(again.status, 'unchanged')
  })

  it('code assign: a missing or malformed file is a structured error', async () => {
    assert.equal(
      (await runCliError('code', 'assign', '--file', join(work, 'nope.json'))).code,
      'FILE_NOT_FOUND',
    )
    const bad = join(work, 'bad.json')
    writeFileSync(bad, '{"assignments": [{"add": ["H-001"]}]}')
    assert.equal((await runCliError('code', 'assign', '--file', bad)).code, 'SCHEMA_VIOLATION')
  })

  it('reindex lists a hand-edited code file with the command that records it', async () => {
    writeFileSync(
      code.path,
      readFileSync(code.path, 'utf8').replace(/^evidence: .*$/m, 'evidence: [H-001, H-003]'),
    )
    const out = await runCli('reindex')
    assert.deepEqual(out.code_evidence_drift, [
      { id: code.id, path: code.path, ledger_only: [], file_only: ['H-003'] },
    ])
    assert.deepEqual(ledger(code.id), [h[0]])
  })

  it('human renderers say what happened', async () => {
    const r = await runCli('code', 'add', code.id, '--evidence', `${h[0]},${h[1]}`)
    const text = renderCodeEvidenceEdit(r as never)
    assert.match(text, /code add C-primary\/distrust — recorded/)
    assert.match(text, /added: +H-002/)
    assert.match(text, /already present: +H-001/)

    const file = join(work, 'a.json')
    writeFileSync(file, JSON.stringify([{ code: code.id, add: [h[2]] }]))
    const preview = renderCodeAssign((await runCli('code', 'assign', '--file', file)) as never)
    assert.match(preview, /PREVIEW, nothing written/)
    assert.match(preview, /Re-run with --apply/)
  })
})
