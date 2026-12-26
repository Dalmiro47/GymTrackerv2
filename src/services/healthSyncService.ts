// users/{uid}/healthSync: the owner's remote config for the iOS Shortcut (`config`,
// written here) and what the ingest route recorded (`status`, only read here).
import { doc, getDocFromServer, runTransaction } from 'firebase/firestore';
import { db } from '@/lib/firebaseConfig';
import {
  parseSyncConfig,
  parseSyncProblems,
  parseSyncStatus,
  syncConfigPath,
  syncStatusPath,
  type HealthSyncConfig,
  type LastSuccess,
  type SyncProblems,
} from '@/lib/health/config';

export type HealthSyncState = { config: HealthSyncConfig; lastSuccess: LastSuccess; problems: SyncProblems };

/** Rejects on failure, also with no connection (`getDocFromServer`): the caller owns the message. */
export async function getHealthSync(uid: string): Promise<HealthSyncState> {
  const [config, status] = await Promise.all([
    getDocFromServer(doc(db, syncConfigPath(uid))),
    getDocFromServer(doc(db, syncStatusPath(uid))),
  ]);
  return {
    config: parseSyncConfig(config.data()),
    lastSuccess: parseSyncStatus(status.data()),
    problems: parseSyncProblems(status.data()),
  };
}

/** A transaction, because a plain write never settles with no connection; this one rejects. */
export async function saveHealthSyncConfig(uid: string, config: HealthSyncConfig): Promise<void> {
  await runTransaction(db, async tx => {
    tx.set(doc(db, syncConfigPath(uid)), config, { merge: true });
  });
}
