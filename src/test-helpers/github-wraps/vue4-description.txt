**Documentation**
- The README now has a "Migrating from i18n keys" section. `legacyKeys` has reached the base SDK through `LangsysApp.init` since 0.3.0, but until now only the base SDK's README described it. The section covers:
  - the setup;
  - what is converted;
  - that number params are formatted for the locale (pass a year or an ID as a string to keep it as written);
  - how to keep an app's existing translations before deleting its other language files.

**Releases**
- Every merge to `main` is now a release, once the tests pass on it. The version comes from the Langsys API's markers on the pull request's last line: a patch by default, `[bump:minor]`, `[bump:major]`, `[version:X.Y.Z]`, or `[bump:none]` for no release. With `[deploy_summary]`, the description becomes the release notes. The version lives in its tag, and `package.json` on `main` says `0.0.0`.
- Each release is announced in Langsys Logs once npm lists it; `[skip notification]` leaves it unannounced. A run that fails posts a failure notice there instead.
- A pull request's **Release** check shows the version and notes its merge would release.
- `npm run release` is gone. `_dev_/PUBLISHING.md` describes releasing by merge, and the GitHub releases are the changelog.

[version:0.3.1] [deploy_summary]

