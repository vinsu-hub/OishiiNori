-- Split payment: one order paid partly in cash, partly online (2026-12-20).
--
-- payment_method holds the online/card method as usual; cash_part is the cash
-- received on top of it. The online part is always the rest of the order
-- total, so the two can't disagree. null = not split (every existing order).
-- Excludes the refundable Sushi Boat deposit, which has its own ledger.

alter table transactions add column if not exists cash_part numeric(12, 2);
alter table transactions drop constraint if exists transactions_cash_part_positive;
alter table transactions add constraint transactions_cash_part_positive check (cash_part is null or cash_part > 0);

notify pgrst, 'reload schema';
