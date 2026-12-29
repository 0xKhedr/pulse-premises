import sharp from 'sharp';

/**
 * Generates crisp architectural floor plan PNG buffers (1200x800) from room definitions.
 * Coordinates use the Pulse floor-plan frame: pixels, origin at top-left, y increasing down.
 */
export async function renderFloorPlanPng({ title, subtitle, rooms = [], corridors = [], fixtures = [], width = 1200, height = 800 }) {
  const esc = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  const corridorSvg = corridors.map(c =>
    `<rect x="${c.x}" y="${c.y}" width="${c.w}" height="${c.h}" fill="#f1f5f9" stroke="#cbd5e1" stroke-width="2" rx="4"/>`,
  ).join('');

  const roomSvg = rooms.map(r => {
    const fill = r.fill || '#ffffff';
    const labelX = r.x + r.w / 2;
    const labelY = r.y + Math.min(44, r.h * 0.28);
    const subY = labelY + 20;
    const door = r.door
      ? `<line x1="${r.door.x1}" y1="${r.door.y1}" x2="${r.door.x2}" y2="${r.door.y2}" stroke="#ffffff" stroke-width="8"/>
         <line x1="${r.door.x1}" y1="${r.door.y1}" x2="${r.door.x2}" y2="${r.door.y2}" stroke="#0f62fe" stroke-width="2" stroke-dasharray="6 4"/>`
      : '';
    return `
      <g>
        <rect x="${r.x}" y="${r.y}" width="${r.w}" height="${r.h}" fill="${fill}" stroke="#475569" stroke-width="5" rx="3"/>
        ${door}
        <text x="${labelX}" y="${labelY}" text-anchor="middle" fill="#1e293b" font-family="Segoe UI, Arial, sans-serif" font-size="18" font-weight="600">${esc(r.label)}</text>
        ${r.sub ? `<text x="${labelX}" y="${subY}" text-anchor="middle" fill="#64748b" font-family="Segoe UI, Arial, sans-serif" font-size="13">${esc(r.sub)}</text>` : ''}
      </g>`;
  }).join('');

  const fixtureSvg = fixtures.map(f => {
    if (f.kind === 'desk-grid') {
      const rects = [];
      for (let row = 0; row < f.rows; row++) {
        for (let col = 0; col < f.cols; col++) {
          const dx = f.x + col * (f.dw + f.gapX);
          const dy = f.y + row * (f.dh + f.gapY);
          rects.push(`<rect x="${dx}" y="${dy}" width="${f.dw}" height="${f.dh}" fill="#e2e8f0" stroke="#cbd5e1" stroke-width="1.5" rx="3"/>`);
        }
      }
      return rects.join('');
    }
    if (f.kind === 'table') {
      return `<rect x="${f.x}" y="${f.y}" width="${f.w}" height="${f.h}" fill="#dbeafe" stroke="#93c5fd" stroke-width="2" rx="${f.rx ?? 18}"/>`;
    }
    if (f.kind === 'rack') {
      return `<rect x="${f.x}" y="${f.y}" width="${f.w}" height="${f.h}" fill="#cbd5e1" stroke="#64748b" stroke-width="2" rx="2"/>`;
    }
    if (f.kind === 'equipment') {
      return `<rect x="${f.x}" y="${f.y}" width="${f.w}" height="${f.h}" fill="#fef3c7" stroke="#d97706" stroke-width="2" rx="4"/>`;
    }
    if (f.kind === 'stairs') {
      const steps = [];
      const count = Math.max(4, Math.floor(f.h / 12));
      for (let i = 1; i < count; i++) {
        const y = f.y + (f.h / count) * i;
        steps.push(`<line x1="${f.x}" y1="${y}" x2="${f.x + f.w}" y2="${y}" stroke="#94a3b8" stroke-width="1.5"/>`);
      }
      return `<rect x="${f.x}" y="${f.y}" width="${f.w}" height="${f.h}" fill="#e2e8f0" stroke="#64748b" stroke-width="2"/>${steps.join('')}`;
    }
    return '';
  }).join('');

  // Subtle architectural grid
  const gridLines = [];
  for (let gx = 60; gx < width; gx += 60) gridLines.push(`<line x1="${gx}" y1="40" x2="${gx}" y2="${height - 40}" stroke="#e2e8f0" stroke-width="1"/>`);
  for (let gy = 60; gy < height; gy += 60) gridLines.push(`<line x1="40" y1="${gy}" x2="${width - 40}" y2="${gy}" stroke="#e2e8f0" stroke-width="1"/>`);

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <rect width="${width}" height="${height}" fill="#f8fafc"/>
    <g opacity="0.55">${gridLines.join('')}</g>
    <rect x="44" y="44" width="${width - 88}" height="${height - 108}" fill="#f1f5f9" stroke="#334155" stroke-width="8" rx="6"/>
    ${corridorSvg}
    ${roomSvg}
    ${fixtureSvg}
    <g>
      <rect x="44" y="${height - 54}" width="${width - 88}" height="38" fill="#1e293b" rx="4"/>
      <text x="64" y="${height - 30}" fill="#f8fafc" font-family="Segoe UI, Arial, sans-serif" font-size="16" font-weight="600">${esc(title)}</text>
      <text x="${width - 64}" y="${height - 30}" text-anchor="end" fill="#94a3b8" font-family="Segoe UI, Arial, sans-serif" font-size="13">${esc(subtitle)}</text>
    </g>
  </svg>`;

  const rendered = await sharp(Buffer.from(svg)).png().toBuffer({ resolveWithObject: true });
  return { data: rendered.data, width: rendered.info.width, height: rendered.info.height };
}
