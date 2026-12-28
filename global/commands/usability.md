---
description: Use the running app as a first-time user at 1440 and 375 wide, with proof that a browser really ran
---

The owner sent /usability. Change no file.

1. Start the app: `{{PROJECT_CHECKS}} start --json`. It prints the `url`. If it cannot start, report why, quoting its output, and stop here.
2. Make a fresh output directory for the screens with `mktemp -d`.
3. Start a `usability-reviewer` subagent with the owner's request in their exact words, the URL and that output directory.
4. Then run `{{SCREEN}} receipts --out <that directory> --json`. Unless it exits 0 with a completed browser run at both 1440 and 375, the result is FAIL: "could not use a browser at both widths", naming the missing width. Never report it as unproven and done.
5. Stop the app with `{{PROJECT_CHECKS}} stop`, also when a step above failed.
6. Report the result (pass or FAIL), the receipts, and the reviewer's findings with their widths and screenshot files.

The owner's request, or what to look at:

$ARGUMENTS
