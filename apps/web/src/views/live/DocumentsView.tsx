/** Documents: upload, find, verify, download and archive compliance documents (stored encrypted). */
import React, { useEffect, useState } from 'react';
import { Archive, CheckCircle2, Download, FileUp, Link2, ShieldAlert, Upload, XCircle } from 'lucide-react';
import type { ColumnDef } from '@vms/ui';
import { showToast } from '@vms/ui';
import { colors } from '@vms/ui/tokens';
import { apiBlob, apiRequest, type SessionUser } from '../../api/client.js';
import { card, ErrorNote, PageHeader } from './LiveViews.js';
import { FilterBar, FilterSelect, FormDialog, Muted, SearchInput } from './common/forms.js';
import { Dialog, DialogActions } from './admin/common.js';
import { buttonStyle, describeError, Field, fmtDate, inputStyle, PagedTable, pill, reference, usePagedList, when } from './service/shared.js';
import { EntityPicker } from './common/EntityPicker.js';

interface DocType {
  id: string;
  code: string;
  name: string;
  sensitive: boolean;
}
interface Meta {
  items: DocType[];
  linkTargets: Array<{ code: string; label: string }>;
  relationships: string[];
}
interface Row {
  id: string;
  reference: string;
  title: string;
  typeName: string;
  sensitive: boolean;
  fileName: string;
  size: number;
  version: number;
  validUntil: string | null;
  status: string;
  createdAt: string;
  uploadedBy: string | null;
  verification: string | null;
  linkCount: number;
}
interface Detail extends Row {
  mimeType: string;
  sha256: string;
  archiveReason: string | null;
  versions: Array<{ version: number; fileName: string; size: number; sha256: string; createdAt: string; uploadedBy: string | null }>;
  links: Array<{ entityType: string; entityId: string; relationship: string; name: string | null }>;
  verifications: Array<{ status: string; notes: string | null; verifiedAt: string; verifiedBy: string | null }>;
  can: { upload: boolean; verify: boolean; archive: boolean };
}

const MAX_BYTES = 10 * 1024 * 1024;
const ACCEPT = 'application/pdf,image/png,image/jpeg,image/webp';
const size = (n: number) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const label = (s: string) => s.charAt(0) + s.slice(1).toLowerCase().replace(/_/g, ' ');

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
    r.onerror = () => reject(new Error('The file could not be read.'));
    r.readAsDataURL(file);
  });
}

async function download(id: string, name: string, version?: number) {
  const blob = await apiBlob(`/api/v1/documents/${id}/file${version ? `?version=${version}` : ''}`);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

const expiryCell = (d: string | null) => {
  if (!d) return <Muted>—</Muted>;
  const days = Math.round((new Date(`${d}T00:00:00`).getTime() - Date.now()) / 86_400_000);
  const tone = days < 0 ? colors.status.danger.fg : days <= 30 ? colors.status.warning.fg : colors.slate[700];
  return <span style={{ color: tone, whiteSpace: 'nowrap', fontWeight: days <= 30 ? 600 : 400 }}>{fmtDate(d)}{days < 0 ? ' (expired)' : days <= 30 ? ` (${days} d)` : ''}</span>;
};

export const DocumentsView: React.FC<{ user: SessionUser }> = ({ user }) => {
  const [q, setQ] = useState('');
  const [typeId, setTypeId] = useState('');
  const [verification, setVerification] = useState('');
  const [archived, setArchived] = useState('');
  const [expiring, setExpiring] = useState('');
  const list = usePagedList<Row>('/api/v1/documents', { q, typeId, verification, status: archived, expiring }, 25);
  const [meta, setMeta] = useState<Meta | null>(null);
  const [uploading, setUploading] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const canUpload = user.permissions.includes('document.upload');

  useEffect(() => {
    apiRequest<Meta>('/api/v1/document-types').then(setMeta).catch(() => undefined);
  }, []);

  const columns: ColumnDef<Row>[] = [
    { key: 'reference', header: 'Reference', render: r => reference(r.reference) },
    {
      key: 'title',
      header: 'Document',
      wrap: true,
      render: r => (
        <span>
          <strong>{r.title}</strong>
          {r.sensitive && <ShieldAlert size={13} color={colors.status.warning.fg} style={{ marginLeft: 6, verticalAlign: '-2px' }} aria-label="Sensitive" />}
          <Muted> · {r.typeName}</Muted>
        </span>
      ),
    },
    { key: 'fileName', header: 'File', wrap: true, render: r => <Muted>{r.fileName} · {size(r.size)}{r.version > 1 ? ` · v${r.version}` : ''}</Muted> },
    { key: 'validUntil', header: 'Valid until', render: r => expiryCell(r.validUntil) },
    { key: 'verification', header: 'Checked', render: r => (r.verification ? pill(r.verification) : <Muted>Not yet</Muted>) },
    { key: 'linkCount', header: 'Linked to', align: 'center', render: r => (r.linkCount ? r.linkCount : <Muted>—</Muted>) },
    { key: 'createdAt', header: 'Uploaded', render: r => <span>{when(r.createdAt)}<Muted>{r.uploadedBy ? ` · ${r.uploadedBy}` : ''}</Muted></span> },
  ];

  return (
    <div>
      <PageHeader
        title="Documents"
        subtitle="IDs, NDAs, insurance, permits, challans and invoices. Files are encrypted when stored; every download is recorded in the audit log."
        actions={
          canUpload ? (
            <button type="button" style={buttonStyle('primary')} onClick={() => setUploading(true)}>
              <Upload size={15} /> Upload document
            </button>
          ) : undefined
        }
      />
      <FilterBar>
        <SearchInput value={q} onChange={setQ} placeholder="Title, reference or file name" />
        <FilterSelect label="Type" value={typeId} onChange={setTypeId} options={(meta?.items ?? []).map(t => ({ value: t.id, label: t.name }))} />
        <FilterSelect
          label="Checked"
          value={verification}
          onChange={setVerification}
          options={[
            { value: 'NONE', label: 'Not yet checked' },
            { value: 'VERIFIED', label: 'Verified' },
            { value: 'REJECTED', label: 'Rejected' },
          ]}
        />
        <FilterSelect label="Expiry" value={expiring} onChange={setExpiring} options={[{ value: 'true', label: 'Expired or within 30 days' }]} />
        <FilterSelect label="Status" value={archived} onChange={setArchived} options={[{ value: 'ARCHIVED', label: 'Archived' }]} />
      </FilterBar>
      <PagedTable list={list} columns={columns} onRowClick={r => setOpenId(r.id)} emptyTitle="No documents yet" />
      {uploading && meta && (
        <UploadDialog
          meta={meta}
          onClose={() => setUploading(false)}
          onDone={id => {
            setUploading(false);
            void list.reload();
            setOpenId(id);
          }}
        />
      )}
      {openId && meta && <DocumentDialog id={openId} meta={meta} onClose={() => setOpenId(null)} onChanged={() => void list.reload()} />}
    </div>
  );
};

const FilePick: React.FC<{ file: File | null; onPick: (f: File | null) => void }> = ({ file, onPick }) => (
  <label
    style={{
      display: 'flex', alignItems: 'center', gap: '10px', padding: '14px', border: `1px dashed ${colors.slate[300]}`, borderRadius: '10px', cursor: 'pointer',
      background: colors.slate[50], fontSize: '14px', color: colors.slate[700],
    }}
  >
    <FileUp size={18} />
    <span style={{ flex: 1 }}>{file ? `${file.name} · ${size(file.size)}` : 'Choose a PDF or photo (up to 10 MB)'}</span>
    <input type="file" accept={ACCEPT} style={{ display: 'none' }} aria-label="File" onChange={e => onPick(e.target.files?.[0] ?? null)} />
  </label>
);

const UploadDialog: React.FC<{ meta: Meta; onClose: () => void; onDone: (id: string) => void }> = ({ meta, onClose, onDone }) => {
  const [typeId, setTypeId] = useState(meta.items[0]?.id ?? '');
  const [title, setTitle] = useState('');
  const [validUntil, setValidUntil] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [linkType, setLinkType] = useState('');
  const [linkTo, setLinkTo] = useState<{ id: string; label: string } | null>(null);
  const [relationship, setRelationship] = useState('OTHER');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pick = (f: File | null) => {
    setError(f && f.size > MAX_BYTES ? 'Files can be up to 10 MB.' : null);
    setFile(f);
    if (f && !title) setTitle(f.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').slice(0, 120));
  };

  return (
    <FormDialog
      title="Upload a document"
      submitLabel={busy ? 'Uploading…' : 'Upload'}
      busy={busy}
      error={error}
      canSubmit={!!file && file.size <= MAX_BYTES && title.trim().length > 1 && !!typeId && (!linkType || !!linkTo)}
      onClose={onClose}
      onSubmit={async () => {
        if (!file) return false;
        setBusy(true);
        setError(null);
        try {
          const r = await apiRequest<{ id: string; reference: string }>('/api/v1/documents', {
            method: 'POST',
            body: {
              typeId, title: title.trim(), fileName: file.name, validUntil: validUntil || null, contentBase64: await readBase64(file),
              links: linkType && linkTo ? [{ entityType: linkType, entityId: linkTo.id, relationship }] : [],
            },
          });
          showToast(`Uploaded ${r.reference}.`);
          onDone(r.id);
          return false;
        } catch (err) {
          setError(describeError(err));
          return false;
        } finally {
          setBusy(false);
        }
      }}
    >
      <FilePick file={file} onPick={pick} />
      <Field label="Type">
        <select value={typeId} onChange={e => setTypeId(e.target.value)} style={inputStyle}>
          {meta.items.map(t => (
            <option key={t.id} value={t.id}>
              {t.name}
              {t.sensitive ? ' (sensitive)' : ''}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Title">
        <input value={title} onChange={e => setTitle(e.target.value)} style={inputStyle} maxLength={255} placeholder="e.g. Liability insurance 2027 — Apex Electrical" />
      </Field>
      <Field label="Valid until (optional)">
        <input type="date" value={validUntil} onChange={e => setValidUntil(e.target.value)} style={inputStyle} />
      </Field>
      <Field label="Attach to (optional)">
        <select
          value={linkType}
          onChange={e => {
            setLinkType(e.target.value);
            setLinkTo(null);
          }}
          style={inputStyle}
        >
          <option value="">Nothing for now</option>
          {meta.linkTargets.map(t => (
            <option key={t.code} value={t.code}>
              {t.label}
            </option>
          ))}
        </select>
      </Field>
      {linkType && (
        <>
          <EntityPicker entityType={linkType} value={linkTo} onChange={setLinkTo} />
          <Field label="What it is for them">
            <select value={relationship} onChange={e => setRelationship(e.target.value)} style={inputStyle}>
              {meta.relationships.map(r => (
                <option key={r} value={r}>
                  {label(r)}
                </option>
              ))}
            </select>
          </Field>
        </>
      )}
    </FormDialog>
  );
};

const DocumentDialog: React.FC<{ id: string; meta: Meta; onClose: () => void; onChanged: () => void }> = ({ id, meta, onClose, onChanged }) => {
  const [d, setD] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<'view' | 'reject' | 'archive' | 'version' | 'link'>('view');
  const [text, setText] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [linkType, setLinkType] = useState('');
  const [linkTo, setLinkTo] = useState<{ id: string; label: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = () =>
    apiRequest<Detail>(`/api/v1/documents/${id}`)
      .then(setD)
      .catch(err => setError(describeError(err)));
  useEffect(() => void load(), [id]);

  const act = async (fn: () => Promise<unknown>, note: string) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      showToast(note);
      setMode('view');
      setText('');
      setFile(null);
      await load();
      onChanged();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };
  const post = (path: string, body: unknown) => apiRequest(`/api/v1/documents/${id}${path}`, { method: 'POST', body });

  const last = d?.verifications[0];
  return (
    <Dialog title={d ? d.title : 'Document'} onClose={onClose} width={720} description={d ? `${d.reference} · ${d.typeName}` : undefined}>
      <ErrorNote error={error} />
      {!d && !error && <p style={{ color: colors.slate[500] }}>Loading…</p>}
      {d && (
        <div style={{ display: 'grid', gap: '14px', fontSize: '14px' }}>
          <div style={{ ...card, padding: '12px 14px', display: 'grid', gap: '4px' }}>
            <div>
              <strong>{d.fileName}</strong> <Muted>· {size(d.size)} · version {d.version}</Muted>
            </div>
            <div style={{ fontSize: '12px', color: colors.slate[500], wordBreak: 'break-all' }}>SHA-256 {d.sha256}</div>
            <div>
              Valid until: {expiryCell(d.validUntil)} · Status: {pill(d.status)}
              {d.archiveReason ? <Muted> — {d.archiveReason}</Muted> : null}
            </div>
            <div>
              Checked: {last ? <>{pill(last.status)} <Muted>by {last.verifiedBy ?? 'someone'} {fmtDate(last.verifiedAt)}{last.notes ? ` — ${last.notes}` : ''}</Muted></> : <Muted>not yet</Muted>}
            </div>
          </div>

          {mode === 'view' && (
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <button type="button" style={buttonStyle('primary')} onClick={() => void download(d.id, d.fileName).catch(err => setError(describeError(err)))}>
                <Download size={15} /> Download
              </button>
              {d.can.verify && d.status === 'ACTIVE' && (
                <>
                  <button type="button" style={buttonStyle()} disabled={busy} onClick={() => void act(() => post('/verify', { status: 'VERIFIED' }), 'Marked as verified.')}>
                    <CheckCircle2 size={15} /> Verified
                  </button>
                  <button type="button" style={buttonStyle('danger')} onClick={() => setMode('reject')}>
                    <XCircle size={15} /> Reject
                  </button>
                </>
              )}
              {d.can.upload && d.status === 'ACTIVE' && (
                <>
                  <button type="button" style={buttonStyle()} onClick={() => setMode('version')}>
                    <FileUp size={15} /> New version
                  </button>
                  <button type="button" style={buttonStyle()} onClick={() => setMode('link')}>
                    <Link2 size={15} /> Attach to…
                  </button>
                </>
              )}
              {d.can.archive && d.status === 'ACTIVE' && (
                <button type="button" style={buttonStyle()} onClick={() => setMode('archive')}>
                  <Archive size={15} /> Archive
                </button>
              )}
            </div>
          )}

          {(mode === 'reject' || mode === 'archive') && (
            <div style={{ display: 'grid', gap: '10px' }}>
              <Field label={mode === 'reject' ? 'Why is it rejected? (the uploader will see this)' : 'Why archive it?'}>
                <textarea value={text} onChange={e => setText(e.target.value)} rows={3} style={{ ...inputStyle, height: 'auto', padding: '8px 12px' }} />
              </Field>
              <DialogActions>
                <button type="button" style={buttonStyle()} onClick={() => setMode('view')}>
                  Back
                </button>
                <button
                  type="button"
                  style={buttonStyle('danger')}
                  disabled={busy || text.trim().length < 3}
                  onClick={() =>
                    void act(
                      () => (mode === 'reject' ? post('/verify', { status: 'REJECTED', notes: text.trim() }) : post('/archive', { reason: text.trim() })),
                      mode === 'reject' ? 'Marked as rejected.' : 'Archived.'
                    )
                  }
                >
                  {mode === 'reject' ? 'Reject' : 'Archive'}
                </button>
              </DialogActions>
            </div>
          )}

          {mode === 'version' && (
            <div style={{ display: 'grid', gap: '10px' }}>
              <FilePick file={file} onPick={setFile} />
              <DialogActions>
                <button type="button" style={buttonStyle()} onClick={() => setMode('view')}>
                  Back
                </button>
                <button
                  type="button"
                  style={buttonStyle('primary')}
                  disabled={busy || !file || file.size > MAX_BYTES}
                  onClick={() => void act(async () => post('/versions', { fileName: file!.name, contentBase64: await readBase64(file!) }), 'New version uploaded.')}
                >
                  {busy ? 'Uploading…' : 'Upload version'}
                </button>
              </DialogActions>
            </div>
          )}

          {mode === 'link' && (
            <div style={{ display: 'grid', gap: '10px' }}>
              <Field label="Attach to">
                <select
                  value={linkType}
                  onChange={e => {
                    setLinkType(e.target.value);
                    setLinkTo(null);
                  }}
                  style={inputStyle}
                >
                  <option value="">Choose…</option>
                  {meta.linkTargets.map(t => (
                    <option key={t.code} value={t.code}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </Field>
              {linkType && <EntityPicker entityType={linkType} value={linkTo} onChange={setLinkTo} />}
              <DialogActions>
                <button type="button" style={buttonStyle()} onClick={() => setMode('view')}>
                  Back
                </button>
                <button
                  type="button"
                  style={buttonStyle('primary')}
                  disabled={busy || !linkTo}
                  onClick={() => void act(() => post('/links', { entityType: linkType, entityId: linkTo!.id, relationship: 'OTHER' }), 'Attached.')}
                >
                  Attach
                </button>
              </DialogActions>
            </div>
          )}

          {d.links.length > 0 && (
            <div>
              <strong style={{ fontSize: '13px' }}>Attached to</strong>
              <ul style={{ margin: '6px 0 0', paddingLeft: '18px' }}>
                {d.links.map(l => (
                  <li key={`${l.entityType}:${l.entityId}:${l.relationship}`}>
                    {meta.linkTargets.find(t => t.code === l.entityType)?.label ?? l.entityType}: {l.name ?? <Muted>{l.entityId.slice(0, 8)}</Muted>} <Muted>· {label(l.relationship)}</Muted>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {d.versions.length > 1 && (
            <div>
              <strong style={{ fontSize: '13px' }}>Earlier versions</strong>
              <ul style={{ margin: '6px 0 0', paddingLeft: '18px' }}>
                {d.versions.slice(1).map(v => (
                  <li key={v.version}>
                    v{v.version} · {v.fileName} · {size(v.size)} <Muted>· {fmtDate(v.createdAt)}{v.uploadedBy ? ` · ${v.uploadedBy}` : ''}</Muted>{' '}
                    <button
                      type="button"
                      style={{ border: 'none', background: 'none', color: colors.primary[700], cursor: 'pointer', padding: 0, fontSize: '13px' }}
                      onClick={() => void download(d.id, v.fileName, v.version).catch(err => setError(describeError(err)))}
                    >
                      download
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </Dialog>
  );
};
