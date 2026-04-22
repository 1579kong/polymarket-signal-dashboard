'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useState, useEffect } from 'react'

const BASE = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

export default function NavBar() {
  const pathname = usePathname()
  const [pipelineState, setPipelineState] = useState<'idle' | 'running'>('idle')
  const [lastRunMsg, setLastRunMsg] = useState<string>('')

  useEffect(() => {
    fetch(`${BASE}/health`)
      .then(r => r.json())
      .then(d => {
        if (d.timestamp) {
          const dt = new Date(d.timestamp)
          const fmt = dt.toLocaleString('en-US', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' })
          setLastRunMsg(`Data received up to ${fmt}`)
        }
      })
      .catch(() => {})
  }, [])

  // Poll pipeline status while running
  useEffect(() => {
    if (pipelineState !== 'running') return
    const iv = setInterval(async () => {
      try {
        const res = await fetch(`${BASE}/api/pipeline-status`)
        const d = await res.json()
        if (!d.running) {
          // Done — read last_run timestamp
          const h = await fetch(`${BASE}/health`)
          const hd = await h.json()
          if (hd.timestamp) {
            const dt = new Date(hd.timestamp)
            const fmt = dt.toLocaleString('en-US', {
              month: 'long', day: 'numeric',
              hour: '2-digit', minute: '2-digit', timeZoneName: 'short'
            })
            setLastRunMsg(`Data received up to ${fmt}`)
          }
          setPipelineState('idle')
          clearInterval(iv)
        }
      } catch { clearInterval(iv); setPipelineState('idle') }
    }, 3000)
    return () => clearInterval(iv)
  }, [pipelineState])

  const runPipeline = async () => {
    if (pipelineState === 'running') return
    setPipelineState('running')
    setLastRunMsg('')
    try {
      await fetch(`${BASE}/api/run-pipeline`, { method: 'POST' })
    } catch { setPipelineState('idle') }
  }

  return (
    <nav style={{
      background: 'var(--bg)',
      borderBottom: '1px solid #1e3348',
      padding: '0 24px',
      height: '60px',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      fontFamily: '"Courier New", monospace'
    }}>
      <div style={{ color: '#94a3b8', fontSize: '16px', fontWeight: 800, letterSpacing: '4px' }}>
        POLYMARKET SIGNAL
      </div>

      <div style={{ display: 'flex', gap: '32px' }}>
        <Link href="/live" style={{
          color: pathname === '/live' ? '#38bdf8' : '#94a3b8',
          fontSize: '14px',
          fontWeight: 700,
          textDecoration: 'none',
          letterSpacing: '2px',
          paddingBottom: '20px',
          borderBottom: pathname === '/live' ? '2px solid #38bdf8' : '2px solid transparent',
          transform: 'translateY(11px)'
        }}>
          MARKETS
        </Link>
        <Link href="/geopolitical" style={{
          color: pathname === '/geopolitical' ? '#38bdf8' : '#94a3b8',
          fontSize: '14px',
          fontWeight: 700,
          textDecoration: 'none',
          letterSpacing: '2px',
          paddingBottom: '20px',
          borderBottom: pathname === '/geopolitical' ? '2px solid #38bdf8' : '2px solid transparent',
          transform: 'translateY(11px)'
        }}>
          GEOPOLITICAL
        </Link>
        <Link href="/asset/NVDA" style={{
          color: pathname.startsWith('/asset') ? '#38bdf8' : '#94a3b8',
          fontSize: '14px',
          fontWeight: 700,
          textDecoration: 'none',
          letterSpacing: '2px',
          paddingBottom: '20px',
          borderBottom: pathname.startsWith('/asset') ? '2px solid #38bdf8' : '2px solid transparent',
          transform: 'translateY(11px)'
        }}>
          ASSET
        </Link>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '3px' }}>
        <div style={{ color: '#64748b', fontSize: '13px', fontWeight: 700, letterSpacing: '2px' }}>
          market intelligence
        </div>
        <button
          onClick={runPipeline}
          disabled={pipelineState === 'running'}
          style={{
            padding: '2px 10px', fontSize: '9px', fontWeight: 700, letterSpacing: '1px',
            fontFamily: '"Courier New", monospace', cursor: pipelineState === 'running' ? 'not-allowed' : 'pointer',
            border: '1px solid #1e3a5f', borderRadius: '3px',
            background: pipelineState === 'running' ? '#0a1a2a' : '#030609',
            color: pipelineState === 'running' ? '#334155' : '#38bdf8',
          }}
        >
          {pipelineState === 'running' ? '⟳ Running...' : '▶ Pipeline Run'}
        </button>
        <span style={{ fontSize: '9px', color: '#22c55e', letterSpacing: '0.3px', minHeight: '12px' }}>
          {lastRunMsg}
        </span>
      </div>
    </nav>
  )
}
