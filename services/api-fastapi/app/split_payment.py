"""Split payment (migration 0092): an order paid partly in cash. The order's
payment_method is the online/card method, `cash_part` the cash; the online
part is the rest, so both always add up to the order."""

from decimal import Decimal

from postgrest.exceptions import APIError

METHOD_NAMES = {"gcash": "GCash", "bdo": "BDO", "maya": "Maya", "card": "Card"}


_supported: bool | None = None


def split_payment_supported_check(supabase) -> bool:
    """Feature-detects migration 0092 (transactions.cash_part)."""
    global _supported
    if _supported is None:
        try:
            supabase.table("transactions").select("cash_part").limit(1).execute()
            _supported = True
        except APIError:
            _supported = False
    return _supported


def cash_share(row: dict | None, received: Decimal) -> Decimal:
    """Cash in `received`, for an order whose payment_method isn't cash. An
    item edit can drop the total below the recorded cash, hence the cap."""
    part = Decimal(str((row or {}).get("cash_part") or 0))
    return min(part, max(received, Decimal("0")))


def split_label(method: str | None, row: dict | None, received: Decimal) -> str | None:
    """"Cash ₱500.00 + GCash ₱349.00", or the method unchanged."""
    cash = cash_share(row, received)
    if not cash or not method or method.lower() == "cash":
        return method
    return f"Cash ₱{cash:,.2f} + {METHOD_NAMES.get(method.lower(), method)} ₱{received - cash:,.2f}"
