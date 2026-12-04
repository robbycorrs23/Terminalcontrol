#!/bin/sh
# Xcode Cloud runs this right after cloning. The .xcodeproj is generated
# from project.yml (it isn't committed), so generate it before the build.
set -e
brew install xcodegen
cd "$CI_PRIMARY_REPOSITORY_PATH/ios"
xcodegen generate
