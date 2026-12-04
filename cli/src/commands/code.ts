import { existsSync, readFileSync } from 'node:fs'

import type { Command } from 'commander'

import { CompostError, isCompostError } from '../errors.js'
import { assignCodeEvidence, editCodeEvidence, parseAssignments } from '../lib/codeEvidence.js'
import { assertHighlightsEmbedded, loadEmbeddedHighlights } from '../lib/embeddedHighlights.js'
import { resolveSeedPath } from '../lib/seedResolve.js'
import { suggestThemesOnce } from '../loops/synthesis.js'
import { emit, emitError, getOutputOpts } from '../output.js'
import { renderCodeAssign, renderCodeEvidenceEdit } from '../render/human.js'
import { addAuthorFlags, type CommonFlags, resolveAuthor } from './create.js'

interface CodeFlags {
  seed?: string
  apply?: boolean
  threshold?: string
}

interface CodeEvidenceFlags extends CommonFlags {
  evidence: string
}

interface CodeAssignFlags extends CommonFlags {
  file: string
  apply?: boolean
}

const CODE_ARG = 'Code id (C-<codebook>/<slug>, a bare C-<slug>, or its name) or SHA256 prefix'

/**
 * `code` itself takes `--seed` and `--apply` (the clustering suggestion), and
 * commander hands a flag the parent also declares to the parent, wherever it
 * appears. Read the merged set so `code add … --seed x` and `code assign …
 * --apply` mean what they say.
 */
const withParentFlags = <T>(cmd: Command): T => cmd.optsWithGlobals() as T

const parseIds = (s: string): string[] =>
  s
    .split(',')
    .map((x) => x.trim())
    .filter((x) => x.length > 0)

function readAssignmentsFile(path: string): unknown {
  if (!existsSync(path)) {
    throw new CompostError('FILE_NOT_FOUND', `No assignments file at ${path}.`)
  }
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (cause) {
    throw new CompostError(
      'INVALID_INPUT',
      `Could not parse ${path} as JSON. Expected an array of { "code": "C-<codebook>/<slug>", "add": ["H-001"], "remove": ["H-002"] }.`,
      { cause },
    )
  }
}

/**
 * `compost code add|remove <code> --evidence …` and `compost code assign --file …`.
 * Thin adapters: parse flags, call `lib/codeEvidence.ts`, render. Every rule —
 * who may edit, what may be cited, the in_vivo invariant, the event, the
 * markdown restamp — lives in lib.
 */
function registerCodeEvidence(code: Command): void {
  for (const op of ['add', 'remove'] as const) {
    addAuthorFlags(
      code
        .command(op)
        .description(
          op === 'add'
            ? 'Add highlights to an existing code as evidence'
            : "Remove highlights from an existing code's evidence",
        )
        .argument('<code>', CODE_ARG)
        .requiredOption('--evidence <ids>', `Comma-separated highlight ids to ${op} (H-001,H-002)`),
      'update',
    ).action((codeRef: string, _own: CodeEvidenceFlags, cmd: Command) => {
      const out = getOutputOpts(cmd)
      const flags = withParentFlags<CodeEvidenceFlags>(cmd)
      try {
        const seedPath = resolveSeedPath(process.cwd(), flags.seed)
        const ids = parseIds(flags.evidence)
        const result = editCodeEvidence(
          seedPath,
          codeRef,
          op === 'add' ? { add: ids } : { remove: ids },
          resolveAuthor(flags, seedPath),
        )
        emit(
          { status: result.changed ? 'ok' : 'unchanged', command: `code ${op}`, ...result },
          out,
          renderCodeEvidenceEdit,
        )
      } catch (err) {
        if (isCompostError(err)) emitError(err, out)
        throw err
      }
    })
  }

  addAuthorFlags(
    code
      .command('assign')
      .description(
        'Add/remove evidence on many existing codes from a JSON file (dry run unless --apply)',
      )
      .requiredOption(
        '--file <path>',
        'JSON array of { "code": <ref>, "add": [H-ids], "remove": [H-ids] }',
      )
      .option('--apply', 'Record the changes (default: preview only, nothing is written)')
      .addHelpText(
        'after',
        '\nEvery entry is checked before anything is written: one unknown code or highlight refuses the whole file. With --apply, each code that changes gets one update event, all in a single transaction. Re-running an applied file changes nothing.\n\nExample file:\n  [\n    { "code": "C-experience/distrust", "add": ["H-101", "H-104"] },\n    { "code": "C-lifecycle/onboarding", "add": ["H-102"], "remove": ["H-007"] }\n  ]\n\n  $ compost code assign --file assignments.json            # preview\n  $ compost code assign --file assignments.json --apply    # record',
      ),
    'update',
  ).action((_own: CodeAssignFlags, cmd: Command) => {
    const out = getOutputOpts(cmd)
    const flags = withParentFlags<CodeAssignFlags>(cmd)
    try {
      const seedPath = resolveSeedPath(process.cwd(), flags.seed)
      const assignments = parseAssignments(readAssignmentsFile(flags.file))
      const result = assignCodeEvidence(seedPath, assignments, resolveAuthor(flags, seedPath), {
        apply: flags.apply === true,
      })
      emit(
        {
          status: !result.applied ? 'preview' : result.codes_changed > 0 ? 'ok' : 'unchanged',
          command: 'code assign',
          ...result,
        },
        out,
        renderCodeAssign,
      )
    } catch (err) {
      if (isCompostError(err)) emitError(err, out)
      throw err
    }
  })
}

export function registerCode(program: Command): void {
  const code = program
    .command('code')
    .description(
      "Suggest codes by clustering highlights (--apply emits drafts); add | remove | assign edit an existing code's evidence",
    )
    .addHelpText(
      'after',
      "\nEditing an existing code's evidence (one update event per code; the code's id and trust state do not change):\n  $ compost code add C-experience/distrust --evidence H-101,H-104\n  $ compost code remove C-distrust --evidence H-007\n  $ compost code assign --file assignments.json [--apply]\n  $ compost list code --evidence          # see the result",
    )
  registerCodeEvidence(code)
  code
    .option('--seed <name>', 'Seed (default: the only seed under ./Seeds)')
    .option('--apply', 'Emit the suggested codes as AI [draft] events')
    .option('--threshold <n>', 'Cosine clustering threshold', '0.75')
    .action((flags: CodeFlags, cmd: Command) => {
      const out = getOutputOpts(cmd)
      try {
        const seedPath = resolveSeedPath(process.cwd(), flags.seed)
        const highlights = loadEmbeddedHighlights(seedPath)
        assertHighlightsEmbedded(seedPath, highlights)
        // suggestThemesOnce emits the AI code drafts; with --apply we run it,
        // otherwise we report what it *would* suggest (dry preview).
        if (flags.apply === true) {
          const suggestions = suggestThemesOnce(seedPath, highlights, {
            threshold: Number(flags.threshold ?? 0.75),
          })
          emit(
            {
              status: 'ok',
              command: 'code',
              applied: true,
              suggested: suggestions.length,
              suggestions,
            },
            out,
          )
        } else {
          // dry preview: cluster without emitting (re-run with apply to persist)
          emit(
            {
              status: 'ok',
              command: 'code',
              applied: false,
              embedded_highlights: highlights.length,
              note: 'run with --apply to emit code drafts',
            },
            out,
          )
        }
      } catch (err) {
        if (isCompostError(err)) emitError(err, out)
        throw err
      }
    })
}
