"""Export local private_scenarios/*.yaml into public/cv-scenarios.json for the hidden CV Easter egg."""

import json
from pathlib import Path
import yaml

ROOT = Path(__file__).resolve().parents[1]
PRIVATE_DIR = ROOT / "content" / "private_scenarios"
OUT_PATHS = [
    ROOT / "public" / "cv-scenarios.json",
    ROOT / "backend" / "app" / "static" / "cv-scenarios.json",
]

BAND_MAP = {
    "A1": "basic",
    "A2": "basic",
    "B1": "intermediate",
    "B2": "intermediate",
    "C1": "advanced",
    "C2": "advanced",
}


def main() -> None:
    if not PRIVATE_DIR.exists():
        raise SystemExit(f"Missing directory: {PRIVATE_DIR}")

    scenarios = []
    for path in sorted(PRIVATE_DIR.glob("*.yaml")):
        data = yaml.safe_load(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or not data.get("id"):
            continue
        cefr = str(data.get("cefr", "A1")).upper()
        data.setdefault("band", BAND_MAP.get(cefr, "basic"))
        scenarios.append(data)

    payload = json.dumps(scenarios, ensure_ascii=False, separators=(",", ":"))
    for out in OUT_PATHS:
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(payload, encoding="utf-8")
        print(f"Wrote {len(scenarios)} scenarios -> {out} ({len(payload):,} bytes)")


if __name__ == "__main__":
    main()
