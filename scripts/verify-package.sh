#!/usr/bin/env bash
#
# DEPRECATED — 校验逻辑已全部迁到跨平台的 scripts/verify-package.mjs
# （原脚本依赖 unzip / shasum / plutil，windows-latest 上跑不了，也校验不了 Windows 产物）。
#
# 保留这个壳只是为了让既有文档里的 `bash scripts/verify-package.sh` 继续可用；
# 逻辑只有一份，就在 verify-package.mjs 里。新代码请直接调用：
#
#   node scripts/verify-package.mjs [releaseDir] [--dry-run] [--platform=mac|win|all]
#
set -euo pipefail
exec node "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/verify-package.mjs" "$@"
