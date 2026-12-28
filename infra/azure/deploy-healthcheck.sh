#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "Usage: bash $0 <resource-group> [--interval-minutes 5..10] [--bootstrap-receipts | --stateless] [--bind-webhook | --bind-discord-token --channel-id ID] [--apply]" >&2
  exit 2
}

[[ $# -ge 1 && $1 != -* && -n $1 ]] || usage
rg=$1
shift
interval=10
mode=''
channel=${DISCORD_ALERT_CHANNEL_ID:-}
operation=what-if
access=active
while (($#)); do
  case $1 in
    --interval-minutes) [[ $# -ge 2 ]] || usage; interval=$2; shift 2 ;;
    --channel-id) [[ $# -ge 2 ]] || usage; channel=$2; shift 2 ;;
    --bind-webhook) [[ -z $mode ]] || usage; mode=webhook; shift ;;
    --bind-discord-token) [[ -z $mode ]] || usage; mode=bot; shift ;;
    --bootstrap-receipts) [[ $access == active ]] || usage; access=bootstrap; shift ;;
    --stateless) [[ $access == active ]] || usage; access=stateless; shift ;;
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
account=${AZURE_HEALTHCHECK_STATE_ACCOUNT:?Set the existing storage account name in this resource group}
[[ $account =~ ^[a-z0-9]{3,24}$ ]] || usage
params=("intervalMinutes=$interval" "storageAccountName=$account")
if [[ -n ${AZURE_HEALTHCHECK_LOCATION:-} ]]; then
  params+=("location=$AZURE_HEALTHCHECK_LOCATION")
fi
if [[ $access != active ]]; then params+=("enableAlertMemory=false"); fi
if [[ $access == bootstrap ]]; then params+=("provisionAlertAccess=true"); fi
if [[ $operation == create && $access != stateless ]]; then
  storage_id=$(az storage account show --resource-group "$rg" --name "$account" --query id -o tsv)
  [[ -n $storage_id ]] || exit 1
  containers=$(az rest --method get --url "https://management.azure.com$storage_id/blobServices/default/containers?api-version=2023-05-01" -o json)
  existing=$(jq -r '[.value[] | select(.name == "nikke-healthcheck-state")] | length' <<< "$containers")
  if [[ $access == bootstrap ]]; then
    if [[ $existing != 0 ]] || ! jq -e '.nextLink == null' <<< "$containers" >/dev/null; then
      echo 'Bootstrap expects an unused container name. Check the existing scope before proceeding.' >&2
      exit 1
    fi
  elif [[ $existing != 1 ]] || ! jq -e '.value[] | select(.name == "nikke-healthcheck-state" and .properties.publicAccess == "None")' <<< "$containers" >/dev/null; then
    echo 'Missing private receipt container. Check the account and bootstrap the workflow access first.' >&2
    exit 1
  fi
fi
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
az deployment group "$operation" --mode Incremental --resource-group "$rg" --name nikke-external-healthcheck \
  --template-file "$template" --parameters "${params[@]}"
