# DDS Gym Tracker

A Next.js app to manage exercises, build workout routines, log training sessions and track progress, with an AI coach. Firebase provides auth and data.

Repository: https://github.com/Dalmiro47/GymTrackerv2

## Run it

Prerequisites: Node.js (LTS), npm, a [Firebase project](https://console.firebase.google.com/), and the Firebase CLI (`npm install -g firebase-tools`) for deploying rules.

```bash
npm install
npm run dev
```

The dev server runs on http://localhost:3000 (Next.js default; the dev script sets no custom port).

## Configuration

Sensitive values such as API keys live in environment variables. Create `.env.local` in the repo root (gitignored; there is no example file) with:

```env
NEXT_PUBLIC_FIREBASE_API_KEY=
NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN=
NEXT_PUBLIC_FIREBASE_PROJECT_ID=
NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET=
NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID=
NEXT_PUBLIC_FIREBASE_APP_ID=
# NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID= (optional)
GROQ_API_KEY=
FIREBASE_CLIENT_EMAIL=firebase-adminsdk-xxxxx@YOUR_PROJECT.iam.gserviceaccount.com
FIREBASE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\nMIIE...\n-----END PRIVATE KEY-----\n"
# MCP_ACCESS_KEY= (optional, at least 32 characters)
# MCP_OWNER_UID= (optional)
# HEALTH_INGEST_KEY= (optional, at least 32 characters)
```

- **Firebase web config**: Firebase Console, Project Settings, "Your apps", add a Web app (`</>`), and copy its values.
- **Service account**: Project Settings, Service accounts, Generate new private key. It lets the server write the daily AI-usage counter, which the security rules keep read-only for clients. Keep the double quotes above; in the Vercel dashboard paste the same value **without** them, or the quotes become part of the key. Without these two the app still runs, but daily AI limits are silently not enforced (a banner on `/admin` says so).
- **MCP endpoint** (optional): `MCP_ACCESS_KEY` and `MCP_OWNER_UID` turn on the MCP server at `/api/mcp/<MCP_ACCESS_KEY>`, which reads that one user's data, can add exercises and routines, edit a routine's exercises and edit an exercise's notes, rep range, warm-up template and load settings, set the schedule of a day, run a live workout session that writes one of the day's workout logs (a day can hold several), its sets and its personal records and edits its exercises and sets while it is open, add a finished workout of the last 90 days as a new log, mark a stored log as a deload, and compute or store the next target of each exercise (no deletes), and needs the service account. Without both it answers 401.
- **Health ingest** (optional): `HEALTH_INGEST_KEY` and `MCP_OWNER_UID` turn on `POST /api/health/ingest`, where an iOS Shortcut sends Apple Health and scale values with the key in the `x-ingest-key` header; it stores one document per day for that user and needs the service account. `GET /api/health/config` tells the Shortcut what to send now, with the same key; the owner edits that config on the profile settings page. Without both variables the two routes answer 401. See [Health sync contract](#health-sync-contract).
- **Google Sign-In**: Firebase Console, Authentication, Sign-in method: enable Google and add your project's support email.
- **Cloud Firestore**: Firebase Console, Firestore Database: create the database and pick a location, then deploy the rules below before using it.

## Firestore rules

`firestore.rules` secures the database so each user reaches only their own data. To deploy (project owner, from your own terminal):

```bash
firebase login
firebase use YOUR_PROJECT_ID
firebase deploy --only firestore:rules
```

## Deployment

- **Frontend**: Vercel, connected to this GitHub repository for continuous deployment. Set the environment variables above in the Vercel project settings.
- **Backend**: Authentication and Firestore are managed in the Firebase Console; security rules are deployed with the Firebase CLI as above.

## Health sync contract

What the iOS Shortcut calls. Both requests carry the header `x-ingest-key: <HEALTH_INGEST_KEY>`. Each route allows 10 requests a minute and 60 an hour (429 with `retryAfterSec`). A wrong or missing key is a 401.

`GET /api/health/config` answers what is due now:

```json
{
  "v": 1, "enabled": true, "lookbackDays": 2, "minIntervalMinutes": 180,
  "groups": {
    "activity": { "enabled": true, "due": true, "days": 2 },
    "recovery": { "enabled": true, "due": false, "days": 2 },
    "sleep": { "enabled": true, "due": true },
    "body": { "enabled": true, "due": true }
  }
}
```

`due` is true when the sync and the group are on and the last success of the group is at least `minIntervalMinutes` old. `days` is how many Berlin days to send, today included. Send one POST per due group, or all groups in one.

`POST /api/health/ingest` takes JSON of at most 4096 bytes. Every block and every field is optional; `""` means no data. Values are strings or numbers, dates are Berlin days, times are ISO with an offset:

```json
{
  "v": 1,
  "today": { "date": "2026-12-26", "steps": "558", "activeKcal": "48.9", "restingHr": "48", "hrvMs": "35.2", "respRate": "14.7",
             "sleepMin": "431", "sleepStart": "2026-12-25T23:12:45+01:00", "sleepEnd": "2026-12-26T07:03:10+01:00" },
  "yesterday": { "date": "2026-12-25", "steps": "7903" },
  "days": [ { "date": "2026-12-23", "steps": "9000", "activeKcal": "500", "restingHr": "50", "hrvMs": "40", "respRate": "14" } ],
  "weighIn": { "weightKg": "81.95", "bodyFatPct": "16.3", "at": "2026-12-26T08:50:13+01:00" },
  "vo2max": { "value": "44.8", "at": "2026-12-24T10:21:00+01:00" }
}
```

- `days` holds at most 7 entries, for today and the 6 days before, with the five fields above. More than 7 drops the whole array. On a repeated date `today` wins, then `yesterday`, then the first entry of `days`.
- Today and yesterday: the last post wins. Older days: a missing value is written, a stored one is replaced only when it was sent while that day was still running. Send every field of a group together, so that the day can be completed.
- Groups: activity = `steps`, `activeKcal`; recovery = `restingHr`, `hrvMs`, `respRate`, `vo2max`; sleep = the sleep fields; body = `weighIn`. A group succeeds when one of its values is accepted. Sleep succeeds only with `sleepMin` in `today`, dated today.

The answer is 200 `{ "ok": true, "written": ["2026-12-26"], "dropped": [{ "field": "days[0].steps", "reason": "out_of_range" }] }`. `written` lists the days that changed: a value that was kept because the day is protected is not an error and is not listed. Errors are 400 `{ "error": "too_large" | "bad_json" | "bad_version" }` and 500 `{ "error": "server_error" }`.

## Where things live

- `src/app/`: pages and layouts (App Router): `(app)/` authenticated routes, `login/` login page, `api/coach/` AI coach endpoints, `api/mcp/` MCP server (read and write tools), `api/health/ingest/` health ingest, `api/health/config/` health sync config
- `src/components/`: shared React components: `ui/` (ShadCN), `layout/` (desktop sidebar, header with the `AppBarActions` slot, mobile `BottomNav`), and one folder per feature (such as `exercises/`)
- `src/contexts/`: React context providers (such as `AuthContext`)
- `src/hooks/`: custom React hooks
- `src/i18n/`: English and Spanish dictionaries
- `src/lib/`: utilities, constants, AI coach code and Firebase configuration (`firebaseConfig.ts`)
- `src/services/`: Firestore access (such as `exerciseService.ts`)
- `public/`: static assets
- `firestore.rules`: Cloud Firestore security rules
- `docs/`: decision log and the mobile chat panel recipe
- `AGENTS.md`: shared agent guidance: commands, code map, standards and gotchas for working in this repo
- `CLAUDE.md`: Claude Code wrapper that imports `AGENTS.md` and holds the Ship lines
