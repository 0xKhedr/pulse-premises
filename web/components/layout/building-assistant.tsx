'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { pulse, requestJson } from '@/lib/api-client';
import { useSite } from './site-context';
import { Icon } from './icons';

type AssistantAction = {
  type: 'navigate' | 'api';
  label: string;
  url: string;
  method?: string;
  body?: unknown;
  confirm?: boolean;
};

type AssistantReply = {
  kind?: string;
  reply: string;
  source?: { title: string };
  actions?: AssistantAction[];
  suggestions?: string[];
  auto?: boolean;
};

type ChatEntry =
  | { id: string; role: 'user'; text: string }
  | { id: string; role: 'bot'; data: AssistantReply; notes?: Array<{ text: string; ok: boolean }> };

function renderInline(text: string) {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((part, i) => {
    if (part.startsWith('**') && part.endsWith('**')) return <strong key={i}>{part.slice(2, -2)}</strong>;
    if (part.startsWith('`') && part.endsWith('`')) return <code key={i}>{part.slice(1, -1)}</code>;
    return <span key={i}>{part}</span>;
  });
}

export default function BuildingAssistant({
  open: controlledOpen,
  onOpenChange,
}: {
  open?: boolean;
  onOpenChange?: (next: boolean) => void;
} = {}) {
  const router = useRouter();
  const pathname = usePathname() ?? '/admin';
  const { siteId } = useSite();
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const setOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const value = typeof next === 'function' ? next(open) : next;
      if (onOpenChange) onOpenChange(value);
      else setInternalOpen(value);
    },
    [onOpenChange, open],
  );
  const [expanded, setExpanded] = useState(false);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [messages, setMessages] = useState<ChatEntry[]>([
    {
      id: 'welcome',
      role: 'bot',
      data: {
        kind: 'help',
        reply: 'Hi! Ask me about live sensor readings, alarms, indoor trackers, energy statistics, or how to use any page.',
      },
    },
  ]);
  const [pendingConfirm, setPendingConfirm] = useState<{ msgId: string; action: AssistantAction } | null>(null);
  const logRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void requestJson<{ suggestions?: string[] }>(`${pulse('assistant', 'suggestions')}?page=${encodeURIComponent(pathname)}`)
      .then(data => setSuggestions(data.suggestions ?? []))
      .catch(() => {});
  }, [pathname]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && open) {
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, setOpen]);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [messages, open]);

  const ask = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed || busy) return;
      setInput('');
      setBusy(true);
      setMessages(prev => [...prev, { id: `u-${Date.now()}`, role: 'user', text: trimmed }]);
      try {
        const data = await requestJson<AssistantReply>(pulse('assistant', 'chat'), {
          method: 'POST',
          json: { message: trimmed, page: pathname, application_id: siteId },
        });
        setMessages(prev => [...prev, { id: `b-${Date.now()}`, role: 'bot', data }]);
        if (data.auto) {
          const nav = data.actions?.find(a => a.type === 'navigate');
          if (nav) setTimeout(() => router.push(nav.url), 500);
        }
      } catch (err) {
        setMessages(prev => [
          ...prev,
          { id: `e-${Date.now()}`, role: 'bot', data: { kind: 'error', reply: err instanceof Error ? err.message : 'Could not reach the assistant.' } },
        ]);
      } finally {
        setBusy(false);
      }
    },
    [busy, pathname, router, siteId],
  );

  async function runApiAction(msgId: string, action: AssistantAction) {
    setPendingConfirm(null);
    setBusy(true);
    try {
      await requestJson(action.url, { method: action.method || 'POST', json: action.body ?? {} });
      setMessages(prev =>
        prev.map(m =>
          m.id === msgId && m.role === 'bot'
            ? { ...m, notes: [...(m.notes ?? []), { text: `Done: ${action.label}`, ok: true }] }
            : m,
        ),
      );
    } catch (err) {
      setMessages(prev =>
        prev.map(m =>
          m.id === msgId && m.role === 'bot'
            ? { ...m, notes: [...(m.notes ?? []), { text: err instanceof Error ? err.message : 'Action failed.', ok: false }] }
            : m,
        ),
      );
    } finally {
      setBusy(false);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void ask(input);
  }

  if (!open) return null;

  return (
    <div className="assistant-fab-wrap">
      <section role="dialog" aria-label="Pulse Assistant" className={`assistant-dialog${expanded ? ' expanded' : ''}`}>
        <header style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '12px 16px', borderBottom: '1px solid var(--border)', background: 'var(--layer)' }}>
          <Icon name="help" size={20} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <strong style={{ display: 'block', fontSize: 14 }}>Pulse Assistant</strong>
            <span className="muted" style={{ fontSize: 12 }}>
              Live site data &amp; guided actions
            </span>
          </div>
          <button type="button" className="icon-button" title="Toggle size" aria-label="Toggle size" onClick={() => setExpanded(prev => !prev)}>
            <Icon name="layers" />
          </button>
          <button type="button" className="icon-button" title="Close (Esc)" aria-label="Close assistant" onClick={() => setOpen(false)}>
            <Icon name="close" />
          </button>
        </header>

        <div ref={logRef} role="log" aria-live="polite" style={{ flex: 1, overflowY: 'auto', padding: 16, display: 'grid', gap: 12, alignContent: 'start', background: 'var(--bg)' }}>
          {messages.map(msg =>
            msg.role === 'user' ? (
              <div key={msg.id} style={{ justifySelf: 'end', maxWidth: '85%', background: '#0f62fe', color: '#ffffff', padding: '12px 16px', fontSize: 14 }}>
                {msg.text}
              </div>
            ) : (
              <div key={msg.id} style={{ justifySelf: 'start', maxWidth: '92%', display: 'grid', gap: 8 }}>
                <div style={{ background: 'var(--layer)', border: '1px solid var(--border)', padding: '12px 16px', fontSize: 14, whiteSpace: 'pre-wrap' }}>
                  {msg.data.reply.split('\n').map((line, idx) => (
                    <div key={idx}>{renderInline(line)}</div>
                  ))}
                  {msg.data.source?.title && (
                    <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
                      Guide · {msg.data.source.title}
                    </div>
                  )}
                </div>
                {msg.data.actions && msg.data.actions.length > 0 && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {msg.data.actions.map((action, idx) => (
                      <button
                        key={idx}
                        type="button"
                        className={action.type === 'api' ? 'primary small' : 'secondary small'}
                        disabled={busy}
                        onClick={() => {
                          if (action.type === 'navigate') {
                            router.push(action.url);
                          } else if (action.confirm) {
                            setPendingConfirm({ msgId: msg.id, action });
                          } else {
                            void runApiAction(msg.id, action);
                          }
                        }}
                      >
                        {action.label}
                      </button>
                    ))}
                  </div>
                )}
                {pendingConfirm?.msgId === msg.id && (
                  <div className="pane-note" style={{ display: 'grid', gap: 8 }}>
                    <span>
                      Confirm: <strong>{pendingConfirm.action.label}</strong>?
                    </span>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button type="button" className="primary small" disabled={busy} onClick={() => void runApiAction(msg.id, pendingConfirm.action)}>
                        Confirm
                      </button>
                      <button type="button" className="secondary small" disabled={busy} onClick={() => setPendingConfirm(null)}>
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
                {msg.notes?.map((n, idx) => (
                  <div key={idx} className={`pane-note ${n.ok ? 'good' : 'bad'}`}>
                    {n.text}
                  </div>
                ))}
                {msg.data.suggestions && msg.data.suggestions.length > 0 && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {msg.data.suggestions.slice(0, 4).map(s => (
                      <button key={s} type="button" className="ghost small" style={{ border: '1px solid var(--border)', padding: '2px 10px', fontSize: 12 }} onClick={() => void ask(s)}>
                        {s}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ),
          )}
        </div>

        <footer style={{ borderTop: '1px solid var(--border)', padding: 12, display: 'grid', gap: 8, background: 'var(--layer)' }}>
          {suggestions.length > 0 && messages.length <= 1 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {suggestions.slice(0, 3).map(s => (
                <button key={s} type="button" className="ghost small" style={{ border: '1px solid var(--border)', padding: '2px 10px', fontSize: 12 }} onClick={() => void ask(s)}>
                  {s}
                </button>
              ))}
            </div>
          )}
          <form onSubmit={handleSubmit} style={{ display: 'flex', gap: 0 }}>
            <input
              type="text"
              maxLength={500}
              placeholder="Ask about sensors, alarms, trackers…"
              aria-label="Ask Pulse Assistant"
              value={input}
              disabled={busy}
              onChange={e => setInput(e.target.value)}
              style={{ flex: 1, background: 'var(--layer2)' }}
            />
            <button type="submit" className="primary" disabled={busy || !input.trim()}>
              {busy ? '…' : 'Send'}
            </button>
          </form>
        </footer>
      </section>
    </div>
  );
}
