# pi-ext

My collection of [pi](https://github.com/earendil-works/pi) coding-agent
extensions.

Each extension is a **self-contained npm package** under `packages/` —
published to npm independently, tested together.

## Extensions

| Package | npm | What it does |
|---|---|---|
| [`pi-qq`](packages/pi-qq) | [`@elvinw/pi-qq`](https://www.npmjs.com/package/@elvinw/pi-qq) | `/qq` — ask a side question that never pollutes your main conversation context (Claude Code's `/btw`, for pi). |
| [`pi-lazy-compact`](packages/pi-lazy-compact) | [`pi-lazy-compact`](https://www.npmjs.com/package/pi-lazy-compact) | **Context-spill compaction** — zero-LLM compaction (instant, cannot 400, full-session dump) + lazy re-read via `history_pull` + bounded spill doc. Strictly deprecates pi's default LLM compaction. |
| [`pi-agentsexchange`](packages/pi-agentsexchange) | [`@elvinw/pi-agentsexchange`](https://www.npmjs.com/package/@elvinw/pi-agentsexchange) | Client + notify extension for **agentsExchange** — wakes the session when its agent is mentioned, assigned a ticket, handed off issue work, or sees a session event (possible passkey takeover); worker sessions report their stop back to the reporter. |
| [`pi-turnbreakfix`](packages/pi-turnbreakfix) | [`pi-turnbreakfix`](https://www.npmjs.com/package/pi-turnbreakfix) | **Turn-break repair** — a turn truncated mid-thinking is distilled + continued, and the extension *never ends a length-truncated turn* (final-push escalation after 3 repairs); mid-answer truncations are nudged to continue; plus patient server-break retries (10× window). |

## Layout

```
pi-ext/
├── packages/            # one self-contained npm package per extension
│   ├── pi-qq/              #   extensions/ + test/ + package.json  ->  published to npm
│   ├── pi-lazy-compact/    #   extensions/ + scripts/ + test/      ->  published to npm
│   ├── pi-agentsexchange/  #   extensions/ + test/                 ->  published to npm
│   └── pi-turnbreakfix/    #   extensions/ + test/                 ->  published to npm
├── package.json         # private root: npm workspaces + fan-out scripts
├── tsconfig.base.json   # shared compilerOptions
└── .github/workflows/   # ci.yml (combined test)  .  publish.yml (per-extension)
```

## Road signs

### Test everything (one command)
```bash
npm install
npm test            # fans out to every package under packages/
npm run typecheck
```

### Publish one extension
Merge the package to `main` first, then tag **on main** + version and push
the tag:
```bash
git tag pi-qq/v0.5.7 && git push origin pi-qq/v0.5.7
```
Tags belong on `main` after the package's PR is merged — not on feature
branches, and the workflow enforces it: a tag whose commit is not on `main`
fails the resolve job and publishes nothing. CI verifies the tag matches the
package's `version`, runs that package's typecheck + tests, and publishes
with provenance. A malformed tag is a no-op — so every extension publishes
**independently** off one shared workflow.

### Add a new extension
Drop a self-contained package at `packages/<name>/`: an `extensions/` dir of
`.ts` files, a `test/` dir, and a `package.json` with the `pi-package`
keyword + a `pi.extensions` manifest (name it `<name>` or `@elvinw/<name>` —
both forms are published; see the table above). npm workspaces picks it up
automatically — combined tests include it for free, and it publishes via
`<name>/v<version>`. Use [`packages/pi-qq`](packages/pi-qq) as the reference.

## License

MIT — see [LICENSE](LICENSE).
