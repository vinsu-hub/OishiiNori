"""Make menu items punchable again when the inventory wasn't updated.

The POS marks a menu size "unavailable" when a *counted* ingredient in its
recipe has less stock than one serving (app/routers/products.py). When new
stock arrived but wasn't entered, this blocks sales. This script finds only
those blocking ingredients and sets them back to "Not counted yet"
(last_counted_at = null), the same state as after the stock reset: they
can't block the POS or raise alerts, and the next EOD Stock Count sets the
real numbers. Stock numbers are not changed or invented.

Dry run by default:

    cd services/api-fastapi
    .venv/bin/python scripts/uncount_blocking_ingredients.py
    ... --apply --backup ~/oishii-uncount-YYYYMMDD.json
"""
import argparse
import json
import os
import sys
from collections import defaultdict
from datetime import datetime, timezone

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--all", action="store_true",
                        help="every counted ingredient, not just the ones blocking an item right now (until the official count)")
    parser.add_argument("--backup", help="JSON file to save the affected ingredients to first (required with --apply)")
    args = parser.parse_args()
    if args.apply and not args.backup:
        parser.error("--apply needs --backup <file.json>")

    from dotenv import load_dotenv
    load_dotenv(os.path.join(os.path.dirname(__file__), "..", ".env.local"))
    from app.deps import get_supabase
    from app.routers.sales_insights import _page_rows
    from app.stock_alerts import is_active, is_counted, with_counted

    db = get_supabase()
    ingredients = {i["id"]: i for i in _page_rows(
        db.table("ingredients").select(with_counted(db, "id, name, base_unit, current_stock")).order("id"))}
    recipes = _page_rows(db.table("recipe_items")
                         .select("id, ingredient_id, qty_per_serving, product_sizes(size_label, products(name, active))")
                         .order("id"))

    blocked: dict[str, list[str]] = defaultdict(list)
    for r in recipes:
        ing = ingredients.get(r["ingredient_id"])
        if not ing or not is_active(ing) or not is_counted(ing):
            continue
        if float(ing["current_stock"]) < float(r["qty_per_serving"]):
            size = r.get("product_sizes") or {}
            product = size.get("products") or {}
            if product.get("active") is False:
                continue
            blocked[ing["id"]].append(f"{product.get('name', '?')} ({size.get('size_label', '?')})")

    if blocked:
        print(f"{len(blocked)} ingredient(s) blocking menu items:")
        for ing_id, items in sorted(blocked.items(), key=lambda kv: ingredients[kv[0]]["name"]):
            ing = ingredients[ing_id]
            print(f"  {ing['name']}: {float(ing['current_stock']):g} {ing['base_unit']} -> blocks {', '.join(sorted(set(items)))}")
    targets = [i for i in ingredients.values() if is_counted(i)] if args.all else [ingredients[i] for i in blocked]
    if args.all:
        print(f"--all: {len(targets)} counted ingredient(s) will be set to 'Not counted yet'.")
    if not targets:
        print("Nothing to do.")
        return 0
    if not args.apply:
        print("\nDry run -- add --apply --backup <file.json>")
        return 0

    rows = targets
    with open(os.path.expanduser(args.backup), "w") as f:
        json.dump({"taken_at": datetime.now(timezone.utc).isoformat(), "ingredients": rows}, f, indent=1, default=str)
    print(f"Backup: {args.backup}")
    ids = [r["id"] for r in rows]
    for start in range(0, len(ids), 100):
        db.table("ingredients").update({"last_counted_at": None}).in_("id", ids[start:start + 100]).execute()
    # Ingredient edits don't bump live_version (0077), so POS menus would keep
    # their cached availability until the next order: bump it here.
    version = db.table("live_version").select("version").eq("id", 1).execute().data
    if version:
        db.table("live_version").update({"version": version[0]["version"] + 1}).eq("id", 1).execute()
    print(f"Done: {len(ids)} ingredient(s) set to 'Not counted yet'; POS menus refresh within ~10 s.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
