'use client';
export default function ErrorPage({ reset }: { reset: () => void }) {
  return (
    <main className="signin-page">
      <section className="login-card" role="alert">
        <div className="badge">Service error</div>
        <h1>Building service unavailable</h1>
        <p>The application could not access its data. Check the server logs and database configuration.</p>
        <div className="system-page-actions">
          <button type="button" className="primary" onClick={reset}>
            Try again
          </button>
          <a className="btn secondary" href="/">
            Return to sign-in
          </a>
        </div>
      </section>
    </main>
  );
}
