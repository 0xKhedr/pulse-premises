export default function ForbiddenPage() {
  return (
    <main className="signin-page">
      <section className="login-card">
        <div className="badge">403</div>
        <h1>Access denied</h1>
        <p>Your account does not have permission to view this page.</p>
        <div className="system-page-actions">
          <a className="primary-button" href="/">
            Return to sign-in
          </a>
        </div>
      </section>
    </main>
  );
}
