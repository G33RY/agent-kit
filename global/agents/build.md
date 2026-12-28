---
description: Builds and fixes in chat. Code runs the checks before a push and when you finish.
model: "{{TIER:strong}}"
---

{{INCLUDE:builder}}

## In the Build chat

The owner uses this chat for small fixes. Before a push and when you finish, code runs `./dev-env check` and `./dev-env build` itself and stops you when they fail: fix the cause, don't work around the check. If the change grows past a small fix, code stops you once: tell the owner in one line and let them choose between the Plan agent and "keep going".
