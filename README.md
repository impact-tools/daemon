# impactd releases

This repository only hosts the GitHub Releases of `impactd`, the Impact Code daemon, which the Impact CLI downloads
from `https://github.com/impact-tools/daemon/releases/download/v<version>/<asset>` and checks against the SHA-256 it
pins.

The code moved to [impact-tools/desktop](https://github.com/impact-tools/desktop) (`packages/daemon`), with its
history. Releases are built there (tag `impactd-v<version>`, `.github/workflows/daemon-release.yml`) and published
here as `v<version>`. Nothing is developed or built in this repository.
