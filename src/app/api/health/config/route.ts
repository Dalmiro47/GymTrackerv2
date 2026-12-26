import { adminDb, isAdminConfigured } from '@/lib/firebaseAdmin';
import { createHealthConfigHandler } from '@/lib/health/handler';

// firebase-admin needs Node; every request is authenticated, nothing is cacheable.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

// Tells the owner's iOS Shortcut which health groups to send now, from
// users/{MCP_OWNER_UID}/healthSync/config and /status. Read only. Same x-ingest-key
// check as the ingest route; it fails closed (401) in the same cases.
const handler = createHealthConfigHandler({
  env: process.env,
  isAdminConfigured,
  db: () => adminDb(),
});

export { handler as GET };
