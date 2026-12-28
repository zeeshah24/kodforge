---
name: setup
description: Configure a target Git repository for Kodforge before starting a feature.
disable-model-invocation: true
---

Inspect the target Git root, its existing scripts and CI, and any `kodforge.config.json`. Propose exact test, build, typecheck and lint commands supported by the repository. Ask before editing repo files. Preserve existing settings, append `.kodforge*` to `.gitignore` if needed, and add only the confirmed overrides to `kodforge.config.json`. Do not initialize a feature, install dependencies, or edit an active run's config; ask the developer to make active-run config changes. Show the exact commands for the next feature's explore phase (`phase.js commands set` after init) and explain that baseline runs happen there on untouched code. Do not commit setup changes without permission.
