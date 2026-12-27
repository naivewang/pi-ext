# AGENTS.md — pi-ext repo guidelines

Guidelines for humans and coding agents working in this repo.

## Branch & PR flow (hard rule)

- `main` is the only releasable branch. Working branches (e.g. `2026Q4`)
  are for development only.
- Land every change on `main` via **pull request**: push the working branch,
  open a PR to `main`, get it reviewed, merge.
- **Never tag, publish, or release from a non-`main` branch.** No exceptions
  — not "just a patch", not "just a docs fix". Tagging from a working branch
  publishes unreviewed code to npm.

## Release flow (tagging)

Releases are tag-driven: `.github/workflows/publish.yml` publishes
`packages/<dir>` to npm when it sees a tag `<dir>/v<version>` **on main**.

1. In the PR: bump the package's `version` in `package.json` and add a
   `CHANGELOG.md` entry (same heading format as existing entries).
2. Get the PR reviewed and **merged to `main`**.
3. Only then, tag on main and push the tag:

   ```bash
   git checkout main && git pull
   git tag pi-lazy-compact/v0.5.1 && git push origin pi-lazy-compact/v0.5.1
   ```

4. The workflow verifies the tag version matches `package.json`, runs that
   package's typecheck + tests, and publishes with provenance. A tag whose
   commit is **not on `main`** fails the resolve job and publishes nothing
   (enforced in-workflow — GitHub can't branch-filter tag triggers); a
   malformed tag is a no-op. Every extension publishes independently off one
   shared workflow.

## Tests & typecheck

- `npm run typecheck` and `npm test` fan out to every package (npm
  workspaces). Keep both green before opening the PR — the publish job runs
  them per package.
- Tests are `node --test` on TypeScript files — requires Node ≥ 23.6 (CI
  uses Node 24). Some distro Node builds lack compiled-in TypeScript
  support (`ERR_NO_TYPESCRIPT`); use a Node 24+ binary locally in that case,
  or compile to JS and run the compiled tests:
  `tsc extensions/<ext>.ts test/*.test.ts --module nodenext --moduleResolution nodenext --target es2022 --strict --rewriteRelativeImportExtensions --outDir .test-dist --skipLibCheck && node --test .test-dist/test/*.test.js`

## Adding a new package

Drop a self-contained package at `packages/<name>/`: an `extensions/` dir,
a `test/` dir, and a `package.json` with the `pi-package` keyword and a
`pi.extensions` manifest. npm workspaces picks it up automatically. See the
README's "Add a new extension" and `packages/pi-qq` as the reference.