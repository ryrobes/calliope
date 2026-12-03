import type {
  DataPayload,
  DesktopBlockRef,
  DesktopParamSubscription,
  DesktopParamValue,
  DesktopWindowState,
  JsonbProjectionColumn,
  ParamTarget,
} from "./types"
import type { QueryResultColumn, SchemaSnapshot, SchemaTable } from "@/lib/db/types"
import { buildJsonbProjection, isSynthQuery, splitStatements } from "@/lib/sql/then-rewrite"
import { parseAsOfComment, withAsOf } from "@/lib/rvbbit/time-travel"

/**
 * The reactive SQL engine — every data window declares a block name and an
 * optional source SQL. Other windows can reference upstream results by name:
 *
 *   SELECT count(*) FROM {sightings_by_state} WHERE state = param.filter_state.code
 *
 * `{name}` is rewritten as an *inline aliased subquery* that splices in the
 * upstream window's compiled SQL — so filtering the upstream window
 * automatically cascades into every downstream reference. Curly braces are
 * chosen because they cannot appear in unquoted Postgres identifiers, so the
 * substitution is unambiguous and clearly marks "this is a frontend-only
 * reference, not a real SQL name".
 *
 * `param.<block>.<field>` is rewritten as a SQL literal taken from the
 * active param map. Param *subscriptions* (declarative, not inline) wrap the
 * SQL in `SELECT * FROM (...) WHERE <field> = <value>` so a single
 * subscription drives a cascading filter without editing the SQL.
 */

interface RuntimeBlockInput {
  windowId: string
  title: string
  blockName: string
  sourceSql: string
  version: number
  subscriptions: DesktopParamSubscription[]
  /** Run-inferred jsonb shape for synth/flow blocks (see DataPayload). */
  jsonbProjection?: JsonbProjectionColumn[]
}

export interface DesktopCompiledBlock {
  windowId: string
  title: string
  blockName: string
  sourceSql: string
  version: number
  compiledSql: string
  /** For synth/flow blocks: a typed projection over compiledSql that exposes the
   * expanded jsonb columns as real columns. Used when this block is *referenced*
   * by another (block.<name>) so downstream SQL sees real columns. Undefined for
   * ordinary blocks (references then inline compiledSql directly). */
  projectionSql?: string
  refs: DesktopBlockRef[]
  paramRefs: string[]
  subscriptions: DesktopParamSubscription[]
  missingRefs: string[]
  missingParams: string[]
  downstreamWindowIds: string[]
  upstreamWindowIds: string[]
}

export interface DesktopRuntimeGraph {
  blocks: Map<string, DesktopCompiledBlock>
  params: DesktopParamValue[]
}

const BLOCK_REF_RE = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g
const PARAM_REF_RE = /\bparam\.([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\b/g

export function slugifyBlockName(value: string, fallback = "block"): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/["'`]/g, "")
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
  const safe = slug && /^[a-z_]/.test(slug) ? slug : `${fallback}_${slug || "sql"}`
  return safe.slice(0, 42)
}

export function uniqueBlockName(base: string, windows: DesktopWindowState[], excludeWindowId?: string): string {
  const root = slugifyBlockName(base)
  const used = new Set(
    windows
      .filter((w) => w.kind === "data" && w.id !== excludeWindowId)
      .map((w) => ((w.payload as DataPayload | undefined)?.reactive?.blockName ?? "").toLowerCase())
      .filter(Boolean),
  )
  if (!used.has(root)) return root
  // Block names are identifiers ({name} in SQL). Collisions use _2, not -2.
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${root}_${i}`
    if (!used.has(candidate)) return candidate
  }
  return `${root}_${Date.now()}`
}

export function sourceSqlForPayload(payload: DataPayload): string {
  return payload.reactive?.sourceSql ?? payload.sql
}

export function paramKey(blockName: string, field: string): string {
  return `${blockName}.${field}`.toLowerCase()
}

export function shortParamValue(value: unknown): string {
  if (value === null || value === undefined) return "null"
  if (Array.isArray(value)) {
    const preview = value.slice(0, 3).map(shortParamValue).join(", ")
    const suffix = value.length > 3 ? ` +${value.length - 3}` : ""
    return `(${preview}${suffix})`
  }
  const text = typeof value === "object" ? JSON.stringify(value) : String(value)
  return text.length > 42 ? `${text.slice(0, 39)}...` : text
}

// Postgres reserved keywords (fully-reserved + the type/function-name-reserved set
// that still can't be a BARE column reference). These match the simple-identifier
// shape, so without an explicit check `quoteSqlIdent` would leave `select`, `order`,
// `user`, … unquoted and emit `WHERE select = …` (a syntax error). A lowercased
// identifier that IS a column always references the same column when double-quoted,
// so force-quoting these is always safe.
const RESERVED_SQL_WORDS = new Set([
  "all", "analyse", "analyze", "and", "any", "array", "as", "asc", "asymmetric", "authorization",
  "binary", "both", "case", "cast", "check", "collate", "collation", "column", "concurrently",
  "constraint", "create", "cross", "current_catalog", "current_date", "current_role",
  "current_schema", "current_time", "current_timestamp", "current_user", "default", "deferrable",
  "desc", "distinct", "do", "else", "end", "except", "false", "fetch", "for", "foreign", "freeze",
  "from", "full", "grant", "group", "having", "ilike", "in", "initially", "inner", "intersect",
  "into", "is", "isnull", "join", "lateral", "leading", "left", "like", "limit", "localtime",
  "localtimestamp", "natural", "not", "notnull", "null", "offset", "on", "only", "or", "order",
  "outer", "overlaps", "placing", "primary", "references", "returning", "right", "select",
  "session_user", "similar", "some", "symmetric", "table", "tablesample", "then", "to", "trailing",
  "true", "union", "unique", "user", "using", "variadic", "verbose", "when", "where", "window", "with",
])

export function quoteSqlIdent(name: string): string {
  return /^[a-z_][a-z0-9_]*$/.test(name) && !RESERVED_SQL_WORDS.has(name.toLowerCase())
    ? name
    : `"${name.replace(/"/g, '""')}"`
}

/**
 * Strip a trailing `LIMIT n [OFFSET m]` (or the OFFSET-first variant)
 * from the *outermost* SELECT. Conservative: only matches when the
 * tail looks like a single bare LIMIT/OFFSET clause; subqueries and
 * window functions that mention LIMIT in expressions are unaffected
 * because masked string/comment content is ignored and the regex is
 * anchored at end-of-statement.
 */
export function stripTrailingLimitOffset(sql: string): string {
  const stripped = stripTrailingSqlTerminator(sql)
  const masked = maskSql(stripped)
  // Match LIMIT/OFFSET at the very end (after optional trailing whitespace).
  // Variants we accept:
  //   LIMIT 200
  //   LIMIT ALL
  //   LIMIT 200 OFFSET 10
  //   OFFSET 10
  //   OFFSET 10 LIMIT 200
  // Anchor on the LIMIT/OFFSET keyword itself (NOT a leading `\s+`): a leading
  // `\s+` would greedily consume a preceding string literal that maskSql blanked
  // to spaces (e.g. `WHERE x='Class A' LIMIT 200`) and truncate it. The keyword
  // matched against `masked` is guaranteed real (a literal `LIMIT` is blanked).
  const RE = /(?:LIMIT\s+(?:\d+|ALL)(?:\s+OFFSET\s+\d+)?|OFFSET\s+\d+(?:\s+LIMIT\s+(?:\d+|ALL))?)\s*$/i
  const m = masked.match(RE)
  if (!m || m.index === undefined || m.index === 0) return stripped
  // The keyword must be whitespace-delimited in the SOURCE (also guards against a
  // mid-token match like `fooLIMIT`).
  if (!/\s/.test(stripped[m.index - 1]!)) return stripped
  return stripped.slice(0, m.index).trimEnd()
}

export function stripTrailingSqlTerminator(sql: string): string {
  // Walk the string so we don't trim a ; that lives inside a string/comment, and
  // so a block ending in `SELECT 1; -- note` (a real terminator followed by a
  // trailing comment) still strips to a bare `SELECT 1` we can safely wrap. We
  // track the last top-level `;` and whether any real content follows it; only
  // strip when nothing but whitespace/comments trails — never collapse a genuine
  // two-statement block (`SELECT 1; SELECT 2`).
  let quote: "'" | "\"" | null = null
  let lineComment = false
  let blockComment = false
  let lastSemi = -1
  let contentAfterSemi = false
  for (let i = 0; i < sql.length; i += 1) {
    const c = sql[i]
    const n = sql[i + 1]
    if (lineComment) { if (c === "\n") lineComment = false; continue }
    if (blockComment) { if (c === "*" && n === "/") { blockComment = false; i += 1 } ; continue }
    if (quote) {
      if (c === quote) { if (n === quote) i += 1; else quote = null }
      contentAfterSemi = true
      continue
    }
    if (c === "-" && n === "-") { lineComment = true; i += 1; continue }
    if (c === "/" && n === "*") { blockComment = true; i += 1; continue }
    if (c === "'" || c === "\"") { quote = c; contentAfterSemi = true; continue }
    if (c === ";") { lastSemi = i; contentAfterSemi = false; continue }
    if (!/\s/.test(c)) contentAfterSemi = true
  }
  if (lastSemi >= 0 && !contentAfterSemi) return sql.slice(0, lastSemi).trimEnd()
  return sql.trim()
}

export function buildDesktopRuntimeGraph(
  windows: DesktopWindowState[],
  params: DesktopParamValue[],
  /** When provided, params flagged `broadcast` auto-apply to EVERY block that
   *  safely references their source table (Tier-2). Without it, only the source +
   *  explicit subscribers are filtered (the original behavior). */
  schema?: SchemaSnapshot | null,
): DesktopRuntimeGraph {
  const blocks = dataWindowsToRuntimeInputs(windows)
  const byId = new Map(blocks.map((b) => [b.windowId, b]))
  const byName = new Map(blocks.map((b) => [b.blockName.toLowerCase(), b]))
  const paramMap = new Map(params.map((p) => [p.key.toLowerCase(), p]))
  const compiled = new Map<string, DesktopCompiledBlock>()

  function compile(windowId: string, stack: string[] = []): DesktopCompiledBlock {
    const cached = compiled.get(windowId)
    if (cached) return cached
    const block = byId.get(windowId)
    if (!block) throw new Error(`Unknown block ${windowId}`)

    const source = stripTrailingSqlTerminator(block.sourceSql)
    const masked = maskSql(source)
    const refs: DesktopBlockRef[] = []
    const missingRefs: string[] = []
    const missingParams: string[] = []
    const paramRefs: string[] = []
    // Path 1 time-travel inheritance: as_of values lifted from referenced
    // upstreams (their leading comment is lost once they become a subquery).
    const inheritedAsOfs: string[] = []

    // {X} → inline aliased subquery `(compiled-upstream-sql) AS x`. The
    // upstream window's compiled output already has its own param subs
    // and {X} refs resolved, so cascading filters propagate naturally.
    // We also strip any trailing LIMIT/OFFSET from the upstream so a
    // downstream aggregate sees the *whole* filtered relation, not just
    // the table-preview slice. If the downstream needs a row cap it can
    // add its own LIMIT to the outer query.
    let rewritten = replaceMasked(source, masked, BLOCK_REF_RE, (m) => {
      const refName = m[1].toLowerCase()
      const upstream = byName.get(refName)
      if (!upstream || upstream.windowId === block.windowId || stack.includes(upstream.windowId)) {
        missingRefs.push(refName)
        return m[0]
      }
      const upstreamCompiled = compile(upstream.windowId, [...stack, block.windowId])
      if (upstreamCompiled.missingRefs.length > 0) {
        // The upstream couldn't fully resolve (a dangling ref, or a cycle that was
        // broken one level deeper). Inlining its body would ship a literal `{ref}`
        // to Postgres while THIS block still reported healthy — propagate the
        // missing-ness so both ends surface as broken, and leave the ref unresolved.
        missingRefs.push(refName, ...upstreamCompiled.missingRefs)
        return m[0]
      }
      refs.push({ windowId: upstream.windowId, blockName: upstream.blockName, title: upstream.title })
      // Synth/flow blocks expose a single jsonb column; inline their *projection*
      // (real, typed columns) so this block can reference fields like season/n.
      // Collect the upstream's as_of from its compiledSql (which always carries
      // the leading comment), then strip any leading as_of from the body we
      // actually inline (a subquery can't carry a leading comment). The lifted
      // as_of is re-applied to THIS block's leading comment below.
      const upAsOf = parseAsOfComment(upstreamCompiled.compiledSql).asOf
      if (upAsOf) inheritedAsOfs.push(upAsOf)
      const upstreamSql = upstreamCompiled.projectionSql ?? upstreamCompiled.compiledSql
      let inner = stripTrailingLimitOffset(
        stripTrailingSqlTerminator(parseAsOfComment(upstreamSql).body),
      )
      // A multi-statement upstream (an app block's compiled bundle, a scratch
      // transcript) can't live inside `( … ) AS x` — truncate to the first
      // statement (an app's primary query, by construction). Mask first so a
      // `;` inside strings/comments doesn't split early.
      const semi = maskSql(inner).indexOf(";")
      if (semi >= 0) inner = stripTrailingLimitOffset(inner.slice(0, semi).trimEnd())
      const stampedInner = `${blockVersionStamp(upstreamCompiled)}\n${inner}`
      return `(\n${indentSql(stampedInner)}\n) AS ${quoteSqlIdent(slugifyBlockName(upstream.blockName))}`
    })

    rewritten = replaceMasked(rewritten, maskSql(rewritten), PARAM_REF_RE, (m) => {
      const key = `${m[1]}.${m[2]}`.toLowerCase()
      paramRefs.push(key)
      const p = paramMap.get(key)
      if (!p) { missingParams.push(key); return "NULL" }
      return quoteSqlLiteral(p.value)
    })

    // A synth block exposes jsonb-derived columns (season, n) that don't exist in
    // its raw SQL, so a param-subscription filter (`WHERE <field> = …` wrapped around
    // the raw SQL) would reference a column Postgres can't see and error. So synth
    // blocks run unfiltered here; a downstream block that references this one filters
    // the *projection* (real columns) instead.
    const isJsonbBlock = !!(block.jsonbProjection && block.jsonbProjection.length > 0)

    // Implicit self-subscriptions: a param whose sourceBlockName matches *this*
    // block filters the block by (field=value). The intuition is "click on a
    // cell → the window itself narrows to that value"; the narrowed result then
    // cascades into anything that references the block via {X}.
    // EXCEPT "pick" params (cascade === false): they are published to the shelf
    // for explicit binding but must NOT self-filter their source.
    const selfSubs: DesktopParamSubscription[] = isJsonbBlock
      ? []
      : params
          .filter(
            (p) =>
              p.sourceBlockName.toLowerCase() === block.blockName.toLowerCase() &&
              p.cascade !== false,
          )
          .map((p) => ({ key: p.key, targetField: p.field }))

    const sub = applyParamSubscriptions(
      rewritten,
      isJsonbBlock ? [] : mergeSubscriptions(block.subscriptions, selfSubs),
      paramMap,
    )
    rewritten = sub.sql
    missingParams.push(...sub.missingParams)

    // Path 1: this block's OWN leading as_of wins; otherwise inherit a referenced
    // upstream's. Re-apply the effective as_of as THIS block's leading comment so
    // the extension (which honors only a leading comment) sees it even though the
    // upstream is now a subquery. One as_of per block — mixed upstream as_ofs take
    // the first (true per-table as_of would need a real SQL clause).
    const ownAsOf = parseAsOfComment(rewritten).asOf
    const effectiveAsOf = ownAsOf ?? inheritedAsOfs.find(Boolean) ?? null
    let cleanBody = parseAsOfComment(rewritten).body

    // Tier-2 broadcast: params flagged `broadcast` filter EVERY OTHER block that
    // reads their source table. Applied here (post-compile) via the SAME proven
    // cross-filter injector, so it lands PER-STATEMENT (every relevant statement of a
    // multi-statement target, not just the first) and handles schema-qualified base
    // tables. The source block is excluded (it self-filters above). jsonb/synth blocks
    // are skipped (their projected columns aren't in the raw SQL).
    if (!isJsonbBlock && schema) {
      const bcfs = broadcastCrossFilters(block.blockName, params)
      if (bcfs.length > 0) cleanBody = injectStatementFilters(cleanBody, bcfs, schema)
    }

    const dedupedRefs = dedupeRefs(refs)
    // A synth block (single jsonb column) carries a typed projection so that
    // *references* to it inline real columns. Its own compiledSql stays raw — the
    // window expands the jsonb client-side when it runs itself. The isSynthQuery
    // re-check guards against a stale jsonbProjection lingering after the source was
    // edited to a non-synth query (projecting a non-synth shape would mis-alias).
    const projectionSql =
      isJsonbBlock && block.jsonbProjection && isSynthQuery(cleanBody)
        ? buildJsonbProjection(stripTrailingSqlTerminator(cleanBody), block.jsonbProjection)
        : undefined
    const next: DesktopCompiledBlock = {
      windowId: block.windowId,
      title: block.title,
      blockName: block.blockName,
      sourceSql: block.sourceSql,
      version: block.version,
      compiledSql: withAsOf(cleanBody, effectiveAsOf),
      projectionSql,
      refs: dedupedRefs,
      paramRefs: [...new Set(paramRefs)],
      subscriptions: block.subscriptions,
      missingRefs: [...new Set(missingRefs)],
      missingParams: [...new Set(missingParams)],
      downstreamWindowIds: [],
      upstreamWindowIds: dedupedRefs.map((r) => r.windowId),
    }
    compiled.set(windowId, next)
    return next
  }

  for (const b of blocks) compile(b.windowId)
  for (const b of compiled.values()) {
    for (const u of b.upstreamWindowIds) {
      const upstream = compiled.get(u)
      if (!upstream) continue
      upstream.downstreamWindowIds.push(b.windowId)
    }
  }
  for (const b of compiled.values()) b.downstreamWindowIds = [...new Set(b.downstreamWindowIds)]

  return { blocks: compiled, params }
}

function dataWindowsToRuntimeInputs(windows: DesktopWindowState[]): RuntimeBlockInput[] {
  return windows.flatMap((w) => {
    if (w.kind !== "data") return []
    const payload = w.payload as DataPayload | undefined
    if (!payload) return []
    const fallback = slugifyBlockName(payload.title || w.title || w.id)
    const blockName = payload.reactive?.blockName || fallback
    const inputs: RuntimeBlockInput[] = [{
      windowId: w.id,
      title: payload.title || w.title,
      blockName,
      sourceSql: sourceSqlForPayload(payload),
      version: payload.reactive?.version ?? 1,
      subscriptions: payload.reactive?.paramSubscriptions ?? [],
      jsonbProjection: payload.jsonbProjection,
    }]
    // An app block's canonical SQL is a multi-statement bundle, which can't be
    // parenthesized into a FROM item — so each named query ALSO registers as
    // its own referenceable relation: {<block>_<query_id>}. Bare {<block>}
    // still resolves (the inliner truncates a bundle to its primary statement).
    const hb = payload.htmlBlock as { queries?: { id?: unknown; sql?: unknown; title?: unknown }[] } | null | undefined
    for (const q of hb?.queries ?? []) {
      const id = typeof q.id === "string" ? q.id : ""
      const sql = typeof q.sql === "string" ? q.sql : ""
      if (!id || !sql.trim()) continue
      inputs.push({
        windowId: `${w.id}::q:${id}`,
        title: `${payload.title || w.title} · ${typeof q.title === "string" && q.title ? q.title : id}`,
        blockName: `${blockName}_${id}`,
        sourceSql: sql,
        version: payload.reactive?.version ?? 1,
        subscriptions: [],
        jsonbProjection: undefined,
      })
    }
    return inputs
  })
}

function blockVersionStamp(block: DesktopCompiledBlock): string {
  const safeBlockName = block.blockName.replace(/\*\//g, "* /")
  return `/* rvbbit:block=${safeBlockName}; version=${block.version} */`
}

function indentSql(sql: string) {
  return stripTrailingSqlTerminator(sql).split("\n").map((l) => `  ${l}`).join("\n")
}

function mergeSubscriptions(
  explicit: DesktopParamSubscription[],
  implicit: DesktopParamSubscription[],
): DesktopParamSubscription[] {
  // Explicit (user-dragged) subs win over implicit (self) subs on key clash.
  const byKey = new Map<string, DesktopParamSubscription>()
  for (const s of implicit) byKey.set(s.key.toLowerCase(), s)
  for (const s of explicit) byKey.set(s.key.toLowerCase(), s)
  return Array.from(byKey.values())
}

function applyParamSubscriptions(
  sql: string,
  subs: DesktopParamSubscription[],
  paramMap: Map<string, DesktopParamValue>,
): { sql: string; missingParams: string[] } {
  if (subs.length === 0) return { sql: `${stripTrailingSqlTerminator(sql)};`, missingParams: [] }
  const missing: string[] = []
  let rewritten = stripTrailingSqlTerminator(sql)

  // Partition: surgical (FROM-item-targeted) predicates vs the rest, which wrap
  // the whole result. A surgical predicate that can't be placed (no single
  // FROM-item in the compiled SQL) falls back to wrap.
  const fromItemPreds: string[] = []
  const wrapPreds: string[] = []
  for (const s of subs) {
    const p = paramMap.get(s.key.toLowerCase())
    if (!p) { missing.push(s.key); continue }
    const pred = predicateForParam(s.targetField, p.value, p.operator)
    if (s.target && s.target.kind !== "query") fromItemPreds.push(pred)
    else wrapPreds.push(pred)
  }

  // Param injection (surgical FROM-item rewrite OR whole-result wrap) is only
  // provably valid for a SINGLE SELECT/WITH statement. Bail out and emit the
  // unfiltered SQL — rather than something Postgres can't parse — when the block
  // is multi-statement (`SELECT …; SELECT …` → wrap around a `;` = syntax error)
  // or is DML (`DELETE FROM (SELECT …)` from the surgical path). The verb test
  // runs on the MASKED text so a leading `-- comment` / `/* */` before a real
  // SELECT no longer silently skips filtering (it did when tested on raw text).
  const maskedRewritten = maskSql(rewritten)
  const isSelect = /^\s*(SELECT|WITH)\b/i.test(maskedRewritten)
  const isSingleStatement = splitStatements(rewritten).filter((s) => s.trim().length > 0).length <= 1
  if (!isSelect || !isSingleStatement) {
    return { sql: `${rewritten};`, missingParams: missing }
  }

  // Surgical: wrap the single FROM-item in a filtered subquery — `FROM x` →
  // `FROM (SELECT * FROM x WHERE <preds>) a`. Postgres flattens it and pushes
  // the predicate to the base scan (before any aggregation). `x` is whatever the
  // FROM-item is *now* (a base table, or a {ref} already inlined to a subquery),
  // so a chart over `FROM {core}` filters on a column of `core`.
  if (fromItemPreds.length > 0) {
    const item = singleFromItem(rewritten)
    const relText = item?.type === "table" ? item.relation : item?.type === "subquery" ? item.itemText : null
    if (item && relText) {
      const inner = `(SELECT * FROM ${relText} WHERE ${fromItemPreds.join(" AND ")}) ${item.alias}`
      rewritten = rewritten.slice(0, item.start) + inner + rewritten.slice(item.end)
    } else {
      wrapPreds.push(...fromItemPreds) // couldn't place surgically → wrap instead
    }
  }

  if (wrapPreds.length === 0) return { sql: `${rewritten};`, missingParams: missing }
  return {
    sql: [
      "SELECT *",
      "FROM (",
      indentSql(rewritten),
      ") __desktop_param_source",
      `WHERE ${wrapPreds.join("\n  AND ")};`,
    ].join("\n"),
    missingParams: missing,
  }
}

function quoteSqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return "NULL"
  if (Array.isArray(value)) return `(${value.map(quoteSqlLiteral).join(", ") || "NULL"})`
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL"
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE"
  // Objects (e.g. a clicked jsonb/composite cell) must not stringify to the
  // literal "[object Object]" — serialize to a jsonb literal instead.
  if (typeof value === "object") return `'${JSON.stringify(value).replace(/'/g, "''")}'::jsonb`
  return `'${String(value).replace(/'/g, "''")}'`
}

export function predicateForParam(field: string, value: unknown, operator?: string): string {
  const q = quoteSqlIdent(field)
  // A non-finite number (NaN/Infinity) is not a meaningful filter value and would
  // cast-error against a numeric column — drop the predicate rather than filter.
  if (typeof value === "number" && !Number.isFinite(value)) return "TRUE"
  // Range/threshold comparison (datepicker / slider). `col >= v` matches whole
  // timestamps correctly (no exact-midnight problem of `col = date`).
  if (operator === "gte" || operator === "lte") {
    if (value === null || value === undefined) return "TRUE"
    return `${q} ${operator === "gte" ? ">=" : "<="} ${quoteSqlLiteral(value)}`
  }
  if (operator !== "in" && !Array.isArray(value)) {
    // `col = NULL` is never true — filtering a NULL cell must mean IS NULL.
    if (value === null || value === undefined) return `${q} IS NULL`
    return `${q} = ${quoteSqlLiteral(value)}`
  }
  const vals = Array.isArray(value) ? value : [value]
  const nonNull = vals.filter((v) => v !== null && v !== undefined)
  const hasNull = nonNull.length !== vals.length
  const clauses: string[] = []
  if (nonNull.length > 0) clauses.push(`${q} IN (${nonNull.map(quoteSqlLiteral).join(", ")})`)
  if (hasNull) clauses.push(`${q} IS NULL`)
  if (clauses.length === 0) return "FALSE"
  return clauses.length === 1 ? clauses[0] : `(${clauses.join(" OR ")})`
}

function dedupeRefs(refs: DesktopBlockRef[]): DesktopBlockRef[] {
  const seen = new Set<string>()
  const out: DesktopBlockRef[] = []
  for (const r of refs) {
    if (seen.has(r.windowId)) continue
    seen.add(r.windowId)
    out.push(r)
  }
  return out
}

/**
 * If `sql[i]` opens a Postgres dollar-quoted string (`$$` or `$tag$`), return
 * the tag (`""` for `$$`); otherwise null. A tag is an unquoted identifier, so
 * positional params like `$1` are correctly rejected.
 */
function dollarQuoteTag(sql: string, i: number): string | null {
  let j = i + 1
  if (sql[j] === "$") return "" // $$
  if (!/[A-Za-z_]/.test(sql[j] ?? "")) return null // $1, bare $, etc.
  j += 1
  while (j < sql.length && /[A-Za-z0-9_]/.test(sql[j]!)) j += 1
  return sql[j] === "$" ? sql.slice(i + 1, j) : null
}

function maskSql(sql: string): string {
  // Replace string/comment content with spaces so regex matches don't fire
  // inside literals. Preserves indices 1:1 with the source.
  const chars = [...sql]
  let quote: "'" | "\"" | null = null
  let lineComment = false
  let blockComment = false
  let dollarTag: string | null = null // open dollar-quote body (e.g. "" for $$)
  for (let i = 0; i < chars.length; i += 1) {
    const c = chars[i]
    const n = chars[i + 1]
    if (lineComment) { chars[i] = " "; if (c === "\n") lineComment = false; continue }
    if (blockComment) {
      chars[i] = " "
      if (c === "*" && n === "/") { chars[i + 1] = " "; blockComment = false; i += 1 }
      continue
    }
    if (dollarTag !== null) {
      const close = `$${dollarTag}$`
      if (c === "$" && sql.startsWith(close, i)) {
        for (let j = 0; j < close.length; j += 1) chars[i + j] = " "
        i += close.length - 1
        dollarTag = null
      } else chars[i] = " "
      continue
    }
    if (quote) {
      chars[i] = " "
      if (c === quote) {
        if (n === quote) { chars[i + 1] = " "; i += 1 } else quote = null
      }
      continue
    }
    if (c === "-" && n === "-") { chars[i] = " "; chars[i + 1] = " "; lineComment = true; i += 1; continue }
    if (c === "/" && n === "*") { chars[i] = " "; chars[i + 1] = " "; blockComment = true; i += 1; continue }
    if (c === "'" || c === "\"") { chars[i] = " "; quote = c; continue }
    if (c === "$") {
      const tag = dollarQuoteTag(sql, i)
      if (tag !== null) {
        const len = tag.length + 2
        for (let j = 0; j < len; j += 1) chars[i + j] = " "
        i += len - 1
        dollarTag = tag
      }
    }
  }
  return chars.join("")
}

function replaceMasked(
  source: string,
  masked: string,
  pattern: RegExp,
  replacer: (m: RegExpExecArray) => string,
): string {
  const out: string[] = []
  let cursor = 0
  // Clone the pattern so this call owns its own `lastIndex`. The replacer may
  // recursively re-enter replaceMasked with the SAME module-level regex object
  // (compile() → {ref} inline → compile()); a shared regex would have its cursor
  // reset by the nested loop and re-emit the outer match, duplicating the inlined
  // body. A per-call clone makes re-entrancy safe.
  const re = new RegExp(pattern.source, pattern.flags)
  let m: RegExpExecArray | null
  while ((m = re.exec(masked)) !== null) {
    out.push(source.slice(cursor, m.index))
    out.push(replacer(m))
    cursor = m.index + m[0].length
  }
  out.push(source.slice(cursor))
  return out.join("")
}

// ── surgical param targeting (push a predicate into a base-table reference) ────

const SQL_IDENT = `(?:"[^"]*"|[A-Za-z_][A-Za-z0-9_$]*)`
const FROM_CLAUSE_KW = "WHERE|GROUP|ORDER|HAVING|LIMIT|OFFSET|WINDOW|UNION|INTERSECT|EXCEPT|FETCH|FOR|RETURNING"
// Keywords that may legitimately TERMINATE a single FROM-item. Excludes the
// set-ops (UNION/INTERSECT/EXCEPT): a top-level set-op means MULTIPLE selects, so
// a FROM-item followed by one is NOT the query's sole relation — we must bail to
// the whole-result wrap (which filters all arms) rather than rewrite only the
// first. (FROM_CLAUSE_KW keeps the set-ops for alias-exclusion lookaheads, where
// excluding them as possible aliases is still correct.)
const FROM_ITEM_END_KW = "WHERE|GROUP|ORDER|HAVING|LIMIT|OFFSET|WINDOW|FETCH|FOR|RETURNING"
const FROM_JOIN_KW = "JOIN|INNER|LEFT|RIGHT|FULL|CROSS|NATURAL|LATERAL|ON|USING"

export interface SqlTableRef {
  relation: string
  alias: string
  start: number
  end: number
}

/**
 * Best-effort: if `sql` is a single-base-table SELECT (no CTE, no JOIN, no
 * comma, no subquery in FROM, unquoted identifiers), return that table ref +
 * its source span. Returns null for anything more complex — the caller then
 * falls back to wrapping the whole result. Uses {@link maskSql} so matches
 * never fire inside string/comment literals (quoted identifiers are blanked,
 * so they safely yield null and fall back). Phase 3 swaps this for a real PG
 * AST parser to cover joins/CTEs.
 */
export function singleTableRef(sql: string): SqlTableRef | null {
  const masked = maskSql(sql)
  if (/^\s*WITH\b/i.test(masked)) return null // CTE: ambiguous main FROM
  // top-level FROM (paren depth 0).
  let depth = 0
  let fromEnd = -1
  const scan = /\(|\)|\bFROM\b/gi
  let m: RegExpExecArray | null
  while ((m = scan.exec(masked))) {
    if (m[0] === "(") depth += 1
    else if (m[0] === ")") depth -= 1
    else if (depth === 0) { fromEnd = m.index + m[0].length; break }
  }
  if (fromEnd < 0) return null
  const sub = masked.slice(fromEnd)
  // `FROM ONLY t` (table-inheritance): `ONLY` would mis-parse as the relation.
  // Rare — bail rather than carry the prefix through the rewrite.
  if (/^\s*ONLY\b/i.test(sub)) return null
  const refRe = new RegExp(
    `^(\\s*)(${SQL_IDENT}(?:\\.${SQL_IDENT})?)` +
      `(?:\\s+(?:AS\\s+)?(?!(?:${FROM_CLAUSE_KW}|${FROM_JOIN_KW}|AS)\\b)(${SQL_IDENT}))?`,
    "i",
  )
  const mm = refRe.exec(sub)
  if (!mm) return null
  // what follows the table ref must be a clause keyword, a closing paren, an
  // optional trailing terminator, or the end — NOT a join / comma / subquery
  // (those are multi-relation → bail). Tolerate a trailing `;` so the raw,
  // un-stripped payload SQL resolves the same as the compiled form.
  const rest = sub.slice(mm[0].length).trimStart().replace(/;\s*$/, "")
  if (rest !== "" && !new RegExp(`^(?:${FROM_ITEM_END_KW})\\b`, "i").test(rest) && !rest.startsWith(")")) {
    return null
  }
  const relation = mm[2] // unquoted region: masked === source here
  const explicitAlias = mm[3]
  // Schema-qualified relation with no explicit alias (`fp_src.orders`): the surgical
  // wrap aliases the subquery by the bare leaf (`… ) orders`), which DROPS the
  // qualified FROM-entry — so a fully-qualified column reference to that path
  // (`fp_src.orders.col`, including `fp_src.orders.*` and qualified GROUP BY/ORDER BY/
  // HAVING/correlated refs) would dangle. If the statement uses that qualified path,
  // bail to the whole-result wrap (inner SQL untouched, always valid). WITHOUT such a
  // reference the bare-leaf alias is safe — bare and `orders.col` refs still resolve —
  // so cross-filter / broadcast / drag-subscriptions work on schema-qualified tables.
  if (!explicitAlias && relation.includes(".")) {
    const escaped = relation.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    if (new RegExp(`\\b${escaped}\\.`, "i").test(masked)) return null
  }
  // A quoted alias (`FROM t "My Alias"`) is blanked by maskSql, so it escapes
  // the alias capture above and would be left dangling after the rewrite. If
  // the source text after the matched ref begins with a quote, bail to wrap.
  if (/^\s*"/.test(sql.slice(fromEnd + mm[0].length))) return null
  const alias = explicitAlias || relation.split(".").pop() || relation
  return { relation, alias, start: fromEnd + mm[1].length, end: fromEnd + mm[0].length }
}

/**
 * Decide where a param should be applied to a block. If the block is a simple
 * single-table SELECT and that table actually has the field (per the loaded
 * schema), target the table (surgical); otherwise target the whole query (wrap).
 */
export function resolveParamTableTarget(
  sql: string,
  field: string,
  schema: SchemaSnapshot | null,
): ParamTarget {
  const ref = singleTableRef(sql)
  if (!ref || !schema) return { kind: "query" }
  const rel = ref.relation.toLowerCase()
  const qualified = rel.includes(".")
  // A bare relation that names tables in more than one schema is ambiguous —
  // we'd guess columns off the wrong same-named table. Require exactly one match.
  const matches = schema.tables.filter((t) => {
    const fq = `${t.schema}.${t.name}`.toLowerCase()
    return fq === rel || (!qualified && t.name.toLowerCase() === rel)
  })
  if (matches.length !== 1) return { kind: "query" }
  const table = matches[0]
  if (!table.columns.some((c) => c.name.toLowerCase() === field.toLowerCase())) {
    return { kind: "query" }
  }
  return { kind: "table", relation: ref.relation, alias: ref.alias }
}

// ── single FROM-item (generalizes singleTableRef) ──────────────────────────────
// A block's FROM can be a base table, a {ref} (block reference), or — after the
// compiler inlines a {ref} — a parenthesized subquery with an alias. Surgical
// targeting wraps whichever it is: `FROM x` → `FROM (SELECT * FROM x WHERE …) a`.

export type SqlFromItem =
  | { type: "table"; relation: string; alias: string; start: number; end: number }
  | { type: "ref"; refName: string; alias: string; start: number; end: number }
  | { type: "subquery"; itemText: string; alias: string; start: number; end: number }

const REF_HEAD_RE = /^(\s*)\{([A-Za-z_][A-Za-z0-9_]*)\}/
// optional `AS`/bare alias, excluding clause/join keywords; read from SOURCE
// (maskSql blanks a quoted alias, so the masked text can't carry it).
const FROM_ITEM_ALIAS_RE = new RegExp(
  `^\\s*(?:AS\\s+)?(?!(?:${FROM_CLAUSE_KW}|${FROM_JOIN_KW}|AS)\\b)(${SQL_IDENT})`,
  "i",
)

/** Find the top-level `FROM` (paren depth 0); returns the index just past it. */
function topLevelFromEnd(masked: string): number {
  if (/^\s*WITH\b/i.test(masked)) return -1 // CTE: ambiguous main FROM
  let depth = 0
  const scan = /\(|\)|\bFROM\b/gi
  let m: RegExpExecArray | null
  while ((m = scan.exec(masked))) {
    if (m[0] === "(") depth += 1
    else if (m[0] === ")") depth -= 1
    else if (depth === 0) return m.index + m[0].length
  }
  return -1
}

/** What follows a FROM-item must be a clause keyword / closing paren / terminator
 *  / end — anything else (JOIN, comma, …) means multiple relations → bail. */
function fromItemTailOk(maskedTail: string): boolean {
  const rest = maskedTail.trimStart().replace(/;\s*$/, "")
  return rest === "" || new RegExp(`^(?:${FROM_ITEM_END_KW})\\b`, "i").test(rest) || rest.startsWith(")")
}

export function singleFromItem(sql: string): SqlFromItem | null {
  const masked = maskSql(sql)
  const fromEnd = topLevelFromEnd(masked)
  if (fromEnd < 0) return null
  const sub = masked.slice(fromEnd)
  const lead = (/^\s*/.exec(sub)?.[0].length) ?? 0
  const head = sub[lead]

  // Leading subquery: `( … ) [AS] alias`
  if (head === "(") {
    let depth = 0
    let close = -1
    for (let i = fromEnd + lead; i < masked.length; i += 1) {
      if (masked[i] === "(") depth += 1
      else if (masked[i] === ")") { depth -= 1; if (depth === 0) { close = i; break } }
    }
    if (close < 0) return null
    const aliasM = FROM_ITEM_ALIAS_RE.exec(sql.slice(close + 1))
    if (!aliasM) return null // a subquery in FROM must be aliased
    const start = fromEnd + lead
    const end = close + 1 + aliasM[0].length
    if (!fromItemTailOk(masked.slice(end))) return null
    return { type: "subquery", itemText: sql.slice(start, end), alias: aliasM[1], start, end }
  }

  // Leading block reference: `{name}`. An EXPLICIT trailing alias (`{name} c`) is
  // bailed: the compiler inlines `{name}` → `(…) AS name`, so a user alias would
  // become a double-alias `(…) AS name c` (invalid) — the compiler can't push
  // there, so the gate must not promise it either.
  if (head === "{") {
    const refM = REF_HEAD_RE.exec(sub)
    if (!refM) return null
    const end = fromEnd + refM[0].length
    if (FROM_ITEM_ALIAS_RE.test(sql.slice(end))) return null // explicit alias → not pushable
    if (!fromItemTailOk(masked.slice(end))) return null
    return { type: "ref", refName: refM[2], alias: refM[2], start: fromEnd + refM[1].length, end }
  }

  // Plain base table (keeps all of singleTableRef's safety bails).
  const t = singleTableRef(sql)
  return t ? { type: "table", relation: t.relation, alias: t.alias, start: t.start, end: t.end } : null
}

/**
 * Permissive single-table relation name for COLUMN LOOKUP (not rewrite). Unlike
 * {@link singleTableRef} it does NOT bail on a schema-qualified / no-alias table
 * (those bails guard the surgical *rewrite*; here we only want the relation's
 * columns). Still bails on joins / commas / subqueries (the tail check).
 */
function singleFromRelation(sql: string): string | null {
  const masked = maskSql(sql)
  const fromEnd = topLevelFromEnd(masked)
  if (fromEnd < 0) return null
  const sub = masked.slice(fromEnd)
  if (/^\s*ONLY\b/i.test(sub)) return null
  const refRe = new RegExp(
    `^(\\s*)(${SQL_IDENT}(?:\\.${SQL_IDENT})?)` +
      `(?:\\s+(?:AS\\s+)?(?!(?:${FROM_CLAUSE_KW}|${FROM_JOIN_KW}|AS)\\b)(${SQL_IDENT}))?`,
    "i",
  )
  const mm = refRe.exec(sub)
  if (!mm) return null
  const rest = sub.slice(mm[0].length).trimStart().replace(/;\s*$/, "")
  if (rest !== "" && !new RegExp(`^(?:${FROM_ITEM_END_KW})\\b`, "i").test(rest) && !rest.startsWith(")")) return null
  return mm[2]
}

/** Lowercased column-name set of a relation, or null if not found / ambiguous. */
function tableColumnSet(schema: SchemaSnapshot | null, relation: string): Set<string> | null {
  if (!schema) return null
  const rel = relation.toLowerCase()
  const qualified = rel.includes(".")
  const matches = schema.tables.filter((t) => {
    const fq = `${t.schema}.${t.name}`.toLowerCase()
    return fq === rel || (!qualified && t.name.toLowerCase() === rel)
  })
  if (matches.length !== 1) return null
  return new Set(matches[0].columns.map((c) => c.name.toLowerCase()))
}

/** Resolve a written relation (bare or schema-qualified) to its UNIQUE schema
 *  table, or null if absent/ambiguous — the same matching as tableColumnSet but
 *  returning the table so a cross-filter can confirm it targets the right one. */
function findSchemaTable(schema: SchemaSnapshot | null, relation: string): SchemaTable | null {
  if (!schema) return null
  const rel = relation.toLowerCase()
  const qualified = rel.includes(".")
  const matches = schema.tables.filter((t) => {
    const fq = `${t.schema}.${t.name}`.toLowerCase()
    return fq === rel || (!qualified && t.name.toLowerCase() === rel)
  })
  return matches.length === 1 ? matches[0] : null
}

/** True if a BROADCAST param should auto-apply to the block with `blockSql`: a
 *  single-table SELECT whose unambiguous table IS the param's source table (with
 *  the column). The source block self-filters already, so it's excluded. Reuses
 *  the surgical-targeting safety — anything ambiguous/joined/CTE/different-table
 *  returns false (not filtered). */
/** Broadcast params (as CrossFilters) that apply to a target block — every block
 *  EXCEPT the one that emitted the param (it self-filters). Fed to
 *  injectStatementFilters so broadcast lands per-statement, like a cross-filter. */
function broadcastCrossFilters(blockName: string, params: DesktopParamValue[]): CrossFilter[] {
  const out: CrossFilter[] = []
  for (const p of params) {
    if (!p.broadcast || !p.sourceTable || !p.sourceColumn) continue
    if (p.sourceBlockName.toLowerCase() === blockName.toLowerCase()) continue
    out.push({
      sourceSchema: p.sourceSchema,
      sourceTable: p.sourceTable,
      column: p.sourceColumn,
      value: p.value,
      operator: p.operator,
    })
  }
  return out
}

/** Would a broadcast param touch this block? True if ANY statement is a single
 *  base-table SELECT on the param's source table — mirroring exactly what
 *  injectStatementFilters mechanism-1 will inject, so the shelf blast-radius count
 *  matches reality (works for multi-statement blocks and schema-qualified tables). */
function blockTakesBroadcast(
  blockSql: string,
  isJsonb: boolean,
  blockName: string,
  param: DesktopParamValue,
  schema: SchemaSnapshot | null,
): boolean {
  if (isJsonb || !schema || !param.broadcast || !param.sourceTable || !param.sourceColumn) return false
  if (param.sourceBlockName.toLowerCase() === blockName.toLowerCase()) return false
  const wantCol = param.sourceColumn.toLowerCase()
  for (const stmt of splitStatements(blockSql)) {
    const masked = maskSql(stmt)
    if (masked.trim().length === 0 || !/^\s*SELECT\b/i.test(masked) || isSelectInto(masked)) continue
    const item = singleFromItem(stmt)
    if (!item || item.type !== "table") continue
    const tbl = findSchemaTable(schema, item.relation)
    if (!tbl || tbl.name.toLowerCase() !== param.sourceTable.toLowerCase()) continue
    if (param.sourceSchema && tbl.schema.toLowerCase() !== param.sourceSchema.toLowerCase()) continue
    if (tbl.columns.some((c) => c.name.toLowerCase() === wantCol)) return true
  }
  return false
}

/** Window ids a broadcast param would auto-filter — the blast radius shown in the
 *  param shelf so a broadcast is never a surprise. */
export function broadcastTargetWindowIds(
  param: DesktopParamValue,
  windows: DesktopWindowState[],
  schema: SchemaSnapshot | null,
): string[] {
  if (!param.broadcast) return []
  return dataWindowsToRuntimeInputs(windows)
    .filter((b) => blockTakesBroadcast(b.sourceSql, !!(b.jsonbProjection && b.jsonbProjection.length > 0), b.blockName, param, schema))
    .map((b) => b.windowId)
}

/** A block-local cross-filter: narrows sibling statements that read the clicked
 *  value's REAL source table (from pg provenance). */
export interface CrossFilter {
  sourceSchema?: string
  /** Real source table when pg provenance exists. Absent for synthetic rowsets
   *  such as VALUES/subquery demos; those fall back to output-field matching. */
  sourceTable?: string
  column: string
  value: unknown
  operator?: "eq" | "in" | "gte" | "lte"
  /** Result index of the statement the cell was clicked in. That statement is NOT
   *  filtered by this cross-filter — clicking a value narrows the SIBLINGS, not the
   *  tile you clicked (no self-filter). */
  sourceStmtIndex?: number
  /** Optional result index to target. When set, only this statement receives the
   *  filter; otherwise the filter broadcasts to sibling statements. */
  targetStmtIndex?: number
}

export function crossFilterAppliesToStatement(filter: CrossFilter, stmtIndex: number): boolean {
  if (filter.targetStmtIndex !== undefined) return filter.targetStmtIndex === stmtIndex
  return filter.sourceStmtIndex !== stmtIndex
}

function findMatchingParen(maskedSql: string, openIndex: number): number {
  let depth = 0
  for (let i = openIndex; i < maskedSql.length; i += 1) {
    const c = maskedSql[i]
    if (c === "(") depth += 1
    else if (c === ")") {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function leadingFilterSourceCteBody(sql: string): { start: number; end: number } | null {
  const masked = maskSql(sql)
  const match = masked.match(
    /^\s*WITH\s+(?:RECURSIVE\s+)?(?:"(?:rvbbit_filter_source|__rvbbit_filter_source)"|rvbbit_filter_source|__rvbbit_filter_source)(?:\s*\([^)]*\))?\s+AS\s+(?:(?:NOT\s+)?MATERIALIZED\s+)?\(/i,
  )
  if (!match?.[0]) return null
  const open = match[0].lastIndexOf("(")
  if (open < 0) return null
  const close = findMatchingParen(masked, open)
  return close > open ? { start: open + 1, end: close } : null
}

/**
 * Opt-in target filtering for SQL-authored UI artifacts.
 *
 * Artifact statements usually output only rvbbit_artifact/spec/data JSON columns,
 * so the generic output-column wrapper cannot see domain fields like `state`.
 * When a statement starts with:
 *
 *   WITH rvbbit_filter_source AS (SELECT ... state ... FROM ...)
 *
 * explicit filter bindings targeting that statement are pushed into the CTE
 * result before the artifact aggregates it into JSON. Untargeted broadcast
 * filters are ignored here so old dashboards do not suddenly rewrite every UI
 * artifact with a coincidental field name.
 */
function injectFilterSourceCteFilters(stmt: string, filters: CrossFilter[]): string {
  const explicit = filters.filter((f) => f.targetStmtIndex !== undefined)
  if (explicit.length === 0) return stmt
  const body = leadingFilterSourceCteBody(stmt)
  if (!body) return stmt
  const source = stmt.slice(body.start, body.end)
  const maskedSource = maskSql(source)
  if (!/^\s*SELECT\b/i.test(maskedSource) || isSelectInto(maskedSource)) return stmt
  const predicates = explicit.map((f) => predicateForParam(f.column, f.value, f.operator))
  if (predicates.length === 0) return stmt
  const wrapped = `\n  SELECT * FROM (\n${indentSql(source)}\n  ) AS __rvbbit_filter_source WHERE ${predicates.join(" AND ")}\n`
  return `${stmt.slice(0, body.start)}${wrapped}${stmt.slice(body.end)}`
}

/**
 * Push cross-filters into a multi-statement block. TWO mechanisms, both producing
 * valid server-side SQL — we never front-end filter and never touch DML:
 *
 *  1. **Surgical pre-aggregation** (best): when a statement's FROM is a single
 *     BASE TABLE that is either the filter's source table or an explicitly
 *     bound field target, wrap that table —
 *     `FROM t` → `FROM (SELECT * FROM t WHERE <preds>) t`. Filters base rows even
 *     when the column is not selected, and lands BEFORE a GROUP BY.
 *  2. **Output-column wrap** (for everything else — a `{ref}`/subquery/JOIN FROM
 *     that the compiler already inlined): `SELECT * FROM (<stmt>) __cf WHERE <col>=v`,
 *     where <col> is the OUTPUT column whose pg provenance matches the filter
 *     (provenance survives subqueries, so a tile reading the table through another
 *     block's SQL still resolves to the real base column). Always valid because the
 *     column is in the statement's own output. This needs `statementColumns` —
 *     the per-statement result columns from the run the user clicked on.
 *
 * Statements we cannot prove safe are returned UNTOUCHED: the `SELECT`-only guard
 * drops DML/DDL/CTE and `SELECT … INTO`; mechanism 1 only fires on a schema-resolved
 * base table; mechanism 2 only fires when a filtered column is actually in the output
 * (and unambiguous). So a `{ref}`-built block finally cross-filters, while joins /
 * aggregates that do not expose the column, and unrelated statements, stay as-is.
 */
export function injectStatementFilters(
  sql: string,
  filters: CrossFilter[],
  schema: SchemaSnapshot | null,
  statementColumns?: (QueryResultColumn[] | undefined)[],
): string {
  if (filters.length === 0) return sql
  const stmts = splitStatements(sql)
  if (stmts.length === 0) return sql
  // Index the per-statement columns the way PG returns results: one per content-
  // bearing fragment (comment/whitespace-only fragments produce no result). Only
  // trust the alignment when the counts match exactly — otherwise fall back to the
  // surgical path alone so we never wrap a statement with another's columns.
  const contentCount = stmts.filter((s) => maskSql(s).trim().length > 0).length
  const aligned = !!statementColumns && statementColumns.length === contentCount
  let resultIdx = -1
  const out = stmts.map((stmt) => {
    const masked = maskSql(stmt)
    const hasContent = masked.trim().length > 0
    if (hasContent) resultIdx++
    if (!hasContent) return stmt
    // Untargeted filters skip their source statement; targeted filters apply only
    // to their declared statement.
    const applicable = filters.filter((f) => crossFilterAppliesToStatement(f, resultIdx))
    if (applicable.length === 0) return stmt
    const cteFiltered = injectFilterSourceCteFilters(stmt, applicable)
    if (cteFiltered !== stmt) return cteFiltered
    // Only a plain SELECT is safe for the generic paths. Reject DML/DDL/CTE (not
    // SELECT-led) AND `SELECT … INTO …` (a CREATE-TABLE-AS write whose rows we
    // must not change). Filterable UI artifact CTEs are handled by the explicit
    // opt-in branch above.
    if (!/^\s*SELECT\b/i.test(masked) || isSelectInto(masked)) return stmt
    // (1) Surgical pre-aggregation wrap for a single base-table FROM.
    const item = singleFromItem(stmt)
    if (item && item.type === "table") {
      const table = findSchemaTable(schema, item.relation)
      if (table) {
        const cols = new Set(table.columns.map((c) => c.name.toLowerCase()))
        const matching = applicable.filter(
          (f) =>
            (
              !!f.sourceTable
                ? f.sourceTable.toLowerCase() === table.name.toLowerCase() &&
                  (!f.sourceSchema || f.sourceSchema.toLowerCase() === table.schema.toLowerCase())
                : f.targetStmtIndex !== undefined
            ) &&
            cols.has(f.column.toLowerCase()),
        )
        if (matching.length > 0) {
          const preds = matching.map((f) => predicateForParam(f.column, f.value, f.operator))
          const inner = `(SELECT * FROM ${item.relation} WHERE ${preds.join(" AND ")}) ${item.alias}`
          return stmt.slice(0, item.start) + inner + stmt.slice(item.end)
        }
      }
    }
    // (2) Output-column wrap for a {ref}/subquery/JOIN FROM whose output exposes a
    // filtered column (matched by pg provenance, which survives subqueries).
    const outCols = aligned ? statementColumns?.[resultIdx] : undefined
    if (outCols && outCols.length > 0) {
      // A name that appears more than once can't be referenced unambiguously.
      const nameCount = new Map<string, number>()
      for (const c of outCols) {
        const n = c.name.toLowerCase()
        nameCount.set(n, (nameCount.get(n) ?? 0) + 1)
      }
      const used = new Set<string>()
      const preds: string[] = []
      for (const f of applicable) {
        const match = outCols.find(
          (c) => {
            if (!f.sourceTable) return c.name.toLowerCase() === f.column.toLowerCase()
            return (
              !!c.sourceTable &&
              !!c.sourceColumn &&
              c.sourceTable.toLowerCase() === f.sourceTable.toLowerCase() &&
              c.sourceColumn.toLowerCase() === f.column.toLowerCase() &&
              (!f.sourceSchema || !c.sourceSchema || c.sourceSchema.toLowerCase() === f.sourceSchema.toLowerCase())
            )
          },
        )
        if (!match) continue
        const n = match.name.toLowerCase()
        if ((nameCount.get(n) ?? 0) > 1 || used.has(n)) continue
        used.add(n)
        preds.push(predicateForParam(match.name, f.value, f.operator))
      }
      if (preds.length > 0) {
        // Newline before `)` so a trailing `-- comment` in stmt can't comment it out.
        return `SELECT * FROM (\n${stmt}\n) AS __cf WHERE ${preds.join(" AND ")}`
      }
    }
    return stmt
  })
  // Lead each separator with a newline so a statement ending in a `-- comment`
  // can't swallow the `;` (which would merge it with the next statement).
  return out.join("\n;\n")
}

/** True if a SELECT writes via `INTO` (CREATE-TABLE-AS): a top-level INTO that
 *  appears BEFORE the first top-level FROM. Nested INTO (paren subquery) is at
 *  depth>0 and ignored. `masked` must already be maskSql'd. */
function isSelectInto(masked: string): boolean {
  let depth = 0
  const scan = /\(|\)|\bINTO\b|\bFROM\b/gi
  let m: RegExpExecArray | null
  while ((m = scan.exec(masked))) {
    if (m[0] === "(") depth += 1
    else if (m[0] === ")") depth -= 1
    else if (depth === 0) return /into/i.test(m[0]) // INTO before FROM ⇒ SELECT INTO
  }
  return false
}

/** True when the SELECT projects `*` (a pass-through preview), so its output
 *  columns equal its FROM-item's columns — the only case we can resolve a
 *  referenced block's output without running it. */
function selectsStar(sql: string): boolean {
  // SELECT [ALL | DISTINCT [ON (...)]] * FROM …  (DISTINCT ON (…) * is still a
  // pass-through: its output columns equal the FROM-item's.)
  return /^\s*SELECT\s+(?:ALL\s+|DISTINCT\s+(?:ON\s*\([^)]*\)\s+)?)?\*\s+FROM\b/i.test(maskSql(sql).trimStart())
}

/** Lowercased output-column set of a block's single FROM-item, following
 *  pass-through {ref}s down to base tables. null = unknown (subquery / explicit
 *  projection / missing schema) — callers stay permissive on null. */
function fromItemColumnSet(
  sql: string,
  schema: SchemaSnapshot | null,
  blockSource: ((name: string) => string | null) | undefined,
  visited: Set<string>,
): Set<string> | null {
  const item = singleFromItem(sql)
  if (item?.type === "subquery") return null // opaque projection
  if (item?.type === "ref") {
    // resolve the referenced block, but only equate its output with its own
    // FROM-item columns when it's a `SELECT *` pass-through.
    const name = item.refName.toLowerCase()
    if (!blockSource || visited.has(name)) return null
    const src = blockSource(item.refName)
    if (!src || !selectsStar(src)) return null
    return fromItemColumnSet(src, schema, blockSource, new Set([...visited, name]))
  }
  // Base table — resolve permissively (singleFromItem may have bailed on a
  // qualified/no-alias table whose columns we can still look up).
  const rel = singleFromRelation(sql)
  return rel ? tableColumnSet(schema, rel) : null
}

/**
 * Decide how a param dropped on a block should be placed:
 *  - "from-item": the field is PROVABLY a column of the single FROM-item (a base
 *    table, or a pass-through {ref} chain) → push the predicate INTO it (surgical).
 *  - "query": the field is in the block's own output → wrap the whole result.
 *  - "none": no valid placement we can prove → refuse rather than emit bad SQL.
 *
 * The guiding rule is "never emit SQL we can't prove is valid": we only push when
 * the field is known to be a FROM-item column (never gamble into an opaque
 * subquery / non-pass-through ref — that 42703s), and only wrap when the field is
 * known to be in the output. When neither is provable we refuse, except where the
 * field could still be a computed output alias (FROM-item columns known & lack it,
 * output unknown) — there a wrap is the least-bad bet.
 */
export function resolveParamPlacement(
  sql: string,
  field: string,
  schema: SchemaSnapshot | null,
  opts: { ownColumns?: readonly string[] | null; blockSource?: (name: string) => string | null } = {},
): "from-item" | "query" | "none" {
  const f = field.toLowerCase()
  // `pushable`: a FROM-item the COMPILER can actually wrap (strict — bails on the
  // qualified/no-alias, quoted-alias, ref-with-alias and multi-relation shapes).
  const pushable = singleFromItem(sql) !== null
  const fromCols = fromItemColumnSet(sql, schema, opts.blockSource, new Set())
  const inFrom = fromCols ? fromCols.has(f) : null // true | false | unknown(null)
  const own = opts.ownColumns
  const inOwn = own ? own.some((c) => c.toLowerCase() === f) : null

  if (pushable && inFrom === true) return "from-item" // provably-safe surgical push
  if (inOwn === true) return "query" // provably-safe wrap (field is in the output)
  if (inFrom === false && inOwn === false) return "none" // both known, absent everywhere
  // FROM-item columns known & lack the field, output unknown: the field could
  // only be a computed output alias → wrap (works for aliases; a truly bogus
  // field errors at run time, recoverable). Never push (would 42703).
  if (inFrom === false) return "query"
  // FROM-item opaque (subquery / non-pass-through ref / CTE): we can't prove the
  // field is there. If the output is known and lacks it, refuse; else wrap.
  return inOwn === false ? "none" : "query"
}

export function sameParamValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a == null || b == null) return false
  if (typeof a === "object" || typeof b === "object") return JSON.stringify(a) === JSON.stringify(b)
  return String(a) === String(b)
}
