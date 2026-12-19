"""Cashier shift ledger and immutable report snapshots (migration 0069)."""

import logging
from datetime import datetime, timezone
from decimal import Decimal
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from postgrest.exceptions import APIError
from pydantic import BaseModel, Field

from app.auth import CurrentUser, get_current_user
from app.deps import get_supabase
from app.routers.sales_insights import _page_rows, ID_BATCH_SIZE
from app.split_payment import cash_share, split_payment_supported_check

router = APIRouter(tags=["shift-reports"])


def money(value) -> Decimal:
    return Decimal(str(value or 0)).quantize(Decimal("0.01"))


def _front_of_house(user: CurrentUser) -> None:
    if user.role in ("kitchen", "rider", "stocker"):
        raise HTTPException(status_code=403, detail="This account cannot access shift reports")


def _open_v1(db) -> dict:
    from app.routers.business_days import fetch_open_shift
    shift = fetch_open_shift(db)
    if not shift or shift.get("report_version") != 1:
        raise HTTPException(status_code=409, detail="No report-enabled shift is open")
    return shift


class MovementIn(BaseModel):
    kind: Literal["paid_in", "owner_transfer", "cash_refund"]
    purpose: str = Field(min_length=1, max_length=240)
    amount: float = Field(gt=0)
    transaction_id: str | None = None


@router.post("/shift-reports/movements")
def record_movement(body: MovementIn, user: CurrentUser = Depends(get_current_user)):
    _front_of_house(user)
    db = get_supabase()
    shift = _open_v1(db)
    if body.kind == "cash_refund":
        if not body.transaction_id:
            raise HTTPException(status_code=400, detail="Choose a voided paid order")
        split = ",cash_part" if split_payment_supported_check(db) else ""
        tx = (db.table("transactions").select("id,status,payment_status,total_amount" + split)
              .eq("id", body.transaction_id).maybe_single().execute().data)
        if not tx or tx["status"] != "voided" or tx["payment_status"] != "paid":
            raise HTTPException(status_code=409, detail="Refund payout requires a voided paid order")
        approved = (db.table("refunds").select("id").eq("transaction_id", body.transaction_id)
                    .eq("status", "approved").limit(1).execute().data)
        # A queued order may be voided directly; later orders require approval.
        # A split order may get back only its cash part from the drawer, with
        # the online part returned online.
        allowed = {money(tx["total_amount"])}
        if tx.get("cash_part"):
            allowed.add(min(money(tx["cash_part"]), money(tx["total_amount"])))
        if not approved and money(body.amount) not in allowed:
            raise HTTPException(status_code=400, detail="Enter the full refund amount")
        if money(body.amount) not in allowed:
            raise HTTPException(status_code=400, detail="Only full cash refunds are supported")
    elif body.transaction_id:
        raise HTTPException(status_code=400, detail="Transaction is only used for cash refunds")
    try:
        row = db.table("shift_cash_movements").insert({
            "business_day_id": shift["id"], "kind": body.kind,
            "purpose": body.purpose.strip(), "amount": str(money(body.amount)),
            "transaction_id": body.transaction_id, "recorded_by": user.id,
        }).execute().data[0]
    except Exception as exc:
        if "shift_cash_refund_once" in str(exc):
            raise HTTPException(status_code=409, detail="Cash refund was already recorded") from exc
        raise
    return {**row, "recorded_by_name": user.full_name}


def _sales(db, start: str, end: str) -> list[dict]:
    fields = ("id,opened_at,paid_at,total_amount,discount_amount,tax_amount,"
              "payment_method,card_type,order_source,payment_status,status"
              + (",cash_part" if split_payment_supported_check(db) else ""))
    # Immediate payments have paid_at=NULL in the existing POS schema. COD
    # settlements carry paid_at and belong to the shift that collected them.
    immediate = _page_rows(db.table("transactions").select(fields)
                           .gte("opened_at", start).lt("opened_at", end)
                           .is_("paid_at", "null").eq("payment_status", "paid")
                           .order("id"))
    settled = _page_rows(db.table("transactions").select(fields)
                         .gte("paid_at", start).lt("paid_at", end)
                         .eq("payment_status", "paid").order("id"))
    return immediate + settled


def _boat_deposit_cash(db, start: str, end: str) -> tuple[Decimal, Decimal]:
    """(cash in, cash out) of Sushi Boat deposits during the shift. Deposits
    are refundable, so they sit in the drawer but never in sales: collected
    in cash adds to expected cash, a refund handed back in cash takes it
    out (2026-11-11)."""
    collected = _page_rows(db.table("sushi_boat_deposits")
                           .select("id,amount,transaction_id,digital_order_id,deposit_method")
                           .gte("collected_at", start).lt("collected_at", end).order("id"))
    # Staff say how a deposit was paid (0091); older ones are taken as paid
    # like their order.
    unknown = [r for r in collected if not r.get("deposit_method")]
    tx_ids = list({r["transaction_id"] for r in unknown if r.get("transaction_id")})
    order_ids = list({r["digital_order_id"] for r in unknown if r.get("digital_order_id")})
    cash_sources: set[str] = set()
    for offset in range(0, len(tx_ids), ID_BATCH_SIZE):
        cash_sources |= {row["id"] for row in _page_rows(db.table("transactions").select("id,payment_method")
                         .in_("id", tx_ids[offset:offset + ID_BATCH_SIZE]).order("id"))
                         if (row.get("payment_method") or "").casefold() == "cash"}
    for offset in range(0, len(order_ids), ID_BATCH_SIZE):
        cash_sources |= {row["id"] for row in _page_rows(db.table("digital_orders").select("id,payment_method")
                         .in_("id", order_ids[offset:offset + ID_BATCH_SIZE]).order("id"))
                         if (row.get("payment_method") or "").casefold() == "cash"}
    cash_in = sum((money(r["amount"]) for r in collected
                   if (r["deposit_method"].casefold() == "cash" if r.get("deposit_method")
                       else (r.get("transaction_id") or r.get("digital_order_id")) in cash_sources)), Decimal("0"))
    returned = _page_rows(db.table("sushi_boat_deposits").select("id,refund_amount,refund_method")
                          .gte("returned_at", start).lt("returned_at", end).order("id"))
    cash_out = sum((money(r["refund_amount"]) for r in returned
                    if (r.get("refund_method") or "").strip().casefold() == "cash"), Decimal("0"))
    return cash_in, cash_out


def build_shift_report(db, shift: dict, closed_at: datetime, counted_cash: float) -> dict:
    """Build once at close. All later views read this frozen snapshot."""
    start = shift["opened_at"]
    end = closed_at.astimezone(timezone.utc).isoformat()
    settings = db.table("business_settings").select("receipt_business_name").eq("id", 1).maybe_single().execute().data or {}
    sales = _sales(db, start, end)
    ids = [sale["id"] for sale in sales]
    digital: dict[str, dict] = {}
    delivery: dict[str, Decimal] = {}
    for offset in range(0, len(ids), ID_BATCH_SIZE):
        batch = ids[offset:offset + ID_BATCH_SIZE]
        for row in _page_rows(db.table("digital_orders")
                              .select("id,transaction_id,payment_method")
                              .in_("transaction_id", batch).order("id")):
            digital[row["transaction_id"]] = row
        for row in _page_rows(db.table("deliveries").select("id,transaction_id,delivery_fee")
                              .in_("transaction_id", batch).order("id")):
            delivery[row["transaction_id"]] = money(row["delivery_fee"])
    # Online deliveries link their fee through the digital order.
    by_digital = {row["id"]: tx_id for tx_id, row in digital.items()}
    digital_ids = list(by_digital)
    for offset in range(0, len(digital_ids), ID_BATCH_SIZE):
        for row in _page_rows(db.table("deliveries").select("id,digital_order_id,delivery_fee")
                              .in_("digital_order_id", digital_ids[offset:offset + ID_BATCH_SIZE]).order("id")):
            delivery[by_digital[row["digital_order_id"]]] = money(row["delivery_fee"])
    payments: dict[str, Decimal] = {}
    gross = Decimal("0")
    discounts = Decimal("0")
    taxes = Decimal("0")
    # Grab orders are paid through Grab, which settles with the shop later:
    # shown on their own line, not in gross/net sales (client's request).
    grab_total = Decimal("0")
    grab_orders = 0
    # Delivery fees belong to the dedicated rider: kept from the customer's
    # cash, or handed over from the drawer when the customer paid online.
    rider_fees_cash = Decimal("0")
    rider_fees_deductible = Decimal("0")
    # Paid sales -> gross sales bridge, so the shift report adds up to the
    # Command Center's "Paid sales" figure (2026-11-30, Sir Joe's question).
    paid_sales = Decimal("0")
    grab_in_paid = Decimal("0")
    pos_delivery_fees = Decimal("0")
    # Paid orders voided before close: the money was taken (it's still in the
    # payment totals and the drawer), but it was never a sale.
    voided_total = Decimal("0")
    voided_ids: set[str] = set()
    for sale in sales:
        linked = digital.get(sale["id"])
        method = (linked or {}).get("payment_method") or sale.get("payment_method") or "Unspecified"
        if method == "card":
            method = (sale.get("card_type") or "Unspecified card").capitalize() if sale.get("card_type") else "Unspecified card"
        elif method in ("gcash", "maya", "bdo", "cash"):
            method = method.upper() if method != "cash" else "Cash"
        else:
            method = method.replace("_", " ").title()
        # POS deliveries store their fee separately; digital orders already
        # include it in transactions.total_amount.
        received = money(sale["total_amount"]) + (Decimal("0") if linked else delivery.get(sale["id"], Decimal("0")))
        # Split payment: the cash goes in the drawer, the rest under its method.
        cash = received if method == "Cash" else cash_share(sale, received)
        if cash or method == "Cash":
            payments["Cash"] = payments.get("Cash", Decimal("0")) + cash
        if method != "Cash":
            payments[method] = payments.get(method, Decimal("0")) + received - cash
        if sale.get("status") == "voided":
            voided_total += received
            voided_ids.add(sale["id"])
            continue
        paid_sales += money(sale["total_amount"])
        if method == "Grab":
            grab_in_paid += money(sale["total_amount"])
            # Grab's own rider delivers it, so no fee leaves the drawer either.
            grab_total += received
            grab_orders += 1
            continue
        fee = delivery.get(sale["id"], Decimal("0"))
        if not linked:
            pos_delivery_fees += fee
        # The rider keeps the fee from the cash collected, as far as it goes.
        fee_from_cash = min(fee, cash)
        rider_fees_cash += fee_from_cash
        rider_fees_deductible += fee - fee_from_cash
        gross += received + money(sale["discount_amount"])
        discounts += money(sale["discount_amount"])
        taxes += money(sale["tax_amount"])
    expenses = _page_rows(db.table("cash_expenses").select("id,description,amount,created_at,recorded_by,profiles(full_name)")
                          .eq("business_day_id", shift["id"]).order("created_at").order("id"))
    movements = _page_rows(db.table("shift_cash_movements").select("id,kind,purpose,amount,transaction_id,created_at,recorded_by,profiles(full_name)")
                           .eq("business_day_id", shift["id"]).order("created_at").order("id"))
    expense_total = sum((money(e["amount"]) for e in expenses), Decimal("0"))
    paid_in = sum((money(m["amount"]) for m in movements if m["kind"] == "paid_in"), Decimal("0"))
    transfers = sum((money(m["amount"]) for m in movements if m["kind"] == "owner_transfer"), Decimal("0"))
    refunds = sum((money(m["amount"]) for m in movements if m["kind"] == "cash_refund"), Decimal("0"))
    # A cash refund always leaves the drawer, but only comes off net sales
    # when its order was counted in some shift's gross: not a Grab order
    # (never in gross), not one voided during this shift (left out above),
    # and not one an earlier shift closed after it was already voided.
    refund_tx_ids = [m["transaction_id"] for m in movements if m["kind"] == "cash_refund" and m.get("transaction_id")]
    refund_txs = {
        row["id"]: row for row in (db.table("transactions").select("id,payment_method,voided_at").in_("id", refund_tx_ids)
                                   .execute().data if refund_tx_ids else [])
    }

    def _never_in_gross(tx_id) -> bool:
        if not tx_id:
            return False
        if tx_id in voided_ids:
            return True
        row = refund_txs.get(tx_id) or {}
        if row.get("payment_method") == "grab":
            return True
        voided_at = row.get("voided_at")
        return bool(voided_at) and datetime.fromisoformat(voided_at) < datetime.fromisoformat(start)

    refunds_not_in_gross = sum((money(m["amount"]) for m in movements
                                if m["kind"] == "cash_refund" and _never_in_gross(m.get("transaction_id"))), Decimal("0"))
    starting = money(shift["starting_cash"])
    cash_payments = payments.get("Cash", Decimal("0"))
    try:
        boat_deposits_in, boat_deposits_out = _boat_deposit_cash(db, start, end)
    except APIError:
        # Migration 0084 not applied yet -- never block closing the day over it.
        logging.getLogger(__name__).warning("Sushi Boat deposits left out of the drawer", exc_info=True)
        boat_deposits_in = boat_deposits_out = Decimal("0")
    expected = (starting + cash_payments + paid_in - expense_total - transfers - refunds
                - rider_fees_cash - rider_fees_deductible + boat_deposits_in - boat_deposits_out)
    entries = [
        {"id": e["id"], "time": e["created_at"], "staff": (e.get("profiles") or {}).get("full_name"),
         "purpose": e["description"], "kind": "expense", "amount": -float(money(e["amount"]))}
        for e in expenses
    ] + [
        {"id": m["id"], "time": m["created_at"], "staff": (m.get("profiles") or {}).get("full_name"),
         "purpose": m["purpose"], "kind": m["kind"],
         "amount": float(money(m["amount"])) * (1 if m["kind"] == "paid_in" else -1)}
        for m in movements
    ]
    entries.sort(key=lambda entry: (entry["time"], entry["id"]))
    return {
        "id": shift["id"], "shift_number": shift["shift_number"],
        "business_date": shift["business_date"], "opened_at": start, "closed_at": end,
        "store_name": settings.get("receipt_business_name") or "Oishii Nori",
        "register_name": "Shared register",
        "opened_by": shift["opened_by"], "payments": {k: float(v) for k, v in sorted(payments.items())},
        "sales": {"gross": float(gross), "discounts": float(discounts),
                  "cash_refunds": float(refunds), "net": float(gross - discounts - (refunds - refunds_not_in_gross)),
                  "taxes": float(taxes), "order_count": len(sales) - len(voided_ids),
                  "grab_settlement": float(grab_total), "grab_orders": grab_orders,
                  "delivery_fees": float(rider_fees_cash + rider_fees_deductible),
                  "paid_sales": float(paid_sales), "grab_in_paid": float(grab_in_paid),
                  "pos_delivery_fees": float(pos_delivery_fees),
                  "voided_paid": float(voided_total), "voided_orders": len(voided_ids)},
        "cash_drawer": {"starting_cash": float(starting), "cash_payments": float(cash_payments),
                        "cash_refunds": float(refunds), "paid_in": float(paid_in),
                        "operating_expenses": float(expense_total), "owner_transfers": float(transfers),
                        "rider_fees_cash": float(rider_fees_cash),
                        "rider_fees_deductible": float(rider_fees_deductible),
                        "boat_deposits_in": float(boat_deposits_in),
                        "boat_deposits_out": float(boat_deposits_out),
                        "paid_out": float(expense_total + transfers), "expected_cash": float(expected),
                        "actual_cash": float(money(counted_cash)),
                        "difference": float(money(counted_cash) - expected)},
        "entries": entries,
    }


@router.get("/shift-reports")
def list_shift_reports(user: CurrentUser = Depends(get_current_user)):
    _front_of_house(user)
    db = get_supabase()
    rows = _page_rows(db.table("business_days").select("id,shift_number,business_date,opened_at,closed_at")
                      .eq("report_version", 1).not_.is_("shift_report", "null")
                      .order("closed_at", desc=True).order("id"))
    return [{"id": r["id"], "shift_number": r["shift_number"], "business_date": r["business_date"],
             "opened_at": r["opened_at"], "closed_at": r["closed_at"]}
            for r in rows]


def _executive(user: CurrentUser) -> None:
    if user.role != "executive":
        raise HTTPException(status_code=403, detail="Only an executive can enter this cash count")


@router.get("/shift-reports/pending-cash-counts")
def pending_cash_counts(user: CurrentUser = Depends(get_current_user)):
    """Shifts closed by an outage override (scripts/override_eod.py) whose
    drawer was never counted. Executives see them as a notification and
    enter the count; everyone else gets an empty list."""
    if user.role != "executive":
        return []
    rows = (get_supabase().table("business_days").select("id,shift_number,business_date,shift_report")
            .eq("shift_report->>cash_count_pending", "true").order("business_date").execute().data)
    return [{"id": r["id"], "shift_number": r["shift_number"], "business_date": r["business_date"],
             "expected_cash": r["shift_report"]["cash_drawer"]["expected_cash"],
             "override_note": r["shift_report"].get("override_note")} for r in rows]


class CashCountIn(BaseModel):
    cash_register_total: float = Field(ge=0)


@router.post("/shift-reports/{shift_id}/cash-count")
def record_cash_count(shift_id: str, body: CashCountIn, user: CurrentUser = Depends(get_current_user)):
    """Fill in the counted drawer cash on an override-closed shift. One time
    only: once counted, the report is frozen like any other."""
    _executive(user)
    db = get_supabase()
    row = (db.table("business_days").select("id,shift_report").eq("id", shift_id)
           .maybe_single().execute())
    report = (row.data or {}).get("shift_report") if row else None
    if not report or not report.get("cash_count_pending"):
        raise HTTPException(status_code=409, detail="This shift's cash count is not pending")
    counted = money(body.cash_register_total)
    drawer = report["cash_drawer"]
    report = {**report, "cash_count_pending": False,
              "cash_counted_by": user.full_name, "cash_counted_at": datetime.now(timezone.utc).isoformat(),
              "cash_drawer": {**drawer, "actual_cash": float(counted),
                              "difference": float(counted - money(drawer["expected_cash"]))}}
    updated = (db.table("business_days").update({"shift_report": report, "cash_register_total": float(counted)})
               .eq("id", shift_id).eq("shift_report->>cash_count_pending", "true").execute().data)
    if not updated:
        raise HTTPException(status_code=409, detail="This shift's cash count was already entered")
    return {"id": shift_id, "actual_cash": float(counted), "difference": report["cash_drawer"]["difference"]}


@router.get("/shift-reports/{shift_id}")
def get_shift_report(shift_id: str, user: CurrentUser = Depends(get_current_user)):
    _front_of_house(user)
    row = (get_supabase().table("business_days").select("shift_report,closed_by,opened_by")
           .eq("id", shift_id).maybe_single().execute().data)
    if not row or not row.get("shift_report"):
        raise HTTPException(status_code=404, detail="Closed shift report not found")
    # closed_by is empty on a shift the system closed (scripts/override_eod.py).
    ids = [i for i in (row["opened_by"], row["closed_by"]) if i]
    staff = {p["id"]: p["full_name"] for p in get_supabase().table("profiles")
             .select("id,full_name").in_("id", ids).execute().data}
    return {**row["shift_report"], "opened_by_name": staff.get(row["opened_by"]),
            "closed_by_name": staff.get(row["closed_by"])}
