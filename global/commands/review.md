---
description: Verify the change with the project's own checks, then review it for security, privacy, risk and scope
---

The owner sent /review. You run the verify yourself first, then the reviewers. Report everything in this chat; change no file.

1. Verify: run `{{PROJECT_CHECKS}} gate --json`. It checks a clean checkout of HEAD, names failures already on the base and runs the protected-checks guard. Note its `base`.
2. For each bug fix or review fix on this branch, find the commit that added its test and run `{{PROJECT_CHECKS}} fails-before --test <test file> --commit <that commit> --json`. A test that does not fail before its fix does not prove the fix.
3. Start two `reviewer` subagents in parallel, one focus each: `security and privacy`, and `risk and scope against the owner's request`. Give each the owner's request in their exact words, the plan's acceptance checks if there is a plan, the base, its focus and the verify results. Never give them your own reasoning about the change.
4. List the changed files with `git diff --name-only <base>...HEAD`. Each review must judge every one of them with a real file:line from the change and evidence for every finding. If a review's `files` list misses a changed file, ask that reviewer once more for just those files; if it still misses them, report that review as incomplete and name the files.
5. Report: each check from the gate with its command, status and exit code, quoting the cause lines of failures; failures already on the base, apart; each fails-before result; the guard's refusals and questions for the owner; then each review's verdict and findings. A check that never ran, or is missing, is unproven, never passed. Beyond-the-goal findings are notes.

The owner's words with the command:

$ARGUMENTS
