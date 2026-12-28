---
name: ship
description: Review a reported Kodforge run and prepare its approved changes for delivery.
disable-model-invocation: true
---

Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/phase.js" status` and stop unless the phase is `reported` and the versioned report exists. Read the report and use `phase.js scope`, Git status and the staged diff to confirm exactly what would ship. Never include unrelated work, raw workflow logs, or credentials. If the approved implementation is still uncommitted, ask the developer before committing; reopen and finish through final if it needs a source commit. To commit recorded artifacts, stage reviewed individual files and use a message-only commit.

Ask the developer separately before publishing. Show the exact Git remote and branch and the target PR base. Kodforge blocks direct Git pushes from the workflow shell: after approval, give the developer the exact push command to run outside the workflow, and only open a PR after they confirm the branch was pushed and explicitly approve PR creation. If publishing tools are unavailable, show the steps rather than claiming delivery.
