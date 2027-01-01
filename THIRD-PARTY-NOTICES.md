# Third-party notices

TerminalX is MIT licensed (see `LICENSE`). It ships and links against the
third-party work listed here. Nothing below changes TerminalX's own licence;
each notice covers only the component it names.

This file records the components whose licences ask to be reproduced —
adapted open-source code, fonts, icon artwork, and the bundled C/C++
speech-recognition code — plus a roll-up of every Rust crate and npm package
the app depends on, grouped by licence. The per-package licence text for those
is in each package's own directory (`node_modules/<pkg>/LICENSE`, or the crate
source under `~/.cargo/registry/src/`).

The transcription models TerminalX can download are **not** bundled with it and
are not covered here; each model carries its own licence, shown next to it in
Settings → Transcription and linked to its Hugging Face model card.

---

## Contents

- [TerminalX Legacy app artwork (MIT)](#terminalx-legacy-app-artwork-mit)
- [Geist, Geist Mono, and iA Writer Mono (SIL OFL-1.1)](#geist-geist-mono-and-ia-writer-mono-sil-ofl-11)
- [Schibsted Grotesk (SIL OFL-1.1)](#schibsted-grotesk-sil-ofl-11)
- [Symbols Nerd Font Mono (MIT)](#symbols-nerd-font-mono-mit)
- [Orca (MIT)](#orca-mit)
- [MonoCode (MIT)](#monocode-mit)
- [T3 Code (MIT)](#t3-code-mit)
- [Paseo (Apache-2.0)](#paseo-apache-20)
- [Coding-agent marks](#coding-agent-marks)
- [Connector brand marks](#connector-brand-marks)
- [Material Icon Theme (MIT, two notices)](#material-icon-theme-mit-two-notices)
- [transcribe.cpp (MIT)](#transcribecpp-mit)
- [Silero detector protocol (MIT)](#silero-detector-protocol-mit)
- [ggml (MIT)](#ggml-mit)
- [Mobile native terminal module (MIT)](#mobile-native-terminal-module-mit)
- [Rust crates](#rust-crates)
- [npm packages](#npm-packages)

---

## TerminalX Legacy app artwork (MIT)

The desktop source `resources/icon-source/legacy.icns`, and mobile sources
`mobile/assets/icon.png` and `mobile/assets/adaptive-icon.png` are copied from
TerminalX Legacy (`dudhatparesh/terminalx-app-v3`, commit
`6e07f4ba0ab39dd61ae7cfc69cb53380ad38a47a`). The in-app mark in
`resources/icon-source/logo.svg` adapts the same revision’s drawing for Home,
the menu bar and the phone. Generated release derivatives live in
`src-tauri/icons`, `src-tauri/icons-dev`, `mobile/assets/*-dev.png`, and the mobile
Xcode icon catalog. The development badge follows Legacy's `resources/icon-dev.png`.
The complete upstream licence is also kept in `resources/icon-source/LICENSE`.

```text
MIT License

Copyright (c) 2026 Lovecast Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## Geist, Geist Mono, and iA Writer Mono (SIL OFL-1.1)

Bundled as `@fontsource-variable/geist`, `@fontsource-variable/geist-mono`, and
`@fontsource/ia-writer-mono`, and used as the app's UI, code, and monospace
typefaces.

```
Copyright 2024 The Geist Project Authors (https://github.com/vercel/geist-font)
Geist-Italic[wght].ttf: Copyright 2024 The Geist Project Authors (https://github.com/vercel/geist-font)

Copyright 2024 The Geist Project Authors (https://github.com/vercel/geist-font.git)
GeistMono-Italic[wght].ttf: Copyright 2024 The Geist Project Authors (https://github.com/vercel/geist-font.git)

iA Writer Typeface
Copyright © 2018 Information Architects Inc. with Reserved Font Name "iA Writer"

Based on IBM Plex Typeface
Copyright © 2017 IBM Corp. with Reserved Font Name "Plex"
```

```
This license is copied below, and is also available with a FAQ at:
http://scripts.sil.org/OFL


-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
```

---

## Schibsted Grotesk (SIL OFL-1.1)

Copyright 2023 The Schibsted-Grotesk Project Authors (https://github.com/schibsted/schibsted-grotesk)

The interface face, in `src/assets/fonts`. Punctuation was taken out of its tabular figures feature. The full
licence is in `src/assets/fonts/SchibstedGrotesk-OFL.txt`; it is the same SIL Open Font License 1.1 printed above.

## Symbols Nerd Font Mono (MIT)

Bundled as `src/assets/fonts/SymbolsNerdFontMono-Regular.ttf` (Nerd Fonts
3.5.1, [ryanoasis/nerd-fonts](https://github.com/ryanoasis/nerd-fonts)) as a
terminal glyph fallback.

```text
MIT License

Copyright (c) 2016, Ryan McIntyre

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## Orca (MIT)

TerminalX adapts architecture, protocol, and UI patterns from
[stablyai/orca](https://github.com/stablyai/orca) across both the desktop and
mobile apps, including:

- Desktop Rust modules: ACP dialect and launch registry
  (`src-tauri/src/structured_chat/acp/dialect.rs`, `dialects/opencode.rs`,
  `dialects/tier1.rs`, `dialects/antigravity.rs`), Antigravity sign-in
  (`src-tauri/src/agent_accounts/antigravity_login.rs`), Claude/Codex/relay
  drivers (`claude_stdio.rs`, `codex_pool.rs`, `relay_spool.rs`), environment
  driver and SSH config parsing (`src-tauri/src/ssh_fleet/environment_driver.rs`,
  `ssh_config.rs`), OS notification Focus/D-Bus guards
  (`src-tauri/src/notifications_native.rs`), and terminal emulator snapshot and
  `SCM_RIGHTS` FD handover framing
  (`src-tauri/src/terminal_host/emulator.rs`, `fd_handover.rs`).
- Desktop TypeScript modules: `src/lib/paneFlash.ts`,
  `src/lib/attentionPolicy.ts`, `src/lib/sideQuestions.ts`,
  `src/lib/modelLoadouts.ts`, and `src/lib/diffReview.ts`.
- Mobile companion modules: `mobile/fingerprint.config.js`,
  `mobile/plugins/with-scene-lifecycle.js`,
  `mobile/modules/tx-web-socket/`, `mobile/modules/tx-terminal/`,
  `mobile/src/storage/offlineCache.ts`, `mobile/src/components/CodeView.tsx`,
  `mobile/src/components/DiffViewer.tsx`, and
  `mobile/src/notifications/dismissal.ts`.

```text
MIT License

Copyright (c) 2026 Lovecast Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## MonoCode (MIT)

TerminalX ports and adapts pure-Rust and TypeScript components from
[hardbeat920/monocode](https://github.com/hardbeat920/monocode), including:

- Process isolation and graceful retirement (`src-tauri/src/process_safety.rs`),
  self-re-exec `SSH_ASKPASS` loopback broker
  (`src-tauri/src/ssh_fleet/ssh_askpass.rs`), headless CLI account login
  (`src-tauri/src/agent_accounts/login.rs`), macOS notification delegate
  integration (`src-tauri/src/notifications_native.rs`), Pi RPC and structured
  provider drivers (`src-tauri/src/structured_chat/pi_rpc.rs`,
  `claude_stdio.rs`, `codex_pool.rs`, `provider.rs`, `acp/dialects/tier1.rs`),
  and directional pane focus geometry (`src/lib/paneTree.ts`).

```text
MIT License

Copyright (c) 2026 Nick (hardbeat920) and MonoCode contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## T3 Code (MIT)

TerminalX adapts protocol, state-machine, and composer patterns from
[pingdotgg/t3code](https://github.com/pingdotgg/t3code), including:

- Antigravity OAuth code-exchange flow and dialect hardening
  (`src-tauri/src/agent_accounts/antigravity_login.rs`,
  `src-tauri/src/structured_chat/acp/dialects/antigravity.rs`,
  `src-tauri/src/structured_chat/acp/dialect.rs`), SSH fleet failover and
  OpenSSH config parsing (`src-tauri/src/ssh_fleet/federation.rs`,
  `ssh_config.rs`), provider adapter, command output hub, and runtime request
  recovery (`src-tauri/src/structured_chat/provider.rs`, `relay_spool.rs`,
  `runtime_request.rs`), and frontend composer/notification ergonomics
  (`src/lib/attentionPolicy.ts`, `src/lib/composerChips.ts`,
  `src/lib/composerDrafts.ts`, `src/lib/notificationAudio.ts`).

TerminalX is an independent project and is not affiliated with or endorsed by
T3 Tools Inc.; no T3 Tools Inc. trademarks, logos, or trade dress are used.

```text
MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## Paseo (Apache-2.0)

TerminalX adapts and modifies designs from
[getpaseo/paseo](https://github.com/getpaseo/paseo) (re-implemented and
modified for TerminalX's Rust/Tauri desktop and React Native mobile codebase):

- 180-second presence-aware notification router (`src/lib/attentionPolicy.ts`)
- 60 Hz grapheme-safe paced text reveal (`src/lib/textReveal.ts`,
  `mobile/src/ui/textReveal.ts`)
- 3-lane Git process concurrency and start-rate limiter
  (`src-tauri/src/git_limiter.rs`)
- Local-first ONNX voice architecture patterns
  (`src-tauri/src/voice_duplex.rs`)
- ACP dialect hardening (`src-tauri/src/structured_chat/acp/dialects/antigravity.rs`,
  `tier1.rs`)

Licensed under the Apache License, Version 2.0 (Copyright (c) Paseo
contributors). Modified for TerminalX as noted in each file header. The full
text of the Apache License, Version 2.0 is reproduced below (which also covers
the Apache-2.0 Rust crates and npm packages listed later in this file):

```text
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by the Licensor or its
      representatives for the purpose of discussing and improving the Work,
      but excluding communication that is conspicuously marked or otherwise
      designated in writing by the Licensor or its representatives as
      "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated into the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against You or any other entity
      (including a cross-claim or counterclaim in a lawsuit) alleging that
      the Work or a Contribution incorporated within the Work constitutes
      direct or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices are normally displayed. The
          contents of the NOTICE file are for informational purposes
          only and do not modify the License. You may add Your own
          Attribution notices within Derivative Works that You distribute,
          alongside or as an addendum to the NOTICE file from the Work,
          provided that such additional notices cannot be construed
          as modifying the License.

      You may add Your own copyright notice to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, or distribution of the Work is otherwise in
      compliance with the conditions of this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be included under the terms of this
      License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement that You may have
      executed with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contribution) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of the Work and accepting any relevant risks.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may accept support,
      warranty, or additional liability obligations and/or rights
      consistent with this License. However, in accepting such obligations,
      You may act only on Your own behalf and on Your own responsibility,
      and not on behalf of any other Contributor, and only if You agree
      to indemnify, defend, and hold each Contributor harmless for any
      liability incurred by, or claims against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS
```

---

## Coding-agent marks

The Claude, Cursor, and OpenCode SVG paths are adapted from
[`simple-icons`](https://github.com/simple-icons/simple-icons), version
16.29.0 (the `claude`, `cursor`, and `opencode` icons), whose icon data is
released under
[CC0-1.0](https://github.com/simple-icons/simple-icons/blob/16.29.0/LICENSE.md).
The Claude mark is Anthropic's starburst and, where the app tints it, its
brand colour `#D97757`. CC0 does not affect any trademark rights in the
depicted brands. The Codex mark is the OpenAI mark published on the official
[OpenAI brand page](https://openai.com/brand/). These marks are used only to
identify their corresponding coding agents and do not imply endorsement.

---

## Connector brand marks

The connector brand icons under `src/assets/connector-brands/` (Airtable,
Atlassian, ClickUp, Cloudflare, Context7, Datadog, GitLab, Google, Granola,
Intercom, Lark, Neon, Netlify, Notion, PostHog, Sentry, Slack, Stripe,
Supabase, Telegram, Todoist, Vercel, and Zapier) are trademarks or brand marks
of their respective owners. They are included solely to identify the
corresponding third-party integrations and connectors in the UI and do not
imply affiliation, sponsorship, or endorsement.

---

## Material Icon Theme (MIT, two notices)

File and folder icons in the file tree come from the Material Icon Theme
artwork, reached through the `react-material-icon-theme` npm wrapper. Both
the wrapper and the upstream artwork are MIT, held by different people, so
both notices are reproduced.

### The npm wrapper — `react-material-icon-theme`

```
The MIT License (MIT)
Copyright (c) 2025 Qalxry

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

### The upstream artwork — `material-extensions/vscode-material-icon-theme`

Originally by Philipp Kief (`PKief`), now maintained by the Material
Extensions team. The wrapper does not redistribute this licence file, so the
text below is the upstream `LICENSE` from
<https://github.com/material-extensions/vscode-material-icon-theme>.

```
The MIT License (MIT)
Copyright (c) 2025 Material Extensions

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## transcribe.cpp (MIT)

The on-device speech-recognition engine, linked in through the
`transcribe-cpp` and `transcribe-cpp-sys` crates. `transcribe-cpp-sys`
vendors and compiles the C/C++ sources, so the compiled code ships inside
the TerminalX binary. The optional dictation detector also adapts the Silero
graph from transcribe.cpp v0.4.1 (`4d7c1ccefd39e5a9ea36cca5f8fefc6dcc14b99b`),
using the unchanged recognition runtime's public GGML API. Its source and notice
are in `src-tauri/src/transcription/native-detector/`.

```
MIT License

Copyright (c) 2026 The transcribe.cpp authors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## Silero detector protocol (MIT)

The optional local dictation detector implements the Silero v6.2 frame/context
protocol. Detector weights are downloaded separately, with their license shown
in Settings; no Python or ONNX runtime is shipped.

```
MIT License

Copyright (c) 2020-present Silero Team

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## ggml (MIT)

The tensor library transcribe.cpp is built on, vendored inside
`transcribe-cpp-sys` and compiled into the TerminalX binary. It is a separate
copyright holder from transcribe.cpp and carries its own notice.

```
MIT License

Copyright (c) 2023-2026 The ggml authors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## Mobile native terminal module (MIT)

The mobile companion's native terminal Expo module (`mobile/modules/tx-terminal/`)
incorporates interface patterns and native terminal architecture inspired by
[Ghostty (`libghostty-vt`)](https://github.com/ghostty-org/ghostty),
[Expo Modules Core](https://github.com/expo/expo), and
[xterm.js (`@xterm/headless`)](https://github.com/xtermjs/xterm.js) (all MIT;
see `mobile/modules/tx-terminal/THIRD_PARTY_NOTICES.md`).

---

## Rust crates

The Rust dependency graph for the macOS build (`cargo metadata
--manifest-path src-tauri/Cargo.toml --filter-platform aarch64-apple-darwin`,
which includes build- and dev-dependencies) resolves to 462 crates. The
overwhelming majority are dual-licensed MIT / Apache-2.0 or MIT-only; those are
used under MIT and their licence text lives in each crate's own source
directory. The two groups worth calling out are below.

### MPL-2.0 crates

Mozilla Public License 2.0 is a file-level copyleft: modifications to these
crates' own files must be published, which linking against them unmodified
does not trigger. TerminalX does not modify them. Full text:
<https://www.mozilla.org/en-US/MPL/2.0/>.

- `cssparser-macros` 0.6.1 — MPL-2.0 — <https://github.com/servo/rust-cssparser>
- `cssparser` 0.36.0 — MPL-2.0 — <https://github.com/servo/rust-cssparser>
- `dtoa-short` 0.3.5 — MPL-2.0 — <https://github.com/upsuper/dtoa-short>
- `nucleo-matcher` 0.3.1 — MPL-2.0 — <https://github.com/helix-editor/nucleo>
- `option-ext` 0.2.0 — MPL-2.0 — <https://github.com/soc/option-ext.git>
- `selectors` 0.36.1 — MPL-2.0 — <https://github.com/servo/stylo>

### Crates with no MIT alternative

These are used under Apache-2.0 (or the licence named), not MIT. Apache-2.0
full text is reproduced above and available at
<https://www.apache.org/licenses/LICENSE-2.0>.

- `alacritty_terminal` 0.26.0 — Apache-2.0
- `cpal` 0.17.3 — Apache-2.0
- `ring` 0.17.14 — Apache-2.0 AND ISC
- `ryu` 1.0.23 — Apache-2.0 OR BSL-1.0
- `serial2` 0.2.38 — BSD-2-Clause OR Apache-2.0
- `sync_wrapper` 1.0.2 — Apache-2.0
- `tao` 0.35.3 — Apache-2.0

Two further crate versions ship third-party root certificates rather than code:
`webpki-roots` 0.26.11 and 1.0.9 (CDLA-Permissive-2.0), the Mozilla CA bundle
used for TLS.

### Every licence in the Rust graph

```
  208 MIT OR Apache-2.0
   81 MIT
   57 Apache-2.0 OR MIT
   22 Zlib OR Apache-2.0 OR MIT
   20 MIT/Apache-2.0
   18 Unicode-3.0
    7 Unlicense OR MIT
    7 BSD-3-Clause
    6 MPL-2.0
    4 Apache-2.0
    3 MIT OR Apache-2.0 OR Zlib
    2 Zlib
    2 Unlicense/MIT
    2 MIT OR Zlib OR Apache-2.0
    2 ISC
    2 CDLA-Permissive-2.0
    2 Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT
    2 Apache-2.0 OR ISC OR MIT
    1 MIT OR BSD-3-Clause
    1 MIT AND BSD-3-Clause
    1 CC0-1.0 OR MIT-0 OR Apache-2.0
    1 CC0-1.0
    1 BSD-3-Clause/MIT
    1 BSD-3-Clause AND MIT
    1 BSD-2-Clause OR MIT OR Apache-2.0
    1 BSD-2-Clause OR Apache-2.0 OR MIT
    1 BSD-2-Clause OR Apache-2.0
    1 Apache-2.0 OR BSL-1.0
    1 Apache-2.0 AND MIT
    1 Apache-2.0 AND ISC
    1 Apache-2.0 / MIT
    1 0BSD OR MIT OR Apache-2.0
    1 (MIT OR Apache-2.0) AND Unicode-3.0
```

---

## npm packages

The production dependency graph (`pnpm licenses list --prod`) is almost
entirely MIT (including dual MIT / Apache-2.0 Tauri packages), with ISC,
BSD-2-Clause, BSD-3-Clause, and 0BSD tails. Each package's licence text is in
its own directory under `node_modules/`. The non-MIT-family groups:

### MPL-2.0

- `@novnc/novnc` 1.7.0 — noVNC core library used for Cloud Desktop viewing. Not
  modified. Full text: <https://www.mozilla.org/en-US/MPL/2.0/>.
- `lightningcss` 1.32.0 and `lightningcss-darwin-arm64` 1.32.0 — the CSS
  transformer Tailwind uses at build time. Not modified. Full text:
  <https://www.mozilla.org/en-US/MPL/2.0/>.

### Apache-2.0

- `@streamdown/code` 1.1.1
- `class-variance-authority` 0.7.1
- `detect-libc` 2.1.2
- `pdfjs-dist` 6.5.438
- `remend` 1.3.1
- `streamdown` 2.6.0

Full text is reproduced above and available at
<https://www.apache.org/licenses/LICENSE-2.0>.

### SIL OFL-1.1

- `@fontsource-variable/geist`, `@fontsource-variable/geist-mono`,
  `@fontsource/ia-writer-mono` — reproduced in full near the top of this file.

### Other

- ISC: `@ungap/structured-clone`, `cliui`, `get-caller-file`, `graceful-fs`,
  `lucide-react`, `require-main-filename`, `set-blocking`, `which-module`,
  `y18n`, `yargs-parser`
- BSD-2-Clause: `entities`
- BSD-3-Clause: `source-map-js`
- 0BSD: `tslib`

---

## Regenerating this file

```sh
cargo metadata --manifest-path src-tauri/Cargo.toml --format-version 1 \
  --filter-platform aarch64-apple-darwin \
  | jq -r '.packages[] | "\(.license // "none")\t\(.name) \(.version)"' | sort
pnpm licenses list --prod --json
```
