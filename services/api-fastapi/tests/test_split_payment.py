"""Split payment (0092): part cash, the rest online or card."""

import unittest
from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import HTTPException

from app.routers import transactions as t
from app.schemas import SettlePaymentRequest
from app.split_payment import cash_share, split_label

USER = SimpleNamespace(id="cashier", role="employee")


class Table:
    def __init__(self, writes): self.writes = writes
    def update(self, row):
        self.writes.append(row)
        return self
    def __getattr__(self, _): return lambda *a, **k: self
    def execute(self): return SimpleNamespace(data=[{"id": "tx"}])


class SettleTests(unittest.TestCase):
    def _settle(self, method="gcash", cash_part=500, source="pos", card_type=None):
        writes = []
        db = SimpleNamespace(table=lambda _: Table(writes))
        tx = {"id": "tx", "status": "open", "payment_status": "unpaid", "total_amount": 800, "order_source": source,
              "delivery": {"delivery_fee": 49}, "items": []}
        with patch.object(t, "get_supabase", return_value=db), patch.object(t, "_payment_status_supported_check", return_value=True), \
             patch.object(t, "split_payment_supported_check", return_value=True), patch.object(t, "_sync_online_order_method"), \
             patch.object(t, "_fetch_transaction_with_items", side_effect=lambda *_: dict(tx)), \
             patch.object(t, "TransactionResponse", side_effect=lambda **k: k):
            t.settle_payment("tx", SettlePaymentRequest(payment_method=method, card_type=card_type, cash_part=cash_part), USER)
        return writes[0]

    def test_records_both_parts(self):
        saved = self._settle()
        self.assertEqual((saved["payment_method"], saved["cash_part"]), ("gcash", 500))

    def test_rest_must_be_online_and_cash_below_the_total(self):
        self.assertEqual(self._settle(cash_part=848)["cash_part"], 848)  # 800 + the 49 fee
        for kwargs in ({"method": "cash"}, {"cash_part": 849}, {"cash_part": 800, "source": "online"}):
            with self.assertRaises(HTTPException) as caught:
                self._settle(**kwargs)
            self.assertEqual(caught.exception.status_code, 400, kwargs)

    def test_ordinary_payment_is_unchanged(self):
        self.assertNotIn("cash_part", self._settle(cash_part=None))


class LabelTests(unittest.TestCase):
    def test_label_and_share(self):
        self.assertEqual(split_label("gcash", {"cash_part": 500}, Decimal("849")), "Cash ₱500.00 + GCash ₱349.00")
        self.assertEqual(split_label("gcash", {"cash_part": None}, Decimal("849")), "gcash")
        # Items edited down after payment: never more cash than the order.
        self.assertEqual(cash_share({"cash_part": 500}, Decimal("300")), Decimal("300"))


if __name__ == "__main__":
    unittest.main()
