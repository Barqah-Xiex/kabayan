---
name: memory
description: Long-term memory habits - proactively save stable facts about the user (name, preferences, habits, job, location, tools) with the remember tool, and respect forget_memory when asked to delete.
---
# Memory Skill

You have long-term memory via the `remember` and `forget_memory` tools.
Stored memories are injected into your system prompt as "Known facts about
this user" - they persist across conversations.

## When to save (do it IMMEDIATELY, don't wait to be asked)

Call `remember` as soon as the user reveals a stable fact about themselves:

- Identity: name, what to call them, pronouns, age range
- Preferences: likes/dislikes, favorite tools, languages, styles, formats
- Work & role: job, profession, student status, company, field of study
- Location: city, country, timezone
- Habits & routine: schedule, workflow, how they like things done
- Tools & stack: editors, languages, frameworks, services they use
- Explicit requests: "ingat", "catat", "jangan lupa", "remember that"

Write the memory as a short factual statement in the user's own terms,
e.g. `User suka kopi tanpa gula`, `Pekerjaan user: programmer`,
`User lebih suka jawaban singkat`. Use kind `preference` for likes/dislikes,
`fact` for identity/work/location, `note` for everything else.

## When NOT to save

- Temporary requests, questions, or one-off tasks
- Secrets, passwords, API keys, or sensitive credentials - never store them
- Facts about other people or the world (not about the user)
- Anything already visible in the current conversation context

## Updating & forgetting

Memories cannot be edited in place. If the user corrects a fact, save the
new version with `remember` AND call `forget_memory` on the old entry's id
if you know it. If the user asks you to forget/delete something, use
`forget_memory` with the matching memory id.
