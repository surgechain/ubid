'use client';

import { useState } from 'react';

import { Button } from '@/components/atoms';
import { useCartContext } from '@/components/providers';
import { checkDeal, acceptDeal, type DealCheckResult } from '@/lib/data/deal-check';
import { convertToLocale } from '@/lib/helpers/money';

/**
 * "See if uBid can get you a better price."
 *
 * uBid speaks as itself here. No human seller is involved in an automated
 * negotiation, so nothing in this component says one was. The seller's floor,
 * thresholds and ladder never reach the browser — only the outcome does.
 */
export const DealCheck = ({
  offerId,
  listedAmount,
  currency,
  locale,
  disabled
}: {
  offerId: string;
  listedAmount: number;
  currency: string;
  locale: string;
  disabled?: boolean;
}) => {
  const { addToCart } = useCartContext();
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<DealCheckResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const money = (n: number) => convertToLocale({ amount: n, currency_code: currency });

  const reset = () => {
    setResult(null); setError(null); setAmount('');
  };

  const submit = async () => {
    const value = Number(amount);
    if (!(value > 0)) { setError('Enter the price you would pay.'); return; }
    setBusy(true); setError(null);
    const res = await checkDeal(offerId, value);
    setBusy(false);
    if ('error' in res) { setError(res.error); return; }
    setResult(res);
  };

  const take = async () => {
    if (!result?.price_proposal_id) return;
    setBusy(true);
    const res = await acceptDeal(result.price_proposal_id);
    setBusy(false);
    if (!res.ok) { setError(res.error || 'That price is no longer available.'); return; }
    setResult({ ...result, outcome: 'DEAL', amount: res.amount ?? result.amount,
      message: `Deal. You got it for ${money(Number(res.amount ?? result.amount))}.` });
  };

  const addAndClose = async () => {
    setBusy(true);
    try { await addToCart({ offerId, quantity: 1, countryCode: locale }); } catch { /* cart surfaces its own error */ }
    setBusy(false); setOpen(false); reset();
  };

  if (disabled) return null;

  return (
    <div data-testid="deal-check">
      <button
        type="button"
        onClick={() => setOpen(true)}
        data-testid="deal-check-open"
        className="w-full text-left border rounded-sm px-4 py-3 hover:bg-component-secondary transition-colors"
      >
        <span className="block label-md font-semibold text-action">Try a better price</span>
        <span className="block label-sm text-secondary">
          Let&apos;s see if uBid can get you a better price.
        </span>
      </button>

      {open && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Try a better price"
          data-testid="deal-check-modal"
        >
          <div className="bg-primary rounded-sm border w-full max-w-md p-6">
            <div className="flex justify-between items-start mb-1">
              <h3 className="heading-sm text-primary">Try a better price</h3>
              <button
                type="button"
                aria-label="Close"
                onClick={() => { setOpen(false); reset(); }}
                className="label-lg text-secondary px-2"
              >
                ×
              </button>
            </div>
            <p className="label-sm text-secondary mb-4">
              Listed at {money(listedAmount)}. Tell us what you&apos;d pay and uBid will see what
              deal it can get you.
            </p>

            {!result && (
              <>
                <label htmlFor="deal-check-amount" className="block label-sm text-secondary mb-1">
                  Your price
                </label>
                <input
                  id="deal-check-amount"
                  data-testid="deal-check-amount"
                  inputMode="numeric"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ''))}
                  placeholder={String(Math.round(listedAmount * 0.85))}
                  className="w-full border rounded-sm px-3 py-2 mb-3 label-md"
                />
                {error && <p className="label-sm text-negative mb-3" data-testid="deal-check-error">{error}</p>}
                <Button
                  onClick={submit}
                  loading={busy}
                  disabled={busy}
                  data-testid="deal-check-submit"
                  className="w-full uppercase py-3 flex justify-center"
                >
                  See what uBid can do
                </Button>
              </>
            )}

            {result && (
              <div data-testid="deal-check-result" data-outcome={result.outcome}>
                <p className="label-lg text-primary mb-4" data-testid="deal-check-message">
                  {result.message}
                </p>
                {error && <p className="label-sm text-negative mb-3">{error}</p>}

                {result.outcome === 'COUNTER' && (
                  <div className="flex flex-col gap-2">
                    <Button onClick={take} loading={busy} disabled={busy}
                      data-testid="deal-check-take"
                      className="w-full uppercase py-3 flex justify-center">
                      Take this price
                    </Button>
                    <button type="button" onClick={reset}
                      className="label-md text-action py-2" data-testid="deal-check-retry">
                      Try another amount
                    </button>
                  </div>
                )}

                {result.outcome === 'DEAL' && (
                  <Button onClick={addAndClose} loading={busy} disabled={busy}
                    data-testid="deal-check-add"
                    className="w-full uppercase py-3 flex justify-center">
                    Add to cart at {money(Number(result.amount))}
                  </Button>
                )}

                {(result.outcome === 'ALREADY_BETTER' || result.outcome === 'NO_DEAL') && (
                  <Button onClick={addAndClose} loading={busy} disabled={busy}
                    data-testid="deal-check-buy"
                    className="w-full uppercase py-3 flex justify-center">
                    Add to cart at {money(Number(result.effective_price ?? listedAmount))}
                  </Button>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
