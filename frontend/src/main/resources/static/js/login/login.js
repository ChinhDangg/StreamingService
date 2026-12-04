document.getElementById('login-form').addEventListener('submit', async function (e) {
    e.preventDefault();
    const username = document.getElementById('email').value;
    const login = {
        username: btoa(username),
        password: btoa(document.getElementById('password').value),
    }
    const response = await fetch('/auth/login', {
        method: 'POST',
        credentials: "include",
        body: JSON.stringify(login),
        headers: {
            'Content-Type': 'application/json',
            'X-Login-Username': username,
        }
    });
    if (response.ok) {
        const params = new URLSearchParams(window.location.search);
        window.location.href = safeRedirect(params.get('r'));
    } else {
        const loginErrorContainer = document.getElementById('login-error');
        loginErrorContainer.textContent = await response.text();
        loginErrorContainer.classList.remove('hidden');
    }
});

function safeRedirect(r) {
    try {
        const u = new URL(r || '/', window.location.origin);
        return u.origin === window.location.origin ? u.pathname + u.search + u.hash : '/';
    } catch {
        return '/';
    }
}