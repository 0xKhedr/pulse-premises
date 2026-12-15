export default function NotFoundPage() {
  return (
    <main className="signin-page">
      <section className="login-card">
        <div className="badge">404</div>
        <h1>Page not found</h1>
        <p>The page you requested does not exist or has moved.</p>
        <div className="system-page-actions">
          <a className="primary-button" href="/">
            Return to sign-in
          </a>
        </div>
      </section>
    </main>
  );
}
