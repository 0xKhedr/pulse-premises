import type { Metadata } from 'next';
import '@fontsource/ibm-plex-sans/300.css';
import '@fontsource/ibm-plex-sans/400.css';
import '@fontsource/ibm-plex-sans/600.css';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/500.css';
import '@carbon/styles/css/styles.css';
import 'ol/ol.css';
import './globals.css';
import { CarbonThemeProvider } from '@/components/layout/theme-context';

export const metadata: Metadata = {
  title: 'Pulse Premises',
  description: 'Monitor buildings, connected devices, gateways and alerts.',
  icons: { icon: '/static/icon.svg' },
};

const THEME_INIT_SCRIPT = `(function(){try{var t=localStorage.getItem('pulse.carbon.theme');if(t!=='g100')t='white';var r=document.documentElement;r.dataset.theme=t;r.classList.remove('cds--white','cds--g100');r.classList.add(t==='g100'?'cds--g100':'cds--white');r.style.colorScheme=t==='g100'?'dark':'light';}catch(e){}})();`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" data-theme="white" className="cds--white" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body>
        <CarbonThemeProvider>{children}</CarbonThemeProvider>
      </body>
    </html>
  );
}
