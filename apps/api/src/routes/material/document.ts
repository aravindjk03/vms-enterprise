/**
 * The stamped soft copy of a material gate entry (A4 PDF).
 *
 * Everything on it is drawn by the server from the signed record: the APPROVED / REJECTED / WAITLIST stamp,
 * the two seals (company and security department: the uploaded seal images, or a drawn seal when none was
 * uploaded), the name of the person who checked and decided, and a QR code with the verification code.
 * The file is generated once, when the decision is recorded, and stored with its SHA-256; downloads return
 * exactly those bytes, so anyone can check a copy against the original on the verification page.
 */
import { PDFDocument, StandardFonts, degrees, rgb, type PDFFont, type PDFImage, type PDFPage, type RGB } from 'pdf-lib';
import qrcode from 'qrcode-generator';

export interface SealArt {
  label: string;
  mimeType: string | null;
  image: Buffer | null;
}

export interface DocumentInput {
  organization: string;
  siteName: string;
  gateName: string | null;
  reference: string;
  chainSeq: number;
  recordHash: string;
  verificationCode: string;
  verifyUrl: string;
  direction: 'INWARD' | 'OUTWARD';
  decision: 'APPROVED' | 'REJECTED' | 'WAITLIST';
  reason: string | null;
  decidedByName: string;
  decidedByRole: string;
  decidedAt: Date;
  timeZone: string;
  supersedes: { reference: string; decision: string; decidedAt: string } | null;
  details: Array<[string, string]>;
  checklist: { version: number; items: Array<{ text: string; required: boolean; answer: string }> };
  checks: { problems: string[]; warnings: string[]; passed: string[] };
  seals: { company: SealArt; security: SealArt };
  photo: { mimeType: string; image: Buffer } | null;
}

const INK = rgb(0.09, 0.11, 0.16);
const MUTED = rgb(0.38, 0.42, 0.48);
const LINE = rgb(0.85, 0.87, 0.9);
const STAMP: Record<DocumentInput['decision'], { color: RGB; word: string }> = {
  APPROVED: { color: rgb(0.07, 0.5, 0.24), word: 'APPROVED' },
  REJECTED: { color: rgb(0.8, 0.1, 0.1), word: 'REJECTED' },
  WAITLIST: { color: rgb(0.8, 0.45, 0.02), word: 'WAITLIST' },
};

/** Standard PDF fonts cover Latin-1 only: replace anything else so a name never breaks the document. */
const safe = (s: string) =>
  s
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');

function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const out: string[] = [];
  for (const para of safe(text).split(/\n/)) {
    let line = '';
    for (const word of para.split(/\s+/)) {
      const next = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(next, size) <= width) line = next;
      else {
        if (line) out.push(line);
        line = word;
        while (font.widthOfTextAtSize(line, size) > width && line.length > 1) {
          let cut = line.length - 1;
          while (cut > 1 && font.widthOfTextAtSize(line.slice(0, cut), size) > width) cut--;
          out.push(line.slice(0, cut));
          line = line.slice(cut);
        }
      }
    }
    out.push(line);
  }
  return out;
}

function formatTime(d: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZoneName: 'short' }).format(d);
  } catch {
    return d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  }
}

async function embed(doc: PDFDocument, art: { mimeType: string | null; image: Buffer | null }): Promise<PDFImage | null> {
  if (!art.image || !art.mimeType) return null;
  try {
    return art.mimeType === 'image/png' ? await doc.embedPng(art.image) : await doc.embedJpg(art.image);
  } catch {
    return null;
  }
}

/** A round seal drawn in the given colour: two rings, the label around the top, a star and the role below. */
function drawnSeal(page: PDFPage, font: PDFFont, bold: PDFFont, cx: number, cy: number, r: number, label: string, role: string, color: RGB) {
  page.drawCircle({ x: cx, y: cy, size: r, borderColor: color, borderWidth: 2.2, opacity: 0, borderOpacity: 0.9 });
  page.drawCircle({ x: cx, y: cy, size: r - 7, borderColor: color, borderWidth: 0.8, opacity: 0, borderOpacity: 0.9 });
  // Label around the top arc, one character at a time, spaced by real glyph widths.
  const text = safe(label.toUpperCase()).slice(0, 40);
  const arcR = r - 15;
  let size = 7;
  const widthAt = (sz: number) => [...text].reduce((w, ch) => w + bold.widthOfTextAtSize(ch, sz) + sz * 0.12, 0);
  while (size > 4.6 && widthAt(size) / arcR > Math.PI * 1.2) size -= 0.2;
  const span = widthAt(size) / arcR;
  let a = Math.PI / 2 + span / 2;
  for (const ch of text) {
    const w = bold.widthOfTextAtSize(ch, size);
    const step = (w + size * 0.12) / arcR;
    const mid = a - step / 2;
    const rot = mid - Math.PI / 2;
    // Place the glyph so its centre sits on the arc, baseline facing the middle.
    const x = cx + arcR * Math.cos(mid) - (w / 2) * Math.cos(rot) + (size * 0.35) * Math.sin(rot);
    const y = cy + arcR * Math.sin(mid) - (w / 2) * Math.sin(rot) - (size * 0.35) * Math.cos(rot);
    page.drawText(ch, { x, y, size, font: bold, color, rotate: degrees((rot * 180) / Math.PI) });
    a -= step;
  }
  // Star in the middle.
  const pts: string[] = [];
  for (let i = 0; i < 10; i++) {
    const rr = i % 2 === 0 ? 9 : 3.8;
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    pts.push(`${(rr * Math.cos(a)).toFixed(2)} ${(rr * Math.sin(a)).toFixed(2)}`);
  }
  page.drawSvgPath(`M ${pts.join(' L ')} Z`, { x: cx, y: cy + 4, color, opacity: 0.9 });
  const rs = 5.8;
  const words = safe(role.toUpperCase()).split(' ');
  const lines = font.widthOfTextAtSize(words.join(' '), rs) > (r - 16) * 1.5 && words.length > 1 ? [words.slice(0, Math.ceil(words.length / 2)).join(' '), words.slice(Math.ceil(words.length / 2)).join(' ')] : [words.join(' ')];
  lines.forEach((l, i) => page.drawText(l, { x: cx - font.widthOfTextAtSize(l, rs) / 2, y: cy - 14 - i * 7, size: rs, font, color }));
}

export async function buildEntryDocument(input: DocumentInput): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const fixedDate = input.decidedAt;
  doc.setTitle(`Material gate entry ${input.reference}`);
  doc.setSubject(`${STAMP[input.decision].word} - ${input.organization}, ${input.siteName}`);
  doc.setAuthor(safe(input.organization));
  doc.setCreator('VMS Enterprise');
  doc.setProducer('VMS Enterprise');
  doc.setKeywords([`verification:${input.verificationCode}`, `record:${input.recordHash}`]);
  doc.setCreationDate(fixedDate);
  doc.setModificationDate(fixedDate);

  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const mono = await doc.embedFont(StandardFonts.Courier);
  const page = doc.addPage([595.28, 841.89]);
  const W = page.getWidth();
  const M = 42;
  let y = 800;

  const text = (s: string, x: number, yy: number, size = 9.5, f: PDFFont = font, color: RGB = INK) =>
    page.drawText(safe(s), { x, y: yy, size, font: f, color });

  // Header band.
  page.drawRectangle({ x: 0, y: 770, width: W, height: 72, color: rgb(0.96, 0.97, 0.98) });
  text(input.organization, M, 812, 15, bold);
  text(`${input.siteName}${input.gateName ? ` - ${input.gateName}` : ''}`, M, 795, 9.5, font, MUTED);
  const title = `MATERIAL GATE ENTRY - ${input.direction}`;
  text(title, W - M - bold.widthOfTextAtSize(title, 11), 812, 11, bold);
  const ref = `Ref ${input.reference}`;
  text(ref, W - M - mono.widthOfTextAtSize(ref, 10), 795, 10, mono);
  const when = formatTime(input.decidedAt, input.timeZone);
  text(when, W - M - font.widthOfTextAtSize(when, 8.5), 781, 8.5, font, MUTED);
  y = 748;

  // Details (two columns of label / value).
  const colW = (W - 2 * M - 20) / 2;
  const rows = input.details.filter(([, v]) => v);
  const half = Math.ceil(rows.length / 2);
  let yl = y;
  let yr = y;
  rows.forEach(([label, value], i) => {
    const left = i < half;
    const x = left ? M : M + colW + 20;
    let yy = left ? yl : yr;
    text(label.toUpperCase(), x, yy, 6.8, bold, MUTED);
    yy -= 11;
    for (const line of wrap(value, font, 9.5, colW).slice(0, 4)) {
      text(line, x, yy, 9.5);
      yy -= 11.5;
    }
    yy -= 5;
    if (left) yl = yy;
    else yr = yy;
  });
  y = Math.min(yl, yr) - 2;

  // Checks on the papers.
  page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.6, color: LINE });
  y -= 15;
  text('PO / INVOICE CHECK', M, y, 7.5, bold, MUTED);
  y -= 13;
  const checkLines: Array<[string, RGB, string]> = [
    ...input.checks.passed.map(s => ['OK', rgb(0.07, 0.5, 0.24), s] as [string, RGB, string]),
    ...input.checks.warnings.map(s => ['NOTE', rgb(0.75, 0.42, 0.02), s] as [string, RGB, string]),
    ...input.checks.problems.map(s => ['FAIL', rgb(0.8, 0.1, 0.1), s] as [string, RGB, string]),
  ];
  if (!checkLines.length) checkLines.push(['-', MUTED, 'No purchase order or invoice was given.']);
  for (const [tag, color, s] of checkLines.slice(0, 8)) {
    text(tag, M, y, 7.5, bold, color);
    for (const line of wrap(s, font, 9, W - 2 * M - 40).slice(0, 2)) {
      text(line, M + 34, y, 9);
      y -= 11.5;
    }
  }
  y -= 4;

  // Checklist.
  page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.6, color: LINE });
  y -= 15;
  text(`GATE CHECKLIST (VERSION ${input.checklist.version})`, M, y, 7.5, bold, MUTED);
  y -= 13;
  for (const item of input.checklist.items.slice(0, 16)) {
    const color = item.answer === 'YES' ? rgb(0.07, 0.5, 0.24) : item.answer === 'NO' ? rgb(0.8, 0.1, 0.1) : MUTED;
    const answer = item.answer === 'NA' ? 'N/A' : item.answer || '-';
    text(answer, M, y, 8, bold, color);
    const lines = wrap(`${item.text}${item.required ? '  (required)' : ''}`, font, 9, W - 2 * M - 210).slice(0, 2);
    for (const line of lines) {
      text(line, M + 34, y, 9);
      y -= 11.5;
    }
  }
  if (input.checklist.items.length > 16) {
    text(`+ ${input.checklist.items.length - 16} more items (all recorded in the signed entry)`, M + 34, y, 8, font, MUTED);
    y -= 11.5;
  }

  // Decision stamp (right side, beside the checklist), rotated like a rubber stamp.
  const stamp = STAMP[input.decision];
  const sx = W - M - 180;
  const sy = 440;
  const theta = (-8 * Math.PI) / 180;
  const at = (u: number, v: number) => ({ x: sx + u * Math.cos(theta) - v * Math.sin(theta), y: sy + u * Math.sin(theta) + v * Math.cos(theta) });
  const box = (u: number, v: number, w: number, h: number, width: number) => {
    const p0 = at(u, v);
    page.drawRectangle({ x: p0.x, y: p0.y, width: w, height: h, borderColor: stamp.color, borderWidth: width, opacity: 0, borderOpacity: 0.85, rotate: degrees(-8) });
  };
  box(0, 0, 176, 66, 3);
  box(5, 5, 166, 56, 0.9);
  let wordSize = 26;
  while (bold.widthOfTextAtSize(stamp.word, wordSize) > 150) wordSize -= 1;
  const ww = bold.widthOfTextAtSize(stamp.word, wordSize);
  const pw = at(88 - ww / 2, 27);
  page.drawText(stamp.word, { x: pw.x, y: pw.y, size: wordSize, font: bold, color: stamp.color, opacity: 0.9, rotate: degrees(-8) });
  const stampDate = safe(formatTime(input.decidedAt, input.timeZone));
  const dw = bold.widthOfTextAtSize(stampDate, 7);
  const pd = at(88 - dw / 2, 13);
  page.drawText(stampDate, { x: pd.x, y: pd.y, size: 7, font: bold, color: stamp.color, opacity: 0.9, rotate: degrees(-8) });

  // Decision text.
  y = Math.min(y, 420) - 6;
  page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.6, color: LINE });
  y -= 15;
  text('DECISION', M, y, 7.5, bold, MUTED);
  y -= 14;
  text(stamp.word, M, y, 12, bold, stamp.color);
  text(`by ${input.decidedByName} (${input.decidedByRole}), ${formatTime(input.decidedAt, input.timeZone)}`, M + bold.widthOfTextAtSize(stamp.word, 12) + 8, y + 1, 9.5);
  y -= 13;
  if (input.reason) {
    for (const line of wrap(`Reason: ${input.reason}`, font, 9.5, W - 2 * M).slice(0, 4)) {
      text(line, M, y, 9.5);
      y -= 12;
    }
  }
  if (input.supersedes) {
    text(`Decides waitlisted entry of ${input.supersedes.decidedAt} (${input.supersedes.decision}).`, M, y, 8.5, font, MUTED);
    y -= 12;
  }
  text('Checked and decided at the gate by:', M, y - 4, 8.5, font, MUTED);
  text(input.decidedByName, M + 150, y - 4, 10, bold);
  page.drawLine({ start: { x: M + 150, y: y - 7 }, end: { x: M + 330, y: y - 7 }, thickness: 0.5, color: LINE });

  // Seals.
  const sealY = 205;
  const company = await embed(doc, input.seals.company);
  const security = await embed(doc, input.seals.security);
  const sealBox = (img: PDFImage | null, cx: number, label: string, role: string, color: RGB) => {
    if (img) {
      const scale = Math.min(100 / img.width, 100 / img.height);
      page.drawImage(img, { x: cx - (img.width * scale) / 2, y: sealY - (img.height * scale) / 2, width: img.width * scale, height: img.height * scale, opacity: 0.92 });
    } else {
      drawnSeal(page, font, bold, cx, sealY, 48, label, role, color);
    }
    const cap = role === 'Company seal' ? 'Company seal' : 'Security department seal';
    text(cap, cx - font.widthOfTextAtSize(cap, 8) / 2, sealY - 62, 8, font, MUTED);
  };
  sealBox(company, M + 70, input.seals.company.label, 'Company seal', rgb(0.11, 0.25, 0.55));
  sealBox(security, M + 210, input.seals.security.label, 'Security department', rgb(0.45, 0.12, 0.12));

  // Photo thumbnail, if any.
  if (input.photo) {
    const img = await embed(doc, input.photo);
    if (img) {
      const scale = Math.min(150 / img.width, 110 / img.height);
      const w = img.width * scale;
      const h = img.height * scale;
      page.drawImage(img, { x: W - M - w, y: sealY - h / 2 + 5, width: w, height: h });
      text('Load photo at the gate', W - M - w, sealY - h / 2 - 6, 7.5, font, MUTED);
    }
  }

  // Verification footer with QR code.
  const qr = qrcode(0, 'M');
  qr.addData(input.verifyUrl);
  qr.make();
  const n = qr.getModuleCount();
  const qs = 84;
  const cell = qs / n;
  const qx = M;
  const qy = 42;
  page.drawRectangle({ x: 0, y: 0, width: W, height: 140, color: rgb(0.97, 0.98, 0.99) });
  for (let r = 0; r < n; r++)
    for (let c = 0; c < n; c++)
      if (qr.isDark(r, c)) page.drawRectangle({ x: qx + c * cell, y: qy + qs - (r + 1) * cell, width: cell + 0.05, height: cell + 0.05, color: INK });
  const fx = qx + qs + 18;
  text('VERIFY THIS DOCUMENT', fx, 116, 7.5, bold, MUTED);
  text('Scan the code, or open the verification page and enter:', fx, 102, 9);
  text(input.verificationCode.replace(/(.{4})(?=.)/g, '$1-'), fx, 84, 16, mono);
  for (const [i, line] of wrap(input.verifyUrl, font, 7.5, W - fx - M).slice(0, 2).entries()) text(line, fx, 70 - i * 9, 7.5, font, MUTED);
  text(`Record #${input.chainSeq}  -  fingerprint ${input.recordHash.slice(0, 16)}...`, fx, 50, 8, mono, MUTED);
  for (const [i, line] of wrap(
    'Digitally signed by the VMS server when the decision was made. Any change to this file or to the record makes the check fail.',
    font,
    7.5,
    W - fx - M
  ).entries())
    text(line, fx, 36 - i * 9, 7.5, font, MUTED);

  return Buffer.from(await doc.save({ useObjectStreams: false }));
}
