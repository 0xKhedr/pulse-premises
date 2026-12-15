import path from 'node:path';
process.env.DB_FILE=path.resolve(process.env.SBMS_PREVIEW_DB || '../build/next-preview.db');
process.env.PREVIEW_MODE='true';process.env.ADMIN_EMAIL='admin@preview.local';process.env.ADMIN_PASSWORD='Preview123!';
process.env.TTN_AUTO_SETUP_ENABLED='false';process.env.THINGSBOARD_ENABLED='false';process.env.ALERT_EMAIL_ENABLED='false';process.env.COOKIE_SECURE='false';
const {seedPreview}=await import('./server/preview.mjs');seedPreview();
console.log('Preview account: admin@preview.local / Preview123!');
await import('./server.mjs');
