// Scheduled Messages: queue a message for this chat for a set time.
// Author: Sadegh Valian. License: MIT.
//
// The clock button sits in the composer, next to Send. Each message becomes a
// one-shot Hermes cron job, booked by this plugin's backend (dashboard/plugin_api.py).
import * as sdk from '@hermes/plugin-sdk'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

const PLUGIN_ID = 'scheduled-messages'
const COMPOSER_ACTIONS = (sdk.COMPOSER_AREAS && sdk.COMPOSER_AREAS.actions) || 'composer.actions'
const useComposerSession = typeof sdk.useComposerSession === 'function'
  ? sdk.useComposerSession
  : () => ({ sessionId: null, storedSessionId: null })
const { Popover, PopoverContent, PopoverTrigger, Codicon } = sdk
const focusedAtom = sdk.host && sdk.host.state && sdk.host.state.focusedStoredSessionId
const useFocusedSession = focusedAtom && typeof sdk.useValue === 'function'
  ? () => sdk.useValue(focusedAtom)
  : () => null

const OPEN_POLL_MS = 5000
const IDLE_POLL_MS = 60000
const QUICK = [
  { id: '30m', label: '30m', minutes: 30 },
  { id: '1h', label: '1h', minutes: 60 },
  { id: '3h', label: '3h', minutes: 180 },
  { id: '8h', label: '8h', minutes: 480 },
  { id: 'tomorrow', label: 'Tomorrow 9 AM' }
]

// ---------------------------------------------------------------- time helpers

const pad = n => String(n).padStart(2, '0')

function toLocalInput(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function quickDate(q) {
  const d = new Date()
  if (q.minutes) {
    d.setSeconds(0, 0)
    d.setMinutes(d.getMinutes() + q.minutes)
    return d
  }
  d.setDate(d.getDate() + 1)
  d.setHours(9, 0, 0, 0)
  return d
}

function fmtWhen(date) {
  const now = new Date()
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  const sameDay = date.toDateString() === now.toDateString()
  const tomorrow = new Date(now)
  tomorrow.setDate(now.getDate() + 1)
  if (sameDay) return `Today ${time}`
  if (date.toDateString() === tomorrow.toDateString()) return `Tomorrow ${time}`
  return `${date.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })} ${time}`
}

function fmtIn(date) {
  const mins = Math.round((date.getTime() - Date.now()) / 60000)
  if (mins <= 0) return 'now'
  if (mins < 60) return `in ${mins}m`
  const h = Math.floor(mins / 60)
  const m = mins % 60
  if (h < 24) return m ? `in ${h}h ${m}m` : `in ${h}h`
  const d = Math.floor(h / 24)
  return `in ${d}d ${h % 24}h`
}

// ---------------------------------------------------------------- backend

async function api(ctx, path, opts) {
  try {
    return await ctx.rest(path, opts)
  } catch (err) {
    const raw = (err && (err.detail || err.message)) || String(err)
    const match = /"detail"\s*:\s*"([^"]+)"/.exec(raw)
    throw new Error(match ? match[1] : raw.replace(/^Error:\s*/, '').slice(0, 160))
  }
}

// ---------------------------------------------------------------- styles

const CSS = `
.smsg-trigger{position:relative;display:inline-flex;align-items:center;justify-content:center;
  width:var(--composer-control-size,2rem);height:var(--composer-control-size,2rem);flex-shrink:0;
  border-radius:var(--portal-radius-composer-control,.625rem);border:0;background:transparent;
  color:var(--ui-text-tertiary);cursor:pointer;transition:background-color .15s,color .15s}
.smsg-trigger:hover,.smsg-trigger[data-state=open]{background:var(--chrome-action-hover,color-mix(in srgb,var(--ui-text-primary) 8%,transparent));color:var(--ui-text-primary)}
.smsg-trigger:focus-visible{outline:2px solid var(--ui-accent);outline-offset:1px}
.smsg-dot{position:absolute;top:22%;right:22%;width:6px;height:6px;border-radius:999px;
  background:var(--ui-accent);box-shadow:0 0 0 2px var(--ui-bg-elevated,var(--background))}
.smsg-panel{width:21rem;max-width:calc(100vw - 24px);padding:0!important;overflow:hidden;
  font-family:var(--dt-font-sans,inherit);color:var(--ui-text-primary);direction:ltr}
.smsg-head{display:flex;align-items:baseline;justify-content:space-between;padding:14px 16px 10px}
.smsg-title{font-size:13px;font-weight:600;letter-spacing:-.01em}
.smsg-sub{font-size:11px;color:var(--ui-text-tertiary);font-variant-numeric:tabular-nums}
.smsg-body{padding:0 16px 14px;display:flex;flex-direction:column;gap:10px}
.smsg-text{width:100%;min-height:76px;max-height:180px;resize:vertical;box-sizing:border-box;
  padding:9px 11px;border-radius:10px;border:1px solid var(--ui-stroke-secondary);
  background:transparent;color:inherit;font:inherit;font-size:13px;line-height:1.45;
  unicode-bidi:plaintext;outline:none;transition:border-color .15s}
.smsg-text::placeholder{color:var(--ui-text-tertiary)}
.smsg-text:focus{border-color:color-mix(in srgb,var(--ui-accent) 70%,transparent)}
.smsg-chips{display:flex;flex-wrap:wrap;gap:4px}
.smsg-chip:last-child{margin-left:auto}
.smsg-chip{height:26px;padding:0 10px;border-radius:999px;border:1px solid var(--ui-stroke-tertiary);
  background:transparent;color:var(--ui-text-secondary);font:inherit;font-size:11.5px;cursor:pointer;
  transition:border-color .15s,color .15s,background-color .15s}
.smsg-chip:hover{color:var(--ui-text-primary);border-color:var(--ui-stroke-secondary)}
.smsg-chip[aria-pressed=true]{color:var(--ui-text-primary);border-color:var(--ui-text-primary)}
.smsg-when{display:flex;align-items:center;gap:8px}
.smsg-date{flex:1;height:30px;padding:0 10px;border-radius:8px;border:1px solid var(--ui-stroke-tertiary);
  background:transparent;color:inherit;font:inherit;font-size:12px;font-variant-numeric:tabular-nums;
  color-scheme:light dark;outline:none}
.smsg-date:focus{border-color:var(--ui-stroke-secondary)}
.smsg-toggle{display:flex;align-items:center;justify-content:space-between;gap:12px;
  font-size:12px;color:var(--ui-text-secondary);cursor:pointer;user-select:none}
.smsg-switch{position:relative;width:28px;height:16px;border-radius:999px;flex-shrink:0;border:0;padding:0;
  background:var(--ui-stroke-secondary);cursor:pointer;transition:background-color .18s}
.smsg-switch::after{content:'';position:absolute;top:2px;left:2px;width:12px;height:12px;border-radius:999px;
  background:var(--ui-bg-elevated,#fff);transition:transform .18s}
.smsg-switch[aria-checked=true]{background:var(--ui-accent)}
.smsg-switch[aria-checked=true]::after{transform:translateX(12px)}
.smsg-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;padding-top:2px}
.smsg-preview{font-size:11.5px;color:var(--ui-text-tertiary);font-variant-numeric:tabular-nums;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.smsg-preview b{font-weight:500;color:var(--ui-text-secondary)}
.smsg-go{height:30px;padding:0 14px;border-radius:8px;border:0;cursor:pointer;flex-shrink:0;
  background:var(--ui-text-primary);color:var(--ui-bg-elevated,var(--background));
  font:inherit;font-size:12px;font-weight:600;transition:opacity .15s}
.smsg-go:disabled{opacity:.35;cursor:default}
.smsg-err{font-size:11.5px;color:var(--ui-danger,#e5484d)}
.smsg-empty{padding:14px 16px 16px;font-size:12px;line-height:1.5;color:var(--ui-text-tertiary)}
.smsg-list{border-top:1px solid var(--ui-stroke-tertiary);max-height:216px;overflow:auto;padding:6px 0}
.smsg-cap{padding:6px 16px 4px;font-size:10.5px;letter-spacing:.06em;text-transform:uppercase;
  color:var(--ui-text-tertiary)}
.smsg-row{display:grid;grid-template-columns:auto 1fr auto;align-items:center;gap:10px;padding:7px 10px 7px 16px}
.smsg-row:hover{background:color-mix(in srgb,var(--ui-text-primary) 4%,transparent)}
.smsg-state{width:6px;height:6px;border-radius:999px;background:var(--ui-text-tertiary)}
.smsg-state[data-s=scheduled]{background:var(--ui-accent)}
.smsg-state[data-s=sending],.smsg-state[data-s=retrying]{background:#d9a441}
.smsg-state[data-s=sent]{background:#46a758}
.smsg-state[data-s=failed]{background:var(--ui-danger,#e5484d)}
.smsg-main{min-width:0}
.smsg-line{font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;unicode-bidi:plaintext}
.smsg-meta{margin-top:1px;font-size:11px;color:var(--ui-text-tertiary);font-variant-numeric:tabular-nums;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.smsg-x{height:24px;min-width:24px;padding:0 6px;border-radius:6px;border:0;background:transparent;
  color:var(--ui-text-tertiary);font:inherit;font-size:11px;cursor:pointer;transition:color .15s,background-color .15s}
.smsg-x:hover{color:var(--ui-text-primary);background:color-mix(in srgb,var(--ui-text-primary) 7%,transparent)}
.smsg-x[data-armed=true]{color:var(--ui-danger,#e5484d)}
`

// ---------------------------------------------------------------- shared store per session

function useMessages(ctx, sessionId, open) {
  const [messages, setMessages] = useState([])
  const refresh = useCallback(async () => {
    if (!sessionId) {
      setMessages([])
      return
    }
    try {
      const res = await api(ctx, `/messages?session_id=${encodeURIComponent(sessionId)}`)
      setMessages(Array.isArray(res && res.messages) ? res.messages : [])
    } catch {
      // backend half off or unreachable: show nothing rather than an error badge
    }
  }, [ctx, sessionId])

  useEffect(() => {
    refresh()
    const timer = setInterval(refresh, open ? OPEN_POLL_MS : IDLE_POLL_MS)
    return () => clearInterval(timer)
  }, [refresh, open])

  return [messages, refresh]
}

// ---------------------------------------------------------------- UI

const STATUS = {
  scheduled: 'Scheduled',
  sending: 'Sending…',
  sent: 'Sent',
  retrying: 'Retrying',
  failed: 'Failed to start',
  uncertain: 'Check chat — outcome unknown',
  cancelled: 'Cancelled'
}

function Row({ msg, onRemove }) {
  const [armed, setArmed] = useState(false)
  useEffect(() => {
    if (!armed) return undefined
    const t = setTimeout(() => setArmed(false), 3000)
    return () => clearTimeout(t)
  }, [armed])

  const when = new Date(msg.run_at)
  const pending = msg.status === 'scheduled' || msg.status === 'retrying'
  let meta = `${STATUS[msg.status] || msg.status}`
  if (pending) meta = `${msg.status === 'retrying' ? 'Retry ' : ''}${fmtWhen(when)} · ${fmtIn(when)}`
  if (msg.status === 'sent' && msg.sent_at) meta = `Sent ${fmtWhen(new Date(msg.sent_at))}`
  if (msg.status === 'failed') meta = 'Failed to start'
  if (msg.status === 'uncertain') meta = 'Outcome unknown · check chat before retrying'

  return jsxs('div', {
    className: 'smsg-row',
    title: msg.last_error || undefined,
    children: [
      jsx('span', { className: 'smsg-state', 'data-s': msg.status }),
      jsxs('div', {
        className: 'smsg-main',
        children: [
          jsx('div', { className: 'smsg-line', dir: 'auto', children: msg.text }),
          jsx('div', { className: 'smsg-meta', children: meta })
        ]
      }),
      jsx('button', {
        type: 'button',
        className: 'smsg-x',
        'data-armed': armed ? 'true' : 'false',
        'aria-label': pending ? 'Cancel scheduled message' : 'Remove from list',
        onClick: () => {
          if (pending && !armed) {
            setArmed(true)
            return
          }
          onRemove(msg.id)
        },
        children: armed ? 'Cancel?' : '✕'
      })
    ]
  })
}

function Composer({ ctx, sessionId, onScheduled }) {
  const [text, setText] = useState('')
  const [quick, setQuick] = useState('1h')
  const [when, setWhen] = useState(() => toLocalInput(quickDate(QUICK[1])))
  const [retry, setRetry] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const textRef = useRef(null)

  useEffect(() => {
    const t = setTimeout(() => textRef.current && textRef.current.focus(), 30)
    return () => clearTimeout(t)
  }, [])

  const date = useMemo(() => (when ? new Date(when) : null), [when])
  const valid = Boolean(text.trim()) && date && !Number.isNaN(date.getTime()) && date.getTime() > Date.now() + 30000

  const submit = async () => {
    if (!valid || busy) return
    setBusy(true)
    setError('')
    try {
      await api(ctx, '/messages', {
        method: 'POST',
        body: { session_id: sessionId, text: text.trim(), run_at: date.toISOString(), retry }
      })
      setText('')
      onScheduled()
    } catch (err) {
      setError(err.message || 'Could not schedule.')
    } finally {
      setBusy(false)
    }
  }

  return jsxs('div', {
    className: 'smsg-body',
    children: [
      jsx('textarea', {
        ref: textRef,
        className: 'smsg-text',
        dir: 'auto',
        placeholder: 'Message to send later…',
        value: text,
        onChange: e => setText(e.target.value),
        onKeyDown: e => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault()
            submit()
          }
        }
      }),
      jsx('div', {
        className: 'smsg-chips',
        role: 'group',
        'aria-label': 'Quick times',
        children: QUICK.map(q =>
          jsx('button', {
            type: 'button',
            className: 'smsg-chip',
            'aria-pressed': quick === q.id ? 'true' : 'false',
            onClick: () => {
              setQuick(q.id)
              setWhen(toLocalInput(quickDate(q)))
            },
            children: q.label
          }, q.id)
        )
      }),
      jsx('div', {
        className: 'smsg-when',
        children: jsx('input', {
          type: 'datetime-local',
          className: 'smsg-date',
          'aria-label': 'Send at',
          value: when,
          min: toLocalInput(new Date()),
          onChange: e => {
            setQuick('')
            setWhen(e.target.value)
          }
        })
      }),
      jsxs('label', {
        className: 'smsg-toggle',
        onClick: e => {
          e.preventDefault()
          setRetry(v => !v)
        },
        children: [
          jsx('span', { children: 'Retry in 30 min if the process cannot start' }),
          jsx('button', { type: 'button', role: 'switch', 'aria-checked': retry ? 'true' : 'false', className: 'smsg-switch' })
        ]
      }),
      error ? jsx('div', { className: 'smsg-err', children: error }) : null,
      jsxs('div', {
        className: 'smsg-foot',
        children: [
          jsx('div', {
            className: 'smsg-preview',
            children: date && !Number.isNaN(date.getTime())
              ? jsxs('span', { children: [jsx('b', { children: fmtWhen(date) }), ` · ${fmtIn(date)}`] })
              : 'Pick a time'
          }),
          jsx('button', {
            type: 'button',
            className: 'smsg-go',
            disabled: !valid || busy,
            onClick: submit,
            children: busy ? 'Scheduling…' : 'Schedule'
          })
        ]
      })
    ]
  })
}

function ScheduleButton({ ctx }) {
  // The composer only scopes its own session inside `composer.top`; in the actions row it
  // reports none, so fall back to the focused chat (clicking this composer focuses it).
  const session = useComposerSession() || {}
  const focused = useFocusedSession()
  const sessionId = session.storedSessionId || focused || session.sessionId || null
  const [open, setOpen] = useState(false)
  const [messages, refresh] = useMessages(ctx, sessionId, open)
  const pending = messages.filter(m => m.status === 'scheduled' || m.status === 'retrying' || m.status === 'sending')

  const remove = async id => {
    try {
      await api(ctx, `/messages/${id}`, { method: 'DELETE' })
    } finally {
      refresh()
    }
  }

  const label = pending.length ? `Scheduled messages (${pending.length})` : 'Schedule a message'

  const trigger = jsxs('button', {
    type: 'button',
    className: 'smsg-trigger',
    'aria-label': label,
    title: label,
    children: [
      Codicon ? jsx(Codicon, { name: 'clock' }) : '◷',
      pending.length ? jsx('span', { className: 'smsg-dot' }) : null
    ]
  })

  const panel = jsxs('div', {
    onKeyDown: e => e.stopPropagation(),
    children: [
      jsxs('div', {
        className: 'smsg-head',
        children: [
          jsx('span', { className: 'smsg-title', children: 'Schedule message' }),
          jsx('span', { className: 'smsg-sub', children: pending.length ? `${pending.length} queued` : 'Scheduled attempt' })
        ]
      }),
      sessionId
        ? jsx(Composer, { ctx, sessionId, onScheduled: refresh })
        : jsx('div', { className: 'smsg-empty', children: 'Send the first message to start this chat. Scheduled messages go into an existing chat.' }),
      messages.length
        ? jsxs('div', {
            className: 'smsg-list',
            children: [
              jsx('div', { className: 'smsg-cap', children: 'This chat' }),
              ...messages.map(m => jsx(Row, { msg: m, onRemove: remove }, m.id))
            ]
          })
        : null
    ]
  })

  return jsxs('span', {
    style: { display: 'inline-flex' },
    children: [
      jsx('style', { children: CSS }),
      jsxs(Popover, {
        open,
        onOpenChange: setOpen,
        children: [
          jsx(PopoverTrigger, { asChild: true, children: trigger }),
          jsx(PopoverContent, { side: 'top', align: 'end', sideOffset: 8, className: 'smsg-panel', children: panel })
        ]
      })
    ]
  })
}

export default {
  id: PLUGIN_ID,
  name: 'Scheduled Messages',
  description: 'Queue a message in any chat and schedule a message for the time you choose. By Sadegh Valian.',
  register(ctx) {
    if (!Popover || !PopoverContent || !PopoverTrigger) return
    ctx.register({
      id: 'schedule-button',
      area: COMPOSER_ACTIONS,
      order: 50,
      render: () => jsx(ScheduleButton, { ctx })
    })
  }
}
