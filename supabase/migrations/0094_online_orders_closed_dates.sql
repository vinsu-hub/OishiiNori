-- Dates with no online ordering at all (delivery/pickup, including advance
-- orders scheduled for those days). Table QR orders are not affected.
-- Seeded with Dec 31 and Jan 1 as asked by the owner; edit on the Online Orders board.
alter table business_settings
  add column if not exists online_orders_closed_dates date[] not null default '{}';

update business_settings
   set online_orders_closed_dates = array(
         select distinct d from unnest(online_orders_closed_dates || array['2026-12-31','2027-01-01']::date[]) d order by d)
 where id = 1;

notify pgrst, 'reload schema';
