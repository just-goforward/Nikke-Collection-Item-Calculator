#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "Usage: bash $0 <resource-group> [--interval-minutes 5..10] [--bind-webhook | --bind-discord-token --channel-id ID] [--apply]" >&2
  exit 2
}

[[ $# -ge 1 && $1 != -* && -n $1 ]] || usage
rg=$1
shift
interval=10
mode=''
channel=${DISCORD_ALERT_CHANNEL_ID:-}
operation=what-if
while (($#)); do
  case $1 in
    --interval-minutes) [[ $# -ge 2 ]] || usage; interval=$2; shift 2 ;;
    --channel-id) [[ $# -ge 2 ]] || usage; channel=$2; shift 2 ;;
    --bind-webhook) [[ -z $mode ]] || usage; mode=webhook; shift ;;
    --bind-discord-token) [[ -z $mode ]] || usage; mode=bot; shift ;;
    --apply) operation=create; shift ;;
    *) usage ;;
  esac
done
[[ $interval =~ ^([5-9]|10)$ ]] || usage
if [[ $mode == bot && ! $channel =~ ^[0-9]{17,20}$ ]]; then usage; fi
if [[ $operation == create && -z $mode ]]; then
  echo 'Apply requires a Discord Key Vault binding; preview without one is allowed.' >&2
  exit 2
fi

template="$(cd "$(dirname "$0")" && pwd)/healthcheck-logicapp.bicep"
export AZURE_CORE_COLLECT_TELEMETRY=no
az account show --query '{subscription:name,id:id,state:state}' --output table
params=("intervalMinutes=$interval")
if [[ -n $mode ]]; then
  : "${AZURE_KEY_VAULT_ID:?Set the resource ID of a vault enabled for template deployment}"
  : "${AZURE_DISCORD_SECRET_NAME:?Set the name (not value) of the Discord secret}"
  key=discordWebhookUrl
  if [[ $mode == bot ]]; then key=discordBotToken; params+=("discordChannelId=$channel"); fi
  params+=("alertMode=$mode")
  reference=$(jq -cn --arg param "$key" --arg id "$AZURE_KEY_VAULT_ID" --arg name "$AZURE_DISCORD_SECRET_NAME" \
    '{($param): {reference: {keyVault: {id: $id}, secretName: $name}}}')
  params+=("$reference")
fi
az deployment group "$operation" --resource-group "$rg" --name nikke-external-healthcheck \
  --template-file "$template" --parameters "${params[@]}"
