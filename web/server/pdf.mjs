// Minimal pure-JS PDF 1.4 report generator (no native or external dependencies).
// Produces a clean, multi-section A4 report with title, metadata, KPI table, and notes.

function pdfEscape(text) {
  return String(text ?? '')
    .replace(/[^\x20-\x7e]/g, ch => ({ '°': ' deg', 'µ': 'u', '²': '2', '₂': '2', '³': '3', '—': '-', '–': '-', '·': '-', '›': '>' }[ch] ?? ''))
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

/**
 * Builds a valid single- or multi-page A4 PDF Buffer from structured report lines.
 * lines: Array<{ kind: 'h1' | 'h2' | 'text' | 'row' | 'rule', text?: string, cols?: string[] }>
 */
export function renderSimplePdf(lines) {
  const pageW = 595;
  const pageH = 842;
  const marginX = 48;
  const topY = 792;
  const bottomY = 54;

  const pages = [];
  let cmds = [];
  let y = topY;

  const newPage = () => {
    if (cmds.length) pages.push(cmds.join('\n'));
    cmds = [];
    y = topY;
  };
  const ensure = needed => {
    if (y - needed < bottomY) newPage();
  };

  for (const item of lines) {
    if (item.kind === 'h1') {
      ensure(32);
      cmds.push(`BT /F2 18 Tf ${marginX} ${y} Td (${pdfEscape(item.text)}) Tj ET`);
      y -= 26;
    } else if (item.kind === 'h2') {
      ensure(26);
      y -= 6;
      cmds.push(`BT /F2 12 Tf ${marginX} ${y} Td (${pdfEscape(item.text)}) Tj ET`);
      y -= 18;
    } else if (item.kind === 'rule') {
      ensure(12);
      cmds.push(`0.85 G 0.7 w ${marginX} ${y + 4} m ${pageW - marginX} ${y + 4} l S 0 G`);
      y -= 10;
    } else if (item.kind === 'row' && Array.isArray(item.cols)) {
      ensure(16);
      const colWidths = [165, 110, 90, 134];
      let x = marginX;
      const font = item.bold ? '/F2' : '/F1';
      for (let i = 0; i < item.cols.length; i++) {
        cmds.push(`BT ${font} 9.5 Tf ${x} ${y} Td (${pdfEscape(item.cols[i]).slice(0, 48)}) Tj ET`);
        x += colWidths[i] ?? 100;
      }
      y -= 15;
    } else {
      ensure(16);
      cmds.push(`BT /F1 10 Tf ${marginX} ${y} Td (${pdfEscape(item.text).slice(0, 95)}) Tj ET`);
      y -= 15;
    }
  }
  if (cmds.length || !pages.length) pages.push(cmds.join('\n'));

  // Object layout:
  // 1: Catalog, 2: Pages, 3: Font F1 (Helvetica), 4: Font F2 (Helvetica-Bold)
  // For each page i: 5 + 2*i = Page object, 6 + 2*i = Content stream
  const objects = [];
  const pageRefs = pages.map((_, i) => `${5 + i * 2} 0 R`).join(' ');
  objects.push(`1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`);
  objects.push(`2 0 obj << /Type /Pages /Kids [${pageRefs}] /Count ${pages.length} >> endobj`);
  objects.push(`3 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj`);
  objects.push(`4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >> endobj`);

  for (let i = 0; i < pages.length; i++) {
    const pageObj = 5 + i * 2;
    const contentObj = 6 + i * 2;
    const stream = pages[i];
    const len = Buffer.byteLength(stream, 'utf8');
    objects.push(`${pageObj} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentObj} 0 R >> endobj`);
    objects.push(`${contentObj} 0 obj << /Length ${len} >>\nstream\n${stream}\nendstream\nendobj`);
  }

  let body = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, 'utf8'));
    body += `${obj}\n`;
  }
  const xrefPos = Buffer.byteLength(body, 'utf8');
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(body, 'utf8');
}
