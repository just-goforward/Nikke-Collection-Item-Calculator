#!/usr/bin/env bash
set -euo pipefail
if [[ $# -lt 2 || $# -gt 3 || ( $# -eq 3 && $3 != --apply ) ]]; then
  echo "Usage: $0 RESOURCE_GROUP PARAMETERS.json [--apply]" >&2
  exit 2
fi
az account show --query '{subscription:name,id:id}' --output table
args=(--resource-group "$1" --template-file "$(dirname "$0")/main.bicep" --parameters "@$2")
if [[ ${3:-} == --apply ]]; then
  az deployment group create "${args[@]}"
else
  az deployment group what-if "${args[@]}"
fi
