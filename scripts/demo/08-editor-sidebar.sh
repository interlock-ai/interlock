#!/usr/bin/env bash
# Drives plan_docs/demo/08-editor-sidebar.md: a repository with two people's
# worktrees, watched by a daemon of its own, and the edits that make each kind
# of conflict appear in the VS Code sidebar.
#
#   scripts/demo/08-editor-sidebar.sh setup    <empty or missing directory>
#   scripts/demo/08-editor-sidebar.sh textual  <directory>   both edit one line
#   scripts/demo/08-editor-sidebar.sh semantic <directory>   a rename meets a call
#   scripts/demo/08-editor-sidebar.sh reset    <directory>   both back to clean
#   scripts/demo/08-editor-sidebar.sh stop     <directory>   stop the daemon
#
# Everything lives under <directory>: the repository, the daemon's state and
# the editor profile the sidebar runs in, so an Interlock already set up on
# this machine is neither read nor changed, and removing the directory after
# `stop` removes all of it.
set -euo pipefail

usage() {
  sed -n '5,9p' "$0" | sed 's/^# //' >&2
  exit 2
}
[ $# -eq 2 ] || usage
step="$1"

unset CDPATH
here="$(cd "$(dirname "$0")" && pwd)"
checkout="$(cd "$here/../.." && pwd)"
cli="$checkout/packages/cli/dist/main.js"
if [ ! -f "$cli" ]; then
  echo "no CLI at $cli: run pnpm install && pnpm build" >&2
  exit 2
fi
if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)'; then
  echo "the daemon needs Node 24 or later on PATH; this is $(node --version)" >&2
  exit 2
fi

mkdir -p "$2"
root="$(cd "$2" && pwd)"
repo="$root/shop"
alice="$root/shop-alice"
bob="$root/shop-bob"
# Beside the repository, never inside it: the daemon refuses a data dir in a
# repository it watches.
export INTERLOCK_DATA_DIR="$root/interlock-data"
# A VS Code profile of its own, which is where a data dir is set: the setting
# is machine-scoped, so the repository's own settings cannot.
profile="$root/vscode-profile"

# The demo shows what git does, not what one user's aliases, hooks or
# identity do.
for name in $(compgen -e); do
  case "$name" in GIT_*) unset "$name" ;; esac
done
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=demo GIT_AUTHOR_EMAIL=demo@example.invalid
export GIT_COMMITTER_NAME=demo GIT_COMMITTER_EMAIL=demo@example.invalid

interlock() { node "$cli" "$@"; }

case "$step" in
  setup)
    if [ -n "$(ls -A "$root")" ]; then
      echo "$root is not empty" >&2
      exit 2
    fi
    git init -q -b main "$repo"
    mkdir -p "$repo/src"
    cat >"$repo/package.json" <<'EOF'
{ "name": "shop", "private": true, "type": "module" }
EOF
    cat >"$repo/tsconfig.json" <<'EOF'
{
  "compilerOptions": {
    "strict": true,
    "noEmit": true,
    "target": "es2022",
    "module": "esnext",
    "moduleResolution": "bundler"
  },
  "include": ["src"]
}
EOF
    cat >"$repo/src/config.ts" <<'EOF'
export const retries = 3;
export const backoffMs = 100;
export const timeoutMs = 5000;
EOF
    cat >"$repo/src/payments.ts" <<'EOF'
export function processRefund(orderId: string): string {
  return `refund:${orderId}`;
}
EOF
    cat >"$repo/src/checkout.ts" <<'EOF'
import { processRefund } from "./payments";

export function cancel(orderId: string): string {
  return processRefund(orderId);
}
EOF
    git -C "$repo" add -A
    git -C "$repo" commit -qm "A small shop"
    git -C "$repo" worktree add -q -b alice "$alice"
    git -C "$repo" worktree add -q -b bob "$bob"

    interlock init "$repo"
    interlock daemon start
    mkdir -p "$profile/User"
    node -e 'process.stdout.write(JSON.stringify({ "interlock.dataDir": process.argv[1] }, null, 2) + "\n")' \
      "$INTERLOCK_DATA_DIR" >"$profile/User/settings.json"
    cat <<EOF

Open the sidebar on the repository:

  code --user-data-dir="$profile" --extensionDevelopmentPath="$checkout/packages/vscode" "$repo"
EOF
    ;;

  textual)
    # Alice and Bob both change how many times a payment is retried.
    sed -i.bak 's/retries = 3/retries = 4/' "$alice/src/config.ts" && rm "$alice/src/config.ts.bak"
    sed -i.bak 's/retries = 3/retries = 5/' "$bob/src/config.ts" && rm "$bob/src/config.ts.bak"
    echo "alice: retries = 4    bob: retries = 5    (both uncommitted)"
    ;;

  semantic)
    # Alice renames processRefund and commits; Bob, not knowing, calls it by
    # its old name. Each branch type-checks alone. Merged, they do not.
    sed -i.bak 's/processRefund/refundPayment/g' "$alice/src/payments.ts" "$alice/src/checkout.ts"
    rm "$alice/src/payments.ts.bak" "$alice/src/checkout.ts.bak"
    git -C "$alice" commit -qam "Rename processRefund to refundPayment"
    cat >"$bob/src/support.ts" <<'EOF'
import { processRefund } from "./payments";

export function escalate(orderId: string): string {
  return processRefund(orderId);
}
EOF
    echo "alice: renamed processRefund (committed)    bob: calls processRefund (uncommitted)"
    ;;

  reset)
    git -C "$alice" reset -q --hard main
    git -C "$bob" reset -q --hard main
    git -C "$bob" clean -qfd
    echo "alice and bob are back at main, with nothing uncommitted"
    ;;

  stop)
    interlock daemon stop
    echo "stopped; remove $root to delete the demo and everything it kept"
    ;;

  *)
    usage
    ;;
esac
