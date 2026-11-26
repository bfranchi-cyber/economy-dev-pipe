# Project-Level Rules

> Project-specific specialisation and corrections. Loaded after `org.md` and
> `team.md` as strict-additive guidance; contradictions with broader policy
> are rejected. Populated by practices-discovery and the self-learning loop.
>
> Use sparingly: most teams don't need a project layer. Reach for it
> only when this specific project needs stable, durable guidance beyond the
> team practice (for example, package-specific release checks or an additional
> regression suite for a legacy component).

## Way of Working

<!-- Project-specific specialisation. Example: -->
<!-- This monorepo requires package-scoped branch names and a package owner -->
<!-- review in addition to the team's normal merge policy. -->

## Walking Skeleton

<!-- Project-specific specialisation. Example: -->
<!-- The walking skeleton must exercise the legacy service adapter as well -->
<!-- as the new service boundary. -->

## Testing Posture

<!-- Project-specific specialisation. -->

## Guard Policy

<!-- Project-specific. Mode: strict, relaxed, or off. Strict here holds for every intent, whatever one person asks in chat; relaxed or off here applies to every intent whose policy came from its scope, unless the person sets another; changing this line changes it. A section under the retired Change Control heading, written by an earlier release, is still read. -->

## Deployment

<!-- Project-specific specialisation. -->

## Code Style

<!-- Project-specific specialisation. -->

## Tech Stack

<!-- Technology choices locked for this project. -->

## Decided

<!-- Decisions made in earlier stages that should not be re-asked. -->
<!-- Format: DECIDED: [decision] (Stage [slug], [date]) -->

## Scope Overrides

<!-- Custom scope rules for this project. -->

## Forbidden

<!-- Populated by practices-discovery affirmation gate. -->
<!-- Format: NEVER [behavior] (affirmed [date]) -->
<!-- Example: NEVER throw exceptions across service layer boundaries (affirmed 2026-05-17) -->

- NEVER leave dead code behind. (affirmed 2026-11-13)

- NEVER leave duplicated structure behind. (affirmed 2026-11-13)

## Mandated

<!-- Populated by practices-discovery affirmation gate. -->
<!-- Format: ALWAYS [behavior] (affirmed [date]) -->
<!-- Example: ALWAYS use Result<T,E> for fallible operations in service layer (affirmed 2026-05-17) -->

- ALWAYS write the failing test first, then make it pass, then refactor. (affirmed 2026-11-13)

- ALWAYS commit in small, ordered commits. (affirmed 2026-11-13)

## Corrections

<!-- Project-specific corrections from human feedback. -->
<!-- Format: NEVER/ALWAYS [behavior] (learned [date]) -->
- ALWAYS dispatch Code Generation to the developer agent one plan batch at a time, never the whole plan at once, and read each batch's report before starting the next. (learned 2026-11-19) <!-- cid:261113-agentflow-mvp:code-generation:77bdae5a3dadb39e099961f2c731214ff445613ae532c6dece378ceffa1fb3c4 -->
- ALWAYS run the stage reviewer on Sonnet (4.5 or 5.5). (learned 2026-11-19) <!-- cid:261113-agentflow-mvp:code-generation:e25748e380cba587f116aee9a2bff1cc5283778eb9a2be2d59915bc759952615 -->
- ALWAYS run the full checks (typecheck, lint, format check, full test suite) only once the whole Bolt is implemented, not between batches. (learned 2026-11-19) <!-- cid:261113-agentflow-mvp:code-generation:24d86867b248e214c6b1b74ebcc3c82acbdf414d8572d6d8353e8e034d0d502d -->
