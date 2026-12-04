"""Bounded, anonymous Binance public-record relay; no account credentials."""
import argparse
import datetime
import http.server
import json
import math
import resource
import time
import urllib.error
import urllib.parse
import urllib.request

MAX_BYTES = 128 * 1024
MAX_POSITION_BYTES = 1024 * 1024
TTL = 120
PREFIX = "/minimaomao-data/lead-portfolio/"
UPSTREAM = "https://www.binance.com/bapi/futures/v1/friendly/future/copy-trade/lead-portfolio/"
PUBLIC_POSITIONS_URL = urllib.parse.urljoin(UPSTREAM, "../lead-data/positions")
QUERY_SECTIONS = {"detail", "current-positions"}
SECTIONS = QUERY_SECTIONS | {"order-history", "position-history"}
HISTORY_PAGE_SIZES = (50, 200)
HISTORY_PAGE_LIMIT = 20
HISTORY_RETRY_SECONDS = 8


class SourceFailure(Exception):
    pass


def source_read(section, portfolio_id, page=1, size=20):
    deadline = time.monotonic() + 3.8
    for attempt in range(2):
        try:
            return _source_read(section, portfolio_id, max(0.1, deadline - time.monotonic()), page, size)
        except SourceFailure as error:
            # Binance's transient system-busy response is safe to retry once.
            # Access denials and rate limits are never retried here.
            if str(error) != "BINANCE_11012005" or attempt or deadline - time.monotonic() < 0.5:
                raise
            time.sleep(0.25)


def _source_read(section, portfolio_id, timeout, page=1, size=20):
    current = section == "current-positions"
    url = PUBLIC_POSITIONS_URL if current else UPSTREAM + section
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    data = None
    if section in QUERY_SECTIONS:
        url += "?portfolioId=" + portfolio_id
    else:
        data = json.dumps({"portfolioId": portfolio_id, "pageNumber": page, "pageSize": size}).encode()
    try:
        limit = MAX_POSITION_BYTES if current else MAX_BYTES
        with urllib.request.urlopen(urllib.request.Request(url, data=data, headers=headers), timeout=timeout) as response:
            body = response.read(limit + 1)
        if len(body) > limit:
            raise SourceFailure("RESPONSE_TOO_LARGE")
        result = json.loads(body)
        value = result.get("data")
        if result.get("code") != "000000" or result.get("success") is not True or not isinstance(value, list if current else dict):
            code = str(result.get("code", ""))
            raise SourceFailure("BINANCE_" + code if code.isdigit() and len(code) <= 24 else "BINANCE_ERROR")
        if section == "detail":
            if value.get("leadPortfolioId") != portfolio_id:
                raise SourceFailure("IDENTITY_MISMATCH")
            value = {key: value.get(key) for key in ["leadPortfolioId", "nickname", "status", "positionShow", "lastTradeTime"]}
        elif current:
            positions = []
            for row in value:
                if not isinstance(row, dict) or type(row.get("positionAmount")) not in (str, int, float):
                    raise SourceFailure("INVALID_POSITIONS")
                try:
                    amount = float(row["positionAmount"])
                except (ValueError, OverflowError):
                    raise SourceFailure("INVALID_POSITIONS") from None
                if not math.isfinite(amount):
                    raise SourceFailure("INVALID_POSITIONS")
                if amount:
                    positions.append({key: row.get(key) for key in ("symbol", "positionAmount", "positionSide",
                                      "entryPrice", "markPrice", "unrealizedProfit", "collateral")})
            value = positions
        elif (not isinstance(value.get("list"), list) or len(value["list"]) > size
              or any(not isinstance(row, dict) for row in value["list"])):
            raise SourceFailure("INVALID_RECORDS")
        return {"code": "000000", "success": True, "data": value}
    except urllib.error.HTTPError as error:
        raise SourceFailure("HTTP_" + str(error.code)) from None
    except SourceFailure:
        raise
    except Exception:
        raise SourceFailure("SOURCE_UNAVAILABLE") from None


class Records:
    def __init__(self, traders, fetch=source_read, clock=time.time):
        self.ids = {item["id"] for item in traders}
        if not 1 <= len(self.ids) <= 16 or any(not item.isdigit() or not 10 <= len(item) <= 24 for item in self.ids):
            raise ValueError("invalid trader registry")
        self.fetch = fetch
        self.clock = clock
        self.entries = {}

    def get(self, section, portfolio_id, page=1, size=20):
        if section not in SECTIONS or portfolio_id not in self.ids:
            raise ValueError("unsupported request")
        if type(page) is not int or type(size) is not int:
            raise ValueError("unsupported pagination")
        standard = (page, size) == (1, 20)
        history = section == "order-history" and size in HISTORY_PAGE_SIZES and 1 <= page <= HISTORY_PAGE_LIMIT
        if not standard and not history:
            raise ValueError("unsupported pagination")
        key = (section, portfolio_id, page, size)
        if section == "current-positions":
            profile = self.get("detail", portfolio_id)
            if profile["error"] or (profile["data"] or {}).get("data", {}).get("positionShow") is not True:
                self.entries.pop(key, None)
                return {"data": None, "fetched_at": None, "error": "POSITIONS_NOT_PUBLIC"}
        previous = self.entries.get(key)
        now = self.clock()
        if previous:
            ttl = HISTORY_RETRY_SECONDS if history and previous["error"] else TTL
            if now - previous["attempt"] < ttl:
                return previous
        try:
            data = self.fetch(section, portfolio_id) if standard else self.fetch(section, portfolio_id, page, size)
            value = {"data": data, "fetched_at": datetime.datetime.fromtimestamp(now, datetime.timezone.utc).isoformat(), "error": None}
        except SourceFailure as error:
            keep_previous = previous and section != "current-positions"
            value = {"data": previous["data"] if keep_previous else None, "fetched_at": previous["fetched_at"] if keep_previous else None, "error": str(error)}
        value["attempt"] = now
        self.entries[key] = value
        return value


def handler_for(records):
    class Handler(http.server.BaseHTTPRequestHandler):
        def setup(self):
            super().setup()
            self.connection.settimeout(5)

        def reply(self, status, value, headers=None):
            body = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            for key, value in (headers or {}).items():
                self.send_header(key, value)
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            self.handle_records()

        def do_POST(self):
            self.handle_records()

        def handle_records(self):
            url = urllib.parse.urlsplit(self.path)
            if url.path == "/health" and self.command == "GET":
                return self.reply(200, {"ok": True, "traders": len(records.ids), "cache_entries": len(records.entries), "peak_rss_kib": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss})
            section = url.path.removeprefix(PREFIX)
            if not url.path.startswith(PREFIX) or section not in SECTIONS:
                return self.reply(404, {"error": "not found"})
            try:
                page, size = 1, 20
                if section in QUERY_SECTIONS:
                    params = urllib.parse.parse_qs(url.query, keep_blank_values=True)
                    if self.command != "GET" or set(params) != {"portfolioId"} or len(params["portfolioId"]) != 1:
                        raise ValueError()
                    portfolio_id = params["portfolioId"][0]
                else:
                    if self.command != "POST" or url.query or self.headers.get("Transfer-Encoding"):
                        raise ValueError()
                    length = int(self.headers.get("Content-Length", "0"))
                    if not 1 <= length <= 1024:
                        raise ValueError()
                    body = json.loads(self.rfile.read(length))
                    if not isinstance(body, dict) or set(body) != {"portfolioId", "pageNumber", "pageSize"}:
                        raise ValueError()
                    portfolio_id = body["portfolioId"]
                    page, size = body["pageNumber"], body["pageSize"]
                if not isinstance(portfolio_id, str):
                    raise ValueError()
                result = records.get(section, portfolio_id, page, size)
            except (ValueError, TypeError, KeyError):
                return self.reply(400, {"error": "unsupported request"})
            if result["data"] is None:
                return self.reply(503, {"error": result["error"]})
            headers = {"X-Source-Fetched-At": result["fetched_at"], "X-Source-Stale": "1" if result["error"] else "0"}
            return self.reply(200, result["data"], headers)

        def log_message(self, *_):
            pass  # Do not log incoming headers, credentials or body.

    return Handler


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--registry", required=True)
    parser.add_argument("--port", type=int, default=8937)
    args = parser.parse_args()
    # This single-process service is designed for <64 MiB RSS; bound address
    # space too, so a faulty response cannot approach the 900 MiB stop line.
    resource.setrlimit(resource.RLIMIT_AS, (384 * 1024**2, 384 * 1024**2))
    with open(args.registry) as file:
        records = Records(json.load(file))
    server = http.server.HTTPServer(("127.0.0.1", args.port), handler_for(records))
    server.timeout = 1
    while resource.getrusage(resource.RUSAGE_SELF).ru_maxrss < 900 * 1024:
        server.handle_request()
    server.server_close()
    raise SystemExit("RSS stop threshold reached")


if __name__ == "__main__":
    main()
