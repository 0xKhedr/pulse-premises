'use client';

// Shared visual components matching docs/design/Pulse Inventory.dc.html
// Built on Carbon White & Gray 100 tokens with Status Language 1b (Condition first).

import type { ReactNode } from 'react';
import { Icon, type IconName } from '@/components/layout/icons';

/* ───────────────────────── Status Matrix Types ───────────────────────── */

export type ConnectivityState = 'online' | 'intermittent' | 'offline' | 'never_seen' | 'unknown';
export type FreshnessState = 'current' | 'stale' | 'unavailable' | 'unknown';
export type HealthState = 'normal' | 'warning' | 'fault' | 'unknown';
export type OperatingState = 'reported' | 'transitioning' | 'differs' | 'not_reported';
export type CommandLifecycleState =
  | 'requested'
  | 'queued'
  | 'transmitted'
  | 'confirmed'
  | 'mismatch'
  | 'outcome_unknown'
  | 'failed'
  | 'cancelled';

export type SignalTone = 'ok' | 'warn' | 'caution' | 'err' | 'info' | 'neutral' | 'muted';

export type DimensionSignal = {
  dimension: 'Connectivity' | 'Data freshness' | 'Health' | 'Operating state';
  icon: IconName;
  tone: SignalTone;
  label: string;
  tooltip: string;
};

export type EvaluatedResourceStatus = {
  connectivity: ConnectivityState;
  freshness: FreshnessState;
  health: HealthState;
  operating: OperatingState;
  headline: string;
  detail: string;
  emphasis: boolean;
  leadIcon: IconName | null;
  leadTone: SignalTone;
  signals: [DimensionSignal, DimensionSignal, DimensionSignal, DimensionSignal];
};

export type ResourceStatusInput = {
  connectionState?: string | null;
  lastSeenAt?: string | null;
  lastSeenAgeSeconds?: number | null;
  staleAfterSeconds?: number | null;
  offlineAfterSeconds?: number | null;
  alarmActive?: boolean | number | string | null;
  alarmSeverity?: string | null;
  alarmMessage?: string | null;
  operatingLabel?: string | null;
  pendingCommandLabel?: string | null;
  hasData?: boolean;
  liveInterrupted?: boolean;
  formatterPending?: boolean;
};

/* ───────────────────────── Helpers ───────────────────────── */

export function formatDurationCompact(seconds?: number | null): string {
  if (seconds == null || !Number.isFinite(seconds)) return '';
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86400) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} d`;
}

export function formatAbsoluteTime(iso?: string | null): string {
  if (!iso) return '';
  const text = String(iso).replace(' ', 'T');
  const parsed = new Date(/(Z|[+-]\d\d:\d\d)$/i.test(text) ? text : `${text}Z`);
  if (Number.isNaN(parsed.getTime())) return '';
  return parsed.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function resolveAgeSeconds(lastSeenAt?: string | null, lastSeenAgeSeconds?: number | null): number | null {
  if (lastSeenAgeSeconds != null && Number.isFinite(lastSeenAgeSeconds)) {
    return Math.max(0, lastSeenAgeSeconds);
  }
  if (!lastSeenAt) return null;
  const text = String(lastSeenAt).replace(' ', 'T');
  const ms = Date.parse(/(Z|[+-]\d\d:\d\d)$/i.test(text) ? text : `${text}Z`);
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, (Date.now() - ms) / 1000);
}

/**
 * Evaluates the five Pulse status dimensions independently (never merged into one color)
 * and produces the 1b Condition-first sentence + 4-icon signal strip.
 */
export function evaluateResourceStatus(input: ResourceStatusInput): EvaluatedResourceStatus {
  const rawConn = (input.connectionState || '').toLowerCase();
  const ageSec = resolveAgeSeconds(input.lastSeenAt, input.lastSeenAgeSeconds);
  const ageText = ageSec != null ? formatDurationCompact(ageSec) : '';
  const expectedText = input.staleAfterSeconds ? formatDurationCompact(input.staleAfterSeconds) : '';

  // 1. Connectivity dimension
  let connectivity: ConnectivityState = 'never_seen';
  if (input.liveInterrupted) {
    connectivity = 'unknown';
  } else if (rawConn === 'offline') {
    connectivity = 'offline';
  } else if (rawConn === 'intermittent') {
    connectivity = 'intermittent';
  } else if (rawConn === 'online' || rawConn === 'stale' || rawConn === 'alarm') {
    connectivity = 'online';
  } else if (rawConn === 'unknown') {
    connectivity = 'unknown';
  } else if (rawConn === 'never_connected' || rawConn === 'never_seen' || !rawConn) {
    connectivity = ageSec != null ? 'online' : 'never_seen';
  }

  // 2. Data freshness dimension
  let freshness: FreshnessState = 'unknown';
  if (input.liveInterrupted) {
    freshness = 'unknown';
  } else if (connectivity === 'never_seen') {
    freshness = 'unknown';
  } else if (connectivity === 'offline') {
    freshness = input.hasData === false ? 'unavailable' : 'stale';
  } else if (rawConn === 'stale' || (ageSec != null && input.staleAfterSeconds && ageSec > input.staleAfterSeconds)) {
    freshness = 'stale';
  } else if (input.hasData === false) {
    freshness = 'unavailable';
  } else if (ageSec != null || connectivity === 'online') {
    freshness = 'current';
  }

  // 3. Health dimension
  const hasAlarm =
    input.alarmActive === true ||
    input.alarmActive === 1 ||
    input.alarmActive === '1' ||
    input.alarmActive === 'true' ||
    rawConn === 'alarm';
  const severity = (input.alarmSeverity || '').toLowerCase();
  let health: HealthState = 'normal';
  if (connectivity === 'offline' || connectivity === 'never_seen' || connectivity === 'unknown') {
    health = 'unknown';
  } else if (hasAlarm) {
    health = severity === 'critical' || severity === 'fault' || severity === 'error' ? 'fault' : 'warning';
  } else if (freshness === 'unavailable') {
    health = 'unknown';
  } else {
    health = 'normal';
  }

  // 4. Operating state / pending command
  let operating: OperatingState = 'not_reported';
  if (input.pendingCommandLabel) {
    operating = 'differs';
  } else if (input.operatingLabel) {
    operating = 'reported';
  }

  // Build individual dimension signals
  const connSignal: DimensionSignal =
    connectivity === 'online'
      ? { dimension: 'Connectivity', icon: 'signal', tone: 'ok', label: 'Online', tooltip: 'Connectivity: Online — messages arriving within expected interval' }
      : connectivity === 'intermittent'
        ? { dimension: 'Connectivity', icon: 'signal', tone: 'caution', label: 'Intermittent', tooltip: 'Connectivity: Intermittent — some expected messages are missing' }
        : connectivity === 'offline'
          ? { dimension: 'Connectivity', icon: 'signalOff', tone: 'err', label: ageText ? `Offline ${ageText}` : 'Offline', tooltip: `Connectivity: Offline${ageText ? ` for ${ageText}` : ''} — no contact beyond expected interval` }
          : connectivity === 'never_seen'
            ? { dimension: 'Connectivity', icon: 'circleDash', tone: 'neutral', label: 'Never seen', tooltip: 'Connectivity: Never seen — registered, no traffic received yet' }
            : { dimension: 'Connectivity', icon: 'unknown', tone: 'neutral', label: 'Unknown', tooltip: 'Connectivity: Unknown — Pulse cannot determine reachability' };

  const freshSignal: DimensionSignal =
    freshness === 'current'
      ? { dimension: 'Data freshness', icon: 'check', tone: 'ok', label: ageText ? `Updated ${ageText} ago` : 'Current', tooltip: `Data freshness: Current${ageText ? ` (updated ${ageText} ago)` : ''}` }
      : freshness === 'stale'
        ? { dimension: 'Data freshness', icon: 'time', tone: 'caution', label: ageText ? `Stale ${ageText}` : 'Stale', tooltip: `Data freshness: Stale${ageText ? ` (${ageText} old)` : ''}${expectedText ? ` · expected every ${expectedText}` : ''}` }
        : freshness === 'unavailable'
          ? { dimension: 'Data freshness', icon: 'misuse', tone: 'neutral', label: 'Unavailable', tooltip: 'Data freshness: Unavailable — no current values' }
          : { dimension: 'Data freshness', icon: connectivity === 'never_seen' ? 'circleDash' : 'unknownOutline', tone: 'neutral', label: 'Unknown', tooltip: 'Data freshness: Unknown — no sample received yet' };

  const healthSignal: DimensionSignal =
    health === 'normal'
      ? { dimension: 'Health', icon: 'checkFilled', tone: 'ok', label: 'Normal', tooltip: 'Health: Normal — within thresholds, no fault reported' }
      : health === 'warning'
        ? { dimension: 'Health', icon: 'warning', tone: 'warn', label: input.alarmMessage || 'Warning', tooltip: `Health: Warning — ${input.alarmMessage || 'deviation needs attention'}` }
        : health === 'fault'
          ? { dimension: 'Health', icon: 'error', tone: 'err', label: input.alarmMessage || 'Fault', tooltip: `Health: Fault — ${input.alarmMessage || 'device fault or critical threshold'}` }
          : { dimension: 'Health', icon: 'unknown', tone: 'neutral', label: 'Unknown', tooltip: 'Health: Unknown — not enough current data to judge' };

  const stateSignal: DimensionSignal =
    operating === 'differs'
      ? { dimension: 'Operating state', icon: 'pending', tone: 'info', label: input.pendingCommandLabel || 'Command pending', tooltip: `State: ${input.pendingCommandLabel || 'Command pending'} — awaiting device report` }
      : operating === 'reported'
        ? { dimension: 'Operating state', icon: 'circleFilled', tone: 'muted', label: input.operatingLabel || 'Running', tooltip: `Operating state: ${input.operatingLabel || 'Reported'}` }
        : connectivity === 'offline'
          ? { dimension: 'Operating state', icon: 'unknown', tone: 'neutral', label: 'Unknown', tooltip: 'Operating state: Unknown while offline' }
          : { dimension: 'Operating state', icon: 'circleDash', tone: 'neutral', label: 'Not reported', tooltip: 'Operating state: No state field reported' };

  // Build plain-language 1b Condition headline + detail
  let headline = 'Operating normally';
  let detail = ageText ? `Updated ${ageText} ago` : 'Live telemetry current';
  let emphasis = false;
  let leadIcon: IconName | null = null;
  let leadTone: SignalTone = 'neutral';

  if (connectivity === 'offline') {
    headline = ageText ? `Not reachable for ${ageText}` : 'Not reachable';
    detail = 'No current values · condition unknown';
    emphasis = true;
    leadIcon = 'error';
    leadTone = 'err';
  } else if (health === 'fault') {
    headline = input.alarmMessage || 'Fault reported';
    detail =
      freshness === 'stale' && ageText
        ? `Last reading ${ageText} old — newer data may differ`
        : ageText
          ? `Connected · updated ${ageText} ago`
          : 'Requires immediate attention';
    emphasis = true;
    leadIcon = 'error';
    leadTone = 'err';
  } else if (health === 'warning') {
    headline = input.alarmMessage || 'Outside threshold';
    detail =
      freshness === 'stale' && ageText
        ? `Last reading ${ageText} old — newer data may differ`
        : ageText
          ? `Connected · updated ${ageText} ago`
          : 'Needs attention soon';
    emphasis = true;
    leadIcon = 'warning';
    leadTone = 'warn';
  } else if (operating === 'differs' && input.pendingCommandLabel) {
    headline = input.pendingCommandLabel;
    detail = 'Awaiting device report';
    emphasis = false;
    leadIcon = 'pending';
    leadTone = 'info';
  } else if (connectivity === 'never_seen') {
    headline = 'Waiting for first report';
    detail = 'Registered · no traffic received yet';
    emphasis = false;
    leadIcon = 'circleDash';
    leadTone = 'neutral';
  } else if (connectivity === 'unknown') {
    headline = 'Connectivity unknown';
    detail = 'Live updates interrupted · reconnecting';
    emphasis = false;
    leadIcon = 'unknown';
    leadTone = 'neutral';
  } else if (freshness === 'stale') {
    headline = ageText ? `Last reading ${ageText} old` : 'Data stale';
    detail = expectedText ? `Connected · expected every ${expectedText}` : 'Connected · last known value kept';
    emphasis = false;
    leadIcon = 'time';
    leadTone = 'caution';
  } else if (input.formatterPending) {
    headline = 'Decoder sync pending';
    detail = ageText ? `Updated ${ageText} ago · sync decoder to decode readings` : 'Profile saved · retry decoder sync';
    emphasis = false;
    leadIcon = 'warning';
    leadTone = 'warn';
  } else {
    headline = input.operatingLabel ? `${input.operatingLabel} normally` : 'Operating normally';
    detail = ageText ? `Updated ${ageText} ago` : 'Connected · data current';
  }

  return {
    connectivity,
    freshness,
    health,
    operating,
    headline,
    detail,
    emphasis,
    leadIcon,
    leadTone,
    signals: [connSignal, freshSignal, healthSignal, stateSignal],
  };
}

/* ───────────────────────── Technology Tag ───────────────────────── */

export type TechnologyKind = 'lorawan' | 'ble' | 'ble_bridge' | 'gateway';

const TECH_LABELS: Record<TechnologyKind, string> = {
  lorawan: 'LoRaWAN',
  ble: 'BLE',
  ble_bridge: 'Intermediate gateway',
  gateway: 'Physical gateway',
};

export function resolveTechnology(transport?: string | null, role?: string | null): TechnologyKind {
  if (role === 'ble_bridge') return 'ble_bridge';
  if (role === 'gateway' || transport === 'gateway') return 'gateway';
  if ((transport || '').toLowerCase() === 'ble') return 'ble';
  return 'lorawan';
}

export function TechnologyTag({
  kind,
  size = 'md',
}: {
  kind: TechnologyKind;
  size?: 'sm' | 'md';
}) {
  return <span className={`pi-tech-tag ${kind}${size === 'sm' ? ' sm' : ''}`}>{TECH_LABELS[kind]}</span>;
}

/* ───────────────────────── Resource Identity ───────────────────────── */

export function ResourceIdentity({
  name,
  technology,
  location,
  identifier,
  via,
  size = 'md',
}: {
  name: ReactNode;
  technology?: TechnologyKind | null;
  location?: string | null;
  identifier?: string | null;
  via?: string | null;
  size?: 'md' | 'lg';
}) {
  const codeLine = [identifier, via ? `via ${via}` : null].filter(Boolean).join(' · ');
  return (
    <div className={`pi-identity${size === 'lg' ? ' lg' : ''}`}>
      <div className="pi-identity-top">
        <span className="pi-identity-name">{name}</span>
        {technology && <TechnologyTag kind={technology} size="sm" />}
      </div>
      {location && <span className="pi-identity-place">{location}</span>}
      {codeLine && <span className="pi-identity-code">{codeLine}</span>}
    </div>
  );
}

/* ───────────────────────── 1b Condition First & Signal Strip ───────────────────────── */

/** Table rows use 16px lead icons; inspectors and detail panels use 20px (1g). */
export function ConditionCell({ status, size = 16 }: { status: EvaluatedResourceStatus; size?: 16 | 20 }) {
  return (
    <div className={`pi-condition${size === 20 ? ' lg' : ''}`}>
      {status.leadIcon && (
        <span className={`pi-condition-icon pi-tone-${status.leadTone}`}>
          <Icon name={status.leadIcon} size={size} />
        </span>
      )}
      <div className="pi-condition-body">
        <span className={`pi-condition-headline${status.emphasis ? ' emphasized' : ''}`}>{status.headline}</span>
        <span className="pi-condition-detail">{status.detail}</span>
      </div>
    </div>
  );
}

export function SignalStrip({ signals }: { signals: EvaluatedResourceStatus['signals'] }) {
  return (
    <span className="pi-signals" aria-label="Status signals: connectivity, data freshness, health, operating state">
      {signals.map(sig => (
        <span
          key={sig.dimension}
          className={`pi-signal-dot pi-tone-${sig.tone}`}
          title={sig.tooltip}
          aria-label={sig.tooltip}
        >
          <Icon name={sig.icon} size={16} />
        </span>
      ))}
    </span>
  );
}

/* ───────────────────────── Freshness Stamp ───────────────────────── */

export function FreshnessStamp({
  freshness,
  lastSeenAt,
  ageSeconds,
  expectedIntervalSeconds,
  reason,
}: {
  freshness: FreshnessState;
  lastSeenAt?: string | null;
  ageSeconds?: number | null;
  expectedIntervalSeconds?: number | null;
  reason?: string | null;
}) {
  const resolvedAge = resolveAgeSeconds(lastSeenAt, ageSeconds);
  const ageText = resolvedAge != null ? formatDurationCompact(resolvedAge) : '';
  const absTime = formatAbsoluteTime(lastSeenAt);
  const expectedText = expectedIntervalSeconds ? formatDurationCompact(expectedIntervalSeconds) : '';

  if (freshness === 'current') {
    const label = ageText ? `Updated ${ageText} ago` : 'Updated recently';
    return (
      <span className="pi-freshness" title={absTime ? `Received at ${absTime}` : label}>
        <Icon name="check" size={14} className="pi-tone-ok" />
        <span>
          {label}
          {absTime ? ` · ${absTime}` : ''}
        </span>
      </span>
    );
  }
  if (freshness === 'stale') {
    const label = ageText ? `${ageText} old` : 'Stale reading';
    return (
      <span className="pi-freshness prominent" title={absTime ? `Last received at ${absTime}` : label}>
        <Icon name="time" size={14} className="pi-tone-caution" />
        <span>
          {label}
          {expectedText ? ` · expected every ${expectedText}` : ''}
        </span>
      </span>
    );
  }
  if (freshness === 'unavailable') {
    return (
      <span className="pi-freshness prominent">
        <Icon name="misuse" size={14} className="pi-tone-neutral" />
        <span>{reason || 'No value · sensor reported unavailable'}</span>
      </span>
    );
  }
  return (
    <span className="pi-freshness prominent">
      <Icon name="unknownOutline" size={14} className="pi-tone-neutral" />
      <span>{reason || 'Unknown · no value received'}</span>
    </span>
  );
}

/* ───────────────────────── Measurement Tile (Freshness × Health) ───────────────────────── */

export function MeasurementTile({
  label,
  value,
  unit,
  freshness,
  health = 'normal',
  healthText,
  lastSeenAt,
  ageSeconds,
  expectedIntervalSeconds,
  flat = false,
}: {
  label: string;
  value: string;
  unit?: string | null;
  freshness: FreshnessState;
  health?: HealthState;
  healthText?: string | null;
  lastSeenAt?: string | null;
  ageSeconds?: number | null;
  expectedIntervalSeconds?: number | null;
  flat?: boolean;
}) {
  const isMutedValue = freshness !== 'current';
  const showHealth = health === 'warning' || health === 'fault';
  const uncertainHealth = showHealth && (freshness === 'unavailable' || freshness === 'unknown');
  const ageText = formatDurationCompact(resolveAgeSeconds(lastSeenAt, ageSeconds));

  const displayValue = freshness === 'unavailable' ? '—' : freshness === 'unknown' && value === '—' ? 'Unknown' : value;
  const displayUnit = freshness === 'unavailable' || displayValue === 'Unknown' || displayValue === '—' ? '' : unit || '';

  const healthIcon: IconName = uncertainHealth ? 'unknown' : health === 'fault' ? 'error' : 'warning';
  const healthTone: SignalTone = uncertainHealth ? 'neutral' : health === 'fault' ? 'err' : 'warn';

  const resolvedHealthText = showHealth
    ? uncertainHealth
      ? health === 'fault'
        ? `Last fault report: ${healthText || 'fault active'}`
        : `Last health: ${healthText || 'warning'} (may have changed)`
      : freshness === 'stale' && ageText
        ? `${healthText || 'Outside limit'} (as of ${ageText} ago)`
        : healthText || (health === 'fault' ? 'Fault active' : 'Outside threshold')
    : null;

  return (
    <div className={`pi-measurement-tile${flat ? ' flat' : ''}`}>
      <div className="pi-measurement-head">
        <span>{label}</span>
        {showHealth && <Icon name={healthIcon} size={16} className={`pi-tone-${healthTone}`} />}
      </div>
      <div className={`pi-measurement-value${isMutedValue ? ' muted' : ''}`}>
        <strong>{displayValue}</strong>
        {displayUnit && <span>{displayUnit}</span>}
      </div>
      {resolvedHealthText && <span className="pi-measurement-health">{resolvedHealthText}</span>}
      <div className="pi-measurement-foot">
        <FreshnessStamp
          freshness={freshness}
          lastSeenAt={lastSeenAt}
          ageSeconds={ageSeconds}
          expectedIntervalSeconds={expectedIntervalSeconds}
        />
      </div>
    </div>
  );
}

/* ───────────────────────── Connection Banner (InlineNotification) ───────────────────────── */

export type BannerTone = 'info' | 'warn' | 'err' | 'ok';

const BANNER_ICONS: Record<BannerTone, IconName> = {
  info: 'infoFilled',
  warn: 'warning',
  err: 'error',
  ok: 'checkFilled',
};

export function ConnectionBanner({
  tone,
  title,
  children,
  action,
  onDismiss,
}: {
  tone: BannerTone;
  title?: string;
  children: ReactNode;
  action?: ReactNode;
  onDismiss?: () => void;
}) {
  return (
    <div className={`pi-banner ${tone}`} role={tone === 'err' ? 'alert' : 'status'}>
      <Icon name={BANNER_ICONS[tone]} size={20} className={`pi-tone-${tone}`} />
      <div className="pi-banner-body">
        {title && <strong>{title}</strong>}
        <span>{children}</span>
      </div>
      {(action || onDismiss) && (
        <div className="pi-banner-actions">
          {action}
          {onDismiss && (
            <button type="button" className="icon-button" aria-label="Dismiss notification" onClick={onDismiss}>
              <Icon name="close" size={16} />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/* ───────────────────────── Inventory Filter Tags, Batch Bar & Pagination ───────────────────────── */

export type ActiveFilter = {
  key: string;
  label: string;
  onRemove: () => void;
};

export function ActiveFilterTags({ filters, onClearAll }: { filters: ActiveFilter[]; onClearAll?: () => void }) {
  if (!filters.length) return null;
  return (
    <div className="pi-filter-tags" aria-label="Active filters">
      {filters.map(filter => (
        <span key={filter.key} className="pi-filter-tag">
          <span>{filter.label}</span>
          <button type="button" aria-label={`Remove filter ${filter.label}`} onClick={filter.onRemove}>
            <Icon name="close" size={14} />
          </button>
        </span>
      ))}
      {onClearAll && filters.length > 1 && (
        <button type="button" className="pi-filter-clear" onClick={onClearAll}>
          Clear filters
        </button>
      )}
    </div>
  );
}

export function BatchActionBar({
  count,
  actions,
  onCancel,
  note,
}: {
  count: number;
  actions: Array<{ label: string; icon: IconName; onClick: () => void; disabled?: boolean }>;
  onCancel: () => void;
  note?: string;
}) {
  if (count <= 0) return null;
  return (
    <>
      <div className="pi-batch-bar" role="region" aria-label="Batch actions">
        <span className="pi-batch-count">
          {count} {count === 1 ? 'item' : 'items'} selected
        </span>
        {actions.map(act => (
          <button key={act.label} type="button" className="pi-batch-btn" disabled={act.disabled} onClick={act.onClick}>
            <span>{act.label}</span>
            <Icon name={act.icon} size={16} />
          </button>
        ))}
        <button type="button" className="pi-batch-btn pi-batch-cancel" onClick={onCancel}>
          Cancel
        </button>
      </div>
      {note && <div className="pi-batch-note">{note}</div>}
    </>
  );
}

export function InventoryPagination({
  total,
  page,
  pageSize,
  onPageChange,
  onPageSizeChange,
  pageSizes = [10, 25, 50, 100],
  noun = 'items',
}: {
  total: number;
  page: number;
  pageSize: number;
  onPageChange: (nextPage: number) => void;
  onPageSizeChange?: (nextSize: number) => void;
  pageSizes?: number[];
  noun?: string;
}) {
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const start = total === 0 ? 0 : (safePage - 1) * pageSize + 1;
  const end = Math.min(total, safePage * pageSize);

  return (
    <div className="pi-pagination" aria-label="Table pagination">
      <span>
        {total === 0 ? `0 ${noun}` : `${start}–${end} of ${total.toLocaleString()} ${noun}`}
      </span>
      <div className="pi-pagination-right">
        {onPageSizeChange && (
          <label className="pi-pagination-select">
            <span>Per page</span>
            <select
              aria-label="Items per page"
              value={pageSize}
              onChange={e => {
                onPageSizeChange(Number(e.target.value));
                onPageChange(1);
              }}
            >
              {pageSizes.map(size => (
                <option key={size} value={size}>
                  {size}
                </option>
              ))}
            </select>
          </label>
        )}
        <button
          type="button"
          className="pi-pagination-btn"
          aria-label="Previous page"
          disabled={safePage <= 1}
          onClick={() => onPageChange(safePage - 1)}
        >
          <Icon name="caretLeft" size={16} />
        </button>
        <button
          type="button"
          className="pi-pagination-btn"
          aria-label="Next page"
          disabled={safePage >= totalPages}
          onClick={() => onPageChange(safePage + 1)}
        >
          <Icon name="caretRight" size={16} />
        </button>
      </div>
    </div>
  );
}

/* ───────────────────────── Structured Workflow (ProgressIndicator) ───────────────────────── */

export type WorkflowStep = {
  id: string;
  label: string;
  status: 'complete' | 'current' | 'upcoming' | 'invalid';
};

export function WorkflowProgress({ steps }: { steps: WorkflowStep[] }) {
  return (
    <ol className="pi-workflow-steps" style={{ listStyle: 'none', margin: '0 0 24px', padding: 0 }}>
      {steps.map(step => {
        const icon: IconName =
          step.status === 'complete'
            ? 'check'
            : step.status === 'current'
              ? 'incomplete'
              : step.status === 'invalid'
                ? 'warningFilled'
                : 'circleDash';
        const iconClass =
          step.status === 'invalid'
            ? 'pi-tone-err'
            : step.status === 'complete' || step.status === 'current'
              ? 'pi-tone-info'
              : 'pi-tone-muted';
        return (
          <li key={step.id} className={`pi-workflow-step ${step.status}`} aria-current={step.status === 'current' ? 'step' : undefined}>
            <div className="pi-workflow-bar" />
            <span className="pi-workflow-label">
              <Icon name={icon} size={16} className={iconClass} />
              <span>{step.label}</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/* ───────────────────────── Page States (Loading / Empty / Error / No permission) ───────────────────────── */

export function LoadingState({ label = 'Loading', lines = 5 }: { label?: string; lines?: number }) {
  const widths = ['60%', '90%', '80%', '85%', '50%', '72%'];
  return (
    <div className="pi-state-card" role="status" aria-busy="true" aria-label={label}>
      <span className="pi-state-eyebrow">{label}</span>
      <div className="pi-skel-line title" />
      {Array.from({ length: lines }).map((_, idx) => (
        <div key={idx} className="pi-skel-line" style={{ width: widths[idx % widths.length] }} />
      ))}
    </div>
  );
}

export function EmptyState({
  icon = 'map',
  title,
  description,
  action,
}: {
  icon?: IconName;
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="pi-state-card">
      <span className="pi-state-eyebrow">Empty</span>
      <Icon name={icon} size={32} className="pi-tone-muted" />
      <h3 className="pi-state-title">{title}</h3>
      <p className="pi-state-desc">{description}</p>
      {action && <div className="pi-state-action">{action}</div>}
    </div>
  );
}

export function ErrorState({
  title,
  description,
  onRetry,
  retryLabel = 'Try again',
}: {
  title: string;
  description: string;
  onRetry?: () => void;
  retryLabel?: string;
}) {
  return (
    <div className="pi-state-card" role="alert">
      <span className="pi-state-eyebrow">Error</span>
      <Icon name="errorOutline" size={32} className="pi-tone-err" />
      <h3 className="pi-state-title">{title}</h3>
      <p className="pi-state-desc">{description}</p>
      {onRetry && (
        <div className="pi-state-action">
          <button type="button" className="secondary small" onClick={onRetry}>
            {retryLabel}
          </button>
        </div>
      )}
    </div>
  );
}

export function NoPermissionState({
  title,
  description,
  rightCode,
  action,
}: {
  title: string;
  description: string;
  rightCode?: string;
  action?: ReactNode;
}) {
  return (
    <div className="pi-state-card">
      <span className="pi-state-eyebrow">No permission</span>
      <Icon name="locked" size={32} className="pi-tone-muted" />
      <h3 className="pi-state-title">{title}</h3>
      <p className="pi-state-desc">{description}</p>
      {action && <div className="pi-state-action">{action}</div>}
      {rightCode && <span className="pi-state-right">{rightCode}</span>}
    </div>
  );
}
