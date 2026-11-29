# Security and QA audit

Security controls observed: browser CSP/HSTS/CORS, constrained relay, bounded imports, backup credential exclusion, scoped Tauri asset protocol and sealed selected secrets. Follow up on API hash storage/ACLs, unsafe-eval dependency, privileged IPC and content injection boundaries.

Passed: Rust workspace tests, 39 web tests/build, 25 MelloID tests, site build/check, Windows release executable, Android arm64 debug APK and emulator install/launch.

Not run: live auth, real-time/session persistence workflows, deployed Worker checks, Windows GUI/installers, Android release/physical-device flows, penetration/dependency scans.
