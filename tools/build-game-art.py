"""Package approved artwork as self-contained SVG viewports and nine-slice frames.

No artwork is redrawn: the original comparison boards are retained as sources.
Only their web encoding changes; SVG viewBox crops choose the relevant pixels.
Run manually with Pillow when updating the approved sources, not on the server.
"""
from pathlib import Path
import base64, hashlib, io, json
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
SOURCES = ROOT / "docs/mockups/portal-games"
OUT = ROOT / "public/portal-games"
OUT.mkdir(exist_ok=True)
GROUPS = [
    ("mobile-approved.png", [
        ("mythic-arena", (37, 184, 430, 308), (29, 170, 447, 893)),
        ("strike-zone", (507, 184, 430, 306), (499, 170, 448, 890)),
        ("block-world", (978, 184, 431, 306), (970, 170, 449, 890)),
    ]),
    ("pc-approved.png", [
        ("spike-protocol", (37, 180, 430, 312), (29, 168, 449, 890)),
        ("ancient-clash", (507, 180, 430, 312), (499, 168, 449, 892)),
        ("counter-ops", (978, 181, 430, 312), (970, 168, 450, 891)),
    ]),
]
manifest = {"source": "Approved KingsOS game-theme mockup boards", "boards": {}, "assets": {}}
for filename, regions in GROUPS:
    file = SOURCES / filename
    image = Image.open(file).convert("RGB")
    assert image.size == (1448, 1086)
    encoded = io.BytesIO()
    image.save(encoded, "WEBP", quality=86, method=6)
    bitmap = base64.b64encode(encoded.getvalue()).decode("ascii")
    manifest["boards"][filename] = {"sha256": hashlib.sha256(file.read_bytes()).hexdigest(), "web_encoded_bytes": len(encoded.getvalue())}
    for slug, banner, frame in regions:
        for kind, region in (("banner", banner), ("frame", frame)):
            x, y, width, height = region
            text = ('<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="%d" height="%d" viewBox="%d %d %d %d">'
                    '<image width="1448" height="1086" xlink:href="data:image/webp;base64,%s"/></svg>\n'
                    % (width, height, x, y, width, height, bitmap))
            target = OUT / (slug + "-" + kind + ".svg")
            target.write_text(text, encoding="utf-8")
            manifest["assets"][target.name] = {"viewport": list(region), "bytes": target.stat().st_size, "sha256": hashlib.sha256(target.read_bytes()).hexdigest()}
(OUT / "art-manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
print(json.dumps({"packaged": len(manifest["assets"]), "boards": manifest["boards"], "total_bytes": sum(a["bytes"] for a in manifest["assets"].values())}))
