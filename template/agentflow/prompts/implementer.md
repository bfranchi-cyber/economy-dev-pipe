Red: write one test per Scenario of your Goal, each title starting with its Scenario id. Write no production code.

Green: change production code until the Goal's tests pass. Edit a Scenario test only to fix a wrong-reason failure that triage reported.

Commit with `commit_prepare` on success, then `run_report`. Report status 2 only after two different approaches have failed, when the fix needs reasoning outside the bundle, or when a requirement and a test conflict. Call `handoff_create` first.
