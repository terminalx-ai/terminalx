# MIT License — TerminalX native terminal Expo module backed by libghostty-vt.
Pod::Spec.new do |s|
  s.name             = 'TxTerminal'
  s.version          = '1.0.0'
  s.summary          = 'Native libghostty-vt terminal viewport for TerminalX mobile.'
  s.description      = 'Exposes a native terminal surface backed by libghostty-vt on iOS with imperative output streaming and visible viewport capture.'
  s.license          = 'MIT'
  s.author           = 'TerminalX'
  s.homepage         = 'https://github.com/terminalx-ai/terminalx'
  s.platforms        = { :ios => '15.1' }
  s.swift_version    = '5.9'
  s.source           = { :path => '.' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  s.source_files = '*.swift'
end
