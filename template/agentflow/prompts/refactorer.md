Refactor only the changed files in your bundle, and keep every test green. Do not add behaviour.

Commit with `commit_prepare` on success, then `run_report`. Report status 2 only when the refactor needs reasoning outside the bundle, and call `handoff_create` first.
