# MIT License — TerminalX iOS E2EE Push Notification Crypto Expo module.
Pod::Spec.new do |s|
  s.name             = 'TxPushCrypto'
  s.version          = '1.0.0'
  s.summary          = 'Shared Curve25519 + HKDF-SHA256 + AES-256-GCM key storage and decryption for E2EE push notifications.'
  s.description      = 'Stores the per-device Curve25519 push decryption key and Lock Screen privacy preference in a shared Keychain Access Group readable by TerminalXNotificationService.'
  s.license          = 'MIT'
  s.author           = 'TerminalX'
  s.homepage         = 'https://github.com/terminalx-ai/terminalx'
  s.platforms        = { :ios => '16.1' }
  s.swift_version    = '5.9'
  s.source           = { :path => '.' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  s.source_files = ['PushCryptoCore.swift', 'TxPushCryptoModule.swift']
  s.exclude_files = 'NotificationService.swift'
end
