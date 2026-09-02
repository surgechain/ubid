import { useMutation, useQuery } from "@tanstack/react-query"

import { fetchQuery } from "../../lib/client"
import { queryClient } from "../../lib/query-client"

/**
 * Import hooks.
 *
 * These call uBid's own import routes rather than the generated Mercur client,
 * so they go through fetchQuery. The store is resolved server-side from the
 * session, which is why no seller header is sent from here.
 */
export type ImportItemState =
  | "pending" | "ready" | "ambiguous" | "new_product"
  | "invalid" | "committed" | "skipped" | "rejected"

export interface ImportItem {
  id: string
  row_number: number
  state: ImportItemState
  sku: string | null
  gtin: string | null
  normalised: {
    title: string | null
    variant_title: string | null
    price: number | null
    quantity: number | null
    currency_code: string | null
    brand: string | null
  }
  match_state: string | null
  match_confidence: number | null
  match_method: string | null
  candidate_ids: Array<{ variant_id: string; product_id: string; score: number; method: string; evidence: any }> | null
  matched_product?: { product_title: string; variant_title: string | null } | null
  category_state?: "mapped" | "needs_review" | "unmapped" | "not_required" | null
  category_name?: string | null
  category_external?: string | null
  category_confidence?: number | null
  category_method?: string | null
  proposed_category_id?: string | null
  decided_category_id?: string | null
  match_evidence: any
  invalid_reasons: string[] | null
  decision: string | null
  matched_variant_id: string | null
  offer_id: string | null
  commit_error: string | null
}

export interface ImportJob {
  id: string
  status: string
  filename: string | null
  counts: Record<string, number>
  started_at: string
  finished_at: string | null
}

export const useImportJobs = () =>
  useQuery({
    queryKey: ["ubid-imports"],
    queryFn: () => fetchQuery("/vendor/imports", { method: "GET" }),
  })

export const useImportItems = (jobId?: string) =>
  useQuery({
    queryKey: ["ubid-import-items", jobId],
    queryFn: () => fetchQuery(`/vendor/imports/${jobId}/items`, { method: "GET" }),
    enabled: !!jobId,
  })

export const useCreateImport = () =>
  useMutation({
    mutationFn: (payload: { filename: string; content: string }) =>
      fetchQuery("/vendor/imports", { method: "POST", body: payload }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["ubid-imports"] }),
  })

export const useDecideItem = (jobId: string) =>
  useMutation({
    mutationFn: ({ itemId, decision, variantId, categoryId }:
      { itemId: string; decision: string; variantId?: string; categoryId?: string }) =>
      fetchQuery(`/vendor/imports/${jobId}/items/${itemId}`, {
        method: "POST",
        body: { decision, variant_id: variantId, category_id: categoryId },
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["ubid-import-items", jobId] }),
  })

export const useCommitImport = (jobId: string) =>
  useMutation({
    mutationFn: () => fetchQuery(`/vendor/imports/${jobId}/commit`, { method: "POST" }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["ubid-import-items", jobId] }),
  })


/** uBid's own department tree — the only categories an import may file into. */
export const useImportCategories = () =>
  useQuery({
    queryKey: ["ubid-import-categories"],
    queryFn: async () =>
      fetchQuery("/vendor/product-categories?limit=200&fields=id,name,handle,parent_category_id", {
        method: "GET",
      }),
    staleTime: 5 * 60 * 1000,
  })
