// Firebase ID-token verification. Verifying tokens needs only the project ID —
// the Admin SDK checks the signature against Google's public certs and that the
// token's audience/issuer match this project. No service-account secret required.
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

export const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID ?? 'worldwar-game-0276';

initializeApp({ projectId: FIREBASE_PROJECT_ID });

export interface VerifiedUser {
  uid: string;
  email: string | null;
  name: string | null;
}

export async function verifyIdToken(idToken: string): Promise<VerifiedUser> {
  const decoded = await getAuth().verifyIdToken(idToken);
  return {
    uid: decoded.uid,
    email: decoded.email ?? null,
    name: (decoded.name as string | undefined) ?? null,
  };
}
