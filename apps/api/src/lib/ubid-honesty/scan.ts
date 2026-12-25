/**
 * Walking the declared surfaces and turning hits into findings.
 *
 * Two failure modes are treated as COULD_NOT_CHECK rather than silence:
 * a declared surface that resolves to no file (renamed or deleted — the gate
 * would otherwise just stop guarding it), and a file that cannot be read.
 */

import fs from "fs"
import path from "path"

import { acknowledgementFor } from "./acknowledged"
import { countedLines, findingFrom, scanFile, type RawHit } from "./rules"
import {
  EXCLUDED_PATH_SEGMENTS,
  SCANNED_EXTENSIONS,
  SURFACES,
} from "./surfaces"
import type { Finding, SurfaceCoverage } from "./types"

const included = (relative: string): boolean =>
  SCANNED_EXTENSIONS.some((ext) => relative.endsWith(ext)) &&
  !EXCLUDED_PATH_SEGMENTS.some((seg) => relative.includes(seg))

export function filesUnder(root: string, dir: string): string[] {
  const absolute = path.join(root, dir)
  if (!fs.existsSync(absolute)) return []
  const out: string[] = []
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) {
        const relative = path.relative(root, full).split(path.sep).join("/")
        if (included(relative)) out.push(relative)
      }
    }
  }
  walk(absolute)
  return out.sort()
}

export type StaticResult = {
  findings: Finding[]
  coverage: SurfaceCoverage[]
  emptySurfaces: string[]
  /** Every digest the scan produced, so stale acknowledgements can be named. */
  seenDigests: Set<string>
}

export function runStaticPass(repoRoot: string): StaticResult {
  const findings: Finding[] = []
  const coverage: SurfaceCoverage[] = []
  const emptySurfaces: string[] = []
  const seenDigests = new Set<string>()

  for (const surface of SURFACES) {
    const files = filesUnder(repoRoot, surface.dir)
    if (files.length === 0) {
      emptySurfaces.push(surface.dir)
      findings.push({
        pass: "STATIC",
        rule: "SURFACE_EMPTY",
        status: "COULD_NOT_CHECK",
        where: surface.dir,
        detail:
          `declared surface resolved to no scannable file — nothing here was examined. ` +
          `It shows: ${surface.shows}.`,
        digest: "",
        why: null,
        remedy:
          "The directory was renamed, moved or emptied. Point SURFACES in " +
          "apps/api/src/lib/ubid-honesty/surfaces.ts at where the code lives now, " +
          "or remove the entry if the surface is genuinely gone.",
      })
      continue
    }

    let lines = 0
    for (const file of files) {
      let source: string
      try {
        source = fs.readFileSync(path.join(repoRoot, file), "utf8")
      } catch (error) {
        findings.push({
          pass: "STATIC",
          rule: "SURFACE_UNREADABLE",
          status: "COULD_NOT_CHECK",
          where: file,
          detail: `could not be read: ${
            error instanceof Error ? error.message : String(error)
          }`,
          digest: "",
          why: null,
          remedy: "Fix the permissions or the link, then re-run. It was NOT examined.",
        })
        continue
      }
      lines += countedLines(source)
      for (const hit of scanFile(file, source) as RawHit[]) {
        seenDigests.add(hit.digest)
        findings.push(findingFrom(hit, acknowledgementFor(hit.digest)?.why ?? null))
      }
    }
    coverage.push({ surface: surface.dir, files: files.length, lines })
  }

  return { findings, coverage, emptySurfaces, seenDigests }
}
