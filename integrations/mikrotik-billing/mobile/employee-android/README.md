# KINGSLINK Employee Android App

This wrapper keeps the existing `/employee` interface and adds a native foreground GPS
service so duty tracking survives screen lock and browser throttling. It uses only Android
platform APIs and the existing Employee Portal cookie/API.

## Build

1. Open this folder in Android Studio (JDK 17, Android SDK 35).
2. Confirm `BuildConfig.PORTAL_URL` in `app/build.gradle` is the production HTTPS portal.
3. Build a signed release APK or App Bundle.
4. Install it on the approved employee phones and allow precise location, notifications,
   background location, and unrestricted battery use.

The service starts only when the authenticated Employee page says tracking is required
(on duty or assigned to an active job). It stops when duty/job policy no longer requires it.
Points are stored in an on-device SQLite outbox and batch-uploaded idempotently after signal returns.
