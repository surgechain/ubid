/**
 * A scanner, not a SQL parser.
 *
 * It knows only enough to split a file into statements without being fooled by
 * the four things that make naive splitting wrong in these migrations:
 * string literals, quoted identifiers, nested block comments, and dollar-quoted
 * bodies (every plpgsql function and DO block here contains semicolons).
 * Everything it does not understand it hands back whole, so parse.ts can report
 * it rather than silently dropping it.
 */

const DOLLAR_TAG = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/

export type RawStatement = { text: string; line: number }

/**
 * If `i` opens a quoted region, return the index just past its close.
 * Dollar-quoted bodies are returned verbatim, comments inside them included:
 * they are the function's source, not commentary on it.
 */
function skipQuoted(text: string, i: number): number | null {
  const c = text[i]
  if (c === "'" || c === '"') {
    let j = i + 1
    while (j < text.length) {
      if (text[j] === c) {
        if (text[j + 1] === c) {
          j += 2
          continue
        }
        return j + 1
      }
      j += 1
    }
    return text.length
  }
  if (c === "$") {
    const m = DOLLAR_TAG.exec(text.slice(i))
    if (m) {
      const tag = m[0]
      const end = text.indexOf(tag, i + tag.length)
      return end === -1 ? text.length : end + tag.length
    }
  }
  return null
}

function lineOf(sql: string, offset: number): number {
  let n = 1
  for (let i = 0; i < offset && i < sql.length; i += 1) {
    if (sql[i] === "\n") n += 1
  }
  return n
}

export function splitStatements(sql: string): RawStatement[] {
  const found: { text: string; offset: number }[] = []
  let buf = ""
  let start = -1
  let i = 0

  const flush = () => {
    const text = buf.trim()
    if (text.length > 0) found.push({ text, offset: start })
    buf = ""
    start = -1
  }

  while (i < sql.length) {
    const c = sql[i]

    if (c === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i += 1
      continue
    }

    if (c === "/" && sql[i + 1] === "*") {
      let depth = 1
      i += 2
      while (i < sql.length && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth += 1
          i += 2
          continue
        }
        if (sql[i] === "*" && sql[i + 1] === "/") {
          depth -= 1
          i += 2
          continue
        }
        i += 1
      }
      continue
    }

    // A psql meta-command runs to end of line and is terminated by the newline,
    // not by a semicolon. ops/migrations/2026-09-02-php-offer-price-rules.sql
    // opens with two of them.
    if (c === "\\" && buf.trim().length === 0) {
      const nl = sql.indexOf("\n", i)
      const stop = nl === -1 ? sql.length : nl
      if (start < 0) start = i
      buf += sql.slice(i, stop)
      i = stop
      flush()
      continue
    }

    const quoted = skipQuoted(sql, i)
    if (quoted !== null) {
      if (start < 0) start = i
      buf += sql.slice(i, quoted)
      i = quoted
      continue
    }

    if (c === ";") {
      flush()
      i += 1
      continue
    }

    if (start < 0) {
      if (!/\s/.test(c)) {
        start = i
        buf += c
      }
    } else {
      buf += c
    }
    i += 1
  }
  flush()

  return found.map((s) => ({ text: s.text, line: lineOf(sql, s.offset) }))
}

/** Split on `sep` at paren depth zero, respecting quoted regions. */
export function topLevelSplit(text: string, sep: string): string[] {
  const parts: string[] = []
  let buf = ""
  let depth = 0
  let i = 0
  while (i < text.length) {
    const quoted = skipQuoted(text, i)
    if (quoted !== null) {
      buf += text.slice(i, quoted)
      i = quoted
      continue
    }
    const c = text[i]
    if (c === "(") depth += 1
    if (c === ")") depth -= 1
    if (c === sep && depth === 0) {
      parts.push(buf)
      buf = ""
      i += 1
      continue
    }
    buf += c
    i += 1
  }
  parts.push(buf)
  return parts.map((p) => p.trim()).filter((p) => p.length > 0)
}

/** The contents of the first balanced parenthesised group at or after `from`. */
export function parenBody(text: string, from: number): string | null {
  let i = from
  while (i < text.length && text[i] !== "(") {
    const quoted = skipQuoted(text, i)
    i = quoted !== null ? quoted : i + 1
  }
  if (i >= text.length) return null
  const open = i
  let depth = 0
  while (i < text.length) {
    const quoted = skipQuoted(text, i)
    if (quoted !== null) {
      i = quoted
      continue
    }
    if (text[i] === "(") depth += 1
    if (text[i] === ")") {
      depth -= 1
      if (depth === 0) return text.slice(open + 1, i)
    }
    i += 1
  }
  return null
}

/** Remove every parenthesised group, so a column's modifiers can be read
 *  without a CHECK body's `NOT NULL` leaking into the answer. */
export function stripParens(text: string): string {
  let out = ""
  let depth = 0
  let i = 0
  while (i < text.length) {
    const quoted = skipQuoted(text, i)
    if (quoted !== null) {
      if (depth === 0) out += text.slice(i, quoted)
      i = quoted
      continue
    }
    const c = text[i]
    if (c === "(") depth += 1
    else if (c === ")") depth -= 1
    else if (depth === 0) out += c
    i += 1
  }
  return out
}

export const collapse = (text: string): string => text.replace(/\s+/g, " ").trim()

/** `public."Foo"` -> `foo`. Postgres folds unquoted identifiers to lower case. */
export function bareName(raw: string): string {
  const last = raw.split(".").pop() ?? raw
  const unquoted = last.startsWith('"') && last.endsWith('"')
  return unquoted ? last.slice(1, -1) : last.toLowerCase()
}
