import { useEffect, useState } from 'react';
import { fetchOrderHistory, type OrderHistoryEntry } from '@/lib/api';
import { formatCurrency, formatTimestamp12h } from '@/lib/utils';

const phDateTime = new Intl.DateTimeFormat('en-PH', {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Manila',
});

// The delivery fee goes to the dedicated rider, so it's kept out of Due and
// Recorded paid. Paid in cash, the rider keeps it from the customer; paid any
// other way (GCash, card, online wallet), the restaurant owes it to the rider
// from the drawer -- a deductible.
function foodDue(order: OrderHistoryEntry) {
  return Math.max(0, order.total_due - order.delivery_fee);
}

function foodPaid(order: OrderHistoryEntry) {
  return Math.max(0, order.recorded_paid - order.delivery_fee);
}

function feeTag(order: OrderHistoryEntry): 'pending' | 'rider' | 'deductible' {
  if (order.payment_status !== 'paid') return 'pending';
  return order.payment_method === 'cash' ? 'rider' : 'deductible';
}

/** Calendar-date (an advance order's pickup date) order detail alongside the immutable shift cash snapshot. */
export function DailyOrderAudit({ date }: { date: string }) {
  const [allOrders, setOrders] = useState<OrderHistoryEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setOrders(null);
    setError(null);
    fetchOrderHistory(date)
      .then((rows) => { if (active) setOrders(rows); })
      .catch((reason) => { if (active) setError(reason instanceof Error ? reason.message : 'Could not load orders'); });
    return () => { active = false; };
  }, [date]);

  // A declined online order was never a sale: listed apart, in no total.
  const orders = allOrders?.filter((order) => order.status !== 'rejected') ?? null;
  const declined = allOrders?.filter((order) => order.status === 'rejected') ?? [];

  return <section className="border-t pt-4">
    <h3 className="mb-1 text-sm font-bold">Orders for {date}</h3>
    <p className="mb-3 text-xs text-muted-foreground">Includes pending and unpaid orders. An advance order is listed on its pickup or delivery day, not the day it was punched. The cash drawer above counts payments collected during the shift, so these totals are for checking individual orders.</p>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {!error && !orders && <p className="text-sm text-muted-foreground">Loading orders…</p>}
    {orders && <>
      <p className="mb-3 text-xs text-muted-foreground">
        {orders.length} orders · {orders.filter((order) => order.payment_status === 'paid').length} paid ·{' '}
        {formatCurrency(orders.reduce((sum, order) => sum + (order.discount?.amount ?? 0), 0))} discounts ·{' '}
        {formatCurrency(orders.reduce((sum, order) => sum + order.delivery_fee, 0))} delivery fees (deductible{' '}
        {formatCurrency(orders.filter((order) => feeTag(order) === 'deductible').reduce((sum, order) => sum + order.delivery_fee, 0))})
      </p>
      <div className="overflow-x-auto rounded-md border">
        <table className="w-full min-w-[880px] text-left text-xs">
          <thead className="bg-muted/60">
            <tr className="border-b">
              <th className="px-2 py-2">Order / time</th>
              <th className="px-2 py-2">Type</th>
              <th className="px-2 py-2">Payment</th>
              <th className="px-2 py-2">Status</th>
              <th className="px-2 py-2 text-right">Due</th>
              <th className="px-2 py-2 text-right">Discount</th>
              <th className="px-2 py-2 text-right">Delivery payment</th>
              <th className="px-2 py-2 text-right">Recorded paid</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((order) => <tr key={order.id} className="border-b align-top last:border-0">
              <td className="px-2 py-2">
                <details>
                  <summary className="cursor-pointer font-semibold">#{order.order_number ?? '—'} · {formatTimestamp12h(order.sales_at)}</summary>
                  {order.scheduled_for && <p className="mt-0.5 text-[11px] text-muted-foreground">Placed {phDateTime.format(new Date(order.placed_at))} · for {phDateTime.format(new Date(order.scheduled_for))}</p>}
                  <div className="mt-2 min-w-60 space-y-1 font-normal text-muted-foreground">
                    {order.cashier_name && <p>Cashier: {order.cashier_name}</p>}
                    {order.customer_name && <p>Customer: {order.customer_name}</p>}
                    {order.lines.map((line, index) => <p key={index}>{line.quantity} × {line.name} · {formatCurrency(line.quantity * line.unit_price)}{line.discount_amount > 0 ? ` · discount ${formatCurrency(line.discount_amount)}` : ''}</p>)}
                    {order.order_addons.map((addon, index) => <p key={`addon-${index}`}>+ {addon.quantity} × {addon.name} · {formatCurrency(addon.quantity * addon.unit_price)}</p>)}
                    {order.delivery_fee > 0 && <p>Delivery fee: {formatCurrency(order.delivery_fee)}</p>}
                    {order.discount && <p>Discount: {order.discount.name} · {order.discount.scope === 'one_unit' ? `one unit of ${order.discount.item_name}` : 'whole order'}</p>}
                    {order.outstanding > 0 && <p>Outstanding: {formatCurrency(order.outstanding)}</p>}
                    {order.transaction_id && <p>Transaction ID: {order.transaction_id}</p>}
                  </div>
                </details>
              </td>
              <td className="px-2 py-2">{order.labels.join(' · ')}</td>
              <td className="px-2 py-2">{order.payment_method === 'grab' ? 'Grab settlement' : order.payment_method ?? 'Unrecorded'}</td>
              <td className="px-2 py-2">{order.status} · {order.payment_status}</td>
              <td className="px-2 py-2 text-right tabular-nums">{formatCurrency(foodDue(order))}</td>
              <td className="px-2 py-2 text-right tabular-nums">{formatCurrency(order.discount?.amount ?? 0)}</td>
              <td className="px-2 py-2 text-right tabular-nums">
                {order.delivery_fee > 0 ? <>
                  {formatCurrency(order.delivery_fee)}
                  <span className={`mt-0.5 block text-[10px] font-semibold ${feeTag(order) === 'deductible' ? 'text-amber-700' : 'text-muted-foreground'}`}>
                    {feeTag(order) === 'deductible' ? 'Deductible · pay rider' : feeTag(order) === 'rider' ? 'Rider keeps' : 'Pending'}
                  </span>
                </> : '—'}
              </td>
              <td className="px-2 py-2 text-right tabular-nums">{formatCurrency(foodPaid(order))}</td>
            </tr>)}
          </tbody>
        </table>
      </div>
      {declined.length > 0 && <details className="mt-3 rounded-md border px-3 py-2 text-xs">
        <summary className="cursor-pointer font-semibold">Declined orders (not sales) · {declined.length}</summary>
        <ul className="mt-2 space-y-2">
          {declined.map((order) => <li key={order.id} className="text-muted-foreground">
            <p className="font-medium text-foreground">#{order.order_number ?? '—'} · placed {phDateTime.format(new Date(order.placed_at))}{order.scheduled_for ? ` · wanted for ${phDateTime.format(new Date(order.scheduled_for))}` : ''}{order.customer_name ? ` · ${order.customer_name}` : ''}</p>
            <p>{order.lines.map((line) => `${line.quantity} × ${line.name}`).join(', ')} · {formatCurrency(order.total_due)}</p>
            {order.rejected_reason && <p>Reason: {order.rejected_reason}</p>}
          </li>)}
        </ul>
      </details>}
    </>}
  </section>;
}
