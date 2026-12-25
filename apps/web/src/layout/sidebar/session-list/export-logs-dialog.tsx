import { useCallback, useEffect, useRef, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useVirtualizer } from '@tanstack/react-virtual'

import { SelectionControl } from '../../../../../../aurora/src/v2/components/selection-control'
import type { SessionLogTurn } from '../../../../../../server/src/core/session-manager/session-log-contract'
import { Button } from '@/components/button'
import { Dialog } from '@/components/dialog'
import { DialogSectionTable } from '@/components/dialog/dialog-section'
import { Loader } from '@/components/loader'
import { ScrollContainer } from '@/components/scroll-container'
import { requestAPI } from '@/data/api'
import { useProfile } from '@/data/profile'
import { formatMetricTimestamp } from '@/utils/format-date'

import './export-logs-dialog.sass'

// Estimate the taller two-line mobile row so measuring the last page
// does not push the final turns below the viewport.
const ESTIMATED_ROW_HEIGHT = 64
const EMPTY_TURNS: SessionLogTurn[] = []

/**
 * Keeps the export selection independent of sidebar and conversation pagination.
 */
export default function ExportLogsDialog({ sessionId, onClose }: { sessionId: string, onClose: () => void }) {
  const profile = useProfile()
  const path = `sessions/${encodeURIComponent(sessionId)}/logs`
  const [open, setOpen] = useState(true)
  const [excluded, setExcluded] = useState(new Set<string>())
  const scrollRef = useRef<HTMLDivElement>(null)
  const download = useRef<AbortController | null>(null)
  const query = useQuery({
    queryKey: ['session-logs', profile, sessionId],
    queryFn: ({ signal }) => requestAPI<SessionLogTurn[]>(path, { signal }),
    meta: { profile, errorToast: false },
    gcTime: 0,
    staleTime: Infinity
  })
  const turns = query.data ?? EMPTY_TURNS
  const count = turns.length - excluded.size
  const all = count === turns.length
  const getItemKey = useCallback((index: number) => turns[index]!.id, [turns])
  const rows = useVirtualizer({
    count: turns.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ESTIMATED_ROW_HEIGHT,
    getItemKey
  })

  useEffect(() => () => download.current?.abort(), [])

  const close = useCallback(() => {
    download.current?.abort()
    setOpen(false)
  }, [])

  const archive = useMutation({
    meta: { profile, errorTitle: 'Could not export logs' },
    mutationFn: async () => {
      const controller = new AbortController()
      download.current = controller
      const turnIds = turns.filter(({ id }) => !excluded.has(id)).map(({ id }) => id)
      const blob = await requestAPI<Blob>(path, {
        method: 'POST', body: JSON.stringify({ turnIds }), responseType: 'blob', signal: controller.signal
      })
      controller.signal.throwIfAborted()
      const link = document.createElement('a')
      link.href = URL.createObjectURL(blob)
      link.download = `session-${sessionId}-logs.tar.gz`
      link.click()
      window.setTimeout(() => URL.revokeObjectURL(link.href), 0)
    },
    onSuccess: () => setOpen(false)
  })

  function toggleTurn(id: string): void {
    const next = new Set(excluded)
    if (!next.delete(id)) {
      next.add(id)
    }
    setExcluded(next)
  }

  // Spacer rows preserve native table layout while offscreen turns stay unmounted.
  const visible = rows.getVirtualItems()
  const before = visible[0]?.start ?? 0
  const after = rows.getTotalSize() - (visible.at(-1)?.end ?? 0)
  const exportLabel = all ? 'Export all logs' : count === 1 ? 'Export 1 turn' : `Export ${count} turns`

  return <Dialog open={open} title="Export logs" size="large" className="export-logs-dialog"
    onClose={close} onAfterClose={onClose} footer={<>
      <Button variant="secondary" onClick={close}>Cancel</Button>
      <Button variant="primary" disabled={!count || archive.isPending} onClick={() => archive.mutate()}>
        {archive.isPending ? 'Preparing logs…' : count ? exportLabel : 'Export logs'}
      </Button>
    </>}>
    {query.isPending ? <Loader size="sm" label="Loading turns…" /> : query.isError
      ? <Button onClick={() => void query.refetch()}>Retry loading turns</Button>
      : !turns.length ? <p>I haven’t recorded any logs for this session yet.</p>
        : <ScrollContainer className="dialog-section-surface" scrollRef={scrollRef}>
          <DialogSectionTable label="Session turns">
            <thead><tr>
              <th scope="col"><SelectionControl type="checkbox" aria-label="Select all turns"
                checked={all} disabled={archive.isPending} ref={(input) => {
                  if (input) {
                    input.indeterminate = count > 0 && !all
                  }
                }}
                onChange={() => setExcluded(new Set(all ? turns.map(({ id }) => id) : []))} /></th>
              <th scope="col">Turn</th>
              <th scope="col">Message</th>
              <th scope="col">Date</th>
            </tr></thead>
            <tbody>
              {before > 0 && <tr aria-hidden="true" style={{ height: before }} />}
              {visible.map(({ key, index }) => {
                const turn = turns[index]!
                const date = formatMetricTimestamp(turn.startedAt)

                return <tr key={key} data-index={index} ref={rows.measureElement} aria-rowindex={index + 2}
                  onClick={(event) => {
                    if (!archive.isPending && !(event.target instanceof HTMLInputElement)) {
                      toggleTurn(turn.id)
                    }
                  }}>
                  <td><SelectionControl type="checkbox" aria-label={`Select turn ${index + 1}`}
                    checked={!excluded.has(turn.id)} disabled={archive.isPending}
                    onChange={() => toggleTurn(turn.id)} /></td>
                  <th scope="row">#{index + 1}</th>
                  <td><span title={turn.message}>{turn.message || '—'}</span><small>{date}</small></td>
                  <td>{date}</td>
                </tr>
              })}
              {after > 0 && <tr aria-hidden="true" style={{ height: after }} />}
            </tbody>
          </DialogSectionTable>
        </ScrollContainer>}
  </Dialog>
}
