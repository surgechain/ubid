import { useEffect, useMemo, useState } from "react"
import {
  Badge, Button, Container, Heading, Input, Label, Select, Switch, Text, toast,
} from "@medusajs/ui"
import type { RouteConfig } from "@mercurjs/dashboard-sdk"

declare const __BACKEND_URL__: string

export const config: RouteConfig = {
  label: "Automated bargaining",
  rank: 30,
}

type Mandate = {
  id: string; version: number; enabled: boolean; status: string
  lowest_price_i_accept: number | null
  auto_accept_at: number | null
  counter_ttl_minutes: number
}
type Preview = { effective_price: number; floor: number; accept_at_or_above: number; counters: number[] }

const api = async (path: string, init?: RequestInit) => {
  const res = await fetch(`${__BACKEND_URL__}${path}`, {
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    ...init,
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(body?.message || "Something went wrong")
  return body
}

const peso = (n: number | null | undefined) =>
  n == null ? "—" : "₱" + Number(n).toLocaleString("en-PH", { maximumFractionDigits: 0 })

/**
 * uBid Seller Center — Automated bargaining.
 *
 * Merchant language only: no proposals, mandates, versions, ladders or engines
 * appear on this page. The one distinction that IS surfaced, deliberately, is
 * that saving a minimum price does not switch anything on.
 */
const AutomatedBargainingPage = () => {
  const [offers, setOffers] = useState<any[]>([])
  const [offerId, setOfferId] = useState<string>("")
  const [mandate, setMandate] = useState<Mandate | null>(null)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [history, setHistory] = useState<Array<{ at: string; what: string }>>([])
  const [minimum, setMinimum] = useState("")
  const [validity, setValidity] = useState("30")
  const [busy, setBusy] = useState(false)
  const [acknowledged, setAcknowledged] = useState(false)

  const selected = useMemo(() => offers.find((o) => o.id === offerId), [offers, offerId])
  const publicPrice = selected?.public_price ?? null

  const load = async (id: string) => {
    if (!id) return
    const q = `?offer_id=${encodeURIComponent(id)}`
    const [m, h] = await Promise.all([
      api(`/vendor/bargaining-mandate${q}`),
      api(`/vendor/bargaining-mandate/history${q}`),
    ])
    setMandate(m.mandate); setPreview(m.preview)
    setHistory(h.history ?? [])
    setMinimum(m.mandate?.lowest_price_i_accept != null ? String(m.mandate.lowest_price_i_accept) : "")
    setValidity(String(m.mandate?.counter_ttl_minutes ?? 30))
  }

  useEffect(() => {
    api("/vendor/bargaining-mandate/listings")
      .then((d) => {
        const list = d.listings ?? []
        setOffers(list)
        // deep-linkable so a listing can be opened straight from elsewhere in
        // the Seller Center rather than hunted for in the picker
        const wanted = new URLSearchParams(window.location.search).get("offer_id")
        const start = (wanted && list.some((o: any) => o.id === wanted)) ? wanted : list[0]?.id
        if (start) { setOfferId(start); load(start) }
      })
      .catch(() => toast.error("Could not load your listings"))
  }, [])

  const save = async (patch: Record<string, unknown>) => {
    setBusy(true)
    try {
      await api("/vendor/bargaining-mandate", {
        method: "POST",
        body: JSON.stringify({ offer_id: offerId, ...patch }),
      })
      await load(offerId)
      return true
    } catch (e: any) {
      toast.error(e?.message || "Could not save")
      return false
    } finally { setBusy(false) }
  }

  const saveMinimum = async () => {
    const value = Number(minimum)
    if (!(value > 0)) { toast.error("Enter the lowest price you would accept"); return }
    // Saving a minimum NEVER turns bargaining on. That is the whole point.
    const ok = await save({
      floor_amount: value,
      accept_at_or_above: Math.round(value * 1.05),
      counter_ttl_minutes: Number(validity) || 30,
    })
    if (ok) toast.success("Minimum price saved. Automated bargaining is still off.")
  }

  const toggle = async (on: boolean) => {
    if (on && !acknowledged) {
      toast.error("Confirm you understand what uBid will do before turning this on")
      return
    }
    const ok = await save({ enabled: on })
    if (ok) toast.success(on ? "uBid can now negotiate for you" : "Automated bargaining turned off")
  }

  const pause = async (paused: boolean) => {
    setBusy(true)
    try {
      await api("/vendor/bargaining-mandate/pause", {
        method: "POST", body: JSON.stringify({ offer_id: offerId, paused }),
      })
      await load(offerId)
      toast.success(paused
        ? "Paused. Prices buyers already accepted stay valid until they expire."
        : "Automated bargaining resumed")
    } catch (e: any) { toast.error(e?.message || "Could not update") }
    finally { setBusy(false) }
  }

  const enabled = !!mandate?.enabled
  const paused = mandate?.status === "paused"

  return (
    <div className="flex flex-col gap-y-3">
      <Container className="p-0 divide-y">
        <div className="px-6 py-5">
          <Heading level="h1">Let uBid negotiate for you</Heading>
          <Text size="small" className="text-ui-fg-subtle mt-1">
            Set the lowest price you are willing to accept. uBid can automatically handle qualifying
            requests within the limits you approve.
          </Text>
        </div>

        <div className="px-6 py-4 flex flex-col gap-y-2">
          <Label size="small" weight="plus">Listing</Label>
          <Select value={offerId} onValueChange={(v) => { setOfferId(v); load(v) }}>
            <Select.Trigger><Select.Value placeholder="Choose a listing" /></Select.Trigger>
            <Select.Content>
              {offers.map((o) => (
                <Select.Item key={o.id} value={o.id}>
                  {o.title}
                </Select.Item>
              ))}
            </Select.Content>
          </Select>
        </div>

        <div className="px-6 py-4 grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <Label size="small" weight="plus">Public price</Label>
            <Text className="mt-1">{peso(preview?.effective_price ?? publicPrice)}</Text>
            <Text size="xsmall" className="text-ui-fg-subtle">What buyers see today</Text>
          </div>
          <div>
            <Label size="small" weight="plus" htmlFor="minimum">Lowest price I&apos;ll accept</Label>
            <Input id="minimum" value={minimum} onChange={(e) => setMinimum(e.target.value.replace(/[^\d.]/g, ""))}
              placeholder="e.g. 17000" className="mt-1" />
            <Text size="xsmall" className="text-ui-fg-subtle mt-1">
              Private. Buyers never see your minimum price.
            </Text>
          </div>
          <div>
            <Label size="small" weight="plus" htmlFor="validity">Counter offer validity</Label>
            <Input id="validity" value={validity} onChange={(e) => setValidity(e.target.value.replace(/[^\d]/g, ""))}
              className="mt-1" />
            <Text size="xsmall" className="text-ui-fg-subtle mt-1">
              Minutes a price uBid offers stays open. Between 5 and 240.
            </Text>
          </div>
          <div className="flex items-end">
            <Button onClick={saveMinimum} isLoading={busy} variant="secondary">Save</Button>
          </div>
        </div>

        {/* The threshold/authority distinction, made visible. Saving a number
            must never read as switching automated selling on. */}
        <div className="px-6 py-4 flex flex-col gap-y-3">
          <div className="flex items-center gap-x-2">
            <Text size="small" weight="plus">Minimum price</Text>
            <Badge size="2xsmall" color={mandate?.lowest_price_i_accept ? "green" : "grey"}>
              {mandate?.lowest_price_i_accept ? "Saved" : "Not set"}
            </Badge>
            <Text size="small" weight="plus" className="ml-4">Automated bargaining</Text>
            <Badge size="2xsmall" color={enabled ? (paused ? "orange" : "green") : "grey"}>
              {enabled ? (paused ? "Paused" : "On") : "Off"}
            </Badge>
          </div>

          {!enabled && (
            <label className="flex items-start gap-x-2">
              <input type="checkbox" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)}
                className="mt-1" />
              <Text size="small" className="text-ui-fg-subtle">
                I understand uBid may accept, decline or counter offers on this listing on my behalf,
                and will never sell below my minimum price.
              </Text>
            </label>
          )}

          <div className="flex items-center gap-x-3">
            <Switch checked={enabled} disabled={busy} onCheckedChange={toggle} id="grant" />
            <Label htmlFor="grant" weight="plus">Allow uBid to negotiate automatically</Label>
          </div>

          {enabled && (
            <div className="flex items-center gap-x-3">
              <Button variant="secondary" size="small" isLoading={busy} onClick={() => pause(!paused)}>
                {paused ? "Resume automated bargaining" : "Pause automated bargaining"}
              </Button>
              <Text size="xsmall" className="text-ui-fg-subtle">
                Pausing stops new negotiations. Existing accepted prices remain valid until they expire.
              </Text>
            </div>
          )}
        </div>
      </Container>

      {preview && (
        <Container className="p-0 divide-y">
          <div className="px-6 py-4">
            <Heading level="h2">Preview how uBid will negotiate</Heading>
          </div>
          <div className="px-6 py-4 flex flex-col gap-y-1">
            <Text size="small">Public price: <strong>{peso(preview.effective_price)}</strong></Text>
            <Text size="small">Lowest acceptable: <strong>{peso(preview.floor)}</strong></Text>
            <Text size="small" className="mt-2">uBid may respond with:</Text>
            {preview.counters.map((c, i) => (
              <Text key={i} size="small" className="text-ui-fg-subtle">
                {i === preview.counters.length - 1 ? "Final" : `Round ${i + 1}`}: <strong>{peso(c)}</strong>
              </Text>
            ))}
            <Text size="xsmall" className="text-ui-fg-subtle mt-3">
              Buyers never see your minimum price.
            </Text>
          </div>
        </Container>
      )}

      {history.length > 0 && (
        <Container className="p-0 divide-y">
          <div className="px-6 py-4"><Heading level="h2">Activity</Heading></div>
          <div className="px-6 py-4 flex flex-col gap-y-2">
            {history.map((h, i) => (
              <div key={i} className="flex justify-between gap-x-4">
                <Text size="small">{h.what}</Text>
                <Text size="small" className="text-ui-fg-subtle">
                  {new Date(h.at).toLocaleString("en-PH")}
                </Text>
              </div>
            ))}
          </div>
        </Container>
      )}
    </div>
  )
}

export default AutomatedBargainingPage
