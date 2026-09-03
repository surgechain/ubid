import { graphql, type ShopifyCreds } from "./client"
import { SHOPIFY_WEBHOOK_TOPICS } from "./config"

/** Shopify names topics products/update; the API enum is PRODUCTS_UPDATE. */
export const topicEnum = (t: string) => t.toUpperCase().replace(/[\/.]/g, "_")

/**
 * Subscribe this shop to the topics the connector needs.
 *
 * Failure is recorded, not fatal: a connection whose webhooks did not register
 * is still usable, because reconciliation is what actually guarantees freshness.
 * Webhooks make it prompt. That order matters — a design that needs webhooks to
 * be correct is a design that breaks the first time one is dropped.
 */
export const ensureWebhooks = async (
  creds: ShopifyCreds, callbackUrl: string
): Promise<{ created: string[]; failed: Array<{ topic: string; error: string }> }> => {
  const created: string[] = []
  const failed: Array<{ topic: string; error: string }> = []
  for (const topic of SHOPIFY_WEBHOOK_TOPICS) {
    try {
      const d = await graphql<any>(
        creds,
        `mutation ($topic: WebhookSubscriptionTopic!, $sub: WebhookSubscriptionInput!) {
           webhookSubscriptionCreate(topic: $topic, webhookSubscription: $sub) {
             webhookSubscription { id }
             userErrors { field message }
           }
         }`,
        { topic: topicEnum(topic), sub: { callbackUrl, format: "JSON" } }
      )
      const r = d.webhookSubscriptionCreate
      if (r?.userErrors?.length) {
        const msg = r.userErrors[0].message || ""
        // An existing subscription is success, not an error.
        if (/already|taken|exists/i.test(msg)) created.push(topic)
        else failed.push({ topic, error: msg })
      } else {
        created.push(topic)
      }
    } catch (e: any) {
      failed.push({ topic, error: String(e?.message || e).slice(0, 200) })
    }
  }
  return { created, failed }
}
