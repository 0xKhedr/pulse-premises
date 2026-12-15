/** @type {import('next').NextConfig} */
const config = {
  allowedDevOrigins: ['127.0.0.1'],
  poweredByHeader: false,
  experimental: {
    authInterrupts: true,
  },
  serverExternalPackages: ['sharp', 'ws', 'nodemailer'],
  outputFileTracingIncludes: { '/*': ['./server/**/*.sql', './server/**/*.json'] },
  async headers() {
    return [{ source: '/:path*', headers: [
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'X-Frame-Options', value: 'DENY' },
      { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
      { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
    ] }];
  },
};
export default config;
