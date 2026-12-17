## Commit hook: run server and related browser tests on commit
<!-- pr-body:lean-v4 -->

Every commit ran the whole unit suite. Now the quick server project runs whole and the slow browser project
runs only the tests related to the staged code; CI still runs everything.

### 1. Staged selection
What: The hook picks what to run from the staged paths.
Why: A full suite on every commit is slower than the change needs.
Before: every commit ran the whole unit suite.
After: related tests run, and CI still runs everything.

### Safety checks and rollback
Tooling only; the app does not change.

**End Human Review**
---
**Start Agent Review**

<details>
<summary>Catch-up record</summary>

- Fix tier: privacy, supply chain, legal, code security, and secrets or account information are clean.

</details>
