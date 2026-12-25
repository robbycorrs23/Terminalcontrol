#!/bin/sh
# Build FleetView Terminals on the Mac mini and put it in TestFlight ("Me" group). Builds what's committed (HEAD) in a
# clean worktree, so uncommitted edits never ship. Extra arguments pass through, e.g. --check (everything
# but the upload), --no-wait, --groups "Me,Team", --ref origin/main.
# The shared tool and its notes: ~/software/Ahnold/tools/xcode-cloud/ship_local.py
exec "$HOME/.appstoreconnect/venv/bin/python" "$HOME/software/Ahnold/tools/xcode-cloud/ship_local.py" \
  --repo "$(cd "$(dirname "$0")/.." && pwd)" --bundle com.robertcorrado.fleetview \
  --project ios/FleetView.xcodeproj --scheme FleetView \
  --prebuild 'cd ios && xcodegen generate' "$@"
