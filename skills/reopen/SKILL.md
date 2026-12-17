---
name: reopen
description: Reopen the current finished Kodforge workflow without overwriting its report.
argument-hint: "<reason> [--to implement|tests|plan|clarify] [--light]"
disable-model-invocation: true
---

Input: $ARGUMENTS

1. Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/phase.js" status`. Refuse unless phase is final or reported.
2. Ask for a reason if none was supplied. Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/phase.js" reopen "<reason>" [--to implement|tests|plan|clarify] [--light]` with the actual arguments properly quoted for the shell. Default to implement. Only an explicit developer `--light` to implement can skip refactor/review and activity gates; it records an override and requires fresh command evidence.
3. Show the resumed phase, track, reason and new report file; do not edit the old report. Continue with the procedure in `${CLAUDE_PLUGIN_ROOT}/skills/feature/SKILL.md` at that phase, not explore/init. Reopening to plan or clarify requires new plan approval. Unless light, rerun reviews and verifier. Observe all remaining test and final gates.
