import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from fastapi import HTTPException

from app.ph_time import today_ph
from app.routers import business_days, digital_menu
from app.schemas import CreateDigitalOrderRequest


def _db(paused_on):
    db = MagicMock()
    chain = db.table.return_value.select.return_value.eq.return_value.maybe_single.return_value
    chain.execute.return_value = SimpleNamespace(data={"online_orders_paused_on": paused_on})
    return db


class PausedFlagTests(unittest.TestCase):
    def test_paused_only_on_the_day_it_was_set(self):
        self.assertTrue(business_days.online_orders_paused(_db(today_ph().isoformat())))
        yesterday = (today_ph() - timedelta(days=1)).isoformat()
        self.assertFalse(business_days.online_orders_paused(_db(yesterday)))
        self.assertFalse(business_days.online_orders_paused(_db(None)))


class SubmitGuardTests(unittest.TestCase):
    def _submit(self, channel, scheduled_for=None, table=None):
        body = CreateDigitalOrderRequest(
            order_channel=channel, table_number=table, payment_method="cash", scheduled_for=scheduled_for,
            items=[{"product_size_id": "s1", "quantity": 1}], customer_name="A", customer_phone="09171234567")
        request = SimpleNamespace(headers={}, client=SimpleNamespace(host="1.2.3.4"))
        with patch.object(digital_menu, "get_supabase", return_value=MagicMock()), \
             patch.object(digital_menu, "local_rate_limit"), patch.object(digital_menu, "enforce_rate_limit"), \
             patch.object(digital_menu, "check_idempotency_key", return_value=None), \
             patch.object(digital_menu, "client_ip", return_value="1.2.3.4"), \
             patch.object(digital_menu, "is_open_today", return_value=True), \
             patch.object(digital_menu, "online_orders_paused", return_value=True):
            try:
                digital_menu.submit_digital_order(body, request)
            except HTTPException as e:
                return e.detail
            except Exception:
                return None  # got past the guard into code these mocks don't cover
        return None

    def test_today_delivery_and_pickup_are_refused(self):
        self.assertEqual(self._submit("delivery"), digital_menu.PAUSED_MESSAGE)
        soon = datetime.now(timezone.utc) + timedelta(hours=1)
        if (soon + timedelta(hours=8)).date() == today_ph():
            self.assertEqual(self._submit("pickup", soon), digital_menu.PAUSED_MESSAGE)

    def test_another_day_and_table_orders_still_go_in(self):
        later = datetime.now(timezone.utc) + timedelta(days=2)
        self.assertNotEqual(self._submit("pickup", later), digital_menu.PAUSED_MESSAGE)
        self.assertNotEqual(self._submit("dine_in_qr", table=3), digital_menu.PAUSED_MESSAGE)


if __name__ == "__main__":
    unittest.main()
