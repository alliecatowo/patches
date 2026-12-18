import type { Post } from '@patches/proto/es';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useReducer, useRef, useState, type JSX } from 'react';
import {
  ActivityIndicator,
  Alert,
  SafeAreaView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';

import { restoreSession, signOut } from './api/session.js';
import { requestLeave } from './compose/leave.js';
import { composeTargetKey } from './compose/draft.js';
import { ComposeScreen, type ComposeTarget } from './screens/ComposeScreen.js';
import { HomeScreen } from './screens/HomeScreen.js';
import { LoginScreen } from './screens/LoginScreen.js';
import { NotificationsScreen } from './screens/NotificationsScreen.js';
import { PageScreen } from './screens/PageScreen.js';
import { RegisterScreen } from './screens/RegisterScreen.js';
import { useSession } from './hooks/useSession.js';
import {
  initialSessionNavigation,
  isCurrentSessionActor,
  sessionNavigationReducer,
  type SessionNavigationAction,
} from './navigation/sessionNavigation.js';
import { normalizeHandle } from './pages/document.js';

type AuthView = 'login' | 'register';

/**
 * Top-level shell: sign-in gate, then a manual tab switcher (no react-navigation/expo-router
 * — `docs/research/expo-react-native.md` §1 confirms `blank-typescript` supports this and
 * it keeps this slice's native-dependency surface small).
 */
export default function App(): JSX.Element {
  const actor = useSession();
  const [booting, setBooting] = useState(true);
  const actorId = actor?.id ?? null;
  const currentActorId = useRef(actorId);
  currentActorId.current = actorId;
  const [storedNavigation, dispatchNavigation] = useReducer(
    sessionNavigationReducer,
    actorId,
    initialSessionNavigation,
  );
  // Render the fresh account state on the first render after identity changes; the effect
  // below also commits it so subsequent navigation actions start from the right session.
  const navigation =
    storedNavigation.actorId === actorId ? storedNavigation : initialSessionNavigation(actorId);
  const [authView, setAuthView] = useState<AuthView>('login');

  useEffect(() => {
    dispatchNavigation({ type: 'sessionChanged', actorId });
  }, [actorId]);

  const dispatchForActor = (
    action: Exclude<SessionNavigationAction, { type: 'sessionChanged' }>,
  ): void => {
    if (isCurrentSessionActor(action.actorId, currentActorId.current)) {
      dispatchNavigation(action);
    }
  };

  const leaveGuard = useRef<object | null>(null);
  const leaveComposer = (leave: () => void, signingOut = false): void => {
    requestLeave(
      leaveGuard,
      (discard) => {
        Alert.alert(
          signingOut ? 'Discard draft and sign out?' : 'Discard draft?',
          'Your unsaved changes will be lost.',
          [
            { text: 'Keep editing', style: 'cancel' },
            {
              text: signingOut ? 'Discard and sign out' : 'Discard',
              style: 'destructive',
              onPress: discard,
            },
          ],
        );
      },
      leave,
    );
  };

  const openCompose = (target: ComposeTarget): void => {
    if (actorId !== null) dispatchForActor({ type: 'openCompose', actorId, target });
  };

  const openPage = (handle: string): void => {
    if (actorId !== null) {
      dispatchForActor({ type: 'openPage', actorId, handle: normalizeHandle(handle) });
    }
  };

  const handleSignOut = (): void => {
    void signOut().then((result) => {
      if (!result.localCleared) {
        Alert.alert(
          'Could not clear saved sign-in',
          'You were signed out of this screen, but secure storage could not be cleared. Restart the app and try again.',
        );
      } else if (!result.serverRevoked) {
        Alert.alert(
          'Signed out on this device',
          'The server could not revoke this session. It remains valid until it expires.',
        );
      }
    });
  };

  const [unreachable, setUnreachable] = useState(false);
  const [restoreAttempt, setRestoreAttempt] = useState(0);

  useEffect(() => {
    setBooting(true);
    setUnreachable(false);
    // A transient failure keeps the stored tokens (restoreSession retries with backoff
    // first); only a definitive rejection signs the user out.
    restoreSession()
      .catch(() => setUnreachable(true))
      .finally(() => setBooting(false));
  }, [restoreAttempt]);

  if (booting) {
    return (
      <SafeAreaView style={styles.center}>
        <StatusBar style="light" />
        <ActivityIndicator />
      </SafeAreaView>
    );
  }

  if (actor === null && unreachable) {
    return (
      <SafeAreaView style={styles.center}>
        <StatusBar style="light" />
        <Text style={styles.handle}>Can&apos;t reach the Patches server.</Text>
        <Text style={styles.signOut}>Your session is kept. Check your connection and retry.</Text>
        <TouchableOpacity onPress={() => setRestoreAttempt((n) => n + 1)}>
          <Text style={styles.signOut}>Try again</Text>
        </TouchableOpacity>
      </SafeAreaView>
    );
  }

  if (actor === null) {
    return (
      <SafeAreaView style={styles.screen}>
        <StatusBar style="light" />
        {authView === 'login' ? (
          <LoginScreen onSwitchToRegister={() => setAuthView('register')} />
        ) : (
          <RegisterScreen onSwitchToLogin={() => setAuthView('login')} />
        )}
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.screen}>
      <StatusBar style="light" />
      <View style={styles.topBar}>
        <TouchableOpacity
          style={styles.topHandleButton}
          onPress={() => leaveComposer(() => openPage(actor.handle))}
          hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
        >
          <Text style={styles.handle} numberOfLines={1}>
            @{actor.handle}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity onPress={() => leaveComposer(handleSignOut, true)}>
          <Text style={styles.signOut}>Sign out</Text>
        </TouchableOpacity>
      </View>
      {navigation.pageHandle !== null ? (
        <PageScreen
          handle={navigation.pageHandle}
          onBack={() => dispatchForActor({ type: 'closePage', actorId: actor.id })}
        />
      ) : (
        <>
          <View style={styles.content}>
            {navigation.tab === 'home' ? (
              <HomeScreen
                viewerActorId={actor.id}
                onReply={(post: Post) => openCompose({ kind: 'reply', replyTo: post })}
                onQuote={(post: Post) => openCompose({ kind: 'quote', quote: post })}
                onEdit={(post: Post) => openCompose({ kind: 'edit', editing: post })}
                onOpenPage={openPage}
              />
            ) : null}
            {navigation.tab === 'compose' ? (
              <ComposeScreen
                leaveGuard={leaveGuard}
                key={actor.id + ':' + composeTargetKey(navigation.composeTarget)}
                target={navigation.composeTarget}
                onCancel={() => {
                  leaveComposer(() =>
                    dispatchForActor({ type: 'closeCompose', actorId: actor.id }),
                  );
                }}
                onPosted={() => {
                  dispatchForActor({ type: 'closeCompose', actorId: actor.id });
                }}
              />
            ) : null}
            {navigation.tab === 'notifications' ? <NotificationsScreen /> : null}
          </View>
          <View style={styles.tabBar}>
            <TabButton
              label="Home"
              active={navigation.tab === 'home'}
              onPress={() =>
                leaveComposer(() =>
                  dispatchForActor({ type: 'setTab', actorId: actor.id, tab: 'home' }),
                )
              }
            />
            <TabButton
              label="Post"
              active={navigation.tab === 'compose'}
              onPress={() => {
                if (navigation.tab !== 'compose' || navigation.composeTarget.kind !== 'post')
                  leaveComposer(() => openCompose({ kind: 'post' }));
              }}
            />
            <TabButton
              label="Alerts"
              active={navigation.tab === 'notifications'}
              onPress={() =>
                leaveComposer(() =>
                  dispatchForActor({ type: 'setTab', actorId: actor.id, tab: 'notifications' }),
                )
              }
            />
          </View>
        </>
      )}
    </SafeAreaView>
  );
}

interface TabButtonProps {
  label: string;
  active: boolean;
  onPress: () => void;
}

function TabButton({ label, active, onPress }: TabButtonProps): JSX.Element {
  return (
    <TouchableOpacity style={styles.tabButton} onPress={onPress}>
      <Text style={active ? styles.tabLabelActive : styles.tabLabel}>{label}</Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#0b0b0c' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: '#0b0b0c' },
  topBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#2a2a2c',
  },
  handle: { color: '#fff', fontWeight: '700', flexShrink: 1 },
  topHandleButton: { flexShrink: 1 },
  signOut: { color: '#7c9cff' },
  content: { flex: 1 },
  tabBar: {
    flexDirection: 'row',
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: '#2a2a2c',
  },
  tabButton: { flex: 1, paddingVertical: 12, alignItems: 'center' },
  tabLabel: { color: '#888' },
  tabLabelActive: { color: '#fff', fontWeight: '700' },
});
