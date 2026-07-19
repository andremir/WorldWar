// Firebase client auth. The config is read from VITE_FIREBASE_* env vars (see
// client/.env.example) — a public repo ships no project reference, and anyone
// who forks it points at their own Firebase project. Firebase web config values
// are public identifiers anyway (access is governed by Firebase Auth + authorized
// domains), but keeping them out of source means a fork can't touch your project.
// When unconfigured, account sign-in is unavailable and the client offers only
// guest play.
import { initializeApp } from 'firebase/app';
import {
  GoogleAuthProvider,
  createUserWithEmailAndPassword,
  getAuth,
  onAuthStateChanged,
  onIdTokenChanged,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
};

/** True when a Firebase project is configured. When false, only guest play is
 * offered (the client hides the account sign-in forms). */
export const firebaseConfigured = !!firebaseConfig.apiKey;

const app = firebaseConfigured ? initializeApp(firebaseConfig) : null;
export const auth = app ? getAuth(app) : null;
const googleProvider = new GoogleAuthProvider();
const notConfigured = () => Promise.reject(new Error('Firebase is not configured — set VITE_FIREBASE_* or play as guest.'));

export function currentEmail(): string | null {
  return auth?.currentUser?.email ?? null;
}

export function watchUser(cb: (user: User | null) => void) {
  if (auth) onAuthStateChanged(auth, cb);
}

/** Fires whenever the ID token is refreshed, so we can re-auth the socket.
 * With no Firebase, fires once with null so the app shows the (guest) sign-in screen. */
export function watchToken(cb: (user: User | null) => void) {
  if (auth) onIdTokenChanged(auth, cb);
  else cb(null);
}

export function signInWithGoogle() {
  return auth ? signInWithPopup(auth, googleProvider) : notConfigured();
}

export function signInWithEmail(email: string, password: string) {
  return auth ? signInWithEmailAndPassword(auth, email, password) : notConfigured();
}

export function registerWithEmail(email: string, password: string) {
  return auth ? createUserWithEmailAndPassword(auth, email, password) : notConfigured();
}

export function logOut() {
  return auth ? signOut(auth) : Promise.resolve();
}

/** A human-friendly message for the common Firebase auth error codes. */
export function authErrorMessage(err: unknown): string {
  const code = (err as { code?: string })?.code ?? '';
  switch (code) {
    case 'auth/invalid-email':
      return 'That email address looks invalid.';
    case 'auth/missing-password':
      return 'Enter a password.';
    case 'auth/weak-password':
      return 'Password should be at least 6 characters.';
    case 'auth/email-already-in-use':
      return 'That email already has an account — try signing in instead.';
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return 'Wrong email or password.';
    case 'auth/popup-closed-by-user':
      return 'Google sign-in was cancelled.';
    case 'auth/too-many-requests':
      return 'Too many attempts. Try again in a moment.';
    default:
      return (err as { message?: string })?.message ?? 'Sign-in failed.';
  }
}
