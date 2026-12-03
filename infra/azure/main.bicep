targetScope = 'resourceGroup'

param location string = resourceGroup().location
@minValue(1)
param monthlyBudget int = 20
param alertEmail string
@description('First day of the initial budget month (UTC). Keep this value on redeployment.')
param budgetStart string
param deployBuildVm bool = false
@description('Standard_B4ms does not support Spot. Select and price a supported x64 SKU before opting in.')
@allowed([
  'Standard_D4s_v5'
])
param buildVmSize string = 'Standard_D4s_v5'
param sshPublicKey string = ''

var vmName = 'nikke-build'
var budgetAlert = {
  enabled: true
  operator: 'GreaterThanOrEqualTo'
  thresholdType: 'Actual'
  contactEmails: [alertEmail]
}

resource budget 'Microsoft.Consumption/budgets@2023-11-01' = {
  name: 'nikke-monthly'
  properties: {
    category: 'Cost'
    amount: monthlyBudget
    timeGrain: 'Monthly'
    timePeriod: { startDate: budgetStart }
    notifications: {
      half: union(budgetAlert, { threshold: 50 })
      warning: union(budgetAlert, { threshold: 80 })
      full: union(budgetAlert, { threshold: 100 })
    }
  }
}

resource backups 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: 'nikke${uniqueString(resourceGroup().id)}'
  location: location
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    accessTier: 'Cool'
    supportsHttpsTrafficOnly: true
    allowBlobPublicAccess: false
    minimumTlsVersion: 'TLS1_2'
  }
}
resource blobs 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: backups
  name: 'default'
  properties: {}
}
resource container 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobs
  name: 'nikke-backups'
  properties: { publicAccess: 'None' }
}
resource expiry 'Microsoft.Storage/storageAccounts/managementPolicies@2023-05-01' = {
  parent: backups
  name: 'default'
  properties: {
    policy: {
      rules: [
        {
          name: 'expireBackups'
          enabled: true
          type: 'Lifecycle'
          definition: {
            filters: {
              blobTypes: ['blockBlob']
              prefixMatch: ['${container.name}/']
            }
            actions: {
              baseBlob: { delete: { daysAfterModificationGreaterThan: 90 } }
            }
          }
        }
      ]
    }
  }
}

resource network 'Microsoft.Network/virtualNetworks@2024-05-01' = if (deployBuildVm) {
  name: '${vmName}-net'
  location: location
  properties: {
    addressSpace: { addressPrefixes: ['10.90.0.0/24'] }
    subnets: [
      {
        name: 'build'
        properties: { addressPrefix: '10.90.0.0/24' }
      }
    ]
  }
}
resource firewall 'Microsoft.Network/networkSecurityGroups@2024-05-01' = if (deployBuildVm) {
  name: '${vmName}-nsg'
  location: location
  properties: { securityRules: [] }
}
resource ip 'Microsoft.Network/publicIPAddresses@2024-05-01' = if (deployBuildVm) {
  name: '${vmName}-ip'
  location: location
  sku: { name: 'Standard' }
  properties: { publicIPAllocationMethod: 'Static' }
}
resource nic 'Microsoft.Network/networkInterfaces@2024-05-01' = if (deployBuildVm) {
  name: '${vmName}-nic'
  location: location
  properties: {
    networkSecurityGroup: { id: firewall.id }
    ipConfigurations: [
      {
        name: 'primary'
        properties: {
          privateIPAllocationMethod: 'Dynamic'
          subnet: { id: '${network.id}/subnets/build' }
          publicIPAddress: { id: ip.id }
        }
      }
    ]
  }
}
resource vm 'Microsoft.Compute/virtualMachines@2024-07-01' = if (deployBuildVm) {
  name: vmName
  location: location
  properties: {
    hardwareProfile: { vmSize: buildVmSize }
    priority: 'Spot'
    evictionPolicy: 'Deallocate'
    billingProfile: { maxPrice: -1 }
    osProfile: {
      computerName: vmName
      adminUsername: 'builder'
      linuxConfiguration: {
        disablePasswordAuthentication: true
        ssh: {
          publicKeys: [
            {
              path: '/home/builder/.ssh/authorized_keys'
              keyData: sshPublicKey
            }
          ]
        }
      }
    }
    networkProfile: { networkInterfaces: [{ id: nic.id }] }
    storageProfile: {
      imageReference: {
        publisher: 'Canonical'
        offer: 'ubuntu-24_04-lts'
        sku: 'server'
        version: 'latest'
      }
      osDisk: {
        createOption: 'FromImage'
        deleteOption: 'Delete'
        managedDisk: { storageAccountType: 'Standard_LRS' }
      }
    }
  }
}
resource shutdown 'Microsoft.DevTestLab/schedules@2018-09-15' = if (deployBuildVm) {
  name: 'shutdown-computevm-${vmName}'
  location: location
  properties: {
    status: 'Enabled'
    taskType: 'ComputeVmShutdownTask'
    targetResourceId: vm.id
    dailyRecurrence: { time: '2300' }
    timeZoneId: 'Korea Standard Time'
    notificationSettings: { status: 'Disabled' }
  }
}
