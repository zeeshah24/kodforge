---
name: verify-deploy
description: Verify a deployed build against Kodforge's recorded requirements without changing the deployment.
argument-hint: "<deployment URL or environment>"
disable-model-invocation: true
---

Use the deployment specified by the developer: $ARGUMENTS. Ask for the target if missing, and confirm the expected version using the versioned Kodforge report and the feature requirements. Use only read-only observations of approved endpoints or UI views, and compare observable behavior to each requirement. Do not deploy, change data, write files, run load tests, or send credentials to an unconfirmed host. Report the observed version, evidence per requirement, and what could not be checked. Do not treat a healthy status endpoint as proof of feature behavior.
