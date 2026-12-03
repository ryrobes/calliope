"use client"

import { useEffect, useState } from "react"
import { getSpecialistThread } from "@/lib/desktop/calliope-session"

interface TranscriptLine {
  sequence?: number
  round?: number
  role?: string
  kind?: string
  text?: string
}

interface ThreadDetail {
  status?: string
  objective?: string
  round?: number
  specialist?: { name?: string; key?: string }
  transcript?: TranscriptLine[]
}

/**
 * Read-only view of a delegated specialist thread. Polls while the round is
 * running and stops when it finishes. Talking to the child is a later slice.
 */
export function ThreadPane({
  threadId,
  title,
  onBack,
}: {
  threadId: string
  title: string
  onBack: () => void
}) {
  const [detail, setDetail] = useState<ThreadDetail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const running = detail?.status === "running" || detail?.status === "queued"

  useEffect(() => {
    let cancelled = false
    let timer = 0
    const load = () => {
      void getSpecialistThread(threadId).then((thread) => {
        if (cancelled) return
        setDetail(thread as ThreadDetail)
        setError(null)
        const status = String((thread as ThreadDetail).status || "")
        if (status === "running" || status === "queued") timer = window.setTimeout(load, 2000)
      }).catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Could not open that thread")
      })
    }
    load()
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [threadId])

  const name = detail?.specialist?.name || title
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b border-chrome-border/40 px-3 py-2">
        <button type="button" onClick={onBack} className="text-[11px] text-main/80 hover:text-main">
          Back to Callie
        </button>
        <div className="min-w-0 flex-1 truncate text-[12px] font-medium">
          Callie → {name}
          {detail?.round ? ` · round ${detail.round}` : ""}
          {running ? " · running" : ""}
        </div>
      </div>
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-3 py-2 text-[12.5px] leading-relaxed">
        {detail?.objective ? (
          <p className="text-chrome-text/70">{detail.objective}</p>
        ) : null}
        {(detail?.transcript || []).map((line) => (
          <div key={`${line.sequence}-${line.kind}`} className="rounded-lg border border-chrome-border/30 px-2 py-1.5">
            <div className="text-[10px] uppercase tracking-wide text-chrome-text/45">
              {line.role === "calliope" ? "Callie" : name}
              {line.kind ? ` · ${line.kind}` : ""}
              {line.round ? ` · r${line.round}` : ""}
            </div>
            <div className="whitespace-pre-wrap">{line.text}</div>
          </div>
        ))}
        {error ? <p className="text-destructive">{error}</p> : null}
        {!detail && !error ? <p className="text-chrome-text/50">Opening the thread…</p> : null}
      </div>
      <p className="border-t border-chrome-border/40 px-3 py-1.5 text-[10px] text-chrome-text/45">
        Read only. Opening this as its own chat comes later.
      </p>
    </div>
  )
}
