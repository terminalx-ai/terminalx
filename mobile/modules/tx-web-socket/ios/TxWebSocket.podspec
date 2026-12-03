# MIT License — Adapted for TerminalX Mobile from MIT-licensed URLSessionWebSocketTask reference.
Pod::Spec.new do |s|
  s.name             = 'TxWebSocket'
  s.version          = '1.0.0'
  s.summary          = 'WebSocket client with permessage-deflate and background grace keepalive for TerminalX mobile.'
  s.description      = 'Uses URLSessionWebSocketTask on iOS so permessage-deflate compression is negotiated automatically with up to 128 MiB message frames, alongside a 30s background grace subscriber.'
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
