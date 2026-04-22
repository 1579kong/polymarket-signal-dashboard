'use client'

import { useMemo } from 'react'
import { useRouter } from 'next/navigation'
import {
  Area,
  AreaChart,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import type { ProbabilityPoint, SentimentPoint, StockPoint } from '@/lib'

interface Props {
  days: number
  stock: StockPoint[]
  prob: ProbabilityPoint[]
  sentiment?: SentimentPoint[]
  extended?: boolean
  ticker?: string
}

function formatAxisLabel(value: string) {
  const dt = new Date(value)
  if (Number.isNaN(dt.getTime())) return value.slice(5, 10)
  return dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

function formatTimeLabel(value: string) {
  const dt = new Date(value)
  if (Number.isNaN(dt.getTime())) return value
  return dt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' })
}

function buildSeries<T extends { timestamp: string }>(
  rows: T[],
  extractor: (row: T) => number | null,
  days: number,
) {
  if (days === 1) {
    return rows.map(row => ({
      x: row.timestamp,
      label: formatTimeLabel(row.timestamp),
      value: extractor(row),
    }))
  }

  const byDay = new Map<string, { x: string; label: string; value: number | null }>()
  rows.forEach(row => {
    const day = row.timestamp.slice(0, 10)
    byDay.set(day, {
      x: day,
      label: formatAxisLabel(day),
      value: extractor(row),
    })
  })

  return Array.from(byDay.values()).sort((a, b) => a.x.localeCompare(b.x))
}

export default function CombinedChart({ days, stock, prob, sentiment, extended = false, ticker }: Props) {
  const router = useRouter()
  const stockSeries = useMemo(
    () => buildSeries(stock, row => row.close, days),
    [stock, days],
  )

  const probSeries = useMemo(() => {
    const base = buildSeries(prob, row => (row.price_up !== null ? row.price_up * 100 : null), days)
    if (days !== 1 || !sentiment || sentiment.length === 0) return base
    // Normalize to first 19 chars (YYYY-MM-DDTHH:MM:SS) — prob_series timestamps are
    // UTC-aware (+00:00) but sentiment timestamps are tz-naive; strip offset before comparing.
    const bsMap = new Map(sentiment.map(s => [s.timestamp.slice(0, 19), s.bs_neutral_prob]))
    return base.map(p => ({
      ...p,
      bs_prob: (() => { const v = bsMap.get(p.x.slice(0, 19)); return v != null ? v * 100 : null })(),
    }))
  }, [prob, sentiment, days])

  const latestPrice = stockSeries.length > 0 ? stockSeries[stockSeries.length - 1].value : null
  const rangeLabel = days === 1 ? '1D' : `${days}D`

  return (
    <div style={{ marginBottom: '32px' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '24px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <div style={{ width: '6px', height: '6px', borderRadius: '50%', background: '#0ea5e9' }} />
          <div style={{ fontSize: '10px', color: '#8a9ab5', textTransform: 'uppercase', letterSpacing: '2px', fontFamily: '"Courier New", monospace' }}>
            PRICE + POLYMARKET PROBABILITY · {rangeLabel}
            {days === 1 && (extended ? ' · ALL HOURS' : ' · 9:30–4:00 PM ET')}
          </div>
        </div>
        {days === 1 && ticker && (
          <button
            onClick={() => {
              const base = `/asset/${ticker}?days=1`
              router.push(extended ? base : `${base}&extended=1`)
            }}
            style={{
              padding: '3px 10px', fontSize: '10px', fontWeight: 700, letterSpacing: '1px',
              fontFamily: '"Courier New", monospace', cursor: 'pointer',
              border: `1px solid ${extended ? '#f59e0b' : '#1e3a5f'}`,
              borderRadius: '3px',
              background: extended ? '#1a1000' : '#030609',
              color: extended ? '#f59e0b' : '#8a9ab5',
            }}
          >
            {extended ? '▶ Market Hours' : '⤢ Extend'}
          </button>
        )}
      </div>

      <div style={{ marginBottom: '28px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: '10px' }}>
          <div style={{ fontSize: '10px', color: '#8a9ab5', textTransform: 'uppercase', letterSpacing: '1.5px', fontFamily: '"Courier New", monospace' }}>
            Stock price
          </div>
          <div style={{ fontSize: '12px', color: '#cbd5e1', fontFamily: '"Courier New", monospace' }}>
            {latestPrice !== null ? `$${latestPrice.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—'}
          </div>
        </div>

        <div style={{ height: '280px', width: '100%' }}>
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={stockSeries}>
              <defs>
                <linearGradient id="assetPriceFill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor="#60a5fa" stopOpacity={0.24} />
                  <stop offset="95%" stopColor="#60a5fa" stopOpacity={0.04} />
                </linearGradient>
              </defs>
              <CartesianGrid stroke="#2a3f58" strokeDasharray="1 0" />
              <XAxis dataKey="label" stroke="#2a3f58" fontSize={9} tickMargin={10} minTickGap={18} axisLine={false} tickLine={false} tick={{ fill: '#6a8098' }} />
              <YAxis
                stroke="#2a3f58"
                fontSize={9}
                domain={['auto', 'auto']}
                tickFormatter={(value) => `$${Number(value).toFixed(0)}`}
                axisLine={false}
                tickLine={false}
                tick={{ fill: '#6a8098' }}
                orientation="right"
              />
              <Tooltip
                formatter={(value) => {
                  const numeric = typeof value === 'number' ? value : null
                  return numeric === null ? '—' : `$${numeric.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                }}
                labelFormatter={(label) => `${days === 1 ? 'Time' : 'Date'} ${label}`}
                contentStyle={{ background: '#0a1828', border: '1px solid #243550', color: '#e2e8f0' }}
              />
              <Area type="monotone" dataKey="value" stroke="#60a5fa" strokeWidth={2} fill="url(#assetPriceFill)" connectNulls />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      </div>

      <div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: '10px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <div style={{ width: '18px', height: '2px', background: '#38bdf8' }} />
              <span style={{ fontSize: '10px', color: '#8a9ab5', textTransform: 'uppercase', letterSpacing: '1.5px', fontFamily: '"Courier New", monospace' }}>Polymarket</span>
            </div>
            {days === 1 && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <div style={{ width: '18px', height: '2px', background: '#f59e0b', borderTop: '2px dashed #f59e0b' }} />
                <span style={{ fontSize: '10px', color: '#8a9ab5', textTransform: 'uppercase', letterSpacing: '1.5px', fontFamily: '"Courier New", monospace' }}>BS Neutral</span>
              </div>
            )}
          </div>
          <div style={{ fontSize: '12px', color: '#38bdf8', fontFamily: '"Courier New", monospace' }}>
            {probSeries.length > 0 && probSeries[probSeries.length - 1].value !== null
              ? `${Number(probSeries[probSeries.length - 1].value).toFixed(1)}%`
              : '—'}
          </div>
        </div>

        <div style={{ height: '190px', width: '100%' }}>
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={probSeries}>
              <CartesianGrid stroke="#2a3f58" strokeDasharray="1 0" />
              <XAxis dataKey="label" stroke="#2a3f58" fontSize={9} tickMargin={10} minTickGap={18} axisLine={false} tickLine={false} tick={{ fill: '#6a8098' }} />
              <YAxis
                stroke="#2a3f58"
                fontSize={9}
                domain={[0, 100]}
                tickFormatter={(value) => `${Math.round(Number(value))}%`}
                axisLine={false}
                tickLine={false}
                tick={{ fill: '#6a8098' }}
                orientation="right"
              />
              <Tooltip
                formatter={(value, name) => {
                  const numeric = typeof value === 'number' ? value : null
                  const label = name === 'bs_prob' ? 'BS Neutral' : 'Polymarket'
                  return [numeric === null ? '—' : `${numeric.toFixed(1)}%`, label]
                }}
                labelFormatter={(label) => `${days === 1 ? 'Time' : 'Date'} ${label}`}
                contentStyle={{ background: '#0a1828', border: '1px solid #243550', color: '#e2e8f0' }}
              />
              <Line type="monotone" dataKey="value" stroke="#38bdf8" strokeWidth={2} dot={false} connectNulls />
              {days === 1 && (
                <Line type="monotone" dataKey="bs_prob" stroke="#f59e0b" strokeWidth={1.5} strokeDasharray="4 3" dot={false} connectNulls />
              )}
            </LineChart>
          </ResponsiveContainer>
        </div>
      </div>
    </div>
  )
}
