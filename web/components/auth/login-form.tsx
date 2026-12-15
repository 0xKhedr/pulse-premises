import { Icon } from '@/components/layout/icons';

/** Sign-in goes through The Things Stack's OAuth server (GET /oauth/login). */
export default function LoginForm({ next, error }: { next?: string; error?: string }) {
  const href = `/oauth/login${next ? `?next=${encodeURIComponent(next)}` : ''}`;
  return (
    <main className="signin-page">
      <section className="login-card" aria-labelledby="loginTitle">
        <a className="signin-brand" href="/">
          <span className="logo">
            <Icon name="building" />
          </span>
          <span>
            <strong>Smart Building</strong>
            <small>Operations console</small>
          </span>
        </a>
        <h1 id="loginTitle">Sign in</h1>
        <p>Use your account on The Things Stack to manage sites, buildings, devices, gateways and alarms.</p>
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        <a className="login-submit" href={href}>
          Sign in with The Things Stack
        </a>
      </section>
    </main>
  );
}
