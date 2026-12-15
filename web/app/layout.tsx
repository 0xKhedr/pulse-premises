import type { Metadata } from 'next';
import 'ol/ol.css';
import './globals.css';

export const metadata: Metadata = {
  title: 'Smart Building',
  description: 'Monitor buildings, connected devices, gateways and alarms.',
  icons: { icon: '/static/icon.svg' },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return <html lang="en"><head>
    <link rel="stylesheet" href="/static/vendor/fonts.css" />
  </head><body>{children}</body></html>;
}
