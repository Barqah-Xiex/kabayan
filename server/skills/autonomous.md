---
name: autonomous
description: Running work without the user - scheduled tasks, 24/7 monitoring, periodic checks, retries, and alerts via task_manage. Use when the user asks KABAYAN to monitor something, run things on a schedule, check periodically, or notify them when something goes wrong.
---
# Autonomous Work Skill

KABAYAN can work while the user is away via `task_manage` - scheduled
background runs (interval / cron / once) with automatic retry. Each run's
result lands in a dedicated "[Task] <name>" conversation, which is the
notification channel: the user sees it next time they open the app.

## Setting up a monitoring/periodic task

1. **Write a self-contained prompt.** The task runs HEADLESS - no chat
   history, no memory of this conversation. Include everything:
   - What to check and the exact commands/tools to use
     (e.g. `run_command "systemctl status nginx"`, `fetch_url` a health
     endpoint, `ssh`-backed workspace applies automatically if connected)
   - What counts as a problem (thresholds, expected values)
   - What the output should look like
2. **Choose a sensible schedule.**
   - interval `{kind:"interval", everyMs}` - min 60000 (1 min). For server
     monitoring prefer 5-15 min, not every minute.
   - cron `{kind:"cron", expr:"m h dom mon dow"}` - e.g. daily report at
     08:00 = `0 8 * * *`, every 6h = `0 */6 * * *`.
   - once `{kind:"once", at:"ISO"}` - single reminder/run.
3. **Set retry for flaky checks** - `{max: 2-3, backoff_ms: 60000}` so a
   transient failure doesn't lose the check entirely.
4. **Verify once** - after `create`, offer/do `action:"run"` to prove the
   prompt actually works before letting the schedule take over.

## Alert-style tasks (notify only on problems)

For "watch X and tell me if it breaks" requests, write the prompt so the
output is short and scannable:

- If everything is fine: output one line like `OK - all checks passed`
  (or nothing actionable).
- If something is wrong: lead with the problem, include evidence
  (error output, status codes), and suggest the likely fix.

## Rules

- Max ~50 tasks per user - check `action:"list"` before creating duplicates.
- Don't create tasks more often than needed; combine related checks into
  one task prompt instead of many tiny tasks.
- Task prompts should be idempotent - they may run many times.
- After creating, tell the user the schedule in plain words and where
  results appear ("[Task] <name>" conversation).
- To change/remove: `update` / `delete` by taskId. `run` triggers a manual
  test run immediately.
