#!/usr/bin/env python3
"""Read-only progress snapshot of explicitly selected active requirement maps.

Never infers task completion from files/tests/commits alone. Only VERIFIED requirements
count as completed; a slice is completed if every mapped requirement is VERIFIED.
Use one or more --map arguments to define the entire active reporting scope.
Run from the project repository root; maps are project files, this script is global.
"""
from __future__ import annotations

import argparse
import hashlib
from collections import Counter, defaultdict
from datetime import datetime
import json
from pathlib import Path
import re
import sys
import sqlite3

SCHEMA = "openworkflow-coverage-v1"
SCOPE_SCHEMA = "openworkflow-progress-scope-v1"
TASK_STATES = {"PENDING", "BUILDING", "REVIEW", "READY_FOR_LIVE", "WAITING_EXTERNAL", "BLOCKED_REAL_HUMAN_GATE", "FAILED", "VERIFIED", "CANCELLED"}
KNOWN_STATES = {"PENDING", "BUILDING", "REVIEW", "VERIFIED", "FAILED", "BLOCKED_REAL_HUMAN_GATE", "READY_FOR_LIVE"}


def read_sqlite_scope(path: Path):
    """Consistent read-only projection of canonical workflow.db; no JSON export."""
    try:
        conn = sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True)
        try:
            conn.execute('BEGIN')
            meta = {k: json.loads(v) for k, v in conn.execute('SELECT key,value FROM meta')}
            if meta.get('version') != 1:
                raise ValueError('unsupported workflow DB schema')
            tasks = [dict(json.loads(p), revision=r) for p,r in conn.execute('SELECT payload,revision FROM tasks ORDER BY position,id')]
            by_id = {r['id']: r for r in tasks}
            for row in tasks:
                if task_closed(row) or (row.get('status')=='CANCELLED' and row.get('cancellation_reason')):
                    continue
                parent = row.get('parent_id')
                seen = {row['id']}
                while parent in by_id and parent not in seen:
                    seen.add(parent)
                    by_id[parent]['scope_pending_children'] = True
                    parent = by_id[parent].get('parent_id')
            return {**meta.get('scope_extras', {}), 'schema': SCOPE_SCHEMA, 'storage_backend': 'sqlite', 'tasks': tasks, 'owner_inputs': meta.get('owner_inputs', []), 'focus': meta.get('focus')}
        finally:
            conn.close()
    except sqlite3.Error as exc:
        raise ValueError('workflow.db unavailable: ' + str(exc)) from exc


class SnapshotReads:
    """One invocation only: parse each file and hash each source once.

    No disk cache or cross-run reuse. A changed file invalidates the snapshot,
    rather than silently returning an old denominator or skipping a gate.
    """
    def __init__(self):
        self.bytes = {}
        self.objects = {}
        self.hashes = {}
        self.stamps = {}

    @staticmethod
    def stamp(p: Path):
        st = p.stat()
        return (st.st_size, st.st_mtime_ns, st.st_ctime_ns, st.st_ino)

    def read(self, p: Path) -> bytes:
        p = p.resolve()
        if p not in self.bytes:
            before = self.stamp(p)
            data = p.read_bytes()
            after = self.stamp(p)
            if before != after:
                raise ValueError(f"файл изменился во время подсчёта: {p}")
            self.bytes[p] = data
            self.stamps[p] = after
        return self.bytes[p]

    def text(self, p: Path) -> str:
        return self.read(p).decode("utf-8-sig")

    def json(self, p: Path):
        p = p.resolve()
        if p not in self.objects:
            self.objects[p] = read_sqlite_scope(p) if p.name == 'workflow.db' else json.loads(self.text(p))
        return self.objects[p]

    def sha(self, p: Path) -> str:
        p = p.resolve()
        if p not in self.hashes:
            self.hashes[p] = hashlib.sha256(self.read(p)).hexdigest().lower()
        return self.hashes[p]

    def changed(self):
        for p, stamp in self.stamps.items():
            try:
                if self.stamp(p) != stamp:
                    return str(p)
            except OSError:
                return str(p)
        return None


def audit_execution_queue(tasks: list[dict], project: Path | None = None,
                          reads: SnapshotReads | None = None) -> dict:
    """Read-only structural guard for the *existing* tasks[] execution queue.

    Mapping, queue admission and execution are distinct states. Never infer a
    running worker from BUILDING or an assigned position, and never mutate the
    owner's queue. Semantic dependency/slice and priority decisions belong to
    PM/Orchestrator, which have the relevant project sources.
    """
    open_rows = [row for row in tasks if isinstance(row, dict) and
                 str(row.get("status", "")).upper() not in {"VERIFIED", "CANCELLED"}]
    all_ids = {row.get("id") for row in tasks if isinstance(row, dict)}
    positions: dict[int, str] = {}
    issues: list[str] = []
    entries: list[dict] = []
    edges: dict[str, list[str]] = {}
    parked_delivery_tasks: list[str] = []
    for row in open_rows:
        tid = str(row.get("id") or "(no id)")
        pos, priority, blockers = row.get("queue_position"), row.get("priority"), row.get("blocked_by")
        if type(pos) is not int or pos <= 0:
            issues.append(f"{tid}: отсутствует положительный queue_position")
        elif pos in positions:
            issues.append(f"{tid}: queue_position={pos} занят задачей {positions[pos]}")
        else:
            positions[pos] = tid
        if not (isinstance(priority, str) and re.fullmatch(r"P[0-9]", priority.upper()) or
                type(priority) is int and 0 <= priority <= 9):
            issues.append(f"{tid}: отсутствует/некорректен priority (P0..P9 или 0..9)")
        if not isinstance(blockers, list) or any(not isinstance(b, str) or not b.strip() for b in blockers):
            issues.append(f"{tid}: blocked_by должен быть явным списком, включая []")
            blockers = []
        if len(set(blockers)) != len(blockers):
            issues.append(f"{tid}: дублирующиеся blocked_by")
        if tid in blockers:
            issues.append(f"{tid}: задача блокирует саму себя")
        # A non-task dependency (an internal slice, architecture contract or
        # external event) needs a trace to an existing project artifact. This
        # does not prove the dependency is necessary: PM reviews that.
        refs = row.get("blocker_sources", {})
        if refs is None:
            refs = {}
        if not isinstance(refs, dict):
            issues.append(f"{tid}: blocker_sources должен быть объектом")
            refs = {}
        for blocker in blockers:
            if blocker not in all_ids:
                ref = refs.get(blocker)
                if not isinstance(ref, str) or not ref.strip():
                    issues.append(f"{tid}: для зависимости {blocker} нет blocker_sources")
                elif project is not None:
                    source_path = _project_path(ref, project)
                    if not source_path.is_file():
                        issues.append(f"{tid}: blocker_sources для {blocker} не найден: {ref}")
        edges[tid] = [b for b in blockers if b in all_ids and b != tid]
        execution_state = row.get("execution_state", "")
        parked = False
        if execution_state == "delivered_awaiting_evidence":
            # Engineering closure is separate from acceptance. Validate the
            # recorded handoff; do not infer deployment or verification here.
            ids, ref = row.get("deferred_req_ids"), row.get("delivery_gate_ref")
            valid = (row.get("status") == "WAITING_EXTERNAL" and isinstance(ids, list)
                     and bool(ids) and all(isinstance(x, str) and x.strip() for x in ids)
                     and len(set(ids)) == len(ids) and isinstance(ref, str) and bool(ref.strip()))
            if valid and project is not None:
                receipt = _project_path(ref, project)
                valid = receipt.is_relative_to(project.resolve()) and receipt.is_file()
                # All outstanding mandatory rows must actually be postdeploy
                # future evidence, never a disguised active repair or canary.
                outstanding = set()
                try:
                    maps = row.get("maps", [])
                    if not maps:
                        valid = False
                    for path in maps:
                        data = reads.json(_project_path(path, project)) if reads else json.loads(_project_path(path, project).read_text(encoding="utf-8-sig"))
                        for req in data.get("items", []) + data.get("additional_requirements", []):
                            if req.get("disposition") != "required" or optional_owner_check(req) or req.get("status") == "VERIFIED":
                                continue
                            outstanding.add(req.get("req_id"))
                            wait = req.get("postrelease_wait")
                            if (req.get("status") != "READY_FOR_LIVE" or req.get("live_required") is not True
                                    or req.get("live_when") != "postdeploy" or not isinstance(wait, dict)
                                    or wait.get("nonblocking") is not True
                                    or not all(isinstance(wait.get(k), str) and wait[k].strip()
                                               for k in ("reason", "trigger", "next_check", "owner", "contract_ref"))):
                                valid = False
                    valid = valid and outstanding == set(ids)
                    if valid:
                        # This checks the durable receipt, not the remote deployment.
                        # The actual delivery gate must have run at handoff.
                        lines = (reads.text(receipt) if reads else receipt.read_text(encoding="utf-8-sig")).splitlines()
                        receipt_ids = set()
                        for line in lines:
                            if line.startswith("deferred_req_ids="):
                                values = json.loads(line.split("=", 1)[1])
                                if not isinstance(values, list) or not all(isinstance(v, str) for v in values):
                                    valid = False
                                else:
                                    receipt_ids.update(values)
                        valid = (valid and "engineering_delivery=PASS" in lines
                                 and "acceptance=PENDING_FUTURE_EVIDENCE" in lines
                                 and "engineering_delivery=FAIL" not in lines
                                 and receipt_ids == set(ids))
                except (OSError, ValueError, TypeError, AttributeError):
                    valid = False
            if not valid:
                issues.append(f"{tid}: delivered_awaiting_evidence требует WAITING_EXTERNAL, полного списка req_id и ссылки на успешный delivery gate; активные дефекты нельзя парковать")
            else:
                parked = True
                parked_delivery_tasks.append(tid)
        entries.append({"task_id": tid, "queue_position": pos, "priority": priority,
                        "blocked_by": blockers, "status": str(row.get("status", "")),
                        "execution_state": execution_state,
                        "dispatch_disposition": "parked_evidence" if parked else "assess_runnable"})
    # Detect cycles between in-scope tasks; a queue position cannot rescue one.
    visiting: set[str] = set()
    visited: set[str] = set()
    def visit(node: str, chain: list[str]) -> None:
        if node in visiting:
            issues.append("цикл зависимостей: " + " -> ".join(chain + [node]))
            return
        if node in visited:
            return
        visiting.add(node)
        for next_node in edges.get(node, []):
            if next_node in edges:
                visit(next_node, chain + [node])
        visiting.remove(node)
        visited.add(node)
    for task_id in edges:
        visit(task_id, [])
    entries.sort(key=lambda x: x["queue_position"] if type(x["queue_position"]) is int and x["queue_position"] > 0 else float("inf"))
    return {"complete": not issues, "open_tasks": len(open_rows),
            "registered": len(positions), "issues": issues, "entries": entries,
            "parked_delivery_tasks": parked_delivery_tasks}


def audit_delivery_receipts(tasks: list[dict], project: Path, reads: SnapshotReads,
                            parked: list[str]) -> dict:
    """Separate saved, whole-map engineering delivery from acceptance status.

    This is a read-only provenance check, NOT a new release gate or a remote
    health probe. Old status/receipt text alone never certifies delivery.
    Reconcile a stale receipt with existing proof; do not blindly reopen work.
    """
    certified, deferred, reconcile, observation = [], [], [], []
    root = project.resolve()
    parked = set(parked)
    resolved_paths = {}
    def inside(raw):
        if not isinstance(raw, str) or not raw.strip():
            raise ValueError("missing path")
        if raw not in resolved_paths:
            p = _project_path(raw, root)
            if not p.is_relative_to(root) or not p.is_file():
                raise ValueError("missing/outside project")
            resolved_paths[raw] = p
        return resolved_paths[raw]
    for task in tasks:
        tid = task["id"]
        status = task["status"].upper()
        if status == "CANCELLED":
            continue
        marked = task.get("execution_state") == "delivered_awaiting_evidence"
        if status != "VERIFIED" and not marked and not task.get("engineering_closed_at"):
            continue
        try:
            if not task.get("coverage_complete") or not task.get("maps"):
                raise ValueError("incomplete mapping")
            if status != "VERIFIED" and tid not in parked:
                raise ValueError("not a validated future-only handoff")
            receipt = inside(task.get("delivery_gate_ref"))
            receipt_lines = reads.text(receipt).splitlines()
            rows = [json.loads(line.split("=", 1)[1]) for line in receipt_lines
                    if line.startswith("delivery_receipt_v1=")]
            if not rows or receipt_lines.count("engineering_delivery=PASS") != len(rows) or any(line.startswith("FAIL:") or line == "engineering_delivery=FAIL" for line in receipt_lines):
                raise ValueError("missing successful full gate output")
            expected = {inside(m) for m in task["maps"]}
            seen, pending = set(), set()
            for row in rows:
                mp = inside(row["map"])
                if mp not in expected or mp in seen:
                    raise ValueError("wrong or duplicate map receipt")
                seen.add(mp)
                data = reads.json(mp)
                candidate = row["candidate"]
                if not isinstance(candidate, str) or not re.fullmatch(r"[0-9a-fA-F]{7,40}", candidate) or candidate != data.get("candidate_commit"):
                    raise ValueError("candidate mismatch")
                kind = row.get("kind")
                if kind == "deployment":
                    if row.get("deployed") != candidate or data.get("deployed_commit") != candidate:
                        raise ValueError("deployment mismatch")
                elif kind == "non_deployment":
                    if data.get("delivery_kind") != kind or row.get("deployed") is not None or data.get("deployed_commit") or data.get("delivery_evidence"):
                        raise ValueError("non-deployment mismatch")
                else:
                    raise ValueError("unknown delivery kind")
                files = row["inputs"]
                if not isinstance(files, dict) or not files:
                    raise ValueError("missing input bindings")
                bound = set()
                for name, digest in files.items():
                    f = inside(name)
                    if not isinstance(digest, str) or reads.sha(f) != digest:
                        raise ValueError("changed evidence or input")
                    bound.add(f)
                source = inside(data["source_path"])
                if not {mp, source} <= bound or reads.sha(source) != data.get("source_sha256"):
                    raise ValueError("missing map/source binding")
                if data.get("slice_graph_path"):
                    graph = inside(str(mp.parent / data["slice_graph_path"]))
                    if graph not in bound:
                        raise ValueError("missing graph binding")
                outstanding = set()
                mandatory = 0
                def bound_artifact(ev):
                    try:
                        return inside(ev.get("artifact_path")) in bound
                    except (OSError, ValueError, TypeError):
                        return False
                for req in data.get("items", []) + data.get("additional_requirements", []):
                    if req.get("disposition") != "required":
                        continue
                    if optional_owner_check(req):
                        if inside(req.get("owner_policy_ref")) not in bound or req.get("status") in {"FAILED", "BLOCKED_REAL_HUMAN_GATE"}:
                            raise ValueError("invalid optional observation")
                        continue
                    mandatory += 1
                    if kind == "non_deployment" and req.get("live_required") is True:
                        raise ValueError("live requirement in non-deployment receipt")
                    if req.get("status") != "VERIFIED":
                        wait = req.get("postrelease_wait")
                        if (req.get("status") != "READY_FOR_LIVE" or req.get("live_required") is not True or req.get("live_when") != "postdeploy" or not isinstance(wait, dict) or wait.get("nonblocking") is not True):
                            raise ValueError("active or mandatory immediate defect cannot be deferred")
                        outstanding.add(req["req_id"])
                    # At least one real implementation and review artifact must
                    # still exist in the exact hashed inputs. The gate checks
                    # detailed proof and candidate applicability at issuance.
                    evidence = req.get("evidence", [])
                    def candidate_proof(ev):
                        return (ev.get("candidate_commit") == candidate or
                                (ev.get("reuse_on_metadata") is True and ev.get("type") in {"review", "unit", "integration", "e2e", "test", "static", "inspection", "contract"} and bool(ev.get("artifact_sha256")) and bool(ev.get("contract_sha256")))) and bound_artifact(ev)
                    if not any(isinstance(ev, dict) and ev.get("type") == "review" and ev.get("reviewer_role") == "Reviewer" and ev.get("verdict") in {"Approved", "Approved for controlled deployment", "Approved for controlled deployment, parent not DONE"} and candidate_proof(ev) and (req.get("status") != "READY_FOR_LIVE" or ev.get("approved_postrelease_wait") == req.get("postrelease_wait")) for ev in evidence):
                        raise ValueError("missing bound review")
                    if not any(isinstance(ev, dict) and ev.get("type") in {"unit", "integration", "e2e", "live", "production", "ui", "provider", "test", "manual", "static", "inspection", "contract", "smoke"} and candidate_proof(ev) for ev in evidence):
                        raise ValueError("missing bound implementation evidence")
                if not mandatory:
                    raise ValueError("no mandatory requirements")
                if kind == "deployment" and not any(isinstance(ev, dict) and ev.get("type") == "production" and ev.get("candidate_commit") == candidate and ev.get("deployed_commit") == candidate and bound_artifact(ev) for ev in data.get("delivery_evidence", [])):
                    raise ValueError("missing bound deployment proof")
                if not isinstance(row.get("deferred_req_ids"), list) or set(row["deferred_req_ids"]) != outstanding:
                    raise ValueError("deferred requirements differ")
                pending.update(outstanding)
            if seen != expected or (status == "VERIFIED" and pending) or (status != "VERIFIED" and (not pending or pending != set(task.get("deferred_req_ids", [])))):
                raise ValueError("incomplete whole-task receipt")
            certified.append(tid)
            if pending:
                deferred.append(tid)
        except (OSError, ValueError, TypeError, KeyError, AttributeError):
            reconcile.append(tid)
        # Optional observations are never dispatchable or an engineering count.
        try:
            if any(optional_owner_check(req) and req.get("disposition") == "required" and req.get("status") != "VERIFIED"
                   for m in task.get("maps", []) for data in [reads.json(inside(m))]
                   for req in data.get("items", []) + data.get("additional_requirements", [])):
                observation.append(tid)
        except (OSError, ValueError, TypeError, AttributeError):
            pass
    return {"done": len(certified), "total": sum(t["status"].upper() != "CANCELLED" for t in tasks),
            "certified_task_ids": certified, "external_evidence_task_ids": deferred,
            "reconcile_task_ids": reconcile, "optional_observation_task_ids": observation}


def optional_owner_check(row: dict) -> bool:
    return row.get("verification_tier", "engineering") == "owner_optional"



def _load_maps(paths: list[str], namespaces: dict[Path, str] | None = None, project: Path | None = None,
               reads: SnapshotReads | None = None) -> dict:
    reads = reads or SnapshotReads()
    statuses: dict[tuple[str, str], str] = {}
    owners: dict[str, set[tuple[str, str]]] = defaultdict(set)
    duplicates = 0
    optional_statuses = {}
    paths_seen = set()
    ordered_paths: list[str] = []
    for raw_path in paths:
        p = _project_path(raw_path, project or Path.cwd())
        if p in paths_seen:
            continue
        paths_seen.add(p)
        ordered_paths.append(str(p))
        if not p.is_file():
            raise ValueError(f"карта не найдена: {p}")
        try:
            data = reads.json(p)
        except (UnicodeError, json.JSONDecodeError) as exc:
            raise ValueError(f"карта не читается: {p}: {exc}") from exc
        if not isinstance(data, dict) or data.get("schema") != SCHEMA:
            raise ValueError(f"неподдерживаемый формат карты: {p}")
        a = data.get("items", [])
        b = data.get("additional_requirements", [])
        if not isinstance(a, list) or not isinstance(b, list):
            raise ValueError(f"некорректные разделы карты: {p}")
        for i, row in enumerate(a + b, 1):
            if not isinstance(row, dict):
                raise ValueError(f"некорректная строка {i}: {p}")
            if row.get("disposition") != "required":
                continue
            rid = str(row.get("req_id") or row.get("source_id") or "").strip()
            owner = str(row.get("slice") or "").strip()
            state = str(row.get("status") or "UNKNOWN").strip().upper()
            if not rid or not owner:
                raise ValueError(f"обязательное требование без ID/владельца (строка {i}): {p}")
            if state not in KNOWN_STATES:
                raise ValueError(f"неизвестный статус {state} для требования {rid}: {p}")
            if row.get("verification_tier", "engineering") not in {"engineering", "owner_optional"}:
                raise ValueError(f"неизвестный verification_tier у {rid}: {p}")
            # The progress reader must not trust an unchecked optional label.
            # Require the same simple preconditions as the gate before excluding a row.
            if optional_owner_check(row):
                links = row.get("engineering_req_ids")
                if (row.get("live_required", False) is not False or
                    not row.get("owner_policy_ref") or
                    len(str(row.get("owner_optional_reason", "")).strip()) < 16 or
                    not isinstance(links, list) or not links):
                    raise ValueError(f"непроверенная классификация необязательной проверки {rid}: {p}")
                key = (str(p), rid)
                if key in statuses:
                    raise ValueError(f"одно требование не может быть и обязательным, и добровольным: {rid} в {p}")
                if key in optional_statuses and optional_statuses[key] != state:
                    raise ValueError(f"у необязательной проверки два статуса: {rid} в {p}")
                optional_statuses[key] = state
                if state in {"FAILED", "BLOCKED_REAL_HUMAN_GATE"}:
                    raise ValueError(f"проблема в необязательной проверке {rid}: требуется анализ дефекта")
                continue
            key = (str(p), rid)
            if key in optional_statuses:
                raise ValueError(f"одно требование не может быть и обязательным, и добровольным: {rid} в {p}")
            if key in statuses:
                duplicates += 1
                # Contradictory duplicates are data quality defects, not two requirements.
                if statuses[key] != state:
                    raise ValueError(f"у одного требования два статуса: {rid} в {p}")
            else:
                statuses[key] = state
            owner_key = (namespaces.get(p, "legacy") if namespaces else "legacy", owner)
            owners[owner_key].add(key)
    # Reference integrity for all optional rows, including across two maps of one epic:
    # only listed engineering requirements can justify treating feedback as optional.
    engineering_by_map = defaultdict(set)
    for map_path, rid in statuses:
        engineering_by_map[map_path].add(rid)
    for raw_path in ordered_paths:
        p = Path(raw_path)
        map_engineering_rids = engineering_by_map[str(p)]
        data = reads.json(p)
        for row in data.get("items", []) + data.get("additional_requirements", []):
            if row.get("disposition") == "required" and optional_owner_check(row):
                if not all(isinstance(x, str) and x in map_engineering_rids
                           for x in row["engineering_req_ids"]):
                    raise ValueError(f"owner_optional без инженерной пары: {row.get('req_id')} в {p}")
                policy = Path(row["owner_policy_ref"])
                if not policy.is_absolute():
                    policy = (project or Path.cwd()) / policy
                if not policy.is_file():
                    raise ValueError(f"не найден owner_policy_ref у {row.get('req_id')}: {policy}")
    if not statuses:
        raise ValueError("нет обязательных требований в выбранных картах")
    stat_counts = Counter(statuses.values())
    completed_req = stat_counts.get("VERIFIED", 0)
    done_slices = sum(all(statuses[key] == "VERIFIED" for key in keys) for keys in owners.values())
    return {
        "maps": ordered_paths,
        "slices": {"done": done_slices, "total": len(owners)},
        "requirements": {"done": completed_req, "total": len(statuses)},
        "statuses": dict(sorted(stat_counts.items())),
        "owner_optional_checks": {"total": len(optional_statuses),
                                  "pending": sum(x != "VERIFIED" for x in optional_statuses.values()),
                                  "verified": sum(x == "VERIFIED" for x in optional_statuses.values())},
        "unverified": len(statuses) - completed_req,
        "duplicates_collapsed": duplicates,
    }



# Source-wide reverse inventory: a section can be PENDING, mapped, or historically
# disposed, but it cannot disappear because no task/map was ever created for it.
# This deliberately checks STRUCTURE, not whether PM understood every clause.
HEADING = re.compile(r"^(#{1,6})\s+(.*?)\s*#*\s*$")
FENCE = re.compile(r"^\s*(`{3,}|~{3,})")


def _project_path(raw: str, project: Path) -> Path:
    path = Path(raw)
    return (path if path.is_absolute() else project / path).resolve()


def source_sections(source: Path, level: int | None = None, reads: SnapshotReads | None = None) -> tuple[int, list[dict]]:
    """Top-level Markdown sections, stable by heading text + duplicate ordinal.

    Ignore headings in fenced code. A single document-title heading is skipped in
    favor of the next level when the document has many second-level sections.
    """
    lines = (reads.text(source) if reads else source.read_text(encoding="utf-8-sig")).splitlines()
    headings = []
    fence_char, fence_len = None, 0
    for number, line in enumerate(lines, 1):
        fence = FENCE.match(line)
        if fence:
            marker = fence.group(1)
            if fence_char is None:
                fence_char, fence_len = marker[0], len(marker)
            elif fence_char == marker[0] and len(marker) >= fence_len:
                fence_char, fence_len = None, 0
            continue
        if fence_char is not None:
            continue
        found = HEADING.match(line)
        if found:
            headings.append((number, len(found.group(1)), found.group(2).strip()))
    if level is None:
        level = min((entry[1] for entry in headings), default=1)
        if sum(h[1] == level for h in headings) == 1 and any(h[1] == level + 1 for h in headings):
            level += 1
    if level not in range(1, 7):
        raise ValueError("heading_level должен быть от 1 до 6")
    sections = []
    starts = [(n, title) for n, depth, title in headings if depth == level]
    if not starts and any(x.strip() for x in lines):
        starts = [(1, "(no heading)")]
    # Material preceding the first selected heading can itself contain owner
    # instructions; never silently drop it (e.g. a document-level preface).
    if starts and starts[0][0] > 1 and any(x.strip() for x in lines[:starts[0][0]-1]):
        starts.insert(0, (1, "(preamble)"))
    seen = Counter()
    for index, (start, title) in enumerate(starts):
        end = starts[index+1][0]-1 if index+1 < len(starts) else len(lines)
        norm = re.sub(r"\s+", " ", title).casefold()
        seen[norm] += 1
        ident = f"H{level}:{hashlib.sha256(norm.encode('utf8')).hexdigest()[:12]}:{seen[norm]}"
        contents = "\n".join(lines[start-1:end]).encode("utf8")
        sections.append({"id": ident, "heading": title, "start_line": start, "end_line": end,
                         "sha256": hashlib.sha256(contents).hexdigest()})
    return level, sections


def inventory_template(source: Path, project: Path, level: int | None = None) -> dict:
    level, sections = source_sections(source, level)
    try:
        source_name = str(source.relative_to(project))
    except ValueError:
        source_name = str(source)
    return {"source_path": source_name, "heading_level": level, "sections": [
        {"id": section["id"], "sha256": section["sha256"],
         "disposition": "unreviewed", "target_task_ids": [],
         "coverage_refs": [], "reason": ""}
        for section in sections]}


def audit_source_inventory(scope: dict, scope_path: Path, task_by_id: dict,
                           inputs_by_id: dict, stale: list[str], reads: SnapshotReads | None = None) -> dict:
    """Bidirectional check of all source sections and their explicit dispositions.

    No automatic task creation, completion, status adjustment or overwrite.
    An old heading stays historical only when there is a documented reason.
    """
    project = scope_path.parent.parent if scope_path.parent.name == "plans" else scope_path.parent
    raw = scope.get("source_inventory")
    default_source = project / "plans" / "current_task.md"
    if raw is None:
        if default_source.is_file():
            stale.append("current_task.md существует, но source_inventory не создан: обратный учёт разделов отсутствует")
        return {"total": 0, "accounted": 0, "unreviewed": [], "drift": []}
    if not isinstance(raw, dict) or not isinstance(raw.get("sections"), list):
        stale.append("source_inventory имеет неправильный формат")
        return {"total": 0, "accounted": 0, "unreviewed": [], "drift": []}
    sp = raw.get("source_path")
    if not isinstance(sp, str) or not sp.strip():
        stale.append("source_inventory без source_path")
        return {"total": 0, "accounted": 0, "unreviewed": [], "drift": []}
    source = _project_path(sp, project)
    if not source.is_file():
        stale.append(f"source_inventory: не найден исходный файл {sp}")
        return {"total": 0, "accounted": 0, "unreviewed": [], "drift": []}
    if default_source.is_file() and source != default_source.resolve():
        stale.append("source_inventory не охватывает актуальный plans/current_task.md")
    try:
        level, observed = source_sections(source, raw.get("heading_level"), reads)
    except (OSError, UnicodeError, ValueError) as exc:
        stale.append(f"source_inventory: не удалось прочитать исходный файл: {exc}")
        return {"total": 0, "accounted": 0, "unreviewed": [], "drift": []}
    registered = {}
    for entry in raw["sections"]:
        if not isinstance(entry, dict) or not isinstance(entry.get("id"), str):
            stale.append("source_inventory: некорректная запись раздела")
            continue
        sid = entry["id"]
        if sid in registered:
            stale.append(f"source_inventory: повторный ID раздела {sid}")
        registered[sid] = entry
    actual = {section["id"]: section for section in observed}
    unmatched, drift, accounted = [], [], 0
    for sid, section in actual.items():
        entry = registered.get(sid)
        if not entry:
            unmatched.append(f"{section['heading']} (стр. {section['start_line']})")
            stale.append(f"не учтён раздел current_task: {section['heading']} (стр. {section['start_line']})")
            continue
        if entry.get("sha256") != section["sha256"]:
            drift.append(sid)
            stale.append(f"раздел current_task изменён: {section['heading']} - повторить сверку")
            continue
        mode = entry.get("disposition")
        targets = entry.get("target_task_ids", [])
        if not isinstance(targets, list) or not all(isinstance(t, str) and t in task_by_id for t in targets):
            stale.append(f"раздел {sid}: отсутствующая или неверная связанная задача")
            continue
        refs = entry.get("coverage_refs", [])
        if mode == "mapped":
            if not targets or not isinstance(refs, list) or not refs:
                stale.append(f"раздел {sid}: нет задачи и проверяемой карты покрытия")
                continue
            owned_maps = {_project_path(m, project) for tid in targets for m in task_by_id[tid].get("maps", [])}
            if any(not isinstance(m, str) or _project_path(m, project) not in owned_maps
                   or not _project_path(m, project).is_file() for m in refs):
                stale.append(f"раздел {sid}: карта покрытия отсутствует или не принадлежит связанной задаче")
                continue
        elif mode == "superseded":
            by = entry.get("superseded_by_input")
            reason = str(entry.get("reason") or "").strip()
            if len(reason) < 16 or by not in inputs_by_id or not inputs_by_id[by].get("reconciled"):
                stale.append(f"раздел {sid}: устаревание не подтверждено более новым поручением")
                continue
        elif mode == "context":
            if len(str(entry.get("reason") or "").strip()) < 24:
                stale.append(f"раздел {sid}: объявлен контекстом без конкретного основания")
                continue
        elif mode == "excluded":
            by = entry.get("excluded_by_input")
            if len(str(entry.get("reason") or "").strip()) < 16 or by not in inputs_by_id or inputs_by_id[by].get("kind") != "cancellation" or not inputs_by_id[by].get("reconciled"):
                stale.append(f"раздел {sid}: исключение без прямого подтверждения владельца")
                continue
        else:
            unmatched.append(f"{section['heading']} (стр. {section['start_line']})")
            stale.append(f"раздел {sid} не классифицирован ({mode})")
            continue
        accounted += 1
    for sid in registered.keys() - actual.keys():
        drift.append(sid)
        stale.append(f"source_inventory содержит устаревший/удалённый раздел {sid}")
    return {"total": len(observed), "accounted": accounted, "unreviewed": unmatched, "drift": drift,
            "heading_level": level}



def audit_input_links(raw_inputs: list[dict], tasks: list[dict], project: Path,
                      stale: list[str], reads: SnapshotReads | None = None) -> None:
    """A boolean `reconciled` cannot substitute for source->requirement evidence.

    This is a structural check. PM still independently audits all clauses and the
    meaning of the linked requirements. The function is strictly read-only.
    """
    task_by_id = {row.get("id"): row for row in tasks if isinstance(row, dict)}
    map_cache: dict[Path, dict | None] = {}
    for entry in raw_inputs:
        if not entry.get("reconciled") or entry.get("kind") == "cancellation":
            continue
        iid = entry["id"]
        targets = entry.get("target_task_ids", [])
        links = entry.get("coverage_refs", [])
        recorded = entry.get("recorded_in")
        documented_decision = (entry.get("kind") == "decision" and isinstance(recorded, str)
                               and bool(recorded.strip()) and _project_path(recorded, project).is_file())
        if not isinstance(links, list):
            stale.append(f"{iid}: coverage_refs должен быть массивом")
            continue
        if not links and not documented_decision:
            stale.append(f"{iid}: reconciled=true без source→requirement refs или доказанного решения")
            continue
        covered_targets: set[str] = set()
        for link in links:
            if not isinstance(link, dict):
                stale.append(f"{iid}: некорректный coverage_ref")
                continue
            tid, m, ids = link.get("task_id"), link.get("map"), link.get("req_ids")
            if tid not in targets or tid not in task_by_id:
                stale.append(f"{iid}: coverage_ref ссылается на чужую/несуществующую задачу {tid}")
                continue
            if not isinstance(m, str) or not m.strip() or not isinstance(ids, list) or not ids or not all(isinstance(x, str) and x.strip() for x in ids):
                stale.append(f"{iid}: coverage_ref без map и req_ids")
                continue
            pmap = _project_path(m, project)
            if pmap not in {_project_path(p, project) for p in task_by_id[tid].get("maps", [])}:
                stale.append(f"{iid}: карта {m} не принадлежит задаче {tid}")
                continue
            if pmap not in map_cache:
                try:
                    map_cache[pmap] = reads.json(pmap) if reads else json.loads(pmap.read_text(encoding="utf-8-sig"))
                except (OSError, UnicodeError, json.JSONDecodeError):
                    map_cache[pmap] = None
            data = map_cache[pmap]
            if not isinstance(data, dict) or data.get("schema") != SCHEMA:
                stale.append(f"{iid}: отсутствует/повреждена карта {m}")
                continue
            items = data.get("items", []) + data.get("additional_requirements", [])
            exists = {str(r.get("req_id")) for r in items if isinstance(r, dict) and r.get("disposition") == "required"}
            missing = [rid for rid in ids if rid not in exists]
            if missing:
                stale.append(f"{iid}: в {m} не найдены обязательные требования {', '.join(missing)}")
            else:
                covered_targets.add(tid)
        if not documented_decision:
            for tid in targets:
                if tid not in covered_targets:
                    stale.append(f"{iid}: нет доказанной связи с обязательными требованиями задачи {tid}")


def _load_scope(scope_path: str, label: str, reads: SnapshotReads | None = None) -> dict:
    """Explicit inventory of ALL in-scope owner requests, not just requirements maps.

    File paths are relative to the project cwd or absolute. The owner-created
    current_task.md remains read-only; root-input tasks require durable snapshots.
    A changed source checksum invalidates the previous percentage until reconciliation.
    """
    reads = reads or SnapshotReads()
    path = Path(scope_path).resolve()
    if not path.is_file():
        raise ValueError(f"нет реестра задач: {path}")
    try:
        root = reads.json(path)
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise ValueError(f"реестр не читается: {path}: {exc}") from exc
    if root.get("schema") != SCOPE_SCHEMA or not isinstance(root.get("tasks"), list):
        raise ValueError("неподдерживаемый формат реестра задач")
    project = path.parent.parent if path.parent.name == "plans" else path.parent
    tasks = root["tasks"]
    if not tasks:
        raise ValueError("реестр задач пуст; проценты не подтверждены")
    task_ids, map_paths, uncovered, stale = set(), [], [], []
    raw_inputs = root.get("owner_inputs", [])
    if not isinstance(raw_inputs, list):
        raise ValueError("owner_inputs должен быть массивом")
    input_by_id: dict[str, dict] = {}
    pending_inputs: list[str] = []
    for row in raw_inputs:
        if not isinstance(row, dict):
            raise ValueError("элемент owner_inputs должен быть объектом")
        iid = str(row.get("id") or "").strip()
        if not iid or iid in input_by_id:
            raise ValueError(f"пустой или повторный ID входящего поручения: {iid!r}")
        input_by_id[iid] = row
        kind = row.get("kind")
        if kind not in {"new_task", "amendment", "correction", "cancellation", "decision"}:
            raise ValueError(f"неизвестный тип входящего поручения {iid}: {kind}")
        targets = row.get("target_task_ids")
        if not isinstance(targets, list) or len(set(map(str, targets))) != len(targets) or not all(isinstance(x, str) and x.strip() for x in targets):
            raise ValueError(f"некорректные связи с задачами у {iid}")
        if not isinstance(row.get("reconciled"), bool):
            raise ValueError(f"reconciled должен быть boolean у {iid}")
        sp, fp = row.get("source_path"), row.get("source_sha256")
        if not isinstance(sp, str) or not sp.strip() or not isinstance(fp, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", fp):
            stale.append(f"{iid}: нет проверяемого источника входящего поручения")
        else:
            source = _project_path(sp, project)
            if not source.is_file():
                stale.append(f"{iid}: потерян исходный текст/снимок ({sp})")
            elif reads.sha(source) != fp.lower():
                stale.append(f"{iid}: исходный текст изменился после регистрации")
        if not row["reconciled"]:
            pending_inputs.append(iid)
    # Detect source snapshots that were written but never registered in the shared index.
    inbox = path.parent / "owner_inputs"
    if inbox.is_dir():
        indexed = {_project_path(row["source_path"], project) for row in raw_inputs
                   if isinstance(row.get("source_path"), str) and row["source_path"].strip()}
        for orphan in sorted(inbox.glob("*.md")):
            if orphan.resolve() not in indexed:
                stale.append(f"неучтённое входящее поручение: {orphan}")
    completed_with_maps: list[tuple[str, list[str]]] = []
    map_namespaces: dict[Path, str] = {}
    status_count = Counter()
    for row in tasks:
        if not isinstance(row, dict):
            raise ValueError("запись задачи должна быть объектом")
        tid = str(row.get("id") or "").strip()
        if not tid or tid in task_ids:
            raise ValueError(f"пустой или повторный ID задачи: {tid!r}")
        task_ids.add(tid)
        status = str(row.get("status") or "").strip().upper()
        if status not in TASK_STATES:
            raise ValueError(f"неверный статус задачи {tid}: {status}")
        status_count[status] += 1
        sp, fingerprint = row.get("source_path"), row.get("source_sha256")
        if not isinstance(sp, str) or not sp.strip() or not isinstance(fingerprint, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", fingerprint):
            stale.append(f"{tid}: нет проверяемого снимка исходного задания")
        else:
            source = _project_path(sp, project)
            if not source.is_file():
                stale.append(f"{tid}: исходный файл не найден ({sp})")
            elif reads.sha(source) != fingerprint.lower():
                stale.append(f"{tid}: исходное задание изменилось после последнего учёта")
        mp = row.get("maps", [])
        if not isinstance(mp, list) or not all(isinstance(x, str) and x.strip() for x in mp):
            raise ValueError(f"неверный список карт для задачи {tid}")
        # New tasks count immediately; requirements count only after PM maps them.
        if status != "CANCELLED" and (not row.get("coverage_complete") or not mp):
            uncovered.append(tid)
        if status == "CANCELLED":
            cancellation_id = row.get("cancelled_by_input")
            cancellation = input_by_id.get(cancellation_id)
            if (not cancellation or cancellation.get("kind") != "cancellation"
                or not cancellation.get("reconciled") or tid not in cancellation.get("target_task_ids", [])):
                stale.append(f"{tid}: отмена не подтверждена привязанным решением владельца")
            continue  # Retain history, exclude deliberately cancelled requirements from active totals.
        if status == "VERIFIED" and mp:
            completed_with_maps.append((tid, [str(_project_path(m, project)) for m in mp]))
        for raw_map in mp:
            resolved = _project_path(raw_map, project)
            if resolved in map_namespaces and map_namespaces[resolved] != tid:
                raise ValueError(f"одна карта привязана к двум разным поручениям: {raw_map}")
            map_namespaces[resolved] = tid
            map_paths.append(str(resolved))
    for iid, entry in input_by_id.items():
        targets = entry["target_task_ids"]
        missing_targets = [tid for tid in targets if tid not in task_ids]
        if missing_targets and entry["reconciled"]:
            stale.append(f"{iid}: поручение ссылается на несуществующие задачи: {', '.join(missing_targets)}")
        if entry["reconciled"] and not targets:
            # A global policy/decision may have no feature owner, but must point to its recorded outcome.
            ref = entry.get("recorded_in")
            if entry["kind"] != "decision" or not isinstance(ref, str) or not ref.strip() or not _project_path(ref, project).is_file():
                stale.append(f"{iid}: закрытое поручение не связано с задачей или документированным решением")
        if entry["reconciled"] and targets and entry["kind"] != "cancellation":
            for tid in targets:
                target = next((t for t in tasks if t.get("id") == tid), None)
                if target is not None and target.get("status") != "CANCELLED" and (
                    not target.get("coverage_complete") or not target.get("maps")
                ):
                    stale.append(f"{iid}: закрыт учёт входа, но карта требований задачи {tid} неполная")
    for tid, mapped_paths in completed_with_maps:
        if tid in uncovered:
            stale.append(f"{tid}: задача помечена VERIFIED без завершённого учёта требований")
            continue
        try:
            evidence = _load_maps(mapped_paths, project=project, reads=reads)
            if evidence["requirements"]["done"] != evidence["requirements"]["total"]:
                stale.append(f"{tid}: задача VERIFIED, но в карте остались неподтверждённые требования")
        except ValueError as exc:
            stale.append(f"{tid}: ошибочная карта завершённой задачи: {exc}")
    project = path.parent.parent if path.parent.name == "plans" else path.parent
    audit_input_links(raw_inputs, tasks, project, stale, reads)
    section_coverage = audit_source_inventory(root, path, {t["id"]: t for t in tasks}, input_by_id, stale, reads)
    # Statuses are not inferred from map completion. Flag candidates for evidence
    # reconciliation without auto-marking DONE or pausing unrelated workers.
    status_drift_candidates = []
    for task in tasks:
        if task["status"] not in {"PENDING", "BUILDING", "REVIEW"} or not task.get("maps") or not task.get("coverage_complete"):
            continue
        try:
            check = _load_maps(task["maps"], project=project, reads=reads)
        except (ValueError, OSError):
            continue
        if check["requirements"]["done"] == check["requirements"]["total"]:
            status_drift_candidates.append(task["id"])
    queue_audit = audit_execution_queue(tasks, project=project, reads=reads)
    delivery = audit_delivery_receipts(tasks, project, reads, queue_audit["parked_delivery_tasks"])
    changed_targets = {tid for iid in pending_inputs for tid in input_by_id[iid]["target_task_ids"]}
    if changed_targets:
        removed = changed_targets.intersection(delivery["certified_task_ids"])
        for key in ("certified_task_ids", "external_evidence_task_ids"):
            delivery[key] = [tid for tid in delivery[key] if tid not in removed]
        delivery["reconcile_task_ids"] = list(dict.fromkeys(delivery["reconcile_task_ids"] + sorted(removed)))
        delivery["done"] = len(delivery["certified_task_ids"])
    # Optional existing task-row annotations: read-only convergence signals.
    # Missing records do not block a legacy workflow or imply approval.
    try:
        from workflow_convergence import audit_scope as audit_convergence_scope
    except ModuleNotFoundError:
        # The tests and some project harnesses load this script directly via
        # importlib.spec_from_file_location, without tools/ on sys.path.
        from importlib.util import module_from_spec, spec_from_file_location
        spec = spec_from_file_location("workflow_convergence", Path(__file__).with_name("workflow_convergence.py"))
        if spec is None or spec.loader is None:
            raise ValueError("workflow_convergence.py unavailable beside workflow_progress.py")
        mod = module_from_spec(spec)
        spec.loader.exec_module(mod)
        audit_convergence_scope = mod.audit_scope
    convergence_audit = audit_convergence_scope(root, repo=project)
    # Always distinguish total owner requests from requirements/slices.
    snap = {
        "at_local": _clock(), "scope": label, "scope_file": str(path),
        "tasks": {"done": status_count["VERIFIED"], "total": len(tasks) - status_count["CANCELLED"]},
        "task_statuses": dict(sorted(status_count.items())),
        "owner_inputs": {"registered": len(raw_inputs), "reconciled": len(raw_inputs)-len(pending_inputs),
                         "pending": pending_inputs},
        "unmapped_tasks": uncovered, "stale_sources": stale,
        "source_coverage": section_coverage, "status_drift_candidates": status_drift_candidates,
        "execution_queue": queue_audit, "queue_registration_complete": queue_audit["complete"],
        "engineering_delivery": delivery,
        "engineering_queue": {"task_ids": [e["task_id"] for e in queue_audit["entries"]
                                               if e["task_id"] not in delivery["external_evidence_task_ids"]],
                              "external_evidence_task_ids": delivery["external_evidence_task_ids"],
                              "delivery_reconciliation_task_ids": delivery["reconcile_task_ids"]},
        "convergence": convergence_audit,
        "measurable": not stale and not pending_inputs,
    }
    if pending_inputs:
        snap["intake_pending"] = pending_inputs
    if stale or pending_inputs:
        snap["reason"] = ("есть зарегистрированные, но ещё не согласованные поручения владельца: "
                          + ", ".join(pending_inputs[:8]) if pending_inputs else
                          "область задач или их подтверждения устарели; сначала сверить исходники, карты и статусы")
        if stale:
            return snap
    map_summary = _load_maps(map_paths, namespaces=map_namespaces, project=project, reads=reads) if map_paths else {}
    if not pending_inputs:
        snap.update(map_summary)
    if uncovered:
        snap["requirements_measurable"] = False
        snap["requirements_reason"] = f"{len(uncovered)} задач ещё не перенесены полностью в карты требований"
    elif not map_paths:
        snap["requirements_measurable"] = False
        snap["requirements_reason"] = "нет карт требований"
    else:
        snap["requirements_measurable"] = True
    # Reporting-only counts for the already registered, validated scope. Never
    # relax measurable or requirements_measurable for acceptance/continuation.
    if (pending_inputs or uncovered) and not stale:
        snap["registered_scope_progress"] = {"tasks": snap["tasks"], "engineering_delivery": delivery}
        # A valid mapped subset is visible even while a new task is unmapped.
        snap["registered_scope_progress"].update({k: map_summary[k] for k in ("slices", "requirements") if k in map_summary})
        if pending_inputs:
            snap["requirements_measurable"] = False
    return snap


# v4: execution state is a projection of the canonical task registry, never a
# side effect of inspecting mutable historical evidence. The legacy deep audit
# remains explicit (--legacy-audit) for investigating a concrete discrepancy.
CLOSED_LEGACY = {'VERIFIED', 'COMPLETED'}
EXCLUDED = {'CANCELLED', 'USER_EXCLUDED', 'N/A_WITH_REASON'}
READY_STATES = {'PENDING', 'PLANNED', 'READY', 'PREPARING', 'READY_TO_SHIP', 'NEEDS_FIXES', 'TO_DO', 'TODO'}
PASSIVE_STATES = {'WAITING_EXTERNAL', 'BLOCKED_REAL_HUMAN_GATE', 'BLOCKED', 'WAITING_OWNER'}
ACTIVE_STATES = READY_STATES | {'BUILDING', 'IN_PROGRESS', 'REVIEW', 'REVIEWING', 'DELIVERY', 'DEPLOYING', 'READY_FOR_LIVE', 'FAILED'}


def task_status(row):
    return str(row.get('status') or '').strip().upper() if isinstance(row, dict) else ''


def nonempty(value):
    return isinstance(value, str) and bool(value.strip())


def delivery_recorded(row):
    d = row.get('delivery') if isinstance(row, dict) else None
    if not isinstance(d, dict) or d.get('kind') not in ('deployment', 'non_deployment'):
        return False
    candidate = d.get('candidate')
    if not isinstance(candidate, str) or not re.fullmatch(r'(?:[0-9a-f]{40}|[0-9a-f]{64})', candidate, re.I):
        return False
    for key in ('review_ref', 'delivery_ref'):
        ref = d.get(key)
        if not isinstance(ref, str) or not re.fullmatch(r'(?:[0-9a-f]{40}|[0-9a-f]{64}):[^\r\n]+', ref, re.I):
            return False
    if not nonempty(d.get('result')):
        return False
    if (d.get('deployed_commit') != candidate if d['kind'] == 'deployment' else d.get('deployed_commit') is not None):
        return False
    deferred = d.get('deferred_req_ids', [])
    return isinstance(deferred, list) and all(nonempty(x) for x in deferred) and len(set(deferred)) == len(deferred)


def task_closed(row):
    return not (isinstance(row, dict) and row.get('scope_pending_children')) and (task_status(row) in CLOSED_LEGACY or (task_status(row) == 'DONE' and delivery_recorded(row)))


def task_index(scope):
    ids, duplicates = {}, set()
    for row in scope.get('tasks', []):
        if not isinstance(row, dict) or not nonempty(row.get('id')):
            continue
        tid = row['id']
        if tid in ids:
            duplicates.add(tid)
        else:
            ids[tid] = row
    for tid in duplicates:
        del ids[tid]
    return ids, duplicates


def pending_inputs(scope):
    inputs = scope.get('owner_inputs', [])
    return [r for r in inputs if isinstance(r, dict) and r.get('reconciled') is False] if isinstance(inputs, list) else []


def priority_of(value):
    if isinstance(value, str) and re.fullmatch(r'P[0-9]', value, re.I):
        return int(value[1])
    return value if type(value) is int and 0 <= value <= 9 else None


def position_of(value):
    return value if type(value) is int and 0 < value <= 2**53-1 else 2**53-1


def ready_task_ids(scope):
    if not isinstance(scope, dict) or scope.get('schema') != SCOPE_SCHEMA or not isinstance(scope.get('tasks'), list):
        return []
    ids, _ = task_index(scope)
    targets = {tid for entry in pending_inputs(scope) if isinstance(entry.get('target_task_ids'), list) for tid in entry['target_task_ids'] if isinstance(tid, str)}
    result = []
    focus = scope.get('focus')
    admitted = None
    if focus:
        admitted = set()
        stack = [focus.get('task_id')]
        while stack:
            tid = stack.pop()
            if tid in admitted or tid not in ids:
                continue
            admitted.add(tid)
            stack.extend(k for k, r in ids.items() if r.get('parent_id') == tid)
            stack.extend(k for k in (ids[tid].get('blocked_by') or []) if not task_closed(ids.get(k)))
    for tid, row in ids.items():
        if (admitted is not None and tid not in admitted) or row.get('assignment') or row.get('scope_pending_children'):
            continue
        pr = priority_of(row.get('priority'))
        if (task_status(row) not in READY_STATES and not (scope.get('storage_backend') == 'sqlite' and task_status(row) == 'REVIEW')) or pr is None or tid in targets:
            continue
        blockers = row.get('blocked_by')
        if not isinstance(blockers, list) or not all(nonempty(x) for x in blockers) or len(set(blockers)) != len(blockers):
            continue
        if any(b in targets or not task_closed(ids.get(b)) for b in blockers):
            continue
        if str(row.get('execution_state', '')).lower() in {'delivered_awaiting_evidence', 'waiting_external', 'blocked', 'running', 'assigned'}:
            continue
        result.append((pr, position_of(row.get('queue_position')), tid))
    return [tid for _, _, tid in sorted(result)]


def lean_scope_snapshot(scope_file, label, *, details=True):
    """Fast read-only projection. Historical closure is not re-certified here.

    Invalid records are reported, not silently deleted or converted to DONE.
    Map diagnostics never become scheduling/delivery gates. Unmapped tasks are
    legitimate and are counted in the primary task denominator immediately.
    """
    reads = SnapshotReads()
    path = Path(scope_file).resolve()
    root = reads.json(path)
    if not isinstance(root, dict) or root.get('schema') != SCOPE_SCHEMA or not isinstance(root.get('tasks'), list):
        raise ValueError('неподдерживаемый формат реестра задач')
    project = path.parent.parent if path.parent.name == 'plans' else path.parent
    ids, duplicates = task_index(root)
    pending = pending_inputs(root)
    historical, recorded, external, invalid, open_ids, observations, issues = [], [], [], [], [], [], []
    issues.extend(f'повторный ID: {tid}' for tid in sorted(duplicates))
    malformed = sum(not isinstance(r, dict) or not nonempty(r.get('id')) for r in root['tasks'])
    if malformed:
        issues.append(f'записей без ID: {malformed}')
    if not isinstance(root.get('owner_inputs', []), list):
        issues.append('некорректный список входящих поручений')
    positions = {}
    status_count = Counter()
    # Count distinct IDs only; duplicate/malformed records remain an explicit
    # completeness warning and never contribute to a positive completion claim.
    total = len(duplicates) + malformed
    for tid, row in ids.items():
        status = task_status(row)
        status_count[status] += 1
        if status in EXCLUDED:
            # Preserve old owner exclusions without silently certifying them.
            continue
        total += 1
        if task_closed(row):
            if status in CLOSED_LEGACY:
                historical.append(tid)
            else:
                recorded.append(tid)
                if row['delivery'].get('deferred_req_ids'):
                    external.append(tid)
            continue
        open_ids.append(tid)
        if status == 'DONE' or status not in ACTIVE_STATES | PASSIVE_STATES:
            invalid.append(tid)
            issues.append(f'{tid}: некорректное состояние или отсутствует запись доставки')
        if status == 'WAITING_EXTERNAL' and row.get('execution_state') == 'delivered_awaiting_evidence':
            # Old parking annotation is not a new delivery certificate; assess
            # this specific handoff when it matters, not every historical task.
            invalid.append(tid)
        pos = row.get('queue_position')
        if position_of(pos) != 2**53-1:
            if pos in positions:
                issues.append(f'{tid}: совпадает позиция с {positions[pos]} (не блокирует независимые задачи)')
            positions[pos] = tid
        if priority_of(row.get('priority')) is None:
            issues.append(f'{tid}: приоритет не задан')
        blockers = row.get('blocked_by')
        if not isinstance(blockers, list) or not all(nonempty(x) for x in blockers):
            issues.append(f'{tid}: не определены зависимости')
    done = len(historical) + len(recorded)
    delivery = {'done': done, 'total': total, 'certified_task_ids': recorded, 'legacy_closed_task_ids': historical,
                'external_evidence_task_ids': external, 'reconcile_task_ids': list(dict.fromkeys(invalid)),
                'optional_observation_task_ids': observations, 'recorded_count': len(recorded), 'historical_count': len(historical)}
    snap = {'projection': 'v4', 'at_local': _clock(), 'scope': label, 'scope_file': str(path),
            'tasks': {'done': done, 'total': total}, 'task_statuses': dict(status_count), 'engineering_delivery': delivery,
            'engineering_queue': {'task_ids': open_ids, 'ready_task_ids': ready_task_ids(root), 'external_evidence_task_ids': external,
                                  'delivery_reconciliation_task_ids': delivery['reconcile_task_ids']},
            'execution_queue': {'complete': not issues, 'issues': issues}, 'queue_registration_complete': not issues,
            'owner_inputs': {'pending': [r.get('id') for r in pending]}, 'stale_sources': [], 'measurable': bool(total),
            'requirements_measurable': False, 'unmapped_tasks': [], 'map_diagnostics': []}
    if issues or pending:
        snap['reason'] = 'Есть неподтверждённые записи или новые поручения; показан зарегистрированный объём.'
        snap['intake_pending'] = [r.get('id') for r in pending]
    if details:
        # Best-effort map statistics. Read each map once; no source hashes, old
        # evidence, Git commands, convergence audit or per-task full gate.
        paths, namespaces = [], {}
        for tid, row in ids.items():
            if task_status(row) in EXCLUDED:
                continue
            maps = row.get('maps', [])
            if not isinstance(maps, list) or not maps:
                snap['unmapped_tasks'].append(tid)
                continue
            for raw in maps:
                if not nonempty(raw):
                    snap['map_diagnostics'].append(tid + ': неверная ссылка на карту')
                    continue
                p = _project_path(raw, project)
                if not p.is_relative_to(project) or p in namespaces and namespaces[p] != tid:
                    snap['map_diagnostics'].append(tid + ': внешняя или общая карта')
                    continue
                namespaces[p] = tid
                paths.append(str(p))
        # Optional maps are a diagnostic subset, never a second task ledger.
        try:
            if paths:
                snap.update(_load_maps(paths, namespaces=namespaces, project=project, reads=reads))
                snap['requirements_measurable'] = True
        except (OSError, ValueError, TypeError, KeyError, AttributeError) as exc:
            snap['map_diagnostics'].append(str(exc))
        if snap.get('owner_optional_checks', {}).get('pending'):
            for tid, row in ids.items():
                for raw in row.get('maps', []) if isinstance(row.get('maps'), list) else []:
                    if not nonempty(raw):
                        continue
                    data = reads.objects.get(_project_path(raw, project))
                    if isinstance(data, dict) and any(isinstance(x, dict) and optional_owner_check(x) and x.get('status') != 'VERIFIED' for x in data.get('items', []) + data.get('additional_requirements', [])):
                        observations.append(tid)
                        break
    changed = reads.changed()
    if changed:
        snap['measurable'] = False
        snap['requirements_measurable'] = False
        snap['reason'] = 'Состояние изменилось во время подсчёта; цифры не подтверждены.'
        snap['stale_sources'] = [changed]
    return snap


def _clock() -> str:
    dt = datetime.now().astimezone()
    off = dt.strftime("%z")
    if re.fullmatch(r"[+-]\d{4}", off):
        off = off[:3] + ":" + off[3:]
    return dt.strftime("%Y-%m-%d %H:%M") + f" UTC{off}" if off else dt.isoformat(timespec="minutes")


def _stat(done: int, total: int, width: int = 20) -> str:
    pct = (100 * done // total) if total else 0
    full = (width * done // total) if total else 0
    return f"{done}/{total} ({pct}%) [{('#' * full) + ('-' * (width - full))}]"


def legacy_snapshot(paths: list[str], label: str, scope_file: str | None = None,
             require_queue: bool = False) -> dict:
    if scope_file:
        reads = SnapshotReads()
        snap = _load_scope(scope_file, label, reads)
        changed = reads.changed()
        if changed:
            snap["measurable"] = False
            snap.pop("registered_scope_progress", None)
            snap["reason"] = "файлы изменились во время подсчёта; нужен новый снимок"
            snap.setdefault("stale_sources", []).append(changed)
        if require_queue and not snap["queue_registration_complete"]:
            if snap["measurable"] and not snap.get("stale_sources"):
                snap.setdefault("registered_scope_progress", {k: snap[k] for k in ("tasks", "slices", "requirements", "engineering_delivery") if k in snap})
            snap["measurable"] = False
            queue_reason = "очередь исполнения не завершена: отсутствует позиция, приоритет или проверяемая зависимость"
            snap["reason"] = snap.get("reason", "") + ("; " if snap.get("reason") else "") + queue_reason
        return snap
    snap = {"at_local": _clock(), "scope": label}
    if paths:
        reads = SnapshotReads()
        snap.update(_load_maps(paths, reads=reads))
        changed = reads.changed()
        snap["measurable"] = not changed
        if changed:
            snap["reason"] = "файлы изменились во время подсчёта; нужен новый снимок"
    else:
        snap["measurable"] = False
        snap["reason"] = "не указаны карты/реестр активных задач; процент нельзя подтвердить"
    return snap


def snapshot(paths, label, scope_file=None, require_queue=False, *, legacy_audit=False, details=True):
    if scope_file and not legacy_audit:
        return lean_scope_snapshot(scope_file, label, details=details)
    return legacy_snapshot(paths, label, scope_file, require_queue)


def present(snap: dict) -> str:
    if snap.get('projection') == 'v4':
        lines = [f"Время среды: {snap['at_local']}"]
        if not snap['measurable']:
            return "\n".join(lines + ['Прогресс неизвестен: ' + snap.get('reason', 'нет достоверного объёма')])
        d = snap['engineering_delivery']
        lines.append('Закрыто по реестру: ' + _stat(d['done'], d['total']))
        lines.append(f"Записи доставки нового формата: {d['recorded_count']}; исторически закрыто: {d['historical_count']} (не новая проверка production).")
        lines.append(f"В инженерной очереди: {len(snap['engineering_queue']['task_ids'])}; готово к назначению: {len(snap['engineering_queue']['ready_task_ids'])}.")
        if snap.get('requirements_measurable'):
            for key, name in [('slices', 'Этапы по имеющимся картам'), ('requirements', 'Требования по имеющимся картам')]:
                lines.append(name + ': ' + _stat(snap[key]['done'], snap[key]['total']))
        if snap.get('reason'):
            lines.append(snap['reason'])
        return "\n".join(lines)
    lines = [f"Время среды: {snap['at_local']}", f"Область: {snap['scope']}"]
    if snap.get("convergence", {}).get("needs_arbiter"):
        ids = [r["task_id"] for r in snap["convergence"]["needs_arbiter"]]
        lines.append("Требуется Arbiter по подтверждённым повторным находкам: " + ", ".join(ids))
    if "execution_queue" in snap and not snap["execution_queue"]["complete"]:
        lines.append("Очередь исполнения: не подтверждена — " +
                     "; ".join(snap["execution_queue"]["issues"][:5]))
    if not snap["measurable"]:
        lines.append("Прогресс: не рассчитан — " + snap["reason"])
        if snap.get("stale_sources"):
            lines.append("Причины: " + "; ".join(snap["stale_sources"][:5]))
        if snap.get("intake_pending"):
            lines.append("Не учтены входящие поручения: " + ", ".join(snap["intake_pending"][:8]))
        return "\n".join(lines)
    if "tasks" in snap:
        task = snap["tasks"]
        lines.append("Поручения владельца полностью подтверждены по реестру: " + _stat(task["done"], task["total"]))
        delivery = snap.get("engineering_delivery")
        if delivery:
            lines.append("Инженерно завершены по сохранённым доказательствам доставки: " + _stat(delivery["done"], delivery["total"]))
            lines.append(f"Отдельно: обязательные внешние доказательства — {len(delivery['external_evidence_task_ids'])}; сверка доставки — {len(delivery['reconcile_task_ids'])}; необязательное наблюдение — {len(delivery['optional_observation_task_ids'])}.")
        if not snap.get("requirements_measurable"):
            lines.append("Общий процент по требованиям: не рассчитан — " + snap.get("requirements_reason", "данные неполные"))
            if snap.get("unmapped_tasks"):
                lines.append("Ожидают учёта в картах: " + ", ".join(snap["unmapped_tasks"][:12]))
            return "\n".join(lines)
    s, r = snap["slices"], snap["requirements"]
    lines.append("Этапы полностью подтверждены: " + _stat(s["done"], s["total"]))
    lines.append("Требования подтверждены:      " + _stat(r["done"], r["total"]))
    due = snap["statuses"].get("READY_FOR_LIVE", 0)
    blocked = snap["statuses"].get("BLOCKED_REAL_HUMAN_GATE", 0)
    failed = snap["statuses"].get("FAILED", 0)
    parts = []
    if due: parts.append(f"ждут проверки после деплоя: {due}")
    if blocked: parts.append(f"требуют решения пользователя: {blocked}")
    if failed: parts.append(f"с ошибкой: {failed}")
    if parts: lines.append("Отдельно: " + "; ".join(parts))
    optional = snap.get("owner_optional_checks", {})
    if optional.get("total"):
        lines.append(f"Необязательная обратная связь владельца: {optional['pending']} ожидают, "
                     f"{optional['verified']} просмотрены (вне знаменателя и без блокировки DONE).")
    lines.append("Источник счёта: только переданные карты; статусы не являются проверкой кода/production.")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Точный счётчик прогресса по активным картам требований")
    parser.add_argument("--map", action="append", default=[], help="Путь к карте требований (устаревший выбор только карт одной задачи)")
    parser.add_argument("--scope-file", help="Канонический plans/workflow.db или явно выбранный исторический JSON")
    parser.add_argument("--label", default="активное ТЗ", help="Человекочитаемое название области счёта")
    parser.add_argument("--legacy-audit", action="store_true", help="Адресная диагностика старых карт и доказательств, не штатная приёмка")
    parser.add_argument("--tasks-only", action="store_true", help="Только очередь, без карт требований")
    parser.add_argument("--json", action="store_true", help="Отдать структурированные данные")
    parser.add_argument("--inventory-template", action="store_true", help="Вывести шаблон обратного учёта current_task, не изменяя файлы")
    parser.add_argument("--require-queue", action="store_true", help="Не подтверждать общий прогресс при незавершённой регистрации в исполняемой очереди")
    parser.add_argument("--source-file", help="Источник для шаблона (по умолчанию plans/current_task.md)")
    parser.add_argument("--compare-ref", action="append", default=[], help="Git ref/SHA проверенного релиза или интеграции (явно выбранный)")
    parser.add_argument("--compare-worktree", action="append", default=[], help="другая активная рабочая копия того же репозитория")
    args = parser.parse_args(argv)
    try:
        if args.inventory_template:
            if not args.scope_file:
                raise ValueError("--inventory-template требует --scope-file")
            scope = Path(args.scope_file).resolve()
            project = scope.parent.parent if scope.parent.name == "plans" else scope.parent
            source = _project_path(args.source_file or "plans/current_task.md", project)
            if not source.is_file():
                raise ValueError(f"нет исходного файла: {source}")
            print(json.dumps(inventory_template(source, project), ensure_ascii=False, indent=2))
            return 0
        if args.require_queue and not args.scope_file:
            raise ValueError("--require-queue требует --scope-file")
        data = snapshot(args.map, args.label, args.scope_file, require_queue=args.require_queue, legacy_audit=args.legacy_audit, details=not args.tasks_only)
        if args.compare_ref or args.compare_worktree:
            if not args.scope_file:
                raise ValueError("сверка веток требует --scope-file")
            from workflow_lineage import lineage, LineageError
            scope_path = Path(args.scope_file).resolve()
            project = scope_path.parent.parent if scope_path.parent.name == "plans" else scope_path.parent
            comparisons = lineage(project, args.compare_ref, args.compare_worktree)
            data["lineage"] = comparisons
            data["lineage_checked"] = True
            if any(row["needs_reconciliation"] for row in comparisons):
                data["measurable"] = False
                data.pop("registered_scope_progress", None)
                data["reason"] = "реестры разных рабочих копий/релизов расходятся; сначала сверить lineage и доказательства"
                data.setdefault("stale_sources", []).append("обнаружен cross-branch scope drift")
        elif args.scope_file:
            data["lineage_checked"] = False
            data["certification"] = "только локальная рабочая копия; линия релиза не проверена"
    except (OSError, ValueError) as exc:
        print("ПРОГРЕСС НЕИЗВЕСТЕН: " + str(exc), file=sys.stderr)
        return 2
    print(json.dumps(data, ensure_ascii=False, indent=2) if args.json else present(data))
    # Queue admission is an explicit gate when requested, not just a warning in
    # a wall of JSON. Exit 3 preserves diagnostic output and mutates nothing.
    return 3 if args.legacy_audit and args.require_queue and not data.get("queue_registration_complete", False) else 0


if __name__ == "__main__":
    sys.exit(main())
