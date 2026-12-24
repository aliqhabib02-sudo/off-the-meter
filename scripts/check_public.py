#!/usr/bin/env python3
"""Check that nothing personal or secret is about to be committed.

    python3 scripts/check_public.py                  # prints "ok" or a list of findings
    python3 scripts/check_public.py --terms FILE     # also search for your own private words

It looks at every file git would commit (tracked files and new files that are not ignored)
for things that look like real identifiers: tokens, Notion and Slack IDs, scheduled-task,
session and environment IDs, private keys, e-mail addresses and phone numbers.

--terms takes a text file with one word or phrase per line (names of people, clients,
companies, your GitHub or Slack handle). Keep that file outside the repository. Matching
ignores case and looks for whole words.

Exit status: 0 when clean, 1 when something was found. Standard library only.
"""
import argparse
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent

# files that may never be committed
FORBIDDEN_FILES = [re.compile(p) for p in (r"(^|/)config\.json$", r"(^|/)ids\.json$", r"^rendered/", r"(^|/)\.env$")]

# (label, pattern). Checked in every text file.
SECRETS = [
    ("Slack token", re.compile(r"\bxox[abeoprs]-[A-Za-z0-9-]{10,}")),
    ("Slack app-level token", re.compile(r"\bxapp-[A-Za-z0-9-]{10,}")),
    ("Anthropic token", re.compile(r"\bsk-ant-[A-Za-z0-9_-]{12,}")),
    ("Notion token", re.compile(r"\b(?:ntn_[A-Za-z0-9]{20,}|secret_[A-Za-z0-9]{32,})")),
    ("GitHub token", re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})")),
    ("private key", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
    ("scheduled-task ID", re.compile(r"\btrig_[A-Za-z0-9]{12,}")),
    ("session ID", re.compile(r"\bsession_[A-Za-z0-9]{16,}")),
    ("environment ID", re.compile(r"\benv_[A-Za-z0-9]{16,}")),
    ("Slack ID", re.compile(r"\b[CUWGB]0[A-Z0-9]{8,10}\b")),
    ("Notion ID", re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b")),
    ("Notion page link", re.compile(r"\bnotion\.(?:so|site)/[^\s)\"']*[0-9a-f]{32}")),
]

EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+")
# e-mail addresses that are fine: documentation domains, commit trailers, and WhatsApp's own
# address forms, which look like e-mail but are chat identifiers in the bridge's tests
EMAIL_OK_DOMAINS = ("example.com", "example.org", "example.net", "anthropic.com", "github.com",
                    "s.whatsapp.net", "g.us", "c.us", "lid", "broadcast", "newsletter", "call",
                    "users.noreply.github.com")
# the one real address that is meant to be public: the maintainer's contact line in README.md
EMAIL_OK_ADDRESSES = ("aliqhabib02@gmail.com",)

PHONE = re.compile(r"(?<![\w.@/-])\+?\d{11,15}(?![\w-])")
# numbers that are plainly made up, and number shapes that are not phone numbers
PHONE_OK_PREFIXES = ("1555", "0015551", "19999", "0000", "1234567890", "9999", "1111", "447700900")

# where the looser checks are skipped: the bridge's tests are full of fake chat IDs and
# timestamps, and the lock file is full of package hashes
LOOSE_SKIP = (re.compile(r"^bridge/test/"), re.compile(r"(^|/)package-lock\.json$"))
# the bridge's source uses long integers (timestamps, sizes); phone check is skipped there
PHONE_SKIP = LOOSE_SKIP + (re.compile(r"^bridge/src/"),)
# this file and the lock file hold patterns and hashes that look like identifiers
SELF = "scripts/check_public.py"


def files_to_check():
    out = subprocess.run(["git", "-C", str(ROOT), "ls-files", "-co", "--exclude-standard"],
                         capture_output=True, text=True)
    if out.returncode != 0:
        print("error: this is not a git repository: " + out.stderr.strip(), file=sys.stderr)
        sys.exit(2)
    return [line for line in out.stdout.splitlines() if line]


def load_terms(path):
    terms = []
    for line in pathlib.Path(path).read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#"):
            terms.append((line, re.compile(r"(?<![A-Za-z0-9])" + re.escape(line) + r"(?![A-Za-z0-9])", re.IGNORECASE)))
    return terms


def main():
    ap = argparse.ArgumentParser(description="Check that nothing personal or secret is about to be committed.")
    ap.add_argument("--terms", help="a file with your own private words, one per line (keep it outside the repository)")
    args = ap.parse_args()
    terms = load_terms(args.terms) if args.terms else []
    findings = []

    for rel in files_to_check():
        if any(p.search(rel) for p in FORBIDDEN_FILES):
            findings.append((rel, 0, "file must not be committed", rel))
            continue
        path = ROOT / rel
        if not path.is_file():
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except (UnicodeDecodeError, OSError):
            continue  # binary
        loose = not any(p.search(rel) for p in LOOSE_SKIP)
        phones = not any(p.search(rel) for p in PHONE_SKIP)
        for number, line in enumerate(text.splitlines(), 1):
            for label, pattern in terms:
                if pattern.search(line):
                    findings.append((rel, number, "private word", label))
            if rel == SELF:
                continue
            for label, pattern in SECRETS:
                if label in ("Slack ID", "Notion ID", "Notion page link") and not loose:
                    continue
                for m in pattern.finditer(line):
                    if label == "Slack ID" and "0123ABC" in m.group(0):
                        continue  # the example IDs used in this kit's own messages
                    findings.append((rel, number, label, m.group(0)[:12] + "..."))
            if loose:
                for m in EMAIL.finditer(line):
                    if m.group(0).lower() in EMAIL_OK_ADDRESSES:
                        continue
                    domain = m.group(0).rsplit("@", 1)[1].lower()
                    if not any(domain == d or domain.endswith("." + d) for d in EMAIL_OK_DOMAINS):
                        findings.append((rel, number, "e-mail address", m.group(0)))
            if phones:
                for m in PHONE.finditer(line):
                    digits = m.group(0).lstrip("+")
                    if not digits.startswith(PHONE_OK_PREFIXES):
                        findings.append((rel, number, "phone-like number", m.group(0)))

    if findings:
        for rel, number, label, what in findings:
            print(f"{rel}:{number}: {label}: {what}")
        print(f"\n{len(findings)} finding(s). Replace real values with placeholders, or remove the file.")
        sys.exit(1)
    print("ok")


if __name__ == "__main__":
    main()
