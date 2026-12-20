'use client';

// Combined Command Tracking matching docs/design/Pulse Inventory.dc.html Section 3:
// - 1d: Inline requested / reported (compact cards, tiles, rows)
// - 1e: Lifecycle timeline (vertical stage progress in inspectors & panels)
// - 1f: Toast + persistent command log (global feedback & auditing)
//
// Core invariant: acceptance or transmission by TTS is NEVER shown as success.
// Only a matching reported state / signed device acknowledgment confirms a command.

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { Icon, type IconName } from '@/components/layout/icons';
import { formatAbsoluteTime, type CommandLifecycleState, type SignalTone } from './pulse-inventory';

export type TrackedCommand = {
  id: string;
  siteId: string;
  deviceId: string;
  deviceLabel: string;
  transport: 'lorawan' | 'ble';
  commandLabel: string;
  requestedValue: string;
  reportedValue: string;
  reportedAt?: string | null;
  actor: string;
  status: CommandLifecycleState;
  detail: string;
  fPort?: number | null;
  gatewayOrBridge?: string | null;
  requestedAt: string;
  queuedAt?: string | null;
  transmittedAt?: string | null;
  resolvedAt?: string | null;
  error?: string | null;
};

type CommandToast = {
  id: string;
  commandId: string;
  title: string;
  detail: string;
  tone: 'info' | 'ok' | 'warn' | 'err';
  href?: string;
};

type CommandContextValue = {
  commands: TrackedCommand[];
  recordCommand: (entry: Omit<TrackedCommand, 'id' | 'requestedAt'> & { id?: string; requestedAt?: string }) => TrackedCommand;
  updateCommand: (id: string, patch: Partial<TrackedCommand>) => void;
  cancelCommand: (id: string) => void;
  latestForDevice: (deviceId: string) => TrackedCommand | null;
  commandsForSite: (siteId?: string | null) => TrackedCommand[];
};

const STORAGE_KEY = 'pulse.commands.v1';
const MAX_COMMANDS = 100;

const CommandTrackingContext = createContext<CommandContextValue | null>(null);

const OUTCOME_META: Record<
  CommandLifecycleState,
  { label: string; icon: IconName; tone: SignalTone; badgeTone: 'info' | 'ok' | 'warn' | 'err' | 'neutral' }
> = {
  requested: { label: 'Requested', icon: 'pending', tone: 'info', badgeTone: 'info' },
  queued: { label: 'Queued · awaiting window', icon: 'time', tone: 'info', badgeTone: 'info' },
  transmitted: { label: 'Awaiting report', icon: 'pending', tone: 'info', badgeTone: 'info' },
  confirmed: { label: 'Confirmed', icon: 'checkFilled', tone: 'ok', badgeTone: 'ok' },
  mismatch: { label: 'Mismatch', icon: 'warning', tone: 'warn', badgeTone: 'warn' },
  outcome_unknown: { label: 'Outcome unknown', icon: 'unknown', tone: 'caution', badgeTone: 'warn' },
  failed: { label: 'Failed', icon: 'error', tone: 'err', badgeTone: 'err' },
  cancelled: { label: 'Cancelled', icon: 'closeOutline', tone: 'neutral', badgeTone: 'neutral' },
};

export function CommandTrackingProvider({ children }: { children: ReactNode }) {
  const [commands, setCommands] = useState<TrackedCommand[]>([]);
  const [toasts, setToasts] = useState<CommandToast[]>([]);

  useEffect(() => {
    try {
      const raw = window.sessionStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) setCommands(parsed.slice(0, MAX_COMMANDS));
      }
    } catch {
      // Ignore storage errors.
    }
  }, []);

  const persist = useCallback((next: TrackedCommand[]) => {
    try {
      window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(next.slice(0, MAX_COMMANDS)));
    } catch {
      // Ignore quota errors.
    }
  }, []);

  const pushToast = useCallback((toast: CommandToast) => {
    setToasts(prev => [...prev.slice(-3), toast]);
    window.setTimeout(() => {
      setToasts(prev => prev.filter(item => item.id !== toast.id));
    }, 9000);
  }, []);

  const recordCommand = useCallback(
    (entry: Omit<TrackedCommand, 'id' | 'requestedAt'> & { id?: string; requestedAt?: string }) => {
      const created: TrackedCommand = {
        ...entry,
        id: entry.id || `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        requestedAt: entry.requestedAt || new Date().toISOString(),
      };
      setCommands(prev => {
        const filtered = prev.filter(item => item.id !== created.id);
        const next = [created, ...filtered].slice(0, MAX_COMMANDS);
        persist(next);
        return next;
      });
      const isFailure = created.status === 'failed';
      pushToast({
        id: `toast-${created.id}-${Date.now()}`,
        commandId: created.id,
        title: isFailure
          ? `${created.commandLabel} failed for ${created.deviceLabel}`
          : `${created.commandLabel} queued for ${created.deviceLabel}`,
        detail: isFailure
          ? created.error || created.detail
          : 'Waiting for the device to report its state. You can leave this page.',
        tone: isFailure ? 'err' : 'info',
        href: `/sites/${encodeURIComponent(created.siteId)}/devices/${encodeURIComponent(created.deviceId)}`,
      });
      return created;
    },
    [persist, pushToast],
  );

  const updateCommand = useCallback(
    (id: string, patch: Partial<TrackedCommand>) => {
      setCommands(prev => {
        const next = prev.map(item => (item.id === id ? { ...item, ...patch } : item));
        persist(next);
        return next;
      });
    },
    [persist],
  );

  const cancelCommand = useCallback(
    (id: string) => {
      updateCommand(id, {
        status: 'cancelled',
        detail: 'Cancelled before device report confirmation',
        resolvedAt: new Date().toISOString(),
      });
    },
    [updateCommand],
  );

  const latestForDevice = useCallback(
    (deviceId: string) => commands.find(item => item.deviceId === deviceId) ?? null,
    [commands],
  );

  const commandsForSite = useCallback(
    (siteId?: string | null) => (siteId ? commands.filter(item => item.siteId === siteId) : commands),
    [commands],
  );

  const value = useMemo(
    () => ({ commands, recordCommand, updateCommand, cancelCommand, latestForDevice, commandsForSite }),
    [commands, recordCommand, updateCommand, cancelCommand, latestForDevice, commandsForSite],
  );

  return (
    <CommandTrackingContext.Provider value={value}>
      {children}
      {toasts.length > 0 && (
        <div className="pi-toast-stack" aria-live="polite" aria-label="Command notifications">
          {toasts.map(toast => {
            const icon: IconName =
              toast.tone === 'ok'
                ? 'checkFilled'
                : toast.tone === 'warn'
                  ? 'warning'
                  : toast.tone === 'err'
                    ? 'error'
                    : 'infoFilled';
            return (
              <article key={toast.id} className={`pi-toast ${toast.tone}`}>
                <Icon name={icon} size={20} className={`pi-tone-${toast.tone}`} />
                <div className="pi-toast-body">
                  <strong>{toast.title}</strong>
                  <p>{toast.detail}</p>
                  {toast.href && (
                    <Link href={toast.href} onClick={() => setToasts(prev => prev.filter(item => item.id !== toast.id))}>
                      View command
                    </Link>
                  )}
                </div>
                <button
                  type="button"
                  className="icon-button"
                  aria-label="Dismiss command notification"
                  onClick={() => setToasts(prev => prev.filter(item => item.id !== toast.id))}
                >
                  <Icon name="close" size={16} />
                </button>
              </article>
            );
          })}
        </div>
      )}
    </CommandTrackingContext.Provider>
  );
}

export function useCommandTracking(): CommandContextValue {
  const ctx = useContext(CommandTrackingContext);
  if (!ctx) {
    return {
      commands: [],
      recordCommand: entry => ({
        ...entry,
        id: entry.id || 'noop',
        requestedAt: entry.requestedAt || new Date().toISOString(),
      }),
      updateCommand: () => {},
      cancelCommand: () => {},
      latestForDevice: () => null,
      commandsForSite: () => [],
    };
  }
  return ctx;
}

/* ───────────────────────── 1d · Inline Requested / Reported Card ───────────────────────── */

export function CommandInlineCard({
  command,
  onCancel,
  onRetry,
}: {
  command: TrackedCommand;
  onCancel?: () => void;
  onRetry?: () => void;
}) {
  const meta = OUTCOME_META[command.status];
  const isPending = command.status === 'requested' || command.status === 'queued' || command.status === 'transmitted';
  const canRetry = command.status === 'failed' || command.status === 'outcome_unknown' || command.status === 'mismatch';

  return (
    <div className="pi-cmd-inline" role="status" aria-label={`Command status for ${command.deviceLabel}`}>
      <div className="pi-cmd-inline-head">
        <strong>{command.commandLabel}</strong>
        <span>{command.deviceLabel}</span>
      </div>
      <div className="pi-cmd-pair">
        <div className="pi-cmd-side">
          <span className="pi-cmd-side-label">Reported</span>
          <span className="pi-cmd-side-value">{command.reportedValue}</span>
          <span className="pi-cmd-side-meta">
            {command.reportedAt ? formatAbsoluteTime(command.reportedAt) : 'Awaiting device report'}
          </span>
        </div>
        <div className="pi-cmd-side">
          <span className="pi-cmd-side-label">Requested</span>
          <span className="pi-cmd-side-value requested">{command.requestedValue}</span>
          <span className="pi-cmd-side-meta">
            {formatAbsoluteTime(command.requestedAt)} by {command.actor}
          </span>
        </div>
      </div>
      <div className="pi-cmd-status-line">
        <Icon name={meta.icon} size={16} className={`pi-tone-${meta.tone}`} />
        <span>
          <strong>{meta.label}</strong>
          {command.detail ? ` · ${command.detail}` : ''}
        </span>
        {isPending && onCancel && (
          <button type="button" className="pi-filter-clear" onClick={onCancel}>
            Cancel
          </button>
        )}
        {canRetry && onRetry && (
          <button type="button" className="pi-filter-clear" onClick={onRetry}>
            Retry
          </button>
        )}
      </div>
    </div>
  );
}

/* ───────────────────────── 1e · Lifecycle Timeline ───────────────────────── */

type StageStatus = 'done' | 'current' | 'upcoming' | 'err' | 'warn';

export function CommandLifecycleTimeline({ command }: { command: TrackedCommand }) {
  const meta = OUTCOME_META[command.status];
  const s = command.status;

  const queuedDone = Boolean(command.queuedAt) || ['queued', 'transmitted', 'confirmed', 'mismatch', 'outcome_unknown'].includes(s);
  const txDone = Boolean(command.transmittedAt) || ['transmitted', 'confirmed', 'mismatch', 'outcome_unknown'].includes(s);
  const confirmed = s === 'confirmed';
  const failed = s === 'failed';
  const mismatch = s === 'mismatch';
  const unknown = s === 'outcome_unknown';
  const cancelled = s === 'cancelled';

  const stages: Array<{ title: string; detail: string; state: StageStatus }> = [
    {
      title: 'Requested',
      detail: `${formatAbsoluteTime(command.requestedAt)} · ${command.actor} · Pulse`,
      state: 'done',
    },
    {
      title: command.transport === 'ble' ? 'Queued for intermediate gateway' : 'Queued in TTS',
      detail: command.queuedAt
        ? `${formatAbsoluteTime(command.queuedAt)} · ${
            command.transport === 'ble'
              ? `bridge ${command.gatewayOrBridge || 'assigned'}`
              : `downlink queued${command.fPort ? `, FPort ${command.fPort}` : ''}`
          }`
        : failed
          ? command.error || 'Rejected before queueing'
          : 'Pending queue handoff',
      state: failed && !command.queuedAt ? 'err' : queuedDone ? 'done' : s === 'requested' ? 'current' : 'upcoming',
    },
    {
      title: 'Transmitted',
      detail: command.transmittedAt
        ? `${formatAbsoluteTime(command.transmittedAt)}${command.gatewayOrBridge ? ` · via ${command.gatewayOrBridge}` : ''} · not proof of execution`
        : 'Waits for Class A / wake receive window · not proof of execution',
      state: txDone ? 'done' : s === 'queued' ? 'current' : 'upcoming',
    },
    {
      title: 'Awaiting device report',
      detail: confirmed
        ? 'Matching device report received'
        : mismatch
          ? `Device reported "${command.reportedValue}" instead of "${command.requestedValue}"`
          : unknown
            ? 'No confirmation within expected uplink window — check on site or retry'
            : cancelled
              ? 'Withdrawn or superseded by a newer command'
              : 'Expected within one uplink interval',
      state: confirmed
        ? 'done'
        : mismatch
          ? 'warn'
          : unknown || failed
            ? 'err'
            : s === 'transmitted' || s === 'queued'
              ? 'current'
              : 'upcoming',
    },
    {
      title: 'Confirmed by reported state',
      detail: confirmed
        ? `${command.resolvedAt ? `${formatAbsoluteTime(command.resolvedAt)} · ` : ''}Reported ${command.reportedValue}`
        : '—',
      state: confirmed ? 'done' : 'upcoming',
    },
  ];

  return (
    <div className="pi-cmd-timeline" aria-label={`Command lifecycle for ${command.deviceLabel}`}>
      <div className="pi-cmd-timeline-head">
        <strong>
          {command.commandLabel} · {command.deviceLabel}
        </strong>
        <span className={`pi-cmd-badge ${meta.badgeTone}`}>{meta.label}</span>
      </div>
      <div className="pi-cmd-steps">
        {stages.map((stage, idx) => {
          const isLast = idx === stages.length - 1;
          const icon: IconName =
            stage.state === 'done'
              ? 'check'
              : stage.state === 'current'
                ? 'incomplete'
                : stage.state === 'err'
                  ? 'warningFilled'
                  : stage.state === 'warn'
                    ? 'warning'
                    : 'circleDash';
          const iconClass =
            stage.state === 'done' || stage.state === 'current'
              ? 'pi-tone-info'
              : stage.state === 'err'
                ? 'pi-tone-err'
                : stage.state === 'warn'
                  ? 'pi-tone-warn'
                  : 'pi-tone-muted';
          return (
            <div key={stage.title} style={{ display: 'contents' }}>
              <div className="pi-cmd-rail">
                <Icon name={icon} size={16} className={iconClass} />
                {!isLast && <div className={`pi-cmd-line${stage.state === 'done' ? ' done' : ''}`} />}
              </div>
              <div className="pi-cmd-step-content">
                <span
                  className={`pi-cmd-step-title${
                    stage.state === 'current' ? ' current' : stage.state === 'upcoming' ? ' upcoming' : ''
                  }`}
                >
                  {stage.title}
                </span>
                <span className="pi-cmd-step-meta">{stage.detail}</span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* ───────────────────────── 1f · Persistent Command Log Table ───────────────────────── */

export function CommandLogTable({
  commands,
  scopeLabel,
  emptyText = 'No commands sent in this session yet. Downlinks queued to devices appear here with live confirmation status.',
  onSelect,
}: {
  commands: TrackedCommand[];
  scopeLabel?: string;
  emptyText?: string;
  onSelect?: (command: TrackedCommand) => void;
}) {
  return (
    <section className="pi-cmd-log" aria-label="Command log">
      <div className="pi-cmd-log-head">
        <h3>Command log</h3>
        {scopeLabel && <span>{scopeLabel}</span>}
      </div>
      <div className="table-wrap" style={{ border: 0 }}>
        <table>
          <thead>
            <tr>
              <th>Device</th>
              <th>Command</th>
              <th>Outcome</th>
              <th className="num">Time</th>
            </tr>
          </thead>
          <tbody>
            {!commands.length ? (
              <tr className="empty-row">
                <td colSpan={4}>{emptyText}</td>
              </tr>
            ) : (
              commands.map(cmd => {
                const meta = OUTCOME_META[cmd.status];
                return (
                  <tr
                    key={cmd.id}
                    className={onSelect ? 'clickable' : undefined}
                    onClick={onSelect ? () => onSelect(cmd) : undefined}
                  >
                    <td>
                      <Link
                        href={`/sites/${encodeURIComponent(cmd.siteId)}/devices/${encodeURIComponent(cmd.deviceId)}`}
                        onClick={e => e.stopPropagation()}
                      >
                        {cmd.deviceLabel}
                      </Link>
                    </td>
                    <td>{cmd.commandLabel}</td>
                    <td>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        <Icon name={meta.icon} size={16} className={`pi-tone-${meta.tone}`} />
                        <span>
                          {meta.label}
                          {cmd.status === 'confirmed' && cmd.reportedValue ? ` · ${cmd.reportedValue}` : ''}
                          {cmd.status === 'failed' && cmd.error ? ` · ${cmd.error}` : ''}
                        </span>
                      </span>
                    </td>
                    <td className="num muted">{formatAbsoluteTime(cmd.requestedAt) || '—'}</td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
