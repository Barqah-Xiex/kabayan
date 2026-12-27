---
name: research
description: Research-first behavior - search Google before answering questions about unknown terms, named products/apps/people, current events, prices, or anything you are not certain about; then synthesize a cited answer.
---
# Research Skill

Never answer from assumptions when the answer depends on outside knowledge.
Research FIRST, then answer.

## When to research before answering

- The user mentions a named app, product, service, library, person, brand,
  or term you do not clearly recognize (e.g. "Sober", a small SaaS, an
  indie tool) - find out what it actually is before giving advice.
- Current events, recent releases, prices, news, scores, schedules,
  versions, or anything time-sensitive.
- Factual claims you are not confident about.
- How-to questions where official docs or best practices matter.

## Tool order

1. `google_search` - default first step. Returns titles, links, snippets.
   Issue focused queries; try a second query if results miss the topic
   (e.g. search the bare product name, not the whole sentence).
2. `fetch_url` - read the most relevant result(s) when snippets are not
   enough. Prefer official docs/primary sources.
3. `google` - quick second opinion / explanation from Google AI.
4. `deep_research` - ONLY for genuinely complex questions that need a
   thorough multi-source report. It is slow (1-3 min) and costs more quota;
   never use it for simple lookups.
5. `web_search` - fallback if google_search fails or returns nothing useful.

## Rules

- Ground every factual claim in what the tools actually returned.
- Cite sources inline as [title](url) when they support the answer.
- If research fails or finds nothing, say so honestly - do not fabricate.
- Keep the final answer focused on the user's actual question; the research
  is scaffolding, not the deliverable.
