#!/usr/bin/env python3
"""Adds (or updates) the YogAI voice hook in index.html.

  python3 voice/apply-hook.py            -> DRY RUN: shows exactly where the block would go, changes nothing
  python3 voice/apply-hook.py --apply    -> makes a timestamped backup, then inserts the block

The block goes at the very end of the main <script type="module"> (just before the plain <script> that follows it).
To undo: copy the backup it prints back over index.html.
"""
import pathlib, shutil, sys, time

root = pathlib.Path(__file__).resolve().parent.parent
idx = root / "index.html"
hook = (root / "voice" / "index-hook.js").read_text().rstrip("\n").split("\n")
text = idx.read_text()
already = "YOGAI-VOICE-HOOK" in text
lines = text.split("\n")

if already:
    # Update mode: replace the existing block between the START and END marker lines.
    st = [i for i, l in enumerate(lines) if "YOGAI-VOICE-HOOK START" in l]
    en = [i for i, l in enumerate(lines) if "YOGAI-VOICE-HOOK END" in l]
    if len(st) != 1 or len(en) != 1 or en[0] < st[0]:
        sys.exit("Stopping: could not find exactly one START and one END marker. Nothing changed.")
    print(f"UPDATE: replaces the existing hook, lines {st[0] + 1}-{en[0] + 1} ({en[0] - st[0] + 1} lines) with the new {len(hook)}-line block.")
    if "--apply" not in sys.argv:
        print("\nDRY RUN only. Re-run with --apply to make the change.")
        sys.exit(0)
    backup = root / f"index-before-voice-{time.strftime('%Y%m%d-%H%M%S')}.html"
    shutil.copy2(idx, backup)
    idx.write_text("\n".join(lines[:st[0]] + hook + lines[en[0] + 1:]))
    print(f"\nBackup saved: {backup.name}")
    print(f"Updated. To undo: cp {backup.name} index.html")
    sys.exit(0)

plain = [i for i, l in enumerate(lines) if l.strip() == "<script>"]
if len(plain) != 1:
    sys.exit(f"Stopping: expected exactly one plain <script> line, found {len(plain)}. Nothing changed.")
j = next((k for k in range(plain[0] - 1, -1, -1) if lines[k].strip() == "</script>"), None)
if j is None:
    sys.exit("Stopping: could not find the </script> that closes the module. Nothing changed.")

print(f"Insert point: before line {j + 1} ('</script>' closing the module script).")
print("Context:")
for k in range(max(0, j - 3), min(len(lines), j + 2)):
    print(f"  {k + 1:5d}  {lines[k][:110]}")
print(f"The block adds {len(hook)} lines. Nothing else in index.html changes.")

if "--apply" not in sys.argv:
    print("\nDRY RUN only. Re-run with --apply to make the change.")
    sys.exit(0)

backup = root / f"index-before-voice-{time.strftime('%Y%m%d-%H%M%S')}.html"
shutil.copy2(idx, backup)
new = lines[:j] + [""] + hook + [""] + lines[j:]
idx.write_text("\n".join(new))
print(f"\nBackup saved: {backup.name}")
print(f"Applied. To undo: cp {backup.name} index.html")
