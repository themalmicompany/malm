"""Deterministic reviewer backend for container integration; makes no model calls."""
import json
from pathlib import Path
from types import SimpleNamespace


class Backend:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        return None

    async def run(self, _prompt, schema, _label):
        assert set(schema["properties"]) == {"findings", "recommendations", "patterns"}
        packet = json.loads(Path("/evidence/packet.json").read_text())
        try:
            Path("/evidence/packet.json").write_text("changed")
        except OSError:
            pass
        else:
            raise AssertionError("Analysis evidence must be read-only")
        catalog = json.loads((Path('/evidence') / packet['evidence_catalogs'][0]['path']).read_text())
        evidence = next(item for item in catalog["evidence"] if item["kind"] == "trace")
        output = {
            "findings": [{
                "id": "F1", "title": "Retained interface interaction",
                "observation": "The agent retrieved invoice data.",
                "significance": "The saved interaction can support further investigation.",
                "support": "interaction", "attribution": "unknown",
                "trial_ids": [], "evidence_ids": [evidence["id"]],
                "fact_ids": [], "limitations": ["Deterministic fixture, not a model accuracy test."]
            }],
            "recommendations": []
        }
        return SimpleNamespace(timed_out=False, error=None, output=json.dumps(output),
                               usage={"fixture": True, "model_requests": 0}, logs=[])


def get_agent(*_, **__):
    return Backend()
