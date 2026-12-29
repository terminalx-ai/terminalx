Pod::Spec.new do |s|
  s.name = 'TxMedia'
  s.version = '1.0.0'
  s.summary = 'Private range cache and native media previews for TerminalX.'
  s.license = 'MIT'
  s.author = 'TerminalX'
  s.homepage = 'https://github.com/terminalx-ai/terminalx'
  s.platforms = { :ios => '15.1' }
  s.swift_version = '5.9'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
end
