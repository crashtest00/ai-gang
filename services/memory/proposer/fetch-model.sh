#!/usr/bin/env bash
# Fetch one shortlisted proposal model into a directory, at its pinned
# revision, verified by SHA-256, with its license text beside it
# (Assertions REQ-05). Run by the Dockerfile, at image build and only then:
# memory-proposer never downloads at runtime.
#
#   fetch-model.sh <candidate> <directory>
#
# <candidate> is a name in candidates.conf. The directory receives:
#   model.gguf  the weights, checked against the pinned SHA-256
#   LICENSE     licenses/<candidate>.txt, checked against its pinned SHA-256
#   model.json  the candidate's fields, which reporter.py and the proof read
set -euo pipefail

name="${1:?usage: fetch-model.sh <candidate> <directory>}"
dest="${2:?usage: fetch-model.sh <candidate> <directory>}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

line="$(grep -v '^#' "$here/candidates.conf" | awk -F'|' -v n="$name" '$1 == n')"
[[ -n "$line" ]] || { echo "fetch-model.sh: '$name' is not a candidate in candidates.conf" >&2; exit 1; }
IFS='|' read -r _ spdx source file sha bytes license_source license_sha required <<<"$line"
publisher="${source%@*}"
revision="${source#*@}"

case "$spdx" in
  Apache-2.0|MIT) ;;
  *) echo "fetch-model.sh: $name's license is $spdx; only Apache-2.0 or MIT may ship (REQ-05)" >&2; exit 1 ;;
esac

mkdir -p "$dest"
license="$here/licenses/$name.txt"
echo "$license_sha  $license" | sha256sum --check --status \
  || { echo "fetch-model.sh: $license does not match its pinned SHA-256" >&2; exit 1; }
cp "$license" "$dest/LICENSE"

curl -fsSL --retry 3 -o "$dest/model.gguf.part" "https://huggingface.co/$publisher/resolve/$revision/$file"
echo "$sha  $dest/model.gguf.part" | sha256sum --check --status \
  || { echo "fetch-model.sh: $file does not match its pinned SHA-256" >&2; rm -f "$dest/model.gguf.part"; exit 1; }
mv "$dest/model.gguf.part" "$dest/model.gguf"

python3 - "$dest/model.json" <<PY
import json, sys
json.dump({
    'name': '$name', 'license': '$spdx', 'publisher': '$publisher', 'revision': '$revision',
    'file': '$file', 'sha256': '$sha', 'bytes': int('$bytes'), 'license_source': '$license_source',
    'license_sha256': '$license_sha', 'required_bytes': int('$required'),
}, open(sys.argv[1], 'w'), indent=2)
PY
