import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ingestLedger, type IngestResult } from './flywheel.ts'
import type { Skill } from './skill.ts'
import type { Praxis } from './praxis.ts'
import { parseCalls, resolveComposition } from './composition.ts'

export function slugify(name: string): string {
  const s = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)
  return `praxis-${s || 'skill'}`
}

export function skillHash(s: Skill): string {
  return createHash('sha256')
    .update(`${s.interface}\n${s.implementation}\n${s.acceptanceTest}\n${s.version}`)
    .digest('hex')
    .slice(0, 12)
}

// One line, double-quoted, quotes/newlines escaped: colon-space inside an unquoted YAML
// value silently truncates the description (known SKILL.md trap).
function yamlQuote(text: string): string {
  return `"${text.replace(/\s+/g, ' ').trim().replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

export interface BundledDep {
  name: string
  id: string
}

export interface ImplExportOpts {
  // name -> implementation body for every verified transitive sub-skill. Bundled into
  // impl.mjs so a composed skill can run in plain Node without the praxis runtime.
  subImpls?: Record<string, string>
  maxDepth?: number
}

const STALE_RUN_ERROR =
  'praxis skill is quarantined (failed re-verification or left the verified hot set); refusing to execute'

export function buildImplMjs(s: Skill, opts: ImplExportOpts = {}): string {
  // Fail closed: a stale/quarantined export must not silently run leftover (possibly
  // broken) code. Marketplace pilots import impl.mjs directly, so refusal has to live
  // in the module itself.
  if (s.status !== 'verified') {
    return `// praxis skill ${s.id} v${s.version} - STALE / quarantined. Do not execute.
export default function run() {
  throw new Error(${JSON.stringify(`${STALE_RUN_ERROR} (id: ${s.id})`)})
}
`
  }

  const subImpls = opts.subImpls ?? {}
  const subNames = Object.keys(subImpls)
  if (subNames.length === 0) {
    return `// praxis skill ${s.id} v${s.version} - proven implementation (function body over \`input\`).
export default function run(input, call = () => { throw new Error('this exported skill has no bundled sub-skills') }) {
${s.implementation}
}
`
  }

  const maxDepth = opts.maxDepth ?? 5
  // Bundle verified transitive sub-skill bodies and wire a default call() dispatcher so
  // `import run from './impl.mjs'; run(input)` works outside praxis. Callers may still
  // pass their own `call` as the second argument to override dispatch.
  return `// praxis skill ${s.id} v${s.version} - proven composed implementation (function body over \`input\`).
// Bundled verified sub-skills: ${subNames.map((n) => JSON.stringify(n)).join(', ')}.
// Standalone: default call() dispatches into the bundled bodies. Pass a custom call to override.
const __subImpls = ${JSON.stringify(subImpls)}
const __subFns = Object.create(null)
let __depth = 0
const __maxDepth = ${maxDepth}
function __bundledCall(name, inp) {
  if (!Object.prototype.hasOwnProperty.call(__subImpls, name)) throw new Error('unknown sub-skill: ' + name)
  if (__depth >= __maxDepth) throw new Error('max composition depth exceeded')
  if (!__subFns[name]) __subFns[name] = new Function('input', 'call', __subImpls[name])
  __depth++
  try { return __subFns[name](inp, __bundledCall) } finally { __depth-- }
}
export default function run(input, call = __bundledCall) {
  __depth = 0
${s.implementation}
}
`
}

export function buildSkillMd(s: Skill, opts: { deps?: BundledDep[] } = {}): string {
  const stale = s.status !== 'verified'
  const desc = stale
    ? `[STALE - failed re-verify] USE WHEN ${s.provenance.task || s.name}. This export is quarantined and is not a current proof.`
    : `USE WHEN ${s.provenance.task || s.name}. Proven skill from praxis, verified by executed acceptance test.`
  const deps = opts.deps ?? []
  const depSection =
    !stale && deps.length
      ? `\n## Dependencies\n\nVerified sub-skills bundled into [impl.mjs](impl.mjs) for standalone execution:\n\n${deps
          .map((d) => `- \`${d.name}\` (id: ${d.id})`)
          .join('\n')}\n`
      : ''
  const runSection = stale
    ? `## Run it

This skill is quarantined. [impl.mjs](impl.mjs) refuses to execute. Re-derive and re-prove before use.
`
    : `## Run it

Preferred: call the praxis MCP tool \`run_skill\` with \`{"id": "${s.id}", "input": ...}\` - sandboxed, composed sub-skills resolved. Standalone: import [impl.mjs](impl.mjs)${deps.length ? ' (sub-skill implementations are bundled)' : ''}.
`
  const proofSection = stale
    ? `## Proof

This skill is **not** currently proven. A previous acceptance test is retained for diagnosis only:

\`\`\`js
${s.acceptanceTest}
\`\`\`

Re-derive, re-verify, and re-sync before trusting this export.
`
    : `## Proof

Passed in the praxis sandbox:

\`\`\`js
${s.acceptanceTest}
\`\`\`

If it fails for you: praxis MCP tool \`reinforce\` \`{"id":"${s.id}","outcome":"failure"}\` - praxis re-runs the test and quarantines a now-broken skill (next sync marks this file stale).
`
  return `---
name: ${slugify(s.name)}
description: ${yamlQuote(desc)}
praxis:
  id: ${s.id}
  status: ${s.status}
  version: ${s.version}
  hash: ${skillHash(s)}
---

# ${slugify(s.name)}

${s.provenance.task || s.name}

Interface: \`${s.interface}\`
${stale ? '\n**This skill FAILED re-verification. Do not trust it; re-derive and re-prove.**\n' : ''}${depSection}
${runSection}
${proofSection}`
}

interface ManifestEntry {
  dir: string
  hash: string
  status: string
  exportedAt: number
}
interface Manifest {
  version: 1
  skills: Record<string, ManifestEntry>
}

const MANIFEST = '.praxis-manifest.json'

function loadManifest(dir: string): Manifest {
  try {
    const m = JSON.parse(readFileSync(join(dir, MANIFEST), 'utf8'))
    if (m && m.version === 1 && m.skills && typeof m.skills === 'object') return m
  } catch {
    /* missing or corrupt: rebuild below */
  }
  // Rebuild by scanning praxis-* dirs for our metadata block; foreign dirs are never claimed.
  const skills: Record<string, ManifestEntry> = {}
  if (existsSync(dir)) {
    for (const d of readdirSync(dir)) {
      if (!d.startsWith('praxis-')) continue
      try {
        const md = readFileSync(join(dir, d, 'SKILL.md'), 'utf8')
        const id = /^ {2}id: (.+)$/m.exec(md)?.[1]
        const hash = /^ {2}hash: ([0-9a-f]{12})$/m.exec(md)?.[1]
        const status = /^ {2}status: (.+)$/m.exec(md)?.[1]
        if (id && hash) skills[id] = { dir: d, hash, status: status ?? 'verified', exportedAt: 0 }
      } catch {
        /* not ours or unreadable: skip */
      }
    }
  }
  return { version: 1, skills }
}

// Minimal stand-in for a store-deleted skill so its export can still be rewritten as stale.
function tombstoneSkill(id: string, entry: ManifestEntry): Skill {
  return {
    id,
    name: entry.dir.replace(/^praxis-/, ''),
    interface: '(unknown)',
    implementation: '// original implementation no longer in the praxis store',
    acceptanceTest: '// no longer available',
    capabilities: [],
    cost: 'normal',
    provenance: { task: '', model: '', parents: [], createdAt: 0, evidence: '' },
    embedding: [],
    embedderVersion: '',
    utilityScore: 0,
    status: 'quarantined',
    version: 0,
    kind: 'positive',
    tier: 'cold',
    uses: 0,
    successRate: 0,
    pinned: false,
    checkStrength: 0,
  }
}

function resolveExportBundle(
  px: Praxis,
  s: Skill,
): { subImpls: Record<string, string>; deps: BundledDep[] } {
  if (s.status !== 'verified' || parseCalls(s.implementation).length === 0) {
    return { subImpls: {}, deps: [] }
  }
  const comp = resolveComposition(px.store, s.implementation, s.capabilities, px.maxDepth)
  if (!comp.ok) throw new Error(comp.reason ?? 'composition unresolved')
  const deps: BundledDep[] = []
  for (const name of Object.keys(comp.subImpls)) {
    const sub = px.store.findVerifiedByName(name)
    if (!sub) throw new Error(`unknown or unverified sub-skill: ${name}`)
    deps.push({ name, id: sub.id })
  }
  return { subImpls: comp.subImpls, deps }
}

export interface SyncResult {
  exported: number
  updated: number
  staled: number
  pruned: number
  failed: string[]
}

// Idempotent compile of verified hot skills into <dir>/praxis-<slug>/ (SKILL.md + impl.mjs),
// tracked by a manifest. Lifecycle invariant: no exported skill outlives its proof - a skill
// that leaves the verified hot set gets its export marked stale (default) or pruned.
// Files praxis did not write are never touched.
export function syncSkills(px: Praxis, opts: { dir: string; prune?: boolean }): SyncResult {
  const res: SyncResult = { exported: 0, updated: 0, staled: 0, pruned: 0, failed: [] }
  mkdirSync(opts.dir, { recursive: true })
  const manifest = loadManifest(opts.dir)
  const eligible = px.store.listVerifiedHot() // pinned skills are always hot (retier invariant)
  const taken = new Set(Object.values(manifest.skills).map((e) => e.dir))

  const renderSkill = (s: Skill) => {
    const bundle = resolveExportBundle(px, s)
    return {
      md: buildSkillMd(s, { deps: bundle.deps }),
      impl: buildImplMjs(s, { subImpls: bundle.subImpls, maxDepth: px.maxDepth }),
    }
  }

  const writeRendered = (entryDir: string, rendered: { md: string; impl: string }) => {
    const d = join(opts.dir, entryDir)
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 'SKILL.md'), rendered.md)
    writeFileSync(join(d, 'impl.mjs'), rendered.impl)
  }

  const filesMatch = (entryDir: string, rendered: { md: string; impl: string }) => {
    try {
      return (
        readFileSync(join(opts.dir, entryDir, 'SKILL.md'), 'utf8') === rendered.md &&
        readFileSync(join(opts.dir, entryDir, 'impl.mjs'), 'utf8') === rendered.impl
      )
    } catch {
      return false
    }
  }

  for (const s of eligible) {
    const prev = manifest.skills[s.id]
    try {
      const rendered = renderSkill(s)
      if (!prev) {
        let dirName = slugify(s.name)
        if (taken.has(dirName)) dirName = `${dirName}-${s.id.replace(/-/g, '').slice(0, 6)}`
        taken.add(dirName)
        writeRendered(dirName, rendered)
        manifest.skills[s.id] = { dir: dirName, hash: skillHash(s), status: s.status, exportedAt: Date.now() }
        res.exported++
      } else if (prev.hash !== skillHash(s) || prev.status !== s.status || !filesMatch(prev.dir, rendered)) {
        // filesMatch catches bundled sub-skill body changes that do not alter the parent hash
        writeRendered(prev.dir, rendered)
        manifest.skills[s.id] = { ...prev, hash: skillHash(s), status: s.status, exportedAt: Date.now() }
        res.updated++
      }
    } catch (e) {
      res.failed.push(`${s.id}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const eligibleIds = new Set(eligible.map((s) => s.id))
  for (const [id, entry] of Object.entries(manifest.skills)) {
    if (eligibleIds.has(id)) continue
    try {
      if (opts.prune) {
        rmSync(join(opts.dir, entry.dir), { recursive: true, force: true })
        delete manifest.skills[id]
        res.pruned++
      } else if (entry.status !== 'quarantined') {
        const s = px.store.get(id) ?? tombstoneSkill(id, entry)
        // whatever the reason for leaving the export set (quarantined, demoted, deleted),
        // the exported file must stop claiming a live proof
        const stale = { ...s, status: 'quarantined' as const }
        writeRendered(entry.dir, renderSkill(stale))
        manifest.skills[id] = { ...entry, hash: skillHash(stale), status: 'quarantined', exportedAt: Date.now() }
        res.staled++
      }
    } catch (e) {
      res.failed.push(`${id}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  writeFileSync(join(opts.dir, MANIFEST), JSON.stringify(manifest, null, 2))
  return res
}

// praxis sync = ingest flywheel usage first (so demotions/promotions reflect), then export
// files that match the post-ingest truth. Ledger absent -> ingest is a no-op.
export function fullSync(
  px: Praxis,
  opts: { dir: string; prune?: boolean; ledgerPath?: string },
): { ingest: IngestResult; sync: SyncResult } {
  const ledger = opts.ledgerPath ?? process.env.FLYWHEEL_LEDGER ?? join(homedir(), '.claude', 'state', 'ledger.jsonl')
  const ingest = ingestLedger(px, opts.dir, ledger)
  const sync = syncSkills(px, opts)
  return { ingest, sync }
}
