# MIT License — TerminalX iOS ActivityKit Live Activities Expo module.
Pod::Spec.new do |s|
  s.name             = 'TxLiveActivities'
  s.version          = '1.0.0'
  s.summary          = 'iOS Live Activities (ActivityKit) contract for active TerminalX agent turns.'
  s.description      = 'Starts, updates, and ends ActivityKit Live Activities reflecting running, waiting-for-approval, and completed agent sessions.'
  s.license          = 'MIT'
  s.author           = 'TerminalX'
  s.homepage         = 'https://github.com/terminalx-ai/terminalx'
  s.platforms        = { :ios => '16.1' }
  s.swift_version    = '5.9'
  s.source           = { :path => '.' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  s.source_files = ['LiveActivityAttributes.swift', 'TxLiveActivitiesModule.swift']
  s.exclude_files = 'TerminalXAgentActivityWidget.swift'
end
