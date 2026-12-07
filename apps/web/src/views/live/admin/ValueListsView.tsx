/**
 * Master data (live): the value lists behind "pick or type" fields — departments, visit purposes, entry
 * requirements, material categories, units, incident types, qualifications, training types, vehicle makes.
 * Until an organization saves its own values, forms offer the built-in suggestions shown here.
 */
import React, { useState } from 'react';
import { Plus } from 'lucide-react';
import { colors } from '@vms/ui/tokens';
import { PageHeader, useApi } from '../LiveViews.js';
import { buttonStyle, card, ErrorNote, FormGrid, Notice, pill, TextField } from '../service/shared.js';
import { FormDialog, Muted, SimpleTable, useSend, type SimpleColumn } from '../common/forms.js';

interface ListSummary {
  code: string;
  name: string;
  active: number;
  total: number;
  usingDefaults: boolean;
  defaults: string[];
}
interface Value {
  id: string;
  code: string;
  name: string;
  description: string | null;
  status: string;
  sortOrder: number;
}

export const ValueListsView: React.FC = () => {
  const lists = useApi<{ items: ListSummary[]; canManage: boolean }>('/api/v1/admin/value-lists');
  const [code, setCode] = useState<string | null>(null);
  const current = lists.data?.items.find(l => l.code === (code ?? lists.data?.items[0]?.code));
  return (
    <div>
      <PageHeader title="Master data" subtitle="The choices offered in forms across the console. People can still type a value that is not on a list." />
      <ErrorNote error={lists.error} />
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(200px, 260px) 1fr', gap: 16, alignItems: 'start' }}>
        <nav aria-label="Value lists" style={{ ...card, padding: 6, display: 'grid', gap: 2 }}>
          {lists.data?.items.map(l => (
            <button
              key={l.code}
              type="button"
              onClick={() => setCode(l.code)}
              aria-current={current?.code === l.code ? 'true' : undefined}
              style={{
                textAlign: 'left', border: 0, borderRadius: 6, padding: '8px 10px', cursor: 'pointer', fontSize: 14,
                background: current?.code === l.code ? colors.slate[100] : 'transparent', color: colors.slate[900],
                display: 'flex', justifyContent: 'space-between', gap: 8,
              }}
            >
              <span>{l.name}</span>
              <Muted>{l.usingDefaults ? 'built-in' : l.active}</Muted>
            </button>
          ))}
        </nav>
        {current && <ListEditor key={current.code} list={current} canManage={!!lists.data?.canManage} onChanged={() => void lists.reload()} />}
      </div>
    </div>
  );
};

const ListEditor: React.FC<{ list: ListSummary; canManage: boolean; onChanged: () => void }> = ({ list, canManage, onChanged }) => {
  const values = useApi<{ items: Value[]; defaults: string[] }>(`/api/v1/admin/value-lists/${list.code}`);
  const { send, busy, error } = useSend();
  const [editing, setEditing] = useState<Value | 'new' | null>(null);
  const refresh = async () => {
    await values.reload();
    onChanged();
  };
  const items = values.data?.items ?? [];
  return (
    <section style={{ ...card, padding: 16 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12, flexWrap: 'wrap' }}>
        <h2 style={{ margin: 0, fontSize: 17, flex: 1 }}>{list.name}</h2>
        {canManage && (
          <button type="button" style={buttonStyle('primary')} onClick={() => setEditing('new')}>
            <Plus size={15} /> Add value
          </button>
        )}
      </div>
      <ErrorNote error={values.error ?? error} />
      {items.length === 0 && (values.data?.defaults.length ?? 0) > 0 && (
        <Notice>
          Forms currently suggest the built-in values: {values.data?.defaults.join(', ')}.
          {canManage && (
            <>
              {' '}
              <button
                type="button"
                style={{ ...buttonStyle(), marginLeft: 6 }}
                disabled={busy}
                onClick={async () => {
                  if (await send('POST', `/api/v1/admin/value-lists/${list.code}`, { adoptDefaults: true })) await refresh();
                }}
              >
                Copy them here to edit
              </button>
            </>
          )}
        </Notice>
      )}
      {items.length > 0 && (
        <SimpleTable
          rows={items}
          cols={[
            ['Value', r => <span style={{ opacity: r.status === 'ACTIVE' ? 1 : 0.55 }}>{r.name}</span>, { wrap: true }],
            ['Note', r => r.description ?? '', { wrap: true }],
            ['Order', r => r.sortOrder, { align: 'right' }],
            ['Status', r => pill(r.status)],
            ...(canManage
              ? ([
                  [
                    '',
                    (r: Value) => (
                      <span style={{ display: 'inline-flex', gap: 6 }}>
                        <button type="button" style={buttonStyle()} onClick={() => setEditing(r)}>Edit</button>
                        <button
                          type="button"
                          style={buttonStyle()}
                          disabled={busy}
                          onClick={async () => {
                            if (await send('PATCH', `/api/v1/admin/value-lists/${list.code}/${r.id}`, { status: r.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE' })) await refresh();
                          }}
                        >
                          {r.status === 'ACTIVE' ? 'Hide' : 'Show'}
                        </button>
                      </span>
                    ),
                  ],
                ] as Array<SimpleColumn<Value>>)
              : []),
          ]}
        />
      )}
      {items.length === 0 && !(values.data?.defaults.length) && values.data && <Muted>No values yet.</Muted>}
      {editing && <ValueForm category={list.code} value={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void refresh(); }} />}
    </section>
  );
};

const ValueForm: React.FC<{ category: string; value?: Value; onClose: () => void; onSaved: () => void }> = ({ category, value, onClose, onSaved }) => {
  const { send, busy, error } = useSend();
  const [f, setF] = useState({ name: value?.name ?? '', description: value?.description ?? '', sortOrder: String(value?.sortOrder ?? 100) });
  return (
    <FormDialog
      title={value ? `Edit "${value.name}"` : 'Add a value'}
      submitLabel={value ? 'Save' : 'Add'}
      busy={busy}
      error={error}
      canSubmit={f.name.trim().length > 0}
      onClose={onClose}
      onSubmit={async () => {
        const body = { name: f.name, ...(f.description.trim() ? { description: f.description } : {}), sortOrder: Number(f.sortOrder) || 0 };
        const r = value ? await send('PATCH', `/api/v1/admin/value-lists/${category}/${value.id}`, body) : await send('POST', `/api/v1/admin/value-lists/${category}`, body);
        if (r) onSaved();
        return false;
      }}
    >
      <FormGrid>
        <TextField label="Value" value={f.name} onChange={v => setF({ ...f, name: v })} required maxLength={255} />
        <TextField label="Order" type="number" value={f.sortOrder} onChange={v => setF({ ...f, sortOrder: v })} />
      </FormGrid>
      <TextField label="Note (shown next to the value)" value={f.description} onChange={v => setF({ ...f, description: v })} maxLength={1000} />
    </FormDialog>
  );
};
