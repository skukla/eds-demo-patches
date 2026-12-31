# EDS Demo Patches

Small fixes that [Demo Builder](https://github.com/skukla/demo-builder-vscode) applies to a storefront when it
creates, resets or updates one. Storefronts start from Adobe's own templates, and these files hold only the
differences.

| File | What it holds |
|---|---|
| `*/code-patches.json` | Changes to the storefront's code |
| `*/patches.json` | Changes to its page content |
| `*/runtime-surfaces.json` | Pages and sheets the storefront loads while it runs |
| `last-known-good` | The version of Adobe's template the patches were checked against |

Every patch is checked against Adobe's templates daily. A release is published when all of them fit and something
has changed. This repository only receives those releases.
