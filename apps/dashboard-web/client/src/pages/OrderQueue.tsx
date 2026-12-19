import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useSearch } from 'wouter';
import { toast } from 'sonner';
import { DashboardLayout } from '@/components/DashboardLayout';
import { useAuth } from '@/contexts/AuthContext';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Volume2, VolumeX } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  ApiDigitalOrder,
  ApiProduct,
  ApiTransaction,
  KitchenStatus,
  TransactionStatus,
  createRefund,
  fetchDigitalOrders,
  fetchProducts,
  fetchTransactions,
  voidTransaction,
} from '@/lib/api';
import { formatCurrency, formatDateTime12h, formatTimestamp12h } from '@/lib/utils';
import { POLL_INTERVAL_MS, todayIsoPH } from '@/lib/constants';
import { useVisiblePolling } from '@/hooks/useVisiblePolling';
import { buildDigitalOrderLookup } from '@/lib/digitalOrderLookup';
import { DigitalOrderInfo } from '@/components/shared/DigitalOrderInfo';
import { playOrderReadyBeep } from '@/lib/orderSounds';
import { OnlineOrdersBoard } from '@/components/orders/OnlineOrdersBoard';
import { useTableOrderAlerts } from '@/contexts/TableOrderAlertsContext';

type BadgeVariant = 'default' | 'secondary' | 'destructive' | 'outline' | 'gold';

const STATUS_VARIANT: Record<TransactionStatus, BadgeVariant> = {
  open: 'default',
  closed: 'secondary',
  voided: 'destructive',
};

const KITCHEN_STATUS_VARIANT: Record<KitchenStatus, BadgeVariant> = {
  queued: 'outline',
  preparing: 'secondary',
  ready: 'gold',
  completed: 'default',
};

// Conflates transactions.status and kitchen_status into one dropdown,
// matching SMFC's own StatusFilter -- the two are disjoint value sets
// (open/closed/voided vs queued/preparing/ready/completed) so a single
// union is unambiguous. date + a transactions.status value filter
// server-side (the backend already supports both); a kitchen_status value
// has no backend param and filters client-side after fetch.
type StatusFilterValue = 'all' | TransactionStatus | KitchenStatus;

const TRANSACTION_STATUS_VALUES: TransactionStatus[] = ['open', 'closed', 'voided'];
const KITCHEN_STATUS_VALUES: KitchenStatus[] = ['queued', 'preparing', 'ready', 'completed'];

const PAGE_SIZE = 10;

// Mirrors refunds.py: stock goes back unless the kitchen completed the
// order -- except a double punch, where only one of the two was cooked.
function refundReturnsStock(t: ApiTransaction | null, reason: string): boolean {
  return t?.kitchen_status !== 'completed' || reason.trim().toLowerCase().startsWith('double punch');
}

// Days of approved online orders the selected date needs: back to the chosen
// date, plus 8 because an advance order can be placed up to 7 days before
// it's cooked; capped at the API's 30.
function digitalOrderDaysFor(date: string): number {
  const today = Date.parse(`${todayIsoPH()}T00:00:00+08:00`);
  const chosen = date ? Date.parse(`${date}T00:00:00+08:00`) : today;
  const back = Number.isFinite(chosen) ? Math.ceil((today - chosen) / 86_400_000) : 0;
  return Math.min(30, Math.max(0, back) + 8);
}

export default function OrderQueue() {
  // Kitchen accounts see order status only -- voids and refunds are cashier work.
  const readOnly = useAuth().user?.role === 'kitchen';
  const [location, navigate] = useLocation();
  // In-store orders vs website orders (?tab=online). Kitchen accounts keep
  // the read-only in-store view only.
  const search = useSearch();
  const tab: 'store' | 'online' = !readOnly && new URLSearchParams(search).get('tab') === 'online' ? 'online' : 'store';
  const { pendingOnlineCount } = useTableOrderAlerts();
  const [boardPending, setBoardPending] = useState<number | null>(null);
  const onlinePending = boardPending ?? pendingOnlineCount;
  const setTab = (next: 'store' | 'online') => navigate(next === 'online' ? `${location}?tab=online` : location, { replace: true });
  const [transactions, setTransactions] = useState<ApiTransaction[]>([]);
  const [products, setProducts] = useState<ApiProduct[]>([]);
  const [digitalOrderLookup, setDigitalOrderLookup] = useState<Map<string, ApiDigitalOrder>>(new Map());
  const [loading, setLoading] = useState(true);
  const [voidTarget, setVoidTarget] = useState<ApiTransaction | null>(null);
  const [voidReason, setVoidReason] = useState('');
  const [voiding, setVoiding] = useState(false);

  // WS-12: Refund is the correction path once an order is past `queued`
  // -- void no longer works there (see the narrowed backend gate). Since
  // 2026-11-07 the refund happens right away with only a reason; the Refund
  // Approval tab keeps it as history.
  const [refundTarget, setRefundTarget] = useState<ApiTransaction | null>(null);
  const [refundReason, setRefundReason] = useState('');
  const [refunding, setRefunding] = useState(false);

  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilterValue>('all');
  const [dateFilter, setDateFilter] = useState(todayIsoPH());
  const [sortOrder, setSortOrder] = useState<'newest' | 'oldest'>('newest');
  const [page, setPage] = useState(1);
  const [soundOn, setSoundOn] = useState(true);
  const seenReadyIdsRef = useRef<Set<string> | null>(null);

  useEffect(() => {
    fetchProducts(false) // Retired products still have valid historical order lines.
      .then(setProducts)
      .catch((e) => toast.error(`Failed to load products: ${e instanceof Error ? e.message : 'Unknown error'}`));
  }, []);

  const load = useCallback(() => {
    if (tab === 'online') return; // the Online board polls its own list
    const transactionStatusParam = (TRANSACTION_STATUS_VALUES as string[]).includes(statusFilter)
      ? (statusFilter as TransactionStatus)
      : undefined;
    Promise.all([
      fetchTransactions({ date: dateFilter || undefined, status: transactionStatusParam }),
      // Only the days this view can show (it used to pull up to 200 approved
      // orders from all time on every poll -- 2026-11-11 quota fix).
      fetchDigitalOrders('approved', digitalOrderDaysFor(dateFilter)),
    ])
      .then(([data, digitalOrders]) => {
        setTransactions(data);
        setDigitalOrderLookup(buildDigitalOrderLookup(digitalOrders));

        // Chime on any order newly seen in "ready" -- skip the very first
        // load (ref starts null) so opening the page doesn't chime for
        // every already-ready order.
        const readyIds = new Set(data.filter((t) => t.kitchen_status === 'ready').map((t) => t.id));
        if (seenReadyIdsRef.current) {
          const isNew = Array.from(readyIds).some((id) => !seenReadyIdsRef.current!.has(id));
          if (isNew && soundOn) playOrderReadyBeep();
        }
        seenReadyIdsRef.current = readyIds;
      })
      .catch((e) => toast.error(`Failed to load orders: ${e instanceof Error ? e.message : 'Unknown error'}`))
      .finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dateFilter, statusFilter, soundOn, tab]);

  useVisiblePolling(load, POLL_INTERVAL_MS);

  useEffect(() => {
    setPage(1);
  }, [searchQuery, statusFilter, dateFilter, sortOrder]);

  const transactionById = useMemo(() => {
    const map = new Map<string, ApiTransaction>();
    for (const t of transactions) map.set(t.id, t);
    return map;
  }, [transactions]);

  const productNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of products) {
      for (const size of p.sizes) {
        map.set(size.id, p.name);
      }
    }
    return map;
  }, [products]);

  const filteredTransactions = useMemo(() => {
    let list = transactions;
    if ((KITCHEN_STATUS_VALUES as string[]).includes(statusFilter)) {
      list = list.filter((t) => t.kitchen_status === statusFilter);
    }
    const q = searchQuery.trim().toLowerCase();
    if (q) {
      list = list.filter(
        (t) =>
          t.id.toLowerCase().includes(q) ||
          `#${t.order_number ?? ''}`.includes(q) ||
          String(t.order_number ?? '').includes(q) ||
          t.items.some((i) => (productNameById.get(i.product_size_id) || '').toLowerCase().includes(q))
      );
    }
    // An advance order is listed on its pickup day, at its pickup time.
    const at = (t: ApiTransaction) => new Date(t.scheduled_for || t.opened_at).getTime();
    const sorted = [...list].sort((a, b) => (sortOrder === 'newest' ? at(b) - at(a) : at(a) - at(b)));
    return sorted;
  }, [transactions, statusFilter, searchQuery, productNameById, sortOrder]);

  const totalPages = Math.max(1, Math.ceil(filteredTransactions.length / PAGE_SIZE));
  // Clamp at read time rather than via a reconciling effect -- a poll can
  // shrink the filtered result set (e.g. an order leaves "ready") without
  // any of the filter/sort/search inputs changing, so the effect that
  // resets `page` to 1 on those inputs never fires; reading a clamped
  // value here means a stale `page` can never point past the real last
  // page and strand the view on a blank slice.
  const currentPage = Math.min(page, totalPages);
  const pageTransactions = filteredTransactions.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

  async function handleVoid() {
    if (!voidTarget) return;
    if (!voidReason.trim()) {
      toast.error('A void reason is required');
      return;
    }
    setVoiding(true);
    try {
      await voidTransaction(voidTarget.id, voidReason.trim());
      toast.success('Order voided');
      setVoidTarget(null);
      setVoidReason('');
      load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to void order');
    } finally {
      setVoiding(false);
    }
  }

  async function handleRefund() {
    if (!refundTarget) return;
    if (!refundReason.trim()) {
      toast.error('A reason is required');
      return;
    }
    setRefunding(true);
    try {
      await createRefund({ transaction_id: refundTarget.id, reason: refundReason.trim() });
      const paidCash = refundTarget.payment_status === 'paid' && (refundTarget.payment_method === 'cash' || !!refundTarget.cash_part);
      toast.success(
        `Order refunded${refundReturnsStock(refundTarget, refundReason) ? ' and stock returned' : ''}.` +
          (paidCash ? ' Pay the customer, then record it in Shift Reports → Cash refund.' : ''),
      );
      setRefundTarget(null);
      setRefundReason('');
      load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to refund order');
    } finally {
      setRefunding(false);
    }
  }

  return (
    <DashboardLayout title="Order Queue">
      {!readOnly && (
        <div className="flex gap-2 px-6 pt-6" role="tablist" aria-label="Order source">
          <Button role="tab" aria-selected={tab === 'store'} variant={tab === 'store' ? 'default' : 'outline'} className="min-h-10" onClick={() => setTab('store')}>
            In-store
          </Button>
          <Button role="tab" aria-selected={tab === 'online'} variant={tab === 'online' ? 'default' : 'outline'} className="min-h-10 gap-2" onClick={() => setTab('online')}>
            Online
            {onlinePending > 0 && (
              <span className="rounded-full bg-amber-500 px-2 text-xs font-semibold text-white">{onlinePending} pending</span>
            )}
          </Button>
        </div>
      )}
      {tab === 'online' ? (
        <div className="p-6">
          <OnlineOrdersBoard onPendingCount={setBoardPending} />
        </div>
      ) : (
      <div className="p-6 space-y-3">
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1">
            <label className="text-xs text-muted-foreground">Search</label>
            <Input
              placeholder="Order id or item name"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-48"
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs text-muted-foreground">Status</label>
            <Select value={statusFilter} onValueChange={(v) => setStatusFilter(v as StatusFilterValue)}>
              <SelectTrigger className="w-40">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All statuses</SelectItem>
                <SelectItem value="open">Open</SelectItem>
                <SelectItem value="closed">Closed</SelectItem>
                <SelectItem value="voided">Voided</SelectItem>
                <SelectItem value="queued">Kitchen: Queued</SelectItem>
                <SelectItem value="preparing">Kitchen: Preparing</SelectItem>
                <SelectItem value="ready">Kitchen: Ready</SelectItem>
                <SelectItem value="completed">Kitchen: Completed</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <label className="text-xs text-muted-foreground">Date</label>
            <Input type="date" value={dateFilter} onChange={(e) => setDateFilter(e.target.value)} className="w-40" />
            {/* A cleared native date input silently switches the fetch to
                unbounded/all-time -- unlike Status, which has an explicit
                "All statuses" option, there's no way to select that scope
                on purpose here, so make the resulting state visible rather
                than a silent, unindicated change. */}
            {!dateFilter && <p className="text-xs text-muted-foreground">Showing all dates</p>}
          </div>
          <div className="space-y-1">
            <label className="text-xs text-muted-foreground">Sort</label>
            <Select value={sortOrder} onValueChange={(v) => setSortOrder(v as 'newest' | 'oldest')}>
              <SelectTrigger className="w-36">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="newest">Newest first</SelectItem>
                <SelectItem value="oldest">Oldest first</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <Button
            size="icon"
            variant="outline"
            onClick={() => setSoundOn((v) => !v)}
            aria-label={soundOn ? 'Mute order-ready sound' : 'Unmute order-ready sound'}
            title={soundOn ? 'Mute order-ready sound' : 'Unmute order-ready sound'}
          >
            {soundOn ? <Volume2 className="w-4 h-4" /> : <VolumeX className="w-4 h-4" />}
          </Button>
        </div>

        {loading && <p className="text-sm text-muted-foreground">Loading orders...</p>}
        {!loading && filteredTransactions.length === 0 && (
          <p className="text-sm text-muted-foreground">No orders match these filters.</p>
        )}
        {pageTransactions.map((t) => {
          const digitalOrder = digitalOrderLookup.get(t.id);
          const heldIngredients = Array.from(new Set(t.items.flatMap((i) => i.held_ingredients)));
          const addonSummary = t.items
            .flatMap((i) => i.addons)
            .map((a) => `${a.addon_name ?? 'Add-on'}${a.quantity > 1 ? ` x${a.quantity}` : ''}`);
          return (
          <Card key={t.id}>
            <CardContent className="py-3 flex items-center justify-between">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <span className="font-corp-display text-sm font-semibold" title={t.id}>
                    {t.order_number != null ? `#${t.order_number}` : t.id.slice(0, 8)}
                  </span>
                  <Badge variant={STATUS_VARIANT[t.status]}>{t.status}</Badge>
                  <Badge variant={KITCHEN_STATUS_VARIANT[t.kitchen_status]}>{t.kitchen_status}</Badge>
                  {t.table_number != null && (
                    <Badge variant="outline">
                      Table {t.table_number}
                      {t.guest_count ? ` · ${t.guest_count} guests` : ''}
                    </Badge>
                  )}
                  {t.order_type === 'delivery' && (
                    <Badge variant="outline">Delivery{t.delivery?.barangay ? ` · ${t.delivery.barangay}` : ''}</Badge>
                  )}
                  {t.is_owner_request && <Badge variant="secondary">Owner's Request</Badge>}
                  {t.related_transaction_id && (
                    <Badge variant="outline">
                      Add-on to Order{' '}
                      {transactionById.get(t.related_transaction_id)?.order_number != null
                        ? `#${transactionById.get(t.related_transaction_id)!.order_number}`
                        : `#${t.related_transaction_id.slice(0, 8)}`}
                    </Badge>
                  )}
                </div>
                <p className="text-sm text-muted-foreground">
                  {t.items.length} item{t.items.length === 1 ? '' : 's'} --{' '}
                  {t.scheduled_for
                    ? `for ${formatDateTime12h(t.scheduled_for)} · punched ${formatDateTime12h(t.opened_at)}`
                    : `opened ${formatTimestamp12h(t.opened_at)}`}
                </p>
                {(t.discount_amount > 0 || t.tax_amount > 0) && (
                  <p className="text-xs text-muted-foreground">
                    {t.discount_amount > 0 && <>Discount: -{formatCurrency(t.discount_amount)} </>}
                    {t.tax_amount > 0 && <>Tax: {formatCurrency(t.tax_amount)}</>}
                  </p>
                )}
                {heldIngredients.length > 0 && (
                  <p className="text-xs text-destructive">-- hold: {heldIngredients.join(', ')}</p>
                )}
                {addonSummary.length > 0 && (
                  <p className="text-xs text-muted-foreground">+ {addonSummary.join(', ')}</p>
                )}
                {digitalOrder && <DigitalOrderInfo order={digitalOrder} />}
              </div>
              <div className="flex items-center gap-3">
                <span className="font-semibold">{formatCurrency(t.total_amount)}</span>
                {!readOnly && t.status === 'open' && t.kitchen_status === 'queued' && (
                  <Button variant="destructive" size="sm" onClick={() => setVoidTarget(t)}>
                    Void
                  </Button>
                )}
                {!readOnly && t.status !== 'voided' && t.kitchen_status !== 'queued' && (
                  <Button variant="outline" size="sm" onClick={() => setRefundTarget(t)}>
                    Refund
                  </Button>
                )}
                {t.status === 'closed' && t.order_type === 'dine_in' && t.table_number != null && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      navigate(
                        `/pos?addon_to=${t.id}&table=${t.table_number}${t.guest_count ? `&guests=${t.guest_count}` : ''}`
                      )
                    }
                  >
                    Add Order
                  </Button>
                )}
              </div>
            </CardContent>
          </Card>
          );
        })}

        {!loading && totalPages > 1 && (
          <div className="flex items-center justify-center gap-2 pt-2">
            <Button size="sm" variant="outline" disabled={currentPage === 1} onClick={() => setPage(currentPage - 1)}>
              Prev
            </Button>
            {Array.from({ length: totalPages }, (_, i) => i + 1).map((n) => (
              <Button
                key={n}
                size="sm"
                variant={n === currentPage ? 'default' : 'outline'}
                onClick={() => setPage(n)}
              >
                {n}
              </Button>
            ))}
            <Button size="sm" variant="outline" disabled={currentPage === totalPages} onClick={() => setPage(currentPage + 1)}>
              Next
            </Button>
          </div>
        )}
      </div>
      )}

      <Dialog open={!!voidTarget} onOpenChange={(open) => !open && setVoidTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Void order {voidTarget?.order_number != null ? `#${voidTarget.order_number}` : voidTarget?.id.slice(0, 8)}
            </DialogTitle>
          </DialogHeader>
          <Input
            placeholder="Reason for voiding"
            value={voidReason}
            onChange={(e) => setVoidReason(e.target.value)}
          />
          <DialogFooter>
            <Button variant="destructive" disabled={voiding} onClick={handleVoid}>
              {voiding ? 'Voiding...' : 'Confirm void'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!refundTarget} onOpenChange={(open) => !open && setRefundTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Refund order{' '}
              {refundTarget?.order_number != null ? `#${refundTarget.order_number}` : refundTarget?.id.slice(0, 8)}
            </DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            This order is already {refundTarget?.kitchen_status}. Refunding cancels it right away
            {refundReturnsStock(refundTarget, refundReason)
              ? ' and returns its stock.'
              : ' (stock is not returned, since the food was served -- pick Double punch if it was never cooked).'}{' '}
            State the reason for the refund.
          </p>
          <div className="flex flex-wrap gap-2">
            {['Double punch', 'Customer cancelled', 'Wrong order'].map((preset) => (
              <Button key={preset} type="button" size="sm" variant="secondary" onClick={() => setRefundReason(preset)}>
                {preset}
              </Button>
            ))}
          </div>
          <Input
            placeholder="Reason for refund"
            value={refundReason}
            onChange={(e) => setRefundReason(e.target.value)}
          />
          <DialogFooter>
            <Button disabled={refunding || !refundReason.trim()} onClick={handleRefund}>
              {refunding ? 'Refunding...' : 'Confirm refund'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </DashboardLayout>
  );
}
