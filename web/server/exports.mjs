const secrets = ['app_key', 'api_key', 'password', 'root_key', 'secret', 'token', 'relay_key'];
export function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, secrets.some(part => key.toLowerCase().includes(part)) ? '***hidden***' : redact(child)]));
  return value;
}
function cell(value) {
  let text = value == null ? '' : typeof value === 'object' ? JSON.stringify(redact(value)) : String(value);
  if (/^[\s]*[=+@\-\t\r]/.test(text)) text = "'" + text;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}
export function csv(rows, filename, columns) {
  const safe = rows.map(redact);
  const keys = columns || [...new Set(safe.flatMap(row => Object.keys(row)))];
  const content = [keys.map(cell).join(','), ...safe.map(row => keys.map(key => cell(row[key])).join(','))].join('\r\n') + '\r\n';
  return new Response(content, { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${filename}"`, 'cache-control': 'no-store' } });
}
