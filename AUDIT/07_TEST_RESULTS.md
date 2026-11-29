# Test results index

This baseline report is superseded by the updated Phase 4 command/result matrix in [TEST_RESULTS.md](TEST_RESULTS.md).

Baseline before source changes: Rust workspace tests, web client (39 tests), MelloID (25 tests), public site build/check, Windows no-bundle build, and Android debug APK build passed. Android APK installed/launched on the Pixel AVD.

After source changes: Telegram Rust crate (7 tests), Rust workspace regression, web client (40 tests and bundle build), MelloID (25), public site build/check, Windows no-bundle build, and Android arm64 debug APK build passed.

Important distinction: Android successful authorization and Windows isolated GUI/login workflows have not been fully verified. The live Android login attempt is pending user-controlled input; see the detailed report before treating it as complete. Formatting check reports widespread pre-existing workspace rustfmt drift.
