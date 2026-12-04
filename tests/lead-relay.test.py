import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("relay", Path(__file__).parents[1] / "tools/lead-relay/server.py")
relay = importlib.util.module_from_spec(spec)
spec.loader.exec_module(relay)
ID = "4532994172262753536"
OTHER = "5108371059752839168"


class RelayTest(unittest.TestCase):
    def test_only_transient_system_busy_retries_once(self):
        with patch.object(relay, "_source_read", side_effect=[relay.SourceFailure("BINANCE_11012005"), {"data": "ok"}]) as read, patch.object(relay.time, "sleep"):
            self.assertEqual(relay.source_read("detail", ID), {"data": "ok"})
            self.assertEqual(read.call_count, 2)
        for code in ["HTTP_403", "HTTP_429", "BINANCE_11012005"]:
            with patch.object(relay, "_source_read", side_effect=relay.SourceFailure(code)) as read, patch.object(relay.time, "sleep"):
                with self.assertRaises(relay.SourceFailure):
                    relay.source_read("detail", ID)
                self.assertEqual(read.call_count, 2 if code == "BINANCE_11012005" else 1)

    def test_failure_keeps_only_own_source_data_and_timestamp(self):
        now = [1795660000]
        failing = set()
        calls = []
        def fetch(section, portfolio_id):
            calls.append((section, portfolio_id))
            if portfolio_id in failing:
                raise relay.SourceFailure("HTTP_403")
            return {"data": portfolio_id}
        records = relay.Records([{"id": ID}, {"id": OTHER}], fetch=fetch, clock=lambda: now[0])
        original = records.get("detail", ID)
        records.get("detail", ID)
        self.assertEqual(len(calls), 1)
        now[0] += 121
        failing.add(ID)
        old = records.get("detail", ID)
        self.assertEqual(old["fetched_at"], original["fetched_at"])
        self.assertEqual(old["data"], original["data"])
        self.assertEqual(old["error"], "HTTP_403")
        records.get("detail", ID)
        self.assertEqual(len(calls), 2)
        self.assertEqual(records.get("detail", OTHER)["data"]["data"], OTHER)

    def test_unconfigured_id_or_endpoint_never_fetches(self):
        def unexpected(*_):
            self.fail("invalid request reached source")
        records = relay.Records([{"id": ID}], fetch=unexpected)
        for section, portfolio_id in [("orders", ID), ("detail", "unknown"), ("https://evil.test", ID)]:
            with self.assertRaises(ValueError):
                records.get(section, portfolio_id)
        self.assertEqual(records.entries, {})

    def test_cold_failure_does_not_make_up_a_timestamp(self):
        def failed(*_):
            raise relay.SourceFailure("HTTP_403")
        records = relay.Records([{"id": ID}], fetch=failed)
        value = records.get("order-history", ID)
        self.assertIsNone(value["data"])
        self.assertIsNone(value["fetched_at"])

    def test_weekly_order_pages_are_scoped_and_cached(self):
        calls = []
        def fetch(section, portfolio_id, page=1, size=20):
            calls.append((section, portfolio_id, page, size))
            return {"data": {"list": [page]}}
        records = relay.Records([{"id": ID}], fetch=fetch)
        first = records.get("order-history", ID)
        second = records.get("order-history", ID, 2, 50)
        self.assertNotEqual(first, second)
        self.assertEqual(records.get("order-history", ID, 2, 50), second)
        self.assertEqual(records.get("order-history", ID, 3, 200)["data"]["data"]["list"], [3])
        for section, page, size in [("position-history", 2, 50), ("order-history", 21, 50),
                                    ("order-history", 1, 400), ("order-history", True, 50)]:
            with self.assertRaises(ValueError):
                records.get(section, ID, page, size)
        self.assertEqual(calls, [("order-history", ID, 1, 20), ("order-history", ID, 2, 50), ("order-history", ID, 3, 200)])

    def test_source_request_is_fixed_and_anonymous(self):
        class Response:
            def __enter__(self): return self
            def __exit__(self, *_): pass
            def read(self, size):
                self.size = size
                return json.dumps({"code": "000000", "success": True, "data": {"list": [], "total": 0}}).encode()
        def open_request(request, timeout):
            self.assertTrue(request.full_url.startswith(relay.UPSTREAM))
            self.assertEqual(json.loads(request.data), {"portfolioId": ID, "pageNumber": 1, "pageSize": 20})
            self.assertNotIn("Authorization", request.headers)
            self.assertNotIn("Cookie", request.headers)
            self.assertLessEqual(timeout, 4)
            return Response()
        with patch.object(relay.urllib.request, "urlopen", open_request):
            self.assertEqual(relay.source_read("order-history", ID)["data"]["list"], [])

    def test_identity_mismatch_and_oversize_are_rejected(self):
        class Response:
            def __enter__(self): return self
            def __exit__(self, *_): pass
            def read(self, size): return body
        for body in [b" " * (relay.MAX_BYTES + 1), json.dumps({"code": "000000", "success": True, "data": {"leadPortfolioId": OTHER}}).encode()]:
            with patch.object(relay.urllib.request, "urlopen", lambda *_, **kw: Response()):
                with self.assertRaises(relay.SourceFailure):
                    relay.source_read("detail", ID)

    def test_current_positions_require_fresh_public_visibility(self):
        now = [1795660000]
        visibility = [False]
        calls = []

        def fetch(section, portfolio_id):
            calls.append(section)
            if section == "detail":
                if visibility[0] is None:
                    raise relay.SourceFailure("HTTP_503")
                return {"data": {"leadPortfolioId": portfolio_id, "positionShow": visibility[0]}}
            return {"data": [{"positionAmount": "-162.559"}]}

        records = relay.Records([{"id": ID}], fetch=fetch, clock=lambda: now[0])
        self.assertIsNone(records.get("current-positions", ID)["data"])
        self.assertEqual(calls, ["detail"])
        now[0] += 121
        visibility[0] = True
        self.assertEqual(records.get("current-positions", ID)["data"]["data"], [{"positionAmount": "-162.559"}])
        now[0] += 121
        visibility[0] = None
        self.assertIsNone(records.get("current-positions", ID)["data"])
        self.assertEqual(calls, ["detail", "detail", "current-positions", "detail"])

    def test_binance_current_positions_drop_zero_rows_and_unused_fields(self):
        class Response:
            def __enter__(self): return self
            def __exit__(self, *_): pass
            def read(self, size):
                self_limit.assertEqual(size, relay.MAX_POSITION_BYTES + 1)
                return json.dumps({"code": "000000", "success": True, "data": [
                    {"symbol": "ETHUSDT", "positionAmount": "0"},
                    {"symbol": "ZECUSDT", "positionAmount": "-162.559", "positionSide": "BOTH",
                     "entryPrice": "922.62", "markPrice": "884.51", "unrealizedProfit": "6194.95",
                     "collateral": "USDT", "isolatedWallet": "0"},
                ]}).encode()

        self_limit = self

        def open_request(request, timeout):
            self.assertEqual(request.full_url, relay.PUBLIC_POSITIONS_URL + "?portfolioId=" + ID)
            self.assertEqual(request.get_method(), "GET")
            return Response()

        with patch.object(relay.urllib.request, "urlopen", open_request):
            rows = relay.source_read("current-positions", ID)["data"]
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["positionAmount"], "-162.559")
            self.assertNotIn("isolatedWallet", rows[0])


if __name__ == "__main__":
    unittest.main()
