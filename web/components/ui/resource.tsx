'use client';

// Shared building blocks for resource management screens (list → detail/modal).
// Plain React on the globals.css tokens; dialogs use the native <dialog> element.

import { useEffect, useRef, type ReactNode } from 'react';
import { Icon, type IconName } from '@/components/layout/icons';
import { ConnectionBanner, type BannerTone } from './pulse-inventory';

export type FlashMessage = { tone: 'good' | 'bad' | 'info' | 'warn'; text: string } | null;

/** Page title row: title, optional counter, description and actions on the right. */
export function PageHeader({
  title,
  count,
  description,
  actions,
}: {
  title: string;
  count?: number | null;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="page-heading">
      <div>
        <h1>
          {title}
          {count != null && <span className="heading-count">({count.toLocaleString()})</span>}
        </h1>
        {description && <p>{description}</p>}
      </div>
      {actions && <div className="heading-actions">{actions}</div>}
    </header>
  );
}

const FLASH_TONE_MAP: Record<'good' | 'bad' | 'info' | 'warn', BannerTone> = {
  good: 'ok',
  bad: 'err',
  info: 'info',
  warn: 'warn',
};

/** Dismissible Carbon inline notification banner (Pulse Inventory ConnectionBanner). */
export function Flash({ message, onDismiss }: { message: FlashMessage; onDismiss?: () => void }) {
  if (!message) return null;
  return (
    <ConnectionBanner tone={FLASH_TONE_MAP[message.tone]} onDismiss={onDismiss}>
      {message.text}
    </ConnectionBanner>
  );
}

/** Modal dialog on native <dialog>: focus trap, Escape and backdrop click close it. */
export function Modal({
  title,
  description,
  onClose,
  children,
  footer,
  wide = false,
}: {
  title: string;
  description?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => dialog?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className={`modal-dialog${wide ? ' wide' : ''}`}
      aria-labelledby="modalTitle"
      onCancel={event => {
        event.preventDefault();
        onClose();
      }}
      onClick={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="modal-header">
        <div>
          <h2 id="modalTitle">{title}</h2>
          {description && <p>{description}</p>}
        </div>
        <button type="button" className="icon-button" aria-label="Close" onClick={onClose}>
          <Icon name="close" />
        </button>
      </div>
      <div className="modal-body">{children}</div>
      {footer && <div className="modal-footer">{footer}</div>}
    </dialog>
  );
}

/** Right-hand Carbon Inspector side panel (matches Pulse Inventory SidePanel + Tabs). */
export function DetailPanel({
  eyebrow,
  title,
  subtitle,
  badge,
  tabs,
  activeTab,
  onTabChange,
  onClose,
  children,
}: {
  eyebrow?: ReactNode;
  title: string;
  subtitle?: ReactNode;
  badge?: ReactNode;
  tabs?: Array<{ key: string; label: string }>;
  activeTab?: string;
  onTabChange?: (key: string) => void;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <aside className="detail-panel" aria-label={`${title} details`}>
      <div className="detail-header" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 4 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
          <span className="inspector-eyebrow">{eyebrow || 'Resource inspector'}</span>
          <button type="button" className="icon-button" aria-label="Close details" onClick={onClose}>
            <Icon name="close" size={20} />
          </button>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <h2 className="inspector-title">{title}</h2>
          {badge}
        </div>
        {subtitle && <p className="inspector-subtitle" style={{ margin: 0 }}>{subtitle}</p>}
      </div>
      {tabs && tabs.length > 0 && onTabChange && (
        <div className="inspector-tabs" role="tablist" aria-label={`${title} sections`}>
          {tabs.map(t => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={activeTab === t.key}
              onClick={() => onTabChange(t.key)}
            >
              {t.label}
            </button>
          ))}
        </div>
      )}
      <div className="detail-body">{children}</div>
    </aside>
  );
}

export function DetailSection({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="detail-section">
      <div className="detail-section-title">
        <h3>{title}</h3>
        {actions}
      </div>
      {children}
    </section>
  );
}

/** Label/value pairs in a two-column grid. */
export function KeyValue({ items }: { items: Array<[string, ReactNode]> }) {
  return (
    <dl className="kv-grid">
      {items.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value ?? '—'}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Segmented filter with counts, e.g. All 12 · Online 9 · Offline 3. */
export function FilterChips<T extends string>({
  options,
  value,
  onChange,
  label,
}: {
  options: Array<{ key: T; label: string; count?: number }>;
  value: T;
  onChange: (key: T) => void;
  label: string;
}) {
  return (
    <div className="filter-chips" role="group" aria-label={label}>
      {options.map(option => (
        <button key={option.key} type="button" aria-pressed={value === option.key} onClick={() => onChange(option.key)}>
          {option.label}
          {option.count != null && <span>{option.count}</span>}
        </button>
      ))}
    </div>
  );
}

const CONNECTION_META: Record<string, { label: string; icon: IconName; tone: string }> = {
  online: { label: 'Online', icon: 'signal', tone: 'pi-tone-ok' },
  stale: { label: 'Stale', icon: 'time', tone: 'pi-tone-caution' },
  offline: { label: 'Offline', icon: 'signalOff', tone: 'pi-tone-err' },
  never_connected: { label: 'Never seen', icon: 'circleDash', tone: 'pi-tone-neutral' },
  never_seen: { label: 'Never seen', icon: 'circleDash', tone: 'pi-tone-neutral' },
  unknown: { label: 'Unknown', icon: 'unknown', tone: 'pi-tone-neutral' },
};

export function ConnectionPill({ state }: { state?: string | null }) {
  const key = (state || 'never_connected').toLowerCase();
  const meta = CONNECTION_META[key] ?? { label: key.replaceAll('_', ' '), icon: 'unknown' as IconName, tone: 'pi-tone-neutral' };
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
      <Icon name={meta.icon} size={16} className={meta.tone} />
      <span>{meta.label}</span>
    </span>
  );
}

export function EnabledPill({ enabled, on = 'Enabled', off = 'Disabled' }: { enabled: boolean; on?: string; off?: string }) {
  return <span className={`status-pill ${enabled ? 'online' : ''}`}>{enabled ? on : off}</span>;
}

/** Table body placeholder row spanning all columns. */
export function EmptyRow({ colSpan, children }: { colSpan: number; children: ReactNode }) {
  return (
    <tr className="empty-row">
      <td colSpan={colSpan}>{children}</td>
    </tr>
  );
}
