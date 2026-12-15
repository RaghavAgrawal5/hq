#!/usr/bin/env python3
"""
Validates all 8 MeshHQ integration JSON Schemas against Draft 2020-12
meta-schema and validates all 8 native plugin manifests against those schemas.
"""
import json
import sys
from pathlib import Path

from jsonschema import Draft202012Validator

INTEGRATIONS_ROOT = Path(__file__).resolve().parent.parent
SCHEMAS_DIR = INTEGRATIONS_ROOT / "schemas"

PAIRS = [
    ("claude-plugin.schema.json", "claude-plugin/.claude-plugin/plugin.json"),
    ("claude-mcp.schema.json", "claude-plugin/.mcp.json"),
    ("claude-hooks.schema.json", "claude-plugin/hooks/hooks.json"),
    ("openai-plugin.schema.json", "openai-plugin/plugin.json"),
    ("openai-mcp.schema.json", "openai-plugin/mcp.json"),
    ("codex-hooks.schema.json", "openai-plugin/.codex-plugin/hooks.json"),
    ("antigravity-plugin.schema.json", "antigravity-plugin/plugin.json"),
    ("antigravity-mcp-config.schema.json", "antigravity-plugin/mcp_config.json"),
]


def main() -> int:
    failures = 0
    for schema_name, manifest_rel in PAIRS:
        schema_path = SCHEMAS_DIR / schema_name
        manifest_path = INTEGRATIONS_ROOT / manifest_rel

        try:
            schema = json.loads(schema_path.read_text(encoding="utf-8"))
        except Exception as exc:
            print(f"FAIL [schema parse] {schema_name}: {exc}")
            failures += 1
            continue

        try:
            Draft202012Validator.check_schema(schema)
        except Exception as exc:
            print(f"FAIL [meta-schema] {schema_name}: {exc}")
            failures += 1
            continue

        try:
            instance = json.loads(manifest_path.read_text(encoding="utf-8"))
        except Exception as exc:
            print(f"FAIL [manifest parse] {manifest_rel}: {exc}")
            failures += 1
            continue

        validator = Draft202012Validator(schema)
        errors = sorted(validator.iter_errors(instance), key=lambda e: list(e.path))
        if errors:
            for err in errors:
                loc = ".".join(str(p) for p in err.path) or "<root>"
                print(f"FAIL [{manifest_rel} @ {loc}]: {err.message}")
            failures += 1
        else:
            print(f"PASS [Draft 2020-12] {manifest_rel} <- {schema_name}")

    if failures:
        print(f"\nSchema validation FAILED with {failures} error(s).")
        return 1
    print(f"\nOK: All {len(PAIRS)} schemas (meta-schema) and {len(PAIRS)} plugin manifests passed Draft 2020-12 validation.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
