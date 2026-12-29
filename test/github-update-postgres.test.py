"""Opt-in real PostgreSQL rehearsal in a disposable database only.

Set KINGSOS_UPDATER_PG_TEST=1 and PG* to a private test cluster. The database must
be empty: this test creates and drops its own public tables and refuses others.
"""
import importlib.util
import os
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('updater', Path(__file__).resolve().parents[1] / 'deploy/debian/github-update.py')
u = importlib.util.module_from_spec(spec)
spec.loader.exec_module(u)


@unittest.skipUnless(os.environ.get('KINGSOS_UPDATER_PG_TEST') == '1', 'disposable PostgreSQL cluster required')
class PostgresGuardTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.guard = u.DatabaseGuard(dict(os.environ))
        if cls.guard.sql("SELECT count(*) FROM pg_tables WHERE schemaname='public'") != '0':
            cls.guard.close()
            raise RuntimeError('Refusing a non-empty database. Use a disposable test cluster.')
        cls.guard.sql("CREATE TABLE vouchers(id integer PRIMARY KEY,code_hash text,status text); INSERT INTO vouchers VALUES(1,'secret-hash','unused')")
        cls.guard.sql("CREATE TABLE machines(id integer PRIMARY KEY,name text,last_seen_at text); INSERT INTO machines VALUES(1,'station','before')")
        cls.guard.sql("CREATE TABLE settings(key text PRIMARY KEY,value text); INSERT INTO settings VALUES('customer_bypass_applied','before'),('network','original')")
        cls.guard.sql("CREATE TABLE events(id integer); INSERT INTO events VALUES(1)")

    @classmethod
    def tearDownClass(cls):
        cls.guard.sql('DROP TABLE vouchers,machines,settings,events')
        cls.guard.close()

    def test_exclusive_coin_gate_survives_coordinator_release(self):
        first, second = u.DatabaseGuard(dict(os.environ)), u.DatabaseGuard(dict(os.environ))
        try:
            first.acquire()
            self.assertEqual(second.sql('SELECT pg_try_advisory_lock_shared(76192023)'), 'f')
            self.assertEqual(second.sql('SELECT pg_try_advisory_lock(76192022)'), 'f')
            first.release_coordinator()
            self.assertEqual(second.sql('SELECT pg_try_advisory_lock(76192022)'), 't')
            self.assertEqual(second.sql('SELECT pg_try_advisory_lock_shared(76192023)'), 'f')
            second.sql('SELECT pg_advisory_unlock(76192022)')
            first.reacquire_coordinator()
            first.close()
            self.assertEqual(second.sql('SELECT pg_try_advisory_lock_shared(76192023)'), 't')
        finally:
            first.close()
            second.close()

    def test_snapshot_detects_customer_change_ignores_runtime_and_accepts_new_columns(self):
        before = u.database_records(self.guard)
        self.assertNotIn('events', before)
        self.guard.sql("UPDATE machines SET last_seen_at='after'; UPDATE settings SET value='after' WHERE key='customer_bypass_applied'; INSERT INTO events VALUES(2)")
        self.guard.sql("ALTER TABLE vouchers ADD COLUMN future_column text DEFAULT 'new release'")
        self.assertEqual(u.database_records(self.guard, before), before)
        self.guard.sql("UPDATE vouchers SET status='used' WHERE id=1")
        self.assertNotEqual(u.database_records(self.guard, before), before)


if __name__ == '__main__':
    unittest.main()
