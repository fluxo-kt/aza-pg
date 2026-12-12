---
name: /review
description: Strategic review (auto-adaptable, checks uncommitted changes by default)
argument-hint: (optional) [PR#] or [file path] or [description] (uncommitted changes by default)
agent: plan
id: p-review
category: project
tags: [project, review]
---

Review $ARGUMENTS. If no target is specified, use the working changes including staged and new files, then the current PR if available, otherwise the most recent coherent change including HEAD. State the target, base and revision. Review the net diff for a commit group. Inspect separate commits only on explicit request.

1. Read the applicable AGENTS.md chain. Identify the promised outcome, users, data at risk and actions actually authorized. Keep review read-only unless fixes were requested. No delegation without separate approval for that launch.
2. Follow changed contracts from inputs through the real consumer. Include generated files, deployment copies, failure handling and recovery. For designs, prompts and plans, trace what the next reader would actually do, including a mistaken or interrupted attempt. Check current claims against primary evidence.
3. Prioritize data loss, security and broken behavior, then false passes, maintenance and measured performance. For each suspected defect, identify a concrete input that distinguishes it from correct behavior. Use disposable fixtures. Check whether the verifier could pass with the effect absent or fail on an unrelated change.
4. Prefer removing the cause or reusing the authoritative implementation. Compare credible alternatives by impact, effort and recovery. Keep tests only where they catch a distinct material failure within the local budget.

Report findings once, highest severity first (P0 critical through P4 minor). Give the file and line, trigger, consequence, evidence, smallest effective correction and how to verify it. Separate unverified risks from observed defects. State material gaps and decisions needed. If nothing significant surfaced, say so. Omit scores, empty sections, time estimates and duplicate task lists.
