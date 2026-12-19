"""Adding a platter size in Menu Editing must record its piece count, or the
kitchen can't log its rolls (California Platter "with mango", 2026-12-20)."""

import unittest
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import HTTPException

from app.routers import menu_admin
from app.schemas import ProductSizeCreate, ProductSizeUpdate

USER = SimpleNamespace(id="u", role="manager")


class Query:
    def __init__(self, db, name):
        self.db, self.name, self.op, self.filters, self.one = db, name, "select", [], False

    def select(self, *_): return self
    def maybe_single(self):
        self.one = True
        return self
    def eq(self, key, value):
        self.filters.append(lambda r: r.get(key) == value)
        return self
    def in_(self, key, values):
        self.filters.append(lambda r: r.get(key) in values)
        return self
    def insert(self, row):
        self.op, self.row = "insert", row
        return self
    def update(self, row):
        self.op, self.row = "update", row
        return self
    def delete(self):
        self.op = "delete"
        return self
    def execute(self):
        rows = self.db.rows.setdefault(self.name, [])
        if self.op == "insert":
            if self.name in self.db.broken:
                raise RuntimeError("insert failed")
            rows.append({"id": f"{self.name}-{len(rows)}", **self.row})
            return SimpleNamespace(data=[dict(rows[-1])])
        hit = [r for r in rows if all(f(r) for f in self.filters)]
        if self.op == "update":
            for r in hit:
                r.update(self.row)
        if self.op == "delete":
            self.db.rows[self.name] = [r for r in rows if r not in hit]
        data = [dict(r) for r in hit]
        return SimpleNamespace(data=(data[0] if data else None) if self.one else data)


class DB:
    def __init__(self, broken=(), **rows): self.rows, self.broken = rows, set(broken)
    def table(self, name): return Query(self, name)


class PlatterSizeTests(unittest.TestCase):
    def _create(self, db, product, **body):
        with patch.object(menu_admin, "get_supabase", return_value=db):
            return menu_admin.create_product_size(product, ProductSizeCreate(size_label="32 pcs with mango", price=899, **body), USER)

    def _db(self, **kw):
        return DB(products=[{"id": "platter", "is_bundle": True}, {"id": "ramen", "is_bundle": False}], **kw)

    def test_platter_size_needs_pieces(self):
        db = self._db()
        with self.assertRaises(HTTPException) as caught:
            self._create(db, "platter")
        self.assertEqual(caught.exception.status_code, 400)
        self.assertEqual(db.rows.get("product_sizes", []), [])

    def test_platter_size_gets_its_configuration(self):
        db = self._db()
        size = self._create(db, "platter", total_pieces=32)
        self.assertEqual(size["total_pieces"], 32)
        self.assertEqual([(r["product_size_id"], r["total_pieces"]) for r in db.rows["bundle_components"]], [(size["id"], 32)])

    def test_size_is_undone_when_the_configuration_fails(self):
        db = self._db(broken=["bundle_components"])
        with self.assertRaises(RuntimeError):
            self._create(db, "platter", total_pieces=32)
        self.assertEqual(db.rows["product_sizes"], [])

    def test_ordinary_size_is_unchanged(self):
        db = self._db()
        self.assertIsNone(self._create(db, "ramen")["total_pieces"])
        self.assertNotIn("bundle_components", db.rows)

    def test_editing_pieces_fills_a_missing_configuration(self):
        db = self._db(product_sizes=[{"id": "s", "product_id": "platter", "size_label": "32 pcs", "price": 899,
                                      "products": {"is_bundle": True}}])
        with patch.object(menu_admin, "get_supabase", return_value=db):
            size = menu_admin.update_product_size("s", ProductSizeUpdate(price=950, total_pieces=32), USER)
        self.assertEqual((size["price"], size["total_pieces"]), (950, 32))
        self.assertNotIn("total_pieces", db.rows["product_sizes"][0])


if __name__ == "__main__":
    unittest.main()
