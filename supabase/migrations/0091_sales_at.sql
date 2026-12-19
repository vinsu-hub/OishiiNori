-- Sales day of an advance order, the missing California Platter size, and
-- how a boat deposit was paid (2026-12-20, Sir Joe's report).
--
-- 1. transactions.sales_at: when an order counts as a sale. An advance order
--    punched Dec 15 for pickup Dec 19 is a Dec 19 sale. Generated, so it
--    follows a reschedule and is right for past orders too. opened_at stays
--    "when it was punched" (order numbers, kitchen timers, the cash drawer).
-- 2. digital_orders.history_at: the same for the order log. A declined order
--    stays on the day it was placed.
-- 3. California Platter "32 pcs with mango" was added in Menu Editing, which
--    didn't create its piece count, so the kitchen couldn't log its rolls.
--    Copied from the "w/o mango" size (same 32 California Maki pieces).
-- 4. sushi_boat_deposits.deposit_method: null = paid like its order (as before).
--
-- Only adds columns, indexes and rows: safe to apply before the code.

alter table transactions add column if not exists sales_at timestamptz
  generated always as (coalesce(scheduled_for, opened_at)) stored;
create index if not exists idx_transactions_sales_at on transactions (sales_at);

alter table digital_orders add column if not exists history_at timestamptz
  generated always as (case when status = 'rejected' then created_at else coalesce(scheduled_for, created_at) end) stored;
create index if not exists idx_digital_orders_history_at on digital_orders (history_at);

alter table sushi_boat_deposits add column if not exists deposit_method text;

insert into bundle_components (product_size_id, draws_from, total_pieces, allocation_method, notes)
select target.id, src.draws_from, src.total_pieces, src.allocation_method, 'Copied from 32 pcs w/o mango (0091)'
  from product_sizes target
  join products p on p.id = target.product_id and p.name = 'California Platter' and p.is_bundle
  join product_sizes base on base.product_id = p.id and base.size_label = '32 pcs w/o mango'
  join bundle_components src on src.product_size_id = base.id
  where target.size_label = '32 pcs with mango'
on conflict (product_size_id) do nothing;

insert into bundle_default_mix (product_size_id, roll_product_id, pieces)
select target.id, m.roll_product_id, m.pieces
  from product_sizes target
  join products p on p.id = target.product_id and p.name = 'California Platter' and p.is_bundle
  join product_sizes base on base.product_id = p.id and base.size_label = '32 pcs w/o mango'
  join bundle_default_mix m on m.product_size_id = base.id
  where target.size_label = '32 pcs with mango'
    and not exists (select 1 from bundle_default_mix x where x.product_size_id = target.id);

notify pgrst, 'reload schema';
