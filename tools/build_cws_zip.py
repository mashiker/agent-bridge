#!/usr/bin/env python3
"""Build the Chrome Web Store package of Agent Bridge.

    python -I tools/build_cws_zip.py            # -> dist/agent-bridge-<version>-cws.zip
                                                #    dist/agent-bridge-<version>-cws/  (same files, for QA)

The package is extension/ as it is, except that the manifest "key" is removed:
the store signs the item with its own key and assigns its own id (the key only
pins the id of the unpacked developer build).

Checks (any failure stops the build):
  * manifest.json: UTF-8 without BOM, no "key", name <= 75 and description
    <= 132 characters, version made of 1-4 dot-separated numbers
  * every file the manifest or an HTML page refers to is in the package, and
    only runtime file types are packaged (.js .html .css .png .json)
  * no remote <script> or stylesheet, no remote script source or 'unsafe-eval'
    in the content security policy
  * no string evaluation in packaged code (eval, new Function, string timers,
    remote import): run-time code may only go through the debugger API, which
    the store policy names as the permitted way

QA the result with the isolated suites (no window appears):
    AB_EXT_SRC=dist/agent-bridge-<version>-cws node test/run_all.mjs smoke core input
"""
import hashlib
import json
import pathlib
import re
import shutil
import sys
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = ROOT / "extension"
DIST = ROOT / "dist"
ALLOWED = {".js", ".html", ".css", ".png", ".json"}
FIXED_TIME = (2026, 1, 1, 0, 0, 0)  # reproducible archives: same input, same zip

problems = []


def problem(msg):
    problems.append(msg)


def main():
    raw = (SRC / "manifest.json").read_bytes()
    if raw.startswith(b"\xef\xbb\xbf"):
        problem("manifest.json starts with a BOM (the store rejects it)")
    manifest = json.loads(raw.decode("utf-8-sig"))
    had_key = manifest.pop("key", None) is not None
    version = manifest.get("version", "")
    if not re.fullmatch(r"\d+(\.\d+){0,3}", version):
        problem(f"version {version!r} is not 1-4 dot-separated numbers")
    if len(manifest.get("name", "")) > 75:
        problem(f"name is {len(manifest['name'])} characters (max 75)")
    desc = manifest.get("description", "")
    if len(desc) > 132:
        problem(f"description is {len(desc)} characters (max 132): {desc!r}")
    csp = json.dumps(manifest.get("content_security_policy", {}))
    if re.search(r"script-src[^;\"]*(https?:|\*|'unsafe-eval')", csp):
        problem(f"content security policy allows remote or evaluated scripts: {csp}")

    files = sorted(p for p in SRC.rglob("*") if p.is_file())
    names = [p.relative_to(SRC).as_posix() for p in files]
    for n in names:
        if pathlib.PurePosixPath(n).suffix.lower() not in ALLOWED:
            problem(f"unexpected file type in the package: {n}")

    # files referenced by the manifest
    refs = set()

    def walk(o):
        if isinstance(o, dict):
            for v in o.values():
                walk(v)
        elif isinstance(o, list):
            for v in o:
                walk(v)
        elif isinstance(o, str) and re.search(r"\.(js|html|png|css|json)$", o) and "://" not in o:
            refs.add(o.lstrip("/"))

    walk(manifest)
    for r in sorted(refs):
        if r not in names:
            problem(f"manifest refers to a file that is not packaged: {r}")

    # HTML: local references must exist, nothing loaded from the network
    for n in names:
        if not n.endswith(".html"):
            continue
        text = (SRC / n).read_text(encoding="utf-8")
        base = pathlib.PurePosixPath(n).parent
        for tag, attr, val in re.findall(r"<(script|link|img)\b[^>]*?\b(src|href)\s*=\s*\"([^\"]+)\"", text, flags=re.I):
            if re.match(r"(https?:)?//", val):
                problem(f"{n}: <{tag}> loads {val} from the network")
                continue
            target = (base / val).as_posix().lstrip("./")
            if target not in names:
                problem(f"{n}: <{tag} {attr}={val!r}> is not packaged")
        if re.search(r"<script\b(?![^>]*\bsrc=)[^>]*>\s*\S", text, flags=re.I):
            problem(f"{n}: inline <script> (blocked by the extension CSP)")

    # packaged code: no string evaluation of any kind
    lint = [
        (r"(^|[^\w$])eval\s*\(", "eval("),
        (r"\bnew\s+Function\s*\(", "new Function("),
        (r"\bset(Timeout|Interval)\s*\(\s*[\"'`]", "string timer"),
        (r"\bimport(Scripts)?\s*\(\s*[\"'`]https?:", "remote import"),
    ]
    for n in names:
        if not n.endswith(".js"):
            continue
        for i, line in enumerate((SRC / n).read_text(encoding="utf-8").splitlines(), 1):
            for pat, what in lint:
                if re.search(pat, line):
                    problem(f"{n}:{i}: {what}: {line.strip()[:120]}")
        if (SRC / n).read_bytes().startswith(b"\xef\xbb\xbf"):
            problem(f"{n} starts with a BOM")

    if problems:
        print("NOT BUILT — fix these first:")
        for p in problems:
            print("  -", p)
        sys.exit(1)

    DIST.mkdir(exist_ok=True)
    stem = f"agent-bridge-{version}-cws"
    out_zip = DIST / f"{stem}.zip"
    out_dir = DIST / stem
    if out_dir.exists():
        shutil.rmtree(out_dir)
    manifest_bytes = (json.dumps(manifest, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
    with zipfile.ZipFile(out_zip, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for p, n in zip(files, names):
            data = manifest_bytes if n == "manifest.json" else p.read_bytes()
            info = zipfile.ZipInfo(n, date_time=FIXED_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            z.writestr(info, data)
            dest = out_dir / n
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(data)

    digest = hashlib.sha256(out_zip.read_bytes()).hexdigest()
    with zipfile.ZipFile(out_zip) as z:
        entries = z.infolist()
        bad = [e.filename for e in entries if "\\" in e.filename]
        if bad or z.testzip() is not None:
            sys.exit(f"zip self-check failed: {bad or z.testzip()}")
    print(f"built  {out_zip}")
    print(f"       {len(entries)} entries, {out_zip.stat().st_size:,} bytes, sha256 {digest}")
    print(f"       version {version}; manifest key removed: {had_key}")
    print(f"unpacked copy for QA: {out_dir}")
    for e in entries:
        print(f"  {e.file_size:>8,}  {e.filename}")


if __name__ == "__main__":
    main()
