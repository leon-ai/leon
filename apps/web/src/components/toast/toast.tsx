import { Icon } from '@/components/icon'
import type { ReactNode } from 'react'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { createPortal } from 'react-dom'
import { clsx } from 'clsx'

import { Button } from '@/components/button'
import { useExitCleanup } from '@/hooks/use-exit-cleanup'
import { createUUID } from '@/utils/create-uuid'

import './toast.sass'

type ToastType = 'success' | 'info' | 'warning' | 'error'

interface ToastInput {
  type?: ToastType
  title: string
  description?: string
}

interface ToastItem extends Required<ToastInput> {
  exiting: boolean
  id: string
}

interface ToastContextValue {
  showToast: (toast: ToastInput) => void
}

interface ToastProviderProps {
  children: ReactNode
}

interface ToastCardProps {
  stackIndex: number
  toast: ToastItem
  toastCount: number
  onActivate: () => void
  onClose: (toastId: string) => void
  onExited: (toastId: string) => void
}

const DEFAULT_TOAST_DURATION_MS = 9_000
const MAX_STACKED_TOASTS = 3
const TOAST_ICONS: Record<ToastType, string> = {
  success: 'check-line',
  info: 'info-i',
  warning: 'alert-line',
  error: 'close-circle-line'
}
const ToastContext = createContext<ToastContextValue | null>(null)

function ToastCard({
  stackIndex,
  toast,
  toastCount,
  onActivate,
  onClose,
  onExited
}: ToastCardProps) {
  const toastRef = useRef<HTMLElement>(null)

  useExitCleanup(toastRef, toast.exiting, () => onExited(toast.id))

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      onClose(toast.id)
    }, DEFAULT_TOAST_DURATION_MS)

    return () => {
      window.clearTimeout(timeoutId)
    }
  }, [onClose, toast.id])

  return (
    <article
      ref={toastRef}
      className={clsx(
        'toast',
        `toast-${toast.type}`,
        `toast-stack-${stackIndex}`,
        { 'toast-hidden-stack': stackIndex >= MAX_STACKED_TOASTS },
        { 'toast-title-only': !toast.description },
        { 'toast-exiting': toast.exiting }
      )}
      style={{ zIndex: toastCount - stackIndex }}
      onPointerEnter={onActivate}
      onFocus={onActivate}
    >
      <div className="toast-body">
        <div className="toast-content-container">
          <div className="toast-header">
            <span className="toast-icon" aria-hidden="true">
              <Icon name={`${TOAST_ICONS[toast.type]}`} className="toast-icon-symbol" />
            </span>
            <strong className="toast-title">{toast.title}</strong>
          </div>
          {toast.description && <p className="toast-description">{toast.description}</p>}
        </div>
        <div className="toast-close-button">
          <Button
            iconName="close"
            tone="muted"
            ariaLabel="Close notification"
            onClick={() => onClose(toast.id)}
          />
        </div>
      </div>
    </article>
  )
}

export function ToastProvider({
  children
}: ToastProviderProps) {
  const regionRef = useRef<HTMLElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [toasts, setToasts] = useState<ToastItem[]>([])

  const closeToast = useCallback((toastId: string): void => {
    setToasts((currentToasts) =>
      currentToasts.map((toast) =>
        toast.id === toastId
          ? { ...toast, exiting: true }
          : toast
      )
    )

  }, [])

  const removeToast = useCallback((toastId: string): void => {
    setToasts((currentToasts) =>
      currentToasts.filter((toast) => toast.id !== toastId)
    )
  }, [])

  useLayoutEffect(() => {
    const region = regionRef.current
    if (!region) {
      return
    }

    // Measure the contents independently of the animated stack so a card can
    // slide forward from behind a shorter toast without stretching its text.
    const bodies = Array.from(region.querySelectorAll<HTMLElement>('.toast-body'))
    const updateStack = (): void => {
      const cards = bodies.map((body) => {
        const card = body.parentElement!

        return { card, height: body.offsetHeight + 2 * card.clientTop }
      })
      let total = 0

      for (const [index, { card, height }] of cards.entries()) {
        card.style.setProperty('--toast-height', `${height}px`)
        card.style.setProperty('--toast-offset', `calc(${total}px + ${index} * var(--toast-stack-gap))`)
        total += height
      }

      region.style.setProperty('--toast-front-height', `${cards[0]!.height}px`)
      region.style.setProperty('--toast-region-expanded-height',
        `calc(${total}px + ${cards.length - 1} * var(--toast-stack-gap))`)
    }

    updateStack()
    const observer = new ResizeObserver(updateStack)
    for (const body of bodies) {
      observer.observe(body, { box: 'border-box' })
    }

    return () => {
      observer.disconnect()
    }
  }, [toasts])

  useEffect(() => {
    if (!expanded) {
      return undefined
    }

    function handlePointerMove(event: PointerEvent): void {
      const region = regionRef.current

      if (region === null) {
        setExpanded(false)
        return
      }

      const regionRect = region.getBoundingClientRect()
      const isInsideRegion =
        event.clientX >= regionRect.left &&
        event.clientX <= regionRect.right &&
        event.clientY >= regionRect.top &&
        event.clientY <= regionRect.bottom

      if (!isInsideRegion) {
        setExpanded(false)
      }
    }

    document.addEventListener('pointermove', handlePointerMove)

    return () => {
      document.removeEventListener('pointermove', handlePointerMove)
    }
  }, [expanded])

  const contextValue = useMemo<ToastContextValue>(() => ({
    showToast: (toast) => {
      setToasts((currentToasts) => [
        {
          id: createUUID(),
          exiting: false,
          type: toast.type ?? 'info',
          title: toast.title,
          description: toast.description?.trim() ?? ''
        },
        ...currentToasts
      ])
    }
  }), [])

  return (
    <ToastContext.Provider value={contextValue}>
      {children}
      {toasts.length > 0 && createPortal(
        <section
          ref={regionRef}
          className={clsx('toast-region', {
            'toast-region-expanded': expanded
          })}
          aria-label="Notifications"
          aria-live="polite"
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) {
              setExpanded(false)
            }
          }}
        >
          {toasts.map((toast, stackIndex) => (
            <ToastCard
              key={toast.id}
              stackIndex={stackIndex}
              toast={toast}
              toastCount={toasts.length}
              onActivate={() => setExpanded(true)}
              onClose={closeToast}
              onExited={removeToast}
            />
          ))}
        </section>,
        document.body
      )}
    </ToastContext.Provider>
  )
}

export function useToast(): ToastContextValue {
  const contextValue = useContext(ToastContext)

  if (contextValue === null) {
    throw new Error('useToast must be used within ToastProvider.')
  }

  return contextValue
}
