#!/bin/sh
# Restore the Luraph / IronBrew 1 reconstruction engine into api/_engine/luraph/{deobf,notes,fixtures} from this repository's history.
#
# The engine is third-party code with NO licence grant (api/_engine/luraph/NOTICE.md, docs/REPORT-XXXV.md section 1). Since Prompt XXXV it is not
# part of the repository's tree or of any deployment: the three directories are git-ignored and listed in .vercelignore. This script exists so the
# owner can keep using it where they have the right to (for example on their own machine), without QuickSilver distributing it again.
#
#   sh tools/engines/restore-luraph.sh --i-have-permission [commit]      (default commit: 338f5f6, the last one that carried it)
#
# Nothing here downloads anything; it reads the local git history only. Deploying the restored engine needs a deliberate edit of .vercelignore.
set -eu
if [ "${1:-}" != "--i-have-permission" ]; then
  echo "Read api/_engine/luraph/NOTICE.md first. The engine has no licence grant; restore it only where you have the author's permission or a"
  echo "right to use it, and do not redistribute it. Then run: sh tools/engines/restore-luraph.sh --i-have-permission [commit]"
  exit 2
fi
commit="${2:-338f5f6}"
top=$(git rev-parse --show-toplevel)
prefix="quicksilver/api/_engine/luraph"
git -C "$top" cat-file -e "$commit^{commit}" 2>/dev/null || { echo "commit $commit is not in this clone's history (fetch it, or pass another)"; exit 1; }
git -C "$top" archive "$commit" "$prefix/deobf" "$prefix/notes" "$prefix/fixtures" | tar -x -C "$top"
chmod 755 "$top/$prefix/deobf/bin/luau" "$top/$prefix/deobf/bin/luau-ast" 2>/dev/null || true
echo "Restored $prefix/{deobf,notes,fixtures} from $commit (git-ignored; excluded from deployments by .vercelignore)."
