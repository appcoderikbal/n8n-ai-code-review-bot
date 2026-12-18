#!/usr/bin/env python3
"""Static audit of the built workflow JSON, run before importing into n8n."""
import json, pathlib, re, sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
KNOWN = {
    "n8n-nodes-base.webhook", "n8n-nodes-base.code", "n8n-nodes-base.if",
    "n8n-nodes-base.respondToWebhook", "n8n-nodes-base.httpRequest",
    "n8n-nodes-base.splitInBatches", "n8n-nodes-base.postgres",
    "n8n-nodes-base.stickyNote", "n8n-nodes-base.errorTrigger",
    "n8n-nodes-base.emailSend",
}
TRIGGERS = {"n8n-nodes-base.webhook", "n8n-nodes-base.errorTrigger"}
problems, notes = [], []

for path in sorted((ROOT / "workflows").glob("*.json")):
    wf = json.loads(path.read_text(encoding="utf-8"))
    names = {n["name"] for n in wf["nodes"]}
    real = [n for n in wf["nodes"] if n["type"] != "n8n-nodes-base.stickyNote"]

    for key in ("name", "nodes", "connections", "settings"):
        if key not in wf:
            problems.append(f"{path.name}: missing top-level {key!r}")

    for n in real:
        if n["type"] not in KNOWN:
            problems.append(f"{path.name}: unknown node type {n['type']}")
        for key in ("id", "name", "type", "typeVersion", "position", "parameters"):
            if key not in n:
                problems.append(f"{path.name}:{n.get('name')}: missing {key!r}")
        if len(n.get("position", [])) != 2:
            problems.append(f"{path.name}:{n['name']}: bad position")

    if not any(n["type"] in TRIGGERS for n in real):
        problems.append(f"{path.name}: no trigger node")

    # every non-trigger node must be reachable
    reachable = {n["name"] for n in real if n["type"] in TRIGGERS}
    changed = True
    while changed:
        changed = False
        for src, spec in wf["connections"].items():
            if src in reachable:
                for branch in spec["main"]:
                    for link in branch:
                        if link["node"] not in reachable:
                            reachable.add(link["node"]); changed = True
    for n in real:
        if n["name"] not in reachable:
            problems.append(f"{path.name}: {n['name']} is unreachable")

    # n8n expressions must be marked with a leading '='
    EXPR = re.compile(r"\{\{.*?\}\}", re.S)
    def walk(obj, trail):
        if isinstance(obj, dict):
            for k, v in obj.items(): walk(v, f"{trail}.{k}")
        elif isinstance(obj, list):
            for i, v in enumerate(obj): walk(v, f"{trail}[{i}]")
        elif isinstance(obj, str) and EXPR.search(obj) and not obj.startswith("="):
            notes.append(f"{path.name}:{trail}: '{{{{ }}}}' without '=' prefix -> {obj[:60]}")
    for n in real:
        if n["type"] != "n8n-nodes-base.code":
            walk(n["parameters"], n["name"])

    codes = [n for n in real if n["type"] == "n8n-nodes-base.code"]
    http = [n for n in real if n["type"] == "n8n-nodes-base.httpRequest"]
    retried = [n for n in http if n.get("retryOnFail")]
    print(f"{path.name}")
    print(f"   name           {wf['name']}")
    print(f"   nodes          {len(real)} functional + {len(wf['nodes']) - len(real)} sticky notes")
    print(f"   code nodes     {len(codes)}  ({sum(len(n['parameters']['jsCode']) for n in codes):,} bytes of JS)")
    print(f"   http nodes     {len(http)}  ({len(retried)} with retry policy)")
    print(f"   connections    {sum(len(b) for s in wf['connections'].values() for b in s['main'])}")
    print(f"   active         {wf.get('active')}   executionOrder {wf['settings'].get('executionOrder')}")
    print()

for p in problems: print("PROBLEM:", p)
for n in notes: print("NOTE:", n)
print("AUDIT FAILED" if problems else "AUDIT CLEAN")
sys.exit(1 if problems else 0)
