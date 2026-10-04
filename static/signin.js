document.addEventListener('DOMContentLoaded', () => {
    const form = document.getElementById('loginForm');
    const password = document.getElementById('password');
    const toggle = document.getElementById('togglePassword');
    const button = document.getElementById('loginButton');
    const errorBox = document.getElementById('errorBox');
    let pending = false;
    toggle.addEventListener('click', () => {
        const show = password.type === 'password';
        password.type = show ? 'text' : 'password';
        toggle.textContent = show ? 'Hide' : 'Show';
        toggle.setAttribute('aria-pressed', String(show));
        toggle.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    });
    form.addEventListener('submit', async event => {
        event.preventDefault();
        if (pending || !form.reportValidity()) return;
        pending = true; button.disabled = true; button.textContent = 'Signing in…';
        errorBox.hidden = true; form.setAttribute('aria-busy', 'true');
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15000);
        try {
            const response = await fetch('/auth/login', {
                method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                signal: controller.signal,
                body: JSON.stringify({
                    email: form.elements.email.value.trim(), password: password.value,
                    expected_role: form.dataset.loginRole,
                    next: new URLSearchParams(location.search).get('next') || ''
                })
            });
            const data = await response.json();
            if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Sign-in failed. Check your email and password.');
            if (!data.redirect_to) throw new Error('Sign-in could not be completed. Please try again.');
            location.assign(data.redirect_to);
        } catch (error) {
            errorBox.textContent = error.name === 'AbortError' ? 'Sign-in timed out. Please try again.' : error instanceof TypeError ? 'Could not connect. Check your connection and try again.' : error.message;
            errorBox.hidden = false;
        } finally {
            clearTimeout(timeout); pending = false; button.disabled = false;
            button.textContent = 'Sign in'; form.setAttribute('aria-busy', 'false');
        }
    });
});
