import { action, useSubmission } from '@solidjs/router';
import { LoaderCircleIcon } from 'lucide-solid';
import { createSignal, onMount, Show } from 'solid-js';
import { Button } from '@/components/ui';
import { signIn } from './api';
import { Logo } from './workbench/chrome';
import './account/login.css';

// POST /api/auth/login sets the session cookie. A finished action revalidates every query, so the auth gate
// (authQuery) reads the new session and the pages behind it load.
const signInAction = action(async (form: FormData) => {
  await signIn({ username: String(form.get('username') ?? ''), password: String(form.get('password') ?? '') });
}, 'sign-in');

/** The only page shown while sign-in is on and there is no session. */
export function Login() {
  const submission = useSubmission(signInAction);
  const [password, setPassword] = createSignal('');
  let passwordField!: HTMLInputElement;
  onMount(() => passwordField.focus());

  return (
    <div class="login">
      <div class="login-card">
        <span class="brand"><Logo /><span>runverse</span></span>
        <div class="login-intro">
          <h1>Sign in</h1>
          <p>
            Use the admin username and password shown when Runverse first started. Run <code>docker compose logs api</code> to
            find them, or <code>./scripts/auth.sh reset</code> for a new password.
          </p>
        </div>
        {/* A disabled submit button also blocks Enter, so there is never a second request in flight. */}
        <form class="login-form" action={signInAction} method="post">
          <div class="login-field">
            <label class="field-label" for="login-user">Username</label>
            <input id="login-user" name="username" class="field field-sm" value="admin" autocomplete="username" spellcheck={false} />
          </div>
          <div class="login-field">
            <label class="field-label" for="login-pass">Password</label>
            <input
              id="login-pass" name="password" class="field field-sm" type="password" autocomplete="current-password"
              ref={passwordField} value={password()} onInput={e => setPassword(e.currentTarget.value)}
            />
          </div>
          <p class="login-error" role="status">{submission.error?.message ?? ''}</p>
          <Button type="submit" size="sm" disabled={submission.pending || !password()}>
            <Show when={submission.pending}><LoaderCircleIcon class="spin" /></Show>
            {submission.pending ? 'Signing in…' : 'Sign in'}
          </Button>
        </form>
      </div>
    </div>
  );
}
