import { Icon } from '@/components/layout/icons';
import { flag } from '@/server/config.mjs';

/** Sign-in goes through The Things Stack's OAuth server (GET /oauth/login). */
export default function LoginForm({ next, error }: { next?: string; error?: string }) {
  const preview = flag('PREVIEW_MODE');
  const href = `/oauth/login${next ? `?next=${encodeURIComponent(next)}` : ''}`;
  return (
    <main className="signin-page">
      <section className="login-card" aria-labelledby="loginTitle">
        <a className="signin-brand" href="/">
          <span className="logo">
            <Icon name="map" size={20} />
          </span>
          <span>
            <strong>Pulse Premises</strong>
            <small>Spatial IoT operations</small>
          </span>
        </a>
        <h1 id="loginTitle">Sign in</h1>
        <p>
          {preview
            ? 'Explore sample buildings, devices and readings in an isolated preview. No account or real radio network is needed.'
            : 'Use your account on The Things Stack to manage sites, buildings, devices, gateways and alarms.'}
        </p>
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        <a className="login-submit" href={href}>
          <span>{preview ? 'Open preview' : 'Sign in with The Things Stack'}</span>
          <Icon name="arrow" size={16} />
        </a>
      </section>
    </main>
  );
}
