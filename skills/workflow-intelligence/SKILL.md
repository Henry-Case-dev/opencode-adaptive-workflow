---
name: workflow-intelligence
description: Repository lookup/cache, Git-incremental code indexing, feature manifests, managed scratch and test lifecycle/portfolio-audit policy for the global OpenCode workflow.
compatibility: OpenCode V2; built-in SQLite FTS5; Python 3 optional for legacy diagnostics.
metadata:
  scope: global
  cache: sqlite-git-incremental
---

# Workflow intelligence
Use exact reads and Git first when known. Native `workflow_intel` uses local SQLite FTS5 with ranked Markdown sections, structural symbol/import candidates and shared immutable chunks per Git common directory. `task_context` accepts `task_id` or `query`; on a worker checkout without workflow DB use the task query/spec reference. `map` provides import candidates, locally resolved import edges and inbound-degree ranking, not a proven call graph. `history:true` explicitly includes archives. `limit`/`offset` page results, not a research restriction. `deep:true` optionally uses the legacy Python AST backend for locate/refs/impact. Native search has no paid services or added dependencies. Choose native `execute` for independent calls when useful and available; discover actual tool schemas, fall back to direct calls. Source remains authoritative. Never inject changing index data into system prompts. Documentation: keep active sections current, separate history, preserve original requirements and links, avoid new documentation rituals. `workflow_intel` is an optional disposable repository navigation/cache tool, not state, proof or prerequisite. `locate`/`refs`/`impact` for symbols, `search` for text, `feature_context`/`manifest_validate` only for existing relevant manifest, `test_audit` for candidate duplicate/obsolete/pin/slow tests (verify manually; static counts are not pytest collection), `stats` and `scratch_status` on demand. A failed cache falls back immediately to direct tools. Never force full index or create a manifest for every change. Native cache shares content across worktrees under WorkspaceData; view mappings preserve local changes. Legacy Python diagnostics retain their existing per-worktree cache. Both are independent of plans/workflow.db. Never use navigation cache as task state.

Read only the relevant reference when needed:
- planning.md: canonical queue, recovery, legacy transition.
- acceptance.md: two actual checkpoints and compact delivery record.
- quality.md: QA, test lifecycle, authorized live sandbox.
- storage.md: scoped cleanup and preservation.
- reporting.md: native dashboard, concise owner replies and execution diagnostics.
- memory.md: configured optional Memory MCP lookup/write.
These are procedures, not extra gates. Use legacy map/lineage/convergence tools only for concrete diagnostic questions. No routine full audit of all tasks/tests.
