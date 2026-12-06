/**
 * Small building blocks shared by the live contractor, customer and operations screens: a filter bar,
 * a dialog form with submit/cancel, a confirm-with-reason action and permission helpers.
 */
import React, { useState } from 'react';
import { HorizontalScroll } from '@vms/ui';
import { colors } from '@vms/ui/tokens';
import type { SessionUser } from '../../../api/client.js';
import { buttonStyle, ErrorNote, inputStyle } from '../LiveViews.js';
import { Dialog, DialogActions, ReasonDialog, useSend } from '../admin/common.js';

export { Dialog, DialogActions, ReasonDialog, useSend };

export const has = (user: SessionUser, ...permissions: string[]) => permissions.some(p => user.permissions.includes(p));

/** The record open on a list screen: kept in the address bar when the console provides it, local otherwise. */
export interface RecordRouting {
  recordId?: string | null;
  openRecord?: (id: string | null) => void;
}
export function useOpenRecord({ recordId, openRecord }: RecordRouting): [string | null, (id: string | null) => void] {
  const [local, setLocal] = useState<string | null>(null);
  return openRecord ? [recordId ?? null, openRecord] : [local, setLocal];
}

export const FilterBar: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', marginBottom: '12px' }}>{children}</div>
);

export const SearchInput: React.FC<{ value: string; onChange: (v: string) => void; placeholder: string }> = ({ value, onChange, placeholder }) => (
  <input
    type="search"
    aria-label={placeholder}
    placeholder={placeholder}
    value={value}
    onChange={e => onChange(e.target.value)}
    style={{ ...inputStyle, maxWidth: '280px', flex: '1 1 200px' }}
  />
);

export const FilterSelect: React.FC<{
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: Array<{ value: string; label: string }>;
  allLabel?: string;
}> = ({ label, value, onChange, options, allLabel = 'All' }) => (
  <select aria-label={label} value={value} onChange={e => onChange(e.target.value)} style={{ ...inputStyle, width: 'auto', minWidth: '160px' }}>
    <option value="">{`${label}: ${allLabel}`}</option>
    {options.map(o => (
      <option key={o.value} value={o.value}>
        {o.label}
      </option>
    ))}
  </select>
);

/**
 * A dialog that submits a form. `onSubmit` returns true when done (the dialog closes) or false to stay
 * open (the error is shown by the caller through `error`).
 */
export const FormDialog: React.FC<{
  title: string;
  description?: React.ReactNode;
  submitLabel: string;
  busy?: boolean;
  error?: string | null;
  width?: number;
  canSubmit?: boolean;
  onSubmit: () => Promise<boolean> | boolean;
  onClose: () => void;
  children: React.ReactNode;
}> = ({ title, description, submitLabel, busy, error, width = 640, canSubmit = true, onSubmit, onClose, children }) => (
  <Dialog title={title} description={description} onClose={onClose} width={width}>
    <form
      onSubmit={async e => {
        e.preventDefault();
        if (await onSubmit()) onClose();
      }}
      style={{ display: 'grid', gap: '12px' }}
    >
      {children}
      <ErrorNote error={error ?? null} />
      <DialogActions>
        <button type="button" style={buttonStyle()} onClick={onClose}>
          Cancel
        </button>
        <button type="submit" disabled={busy || !canSubmit} style={{ ...buttonStyle('primary'), opacity: busy || !canSubmit ? 0.6 : 1 }}>
          {busy ? 'Saving…' : submitLabel}
        </button>
      </DialogActions>
    </form>
  </Dialog>
);

/** A button that asks for a reason (stored in the audit log) before running the action. */
export const ReasonAction: React.FC<{
  label: string;
  title: string;
  description: React.ReactNode;
  danger?: boolean;
  run: (reason: string) => Promise<boolean>;
  busy?: boolean;
  error?: string | null;
  icon?: React.ReactNode;
}> = ({ label, title, description, danger, run, busy, error, icon }) => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" style={buttonStyle(danger ? 'danger' : 'secondary')} onClick={() => setOpen(true)}>
        {icon}
        {label}
      </button>
      {open && (
        <ReasonDialog
          title={title}
          description={description}
          confirmLabel={label}
          danger={danger}
          busy={busy}
          error={error}
          onClose={() => setOpen(false)}
          onConfirm={async reason => {
            if (await run(reason)) setOpen(false);
          }}
        />
      )}
    </>
  );
};

export const Muted: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <span style={{ color: colors.slate[500], fontSize: '12px' }}>{children}</span>
);

const ACRONYMS = new Set(['OEM', 'NDA', 'EHS', 'ESG', 'GHG', 'HR', 'IT', 'VIP', 'HV', 'LV', 'PPE', 'MSA', 'CO2E']);

/** 'OEM_CUSTOMER' -> 'OEM customer', 'TIER_1_STRATEGIC' -> 'Tier 1 strategic'. */
export function humanize(code: string): string {
  const words = code.split('_').map((w, i) => (ACRONYMS.has(w) ? w : i === 0 ? w.charAt(0) + w.slice(1).toLowerCase() : w.toLowerCase()));
  return words.join(' ');
}

/** 'MECHANICAL' -> { value, label: 'Mechanical' } */
export const options = (values: readonly string[]) => values.map(v => ({ value: v, label: humanize(v) }));

/** Drops empty strings so optional fields are omitted rather than sent as "". */
export function compact<T extends Record<string, unknown>>(body: T): Partial<T> {
  return Object.fromEntries(Object.entries(body).filter(([, v]) => v !== '' && v !== undefined && v !== null)) as Partial<T>;
}

/** A column of a SimpleTable: header, cell renderer and whether long text may wrap (it stays on one line otherwise). */
export type SimpleColumn<T> = [string, (r: T) => React.ReactNode, { wrap?: boolean; align?: 'right' }?];

/** A compact table for detail sections (contracts, assignments, permits, representatives). */
export function SimpleTable<T extends { id: string }>({ rows, cols }: { rows: T[]; cols: Array<SimpleColumn<T>> }) {
  return (
    <HorizontalScroll>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
        <thead>
          <tr>
            {cols.map(([h, , o], i) => (
              <th key={i} scope="col" style={{ textAlign: o?.align ?? 'left', padding: '8px 10px', fontSize: '12px', fontWeight: 600, color: colors.slate[500], borderBottom: `1px solid ${colors.slate[200]}`, whiteSpace: 'nowrap' }}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(r => (
            <tr key={r.id}>
              {cols.map(([, render, o], i) => (
                <td
                  key={i}
                  style={{
                    padding: '9px 10px',
                    borderBottom: `1px solid ${colors.slate[100]}`,
                    verticalAlign: 'middle',
                    textAlign: o?.align ?? 'left',
                    whiteSpace: o?.wrap ? 'normal' : 'nowrap',
                    minWidth: o?.wrap ? '160px' : undefined,
                  }}
                >
                  {render(r)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </HorizontalScroll>
  );
}
