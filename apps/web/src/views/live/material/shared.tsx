/**
 * Shared pieces of the material gate screens: API types, the decision stamp badge, opening the stamped
 * PDF, and shrinking a phone photo before it is sent.
 */
import React from 'react';
import { apiBlob, type SessionUser } from '../../../api/client.js';

export type Decision = 'APPROVED' | 'REJECTED' | 'WAITLIST';
export type Answer = 'YES' | 'NO' | 'NA';

export interface ChecklistItem {
  id: string;
  text: string;
  required: boolean;
}

export interface SealInfo {
  label: string;
  version: number;
  hasImage: boolean;
  image: string | null;
}

export interface MaterialSetup {
  checklist: { id: string; version: number; scope: 'SITE' | 'ORGANIZATION'; items: ChecklistItem[]; changedBy: string; changedAt: string; changeNote: string | null } | null;
  seals: { company: SealInfo; security: SealInfo };
  organizationName: string;
  can: { enter: boolean; decideWaitlist: boolean; announce: boolean; configure: boolean; configureSeals: boolean; configureOrganization: boolean };
}

export interface PaperCheck {
  problems: string[];
  warnings: string[];
  passed: string[];
  po: { number: string; supplier: string; status: string; total: number | null; currency: string; alreadyReceived: number } | null;
}

export interface ExpectedDelivery {
  id: string;
  reference: string;
  direction: 'INWARD' | 'OUTWARD';
  poNumber: string | null;
  supplierName: string;
  invoiceNumber: string | null;
  expectedDate: string;
  vehicleRegistration: string | null;
  itemsDescription: string;
  isReturnable: boolean;
  returnDueDate: string | null;
  notes: string | null;
  status: 'EXPECTED' | 'ARRIVED' | 'CANCELLED';
}

export interface MaterialEntry {
  id: string;
  reference: string;
  siteId: string;
  siteName: string | null;
  gateName: string | null;
  direction: 'INWARD' | 'OUTWARD';
  decision: Decision;
  reason: string | null;
  supplierName: string;
  poNumber: string | null;
  invoiceNumber: string | null;
  vehicleRegistration: string | null;
  itemsDescription: string;
  isReturnable: boolean;
  returnDueDate: string | null;
  returnedAt: string | null;
  hasPhoto: boolean;
  decidedByName: string;
  decidedAt: string;
  supersedes: string | null;
  supersededBy: string | null;
  verificationCode: string;
  chainSeq: number;
}

export interface MaterialEntryDetail extends MaterialEntry {
  payload: {
    checklist: { version: number; items: Array<ChecklistItem & { answer: Answer | '' }> };
    checks: { problems: string[]; warnings: string[]; passed: string[] };
    invoiceDate?: string | null;
    invoiceAmount?: number | null;
    currency?: string | null;
    challanNumber?: string | null;
    driverName?: string | null;
  };
  recordHash: string;
  documentSha256: string | null;
  integrity: { hashOk: boolean; signature: 'valid' | 'invalid' | 'unknown-key'; linkOk: boolean };
  history: MaterialEntry[];
  returned: { at: string; by: string; note: string | null } | null;
}

export const DECISION_STYLE: Record<Decision, { solid: string; bg: string; border: string; fg: string; word: string; verb: string }> = {
  APPROVED: { solid: '#15803d', bg: '#f0fdf4', border: '#86efac', fg: '#14532d', word: 'APPROVED', verb: 'Let in' },
  REJECTED: { solid: '#dc2626', bg: '#fef2f2', border: '#fca5a5', fg: '#7f1d1d', word: 'REJECTED', verb: 'Send back' },
  WAITLIST: { solid: '#d97706', bg: '#fffbeb', border: '#fcd34d', fg: '#78350f', word: 'WAITLIST', verb: 'Hold outside' },
};

/** A small rubber-stamp style badge. */
export const StampBadge: React.FC<{ decision: Decision; size?: 'sm' | 'lg' }> = ({ decision, size = 'sm' }) => {
  const s = DECISION_STYLE[decision];
  const lg = size === 'lg';
  return (
    <span
      style={{
        display: 'inline-block',
        border: `${lg ? 4 : 2}px solid ${s.solid}`,
        outline: `${lg ? 1.5 : 1}px solid ${s.solid}`,
        outlineOffset: lg ? '3px' : '2px',
        color: s.solid,
        fontWeight: 800,
        letterSpacing: '0.06em',
        fontSize: lg ? '34px' : '11px',
        padding: lg ? '6px 18px' : '1px 6px',
        borderRadius: '4px',
        transform: 'rotate(-6deg)',
        margin: lg ? '10px' : '2px 4px',
        background: '#fff',
        whiteSpace: 'nowrap',
      }}
    >
      {s.word}
    </span>
  );
};

export const has = (user: Pick<SessionUser, 'permissions'>, ...any: string[]) => any.some(p => user.permissions.includes(p));

export const canOpenMaterialGate = (user: Pick<SessionUser, 'permissions'>) => has(user, 'material.gate_entry');
export const canReadMaterial = (user: Pick<SessionUser, 'permissions'>) => has(user, 'material.read', 'material.gate_entry');

/** Opens the stamped soft copy in a new tab (or downloads it where tabs are blocked). */
export async function openDocument(entryId: string, name: string): Promise<void> {
  const blob = await apiBlob(`/api/v1/material/entries/${entryId}/document`);
  const url = URL.createObjectURL(blob);
  const win = window.open(url, '_blank', 'noopener');
  if (!win) {
    const a = document.createElement('a');
    a.href = url;
    a.download = `${name}.pdf`;
    a.click();
  }
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Shrinks a photo to at most 1280 px on its long side, as JPEG (a phone photo of several MB becomes ~150 KB). */
export function shrinkPhoto(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const scale = Math.min(1, 1280 / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext('2d')?.drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL('image/jpeg', 0.72));
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('That file is not a picture.'));
    };
    img.src = url;
  });
}

export const waitedFor = (iso: string) => {
  const mins = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60_000));
  return mins < 60 ? `${mins} min` : `${Math.floor(mins / 60)} h ${mins % 60} min`;
};

export const todayLocal = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
