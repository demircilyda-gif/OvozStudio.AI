import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  User,
} from 'firebase/auth';
import {
  getFirestore,
  initializeFirestore,
  doc,
  getDoc,
  setDoc,
  updateDoc,
  getDocFromServer,
  serverTimestamp,
  collection,
  query,
  where,
  orderBy,
  getDocs,
  limit,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';
import { authFetch } from './utils/authFetch';

// Initialize Firebase
const app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApp();
export const auth = getAuth(app);

// Force HTTP long-polling so proxied/iframe/corporate networks never stall on WebChannel for 10s
function initFirestoreInstance() {
  const databaseId = firebaseConfig.firestoreDatabaseId as string;
  try {
    return initializeFirestore(
      app,
      {
        experimentalForceLongPolling: true,
        experimentalLongPollingOptions: { timeoutSeconds: 20 },
      },
      databaseId
    );
  } catch {
    return getFirestore(app, databaseId);
  }
}
export const db = initFirestoreInstance();
export const googleProvider = new GoogleAuthProvider();

// System Owner & Admin Email list from environment or default
export const ADMIN_EMAILS: string[] = (
  (import.meta.env.VITE_ADMIN_EMAILS as string) ||
  'demircilyda@gmail.com'
)
  .split(',')
  .map((e) => e.trim().toLowerCase())
  .filter(Boolean);

export const ADMIN_EMAIL = ADMIN_EMAILS[0] || 'demircilyda@gmail.com';

// User Profile Interface
export interface AppUserProfile {
  uid: string;
  email: string;
  displayName: string;
  photoURL?: string;
  role: 'admin' | 'user';
  tier: 'free' | 'pro' | 'unlimited';
  creditsRemaining: number;
  createdAt: any;
  updatedAt: any;
}

// Test Connection as required by Firebase skill
async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.warn('Firebase connection notice: client appears offline.');
    }
  }
}
testConnection();

// Check if user is admin strictly by verified email (never from document role)
export function isUserAdmin(email?: string | null): boolean {
  if (!email) return false;
  return ADMIN_EMAILS.includes(email.trim().toLowerCase());
}

// Get or initialize user profile (authoritative server /api/user/sync first, never resets spent credits)
export async function getOrCreateUserProfile(user: User): Promise<AppUserProfile> {
  const userRef = doc(db, 'users', user.uid);
  const isAdmin = isUserAdmin(user.email);
  const defaultDisplayName = user.displayName || user.email?.split('@')[0] || 'Foydalanuvchi';

  // 1. Primary path: sync with authoritative server ledger (/api/user/sync checks Firestore + localStore before granting 5 credits once)
  try {
    const idToken = await user.getIdToken();
    const syncRes = await fetch('/api/user/sync', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        displayName: defaultDisplayName,
        photoURL: user.photoURL || '',
      }),
    });

    if (syncRes.ok) {
      const syncData = await syncRes.json();
      if (syncData?.profile) {
        const serverProfile: AppUserProfile = {
          uid: user.uid,
          email: user.email || syncData.profile.email || '',
          displayName: syncData.profile.displayName || defaultDisplayName,
          photoURL: user.photoURL || syncData.profile.photoURL || '',
          role: isAdmin ? 'admin' : (syncData.profile.role === 'admin' ? 'admin' : 'user'),
          tier: isAdmin ? 'unlimited' : (syncData.profile.tier || 'free'),
          creditsRemaining: isAdmin
            ? 999999
            : typeof syncData.profile.creditsRemaining === 'number'
              ? syncData.profile.creditsRemaining
              : 5,
          createdAt: syncData.profile.createdAt || new Date().toISOString(),
          updatedAt: syncData.profile.updatedAt || new Date().toISOString(),
        };

        // Sync non-protected profile metadata in Firestore in the background so login never stalls on network latency
        void (async () => {
          try {
            const snap = await getDoc(userRef);
            if (!snap.exists()) {
              await setDoc(userRef, serverProfile, { merge: true });
            } else {
              await updateDoc(userRef, {
                displayName: serverProfile.displayName,
                photoURL: serverProfile.photoURL || '',
                updatedAt: new Date().toISOString(),
              });
            }
          } catch {
            // Firestore rules protect creditsRemaining/role/tier from client mutation; server Admin SDK handles ledger writes
          }
        })();

        return serverProfile;
      }
    }
  } catch (syncErr) {
    console.warn('Authoritative /api/user/sync fallback notice:', syncErr);
  }

  // 2. Fallback path if server endpoint is temporarily unreachable: read existing Firestore doc without resetting balance
  try {
    const snap = await getDoc(userRef);
    if (snap.exists()) {
      const data = snap.data() as AppUserProfile;
      return {
        ...data,
        uid: user.uid,
        email: user.email || data.email || '',
        displayName: user.displayName || data.displayName || defaultDisplayName,
        photoURL: user.photoURL || data.photoURL || '',
        role: isAdmin ? 'admin' : (data.role || 'user'),
        tier: isAdmin ? 'unlimited' : (data.tier || 'free'),
        creditsRemaining: isAdmin
          ? 999999
          : typeof data.creditsRemaining === 'number'
            ? data.creditsRemaining
            : 5,
        updatedAt: data.updatedAt || new Date().toISOString(),
      };
    }
  } catch (err) {
    console.warn('Firestore profile read fallback notice:', err);
  }

  return {
    uid: user.uid,
    email: user.email || '',
    displayName: defaultDisplayName,
    photoURL: user.photoURL || '',
    role: isAdmin ? 'admin' : 'user',
    tier: isAdmin ? 'unlimited' : 'free',
    creditsRemaining: isAdmin ? 999999 : 5,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

// Firestore Error Handling matching Skill Specification
export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null) {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

// Deduct credit upon creation (bypassed for Admin)
export async function consumeUserCredit(
  uid: string,
  userEmail: string,
  currentCredits: number,
  cost: number = 1
): Promise<number> {
  if (isUserAdmin(userEmail)) {
    return 999999; // Admin has infinite quota
  }

  const newCredits = Math.max(0, currentCredits - cost);
  try {
    const res = await authFetch('/api/user/consume-credit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cost }),
    });
    if (res.ok) {
      const data = await res.json();
      return typeof data.remaining === 'number' ? data.remaining : newCredits;
    }
  } catch (e) {
    console.warn('Server credit deduction notice:', e);
  }
  return newCredits;
}

// Add or Top-up credits (e.g. after purchase)
export async function addCreditsToUser(
  uid: string,
  userEmail: string,
  currentCredits: number,
  amount: number,
  newTier?: 'free' | 'pro' | 'unlimited'
): Promise<number> {
  if (isUserAdmin(userEmail)) return 999999;

  const newCredits = (currentCredits || 0) + amount;
  try {
    const res = await authFetch('/api/billing/admin/grant-credits', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetEmail: userEmail,
        creditsAmount: amount,
        tier: newTier || 'pro',
      }),
    });
    if (res.ok) {
      const data = await res.json();
      return typeof data.newCredits === 'number' ? data.newCredits : newCredits;
    }
  } catch (e) {
    console.warn('Server credit grant notice:', e);
  }
  return newCredits;
}

// Log generation into Firestore via server endpoint (Admin SDK)
export async function logUserGeneration(
  uid: string,
  userEmail: string,
  type: 'podcast' | 'voiceover' | 'tts' | 'dubbing' | 'agent_call' | 'cover',
  title: string,
  creditsCost: number = 1,
  status: 'completed' | 'failed' = 'completed'
): Promise<void> {
  try {
    await authFetch('/api/user/log-generation', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type,
        title: title.slice(0, 150),
        creditsCost,
        status,
      }),
    });
  } catch (e) {
    console.warn('Could not log generation record via server:', e);
  }
}

// Auth Helper Functions
export async function signInWithGoogle(): Promise<User> {
  const result = await signInWithPopup(auth, googleProvider);
  return result.user;
}

export async function signInWithEmail(email: string, pass: string): Promise<User> {
  const result = await signInWithEmailAndPassword(auth, email, pass);
  return result.user;
}

export async function registerWithEmail(email: string, pass: string): Promise<User> {
  const result = await createUserWithEmailAndPassword(auth, email, pass);
  return result.user;
}

export async function logoutUser(): Promise<void> {
  await signOut(auth);
}

// ----------------------------------------------------
// Payment Requests & Subscription Management
// ----------------------------------------------------
export interface PaymentRequest {
  id: string;
  userId: string;
  uid?: string;
  userEmail: string;
  userName?: string;
  planId: 'starter' | 'pro' | 'unlimited';
  planName: string;
  price: string;
  credits: number;
  tier?: string;
  paymentMethod: 'uzum' | 'payme' | 'click' | 'card' | 'stripe';
  receiptInfo?: string;
  status: 'pending' | 'approved' | 'rejected';
  createdAt: string;
  approvedAt?: string;
  approvedBy?: string;
  notes?: string;
}

export async function createPaymentRequest(
  data: Omit<PaymentRequest, 'id' | 'status' | 'createdAt'>
): Promise<string> {
  const res = await authFetch('/api/billing/payment-requests', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      planId: data.planId,
      paymentMethod: data.paymentMethod,
      receiptInfo: data.receiptInfo,
      notes: data.notes,
    }),
  });
  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData.error || 'To\'lov so\'rovini yuborishda xatolik');
  }
  const result = await res.json();
  return result.requestId;
}

export async function adminFetchAllUsers(): Promise<AppUserProfile[]> {
  const usersMap = new Map<string, AppUserProfile>();

  // 1. Fetch directly from Firestore (Admin permissions allow reading all /users)
  try {
    const snap = await getDocs(collection(db, 'users'));
    snap.forEach((docSnap) => {
      const d = docSnap.data() as Partial<AppUserProfile>;
      const cleanEmail = (d.email || '').trim().toLowerCase();
      const isAdm = isUserAdmin(cleanEmail);
      usersMap.set(docSnap.id, {
        uid: docSnap.id,
        email: cleanEmail || d.email || '',
        displayName: d.displayName || (cleanEmail ? cleanEmail.split('@')[0] : 'Foydalanuvchi'),
        photoURL: d.photoURL || '',
        role: isAdm ? 'admin' : (d.role || 'user'),
        tier: isAdm ? 'unlimited' : (d.tier || 'free'),
        creditsRemaining: isAdm ? 999999 : (typeof d.creditsRemaining === 'number' ? d.creditsRemaining : 5),
        createdAt: d.createdAt,
        updatedAt: d.updatedAt,
      });
    });
  } catch (err) {
    console.warn('Firestore direct users fetch notice:', err);
  }

  // 2. Fetch from Server endpoint and merge
  try {
    const res = await authFetch('/api/billing/admin/users');
    if (res.ok) {
      const data = await res.json();
      for (const u of (data.users || [])) {
        const cleanEmail = (u.email || '').trim().toLowerCase();
        const key = u.uid || cleanEmail;
        if (key && !usersMap.has(key)) {
          usersMap.set(key, {
            uid: u.uid || key,
            email: cleanEmail,
            displayName: u.displayName || (cleanEmail ? cleanEmail.split('@')[0] : 'Foydalanuvchi'),
            photoURL: u.photoURL || '',
            role: isUserAdmin(cleanEmail) ? 'admin' : (u.role || 'user'),
            tier: isUserAdmin(cleanEmail) ? 'unlimited' : (u.tier || 'free'),
            creditsRemaining: isUserAdmin(cleanEmail) ? 999999 : (typeof u.creditsRemaining === 'number' ? u.creditsRemaining : 5),
            createdAt: u.createdAt,
            updatedAt: u.updatedAt,
          });
        }
      }
    }
  } catch (err) {
    console.warn('Server users fetch notice:', err);
  }

  const result = Array.from(usersMap.values()).sort(
    (a, b) => (b.creditsRemaining || 0) - (a.creditsRemaining || 0)
  );

  // 3. Keep backend localStore in sync with all discovered users
  if (result.length > 0) {
    authFetch('/api/billing/admin/sync-users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ users: result }),
    }).catch(() => {});
  }

  return result;
}

export async function adminFetchPaymentRequests(status: string = 'pending'): Promise<PaymentRequest[]> {
  const reqMap = new Map<string, PaymentRequest>();

  // 1. Fetch from Firestore directly
  try {
    let q;
    if (status && status !== 'all') {
      q = query(collection(db, 'paymentRequests'), where('status', '==', status));
    } else {
      q = collection(db, 'paymentRequests');
    }
    const snap = await getDocs(q);
    snap.forEach((docSnap) => {
      reqMap.set(docSnap.id, { id: docSnap.id, ...(docSnap.data() as any) });
    });
  } catch (err) {
    console.warn('Firestore payment requests fetch notice:', err);
  }

  // 2. Fetch from server endpoint and merge
  try {
    const res = await authFetch(`/api/billing/admin/payment-requests?status=${status}`);
    if (res.ok) {
      const data = await res.json();
      for (const r of (data.requests || [])) {
        if (!reqMap.has(r.id)) {
          reqMap.set(r.id, r);
        }
      }
    }
  } catch (err) {
    console.warn('Server payment requests fetch notice:', err);
  }

  return Array.from(reqMap.values()).sort(
    (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
  );
}

export async function getPendingPaymentRequests(): Promise<PaymentRequest[]> {
  return adminFetchPaymentRequests('pending');
}

export async function approvePaymentRequest(
  request: PaymentRequest,
  _adminEmail?: string
): Promise<void> {
  const approver = _adminEmail || auth.currentUser?.email || 'admin';

  // 1. Update in Firestore directly
  try {
    const reqRef = doc(db, 'paymentRequests', request.id);
    await updateDoc(reqRef, {
      status: 'approved',
      approvedAt: new Date().toISOString(),
      approvedBy: approver,
      updatedAt: new Date().toISOString(),
    });

    const targetUid = request.userId || request.uid;
    if (targetUid) {
      const userRef = doc(db, 'users', targetUid);
      const userSnap = await getDoc(userRef);
      if (userSnap.exists()) {
        const curCredits = userSnap.data()?.creditsRemaining || 0;
        await updateDoc(userRef, {
          creditsRemaining: curCredits + request.credits,
          tier: request.tier || 'pro',
          updatedAt: new Date().toISOString(),
        });
      }
    }
  } catch (fErr) {
    console.warn('Direct Firestore approve notice:', fErr);
  }

  // 2. Also notify server
  try {
    const res = await authFetch('/api/billing/admin/approve-request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: request.id }),
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      console.warn('Server approve notification notice:', errData.error);
    }
  } catch (sErr) {
    console.warn('Server approve request notice:', sErr);
  }
}

export async function rejectPaymentRequest(
  requestId: string,
  reason: string
): Promise<void> {
  // 1. Direct in Firestore
  try {
    const reqRef = doc(db, 'paymentRequests', requestId);
    await updateDoc(reqRef, {
      status: 'rejected',
      notes: reason,
      updatedAt: new Date().toISOString(),
    });
  } catch (fErr) {
    console.warn('Direct Firestore reject notice:', fErr);
  }

  // 2. Server notification
  try {
    await authFetch('/api/billing/admin/reject-request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId, reason }),
    });
  } catch (sErr) {
    console.warn('Server reject notice:', sErr);
  }
}

export async function adminManualGrantCredits(
  targetEmail: string,
  creditsAmount: number,
  tier: 'free' | 'pro' | 'unlimited' = 'pro'
): Promise<{ success: boolean; message: string }> {
  const cleanEmail = targetEmail.trim().toLowerCase();

  // 1. Direct in Firestore if user exists
  let directUpdated = false;
  try {
    const q = query(collection(db, 'users'), where('email', '==', cleanEmail));
    const snap = await getDocs(q);
    if (!snap.empty) {
      const userDoc = snap.docs[0];
      const cur = userDoc.data()?.creditsRemaining || 0;
      await updateDoc(userDoc.ref, {
        creditsRemaining: cur + creditsAmount,
        tier: tier || 'pro',
        updatedAt: new Date().toISOString(),
      });
      directUpdated = true;
    } else {
      // Store pending grant in Firestore
      await setDoc(doc(db, 'pendingCreditGrants', cleanEmail), {
        email: cleanEmail,
        credits: creditsAmount,
        tier,
        grantedBy: auth.currentUser?.email || 'admin',
        updatedAt: new Date().toISOString(),
      }, { merge: true });
    }
  } catch (fErr) {
    console.warn('Direct Firestore grant notice:', fErr);
  }

  // 2. Call server endpoint
  try {
    const res = await authFetch('/api/billing/admin/grant-credits', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetEmail: cleanEmail,
        creditsAmount,
        tier,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok || directUpdated) {
      return {
        success: true,
        message: data.message || `${cleanEmail} hisobiga +${creditsAmount} kredit qo'shildi!`,
      };
    }
    return { success: false, message: data.error || 'Xatolik yuz berdi' };
  } catch (err: any) {
    if (directUpdated) {
      return {
        success: true,
        message: `${cleanEmail} hisobiga +${creditsAmount} kredit qo'shildi!`,
      };
    }
    return { success: false, message: err.message || 'Xatolik yuz berdi' };
  }
}

export interface GenerationRecord {
  id: string;
  userId: string;
  userEmail: string;
  type: 'podcast' | 'voiceover' | 'tts' | 'dubbing' | 'agent_call' | string;
  title: string;
  creditsCost: number;
  status: 'completed' | 'failed' | string;
  voiceName?: string;
  durationSec?: number;
  details?: string;
  createdAt: string;
}

export async function adminFetchAllGenerations(
  knownUsers?: AppUserProfile[]
): Promise<GenerationRecord[]> {
  const genMap = new Map<string, GenerationRecord>();

  // 1. Fetch from Server endpoint (/api/billing/admin/generations)
  try {
    const res = await authFetch('/api/billing/admin/generations');
    if (res.ok) {
      const data = await res.json();
      for (const g of data.generations || []) {
        if (g && g.id) {
          genMap.set(g.id, {
            id: g.id,
            userId: g.userId || '',
            userEmail: (g.userEmail || '').trim().toLowerCase(),
            type: g.type || 'tts',
            title: g.title || 'Ovoz generatsiyasi',
            creditsCost: typeof g.creditsCost === 'number' ? g.creditsCost : 1,
            status: g.status || 'completed',
            voiceName: g.voiceName,
            durationSec: g.durationSec,
            details: g.details,
            createdAt: g.createdAt || new Date().toISOString(),
          });
        }
      }
    }
  } catch (err) {
    console.warn('Server generations fetch notice:', err);
  }

  // 2. Fetch directly from Firestore users/{uid}/generations (permitted for isAdmin() by firestore.rules)
  try {
    let usersToScan = knownUsers;
    if (!usersToScan || usersToScan.length === 0) {
      const usersSnap = await getDocs(collection(db, 'users'));
      usersToScan = [];
      usersSnap.forEach((uDoc) => {
        const d = uDoc.data() as Partial<AppUserProfile>;
        usersToScan!.push({
          uid: uDoc.id,
          email: (d.email || '').trim().toLowerCase(),
          displayName: d.displayName || 'Foydalanuvchi',
          role: d.role || 'user',
          tier: d.tier || 'free',
          creditsRemaining: typeof d.creditsRemaining === 'number' ? d.creditsRemaining : 5,
          createdAt: d.createdAt,
          updatedAt: d.updatedAt,
        });
      });
    }

    const newlyDiscoveredFromFirestore: GenerationRecord[] = [];

    await Promise.all(
      (usersToScan || []).map(async (u) => {
        if (!u.uid) return;
        try {
          const genCol = collection(db, 'users', u.uid, 'generations');
          const genSnap = await getDocs(query(genCol, orderBy('createdAt', 'desc'), limit(100)));
          genSnap.forEach((gDoc) => {
            const d = gDoc.data() as any;
            const id = d.id || gDoc.id;
            const rec: GenerationRecord = {
              id,
              userId: d.userId || u.uid,
              userEmail: (d.userEmail || u.email || '').trim().toLowerCase(),
              type: d.type || 'tts',
              title: d.title || 'Ovoz generatsiyasi',
              creditsCost: typeof d.creditsCost === 'number' ? d.creditsCost : 1,
              status: d.status || 'completed',
              voiceName: d.voiceName,
              durationSec: d.durationSec,
              details: d.details,
              createdAt: d.createdAt || new Date().toISOString(),
            };
            if (!genMap.has(id)) {
              newlyDiscoveredFromFirestore.push(rec);
            }
            genMap.set(id, rec);
          });
        } catch {
          // Ignore individual user subcollection error
        }
      })
    );

    // Sync any Firestore-only generation records into server localStore
    if (newlyDiscoveredFromFirestore.length > 0) {
      authFetch('/api/billing/admin/sync-generations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ generations: newlyDiscoveredFromFirestore }),
      }).catch(() => {});
    }
  } catch (err) {
    console.warn('Firestore direct generations scan notice:', err);
  }

  return Array.from(genMap.values()).sort(
    (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
  );
}

export async function adminUpdateUserProfile(
  targetEmail: string,
  creditsRemaining: number,
  tier: 'free' | 'pro' | 'unlimited'
): Promise<{ success: boolean; message: string }> {
  const cleanEmail = targetEmail.trim().toLowerCase();
  const numericCredits = Math.max(0, Number(creditsRemaining || 0));
  let directUpdated = false;

  try {
    const q = query(collection(db, 'users'), where('email', '==', cleanEmail));
    const snap = await getDocs(q);
    if (!snap.empty) {
      await updateDoc(snap.docs[0].ref, {
        creditsRemaining: numericCredits,
        tier,
        updatedAt: new Date().toISOString(),
      });
      directUpdated = true;
    }
  } catch (err) {
    console.warn('Direct Firestore update user notice:', err);
  }

  try {
    const res = await authFetch('/api/billing/admin/update-user', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetEmail: cleanEmail,
        creditsRemaining: numericCredits,
        tier,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok || directUpdated) {
      return {
        success: true,
        message:
          data.message ||
          `${cleanEmail} profili yangilandi (${numericCredits} kredit, ${tier.toUpperCase()})`,
      };
    }
    return { success: false, message: data.error || 'Yangilashda xatolik yuz berdi' };
  } catch (err: any) {
    if (directUpdated) {
      return {
        success: true,
        message: `${cleanEmail} profili yangilandi (${numericCredits} kredit, ${tier.toUpperCase()})`,
      };
    }
    return { success: false, message: err.message || 'Xatolik yuz berdi' };
  }
}

export interface VipProductionRequest {
  id: string;
  userId: string;
  userEmail: string;
  projectTitle: string;
  format: string;
  targetDuration: string;
  contactPhone: string;
  brief: string;
  status: 'new' | 'in_progress' | 'completed' | 'cancelled';
  adminNotes?: string;
  createdAt: string;
  updatedAt?: string;
}

export async function submitVipProductionRequest(input: {
  projectTitle: string;
  format: string;
  targetDuration: string;
  contactPhone: string;
  brief: string;
}): Promise<VipProductionRequest> {
  const res = await authFetch('/api/vip/requests', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || 'VIP buyurtmani yuborishda xatolik');
  }
  return data.request as VipProductionRequest;
}

export async function adminFetchVipRequests(
  status: string = 'all'
): Promise<VipProductionRequest[]> {
  try {
    const res = await authFetch(`/api/billing/admin/vip-requests?status=${encodeURIComponent(status)}`);
    if (res.ok) {
      const data = await res.json();
      return Array.isArray(data.requests) ? data.requests : [];
    }
  } catch (err) {
    console.warn('VIP requests fetch notice:', err);
  }
  return [];
}

export async function adminUpdateVipRequest(
  requestId: string,
  status: 'new' | 'in_progress' | 'completed' | 'cancelled',
  adminNotes?: string
): Promise<boolean> {
  const res = await authFetch('/api/billing/admin/vip-requests/update', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId, status, adminNotes }),
  });
  return res.ok;
}


