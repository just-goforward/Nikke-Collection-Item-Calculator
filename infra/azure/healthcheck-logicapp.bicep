targetScope = 'resourceGroup'

param location string = resourceGroup().location
param workflowName string = 'nikke-external-healthcheck'
@minValue(5)
@maxValue(10)
param intervalMinutes int = 10
@allowed(['webhook', 'bot'])
param alertMode string = 'webhook'
param discordChannelId string = ''
@secure()
param discordWebhookUrl string = ''
@secure()
param discordBotToken string = ''

var targets = {
  site: 'https://nikkecollection.com/'
  interactions: 'https://collection-kit-forecast-interactions.tbvj159.workers.dev/health'
  forecast: 'https://nikkecollection.com/api/forecast'
  calendar: 'https://nikkecollection.com/api/calendar'
  joint: 'https://nikkecollection.com/api/joint-supply/v2'
  guard: 'https://collection-kit-usage-guard.tbvj159.workers.dev/health'
}

func dependency(action string, always bool) object => {
  '${action}': always ? ['Succeeded', 'Skipped', 'Failed', 'TimedOut'] : ['Succeeded']
}

func httpGet(uri string) object => {
  type: 'Http'
  runAfter: {}
  operationOptions: 'DisableAsyncPattern'
  inputs: {
    method: 'GET'
    uri: uri
    headers: { 'Cache-Control': 'no-cache' }
    retryPolicy: { type: 'none' }
  }
  limit: { timeout: 'PT10S' }
}

func parse(previous string, content string, schema object) object => {
  type: 'ParseJson'
  runAfter: dependency(previous, false)
  inputs: {
    content: content
    schema: schema
  }
}

func record(properties object) object => {
  type: 'object'
  properties: properties
  required: map(items(properties), p => p.key)
}

func publicationStatement(properties object) object => union(record(properties), {
  properties: { sequence: { type: 'integer', minimum: -9007199254740991, maximum: 9007199254740991 } }
})

func header(probe string, key string) string => 'toLower(coalesce(outputs(\'get_${probe}\')?[\'headers\']?[\'${key}\'],outputs(\'get_${probe}\')?[\'headers\']?[\'${toLower(key)}\'],\'\'))'

func verdict(probe string, previous string, semantic string) object => {
  type: 'Compose'
  runAfter: dependency(previous, true)
  inputs: '@if(equals(outputs(\'get_${probe}\')?[\'statusCode\'],200),${semantic},${probe == 'joint' ? 'if(and(equals(outputs(\'get_joint\')?[\'statusCode\'],503),equals(body(\'get_joint\')?[\'error\'],\'conditional_unavailable\')),\'conditional_unavailable\',\'http_failure\')' : '\'http_failure\''})'
}

func jsonVerdict(probe string, previous string, semantic string) object => verdict(probe, previous,
  'if(not(equals(trim(first(split(${header(probe, 'Content-Type')},\';\'))),\'application/json\')),\'invalid_content_type\',if(equals(actions(\'${previous}\').status,\'Succeeded\'),${semantic},\'invalid_response\'))')

var stringField = { type: 'string' }
var signedFields = { statement: stringField, signature: stringField }
var remainingMs = { type: 'integer', minimum: 1, maximum: 60000 }
var signedEnvelope = record(union(signedFields, { remainingMs: remainingMs }))
var forecastEnvelope = record({ pointer: record(signedFields), remainingMs: remainingMs })
var guardHealth = record({
  ok: { type: 'boolean' }
  effectiveAction: stringField
  telemetryAgeMinutes: { type: 'number', minimum: 0 }
})
var documents = {
  forecast: forecastEnvelope
  calendar: signedEnvelope
  joint: signedEnvelope
  guard: guardHealth
}
var requests = toObject(items(targets), t => 'get_${t.key}', t => httpGet(t.value))
var envelopes = toObject(items(documents), d => 'parse_${d.key}', d => parse('get_${d.key}', '@body(\'get_${d.key}\')', d.value))
var statementActions = {
  forecast_statement: parse('parse_forecast', '@json(body(\'parse_forecast\')[\'pointer\'][\'statement\'])', { type: 'object' })
  calendar_statement: parse('parse_calendar', '@json(body(\'parse_calendar\')[\'statement\'])', publicationStatement({
    status: { type: 'string', enum: ['partial', 'unavailable'] }
    events: { type: 'array' }
  }))
  joint_statement: parse('parse_joint', '@json(body(\'parse_joint\')[\'statement\'])', publicationStatement({
    expiresAt: { type: 'integer', maximum: 9007199254740991 }
    status: { type: 'string', enum: ['partial'] }
    events: { type: 'array' }
  }))
}
var verdicts = {
  result_site: verdict('site', 'get_site', '\'ok\'')
  result_interactions: verdict('interactions', 'get_interactions', '\'ok\'')
  result_forecast: jsonVerdict('forecast', 'forecast_statement',
    'if(empty(trim(body(\'parse_forecast\')[\'pointer\'][\'signature\'])),\'invalid_response\',if(contains(split(replace(${header('forecast', 'Cache-Control')},\' \',\'\'),\',\'),\'no-store\'),\'ok\',\'missing_no_store\'))')
  result_calendar: union(jsonVerdict('calendar', 'calendar_statement',
    'if(empty(trim(body(\'parse_calendar\')[\'signature\'])),\'invalid_response\',${calendarVerdict})'), {
    runAfter: union(dependency('calendar_statement', true), dependency('result_joint', true))
  })
  result_joint: jsonVerdict('joint', 'joint_statement',
    'if(empty(trim(body(\'parse_joint\')[\'signature\'])),\'invalid_response\',if(greater(body(\'joint_statement\')[\'expiresAt\'],div(sub(ticks(utcNow()),ticks(\'1970-01-01T00:00:00Z\')),10000)),if(empty(body(\'joint_statement\')[\'events\']),\'partial_empty\',\'ok\'),\'joint_expired\'))')
  result_guard: jsonVerdict('guard', 'parse_guard',
    'if(empty(trim(body(\'parse_guard\')[\'effectiveAction\'])),\'invalid_response\',if(greaterOrEquals(body(\'parse_guard\')[\'telemetryAgeMinutes\'],30),\'telemetry_stale\',if(not(equals(body(\'parse_guard\')[\'ok\'],true)),\'guard_unhealthy\',if(contains(createArray(\'normal\',\'warning\'),body(\'parse_guard\')[\'effectiveAction\']),\'ok\',\'guard_action\'))))')
}

func result(probe string) string => 'if(equals(actions(\'result_${probe}\').status,\'Succeeded\'),outputs(\'result_${probe}\'),\'invalid_response\')'

var pairedEmpty = 'and(equals(${result('joint')},\'partial_empty\'),not(equals(body(\'calendar_statement\')?[\'sequence\'],null)),equals(body(\'calendar_statement\')?[\'sequence\'],body(\'joint_statement\')?[\'sequence\']))'
var calendarVerdict = 'if(equals(body(\'calendar_statement\')[\'status\'],\'unavailable\'),if(empty(body(\'calendar_statement\')[\'events\']),if(${pairedEmpty},\'verified_empty\',\'calendar_unavailable\'),\'invalid_events\'),if(empty(body(\'calendar_statement\')[\'events\']),\'invalid_events\',\'partial\'))'
var passExpressions = map(items(targets), t => 'contains(createArray(\'ok\',\'partial\',\'partial_empty\',\'verified_empty\'),${result(t.key)})')
var alertLines = map(items(targets), t => '${t.key}: HTTP @{coalesce(outputs(\'get_${t.key}\')?[\'statusCode\'],\'ERR\')} @{${result(t.key)}}')
var notifications = {
  check_results: {
    type: 'If'
    runAfter: toObject(items(verdicts), v => v.key, v => ['Succeeded', 'Failed', 'Skipped', 'TimedOut'])
    expression: '@not(and(${join(passExpressions, ',')}))'
    actions: {
      notify_discord: {
        type: 'Http'
        runAfter: {}
        operationOptions: 'DisableAsyncPattern'
        runtimeConfiguration: {
          secureData: { properties: ['inputs', 'outputs'] }
        }
        inputs: {
          method: 'POST'
          uri: alertMode == 'bot' ? 'https://discord.com/api/v10/channels/${discordChannelId}/messages' : '@parameters(\'discordWebhookUrl\')'
          headers: union({ 'Content-Type': 'application/json' }, alertMode == 'bot' ? { Authorization: 'Bot @{parameters(\'discordBotToken\')}', 'User-Agent': 'DiscordBot (https://nikkecollection.com, 1.0)' } : {})
          body: {
            content: '[Azure external healthcheck]\n${join(alertLines, '\n')}'
            allowed_mentions: { parse: [] }
          }
          retryPolicy: { type: 'none' }
        }
        limit: { timeout: 'PT10S' }
      }
      fail_run: {
        type: 'Terminate'
        runAfter: dependency('notify_discord', true)
        inputs: {
          runStatus: 'Failed'
          runError: { code: 'HealthcheckFailed', message: 'Inspect probe verdicts and Discord delivery status.' }
        }
      }
    }
  }
}

resource healthcheck 'Microsoft.Logic/workflows@2019-05-01' = {
  name: workflowName
  location: location
  properties: {
    state: 'Enabled'
    definition: {
      '$schema': 'https://schema.management.azure.com/providers/Microsoft.Logic/schemas/2016-06-01/workflowdefinition.json#'
      contentVersion: '2.0.0.0'
      parameters: {
        discordWebhookUrl: { type: 'securestring' }
        discordBotToken: { type: 'securestring' }
      }
      triggers: {
        Recurrence: {
          type: 'Recurrence'
          recurrence: { frequency: 'Minute', interval: intervalMinutes }
        }
      }
      actions: union(requests, envelopes, statementActions, verdicts, notifications)
      outputs: {}
    }
    parameters: {
      discordWebhookUrl: { value: discordWebhookUrl }
      discordBotToken: { value: discordBotToken }
    }
  }
}

output workflowId string = healthcheck.id
