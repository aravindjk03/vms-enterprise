/** Administration → Notifications: is e-mail / SMS set up, what was sent, send a test, retry a failure. */
import React, { useState } from 'react';
import { Mail, MessageSquare, RotateCcw, Send } from 'lucide-react';
import type { ColumnDef } from '@vms/ui';
import { colors, radius } from '@vms/ui/tokens';
import { apiRequest } from '../../../api/client.js';
import { card, ErrorNote, PageHeader } from '../LiveViews.js';
import { FilterBar, FilterSelect, FormDialog, Muted } from '../common/forms.js';
import { buttonStyle, describeError, Field, inputStyle, PagedTable, pill, usePagedList, when } from '../service/shared.js';
import { Chip } from './common.js';

interface Channel {
  configured: boolean;
  detail: string;
}
interface Row {
  id: string;
  channel: 'EMAIL' | 'SMS';
  to: string;
  subject: string;
  kind: string | null;
  status: string;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  sentAt: string | null;
  recipientName: string | null;
}
interface ListResult {
  items: Row[];
  total: number;
  channels: { email: Channel; sms: Channel };
  lastWeek: Record<string, number>;
}

const KIND_LABEL: Record<string, string> = {
  VISITOR_APPROVAL_REQUESTED: 'Approval needed',
  VISIT_CONFIRMED: 'Visit confirmed',
  VISIT_NOT_CONFIRMED: 'Visit not confirmed',
  VISITOR_ARRIVED: 'Visitor arrived',
  PASSWORD_RESET: 'Password reset',
  SERVICE_TECHNICIAN_ASSIGNED: 'Technician assigned',
  MATERIAL_APPROVED: 'Delivery let in',
  MATERIAL_WAITLIST: 'Delivery held',
  MATERIAL_REJECTED: 'Delivery refused',
  TEST: 'Test',
};

const ChannelCard: React.FC<{ icon: React.ReactNode; title: string; c: Channel }> = ({ icon, title, c }) => (
  <div style={{ ...card, padding: '16px 18px', display: 'flex', gap: '12px', alignItems: 'flex-start' }}>
    <span style={{ display: 'grid', placeItems: 'center', width: '38px', height: '38px', borderRadius: radius.lg, background: c.configured ? colors.status.success.bg : colors.status.warning.bg, color: c.configured ? colors.status.success.fg : colors.status.warning.fg }}>
      {icon}
    </span>
    <div>
      <div style={{ display: 'flex', gap: '8px', alignItems: 'center', fontWeight: 600, color: colors.slate[900] }}>
        {title} {c.configured ? <Chip tone="primary">Set up</Chip> : <Chip tone="warning">Not set up</Chip>}
      </div>
      <div style={{ fontSize: '13px', color: colors.slate[600], marginTop: '2px' }}>{c.detail}</div>
    </div>
  </div>
);

export const NotificationsView: React.FC = () => {
  const [status, setStatus] = useState('');
  const list = usePagedList<Row>('/api/v1/admin/notifications', { status }, 25);
  const meta = list.data as ListResult | null;
  const [testing, setTesting] = useState(false);
  const [channel, setChannel] = useState<'EMAIL' | 'SMS'>('EMAIL');
  const [to, setTo] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [testBusy, setTestBusy] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);

  const retry = async (id: string) => {
    setError(null);
    try {
      await apiRequest(`/api/v1/admin/notifications/${id}/retry`, { method: 'POST', body: {} });
      await list.reload();
    } catch (err) {
      setError(describeError(err));
    }
  };

  const columns: ColumnDef<Row>[] = [
    { key: 'createdAt', header: 'Queued', render: r => when(r.createdAt) },
    { key: 'channel', header: 'How', render: r => (r.channel === 'EMAIL' ? 'E-mail' : 'SMS') },
    { key: 'to', header: 'To', wrap: true, render: r => (r.recipientName ? <span>{r.recipientName}<Muted> · {r.to}</Muted></span> : r.to) },
    { key: 'kind', header: 'About', wrap: true, render: r => <span>{KIND_LABEL[r.kind ?? ''] ?? r.kind ?? '—'}<Muted> · {r.subject}</Muted></span> },
    { key: 'status', header: 'Status', render: r => pill(r.status) },
    {
      key: 'lastError',
      header: 'Detail',
      wrap: true,
      render: r =>
        r.status === 'FAILED' || r.status === 'NOT_CONFIGURED' ? (
          <span style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
            <span style={{ fontSize: '12px', color: colors.status.danger.fg }}>{r.lastError}</span>
            {r.kind !== 'PASSWORD_RESET' && (
              <button type="button" style={buttonStyle()} onClick={e => (e.stopPropagation(), void retry(r.id))}>
                <RotateCcw size={14} /> Retry
              </button>
            )}
          </span>
        ) : r.sentAt ? (
          <Muted>Sent {when(r.sentAt)}</Muted>
        ) : (
          <Muted>{r.attempts ? `${r.attempts} attempt(s)` : 'Waiting to send'}</Muted>
        ),
    },
  ];

  return (
    <div>
      <PageHeader
        title="Notifications"
        subtitle="E-mail and text messages the system sends: approvals needed, visitors arrived, visits confirmed, deliveries at the gate, password resets."
        actions={
          <button type="button" style={buttonStyle('primary')} onClick={() => setTesting(true)}>
            <Send size={15} /> Send a test
          </button>
        }
      />
      <ErrorNote error={error ?? list.error} />
      {meta?.channels && (
        <div style={{ display: 'grid', gap: '12px', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', marginBottom: '16px' }}>
          <ChannelCard icon={<Mail size={18} />} title="E-mail (SMTP)" c={meta.channels.email} />
          <ChannelCard icon={<MessageSquare size={18} />} title="SMS (Twilio)" c={meta.channels.sms} />
        </div>
      )}
      {meta?.lastWeek && (
        <p style={{ fontSize: '13px', color: colors.slate[600], margin: '0 0 12px' }}>
          Last 7 days: {meta.lastWeek['SENT'] ?? 0} sent · {meta.lastWeek['PENDING'] ?? 0} waiting · {meta.lastWeek['FAILED'] ?? 0} failed
          {meta.lastWeek['NOT_CONFIGURED'] ? ` · ${meta.lastWeek['NOT_CONFIGURED']} not sent (channel not set up)` : ''}
        </p>
      )}
      <FilterBar>
        <FilterSelect
          label="Status"
          value={status}
          onChange={setStatus}
          options={[
            { value: 'SENT', label: 'Sent' },
            { value: 'PENDING', label: 'Waiting' },
            { value: 'FAILED', label: 'Failed' },
            { value: 'NOT_CONFIGURED', label: 'Not set up' },
          ]}
        />
      </FilterBar>
      <PagedTable list={list} columns={columns} emptyTitle="No messages yet" />
      {testing && (
        <FormDialog
          title="Send a test message"
          submitLabel="Send"
          busy={testBusy}
          error={testError}
          canSubmit={to.trim().length > 3}
          onClose={() => {
            setTesting(false);
            setTestError(null);
          }}
          onSubmit={async () => {
            setTestBusy(true);
            setTestError(null);
            try {
              await apiRequest('/api/v1/admin/notifications/test', { method: 'POST', body: { channel, to } });
              setTimeout(() => void list.reload(), 2000);
              return true;
            } catch (err) {
              setTestError(describeError(err));
              return false;
            } finally {
              setTestBusy(false);
            }
          }}
        >
          <Field label="How">
            <select value={channel} onChange={e => setChannel(e.target.value as 'EMAIL' | 'SMS')} style={inputStyle}>
              <option value="EMAIL">E-mail</option>
              <option value="SMS">SMS</option>
            </select>
          </Field>
          <Field label={channel === 'EMAIL' ? 'E-mail address' : 'Mobile number with country code'}>
            <input value={to} onChange={e => setTo(e.target.value)} style={inputStyle} placeholder={channel === 'EMAIL' ? 'name@example.com' : '+1 313 555 0100'} />
          </Field>
        </FormDialog>
      )}
    </div>
  );
};
