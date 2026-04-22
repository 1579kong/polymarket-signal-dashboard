from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time as _time
from datetime import datetime
from pathlib import Path

import numpy as np
import pandas as pd
import pytz
from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware

sys.path.insert(0, str(Path(__file__).parent))

from config import DATA_DIR, HEATMAP_MIN_MOVE, LIQUIDITY_THRESHOLD
from live_data import (
    start_background_refresh,
    _shared_state,
    _data_lock,
)
from goldsky_sentiment import start_sentiment_scheduler, get_sentiment_cache, get_sentiment_history
from pipeline import (
    fetch_macro_geopolitical_markets,
    fetch_probability_change_24h,
)

app = FastAPI(title="Polymarket Signal API", version="1.0.0")

_cors_origins = [
    o.strip()
    for o in os.environ.get("CORS_ORIGINS", "http://localhost:3000").split(",")
    if o.strip()
]
app.add_middleware(
    CORSMiddleware,
    allow_origins=_cors_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

_live_started = False
_live_start_lock = threading.Lock()
_GEO_CACHE = {"data": None, "fetched_at": 0.0}
_GEO_CACHE_TTL = 300

def load_csv(filename: str) -> pd.DataFrame:
    """Load a CSV from the data directory. Raise 503 if not found."""
    path = DATA_DIR / filename
    if not path.exists():
        raise HTTPException(
            status_code=503,
            detail=f"{filename} not found — pipeline may not have run yet",
        )
    return pd.read_csv(path)


def nan_safe(val):
    """Convert NaN/inf to None so JSON serialization doesn't break."""
    if val is None:
        return None
    if isinstance(val, (bool, np.bool_)):
        return bool(val)
    if isinstance(val, (np.integer, int)):
        return int(val)
    if isinstance(val, (np.floating, float)):
        if np.isnan(val) or np.isinf(val):
            return None
        return float(val)
    try:
        if pd.isna(val):
            return None
    except (TypeError, ValueError):
        pass
    return val


def parse_timestamps(df: pd.DataFrame) -> pd.Series:
    ts = pd.to_datetime(df["TIMESTAMP"])
    if ts.dt.tz is None:
        ts = ts.dt.tz_localize("UTC")
    else:
        ts = ts.dt.tz_convert("UTC")
    return ts


def with_market_dates(df: pd.DataFrame) -> pd.DataFrame:
    df = df.copy()
    df["TIMESTAMP"] = parse_timestamps(df)
    df["market_date"] = df["TIMESTAMP"].dt.tz_convert("America/New_York").dt.date.astype(str)
    return df


def filter_last_market_days(df: pd.DataFrame, days: int) -> pd.DataFrame:
    if df.empty:
        return df.copy()
    dated = with_market_dates(df)
    unique_dates = sorted(dated["market_date"].unique())
    keep_dates = set(unique_dates[-days:])
    return dated[dated["market_date"].isin(keep_dates)].copy()


def serialize_signal_row(row: pd.Series) -> dict:
    is_high_liquidity_raw = row.get("is_high_liquidity", False)
    if isinstance(is_high_liquidity_raw, str):
        is_high_liquidity = is_high_liquidity_raw.strip().lower() == "true"
    else:
        is_high_liquidity = bool(is_high_liquidity_raw)

    signal_direction = str(row.get("signal_direction", "unknown")).lower()
    return {
        "ticker": row["ticker"],
        "date": row["date"],
        "pre_open_implied_prob": nan_safe(row.get("pre_open_implied_prob")),
        "overnight_prob_change": nan_safe(row.get("overnight_prob_change")),
        "pre_open_pm_volume": nan_safe(row.get("pre_open_pm_volume")),
        "pre_open_buy_ratio": nan_safe(row.get("pre_open_buy_ratio")),
        "is_high_liquidity": is_high_liquidity,
        "signal_direction": signal_direction,
        "signal_quality_score": nan_safe(row.get("signal_quality_score")),
        "true_sentiment": nan_safe(row.get("true_sentiment")),
    }


def build_probability_series(
    df: pd.DataFrame,
    days: int,
    extended: bool = False,
) -> list[dict]:
    """
    Build the probability_series for the asset chart.

    For 1D: return all 5-minute intraday points for the most recent
            trading day present in the data.

    For 7D / 30D / 60D: return one point per calendar day — the last
            Polymarket probability reading before 09:30 AM New York time
            (the pre-open research signal). Days with no pre-open data
            are skipped silently.

    Args:
        df:   DataFrame filtered to a single ticker, already filtered
              to the relevant date range. Must contain TIMESTAMP (UTC),
              avg_price_up (or close_bet), total_volume, open_bet,
              high_bet, low_bet.
        days: the requested time range (1, 7, 30, or 60).

    Returns:
        List of dicts with timestamp, price_up, volume, open_bet,
        high_bet, low_bet.
    """
    if df.empty:
        return []

    # ── Normalize timestamps to UTC-aware ────────────────────────────
    df = df.copy()
    df["TIMESTAMP"] = pd.to_datetime(df["TIMESTAMP"])
    if df["TIMESTAMP"].dt.tz is None:
        df["TIMESTAMP"] = df["TIMESTAMP"].dt.tz_localize("UTC")
    else:
        df["TIMESTAMP"] = df["TIMESTAMP"].dt.tz_convert("UTC")

    # ── Convert to New York time for pre-open filtering ───────────────
    ny_tz = pytz.timezone("America/New_York")
    df["ts_ny"] = df["TIMESTAMP"].dt.tz_convert(ny_tz)
    df["date_ny"] = df["ts_ny"].dt.date
    df["hour_ny"] = df["ts_ny"].dt.hour
    df["minute_ny"] = df["ts_ny"].dt.minute

    # ── 1D: market hours (9:30 AM – 4:00 PM ET) unless extended ──────
    if days == 1:
        most_recent_date = df["date_ny"].max()
        intraday = df[df["date_ny"] == most_recent_date].copy()
        intraday = intraday.sort_values("TIMESTAMP")
        if not extended:
            market_mask = (
                (intraday["hour_ny"] > 9) | ((intraday["hour_ny"] == 9) & (intraday["minute_ny"] >= 30))
            ) & (intraday["hour_ny"] < 16)
            intraday = intraday[market_mask]
        return [
            {
                "timestamp": row["TIMESTAMP"].isoformat(),
                "price_up":  nan_safe(row.get("close_bet")),
                "volume":    nan_safe(row.get("total_volume")),
                "open_bet":  nan_safe(row.get("open_bet")),
                "high_bet":  nan_safe(row.get("high_bet")),
                "low_bet":   nan_safe(row.get("low_bet")),
            }
            for _, row in intraday.iterrows()
        ]

    # ── Multi-day: one pre-open point per day ─────────────────────────
    # Pre-open = strictly before 09:30 AM New York time
    pre_open_mask = (
        (df["hour_ny"] < 9)
        | ((df["hour_ny"] == 9) & (df["minute_ny"] < 30))
    )
    pre_open_df = df[pre_open_mask].copy()

    if pre_open_df.empty:
        # Fallback: no pre-open data available (e.g. very old data)
        # Use the first reading of each day as the best approximation
        daily_df = (
            df.sort_values("ts_ny")
            .groupby("date_ny", sort=True)
            .first()
            .reset_index()
        )
    else:
        # Last pre-open reading per day = the research signal
        # (closest to 09:30 ET, most information before open)
        daily_df = (
            pre_open_df.sort_values("ts_ny")
            .groupby("date_ny", sort=True)
            .last()
            .reset_index()
        )

    daily_df = daily_df.sort_values("date_ny")

    return [
        {
            # Use date string for multi-day (cleaner x-axis labels)
            "timestamp": row["date_ny"].isoformat(),
            "price_up":  nan_safe(row.get("close_bet")),
            "volume":    nan_safe(row.get("total_volume")),
            "open_bet":  nan_safe(row.get("open_bet")),
            "high_bet":  nan_safe(row.get("high_bet")),
            "low_bet":   nan_safe(row.get("low_bet")),
        }
        for _, row in daily_df.iterrows()
    ]


def _derive_equity_exposure(title: str) -> dict[str, str]:
    """
    Derive per-ticker exposure level from event title.
    Uses tiered keyword matching: HIGH for direct/strong exposure,
    MED for indirect/sector exposure.
    Returns {ticker: "HIGH"|"MED"} for affected equities only.
    """
    t = (title or "").lower()

    TICKER_RULES = [
        ("NVDA", [
            "nvidia", "chip", "semiconductor", "gpu", "ai chip",
            "export control", "chip ban", "chip restriction",
        ], [
            "china tech", "tech tariff", "ai regulation",
            "rate cut", "recession", "tariff",
        ]),
        ("AAPL", [
            "apple", "iphone", "china supply", "tariff on china",
            "us china trade", "foxconn",
        ], [
            "trade deal", "china tariff", "tech tariff",
            "rate cut", "recession",
        ]),
        ("MSFT", [
            "microsoft", "azure", "ai regulation", "eu ai",
            "ukraine", "russia sanction", "ceasefire",
        ], [
            "rate cut", "recession", "trade deal",
            "china", "antitrust",
        ]),
        ("AMZN", [
            "amazon", "aws", "tariff on goods",
            "trade war", "trade deal", "consumer tariff",
        ], [
            "rate cut", "recession", "antitrust",
        ]),
        ("GOOGL", [
            "google", "alphabet", "antitrust", "eu regulation",
            "search regulation", "ad regulation",
        ], [
            "rate cut", "recession", "ai regulation",
            "ukraine", "geopolit",
        ]),
        ("META", [
            "meta", "facebook", "social media regulation",
            "eu digital", "content regulation",
        ], [
            "rate cut", "election", "political risk",
        ]),
        ("TSLA", [
            "tesla", "electric vehicle", "ev tariff", "china ev",
            "elon", "doge", "lithium",
        ], [
            "rate cut", "recession", "trade deal",
            "china", "tariff",
        ]),
        ("NFLX", [
            "netflix", "streaming regulation", "content tax",
        ], [
            "recession", "rate cut", "consumer spending",
        ]),
        ("PLTR", [
            "palantir", "defense contract", "government ai",
            "war", "military", "ukraine", "ceasefire", "conflict",
        ], [
            "political risk", "election", "sanction",
        ]),
        ("COIN", [
            "bitcoin", "crypto", "coinbase", "stablecoin",
            "crypto regulation", "sec crypto",
        ], [
            "digital asset", "fintech regulation",
        ]),
    ]

    HIGH_IMPACT_CONTEXT = [
        "sanction", "ban", "block", "restrict", "invade",
        "invasion", "war", "ceasefire", "tariff", "export control",
    ]
    has_high_context = any(kw in t for kw in HIGH_IMPACT_CONTEXT)

    exposure: dict[str, str] = {}
    for ticker, high_kws, med_kws in TICKER_RULES:
        if any(kw in t for kw in high_kws):
            exposure[ticker] = "HIGH"
        elif any(kw in t for kw in med_kws):
            exposure[ticker] = "HIGH" if has_high_context else "MED"

    return exposure


def _event_category(event: dict) -> str:
    tag_to_category = {
        "interest-rates": "Rates",
        "federal-reserve": "Rates",
        "inflation": "Rates",
        "central-bank": "Rates",
        "tariffs": "Trade",
        "trade-war": "Trade",
        "sanctions": "Trade",
        "china": "Trade",
        "war": "Conflict",
        "military": "Conflict",
        "ukraine": "Conflict",
        "ceasefire": "Conflict",
        "election": "Politics",
        "politics": "Politics",
        "geopolitics": "Politics",
    }
    for tag in event.get("tags", []) or []:
        category = tag_to_category.get(str(tag).strip().lower())
        if category:
            return category

    title = str(event.get("title", "") or "").lower()
    if any(token in title for token in ["rate", "fed", "ecb", "cpi", "inflation", "interest", "powell", "cut"]):
        return "Rates"
    if any(token in title for token in ["tariff", "trade", "export", "import", "wto", "sanction", "china"]):
        return "Trade"
    if any(token in title for token in ["ukraine", "russia", "nato", "israel", "gaza", "military", "ceasefire", "peace", "war"]):
        return "Conflict"
    return "Politics"


def _build_macro_heat(markets: list[dict]) -> dict[str, dict[str, str]]:
    tickers = ["NVDA", "AAPL", "MSFT", "AMZN", "TSLA", "GOOGL", "META", "NFLX", "PLTR", "COIN"]
    categories = ["Rates", "Trade", "Markets", "Conflict", "Politics"]
    heat: dict[str, dict[str, str]] = {
        ticker: {category: "NEUTRAL" for category in categories}
        for ticker in tickers
    }

    order = {"NEUTRAL": 0, "LOW": 1, "MED": 2, "HIGH": 3}
    for market in markets:
        exposure = market.get("equity_exposure", {}) or {}
        if not exposure:
            continue
        category = market.get("category", "Politics")
        if category not in categories:
            continue
        for ticker, level in exposure.items():
            if ticker not in heat or category not in heat[ticker]:
                continue
            if order.get(level, 0) > order.get(heat[ticker][category], 0):
                heat[ticker][category] = level
    return heat


def _interpret_probability(
    title: str,
    probability: float | None,
    change_24h: float | None,
    market_type: str,
    leading_outcome: str | None,
) -> str:
    if probability is None:
        return "No reliable probability is available for this market yet."

    if market_type == "categorical":
        outcome_txt = f"{leading_outcome} " if leading_outcome else ""
        return f"Most likely outcome is {outcome_txt.strip() or 'the leading contract'}with {round(probability * 100)}% crowd support."

    direction = "likely" if probability > 0.6 else "unlikely" if probability < 0.4 else "uncertain"
    trend = ""
    if change_24h is not None and abs(change_24h) >= 0.02:
        pp = round(abs(change_24h) * 100, 1)
        trend = f" Crowd moved {'+' if change_24h > 0 else '-'}{pp}pp over the last 24h."
    return f"Crowd says this is {direction} at {round(probability * 100)}%.{trend}"


def _plain_english_interpretation(
    display_label: str,
    probability: float,
    leading_outcome: str | None,
    market_type: str,
    change_24h: float | None,
) -> str:
    pct = round(probability * 100)
    trend = ""
    if change_24h is not None and abs(change_24h) >= 0.005:
        pp = round(abs(change_24h) * 100, 1)
        direction = "up" if change_24h > 0 else "down"
        trend = f", moved {direction} {pp}pp today"

    if market_type == "categorical" and leading_outcome:
        outcome = leading_outcome.strip('"').strip("'")
        if pct >= 50:
            return (
                f"Crowd expects <strong>{outcome}</strong> as the most "
                f"likely outcome ({pct}%){trend}."
            )
        elif pct >= 30:
            return (
                f"{pct}% chance of <strong>{outcome}</strong> — "
                f"crowd uncertain across multiple outcomes{trend}."
            )
        else:
            return (
                f"Most likely: <strong>{outcome}</strong> at {pct}% — "
                f"no dominant outcome, crowd highly dispersed{trend}."
            )

    if probability >= 0.80:
        return (
            f"Crowd strongly expects this ({pct}%)"
            + (trend or ", high conviction") + "."
        )
    elif probability >= 0.65:
        return f"Crowd leans toward this happening ({pct}%){trend}."
    elif probability >= 0.55:
        return (
            f"Slight majority expects this ({pct}%) — "
            f"outcome still contested{trend}."
        )
    elif probability >= 0.45:
        return (
            f"Outcome is genuinely uncertain ({pct}%) — "
            f"close to coin-flip territory{trend}."
        )
    elif probability >= 0.30:
        return f"Crowd leans against this ({pct}%){trend}."
    elif probability >= 0.15:
        return f"Crowd strongly doubts this ({pct}%){trend}."
    else:
        return (
            f"Crowd assigns low probability ({pct}%) — "
            f"tail risk only{trend}."
        )


@app.get("/health")
def health():
    """
    Returns last pipeline run metadata.
    Frontend polls this for the 'last updated' indicator.
    """
    path = DATA_DIR / "last_run.json"
    if not path.exists():
        return {
            "status": "no_data",
            "message": "Pipeline has never run",
            "timestamp": None,
            "assets_ok": [],
            "assets_failed": [],
        }

    with open(path) as handle:
        data = json.load(handle)

    last_run_dt = datetime.fromisoformat(data["timestamp"].replace("Z", "+00:00"))
    hours_ago = (datetime.utcnow() - last_run_dt.replace(tzinfo=None)).total_seconds() / 3600
    is_stale = hours_ago > 26

    return {
        "status": "stale" if is_stale else "ok",
        "timestamp": data["timestamp"],
        "date": data.get("date"),
        "hours_ago": round(hours_ago, 1),
        "assets_ok": data.get("assets_ok", []),
        "assets_failed": data.get("assets_failed", []),
        "panel_rows": data.get("panel_rows"),
        "signals_rows": data.get("signals_rows"),
    }


_PIPELINE_RUNNING = False
_PIPELINE_LOCK = threading.Lock()


@app.post("/api/run-pipeline")
def run_pipeline():
    global _PIPELINE_RUNNING
    with _PIPELINE_LOCK:
        if _PIPELINE_RUNNING:
            return {"status": "already_running"}
        _PIPELINE_RUNNING = True

    def _run():
        global _PIPELINE_RUNNING
        try:
            script = Path(__file__).parent / "run_daily.py"
            subprocess.run([sys.executable, str(script)], check=False)
        finally:
            with _PIPELINE_LOCK:
                _PIPELINE_RUNNING = False

    threading.Thread(target=_run, daemon=True).start()
    return {"status": "started"}


@app.get("/api/pipeline-status")
def pipeline_status():
    return {"running": _PIPELINE_RUNNING}


@app.get("/api/signals/today")
def signals_today():
    """
    Returns one signal object per asset for today's pre-open snapshot.
    """
    df = load_csv("signals_today.csv")
    results = [serialize_signal_row(row) for _, row in df.iterrows()]
    return {"data": results, "count": len(results)}


@app.get("/api/asset/{ticker}/preopen")
def asset_preopen(ticker: str):
    """
    Returns the pre-open probability time series from the raw orderbook.
    """
    ticker = ticker.upper()
    ob = load_csv("orderbook_latest.csv")
    if ob.empty:
        return {"ticker": ticker, "preopen_series": []}

    asset_ob = ob[ob["KEY"] == ticker].copy()
    if asset_ob.empty:
        return {"ticker": ticker, "preopen_series": []}

    asset_ob["TIMESTAMP"] = parse_timestamps(asset_ob)

    ny_tz = pytz.timezone("America/New_York")
    asset_ob["ts_ny"] = asset_ob["TIMESTAMP"].dt.tz_convert(ny_tz)
    today_ny = datetime.now(ny_tz).date()

    mask = (
        (asset_ob["ts_ny"].dt.date == today_ny)
        & (
            (asset_ob["ts_ny"].dt.hour < 9)
            | ((asset_ob["ts_ny"].dt.hour == 9) & (asset_ob["ts_ny"].dt.minute < 30))
        )
    )
    preopen = asset_ob[mask].copy()

    if preopen.empty:
        return {"ticker": ticker, "preopen_series": []}

    preopen = preopen.set_index("TIMESTAMP").sort_index()
    resampled = preopen["PRICE_UP"].resample("5min").last().dropna()
    vol_resampled = preopen["USDC"].resample("5min").sum()

    series = []
    for ts, price_up in resampled.items():
        series.append(
            {
                "timestamp": ts.isoformat(),
                "price_up": nan_safe(price_up),
                "volume": nan_safe(vol_resampled.get(ts, 0)),
            }
        )

    return {"ticker": ticker, "preopen_series": series}


@app.get("/api/asset/{ticker}")
def asset_detail(ticker: str, days: int = Query(default=1, ge=1, le=60), extended: bool = Query(default=False)):
    """
    Returns the time series needed for the asset detail page.
    """
    ticker = ticker.upper()
    panel = load_csv("panel_15m.csv")
    asset_panel = panel[panel["KEY"] == ticker].copy()
    if asset_panel.empty:
        raise HTTPException(status_code=404, detail=f"No data for ticker {ticker}")

    asset_panel = filter_last_market_days(asset_panel, days)
    asset_panel = asset_panel.sort_values("TIMESTAMP")

    # For 1D, filter to market hours (9:30 AM – 4:00 PM ET) unless extended mode
    panel_for_series = asset_panel
    if days == 1 and not extended:
        ny_tz = pytz.timezone("America/New_York")
        ts = pd.to_datetime(asset_panel["TIMESTAMP"])
        if ts.dt.tz is None:
            ts = ts.dt.tz_localize("UTC")
        ts_ny = ts.dt.tz_convert(ny_tz)
        h, m = ts_ny.dt.hour, ts_ny.dt.minute
        market_mask = ((h > 9) | ((h == 9) & (m >= 30))) & (h < 16)
        panel_for_series = asset_panel[market_mask.values]

    prob_series = build_probability_series(asset_panel, days, extended=extended)

    stock_series = []
    sentiment_series = []
    for _, row in panel_for_series.iterrows():
        timestamp = row["TIMESTAMP"].isoformat()
        stock_series.append(
            {
                "timestamp": timestamp,
                "close": nan_safe(row.get("stock_close")),
            }
        )
        sentiment_series.append(
            {
                "timestamp": timestamp,
                "true_sentiment": nan_safe(row.get("true_sentiment")),
                "abs_sentiment": nan_safe(row.get("abs_sentiment")),
                "bs_neutral_prob": nan_safe(row.get("bs_neutral_prob")),
            }
        )

    latest_signal = None
    try:
        signals_df = load_csv("signals_today.csv")
        signal_row = signals_df[signals_df["ticker"] == ticker]
        if not signal_row.empty:
            latest_signal = serialize_signal_row(signal_row.iloc[0])
    except HTTPException:
        latest_signal = None

    if latest_signal is not None and not asset_panel.empty:
        latest_signal["stock_vol_ann"] = nan_safe(asset_panel.iloc[-1].get("stock_vol"))
        latest_signal["bs_neutral_prob"] = nan_safe(asset_panel.iloc[-1].get("bs_neutral_prob"))

    return {
        "ticker": ticker,
        "days": days,
        "row_count": len(asset_panel),
        "latest_signal": latest_signal,
        "probability_series": prob_series,
        "stock_series": stock_series,
        "true_sentiment_series": sentiment_series,
    }


@app.get("/api/heatmap")
def heatmap(days: int = Query(default=30, ge=1, le=60)):
    """
    Returns daily alignment quadrants per asset and day.
    """
    panel = load_csv("panel_15m.csv")
    panel = filter_last_market_days(panel, days)

    results = []
    for (ticker, market_date), group in panel.groupby(["KEY", "market_date"]):
        group = group.sort_values("TIMESTAMP")
        if len(group) < 2:
            continue

        first_prob = group["open_bet"].iloc[0]
        last_prob = group["close_bet"].iloc[-1]
        prob_change = last_prob - first_prob
        prob_direction = 1 if prob_change > 0 else -1

        first_close = group["stock_close"].iloc[0]
        last_close = group["stock_close"].iloc[-1]
        if pd.isna(first_close) or pd.isna(last_close) or first_close == 0:
            continue

        price_move = (last_close - first_close) / first_close
        price_direction = 1 if price_move > 0 else -1
        volume = group["total_volume"].sum()

        move_too_small = abs(price_move) < HEATMAP_MIN_MOVE
        low_liquidity = volume < LIQUIDITY_THRESHOLD

        if low_liquidity or move_too_small:
            quadrant = "gray"
        elif prob_direction == 1 and price_direction == 1:
            quadrant = "green"
        elif prob_direction == -1 and price_direction == -1:
            quadrant = "red"
        else:
            quadrant = "yellow"

        results.append(
            {
                "ticker": ticker,
                "date": market_date,
                "prob_direction": prob_direction,
                "price_direction": price_direction,
                "prob_change": nan_safe(round(prob_change, 4)),
                "price_move": nan_safe(round(price_move, 4)),
                "volume": nan_safe(round(volume, 2)),
                "quadrant": quadrant,
            }
        )

    return {"days": days, "count": len(results), "data": results}


@app.get("/api/live")
def live_market():
    """
    Returns the real-time market bundle used by the live heatmap page.
    Data refreshes every 30 seconds in the background.
    First response may return 503 warming_up while data loads.
    """
    global _live_started
    with _live_start_lock:
        if not _live_started:
            start_background_refresh(interval_seconds=30)
            start_sentiment_scheduler()
            _live_started = True

    with _data_lock:
        df = _shared_state["df"].copy()
        last_fetched = _shared_state.get("last_fetched", "")

    if df.empty:
        raise HTTPException(
            status_code=503,
            detail={
                "status": "warming_up",
                "message": "Background data fetch in progress. Retry in 30s.",
            },
        )

    sentiment_cache = get_sentiment_cache()
    records = []
    for _, row in df.iterrows():
        ticker = nan_safe(row.get("ticker")) or ""
        sent = sentiment_cache.get(ticker, {})
        records.append(
            {
                "ticker":              ticker,
                "category":            nan_safe(row.get("category")),
                "label":               nan_safe(row.get("label")),
                "last_close":          nan_safe(row.get("last_close")),
                "prev_close":          nan_safe(row.get("prev_close")),
                "ret_pct":             nan_safe(row.get("ret_pct")),
                "chg_abs":             nan_safe(row.get("chg_abs")),
                "market_cap":          nan_safe(row.get("market_cap")),
                "volume":              nan_safe(row.get("volume")),
                "vol_ratio":           nan_safe(row.get("vol_ratio")),
                "poly_up_probability": nan_safe(row.get("poly_up_probability")),
                "poly_target_date":    nan_safe(row.get("poly_target_date")),
                "market_end_at":       nan_safe(row.get("market_end_at")),
                "date":                nan_safe(row.get("date")),
                "open_price":          nan_safe(row.get("open_price")),
                # Live Goldsky sentiment (overrides live_data.py values when available)
                "true_sentiment":      sent.get("true_sentiment")  or nan_safe(row.get("true_sentiment")),
                "bs_neutral_prob":     sent.get("bs_neutral_prob") or nan_safe(row.get("bs_neutral_prob")),
                "sigma_live":          sent.get("sigma_live")      or nan_safe(row.get("sigma_live")),
                "avg_vol_3m":          nan_safe(row.get("avg_vol_3m")),
                "week_52_change":      nan_safe(row.get("week_52_change")),
                "last_fetched":        last_fetched,
            }
        )

    return {"count": len(records), "last_fetched": last_fetched, "data": records}

@app.get("/api/geopolitical")
def geopolitical_markets():
    """
    Returns live geopolitical and macro prediction markets from Polymarket,
    cached for 5 minutes to avoid repeated API pressure.
    """
    now = _time.time()
    if _GEO_CACHE["data"] and (now - _GEO_CACHE["fetched_at"]) < _GEO_CACHE_TTL:
        return _GEO_CACHE["data"]

    try:
        markets_raw = fetch_macro_geopolitical_markets(max_curated=20, max_dynamic=10)
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"Polymarket unavailable: {exc}")

    markets = []
    for event in markets_raw:
        prob = event.get("probability")
        if prob is None or prob == 0.0:
            continue

        change_24h = None
        if event.get("yes_token_id") and len(markets) < 15:
            try:
                change_24h = fetch_probability_change_24h(str(event["yes_token_id"]))
            except Exception:
                change_24h = None

        title = str(event.get("title") or "")
        display_label = str(event.get("display_label") or title)
        end_date_raw = event.get("end_date")
        ends = "TBD"
        if end_date_raw:
            try:
                ends = datetime.fromisoformat(str(end_date_raw).replace("Z", "+00:00")).strftime("%b %d")
            except Exception:
                ends = str(end_date_raw)

        markets.append(
            {
                "event_id": event.get("event_id"),
                "slug": event.get("event_slug"),
                "display_label": display_label,
                "category": event.get("category", "Markets"),
                "label": display_label,
                "title": title,
                "subtitle": event.get("subtitle"),
                "ends": ends,
                "end_date": end_date_raw,
                "probability": nan_safe(prob),
                "prob_24h_change": nan_safe(change_24h),
                "leading_outcome": event.get("leading_outcome"),
                "market_type": event.get("market_type", "binary"),
                "interpretation": _plain_english_interpretation(
                    display_label=display_label,
                    probability=float(prob),
                    leading_outcome=event.get("leading_outcome"),
                    market_type=str(event.get("market_type", "binary")),
                    change_24h=nan_safe(change_24h),
                ),
                "volume_24hr": nan_safe(event.get("volume_24hr")),
                "liquidity": nan_safe(event.get("liquidity")),
                "tags": event.get("tags", []),
                "equity_exposure": event.get("equity_exposure") or _derive_equity_exposure(title),
                "source": event.get("source", "live"),
            }
        )

    macro_heat = _build_macro_heat(markets)
    probabilities = [market["probability"] for market in markets if market["probability"] is not None]
    summary = {
        "bullish_count": sum(1 for prob in probabilities if prob > 0.55),
        "bearish_count": sum(1 for prob in probabilities if prob < 0.45),
        "total_count": len(markets),
        "avg_conviction": nan_safe(sum(probabilities) / len(probabilities)) if probabilities else None,
    }

    payload = {
        "markets": markets,
        "macro_heat": macro_heat,
        "summary": summary,
        "fetched_at": datetime.utcnow().isoformat() + "Z",
    }
    _GEO_CACHE["data"] = payload
    _GEO_CACHE["fetched_at"] = now
    return payload


# ============================================================
# Seokhyeon additions: BS heatmap, stock backtest, market overview
# ============================================================
import yfinance as _yf_sa
from scipy.stats import norm as _norm
import pytz as _pytz2


# ═══════════════════════════════════════════════════════════════════════════════
# [NEW] /api/bs-heatmap endpoint — per-ticker 15-min BS true_sentiment signals
# Based on Kevin's collapse_to_windows() logic:
#   S     = previous candle close (shift 1)
#   K     = today's opening price (first candle Open) — Polymarket "up or down today?" strike
#   sigma = shift(1) lagged annualized vol (sqrt(252*26) for 15-min bars)
#   T     = time to market close (16:00 ET) in trading years
#   true_sentiment = polymarket_prob - bs_neutral_prob(N(d2))
# ═══════════════════════════════════════════════════════════════════════════════


_BS_HEATMAP_CACHE: dict = {"data": None, "fetched_at": 0.0}  # kept for legacy, unused

BS_HEATMAP_TICKERS = ["AAPL", "MSFT", "NVDA", "GOOGL", "META", "AMZN", "NFLX", "TSLA"]
_RISK_FREE = 0.04
_MIN_CONFIDENCE = 0.05


def _bs_neutral_prob(S: float, K: float, sigma: float, T: float) -> float:
    """Black-Scholes cash-or-nothing call N(d2)."""
    if sigma <= 0 or T <= 0 or S <= 0 or K <= 0:
        return 0.5
    try:
        d2 = (np.log(S / K) + (_RISK_FREE - 0.5 * sigma ** 2) * T) / (sigma * np.sqrt(T))
        return float(_norm.cdf(d2))
    except Exception:
        return 0.5


def _compute_bs_signals(ticker: str, poly_prob_map: dict) -> list:
    try:
        tk = _yf_sa.Ticker(ticker)
        hist = tk.history(period="1d", interval="15m")
        if hist.empty or len(hist) < 3:
            return []

        hist = hist.copy()
        hist.index = pd.to_datetime(hist.index).tz_convert("America/New_York")
        hist["log_ret"] = np.log(hist["Close"] / hist["Close"].shift(1))
        hist["sigma"] = hist["log_ret"].rolling(10, min_periods=3).std() * np.sqrt(252 * 26)
        hist["S_lag"] = hist["Close"].shift(1)
        # K = today's open price (Kevin's logic: Polymarket contract is "up vs. today's open?")
        today_open = hist["Open"].iloc[0] if not hist.empty else None
        hist["K_open"] = today_open
        hist["sigma_lag"] = hist["sigma"].shift(1)

        et = _pytz2.timezone("America/New_York")
        now_et = datetime.now(et)
        close_et = now_et.replace(hour=16, minute=0, second=0, microsecond=0)
        T_now = max((close_et - now_et).total_seconds() / (252 * 24 * 3600), 1e-9)

        poly_prob = poly_prob_map.get(ticker)
        results = []
        for i, (ts, row) in enumerate(hist.iterrows()):
            if pd.isna(row["S_lag"]) or pd.isna(row["K_open"]) or pd.isna(row["sigma_lag"]):
                continue
            avg_price_up = poly_prob if poly_prob is not None else 0.5
            rows_from_end = len(hist) - 1 - i
            T = T_now + rows_from_end * (15 / (252 * 24 * 60))
            bs_prob = _bs_neutral_prob(float(row["S_lag"]), float(row["K_open"]), float(row["sigma_lag"]), T)
            true_sentiment = avg_price_up - bs_prob
            results.append({
                "time": ts.strftime("%H:%M"),
                "close": nan_safe(row["Close"]),
                "sigma": nan_safe(row["sigma_lag"]),
                "bs_prob": round(bs_prob, 4),
                "poly_prob": round(avg_price_up, 4) if avg_price_up is not None else None,
                "true_sentiment": round(true_sentiment, 4),
                "signal": "bullish" if true_sentiment > _MIN_CONFIDENCE else "bearish" if true_sentiment < -_MIN_CONFIDENCE else "neutral",
            })
        return results
    except Exception as e:
        print(f"[BS-HEATMAP] {ticker} error: {e}")
        return []


@app.get("/api/bs-heatmap")
def bs_heatmap():
    """
    Returns per-ticker BS true_sentiment from goldsky_sentiment._SENTIMENT_CACHE.
    Cache is updated every 5 min by the goldsky scheduler (Kevin's exact logic:
    5-min bars, rolling window=24, shift(1) sigma, Goldsky VWAP, time_to_exp > 0.5h filter).
    """
    history = get_sentiment_history()

    result = {}
    for ticker in BS_HEATMAP_TICKERS:
        windows = history.get(ticker, [])  # [prev, current] or [current]
        if not windows:
            result[ticker] = []
            continue

        curr = windows[-1]
        prev = windows[-2] if len(windows) >= 2 else None

        ts_str = curr.get("updated_at", "")
        try:
            dt_utc = datetime.fromisoformat(ts_str.replace("Z", "+00:00"))
            time_str = dt_utc.astimezone(_pytz2.timezone("America/New_York")).strftime("%H:%M")
        except Exception:
            time_str = "—"

        ts_val = curr.get("true_sentiment", 0.0)
        ts_prev = prev.get("true_sentiment", 0.0) if prev else None
        ts_change = round(ts_val - ts_prev, 4) if ts_prev is not None else None

        result[ticker] = [{
            "time":             time_str,
            "close":            None,
            "sigma":            curr.get("sigma_live"),
            "bs_prob":          curr.get("bs_neutral_prob", 0.5),
            "poly_prob":        curr.get("avg_price_up"),
            "true_sentiment":   ts_val,
            "ts_change":        ts_change,   # current - prev (momentum)
            "signal":           "bullish" if ts_val > _MIN_CONFIDENCE else "bearish" if ts_val < -_MIN_CONFIDENCE else "neutral",
        }]

    payload = {
        "tickers": BS_HEATMAP_TICKERS,
        "data": result,
        "fetched_at": datetime.utcnow().isoformat() + "Z",
    }
    return payload


# ═══════════════════════════════════════════════════════════════════════════════
# [EDIT] Add market_end_at to existing /api/live serialization in server.py
# Find this block in server.py and add the market_end_at line:
#
#   "poly_target_date": nan_safe(row.get("poly_target_date")),
#   "date":             nan_safe(row.get("date")),
#
# Change to:
#
#   "poly_target_date": nan_safe(row.get("poly_target_date")),
#   "market_end_at":    nan_safe(row.get("market_end_at")),   # ← add this line
#   "date":             nan_safe(row.get("date")),
# ═══════════════════════════════════════════════════════════════════════════════


# ── /api/overview-markets ─────────────────────────────────────────────────────
_OVERVIEW_MARKETS_CACHE: dict = {"data": None, "fetched_at": 0.0}
_OVERVIEW_MARKETS_TTL = 300

OVERVIEW_CATEGORIES = ["Rates", "Trade", "Conflict", "Politics", "Markets"]


@app.get("/api/overview-markets")
def overview_markets():
    now = _time.time()
    if _OVERVIEW_MARKETS_CACHE["data"] and (now - _OVERVIEW_MARKETS_CACHE["fetched_at"]) < _OVERVIEW_MARKETS_TTL:
        return _OVERVIEW_MARKETS_CACHE["data"]

    try:
        raw = fetch_macro_geopolitical_markets(max_curated=30, max_dynamic=20)
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"Polymarket unavailable: {exc}")

    _now = datetime.utcnow().replace(tzinfo=pytz.utc)

    def _days_left(market: dict) -> float:
        end_raw = market.get("end_date")
        if not end_raw:
            return 999
        try:
            end_dt = datetime.fromisoformat(str(end_raw).replace("Z", "+00:00"))
            if end_dt.tzinfo is None:
                end_dt = end_dt.replace(tzinfo=pytz.utc)
            return (end_dt - _now).days
        except Exception:
            return 999

    def _assign(market: dict) -> str:
        cat = str(market.get("category") or "Markets")
        return cat if cat in OVERVIEW_CATEGORIES else "Markets"

    tier1: dict[str, list[dict]] = {cat: [] for cat in OVERVIEW_CATEGORIES}
    tier2: dict[str, list[dict]] = {cat: [] for cat in OVERVIEW_CATEGORIES}
    tier3: dict[str, list[dict]] = {cat: [] for cat in OVERVIEW_CATEGORIES}
    for market in raw:
        d = _days_left(market)
        if d < 0:
            continue
        cat = _assign(market)
        tier3[cat].append(market)
        if d <= 180:
            tier2[cat].append(market)
        if d <= 90:
            tier1[cat].append(market)

    buckets: dict[str, list[dict]] = {}
    for cat in OVERVIEW_CATEGORIES:
        buckets[cat] = tier1[cat] or tier2[cat] or tier3[cat]

    selected: list[dict] = []
    for cat in OVERVIEW_CATEGORIES:
        pool = sorted(buckets[cat], key=lambda m: float(m.get("volume_24hr") or 0), reverse=True)
        if not pool:
            continue
        best = pool[0]
        change_24h = None
        if best.get("yes_token_id"):
            try:
                change_24h = fetch_probability_change_24h(str(best["yes_token_id"]))
            except Exception:
                pass
        prob = best.get("probability")
        end_date_raw = best.get("end_date")
        ends = "TBD"
        if end_date_raw:
            try:
                ends = datetime.fromisoformat(str(end_date_raw).replace("Z", "+00:00")).strftime("%b %d")
            except Exception:
                ends = str(end_date_raw)
        selected.append({
            "category": cat,
            "title": best.get("title") or best.get("display_label"),
            "display_label": best.get("display_label") or best.get("title"),
            "probability": nan_safe(prob),
            "leading_outcome": best.get("leading_outcome"),
            "market_type": best.get("market_type", "binary"),
            "prob_24h_change": nan_safe(change_24h),
            "volume_24hr": nan_safe(best.get("volume_24hr")),
            "liquidity": nan_safe(best.get("liquidity")),
            "ends": ends,
            "end_date": end_date_raw,
            "image_url": best.get("image_url"),
            "event_slug": best.get("event_slug"),
            "interpretation": _plain_english_interpretation(
                display_label=str(best.get("display_label") or ""),
                probability=float(prob) if prob is not None else 0.5,
                leading_outcome=best.get("leading_outcome"),
                market_type=str(best.get("market_type", "binary")),
                change_24h=nan_safe(change_24h),
            ),
        })

    if not selected:
        raise HTTPException(status_code=503, detail="No market data available")

    featured = max(selected, key=lambda m: float(m.get("volume_24hr") or 0))
    cards = [m for m in selected if m is not featured]

    # extra_cards: top markets from raw not already in selected, sorted by volume
    selected_titles = {s.get("title") for s in selected}
    extra_pool = sorted(
        [m for m in raw if m.get("title") not in selected_titles],
        key=lambda m: float(m.get("volume_24hr") or 0), reverse=True
    )[:9]  # take top 9 candidates to pick 3 from

    extra_selected: list[dict] = []
    for second in extra_pool:
        ends = "TBD"
        end_date_raw = second.get("end_date")
        if end_date_raw:
            try:
                ends = datetime.fromisoformat(str(end_date_raw).replace("Z", "+00:00")).strftime("%b %d")
            except Exception:
                ends = str(end_date_raw)
        prob_ex = nan_safe(second.get("probability"))
        change_ex = nan_safe(second.get("prob_24h_change"))
        disp_ex = second.get("display_label") or second.get("title") or ""
        extra_selected.append({
            "category": second.get("category", "Markets"),
            "title": second.get("title") or second.get("display_label"),
            "display_label": disp_ex,
            "probability": prob_ex,
            "leading_outcome": second.get("leading_outcome"),
            "market_type": second.get("market_type", "binary"),
            "prob_24h_change": change_ex,
            "volume_24hr": nan_safe(second.get("volume_24hr")),
            "liquidity": nan_safe(second.get("liquidity")),
            "ends": ends,
            "end_date": end_date_raw,
            "image_url": second.get("image_url"),
            "event_slug": second.get("event_slug"),
            "interpretation": _plain_english_interpretation(
                display_label=disp_ex,
                probability=float(prob_ex) if prob_ex is not None else 0.5,
                leading_outcome=second.get("leading_outcome"),
                market_type=str(second.get("market_type", "binary")),
                change_24h=change_ex,
            ),
            "prob_history": [],
            "_event_id": second.get("event_id"),
        })
    extra_cards = extra_selected[:4]

    # Fetch prob_history for extra_cards via CLOB API
    import requests as _req2
    import json as _json_ec
    for ec in extra_cards:
        eid = ec.pop("_event_id", None)
        if not eid:
            continue
        try:
            ev_resp = _req2.get(
                f"https://gamma-api.polymarket.com/events/{eid}",
                timeout=6,
            ).json()
            ev_markets = ev_resp.get("markets", []) if isinstance(ev_resp, dict) else []
            if not ev_markets:
                continue
            m0 = ev_markets[0]
            raw_tokens = m0.get("clobTokenIds") or "[]"
            tokens = _json_ec.loads(raw_tokens) if isinstance(raw_tokens, str) else raw_tokens
            yes_token = tokens[0] if tokens else None
            if not yes_token:
                continue
            hist_resp = _req2.get(
                "https://clob.polymarket.com/prices-history",
                params={"market": str(yes_token), "interval": "max", "fidelity": 1440},
                timeout=6,
            ).json()
            history = hist_resp.get("history", []) if isinstance(hist_resp, dict) else []
            pts = [{"t": h["t"], "p": round(float(h["p"]), 4)} for h in history if "t" in h and "p" in h]
            if pts:
                ec["prob_history"] = pts
        except Exception:
            pass

    # Fetch all outcome histories for featured card chart

    featured_event_id = None
    for market in raw:
        if (market.get("display_label") or market.get("title")) == (featured.get("display_label") or featured.get("title")):
            featured_event_id = market.get("event_id")
            break

    outcome_histories = []
    try:
        if featured_event_id:
            # Use /events/{id} to get the event with nested markets (correct endpoint)
            ev_resp = _req2.get(
                f"https://gamma-api.polymarket.com/events/{featured_event_id}",
                timeout=8,
            ).json()
            ev_markets = ev_resp.get("markets", []) if isinstance(ev_resp, dict) else []
        else:
            ev_markets = []

        for m in ev_markets:
            outcome_label = m.get("groupItemTitle") or m.get("outcome") or m.get("question") or ""
            import json as _json
            raw_tokens = m.get("clobTokenIds") or "[]"
            tokens = _json.loads(raw_tokens) if isinstance(raw_tokens, str) else raw_tokens
            yes_token = tokens[0] if tokens else None
            if not yes_token:
                continue
            hist_resp = _req2.get(
                "https://clob.polymarket.com/prices-history",
                params={"market": str(yes_token), "interval": "max", "fidelity": 1440},
                timeout=8,
            ).json()
            history = hist_resp.get("history", []) if isinstance(hist_resp, dict) else []
            pts = [{"t": h["t"], "p": round(float(h["p"]), 4)} for h in history if "t" in h and "p" in h]
            if pts:
                outcome_histories.append({"outcome": outcome_label, "history": pts})
    except Exception:
        pass

    featured["outcome_histories"] = outcome_histories
    featured["prob_history"] = outcome_histories[0]["history"] if outcome_histories else []

    payload = {"featured": featured, "cards": cards, "extra_cards": extra_cards, "fetched_at": datetime.utcnow().isoformat() + "Z"}
    _OVERVIEW_MARKETS_CACHE["data"] = payload
    _OVERVIEW_MARKETS_CACHE["fetched_at"] = now
    return payload


# ── /api/market-overview ──────────────────────────────────────────────────────
MARKET_OVERVIEW_SYMBOLS = [
    ("S&P 500",      "^GSPC"),
    ("Nasdaq 100",   "^NDX"),
    ("VIX",          "^VIX"),
    ("10Y Treasury", "^TNX"),
    ("2Y Treasury",  "^IRX"),
    ("Dollar Index", "DX-Y.NYB"),
    ("Gold",         "GC=F"),
    ("Oil (WTI)",    "CL=F"),
    ("Bitcoin",      "BTC-USD"),
    ("Ethereum",     "ETH-USD"),
]

_OVERVIEW_CACHE: dict = {"data": None, "fetched_at": 0.0}
_OVERVIEW_CACHE_TTL = 60


def _fetch_overview_intraday() -> dict:
    import yfinance as yf
    ny = pytz.timezone("America/New_York")
    result = {}
    for label, symbol in MARKET_OVERVIEW_SYMBOLS:
        try:
            ticker = yf.Ticker(symbol)
            hist = ticker.history(period="1d", interval="5m")
            if hist.empty:
                result[label] = {"candles": [], "prev_close": None}
                continue
            hist.index = hist.index.tz_convert(ny)
            candles = []
            for ts, row in hist.iterrows():
                o = nan_safe(float(row["Open"]))
                h = nan_safe(float(row["High"]))
                l = nan_safe(float(row["Low"]))
                c = nan_safe(float(row["Close"]))
                if o is None or c is None:
                    continue
                candles.append({"t": ts.strftime("%H:%M"), "o": o, "h": h, "l": l, "c": c})
            prev = ticker.history(period="5d", interval="1d")
            prev_close = None
            if len(prev) >= 2:
                prev_close = nan_safe(float(prev["Close"].iloc[-2]))
            result[label] = {"candles": candles, "prev_close": prev_close}
        except Exception:
            result[label] = {"candles": [], "prev_close": None}
    return result


@app.get("/api/market-overview")
def market_overview():
    now = _time.time()
    if _OVERVIEW_CACHE["data"] and (now - _OVERVIEW_CACHE["fetched_at"]) < _OVERVIEW_CACHE_TTL:
        return _OVERVIEW_CACHE["data"]
    data = _fetch_overview_intraday()
    payload = {
        "symbols": [{"label": label, "symbol": sym} for label, sym in MARKET_OVERVIEW_SYMBOLS],
        "data": data,
        "fetched_at": datetime.utcnow().isoformat() + "Z",
    }
    _OVERVIEW_CACHE["data"] = payload
    _OVERVIEW_CACHE["fetched_at"] = now
    return payload


# ═══════════════════════════════════════════════════════════════════════════════
# [NEW] /api/stock-backtest  — Table View tab: Kevin's BS signal historical backtest
#
# Data source: panel_15m.csv (5-min collapsed Polymarket data — file named 15m historically but INTRADAY_WINDOW_MINUTES=5)
#
# Logic follows Kevin's collapse_to_windows() + pro_backtest():
#   Signal at T  : |true_sentiment| >= min_confidence
#   Entry / exit : T+1 and T+2  →  next_stock_move = log(close[T+2] / close[T+1])
#   pos_fraction : min(abs_sentiment * max_bet_pct / 0.3, max_bet_pct)
#   fee_per_unit : commission + 0.1*(leverage-1)/10000
#   net_return   : pos_fraction * (direction * next_stock_move * leverage - fee_per_unit)
#   win          : net_return > 0
#
# Default params match Kevin's pro_backtest defaults:
#   leverage=1.0, commission=1.5% (0.015), min_confidence=0.05, max_bet_pct=0.5
# ═══════════════════════════════════════════════════════════════════════════════

_BACKTEST_CACHE: dict = {"data": None, "fetched_at": 0.0, "params_key": ""}
_BACKTEST_TTL = 300

_INTRADAY_MIN = 5
_BT_TICKERS   = ["AAPL", "MSFT", "NVDA", "GOOGL", "META", "AMZN", "NFLX", "TSLA"]


def _pro_backtest_sim(
    panel: pd.DataFrame,
    tickers: list | None,
    initial_capital: float,
    leverage: float,
    min_confidence: float,
    max_bet_pct: float,
    commission_bps: float,
    square_dates: list,
) -> dict:
    """
    Kevin's pro_backtest() ported exactly.
    - tickers=None  → portfolio mode (all tickers share one capital pool)
    - tickers=[X]   → individual mode (one ticker, own capital pool)
    Returns metrics dict including 5m and daily win/hit rates.
    """
    commission   = commission_bps / 10000
    ppy          = 252 * 6.5 * 60 / _INTRADAY_MIN
    rf_per_period = (1 + _RISK_FREE) ** (1 / ppy) - 1
    rf_daily     = _RISK_FREE / 252

    df = panel.copy()
    if tickers:
        df = df[df["KEY"].isin(tickers)]

    signals = df[
        (df["abs_sentiment"] >= min_confidence) &
        (df["abs_sentiment"] < 0.95) &
        df["next_stock_move"].notna() &
        df["time_to_exp"].notna()
    ].copy()
    signals["TIMESTAMP"] = pd.to_datetime(signals["TIMESTAMP"])
    signals = signals.sort_values("TIMESTAMP").set_index("TIMESTAMP")

    if signals.empty:
        return _empty_sim_result(square_dates, df, min_confidence)

    all_ts = pd.date_range(
        start=df["TIMESTAMP"].min(), end=df["TIMESTAMP"].max(),
        freq=f"{_INTRADAY_MIN}min"
    )

    current_cash    = initial_capital
    peak            = initial_capital
    mdd_tracker     = 0.0
    active_positions: dict = {}
    equity_history: list   = []
    all_trade_pnl: list    = []
    hits: list             = []
    daily_pnl_map: dict    = {}   # date → total pnl (signal days only)
    daily_hits_map: dict   = {}   # date → [bool, ...]
    signal_days: set       = set()  # days with at least one signal bar
    pending_pnl: dict      = {}
    asset_pnl_tracker: dict = {}
    total_commission = 0.0
    total_trades     = 0

    signal_dict = {ts: grp for ts, grp in signals.groupby(level=0)}

    for ts in all_ts:
        # receive pending pnl from T-2
        if ts in pending_pnl:
            current_cash += pending_pnl.pop(ts)
        if current_cash <= 1000:
            break
        current_cash *= (1 + rf_per_period)

        ts_pnl = 0.0
        date_key = ts.date().isoformat()

        if ts in signal_dict:
            grp = signal_dict[ts]

            # market close → exit all
            if float(grp["time_to_exp"].iloc[0]) <= 0.1:
                close_fee_total = 0.0
                for key in list(active_positions.keys()):
                    pos  = active_positions.pop(key)
                    fee  = pos["size"] * commission
                    current_cash     -= fee
                    total_commission += fee
                    total_trades     += 1
                    asset_pnl_tracker[key] = asset_pnl_tracker.get(key, 0) - fee
                    close_fee_total  += fee
                daily_pnl_map[date_key] = daily_pnl_map.get(date_key, 0.0) - close_fee_total
                equity_history.append({"timestamp": str(ts), "equity": current_cash})
                if current_cash > peak:
                    peak = current_cash
                mdd_tracker = max(mdd_tracker, (peak - current_cash) / peak)
                continue

            # exit positions no longer signalling
            current_keys = grp["KEY"].tolist()
            for key in list(active_positions.keys()):
                if key not in current_keys:
                    pos  = active_positions.pop(key)
                    fee  = pos["size"] * commission
                    current_cash   -= fee
                    total_commission += fee
                    total_trades   += 1
                    asset_pnl_tracker[key] = asset_pnl_tracker.get(key, 0) - fee

            num_signals     = len(grp)
            individual_bet  = (current_cash * max_bet_pct * leverage) / num_signals

            for _, trade in grp.iterrows():
                key       = trade["KEY"]
                pos_size  = individual_bet * float(trade["abs_sentiment"])
                direction = float(np.sign(float(trade["true_sentiment"])))
                move      = float(trade["next_stock_move"])

                hit = bool(np.sign(float(trade["true_sentiment"])) == np.sign(move))
                hits.append(hit)
                signal_days.add(date_key)
                daily_hits_map.setdefault(date_key, []).append(hit)

                fee = 0.0
                if key not in active_positions:
                    fee = pos_size * (commission + 0.1 * (leverage - 1) / 10000)
                    active_positions[key] = {"size": pos_size, "sign": direction}
                elif active_positions[key]["sign"] != direction:
                    fee = pos_size * (2 * commission + 0.1 * (leverage - 1) / 10000)
                    active_positions[key] = {"size": pos_size, "sign": direction}
                    asset_pnl_tracker[key] = asset_pnl_tracker.get(key, 0) - fee
                    total_trades += 1

                pnl = pos_size * direction * move - fee
                all_trade_pnl.append(pnl)
                asset_pnl_tracker[key] = asset_pnl_tracker.get(key, 0) + pnl
                current_cash   -= fee
                ts_pnl         += pnl
                total_commission += fee

                arrival = ts + pd.Timedelta(minutes=_INTRADAY_MIN * 2)
                pending_pnl[arrival] = pending_pnl.get(arrival, 0) + pnl + fee

        equity_history.append({"timestamp": str(ts), "equity": current_cash})
        daily_pnl_map[date_key] = daily_pnl_map.get(date_key, 0.0) + ts_pnl
        if current_cash > peak:
            peak = current_cash
        mdd_tracker = max(mdd_tracker, (peak - current_cash) / peak)

    # close remaining positions
    for key in list(active_positions.keys()):
        pos  = active_positions.pop(key)
        fee  = pos["size"] * commission
        current_cash   -= fee
        total_commission += fee
        total_trades   += 1

    total_ret  = (current_cash - initial_capital) / initial_capital

    # ── metrics ──────────────────────────────────────────────
    arr = np.array(all_trade_pnl) if all_trade_pnl else np.array([])
    win_rate_5m = nan_safe(float((arr > 0).mean())) if arr.size else None
    hit_rate_5m = nan_safe(float(np.mean(hits)))    if hits    else None

    # Daily win rate: end-of-day equity vs start-of-day equity, signal days only
    if equity_history:
        eq_df = pd.DataFrame(equity_history)
        eq_df["timestamp"] = pd.to_datetime(eq_df["timestamp"])
        eq_df["date"] = eq_df["timestamp"].dt.date.astype(str)
        win_days = 0
        counted_days = 0
        for date in signal_days:
            day_eq = eq_df[eq_df["date"] == date]["equity"]
            if len(day_eq) >= 2:
                counted_days += 1
                if float(day_eq.iloc[-1]) > float(day_eq.iloc[0]):
                    win_days += 1
        win_rate_day = nan_safe(win_days / counted_days) if counted_days > 0 else None
    else:
        win_rate_day = None

    hit_rate_day  = nan_safe(float(np.mean([
        np.mean(v) >= 0.5 for v in daily_hits_map.values()
    ]))) if daily_hits_map else None

    # Sharpe — Kevin's exact method: ALL bars (incl. idle), pct_change fillna(0), sqrt(PPY)
    # Including idle bars naturally deflates both mean and std so annualization is correct.
    # Filtering to signal bars only and using sqrt(PPY) would ~6x inflate Sharpe.
    if equity_history:
        eq_series = pd.Series([e["equity"] for e in equity_history], dtype=float)
        eq_ret = eq_series.pct_change().fillna(0)
        exc = eq_ret - rf_per_period
        if len(exc) > 1 and exc.std() != 0:
            sharpe = nan_safe(float(exc.mean() / exc.std() * np.sqrt(ppy)))
        else:
            sharpe = None
    else:
        sharpe = None

    wins_arr   = arr[arr > 0]
    losses_arr = arr[arr < 0]
    avg_win    = float(wins_arr.mean())   if wins_arr.size   else 0.0
    avg_loss   = float(losses_arr.mean()) if losses_arr.size else 0.0
    exp_value  = nan_safe(avg_win - abs(avg_loss))
    pf         = nan_safe(float(wins_arr.sum() / abs(losses_arr.sum()))) \
                 if losses_arr.size and losses_arr.sum() != 0 else None
    calmar     = nan_safe(float(total_ret / mdd_tracker)) if mdd_tracker != 0 else None

    # 10-day signal squares
    day_stats = _build_day_squares(df, square_dates, min_confidence)

    # per-asset breakdown
    asset_breakdown = {
        k: nan_safe(v) for k, v in sorted(
            asset_pnl_tracker.items(), key=lambda x: x[1], reverse=True
        )
    }

    return {
        "win_rate_5m":    win_rate_5m,
        "win_rate_day":   win_rate_day,
        "hit_rate_5m":    hit_rate_5m,
        "hit_rate_day":   hit_rate_day,
        "sharpe":         sharpe,
        "mdd":            nan_safe(mdd_tracker),
        "calmar":         calmar,
        "exp_value":      exp_value,
        "profit_factor":  pf,
        "cum_ret":        nan_safe(total_ret),
        "final_capital":  nan_safe(current_cash),
        "total_signals":  int(arr.size),
        "total_trades":   total_trades,
        "total_commission": nan_safe(total_commission),
        "asset_breadth":  f"{sum(1 for v in asset_pnl_tracker.values() if v > 0)}/{len(asset_pnl_tracker)}",
        "asset_breakdown": asset_breakdown,
        "days":           day_stats,
    }


def _build_day_squares(df: pd.DataFrame, square_dates: list, min_confidence: float) -> list:
    day_stats = []
    for date in square_dates:
        day_df    = df[df["market_date"] == date]
        sig_cnt   = int((day_df["abs_sentiment"] >= min_confidence).sum()) if not day_df.empty else 0
        avg_s     = float(day_df["true_sentiment"].mean()) if not day_df.empty else 0.0
        direction = "bullish" if avg_s > min_confidence else "bearish" if avg_s < -min_confidence else "neutral"
        day_stats.append({"date": date, "sig_count": sig_cnt, "direction": direction, "avg_sentiment": nan_safe(avg_s)})
    return day_stats


def _empty_sim_result(square_dates: list, df: pd.DataFrame, min_confidence: float) -> dict:
    return {
        "win_rate_5m": None, "win_rate_day": None,
        "hit_rate_5m": None, "hit_rate_day": None,
        "sharpe": None, "mdd": None, "calmar": None,
        "exp_value": None, "profit_factor": None,
        "cum_ret": None, "final_capital": None,
        "total_signals": 0, "total_trades": 0,
        "total_commission": None, "asset_breadth": "0/0",
        "asset_breakdown": {}, "days": _build_day_squares(df, square_dates, min_confidence),
    }


@app.get("/api/stock-backtest")
def stock_backtest(
    leverage:       float = Query(default=1.0,  ge=1.0, le=10.0),
    commission:     float = Query(default=5.0,  ge=0.0, le=50.0),   # bps — Kevin's default
    min_confidence: float = Query(default=0.8,  ge=0.0, le=1.0),
    max_bet_pct:    float = Query(default=0.5,  ge=0.01, le=1.0),
    days:           int   = Query(default=60,   ge=1,   le=60),
    square_days:    int   = Query(default=10,   ge=1,   le=60),
    initial_capital: float = Query(default=10000.0, ge=1000.0),
):
    params_key = f"{leverage}_{commission}_{min_confidence}_{max_bet_pct}_{days}_{square_days}_{initial_capital}"
    now = _time.time()
    if (
        _BACKTEST_CACHE["data"]
        and _BACKTEST_CACHE["params_key"] == params_key
        and (now - _BACKTEST_CACHE["fetched_at"]) < _BACKTEST_TTL
    ):
        return _BACKTEST_CACHE["data"]

    panel = load_csv("panel_15m.csv")
    if panel.empty:
        raise HTTPException(status_code=503, detail="panel_15m.csv not found or empty")

    panel = with_market_dates(panel)
    for col in ["true_sentiment", "stock_close", "abs_sentiment", "time_to_exp", "next_stock_move"]:
        if col in panel.columns:
            panel[col] = pd.to_numeric(panel[col], errors="coerce")
    if "abs_sentiment" not in panel.columns:
        panel["abs_sentiment"] = panel["true_sentiment"].abs()

    panel["TIMESTAMP"] = pd.to_datetime(panel["TIMESTAMP"])
    panel = panel.sort_values(["KEY", "TIMESTAMP"]).reset_index(drop=True)
    panel["next_stock_move"] = panel.groupby("KEY")["stock_close"].transform(
        lambda x: np.log(x.shift(-2) / x.shift(-1))
    )

    unique_dates = sorted(panel["market_date"].unique())
    keep_dates   = unique_dates[-days:]
    square_dates = unique_dates[-square_days:]
    panel        = panel[panel["market_date"].isin(keep_dates)].copy()

    # ── Portfolio simulation (_BT_TICKERS only, shared $initial_capital) ──
    portfolio_result = _pro_backtest_sim(
        panel, tickers=_BT_TICKERS,
        initial_capital=initial_capital, leverage=leverage,
        min_confidence=min_confidence, max_bet_pct=max_bet_pct,
        commission_bps=commission, square_dates=square_dates,
    )

    # ── Individual simulations (each ticker owns $initial_capital) ──
    individual_result: dict = {}
    for ticker in _BT_TICKERS:
        df_t = panel[panel["KEY"] == ticker].copy()
        individual_result[ticker] = _pro_backtest_sim(
            df_t, tickers=[ticker],
            initial_capital=initial_capital, leverage=leverage,
            min_confidence=min_confidence, max_bet_pct=max_bet_pct,
            commission_bps=commission, square_dates=square_dates,
        )

    payload = {
        "portfolio":   portfolio_result,
        "individual":  individual_result,
        "square_days": square_dates,
        "keep_dates":  keep_dates,
        "params": {
            "leverage": leverage, "commission_bps": commission,
            "min_confidence": min_confidence, "max_bet_pct": max_bet_pct,
            "days": days, "square_days": square_days,
            "initial_capital": initial_capital,
        },
    }
    _BACKTEST_CACHE.update({"data": payload, "fetched_at": now, "params_key": params_key})
    return payload
