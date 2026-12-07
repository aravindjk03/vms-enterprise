/** Ask the assistant: questions about the user's sites, answered by Claude from data the user may see. */
import React, { useEffect, useRef, useState } from 'react';
import { Send, Sparkles, Trash2 } from 'lucide-react';
import { colors } from '@vms/ui/tokens';
import { apiRequest } from '../../api/client.js';
import { card, ErrorNote, PageHeader } from './LiveViews.js';
import { buttonStyle, describeError, inputStyle } from './service/shared.js';
import { Muted } from './common/forms.js';

interface Turn {
  question: string;
  answer: string;
  sources: Array<{ tool: string }>;
}

const SUGGESTIONS = [
  'Who is on site right now, per site?',
  'How many visits are waiting for approval?',
  'Compare gate refusals this week with last week.',
  'Which documents expire in the next 30 days?',
  'Are any deliveries held or overdue at the material gate?',
];

const SOURCE_LABEL: Record<string, string> = {
  operations_overview: 'today’s overview',
  activity_trends: 'activity trends',
  people_on_site: 'people on site',
  list_sites: 'sites',
  list_visits: 'visits',
  gate_events: 'gate activity',
  gate_barriers: 'gates',
  material_entries: 'material register',
  material_attention: 'material alerts',
  contractor_attendance: 'contractor attendance',
  service_requests: 'service requests',
  expiring_documents: 'documents',
  my_tasks: 'your tasks',
  emissions_summary: 'emissions',
};

const STORE = 'vms.assistant.turns';

export const AssistantView: React.FC = () => {
  const [status, setStatus] = useState<{ enabled: boolean; model: string | null } | null>(null);
  const [turns, setTurns] = useState<Turn[]>(() => {
    try {
      return JSON.parse(sessionStorage.getItem(STORE) ?? '[]') as Turn[];
    } catch {
      return [];
    }
  });
  const [question, setQuestion] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    apiRequest<{ enabled: boolean; model: string | null }>('/api/v1/assistant')
      .then(setStatus)
      .catch(err => setError(describeError(err)));
  }, []);
  useEffect(() => {
    sessionStorage.setItem(STORE, JSON.stringify(turns.slice(-20)));
    end.current?.scrollIntoView({ block: 'end', behavior: 'smooth' });
  }, [turns, busy]);

  const ask = async (q: string) => {
    const text = q.trim();
    if (text.length < 3 || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await apiRequest<{ answer: string; sources: Array<{ tool: string }> }>('/api/v1/assistant/ask', {
        method: 'POST',
        body: { question: text, history: turns.slice(-4).map(t => ({ question: t.question.slice(0, 1000), answer: t.answer.slice(0, 4000) })) },
      });
      setTurns(t => [...t, { question: text, answer: r.answer, sources: r.sources }]);
      setQuestion('');
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <PageHeader
        title="Ask the assistant"
        subtitle="Ask about visits, gates, deliveries, contractors and documents at your sites. Answers come from live data you are allowed to see. The assistant only reads; it cannot approve or change anything."
        actions={
          turns.length ? (
            <button type="button" style={buttonStyle()} onClick={() => setTurns([])}>
              <Trash2 size={14} /> Clear
            </button>
          ) : undefined
        }
      />
      {status && !status.enabled && (
        <div style={{ ...card, padding: '16px 18px', marginBottom: 16, color: colors.slate[700] }}>
          The assistant is not switched on for this installation. An administrator enables it by setting <code>ANTHROPIC_API_KEY</code> on the server.
        </div>
      )}
      <div style={{ display: 'grid', gap: 12, marginBottom: 16 }}>
        {turns.length === 0 && status?.enabled && (
          <div style={{ ...card, padding: '16px 18px' }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', fontWeight: 600, marginBottom: 10, color: colors.slate[800] }}>
              <Sparkles size={16} /> Try asking
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {SUGGESTIONS.map(s => (
                <button key={s} type="button" style={buttonStyle()} onClick={() => void ask(s)} disabled={busy}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}
        {turns.map((t, i) => (
          <div key={i} style={{ display: 'grid', gap: 8 }}>
            <div style={{ justifySelf: 'end', maxWidth: '80%', background: colors.primary[50], border: `1px solid ${colors.primary[200]}`, borderRadius: 10, padding: '10px 14px', fontSize: 14 }}>{t.question}</div>
            <div style={{ ...card, padding: '12px 16px', fontSize: 14, lineHeight: 1.55, whiteSpace: 'pre-wrap', color: colors.slate[800] }}>
              {t.answer}
              {t.sources.length > 0 && (
                <div style={{ marginTop: 8, fontSize: 12 }}>
                  <Muted>Looked at: {[...new Set(t.sources.map(s => SOURCE_LABEL[s.tool] ?? s.tool))].join(', ')}</Muted>
                </div>
              )}
            </div>
          </div>
        ))}
        {busy && <Muted>Looking that up… this can take up to a minute.</Muted>}
        <div ref={end} />
      </div>
      <ErrorNote error={error} />
      <form
        onSubmit={e => {
          e.preventDefault();
          void ask(question);
        }}
        style={{ display: 'flex', gap: 8, alignItems: 'flex-end' }}
      >
        <textarea
          aria-label="Your question"
          value={question}
          onChange={e => setQuestion(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void ask(question);
            }
          }}
          rows={2}
          maxLength={1000}
          placeholder={status?.enabled === false ? 'Not switched on' : 'Ask a question about your sites…'}
          disabled={busy || status?.enabled === false}
          style={{ ...inputStyle, height: 'auto', minHeight: 56, padding: '10px 12px', resize: 'vertical', flex: 1 }}
        />
        <button type="submit" style={{ ...buttonStyle('primary'), height: 40 }} disabled={busy || question.trim().length < 3 || status?.enabled === false}>
          <Send size={14} /> Ask
        </button>
      </form>
      {status?.enabled && <p style={{ fontSize: 12, color: colors.slate[500], marginTop: 8 }}>Answers are generated by AI and can be wrong; check figures on the screen they come from before acting on them.</p>}
    </div>
  );
};
