import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { TransactionCardType, TransactionPaymentMethod } from '@/lib/api';
import { formatCurrency } from '@/lib/utils';

/** Part cash, the rest by one online method or card. `cash` is the typed text. */
export interface SplitPayment {
  method: string;
  cardType: TransactionCardType | null;
  cash: string;
}

export const EMPTY_SPLIT: SplitPayment = { method: 'gcash', cardType: null, cash: '' };

export const PAYMENT_NAME: Record<string, string> = {
  cash: 'Cash', gcash: 'GCash', card: 'Card', bdo: 'BDO', maya: 'Maya', grab: 'Grab',
};

const POS_METHODS = ['gcash', 'maya', 'bdo', 'card'];

const centavos = (value: number) => Math.round(value * 100) / 100;

/** What's still missing, or null when it can be saved. `total` is the order
 * without any refundable boat deposit, which the cash part can't cover. */
export function splitProblem(split: SplitPayment, total: number): string | null {
  const cash = centavos(Number(split.cash));
  if (!split.cash.trim() || !Number.isFinite(cash) || cash <= 0) return 'Enter the cash part of the split payment';
  if (cash >= centavos(total)) return `The cash part must be less than ${formatCurrency(total)}`;
  if (split.method === 'card' && !split.cardType) return 'Select debit or credit';
  return null;
}

/** Arguments for the API: the online method plus the cash part. */
export function splitBody(split: SplitPayment) {
  return {
    payment_method: split.method as TransactionPaymentMethod,
    card_type: split.method === 'card' ? split.cardType : null,
    cash_part: centavos(Number(split.cash)),
  };
}

/** "Cash ₱500.00 + GCash ₱349.00", or just the method when it isn't split. */
export function paidByLabel(method: string | null | undefined, cashPart: number | null | undefined, total: number): string {
  const name = PAYMENT_NAME[method ?? ''] ?? method ?? '—';
  if (!cashPart || method === 'cash') return name;
  const cash = Math.min(cashPart, total);
  return `Cash ${formatCurrency(cash)} + ${name} ${formatCurrency(centavos(total - cash))}`;
}

export function SplitPaymentFields({ value, onChange, total, deposit = 0, methods = POS_METHODS }: {
  value: SplitPayment;
  onChange: (next: SplitPayment) => void;
  total: number;
  /** Refundable boat deposit, taken with the online part. */
  deposit?: number;
  methods?: string[];
}) {
  const cash = Number(value.cash);
  const problem = splitProblem(value, total);
  const online = Number.isFinite(cash) ? centavos(total + deposit - cash) : total + deposit;
  return (
    <div className="space-y-3 rounded-md border bg-muted/30 p-3">
      <div className="space-y-1">
        <Label htmlFor="split-cash" className="text-xs">Cash part <span className="text-destructive">*</span></Label>
        <Input
          id="split-cash" type="number" inputMode="decimal" min={0} step="0.01" placeholder="0.00"
          value={value.cash} onChange={(e) => onChange({ ...value, cash: e.target.value })} className="h-12 text-base"
        />
        <p className="text-xs text-muted-foreground">Enter the cash you keep, after giving change.</p>
      </div>
      <div className="space-y-1">
        <Label className="text-xs">Rest paid by</Label>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {methods.map((m) => (
            <Button key={m} type="button" aria-pressed={value.method === m} variant={value.method === m ? 'default' : 'outline'} className="h-11 px-2"
              onClick={() => onChange({ ...value, method: m, cardType: null })}>
              {PAYMENT_NAME[m] ?? m}
            </Button>
          ))}
        </div>
      </div>
      {value.method === 'card' && (
        <div className="flex gap-2">
          {(['debit', 'credit'] as const).map((type) => (
            <Button key={type} type="button" aria-pressed={value.cardType === type} className="flex-1 capitalize" variant={value.cardType === type ? 'default' : 'outline'}
              onClick={() => onChange({ ...value, cardType: type })}>{type}</Button>
          ))}
        </div>
      )}
      {value.cash.trim() !== '' && (
        <p aria-live="polite" className={`text-sm font-medium ${problem ? 'text-destructive' : ''}`}>
          {problem ?? `Cash ${formatCurrency(cash)} + ${PAYMENT_NAME[value.method] ?? value.method} ${formatCurrency(online)} = ${formatCurrency(total + deposit)}`}
        </p>
      )}
      {deposit > 0 && (
        <p className="text-xs text-muted-foreground">The {formatCurrency(deposit)} boat deposit is included in the {PAYMENT_NAME[value.method] ?? value.method} part.</p>
      )}
    </div>
  );
}
