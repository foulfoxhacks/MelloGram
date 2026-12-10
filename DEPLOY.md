# Deploy MelloGram to GitHub

The repository contents in this archive are laid out for the repository root.

## Push the project

```powershell
git clone https://github.com/foulfoxhacks/MelloGram.git
cd MelloGram
# Extract the contents of MelloGram-standalone.zip into this directory,
# allowing the archive's MelloGram/ folder contents to populate the repo root.
git add -A
git commit -m "Initial standalone MelloGram project"
git push -u origin main
```

## Build outputs

Every push and pull request runs the Rust tests and platform build jobs. GitHub
Actions artifacts contain Linux packages, Windows installers, macOS disk images,
and Android debug/release APKs plus an AAB. Pushing a `v*` tag additionally
creates a GitHub Release with the generated artifacts.

See [docs/FIREBASE_ANDROID.md](docs/FIREBASE_ANDROID.md) for Firebase setup notes.

Release builds need the `MELLOGRAM_TELEGRAM_API_ID` and
`MELLOGRAM_TELEGRAM_API_HASH` repository secrets; see
[docs/CREDENTIALS.md](docs/CREDENTIALS.md).

## Development flow (automatic merges)

1. Work happens on `claude/*` branches. Every push runs **MelloGram CI and
   Packages**.
2. When that run passes, **Auto-merge green branches**
   (`.github/workflows/auto-merge.yml`) merges the exact commit that passed into
   `main` with a merge commit. It merges only when:
   - the branch has not moved on since the run;
   - every GitHub Actions check on that commit is green;
   - the branch does not touch `.github/workflows/`.
3. After merging it starts the `main` build, which publishes the `build-N`
   release. It also starts the Cloudflare and website deploys when their files
   changed. Merges made by the workflow's own token do not trigger push runs,
   so the workflow dispatches them itself.
4. A pull request for the branch is optional. If one is open it shows as merged
   on its own, with a comment naming the CI run.

To pause automatic merges, set the repository variable
`MELLOGRAM_AUTO_MERGE` to `false` (Settings → Secrets and variables → Actions
→ Variables).

**Changes that still need a person:**
- Changes to workflow files. GitHub does not let the built-in token change
  workflows, so these are merged by hand.
- Merge conflicts. Merge `main` into the branch, fix the conflict and push.

**Dependencies:** Dependabot (`.github/dependabot.yml`) opens grouped weekly
updates for Cargo, npm and GitHub Actions, and security fixes as they are
published. Its branches are not `claude/*`, so review and merge them yourself.
