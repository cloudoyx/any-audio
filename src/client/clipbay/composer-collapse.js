import { h, useEffect, useState, S } from '../ui.js'
import { tr } from './copy.js'

export const COMPOSER_COLLAPSED_ATTR = 'data-composer-collapsed'

export function canCollapseComposer({ doc, variant } = {}) {
  if (variant && variant !== 'main') return false
  const target = doc ?? (typeof document !== 'undefined' ? document : null)
  if (!target?.querySelector) return false
  const seat = target.querySelector('[data-composer-seat]')
  if (!seat) return false
  const content = seat.closest?.('[data-conversation-content]') ?? null
  if (content && content.getAttribute('data-conversation-variant') === 'embedded') return false
  return true
}

export function composerFillBounds({ doc, scroller } = {}) {
  const target = doc ?? (typeof document !== 'undefined' ? document : null)
  const seat = target?.querySelector?.('[data-composer-seat]')
  if (!seat) return null
  const content = scroller ?? seat.closest?.('[data-conversation-content]') ?? seat.parentElement
  const box = content?.getBoundingClientRect?.() ?? seat.getBoundingClientRect()
  if (!(box.width > 0) || !(box.height > 0)) return null
  const header = content?.querySelector?.('[data-conversation-header]')
  const headerBottom = header?.getBoundingClientRect?.().bottom
  const top = Number.isFinite(headerBottom) && headerBottom > box.top && headerBottom < box.bottom
    ? Math.round(headerBottom)
    : Math.round(box.top)
  return {
    left: Math.round(box.left),
    top,
    width: Math.round(box.width),
    height: Math.max(0, Math.round(box.bottom) - top),
  }
}

export function collapsedRootStyle(base, bounds, collapsed) {
  if (!collapsed || !bounds) return base
  return {
    ...base,
    position: 'fixed',
    left: bounds.left,
    top: bounds.top,
    width: bounds.width,
    height: bounds.height,
    zIndex: 12,
    margin: 0,
    paddingBottom: 0,
    background: 'var(--dsw-alias-bg-base, var(--dsw-specific-input-major, #15181e))',
    overflow: 'hidden',
  }
}

export function useComposerCollapse(enabled, { doc } = {}) {
  const supported = enabled !== false && canCollapseComposer({ doc })
  const [collapsed, setCollapsed] = useState(false)
  const [bounds, setBounds] = useState(null)
  const active = supported && collapsed

  useEffect(() => {
    if (!active) return undefined
    const target = doc ?? document
    const update = () => {
      const next = composerFillBounds({ doc: target })
      if (!next) {
        setCollapsed(false)
        setBounds(null)
        return
      }
      setBounds((prev) => (
        prev && prev.left === next.left && prev.top === next.top && prev.width === next.width && prev.height === next.height
          ? prev
          : next
      ))
    }
    update()
    const seat = target.querySelector('[data-composer-seat]')
    const content = seat?.closest?.('[data-conversation-content]') ?? null
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null
    observer?.observe(seat)
    if (content) observer?.observe(content)
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [active, doc])

  return { supported, collapsed: active, setCollapsed, bounds: active ? bounds : null }
}

export function ComposerCollapseButton({ collapsed, onToggle, supported = true }) {
  if (!supported || typeof onToggle !== 'function') return null
  return h('button', {
    type: 'button',
    onClick: onToggle,
    'data-any-audio-composer-toggle': collapsed ? 'expand' : 'collapse',
    'aria-pressed': collapsed ? 'true' : 'false',
    title: collapsed ? tr('展开输入框，恢复底部输入区', 'Expand the chat box at the bottom') : tr('收起输入框，占满会话区', 'Collapse the chat box to fill the session area'),
    style: { ...S.btn(), padding: '4px 8px', whiteSpace: 'nowrap', flex: '0 0 auto' },
  }, collapsed ? tr('展开输入框', 'Expand input box') : tr('收起输入框', 'Collapse input box'))
}
