#!/usr/bin/env bash
set -euo pipefail
if [[ $# != 2 ]]; then
  echo "Usage: $0 RESOURCE_GROUP {start|deallocate|status}" >&2
  exit 2
fi
args=(--resource-group "$1" --name nikke-build)
echo 'Deallocate immediately after each Rust/WASM build; disks and public IP still incur charges.' >&2
case "$2" in
  start)
    schedule=$(az resource show -g "$1" -n shutdown-computevm-nikke-build \
      --resource-type Microsoft.DevTestLab/schedules --api-version 2018-09-15 \
      --query properties.status -o tsv)
    [[ $schedule == Enabled ]] || { echo 'Auto-shutdown is not enabled.' >&2; exit 1; }
    az vm start "${args[@]}" ;;
  deallocate) az vm deallocate "${args[@]}" ;;
  status) az vm get-instance-view "${args[@]}" --query "instanceView.statuses[?starts_with(code,'PowerState/')].code" -o tsv ;;
  *) echo 'Expected start, deallocate or status.' >&2; exit 2 ;;
esac
