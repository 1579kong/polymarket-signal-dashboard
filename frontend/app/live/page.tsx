'use client'

import React, { useEffect, useState, useRef, useMemo } from 'react'
import { Treemap, ResponsiveContainer, AreaChart, Area, LineChart, Line, Tooltip, Legend } from 'recharts'
import { useRouter } from 'next/navigation'
import {
  fetchLive, fetchSignalsToday, fetchHeatmap,
  fmtPrice, fmtProb, fmtRet, polyColor, retColor,
  type LiveRecord, type SignalToday, type HeatmapEntry,
} from '@/lib'

const BASE = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

// ─── Tab switcher ─────────────────────────────────────────────────────────────
type Tab = 'overview' | 'heatmap' | 'table'

const TABS: { id: Tab; label: string }[] = [
  { id: 'overview', label: 'Market Overview' },
  { id: 'heatmap',  label: 'Heatmap View'   },
  { id: 'table',    label: 'Backtest'        },
]

function TabBar({ active, onChange }: { active: Tab; onChange: (t: Tab) => void }) {
  return (
    <div style={{ display: 'flex', gap: '4px', padding: '10px 16px 0' }}>
      {TABS.map(tab => {
        const isActive = tab.id === active
        return (
          <button
            key={tab.id}
            onClick={() => onChange(tab.id)}
            style={{
              padding: '8px 20px',
              fontSize: '11px',
              fontWeight: isActive ? 800 : 700,
              letterSpacing: '1.2px',
              textTransform: 'uppercase',
              fontFamily: "'Courier New', monospace",
              cursor: 'pointer',
              borderTop: isActive ? '1px solid #1e40af' : '1px solid #0f1a2a',
              borderLeft: isActive ? '1px solid #1e40af' : '1px solid #0f1a2a',
              borderRight: isActive ? '1px solid #1e40af' : '1px solid #0f1a2a',
              borderBottom: 'none',
              borderRadius: '5px 5px 0 0',
              background: isActive ? '#0d1e3a' : '#030609',
              color: isActive ? '#ffffff' : '#8a9ab5',
              transition: 'all 0.15s',
              position: 'relative',
              bottom: '-1px',
              zIndex: isActive ? 2 : 1,
            }}
          >
            {tab.label}
          </button>
        )
      })}
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════
// SHARED: Banner
// ═══════════════════════════════════════════════════════════════
function getSparkline(ret: number | null) {
  if (ret === null) return <svg width="80" height="18" />
  const c = retColor(ret)
  const isUp = ret >= 0
  let y = isUp ? 16 : 2
  const step = isUp ? -1.5 : 1.5
  const seed = Math.abs(ret * 100)
  const pts = []
  for (let i = 0; i < 9; i++) {
    const x = i * 10
    const noise = Math.sin(seed + i * 3.14) * 3
    pts.push(`${x},${Math.max(2, Math.min(16, y + noise))}`)
    y += step
  }
  return (
    <svg width="80" height="18" style={{ display: 'block' }}>
      <polyline points={pts.join(' ')} fill="none" stroke={c} strokeWidth="1.2" strokeLinejoin="round" />
    </svg>
  )
}

function Banner({ records }: { records: LiveRecord[] }) {
  const CAT_LABEL: Record<string, string> = {
    'US Equities': 'EQUITY',
    'Indices': 'INDEX',
    'Crypto': 'CRYPTO',
    'Commodities': 'COMMODITY',
  }
  const items = records.filter(r => r.category && CAT_LABEL[r.category])
  if (items.length === 0) return null
  const duped = [...items, ...items]
  const duration = items.length * 3
  return (
    <div style={{ width: '100%', height: '52px', background: '#030609', borderBottom: '1px solid #111e2e', overflow: 'hidden', display: 'flex', alignItems: 'center' }}>
      <style>{`@keyframes scrollBanner{0%{transform:translateX(0)}100%{transform:translateX(-50%)}}`}</style>
      <div style={{ display: 'flex', animation: `scrollBanner ${duration}s linear infinite`, width: 'max-content' }}>
        {duped.map((rec, i) => (
          <div key={i} style={{ minWidth: '140px', borderRight: '1px solid #0f1a2a', padding: '4px 16px', display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontSize: '11px', letterSpacing: '2px', color: '#94a3b8', fontWeight: 700 }}>{rec.ticker}</span>
              <span style={{ fontSize: '11px', color: retColor(rec.ret_pct), fontWeight: 700 }}>{fmtRet(rec.ret_pct)}</span>
            </div>
            <div style={{ padding: '2px 0' }}>{getSparkline(rec.ret_pct)}</div>
            <div style={{ fontSize: '10px', fontWeight: 700, letterSpacing: '1.5px', color: '#334155' }}>{CAT_LABEL[rec.category ?? ''] ?? ''}</div>
          </div>
        ))}
      </div>
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════
// TAB 1: Market Overview (candlestick + Polymarket cards)
// ═══════════════════════════════════════════════════════════════
interface Candle { t: string; o: number; h: number; l: number; c: number }
interface SymbolData { candles: Candle[]; prev_close: number | null }
interface OverviewResponse { symbols: { label: string; symbol: string }[]; data: Record<string, SymbolData> }
interface PolyCard {
  category: string; title: string; display_label: string
  probability: number | null; leading_outcome: string | null; market_type: string
  prob_24h_change: number | null; volume_24hr: number | null; ends: string
  image_url: string | null; event_slug: string | null; interpretation: string | null
  prob_history?: { t: number; p: number }[]
  outcome_histories?: { outcome: string; history: { t: number; p: number }[] }[]
}
interface OverviewMarketsResponse { featured: PolyCard; cards: PolyCard[]; extra_cards?: PolyCard[] }

const CAT_COLOR: Record<string, string> = {
  Rates:       '#38bdf8',
  Trade:       '#f59e0b',
  Markets:     '#22c55e',
  Commodities: '#a78bfa',
  Conflict:    '#ef4444',
  Politics:    '#94a3b8',
}
function probColor(p: number | null) {
  if (p === null) return '#647a96'
  return p > 0.6 ? '#22c55e' : p < 0.4 ? '#ef4444' : '#94a3b8'
}
function fmtVol(v: number | null) {
  if (!v) return '—'
  return v >= 1_000_000 ? `$${(v / 1_000_000).toFixed(1)}M` : `$${(v / 1_000).toFixed(0)}K`
}

function CandleStrip({ label, symData }: { label: string; symData: SymbolData | undefined }) {
  const W = 230, H = 44, PAD_L = 3, PAD_T = 3, PAD_B = 12
  const plotW = W - PAD_L - 4, plotH = H - PAD_T - PAD_B
  if (!symData || symData.candles.length < 2) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', height: `${H + 8}px`, padding: '0 8px', borderBottom: '1px solid #0f1a2a' }}>
        <span style={{ fontSize: '9px', color: '#374151' }}>{label} — no data</span>
      </div>
    )
  }
  const { candles, prev_close: prevClose } = symData
  const last = candles[candles.length - 1].c
  const ref = prevClose && prevClose > 0 ? prevClose : candles[0].o
  const pct = ((last / ref) - 1) * 100
  const accent = pct >= 0 ? '#26a69a' : '#ef5350'
  const yMin = Math.min(...candles.map(c => c.l))
  const yMax = Math.max(...candles.map(c => c.h))
  const yR = yMax > yMin ? yMax - yMin : Math.abs(yMax) * 0.003 + 1e-6
  const n = candles.length
  const bW = Math.max(1.2, plotW / n - 0.6)
  const toX = (i: number) => PAD_L + (i + 0.5) * (plotW / n)
  const toY = (v: number) => PAD_T + plotH - ((v - yMin) / yR) * plotH
  const prevY = prevClose && prevClose > 0 ? toY(prevClose) : null
  const hourTicks: { x: number; label: string }[] = []
  candles.forEach((c, i) => { if (c.t.endsWith(':00') && i > 0) hourTicks.push({ x: toX(i), label: c.t }) })
  return (
    <div style={{ borderBottom: '1px solid #0f1a2a', padding: '3px 4px 0' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
        <span style={{ fontSize: '8px', fontWeight: 'bold', color: '#8a9ab5' }}>{label}</span>
        <div style={{ display: 'flex', gap: '5px' }}>
          <span style={{ fontSize: '9px', fontWeight: 'bold', color: '#f1f5f9' }}>{fmtPrice(last)}</span>
          <span style={{ fontSize: '8px', color: accent }}>{pct >= 0 ? '+' : ''}{pct.toFixed(2)}%</span>
        </div>
      </div>
      <svg width={W} height={H} style={{ display: 'block', overflow: 'visible' }}>
        <line x1={0} y1={PAD_T} x2={0} y2={PAD_T + plotH} stroke={accent} strokeWidth={2} />
        {prevY !== null && <line x1={PAD_L} y1={prevY} x2={W} y2={prevY} stroke="#1e3a5f" strokeWidth={0.6} strokeDasharray="3,2" />}
        {hourTicks.map((tk, i) => <line key={i} x1={tk.x} y1={PAD_T} x2={tk.x} y2={PAD_T + plotH} stroke="#1a2535" strokeWidth={0.4} />)}
        {candles.map((c, i) => {
          const x = toX(i), color = c.c >= c.o ? '#26a69a' : '#ef5350'
          const bTop = toY(Math.max(c.o, c.c)), bH = Math.max(0.7, toY(Math.min(c.o, c.c)) - bTop)
          return <g key={i}><line x1={x} y1={toY(c.h)} x2={x} y2={toY(c.l)} stroke={color} strokeWidth={0.5} /><rect x={x - bW / 2} y={bTop} width={bW} height={bH} fill={color} /></g>
        })}
        {hourTicks.map((tk, i) => <text key={i} x={tk.x} y={H - 1} textAnchor="middle" fontSize={6} fill="#4b5563">{tk.label}</text>)}
        <text x={PAD_L} y={H - 1} textAnchor="start" fontSize={6} fill="#4b5563">9:30</text>
      </svg>
    </div>
  )
}

function CatBadge({ category }: { category: string }) {
  const c = CAT_COLOR[category] ?? '#647a96'
  return (
    <span style={{ fontSize: '10px', fontWeight: 700, letterSpacing: '1px', textTransform: 'uppercase', color: c, background: c + '18', border: `1px solid ${c}33`, borderRadius: '3px', padding: '2px 8px' }}>
      {category}
    </span>
  )
}

function FeaturedCard({ card }: { card: PolyCard }) {
  const prob = card.probability ?? 0
  const pColor = probColor(card.probability)
  const change = card.prob_24h_change
  const showTrend = change !== null && Math.abs(change ?? 0) >= 0.01
  return (
    <div style={{ background: '#0a1628', border: '1px solid #1a2840', borderRadius: '6px', overflow: 'hidden', display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div style={{ padding: '16px 18px', flex: 1, display: 'flex', flexDirection: 'column', gap: '8px' }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px' }}>
          {card.image_url && (
            <img src={card.image_url} alt="" style={{ width: '36px', height: '36px', objectFit: 'cover', borderRadius: '6px', flexShrink: 0, border: '1px solid #1a2840' }} />
          )}
          <CatBadge category={card.category} />
        </div>
        <div style={{ fontSize: '16px', fontWeight: 500, color: '#f1f5f9', lineHeight: 1.4 }}>{card.display_label || card.title}</div>
        {card.interpretation && <div style={{ fontSize: '11px', color: '#8a9ab5', lineHeight: 1.5 }}>{card.interpretation}</div>}

        {/* Outcome probability history chart */}
        {(() => {
          const histories = card.outcome_histories?.filter(o => o.history.length > 1) ?? []
          if (histories.length === 0) return null
          const COLORS = ['#22c55e','#ef4444','#f59e0b','#38bdf8','#a78bfa','#fb923c']
          // Merge all timestamps into unified dataset
          const allTs = [...new Set(histories.flatMap(o => o.history.map(h => h.t)))].sort((a,b)=>a-b)
          const merged = allTs.map(t => {
            const row: Record<string, number|null> = { t }
            for (const o of histories) {
              const pt = o.history.find(h => h.t === t)
              row[o.outcome] = pt ? pt.p : null
            }
            return row
          })
          return (
            <div style={{ height: '90px', marginTop: '4px' }}>
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={merged} margin={{ top: 2, right: 0, bottom: 0, left: 0 }}>
                  {histories.map((o, i) => (
                    <Line
                      key={o.outcome}
                      type="monotone"
                      dataKey={o.outcome}
                      stroke={COLORS[i % COLORS.length]}
                      strokeWidth={1.5}
                      dot={false}
                      isAnimationActive={false}
                      connectNulls
                    />
                  ))}
                  <Tooltip
                    contentStyle={{ background: '#0d1e3a', border: '1px solid #1e3a5f', borderRadius: '4px', fontSize: '9px', color: '#94a3b8', maxWidth: '200px' }}
                    formatter={(v: number, name: string) => [`${Math.round(v * 100)}%`, name.length > 20 ? name.slice(0,20)+'…' : name]}
                    labelFormatter={() => ''}
                  />
                  <Legend
                    wrapperStyle={{ fontSize: '8px', color: '#647a96', paddingTop: '2px' }}
                    formatter={(v: string) => v.length > 18 ? v.slice(0,18)+'…' : v}
                  />
                </LineChart>
              </ResponsiveContainer>
            </div>
          )
        })()}

        <div style={{ marginTop: 'auto', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end' }}>
          <div>
            <div style={{ fontSize: '40px', fontWeight: 'bold', color: pColor, lineHeight: 1 }}>{Math.round(prob * 100)}%</div>
            {card.leading_outcome && <div style={{ fontSize: '10px', color: '#94a3b8', marginTop: '3px' }}>→ {card.leading_outcome}</div>}
          </div>
          <div style={{ textAlign: 'right' }}>
            {showTrend && <div style={{ fontSize: '13px', fontWeight: 'bold', color: (change ?? 0) > 0 ? '#22c55e' : '#ef4444' }}>{(change ?? 0) > 0 ? '▲' : '▼'} {Math.abs(Math.round((change ?? 0) * 1000) / 10)}pp</div>}
            <div style={{ fontSize: '11px', fontWeight: 700, color: '#94a3b8' }}>{fmtVol(card.volume_24hr)} 24h vol</div>
            <div style={{ fontSize: '10px', fontWeight: 700, color: '#8a9ab5', marginTop: '2px' }}>ends {card.ends}</div>
          </div>
        </div>
      </div>
    </div>
  )
}

function stripHtml(s: string): string {
  return s.replace(/<[^>]*>/g, '')
}

function SmallCard({ card }: { card: PolyCard }) {
  const prob = card.probability ?? 0
  const pColor = probColor(card.probability)
  const change = card.prob_24h_change
  const showTrend = change !== null && Math.abs(change ?? 0) >= 0.01
  const interp = card.interpretation ? stripHtml(card.interpretation.trim()) : null
  return (
    <div
      style={{ background: '#0a1628', border: '1px solid #1a2840', borderRadius: '5px', overflow: 'hidden', display: 'flex', flexDirection: 'column', height: '100%' }}
      onMouseEnter={e => (e.currentTarget.style.borderColor = '#1e3a5f')}
      onMouseLeave={e => (e.currentTarget.style.borderColor = '#1a2840')}
    >
      <div style={{ padding: '10px 12px', flex: 1, display: 'flex', flexDirection: 'column', gap: '4px', overflow: 'hidden' }}>
        <div><CatBadge category={card.category} /></div>
        <div style={{ fontSize: '12px', fontWeight: 700, color: '#e2e8f0', lineHeight: 1.35, overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' }}>{card.display_label || card.title}</div>
        {(card.leading_outcome || interp) && (
          <div style={{ fontSize: '11px', fontWeight: 600, color: '#94a3b8', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>
            {card.leading_outcome ? `→ ${card.leading_outcome}` : interp}
          </div>
        )}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', marginTop: 'auto', paddingTop: '4px' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: '5px' }}>
              <span style={{ fontSize: '26px', fontWeight: 800, color: pColor, lineHeight: 1 }}>{Math.round(prob * 100)}%</span>
              {showTrend && (
                <span style={{ fontSize: '11px', fontWeight: 700, color: (change ?? 0) > 0 ? '#22c55e' : '#ef4444' }}>
                  {(change ?? 0) > 0 ? '▲' : '▼'}{Math.abs(Math.round((change ?? 0) * 1000) / 10)}pp
                </span>
              )}
            </div>
          </div>
          <div style={{ textAlign: 'right' }}>
            <div style={{ fontSize: '11px', fontWeight: 700, color: '#94a3b8' }}>{fmtVol(card.volume_24hr)}</div>
            <div style={{ fontSize: '11px', fontWeight: 700, color: '#8a9ab5', marginTop: '2px' }}>ends {card.ends}</div>
          </div>
        </div>
      </div>
    </div>
  )
}

const FALLBACK_SYMBOLS = [
  { label: 'S&P 500', symbol: '^GSPC' }, { label: 'Nasdaq 100', symbol: '^NDX' },
  { label: 'VIX', symbol: '^VIX' }, { label: '10Y Treasury', symbol: '^TNX' },
  { label: '2Y Treasury', symbol: '^IRX' }, { label: 'Dollar Index', symbol: 'DX-Y.NYB' },
  { label: 'Gold', symbol: 'GC=F' }, { label: 'Oil (WTI)', symbol: 'CL=F' },
  { label: 'Bitcoin', symbol: 'BTC-USD' }, { label: 'Ethereum', symbol: 'ETH-USD' },
]

// CandleStrip row height: SVG 44px + header ~16px + padding 3px top + border 1px = 64px
const STRIP_H = 64

const OVERVIEW_LABELS = new Set(['S&P 500','Nasdaq 100','VIX','10Y Treasury','2Y Treasury','Dollar Index','Gold','Oil (WTI)','Bitcoin','Ethereum'])
const DEDUP_KEYWORDS = ['bitcoin','ethereum','gold','oil','crude']

interface BannerItem { label: string; pct: number | null; price: number | null; dim: string }

function OverviewBanner({ overview, live }: { overview: OverviewResponse | null; live: LiveRecord[] }) {
  const items: BannerItem[] = []

  // 10 macro symbols from candlestick data
  for (const { label } of (overview?.symbols ?? FALLBACK_SYMBOLS)) {
    const sym = overview?.data[label]
    if (sym && sym.candles.length > 0) {
      const last = sym.candles[sym.candles.length - 1].c
      const ref = sym.prev_close && sym.prev_close > 0 ? sym.prev_close : sym.candles[0].o
      const pct = ref > 0 ? ((last / ref) - 1) * 100 : null
      items.push({ label, pct, price: last, dim: 'MACRO' })
    } else {
      items.push({ label, pct: null, price: null, dim: 'MACRO' })
    }
  }

  // live records — deduplicate against macro symbols
  for (const r of live) {
    const lbl = (r.label || r.ticker || '').toLowerCase()
    if (DEDUP_KEYWORDS.some(k => lbl.includes(k))) continue
    if (OVERVIEW_LABELS.has(r.label || '')) continue
    items.push({ label: r.ticker ?? r.label ?? '', pct: r.ret_pct, price: r.last_close, dim: r.category ?? '' })
  }

  const duped = [...items, ...items]
  const duration = items.length * 2.8

  return (
    <div style={{
      position: 'absolute', top: 0, left: 0, right: 0,
      height: `${STRIP_H}px`,
      background: '#030609',
      borderBottom: '1px solid #111e2e',
      overflow: 'hidden',
      display: 'flex', alignItems: 'center',
      zIndex: 5,
      borderRadius: '6px 6px 0 0',
    }}>
      <style>{`@keyframes ob{0%{transform:translateX(0)}100%{transform:translateX(-50%)}}`}</style>
      <div style={{ display: 'flex', animation: `ob ${duration}s linear infinite`, width: 'max-content' }}>
        {duped.map((item, i) => (
          <div key={i} style={{ minWidth: '140px', borderRight: '1px solid #0f1a2a', padding: '4px 16px', display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontSize: '11px', fontWeight: 700, letterSpacing: '2px', color: '#94a3b8', whiteSpace: 'nowrap', overflow: 'hidden', maxWidth: '80px' }}>{item.label}</span>
              <span style={{ fontSize: '11px', fontWeight: 700, color: item.pct === null ? '#647a96' : item.pct >= 0 ? '#22c55e' : '#ef4444' }}>
                {item.pct === null ? '—' : (item.pct >= 0 ? '+' : '') + item.pct.toFixed(2) + '%'}
              </span>
            </div>
            <div style={{ padding: '2px 0' }}>{getSparkline(item.pct)}</div>
            <div style={{ fontSize: '10px', fontWeight: 700, letterSpacing: '1.5px', color: '#334155' }}>
              {item.dim}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

function MarketOverviewTab({ live, onLoading }: { live: LiveRecord[]; onLoading?: (v: boolean) => void }) {
  const [overview, setOverview] = useState<OverviewResponse | null>(null)
  const [polyData, setPolyData] = useState<OverviewMarketsResponse | null>(null)
  const [loading, setLoading] = useState(true)
  useEffect(() => { onLoading?.(loading) }, [loading])

  useEffect(() => {
    const load = async (initial = false) => {
      if (initial) setLoading(true)
      try {
        const [ov, poly] = await Promise.all([
          fetch(`${BASE}/api/market-overview`, { cache: 'no-store' }).then(r => r.ok ? r.json() : null),
          fetch(`${BASE}/api/overview-markets`, { cache: 'no-store' }).then(r => r.ok ? r.json() : null),
        ])
        if (ov) setOverview(ov)
        if (poly) setPolyData(poly)
      } catch { /* backend offline */ }
      finally { if (initial) setLoading(false) }
    }
    load(true)
    const iv = setInterval(() => load(false), 60_000)
    return () => clearInterval(iv)
  }, [])

  const SYMBOLS = overview?.symbols ?? FALLBACK_SYMBOLS

  if (loading) return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '300px', color: '#334155', fontSize: '13px', fontFamily: "'Courier New', monospace" }}>
      Loading...
    </div>
  )

  return (
    <div style={{ display: 'grid', gridTemplateColumns: '244px 1fr', gap: '12px', alignItems: 'start' }}>
      {/* Left: candlestick strips */}
      <div style={{ background: '#08101e', border: '1px solid #0f1a2a', borderRadius: '6px', overflow: 'hidden' }}>
        {SYMBOLS.map(({ label }) => (
          <CandleStrip key={label} label={label} symData={overview?.data[label]} />
        ))}
      </div>

      {/* Right: banner (absolute, aligned with S&P 500 strip) + polymarket cards below */}
      <div style={{ position: 'relative' }}>
        <OverviewBanner overview={overview} live={live} />
        <div style={{ paddingTop: `${STRIP_H + 8}px` }}>
          {polyData ? (
            <div style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(4, 1fr)',
              gridTemplateRows: '160px 160px 160px',
              gap: '8px',
            }}>
              <div style={{ gridColumn: '1 / 3', gridRow: '1 / 3' }}>
                <FeaturedCard card={polyData.featured} />
              </div>
              {[...polyData.cards.slice(0, 4), ...(polyData.extra_cards ?? []).slice(0, 4)].map((c, i) => (
                <SmallCard key={i} card={c} />
              ))}
            </div>
          ) : (
            <div style={{ padding: '60px', textAlign: 'center', color: '#334155', fontSize: '12px' }}>
              Polymarket data unavailable
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════
// TAB: Table View — Yahoo Finance Screener + Kevin's BS Signal (10-day historical)
// ═══════════════════════════════════════════════════════════════

// ── Formatting helpers ────────────────────────────────────────
function fmtVolShort(v: number | null): string {
  if (v === null || isNaN(v)) return '—'
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`
  return String(Math.round(v))
}
function fmtMarketCap(v: number | null): string {
  if (v === null || isNaN(v)) return '—'
  if (v >= 1e12) return `${(v / 1e12).toFixed(2)}T`
  if (v >= 1e9)  return `${(v / 1e9).toFixed(2)}B`
  if (v >= 1e6)  return `${(v / 1e6).toFixed(2)}M`
  return String(Math.round(v))
}
function fmtWR(v: number | null): string {
  if (v === null) return '—'
  return `${Math.round(v * 100)}%`
}
function fmtNetRet(v: number | null): string {
  if (v === null) return '—'
  return (v >= 0 ? '+' : '') + (v * 100).toFixed(2) + '%'
}
function wrColor(v: number | null): string {
  if (v === null) return '#647a96'
  if (v >= 0.6) return '#22c55e'
  if (v >= 0.5) return '#84cc16'
  if (v >= 0.4) return '#f59e0b'
  return '#ef4444'
}
function netRetColor(v: number | null): string {
  if (v === null) return '#647a96'
  if (v > 0.001) return '#22c55e'
  if (v < -0.001) return '#ef4444'
  return '#94a3b8'
}

// ── Backtest types (mirrors /api/stock-backtest response) ─────
interface DayStat {
  date: string
  sig_count: number
  direction: 'bullish' | 'bearish' | 'neutral'
  avg_sentiment: number | null
}
interface SimResult {
  win_rate_5m:      number | null
  win_rate_day:     number | null
  hit_rate_5m:      number | null
  hit_rate_day:     number | null
  sharpe:           number | null
  mdd:              number | null
  calmar:           number | null
  exp_value:        number | null
  profit_factor:    number | null
  cum_ret:          number | null
  final_capital:    number | null
  total_signals:    number
  total_trades:     number
  total_commission: number | null
  asset_breadth:    string | null
  asset_breakdown:  Record<string, number>
  days:             DayStat[]
}
interface BacktestResponse {
  portfolio:   SimResult
  individual:  Record<string, SimResult>
  square_days: string[]
  keep_dates:  string[]
  params: { leverage: number; commission_bps: number; min_confidence: number; max_bet_pct: number; days: number; square_days: number; initial_capital: number }
}

// ── Day-square color helpers ──────────────────────────────────
function squareBg(d: DayStat): string {
  const s = d.avg_sentiment ?? 0
  const a = Math.abs(s)
  if (a < 0.05) return '#0f1a2a'
  if (s > 0) return a > 0.2 ? '#064e3b' : a > 0.1 ? '#065f46' : '#0d4a35'
  return a > 0.2 ? '#4c0519' : a > 0.1 ? '#7f1d1d' : '#5c1a1a'
}
function squareBorder(d: DayStat): string {
  const s = d.avg_sentiment ?? 0
  const a = Math.abs(s)
  if (a < 0.05) return '#1e293b'
  return s > 0 ? '#10b981' : '#ef4444'
}
function squareTextColor(d: DayStat): string {
  const s = d.avg_sentiment ?? 0
  const a = Math.abs(s)
  if (a < 0.05) return '#334155'
  return s > 0 ? '#6ee7b7' : '#fca5a5'
}

const BT_TICKERS = ['AAPL', 'MSFT', 'NVDA', 'GOOGL', 'META', 'AMZN', 'NFLX', 'TSLA']

function SignalSquares({ days }: { days: DayStat[] }) {
  return (
    <div style={{ display: 'flex', gap: '5px', alignItems: 'center' }}>
      {days.map((d, di) => (
        <div key={di} style={{ textAlign: 'center' }}
          title={`${d.date} · ${d.sig_count} signals · ${d.direction} · avg ${((d.avg_sentiment ?? 0) * 100).toFixed(1)}%`}>
          <div style={{
            width: '34px', height: '34px', borderRadius: '4px',
            background: squareBg(d), border: `1px solid ${squareBorder(d)}`,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            fontSize: '13px', fontWeight: 700, color: squareTextColor(d),
          }}>
            {d.sig_count > 0 ? d.sig_count : '·'}
          </div>
          <div style={{ fontSize: '10px', color: '#94a3b8', marginTop: '3px', fontFamily: "'Courier New', monospace" }}>{d.date.slice(5)}</div>
        </div>
      ))}
    </div>
  )
}

function SimMetricRow({ label, val5m, valDay, color5m, colorDay, fmt }: {
  label: string; val5m: number | null; valDay: number | null
  color5m: string; colorDay: string; fmt: (v: number | null) => string
}) {
  const rowS: React.CSSProperties = { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '5px' }
  return (
    <div style={rowS}>
      <span style={{ fontSize: '8px', color: '#647a96', minWidth: '70px' }}>{label}</span>
      <div style={{ display: 'flex', gap: '10px' }}>
        <span style={{ fontSize: '10px', fontWeight: 600, color: color5m, fontFamily: "'Courier New', monospace", minWidth: '36px', textAlign: 'right' }}>
          {fmt(val5m)}
        </span>
        <span style={{ fontSize: '10px', fontWeight: 600, color: colorDay, fontFamily: "'Courier New', monospace", minWidth: '36px', textAlign: 'right' }}>
          {fmt(valDay)}
        </span>
      </div>
    </div>
  )
}

function StockTable() {
  const [leverage,   setLeverage]   = useState(1.0)
  const [commission, setCommission] = useState(5.0)   // bps — Kevin's default
  const [minConf,    setMinConf]    = useState(0.8)
  const [maxBetPct,  setMaxBetPct]  = useState(0.5)
  const [mode, setMode] = useState<'portfolio' | 'individual'>('individual')

  const [btData,    setBtData]    = useState<BacktestResponse | null>(null)
  const [btLoading, setBtLoading] = useState(true)

  const runBacktest = () => {
    setBtLoading(true)
    fetch(
      `${BASE}/api/stock-backtest?leverage=${leverage}&commission=${commission}&min_confidence=${minConf}&max_bet_pct=${maxBetPct}&days=60&square_days=10`,
      { cache: 'no-store' }
    )
      .then(r => r.ok ? r.json() : null)
      .then(d => setBtData(d))
      .catch(console.error)
      .finally(() => setBtLoading(false))
  }

  useEffect(() => { runBacktest() }, []) // initial load only

  const thS: React.CSSProperties = {
    fontSize: '12px', letterSpacing: '1.2px', color: '#ffffff', textTransform: 'uppercase',
    padding: '8px 12px', textAlign: 'right', fontWeight: 600,
    whiteSpace: 'nowrap', borderBottom: '1px solid #0f1a2a',
  }
  const tdS: React.CSSProperties = { fontSize: '13px', padding: '10px 12px', textAlign: 'right', whiteSpace: 'nowrap', verticalAlign: 'middle' }
  const inputS: React.CSSProperties = {
    width: '50px', padding: '3px 5px', background: '#030609', border: '1px solid #1e3a5f',
    borderRadius: '3px', color: '#93c5fd', fontSize: '11px', fontFamily: "'Courier New', monospace",
  }
  const toggleBtn = (m: 'portfolio' | 'individual') => ({
    padding: '4px 12px', fontSize: '11px', fontWeight: 700, letterSpacing: '0.8px',
    fontFamily: "'Courier New', monospace", cursor: 'pointer', border: '1px solid #1e3a5f',
    borderRadius: '3px', background: mode === m ? '#0d2a4a' : '#030609',
    color: mode === m ? '#38bdf8' : '#94a3b8',
  } as React.CSSProperties)

  const fmtPct  = (v: number | null) => v == null ? '—' : `${(v * 100).toFixed(1)}%`
  const fmtDollar = (v: number | null, cap: number) =>
    v == null ? '—' : `$${(cap + (v ?? 0) * cap).toLocaleString('en-US', { maximumFractionDigits: 0 })}`

  const cap = btData?.params.initial_capital ?? 10000

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>

      {/* ── Strategy description ── */}
      <div style={{ background: '#06101e', border: '1px solid #0f2a40', borderRadius: '6px', padding: '16px 22px' }}>
        <div style={{ fontSize: '13px', fontWeight: 700, letterSpacing: '2px', color: '#38bdf8', textTransform: 'uppercase', marginBottom: '10px', fontFamily: "'Courier New', monospace" }}>
          How This Works
        </div>
        <div style={{ fontSize: '13px', color: '#e2e8f0', lineHeight: 1.8 }}>
          Polymarket is a real-money prediction market where traders bet on whether stocks will go up or down each day. When the crowd&apos;s bets diverge significantly from what the math says is fair (Black-Scholes pricing), that gap is our signal.{' '}
          <span style={{ color: '#ffffff', fontWeight: 600 }}>Unusually bullish crowd → we buy the stock. Unusually bearish → we short it.</span>{' '}
          We hold as long as the signal stays the same direction and only pay fees when it flips.
        </div>
        <div style={{ display: 'flex', gap: '28px', marginTop: '12px', flexWrap: 'wrap' }}>
          {[
            { label: 'Data source', val: 'Polymarket order flow + Yahoo Finance 5m bars' },
            { label: 'Execution', val: 'Signal at T → buy T+1 → exit T+2 (10 min)' },
            { label: 'Individual', val: 'Each stock runs its own $10k fund independently' },
            { label: 'Portfolio', val: 'All 8 stocks share one $10k pool, bets split across signals' },
          ].map(({ label, val }) => (
            <div key={label}>
              <div style={{ fontSize: '11px', color: '#94a3b8', letterSpacing: '1px', textTransform: 'uppercase', marginBottom: '3px' }}>{label}</div>
              <div style={{ fontSize: '12px', color: '#ffffff', fontFamily: "'Courier New', monospace" }}>{val}</div>
            </div>
          ))}
        </div>
      </div>

      {/* ── Param controls ── */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '7px 12px', background: '#08101e', border: '1px solid #0f1a2a', borderRadius: '6px', flexWrap: 'nowrap', overflowX: 'auto' }}>
        <span style={{ fontSize: '10px', letterSpacing: '1.5px', color: '#ffffff', textTransform: 'uppercase', fontWeight: 700, whiteSpace: 'nowrap' }}>Params</span>
        <label style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '11px', color: '#ffffff', whiteSpace: 'nowrap' }}>
          Leverage
          <input type="number" min={1} max={10} step={0.5} value={leverage} style={inputS}
            onChange={e => setLeverage(Math.max(1, Number(e.target.value)))} />×
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '11px', color: '#ffffff', whiteSpace: 'nowrap' }}>
          Commission
          <input type="number" min={0} max={50} step={0.5} value={commission} style={inputS}
            onChange={e => setCommission(Math.max(0, Number(e.target.value)))} />bps
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '11px', color: '#ffffff', whiteSpace: 'nowrap' }}>
          Min Signal
          <input type="number" min={0} max={1} step={0.01} value={minConf} style={inputS}
            onChange={e => setMinConf(Math.max(0, Number(e.target.value)))} />
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '11px', color: '#ffffff', whiteSpace: 'nowrap' }}>
          Max Bet
          <input type="number" min={0.01} max={1} step={0.05} value={maxBetPct} style={inputS}
            onChange={e => setMaxBetPct(Math.max(0.01, Number(e.target.value)))} />
        </label>
        <div style={{ display: 'flex', gap: '5px', marginLeft: 'auto', alignItems: 'center', whiteSpace: 'nowrap' }}>
          <button
            onClick={runBacktest}
            disabled={btLoading}
            style={{
              padding: '4px 14px', fontSize: '11px', fontWeight: 800, letterSpacing: '1px',
              fontFamily: "'Courier New', monospace", cursor: btLoading ? 'not-allowed' : 'pointer',
              border: '1px solid #38bdf8', borderRadius: '3px',
              background: btLoading ? '#0a1a2a' : '#0d2a4a',
              color: btLoading ? '#334155' : '#38bdf8',
            }}
          >
            {btLoading ? '⟳ Running...' : '▶ Run'}
          </button>
          <button style={toggleBtn('individual')} onClick={() => setMode('individual')}>Individual</button>
          <button style={toggleBtn('portfolio')} onClick={() => setMode('portfolio')}>Portfolio</button>
          <span style={{ fontSize: '10px', color: '#94a3b8', marginLeft: '8px', whiteSpace: 'nowrap' }}>
            {btData ? `$${cap.toLocaleString()} · 60d · after fees` : '—'}
          </span>
        </div>
      </div>

      {/* ── Individual mode ── */}
      {mode === 'individual' && (
        <div style={{ overflowX: 'auto', background: '#08101e', border: '1px solid #0f1a2a', borderRadius: '6px' }}>
          <table style={{ borderCollapse: 'collapse', width: '100%', fontFamily: "'Courier New', monospace" }}>
            <thead>
              <tr style={{ background: '#030609' }}>
                <th style={{ ...thS, textAlign: 'left' }}>Symbol</th>
                <th style={{ ...thS, textAlign: 'center' }} colSpan={2}>Win Rate</th>
                <th style={{ ...thS, textAlign: 'center' }} colSpan={2}>Hit Rate</th>
                <th style={thS}>Sharpe</th>
                <th style={thS}>Calmar</th>
                <th style={thS}>MDD</th>
                <th style={thS}>Profit Factor</th>
                <th style={thS}>Cum Ret</th>
                <th style={thS}>Final $</th>
                <th style={thS}>Signals</th>
                <th style={{ ...thS, textAlign: 'left', borderLeft: '1px solid #0f2a40', minWidth: '380px' }}>Recent 10 Days</th>
              </tr>
              <tr style={{ background: '#050b14' }}>
                <th style={{ ...thS, borderBottom: '2px solid #0f2a40' }} />
                <th style={{ ...thS, fontSize: '11px', color: '#94a3b8', borderBottom: '2px solid #0f2a40' }}>5m</th>
                <th style={{ ...thS, fontSize: '11px', color: '#94a3b8', borderBottom: '2px solid #0f2a40' }}>Day</th>
                <th style={{ ...thS, fontSize: '11px', color: '#94a3b8', borderBottom: '2px solid #0f2a40' }}>5m</th>
                <th style={{ ...thS, fontSize: '11px', color: '#94a3b8', borderBottom: '2px solid #0f2a40' }}>Day</th>
                {['','','','','','',''].map((_, i) => <th key={i} style={{ ...thS, borderBottom: '2px solid #0f2a40' }} />)}
              </tr>
            </thead>
            <tbody>
              {BT_TICKERS.map((ticker, i) => {
                const bt  = btData?.individual[ticker]
                const bg1 = i % 2 === 0 ? '#08101e' : '#030609'
                return (
                  <tr key={ticker} style={{ background: bg1, borderBottom: '1px solid #0a1628' }}>
                    <td style={{ ...tdS, textAlign: 'left' }}>
                      <span style={{ fontWeight: 700, color: '#93c5fd', letterSpacing: '1px', fontSize: '15px' }}>{ticker}</span>
                    </td>
                    <td style={{ ...tdS, fontWeight: 800, fontSize: '14px', color: wrColor(bt?.win_rate_5m ?? null) }}>
                      {fmtPct(bt?.win_rate_5m ?? null)}
                    </td>
                    <td style={{ ...tdS, fontWeight: 700, fontSize: '14px', color: wrColor(bt?.win_rate_day ?? null) }}>
                      {fmtPct(bt?.win_rate_day ?? null)}
                    </td>
                    <td style={{ ...tdS, fontSize: '14px', color: wrColor(bt?.hit_rate_5m ?? null) }}>
                      {fmtPct(bt?.hit_rate_5m ?? null)}
                    </td>
                    <td style={{ ...tdS, fontSize: '14px', color: wrColor(bt?.hit_rate_day ?? null) }}>
                      {fmtPct(bt?.hit_rate_day ?? null)}
                    </td>
                    <td style={{ ...tdS, fontSize: '14px', color: bt?.sharpe == null ? '#647a96' : bt.sharpe > 0 ? '#22c55e' : '#ef4444' }}>
                      {bt?.sharpe == null ? '—' : bt.sharpe.toFixed(2)}
                    </td>
                    <td style={{ ...tdS, fontSize: '14px', color: bt?.calmar == null ? '#647a96' : bt.calmar > 1 ? '#22c55e' : bt.calmar > 0 ? '#94a3b8' : '#ef4444' }}>
                      {bt?.calmar == null ? '—' : bt.calmar.toFixed(2)}
                    </td>
                    <td style={{ ...tdS, fontSize: '14px', color: '#f87171' }}>
                      {bt?.mdd == null ? '—' : `-${(bt.mdd * 100).toFixed(1)}%`}
                    </td>
                    <td style={{ ...tdS, fontSize: '14px', color: bt?.profit_factor == null ? '#647a96' : bt.profit_factor > 1 ? '#22c55e' : '#ef4444' }}>
                      {bt?.profit_factor == null ? '—' : bt.profit_factor.toFixed(2)}
                    </td>
                    <td style={{ ...tdS, fontSize: '14px', color: netRetColor(bt?.cum_ret ?? null) }}>
                      {fmtPct(bt?.cum_ret ?? null)}
                    </td>
                    <td style={{ ...tdS, fontSize: '14px', color: netRetColor(bt?.cum_ret ?? null) }}>
                      {bt ? fmtDollar(bt.cum_ret, cap) : '—'}
                    </td>
                    <td style={{ ...tdS, fontSize: '14px', color: '#94a3b8' }}>{bt?.total_signals ?? '—'}</td>
                    <td style={{ padding: '8px 12px', borderLeft: '1px solid #0f2a40', verticalAlign: 'middle' }}>
                      {bt ? <SignalSquares days={bt.days} /> : null}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* ── Portfolio mode ── */}
      {mode === 'portfolio' && btData && (() => {
        const p = btData.portfolio
        const metricCard = (label: string, val: string, color: string, sub?: string) => (
          <div style={{ background: '#030609', border: '1px solid #0f2a40', borderRadius: '6px', padding: '8px 10px', minWidth: '0', flex: '1' }}>
            <div style={{ fontSize: '9px', color: '#ffffff', letterSpacing: '0.8px', textTransform: 'uppercase', marginBottom: '4px', fontWeight: 600 }}>{label}</div>
            <div style={{ fontSize: '18px', fontWeight: 800, color, fontFamily: "'Courier New', monospace", lineHeight: 1.1 }}>{val}</div>
            {sub && <div style={{ fontSize: '10px', color: '#94a3b8', marginTop: '3px' }}>{sub}</div>}
          </div>
        )
        return (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {/* Top metric cards */}
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'nowrap', overflowX: 'auto' }}>
              {metricCard('Win Rate (5m)',  fmtPct(p.win_rate_5m),  wrColor(p.win_rate_5m),  `${p.total_signals} signals`)}
              {metricCard('Win Rate (Day)', fmtPct(p.win_rate_day), wrColor(p.win_rate_day),  '% profitable days')}
              {metricCard('Hit Rate (5m)',  fmtPct(p.hit_rate_5m),  wrColor(p.hit_rate_5m),  'direction correct')}
              {metricCard('Hit Rate (Day)', fmtPct(p.hit_rate_day), wrColor(p.hit_rate_day),  'day direction')}
              {metricCard('Sharpe',  p.sharpe == null ? '—' : p.sharpe.toFixed(2), (p.sharpe ?? 0) > 0 ? '#22c55e' : '#ef4444', 'daily · √252')}
              {metricCard('Calmar',  p.calmar == null ? '—' : p.calmar.toFixed(2), (p.calmar ?? 0) > 1 ? '#22c55e' : (p.calmar ?? 0) > 0 ? '#94a3b8' : '#ef4444', 'ret / MDD')}
              {metricCard('MDD',     p.mdd == null ? '—' : `-${(p.mdd * 100).toFixed(1)}%`, '#f87171', 'max drawdown')}
              {metricCard('Cum Ret', fmtPct(p.cum_ret), netRetColor(p.cum_ret), fmtDollar(p.cum_ret, cap))}
              {metricCard('Profit Factor', p.profit_factor == null ? '—' : p.profit_factor.toFixed(2), (p.profit_factor ?? 0) > 1 ? '#22c55e' : '#ef4444', '>1 = profitable')}
            </div>

            {/* Asset breakdown */}
            <div style={{ background: '#08101e', border: '1px solid #0f1a2a', borderRadius: '6px', padding: '14px 18px' }}>
              <div style={{ fontSize: '12px', color: '#ffffff', letterSpacing: '1px', textTransform: 'uppercase', marginBottom: '12px', fontWeight: 600 }}>
                Asset Breakdown · {p.asset_breadth} profitable · commission ${p.total_commission?.toFixed(0) ?? '—'}
              </div>
              <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                {Object.entries(p.asset_breakdown).map(([tk, pnl]) => (
                  <div key={tk} style={{ display: 'flex', alignItems: 'center', gap: '8px', background: '#030609', border: '1px solid #0f2a40', borderRadius: '4px', padding: '8px 14px' }}>
                    <span style={{ fontSize: '13px', fontWeight: 700, color: '#93c5fd' }}>{tk}</span>
                    <span style={{ fontSize: '14px', fontWeight: 600, color: pnl >= 0 ? '#22c55e' : '#ef4444', fontFamily: "'Courier New', monospace" }}>
                      {pnl >= 0 ? '+' : ''}${pnl.toFixed(0)}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            {/* 10-day squares per ticker */}
            <div style={{ background: '#08101e', border: '1px solid #0f1a2a', borderRadius: '6px', padding: '14px 18px' }}>
              <div style={{ fontSize: '12px', color: '#ffffff', letterSpacing: '1px', textTransform: 'uppercase', marginBottom: '12px', fontWeight: 600 }}>Recent 10 Days · Signal Activity</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                {BT_TICKERS.map(tk => {
                  const ind = btData.individual[tk]
                  return (
                    <div key={tk} style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                      <span style={{ fontSize: '13px', fontWeight: 700, color: '#93c5fd', minWidth: '52px' }}>{tk}</span>
                      {ind ? <SignalSquares days={ind.days} /> : null}
                    </div>
                  )
                })}
              </div>
            </div>
          </div>
        )
      })()}
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════
// TAB 2: Heatmap View — Live Black-Scholes Signal
// ═══════════════════════════════════════════════════════════════
const HEATMAP_TICKERS = ['AAPL', 'MSFT', 'NVDA', 'GOOGL', 'META', 'AMZN', 'NFLX', 'TSLA']

interface BSWindow {
  time: string
  close: number | null
  sigma: number | null
  bs_prob: number
  poly_prob: number | null
  true_sentiment: number
  signal: 'bullish' | 'bearish' | 'neutral'
}
interface BSHeatmapData {
  tickers: string[]
  data: Record<string, BSWindow[]>
  fetched_at: string
}

function sentimentColor(s: number): string {
  const abs = Math.abs(s)
  if (abs < 0.05) return '#374151'
  if (s > 0) {
    if (abs > 0.3) return '#10b981'
    if (abs > 0.15) return '#34d399'
    return '#6ee7b7'
  } else {
    if (abs > 0.3) return '#ef4444'
    if (abs > 0.15) return '#f87171'
    return '#fca5a5'
  }
}

function HeatmapTab() {
  const router = useRouter()
  const [bsData, setBsData] = useState<BSHeatmapData | null>(null)
  const [loading, setLoading] = useState(true)
  const [lastFetch, setLastFetch] = useState<string>('')

  const load = () => {
    setLoading(true)
    fetch(`${BASE}/api/bs-heatmap`, { cache: 'no-store' })
      .then(r => r.ok ? r.json() : null)
      .then(d => { if (d) { setBsData(d); setLastFetch(new Date().toLocaleTimeString()) } })
      .catch(console.error)
      .finally(() => setLoading(false))
  }

  useEffect(() => {
    load()
    const iv = setInterval(load, 2 * 60 * 1000) // refresh every 2 min to catch new 15-min candle closes
    return () => clearInterval(iv)
  }, [])

  const allTimes = bsData
    ? [...new Set(Object.values(bsData.data).flatMap(ws => ws.map(w => w.time)))].sort()
    : []

  const bullishCount = bsData
    ? Object.values(bsData.data).flatMap(ws => ws).filter(w => w.signal === 'bullish').length
    : 0
  const bearishCount = bsData
    ? Object.values(bsData.data).flatMap(ws => ws).filter(w => w.signal === 'bearish').length
    : 0
  const totalCount = bsData
    ? Object.values(bsData.data).flatMap(ws => ws).filter(w => w.signal !== 'neutral').length
    : 0

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {/* header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div style={{ display: 'flex', gap: '16px' }}>
          {[
            { color: '#10b981', label: 'Strong Bullish', desc: '|sentiment| > 0.3' },
            { color: '#6ee7b7', label: 'Mild Bullish',   desc: '0.05~0.3' },
            { color: '#374151', label: 'Neutral',         desc: '|sentiment| < 0.05' },
            { color: '#fca5a5', label: 'Mild Bearish',   desc: '-0.05~-0.3' },
            { color: '#ef4444', label: 'Strong Bearish', desc: '|sentiment| > 0.3' },
          ].map(q => (
            <div key={q.label} style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
              <div style={{ width: '10px', height: '10px', borderRadius: '2px', background: q.color }} />
              <span style={{ fontSize: '9px', color: '#647a96' }}>{q.label} <span style={{ color: '#334155' }}>{q.desc}</span></span>
            </div>
          ))}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          {lastFetch && <span style={{ fontSize: '9px', color: '#334155' }}>updated {lastFetch}</span>}
          <button onClick={load} style={{ padding: '4px 10px', fontSize: '10px', cursor: 'pointer', border: '1px solid #0f1a2a', borderRadius: '4px', background: '#030609', color: '#647a96', fontFamily: "'Courier New', monospace" }}>↺ refresh</button>
        </div>
      </div>

      {/* heatmap grid */}
      <div style={{ background: '#08101e', border: '1px solid #0f1a2a', borderRadius: '6px', padding: '16px', overflowX: 'auto' }}>
        {loading ? (
          <div style={{ textAlign: 'center', color: '#334155', padding: '60px', fontSize: '12px' }}>Calculating Black-Scholes signals...</div>
        ) : !bsData ? (
          <div style={{ textAlign: 'center', color: '#334155', padding: '60px', fontSize: '12px' }}>No data available</div>
        ) : (
          <table style={{ borderCollapse: 'collapse', width: '100%' }}>
            <thead>
              <tr>
                <th style={{ width: '64px', textAlign: 'left', fontSize: '11px', color: '#647a96', padding: '0 8px 8px', fontWeight: 400 }}>ASSET</th>
                {allTimes.map(t => (
                  <th key={t} style={{ fontSize: '9px', color: '#334155', fontWeight: 400, padding: '0 2px 8px', textAlign: 'center', minWidth: '30px' }}>{t}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {HEATMAP_TICKERS.map(ticker => {
                const windows = bsData.data[ticker] ?? []
                const windowMap = Object.fromEntries(windows.map(w => [w.time, w]))
                return (
                  <tr key={ticker}>
                    <td onClick={() => router.push(`/asset/${ticker}`)} style={{ fontSize: '12px', fontWeight: 700, padding: '3px 8px 3px 0', cursor: 'pointer', color: '#3b82f6' }}>{ticker}</td>
                    {allTimes.map(t => {
                      const w = windowMap[t]
                      const color = w ? sentimentColor(w.true_sentiment) : '#0f1a2a'
                      const tip = w
                        ? `sentiment: ${w.true_sentiment > 0 ? '+' : ''}${(w.true_sentiment * 100).toFixed(1)}%  |  poly: ${(w.poly_prob! * 100).toFixed(1)}%  |  BS: ${(w.bs_prob * 100).toFixed(1)}%  |  σ: ${w.sigma !== null ? (w.sigma * 100).toFixed(1) + '%' : '—'}`
                        : 'No data'
                      return (
                        <td key={t} style={{ textAlign: 'center' }} title={tip}>
                          <div style={{ width: '26px', height: '26px', borderRadius: '3px', background: color, opacity: w ? 0.85 : 0.15, margin: '2px auto' }} />
                        </td>
                      )
                    })}
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* summary stats */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '10px' }}>
        {[
          { label: 'Bullish Signals', value: String(bullishCount), sub: 'true_sentiment > 0.05' },
          { label: 'Bearish Signals', value: String(bearishCount), sub: 'true_sentiment < -0.05' },
          { label: 'Active Windows', value: String(totalCount), sub: `across ${HEATMAP_TICKERS.length} assets` },
        ].map(stat => (
          <div key={stat.label} style={{ background: '#08101e', border: '1px solid #0f1a2a', borderRadius: '6px', padding: '14px 16px' }}>
            <div style={{ fontSize: '10px', color: '#334155', letterSpacing: '1px', textTransform: 'uppercase' }}>{stat.label}</div>
            <div style={{ fontSize: '26px', fontWeight: 800, color: '#f1f5f9', fontFamily: "'Courier New', monospace" }}>{stat.value}</div>
            <div style={{ fontSize: '10px', color: '#647a96', marginTop: '3px' }}>{stat.sub}</div>
          </div>
        ))}
      </div>
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════
// Legacy Signal Alignment Heatmap (CSV-based, kept for reference)
// ═══════════════════════════════════════════════════════════════
const QUADRANT_COLOR: Record<string, string> = { green: '#10b981', red: '#ef4444', yellow: '#f59e0b', gray: '#374151' }

function SignalAlignmentTab() {
  const router = useRouter()
  const [days, setDays] = useState(30)
  const [data, setData] = useState<HeatmapEntry[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    setLoading(true)
    fetchHeatmap(days)
      .then(res => setData(res.data))
      .catch(console.error)
      .finally(() => setLoading(false))
  }, [days])

  const allDates = [...new Set(data.map(d => d.date))].sort()
  const lookup = new Map<string, HeatmapEntry>(data.map(d => [`${d.ticker}|${d.date}`, d]))
  const fmt = (iso: string) => { const [, m, day] = iso.split('-'); return `${m}/${day}` }
  const nonGray = data.filter(d => d.quadrant !== 'gray')
  const aligned = nonGray.filter(d => d.quadrant === 'green' || d.quadrant === 'red')
  const alignRate = nonGray.length > 0 ? Math.round(aligned.length / nonGray.length * 100) : 0

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div style={{ display: 'flex', gap: '16px' }}>
          {[{ label: '🟢 Aligned Bullish', desc: 'Prob↑ & Price↑' }, { label: '🔴 Aligned Bearish', desc: 'Prob↓ & Price↓' }, { label: '🟡 Divergent', desc: 'Disagreement' }, { label: '⬛ No Signal', desc: 'Low volume' }].map(q => (
            <span key={q.label} style={{ fontSize: '10px', color: '#647a96' }}>{q.label} <span style={{ color: '#334155' }}>{q.desc}</span></span>
          ))}
        </div>
        <div style={{ display: 'flex', gap: '4px' }}>
          {[7, 30, 60].map(d => (
            <button key={d} onClick={() => setDays(d)} style={{ padding: '5px 12px', fontSize: '11px', cursor: 'pointer', border: '1px solid #0f1a2a', borderRadius: '4px', background: days === d ? '#1e40af' : '#030609', color: days === d ? '#93c5fd' : '#334155', fontFamily: "'Courier New', monospace" }}>
              {d}D
            </button>
          ))}
        </div>
      </div>
      <div style={{ background: '#08101e', border: '1px solid #0f1a2a', borderRadius: '6px', padding: '16px', overflowX: 'auto' }}>
        {loading ? (
          <div style={{ textAlign: 'center', color: '#334155', padding: '60px', fontSize: '12px' }}>Loading...</div>
        ) : (
          <table style={{ borderCollapse: 'collapse', width: '100%' }}>
            <thead>
              <tr>
                <th style={{ width: '64px', textAlign: 'left', fontSize: '11px', color: '#647a96', padding: '0 8px 8px', fontWeight: 400 }}>ASSET</th>
                {allDates.map(d => <th key={d} style={{ fontSize: '9px', color: '#334155', fontWeight: 400, padding: '0 2px 8px', textAlign: 'center', minWidth: '26px' }}>{fmt(d)}</th>)}
              </tr>
            </thead>
            <tbody>
              {HEATMAP_TICKERS.map(ticker => (
                <tr key={ticker}>
                  <td onClick={() => router.push(`/asset/${ticker}`)} style={{ fontSize: '12px', fontWeight: 700, padding: '3px 8px 3px 0', cursor: 'pointer', color: '#3b82f6' }}>{ticker}</td>
                  {allDates.map(date => {
                    const entry = lookup.get(`${ticker}|${date}`)
                    return (
                      <td key={date} style={{ textAlign: 'center' }} title={entry ? `${entry.quadrant} — prob ${(entry.prob_change * 100).toFixed(1)}% / price ${(entry.price_move * 100).toFixed(2)}%` : 'No data'}>
                        <div style={{ width: '22px', height: '22px', borderRadius: '3px', background: entry ? QUADRANT_COLOR[entry.quadrant] : '#0f1a2a', opacity: entry ? 0.75 : 0.2, margin: '2px auto' }} />
                      </td>
                    )
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '10px' }}>
        {[
          { label: 'Overall Alignment', value: `${alignRate}%`, sub: `${aligned.length} of ${nonGray.length} directional` },
          { label: 'Total Observations', value: String(data.length), sub: `across ${HEATMAP_TICKERS.length} assets` },
          { label: 'Period', value: `${days}D`, sub: 'selected range' },
        ].map(stat => (
          <div key={stat.label} style={{ background: '#08101e', border: '1px solid #0f1a2a', borderRadius: '6px', padding: '14px 16px' }}>
            <div style={{ fontSize: '10px', color: '#334155', letterSpacing: '1px', textTransform: 'uppercase' }}>{stat.label}</div>
            <div style={{ fontSize: '26px', fontWeight: 800, color: '#f1f5f9', fontFamily: "'Courier New', monospace" }}>{stat.value}</div>
            <div style={{ fontSize: '10px', color: '#647a96', marginTop: '3px' }}>{stat.sub}</div>
          </div>
        ))}
      </div>
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════
// TAB 3: Table View (live treemap)
// ═══════════════════════════════════════════════════════════════
function signalBorderColor(sig: SignalToday | undefined): string {
  if (!sig) return 'rgba(255,255,255,0.04)'
  const score = sig.signal_quality_score ?? 0
  const isUp = sig.signal_direction === 'up'
  if (score >= 8) return isUp ? 'rgba(34,197,94,0.9)' : 'rgba(239,68,68,0.9)'
  if (score >= 5) return isUp ? 'rgba(34,197,94,0.45)' : 'rgba(239,68,68,0.45)'
  return isUp ? 'rgba(34,197,94,0.2)' : 'rgba(239,68,68,0.2)'
}
function signalGlowStyle(sig: SignalToday | undefined): string {
  if (!sig) return 'none'
  const score = sig.signal_quality_score ?? 0
  if (score < 8) return 'none'
  const isUp = sig.signal_direction === 'up'
  return isUp ? '0 0 10px rgba(34,197,94,0.5), inset 0 0 12px rgba(34,197,94,0.08)' : '0 0 10px rgba(239,68,68,0.5), inset 0 0 12px rgba(239,68,68,0.08)'
}
function SignalBadge({ sig, tileHeight }: { sig: SignalToday; tileHeight: number }) {
  if (tileHeight < 60) return null
  const score = sig.signal_quality_score ?? 0
  const isUp = sig.signal_direction === 'up'
  const color = isUp ? '#22c55e' : '#ef4444'
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: '2px', background: color + '18', border: `1px solid ${color}44`, borderRadius: '3px', padding: '1px 5px', animation: score >= 8 ? 'sigPulse 2s ease-in-out infinite' : 'none' }}>
      <span style={{ fontSize: '9px', color, fontWeight: 'bold' }}>{isUp ? '▲' : '▼'}</span>
      <span style={{ fontSize: '8px', color, letterSpacing: '0.5px' }}>{score.toFixed(1)}</span>
    </div>
  )
}

type TileLayout = { x: number; y: number; w: number; h: number; record: LiveRecord }

function binarySquarify(
  nodes: { value: number; record: LiveRecord }[],
  x: number, y: number, w: number, h: number,
  result: TileLayout[]
) {
  if (!nodes.length) return
  if (nodes.length === 1) { result.push({ x, y, w, h, record: nodes[0].record }); return }
  const total = nodes.reduce((s, n) => s + n.value, 0)
  let bestIdx = 1, bestScore = Infinity, cum = 0
  for (let i = 0; i < nodes.length - 1; i++) {
    cum += nodes[i].value
    const f = cum / total
    let score: number
    if (w >= h) {
      const w1 = w * f, w2 = w * (1 - f)
      score = Math.max(w1 > 0 ? Math.max(w1 / h, h / w1) : 99, w2 > 0 ? Math.max(w2 / h, h / w2) : 99)
    } else {
      const h1 = h * f, h2 = h * (1 - f)
      score = Math.max(h1 > 0 ? Math.max(w / h1, h1 / w) : 99, h2 > 0 ? Math.max(w / h2, h2 / w) : 99)
    }
    if (score < bestScore) { bestScore = score; bestIdx = i + 1 }
  }
  const left = nodes.slice(0, bestIdx), right = nodes.slice(bestIdx)
  const lf = left.reduce((s, n) => s + n.value, 0) / total
  if (w >= h) {
    const lw = w * lf
    binarySquarify(left, x, y, lw, h, result)
    binarySquarify(right, x + lw, y, w - lw, h, result)
  } else {
    const lh = h * lf
    binarySquarify(left, x, y, w, lh, result)
    binarySquarify(right, x, y + lh, w, h - lh, result)
  }
}

function EquityTile({ record, signal, width = 100, height = 100, x, y, detailMode = false }: { record: LiveRecord; signal?: SignalToday; width?: number; height?: number; x?: number; y?: number; detailMode?: boolean }) {
  const [hover, setHover] = useState(false)
  const [mouse, setMouse] = useState({ x: 0, y: 0 })
  const isPos = x !== undefined && y !== undefined
  const stockOverlay = record.ret_pct !== null && record.ret_pct > 0.1 ? 'linear-gradient(135deg, rgba(34,197,94,0.32) 50%, transparent 50%)' : record.ret_pct !== null && record.ret_pct < -0.1 ? 'linear-gradient(135deg, rgba(239,68,68,0.34) 50%, transparent 50%)' : 'linear-gradient(135deg, rgba(100,116,139,0.14) 50%, transparent 50%)'
  const polyOverlay = record.poly_up_probability !== null && record.poly_up_probability > 0.55 ? 'linear-gradient(135deg, transparent 50%, rgba(34,197,94,0.28) 50%)' : record.poly_up_probability !== null && record.poly_up_probability < 0.45 ? 'linear-gradient(135deg, transparent 50%, rgba(239,68,68,0.3) 50%)' : 'linear-gradient(135deg, transparent 50%, rgba(100,116,139,0.12) 50%)'
  return (
    <div
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseMove={e => setMouse({ x: e.clientX, y: e.clientY })}
      style={{ position: isPos ? 'absolute' : 'relative', left: x, top: y, width, height, borderRadius: '3px', border: `1px solid ${hover ? 'rgba(255,255,255,0.12)' : signalBorderColor(signal)}`, boxShadow: hover ? 'none' : signalGlowStyle(signal), overflow: 'hidden', cursor: 'pointer', boxSizing: 'border-box', transition: 'border-color 0.3s, box-shadow 0.3s' }}>
      <style>{`@keyframes sigPulse{0%,100%{opacity:1}50%{opacity:0.45}}`}</style>
      <div style={{ position: 'absolute', inset: 0, background: '#060c1a' }} />
      <div style={{ position: 'absolute', inset: 0, background: stockOverlay }} />
      <div style={{ position: 'absolute', inset: 0, background: polyOverlay }} />
      <div style={{ position: 'absolute', left: '50%', top: '-16%', width: '1px', height: '132%', background: hover ? 'rgba(226,232,240,0.34)' : 'rgba(226,232,240,0.2)', transform: 'rotate(45deg)', transformOrigin: 'center', zIndex: 1 }} />
      {height >= 45 && record.last_close !== null && <div style={{ position: 'absolute', inset: 0, zIndex: 2, display: 'flex', alignItems: 'center', justifyContent: 'center', pointerEvents: 'none' }}>
        <span style={{ fontSize: height >= 80 ? '13px' : '11px', color: retColor(record.ret_pct), fontWeight: 700, fontFamily: "'Courier New', monospace", letterSpacing: '0.5px' }}>${fmtPrice(record.last_close)}</span>
      </div>}
      <div style={{ position: 'absolute', inset: 0, zIndex: 3, padding: height < 45 ? '4px 6px' : '10px 10px 8px', display: 'flex', flexDirection: 'column', justifyContent: height < 45 ? 'center' : 'space-between', pointerEvents: 'none' }}>
        {height >= 45 ? (
          <>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '4px' }}>
                <div style={{ fontSize: height >= 80 ? '17px' : '13px', fontWeight: 600, letterSpacing: '1px', color: '#f1f5f9' }}>{record.ticker}</div>
                {signal && <SignalBadge sig={signal} tileHeight={height} />}
              </div>
              <div style={{ fontSize: height >= 80 ? '14px' : '11px', fontWeight: 600, color: retColor(record.ret_pct) }}>{fmtRet(record.ret_pct)}</div>
            </div>
            <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                {(record.vol_ratio !== null && record.vol_ratio > 1.5) && height > 70 && <div style={{ background: '#0a1e10', color: '#4ade80', border: '1px solid #14532d', fontSize: '9px', padding: '2px 4px', borderRadius: '2px' }}>{`VOL ${record.vol_ratio.toFixed(1)}×`}</div>}
                {signal && signal.overnight_prob_change !== null && height > 90 && <div style={{ fontSize: '8px', color: 'rgba(255,255,255,0.3)', letterSpacing: '0.3px' }}>{(signal.overnight_prob_change >= 0 ? '+' : '') + (signal.overnight_prob_change * 100).toFixed(1)}pp overnight</div>}
              </div>
              <div style={{ textAlign: 'right' }}>
                <div style={{ fontSize: height >= 80 ? '13px' : '10px', fontWeight: 600, color: polyColor(record.poly_up_probability) }}>{fmtProb(record.poly_up_probability)}</div>
                {height >= 80 && <div style={{ fontSize: '9px', letterSpacing: '1px', color: 'rgba(255,255,255,0.4)', textTransform: 'uppercase', marginTop: '1px' }}>Poly up</div>}
              </div>
            </div>
          </>
        ) : (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', width: '100%', flexWrap: 'nowrap' }}>
            <span style={{ fontSize: '12px', fontWeight: 700, color: '#f1f5f9', flexShrink: 0 }}>{record.ticker}</span>
            <span style={{ fontSize: '11px', fontWeight: 600, color: retColor(record.ret_pct), flexShrink: 0 }}>{fmtRet(record.ret_pct)}</span>
            {width > 100 && <span style={{ fontSize: '11px', fontWeight: 600, color: polyColor(record.poly_up_probability), flexShrink: 0, marginLeft: 'auto' }}>{fmtProb(record.poly_up_probability)}</span>}
            {signal && width > 130 && <span style={{ fontSize: '10px', color: signal.signal_direction === 'up' ? '#22c55e' : '#ef4444', flexShrink: 0 }}>{signal.signal_direction === 'up' ? '▲' : '▼'}{signal.signal_quality_score}</span>}
          </div>
        )}
      </div>
      {hover && detailMode && <TileTooltip record={record} signal={signal} x={mouse.x} y={mouse.y} />}
    </div>
  )
}

function TileTooltip({ record, signal, x, y }: { record: LiveRecord; signal?: SignalToday; x: number; y: number }) {
  const left = x + 14
  const top = y - 8
  return (
    <div style={{ position: 'fixed', left, top, zIndex: 9999, background: '#04080e', border: '1px solid #1e3a5f', borderRadius: '6px', padding: '10px 14px', pointerEvents: 'none', minWidth: '190px', boxShadow: '0 6px 24px rgba(0,0,0,0.7)', fontFamily: "'Courier New', monospace" }}>
      <div style={{ fontSize: '13px', fontWeight: 700, color: '#f1f5f9', marginBottom: '6px', letterSpacing: '0.5px' }}>{record.label || record.ticker}</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: '16px' }}>
          <span style={{ fontSize: '11px', color: '#8a9ab5' }}>Price</span>
          <span style={{ fontSize: '11px', color: '#f1f5f9' }}>${fmtPrice(record.last_close)}</span>
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: '16px' }}>
          <span style={{ fontSize: '11px', color: '#8a9ab5' }}>Return</span>
          <span style={{ fontSize: '11px', color: retColor(record.ret_pct), fontWeight: 600 }}>{fmtRet(record.ret_pct)}</span>
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: '16px' }}>
          <span style={{ fontSize: '11px', color: '#8a9ab5' }}>Poly up</span>
          <span style={{ fontSize: '11px', color: polyColor(record.poly_up_probability), fontWeight: 600 }}>{fmtProb(record.poly_up_probability)}</span>
        </div>
        {record.vol_ratio !== null && <div style={{ display: 'flex', justifyContent: 'space-between', gap: '16px' }}>
          <span style={{ fontSize: '11px', color: '#8a9ab5' }}>Vol ratio</span>
          <span style={{ fontSize: '11px', color: record.vol_ratio > 1.5 ? '#4ade80' : '#94a3b8' }}>{record.vol_ratio.toFixed(2)}×</span>
        </div>}
        {signal && signal.true_sentiment !== null && <>
          <div style={{ borderTop: '1px solid #1e293b', marginTop: '4px', paddingTop: '4px' }} />
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: '16px' }}>
            <span style={{ fontSize: '11px', color: '#8a9ab5' }}>True Sentiment</span>
            <span style={{ fontSize: '11px', color: (signal.true_sentiment ?? 0) >= 0 ? '#22c55e' : '#ef4444', fontWeight: 600 }}>{((signal.true_sentiment ?? 0) >= 0 ? '+' : '') + (signal.true_sentiment ?? 0).toFixed(3)}</span>
          </div>
          {signal.bs_neutral_prob != null && <div style={{ display: 'flex', justifyContent: 'space-between', gap: '16px' }}>
            <span style={{ fontSize: '11px', color: '#8a9ab5' }}>BS prob</span>
            <span style={{ fontSize: '11px', color: '#94a3b8' }}>{fmtProb(signal.bs_neutral_prob)}</span>
          </div>}
          {signal.stock_vol_ann != null && <div style={{ display: 'flex', justifyContent: 'space-between', gap: '16px' }}>
            <span style={{ fontSize: '11px', color: '#8a9ab5' }}>σ (ann)</span>
            <span style={{ fontSize: '11px', color: '#94a3b8' }}>{(signal.stock_vol_ann * 100).toFixed(1)}%</span>
          </div>}
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: '16px' }}>
            <span style={{ fontSize: '11px', color: '#8a9ab5' }}>Signal</span>
            <span style={{ fontSize: '11px', color: signal.signal_direction === 'up' ? '#22c55e' : '#ef4444' }}>{signal.signal_direction === 'up' ? '▲' : '▼'} score {signal.signal_quality_score}</span>
          </div>
        </>}
      </div>
    </div>
  )
}

function RightTile({ record, detailMode = false }: { record: LiveRecord; detailMode?: boolean }) {
  const [hover, setHover] = useState(false)
  const [mouse, setMouse] = useState({ x: 0, y: 0 })
  const stockOverlay = record.ret_pct !== null && record.ret_pct > 0.1 ? 'linear-gradient(135deg, rgba(34,197,94,0.28) 50%, transparent 50%)' : record.ret_pct !== null && record.ret_pct < -0.1 ? 'linear-gradient(135deg, rgba(239,68,68,0.3) 50%, transparent 50%)' : 'linear-gradient(135deg, rgba(100,116,139,0.12) 50%, transparent 50%)'
  const polyOverlay = record.poly_up_probability !== null && record.poly_up_probability > 0.55 ? 'linear-gradient(135deg, transparent 50%, rgba(34,197,94,0.24) 50%)' : record.poly_up_probability !== null && record.poly_up_probability < 0.45 ? 'linear-gradient(135deg, transparent 50%, rgba(239,68,68,0.28) 50%)' : 'linear-gradient(135deg, transparent 50%, rgba(100,116,139,0.1) 50%)'
  const dateStr = record.poly_target_date ? (() => { const d = new Date(record.poly_target_date); return isNaN(d.getTime()) ? '' : `${d.toLocaleString('en-US', { month: 'short' })} ${d.getDate()}` })() : ''
  return (
    <div
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseMove={e => setMouse({ x: e.clientX, y: e.clientY })}
      style={{ minHeight: '72px', borderRadius: '3px', border: `1px solid ${hover ? 'rgba(255,255,255,0.12)' : 'rgba(255,255,255,0.04)'}`, overflow: 'hidden', cursor: 'pointer', position: 'relative', boxSizing: 'border-box' }}>
      <div style={{ position: 'absolute', inset: 0, background: '#060c1a' }} />
      <div style={{ position: 'absolute', inset: 0, background: stockOverlay }} />
      <div style={{ position: 'absolute', inset: 0, background: polyOverlay }} />
      <div style={{ position: 'absolute', left: '50%', top: '-22%', width: '1px', height: '144%', background: hover ? 'rgba(226,232,240,0.34)' : 'rgba(226,232,240,0.2)', transform: 'rotate(45deg)', transformOrigin: 'center', zIndex: 1 }} />
      {record.last_close !== null && <div style={{ position: 'absolute', inset: 0, zIndex: 2, display: 'flex', alignItems: 'center', justifyContent: 'center', pointerEvents: 'none' }}>
        <span style={{ fontSize: '12px', color: retColor(record.ret_pct), fontWeight: 700, fontFamily: "'Courier New', monospace", letterSpacing: '0.5px' }}>${fmtPrice(record.last_close)}</span>
      </div>}
      <div style={{ position: 'absolute', inset: 0, zIndex: 3, padding: '7px 8px', display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            <span style={{ fontSize: '9px', fontWeight: 500, color: '#cbd5e1', letterSpacing: '0.5px' }}>{record.label || record.ticker}</span>
            <span style={{ fontSize: '7px', color: 'rgba(255,255,255,0.25)' }}>{dateStr}</span>
          </div>
          <div style={{ fontSize: '11px', fontWeight: 600, color: retColor(record.ret_pct), marginTop: '2px' }}>{fmtRet(record.ret_pct)}</div>
        </div>
        <span style={{ fontSize: '8px', fontWeight: 500, color: polyColor(record.poly_up_probability), letterSpacing: '0.5px', textAlign: 'right' }}>Poly up {fmtProb(record.poly_up_probability)}</span>
      </div>
      {hover && detailMode && <TileTooltip record={record} x={mouse.x} y={mouse.y} />}
    </div>
  )
}

function getTimingText(targetDateStr: string | null): string {
  if (!targetDateStr) return ''
  // date-only strings (YYYY-MM-DD) → treat as end of that day local time
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(targetDateStr)
    ? `${targetDateStr}T23:59:59`
    : targetDateStr
  const t = new Date(normalized).getTime()
  if (isNaN(t)) return ''
  const diff = t - Date.now()
  if (diff <= 0) return ''
  const totalMins = Math.floor(diff / 60000)
  const d = Math.floor(totalMins / 1440), h = Math.floor((totalMins % 1440) / 60), m = totalMins % 60
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  return `${m}min`
}

function HowToReadPanel() {
  const [open, setOpen] = useState(true)
  return (
    <div style={{ marginTop: '10px', borderTop: '1px solid #1e293b', paddingTop: '10px' }}>
      <button onClick={() => setOpen(o => !o)} style={{ background: 'none', border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '6px', padding: 0, width: '100%' }}>
        <span style={{ fontSize: '10px', letterSpacing: '1.5px', color: '#e2e8f0', textTransform: 'uppercase', fontWeight: 700 }}>How to Read</span>
        <span style={{ fontSize: '10px', color: '#8a9ab5', marginLeft: 'auto' }}>{open ? '▲' : '▼'}</span>
      </button>
      {open && (
        <div style={{ marginTop: '10px', display: 'flex', flexDirection: 'column', gap: '8px' }}>

          <div style={{ fontSize: '13px', color: '#ffffff', lineHeight: '2', fontWeight: 600 }}>
            <span style={{ color: '#22c55e', fontWeight: 800 }}>▲ top-left</span> = price vs yesterday (Yahoo Finance)<br />
            <span style={{ color: '#3b82f6', fontWeight: 800 }}>▼ bottom-right</span> = crowd probability of closing up (Polymarket)<br />
            <span style={{ color: '#cbd5e1', fontWeight: 700 }}>Timer</span> = time until market resolves (4 PM ET stocks · midnight UTC crypto)
          </div>

          <div style={{ fontSize: '13px', color: '#ffffff', lineHeight: '2', fontWeight: 600 }}>
            <span style={{ color: '#fbbf24', fontWeight: 800 }}>BS Signal</span> (stocks only, 5-min update)<br />
            <span style={{ color: '#cbd5e1' }}>= Polymarket prob − Black-Scholes fair prob</span><br />
            <span style={{ color: '#22c55e', fontWeight: 700 }}>+ positive</span> → crowd more bullish than model → upside signal<br />
            <span style={{ color: '#ef4444', fontWeight: 700 }}>− negative</span> → crowd less bullish than model → downside signal<br />
            Score 0–10 = strength · glow border = score ≥ 8
          </div>

        </div>
      )}
    </div>
  )
}

function Section({ title, color, records, detailMode }: { title: string; color: string; records: LiveRecord[]; detailMode: boolean }) {
  if (records.length === 0) return null
  const firstWithDate = records.find(r => r.market_end_at ?? r.poly_target_date)
  const timingText = getTimingText(firstWithDate?.market_end_at ?? firstWithDate?.poly_target_date ?? null)
  return (
    <div style={{ marginBottom: '16px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '6px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          <div style={{ width: '6px', height: '6px', borderRadius: '50%', background: color }} />
          <span style={{ fontSize: '11px', fontWeight: 700, letterSpacing: '2px', color: '#cbd5e1', textTransform: 'uppercase' }}>{title}</span>
        </div>
        {timingText && <span style={{ fontSize: '11px', fontWeight: 600, color: '#94a3b8' }}>{timingText}</span>}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '2px' }}>
        {records.map(r => <RightTile key={r.ticker} record={r} detailMode={detailMode} />)}
      </div>
    </div>
  )
}

function TableTab({ data, signalMap, liveSignalMap, onLoading }: { data: LiveRecord[]; signalMap: Record<string, SignalToday>; liveSignalMap: Record<string, SignalToday>; onLoading?: (v: boolean) => void }) {
  const [detailMode, setDetailMode] = useState(false)

  // LIVE BS signal; fall back to CSV pre-open signals if cache not yet populated
  const activeSignalMap = Object.keys(liveSignalMap).length > 0 ? liveSignalMap : signalMap

  const EQUITY_MIN_CAP = 50_000_000_000
  const HIDDEN_TICKERS = new Set(['COIN', 'PLTR'])
  const equityRecords = data.filter(d => d.category === 'US Equities' && !HIDDEN_TICKERS.has(String(d.ticker ?? '').toUpperCase())).sort((a, b) => (b.market_cap ?? 0) - (a.market_cap ?? 0))
  const nonEquityRecords = data.filter(d => d.category !== 'US Equities')

  const treeData = equityRecords.map(r => ({
    name: r.ticker,
    value: Math.max(r.market_cap ?? EQUITY_MIN_CAP, EQUITY_MIN_CAP),
    record: r,
  }))

  const treeContainerRef = useRef<HTMLDivElement>(null)
  const [treeSize, setTreeSize] = useState({ w: 0, h: 480 })
  useEffect(() => {
    if (!treeContainerRef.current) return
    const ro = new ResizeObserver(entries => {
      const { width, height } = entries[0].contentRect
      setTreeSize({ w: width, h: height })
    })
    ro.observe(treeContainerRef.current)
    return () => ro.disconnect()
  }, [])

  const GAP = 3
  const tileLayout = useMemo<TileLayout[]>(() => {
    if (!treeSize.w || !treeSize.h) return []
    const result: TileLayout[] = []
    binarySquarify(treeData, 0, 0, treeSize.w, treeSize.h, result)
    return result
  }, [treeData, treeSize.w, treeSize.h])

  const indices = nonEquityRecords.filter(r => r.category === 'Indices')
  const crypto = nonEquityRecords.filter(r => r.category === 'Crypto')
  const commodities = nonEquityRecords.filter(r => r.category === 'Commodities')

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0' }}>
      <Banner records={data} />
    <div style={{ display: 'grid', gridTemplateColumns: '1fr 0.62fr', gap: '1px', background: '#04080e', borderRadius: '6px', overflow: 'visible' }}>
      <div style={{ background: '#030810', padding: '10px', display: 'flex', flexDirection: 'column' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '8px' }}>
          <div style={{ width: '6px', height: '6px', borderRadius: '50%', background: '#38bdf8' }} />
          <span style={{ fontSize: '11px', fontWeight: 700, letterSpacing: '2px', color: '#cbd5e1', textTransform: 'uppercase' }}>Stocks</span>
          <span style={{ marginLeft: '8px', padding: '3px 9px', fontSize: '11px', fontWeight: 600, border: '1px solid rgba(34,197,94,0.3)', borderRadius: '3px', background: 'rgba(34,197,94,0.08)', color: Object.keys(liveSignalMap).length > 0 ? '#22c55e' : '#8a9ab5', fontFamily: "'Courier New', monospace" }}>
            {Object.keys(liveSignalMap).length > 0 ? '● LIVE BS' : '○ waiting...'}
          </span>
          <button onClick={() => setDetailMode(m => !m)} style={{ padding: '3px 9px', fontSize: '11px', fontWeight: 600, border: `1px solid ${detailMode ? 'rgba(251,191,36,0.4)' : 'rgba(255,255,255,0.1)'}`, borderRadius: '3px', background: detailMode ? 'rgba(251,191,36,0.1)' : 'transparent', color: detailMode ? '#fbbf24' : '#94a3b8', cursor: 'pointer', fontFamily: "'Courier New', monospace" }}>
            {detailMode ? '● detail' : '○ detail'}
          </button>
          {(() => { const r = equityRecords.find(r => r.market_end_at ?? r.poly_target_date); const t = getTimingText(r?.market_end_at ?? r?.poly_target_date ?? null); return t ? <span style={{ fontSize: '11px', fontWeight: 600, color: '#94a3b8', marginLeft: 'auto' }}>{t}</span> : <span style={{ fontSize: '11px', color: '#647a96', marginLeft: 'auto' }}>sized by market cap</span> })()}
        </div>
        <div ref={treeContainerRef} style={{ width: '100%', height: '480px', position: 'relative' }}>
          {tileLayout.map((tile, i) => (
            <div key={i} style={{ position: 'absolute', left: tile.x + GAP / 2, top: tile.y + GAP / 2, width: tile.w - GAP, height: tile.h - GAP }}>
              <EquityTile record={tile.record} signal={activeSignalMap[String(tile.record.ticker ?? '').toUpperCase()]} x={0} y={0} width={tile.w - GAP} height={tile.h - GAP} detailMode={detailMode} />
            </div>
          ))}
        </div>
      </div>
      <div style={{ background: '#030810', padding: '10px 10px 10px 0', display: 'flex', flexDirection: 'column' }}>
        <Section title="Indices" color="#38bdf8" records={indices} detailMode={detailMode} />
        <Section title="Crypto" color="#f59e0b" records={crypto} detailMode={detailMode} />
        <Section title="Commodities" color="#a78bfa" records={commodities} detailMode={detailMode} />
        <HowToReadPanel />
      </div>
    </div>
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════
// MAIN PAGE
// ═══════════════════════════════════════════════════════════════
export default function LivePage() {
  const [tab, setTab] = useState<Tab>('overview')
  const [data, setData] = useState<LiveRecord[]>([])
  const [signalMap, setSignalMap] = useState<Record<string, SignalToday>>({})
  const [liveSignalMap, setLiveSignalMap] = useState<Record<string, SignalToday>>({})
  const [loading, setLoading] = useState(true)
  const [refreshIn, setRefreshIn] = useState(10)
  const [tabLoading, setTabLoading] = useState<Partial<Record<Tab, boolean>>>({})
  const setTL = (t: Tab) => (v: boolean) => setTabLoading(prev => ({ ...prev, [t]: v }))
  const [visited, setVisited] = useState<Set<Tab>>(new Set(['overview']))
  const handleTabChange = (t: Tab) => {
    setTab(t)
    setVisited(prev => { const s = new Set(prev); s.add(t); return s })
  }

  useEffect(() => {
    const load = () => {
      fetch(`${BASE}/api/bs-heatmap`, { cache: 'no-store' })
        .then(r => r.ok ? r.json() : null)
        .then((d: BSHeatmapData | null) => {
          if (!d) return
          const map: Record<string, SignalToday> = {}
          for (const [ticker, windows] of Object.entries(d.data)) {
            if (windows.length === 0) continue
            const last = windows[windows.length - 1]
            const score = Math.round(Math.min(Math.abs(last.true_sentiment) * 10, 10))
            map[ticker] = {
              ticker, date: new Date().toISOString().split('T')[0],
              signal_direction: last.true_sentiment >= 0 ? 'up' : 'down',
              signal_quality_score: score,
              true_sentiment: last.true_sentiment,
              bs_neutral_prob: last.bs_prob ?? null,
              stock_vol_ann: last.sigma ?? null,
              pre_open_implied_prob: last.poly_prob,
              overnight_prob_change: null, pre_open_pm_volume: null,
              pre_open_buy_ratio: null, is_high_liquidity: true,
            }
          }
          setLiveSignalMap(map)
        })
        .catch(() => {})
    }
    load()
    const iv = setInterval(load, 5 * 60 * 1000)
    return () => clearInterval(iv)
  }, [])

  useEffect(() => {
    let mounted = true
    const fetchData = async () => {
      setLoading(true)
      try {
        const [records, sigRes] = await Promise.all([
          fetchLive(),
          fetchSignalsToday().catch(() => ({ data: [], count: 0 })),
        ])
        if (mounted && records.length > 0) setData(records)
        if (mounted && sigRes.data.length > 0) {
          const map: Record<string, SignalToday> = {}
          for (const s of sigRes.data) map[s.ticker.toUpperCase()] = s
          setSignalMap(map)
        }
      } catch (e) { console.error(e) }
      finally { if (mounted) { setLoading(false); setRefreshIn(10) } }
    }
    fetchData()
    const fetchInterval = setInterval(fetchData, 10000)
    const tickInterval = setInterval(() => setRefreshIn(prev => Math.max(0, prev - 1)), 1000)
    return () => { mounted = false; clearInterval(fetchInterval); clearInterval(tickInterval) }
  }, [])

  if (loading && data.length === 0) {
    return (
      <div style={{ background: '#030810', minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: "'Courier New', monospace", fontSize: '14px', color: '#334155' }}>
        Warming up
        <style>{`@keyframes blink{0%{opacity:.2}20%{opacity:1}100%{opacity:.2}} span.dot{animation:blink 1.4s infinite reverse;animation-fill-mode:both} span.dot:nth-child(2){animation-delay:.2s} span.dot:nth-child(3){animation-delay:.4s}`}</style>
        <span className="dot">.</span><span className="dot">.</span><span className="dot">.</span>
      </div>
    )
  }

  const equityRecords = data.filter(d => d.category === 'US Equities')
  const activeSigs = Object.keys(liveSignalMap).length > 0 ? liveSignalMap : signalMap
  const sigs = Object.values(activeSigs)
  const strong = sigs.filter(s => (s.signal_quality_score ?? 0) >= 8)
  const upStrong = strong.filter(s => s.signal_direction === 'up').length
  const dnStrong = strong.filter(s => s.signal_direction === 'down').length

  return (
    <div style={{ background: '#030810', minHeight: '100vh', fontFamily: "'Courier New', monospace" }}>

      {/* Header */}
      <div style={{ padding: '10px 16px 0', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div>
          <span style={{ fontSize: '17px', fontWeight: 800, color: '#f1f5f9' }}>Yahoo + Polymarket Dashboard</span>
          <span style={{ fontSize: '11px', fontWeight: 700, color: '#ffffff', letterSpacing: '1.5px', textTransform: 'uppercase', marginLeft: '12px' }}>Stocks · Indices · Crypto · Commodities</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '11px', fontWeight: 700, color: '#ffffff' }}>
          {loading ? <div style={{ width: '8px', height: '8px', border: '1px solid #334155', borderRadius: '50%', borderTopColor: '#f1f5f9', animation: 'spin 1s linear infinite' }} /> : <div style={{ width: '6px', height: '6px', borderRadius: '50%', background: '#22c55e', animation: 'pulse 2s infinite' }} />}
          <style>{`@keyframes spin{100%{transform:rotate(360deg)}} @keyframes pulse{0%{opacity:1}50%{opacity:0.3}100%{opacity:1}}`}</style>
          <span style={{ color: '#22c55e', fontWeight: 800 }}>Live</span>
          <span>{new Date().toISOString().split('T')[0]}</span>
          <span>· next refresh {refreshIn}s</span>
        </div>
      </div>

      {/* Tabs */}
      <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', paddingRight: '16px' }}>
        <TabBar active={tab} onChange={handleTabChange} />
        <div style={{ paddingBottom: '4px', display: 'flex', alignItems: 'center', gap: '6px' }}>
          {tabLoading[tab] && (
            <>
              <div style={{ width: '6px', height: '6px', borderRadius: '50%', border: '1px solid #334155', borderTopColor: '#8a9ab5', animation: 'spin 0.8s linear infinite' }} />
              <span style={{ fontSize: '9px', color: '#334155', letterSpacing: '1px' }}>updating</span>
            </>
          )}
        </div>
      </div>

      {/* Tab content — lazy mount (first visit) then keep alive via display:none */}
      <div style={{ margin: '0 12px 12px', background: '#030609', border: '1px solid #0d1e3a', borderRadius: '0 6px 6px 6px' }}>
        {visited.has('overview') && (
          <div style={{ padding: '16px', display: tab === 'overview' ? 'block' : 'none' }}>
            <MarketOverviewTab live={data} onLoading={setTL('overview')} />
          </div>
        )}
        {visited.has('heatmap') && (
          <div style={{ padding: '16px', display: tab === 'heatmap' ? 'block' : 'none' }}>
            <TableTab data={data} signalMap={signalMap} liveSignalMap={liveSignalMap} onLoading={setTL('heatmap')} />
          </div>
        )}
        {visited.has('table') && (
          <div style={{ padding: '16px', display: tab === 'table' ? 'block' : 'none' }}>
            <StockTable />
          </div>
        )}
      </div>
    </div>
  )
}
