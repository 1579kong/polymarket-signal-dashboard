"""
goldsky_sentiment.py
Live 5-min true_sentiment via Goldsky VWAP + Black-Scholes N(d2).

Fires at :05 past each 5-min boundary (09:30:05, 09:35:05, ...).
Steps:
  1. Query Goldsky for fills in the just-closed 5-min window → VWAP
  2. Fallback to Gamma API snapshot if no Goldsky fills
  3. Fetch yfinance 5-min bars → S (latest close), K (today's open), sigma
  4. Compute N(d2)  →  true_sentiment = avg_price_up - bs_neutral_prob
  5. Store in _SENTIMENT_CACHE (thread-safe)
"""

from __future__ import annotations

import json
import math
import threading
import time
from datetime import date, datetime, timedelta, timezone

import numpy as np
import pandas as pd
import pytz
import requests
import yfinance as yf
from scipy.stats import norm

from config import ASSETS, RISK_FREE_ANN, TICKER_MAP

# ── Constants ─────────────────────────────────────────────────────────────────

GOLDSKY_URL = (
    "https://api.goldsky.com/api/public/project_cl6mb8i9h0003e201j6li0diw"
    "/subgraphs/orderbook-subgraph/0.0.1/gn"
)
GAMMA_API = "https://gamma-api.polymarket.com/events/slug"
NY_TZ = pytz.timezone("America/New_York")

# 5-min annualisation factor (Kevin's formula):  sqrt( bars_per_day * trading_days )
# bars_per_day = 60/5 * 6.5 = 78;  78 * 252 ≈ 19656
_ANN_FACTOR = math.sqrt((60 / 5 * 6.5) * 252)  # ≈ 140.2
_ROLLING_WINDOW = 24  # 24 × 5 min = 2 hours of rolling vol

# Equity tickers that have Polymarket daily up/down markets
EQUITY_TICKERS: list[str] = [k.upper() for k, _ in ASSETS]

# ── Thread-safe caches ────────────────────────────────────────────────────────

# Latest sentiment per ticker
_SENTIMENT_CACHE: dict[str, dict] = {}
# Intraday history: ticker → list of {true_sentiment, bs_neutral_prob, avg_price_up, sigma_live, updated_at}
# Cleared each new trading day. Max 78 bars (full 6.5h day at 5-min)
_SENTIMENT_HISTORY: dict[str, list] = {}
_SENTIMENT_LOCK = threading.Lock()

# Token IDs: ticker → (up_token_id, end_dt_utc, date_fetched)
_TOKEN_CACHE: dict[str, tuple[str, datetime, date]] = {}
_TOKEN_LOCK = threading.Lock()

_SCHEDULER_STARTED = False
_SCHEDULER_LOCK = threading.Lock()


# ── Gamma API helpers ─────────────────────────────────────────────────────────

def _today_slug(ticker: str) -> str:
    today = datetime.now(NY_TZ).date()
    month = today.strftime("%B").lower()
    return f"{ticker.lower()}-up-or-down-on-{month}-{today.day}-{today.year}"


def _fetch_up_token(ticker: str) -> tuple[str, datetime] | tuple[None, None]:
    """
    Return (up_token_id, market_end_utc) for today's market.
    Both cached per calendar day.
    """
    today = datetime.now(NY_TZ).date()
    with _TOKEN_LOCK:
        if ticker in _TOKEN_CACHE:
            token_id, end_dt, cached_date = _TOKEN_CACHE[ticker]
            if cached_date == today:
                return token_id, end_dt

    slug = _today_slug(ticker)
    try:
        r = requests.get(f"{GAMMA_API}/{slug}", timeout=10)
        if r.status_code != 200:
            return None, None
        markets = r.json().get("markets", [])
        if not markets:
            return None, None
        m = markets[0]
        token_ids = json.loads(m.get("clobTokenIds", "[]"))
        if not token_ids:
            return None, None
        up_token = str(token_ids[0])
        # Parse actual market end time from Gamma (e.g. "2026-04-22T20:00:00Z")
        end_str = m.get("endDate") or m.get("end") or ""
        end_dt: datetime
        if end_str:
            end_dt = datetime.fromisoformat(end_str.replace("Z", "+00:00"))
        else:
            # Fallback: assume 16:00 ET same day
            end_dt = datetime.now(NY_TZ).replace(
                hour=16, minute=0, second=0, microsecond=0
            ).astimezone(timezone.utc)
        with _TOKEN_LOCK:
            _TOKEN_CACHE[ticker] = (up_token, end_dt, today)
        return up_token, end_dt
    except Exception:
        return None, None


def _fetch_gamma_snapshot(ticker: str) -> float | None:
    """Fallback: current UP probability from Gamma API snapshot."""
    slug = _today_slug(ticker)
    try:
        r = requests.get(f"{GAMMA_API}/{slug}", timeout=10)
        if r.status_code != 200:
            return None
        markets = r.json().get("markets", [])
        if not markets:
            return None
        prices = json.loads(markets[0].get("outcomePrices", "[]"))
        return float(prices[0]) if prices else None
    except Exception:
        return None


# ── Goldsky VWAP ──────────────────────────────────────────────────────────────

_GOLDSKY_QUERY = """
query($a: String!, $g: BigInt!, $l: BigInt!) {
  orderFilledEvents(
    where: {
      or: [
        { timestamp_gte: $g, timestamp_lte: $l, takerAssetId: $a, makerAssetId: "0" },
        { timestamp_gte: $g, timestamp_lte: $l, makerAssetId: $a, takerAssetId: "0" }
      ]
    }
    orderBy: timestamp
    orderDirection: desc
  ) {
    timestamp
    takerAssetId
    makerAssetId
    makerAmountFilled
    takerAmountFilled
  }
}
"""


def _fetch_goldsky_vwap(
    up_token: str,
    window_start: datetime,
    window_end: datetime,
) -> float | None:
    """
    Query Goldsky for all fills of `up_token` in [window_start, window_end].
    Returns volume-weighted average of PRICE_UP, or None if no fills.
    """
    ts_g = int(window_start.timestamp())
    ts_l = int(window_end.timestamp())
    try:
        r = requests.post(
            GOLDSKY_URL,
            json={
                "query": _GOLDSKY_QUERY,
                "variables": {"a": up_token, "g": str(ts_g), "l": str(ts_l)},
            },
            timeout=15,
        )
        if r.status_code != 200:
            return None
        data = r.json().get("data", {})
        events = data.get("orderFilledEvents", [])
        if not events:
            return None

        total_weighted = 0.0
        total_usdc = 0.0
        for e in events:
            m = int(e["makerAmountFilled"]) / 1e6  # maker amount
            t = int(e["takerAmountFilled"]) / 1e6  # taker amount
            if m == 0 or t == 0:
                continue
            if e["takerAssetId"] == "0":
                # Taker pays USDC (t USDC), receives YES shares (m shares)
                price_up = t / m
                usdc = t
            else:
                # Maker pays USDC (m USDC), receives YES shares (t shares)
                price_up = m / t
                usdc = m
            # Clamp to valid probability range
            price_up = max(0.0, min(1.0, price_up))
            total_weighted += price_up * usdc
            total_usdc += usdc

        return (total_weighted / total_usdc) if total_usdc > 0 else None
    except Exception:
        return None


# ── Black-Scholes ─────────────────────────────────────────────────────────────

def _bs_neutral_prob(
    S: float, K: float, sigma: float, T: float,
    r: float = RISK_FREE_ANN,
) -> float | None:
    """N(d2) — BS cash-or-nothing call risk-neutral probability."""
    if sigma <= 0 or T <= 0 or S <= 0 or K <= 0:
        return None
    try:
        d2 = (math.log(S / K) + (r - 0.5 * sigma ** 2) * T) / (sigma * math.sqrt(T))
        return float(norm.cdf(d2))
    except Exception:
        return None


# ── Main cycle ────────────────────────────────────────────────────────────────

def _run_cycle() -> None:
    """Full 5-min computation cycle."""
    now_utc = datetime.now(timezone.utc)
    now_ny = now_utc.astimezone(NY_TZ)

    # Skip weekends
    if now_ny.weekday() >= 5:
        return
    # Use actual market end time from Gamma API (handles EST/EDT automatically)
    _, _market_end_utc = _fetch_up_token(EQUITY_TICKERS[0])
    if _market_end_utc is None:
        _market_end_utc = now_ny.replace(
            hour=16, minute=0, second=0, microsecond=0
        ).astimezone(timezone.utc)
    hours_to_exp = (_market_end_utc - now_utc).total_seconds() / 3600
    # Kevin's filter: time_to_exp > 0.5h → stop 30 min before expiry
    if hours_to_exp <= 0.5:
        return

    # Just-closed 5-min window
    secs_past = (now_utc.minute % 5) * 60 + now_utc.second
    window_end_utc = now_utc.replace(second=0, microsecond=0) - timedelta(seconds=secs_past % 300)
    window_start_utc = window_end_utc - timedelta(minutes=5)
    print(
        f"[sentiment] cycle {window_start_utc.strftime('%H:%M')}–"
        f"{window_end_utc.strftime('%H:%M')} UTC"
    )

    # ── yfinance: fetch all equity tickers at once ────────────────────
    yf_symbols = list(TICKER_MAP.values())
    try:
        bars_all = yf.download(
            yf_symbols, period="2d", interval="5m",
            progress=False, auto_adjust=True,
        )
    except Exception as e:
        print(f"[sentiment] yfinance download failed: {e}")
        return

    T_years = max((hours_to_exp / 24) / 252, 1e-9)  # Kevin's /252 convention

    new_cache: dict[str, dict] = {}

    for ticker_lower, yf_sym in TICKER_MAP.items():
        ticker = ticker_lower.upper()
        try:
            # ── Extract 5-min close / open series ────────────────────
            if isinstance(bars_all.columns, pd.MultiIndex):
                close_s = bars_all["Close"][yf_sym].dropna()
                open_s = bars_all["Open"][yf_sym].dropna()
            else:
                close_s = bars_all["Close"].dropna()
                open_s = bars_all["Open"].dropna()

            if len(close_s) < 5:
                continue

            # Ensure UTC-aware index
            close_s.index = pd.to_datetime(close_s.index)
            if close_s.index.tz is None:
                close_s.index = close_s.index.tz_localize("UTC")
            open_s.index = pd.to_datetime(open_s.index)
            if open_s.index.tz is None:
                open_s.index = open_s.index.tz_localize("UTC")

            # K = today's first bar open (NY date)
            open_ny = open_s.copy()
            open_ny.index = open_ny.index.tz_convert(NY_TZ)
            today_open = open_ny[open_ny.index.date == now_ny.date()]
            if today_open.empty:
                continue
            K = float(today_open.iloc[0])

            # S = latest completed bar close
            S = float(close_s.iloc[-1])

            # σ = rolling 24-bar std of log returns, annualised (Kevin's formula)
            # shift(1): exclude current bar, use previous window's vol (matches Kevin's stock_vol.shift(1))
            log_ret = np.log(close_s / close_s.shift(1)).dropna()
            if len(log_ret) < 6:
                continue
            window = min(_ROLLING_WINDOW, len(log_ret) - 1)
            sigma = float(log_ret.iloc[-(window + 1):-1].std() * _ANN_FACTOR)
            if sigma <= 0:
                continue

            # ── avg_price_up: Goldsky VWAP → Gamma fallback ──────────
            up_token, _ = _fetch_up_token(ticker)
            avg_price_up: float | None = None
            if up_token:
                avg_price_up = _fetch_goldsky_vwap(up_token, window_start_utc, window_end_utc)
            if avg_price_up is None:
                avg_price_up = _fetch_gamma_snapshot(ticker)
            if avg_price_up is None:
                continue

            # ── Black-Scholes ─────────────────────────────────────────
            bs = _bs_neutral_prob(S, K, sigma, T_years)
            if bs is None:
                continue

            ts = avg_price_up - bs
            new_cache[ticker] = {
                "avg_price_up":    round(avg_price_up, 4),
                "bs_neutral_prob": round(bs, 4),
                "true_sentiment":  round(ts, 4),
                "sigma_live":      round(sigma, 4),
                "updated_at":      now_utc.isoformat(),
            }
            src = "Goldsky" if up_token and avg_price_up is not None else "Gamma"
            print(
                f"[sentiment] {ticker:6s} avg_price_up={avg_price_up:.3f} "
                f"bs={bs:.3f} ts={ts:+.3f} sigma={sigma:.3f} [{src}]"
            )

        except Exception as exc:
            print(f"[sentiment] {ticker} error: {exc}")

    with _SENTIMENT_LOCK:
        _SENTIMENT_CACHE.update(new_cache)
        today = now_utc.astimezone(NY_TZ).date().isoformat()
        for ticker, entry in new_cache.items():
            history = _SENTIMENT_HISTORY.setdefault(ticker, [])
            # reset on new trading day
            if history and history[0].get("date") != today:
                history.clear()
            history.append({**entry, "date": today})
            if len(history) > 2:  # keep only prev + current
                history.pop(0)


# ── Scheduler ─────────────────────────────────────────────────────────────────

def _scheduler_loop() -> None:
    """Run immediately on start, then fire at :05 past each 5-min boundary."""
    # immediate first run so cache is populated on startup
    try:
        _run_cycle()
    except Exception as exc:
        print(f"[sentiment] unhandled error in startup cycle: {exc}")
    while True:
        now = datetime.now(timezone.utc)
        secs_into_block = (now.minute % 5) * 60 + now.second
        sleep_sec = (5 * 60 - secs_into_block) + 5
        print(f"[sentiment] sleeping {sleep_sec:.0f}s until next cycle")
        time.sleep(sleep_sec)
        try:
            _run_cycle()
        except Exception as exc:
            print(f"[sentiment] unhandled error in cycle: {exc}")


def start_sentiment_scheduler() -> None:
    """Start the background scheduler. Safe to call multiple times (idempotent)."""
    global _SCHEDULER_STARTED
    with _SCHEDULER_LOCK:
        if _SCHEDULER_STARTED:
            return
        _SCHEDULER_STARTED = True
    t = threading.Thread(target=_scheduler_loop, daemon=True, name="sentiment-scheduler")
    t.start()
    print("[sentiment] scheduler started — fires at :05 past each 5-min boundary")


def get_sentiment_history() -> dict[str, list]:
    """Return full intraday history: ticker → list of windows (oldest first)."""
    with _SENTIMENT_LOCK:
        return {k: list(v) for k, v in _SENTIMENT_HISTORY.items()}


def get_sentiment_cache() -> dict[str, dict]:
    """Return a snapshot of the current sentiment cache."""
    with _SENTIMENT_LOCK:
        return dict(_SENTIMENT_CACHE)
