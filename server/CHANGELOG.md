# Changelog

## [0.2.1](https://github.com/dannygoodacre/obsidian-syncd/compare/server-v0.2.0...server-v0.2.1) (2026-12-23)


### Bug Fixes

* **server:** tell a device when its cursor is ahead of the server ([#86](https://github.com/dannygoodacre/obsidian-syncd/issues/86)) ([392a319](https://github.com/dannygoodacre/obsidian-syncd/commit/392a3197c0dd7615c023bc64f2e8c04239404fb4bcf73c57fd7b08a3d2f688c2))

## [0.2.0](https://github.com/dannygoodacre/obsidian-sync/compare/server-v0.1.0...server-v0.2.0) (2026-12-21)


### Features

* **api:** return a vault epoch from /v1/changes ([#43](https://github.com/dannygoodacre/obsidian-sync/issues/43)) ([3f2c6ee](https://github.com/dannygoodacre/obsidian-sync/commit/3f2c6ee59f727cc41d34219aebec4d98cfb39d59fa27665498dae83ece41f0c9))

## 0.1.0 (2026-12-21)

First release of syncd, the sync server. It keeps one Obsidian vault in a single SQLite file and serves the HTTP API from `specs/api.md` to your devices over Tailscale, using one shared token. To build, configure, run it as a service and back it up, follow "Running the server" in the README. The Obsidian plugin isn't out yet, so this release is for setting up and testing the server. It doesn't sync a vault on its own yet.

### Features

* **api:** add DELETE /v1/files/{path...} ([#20](https://github.com/dannygoodacre/obsidian-sync/issues/20)) ([8010540](https://github.com/dannygoodacre/obsidian-sync/commit/8010540e80b5757c47c6bfcde06645ea6ed3b3370b010cb30a1dcfafd3062b0a))
* **api:** add HTTP API scaffolding with auth, healthz, changes and blobs ([#15](https://github.com/dannygoodacre/obsidian-sync/issues/15)) ([e2745b8](https://github.com/dannygoodacre/obsidian-sync/commit/e2745b8f68a035438b43522dcc84e89e29a5890b6e583c2bcbf2e465ffdba8dc))
* **api:** add PUT /v1/files/{path...} ([#18](https://github.com/dannygoodacre/obsidian-sync/issues/18)) ([38aa48a](https://github.com/dannygoodacre/obsidian-sync/commit/38aa48a2c9af410184958f31623993473484d396fb78f380b7304d20e4dc655a))
* **api:** log one line per request ([#38](https://github.com/dannygoodacre/obsidian-sync/issues/38)) ([d918b3c](https://github.com/dannygoodacre/obsidian-sync/commit/d918b3cffef474f9cee5c20918502277eb56a7a745f10883bc14c558c19e1bf0))
* **api:** normalise and validate vault paths ([#16](https://github.com/dannygoodacre/obsidian-sync/issues/16)) ([23f4320](https://github.com/dannygoodacre/obsidian-sync/commit/23f4320473131afa8240abddfb99b1af740dbe3f84f7f5f587bb6e009591b361))
* **api:** parse write precondition headers ([#17](https://github.com/dannygoodacre/obsidian-sync/issues/17)) ([6d6f68c](https://github.com/dannygoodacre/obsidian-sync/commit/6d6f68c30f5dd32b22e3d6fd5ee9d654994ed4feb52b8e6ab3cb5efbad633a68))
* **api:** return 201 Created from PUT when it creates a file ([#25](https://github.com/dannygoodacre/obsidian-sync/issues/25)) ([e6b3f50](https://github.com/dannygoodacre/obsidian-sync/commit/e6b3f50020b2e8990fec60c24733264ab8ea1429318625138ec8e3307414c630))
* **api:** return JSON error bodies for router 404 and 405 ([#24](https://github.com/dannygoodacre/obsidian-sync/issues/24)) ([3d0d5c6](https://github.com/dannygoodacre/obsidian-sync/commit/3d0d5c6467aaa1e8cccd320f72fe22393afdc82a73414685768383fe6834ef9b))
* **store:** add SQLite store for vault sync ([#1](https://github.com/dannygoodacre/obsidian-sync/issues/1)) ([325942b](https://github.com/dannygoodacre/obsidian-sync/commit/325942b7e0df099a6f8846bcd451afa2151285499f2929ebf5adef37c4da4eb4))
* **store:** reject a file and a folder with the same path ([#28](https://github.com/dannygoodacre/obsidian-sync/issues/28)) ([666e4e3](https://github.com/dannygoodacre/obsidian-sync/commit/666e4e304108e13e026c278993f0df783cad69d72e61bbafb94e19d00f2f9dd4))
* **syncd:** load and validate config from env vars ([#36](https://github.com/dannygoodacre/obsidian-sync/issues/36)) ([1e9dc90](https://github.com/dannygoodacre/obsidian-sync/commit/1e9dc90ee3497c65dc87b6a2fcc6be390294562e732f84c4d1bd7fbda6d592a2))
* **syncd:** run blob GC at startup and every 24h ([#37](https://github.com/dannygoodacre/obsidian-sync/issues/37)) ([f3ac4a4](https://github.com/dannygoodacre/obsidian-sync/commit/f3ac4a41372ab0924b7f83e33388a389647f650a0aa6d68e302b609a76e412a1))
* **syncd:** wire up the server with graceful shutdown ([#39](https://github.com/dannygoodacre/obsidian-sync/issues/39)) ([a5e04e8](https://github.com/dannygoodacre/obsidian-sync/commit/a5e04e8d82073c27de18d9c73113422bb9dc91abfcff9f680437f92baf5de57f))


### Bug Fixes

* **api:** return 412 for a create retry on a live file ([#27](https://github.com/dannygoodacre/obsidian-sync/issues/27)) ([4537f06](https://github.com/dannygoodacre/obsidian-sync/commit/4537f0634c97f25059ee7bdb4a4f73c54fa5d63a01c9539ce9da5a1fc8ecc1b4))
