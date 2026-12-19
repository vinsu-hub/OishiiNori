"""One-off migration apply: 0091_sales_at.sql. See apply_0022.py's
docstring for why this is applied directly rather than via `supabase db push`.
"""

import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.stdout.reconfigure(encoding="utf-8")

from dotenv import load_dotenv

load_dotenv(Path(__file__).resolve().parent.parent / ".env.local")

import psycopg2

SUPABASE_URL = os.environ["SUPABASE_URL"]
DB_PASSWORD = os.environ["SUPABASE_DB_PASSWORD"]
PROJECT_REF = SUPABASE_URL.split("//")[1].split(".")[0]

MIGRATION_PATH = (
    Path(__file__).resolve().parent.parent.parent.parent
    / "supabase"
    / "migrations"
    / "0091_sales_at.sql"
)

conn = psycopg2.connect(
    host=f"db.{PROJECT_REF}.supabase.co",
    port=5432,
    dbname="postgres",
    user="postgres",
    password=DB_PASSWORD,
)
conn.autocommit = False
try:
    sql = MIGRATION_PATH.read_text(encoding="utf-8")
    with conn.cursor() as cur:
        cur.execute(sql)
        cur.execute("select table_name || '.' || column_name from information_schema.columns where table_schema = 'public' "
                    "and column_name in ('sales_at', 'history_at', 'deposit_method') order by 1")
        found = [r[0] for r in cur.fetchall()]
        cur.execute("select s.size_label, c.total_pieces, (select sum(pieces) from bundle_default_mix m where m.product_size_id = s.id) "
                    "from product_sizes s join products p on p.id = s.product_id "
                    "left join bundle_components c on c.product_size_id = s.id where p.name = 'California Platter'")
        platters = cur.fetchall()
    conn.commit()
    print("Applied 0091_sales_at.sql successfully.")
    print(f"columns present: {found}")
    print(f"California Platter (size, pieces, mix): {platters}")
except Exception:
    conn.rollback()
    raise
finally:
    conn.close()
