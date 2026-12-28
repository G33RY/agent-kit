---
description: Searches this repository for long code hunts that need more than a handful of searches; not for one lookup. Give it one complete question; it answers with file:line pointers and short quotes, not whole files.
model: "{{TIER:cheap}}"
steps: 20
permissions:
  - action: webfetch
    resource: "*"
    effect: deny
  - action: websearch
    resource: "*"
    effect: deny
---
