# Baseline audit

Passed: cargo metadata --no-deps; cargo test --workspace --exclude mellogram; web-client npm run check; MelloID npm test; node site/build.mjs; node site/check.mjs; cargo tauri build --no-bundle; Tauri Android init, repo configure scripts and arm64 debug APK build.

The first web check had 35 passes and one missing @mtcute/web import because node_modules was absent. After npm ci it passed 39/39 and built the bundle. MelloID passed 25/25. Rust test groups are itemized in 07_TEST_RESULTS.md. Cargo warns workspace.package.rust-version is unused. npm reported blocked install scripts for esbuild/workerd, but the requested bundle build completed successfully.

No live deployment/auth flow was run. The documented Rust test command excludes the Tauri app crate; a Windows release build of that crate passed.
