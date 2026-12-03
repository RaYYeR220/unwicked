"""Fetch Binance spot 1h klines and Phoenix perp candles into data/*.csv."""
import sys, time, json, io
import urllib.request, urllib.parse
from pathlib import Path
import pandas as pd

DATA = Path(__file__).parent / "data"
UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36"}
HOUR = 3600_000


def get_json(url, tries=4):
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.loads(r.read())
        except Exception as e:
            if i == tries - 1:
                raise
            time.sleep(2 * (i + 1))


def fetch_binance(symbol, start="2023-01-01", end="2026-11-30 23:00"):
    s = int(pd.Timestamp(start, tz="UTC").timestamp() * 1000)
    e = int(pd.Timestamp(end, tz="UTC").timestamp() * 1000)
    rows = []
    while s <= e:
        q = urllib.parse.urlencode(dict(symbol=symbol, interval="1h", startTime=s, endTime=e, limit=1000))
        k = get_json("https://api.binance.com/api/v3/klines?" + q)
        if not k:
            break
        rows += k
        s = k[-1][0] + HOUR
        time.sleep(0.3)
    df = pd.DataFrame(rows).iloc[:, :6]
    df.columns = ["t", "open", "high", "low", "close", "volume"]
    df = df.astype({c: float for c in df.columns[1:]})
    df = df.drop_duplicates("t").sort_values("t")
    df.to_csv(DATA / f"{symbol}_1h.csv", index=False)
    print(symbol, len(df), pd.to_datetime(df.t.iloc[0], unit="ms"), pd.to_datetime(df.t.iloc[-1], unit="ms"))


def fetch_phoenix(symbol):
    """Phoenix candles_v2 1h (uses mark OHLC columns too). Cursor-paginated; empty leading pages are skipped."""
    base = f"https://perp-api.phoenix.trade/v1/candles_v2/{symbol}"
    now = int(time.time() * 1000)
    r = get_json(base + f"?timeframe=1h&from=1600000000000&to={now}&limit=10000&includePartial=false")
    bars = []
    while True:
        bars += r["bars"]
        if not r["page"]["hasMore"]:
            break
        time.sleep(1.0)
        r = get_json(base + "?cursor=" + r["page"]["nextCursor"])
    df = pd.DataFrame(bars).drop_duplicates("time").sort_values("time")
    df = df.rename(columns={"time": "t"})
    df.to_csv(DATA / f"{symbol}_phoenix_1h.csv", index=False)
    print(symbol, len(df), pd.to_datetime(df.t.iloc[0], unit="ms"), pd.to_datetime(df.t.iloc[-1], unit="ms"))


if __name__ == "__main__":
    DATA.mkdir(exist_ok=True)
    which = sys.argv[1:] or ["binance"]
    if "binance" in which:
        for sym in ["BTCUSDT", "ETHUSDT", "SOLUSDT"]:
            fetch_binance(sym)
    if "phoenix" in which:
        for sym in ["NVDA", "TSLA", "SPY"]:
            fetch_phoenix(sym)

