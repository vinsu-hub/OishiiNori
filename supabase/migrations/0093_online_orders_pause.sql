-- "Not accepting online orders for today" switch (Online Orders board).
-- Holds the PH date it was turned on; any other date means orders are open,
-- so it turns itself off at midnight. Null = not paused.
alter table business_settings add column if not exists online_orders_paused_on date;

notify pgrst, 'reload schema';
