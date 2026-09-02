import { useMemo, useRef, useState } from "react"
import { Badge, Button, Container, Heading, Text, toast } from "@medusajs/ui"

import {
  ImportItem,
  useCommitImport,
  useCreateImport,
  useDecideItem,
  useImportCategories,
  useImportItems,
} from "../../hooks/api/imports"

type Step = "landing" | "analyzing" | "review" | "results"

const peso = (n: number | null | undefined, ccy = "php") =>
  typeof n === "number"
    ? new Intl.NumberFormat("en-PH", { style: "currency", currency: (ccy || "php").toUpperCase(), maximumFractionDigits: 0 }).format(n)
    : "—"

/** Merchant-facing wording. The seller should understand the outcome without
 *  needing to understand uBid's canonical graph. */
const STATE_COPY: Record<string, { label: string; tone: "green" | "orange" | "blue" | "red" | "grey"; blurb: string }> = {
  ready:       { label: "Matched",       tone: "green",  blurb: "We found this product already on uBid." },
  ambiguous:   { label: "Needs review",  tone: "orange", blurb: "We found more than one possible match." },
  new_product: { label: "New product",   tone: "blue",   blurb: "New to uBid — it will be submitted for approval." },
  invalid:     { label: "Invalid",       tone: "red",    blurb: "This row can't be imported until it's corrected." },
  skipped:     { label: "Skipped",       tone: "grey",   blurb: "Already in your uBid inventory." },
  committed:   { label: "Imported",      tone: "green",  blurb: "Live in your uBid inventory." },
  rejected:    { label: "Skipped",       tone: "grey",   blurb: "You chose not to import this row." },
}

/** Plain-language reason for a match, instead of raw matcher output. */
const whyThisMatch = (item: ImportItem): string[] => {
  const out: string[] = []
  const best = item.candidate_ids?.[0]
  if (item.match_method === "gtin") {
    out.push("Barcode exact match")
    if (item.gtin) out.push(`EAN ${item.gtin}`)
  } else if (item.match_method === "seller_sku") {
    out.push("You already use this SKU on uBid")
    if (item.sku) out.push(`SKU ${item.sku}`)
  } else if (item.match_method === "title") {
    out.push("Product name is very similar")
    const ev = best?.evidence
    if (ev?.against) out.push(`Compared with "${ev.against}"`)
  }
  if (item.matched_product?.product_title) {
    out.push(`Attaches to "${item.matched_product.product_title}" on uBid`)
  }
  if (typeof item.match_confidence === "number" && item.match_confidence > 0) {
    out.push(`Confidence ${(item.match_confidence * 100).toFixed(0)}%`)
  }
  if ((item.candidate_ids?.length ?? 0) > 1) {
    out.push(`${item.candidate_ids!.length} possible matches found`)
  }
  return out
}

/** A two-word status must not wrap out of its own pill, so the pill is ours. */
const PILL: Record<string, string> = {
  green:  "inline-flex items-center whitespace-nowrap rounded-full px-2 py-0.5 txt-compact-xsmall-plus bg-ui-tag-green-bg text-ui-tag-green-text",
  orange: "inline-flex items-center whitespace-nowrap rounded-full px-2 py-0.5 txt-compact-xsmall-plus bg-ui-tag-orange-bg text-ui-tag-orange-text",
  blue:   "inline-flex items-center whitespace-nowrap rounded-full px-2 py-0.5 txt-compact-xsmall-plus bg-ui-tag-blue-bg text-ui-tag-blue-text",
  red:    "inline-flex items-center whitespace-nowrap rounded-full px-2 py-0.5 txt-compact-xsmall-plus bg-ui-tag-red-bg text-ui-tag-red-text",
  grey:   "inline-flex items-center whitespace-nowrap rounded-full px-2 py-0.5 txt-compact-xsmall-plus bg-ui-tag-neutral-bg text-ui-tag-neutral-text",
}

const SOURCES = [
  { key: "csv", title: "Upload spreadsheet", body: "Import CSV inventory in bulk.", live: true },
  { key: "shopee", title: "Connect Shopee", body: "Coming soon.", live: false },
  { key: "shopify", title: "Connect Shopify", body: "Coming soon.", live: false },
  { key: "woo", title: "Connect WooCommerce", body: "Coming soon.", live: false },
  { key: "scan", title: "Scan physical store with AI", body: "Coming soon.", live: false },
]

export const ImportProductsPage = () => {
  const [step, setStep] = useState<Step>("landing")
  const [jobId, setJobId] = useState<string | undefined>()
  const [result, setResult] = useState<any>(null)
  const [openWhy, setOpenWhy] = useState<Record<string, boolean>>({})
  const [chosenCategory, setChosenCategory] = useState<Record<string, string>>({})
  const { data: categoryData } = useImportCategories()
  const categories: { id: string; name: string; parent_category_id: string | null }[] =
    (categoryData as any)?.product_categories ?? []
  const fileRef = useRef<HTMLInputElement>(null)

  const create = useCreateImport()
  const commit = useCommitImport(jobId ?? "")
  const decide = useDecideItem(jobId ?? "")
  const { data, isLoading } = useImportItems(jobId)
  const items: ImportItem[] = data?.items ?? []

  const summary = useMemo(() => {
    const s: Record<string, number> = {}
    items.forEach((i) => { s[i.state] = (s[i.state] ?? 0) + 1 })
    return s
  }, [items])

  const onFile = async (file: File) => {
    setStep("analyzing")
    try {
      const content = await file.text()
      const res = await create.mutateAsync({ filename: file.name, content })
      setJobId(res.import_job.id)
      setStep("review")
    } catch (e: any) {
      toast.error(e?.message ?? "We couldn't read that file")
      setStep("landing")
    }
  }

  const onDecide = async (item: ImportItem, decision: string, variantId?: string) => {
    try {
      // A department chosen in the row travels with the decision: that is what
      // authorises the commit to file a new product somewhere real.
      const categoryId = chosenCategory[item.id] || undefined
      await decide.mutateAsync({ itemId: item.id, decision, variantId, categoryId })
    } catch (e: any) {
      toast.error(e?.message ?? "That change didn't save")
    }
  }

  const onConfirm = async () => {
    try {
      const res = await commit.mutateAsync()
      setResult(res.result)
      setStep("results")
    } catch (e: any) {
      toast.error(e?.message ?? "The import couldn't be completed")
    }
  }

  const acceptable = items.filter((i) => ["ready", "ambiguous", "new_product"].includes(i.state))
  /** A row that would create a product cannot be imported without a department. */
  const needsDepartment = (i: ImportItem) =>
    i.category_state !== "not_required" && i.category_state !== "mapped" &&
    !i.decided_category_id && !chosenCategory[i.id] &&
    !["invalid", "committed", "skipped"].includes(i.state)
  const accepted = items.filter((i) => i.decision === "accept").length

  // ---------- landing ----------
  if (step === "landing") {
    return (
      <Container className="divide-y p-0">
        <div className="px-6 py-5">
          <Heading level="h1">Bring your inventory to uBid</Heading>
          <Text className="text-ui-fg-subtle mt-1">
            Import what you already sell. Nothing goes live until you confirm it.
          </Text>
        </div>
        <div className="grid gap-4 px-6 py-6 md:grid-cols-2 xl:grid-cols-3">
          {SOURCES.map((s) => (
            <div key={s.key} className="flex flex-col justify-between rounded-lg border p-5">
              <div>
                <div className="flex items-center gap-2">
                  <Heading level="h3">{s.title}</Heading>
                  {!s.live && <Badge size="2xsmall" color="grey" className="whitespace-nowrap">Coming soon</Badge>}
                </div>
                <Text className="text-ui-fg-subtle mt-1" size="small">{s.body}</Text>
              </div>
              <div className="mt-5">
                {s.live ? (
                  <>
                    <Button size="small" onClick={() => fileRef.current?.click()}>Upload CSV</Button>
                    <input
                      ref={fileRef} type="file" accept=".csv,text/csv" className="hidden"
                      onChange={(e) => { const f = e.target.files?.[0]; if (f) onFile(f) }}
                    />
                  </>
                ) : (
                  <Button size="small" variant="secondary" disabled>Not available yet</Button>
                )}
              </div>
            </div>
          ))}
        </div>
      </Container>
    )
  }

  // ---------- analyzing ----------
  if (step === "analyzing") {
    return (
      <Container className="p-6">
        <Heading level="h1">Analysing your file</Heading>
        <Text className="text-ui-fg-subtle mt-1">
          Checking each row and looking for products already on uBid.
        </Text>
      </Container>
    )
  }

  // ---------- results ----------
  if (step === "results") {
    const failed = result?.failed ?? 0
    return (
      <Container className="divide-y p-0">
        <div className="px-6 py-5">
          <Heading level="h1">Import complete</Heading>
        </div>
        <div className="grid gap-3 px-6 py-5 sm:grid-cols-2 lg:grid-cols-4">
          <Stat label="Products imported" value={result?.committed ?? 0} />
          <Stat label="New products submitted for approval" value={result?.products ?? 0} />
          <Stat label="Skipped" value={result?.skipped ?? 0} />
          <Stat label="Failed" value={failed} />
        </div>
        {failed > 0 && (
          <div className="px-6 py-5">
            <Heading level="h3">Rows that could not be imported</Heading>
            <div className="mt-3 overflow-x-auto rounded-lg border">
              <table className="w-full text-left text-sm">
                <thead className="bg-ui-bg-subtle">
                  <tr><Th>Row</Th><Th>SKU</Th><Th>Reason</Th></tr>
                </thead>
                <tbody>
                  {(result?.errors ?? []).map((e: any, i: number) => (
                    <tr key={i} className="border-t">
                      <Td>{e.row}</Td><Td>{e.sku ?? "—"}</Td><Td>{e.error}</Td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
        <div className="px-6 py-5">
          <Button variant="secondary" onClick={() => { setStep("landing"); setJobId(undefined); setResult(null) }}>
            Import another file
          </Button>
        </div>
      </Container>
    )
  }

  // ---------- review ----------
  return (
    <Container className="divide-y p-0">
      <div className="px-6 py-5">
        <Heading level="h1">Review your import</Heading>
        <Text className="text-ui-fg-subtle mt-1">
          Nothing is added to uBid until you confirm.
        </Text>
      </div>

      <div className="grid gap-3 px-6 py-5 sm:grid-cols-3 lg:grid-cols-5">
        <Stat label="Matched" value={summary.ready ?? 0} />
        <Stat label="Needs review" value={summary.ambiguous ?? 0} />
        <Stat label="New products" value={summary.new_product ?? 0} />
        <Stat label="Invalid" value={summary.invalid ?? 0} />
        <Stat label="Already yours" value={summary.skipped ?? 0} />
      </div>

      <div className="px-6 py-5">
        {isLoading ? (
          <Text>Loading rows…</Text>
        ) : (
          <div className="overflow-x-auto rounded-lg border">
            <table className="w-full min-w-[900px] text-left text-sm">
              <thead className="bg-ui-bg-subtle">
                <tr>
                  <Th>Row</Th><Th>Product</Th><Th>Department</Th><Th>SKU / barcode</Th><Th>Price</Th>
                  <Th>Stock</Th><Th>Status</Th><Th>Action</Th>
                </tr>
              </thead>
              <tbody>
                {items.map((it) => {
                  const copy = STATE_COPY[it.state] ?? { label: it.state, tone: "grey" as const, blurb: "" }
                  const reasons = whyThisMatch(it)
                  return (
                    <tr key={it.id} className="border-t align-top">
                      <Td>{it.row_number}</Td>
                      <Td>
                        <div className="font-medium">
                          {it.normalised?.title || it.matched_product?.product_title || "—"}
                        </div>
                        {(it.normalised?.variant_title || it.matched_product?.variant_title) && (
                          <div className="text-ui-fg-subtle">
                            {it.normalised?.variant_title || it.matched_product?.variant_title}
                          </div>
                        )}
                        {!it.normalised?.title && it.matched_product?.product_title && (
                          <div className="text-ui-fg-muted">Name taken from the matched uBid product</div>
                        )}
                        <div className="text-ui-fg-subtle mt-1">{copy.blurb}</div>
                        {it.state === "invalid" && it.invalid_reasons?.length ? (
                          <ul className="text-ui-fg-error mt-1 list-disc pl-4">
                            {it.invalid_reasons.map((r) => <li key={r}>{r}</li>)}
                          </ul>
                        ) : null}
                        {reasons.length > 0 && (
                          <div className="mt-1">
                            <button
                              type="button"
                              className="text-ui-fg-interactive underline"
                              onClick={() => setOpenWhy((o) => ({ ...o, [it.id]: !o[it.id] }))}
                            >
                              {openWhy[it.id] ? "Hide details" : "Why this match?"}
                            </button>
                            {openWhy[it.id] && (
                              <ul className="text-ui-fg-subtle mt-1 list-disc pl-4">
                                {reasons.map((r) => <li key={r}>{r}</li>)}
                              </ul>
                            )}
                          </div>
                        )}
                      </Td>
                      <Td>
                        {/* A row that resolves to a product already on uBid keeps that
                            product's department; only a row that would create one has a
                            department to choose. */}
                        {it.category_state === "not_required" ? (
                          <Text size="small" className="text-ui-fg-muted">Keeps its uBid department</Text>
                        ) : it.category_state === "mapped" ? (
                          <div>
                            <div className="text-ui-fg-base">{it.category_name ?? "—"}</div>
                            {it.category_external ? (
                              <div className="text-ui-fg-subtle">from &ldquo;{it.category_external}&rdquo;</div>
                            ) : null}
                          </div>
                        ) : ["invalid", "committed", "skipped"].includes(it.state) ? (
                          <Text size="small" className="text-ui-fg-muted">—</Text>
                        ) : (
                          <div>
                            <select
                              className="bg-ui-bg-field border-ui-border-base w-[190px] rounded-md border px-2 py-1 text-sm"
                              value={chosenCategory[it.id] ?? it.decided_category_id ?? it.proposed_category_id ?? ""}
                              onChange={(e) => setChosenCategory((c) => ({ ...c, [it.id]: e.target.value }))}
                            >
                              <option value="">Choose a department…</option>
                              {categories.map((c) => (
                                <option key={c.id} value={c.id}>{c.name}</option>
                              ))}
                            </select>
                            <div className="text-ui-fg-subtle mt-1">
                              {it.category_external
                                ? `Your file says “${it.category_external}”`
                                : "Your file gave no category"}
                            </div>
                          </div>
                        )}
                      </Td>
                      <Td>
                        <div>{it.sku || "—"}</div>
                        <div className="text-ui-fg-subtle">{it.gtin || "no barcode"}</div>
                      </Td>
                      <Td>{peso(it.normalised?.price, it.normalised?.currency_code ?? "php")}</Td>
                      <Td>{it.normalised?.quantity ?? "—"}</Td>
                      <Td className="whitespace-nowrap"><span className={PILL[copy.tone]}>{copy.label}</span></Td>
                      <Td>
                        {it.state === "invalid" ? (
                          <Text size="small" className="text-ui-fg-subtle">Fix and re-upload</Text>
                        ) : ["committed", "skipped"].includes(it.state) ? (
                          <Text size="small" className="text-ui-fg-subtle">—</Text>
                        ) : (
                          <div className="flex flex-wrap gap-2">
                            <Button size="small" variant={it.decision === "accept" ? "primary" : "secondary"}
                              onClick={() => onDecide(it, "accept")}>
                              {it.state === "new_product" ? "Add as new" : "Accept"}
                            </Button>
                            <Button size="small" variant="transparent" onClick={() => onDecide(it, "reject")}>
                              Skip
                            </Button>
                          </div>
                        )}
                      </Td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-5">
        <Text className="text-ui-fg-subtle" size="small">
          {accepted} of {acceptable.length} reviewable rows accepted.
        </Text>
        <div className="flex gap-2">
          <Button variant="secondary" onClick={() => { setStep("landing"); setJobId(undefined) }}>Cancel</Button>
          <Button onClick={onConfirm} disabled={accepted === 0 || commit.isPending}>
            {commit.isPending ? "Importing…" : `Import ${accepted} products`}
          </Button>
        </div>
      </div>
    </Container>
  )
}

const Stat = ({ label, value }: { label: string; value: number }) => (
  <div className="rounded-lg border p-4">
    <Text size="small" className="text-ui-fg-subtle">{label}</Text>
    <Heading level="h2" className="mt-1">{value}</Heading>
  </div>
)
const Th = ({ children }: { children: React.ReactNode }) => (
  <th className="text-ui-fg-subtle px-3 py-2 text-xs font-medium uppercase">{children}</th>
)
const Td = ({ children }: { children: React.ReactNode }) => (
  <td className="px-3 py-3">{children}</td>
)
