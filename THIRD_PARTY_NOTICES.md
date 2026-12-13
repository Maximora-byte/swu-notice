# Third-party notices

The project's AGPL-3.0-only license covers original project code. The following components retain their own copyright and license terms.

## Noto Serif SC

The WOFF2 subset in `site/src/fonts/matchall-serif-sc.woff2` derives from [Noto Serif SC](https://github.com/notofonts/noto-cjk).
© 2017–2024 Adobe. Copyright 2012 Google Inc. All rights reserved.
Distributed under SIL Open Font License 1.1. Retain the [full license and copyright notices](site/src/fonts/OFL-noto-serif-sc.txt) with copies. The web stylesheet loads this subset locally.

## DingTalk Workspace CLI (dws)

Copyright 2026 Alibaba Group. The service image downloads the unmodified Linux [v1.0.71 release](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/releases/tag/v1.0.71) under [Apache License 2.0](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/v1.0.71/LICENSE).
The image preserves LICENSE and NOTICE in `/usr/local/share/doc/dws/`. Keep both when redistributing the binary. The DingTalk integration is disabled by default.

## Lark CLI (lark-cli)

Copyright (c) 2026 Lark Technologies Pte. Ltd. The service image downloads the unmodified Linux [v1.0.100 release](https://github.com/larksuite/cli/releases/tag/v1.0.100) under the [MIT license](https://github.com/larksuite/cli/blob/v1.0.100/LICENSE).
The image includes the copyright and permission notice at `/usr/local/share/doc/lark-cli/LICENSE`. Keep it with copies or substantial portions. Feishu integration is disabled by default.

The service Dockerfile verifies the two CLI archives against architecture-specific SHA-256 checksums. Neither binary is stored in this repository. Python and npm dependencies are listed in service/requirements.txt and the site and agent lockfiles. Preserve applicable dependency licenses when redistributing builds.
