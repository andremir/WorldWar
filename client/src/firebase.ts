// Firebase client auth. These config values are public identifiers (safe to
// ship in the browser) — access is governed by Firebase Auth + authorized
// domains, not by hiding this config.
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
  apiKey: 'AIzaSyAIWmd07cuOYVcTs8MIJZpMWRVae0H_opw',
  authDomain: 'worldwar-game-0276.firebaseapp.com',
  projectId: 'worldwar-game-0276',
  storageBucket: 'worldwar-game-0276.firebasestorage.app',
  messagingSenderId: '604765194627',
  appId: '1:604765194627:web:c6ffe7a45b5025d0ea4eb6',
};

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
const googleProvider = new GoogleAuthProvider();

export function currentEmail(): string | null {
  return auth.currentUser?.email ?? null;
}

export function watchUser(cb: (user: User | null) => void) {
  onAuthStateChanged(auth, cb);
}

/** Fires whenever the ID token is refreshed, so we can re-auth the socket. */
export function watchToken(cb: (user: User | null) => void) {
  onIdTokenChanged(auth, cb);
}

export function signInWithGoogle() {
  return signInWithPopup(auth, googleProvider);
}

export function signInWithEmail(email: string, password: string) {
  return signInWithEmailAndPassword(auth, email, password);
}

export function registerWithEmail(email: string, password: string) {
  return createUserWithEmailAndPassword(auth, email, password);
}

export function logOut() {
  return signOut(auth);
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
