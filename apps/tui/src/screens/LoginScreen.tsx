import { useCallback, useEffect, useRef, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import type { ReactElement } from 'react';

import { PASSWORD_AUTH_MODE } from '../api/wire/enums.js';

import type { PatchesApi } from '../api/client.js';
import { describeGrpcError, type FriendlyError } from '../api/errors.js';
import { sshAuthSock } from '../auth/ssh-agent.js';
import { performSshLogin } from '../auth/ssh-login.js';
import type { ActiveSession, SessionManager } from '../auth/session.js';
import { resolveSshIdentity } from '../cli/auth-shared.js';
import { useToneProps } from '../theme/index.js';

export interface LoginScreenProps {
  api: PatchesApi;
  sessionManager: SessionManager;
  env: NodeJS.ProcessEnv;
  onCancel: () => void;
  onSuccess: (session: ActiveSession) => void;
  isActive: boolean;
}

type Mode = 'choose' | 'password' | 'ssh' | 'unavailable';
type Field = 'emailOrHandle' | 'password';
type Status =
  { status: 'idle' } | { status: 'submitting' } | { status: 'error'; error: FriendlyError };

/**
 * Inline `L` login (deferred half of P1-007, spec §33/§166/§169). Password is
 * the default path; SSH-key login reuses `performSshLogin`/`resolveSshIdentity`
 * (already built for the CLI) rather than duplicating the handshake, and only
 * offers itself when an agent is actually reachable.
 */
export function LoginScreen({
  api,
  sessionManager,
  env,
  onCancel,
  onSuccess,
  isActive,
}: LoginScreenProps): ReactElement {
  const toneColor = useToneProps();
  const sshAvailable = sshAuthSock(env) !== undefined;
  const initialMode: Mode = sshAvailable ? 'choose' : 'password';
  const [mode, setMode] = useState<Mode>(initialMode);
  const modeRef = useRef<Mode>(initialMode);
  const sshAutoStartedRef = useRef(false);
  const envRef = useRef(env);
  const onSuccessRef = useRef(onSuccess);
  const [field, setField] = useState<Field>('emailOrHandle');
  const [emailOrHandle, setEmailOrHandle] = useState('');
  const [password, setPassword] = useState('');
  const [status, setStatus] = useState<Status>({ status: 'idle' });
  const [passwordAuthOff, setPasswordAuthOff] = useState(false);

  useEffect(() => {
    envRef.current = env;
    onSuccessRef.current = onSuccess;
  }, [env, onSuccess]);

  const transitionMode = useCallback((next: Mode): void => {
    modeRef.current = next;
    setMode(next);
  }, []);

  const submitSsh = useCallback(async (): Promise<void> => {
    setStatus({ status: 'submitting' });
    const resolved = await resolveSshIdentity(undefined, envRef.current);
    if ('error' in resolved) {
      setStatus({
        status: 'error',
        error: { title: resolved.error, hint: '', retryable: false, code: 0 },
      });
      return;
    }
    try {
      const response = await performSshLogin({
        api,
        nodeDomain: api.target,
        identity: resolved.identity,
        publicKeyOpenssh: resolved.publicKeyOpenssh,
        socketPath: resolved.socketPath,
      });
      const session = await sessionManager.applySshLoginResult(response);
      onSuccessRef.current(session);
    } catch (error) {
      setStatus({ status: 'error', error: describeGrpcError(error, api.target) });
    }
  }, [api, sessionManager]);

  // P15-002: hide the password field entirely — not merely disable it — once we learn this
  // node has opted out of PASSWORD_AUTH. Runs once per mount; tolerant of an unreachable node
  // the same way every other node-capability read in this app is (password stays offered until
  // proven otherwise, rather than the screen failing to render at all).
  useEffect(() => {
    let cancelled = false;
    api
      .getAuthPolicy()
      .then(({ passwordAuth }) => {
        if (cancelled || passwordAuth !== PASSWORD_AUTH_MODE.OFF) return;
        setPasswordAuthOff(true);
        if (modeRef.current !== 'password' && modeRef.current !== 'choose') return;
        if (sshAvailable) {
          transitionMode('ssh');
          if (!sshAutoStartedRef.current) {
            sshAutoStartedRef.current = true;
            void submitSsh();
          }
          return;
        }
        transitionMode('unavailable');
      })
      .catch(() => {
        // See the comment above — an unreachable node just leaves password offered.
      });
    return () => {
      cancelled = true;
    };
  }, [api, sshAvailable, submitSsh, transitionMode]);

  async function submitPassword(): Promise<void> {
    const trimmed = emailOrHandle.trim();
    if (trimmed === '' || password === '') {
      setStatus({
        status: 'error',
        error: {
          title: 'Enter both your email or handle and password.',
          hint: 'Tab switches fields; Esc cancels.',
          retryable: false,
          code: 0,
        },
      });
      if (trimmed === '') setField('emailOrHandle');
      else setField('password');
      return;
    }
    setStatus({ status: 'submitting' });
    try {
      const session = await sessionManager.loginWithPassword(trimmed, password);
      onSuccessRef.current(session);
    } catch (error) {
      setStatus({
        status: 'error',
        error: describeGrpcError(error, api.target, { context: 'credentials' }),
      });
    }
  }

  useInput(
    (input, key) => {
      if (status.status === 'submitting') return;

      // 'Q' is only a cancel shortcut outside the password field — a password
      // is free-form text and must be able to contain a literal "Q".
      if (key.escape || (input === 'Q' && mode !== 'password')) {
        onCancel();
        return;
      }

      if (mode === 'choose') {
        if (input === 'p' && !passwordAuthOff) transitionMode('password');
        else if (input === 's') {
          transitionMode('ssh');
          void submitSsh();
        }
        return;
      }

      if (mode === 'ssh') {
        if (status.status === 'error') {
          if (input === 'r') void submitSsh();
          else if (input === 'p' && !passwordAuthOff) {
            transitionMode('password');
            setStatus({ status: 'idle' });
          }
        }
        return;
      }

      if (mode === 'unavailable') return;
      if (mode === 'password') {
        if (key.tab) {
          setField((current) => (current === 'emailOrHandle' ? 'password' : 'emailOrHandle'));
          return;
        }
        if (key.return) {
          if (field === 'emailOrHandle') setField('password');
          else void submitPassword();
          return;
        }
        if (key.backspace || key.delete) {
          if (status.status === 'error') setStatus({ status: 'idle' });
          if (field === 'emailOrHandle') setEmailOrHandle((value) => value.slice(0, -1));
          else setPassword((value) => value.slice(0, -1));
          return;
        }
        if (key.ctrl || key.meta) return;
        if (input.length > 0) {
          if (status.status === 'error') setStatus({ status: 'idle' });
          if (field === 'emailOrHandle') setEmailOrHandle((value) => value + input);
          else setPassword((value) => value + input);
        }
      }
    },
    { isActive },
  );

  if (mode === 'choose') {
    return (
      <Box flexDirection="column">
        <Text {...toneColor('accent')} bold>
          Sign in to {api.target}
        </Text>
        <Text>{passwordAuthOff ? '(s)sh key?' : '(p)assword or (s)sh key?'}</Text>
        <Text {...toneColor('muted')} dimColor>
          New here? Run `patches register` in a terminal.
        </Text>
        <Text {...toneColor('muted')} dimColor>
          Esc cancel
        </Text>
      </Box>
    );
  }

  if (mode === 'unavailable') {
    return (
      <Box flexDirection="column">
        <Text {...toneColor('accent')} bold>
          Sign in to {api.target}
        </Text>
        <Text {...toneColor('error')} bold>
          This node does not accept password sign-in and no SSH agent is reachable here.
        </Text>
        <Text {...toneColor('muted')} dimColor>
          Run `patches login --recovery` from a terminal, or connect an SSH agent. Esc cancel
        </Text>
      </Box>
    );
  }

  if (mode === 'ssh') {
    return (
      <Box flexDirection="column">
        <Text {...toneColor('accent')} bold>
          Sign in to {api.target}
        </Text>
        {status.status === 'submitting' ? (
          <Text {...toneColor('muted')} dimColor>
            Signing in with your SSH agent…
          </Text>
        ) : status.status === 'error' ? (
          <>
            <Text {...toneColor('error')} bold>
              {status.error.title}
            </Text>
            {status.error.hint === '' ? null : (
              <Text {...toneColor('muted')} dimColor>
                {status.error.hint}
              </Text>
            )}
            <Text {...toneColor('muted')} dimColor>
              {passwordAuthOff ? 'r retry · Esc cancel' : 'r retry · p password · Esc cancel'}
            </Text>
          </>
        ) : null}
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      <Text {...toneColor('accent')} bold>
        Sign in to {api.target}
      </Text>
      <Box marginTop={1} flexDirection="column">
        <LoginField
          label="email or handle"
          value={emailOrHandle}
          focused={field === 'emailOrHandle'}
        />
        <LoginField label="password" value={password} focused={field === 'password'} mask />
      </Box>
      {status.status === 'error' ? (
        <>
          <Text {...toneColor('error')} bold>
            {status.error.title}
          </Text>
          {status.error.hint === '' ? null : (
            <Text {...toneColor('muted')} dimColor>
              {status.error.hint}
            </Text>
          )}
        </>
      ) : null}
      <Text {...toneColor('muted')} dimColor>
        {status.status === 'submitting'
          ? 'Signing in…'
          : 'Tab switch field · Enter next/submit · Esc cancel'}
      </Text>
      <Text {...toneColor('muted')} dimColor>
        New here? Run `patches register` in a terminal.
      </Text>
    </Box>
  );
}

function LoginField({
  label,
  value,
  focused,
  mask = false,
}: {
  label: string;
  value: string;
  focused: boolean;
  mask?: boolean;
}): ReactElement {
  const toneColor = useToneProps();
  const shown = mask ? '*'.repeat(value.length) : value;
  return (
    <Box>
      <Box width={18}>
        <Text {...toneColor(focused ? 'accent' : 'muted')} bold={focused} dimColor={!focused}>
          {focused ? '> ' : '  '}
          {label}
        </Text>
      </Box>
      <Text {...toneColor(focused ? 'accent' : 'foreground')} bold={focused}>
        {shown}
        {focused ? '█' : ''}
      </Text>
    </Box>
  );
}
