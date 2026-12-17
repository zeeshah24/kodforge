---
name: usage
description: Show the estimated token usage and list-price cost for the current Kodforge workflow.
disable-model-invocation: true
---

From the target repository run `node "${CLAUDE_PLUGIN_ROOT}/scripts/usage.js"` and show its Markdown output, including the estimate caveat. If the script fails, show the actual error without guessing token counts.
