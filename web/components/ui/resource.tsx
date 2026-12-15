'use client';

// Shared building blocks for resource management screens (list → detail/modal).
// Plain React on the globals.css tokens; dialogs use the native <dialog> element.

import { useEffect, useRef, type ReactNode } from 'react';
import { Icon } from '@/components/layout/icons';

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

/** Dismissible inline notification (Cloudscape flashbar). */
export function Flash({ message, onDismiss }: { message: FlashMessage; onDismiss?: () => void }) {
  if (!message) return null;
  return (
    <div className={`status flash ${message.tone}`} role={message.tone === 'bad' ? 'alert' : 'status'}>
      <span>{message.text}</span>
      {onDismiss && (
        <button type="button" className="icon-button" aria-label="Dismiss message" onClick={onDismiss}>
          <Icon name="close" />
        </button>
      )}
    </div>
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

/** Right-hand split panel showing the selected resource. */
export function DetailPanel({
  title,
  subtitle,
  badge,
  onClose,
  children,
}: {
  title: string;
  subtitle?: ReactNode;
  badge?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <aside className="detail-panel" aria-label={`${title} details`}>
      <div className="detail-header">
        <div>
          <h2>{title}</h2>
          {subtitle && <p>{subtitle}</p>}
        </div>
        {badge}
        <button type="button" className="icon-button" aria-label="Close details" onClick={onClose}>
          <Icon name="close" />
        </button>
      </div>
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

const CONNECTION_LABELS: Record<string, string> = {
  online: 'Online',
  stale: 'Stale',
  offline: 'Offline',
  never_connected: 'Never connected',
};

export function ConnectionPill({ state }: { state?: string | null }) {
  const key = (state || 'never_connected').toLowerCase();
  return <span className={`status-pill ${key}`}>{CONNECTION_LABELS[key] ?? key.replaceAll('_', ' ')}</span>;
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
