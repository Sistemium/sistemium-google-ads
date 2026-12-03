# sistemium-google-ads

A Google Ads CLI and a Google Tag Manager CLI that a session can use without ever holding the account's key, published to npm as `sistemium-google-ads` (bins `sistemium-google-ads` and `sistemium-tag-manager`) and used by repositories through their own `pnpm google-ads` and `pnpm tag-manager` scripts. The README is the reference: the config's format, the commands, the rules for a session that runs it, and what the code guarantees about the key. Read it before changing anything.

## Working on it

- `pnpm install`, `pnpm typecheck`, `pnpm test` (always `vitest run --maxWorkers=50%`, never more), `pnpm build`.
- **No test reaches Google or holds a real credential.** The stand-in in `src/test-support.ts` plays the token endpoint and the API on loopback, with a key generated per run. Never run the tests, or anything else here, against a real key, and never read an env file.
- **`guard.test.ts` is a scan of the sources, and it is the point.** It holds what a behaviour test cannot: the known API calls and no other (none makes or publishes a Tag Manager version), three scopes, each for its own CLI, a mutate only through `checkOperations` and a Tag Manager write only through `checkWrite`, both only from `runChange` after the code is compared, one `fetch`, one `Authorization` header (made in `auth.ts`), no developer token, no file write, files read only from the configs, the env files and the campaign and change folders, one environment read (the config's `_ENV_FILE` variable, in `entry.ts`), and all output through the redactor (`runRedacted`). A change that needs the scan loosened needs a reason that the README can state as a guarantee.
- **`secrecy.test.ts` runs every command through every failure** and fails on a secret or its first 8 characters in stdout, stderr or a thrown error. A new command goes into its `COMMANDS`, a new config field into its config cases.
- **A new defence is mutation-checked**: break it on purpose, one mutation at a time, and see a test fail.
- **Behaviour the consuming repositories rely on** (the operations a change builds, and so its code) changes only on purpose, with a version bump that says so: an owner may have approved a dry run's code.
- The accounts' figures, ids and names never go into this repository, its issues or the package: it is public.

## Releasing

- Bump `version` in `package.json` (semver: a changed config field or command is a major), commit, tag `vX.Y.Z`.
- Pushing the tag publishes: `.github/workflows/publish.yml` refuses a tag that is not `package.json`'s version on `main`, then `npm publish` runs the typecheck, the tests and the build and publishes through npm's trusted publishing (OIDC), with provenance. Never `npm publish` from a machine, and never add an npm token to the repository or its secrets.
- Pushing and creating a tag are the owner's yes each time; the npm account, its trusted publisher setting and the `npm` environment on GitHub are the owner's.
